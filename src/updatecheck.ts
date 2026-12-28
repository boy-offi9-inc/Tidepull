/**
 * CLI-only update check (npm-notice style): compares the installed core and
 * each plugin that declares version + npmPackage against the npm registry.
 * Cached for 24h in ~/.cache/tidepull/update-check.json; network failures are
 * silent; TIDEPULL_NO_UPDATE_CHECK=1 disables it entirely. Not part of the
 * library entry point.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TidepullPlugin } from "./plugins.ts";

const REG = "https://registry.npmjs.org";
const TTL = 24 * 60 * 60 * 1000;

export function cachePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "tidepull", "update-check.json");
}

interface Cache { t?: number; core?: string; plugins?: Record<string, string> }

/** Numeric semver compare: is `a` newer than `b`? Pre-release/build tags ignored. */
export function isNewer(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const num = (v: string) => v.split("-")[0].split(".").map(Number);
  const pa = num(a), pb = num(b);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

async function latest(pkg: string, signal: AbortSignal): Promise<string | undefined> {
  const res = await fetch(`${REG}/${encodeURIComponent(pkg)}/latest`, { signal });
  if (!res.ok) return undefined;
  return ((await res.json()) as { version?: string }).version;
}

export interface UpdateNotice { pkg: string; from: string; to: string; install: string }

/**
 * Returns upgrade notices (core first, then plugins in load order). Reads the
 * cache when fresher than 24h; otherwise fetches latest dist-tags with a hard
 * timeout so a slow registry never delays a download.
 */
export async function checkUpdates(current: string, plugins: TidepullPlugin[], env: NodeJS.ProcessEnv = process.env): Promise<UpdateNotice[]> {
  if (env.TIDEPULL_NO_UPDATE_CHECK) return [];
  const targets = plugins.filter((p) => typeof p.npmPackage === "string" && typeof p.version === "string");
  let cache: Cache = {};
  try { cache = JSON.parse(readFileSync(cachePath(env), "utf8")) as Cache; } catch { /* no cache yet */ }
  const fresh = typeof cache.t === "number" && Date.now() - cache.t < TTL;
  if (!fresh) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    try {
      const pkgs = ["@boy-offi9-inc/tidepull", ...targets.map((p) => p.npmPackage!)];
      const results = await Promise.all(pkgs.map((p) => latest(p, ac.signal)));
      cache = { t: Date.now(), core: results[0], plugins: {} };
      targets.forEach((p, i) => { if (results[i + 1]) cache.plugins![p.npmPackage!] = results[i + 1]!; });
      try { mkdirSync(path.dirname(cachePath(env)), { recursive: true }); writeFileSync(cachePath(env), JSON.stringify(cache)); } catch { /* read-only dir: next run retries */ }
    } catch {
      return []; // offline / slow registry: stay silent, cached nothing
    } finally {
      clearTimeout(timer);
    }
  }
  const out: UpdateNotice[] = [];
  if (cache.core && isNewer(cache.core, current)) out.push({ pkg: "tidepull", from: current, to: cache.core, install: "npm i -g @boy-offi9-inc/tidepull" });
  for (const p of targets) {
    const to = cache.plugins?.[p.npmPackage!];
    if (to && isNewer(to, p.version!)) out.push({ pkg: p.npmPackage!, from: p.version!, to, install: `npm i ${p.npmPackage}` });
  }
  return out;
}

/** One highlighted line per notice, npm-notice tone. */
export function renderNotices(notices: UpdateNotice[]): string[] {
  return notices.map((u) => `update available: ${u.pkg} ${u.to} (you have ${u.from}) — run: ${u.install}`);
}
