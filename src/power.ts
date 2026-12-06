/**
 * Shutdown mode's OS side (DESIGN.md §15.5): the optional shutdown script and
 * the command that turns the computer off.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

/** Seconds between the shutdown command and the power-off, long enough to read the toast and cancel. */
export const SHUTDOWN_DELAY_SEC = 60;

const system32 = (exe: string) => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);

/** The OS command that powers off after SHUTDOWN_DELAY_SEC, and the one that cancels it. */
export function shutdownCommand(platform = process.platform): { file: string; args: string[]; cancel: string } {
  if (platform === "win32") {
    return {
      file: system32("shutdown.exe"),
      args: ["/s", "/t", String(SHUTDOWN_DELAY_SEC), "/c", "AI Worker Manager: all workers are done"],
      cancel: "shutdown /a",
    };
  }
  return { file: "shutdown", args: ["-h", `+${Math.ceil(SHUTDOWN_DELAY_SEC / 60)}`], cancel: "shutdown -c" };
}

/** Starts the countdown to power-off. Rejects when the command fails. */
export function shutdownComputer(): Promise<void> {
  const { file, args } = shutdownCommand();
  return new Promise((resolve, reject) =>
    execFile(file, args, { windowsHide: true, timeout: 30_000 }, (err, _out, stderr) =>
      err ? reject(new Error(`${err.message} ${stderr}`.trim())) : resolve(),
    ),
  );
}

export interface ScriptResult {
  ok: boolean;
  /** "exit 0", "exit 3: <last output lines>", "timed out after 30 s", or the spawn error. */
  detail: string;
}

export interface ScriptOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}

/** Kills a process and everything it started (the shell's children too). */
function killTree(child: ChildProcess) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      spawn(system32("taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }).on("error", () =>
        child.kill(),
      );
    } else {
      process.kill(-child.pid, "SIGKILL"); // the script runs in its own process group
    }
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * Runs a command line through the shell (cmd.exe on Windows, /bin/sh
 * elsewhere). Never rejects. After `timeoutMs` the process tree is killed and
 * the result is a failure; the promise settles at most 2 s after that even if
 * the process does not go away.
 */
export function runScript(command: string, opts: ScriptOptions): Promise<ScriptResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (r: ScriptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ChildProcess;
    try {
      child = spawn(command, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        shell: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (e) {
      return finish({ ok: false, detail: String((e as Error)?.message ?? e) });
    }
    let out = "";
    const keep = (b: Buffer) => void (out = (out + b.toString("utf8")).slice(-4000));
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const tail = () => out.trim().split(/\r?\n/).slice(-5).join(" | ");
    const withTail = (s: string) => (tail() ? `${s}: ${tail()}` : s);
    const timeout = `timed out after ${opts.timeoutMs / 1000} s, killed`;
    let timedOut = false;
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      setTimeout(() => finish({ ok: false, detail: withTail(timeout) }), 2_000).unref();
    }, opts.timeoutMs);
    child.once("error", (e) => finish({ ok: false, detail: e.message }));
    child.once("close", (code, signal) => {
      if (timedOut) return finish({ ok: false, detail: withTail(timeout) });
      finish({ ok: code === 0, detail: withTail(`exit ${code ?? signal}`) });
    });
  });
}
