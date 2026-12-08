import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { promptHash, systemPromptAppend } from "../src/prompt.ts";

describe("instructionsFile", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-config-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (workers: object[]) => {
    const f = path.join(dir, "awm.config.json");
    fs.writeFileSync(f, JSON.stringify({ workers }));
    return f;
  };
  const planner = (over: object = {}) => ({ name: "planner", role: "plans", workdir: ".", ...over });

  test("reads the file, relative to the config file, into instructions", () => {
    fs.mkdirSync(path.join(dir, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "prompts", "planner.md"), "﻿# Planner\r\n\r\nKeep the plan small.\r\n");
    const cfg = loadConfig(write([planner({ instructionsFile: "prompts/planner.md" }), { name: "coder", role: "codes", workdir: ".", count: 2, sharedWorkdir: true, instructionsFile: "prompts/planner.md" }]));
    const w = cfg.workers[0];
    assert.equal(w.instructions, "# Planner\n\nKeep the plan small.");
    assert.equal(w.instructionsFile, path.join(dir, "prompts", "planner.md"));
    assert.match(systemPromptAppend(cfg, w), /# Planner\n\nKeep the plan small\./);
    assert.equal(cfg.workers[2].instructions, w.instructions, "each pool member gets the file's text");

    const before = promptHash(cfg, w).split(":")[0];
    fs.writeFileSync(path.join(dir, "prompts", "planner.md"), "Keep the plan tiny.");
    const edited = loadConfig(write([planner({ instructionsFile: "prompts/planner.md" })]));
    assert.notEqual(promptHash(edited, edited.workers[0]).split(":")[0], before, "an edited file is changed instructions");
  });

  test("rejects a missing file, a non-string, and both keys at once", () => {
    assert.throws(() => loadConfig(write([planner({ instructionsFile: "nope.md" })])), /planner: cannot read instructionsFile .*nope\.md: ENOENT/);
    assert.throws(() => loadConfig(write([planner({ instructionsFile: 3 })])), /instructionsFile must be a path/);
    fs.writeFileSync(path.join(dir, "x.md"), "x");
    assert.throws(() => loadConfig(write([planner({ instructions: "y", instructionsFile: "x.md" })])), /either instructions or instructionsFile/);
  });
});

describe("todo", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-config-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (todo: unknown) => {
    const f = path.join(dir, "awm.config.json");
    fs.writeFileSync(f, JSON.stringify({ workers: [{ name: "planner", role: "plans", workdir: "." }, { name: "coder", role: "codes", workdir: "wt/{name}", count: 2 }], todo }));
    return f;
  };

  test("loadConfig resolves the file against the config and checks the worker", () => {
    const cfg = loadConfig(write({ file: "plan/TODO.md", worker: "planner", maxNudges: 3 }));
    assert.equal(cfg.todo?.file, path.join(dir, "plan", "TODO.md"));
    assert.equal(cfg.todo?.maxNudges, 3);
    assert.equal(loadConfig(write(null)).todo, undefined);
    assert.throws(() => loadConfig(write({ file: "TODO.md", worker: "coder" })), /"coder" is a pool/);
    assert.ok(loadConfig(write({ file: "TODO.md", worker: "coder-2" })).todo, "a pool member may keep it");
    const f = write(null);
    const raw = JSON.parse(fs.readFileSync(f, "utf8"));
    raw.workers[0].notes = ".claude/notes/planner.md";
    fs.writeFileSync(f, JSON.stringify(raw));
    assert.throws(() => loadConfig(f), /planner: notes .* is inside .*\.claude: Claude Code refuses worker writes there/);
  });
});
