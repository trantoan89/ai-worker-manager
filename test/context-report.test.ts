import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { contextReport, parseWhen } from "../src/context-report.ts";
import type { TurnContextRow } from "../src/store.ts";
import { Harness } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

const turns = (h: Harness, worker: string) => h.store.turnContexts(0, Date.now() + 1, [worker]);

describe("turn context recording", () => {
  test("each turn's end context and kind are recorded: turn, /compact, auto-compact, self-started", async () => {
    // 41K after the first turn is over T2, so the second delivery compacts first, warm cache or not
    h = new Harness({ t1: 30_000, t2: 40_000 });
    h.initialTokens = 20_000;
    let n = 0;
    h.behaviors.set("alice", (s, text) => {
      if (text === "/compact") return s.compact(5_000);
      if (++n === 1) return s.turn({ during: () => s.apiCall(40_000) });
      s.turn({
        during: () => {
          s.hooks.onCompact("auto", 470_000, 12_000);
          s.tokens = 12_000;
        },
      });
    });
    h.start();
    const a = h.send("alice", "one");
    await h.until(() => h!.msg(a).status === "done", "one done");
    const b = h.send("alice", "two");
    await h.until(() => h!.msg(b).status === "done", "two done");
    const s = h.session("alice");
    s.turn(); // a turn the worker starts by itself (a background task finished)
    await h.until(() => turns(h!, "alice").length === 4, "four turns with a context size");
    const rows = turns(h, "alice");
    assert.deepEqual(
      rows.map((r) => [r.kind, r.context_tokens]),
      [
        ["turn", 41_000],
        ["compact", 5_000],
        ["auto-compact", 13_000],
        ["self", 14_000],
      ],
    );
    assert.deepEqual(
      rows.map((r) => [r.compact_pre, r.compact_post]),
      [
        [null, null],
        [null, null],
        [470_000, 12_000],
        [null, null],
      ],
      "only the auto-compact turn has the sizes around the compaction",
    );
    assert.ok(rows.every((r) => r.cost_usd === 0.25 && r.session_id === s.sessionId));
    assert.ok(rows.every((r) => r.start_time !== null && r.start_time <= r.time), "each turn's start is recorded");
    assert.ok(rows[0].start_time! < rows[1].start_time!);
    assert.equal(h.worker("alice").context_tokens, 14_000);
  });

  test("turnContexts filters by period and worker, and skips rows without a size", () => {
    h = new Harness();
    const add = (time: number, worker: string, context_tokens: number | null) =>
      h!.store.addUsage({
        time,
        worker,
        session_id: "s",
        cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        context_tokens,
      });
    add(100, "alice", 1);
    add(200, "alice", null);
    add(300, "alice", 3);
    add(300, "bob", 4);
    add(400, "alice", 5);
    const id = add(350, "alice", null);
    h.store.setUsageContext(id, 6);
    assert.deepEqual(
      h.store.turnContexts(150, 400, ["alice"]).map((r) => r.context_tokens),
      [3, 6],
    );
    assert.deepEqual(h.store.turnContexts(0, 1_000, ["bob"]).map((r) => r.context_tokens), [4]);
    assert.deepEqual(h.store.turnContexts(0, 1_000, []), []);
  });
});

describe("parseWhen", () => {
  const now = new Date(2026, 11, 6, 15, 30, 0).getTime();

  test("ages, names, times and dates, in local time", () => {
    assert.equal(parseWhen("30m", now), now - 30 * 60_000);
    assert.equal(parseWhen("6h", now), now - 6 * 3600_000);
    assert.equal(parseWhen("2d", now), now - 2 * 86_400_000);
    assert.equal(parseWhen("1w", now), now - 7 * 86_400_000);
    assert.equal(parseWhen("1.5h", now), now - 90 * 60_000);
    assert.equal(parseWhen("now", now), now);
    assert.equal(parseWhen("today", now), new Date(2026, 11, 6).getTime());
    assert.equal(parseWhen("yesterday", now), new Date(2026, 11, 5).getTime());
    assert.equal(parseWhen("9:05", now), new Date(2026, 11, 6, 9, 5).getTime());
    assert.equal(parseWhen("2026-12-01", now), new Date(2026, 11, 1).getTime());
    assert.equal(parseWhen("2026-12-01 14:00", now), new Date(2026, 11, 1, 14, 0).getTime());
    assert.equal(parseWhen("2026-12-01T14:00:30", now), new Date(2026, 11, 1, 14, 0, 30).getTime());
  });

  test("anything else is unreadable", () => {
    for (const s of ["", "soon", "5", "5x", "25:00", "2026-02-30", "2026-13-01", "12/01/2026"]) {
      assert.equal(parseWhen(s, now), null, s);
    }
  });
});

describe("contextReport", () => {
  const limits = { t1: 50_000, t2: 80_000, turnHeadroom: 30_000 };
  const t0 = new Date(2026, 11, 6, 10, 0, 0).getTime();
  const row = (min: number, worker: string, context_tokens: number, kind: TurnContextRow["kind"] = "turn", session_id = "s1"): TurnContextRow => ({
    time: t0 + min * 60_000,
    start_time: null,
    worker,
    session_id,
    kind,
    context_tokens,
    cost_usd: 0.5,
    compact_pre: null,
    compact_post: null,
  });
  const rows = [
    row(1, "alice", 20_000),
    row(2, "alice", 55_000),
    row(3, "alice", 90_000),
    row(4, "alice", 10_000, "compact"),
    row(5, "alice", 12_000, "turn", "s2"),
  ];
  const opts = { since: t0, until: t0 + 3600_000, now: t0 + 3600_000, workers: ["alice", "bob"] };
  const plain = (lines: string[]) => lines.map(stripVTControlCharacters);

  test("one line per turn, with the change since the previous turn and a bar", () => {
    const out = plain(contextReport(rows, limits, opts));
    assert.match(out[0], /2026-12-06 10:00 to now$/);
    assert.match(out.find((l) => l.startsWith("alice"))!, /5 turns {2}last 12K {2}avg 37K {2}peak 90K {2}compactions 1 {2}\$2\.50/);
    const turn = (min: number) => out.find((l) => l.includes(`12-06 10:0${min}:00`))!;
    assert.match(turn(1), /turn +20K +\$0\.50 +█+ +┆ +┆$/, "no change on the first turn; markers past the bar");
    assert.match(turn(2), /turn +55K +\+35K +\$0\.50 +█+ +┆$/);
    assert.match(turn(3), /turn +90K +\+35K +\$0\.50 +█+$/, "the bar covers both markers");
    assert.match(turn(4), /compact +10K +-80K /);
    assert.match(turn(5), /turn +12K +new /, "a new session is not a change");
    assert.equal(out[out.length - 1], "no turns in this period: bob");
  });

  test("BEGIN and END of each turn, and how long it ran; old rows have only an END", () => {
    const at = (min: number, sec: number) => t0 + min * 60_000 + sec * 1000;
    const out = plain(
      contextReport(
        [
          { ...row(1, "alice", 20_000), start_time: at(0, 52) },
          { ...row(9, "alice", 30_000), start_time: at(6, 55) },
          { ...row(80, "alice", 40_000), start_time: at(10, 0) },
          row(81, "alice", 41_000),
        ],
        limits,
        opts,
      ),
    );
    assert.match(out.find((l) => l.includes("12-06 10:00:52"))!, /^ {2}12-06 10:00:52 +10:01:00 +8s +turn +20K/);
    assert.match(out.find((l) => l.includes("12-06 10:06:55"))!, /^ {2}12-06 10:06:55 +10:09:00 +2m05s +turn +30K/);
    assert.match(out.find((l) => l.includes("12-06 10:10:00"))!, /^ {2}12-06 10:10:00 +11:20:00 +1h10m +turn +40K/);
    assert.match(out.find((l) => l.includes("11:21:00"))!, /^ {2}- +12-06 11:21:00 +- +turn +41K/);
    const late = { ...row(0, "alice", 1_000), time: new Date(2026, 11, 7, 0, 1, 0).getTime(), start_time: new Date(2026, 11, 6, 23, 59, 0).getTime() };
    assert.match(plain(contextReport([late], limits, opts)).find((l) => l.includes("23:59"))!, /12-06 23:59:00 +12-07 00:01:00 +2m00s/, "END has its day when it differs");
  });

  test("the bar scale is T2 + turn headroom, or the peak when that is higher", () => {
    const out = plain(contextReport(rows, limits, opts));
    assert.match(out[1], /bar scale 0-110K$/);
    const bar90 = /█+/.exec(out.find((l) => l.includes("10:03:00"))!)![0].length;
    assert.equal(bar90, Math.round((90 / 110) * 40));
    assert.match(plain(contextReport([row(1, "alice", 200_000)], limits, opts))[1], /bar scale 0-200K$/);
  });

  test("--summary: one row per worker, workers without turns included", () => {
    const out = plain(contextReport(rows, limits, { ...opts, summary: true }));
    const alice = out.find((l) => l.startsWith("alice"))!;
    assert.match(alice, /^alice +5 +12K +37K +90K +1 +\$2\.50 +█+$/);
    assert.match(out.find((l) => l.startsWith("bob"))!, /^bob +0 +- +- +- +- +-$/);
    assert.ok(!out.some((l) => l.includes("10:01:00")));
  });

  test("auto-compactions are counted separately", () => {
    const out = plain(contextReport([row(1, "alice", 70_000), row(2, "alice", 20_000, "auto-compact")], limits, opts));
    assert.match(out.find((l) => l.startsWith("alice"))!, /compactions 1 \(1 auto\)/);
  });

  test("an auto-compact turn shows the size just before and after the compaction", () => {
    const auto = (min: number, pre: number, post: number | null) => ({ ...row(min, "alice", 60_000, "auto-compact"), compact_pre: pre, compact_post: post });
    const out = plain(contextReport([row(1, "alice", 70_000), auto(2, 467_000, 45_000), auto(3, 467_000, null)], limits, opts));
    assert.match(out.find((l) => l.includes("10:02:00"))!, /auto-compact 467K→45K +60K +-10K /);
    assert.match(out.find((l) => l.includes("10:03:00"))!, /auto-compact 467K→\? +60K /, "post size unknown");
    assert.match(out.find((l) => l.includes("10:01:00"))!, /turn +70K /);
  });

  test("no rows: says why", () => {
    const out = plain(contextReport([], limits, opts));
    assert.equal(out.length, 2);
    assert.match(out[1], /No turns with a recorded context size/);
  });
});
