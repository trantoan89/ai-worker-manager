import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, test } from "node:test";
import { loadConfig, permissionModeFor } from "../src/config.ts";
import { Harness } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

describe("permissionMode", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-perm-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const load = (top: object, ...workers: object[]) => {
    const f = path.join(dir, "awm.config.json");
    fs.writeFileSync(f, JSON.stringify({ ...top, workers: workers.map((w, i) => ({ name: `w${i}`, role: "works", workdir: ".", ...w })) }));
    const cfg = loadConfig(f);
    return cfg.workers.map((w) => permissionModeFor(cfg, w));
  };
  const bypass = { permissionMode: "bypassPermissions" };
  const dontAsk = { permissionMode: "dontAsk" };

  test("dontAsk by default; a worker's own value wins over the top-level one; null means unset", () => {
    assert.deepEqual(load({}, {}, bypass), ["dontAsk", "bypassPermissions"]);
    assert.deepEqual(load(bypass, {}, dontAsk, { permissionMode: null }), ["bypassPermissions", "dontAsk", "bypassPermissions"]);
    assert.deepEqual(load({ permissionMode: null }, {}), ["dontAsk"]);
  });

  test("rejects other modes, and allowedTools on a worker it would not limit", () => {
    assert.throws(() => load({ permissionMode: "auto" }, {}), /^Error: permissionMode must be one of dontAsk, bypassPermissions, got "auto"/);
    assert.throws(() => load({}, { permissionMode: true }), /w0: permissionMode must be one of/);
    assert.throws(() => load({}, { ...bypass, allowedTools: ["Read"] }), /w0: allowedTools does not limit/);
    assert.throws(() => load(bypass, { allowedTools: [] }), /w0: allowedTools does not limit/, "also through the top-level key");
    assert.deepEqual(load(bypass, { ...dontAsk, allowedTools: ["Read"] }, { disallowedTools: ["Bash(git push:*)"] }), ["dontAsk", "bypassPermissions"]);
  });

  test("the session gets the mode, with the SDK's opt-in only for bypassPermissions; disallowedTools stay", async () => {
    h = new Harness();
    const alice = h.cfg.workers.find((w) => w.name === "alice")!;
    alice.permissionMode = "bypassPermissions";
    alice.disallowedTools = ["Bash(git push:*)"];
    h.start();
    const a = h.send("alice", "do anything");
    const b = h.send("bob", "hello");
    await h.until(() => h!.msg(a).status === "done" && h!.msg(b).status === "done", "both delivered");

    const opts = h.session("alice").options;
    assert.equal(opts.permissionMode, "bypassPermissions");
    assert.equal(opts.allowDangerouslySkipPermissions, true);
    assert.deepEqual(opts.disallowedTools, ["Bash(git push:*)"]);
    const bob = h.session("bob").options;
    assert.equal(bob.permissionMode, "dontAsk");
    assert.equal(bob.allowDangerouslySkipPermissions, undefined);
  });
});
