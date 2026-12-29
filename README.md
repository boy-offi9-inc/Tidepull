<p align="center">
  <img src="docs/assets/logo.svg" alt="tidepull logo" width="88" height="88">
</p>

[![npm version](https://img.shields.io/npm/v/@boy-offi9-inc/tidepull)](https://www.npmjs.com/package/@boy-offi9-inc/tidepull)
[![npm downloads/month](https://img.shields.io/npm/dm/@boy-offi9-inc/tidepull)](https://www.npmjs.com/package/@boy-offi9-inc/tidepull)
[![CI](https://github.com/boy-offi9-inc/Tidepull/actions/workflows/ci.yml/badge.svg)](https://github.com/boy-offi9-inc/Tidepull/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-%3E%3D22.18-339933)
![dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6)

# tidepull

A minimal, from-scratch media downloader **library** (and CLI) for Node. Minimal by design: a 68.9 KB minified core with no runtime dependencies (~19 KB gzip), fully typed, no terminal code in the core. Everything that isn't needed by every user is opt-in.

## Install

```bash
npm i @boy-offi9-inc/tidepull        # as a library
npx @boy-offi9-inc/tidepull -F <url>   # or run the CLI without installing
npm i -g @boy-offi9-inc/tidepull     # installs the `tidepull` command
```

Published under the `@boy-offi9-inc` npm scope; the command it installs is `tidepull`.

Requires Node >= 22.18. ffmpeg is optional (only needed to merge video+audio or remux).

## Use

```ts
import { createTidepull } from "@boy-offi9-inc/tidepull";

const g = createTidepull();
g.on((e) => e.type === "progress" && console.log(e.downloaded, e.total, e.speed));

const info = await g.extract("https://example.com/stream/master.m3u8");
const [video, audio] = g.select(info, "bv*[height<=720]+ba/b") ?? [];   // pure, no network
const file = await g.download(info, { format: "bv*[height<=720]+ba/b", paths: "./out" });
```

Cancel anything with an `AbortSignal`; partial `.part` files are kept so the next run resumes:

```ts
const ctl = new AbortController();
setTimeout(() => ctl.abort(), 5000);
await g.pull(url, { signal: ctl.signal });        // rejects with name === "AbortError"
```

Cap the speed with `limitRate` (bytes per second, applied to each file): `g.download(info, { limitRate: 1_000_000 })`.

### Playlists and feeds

RSS/Atom feeds with audio or video enclosures and `.m3u` files are playlists. Enable them with the opt-in `feeds` plugin and download every item with `pullAll`:

```ts
import feeds from "@boy-offi9-inc/tidepull/feeds";
import { pullAll } from "@boy-offi9-inc/tidepull/playlist";

const g = createTidepull({ plugins: [feeds] });
const files = await pullAll(g, "https://example.com/podcast.rss", { items: "1-3,7", paths: "./out" });
// "01 - Episode title.mp3", "02 - ...": the number and the title come from the playlist
```

`g.resolve(url)` returns an `Info` or a `Playlist` (`isPlaylist(x)` tells you which). `g.extract(url)` still returns a single `Info` and refuses a playlist with a clear error. A failing item is thrown by default; pass `onError` to report it and continue. Template fields for playlist items: `%(playlist)s`, `%(playlist_index)02d`, `%(playlist_count)s`, `%(playlist_id)s`. To download several items at once, pass `concurrency` (an integer ≥ 1, default 1); only the downloads run in parallel — items are still extracted in order and the returned files keep item order.

## Example
```console
$ tidepull -F URL            # list formats
ID        EXT  RESOLUTION  FPS  |  SIZE  TBR    PROTO  |  VCODEC   ACODEC   NOTE
hls-600   ts   640x360          |        600k   hls    |  unknown  unknown
hls-1200  ts   1280x720         |        1200k  hls    |  unknown  unknown

$ tidepull URL -P ~/Videos
[download] Destination: ~/Videos/master.ts
[download] 100% of 439.45KiB in 00:00
[done] ~/Videos/master.ts
```

## API (everything else is internal)
| Export | Purpose |
|---|---|
| `createTidepull(opts?)` → `Tidepull` | `.extract(url)`, `.resolve(url)`, `.select(info, selector)`, `.download(info, opts)`, `.pull(url, opts)`, `.on(listener)`, `.use(plugin)`, `.extractors` |
| `definePlugin`, `PLUGIN_API_VERSION` | write extractor plugins |
| `@boy-offi9-inc/tidepull/dash` *(opt-in)* | DASH VOD: `createTidepull({ plugins: [dash] })` |
| `@boy-offi9-inc/tidepull/loader` *(opt-in)* | `loadPlugins(paths)` / `loadPlugin(file)`: load plugins from disk |
| `@boy-offi9-inc/tidepull/cookies` *(opt-in)* | `parseCookies`, `loadCookieFile`, `cookieJar`: `createTidepull({ http: { cookies: cookieJar(cookies) } })` |
| `@boy-offi9-inc/tidepull/feeds` *(opt-in)* | RSS/Atom feeds and `.m3u` files as playlists: `createTidepull({ plugins: [feeds] })`; also `parseFeed`, `parseM3u` |
| `@boy-offi9-inc/tidepull/playlist` *(opt-in)* | `pullAll`, `resolveItems`, `parseItems`, `playlistFields` |
| `selectFormats`, `renderTemplate`, `parseHlsMaster/Media` | the building blocks, usable standalone |
| `Http`, `TidepullError` | redirect-safe, header-scoped HTTP client; error type |
| types | `Info`, `Format`, `Extractor`, `TidepullEvent`, `DownloadOptions`, `TidepullPlugin`, ... |

### Events (plain JSON, for GUIs/IPC)
`extract` · `start` · `progress {downloaded,total,estimated,speed,eta}` · `finish` · `merge` · `remux` · `done {file}` · `log {level,tag,message}` · `error`

CLI: `tidepull --progress-json URL` prints the same events as NDJSON on stdout.

## Plugins (fix a site without waiting for a release)
```ts
// ~/.config/tidepull/plugins/mysite.ts   (or --plugin ./mysite.ts, or g.use(...))
import { definePlugin } from "@boy-offi9-inc/tidepull";
export default definePlugin({
  name: "mysite", apiVersion: 1,
  extractors: [{
    name: "mysite",
    suitable: (u) => u.hostname === "mysite.example",
    async extract(u, ctx) { /* ctx.http is redirect-safe + cancellable */ return { id, title, extractor: "mysite", webpage_url: u.href, formats: [...] }; },
  }],
});
```
`tidepull plugin install <npm-package>` npm-installs a plugin package and drops it into the plugin dir for you (`plugin list` / `plugin remove` too) — updates are still notice-only, never auto-installed. Plugins run before built-ins; the generic fallback is always last. From disk: `import { loadPlugins } from "@boy-offi9-inc/tidepull/loader"` (the CLI does this for you, and bundles DASH). Plugins may declare `version` and `npmPackage`; the CLI then checks npm (24h cache, `TIDEPULL_NO_UPDATE_CHECK=1` to disable) and highlights available plugin upgrades next to the core one. A plugin targeting a different `apiVersion` is refused with a clear message instead of failing mysteriously. **Plugins execute with your privileges. Only load code you trust.** See `src/extractors/_template.ts`.

Ready-made site plugins live in the public [boy-offi9-inc/tidepull-plugins](https://github.com/boy-offi9-inc/tidepull-plugins) repo; its `docs/PLUGINS.md` is the contract a plugin must satisfy (naming, `apiVersion`, what an extractor may touch, how it is reviewed) before it can be loaded there.

Ready-made plugins today: [`@boy-offi9-inc/tidepull-plugin-example`](https://github.com/boy-offi9-inc/tidepull-plugins/tree/main/plugins/example) (og:video / og:audio metas) and [`@boy-offi9-inc/tidepull-plugin-soundcloud`](https://github.com/boy-offi9-inc/tidepull-plugins/tree/main/plugins/soundcloud) (public SoundCloud tracks).

### Ecosystem

| Repo | Package | What it is |
|---|---|---|
| [Tidepull](https://github.com/boy-offi9-inc/Tidepull) (here) | `@boy-offi9-inc/tidepull` | the core: extract, select, download — zero dependencies |
| [tidepull-plugins](https://github.com/boy-offi9-inc/tidepull-plugins) | `@boy-offi9-inc/tidepull-plugin-*` | site plugins and the authoring template, contract in its `docs/PLUGINS.md` |
| [reqkit](https://github.com/boy-offi9-inc/reqkit) | — | transport/resilience helpers for plugin authors (planned) |

An extractor may instead return a `Playlist` (`{ kind: "playlist", id, title, extractor, webpage_url, entries: [{ url, title? }] }`) for a page that lists several items; each entry is then extracted on its own by the same extractors.

## CLI
```bash
tidepull -F URL                                    # list formats
tidepull -f "bv*[height<=720]+ba/b" URL            # select + merge (needs ffmpeg)
tidepull -o "%(title).60s [%(id)s].%(ext)s" -P ~/Videos URL
tidepull -j URL | jq .formats                      # data on stdout, logs on stderr
tidepull -a urls.txt --download-archive done.txt   # batch input; skip what you already downloaded
tidepull --limit-rate 1M URL                       # cap the speed (500K, 1.5M, ...)
tidepull --cookies cookies.txt URL                 # use your own logged-in session
tidepull https://example.com/podcast.rss -P ~/Music   # every item of a feed or .m3u playlist
tidepull --playlist-items 1-3,7 URL                # only some items (-F lists a playlist's entries)
tidepull --parallel 4 URL                          # download N playlist/multi-URL items concurrently
tidepull plugin install @boy-offi9-inc/tidepull-plugin-youtube   # install a site plugin from npm
tidepull plugin list                               # what is installed (name + version)
tidepull plugin update                             # reinstall installed plugins at their latest version
tidepull plugin lint ~/.config/tidepull/plugins    # validate plugin files
tidepull plugin init mysite                        # write a plugin scaffold to start a new one
tidepull plugin remove tidepull-plugin-youtube.ts  # uninstall one plugin file
tidepull doctor                                    # core/node/ffmpeg/plugin versions in one shot
```

**Cookies.** `--cookies FILE` reads a Netscape `cookies.txt` (the format browser extensions export). Each cookie is sent only to the host, path and scheme it was issued for. Keep the file private (`chmod 600`); you get a warning if other users can read it.

**Playlists.** A feed or `.m3u` URL downloads every item; `--playlist-items 1-3,7,10-` chooses some. Items are numbered in the file name (`01 - Title.mp3`). A failing item is reported and the rest continue (exit code 1). `-j` prints the playlist as one JSON object and `-F` lists its entries, without downloading. `--parallel N` downloads N items concurrently (extraction stays sequential so site plugins aren't hammered; only the downloads run in parallel, 1–16).

**Batch and archive.** `-a FILE` reads one URL per line (`#` starts a comment, `-` reads stdin). `--download-archive FILE` records each finished item and skips it on later runs.

**Config file.** Defaults go in `~/.config/tidepull/config` (or `--config-location FILE`): one or more options per line, `#` for comments, for example `-P ~/Videos` and `--limit-rate 2M`. Options on the command line win; `--no-config` ignores the file.

**Plugins on the command line.** `tidepull plugin install <pkg>` npm-installs a plugin and drops its entry file into the plugin dir; `plugin list` shows what is installed, `plugin update` reinstalls installed plugins at their latest npm version, `plugin remove FILE` deletes one, `plugin lint FILE` validates plugin files, and `plugin init NAME` writes a runnable plugin scaffold to start a new one. Explicit and user-triggered only — Tidepull never installs anything on its own. On startup the CLI checks npm (cached 24h, `TIDEPULL_NO_UPDATE_CHECK=1` to disable) and flags a stale core or plugin; the banner names the detected plugins, and two plugins claiming the same name warn and keep the first-loaded one.

### Terminal themes

The CLI colors its output from a named theme. `--theme NAME` picks one for that run; `TIDEPULL_THEME` sets the default in your environment or config file. The flag wins over the variable.

| Theme | Look | Progress glyph |
|---|---|---|
| `tide` (default) | cyan tags, green success, the house look | `▓` |
| `mono` | no color, bold labels only (for pipes, CI logs, e-ink) | `#` |
| `high-contrast` | bright, heavy colors and bold labels for low-vision use | `█` |
| `amber` | retro CRT amber on dark | `▓` |

```bash
tidepull --theme amber -F URL
TIDEPULL_THEME=high-contrast tidepull URL      # --theme still wins if you also pass it
```

A theme only decides *which* codes are emitted: `--no-color`, `NO_COLOR` and a non-TTY stderr still strip every escape sequence, so redirected output and CI logs stay plain text.

On an interactive terminal the CLI shows the wave wordmark banner while a download is queued (width-tiered so it stays readable on narrow or mobile fonts), with version and detected plugins underneath; a bare call adds the quick-start commands and one status line (ffmpeg found or not, plugin count, plugin dir). `--help`, `--version`, quiet, JSON, `-g`, simulate and non-TTY modes show neither banner nor spinner, so piped and one-off output stays data-only.

From a clone, `node src/cli.ts <args>` runs the TypeScript source directly (Node >= 22.18); `npm run build` emits JS + `.d.ts`.

## Capabilities and limits

**What Tidepull does**
- Downloads direct media files, HLS (VOD, AES-128) and DASH (VOD) streams, and pages that embed them
- Resumes interrupted downloads, caps speed, retries with backoff and cancels cleanly
- Downloads RSS/Atom feeds (audio and video enclosures) and `.m3u` files as playlists, with item selection and numbered file names
- Merges separate video and audio, or remuxes, with ffmpeg
- Selects formats (`bv*[height<=720]+ba/b`) and names files from templates
- Uses your own cookies (`--cookies`) and headers, sending them only to the hosts they belong to
- Works as a CLI or a typed library with JSON events; support for a specific site is added through plugins

**What it does not do**
- No site-specific extractors are built in. Platforms such as YouTube hide their media behind scripts and tokens and need a plugin
- No DRM: protected streams (Widevine, PlayReady, FairPlay, encrypted DASH) are not supported and will not be
- No circumvention: it cannot get past logins, paywalls or geo-blocks. With `--cookies` it only fetches what your own session can already see
- SAMPLE-AES is refused with a clear error (sample-level encryption; full-segment AES-128 is supported), playlists from video sites (they need a plugin), a proxy option
- Response cookies (`Set-Cookie`) are kept in an in-memory, per-host session jar for the life of the process (never written to disk); `--cookies` file cookies are read-only

### Details
| Area | Behavior |
|---|---|
| Direct files | resumable (`.part` + `Range`), retries with backoff |
| HLS VOD | master + media playlists, parallel segments written in order, AES-128 (explicit/default IV; SAMPLE-AES is refused), fMP4 init maps, `EXT-X-BYTERANGE` segments and ranged init maps, separate audio renditions, `SUBTITLES` renditions with `--write-subs` (WebVTT segments joined into one `.vtt` per language; fMP4/WVTT segment playlists are converted to `.vtt` with absolute timestamps), time-range clipping with `--from SEC` / `--to SEC` (whole segments, partial overlaps included; DASH and live playlists are not clippable) |
| HLS live (`--live`) | playlist refresh + append by media sequence, stops on `EXT-X-ENDLIST` / `--max-duration SEC` / `--max-segments N` / Ctrl-C (Ctrl-C keeps what was captured); AES-128 + fMP4 init maps supported mid-stream |
| DASH VOD (`.mpd`), opt-in via `@boy-offi9-inc/tidepull/dash` (built into the CLI) | `SegmentTemplate` (`$Number%05d$`, `$Time$`, timelines, durations), `SegmentList`, single-file `SegmentBase`, nested `BaseURL`; multiple `Period`s merged by representation (fragments concatenated in order, init from the first period); encrypted (`ContentProtection`) representations are skipped, never decrypted |
| Generic page extractor | `og:video`, `<video>/<source>`, bare media URLs in HTML/JSON |
| Format selector | `b bv bv* ba ba* w wv wa`, `+` merge, `/` fallback, `()` groups, `[height<=720]` `[filesize<?50M]` `[ext=mp4]` |
| Output templates | `%(title)s`, `%(x\|default)s`, `%(title).50s`, `%(n)02d`, sanitized |
| Playlists | RSS 2.0/1.0 and Atom feeds (`<enclosure>`, Atom enclosure links, Media RSS) and `.m3u` files; opt-in via `/feeds` (built into the CLI); entries are extracted one by one, in order |
| Cookies | Netscape `cookies.txt`; matched by domain, path, `Secure` and expiry; re-evaluated on every redirect hop |
| CLI conveniences | `-a` batch input, `--download-archive`, `--limit-rate`, `--parallel`, `--config-location`, `plugin install/list/update/remove/lint/init`, `doctor` (environment report) |
| Merge / remux | ffmpeg |
| Audio extraction | `-x` pulls the audio track into its own container with ffmpeg (`--audio-format`: mp3, m4a, opus, ogg, flac, wav, `best`); with no explicit `--format` the selector defaults to `ba/b` |

## Footprint (enforced in CI)
The core does only what every user needs: extract → select → download, events, cancellation. Everything else is a plugin or an opt-in subpath.

| Import | Files | Raw | Gzip |
|---|---|---|---|
| `@boy-offi9-inc/tidepull` (core: direct, HLS, generic page, selector, templates, resume, merge, audio extraction, playlists contract, error codes) | 19 | 68.9 KB | 19.0 KB |
| `@boy-offi9-inc/tidepull/dash` (adds XML + MPD parsing) | 6 | 16.7 KB | 5.1 KB |
| `@boy-offi9-inc/tidepull/feeds` (RSS/Atom + .m3u; shares the XML parser with dash) | 5 | 9.2 KB | 3.3 KB |
| `@boy-offi9-inc/tidepull/playlist` (`pullAll`, item selection; pulls in the core) | 9 | 45.5 KB | 12.4 KB |
| `@boy-offi9-inc/tidepull/cookies` (cookies.txt) | 2 | 3.8 KB | 1.5 KB |
| `@boy-offi9-inc/tidepull/loader` (plugins from disk) | 3 | 5.9 KB | 2.1 KB |

Numbers are what `node scripts/size.mjs dist/<entry>.js` reports for each subpath entry (all files statically reachable from that entry, shared modules counted once per row).

`npm run size` fails the build if the core grows past its budget. CLI and terminal UI are not part of `import "@boy-offi9-inc/tidepull"`.

## Security model
- **No shell, ever.** ffmpeg is spawned with argv arrays. There is deliberately no `--exec` and no `--netrc-cmd`-style hook; the command-injection CVEs in this space came from exactly those features.
- **Redirect-safe HTTP.** Redirects are followed manually and headers are recomputed on every hop: secrets and per-request headers stay with their own host, non-http(s) targets are refused, loops are capped.
- **Origin-scoped secrets.** Custom headers like `Authorization`, `Cookie` or API tokens (`--header` / `http.headers`) are sent only to the origins you pass to `extract()`/`pull()`, plus any `--header-host` / `http.headerHosts` patterns (`cdn.example.com`, `*.example.com`). `Referer`, `Origin`, `Accept*`, `User-Agent` and `Range` are never treated as secret. Using one `Tidepull` instance for several sites trusts all of them, so use one instance per credential. The low-level `Http` class (without `headerHosts`) sends headers to each request's start origin only.
- **Per-host cookies.** `--cookies` sends each cookie only to the host, path and scheme it was issued for (`Secure` cookies never go over http). A cookie with a single-label domain such as `.com` is treated as host-only. Cookie values are never logged and never appear in `-j` output.
- **Untrusted playlist entries.** URLs found inside a feed or playlist are extracted with `trust: false`, so secret headers (`--header`) are never sent to hosts a feed names. Only the URL you gave is trusted.
- Output filenames are built from sanitized fields only. Only `http(s)` URLs are accepted.

## Legal
Only download content you own or are permitted to download; you're responsible for complying with site terms and local law. MIT licensed.
