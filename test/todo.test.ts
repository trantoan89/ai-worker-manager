import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import type { Config } from "../src/config.ts";
import { systemPromptAppend } from "../src/prompt.ts";
import { checkTodo, nudgeBody, parseTodo, TODO_DEFAULTS, type TodoConfig } from "../src/todo.ts";
import { Harness } from "./harness.ts";

describe("todo file format", () => {
  test("counts checkbox lines by state and ignores everything else", () => {
    const list = parseTodo(
      [
        "# TODO",
        "Some notes about [ ] brackets.",
        "- [ ] Add retry to the relay @coder",
        "  * [ ] nested item",
        "1. [ ] numbered item",
        "- [~] Benchmarks: waiting for job bench-1",
        "- [!] Release notes: waiting for the human",
        "- [x] Fix the parser",
        "+ [X] Done too",
        "-[ ] no space after the dash: not an item",
        "- [?] unknown state: not an item",
      ].join("\r\n"),
    );
    assert.deepEqual(list.open, ["Add retry to the relay @coder", "nested item", "numbered item"]);
    assert.equal(list.waiting, 2);
    assert.equal(list.done, 2);
    assert.deepEqual(parseTodo(""), { open: [], waiting: 0, done: 0 });
  });

  test("the reminder fills in the file, the open items and the count", () => {
    const t: TodoConfig = { file: "C:\\p\\TODO.md", worker: "alice", prompt: "{file}|{open}|{nudge}/{maxNudges}|{other}", quietSec: 0, maxNudges: 3 };
    assert.equal(nudgeBody(t, ["a", "b"], 2), "C:/p/TODO.md|- [ ] a\n- [ ] b|2/3|{other}");
    const long = nudgeBody({ ...t, prompt: "{open}" }, Array.from({ length: 35 }, (_, i) => `item ${i}`), 1);
    assert.equal(long.split("\n").length, 31);
    assert.match(long, /\.\.\. and 5 more$/);
  });
});

describe("todo config", () => {
  const workers = [{ name: "planner" }, { name: "coder-1", pool: "coder" }];
  const base = path.resolve("cfgdir");

  test("unset is off; defaults fill in; the file is relative to the config", () => {
    assert.equal(checkTodo(undefined, base, workers), null);
    assert.equal(checkTodo(null, base, workers), null);
    assert.deepEqual(checkTodo({ file: "TODO.md", worker: "planner" }, base, workers), {
      file: path.join(base, "TODO.md"),
      worker: "planner",
      prompt: TODO_DEFAULTS.prompt,
      quietSec: TODO_DEFAULTS.quietSec,
      maxNudges: TODO_DEFAULTS.maxNudges,
    });
  });

  test("rejects bad values", () => {
    const bad: [unknown, RegExp][] = [
      [[], /must be an object/],
      [{ worker: "planner" }, /todo\.file/],
      [{ file: "T.md", worker: "nobody" }, /todo\.worker must name one worker/],
      [{ file: "T.md", worker: "coder" }, /"coder" is a pool/],
      [{ file: "T.md", worker: "planner", prompt: " " }, /todo\.prompt/],
      [{ file: "T.md", worker: "planner", quietSec: -1 }, /todo\.quietSec/],
      [{ file: "T.md", worker: "planner", maxNudges: 0 }, /todo\.maxNudges/],
      [{ file: "T.md", worker: "planner", maxNudges: 1.5 }, /todo\.maxNudges/],
      [{ file: "T.md", worker: "planner", owner: "x" }, /todo\.owner: unknown key/],
      [{ file: ".claude/todo/T.md", worker: "planner" }, /is inside .*\.claude: Claude Code refuses worker writes there/],
    ];
    for (const [raw, re] of bad) assert.throws(() => checkTodo(raw, base, workers), re, JSON.stringify(raw));
  });
});

describe("todo reminders (scheduler)", () => {
  let h: Harness;
  afterEach(async () => {
    await h?.dispose();
  });

  /** alice keeps the list. Workers close 50 ms after their last turn. */
  const setup = (over: Partial<TodoConfig> = {}, cfg: Partial<Config> = {}, deps = {}) => {
    h = new Harness({ cacheTtlSec: 0.05, ...cfg }, ["alice", "bob"], deps);
    // The Manager shares this config object, so the list can live in the harness's temp dir.
    const file = path.join(h.dir, "plan", "TODO.md");
    fs.mkdirSync(path.dirname(file));
    h.cfg.todo = { file, worker: "alice", prompt: TODO_DEFAULTS.prompt, quietSec: 0.05, maxNudges: 2, ...over };
    return file;
  };
  const nudges = () => h.store.log({ limit: 1000 }).filter((m) => m.from_name === "system" && m.to_name === "alice");

  test("reminds the keeper once the team has stopped with open items, until they are done", async () => {
    const file = setup();
    fs.writeFileSync(file, "# TODO\n- [ ] first\n- [x] old\n- [~] waits for a job\n");
    // alice finishes the item and records it, as the reminder asks
    h.behaviors.set("alice", (s, text) => s.turn({ during: () => /first/.test(text) && fs.writeFileSync(file, "- [x] first\n- [x] old\n") }));
    h.start();
    await h.until(() => nudges().length === 1 && h.msg(nudges()[0].id).status === "done", "reminder delivered");
    const body = nudges()[0].body;
    assert.match(body, /- \[ \] first/);
    assert.doesNotMatch(body, /old|waits for a job/, "only open items are listed");
    assert.match(body, /reminder 1 of 2/);
    assert.ok(body.includes(file.replaceAll("\\", "/")));
    await h.until(() => h.worker("alice").state === "CLOSED", "alice closed");
    await sleep(150);
    assert.equal(nudges().length, 1, "no open items left");
    assert.equal(h.events("todo-nudge", "alice").length, 1);
  });

  test("not while a worker is open or has mail, nor for waiting items only", async () => {
    const file = setup({ quietSec: 0.1 }, { cacheTtlSec: 0.3 });
    fs.writeFileSync(file, "- [~] waits for a job\n- [!] waits for the human\n");
    h.start();
    h.send("bob", "work");
    await h.until(() => h.worker("bob").state === "IDLE", "bob idle");
    fs.writeFileSync(file, "- [ ] open now\n");
    await sleep(150);
    assert.equal(nudges().length, 0, "bob is still open");
    await h.until(() => nudges().length === 1, "reminder once bob closed", 3_000);
    assert.equal(h.worker("bob").state, "CLOSED");
  });

  test("an unchanged file gets maxNudges reminders, then the human is told once; a change starts over", async () => {
    const file = setup({ maxNudges: 2 });
    fs.writeFileSync(file, "- [ ] stuck\n");
    h.start();
    await h.until(() => h.events("todo-stalled").length === 1, "stalled");
    assert.equal(nudges().length, 2);
    assert.match(nudges()[1].body, /reminder 2 of 2/);
    const told = h.humanInbox().filter((m) => m.from_name === "system" && /did not change after 2 reminder/.test(m.body));
    assert.equal(told.length, 1);
    await sleep(200);
    assert.equal(nudges().length, 2, "no more reminders");
    assert.equal(h.events("todo-stalled").length, 1, "told once");

    fs.writeFileSync(file, "- [ ] stuck\n- [ ] new item from the human\n");
    await h.until(() => nudges().length === 3, "reminder after the file changed");
    assert.match(nudges()[2].body, /reminder 1 of 2/);
  });

  test("the count survives a daemon restart", async () => {
    const file = setup({ maxNudges: 1 });
    fs.writeFileSync(file, "- [ ] stuck\n");
    h.start();
    await h.until(() => h.events("todo-stalled").length === 1, "stalled");
    await h.stop();
    const { Manager } = await import("../src/manager.ts");
    const m = new Manager(h.cfg, h.store, { createSession: () => { throw new Error("no session expected"); }, log: () => {}, tickMs: 10, handleSignals: false, notify: () => {} });
    const run = m.run();
    await sleep(200);
    m.requestStop();
    await run;
    assert.equal(nudges().length, 1, "no reminder after the restart: the file did not change");
  });

  test("no reminder while the daily budget is used up", async () => {
    const file = setup({}, { dailyBudgetUsd: 0.25 });
    h.start();
    const a = h.send("bob", "spend it");
    await h.until(() => h.msg(a).status === "done", "budget used");
    fs.writeFileSync(file, "- [ ] open\n");
    await h.until(() => h.worker("bob").state === "CLOSED", "bob closed");
    await sleep(150);
    assert.equal(nudges().length, 0);
  });

  test("shutdown mode waits for the reminders, then powers off once the list is stuck", async () => {
    const calls: number[] = [];
    const file = setup({ maxNudges: 1 }, {}, { shutdownComputer: async () => void calls.push(Date.now()) });
    fs.writeFileSync(file, "- [ ] stuck\n");
    h.store.setMeta("shutdown_mode", "1");
    h.start();
    h.send("bob", "work");
    await h.until(() => h.events("todo-stalled").length === 1, "stalled");
    assert.equal(nudges().length, 1, "the reminder came before the power-off");
    const stalledAt = h.events("todo-stalled")[0].time;
    await h.until(() => calls.length === 1, "powered off");
    assert.ok(calls[0] >= stalledAt);
  });

  test("the keeper's prompt explains the list and it may write the file; the others report to it", async () => {
    const file = setup();
    const own = systemPromptAppend(h.cfg, h.cfg.workers[0]);
    assert.match(own, /You keep the team's todo list/);
    assert.match(own, /- \[~\] <item>/);
    const other = systemPromptAppend(h.cfg, h.cfg.workers[1]);
    assert.match(other, /is kept by alice\. Tell alice/);
    assert.doesNotMatch(other, /You keep/);

    h.start();
    h.send("alice", "hi");
    h.send("bob", "hi");
    await h.until(() => h.sessions.length === 2, "both open");
    const hookAllows = async (worker: string) => {
      const o = h.session(worker).options;
      const out = (await o.hooks!.PreToolUse![0].hooks[0](
        { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: file } } as never,
        undefined,
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput?: { permissionDecision?: string } };
      return out.hookSpecificOutput?.permissionDecision === "allow";
    };
    assert.equal(await hookAllows("alice"), true);
    assert.equal(await hookAllows("bob"), false);
    assert.ok(h.session("alice").options.additionalDirectories!.includes(path.dirname(file)));
    assert.ok(!h.session("bob").options.additionalDirectories!.includes(path.dirname(file)));
  });
});
