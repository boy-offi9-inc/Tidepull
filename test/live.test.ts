import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { downloadHls, downloadHlsLive } from "../src/core/downloader.ts";
import { Http } from "../src/core/http.ts";

let srv: Server;
let base = "";
let dir: string;
let refreshes = 0;

/** A fake live stream: three windows, each advancing MEDIA-SEQUENCE, last one ends. */
const windows = [
  // window 0: two segments, no ENDLIST (backlog when we join)
  `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:10
#EXTINF:1.0,
seg10.ts
#EXTINF:1.0,
seg11.ts
`,
  // window 1: slid forward, seg10 dropped, seg12+13 appeared
  `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:11
#EXTINF:1.0,
seg11.ts
#EXTINF:1.0,
seg12.ts
#EXTINF:1.0,
seg13.ts
`,
  // window 2: stream ends
  `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:12
#EXTINF:1.0,
seg12.ts
#EXTINF:1.0,
seg13.ts
#EXTINF:1.0,
seg14.ts
#EXT-X-ENDLIST
`,
];

const seg = (name: string) => Buffer.from(name.replace(".ts", ""));

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "tidepull-live-"));
  srv = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/live.m3u8") {
      const i = Math.min(refreshes, windows.length - 1);
      refreshes++;
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(windows[i]);
    } else if (/^\/seg\d+\.ts$/.test(url)) {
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

test("live: records across playlist refreshes, dedupes by media sequence, stops on ENDLIST", async () => {
  refreshes = 0;
  const dest = path.join(dir, "live1.ts");
  const progress: number[] = [];
  const r = await downloadHlsLive(`${base}/live.m3u8`, dest, {
    http,
    onProgress: (p) => progress.push(p.downloaded),
    concurrency: 4,
    refreshMs: 30,
  });
  const body = (await readFile(dest)).toString();
  // segments 10..14, deduped: seg11 and seg12 appear in two windows but are written once
  assert.equal(body, "seg10seg11seg12seg13seg14");
  assert.equal(r.segments, 5);
  assert.equal(r.duration, 5);
  assert.equal(r.ext, "ts");
  assert.equal(refreshes, 3);
  assert.ok(progress.length >= 5);
});

test("live: maxSegments stops early and finalizes the file", async () => {
  refreshes = 0;
  const dest = path.join(dir, "live2.ts");
  const r = await downloadHlsLive(`${base}/live.m3u8`, dest, {
    http,
    onProgress: () => {},
    concurrency: 4,
    maxSegments: 2,
  });
  const body = (await readFile(dest)).toString();
  assert.equal(body, "seg10seg11");
  assert.equal(r.segments, 2);
});

test("hls: a live playlist still refuses without live:true, records with it", async () => {
  refreshes = 0;
  const dest = path.join(dir, "live3.ts");
  await assert.rejects(
    downloadHls(`${base}/live.m3u8`, dest, { http, onProgress: () => {}, concurrency: 4 }),
    /Live HLS streams/,
  );
  await assert.doesNotReject(
    downloadHls(`${base}/live.m3u8`, dest, { http, onProgress: () => {}, concurrency: 4, live: true, maxSegments: 1 }),
  );
});

test("hls: --from/--to is refused for live playlists", async () => {
  refreshes = 0;
  await assert.rejects(
    downloadHls(`${base}/live.m3u8`, path.join(dir, "liveclip.ts"), { http, onProgress: () => {}, concurrency: 4, from: 0, to: 4 }),
    /only works on VOD/,
  );
  // the API surface too: downloadHlsLive cannot smuggle a range past the VOD guard
  refreshes = 0;
  await assert.rejects(
    downloadHlsLive(`${base}/live.m3u8`, path.join(dir, "liveclip2.ts"), { http, onProgress: () => {}, concurrency: 4, to: 4 }),
    /only works on VOD/,
  );
});

test("live: aborting mid-recording keeps what was captured", async () => {
  refreshes = 0;
  const dest = path.join(dir, "live4.ts");
  const ctl = new AbortController();
  const p = downloadHlsLive(`${base}/live.m3u8`, dest, {
    http,
    onProgress: () => {},
    concurrency: 4,
    refreshMs: 10_000, // parked in the refresh wait when abort lands
    signal: ctl.signal,
  });
  p.catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  ctl.abort();
  const r = await p;
  assert.equal((await readFile(dest)).toString(), "seg10seg11");
  assert.ok(r.segments >= 2);
});
