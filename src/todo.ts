import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { protectedDir } from "./hooks.ts";

/**
 * The team's todo list (DESIGN.md §19): a Markdown checklist kept by one
 * worker. When the team has stopped and the list still has open items, the
 * manager reminds that worker to continue.
 */
export interface TodoConfig {
  /** The list, relative to the config file. */
  file: string;
  /** The worker that keeps the list and gets the reminders. */
  worker: string;
  /** The reminder; {file}, {open}, {nudge} and {maxNudges} are filled in. */
  prompt: string;
  /** The team must have been done this long before a reminder. */
  quietSec: number;
  /** Reminders in a row while the file does not change; then the human is told once. */
  maxNudges: number;
}

export const TODO_DEFAULTS = {
  prompt:
    "The team has stopped, but the todo list {file} still has open items:\n{open}\n\n" +
    "Continue: start the next item yourself or assign it, and record in the file what you decided. " +
    "Mark finished items [x], items waiting for a job or another machine [~], and items waiting for the human [!]: only [ ] items wake the team. " +
    "This is reminder {nudge} of {maxNudges}; if the file is still unchanged after the last one, the human is asked to step in.",
  quietSec: 60,
  maxNudges: 2,
};

/** Checkbox states: open, done, waiting for a job/machine, waiting for the human. */
const ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX~!])\]\s*(.*)$/;

export interface TodoList {
  /** Text of each `[ ]` item, in file order. */
  open: string[];
  /** `[~]` and `[!]` items. */
  waiting: number;
  done: number;
}

/** Counts the checkbox lines of a todo file; any other line is ignored. */
export function parseTodo(text: string): TodoList {
  const list: TodoList = { open: [], waiting: 0, done: 0 };
  for (const line of text.split(/\r?\n/)) {
    const m = ITEM_RE.exec(line);
    if (!m) continue;
    if (m[1] === " ") list.open.push(m[2].trim());
    else if (m[1] === "~" || m[1] === "!") list.waiting++;
    else list.done++;
  }
  return list;
}

export const todoHash = (text: string) => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);

/** The file's text, or "" when it does not exist yet. Other errors are thrown. */
export function readTodo(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

/** The reminders sent since the file last changed (meta.todo_nudge). */
export interface NudgeState {
  /** todoHash of the file when the last reminder was sent. */
  hash: string;
  /** Reminders sent while the file had that hash. */
  count: number;
  /** The human was told that the list is stuck at that hash. */
  stalled?: boolean;
  /** When the last reminder was sent. */
  at?: number;
}

export function parseNudgeState(raw: string | null | undefined): NudgeState | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as NudgeState;
    return typeof s.hash === "string" && typeof s.count === "number" ? s : null;
  } catch {
    return null;
  }
}

/** Reminders already sent for a file with this hash (0 once it changed). */
export const nudgesFor = (s: NudgeState | null, hash: string) => (s?.hash === hash ? s.count : 0);

/** The open items as a list for the reminder; a long list is cut short. */
function openLines(open: string[], max = 30): string {
  const lines = open.slice(0, max).map((t) => `- [ ] ${t}`);
  if (open.length > max) lines.push(`... and ${open.length - max} more`);
  return lines.join("\n");
}

const fwd = (p: string) => p.replaceAll("\\", "/");

export function nudgeBody(t: TodoConfig, open: string[], nudge: number): string {
  const values: Record<string, string> = { file: fwd(t.file), open: openLines(open), nudge: String(nudge), maxNudges: String(t.maxNudges) };
  return t.prompt.replace(/\{(file|open|nudge|maxNudges)\}/g, (_, k: string) => values[k]);
}

/** Validates `todo` and fills in defaults; null when it is not set. */
export function checkTodo(raw: unknown, base: string, workers: { name: string; pool?: string }[]): TodoConfig | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error('todo must be an object: { "file": ..., "worker": ... }');
  const t = raw as Record<string, unknown>;
  for (const k of Object.keys(t)) {
    if (!["file", "worker", "prompt", "quietSec", "maxNudges"].includes(k)) throw new Error(`todo.${k}: unknown key (file, worker, prompt, quietSec, maxNudges)`);
  }
  if (typeof t.file !== "string" || !t.file.trim()) throw new Error("todo.file must be the path of the todo list (Markdown), relative to the config file");
  const names = workers.map((w) => w.name);
  if (typeof t.worker !== "string" || !names.includes(t.worker)) {
    const pool = workers.some((w) => w.pool === t.worker);
    throw new Error(`todo.worker must name one worker (not a pool)${pool ? `; "${t.worker}" is a pool` : ""}. Workers: ${names.join(", ")}`);
  }
  if (t.prompt !== undefined && !(typeof t.prompt === "string" && t.prompt.trim())) throw new Error("todo.prompt must be a non-empty string");
  if (t.quietSec !== undefined && !(typeof t.quietSec === "number" && t.quietSec >= 0)) throw new Error("todo.quietSec must be a number >= 0");
  if (t.maxNudges !== undefined && !(Number.isInteger(t.maxNudges) && (t.maxNudges as number) >= 1)) throw new Error("todo.maxNudges must be an integer >= 1");
  const file = path.resolve(base, t.file);
  const locked = protectedDir(file);
  if (locked) {
    throw new Error(
      `todo.file ${file} is inside ${locked}: Claude Code refuses worker writes there (it asks a person first), so ${t.worker} could never update the list. ` +
        `Move the list outside it (a symlink from the old place back to it is fine).`,
    );
  }
  return {
    file,
    worker: t.worker,
    prompt: (t.prompt as string | undefined) ?? TODO_DEFAULTS.prompt,
    quietSec: (t.quietSec as number | undefined) ?? TODO_DEFAULTS.quietSec,
    maxNudges: (t.maxNudges as number | undefined) ?? TODO_DEFAULTS.maxNudges,
  };
}
