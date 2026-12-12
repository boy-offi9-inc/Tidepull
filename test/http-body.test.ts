import assert from "node:assert/strict";
import test from "node:test";
import { Http } from "../src/core/http.ts";

// POST body passthrough (added for plugin innertube tier-2): the body set on
// RequestInitLite must reach fetch verbatim, with caller-set content-type.
test("Http.request forwards POST body and content-type", async () => {
  let seen: { method?: string; body?: string; headers?: Record<string, string> } | undefined;
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: unknown) => {
    seen = init as never;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    await new Http().request("https://example.test/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ videoId: "abc" }),
    });
    assert.equal(seen?.method, "POST");
    assert.equal(seen?.body, JSON.stringify({ videoId: "abc" }));
    assert.equal(seen?.headers?.["content-type"], "application/json");
  } finally {
    globalThis.fetch = orig;
  }
});
