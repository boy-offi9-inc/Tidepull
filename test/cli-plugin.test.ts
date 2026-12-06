import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { pluginEntryFile, pluginRemove } from "../src/cli-plugin.ts";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "tp-plugin-"));

test("pluginEntryFile: main wins", () => {
  const d = tmp();
  writeFileSync(path.join(d, "package.json"), JSON.stringify({ main: "./dist-youtube.ts" }));
  writeFileSync(path.join(d, "dist-youtube.ts"), "export default {};");
  assert.equal(path.basename(pluginEntryFile(d)), "dist-youtube.ts");
  rmSync(d, { recursive: true, force: true });
});

test("pluginEntryFile: exports string and exports['.'].default", () => {
  const a = tmp();
  writeFileSync(path.join(a, "package.json"), JSON.stringify({ exports: "./index.mjs" }));
  writeFileSync(path.join(a, "index.mjs"), "export default {};");
  assert.equal(path.basename(pluginEntryFile(a)), "index.mjs");

  const b = tmp();
  writeFileSync(path.join(b, "package.json"), JSON.stringify({ exports: { ".": { default: "./plugin.cjs" } } }));
  writeFileSync(path.join(b, "plugin.cjs"), "module.exports = {};");
  assert.equal(path.basename(pluginEntryFile(b)), "plugin.cjs");
  rmSync(a, { recursive: true, force: true });
  rmSync(b, { recursive: true, force: true });
});

test("pluginEntryFile: falls back to a sibling .ts when only a .js main is declared (bundlers publish main: ./x.js with x.ts shipped)", () => {
  const d = tmp();
  writeFileSync(path.join(d, "package.json"), JSON.stringify({ main: "./index.js" }));
  writeFileSync(path.join(d, "index.ts"), "export default {};");
  assert.equal(path.basename(pluginEntryFile(d)), "index.ts");
  rmSync(d, { recursive: true, force: true });
});

test("pluginEntryFile: missing entry throws a clear error", () => {
  const d = tmp();
  writeFileSync(path.join(d, "package.json"), JSON.stringify({ main: "./nope.js" }));
  assert.throws(() => pluginEntryFile(d), /no plugin entry file/);
  rmSync(d, { recursive: true, force: true });
});

test("pluginRemove: deletes inside the plugin dir, refuses escapes", () => {
  const dir = tmp();
  const f = path.join(dir, "youtube.ts");
  writeFileSync(f, "export default {};");
  const sink = { tag: () => {} };
  pluginRemove("youtube.ts", dir, sink);
  assert.ok(!existsSync(f));
  assert.throws(() => pluginRemove("../escape.ts", dir, sink), /outside the plugin dir/);
  assert.throws(() => pluginRemove("ghost.ts", dir, sink), /No such plugin file/);
  rmSync(dir, { recursive: true, force: true });
});

test("pluginRemove: absolute path inside the dir works; traversal via subdir is blocked", () => {
  const dir = tmp();
  mkdirSync(path.join(dir, "sub"), { recursive: true });
  const f = path.join(dir, "sub", "a.ts");
  writeFileSync(f, "x");
  pluginRemove(path.join(dir, "sub", "a.ts"), dir, { tag: () => {} });
  assert.ok(!existsSync(f));
  assert.throws(() => pluginRemove("sub/../../outside.ts", dir, { tag: () => {} }), /outside the plugin dir/);
  rmSync(dir, { recursive: true, force: true });
});

test("pluginUpdate: errors when no installed plugin matches the given name", async () => {
  const { pluginUpdate } = await import("../src/cli-plugin.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "tp-update-"));
  try {
    await assert.rejects(
      () => pluginUpdate(["nope"], dir, { tag: () => {} }),
      /No installed plugin matches/,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pluginUpdate: reports when the plugin dir is missing", async () => {
  const { pluginUpdate } = await import("../src/cli-plugin.ts");
  const dir = path.join(tmpdir(), "tp-update-nonexistent-" + Date.now());
  await assert.rejects(() => pluginUpdate([], dir, { tag: () => {} }), /nothing to update/);
});
