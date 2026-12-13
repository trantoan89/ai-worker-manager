import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import { Harness } from "./harness.ts";
import { sendMessage } from "../src/messages.ts";
import { dueText, parseAt, parseIn } from "../src/schedule.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

const due = (r: ReturnType<typeof parseAt>) => ("due" in r ? r.due : r.error);

describe("parseIn / parseAt", () => {
  const now = new Date(2026, 11, 13, 15, 30, 0).getTime();

  test("delays", () => {
    assert.equal(due(parseIn("90s", now)), now + 90_000);
    assert.equal(due(parseIn("30m", now)), now + 30 * 60_000);
    assert.equal(due(parseIn("1.5h", now)), now + 90 * 60_000);
    assert.equal(due(parseIn("1h30m", now)), now + 90 * 60_000);
    assert.equal(due(parseIn("1h 30m", now)), now + 90 * 60_000);
    assert.equal(due(parseIn("2d", now)), now + 2 * 86_400_000);
    assert.equal(due(parseIn(" 1W ", now)), now + 7 * 86_400_000);
    for (const s of ["", "30", "0m", "30x", "m", "1h30", "-5m", "in 5m"]) assert.ok("error" in parseIn(s, now), s);
  });

  test("times ahead, in local time", () => {
    assert.equal(due(parseAt("16:00", now)), new Date(2026, 11, 13, 16, 0).getTime(), "later today");
    assert.equal(due(parseAt("9:05", now)), new Date(2026, 11, 14, 9, 5).getTime(), "passed today: tomorrow");
    assert.equal(due(parseAt("15:30", now)), new Date(2026, 11, 14, 15, 30).getTime(), "now: tomorrow");
    assert.equal(due(parseAt("tomorrow 16:00", now)), new Date(2026, 11, 14, 16, 0).getTime());
    assert.equal(due(parseAt("Tomorrow  9:00", now)), new Date(2026, 11, 14, 9, 0).getTime());
    assert.equal(due(parseAt("2026-12-24 09:00", now)), new Date(2026, 11, 24, 9, 0).getTime());
    assert.equal(due(parseAt("2026-12-24T09:00:30", now)), new Date(2026, 11, 24, 9, 0, 30).getTime());
    // across a month and year end
    const nye = new Date(2026, 11, 31, 23, 0).getTime();
    assert.equal(due(parseAt("8:00", nye)), new Date(2027, 0, 1, 8, 0).getTime());
  });

  test("past, date-only and unreadable times are refused", () => {
    assert.match(String(due(parseAt("2026-12-01 09:00", now))), /in the past/);
    assert.match(String(due(parseAt("2026-12-24", now))), /add the time/);
    for (const s of ["", "soon", "25:00", "9", "2026-02-30 09:00", "today 9:00", "30m"]) assert.ok("error" in parseAt(s, now), s);
  });

  test("dueText", () => {
    assert.equal(dueText(new Date(2026, 11, 14, 9, 0).getTime(), now), "2026-12-14 09:00 (in 17h30m)");
    assert.equal(dueText(now - 60_000, now), "2026-12-13 15:29 (1m00s overdue)");
  });
});

describe("scheduled messages", () => {
  const schedule = (to: string, body: string, inMs: number, from = "human") => {
    const r = sendMessage(h!.store, h!.cfg, { from, to, body, due: Date.now() + inMs });
    if (!r.ok) throw new Error(r.error);
    return r.id;
  };

  test("wait until their time, then arrive as new mail", async () => {
    h = new Harness().start();
    const id = schedule("alice", "later", 300);
    const m = h.msg(id);
    assert.equal(m.status, "scheduled");
    assert.ok(m.due! > m.time);
    await sleep(150);
    assert.equal(h.msg(id).status, "scheduled", "not before its time");
    assert.equal(h.sessionsOf("alice").length, 0, "alice was not opened");
    await h.until(() => h!.msg(id).status === "done", "delivered");
    const s = h.session("alice");
    assert.match(s.sent[0], new RegExp(`--- message id=${id} from=human`));
    assert.ok(h.msg(id).time >= m.due!, "time is when it was sent");
    assert.equal(h.events("scheduled-due", "alice").length, 1);
  });

  test("a due time already past is sent at once; due times the daemon missed are sent when it starts", async () => {
    h = new Harness();
    const now = sendMessage(h.store, h.cfg, { from: "human", to: "alice", body: "now", due: Date.now() - 1 });
    assert.ok(now.ok && h.msg(now.id).status === "queued");
    const missed = schedule("bob", "missed", 20);
    await sleep(50);
    h.start();
    await h.until(() => h!.msg(missed).status === "done", "missed one delivered");
  });

  test("a cancelled message is never sent", async () => {
    h = new Harness().start();
    const id = schedule("alice", "never", 100);
    assert.ok(h.store.cancelScheduled(id));
    assert.equal(h.store.cancelScheduled(id), false, "only once");
    await sleep(250);
    assert.equal(h.msg(id).status, "cancelled");
    assert.equal(h.sessionsOf("alice").length, 0);
    assert.deepEqual(h.store.scheduled(), []);
  });

  test("a reminder for the human is printed and notified at its time, not when written", async () => {
    h = new Harness().start();
    const id = schedule("human", "stand-up", 200);
    await sleep(100);
    assert.equal(h.notifications.length, 0);
    assert.equal(h.humanInbox().length, 0);
    await h.until(() => h!.notifications.some((n) => n.id === id), "notified");
    assert.deepEqual(h.humanInbox().map((m) => m.id), [id]);
  });

  test("the recipient, reply-to and hop budget are checked when it is written", () => {
    h = new Harness({ maxHops: 1 });
    const bad = sendMessage(h.store, h.cfg, { from: "human", to: "nobody", body: "x", due: Date.now() + 60_000 });
    assert.ok(!bad.ok && /unknown recipient/.test(bad.error));
    const first = h.send("alice", "one");
    const over = sendMessage(h.store, h.cfg, { from: "human", to: "alice", body: "two", replyTo: first, due: Date.now() + 60_000 });
    assert.ok(!over.ok && /message budget/.test(over.error));
  });

  test("a pool message is assigned to a member once due", async () => {
    h = new Harness({}, ["coder*2"]).start();
    const id = schedule("coder", "task", 100);
    await h.until(() => h!.msg(id).status === "done", "delivered");
    assert.equal(h.msg(id).pool, "coder");
    assert.match(h.msg(id).to_name, /^coder-[12]$/);
  });

  test("shutdown mode waits for work still scheduled for a worker, not for a reminder to the human", async () => {
    const calls: number[] = [];
    h = new Harness({ cacheTtlSec: 0.05 }, ["alice", "bob"], { shutdownComputer: async () => void calls.push(Date.now()) });
    h.store.setMeta("shutdown_mode", "1");
    h.start();
    schedule("human", "reminder", 60_000);
    const later = schedule("bob", "later work", 400);
    h.send("alice", "work");
    await h.until(() => h!.worker("alice").state === "CLOSED" && h!.events("close", "alice").length > 0, "alice done");
    await sleep(100);
    assert.equal(calls.length, 0, "bob's scheduled work keeps it on");
    await h.until(() => calls.length === 1, "shutdown after bob's work", 5_000);
    assert.equal(h.msg(later).status, "done");
    assert.equal(h.store.scheduled().length, 1, "the human's reminder is still scheduled");
  });
});
