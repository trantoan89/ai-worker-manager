import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const CLI_PATH = path.join(ROOT, "src", "cli.ts");

/** Tokens between autoCompactWindow and the point where auto-compaction fires (measured, DESIGN.md §16.4). */
export const AUTO_COMPACT_BUFFER = 33_000;
export const RESERVED_NAMES = new Set(["human", "system"]);
export const DEFAULT_ALLOWED_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep", "Bash"];

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface WorkerConfig {
  name: string;
  role: string;
  workdir: string;
  model?: string;
  effort?: Effort;
  /** Extra role instructions appended to the system prompt. */
  instructions?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  /** Notes/handoff file. Default: <dataDir>/notes/<name>.md */
  notes?: string;
}

export interface Config {
  configPath: string;
  dataDir: string;
  dbPath: string;
  model: string;
  effort: Effort;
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
  maxHops: number;
  busyTimeoutSec: number;
  maxRetries: number;
  /** Desktop notification (Windows toast + beep) for each message to the human. */
  notify: boolean;
  /** Pause new turns once today's spend (local day, all workers) reaches this. Unset = no limit. */
  dailyBudgetUsd?: number;
  /** CLAUDE_CONFIG_DIR for workers; unset = the default (~/.claude). */
  claudeConfigDir?: string;
  /** Copy apiKeyHelper and env.ANTHROPIC_BASE_URL from ~/.claude/settings.json. */
  inheritAuthFromUserSettings: boolean;
  /** Extra env vars and settings for every worker. */
  env: Record<string, string>;
  settings: Record<string, unknown>;
  workers: WorkerConfig[];
}

const DEFAULTS = {
  dataDir: ".awm",
  model: "claude-opus-5-5",
  effort: "high" as Effort,
  maxOpen: 3,
  cacheTtlSec: 300,
  cacheMarginSec: 30,
  t1: 253_000,
  t2: 393_000,
  autoCompactWindow: 500_000,
  turnHeadroom: 50_000,
  bgHoldMaxSec: 1800,
  maxHops: 20,
  busyTimeoutSec: 3600,
  maxRetries: 3,
  notify: true,
  inheritAuthFromUserSettings: true,
  env: {},
  settings: {},
  workers: [] as WorkerConfig[],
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

  const names = new Set<string>();
  for (const w of c.workers) {
    if (!/^[a-z][a-z0-9_-]*$/i.test(w.name)) throw new Error(`invalid worker name: ${w.name}`);
    if (RESERVED_NAMES.has(w.name)) throw new Error(`worker name is reserved: ${w.name}`);
    if (names.has(w.name)) throw new Error(`duplicate worker name: ${w.name}`);
    names.add(w.name);
    w.workdir = path.resolve(base, w.workdir);
    w.notes = path.resolve(base, w.notes ?? path.join(c.dataDir, "notes", `${w.name}.md`));
  }

  if (typeof c.notify !== "boolean") throw new Error(`notify must be true or false, got ${JSON.stringify(c.notify)}`);
  if (c.dailyBudgetUsd !== undefined && c.dailyBudgetUsd !== null && !(typeof c.dailyBudgetUsd === "number" && c.dailyBudgetUsd > 0)) {
    throw new Error(`dailyBudgetUsd must be a positive number, got ${JSON.stringify(c.dailyBudgetUsd)}`);
  }
  if (c.dailyBudgetUsd === null) delete c.dailyBudgetUsd;
  if (!(c.t1 < c.t2)) throw new Error(`t1 (${c.t1}) must be < t2 (${c.t2})`);
  const autoAt = c.autoCompactWindow - AUTO_COMPACT_BUFFER;
  if (autoAt < c.t2 + c.turnHeadroom) {
    throw new Error(
      `autoCompactWindow ${c.autoCompactWindow} auto-compacts at ~${autoAt}, which is below t2 + turnHeadroom (${c.t2 + c.turnHeadroom})`,
    );
  }
  return c;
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
 * have inherited, plus auth, an optional config dir, and the worker identity
 * that `awm send` uses as the sender.
 */
export function workerEnv(cfg: Config, worker: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "CLAUDECODE" || k === "CLAUDE_PID" || k === "CLAUDE_EFFORT") continue;
    if (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_GIT_BASH_PATH") continue;
    if (k.startsWith("AWM_")) continue;
    env[k] = v;
  }
  const auth = cfg.inheritAuthFromUserSettings ? readUserAuth() : {};
  return {
    ...env,
    ...(auth.baseUrl
      ? { ANTHROPIC_BASE_URL: auth.baseUrl, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" }
      : {}),
    ...(cfg.claudeConfigDir ? { CLAUDE_CONFIG_DIR: cfg.claudeConfigDir } : {}),
    AWM_WORKER: worker,
    AWM_CONFIG: cfg.configPath,
    ...cfg.env,
  };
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
