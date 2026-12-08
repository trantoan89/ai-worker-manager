/**
 * Interactive `awm send` (DESIGN.md §15.2): with no --to, pick the recipient
 * from a list; with no text, write the message in an editor (Markdown file).
 * The editor is $VISUAL, else $EDITOR, else Notepad on Windows and vim elsewhere.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pools, type Config } from "./config.ts";
import { paint, stateLabel, tableLines } from "./format.ts";
import type { Store } from "./store.ts";

export interface Target {
  name: string;
  /** The list row, plain text (columns already padded). */
  line: string;
}

const firstLine = (s: string) => s.split("\n")[0].trim();

/** Everyone the human may send to: workers, pools, and the workers peers have listed. */
export function sendTargets(cfg: Config, store: Store): Target[] {
  const counts = store.queuedCounts();
  const queued = (name: string) => (counts.get(name) ? `${counts.get(name)} queued` : "");
  const rows: { name: string; cells: string[] }[] = [];
  for (const wc of cfg.workers) {
    const w = store.worker(wc.name);
    rows.push({ name: wc.name, cells: [wc.name, w ? stateLabel(w) : "CLOSED", queued(wc.name), firstLine(wc.role)] });
  }
  for (const [pool, members] of pools(cfg)) {
    rows.push({ name: pool, cells: [pool, `pool of ${members.length}`, queued(pool), firstLine(members[0].role)] });
  }
  for (const peer of Object.keys(cfg.peers)) {
    for (const d of store.peerDirectory(peer) ?? []) {
      const name = `${peer}/${d.name}`;
      rows.push({ name, cells: [name, `on ${peer}`, "", firstLine(d.role)] });
    }
  }
  if (!rows.length) return [];
  const lines = tableLines(rows.map((r) => r.cells));
  return rows.map((r, i) => ({ name: r.name, line: lines[i] }));
}

export interface Key {
  name?: string;
  ctrl?: boolean;
  sequence?: string;
}

/** One key press in the list: the new selected index, or the choice is made / cancelled. */
export function pickStep(index: number, count: number, key: Key): number | "pick" | "cancel" {
  if ((key.ctrl && (key.name === "c" || key.name === "d")) || key.name === "escape" || key.name === "q") return "cancel";
  if (key.name === "return" || key.name === "enter") return "pick";
  if (key.name === "up" || key.name === "k") return (index - 1 + count) % count;
  if (key.name === "down" || key.name === "j" || key.name === "tab") return (index + 1) % count;
  if (key.name === "home") return 0;
  if (key.name === "end") return count - 1;
  const digit = Number(key.sequence);
  if (key.sequence?.length === 1 && digit >= 1 && digit <= count) return digit - 1;
  return index;
}

/**
 * Shows `targets` as a list to pick from with the arrow keys (or j/k, or the
 * number) and Enter. Esc, q or Ctrl+C cancel. Needs a TTY on stdin and stdout.
 */
export function pickTarget(targets: Target[], title: string): Promise<string | null> {
  const out = process.stdout;
  const stdin = process.stdin;
  let index = 0;
  let drawn = 0;
  const draw = () => {
    const width = Math.max(20, (out.columns || 80) - 1);
    const lines = targets.map((t, i) => {
      const num = i < 9 ? `${i + 1}` : " ";
      const text = `${i === index ? "❯" : " "} ${num} ${t.line}`.slice(0, width);
      return i === index ? paint(["cyan", "bold"], text) : text;
    });
    lines.push(paint("gray", "↑/↓ move, Enter select, Esc cancel"));
    if (drawn) out.write(`\x1b[${drawn}A`);
    for (const l of lines) out.write(`\x1b[2K${l}\n`);
    drawn = lines.length;
  };
  return new Promise((resolve) => {
    out.write(`${paint("bold", title)}\n\x1b[?25l`);
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    const finish = (choice: string | null) => {
      stdin.off("keypress", onKey);
      stdin.setRawMode(false);
      stdin.pause();
      // Replace the list with the choice.
      out.write(`\x1b[${drawn}A\x1b[0J\x1b[?25h`);
      out.write(choice ? `to: ${paint("bold", choice)}\n` : "cancelled\n");
      resolve(choice);
    };
    const onKey = (_: string, key: Key) => {
      const r = pickStep(index, targets.length, key ?? {});
      if (r === "cancel") return finish(null);
      if (r === "pick") return finish(targets[index].name);
      if (r !== index) {
        index = r;
        draw();
      }
    };
    stdin.on("keypress", onKey);
    draw();
  });
}

const HEADER = "<!-- awm send:";

/** The draft's first lines: an HTML comment, so it does not show in Markdown, and it is not sent. */
export function draftTemplate(to: string, replyTo?: string): string {
  return [
    `${HEADER} message to ${to}${replyTo ? `, replying to ${replyTo}` : ""}.`,
    "     Write it in Markdown below this comment, save, and close the editor to send it.",
    "     An empty message cancels. This comment is not sent. -->",
    "",
    "",
  ].join("\n");
}

/** The message in a saved draft: without the template comment, a BOM, CRLFs, and blank lines around it. */
export function draftBody(text: string): string {
  let t = text.replace(/^﻿/, "").replace(/\r\n/g, "\n").trimStart();
  if (t.startsWith(HEADER)) {
    const end = t.indexOf("-->");
    t = end < 0 ? "" : t.slice(end + 3);
  }
  return t.trim();
}

/** The editor command line and whether it needs a shell (a $VISUAL/$EDITOR may carry arguments). */
export function editorCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): { cmd: string; shell: boolean } {
  const own = env.VISUAL?.trim() || env.EDITOR?.trim();
  if (own) return { cmd: own, shell: true };
  return { cmd: platform === "win32" ? "notepad.exe" : "vim", shell: false };
}

export type EditResult = { body: string; file: string } | { cancelled: string };

/**
 * Opens a draft `.md` file in the editor and waits for it to close. The draft
 * file stays on disk; the caller removes it once the message is stored.
 */
export function editMessage(to: string, replyTo?: string): EditResult {
  const file = path.join(os.tmpdir(), `awm-send-${Date.now()}.md`);
  fs.writeFileSync(file, draftTemplate(to, replyTo));
  const { cmd, shell } = editorCommand(process.env, process.platform);
  const r = shell
    ? spawnSync(`${cmd} "${file}"`, { stdio: "inherit", shell: true })
    : spawnSync(cmd, [file], { stdio: "inherit" });
  const drop = () => fs.rmSync(file, { force: true });
  if (r.error) {
    drop();
    return { cancelled: `could not run the editor "${cmd}": ${r.error.message}. Set EDITOR (see: awm help env)` };
  }
  if (r.status !== 0) {
    drop();
    return { cancelled: `the editor "${cmd}" exited with code ${r.status}; nothing sent` };
  }
  const body = draftBody(fs.readFileSync(file, "utf8"));
  if (!body) {
    drop();
    return { cancelled: "empty message; nothing sent" };
  }
  return { body, file };
}
