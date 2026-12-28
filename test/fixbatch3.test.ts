/**
 * Regression tests for the 2026-12-28 fix batch (live recorder, resume, output hardening).
 * Each test targets behavior that was BROKEN before the fix.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { downloadHlsLive } from "../src/core/downloader.ts";
import { downloadInfo, extractInfo } from "../src/core/pipeline.ts";
import { Tidepull } from "../src/tidepull.ts";
import { sanitizeCell, table } from "../src/ui/format.ts";
import { Http } from "../src/core/http.ts";

let srv: Server;
let base = "";
let dir: string;
let refreshes = 0;

/** Encoder-restart scenario: window 1 records seg100/101, then the encoder
 * restarts and MEDIA-SEQUENCE rewinds below what we already recorded.
 * Before the fix this looped forever with zero progress. */
const restartWindows = [
  `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:100
#EXTINF:1.0,
segA.ts
#EXTINF:1.0,
segB.ts
`,
  `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:90
#EXTINF:1.0,
segC.ts
#EXTINF:1.0,
segD.ts
#EXT-X-ENDLIST
`,
];

const seg = (name: string) => Buffer.from(name.replace(".ts", ""));

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "tidepull-fixbatch3-"));
  srv = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/restart.m3u8") {
      const i = Math.min(refreshes, restartWindows.length - 1);
      refreshes++;
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(restartWindows[i]);
    } else if (url === "/lying206.mp4") {
      // Server ignores Range but answers 206 with no parsable Content-Range:
      // appending its full body to a partial file duplicated bytes.
      res.writeHead(206, { "content-type": "video/mp4" });
      res.end("0123456789");
    } else if (/^\/seg\w+\.ts$/.test(url)) {
      res.writeHead(200, { "content-type": "video/mp2t" });
      res.end(seg(url.slice(1)));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
after(async () => {
  srv.close();
  await rm(dir, { recursive: true, force: true });
});

const http = new Http({ retries: 1 });

test("live: encoder restart (MEDIA-SEQUENCE rewind) re-records instead of looping forever", async () => {
  const dest = path.join(dir, "restart.mp4");
  const r = await downloadHlsLive(`${base}/restart.m3u8`, dest, {
    http, headers: {}, onProgress: () => {}, concurrency: 1,
  } as Parameters<typeof downloadHlsLive>[2]);
  const body = await readFile(dest, "utf8");
  // segA/segB from window 1, then after the rewind segC/segD must be recorded too
  assert.ok(body.includes("segC") && body.includes("segD"), `recording after restart: ${body}`);
  assert.equal(r.segments, 4);
});

test("live: remedy text no longer promises a resume that does not exist", async () => {
  const badHttp = new Http({ retries: 0 });
  const dest = path.join(dir, "fails.mp4");
  await assert.rejects(
    downloadHlsLive(`${base}/nonexistent.m3u8`, dest, {
      http: badHttp, headers: {}, onProgress: () => {}, concurrency: 1,
    } as Parameters<typeof downloadHlsLive>[2]),
    (e: Error) => !/resume/i.test(e.message) && !(e as { remedy?: string }).remedy?.includes("resume"),
  );
});

test("download: 206 without parsable Content-Range restarts instead of appending", async () => {
  const part = path.join(dir, "lying206.mp4.part");
  await writeFile(part, "AAAA");
  const dest = path.join(dir, "lying206.mp4");
  const { downloadHttp } = await import("../src/core/downloader.ts");
  await downloadHttp(`${base}/lying206.mp4`, dest, { http, headers: {}, onProgress: () => {}, resume: true } as Parameters<typeof downloadHttp>[2]);
  const body = await readFile(dest, "utf8");
  assert.equal(body, "0123456789", `no duplicated bytes: ${body}`);
});

test("downloadInfo rejects formats with malformed URLs instead of failing after retry backoff", async () => {
  const tp = new Tidepull({});
  const g = tp as unknown as { use(p: unknown): Tidepull };
  g.use({
    name: "badfmt", apiVersion: 1,
    extractors: [{
      name: "badfmt-site",
      suitable: (u: URL) => u.hostname === "badfmt.invalid",
      // url: undefined used to flow through and die after full retry backoff
      extract: async () => ({ id: "x", title: "X", extractor: "badfmt-site", webpage_url: "https://badfmt.invalid/x",
        formats: [{ format_id: "broken", url: undefined as unknown as string, ext: "mp4", protocol: "https", vcodec: "unknown", acodec: "unknown" }] }),
    }],
  });
  const info = await extractInfo("https://badfmt.invalid/x", (tp as unknown as { ctx(s?: AbortSignal): unknown }).ctx() as Parameters<typeof extractInfo>[1]);
  await assert.rejects(
    downloadInfo(info, { format: "broken", headers: {} } as Parameters<typeof downloadInfo>[1],
      (tp as unknown as { ctx(s?: AbortSignal): unknown }).ctx() as Parameters<typeof downloadInfo>[2]),
    /no usable URL/,
  );
});

test("Tidepull.use validates plugins and ignores duplicate registrations (D2/D3)", () => {
  const tp = new Tidepull({});
  const g = tp as unknown as { use(p: unknown): Tidepull; extractors: string[] };
  assert.throws(() => g.use({ notAPlugin: true } as unknown), /apiVersion|plugin/i);
  const plugin = {
    name: "dup", apiVersion: 1,
    extractors: [{ name: "dup-ex", suitable: () => false, extract: async () => { throw new Error("no"); } }],
  };
  g.use(plugin);
  const before = g.extractors.filter((e) => e === "dup-ex").length;
  g.use(plugin);
  assert.equal(g.extractors.filter((e) => e === "dup-ex").length, before, "duplicate registration is a no-op");
});

test("table() strips ANSI escapes and control chars from remote titles", () => {
  assert.equal(sanitizeCell("a\u001b[2Jb\u001b[31mc"), "abc");
  const out = table([["#", "TITLE"], ["1", "evil\u001b[2Jtitle"]]);
  assert.ok(!out.includes("\u001b"), `no raw escapes: ${JSON.stringify(out)}`);
  assert.ok(out.includes("eviltitle"));
});
