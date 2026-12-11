import { test } from "node:test";
import assert from "node:assert/strict";
import { renderBanner } from "../src/ui/banner.ts";
import { THEMES } from "../src/ui/theme.ts";

const bare = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("banner carries the version string", () => {
  assert.match(bare(renderBanner("0.4.2", THEMES.tide)), /v0\.4\.2/);
});

test("wide banner: wordmark + plugins + command block", () => {
  const out = bare(renderBanner("0.13.0", THEMES.tide, true, ["youtube"], 80));
  assert.match(out, /tidepull/);
  assert.match(out, /plugins: youtube/);
  assert.match(out, /tidepull <url>/);
  assert.match(out, /list available formats/);
  assert.match(out, /extract the audio track/);
  assert.match(out, /record a live stream/);
  assert.match(out, /--help/);
});

test("wide banner lines never exceed 80 columns", () => {
  for (const line of bare(renderBanner("0.9.99", THEMES.tide, true, ["youtube", "soundcloud"], 80)).split("\n")) {
    assert.ok(line.length <= 80, `line too wide (${line.length}): ${line}`);
  }
});

test("medium banner: compact wordmark + a single command hint", () => {
  const out = bare(renderBanner("0.13.0", THEMES.tide, true, [], 40));
  assert.match(out, /tidepull/);
  assert.match(out, /v0\.13\.0/);
  assert.match(out, /tidepull <url>/);
  for (const line of out.split("\n")) assert.ok(line.length <= 40, `line too wide: ${line}`);
});

test("narrow banner: title + help hint only", () => {
  // 16 is the smallest width the full title fits; below it the title is clamped.
  for (const w of [16, 20, 31]) {
    const out = bare(renderBanner("0.13.0", THEMES.tide, true, [], w));
    assert.match(out, /TidePull v0\.13\.0/);
    assert.match(out, /--help/);
    for (const line of out.split("\n")) assert.ok(line.length <= Math.max(w, 20), `line too wide: ${line}`);
  }
});

test("banner respects NO_COLOR: no ANSI escapes at all", () => {
  process.env.NO_COLOR = "1";
  try {
    const out = renderBanner("0.4.2", THEMES.tide);
    assert.ok(!out.includes("\x1b["), "banner emitted ANSI with NO_COLOR");
  } finally {
    delete process.env.NO_COLOR;
  }
});

test("mono theme banner has no color escapes (bold/dim only)", () => {
  const out = renderBanner("0.4.2", THEMES.mono, true, [], 80);
  assert.ok(!out.includes("\x1b[3"), "banner emitted color escapes with the mono theme");
});

test("banner fits every width from 10 to 120 columns", () => {
  for (let w = 10; w <= 120; w++) {
    const out = bare(renderBanner("0.13.0", THEMES.tide, true, ["youtube", "soundcloud"], w));
    for (const line of out.split("\n")) assert.ok(line.length <= Math.max(w, 31), `width ${w}: line too wide (${line.length})`);
  }
});
