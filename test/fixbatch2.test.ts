/**
 * Regression tests for the 2026-12-12 core data-integrity fix batch (Fixer 2).
 * Validated the usual way: written against the broken code first, watched them
 * fail, then fixed. Each test targets one verified bug.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Http } from "../src/core/http.ts";
import { TidepullError, codedError, errMsg } from "../src/core/errors.ts";
import { parseMedia } from "../src/core/hls.ts";
import { downloadHlsSubtitles } from "../src/core/subtitles.ts";
import { downloadHlsLive } from "../src/core/downloader.ts";
import { remux } from "../src/core/ffmpeg.ts";
import { parseXml } from "../src/dash/xml.ts";
import { extractDash } from "../src/dash/index.ts";
import type { Ctx } from "../src/core/types.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "tidepull-fixbatch2-"));

async function listen(srv: Server): Promise<number> {
  await new Promise<void>((r) => srv.listen(0, r));
  return (srv.address() as { port: number }).port;
}

// Bug 1 — CRLF WebVTT: header must survive indexOf("\n\n") failing on \r\n\r\n.
test("subtitles: CRLF WebVTT keeps the WEBVTT header and cues intact", async () => {
  const srv = createServer((req, res) => {
    if (req.url === "/pl.m3u8") {
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-ENDLIST\n#EXTINF:10,\nseg0.vtt\n");
    } else {
      res.writeHead(200, { "content-type": "text/vtt" });
      res.end("WEBVTT\r\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\r\n\r\n00:00.500 --> 00:01.500\r\nhello\r\n\r\n");
    }
  });
  const port = await listen(srv);
  try {
    const dir = tmp();
    const dest = path.join(dir, "out.vtt");
    await downloadHlsSubtitles(`http://127.0.0.1:${port}/pl.m3u8`, dest, {
      http: new Http({ retries: 0 }),
      onProgress: () => {},
      concurrency: 1,
    });
    const out = readFileSync(dest, "utf8");
    assert.ok(out.startsWith("WEBVTT"), `output must start with the WEBVTT header, got: ${JSON.stringify(out.slice(0, 20))}`);
    assert.ok(out.includes("00:00.500 --> 00:01.500"), "cue timing line must be preserved");
    assert.ok(out.includes("hello"), "cue text must be preserved");
  } finally { srv.close(); }
});

// Bug 2 — implicit BYTERANGE offset must not leak across a URI change.
test("hls: implicit BYTERANGE offset resets on a different resource, persists within one", () => {
  const text = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXTINF:10,",
    "#EXT-X-BYTERANGE:100@0",
    "http://cdn/a.ts",
    "#EXTINF:10,",
    "#EXT-X-BYTERANGE:50",
    "http://cdn/a.ts", // same resource: implicit offset = previous end (100)
    "#EXTINF:10,",
    "#EXT-X-BYTERANGE:50",
    "http://cdn/b.ts", // different resource: spec requires explicit @offset
    "#EXT-X-ENDLIST",
  ].join("\n");
  const segs = parseMedia(text, "http://cdn/pl.m3u8").segments;
  assert.deepEqual(segs[0].range, { start: 0, length: 100 });
  assert.deepEqual(segs[1].range, { start: 100, length: 50 }, "offset persists across segments of the SAME resource");
  assert.deepEqual(segs[2].range, { start: 0, length: 50 }, "implicit offset must reset to 0 on a different URI");
});

// Bug 3 — live recorder: a non-abort refresh failure must keep the recorded bytes.
test("downloader: live refresh failure preserves the .part and points at the resume path", async () => {
  const srv = createServer((req, res) => {
    if (req.url === "/seg0.ts") {
      res.writeHead(200, { "content-type": "video/mp2t" });
      res.end(Buffer.alloc(2048, 7));
      return;
    }
    // playlist path: first hit OK (live, no ENDLIST), later hits 503
    if (!served) {
      served = true;
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1,\n/seg0.ts\n");
    } else {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("down");
    }
  });
  let served = false;
  const port = await listen(srv);
  try {
    const dir = tmp();
    const dest = path.join(dir, "live.ts");
    await assert.rejects(
      () => downloadHlsLive(`http://127.0.0.1:${port}/pl.m3u8`, dest, {
        http: new Http({ retries: 0, timeoutMs: 5000 }),
        onProgress: () => {},
        concurrency: 1,
        refreshMs: 30,
      }),
      (e: unknown) => {
        assert.ok(e instanceof TidepullError, `expected TidepullError, got: ${String(e)}`);
        assert.match((e as TidepullError).remedy ?? (e as TidepullError).message, /resume/i, "error must point at the resume path");
        return true;
      },
    );
    const part = `${dest}.part`;
    assert.ok(existsSync(part), ".part with recorded bytes must survive a non-abort refresh failure");
    assert.ok(statSync(part).size > 0, ".part must contain the recorded bytes");
  } finally { srv.close(); }
});

// Bug 4 — ffmpeg: timeout kills a hung child; the promise rejects.
test("ffmpeg: hung child is killed after the timeout and the promise rejects", async () => {
  const dir = tmp();
  const pidFile = path.join(dir, "pid");
  const bin = path.join(dir, "fake-ffmpeg");
  writeFileSync(bin, `#!/usr/bin/env node
require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
  chmodSync(bin, 0o755);
  const input = path.join(dir, "in.mp4");
  writeFileSync(input, "x");
  const started = Date.now();
  let timedOut: unknown;
  const result = await Promise.race([
    remux(bin, input, path.join(dir, "out.mp4"), { timeoutMs: 300 }).then(
      () => null,
      (e) => e,
    ),
    new Promise((r) => setTimeout(() => r(new Error("test-gave-up")), 5000)),
  ]).then((e) => { timedOut = e; return e; });
  assert.ok(!(result instanceof Error && result.message === "test-gave-up"), "remux must reject on its own before the test guard fires");
  assert.ok(result instanceof TidepullError, `expected TidepullError, got: ${String(result)}`);
  assert.ok(Date.now() - started < 5000, "rejection must happen promptly after the timeout");
  const pid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.ok(!alive, "the hung ffmpeg child must be dead after the timeout");
});

// Bug 5 — invalid numeric character reference must not throw a raw RangeError.
test("xml: out-of-range numeric character reference renders as U+FFFD instead of throwing", () => {
  const node = parseXml("<a>&#x110000;</a>");
  assert.ok(node.text.includes("\uFFFD"), `expected U+FFFD in text, got: ${JSON.stringify(node.text)}`);
});

test("dash: unparseable manifest surfaces a coded UPSTREAM_FAILED error", async () => {
  const ctx = {
    http: { text: async () => ({ text: "<a>&#x110000;</a>", finalUrl: "https://x/manifest.mpd" }) },
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    emit: () => {},
  } as unknown as Ctx;
  await assert.rejects(
    () => extractDash(new URL("https://x/manifest.mpd"), ctx),
    (e: unknown) => {
      assert.ok(e instanceof TidepullError, `expected TidepullError, got: ${String(e)}`);
      assert.equal((e as TidepullError).code, "UPSTREAM_FAILED");
      assert.match((e as TidepullError).message, /manifest unparseable/i);
      return true;
    },
  );
});

// Bug 6 — MPD fetch must be byte-capped while streaming, not after buffering.
test("http: maxBytes aborts an oversized streaming body with a coded error", async () => {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/dash+xml" });
    const chunk = Buffer.alloc(64 * 1024, 0x41);
    const iv = setInterval(() => res.write(chunk), 5);
    setTimeout(() => { clearInterval(iv); res.end(); }, 1500);
  });
  const port = await listen(srv);
  try {
    const http = new Http({ retries: 0, timeoutMs: 10_000 });
    await assert.rejects(
      () => http.text(`http://127.0.0.1:${port}/big.mpd`, { maxBytes: 1024 }),
      (e: unknown) => {
        assert.ok(e instanceof TidepullError, `expected TidepullError, got: ${String(e)}`);
        assert.equal((e as TidepullError).code, "UPSTREAM_FAILED");
        assert.match((e as TidepullError).message, /size limit/i);
        return true;
      },
    );
    // normal-sized responses behave exactly as before
    const small = createServer((_q, r) => { r.writeHead(200); r.end("<MPD/>"); });
    await new Promise<void>((r) => small.listen(0, r));
    const p2 = (small.address() as { port: number }).port;
    try {
      const { text } = await http.text(`http://127.0.0.1:${p2}/m.mpd`, { maxBytes: 1024 });
      assert.equal(text, "<MPD/>");
    } finally { small.close(); }
  } finally { srv.close(); }
});

// keep imports used (errMsg/codedError exercise the error module surface used by the fixes)
void errMsg; void codedError;
