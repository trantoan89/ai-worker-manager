import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, test } from "node:test";
import { runScript, shutdownCommand, shutdownComputer, sudoersRule } from "../src/power.ts";

/** A command line that runs `code` in this Node binary (through cmd.exe or /bin/sh). */
const node = (code: string) => `"${process.execPath}" -e "${code}"`;

test("shutdownCommand: Windows counts down 60 s and can be cancelled; elsewhere one minute", () => {
  const win = shutdownCommand("win32");
  assert.equal(win.attempts.length, 1);
  assert.ok(/System32.shutdown\.exe$/i.test(win.attempts[0].file), win.attempts[0].file);
  assert.deepEqual(win.attempts[0].args.slice(0, 3), ["/s", "/t", "60"]);
  assert.equal(win.cancel, "shutdown /a");
  assert.deepEqual(shutdownCommand("linux", 0), { attempts: [{ file: "shutdown", args: ["-h", "+1"] }], cancel: "shutdown -c" });
  // Not root: the exact command a sudoers rule allows (sudoersRule), then plain shutdown (logind/polkit).
  assert.deepEqual(shutdownCommand("linux", 1000), {
    attempts: [
      { file: "sudo", args: ["-n", "/usr/sbin/shutdown", "-h", "+1"] },
      { file: "shutdown", args: ["-h", "+1"] },
    ],
    cancel: "sudo shutdown -c",
  });
  assert.equal(sudoersRule("ntt"), "ntt ALL=(root) NOPASSWD: /usr/sbin/shutdown -h +1, /usr/sbin/shutdown -c");
});

describe("shutdownComputer", () => {
  const linux = shutdownCommand("linux", 1000);

  test("stops at the first command that succeeds", async () => {
    const ran: string[] = [];
    await shutdownComputer(linux, async (file) => void ran.push(file));
    assert.deepEqual(ran, ["sudo"]);
  });

  test("falls back to plain shutdown when sudo refuses", async () => {
    const ran: string[] = [];
    await shutdownComputer(linux, async (file) => {
      ran.push(file);
      if (file === "sudo") throw new Error("Command failed: sudo -n /usr/sbin/shutdown -h +1\nsudo: a password is required");
    });
    assert.deepEqual(ran, ["sudo", "shutdown"]);
  });

  test("when every attempt fails: each error on one line, and the sudoers rule to add", async () => {
    await assert.rejects(
      shutdownComputer(linux, async (file) => {
        throw new Error(file === "sudo" ? "Command failed: sudo\nsudo: a password is required" : "Command failed: shutdown\nAccess denied");
      }),
      (e: Error) => {
        assert.match(e.message, /^Command failed: sudo \| sudo: a password is required; Command failed: shutdown \| Access denied\. To allow it/);
        assert.match(e.message, /NOPASSWD: \/usr\/sbin\/shutdown -h \+1, \/usr\/sbin\/shutdown -c$/);
        return true;
      },
    );
  });
});

describe("runScript", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "awm-power-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("runs in the given directory with the given env; exit 0 is ok, with the output's tail", async () => {
    const r = await runScript(node("console.log(process.cwd() + ' ' + process.env.AWM_TEST)"), {
      cwd: dir,
      timeoutMs: 10_000,
      env: { ...process.env, AWM_TEST: "hello" },
    });
    assert.equal(r.ok, true, r.detail);
    assert.ok(r.detail.startsWith("exit 0: "), r.detail);
    assert.ok(r.detail.includes(`${fs.realpathSync(dir)} hello`) || r.detail.includes(`${dir} hello`), r.detail);
  });

  test("a non-zero exit is a failure and reports the code and stderr", async () => {
    const r = await runScript(node("console.error('backup failed'); process.exit(3)"), { cwd: dir, timeoutMs: 10_000 });
    assert.equal(r.ok, false);
    assert.equal(r.detail, "exit 3: backup failed");
  });

  test("after the timeout the script and what it started are killed", async () => {
    const marker = path.join(dir, "late.txt").replaceAll("\\", "/");
    const t0 = Date.now();
    const r = await runScript(node(`setTimeout(() => require('fs').writeFileSync('${marker}', 'x'), 1500)`), {
      cwd: dir,
      timeoutMs: 300,
    });
    assert.equal(r.ok, false);
    assert.match(r.detail, /^timed out after 0\.3 s, killed/);
    assert.ok(Date.now() - t0 < 3_000, "settles soon after the timeout");
    await sleep(1_800);
    assert.equal(fs.existsSync(marker), false, "the node process under the shell was killed too");
  });

  test("a command that does not exist fails without throwing", async () => {
    const r = await runScript("awm-no-such-command-xyz", { cwd: dir, timeoutMs: 10_000 });
    assert.equal(r.ok, false);
    assert.match(r.detail, /^exit \d+/);
  });
});
