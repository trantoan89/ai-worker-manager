/**
 * Desktop notification for messages to the human (DESIGN.md §11).
 *
 * On Windows a hidden Windows PowerShell 5.1 process shows a toast through
 * WinRT and beeps. The script is a fixed constant; the title and body reach it
 * only through environment variables and are XML-escaped inside the script,
 * so message text is never part of a command line or of code. Other
 * platforms: no-op. A notifier never throws and never blocks the caller.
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

/**
 * Title and body shown in the toast. Control characters (not allowed in XML,
 * NUL not allowed in env vars) become spaces; the body is cut to
 * BODY_MAX_CHARS code points with an ellipsis.
 */
export function toastText(from: string, body: string): { title: string; body: string } {
  const clean = (s: string) => s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, " ");
  const chars = Array.from(clean(body).trim());
  const cut = chars.length > BODY_MAX_CHARS ? chars.slice(0, BODY_MAX_CHARS - 1).join("").trimEnd() + "…" : chars.join("");
  return { title: clean(`AI Worker Manager - from ${from}`), body: cut };
}

function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir;
  return root ? path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

export function createNotifier(
  log: (line: string) => void,
  opts: { platform?: NodeJS.Platform; spawn?: SpawnFn } = {},
): Notifier {
  if ((opts.platform ?? process.platform) !== "win32") return () => {};
  const spawn = opts.spawn ?? nodeSpawn;
  const fail = (detail: string) => log(`[${new Date().toLocaleTimeString()}] notify failed - ${detail}`);

  return (from, body) => {
    try {
      const text = toastText(from, body);
      const child = spawn(
        powershellPath(),
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", ENCODED_SCRIPT],
        {
          env: { ...process.env, [TITLE_ENV]: text.title, [BODY_ENV]: text.body },
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
          timeout: TIMEOUT_MS,
        },
      );
      let stderr = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => {
        if (stderr.length < STDERR_MAX) stderr += d;
      });
      let reported = false;
      const report = (detail: string) => {
        if (reported) return;
        reported = true;
        const err = stderr.replace(/\s+/g, " ").trim().slice(0, 300);
        fail(err ? `${detail}: ${err}` : detail);
      };
      child.on("error", (e) => report(String(e?.message ?? e)));
      child.on("close", (code, signal) => {
        if (code === 0) return;
        report(signal ? `powershell killed (${signal})` : `powershell exited with code ${code}`);
      });
    } catch (e) {
      fail(String((e as Error)?.message ?? e));
    }
  };
}
