import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, test } from "node:test";
import { loadConfig, workerEnv } from "../src/config.ts";
import { promptHash } from "../src/prompt.ts";
import { Harness } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

describe("per-worker env", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-env-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const load = (env: unknown, workers: object[]) => {
    const f = path.join(dir, "awm.config.json");
    fs.writeFileSync(f, JSON.stringify({ inheritAuthFromUserSettings: false, ...(env === undefined ? {} : { env }), workers }));
    return loadConfig(f);
  };
  const team = { CLAUDE_CODE_SUBAGENT_MODEL: "sonnet", CLAUDE_CODE_SUBAGENT_EFFORT: "high" };

  test("a worker's env goes over the team env; null leaves a key out; others get the team env", () => {
    const cfg = load(team, [
      { name: "reviewer", role: "reviews", workdir: ".", env: { CLAUDE_CODE_SUBAGENT_MODEL: "opus", EXTRA: "1" } },
      { name: "qa", role: "tests", workdir: ".", env: { CLAUDE_CODE_SUBAGENT_MODEL: null } },
      { name: "coder", role: "codes", workdir: "{name}", count: 2, env: { CLAUDE_CODE_SUBAGENT_EFFORT: "max" } },
      { name: "planner", role: "plans", workdir: "." },
    ]);
    const env = (name: string) => workerEnv(cfg, cfg.workers.find((w) => w.name === name)!);

    const reviewer = env("reviewer");
    assert.equal(reviewer.CLAUDE_CODE_SUBAGENT_MODEL, "opus", "the worker's value wins");
    assert.equal(reviewer.CLAUDE_CODE_SUBAGENT_EFFORT, "high", "team keys it does not set stay");
    assert.equal(reviewer.EXTRA, "1");
    assert.equal(reviewer.AWM_WORKER, "reviewer");
    assert.equal(reviewer.AWM_CONFIG, cfg.configPath);

    const qa = env("qa");
    assert.ok(!("CLAUDE_CODE_SUBAGENT_MODEL" in qa), "null removes the key, so Claude Code's default applies");
    assert.equal(qa.CLAUDE_CODE_SUBAGENT_EFFORT, "high");

    for (const m of ["coder-1", "coder-2"]) {
      assert.equal(env(m).CLAUDE_CODE_SUBAGENT_EFFORT, "max", `pool member ${m} gets the pool's env`);
      assert.equal(env(m).AWM_WORKER, m);
    }
    assert.deepEqual(
      [env("planner").CLAUDE_CODE_SUBAGENT_MODEL, env("planner").CLAUDE_CODE_SUBAGENT_EFFORT],
      ["sonnet", "high"],
    );
    assert.ok(!("EXTRA" in env("planner")), "one worker's env does not leak to another");
  });

  test("null can also drop a variable inherited from the daemon's environment", () => {
    process.env.AWM_TEST_INHERITED_VAR_X = "parent";
    process.env.TEST_INHERITED_VAR_X = "parent";
    try {
      const cfg = load(undefined, [
        { name: "a", role: "r", workdir: ".", env: { TEST_INHERITED_VAR_X: null } },
        { name: "b", role: "r", workdir: "." },
      ]);
      assert.ok(!("TEST_INHERITED_VAR_X" in workerEnv(cfg, cfg.workers[0])));
      assert.equal(workerEnv(cfg, cfg.workers[1]).TEST_INHERITED_VAR_X, "parent");
      assert.ok(!("AWM_TEST_INHERITED_VAR_X" in workerEnv(cfg, cfg.workers[1])), "AWM_* from the parent are never passed on");
    } finally {
      delete process.env.AWM_TEST_INHERITED_VAR_X;
      delete process.env.TEST_INHERITED_VAR_X;
    }
  });

  test("rejects non-string values, a non-object env, and AWM_WORKER/AWM_CONFIG in any env", () => {
    const w = (env: unknown) => [{ name: "reviewer", role: "reviews", workdir: ".", env }];
    assert.throws(() => load(undefined, w({ X: 1 })), /^Error: reviewer: env\.X must be a string or null, got 1$/);
    assert.throws(() => load(undefined, w({ X: true })), /reviewer: env\.X must be a string or null/);
    assert.throws(() => load(undefined, w(["X=1"])), /reviewer: env must be an object/);
    assert.throws(() => load(undefined, w("X=1")), /reviewer: env must be an object/);
    assert.throws(() => load(undefined, w({ AWM_WORKER: "planner" })), /reviewer: env\.AWM_WORKER: awm sets AWM_WORKER itself/);
    assert.throws(() => load(undefined, w({ AWM_CONFIG: null })), /reviewer: env\.AWM_CONFIG: awm sets AWM_CONFIG itself/);
    assert.throws(
      () => load(undefined, [{ name: "coder", role: "codes", workdir: "{name}", count: 2, env: { X: 2 } }]),
      /coder-1: env\.X must be a string or null/,
    );

    assert.throws(() => load({ X: null }, w({})), /^Error: env\.X must be a string, got null$/);
    assert.throws(() => load({ X: 3 }, w({})), /^Error: env\.X must be a string, got 3$/);
    assert.throws(() => load(["X"], w({})), /^Error: env must be an object/);
    assert.throws(() => load({ AWM_WORKER: "x" }, w({})), /^Error: env\.AWM_WORKER: awm sets AWM_WORKER itself/);

    const ok = load(team, w(null));
    assert.equal(ok.workers[0].env, undefined, "env: null is the same as no env");
  });

  test("env is not part of the instructions: changing it keeps the prompt hash", () => {
    const a = load(team, [{ name: "reviewer", role: "reviews", workdir: "." }]);
    const b = load(team, [{ name: "reviewer", role: "reviews", workdir: ".", env: { CLAUDE_CODE_SUBAGENT_MODEL: "opus" } }]);
    assert.equal(promptHash(b, b.workers[0]), promptHash(a, a.workers[0]));
  });

  test("the session gets the merged env; a changed env applies at the next open, resuming the session", async () => {
    h = new Harness({ env: team, cacheTtlSec: 0.1 });
    const alice = h.cfg.workers.find((w) => w.name === "alice")!;
    alice.env = { CLAUDE_CODE_SUBAGENT_MODEL: "opus" };
    h.start();
    const a = h.send("alice", "review this");
    const b = h.send("bob", "hello");
    await h.until(() => h!.msg(a).status === "done" && h!.msg(b).status === "done", "both delivered");
    const first = h.session("alice");
    assert.equal(first.options.env?.CLAUDE_CODE_SUBAGENT_MODEL, "opus");
    assert.equal(first.options.env?.CLAUDE_CODE_SUBAGENT_EFFORT, "high");
    assert.equal(first.options.env?.AWM_WORKER, "alice");
    assert.equal(h.session("bob").options.env?.CLAUDE_CODE_SUBAGENT_MODEL, "sonnet");

    await h.until(() => h!.worker("alice").state === "CLOSED", "alice closed after the TTL");
    alice.env = { CLAUDE_CODE_SUBAGENT_MODEL: null };
    const c = h.send("alice", "again");
    await h.until(() => h!.msg(c).status === "done", "delivered after reopening");
    const second = h.session("alice");
    assert.notEqual(second, first);
    assert.ok(!("CLAUDE_CODE_SUBAGENT_MODEL" in (second.options.env ?? {})));
    assert.equal(second.options.resume, first.sessionId, "resumed: env is not an instructions change");
  });
});
