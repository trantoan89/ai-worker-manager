import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { formatBatch, sendMessage } from "../src/messages.ts";
import { Harness } from "./harness.ts";

let h: Harness;
afterEach(async () => {
  await h?.dispose();
});

describe("sendMessage", () => {
  test("rejects unknown recipients and empty bodies", () => {
    h = new Harness();
    const bad = sendMessage(h.store, h.cfg, { from: "alice", to: "mallory", body: "hi" });
    assert.ok(!bad.ok && /unknown recipient "mallory".*alice, bob, human/.test(bad.error));
    const empty = sendMessage(h.store, h.cfg, { from: "alice", to: "bob", body: "  " });
    assert.ok(!empty.ok);
    const ghost = sendMessage(h.store, h.cfg, { from: "alice", to: "bob", body: "x", replyTo: "nope" });
    assert.ok(!ghost.ok && /no message with id/.test(ghost.error));
  });

  test("a thread id given as reply_to gets an error that names the message to answer", () => {
    h = new Harness();
    const a = h.send("alice", "q"); // human -> alice
    const t = h.msg(a).thread_id;
    for (const wrong of [t, `m${t.slice(1)}`]) {
      // the thread id itself, and the mix the pilot planner produced
      const r = sendMessage(h.store, h.cfg, { from: "alice", to: "human", body: "done", replyTo: wrong });
      assert.ok(!r.ok);
      assert.match(r.error, /not its thread= value/);
      assert.ok(r.error.includes(`"${t}" is a thread; the latest message to you in it is id=${a}`), r.error);
    }
  });

  test("a reply joins the parent's thread and counts hops", () => {
    h = new Harness();
    const a = h.send("alice", "q");
    const b = h.send("bob", "q2", "alice", a);
    const c = h.send("alice", "a2", "bob", b);
    const [ma, mb, mc] = [h.msg(a), h.msg(b), h.msg(c)];
    assert.equal(mb.thread_id, ma.thread_id);
    assert.equal(mc.thread_id, ma.thread_id);
    assert.deepEqual([ma.hops, mb.hops, mc.hops], [1, 2, 3]);
  });

  test("a thread over MAX_HOPS is blocked and escalated to the human", () => {
    h = new Harness({ maxHops: 2 });
    const a = h.send("alice", "q");
    const b = h.send("bob", "q2", "alice", a);
    const r = sendMessage(h.store, h.cfg, { from: "bob", to: "alice", body: "again", replyTo: b });
    assert.ok(!r.ok && /exceeded its message budget/.test(r.error));
    const blocked = h.store.log({ worker: "bob", limit: 10 }).find((m) => m.status === "blocked");
    assert.ok(blocked, "kept as blocked for the record");
    assert.equal(h.store.queued("alice").length, 1, "not delivered");
    const note = h.humanInbox().find((m) => m.from_name === "system")!;
    assert.match(note.body, /limit 2.*NOT delivered/);
  });

  test("messages to the human are never blocked", () => {
    h = new Harness({ maxHops: 1 });
    const a = h.send("alice", "q");
    const r = sendMessage(h.store, h.cfg, { from: "alice", to: "human", body: "answer", replyTo: a });
    assert.ok(r.ok);
  });
});

describe("formatBatch", () => {
  test("header lines carry id, sender, thread and reply_to; preface comes first", () => {
    h = new Harness();
    const a = h.send("alice", "q");
    const b = h.send("alice", "follow-up", "bob", a);
    const text = formatBatch([h.msg(a), h.msg(b)], "NOTE");
    assert.ok(text.startsWith("NOTE\n\nYou have 2 new messages."));
    assert.match(text, new RegExp(`--- message id=${b} from=bob time=\\S+ thread=\\S+ reply_to=${a}\\nfollow-up`));
  });
});
