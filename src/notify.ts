/**
 * Desktop notification for messages to the human (DESIGN.md §11).
 *
 * On Windows a hidden Windows PowerShell 5.1 process shows a toast through
 * WinRT and beeps. The script is a fixed constant; the title and body reach it
 * only through environment variables and are XML-escaped inside the script,
 * so message text is never part of a command line or of code. At most
 * MAX_RUNNING processes run at once; the rest are folded into a summary toast.
 * Other platforms: no-op. A notifier never throws and never blocks the caller.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import path from "node:path";

export type Notifier = (from: string, body: string) => void;
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export const TITLE_ENV = "AWM_NOTIFY_TITLE";
export const BODY_ENV = "AWM_NOTIFY_BODY";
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
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>' + $title + '</text><text>' + $body + '</text></binding></visual></toast>')",
  `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($xml))`,
  "try { [console]::Beep(880, 150) } catch { }",
].join("\n");

const ENCODED_SCRIPT = Buffer.from(TOAST_SCRIPT, "utf16le").toString("base64");

export interface ToastText {
  title: string;
  body: string;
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

export function createNotifier(
  log: (line: string) => void,
  opts: { platform?: NodeJS.Platform; spawn?: SpawnFn; timeoutMs?: number } = {},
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
  let pendingFirst: { from: string; body: string } | null = null;
  const pendingSenders: string[] = [];

  /** Shows the pending notifications, if any, in the slot that just freed. */
  const drain = () => {
    try {
      if (pendingCount === 0 || running >= MAX_RUNNING) return;
      const text =
        pendingCount === 1 && pendingFirst
          ? toastText(pendingFirst.from, pendingFirst.body)
          : summaryToastText(pendingCount, pendingSenders);
      pendingCount = 0;
      pendingFirst = null;
      pendingSenders.length = 0;
      start(text);
    } catch (e) {
      fail(errText(e));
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
          env: { ...process.env, [TITLE_ENV]: text.title, [BODY_ENV]: text.body },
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

  return (from, body) => {
    try {
      if (running >= MAX_RUNNING) {
        if (pendingCount === 0) pendingFirst = { from, body };
        pendingCount++;
        if (!pendingSenders.includes(from)) pendingSenders.push(from);
        return;
      }
      start(toastText(from, body));
    } catch (e) {
      fail(errText(e));
    }
  };
}
