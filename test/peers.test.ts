import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import { CLI_PATH, loadConfig, type Config, type PeerConfig } from "../src/config.ts";
import type { ManagerDeps } from "../src/manager.ts";
import { sendMessage } from "../src/messages.ts";
import { parseReply, relayRound, remoteCommand, serveRelay, sshArgs, type RelayTransport, type WireMessage } from "../src/peers.ts";
import { systemPromptAppend } from "../src/prompt.ts";
import { Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

const idOf = (text: string) => /--- message id=(\S+)/.exec(text)![1];

const active = (over: Partial<PeerConfig> = {}): PeerConfig => ({
  passive: false,
  workers: ["planner"],
  ssh: "ntt@desktop",
  awmDir: "/data/awm",
  as: "pc",
  pollSec: 0.05,
  timeoutSec: 60,
  forwardHuman: false,
  ...over,
});
const passive = (over: Partial<PeerConfig> = {}): PeerConfig => ({
  passive: true,
  workers: ["planner"],
  pollSec: 45,
  timeoutSec: 60,
  forwardHuman: false,
  ...over,
});

/**
 * Two machines: "pc" connects to "desktop" (passive). The transport calls the
 * desktop's `awm relay` code directly; `link.down` makes it fail like an
 * unreachable host, `link.loseReply` serves the round but loses the reply.
 */
function machines(opts: { pc?: Partial<PeerConfig>; desk?: Partial<PeerConfig>; pcConfig?: Partial<Config>; pcDeps?: Partial<ManagerDeps> } = {}) {
  const link = { down: false, loseReply: false, rounds: 0, hold: null as Promise<void> | null };
  let desk: Harness;
  const relay: RelayTransport = async (name, _peer, request) => {
    assert.equal(name, "desktop");
    link.rounds++;
    if (link.hold) await link.hold;
    if (link.down) throw new Error("ssh exited with 255: connect to host desktop port 22: Connection timed out");
    const reply = JSON.stringify(serveRelay(desk.store, desk.cfg, "pc", JSON.parse(request)));
    if (link.loseReply) throw new Error("ssh exited with 255: connection reset");
    return `Welcome to Ubuntu\n${reply}\n`;
  };
  const pc = new Harness({ machine: "pc", peers: { desktop: active(opts.pc) }, ...opts.pcConfig }, ["planner", "coder"], { relay, ...opts.pcDeps });
  desk = new Harness({ machine: "desktop", peers: { pc: passive(opts.desk) } }, ["planner", "coder"]);
  harnesses.push(pc, desk);
  return { pc, desk, link };
}

describe("peer config", () => {
  const load = (cfg: object) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-peer-"));
    try {
      const f = path.join(dir, "awm.config.json");
      fs.writeFileSync(f, JSON.stringify({ workers: [{ name: "planner", role: "plans", workdir: "." }, { name: "coder", count: 2, role: "codes", workdir: "wt/{name}" }], ...cfg }));
      return loadConfig(f);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test("defaults, `machine` as the default `as`, and a passive peer", () => {
    const c = load({ machine: "pc", peers: { desktop: { ssh: "ntt@host", awmDir: "/data/awm", workers: ["planner", "coder"] }, laptop: { passive: true, workers: ["planner"] } } });
    assert.deepEqual(
      { ...c.peers.desktop },
      { passive: false, workers: ["planner", "coder"], ssh: "ntt@host", awmDir: "/data/awm", as: "pc", pollSec: 45, timeoutSec: 60, forwardHuman: false, command: undefined, config: undefined },
    );
    assert.equal(c.peers.laptop.passive, true);
  });

  test("rejects mistakes", () => {
    const bad: [object, RegExp][] = [
      [{ peers: { desktop: { ssh: "h", awmDir: "/a", as: "pc", workers: ["nobody"] } } }, /unknown worker or pool "nobody"/],
      [{ peers: { desktop: { ssh: "h", awmDir: "/a", as: "pc", workers: [] } } }, /workers must list/],
      [{ peers: { desktop: { awmDir: "/a", as: "pc", workers: ["planner"] } } }, /ssh must be the SSH destination/],
      [{ peers: { desktop: { ssh: "-oProxyCommand=x", awmDir: "/a", as: "pc", workers: ["planner"] } } }, /ssh must be/],
      [{ peers: { desktop: { ssh: "h", as: "pc", workers: ["planner"] } } }, /set "awmDir"/],
      [{ peers: { desktop: { ssh: "h", awmDir: "/a", workers: ["planner"] } } }, /set "machine"/],
      [{ peers: { pc: { passive: true, ssh: "h", workers: ["planner"] } } }, /passive peer .* takes only "workers"/],
      [{ peers: { human: { passive: true, workers: ["planner"] } } }, /reserved/],
      [{ machine: "pc", peers: { pc: { passive: true, workers: ["planner"] } } }, /this machine's own name/],
      [{ peers: { desktop: { ssh: "h", awmDir: "/a", as: "pc", workers: ["planner"], pollSec: 1 } } }, /pollSec must be a number >= 5/],
      [{ machine: "a/b" }, /machine must be a name/],
    ];
    for (const [cfg, re] of bad) assert.throws(() => load(cfg), re, JSON.stringify(cfg));
  });
});

describe("ssh command", () => {
  test("is a fixed command; config paths are quoted for the remote shell", () => {
    const p = active({ awmDir: "/data/my awm", config: "/data/it's/awm.json", identity: "C:/keys/relay", sshArgs: ["-p", "2222"] });
    assert.equal(remoteCommand(p), `AWM_CONFIG='/data/it'\\''s/awm.json' '/data/my awm/bin/awm' relay --peer 'pc'`);
    const args = sshArgs(p);
    assert.equal(args[0], "-T");
    assert.ok(args.includes("BatchMode=yes"));
    assert.deepEqual(args.slice(-6), ["-i", "C:/keys/relay", "-p", "2222", "ntt@desktop", remoteCommand(p)]);
    assert.equal(remoteCommand(active({ command: "awm-relay" })), "awm-relay", "`command` replaces the built one");
  });

  test("the reply is the last JSON line; an error reply throws", () => {
    assert.deepEqual(parseReply('banner {not json\n{"v":1,"workers":[],"accepted":["m1"],"rejected":[],"outbound":[]}\n').accepted, ["m1"]);
    assert.throws(() => parseReply('{"v":1,"error":"no peer \\"pc\\""}'), /the peer refused the round: no peer "pc"/);
    assert.throws(() => parseReply('{"v":2,"accepted":[],"rejected":[],"outbound":[]}'), /version 2/);
    assert.throws(() => parseReply("bash: awm: command not found"), /no reply from the peer: bash: awm/);
  });
});

describe("addressing", () => {
  test("peer addresses: known machine, allowed sender, outbound status; the directory limits names once known", () => {
    const { pc } = machines();
    const send = (from: string, to: string) => sendMessage(pc.store, pc.cfg, { from, to, body: "hi" });
    const r = send("planner", "desktop/planner");
    assert.ok(r.ok);
    assert.equal(pc.msg(r.id).status, "outbound");
    assert.deepEqual(pc.store.queuedCounts(), new Map(), "never in a local inbox");
    assert.ok(send("human", "desktop/coder").ok, "the human may write to any peer worker");
    assert.match((send("coder", "desktop/planner") as { error: string }).error, /coder may not message the machine "desktop" \(allowed: planner, human\)/);
    assert.match((send("planner", "laptop/x") as { error: string }).error, /no machine "laptop" \(machines: desktop\)/);
    assert.match((send("planner", "desktop/human") as { error: string }).error, /unknown recipient "desktop\/human"/);
    assert.match((send("planner", "desktop/system") as { error: string }).error, /unknown recipient/);

    pc.store.updatePeer("desktop", { directory: JSON.stringify([{ name: "planner", role: "plans there" }]) });
    assert.match((send("planner", "desktop/coder") as { error: string }).error, /Workers on desktop you may message: desktop\/planner$/);
    assert.match((send("planner", "nobody") as { error: string }).error, /Valid: planner, coder, human, desktop\/planner$/);
  });

  test("a pool listed for a peer: its members may write there, and the pool takes the peer's work", () => {
    const h = new Harness({ peers: { desktop: active({ workers: ["coder"] }) } }, ["planner", "coder*2"]);
    harnesses.push(h);
    assert.ok(sendMessage(h.store, h.cfg, { from: "coder-2", to: "desktop/planner", body: "x" }).ok);
    assert.ok(!sendMessage(h.store, h.cfg, { from: "planner", to: "desktop/planner", body: "x" }).ok);
    const reply = serveRelay(h.store, h.cfg, "desktop", {
      v: 1,
      workers: [],
      push: [{ id: "mp1", from: "planner", to: "coder", time: 1, body: "task", reply_to: null, thread_id: "tp1", hops: 1 }],
      ack: [],
      human: false,
    });
    assert.deepEqual(reply.accepted, ["mp1"]);
    assert.deepEqual(reply.workers, [{ name: "coder", role: "test worker coder (a pool of 2 workers)" }]);
    assert.equal(h.store.queued("coder").length, 1, "waits in the pool for a free member");
  });

  test("the system prompt lists the remote workers only to workers allowed to message them", () => {
    const { pc } = machines();
    const planner = pc.cfg.workers.find((w) => w.name === "planner")!;
    const coder = pc.cfg.workers.find((w) => w.name === "coder")!;
    assert.match(systemPromptAppend(pc.cfg, planner), /- desktop\/<worker>: workers on the machine "desktop" \(their names are not known yet\)/);
    const dirs = new Map([["desktop", [{ name: "planner", role: "plans there" }]]]);
    const text = systemPromptAppend(pc.cfg, planner, dirs);
    assert.match(text, /## Workers on other machines/);
    assert.match(text, /- desktop\/planner: plans there\n {2}Messages to and from "desktop" are relayed about every 0.05 s/);
    assert.ok(!systemPromptAppend(pc.cfg, coder, dirs).includes("other machines"));
  });
});

describe("relay", () => {
  test("a message crosses, the answer comes back in the same thread, and both sides settle", async () => {
    const { pc, desk, link } = machines();
    desk.behaviors.set("planner", (s, text) => s.turn({ during: () => s.sendMessage("pc/planner", "answer from desktop", idOf(text)) }));
    pc.start();
    desk.start();
    const q = sendMessage(pc.store, pc.cfg, { from: "planner", to: "desktop/planner", body: "question" });
    assert.ok(q.ok);
    pc.manager.kick();

    await desk.until(() => desk.store.message(q.id)?.status === "done", "delivered on the desktop");
    const there = desk.msg(q.id);
    assert.equal(there.from_name, "pc/planner");
    assert.equal(there.to_name, "planner");
    assert.match(desk.session("planner").sent[0], /from=pc\/planner/);
    await pc.until(() => pc.msg(q.id).status === "done", "pc marks it sent");

    await pc.until(() => pc.store.log({ worker: "planner", limit: 10 }).some((m) => m.from_name === "desktop/planner" && m.status === "done"), "answer delivered on the pc");
    const answer = pc.store.log({ worker: "planner", limit: 10 }).find((m) => m.from_name === "desktop/planner")!;
    assert.equal(answer.thread_id, pc.msg(q.id).thread_id);
    assert.equal(answer.reply_to, q.id);
    assert.equal(answer.hops, 2);
    await desk.until(() => desk.msg(answer.id).status === "done", "the desktop's copy acked");
    assert.equal(desk.msg(answer.id).to_name, "pc/planner");

    // Directories were exchanged: each side now knows whom it may message.
    assert.deepEqual(pc.store.peerDirectory("desktop"), [{ name: "planner", role: "test worker planner" }]);
    assert.deepEqual(desk.store.peerDirectory("pc"), [{ name: "planner", role: "test worker planner" }]);
    const settled = link.rounds;
    await sleep(30);
    assert.ok(link.rounds <= settled + 1, "idle: rounds only every pollSec");
    assert.equal(pc.events("relay").length >= 2, true);
  });

  test("an unreachable peer: mail waits, one event, then everything goes when it is back", async () => {
    const { pc, desk, link } = machines();
    link.down = true;
    pc.start();
    const q = pc.send("desktop/planner", "are you there?");
    await pc.until(() => link.rounds >= 3, "retries");
    assert.equal(pc.msg(q).status, "outbound");
    assert.equal(pc.events("relay-failed").length, 1, "logged once per outage");
    assert.equal(pc.store.peer("desktop")!.failures >= 3, true);
    assert.match(pc.store.peer("desktop")!.last_error!, /Connection timed out/);

    link.down = false;
    await pc.until(() => pc.msg(q).status === "done", "sent once reachable");
    assert.equal(desk.msg(q).from_name, "pc/human");
    assert.equal(pc.events("relay-ok").length, 1);
    assert.equal(pc.store.peer("desktop")!.failures, 0);
  });

  test("lost replies: rounds repeat, nothing is stored twice", async () => {
    const { pc, desk, link } = machines();
    const out = sendMessage(desk.store, desk.cfg, { from: "planner", to: "pc/planner", body: "from desktop" });
    assert.ok(out.ok);
    const q = pc.send("desktop/planner", "to desktop", "human");
    link.loseReply = true;
    await assert.rejects(relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []), /connection reset/);
    await assert.rejects(relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []), /connection reset/);
    assert.equal(pc.msg(q).status, "outbound", "not marked sent without a reply");
    link.loseReply = false;
    const r1 = await relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []);
    assert.deepEqual([r1.sent, r1.received, r1.ack], [1, 1, [out.id]]);
    // The ack is lost too: the desktop offers the message again; it is not stored twice.
    const r2 = await relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []);
    assert.deepEqual([r2.sent, r2.received, r2.ack], [0, 0, [out.id]]);
    const r3 = await relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, r2.ack);
    assert.deepEqual(r3.ack, []);
    assert.equal(desk.msg(out.id).status, "done");
    assert.equal(desk.store.log({ thread: desk.msg(q).thread_id, limit: 10 }).length, 1, "pushed three times, stored once");
    assert.equal(pc.store.queued("planner").length, 1);
  });

  test("the receiver checks every message: allowed recipients, no posing as system, its own sender prefix", () => {
    const { pc, desk } = machines();
    // pc's directory of the desktop is not known yet, so the send is accepted locally, then refused there.
    const q = sendMessage(pc.store, pc.cfg, { from: "planner", to: "desktop/coder", body: "x" });
    assert.ok(q.ok);
    return relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []).then((r) => {
      assert.equal(r.refused, 1);
      assert.equal(pc.msg(q.id).status, "failed");
      const note = pc.store.queued("planner")[0];
      assert.equal(note.from_name, "system");
      assert.match(note.body, /NOT delivered: the machine "desktop" refused it \(unknown recipient "coder"/);
      assert.equal(desk.store.message(q.id), undefined);

      const wire = (over: Partial<WireMessage>): WireMessage => ({ id: `m${Math.random().toString(36).slice(2)}`, from: "planner", to: "planner", time: 1, body: "b", reply_to: null, thread_id: "tx", hops: 1, ...over });
      const bad = [wire({ from: "system" }), wire({ from: "desktop/planner" }), wire({ to: "human" }), wire({ id: "bad id!" }), wire({ body: " " })];
      const reply = serveRelay(desk.store, desk.cfg, "pc", { v: 1, workers: [], push: bad, ack: [], human: false });
      assert.equal(reply.rejected.length, bad.length, JSON.stringify(reply.rejected));
      assert.equal(reply.accepted.length, 0);
      const ok = wire({ from: "human" });
      assert.deepEqual(serveRelay(desk.store, desk.cfg, "pc", { v: 1, workers: [], push: [ok], ack: [], human: false }).accepted, [ok.id]);
      assert.equal(desk.msg(ok.id).from_name, "pc/human", "the peer's human is never this machine's human");
      // A different message under a used id is refused, not merged.
      const clash = serveRelay(desk.store, desk.cfg, "pc", { v: 1, workers: [], push: [{ ...ok, body: "other" }], ack: [], human: false });
      assert.match(clash.rejected[0].error, /already used by another message/);
      assert.throws(() => serveRelay(desk.store, desk.cfg, "laptop", { v: 1, workers: [], push: [], ack: [], human: false }), /no peer "laptop"/);
      assert.throws(() => serveRelay(desk.store, desk.cfg, "pc", { v: 9 }), /version 9/);
    });
  });

  test("MAX_HOPS holds across machines: the receiver blocks a thread over the limit", async () => {
    const { pc, desk } = machines();
    desk.cfg.maxHops = 2;
    const a = pc.send("planner", "start"); // hops 1 on the pc
    const b = sendMessage(pc.store, pc.cfg, { from: "planner", to: "desktop/planner", body: "hop 2", replyTo: a });
    assert.ok(b.ok);
    // The desktop already has more of this thread than the pc knows about.
    desk.store.insertMessage({ id: "mlocal", from_name: "coder", to_name: "planner", time: 1, body: "x", reply_to: null, thread_id: pc.msg(a).thread_id, hops: 2, status: "done" });
    await relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []);
    assert.equal(desk.msg(b.id).status, "blocked");
    assert.equal(desk.msg(b.id).hops, 3);
    assert.match(desk.humanInbox()[0].body, /limit 2.*NOT delivered/);
    assert.equal(pc.msg(b.id).status, "done", "handled there, so not resent");
  });

  test("forwardHuman: the peer's messages for the human reach this inbox, and the human answers across", async () => {
    const { pc, desk } = machines({ pc: { forwardHuman: true } });
    const q = sendMessage(desk.store, desk.cfg, { from: "coder", to: "human", body: "need a decision" });
    assert.ok(q.ok);
    const r = await relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []);
    assert.equal(r.received, 1);
    const got = pc.humanInbox()[0];
    assert.deepEqual([got.id, got.from_name, got.body], [q.id, "desktop/coder", "need a decision"]);
    await relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, r.ack);
    assert.equal(desk.msg(q.id).status, "done", "read here, so not unread there");

    // The human answers the desktop's coder; the directory lists only planner, so as the human use the planner.
    const ans = sendMessage(pc.store, pc.cfg, { from: "human", to: "desktop/planner", body: "go ahead", replyTo: q.id });
    assert.ok(ans.ok);
    await relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []);
    assert.equal(desk.msg(ans.id).from_name, "pc/human");
    assert.equal(desk.msg(ans.id).thread_id, desk.msg(q.id).thread_id);

    // Without forwardHuman nothing for the human is fetched.
    pc.cfg.peers.desktop.forwardHuman = false;
    sendMessage(desk.store, desk.cfg, { from: "planner", to: "human", body: "stays here" });
    const r2 = await relayRound(pc.store, pc.cfg, "desktop", pc.manager["deps"].relay, []);
    assert.equal(r2.received, 0);
    assert.equal(desk.humanInbox().length, 1);
  });

  test("the passive side never relays by itself", async () => {
    const { desk } = machines();
    desk.start();
    const r = sendMessage(desk.store, desk.cfg, { from: "planner", to: "pc/planner", body: "waits for the pc" });
    assert.ok(r.ok);
    await sleep(50);
    assert.equal(desk.msg(r.id).status, "outbound");
    assert.equal(desk.events("relay-failed").length + desk.events("relay").length, 0);
  });
});

describe("several machines, any of them off", () => {
  /**
   * pc connects to desk1 and desk2; desk1 connects to desk2. Each machine has a
   * "planner" that may cross. `off` machines refuse connections; `asleep` ones
   * hang until the ssh call gives up.
   */
  function network() {
    const hs = new Map<string, Harness>();
    const off = new Set<string>();
    const asleep = new Set<string>();
    const transport =
      (self: string): RelayTransport =>
      async (peerName, _peer, request) => {
        if (asleep.has(peerName)) {
          await sleep(400);
          throw new Error("ssh timed out after 60 s");
        }
        if (off.has(peerName)) throw new Error("ssh exited with 255: Connection refused");
        const target = hs.get(peerName)!;
        return JSON.stringify(serveRelay(target.store, target.cfg, self, JSON.parse(request)));
      };
    const mk = (name: string, peers: Record<string, PeerConfig>) => {
      const h = new Harness({ machine: name, peers }, ["planner"], { relay: transport(name) });
      hs.set(name, h);
      harnesses.push(h);
      // Every planner answers a new question from another machine (not an answer: no reply_to).
      h.behaviors.set("planner", (s, text) => {
        const from = /from=(\w+\/\w+)/.exec(text)?.[1];
        s.turn({ during: () => from && !text.includes("reply_to=") && s.sendMessage(from, `answer from ${name}`, idOf(text)) });
      });
      return h;
    };
    const pc = mk("pc", { desk1: active({ as: "pc" }), desk2: active({ as: "pc" }) });
    const desk1 = mk("desk1", { pc: passive(), desk2: active({ as: "desk1" }) });
    const desk2 = mk("desk2", { pc: passive(), desk1: passive() });
    return { pc, desk1, desk2, off, asleep };
  }

  const answered = (h: Harness, from: string) =>
    h.store.log({ worker: "planner", limit: 50 }).some((m) => m.from_name === from && m.to_name === "planner" && m.status === "done");

  test("the connecting machine is off: the other two keep talking", async () => {
    const { desk1, desk2 } = network();
    // pc never starts (shut down); its machines just see no rounds from it.
    desk1.start();
    desk2.start();
    desk1.send("desk2/planner", "from desk1", "planner");
    await desk1.until(() => answered(desk1, "desk2/planner"), "desk2 answered desk1");
    sendMessage(desk2.store, desk2.cfg, { from: "planner", to: "desk1/planner", body: "desk2 starts a thread" });
    await desk1.until(() => answered(desk2, "desk1/planner"), "desk1 answered desk2");
    sendMessage(desk2.store, desk2.cfg, { from: "planner", to: "pc/planner", body: "for the pc, later" });
    await sleep(100);
    assert.equal(desk2.store.outboundCount("pc"), 1, "mail for the pc waits for it");
  });

  test("one peer asleep (ssh hangs) or off: the others are not held up", async () => {
    const { pc, desk1, desk2, asleep, off } = network();
    asleep.add("desk1");
    pc.start();
    desk2.start();
    pc.send("desk1/planner", "waits", "planner");
    const t0 = Date.now();
    pc.send("desk2/planner", "goes now", "planner");
    await pc.until(() => answered(pc, "desk2/planner"), "desk2 answered while desk1 hangs");
    assert.ok(Date.now() - t0 < 400, "not behind desk1's hanging round");
    assert.equal(pc.store.outboundCount("desk1"), 1);

    // The hanging round gives up; desk1 is now plainly off. desk2 still works.
    await pc.until(() => pc.events("relay-failed", "desk1").length === 1, "desk1's round failed");
    asleep.delete("desk1");
    off.add("desk1");
    pc.send("desk2/planner", "again", "planner");
    await pc.until(() => pc.store.log({ worker: "planner", limit: 50 }).filter((m) => m.from_name === "desk2/planner").length === 2, "second answer");
    await sleep(100);
    assert.equal(pc.events("relay-failed", "desk1").length, 1, "logged once, however many rounds fail");
    assert.equal(pc.events("relay-failed", "desk2").length, 0);

    // desk1 wakes up: what waited for it goes, and it answers.
    off.delete("desk1");
    desk1.start();
    await pc.until(() => answered(pc, "desk1/planner"), "desk1 answered after waking");
  });
});

describe("relay and shutdown mode", () => {
  const setup = () => {
    const calls: number[] = [];
    const m = machines({ pcConfig: { cacheTtlSec: 0.05 }, pcDeps: { shutdownComputer: async () => void calls.push(Date.now()) } });
    m.pc.behaviors.set("planner", (s) => s.turn({ during: () => s.sendMessage("desktop/planner", "result") }));
    m.pc.store.setMeta("shutdown_mode", "1");
    return { ...m, calls };
  };

  test("mail for an unreachable peer does not keep the computer on", async () => {
    const { pc, link, calls } = setup();
    link.down = true;
    pc.start();
    pc.send("planner", "work");
    await pc.until(() => calls.length === 1, "shutdown");
    assert.equal(pc.store.outboundCount("desktop"), 1, "it waits for the next time both are on");
  });

  test("mail for a reachable peer is sent before the computer turns off", async () => {
    const { pc, link, calls } = setup();
    let release!: () => void;
    link.hold = new Promise((r) => (release = r));
    pc.start();
    pc.send("planner", "work");
    await pc.until(() => pc.worker("planner").state === "CLOSED" && pc.store.outboundCount("desktop") === 1, "planner done, mail waiting");
    await sleep(100);
    assert.equal(calls.length, 0, "held while the mail is unsent");
    link.hold = null;
    release();
    await pc.until(() => calls.length === 1, "shutdown after sending");
    assert.equal(pc.store.outboundCount("desktop"), 0);
  });
});

describe("awm relay (CLI)", () => {
  test("reads one request on stdin and prints one JSON reply; errors are JSON too", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-relay-cli-"));
    try {
      const cfgFile = path.join(dir, "awm.config.json");
      fs.writeFileSync(cfgFile, JSON.stringify({ machine: "desktop", workers: [{ name: "planner", role: "plans", workdir: "w" }], peers: { pc: { passive: true, workers: ["planner"] } } }));
      const run = (args: string[], input: string) =>
        spawnSync(process.execPath, ["--no-warnings", CLI_PATH, ...args], { input, encoding: "utf8", env: { ...process.env, AWM_CONFIG: cfgFile } });
      const msg: WireMessage = { id: "mabc1", from: "planner", to: "planner", time: 1, body: "hello; $(rm -rf /) 'quoted'", reply_to: null, thread_id: "tabc1", hops: 1 };
      const ok = run(["relay", "--peer", "pc"], JSON.stringify({ v: 1, workers: [{ name: "planner", role: "plans on pc" }], push: [msg], ack: [], human: false }));
      assert.equal(ok.status, 0, ok.stderr);
      const reply = parseReply(ok.stdout);
      assert.deepEqual(reply.accepted, ["mabc1"]);
      assert.deepEqual(reply.workers, [{ name: "planner", role: "plans" }]);
      assert.equal(ok.stdout.trim().split("\n").length, 1, "one line on stdout");

      const bad = run(["relay", "--peer", "laptop"], "{}");
      assert.equal(bad.status, 1);
      assert.throws(() => parseReply(bad.stdout), /no peer "laptop"/);
      const garbage = run(["relay", "--peer", "pc"], "not json");
      assert.equal(garbage.status, 1);
      assert.match(JSON.parse(garbage.stdout).error, /JSON/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
