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
 * Other platforms: no-op. A notifier never throws and never blocks the caller.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** `id` (the message id) names the full-text file; without it the toast is not clickable. */
export type Notifier = (from: string, body: string, id?: string) => void;
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export const TITLE_ENV = "AWM_NOTIFY_TITLE";
export const BODY_ENV = "AWM_NOTIFY_BODY";
/** file: URI opened by a click on the toast or its button; empty = not clickable. */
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

/**
 * Writes the full message to <dir>/<id>.txt (UTF-8 with BOM, so any editor
 * reads it right) and keeps the newest KEEP_FILES files. Returns its file: URI.
 */
export function writeFullText(dir: string, id: string, from: string, body: string, time = new Date()): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.txt`);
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

export function createNotifier(
  log: (line: string) => void,
  opts: { platform?: NodeJS.Platform; spawn?: SpawnFn; timeoutMs?: number; dir?: string } = {},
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

  /** Full-text file for one message; a write failure is logged and the toast is just not clickable. */
  const saveFull = (from: string, body: string, id?: string) => {
    if (!opts.dir || !id) return undefined;
    try {
      return writeFullText(opts.dir, id, from, body);
    } catch (e) {
      fail(`writing the full message failed: ${errText(e)}`);
      return undefined;
    }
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
