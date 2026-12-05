import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { RotatingLog, supervise, type DaemonChild } from "../src/supervise.ts";

let dir: string;
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const tmp = () => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-sup-")));

class FakeChild extends EventEmitter implements DaemonChild {
  static next = 100;
  readonly pid = FakeChild.next++;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** Writes output, then exits after a short delay (so output is read first). */
  finish(code: number | null, out = "", signal: NodeJS.Signals | null = null) {
    if (out) this.stdout.write(out);
    setTimeout(() => this.emit("exit", code, signal), 5);
  }
}

/** A daemon factory whose n-th child runs script[n]. */
function daemons(script: ((c: FakeChild) => void)[]) {
  const children: FakeChild[] = [];
  const spawnDaemon = () => {
    const c = new FakeChild();
    children.push(c);
    const run = script[children.length - 1] ?? ((x: FakeChild) => x.finish(0));
    setTimeout(() => run(c), 1);
    return c;
  };
  return { children, spawnDaemon };
}

const fast = { baseDelayMs: 20, maxDelayMs: 50, pollMs: 5, staleWaitMs: 100 };

describe("supervise", () => {
  test("restarts after crashes with a growing delay, logs output without ANSI codes, exits on a clean stop", async () => {
    const logFile = path.join(tmp(), "logs", "awm.log");
    const d = daemons([
      (c) => c.finish(1, "\x1b[1mhello\x1b[0m one\n"),
      (c) => c.finish(null, "two\n", "SIGKILL"),
      (c) => c.finish(0, "three\n"),
    ]);
    const t0 = Date.now();
    const code = await supervise({ ...fast, spawnDaemon: d.spawnDaemon, daemonAlive: () => false, logFile });
    assert.equal(code, 0);
    assert.equal(d.children.length, 3);
    assert.ok(Date.now() - t0 >= 20 + 40, "waited 20 ms, then 40 ms");
    const log = fs.readFileSync(logFile, "utf8");
    assert.match(log, /hello one\n/);
    assert.ok(!log.includes("\x1b"), "ANSI codes stripped");
    assert.match(log, /daemon exited with code 1; restart 1 in 0 s/);
    assert.match(log, /daemon killed by SIGKILL; restart 2/);
    assert.match(log, /daemon stopped cleanly; supervisor exits/);
  });

  test("does not start when another daemon is already running", async () => {
    const d = daemons([]);
    const code = await supervise({ ...fast, spawnDaemon: d.spawnDaemon, daemonAlive: () => true, logFile: path.join(tmp(), "awm.log") });
    assert.equal(code, 0);
    assert.equal(d.children.length, 0);
  });

  test("after a crash, waits for the dead daemon's heartbeat to go stale before restarting", async () => {
    let staleAt = Infinity;
    const d = daemons([
      (c) => {
        staleAt = Date.now() + 60; // heartbeat stays fresh for 60 ms after the crash
        c.finish(1);
      },
      (c) => c.finish(0),
    ]);
    let firstStarted = false;
    const alive = () => firstStarted && Date.now() < staleAt;
    const spawnDaemon = () => {
      firstStarted = true;
      return d.spawnDaemon();
    };
    let secondAt = 0;
    const code = await supervise({
      ...fast,
      baseDelayMs: 1,
      spawnDaemon: () => {
        if (d.children.length === 1) secondAt = Date.now();
        return spawnDaemon();
      },
      daemonAlive: alive,
      logFile: path.join(tmp(), "awm.log"),
    });
    assert.equal(code, 0);
    assert.ok(secondAt >= staleAt, "restarted only after the heartbeat went stale");
  });

  test("exits when a heartbeat stays fresh after a crash (someone else's daemon)", async () => {
    let started = false;
    const d = daemons([(c) => c.finish(1)]);
    const code = await supervise({
      ...fast,
      spawnDaemon: () => {
        started = true;
        return d.spawnDaemon();
      },
      daemonAlive: () => started,
      logFile: path.join(tmp(), "awm.log"),
    });
    assert.equal(code, 0);
    assert.equal(d.children.length, 1);
  });

  test("a stop request (Ctrl+C) prevents the restart", async () => {
    const stop = new AbortController();
    const d = daemons([(c) => c.finish(1)]);
    const logFile = path.join(tmp(), "awm.log");
    const run = supervise({ ...fast, baseDelayMs: 10_000, spawnDaemon: d.spawnDaemon, daemonAlive: () => false, logFile, stopSignal: stop.signal });
    await sleep(30);
    stop.abort();
    assert.equal(await run, 1);
    assert.equal(d.children.length, 1);
    assert.match(fs.readFileSync(logFile, "utf8"), /asked to stop, not restarting/);
  });

  test("a spawn error counts as a crash", async () => {
    const d = daemons([(c) => c.emit("error", new Error("ENOENT node")), (c) => c.finish(0)]);
    const logFile = path.join(tmp(), "awm.log");
    assert.equal(await supervise({ ...fast, spawnDaemon: d.spawnDaemon, daemonAlive: () => false, logFile }), 0);
    assert.match(fs.readFileSync(logFile, "utf8"), /failed to start: ENOENT node; restart 1/);
  });
});

describe("RotatingLog", () => {
  test("rotates by size and keeps the newest files", () => {
    const file = path.join(tmp(), "awm.log");
    const log = new RotatingLog(file, 10, 2);
    for (const s of ["aaaaaa\n", "bbbbbb\n", "cccccc\n", "dddddd\n"]) log.write(s);
    assert.equal(fs.readFileSync(file, "utf8"), "dddddd\n");
    assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "cccccc\n");
    assert.equal(fs.readFileSync(`${file}.2`, "utf8"), "bbbbbb\n");
    assert.ok(!fs.existsSync(`${file}.3`), "only `keep` old files");
  });

  test("continues an existing file and counts its size", () => {
    const file = path.join(tmp(), "awm.log");
    fs.writeFileSync(file, "12345678\n");
    new RotatingLog(file, 10, 2).write("x\n");
    assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "12345678\n");
    assert.equal(fs.readFileSync(file, "utf8"), "x\n");
  });
});
