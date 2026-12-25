import type { Options, SDKAssistantMessageError, SDKResultMessage, Settings } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AWM_SERVER,
  claudeConfigDir,
  DEFAULT_ALLOWED_TOOLS,
  keepWarmFor,
  permissionModeFor,
  pools,
  readUserAuth,
  selfCompactFor,
  transcriptExists,
  workerEnv,
  type Config,
  type WorkerConfig,
} from "./config.ts";
import { goalCommand, goalCondition, goalState, isClear, lastGoalRecord, parseGoal, type GoalRecord, type WorkerGoal } from "./goal.ts";
import { formatBatch, releaseScheduled, sendGoal, sendMessage } from "./messages.ts";
import { applyToastReads, createNotifier, notifyDir, type Notifier } from "./notify.ts";
import { promptHash, systemPromptAppend } from "./prompt.ts";
import { WorkerSession, type SessionFactory, type SessionHooks, type SessionLike } from "./session.ts";
import { notesFileHook } from "./hooks.ts";
import { runnerAlive, sweepJobs, type JobAlive } from "./jobs.ts";
import { breakEvenRefreshes, CacheProxy, priceOf, refreshCost, type CacheProxyLike, type Price, type WarmEntry } from "./keepwarm.ts";
import { relayRound, sshTransport, type RelayTransport } from "./peers.ts";
import { runScript, SHUTDOWN_DELAY_SEC, shutdownCommand, shutdownComputer } from "./power.ts";
import { newId, startOfToday, type MessageRow, type Store, type TurnKind, type WorkerRow } from "./store.ts";
import { COMPACT_TOOL, SEND_MESSAGE_TOOL, awmServer } from "./tools.ts";
import { syncSelfCompact } from "./self-compact.ts";
import { nudgeBody, nudgesFor, parseNudgeState, parseTodo, readTodo, todoHash, type TodoList } from "./todo.ts";
import { transcriptFile } from "./watch.ts";
import { transcriptCost } from "./adopt.ts";

/** Injectable dependencies and timings (tests shrink the timings and fake the sessions). */
export interface ManagerDeps {
  createSession: SessionFactory;
  log: (line: string) => void;
  /** Desktop notification for each message to the human (when `cfg.notify`). Default: the real one (src/notify.ts). */
  notify: Notifier;
  tickMs: number;
  compactTimeoutMs: number;
  /** Longest wait for a closed session's process to save its cost total before the session is resumed right away (`reopen`). */
  closeSettleMs: number;
  interruptGraceMs: number;
  shutdownWaitMs: number;
  /** First retry delay after a failed turn or failed open; doubles per failure, capped. */
  retryBaseMs: number;
  /** First pause after an account-wide API failure (DESIGN.md §13); doubles per failed probe, capped at outageMaxMs. */
  outageBaseMs: number;
  outageMaxMs: number;
  handleSignals: boolean;
  /** Turns the computer off (shutdown mode, DESIGN.md §15.5). Default: `shutdownComputer`. Rejects on failure. */
  shutdownComputer: () => Promise<void>;
  /** Runs `cfg.shutdownScript` before that. Default: `runScript` (src/power.ts). */
  runScript: typeof runScript;
  /** After the shutdown command, deliveries stay paused this long; if the daemon is still alive then, it was cancelled. */
  powerOffWaitMs: number;
  /** One relay round trip with a peer machine (DESIGN.md §17). Default: over ssh. */
  relay: RelayTransport;
  /** Whether a detached job's runner still runs (DESIGN.md §8). Default: `runnerAlive`. */
  jobAlive: JobAlive;
  /** How often running jobs are checked for a runner that disappeared. */
  jobSweepMs: number;
  /** The proxy that keeps caches warm (DESIGN.md §20). Default: `CacheProxy` on localhost. */
  cacheProxy: (log: (line: string) => void) => CacheProxyLike;
}

/**
 * Error labels (the synthetic assistant message's `error`) that mean the API
 * refused the request for reasons outside the message: limits, credentials,
 * an overloaded or unreachable API or gateway. Measured by probe t9: 429 ->
 * "rate_limit", 401 -> "authentication_failed", 529 and connection refused ->
 * "server_error" (DESIGN.md §16.4).
 */
const ACCOUNT_WIDE_ERRORS = new Set<string>([
  "rate_limit",
  "overloaded",
  "server_error",
  "authentication_failed",
  "billing_error",
  "oauth_org_not_allowed",
  "account_on_hold",
  "cloud_credential_error",
]);

/** A short reason when a failed turn is an account-wide API failure, else null (a per-message failure). */
export function accountWideError(res: SDKResultMessage, apiError?: SDKAssistantMessageError): string | null {
  if (!res.is_error) return null;
  const status = (res as { api_error_status?: number | null }).api_error_status ?? null;
  if (apiError && ACCOUNT_WIDE_ERRORS.has(apiError)) return status ? `${apiError} (HTTP ${status})` : apiError;
  if (status !== null && ([401, 402, 403, 429].includes(status) || status >= 500)) return `HTTP ${status}`;
  return null;
}

/** Whether the worker has written anything to its notes file yet. */
function notesWritten(file: string): boolean {
  try {
    return fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

const DEFAULT_DEPS: Omit<ManagerDeps, "notify"> = {
  createSession: (options, hooks) => new WorkerSession(options, hooks),
  log: (line) => console.log(line),
  tickMs: 1000,
  compactTimeoutMs: 15 * 60_000,
  closeSettleMs: 3_000, // the SDK kills the process about 2 s after close()
  interruptGraceMs: 60_000,
  shutdownWaitMs: 60_000,
  retryBaseMs: 15_000,
  outageBaseMs: 5 * 60_000,
  outageMaxMs: 30 * 60_000,
  handleSignals: true,
  shutdownComputer,
  runScript,
  powerOffWaitMs: (SHUTDOWN_DELAY_SEC + 30) * 1000,
  relay: sshTransport,
  jobAlive: runnerAlive,
  jobSweepMs: 10_000,
  cacheProxy: (log) => new CacheProxy(log),
};

/** Keep-warm progress of one stored request (DESIGN.md §20). In memory: a daemon restart starts over. */
interface WarmState {
  entryId: number;
  /** Refreshes allowed for this request; 0 = not kept warm. */
  max: number;
  count: number;
  cost: number;
  /** Start of the last refresh (the cache lives from a request's start). */
  lastAt: number;
  refreshing: boolean;
  /** No more refreshes for this request. */
  ended: boolean;
}

/** Relay state of a peer this machine connects to (DESIGN.md §17). */
interface PeerLink {
  running: boolean;
  /** Next regular round. */
  dueAt: number;
  /** Start of the last round: outbound mail newer than this goes out at once. */
  lastStart: number;
  /** Ids the last round fetched, acked in the next one. */
  ack: string[];
  failures: number;
}

/** A power-off under way (shutdown mode, DESIGN.md §15.5); mirrored in meta.power_off for `awm status`. */
interface PowerOff {
  until: number;
  step: "script" | "command" | "countdown";
  /** When the computer turns off (countdown only). */
  at?: number;
}

/** Transcript timestamps vs Date.now(): the same clock, but written a moment apart. */
const CLOCK_SLACK_MS = 2_000;

/** Dollars with cents of cents: keep-warm refreshes cost fractions of a cent. */
const usdExact = (n: number) => `$${n.toFixed(4)}`;

const resultText = (res: SDKResultMessage) => ("result" in res && typeof res.result === "string" ? res.result.trim() : "");

/** In-memory state of an open worker. The DB row holds the durable part. */
interface Live {
  session: SessionLike;
  inFlight: string[] | null;
  /** When the in-flight batch was claimed: messages the worker sent since then answer it. */
  deliveredAt?: number;
  compacting: boolean;
  /** The SDK reported it is compacting (workers.compacting_since is set). */
  sdkCompacting?: boolean;
  closing: boolean;
  interruptedAt: number | null;
  /** Prepended to the next delivery (e.g. "your transcript was lost"). */
  preface?: string;
  /** promptHash() to store once the first delivery (with its preface) has been sent. */
  promptHash?: string;
  /** No delivery before this time (backoff after a failed turn). */
  retryAt: number;
  failuresInRow: number;
  /** Last cumulative total_cost_usd of this session; per-turn cost = new total - costBase. */
  costBase: number;
  /** Set by onResult when the last turn failed account-wide; deliver() reads it for a failed /compact. */
  lastOutage: string | null;
  /** Context size last written by onApiCall; the blocks of one response repeat it, so they skip the write. */
  apiTokens?: number;
  /** The SDK auto-compacted during the current turn: sizes before and after (the turn's kind and compact_pre/post). */
  autoCompact?: { pre: number; post: number | null };
  /** last_api_time of the idle period an idle compaction was tried for: one try per idle period. */
  idleCompactFor?: number;
  /** Opened beyond M only to compact before its cache expires (`compactClosed`); not counted in openCount, closed right after. */
  extra?: boolean;
  /** When the current turn's system/init arrived (the usage row's start_time). */
  turnStart?: number;
  /** deliver() sent a note as a turn of its own before a goal, and awaits its result itself. */
  prep?: boolean;
  /** Human mail of a turn that ended to compact itself and go on after: still to be answered (`checkHumanReply`). */
  owedReply?: string[];
  /** Whether the session was opened with the compact_context tool (DESIGN.md §7). */
  selfCompact: boolean;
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
  /**
   * Account-wide API failure (DESIGN.md §13): no deliveries before `until`;
   * after it, one test delivery at a time until a turn succeeds.
   */
  private outage: { since: number; failures: number; until: number; reason: string; lastProbe: string } | null = null;
  /**
   * Shutdown mode (DESIGN.md §15.5): set once the mode is on and the team is
   * not done, so turning the mode on while nothing runs, or a daemon start
   * (every worker CLOSED), never powers off by itself.
   */
  private shutdownArmed = false;
  /** Shutdown mode fired: the script or the shutdown command runs, or the countdown is on. No new turns until `until`. */
  private powerOff: PowerOff | null = null;
  private readonly links = new Map<string, PeerLink>();
  /** Todo list (DESIGN.md §19): since when the team has been done without a break; null while it works. */
  private todoQuietSince: number | null = null;
  /** The last error reading the todo file, logged once. */
  private todoError: string | null = null;
  /** Last check of running jobs for a runner that disappeared (sweepJobs). */
  private jobsSweptAt = 0;
  /** resetsAt of the last "rejected" rate_limit_event (claude.ai sign-ins only), in ms. */
  private rateLimitResetsAt: number | undefined;
  /** Keep-warm proxy (DESIGN.md §20); set while running when a worker has keepWarm on. */
  private proxy?: CacheProxyLike;
  private readonly warm = new Map<string, WarmState>();
  /** Models without a known price, reported once. */
  private readonly unpriced = new Set<string>();
  /** Workers whose idle compaction failed: keep-warm does not open them to try again at T2, until a turn succeeds. */
  private readonly compactFailed = new Set<string>();

  constructor(cfg: Config, store: Store, deps: Partial<ManagerDeps> = {}) {
    this.cfg = cfg;
    this.store = store;
    const merged = { ...DEFAULT_DEPS, ...deps };
    this.deps = { ...merged, notify: deps.notify ?? createNotifier(merged.log, { dir: notifyDir(cfg) }) };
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
    syncSelfCompact(store, cfg);
    store.setMeta("stop", null);
    store.setMeta("outage", null);
    store.setMeta("power_off", null);
    store.setMeta("daemon_pid", String(process.pid));
    store.setMeta("heartbeat", String(Date.now()));
    this.info(null, "start", `pid=${process.pid} workers=${cfg.workers.map((w) => w.name).join(",")} M=${cfg.maxOpen}`);
    await this.startProxy();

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
    syncSelfCompact(store, cfg);

    // Scheduled messages that are due become mail now, before anything looks at the queues (DESIGN.md §11).
    for (const m of releaseScheduled(store, now)) this.info(m.to_name, "scheduled-due", `${m.id} from ${m.from_name}`);
    this.printHumanMessages();
    this.takeToastReads();
    await this.handleRequests();
    this.relayPeers(now);
    this.sweepJobs(now);
    const overBudget = this.budgetPaused(now);
    await this.checkStuck(now, overBudget);
    const paused = this.poweringOff(now) || overBudget;
    // How many deliveries may start this tick: none while paused, one at a time while probing an outage.
    let slots = paused ? 0 : this.deliverySlots(now);
    const mayStart = slots > 0;
    // While nothing may start, pool mail stays in its pool, for whichever member is free later.
    if (slots > 0) this.assignPoolMail(now);

    const configured = new Set(cfg.workers.map((w) => w.name));
    const rows = new Map(
      store
        .workers()
        .filter((r) => configured.has(r.name))
        .map((r) => [r.name, r]),
    );
    const oldest = store.oldestQueued();

    // While probing, try a different worker than last time when one has mail,
    // so one message that keeps failing cannot hold the whole team.
    const skipProbe = (name: string) =>
      !!this.outage &&
      name === this.outage.lastProbe &&
      [...rows.values()].some((r) => r.name !== name && (r.state === "IDLE" || r.state === "CLOSED") && !r.request && oldest.has(r.name));

    // 1. Deliver to open idle workers.
    for (const [name, live] of this.live) {
      if (slots <= 0) break;
      const r = rows.get(name);
      if (r?.state === "IDLE" && !r.request && oldest.has(name) && this.ready(live, now) && !skipProbe(name)) {
        // `awm self-compact` changed since it opened: the tool and the prompt are set at open, so resume it anew;
        // a later tick delivers. Not while background tasks run (closing would stop them); a later delivery does it.
        const on = selfCompactFor(cfg, this.workerConfig(name)).enabled;
        if (on !== live.selfCompact && !live.session.bgTasks.length) {
          void this.reopen(name, `self-compact turned ${on ? "on" : "off"}, reopening`);
          continue;
        }
        slots--;
        void this.deliver(name);
      }
    }

    // 2. Open closed workers with mail, oldest waiting message first.
    const waiting = [...rows.values()]
      .filter((r) => r.state === "CLOSED" && !r.request && oldest.has(r.name) && !skipProbe(r.name))
      .filter((r) => (this.openBackoff.get(r.name)?.until ?? 0) <= now)
      .sort((a, b) => oldest.get(a.name)! - oldest.get(b.name)!);
    for (const w of waiting) {
      if (slots <= 0) break;
      slots--;
      if (this.openCount() >= cfg.maxOpen) {
        const victim = this.pickVictim(oldest);
        if (!victim) break;
        await this.closeWorker(victim, `preempted for ${w.name}`);
      }
      if (this.open(w.name)) void this.deliver(w.name);
    }

    // Compactions asked for with `awm compact`: after the deliveries, so mail gets the slots (and an outage's probe) first.
    this.compactRequested(now, slots);

    // Keep resting workers' caches warm (DESIGN.md §20), only while new API calls may start
    // (slots is Infinity only when no pause or outage holds them back). Before step 3, so
    // idle compaction sees which caches keep-warm holds.
    this.keepWarm(now, slots === Infinity);
    if (slots === Infinity) this.compactWarmClosed(now);

    // 3. Close idle workers past the cache lifetime. An idle worker at or over T2 is compacted
    //    right away, while its cache is warm; one at or over T1 in the last CACHE_MARGIN before
    //    the cache goes cold. Either is closed after.
    for (const [name, live] of this.live) {
      const r = store.worker(name);
      if (!r || r.state !== "IDLE" || oldest.has(name) || live.inFlight || live.closing || live.compacting) continue;
      // Idle close goes by the session's own last API call: keep-warm refreshes do not hold the slot (DESIGN.md §20).
      const own = live.session.lastApiTime ?? r.last_api_time ?? r.idle_since ?? now;
      // The cache goes cold after the later of that and the last refresh, unless keep-warm refreshes it again first.
      const lastApi = Math.max(own, r.last_api_time ?? 0);
      const left = lastApi + cfg.cacheTtlSec * 1000 - now;
      const mayCompact = slots === Infinity && !r.request && live.idleCompactFor !== lastApi && this.ready(live, now);
      const tokens = r.context_tokens ?? 0;
      // Over T2 the next delivery compacts anyway: do it now, not after keeping the big context warm (DESIGN.md §7).
      if (mayCompact && left > cfg.cacheMarginSec * 1000 && tokens >= cfg.t2) {
        void this.compactIdle(name, lastApi, "T2");
        continue;
      }
      if (mayCompact && left >= 0 && left <= cfg.cacheMarginSec * 1000 && tokens >= cfg.t1 && !this.keptWarm(name)) {
        void this.compactIdle(name, lastApi);
        continue;
      }
      if (now - own <= cfg.cacheTtlSec * 1000) continue;
      const bg = live.session.bgTasks.length;
      if (bg && now - (r.idle_since ?? now) <= cfg.bgHoldMaxSec * 1000) continue;
      await this.closeWorker(name, bg ? `idle, ${bg} background task(s) held past BG_HOLD_MAX` : "idle past cache lifetime");
    }

    // 4. Todo list: remind its keeper when the team has stopped with open items.
    this.checkTodo(now, mayStart);

    // 5. Shutdown mode: power off once every worker is closed.
    this.checkShutdownMode(slots === Infinity);
  }

  /**
   * Shutdown mode (`awm shutdown-mode on`, DESIGN.md §15.5). The team is done
   * when every worker is CLOSED with no attach/detach request and no message
   * waits for a worker or a pool (mail for the human does not count). The
   * computer is turned off when the team becomes done after it was seen not
   * done while the mode was on. The mode turns itself off when it fires.
   * Before that, kept-warm workers at or over T1 are compacted on their warm
   * cache (`compactBeforeShutdown`); `mayCall` is false during a pause. A
   * message still scheduled for a worker or a peer holds it off.
   */
  private checkShutdownMode(mayCall: boolean) {
    const { cfg, store } = this;
    if (this.powerOff || !store.getMeta("shutdown_mode")) {
      this.shutdownArmed = false;
      return;
    }
    // Open todo items the keeper will still be reminded of are work, like queued mail (DESIGN.md §19).
    if (!this.teamDone() || this.todoPending()) {
      this.shutdownArmed = true;
      return;
    }
    if (!this.shutdownArmed) return;
    // A relay round under way may bring mail: wait for it. It is not work by itself (it runs every pollSec).
    if (this.relayRunning()) return;
    // Work still scheduled for a worker or a peer: stay on for it (DESIGN.md §11). Not work by itself
    // either, so it does not arm the mode; a reminder for the human does not count.
    if (store.scheduled().some((m) => m.to_name !== "human")) return;
    // Opening them makes the team busy again: the computer goes off once they have closed.
    if (mayCall && this.compactBeforeShutdown(Date.now())) return;
    this.shutdownArmed = false;
    store.setMeta("shutdown_mode", null);
    // No new turn starts from here on; the run happens outside the tick, so the heartbeat keeps going.
    this.setPowerOff({ until: Infinity, step: cfg.shutdownScript ? "script" : "command" });
    this.info(null, "shutdown-computer", `all workers closed, no mail waiting${cfg.shutdownScript ? "; running the shutdown script first" : ""}`);
    void this.powerOffComputer();
  }

  /**
   * The team is done (DESIGN.md §15.5): every worker is CLOSED with no
   * attach/detach request, no session is open, no message waits for a
   * worker, a pool or a reachable peer, and no detached job runs (§8). Mail
   * for the human does not count.
   */
  private teamDone(): boolean {
    const { cfg, store } = this;
    const names = new Set([...cfg.workers.map((w) => w.name), ...pools(cfg).keys()]);
    const rows = store.workers().filter((r) => names.has(r.name));
    const mail = [...store.queuedCounts().keys()].some((to) => names.has(to));
    if (this.live.size || mail || this.outboundPending() || store.runningJobs().length) return false;
    return rows.every((r) => r.state === "CLOSED" && !r.request);
  }

  /** Detached jobs whose runner disappeared: their owners are told (DESIGN.md §8). */
  private sweepJobs(now: number) {
    if (now - this.jobsSweptAt < this.deps.jobSweepMs) return;
    this.jobsSweptAt = now;
    for (const j of sweepJobs(this.store, this.cfg, this.deps.jobAlive, now)) this.info(j.owner, "job-lost", `${j.id} ${j.name}: ${j.detail}`);
  }

  private relayRunning(): boolean {
    return [...this.links.values()].some((l) => l.running);
  }

  // ------------------------------------------------------------ todo list (DESIGN.md §19)

  /** The todo file's items and hash; null (logged once) when it cannot be read. */
  private todoList(): (TodoList & { hash: string }) | null {
    const t = this.cfg.todo!;
    try {
      const text = readTodo(t.file);
      this.todoError = null;
      return { ...parseTodo(text), hash: todoHash(text) };
    } catch (e) {
      const err = String((e as Error)?.message ?? e);
      if (err !== this.todoError) this.info(t.worker, "todo-unreadable", err);
      this.todoError = err;
      return null;
    }
  }

  /**
   * Open items not yet reported as stuck: the keeper will still be reminded of
   * them, or the human told. Shutdown mode waits for them.
   */
  private todoPending(): boolean {
    if (!this.cfg.todo) return false;
    const list = this.todoList();
    if (!list?.open.length) return false;
    const state = parseNudgeState(this.store.getMeta("todo_nudge"));
    return !(state?.hash === list.hash && state.stalled);
  }

  /**
   * Once the team has been done for quietSec and the todo list still has open
   * ([ ]) items, queue a reminder from "system" to the worker that keeps it.
   * After maxNudges reminders with the file unchanged, tell the human once and
   * stop until the file changes (meta.todo_nudge keeps the count across restarts).
   */
  private checkTodo(now: number, mayStart: boolean) {
    const { cfg, store } = this;
    const t = cfg.todo;
    if (!t) return;
    if (!this.teamDone() || this.relayRunning()) {
      this.todoQuietSince = null;
      return;
    }
    this.todoQuietSince ??= now;
    if (now - this.todoQuietSince < t.quietSec * 1000) return;
    const list = this.todoList();
    if (!list?.open.length) return;
    const state = parseNudgeState(store.getMeta("todo_nudge"));
    const sent = nudgesFor(state, list.hash);
    if (sent >= t.maxNudges) {
      if (state!.stalled) return;
      store.setMeta("todo_nudge", JSON.stringify({ ...state, stalled: true }));
      this.info(t.worker, "todo-stalled", `${list.open.length} open item(s), file unchanged after ${sent} reminder(s)`);
      this.notifyHuman(
        `The todo list ${t.file} still has ${list.open.length} open item(s), but it did not change after ${sent} reminder(s) to ${t.worker}. ` +
          `No more reminders until the file changes. Edit it (or ask ${t.worker} to) to go on, or mark the items that wait for something [~] or [!].`,
      );
      return;
    }
    // Like any mail, the reminder waits while the budget, an outage or a power-off holds back new turns.
    if (!mayStart) return;
    const n = sent + 1;
    store.insertMessage({
      id: newId("m"),
      from_name: "system",
      to_name: t.worker,
      time: now,
      body: nudgeBody(t, list.open, n),
      reply_to: null,
      thread_id: newId("t"),
      hops: 1,
      status: "queued",
    });
    store.setMeta("todo_nudge", JSON.stringify({ hash: list.hash, count: n, at: now }));
    this.todoQuietSince = null;
    this.info(t.worker, "todo-nudge", `${list.open.length} open item(s); reminder ${n} of ${t.maxNudges}`);
    this.kick();
  }

  /**
   * Mail for a peer machine this machine connects to, while that peer is
   * reachable: it keeps shutdown mode waiting until it is sent. Mail for an
   * unreachable peer, or for a passive peer (which fetches it itself) does not.
   */
  private outboundPending(): boolean {
    return Object.entries(this.cfg.peers).some(
      ([name, peer]) => !peer.passive && !this.links.get(name)?.failures && this.store.outboundCount(name) > 0,
    );
  }

  // ------------------------------------------------------------ peer machines (DESIGN.md §17)

  /** Starts a relay round with each peer this machine connects to, when due or when new mail for it waits. */
  private relayPeers(now: number) {
    for (const [name, peer] of Object.entries(this.cfg.peers)) {
      if (peer.passive) continue;
      let link = this.links.get(name);
      if (!link) this.links.set(name, (link = { running: false, dueAt: 0, lastStart: 0, ack: [], failures: 0 }));
      if (link.running) continue;
      const fresh = !link.failures && this.store.outboundTo(name).some((m) => m.time >= link.lastStart);
      if (now < link.dueAt && !fresh) continue;
      void this.relayOnce(name, link);
    }
  }

  private async relayOnce(name: string, link: PeerLink) {
    const peer = this.cfg.peers[name];
    link.running = true;
    link.lastStart = Date.now();
    try {
      const r = await relayRound(this.store, this.cfg, name, this.deps.relay, link.ack);
      if (link.failures) this.info(name, "relay-ok", `connected again after ${link.failures} failed round(s)`);
      if (r.sent || r.refused || r.received) {
        this.info(name, "relay", `sent ${r.sent}${r.refused ? `, refused by ${name} ${r.refused}` : ""}, received ${r.received}`);
      }
      link.failures = 0;
      // Fetched messages are acked by the next round: run it now rather than a pollSec later.
      link.dueAt = r.ack.length ? 0 : Date.now() + peer.pollSec * 1000;
      link.ack = r.ack;
    } catch (e) {
      const err = String((e as Error)?.message ?? e).slice(0, 500);
      link.failures++;
      link.dueAt = Date.now() + peer.pollSec * 1000;
      this.store.updatePeer(name, { last_error: err, last_error_time: Date.now(), failures: link.failures });
      // Once per outage: a peer that is off for hours would otherwise log every round.
      if (link.failures === 1) this.info(name, "relay-failed", `${err}; retrying every ${peer.pollSec} s`);
    } finally {
      link.running = false;
      this.kick();
    }
  }

  /** Runs the shutdown script (if any), then the shutdown command (DESIGN.md §15.5). */
  private async powerOffComputer() {
    const { cfg } = this;
    let scriptNote = "";
    if (cfg.shutdownScript) {
      this.info(null, "shutdown-script", `${cfg.shutdownScript} (timeout ${cfg.shutdownScriptTimeoutSec} s)`);
      const r = await this.deps.runScript(cfg.shutdownScript, {
        cwd: path.dirname(cfg.configPath),
        timeoutMs: cfg.shutdownScriptTimeoutSec * 1000,
        env: { ...process.env, AWM_CONFIG: cfg.configPath },
      });
      this.info(null, r.ok ? "shutdown-script-done" : "shutdown-script-failed", r.detail);
      if (!r.ok) scriptNote = ` The shutdown script failed (${r.detail}); shutting down anyway.`;
    }
    if (this.shutDown) return; // `awm stop` while the script ran: leave the computer on
    const { cancel } = shutdownCommand();
    try {
      this.setPowerOff({ until: Infinity, step: "command" });
      await this.deps.shutdownComputer();
      this.setPowerOff({ until: Date.now() + this.deps.powerOffWaitMs, step: "countdown", at: Date.now() + SHUTDOWN_DELAY_SEC * 1000 });
      this.info(null, "shutdown-started", `powering off in ${SHUTDOWN_DELAY_SEC} s`);
      this.notifyHuman(
        `Shutdown mode: all workers are closed and no mail is waiting, so the computer shuts down in ${SHUTDOWN_DELAY_SEC} s.${scriptNote} ` +
          `To cancel, run: ${cancel}. Shutdown mode is now off.`,
      );
    } catch (e) {
      const err = String((e as Error)?.message ?? e);
      this.setPowerOff(null);
      this.info(null, "shutdown-failed", err);
      this.notifyHuman(`Shutdown mode: the computer could not be shut down (${err}).${scriptNote} Shutdown mode is now off.`);
    }
    // Shown now: the next tick may never come.
    this.printHumanMessages();
    this.kick();
  }

  /** True while a power-off is under way: no new turns start (and the human may still cancel the countdown). */
  private poweringOff(now: number): boolean {
    const p = this.powerOff;
    if (!p) return false;
    if (now < p.until) return true;
    this.setPowerOff(null);
    this.info(null, "shutdown-cancelled", "the computer is still on after the countdown; deliveries resumed");
    return false;
  }

  private setPowerOff(p: PowerOff | null) {
    this.powerOff = p;
    this.store.setMeta("power_off", p ? JSON.stringify({ step: p.step, at: p.at }) : null);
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

  private deliverySlots(now: number): number {
    const o = this.outage;
    if (!o) return Infinity;
    if (now < o.until) return 0;
    const busy = [...this.live.values()].some((l) => l.inFlight || l.compacting);
    return busy ? 0 : 1;
  }

  /** A turn failed account-wide: pause every delivery (DESIGN.md §13). */
  private enterOutage(worker: string, reason: string) {
    const now = Date.now();
    const o = this.outage;
    // A turn that was already running when the pause began does not extend it.
    if (o && now < o.until) return;
    const failures = (o?.failures ?? 0) + 1;
    const reset = this.rateLimitResetsAt && this.rateLimitResetsAt > now ? this.rateLimitResetsAt : undefined;
    const until = reset ?? now + Math.min(this.deps.outageBaseMs * 2 ** (failures - 1), this.deps.outageMaxMs);
    this.outage = { since: o?.since ?? now, failures, until, reason, lastProbe: worker };
    this.store.setMeta("outage", JSON.stringify({ since: this.outage.since, until, reason }));
    const at = new Date(until).toLocaleTimeString();
    this.info(worker, "api-unavailable", `${reason}; deliveries paused until ${at} (failure ${failures})`);
    if (failures === 1) {
      const hint = /auth|credential|oauth|account|billing|HTTP 40[123]/.test(reason)
        ? "Check the credentials (apiKeyHelper, gateway, account)."
        : /rate_limit|HTTP 429/.test(reason)
          ? "A rate or usage limit was reached."
          : "The API or the gateway is unavailable.";
      this.notifyHuman(
        `The API refused ${worker}'s turn: ${reason}. ${hint} All deliveries are paused; queued messages are kept ` +
          `and do not use up their retries. From ${at} the manager tries one message at a time (the wait grows up to ` +
          `${Math.round(this.deps.outageMaxMs / 60_000)} min) and tells you when it works again.`,
      );
    }
  }

  private endOutage(worker: string) {
    const o = this.outage;
    if (!o) return;
    this.outage = null;
    this.rateLimitResetsAt = undefined;
    this.store.setMeta("outage", null);
    const min = Math.max(1, Math.round((Date.now() - o.since) / 60_000));
    this.info(worker, "api-available", `turn succeeded after ${o.failures} failure(s) over ~${min} min`);
    this.notifyHuman(`The API works again (${worker}'s turn succeeded after about ${min} min); deliveries resumed.`);
  }

  private ready(live: Live, now: number) {
    return !live.inFlight && !live.compacting && !live.closing && live.retryAt <= now && !live.session.ended;
  }

  private openCount() {
    const attached = this.store.workers().filter((r) => r.state === "ATTACHED").length;
    let extra = 0;
    for (const l of this.live.values()) if (l.extra) extra++;
    return this.live.size - extra + attached;
  }

  /**
   * An open worker that may be closed to make room: idle, no mail, no background
   * tasks, context below T1. A worker at or over T1 would need a cold compaction
   * on resume; it is left for idle compaction (step 3) to compact while warm.
   */
  private isVictim(name: string, oldest: Map<string, number>): boolean {
    const live = this.live.get(name);
    const r = this.store.worker(name);
    if (!live || r?.state !== "IDLE" || oldest.has(name) || live.inFlight || live.compacting || live.closing) return false;
    return !live.session.bgTasks.length && (r.context_tokens ?? 0) < this.cfg.t1;
  }

  /** The idle worker unused the longest among the victims (`isVictim`). None when preemption is off. */
  private pickVictim(oldest: Map<string, number>): string | undefined {
    if (!this.cfg.preempt) return undefined;
    let best: { name: string; t: number } | undefined;
    for (const [name, live] of this.live) {
      if (!this.isVictim(name, oldest)) continue;
      const t = live.session.lastApiTime ?? this.store.worker(name)?.last_api_time ?? 0;
      if (!best || t < best.t) best = { name, t };
    }
    return best?.name;
  }

  // ------------------------------------------------------------ worker pools (DESIGN.md §6)

  /**
   * Gives each queued pool message to one member. A reply in a thread that a
   * member already worked on goes to that member (it has the context), even
   * while it is busy. Anything else goes to a free member (no mail of its
   * own): an open idle one first, warmest cache first; else a closed one, if a
   * slot is free or can be made, smallest context first. With no free member
   * the message stays in the pool and goes to whichever member frees up first.
   */
  private assignPoolMail(now: number) {
    const { store } = this;
    let spare: number | undefined; // slots for closed members, computed when first needed
    for (const [pool, members] of pools(this.cfg)) {
      const msgs = store.queued(pool);
      if (!msgs.length) continue;
      const names = members.map((m) => m.name);
      const counts = store.queuedCounts();
      const hasMail = new Set(names.filter((n) => counts.has(n)));
      for (const m of msgs) {
        let target = this.threadMember(m, names, now);
        if (!target) {
          const free = names
            .filter((n) => n !== m.from_name && !hasMail.has(n))
            .map((n) => this.usableMember(n, now))
            .filter((r): r is WorkerRow => !!r);
          const lastApi = (r: WorkerRow) => this.live.get(r.name)?.session.lastApiTime ?? r.last_api_time ?? 0;
          const idle = free.filter((r) => r.state === "IDLE" && this.live.has(r.name) && this.ready(this.live.get(r.name)!, now));
          if (idle.length) {
            target = idle.sort((a, b) => lastApi(b) - lastApi(a))[0].name;
            if (spare !== undefined && this.isVictim(target, store.oldestQueued())) spare--;
          } else {
            const closed = free.filter((r) => r.state === "CLOSED");
            spare ??= this.spareSlots();
            if (closed.length && spare > 0) {
              target = closed.sort((a, b) => (a.context_tokens ?? 0) - (b.context_tokens ?? 0))[0].name;
              spare--;
            }
          }
        }
        if (target && store.assign(m.id, pool, target)) {
          hasMail.add(target);
          this.info(target, "assigned", `${m.id} from ${m.from_name} (pool ${pool})`);
        }
      }
    }
  }

  /** A member that can take pool mail now: not attached or being attached, not backing off after failed opens. */
  private usableMember(name: string, now: number): WorkerRow | undefined {
    const r = this.store.worker(name);
    if (!r || r.state === "ATTACHED" || r.request) return undefined;
    if ((this.openBackoff.get(name)?.until ?? 0) > now) return undefined;
    return r;
  }

  /** For a reply: the member that last sent or received a message in its thread (not its sender). */
  private threadMember(m: MessageRow, names: string[], now: number): string | undefined {
    if (!m.reply_to) return undefined;
    const thread = this.store.log({ thread: m.thread_id, limit: 1000 });
    for (let i = thread.length - 1; i >= 0; i--) {
      for (const n of [thread[i].to_name, thread[i].from_name]) {
        if (n !== m.from_name && names.includes(n)) return this.usableMember(n, now) ? n : undefined;
      }
    }
    return undefined;
  }

  /** Sessions that could still be opened: free slots plus (with `preempt`) closable idle workers, minus closed workers already waiting. */
  private spareSlots(): number {
    const oldest = this.store.oldestQueued();
    const victims = this.cfg.preempt ? [...this.live.keys()].filter((n) => this.isVictim(n, oldest)).length : 0;
    const configured = new Set(this.cfg.workers.map((w) => w.name));
    const waiting = this.store.workers().filter((r) => configured.has(r.name) && r.state === "CLOSED" && oldest.has(r.name)).length;
    return this.cfg.maxOpen - this.openCount() + victims - waiting;
  }

  // ------------------------------------------------------------ open / deliver / close

  private open(name: string): boolean {
    const w = this.workerConfig(name);
    const r = this.store.worker(name)!;
    const notes = w.notes!.replaceAll("\\", "/");
    const hash = promptHash(this.cfg, w);
    // The SDK resumes a session with the system prompt it recorded on its first
    // request, not the one passed now (DESIGN.md §9, §16.4).
    const own = (h: string | null) => h?.split(":")[0];
    let resume = r.session_id ?? undefined;
    let preface: string | undefined;
    if (resume && !transcriptExists(this.cfg, resume)) {
      this.info(name, "transcript-missing", `session ${resume} cannot be resumed; starting fresh from notes`);
      preface =
        `(Note from AI Worker Manager: your previous conversation could not be restored. ` +
        `Read your notes file ${notes} to recover your context before continuing.)`;
      resume = undefined;
    } else if (resume && r.prompt_hash && own(r.prompt_hash) !== own(hash)) {
      this.info(name, "instructions-changed", `session ${resume} was started with other instructions; starting fresh from notes`);
      preface =
        `(Note from AI Worker Manager: your instructions have changed, so this is a new conversation; the earlier one was not resumed. ` +
        `Read your notes file ${notes} to recover your context before continuing. Where your notes disagree with your current instructions, follow the instructions.)`;
      resume = undefined;
    } else if (resume && r.prompt_hash && r.prompt_hash !== hash) {
      // Only the shared parts changed (team, other machines, the manager's own text): keep the conversation.
      this.info(name, "instructions-updated", `session ${resume} resumed; its new instructions go with the next delivery`);
      preface =
        `(Note from AI Worker Manager: your instructions have changed since this conversation started. ` +
        `The text below replaces them in full.)

${systemPromptAppend(this.cfg, w, this.peerDirs())}

(End of your new instructions.)`;
    } else if (!resume && notesWritten(w.notes!)) {
      preface =
        `(Note from AI Worker Manager: this is a new conversation. ` +
        `Your notes file ${notes} holds notes from earlier work: read it before continuing.)`;
    }
    if (r.session_id && !resume) this.store.updateWorker(name, { session_id: null, context_tokens: null });
    this.syncGoal(name, r, resume);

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
      promptHash: hash,
      retryAt: 0,
      failuresInRow: 0,
      costBase: resume ? this.resumeCostBase(name, r, resume) : 0,
      lastOutage: null,
      selfCompact: selfCompactFor(this.cfg, w).enabled,
    });
    this.store.updateWorker(name, { state: "IDLE", idle_since: Date.now(), bg_tasks: 0, compacting_since: null });
    this.info(name, "open", resume ? `resume ${resume}` : "new session");
    return true;
  }

  /**
   * A resumed session's running total continues from the transcript's last `cost-state`
   * record (DESIGN.md §14). Claude Code writes that record as its process exits, and
   * `close()` kills the process, so the record can miss the last turns. Then the
   * resumed total starts below `workers.session_cost`. The old base would make the next
   * total look like a reset (counted in full) or hide that turn's cost, so the base
   * becomes the saved total. A saved total above ours (an attach) keeps ours, so the
   * attached spend counts with the next turn (§11).
   */
  private resumeCostBase(name: string, r: WorkerRow, sessionId: string): number {
    const ours = r.session_cost;
    const saved = this.savedCost(name, sessionId); // null (none, unreadable): keep ours
    if (saved == null) return ours ?? 0;
    if (ours == null) return saved;
    if (saved < ours) {
      this.info(name, "cost-base", `transcript saved $${saved.toFixed(2)}, $${(ours - saved).toFixed(2)} below the last recorded total: its last turns were not saved; counting from the saved total`);
      return saved;
    }
    return ours;
  }

  /** The running total Claude Code last saved in the session's transcript; null if there is none. */
  private savedCost(name: string, sessionId: string): number | null {
    try {
      const file = transcriptFile(claudeConfigDir(this.cfg), this.workerConfig(name).workdir, sessionId);
      return file ? transcriptCost(file) : null;
    } catch {
      return null;
    }
  }

  private async deliver(name: string) {
    const live = this.live.get(name);
    if (!live || !this.ready(live, Date.now())) return;
    const queued = this.store.queued(name);
    if (!queued.length) return;
    // A goal goes alone, as a bare /goal command; the mail queued before it goes first (DESIGN.md §18).
    const goal = queued[0].kind === "goal" ? queued[0] : undefined;
    const cut = queued.findIndex((m) => m.kind === "goal");
    const msgs = goal ? [goal] : cut < 0 ? queued : queued.slice(0, cut);
    const ids = msgs.map((m) => m.id);
    const s = live.session;

    // Claim synchronously, before the first await.
    live.inFlight = ids;
    live.deliveredAt = Date.now();
    live.lastOutage = null;
    if (this.outage) this.outage.lastProbe = name;
    this.store.markInFlight(ids);
    this.store.updateWorker(name, { state: "BUSY", turn_started_at: Date.now() });

    try {
      const r = this.store.worker(name)!;
      const tokens = (await s.contextTokens()) ?? r.context_tokens ?? 0;
      // The row's time also counts keep-warm refreshes (DESIGN.md §20), which the session does not see.
      const lastApi = Math.max(s.lastApiTime ?? 0, r.last_api_time ?? 0);
      const warm = Date.now() - lastApi < (this.cfg.cacheTtlSec - this.cfg.cacheMarginSec) * 1000;
      const limit = warm ? this.cfg.t2 : this.cfg.t1;
      this.store.updateWorker(name, { context_tokens: tokens });

      if (tokens >= limit) {
        live.compacting = true;
        await this.compact(name, live, tokens, `>= ${warm ? "T2" : "T1"} (${limit}), cache ${warm ? "warm" : "cold"}`);
        this.store.updateWorker(name, { state: "BUSY" });
      }

      if (goal && live.preface) {
        // A slash command cannot carry the note (e.g. "read your notes file"), so it goes first, as a turn of its own.
        live.prep = true;
        s.send(`${live.preface}\n\n(A goal is set for you right after this. Reply with just: OK)`);
        const pr = await s.nextResult(this.cfg.busyTimeoutSec * 1000);
        live.prep = false;
        if (!pr || s.ended || live.closing) throw new Error("the note before the goal got no answer");
        if (pr.is_error) throw new Error(`the note before the goal failed: ${"result" in pr ? pr.result : pr.subtype}`);
        live.preface = undefined;
      }

      if (s.ended || live.closing) throw new Error("session ended before delivery");
      if (goal) {
        s.send(goalCommand(goal.body));
        if (!isClear(goal.body)) {
          const g: WorkerGoal = { condition: goalCondition(goal.body), from: goal.from_name, msgId: goal.id, setAt: Date.now() };
          this.store.updateWorker(name, { goal: JSON.stringify(g) });
        }
      } else {
        // A worker that decides when to compact is told its size (after a compaction just now: the new one).
        const size = live.selfCompact && selfCompactFor(this.cfg, this.workerConfig(name)).enabled ? this.store.worker(name)?.context_tokens : null;
        s.send(formatBatch(msgs, live.preface, size ?? undefined));
      }
      live.preface = undefined;
      if (live.promptHash) {
        this.store.updateWorker(name, { prompt_hash: live.promptHash });
        live.promptHash = undefined;
      }
      this.info(name, "deliver", goal ? `goal ${goal.id}: ${goalCommand(goal.body)}` : `${ids.length} message(s): ${ids.join(",")}`);
    } catch (e) {
      live.compacting = false;
      live.prep = false;
      this.finishDelivery(name, false, String((e as Error)?.message ?? e), live.lastOutage ?? undefined);
      if (!s.ended && !live.closing) this.store.updateWorker(name, { state: "IDLE", idle_since: Date.now(), turn_started_at: null });
      this.kick();
    }
  }

  /**
   * Sends /compact and waits for its result. The caller sets `live.compacting`
   * synchronously, before its first await. Throws if the compaction did not
   * finish or failed. Success also answers a pending `awm compact`, or the
   * worker's own request, whose `keep` text goes to /compact as its focus.
   */
  private async compact(name: string, live: Live, tokens: number, why: string) {
    const s = live.session;
    this.store.updateWorker(name, { state: "COMPACTING" });
    this.info(name, "compact-start", `${tokens} tokens ${why}`);
    const row = this.store.worker(name);
    const keep = row?.request === "compact" ? row.self_compact : null;
    s.send(keep ? `/compact ${keep}` : "/compact");
    const cr = await s.nextResult(this.deps.compactTimeoutMs);
    live.compacting = false;
    if (!cr || s.ended || live.closing) throw new Error("compaction did not finish");
    if (cr.is_error) throw new Error(`compaction failed: ${"result" in cr ? cr.result : cr.subtype}`);
    const after = await s.contextTokens();
    this.store.updateWorker(name, { context_tokens: after ?? null, last_api_time: this.apiTime(name, s) });
    this.info(name, "compact-done", `${tokens} -> ${after ?? "?"} tokens`);
    this.store.clearRequest(name, "compact"); // after the event: `awm compact` reads it once the request is gone
  }

  /**
   * Idle compaction (DESIGN.md §7): an idle worker at or over T1 whose cache is
   * about to expire is compacted now, while reading its context is still cheap,
   * instead of cold at its next delivery. With keep-warm, that is when the
   * refreshes stop (`keptWarm`, `compactClosed`). At or over T2 (`at = "T2"`) it
   * does not wait: its next delivery would compact it anyway, so it is compacted
   * as soon as it is idle, warm, instead of keeping the big context warm. Then it is closed: holding the slot
   * for the small compacted context's cache is not worth it. It stays open when
   * mail arrived meanwhile (delivered next, warm) or background tasks run
   * (closing would stop them; step 3 closes it as usual). `at = "request"`
   * (`awm compact`, or the worker's own compact_context): the same, whatever
   * the context size.
   */
  private async compactIdle(name: string, lastApi: number, at: "T1" | "T2" | "request" = "T1") {
    const live = this.live.get(name);
    if (!live) return;
    const s = live.session;
    const asked = at === "request";
    const self = asked && this.store.worker(name)?.self_compact != null;
    const limit = asked ? 0 : at === "T2" ? this.cfg.t2 : this.cfg.t1;
    let failed = false;
    // Claim synchronously, before the first await.
    live.compacting = true;
    live.idleCompactFor = lastApi;
    this.store.updateWorker(name, { state: "COMPACTING" });
    let reason = self ? "compacted at its own request" : asked ? "compacted on request" : at === "T2" ? "compacted while idle, over T2" : "compacted while idle, before the cache expired";
    try {
      const tokens = (await s.contextTokens()) ?? this.store.worker(name)?.context_tokens ?? 0;
      if (tokens < limit) {
        // The stored size was stale; nothing to do. Under T2 the T1 check before expiry still applies.
        live.compacting = false;
        if (at === "T2") live.idleCompactFor = undefined;
        this.store.updateWorker(name, { context_tokens: tokens });
        if (this.store.worker(name)?.state === "COMPACTING") this.store.updateWorker(name, { state: "IDLE" });
        if (live.extra) await this.closeWorker(name, `opened beyond M to compact, but ${tokens} tokens < ${at}`);
        return;
      }
      const left = Math.max(0, Math.round((lastApi + this.cfg.cacheTtlSec * 1000 - Date.now()) / 1000));
      const why = self ? "at its own request (compact_context)" : asked ? "on request (awm compact)" : `>= ${at} (${limit})`;
      await this.compact(name, live, tokens, `${why}, idle, ${asked && !left ? "cache cold" : `cache expires in ${left} s`}${live.extra ? ", opened beyond M" : ""}`);
    } catch (e) {
      live.compacting = false;
      // The failed attempt may have moved the session's last API time: tried once per idle period all the same.
      live.idleCompactFor = Math.max(lastApi, this.apiTime(name, s) ?? 0);
      failed = true;
      reason = asked ? "requested compaction failed" : "idle compaction failed";
      this.compactFailed.add(name);
      this.info(name, "compact-failed", String((e as Error)?.message ?? e));
      this.store.clearRequest(name, "compact"); // one try per request
    }
    if (this.live.get(name) !== live || live.closing || s.ended) return;
    // After a success, fresh mail is delivered on the warm compacted context; after a
    // failure the session's state is unknown, so close it anyway (the mail reopens it).
    // A session opened beyond M always closes: its mail reopens it through a slot.
    const keepOpen = s.bgTasks.length > 0 || (!failed && !live.extra && this.store.oldestQueued().has(name));
    if (keepOpen) this.store.updateWorker(name, { state: "IDLE" });
    else await this.closeWorker(name, reason);
    this.kick();
  }

  /**
   * For workers.last_api_time: the later of the session's last API call and the
   * row's, which a keep-warm refresh may have moved past it. Never moved back,
   * or a closed worker whose cache a refresh keeps warm would count as cold
   * (`deliver()` would compact it at T1, `awm status` show it cold; DESIGN.md §20).
   */
  private apiTime(name: string, s: SessionLike): number | null {
    return Math.max(s.lastApiTime ?? 0, this.store.worker(name)?.last_api_time ?? 0) || null;
  }

  /** `awm status` shows "(compacting)" while the SDK compacts, e.g. an auto-compaction mid-turn. */
  private setCompacting(name: string, live: Live, on: boolean) {
    if (!!live.sdkCompacting === on) return; // the SDK repeats "compacting" every 30 s
    live.sdkCompacting = on;
    this.store.updateWorker(name, { compacting_since: on ? Date.now() : null });
  }

  /** Complete or requeue the in-flight batch of an open worker. */
  private finishDelivery(name: string, ok: boolean, error?: string, outage?: string) {
    const live = this.live.get(name);
    const ids = live?.inFlight;
    if (!live || !ids) return;
    live.inFlight = null;
    if (ok) {
      this.store.setStatus(ids, "done");
      live.failuresInRow = 0;
      this.compactFailed.delete(name);
      this.info(name, "turn-done", `${ids.length} message(s) done`);
      return;
    }
    if (outage) {
      // Not the messages' fault: requeue without using up an attempt; the global pause does the waiting.
      this.store.requeueKeepAttempts(ids);
      this.info(name, "turn-failed", `${outage}; account-wide, requeued ${ids.length} without using an attempt`);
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

  /**
   * A worker sometimes answers the human in its final text instead of with
   * send_message, and nobody sees that text (DESIGN.md §11). When a successful
   * turn handled mail from the human (here or `<peer>/human`) and the worker sent
   * nothing at all since the batch was claimed, its final text goes to the human
   * as its reply. A turn that sent anything (e.g. passed the work on) is left alone.
   * So is one that ended to compact itself and go on (DESIGN.md §7): its text is no
   * answer. The mail counts for the turn after the compaction instead (`owedReply`).
   */
  private checkHumanReply(name: string, ids: string[], since: number, text: string) {
    // A goal gets its own report (afterGoalTurn), not the final text as a reply.
    const live = this.live.get(name);
    const owed = live?.owedReply ?? [];
    if (live) live.owedReply = undefined;
    const fromHuman = this.store
      .messages([...new Set([...owed, ...ids])])
      .filter((m) => m.kind !== "goal" && (m.from_name === "human" || m.from_name.endsWith("/human")));
    if (!fromHuman.length || this.store.sentSince(name, since) > 0) return;
    if (live && this.store.queued(name).some((m) => m.kind === "continue")) {
      live.owedReply = fromHuman.map((m) => m.id);
      return;
    }
    const last = fromHuman.at(-1)!;
    if (!text.trim()) {
      this.info(name, "no-reply", `turn ended without a message or final text; human message(s) ${fromHuman.map((m) => m.id).join(",")}`);
      return;
    }
    const body =
      `(Forwarded by AI Worker Manager: ${name} ended its turn without calling send_message. This is the final text of that turn.)\n\n` + text.trim();
    const r = sendMessage(this.store, this.cfg, { from: name, to: "human", body, replyTo: last.id });
    this.info(name, "auto-reply", r.ok ? `final text forwarded to human as ${r.id} (reply_to=${last.id})` : `could not forward the final text: ${r.error}`);
  }

  // ------------------------------------------------------------ goals (DESIGN.md §18)

  /** The last goal_status record of a session's transcript (Claude Code writes the goal's state only there). */
  private goalRecord(name: string, sessionId: string | undefined): GoalRecord | null {
    if (!sessionId) return null;
    try {
      const file = transcriptFile(claudeConfigDir(this.cfg), this.workerConfig(name).workdir, sessionId);
      return file ? lastGoalRecord(file) : null;
    } catch {
      return null;
    }
  }

  /** After the turn of a goal message. `rec`: the record its /goal wrote; null if the command did not run. */
  private afterGoalMessage(name: string, res: SDKResultMessage, msg: MessageRow, rec: GoalRecord | null) {
    if (rec) return this.afterGoalTurn(name, res, rec);
    // The turn failed before the command ran (the message is tried again), or Claude Code refused it.
    if (this.store.message(msg.id)?.status === "queued") return;
    const text = resultText(res) || res.subtype;
    if (isClear(msg.body)) return this.info(name, "goal-clear", `no goal was cleared: ${text}`);
    this.store.updateWorker(name, { goal: null });
    this.info(name, "goal-not-set", text);
    this.goalReport(name, msg.from_name, msg.id, `(AI Worker Manager: the goal for ${name} was not set.)\n\n${text}`);
  }

  /**
   * After a turn of a worker with a goal. Its stop check keeps the turn going until
   * the goal is met, so a turn that ended with the goal unmet means the worker
   * stopped short: it gave a reason, or the turn was interrupted or failed. Both
   * outcomes are reported to whoever set the goal.
   */
  private afterGoalTurn(name: string, res: SDKResultMessage, rec: GoalRecord) {
    const tracked = parseGoal(this.store.worker(name)?.goal);
    const state = goalState(rec);
    if (state === "cleared") {
      if (tracked) this.store.updateWorker(name, { goal: null });
      this.info(name, "goal-cleared", rec.condition);
      return;
    }
    if (!tracked) return;
    const text = resultText(res);
    const final = text ? `\n\nThe final text of its turn:\n${text}` : "";
    if (state === "met") {
      this.store.updateWorker(name, { goal: null });
      const checks = rec.iterations ? ` after ${rec.iterations} check(s)` : "";
      this.info(name, "goal-met", `${rec.condition}${checks}`);
      this.goalReport(name, tracked.from, tracked.msgId, `(AI Worker Manager: ${name} met its goal${checks}.)\n\nGoal: ${rec.condition}\nLast check: ${rec.reason ?? "-"}${final}`);
      return;
    }
    const goal: WorkerGoal = { ...tracked, stoppedAt: Date.now(), ...(rec.reason ? { reason: rec.reason } : {}) };
    this.store.updateWorker(name, { goal: JSON.stringify(goal) });
    this.info(name, "goal-stopped", rec.reason ?? "not checked yet");
    this.goalReport(
      name,
      tracked.from,
      tracked.msgId,
      `(AI Worker Manager: ${name} ended its turn before its goal was met.)\n\nGoal: ${rec.condition}\nLast check: ${rec.reason ?? "none yet"}${final}\n\n` +
        `The goal stays set: any message to ${name} makes it continue. To drop the goal: awm goal ${name} --clear`,
    );
  }

  /** A report on a goal, from the worker to whoever set it, as an answer to the goal message. */
  private goalReport(name: string, to: string, replyTo: string | null, body: string) {
    if (to !== "human" && !this.cfg.workers.some((w) => w.name === to)) to = "human";
    const r = sendMessage(this.store, this.cfg, { from: name, to, body, replyTo: replyTo && this.store.message(replyTo) ? replyTo : null });
    if (!r.ok) this.info(name, "goal-report-failed", r.error);
  }

  /**
   * On open. A resumed session: follow its transcript, where the human may have set
   * or cleared a goal with /goal while attached. A new session (the transcript was
   * lost, or the instructions changed): the goal lived in the old conversation, so
   * it is queued again.
   */
  private syncGoal(name: string, r: WorkerRow, resume: string | undefined) {
    const tracked = parseGoal(r.goal);
    if (!resume) {
      if (!tracked) return;
      this.store.updateWorker(name, { goal: null });
      const res = sendGoal(this.store, this.cfg, { from: tracked.from, to: name, condition: tracked.condition });
      this.info(name, "goal-requeued", res.ok ? `${res.id}: the new session gets the goal again` : res.error);
      return;
    }
    const rec = this.goalRecord(name, resume);
    if (!rec) return;
    const active = goalState(rec) === "active";
    if (!active && tracked) {
      this.store.updateWorker(name, { goal: null });
      this.info(name, "goal-cleared", `${tracked.condition} (no longer set in the session)`);
    } else if (active && tracked?.condition !== rec.condition) {
      const g: WorkerGoal = { condition: rec.condition, from: "human", msgId: null, setAt: rec.time };
      this.store.updateWorker(name, { goal: JSON.stringify(g) });
      this.info(name, "goal-found", `${rec.condition} (set in the session, e.g. while attached)`);
    }
  }

  /**
   * Closes an idle worker and resumes its session at once, keeping its slot. Its
   * process writes the cost total to the transcript as it exits; resumed before
   * that, the total read there would be too low and the session's last turns
   * counted twice (`resumeCostBase`). So it stays CLOSING until the total is
   * there, at most closeSettleMs.
   */
  private async reopen(name: string, reason: string) {
    await this.closeWorker(name, reason, async () => {
      const r = this.store.worker(name);
      if (!r?.session_id || !r.session_cost) return;
      const until = Date.now() + this.deps.closeSettleMs;
      while ((this.savedCost(name, r.session_id) ?? 0) < r.session_cost - 1e-9 && Date.now() < until) await sleep(50);
    });
    if (!this.stopping && !this.store.worker(name)?.request) this.open(name);
    this.kick();
  }

  /** `settle`: awaited before the worker counts as closed (`reopen`). */
  private async closeWorker(name: string, reason: string, settle?: () => Promise<void>) {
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
      last_api_time: this.apiTime(name, s),
    });
    s.close();
    if (live.inFlight) this.finishDelivery(name, false, `closed: ${reason}`);
    if (settle) await settle();
    this.live.delete(name);
    this.store.updateWorker(name, { state: "CLOSED", bg_tasks: 0, turn_started_at: null, compacting_since: null });
    this.info(name, "close", reason);
  }

  private openFailed(name: string, error: string) {
    const prev = this.openBackoff.get(name)?.failures ?? 0;
    const failures = prev + 1;
    this.openBackoff.set(name, { failures, until: Date.now() + Math.min(this.deps.retryBaseMs * 2 ** prev, 10 * 60_000) });
    this.info(name, "open-failed", `${error} (attempt ${failures})`);
    // Pool mail need not wait for this member: another one can take it.
    const back = this.store.returnToPool(name);
    if (back) this.info(name, "returned-to-pool", `${back} message(s)`);
    if (failures === this.cfg.maxRetries) this.notifyHuman(`Worker ${name} failed to start ${failures} times. Last error: ${error}`);
  }

  // ------------------------------------------------------------ session hooks

  private hooks(name: string): SessionHooks {
    return {
      onTurnStart: () => {
        const live = this.live.get(name);
        const r = this.store.worker(name);
        if (live) live.turnStart = Date.now();
        // Persist the id as soon as it is known (not only at the end of the turn), so attach works mid-turn.
        const sid = live?.session.sessionId;
        if (sid && r && r.session_id !== sid) this.store.updateWorker(name, { session_id: sid });
        if (live && r?.state === "IDLE" && !live.inFlight) {
          // A turn we did not prompt: a background task finished (DESIGN.md §5).
          this.store.updateWorker(name, { state: "BUSY", turn_started_at: Date.now() });
          this.info(name, "self-turn", "worker started a turn by itself");
        }
      },
      onResult: (res: SDKResultMessage, apiError?: SDKAssistantMessageError) => {
        const live = this.live.get(name);
        if (!live) return;
        this.setCompacting(name, live, false);
        const kind: TurnKind = live.compacting ? "compact" : live.autoCompact ? "auto-compact" : live.inFlight ? "turn" : "self";
        const usageId = this.recordUsage(name, live, res, kind, live.compacting ? undefined : live.autoCompact);
        live.autoCompact = undefined; // every turn costs, /compact turns included
        // The context size at the end of this turn (awm context). It is also the worker's
        // current size, except after /compact: deliver() writes that itself.
        const compacting = live.compacting;
        void live.session.contextTokens().then((t) => {
          if (t === undefined) return;
          this.store.setUsageContext(usageId, t);
          if (!compacting) this.store.updateWorker(name, { context_tokens: t });
        });
        const ok = res.subtype === "success" && !res.is_error;
        const outage = accountWideError(res, apiError);
        live.lastOutage = outage;
        if (outage) this.enterOutage(name, outage);
        else if (ok) this.endOutage(name);
        // deliver() awaits the result of its /compact, or of the note it sends before a goal, itself.
        if (live.compacting || live.prep) return;
        const why = ok ? undefined : "result" in res && res.result ? `${res.subtype}: ${res.result.slice(0, 200)}` : res.subtype;
        const batch = live.inFlight;
        const since = live.deliveredAt ?? 0;
        const goalMsg = batch ? this.store.messages(batch).find((m) => m.kind === "goal") : undefined;
        // The goal's state, from the transcript (DESIGN.md §18); read only while there is one to follow.
        const goalRec = goalMsg || this.store.worker(name)?.goal ? this.goalRecord(name, res.session_id) : null;
        // A /goal that ran did its job however the turn ended: sent again, it would start the goal over.
        const goalRan = !!goalMsg && !!goalRec && goalRec.time >= since - CLOCK_SLACK_MS;
        if (batch) {
          this.finishDelivery(name, ok || goalRan, why, goalRan ? undefined : (outage ?? undefined));
          if (ok) this.checkHumanReply(name, batch, since, "result" in res ? res.result : "");
        } else this.info(name, "self-turn-done", res.subtype);
        live.interruptedAt = null;
        this.store.updateWorker(name, {
          state: live.closing ? "CLOSING" : "IDLE",
          idle_since: Date.now(),
          turn_started_at: null,
          session_id: res.session_id,
          last_api_time: this.apiTime(name, live.session),
        });
        if (goalMsg) this.afterGoalMessage(name, res, goalMsg, goalRan ? goalRec : null);
        else if (goalRec) this.afterGoalTurn(name, res, goalRec);
        this.kick();
      },
      onRateLimit: (status: string, resetsAt: number | undefined) => {
        if (status !== "rejected" || !resetsAt) return;
        this.rateLimitResetsAt = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt; // seconds or ms
        this.info(name, "rate-limit", `rejected until ${new Date(this.rateLimitResetsAt).toLocaleString()}`);
      },
      onApiCall: (tokens: number | undefined) => {
        const live = this.live.get(name);
        if (!live || live.closing || tokens === undefined || tokens === live.apiTokens) return;
        live.apiTokens = tokens;
        this.store.updateWorker(name, { context_tokens: tokens, last_api_time: live.session.lastApiTime ?? Date.now() });
      },
      onCompact: (trigger: "manual" | "auto", preTokens: number, postTokens?: number) => {
        // The stored request has the context from before: nothing to keep warm until the next one.
        this.proxy?.invalidate(name);
        const post = postTokens === undefined ? "" : ` post=${postTokens}`;
        this.info(name, trigger === "auto" ? "auto-compact" : "compact-boundary", `trigger=${trigger} pre=${preTokens}${post}`);
        const live = this.live.get(name);
        if (live && trigger === "auto") live.autoCompact = { pre: preTokens, post: postTokens ?? null };
        if (live && !live.closing && postTokens !== undefined) {
          live.apiTokens = postTokens;
          this.store.updateWorker(name, { context_tokens: postTokens });
        }
      },
      onCompacting: (on: boolean) => {
        const live = this.live.get(name);
        if (live && !live.closing) this.setCompacting(name, live, on);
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
          compacting_since: null,
          session_id: live.session.sessionId ?? r?.session_id ?? null,
          last_api_time: this.apiTime(name, live.session),
        });
        this.live.delete(name);
        this.openFailed(name, `session ended unexpectedly: ${String(error ?? "")} ${tail}`.trim());
        this.kick();
      },
    };
  }

  // ------------------------------------------------------------ stuck turns, attach/detach (DESIGN.md §6, §11)

  /**
   * Interrupts a turn running past busyTimeoutSec (goalTimeoutSec for a worker with a
   * goal), and closes the session if that does not end it. A goal's turn is also
   * interrupted when the daily budget is reached: it would run on until the goal is met.
   */
  private async checkStuck(now: number, overBudget: boolean) {
    for (const [name, live] of this.live) {
      const r = this.store.worker(name);
      if (r?.state !== "BUSY" || !r.turn_started_at) continue;
      const goal = !!r.goal;
      const limit = goal ? this.cfg.goalTimeoutSec : this.cfg.busyTimeoutSec;
      const budgetStop = goal && overBudget;
      if (now - r.turn_started_at <= limit * 1000 && !budgetStop) continue;
      if (!live.interruptedAt) {
        live.interruptedAt = now;
        this.info(name, "interrupt", `turn running for ${Math.round((now - r.turn_started_at) / 60_000)} min${budgetStop ? ", daily budget reached" : ""}`);
        this.notifyHuman(
          budgetStop
            ? `Worker ${name} was working toward its goal when the daily budget was reached; its turn was interrupted.`
            : `Worker ${name} exceeded ${goal ? "goalTimeoutSec" : "BUSY_TIMEOUT"} (${limit}s); its turn was interrupted.`,
        );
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
      if (r.request === "reset") {
        const live = this.live.get(r.name);
        if (r.state === "ATTACHED") this.store.updateWorker(r.name, { request: null });
        else if (live && r.state === "IDLE" && !live.inFlight && !live.compacting) await this.closeWorker(r.name, "reset requested");
        // A busy worker finishes its turn first (no new delivery while a request is pending).
        const sid = this.store.worker(r.name)?.session_id;
        this.proxy?.invalidate(r.name);
        if (this.store.dropSession(r.name)) this.info(r.name, "reset", `session ${sid ?? "-"} dropped; the next one starts from the notes file`);
        continue;
      }
      if (r.request === "compact") continue; // an API call: step() starts it when one may start (compactRequested)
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
    // The human's session goes on from the transcript, without the proxy.
    this.proxy?.invalidate(r.name);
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
    const busy = () => [...this.live.values()].some((l) => l.inFlight || l.compacting || l.closing) || [...this.links.values()].some((l) => l.running);
    while (busy() && Date.now() < until) await sleep(Math.min(500, this.deps.tickMs * 5));
    for (const name of [...this.live.keys()]) await this.closeWorker(name, "shutdown");
    this.proxy?.stop();
    this.proxy = undefined;
    this.store.setMeta("stop", null);
    this.store.setMeta("daemon_pid", null);
    this.store.setMeta("heartbeat", null);
    this.store.setMeta("power_off", null);
    this.info(null, "stopped", "");
    this.resolveStopped?.();
  }

  // ------------------------------------------------------------ helpers

  private workerConfig(name: string): WorkerConfig {
    const w = this.cfg.workers.find((x) => x.name === name);
    if (!w) throw new Error(`unknown worker ${name}`);
    return w;
  }

  /** Each peer machine's directory as last reported, for the system prompt. */
  private peerDirs() {
    return new Map(Object.keys(this.cfg.peers).map((p) => [p, this.store.peerDirectory(p)]));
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
    const todoFile = cfg.todo?.worker === w.name ? cfg.todo.file : undefined;
    const env = workerEnv(cfg, w);
    if (this.proxy && keepWarmFor(cfg, w).enabled) this.routeThroughProxy(w.name, env, settings);
    const permissionMode = permissionModeFor(cfg, w);
    // The worker's own tool lists count only in dontAsk mode (DESIGN.md §12).
    const bypass = permissionMode === "bypassPermissions";
    return {
      cwd: w.workdir,
      model,
      resume,
      settingSources: ["project"],
      settings,
      env,
      permissionMode,
      ...(bypass ? { allowDangerouslySkipPermissions: true } : {}),
      allowedTools: [
        ...(bypass ? [] : (w.allowedTools ?? DEFAULT_ALLOWED_TOOLS)),
        SEND_MESSAGE_TOOL,
        ...(selfCompactFor(cfg, w).enabled ? [COMPACT_TOOL] : []),
        ...Object.keys(w.mcpServers ?? {}).map((s) => `mcp__${s}`),
      ],
      disallowedTools: bypass ? [] : (w.disallowedTools ?? []),
      additionalDirectories: [path.dirname(w.notes!), ...(todoFile ? [path.dirname(todoFile)] : [])],
      hooks: { PreToolUse: [notesFileHook(w.notes!, todoFile)] },
      mcpServers: { ...w.mcpServers, [AWM_SERVER]: awmServer(this.store, cfg, w.name, () => this.kick()) },
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: systemPromptAppend(cfg, w, this.peerDirs()),
        // The default, stated because open() depends on it: the prompt is recorded
        // on the session's first request and reused on resume until compaction.
        snapshot: true,
      },
    };
  }

  // ------------------------------------------------------------ keeping caches warm (DESIGN.md §20)

  private async startProxy() {
    if (!this.cfg.workers.some((w) => keepWarmFor(this.cfg, w).enabled)) return;
    const proxy = this.deps.cacheProxy(this.deps.log);
    try {
      await proxy.start();
      this.proxy = proxy;
    } catch (e) {
      this.info(null, "keep-warm-failed", `the cache proxy did not start (${String((e as Error)?.message ?? e)}); workers run without it`);
    }
  }

  /**
   * Points the worker's API base URL at the proxy, which forwards to the one it
   * would have used. `settings.env` wins over the process env in Claude Code,
   * so a base URL set there is replaced too.
   */
  private routeThroughProxy(name: string, env: Record<string, string | undefined>, settings: Settings) {
    const settingsEnv = ((settings as { env?: Record<string, string> }).env ?? {}) as Record<string, string>;
    const upstream = settingsEnv.ANTHROPIC_BASE_URL || env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
    const url = this.proxy!.route(name, upstream);
    env.ANTHROPIC_BASE_URL = url;
    if (settingsEnv.ANTHROPIC_BASE_URL) (settings as { env?: Record<string, string> }).env = { ...settingsEnv, ANTHROPIC_BASE_URL: url };
    // An HTTP(S) proxy in the environment must not get the requests to localhost.
    if (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy) {
      const np = env.NO_PROXY ?? env.no_proxy;
      env.NO_PROXY = np ? `${np},127.0.0.1` : "127.0.0.1";
    }
  }

  /**
   * Refreshes the cache of each resting worker (CLOSED, or open and IDLE) whose
   * last request is about to leave the cache: within cacheMarginSec of its
   * lifetime. Stops at the worker's horizon (maxIdleMin, else the model's
   * break-even point), and when the team is done unless the worker waits for
   * the human. Mail waiting for a slot does not stop it: that worker will
   * need its cache soon. Not called with `mayCall` false (budget, outage,
   * power-off): a cache that expires meanwhile is let go.
   */
  private keepWarm(now: number, mayCall: boolean) {
    const proxy = this.proxy;
    if (!proxy) return;
    const { cfg, store } = this;
    const dueMs = (cfg.cacheTtlSec - cfg.cacheMarginSec) * 1000;
    let done: boolean | undefined;
    for (const w of cfg.workers) {
      const kw = keepWarmFor(cfg, w);
      if (!kw.enabled) continue;
      const entry = proxy.last(w.name);
      let st = this.warm.get(w.name);
      if (st && entry?.id !== st.entryId) {
        // The worker made a new request (it works again), or the stored one was dropped.
        if (st.count && !st.ended) {
          this.warmEnded(w.name, st, entry ? "working again, on the warm cache" : "context changed (compaction, attach or reset)");
        }
        this.warm.delete(w.name);
        st = undefined;
      }
      if (!entry || !mayCall || st?.refreshing || st?.ended) continue;
      const r = store.worker(w.name);
      if (!r || r.request || (r.state !== "CLOSED" && r.state !== "IDLE")) continue;
      const live = this.live.get(w.name);
      if (live && (live.inFlight || live.compacting || live.closing)) continue;
      // A fresh session (reset, changed prompt, lost transcript) does not start from this request.
      if (entry.sessionId && entry.sessionId !== (live?.session.sessionId ?? r.session_id)) continue;
      const lastAt = Math.max(entry.startedAt, st?.lastAt ?? 0);
      if (now - lastAt < dueMs) continue;
      const price = priceOf(entry.model);
      if (!st) {
        st = { entryId: entry.id, max: 0, count: 0, cost: 0, lastAt, refreshing: false, ended: true };
        this.warm.set(w.name, st);
        if (!price) {
          if (entry.model && !this.unpriced.has(entry.model)) {
            this.unpriced.add(entry.model);
            this.info(w.name, "keep-warm-skip", `no price known for ${entry.model}: its workers are not kept warm`);
          }
          continue;
        }
        if ((r.context_tokens ?? 0) < kw.minContextTokens) continue;
        st.max = kw.maxIdleMin ? Math.max(1, Math.floor((kw.maxIdleMin * 60_000) / dueMs)) : Math.floor(breakEvenRefreshes(price));
        st.ended = st.max <= 0;
        if (st.ended) continue;
      }
      if (now - lastAt >= cfg.cacheTtlSec * 1000) {
        this.warmEnded(w.name, st, "the cache expired before the next refresh could start");
        continue;
      }
      if (st.count >= st.max) {
        this.warmEnded(w.name, st, `horizon reached (${st.max} refreshes)`);
        this.compactClosed(w.name, r, lastAt);
        continue;
      }
      done ??= this.teamDone();
      if (done && !this.waitsForHuman(w.name)) {
        if (st.count) {
          this.warmEnded(w.name, st, "the team is done");
          this.compactClosed(w.name, r, lastAt);
        } else st.ended = true;
        continue;
      }
      // Over T2 its next delivery compacts anyway: compact on this cache instead of refreshing it (DESIGN.md §7).
      if ((r.context_tokens ?? 0) >= cfg.t2 && !this.compactFailed.has(w.name) && this.compactClosed(w.name, r, lastAt, "T2")) {
        if (st.count) this.warmEnded(w.name, st, "over T2, compacted instead");
        else st.ended = true;
        continue;
      }
      void this.refreshCache(w.name, st, entry, price!, r.context_tokens);
    }
  }

  /** Keep-warm holds this worker's cache: a refresh runs, or comes before the cache expires. Idle compaction waits (DESIGN.md §7). */
  private keptWarm(name: string): boolean {
    const st = this.warm.get(name);
    return !!st && !st.ended && st.entryId === this.proxy?.last(name)?.id;
  }

  /**
   * Keep-warm stopped with under cacheMarginSec left on the cache it refreshed
   * last (started at `lastApi`). An open worker is left to idle compaction
   * (step 3). A closed one at or over T1 is opened and compacted on that cache,
   * as idle compaction would have done had it not been kept warm, then closed
   * again (DESIGN.md §7, §20). Only when it would resume this session.
   * It takes a free slot that no closed worker with mail waits for. Without
   * one it is opened anyway, beyond M (`Live.extra`): one such session at a
   * time, not counted in openCount (so it delays no one), and closed right
   * after the compaction even if mail came meanwhile. Also used for a closed
   * worker still warm that keep-warm does not hold (`compactWarmClosed`), and
   * for `awm compact` (`at = "request"`: any size, warm or cold).
   */
  private compactClosed(name: string, r: WorkerRow, lastApi: number, at: "T1" | "T2" | "request" = "T1"): boolean {
    const { cfg, store } = this;
    const limit = at === "request" ? 0 : at === "T2" ? cfg.t2 : cfg.t1;
    if (r.state !== "CLOSED" || (r.context_tokens ?? 0) < limit) return false;
    if ((this.openBackoff.get(name)?.until ?? 0) > Date.now()) return false;
    const oldest = store.oldestQueued();
    const configured = new Set(cfg.workers.map((w) => w.name));
    // Its own mail does not count, nor that of a worker with a request (not opened for mail now).
    const waiting = store.workers().some((w) => w.name !== name && configured.has(w.name) && w.state === "CLOSED" && !w.request && oldest.has(w.name));
    const extra = waiting || this.openCount() >= cfg.maxOpen;
    if (extra && [...this.live.values()].some((l) => l.extra)) return false;
    if (!this.wouldResume(name, r)) return false;
    if (!this.open(name)) return false;
    if (extra) this.live.get(name)!.extra = true;
    void this.compactIdle(name, lastApi, at);
    return true;
  }

  /** open() would resume this session. Otherwise (no session or transcript, own instructions changed) it starts fresh: nothing to compact. */
  private wouldResume(name: string, r: WorkerRow): boolean {
    if (!r.session_id || !transcriptExists(this.cfg, r.session_id)) return false;
    const own = (h: string | null) => h?.split(":")[0];
    return !r.prompt_hash || own(r.prompt_hash) === own(promptHash(this.cfg, this.workerConfig(name)));
  }

  /**
   * Starts the compactions asked for with `awm compact`, or by a worker itself
   * with compact_context (`self_compact`; DESIGN.md §7), at most
   * `slots` of them: they are API calls, held back like deliveries. An idle
   * worker is compacted in place, a closed one through `compactClosed` (a free
   * slot, else the one session beyond M; without either it waits for a later
   * tick), a busy one after its turn: it gets no mail while the request is
   * pending. The request is cleared when the compaction ends, well or not.
   */
  private compactRequested(now: number, slots: number) {
    for (const { name } of this.cfg.workers) {
      if (slots <= 0) return;
      const r = this.store.worker(name);
      if (r?.request !== "compact") continue;
      const live = this.live.get(name);
      if (live) {
        if (r.state !== "IDLE" || !this.ready(live, now)) continue;
        slots--;
        void this.compactIdle(name, this.apiTime(name, live.session) ?? 0, "request");
        continue;
      }
      if (r.state !== "CLOSED" || (this.openBackoff.get(name)?.until ?? 0) > now) continue;
      if (!this.wouldResume(name, r)) {
        this.info(name, "compact-skipped", "no session to resume: its next one starts fresh");
        this.store.clearRequest(name, "compact");
      } else if (this.compactClosed(name, r, r.last_api_time ?? 0, "request")) {
        slots--;
      } else if ((this.openBackoff.get(name)?.until ?? 0) > now) {
        // The session did not open just now (open-failed): one try per request.
        this.info(name, "compact-failed", "the session could not be opened");
        this.store.clearRequest(name, "compact");
      }
    }
  }

  /**
   * A closed worker at or over T1 whose cache is still warm, which keep-warm
   * does not hold: mostly one that `awm stop` closed idle before idle compaction
   * was due, when the daemon is started again in time (keep-warm's stored
   * requests do not survive a restart), or one whose refreshes ended without
   * compacting it. Compacted on that cache as idle compaction would have done
   * had it stayed open: at T1 in the last cacheMarginSec of
   * `workers.last_api_time`, at T2 right away (`compactClosed`; DESIGN.md §7).
   * Only while new API calls may start; not again after a failed idle
   * compaction until a turn succeeds.
   */
  private compactWarmClosed(now: number) {
    const { cfg, store } = this;
    for (const w of cfg.workers) {
      const r = store.worker(w.name);
      if (!r || r.state !== "CLOSED" || r.request || !r.last_api_time || this.live.has(w.name)) continue;
      if (this.compactFailed.has(w.name) || this.keptWarm(w.name)) continue;
      const tokens = r.context_tokens ?? 0;
      const left = r.last_api_time + cfg.cacheTtlSec * 1000 - now;
      if (left <= 0 || tokens < cfg.t1) continue;
      if (tokens >= cfg.t2) this.compactClosed(w.name, r, r.last_api_time, "T2");
      else if (left <= cfg.cacheMarginSec * 1000) this.compactClosed(w.name, r, r.last_api_time);
    }
  }

  /**
   * Shutdown mode is about to power off: a closed worker whose cache keep-warm
   * still holds, at or over T1, is compacted on it first (`compactClosed`), as
   * idle compaction would have done before it closed had it not been kept warm.
   * Waiting for the human does not matter here: no answer comes once the
   * computer is off. True when one was opened: the power-off waits for it.
   * One left over (no slot, no extra session free) is tried again when the
   * team is done the next time, if its cache is still warm.
   */
  private compactBeforeShutdown(now: number): boolean {
    let opened = false;
    for (const w of this.cfg.workers) {
      const st = this.warm.get(w.name);
      if (!st || st.ended || !st.count || now - st.lastAt >= this.cfg.cacheTtlSec * 1000) continue;
      const r = this.store.worker(w.name);
      if (!r || !this.compactClosed(w.name, r, st.lastAt)) continue;
      this.warmEnded(w.name, st, "shutdown mode, compacted before power-off");
      opened = true;
    }
    return opened;
  }

  /** The worker's newest message is one it sent to the human: an answer may wake it. */
  private waitsForHuman(name: string): boolean {
    const last = this.store.log({ worker: name, limit: 1 })[0];
    return !!last && last.from_name === name && last.to_name === "human";
  }

  private warmEnded(name: string, st: WarmState, why: string) {
    st.ended = true;
    if (st.count) this.info(name, "keep-warm-end", `${why}; ${st.count} refresh(es), ${usdExact(st.cost)}`);
  }

  private async refreshCache(name: string, st: WarmState, entry: WarmEntry, price: Price, context: number | null) {
    // Claim synchronously.
    st.refreshing = true;
    const start = Date.now();
    const res = await this.proxy!.refresh(name);
    st.refreshing = false;
    if (!res.ok) {
      st.ended = true;
      this.info(name, "keep-warm-failed", `${res.status || "no response"}: ${res.error}${st.count ? ` (after ${st.count} refresh(es), ${usdExact(st.cost)})` : ""}`);
      return;
    }
    const u = res.usage;
    const cost = refreshCost(price, u);
    st.count++;
    st.cost += cost;
    st.lastAt = start;
    this.store.addUsage({
      time: Date.now(),
      start_time: start,
      worker: name,
      session_id: entry.sessionId ?? null,
      cost_usd: cost,
      input_tokens: u.input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
      cache_read_tokens: u.cache_read_input_tokens ?? 0,
      cache_write_tokens: u.cache_creation_input_tokens ?? 0,
      kind: "keep-warm",
      context_tokens: null,
    });
    // The cache is warm from this request's start: deliveries and `awm status` see that in last_api_time.
    const r = this.store.worker(name);
    if (r && (r.last_api_time ?? 0) < start) this.store.updateWorker(name, { last_api_time: start });
    const read = u.cache_read_input_tokens ?? 0;
    const written = u.cache_creation_input_tokens ?? 0;
    if (st.count === 1) {
      const mins = Math.round((st.max * (this.cfg.cacheTtlSec - this.cfg.cacheMarginSec) + this.cfg.cacheTtlSec) / 60);
      this.info(name, "keep-warm-start", `${read + written} tokens (context ${context ?? "?"}), ${usdExact(cost)} per refresh, up to ${st.max} refreshes (~${mins} min idle)`);
    }
    // Most of the prefix written again: it had left the cache (or the request changed).
    if (written > read) this.info(name, "keep-warm-miss", `read ${read}, wrote ${written} tokens`);
  }

  /**
   * The SDK reports a running total per session (total_cost_usd), which continues
   * across resume. The cost of this turn is the increase since the last result.
   */
  private recordUsage(name: string, live: Live, res: SDKResultMessage, kind: TurnKind, auto?: Live["autoCompact"]): number {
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
    const now = Date.now();
    // The turn's init; failing that, the SDK's own wall-clock duration of the turn.
    const start = live.turnStart ?? (typeof res.duration_ms === "number" ? now - res.duration_ms : null);
    live.turnStart = undefined;
    return this.store.addUsage({
      time: now,
      start_time: start,
      worker: name,
      session_id: res.session_id ?? null,
      cost_usd: cost,
      input_tokens: u.input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
      cache_read_tokens: u.cache_read_input_tokens ?? 0,
      cache_write_tokens: u.cache_creation_input_tokens ?? 0,
      kind,
      compact_pre: auto?.pre ?? null,
      compact_post: auto?.post ?? null,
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
          this.deps.notify(m.from_name, m.body, m.id);
        } catch (e) {
          this.deps.log(`[${t}] notify failed - ${String((e as Error)?.message ?? e)}`);
        }
      }
    }
  }

  /** Messages for the human opened from their toast leave the inbox (DESIGN.md §11). */
  private takeToastReads() {
    const ids = applyToastReads(this.store, notifyDir(this.cfg));
    if (ids.length) this.info(null, "read-from-toast", ids.join(", "));
  }

  private info(worker: string | null, kind: string, detail: string) {
    this.store.event(worker, kind, detail);
    const t = new Date().toLocaleTimeString();
    this.deps.log(`[${t}] ${worker ? `${worker}: ` : ""}${kind}${detail ? ` - ${detail}` : ""}`);
  }
}
