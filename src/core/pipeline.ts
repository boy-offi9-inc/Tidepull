import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { downloadDash, downloadHls, downloadHttp, RateLimiter, type Progress } from "./downloader.ts";
import { TidepullError, codedError, errMsg, isTidepullError } from "./errors.ts";
import { findFfmpeg, mergeStreams, remux, extractAudio } from "./ffmpeg.ts";
import { Meter } from "./meter.ts";
import { selectFormats } from "./selector.ts";
import { renderTemplate } from "./template.ts";
import type { Ctx, Format, Info, Playlist } from "./types.ts";

export const DEFAULT_OUTPUT = "%(title)s [%(id)s].%(ext)s";

export interface DownloadOptions {
  /** format selector, default "bv*+ba/b" */
  format: string;
  /** output template. Default: "%(title)s [%(id)s].%(ext)s", or just the title when the id is identical (typical for direct files) */
  output?: string;
  /** base directory */
  paths: string;
  /** resume from .part files */
  resume: boolean;
  overwrite: boolean;
  /** HLS segments fetched in parallel */
  concurrency: number;
  /** container used when merging video+audio */
  mergeFormat: string;
  remuxVideo?: string;
  /** extract the audio track into its own container (mp3, m4a, opus, ogg, flac, wav, best) */
  extractAudio?: string;
  /** ffmpeg binary or its directory (default: search PATH) */
  ffmpeg?: string;
  /** extra request headers for the media downloads */
  headers: Record<string, string>;
  /** abort signal propagated into downloads and ffmpeg post-steps */
  signal?: AbortSignal;
  /** maximum average download speed in bytes per second (applies to each file) */
  limitRate?: number;
  /** extra output-template fields (playlist downloads set playlist, playlist_id, playlist_index, playlist_count) */
  fields?: Record<string, string | number>;
  /** download available subtitle tracks next to the media file (`.lang.vtt`) */
  writeSubs?: boolean;
  /** record live HLS streams (playlist refresh + append) instead of refusing them */
  live?: boolean;
  /** live only: stop recording after this many seconds */
  maxDuration?: number;
  /** live only: stop recording after this many segments */
  maxSegments?: number;
  /** HLS VOD only: clip start in seconds (--from). Whole segments; overlaps included. */
  from?: number;
  /** HLS VOD only: clip end in seconds (--to). Whole segments; overlaps included. */
  to?: number;
}

export const isPlaylist = (x: Info | Playlist): x is Playlist => (x as Playlist).kind === "playlist";

/** Resolves a URL with the first matching extractor: a single item (Info) or a Playlist. */
export async function resolveUrl(rawUrl: string, ctx: Ctx): Promise<Info | Playlist> {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
  } catch {
    throw new TidepullError(`Invalid URL: ${rawUrl}`, 2);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new TidepullError(`Unsupported URL scheme: ${url.protocol}`, 2);
  // All extractors that claim the URL, best (most specific name match) first — if one
  // fails with a coded error the next candidate still gets a shot (resilience).
  const candidates = ctx.extractors.filter((e) => e.suitable(url));
  if (candidates.length === 0) throw codedError("UNSUPPORTED", `No extractor can handle ${url.href}`, "Check the URL, or install a plugin for this site (tidepull plugins)");
  let primaryErr: unknown; // the FIRST (most specific) candidate's error — it understood the URL best
  let lastErr: unknown;
  for (const ex of candidates) {
    ctx.emit({ type: "extract", extractor: ex.name, url: url.href });
    let result: Info | Playlist;
    try {
      result = await ex.extract(url, ctx);
      // An empty result is a candidate failure like any other: let the next
      // candidate try, and let the coded-error precedence logic below report
      // it — an empty playlist from a buggy site plugin must not block the
      // generic extractor or escape as an uncoded error.
      if (isPlaylist(result)) {
        if (!result.entries?.length) throw new TidepullError(`Extractor "${ex.name}" returned an empty playlist`);
      } else if (!result.formats?.length) throw new TidepullError(`Extractor "${ex.name}" returned no formats`);
      return result;
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      if (primaryErr === undefined) primaryErr = e;
      lastErr = e;
      ctx.log.debug(`extractor "${ex.name}" failed: ${e instanceof Error ? e.message : String(e)} — trying next candidate`);
      continue;
    }
  }
  // Report the most specific candidate's error, not the generic fallback's — a site
  // plugin's coded diagnosis (e.g. soundcloud EXTRACTOR_BROKEN) beats generic's
  // "no media found". Only if the primary candidate produced nothing do we surface
  // the last error, and a coded error anywhere wins over a bare one.
  const codedOf = (e: unknown): TidepullError | undefined =>
    isTidepullError(e) && typeof (e as any).code === "string" ? e : undefined;
  // Priority: primary's coded error > last coded error > primary's error > last error.
  const chosen = codedOf(primaryErr) ?? codedOf(lastErr) ?? primaryErr ?? lastErr;
  if (isTidepullError(chosen)) throw chosen;
  throw new TidepullError(`All ${candidates.length} matching extractor(s) failed for ${url.href}: ${errMsg(lastErr)}`);
}

/** Like resolveUrl, but a playlist is an error (callers that need one item). */
export async function extractInfo(rawUrl: string, ctx: Ctx): Promise<Info> {
  const result = await resolveUrl(rawUrl, ctx);
  if (isPlaylist(result)) {
    throw new TidepullError(`${rawUrl} is a playlist (${result.entries.length} items); use resolve() or pullAll() from "playlist" to download its items`);
  }
  return result;
}

/** Drops undefined keys so events serialize cleanly. */
const compact = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const scalars = (o: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v)));

/** Selects formats per opts.format, downloads them, merges/remuxes with ffmpeg if needed. Returns the final file path. */
export async function downloadInfo(info: Info, opts: DownloadOptions, ctx: Ctx): Promise<string> {
  const chosen = selectFormats(opts.format, info.formats);
  if (!chosen) throw new TidepullError(`Requested format is not available: ${opts.format} (try --list-formats)`);
  // A plugin can emit malformed formats; failing late means a full retry
  // backoff before "Unable to reach undefined". Fail fast instead.
  for (const f of chosen) {
    if (typeof f.url !== "string" || !/^https?:/i.test(f.url)) {
      throw new TidepullError(`Format ${f.format_id ?? "?"} has no usable URL (malformed extractor output); pick another with --list-formats`);
    }
  }

  if (opts.writeSubs && !info.subtitles?.length) {
    ctx.log.info("download", "no subtitle tracks are available for this media");
  }

  const ffmpeg = findFfmpeg(opts.ffmpeg);
  const merging = chosen.length > 1;
  if (merging && !ffmpeg) {
    throw new TidepullError(`ffmpeg is required to merge ${chosen.map((f) => f.format_id).join("+")}. Install it, or pick one format (-f b).`);
  }
  if (opts.extractAudio && !ffmpeg) {
    throw new TidepullError("ffmpeg is required for --extract-audio. Install it, or drop -x.");
  }
  // Audio extraction defaults to an audio-only format selector when the caller
  // did not pass --format explicitly; an explicit --format is respected.

  const predictedExt = merging ? opts.mergeFormat : chosen[0].ext;
  const fields = {
    ...scalars(info),
    ...opts.fields,
    ...scalars(chosen[0]),
    format_id: chosen.map((f) => f.format_id).join("+"),
    resolution: chosen[0].height ? `${chosen[0].width ?? "?"}x${chosen[0].height}` : "audio only",
    ext: predictedExt,
  };
  // Default name: just the title when it equals the id (direct files); playlist items get their number in front.
  const defaultName = String(info.title) === String(info.id) ? "%(title)s.%(ext)s" : DEFAULT_OUTPUT;
  const template = opts.output ?? (opts.fields?.playlist_index !== undefined ? `%(playlist_index)02d - ${defaultName}` : defaultName);
  let target = path.resolve(opts.paths, renderTemplate(template, fields));
  await mkdir(path.dirname(target), { recursive: true });

  const exists = await stat(target).then(() => true, () => false);
  if (exists && !opts.overwrite) {
    ctx.log.info("download", `${target} has already been downloaded`);
    return target;
  }

  const base = target.slice(0, target.length - path.extname(target).length);

  const fetchOne = async (f: Format, dest: string): Promise<string> => {
    ctx.emit({ type: "start", format_id: f.format_id, dest });
    const meter = new Meter();
    const t0 = Date.now();
    let last = 0;
    let bytes = 0;
    const onProgress = (p: Progress) => {
      bytes = p.downloaded;
      const speed = meter.push(p.downloaded);
      const now = Date.now();
      if (now - last < 100) return;
      last = now;
      const eta = speed && p.total ? (p.total - p.downloaded) / speed : undefined;
      ctx.emit(compact({ type: "progress" as const, format_id: f.format_id, ...p, speed, eta }));
    };
    const limiter = opts.limitRate ? new RateLimiter(opts.limitRate) : undefined;
    const common = { http: ctx.http, headers: { ...f.http_headers, ...opts.headers }, signal: ctx.signal, limiter, onProgress };
    let ext = f.ext;
    if (opts.from !== undefined || opts.to !== undefined) {
      // a silent full download would be worse than an error
      if (f.protocol !== "hls") throw new TidepullError(`Time-range clipping (--from/--to) is only supported for HLS VOD downloads, not ${f.protocol}`);
    }
    if (f.protocol === "hls") ({ ext } = await downloadHls(f.url, dest, { ...common, concurrency: opts.concurrency, live: opts.live, maxDuration: opts.maxDuration, maxSegments: opts.maxSegments, from: opts.from, to: opts.to }));
    else if (f.protocol === "dash") ({ ext } = await downloadDash(f, dest, { ...common, concurrency: opts.concurrency }));
    else await downloadHttp(f.url, dest, { ...common, resume: opts.resume });
    const seconds = (Date.now() - t0) / 1000;
    const avg = seconds > 0 ? (bytes - (meter.startBytes ?? 0)) / seconds : undefined;
    ctx.emit(compact({ type: "finish" as const, format_id: f.format_id, bytes, seconds, speed: avg }));
    return ext;
  };

  if (!merging) {
    const ext = await fetchOne(chosen[0], target);
    // ext comes from remote format data — keep the rename inside the output
    // directory even if a third-party plugin ever supplies a hostile value.
    if (ext !== path.extname(target).slice(1) && /^[A-Za-z0-9]{1,8}$/.test(ext)) {
      const fixed = `${base}.${ext}`; // the real container can differ from the predicted one (e.g. fMP4 HLS)
      await rename(target, fixed);
      target = fixed;
    }
  } else {
    const tmp: string[] = [];
    try {
      for (const f of chosen.slice(0, 2)) {
        const dest = `${base}.f${f.format_id.replace(/\W+/g, "_")}.${f.ext}`;
        tmp.push(dest);
        await fetchOne(f, dest);
      }
      // video stream first, audio second
      const [v, a] = chosen[0].vcodec !== "none" ? [tmp[0], tmp[1]] : [tmp[1], tmp[0]];
      ctx.emit({ type: "merge", output: target });
      await mergeStreams(ffmpeg!, v, a, target, { signal: opts.signal });
    } catch (e) {
      await rm(target, { force: true });
      throw e;
    } finally {
      await Promise.all(tmp.map((t) => rm(t, { force: true })));
    }
  }

  // Audio extraction: pull the audio track out into its own container. Runs
  // after merge (the merged file carries the audio) or on a single download.
  if (opts.extractAudio) {
    const out = `${base}.${opts.extractAudio === "best" ? "mka" : opts.extractAudio}`;
    ctx.emit({ type: "extract-audio", output: out });
    try {
      await extractAudio(ffmpeg!, target, out, opts.extractAudio, { signal: opts.signal });
    } catch (e) {
      // A failed post-step must not leave junk that the exists-check then
      // reports as "already downloaded" on the next run.
      await rm(target, { force: true }).catch(() => {});
      throw e;
    }
    await rm(target, { force: true });
    target = out;
  }

  if (opts.remuxVideo && path.extname(target).slice(1) !== opts.remuxVideo) {
    if (!ffmpeg) throw new TidepullError("ffmpeg is required for --remux-video");
    const out = `${base}.${opts.remuxVideo}`;
    ctx.emit({ type: "remux", output: out });
    try {
      await remux(ffmpeg, target, out, { signal: opts.signal });
    } catch (e) {
      await rm(target, { force: true }).catch(() => {});
      throw e;
    }
    await rm(target, { force: true });
    target = out;
  }
  if (opts.writeSubs && info.subtitles?.length) {
    // lazy chunk: only pulled in when subtitles are actually requested
    const { downloadHlsSubtitles } = await import("./subtitles.ts");
    const stemBase = target.slice(0, target.length - path.extname(target).length);
    for (const sub of info.subtitles) {
      const dest = `${stemBase}.${sub.lang.replace(/\W+/g, "_")}.vtt`;
      ctx.emit({ type: "start", format_id: `subtitle-${sub.lang}`, dest });
      await downloadHlsSubtitles(sub.url, dest, {
        http: ctx.http, headers: opts.headers, signal: ctx.signal, onProgress: () => {}, concurrency: 1,
      });
      ctx.emit({ type: "finish", format_id: `subtitle-${sub.lang}`, bytes: 0, seconds: 0 });
    }
  }

  return target;
}
