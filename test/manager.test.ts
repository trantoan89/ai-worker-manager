import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import { answer, Harness, type ApiError, type Behavior, type FakeSession } from "./harness.ts";
import { accountWideError, type ManagerDeps } from "../src/manager.ts";
import type { ScriptOptions } from "../src/power.ts";
import type { Config } from "../src/config.ts";
import { promptHash } from "../src/prompt.ts";
import { stateLabel } from "../src/format.ts";
import { notifyDir, READ_DIR } from "../src/notify.ts";
import fs from "node:fs";
import path from "node:path";

let h: Harness;
afterEach(async () => {
  await h?.dispose();
});

describe("delivery", () => {
  test("delivers a message to a new worker and marks it done", async () => {
    h = new Harness().start();
    const id = h.send("alice", "hello");
    await h.until(() => h.msg(id).status === "done", "message done");
    const s = h.session("alice");
    assert.equal(s.sent.length, 1);
    assert.match(s.sent[0], new RegExp(`--- message id=${id} from=human`));
    assert.equal(s.options.resume, undefined);
    assert.equal(h.worker("alice").state, "IDLE");
    assert.equal(h.worker("alice").session_id, s.sessionId);
  });

  test("batches all queued messages into one prompt", async () => {
    h = new Harness();
    const a = h.send("alice", "first");
    const b = h.send("alice", "second");
    h.start();
    await h.until(() => h.msg(b).status === "done", "both done");
    const s = h.session("alice");
    assert.equal(s.sent.length, 1);
    assert.match(s.sent[0], /You have 2 new messages/);
    assert.ok(s.sent[0].indexOf(a) < s.sent[0].indexOf(b), "oldest first");
  });

  test("mail arriving during a turn waits for the next turn", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 150 }));
    h.start();
    const a = h.send("alice", "first");
    await h.until(() => h.worker("alice").state === "BUSY", "alice busy");
    const b = h.send("alice", "second");
    await sleep(50);
    assert.equal(h.msg(b).status, "queued", "not delivered mid-turn");
    await h.until(() => h.msg(b).status === "done", "second done");
    const s = h.session("alice");
    assert.equal(s.sent.length, 2);
    assert.ok(s.sent[0].includes(a) && !s.sent[0].includes(b));
    assert.ok(s.sent[1].includes(b));
  });

  test("context size and last API time are written mid-turn, not only when the turn ends", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 300, during: () => s.apiCall(35_000) }));
    h.start();
    const a = h.send("alice", "hello");
    await h.until(() => h.worker("alice").context_tokens === 35_000, "mid-turn context written");
    assert.equal(h.worker("alice").state, "BUSY");
    assert.equal(h.worker("alice").last_api_time, h.session("alice").lastApiTime);
    await h.until(() => h.msg(a).status === "done", "done");
    await h.until(() => h.worker("alice").context_tokens === 36_000, "turn-end context written");
  });

  test("an SDK compaction mid-turn shows as BUSY (compacting) until it ends", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 300, during: () => s.compacting() }));
    h.start();
    const a = h.send("alice", "hello");
    await h.until(() => !!h.worker("alice").compacting_since, "compacting written mid-turn");
    assert.equal(stateLabel(h.worker("alice")), "BUSY (compacting)");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.worker("alice").compacting_since, null, "the result ends it");
    assert.equal(stateLabel(h.worker("alice")), "IDLE");
    assert.equal(stateLabel({ state: "COMPACTING", request: null, compacting_since: 1 }), "COMPACTING");
    assert.equal(stateLabel({ state: "BUSY", request: "detach", compacting_since: 1 }), "BUSY (compacting, detach)");
    assert.equal(stateLabel({ state: "BUSY", request: "compact", compacting_since: null }), "BUSY (compact requested)");
    assert.equal(stateLabel({ state: "COMPACTING", request: "compact", compacting_since: 1 }), "COMPACTING");
  });

  test("a worker's send_message reaches the other worker, and replies keep the thread", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s, text) => {
      if (text.includes("from=human")) s.turn({ during: () => s.sendMessage("bob", "what is 2+3?") });
      else s.turn({ during: () => s.sendMessage("human", "bob says 5") });
    });
    h.behaviors.set("bob", (s, text) => {
      const id = /--- message id=(\S+)/.exec(text)![1];
      s.turn({ during: () => s.sendMessage("alice", "5", id) });
    });
    h.start();
    h.send("alice", "ask bob");
    await h.until(() => h.humanInbox().length === 1, "answer reaches human");
    const [toBob] = h.store.log({ worker: "bob", limit: 10 }).filter((m) => m.to_name === "bob");
    const [fromBob] = h.store.log({ worker: "bob", limit: 10 }).filter((m) => m.from_name === "bob");
    assert.equal(fromBob.reply_to, toBob.id);
    assert.equal(fromBob.thread_id, toBob.thread_id);
    assert.equal(fromBob.hops, 2);
  });
});

describe("answers left in the final text", () => {
  test("a turn that answers the human without send_message has its final text forwarded as the reply", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ text: "The list is in phases.md." }));
    h.start();
    const q = h.send("alice", "where is the list?");
    await h.until(() => h.humanInbox().length === 1, "forwarded reply reaches human");
    const [r] = h.humanInbox();
    assert.equal(r.from_name, "alice");
    assert.equal(r.reply_to, q);
    assert.equal(r.thread_id, h.msg(q).thread_id);
    assert.match(r.body, /without calling send_message/);
    assert.match(r.body, /The list is in phases\.md\.$/);
    assert.equal(h.events("auto-reply", "alice").length, 1);
  });

  test("no forward when the worker sent any message during the turn, or the mail was from a worker", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ text: "Passed it to bob.", during: () => s.sendMessage("bob", "please do X") }));
    h.behaviors.set("bob", (s) => s.turn({ text: "Done X." }));
    h.start();
    const q = h.send("alice", "do X");
    await h.until(() => h.store.log({ worker: "bob", limit: 10 }).some((m) => m.to_name === "bob" && m.status === "done"), "bob done");
    await h.until(() => h.msg(q).status === "done", "alice done");
    await sleep(50);
    assert.equal(h.humanInbox().length, 0);
    assert.equal(h.events("auto-reply").length, 0);
  });

  test("a turn with neither a message nor final text is only logged", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ text: "  " }));
    h.start();
    const q = h.send("alice", "hello");
    await h.until(() => h.msg(q).status === "done", "done");
    await h.until(() => h.events("no-reply", "alice").length === 1, "no-reply logged");
    assert.equal(h.humanInbox().length, 0);
  });
});

describe("slots and preemption", () => {
  test("M=1: the idle worker is closed to make room, and resumed later", async () => {
    h = new Harness({ maxOpen: 1, preempt: true }).start();
    const a1 = h.send("alice", "one");
    await h.until(() => h.msg(a1).status === "done", "alice done");
    const first = h.session("alice");
    const b = h.send("bob", "two");
    await h.until(() => h.msg(b).status === "done", "bob done");
    assert.ok(first.closed, "alice closed");
    assert.match(h.events("close", "alice")[0].detail!, /preempted for bob/);
    const a2 = h.send("alice", "three");
    await h.until(() => h.msg(a2).status === "done", "alice done again");
    assert.equal(h.session("alice").options.resume, first.sessionId, "resumed the same session");
  });

  test("closed workers are opened oldest-waiting-message first", async () => {
    h = new Harness({ maxOpen: 1, preempt: true }, ["alice", "bob", "carol"]);
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 100 }));
    h.start();
    h.send("alice", "busy work");
    await h.until(() => h.worker("alice").state === "BUSY", "alice busy");
    const b = h.send("bob", "first in line");
    await sleep(5);
    const c = h.send("carol", "second in line");
    await h.until(() => h.msg(c).status === "done", "carol done");
    const opens = h.events("open").map((e) => e.worker);
    assert.deepEqual(opens, ["alice", "bob", "carol"]);
    assert.equal(h.msg(b).status, "done");
  });

  test("preempt off (the default): a full house waits for the idle worker to pass the cache lifetime", async () => {
    h = new Harness({ maxOpen: 1, cacheTtlSec: 0.4 }).start();
    const a = h.send("alice", "one");
    await h.until(() => h.msg(a).status === "done", "alice done");
    const first = h.session("alice");
    const b = h.send("bob", "two");
    await sleep(150);
    assert.equal(h.msg(b).status, "queued", "bob waits: alice is idle but her cache is still warm");
    assert.ok(!first.closed, "alice not closed early");
    await h.until(() => h.msg(b).status === "done", "bob done after alice's idle close");
    assert.ok(first.closed, "alice closed");
    assert.match(h.events("close", "alice")[0].detail!, /idle past cache lifetime/);
    assert.equal(h.events("close", "alice").filter((e) => /preempted/.test(e.detail ?? "")).length, 0);
  });

  test("a worker with running background tasks is not preempted", async () => {
    h = new Harness({ maxOpen: 1, preempt: true }).start();
    const a = h.send("alice", "start a job");
    await h.until(() => h.msg(a).status === "done", "alice done");
    h.session("alice").setBackground([{ task_id: "t1", description: "build" }]);
    const b = h.send("bob", "hi");
    await sleep(100);
    assert.equal(h.worker("bob").state, "CLOSED");
    assert.equal(h.msg(b).status, "queued");
    h.session("alice").setBackground([]);
    h.manager.kick();
    await h.until(() => h.msg(b).status === "done", "bob done after job ends");
  });

  test("a worker at or over T1 is not preempted: it is compacted while warm, then closed", async () => {
    h = new Harness({ maxOpen: 1, preempt: true, cacheTtlSec: 0.4, cacheMarginSec: 0.3, t1: 30_000, t2: 80_000 });
    h.behaviors.set("alice", (s, text) => {
      if (text === "/compact") return s.compact(10_000);
      s.turn({ during: () => s.apiCall(40_000) });
    });
    h.start();
    const a = h.send("alice", "one");
    await h.until(() => h.msg(a).status === "done", "alice done");
    const b = h.send("bob", "two");
    await sleep(50);
    assert.equal(h.msg(b).status, "queued", "bob waits: alice is over T1");
    assert.ok(!h.session("alice").closed, "alice not preempted");
    await h.until(() => h.msg(b).status === "done", "bob done after alice's idle compaction");
    assert.deepEqual(h.session("alice").sent.slice(1), ["/compact"], "alice compacted before closing");
    assert.ok(h.session("alice").closed, "alice closed");
  });

  test("an attached worker holds a slot", async () => {
    h = new Harness({ maxOpen: 1 }).start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "alice done");
    h.store.updateWorker("alice", { request: "attach" });
    await h.until(() => h.worker("alice").state === "ATTACHED", "attached");
    assert.ok(h.session("alice").closed);
    const b = h.send("bob", "hi");
    await sleep(100);
    assert.equal(h.msg(b).status, "queued", "no slot while alice is attached");
    h.store.updateWorker("alice", { request: "detach" });
    await h.until(() => h.msg(b).status === "done", "bob runs after detach");
  });
});

describe("idle close", () => {
  test("closes an idle worker after the cache lifetime", async () => {
    h = new Harness({ cacheTtlSec: 0.15 }).start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    await sleep(50);
    assert.equal(h.worker("alice").state, "IDLE", "still open within the TTL");
    await h.until(() => h.worker("alice").state === "CLOSED", "closed after TTL");
    assert.match(h.events("close", "alice")[0].detail!, /cache lifetime/);
  });

  test("holds a worker with background tasks until BG_HOLD_MAX, then stops the tasks and closes", async () => {
    h = new Harness({ cacheTtlSec: 0.05, bgHoldMaxSec: 0.4 }).start();
    const a = h.send("alice", "start job");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    s.setBackground([{ task_id: "t1", description: "long build" }]);
    await sleep(200);
    assert.equal(h.worker("alice").state, "IDLE", "held open while the task runs");
    await h.until(() => h.worker("alice").state === "CLOSED", "closed after BG_HOLD_MAX", 3_000);
    assert.deepEqual(s.stoppedTasks, ["t1"]);
    assert.match(h.events("close", "alice")[0].detail!, /background/);
  });
});

describe("compaction", () => {
  test("cold cache: compacts above T1 before delivering", async () => {
    h = new Harness({ t1: 30_000, t2: 80_000 });
    h.initialTokens = 40_000;
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    assert.equal(s.sent[0], "/compact");
    assert.match(s.sent[1], /--- message/);
    assert.match(h.events("compact-start")[0].detail!, /T1 \(30000\), cache cold/);
    assert.equal(h.events("compact-done").length, 1);
  });

  test("warm cache: does not compact between T1 and T2, compacts above T2", async () => {
    h = new Harness({ t1: 30_000, t2: 80_000 }).start();
    const a = h.send("alice", "one");
    await h.until(() => h.msg(a).status === "done", "one done");
    const s = h.session("alice");
    s.tokens = 50_000; // between T1 and T2, cache warm
    const b = h.send("alice", "two");
    await h.until(() => h.msg(b).status === "done", "two done");
    assert.ok(!s.sent.includes("/compact"));
    s.tokens = 90_000; // above T2
    const c = h.send("alice", "three");
    await h.until(() => h.msg(c).status === "done", "three done");
    assert.equal(s.sent.at(-2), "/compact");
    assert.match(h.events("compact-start")[0].detail!, /T2 \(80000\), cache warm/);
  });

  describe("idle compaction (the last CACHE_MARGIN before the cache expires)", () => {
    // Window: 100-400 ms after the last API call. The first turn grows the context to 41K, over T1.
    const idle = (over: Partial<Config> = {}) => new Harness({ cacheTtlSec: 0.4, cacheMarginSec: 0.3, t1: 30_000, t2: 80_000, ...over });
    const grow =
      (onCompact: (s: FakeSession) => void = (s) => s.compact(10_000)): Behavior =>
      (s, text) => {
        if (text === "/compact") return onCompact(s);
        s.turn({ during: () => s.sent.length === 1 && s.apiCall(40_000) });
      };

    test("an idle worker over T1 is compacted when its cache is about to expire, then closed", async () => {
      h = idle();
      h.behaviors.set("alice", grow());
      h.start();
      const a = h.send("alice", "hi");
      await h.until(() => h.msg(a).status === "done", "done");
      await sleep(30);
      assert.equal(h.session("alice").sent.length, 1, "no compaction while the cache is warm");
      await h.until(() => h.worker("alice").state === "CLOSED", "closed");
      const s = h.session("alice");
      assert.deepEqual(s.sent.slice(1), ["/compact"]);
      assert.match(h.events("compact-start", "alice")[0].detail!, /41000 tokens >= T1 \(30000\), idle, cache expires in \d+ s/);
      assert.match(h.events("close", "alice")[0].detail!, /compacted while idle/);
      assert.equal(h.worker("alice").context_tokens, 10_000);
    });

    test("an idle worker over T2 is compacted right away, while its cache is warm, then closed", async () => {
      h = idle({ cacheTtlSec: 2, cacheMarginSec: 0.3 });
      h.behaviors.set("alice", (s, text) => {
        if (text === "/compact") return s.compact(10_000);
        s.turn({ during: () => s.sent.length === 1 && s.apiCall(90_000) });
      });
      h.start();
      const a = h.send("alice", "hi");
      await h.until(() => h.msg(a).status === "done", "done");
      const doneAt = Date.now();
      await h.until(() => h.worker("alice").state === "CLOSED", "closed");
      assert.ok(Date.now() - doneAt < 1_000, "long before the cache margin");
      assert.deepEqual(h.session("alice").sent.slice(1), ["/compact"]);
      assert.match(h.events("compact-start", "alice")[0].detail!, /91000 tokens >= T2 \(80000\), idle, cache expires in \d+ s/);
      assert.match(h.events("close", "alice")[0].detail!, /compacted while idle, over T2/);
      assert.equal(h.worker("alice").context_tokens, 10_000);
    });

    test("an idle worker under T1 is not compacted and closes as usual", async () => {
      h = idle().start();
      const a = h.send("alice", "hi");
      await h.until(() => h.msg(a).status === "done", "done");
      await h.until(() => h.worker("alice").state === "CLOSED", "closed");
      assert.ok(!h.session("alice").sent.includes("/compact"));
      assert.match(h.events("close", "alice")[0].detail!, /idle past cache lifetime/);
    });

    test("mail arriving during the compaction is delivered on the compacted context, and the worker stays open", async () => {
      h = idle();
      h.behaviors.set("alice", grow((s) => void setTimeout(() => s.compact(10_000), 100)));
      h.start();
      const a = h.send("alice", "one");
      await h.until(() => h.msg(a).status === "done", "one done");
      await h.until(() => h.worker("alice").state === "COMPACTING", "compacting");
      const b = h.send("alice", "two");
      await h.until(() => h.msg(b).status === "done", "two done");
      const s = h.session("alice");
      assert.equal(s.sent.length, 3);
      assert.equal(s.sent[1], "/compact");
      assert.ok(s.sent[2].includes(b));
      assert.equal(h.events("compact-start").length, 1, "the delivery did not compact again");
      assert.equal(h.events("close", "alice").length, 0);
      assert.equal(h.sessionsOf("alice").length, 1);
    });

    test("not while deliveries are paused (daily budget reached)", async () => {
      h = idle({ dailyBudgetUsd: 0.25 });
      h.behaviors.set("alice", grow());
      h.start();
      const a = h.send("alice", "hi");
      await h.until(() => h.msg(a).status === "done", "done");
      await h.until(() => h.worker("alice").state === "CLOSED", "closed");
      assert.ok(!h.session("alice").sent.includes("/compact"));
      assert.match(h.events("close", "alice")[0].detail!, /idle past cache lifetime/);
    });

    test("a failed idle compaction closes the worker and is not retried", async () => {
      h = idle();
      h.behaviors.set("alice", grow((s) => s.turn({ subtype: "error_during_execution" })));
      h.start();
      const a = h.send("alice", "hi");
      await h.until(() => h.msg(a).status === "done", "done");
      await h.until(() => h.worker("alice").state === "CLOSED", "closed");
      await sleep(50);
      assert.equal(h.session("alice").sent.filter((t) => t === "/compact").length, 1);
      assert.equal(h.events("compact-failed", "alice").length, 1);
      assert.match(h.events("close", "alice")[0].detail!, /idle compaction failed/);
    });

    test("a worker with background tasks is compacted but kept open, its tasks running", async () => {
      h = idle();
      h.behaviors.set("alice", grow());
      h.start();
      const a = h.send("alice", "start a job");
      await h.until(() => h.msg(a).status === "done", "done");
      const s = h.session("alice");
      s.setBackground([{ task_id: "t1", description: "build" }]);
      await h.until(() => h.events("compact-done", "alice").length === 1, "compacted");
      await h.until(() => h.worker("alice").state === "IDLE", "idle again");
      assert.ok(!s.closed);
      assert.deepEqual(s.stoppedTasks, []);
    });

    describe("a worker closed by the previous daemon (awm stop, then start)", () => {
      /** alice as `awm stop` left her: closed idle, `tokens` of context, last API call `agoMs` ago. */
      const closedBefore = (tokens: number, agoMs: number) => {
        const sid = randomUUID();
        h.writeTranscript(sid);
        h.tokensBySession.set(sid, tokens);
        h.store.updateWorker("alice", { state: "CLOSED", session_id: sid, context_tokens: tokens, last_api_time: Date.now() - agoMs });
        return sid;
      };

      test("over T1 with a warm cache: opened and compacted before the cache expires, then closed", async () => {
        h = idle();
        const sid = closedBefore(41_000, 0);
        const lastApi = h.worker("alice").last_api_time!;
        h.start();
        await h.until(() => h.events("compact-done", "alice").length === 1, "compacted");
        await h.until(() => h.worker("alice").state === "CLOSED", "closed again");
        const s = h.session("alice");
        assert.equal(s.options.resume, sid, "the same session, resumed");
        assert.deepEqual(s.sent, ["/compact"]);
        // In the last CACHE_MARGIN (300 ms of the 400 ms), not as soon as the daemon starts.
        assert.ok(h.events("compact-start", "alice")[0].time - lastApi >= 90, "waited for the margin");
        assert.match(h.events("compact-start", "alice")[0].detail!, /41000 tokens >= T1 \(30000\), idle, cache expires in \d+ s/);
        assert.equal(h.events("close", "alice")[0].detail, "compacted while idle, before the cache expired");
        assert.equal(h.worker("alice").context_tokens, 10_000);
        await sleep(100);
        assert.equal(h.sessionsOf("alice").length, 1, "not opened again");
      });

      test("over T2 with a warm cache: compacted right away", async () => {
        h = idle({ cacheTtlSec: 2, cacheMarginSec: 0.3 });
        closedBefore(90_000, 0);
        const lastApi = h.worker("alice").last_api_time!;
        h.start();
        await h.until(() => h.events("compact-done", "alice").length === 1, "compacted");
        assert.ok(h.events("compact-start", "alice")[0].time - lastApi < 1_000, "not in the margin");
        assert.match(h.events("compact-start", "alice")[0].detail!, /90000 tokens >= T2 \(80000\), idle/);
        await h.until(() => h.worker("alice").state === "CLOSED", "closed again");
        assert.equal(h.events("close", "alice")[0].detail, "compacted while idle, over T2");
      });

      test("over T1 with a cold cache, or under T1: left closed", async () => {
        h = idle();
        closedBefore(41_000, 500);
        h.store.updateWorker("bob", { state: "CLOSED", session_id: randomUUID(), context_tokens: 20_000, last_api_time: Date.now() });
        h.start();
        await sleep(500);
        assert.equal(h.sessions.length, 0, h.logs.join("\n"));
      });
    });
  });

  test("an auto-compaction is logged as a warning event", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => {
      s.hooks.onCompact("auto", 470_000);
      s.turn();
    });
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.events("auto-compact").length, 1);
  });
});

describe("failures", () => {
  test("a failed turn is retried with backoff and then succeeds", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ subtype: s.sent.length === 1 ? "error_during_execution" : "success" }));
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.msg(a).attempts, 2);
    assert.equal(h.events("turn-failed").length, 1);
  });

  test("after maxRetries the message is marked failed and the human is told", async () => {
    h = new Harness({ maxRetries: 3 });
    h.behaviors.set("alice", (s) => s.turn({ subtype: "error_during_execution" }));
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "failed", "failed");
    assert.equal(h.session("alice").sent.length, 3);
    assert.equal(h.msg(a).attempts, 3);
    const note = h.humanInbox().find((m) => m.from_name === "system");
    assert.match(note!.body, new RegExp(`${a}.*marked failed`));
  });

  test("a session that dies mid-turn is reopened and the message redelivered", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s, text) => (s.index === 0 ? s.crash("exit code 1") : answer(s, text)));
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const [first, second] = h.sessionsOf("alice");
    assert.equal(second.options.resume, first.sessionId, "resumed the crashed session");
    assert.match(h.events("open-failed", "alice")[0].detail!, /ended unexpectedly/);
    assert.equal(h.msg(a).attempts, 2);
  });

  test("a stuck turn is interrupted after BUSY_TIMEOUT and the message redelivered", async () => {
    h = new Harness({ busyTimeoutSec: 0.1 });
    h.behaviors.set("alice", (s) => (s.sent.length === 1 ? s.hooks.onTurnStart() : s.turn()));
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    assert.equal(s.interrupts, 1);
    assert.equal(h.sessionsOf("alice").length, 1, "same session: the interrupt worked");
    assert.ok(h.humanInbox().some((m) => /BUSY_TIMEOUT/.test(m.body)));
  });

  test("a turn that ignores the interrupt is closed after the grace period", async () => {
    h = new Harness({ busyTimeoutSec: 0.1 });
    h.behaviors.set("alice", (s, text) => {
      if (s.index === 0) {
        s.ignoreInterrupt = true;
        s.hooks.onTurnStart(); // never finishes
      } else answer(s, text);
    });
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const [first] = h.sessionsOf("alice");
    assert.ok(first.closed);
    assert.equal(first.interrupts, 1);
    assert.match(h.events("close", "alice")[0].detail!, /stuck after interrupt/);
  });
});

describe("self-started turns", () => {
  test("a turn the worker starts by itself blocks delivery until it ends", async () => {
    h = new Harness().start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    s.turn({ delayMs: 150 }); // e.g. a background shell finished
    await h.until(() => h.worker("alice").state === "BUSY", "busy from self-turn");
    const b = h.send("alice", "more");
    await sleep(60);
    assert.equal(h.msg(b).status, "queued");
    await h.until(() => h.msg(b).status === "done", "delivered after self-turn");
    const selfDone = h.events("self-turn-done")[0].id;
    const deliver = h.events("deliver").find((e) => e.detail!.includes(b))!.id;
    assert.ok(selfDone < deliver);
  });
});

describe("transcripts", () => {
  test("resumes when the transcript exists", async () => {
    h = new Harness();
    h.writeTranscript("keep-me");
    h.store.updateWorker("alice", { session_id: "keep-me" });
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.session("alice").options.resume, "keep-me");
  });

  test("starts fresh from the notes file when the transcript is gone", async () => {
    h = new Harness();
    h.store.updateWorker("alice", { session_id: "deleted-by-cleanup" });
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    assert.equal(s.options.resume, undefined);
    assert.match(s.sent[0], /could not be restored.*notes file/s);
    assert.equal(h.events("transcript-missing").length, 1);
  });
});

describe("instructions (system prompt recorded by the SDK)", () => {
  /** alice has a resumable session started with the config's current instructions. */
  function withSession(hh: Harness, sid = "s-old") {
    hh.writeTranscript(sid);
    hh.store.updateWorker("alice", { session_id: sid, prompt_hash: promptHash(hh.cfg, hh.cfg.workers[0]), context_tokens: 30_000 });
  }

  test("unchanged: resumes with no preface", async () => {
    h = new Harness();
    withSession(h);
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.session("alice").options.resume, "s-old");
    assert.match(h.session("alice").sent[0], /^You have 1 new message/);
  });

  test("the worker's own instructions changed: starts fresh from the notes file", async () => {
    h = new Harness();
    withSession(h);
    h.cfg.workers[0].instructions = "Use the new test rules.";
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    assert.equal(s.options.resume, undefined);
    assert.match(s.sent[0], /instructions have changed, so this is a new conversation.*notes file/s);
    assert.equal(h.events("instructions-changed", "alice").length, 1);
    assert.equal(h.worker("alice").prompt_hash, promptHash(h.cfg, h.cfg.workers[0]));
    assert.notEqual(h.worker("alice").session_id, "s-old");
  });

  test("only the shared part changed (team): resumes and sends the new instructions once", async () => {
    h = new Harness();
    withSession(h);
    h.cfg.workers[1].role = "a new role for bob"; // appears in alice's Team section
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    const s = h.session("alice");
    assert.equal(s.options.resume, "s-old");
    assert.match(s.sent[0], /instructions have changed since this conversation started.*- bob: a new role for bob.*End of your new instructions.*You have 1 new message/s);
    assert.equal(h.events("instructions-updated", "alice").length, 1);
    assert.equal(h.worker("alice").prompt_hash, promptHash(h.cfg, h.cfg.workers[0]));
    const b = h.send("alice", "again");
    await h.until(() => h.msg(b).status === "done", "done again");
    assert.match(s.sent.at(-1)!, /^You have 1 new message/);
  });

  test("no hash stored (older database): resumes as before and stores it", async () => {
    h = new Harness();
    withSession(h);
    h.store.updateWorker("alice", { prompt_hash: null });
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.session("alice").options.resume, "s-old");
    assert.match(h.session("alice").sent[0], /^You have 1 new message/);
    assert.equal(h.worker("alice").prompt_hash, promptHash(h.cfg, h.cfg.workers[0]));
  });

  test("a new session is pointed at the notes file only when it has notes", async () => {
    h = new Harness();
    const notes = h.cfg.workers[1].notes!;
    fs.mkdirSync(path.dirname(notes), { recursive: true });
    fs.writeFileSync(notes, "# bob's notes\n");
    h.start();
    const a = h.send("alice", "hi");
    const b = h.send("bob", "hi");
    await h.until(() => h.msg(a).status === "done" && h.msg(b).status === "done", "done");
    assert.match(h.session("alice").sent[0], /^You have 1 new message/);
    assert.match(h.session("bob").sent[0], /this is a new conversation.*notes file/s);
  });
});

describe("awm reset", () => {
  test("a closed worker: the session is dropped and the next one starts from the notes file", async () => {
    h = new Harness();
    h.writeTranscript("s-secret");
    h.store.updateWorker("alice", { session_id: "s-secret", context_tokens: 30_000 });
    fs.mkdirSync(path.dirname(h.cfg.workers[0].notes!), { recursive: true });
    fs.writeFileSync(h.cfg.workers[0].notes!, "notes\n");
    h.start();
    assert.ok(h.store.requestIfFree("alice", "reset"));
    await h.until(() => h.worker("alice").request === null, "reset handled");
    assert.equal(h.worker("alice").session_id, null);
    assert.equal(h.worker("alice").context_tokens, null);
    assert.equal(h.events("reset", "alice").length, 1);
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.session("alice").options.resume, undefined);
    assert.match(h.session("alice").sent[0], /new conversation.*notes file/s);
  });

  test("a busy worker finishes its turn, gets no new mail, then is closed and reset", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 150 }));
    h.start();
    const a = h.send("alice", "long task");
    await h.until(() => h.worker("alice").state === "BUSY", "busy");
    const old = h.session("alice");
    assert.ok(h.store.requestIfFree("alice", "reset"));
    const b = h.send("alice", "more");
    await h.until(() => h.events("reset", "alice").length === 1, "reset");
    assert.equal(h.msg(a).status, "done");
    assert.equal(old.sent.length, 1, "the old session got nothing after the request");
    assert.equal(h.worker("alice").session_id, null);
    h.behaviors.set("alice", answer);
    await h.until(() => h.msg(b).status === "done", "delivered to a new session");
    assert.notEqual(h.session("alice"), old);
    assert.equal(h.session("alice").options.resume, undefined);
  });

  test("refused for an attached worker; dropSession only takes a closed worker", async () => {
    h = new Harness();
    h.store.updateWorker("alice", { session_id: "s1", state: "ATTACHED" });
    assert.equal(h.store.requestIfFree("alice", "reset"), false);
    assert.equal(h.store.dropSession("alice"), false);
    h.store.updateWorker("alice", { state: "CLOSED", request: "attach" });
    assert.equal(h.store.requestIfFree("alice", "reset"), false, "another request is pending");
    assert.equal(h.store.dropSession("alice"), false);
    h.store.updateWorker("alice", { request: null });
    assert.equal(h.store.dropSession("alice"), true);
    assert.equal(h.worker("alice").session_id, null);
  });
});

describe("awm compact", () => {
  /** A closed worker with a resumable session, below T1 and long cold. */
  function closed(name: string, tokens = 30_000) {
    const sid = `s-${name}`;
    h.writeTranscript(sid);
    h.tokensBySession.set(sid, tokens);
    h.store.updateWorker(name, { session_id: sid, context_tokens: tokens });
  }
  const compactions = (name: string) => h.sessionsOf(name).flatMap((s) => s.sent).filter((t) => t === "/compact").length;

  test("closed workers below T1 are resumed, compacted and closed", async () => {
    h = new Harness();
    closed("alice");
    closed("bob");
    h.start();
    for (const w of ["alice", "bob"]) assert.ok(h.store.requestIfFree(w, "compact"));
    await h.until(() => h.events("close").length === 2, "both closed again");
    for (const w of ["alice", "bob"]) {
      assert.equal(h.session(w).options.resume, `s-${w}`);
      assert.deepEqual(h.session(w).sent, ["/compact"]);
      assert.equal(h.worker(w).request, null);
      assert.equal(h.worker(w).context_tokens, 10_000);
      assert.match(h.events("compact-start", w)[0].detail!, /30000 tokens on request \(awm compact\), idle, cache cold$/);
      assert.match(h.events("close", w)[0].detail!, /compacted on request/);
    }
  });

  test("an idle worker is compacted in its open session", async () => {
    h = new Harness().start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.ok(h.store.requestIfFree("alice", "compact"));
    await h.until(() => h.worker("alice").state === "CLOSED", "closed");
    assert.equal(h.sessionsOf("alice").length, 1);
    assert.equal(h.session("alice").sent[1], "/compact");
  });

  test("a busy worker finishes its turn, is compacted once, then gets the mail that waited", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s, text) => (text === "/compact" ? s.compact(10_000) : s.turn({ delayMs: 100 })));
    h.start();
    const a = h.send("alice", "long task");
    await h.until(() => h.worker("alice").state === "BUSY", "busy");
    assert.ok(h.store.requestIfFree("alice", "compact"));
    const b = h.send("alice", "more");
    await h.until(() => h.msg(b).status === "done", "second message done");
    assert.equal(h.msg(a).status, "done");
    assert.equal(h.sessionsOf("alice").length, 1, "kept open for its mail");
    const { sent } = h.session("alice");
    assert.deepEqual([sent.length, sent[1]], [3, "/compact"]);
  });

  test("with no free slot, closed workers are compacted one at a time beyond M", async () => {
    h = new Harness({ maxOpen: 1 }, ["alice", "bob", "carol"]);
    closed("alice");
    closed("bob");
    h.behaviors.set("carol", (s) => s.turn({ delayMs: 10_000 }));
    let most = 0;
    for (const w of ["alice", "bob"])
      h.behaviors.set(w, (s) => {
        most = Math.max(most, h.sessions.filter((x) => !x.ended).length);
        setTimeout(() => s.compact(10_000), 30);
      });
    h.start();
    h.send("carol", "long task");
    await h.until(() => h.worker("carol").state === "BUSY", "carol busy");
    for (const w of ["alice", "bob"]) assert.ok(h.store.requestIfFree(w, "compact"));
    await h.until(() => h.events("compact-done").length === 2, "both compacted");
    assert.equal(most, 2, "carol plus one");
    await h.until(() => h.worker("alice").state === "CLOSED" && h.worker("bob").state === "CLOSED", "closed");
  });

  test("a failed compaction is not tried again and does not hold the worker's mail", async () => {
    h = new Harness();
    closed("alice");
    h.behaviors.set("alice", (s, text) => s.turn({ subtype: text === "/compact" ? "error_during_execution" : "success" }));
    h.start();
    assert.ok(h.store.requestIfFree("alice", "compact"));
    await h.until(() => h.events("compact-failed", "alice").length === 1, "failed");
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "mail delivered");
    assert.equal(compactions("alice"), 1);
    assert.equal(h.worker("alice").request, null);
  });

  test("a session that cannot be opened fails the request", async () => {
    h = new Harness();
    closed("alice");
    h.failOpen.add("alice");
    h.start();
    assert.ok(h.store.requestIfFree("alice", "compact"));
    await h.until(() => h.worker("alice").request === null, "request cleared");
    assert.match(h.events("compact-failed", "alice")[0].detail!, /could not be opened/);
  });

  test("skipped when the next session would start fresh", async () => {
    h = new Harness();
    h.store.updateWorker("alice", { session_id: "transcript-gone", context_tokens: 30_000 });
    h.start();
    assert.ok(h.store.requestIfFree("alice", "compact"));
    await h.until(() => h.events("compact-skipped", "alice").length === 1, "skipped");
    assert.equal(h.sessions.length, 0);
    assert.equal(h.worker("alice").request, null);
  });

  test("waits while the daily budget is reached", async () => {
    h = new Harness({ dailyBudgetUsd: 0.1 });
    h.start();
    const a = h.send("alice", "hi"); // costs 0.25
    await h.until(() => h.msg(a).status === "done", "done");
    assert.ok(h.store.requestIfFree("alice", "compact"));
    await sleep(80);
    assert.equal(compactions("alice"), 0);
    assert.equal(h.worker("alice").request, "compact", "still pending");
  });

  test("during an API outage it serves as the probe, so waiting mail is not stuck behind it", async () => {
    h = new Harness();
    let down = true;
    h.behaviors.set("alice", (s, text) => {
      if (down) return s.turn({ apiError: { error: "overloaded", status: 529 } });
      answer(s, text);
    });
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.events("api-unavailable").length === 1, "outage");
    assert.ok(h.store.requestIfFree("alice", "compact"));
    down = false;
    await h.until(() => h.msg(a).status === "done", "mail delivered");
    assert.equal(h.events("compact-done", "alice").length, 1);
    assert.equal(h.events("api-available").length, 1);
  });

  test("an attach during the compaction waits for it and is kept", async () => {
    h = new Harness();
    closed("alice");
    h.behaviors.set("alice", (s) => void setTimeout(() => s.compact(10_000), 80));
    h.start();
    assert.ok(h.store.requestIfFree("alice", "compact"));
    await h.until(() => h.worker("alice").state === "COMPACTING", "compacting");
    h.store.updateWorker("alice", { request: "attach" });
    await h.until(() => h.worker("alice").state === "ATTACHED", "attached");
    assert.equal(h.events("compact-done", "alice").length, 1);
    assert.equal(h.store.requestIfFree("alice", "compact"), false, "refused while attached");
  });
});

describe("attach / detach", () => {
  test("attach --interrupt stops a busy turn, requeues it, and attaches", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 10_000 }));
    h.start();
    const a = h.send("alice", "long task");
    await h.until(() => h.worker("alice").state === "BUSY", "busy");
    h.store.updateWorker("alice", { request: "attach-interrupt" });
    await h.until(() => h.worker("alice").state === "ATTACHED", "attached");
    assert.equal(h.session("alice").interrupts, 1);
    assert.equal(h.msg(a).status, "queued", "requeued for after detach");
    h.behaviors.set("alice", answer);
    h.store.updateWorker("alice", { request: "detach" });
    await h.until(() => h.msg(a).status === "done", "delivered after detach");
  });

  test("attach is refused for a worker that never ran", async () => {
    h = new Harness().start();
    h.store.updateWorker("alice", { request: "attach" });
    await h.until(() => h.worker("alice").request === null, "request cleared");
    assert.equal(h.worker("alice").state, "CLOSED");
    assert.equal(h.events("attach-refused").length, 1);
  });
});

describe("lifecycle", () => {
  test("restart: in-flight messages are requeued and delivered", async () => {
    h = new Harness();
    const a = h.send("alice", "hi");
    h.store.markInFlight([a]);
    h.store.updateWorker("alice", { state: "BUSY" });
    h.start();
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.msg(a).attempts, 2);
  });

  test("shutdown waits for running turns and closes every session", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ delayMs: 150 }));
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.worker("alice").state === "BUSY", "busy");
    await h.stop();
    assert.equal(h.msg(a).status, "done");
    assert.ok(h.session("alice").closed);
    assert.equal(h.worker("alice").state, "CLOSED");
    assert.equal(h.store.getMeta("heartbeat"), undefined);
  });
});

describe("human notifications", () => {
  const reportToHuman = (body: string) => (s: FakeSession) =>
    s.turn({ during: () => s.sendMessage("human", body) });

  test("a message to the human triggers the notifier exactly once", async () => {
    h = new Harness();
    h.behaviors.set("alice", reportToHuman(`done: "x" <b> & $(whoami)`));
    h.start();
    h.send("alice", "go");
    await h.until(() => h.notifications.length === 1, "notified");
    await sleep(150); // many more ticks
    assert.equal(h.notifications.length, 1);
    const [n] = h.notifications;
    assert.deepEqual({ from: n.from, body: n.body }, { from: "alice", body: `done: "x" <b> & $(whoami)` });
    assert.match(String(n.id), /^m/, "the message id names the full-text file");
  });

  test("notify=false: the message is printed but the notifier is never called", async () => {
    h = new Harness({ notify: false });
    h.behaviors.set("alice", reportToHuman("done"));
    h.start();
    h.send("alice", "go");
    await h.until(() => h.logs.some((l) => l.includes("message for human from alice")), "printed");
    await sleep(150);
    assert.equal(h.notifications.length, 0);
  });

  test("a throwing notifier does not break the scheduler", async () => {
    h = new Harness({}, ["alice", "bob"], {
      notify: () => {
        throw new Error("no toast for you");
      },
    });
    h.behaviors.set("alice", reportToHuman("first"));
    h.start();
    h.send("alice", "go");
    await h.until(() => h.logs.some((l) => l.includes("notify failed - no toast for you")), "failure logged");
    const b = h.send("bob", "still alive?");
    await h.until(() => h.msg(b).status === "done", "later delivery works");
  });

  test("a message opened from its toast leaves the inbox; the others stay", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ during: () => (s.sendMessage("human", "first"), s.sendMessage("human", "second")) }));
    h.start();
    h.send("alice", "go");
    await h.until(() => h.notifications.length === 2, "notified");
    const [opened, unopened] = h.notifications.map((n) => n.id!);
    // What the toast's click handler leaves behind (src/notify.ts OPEN_HANDLER).
    const reads = path.join(notifyDir(h.cfg), READ_DIR);
    fs.mkdirSync(reads, { recursive: true });
    fs.writeFileSync(path.join(reads, opened), "");
    await h.until(() => h.msg(opened).status === "done", "marked read");
    assert.equal(h.msg(unopened).status, "queued", "not clicked: still in awm inbox");
    assert.deepEqual(fs.readdirSync(reads), [], "the mark is used up");
    assert.equal(h.events("read-from-toast").length, 1);
  });
});

describe("cost tracking", () => {
  const turns = (worker: string) => h.store.costByDay(1).find((d) => d.worker === worker)?.turns ?? 0;
  const spent = (worker: string) => h.store.costByWorkerSince(0).get(worker) ?? 0;

  test("each turn's cost is recorded once, from the session's running total", async () => {
    h = new Harness().start();
    const a = h.send("alice", "one");
    await h.until(() => h.msg(a).status === "done", "one done");
    const b = h.send("alice", "two");
    await h.until(() => h.msg(b).status === "done", "two done");
    assert.equal(turns("alice"), 2);
    const day = h.store.costByDay(1).find((d) => d.worker === "alice");
    assert.deepEqual(
      [day?.input_tokens, day?.cache_read_tokens, day?.cache_write_tokens, day?.output_tokens],
      [2 * 10, 2 * 1_000, 2 * 200, 2 * 100],
    );
    assert.equal(spent("alice"), 0.5);
    assert.equal(h.worker("alice").session_cost, 0.5);
    assert.equal(spent("bob"), 0);
  });

  test("a resumed session continues its total without double counting", async () => {
    h = new Harness({ maxOpen: 1, preempt: true }).start();
    const a1 = h.send("alice", "one");
    await h.until(() => h.msg(a1).status === "done", "alice done");
    const b = h.send("bob", "two");
    await h.until(() => h.msg(b).status === "done", "bob done");
    const a2 = h.send("alice", "three");
    await h.until(() => h.msg(a2).status === "done", "alice done again");
    assert.equal(h.sessionsOf("alice").length, 2, "alice was closed and resumed");
    assert.equal(h.session("alice").cost, 0.5, "the fake total continued across resume");
    assert.equal(spent("alice"), 0.5);
    assert.equal(spent("bob"), 0.25);
    assert.equal(h.store.costSince(0), 0.75);
  });

  /** alice works, is preempted for bob, then resumed after `between` changes what her transcript saved. */
  const resumeAfter = async (turnsBefore: number, between: (id: string) => void) => {
    h = new Harness({ maxOpen: 1, preempt: true }).start();
    for (let i = 0; i < turnsBefore; i++) {
      const a = h.send("alice", `turn ${i}`);
      await h.until(() => h.msg(a).status === "done", `alice turn ${i}`);
    }
    const id = h.session("alice").sessionId!;
    const b = h.send("bob", "two");
    await h.until(() => h.msg(b).status === "done" && h.worker("alice").state === "CLOSED", "bob done, alice closed");
    between(id);
    const a = h.send("alice", "again");
    await h.until(() => h.msg(a).status === "done", "alice done again");
  };

  test("a resumed session whose transcript lost its last turns' cost counts only the new turn", async () => {
    // Claude Code saved $0.10 (its process was killed before writing the rest), so the resumed
    // total restarts there: $0.35 after the new turn, below our base of $0.50.
    await resumeAfter(2, (id) => {
      h.costBySession.set(id, 0.1);
      h.appendTranscript(id, { type: "cost-state", sessionId: id, totalCostUSD: 0.1 });
    });
    assert.equal(spent("alice"), 0.75, "3 turns at $0.25, not $0.50 + $0.35");
    assert.equal(h.worker("alice").session_cost, 0.35);
    assert.equal(h.events("cost-base").length, 1);
  });

  test("spend in the transcript beyond our total (an attach) counts with the next turn", async () => {
    await resumeAfter(1, (id) => {
      h.costBySession.set(id, 0.65);
      h.appendTranscript(id, { type: "cost-state", sessionId: id, totalCostUSD: 0.65 });
    });
    assert.equal(spent("alice"), 0.9, "$0.25 + $0.40 attached + $0.25");
    assert.equal(h.events("cost-base").length, 0);
  });

  test("a /compact turn is counted", async () => {
    h = new Harness({ t1: 30_000, t2: 80_000 });
    h.initialTokens = 40_000;
    h.start();
    const a = h.send("alice", "hi");
    await h.until(() => h.msg(a).status === "done", "done");
    assert.equal(h.session("alice").sent[0], "/compact");
    assert.equal(turns("alice"), 2);
    assert.equal(spent("alice"), 0.5);
  });

  test("dailyBudgetUsd: no new turns once reached, and the human is told once", async () => {
    h = new Harness({ dailyBudgetUsd: 0.5 }).start();
    const a = h.send("alice", "one");
    await h.until(() => h.msg(a).status === "done", "one done");
    const b = h.send("alice", "two");
    await h.until(() => h.msg(b).status === "done", "two done");
    const c = h.send("alice", "three");
    const d = h.send("bob", "four");
    await h.until(() => h.events("budget-paused").length === 1, "paused");
    await sleep(150); // many more ticks
    assert.equal(h.msg(c).status, "queued");
    assert.equal(h.msg(d).status, "queued");
    assert.equal(h.sessionsOf("bob").length, 0, "bob was never opened");
    assert.equal(h.events("budget-paused").length, 1);
    const told = h.notifications.filter((n) => n.from === "system");
    assert.equal(told.length, 1);
    assert.match(told[0].body, /Daily budget reached: \$0\.50/);
  });
});

describe("API outages", () => {
  const limited: ApiError = { error: "rate_limit", status: 429 };
  let apiDown = true;
  /** Fails every turn with `err` while apiDown is set (the SDK has already retried, probe t9). */
  const flaky = (err: ApiError) => (s: FakeSession) => s.turn(apiDown ? { apiError: err } : {});
  const prompts = () => h.sessions.reduce((n, s) => n + s.sent.length, 0);
  const systemNotes = () => h.notifications.filter((n) => n.from === "system").map((n) => n.body);

  test("accountWideError: limits, credentials and outages are account-wide; bad requests are not", () => {
    const res = (x: object) => ({ type: "result", subtype: "success", is_error: true, ...x }) as never;
    assert.equal(accountWideError(res({ api_error_status: 429 }), "rate_limit"), "rate_limit (HTTP 429)");
    assert.equal(accountWideError(res({ api_error_status: null }), "server_error"), "server_error"); // connection refused
    assert.equal(accountWideError(res({ api_error_status: 401 }), "authentication_failed"), "authentication_failed (HTTP 401)");
    assert.equal(accountWideError(res({ api_error_status: 503 })), "HTTP 503");
    assert.equal(accountWideError(res({ api_error_status: 400 }), "invalid_request"), null);
    assert.equal(accountWideError(res({ subtype: "error_during_execution" })), null);
    assert.equal(accountWideError(res({ is_error: false, api_error_status: 429 }), "rate_limit"), null);
  });

  test("pauses every worker, probes one message at a time, keeps the messages, and resumes", async () => {
    apiDown = true;
    h = new Harness();
    h.behaviors.set("alice", flaky(limited));
    h.behaviors.set("bob", flaky(limited));
    const a = h.send("alice", "one");
    const b = h.send("bob", "two");
    h.start();
    await h.until(() => h.events("api-unavailable").length >= 5, "five failures", 5_000); // more than maxRetries (3)
    // Both started together before the pause; after that, one probe per failure.
    const failures = h.events("api-unavailable").length;
    assert.ok(prompts() <= failures + 2, `${prompts()} prompts for ${failures} failures`);
    assert.ok(h.session("alice").sent.length >= 2 && h.session("bob").sent.length >= 2, "probes rotate between workers");
    const times = h.events("api-unavailable").map((e) => e.time);
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    assert.ok(gaps[0] >= 100 && gaps[1] >= 200 && gaps[2] >= 400 && gaps[3] >= 400, `pause doubles: ${gaps}`);
    assert.ok(gaps[3] < 700, `pause is capped at outageMaxMs: ${gaps}`);
    assert.equal(h.store.workers().length, 2);
    assert.match(h.store.getMeta("outage") ?? "", /rate_limit \(HTTP 429\)/);

    apiDown = false;
    await h.until(() => h.msg(a).status === "done" && h.msg(b).status === "done", "both done", 5_000);
    assert.equal(h.msg(a).attempts, 1, "failed attempts were not counted");
    assert.equal(h.msg(b).attempts, 1);
    assert.equal(h.events("api-available").length, 1);
    assert.equal(h.store.getMeta("outage"), undefined);
    const notes = systemNotes();
    assert.equal(notes.length, 2, notes.join("\n"));
    assert.match(notes[0], /refused (alice|bob)'s turn: rate_limit \(HTTP 429\)\. A rate or usage limit/);
    assert.match(notes[1], /works again/);
  });

  test("a failed /compact during an outage does not deliver the batch", async () => {
    apiDown = true;
    h = new Harness({ t1: 30_000, t2: 80_000 });
    h.initialTokens = 40_000;
    h.behaviors.set("alice", (s, text) => {
      if (text !== "/compact") return s.turn();
      if (apiDown) return s.turn({ apiError: { error: "server_error", status: null } });
      s.compact(10_000);
    });
    const a = h.send("alice", "hi");
    h.start();
    await h.until(() => h.events("api-unavailable").length >= 2, "two failures", 5_000);
    assert.ok(h.session("alice").sent.every((t) => t === "/compact"), "only /compact was sent");
    assert.match(systemNotes()[0], /server_error\. The API or the gateway is unavailable/);
    apiDown = false;
    await h.until(() => h.msg(a).status === "done", "done", 5_000);
    assert.equal(h.msg(a).attempts, 1);
    assert.equal(h.session("alice").sent.at(-1)?.includes("--- message"), true);
  });

  test("a per-message API error (bad request) still uses up the message's retries", async () => {
    h = new Harness();
    h.behaviors.set("alice", (s) => s.turn({ apiError: { error: "invalid_request", status: 400 } }));
    h.start();
    const a = h.send("alice", "too big");
    await h.until(() => h.msg(a).status === "failed", "failed", 5_000);
    assert.equal(h.events("api-unavailable").length, 0);
    assert.match(h.events("turn-failed").at(-1)!.detail!, /API Error: invalid_request/);
  });
});

describe("shutdown mode", () => {
  /** A harness whose shutdown command is recorded (or fails with `fail`). */
  const withShutdown = (over: Partial<Config> = {}, fail?: string, deps: Partial<ManagerDeps> = {}) => {
    const calls: number[] = [];
    h = new Harness({ cacheTtlSec: 0.05, ...over }, ["alice", "bob"], {
      shutdownComputer: async () => {
        calls.push(Date.now());
        if (fail) throw new Error(fail);
      },
      ...deps,
    });
    return calls;
  };

  test("powers off once the work is done and every worker has closed, then turns itself off", async () => {
    const calls = withShutdown();
    h.behaviors.set("alice", (s) => s.turn({ during: () => s.sendMessage("bob", "your part") }));
    h.store.setMeta("shutdown_mode", "1");
    h.start();
    const a = h.send("alice", "work");
    await h.until(() => calls.length === 1, "shutdown called");
    assert.equal(h.msg(a).status, "done");
    assert.equal(h.store.queued("bob").length, 0, "bob's mail was handled first");
    assert.ok(["alice", "bob"].every((n) => h.worker(n).state === "CLOSED"));
    assert.equal(h.store.getMeta("shutdown_mode"), undefined, "one-shot");
    assert.ok(h.notifications.some((n) => n.from === "system" && /shuts down in 60 s/.test(n.body)));
    await sleep(100);
    assert.equal(calls.length, 1);
  });

  test("turning it on while every worker is already closed waits for the next work", async () => {
    const calls = withShutdown();
    h.store.setMeta("shutdown_mode", "1");
    h.start();
    await sleep(100);
    assert.equal(calls.length, 0, "a daemon start or an idle team does not power off");
    h.send("alice", "work");
    await h.until(() => calls.length === 1, "shutdown after the work");
  });

  test("an attached worker or queued mail keeps the computer on", async () => {
    const calls = withShutdown({ dailyBudgetUsd: 0.25 });
    h.start();
    const a = h.send("alice", "one");
    await h.until(() => h.msg(a).status === "done", "one done");
    h.store.setMeta("shutdown_mode", "1");
    const b = h.send("bob", "two"); // budget reached: stays queued, bob stays closed
    await h.until(() => h.worker("alice").state === "CLOSED", "alice closed");
    await sleep(100);
    assert.equal(calls.length, 0, "mail is waiting");
    h.store.setStatus([b], "done");
    h.store.updateWorker("bob", { session_id: "s", state: "ATTACHED" });
    await sleep(100);
    assert.equal(calls.length, 0, "bob is attached");
    h.store.updateWorker("bob", { state: "CLOSED" });
    await h.until(() => calls.length === 1, "shutdown once bob is back");
  });

  test("off: never powers off", async () => {
    const calls = withShutdown();
    h.start();
    const a = h.send("alice", "work");
    await h.until(() => h.msg(a).status === "done", "done");
    await h.until(() => h.worker("alice").state === "CLOSED", "closed");
    await sleep(100);
    assert.equal(calls.length, 0);
  });

  test("a failing shutdown command is reported to the human and turns the mode off", async () => {
    const calls = withShutdown({}, "access denied");
    h.store.setMeta("shutdown_mode", "1");
    h.start();
    h.send("alice", "work");
    await h.until(() => h.events("shutdown-failed").length === 1, "failure logged");
    assert.equal(calls.length, 1);
    assert.equal(h.store.getMeta("shutdown_mode"), undefined);
    assert.ok(h.notifications.some((n) => /could not be shut down \(access denied\)/.test(n.body)));
  });

  describe("shutdown script", () => {
    /** Each script run: its command line and options; the script itself takes `scriptMs` and succeeds unless `scriptFails`. */
    let runs: { command: string; opts: ScriptOptions; at: number }[];
    let scriptMs: number;
    let scriptFails: string | undefined;
    const runScript = async (command: string, opts: ScriptOptions) => {
      runs.push({ command, opts, at: Date.now() });
      await sleep(scriptMs);
      return scriptFails ? { ok: false, detail: scriptFails } : { ok: true, detail: "exit 0" };
    };
    const setup = (over: Partial<Config> = {}, deps: Partial<ManagerDeps> = {}) => {
      runs = [];
      return withShutdown({ shutdownScript: "backup.cmd --all", ...over }, undefined, { runScript, ...deps });
    };

    test("runs before the shutdown command, from the config's directory, with its timeout", async () => {
      scriptMs = 50;
      scriptFails = undefined;
      const calls = setup({ shutdownScriptTimeoutSec: 30 });
      h.store.setMeta("shutdown_mode", "1");
      h.start();
      h.send("alice", "work");
      await h.until(() => calls.length === 1, "shutdown called");
      assert.equal(runs.length, 1);
      assert.equal(runs[0].command, "backup.cmd --all");
      assert.equal(runs[0].opts.cwd, h.dir);
      assert.equal(runs[0].opts.timeoutMs, 30_000);
      assert.equal(runs[0].opts.env?.AWM_CONFIG, h.cfg.configPath);
      assert.ok(calls[0] - runs[0].at >= 45, "the command waited for the script");
      assert.equal(h.events("shutdown-script-done").length, 1);
    });

    test("a failed or timed-out script is reported, and the computer shuts down anyway", async () => {
      scriptMs = 5;
      scriptFails = "timed out after 30 s, killed";
      const calls = setup();
      h.store.setMeta("shutdown_mode", "1");
      h.start();
      h.send("alice", "work");
      await h.until(() => calls.length === 1, "shutdown called");
      assert.equal(h.events("shutdown-script-failed")[0].detail, "timed out after 30 s, killed");
      assert.ok(h.notifications.some((n) => /shuts down in 60 s\. The shutdown script failed \(timed out after 30 s, killed\)/.test(n.body)));
    });

    test("no new turn starts while the script runs or the countdown is on; a cancelled countdown resumes", async () => {
      scriptMs = 200;
      scriptFails = undefined;
      const calls = setup({}, { powerOffWaitMs: 300 });
      h.store.setMeta("shutdown_mode", "1");
      h.start();
      h.send("alice", "work");
      await h.until(() => runs.length === 1, "script started");
      assert.equal(JSON.parse(h.store.getMeta("power_off")!).step, "script");
      const late = h.send("bob", "arrives during the script");
      await h.until(() => calls.length === 1, "shutdown called");
      assert.equal(JSON.parse(h.store.getMeta("power_off")!).step, "countdown");
      assert.equal(h.msg(late).status, "queued", "not delivered while powering off");
      assert.equal(h.sessionsOf("bob").length, 0);
      // The human ran `shutdown /a`: the daemon is still alive after the wait.
      await h.until(() => h.msg(late).status === "done", "delivered after the cancelled countdown");
      assert.equal(h.events("shutdown-cancelled").length, 1);
      assert.equal(h.store.getMeta("power_off"), undefined);
    });
  });
});
