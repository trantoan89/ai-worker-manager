import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, test } from "node:test";
import { adoptSession, projectDirName, transcriptCost } from "../src/adopt.ts";
import { Harness } from "./harness.ts";

const ID = "37f4310b-d535-4fac-a481-c8eec16f5513";
const OTHER = "d5e8990b-e9ca-4119-a0e0-daa12f914df2";

const costState = (total: number, id = ID) =>
  JSON.stringify({ type: "cost-state", sessionId: id, totalCostUSD: total, modelUsage: {} });

/** Writes a CLI transcript of `id` in the project folder Claude Code uses for `workdir`. */
function cliTranscript(h: Harness, workdir: string, id: string, lines: string[]): string {
  const dir = path.join(h.cfg.claudeConfigDir!, "projects", projectDirName(workdir));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => l + "\n").join(""));
  return f;
}

const workdir = (h: Harness, name: string) => h.cfg.workers.find((w) => w.name === name)!.workdir;

describe("adopt", () => {
  let h: Harness;
  afterEach(() => h?.dispose());

  test("project folder names follow Claude Code's encoding", () => {
    // Real folder names seen under ~/.claude/projects.
    if (process.platform === "win32") assert.equal(projectDirName("D:\\Projects\\ai_worker_manager"), "D--Projects-ai-worker-manager");
    else assert.equal(projectDirName("/home/u/my_proj.x"), "-home-u-my-proj-x");
  });

  test("the worker resumes the adopted session, and its earlier spend is not counted again", async () => {
    h = new Harness();
    cliTranscript(h, workdir(h, "alice"), ID, ['{"type":"user"}', costState(40), '{"type":"assistant"}', costState(132.5), '{"type":"last-prompt"}']);
    h.costBySession.set(ID, 132.5); // the fake SDK continues the total from the transcript, like the real one
    const r = adoptSession(h.cfg, h.store, "alice", ID);
    assert.equal(r.cost, 132.5);
    assert.equal(r.replaced, null);
    assert.equal(h.worker("alice").session_id, ID);
    assert.equal(h.worker("alice").session_cost, 132.5);

    h.start();
    const m = h.send("alice", "hello");
    await h.until(() => h.msg(m).status === "done", "delivered");
    assert.equal(h.session("alice").options.resume, ID);
    assert.match(h.session("alice").sent[0], /instructions have changed.*You are the worker "alice"/s, "the session never had the worker's instructions");
    assert.equal(h.store.costSince(0), 0.25, "only the new turn is spend");
    assert.ok(h.store.events(10, "alice").some((e) => e.kind === "adopt"));
  });

  test("a transcript without a saved cost is adopted with an unknown base", () => {
    h = new Harness();
    cliTranscript(h, workdir(h, "alice"), ID, ['{"type":"user"}']);
    const r = adoptSession(h.cfg, h.store, "alice", ID);
    assert.equal(r.cost, null);
    assert.equal(h.worker("alice").session_cost, null);
  });

  test("refuses a session started in another directory", () => {
    h = new Harness();
    cliTranscript(h, workdir(h, "bob"), ID, [costState(1)]);
    assert.throws(() => adoptSession(h.cfg, h.store, "alice", ID), /started in another directory/);
    assert.equal(h.worker("alice").session_id, null);
  });

  test("refuses a missing transcript, a bad id, and a session another worker has", () => {
    h = new Harness();
    assert.throws(() => adoptSession(h.cfg, h.store, "alice", ID), /no transcript/);
    assert.throws(() => adoptSession(h.cfg, h.store, "alice", "not-a-uuid"), /not a session id/);
    assert.throws(() => adoptSession(h.cfg, h.store, "nobody", ID), /unknown worker/);
    cliTranscript(h, workdir(h, "alice"), ID, [costState(1)]);
    h.store.updateWorker("bob", { session_id: ID });
    assert.throws(() => adoptSession(h.cfg, h.store, "alice", ID), /already belongs to worker bob/);
  });

  test("replacing a worker's own session needs --force; a non-CLOSED worker is refused", () => {
    h = new Harness();
    cliTranscript(h, workdir(h, "alice"), ID, [costState(1)]);
    cliTranscript(h, workdir(h, "alice"), OTHER, [costState(2, OTHER)]);
    adoptSession(h.cfg, h.store, "alice", ID);
    assert.doesNotThrow(() => adoptSession(h.cfg, h.store, "alice", ID), "adopting the same session again is fine");
    assert.throws(() => adoptSession(h.cfg, h.store, "alice", OTHER), /--force/);
    const r = adoptSession(h.cfg, h.store, "alice", OTHER, { force: true });
    assert.equal(r.replaced, ID);
    assert.equal(h.worker("alice").session_cost, 2);

    h.store.updateWorker("alice", { state: "ATTACHED" });
    assert.throws(() => adoptSession(h.cfg, h.store, "alice", ID, { force: true }), /ATTACHED/);
  });
});

describe("transcriptCost", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-cost-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, text: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, text);
    return f;
  };

  test("finds the last cost-state far from the end and across chunk boundaries", () => {
    const filler = `{"type":"assistant","text":"${"x".repeat(1000)}"}\n`;
    const pad = (n: number) => filler.repeat(n);
    // ~1.5 MB after the record, so it sits in the second chunk read and may straddle a boundary.
    for (const shift of [0, 1, 37, 500]) {
      const f = file(`big${shift}.jsonl`, pad(10) + costState(7) + "\n" + pad(50) + costState(9.75) + "\n" + "y".repeat(shift) + "\n" + pad(1500));
      assert.equal(transcriptCost(f), 9.75, `shift ${shift}`);
    }
  });

  test("ignores a broken line and returns null when there is no record", () => {
    assert.equal(transcriptCost(file("none.jsonl", '{"type":"user"}\n')), null);
    assert.equal(transcriptCost(file("empty.jsonl", "")), null);
    assert.equal(transcriptCost(file("broken.jsonl", costState(3) + '\n{"type":"cost-state","totalCostUSD":')), 3);
  });
});
