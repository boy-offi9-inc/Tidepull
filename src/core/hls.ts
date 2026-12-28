import { TidepullError } from "./errors.ts";

export interface HlsVariant {
  url: string;
  bandwidth: number;
  width?: number;
  height?: number;
  fps?: number;
  codecs?: string;
  audioGroup?: string;
}
export interface HlsRendition {
  type: string;
  groupId: string;
  name: string;
  uri?: string;
  isDefault: boolean;
  language?: string;
}
export interface HlsMaster {
  variants: HlsVariant[];
  renditions: HlsRendition[];
}
export interface HlsKey {
  method: "AES-128";
  uri: string;
  iv?: Buffer;
}
export interface HlsSegment {
  url: string;
  duration: number;
  seq: number;
  key?: HlsKey;
  map?: string;
  /** byte range within `url` (EXT-X-BYTERANGE) */
  range?: { start: number; length: number };
  /** byte range within the init segment (`EXT-X-MAP` BYTERANGE attribute) */
  mapRange?: { start: number; length: number };
}
export interface HlsMedia {
  segments: HlsSegment[];
  endList: boolean;
}

const val = (line: string) => line.slice(line.indexOf(":") + 1);
const lines = (text: string) => text.split(/\r?\n/).map((l) => l.trim());

export function isMasterPlaylist(text: string): boolean {
  return text.includes("#EXT-X-STREAM-INF");
}

export function parseAttributes(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

export function parseMaster(text: string, base: string): HlsMaster {
  const ls = lines(text);
  const variants: HlsVariant[] = [];
  const renditions: HlsRendition[] = [];
  for (let i = 0; i < ls.length; i++) {
    const line = ls[i];
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const a = parseAttributes(val(line));
      let j = i + 1;
      while (j < ls.length && (ls[j] === "" || ls[j].startsWith("#"))) j++;
      if (!ls[j]) continue;
      const [w, h] = (a.RESOLUTION ?? "").split("x").map(Number);
      variants.push({
        url: new URL(ls[j], base).href,
        bandwidth: Number(a.BANDWIDTH ?? 0),
        width: w || undefined,
        height: h || undefined,
        fps: a["FRAME-RATE"] ? Number(a["FRAME-RATE"]) : undefined,
        codecs: a.CODECS,
        audioGroup: a.AUDIO,
      });
      i = j;
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      const a = parseAttributes(val(line));
      renditions.push({
        type: a.TYPE ?? "",
        groupId: a["GROUP-ID"] ?? "",
        name: a.NAME ?? "",
        uri: a.URI ? new URL(a.URI, base).href : undefined,
        isDefault: a.DEFAULT === "YES",
        language: a.LANGUAGE,
      });
    }
  }
  return { variants, renditions };
}

function parseIv(s: string): Buffer {
  const hex = s.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length > 32) {
    throw new Error(`invalid AES IV: ${JSON.stringify(s)}`);
  }
  return Buffer.from(hex.padStart(32, "0"), "hex");
}

export function parseMedia(text: string, base: string): HlsMedia {
  const ls = lines(text).filter(Boolean);
  if (ls[0] !== "#EXTM3U") throw new TidepullError("Not an HLS playlist (missing #EXTM3U)");
  let seq = 0;
  let dur = 0;
  let endList = false;
  let key: HlsKey | undefined;
  let map: string | undefined;
  let mapRange: { start: number; length: number } | undefined;
  /** pending EXT-X-BYTERANGE: [length, offset] (offset absent => previous segment end + 1) */
  let brLen: number | undefined;
  let brOffset: number | undefined;
  let lastEnd = 0; // exclusive end offset of the previous ranged segment within its resource
  const segments: HlsSegment[] = [];
  let lastRangeUrl: string | undefined; // resource the last BYTERANGE applied to

  for (const line of ls) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = Number(val(line)) || 0;
    else if (line.startsWith("#EXTINF:")) dur = parseFloat(val(line)) || 0;
    else if (line.startsWith("#EXT-X-ENDLIST")) endList = true;
    else if (line.startsWith("#EXT-X-BYTERANGE")) {
      const spec = val(line).split("@");
      brLen = Number(spec[0]);
      if (!brLen || brLen < 0) throw new TidepullError(`Invalid EXT-X-BYTERANGE: ${val(line)}`);
      brOffset = spec[1] !== undefined ? Number(spec[1]) : undefined;
      if (spec[1] !== undefined && (Number.isNaN(brOffset!) || brOffset! < 0)) throw new TidepullError(`Invalid EXT-X-BYTERANGE offset: ${val(line)}`);
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const a = parseAttributes(val(line));
      if (a.METHOD === "NONE") key = undefined;
      else if (a.METHOD === "AES-128" && a.URI) {
        key = { method: "AES-128", uri: new URL(a.URI, base).href, iv: a.IV ? parseIv(a.IV) : undefined };
      } else if (a.METHOD === "SAMPLE-AES") {
        throw new TidepullError("SAMPLE-AES is not supported (sample-level encryption needs per-sample IV/packet parsing; only full-segment AES-128 works)");
      } else throw new TidepullError(`Unsupported HLS encryption: ${a.METHOD}`);
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const a = parseAttributes(val(line));
      map = a.URI ? new URL(a.URI, base).href : undefined;
      if (a.BYTERANGE) {
        const [len, off] = a.BYTERANGE.split("@");
        const length = Number(len);
        const start = Number(off ?? 0);
        if (!length || start < 0) throw new TidepullError(`Invalid EXT-X-MAP BYTERANGE: ${a.BYTERANGE}`);
        mapRange = { start, length };
      } else mapRange = undefined;
    } else if (!line.startsWith("#")) {
      let range: { start: number; length: number } | undefined;
      if (brLen !== undefined) {
        // Per the HLS spec an implicit offset (@n absent) continues the same
        // subsequence of the SAME resource; a new subsequence on a different
        // resource requires an explicit @offset, so the carried offset resets.
        const url = new URL(line, base).href;
        const start = brOffset ?? (url === lastRangeUrl ? lastEnd : 0);
        range = { start, length: brLen };
        lastEnd = start + brLen;
        lastRangeUrl = url;
        brLen = undefined;
        brOffset = undefined;
      } else {
        lastEnd = 0; // unranged segment resets the subsequence
      }
      segments.push({
        url: new URL(line, base).href,
        duration: dur,
        seq: seq + segments.length,
        key,
        map,
        ...(map && mapRange ? { mapRange } : {}),
        ...(range ? { range } : {}),
      });
      dur = 0;
    }
  }
  return { segments, endList };
}
