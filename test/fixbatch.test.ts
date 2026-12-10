/**
 * Regression tests for the 2026-12-09 bug-hunt fix batch (Batch A).
 * Each test targets behavior that was BROKEN before the fix — on the old code
 * these fail (that's how they were validated: stash src/, run, watch them fail).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Http } from "../src/core/http.ts";
import { resolveUrl } from "../src/core/pipeline.ts";
import { TidepullError } from "../src/core/errors.ts";
import { pluginUpdate } from "../src/cli-plugin.ts";
import type { Ctx, Extractor, Info } from "../src/core/types.ts";

const info = (url: string): Info => ({ id: "x", title: "x", extractor: "t", webpage_url: url, formats: [{ format_id: "f", url, ext: "mp4", protocol: "https", vcodec: "unknown", acodec: "unknown" }] });

function ctxWith(extractors: Extractor[]): Ctx {
  return {
    http: {} as Ctx["http"],
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as unknown as Ctx["log"],
    emit: () => {},
    extractors,
  } as unknown as Ctx;
}

// A3 — retry exhaustion must surface a coded TidepullError, not the raw 503 Response.
test("http: retry exhaustion throws a coded error instead of returning the failed Response", async () => {
  const { createServer } = await import("node:http");
  const srv = createServer((_req, res) => { res.writeHead(503, { "content-type": "text/plain" }); res.end("down"); });
  await new Promise<void>((r) => srv.listen(0, r));
  const port = (srv.address() as { port: number }).port;
  try {
    // Old behavior: request() RESOLVES with Response(503) after the retries run out.
    await assert.rejects(
      () => new Http({ retries: 1 }).request(`http://127.0.0.1:${port}/always-503`),
      (e: unknown) => e instanceof TidepullError,
      "exhaustion must throw a coded error, not resolve with the raw Response",
    );
  } finally { srv.close(); }
});

// A2 — an empty playlist from a site plugin must not block the generic extractor.
test("resolveUrl: empty playlist falls through to the next candidate", async () => {
  const url = "https://example.com/v.mp4";
  const buggy: Extractor = {
    name: "buggy-site",
    suitable: (u: URL) => u.href === url,
    extract: async () => ({ kind: "playlist", extractor: "buggy-site", title: "p", webpage_url: url, entries: [] }),
  } as unknown as Extractor;
  const generic: Extractor = { name: "generic", suitable: () => true, extract: async (u: URL) => info(u.href) };
  // Old behavior: threw "returned an empty playlist" before generic got a shot.
  const out = (await resolveUrl(url, ctxWith([buggy, generic]))) as Info;
  assert.equal(out.formats[0].url, url, "generic extractor should have served the URL");
});

// A1/A5 — plugin update: per-target failure isolation, and --check must never install.
function fakeNpm(binDir: string, markerDir: string): string {
  mkdirSync(binDir, { recursive: true });
  const p = path.join(binDir, "npm");
  writeFileSync(p, `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
process.on("uncaughtException", (e) => { fs.writeFileSync(path.join(process.env.FAKE_NPM_LOG || "/tmp", "fake-npm-err.txt"), String(e && e.stack || e)); process.exit(1); });
const args = process.argv.slice(2);
if (args[0] === "view") { console.log("9.9.9"); process.exit(0); }
const prefix = args[args.indexOf("--prefix") + 1];
const spec = args[args.length - 1];
if (spec.includes("pkg-fail")) { console.error("npm error simulated install failure"); process.exit(1); }
// record that a real install ran
fs.writeFileSync(path.join(${JSON.stringify(markerDir)}, "install-" + spec.replace(/[^\\w.-]/g, "_")), "x");
const dir = path.join(prefix, "node_modules", spec);
fs.mkdirSync(dir, { recursive: true });
const entryExt = process.env.FAKE_ENTRY === "ts" ? ".ts" : ".js";
fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: spec, version: "9.9.9", main: "index" + entryExt, type: "module" }));
fs.writeFileSync(path.join(dir, "index" + entryExt), "export default { name: " + JSON.stringify(spec.replace(/^@[^/]+\\//, "")) + ", version: '9.9.9', apiVersion: 1 };");
process.exit(0);
`);
  chmodSync(p, 0o755);
  return p;
}

function fakePlugin(dir: string, file: string, name: string, npmPackage: string): void {
  writeFileSync(path.join(dir, file), `export default { name: ${JSON.stringify(name)}, version: "0.0.1", apiVersion: 1, npmPackage: ${JSON.stringify(npmPackage)} };\n`);
}

test("plugin update: a failing install does not abort the rest", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "tp-fixbatch-"));
  const pluginDir = path.join(root, "plugins");
  const binDir = path.join(root, "bin");
  mkdirSync(pluginDir, { recursive: true });
  fakePlugin(pluginDir, "aaa-fail.mjs", "pkg-fail", "@t/pkg-fail"); // sorts first
  fakePlugin(pluginDir, "zzz-ok.mjs", "pkg-ok", "@t/pkg-ok");
  fakeNpm(binDir, root);
  const lines: string[] = [];
  const log = { tag: (t: string, s: string) => lines.push(`${t}: ${s}`) };
  const env = { PATH: `${binDir}:${process.env.PATH}` };
  // Old behavior: threw on the FIRST (pkg-fail) install; pkg-ok never attempted.
  await assert.rejects(
    () => pluginUpdate([], pluginDir, log, env),
    /pkg-fail/,
    "update should report the failing plugin at the end",
  );
  assert.ok(lines.some((l) => l.includes("pkg-fail") && l.includes("FAILED")), `fail recorded: ${lines}`);
  assert.ok(lines.some((l) => l.includes("pkg-ok") && l.includes("updated")), `ok still updated: ${lines}`);
  assert.ok(existsSync(path.join(pluginDir, "pkg-ok.js")), "successful install wrote its shim");
});

test("plugin update --check reports staleness without installing anything", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "tp-fixbatch-"));
  const pluginDir = path.join(root, "plugins");
  const binDir = path.join(root, "bin");
  mkdirSync(pluginDir, { recursive: true });
  fakePlugin(pluginDir, "a.mjs", "pkg-ok", "@t/pkg-ok");
  fakeNpm(binDir, root);
  const lines: string[] = [];
  const log = { tag: (t: string, s: string) => lines.push(`${t}: ${s}`) };
  const env = { PATH: `${binDir}:${process.env.PATH}` };
  await pluginUpdate([], pluginDir, log, env, { check: true });
  // Old behavior: --check was not a real flag → silently performed full reinstalls.
  assert.ok(!existsSync(path.join(root, "install-@t_pkg-ok")), "--check must not run npm install");
  assert.ok(!existsSync(path.join(pluginDir, "pkg_ok.js")), "--check must not write plugin shims");
  assert.ok(lines.some((l) => l.includes("stale") || l.includes("up to date")), `check reported: ${lines}`);
});

// A4 — installing a new version whose entry extension changed must clear the stale shim.
test("plugin install: stale shim with the old extension is removed on re-install", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "tp-fixbatch-"));
  const pluginDir = path.join(root, "plugins");
  const binDir = path.join(root, "bin");
  mkdirSync(pluginDir, { recursive: true });
  fakeNpm(binDir, root);
  writeFileSync(path.join(pluginDir, "pkg-ok.js"), "export default { name: 'pkg-ok', version: '0.0.1', apiVersion: 1 }; // stale .js shim\n");
  const lines: string[] = [];
  const log = { tag: (t: string, s: string) => lines.push(`${t}: ${s}`) };
  const { pluginInstall } = await import("../src/cli-plugin.ts");
  const env = { PATH: `${binDir}:${process.env.PATH}` };
  await pluginInstall("@t/pkg-ok", pluginDir, log, { ...env, FAKE_ENTRY: "ts" });
  assert.ok(!existsSync(path.join(pluginDir, "pkg-ok.js")), "stale .js shim removed");
  assert.ok(existsSync(path.join(pluginDir, "pkg-ok.ts")), "new .ts shim written");
});
