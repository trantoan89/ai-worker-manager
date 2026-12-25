/**
 * Test harness: a real Manager + Store (temp dir) driven by scripted fake
 * sessions instead of the Agent SDK. No API calls, timings shrunk to ms.
 */
import type { Options, SDKAssistantMessageError, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expandPools, type Config } from "../src/config.ts";
import { Manager, type ManagerDeps } from "../src/manager.ts";
import { sendMessage } from "../src/messages.ts";
import type { SessionHooks, SessionLike } from "../src/session.ts";
import { Store, type MessageRow, type WorkerRow } from "../src/store.ts";

/** How a fake session reacts to a prompt. */
export type Behavior = (s: FakeSession, text: string) => void;

/** Default: "/compact" compacts to 10K tokens, anything else is answered successfully. */
export const answer: Behavior = (s, text) => (/^\/compact\b/.test(text) ? s.compact(10_000) : s.turn());

type ResultSubtype = "success" | "error_during_execution";

/** An API refusal as the SDK reports it (probe t9). */
export interface ApiError {
  error: SDKAssistantMessageError;
  status: number | null;
}

export class FakeSession implements SessionLike {
  readonly worker: string;
  readonly options: Options;
  readonly hooks: SessionHooks;
  readonly index: number;
  readonly sent: string[] = [];
  sessionId: string | undefined;
  lastApiTime: number | undefined;
  bgTasks: { task_id: string; description: string }[] = [];
  ended = false;
  closed = false;
  stderr: string[] = [];
  interrupts = 0;
  stoppedTasks: string[] = [];
  tokens: number;
  /** Running total_cost_usd of this session; like the SDK, it continues across resume. */
  cost: number;
  /** When true, interrupt() does nothing (simulates a hung turn). */
  ignoreInterrupt = false;
  private h: Harness;
  private waiters = new Set<(r: SDKResultMessage | null) => void>();
  private turnTimer?: NodeJS.Timeout;

  constructor(h: Harness, worker: string, index: number, options: Options, hooks: SessionHooks) {
    this.h = h;
    this.worker = worker;
    this.index = index;
    this.options = options;
    this.hooks = hooks;
    this.sessionId = options.resume ?? randomUUID();
    this.tokens = h.tokensBySession.get(this.sessionId) ?? h.initialTokens;
    this.cost = h.costBySession.get(this.sessionId) ?? 0;
    h.writeTranscript(this.sessionId);
  }

  // ---- SessionLike

  send(text: string) {
    if (this.ended) return;
    this.sent.push(text);
    const behavior = this.h.behaviors.get(this.worker) ?? answer;
    setTimeout(() => behavior(this, text), 1);
  }

  nextResult(timeoutMs: number): Promise<SDKResultMessage | null> {
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (r: SDKResultMessage | null) => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve(r);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      this.waiters.add(done);
    });
  }

  async contextTokens() {
    return this.tokens;
  }

  async interrupt() {
    this.interrupts++;
    if (this.ignoreInterrupt || this.ended) return;
    clearTimeout(this.turnTimer);
    this.result("error_during_execution");
  }

  async stopBackgroundTasks() {
    this.stoppedTasks.push(...this.bgTasks.map((t) => t.task_id));
    this.setBackground([]);
  }

  close() {
    this.closed = true;
    this.end(true);
  }

  // ---- scripting helpers

  /** A whole turn: init now, result after `delayMs`. `during` runs mid-turn (e.g. tool calls). */
  turn(opts: { subtype?: ResultSubtype; delayMs?: number; during?: () => void; apiError?: ApiError; text?: string } = {}) {
    if (this.ended) return;
    this.hooks.onTurnStart();
    opts.during?.();
    this.turnTimer = setTimeout(() => {
      if (this.ended) return;
      if (!opts.apiError) {
        // a refused request warms no cache and adds no context
        this.lastApiTime = Date.now();
        this.tokens += 1_000;
        this.h.onApi?.(this);
      }
      this.result(opts.subtype ?? "success", opts.apiError, opts.text);
    }, opts.delayMs ?? 5);
  }

  /** A main-thread API response mid-turn: the context is now `tokens`. */
  apiCall(tokens: number) {
    this.tokens = tokens;
    this.lastApiTime = Date.now();
    this.h.onApi?.(this);
    this.hooks.onApiCall(tokens);
  }

  /** The SDK reports it is compacting (system/status), e.g. an auto-compaction mid-turn. */
  compacting(on = true) {
    this.hooks.onCompacting(on);
  }

  compact(to: number) {
    this.hooks.onTurnStart();
    this.hooks.onCompact("manual", this.tokens, to);
    this.tokens = to;
    this.lastApiTime = Date.now();
    this.result("success");
  }

  /** The worker messages someone through its send_message tool. */
  sendMessage(to: string, body: string, replyTo?: string) {
    const r = sendMessage(this.h.store, this.h.cfg, { from: this.worker, to, body, replyTo });
    if (!r.ok) throw new Error(r.error);
    this.h.manager.kick();
    return r.id;
  }

  setBackground(tasks: { task_id: string; description: string }[]) {
    this.bgTasks = tasks;
    this.hooks.onBackgroundTasks(tasks.length);
  }

  /**
   * Claude Code records a goal's state in the transcript only (probe t10): a set
   * (met false, sentinel), each evaluator check (met, reason), a clear (met, sentinel).
   */
  goalStatus(a: { condition: string; met: boolean; sentinel?: boolean; reason?: string; iterations?: number }) {
    this.h.appendTranscript(this.sessionId!, { type: "attachment", timestamp: new Date().toISOString(), attachment: { type: "goal_status", ...a } });
  }

  /** The session process dies. */
  crash(error = "boom") {
    this.end(false, new Error(error));
  }

  /**
   * Like the SDK after its own retries (probe t9): a "success" result with
   * is_error, terminal_reason "api_error" and the HTTP status, after a
   * synthetic assistant message carrying the error label.
   */
  private result(subtype: ResultSubtype, apiError?: ApiError, text?: string) {
    this.h.tokensBySession.set(this.sessionId!, this.tokens);
    this.cost += this.h.turnCost;
    this.h.costBySession.set(this.sessionId!, this.cost);
    const r = {
      type: "result",
      subtype,
      is_error: subtype !== "success",
      session_id: this.sessionId,
      ...(text !== undefined ? { result: text } : {}),
      ...(apiError
        ? { is_error: true, terminal_reason: "api_error", api_error_status: apiError.status, result: `API Error: ${apiError.error}` }
        : {}),
      total_cost_usd: this.cost,
      usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 200 },
    } as unknown as SDKResultMessage;
    const waiters = [...this.waiters];
    this.waiters.clear();
    waiters.forEach((w) => w(r));
    this.hooks.onResult(r, apiError?.error);
  }

  private end(closing: boolean, error?: unknown) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.turnTimer);
    const waiters = [...this.waiters];
    this.waiters.clear();
    waiters.forEach((w) => w(null));
    this.hooks.onEnded(closing, error);
  }
}

export class Harness {
  readonly dir: string;
  readonly cfg: Config;
  readonly store: Store;
  readonly manager: Manager;
  readonly sessions: FakeSession[] = [];
  readonly behaviors = new Map<string, Behavior>();
  readonly tokensBySession = new Map<string, number>();
  readonly costBySession = new Map<string, number>();
  readonly logs: string[] = [];
  /** Calls of the (recording) desktop notifier; tests never show a real toast. */
  readonly notifications: { from: string; body: string; id?: string }[] = [];
  initialTokens = 20_000;
  /** What each fake result adds to its session's total_cost_usd (a power of two keeps sums exact). */
  turnCost = 0.25;
  /** Called on each main-thread API response of a fake turn (not /compact): the keep-warm proxy's view (test/keepwarm.test.ts). */
  onApi?: (s: FakeSession) => void;
  /** Workers whose session fails to open (createSession throws). */
  readonly failOpen = new Set<string>();
  private running?: Promise<void>;

  /** `workers`: names; "coder*2" is a pool "coder" of two members (coder-1, coder-2). */
  constructor(over: Partial<Config> = {}, workers = ["alice", "bob"], deps: Partial<ManagerDeps> = {}) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-test-"));
    const d = this.dir;
    this.cfg = {
      configPath: path.join(d, "awm.config.json"),
      dataDir: d,
      dbPath: path.join(d, "awm.db"),
      model: "claude-opus-5-5",
      effort: "low",
      maxOpen: 3,
      cacheTtlSec: 60,
      cacheMarginSec: 1,
      t1: 50_000,
      t2: 80_000,
      autoCompactWindow: 500_000,
      turnHeadroom: 50_000,
      bgHoldMaxSec: 60,
      preempt: false,
      permissionMode: "dontAsk",
      keepWarm: { enabled: false, minContextTokens: 0 },
      selfCompact: { enabled: false, minContextTokens: 0 },
      maxHops: 20,
      busyTimeoutSec: 60,
      goalTimeoutSec: 120,
      maxRetries: 3,
      notify: true,
      shutdownScriptTimeoutSec: 30,
      claudeConfigDir: path.join(d, "claude"),
      inheritAuthFromUserSettings: false,
      env: {},
      settings: {},
      peers: {},
      workers: expandPools(
        workers.map((spec) => {
          const [name, count] = spec.split("*");
          return {
            name,
            role: `test worker ${name}`,
            workdir: path.join(d, "work", "{name}"),
            notes: path.join(d, "notes", "{name}.md"),
            ...(count ? { count: Number(count) } : {}),
          };
        }),
      ),
      ...over,
    };
    this.store = new Store(this.cfg.dbPath);
    for (const w of this.cfg.workers) this.store.upsertWorker(w.name, w.role);
    this.manager = new Manager(this.cfg, this.store, {
      createSession: (options, hooks) => {
        const worker = this.cfg.workers.find((w) => w.workdir === options.cwd)!.name;
        if (this.failOpen.has(worker)) throw new Error(`cannot open ${worker}`);
        const s = new FakeSession(this, worker, this.sessionsOf(worker).length, options, hooks);
        this.sessions.push(s);
        return s;
      },
      log: (line) => this.logs.push(line),
      tickMs: 10,
      compactTimeoutMs: 2_000,
      closeSettleMs: 50,
      interruptGraceMs: 150,
      shutdownWaitMs: 1_000,
      retryBaseMs: 30,
      outageBaseMs: 100,
      outageMaxMs: 400,
      handleSignals: false,
      ...deps,
      // after the spread: an explicit `notify: undefined` must never fall back to the real notifier
      notify: deps.notify ?? ((from, body, id) => void this.notifications.push({ from, body, id })),
    });
  }

  start() {
    this.running = this.manager.run();
    return this;
  }

  async stop() {
    if (this.running) {
      this.manager.requestStop();
      await this.running;
      this.running = undefined;
    }
  }

  private disposed = false;

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    await this.stop();
    this.store.db.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  transcriptPath(sessionId: string) {
    return path.join(this.cfg.claudeConfigDir!, "projects", "test", `${sessionId}.jsonl`);
  }

  /** Simulates Claude Code writing a transcript, so resume finds it. A resumed session appends to its transcript. */
  writeTranscript(sessionId: string) {
    const file = this.transcriptPath(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, "{}\n");
  }

  appendTranscript(sessionId: string, record: object) {
    this.writeTranscript(sessionId);
    fs.appendFileSync(this.transcriptPath(sessionId), JSON.stringify(record) + "\n");
  }

  send(to: string, body: string, from = "human", replyTo?: string): string {
    const r = sendMessage(this.store, this.cfg, { from, to, body, replyTo });
    if (!r.ok) throw new Error(r.error);
    if (this.running) this.manager.kick();
    return r.id;
  }

  worker(name: string): WorkerRow {
    return this.store.worker(name)!;
  }

  msg(id: string): MessageRow {
    return this.store.message(id)!;
  }

  sessionsOf(worker: string): FakeSession[] {
    return this.sessions.filter((s) => s.worker === worker);
  }

  /** Latest session of a worker. */
  session(worker: string): FakeSession {
    const s = this.sessionsOf(worker).at(-1);
    if (!s) throw new Error(`${worker} has no session`);
    return s;
  }

  events(kind?: string, worker?: string) {
    return this.store.events(10_000).filter((e) => (!kind || e.kind === kind) && (!worker || e.worker === worker));
  }

  humanInbox(): MessageRow[] {
    return this.store.queued("human");
  }

  async until(pred: () => boolean, label: string, timeoutMs = 5_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return;
      await sleep(5);
    }
    throw new Error(`timed out waiting for: ${label}\n--- manager log ---\n${this.logs.slice(-30).join("\n")}`);
  }
}
