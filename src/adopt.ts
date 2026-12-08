/**
 * `awm adopt`: make an existing Claude Code session (started by the human, in the CLI) a worker's
 * session, so the worker keeps that conversation (DESIGN.md §11 "Adopting an existing session").
 */
import fs from "node:fs";
import path from "node:path";
import { claudeConfigDir, type Config } from "./config.ts";
import { promptHash } from "./prompt.ts";
import type { Store } from "./store.ts";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Claude Code shortens longer project folder names with a hash; we do not reproduce that. */
const MAX_PLAIN_PROJECT_DIR = 200;
const TAIL_CHUNK = 1 << 20;
const TAIL_MAX = 64 << 20;

/** Claude Code's folder name under `projects/` for a working directory: every non-alphanumeric character becomes "-". */
export function projectDirName(workdir: string): string {
  return path.resolve(workdir).replace(/[^a-zA-Z0-9]/g, "-");
}

/** Every transcript file of a session id, in any project folder. */
export function findTranscripts(configDir: string, sessionId: string): string[] {
  const projects = path.join(configDir, "projects");
  if (!fs.existsSync(projects)) return [];
  return fs
    .readdirSync(projects)
    .map((d) => path.join(projects, d, `${sessionId}.jsonl`))
    .filter((f) => fs.existsSync(f));
}

/**
 * The last record of a transcript whose line contains `needle` and that `accept` maps to a
 * value (not undefined). Reads backwards from the end in chunks, at most `maxBytes`, so
 * large transcripts are not read whole.
 */
export function lastRecord<T>(file: string, needle: string, accept: (rec: Record<string, unknown>) => T | undefined, maxBytes = TAIL_MAX): T | null {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    let end = size;
    let carry = "";
    while (end > 0 && size - end < maxBytes) {
      const start = Math.max(0, end - TAIL_CHUNK);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const text = buf.toString("utf8") + carry;
      const lines = text.split("\n");
      // The first piece may be the tail of a line that starts in the previous chunk.
      carry = start > 0 ? lines.shift()! : "";
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes(needle)) continue;
        try {
          const v = accept(JSON.parse(lines[i]));
          if (v !== undefined) return v;
        } catch {
          // a half-written last line; keep looking
        }
      }
      end = start;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The session's running total cost: `totalCostUSD` of the last `cost-state` record in the transcript.
 * Claude Code appends that record and continues the total from it on resume (DESIGN.md §14).
 */
export function transcriptCost(file: string): number | null {
  return lastRecord(file, '"cost-state"', (rec) =>
    rec.type === "cost-state" && typeof rec.totalCostUSD === "number" ? (rec.totalCostUSD as number) : undefined,
  );
}

export interface AdoptResult {
  transcript: string;
  /** Running total already in the transcript, used as the cost base; null if none was found. */
  cost: number | null;
  /** The worker's previous session id, if it had one and it was replaced. */
  replaced: string | null;
}

/**
 * Point a worker at an existing session. The daemon must not be running, and the worker must be CLOSED,
 * so no process is using either session. Throws with a message for the human on any problem.
 */
export function adoptSession(cfg: Config, store: Store, worker: string, sessionId: string, opts: { force?: boolean } = {}): AdoptResult {
  const wc = cfg.workers.find((w) => w.name === worker);
  if (!wc) throw new Error(`unknown worker "${worker}"`);
  if (!SESSION_ID.test(sessionId)) throw new Error(`"${sessionId}" is not a session id (expected a UUID)`);
  const row = store.worker(worker);
  if (row && row.state !== "CLOSED") throw new Error(`${worker} is ${row.state}; it must be CLOSED to adopt a session`);
  if (row?.session_id && row.session_id !== sessionId && !opts.force) {
    throw new Error(`${worker} already has session ${row.session_id}; pass --force to replace it`);
  }
  const other = store.workers().find((w) => w.name !== worker && w.session_id === sessionId);
  if (other) throw new Error(`session ${sessionId} already belongs to worker ${other.name}`);

  const configDir = claudeConfigDir(cfg);
  const files = findTranscripts(configDir, sessionId);
  if (!files.length) throw new Error(`no transcript for session ${sessionId} under ${path.join(configDir, "projects")}`);
  const expected = projectDirName(wc.workdir);
  let transcript = files[0];
  if (expected.length <= MAX_PLAIN_PROJECT_DIR) {
    const match = files.find((f) => path.basename(path.dirname(f)) === expected);
    if (!match) {
      const found = files.map((f) => path.basename(path.dirname(f))).join(", ");
      throw new Error(
        `session ${sessionId} was started in another directory (project folder ${found}), ` +
          `but ${worker}'s workdir is ${wc.workdir} (project folder ${expected}). ` +
          `A session can only be resumed from the directory it was started in: set the worker's workdir to that directory.`,
      );
    }
    transcript = match;
  }

  const cost = transcriptCost(transcript);
  const replaced = row?.session_id && row.session_id !== sessionId ? row.session_id : null;
  store.updateWorker(worker, {
    session_id: sessionId,
    session_cost: cost,
    context_tokens: null,
    // The transcript's last write is the last API call we can know of; it decides cache warmth.
    last_api_time: Math.floor(fs.statSync(transcript).mtimeMs),
    idle_since: null,
    turn_started_at: null,
    request: null,
    bg_tasks: 0,
    // The session was started without the worker's instructions: its own part
    // matches (keep the conversation), the rest does not, so the first delivery
    // carries the full instructions (DESIGN.md §9).
    prompt_hash: `${promptHash(cfg, wc).split(":")[0]}:adopted`,
  });
  store.event(worker, "adopt", `session ${sessionId}${replaced ? ` (replaces ${replaced})` : ""}, cost so far ${cost == null ? "unknown" : `$${cost.toFixed(2)}`}`);
  return { transcript, cost, replaced };
}
