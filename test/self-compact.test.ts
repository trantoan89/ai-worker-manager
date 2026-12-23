/** Workers that compact their own context: `selfCompact`, the compact_context tool (DESIGN.md §7). */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { CLI_PATH, loadConfig, selfCompactFor, type Config } from "../src/config.ts";
import { promptHash, systemPromptAppend } from "../src/prompt.ts";
import { spawnSync } from "node:child_process";
import { COMPACT_TOOL } from "../src/tools.ts";
import { answer, Harness, type FakeSession } from "./harness.ts";

let h: Harness;
afterEach(async () => {
  await h?.dispose();
});

const ON = { enabled: true, minContextTokens: 0 };
const setup = (over: Partial<Config> = {}) => new Harness({ selfCompact: ON, ...over });

/** Calls the worker's compact_context tool as registered in its own awm MCP server. */
function callTool(s: FakeSession, args: { keep?: string; next?: string } = {}): Promise<{ isError?: boolean; content: { text: string }[] }> {
  const server = s.options.mcpServers!.awm as unknown as { instance: { _registeredTools: Record<string, { handler: (a: object, extra: object) => Promise<any> }> } };
  return server.instance._registeredTools.compact_context.handler(args, {});
}

/** A worker that calls the tool during its first turn, then ends that turn with `text`. */
function compactsOnce(args: { keep?: string; next?: string }, text?: string) {
  let done = false;
  h.behaviors.set("alice", (s, prompt) => {
    if (done || prompt.startsWith("/compact")) return answer(s, prompt);
    done = true;
    s.turn({ delayMs: 30, text, during: () => void callTool(s, args) });
  });
}

describe("compact_context", () => {
  test("compacts when the turn ends, then the worker closes", async () => {
    h = setup();
    compactsOnce({ keep: "the API  design\nand m123" });
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.worker("alice").state === "CLOSED" && h.events("compact-done", "alice").length === 1, "compacted and closed");
    assert.equal(h.msg(a).status, "done");
    assert.equal(h.sessionsOf("alice").length, 1);
    assert.equal(h.session("alice").sent[1], "/compact the API design and m123", "one line, with what to keep");
    assert.equal(h.worker("alice").request, null);
    assert.equal(h.worker("alice").context_tokens, 10_000);
    assert.match(h.events("compact-start", "alice")[0].detail!, /at its own request/);
    assert.match(h.events("close", "alice")[0].detail!, /compacted at its own request/);
  });

  test("with `next`, the worker goes on in the same session after the compaction", async () => {
    h = setup();
    compactsOnce({ next: "Do step 2." });
    h.start();
    h.send("alice", "do steps 1 and 2");
    await h.until(() => h.events("turn-done", "alice").length === 2, "second turn");
    const { sent } = h.session("alice");
    assert.equal(h.sessionsOf("alice").length, 1);
    assert.deepEqual([sent.length, sent[1]], [3, "/compact"]);
    assert.match(sent[2], /^You have 1 new message\.\nYour context is about 10K tokens\.\n/);
    assert.match(sent[2], /from=system[^\n]*\n[^\n]*compaction[^\n]*\n\nDo step 2\.$/);
  });

  test("a failed compaction does not hold the note", async () => {
    h = setup();
    compactsOnce({ next: "Do step 2." });
    const once = h.behaviors.get("alice")!;
    h.behaviors.set("alice", (s, p) => (p === "/compact" ? s.turn({ subtype: "error_during_execution" }) : once(s, p)));
    h.start();
    h.send("alice", "do steps 1 and 2");
    await h.until(() => h.sessionsOf("alice").some((s) => s.sent.some((t) => t.includes("Do step 2."))), "note delivered");
    assert.equal(h.events("compact-failed", "alice").length, 1);
    assert.equal(h.worker("alice").request, null);
  });

  test("the final text of the turn that asked is not the human's answer; that of the next turn is", async () => {
    h = setup();
    let turns = 0;
    h.behaviors.set("alice", (s, p) => {
      if (p.startsWith("/compact")) return answer(s, p);
      const first = ++turns === 1;
      s.turn({ delayMs: 30, text: first ? "compacting" : "It is 42.", during: () => void (first && callTool(s, { next: "answer the human" })) });
    });
    h.start();
    const a = h.send("alice", "what is it?");
    await h.until(() => h.humanInbox().length > 0, "answer");
    assert.equal(h.humanInbox().length, 1);
    assert.match(h.humanInbox()[0].body, /It is 42\.$/);
    assert.equal(h.humanInbox()[0].reply_to, a);
  });

  test("refused: a small context, a second request, a goal, another pending request", async () => {
    h = setup({ selfCompact: { enabled: true, minContextTokens: 25_000 } });
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 10_000 }));
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.worker("alice").state === "BUSY" && h.session("alice").sent.length === 1, "busy");
    const s = h.session("alice");
    const refused = async (re: RegExp) => {
      const r = await callTool(s, { next: "x" });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, re);
    };
    await refused(/only about 20K tokens; compacting is refused below 25K/);
    s.apiCall(40_000);
    h.store.updateWorker("alice", { goal: JSON.stringify({ condition: "x", from: "human", msgId: null, setAt: 0 }) });
    await refused(/working toward a goal/);
    h.store.updateWorker("alice", { goal: null, request: "attach" });
    await refused(/pending attach/);
    h.store.updateWorker("alice", { request: null });
    assert.equal(h.store.queued("alice").length, 0, "a refused call leaves no note");
    const ok = await callTool(s, { next: "x" });
    assert.match(ok.content[0].text, /about 40K tokens\) is compacted when this turn ends/);
    await refused(/already requested/);
    assert.equal(h.store.queued("alice").length, 1);
    void s.interrupt();
  });

  test("a later `awm compact` does not reuse what the worker wanted kept", () => {
    h = setup();
    assert.ok(h.store.requestSelfCompact("alice", "old focus"));
    h.store.clearRequest("alice", "compact");
    assert.ok(h.store.requestIfFree("alice", "compact"));
    assert.equal(h.worker("alice").self_compact, null);
  });
});

describe("awm self-compact (run time)", () => {
  test("on: an open idle worker is resumed with the tool at its next delivery; a closed one opens with it", async () => {
    h = new Harness().start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const sid = h.worker("alice").session_id;
    for (const w of ["alice", "bob"]) h.store.updateWorker(w, { self_compact_on: 1 });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.sessionsOf("alice").length, 1, "not reopened without mail");
    const b = h.send("alice", "more");
    const c = h.send("bob", "hi");
    await h.until(() => h.msg(b).status === "done" && h.msg(c).status === "done", "delivered");
    assert.equal(h.sessionsOf("alice").length, 2);
    const s = h.session("alice");
    assert.equal(s.options.resume, sid);
    assert.ok(s.options.allowedTools!.includes(COMPACT_TOOL));
    assert.match(s.sent[0], /replaces them in full[\s\S]*## Compacting your context[\s\S]*Your context is about/);
    assert.equal(h.msg(b).attempts, 1);
    assert.ok(h.session("bob").options.allowedTools!.includes(COMPACT_TOOL));
    const d = h.send("alice", "again");
    await h.until(() => h.msg(d).status === "done", "third");
    assert.equal(h.sessionsOf("alice").length, 2, "reopened once");
  });

  test("reopening waits until the old process has saved its cost total, so no turn is counted twice", async () => {
    h = new Harness({}, ["alice"], { closeSettleMs: 3_000 }).start();
    const saved = (id: string, totalCostUSD: number) => h.appendTranscript(id, { type: "cost-state", sessionId: id, totalCostUSD });
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    saved(s.sessionId!, 0.125); // from an earlier open; its total is now 0.25
    const close = s.close.bind(s);
    s.close = () => {
      close();
      setTimeout(() => saved(s.sessionId!, 0.25), 80);
    };
    h.store.updateWorker("alice", { self_compact_on: 1 });
    const b = h.send("alice", "more");
    await h.until(() => h.msg(b).status === "done", "second");
    assert.equal(h.sessionsOf("alice").length, 2);
    assert.equal(h.events("cost-base").length, 0);
    assert.equal(h.store.costSince(0), 0.5);
  });

  test("a stop while a worker is being reopened leaves it closed, its mail queued", async () => {
    h = new Harness({}, ["alice"], { closeSettleMs: 200 }).start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    h.store.updateWorker("alice", { self_compact_on: 1 });
    const b = h.send("alice", "more");
    await h.until(() => h.worker("alice").state === "CLOSING", "closing");
    await h.stop();
    assert.equal(h.worker("alice").state, "CLOSED");
    assert.equal(h.sessionsOf("alice").length, 1);
    assert.equal(h.msg(b).status, "queued");
  });

  test("off: the tool refuses mid-turn at once, and the next delivery resumes without it", async () => {
    h = setup();
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 80 }));
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.worker("alice").state === "BUSY", "busy");
    h.store.updateWorker("alice", { self_compact_on: 0 });
    await new Promise((r) => setTimeout(r, 30));
    const r = await callTool(h.session("alice"), { next: "x" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /turned off/);
    await h.until(() => h.msg(a).status === "done", "done");
    const b = h.send("alice", "more");
    await h.until(() => h.msg(b).status === "done", "second");
    assert.equal(h.sessionsOf("alice").length, 2);
    assert.ok(!h.session("alice").options.allowedTools!.includes(COMPACT_TOOL));
    assert.doesNotMatch(h.session("alice").sent[0], /compact_context|Your context is about/);
  });

  test("a compaction asked for before it is turned off still runs, and its note arrives", async () => {
    h = setup();
    compactsOnce({ next: "Do step 2." });
    h.start();
    h.send("alice", "go");
    await h.until(() => h.worker("alice").request === "compact", "asked");
    h.store.updateWorker("alice", { self_compact_on: 0 });
    await h.until(() => h.events("turn-done", "alice").length === 2, "second turn");
    assert.equal(h.events("compact-done", "alice").length, 1);
    assert.ok(h.session("alice").sent.at(-1)!.endsWith("Do step 2."));
  });

  test("background tasks: not reopened while they run", async () => {
    h = new Harness().start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    h.session("alice").setBackground([{ task_id: "t", description: "server" }]);
    h.store.updateWorker("alice", { self_compact_on: 1 });
    const b = h.send("alice", "more");
    await h.until(() => h.msg(b).status === "done", "second");
    assert.equal(h.sessionsOf("alice").length, 1);
    assert.doesNotMatch(h.session("alice").sent[1], /Your context is about/, "it has no tool yet");
    h.session("alice").setBackground([]);
    const c = h.send("alice", "again");
    await h.until(() => h.msg(c).status === "done", "third");
    assert.equal(h.sessionsOf("alice").length, 2);
  });

  test("the command: all workers or some, over the config, and back to it; not for workers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-selfcompact-"));
    try {
      const f = path.join(dir, "awm.config.json");
      const w = (name: string, over = {}) => ({ name, role: "x", workdir: ".", ...over });
      fs.writeFileSync(f, JSON.stringify({ dataDir: "data", workers: [w("a", { selfCompact: true }), w("b"), w("p", { count: 2, sharedWorkdir: true })] }));
      const run = (args: string[], env = {}) =>
        spawnSync(process.execPath, ["--no-warnings", CLI_PATH, "self-compact", ...args], { encoding: "utf8", env: { ...process.env, AWM_WORKER: undefined, NO_COLOR: "1", AWM_CONFIG: f, ...env } });
      const table = (out: string) => out.split("\n").slice(1, 5).map((l) => l.split(/\s{2,}/).join("|"));
      assert.deepEqual(table(run([]).stdout), ["a|on|config", "b|off|config", "p-1|off|config", "p-2|off|config"]);
      assert.deepEqual(table(run(["on", "p"]).stdout), ["a|on|config", "b|off|config", "p-1|on|awm self-compact", "p-2|on|awm self-compact"]);
      const off = run(["off"]);
      assert.deepEqual(table(off.stdout), ["a", "b", "p-1", "p-2"].map((n) => `${n}|off|awm self-compact`));
      assert.match(off.stdout, /No daemon is running/);
      assert.equal(table(run(["config", "a"]).stdout)[0], "a|on|config");
      assert.match(run(["on", "zed"]).stderr, /unknown worker "zed"/);
      assert.match(run(["yes"]).stderr, /usage: awm self-compact/);
      const denied = run(["on"], { AWM_WORKER: "b" });
      assert.equal(denied.status, 1);
      assert.match(denied.stderr, /the human's switch/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("selfCompact config", () => {
  test("off: no tool, no prompt text, no context size in deliveries", async () => {
    h = new Harness().start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    assert.ok(!s.options.allowedTools!.includes(COMPACT_TOOL));
    assert.doesNotMatch(s.sent[0], /Your context is/);
    assert.doesNotMatch(systemPromptAppend(h.cfg, h.cfg.workers[0]), /compact_context/);
    await assert.rejects(async () => callTool(s));
  });

  test("on for one worker only; a running session keeps its conversation (only the shared hash changes)", async () => {
    h = new Harness();
    const [alice, bob] = h.cfg.workers;
    const before = promptHash(h.cfg, alice).split(":");
    alice.selfCompact = { enabled: true };
    const after = promptHash(h.cfg, alice).split(":");
    assert.equal(after[0], before[0]);
    assert.notEqual(after[1], before[1]);
    assert.match(systemPromptAppend(h.cfg, alice), /## Compacting your context/);
    assert.doesNotMatch(systemPromptAppend(h.cfg, bob), /## Compacting your context/);
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.ok(h.session("alice").options.allowedTools!.includes(COMPACT_TOOL));
    assert.match(h.session("alice").sent[0], /Your context is about 20K tokens\./);
  });

  test("loadConfig: true/false or an object, per worker over the top level", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-selfcompact-"));
    try {
      const load = (selfCompact: unknown, own?: unknown) => {
        const f = path.join(dir, "awm.config.json");
        fs.writeFileSync(f, JSON.stringify({ selfCompact, workers: [{ name: "a", role: "x", workdir: ".", selfCompact: own }] }));
        const c = loadConfig(f);
        return selfCompactFor(c, c.workers[0]);
      };
      assert.deepEqual(load(undefined), { enabled: false, minContextTokens: 60_000 });
      assert.deepEqual(load(true), { enabled: true, minContextTokens: 60_000 });
      assert.deepEqual(load({ enabled: true, minContextTokens: 90_000 }, false), { enabled: false, minContextTokens: 90_000 });
      assert.deepEqual(load(true, { minContextTokens: 1 }), { enabled: true, minContextTokens: 1 });
      assert.deepEqual(load(null, null), { enabled: false, minContextTokens: 60_000 });
      assert.throws(() => load("yes"), /selfCompact must be true, false or an object/);
      assert.throws(() => load({ min: 1 }), /selfCompact: unknown key "min"/);
      assert.throws(() => load(true, { enabled: 1 }), /a: selfCompact\.enabled must be true or false/);
      assert.throws(() => load({ minContextTokens: -1 }), /minContextTokens must be a number >= 0/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
