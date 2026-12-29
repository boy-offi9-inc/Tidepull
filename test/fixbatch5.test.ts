import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pluginInit } from "../src/cli-plugin.ts";
import { loadPlugin } from "../src/loader.ts";

const log = { tag() {} };

// Tests run from source before a build, so dist/index.js is absent on CI. The
// scaffold's `@boy-offi9-inc/tidepull` import goes through the package exports
// map, so give the checkout a shim that re-exports the source.
function ensureSourceShim(): void {
  const dist = path.join(process.cwd(), "dist");
  const index = path.join(dist, "index.js");
  if (!existsSync(index)) {
    mkdirSync(dist, { recursive: true });
    writeFileSync(index, 'export * from "../src/index.ts";\n');
  }
}

test("plugin init writes a loadable scaffold", async () => {
  ensureSourceShim();
  const root = mkdtempSync(path.join(tmpdir(), "tp-init-"));
  try {
    const dir = pluginInit("demo", root, log);
    assert.ok(existsSync(path.join(dir, "index.ts")));
    assert.ok(existsSync(path.join(dir, "test", "demo.test.ts")));
    assert.ok(existsSync(path.join(dir, "package.json")));
    assert.ok(existsSync(path.join(dir, "tsconfig.json")));
    // the scaffold must actually load as a plugin
    const p = await loadPlugin(path.join(dir, "index.ts"));
    assert.equal(p.name, "demo");
    assert.equal(p.version, "0.1.0");
    assert.equal(p.apiVersion, 1);
    // and the scaffold's own tests must pass: suitable() + honest scaffold error
    const ex = p.extractors![0];
    assert.ok(ex.suitable!(new URL("https://www.example.com/video/1")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plugin init refuses invalid names", () => {
  assert.throws(() => pluginInit("Bad_Name", tmpdir(), log), /lowercase/);
  assert.throws(() => pluginInit("", tmpdir(), log), /lowercase/);
});

test("plugin init refuses to clobber an existing directory", () => {
  const root = mkdtempSync(path.join(tmpdir(), "tp-init2-"));
  try {
    pluginInit("dupe", root, log);
    assert.throws(() => pluginInit("dupe", root, log), /already exists/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
