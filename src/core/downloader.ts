import { createDecipheriv } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { TidepullError } from "./errors.ts";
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
    throw new TidepullError(`HTTP ${res.status} ${res.statusText} for ${url}`);
  }
  if (!res.body) throw new TidepullError(`Empty response body for ${url}`);

  let append = false;
  let total: number | undefined;
  if (res.status === 206 && offset > 0) {
    append = true;
    const m = /bytes (\d+)-\d+\/(\d+)/.exec(res.headers.get("content-range") ?? "");
    total = m ? Number(m[2]) : undefined;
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
    throw new TidepullError(`Incomplete download (${done}/${total} bytes). Re-run to resume.`);
  }
  await rename(part, dest);
}

export interface HlsOpts extends DownloadOpts {
  concurrency: number;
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
}

/** Shared per-download segment fetch/decrypt closures (VOD + live recording). */
export function makeSegmentFetcher(o: HlsOpts) {
  const keyCache = new Map<string, Promise<Buffer>>();
  const getKey = (uri: string) => {
    let p = keyCache.get(uri);
    if (!p) {
      p = o.http.request(uri, { headers: o.headers, signal: o.signal }).then(async (r) => {
        if (!r.ok) throw new TidepullError(`HTTP ${r.status} fetching HLS key`);
        return Buffer.from(await r.arrayBuffer());
      });
      keyCache.set(uri, p);
    }
    return p;
  };

  const fetchBuf = async (u: string, range?: { start: number; length: number }): Promise<Buffer> => {
    const headers: Record<string, string> = { ...o.headers };
    if (range) headers.Range = `bytes=${range.start}-${range.start + range.length - 1}`;
    const r = await o.http.request(u, { headers, signal: o.signal });
    if (!r.ok) {
      await r.body?.cancel();
      throw new TidepullError(`HTTP ${r.status} for segment ${u}`);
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

  return { fetchBuf, fetchSeg };
}

/** Fetches fragments in parallel, writes them in order (bounded memory), decrypts AES-128. Returns the container ext. */
export async function downloadSegments(segments: SegmentRef[], dest: string, o: HlsOpts): Promise<{ ext: "ts" | "mp4" }> {
  if (!segments.length) throw new TidepullError("No segments to download");
  const { fetchBuf, fetchSeg } = makeSegmentFetcher(o);
  const part = dest + ".part";
  const out = createWriteStream(part);
  const write = (b: Buffer) => new Promise<void>((res, rej) => out.write(b, (e) => (e ? rej(e) : res())));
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
    let next = Math.min(Math.max(1, o.concurrency), n);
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
    await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
  } catch (e) {
    out.destroy();
    await rm(part, { force: true });
    throw e;
  }
  await rename(part, dest);
  return { ext };
}

/** HLS VOD: parse the media playlist, then hand the segments to the shared engine. */
export async function downloadHls(url: string, dest: string, o: HlsOpts): Promise<{ ext: "ts" | "mp4" }> {
  const { text, finalUrl } = await o.http.text(url, { headers: o.headers, signal: o.signal });
  if (isMasterPlaylist(text)) throw new TidepullError("Expected a media playlist, got a master playlist");
  const media = parseMedia(text, finalUrl);
  if (!media.endList) {
    if (!o.live) throw new TidepullError("Live HLS streams are not supported yet; pass live: true to record them");
    return downloadHlsLive(url, dest, o);
  }
  return downloadSegments(media.segments, dest, o);
}

export interface LiveResult {
  ext: "ts" | "mp4";
  /** media segments recorded (init segments not counted) */
  segments: number;
  /** recorded media duration in seconds, summed from EXTINF */
  duration: number;
  bytes: number;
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
  const first = await o.http.text(url, { headers: o.headers, signal: o.signal });
  if (isMasterPlaylist(first.text)) throw new TidepullError("Expected a media playlist, got a master playlist");
  let current = parseMedia(first.text, first.finalUrl);
  if (current.endList) {
    // the stream ended before we started: record what is left as a VOD
    const { ext } = await downloadSegments(current.segments, dest, o);
    return { ext, segments: current.segments.length, duration: current.segments.reduce((a, s) => a + s.duration, 0), bytes: 0 };
  }

  const { fetchBuf, fetchSeg } = makeSegmentFetcher(o);
  const part = dest + ".part";
  const out = createWriteStream(part);
  const write = (b: Buffer) => new Promise<void>((res, rej) => out.write(b, (e) => (e ? rej(e) : res())));
  const done = () => new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));

  let lastSeq = -1; // media sequence of the last written segment (dedupes across refreshes)
  let lastMap: string | undefined;
  let ext: "ts" | "mp4" = "ts";
  let bytes = 0;
  let duration = 0;
  let count = 0;
  const reached = () =>
    (o.maxSegments !== undefined && count >= o.maxSegments) ||
    (o.maxDuration !== undefined && duration >= o.maxDuration);

  try {
    while (true) {
      o.signal?.throwIfAborted();
      for (const seg of current.segments) {
        if (seg.seq <= lastSeq || reached()) continue;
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
      const next = await o.http.text(url, { headers: o.headers, signal: o.signal });
      current = parseMedia(next.text, next.finalUrl);
    }
    await done();
  } catch (e) {
    if (o.signal?.aborted) {
      // graceful stop: keep what was recorded so far
      try { await done(); } catch { /* already closed or mid-write; flush what we have */ }
      await rename(part, dest);
      return { ext, segments: count, duration, bytes };
    }
    out.destroy();
    await rm(part, { force: true });
    throw e;
  }
  await rename(part, dest);
  return { ext, segments: count, duration, bytes };
}

/** DASH: fragments were already expanded by the extractor (format.init + format.fragments). */
export function downloadDash(f: { init?: string; fragments?: string[] }, dest: string, o: HlsOpts): Promise<{ ext: "ts" | "mp4" }> {
  if (!f.fragments?.length) throw new TidepullError("DASH format has no fragments");
  return downloadSegments(f.fragments.map((url, seq) => ({ url, seq, map: f.init })), dest, o);
}

/** HLS subtitles: download a WebVTT segment playlist and concatenate it into one .vtt file. */
export async function downloadHlsSubtitles(url: string, dest: string, o: HlsOpts): Promise<void> {
  const { text, finalUrl } = await o.http.text(url, { headers: o.headers, signal: o.signal });
  if (isMasterPlaylist(text)) throw new TidepullError("Expected a subtitle media playlist, got a master playlist");
  const media = parseMedia(text, finalUrl);
  if (!media.endList) throw new TidepullError("Live subtitle streams are not supported yet");

  const part = dest + ".part";
  const out = createWriteStream(part);
  const write = (s: string) => new Promise<void>((res, rej) => out.write(s, (e) => (e ? rej(e) : res())));
  try {
    let header = "";
    let lastMap: string | undefined;
    for (const seg of media.segments) {
      if (seg.map && seg.map !== lastMap) {
        // fMP4 subtitle (imedia): not plain WebVTT; refuse rather than write a broken file
        out.destroy();
        await rm(part, { force: true });
        throw new TidepullError("fMP4 subtitle tracks (EXT-X-MAP) are not supported yet; only WebVTT segment playlists are");
      }
      const r = await o.http.request(seg.url, { headers: o.headers, signal: o.signal });
      if (!r.ok) {
        await r.body?.cancel();
        throw new TidepullError(`HTTP ${r.status} for subtitle segment ${seg.url}`);
      }
      const body = await r.text();
      if (!header) {
        // keep the header (WEBVTT + X-TIMESTAMP-MAP) from the first segment
        header = body.slice(0, body.indexOf("\n\n") + 1);
        await write(header);
      }
      // strip each segment's own header; keep cues
      const cues = body.startsWith("WEBVTT") ? body.slice(body.indexOf("\n\n") + 2) : body;
      await write(cues.endsWith("\n") ? cues : cues + "\n");
    }
    await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
  } catch (e) {
    out.destroy();
    await rm(part, { force: true });
    throw e;
  }
  await rename(part, dest);
}
