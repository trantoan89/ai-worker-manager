import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import { CLI_PATH } from "../src/config.ts";
import { endJob, jobShell, sweepJobs } from "../src/jobs.ts";
import { newId, Store, type JobRow } from "../src/store.ts";
import { TODO_DEFAULTS } from "../src/todo.ts";
import { Harness } from "./harness.ts";

const jobRow = (over: Partial<JobRow> = {}): JobRow => ({
  id: newId("j"),
  owner: "alice",
  name: "build",
  command: "make all",
  cwd: "/work",
  log: "/work/build.log",
  pid: 4242,
  started: Date.now(),
  ended: null,
  status: "running",
  exit_code: null,
  detail: null,
  ...over,
});

let h: Harness;
afterEach(async () => {
  await h?.dispose();
});

const fromSystem = (to: string) => h.store.log({ limit: 1000 }).filter((m) => m.from_name === "system" && m.to_name === to);

describe("job records and reports", () => {
  test("the first end counts: one report, from system, to the owner", () => {
    h = new Harness({}, ["alice"]);
    const j = jobRow();
    h.store.insertJob(j);
    const ended = endJob(h.store, h.cfg, j.id, { status: "done", exitCode: 3 });
    assert.equal(ended?.status, "done");
    assert.equal(ended?.exit_code, 3);
    assert.equal(endJob(h.store, h.cfg, j.id, { status: "stopped", detail: "stopped by human" }), null, "already ended");
    assert.equal(endJob(h.store, h.cfg, j.id, { status: "lost" }), null);
    const msgs = fromSystem("alice");
    assert.equal(msgs.length, 1);
    assert.match(msgs[0].body, /^Job build \(j\w+\) finished: exit 3, after \d+s\. Log: \/work\/build\.log$/);
    assert.equal(msgs[0].status, "queued");
    assert.equal(h.store.runningJobs().length, 0);
  });

  test("an owner no longer in the config: the report goes to the human", () => {
    h = new Harness({}, ["alice"]);
    const j = jobRow({ owner: "gone" });
    h.store.insertJob(j);
    endJob(h.store, h.cfg, j.id, { status: "done", exitCode: null, detail: "killed by SIGKILL" });
    assert.match(fromSystem("human")[0].body, /finished: killed by SIGKILL/);
  });

  test("sweep: a job whose runner is gone is lost; a runner not yet recorded gets a grace period", () => {
    h = new Harness({}, ["alice"]);
    const now = Date.now();
    const alive = jobRow({ name: "alive" });
    const dead = jobRow({ name: "dead", pid: 777 });
    const starting = jobRow({ name: "starting", pid: null });
    const stuck = jobRow({ name: "stuck", pid: null, started: now - 61_000 });
    for (const j of [alive, dead, starting, stuck]) h.store.insertJob(j);
    const lost = sweepJobs(h.store, h.cfg, (j) => j.id === alive.id, now);
    assert.deepEqual(lost.map((j) => j.name).sort(), ["dead", "stuck"]);
    assert.deepEqual(h.store.runningJobs().map((j) => j.name).sort(), ["alive", "starting"]);
    const bodies = fromSystem("alice").map((m) => m.body);
    assert.ok(bodies.some((b) => /^Job dead .*runner \(pid 777\) is gone.*unknown; check the log/.test(b)));
    assert.ok(bodies.some((b) => /^Job stuck .*never started/.test(b)));
  });
});

describe("jobShell", () => {
  test("/bin/sh off Windows", () => {
    assert.equal(jobShell("linux"), "/bin/sh");
    assert.equal(jobShell("darwin"), "/bin/sh");
  });

  test("Windows: Git Bash on PATH, never the WSL launcher in System32; cmd.exe when there is none", () => {
    const env = { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32;C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps;D:\\Git\\usr\\bin" };
    const all = () => true;
    assert.equal(jobShell("win32", env, all), "D:\\Git\\usr\\bin\\bash.exe");
    assert.equal(jobShell("win32", { ...env, PATH: "C:\\Windows\\System32" }, (f) => f.startsWith("C:\\")), "C:\\Program Files\\Git\\bin\\bash.exe");
    assert.equal(jobShell("win32", env, () => false), undefined);
  });
});

describe("jobs in the scheduler", () => {
  test("a running job keeps shutdown mode from powering off; its report wakes the owner, then it powers off", async () => {
    const calls: number[] = [];
    h = new Harness({ cacheTtlSec: 0.05 }, ["alice", "bob"], {
      shutdownComputer: async () => void calls.push(Date.now()),
      jobAlive: () => true,
      jobSweepMs: 10,
    });
    const job = jobRow();
    h.behaviors.set("alice", (s, text) => s.turn({ during: () => /run the build/.test(text) && h.store.insertJob(job) }));
    h.store.setMeta("shutdown_mode", "1");
    h.start();
    h.send("alice", "run the build");
    await h.until(() => h.worker("alice").state === "CLOSED", "alice closed while the job runs");
    await sleep(150);
    assert.equal(calls.length, 0, "the job still runs");
    endJob(h.store, h.cfg, job.id, { status: "done", exitCode: 0 });
    await h.until(() => calls.length === 1, "shutdown after the job's report was handled");
    const report = fromSystem("alice")[0];
    assert.equal(h.msg(report.id).status, "done", "alice got the report first");
  });

  test("the daemon reports a job whose runner disappeared", async () => {
    const alive = new Set<string>();
    h = new Harness({}, ["alice"], { jobAlive: (j) => alive.has(j.id), jobSweepMs: 10 });
    const job = jobRow();
    alive.add(job.id);
    h.store.insertJob(job);
    h.start();
    await sleep(60);
    assert.equal(h.store.job(job.id)?.status, "running");
    alive.delete(job.id);
    await h.until(() => h.store.job(job.id)?.status === "lost", "job lost");
    await h.until(() => fromSystem("alice").some((m) => h.msg(m.id).status === "done"), "alice told");
    assert.equal(h.events("job-lost", "alice").length, 1);
  });

  test("todo reminders wait while a job runs", async () => {
    h = new Harness({ cacheTtlSec: 0.05 }, ["alice"], { jobAlive: () => true, jobSweepMs: 10 });
    const file = path.join(h.dir, "TODO.md");
    fs.writeFileSync(file, "- [ ] open item\n");
    h.cfg.todo = { file, worker: "alice", prompt: TODO_DEFAULTS.prompt, quietSec: 0.05, maxNudges: 2 };
    const job = jobRow();
    h.store.insertJob(job);
    h.start();
    await sleep(250);
    assert.equal(fromSystem("alice").length, 0, "no reminder while the job runs");
    endJob(h.store, h.cfg, job.id, { status: "done", exitCode: 0 });
    await h.until(() => fromSystem("alice").length === 2, "the report, then a reminder once alice closed");
    assert.match(fromSystem("alice")[1].body, /open item/);
  });
});

describe("awm job (CLI, real processes)", () => {
  let dir: string;
  let store: Store | undefined;
  afterEach(() => {
    store?.db.close();
    store = undefined;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const setup = () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-job-cli-"));
    const cfgFile = path.join(dir, "awm.config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: "data", workers: [{ name: "alice", role: "builds", workdir: "." }] }));
    const run = (args: string[], worker?: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, AWM_CONFIG: cfgFile };
      if (worker) env.AWM_WORKER = worker;
      else delete env.AWM_WORKER;
      return spawnSync(process.execPath, ["--no-warnings", CLI_PATH, ...args], { cwd: dir, encoding: "utf8", env });
    };
    const started = (out: string) => {
      const m = /started job \S+ \((j\w+), pid (\d+)\)/.exec(out);
      assert.ok(m, out);
      return { id: m[1], pid: Number(m[2]) };
    };
    store = new Store(path.join(dir, "data", "awm.db"));
    return { run, started, store };
  };

  const until = async (pred: () => boolean, label: string, ms = 15_000) => {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timeout: ${label}`);
      await sleep(50);
    }
  };

  const gone = (pid: number) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  };

  test("runs the command detached, logs its output, and mails the exit code to the worker", async () => {
    const { run, started, store } = setup();
    const r = run(["job", "hello", `node -e "console.log('hi from the job'); process.exit(3)"`], "alice");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /You get a message with its exit code/);
    const { id } = started(r.stdout);
    await until(() => store.job(id)?.status === "done", "job done");
    const job = store.job(id)!;
    assert.equal(job.owner, "alice");
    assert.equal(job.exit_code, 3);
    assert.equal(path.dirname(job.log), path.join(dir, "data", "jobs"));
    const log = fs.readFileSync(job.log, "utf8");
    assert.match(log, /hi from the job/);
    assert.match(log, /# awm job hello: exit 3 after/);
    const report = store.queued("alice").find((m) => m.from_name === "system");
    assert.match(report?.body ?? "", /^Job hello \(j\w+\) finished: exit 3/);

    const list = run(["jobs"]);
    assert.match(list.stdout, /hello j\w+ alice: exit 3 after/);
  });

  test("jobs stop kills the command and everything it started, and tells the owner", async () => {
    const { run, started, store } = setup();
    const pidFile = path.join(dir, "child.pid");
    const r = run(["job", "--log", "sleep.log", "sleeper", `node -e "require('fs').writeFileSync('child.pid', String(process.pid)); setTimeout(() => {}, 60000)"`]);
    assert.equal(r.status, 0, r.stderr);
    const { id, pid } = started(r.stdout);
    assert.equal(store.job(id)?.log, path.join(dir, "sleep.log"), "--log is relative to the current directory");
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "", "the command started");
    const child = Number(fs.readFileSync(pidFile, "utf8"));
    const status = run(["status"]);
    assert.match(status.stdout, /jobs \(awm jobs\):\n\s+human\s+sleeper\s+\d+s/);
    const stop = run(["jobs", "stop", "sleeper"]);
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(store.job(id)?.status, "stopped");
    await until(() => gone(pid) && gone(child), "runner and command killed", 5_000);
    assert.match(store.queued("human").at(-1)?.body ?? "", /^Job sleeper \(j\w+\) was stopped by human after/);
    assert.equal(run(["jobs", "stop", "sleeper"]).status, 1, "no running job left");
  });

  test("refuses a bad name, a missing command, and an unknown worker", () => {
    const { run } = setup();
    assert.match(run(["job", "bad name!", "true"]).stderr, /bad job name/);
    assert.match(run(["job", "only-a-name"]).stderr, /usage: awm job/);
    assert.match(run(["job", "x", "true"], "mallory").stderr, /unknown worker "mallory"/);
  });
});
