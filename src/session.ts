import {
  query,
  type Options,
  type Query,
  type SDKAssistantMessageError,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { setTimeout as sleep } from "node:timers/promises";

/** Async input stream for streaming-input mode. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private q: SDKUserMessage[] = [];
  private wake?: () => void;
  private done = false;

  push(text: string) {
    this.q.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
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

export interface SessionHooks {
  /** A turn started (each turn begins with a system/init message), prompted or not. */
  onTurnStart(): void;
  /**
   * The turn ended. `apiError` is the error label of the turn's synthetic
   * assistant message when the API refused it after the SDK's own retries
   * (e.g. "rate_limit", "authentication_failed", "server_error"; DESIGN.md §13).
   */
  onResult(r: SDKResultMessage, apiError?: SDKAssistantMessageError): void;
  /** A rate_limit_event (plan limits; only sent for claude.ai sign-ins). */
  onRateLimit?(status: string, resetsAt: number | undefined): void;
  /**
   * A main-thread API response arrived mid-turn, with its context size
   * (input + cache writes + cache reads + output), so `awm status` is live
   * during long turns instead of showing the size from before the turn.
   */
  onApiCall(tokens: number | undefined): void;
  /** `postTokens`: the context size after compacting, when the SDK reports it. */
  onCompact(trigger: "manual" | "auto", preTokens: number, postTokens?: number): void;
  /**
   * The SDK started (true) or stopped (false) compacting: system/status
   * "compacting", repeated every 30 s while it lasts, then another status;
   * the compact_boundary and the turn's result also end it.
   */
  onCompacting(on: boolean): void;
  onBackgroundTasks(count: number): void;
  /** The stream ended. `closing` is true when close() was called. */
  onEnded(closing: boolean, error: unknown): void;
}

/** What the manager needs from a session. Tests substitute a scripted fake. */
export interface SessionLike {
  readonly sessionId: string | undefined;
  readonly lastApiTime: number | undefined;
  readonly bgTasks: { task_id: string; description: string }[];
  readonly ended: boolean;
  readonly stderr: string[];
  send(text: string): void;
  nextResult(timeoutMs: number): Promise<SDKResultMessage | null>;
  contextTokens(): Promise<number | undefined>;
  interrupt(): Promise<void>;
  stopBackgroundTasks(timeoutMs?: number): Promise<void>;
  close(): void;
}

export type SessionFactory = (options: Options, hooks: SessionHooks) => SessionLike;

/** One live Agent SDK session in streaming-input mode (DESIGN.md §15.1). */
export class WorkerSession implements SessionLike {
  private readonly q: Query;
  private readonly inbox = new Inbox();
  private readonly hooks: SessionHooks;
  private resultWaiters = new Set<(r: SDKResultMessage | null) => void>();
  private closing = false;
  /** Error label of the current turn's synthetic assistant message, if any. */
  private turnApiError: SDKAssistantMessageError | undefined;

  sessionId: string | undefined;
  lastApiTime: number | undefined;
  lastUsageTokens: number | undefined;
  bgTasks: { task_id: string; description: string }[] = [];
  ended = false;
  readonly stderr: string[] = [];

  constructor(options: Options, hooks: SessionHooks) {
    this.hooks = hooks;
    this.q = query({
      prompt: this.inbox,
      options: {
        ...options,
        stderr: (d) => {
          this.stderr.push(d);
          if (this.stderr.length > 50) this.stderr.shift();
        },
      },
    });
    void this.pump();
  }

  private async pump() {
    let error: unknown;
    try {
      for await (const m of this.q) {
        if (m.type === "system") {
          if (m.subtype === "init") {
            this.sessionId = m.session_id;
            this.turnApiError = undefined;
            this.hooks.onTurnStart();
          } else if (m.subtype === "background_tasks_changed") {
            this.bgTasks = m.tasks.filter((t) => !t.ambient).map((t) => ({ task_id: t.task_id, description: t.description }));
            this.hooks.onBackgroundTasks(this.bgTasks.length);
          } else if (m.subtype === "status") {
            this.hooks.onCompacting(m.status === "compacting");
          } else if (m.subtype === "compact_boundary") {
            const post = m.compact_metadata.post_tokens;
            if (post !== undefined) this.lastUsageTokens = post;
            this.hooks.onCompacting(false);
            this.hooks.onCompact(m.compact_metadata.trigger, m.compact_metadata.pre_tokens, post);
          }
        } else if (m.type === "rate_limit_event") {
          this.hooks.onRateLimit?.(m.rate_limit_info.status, m.rate_limit_info.resetsAt);
        } else if (m.type === "assistant") {
          if (m.error) this.turnApiError = m.error;
          // Subagent answers (parent_tool_use_id set) have their own context and do not warm this one's cache.
          if (m.message.model !== "<synthetic>" && m.parent_tool_use_id === null) {
            this.lastApiTime = Date.now();
            const u = m.message.usage;
            if (u) {
              this.lastUsageTokens =
                (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
            }
            this.hooks.onApiCall(this.lastUsageTokens);
          }
        } else if (m.type === "result") {
          this.sessionId = m.session_id;
          const waiters = [...this.resultWaiters];
          this.resultWaiters.clear();
          waiters.forEach((w) => w(m));
          const apiError = this.turnApiError;
          this.turnApiError = undefined;
          this.hooks.onResult(m, apiError);
        }
      }
    } catch (e) {
      error = e;
    } finally {
      this.ended = true;
      const waiters = [...this.resultWaiters];
      this.resultWaiters.clear();
      waiters.forEach((w) => w(null));
      this.hooks.onEnded(this.closing, error);
    }
  }

  send(text: string) {
    this.inbox.push(text);
  }

  /** Resolves with the next result message, or null on timeout / end of stream. */
  nextResult(timeoutMs: number): Promise<SDKResultMessage | null> {
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (r: SDKResultMessage | null) => {
        clearTimeout(timer);
        this.resultWaiters.delete(done);
        resolve(r);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      this.resultWaiters.add(done);
    });
  }

  /** Current context size: getContextUsage (summary mode, no API calls), else last response usage. */
  async contextTokens(): Promise<number | undefined> {
    try {
      const u = await this.q.getContextUsage({ detail: "summary" });
      return u.totalTokens;
    } catch {
      return this.lastUsageTokens;
    }
  }

  async autoCompactThreshold(): Promise<number | undefined> {
    try {
      return (await this.q.getContextUsage({ detail: "summary" })).autoCompactThreshold;
    } catch {
      return undefined;
    }
  }

  async interrupt() {
    try {
      await this.q.interrupt();
    } catch {
      /* already idle or ended */
    }
  }

  /** stopTask each live background task, then wait (bounded) for the set to empty. */
  async stopBackgroundTasks(timeoutMs = 10_000) {
    for (const t of this.bgTasks) {
      try {
        await this.q.stopTask(t.task_id);
      } catch {
        /* ignore */
      }
    }
    const until = Date.now() + timeoutMs;
    while (this.bgTasks.length && !this.ended && Date.now() < until) await sleep(200);
  }

  close() {
    this.closing = true;
    this.inbox.end();
    this.q.close();
  }
}
