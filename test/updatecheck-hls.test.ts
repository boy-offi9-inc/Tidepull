/**
 * Regression tests for the 2026-12-28 fix batch (update check, HLS keys).
 * Each test targets behavior that was BROKEN before the fix.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isNewer } from "../src/updatecheck.ts";
import { parseMedia } from "../src/core/hls.ts";

test("isNewer survives non-string versions from a hostile cache/registry", () => {
  assert.equal(isNewer(undefined as unknown as string, "1.0.0"), false);
  assert.equal(isNewer({} as unknown as string, "1.0.0"), false);
  assert.equal(isNewer("1.0.0", 5 as unknown as string), false);
  assert.equal(isNewer("1.0.1", "1.0.0"), true);
  assert.equal(isNewer("1.0.0", "1.0.0"), false);
});

test("junk-hex AES IV throws a clear playlist error instead of a malformed Buffer", () => {
  const playlist = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="https://k.example/key",IV=0xZZZZ',
    "https://seg.example/1.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  assert.throws(() => parseMedia(playlist, "https://p.example/live.m3u8"), /invalid AES IV/);
});

test("a valid 16-byte AES IV still parses", () => {
  const ok = parseMedia(
    [
      "#EXTM3U",
      '#EXT-X-KEY:METHOD=AES-128,URI="https://k.example/key",IV=0x1234567890abcdef1234567890abcdef',
      "https://seg.example/1.ts",
      "#EXT-X-ENDLIST",
    ].join("\n"),
    "https://p.example/live.m3u8",
  );
  assert.equal(ok.segments[0].key?.iv?.length, 16);
});

test("short padded IV is still accepted (leading-zero pad)", () => {
  const ok = parseMedia(
    [
      "#EXTM3U",
      '#EXT-X-KEY:METHOD=AES-128,URI="https://k.example/key",IV=0xabcd',
      "https://seg.example/1.ts",
      "#EXT-X-ENDLIST",
    ].join("\n"),
    "https://p.example/live.m3u8",
  );
  assert.equal(ok.segments[0].key?.iv?.length, 16);
  assert.equal(ok.segments[0].key?.iv?.toString("hex"), "0".repeat(28) + "abcd");
});
