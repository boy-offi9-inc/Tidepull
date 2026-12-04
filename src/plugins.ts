import type { Extractor } from "./core/types.ts";

/** Bump when the plugin contract changes in a breaking way. Plugins declare which version they target. */
export const PLUGIN_API_VERSION = 1;

export interface TidepullPlugin {
  name: string;
  apiVersion: number;
  extractors?: Extractor[];
  /**
   * Plugin's own semver (optional). When set together with npmPackage, the CLI
   * update check compares it against the npm registry and highlights upgrades.
   */
  version?: string;
  /** npm package this plugin ships as (optional, e.g. "@boy-offi9-inc/tidepull-plugin-youtube"). */
  npmPackage?: string;
}

/** Typed identity helper for plugin authors: `export default definePlugin({...})` */
export const definePlugin = (p: TidepullPlugin): TidepullPlugin => p;
