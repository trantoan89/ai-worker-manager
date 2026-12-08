import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { parseGoal, type WorkerGoal } from "../src/goal.ts";
import { sendGoal } from "../src/messages.ts";
import { answer, Harness, type Behavior, type FakeSession } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

const COND = "npm test exits 0";

/**
 * Like Claude Code (probe t10): "/goal <c>" sets the goal and runs one turn in
 * which the evaluator checks it at each stop (`checks`: false = not met yet);
 * "/goal clear" clears it without an API call. Other prompts go to `other`.
 */
function goalRun(checks: boolean[], opts: { delayMs?: number; other?: Behavior } = {}): Behavior {
  return (s, text) => {
    if (text === "/goal clear") {
      s.goalStatus({ condition: COND, met: true, sentinel: true });
      return s.turn({ text: `Goal cleared: ${COND}` });
    }
    if (!text.startsWith("/goal ")) return (opts.other ?? answer)(s, text);
    const condition = text.slice("/goal ".length);
    s.turn({
      delayMs: opts.delayMs,
      text: checks.at(-1) ? "Done: the tests pass." : "I cannot fix the flaky test without access to the CI logs.",
      during: () => {
        s.goalStatus({ condition, met: false, sentinel: true });
        checks.forEach((met, i) =>
          s.goalStatus({ condition, met, reason: met ? "npm test exited 0" : `check ${i + 1}: 2 tests fail`, ...(met ? { iterations: i + 1 } : {}) }),
        );
      },
    });
  };
}

const goalOf = (name: string) => parseGoal(h!.worker(name).goal);
const goal = (to: string, condition = COND, from = "human") => {
  const r = sendGoal(h!.store, h!.cfg, { from, to, condition });
  if (!r.ok) throw new Error(r.error);
  h!.manager.kick();
  return r.id;
};
const reports = () => h!.humanInbox().filter((m) => m.from_name === "alice");

describe("goals (awm goal, DESIGN.md §18)", () => {
  test("sent alone as a bare /goal, after the mail queued before it; met: reported to the setter, no auto-reply", async () => {
    h = new Harness({}, ["alice"]);
    h.behaviors.set("alice", goalRun([false, true]));
    const m1 = h.send("alice", "first");
    const g = goal("alice");
    const m2 = h.send("alice", "second");
    h.start();
    await h.until(() => h!.msg(m2).status === "done", "all delivered");
    await h.until(() => reports().length === 1, "the goal report");
    const sent = h.session("alice").sent;
    assert.equal(sent.length, 3);
    assert.match(sent[0], new RegExp(`id=${m1}`));
    assert.doesNotMatch(sent[0], /second/);
    assert.equal(sent[1], `/goal ${COND}`);
    assert.match(sent[2], new RegExp(`id=${m2}`));
    assert.equal(h.msg(g).status, "done");
    assert.equal(goalOf("alice"), null);
    const report = reports().find((m) => m.reply_to === g)!;
    assert.match(report.body, /alice met its goal after 2 check\(s\)/);
    assert.match(report.body, /Last check: npm test exited 0/);
    assert.match(report.body, /Done: the tests pass\./);
    assert.ok(!reports().some((m) => m.reply_to === g && /Forwarded by/.test(m.body)), "the goal gets no auto-reply");
    assert.equal(h.events("goal-met", "alice").length, 1);
  });

  test("stopped short: reported, the goal stays; the next message continues it until met", async () => {
    h = new Harness({}, ["alice"]);
    h.behaviors.set(
      "alice",
      goalRun([false], {
        other: (s: FakeSession) =>
          s.turn({ during: () => s.goalStatus({ condition: COND, met: true, reason: "npm test exited 0", iterations: 2 }), text: "Fixed." }),
      }),
    );
    h.start();
    const g = goal("alice");
    await h.until(() => reports().length === 1, "stopped report");
    const stopped = reports()[0];
    assert.equal(stopped.reply_to, g);
    assert.match(stopped.body, /ended its turn before its goal was met/);
    assert.match(stopped.body, /Last check: check 1: 2 tests fail/);
    assert.match(stopped.body, /without access to the CI logs/);
    assert.match(stopped.body, /awm goal alice --clear/);
    const kept = goalOf("alice")!;
    assert.equal(kept.condition, COND);
    assert.ok(kept.stoppedAt);
    assert.equal(kept.reason, "check 1: 2 tests fail");
    assert.equal(h.msg(g).status, "done", "the /goal ran: not sent again");

    h.send("alice", "the CI logs are in ci.log", "human", stopped.id);
    await h.until(() => goalOf("alice") === null, "goal met");
    await h.until(() => reports().some((m) => /met its goal/.test(m.body)), "met report");
    assert.equal(h.session("alice").sent.filter((t) => t.startsWith("/goal")).length, 1);
  });

  test("a goal's turn may run up to goalTimeoutSec instead of busyTimeoutSec", async () => {
    h = new Harness({ busyTimeoutSec: 0.05, goalTimeoutSec: 0.4 }, ["alice"]);
    h.behaviors.set("alice", goalRun([true], { delayMs: 200 }));
    h.start();
    goal("alice");
    await h.until(() => reports().some((m) => /met its goal/.test(m.body)), "met");
    assert.equal(h.session("alice").interrupts, 0);

    h.behaviors.set("alice", goalRun([false], { delayMs: 5_000 }));
    const g = goal("alice");
    await h.until(() => h!.session("alice").interrupts === 1, "interrupted");
    await h.until(() => reports().some((m) => m.reply_to === g), "stopped report");
    assert.equal(h.msg(g).status, "done", "not sent again after the interrupt");
    assert.ok(h.humanInbox().some((m) => m.from_name === "system" && /exceeded goalTimeoutSec/.test(m.body)));
    assert.ok(goalOf("alice"), "the goal stays set");
  });

  test("the daily budget interrupts a goal's turn", async () => {
    h = new Harness({ dailyBudgetUsd: 0.25 }, ["alice", "bob"]);
    h.behaviors.set("alice", goalRun([false], { delayMs: 5_000 }));
    goal("alice");
    h.send("bob", "quick one");
    h.start();
    await h.until(() => h!.sessionsOf("alice")[0]?.interrupts === 1, "interrupted at the budget");
    assert.ok(h.humanInbox().some((m) => /working toward its goal when the daily budget was reached/.test(m.body)));
  });

  test("--clear sends /goal clear and forgets the goal, without a report", async () => {
    h = new Harness({}, ["alice"]);
    h.behaviors.set("alice", goalRun([false]));
    h.start();
    goal("alice");
    await h.until(() => reports().length === 1, "stopped");
    const c = goal("alice", "clear");
    await h.until(() => goalOf("alice") === null, "cleared");
    assert.equal(h.msg(c).status, "done");
    assert.equal(h.session("alice").sent.at(-1), "/goal clear");
    assert.equal(reports().length, 1, "no report for a clear");
    assert.equal(h.events("goal-cleared", "alice").length, 1);
  });

  test("a goal Claude Code does not set is reported as not set", async () => {
    h = new Harness({}, ["alice"]);
    h.behaviors.set("alice", (s, text) => s.turn({ text: text.startsWith("/goal") ? "Goal condition is limited to 4000 characters" : "ok" }));
    h.start();
    const g = goal("alice");
    await h.until(() => reports().length === 1, "report");
    assert.equal(reports()[0].reply_to, g);
    assert.match(reports()[0].body, /the goal for alice was not set/);
    assert.match(reports()[0].body, /limited to 4000 characters/);
    assert.equal(goalOf("alice"), null);
  });

  test("reports go to the worker that set the goal", async () => {
    h = new Harness({}, ["alice", "bob"]);
    h.behaviors.set("alice", goalRun([true]));
    h.start();
    const g = goal("alice", COND, "bob");
    await h.until(() => !!h!.sessionsOf("bob")[0]?.sent.some((t) => /met its goal/.test(t)), "bob told");
    assert.equal(h.store.log({ thread: h.msg(g).thread_id, limit: 10 }).length, 2);
    assert.equal(reports().length, 0);
  });

  test("a new session (transcript lost) gets its goal again, after the mail that opened it", async () => {
    h = new Harness({}, ["alice"]);
    const tracked: WorkerGoal = { condition: COND, from: "human", msgId: null, setAt: Date.now() - 60_000 };
    h.store.updateWorker("alice", { session_id: "00000000-0000-0000-0000-000000000000", goal: JSON.stringify(tracked) });
    h.behaviors.set("alice", goalRun([true]));
    h.start();
    const m = h.send("alice", "how is it going?");
    await h.until(() => reports().some((r) => /met its goal/.test(r.body)), "met");
    assert.equal(h.events("goal-requeued", "alice").length, 1);
    const sent = h.session("alice").sent;
    assert.equal(sent.length, 2);
    assert.match(sent[0], /could not be restored/);
    assert.match(sent[0], new RegExp(`id=${m}`));
    assert.equal(sent[1], `/goal ${COND}`);
    assert.equal(h.session("alice").options.resume, undefined);
  });

  test("a note for the session goes first, as a turn of its own, when a goal is next", async () => {
    h = new Harness({}, ["alice"]);
    h.store.updateWorker("alice", { session_id: "00000000-0000-0000-0000-000000000000" });
    h.behaviors.set("alice", goalRun([true]));
    h.start();
    const g = goal("alice");
    await h.until(() => reports().some((r) => /met its goal/.test(r.body)), "met");
    const sent = h.session("alice").sent;
    assert.equal(sent.length, 2);
    assert.match(sent[0], /could not be restored/);
    assert.match(sent[0], /A goal is set for you right after this/);
    assert.equal(sent[1], `/goal ${COND}`);
    assert.equal(h.msg(g).status, "done");
  });

  test("a goal set in the session (while attached) is found when it resumes", async () => {
    h = new Harness({}, ["alice"]);
    const sid = "11111111-1111-1111-1111-111111111111";
    h.store.updateWorker("alice", { session_id: sid });
    h.appendTranscript(sid, {
      type: "attachment",
      timestamp: new Date().toISOString(),
      attachment: { type: "goal_status", condition: "docs build", met: false, sentinel: true },
    });
    h.start();
    h.send("alice", "status?");
    await h.until(() => h!.events("goal-found", "alice").length === 1, "found");
    assert.equal(goalOf("alice")?.condition, "docs build");
    assert.equal(goalOf("alice")?.from, "human");
    // That turn ended with the goal unmet: reported like any stop.
    await h.until(() => reports().some((m) => /ended its turn before its goal was met/.test(m.body)), "stopped report");
  });

  test("sendGoal: workers and pools only; a clear names a worker", () => {
    h = new Harness({}, ["alice", "coder*2"]);
    const send = (to: string, condition = COND, from = "human") => sendGoal(h!.store, h!.cfg, { from, to, condition });
    assert.ok(send("alice").ok);
    assert.ok(send("coder").ok);
    assert.match((send("human") as { error: string }).error, /a goal goes to a worker or pool/);
    assert.match((send("coder", "clear") as { error: string }).error, /clear a goal of a worker/);
    assert.match((send("alice", COND, "alice") as { error: string }).error, /its own goal/);
    assert.match((send("alice", "  ") as { error: string }).error, /empty/);
    const r = send("alice", "line one\n  line two");
    assert.ok(r.ok);
    assert.equal(h.msg(r.id).body, "line one line two");
    assert.equal(h.msg(r.id).kind, "goal");
  });
});
