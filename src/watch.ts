/**
 * `awm watch`: what workers are doing, read from their session transcripts (DESIGN.md §15.2).
 * Claude Code appends every step of a turn to `<config dir>/projects/<workdir>/<session>.jsonl`
 * as it happens. This only reads those files, so it works during a turn, while a worker is
 * attached, and without a daemon. It never touches the session.
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { findTranscripts, projectDirName } from "./adopt.ts";
import { ktok, paint, type Style } from "./format.ts";
import type { Store } from "./store.ts";
import { COMPACT_TOOL, SEND_MESSAGE_TOOL } from "./tools.ts";

/** One line of output: its parts are painted separately, the text is cut to the width. */
interface Line {
  icon: string;
  style?: Style;
  text: string;
}

/** What one transcript record shows: zero or more lines at one time. */
export interface Entry {
  time: number;
  worker: string;
  lines: Line[];
}

export interface FormatOptions {
  /** Full text: every line of assistant text, tool results, multi-line commands. */
  verbose?: boolean;
}

const TEXT_LINES = 3;
const RESULT_LINES = 5;
const TAIL_START = 256 << 10;
const TAIL_MAX = 64 << 20;

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " ⏎ ").trim();
const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));

/** Up to `max` non-blank lines of `text` (all lines with verbose), with a "(+N lines)" note for the rest. */
function clip(text: string, max: number, verbose?: boolean): string[] {
  const all = text.replace(/\s+$/, "").split("\n");
  if (verbose) return all;
  const lines = all.filter((l) => l.trim());
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max), `… (+${lines.length - max} lines)`];
}

/** `mcp__awm__send_message` → `send_message`, `mcp__github__get_issue` → `github:get_issue`. */
export function toolLabel(name: string): string {
  if (name === SEND_MESSAGE_TOOL) return "send_message";
  if (name === COMPACT_TOOL) return "compact_context";
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]}:${m[2]}` : name;
}

/** The part of a tool call's input that says what it does. */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const i = input ?? {};
  const where = (p: unknown) => (p ? ` in ${str(p)}` : "");
  switch (name) {
    case "Bash":
    case "PowerShell":
      return str(i.command) + (i.run_in_background ? "  (background)" : "");
    case "Read":
      return str(i.file_path) + (i.offset ? ` :${str(i.offset)}` : "");
    case "Write":
    case "Edit":
      return str(i.file_path);
    case "NotebookEdit":
      return str(i.notebook_path);
    case "Grep":
      return `${str(i.pattern)}${where(i.path)}`;
    case "Glob":
      return `${str(i.pattern)}${where(i.path)}`;
    case "WebFetch":
      return str(i.url);
    case "WebSearch":
    case "ToolSearch":
      return str(i.query);
    case "Agent":
    case "Task":
      return `${str(i.subagent_type) || "agent"}: ${str(i.description)}`;
    case "TodoWrite":
      return Array.isArray(i.todos) ? `${i.todos.length} items` : "";
    case SEND_MESSAGE_TOOL:
      return `to ${str(i.to)}${i.reply_to ? ` (reply to ${str(i.reply_to)})` : ""}: ${str(i.body)}`;
    default: {
      const keys = Object.keys(i);
      return keys.length ? JSON.stringify(i) : "";
    }
  }
}

/** A delivery prompt (`formatBatch`, src/messages.ts): one line per message, the preface as a note. */
function promptLines(text: string, verbose?: boolean): Line[] {
  const cmd = /^<command-name>(\/[^<]*)<\/command-name>/.exec(text);
  if (cmd) return [{ icon: "←", style: "magenta", text: cmd[1] }];
  if (/^<local-command-|^<command-/.test(text)) return [];
  const start = text.search(/^You have \d+ new messages?\.$/m);
  if (start < 0) return clip(text, TEXT_LINES, verbose).map((l, n) => ({ icon: n ? " " : "←", style: "magenta", text: l }));
  const lines: Line[] = [];
  const preface = text.slice(0, start).trim();
  if (preface) lines.push(...clip(preface, 1, verbose).map((l) => ({ icon: "←", style: "magenta" as Style, text: `note: ${l}` })));
  const parts = text.slice(start).split(/^--- message /m).slice(1);
  for (const p of parts) {
    const nl = p.indexOf("\n");
    const head = nl < 0 ? p : p.slice(0, nl);
    const body = (nl < 0 ? "" : p.slice(nl + 1)).trim();
    const field = (k: string) => new RegExp(`(?:^| )${k}=(\\S+)`).exec(head)?.[1];
    const reply = field("reply_to") ? `, reply to ${field("reply_to")}` : "";
    const label = `mail from ${field("from") ?? "?"} (${field("id") ?? "?"}${reply}): `;
    const bodyLines = verbose ? body.split("\n") : [oneLine(body)];
    lines.push({ icon: "←", style: "magenta", text: label + bodyLines[0] });
    for (const l of bodyLines.slice(1)) lines.push({ icon: " ", text: l });
  }
  return lines;
}

/** Text of a tool result's content: a string or a list of blocks. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b?.type === "text" ? str(b.text) : b?.type === "tool_reference" ? `(tool ${str(b.tool_name)})` : b?.type ? `(${b.type})` : ""))
    .join("\n");
}

/**
 * The lines one transcript record shows, or null for the many records that say nothing about
 * what the worker does (attachments, API request logs, cost state, subagent sidechains...).
 */
export function formatRecord(rec: any, worker: string, opts: FormatOptions = {}): Entry | null {
  if (!rec || typeof rec !== "object" || rec.isSidechain) return null;
  const time = Date.parse(rec.timestamp);
  if (Number.isNaN(time)) return null;
  const lines: Line[] = [];
  const v = opts.verbose;
  const content = rec.message?.content;

  if (rec.type === "user" && !rec.isMeta && !rec.isCompactSummary) {
    if (typeof content === "string") lines.push(...promptLines(content, v));
    else if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "text" && typeof b.text === "string") lines.push(...promptLines(b.text, v));
        if (b?.type !== "tool_result") continue;
        const text = resultText(b.content).trim();
        if (b.is_error) {
          const err = (text || "(error)").split("\n");
          (v ? err : err.slice(0, 1)).forEach((l, n) => lines.push({ icon: n ? " " : "✗", style: "red", text: l }));
        } else if (v) {
          clip(text || "(no output)", RESULT_LINES).forEach((l, n) => lines.push({ icon: n ? " " : "✓", style: "gray", text: l }));
        }
      }
    }
  } else if (rec.type === "assistant" && Array.isArray(content)) {
    if (rec.isApiErrorMessage || rec.message?.model === "<synthetic>") {
      const text = content.map((b: any) => (b?.type === "text" ? str(b.text) : "")).join(" ").trim();
      if (text) lines.push({ icon: "✗", style: ["red", "bold"], text });
    } else {
      for (const b of content) {
        if (b?.type === "text" && str(b.text).trim()) {
          clip(str(b.text).trim(), TEXT_LINES, v).forEach((l, n) => lines.push({ icon: n ? " " : "•", text: l }));
        } else if (b?.type === "tool_use") {
          const sum = toolSummary(b.name, b.input);
          const [first, ...rest] = v ? sum.split("\n") : [oneLine(sum)];
          lines.push({ icon: "→", style: "cyan", text: `${toolLabel(b.name)}${first ? `  ${first}` : ""}` });
          for (const l of rest) lines.push({ icon: " ", text: l });
        }
      }
    }
  } else if (rec.type === "system") {
    if (rec.subtype === "compact_boundary") {
      const m = rec.compactMetadata ?? {};
      const size = typeof m.preTokens === "number" ? ` at ${ktok(m.preTokens)}` : "";
      lines.push({ icon: "─", style: "yellow", text: `compacted (${m.trigger ?? "?"})${size}` });
    } else if (rec.subtype === "api_error") {
      const e = rec.error ?? {};
      const retry = rec.retryAttempt ? `, retry ${rec.retryAttempt}/${rec.maxRetries ?? "?"} in ${Math.round((rec.retryInMs ?? 0) / 100) / 10}s` : "";
      lines.push({ icon: "!", style: "yellow", text: `API error ${str(e.formatted || e.message || e.status)}${retry}` });
    } else if (rec.subtype === "turn_duration" && typeof rec.durationMs === "number") {
      lines.push({ icon: "─", style: "gray", text: `turn done (${Math.round(rec.durationMs / 1000)}s)` });
    }
  }
  return lines.length ? { time, worker, lines } : null;
}

/**
 * Complete JSON lines of a byte range; `end` is just after the last newline read, so a line
 * still being written is read next time. `midLine`: `from` may be inside a line; skip to the next.
 */
function readLines(file: string, from: number, to: number, midLine = false): { records: unknown[]; end: number } {
  if (to <= from) return { records: [], end: from };
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return { records: [], end: from }; // deleted meanwhile
  }
  try {
    const buf = Buffer.alloc(to - from);
    const n = fs.readSync(fd, buf, 0, buf.length, from);
    const last = buf.subarray(0, n).lastIndexOf(10);
    if (last < 0) return { records: [], end: from };
    const start = midLine ? buf.indexOf(10) + 1 : 0;
    const records: unknown[] = [];
    for (const l of buf.subarray(start, last).toString("utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        records.push(JSON.parse(l));
      } catch {
        // not JSON
      }
    }
    return { records, end: from + last + 1 };
  } catch {
    return { records: [], end: from };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The last `count` entries of a transcript and the offset to follow it from. Reads backwards
 * in growing chunks, so a transcript of hundreds of MB is not read whole.
 */
export function tailEntries(file: string, worker: string, count: number, opts: FormatOptions = {}): { entries: Entry[]; end: number } {
  const size = fs.statSync(file).size;
  let bytes = TAIL_START;
  for (;;) {
    const from = Math.max(0, size - bytes);
    const { records, end } = readLines(file, from, size, from > 0);
    const entries = records.map((r) => formatRecord(r, worker, opts)).filter((e): e is Entry => !!e);
    if (entries.length >= count || from === 0 || bytes >= TAIL_MAX) return { entries: count ? entries.slice(-count) : [], end };
    bytes *= 4;
  }
}

/** The transcript of a worker's session: the one in its workdir's project folder if there are several. */
export function transcriptFile(configDir: string, workdir: string, sessionId: string): string | null {
  const files = findTranscripts(configDir, sessionId);
  const own = path.join(configDir, "projects", projectDirName(workdir), `${sessionId}.jsonl`);
  return files.find((f) => path.resolve(f) === path.resolve(own)) ?? files[0] ?? null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const clock = (t: number) => {
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
const day = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

export interface Printer {
  print(entries: Entry[]): void;
  note(worker: string, text: string): void;
}

/**
 * Prints entries as `HH:MM:SS [worker] icon text`, with a date line when the day changes.
 * `nameWidth` > 0 adds the worker column (watching several); `width` cuts lines (a terminal).
 */
export function printer(out: (line: string) => void, nameWidth: number, width = Infinity): Printer {
  let lastDay = "";
  const name = (w: string) => (nameWidth ? `${paint("bold", w.padEnd(nameWidth))} ` : "");
  const cut = (text: string, room: number) => (text.length > room ? `${text.slice(0, Math.max(1, room - 1))}…` : text);
  return {
    print(entries) {
      for (const e of [...entries].sort((a, b) => a.time - b.time)) {
        const d = day(e.time);
        if (d !== lastDay) {
          if (lastDay || d !== day(Date.now())) out(paint("gray", `── ${d}`));
          lastDay = d;
        }
        e.lines.forEach((l, n) => {
          const lead = n ? " ".repeat(8) : paint("gray", clock(e.time));
          const room = width - 9 - (nameWidth ? nameWidth + 1 : 0) - 2;
          out(`${lead} ${name(n ? "" : e.worker)}${paint(l.style, `${l.icon} ${cut(l.text, room)}`)}`);
        });
      }
    },
    note(worker, text) {
      out(paint("gray", `${"".padEnd(8)} ${nameWidth ? `${worker.padEnd(nameWidth)} ` : ""}── ${text}`));
    },
  };
}

export interface WatchTarget {
  name: string;
  workdir: string;
}

export interface WatchOptions extends FormatOptions {
  store: Store;
  configDir: string;
  workers: WatchTarget[];
  /** How many past entries to show first (all workers together). */
  count: number;
  /** Keep reading new entries until `signal` aborts. */
  follow?: boolean;
  signal?: AbortSignal;
  pollMs?: number;
  out: Printer;
}

interface Watched {
  target: WatchTarget;
  sessionId: string | null;
  file: string | null;
  offset: number;
}

/**
 * Shows the last `count` entries of each worker's current transcript, then (with `follow`)
 * whatever is appended. When a worker's session changes (a fresh start after a reset, new
 * instructions or a lost transcript) it says so and reads the new transcript from its start.
 */
export async function watch(o: WatchOptions): Promise<void> {
  const pollMs = o.pollMs ?? 500;
  const watched: Watched[] = o.workers.map((target) => ({ target, sessionId: null, file: null, offset: 0 }));
  const first: Entry[] = [];
  for (const w of watched) {
    const row = o.store.worker(w.target.name);
    w.sessionId = row?.session_id ?? null;
    if (!w.sessionId) {
      o.out.note(w.target.name, "no session yet");
      continue;
    }
    w.file = transcriptFile(o.configDir, w.target.workdir, w.sessionId);
    if (!w.file) {
      o.out.note(w.target.name, `${row!.state}, session ${w.sessionId.slice(0, 8)}: no transcript found under ${path.join(o.configDir, "projects")}`);
      continue;
    }
    const tail = tailEntries(w.file, w.target.name, o.count, o);
    first.push(...tail.entries);
    w.offset = tail.end;
  }
  o.out.print(first.sort((a, b) => a.time - b.time).slice(-o.count));
  if (!o.follow) return;

  while (!o.signal?.aborted) {
    try {
      await sleep(pollMs, undefined, { signal: o.signal });
    } catch {
      break;
    }
    const fresh: Entry[] = [];
    for (const w of watched) {
      const id = o.store.worker(w.target.name)?.session_id ?? null;
      if (id !== w.sessionId) {
        o.out.note(w.target.name, id ? `new session ${id.slice(0, 8)}` : "session dropped");
        Object.assign(w, { sessionId: id, file: null, offset: 0 });
      }
      if (!w.sessionId) continue;
      // A new session's transcript appears with its first write.
      w.file ??= transcriptFile(o.configDir, w.target.workdir, w.sessionId);
      if (!w.file) continue;
      let size: number;
      try {
        size = fs.statSync(w.file).size;
      } catch {
        continue; // deleted (cleanup); a new session id follows
      }
      if (size < w.offset) w.offset = 0;
      const { records, end } = readLines(w.file, w.offset, size);
      w.offset = end;
      for (const r of records) {
        const e = formatRecord(r, w.target.name, o);
        if (e) fresh.push(e);
      }
    }
    o.out.print(fresh);
  }
}
