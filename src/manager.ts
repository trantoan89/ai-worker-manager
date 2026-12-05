import type { Options, SDKResultMessage, Settings } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DEFAULT_ALLOWED_TOOLS,
  readUserAuth,
  transcriptExists,
  workerEnv,
  type Config,
  type WorkerConfig,
} from "./config.ts";
import { formatBatch } from "./messages.ts";
import { createNotifier, type Notifier } from "./notify.ts";
import { systemPromptAppend } from "./prompt.ts";
import { WorkerSession, type SessionFactory, type SessionHooks, type SessionLike } from "./session.ts";
import { notesFileHook } from "./hooks.ts";
import { newId, startOfToday, type Store, type WorkerRow } from "./store.ts";
import { AWM_SERVER, SEND_MESSAGE_TOOL, awmServer } from "./tools.ts";

/** Injectable dependencies and timings (tests shrink the timings and fake the sessions). */
export interface ManagerDeps {
  createSession: SessionFactory;
  log: (line: string) => void;
  /** Desktop notification for each message to the human (when `cfg.notify`). Default: the real one (src/notify.ts). */
  notify: Notifier;
  tickMs: number;
  compactTimeoutMs: number;
  interruptGraceMs: number;
  shutdownWaitMs: number;
  /** First retry delay after a failed turn or failed open; doubles per failure, capped. */
  retryBaseMs: number;
  handleSignals: boolean;
}

const DEFAULT_DEPS: Omit<ManagerDeps, "notify"> = {
  createSession: (options, hooks) => new WorkerSession(options, hooks),
  log: (line) => console.log(line),
  tickMs: 1000,
  compactTimeoutMs: 15 * 60_000,
  interruptGraceMs: 60_000,
  shutdownWaitMs: 60_000,
  retryBaseMs: 15_000,
  handleSignals: true,
};

/** In-memory state of an open worker. The DB row holds the durable part. */
interface Live {
  session: SessionLike;
  inFlight: string[] | null;
  compacting: boolean;
  closing: boolean;
  interruptedAt: number | null;
  /** Prepended to the next delivery (e.g. "your transcript was lost"). */
  preface?: string;
  /** No delivery before this time (backoff after a failed turn). */
  retryAt: number;
  failuresInRow: number;
  /** Last cumulative total_cost_usd of this session; per-turn cost = new total - costBase. */
  costBase: number;
}

/** The scheduler daemon (DESIGN.md §5–§8). */
export class Manager {
  private readonly cfg: Config;
  private readonly store: Store;
  private readonly deps: ManagerDeps;
  private readonly live = new Map<string, Live>();
  /** Closed workers that failed to open: no new attempt before this time. */
  private readonly openBackoff = new Map<string, { until: number; failures: number }>();
  private ticking = false;
  private again = false;
  private stopping = false;
  private shutDown = false;
  private timer?: NodeJS.Timeout;
  private resolveStopped?: () => void;
  private humanPrinted = new Set<string>();
  private humanSince = Date.now() - 1;

  constructor(cfg: Config, store: Store, deps: Partial<ManagerDeps> = {}) {
    this.cfg = cfg;
    this.store = store;
    const merged = { ...DEFAULT_DEPS, ...deps };
    this.deps = { ...merged, notify: deps.notify ?? createNotifier(merged.log) };
  }

  // ------------------------------------------------------------ lifecycle

  async run(): Promise<void> {
    const { cfg, store } = this;
    store.resetOnStartup();
    for (const w of cfg.workers) {
      store.upsertWorker(w.name, w.role);
      fs.mkdirSync(w.workdir, { recursive: true });
      fs.mkdirSync(path.dirname(w.notes!), { recursive: true });
    }
    store.setMeta("stop", null);
    store.setMeta("daemon_pid", String(process.pid));
    store.setMeta("heartbeat", String(Date.now()));
    this.info(null, "start", `pid=${process.pid} workers=${cfg.workers.map((w) => w.name).join(",")} M=${cfg.maxOpen}`);

    const stopped = new Promise<void>((r) => (this.resolveStopped = r));
    this.timer = setInterval(() => this.kick(), this.deps.tickMs);
    const onSignal = () => this.requestStop();
    if (this.deps.handleSignals) {
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    }
    this.kick();
    await stopped;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  requestStop() {
    this.stopping = true;
    this.kick();
  }

  kick() {
    void this.tick();
  }

  private async tick() {
    if (this.ticking) {
      this.again = true;
      return;
    }
    this.ticking = true;
    try {
      do {
        this.again = false;
        await this.step();
      } while (this.again && !this.shutDown);
    } catch (e) {
      this.info(null, "error", String((e as Error)?.stack ?? e));
    } finally {
      this.ticking = false;
    }
  }

  // ------------------------------------------------------------ scheduler step (DESIGN.md §6)

  private async step() {
    if (this.shutDown) return;
    const { cfg, store } = this;
    const now = Date.now();
    store.setMeta("heartbeat", String(now));
    if (store.getMeta("stop")) this.stopping = true;
    if (this.stopping) return this.shutdown();

    this.printHumanMessages();
    await this.handleRequests();
    await this.checkStuck(now);
    const paused = this.budgetPaused(now);

    const configured = new Set(cfg.workers.map((w) => w.name));
    const rows = new Map(
      store
        .workers()
        .filter((r) => configured.has(r.name))
        .map((r) => [r.name, r]),
    );
    const oldest = store.oldestQueued();

    // 1. Deliver to open idle workers (not while the daily budget is used up).
    for (const [name, live] of paused ? [] : this.live) {
      const r = rows.get(name);
      if (r?.state === "IDLE" && !r.request && oldest.has(name) && this.ready(live, now)) void this.deliver(name);
    }

    // 2. Open closed workers with mail, oldest waiting message first.
    const waiting = [...rows.values()]
      .filter((r) => !paused && r.state === "CLOSED" && !r.request && oldest.has(r.name))
      .filter((r) => (this.openBackoff.get(r.name)?.until ?? 0) <= now)
      .sort((a, b) => oldest.get(a.name)! - oldest.get(b.name)!);
    for (const w of waiting) {
      if (this.openCount() >= cfg.maxOpen) {
        const victim = this.pickVictim(oldest);
        if (!victim) break;
        await this.closeWorker(victim, `preempted for ${w.name}`);
      }
      if (this.open(w.name)) void this.deliver(w.name);
    }

    // 3. Close idle workers past the cache lifetime.
    for (const [name, live] of this.live) {
      const r = store.worker(name);
      if (!r || r.state !== "IDLE" || oldest.has(name) || live.inFlight || live.closing || live.compacting) continue;
      const lastApi = live.session.lastApiTime ?? r.last_api_time ?? r.idle_since ?? now;
      if (now - lastApi <= cfg.cacheTtlSec * 1000) continue;
      const bg = live.session.bgTasks.length;
      if (bg && now - (r.idle_since ?? now) <= cfg.bgHoldMaxSec * 1000) continue;
      await this.closeWorker(name, bg ? `idle, ${bg} background task(s) held past BG_HOLD_MAX` : "idle past cache lifetime");
    }
  }

  /** True (and the human is told once per day) when today's spend has reached dailyBudgetUsd. */
  private budgetPaused(now: number): boolean {
    const budget = this.cfg.dailyBudgetUsd;
    if (!budget) return false;
    const spent = this.store.costSince(startOfToday(now));
    if (spent < budget) return false;
    const day = String(startOfToday(now));
    if (this.store.getMeta("budget_paused_day") !== day) {
      this.store.setMeta("budget_paused_day", day);
      this.info(null, "budget-paused", `$${spent.toFixed(2)} spent today >= dailyBudgetUsd $${budget}`);
      this.notifyHuman(
        `Daily budget reached: $${spent.toFixed(2)} spent today (limit $${budget}). ` +
          `No new turns start until midnight; running turns finish. To continue today, raise dailyBudgetUsd and restart the daemon.`,
      );
    }
    return true;
  }

  private ready(live: Live, now: number) {
    return !live.inFlight && !live.compacting && !live.closing && live.retryAt <= now && !live.session.ended;
  }

  private openCount() {
    const attached = this.store.workers().filter((r) => r.state === "ATTACHED").length;
    return this.live.size + attached;
  }

  /** The idle worker unused the longest, with no mail and no background tasks. */
  private pickVictim(oldest: Map<string, number>): string | undefined {
    let best: { name: string; t: number } | undefined;
    for (const [name, live] of this.live) {
      const r = this.store.worker(name);
      if (r?.state !== "IDLE" || oldest.has(name) || live.inFlight || live.compacting || live.closing) continue;
      if (live.session.bgTasks.length) continue;
      const t = live.session.lastApiTime ?? r.last_api_time ?? 0;
      if (!best || t < best.t) best = { name, t };
    }
    return best?.name;
  }

  // ------------------------------------------------------------ open / deliver / close

  private open(name: string): boolean {
    const w = this.workerConfig(name);
    const r = this.store.worker(name)!;
    let resume = r.session_id ?? undefined;
    let preface: string | undefined;
    if (resume && !transcriptExists(this.cfg, resume)) {
      this.info(name, "transcript-missing", `session ${resume} cannot be resumed; starting fresh from notes`);
      preface =
        `(Note from AI Worker Manager: your previous conversation could not be restored. ` +
        `Read your notes file ${w.notes!.replaceAll("\\", "/")} to recover your context before continuing.)`;
      resume = undefined;
      this.store.updateWorker(name, { session_id: null, context_tokens: null });
    }

    let session: SessionLike;
    try {
      session = this.deps.createSession(this.options(w, resume), this.hooks(name));
    } catch (e) {
      this.openFailed(name, String(e));
      return false;
    }
    this.live.set(name, {
      session,
      inFlight: null,
      compacting: false,
      closing: false,
      interruptedAt: null,
      preface,
      retryAt: 0,
      failuresInRow: 0,
      // A resumed session's total continues from what its transcript saved (DESIGN.md §14).
      costBase: resume ? (r.session_cost ?? 0) : 0,
    });
    this.store.updateWorker(name, { state: "IDLE", idle_since: Date.now(), bg_tasks: 0 });
    this.info(name, "open", resume ? `resume ${resume}` : "new session");
    return true;
  }

  private async deliver(name: string) {
    const live = this.live.get(name);
    if (!live || !this.ready(live, Date.now())) return;
    const msgs = this.store.queued(name);
    if (!msgs.length) return;
    const ids = msgs.map((m) => m.id);
    const s = live.session;

    // Claim synchronously, before the first await.
    live.inFlight = ids;
    this.store.markInFlight(ids);
    this.store.updateWorker(name, { state: "BUSY", turn_started_at: Date.now() });

    try {
      const r = this.store.worker(name)!;
      const tokens = (await s.contextTokens()) ?? r.context_tokens ?? 0;
      const lastApi = s.lastApiTime ?? r.last_api_time ?? 0;
      const warm = Date.now() - lastApi < (this.cfg.cacheTtlSec - this.cfg.cacheMarginSec) * 1000;
      const limit = warm ? this.cfg.t2 : this.cfg.t1;
      this.store.updateWorker(name, { context_tokens: tokens });

      if (tokens >= limit) {
        live.compacting = true;
        this.store.updateWorker(name, { state: "COMPACTING" });
        this.info(name, "compact-start", `${tokens} tokens >= ${warm ? "T2" : "T1"} (${limit}), cache ${warm ? "warm" : "cold"}`);
        s.send("/compact");
        const cr = await s.nextResult(this.deps.compactTimeoutMs);
        live.compacting = false;
        if (!cr || s.ended || live.closing) throw new Error("compaction did not finish");
        const after = await s.contextTokens();
        this.store.updateWorker(name, { state: "BUSY", context_tokens: after ?? null, last_api_time: s.lastApiTime ?? null });
        this.info(name, "compact-done", `${tokens} -> ${after ?? "?"} tokens`);
      }

      if (s.ended || live.closing) throw new Error("session ended before delivery");
      s.send(formatBatch(msgs, live.preface));
      live.preface = undefined;
      this.info(name, "deliver", `${ids.length} message(s): ${ids.join(",")}`);
    } catch (e) {
      live.compacting = false;
      this.finishDelivery(name, false, String((e as Error)?.message ?? e));
      if (!s.ended && !live.closing) this.store.updateWorker(name, { state: "IDLE", idle_since: Date.now(), turn_started_at: null });
      this.kick();
    }
  }

  /** Complete or requeue the in-flight batch of an open worker. */
  private finishDelivery(name: string, ok: boolean, error?: string) {
    const live = this.live.get(name);
    const ids = live?.inFlight;
    if (!live || !ids) return;
    live.inFlight = null;
    if (ok) {
      this.store.setStatus(ids, "done");
      live.failuresInRow = 0;
      this.info(name, "turn-done", `${ids.length} message(s) done`);
      return;
    }
    live.failuresInRow++;
    live.retryAt = Date.now() + Math.min(this.deps.retryBaseMs * 2 ** (live.failuresInRow - 1), 5 * 60_000);
    const failed: string[] = [];
    for (const m of this.store.messages(ids)) {
      if (m.attempts >= this.cfg.maxRetries) failed.push(m.id);
    }
    this.store.setStatus(ids.filter((id) => !failed.includes(id)), "queued");
    if (failed.length) {
      this.store.setStatus(failed, "failed");
      this.notifyHuman(`Delivery to ${name} failed ${this.cfg.maxRetries} times; message(s) ${failed.join(", ")} marked failed. Last error: ${error}`);
    }
    this.info(name, "turn-failed", `${error ?? "error"}; requeued ${ids.length - failed.length}, failed ${failed.length}`);
  }

  private async closeWorker(name: string, reason: string) {
    const live = this.live.get(name);
    if (!live || live.closing) return;
    live.closing = true;
    this.store.updateWorker(name, { state: "CLOSING" });
    const s = live.session;
    if (s.bgTasks.length) {
      this.info(name, "stop-background", s.bgTasks.map((t) => t.description).join("; "));
      await s.stopBackgroundTasks();
    }
    const r = this.store.worker(name)!;
    this.store.updateWorker(name, {
      session_id: s.sessionId ?? r.session_id,
      last_api_time: s.lastApiTime ?? r.last_api_time,
    });
    s.close();
    if (live.inFlight) this.finishDelivery(name, false, `closed: ${reason}`);
    this.live.delete(name);
    this.store.updateWorker(name, { state: "CLOSED", bg_tasks: 0, turn_started_at: null });
    this.info(name, "close", reason);
  }

  private openFailed(name: string, error: string) {
    const prev = this.openBackoff.get(name)?.failures ?? 0;
    const failures = prev + 1;
    this.openBackoff.set(name, { failures, until: Date.now() + Math.min(this.deps.retryBaseMs * 2 ** prev, 10 * 60_000) });
    this.info(name, "open-failed", `${error} (attempt ${failures})`);
    if (failures === this.cfg.maxRetries) this.notifyHuman(`Worker ${name} failed to start ${failures} times. Last error: ${error}`);
  }

  // ------------------------------------------------------------ session hooks

  private hooks(name: string): SessionHooks {
    return {
      onTurnStart: () => {
        const live = this.live.get(name);
        const r = this.store.worker(name);
        // Persist the id as soon as it is known (not only at the end of the turn), so attach works mid-turn.
        const sid = live?.session.sessionId;
        if (sid && r && r.session_id !== sid) this.store.updateWorker(name, { session_id: sid });
        if (live && r?.state === "IDLE" && !live.inFlight) {
          // A turn we did not prompt: a background task finished (DESIGN.md §5).
          this.store.updateWorker(name, { state: "BUSY", turn_started_at: Date.now() });
          this.info(name, "self-turn", "worker started a turn by itself");
        }
      },
      onResult: (res: SDKResultMessage) => {
        const live = this.live.get(name);
        if (!live) return;
        this.recordUsage(name, live, res); // every turn costs, /compact turns included
        if (live.compacting) return; // deliver() awaits the compaction result itself
        const ok = res.subtype === "success" && !res.is_error;
        if (live.inFlight) this.finishDelivery(name, ok, ok ? undefined : res.subtype);
        else this.info(name, "self-turn-done", res.subtype);
        live.interruptedAt = null;
        this.store.updateWorker(name, {
          state: live.closing ? "CLOSING" : "IDLE",
          idle_since: Date.now(),
          turn_started_at: null,
          session_id: res.session_id,
          last_api_time: live.session.lastApiTime ?? null,
        });
        void live.session.contextTokens().then((t) => {
          if (t !== undefined) this.store.updateWorker(name, { context_tokens: t });
        });
        this.kick();
      },
      onCompact: (trigger: "manual" | "auto", preTokens: number) => {
        this.info(name, trigger === "auto" ? "auto-compact" : "compact-boundary", `trigger=${trigger} pre=${preTokens}`);
      },
      onBackgroundTasks: (count: number) => {
        this.store.updateWorker(name, { bg_tasks: count });
      },
      onEnded: (closing: boolean, error: unknown) => {
        const live = this.live.get(name);
        if (!live || closing || live.closing) return;
        // Unexpected end of the session process.
        const tail = live.session.stderr.join("").slice(-500);
        if (live.inFlight) this.finishDelivery(name, false, `session ended: ${String(error ?? "no error")}`);
        const r = this.store.worker(name);
        this.store.updateWorker(name, {
          state: "CLOSED",
          bg_tasks: 0,
          turn_started_at: null,
          session_id: live.session.sessionId ?? r?.session_id ?? null,
          last_api_time: live.session.lastApiTime ?? r?.last_api_time ?? null,
        });
        this.live.delete(name);
        this.openFailed(name, `session ended unexpectedly: ${String(error ?? "")} ${tail}`.trim());
        this.kick();
      },
    };
  }

  // ------------------------------------------------------------ stuck turns, attach/detach (DESIGN.md §6, §11)

  private async checkStuck(now: number) {
    for (const [name, live] of this.live) {
      const r = this.store.worker(name);
      if (r?.state !== "BUSY" || !r.turn_started_at) continue;
      if (now - r.turn_started_at <= this.cfg.busyTimeoutSec * 1000) continue;
      if (!live.interruptedAt) {
        live.interruptedAt = now;
        this.info(name, "interrupt", `turn running for ${Math.round((now - r.turn_started_at) / 60_000)} min`);
        this.notifyHuman(`Worker ${name} exceeded BUSY_TIMEOUT (${this.cfg.busyTimeoutSec}s); its turn was interrupted.`);
        void live.session.interrupt();
      } else if (now - live.interruptedAt > this.deps.interruptGraceMs) {
        await this.closeWorker(name, "stuck after interrupt");
      }
    }
  }

  private async handleRequests() {
    for (const r of this.store.workers()) {
      if (!r.request) continue;
      if (r.request === "detach") {
        if (r.state === "ATTACHED") {
          this.store.updateWorker(r.name, { state: "CLOSED", last_api_time: Date.now(), context_tokens: null });
          this.info(r.name, "detach", "back under manager control");
        }
        this.store.updateWorker(r.name, { request: null });
        continue;
      }
      // attach / attach-interrupt
      const live = this.live.get(r.name);
      if (!r.session_id && !live?.session.sessionId) {
        this.store.updateWorker(r.name, { request: null });
        this.info(r.name, "attach-refused", "worker has no session yet");
        continue;
      }
      if (r.state === "CLOSED") {
        this.attached(r);
      } else if (live && r.state === "IDLE" && !live.inFlight && !live.compacting) {
        await this.closeWorker(r.name, "attach requested");
        this.attached(this.store.worker(r.name)!);
      } else if (live && r.request === "attach-interrupt" && r.state === "BUSY" && !live.interruptedAt) {
        live.interruptedAt = Date.now();
        this.info(r.name, "interrupt", "attach --interrupt");
        void live.session.interrupt();
      }
    }
  }

  private attached(r: WorkerRow) {
    this.store.updateWorker(r.name, { state: "ATTACHED", request: null });
    this.info(r.name, "attach", `claude --resume ${r.session_id}`);
  }

  // ------------------------------------------------------------ shutdown

  private async shutdown() {
    if (this.shutDown) return;
    this.shutDown = true;
    clearInterval(this.timer);
    this.info(null, "stopping", "waiting for running turns");
    const until = Date.now() + this.deps.shutdownWaitMs;
    while ([...this.live.values()].some((l) => l.inFlight || l.compacting) && Date.now() < until) await sleep(500);
    for (const name of [...this.live.keys()]) await this.closeWorker(name, "shutdown");
    this.store.setMeta("stop", null);
    this.store.setMeta("daemon_pid", null);
    this.store.setMeta("heartbeat", null);
    this.info(null, "stopped", "");
    this.resolveStopped?.();
  }

  // ------------------------------------------------------------ helpers

  private workerConfig(name: string): WorkerConfig {
    const w = this.cfg.workers.find((x) => x.name === name);
    if (!w) throw new Error(`unknown worker ${name}`);
    return w;
  }

  private options(w: WorkerConfig, resume: string | undefined): Options {
    const { cfg } = this;
    const model = w.model ?? cfg.model;
    const auth = cfg.inheritAuthFromUserSettings ? readUserAuth() : {};
    const extraModelSettings = (cfg.settings.modelSettings ?? {}) as Record<string, unknown>;
    const settings = {
      ...(auth.apiKeyHelper ? { apiKeyHelper: auth.apiKeyHelper } : {}),
      ...cfg.settings,
      modelSettings: {
        ...extraModelSettings,
        [model]: { effortLevel: w.effort ?? cfg.effort, autoCompactWindow: cfg.autoCompactWindow },
      },
    } as Settings;
    return {
      cwd: w.workdir,
      model,
      resume,
      settingSources: ["project"],
      settings,
      env: workerEnv(cfg, w.name),
      permissionMode: "dontAsk",
      allowedTools: [...(w.allowedTools ?? DEFAULT_ALLOWED_TOOLS), SEND_MESSAGE_TOOL],
      disallowedTools: w.disallowedTools ?? [],
      additionalDirectories: [path.dirname(w.notes!)],
      hooks: { PreToolUse: [notesFileHook(w.notes!)] },
      mcpServers: { [AWM_SERVER]: awmServer(this.store, cfg, w.name, () => this.kick()) },
      systemPrompt: { type: "preset", preset: "claude_code", append: systemPromptAppend(cfg, w) },
    };
  }

  /**
   * The SDK reports a running total per session (total_cost_usd), which continues
   * across resume. The cost of this turn is the increase since the last result.
   */
  private recordUsage(name: string, live: Live, res: SDKResultMessage) {
    const total = typeof res.total_cost_usd === "number" ? res.total_cost_usd : 0;
    // A total below the base means the running total was reset (e.g. a fresh session or /clear).
    const cost = total >= live.costBase ? total - live.costBase : total;
    if (total > 0) {
      live.costBase = total;
      this.store.updateWorker(name, { session_cost: total });
    }
    const u = (res.usage ?? {}) as {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    this.store.addUsage({
      time: Date.now(),
      worker: name,
      session_id: res.session_id ?? null,
      cost_usd: cost,
      input_tokens: u.input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
      cache_read_tokens: u.cache_read_input_tokens ?? 0,
      cache_write_tokens: u.cache_creation_input_tokens ?? 0,
    });
  }

  private notifyHuman(body: string) {
    const id = newId("m");
    this.store.insertMessage({
      id,
      from_name: "system",
      to_name: "human",
      time: Date.now(),
      body,
      reply_to: null,
      thread_id: newId("t"),
      hops: 1,
      status: "queued",
    });
  }

  private printHumanMessages() {
    const msgs = this.store.messagesTo("human", this.humanSince - 1).filter((m) => !this.humanPrinted.has(m.id));
    for (const m of msgs) {
      this.humanPrinted.add(m.id);
      this.humanSince = Math.max(this.humanSince, m.time);
      const t = new Date(m.time).toLocaleTimeString();
      this.deps.log(`\n\x1b[1m[${t}] message for human from ${m.from_name}\x1b[0m (id=${m.id}${m.reply_to ? ` reply_to=${m.reply_to}` : ""})\n${m.body}\n`);
      if (this.cfg.notify) {
        try {
          this.deps.notify(m.from_name, m.body);
        } catch (e) {
          this.deps.log(`[${t}] notify failed - ${String((e as Error)?.message ?? e)}`);
        }
      }
    }
  }

  private info(worker: string | null, kind: string, detail: string) {
    this.store.event(worker, kind, detail);
    const t = new Date().toLocaleTimeString();
    this.deps.log(`[${t}] ${worker ? `${worker}: ` : ""}${kind}${detail ? ` - ${detail}` : ""}`);
  }
}
