import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ACTION_ENV,
  BODY_ENV,
  BODY_MAX_CHARS,
  KEEP_FILES,
  LAUNCH_ENV,
  TITLE_ENV,
  createNotifier,
  toastText,
  writeFullText,
  type SpawnFn,
} from "../src/notify.ts";

interface Call {
  command: string;
  args: string[];
  options: SpawnOptions;
  child: ChildProcess;
}

/**
 * A spawn stand-in that records the call and returns a fake child. The child
 * never exits by itself: tests emit 'close' on demand. kill() only counts.
 */
function fakeSpawn(calls: Call[], kills: { count: number } = { count: 0 }): SpawnFn {
  return (command, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stderr: new PassThrough(),
      kill: () => {
        kills.count++;
        return true;
      },
    }) as unknown as ChildProcess;
    calls.push({ command, args, options, child });
    return child;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const NASTY = `it's "done" <b>&amp; $(Remove-Item x) \`whoami\` ; & calc`;

describe("notifier", () => {
  test("non-Windows: no-op", () => {
    const calls: Call[] = [];
    createNotifier(() => {}, { platform: "linux", spawn: fakeSpawn(calls) })("alice", "hi");
    assert.equal(calls.length, 0);
  });

  test("Windows: message text goes only through env, never argv", () => {
    const calls: Call[] = [];
    createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls) })("alice", NASTY);
    assert.equal(calls.length, 1);
    const { command, args, options } = calls[0];
    assert.match(command, /powershell\.exe$/i);
    assert.ok(args.includes("-NoProfile") && args.includes("-NonInteractive") && args.includes("-EncodedCommand"));
    const argv = [command, ...args].join(" ");
    for (const piece of ["done", "Remove-Item", "whoami", "alice"]) assert.ok(!argv.includes(piece), piece);
    // the encoded script is the same for every message
    const again: Call[] = [];
    createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(again) })("bob", "other");
    assert.deepEqual(again[0].args, args);
    assert.equal(options.env?.[BODY_ENV], NASTY);
    assert.equal(options.env?.[TITLE_ENV], "AI Worker Manager - from alice");
    assert.equal(options.windowsHide, true);
  });

  test("spawn error, non-zero exit and a throwing spawn are logged, never thrown", () => {
    const logs: string[] = [];
    const calls: Call[] = [];
    const notify = createNotifier((l) => logs.push(l), { platform: "win32", spawn: fakeSpawn(calls) });
    notify("alice", "a");
    calls[0].child.emit("error", new Error("spawn ENOENT"));
    calls[0].child.emit("close", -4058, null);
    notify("alice", "b");
    calls[1].child.stderr!.emit("data", "Bad\r\n   thing ");
    calls[1].child.emit("close", 1, null);
    notify("alice", "c");
    calls[2].child.emit("close", 0, null);
    createNotifier((l) => logs.push(l), {
      platform: "win32",
      spawn: () => {
        throw new Error("EPERM");
      },
    })("alice", "d");
    assert.equal(logs.length, 3, logs.join("\n"));
    assert.match(logs[0], /notify failed - spawn ENOENT$/);
    assert.match(logs[1], /notify failed - powershell exited with code 1: Bad thing$/);
    assert.match(logs[2], /notify failed - EPERM$/);
  });

  test("toastText cuts long bodies and removes XML-invalid characters", () => {
    const long = toastText("bob", "x".repeat(500));
    assert.equal(Array.from(long.body).length, BODY_MAX_CHARS);
    assert.ok(long.body.endsWith("…"));
    assert.equal(toastText("bob", "short").body, "short");
    assert.equal(toastText("bob", "a\x00b\x1b[1mc\nd").body, "ab[1mc\nd");
    assert.equal(toastText("bob", "a\uDC00b\uD800😀c\uFFFEd\uFFFF").body, "ab😀cd");
    assert.equal(toastText("b\x00o\x07b", "x").title, "AI Worker Manager - from bob");
    const emoji = toastText("bob", "😀".repeat(300)).body;
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji), "no lone surrogate");
    // removal happens before the cut: 300 NULs + "ok" is a short body, not an ellipsis
    assert.equal(toastText("bob", "\x00".repeat(300) + "ok").body, "ok");
  });

  test("XML-invalid characters never reach the env; tab and newline do", () => {
    const calls: Call[] = [];
    createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls) })("alice", "a\x00b\x01c\uD800d\uFFFFe\tf\ng");
    assert.equal(calls[0].options.env?.[BODY_ENV], "abcde\tf\ng");
  });

  test("burst limit: two running, the rest become one summary toast", () => {
    const calls: Call[] = [];
    const notify = createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls) });
    notify("alice", "1");
    notify("bob", "2");
    assert.equal(calls.length, 2);
    notify("coder", "3");
    notify("reviewer", "4");
    notify("coder", "5");
    assert.equal(calls.length, 2, "nothing spawned while two are running");
    calls[0].child.emit("close", 0, null);
    assert.equal(calls.length, 3, "exactly one new spawn");
    assert.equal(calls[2].options.env?.[TITLE_ENV], "AI Worker Manager - 3 more messages");
    assert.equal(calls[2].options.env?.[BODY_ENV], "from coder, reviewer");
    // pending was cleared: the next free slot spawns nothing new
    calls[1].child.emit("close", 0, null);
    assert.equal(calls.length, 3);
    // a repeated close of the same child does not free a second slot
    calls[0].child.emit("close", 0, null);
    notify("x", "6");
    notify("y", "7");
    assert.equal(calls.length, 4, "slots: summary + x; y is pending");
  });

  test("burst limit: two pending messages are summarised with both senders", () => {
    const calls: Call[] = [];
    const notify = createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls) });
    notify("alice", "1");
    notify("bob", "2");
    notify("coder", "3");
    notify("reviewer", "4");
    assert.equal(calls.length, 2);
    calls[1].child.emit("error", new Error("boom"));
    calls[1].child.emit("close", 1, null);
    assert.equal(calls.length, 3);
    assert.match(String(calls[2].options.env?.[TITLE_ENV]), /2 more messages$/);
    assert.equal(calls[2].options.env?.[BODY_ENV], "from coder, reviewer");
  });

  test("burst limit: a single pending message is shown as a normal toast", () => {
    const calls: Call[] = [];
    const notify = createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls) });
    notify("alice", "1");
    notify("bob", "2");
    notify("coder", "the third");
    calls[0].child.emit("close", 0, null);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].options.env?.[TITLE_ENV], "AI Worker Manager - from coder");
    assert.equal(calls[2].options.env?.[BODY_ENV], "the third");
  });

  test("a child that never exits frees its slot after the timeout", async () => {
    const logs: string[] = [];
    const calls: Call[] = [];
    const kills = { count: 0 };
    const notify = createNotifier((l) => logs.push(l), { platform: "win32", spawn: fakeSpawn(calls, kills), timeoutMs: 20 });
    notify("alice", "1");
    notify("bob", "2");
    await sleep(80);
    assert.equal(kills.count, 2);
    assert.equal(logs.length, 2, logs.join("\n"));
    assert.match(logs[0], /notify failed - powershell timed out after 20 ms$/);
    notify("coder", "3");
    notify("reviewer", "4");
    assert.equal(calls.length, 4, "both slots were freed");
    // the late close after a timeout neither logs again nor frees another slot
    calls[0].child.emit("close", null, "SIGTERM");
    assert.equal(logs.length, 2);
    notify("x", "5");
    assert.equal(calls.length, 4);
  });

  test("a throwing spawn or kill frees the slot and never throws", async () => {
    const logs: string[] = [];
    let n = 0;
    const calls: Call[] = [];
    const inner = fakeSpawn(calls);
    const notify = createNotifier((l) => logs.push(l), {
      platform: "win32",
      timeoutMs: 20,
      spawn: (c, a, o) => {
        if (n++ < 3) throw new Error("EPERM");
        const child = inner(c, a, o);
        (child as unknown as { kill: () => never }).kill = () => {
          throw new Error("kill failed");
        };
        return child;
      },
    });
    notify("alice", "1");
    notify("alice", "2");
    notify("alice", "3");
    assert.equal(logs.length, 3);
    notify("alice", "4");
    notify("alice", "5");
    assert.equal(calls.length, 2);
    await sleep(80);
    notify("alice", "6");
    assert.equal(calls.length, 3, "slots freed although kill threw");
  });

  test("'error' followed by 'close' on one child frees only one slot", () => {
    const logs: string[] = [];
    const calls: Call[] = [];
    const notify = createNotifier((l) => logs.push(l), { platform: "win32", spawn: fakeSpawn(calls) });
    notify("alice", "1");
    notify("bob", "2");
    notify("coder", "3");
    notify("reviewer", "4");
    calls[0].child.emit("error", new Error("boom"));
    calls[0].child.emit("close", 1, null);
    assert.equal(calls.length, 3, "one summary spawn");
    assert.equal(logs.length, 1, logs.join("\n"));
    // the summary and bob hold both slots: new messages stay pending
    notify("x", "5");
    notify("y", "6");
    assert.equal(calls.length, 3);
  });

  test("the timer is cleared on a normal exit", async () => {
    const logs: string[] = [];
    const calls: Call[] = [];
    const kills = { count: 0 };
    const notify = createNotifier((l) => logs.push(l), { platform: "win32", spawn: fakeSpawn(calls, kills), timeoutMs: 20 });
    notify("alice", "1");
    calls[0].child.emit("close", 0, null);
    await sleep(60);
    assert.equal(kills.count, 0);
    assert.deepEqual(logs, []);
  });

  describe("full message file (click to open)", () => {
    const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "awm-notify-"));

    test("the full body goes to <dir>/<id>.txt and the toast opens it", () => {
      const dir = tmp();
      const calls: Call[] = [];
      const body = "Trần Quốc Bảo ".repeat(40) + "\nend";
      createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls), dir })("qa", body, "m123");
      const file = path.join(dir, "m123.txt");
      const text = fs.readFileSync(file, "utf8");
      assert.ok(text.startsWith("﻿From: qa\r\n"), text.slice(0, 40));
      assert.ok(text.includes("Id: m123\r\n\r\n"));
      assert.ok(text.endsWith(body.replace("\n", "\r\n") + "\r\n"), "full body, CRLF");
      const env = calls[0].options.env!;
      assert.equal(env[LAUNCH_ENV], pathToFileURL(file).href);
      assert.equal(env[ACTION_ENV], "Open full message");
      assert.ok(Array.from(String(env[BODY_ENV])).length <= BODY_MAX_CHARS, "toast body still cut");
    });

    test("without a dir or an id the toast is not clickable", () => {
      const dir = tmp();
      const calls: Call[] = [];
      createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls) })("qa", "hi", "m1");
      createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls), dir })("qa", "hi");
      for (const c of calls) {
        assert.equal(c.options.env?.[LAUNCH_ENV], "");
        assert.equal(c.options.env?.[ACTION_ENV], "");
      }
      assert.deepEqual(fs.readdirSync(dir), []);
    });

    test("ids cannot escape the dir", () => {
      const dir = tmp();
      writeFullText(dir, "../../x/y", "qa", "hi");
      assert.deepEqual(fs.readdirSync(dir), ["______x_y.txt"]);
    });

    test("a failed write is logged and the toast is still shown, not clickable", () => {
      const dir = tmp();
      const blocker = path.join(dir, "file");
      fs.writeFileSync(blocker, "");
      const logs: string[] = [];
      const calls: Call[] = [];
      createNotifier((l) => logs.push(l), { platform: "win32", spawn: fakeSpawn(calls), dir: blocker })("qa", "hi", "m1");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].options.env?.[LAUNCH_ENV], "");
      assert.equal(logs.length, 1);
      assert.match(logs[0], /notify failed - writing the full message failed: /);
    });

    test("pending: a single one keeps its file, a summary opens the folder", () => {
      const dir = tmp();
      const calls: Call[] = [];
      const notify = createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls), dir });
      notify("alice", "1", "m1");
      notify("bob", "2", "m2");
      notify("coder", "3", "m3");
      calls[0].child.emit("close", 0, null);
      assert.equal(calls[2].options.env?.[LAUNCH_ENV], pathToFileURL(path.join(dir, "m3.txt")).href);
      notify("x", "4", "m4");
      notify("y", "5", "m5");
      calls[1].child.emit("close", 0, null);
      assert.match(String(calls[3].options.env?.[TITLE_ENV]), /2 more messages$/);
      assert.equal(calls[3].options.env?.[LAUNCH_ENV], pathToFileURL(dir).href);
      assert.equal(calls[3].options.env?.[ACTION_ENV], "Open messages folder");
      assert.equal(fs.readdirSync(dir).length, 5, "every message has its file");
    });

    test(`only the newest ${KEEP_FILES} files are kept`, () => {
      const dir = tmp();
      for (let i = 0; i < KEEP_FILES + 5; i++) {
        const uri = writeFullText(dir, `m${String(i).padStart(4, "0")}`, "qa", "x");
        const t = new Date(Date.now() - (KEEP_FILES + 5 - i) * 1000);
        fs.utimesSync(new URL(uri), t, t);
      }
      const left = fs.readdirSync(dir).sort();
      assert.equal(left.length, KEEP_FILES);
      assert.equal(left[0], "m0005.txt");
    });
  });
});
