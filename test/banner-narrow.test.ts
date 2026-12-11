import { test } from "node:test";
import assert from "node:assert/strict";
import { renderBanner, _visibleWidth } from "../src/ui/banner.ts";
import { THEMES } from "../src/ui/theme.ts";

const bare = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("banner compresses plugin lists on narrow terminals", () => {
  const wide = bare(renderBanner("0.8.0", THEMES.tide, true, ["a", "b", "c", "d", "e"], 80));
  assert.match(wide, /a, b, c, d, e/);
  const narrow = bare(renderBanner("0.8.0", THEMES.tide, true, ["youtube", "soundcloud", "bandcamp", "dailymotion"], 40));
  assert.match(narrow, /\+\d+/, "expected a '+N' marker after compression");
  for (const line of narrow.split("\n")) assert.ok(line.length <= 40, `line too wide: ${line}`);
});

test("banner collapses to a title line below 34 columns", () => {
  // 16 is the smallest width the full `TidePull vX.Y.Z` title fits in; below
  // that the strict width sweep (next test) requires truncation.
  for (const w of [16, 20, 33]) {
    const out = bare(renderBanner("0.13.0", THEMES.tide, true, ["youtube"], w));
    assert.match(out, /TidePull v0\.13\.0/);
    assert.match(out, /--help/);
    assert.ok(!out.includes("formats"), "narrow banner should not carry the command block");
  }
});

test("banner fits every width from 10 to 120 columns (strict)", () => {
  for (const ver of ["0.8.0", "0.13.0", "10.20.30"]) {
    for (let w = 10; w <= 120; w++) {
      const out = renderBanner(ver, THEMES.tide, true, ["youtube", "soundcloud"], w);
      for (const line of out.split("\n")) {
        const vis = _visibleWidth(line);
        assert.ok(vis <= w, `width ${w} ver ${ver}: line too wide (${vis}): ${JSON.stringify(line)}`);
      }
    }
  }
});
