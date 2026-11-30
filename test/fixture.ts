import { createCipheriv, randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Fixture {
  base: string;
  file: Buffer;
  plainSegs: Buffer[];
  eps: Buffer[];
  sub1: string;
  noivSegs: Buffer[];
  files: Map<string, Buffer>;
  ranges: string[];
  seen: Array<{ path: string; headers: IncomingHttpHeaders }>;
  close(): Promise<void>;
}

const enc = (data: Buffer, key: Buffer, iv: Buffer) => {
  const c = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([c.update(data), c.final()]);
};

/* ---- minimal hand-built fMP4 subtitle boxes (WVTT) ---- */

const mp4box = (type: string, ...payload: Buffer[]): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.reduce((a, p) => a + p.length, 0), 0);
  head.write(type, 4, "ascii");
  return Buffer.concat([head, ...payload]);
};
const fullbox = (type: string, version: number, flags: number, body: Buffer): Buffer =>
  mp4box(type, Buffer.from([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]), body);
const u32b = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/** init segment: moov > trak > mdia > mdhd(timescale=1000) + minf > stbl > stsd > wvtt */
const fmp4Init = (): Buffer =>
  mp4box(
    "moov",
    mp4box(
      "trak",
      mp4box(
        "mdia",
        fullbox("mdhd", 0, 0, Buffer.concat([Buffer.alloc(8), u32b(1000), Buffer.alloc(8)])),
        mp4box(
          "minf",
          mp4box(
            "stbl",
            fullbox("stsd", 0, 0, Buffer.concat([u32b(1), mp4box("wvtt", Buffer.alloc(12))])),
          ),
        ),
      ),
    ),
  );

/** init segment with a non-subtitle sample entry (no wvtt anywhere). */
const fmp4InitNoWvtt = (): Buffer =>
  mp4box("moov",
    mp4box("trak",
      mp4box("mdia",
        fullbox("mdhd", 0, 0, Buffer.concat([Buffer.alloc(8), u32b(1000), Buffer.alloc(8)])),
      ),
    ),
  );

const fmp4Cue = (text: string): Buffer => mp4box("vttc", mp4box("payl", Buffer.from(text, "utf8")));
const fmp4Vtte = (): Buffer => mp4box("vtte");

/** media segment: moof(mfhd, traf(tfhd, tfdt, trun[durations+sizes])) + mdat(samples). */
const fmp4Seg = (base: number, samples: Array<[number, Buffer]>, noSizeFlags = false): Buffer => {
  const durations = samples.map((s) => s[0]);
  const bodies = samples.map((s) => s[1]);
  const flags = noSizeFlags ? 0x000100 : 0x000300;
  const trunBody = Buffer.concat([
    u32b(samples.length),
    ...durations.flatMap((d, i) => (noSizeFlags ? [u32b(d)] : [u32b(d), u32b(bodies[i].length)])),
  ]);
  return mp4box("moof",
    fullbox("mfhd", 0, 0, u32b(base)),
    mp4box("traf",
      fullbox("tfhd", 0, 0, u32b(1)),
      fullbox("tfdt", 0, 0, u32b(base)),
      fullbox("trun", 0, flags, trunBody),
    ),
    mp4box("mdat", ...bodies),
  );
};

export async function startFixture(): Promise<Fixture> {
  const file = randomBytes(1024 * 1024);
  const key = randomBytes(16);
  const eps = [randomBytes(50_000), randomBytes(60_000), randomBytes(70_000)];
  const files = new Map<string, Buffer>([
    ["/media/clip.mp4", file],
    ["/private/clip.mp4", file],
    ["/media/ep1.mp3", eps[0]],
    ["/media/ep2.mp3", eps[1]],
    ["/media/ep3.mp3", eps[2]],
  ]);
  const ranges: string[] = [];
  const seen: Array<{ path: string; headers: IncomingHttpHeaders }> = [];

  // playlist A: explicit IV; playlist B: no IV, media-sequence 5 => IV is the sequence number
  const plainSegs = Array.from({ length: 5 }, () => randomBytes(20000));
  const encSegs = plainSegs.map((s) => enc(s, key, Buffer.from("00000000000000000000000000000001", "hex")));
  const noivSegs = Array.from({ length: 4 }, () => randomBytes(15000));
  const noivEnc = noivSegs.map((s, i) => {
    const iv = Buffer.alloc(16);
    iv.writeUInt32BE(5 + i, 12);
    return enc(s, key, iv);
  });

  let flakyHits = 0;
  const mediaPl = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI="../key.bin",IV=0x00000000000000000000000000000001\n${encSegs
    .map((_, i) => `#EXTINF:4.0,\n../seg${i}.ts`)
    .join("\n")}\n#EXT-X-ENDLIST\n`;
  const noivPl = `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:5\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n${noivEnc
    .map((_, i) => `#EXTINF:4.0,\nn${i}.ts`)
    .join("\n")}\n#EXT-X-ENDLIST\n`;
  const sub1 = "WEBVTT\n\n00:00.000 --> 00:02.000\nHello there\n\n00:02.000 --> 00:04.000\nGeneral Kenobi\n\n";
  const sub2 = "WEBVTT\n\n00:00.000 --> 00:02.000\nSalut\n\n00:02.000 --> 00:04.000\nGenéral\n\n";
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="subs/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French",LANGUAGE="fr",URI="subs/fr.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2"
high/index.m3u8
`;
  const page = `<!doctype html><html><head><title>ignored</title>
<meta property="og:title" content="My &amp; Page">
<meta property="og:video" content="/media/clip.mp4"></head><body></body></html>`;

  const send = (res: import("node:http").ServerResponse, code: number, body: Buffer | string, type = "application/octet-stream") => {
    res.writeHead(code, { "content-type": type, "content-length": Buffer.byteLength(body) });
    res.end(body);
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname;
    seen.push({ path: p, headers: req.headers });
    if (p.startsWith("/private/") && !/(^|;\s*)session=s3cr3t9f3a(;|$)/.test(String(req.headers.cookie ?? ""))) return send(res, 403, "login required", "text/plain");
    if (p === "/flaky") return ++flakyHits === 1 ? send(res, 503, "busy") : send(res, 200, "ok", "text/plain");
    if (p === "/empty.html") return send(res, 200, "<html><title>x</title><body>nothing here</body></html>", "text/html");
    const origin = `http://${req.headers.host}`;
    const rss = (items: string) =>
      `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>My Show</title>${items}</channel></rss>`;
    const item = (title: string, url: string, type = "audio/mpeg") => `<item><title><![CDATA[${title}]]></title><enclosure url="${url}" type="${type}" length="1"/></item>`;
    if (p === "/feed.xml") {
      return send(res, 200, rss(
        item("Episode one", `${origin}/media/ep1.mp3`) + item("Episode two", "media/ep2.mp3") + item("Episode: three?", `${origin}/media/ep3.mp3`) +
          item("Cover art", `${origin}/cover.jpg`, "image/jpeg") + item("Episode one again", `${origin}/media/ep1.mp3`),
      ), "application/rss+xml");
    }
    if (p === "/feed-broken.xml") return send(res, 200, rss(item("Good one", `${origin}/media/ep1.mp3`) + item("Gone", `${origin}/media/missing.mp3`) + item("Good two", `${origin}/media/ep2.mp3`)), "application/rss+xml");
    if (p === "/feed-cross.xml") {
      const m = url.searchParams.get("m") ?? origin;
      return send(res, 200, rss(item("Cross one", `${m}/media/ep1.mp3`) + item("Cross two", `${m}/media/ep2.mp3`)), "application/rss+xml");
    }
    if (p === "/feed-empty.xml") return send(res, 200, rss("<item><title>No media here</title></item>"), "application/rss+xml");
    if (p === "/odd/podcast") return send(res, 200, rss(item("Odd one", `${origin}/media/ep1.mp3`) + item("Odd two", `${origin}/media/ep2.mp3`)), "application/rss+xml");
    if (p === "/not-a-feed.xml") return send(res, 200, "<html><body>hello</body></html>", "text/xml");
    if (p === "/atom.xml") {
      return send(res, 200, `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Show</title>
        <entry><title>Atom one</title><link rel="alternate" href="${origin}/page"/><link rel="enclosure" type="audio/mpeg" href="${origin}/media/ep1.mp3"/></entry>
        <entry><title>Atom two</title><link rel="enclosure" href="/media/ep2.mp3"/></entry></feed>`, "application/atom+xml");
    }
    if (p === "/list.m3u") {
      return send(res, 200, `#EXTM3U\n#PLAYLIST:Mix tape\n#EXTINF:10,First song\n/media/ep1.mp3\n#EXTINF:10,Second song\n${origin}/media/ep2.mp3\nfile:///etc/passwd\n`, "audio/x-mpegurl");
    }
    if (p === "/noext/audio") {
      res.writeHead(200, { "content-type": "audio/mpeg", "content-length": eps[0].length });
      return void res.end(req.method === "HEAD" ? undefined : eps[0]);
    }
    if (p === "/page-cross.html") {
      const v = url.searchParams.get("v") ?? "";
      return send(res, 200, `<!doctype html><title>Cross</title><meta property="og:video" content="${v}">`, "text/html");
    }
    if (p === "/page.html") return send(res, 200, page, "text/html");
    if (p === "/hls/master.m3u8") return send(res, 200, master, "application/vnd.apple.mpegurl");
    if (p === "/hls/high/index.m3u8" || p === "/hls/low/index.m3u8") return send(res, 200, mediaPl, "application/vnd.apple.mpegurl");
    if (p === "/hls/noiv.m3u8") return send(res, 200, noivPl, "application/vnd.apple.mpegurl");
    if (p === "/hls/subs/en.m3u8" || p === "/hls/subs/fr.m3u8") {
      const body = p.endsWith("en.m3u8")
        ? `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nen-1.vtt\n#EXTINF:4.0,\nen-2.vtt\n#EXT-X-ENDLIST\n`
        : `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nfr-1.vtt\n#EXT-X-ENDLIST\n`;
      return send(res, 200, body, "application/vnd.apple.mpegurl");
    }
    if (p === "/hls/subs/en-1.vtt") return send(res, 200, sub1, "text/vtt");
    if (p === "/hls/subs/en-2.vtt") return send(res, 200, "WEBVTT\n\n00:04.000 --> 00:06.000\nSecond part\n\n", "text/vtt");
    if (p === "/hls/subs/fr-1.vtt") return send(res, 200, sub2, "text/vtt");
    if (p === "/hls/fmp4/subs.m3u8" || p === "/hls/fmp4/notsub.m3u8" || p === "/hls/fmp4/bad.m3u8") {
      const map = p.endsWith("notsub.m3u8") ? "bogus-init.mp4" : "init.mp4";
      const segs = p.endsWith("notsub.m3u8") ? ["m1.m4s"] : p.endsWith("bad.m3u8") ? ["m-bad.m4s"] : ["m1.m4s", "m2.m4s"];
      const pl = `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="${map}"\n${segs.map((s) => `#EXTINF:2.0,\n${s}`).join("\n")}\n#EXT-X-ENDLIST\n`;
      return send(res, 200, pl, "application/vnd.apple.mpegurl");
    }
    if (p === "/hls/fmp4/init.mp4") return send(res, 200, fmp4Init());
    if (p === "/hls/fmp4/bogus-init.mp4") return send(res, 200, fmp4InitNoWvtt());
    if (p === "/hls/fmp4/m1.m4s") return send(res, 200, fmp4Seg(1000, [[1000, fmp4Cue("Hello from fMP4")], [1000, fmp4Vtte()]]));
    if (p === "/hls/fmp4/m2.m4s") return send(res, 200, fmp4Seg(3000, [[2000, fmp4Cue("Second cue")], [1000, fmp4Vtte()]]));
    if (p === "/hls/fmp4/m-bad.m4s") return send(res, 200, fmp4Seg(1000, [[1000, fmp4Cue("X")]], true));
    if (p === "/hls/br/index.m3u8") {
      // byte-range playlist: one shared resource "blob.bin" holding 3 segments back-to-back; first has an explicit offset
      const pl = `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-BYTERANGE:20000@0\nb.ts\n#EXTINF:4.0,\n#EXT-X-BYTERANGE:20000\nb.ts\n#EXTINF:4.0,\n#EXT-X-BYTERANGE:20000\nb.ts\n#EXTINF:4.0,\n#EXT-X-ENDLIST\n`;
      return send(res, 200, pl, "application/vnd.apple.mpegurl");
    }
    if (p === "/hls/br/map.m3u8") {
      // fMP4-style: init segment + media segments, both as byte ranges of shared files
      const pl = `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.bin",BYTERANGE="100@5"\n#EXTINF:4.0,\n#EXT-X-BYTERANGE:15000@0\nb.ts\n#EXTINF:4.0,\n#EXT-X-BYTERANGE:15000\nb.ts\n#EXT-X-ENDLIST\n`;
      return send(res, 200, pl, "application/vnd.apple.mpegurl");
    }
    if (p === "/hls/br/b.ts" || p === "/hls/br/init.bin") {
      const blob = Buffer.concat([randomBytes(30000), randomBytes(30000)]);
      // serve deterministically per path+range: derive content from the requested range so tests can verify
      const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!r) return send(res, 200, blob);
      const start = Number(r[1]);
      const end = Number(r[2]);
      const chunk = blob.subarray(start, end + 1);
      res.writeHead(206, { "content-range": `bytes ${start}-${end}/${blob.length}`, "content-length": chunk.length, "content-type": "video/mp4" });
      return void res.end(chunk);
    }
    if (p === "/hls/key.bin") return send(res, 200, key);
    let m = /^\/hls\/seg(\d)\.ts$/.exec(p);
    if (m) return send(res, 200, encSegs[Number(m[1])]);
    m = /^\/hls\/n(\d)\.ts$/.exec(p);
    if (m) return send(res, 200, noivEnc[Number(m[1])]);

    if (p === "/echo") return send(res, 200, JSON.stringify(req.headers), "application/json");
    if (p === "/redir/to") {
      res.writeHead(302, { location: url.searchParams.get("u") ?? "/" });
      return void res.end();
    }
    if (p === "/redir/loop") {
      res.writeHead(302, { location: "/redir/loop" });
      return void res.end();
    }
    if (p === "/media/slow.mp4" && req.method === "HEAD") {
      res.writeHead(200, { "content-length": file.length, "content-type": "video/mp4" });
      return void res.end();
    }
    if (p === "/media/slow.mp4") {
      // Headers go out immediately; the body (1 MiB in 10 chunks, 100 ms apart) starts after ?delay=<ms>.
      res.writeHead(200, { "content-length": file.length, "content-type": "video/mp4" });
      res.flushHeaders();
      let i = 0;
      let ticker: NodeJS.Timeout | undefined;
      const begin = setTimeout(() => {
        ticker = setInterval(() => {
          res.write(file.subarray(i * 104858, Math.min((i + 1) * 104858, file.length)));
          if (++i === 10) {
            clearInterval(ticker);
            res.end(file.subarray(10 * 104858));
          }
        }, 100);
      }, Number(url.searchParams.get("delay") ?? 0));
      res.on("close", () => {
        clearTimeout(begin);
        clearInterval(ticker);
      });
      return;
    }

    const nohead = p.startsWith("/nohead/");
    const buf = files.get(nohead ? p.replace("/nohead", "/media") : p);
    if (!buf) return send(res, 404, "nope", "text/plain");
    if (req.method === "HEAD") {
      if (nohead) return send(res, 405, "", "text/plain");
      res.writeHead(200, { "content-length": buf.length, "accept-ranges": "bytes", "content-type": "video/mp4" });
      return void res.end();
    }
    const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (r) {
      ranges.push(req.headers.range!);
      const start = Number(r[1]);
      const end = r[2] ? Number(r[2]) : buf.length - 1;
      if (start >= buf.length) {
        res.writeHead(416, { "content-range": `bytes */${buf.length}` });
        return void res.end();
      }
      const chunk = buf.subarray(start, end + 1);
      res.writeHead(206, { "content-range": `bytes ${start}-${end}/${buf.length}`, "content-length": chunk.length, "content-type": "video/mp4" });
      return void res.end(chunk);
    }
    res.writeHead(200, { "content-length": buf.length, "content-type": "video/mp4" });
    res.end(buf);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    file,
    plainSegs,
    eps,
    sub1,
    noivSegs,
    files,
    ranges,
    seen,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

/** Polls until `cond` is true. Use instead of fixed sleeps so tests do not depend on machine speed. */
export async function waitFor(cond: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
