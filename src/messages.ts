import { pools, type Config } from "./config.ts";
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

/**
 * Queue a message (DESIGN.md §4, §9, §10). The caller's identity (`from`) is
 * decided by the caller's process, never by the model.
 */
export function sendMessage(
  store: Store,
  cfg: Config,
  m: { from: string; to: string; body: string; replyTo?: string | null },
): SendResult {
  const valid = [...cfg.workers.map((w) => w.name), ...pools(cfg).keys(), "human"];
  if (!valid.includes(m.to)) return { ok: false, error: `unknown recipient "${m.to}". Valid: ${valid.join(", ")}` };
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

    const msg: Omit<MessageRow, "attempts" | "pool"> = {
      id: newId("m"),
      from_name: m.from,
      to_name: m.to,
      time: Date.now(),
      body: m.body,
      reply_to: m.replyTo ?? null,
      thread_id: threadId,
      hops,
      status: "queued",
    };

    if (hops > cfg.maxHops && m.to !== "human") {
      store.insertMessage({ ...msg, status: "blocked" });
      store.insertMessage({
        id: newId("m"),
        from_name: "system",
        to_name: "human",
        time: Date.now(),
        body:
          `Thread ${threadId} reached ${hops} messages (limit ${cfg.maxHops}). ` +
          `Message ${msg.id} from ${m.from} to ${m.to} was NOT delivered. ` +
          `Review with: awm log --thread ${threadId}`,
        reply_to: null,
        thread_id: threadId,
        hops,
        status: "queued",
      });
      store.event(m.from, "thread-blocked", `${threadId} hops=${hops}`);
      return { ok: false, error: `thread ${threadId} exceeded its message budget; the human has been notified` };
    }

    store.insertMessage(msg);
    return { ok: true, id: msg.id };
  });
}

/** Text of one delivery: all queued messages in one prompt (DESIGN.md §7). */
export function formatBatch(msgs: MessageRow[], preface?: string): string {
  const parts: string[] = [];
  if (preface) parts.push(preface, "");
  parts.push(`You have ${msgs.length} new message${msgs.length === 1 ? "" : "s"}.`);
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
