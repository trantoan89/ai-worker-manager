import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";

/**
 * Directories where Claude Code asks a person before any write, whatever the
 * permission rules or PreToolUse hooks say. A dontAsk worker is refused there
 * (seen 2026-12-08 for a todo list under .claude/todo; DESIGN.md §16.4). Only
 * .claude/commands, .claude/agents and .claude/skills are exempt. From the
 * list in Claude Code 2.1.337.
 */
const PROTECTED_DIRS = [".git", ".vscode", ".idea", ".claude", ".husky", ".cargo", ".devcontainer", ".yarn", ".mvn", ".claude-science"];
const CLAUDE_EXEMPT = ["commands", "agents", "skills"];

/** The protected directory (see PROTECTED_DIRS) that `file` lies in, also through symlinks, or null. */
export function protectedDir(file: string): string | null {
  const paths = [path.resolve(file)];
  try {
    paths.push(path.join(fs.realpathSync(path.dirname(paths[0])), path.basename(paths[0])));
  } catch {
    // the directory does not exist yet: only the path as given
  }
  for (const p of paths) {
    const parts = p.split(/[\\/]/);
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i].toLowerCase();
      if (!PROTECTED_DIRS.includes(name)) continue;
      if (name === ".claude" && CLAUDE_EXEMPT.includes(parts[i + 1]?.toLowerCase())) continue;
      return parts.slice(0, i + 1).join(path.sep);
    }
  }
  return null;
}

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
