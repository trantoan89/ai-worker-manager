import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { draftBody, editorCommand, pickStep } from "../src/compose.ts";

describe("awm send draft", () => {
  test("the text is sent as written, without blank lines around it; white space only is empty", () => {
    assert.equal(draftBody("\n# Plan\n\n- [ ] step one\n\n"), "# Plan\n\n- [ ] step one");
    assert.equal(draftBody("<!-- a note of mine -->\nhi"), "<!-- a note of mine -->\nhi");
    assert.equal(draftBody(" \n\n"), "");
  });

  test("Notepad's BOM and CRLF line ends are dropped", () => {
    assert.equal(draftBody(`${String.fromCharCode(0xfeff)}line 1\r\nline 2\r\n`), "line 1\nline 2");
  });
});

describe("awm send editor", () => {
  test("VISUAL, then EDITOR (through a shell), else Notepad on Windows and vim elsewhere", () => {
    assert.deepEqual(editorCommand({ VISUAL: "code --wait", EDITOR: "nano" }, "linux"), { cmd: "code --wait", shell: true });
    assert.deepEqual(editorCommand({ EDITOR: "nano" }, "linux"), { cmd: "nano", shell: true });
    assert.deepEqual(editorCommand({ EDITOR: " " }, "win32"), { cmd: "notepad.exe", shell: false });
    assert.deepEqual(editorCommand({}, "linux"), { cmd: "vim", shell: false });
  });
});

describe("awm send recipient list", () => {
  test("arrows and j/k wrap, digits jump, Enter picks, Esc/q/Ctrl+C cancel", () => {
    assert.equal(pickStep(0, 3, { name: "up" }), 2);
    assert.equal(pickStep(2, 3, { name: "down" }), 0);
    assert.equal(pickStep(1, 3, { name: "k" }), 0);
    assert.equal(pickStep(1, 3, { name: "end" }), 2);
    assert.equal(pickStep(0, 3, { sequence: "3" }), 2);
    assert.equal(pickStep(0, 3, { sequence: "4" }), 0);
    assert.equal(pickStep(0, 3, { name: "return" }), "pick");
    assert.equal(pickStep(0, 3, { name: "escape" }), "cancel");
    assert.equal(pickStep(0, 3, { name: "c", ctrl: true }), "cancel");
    assert.equal(pickStep(1, 3, { name: "x", sequence: "x" }), 1);
  });
});
