import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { TidepullError } from "./errors.ts";
import type { DownloadOpts } from "./downloader.ts";
import { isMasterPlaylist, parseMedia } from "./hls.ts";

/* ---------- minimal mp4 box reader (lazy chunk: not part of the core footprint) ---------- */

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "moof", "traf", "edts", "mvex"]);

interface Box { type: string; content: Uint8Array }

/** Walks a byte range as top-level boxes, descending into container boxes. */
function* boxes(buf: Uint8Array, start = 0, end = buf.length): Generator<Box> {
  let off = start;
  while (off + 8 <= end) {
    const dv = new DataView(buf.buffer, buf.byteOffset + off, end - off);
    let size = dv.getUint32(0);
    const type = new TextDecoder().decode(buf.subarray(off + 4, off + 8));
    let head = 8;
    if (size === 1) {
      // 64-bit size: not produced by subtitle muxers; refuse rather than misparse
      size = Number(dv.getBigUint64(8));
      head = 16;
    }
    if (size < head || off + size > end) throw new TidepullError(`Corrupt fMP4 subtitle segment: bad '${type}' box size`);
    const content = buf.subarray(off + head, off + size);
    if (type === "stsd") yield* boxes(content, 8, content.length); // version/flags + entry_count before the sample entries
    else if (CONTAINERS.has(type)) yield* boxes(content, 0, content.length);
    else yield { type, content };
    off += size;
  }
}

const findBoxes = (buf: Uint8Array, type: string): Box[] => [...boxes(buf)].filter((b) => b.type === type);

const u32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset + o).getUint32(0);

/** timescale from the mdhd box (version 0 or 1 layouts). */
function readTimescale(buf: Uint8Array): number {
  const mdhd = findBoxes(buf, "mdhd")[0];
  if (!mdhd) throw new TidepullError("fMP4 subtitle init segment has no mdhd box (no timescale)");
  const v = mdhd.content[0];
  const ts = v === 1 ? u32(mdhd.content, 20) : u32(mdhd.content, 12);
  if (!ts) throw new TidepullError("fMP4 subtitle init segment has a zero timescale; cannot derive cue times");
  return ts;
}

/** One segment: tfdt base decode time plus [{ time, duration, bytes }] from the trun/mdat pairs. */
function readSamples(buf: Uint8Array): { base: number; samples: Array<{ time: number; duration: number; bytes: Uint8Array }> } {
  const truns = findBoxes(buf, "trun");
  const mdats = findBoxes(buf, "mdat");
  const tfdt = findBoxes(buf, "tfdt")[0];
  if (!truns.length || !mdats.length) throw new TidepullError("fMP4 subtitle segment has no trun/mdat boxes");
  if (!tfdt) throw new TidepullError("fMP4 subtitle segment has no tfdt box (no decode timestamp)");
  const base = tfdt.content[0] === 1 ? Number(new DataView(tfdt.content.buffer, tfdt.content.byteOffset).getBigUint64(4)) : u32(tfdt.content, 4);

  const pool = mdats.map((m) => m.content);
  let cursor = 0;
  const samples: Array<{ time: number; duration: number; bytes: Uint8Array }> = [];
  let tick = base;
  for (const trun of truns) {
    const c = trun.content;
    const flags = (c[1] << 16) | (c[2] << 8) | c[3];
    if (!(flags & 0x000100) || !(flags & 0x000200)) {
      throw new TidepullError("fMP4 subtitle segment trun lacks per-sample durations/sizes; cannot extract cues");
    }
    const count = u32(c, 4);
    let off = 8 + (flags & 0x000001 ? 4 : 0) + (flags & 0x000004 ? 4 : 0);
    for (let i = 0; i < count; i++) {
      const duration = u32(c, off);
      const size = u32(c, off + 4);
      off += 8 + (flags & 0x000400 ? 4 : 0) + (flags & 0x000800 ? 4 : 0);
      const slice = new Uint8Array(size);
      let got = 0;
      while (got < size) {
        if (cursor >= pool[0].length && pool.length > 1) {
          pool.shift();
          cursor = 0;
        }
        if (cursor + (size - got) > pool[0].length && pool.length === 1 && cursor >= pool[0].length) {
          throw new TidepullError("fMP4 subtitle segment mdat is smaller than its trun describes");
        }
        const take = Math.min(size - got, pool[0].length - cursor);
        if (take <= 0) throw new TidepullError("fMP4 subtitle segment mdat is smaller than its trun describes");
        slice.set(pool[0].subarray(cursor, cursor + take), got);
        cursor += take;
        got += take;
      }
      samples.push({ time: tick, duration, bytes: slice });
      tick += duration;
    }
  }
  return { base, samples };
}

/** One WVTT sample: vttc boxes carry cue payloads, vtte marks "no cue". */
function sampleContent(bytes: Uint8Array): { texts: string[]; empty: boolean } {
  const texts: string[] = [];
  let empty = false;
  const td = new TextDecoder();
  for (const b of boxes(bytes)) {
    if (b.type === "vttc") {
      const payl = findBoxes(b.content, "payl")[0];
      if (payl) texts.push(td.decode(payl.content).replace(/\u0000+$/, ""));
    } else if (b.type === "vtte") {
      empty = true;
    }
  }
  return { texts, empty };
}

interface Cue { start: number; end: number; text: string }

/** HLS subtitles: download a WebVTT or fMP4 (WVTT) segment playlist and concatenate it into one .vtt file. */
export async function downloadHlsSubtitles(url: string, dest: string, o: DownloadOpts & { concurrency: number }): Promise<void> {
  const { text, finalUrl } = await o.http.text(url, { headers: o.headers, signal: o.signal });
  if (isMasterPlaylist(text)) throw new TidepullError("Expected a subtitle media playlist, got a master playlist");
  const media = parseMedia(text, finalUrl);
  if (!media.endList) throw new TidepullError("Live subtitle streams are not supported yet");

  const part = `${dest}.part`;
  const out = createWriteStream(part);
  const write = (s: string) => new Promise<void>((res, rej) => out.write(s, (e) => (e ? rej(e) : res())));
  try {
    if (media.segments.some((s) => s.map)) await writeFmp4(media.segments, write, o);
    else await writeWebVtt(media.segments, write, o);
    await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
  } catch (e) {
    out.destroy();
    await rm(part, { force: true });
    throw e;
  }
  await rename(part, dest);
}

/* ---------- WebVTT segment path (unchanged behavior) ---------- */

type MediaSegs = ReturnType<typeof parseMedia>["segments"];

/** Splits a WebVTT body into [header, cues] across LF, CRLF and mixed line endings. */
function splitVtt(body: string): { header: string; cues: string } {
  const m = /\r?\n\r?\n/.exec(body);
  if (!m) return { header: body, cues: "" };
  const header = body.slice(0, m.index + m[0].length);
  return { header, cues: body.slice(m.index + m[0].length) };
}

async function writeWebVtt(segments: MediaSegs, write: (s: string) => Promise<void>, o: DownloadOpts): Promise<void> {
  let wroteHeader = false;
  for (const seg of segments) {
    const r = await o.http.request(seg.url, { headers: o.headers, signal: o.signal });
    if (!r.ok) {
      await r.body?.cancel();
      throw new TidepullError(`HTTP ${r.status} for subtitle segment ${seg.url}`);
    }
    const body = await r.text();
    const { header, cues } = splitVtt(body);
    if (!wroteHeader) {
      if (header.startsWith("WEBVTT")) {
        // keep the header (WEBVTT + X-TIMESTAMP-MAP) from the first segment
        wroteHeader = true;
        await write(header);
      } else {
        // no recognizable header: keep the body as-is
        await write(body.endsWith("\n") ? body : body + "\n");
        continue;
      }
    }
    // strip each segment's own header; keep cues
    await write(cues.endsWith("\n") ? cues : cues + "\n");
  }
}

/* ---------- fMP4 (WVTT) segment path ---------- */

const fmt = (s: number) => {
  const ms = Math.max(0, Math.round(s * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const sec = (ms % 60000) / 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${sec.toFixed(3).padStart(6, "0")}`;
};

async function writeFmp4(segments: MediaSegs, write: (s: string) => Promise<void>, o: DownloadOpts): Promise<void> {
  const maps = [...new Set(segments.map((s) => s.map!).filter(Boolean))];
  if (maps.length > 1) throw new TidepullError("fMP4 subtitle playlists with changing EXT-X-MAP are not supported");
  const init = await fetchBuf(maps[0], o);
  if (!findBoxes(init, "wvtt").length) throw new TidepullError("fMP4 init segment does not contain a wvtt sample entry; not a subtitle track");
  const timescale = readTimescale(init);

  const cues: Cue[] = [];
  let pending: { start: number; text: string } | null = null;
  for (const seg of segments) {
    const { samples } = readSamples(await fetchBuf(seg.url, o));
    for (const s of samples) {
      const t = s.time / timescale;
      const { texts, empty } = sampleContent(s.bytes);
      if (texts.length) {
        if (pending) cues.push({ start: pending.start, end: t, text: pending.text });
        pending = { start: t, text: texts.join("\n") };
      } else if (empty && pending) {
        cues.push({ start: pending.start, end: t, text: pending.text });
        pending = null;
      }
    }
  }
  if (pending) cues.push({ start: pending.start, end: pending.start + 0.001, text: pending.text });

  await write("WEBVTT\n\n");
  for (const c of cues) await write(`${fmt(c.start)} --> ${fmt(c.end)}\n${c.text}\n\n`);
}

async function fetchBuf(url: string, o: DownloadOpts): Promise<Uint8Array> {
  const r = await o.http.request(url, { headers: o.headers, signal: o.signal });
  if (!r.ok) {
    await r.body?.cancel();
    throw new TidepullError(`HTTP ${r.status} for subtitle segment ${url}`);
  }
  return new Uint8Array(await r.arrayBuffer());
}
