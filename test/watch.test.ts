import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { projectDirName } from "../src/adopt.ts";
import { formatBatch } from "../src/messages.ts";
import type { MessageRow } from "../src/store.ts";
import { SEND_MESSAGE_TOOL } from "../src/tools.ts";
import { formatRecord, printer, tailEntries, watch, type Entry } from "../src/watch.ts";
import { Harness } from "./harness.ts";

const ID = "37f4310b-d535-4fac-a481-c8eec16f5513";
const ID2 = "d5e8990b-e9ca-4119-a0e0-daa12f914df2";

let clockMs = Date.parse("2026-12-08T10:00:00Z");
const at = () => new Date((clockMs += 1000)).toISOString();

const user = (content: unknown, extra: object = {}) => ({ type: "user", timestamp: at(), message: { role: "user", content }, ...extra });
const assistant = (...content: object[]) => ({ type: "assistant", timestamp: at(), message: { role: "assistant", model: "claude-opus-5-5", content } });
const toolUse = (name: string, input: object) => assistant({ type: "tool_use", id: "toolu_1", name, input });
const text = (t: string) => assistant({ type: "text", text: t });
const result = (content: unknown, isError = false) => user([{ type: "tool_result", tool_use_id: "toolu_1", content, ...(isError ? { is_error: true } : {}) }]);

/** The plain text lines of an entry. */
const show = (e: Entry | null) => e?.lines.map((l) => `${l.icon} ${l.text}`) ?? null;

const msg = (id: string, from: string, body: string, reply_to: string | null = null) =>
  ({ id, from_name: from, to_name: "alice", body, thread_id: "t1", reply_to, time: 0 }) as MessageRow;

describe("watch: formatting transcript records", () => {
  test("a delivery shows one line per message, the preface as a note", () => {
    const prompt = formatBatch([msg("m1", "human", "Fix the build.\nThen tell me."), msg("m2", "bob", "done", "m0")], "Your instructions changed.");
    assert.deepEqual(show(formatRecord(user(prompt), "alice")), [
      "← note: Your instructions changed.",
      "← mail from human (m1): Fix the build. ⏎ Then tell me.",
      "← mail from bob (m2, reply to m0): done",
    ]);
    // verbose: the body's own lines
    assert.deepEqual(show(formatRecord(user(formatBatch([msg("m1", "human", "a\nb")])), "alice", { verbose: true })), [
      "← mail from human (m1): a",
      "  b",
    ]);
  });

  test("other prompts: typed by the human (attached), /compact; harness records are skipped", () => {
    assert.deepEqual(show(formatRecord(user("Remember ATTACH-42"), "bob")), ["← Remember ATTACH-42"]);
    assert.deepEqual(show(formatRecord(user("<command-name>/compact</command-name>\n<command-args></command-args>"), "bob")), ["← /compact"]);
    assert.equal(formatRecord(user("<local-command-stdout>Compacted</local-command-stdout>"), "bob"), null);
    assert.equal(formatRecord(user("caveat", { isMeta: true }), "bob"), null);
    assert.equal(formatRecord(user("Summary: ...", { isCompactSummary: true }), "bob"), null);
    assert.equal(formatRecord({ ...text("in a subagent"), isSidechain: true }, "bob"), null);
    assert.equal(formatRecord({ type: "cost-state", totalCostUSD: 1 }, "bob"), null);
    assert.equal(formatRecord({ type: "attachment", timestamp: at(), attachment: { type: "date" } }, "bob"), null);
  });

  test("tool calls show what they act on", () => {
    const one = (name: string, input: object) => show(formatRecord(toolUse(name, input), "a"))![0];
    assert.equal(one("Bash", { command: "npm test\n  && echo ok", run_in_background: true }), "→ Bash  npm test ⏎ && echo ok  (background)");
    assert.equal(one("Edit", { file_path: "src/x.ts", old_string: "a", new_string: "b" }), "→ Edit  src/x.ts");
    assert.equal(one("Grep", { pattern: "foo", path: "src" }), "→ Grep  foo in src");
    assert.equal(one("Agent", { subagent_type: "Explore", description: "find callers", prompt: "..." }), "→ Agent  Explore: find callers");
    assert.equal(one(SEND_MESSAGE_TOOL, { to: "bob", body: "hi\nthere", reply_to: "m1" }), "→ send_message  to bob (reply to m1): hi ⏎ there");
    assert.equal(one("mcp__github__get_issue", { n: 1 }), '→ github:get_issue  {"n":1}');
    assert.equal(one("TaskList", {}), "→ TaskList");
  });

  test("assistant text is clipped to 3 lines unless verbose; thinking is not shown", () => {
    const long = text("1\n2\n3\n4\n5");
    assert.deepEqual(show(formatRecord(long, "a")), ["• 1", "  2", "  3", "  … (+2 lines)"]);
    assert.equal(show(formatRecord(long, "a", { verbose: true }))!.length, 5);
    assert.equal(formatRecord(assistant({ type: "thinking", thinking: "" }), "a"), null);
    // blank lines between paragraphs do not use up the preview
    assert.deepEqual(show(formatRecord(text("Done.\n\n**What changed:**\n\n- a\n- b"), "a")), ["• Done.", "  **What changed:**", "  - a", "  … (+1 lines)"]);
    assert.equal(show(formatRecord(text("Done.\n\nmore"), "a", { verbose: true }))!.length, 3);
  });

  test("tool results: errors always, the rest only verbose", () => {
    assert.deepEqual(show(formatRecord(result("Permission denied\nmore", true), "a")), ["✗ Permission denied"]);
    assert.equal(formatRecord(result([{ type: "text", text: "ok" }]), "a"), null);
    assert.deepEqual(show(formatRecord(result([{ type: "text", text: "ok" }]), "a", { verbose: true })), ["✓ ok"]);
  });

  test("errors and compaction", () => {
    const apiError = { ...assistant({ type: "text", text: "API Error: Request rejected (429)" }), isApiErrorMessage: true };
    assert.deepEqual(show(formatRecord(apiError, "a")), ["✗ API Error: Request rejected (429)"]);
    const retry = { type: "system", subtype: "api_error", timestamp: at(), error: { formatted: "529 overloaded" }, retryAttempt: 2, maxRetries: 10, retryInMs: 2300 };
    assert.deepEqual(show(formatRecord(retry, "a")), ["! API error 529 overloaded, retry 2/10 in 2.3s"]);
    const boundary = { type: "system", subtype: "compact_boundary", timestamp: at(), compactMetadata: { trigger: "auto", preTokens: 467_200 } };
    assert.deepEqual(show(formatRecord(boundary, "a")), ["─ compacted (auto) at 467K"]);
  });

  test("printer: time, name column, cut to the width", () => {
    const out: string[] = [];
    const p = printer((l) => out.push(stripVTControlCharacters(l)), 5, 40);
    const now = Date.now();
    p.print([{ time: now, worker: "bob", lines: [{ icon: "→", text: "Bash  " + "x".repeat(60) }, { icon: " ", text: "two" }] }]);
    assert.equal(out.length, 2);
    assert.match(out[0], /^\d\d:\d\d:\d\d bob   → Bash  x+…$/);
    assert.equal(out[0].length, 40);
    assert.equal(out[1], `${" ".repeat(17)}two`); // under the text, past time, name and icon
  });
});

describe("watch: reading transcripts", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  const transcript = (h: Harness, id: string, records: object[] = []) => {
    const wd = h.cfg.workers.find((w) => w.name === "alice")!.workdir;
    const dir = path.join(h.cfg.claudeConfigDir!, "projects", projectDirName(wd));
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(f, records.map((r) => JSON.stringify(r) + "\n").join(""));
    return f;
  };
  const target = (h: Harness) => [{ name: "alice", workdir: h.cfg.workers.find((w) => w.name === "alice")!.workdir }];

  test("the tail of a large transcript: the last N entries, none cut in half", () => {
    h = new Harness();
    const filler = { type: "attachment", timestamp: at(), attachment: { type: "x", pad: "p".repeat(5000) } };
    const records: object[] = [];
    for (let i = 0; i < 300; i++) records.push(text(`step ${i}`), filler);
    const f = transcript(h, ID, records);
    assert.ok(fs.statSync(f).size > 1 << 20);
    const { entries, end } = tailEntries(f, "alice", 30);
    assert.deepEqual(entries.map((e) => e.lines[0].text), Array.from({ length: 30 }, (_, i) => `step ${270 + i}`));
    assert.equal(end, fs.statSync(f).size);
  });

  test("follow: new steps as they are written, a half-written line once complete, then the next session", async () => {
    h = new Harness();
    h.store.updateWorker("alice", { session_id: ID });
    const f = transcript(h, ID, [text("before")]);
    const out: string[] = [];
    const stop = new AbortController();
    const done = watch({
      store: h.store,
      configDir: h.cfg.claudeConfigDir!,
      workers: target(h),
      count: 5,
      follow: true,
      signal: stop.signal,
      pollMs: 10,
      out: printer((l) => out.push(stripVTControlCharacters(l).replace(/^\d\d:\d\d:\d\d /, "")), 0),
    });
    const until = async (pred: () => boolean) => {
      for (let i = 0; i < 300 && !pred(); i++) await sleep(10);
      assert.ok(pred(), `timed out; output:\n${out.join("\n")}`);
    };
    await until(() => out.includes("• before"));

    const line = JSON.stringify(toolUse("Bash", { command: "npm test" })) + "\n";
    fs.appendFileSync(f, line.slice(0, 20));
    await sleep(50);
    assert.ok(!out.some((l) => l.includes("Bash")), "a half-written line is not read");
    fs.appendFileSync(f, line.slice(20) + JSON.stringify(result("boom", true)) + "\n");
    await until(() => out.includes("✗ boom"));
    assert.ok(out.includes("→ Bash  npm test"));

    // reset → a fresh session: say so and read it from its start
    h.store.updateWorker("alice", { session_id: null });
    await until(() => out.some((l) => l.endsWith("── session dropped")));
    h.store.updateWorker("alice", { session_id: ID2 });
    await until(() => out.some((l) => l.endsWith("── new session d5e8990b")));
    transcript(h, ID2, [text("fresh start")]);
    await until(() => out.includes("• fresh start"));

    stop.abort();
    await done;
    assert.equal(out.filter((l) => l === "• before").length, 1);
  });

  test("a worker without a session or transcript is reported, not an error", async () => {
    h = new Harness();
    const out: string[] = [];
    const opts = { store: h.store, configDir: h.cfg.claudeConfigDir!, workers: target(h), count: 5, out: printer((l) => out.push(stripVTControlCharacters(l)), 0) };
    await watch(opts);
    assert.match(out.join("\n"), /no session yet/);
    h.store.updateWorker("alice", { session_id: ID });
    await watch(opts);
    assert.match(out.join("\n"), /session 37f4310b: no transcript found/);
  });
});
