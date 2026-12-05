import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export type WorkerState = "CLOSED" | "STARTING" | "IDLE" | "BUSY" | "COMPACTING" | "CLOSING" | "ATTACHED";
export type MessageStatus = "queued" | "in_flight" | "done" | "failed" | "blocked";
export type WorkerRequest = "attach" | "attach-interrupt" | "detach";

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
}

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
]);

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
    `);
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

  // ------------------------------------------------------------ messages

  insertMessage(m: Omit<MessageRow, "attempts">) {
    this.db
      .prepare(
        "INSERT INTO messages (id, from_name, to_name, time, body, reply_to, thread_id, hops, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(m.id, m.from_name, m.to_name, m.time, m.body, m.reply_to, m.thread_id, m.hops, m.status);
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

  markInFlight(ids: string[]) {
    const st = this.db.prepare("UPDATE messages SET status = 'in_flight', attempts = attempts + 1 WHERE id = ?");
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

  /** Messages to `to` newer than `after` (ms), oldest first. */
  messagesTo(to: string, after: number): MessageRow[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE to_name = ? AND time > ? ORDER BY time, rowid")
      .all(to, after) as unknown as MessageRow[];
  }

  log(filter: { worker?: string; thread?: string; limit: number }): MessageRow[] {
    let sql = "SELECT * FROM messages";
    const args: SQLInputValue[] = [];
    if (filter.worker) {
      sql += " WHERE from_name = ? OR to_name = ?";
      args.push(filter.worker, filter.worker);
    } else if (filter.thread) {
      sql += " WHERE thread_id = ?";
      args.push(filter.thread);
    }
    sql += " ORDER BY time DESC, rowid DESC LIMIT ?";
    args.push(filter.limit);
    return (this.db.prepare(sql).all(...args) as unknown as MessageRow[]).reverse();
  }

  /** Daemon startup: no session survives a restart (except a human's attached one). */
  resetOnStartup() {
    this.tx(() => {
      this.db.exec("UPDATE workers SET state = 'CLOSED', bg_tasks = 0, turn_started_at = NULL WHERE state != 'ATTACHED'");
      this.db.exec("UPDATE messages SET status = 'queued' WHERE status = 'in_flight'");
    });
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
