import type { Theme } from "./theme.ts";

const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;

/** Terminal width: TTY reports it; fall back to 80 when unknown. */
function termWidth(): number {
  return process.stdout.columns ?? 80;
}

/** figlet "speed", "TidePull": the wide wordmark (51 columns). */
const ART_WIDE = [
  "_____________________    ________       ___________",
  "___  __/__(_)_____  /_______  __ \\___  ____  /__  /",
  "__  /  __  /_  __  /_  _ \\_  /_/ /  / / /_  /__  / ",
  "_  /   _  / / /_/ / /  __/  ____// /_/ /_  / _  /  ",
  "/_/    /_/  \\__,_/  \\___//_/     \\__,_/ /_/  /_/   ",
];

/** figlet "smslant", "TidePull": the compact wordmark (32 columns). */
const ART_MID = [
  " _______    __    ___       ____",
  "/_  __(_)__/ /__ / _ \\__ __/ / /",
  " / / / / _  / -_) ___/ // / / / ",
  "/_/ /_/\\_,_/\\__/_/   \\_,_/_/_/  ",
];

/** Quick-start commands shown under the art. [command, description] */
const COMMANDS: Array<[string, string]> = [
  ["tidepull <url>", "pull best video + audio"],
  ["tidepull -F <url>", "list available formats"],
  ["tidepull -x <url>", "extract the audio track"],
  ["tidepull --live <url>", "record a live stream"],
];

const CMD_PAD = 24; // command column width in the wide layout

function pad(s: string, n: number): string {
  return s + " ".repeat(Math.max(1, n - visible(s)));
}

/**
 * Launch banner: a wave-styled wordmark sized to the terminal, the version,
 * loaded plugins, and a highlighted quick-start command block. Three tiers:
 *
 *   >= 54 cols  speed wordmark + tagline + plugins + command block
 *   >= 32 cols  smslant wordmark + version + one command hint
 *   <  32 cols  one-line `tidepull vX.Y.Z` + hint
 *
 * NO_COLOR / mono / non-color render fully plain (zero ANSI escapes).
 */
export function renderBanner(version: string, theme: Theme, color = true, plugins: string[] = [], width?: number): string {
  const plain = !color || !!process.env.NO_COLOR || theme.name === "mono";
  const paint = (c: string, s: string) => (plain ? s : c + s + theme.reset);
  const accent = (s: string) => paint(theme.accent, s);
  const dim = (s: string) => paint(theme.dim, s);
  const ok = (s: string) => paint(theme.success, s);
  const w = width ?? termWidth();

  /** Command block: the tool name highlighted, args dim, description after. */
  const commandBlock = (colWidth: number, rows: Array<[string, string]> = COMMANDS): string[] =>
    rows.map(([cmd, desc]) => {
      const space = cmd.indexOf(" ");
      const name = space < 0 ? cmd : cmd.slice(0, space);
      const rest = space < 0 ? "" : cmd.slice(space);
      return "  " + accent(name) + pad(dim(rest), colWidth - visible(name)) + dim(desc);
    });

  // Plugin row: drop names from the tail until it fits the terminal, then
  // hard-truncate with an ellipsis if even one name is too wide.
  const PLUGIN_LABEL = "plugins: ";
  let pluginValue = plugins.length ? plugins.join(", ") : "none";
  // The plugin row shares the line with `vX.Y.Z` in the medium tier, so the
  // room budget accounts for the version tag too.
  const room = w - 2 - visible(`v${version}`) - 2 - PLUGIN_LABEL.length;
  if (visible(pluginValue) > room) {
    let names = plugins;
    while (names.length > 1) {
      names = names.slice(0, -1);
      const body = names.join(", ") + ` +${plugins.length - names.length}`;
      if (visible(body) <= room) { pluginValue = body; break; }
    }
    if (visible(pluginValue) > room) pluginValue = pluginValue.slice(0, Math.max(1, room - 1)) + "\u2026";
  }
  const pluginLine = dim(PLUGIN_LABEL) + (plugins.length ? ok(pluginValue) : dim(pluginValue));

  // Wide tier: full wordmark, tagline, plugins, command block.
  if (w >= 54) {
    const lines = ART_WIDE.map((l) => accent(l));
    lines.push("");
    lines.push("  " + dim("media downloader") + "  " + ok(`v${version}`));
    lines.push("  " + pluginLine);
    lines.push("");
    lines.push(...commandBlock(CMD_PAD));
    lines.push("");
    lines.push("  " + dim("tidepull --help for everything else"));
    return lines.join("\n");
  }

  // Medium tier: compact wordmark + version + a single command hint.
  if (w >= 34) {
    const lines = ART_MID.map((l) => accent(" " + l));
    lines.push("");
    lines.push("  " + ok(`v${version}`) + "  " + pluginLine);
    lines.push("  " + accent("tidepull") + dim(" <url>  --help for more"));
    return lines.join("\n");
  }

  // Narrow tier: title line only, plus the shortest possible hint. Every
  // line is clamped on its PLAIN text (slicing a colored string can cut an
  // escape sequence in half and leak unterminated ESC bytes, F3), then colored.
  const clamp = (s: string) => {
    const plain = s.replace(/\x1B(?:[@-Z\\-_]|\[[0-9;?]*[ -/]*[@-~])/g, "");
    return plain.length <= w ? plain : plain.slice(0, Math.max(1, w - 1)) + "\u2026";
  };
  const title = `TidePull v${version}`;
  return [clamp(accent(title)), clamp(dim("see --help"))].join("\n");
}

/** Kept for compatibility with earlier callers/tests that imported it. */
export const _visibleWidth = visible;
export { termWidth };
