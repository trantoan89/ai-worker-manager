import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { costReport, splitCost, tok } from "../src/cost-report.ts";
import { priceOf } from "../src/keepwarm.ts";
import type { CostDay } from "../src/store.ts";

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
    assert.match(lines[0], /^DAY\s+WORKER\s+TURNS\s+CACHED INPUT\s+NEW INPUT\s+OUTPUT\s+KEEP-WARM\s+OTHER\s+COST$/);
    assert.match(lines[1], /coder\s+70\s+219M \$43\.78\s+2\.4M \$12\.05\s+677K \$13\.54\s+51x \$2\.04\s+\$4\.76\s+\$76\.17$/);
    assert.match(lines[2], /gone\s+70\s+219M \?\s+2\.4M \?\s+677K \?\s+-\s+\?\s+\$1\.00$/);
    const total = lines.find((l) => l.startsWith("total"));
    assert.equal(
      total,
      "total $77.17 = cached input $43.78 + new input $12.05 + output $13.54 + keep-warm $2.04 + other $4.76 + not split $1.00 (no list price for gone: not in the config)",
    );
    assert.ok(lines.some((l) => l.startsWith("OTHER ")), "legend");
  });

  test("no KEEP-WARM column without refreshes; a negative OTHER keeps its sign", () => {
    const cheap: CostDay = { ...coder, cost: 60, warm_cost: 0, refreshes: 0 };
    const lines = costReport([cheap], () => "claude-opus-5-5").map((l) => stripVTControlCharacters(l));
    assert.ok(!lines[0].includes("KEEP-WARM"));
    assert.match(lines[1], /\$13\.54\s+-\$9\.37\s+\$60\.00$/);
  });
});
