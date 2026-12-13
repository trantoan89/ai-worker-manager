import assert from "node:assert/strict";
import { spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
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
  OPEN_EXE,
  OPEN_HANDLER_SOURCE,
  OPEN_SOURCE,
  READ_DIR,
  TITLE_ENV,
  applyToastReads,
  createNotifier,
  openScheme,
  registerOpenHandler,
  toastText,
  writeFullText,
  type SpawnFn,
} from "../src/notify.ts";
import type { MessageRow } from "../src/store.ts";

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
    /** Stands in for the registry: tests never register a real URI scheme. */
    const fakeRegister = (dirs: string[] = []) => (dir: string) => {
      dirs.push(dir);
      return "awm-test";
    };

    test("the full body goes to <dir>/<id>.txt and the toast opens it through the handler", () => {
      const dir = tmp();
      const calls: Call[] = [];
      const registered: string[] = [];
      const body = "Trần Quốc Bảo ".repeat(40) + "\nend";
      const notify = createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls), dir, register: fakeRegister(registered) });
      notify("qa", body, "m123");
      const file = path.join(dir, "m123.txt");
      const text = fs.readFileSync(file, "utf8");
      assert.ok(text.startsWith("﻿From: qa\r\n"), text.slice(0, 40));
      assert.ok(text.includes("Id: m123\r\n\r\n"));
      assert.ok(text.endsWith(body.replace("\n", "\r\n") + "\r\n"), "full body, CRLF");
      const env = calls[0].options.env!;
      assert.equal(env[LAUNCH_ENV], "awm-test:m123");
      assert.equal(env[ACTION_ENV], "Open full message");
      assert.ok(Array.from(String(env[BODY_ENV])).length <= BODY_MAX_CHARS, "toast body still cut");
      notify("qa", "again", "m124");
      assert.equal(calls[1].options.env?.[LAUNCH_ENV], "awm-test:m124");
      assert.deepEqual(registered, [dir], "registered once");
    });

    test("if registering fails, it is logged once and the toast opens the file directly", () => {
      const dir = tmp();
      const calls: Call[] = [];
      const logs: string[] = [];
      let tries = 0;
      const register = () => {
        tries++;
        throw new Error("reg.exe: access denied");
      };
      const notify = createNotifier((l) => logs.push(l), { platform: "win32", spawn: fakeSpawn(calls), dir, register });
      notify("qa", "hi", "m1");
      notify("qa", "hi", "m2");
      assert.equal(calls[0].options.env?.[LAUNCH_ENV], pathToFileURL(path.join(dir, "m1.txt")).href);
      assert.equal(calls[1].options.env?.[LAUNCH_ENV], pathToFileURL(path.join(dir, "m2.txt")).href);
      assert.equal(tries, 1);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /registering the click handler failed.*access denied/);
    });

    test("without a dir or an id the toast is not clickable", () => {
      const dir = tmp();
      const calls: Call[] = [];
      createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls) })("qa", "hi", "m1");
      createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls), dir, register: fakeRegister() })("qa", "hi");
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
      const registered: string[] = [];
      createNotifier((l) => logs.push(l), { platform: "win32", spawn: fakeSpawn(calls), dir: blocker, register: fakeRegister(registered) })("qa", "hi", "m1");
      assert.deepEqual(registered, [], "nothing to click, nothing registered");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].options.env?.[LAUNCH_ENV], "");
      assert.equal(logs.length, 1);
      assert.match(logs[0], /notify failed - writing the full message failed: /);
    });

    test("pending: a single one keeps its file, a summary opens the folder", () => {
      const dir = tmp();
      const calls: Call[] = [];
      const notify = createNotifier(() => {}, { platform: "win32", spawn: fakeSpawn(calls), dir, register: fakeRegister() });
      notify("alice", "1", "m1");
      notify("bob", "2", "m2");
      notify("coder", "3", "m3");
      calls[0].child.emit("close", 0, null);
      assert.equal(calls[2].options.env?.[LAUNCH_ENV], "awm-test:m3");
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

  describe("click handler and read marks", () => {
    const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "awm-notify-"));

    test("one scheme per dir, stable, a valid URI scheme", () => {
      const a = openScheme("C:\\data\\awm\\notify");
      assert.match(a, /^awm-[0-9a-f]{8}$/);
      assert.equal(openScheme("c:\\DATA\\awm\\notify"), a, "Windows paths ignore case");
      assert.notEqual(openScheme("C:\\data\\smoke\\notify"), a);
    });

    test("registerOpenHandler builds the handler once and registers it for the current user", () => {
      const dir = tmp();
      fs.writeFileSync(path.join(dir, "open.js"), "old");
      const runs: string[][] = [];
      const builds: string[][] = [];
      const deps = {
        reg: (a: string[]) => void runs.push(a),
        build: (source: string, exe: string) => {
          builds.push([source, exe]);
          fs.writeFileSync(exe, "MZ");
        },
      };
      const scheme = registerOpenHandler(dir, deps);
      assert.equal(scheme, openScheme(dir));
      const source = path.join(dir, OPEN_SOURCE);
      const exe = path.join(dir, OPEN_EXE);
      assert.deepEqual(builds, [[source, exe]]);
      assert.equal(fs.readFileSync(source, "utf8"), OPEN_HANDLER_SOURCE);
      assert.ok(!fs.existsSync(path.join(dir, "open.js")), "the earlier wscript handler is removed");
      const key = `HKCU\\Software\\Classes\\${scheme}`;
      assert.deepEqual(runs, [
        ["add", key, "/ve", "/d", "URL:AI Worker Manager message", "/f"],
        ["add", key, "/v", "URL Protocol", "/d", "", "/f"],
        ["add", `${key}\\shell\\open\\command`, "/ve", "/d", `"${exe}" "%1"`, "/f"],
      ]);

      registerOpenHandler(dir, deps);
      assert.equal(builds.length, 1, "up to date: not rebuilt");
      assert.equal(runs.length, 6, "registered again");
      fs.writeFileSync(source, "// older version");
      registerOpenHandler(dir, deps);
      assert.equal(builds.length, 2, "source changed: rebuilt");
      fs.rmSync(exe);
      registerOpenHandler(dir, deps);
      assert.equal(builds.length, 3, "program missing: rebuilt");
    });

    test("a build that fails or makes no program throws, and registers nothing", () => {
      const dir = tmp();
      const runs: string[][] = [];
      const reg = (a: string[]) => void runs.push(a);
      assert.throws(() => registerOpenHandler(dir, { reg, build: () => { throw new Error("csc: error CS1002"); } }), /CS1002/);
      assert.throws(() => registerOpenHandler(dir, { reg, build: () => {} }), /produced no file/);
      assert.deepEqual(runs, []);
    });

    test("the handler accepts only a bare file stem and marks only a message it opened", () => {
      assert.ok(OPEN_HANDLER_SOURCE.includes('"^[A-Za-z0-9_-]{1,100}$"'));
      const at = (s: string) => OPEN_HANDLER_SOURCE.indexOf(s);
      assert.ok(at("File.Exists(file)") < at("Process.Start("));
      assert.ok(at("Process.Start(") < at("File.WriteAllText("));
      assert.ok(OPEN_HANDLER_SOURCE.includes(`"${READ_DIR}"`));
    });

    test("the real handler compiles and refuses bad or unknown stems (Windows)", { skip: process.platform !== "win32" }, () => {
      const dir = tmp();
      registerOpenHandler(dir, { reg: () => {} });
      const exe = path.join(dir, OPEN_EXE);
      // Never a stem with a file: that would open an editor.
      for (const [arg, code] of [["awm-x:../evil", 2], ["awm-x:a b", 2], ["", 2], ["awm-x:missing", 3], ["awm-x:/missing/", 3]] as const) {
        const r = spawnSync(exe, [arg], { windowsHide: true, timeout: 30_000 });
        assert.equal(r.status, code, `${JSON.stringify(arg)} -> exit ${r.status}`);
      }
      assert.ok(!fs.existsSync(path.join(dir, READ_DIR)), "no marks");
    });

    test("applyToastReads sets marked inbox messages done and removes every mark", () => {
      const dir = tmp();
      const reads = path.join(dir, READ_DIR);
      fs.mkdirSync(reads);
      for (const f of ["m1", "m3", "gone"]) fs.writeFileSync(path.join(reads, f), "");
      const queued = ["m1", "m2", "m3"].map((id) => ({ id }) as MessageRow);
      const set: { ids: string[]; status: string }[] = [];
      const store = {
        queued: (to: string) => (to === "human" ? queued : []),
        setStatus: (ids: string[], status: string) => void set.push({ ids, status }),
      };
      assert.deepEqual(applyToastReads(store, dir), ["m1", "m3"]);
      assert.deepEqual(set, [{ ids: ["m1", "m3"], status: "done" }]);
      assert.deepEqual(fs.readdirSync(reads), []);
      assert.deepEqual(applyToastReads(store, dir), [], "nothing left");
      assert.deepEqual(applyToastReads(store, path.join(dir, "none")), [], "no dir: nothing to do");
    });
  });
});
