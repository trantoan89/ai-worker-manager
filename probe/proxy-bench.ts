/**
 * How much latency the keep-warm proxy (src/keepwarm.ts, DESIGN.md §20) adds
 * to a worker's API calls. No API calls: a fake streaming API stands in.
 *
 *   node --no-warnings probe/proxy-bench.ts [reps]
 *
 * Three processes, as in production (the proxy lives in the daemon, the client
 * is the worker's Claude Code process, the API is remote):
 *   - upstream: fake /v1/messages that reads the body, then streams 100 SSE
 *     events 10 ms apart (about one second of output);
 *   - proxy: a CacheProxy routing worker "w" (and "load") to the upstream;
 *   - driver (this process): sends the same request direct and through the
 *     proxy, interleaved, and times response headers, first event, end and the
 *     largest gap between events.
 * Then a stutter test: one stream through the proxy while other workers'
 * near-full-context requests go through the same proxy.
 */
import { fork, type ChildProcess } from "node:child_process";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { CacheProxy, MAIN_THREAD_MARK } from "../src/keepwarm.ts";

const role = process.argv[2];
const EVENTS = 100;
const EVENT_GAP_MS = 10;

// ---------------------------------------------------------------- child roles

// ---------------------------------------------------------------- driver

function child(args: string[]): Promise<{ cp: ChildProcess; first: Record<string, unknown> }> {
  const cp = fork(import.meta.filename, args, { execArgv: ["--no-warnings"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
  return new Promise((resolve, reject) => {
    cp.once("message", (first) => resolve({ cp, first: first as Record<string, unknown> }));
    cp.once("error", reject);
  });
}

function ask(cp: ChildProcess, cmd: string): Promise<Record<string, number>> {
  return new Promise((resolve) => {
    cp.once("message", (m) => resolve(m as Record<string, number>));
    cp.send({ cmd });
  });
}

/** A main-thread request body of about `bytes` bytes, shaped like Claude Code's (many content blocks). */
function body(bytes: number): Buffer {
  const tools = Array.from({ length: 14 }, (_, i) => ({ name: `Tool${i}`, description: "d".repeat(800), input_schema: { type: "object", properties: { a: { type: "string" } } } }));
  const b = {
    model: "claude-opus-5-5",
    max_tokens: 128000,
    stream: true,
    system: [{ type: "text", text: `You are a worker run by AI Worker Manager. ${MAIN_THREAD_MARK}. ${"s".repeat(8000)}` }],
    tools,
    messages: [] as unknown[],
  };
  const block = "lorem ipsum dolor sit amet ".repeat(80); // ~2 KB per message
  let size = JSON.stringify(b).length;
  while (size < bytes) {
    const role = b.messages.length % 2 ? "assistant" : "user";
    const m = { role, content: [{ type: "text", text: block }] };
    b.messages.push(m);
    size += JSON.stringify(m).length + 1;
  }
  return Buffer.from(JSON.stringify(b));
}

type Sample = { hdr: number; first: number; end: number; maxGap: number };
const agent = new http.Agent({ keepAlive: true });

function request(base: string, payload: Buffer): Promise<Sample> {
  const url = new URL(base.replace(/\/$/, "") + "/v1/messages?beta=true");
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.request(url, { method: "POST", agent, headers: { "content-type": "application/json", "content-length": String(payload.length), "x-claude-code-session-id": "bench" } }, (res) => {
      const hdr = performance.now() - t0;
      let first = 0;
      let last = 0;
      let maxGap = 0;
      res.on("data", () => {
        const now = performance.now();
        if (!first) first = now - t0;
        else maxGap = Math.max(maxGap, now - last);
        last = now;
      });
      res.on("end", () => resolve({ hdr, first, end: performance.now() - t0, maxGap }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const f = (x: number) => x.toFixed(1).padStart(7);

async function driver() {
  const reps = Number(process.argv[2] ?? 40);
  const up = await child(["upstream"]);
  const upstream = `http://127.0.0.1:${up.first.port}`;
  const up2 = await child(["upstream"]);
  const px = await child(["proxy", upstream, `http://127.0.0.1:${up2.first.port}`]);
  const urls = px.first.urls as { w: string; load: string };
  try {
    console.log(`reps=${reps} per arm; stream = ${EVENTS} events x ${EVENT_GAP_MS} ms; times in ms (median / p95)\n`);
    console.log("body      JSON.parse | arm     resp headers      first event        end of stream      max event gap");
    const sizes: [string, number][] = [["50 KB", 50_000], ["1 MB", 1_000_000], ["3.9 MB", 3_900_000]];
    for (const [label, bytes] of sizes) {
      const payload = body(bytes);
      const tp = performance.now();
      JSON.parse(payload.toString("utf8"));
      const parseMs = performance.now() - tp;
      for (let i = 0; i < 3; i++) await request(upstream, payload), await request(urls.w, payload); // warm up
      const arms: Record<string, Sample[]> = { direct: [], proxy: [] };
      for (let i = 0; i < reps; i++) {
        const order = i % 2 ? (["direct", "proxy"] as const) : (["proxy", "direct"] as const);
        for (const a of order) arms[a].push(await request(a === "direct" ? upstream : urls.w, payload));
      }
      for (const a of ["direct", "proxy"] as const) {
        const s = arms[a];
        const col = (k: keyof Sample) => `${f(pct(s.map((x) => x[k]), 50))} /${f(pct(s.map((x) => x[k]), 95))}`;
        console.log(`${a === "direct" ? label.padEnd(9) + (f(parseMs) + "   ") : " ".repeat(19)} | ${a.padEnd(6)} ${col("hdr")}  ${col("first")}  ${col("end")}  ${col("maxGap")}`);
      }
      const d = (k: keyof Sample) => pct(arms.proxy.map((x) => x[k]), 50) - pct(arms.direct.map((x) => x[k]), 50);
      console.log(`${" ".repeat(19)} | added  ${f(d("hdr"))}           ${f(d("first"))}           ${f(d("end"))}           ${f(d("maxGap"))}\n`);
    }

    // Stutter: one worker streaming through the proxy while others send near-full contexts through it.
    const big = body(3_900_000);
    const small = body(50_000);
    const stutter = async (loadVia: string | undefined) => {
      const gaps: number[] = [];
      for (let i = 0; i < 10; i++) {
        const stream = request(urls.w, small);
        const load: Promise<Sample>[] = [];
        if (loadVia) for (let k = 0; k < 4; k++) (await sleep(150), load.push(request(loadVia, big)));
        gaps.push((await stream).maxGap);
        await Promise.all(load);
      }
      return { gaps };
    };
    const quiet = await stutter(undefined);
    const loaded = await stutter(urls.load);
    console.log("stutter: max gap between events of one stream through the proxy (10 runs; 10 ms is the upstream's own spacing)");
    console.log(`  proxy idle otherwise:             median ${f(pct(quiet.gaps, 50))}  worst ${f(Math.max(...quiet.gaps))}`);
    console.log(`  + 4 x 3.9 MB requests via proxy:  median ${f(pct(loaded.gaps, 50))}  worst ${f(Math.max(...loaded.gaps))}`);
    console.log(`proxy process RSS ${(await ask(px.cp, "rss")).rssMb.toFixed(0)} MB`);
  } finally {
    agent.destroy();
    up.cp.kill();
    up2.cp.kill();
    px.cp.kill();
  }
}

// ---------------------------------------------------------------- dispatch

if (role === "upstream") {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      const filler = "x".repeat(150);
      // Busy-wait pacing: on Windows setTimeout(10) fires every ~15-30 ms. Blocks this
      // process, so the stutter test sends its load to a second upstream.
      const t0 = performance.now();
      for (let i = 0; i < EVENTS; i++) {
        while (performance.now() < t0 + i * EVENT_GAP_MS);
        res.write(`event: content_block_delta\ndata: {"type":"content_block_delta","i":${i},"t":"${filler}"}\n\n`);
        await new Promise((r) => setImmediate(r));
      }
      res.end();
    });
  });
  server.keepAliveTimeout = 60_000;
  server.listen(0, "127.0.0.1", () => process.send!({ port: (server.address() as { port: number }).port }));
} else if (role === "proxy") {
  const proxy = new CacheProxy();
  await proxy.start();
  const urls = { w: proxy.route("w", process.argv[3]), load: proxy.route("load", process.argv[4]) };
  process.on("message", () => process.send!({ rssMb: process.memoryUsage().rss / 1e6 }));
  process.send!({ urls });
} else {
  await driver();
}
