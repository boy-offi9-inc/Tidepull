import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkUpdates, cachePath, isNewer, renderNotices } from "../src/updatecheck.ts";
import { definePlugin } from "../src/plugins.ts";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "tp-update-"));
const env = (dir: string) => ({ XDG_CACHE_HOME: dir } as unknown as NodeJS.ProcessEnv);

test("isNewer: numeric semver compare, pre-release ignored", () => {
  assert.ok(isNewer("0.15.0", "0.14.0"));
  assert.ok(isNewer("1.0.0", "0.99.9"));
  assert.ok(isNewer("0.14.1", "0.14.0"));
  assert.ok(!isNewer("0.14.0", "0.14.0"));
  assert.ok(!isNewer("0.13.0", "0.14.0"));
  assert.ok(!isNewer("0.14.0-beta.1", "0.14.0"), "pre-release must not outrank release");
});

test("renderNotices: npm-notice tone, core and plugin lines", () => {
  const lines = renderNotices([
    { pkg: "tidepull", from: "0.14.0", to: "0.15.0", install: "npm i -g @boy-offi9-inc/tidepull" },
    { pkg: "@boy-offi9-inc/tidepull-plugin-youtube", from: "0.3.3", to: "0.3.4", install: "npm i @boy-offi9-inc/tidepull-plugin-youtube" },
  ]);
  assert.match(lines[0], /update available: tidepull 0\.15\.0 \(you have 0\.14\.0\)/);
  assert.match(lines[1], /plugin|youtube/);
  assert.match(lines[1], /npm i @boy-offi9-inc\/tidepull-plugin-youtube/);
});

test("checkUpdates: fetches, caches, and reports core + plugin upgrades", async () => {
  const dir = tmp();
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  // @ts-expect-error test stub
  globalThis.fetch = async (url: string | URL) => {
    calls.push(String(url));
    const pkg = String(url).split("/").slice(-2)[0];
    const v = pkg.includes("tidepull-plugin-x") ? "9.9.9" : "99.0.0";
    return new Response(JSON.stringify({ version: v }), { status: 200 });
  };
  try {
    const plugins = [definePlugin({ name: "x", apiVersion: 1, version: "0.1.0", npmPackage: "@test/tidepull-plugin-x" })];
    const notices = await checkUpdates("0.14.0", plugins, env(dir));
    assert.equal(notices.length, 2);
    assert.deepEqual(
      notices.map((n) => n.pkg),
      ["tidepull", "@test/tidepull-plugin-x"],
    );
    assert.ok(existsIn(dir), "cache file written");
    // Second run within TTL: served from cache, zero network calls
    calls.length = 0;
    const again = await checkUpdates("0.14.0", plugins, env(dir));
    assert.equal(again.length, 2);
    assert.equal(calls.length, 0, "fresh cache must not hit the network");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
  function existsIn(d: string) { try { return !!JSON.parse(readFileSync(cachePath({ XDG_CACHE_HOME: d } as unknown as NodeJS.ProcessEnv), "utf8")).core; } catch { return false; } }
});

test("checkUpdates: fresh cache with no upgrades returns nothing", async () => {
  const dir = tmp();
  mkdirSync(path.dirname(cachePath(env(dir))), { recursive: true });
  writeFileSync(cachePath(env(dir)), JSON.stringify({ t: Date.now(), core: "0.14.0", plugins: {} }));
  const notices = await checkUpdates("0.14.0", [], env(dir));
  assert.deepEqual(notices, []);
  rmSync(dir, { recursive: true, force: true });
});

test("checkUpdates: env kill-switch short-circuits", async () => {
  const notices = await checkUpdates("0.1.0", [], { TIDEPULL_NO_UPDATE_CHECK: "1" } as unknown as NodeJS.ProcessEnv);
  assert.deepEqual(notices, []);
});

test("checkUpdates: network failure stays silent", async () => {
  const dir = tmp();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
  try {
    const notices = await checkUpdates("0.14.0", [], env(dir));
    assert.deepEqual(notices, []);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
