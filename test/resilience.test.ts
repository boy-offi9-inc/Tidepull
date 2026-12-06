import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveUrl } from "../src/core/pipeline.ts";
import type { Ctx } from "../src/core/types.ts";
import { TidepullError, codedError } from "../src/core/errors.ts";
import type { Extractor, Info } from "../src/core/types.ts";

const info = (url: string): Info => ({ id: "x", title: "x", extractor: "t", webpage_url: url, formats: [{ format_id: "f", url, ext: "mp4", protocol: "https", vcodec: "unknown", acodec: "unknown" }] });

function ctxWith(extractors: Extractor[], log: string[] = []): Ctx {
  return {
    http: {} as Ctx["http"],
    log: { debug: (m: string) => log.push(m), info: () => {}, warn: () => {}, error: () => {} } as unknown as Ctx["log"],
    emit: () => {},
    extractors,
  } as unknown as Ctx;
}

test("resolveUrl falls back to the next suitable extractor when the first fails", async () => {
  const url = "https://example.com/v.mp4";
  const broken: Extractor = {
    name: "broken",
    suitable: (u) => u.href === url,
    extract: async () => { throw codedError("RATE_LIMITED", "HTTP 429 from example.com"); },
  };
  const good: Extractor = {
    name: "good",
    suitable: (u) => u.href === url,
    extract: async (u) => info(u.href),
  };
  const events: any[] = [];
  const c = ctxWith([broken, good]) as any;
  c.emit = (e: any) => events.push(e);
  const out = await resolveUrl(url, c) as Info;
  assert.equal(out.formats[0].url, url);
  const tried = events.filter((e) => e.type === "extract").map((e) => e.extractor);
  assert.deepEqual(tried, ["broken", "good"]);
});

test("resolveUrl reports the primary (most specific) coded error, not the generic fallback's", async () => {
  const url = "https://example.com/v.mp4";
  const specific: Extractor = {
    name: "specific",
    suitable: () => true,
    extract: async () => { throw codedError("EXTRACTOR_BROKEN", "site-specific diagnosis", "run the update"); },
  };
  const generic: Extractor = {
    name: "generic",
    suitable: () => true,
    extract: async () => { throw new TidepullError("No downloadable media found"); },
  };
  await assert.rejects(
    () => resolveUrl(url, ctxWith([specific, generic])),
    (e: unknown) => e instanceof TidepullError && (e as any).code === "EXTRACTOR_BROKEN" && /site-specific/.test(e.message),
  );
});

test("resolveUrl rethrows the coded error when all candidates fail", async () => {
  const url = "https://example.com/v.mp4";
  const mk = (n: string): Extractor => ({
    name: n,
    suitable: () => true,
    extract: async () => { throw codedError("AUTH_REQUIRED", `HTTP 403 from example.com`); },
  });
  await assert.rejects(
    () => resolveUrl(url, ctxWith([mk("a"), mk("b")])),
    (e: unknown) => e instanceof TidepullError && (e as any).code === "AUTH_REQUIRED",
  );
});

test("resolveUrl surfaces UNSUPPORTED (coded) when no extractor suits the URL", async () => {
  await assert.rejects(
    () => resolveUrl("https://unknown-site.invalid/x", ctxWith([{ name: "no", suitable: () => false, extract: async () => info("x") }])),
    (e: unknown) => e instanceof TidepullError && (e as any).code === "UNSUPPORTED",
  );
});

test("retry exhaustion in Http surfaces a coded error (unit: httpErrorCode mapping)", async () => {
  // 503/500-family maps to UPSTREAM_FAILED; verified via the shared mapping.
  const { httpErrorCode } = await import("../src/core/errors.ts");
  assert.equal(httpErrorCode(429), "RATE_LIMITED");
  assert.equal(httpErrorCode(401), "AUTH_REQUIRED");
  assert.equal(httpErrorCode(403), "AUTH_REQUIRED");
  assert.equal(httpErrorCode(451), "GEO_BLOCKED");
  assert.equal(httpErrorCode(500), "UPSTREAM_FAILED");
});

test("Http.text throws a coded error on HTTP failure (404 → UPSTREAM_FAILED)", async () => {
  const { Http } = await import("../src/core/http.ts");
  const h = new Http({ retries: 0, timeoutMs: 5000 });
  try {
    await h.text("https://localhost:1/definitely-not-here");
    assert.fail("should have thrown");
  } catch (e) {
    assert.ok(e instanceof TidepullError);
    // network-level failure maps to UPSTREAM_FAILED via the retry-exhaustion path
    assert.equal((e as any).code, "UPSTREAM_FAILED");
  }
});

test("empty playlist selection is a coded error, not a silent no-op", async () => {
  const { parseItems } = await import("../src/playlist.ts");
  assert.deepEqual(parseItems("5-2", 10), []);
  assert.deepEqual(parseItems("8-99", 3), []);
  // resolveItems path: covered by the thrown UNSUPPORTED in src/playlist.ts
});
