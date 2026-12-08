/**
 * `awm context`: the context size at the end of each turn, per worker, over a
 * period (DESIGN.md §14). Sizes come from usage.context_tokens.
 */
import type { Config } from "./config.ts";
import { ktok, paint, tableLines, usd, type Cell, type Style } from "./format.ts";
import { startOfToday, type TurnContextRow } from "./store.ts";

const MINUTE = 60_000;
const UNIT: Record<string, number> = { m: MINUTE, h: 60 * MINUTE, d: 1440 * MINUTE, w: 7 * 1440 * MINUTE };
const BAR_WIDTH = 40;

/**
 * A point in time, in local time: an age ("30m", "6h", "2d", "1w"), "now",
 * "today", "yesterday", a time today ("14:00"), a day ("2026-12-05") or a day
 * and time ("2026-12-05 14:00", "2026-12-05T14:00:30"). Null if unreadable.
 */
export function parseWhen(text: string, now = Date.now()): number | null {
  const s = text.trim().toLowerCase();
  if (s === "now") return now;
  if (s === "today") return startOfToday(now);
  if (s === "yesterday") return startOfToday(startOfToday(now) - 1);
  let m = /^(\d+(?:\.\d+)?)\s*([mhdw])$/.exec(s);
  if (m) return now - Number(m[1]) * UNIT[m[2]];
  m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    return valid(d, Number(m[1]), Number(m[2]));
  }
  m = /^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const [y, mo, day, h, mi, sec] = m.slice(1).map((x) => Number(x ?? 0));
    const d = new Date(y, mo - 1, day, h, mi, sec);
    // new Date rolls 2026-02-30 over into March: reject what it had to correct
    return d.getMonth() === mo - 1 && d.getDate() === day ? valid(d, h, mi) : null;
  }
  return null;
}

const valid = (d: Date, h: number, mi: number) => (d.getHours() === h && d.getMinutes() === mi ? d.getTime() : null);

const pad2 = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const hm = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const hms = (d: Date) => `${hm(d)}:${pad2(d.getSeconds())}`;
const stamp = (t: number) => {
  const d = new Date(t);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms(d)}`;
};
/** A turn's end: only the time when it ended on the day it began. */
const endStamp = (end: number, start: number | null) =>
  start !== null && day(new Date(start)) === day(new Date(end)) ? hms(new Date(end)) : stamp(end);

/** A turn's run time: "8s", "2m05s", "1h02m". */
const took = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${pad2(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${pad2(Math.floor(s / 60) % 60)}m`;
};

type Limits =Pick<Config, "t1" | "t2" | "turnHeadroom">;

/** Green under T1, yellow from T1 (the next delivery compacts if the cache is cold), red from T2 (it compacts anyway). */
function level(tokens: number, c: Limits): Style {
  return tokens >= c.t2 ? "red" : tokens >= c.t1 ? "yellow" : "green";
}

const KIND_STYLE: Record<string, Style | undefined> = {
  turn: undefined,
  self: "cyan",
  compact: "magenta",
  "auto-compact": ["red", "bold"],
};

/**
 * A bar of `tokens` on a 0..scale axis, colored by the band each block falls in
 * (green < T1 <= yellow < T2 <= red). Gray ┆ marks T1 and T2 where the bar does not reach.
 */
function bar(tokens: number, scale: number, c: Limits): string {
  const at = (t: number) => Math.min(BAR_WIDTH - 1, Math.round((t / scale) * BAR_WIDTH));
  const m1 = at(c.t1);
  const m2 = at(c.t2);
  const n = tokens > 0 ? Math.max(1, Math.min(BAR_WIDTH, Math.round((tokens / scale) * BAR_WIDTH))) : 0;
  let out = "";
  const run = (from: number, to: number, style: Style) => {
    if (to > from) out += paint(style, "█".repeat(to - from));
  };
  run(0, Math.min(n, m1), "green");
  run(m1, Math.min(n, m2), "yellow");
  run(m2, n, "red");
  for (let i = n; i < BAR_WIDTH; i++) out += i === m1 || i === m2 ? paint("gray", "┆") : " ";
  return out.trimEnd();
}

/** The turn's kind; an auto-compaction also shows the size just before and after it ("auto-compact 467K→45K"). */
function kindCell(r: TurnContextRow): Cell {
  const kind = r.kind ?? "turn";
  const sizes = r.compact_pre === null ? "" : ` ${ktok(r.compact_pre)}→${r.compact_post === null ? "?" : ktok(r.compact_post)}`;
  return [kind + sizes, KIND_STYLE[kind]];
}

/** Growth of one turn: cyan when it shrank, yellow from half the turn headroom, red from all of it. */
function changeCell(row: TurnContextRow, prev: TurnContextRow | undefined, c: Limits): Cell {
  if (!prev) return "";
  if (prev.session_id !== row.session_id) return ["new", "gray"];
  const d = row.context_tokens - prev.context_tokens;
  const text = `${d >= 0 ? "+" : "-"}${ktok(Math.abs(d))}`;
  const style: Style | undefined =
    d < 0 ? "cyan" : d >= c.turnHeadroom ? ["red", "bold"] : d >= c.turnHeadroom / 2 ? "yellow" : d === 0 ? "gray" : undefined;
  return [text, style];
}

interface Summary {
  turns: number;
  last: number;
  avg: number;
  peak: number;
  compactions: number;
  auto: number;
  cost: number;
}

function summarize(rows: TurnContextRow[]): Summary {
  const sizes = rows.map((r) => r.context_tokens);
  return {
    turns: rows.length,
    last: sizes[sizes.length - 1],
    avg: sizes.reduce((a, b) => a + b, 0) / sizes.length,
    peak: Math.max(...sizes),
    compactions: rows.filter((r) => r.kind === "compact" || r.kind === "auto-compact").length,
    auto: rows.filter((r) => r.kind === "auto-compact").length,
    cost: rows.reduce((a, r) => a + r.cost_usd, 0),
  };
}

const compactionsText = (s: Summary) => `${s.compactions}${s.auto ? ` (${s.auto} auto)` : ""}`;
const compactionsStyle = (s: Summary): Style => (s.auto ? ["red", "bold"] : s.compactions ? "magenta" : "gray");

export interface ContextReportOptions {
  since: number;
  until: number;
  now: number;
  /** Workers to report on, in order; ones without turns are listed as such. */
  workers: string[];
  /** One line per worker instead of every turn. */
  summary?: boolean;
}

/** The report's lines. `rows` are sorted by worker, then time (Store.turnContexts). */
export function contextReport(rows: TurnContextRow[], c: Limits, o: ContextReportOptions): string[] {
  const out: string[] = [];
  const to = o.until >= o.now ? "now" : `${day(new Date(o.until))} ${hm(new Date(o.until))}`;
  out.push(paint("bold", `Context size at the end of each turn, ${day(new Date(o.since))} ${hm(new Date(o.since))} to ${to}`));
  const byWorker = new Map<string, TurnContextRow[]>();
  for (const r of rows) byWorker.set(r.worker, [...(byWorker.get(r.worker) ?? []), r]);
  if (!rows.length) {
    out.push(paint("gray", "No turns with a recorded context size in this period (sizes are recorded since awm context was added)."));
    return out;
  }
  const scale = Math.max(c.t2 + c.turnHeadroom, ...rows.map((r) => r.context_tokens));
  out.push(
    `${paint("green", "█")} under T1 ${ktok(c.t1)}  ${paint("yellow", "█")} T1 to T2 ${ktok(c.t2)} (compacts if the cache is cold)  ` +
      `${paint("red", "█")} T2 and over (compacts anyway)  ${paint("gray", "┆")} T1/T2  bar scale 0-${ktok(scale)}`,
  );
  const idle = o.workers.filter((w) => !byWorker.has(w));

  if (o.summary) {
    const header = ["WORKER", "TURNS", "LAST", "AVG", "PEAK", "COMPACTIONS", "COST", ""];
    const table: Cell[][] = [header.map((h): Cell => [h, "bold"])];
    for (const w of o.workers) {
      const wr = byWorker.get(w);
      if (!wr) {
        table.push([[w, "gray"], ["0", "gray"], ...Array<Cell>(5).fill(["-", "gray"]), ""]);
        continue;
      }
      const s = summarize(wr);
      table.push([
        [w, "bold"],
        String(s.turns),
        [ktok(s.last), level(s.last, c)],
        [ktok(s.avg), level(s.avg, c)],
        [ktok(s.peak), level(s.peak, c)],
        [compactionsText(s), compactionsStyle(s)],
        usd(s.cost),
        bar(s.peak, scale, c),
      ]);
    }
    out.push("", ...tableLines(table, [1, 2, 3, 4, 5, 6]));
    return out;
  }

  for (const w of o.workers) {
    const wr = byWorker.get(w);
    if (!wr) continue;
    const s = summarize(wr);
    out.push(
      "",
      `${paint(["bold", "underline"], w)}  ${s.turns} turn${s.turns === 1 ? "" : "s"}  ` +
        `last ${paint(level(s.last, c), ktok(s.last))}  avg ${paint(level(s.avg, c), ktok(s.avg))}  ` +
        `peak ${paint(level(s.peak, c), ktok(s.peak))}  compactions ${paint(compactionsStyle(s), compactionsText(s))}  ${usd(s.cost)}`,
    );
    const table: Cell[][] = [["BEGIN", "END", "TOOK", "KIND", "CONTEXT", "CHANGE", "COST", ""].map((h): Cell => [h, "bold"])];
    wr.forEach((r, i) => {
      // Rows recorded before start_time existed only have their end.
      table.push([
        [r.start_time === null ? "-" : stamp(r.start_time), "gray"],
        [endStamp(r.time, r.start_time), "gray"],
        r.start_time === null ? ["-", "gray"] : took(r.time - r.start_time),
        kindCell(r),
        [ktok(r.context_tokens), level(r.context_tokens, c)],
        changeCell(r, wr[i - 1], c),
        [usd(r.cost_usd), r.cost_usd ? undefined : "gray"],
        bar(r.context_tokens, scale, c),
      ]);
    });
    out.push(...tableLines(table, [2, 4, 5, 6]).map((l) => `  ${l}`));
  }
  if (idle.length) out.push("", paint("gray", `no turns in this period: ${idle.join(", ")}`));
  return out;
}
