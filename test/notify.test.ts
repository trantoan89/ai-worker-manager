import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { BODY_ENV, BODY_MAX_CHARS, TITLE_ENV, createNotifier, toastText, type SpawnFn } from "../src/notify.ts";

interface Call {
  command: string;
  args: string[];
  options: SpawnOptions;
  child: ChildProcess;
}

/** A spawn stand-in that records the call and returns a fake child. */
function fakeSpawn(calls: Call[]): SpawnFn {
  return (command, args, options) => {
    const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() }) as unknown as ChildProcess;
    calls.push({ command, args, options, child });
    return child;
  };
}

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

  test("toastText cuts long bodies and removes control characters", () => {
    const long = toastText("bob", "x".repeat(500));
    assert.equal(Array.from(long.body).length, BODY_MAX_CHARS);
    assert.ok(long.body.endsWith("…"));
    assert.equal(toastText("bob", "short").body, "short");
    assert.equal(toastText("bob", "a\x00b\x1b[1mc\nd").body, "a b [1mc\nd");
    const emoji = toastText("bob", "😀".repeat(300)).body;
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji), "no lone surrogate");
  });
});
