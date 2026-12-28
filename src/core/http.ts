import { TidepullError, RedirectError, errMsg, codedError, httpErrorCode, isTidepullError } from "./errors.ts";

export interface HttpOptions {
  headers?: Record<string, string>;
  userAgent?: string;
  retries?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /**
   * Scope for non-trivial custom headers (Authorization, Cookie, API tokens...).
   * undefined  = legacy/low-level mode: headers go to the origin each request starts at.
   * string[]   = scoped mode: they go ONLY to origins passed to `trust()` plus these host patterns
   *              ("cdn.example.com" or "*.example.com"). Tidepull uses scoped mode.
   * Referer, Origin, User-Agent, Accept-* and Range are never considered secret and are always sent.
   */
  headerHosts?: string[];
  /** Returns the Cookie header value for a URL (see "@boy-offi9-inc/tidepull/cookies"). Called on every request and redirect hop. */
  cookies?: (url: URL) => string | undefined;
}

export interface RequestInitLite {
  method?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /**
   * Abort with a coded UPSTREAM_FAILED error once the response body exceeds
   * this many bytes (streaming check — the body is never fully buffered).
   */
  maxBytes?: number;
  /** Request body for POST/PUT (raw string; callers set content-type via headers). Additive. */
  body?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const REDIRECT = new Set([301, 302, 303, 307, 308]);
/** Sent to every host. All other custom headers are scoped (see HttpOptions.headerHosts). */
const OPEN_HEADERS = new Set(["user-agent", "accept", "accept-language", "accept-encoding", "range", "referer", "origin"]);

const hostMatches = (pattern: string, host: string): boolean =>
  pattern.startsWith("*.") ? host === pattern.slice(2) || host.endsWith(pattern.slice(1)) : host === pattern;

export class Http {
  /** non-secret defaults (UA, Accept-Language, Referer...), always sent */
  headers: Record<string, string>;
  /** custom headers that may be secret; sent only to trusted origins (scoped mode) */
  private secret: Record<string, string>;
  private scopedMode: boolean;
  private hostPatterns: string[];
  private cookies?: (url: URL) => string | undefined;
  private trusted = new Set<string>();
  /** Session-scoped Set-Cookie jar. Some sites (TikTok) sign their media URLs
   *  against a cookie set during the page fetch — without replaying it the CDN
   *  answers 403. In-memory only, dies with the Http instance (one CLI run). */
  private jar = new Map<string, { value: string; expires: number; domain: string }>();
  retries: number;
  timeoutMs: number;
  maxRedirects: number;
  private defaultSignal?: AbortSignal;

  constructor(o: HttpOptions = {}) {
    this.headers = {
      "User-Agent": o.userAgent ?? "Mozilla/5.0 (compatible; tidepull)",
      "Accept-Language": "en-US,en;q=0.9",
    };
    this.secret = {};
    for (const [k, v] of Object.entries(o.headers ?? {})) {
      if (OPEN_HEADERS.has(k.toLowerCase())) this.headers[k] = v;
      else this.secret[k] = v;
    }
    this.scopedMode = o.headerHosts !== undefined;
    this.hostPatterns = (o.headerHosts ?? []).map((h) => h.toLowerCase());
    this.cookies = o.cookies;
    this.retries = o.retries ?? 3;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.maxRedirects = o.maxRedirects ?? 10;
  }

  /** Allow scoped headers to be sent to this URL's origin (scoped mode only). Tidepull calls this for every URL you give it. */
  trust(url: string | URL): void {
    this.trusted.add(new URL(url).origin);
  }

  private headersFor(u: URL, start: URL): Record<string, string> {
    const send = this.scopedMode ? this.trusted.has(u.origin) || this.hostPatterns.some((p) => hostMatches(p, u.hostname)) : u.origin === start.origin;
    return send ? { ...this.headers, ...this.secret } : { ...this.headers };
  }

  /** A view of this client whose requests are cancelled by `signal` (so extractors don't need to pass it around). */
  scoped(signal?: AbortSignal): Http {
    if (!signal) return this;
    const h = Object.create(this) as Http;
    h.defaultSignal = signal;
    return h;
  }

  /** fetch with manual, origin-aware redirects + retry (network errors, 5xx, 429) with backoff. The timeout covers headers only. */
  async request(url: string, init: RequestInitLite = {}): Promise<Response> {
    init = { ...init, signal: init.signal ?? this.defaultSignal };
    let lastErr: unknown;
    // When the previous attempt honored a Retry-After header, the wait the
    // upstream asked for replaces this attempt's backoff, not adds to it.
    let honoredRetryAfter = false;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0 && !honoredRetryAfter) await sleep(Math.min(250 * 2 ** (attempt - 1), 8000));
      honoredRetryAfter = false;
      init.signal?.throwIfAborted();
      try {
        const res = await this.follow(url, init);
        if (res.status >= 500 || res.status === 429) {
          await res.body?.cancel();
          lastErr = codedError(httpErrorCode(res.status), `HTTP ${res.status} from ${url}`);
          if (attempt < this.retries) {
            // Honor Retry-After (seconds form) when the upstream asks us to wait.
            // HTTP-date form is not supported: it is ignored and the backoff applies.
            const ra = Number(res.headers.get("retry-after"));
            if (Number.isFinite(ra) && ra > 0) {
              await sleep(Math.min(ra * 1000, 15_000));
              honoredRetryAfter = true;
            }
            continue;
          }
          break; // exhausted — classify below instead of returning the raw failure response
        }
        return res;
      } catch (e) {
        if (init.signal?.aborted || e instanceof RedirectError) throw e;
        lastErr = e;
      }
    }
    // Retries exhausted: classify the last failure so callers/machines see WHY.
    const status = lastStatus(lastErr);
    if (status !== undefined) {
      throw codedError(httpErrorCode(status), `Unable to reach ${url} after ${this.retries + 1} attempts: HTTP ${status}`);
    }
    throw codedError("UPSTREAM_FAILED", `Unable to reach ${url}: ${errMsg(lastErr)}`);
  }

  private async follow(url: string, init: RequestInitLite): Promise<Response> {
    const start = new URL(url);
    let cur = start;
    for (let hop = 0; ; hop++) {
      // per-request headers (Range, extractor-supplied Referer/Cookie...) only travel with the start origin; Range goes everywhere
      const own = Object.fromEntries(Object.entries(init.headers ?? {}).filter(([k]) => cur.origin === start.origin || ["range", "user-agent"].includes(k.toLowerCase())));
      const headers: Record<string, string> = { ...this.headersFor(cur, start), ...own };
      const cookie = this.cookies?.(cur) ?? this.jarCookie(cur);
      if (cookie) {
        for (const k of Object.keys(headers)) if (k.toLowerCase() === "cookie") delete headers[k];
        headers.Cookie = cookie;
      }
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
      const signal = init.signal ? AbortSignal.any([ctl.signal, init.signal]) : ctl.signal;
      let res: Response;
      try {
        res = await fetch(cur, { method: init.method, headers, body: init.body, redirect: "manual", signal });
      } finally {
        clearTimeout(timer);
      }
      this.captureCookies(cur, res);
      if (!REDIRECT.has(res.status)) return res;

      await res.body?.cancel();
      const loc = res.headers.get("location");
      if (!loc) throw new RedirectError(`HTTP ${res.status} without Location from ${cur.href}`);
      if (hop >= this.maxRedirects) throw new RedirectError(`Too many redirects (>${this.maxRedirects}) starting at ${url}`);
      const next = new URL(loc, cur);
      if (next.protocol !== "http:" && next.protocol !== "https:") throw new RedirectError(`Refusing redirect to ${next.protocol} URL`);
      cur = next;
    }
  }

  /** Store Set-Cookie headers from a response (called on every fetch, redirect hops included). */
  private captureCookies(u: URL, res: Response): void {
    const raw: readonly string[] =
      typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === "function"
        ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
        : [];
    for (const line of raw) {
      const first = line.split(";")[0];
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (!name) continue;
      let domain = u.hostname.toLowerCase();
      let expires = Number.POSITIVE_INFINITY;
      for (const attr of line.split(";").slice(1)) {
        const i = attr.indexOf("=");
        const key = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase();
        const val = i === -1 ? "" : attr.slice(i + 1).trim();
        if (key === "domain" && val) domain = val.replace(/^\./, "").toLowerCase();
        else if (key === "expires" && val) { const t = Date.parse(val); if (Number.isFinite(t)) expires = t; }
        else if (key === "max-age" && val) { const n = Number(val); if (Number.isFinite(n)) expires = n <= 0 ? 0 : Date.now() + n * 1000; }
      }
      const k = `${domain}|${name}`;
      if (expires <= Date.now()) this.jar.delete(k);
      else this.jar.set(k, { value, expires, domain });
    }
  }

  /** Cookies the jar holds for this host (suffix match on stored Domain attributes). */
  private jarCookie(u: URL): string | undefined {
    const now = Date.now();
    const parts: string[] = [];
    for (const [k, c] of this.jar) {
      if (c.expires <= now) { this.jar.delete(k); continue; }
      const host = u.hostname.toLowerCase();
      if (host === c.domain || host.endsWith(`.${c.domain}`)) parts.push(`${k.split("|")[1]}=${c.value}`);
    }
    return parts.length > 0 ? parts.join("; ") : undefined;
  }

  async text(url: string, init: RequestInitLite = {}): Promise<{ text: string; finalUrl: string }> {
    const res = await this.request(url, init);
    if (!res.ok) {
      await res.body?.cancel();
      // Coded so callers/machines can distinguish 404 (broken/dead link) from
      // 403 (auth wall) etc. Remedy nudges toward the URL being bad or gone.
      throw codedError(httpErrorCode(res.status), `HTTP ${res.status} ${res.statusText} for ${url}`,
        res.status === 404 ? "If the page definitely exists, the site may have changed — try updating plugins (tidepull plugin list)" : undefined);
    }
    return {
      // bodiless responses (HEAD, some 204s) have body === null — treat as empty
      text: init.maxBytes !== undefined && res.body ? await cappedText(res, init.maxBytes) : await res.text(),
      finalUrl: res.url || url,
    };
  }
}

/**
 * Reads the response body chunk-by-chunk, aborting with a coded error the
 * moment the byte cap is exceeded (unbounded buffering is a memory DoS).
 */
async function cappedText(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body!.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw codedError("UPSTREAM_FAILED", `Response body exceeds size limit of ${maxBytes} bytes`,
          "The upstream sent more data than allowed; if this URL is a manifest, it is likely broken or adversarial");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const parts: Uint8Array[] = [];
  let off = 0;
  for (const c of chunks) { parts.push(c); off += c.byteLength; }
  const merged = new Uint8Array(off);
  off = 0;
  for (const c of parts) { merged.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(merged);
}

/** Pull the HTTP status out of a failed attempt's error (set by the retry loop or fetch layer). */
function lastStatus(e: unknown): number | undefined {
  if (isTidepullError(e)) {
    // Anchored: our retry-loop messages always start with "HTTP <status>", and
    // the URL that follows could itself contain an "HTTP<digits>" substring.
    const m = /^HTTP (\d{3})/.exec(e.message);
    if (m) return Number(m[1]);
  }
  return undefined;
}
