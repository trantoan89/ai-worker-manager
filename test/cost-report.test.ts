import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { costReport, keepWarmChange, splitCost, tok } from "../src/cost-report.ts";
import { priceOf } from "../src/keepwarm.ts";
import type { CostDay, UsageRow } from "../src/store.ts";
import { Harness } from "./harness.ts";

// A busy Opus 5.5 worker's day: mostly cache reads, with a few keep-warm refreshes.
const coder: CostDay = {
  day: "2026-12-11",
  worker: "coder",
  cost: 76.17,
  turns: 70,
  input_tokens: 0,
  cache_read_tokens: 218_900_000,
  cache_write_tokens: 2_410_000,
  output_tokens: 677_000,
  warm_cost: 2.04,
  refreshes: 51,
};

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

describe("awm cost report", () => {
  test("token counts: K below a million, then M", () => {
    assert.deepEqual([tok(0), tok(677_000), tok(2_410_000), tok(218_900_000)], ["0K", "677K", "2.4M", "219M"]);
  });

  test("COST is split by list prices, and OTHER is the rest after keep-warm", () => {
    const s = splitCost(coder, priceOf("claude-opus-5-5")!);
    near(s.cached, 218.9 * 0.2);
    near(s.fresh, 2.41 * 4 * 1.25);
    near(s.output, 0.677 * 20);
    near(s.other, 76.17 - 2.04 - s.cached - s.fresh - s.output);
    // Uncached input is priced at the plain input rate.
    near(splitCost({ ...coder, input_tokens: 1_000_000, cache_write_tokens: 0 }, priceOf("claude-sonnet-5-5")!).fresh, 2);
  });

  test("each row shows tokens and dollars; the total adds the columns up; an unpriced worker is not split", () => {
    const gone: CostDay = { ...coder, worker: "gone", cost: 1, warm_cost: 0, refreshes: 0 };
    const lines = costReport([coder, gone], (w) => (w === "coder" ? "claude-opus-5-5" : undefined)).map((l) => stripVTControlCharacters(l));
    assert.match(lines[0], /^DAY\s+WORKER\s+TURNS\s+CACHED INPUT\s+NEW INPUT\s+OUTPUT\s+KEEP-WARM\s+OTHER\s+COST\s+SAVED$/);
    assert.match(lines[1], /coder\s+70\s+219M \$43\.78\s+2\.4M \$12\.05\s+677K \$13\.54\s+51x \$2\.04\s+\$4\.76\s+\$76\.17\s+0x \$0\.00 \(\+3%\)$/);
    assert.match(lines[2], /gone\s+70\s+219M \?\s+2\.4M \?\s+677K \?\s+-\s+\?\s+\$1\.00\s+-$/);
    const total = lines.find((l) => l.startsWith("total"));
    assert.equal(
      total,
      "total $77.17 = cached input $43.78 + new input $12.05 + output $13.54 + keep-warm $2.04 + other $4.76 + not split $1.00 (no list price for gone: not in the config)",
    );
    assert.ok(lines.some((l) => l.startsWith("OTHER ")), "legend");
  });

  test("SAVED: the refreshed prefix written again on a cold start instead of read; the keep-warm line nets it against the refreshes", () => {
    const kept = [{ day: coder.day, worker: "coder", turns: 46, prefix_tokens: 10_000_000 }];
    // A day without keep-warm does not water down the summary's percentage.
    const before: CostDay = { ...coder, day: "2026-12-09", cost: 500, warm_cost: 0, refreshes: 0 };
    const lines = costReport([coder, before], () => "claude-opus-5-5", kept).map((l) => stripVTControlCharacters(l));
    // 10M x ($4 x 1.25 - $0.20) per million
    // Without keep-warm: 76.17 - 2.04 + 48 = 122.13; COST is 45.96 lower, 38%.
    assert.match(lines[1], /\$76\.17\s+46x \$48\.00 \(-38%\)$/);
    assert.ok(
      lines.includes("keep-warm: spent $2.04, saved up to $48.00 on 46 turns that would have started cold (net $45.96: COST up to 38% lower than without it, on the days it ran)"),
      lines.join("\n"),
    );
    assert.ok(lines.some((l) => l.startsWith("SAVED ")), "legend");
  });

  test("the change against no keep-warm: negative when it saved more than it cost", () => {
    near(keepWarmChange(81.93, 2.13, 26.79), (2.13 - 26.79) / (81.93 - 2.13 + 26.79));
    assert.ok(keepWarmChange(10, 1, 0) > 0, "refreshes nobody used make COST higher");
    assert.equal(keepWarmChange(0, 0, 0), 0);
  });

  test("no KEEP-WARM column without refreshes; a negative OTHER keeps its sign", () => {
    const cheap: CostDay = { ...coder, cost: 60, warm_cost: 0, refreshes: 0 };
    const lines = costReport([cheap], () => "claude-opus-5-5").map((l) => stripVTControlCharacters(l));
    assert.ok(!lines[0].includes("KEEP-WARM") && !lines[0].includes("SAVED"));
    assert.ok(!lines.some((l) => l.startsWith("keep-warm") || l.startsWith("SAVED ")));
    assert.match(lines[1], /\$13\.54\s+-\$9\.37\s+\$60\.00$/);
  });
});

describe("turns keep-warm saved a cold start", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  test("only a turn after the cache would have expired, within the TTL of a refresh made since the previous turn", () => {
    h = new Harness();
    const ttl = 300_000;
    const t0 = Date.now() - 3 * 3_600_000;
    const row = (worker: string, kind: "turn" | "keep-warm", start: number, prefix = 0): UsageRow => ({
      time: kind === "keep-warm" ? start + 1_000 : start + 60_000,
      start_time: start,
      worker,
      session_id: null,
      cost_usd: 0.1,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: prefix,
      cache_write_tokens: 0,
      kind,
    });
    const end = (s: number) => s + 60_000;
    const add = (r: UsageRow) => h!.store.addUsage(r);
    // alice: turn; refreshes at +4.5 and +9 min; next turn 3 min after the last refresh: kept warm.
    add(row("alice", "turn", t0));
    add(row("alice", "keep-warm", end(t0) + 270_000, 100_000));
    add(row("alice", "keep-warm", end(t0) + 540_000, 120_000));
    const t1 = end(t0) + 720_000;
    add(row("alice", "turn", t1));
    // A turn 2 min after the previous one: warm anyway, even though nothing was refreshed.
    add(row("alice", "turn", end(t1) + 120_000));
    // bob: the refresh chain stopped; the turn starts 6 min after the last refresh: cold.
    add(row("bob", "turn", t0));
    add(row("bob", "keep-warm", end(t0) + 270_000, 50_000));
    add(row("bob", "turn", end(t0) + 270_000 + 360_000));
    // carol: no refresh at all after a long gap: cold.
    add(row("carol", "turn", t0));
    add(row("carol", "turn", end(t0) + 3_600_000));
    const kept = h.store.keptWarmByDay(2, ttl);
    assert.equal(kept.reduce((n, k) => n + k.turns, 0), 1);
    assert.equal(kept[0].worker, "alice");
    assert.equal(kept[0].prefix_tokens, 120_000, "the last refresh's prefix");
  });
});
