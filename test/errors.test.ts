import { test } from "node:test";
import assert from "node:assert/strict";
import { TidepullError, codedError, EXIT_CODES, type TidepullErrorCode } from "../src/core/errors.ts";

test("codedError sets the class exit code, code, and remedy", () => {
  const e = codedError("AUTH_REQUIRED", "login required", "pass --cookies from your browser");
  assert.ok(e instanceof TidepullError);
  assert.equal(e.exitCode, EXIT_CODES.AUTH_REQUIRED);
  assert.equal(e.exitCode, 77);
  assert.equal(e.code, "AUTH_REQUIRED");
  assert.equal(e.remedy, "pass --cookies from your browser");
});

test("every code has a distinct sysexits-based exit code mapping", () => {
  const codes: TidepullErrorCode[] = ["RATE_LIMITED", "AUTH_REQUIRED", "GEO_BLOCKED", "EXTRACTOR_BROKEN", "UNSUPPORTED", "UPSTREAM_FAILED"];
  for (const c of codes) {
    assert.ok(Number.isInteger(EXIT_CODES[c]) && EXIT_CODES[c] >= 64 && EXIT_CODES[c] <= 78, `${c} -> ${EXIT_CODES[c]}`);
    const e = codedError(c, "x");
    assert.equal(e.code, c);
    assert.equal(e.exitCode, EXIT_CODES[c]);
  }
  // spot-check the semantic pairs
  assert.equal(EXIT_CODES.RATE_LIMITED, EXIT_CODES.UPSTREAM_FAILED); // both retryable -> 75
  assert.equal(EXIT_CODES.AUTH_REQUIRED, EXIT_CODES.GEO_BLOCKED); // both perms-shaped -> 77
  assert.notEqual(EXIT_CODES.UNSUPPORTED, EXIT_CODES.EXTRACTOR_BROKEN);
});

test("bare TidepullError (legacy) has no code and keeps its exit code", () => {
  const e = new TidepullError("plain failure", 1);
  assert.equal(e.code, undefined);
  assert.equal(e.remedy, undefined);
  assert.equal(e.exitCode, 1);
});

test("remedy is optional on coded errors", () => {
  const e = codedError("RATE_LIMITED", "slow down");
  assert.equal(e.code, "RATE_LIMITED");
  assert.equal(e.remedy, undefined);
});
