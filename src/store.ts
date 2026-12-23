import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export type WorkerState = "CLOSED" | "STARTING" | "IDLE" | "BUSY" | "COMPACTING" | "CLOSING" | "ATTACHED";
/**
 * outbound: addressed to a worker on another machine, waiting for the relay (DESIGN.md §17).
 * scheduled: waits for its `due` time (`awm send --at/--in`, DESIGN.md §11); cancelled: a scheduled one called off.
 */
export type MessageStatus = "queued" | "in_flight" | "done" | "failed" | "blocked" | "outbound" | "scheduled" | "cancelled";
/**
 * reset: drop the session, so the next open starts a new one from the notes file (`awm reset`).
 * compact: compact the session whatever its size (`awm compact`, or the worker's own compact_context); stays set until the compaction has ended.
 */
export type WorkerRequest = "attach" | "attach-interrupt" | "detach" | "reset" | "compact";

export interface WorkerRow {
  name: string;
  role: string;
  session_id: string | null;
  state: WorkerState;
  last_api_time: number | null;
  context_tokens: number | null;
  idle_since: number | null;
  turn_started_at: number | null;
  request: WorkerRequest | null;
  bg_tasks: number;
  /** Last cumulative total_cost_usd seen for session_id (the SDK's total continues across resume). */
  session_cost: number | null;
  /**
   * promptHash() of the instructions session_id was started with or last told
   * (DESIGN.md §9); null when unknown (a session from before this column).
   */
  prompt_hash: string | null;
  /**
   * When the SDK reported it started compacting this session (system/status
   * "compacting"), mid-turn or by itself; null otherwise. The manager's own
   * /compact also shows as state COMPACTING.
   */
  compacting_since: number | null;
  /**
   * The goal the manager tracks for this worker's session (`awm goal`, DESIGN.md §18):
   * JSON WorkerGoal (src/goal.ts), or null when none is set.
   */
  goal: string | null;
  /**
   * Who asked for the pending `compact` request (DESIGN.md §7): null = the human
   * (`awm compact`); else the worker itself, and what it wants the summary to
   * keep ("" = nothing in particular). Means nothing without that request.
   */
  self_compact: string | null;
  /** `awm self-compact on|off` for this worker: 1 or 0, over the config's `selfCompact`; null = follow the config. */
  self_compact_on: number | null;
}

/** One finished turn (including /compact turns) and what it cost. */
export interface UsageRow {
  /** When the turn ended (its result arrived). */
  time: number;
  /** When the turn began (its system/init); null on rows from before this column. */
  start_time?: number | null;
  worker: string;
  session_id: string | null;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** What kind of turn it was; see TurnKind. */
  kind?: TurnKind;
  /** Context size when the turn ended; written shortly after the row (setUsageContext). */
  context_tokens?: number | null;
  /** auto-compact turns: the size just before and after the SDK compacted (the last time, if it did more than once). */
  compact_pre?: number | null;
  compact_post?: number | null;
}

/**
 * turn: a delivery; self: a turn the worker started by itself (a background task finished);
 * compact: the manager's /compact; auto-compact: a turn during which the SDK compacted by itself;
 * keep-warm: a cache refresh while the worker rested (DESIGN.md §20), not a turn (no context_tokens).
 */
export type TurnKind = "turn" | "self" | "compact" | "auto-compact" | "keep-warm";

/** One turn's end, for `awm context`. */
export interface TurnContextRow {
  time: number;
  start_time: number | null;
  worker: string;
  session_id: string | null;
  kind: TurnKind | null;
  context_tokens: number;
  cost_usd: number;
  compact_pre: number | null;
  compact_post: number | null;
}

/** running until the runner records the end; lost: the runner disappeared without recording it (DESIGN.md §8). */
export type JobStatus = "running" | "done" | "stopped" | "lost";

/** A detached job started with `awm job` (src/jobs.ts, DESIGN.md §8). */
export interface JobRow {
  id: string;
  /** Who started it and gets the report: a worker, or human. */
  owner: string;
  name: string;
  command: string;
  cwd: string;
  log: string;
  /** The runner's pid (the leader of the job's process group); null until it is spawned. */
  pid: number | null;
  started: number;
  ended: number | null;
  status: JobStatus;
  exit_code: number | null;
  /** How it ended, when not by an exit code: a signal, a spawn error, who stopped it, why it is lost. */
  detail: string | null;
}

export interface MessageRow {
  id: string;
  from_name: string;
  to_name: string;
  time: number;
  body: string;
  reply_to: string | null;
  thread_id: string;
  hops: number;
  status: MessageStatus;
  attempts: number;
  /** For a message sent to a pool: the pool's name, kept after to_name is set to the member it was assigned to. */
  pool?: string | null;
  /**
   * "goal": `awm goal`, delivered alone as a bare /goal command (DESIGN.md §18).
   * "continue": a worker's note to itself for after the compaction it asked for (§7), delivered like any mail.
   * null for a normal message.
   */
  kind?: MessageKind | null;
  /** For a scheduled message: when it is queued (ms). Kept after that. */
  due?: number | null;
}

export type MessageKind = "goal" | "continue";

/** Relay state of another machine (DESIGN.md §17). */
export interface PeerRow {
  name: string;
  /** JSON DirEntry[]: the peer's workers we may message, as it last reported them. */
  directory: string | null;
  /** Last successful relay round (either direction). */
  last_ok: number | null;
  last_error: string | null;
  last_error_time: number | null;
  /** Failed rounds in a row (connecting side). */
  failures: number;
}

/** One worker (or pool) a peer machine lets us message. */
export interface DirEntry {
  name: string;
  role: string;
}

/** SQL range [lo, hi) of to_name values that start with "<peer>/" ('0' follows '/'), so the index is used. */
const peerRange = (peer: string): [string, string] => [`${peer}/`, `${peer}0`];

export interface EventRow {
  id: number;
  time: number;
  worker: string | null;
  kind: string;
  detail: string | null;
}

export function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
}

const WORKER_COLUMNS = new Set([
  "role",
  "session_id",
  "state",
  "last_api_time",
  "context_tokens",
  "idle_since",
  "turn_started_at",
  "request",
  "bg_tasks",
  "session_cost",
  "prompt_hash",
  "compacting_since",
  "goal",
  "self_compact",
  "self_compact_on",
]);

/** Local midnight of the current day, in ms. */
export function startOfToday(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** One day of one worker's spend (`awm cost`). Token sums are its turns' own; keep-warm refreshes are in `warm_cost`. */
export interface CostDay {
  day: string;
  worker: string;
  cost: number;
  turns: number;
  /** Uncached input. */
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  warm_cost: number;
  refreshes: number;
}

/** Turns that started on a cache only a keep-warm refresh had kept alive (`awm cost`, DESIGN.md §20). */
export interface KeptWarmDay {
  day: string;
  worker: string;
  turns: number;
  /** Sum of the refreshed prefixes those turns read instead of writing again. */
  prefix_tokens: number;
}

/** SQLite store shared by the daemon and the CLI (WAL mode, so both can use it at once). */
export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS workers (
        name TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        session_id TEXT,
        state TEXT NOT NULL DEFAULT 'CLOSED',
        last_api_time INTEGER,
        context_tokens INTEGER,
        idle_since INTEGER,
        turn_started_at INTEGER,
        request TEXT,
        bg_tasks INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        from_name TEXT NOT NULL,
        to_name TEXT NOT NULL,
        time INTEGER NOT NULL,
        body TEXT NOT NULL,
        reply_to TEXT,
        thread_id TEXT NOT NULL,
        hops INTEGER NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS messages_inbox ON messages (to_name, status, time);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread_id);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        time INTEGER NOT NULL,
        worker TEXT,
        kind TEXT NOT NULL,
        detail TEXT
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        time INTEGER NOT NULL,
        worker TEXT NOT NULL,
        session_id TEXT,
        cost_usd REAL NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        kind TEXT,
        context_tokens INTEGER,
        start_time INTEGER,
        compact_pre INTEGER,
        compact_post INTEGER
      );
      CREATE INDEX IF NOT EXISTS usage_time ON usage (time);
      CREATE TABLE IF NOT EXISTS peers (
        name TEXT PRIMARY KEY,
        directory TEXT,
        last_ok INTEGER,
        last_error TEXT,
        last_error_time INTEGER,
        failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        cwd TEXT NOT NULL,
        log TEXT NOT NULL,
        pid INTEGER,
        started INTEGER NOT NULL,
        ended INTEGER,
        status TEXT NOT NULL,
        exit_code INTEGER,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, started);
    `);
    // Migrations for databases created by older versions.
    const cols = this.db.prepare("PRAGMA table_info(workers)").all() as unknown as { name: string }[];
    if (!cols.some((c) => c.name === "session_cost")) this.db.exec("ALTER TABLE workers ADD COLUMN session_cost REAL");
    if (!cols.some((c) => c.name === "prompt_hash")) this.db.exec("ALTER TABLE workers ADD COLUMN prompt_hash TEXT");
    if (!cols.some((c) => c.name === "compacting_since")) this.db.exec("ALTER TABLE workers ADD COLUMN compacting_since INTEGER");
    if (!cols.some((c) => c.name === "goal")) this.db.exec("ALTER TABLE workers ADD COLUMN goal TEXT");
    if (!cols.some((c) => c.name === "self_compact")) this.db.exec("ALTER TABLE workers ADD COLUMN self_compact TEXT");
    if (!cols.some((c) => c.name === "self_compact_on")) this.db.exec("ALTER TABLE workers ADD COLUMN self_compact_on INTEGER");
    const mcols = this.db.prepare("PRAGMA table_info(messages)").all() as unknown as { name: string }[];
    if (!mcols.some((c) => c.name === "pool")) this.db.exec("ALTER TABLE messages ADD COLUMN pool TEXT");
    if (!mcols.some((c) => c.name === "kind")) this.db.exec("ALTER TABLE messages ADD COLUMN kind TEXT");
    if (!mcols.some((c) => c.name === "due")) this.db.exec("ALTER TABLE messages ADD COLUMN due INTEGER");
    this.db.exec("CREATE INDEX IF NOT EXISTS messages_due ON messages (status, due)");
    const ucols = this.db.prepare("PRAGMA table_info(usage)").all() as unknown as { name: string }[];
    if (!ucols.some((c) => c.name === "kind")) this.db.exec("ALTER TABLE usage ADD COLUMN kind TEXT");
    if (!ucols.some((c) => c.name === "context_tokens")) this.db.exec("ALTER TABLE usage ADD COLUMN context_tokens INTEGER");
    if (!ucols.some((c) => c.name === "start_time")) this.db.exec("ALTER TABLE usage ADD COLUMN start_time INTEGER");
    if (!ucols.some((c) => c.name === "compact_pre")) this.db.exec("ALTER TABLE usage ADD COLUMN compact_pre INTEGER");
    if (!ucols.some((c) => c.name === "compact_post")) this.db.exec("ALTER TABLE usage ADD COLUMN compact_post INTEGER");
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ------------------------------------------------------------ workers

  upsertWorker(name: string, role: string) {
    this.db
      .prepare("INSERT INTO workers (name, role) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET role = excluded.role")
      .run(name, role);
  }

  worker(name: string): WorkerRow | undefined {
    return this.db.prepare("SELECT * FROM workers WHERE name = ?").get(name) as WorkerRow | undefined;
  }

  workers(): WorkerRow[] {
    return this.db.prepare("SELECT * FROM workers ORDER BY name").all() as unknown as WorkerRow[];
  }

  updateWorker(name: string, patch: Partial<Omit<WorkerRow, "name">>) {
    const keys = Object.keys(patch).filter((k) => WORKER_COLUMNS.has(k));
    if (!keys.length) return;
    const values = keys.map((k) => (patch as Record<string, SQLInputValue>)[k] ?? null);
    this.db.prepare(`UPDATE workers SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE name = ?`).run(...values, name);
  }

  /**
   * Forgets a closed worker's session (and the goal set in it): its next open starts a new one. Only
   * when the worker is CLOSED with no request pending (a pending compaction is
   * dropped with the session), checked in the same statement, so a daemon
   * cannot open it in between. Returns whether it did.
   */
  dropSession(name: string): boolean {
    const r = this.db
      .prepare(
        "UPDATE workers SET session_id = NULL, context_tokens = NULL, prompt_hash = NULL, goal = NULL, request = NULL WHERE name = ? AND state = 'CLOSED' AND (request IS NULL OR request IN ('reset', 'compact'))",
      )
      .run(name);
    return Number(r.changes) === 1;
  }

  /** Sets `request` if the worker is not attached and has no other request pending. Returns whether it did. */
  requestIfFree(name: string, request: WorkerRequest): boolean {
    const r = this.db
      .prepare(
        "UPDATE workers SET request = ?, self_compact = CASE WHEN request IS NULL THEN NULL ELSE self_compact END WHERE name = ? AND state != 'ATTACHED' AND (request IS NULL OR request = ?)",
      )
      .run(request, name, request);
    return Number(r.changes) === 1;
  }

  /** requestIfFree("compact") by the worker itself: `keep` is what the summary must keep ("" = nothing given). */
  requestSelfCompact(name: string, keep: string): boolean {
    const r = this.db
      .prepare("UPDATE workers SET request = 'compact', self_compact = ? WHERE name = ? AND state != 'ATTACHED' AND (request IS NULL OR request = 'compact')")
      .run(keep, name);
    return Number(r.changes) === 1;
  }

  /** Clears `request` if it is still the pending one: another process may have replaced it (`awm attach`). */
  clearRequest(name: string, request: WorkerRequest) {
    this.db.prepare("UPDATE workers SET request = NULL WHERE name = ? AND request = ?").run(name, request);
  }

  // ------------------------------------------------------------ messages

  insertMessage(m: Omit<MessageRow, "attempts" | "pool">) {
    this.db
      .prepare(
        "INSERT INTO messages (id, from_name, to_name, time, body, reply_to, thread_id, hops, status, kind, due) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(m.id, m.from_name, m.to_name, m.time, m.body, m.reply_to, m.thread_id, m.hops, m.status, m.kind ?? null, m.due ?? null);
  }

  message(id: string): MessageRow | undefined {
    return this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | undefined;
  }

  queued(to: string): MessageRow[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE to_name = ? AND status = 'queued' ORDER BY time, rowid")
      .all(to) as unknown as MessageRow[];
  }

  /** to_name -> time of its oldest queued message. */
  oldestQueued(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT to_name, MIN(time) AS t FROM messages WHERE status = 'queued' GROUP BY to_name")
      .all() as unknown as { to_name: string; t: number }[];
    return new Map(rows.map((r) => [r.to_name, r.t]));
  }

  queuedCounts(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT to_name, COUNT(*) AS n FROM messages WHERE status = 'queued' GROUP BY to_name")
      .all() as unknown as { to_name: string; n: number }[];
    return new Map(rows.map((r) => [r.to_name, r.n]));
  }

  /** Give a queued pool message to one member (DESIGN.md §6). False if it was no longer queued in the pool. */
  assign(id: string, pool: string, member: string): boolean {
    const r = this.db
      .prepare("UPDATE messages SET pool = to_name, to_name = ? WHERE id = ? AND to_name = ? AND status = 'queued'")
      .run(member, id, pool);
    return r.changes === 1;
  }

  /** Put a member's queued pool messages back in their pool (it cannot open). Returns how many. */
  returnToPool(member: string): number {
    const r = this.db
      .prepare("UPDATE messages SET to_name = pool WHERE to_name = ? AND status = 'queued' AND pool IS NOT NULL")
      .run(member);
    return Number(r.changes);
  }

  markInFlight(ids: string[]) {
    const st = this.db.prepare("UPDATE messages SET status = 'in_flight', attempts = attempts + 1 WHERE id = ?");
    this.tx(() => ids.forEach((id) => st.run(id)));
  }

  /** Back to the queue without using up a delivery attempt (the API was down, not the message's fault). */
  requeueKeepAttempts(ids: string[]) {
    const st = this.db.prepare("UPDATE messages SET status = 'queued', attempts = MAX(attempts - 1, 0) WHERE id = ?");
    this.tx(() => ids.forEach((id) => st.run(id)));
  }

  setStatus(ids: string[], status: MessageStatus) {
    const st = this.db.prepare("UPDATE messages SET status = ? WHERE id = ?");
    this.tx(() => ids.forEach((id) => st.run(status, id)));
  }

  messages(ids: string[]): MessageRow[] {
    return ids.map((id) => this.message(id)).filter((m): m is MessageRow => !!m);
  }

  maxHops(threadId: string): number {
    const r = this.db.prepare("SELECT MAX(hops) AS h FROM messages WHERE thread_id = ?").get(threadId) as { h: number | null };
    return r.h ?? 0;
  }

  /** Messages to `to` newer than `after` (ms), oldest first. Scheduled (and cancelled) ones are not sent yet. */
  messagesTo(to: string, after: number): MessageRow[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE to_name = ? AND time > ? AND status NOT IN ('scheduled', 'cancelled') ORDER BY time, rowid")
      .all(to, after) as unknown as MessageRow[];
  }

  /** How many messages `from` has sent since `since` (ms), whatever their status. */
  sentSince(from: string, since: number): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE from_name = ? AND time >= ?").get(from, since) as { n: number };
    return r.n;
  }

  /** Scheduled messages, soonest first (DESIGN.md §11). */
  scheduled(): MessageRow[] {
    return this.db.prepare("SELECT * FROM messages WHERE status = 'scheduled' ORDER BY due, rowid").all() as unknown as MessageRow[];
  }

  /**
   * Scheduled messages due by `now` leave the schedule: queued (or outbound,
   * for `outbound(to)`), with `time` = now, so they are new mail. Returns them.
   */
  releaseDue(now: number, outbound: (to: string) => boolean): MessageRow[] {
    return this.tx(() => {
      const due = this.db
        .prepare("SELECT * FROM messages WHERE status = 'scheduled' AND due <= ? ORDER BY due, rowid")
        .all(now) as unknown as MessageRow[];
      const st = this.db.prepare("UPDATE messages SET status = ?, time = ? WHERE id = ? AND status = 'scheduled'");
      for (const m of due) {
        m.status = outbound(m.to_name) ? "outbound" : "queued";
        m.time = now;
        st.run(m.status, now, m.id);
      }
      return due;
    });
  }

  /** Call off a scheduled message. False if it is not (or no longer) scheduled. */
  cancelScheduled(id: string): boolean {
    return this.db.prepare("UPDATE messages SET status = 'cancelled' WHERE id = ? AND status = 'scheduled'").run(id).changes === 1;
  }

  log(filter: { worker?: string; thread?: string; limit: number }): MessageRow[] {
    let sql = "SELECT * FROM messages";
    const args: SQLInputValue[] = [];
    if (filter.worker) {
      sql += " WHERE from_name = ? OR to_name = ? OR pool = ?";
      args.push(filter.worker, filter.worker, filter.worker);
    } else if (filter.thread) {
      sql += " WHERE thread_id = ?";
      args.push(filter.thread);
    }
    sql += " ORDER BY time DESC, rowid DESC LIMIT ?";
    args.push(filter.limit);
    return (this.db.prepare(sql).all(...args) as unknown as MessageRow[]).reverse();
  }

  // ------------------------------------------------------------ peers (DESIGN.md §17)

  /** Messages waiting for the relay to `peer`, oldest first. */
  outboundTo(peer: string): MessageRow[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE to_name >= ? AND to_name < ? AND status = 'outbound' ORDER BY time, rowid")
      .all(...peerRange(peer)) as unknown as MessageRow[];
  }

  outboundCount(peer: string): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE to_name >= ? AND to_name < ? AND status = 'outbound'")
      .get(...peerRange(peer)) as { n: number };
    return r.n;
  }

  /** The peer has the messages: outbound -> `status` (done or failed). No transaction of its own. */
  settleOutbound(ids: string[], status: "done" | "failed") {
    const st = this.db.prepare("UPDATE messages SET status = ? WHERE id = ? AND status = 'outbound'");
    for (const id of ids) st.run(status, id);
  }

  /**
   * Passive side: the peer confirmed it stored these messages (outbound to it,
   * or, with `human`, forwarded messages for the human). No transaction of its own.
   */
  ackRelayed(peer: string, ids: string[], human: boolean) {
    const [lo, hi] = peerRange(peer);
    const st = this.db.prepare(
      `UPDATE messages SET status = 'done' WHERE id = ? AND (
         (status = 'outbound' AND to_name >= ? AND to_name < ?) OR (? AND status = 'queued' AND to_name = 'human'))`,
    );
    for (const id of ids) st.run(id, lo, hi, human ? 1 : 0);
  }

  peer(name: string): PeerRow | undefined {
    return this.db.prepare("SELECT * FROM peers WHERE name = ?").get(name) as PeerRow | undefined;
  }

  updatePeer(name: string, patch: Partial<Omit<PeerRow, "name">>) {
    this.db.prepare("INSERT INTO peers (name) VALUES (?) ON CONFLICT(name) DO NOTHING").run(name);
    const keys = Object.keys(patch).filter((k) => ["directory", "last_ok", "last_error", "last_error_time", "failures"].includes(k));
    if (!keys.length) return;
    const values = keys.map((k) => (patch as Record<string, SQLInputValue>)[k] ?? null);
    this.db.prepare(`UPDATE peers SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE name = ?`).run(...values, name);
  }

  /** The peer's workers as it last reported them; undefined before the first relay round. */
  peerDirectory(name: string): DirEntry[] | undefined {
    const d = this.peer(name)?.directory;
    if (!d) return undefined;
    try {
      return JSON.parse(d) as DirEntry[];
    } catch {
      return undefined;
    }
  }

  /** Daemon startup: no session survives a restart (except a human's attached one). */
  resetOnStartup() {
    this.tx(() => {
      this.db.exec("UPDATE workers SET compacting_since = NULL");
      this.db.exec("UPDATE workers SET state = 'CLOSED', bg_tasks = 0, turn_started_at = NULL WHERE state != 'ATTACHED'");
      this.db.exec("UPDATE messages SET status = 'queued' WHERE status = 'in_flight'");
    });
  }

  // ------------------------------------------------------------ usage / cost

  /** Returns the row id (for setUsageContext). */
  addUsage(u: UsageRow): number {
    const r = this.db
      .prepare(
        `INSERT INTO usage (time, worker, session_id, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, kind, context_tokens, start_time, compact_pre, compact_post)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        u.time,
        u.worker,
        u.session_id,
        u.cost_usd,
        u.input_tokens,
        u.output_tokens,
        u.cache_read_tokens,
        u.cache_write_tokens,
        u.kind ?? null,
        u.context_tokens ?? null,
        u.start_time ?? null,
        u.compact_pre ?? null,
        u.compact_post ?? null,
      );
    return Number(r.lastInsertRowid);
  }

  setUsageContext(id: number, tokens: number) {
    this.db.prepare("UPDATE usage SET context_tokens = ? WHERE id = ?").run(tokens, id);
  }

  /** Turn ends with a recorded context size in [since, until), by worker then time. */
  turnContexts(since: number, until: number, workers: string[]): TurnContextRow[] {
    if (!workers.length) return [];
    return this.db
      .prepare(
        `SELECT time, start_time, worker, session_id, kind, context_tokens, cost_usd, compact_pre, compact_post FROM usage
         WHERE time >= ? AND time < ? AND context_tokens IS NOT NULL AND worker IN (${workers.map(() => "?").join(", ")})
         ORDER BY worker, time, id`,
      )
      .all(since, until, ...workers) as unknown as TurnContextRow[];
  }

  /** Total cost since `time` (ms). */
  costSince(time: number): number {
    const r = this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage WHERE time >= ?").get(time) as { c: number };
    return r.c;
  }

  /** worker -> cost since `time` (ms). */
  costByWorkerSince(time: number): Map<string, number> {
    const rows = this.db
      .prepare("SELECT worker, SUM(cost_usd) AS c FROM usage WHERE time >= ? GROUP BY worker")
      .all(time) as unknown as { worker: string; c: number }[];
    return new Map(rows.map((r) => [r.worker, r.c]));
  }

  /**
   * Per local day and worker, newest day first, for the last `days` days.
   * The token sums are the turns' own (main loop); keep-warm refreshes are only in `warm_cost` and `refreshes`.
   */
  costByDay(days: number): CostDay[] {
    const since = startOfToday() - (days - 1) * 86_400_000;
    const turnsOnly = (col: string) => `SUM(CASE WHEN kind = 'keep-warm' THEN 0 ELSE ${col} END) AS ${col}`;
    return this.db
      .prepare(
        `SELECT date(time / 1000, 'unixepoch', 'localtime') AS day, worker,
                SUM(cost_usd) AS cost, SUM(kind IS NOT 'keep-warm') AS turns,
                ${["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens"].map(turnsOnly).join(", ")},
                SUM(CASE WHEN kind = 'keep-warm' THEN cost_usd ELSE 0 END) AS warm_cost, SUM(kind IS 'keep-warm') AS refreshes
         FROM usage WHERE time >= ? GROUP BY day, worker ORDER BY day DESC, worker`,
      )
      .all(since) as unknown as CostDay[];
  }

  /**
   * Turns that keep-warm saved a cold start (DESIGN.md §20), per local day and worker, for the last `days` days:
   * the turn began more than `ttlMs` after the worker's previous turn ended (its cache would have expired)
   * but within `ttlMs` of a refresh made since then. `prefix_tokens`: what those refreshes kept in the cache.
   */
  keptWarmByDay(days: number, ttlMs: number): KeptWarmDay[] {
    const since = startOfToday() - (days - 1) * 86_400_000;
    // The previous turn may lie before the period; a day back is far beyond any refresh chain.
    const rows = this.db
      .prepare(
        `SELECT date(time / 1000, 'unixepoch', 'localtime') AS day, worker, kind, time, start_time,
                cache_read_tokens + cache_write_tokens AS prefix
         FROM usage WHERE time >= ? ORDER BY worker, COALESCE(start_time, time), id`,
      )
      .all(since - 86_400_000) as unknown as { day: string; worker: string; kind: string | null; time: number; start_time: number | null; prefix: number }[];
    const out = new Map<string, KeptWarmDay>();
    let worker = "";
    let prevEnd: number | undefined;
    let refresh: { start: number; prefix: number } | undefined;
    for (const r of rows) {
      if (r.worker !== worker) {
        worker = r.worker;
        prevEnd = refresh = undefined;
      }
      if (r.kind === "keep-warm") {
        if (prevEnd !== undefined && r.start_time !== null && r.start_time > prevEnd) refresh = { start: r.start_time, prefix: r.prefix };
        continue;
      }
      const start = r.start_time;
      if (r.time >= since && start !== null && prevEnd !== undefined && refresh && start - prevEnd > ttlMs && start - refresh.start <= ttlMs) {
        const key = `${r.day}\0${r.worker}`;
        const d = out.get(key) ?? { day: r.day, worker: r.worker, turns: 0, prefix_tokens: 0 };
        d.turns++;
        d.prefix_tokens += refresh.prefix;
        out.set(key, d);
      }
      prevEnd = Math.max(prevEnd ?? 0, r.time);
      refresh = undefined;
    }
    return [...out.values()];
  }

  // ------------------------------------------------------------ jobs (DESIGN.md §8)

  insertJob(j: JobRow) {
    this.db
      .prepare(
        "INSERT INTO jobs (id, owner, name, command, cwd, log, pid, started, ended, status, exit_code, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(j.id, j.owner, j.name, j.command, j.cwd, j.log, j.pid, j.started, j.ended, j.status, j.exit_code, j.detail);
  }

  job(id: string): JobRow | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
  }

  setJobPid(id: string, pid: number) {
    this.db.prepare("UPDATE jobs SET pid = ? WHERE id = ?").run(pid, id);
  }

  /** Records a running job's end. Only the first end counts: returns false when it had already ended. */
  finishJob(id: string, end: { status: Exclude<JobStatus, "running">; exitCode: number | null; detail: string | null; time: number }): boolean {
    const r = this.db
      .prepare("UPDATE jobs SET status = ?, exit_code = ?, detail = ?, ended = ? WHERE id = ? AND status = 'running'")
      .run(end.status, end.exitCode, end.detail, end.time, id);
    return Number(r.changes) === 1;
  }

  runningJobs(): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE status = 'running' ORDER BY started").all() as unknown as JobRow[];
  }

  /** Running jobs, and jobs that ended at or after `since`, oldest first. */
  jobs(since: number): JobRow[] {
    return this.db
      .prepare("SELECT * FROM jobs WHERE status = 'running' OR ended >= ? ORDER BY started")
      .all(since) as unknown as JobRow[];
  }

  // ------------------------------------------------------------ events / meta

  event(worker: string | null, kind: string, detail?: string) {
    this.db.prepare("INSERT INTO events (time, worker, kind, detail) VALUES (?, ?, ?, ?)").run(Date.now(), worker, kind, detail ?? null);
  }

  events(limit: number, worker?: string): EventRow[] {
    const rows = worker
      ? this.db.prepare("SELECT * FROM events WHERE worker = ? ORDER BY id DESC LIMIT ?").all(worker, limit)
      : this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit);
    return (rows as unknown as EventRow[]).reverse();
  }

  getMeta(key: string): string | undefined {
    const r = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return r?.value;
  }

  setMeta(key: string, value: string | null) {
    if (value === null) this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}
