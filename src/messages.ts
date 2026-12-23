import { mayUsePeer, NAME_RE, parsePeerAddress, pools, RESERVED_NAMES, type Config } from "./config.ts";
import { ktok } from "./format.ts";
import { CLEAR_GOAL, goalCondition, isClear } from "./goal.ts";
import { newId, type MessageRow, type Store } from "./store.ts";

export type SendResult = { ok: true; id: string } | { ok: false; error: string };

/**
 * Explains a bad reply_to. A common mistake is passing the header's thread=
 * value (or a mix of the two ids); then point at the message to answer.
 */
function replyToError(store: Store, from: string, replyTo: string): string {
  let error = `reply_to: no message with id "${replyTo}". Use the id= value from the header of the message you are answering, not its thread= value.`;
  const thread = [replyTo, `t${replyTo.slice(1)}`].find((t) => store.log({ thread: t, limit: 1 }).length);
  if (thread) {
    const latest = store.log({ thread, limit: 200 }).filter((x) => x.to_name === from).at(-1);
    error += ` "${thread}" is a thread${latest ? `; the latest message to you in it is id=${latest.id}` : ""}.`;
  }
  return error;
}

/** Peer addresses `from` may message: "<peer>/<worker>" for each worker the peer reported (DESIGN.md §17). */
export function peerAddresses(store: Store, cfg: Config, from: string): string[] {
  const out: string[] = [];
  for (const [name, peer] of Object.entries(cfg.peers ?? {})) {
    if (!mayUsePeer(cfg, peer, from)) continue;
    for (const d of store.peerDirectory(name) ?? []) out.push(`${name}/${d.name}`);
  }
  return out;
}

/** Why `from` may not send to the peer address `to`, or null. */
function peerRecipientError(store: Store, cfg: Config, from: string, to: string, addr: { peer: string; name: string }): string | null {
  const peer = cfg.peers?.[addr.peer];
  if (!peer) {
    const known = Object.keys(cfg.peers ?? {});
    return `unknown recipient "${to}": no machine "${addr.peer}" (${known.length ? `machines: ${known.join(", ")}` : "no other machines are configured"})`;
  }
  if (!mayUsePeer(cfg, peer, from)) return `${from} may not message the machine "${addr.peer}" (allowed: ${peer.workers.join(", ")}, human)`;
  const dir = store.peerDirectory(addr.peer);
  if (!NAME_RE.test(addr.name) || RESERVED_NAMES.has(addr.name) || (dir && !dir.some((d) => d.name === addr.name))) {
    const valid = dir ? dir.map((d) => `${addr.peer}/${d.name}`).join(", ") || "(none)" : "(not known yet)";
    return `unknown recipient "${to}". Workers on ${addr.peer} you may message: ${valid}`;
  }
  return null;
}

/**
 * Thread over MAX_HOPS (DESIGN.md §10): keep `msg` as blocked and tell the
 * human. No transaction of its own.
 */
export function blockMessage(store: Store, cfg: Config, msg: Omit<MessageRow, "attempts" | "pool">) {
  store.insertMessage({ ...msg, status: "blocked" });
  store.insertMessage({
    id: newId("m"),
    from_name: "system",
    to_name: "human",
    time: Date.now(),
    body:
      `Thread ${msg.thread_id} reached ${msg.hops} messages (limit ${cfg.maxHops}). ` +
      `Message ${msg.id} from ${msg.from_name} to ${msg.to_name} was NOT delivered. ` +
      `Review with: awm log --thread ${msg.thread_id}`,
    reply_to: null,
    thread_id: msg.thread_id,
    hops: msg.hops,
    status: "queued",
  });
  store.event(msg.from_name, "thread-blocked", `${msg.thread_id} hops=${msg.hops}`);
}

/**
 * Queue a message (DESIGN.md §4, §9, §10). The caller's identity (`from`) is
 * decided by the caller's process, never by the model. A message to
 * "<peer>/<worker>" waits as `outbound` for the relay (§17). With a future
 * `due`, it waits as `scheduled` until then (§11, `releaseScheduled`); the
 * recipient, thread and hop budget are checked now.
 */
export function sendMessage(
  store: Store,
  cfg: Config,
  m: { from: string; to: string; body: string; replyTo?: string | null; due?: number },
): SendResult {
  const addr = parsePeerAddress(m.to);
  if (addr) {
    const error = peerRecipientError(store, cfg, m.from, m.to, addr);
    if (error) return { ok: false, error };
  } else {
    const valid = [...cfg.workers.map((w) => w.name), ...pools(cfg).keys(), "human"];
    if (!valid.includes(m.to)) {
      return { ok: false, error: `unknown recipient "${m.to}". Valid: ${[...valid, ...peerAddresses(store, cfg, m.from)].join(", ")}` };
    }
  }
  if (!m.body.trim()) return { ok: false, error: "empty message body" };

  return store.tx((): SendResult => {
    let threadId: string;
    let hops: number;
    if (m.replyTo) {
      const parent = store.message(m.replyTo);
      if (!parent) return { ok: false, error: replyToError(store, m.from, m.replyTo) };
      threadId = parent.thread_id;
      hops = store.maxHops(threadId) + 1;
    } else {
      threadId = newId("t");
      hops = 1;
    }

    const now = Date.now();
    const scheduled = m.due !== undefined && m.due > now;
    const msg: Omit<MessageRow, "attempts" | "pool"> = {
      id: newId("m"),
      from_name: m.from,
      to_name: m.to,
      time: now,
      body: m.body,
      reply_to: m.replyTo ?? null,
      thread_id: threadId,
      hops,
      status: scheduled ? "scheduled" : addr ? "outbound" : "queued",
      ...(scheduled ? { due: m.due } : {}),
    };

    if (hops > cfg.maxHops && m.to !== "human") {
      blockMessage(store, cfg, msg);
      return { ok: false, error: `thread ${threadId} exceeded its message budget; the human has been notified` };
    }

    store.insertMessage(msg);
    return { ok: true, id: msg.id };
  });
}

/**
 * Daemon, every tick: scheduled messages that are due become new mail
 * (queued, or outbound for another machine) (DESIGN.md §11).
 */
export function releaseScheduled(store: Store, now: number): MessageRow[] {
  return store.releaseDue(now, (to) => parsePeerAddress(to) !== null);
}

/**
 * Text of one delivery: all queued messages in one prompt (DESIGN.md §7).
 * `contextTokens`: the worker's context size, told to one that decides itself when to compact.
 */
export function formatBatch(msgs: MessageRow[], preface?: string, contextTokens?: number): string {
  const parts: string[] = [];
  if (preface) parts.push(preface, "");
  parts.push(`You have ${msgs.length} new message${msgs.length === 1 ? "" : "s"}.`);
  if (contextTokens) parts.push(`Your context is about ${ktok(contextTokens)} tokens.`);
  for (const m of msgs) {
    const head = [
      `--- message id=${m.id}`,
      `from=${m.from_name}`,
      `time=${new Date(m.time).toISOString()}`,
      `thread=${m.thread_id}`,
      ...(m.reply_to ? [`reply_to=${m.reply_to}`] : []),
    ].join(" ");
    parts.push("", head, m.body);
  }
  return parts.join("\n");
}

/**
 * Queue a goal (`awm goal`, DESIGN.md §18): delivered alone, as a bare /goal
 * command, to a worker or (any free member of) a pool on this machine. Reports
 * on it go back to `from`. CLEAR_GOAL as the condition clears the worker's goal.
 */
export function sendGoal(store: Store, cfg: Config, g: { from: string; to: string; condition: string }): SendResult {
  const clear = isClear(g.condition);
  const workers = cfg.workers.map((w) => w.name);
  const valid = clear ? workers : [...workers, ...pools(cfg).keys()];
  if (!valid.includes(g.to)) {
    return { ok: false, error: `${clear ? "clear a goal of" : "a goal goes to"} a worker${clear ? "" : " or pool"} of this machine, not "${g.to}". Valid: ${valid.join(", ")}` };
  }
  if (g.to === g.from) return { ok: false, error: "a worker cannot set its own goal" };
  const body = clear ? CLEAR_GOAL : goalCondition(g.condition);
  if (!body) return { ok: false, error: "empty goal condition" };
  const id = newId("m");
  store.insertMessage({
    id,
    from_name: g.from,
    to_name: g.to,
    time: Date.now(),
    body,
    reply_to: null,
    thread_id: newId("t"),
    hops: 1,
    status: "queued",
    kind: "goal",
  });
  return { ok: true, id };
}
