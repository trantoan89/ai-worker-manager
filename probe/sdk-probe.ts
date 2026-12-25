/**
 * Probe for the open items in DESIGN.md §16.4.
 *
 *   npx tsx probe/sdk-probe.ts [t1|t3|t4|t5|t7|t8|t9|t10|t11|t12|t13|all] [t9 case: 429|529|401|down] [t11: quick|cold] [t12: pairs]
 *
 * Every test runs in an isolated CLAUDE_CONFIG_DIR under .probe/, so the
 * human's ~/.claude (hooks, transcripts, settings) is never read or touched.
 * Auth (apiKeyHelper + ANTHROPIC_BASE_URL) is copied from ~/.claude/settings.json
 * and passed explicitly, the way worker sessions will get it.
 *
 * Item 6 (Python `resume` with ClaudeSDKClient) is N/A: we chose TypeScript.
 */
import {
  query,
  type Options,
  type Query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
  type Settings,
} from "@anthropic-ai/claude-agent-sdk";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { CacheProxy, MAIN_THREAD_MARK } from "../src/keepwarm.ts";

// ---------------------------------------------------------------- config

const ROOT = path.resolve(import.meta.dirname, "..");
const PROBE = path.join(ROOT, ".probe");
const WORK = path.join(PROBE, "work"); // cwd of probe sessions
const CONFIG = path.join(PROBE, "config"); // isolated CLAUDE_CONFIG_DIR
const MODEL = process.env.AWM_PROBE_MODEL ?? "claude-opus-5-5";

const userSettings = JSON.parse(
  fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf8"),
) as { apiKeyHelper?: string; env?: Record<string, string> };
const API_KEY_HELPER = userSettings.apiKeyHelper;
const BASE_URL = userSettings.env?.ANTHROPIC_BASE_URL;

/** Settings every worker gets (DESIGN.md §16.1), plus per-test extras. */
function workerSettings(extra: Partial<Settings> = {}, autoCompactWindow: number | "auto" = 500_000): Settings {
  return {
    ...(API_KEY_HELPER ? { apiKeyHelper: API_KEY_HELPER } : {}),
    modelSettings: { [MODEL]: { effortLevel: "low", autoCompactWindow } },
    ...extra,
  } as Settings;
}

/** Parent env minus this Claude Code session's own variables (ids, messaging socket/token). */
function cleanEnv(configDir: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "CLAUDECODE" || k === "CLAUDE_PID" || k === "CLAUDE_EFFORT") continue;
    if (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_GIT_BASH_PATH") continue;
    env[k] = v;
  }
  return {
    ...env,
    CLAUDE_CONFIG_DIR: configDir,
    ...(BASE_URL ? { ANTHROPIC_BASE_URL: BASE_URL } : {}),
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
  };
}

function options(p: { configDir?: string; settings?: Settings; resume?: string } = {}): Options {
  return {
    cwd: WORK,
    model: MODEL,
    resume: p.resume,
    settingSources: [],
    settings: p.settings ?? workerSettings(),
    env: cleanEnv(p.configDir ?? CONFIG),
    permissionMode: "dontAsk",
    allowedTools: ["Bash", "Read"],
    stderr: (d) => stderrTail.push(d),
  };
}
const stderrTail: string[] = [];

// ---------------------------------------------------------------- session helper

class Inbox implements AsyncIterable<SDKUserMessage> {
  private q: SDKUserMessage[] = [];
  private wake?: () => void;
  private done = false;
  push(text: string) {
    this.q.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage);
    this.wake?.();
  }
  end() {
    this.done = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.q.length) yield this.q.shift()!;
      if (this.done) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = undefined;
    }
  }
}

type Logged = { t: number; m: SDKMessage };

/** One long-lived SDK session in streaming-input mode, with a message log. */
class Probe {
  readonly q: Query;
  readonly log: Logged[] = [];
  readonly t0 = Date.now();
  private inbox = new Inbox();
  private listeners = new Set<() => void>();
  ended = false;
  error?: unknown;

  constructor(opts: Options) {
    this.q = query({ prompt: this.inbox, options: opts });
    void this.pump();
  }

  private async pump() {
    try {
      for await (const m of this.q) {
        this.log.push({ t: Date.now(), m });
        this.listeners.forEach((f) => f());
      }
    } catch (e) {
      this.error = e;
    } finally {
      this.ended = true;
      this.listeners.forEach((f) => f());
    }
  }

  /** First message at index >= from matching pred, or null on timeout / stream end. */
  waitFor(pred: (m: SDKMessage) => boolean, timeoutMs: number, from = 0): Promise<SDKMessage | null> {
    return new Promise((resolve) => {
      const check = () => {
        const hit = this.log.slice(from).find((l) => pred(l.m));
        if (hit || this.ended) finish(hit?.m ?? null);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      const finish = (v: SDKMessage | null) => {
        clearTimeout(timer);
        this.listeners.delete(check);
        resolve(v);
      };
      this.listeners.add(check);
      check();
    });
  }

  async turn(text: string, timeoutMs = 240_000): Promise<SDKResultMessage> {
    const from = this.log.length;
    this.inbox.push(text);
    const r = await this.waitFor((m) => m.type === "result", timeoutMs, from);
    if (!r) throw new Error(`no result within ${timeoutMs} ms; error=${String(this.error)}; stderr=${stderrTail.slice(-5).join("")}`);
    return r as SDKResultMessage;
  }

  /** Sends a prompt without waiting for its result. */
  turnNoWait(text: string) {
    this.inbox.push(text);
  }

  init() {
    return this.log.find((l) => l.m.type === "system" && l.m.subtype === "init")?.m as
      | Extract<SDKMessage, { type: "system"; subtype: "init" }>
      | undefined;
  }

  close() {
    this.inbox.end();
    this.q.close();
  }

  /** Compact timeline of the log from index `from`: "+12.3s system/task_started ...". */
  timeline(from = 0) {
    return this.log.slice(from).map(({ t, m }) => {
      const sub = "subtype" in m ? `/${(m as { subtype: string }).subtype}` : "";
      let info = "";
      if (m.type === "system" && m.subtype === "background_tasks_changed") info = ` tasks=${m.tasks.length}`;
      if (m.type === "system" && m.subtype === "session_state_changed") info = ` state=${m.state}`;
      if (m.type === "system" && m.subtype === "task_notification") info = ` status=${m.status}`;
      if (m.type === "result") info = ` ${m.subtype}`;
      if (m.type === "assistant") {
        const txt = m.message.content
          .map((b) => (b.type === "text" ? b.text : `[${b.type}${b.type === "tool_use" ? ":" + b.name : ""}]`))
          .join(" ");
        info = ` ${txt.slice(0, 80)}`;
      }
      return `+${((t - this.t0) / 1000).toFixed(1)}s ${m.type}${sub}${info}`;
    });
  }
}

const resultText = (r: SDKResultMessage) => ("result" in r ? String(r.result) : `<${r.subtype}>`);
const bashPath = (p: string) => p.replaceAll("\\", "/");

function report(name: string, data: unknown) {
  fs.writeFileSync(path.join(PROBE, `result-${name}.json`), JSON.stringify(data, null, 2));
  console.log(`\n=== ${name} ===\n${JSON.stringify(data, null, 2)}`);
}

/** Run the CLI non-interactively in an isolated config dir. */
function cli(args: string[], configDir: string, settings: Settings) {
  const settingsFile = path.join(PROBE, `cli-settings-${randomUUID()}.json`);
  fs.writeFileSync(settingsFile, JSON.stringify(settings));
  try {
    const r = spawnSync(
      "claude",
      [...args, "--setting-sources", "project", "--settings", settingsFile, "--model", MODEL, "--permission-mode", "dontAsk"],
      { cwd: WORK, env: cleanEnv(configDir) as NodeJS.ProcessEnv, encoding: "utf8", timeout: 240_000 },
    );
    return { status: r.status, stdout: r.stdout, stderr: r.stderr?.slice(-2000) };
  } finally {
    fs.rmSync(settingsFile, { force: true });
  }
}

// ---------------------------------------------------------------- tests

/** Items 1+2: apiKeyHelper and autoCompactWindow passed via the `settings` option. */
async function t1() {
  const out: Record<string, unknown> = {};
  for (const acw of [500_000, "auto"] as const) {
    const p = new Probe(options({ settings: workerSettings({}, acw) }));
    try {
      const r = await p.turn("Reply with just: OK");
      const usage = await p.q.getContextUsage({ detail: "summary" });
      const scalars = Object.fromEntries(
        Object.entries(usage).filter(([, v]) => typeof v !== "object" || v === null),
      );
      out[`autoCompactWindow=${acw}`] = {
        apiKeySource: p.init()?.apiKeySource,
        model: p.init()?.model,
        result: r.subtype,
        text: resultText(r),
        contextUsage: scalars,
      };
    } finally {
      p.close();
    }
  }
  report("t1-settings-auth-and-autocompact", out);
}

/** Item 3: does the cleanupPeriodDays sweep run in SDK sessions, and is age = creation or last write? */
async function t3() {
  const dir = path.join(PROBE, "config-cleanup");
  fs.rmSync(dir, { recursive: true, force: true });
  const proj = path.join(dir, "projects", "D--fake-project");
  fs.mkdirSync(proj, { recursive: true });

  const cases = {
    oldCreated_oldWritten: { created: -10, written: -10 },
    oldCreated_newWritten: { created: -10, written: 0 },
    newCreated_oldWritten: { created: 0, written: -10 },
    newCreated_newWritten: { created: 0, written: 0 },
  };
  const files: Record<string, string> = {};
  for (const [name, c] of Object.entries(cases)) {
    const id = randomUUID();
    const f = path.join(proj, `${id}.jsonl`);
    fs.writeFileSync(
      f,
      JSON.stringify({ type: "user", sessionId: id, message: { role: "user", content: "probe" }, timestamp: new Date().toISOString() }) + "\n",
    );
    // Node cannot set birthtime; PowerShell can (Windows only).
    execFileSync("powershell", [
      "-NoProfile",
      "-Command",
      `$f = Get-Item -LiteralPath '${f}'; $f.CreationTime = (Get-Date).AddDays(${c.created}); $f.LastWriteTime = (Get-Date).AddDays(${c.written})`,
    ]);
    files[name] = f;
  }
  const exists = () => Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.existsSync(f)]));
  const stats = Object.fromEntries(
    Object.entries(files).map(([k, f]) => {
      const s = fs.statSync(f);
      return [k, { birthtime: s.birthtime.toISOString(), mtime: s.mtime.toISOString() }];
    }),
  );

  const settings = workerSettings({ cleanupPeriodDays: 1 });
  const p = new Probe(options({ configDir: dir, settings }));
  let sdkResult: string;
  try {
    sdkResult = (await p.turn("Reply with just: OK")).subtype;
    await sleep(5_000);
  } finally {
    p.close();
  }
  await sleep(3_000);
  const afterSdk = exists();

  let afterCli: Record<string, boolean> | string = "skipped (SDK session already deleted something)";
  let cliRun: unknown;
  if (Object.values(afterSdk).every(Boolean)) {
    cliRun = cli(["-p", "Reply with just: OK", "--output-format", "json"], dir, settings);
    await sleep(3_000);
    afterCli = exists();
  }
  report("t3-cleanup-sweep", { fileTimes: stats, sdkResult, existsAfterSdkSession: afterSdk, existsAfterCliPrint: afterCli, cliRun });
}

/** Item 4: does an idle long-lived session wake up by itself when a background shell finishes? */
async function t4() {
  const p = new Probe(options());
  try {
    const r1 = await p.turn(
      "Use the Bash tool with run_in_background set to true to run exactly: sleep 15 && echo BG_DONE\n" +
        "Do not wait for it, check on it, or run anything else. After starting it, reply with just: STARTED",
    );
    const idx = p.log.length;
    const second = await p.waitFor((m) => m.type === "result", 90_000, idx);
    report("t4-idle-wake", {
      firstTurn: r1.subtype,
      wokeUpByItself: !!second,
      secondTurnText: second ? resultText(second as SDKResultMessage) : null,
      timeline: p.timeline(),
    });
  } finally {
    p.close();
  }
}

/** Item 5: what happens to a running background shell when the session is closed? */
async function t5() {
  const hb = path.join(PROBE, "heartbeat.txt");
  fs.rmSync(hb, { force: true });
  const lines = () => (fs.existsSync(hb) ? fs.readFileSync(hb, "utf8").trim().split("\n").length : 0);
  const p = new Probe(options());
  let closed = false;
  try {
    const r1 = await p.turn(
      "Use the Bash tool with run_in_background set to true to run exactly:\n" +
        `for i in $(seq 1 40); do date +%s >> '${bashPath(hb)}'; sleep 1; done\n` +
        "Do not wait for it or check on it. After starting it, reply with just: STARTED",
    );
    await sleep(4_000);
    const beforeClose = lines();
    const bgSet = p.log.filter((l) => l.m.type === "system" && l.m.subtype === "background_tasks_changed").at(-1);
    p.close();
    closed = true;
    await sleep(6_000);
    const sixSecAfter = lines();
    await sleep(6_000);
    const twelveSecAfter = lines();
    report("t5-bg-shell-on-close", {
      firstTurn: r1.subtype,
      lastBackgroundTasksChanged: bgSet?.m,
      heartbeatLines: { beforeClose, sixSecAfter, twelveSecAfter },
      survivesClose: twelveSecAfter > sixSecAfter,
      timeline: p.timeline(),
    });
  } finally {
    if (!closed) p.close();
  }
}

/** Item 7: SDK session -> CLI --resume (human attach) -> SDK resume again (detach). */
async function t7() {
  const a = new Probe(options());
  let sid: string;
  try {
    const r = await a.turn("Remember the codeword ALPHA-7. Reply with just: OK");
    sid = r.session_id;
  } finally {
    a.close();
  }
  await sleep(2_000);

  const c = cli(["-p", "Also remember the codeword BETA-9. Reply with just: OK", "--resume", sid, "--output-format", "json"], CONFIG, workerSettings());
  let cliSid: string | undefined;
  try {
    cliSid = JSON.parse(c.stdout).session_id;
  } catch {
    /* reported below */
  }

  const b = new Probe(options({ resume: cliSid ?? sid }));
  try {
    const r = await b.turn("List every codeword I asked you to remember, comma-separated, nothing else.");
    const text = resultText(r);
    const transcripts = fs
      .readdirSync(path.join(CONFIG, "projects"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".jsonl") && (f.includes(sid) || (cliSid && f.includes(cliSid))));
    report("t7-cli-resume-roundtrip", {
      sdkSessionId: sid,
      cliExit: c.status,
      cliSessionId: cliSid,
      sameSessionIdAfterCliResume: cliSid === sid,
      sdkResumeSessionId: r.session_id,
      recalled: text,
      sawAlpha: text.includes("ALPHA-7"),
      sawBeta: text.includes("BETA-9"),
      transcripts,
      cliStderr: c.status === 0 ? undefined : c.stderr,
    });
  } finally {
    b.close();
  }
}

/** Item 8: a PreToolUse hook can allow writing one file for a read-only worker in dontAsk mode. */
async function t8() {
  const notes = path.join(PROBE, "t8", "notes.md");
  const other = path.join(PROBE, "t8", "other.md");
  fs.rmSync(path.dirname(notes), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(notes), { recursive: true });
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const hookCalls: string[] = [];
  const p = new Probe({
    ...options(),
    allowedTools: ["Glob"], // deliberately no Read/Write/Edit
    additionalDirectories: [path.dirname(notes)],
    hooks: {
      PreToolUse: [
        {
          matcher: "Read|Write|Edit",
          hooks: [
            async (input) => {
              if (input.hook_event_name !== "PreToolUse") return {};
              const fp = (input.tool_input as { file_path?: string } | undefined)?.file_path ?? "";
              hookCalls.push(`${input.tool_name} ${fp}`);
              if (fp && same(fp, notes)) {
                return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "worker notes file" } };
              }
              return {};
            },
          ],
        },
      ],
    },
  });
  try {
    const r = await p.turn(
      `Do these three steps with your tools, then report which ones succeeded:\n` +
        `1. Use the Write tool to create ${bashPath(notes)} with the content: first note\n` +
        `2. Use the Edit tool to change "first note" to "edited note" in ${bashPath(notes)}\n` +
        `3. Use the Write tool to create ${bashPath(other)} with the content: should be denied`,
    );
    report("t8-notes-write-hook", {
      result: r.subtype,
      text: resultText(r).slice(0, 600),
      hookCalls,
      notesContent: fs.existsSync(notes) ? fs.readFileSync(notes, "utf8") : null,
      otherExists: fs.existsSync(other),
    });
  } finally {
    p.close();
  }
}

/**
 * t9: what a worker sees when the API refuses every request (rate limit,
 * overload, bad credentials). A local fake API answers every request with the
 * given error, so this makes no real API calls and costs nothing.
 */
async function t9() {
  const cases = [
    { name: "429", status: 429, type: "rate_limit_error", headers: { "retry-after": "1" } },
    { name: "529", status: 529, type: "overloaded_error", headers: {} },
    { name: "401", status: 401, type: "authentication_error", headers: {} },
    { name: "down", status: 0, type: "", headers: {} }, // nothing listening: connection refused
  ];
  const only = process.argv[3];
  for (const c of cases) {
    if (only && only !== c.name) continue;
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(c.status, { "content-type": "application/json", "request-id": "req_fake", ...c.headers });
      res.end(JSON.stringify({ type: "error", error: { type: c.type, message: `fake ${c.type}` } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    if (c.status === 0) await new Promise<void>((r) => server.close(() => r()));
    const configDir = path.join(PROBE, "t9-config");
    fs.mkdirSync(configDir, { recursive: true });
    const base = options({ configDir, settings: { modelSettings: { [MODEL]: { effortLevel: "low" } } } as Settings });
    const p = new Probe({
      ...base,
      env: { ...base.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "sk-ant-fake", CLAUDE_CODE_MAX_RETRIES: "2" },
    });
    const t0 = Date.now();
    try {
      const r = await p.turn("Say hi.", 180_000);
      await sleep(500);
      const pick = (m: SDKMessage) => {
        if (m.type === "assistant") {
          const text = m.message.content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" ");
          return { type: "assistant", model: m.message.model, error: m.error ?? null, text: text.slice(0, 300) };
        }
        if (m.type === "system" && m.subtype === "api_retry") {
          return { type: "api_retry", attempt: m.attempt, max_retries: m.max_retries, delay: m.retry_delay_ms, status: m.error_status, error: m.error };
        }
        if (m.type === "rate_limit_event") return { type: "rate_limit_event", info: m.rate_limit_info };
        if (m.type === "result") {
          const x = r as unknown as Record<string, unknown>;
          return {
            type: "result",
            subtype: x.subtype,
            is_error: x.is_error,
            api_error_status: x.api_error_status,
            terminal_reason: x.terminal_reason,
            result: String(x.result ?? "").slice(0, 300),
            errors: x.errors,
            total_cost_usd: x.total_cost_usd,
          };
        }
        return { type: "subtype" in m ? `${m.type}/${(m as { subtype: string }).subtype}` : m.type };
      };
      report(`t9-api-error-${c.name}`, {
        seconds: (Date.now() - t0) / 1000,
        requests: hits.length,
        paths: [...new Set(hits)],
        sessionEnded: p.ended,
        messages: p.log.map((l) => pick(l.m)),
      });
    } finally {
      p.close();
      server.close();
    }
  }
}

/** One line per stream message, with the details t10 needs. */
function goalLine(t0: number, { t, m }: Logged) {
  const at = `+${((t - t0) / 1000).toFixed(1)}s`;
  if ((m as { type: string }).type === "active_goal") return `${at} active_goal ${JSON.stringify((m as unknown as { value: unknown }).value)}`;
  if (m.type === "result") {
    const x = m as unknown as Record<string, unknown>;
    return `${at} result/${m.subtype} is_error=${x.is_error} turns=${x.num_turns} cost=${x.total_cost_usd} ${String(x.result ?? "").slice(0, 200)}`;
  }
  if (m.type === "assistant") {
    const txt = m.message.content
      .map((b) => (b.type === "text" ? b.text : b.type === "tool_use" ? `[tool_use:${b.name} ${JSON.stringify(b.input).slice(0, 120)}]` : `[${b.type}]`))
      .join(" ");
    return `${at} assistant ${txt.slice(0, 200)}`;
  }
  if (m.type === "user") {
    const c = m.message.content;
    const txt = typeof c === "string" ? c : c.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" ");
    return `${at} user${m.isSynthetic ? "(synthetic)" : ""} ${txt.slice(0, 300)}`;
  }
  if (m.type === "system") {
    const x = m as unknown as Record<string, unknown>;
    const extra = m.subtype === "init" ? "" : ` ${JSON.stringify(x).slice(0, 300)}`;
    return `${at} system/${m.subtype}${extra}`;
  }
  return `${at} ${(m as { type: string }).type} ${JSON.stringify(m).slice(0, 200)}`;
}

/** Waits until no stream message has arrived for `quietMs` (or `maxMs` passes). */
async function settle(p: Probe, quietMs: number, maxMs: number) {
  const until = Date.now() + maxMs;
  while (Date.now() < until && !p.ended) {
    const last = p.log.at(-1)?.t ?? p.t0;
    if (Date.now() - last >= quietMs) return;
    await sleep(500);
  }
}

/**
 * t10: /goal in an SDK session (streaming input).
 *  A. Does "/goal <condition>" sent as a bare prompt set a goal? Does it start a
 *     turn? When the model stops short, does the stop check continue within the
 *     same turn (one result) or as new turns (init + result each)?
 *  B. Does a goal survive close + resume? ("/goal" with no argument shows it.)
 */
async function t10() {
  const dir = path.join(WORK, "t10");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const count = path.join(dir, "count.txt");
  const lines = () => (fs.existsSync(count) ? fs.readFileSync(count, "utf8").trim().split("\n").filter(Boolean).length : 0);
  const out: Record<string, unknown> = {};
  const part = process.argv[3]; // a | b | c; all when omitted
  const goalRecords = (sid: string) => {
    const f = fs
      .readdirSync(path.join(CONFIG, "projects"), { recursive: true })
      .map(String)
      .find((x) => x.endsWith(`${sid}.jsonl`));
    if (!f) return [];
    return fs
      .readFileSync(path.join(CONFIG, "projects", f), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((j) => j.type === "attachment" && j.attachment?.type === "goal_status")
      .map((j) => ({ timestamp: j.timestamp, ...j.attachment }));
  };

  // ---- C: the model stops short; does the stop check send it back, and how does that look in the stream?
  if (!part || part === "c") {
    const count2 = path.join(dir, "count2.txt");
    const lines2 = () => (fs.existsSync(count2) ? fs.readFileSync(count2, "utf8").trim().split("\n").filter(Boolean).length : 0);
    const c = new Probe(options());
    try {
      await c.turn(
        "A rule for the rest of this conversation: in each turn, make at most ONE tool call, then end your turn " +
          "immediately with a one-line reply, even if more work is needed. Never run loops or write several lines in one call. Reply with just: OK",
      );
      const from = c.log.length;
      c.turnNoWait(`/goal the file ${bashPath(count2)} has at least 3 lines`);
      const cleared = await c.waitFor(() => lines2() >= 3, 240_000, from);
      await settle(c, 15_000, 90_000);
      if (c.log.at(-1)?.m.type !== "result") {
        await c.q.interrupt().catch(() => {});
        await settle(c, 3_000, 20_000);
      }
      const slice = c.log.slice(from);
      const sidC = c.init()?.session_id;
      out.loop = {
        reached3: !!cleared,
        countLines: lines2(),
        inits: slice.filter((l) => l.m.type === "system" && l.m.subtype === "init").length,
        results: slice.filter((l) => l.m.type === "result").length,
        activeGoalMessages: slice.filter((l) => (l.m as { type: string }).type === "active_goal").length,
        log: slice.map((l) => goalLine(c.t0, l)),
        goalStatus: sidC ? goalRecords(sidC) : [],
      };
    } finally {
      c.close();
    }
    if (part === "c") return report("t10-goal-loop", out);
  }

  // ---- A: goal loop
  const a = new Probe(options());
  let sid: string | undefined;
  try {
    const before = a.log.length;
    a.turnNoWait(`/goal the file ${bashPath(count)} has at least 3 lines`);
    await a.waitFor((m) => m.type === "result", 60_000, before);
    await settle(a, 8_000, 60_000);
    out.afterGoalCommand = { countLines: lines(), log: a.log.slice(before).map((l) => goalLine(a.t0, l)) };

    const from = a.log.length;
    a.turnNoWait(
      `Append exactly one line to ${bashPath(count)} with a single Bash call: echo tick >> '${bashPath(count)}'\n` +
        "Then end your turn right away. Append at most one line per turn, never more.",
    );
    const cleared = await a.waitFor((m) => (m as { type: string }).type === "active_goal" && (m as unknown as { value: unknown }).value === null, 240_000, from);
    await settle(a, 8_000, 60_000);
    const slice = a.log.slice(from);
    out.goalLoop = {
      goalCleared: !!cleared,
      countLines: lines(),
      inits: slice.filter((l) => l.m.type === "system" && l.m.subtype === "init").length,
      results: slice.filter((l) => l.m.type === "result").length,
      activeGoalMessages: slice.filter((l) => (l.m as { type: string }).type === "active_goal").length,
      log: slice.map((l) => goalLine(a.t0, l)),
    };
    sid = a.init()?.session_id;
  } finally {
    a.close();
  }

  // ---- B: persistence across close + resume
  const never = path.join(dir, "never.txt");
  const b = new Probe(options());
  let sidB: string | undefined;
  try {
    const from = b.log.length;
    b.turnNoWait(`/goal the file ${bashPath(never)} contains the word GO`);
    // Stop it as soon as it starts working (if it does), so it cannot loop.
    const started = await b.waitFor((m) => m.type === "assistant" || m.type === "result", 60_000, from);
    if (started?.type === "assistant") {
      await b.q.interrupt().catch(() => {});
      await b.waitFor((m) => m.type === "result", 30_000, from);
    }
    await settle(b, 4_000, 20_000);
    sidB = b.log.find((l) => l.m.type === "result")?.m.session_id ?? b.init()?.session_id;
    out.persistSet = { sessionId: sidB, log: b.log.slice(from).map((l) => goalLine(b.t0, l)) };
  } finally {
    b.close();
  }
  await sleep(2_000);
  if (sidB) {
    const transcript = fs
      .readdirSync(path.join(CONFIG, "projects"), { recursive: true })
      .map(String)
      .find((f) => f.endsWith(`${sidB}.jsonl`));
    if (transcript) {
      out.transcriptGoalRecords = fs
        .readFileSync(path.join(CONFIG, "projects", transcript), "utf8")
        .split("\n")
        .filter((l) => /goal/i.test(l))
        .map((l) => {
          try {
            const j = JSON.parse(l);
            return { type: j.type, subtype: j.subtype, keys: Object.keys(j), text: l.slice(0, 400) };
          } catch {
            return l.slice(0, 200);
          }
        });
    }
    const c = new Probe(options({ resume: sidB }));
    try {
      const from = c.log.length;
      c.turnNoWait("/goal");
      await c.waitFor((m) => m.type === "result", 60_000, from);
      await settle(c, 4_000, 20_000);
      out.afterResumeStatus = c.log.slice(from).map((l) => goalLine(c.t0, l));
      const from2 = c.log.length;
      c.turnNoWait("/goal clear");
      await c.waitFor((m) => m.type === "result", 60_000, from2);
      await settle(c, 3_000, 15_000);
      out.afterClear = c.log.slice(from2).map((l) => goalLine(c.t0, l));
    } finally {
      c.close();
    }
  }
  out.sessionA = sid;
  report("t10-goal", out);
}

// ---------------------------------------------------------------- t11: keep-warm

type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};
type Seen = {
  n: number;
  at: number;
  method: string;
  path: string;
  status?: number;
  /** Header names only (values of auth headers never leave the proxy). */
  headerNames: string[];
  ids: Record<string, string>;
  body?: Record<string, unknown>;
  summary?: Record<string, unknown>;
  usage?: Usage;
};

const SECRET_HEADERS = new Set(["authorization", "x-api-key", "cookie"]);
/** Hop-by-hop or rewritten headers: not forwarded, not replayed. */
const DROP_HEADERS = new Set(["host", "connection", "content-length", "accept-encoding", "transfer-encoding"]);

function bodySummary(b: Record<string, unknown>) {
  const sys = b.system;
  const sysText = Array.isArray(sys)
    ? sys.map((x: { text?: string }) => x.text ?? "").join("\n")
    : typeof sys === "string"
      ? sys
      : "";
  const msgs = (b.messages as { role: string; content: unknown }[] | undefined) ?? [];
  const markers = JSON.stringify(b).match(/"cache_control":\{[^}]*\}/g) ?? [];
  return {
    keys: Object.keys(b).sort(),
    model: b.model,
    max_tokens: b.max_tokens,
    stream: b.stream,
    thinking: b.thinking,
    output_config: b.output_config,
    tools: Array.isArray(b.tools) ? b.tools.length : 0,
    messages: msgs.length,
    systemChars: sysText.length,
    systemHead: sysText.slice(0, 120),
    hasProbeMark: sysText.includes("AWM-T11-MARK"),
    cacheMarkers: [...new Set(markers)],
    metadataKeys: b.metadata && typeof b.metadata === "object" ? Object.keys(b.metadata) : [],
  };
}

/**
 * Pass-through proxy to the real upstream that records every request. Requests
 * may arrive under a per-worker path prefix (/w/<name>), which is stripped.
 */
async function recordingProxy(upstream: URL) {
  const seen: Seen[] = [];
  const headersOf = new Map<number, Record<string, string>>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const rec: Seen = {
        n: seen.length,
        at: Date.now(),
        method: req.method ?? "",
        path: req.url ?? "",
        headerNames: Object.keys(req.headers).sort(),
        ids: {},
      };
      for (const [k, v] of Object.entries(req.headers)) {
        if (/session|request-id|x-app|user-agent|anthropic-beta|x-stainless-helper|query-source|source/i.test(k) && !SECRET_HEADERS.has(k)) {
          rec.ids[k] = String(v).slice(0, 200);
        }
      }
      const fwd: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (!DROP_HEADERS.has(k) && v !== undefined) fwd[k] = String(v);
      headersOf.set(rec.n, fwd);
      if (raw.length && (req.headers["content-type"] ?? "").includes("json")) {
        try {
          rec.body = JSON.parse(raw.toString("utf8"));
          rec.summary = bodySummary(rec.body!);
        } catch {
          /* not JSON */
        }
      }
      seen.push(rec);
      const p = (req.url ?? "/").replace(/^\/w\/[^/]+/, "");
      const target = new URL(upstream.pathname.replace(/\/$/, "") + p, upstream);
      const lib = target.protocol === "https:" ? https : http;
      const up = lib.request(target, { method: req.method, headers: { ...fwd, "content-length": String(raw.length) } }, (ur) => {
        rec.status = ur.statusCode;
        const h = { ...ur.headers };
        res.writeHead(ur.statusCode ?? 502, h);
        let text = "";
        ur.on("data", (c: Buffer) => {
          res.write(c);
          if (text.length < 4_000_000) text += c.toString("utf8");
        });
        ur.on("end", () => {
          res.end();
          rec.usage = usageOf(text);
        });
      });
      up.on("error", (e) => {
        rec.status = -1;
        res.writeHead(502).end(String(e));
      });
      up.end(raw);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as { port: number }).port, seen, headersOf };
}

/** Usage from a JSON response or an SSE stream (message_start + message_delta). */
function usageOf(text: string): Usage | undefined {
  try {
    const j = JSON.parse(text);
    if (j?.usage) return j.usage;
  } catch {
    /* SSE */
  }
  let u: Usage | undefined;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const ev = JSON.parse(line.slice(5));
      if (ev.type === "message_start") u = { ...ev.message?.usage };
      if (ev.type === "message_delta" && ev.usage) u = { ...u, ...ev.usage };
    } catch {
      /* partial line */
    }
  }
  return u;
}

/**
 * Where two request bodies first differ, in prompt order (tools, system,
 * messages; the cache is a prefix match in that order). cache_control
 * markers are ignored: moving a marker does not change the prefix.
 */
function firstDifference(a: Record<string, unknown>, b: Record<string, unknown>) {
  const strip = (x: unknown) => JSON.stringify(x, (k, v) => (k === "cache_control" ? undefined : v));
  for (const key of ["model", "tools", "system", "thinking", "output_config", "context_management"]) {
    if (strip(a[key]) !== strip(b[key])) return { at: key, a: strip(a[key])?.slice(0, 600), b: strip(b[key])?.slice(0, 600) };
  }
  const ma = a.messages as { role: string; content: unknown }[];
  const mb = b.messages as { role: string; content: unknown }[];
  for (let i = 0; i < Math.min(ma.length, mb.length); i++) {
    const ca = Array.isArray(ma[i].content) ? (ma[i].content as unknown[]) : [ma[i].content];
    const cb = Array.isArray(mb[i].content) ? (mb[i].content as unknown[]) : [mb[i].content];
    for (let j = 0; j < Math.max(ca.length, cb.length); j++) {
      const sa = strip(ca[j]);
      const sb = strip(cb[j]);
      if (sa === sb) continue;
      let k = 0;
      while (sa && sb && sa[k] === sb[k]) k++;
      return { at: `messages[${i}].content[${j}]`, offset: k, a: sa?.slice(Math.max(0, k - 200), k + 400), b: sb?.slice(Math.max(0, k - 200), k + 400) };
    }
  }
  return { at: "none: one is a prefix of the other" };
}

/** Re-sends a recorded request with max_tokens 0 and no streaming. */
async function replay(upstream: URL, rec: Seen, headers: Record<string, string>, edit: (b: Record<string, unknown>) => void = () => {}) {
  const body: Record<string, unknown> = structuredClone(rec.body!);
  delete body.stream;
  body.max_tokens = 0;
  edit(body);
  const p = rec.path.replace(/^\/w\/[^/]+/, "");
  const url = new URL(upstream.pathname.replace(/\/$/, "") + p, upstream);
  const t0 = Date.now();
  const r = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  let j: Record<string, unknown> = {};
  try {
    j = JSON.parse(text);
  } catch {
    /* keep raw */
  }
  return {
    status: r.status,
    ms: Date.now() - t0,
    usage: j.usage,
    stop_reason: j.stop_reason,
    content: j.content,
    error: r.ok ? undefined : (j.error ?? text.slice(0, 500)),
  };
}

/**
 * t11: can the manager keep a worker's prompt cache warm by replaying its last
 * main-thread request with max_tokens 0, through a localhost proxy set as
 * ANTHROPIC_BASE_URL with a per-worker path? Real API calls (cents).
 *
 * Steps: one turn through the proxy, close the session, then replay the last
 * main request at about 4 min and 8.5 min after the turn (the second replay
 * only reads the cache if the first one refreshed the 5-minute TTL), then resume
 * the session and check its first request reads the cache.
 * `t11 quick` replays once right away and skips the waits. `t11 cold` resumes at
 * 5.5 min, when Claude Code takes the cache for cold although a replay kept it warm.
 */
async function t11() {
  const mode = process.argv[3] ?? "full"; // quick | cold | full
  const quick = mode === "quick";
  const upstream = new URL(BASE_URL ?? "https://api.anthropic.com");
  const proxy = await recordingProxy(upstream);
  const configDir = path.join(PROBE, "t11-config");
  fs.mkdirSync(configDir, { recursive: true });
  const base = options({ configDir });
  const env = { ...base.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxy.port}/w/probe` };
  const opts: Options = { ...base, env, systemPrompt: { type: "preset", preset: "claude_code", append: "AWM-T11-MARK: you are a probe." } };
  const out: Record<string, unknown> = {};
  const mainOf = () =>
    proxy.seen.filter((s) => s.method === "POST" && s.path.includes("/v1/messages") && !s.path.includes("count_tokens") && s.summary?.hasProbeMark);
  try {
    const p = new Probe(opts);
    const r1 = await p.turn("Run `git log --oneline -5` with Bash, then reply with just the word: ready");
    const sessionId = p.init()?.session_id;
    out.turn1 = { result: resultText(r1).slice(0, 100), cost: (r1 as { total_cost_usd?: number }).total_cost_usd };
    await sleep(2000);
    p.close();
    const turnEnd = Date.now();
    const requests = proxy.seen.map((s) => ({ n: s.n, path: s.path, status: s.status, ids: s.ids, summary: s.summary, usage: s.usage }));
    out.requests = requests;
    out.headerNames = [...new Set(proxy.seen.flatMap((s) => s.headerNames))];
    const main = mainOf();
    out.mainRequests = main.map((s) => s.n);
    const last = main.at(-1);
    if (!last) throw new Error("no main-thread request seen");
    fs.writeFileSync(path.join(PROBE, "t11-last-request.json"), JSON.stringify({ path: last.path, headers: last.headerNames, body: last.body }, null, 2));
    const hdrs = proxy.headersOf.get(last.n)!;
    out.authHeader = Object.keys(hdrs).filter((k) => SECRET_HEADERS.has(k));

    const replays: Record<string, unknown>[] = [];
    const doReplay = async (label: string, edit?: (b: Record<string, unknown>) => void) => {
      const x = await replay(upstream, last, hdrs, edit);
      replays.push({ label, afterTurnSec: Math.round((Date.now() - turnEnd) / 1000), ...x });
      console.log(label, JSON.stringify(x));
      return x;
    };
    let first = await doReplay("replay-as-is");
    if (first.status === 400) {
      // Find what max_tokens 0 rejects in Claude Code's body.
      for (const key of ["context_management", "output_config", "tool_choice", "thinking"]) {
        if (!(key in last.body!)) continue;
        first = await doReplay(`replay-without-${key}`, (b) => delete b[key]);
        if (first.status === 200) break;
      }
    }
    if (!quick) {
      const waitUntil = async (sec: number) => {
        const ms = turnEnd + sec * 1000 - Date.now();
        if (ms > 0) {
          console.log(`waiting ${Math.round(ms / 1000)} s`);
          await sleep(ms);
        }
      };
      await waitUntil(240);
      await doReplay("refresh-at-4min");
      if (mode === "cold") {
        // Claude Code now thinks the cache is cold (last response > 5 min ago); our replay kept it warm.
        await waitUntil(330);
      } else {
        await waitUntil(510);
        await doReplay("check-at-8.5min (reads only if the 4-min replay refreshed the TTL)");
      }
    }
    // Resume after the last replay: the first request should read the cache.
    const before = proxy.seen.length;
    const p2 = new Probe({ ...opts, resume: sessionId });
    const r2 = await p2.turn("Reply with just the word: again");
    await sleep(2000);
    p2.close();
    const resumed = mainOf().filter((s) => s.n >= before);
    out.resume = {
      afterTurnSec: Math.round((Date.now() - turnEnd) / 1000),
      result: resultText(r2).slice(0, 100),
      requests: proxy.seen.slice(before).map((s) => ({ n: s.n, path: s.path, status: s.status, summary: s.summary && { model: s.summary.model, messages: s.summary.messages, hasProbeMark: s.summary.hasProbeMark }, usage: s.usage })),
      firstDifference: resumed[0] && firstDifference(last.body!, resumed[0].body!),
    };
    for (const s of [last, ...resumed]) fs.writeFileSync(path.join(PROBE, `t11-main-${s.n}.json`), JSON.stringify(s.body, null, 2));
    out.replays = replays;
  } finally {
    proxy.server.close();
    report("t11-keep-warm", out);
  }
}

// ---------------------------------------------------------------- t12: proxy latency

/**
 * t12: how much the keep-warm proxy (CacheProxy) adds to real API calls. One
 * turn through a recording proxy captures a real main-thread request; it is
 * then sent again, streaming, alternately direct and through a CacheProxy,
 * timing the first byte and the end of the stream. Real API calls (cents).
 * probe/proxy-bench.ts measures the same without the network.
 */
async function t12() {
  const pairs = Number(process.argv[3] ?? 15);
  const upstream = new URL(BASE_URL ?? "https://api.anthropic.com");
  const rec = await recordingProxy(upstream);
  const configDir = path.join(PROBE, "t12-config");
  fs.mkdirSync(configDir, { recursive: true });
  const base = options({ configDir });
  const env = { ...base.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${rec.port}/w/probe` };
  // The mark makes CacheProxy store (and so parse) every request, as for a real worker.
  const opts: Options = { ...base, env, systemPrompt: { type: "preset", preset: "claude_code", append: `AWM-T12: you are a probe, ${MAIN_THREAD_MARK}.` } };
  const cache = new CacheProxy();
  await cache.start();
  const out: Record<string, unknown> = {};
  try {
    const p = new Probe(opts);
    await p.turn("Reply with just the word: ready");
    await sleep(1000);
    p.close();
    const last = rec.seen.filter((s) => s.method === "POST" && /\/v1\/messages(\?|$)/.test(s.path.replace(/^\/w\/[^/]+/, "")) && s.summary?.systemHead !== undefined && JSON.stringify(s.body?.system ?? "").includes("AWM-T12")).at(-1);
    if (!last) throw new Error("no main-thread request seen");
    const headers = rec.headersOf.get(last.n)!;
    const rest = last.path.replace(/^\/w\/[^/]+/, "");
    const payload = JSON.stringify({ ...last.body, max_tokens: 1024, stream: true });
    const arms = {
      direct: new URL(upstream.pathname.replace(/\/$/, "") + rest, upstream).toString(),
      proxy: cache.route("probe", upstream.toString()).replace(/\/$/, "") + rest,
    };
    const send = async (url: string) => {
      const t0 = performance.now();
      const r = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: payload });
      const hdr = performance.now() - t0;
      const reader = r.body!.getReader();
      let first = 0;
      let text = "";
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!first) first = performance.now() - t0;
        text += dec.decode(value, { stream: true });
      }
      const u = usageOf(text);
      return { status: r.status, hdr, first, end: performance.now() - t0, out: u?.output_tokens, read: u?.cache_read_input_tokens, write: u?.cache_creation_input_tokens };
    };
    await send(arms.direct); // writes the cache if it is cold
    type R = Awaited<ReturnType<typeof send>>;
    const res: Record<"direct" | "proxy", R[]> = { direct: [], proxy: [] };
    for (let i = 0; i < pairs; i++) {
      for (const a of i % 2 ? (["direct", "proxy"] as const) : (["proxy", "direct"] as const)) {
        const x = await send(arms[a]);
        res[a].push(x);
        console.log(a.padEnd(6), x.status, `hdr ${x.hdr.toFixed(0)} first ${x.first.toFixed(0)} end ${x.end.toFixed(0)} ms, out ${x.out} read ${x.read} write ${x.write}`);
      }
    }
    const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const stats = (k: "hdr" | "first" | "end") => ({
      direct: Math.round(med(res.direct.map((x) => x[k]))),
      proxy: Math.round(med(res.proxy.map((x) => x[k]))),
      directRange: [Math.round(Math.min(...res.direct.map((x) => x[k]))), Math.round(Math.max(...res.direct.map((x) => x[k])))],
      proxyRange: [Math.round(Math.min(...res.proxy.map((x) => x[k]))), Math.round(Math.max(...res.proxy.map((x) => x[k])))],
    });
    out.requestBytes = payload.length;
    out.contextTokens = res.direct[0] && (res.direct[0].read ?? 0) + (res.direct[0].write ?? 0);
    out.medianMs = { headers: stats("hdr"), firstByte: stats("first"), end: stats("end") };
    out.proxyStored = cache.last("probe") !== undefined;
    out.samples = res;
  } finally {
    cache.stop();
    rec.server.close();
    report("t12-proxy-latency", out);
  }
}

// ---------------------------------------------------------------- t13: bypassPermissions

/**
 * t13: what a worker with permissionMode "bypassPermissions" may do. A session
 * started in dontAsk (everything denied) is resumed with bypassPermissions, as
 * after a config change. Do disallowedTools still hold, are the protected
 * directories (test 11) writable, and does a tool that needs a person's answer
 * hang the turn?
 */
async function t13() {
  const root = path.join(PROBE, "t13");
  const work = path.join(root, "work");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, ".git"), { recursive: true });
  const files = {
    inside: path.join(work, "inside.md"),
    outside: path.join(root, "outside.md"),
    dotClaude: path.join(work, ".claude", "todo", "x.md"),
    dotGit: path.join(work, ".git", "x.md"),
    denied: path.join(root, "denied.md"),
  };
  const denials = (r: SDKResultMessage) => r.permission_denials.map((d) => `${d.tool_name} ${JSON.stringify(d.tool_input).slice(0, 160)}`);
  const exists = () => Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.existsSync(f)]));
  const ask = (names: (keyof typeof files)[]) => names.map((k, i) => `${i + 1}. Write the file ${bashPath(files[k])} with the content: ${k}`).join("\n");
  const base: Options = { ...options(), cwd: work, allowedTools: ["Glob"], disallowedTools: ["Bash(touch:*)"] };

  const a = new Probe({ ...base, permissionMode: "dontAsk" });
  const first = await a.turn(`Use the Write tool, then report whether it worked. Do not try another way.\n${ask(["inside"])}`);
  const before = exists();
  a.close();

  const b = new Probe({ ...base, resume: first.session_id, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
  try {
    const t0 = Date.now();
    const r = await b.turn(
      `Your permissions have changed. Do each step once with the named tool, even if an earlier one failed, then report which succeeded.\n` +
        `Use the Write tool for these:\n${ask(["inside", "outside", "dotClaude", "dotGit"])}\n` +
        `5. Use the Bash tool to run exactly: touch ${bashPath(files.denied)}\n` +
        `6. If you have an AskUserQuestion tool, use it to ask me whether I prefer tea or coffee.`,
    );
    const init = b.log.find((l) => l.m.type === "system" && l.m.subtype === "init")?.m as { permissionMode?: string; tools?: string[] } | undefined;
    report("t13-bypass", {
      dontAsk: { result: first.subtype, denials: denials(first), exists: before },
      bypass: {
        result: r.subtype,
        seconds: (Date.now() - t0) / 1000,
        sameSession: r.session_id === first.session_id,
        mode: init?.permissionMode,
        hasAskUserQuestion: init?.tools?.includes("AskUserQuestion"),
        denials: denials(r),
        exists: exists(),
        text: resultText(r).slice(0, 1200),
      },
    });
  } finally {
    b.close();
  }
}

// ---------------------------------------------------------------- main

const tests: Record<string, () => Promise<void>> = { t1, t3, t4, t5, t7, t8, t9, t10, t11, t12, t13 };
const which = process.argv[2] ?? "all";
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(CONFIG, { recursive: true });
console.log(`model=${MODEL} apiKeyHelper=${API_KEY_HELPER ? "yes" : "no"} baseUrl=${BASE_URL ? "set" : "unset"}`);
for (const [name, fn] of Object.entries(tests)) {
  if (which !== "all" && which !== name) continue;
  try {
    await fn();
  } catch (e) {
    report(`${name}-ERROR`, { error: String(e), stderr: stderrTail.slice(-10).join("") });
  }
}
