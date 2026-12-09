/**
 * Detached jobs (`awm job`, DESIGN.md §8): long commands a worker (or the
 * human) runs outside its session, e.g. test suites, builds, pushes.
 *
 * `awm job` records the job and starts a runner (`awm job-run <id>`) in a
 * session and process group of its own, then returns at once. The runner runs
 * the command through the shell with its output in a log file, records the end
 * and mails the owner. Closing the owner's session cannot kill it.
 *
 * The daemon counts running jobs as work (shutdown mode, todo reminders) and
 * reports a job whose runner disappeared without recording the end (sweepJobs).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CLI_PATH, configPath, type Config } from "./config.ts";
import { duration } from "./format.ts";
import { newId, type JobRow, type JobStatus, type Store } from "./store.ts";

export const JOB_NAME_RE = /^[A-Za-z0-9][\w.-]{0,63}$/;

/** A job whose runner pid was never recorded is lost after this long. */
const START_GRACE_MS = 60_000;

/** Whether the job's runner process is still there (it is the process group's leader). */
export type JobAlive = (job: JobRow) => boolean;

/**
 * Starts a job and returns its row (with the runner's pid). Throws for a bad
 * name or command, or when the runner cannot be started.
 */
export function startJob(store: Store, cfg: Config, j: { owner: string; name: string; command: string; cwd: string; log?: string }): JobRow {
  if (!JOB_NAME_RE.test(j.name)) throw new Error(`bad job name "${j.name}": letters, digits, ".", "_" and "-", up to 64`);
  if (!j.command.trim()) throw new Error("empty command");
  const id = newId("j");
  const log = path.resolve(j.cwd, j.log ?? path.join(cfg.dataDir, "jobs", `${id}-${j.name}.log`));
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const row: JobRow = {
    id,
    owner: j.owner,
    name: j.name,
    command: j.command,
    cwd: j.cwd,
    log,
    pid: null,
    started: Date.now(),
    ended: null,
    status: "running",
    exit_code: null,
    detail: null,
  };
  store.insertJob(row);
  // detached: setsid on Linux/macOS (no terminal, its own process group), its own hidden console on Windows.
  const child = spawn(process.execPath, ["--no-warnings", CLI_PATH, "job-run", id], {
    cwd: j.cwd,
    env: { ...process.env, AWM_CONFIG: configPath() },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => {});
  if (!child.pid) {
    store.finishJob(id, { status: "lost", exitCode: null, detail: "the runner could not be started", time: Date.now() });
    throw new Error(`could not start the job runner (${process.execPath})`);
  }
  child.unref();
  store.setJobPid(id, child.pid);
  store.event(j.owner, "job-start", `${id} ${j.name} (pid ${child.pid}): ${j.command}`);
  return { ...row, pid: child.pid };
}

/**
 * The runner (`awm job-run <id>`): runs the command, its output appended to
 * the log, then records the end and mails the owner.
 */
export async function runJob(store: Store, cfg: Config, id: string): Promise<void> {
  const job = store.job(id);
  if (!job || job.status !== "running") return;
  // A terminal hangup or a plain kill of the runner leaves the command running; the runner reports
  // how it ends. `awm jobs stop` kills the whole group.
  process.on("SIGHUP", () => {});
  process.on("SIGTERM", () => {});
  let fd: number;
  try {
    fd = fs.openSync(job.log, "a");
  } catch (e) {
    endJob(store, cfg, id, { status: "done", detail: `cannot open the log: ${(e as Error).message}` });
    return;
  }
  fs.writeSync(fd, `# awm job ${job.name} (${job.id}) started ${new Date(job.started).toISOString()} in ${job.cwd}\n# $ ${job.command}\n`);
  const shell = jobShell();
  const opts = { cwd: job.cwd, env: process.env, stdio: ["ignore", fd, fd] as ["ignore", number, number], windowsHide: true };
  const end = await new Promise<{ code: number | null; detail: string | null }>((resolve) => {
    const child = shell ? spawn(shell, ["-c", job.command], opts) : spawn(job.command, { ...opts, shell: true });
    child.once("error", (e) => resolve({ code: null, detail: `could not run the command: ${e.message}` }));
    child.once("exit", (code, signal) => resolve({ code, detail: code === null ? `killed by ${signal}` : null }));
  });
  const took = duration(Date.now() - job.started);
  fs.writeSync(fd, `\n# awm job ${job.name}: ${end.code === null ? end.detail : `exit ${end.code}`} after ${took}\n`);
  fs.closeSync(fd);
  const r = endJob(store, cfg, id, { status: "done", exitCode: end.code, detail: end.detail });
  if (r) store.event(r.owner, "job-end", `${id} ${r.name}: ${end.code === null ? end.detail : `exit ${end.code}`} after ${took}`);
}

/**
 * Records a running job's end and mails the report to its owner (to the human
 * when the owner is no longer a worker), in one transaction. Returns the ended
 * job, or null when it had ended already (only the first end counts).
 */
export function endJob(
  store: Store,
  cfg: Config,
  id: string,
  end: { status: Exclude<JobStatus, "running">; exitCode?: number | null; detail?: string | null },
): JobRow | null {
  return store.tx(() => {
    const time = Date.now();
    if (!store.finishJob(id, { status: end.status, exitCode: end.exitCode ?? null, detail: end.detail ?? null, time })) return null;
    const job = store.job(id)!;
    const to = cfg.workers.some((w) => w.name === job.owner) ? job.owner : "human";
    store.insertMessage({
      id: newId("m"),
      from_name: "system",
      to_name: to,
      time,
      body: jobReport(job),
      reply_to: null,
      thread_id: newId("t"),
      hops: 1,
      status: "queued",
    });
    return job;
  });
}

/** The message the owner gets when a job ends. */
export function jobReport(job: JobRow): string {
  const took = duration((job.ended ?? Date.now()) - job.started);
  const what = `Job ${job.name} (${job.id})`;
  switch (job.status) {
    case "done":
      return `${what} finished: ${job.exit_code === null ? job.detail : `exit ${job.exit_code}`}, after ${took}. Log: ${job.log}`;
    case "stopped":
      return `${what} was ${job.detail ?? "stopped"} after ${took}. Log: ${job.log}`;
    default:
      return `${what} ended without reporting back: ${job.detail}. Whether its command finished is unknown; check the log: ${job.log}`;
  }
}

/** Kills a running job's whole process group (runner, shell, command), then records it as stopped. */
export function stopJob(store: Store, cfg: Config, job: JobRow, by: string, alive: JobAlive = runnerAlive): JobRow | null {
  if (job.pid !== null && alive(job)) {
    if (process.platform === "win32") {
      const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      spawnSync(taskkill, ["/pid", String(job.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    } else {
      try {
        process.kill(-job.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  return endJob(store, cfg, job.id, { status: "stopped", detail: `stopped by ${by}` });
}

/**
 * Marks running jobs whose runner is gone (a reboot, a kill) as lost and tells
 * their owners. Returns those jobs.
 */
export function sweepJobs(store: Store, cfg: Config, alive: JobAlive = runnerAlive, now = Date.now()): JobRow[] {
  const lost: JobRow[] = [];
  for (const j of store.runningJobs()) {
    const gone = j.pid === null ? now - j.started > START_GRACE_MS : !alive(j);
    if (!gone) continue;
    const detail = j.pid === null ? "its runner never started" : `its runner (pid ${j.pid}) is gone, e.g. after a reboot or a kill`;
    const r = endJob(store, cfg, j.id, { status: "lost", detail });
    if (r) lost.push(r);
  }
  return lost;
}

/**
 * Whether the job's runner still runs. On Linux the pid must also still be a
 * runner of this job (its command line holds the job id), so a pid reused
 * after a reboot does not keep a job "running" forever.
 */
export const runnerAlive: JobAlive = (job) => {
  if (job.pid === null) return false;
  try {
    process.kill(job.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (process.platform !== "linux") return true;
  try {
    return fs.readFileSync(`/proc/${job.pid}/cmdline`, "utf8").includes(job.id);
  } catch {
    return false;
  }
};

/**
 * The shell for a job's command: /bin/sh, or on Windows the Git Bash a
 * worker's Bash tool uses (found on PATH, skipping the WSL launcher in
 * System32). undefined: none found, use cmd.exe.
 */
export function jobShell(platform = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = fs.existsSync): string | undefined {
  if (platform !== "win32") return "/bin/sh";
  const sysroot = (env.SystemRoot ?? "C:\\Windows").toLowerCase();
  const dirs = (env.PATH ?? env.Path ?? "").split(";").filter(Boolean);
  for (const dir of [...dirs, "C:\\Program Files\\Git\\bin"]) {
    if (dir.toLowerCase().startsWith(sysroot) || /\\windowsapps\b/i.test(dir)) continue;
    const bash = path.win32.join(dir, "bash.exe");
    if (exists(bash)) return bash;
  }
  return undefined;
}
