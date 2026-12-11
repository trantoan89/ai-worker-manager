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
import type { CostDay } from "./store.ts";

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

export const COST_LEGEND = [
  "CACHED INPUT  context read back from the prompt cache; each API call in a turn reads it again",
  "NEW INPUT     input that was not cached: written to the cache (1.25x the input price) or sent uncached",
  "OUTPUT        what the model wrote: text, tool calls, thinking",
  "KEEP-WARM     cache refreshes while the worker rested: how many, and their cost",
  "OTHER         the rest of COST: subagents and helper calls; the columns before it count the worker's own loop only",
  "Token columns show tokens, then their cost at list prices for the worker's model as configured now. COST is what the SDK reported.",
];

/**
 * The `awm cost` table, a total that adds the columns up, and the legend.
 * `modelOf`: the worker's model in the config (undefined for a worker no longer in it).
 */
export function costReport(data: CostDay[], modelOf: (worker: string) => string | undefined): string[] {
  const warm = data.some((d) => d.refreshes > 0);
  const head = ["DAY", "WORKER", "TURNS", "CACHED INPUT", "NEW INPUT", "OUTPUT", ...(warm ? ["KEEP-WARM"] : []), "OTHER", "COST"];
  // The empty last column lets COST be right-aligned too (tableLines leaves the last column unpadded).
  const rows: Cell[][] = [[...head.map((h): Cell => [h, "bold"]), ""]];
  const t = { cost: 0, warm: 0, cached: 0, fresh: 0, output: 0, other: 0, unsplit: 0 };
  const unpriced = new Set<string>();
  for (const d of data) {
    const model = modelOf(d.worker);
    const price = priceOf(model);
    const s = price && splitCost(d, price);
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
      "",
    ]);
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
    "",
    ...COST_LEGEND.map((l) => paint("gray", l)),
  ];
}
