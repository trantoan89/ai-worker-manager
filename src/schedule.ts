/**
 * When a scheduled message is due (`awm send --at/--in`, DESIGN.md §11).
 * Times are local, like every other time the CLI reads.
 */
import { parseWhen } from "./context-report.ts";
import { duration } from "./format.ts";

const UNIT: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

export type Due = { due: number } | { error: string };

/** A delay from now: "90s", "30m", "1.5h", "2d", "1w", or a sum like "1h30m" / "1h 30m". */
export function parseIn(text: string, now = Date.now()): Due {
  const s = text.trim().toLowerCase();
  const re = /(\d+(?:\.\d+)?)\s*([smhdw])\s*/gy;
  let ms = 0;
  let end = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    ms += Number(m[1]) * UNIT[m[2]];
    end = re.lastIndex;
  }
  if (!s || end !== s.length || !ms) {
    return { error: `--in "${text}": give a delay such as 90s, 30m, 1.5h, 2d or 1h30m` };
  }
  return { due: now + Math.round(ms) };
}

/**
 * A time ahead: "14:00" (the next 14:00: today, or tomorrow once it has
 * passed), "tomorrow 9:00", or a day and time ("2026-12-24 09:00",
 * "2026-12-24T09:00:30"). Must be in the future.
 */
export function parseAt(text: string, now = Date.now()): Due {
  const s = text.trim().toLowerCase().replace(/\s+/g, " ");
  const hint = `--at "${text}": give a time such as 14:00, tomorrow 9:00 or 2026-12-24 09:00`;
  let m = /^(tomorrow )?(\d{1,2}:\d{2})$/.exec(s);
  if (m) {
    const today = parseWhen(m[2], now);
    if (today === null) return { error: hint };
    if (!m[1] && today > now) return { due: today };
    // The same wall-clock time one calendar day later (a DST change makes that day 23 or 25 h long).
    const d = new Date(today);
    d.setDate(d.getDate() + 1);
    const [h, mi] = m[2].split(":").map(Number);
    d.setHours(h, mi, 0, 0);
    return { due: d.getTime() };
  }
  // A day alone would mean midnight, which is rarely what anyone wants: ask for the time.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { error: `--at "${text}": add the time, e.g. "${s} 09:00"` };
  const due = /^\d{4}-\d{2}-\d{2}[t ]/.test(s) ? parseWhen(s, now) : null;
  if (due === null) return { error: hint };
  if (due <= now) return { error: `--at "${text}" is in the past` };
  return { due };
}

/** "2026-12-14 09:00 (in 11h20m)". */
export function dueText(due: number, now = Date.now()): string {
  const d = new Date(due);
  const p = (n: number) => String(n).padStart(2, "0");
  const at = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}${d.getSeconds() ? `:${p(d.getSeconds())}` : ""}`;
  return `${at} (${due > now ? `in ${duration(due - now)}` : `${duration(now - due)} overdue`})`;
}
