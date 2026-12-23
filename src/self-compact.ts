/**
 * Self-compaction (`selfCompact` in the config, DESIGN.md §7): a worker decides
 * itself when its context is compacted, with the compact_context tool. The tool
 * only records the request, like `awm compact`; the scheduler compacts once the
 * worker's turn has ended (`Manager.compactRequested`).
 */
import type { Config } from "./config.ts";
import { ktok } from "./format.ts";
import { newId, type Store } from "./store.ts";

/** `selfCompact` in the config, top level or per worker. */
export interface SelfCompactConfig {
  enabled: boolean;
  /**
   * A smaller context is not compacted: there is little to gain, and a worker
   * that compacts and continues in a loop must do real work in between.
   */
  minContextTokens: number;
}

export const SELF_COMPACT_DEFAULTS: SelfCompactConfig = { enabled: false, minContextTokens: 60_000 };

/** Takes over what `awm self-compact on|off` set in the database; the daemon does it every tick, so no restart is needed. */
export function syncSelfCompact(store: Store, cfg: Pick<Config, "workers">) {
  const set = new Map(store.workers().map((r) => [r.name, r.self_compact_on]));
  for (const w of cfg.workers) {
    const v = set.get(w.name);
    w.selfCompactOverride = v == null ? undefined : v === 1;
  }
}

/**
 * A worker's own compaction request, made during its turn. `keep`: what the
 * summary must keep (the focus of /compact). `next`: what the worker goes on
 * with; queued now as mail to itself, which is held back while the request is
 * pending and so arrives after the compaction, even if that one fails.
 */
export function requestSelfCompact(
  store: Store,
  cfg: SelfCompactConfig,
  worker: string,
  a: { keep?: string; next?: string },
): { ok: true; text: string } | { ok: false; error: string } {
  // On one line, as it would be typed: it becomes part of a slash command.
  const keep = (a.keep ?? "").replace(/\s+/g, " ").trim();
  const next = (a.next ?? "").trim();
  return store.tx(() => {
    const r = store.worker(worker);
    if (!r) return { ok: false, error: `unknown worker ${worker}` };
    // Turned off while this session was open; the session keeps the tool until it is reopened.
    if (!cfg.enabled) return { ok: false, error: "compacting your own context has been turned off. Go on with your work; the manager compacts it when needed." };
    if (r.goal) {
      return { ok: false, error: "you are working toward a goal: your turn goes on until it is met, so there is no moment to compact. Go on; a full context is compacted automatically." };
    }
    if (r.request === "compact" && r.self_compact !== null) return { ok: false, error: "already requested. End your turn now: the compaction runs as soon as it ends." };
    const tokens = r.context_tokens;
    if (tokens !== null && tokens < cfg.minContextTokens) {
      return { ok: false, error: `your context is only about ${ktok(tokens)} tokens; compacting is refused below ${ktok(cfg.minContextTokens)}, there is little to gain. Go on with your work.` };
    }
    if (!store.requestSelfCompact(worker, keep)) return { ok: false, error: `a pending ${r.request ?? "request"} for your session comes first. End your turn.` };
    if (next) {
      store.insertMessage({
        id: newId("m"),
        from_name: "system",
        to_name: worker,
        time: Date.now(),
        body: `(AI Worker Manager: you asked for a compaction of your context and left yourself this note to go on with after it.)\n\n${next}`,
        reply_to: null,
        thread_id: newId("t"),
        hops: 1,
        status: "queued",
        kind: "continue",
      });
    }
    store.event(worker, "compact-asked", `by the worker at ${tokens ?? "?"} tokens${next ? ", continues after it" : ""}${keep ? `; keep: ${keep}` : ""}`);
    return {
      ok: true,
      text:
        `Your context (about ${ktok(tokens)} tokens) is compacted when this turn ends. End your turn now, without more tool calls. ` +
        (next ? "You get your note right after the compaction." : "You start again when new mail arrives."),
    };
  });
}
