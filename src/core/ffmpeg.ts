import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { TidepullError } from "./errors.ts";

export function findFfmpeg(location?: string): string | undefined {
  const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const isFile = (p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (location) {
    if (isFile(location)) return location;
    const inDir = path.join(location, exe);
    return isFile(inDir) ? inDir : undefined;
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, exe);
    if (dir && isFile(p)) return p;
  }
  return undefined;
}

/** Options for ffmpeg runs: abort signal and an optional timeout override. */
export interface FfmpegRunOpts {
  /** Aborting kills the ffmpeg child immediately. */
  signal?: AbortSignal;
  /** Kill the child after this many ms (default: 10 minutes — a hung ffmpeg must never block the CLI forever). */
  timeoutMs?: number;
}

const FFMPEG_DEFAULT_TIMEOUT_MS = 10 * 60_000;

function run(bin: string, args: string[], opts: FfmpegRunOpts = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ["-y", "-loglevel", "error", ...args], { stdio: ["ignore", "ignore", "pipe"], detached: true });
    const timeoutMs = opts.timeoutMs ?? FFMPEG_DEFAULT_TIMEOUT_MS;
    let err = "";
    let timedOut = false;
    // kill the whole process tree: a killed wrapper (bash etc.) leaves children
    // holding our stdio pipes, which would keep "close" from ever firing
    const kill = () => {
      try { process.kill(-p.pid!, "SIGKILL"); } catch { try { p.kill("SIGKILL"); } catch { /* already gone */ } }
      p.stderr?.destroy();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    p.on("error", (e) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(new TidepullError(`Failed to run ffmpeg: ${e.message}`));
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (opts.signal?.aborted) {
        const e = new TidepullError("Aborted", 130);
        e.name = "AbortError";
        reject(e);
      } else if (timedOut) {
        reject(new TidepullError(`ffmpeg timed out after ${timeoutMs}ms and was killed`,
          75, { code: "UPSTREAM_FAILED", remedy: "If this merge legitimately needs longer, raise the ffmpeg timeout" }));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new TidepullError(`ffmpeg failed: ${err.trim().split("\n").slice(-3).join(" | ")}`));
      }
    });
  });
}

export const mergeStreams = (bin: string, video: string, audio: string, out: string, opts: FfmpegRunOpts = {}) =>
  run(bin, ["-i", video, "-i", audio, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", out], opts);

export const remux = (bin: string, input: string, out: string, opts: FfmpegRunOpts = {}) =>
  run(bin, ["-i", input, "-c", "copy", out], opts);

/** Extract the audio track into a dedicated audio container (mp3, m4a, opus, ...). */
export const extractAudio = (bin: string, input: string, out: string, format: string, opts: FfmpegRunOpts = {}) =>
  run(bin, ["-i", input, "-vn", "-c:a", audioCodec(format), out], opts);

const AUDIO_CODECS: Record<string, string> = {
  mp3: "libmp3lame", m4a: "aac", opus: "libopus", ogg: "libvorbis", flac: "flac", wav: "pcm_s16le", best: "copy",
};

/** ffmpeg codec name for a target audio container ("best" keeps the source codec). */
function audioCodec(format: string): string {
  const c = AUDIO_CODECS[format];
  if (!c) throw new TidepullError(`Unsupported audio format: ${format} (available: ${Object.keys(AUDIO_CODECS).join(", ")})`, 2);
  return c;
}
