import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPlugins } from "../src/loader.ts";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "tp-loader-"));

test("loadPlugins: duplicate plugin names are skipped with a warning (first file wins)", async () => {
  const dir = tmp();
  mkdirSync(path.join(dir, "plugins"));
  const mk = (name: string, pname: string) =>
    writeFileSync(path.join(dir, "plugins", name), `export default { name: "${pname}", apiVersion: 1, extractors: [] };\n`);
  mk("aaa-old.ts", "youtube");     // sorts first → wins
  mk("zzz-new.ts", "youtube");
  mk("b-soundcloud.ts", "soundcloud");
  const errs: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((s: any) => { errs.push(String(s)); return true; }) as any;
  try {
    const plugins = await loadPlugins([path.join(dir, "plugins")]);
    assert.deepEqual(plugins.map((p) => p.name), ["youtube", "soundcloud"], "duplicate must be dropped");
  } finally {
    process.stderr.write = orig;
  }
  assert.ok(errs.some((e) => e.includes('duplicate plugin "youtube"') && e.includes("zzz-new.ts")), "warning names the ignored file");
  rmSync(dir, { recursive: true, force: true });
});
