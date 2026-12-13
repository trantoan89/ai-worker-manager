import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import { keepWarmFor, loadConfig } from "../src/config.ts";
import {
  breakEvenRefreshes,
  CacheProxy,
  isMainThread,
  MAIN_THREAD_MARK,
  priceOf,
  refreshCost,
  type CacheProxyLike,
  type RefreshResult,
  type Usage,
  type WarmEntry,
} from "../src/keepwarm.ts";
import type { ManagerDeps } from "../src/manager.ts";
import { Harness } from "./harness.ts";

// ------------------------------------------------------------------ prices

describe("keep-warm prices", () => {
  test("break-even refreshes per model", () => {
    assert.equal(breakEvenRefreshes(priceOf("claude-opus-5-5")!), 24);
    assert.equal(breakEvenRefreshes(priceOf("claude-sonnet-5-5")!), 24);
    assert.equal(breakEvenRefreshes(priceOf("claude-fable-5-2")!), 49);
    assert.equal(breakEvenRefreshes(priceOf("claude-sonnet-4-6")!), 11.5);
    assert.equal(priceOf("claude-opus-5-5[1m]"), priceOf("claude-opus-5-5"));
    assert.equal(priceOf("claude-unknown-1"), undefined);
  });

  test("a refresh costs its reads (and any write)", () => {
    const p = priceOf("claude-opus-5-5")!;
    assert.equal(refreshCost(p, { input_tokens: 0, cache_read_input_tokens: 1_000_000 }), 0.2);
    assert.equal(refreshCost(p, { cache_creation_input_tokens: 1_000_000 }), 5);
  });
});

// ------------------------------------------------------------------ config

describe("keepWarm config", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "awm-kw-"));
  const write = (d: string, extra: object) => {
    const f = path.join(d, "awm.config.json");
    fs.writeFileSync(f, JSON.stringify({ workers: [{ name: "a", role: "x", workdir: "." }, { name: "b", role: "y", workdir: "." }], ...extra }));
    return f;
  };

  test("defaults, top level and per-worker overrides", () => {
    const d = dir();
    try {
      let c = loadConfig(write(d, {}));
      assert.deepEqual(c.keepWarm, { enabled: false, minContextTokens: 30_000 });
      assert.equal(keepWarmFor(c, c.workers[0]).enabled, false);
      c = loadConfig(write(d, { keepWarm: { enabled: true, maxIdleMin: 60 } }));
      assert.deepEqual(keepWarmFor(c, c.workers[0]), { enabled: true, maxIdleMin: 60, minContextTokens: 30_000 });
      c = loadConfig(
        write(d, {
          keepWarm: true,
          workers: [
            { name: "a", role: "x", workdir: ".", keepWarm: false },
            { name: "b", role: "y", workdir: ".", keepWarm: { maxIdleMin: 30 } },
          ],
        }),
      );
      assert.equal(keepWarmFor(c, c.workers[0]).enabled, false);
      assert.deepEqual(keepWarmFor(c, c.workers[1]), { enabled: true, maxIdleMin: 30, minContextTokens: 30_000 });
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test("bad values are rejected", () => {
    const d = dir();
    try {
      assert.throws(() => loadConfig(write(d, { keepWarm: "yes" })), /keepWarm must be true, false or an object/);
      assert.throws(() => loadConfig(write(d, { keepWarm: { maxIdleMin: 0 } })), /maxIdleMin must be a positive number/);
      assert.throws(() => loadConfig(write(d, { keepWarm: { minutes: 5 } })), /unknown key "minutes"/);
      assert.throws(
        () => loadConfig(write(d, { workers: [{ name: "a", role: "x", workdir: ".", keepWarm: { enabled: 1 } }] })),
        /a: keepWarm.enabled must be true or false/,
      );
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ the proxy, against a fake API

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

/** A fake API under a path prefix (like a gateway base URL): streams answers, answers max_tokens 0 with usage. */
async function fakeApi() {
  const seen: Seen[] = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid key" } }));
        return;
      }
      if (body.max_tokens === 0) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ content: [], stop_reason: "max_tokens", usage: { input_tokens: 3, output_tokens: 0, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      setTimeout(() => res.end("event: message_stop\ndata: {}\n\n"), 5);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    seen,
    url: `http://127.0.0.1:${port}/gw/anthropic`,
    setStatus: (s: number) => (status = s),
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

const mainBody = (extra: object = {}) => ({
  model: "claude-opus-5-5",
  max_tokens: 64_000,
  stream: true,
  system: [{ type: "text", text: "You are Claude Code." }, { type: "text", text: `You are the worker "alice" in a team of AI workers ${MAIN_THREAD_MARK}.` }],
  tools: [{ name: "Bash", input_schema: { type: "object" } }],
  messages: [{ role: "user", content: "hi" }],
  ...extra,
});

async function post(base: string, p: string, body: object, headers: Record<string, string> = {}) {
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "k1", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
}

describe("cache proxy", () => {
  test("tells the worker's own requests from helpers and subagents", () => {
    assert.equal(isMainThread(mainBody()), true);
    assert.equal(isMainThread(mainBody({ tools: [] })), false, "no tools: a helper request");
    assert.equal(isMainThread(mainBody({ system: "You are a subagent." })), false);
    assert.equal(isMainThread({ ...mainBody(), system: `x ${MAIN_THREAD_MARK}` }), true, "system as a string");
  });

  test("forwards requests, keeps the last main-thread one and replays it with max_tokens 0", async () => {
    const api = await fakeApi();
    const proxy = new CacheProxy();
    try {
      await proxy.start();
      const base = proxy.route("alice", api.url);
      assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/w\/alice$/);

      const r = await post(base, "/v1/messages?beta=true", mainBody(), { "x-claude-code-session-id": "sid-1" });
      assert.equal(r.status, 200);
      assert.match(r.text, /message_stop/, "the stream is passed through");
      assert.equal(api.seen[0].url, "/gw/anthropic/v1/messages?beta=true", "upstream path prefix kept");
      assert.equal(api.seen[0].headers["x-api-key"], "k1");
      assert.equal(api.seen[0].headers.host, new URL(api.url).host, "host is the upstream's");

      const e1 = proxy.last("alice")!;
      assert.equal(e1.sessionId, "sid-1");
      assert.equal(e1.model, "claude-opus-5-5");

      // A helper request (no tools) does not replace it; neither does a refused one.
      await post(base, "/v1/messages?beta=true", { model: "claude-haiku-4-5", max_tokens: 10, messages: [] });
      api.setStatus(401);
      await post(base, "/v1/messages?beta=true", mainBody({ messages: [{ role: "user", content: "refused" }] }));
      api.setStatus(200);
      assert.equal(proxy.last("alice")!.id, e1.id);

      const res = await proxy.refresh("alice");
      assert.deepEqual(res, { ok: true, usage: { input_tokens: 3, output_tokens: 0, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 } });
      const replay = api.seen.at(-1)!;
      assert.equal(replay.url, "/gw/anthropic/v1/messages?beta=true");
      assert.equal(replay.body.max_tokens, 0);
      assert.equal("stream" in replay.body, false);
      assert.deepEqual(replay.body.messages, mainBody().messages);
      assert.equal(replay.headers["x-api-key"], "k1");
      assert.equal(replay.headers["x-claude-code-session-id"], "sid-1");

      // A newer request replaces it.
      await post(base, "/v1/messages?beta=true", mainBody({ messages: [{ role: "user", content: "next" }] }), { "x-claude-code-session-id": "sid-1" });
      assert.ok(proxy.last("alice")!.id > e1.id);

      // Refused refresh: reported, not thrown.
      api.setStatus(401);
      const bad = (await proxy.refresh("alice")) as Extract<RefreshResult, { ok: false }>;
      assert.equal(bad.ok, false);
      assert.equal(bad.status, 401);
      assert.equal(bad.error, "invalid key");
      api.setStatus(200);

      // invalidate: dropped, and a request that started before it is not stored when it ends.
      proxy.invalidate("alice");
      assert.equal(proxy.last("alice"), undefined);
      assert.equal((await proxy.refresh("alice")).ok, false);

      // Unknown worker: 404, nothing forwarded.
      const n = api.seen.length;
      assert.equal((await post(base.replace("/w/alice", "/w/nobody"), "/v1/messages", mainBody())).status, 404);
      assert.equal(api.seen.length, n);
    } finally {
      proxy.stop();
      api.close();
    }
  });

  test("a request in flight when the worker's context changes is not kept", async () => {
    // The upstream answers slowly; invalidate() lands while the request runs.
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => setTimeout(() => res.end("{}"), 100));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const proxy = new CacheProxy();
    try {
      await proxy.start();
      const base = proxy.route("alice", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
      const p = post(base, "/v1/messages", mainBody());
      await sleep(30);
      proxy.invalidate("alice");
      await p;
      assert.equal(proxy.last("alice"), undefined);
    } finally {
      proxy.stop();
      server.close();
      server.closeAllConnections();
    }
  });
});

// ------------------------------------------------------------------ the scheduler, with a fake proxy

/** Sees each fake main-thread API response (Harness.onApi) as a stored request. */
class FakeProxy implements CacheProxyLike {
  readonly entries = new Map<string, WarmEntry>();
  readonly routes = new Map<string, string>();
  readonly refreshes: { worker: string; at: number }[] = [];
  readonly invalidated: string[] = [];
  model = "claude-opus-5-5";
  usage: Usage = { input_tokens: 3, output_tokens: 0, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 0 };
  fail?: { status: number; error: string };
  started = false;
  stopped = false;
  /** How long before the response the stored request started (the real proxy keeps the request's start). */
  lead = 0;
  private id = 1;

  attach(h: Harness) {
    h.onApi = (s) => this.entries.set(s.worker, { id: this.id++, sessionId: s.sessionId, model: this.model, startedAt: Date.now() - this.lead });
  }
  async start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
  }
  route(worker: string, upstream: string) {
    this.routes.set(worker, upstream);
    return `http://127.0.0.1:1/w/${worker}`;
  }
  last(worker: string) {
    return this.entries.get(worker);
  }
  invalidate(worker: string) {
    this.entries.delete(worker);
    this.invalidated.push(worker);
  }
  async refresh(worker: string): Promise<RefreshResult> {
    this.refreshes.push({ worker, at: Date.now() });
    if (this.fail) return { ok: false, ...this.fail };
    return { ok: true, usage: this.usage };
  }
}

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

/** Cache lifetime 400 ms, refresh due 200 ms after the last request; maxIdleMin 0.01 = 600 ms = 3 refreshes. */
function setup(over: Partial<Harness["cfg"]> = {}, workers = ["alice", "bob"], deps: Partial<ManagerDeps> = {}) {
  const proxy = new FakeProxy();
  h = new Harness(
    { cacheTtlSec: 0.4, cacheMarginSec: 0.2, keepWarm: { enabled: true, minContextTokens: 0, maxIdleMin: 0.01 }, ...over },
    workers,
    { cacheProxy: () => proxy, ...deps },
  );
  proxy.attach(h);
  // Each turn ends with text: a turn on the human's mail then replies to the human (who may answer soon).
  for (const w of workers) h.behaviors.set(w, (s, text) => (text === "/compact" ? s.compact(10_000) : s.turn({ text: "done" })));
  return { h, proxy };
}

const warmRows = (hh: Harness) =>
  hh.store.db.prepare("SELECT * FROM usage WHERE kind = 'keep-warm' ORDER BY time").all() as unknown as { cost_usd: number; cache_read_tokens: number; start_time: number }[];

describe("keeping caches warm", () => {
  test("a resting worker waiting for the human is refreshed until its horizon, without a slot", async () => {
    const { h, proxy } = setup();
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.events("keep-warm-end", "alice").length === 1, "keep-warm ends", 4_000);

    assert.equal(proxy.started, true);
    // The base URL the worker would use without the proxy (this test runs without settings.json auth).
    assert.equal(proxy.routes.get("alice"), process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com");
    assert.equal(h.session("alice").options.env!.ANTHROPIC_BASE_URL, "http://127.0.0.1:1/w/alice");

    assert.equal(proxy.refreshes.length, 3);
    for (let i = 1; i < 3; i++) assert.ok(proxy.refreshes[i].at - proxy.refreshes[i - 1].at >= 195, "one refresh per (ttl - margin)");
    assert.equal(h.worker("alice").state, "CLOSED", "closed at the cache lifetime as usual; refreshes go on");
    assert.match(h.events("keep-warm-start", "alice")[0].detail ?? "", /100000 tokens .* up to 3 refreshes/);
    assert.match(h.events("keep-warm-end", "alice")[0].detail ?? "", /horizon reached \(3 refreshes\); 3 refresh\(es\), \$0\.0600/);

    const rows = warmRows(h);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => Math.abs(r.cost_usd - 0.020012) < 1e-9 && r.cache_read_tokens === 100_000));
    assert.equal(h.worker("alice").last_api_time, rows[2].start_time, "last_api_time = start of the last refresh");

    await sleep(500);
    assert.equal(proxy.refreshes.length, 3, "nothing after the horizon");
  });

  test("mail while warm: delivered with T2, and keep-warm ends as the worker works again", async () => {
    const { h, proxy } = setup({ keepWarm: { enabled: true, minContextTokens: 0, maxIdleMin: 1 } });
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.worker("alice").state === "CLOSED" && proxy.refreshes.length >= 2, "closed and kept warm", 4_000);
    // 60K: over t1 (50K), under t2 (80K). Cold, it would be compacted before the delivery.
    h.tokensBySession.set(h.session("alice").sessionId!, 60_000);
    const n = proxy.refreshes.length;
    await h.until(() => proxy.refreshes.length > n, "the next refresh");
    h.send("alice", "again");
    await h.until(() => h.humanInbox().length === 2, "second reply");
    assert.equal(h.events("compact-start", "alice").length, 0, "warm: T2 applies, no compaction");
    await h.until(() => h.events("keep-warm-end", "alice").length === 1, "keep-warm-end");
    assert.match(h.events("keep-warm-end", "alice")[0].detail ?? "", /working again, on the warm cache/);
  });

  test("closing does not move last_api_time back past a refresh: mail right after the close is delivered warm", async () => {
    // Refresh due 400 ms after the last request, cache lifetime 600 ms: at the close the refresh is 200 ms old.
    const { h, proxy } = setup({ cacheTtlSec: 0.6, cacheMarginSec: 0.2, keepWarm: { enabled: true, minContextTokens: 0, maxIdleMin: 1 } });
    // 60K: over t1 (50K), under t2 (80K). Kept warm, it waits (no idle compaction).
    h.behaviors.set("alice", (s, text) => (text === "/compact" ? s.compact(10_000) : s.turn({ text: "done", during: () => (s.tokens = 59_000) })));
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.events("close", "alice").length === 1, "closed at its own cache lifetime", 4_000);
    assert.equal(proxy.refreshes.length, 1);
    assert.equal(h.worker("alice").last_api_time, warmRows(h)[0].start_time, "the refresh's start, not the session's last call");
    h.send("alice", "again");
    await h.until(() => h.humanInbox().length === 2, "second reply");
    assert.equal(h.events("compact-start", "alice").length, 0, h.logs.join("\n"));
  });

  test("when the team is done, only a worker that waits for the human is kept warm", async () => {
    const { h, proxy } = setup({ keepWarm: { enabled: true, minContextTokens: 0, maxIdleMin: 1 } });
    h.start();
    h.send("alice", "do this", "bob"); // alice's answer goes to nobody: the team is then done
    await h.until(() => h.worker("alice").state === "CLOSED", "alice closed", 4_000);
    await sleep(700);
    // While alice was open the team was not done: at most the refreshes before she closed.
    assert.ok(proxy.refreshes.length <= 2, `refreshes: ${proxy.refreshes.length}`);
    const n = proxy.refreshes.length;
    await sleep(500);
    assert.equal(proxy.refreshes.length, n, "none once the team is done");
    if (n) assert.match(h.events("keep-warm-end", "alice")[0].detail ?? "", /the team is done/);
  });

  test("idle compaction waits while refreshes go on, then compacts on the last refresh's cache", async () => {
    const { h, proxy } = setup();
    // The request starts before its response: keep-warm is due a little before the session's own cache margin.
    proxy.lead = 30;
    // The turn leaves 60K: over t1.
    h.behaviors.set("alice", (s, text) => (text === "/compact" ? s.compact(10_000) : s.turn({ text: "done", during: () => (s.tokens = 59_000) })));
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.events("compact-done", "alice").length === 1, "idle compaction", 4_000);

    assert.equal(proxy.refreshes.length, 3, h.logs.join("\n"));
    const at = (kind: string) => h.events(kind, "alice")[0].time;
    assert.ok(at("compact-start") >= at("keep-warm-end"), "no compaction before keep-warm stops");
    // Due one (ttl - margin) after the last refresh: 200 ms of its 400 ms cache are left.
    assert.ok(at("compact-start") - proxy.refreshes[2].at >= 190, `${at("compact-start") - proxy.refreshes[2].at} ms`);
    assert.match(h.events("compact-start", "alice")[0].detail ?? "", /T1 \(50000\), idle, cache expires in/);
    // Closed at its own cache lifetime while kept warm, then opened again just to compact.
    assert.deepEqual(
      h.events("close", "alice").map((e) => e.detail),
      ["idle past cache lifetime", "compacted while idle, before the cache expired"],
    );
    assert.equal(h.sessionsOf("alice").length, 2);
    assert.equal(h.session("alice").options.resume, h.sessionsOf("alice")[0].sessionId, "the same session, resumed");
    assert.ok(proxy.invalidated.includes("alice"), "the compaction drops the stored request");
    await sleep(700);
    assert.equal(proxy.refreshes.length, 3, "nothing to keep warm after it");
  });

  test("over T2: compacted as soon as it is idle, not kept warm", async () => {
    const { h, proxy } = setup({ keepWarm: { enabled: true, minContextTokens: 0, maxIdleMin: 1 } });
    // 90K: over t2 (80K).
    h.behaviors.set("alice", (s, text) => (text === "/compact" ? s.compact(10_000) : s.turn({ text: "done", during: () => (s.tokens = 89_000) })));
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.events("compact-done", "alice").length === 1, "compacted", 4_000);
    assert.match(h.events("compact-start", "alice")[0].detail ?? "", /T2 \(80000\), idle/);
    await h.until(() => h.worker("alice").state === "CLOSED", "closed");
    assert.deepEqual(
      h.events("close", "alice").map((e) => e.detail),
      ["compacted while idle, over T2"],
    );
    await sleep(500);
    assert.equal(proxy.refreshes.length, 0, "nothing kept warm");
  });

  test("a closed worker over T2 is compacted at its refresh instead of refreshed", async () => {
    const { h, proxy } = setup({ keepWarm: { enabled: true, minContextTokens: 0, maxIdleMin: 1 } });
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.worker("alice").state === "CLOSED" && proxy.refreshes.length >= 1, "closed and kept warm", 4_000);
    // It grew over T2 without the manager compacting it (e.g. it closed before this rule existed).
    h.tokensBySession.set(h.session("alice").sessionId!, 90_000);
    h.store.updateWorker("alice", { context_tokens: 90_000 });
    const n = proxy.refreshes.length;
    await h.until(() => h.events("compact-done", "alice").length === 1, "compacted", 2_000);
    assert.equal(proxy.refreshes.length, n, "no refresh after it went over T2");
    assert.match(h.events("compact-start", "alice")[0].detail ?? "", /90000 tokens >= T2 \(80000\), idle/);
    assert.match(h.events("keep-warm-end", "alice")[0].detail ?? "", /over T2, compacted instead/);
    await h.until(() => h.worker("alice").state === "CLOSED", "closed again");
    assert.equal(h.session("alice").options.resume, h.sessionsOf("alice")[0].sessionId, "the same session, resumed");
  });

  test("when the team is done, a kept-warm worker is compacted before the cache expires", async () => {
    const { h, proxy } = setup({ keepWarm: { enabled: true, minContextTokens: 0, maxIdleMin: 1 } });
    // alice's answer goes to nobody: once she closes, the team is done.
    h.behaviors.set("alice", (s, text) => (text === "/compact" ? s.compact(10_000) : s.turn({ text: "done", during: () => (s.tokens = 59_000) })));
    h.start();
    h.send("alice", "do this", "bob");
    await h.until(() => h.events("compact-done", "alice").length === 1, "idle compaction", 4_000);
    assert.match(h.events("keep-warm-end", "alice")[0].detail ?? "", /the team is done/);
    assert.ok(proxy.refreshes.length >= 1);
    assert.equal(h.events("close", "alice").at(-1)?.detail, "compacted while idle, before the cache expired");
    await h.until(() => h.worker("alice").state === "CLOSED", "closed again");
  });

  test("without a free slot, one worker at a time is opened beyond M to compact, then closed; the next one after it", async () => {
    // Two slots while alice and bob work side by side, so that their horizons end together; then one.
    const { h, proxy } = setup({ maxOpen: 2 }, ["alice", "bob", "carol"]);
    // alice and bob leave 60K (over t1); their compaction takes 100 ms, so the two would overlap.
    for (const w of ["alice", "bob"]) {
      h.behaviors.set(w, (s, text) =>
        text === "/compact" ? setTimeout(() => s.compact(10_000), 100) : s.turn({ text: "done", during: () => (s.tokens = 59_000) }),
      );
    }
    // carol works the whole time: she holds the only slot.
    h.behaviors.set("carol", (s) => s.turn({ text: "done", delayMs: 3_000 }));
    h.start();
    h.send("alice", "hi");
    h.send("bob", "hi");
    await h.until(() => h.events("close", "alice").length === 1 && h.events("close", "bob").length === 1, "both closed", 4_000);
    h.cfg.maxOpen = 1;
    h.send("carol", "work");
    await h.until(() => h.worker("carol").state === "BUSY", "carol holds the slot");
    let most = 0;
    const hh = h;
    const watch = setInterval(() => (most = Math.max(most, hh.store.workers().filter((r) => r.state !== "CLOSED").length)), 2);
    try {
      await h.until(() => h.events("keep-warm-end", "alice").length === 1 && h.events("keep-warm-end", "bob").length === 1, "both horizons", 4_000);
      // alice's and bob's own closes, then the extra session's.
      await h.until(() => h.events("close").length === 3, "the extra session closed", 2_000);
      // The other one gets the extra session next if its cache still has time left (compactWarmClosed).
      await sleep(250);
    } finally {
      clearInterval(watch);
    }

    const compacted = ["alice", "bob"]
      .filter((w) => h.events("compact-done", w).length === 1)
      .sort((a, b) => h.events("compact-start", a)[0].time - h.events("compact-start", b)[0].time);
    assert.ok(compacted.length >= 1, h.logs.join("\n"));
    for (const w of compacted) {
      assert.match(h.events("compact-start", w)[0].detail ?? "", /cache expires in \d+ s, opened beyond M/);
      assert.equal(h.events("close", w).at(-1)?.detail, "compacted while idle, before the cache expired");
      assert.equal(h.worker(w).state, "CLOSED");
    }
    if (compacted.length === 2) {
      const [first, second] = compacted;
      assert.ok(h.events("compact-start", second)[0].time >= h.events("close", first).at(-1)!.time, "one after the other");
    }
    assert.equal(most, 2, `carol plus one extra session at a time\n${h.logs.join("\n")}`);
    assert.equal(h.worker("carol").state, "BUSY", "carol was not disturbed");
    assert.ok(proxy.refreshes.length >= 2);
  });

  test("shutdown mode compacts a kept-warm worker at or over T1 before it powers off", async () => {
    const calls: number[] = [];
    const { h } = setup({ keepWarm: { enabled: true, minContextTokens: 0, maxIdleMin: 1 } }, ["alice", "bob"], {
      shutdownComputer: async () => void calls.push(Date.now()),
    });
    // 60K: over t1. alice answers the human, so she is kept warm even once the team is done.
    h.behaviors.set("alice", (s, text) => (text === "/compact" ? s.compact(10_000) : s.turn({ text: "done", during: () => (s.tokens = 59_000) })));
    h.store.setMeta("shutdown_mode", "1");
    h.start();
    h.send("alice", "hi");
    await h.until(() => calls.length === 1, "powered off", 4_000);

    const at = (kind: string) => h.events(kind, "alice").at(-1)!.time;
    assert.deepEqual(
      h.events("close", "alice").map((e) => e.detail),
      ["idle past cache lifetime", "compacted while idle, before the cache expired"],
    );
    assert.ok(at("compact-done") <= h.events("shutdown-computer")[0].time, "compacted before the power-off");
    assert.match(h.events("keep-warm-end", "alice")[0].detail ?? "", /shutdown mode, compacted before power-off/);
    assert.equal(h.worker("alice").context_tokens, 10_000);
    assert.equal(h.worker("alice").state, "CLOSED");
  });

  test("no refreshes while the daily budget is spent", async () => {
    const { h, proxy } = setup({ dailyBudgetUsd: 0.1 });
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.events("budget-paused").length === 1, "budget reached");
    await sleep(800);
    assert.equal(proxy.refreshes.length, 0);
  });

  test("a failed refresh ends it; an unknown model is skipped and reported once", async () => {
    const { h, proxy } = setup();
    proxy.fail = { status: 400, error: "max_tokens: 0 not allowed here" };
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.events("keep-warm-failed", "alice").length === 1, "failure reported", 4_000);
    assert.match(h.events("keep-warm-failed", "alice")[0].detail ?? "", /400: max_tokens: 0 not allowed here/);
    await sleep(500);
    assert.equal(proxy.refreshes.length, 1);

    proxy.model = "claude-unknown-9";
    h.send("bob", "hi");
    h.send("alice", "again");
    await h.until(() => h.events("keep-warm-skip").length === 1, "skip reported", 4_000);
    await sleep(600);
    assert.equal(h.events("keep-warm-skip").length, 1, "once per model");
    assert.equal(proxy.refreshes.length, 1);
  });

  test("only workers with keepWarm on go through the proxy; it stops with the daemon", async () => {
    const { h, proxy } = setup({ keepWarm: { enabled: false, minContextTokens: 0 } });
    h.cfg.workers[0].keepWarm = true;
    h.start();
    h.send("alice", "hi");
    h.send("bob", "hi");
    await h.until(() => h.humanInbox().length === 2, "replies");
    assert.equal(h.session("alice").options.env!.ANTHROPIC_BASE_URL, "http://127.0.0.1:1/w/alice");
    assert.notEqual(h.session("bob").options.env!.ANTHROPIC_BASE_URL, "http://127.0.0.1:1/w/bob");
    assert.deepEqual([...proxy.routes.keys()], ["alice"]);
    await h.stop();
    assert.equal(proxy.stopped, true);
  });

  test("no proxy when no worker keeps its cache warm", async () => {
    const { h, proxy } = setup({ keepWarm: { enabled: false, minContextTokens: 0 } });
    h.start();
    h.send("alice", "hi");
    await h.until(() => h.humanInbox().length === 1, "reply");
    assert.equal(proxy.started, false);
    assert.equal(h.session("alice").options.env!.ANTHROPIC_BASE_URL, process.env.ANTHROPIC_BASE_URL);
  });
});
