import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import path from "node:path";

export function samePath(a: string, b: string): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Lets a worker read, write and edit its own notes file whatever its role's
 * allowedTools (DESIGN.md §9). Read-only roles would otherwise be denied in
 * dontAsk mode and lose their only recovery path. The worker that keeps the
 * team's todo list (DESIGN.md §19) gets the same for that file. Any other path
 * falls through to the normal permission rules (verified by probe t8).
 */
export function notesFileHook(notesPath: string, todoPath?: string): HookCallbackMatcher {
  return {
    matcher: "Read|Write|Edit",
    hooks: [
      async (input) => {
        if (input.hook_event_name !== "PreToolUse") return {};
        const fp = (input.tool_input as { file_path?: unknown } | undefined)?.file_path;
        if (typeof fp !== "string") return {};
        const why = samePath(fp, notesPath) ? "the worker's own notes file" : todoPath && samePath(fp, todoPath) ? "the team's todo list, kept by this worker" : null;
        if (!why) return {};
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            permissionDecisionReason: why,
          },
        };
      },
    ],
  };
}
