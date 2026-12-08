import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { notesFileHook } from "../src/hooks.ts";

const notes = path.resolve("data", "notes", "alice.md");
const hook = notesFileHook(notes).hooks[0];
const call = (tool_name: string, file_path: unknown, hook_event_name = "PreToolUse") =>
  hook({ hook_event_name, tool_name, tool_input: { file_path } } as never, undefined, { signal: new AbortController().signal });

test("the notes hook allows Read, Write and Edit of the worker's own notes file", async () => {
  assert.match(notesFileHook(notes).matcher!, /Write/);
  for (const tool of ["Read", "Write", "Edit"]) {
    const out = (await call(tool, notes)) as { hookSpecificOutput?: { permissionDecision?: string } };
    assert.equal(out.hookSpecificOutput?.permissionDecision, "allow", tool);
  }
  const rel = path.relative(process.cwd(), notes);
  const out = (await call("Write", rel)) as { hookSpecificOutput?: { permissionDecision?: string } };
  assert.equal(out.hookSpecificOutput?.permissionDecision, "allow", "relative path to the same file");
});

test("the notes hook leaves every other path to the normal permission rules", async () => {
  assert.deepEqual(await call("Write", path.resolve("data", "notes", "bob.md")), {});
  assert.deepEqual(await call("Write", path.resolve("src", "x.ts")), {});
  assert.deepEqual(await call("Write", undefined), {});
  assert.deepEqual(await call("Write", notes, "PostToolUse"), {});
});

test("protectedDir: Claude Code's protected directories, except .claude/commands, agents and skills, also through a symlink", async () => {
  const { protectedDir } = await import("../src/hooks.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const root = path.resolve("proj");
  assert.equal(protectedDir(path.join(root, ".claude", "todo", "x", "TODO.md")), path.join(root, ".claude"));
  assert.equal(protectedDir(path.join(root, ".git", "notes.md")), path.join(root, ".git"));
  assert.equal(protectedDir(path.join(root, ".Claude", "a.md")), path.join(root, ".Claude"), "any case");
  for (const ok of ["commands", "agents", "skills"]) assert.equal(protectedDir(path.join(root, ".claude", ok, "a.md")), null, ok);
  assert.equal(protectedDir(path.join(root, "todo", "TODO.md")), null);
  assert.equal(protectedDir(path.join(root, ".awm-heron", "notes", "a.md")), null);
  assert.equal(protectedDir(path.join(root, ".claude")), null, "the directory's own name as the file is not inside it");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-prot-"));
  try {
    fs.mkdirSync(path.join(dir, ".claude", "todo"), { recursive: true });
    try {
      fs.symlinkSync(path.join(dir, ".claude", "todo"), path.join(dir, "todo"), "junction");
    } catch {
      return; // no symlinks allowed here
    }
    assert.equal(protectedDir(path.join(dir, "todo", "TODO.md")), path.join(fs.realpathSync(dir), ".claude"), "a link into .claude");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
