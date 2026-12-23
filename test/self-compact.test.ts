/** Workers that compact their own context: `selfCompact`, the compact_context tool (DESIGN.md §7). */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadConfig, selfCompactFor, type Config } from "../src/config.ts";
import { promptHash, systemPromptAppend } from "../src/prompt.ts";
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
