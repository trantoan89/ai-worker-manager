/**
 * Keeping prompt caches warm (DESIGN.md §20).
 *
 * Workers reach the API through a pass-through proxy on localhost
 * (ANTHROPIC_BASE_URL = http://127.0.0.1:<port>/w/<worker>). The proxy keeps
 * each worker's last main-thread request in memory. A refresh sends it again
 * with `max_tokens: 0` and no streaming: the API reads the cached prefix,
 * writes nothing, generates nothing and restarts the cache's 5-minute TTL
 * (probe t11, DESIGN.md §16.4).
 */
import http from "node:http";
import https from "node:https";

/** `keepWarm` in the config, top level or per worker (DESIGN.md §20). */
export interface KeepWarmConfig {
  enabled: boolean;
  /** Stop refreshing after this many idle minutes. Unset = the break-even point for the model's prices. */
  maxIdleMin?: number;
  /** Do not refresh a worker with less context than this. */
  minContextTokens: number;
}

export const KEEP_WARM_DEFAULTS: KeepWarmConfig = { enabled: false, minContextTokens: 30_000 };

/** Base input, cache-read and output prices, $ per million tokens. A 5-minute cache write is 1.25x input. */
export interface Price {
  input: number;
  cacheRead: number;
  output: number;
}

/** List prices (claude-api skill, models.md). Other models, and Haiku 5.5 with its tiered input price, are not kept warm, and `awm cost` does not split their spend. */
export const PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, cacheRead: 0.2, output: 40 },
  "claude-mythos-5-2": { input: 8, cacheRead: 0.2, output: 40 },
  "claude-fable-5-1": { input: 10, cacheRead: 0.25, output: 50 },
  "claude-mythos-5-1": { input: 10, cacheRead: 0.25, output: 50 },
  "claude-fable-5": { input: 10, cacheRead: 1, output: 50 },
  "claude-mythos-5": { input: 10, cacheRead: 1, output: 50 },
  "claude-opus-5-5": { input: 4, cacheRead: 0.2, output: 20 },
  "claude-opus-5": { input: 5, cacheRead: 0.5, output: 25 },
  "claude-opus-4-8": { input: 5, cacheRead: 0.5, output: 25 },
  "claude-opus-4-7": { input: 5, cacheRead: 0.5, output: 25 },
  "claude-opus-4-6": { input: 5, cacheRead: 0.5, output: 25 },
  "claude-sonnet-5-5": { input: 2, cacheRead: 0.1, output: 10 },
  "claude-sonnet-5": { input: 2, cacheRead: 0.2, output: 10 },
  "claude-sonnet-4-6": { input: 3, cacheRead: 0.3, output: 15 },
  "claude-haiku-4-5": { input: 1, cacheRead: 0.1, output: 5 },
};

export const CACHE_WRITE_FACTOR = 1.25;

/** The price of a model id as it appears in a request ("claude-opus-5-5", "claude-opus-5-5[1m]"). */
export function priceOf(model: string | undefined): Price | undefined {
  if (!model) return undefined;
  return PRICES[model.replace(/\[.*\]$/, "").trim()];
}

/**
 * How many refreshes cost as much as one cold start: a cold start writes the
 * context at 1.25x input instead of reading it, a refresh reads it once.
 */
export function breakEvenRefreshes(p: Price): number {
  // Rounded: 4 * 1.25 - 0.2 is not exactly 4.8 in floating point, and the caller floors this.
  return Math.round(((CACHE_WRITE_FACTOR * p.input - p.cacheRead) / p.cacheRead) * 1e6) / 1e6;
}

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** Dollar cost of a refresh's usage (it has no output). */
export function refreshCost(p: Price, u: Usage): number {
  const input = (u.input_tokens ?? 0) * p.input;
  const read = (u.cache_read_input_tokens ?? 0) * p.cacheRead;
  const write = (u.cache_creation_input_tokens ?? 0) * p.input * CACHE_WRITE_FACTOR;
  return (input + read + write) / 1e6;
}

/** A worker's last main-thread request, as the manager sees it. */
export interface WarmEntry {
  /** Increases with every stored request: a new one starts a new idle period. */
  id: number;
  /** `x-claude-code-session-id` of the request. */
  sessionId?: string;
  model?: string;
  /** When the request started: the cache's lifetime counts from there. */
  startedAt: number;
}

export type RefreshResult = { ok: true; usage: Usage } | { ok: false; status: number; error: string };

/** What the manager needs from the proxy (tests use a fake). */
export interface CacheProxyLike {
  start(): Promise<void>;
  stop(): void;
  /** Sends the worker's requests through the proxy to `upstream`; returns the base URL for its session. */
  route(worker: string, upstream: string): string;
  last(worker: string): WarmEntry | undefined;
  /** Drops the stored request and ignores requests that started before now (the prefix changed: compaction, attach, reset). */
  invalidate(worker: string): void;
  refresh(worker: string): Promise<RefreshResult>;
}

/** Text in every worker's own system prompt (src/prompt.ts), and not in a subagent's. */
export const MAIN_THREAD_MARK = "run by AI Worker Manager";

/** Not forwarded and not replayed: hop-by-hop headers and the ones the proxy sets itself. */
const HOP_HEADERS = new Set(["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "content-length"]);

interface Stored extends WarmEntry {
  upstream: string;
  /** Path below the worker prefix, with its query ("/v1/messages?beta=true"). */
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}

/** Whether a parsed request body is the worker's own conversation (not a subagent's or a helper's). */
export function isMainThread(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as { system?: unknown; tools?: unknown; messages?: unknown };
  if (!Array.isArray(b.tools) || !b.tools.length || !Array.isArray(b.messages)) return false;
  const system = typeof b.system === "string" ? b.system : Array.isArray(b.system) ? b.system.map((x: { text?: unknown }) => (typeof x?.text === "string" ? x.text : "")).join("\n") : "";
  return system.includes(MAIN_THREAD_MARK);
}

/** The localhost proxy (DESIGN.md §20). */
export class CacheProxy implements CacheProxyLike {
  private server?: http.Server;
  private port = 0;
  private readonly upstreams = new Map<string, string>();
  private readonly stored = new Map<string, Stored>();
  /** Requests that started before this are not stored (see invalidate). */
  private readonly validFrom = new Map<string, number>();
  private nextId = 1;
  private readonly agents = { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true }) };
  private readonly log: (line: string) => void;
  private readonly refreshTimeoutMs: number;

  constructor(log: (line: string) => void = () => {}, refreshTimeoutMs = 60_000) {
    this.log = log;
    this.refreshTimeoutMs = refreshTimeoutMs;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => this.handle(req, res));
    server.on("clientError", (_e, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
  }

  stop(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.agents.http.destroy();
    this.agents.https.destroy();
  }

  route(worker: string, upstream: string): string {
    if (!this.server) throw new Error("cache proxy not started");
    this.upstreams.set(worker, upstream);
    return `http://127.0.0.1:${this.port}/w/${encodeURIComponent(worker)}`;
  }

  last(worker: string): WarmEntry | undefined {
    const s = this.stored.get(worker);
    return s && { id: s.id, sessionId: s.sessionId, model: s.model, startedAt: s.startedAt };
  }

  invalidate(worker: string): void {
    this.stored.delete(worker);
    this.validFrom.set(worker, Date.now());
  }

  async refresh(worker: string): Promise<RefreshResult> {
    const s = this.stored.get(worker);
    if (!s) return { ok: false, status: 0, error: "no request to replay" };
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(s.body.toString("utf8"));
    } catch (e) {
      return { ok: false, status: 0, error: `stored request is not JSON: ${String(e)}` };
    }
    // max_tokens 0 is rejected with stream: true (and the answer is not needed anyway).
    delete body.stream;
    body.max_tokens = 0;
    const headers: Record<string, string> = { ...s.headers, "content-type": "application/json" };
    delete headers["accept-encoding"]; // fetch decodes only some encodings
    try {
      const r = await fetch(joinUrl(s.upstream, s.path), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.refreshTimeoutMs),
      });
      const text = await r.text();
      let j: { usage?: Usage; error?: { message?: string } } = {};
      try {
        j = JSON.parse(text);
      } catch {
        /* keep the raw text */
      }
      if (!r.ok) return { ok: false, status: r.status, error: j.error?.message ?? text.slice(0, 300) };
      return { ok: true, usage: j.usage ?? {} };
    } catch (e) {
      return { ok: false, status: 0, error: String((e as Error)?.message ?? e) };
    }
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const startedAt = Date.now();
    const m = /^\/w\/([^/?]+)(\/.*)?$/.exec(req.url ?? "");
    const worker = m ? decodeURIComponent(m[1]) : undefined;
    const upstream = worker ? this.upstreams.get(worker) : undefined;
    if (!worker || !upstream) {
      req.resume();
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "awm cache proxy: unknown worker" } }));
      return;
    }
    const rest = m![2] ?? "/";
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("error", () => res.destroy());
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined || HOP_HEADERS.has(k)) continue;
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
      }
      const target = new URL(joinUrl(upstream, rest));
      const lib = target.protocol === "https:" ? https : http;
      const up = lib.request(
        target,
        { method: req.method, headers: { ...headers, "content-length": String(body.length) }, agent: target.protocol === "https:" ? this.agents.https : this.agents.http },
        (ur) => {
          res.writeHead(ur.statusCode ?? 502, ur.headers);
          ur.pipe(res);
          ur.on("end", () => {
            if ((ur.statusCode ?? 0) >= 200 && (ur.statusCode ?? 0) < 300) this.remember(worker, upstream, rest, req, headers, body, startedAt);
          });
          ur.on("error", () => res.destroy());
        },
      );
      up.on("error", (e) => {
        if (res.headersSent) return res.destroy();
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: `awm cache proxy: ${e.message}` } }));
      });
      // The client gave up (e.g. the turn was interrupted): stop the upstream request too.
      res.on("close", () => {
        if (!res.writableFinished) up.destroy();
      });
      up.end(body);
    });
  }

  /** Stores a successful main-thread /v1/messages request as the worker's last one. */
  private remember(worker: string, upstream: string, rest: string, req: http.IncomingMessage, headers: Record<string, string>, body: Buffer, startedAt: number) {
    if (req.method !== "POST" || !/^\/v1\/messages(\?|$)/.test(rest)) return;
    if (startedAt < (this.validFrom.get(worker) ?? 0)) return;
    const prev = this.stored.get(worker);
    if (prev && prev.startedAt > startedAt) return;
    let parsed: { model?: unknown; max_tokens?: unknown };
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return;
    }
    if (!isMainThread(parsed)) return;
    const sid = req.headers["x-claude-code-session-id"];
    this.stored.set(worker, {
      id: this.nextId++,
      sessionId: typeof sid === "string" ? sid : undefined,
      model: typeof parsed.model === "string" ? parsed.model : undefined,
      startedAt,
      upstream,
      path: rest,
      headers,
      body,
    });
  }
}

/** Upstream base URL (which may have a path) + request path. */
function joinUrl(base: string, rest: string): string {
  const u = new URL(base);
  const [p, q] = rest.split("?", 2) as [string, string | undefined];
  u.pathname = u.pathname.replace(/\/$/, "") + p;
  u.search = q ? `?${q}` : "";
  return u.toString();
}
