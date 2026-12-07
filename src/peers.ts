/**
 * Relay between awm teams on different machines (DESIGN.md §17).
 *
 * One side connects over SSH and runs `awm relay --peer <its name>` on the
 * other. One round trip carries a JSON request on stdin and a JSON reply on
 * stdout: messages pushed to the peer, acks for what the previous round
 * fetched, and the peer's messages waiting for us. Message ids are kept on
 * both sides, so a round repeated after a lost reply stores nothing twice.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { NAME_RE, peerLocalNames, pools, RESERVED_NAMES, type Config, type PeerConfig } from "./config.ts";
import { blockMessage } from "./messages.ts";
import { newId, type DirEntry, type MessageRow, type Store } from "./store.ts";

export const RELAY_VERSION = 1;

/**
 * A message on the wire. `from` and `to` are names local to their own machine;
 * the receiver adds the sender's peer name ("<peer>/<from>"), so a machine can
 * only ever speak for its own workers.
 */
export interface WireMessage {
  id: string;
  from: string;
  to: string;
  time: number;
  body: string;
  reply_to: string | null;
  thread_id: string;
  hops: number;
}

export interface RelayRequest {
  v: number;
  /** The connecting side's workers the peer may message. */
  workers: DirEntry[];
  /** Messages for the peer's workers. */
  push: WireMessage[];
  /** Ids of messages the previous round fetched and stored. */
  ack: string[];
  /** Also return the peer's unread messages for its human (forwardHuman). */
  human: boolean;
}

export interface RelayReply {
  v: number;
  workers: DirEntry[];
  /** Pushed ids now stored (or already stored) on the peer. */
  accepted: string[];
  /** Pushed messages the peer refused, and why. They are never accepted later. */
  rejected: { id: string; error: string }[];
  /** The peer's messages for us, until we ack them. */
  outbound: WireMessage[];
  /** Set (with nothing else) when the peer could not serve the request. */
  error?: string;
}

/** Runs one relay round trip: sends the request, returns the peer's stdout. */
export type RelayTransport = (peerName: string, peer: PeerConfig, request: string) => Promise<string>;

const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** What this machine tells a peer about the workers it may message. */
export function directoryFor(cfg: Config, peer: PeerConfig): DirEntry[] {
  const groups = pools(cfg);
  return peer.workers.map((name) => {
    const members = groups.get(name);
    if (members) return { name, role: `${members[0].role} (a pool of ${members.length} workers)` };
    return { name, role: cfg.workers.find((w) => w.name === name)?.role ?? "" };
  });
}

function toWire(m: MessageRow, to: string): WireMessage {
  return { id: m.id, from: m.from_name, to, time: m.time, body: m.body, reply_to: m.reply_to, thread_id: m.thread_id, hops: m.hops };
}

/** Why a relayed message cannot be stored here, or null. `allowed`: local recipients the peer may reach. */
function wireError(m: WireMessage, allowed: Set<string>, allowHuman: boolean): string | null {
  if (!m || typeof m !== "object") return "not a message";
  if (typeof m.id !== "string" || !ID_RE.test(m.id)) return "bad id";
  if (typeof m.thread_id !== "string" || !ID_RE.test(m.thread_id)) return "bad thread_id";
  if (m.reply_to !== null && (typeof m.reply_to !== "string" || !ID_RE.test(m.reply_to))) return "bad reply_to";
  if (typeof m.body !== "string" || !m.body.trim()) return "empty body";
  if (!Number.isInteger(m.hops) || m.hops < 1) return "bad hops";
  if (typeof m.from !== "string" || !NAME_RE.test(m.from)) return `bad sender "${String(m.from)}"`;
  if (m.to === "human") {
    if (!allowHuman) return "messages for the human are not forwarded here";
  } else {
    if (m.from === "system") return `bad sender "system"`;
    if (typeof m.to !== "string" || !allowed.has(m.to)) {
      return `unknown recipient "${String(m.to)}" (this machine takes messages for: ${[...allowed].join(", ") || "nobody"})`;
    }
  }
  return null;
}

/**
 * Stores a relayed message as from "<peer>/<from>". True when it is new or was
 * already stored (a repeated round); an error when its id belongs to a
 * different message. Hops are the larger of the sender's count and this
 * side's, and a thread over MAX_HOPS is blocked here too (§10). No transaction
 * of its own.
 */
function importWire(store: Store, cfg: Config, peerName: string, m: WireMessage): { isNew: boolean } | { error: string } {
  const from = `${peerName}/${m.from}`;
  const existing = store.message(m.id);
  if (existing) {
    return existing.from_name === from && existing.body === m.body ? { isNew: false } : { error: `id ${m.id} is already used by another message here` };
  }
  const row = {
    id: m.id,
    from_name: from,
    to_name: m.to,
    // Arrival time: the inbox order and the human's printed messages go by local time.
    time: Date.now(),
    body: m.body,
    reply_to: m.reply_to,
    thread_id: m.thread_id,
    hops: Math.max(m.hops, store.maxHops(m.thread_id) + 1),
    status: "queued" as const,
  };
  if (row.hops > cfg.maxHops && m.to !== "human") blockMessage(store, cfg, row);
  else store.insertMessage(row);
  return { isNew: true };
}

function parseRequest(raw: unknown): RelayRequest {
  const r = raw as RelayRequest;
  if (!r || typeof r !== "object") throw new Error("the request is not a JSON object");
  if (r.v !== RELAY_VERSION) throw new Error(`relay protocol version ${String(r.v)} is not supported (this side speaks ${RELAY_VERSION}); update awm on both machines`);
  if (!Array.isArray(r.push) || !Array.isArray(r.ack) || !Array.isArray(r.workers)) throw new Error("malformed request");
  return r;
}

/** Validates a directory from the other side: names only, roles as text. */
function cleanDirectory(d: unknown): DirEntry[] {
  if (!Array.isArray(d)) return [];
  return d
    .filter((e): e is DirEntry => !!e && typeof e.name === "string" && NAME_RE.test(e.name) && !RESERVED_NAMES.has(e.name))
    .map((e) => ({ name: e.name, role: typeof e.role === "string" ? e.role.slice(0, 500) : "" }));
}

/**
 * Passive side: serve one round for the peer `peerName` (`awm relay`). The
 * peer name comes from the command line, which an authorized_keys forced
 * command fixes, never from the request.
 */
export function serveRelay(store: Store, cfg: Config, peerName: string, raw: unknown): RelayReply {
  const peer = cfg.peers[peerName];
  if (!peer) throw new Error(`no peer "${peerName}" in ${cfg.configPath}`);
  const req = parseRequest(raw);
  const allowed = peerLocalNames(cfg, peer);
  const accepted: string[] = [];
  const rejected: { id: string; error: string }[] = [];
  let stored = 0;
  store.tx(() => {
    for (const m of req.push) {
      const id = typeof m?.id === "string" ? m.id : "";
      const bad = wireError(m, allowed, false);
      if (bad) {
        rejected.push({ id, error: bad });
        continue;
      }
      const r = importWire(store, cfg, peerName, m);
      if ("error" in r) rejected.push({ id, error: r.error });
      else {
        accepted.push(id);
        if (r.isNew) stored++;
      }
    }
    store.ackRelayed(peerName, req.ack.filter((id) => typeof id === "string"), req.human === true);
  });
  const prefix = `${peerName}/`;
  const outbound = store.outboundTo(peerName).map((m) => toWire(m, m.to_name.slice(prefix.length)));
  if (req.human === true) {
    // Only this machine's own senders: a message relayed in from a third machine keeps its "x/" name here.
    outbound.push(...store.queued("human").filter((m) => NAME_RE.test(m.from_name)).map((m) => toWire(m, "human")));
  }
  store.updatePeer(peerName, { directory: JSON.stringify(cleanDirectory(req.workers)), last_ok: Date.now() });
  if (stored || rejected.length) {
    store.event(peerName, "relay-in", `received ${stored}${rejected.length ? `, refused ${rejected.length}` : ""}; ${outbound.length} waiting for ${peerName}`);
  }
  return { v: RELAY_VERSION, workers: directoryFor(cfg, peer), accepted, rejected, outbound };
}

/** The peer's reply from its stdout: the last line that is a JSON object (a login banner may come first). */
export function parseReply(out: string): RelayReply {
  const line = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .at(-1);
  if (!line) throw new Error(`no reply from the peer${out.trim() ? `: ${out.trim().slice(-300)}` : ""}`);
  let r: RelayReply;
  try {
    r = JSON.parse(line) as RelayReply;
  } catch {
    throw new Error(`unreadable reply from the peer: ${line.slice(0, 300)}`);
  }
  if (typeof r.error === "string") throw new Error(`the peer refused the round: ${r.error}`);
  if (r.v !== RELAY_VERSION) throw new Error(`the peer speaks relay protocol version ${String(r.v)}, this side ${RELAY_VERSION}; update awm on both machines`);
  if (!Array.isArray(r.accepted) || !Array.isArray(r.rejected) || !Array.isArray(r.outbound)) throw new Error("malformed reply from the peer");
  return r;
}

export interface RoundResult {
  /** Pushed messages the peer stored. */
  sent: number;
  /** Pushed messages the peer refused (marked failed; their senders were told). */
  refused: number;
  /** New messages stored here. */
  received: number;
  /** Ids to ack in the next round. */
  ack: string[];
}

/** Connecting side: one round with `peerName` (DESIGN.md §17). Throws when the round failed; nothing is lost then. */
export async function relayRound(store: Store, cfg: Config, peerName: string, transport: RelayTransport, ack: string[]): Promise<RoundResult> {
  const peer = cfg.peers[peerName];
  const prefix = `${peerName}/`;
  const push = store.outboundTo(peerName);
  const req: RelayRequest = {
    v: RELAY_VERSION,
    workers: directoryFor(cfg, peer),
    push: push.map((m) => toWire(m, m.to_name.slice(prefix.length))),
    ack,
    human: peer.forwardHuman,
  };
  const reply = parseReply(await transport(peerName, peer, JSON.stringify(req)));

  const pushed = new Map(push.map((m) => [m.id, m]));
  const accepted = reply.accepted.filter((id) => pushed.has(id));
  const refused = reply.rejected.filter((r) => pushed.has(r.id));
  const allowed = peerLocalNames(cfg, peer);
  const nextAck: string[] = [];
  const problems: string[] = [];
  let received = 0;
  store.tx(() => {
    store.settleOutbound(accepted, "done");
    store.settleOutbound(
      refused.map((r) => r.id),
      "failed",
    );
    for (const r of refused) {
      const m = pushed.get(r.id)!;
      store.insertMessage({
        id: newId("m"),
        from_name: "system",
        to_name: m.from_name,
        time: Date.now(),
        body: `Your message ${m.id} to ${m.to_name} was NOT delivered: the machine "${peerName}" refused it (${r.error}).`,
        reply_to: m.id,
        thread_id: m.thread_id,
        hops: m.hops,
        status: "queued",
      });
    }
    for (const m of reply.outbound) {
      const bad = wireError(m, allowed, peer.forwardHuman);
      const r = bad ? { error: bad } : importWire(store, cfg, peerName, m);
      if ("error" in r) problems.push(`${typeof m?.id === "string" ? m.id : "?"} from ${peerName}/${String(m?.from)} to ${String(m?.to)}: ${r.error}`);
      else if (r.isNew) received++;
      // Acked even when refused here: otherwise the peer would offer it forever.
      if (typeof m?.id === "string" && ID_RE.test(m.id)) nextAck.push(m.id);
    }
    if (problems.length) {
      store.insertMessage({
        id: newId("m"),
        from_name: "system",
        to_name: "human",
        time: Date.now(),
        body: `The relay from "${peerName}" brought ${problems.length} message(s) this machine cannot take; they were dropped:\n${problems.join("\n")}`,
        reply_to: null,
        thread_id: newId("t"),
        hops: 1,
        status: "queued",
      });
    }
  });
  store.updatePeer(peerName, {
    directory: JSON.stringify(cleanDirectory(reply.workers)),
    last_ok: Date.now(),
    last_error: null,
    last_error_time: null,
    failures: 0,
  });
  return { sent: accepted.length, refused: refused.length, received, ack: nextAck };
}

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The fixed command run on the peer (a POSIX shell there). Message text never goes on a command line. */
export function remoteCommand(peer: PeerConfig): string {
  if (peer.command) return peer.command;
  const env = peer.config ? `AWM_CONFIG=${shq(peer.config)} ` : "";
  return `${env}${shq(path.posix.join(peer.awmDir!.replaceAll("\\", "/"), "bin", "awm"))} relay --peer ${shq(peer.as!)}`;
}

export function sshArgs(peer: PeerConfig): string[] {
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${Math.max(1, Math.min(30, Math.round(peer.timeoutSec)))}`,
    "-o",
    "ServerAliveInterval=15",
    ...(peer.identity ? ["-i", peer.identity] : []),
    ...(peer.sshArgs ?? []),
    peer.ssh!,
    remoteCommand(peer),
  ];
}

/** The default transport: `ssh <peer> <remote command>`, request on stdin, reply from stdout. */
export const sshTransport: RelayTransport = (_peerName, peer, request) =>
  new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn("ssh", sshArgs(peer), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      reject(e);
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (e: Error | null, v?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (e) reject(e);
      else resolve(v!);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`ssh timed out after ${peer.timeoutSec} s`));
    }, peer.timeoutSec * 1000);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.stdin.on("error", () => {}); // the far end may close early; the exit code tells
    child.on("error", (e) => finish(e));
    child.on("close", (code) => {
      const stdout = Buffer.concat(out).toString("utf8");
      // A reply (also an error reply) is on stdout; otherwise ssh's own message is on stderr.
      if (stdout.split(/\r?\n/).some((l) => l.trim().startsWith("{"))) return finish(null, stdout);
      const why = Buffer.concat(err).toString("utf8").trim().split(/\r?\n/).slice(-3).join(" ") || stdout.trim().slice(-300);
      finish(new Error(`ssh exited with ${code}${why ? `: ${why}` : ""}`));
    });
    child.stdin.end(request);
  });
