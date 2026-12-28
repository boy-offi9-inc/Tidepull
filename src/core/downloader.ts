import { createDecipheriv } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { TidepullError, codedError, errMsg, httpErrorCode, isTidepullError } from "./errors.ts";
import type { Http } from "./http.ts";
import { isMasterPlaylist, parseMedia, type HlsKey } from "./hls.ts";

export interface Progress {
  downloaded: number;
  total?: number;
  /** total is a guess (HLS: extrapolated from finished segments) */
  estimated?: boolean;
}

/** Caps average throughput at `rate` bytes per second by delaying callers. */
export class RateLimiter {
  private rate: number;
  private start = Date.now();
  private sent = 0;

  constructor(rate: number) {
    this.rate = rate;
  }
  async take(bytes: number, signal?: AbortSignal): Promise<void> {
    this.sent += bytes;
    const wait = this.start + (this.sent / this.rate) * 1000 - Date.now();
    if (wait > 0) await sleep(wait, undefined, { signal });
  }
}

export interface DownloadOpts {
  http: Http;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  limiter?: RateLimiter;
  onProgress: (p: Progress) => void;
}

/** Plain HTTP download. Resumes from `<dest>.part` with Range requests. */
export async function downloadHttp(url: string, dest: string, o: DownloadOpts & { resume: boolean }): Promise<void> {
  const part = dest + ".part";
  let offset = 0;
  if (o.resume) offset = await stat(part).then((s) => s.size, () => 0);

  const headers: Record<string, string> = { "Accept-Encoding": "identity", ...o.headers };
  if (offset > 0) headers.Range = `bytes=${offset}-`;
  const res = await o.http.request(url, { headers, signal: o.signal });

  if (res.status === 416) {
    // Range not satisfiable: the .part is either complete or stale.
    await res.body?.cancel();
    const total = /\*\/(\d+)/.exec(res.headers.get("content-range") ?? "")?.[1];
    if (total && Number(total) === offset) {
      await rename(part, dest);
      return;
    }
    await rm(part, { force: true });
    return downloadHttp(url, dest, { ...o, resume: false });
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw codedError(httpErrorCode(res.status), `HTTP ${res.status} ${res.statusText} for ${url}`);
  }
  if (!res.body) throw codedError("UPSTREAM_FAILED", `Empty response body for ${url}`);

  let append = false;
  let total: number | undefined;
  if (res.status === 206 && offset > 0) {
    const m = /bytes (\d+)-\d+\/(\d+)/.exec(res.headers.get("content-range") ?? "");
    if (m) {
      const start = Number(m[1]);
      if (start === offset) {
        append = true;
        total = Number(m[2]);
      } else if (start === 0) {
        // Server ignored our Range and sent the whole resource: restart cleanly.
        offset = 0;
        append = false;
        total = Number(m[2]);
      } else {
        throw codedError("UPSTREAM_FAILED", `Resume mismatch: asked for byte ${offset}, server sent from ${start}; refusing to append corrupt data`);
      }
    } else {
      // 206 without a parsable Content-Range: we cannot know which byte the
      // body starts at, so appending would corrupt the file on any server that
      // ignores Range while answering 206. Restart cleanly.
      offset = 0;
      append = false;
      total = undefined;
    }
  } else {
    offset = 0; // no usable Range response: start over
    const cl = res.headers.get("content-length");
    total = cl ? Number(cl) : undefined;
  }

  let done = offset;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      done += chunk.length;
      o.onProgress({ downloaded: done, total });
      cb(null, chunk);
    },
  });
  const limiter = o.limiter;
  const throttle = new Transform({
    async transform(chunk: Buffer, _enc, cb) {
      try {
        await limiter?.take(chunk.length, o.signal);
        cb(null, chunk);
      } catch (e) {
        cb(e as Error);
      }
    },
  });
  await pipeline(
    Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>),
    throttle,
    counter,
    createWriteStream(part, { flags: append ? "a" : "w" }),
    { signal: o.signal },
  );
  if (total !== undefined && done !== total) {
    // .part is kept on purpose — this is resumable, not fatal data loss.
    throw codedError("UPSTREAM_FAILED", `Incomplete download (${done}/${total} bytes)`, "Re-run the same command to resume from where it stopped");
  }
  await rename(part, dest);
}

/** A fragment to fetch. HLS segments and DASH fragments both reduce to this. */
export interface SegmentRef {
  url: string;
  seq: number;
  key?: HlsKey;
  /** init segment (fMP4); written whenever it changes */
  map?: string;
  /** byte range within `url` (HLS EXT-X-BYTERANGE) */
  range?: { start: number; length: number };
  /** byte range within the init segment */
  mapRange?: { start: number; length: number };
}

export interface HlsOpts extends DownloadOpts {
  concurrency: number;
  /** record a live playlist instead of refusing it (see downloadHlsLive) */
  live?: boolean;
  /** live only: stop after this many recorded seconds */
  maxDuration?: number;
  /** live only: stop after this many segments */
  maxSegments?: number;
  /** live only: playlist refresh interval in ms (default: half the target duration, clamped 1-10s) */
  refreshMs?: number;
  /** VOD only: start of the time range to clip, in seconds (see sliceByDuration) */
  from?: number;
  /** VOD only: end of the time range to clip, in seconds (see sliceByDuration) */
  to?: number;
}

/**
 * Selects the segments overlapping [from, to) by cumulative EXTINF duration.
 * Whole segments only: a segment is included when `segStart < to && segEnd > from`,
 * so the clip may start or end slightly outside the requested window. Cuts inside
 * a segment need ffmpeg re-encoding and stay out of scope.
 */
export function sliceByDuration(segments: Array<SegmentRef & { duration?: number }>, from = 0, to = Infinity): SegmentRef[] {
  if (from >= to) throw new TidepullError(`--from (${from}) must be smaller than --to (${to})`);
  const out: SegmentRef[] = [];
  let start = 0;
  for (const s of segments) {
    const dur = s.duration || 0;
    if (start < to && start + dur > from) out.push(s);
    start += dur;
    if (start >= to) break;
  }
  if (!out.length) {
    throw new TidepullError(
      from > 0
        ? `--from/--to matched no segments (no EXTINF durations, or [${from}, ${to})s is outside the playlist)`
        : `--to (${to})s is at or before the start of the playlist`,
    );
  }
  return out;
}

/** Opened `<dest>.part` stream plus promise-returning write/finish helpers (VOD + live recording). */
function partWriter(dest: string) {
  const out = createWriteStream(`${dest}.part`);
  const write = (b: Buffer) => new Promise<void>((res, rej) => out.write(b, (e) => (e ? rej(e) : res())));
  const finish = () => new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
  return { out, write, finish };
}

/** Shared per-download segment fetch/decrypt closures (VOD + live recording). */
export function makeSegmentFetcher(o: HlsOpts) {
  const keyCache = new Map<string, Promise<Buffer>>();
  /** Drops cached HLS keys — called between live-playlist refreshes so a key
   * rotation behind a stable URI is picked up instead of failing CBC padding. */
  const clearKeyCache = () => keyCache.clear();
  const getKey = (uri: string) => {
    let p = keyCache.get(uri);
    if (!p) {
      p = o.http.request(uri, { headers: o.headers, signal: o.signal }).then(async (r) => {
        if (!r.ok) throw codedError(httpErrorCode(r.status), `HTTP ${r.status} fetching HLS key`);
        return Buffer.from(await r.arrayBuffer());
      });
      keyCache.set(uri, p);
      // A rejected promise must not stay cached — it would poison every later
      // segment needing that key (same failure mode as poisoned dedupe caches).
      p.catch(() => keyCache.delete(uri));
    }
    return p;
  };

  const fetchBuf = async (u: string, range?: { start: number; length: number }): Promise<Buffer> => {
    const headers: Record<string, string> = { ...o.headers };
    if (range) headers.Range = `bytes=${range.start}-${range.start + range.length - 1}`;
    const r = await o.http.request(u, { headers, signal: o.signal });
    if (!r.ok) {
      await r.body?.cancel();
      throw codedError(httpErrorCode(r.status), `HTTP ${r.status} for segment ${u}`);
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (range && buf.length !== range.length) {
      throw new TidepullError(`Segment byte range mismatch for ${u}: expected ${range.length} bytes, got ${buf.length}`);
    }
    return buf;
  };

  const fetchSeg = async (seg: SegmentRef): Promise<Buffer> => {
    let buf = await fetchBuf(seg.url, seg.range);
    if (seg.key) {
      const key = await getKey(seg.key.uri);
      let iv = seg.key.iv;
      if (!iv) {
        iv = Buffer.alloc(16); // default IV = segment sequence number, big-endian
        iv.writeUInt32BE(seg.seq >>> 0, 12);
      }
      const d = createDecipheriv("aes-128-cbc", key, iv);
      buf = Buffer.concat([d.update(buf), d.final()]);
    }
    return buf;
  };

  return { fetchBuf, fetchSeg, clearKeyCache };
}

/** Fetches fragments in parallel, writes them in order (bounded memory), decrypts AES-128. Returns the container ext. */
export async function downloadSegments(segments: SegmentRef[], dest: string, o: HlsOpts): Promise<{ ext: "ts" | "mp4"; bytes: number }> {
  if (!segments.length) throw new TidepullError("No segments to download");
  const { fetchBuf, fetchSeg } = makeSegmentFetcher(o);
  const { out, write, finish } = partWriter(dest);
  const n = segments.length;
  const inflight: Array<Promise<Buffer> | undefined> = new Array(n);
  const start = (i: number) => {
    inflight[i] = fetchSeg(segments[i]);
    inflight[i]!.catch(() => {}); // handled when awaited in order
  };

  let ext: "ts" | "mp4" = "ts";
  let lastMap: string | undefined;
  let bytes = 0;
  try {
    let next = Math.min(Math.max(1, o.concurrency ?? 4), n);
    for (let i = 0; i < next; i++) start(i);
    for (let i = 0; i < n; i++) {
      o.signal?.throwIfAborted();
      const buf = await inflight[i]!;
      inflight[i] = undefined;
      const map = segments[i].map;
      if (map && map !== lastMap) {
        const init = await fetchBuf(map, segments[i].mapRange);
        await write(init);
        bytes += init.length;
        lastMap = map;
        ext = "mp4";
      }
      await o.limiter?.take(buf.length, o.signal);
      await write(buf);
      bytes += buf.length;
      if (next < n) start(next++);
      o.onProgress({ downloaded: bytes, total: Math.round((bytes / (i + 1)) * n), estimated: i + 1 < n });
    }
    await finish();
  } catch (e) {
    out.destroy();
    if (o.signal?.aborted) {
      // The CLI promises "partial files kept" on Ctrl-C — keep the .part here
      // too (HLS VOD cannot resume from it, but it is the user's recorded
      // bytes; deleting them contradicts the message).
      throw e;
    }
    await rm(`${dest}.part`, { force: true });
    throw e;
  }
  await rename(`${dest}.part`, dest);
  return { ext, bytes };
}

/** HLS VOD: parse the media playlist, clip the requested time range, hand the segments to the shared engine. */
export async function downloadHls(url: string, dest: string, o: HlsOpts): Promise<{ ext: "ts" | "mp4" }> {
  const { text, finalUrl } = await o.http.text(url, { headers: o.headers, signal: o.signal });
  if (isMasterPlaylist(text)) throw new TidepullError("Expected a media playlist, got a master playlist");
  const media = parseMedia(text, finalUrl);
  if (!media.endList) {
    if (o.from !== undefined || o.to !== undefined) throw new TidepullError("Time-range clipping (--from/--to) only works on VOD playlists");
    if (!o.live) throw new TidepullError("Live HLS streams are not supported yet; pass live: true to record them");
    return downloadHlsLive(url, dest, o);
  }
  const segments = o.from !== undefined || o.to !== undefined
    ? sliceByDuration(media.segments, o.from ?? 0, o.to ?? Infinity)
    : media.segments;
  return downloadSegments(segments, dest, o);
}

export interface LiveResult {
  ext: "ts" | "mp4";
  /** media segments recorded (init segments not counted) */
  segments: number;
  /** recorded media duration in seconds, summed from EXTINF */
  duration: number;
  bytes: number;
  /** segments that slid out of the sliding window before they could be fetched (a live recording with gaps > 0 is incomplete) */
  gaps: number;
}

/**
 * Live HLS recorder: refreshes the playlist on a timer, appends new segments
 * (matched by media sequence number) in order, decrypts AES-128 and writes
 * fMP4 init segments when the EXT-X-MAP changes. Zero dependencies.
 *
 * Stops when the playlist gains EXT-X-ENDLIST, or after `maxDuration` seconds
 * / `maxSegments` segments, or when the signal aborts - abort is a graceful
 * stop: the bytes already recorded are finalized, not deleted.
 */
export async function downloadHlsLive(url: string, dest: string, o: HlsOpts): Promise<LiveResult> {
  if (o.from !== undefined || o.to !== undefined) throw new TidepullError("Time-range clipping (--from/--to) only works on VOD playlists");
  const first = await o.http.text(url, { headers: o.headers, signal: o.signal });
  if (isMasterPlaylist(first.text)) throw new TidepullError("Expected a media playlist, got a master playlist");
  let current = parseMedia(first.text, first.finalUrl);
  // Sessionized manifest URLs: refresh the URL the first fetch actually landed
  // on, not the original — re-following a redirect can mint a fresh session
  // whose window has already dropped segments we haven't recorded yet.
  const baseUrl = first.finalUrl ?? url;
  if (current.endList) {
    // the stream ended before we started: record what is left as a VOD
    const { ext, bytes } = await downloadSegments(current.segments, dest, o);
    return { ext, segments: current.segments.length, duration: current.segments.reduce((a, s) => a + s.duration, 0), bytes, gaps: 0 };
  }

  const { fetchBuf, fetchSeg, clearKeyCache } = makeSegmentFetcher(o);
  const { out, write, finish } = partWriter(dest);

  let lastSeq = -1; // media sequence of the last written segment (dedupes across refreshes)
  let firstSeq = current.segments[0]?.seq ?? -1; // media sequence where the current window starts
  let lastMap: string | undefined;
  let ext: "ts" | "mp4" = "ts";
  let bytes = 0;
  let duration = 0;
  let count = 0;
  let gaps = 0;
  const reached = () =>
    (o.maxSegments !== undefined && count >= o.maxSegments) ||
    (o.maxDuration !== undefined && duration >= o.maxDuration);

  try {
    while (true) {
      o.signal?.throwIfAborted();
      for (const seg of current.segments) {
        if (seg.seq <= lastSeq || reached()) continue;
        // Sliding-window gap detection: a sequence number past lastSeq+1 means
        // segments expired off the playlist before they could be fetched —
        // count them so callers can tell an incomplete recording from a clean one.
        if (lastSeq >= 0 && seg.seq > lastSeq + 1) gaps += seg.seq - lastSeq - 1;
        if (seg.map && seg.map !== lastMap) {
          const init = await fetchBuf(seg.map, seg.mapRange);
          await write(init);
          bytes += init.length;
          lastMap = seg.map;
          ext = "mp4";
        }
        const buf = await fetchSeg(seg);
        await o.limiter?.take(buf.length, o.signal);
        await write(buf);
        bytes += buf.length;
        duration += seg.duration;
        count++;
        lastSeq = seg.seq;
        o.onProgress({ downloaded: bytes });
      }
      if (reached() || current.endList) break;
      const durations = current.segments.map((s) => s.duration).filter((d) => d > 0);
      const target = durations.length ? Math.min(...durations) : 6;
      const wait = o.refreshMs ?? Math.max(1000, Math.min(10000, target * 500));
      await sleep(wait, undefined, { signal: o.signal });
      const next = await o.http.text(baseUrl, { headers: o.headers, signal: o.signal });
      current = parseMedia(next.text, next.finalUrl);
      // Encoder restart: MEDIA-SEQUENCE dropped BELOW the previous refresh's
      // window start. Comparing against the window start (not lastSeq) is the
      // discriminator: a normal sliding window can legally start below the
      // last recorded segment when the recorder runs ahead, but a restart
      // always rewinds the window itself.
      const s0 = current.segments[0]?.seq;
      if (s0 !== undefined && firstSeq >= 0 && s0 < firstSeq) {
        lastSeq = -1;
        lastMap = undefined; // a restarted encoder re-sends its init segment
      }
      firstSeq = s0 ?? firstSeq;
      clearKeyCache(); // pick up key rotations behind a stable URI
    }
    await finish();
  } catch (e) {
    if (o.signal?.aborted) {
      // graceful stop: keep what was recorded so far
      try { await finish(); } catch { /* already closed or mid-write; flush what we have */ }
      await rename(`${dest}.part`, dest);
      return { ext, segments: count, duration, bytes, gaps };
    }
    out.destroy();
    // A refresh/fetch failure must not delete the recorded bytes (abort already
    // keeps them); the .part stays on disk — note live recordings cannot resume
    // mid-stream (the part file is truncated on the next run), so the remedy
    // says so honestly instead of promising a resume that does not exist.
    if (isTidepullError(e) && e.code) {
      e.remedy ??= `The bytes recorded so far are kept in ${dest}.part — live recordings cannot resume mid-stream; re-running the command records a fresh take from the live edge`;
      throw e;
    }
    throw codedError("UPSTREAM_FAILED", `Live recording interrupted: ${errMsg(e)}`,
      `The bytes recorded so far are kept in ${dest}.part — live recordings cannot resume mid-stream; re-running the command records a fresh take from the live edge`);
  }
  await rename(`${dest}.part`, dest);
  return { ext, segments: count, duration, bytes, gaps };
}

/** DASH: fragments were already expanded by the extractor (format.init + format.fragments). */
export function downloadDash(f: { init?: string; fragments?: string[] }, dest: string, o: HlsOpts): Promise<{ ext: "ts" | "mp4" }> {
  if (!f.fragments?.length) throw new TidepullError("DASH format has no fragments");
  return downloadSegments(f.fragments.map((url, seq) => ({ url, seq, map: f.init })), dest, o);
}
