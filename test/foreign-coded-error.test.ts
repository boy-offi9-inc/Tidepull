import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveUrl } from "../src/core/pipeline.ts";
import type { Ctx } from "../src/core/types.ts";
import { TidepullError, codedError, isTidepullError } from "../src/core/errors.ts";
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

/** A coded error from a SECOND copy of the module: instanceof fails, shape matches. */
function foreignCodedError(): TidepullError {
  const e = new Error("TikTok withholds video data from logged-out visitors") as unknown as TidepullError;
  e.name = "TidepullError";
  e.exitCode = 77;
  e.code = "AUTH_REQUIRED" as TidepullError["code"];
  e.remedy = "pass cookies";
  return e;
}

test("isTidepullError accepts a foreign module copy's coded error (duck-typed)", () => {
  const foreign = foreignCodedError();
  assert.equal(foreign instanceof TidepullError, false, "precondition: truly a different class");
  assert.equal(isTidepullError(foreign), true);
  assert.equal(isTidepullError(new Error("bare")), false);
  assert.equal(isTidepullError("nope"), false);
  // malformed shape: name matches but no numeric exitCode — not ours
  const fake = Object.assign(new Error("x"), { name: "TidepullError", exitCode: "77" });
  assert.equal(isTidepullError(fake), false);
});

test("resolveUrl surfaces a foreign-copy coded error over the generic fallback's bare error", async () => {
  const url = "https://example.com/video/123";
  const foreign = foreignCodedError();
  const site: Extractor = {
    name: "tiktok",
    suitable: () => true,
    extract: async () => { throw foreign; },
  };
  const generic: Extractor = {
    name: "generic",
    suitable: () => true,
    extract: async () => { throw new Error("No downloadable media found. This looks like a site that needs its own extractor plugin"); },
  };
  await assert.rejects(
    resolveUrl(url, ctxWith([site, generic])),
    (e: unknown) => isTidepullError(e) && e.code === "AUTH_REQUIRED" && e.exitCode === 77,
    "the site plugin's foreign-copy coded error must win over generic's bare error",
  );
});

test("resolveUrl still prefers a same-copy coded error (no regression)", async () => {
  const url = "https://example.com/video/123";
  const site: Extractor = {
    name: "tiktok",
    suitable: () => true,
    extract: async () => { throw codedError("EXTRACTOR_BROKEN", "layout drift", "update plugin"); },
  };
  const generic: Extractor = {
    name: "generic",
    suitable: () => true,
    extract: async () => { throw new Error("No downloadable media found"); },
  };
  await assert.rejects(
    resolveUrl(url, ctxWith([site, generic])),
    (e: unknown) => isTidepullError(e) && e.code === "EXTRACTOR_BROKEN",
  );
});
