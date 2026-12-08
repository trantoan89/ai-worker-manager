/**
 * Probe for the open items in DESIGN.md §16.4.
 *
 *   npx tsx probe/sdk-probe.ts [t1|t3|t4|t5|t7|t8|t9|t10|all] [t9 case: 429|529|401|down]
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
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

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

// ---------------------------------------------------------------- main

const tests: Record<string, () => Promise<void>> = { t1, t3, t4, t5, t7, t8, t9, t10 };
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
