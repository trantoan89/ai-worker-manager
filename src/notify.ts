/**
 * Desktop notification for messages to the human (DESIGN.md §11).
 *
 * On Windows a hidden Windows PowerShell 5.1 process shows a toast through
 * WinRT and beeps. The script is a fixed constant; the title and body reach it
 * only through environment variables and are XML-escaped inside the script,
 * so message text is never part of a command line or of code. At most
 * MAX_RUNNING processes run at once; the rest are folded into a summary toast.
 * Windows shows only about four lines of a toast body, so with a `dir` the full
 * message is also written to <dir>/<id>.txt and clicking the toast opens it.
 * The click goes through a per-dir URI scheme (registerOpenHandler) whose
 * handler also leaves a read mark, and applyToastReads then takes the message
 * out of the human's inbox.
 * Other platforms: no-op. A notifier never throws and never blocks the caller
 * (except once per run, to register the handler: a few reg.exe calls, and a
 * compile of a few seconds when the handler is missing or changed).
 */
import { createHash } from "node:crypto";
import { execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Store } from "./store.ts";

/** `id` (the message id) names the full-text file; without it the toast is not clickable. */
export type Notifier = (from: string, body: string, id?: string) => void;
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export const TITLE_ENV = "AWM_NOTIFY_TITLE";
export const BODY_ENV = "AWM_NOTIFY_BODY";
/** URI opened by a click on the toast or its button (the open handler's, else file:); empty = not clickable. */
export const LAUNCH_ENV = "AWM_NOTIFY_LAUNCH";
/** Label of the toast's button; empty = no button. */
export const ACTION_ENV = "AWM_NOTIFY_ACTION";
/** Full-text files kept in the notifier's dir; older ones are deleted. */
export const KEEP_FILES = 200;
export const BODY_MAX_CHARS = 200;
const TIMEOUT_MS = 30_000;
const STDERR_MAX = 4_000;

/** Registered AppUserModelID of Windows PowerShell; toasts need a known app id. */
const APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

export const TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  `$title = [System.Security.SecurityElement]::Escape([string]$env:${TITLE_ENV})`,
  `$body = [System.Security.SecurityElement]::Escape([string]$env:${BODY_ENV})`,
  `$launch = [System.Security.SecurityElement]::Escape([string]$env:${LAUNCH_ENV})`,
  `$label = [System.Security.SecurityElement]::Escape([string]$env:${ACTION_ENV})`,
  "$open = ''; $actions = ''",
  "if ($launch) { $open = ' activationType=\"protocol\" launch=\"' + $launch + '\"' }",
  "if ($launch -and $label) { $actions = '<actions><action content=\"' + $label + '\" activationType=\"protocol\" arguments=\"' + $launch + '\"/></actions>' }",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml('<toast' + $open + '><visual><binding template=\"ToastGeneric\"><text>' + $title + '</text><text>' + $body + '</text></binding></visual>' + $actions + '</toast>')",
  `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($xml))`,
  "try { [console]::Beep(880, 150) } catch { }",
].join("\n");

const ENCODED_SCRIPT = Buffer.from(TOAST_SCRIPT, "utf16le").toString("base64");

export interface ToastText {
  title: string;
  body: string;
  /** file: URI opened on click (LAUNCH_ENV). */
  launch?: string;
  /** Button label (ACTION_ENV). */
  action?: string;
}

/**
 * Characters not allowed in XML 1.0 (the toast is an XML document; NUL is also
 * not allowed in env vars): C0 controls other than tab, LF and CR, lone UTF-16
 * surrogates, U+FFFE and U+FFFF. Valid surrogate pairs (emoji) are kept.
 */
const XML_INVALID = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * The single sanitizer for every toast (DESIGN.md §11): characters not allowed
 * in XML 1.0 are removed from title and body, then the body is cut to
 * BODY_MAX_CHARS code points with an ellipsis.
 */
function toastFields(title: string, body: string): ToastText {
  const clean = (s: string) => s.replace(XML_INVALID, "");
  const chars = Array.from(clean(body).trim());
  const cut = chars.length > BODY_MAX_CHARS ? chars.slice(0, BODY_MAX_CHARS - 1).join("").trimEnd() + "…" : chars.join("");
  return { title: clean(title), body: cut };
}

/** Title and body of the toast for one message (sanitized by toastFields). */
export function toastText(from: string, body: string): ToastText {
  return toastFields(`AI Worker Manager - from ${from}`, body);
}

/** Title and body of the summary toast for messages held back by the burst limit. */
export function summaryToastText(count: number, senders: string[]): ToastText {
  return toastFields(`AI Worker Manager - ${count} more messages`, `from ${senders.join(", ")}`);
}

const OPEN_ONE = "Open full message";
const OPEN_DIR = "Open messages folder";

function clickable(text: ToastText, launch: string | undefined, action: string): ToastText {
  return launch ? { ...text, launch, action } : text;
}

function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir;
  return root ? path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

/**
 * Burst limit (DESIGN.md §11): at most MAX_RUNNING toast processes per
 * notifier. Notifications arriving while all slots are taken are held as
 * pending; when a slot frees, one pending notification is shown as is, or
 * several are folded into one summary toast.
 */
export const MAX_RUNNING = 2;

/** Name (without .txt) of a message's full-text file, and of its read mark; it never leaves the dir. */
export function messageFileStem(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * Writes the full message to <dir>/<id>.txt (UTF-8 with BOM, so any editor
 * reads it right) and keeps the newest KEEP_FILES files. Returns its file: URI.
 */
export function writeFullText(dir: string, id: string, from: string, body: string, time = new Date()): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${messageFileStem(id)}.txt`);
  const header = `From: ${from}\r\nTime: ${time.toLocaleString()}\r\nId: ${id}\r\n\r\n`;
  fs.writeFileSync(file, "\uFEFF" + header + body.replace(/\r?\n/g, "\r\n") + "\r\n", "utf8");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".txt"));
  if (files.length > KEEP_FILES) {
    const byAge = files
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => a.t - b.t || a.f.localeCompare(b.f));
    for (const { f } of byAge.slice(0, files.length - KEEP_FILES)) fs.rmSync(path.join(dir, f), { force: true });
  }
  return pathToFileURL(file).href;
}

/** The daemon's notifier dir: full-text files, the open handler and its read marks. */
export function notifyDir(cfg: { dataDir: string }): string {
  return path.join(cfg.dataDir, "notify");
}

/** The handler a toast click runs, and its C# source (kept to tell when to rebuild). */
export const OPEN_EXE = "awm-open.exe";
export const OPEN_SOURCE = "awm-open.cs";
/** Subdir of the notifier's dir where the open handler leaves one empty file per message read. */
export const READ_DIR = "read";

/**
 * The open handler: a windowless .NET Framework program compiled on this
 * machine (Add-Type) into <dir>/awm-open.exe. Not a script run by wscript:
 * the launcher behind a toast click (WinRT Launcher.LaunchUriAsync) refuses a
 * URI whose handler is a Windows program in System32 (wscript, notepad), while
 * the shell (Start-Process) runs it, so only a click shows that (checked by hand).
 * Its only input is the URI `<scheme>:<stem>`, which any program or web page can
 * launch, so it accepts only a bare file stem, opens <dir>/<stem>.txt if that
 * file exists (in the default editor) and then leaves the mark
 * <dir>/read/<stem>. It never runs anything else and never writes outside its dir.
 */
export const OPEN_HANDLER_SOURCE = `// AI Worker Manager: opens a message from its toast and marks it read (DESIGN.md section 11).
// Compiled into ${OPEN_EXE} by the daemon; edits here are overwritten.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

public static class AwmOpen {
  [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int processId);

  [STAThread]
  public static int Main(string[] args) {
    string arg = args.Length > 0 ? args[0] : "";
    string stem = Regex.Replace(Regex.Replace(arg, "^[A-Za-z][A-Za-z0-9+.-]*:", ""), "^/+|/+$", "");
    if (!Regex.IsMatch(stem, "^[A-Za-z0-9_-]{1,100}$")) return 2;
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string file = Path.Combine(dir, stem + ".txt");
    if (!File.Exists(file)) return 3;
    AllowSetForegroundWindow(-1);
    Process.Start(new ProcessStartInfo(file) { UseShellExecute = true });
    string reads = Path.Combine(dir, "${READ_DIR}");
    Directory.CreateDirectory(reads);
    File.WriteAllText(Path.Combine(reads, stem), "");
    return 0;
  }
}
`;

/** Compiles the handler: source file and output path reach the fixed script only through env vars. */
const BUILD_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -TypeDefinition ([System.IO.File]::ReadAllText($env:AWM_OPEN_SOURCE)) -OutputAssembly $env:AWM_OPEN_EXE -OutputType WindowsApplication",
].join("\n");

/**
 * URI scheme of a notifier dir: one per dir (so two daemons with different
 * data dirs don't take each other's clicks), stable across restarts.
 */
export function openScheme(dir: string): string {
  const key = path.resolve(dir).toLowerCase();
  return `awm-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
}

export type RegisterFn = (dir: string) => string;

export interface RegisterDeps {
  /** Runs reg.exe with these arguments. */
  reg?: (args: string[]) => void;
  /** Compiles the C# file `source` into the windowless program `exe`. */
  build?: (source: string, exe: string) => void;
}

/**
 * Builds <dir>/awm-open.exe (only when it is missing or its source changed)
 * and registers its URI scheme for the current user (HKCU\Software\Classes,
 * no elevation), overwriting any earlier registration. Returns the scheme.
 * Throws if a step fails.
 */
export function registerOpenHandler(dir: string, deps: RegisterDeps = {}): string {
  const reg = deps.reg ?? regExe;
  const build = deps.build ?? buildExe;
  const abs = path.resolve(dir);
  fs.mkdirSync(abs, { recursive: true });
  fs.rmSync(path.join(abs, "open.js"), { force: true }); // the earlier wscript handler
  const source = path.join(abs, OPEN_SOURCE);
  const exe = path.join(abs, OPEN_EXE);
  const current = fs.existsSync(exe) && fs.existsSync(source) && fs.readFileSync(source, "utf8") === OPEN_HANDLER_SOURCE;
  if (!current) {
    fs.writeFileSync(source, OPEN_HANDLER_SOURCE, "utf8");
    fs.rmSync(exe, { force: true });
    build(source, exe);
    if (!fs.existsSync(exe)) throw new Error(`building ${exe} produced no file`);
  }
  const scheme = openScheme(abs);
  const key = `HKCU\\Software\\Classes\\${scheme}`;
  reg(["add", key, "/ve", "/d", "URL:AI Worker Manager message", "/f"]);
  reg(["add", key, "/v", "URL Protocol", "/d", "", "/f"]);
  reg(["add", `${key}\\shell\\open\\command`, "/ve", "/d", `"${exe}" "%1"`, "/f"]);
  return scheme;
}

function regExe(args: string[]) {
  execFileSync("reg.exe", args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 });
}

function buildExe(source: string, exe: string) {
  execFileSync(
    powershellPath(),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(BUILD_SCRIPT, "utf16le").toString("base64")],
    {
      env: { ...process.env, AWM_OPEN_SOURCE: source, AWM_OPEN_EXE: exe },
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 120_000,
    },
  );
}

/**
 * Takes the read marks the open handler left in <dir>/read: each queued
 * message for the human whose file stem has a mark is set `done`, as
 * `awm inbox` would. Marks are removed once applied (also those of messages
 * already read). Returns the ids set done. Never throws.
 */
export function applyToastReads(store: Pick<Store, "queued" | "setStatus">, dir: string): string[] {
  const reads = path.join(dir, READ_DIR);
  let marks: string[];
  try {
    marks = fs.readdirSync(reads);
  } catch {
    return [];
  }
  if (!marks.length) return [];
  try {
    const marked = new Set(marks);
    const ids = store
      .queued("human")
      .filter((m) => marked.has(messageFileStem(m.id)))
      .map((m) => m.id);
    if (ids.length) store.setStatus(ids, "done");
    for (const f of marks) fs.rmSync(path.join(reads, f), { force: true });
    return ids;
  } catch {
    return [];
  }
}

export function createNotifier(
  log: (line: string) => void,
  opts: { platform?: NodeJS.Platform; spawn?: SpawnFn; timeoutMs?: number; dir?: string; register?: RegisterFn } = {},
): Notifier {
  if ((opts.platform ?? process.platform) !== "win32") return () => {};
  const spawn = opts.spawn ?? nodeSpawn;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const fail = (detail: string) => {
    try {
      log(`[${new Date().toLocaleTimeString()}] notify failed - ${detail}`);
    } catch {
      // a failing log must not throw out of a child-process event handler
    }
  };
  const errText = (e: unknown) => String((e as Error)?.message ?? e);

  let running = 0;
  // Held back while all slots are taken: count, the first one (shown as is if
  // it stays alone) and the distinct senders in first-arrival order.
  let pendingCount = 0;
  let pendingFirst: { from: string; body: string; launch?: string } | null = null;
  const pendingSenders: string[] = [];

  /** Shows the pending notifications, if any, in the slot that just freed. */
  const drain = () => {
    try {
      if (pendingCount === 0 || running >= MAX_RUNNING) return;
      const text =
        pendingCount === 1 && pendingFirst
          ? clickable(toastText(pendingFirst.from, pendingFirst.body), pendingFirst.launch, OPEN_ONE)
          : clickable(summaryToastText(pendingCount, pendingSenders), dirUri(), OPEN_DIR);
      pendingCount = 0;
      pendingFirst = null;
      pendingSenders.length = 0;
      start(text);
    } catch (e) {
      fail(errText(e));
    }
  };

  /** file: URI of the dir (the summary toast opens it), if there is one. */
  const dirUri = () => (opts.dir && fs.existsSync(opts.dir) ? pathToFileURL(opts.dir).href : undefined);

  // The open handler's scheme: registered at the first clickable toast. null:
  // registration failed (logged once), so toasts open the file without marking it read.
  let scheme: string | null | undefined;
  const clickScheme = (dir: string) => {
    if (scheme !== undefined) return scheme;
    try {
      scheme = (opts.register ?? registerOpenHandler)(dir);
    } catch (e) {
      scheme = null;
      fail(`registering the click handler failed, clicks will not mark messages read: ${errText(e)}`);
    }
    return scheme;
  };

  /**
   * Full-text file for one message, and the URI a click opens; a write failure
   * is logged and the toast is just not clickable.
   */
  const saveFull = (from: string, body: string, id?: string) => {
    if (!opts.dir || !id) return undefined;
    let fileUri: string;
    try {
      fileUri = writeFullText(opts.dir, id, from, body);
    } catch (e) {
      fail(`writing the full message failed: ${errText(e)}`);
      return undefined;
    }
    const s = clickScheme(opts.dir);
    return s ? `${s}:${messageFileStem(id)}` : fileUri;
  };

  /** Takes a slot and starts one toast process; the slot is released exactly once. */
  const start = (text: ToastText) => {
    running++;
    let released = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      if (released) return;
      released = true;
      if (timer) clearTimeout(timer);
      running--;
      drain();
    };
    try {
      const child = spawn(
        powershellPath(),
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", ENCODED_SCRIPT],
        {
          env: {
            ...process.env,
            [TITLE_ENV]: text.title,
            [BODY_ENV]: text.body,
            [LAUNCH_ENV]: text.launch ?? "",
            [ACTION_ENV]: text.action ?? "",
          },
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
          timeout: timeoutMs,
        },
      );
      let stderr = "";
      let reported = false;
      const report = (detail: string) => {
        if (reported) return;
        reported = true;
        const err = stderr.replace(/\s+/g, " ").trim().slice(0, 300);
        fail(err ? `${detail}: ${err}` : detail);
      };
      // Our own timer: the spawn `timeout` option does not help if the
      // process ignores the kill, and the slot must come back regardless.
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignored: the slot is released either way
        }
        report(`powershell timed out after ${timeoutMs} ms`);
        release();
      }, timeoutMs);
      timer.unref?.();
      child.on("error", (e) => {
        report(errText(e));
        release();
      });
      child.on("close", (code, signal) => {
        if (code !== 0) report(signal ? `powershell killed (${signal})` : `powershell exited with code ${code}`);
        release();
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => {
        if (stderr.length < STDERR_MAX) stderr += d;
      });
    } catch (e) {
      fail(errText(e));
      release();
    }
  };

  return (from, body, id) => {
    try {
      const launch = saveFull(from, body, id);
      if (running >= MAX_RUNNING) {
        if (pendingCount === 0) pendingFirst = { from, body, launch };
        pendingCount++;
        if (!pendingSenders.includes(from)) pendingSenders.push(from);
        return;
      }
      start(clickable(toastText(from, body), launch, OPEN_ONE));
    } catch (e) {
      fail(errText(e));
    }
  };
}
