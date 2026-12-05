import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import { expandPools, loadConfig, type WorkerConfig } from "../src/config.ts";
import { sendMessage } from "../src/messages.ts";
import { systemPromptAppend } from "../src/prompt.ts";
import { Harness } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

const idOf = (text: string) => /--- message id=(\S+)/.exec(text)![1];

describe("pool config", () => {
  const coder = (over: Partial<WorkerConfig> = {}): WorkerConfig => ({ name: "coder", role: "writes code", workdir: "wt/{name}", ...over });

  test("count expands into members with their own workdir and notes", () => {
    const ws = expandPools([coder({ count: 2, notes: "notes/{name}.md" }), { name: "planner", role: "plans", workdir: "." }]);
    assert.deepEqual(
      ws.map((w) => [w.name, w.pool, w.workdir, w.notes]),
      [
        ["coder-1", "coder", "wt/coder-1", "notes/coder-1.md"],
        ["coder-2", "coder", "wt/coder-2", "notes/coder-2.md"],
        ["planner", undefined, ".", undefined],
      ],
    );
    assert.ok(!("count" in ws[0]), "count is not passed on");
  });

  test("members must not share a workdir or notes file by accident", () => {
    assert.throws(() => expandPools([coder({ count: 2, workdir: "wt" })]), /put \{name\} in workdir/);
    assert.equal(expandPools([coder({ count: 2, workdir: "wt", sharedWorkdir: true })]).length, 2);
    assert.throws(() => expandPools([coder({ count: 2, notes: "n.md" })]), /notes must contain \{name\}/);
    assert.throws(() => expandPools([coder({ count: 0 })]), /positive integer/);
    assert.equal(expandPools([coder({ count: 1, workdir: "wt" })])[0].name, "coder-1", "count 1 is a pool of one");
  });

  test("loadConfig rejects a pool whose name or member names clash", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-pool-"));
    try {
      const write = (workers: object[]) => {
        const f = path.join(dir, "awm.config.json");
        fs.writeFileSync(f, JSON.stringify({ workers }));
        return f;
      };
      assert.throws(() => loadConfig(write([coder({ count: 2 }), { name: "coder", role: "x", workdir: "." }])), /also a worker name/);
      assert.throws(() => loadConfig(write([coder({ count: 2 }), { name: "coder-2", role: "x", workdir: "." }])), /duplicate worker name: coder-2/);
      assert.throws(() => loadConfig(write([coder({ name: "human", count: 2 })])), /reserved/);
      const ok = loadConfig(write([coder({ count: 2 })]));
      assert.equal(ok.workers[1].workdir, path.join(dir, "wt", "coder-2"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the pool is a valid address, and the prompts describe it", () => {
    h = new Harness({}, ["planner", "coder*2"]);
    const bad = sendMessage(h.store, h.cfg, { from: "planner", to: "nobody", body: "x" });
    assert.ok(!bad.ok && /Valid: planner, coder-1, coder-2, coder, human/.test(bad.error), !bad.ok ? bad.error : "");
    assert.ok(sendMessage(h.store, h.cfg, { from: "planner", to: "coder", body: "x" }).ok);

    const planner = systemPromptAppend(h.cfg, h.cfg.workers.find((w) => w.name === "planner")!);
    assert.match(planner, /- coder: test worker coder \(a pool of 2 workers: coder-1, coder-2\)\. Send new work to "coder"/);
    assert.ok(!/- coder-1:/.test(planner), "members are not listed one by one");
    const c1 = systemPromptAppend(h.cfg, h.cfg.workers.find((w) => w.name === "coder-1")!);
    assert.match(c1, /You are one of the 2 members of the pool "coder" \(the others: coder-2\)/);
  });
});

describe("pool scheduling", () => {
  test("work sent to the pool is spread over free members, and the rest waits for the first to finish", async () => {
    h = new Harness({}, ["coder*2"]);
    for (const m of ["coder-1", "coder-2"]) h.behaviors.set(m, (s) => s.turn({ delayMs: 120 }));
    const ids = [h.send("coder", "task A"), h.send("coder", "task B"), h.send("coder", "task C")];
    h.start();
    await h.until(() => ids.every((id) => h!.msg(id).status === "done"), "all done");
    const [a, b, c] = ids.map((id) => h!.msg(id));
    assert.deepEqual([a.to_name, b.to_name].sort(), ["coder-1", "coder-2"], "A and B went to different members");
    assert.ok(["coder-1", "coder-2"].includes(c.to_name));
    assert.deepEqual([a.pool, b.pool, c.pool], ["coder", "coder", "coder"], "the pool is kept for the record");
    for (const m of ["coder-1", "coder-2"]) {
      const s = h.session(m);
      assert.ok(s.sent.every((t) => /You have 1 new message\./.test(t)), "one task per turn");
    }
    assert.equal(h.store.log({ worker: "coder", limit: 10 }).length, 3, "awm log <pool> finds them");
  });

  test("a reply in a thread goes to the member working on it, even while it is busy; new work goes to the other", async () => {
    h = new Harness({}, ["planner", "coder*2"]);
    for (const m of ["coder-1", "coder-2"]) h.behaviors.set(m, (s) => s.turn({ delayMs: 150 }));
    h.start();
    const task = h.send("coder", "task A", "planner");
    await h.until(() => h!.msg(task).status === "in_flight", "task A started");
    const worker = h.msg(task).to_name;
    const other = worker === "coder-1" ? "coder-2" : "coder-1";
    const followUp = h.send("coder", "also handle the edge case", "planner", task);
    const fresh = h.send("coder", "task B", "planner");
    await h.until(() => h!.msg(followUp).status === "done" && h!.msg(fresh).status === "done", "both done");
    assert.equal(h.msg(followUp).to_name, worker, "follow-up stayed with the member that has the context");
    assert.equal(h.msg(fresh).to_name, other, "new work went to the free member");
    assert.equal(h.session(worker).sent.length, 2);
    assert.ok(h.session(worker).sent[1].includes(followUp));
  });

  test("a member's reply_to question gets its answer back through the pool address", async () => {
    h = new Harness({}, ["reviewer", "coder*2"]);
    // coder-1 asks for a review early in a long turn; the answer arrives while it is still busy,
    // when coder-2 is free. The reviewer answers the pool address: the thread routes it to coder-1.
    const code = (s: import("./harness.ts").FakeSession, text: string) => {
      if (text.includes("from=human")) s.turn({ delayMs: 200, during: () => s.sendMessage("reviewer", "please review", idOf(text)) });
      else s.turn({ during: () => s.sendMessage("human", `${s.worker} got: ${text.includes("LGTM") ? "LGTM" : "?"}`) });
    };
    h.behaviors.set("coder-1", code);
    h.behaviors.set("coder-2", code);
    h.behaviors.set("reviewer", (s, text) => s.turn({ during: () => s.sendMessage("coder", "LGTM", idOf(text)) }));
    h.start();
    h.send("coder", "implement X");
    await h.until(() => h!.humanInbox().length === 1, "the review reached a coder");
    assert.equal(h.humanInbox()[0].body, "coder-1 got: LGTM");
    assert.equal(h.sessionsOf("coder-2").length, 0, "coder-2 was never involved");
  });

  test("M=1: pool mail is not tied to a member that cannot get a slot", async () => {
    h = new Harness({ maxOpen: 1 }, ["coder*2"]);
    const ids = [h.send("coder", "one"), h.send("coder", "two")];
    h.start();
    await h.until(() => ids.every((id) => h!.msg(id).status === "done"), "both done");
    assert.deepEqual(
      ids.map((id) => h!.msg(id).to_name),
      ["coder-1", "coder-1"],
      "the second waited in the pool for coder-1 (warm) instead of waiting for a slot as coder-2",
    );
    assert.equal(h.sessionsOf("coder-2").length, 0);
  });

  test("a member that cannot open gives its pool mail back to another member", async () => {
    h = new Harness({}, ["coder*2"]);
    h.failOpen.add("coder-1");
    h.start();
    const id = h.send("coder", "task");
    await h.until(() => h!.msg(id).status === "done", "done");
    assert.equal(h.msg(id).to_name, "coder-2");
    assert.equal(h.msg(id).attempts, 1);
    assert.ok(h.events("returned-to-pool", "coder-1").length >= 1);
    // A message to coder-1 by name stays with coder-1.
    const direct = h.send("coder-1", "only you");
    await sleep(100);
    assert.equal(h.msg(direct).to_name, "coder-1");
    assert.equal(h.msg(direct).status, "queued");
  });

  test("while the daily budget is used up, pool mail stays in the pool", async () => {
    h = new Harness({ dailyBudgetUsd: 0.25 }, ["coder*2"]);
    const a = h.send("coder", "one");
    h.start();
    await h.until(() => h!.msg(a).status === "done", "first done");
    const b = h.send("coder", "two");
    await sleep(100);
    assert.equal(h.msg(b).to_name, "coder");
    assert.equal(h.msg(b).status, "queued");
  });
});
