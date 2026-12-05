import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadConfig, type WorkerConfig } from "../src/config.ts";
import { SEND_MESSAGE_TOOL } from "../src/tools.ts";
import { Harness } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

const browser = { command: "cmd", args: ["/c", "npx", "-y", "@playwright/mcp@0.0.86", "--headless"] };

describe("worker MCP servers", () => {
  test("a worker gets its own servers next to awm, with their tools allowed; others get none", async () => {
    h = new Harness();
    const alice = h.cfg.workers.find((w) => w.name === "alice")!;
    alice.mcpServers = { playwright: browser };
    alice.disallowedTools = ["mcp__playwright__browser_evaluate"];
    h.start();
    const a = h.send("alice", "test the site");
    const b = h.send("bob", "hello");
    await h.until(() => h!.msg(a).status === "done" && h!.msg(b).status === "done", "both delivered");

    const opts = h.session("alice").options;
    assert.deepEqual(opts.mcpServers?.playwright, browser);
    assert.ok(opts.mcpServers?.awm, "the awm server is still there");
    assert.ok(opts.allowedTools?.includes("mcp__playwright"));
    assert.ok(opts.allowedTools?.includes(SEND_MESSAGE_TOOL));
    assert.ok(opts.allowedTools?.includes("Bash"), "the default tools stay allowed");
    assert.deepEqual(opts.disallowedTools, ["mcp__playwright__browser_evaluate"]);

    const bob = h.session("bob").options;
    assert.deepEqual(Object.keys(bob.mcpServers ?? {}), ["awm"]);
    assert.ok(!bob.allowedTools?.some((t) => t.startsWith("mcp__playwright")));
  });

  test("loadConfig rejects the reserved name, bad names and servers without a command or url", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-mcp-"));
    try {
      const load = (mcpServers: unknown) => {
        const f = path.join(dir, "awm.config.json");
        const w: Omit<WorkerConfig, "mcpServers"> & { mcpServers: unknown } = { name: "qa", role: "tests", workdir: ".", mcpServers };
        fs.writeFileSync(f, JSON.stringify({ workers: [w] }));
        return loadConfig(f);
      };
      assert.throws(() => load({ awm: browser }), /"awm" is reserved/);
      assert.throws(() => load({ "a b": browser }), /invalid MCP server name/);
      assert.throws(() => load({ x: { args: ["y"] } }), /needs a "command"/);
      assert.throws(() => load({ x: { type: "http" } }), /needs a "command"/);
      assert.throws(() => load({ x: null }), /needs a "command"/);
      assert.deepEqual(load({ playwright: browser, api: { type: "http", url: "http://localhost:1" } }).workers[0].mcpServers?.playwright, browser);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
