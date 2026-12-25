import type { McpHttpServerConfig, McpSSEServerConfig, McpStdioServerConfig } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { protectedDir } from "./hooks.ts";
import { KEEP_WARM_DEFAULTS, type KeepWarmConfig } from "./keepwarm.ts";
import { SELF_COMPACT_DEFAULTS, type SelfCompactConfig } from "./self-compact.ts";
import { checkTodo, type TodoConfig } from "./todo.ts";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const CLI_PATH = path.join(ROOT, "src", "cli.ts");

/** Tokens between autoCompactWindow and the point where auto-compaction fires (measured, DESIGN.md §16.4). */
export const AUTO_COMPACT_BUFFER = 33_000;
export const RESERVED_NAMES = new Set(["human", "system"]);
/** Worker, pool and peer names. */
export const NAME_RE = /^[a-z][a-z0-9_-]*$/i;
export const DEFAULT_ALLOWED_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep", "Bash"];
/** Name of the in-process MCP server that gives every worker its send_message tool. */
export const AWM_SERVER = "awm";
/** Set by awm in every worker's environment; no `env` may set them. */
export const RESERVED_ENV = new Set(["AWM_WORKER", "AWM_CONFIG"]);

/** An MCP server a worker runs or connects to, as JSON in the config (DESIGN.md §12). */
export type WorkerMcpServer = McpStdioServerConfig | McpSSEServerConfig | McpHttpServerConfig;

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * dontAsk: a worker may use only its allowedTools. bypassPermissions: it may do
 * anything its disallowedTools do not deny (DESIGN.md §12).
 */
export const PERMISSION_MODES = ["dontAsk", "bypassPermissions"] as const;
export type WorkerPermissionMode = (typeof PERMISSION_MODES)[number];

export interface WorkerConfig {
  name: string;
  role: string;
  workdir: string;
  model?: string;
  effort?: Effort;
  /** Extra role instructions appended to the system prompt. */
  instructions?: string;
  /**
   * A text/Markdown file holding the instructions, relative to the config file;
   * loadConfig reads it into `instructions`. Not together with `instructions`.
   */
  instructionsFile?: string;
  /** Overrides the top-level `permissionMode`. */
  permissionMode?: WorkerPermissionMode;
  allowedTools?: string[];
  disallowedTools?: string[];
  /**
   * Extra MCP servers for this worker, by name. Each server's tools are allowed as `mcp__<name>`;
   * deny single tools through disallowedTools (DESIGN.md §12).
   */
  mcpServers?: Record<string, WorkerMcpServer>;
  /**
   * Env vars for this worker only, merged over the top-level `env` (its value wins);
   * null leaves the key out of the worker's environment. Applies at the next open.
   */
  env?: Record<string, string | null>;
  /** Keep this worker's cache warm while it rests (DESIGN.md §20): true/false, or keys over the top-level `keepWarm`. */
  keepWarm?: boolean | Partial<KeepWarmConfig>;
  /** Let this worker decide when to compact its context (DESIGN.md §7): true/false, or keys over the top-level `selfCompact`. */
  selfCompact?: boolean | Partial<SelfCompactConfig>;
  /** Not a config key: `awm self-compact on|off`, copied from the database at run time (`syncSelfCompact`). Wins over `selfCompact`. */
  selfCompactOverride?: boolean;
  /** Notes/handoff file. Default: <dataDir>/notes/<name>.md */
  notes?: string;
  /**
   * Config only: make this entry a pool of `count` workers named <name>-1 ...
   * <name>-<count> (DESIGN.md §6 "Worker pools"). "{name}" in workdir and
   * notes is replaced by each member's name.
   */
  count?: number;
  /** Config only: let the members of a pool share one workdir (e.g. read-only reviewers). */
  sharedWorkdir?: boolean;
  /** Set by loadConfig on pool members: the pool's name, which is also its address. */
  pool?: string;
}

/**
 * Another machine running its own awm team (DESIGN.md §17). Exactly one side
 * connects (over SSH) and runs the relay; the other is `passive`.
 */
export interface PeerConfig {
  /** True on the machine that cannot reach the other: the peer connects here and runs `awm relay`. */
  passive: boolean;
  /** Local workers or pools that may message the peer's workers and receive messages from them. */
  workers: string[];
  /** Connecting side: SSH destination (user@host). */
  ssh?: string;
  /** Connecting side: private key file (ssh -i). */
  identity?: string;
  /** Connecting side: extra ssh arguments, e.g. ["-p", "2222"]. */
  sshArgs?: string[];
  /** Connecting side: this machine's name in the peer's config (its `peers` key there). Default: `machine`. */
  as?: string;
  /** Connecting side: the awm checkout on the peer. */
  awmDir?: string;
  /** Connecting side: AWM_CONFIG on the peer. */
  config?: string;
  /** Connecting side: the whole remote command; replaces awmDir/config/as. */
  command?: string;
  /** Connecting side: seconds between relay rounds. */
  pollSec: number;
  /** Connecting side: an ssh call running longer than this is killed. */
  timeoutSec: number;
  /** Connecting side: also fetch the peer's messages for its human into this machine's inbox. */
  forwardHuman: boolean;
}

export interface Config {
  configPath: string;
  dataDir: string;
  dbPath: string;
  model: string;
  effort: Effort;
  /** What workers may do without their own `permissionMode` (DESIGN.md §12). */
  permissionMode: WorkerPermissionMode;
  /** M: max open sessions (busy, idle or attached). */
  maxOpen: number;
  /** C: prompt cache lifetime. */
  cacheTtlSec: number;
  cacheMarginSec: number;
  t1: number;
  t2: number;
  autoCompactWindow: number;
  /** Room one turn may grow past T2 before auto-compaction fires. */
  turnHeadroom: number;
  bgHoldMaxSec: number;
  /**
   * Preemption (DESIGN.md §6): when all M slots are taken and a closed worker has
   * mail, close the least-recently-used idle worker at once instead of waiting
   * for it to pass the cache lifetime. Only a worker with context below T1 is
   * closed this way. Off by default: the evicted worker's next turn then starts
   * with a cold cache.
   */
  preempt: boolean;
  /** Keeping caches warm while workers rest (DESIGN.md §20); each worker may override it. */
  keepWarm: KeepWarmConfig;
  /** Workers may compact their own context with a compact_context tool (DESIGN.md §7); each worker may override it. */
  selfCompact: SelfCompactConfig;
  maxHops: number;
  busyTimeoutSec: number;
  /**
   * Like busyTimeoutSec, for a worker with a goal (DESIGN.md §18): its stop check keeps
   * one turn going until the goal is met, so that turn may run much longer.
   */
  goalTimeoutSec: number;
  maxRetries: number;
  /** Desktop notification (Windows toast + beep) for each message to the human. */
  notify: boolean;
  /** Pause new turns once today's spend (local day, all workers) reaches this. Unset = no limit. */
  dailyBudgetUsd?: number;
  /**
   * Shutdown mode (DESIGN.md §15.5): a command line run through the shell, from
   * the config file's directory, before the computer is shut down. Unset = none.
   */
  shutdownScript?: string;
  /** The shutdown script is killed after this; the computer shuts down anyway. */
  shutdownScriptTimeoutSec: number;
  /** CLAUDE_CONFIG_DIR for workers; unset = the default (~/.claude). */
  claudeConfigDir?: string;
  /** Copy apiKeyHelper and env.ANTHROPIC_BASE_URL from ~/.claude/settings.json. */
  inheritAuthFromUserSettings: boolean;
  /** Extra env vars and settings for every worker. */
  env: Record<string, string>;
  settings: Record<string, unknown>;
  workers: WorkerConfig[];
  /** This computer's name on other machines (their `peers` key for it); the default for each peer's `as`. */
  machine?: string;
  /** Other machines' teams, by peer name (DESIGN.md §17). */
  peers: Record<string, PeerConfig>;
  /** The team's todo list and who keeps it (DESIGN.md §19). Unset = no reminders. */
  todo?: TodoConfig;
}

/** Defaults for the top-level config keys (also shown by `awm help config`). */
export const DEFAULTS = {
  dataDir: ".awm",
  model: "claude-opus-5-5",
  effort: "high" as Effort,
  permissionMode: "dontAsk" as WorkerPermissionMode,
  maxOpen: 3,
  cacheTtlSec: 300,
  cacheMarginSec: 30,
  t1: 253_000,
  t2: 393_000,
  autoCompactWindow: 500_000,
  turnHeadroom: 50_000,
  bgHoldMaxSec: 1800,
  preempt: false,
  keepWarm: KEEP_WARM_DEFAULTS,
  selfCompact: SELF_COMPACT_DEFAULTS,
  maxHops: 20,
  busyTimeoutSec: 3600,
  goalTimeoutSec: 14_400,
  maxRetries: 3,
  notify: true,
  shutdownScriptTimeoutSec: 30,
  inheritAuthFromUserSettings: true,
  env: {},
  settings: {},
  workers: [] as WorkerConfig[],
  peers: {} as Record<string, PeerConfig>,
};

export function configPath(): string {
  return path.resolve(process.env.AWM_CONFIG ?? path.join(ROOT, "awm.config.json"));
}

export function loadConfig(file = configPath()): Config {
  if (!fs.existsSync(file)) {
    throw new Error(`config not found: ${file} (copy awm.config.example.json to awm.config.json, or set AWM_CONFIG)`);
  }
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const base = path.dirname(file);
  const c = { ...DEFAULTS, ...raw } as Config;
  c.configPath = file;
  c.dataDir = path.resolve(base, c.dataDir);
  c.dbPath = path.join(c.dataDir, "awm.db");
  if (c.claudeConfigDir) c.claudeConfigDir = path.resolve(base, c.claudeConfigDir);

  checkEnv(c.env, "env", false);
  c.permissionMode ??= DEFAULTS.permissionMode;
  checkPermissionMode(c.permissionMode, "permissionMode");
  c.workers = expandPools(c.workers);
  const names = new Set<string>();
  for (const w of c.workers) {
    if (!NAME_RE.test(w.name)) throw new Error(`invalid worker name: ${w.name}`);
    if (RESERVED_NAMES.has(w.name)) throw new Error(`worker name is reserved: ${w.name}`);
    if (names.has(w.name)) throw new Error(`duplicate worker name: ${w.name}`);
    names.add(w.name);
    for (const [server, spec] of Object.entries(w.mcpServers ?? {})) {
      if (server === AWM_SERVER) throw new Error(`${w.name}: MCP server name "${AWM_SERVER}" is reserved`);
      if (!/^[a-z0-9_-]+$/i.test(server)) throw new Error(`${w.name}: invalid MCP server name "${server}"`);
      const ok = spec && typeof spec === "object" && ("command" in spec ? typeof spec.command === "string" : typeof (spec as { url?: unknown }).url === "string");
      if (!ok) throw new Error(`${w.name}: MCP server "${server}" needs a "command" (stdio) or a "url" (http, sse)`);
    }
    if (w.permissionMode === null) delete w.permissionMode;
    if (w.permissionMode !== undefined) checkPermissionMode(w.permissionMode, `${w.name}: permissionMode`);
    if (w.allowedTools && permissionModeFor(c, w) === "bypassPermissions") {
      throw new Error(
        `${w.name}: allowedTools does not limit a worker with permissionMode "bypassPermissions": ` +
          `remove it (disallowedTools still applies), or set "permissionMode": "dontAsk" for this worker`,
      );
    }
    if (w.env === null) delete w.env;
    if (w.env !== undefined) checkEnv(w.env, `${w.name}: env`, true);
    w.workdir = path.resolve(base, w.workdir);
    w.notes = path.resolve(base, w.notes ?? path.join(c.dataDir, "notes", `${w.name}.md`));
    const locked = protectedDir(w.notes);
    if (locked) throw new Error(`${w.name}: notes ${w.notes} is inside ${locked}: Claude Code refuses worker writes there; put the notes file elsewhere`);
    readInstructionsFile(w, base);
  }
  for (const pool of pools(c).keys()) {
    if (RESERVED_NAMES.has(pool)) throw new Error(`pool name is reserved: ${pool}`);
    if (names.has(pool)) throw new Error(`pool name "${pool}" is also a worker name`);
  }

  c.peers = checkPeers(c, base);
  const todo = checkTodo(c.todo, base, c.workers);
  if (todo) c.todo = todo;
  else delete c.todo;
  c.keepWarm = { ...KEEP_WARM_DEFAULTS, ...checkKeepWarm(c.keepWarm, "keepWarm") };
  c.selfCompact = { ...SELF_COMPACT_DEFAULTS, ...checkSelfCompact(c.selfCompact, "selfCompact") };
  for (const w of c.workers) {
    delete w.selfCompactOverride;
    if (w.selfCompact === null) delete w.selfCompact;
    if (w.selfCompact !== undefined) w.selfCompact = checkSelfCompact(w.selfCompact, `${w.name}: selfCompact`);
    if (w.keepWarm === null) delete w.keepWarm;
    if (w.keepWarm !== undefined && typeof w.keepWarm !== "boolean") w.keepWarm = checkKeepWarm(w.keepWarm, `${w.name}: keepWarm`);
  }
  if (typeof c.preempt !== "boolean") throw new Error(`preempt must be true or false, got ${JSON.stringify(c.preempt)}`);
  if (typeof c.notify !== "boolean") throw new Error(`notify must be true or false, got ${JSON.stringify(c.notify)}`);
  if (c.dailyBudgetUsd !== undefined && c.dailyBudgetUsd !== null && !(typeof c.dailyBudgetUsd === "number" && c.dailyBudgetUsd > 0)) {
    throw new Error(`dailyBudgetUsd must be a positive number, got ${JSON.stringify(c.dailyBudgetUsd)}`);
  }
  if (c.dailyBudgetUsd === null) delete c.dailyBudgetUsd;
  if (c.shutdownScript === null || c.shutdownScript === "") delete c.shutdownScript;
  if (c.shutdownScript !== undefined && typeof c.shutdownScript !== "string") {
    throw new Error(`shutdownScript must be a command line (string), got ${JSON.stringify(c.shutdownScript)}`);
  }
  if (!(typeof c.shutdownScriptTimeoutSec === "number" && c.shutdownScriptTimeoutSec > 0)) {
    throw new Error(`shutdownScriptTimeoutSec must be a positive number, got ${JSON.stringify(c.shutdownScriptTimeoutSec)}`);
  }
  if (!(typeof c.goalTimeoutSec === "number" && c.goalTimeoutSec > 0)) {
    throw new Error(`goalTimeoutSec must be a positive number, got ${JSON.stringify(c.goalTimeoutSec)}`);
  }
  if (!(c.cacheTtlSec > 0)) throw new Error(`cacheTtlSec must be a positive number, got ${JSON.stringify(c.cacheTtlSec)}`);
  if (!(c.cacheMarginSec >= 0 && c.cacheMarginSec < c.cacheTtlSec)) {
    throw new Error(`cacheMarginSec (${JSON.stringify(c.cacheMarginSec)}) must be >= 0 and < cacheTtlSec (${c.cacheTtlSec})`);
  }
  if (!(c.t1 < c.t2)) throw new Error(`t1 (${c.t1}) must be < t2 (${c.t2})`);
  const autoAt = c.autoCompactWindow - AUTO_COMPACT_BUFFER;
  if (autoAt < c.t2 + c.turnHeadroom) {
    throw new Error(
      `autoCompactWindow ${c.autoCompactWindow} auto-compacts at ~${autoAt}, which is below t2 + turnHeadroom (${c.t2 + c.turnHeadroom})`,
    );
  }
  return c;
}

function checkPermissionMode(v: unknown, where: string): void {
  if (!(PERMISSION_MODES as readonly unknown[]).includes(v)) throw new Error(`${where} must be one of ${PERMISSION_MODES.join(", ")}, got ${JSON.stringify(v)}`);
}

/** A worker's permission mode: its own, else the top-level one (DESIGN.md §12). */
export function permissionModeFor(cfg: Pick<Config, "permissionMode">, w: Pick<WorkerConfig, "permissionMode">): WorkerPermissionMode {
  return w.permissionMode ?? cfg.permissionMode;
}

/** Validates a `keepWarm` block (all keys optional). */
function checkKeepWarm(v: unknown, where: string): Partial<KeepWarmConfig> {
  if (v === undefined || v === null) return {};
  if (typeof v === "boolean") return { enabled: v };
  if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be true, false or an object, got ${JSON.stringify(v)}`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!["enabled", "maxIdleMin", "minContextTokens"].includes(k)) throw new Error(`${where}: unknown key "${k}" (enabled, maxIdleMin, minContextTokens)`);
  }
  if (o.enabled !== undefined && typeof o.enabled !== "boolean") throw new Error(`${where}.enabled must be true or false, got ${JSON.stringify(o.enabled)}`);
  if (o.maxIdleMin === null) delete o.maxIdleMin;
  if (o.maxIdleMin !== undefined && !(typeof o.maxIdleMin === "number" && o.maxIdleMin > 0)) {
    throw new Error(`${where}.maxIdleMin must be a positive number of minutes (unset = the break-even point), got ${JSON.stringify(o.maxIdleMin)}`);
  }
  if (o.minContextTokens !== undefined && !(typeof o.minContextTokens === "number" && o.minContextTokens >= 0)) {
    throw new Error(`${where}.minContextTokens must be a number >= 0, got ${JSON.stringify(o.minContextTokens)}`);
  }
  return o as Partial<KeepWarmConfig>;
}

/** Validates a `selfCompact` block (all keys optional). */
function checkSelfCompact(v: unknown, where: string): Partial<SelfCompactConfig> {
  if (v === undefined || v === null) return {};
  if (typeof v === "boolean") return { enabled: v };
  if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be true, false or an object, got ${JSON.stringify(v)}`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!["enabled", "minContextTokens"].includes(k)) throw new Error(`${where}: unknown key "${k}" (enabled, minContextTokens)`);
  }
  if (o.enabled !== undefined && typeof o.enabled !== "boolean") throw new Error(`${where}.enabled must be true or false, got ${JSON.stringify(o.enabled)}`);
  if (o.minContextTokens !== undefined && !(typeof o.minContextTokens === "number" && o.minContextTokens >= 0)) {
    throw new Error(`${where}.minContextTokens must be a number >= 0, got ${JSON.stringify(o.minContextTokens)}`);
  }
  return o as Partial<SelfCompactConfig>;
}

/** A worker's self-compaction settings now: the top-level block, then the worker's own, then `awm self-compact` (DESIGN.md §7). */
export function selfCompactFor(cfg: Pick<Config, "selfCompact">, w: Pick<WorkerConfig, "selfCompact" | "selfCompactOverride">): SelfCompactConfig {
  const own = w.selfCompact;
  const c = { ...cfg.selfCompact, ...(typeof own === "boolean" ? { enabled: own } : own) };
  return w.selfCompactOverride === undefined ? c : { ...c, enabled: w.selfCompactOverride };
}

/** A worker's keep-warm settings: the top-level block, then the worker's own (DESIGN.md §20). */
export function keepWarmFor(cfg: Pick<Config, "keepWarm">, w: Pick<WorkerConfig, "keepWarm">): KeepWarmConfig {
  const own = w.keepWarm;
  if (own === undefined) return cfg.keepWarm;
  if (typeof own === "boolean") return { ...cfg.keepWarm, enabled: own };
  return { ...cfg.keepWarm, ...own };
}

/**
 * Expands each worker entry with `count` into a pool of members <name>-1 ...
 * <name>-<count> (DESIGN.md §6). Members get their own workdir and notes file
 * through "{name}"; sharing a workdir needs `sharedWorkdir: true`, sharing a
 * notes file is never allowed.
 */
export function expandPools(workers: WorkerConfig[]): WorkerConfig[] {
  const out: WorkerConfig[] = [];
  for (const w of workers) {
    if (w.count === undefined) {
      const { count: _c, sharedWorkdir: _s, pool: _p, ...plain } = w;
      out.push({ ...plain, workdir: plain.workdir.replaceAll("{name}", w.name), notes: plain.notes?.replaceAll("{name}", w.name) });
      continue;
    }
    if (!Number.isInteger(w.count) || w.count < 1) throw new Error(`${w.name}: count must be a positive integer, got ${JSON.stringify(w.count)}`);
    if (w.count > 1 && !w.workdir.includes("{name}") && !w.sharedWorkdir) {
      throw new Error(
        `${w.name}: count is ${w.count}, so each member needs its own workdir: put {name} in workdir (e.g. "../wt/{name}"), ` +
          `or set "sharedWorkdir": true if the members only read it`,
      );
    }
    if (w.count > 1 && w.notes && !w.notes.includes("{name}")) throw new Error(`${w.name}: notes must contain {name} when count > 1`);
    const { count: _c, sharedWorkdir: _s, ...base } = w;
    for (let i = 1; i <= w.count; i++) {
      const name = `${w.name}-${i}`;
      out.push({ ...base, name, pool: w.name, workdir: base.workdir.replaceAll("{name}", name), notes: base.notes?.replaceAll("{name}", name) });
    }
  }
  return out;
}

/**
 * Puts the text of `instructionsFile` (relative to the config file) in
 * `instructions`, so the prompt and its hash (DESIGN.md §9) see the file's
 * content: an edited file counts as changed instructions at the next start.
 */
function readInstructionsFile(w: WorkerConfig, base: string): void {
  if (w.instructionsFile === undefined || w.instructionsFile === null || w.instructionsFile === "") {
    delete w.instructionsFile;
    return;
  }
  if (typeof w.instructionsFile !== "string") throw new Error(`${w.name}: instructionsFile must be a path, got ${JSON.stringify(w.instructionsFile)}`);
  if (w.instructions) throw new Error(`${w.name}: set either instructions or instructionsFile, not both`);
  const file = path.resolve(base, w.instructionsFile);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`${w.name}: cannot read instructionsFile ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  w.instructionsFile = file;
  const trimmed = text.replace(/^﻿/, "").replace(/\r\n/g, "\n").trim();
  if (trimmed) w.instructions = trimmed;
  else delete w.instructions;
}

/** An `env` object: string values (or null, if `allowNull`), and not AWM_WORKER/AWM_CONFIG. */
function checkEnv(env: unknown, at: string, allowNull: boolean): void {
  if (typeof env !== "object" || env === null || Array.isArray(env)) throw new Error(`${at} must be an object: { "NAME": "value" }`);
  for (const [k, v] of Object.entries(env)) {
    if (RESERVED_ENV.has(k)) throw new Error(`${at}.${k}: awm sets ${k} itself`);
    if (typeof v === "string" || (allowNull && v === null)) continue;
    throw new Error(`${at}.${k} must be a string${allowNull ? " or null" : ""}, got ${JSON.stringify(v)}`);
  }
}

/** Validates `peers` and fills in defaults (DESIGN.md §17). */
function checkPeers(c: Config, base: string): Record<string, PeerConfig> {
  if (c.machine !== undefined && !(typeof c.machine === "string" && NAME_RE.test(c.machine) && !RESERVED_NAMES.has(c.machine))) {
    throw new Error(`machine must be a name like "pc" or "desktop", got ${JSON.stringify(c.machine)}`);
  }
  const raw: unknown = c.peers ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("peers must be an object: { <peer name>: {...} }");
  const local = new Set([...c.workers.map((w) => w.name), ...pools(c).keys()]);
  const out: Record<string, PeerConfig> = {};
  for (const [name, spec] of Object.entries(raw as Record<string, unknown>)) {
    const at = `peers.${name}`;
    if (!NAME_RE.test(name)) throw new Error(`invalid peer name: ${name}`);
    if (RESERVED_NAMES.has(name)) throw new Error(`peer name is reserved: ${name}`);
    if (name === c.machine) throw new Error(`peers.${name}: that is this machine's own name ("machine")`);
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error(`${at} must be an object`);
    const p = spec as Record<string, unknown>;
    const str = (k: string) => {
      if (p[k] === undefined || p[k] === null || p[k] === "") return undefined;
      if (typeof p[k] !== "string") throw new Error(`${at}.${k} must be a string, got ${JSON.stringify(p[k])}`);
      return p[k] as string;
    };
    if (!Array.isArray(p.workers) || !p.workers.length || !p.workers.every((w) => typeof w === "string")) {
      throw new Error(`${at}.workers must list the local workers or pools that may message ${name}`);
    }
    for (const w of p.workers as string[]) if (!local.has(w)) throw new Error(`${at}.workers: unknown worker or pool "${w}"`);
    if (p.passive !== undefined && typeof p.passive !== "boolean") throw new Error(`${at}.passive must be true or false`);
    const passive = p.passive === true;
    const peer: PeerConfig = { passive, workers: [...new Set(p.workers as string[])], pollSec: 45, timeoutSec: 60, forwardHuman: false };
    if (passive) {
      for (const k of ["ssh", "command", "awmDir", "config", "as", "identity", "sshArgs", "pollSec", "timeoutSec", "forwardHuman"]) {
        if (p[k] !== undefined) throw new Error(`${at}.${k}: a passive peer connects to this machine, so it takes only "workers"`);
      }
    } else {
      peer.ssh = str("ssh");
      if (!peer.ssh || peer.ssh.startsWith("-")) throw new Error(`${at}.ssh must be the SSH destination (user@host), or set "passive": true`);
      const identity = str("identity");
      if (identity) peer.identity = identity.startsWith("~") ? identity : path.resolve(base, identity);
      if (p.sshArgs !== undefined) {
        if (!Array.isArray(p.sshArgs) || !p.sshArgs.every((a) => typeof a === "string")) throw new Error(`${at}.sshArgs must be an array of strings`);
        peer.sshArgs = p.sshArgs as string[];
      }
      peer.command = str("command");
      peer.awmDir = str("awmDir");
      peer.config = str("config");
      peer.as = str("as") ?? c.machine;
      if (!peer.command) {
        if (!peer.awmDir) throw new Error(`${at}: set "awmDir" (the awm checkout on ${name}) or "command"`);
        if (!peer.as || !NAME_RE.test(peer.as)) {
          throw new Error(`${at}: set "machine" (this computer's name, its peers key on ${name}) or ${at}.as`);
        }
      }
      for (const k of ["pollSec", "timeoutSec"] as const) {
        if (p[k] === undefined) continue;
        if (!(typeof p[k] === "number" && p[k] >= (k === "pollSec" ? 5 : 1))) throw new Error(`${at}.${k} must be a number >= ${k === "pollSec" ? 5 : 1}`);
        peer[k] = p[k] as number;
      }
      if (p.forwardHuman !== undefined && typeof p.forwardHuman !== "boolean") throw new Error(`${at}.forwardHuman must be true or false`);
      peer.forwardHuman = p.forwardHuman === true;
    }
    out[name] = peer;
  }
  return out;
}

/** "desktop/planner" -> { peer: "desktop", name: "planner" }; null for a local address. */
export function parsePeerAddress(addr: string): { peer: string; name: string } | null {
  const i = addr.indexOf("/");
  return i < 0 ? null : { peer: addr.slice(0, i), name: addr.slice(i + 1) };
}

/** Local addresses a peer's workers may message: the listed workers and pools, and the members of listed pools. */
export function peerLocalNames(cfg: Pick<Config, "workers">, peer: PeerConfig): Set<string> {
  const names = new Set(peer.workers);
  for (const w of cfg.workers) if (w.pool && peer.workers.includes(w.pool)) names.add(w.name);
  return names;
}

/** Whether `from` (a local worker or "human") may message the peer's workers. */
export function mayUsePeer(cfg: Pick<Config, "workers">, peer: PeerConfig, from: string): boolean {
  return from === "human" || peerLocalNames(cfg, peer).has(from);
}

/** pool name -> its members, in config order. */
export function pools(cfg: Pick<Config, "workers">): Map<string, WorkerConfig[]> {
  const m = new Map<string, WorkerConfig[]>();
  for (const w of cfg.workers) if (w.pool) m.set(w.pool, [...(m.get(w.pool) ?? []), w]);
  return m;
}

export function readUserAuth(): { apiKeyHelper?: string; baseUrl?: string } {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf8"));
    return { apiKeyHelper: s.apiKeyHelper, baseUrl: s.env?.ANTHROPIC_BASE_URL };
  } catch {
    return {};
  }
}

/**
 * Environment for a worker's Claude Code process: the parent env minus any
 * Claude Code session variables (ids, messaging socket/token) this process may
 * have inherited, plus auth, an optional config dir, the top-level `env`, the
 * worker's own `env` over it (null drops a key), and last the worker identity
 * that `awm send` uses as the sender.
 */
export function workerEnv(cfg: Config, worker: Pick<WorkerConfig, "name" | "env">): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "CLAUDECODE" || k === "CLAUDE_PID" || k === "CLAUDE_EFFORT") continue;
    if (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_GIT_BASH_PATH") continue;
    if (k.startsWith("AWM_")) continue;
    env[k] = v;
  }
  const auth = cfg.inheritAuthFromUserSettings ? readUserAuth() : {};
  const out: Record<string, string | undefined> = {
    ...env,
    ...(auth.baseUrl
      ? { ANTHROPIC_BASE_URL: auth.baseUrl, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" }
      : {}),
    ...(cfg.claudeConfigDir ? { CLAUDE_CONFIG_DIR: cfg.claudeConfigDir } : {}),
    ...cfg.env,
  };
  // The SDK's env replaces the process environment, so a deleted key is really unset.
  for (const [k, v] of Object.entries(worker.env ?? {})) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  out.AWM_WORKER = worker.name;
  out.AWM_CONFIG = cfg.configPath;
  return out;
}

/** Where Claude Code stores transcripts for workers. */
export function claudeConfigDir(cfg: Config): string {
  return cfg.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
}

export function transcriptExists(cfg: Config, sessionId: string): boolean {
  const projects = path.join(claudeConfigDir(cfg), "projects");
  if (!fs.existsSync(projects)) return false;
  return fs.readdirSync(projects).some((d) => fs.existsSync(path.join(projects, d, `${sessionId}.jsonl`)));
}
