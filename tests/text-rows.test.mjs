import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createTextRows, wrapStyledText } from "../src/text-rows.ts";

const plain = (row) => row.replace(/\x1b\[[0-9;:]*m/g, "");

test("wrapStyledText wraps at words and splits a word longer than the row", () => {
  assert.deepEqual(wrapStyledText("alpha beta gamma", 11), ["alpha beta", "gamma"]);
  assert.deepEqual(wrapStyledText("ab abcdefgh", 4), ["ab", "abcd", "efgh"]);
  assert.deepEqual(wrapStyledText("one\n\ntwo", 10), ["one", "", "two"]);
  assert.deepEqual(wrapStyledText("  ", 10), []);
});

test("wrapStyledText rows never exceed the width as Pi measures it", () => {
  const samples = [
    "✓ Shiori browser-scraping [trigger], reddit-research [description]",
    "/Users/名前/スキル/とても長いパス/SKILL.md を読み込みました",
    "👩‍👩‍👧‍👦 family ✓️ 🇯🇵 flag e\u0301 กำ नमस्ते ｶﾞ ﷽",
    "a\u065f".repeat(20),
    "\tindented\ttabs and trailing   spaces   ",
  ];
  for (const sample of samples) {
    for (let width = 1; width <= 60; width += 1) {
      for (const row of wrapStyledText(`\x1b[32m${sample}\x1b[39m`, width)) {
        assert.ok(visibleWidth(row) <= width, `${JSON.stringify(row)} is wider than ${width}`);
      }
    }
  }
});

test("wrapStyledText never counts a mark or format character narrower than Pi does", () => {
  for (let code = 0xa0; code <= 0x1ffff; code += 1) {
    const char = String.fromCodePoint(code);
    if (!/[\p{M}\p{Cf}]/u.test(char)) continue;
    const text = `a${char}`.repeat(4);
    for (const row of wrapStyledText(text, 4)) {
      assert.ok(visibleWidth(row) <= 4, `U+${code.toString(16)}`);
    }
  }
});

test("wrapStyledText replaces a character wider than the row", () => {
  assert.deepEqual(wrapStyledText("界a", 1), ["…", "a"]);
  assert.deepEqual(wrapStyledText("界a", 2), ["界", "a"]);
});

test("wrapStyledText keeps all text and carries styles onto wrapped rows", () => {
  const rows = wrapStyledText("\x1b[32mgreen words here\x1b[39m plain", 8);
  assert.equal(rows.map(plain).join(" "), "green words here plain");
  assert.ok(rows[1].startsWith("\x1b[32m"), "a wrapped row restores its color");
  assert.doesNotMatch(rows.join(""), /\x1b\[0?m/, "a full reset would drop the host's background");
});

test("wrapStyledText drops control characters other than styles", () => {
  assert.deepEqual(wrapStyledText("a\x07b\x1b[2Jc", 20).map(plain), ["ab[2Jc"]);
});

test("createTextRows satisfies the rows contract of both hosts", () => {
  const rows = createTextRows("hello");
  assert.deepEqual(rows.render(20), ["hello"]);
  assert.doesNotThrow(() => rows.invalidate());
});

test("the shipped sources import no pi-tui package", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.peerDependencies["@earendil-works/pi-tui"], undefined);
  const { readdir } = await import("node:fs/promises");
  const src = new URL("../src/", import.meta.url);
  for (const file of await readdir(src)) {
    assert.doesNotMatch(await readFile(new URL(file, src), "utf8"), /from\s+["'][^"']*pi-tui/, file);
  }
});
