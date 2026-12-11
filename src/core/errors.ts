export class TidepullError extends Error {
  exitCode: number;
  /**
   * Stable machine code for the failure class (optional; absent on legacy/uncoded errors).
   * The CLI maps it to an exit code and a remedy hint; machine modes surface it as
   * `error.code` in JSON output. Plugins SHOULD throw coded errors (see docs/PLUGINS.md).
   */
  code?: TidepullErrorCode;
  /** Human hint for fixing the failure, e.g. "pass --cookies from your browser". */
  remedy?: string;
  constructor(message: string, exitCode = 1, opts: { code?: TidepullErrorCode; remedy?: string } = {}) {
    super(message);
    this.name = "TidepullError";
    this.exitCode = exitCode;
    if (opts.code) this.code = opts.code;
    if (opts.remedy) this.remedy = opts.remedy;
  }
}

/**
 * Failure classes shared by the core, the CLI, and plugins. Additive by design —
 * new codes never bump PLUGIN_API_VERSION.
 */
export type TidepullErrorCode =
  | "RATE_LIMITED" // upstream said slow down (429 / heuristic). Retry later.
  | "AUTH_REQUIRED" // content is gated; cookies/credentials would fix it
  | "GEO_BLOCKED" // region-locked; VPN/proxy would fix it
  | "EXTRACTOR_BROKEN" // site changed; this extractor needs a fix (file an issue)
  | "UNSUPPORTED" // URL is valid but we genuinely don't do this content
  | "UPSTREAM_FAILED"; // transient upstream 5xx/network; retry may work

/** Exit codes per error code, following sysexits.h where one fits. */
export const EXIT_CODES: Record<TidepullErrorCode, number> = {
  RATE_LIMITED: 75, // EX_TEMPFAIL — retry later
  AUTH_REQUIRED: 77, // EX_NOPERM
  GEO_BLOCKED: 77,
  EXTRACTOR_BROKEN: 70, // EX_SOFTWARE
  UNSUPPORTED: 64, // EX_USAGE
  UPSTREAM_FAILED: 75,
};

/** Build a coded error with the right exit code for its class. */
export function codedError(code: TidepullErrorCode, message: string, remedy?: string): TidepullError {
  return new TidepullError(message, EXIT_CODES[code], { code, remedy });
}

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Duck-typed TidepullError check. Plugins load from disk and may import their own
 * copy of this module, so `instanceof` fails for plugin-thrown coded errors and the
 * CLI silently downgrades them to bare failures (masked hint + wrong exit code).
 * Structural check: name + code/exitCode shape is what every copy produces.
 */
export function isTidepullError(e: unknown): e is TidepullError {
  return (e instanceof Error && e.name === "TidepullError" &&
      typeof (e as { exitCode?: unknown }).exitCode === "number");
}

/** Thrown when a caller's AbortSignal fires. name === "AbortError" so it works with standard abort handling. */
export function abortError(): TidepullError {
  const e = new TidepullError("Aborted", 130);
  e.name = "AbortError";
  return e;
}

/** Redirect policy violations. Never retried. */
export class RedirectError extends TidepullError {
  constructor(message: string) {
    super(message);
    this.name = "RedirectError";
  }
}

/** Map an upstream HTTP status to a coded failure class. */
export function httpErrorCode(status: number): TidepullErrorCode {
  if (status === 429) return "RATE_LIMITED";
  if (status === 401 || status === 403) return "AUTH_REQUIRED";
  if (status === 451) return "GEO_BLOCKED";
  return "UPSTREAM_FAILED";
}
