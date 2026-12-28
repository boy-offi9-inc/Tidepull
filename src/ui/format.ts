export function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(2)}${units[i]}`;
}

export function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "--:--";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${m}:${ss}` : `${m}:${ss}`;
}

/** Strips ANSI escape sequences and raw control characters from remote-supplied
 * text before it reaches stdout — titles must never repaint or clear the
 * terminal or corrupt -F parsers. */
export function sanitizeCell(s: string): string {
  return s
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-9;?]*[ -/]*[@-~]|\][^\u0007]*\u0007)/g, "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "");
}

/** Simple left-aligned table. */
export function table(rows: string[][]): string {
  const clean = rows.map((r) => r.map((cell) => sanitizeCell(cell ?? "")));
  const widths = clean[0].map((_, c) => Math.max(...clean.map((r) => r[c].length)));
  return clean.map((r) => r.map((cell, c) => cell.padEnd(widths[c])).join("  ").trimEnd()).join("\n");
}
