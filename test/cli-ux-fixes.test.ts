// Regression tests for the CLI/UX fix batch: help-path theme crash, spinner
// sanitization / no-color / never-started behavior, and `plugin update --check`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { main } from "../src/main.ts";
import { Spinner } from "../src/ui/spinner.ts";
import { pluginUpdate } from "../src/cli-plugin.ts";

function fakeStream(isTTY: boolean) {
  const writes: string[] = [];
  return {
    writes,
    stream: { isTTY, columns: 80, write: (s: string) => (writes.push(s), true) } as unknown as NodeJS.WriteStream,
  };
}

const captureStderr = async (fn: () => Promise<unknown>) => {
  const chunks: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((c: unknown) => (chunks.push(String(c)), true)) as typeof process.stderr.write;
  try {
    const ret = await fn();
    return { ret, stderr: chunks.join("") };
  } finally {
    process.stderr.write = orig;
  }
};

test("help with an unknown theme exits 2 with a sanitized error, not a stack", async () => {
  const { ret, stderr } = await captureStderr(() => main(["--help", "--theme", "bogus"]));
  assert.equal(ret, 2);
  assert.match(stderr, /^ERROR: Unknown theme/);
  assert.ok(!stderr.includes("at "), "no stack trace on stderr");
});

test("help with TIDEPULL_THEME=bogus via config env also exits 2", async () => {
  const orig = process.env.TIDEPULL_THEME;
  process.env.TIDEPULL_THEME = "bogus";
  try {
    const { ret, stderr } = await captureStderr(() => main(["--help"]));
    assert.equal(ret, 2);
    assert.match(stderr, /^ERROR: /);
  } finally {
    if (orig === undefined) delete process.env.TIDEPULL_THEME;
    else process.env.TIDEPULL_THEME = orig;
  }
});

test("spinner stop sanitizes escape/control sequences in the final line", () => {
  const { stream, writes } = fakeStream(true);
  // NO_COLOR so the assertion covers the sanitized content itself, not the
  // spinner's own (intentional) dim wrapper.
  new Spinner({ stream, env: { NO_COLOR: "1" } }).start().stop("\x1b]0;pwned\x07EVIL\r\nxyz");
  const finalWrite = writes.at(-1)!;
  for (const bad of ["\x1b[", "\x1b]", "\x07", "\r"]) assert.ok(!finalWrite.includes(bad), `leaked ${JSON.stringify(bad)}`);
  assert.ok(finalWrite.includes("EVIL"), "readable text survives");
  assert.ok(finalWrite.includes("xyz"));
});

test("spinner stop honors FORCE_COLOR=0 and TERM=dumb for the dim escape", () => {
  for (const env of [{ FORCE_COLOR: "0" }, { TERM: "dumb" }]) {
    const { stream, writes } = fakeStream(true);
    new Spinner({ stream, env: { ...env } }).start().stop("done");
    assert.ok(!writes.join("").includes("\x1b[2m"), `dim escape leaked for ${JSON.stringify(env)}`);
    assert.ok(writes.at(-1)!.includes("done"));
  }
});

test("spinner stop writes the final line plainly when the spinner never started", () => {
  const { stream, writes } = fakeStream(false);
  new Spinner({ stream, env: {} }).stop("never started");
  assert.ok(writes.join("").includes("never started"));
  assert.ok(!writes.join("").includes("\x1b[2m"), "no dim escape on a non-TTY fallback");
});

test("plugin update --check exits 74 when npm queries fail", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tidepull-fixcheck-"));
  writeFileSync(
    path.join(dir, "broken.js"),
    "export default { name: 'broken', apiVersion: 1, version: '0.1.0', npmPackage: 'definitely-not-a-real-pkg-xyz-9', extractors: [{ name: 'x', suitable: () => false, extract: async () => null }] };",
  );
  const tags: string[] = [];
  const log = { tag: (_t: string, s: string) => tags.push(s) };
  await assert.rejects(
    () => pluginUpdate([], dir, log, {}, { check: true }),
    (e: NodeJS.ErrnoException & { exitCode?: number }) => e.exitCode === 74,
  );
  assert.ok(tags.some((t) => /failed|failed: broken/.test(t)), "a failure notice is logged");
});
