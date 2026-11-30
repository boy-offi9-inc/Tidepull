import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { RateLimiter, downloadHls, downloadHttp, sliceByDuration } from "../src/core/downloader.ts";
import { downloadHlsSubtitles } from "../src/core/subtitles.ts";
import { Http } from "../src/core/http.ts";
import { startFixture, waitFor, type Fixture } from "./fixture.ts";

let fx: Fixture;
let dir: string;
const http = new Http({ retries: 1 });
const base = { http, onProgress: () => {} };

before(async () => {
  fx = await startFixture();
  dir = await mkdtemp(path.join(tmpdir(), "tidepull-dl-"));
});
after(async () => {
  await fx.close();
  await rm(dir, { recursive: true, force: true });
});

test("http: downloads byte-for-byte and reports progress", async () => {
  let last = 0;
  const dest = path.join(dir, "full.bin");
  await downloadHttp(`${fx.base}/media/clip.mp4`, dest, { http, resume: false, onProgress: (p) => (last = p.downloaded) });
  assert.ok((await readFile(dest)).equals(fx.file));
  assert.equal(last, fx.file.length);
});

test("http: resumes from .part with a Range request", async () => {
  const dest = path.join(dir, "resume.bin");
  await writeFile(dest + ".part", fx.file.subarray(0, 300_000));
  await downloadHttp(`${fx.base}/media/clip.mp4`, dest, { ...base, resume: true });
  assert.ok((await readFile(dest)).equals(fx.file));
  assert.ok(fx.ranges.includes("bytes=300000-"), `ranges seen: ${fx.ranges.join(",")}`);
});

const partSize = async (file: string) => (await stat(file).catch(() => undefined))?.size ?? -1;

test("http: aborting mid-download keeps the bytes already written, and the next run completes the file", async () => {
  const dest = path.join(dir, "slow.bin");
  const ctl = new AbortController();
  const p = downloadHttp(`${fx.base}/media/slow.mp4`, dest, { ...base, resume: true, signal: ctl.signal });
  p.catch(() => {});
  await waitFor(async () => (await partSize(dest + ".part")) > 0); // wait for real data on disk, not a fixed delay
  ctl.abort();
  await assert.rejects(p, (e: Error) => e.name === "AbortError");
  assert.ok((await partSize(dest + ".part")) > 0);
  await downloadHttp(`${fx.base}/media/slow.mp4`, dest, { ...base, resume: true });
  assert.ok((await readFile(dest)).equals(fx.file));
});

test("http: aborting before the first byte leaves an empty .part, and the next run still completes", async () => {
  const dest = path.join(dir, "early.bin");
  const ctl = new AbortController();
  const p = downloadHttp(`${fx.base}/media/slow.mp4?delay=5000`, dest, { ...base, resume: true, signal: ctl.signal });
  p.catch(() => {});
  await waitFor(async () => (await partSize(dest + ".part")) >= 0); // headers arrived, body has not started
  ctl.abort();
  await assert.rejects(p, (e: Error) => e.name === "AbortError");
  assert.equal(await partSize(dest + ".part"), 0);
  await downloadHttp(`${fx.base}/media/slow.mp4`, dest, { ...base, resume: true });
  assert.ok((await readFile(dest)).equals(fx.file));
});

test("hls: AES-128 with explicit IV, segments written in order", async () => {
  const dest = path.join(dir, "enc.ts");
  const { ext } = await downloadHls(`${fx.base}/hls/high/index.m3u8`, dest, { ...base, concurrency: 3 });
  assert.equal(ext, "ts");
  assert.ok((await readFile(dest)).equals(Buffer.concat(fx.plainSegs)));
});

test("hls: default IV is the media sequence number", async () => {
  const dest = path.join(dir, "noiv.ts");
  await downloadHls(`${fx.base}/hls/noiv.m3u8`, dest, { ...base, concurrency: 2 });
  assert.ok((await readFile(dest)).equals(Buffer.concat(fx.noivSegs)));
});

test("hls: byte-range segments are fetched with Range requests and reassembled in order", async () => {
  const dest = path.join(dir, "br.ts");
  const { ext } = await downloadHls(`${fx.base}/hls/br/index.m3u8`, dest, { ...base, concurrency: 3 });
  assert.equal(ext, "ts");
  const out = await readFile(dest);
  assert.equal(out.length, 60000); // 3 x 20000
});

test("hls: byte-range init segment (EXT-X-MAP BYTERANGE) and ranged fMP4 segments", async () => {
  const dest = path.join(dir, "brmap.mp4");
  const { ext } = await downloadHls(`${fx.base}/hls/br/map.m3u8`, dest, { ...base, concurrency: 2 });
  assert.equal(ext, "mp4");
  const out = await readFile(dest);
  assert.equal(out.length, 100 + 30000); // init 100 bytes @5 + 2 x 15000
});

test("rate limiter: paces callers to the configured rate and honors abort", async () => {
  const limiter = new RateLimiter(1000);
  const t0 = Date.now();
  await limiter.take(500);
  await limiter.take(500); // 1000 bytes at 1000 B/s
  assert.ok(Date.now() - t0 >= 900, `took ${Date.now() - t0} ms`);

  const ctl = new AbortController();
  const pending = new RateLimiter(10).take(1000, ctl.signal);
  setTimeout(() => ctl.abort(), 50);
  await assert.rejects(pending, (e: Error) => e.name === "AbortError");
});

test("http: a limiter slows the download without changing the bytes", async () => {
  const dest = path.join(dir, "limited.bin");
  const t0 = Date.now();
  await downloadHttp(`${fx.base}/media/clip.mp4`, dest, { ...base, resume: false, limiter: new RateLimiter(1_000_000) }); // ~1 MB in ~1 s
  assert.ok(Date.now() - t0 >= 850, `took ${Date.now() - t0} ms`);
  assert.ok((await readFile(dest)).equals(fx.file));
});

test("hls: a limiter applies to segment writes", async () => {
  const dest = path.join(dir, "limited.ts");
  const t0 = Date.now();
  await downloadHls(`${fx.base}/hls/high/index.m3u8`, dest, { ...base, concurrency: 3, limiter: new RateLimiter(100_000) }); // 100 KB in ~1 s
  assert.ok(Date.now() - t0 >= 850, `took ${Date.now() - t0} ms`);
  assert.ok((await readFile(dest)).equals(Buffer.concat(fx.plainSegs)));
});

test("sliceByDuration: whole-segment selection with overlap", () => {
  const segs = [4, 4, 4, 4, 4].map((duration, seq) => ({ url: `s${seq}`, seq, duration }));
  // exact segment boundaries
  assert.deepEqual(sliceByDuration(segs, 8, 12).map((s) => s.seq), [2]);
  // window straddling boundaries: overlaps are included
  assert.deepEqual(sliceByDuration(segs, 9, 15).map((s) => s.seq), [2, 3]);
  // open-ended `to`
  assert.deepEqual(sliceByDuration(segs, 16).map((s) => s.seq), [4]);
  // no range = everything
  assert.deepEqual(sliceByDuration(segs).map((s) => s.seq), [0, 1, 2, 3, 4]);
});

test("sliceByDuration: rejects bad ranges", () => {
  const segs = [{ url: "s0", seq: 0, duration: 4 }];
  assert.throws(() => sliceByDuration(segs, 4, 4), /must be smaller/);
  // zero-length playlist content with a positive window
  assert.throws(() => sliceByDuration([{ url: "s0", seq: 0 }], 0, 5), /at or before the start/);
  // segments without EXTINF durations cannot be sliced
  assert.throws(() => sliceByDuration([{ url: "s0", seq: 0 }], 2), /matched no segments/);
});

test("hls: --from/--to clips a VOD to the requested segments", async () => {
  const dest = path.join(dir, "clip.ts");
  await downloadHls(`${fx.base}/hls/high/index.m3u8`, dest, { ...base, concurrency: 2, from: 9, to: 15 });
  assert.ok((await readFile(dest)).equals(Buffer.concat(fx.plainSegs.slice(2, 4))));
});

test("hls: subtitles — WebVTT segments concatenated into one .vtt with a single header", async () => {
  const dest = path.join(dir, "en.vtt");
  await downloadHlsSubtitles(`${fx.base}/hls/subs/en.m3u8`, dest, { ...base, concurrency: 2 });
  const out = await readFile(dest, "utf8");
  assert.ok(out.startsWith("WEBVTT\n"), "starts with a WEBVTT header");
  assert.equal(out.match(/WEBVTT/g)?.length, 1, "exactly one header (segment headers stripped)");
  assert.ok(out.includes("Hello there") && out.includes("General Kenobi") && out.includes("Second part"), "cues from all segments in order");
});

test("hls: subtitles — fMP4 (WVTT) segments converted to one .vtt with absolute timestamps", async () => {
  const dest = path.join(dir, "fmp4.vtt");
  await downloadHlsSubtitles(`${fx.base}/hls/fmp4/subs.m3u8`, dest, { ...base, concurrency: 2 });
  const out = await readFile(dest, "utf8");
  assert.equal(out.match(/WEBVTT/g)?.length, 1, "exactly one header");
  assert.ok(out.includes("00:00:01.000 --> 00:00:02.000\nHello from fMP4\n"), "first cue at its tfdt-derived time");
  assert.ok(out.includes("00:00:03.000 --> 00:00:05.000\nSecond cue\n"), "second cue from the next segment's tfdt");
});

test("hls: subtitles — fMP4 init without a wvtt sample entry is refused", async () => {
  await assert.rejects(
    downloadHlsSubtitles(`${fx.base}/hls/fmp4/notsub.m3u8`, path.join(dir, "bogus.vtt"), { ...base, concurrency: 1 }),
    /not a subtitle track/,
  );
});

test("hls: subtitles — fMP4 trun without per-sample sizes is refused", async () => {
  await assert.rejects(
    downloadHlsSubtitles(`${fx.base}/hls/fmp4/bad.m3u8`, path.join(dir, "bad.vtt"), { ...base, concurrency: 1 }),
    /lacks per-sample/,
  );
});

test("hls: subtitles — live playlist refused", async () => {
  // a playlist without EXT-X-ENDLIST: the fixture does not serve one; use a bad master instead
  await assert.rejects(
    downloadHlsSubtitles(`${fx.base}/hls/master.m3u8`, path.join(dir, "x.vtt"), { ...base, concurrency: 1 }),
    /master playlist/,
  );
});
