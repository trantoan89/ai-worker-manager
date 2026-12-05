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
