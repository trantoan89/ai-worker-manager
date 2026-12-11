/**
 * `awm cost`: spend per day and worker, split into what it paid for.
 *
 * COST is what the SDK reported (DESIGN.md §14, Cost). The result's `usage`, which
 * the token columns come from, covers the worker's own loop only; subagents and
 * helper calls on other models are in COST but not in those tokens, so they end
 * up in OTHER.
 */
import { paint, tableLines, usd, type Cell } from "./format.ts";
import { CACHE_WRITE_FACTOR, priceOf, type Price } from "./keepwarm.ts";
import type { CostDay, KeptWarmDay } from "./store.ts";

/** A token count: 677K, 2.4M, 219M. */
export function tok(n: number): string {
  if (n < 1e6) return `${Math.round(n / 1000)}K`;
  if (n < 1e7) return `${(n / 1e6).toFixed(1)}M`;
  return `${Math.round(n / 1e6)}M`;
}

/** Dollars that may be negative ("-$0.40"); rounding noise shows as $0.00. */
const signedUsd = (n: number) => (n <= -0.005 ? `-${usd(-n)}` : usd(Math.max(0, n)));

export interface CostSplit {
  /** Cache reads. */
  cached: number;
  /** Cache writes and uncached input. */
  fresh: number;
  output: number;
  /** COST minus keep-warm and the three above. */
  other: number;
}

/** The turns' own tokens at list prices; OTHER is what is left of COST after them and keep-warm. */
export function splitCost(d: CostDay, p: Price): CostSplit {
  const cached = (d.cache_read_tokens * p.cacheRead) / 1e6;
  const fresh = (d.input_tokens * p.input + d.cache_write_tokens * p.input * CACHE_WRITE_FACTOR) / 1e6;
  const output = (d.output_tokens * p.output) / 1e6;
  return { cached, fresh, output, other: d.cost - d.warm_cost - cached - fresh - output };
}

/**
 * What keep-warm saved on turns it kept warm: writing the refreshed prefix again (a cold start)
 * instead of reading it. An upper bound: a cold start may still find shared parts cached.
 */
export const keptWarmSaving = (prefixTokens: number, p: Price) => (prefixTokens * (p.input * CACHE_WRITE_FACTOR - p.cacheRead)) / 1e6;

/**
 * How COST compares with what it would have been without keep-warm (no refreshes, the saved cold starts paid),
 * as a fraction: -0.23 is 23% lower.
 */
export function keepWarmChange(cost: number, warmCost: number, saved: number): number {
  const without = cost - warmCost + saved;
  return without > 0 ? (warmCost - saved) / without : 0;
}

/** "-23%", "+2%", "0%". */
const pct = (f: number) => {
  const n = Math.round(f * 100);
  return n === 0 ? "0%" : `${n > 0 ? "+" : "-"}${Math.abs(n)}%`;
};

export const COST_LEGEND = [
  "CACHED INPUT  context read back from the prompt cache; each API call in a turn reads it again",
  "NEW INPUT     input that was not cached: written to the cache (1.25x the input price) or sent uncached",
  "OUTPUT        what the model wrote: text, tool calls, thinking",
  "KEEP-WARM     cache refreshes while the worker rested: how many, and their cost",
  "OTHER         the rest of COST: subagents and helper calls; the columns before it count the worker's own loop only",
  "SAVED         turns that started on a cache only keep-warm had kept alive, and what a cold start would have cost them more (at most);",
  "              in brackets, how COST compares with no keep-warm (no refreshes, those cold starts paid): -23% is 23% lower",
  "Token columns show tokens, then their cost at list prices for the worker's model as configured now. COST is what the SDK reported.",
];

/**
 * The `awm cost` table, a total that adds the columns up, and the legend.
 * `modelOf`: the worker's model in the config (undefined for a worker no longer in it).
 * `kept`: turns keep-warm saved a cold start; with any refreshes, they make a SAVED column after COST.
 */
export function costReport(data: CostDay[], modelOf: (worker: string) => string | undefined, kept: KeptWarmDay[] = []): string[] {
  const warm = data.some((d) => d.refreshes > 0);
  const keptBy = new Map(kept.map((k) => [`${k.day}\0${k.worker}`, k]));
  const head = ["DAY", "WORKER", "TURNS", "CACHED INPUT", "NEW INPUT", "OUTPUT", ...(warm ? ["KEEP-WARM"] : []), "OTHER", "COST", ...(warm ? ["SAVED"] : [])];
  // The empty last column lets COST be right-aligned too (tableLines leaves the last column unpadded).
  const rows: Cell[][] = [[...head.map((h): Cell => [h, "bold"]), ""]];
  const t = { cost: 0, warm: 0, cached: 0, fresh: 0, output: 0, other: 0, unsplit: 0, keptTurns: 0, saved: 0, warmPriced: 0, costPriced: 0 };
  const unpriced = new Set<string>();
  for (const d of data) {
    const model = modelOf(d.worker);
    const price = priceOf(model);
    const s = price && splitCost(d, price);
    const k = keptBy.get(`${d.day}\0${d.worker}`);
    const saved = k && price ? keptWarmSaving(k.prefix_tokens, price) : undefined;
    const part = (tokens: number, n: number | undefined): Cell => [`${tok(tokens)} ${n === undefined ? "?" : usd(n)}`, undefined];
    rows.push([
      d.day,
      d.worker,
      String(d.turns),
      part(d.cache_read_tokens, s?.cached),
      part(d.input_tokens + d.cache_write_tokens, s?.fresh),
      part(d.output_tokens, s?.output),
      ...(warm ? [d.refreshes ? `${d.refreshes}x ${usd(d.warm_cost)}` : "-"] : []),
      s ? signedUsd(s.other) : "?",
      [usd(d.cost), "bold"],
      ...(warm ? [savedCell(d, k, saved, price !== undefined)] : []),
      "",
    ]);
    t.keptTurns += k?.turns ?? 0;
    t.saved += saved ?? 0;
    // The summary's percentage: only the days and workers keep-warm ran for, with a price.
    if (price && (k || d.refreshes)) {
      t.warmPriced += d.warm_cost;
      t.costPriced += d.cost;
    }
    t.cost += d.cost;
    t.warm += d.warm_cost;
    if (s) {
      t.cached += s.cached;
      t.fresh += s.fresh;
      t.output += s.output;
      t.other += s.other;
    } else {
      t.unsplit += d.cost - d.warm_cost;
      unpriced.add(model ?? `${d.worker}: not in the config`);
    }
  }
  const right = head.map((_, i) => i).filter((i) => i >= 2);
  const parts = [
    `cached input ${usd(t.cached)}`,
    `new input ${usd(t.fresh)}`,
    `output ${usd(t.output)}`,
    ...(warm ? [`keep-warm ${usd(t.warm)}`] : []),
    `other ${signedUsd(t.other)}`,
    ...(unpriced.size ? [`not split ${usd(t.unsplit)} (no list price for ${[...unpriced].join(", ")})`] : []),
  ];
  return [
    ...tableLines(rows, right),
    "",
    `${paint("bold", `total ${usd(t.cost)}`)} = ${parts.join(" + ")}`,
    ...(warm
      ? [
          `keep-warm: spent ${usd(t.warm)}, saved up to ${usd(t.saved)} on ${t.keptTurns} turn${t.keptTurns === 1 ? "" : "s"} that would have started cold ` +
            `(net ${signedUsd(t.saved - t.warm)}: ${billChange(keepWarmChange(t.costPriced, t.warmPriced, t.saved))})`,
        ]
      : []),
    "",
    ...COST_LEGEND.filter((l) => warm || !/^(KEEP-WARM|SAVED) /.test(l)).map((l) => paint("gray", l)),
  ];
}

/** SAVED: turns kept warm, the saving, and how COST compares with no keep-warm. */
function savedCell(d: CostDay, k: KeptWarmDay | undefined, saved: number | undefined, priced: boolean): Cell {
  if (!k && !d.refreshes) return "-";
  if (!priced) return `${k?.turns ?? 0}x ?`;
  const change = keepWarmChange(d.cost, d.warm_cost, saved ?? 0);
  return [`${k?.turns ?? 0}x ${usd(saved ?? 0)} (${pct(change)})`, change < -0.005 ? "green" : change > 0.005 ? "yellow" : undefined];
}

/** The summary's wording of keepWarmChange. */
function billChange(f: number): string {
  const p = Math.abs(Math.round(f * 100));
  if (p === 0) return "COST about the same as without it";
  return f < 0 ? `COST up to ${p}% lower than without it, on the days it ran` : `COST ${p}% higher than without it, on the days it ran`;
}
