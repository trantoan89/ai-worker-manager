/** Text formatting shared by the CLI's reports. */
import { styleText } from "node:util";
import type { WorkerRow } from "./store.ts";

export type Style = Parameters<typeof styleText>[0];

/**
 * Colors `text` when stdout is a color terminal. styleText leaves it plain
 * when stdout is piped or NO_COLOR is set (FORCE_COLOR forces colors).
 */
export const paint = (style: Style | undefined, text: string) => (style ? styleText(style, text) : text);

/** A table cell: plain text, or text with a style. */
export type Cell = string | [text: string, style: Style | undefined];

/**
 * Columns are padded on the plain text, so colors do not shift them. The last
 * column is not padded, so it may hold text that is already painted.
 * `right`: indexes of right-aligned columns (not the last).
 */
export function tableLines(rows: Cell[][], right: number[] = []): string[] {
  const text = (c: Cell) => (typeof c === "string" ? c : c[0]);
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => text(r[i]).length)));
  return rows.map((r) =>
    r
      .map((c, i) => {
        const pad = " ".repeat(i === r.length - 1 ? 0 : widths[i] - text(c).length);
        const s = typeof c === "string" ? c : paint(c[1], c[0]);
        return right.includes(i) ? pad + s : s + pad;
      })
      .join("  ")
      .trimEnd(),
  );
}

/** A span of time, e.g. "45s", "4m30s", "2h05m". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

export const ktok = (n: number | null) => (n == null ? "-" : `${Math.round(n / 1000)}K`);
export const usd = (n: number) => `$${n.toFixed(2)}`;

/** STATE column: the state, then what else is going on, e.g. "BUSY (compacting)" or "IDLE (attach)". */
export function stateLabel(w: Pick<WorkerRow, "state" | "request" | "compacting_since">): string {
  const notes: string[] = [];
  if (w.compacting_since && w.state !== "COMPACTING") notes.push("compacting");
  if (w.request && !(w.request === "compact" && w.state === "COMPACTING")) notes.push(w.request === "compact" ? "compact requested" : w.request);
  return w.state + (notes.length ? ` (${notes.join(", ")})` : "");
}
