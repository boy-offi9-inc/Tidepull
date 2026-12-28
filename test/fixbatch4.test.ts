import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { Http } from "../src/core/http.ts";

let srv: Server;
let base = "";
let seen: Array<Record<string, string | undefined>> = [];

test.before(async () => {
  srv = createServer((req, res) => {
    seen.push({ cookie: req.headers.cookie, path: req.url });
    if (req.url === "/set") {
      res.writeHead(302, { "Set-Cookie": ["tt_chain_token=abc123; Path=/; Max-Age=3600", "gone=1; Path=/; Max-Age=0"], Location: "/echo" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ cookie: req.headers.cookie }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});

test.after(async () => {
  await new Promise<void>((r) => srv.close(() => r()));
});

test("set-cookie from a redirect hop is replayed on later requests to the same site", async () => {
  const http = new Http();
  const res = await http.text(`${base}/set`);
  assert.equal(res.finalUrl, `${base}/echo`);
  assert.equal(seen.at(-1)?.cookie, "tt_chain_token=abc123", "redirect hops replay cookies captured earlier in the same chain");
  const again = JSON.parse((await http.text(`${base}/echo`)).text) as { cookie?: string };
  assert.equal(again.cookie, "tt_chain_token=abc123", "jar cookie travels on the next request");
});

test("expired cookies are dropped, not replayed", async () => {
  const http = new Http();
  await http.text(`${base}/set`);
  seen.length = 0;
  // gone=1 shipped Max-Age=0 — only the live cookie may appear
  const again = JSON.parse((await http.text(`${base}/echo`)).text) as { cookie?: string };
  assert.ok(again.cookie?.includes("tt_chain_token=abc123"));
  assert.ok(!again.cookie?.includes("gone=1"));
});

test("a cookie provider (cookies.txt) wins over the session jar", async () => {
  const http = new Http({ cookies: () => "sid=from-file" });
  await http.text(`${base}/set`);
  const again = JSON.parse((await http.text(`${base}/echo`)).text) as { cookie?: string };
  assert.equal(again.cookie, "sid=from-file");
});
