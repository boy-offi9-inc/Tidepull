/**
 * CLI-only plugin management: `tidepull plugin install|list|remove`.
 * Explicit, user-triggered — Tidepull never installs or mutates plugins on
 * its own (plugins execute with your privileges; updates stay notice-only).
 * npm installs land in a staging dir (<pluginDir>/_packages) that the plugin
 * loader skips (underscore-prefixed names), then the package's plugin entry
 * file is copied into the plugin dir. Not part of the library entry point.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TidepullError, errMsg } from "./core/errors.ts";
import { loadPlugin } from "./loader.ts";
import type { TidepullPlugin } from "./plugins.ts";

const NPM_TIMEOUT = 120_000;

/** Resolve the file a package exposes as its plugin entry (package.json main / exports default). */
export function pluginEntryFile(pkgDir: string): string {
  const meta = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
    main?: string; exports?: string | Record<string, unknown>;
  };
  let rel = meta.main;
  if (!rel && meta.exports) {
    const e = typeof meta.exports === "string" ? meta.exports : meta.exports["."];
    rel = typeof e === "string" ? e : (e as { default?: string })?.default;
  }
  rel = rel ?? "index.js";
  const direct = path.join(pkgDir, rel);
  if (existsSync(direct) && statSync(direct).isFile()) return direct;
  const ts = direct.replace(/\.(m?js|cjs)$/, ".ts");
  if (existsSync(ts)) return ts;
  throw new TidepullError(`Package has no plugin entry file (${rel} not found in ${pkgDir})`);
}

export function defaultStagingDir(pluginDir: string): string {
  return path.join(pluginDir, "_packages");
}

/** Split "pkg" or "pkg@1.2.3" (also "@scope/pkg@1.2.3") into [name, spec]. */
function splitPkgSpec(pkg: string): [string, string] {
  const i = pkg.indexOf("@", 1); // first @ after the leading scope @ (if any)
  return i > 0 ? [pkg.slice(0, i), pkg] : [pkg, pkg];
}

/** `tidepull plugin install <pkg>`: npm-install into staging, copy the entry file into the plugin dir. */
export async function pluginInstall(pkg: string, pluginDir: string, log: { tag: (t: string, s: string) => void }, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!/^[@a-z0-9][\w./@-]*$/i.test(pkg)) throw new TidepullError(`Not a valid npm package name: "${pkg}"`);
  const [name, spec] = splitPkgSpec(pkg);
  if (!existsSync(pluginDir)) mkdirSync(pluginDir, { recursive: true });
  const staging = defaultStagingDir(pluginDir);
  const safe = name.replace(/[^\w@./-]/g, "_");
  const pkgDir = path.join(staging, safe, "node_modules", name);
  log.tag("plugin", `installing ${spec} via npm…`);
  const r = spawnSync("npm", ["i", "--prefix", path.join(staging, safe), "--no-audit", "--no-fund", "--omit=dev", spec],
    { timeout: NPM_TIMEOUT, encoding: "utf8", env: { ...env, NPM_CONFIG_UPDATE_NOTIFIER: "false" } });
  if (r.status !== 0 || !existsSync(pkgDir)) {
    throw new TidepullError(`npm install failed for ${spec} (exit ${r.status})${r.stderr ? `: ${errMsg(new Error(r.stderr.split("\n").filter((l) => l.includes("npm error")).slice(-1)[0] ?? ""))}` : ""}`);
  }
  const entry = pluginEntryFile(pkgDir);
  // Marker so Node loads the copied .ts as ESM without a warning (same trick
  // as loader.ts's ensureModuleType, but for the staging tree). npm --prefix
  // may have already created package.json there — merge "type" into it.
  const stagePkg = path.join(staging, safe, "package.json");
  try {
    const meta2 = existsSync(stagePkg) ? JSON.parse(readFileSync(stagePkg, "utf8")) : {};
    if (meta2.type !== "module") { meta2.type = "module"; writeFileSync(stagePkg, JSON.stringify(meta2) + "\n"); }
  } catch { /* cosmetic only */ }
  // Node refuses type-stripping for .ts under node_modules, so the real file
  // is copied to the staging top level — its bare imports (the peer core)
  // still resolve from the staging node_modules npm just populated. The
  // plugin-dir copy is a thin shim re-exporting that file by absolute path.
  const work = path.join(staging, safe, name.split("/").pop()!.replace(/[^\w.-]/g, "_") + path.extname(entry));
  copyFileSync(entry, work);
  const dest = path.join(pluginDir, name.split("/").pop()!.replace(/[^.\w-]/g, "_") + path.extname(entry));
  // The entry file's extension can change between versions (.js → .ts); a
  // leftover shim with the old extension would keep loading (first-wins)
  // while this one reports installed. Clear same-basename shims with any
  // other entry extension before writing the new one.
  const base = name.split("/").pop()!.replace(/[^.\w-]/g, "_");
  for (const ext of [".ts", ".mts", ".js", ".mjs", ".cjs"]) {
    if (ext === path.extname(entry)) continue;
    const old = path.join(pluginDir, base + ext);
    if (existsSync(old)) rmSync(old);
  }
  writeFileSync(dest, `// tidepull plugin shim — real code lives in ${work}\nimport plugin from ${JSON.stringify(work)};\nexport default plugin;\n`);
  const meta = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { version?: string };
  log.tag("plugin", `installed ${name}${meta.version ? `@${meta.version}` : ""} → ${dest}`);
  log.tag("plugin", "loaded on the next tidepull run (plugins load once at startup)");
}

/** `tidepull plugin list`: every plugin file in the plugin dir, with the name/version it declares. */
export async function pluginList(pluginDir: string, log: { tag: (t: string, s: string) => void }): Promise<void> {
  if (!existsSync(pluginDir)) return log.tag("plugin", `no plugin dir at ${pluginDir}`);
  const files = readdirSync(pluginDir).filter((f) => /\.(m?js|cjs|mts|ts)$/.test(f) && !f.endsWith(".d.ts")).sort();
  if (!files.length) return log.tag("plugin", `no plugins in ${pluginDir}`);
  for (const f of files) {
    try {
      const p: TidepullPlugin = await loadPlugin(path.join(pluginDir, f));
      log.tag("plugin", `${f}: ${p.name}${p.version ? ` v${p.version}` : ""}${p.npmPackage ? ` (${p.npmPackage})` : ""} — ${p.extractors?.length ?? 0} extractor(s)`);
    } catch (e) {
      log.tag("plugin", `${f}: UNUSABLE — ${errMsg(e)}`);
    }
  }
}

/** `tidepull plugin remove <file>`: delete one plugin file from the plugin dir (path-guarded). */
export function pluginRemove(name: string, pluginDir: string, log: { tag: (t: string, s: string) => void }): void {
  const resolved = path.resolve(pluginDir, name);
  if (!resolved.startsWith(path.resolve(pluginDir) + path.sep)) throw new TidepullError(`Refusing to remove outside the plugin dir: ${name}`);
  if (!existsSync(resolved)) throw new TidepullError(`No such plugin file: ${resolved}`);
  rmSync(resolved);
  log.tag("plugin", `removed ${resolved} (staging copies stay in ${defaultStagingDir(pluginDir)}; delete those too if wanted)`);
}

/**
 * `tidepull plugin update [name…]`: reinstall plugins at their latest npm
 * version. With no names, updates every installed plugin that declares an
 * `npmPackage` (match by exact plugin name or exact npm package name).
 * With `--check`, only reports what's stale — queries npm but never installs.
 * A failing npm install/query for one plugin never aborts the rest.
 */
export async function pluginUpdate(
  names: string[],
  pluginDir: string,
  log: { tag: (t: string, s: string) => void },
  env: NodeJS.ProcessEnv = process.env,
  opts: { check?: boolean; refresh?: boolean } = {},
): Promise<void> {
  if (!existsSync(pluginDir)) throw new TidepullError(`No plugin dir at ${pluginDir} — nothing to update`);
  const files = readdirSync(pluginDir).filter((f) => /\.(m?js|cjs|mts|ts)$/.test(f) && !f.endsWith(".d.ts")).sort();
  const loaded: Array<{ file: string; plugin: TidepullPlugin }> = [];
  for (const f of files) {
    try { loaded.push({ file: f, plugin: await loadPlugin(path.join(pluginDir, f)) }); }
    catch { /* unusable plugin files are reported by plugin list, not here */ }
  }
  const targets = names.length
    ? loaded.filter((p) => names.includes(p.plugin.name) || names.includes(p.plugin.npmPackage ?? ""))
    : loaded.filter((p) => p.plugin.npmPackage);
  if (names.length && !targets.length) {
    throw new TidepullError(`No installed plugin matches ${names.join(", ")} — see: tidepull plugin list`, 2);
  }
  if (!targets.length) return log.tag("plugin", "no updatable plugins (none declare an npm package)");
  let updated = 0;
  let stale = 0;
  const failures: string[] = [];
  for (const t of targets) {
    if (!t.plugin.npmPackage) { log.tag("plugin", `${t.plugin.name}: no npm package declared, skipping`); continue; }
    const before = t.plugin.version ?? "unknown";
    let latest: string | undefined;
    try { latest = npmLatestVersion(t.plugin.npmPackage, env); }
    catch (e) {
      const msg = `${t.plugin.name}: npm query failed — ${errMsg(e)}`;
      if (opts.check) { log.tag("plugin", msg); failures.push(t.plugin.name); continue; }
      failures.push(t.plugin.name);
      log.tag("plugin", msg);
      continue;
    }
    if (opts.check) {
      if (latest && latest !== before) { stale++; log.tag("plugin", `${t.plugin.name}: ${before} → ${latest} available (run: tidepull plugin update ${t.plugin.name})`); }
      else log.tag("plugin", `${t.plugin.name}: ${before} — up to date`);
      continue;
    }
    try {
      await pluginInstall(t.plugin.npmPackage, pluginDir, log, env);
      log.tag("plugin", `${t.plugin.name}: ${before} → updated`);
      updated++;
    } catch (e) {
      // One bad npm install must not abort the rest — collect and continue.
      failures.push(t.plugin.name);
      log.tag("plugin", `${t.plugin.name}: update FAILED — ${errMsg(e)}`);
    }
  }
  if (opts.check) {
    if (failures.length) {
      log.tag("plugin", `${failures.length} plugin npm check(s) failed: ${failures.join(", ")}`);
      throw new TidepullError(`${failures.length} plugin npm check(s) failed: ${failures.join(", ")}`, 74);
    }
    log.tag("plugin", stale ? `${stale} plugin(s) stale — run: tidepull plugin update` : "all up to date");
    return;
  }
  if (updated) log.tag("plugin", `${updated} plugin(s) updated — restart any running tidepull to pick them up`);
  if (failures.length) throw new TidepullError(`${failures.length} plugin update(s) failed: ${failures.join(", ")}`, 74);
}

/** Latest published version of an npm package (`npm view <pkg> version`). */
function npmLatestVersion(pkg: string, env: NodeJS.ProcessEnv): string | undefined {
  const res = spawnSync("npm", ["view", pkg, "version"], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 30_000 });
  if (res.status !== 0) throw new Error(res.stderr?.trim() || `npm view exited ${res.status}`);
  const v = res.stdout?.trim();
  return v && /^[\w.-]+$/.test(v) ? v : undefined;
}

/** `tidepull plugin lint <file|dir>`: load plugins with the real validator and
 *  report everything a plugin author needs before publishing — structure,
 *  extractor sanity (suitable/extract present, URLs the extractor claims),
 *  version/apiVersion drift. Exit code carries the verdict. */
export async function pluginLint(targets: string[], log: { tag: (t: string, s: string) => void }): Promise<void> {
  if (!targets.length) throw new TidepullError("usage: tidepull plugin lint <file-or-dir> [more...]");
  let problems = 0;
  for (const target of targets) {
    const files: string[] = [];
    if (existsSync(target) && statSync(target).isDirectory()) {
      files.push(...readdirSync(target).filter((f) => /\.(m?js|cjs|mts|ts)$/.test(f) && !f.endsWith(".d.ts")).map((f) => path.join(target, f)));
    } else files.push(target);
    if (!files.length) { log.tag("lint", `${target}: no plugin files found`); continue; }
    for (const file of files) {
      try {
        const p = await loadPlugin(file);
        if (!p.version) { log.tag("lint", `${path.basename(file)}: no "version" — the update checker can't report drift`); problems++; }
        if (!p.npmPackage) { log.tag("lint", `${path.basename(file)}: no "npmPackage" — ` + "`tidepull plugin update`" + " can't see this plugin"); problems++; }
        for (const e of p.extractors ?? []) {
          const probe = new URL("https://example.com/x/1");
          try {
            if (e.suitable!(probe)) { log.tag("lint", `${p.name}/${e.name}: suitable() claims example.com — the URL pattern is too broad`); problems++; }
          } catch { log.tag("lint", `${p.name}/${e.name}: suitable() threw on a plain https URL`); problems++; }
        }
        if (!(p.extractors?.length)) { log.tag("lint", `${p.name}: zero extractors`); problems++; }
        log.tag("lint", `${path.basename(file)}: ${p.name}${p.version ? ` v${p.version}` : ""} — ${p.extractors?.length ?? 0} extractor(s), OK`);
      } catch (e) {
        log.tag("lint", `${path.basename(file)}: FAILED — ${errMsg(e)}`);
        problems++;
      }
    }
  }
  if (problems) throw new TidepullError(`plugin lint: ${problems} problem(s) found`, 1);
}

/**
 * `tidepull plugin init <name>` — write a runnable plugin scaffold the author
 * can test immediately (`tidepull plugin lint <dir>`, then edit and repeat).
 */
export function pluginInit(name: string, outRoot: string, log: { tag: (t: string, s: string) => void }): string {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    throw new TidepullError(`plugin init: name "${name}" is invalid — lowercase letters, digits and dashes only`, 2);
  }
  const pkgName = `tidepull-plugin-${name}`;
  const dir = path.join(outRoot, pkgName);
  if (existsSync(dir)) throw new TidepullError(`plugin init: ${dir} already exists`, 2);
  mkdirSync(path.join(dir, "test"), { recursive: true });

  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: `@you/${pkgName}`,
    version: "0.1.0",
    description: `${name} extractor plugin for Tidepull`,
    main: "index.ts",
    type: "module",
    license: "MIT",
    files: ["index.ts"],
    keywords: ["downloader", "tidepull", "tidepull-plugin", name],
    peerDependencies: { "@boy-offi9-inc/tidepull": ">=0.26.0 <1.0.0" },
    devDependencies: { "@boy-offi9-inc/tidepull": "^0.26.0", "@types/node": "^22.0.0", typescript: "^5.8.0" },
    scripts: { typecheck: "tsc --noEmit", test: "node --test \"test/**/*.test.ts\"" },
  }, null, 2) + "\n");

  writeFileSync(path.join(dir, "index.ts"), `import { definePlugin, codedError } from "@boy-offi9-inc/tidepull";

// ${name} plugin scaffold. Replace suitable() with a real URL check and
// extract() with your page/API fetch. See the plugin-dev guide.
export default definePlugin({
  version: "0.1.0",
  npmPackage: "@you/${pkgName}",
  name: "${name}",
  apiVersion: 1,
  extractors: [
    {
      name: "${name}",
      suitable(url) {
        return url.hostname.endsWith("example.com");
      },
      async extract(url, ctx) {
        const page = await ctx.http.text(url.href, { headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36" } });
        if (!/<[a-z!]/.test(page.text)) {
          throw codedError("UPSTREAM_FAILED", \`\${url.hostname} refused the request — the block is upstream, not the URL.\`, "Retry later or from another network.");
        }
        throw codedError("EXTRACTOR_BROKEN", "Scaffold: write your extraction logic in extract().", "Log the page with ctx.log.debug(page.text.slice(0, 200)) to inspect what arrived.");
      },
    },
  ],
});
`);

  writeFileSync(path.join(dir, "test", `${name}.test.ts`), `import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../index.ts";

const extractor = plugin.extractors![0];

test("suitable matches the target site, not the rest of the internet", () => {
  assert.ok(extractor.suitable!(new URL("https://www.example.com/video/1")));
  assert.ok(!extractor.suitable!(new URL("https://example.org/video/1")));
});

test("scaffold extraction throws EXTRACTOR_BROKEN until implemented", async () => {
  await assert.rejects(
    extractor.extract(new URL("https://example.com/video/1"), {
      http: { text: async () => ({ text: "<html>ok</html>", finalUrl: "", status: 200 }) },
      log: { debug() {}, info() {}, warn() {}, error() {} },
    } as never),
    (e: { code?: string }) => e.code === "EXTRACTOR_BROKEN",
  );
});
`);

  writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, target: "es2022", module: "esnext", moduleResolution: "bundler", allowImportingTsExtensions: true, types: ["node"] },
    include: ["index.ts", "test"],
  }, null, 2) + "\n");

  writeFileSync(path.join(dir, "README.md"), `# ${pkgName}

[${name}](https://github.com/boy-offi9-inc/Tidepull) extractor plugin scaffold.

\`\`\`bash
tidepull plugin lint ${dir}
\`\`\`

Public content only — no private-content bypass.
`);

  // make the scaffold lint-able immediately: point its node_modules at the
  // running CLI's own package (npm installs are a fallback, not required)
  try {
    const self = new URL("../", import.meta.url).pathname;
    mkdirSync(path.join(dir, "node_modules", "@boy-offi9-inc"), { recursive: true });
    symlinkSync(self, path.join(dir, "node_modules", "@boy-offi9-inc", "tidepull"), "dir");
  } catch { /* read-only install or unsupported fs — author can npm install */ }

  log.tag("plugin", `${dir} written — edit index.ts, then \`tidepull plugin lint ${dir}\` to test`);
  return dir;
}
