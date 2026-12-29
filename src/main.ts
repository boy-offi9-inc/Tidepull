import { parseArgs } from "node:util";
import { DEFAULT_FORMAT, selectFormats } from "./core/selector.ts";
import { TidepullError, errMsg, codedError, isTidepullError } from "./core/errors.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { homedir } from "node:os";
import type { DownloadOptions } from "./core/pipeline.ts";
import { isPlaylist } from "./core/pipeline.ts";
import type { Info, Playlist } from "./core/types.ts";
import { Archive, configArgs, parseRate, readUrlList } from "./cliutil.ts";
import { cookieJar, loadCookieFile } from "./cookies.ts";
import feeds from "./feeds.ts";
import { playlistFields, resolveItems } from "./playlist.ts";
import { createTidepull } from "./tidepull.ts";
import dash from "./dash/index.ts";
import { defaultPluginDir, loadPlugin, loadPlugins } from "./loader.ts";
import { findFfmpeg } from "./core/ffmpeg.ts";
import { table, fmtBytes } from "./ui/format.ts";
import { Logger, shouldUseColor, sanitizeLog } from "./ui/log.ts";
import { humanRenderer, jsonRenderer } from "./ui/render.ts";
import { renderBanner } from "./ui/banner.ts";
import { pickTheme, THEME_NAMES } from "./ui/theme.ts";
import { Spinner } from "./ui/spinner.ts";
import { checkUpdates, renderNotices } from "./updatecheck.ts";
import { pluginInit, pluginInstall, pluginLint, pluginList, pluginRemove, pluginUpdate } from "./cli-plugin.ts";

/** ffmpeg availability for the bare start panel: "ffmpeg 6.1.1" or "ffmpeg: not found (merge and -x disabled)". */
function ffmpegProbe(): string {
  try {
    const r = spawnSync("ffmpeg", ["-version"], { timeout: 2000, encoding: "utf8" });
    if (r.status !== 0 || !r.stdout) return "ffmpeg: not found (merge and -x disabled)";
    return "ffmpeg " + (/ffmpeg version (\S+)/.exec(r.stdout)?.[1] ?? "(unknown version)");
  } catch {
    return "ffmpeg: not found (merge and -x disabled)";
  }
}

/** Package version, read from package.json. */
export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const HELP = `tidepull ${VERSION}: a minimal media downloader

Usage: tidepull [options] URL [URL...]

Selection:
  -f, --format FORMAT        Format selector (default: ${DEFAULT_FORMAT})
                               e.g. "bv*[height<=720]+ba/b", "ba", "hls-1200"
  -F, --list-formats         List available formats and exit (for a playlist: its entries)
      --playlist-items SPEC  Playlist items to download, e.g. 1-3,7,10- (default: all)

Output:
  -o, --output TEMPLATE      Output template (default: "%(title)s [%(id)s].%(ext)s",
                             or just the title when the id is the same)
  -P, --paths DIR            Download directory (default: .)
  -w, --overwrite            Overwrite existing files
      --no-continue          Do not resume partial downloads
      --merge-output-format  Container when merging video+audio (default: mp4)
      --remux-video EXT      Remux the result into EXT with ffmpeg (e.g. mp4)
  -x, --extract-audio        Extract the audio track into an audio file (ffmpeg required)
      --audio-format FORMAT  Audio container for -x: mp3, m4a, opus, ogg, flac, wav, best (default: best)
      --ffmpeg-location PATH ffmpeg binary or directory

Info only (nothing is downloaded):
  -j, --dump-json            Print the info dict as JSON
  -g, --get-url              Print the selected format URL(s)
  -s, --simulate             Extract only
      --print-path           After downloading, print the final file path on stdout
      --list-extractors      List extractors and exit

Plugins:
      --plugin PATH          Load a plugin file or directory (repeatable). Plugins run with your privileges!
      --no-plugins           Skip auto-loading ~/.config/tidepull/plugins (or $TIDEPULL_PLUGIN_DIR)
      plugin install PKG...  npm-install a plugin package and copy its entry file into the plugin dir
                             (supports <pkg>@<version>; core stays notice-only — updates are never auto-installed)
      plugin list            Show installed plugins with their declared name/version
      plugin update [NAME..] Reinstall installed plugins at their latest npm version
      plugin remove FILE...  Delete plugin files from the plugin dir

Input:
  -a, --batch-file FILE      Read URLs from FILE, one per line ("-" = stdin, # starts a comment)
      --download-archive FILE  Skip items listed in FILE; record new ones after downloading

Config:
      --config-location FILE Read options from FILE (default: ~/.config/tidepull/config)
      --no-config            Do not read a config file

Network:
      --limit-rate RATE      Maximum download speed per file, e.g. 500K or 1.5M
      --write-subs           Download subtitle tracks (HLS SUBTITLES renditions) as .vtt next to the media
      --live                 Record live HLS streams (stops when the stream ends or on Ctrl-C, keeping what was captured)
      --max-duration SEC     Live recording: stop after SEC seconds of media
      --max-segments N       Live recording: stop after N segments
      --from SEC             VOD HLS only: download from SEC seconds into the media (whole segments)
      --to SEC               VOD HLS only: stop at SEC seconds into the media (whole segments)
      --cookies FILE         Send cookies from a Netscape cookies.txt file, only to the hosts they belong to
  -N, --concurrent-fragments N   HLS segments fetched in parallel (default: 4)
      --parallel N           Download N playlist / multi-URL items concurrently (default: 1, max 16)
  -R, --retries N                Retries per request (default: 3)
      --header "Name: value"     Extra request header (repeatable). Secret-looking headers (Authorization,
                                 Cookie, tokens...) are sent only to the URL's own origin...
      --header-host HOST         ...plus these hosts ("cdn.example.com" or "*.example.com"), repeatable
      --user-agent UA            Custom User-Agent

General:
  -q, --quiet        Only print errors/warnings
  -v, --verbose      Debug output
      --no-progress  Disable the progress line
      --progress-json  Emit engine events as NDJSON on stdout (for GUIs/scripts)
      --no-color     Disable colors (also honors NO_COLOR)
      --theme NAME   Output theme: ${THEME_NAMES.join(", ")} (or TIDEPULL_THEME; --theme wins)
  -h, --help         Show this help
      --version      Show version

Plugins:
  tidepull plugin install <npm-package> [more…]   Install plugin packages
  tidepull plugin list                            List installed plugins
  tidepull plugin update [--check|--refresh]      Update plugins
  tidepull plugin remove <file> [more…]           Remove plugin files
  tidepull plugin lint <file-or-dir> [more…]      Validate plugin files
  tidepull plugin init <name> [target-dir]        Write a plugin scaffold (then edit, lint, publish)
  tidepull doctor                                 Show core, node, ffmpeg and plugin versions

stdout carries data only (-j, -F, -g, --print-path, --progress-json). Everything else goes to stderr.
Exit codes: 0 ok, 1 error, 2 usage error, 64 unsupported, 70 extractor broken, 75 rate-limited/transient (retry), 77 auth required, 130 interrupted.`;

function listFormats(info: Info): string {
  const rows = [["ID", "EXT", "RESOLUTION", "FPS", "│", "SIZE", "TBR", "PROTO", "│", "VCODEC", "ACODEC", "NOTE"]];
  const sorted = [...info.formats].sort((a, b) => (a.height ?? 0) - (b.height ?? 0) || (a.tbr ?? 0) - (b.tbr ?? 0));
  for (const f of sorted) {
    rows.push([
      f.format_id,
      f.ext,
      f.height ? `${f.width ?? "?"}x${f.height}` : f.vcodec === "none" ? "audio only" : "unknown",
      f.fps ? String(f.fps) : "",
      "│",
      f.filesize ? fmtBytes(f.filesize) : "",
      f.tbr ? `${f.tbr}k` : "",
      f.protocol,
      "│",
      f.vcodec === "none" ? "audio only" : f.vcodec,
      f.acodec === "none" ? "video only" : f.acodec,
      f.format_note ?? "",
    ]);
  }
  return table(rows);
}

function listEntries(p: Playlist): string {
  const rows = [["#", "TITLE", "URL"]];
  p.entries.forEach((e, i) => rows.push([String(i + 1), e.title ?? "", e.url]));
  return table(rows);
}

/**
 * Help screen: the banner box as the header, then the help text with the
 * Usage line highlighted (accent) so the eye lands on how to call the tool.
 * Plain (NO_COLOR/mono/non-TTY) renders without any escapes.
 */
function renderHelp(theme: ReturnType<typeof pickTheme>, color: boolean): string {
  const plain = !color || !!process.env.NO_COLOR || theme.name === "mono";
  const accent = (s: string) => (plain ? s : theme.accent + s + theme.reset);
  const lines = HELP.split("\n");
  return [
    renderBanner(VERSION, theme, color),
    "",
    ...lines.map((l) => (l.startsWith("Usage:") ? accent(l) : l)),
  ].join("\n");
}

export async function main(argv: string[]): Promise<number> {
  let values: ReturnType<typeof parse>["values"];
  let positionals: string[];
  function parse(a: string[] = args) {
    return parseArgs({
      args: a,
      allowPositionals: true,
      options: {
        format: { type: "string", short: "f" },
        "list-formats": { type: "boolean", short: "F" },
        output: { type: "string", short: "o" },
        paths: { type: "string", short: "P" },
        overwrite: { type: "boolean", short: "w" },
        "no-continue": { type: "boolean" },
        "merge-output-format": { type: "string" },
        "remux-video": { type: "string" },
        "extract-audio": { type: "boolean", short: "x" },
        "audio-format": { type: "string" },
        "ffmpeg-location": { type: "string" },
        "dump-json": { type: "boolean", short: "j" },
        "get-url": { type: "boolean", short: "g" },
        simulate: { type: "boolean", short: "s" },
        "print-path": { type: "boolean" },
        "list-extractors": { type: "boolean" },
        "concurrent-fragments": { type: "string", short: "N" },
        retries: { type: "string", short: "R" },
        header: { type: "string", multiple: true },
        "header-host": { type: "string", multiple: true },
        "user-agent": { type: "string" },
        quiet: { type: "boolean", short: "q" },
        verbose: { type: "boolean", short: "v" },
        "no-progress": { type: "boolean" },
        "progress-json": { type: "boolean" },
        plugin: { type: "string", multiple: true },
        "no-plugins": { type: "boolean" },
        "batch-file": { type: "string", short: "a" },
        "download-archive": { type: "string" },
        "limit-rate": { type: "string" },
        "parallel": { type: "string" },
        "write-subs": { type: "boolean" },
        live: { type: "boolean" },
        "max-duration": { type: "string" },
        "max-segments": { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        cookies: { type: "string" },
        "config-location": { type: "string" },
        "no-config": { type: "boolean" },
        "playlist-items": { type: "string" },
        "no-color": { type: "boolean" },
        theme: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean" },
      },
    });
  }
  let args = argv;
  try {
    args = [...configArgs(argv), ...argv];
  } catch (e) {
    process.stderr.write(`ERROR: ${sanitizeLog(errMsg(e))}\n`);
    return isTidepullError(e) ? e.exitCode : 2;
  }
  try {
    ({ values, positionals } = parse());
    if (argv.some((x) => !x.startsWith("-"))) {
      // Round-2 F4: config-file positionals must not hijack dispatch — if the
      // user typed a positional (URL or subcommand), theirs win and config
      // positionals are dropped, while config FLAGS still apply.
      positionals = parse(argv).positionals;
    }
  } catch (e) {
    process.stderr.write(`ERROR: ${sanitizeLog(errMsg(e))}\nTry 'tidepull --help'.\n`);
    return 2;
  }

  if (values.help) {
    let helpTheme;
    try {
      helpTheme = pickTheme(values.theme);
    } catch (e) {
      process.stderr.write(`ERROR: ${sanitizeLog(errMsg(e))}\n`);
      return 2;
    }
    return void process.stdout.write(renderHelp(helpTheme, !values["no-color"] && shouldUseColor()) + "\n"), 0;
  }
  if (values.version) return void process.stdout.write(VERSION + "\n"), 0;

  let theme;
  try {
    theme = pickTheme(values.theme);
  } catch (e) {
    process.stderr.write(`ERROR: ${sanitizeLog(errMsg(e))}\n`);
    return 2;
  }
  // Banner gating: interactive terminals see the banner on any real command —
  // including a bare `tidepull` (followed by the usage error) and --help.
  // Machine modes (quiet, json, get-url, simulate, progress-json) never do.
  const machineMode = values.quiet || values["dump-json"] || values["get-url"] || values.simulate || values["progress-json"];
  const interactiveStdout = process.stdout.isTTY && !machineMode;
  let showBanner = interactiveStdout;
  const log = new Logger({
    quiet: values.quiet,
    verbose: values.verbose,
    color: !values["no-color"] && shouldUseColor(),
    theme,
  });
  const urls = [...positionals];

  // `tidepull doctor` — environment/support diagnostics in one shot. Machine
  // modes don't gate it: doctor is itself a report, stdout-friendly.
  if (positionals[0] === "doctor" && positionals.length === 1) {
    try {
      const ffmpeg = findFfmpeg();
      const ffv = ffmpeg ? spawnSync(ffmpeg, ["-version"], { encoding: "utf8", timeout: 10_000 }).stdout?.split("\n")[0] : undefined;
      const lines = [
        `core:    ${VERSION}`,
        `node:    ${process.version}`,
        `ffmpeg:  ${ffmpeg ? `${ffmpeg} (${(ffv ?? "").trim()})` : "not found (merge and -x disabled)"}`,
        `plugins: ${defaultPluginDir()}`,
      ].map((s) => s.replace(/"/g, ""));
      let pluginCount = 0;
      const dir = defaultPluginDir();
      if (existsSync(dir)) {
        for (const f of readdirSync(dir).filter((f) => /\.(m?js|cjs|mts|ts)$/.test(f) && !f.endsWith(".d.ts"))) {
          try { const p = await loadPlugin(path.join(dir, f)); lines.push(`  ${f}: ${p.name}${p.version ? ` v${p.version}` : ""}`); pluginCount++; }
          catch (e) { lines.push(`  ${f}: UNUSABLE — ${errMsg(e)}`); }
        }
      }
      for (const l of lines) process.stdout.write(l + "\n");
      if (pluginCount === 0) process.stdout.write("  (none installed — see `tidepull plugin install`)\n");
      return 0;
    } catch (e) {
      log.error(errMsg(e));
      return 1;
    }
  }

  // `tidepull plugin <install|list|remove|update>` — explicit, user-triggered plugin
  // management. Handled before anything else; never auto-runs.
  if (positionals[0] === "plugin") {
    const [, cmd, ...rest] = positionals;
    try {
      if (cmd === "install") {
        if (!rest.length) throw new TidepullError("usage: tidepull plugin install <npm-package> [more-packages...]");
        for (const pkg of rest) await pluginInstall(pkg, defaultPluginDir(), log);
      } else if (cmd === "update") {
        const check = rest.includes("--check");
        const refresh = rest.includes("--refresh");
        const names = rest.filter((r) => !r.startsWith("-"));
        await pluginUpdate(names, defaultPluginDir(), log, process.env, { check, refresh });
      } else if (cmd === "list") {
        await pluginList(defaultPluginDir(), log);
      } else if (cmd === "remove") {
        if (!rest.length) throw new TidepullError("usage: tidepull plugin remove <file-in-plugin-dir> [more...]");
        for (const f of rest) pluginRemove(f, defaultPluginDir(), log);
      } else if (cmd === "lint") {
        if (!rest.length) throw new TidepullError("usage: tidepull plugin lint <file-or-dir> [more...]");
        await pluginLint(rest, log);
      } else if (cmd === "init") {
        if (!rest.length || rest.length > 2) throw new TidepullError("usage: tidepull plugin init <name> [target-dir]");
        pluginInit(rest[0], rest[1] ?? process.cwd(), log);
      } else {
        throw new TidepullError("usage: tidepull plugin <install|list|remove|update|lint|init> …");
      }
      return 0;
    } catch (e) {
      log.error(errMsg(e));
      return isTidepullError(e) ? e.exitCode : 1;
    }
  }

  let limitRate: number | undefined;
  let archive: Archive | undefined;
  let cookies: ReturnType<typeof cookieJar> | undefined;
  try {
    if (values["batch-file"]) urls.push(...readUrlList(values["batch-file"]));
    if (values["limit-rate"]) limitRate = parseRate(values["limit-rate"]);
    if (values["download-archive"]) archive = new Archive(values["download-archive"]);
    if (values.cookies) {
      const loaded = loadCookieFile(values.cookies);
      if (loaded.warning) log.warn(loaded.warning);
      cookies = cookieJar(loaded.cookies);
    }
  } catch (e) {
    log.error(errMsg(e));
    return isTidepullError(e) ? e.exitCode : 1;
  }
  const headers: Record<string, string> = {};
  for (const h of values.header ?? []) {
    const i = h.indexOf(":");
    if (i < 1) {
      log.error(`Bad --header "${h}" (expected "Name: value")`);
      return 2;
    }
    headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }
  const num = (v: string | undefined, d: number) => (v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);

  // plugins: explicit --plugin paths, plus the default dir unless disabled
  const pluginPaths = [...(values.plugin ?? [])];
  const defDir = defaultPluginDir();
  if (!values["no-plugins"] && existsSync(defDir)) pluginPaths.unshift(defDir);
  let plugins: Awaited<ReturnType<typeof loadPlugins>> = [];
  try {
    plugins = await loadPlugins(pluginPaths);
  } catch (e) {
    log.error(errMsg(e));
    return isTidepullError(e) ? e.exitCode : 1;
  }

  // Banner renders once, right before the first output it frames (or the
  // quick-start for a bare call). list-extractors keeps its stdout data-only.
  showBanner = interactiveStdout && !values["list-extractors"];
  const bannerText = showBanner
    ? renderBanner(VERSION, theme, !values["no-color"] && shouldUseColor(), plugins.map((p) => p.name)) + "\n"
    : "";
  if (bannerText) process.stderr.write(bannerText);

  // Update check (core + plugins): cached for 24h, hard 1.5s timeout, silent
  // on failure. Interactive runs only — machine modes and --quiet stay clean.
  if (!machineMode && !values.quiet && !process.env.TIDEPULL_NO_UPDATE_CHECK) {
    try {
      const notices = await checkUpdates(VERSION, plugins);
      for (const line of renderNotices(notices)) log.tag("update", line);
    } catch { /* never block a download on this */ }
  }

  // A bare `tidepull` is the discovery path: banner + one quiet status line.
  if (!urls.length && !values["list-extractors"]) {
    const plain = !log.color || theme.name === "mono";
    const paint = (c: string, s: string) => (plain ? s : c + s + theme.reset);
    const dim = (s: string) => paint(theme.dim, s);
    const ok = (s: string) => paint(theme.success, s);
    const ff = ffmpegProbe();
    // Tilde-compress $HOME so mobile screens don't wrap on the plugins path.
    const shortDir = defDir.startsWith(homedir())
      ? `~${defDir.slice(homedir().length)}`
      : defDir;
    process.stderr.write([
      "",
      dim(`${ok(ff)}  ·  ${plugins.length} plugin${plugins.length === 1 ? "" : "s"}  ·  ${shortDir}`),
      "",
    ].join("\n"));
    // A bare call isn't a failure — a dim hint, not a red ERROR.
    process.stderr.write(dim("give it a URL:  tidepull <url>\n"));
    return 2;
  }

  // --parallel N: download N playlist / multi-URL items concurrently.
  const parallelRaw = values.parallel === undefined ? undefined : Number(values.parallel);
  if (parallelRaw !== undefined && (!Number.isInteger(parallelRaw) || parallelRaw < 1 || parallelRaw > 16)) {
    log.error("--parallel must be an integer between 1 and 16");
    return 2;
  }
  const parallel = parallelRaw ?? 1;

  // Round-2 F2: numeric flags must fail loudly instead of silently falling
  // back to their default (--retries abc used to exit 0 with retries=3).
  for (const [v, name] of [
    [values.retries, "retries"],
    [values["concurrent-fragments"], "concurrent-fragments"],
    [values["max-duration"], "max-duration"],
    [values["max-segments"], "max-segments"],
    [values.from, "from"],
    [values.to, "to"],
  ] as const) {
    if (v !== undefined && (!Number.isFinite(Number(v)) || Number(v) < 0)) {
      log.error(`--${name} must be a non-negative number (got "${v}")`);
      return 2;
    }
  }

  const tp = createTidepull({
    http: { headers, headerHosts: values["header-host"] ?? [], userAgent: values["user-agent"], retries: num(values.retries, 3), cookies },
    plugins: [...plugins, dash, feeds],
    ffmpeg: values["ffmpeg-location"],
  });
  tp.on(values["progress-json"] ? jsonRenderer() : humanRenderer(log, { progress: !values["no-progress"] && !values.quiet && parallel === 1, theme }));
  for (const p of plugins) log.debug(`Loaded plugin "${p.name}" (${p.extractors?.length ?? 0} extractor(s))`);

  if (values["list-extractors"]) {
    process.stdout.write(tp.extractors.join("\n") + "\n");
    return 0;
  }

  const opts: Partial<DownloadOptions> = {
    // -x with no explicit --format targets the audio track
    format: values.format ?? (values["extract-audio"] ? "ba/b" : DEFAULT_FORMAT),
    output: values.output,
    paths: values.paths,
    resume: !values["no-continue"],
    overwrite: !!values.overwrite,
    concurrency: Math.max(1, num(values["concurrent-fragments"], 4)),
    mergeFormat: values["merge-output-format"],
    remuxVideo: values["remux-video"],
    extractAudio: values["extract-audio"] ? (values["audio-format"] ?? "best") : undefined,
    headers,
    limitRate,
    writeSubs: !!values["write-subs"],
    live: !!values.live,
    maxDuration: values["max-duration"] ? num(values["max-duration"], 0) || undefined : undefined,
    maxSegments: values["max-segments"] ? num(values["max-segments"], 0) || undefined : undefined,
    from: values.from !== undefined ? num(values.from, -1) : undefined,
    to: values.to !== undefined ? num(values.to, -1) : undefined,
  };
  if (values.from !== undefined && !(opts.from! >= 0)) {
    log.error("--from must be a number of seconds >= 0");
    return 2;
  }
  if (values.to !== undefined && !(opts.to! > 0)) {
    log.error("--to must be a number of seconds > 0");
    return 2;
  }
  for (const k of Object.keys(opts) as Array<keyof typeof opts>) if (opts[k] === undefined) delete opts[k];

  // Ctrl-C cancels in-flight work cleanly (partial .part files are kept for resume)
  const ctl = new AbortController();
  const onSigint = () => ctl.abort();
  process.once("SIGINT", onSigint);

  let code = 0;

  const report = (e: unknown, url: string) => {
    const coded = isTidepullError(e) ? e.code : undefined;
    const remedy = isTidepullError(e) ? e.remedy : undefined;
    log.error(errMsg(e));
    if (remedy) log.error(`hint: ${remedy}`);
    if (values["progress-json"])
      process.stdout.write(JSON.stringify({ type: "error", message: errMsg(e), url, ...(coded ? { code: coded } : {}) }) + "\n");
    if (values.verbose && e instanceof Error && e.stack) process.stderr.write(e.stack + "\n");
    code = Math.max(code, isTidepullError(e) ? e.exitCode : 1);
  };

  // Spinner for the resolve/extract phase: TTY stderr only, machine modes never see it.
  const interactive = process.stdout.isTTY && !machineMode && !values["no-progress"];
  const spinner = new Spinner({ text: "extracting…", env: process.env });
  const spin = () => {
    if (interactive) spinner.start();
  };
  const stopSpin = (final?: string) => spinner.stop(final);

  /** What to do with one extracted item: print info, list formats, print URLs, or download it. */
  const handle = async (info: Info, fields: Record<string, string | number>) => {
    if (values["dump-json"]) process.stdout.write(JSON.stringify(info) + "\n");
    else if (values["list-formats"]) {
      log.tag("info", `Available formats for ${info.id}:`);
      process.stdout.write(listFormats(info) + "\n");
    } else if (values["get-url"]) {
      const chosen = tp.select(info, opts.format);
      if (!chosen) throw new TidepullError(`Requested format is not available: ${opts.format}`);
      for (const f of chosen) process.stdout.write(f.url + "\n");
    } else if (values.simulate) {
      log.tag("info", `${info.title} (${info.formats.length} format(s))`);
    } else if (archive?.has(info)) {
      log.tag("download", `${info.title}: already in the archive, skipping`);
    } else {
      const file = await tp.download(info, { ...opts, fields, signal: ctl.signal });
      archive?.add(info);
      if (values["print-path"]) process.stdout.write(file + "\n");
    }
  };

  try {
    for (const url of urls) {
      try {
        spin();
        const resolved = await tp.resolve(url, { signal: ctl.signal });
        if (isPlaylist(resolved) && (values["dump-json"] || values["list-formats"])) {
          stopSpin(`${resolved.title}: ${resolved.entries.length} item(s)`);
          // listing a playlist needs no request per entry
          if (values["dump-json"]) process.stdout.write(JSON.stringify(resolved) + "\n");
          else {
            log.tag("info", `${resolved.title}: ${resolved.entries.length} item(s)`);
            process.stdout.write(listEntries(resolved) + "\n");
          }
          continue;
        }
        // Worker pool over the item stream: N downloads in flight (N=1 →
        // same sequential behavior as before). Extraction stays sequential
        // so extractors aren't hammered; only the downloads run in parallel.
        const items = resolveItems(tp, resolved, { signal: ctl.signal, items: values["playlist-items"] });
        const iter = items[Symbol.asyncIterator]();
        let exhausted = false;
        let aborted = false;
        let iterError: unknown;
        const nextItem = async () => {
          if (exhausted) return undefined;
          const r = await iter.next();
          if (r.done) { exhausted = true; return undefined; }
          return r.value;
        };
        const runItem = async (item: Awaited<ReturnType<typeof iter.next>>["value"]) => {
          stopSpin();
          try {
            if (item.error) throw item.error;
            await handle(item.info as Info, playlistFields(item));
          } catch (e) {
            if (ctl.signal.aborted) { aborted = true; return; }
            report(e, item.entry?.url ?? url);
          }
        };
        await Promise.all(
          Array.from({ length: parallel }, async () => {
            for (;;) {
              let item: Awaited<ReturnType<typeof nextItem>>;
              try { item = await nextItem(); } catch (e) { iterError ??= e; return; } // rethrown below so spec/resolve errors keep their exit code
              if (item === undefined) return;
              await runItem(item);
            }
          }),
        );
        if (iterError) throw iterError;
        if (aborted || ctl.signal.aborted) throw new TidepullError("interrupted", 130);
      } catch (e) {
        stopSpin();
        if (ctl.signal.aborted) {
          process.stderr.write("\n");
          log.error("Interrupted by user (partial files kept, re-run to resume)");
          if (values["progress-json"]) process.stdout.write(JSON.stringify({ type: "error", message: "interrupted", url }) + "\n");
          code = 130;
          break;
        }
        report(e, url);
      }
    }
  } finally {
    stopSpin();
    process.removeListener("SIGINT", onSigint);
  }
  return code;
}
