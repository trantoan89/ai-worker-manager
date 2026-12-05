/**
 * `awm supervise`: keeps the daemon running unattended (DESIGN.md §15.4).
 *
 * Runs `awm start` as a child process, appends its output to a log file that
 * is rotated by size, and restarts it after a crash with a growing delay. A
 * clean exit (exit code 0, e.g. after `awm stop`) ends supervision. Started at
 * logon by scripts/autostart.ps1.
 */
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

/** The part of a ChildProcess the supervisor uses (tests pass a fake). */
export interface DaemonChild {
  readonly pid?: number;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
}

export interface SuperviseOptions {
  spawnDaemon: () => DaemonChild;
  /** True while some daemon's heartbeat is fresh (cli.ts daemonAlive). */
  daemonAlive: () => boolean;
  logFile: string;
  /** Also print the log lines here (the console, when run by hand). */
  echo?: (text: string) => void;
  maxLogBytes?: number;
  keepLogs?: number;
  /** Delay before the first restart; doubles per crash in a row, capped at maxDelayMs. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** A run at least this long resets the crash count. */
  healthyMs?: number;
  /** Poll interval while waiting for a dead daemon's heartbeat to go stale. */
  pollMs?: number;
  /** If a heartbeat is still fresh this long after a crash, another daemon is running: exit. */
  staleWaitMs?: number;
  /** Resolves when the supervisor itself should stop (Ctrl+C): no more restarts. */
  stopSignal?: AbortSignal;
}

const ANSI = /\x1b\[[0-9;]*m/g;

/** Appends to a file; when it would grow past maxBytes, shifts file -> file.1 -> ... -> file.<keep>. */
export class RotatingLog {
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private size: number;

  constructor(file: string, maxBytes = 10 * 1024 * 1024, keep = 5) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.keep = keep;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  }

  write(text: string) {
    const bytes = Buffer.byteLength(text);
    if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate();
    fs.appendFileSync(this.file, text);
    this.size += bytes;
  }

  private rotate() {
    fs.rmSync(`${this.file}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      if (fs.existsSync(`${this.file}.${i}`)) fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    }
    fs.renameSync(this.file, `${this.file}.1`);
    this.size = 0;
  }
}

/** Runs until the daemon exits cleanly or stopSignal fires. Returns the process exit code. */
export async function supervise(o: SuperviseOptions): Promise<number> {
  const log = new RotatingLog(o.logFile, o.maxLogBytes, o.keepLogs);
  const baseDelay = o.baseDelayMs ?? 10_000;
  const maxDelay = o.maxDelayMs ?? 5 * 60_000;
  const healthy = o.healthyMs ?? 10 * 60_000;
  const poll = o.pollMs ?? 1_000;
  const staleWait = o.staleWaitMs ?? 15_000;
  const stopped = () => o.stopSignal?.aborted ?? false;
  const out = (text: string) => {
    const clean = text.replace(ANSI, "");
    log.write(clean);
    o.echo?.(clean);
  };
  const note = (msg: string) => out(`[${new Date().toLocaleString()}] supervisor: ${msg}\n`);

  if (o.daemonAlive()) {
    note("another daemon is already running; not starting a second one");
    return 0;
  }

  let crashes = 0;
  for (;;) {
    const started = Date.now();
    const child = o.spawnDaemon();
    note(`daemon started (pid ${child.pid ?? "?"})`);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => out(d));
    child.stderr?.on("data", (d: string) => out(d));
    const { code, signal, error } = await new Promise<{ code: number | null; signal: string | null; error?: Error }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", (error) => resolve({ code: null, signal: null, error }));
    });

    if (code === 0) {
      note("daemon stopped cleanly; supervisor exits");
      return 0;
    }
    const why = error ? `failed to start: ${error.message}` : signal ? `killed by ${signal}` : `exited with code ${code}`;
    if (stopped()) {
      note(`daemon ${why}; supervisor was asked to stop, not restarting`);
      return 1;
    }
    crashes = Date.now() - started >= healthy ? 1 : crashes + 1;
    const delay = Math.min(baseDelay * 2 ** (crashes - 1), maxDelay);
    note(`daemon ${why}; restart ${crashes} in ${Math.round(delay / 1000)} s`);
    await sleep(delay, undefined, { signal: o.stopSignal }).catch(() => {});
    // A killed daemon leaves a fresh heartbeat behind for a few seconds; `awm start` refuses until it is stale.
    const waitUntil = Date.now() + staleWait;
    while (o.daemonAlive() && !stopped() && Date.now() < waitUntil) await sleep(poll, undefined, { signal: o.stopSignal }).catch(() => {});
    if (o.daemonAlive() && !stopped()) {
      note("another daemon is running (its heartbeat stays fresh); supervisor exits");
      return 0;
    }
    if (stopped()) {
      note("supervisor was asked to stop, not restarting");
      return 1;
    }
  }
}
