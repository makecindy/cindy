import type { LiziMcpProvider } from '@cindy/mcps';

export type PluginId = string;

export type PluginSource = 'builtin' | 'hub' | 'local';

export interface PluginCapabilities {
  mcps?: LiziMcpProvider[];
  skills?: unknown[];
  hooks?: unknown[];
  uiPanels?: unknown[];
}

export interface Plugin {
  id: PluginId;
  name: string;
  description: string;
  version: string;
  source: PluginSource;
  essential?: boolean;
  capabilities: PluginCapabilities;
  getIdentity?(): Promise<string | null>;
}

export interface ProjectPluginSettings {
  builtinTools?: Record<PluginId, { enabled: boolean }>;
}

export interface XdtMakerSettings {
  xdtMaker?: ProjectPluginSettings;
}

export const ESSENTIAL_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'memory',
  'xdt_helper',
  'scheduler',
  'lsp',
  'feishu_local_cli',
]);

export const BOT_BASELINE_PLUGIN_IDS = ESSENTIAL_PLUGIN_IDS;

export function resolveBotAllowedBuiltinPluginIds(
  catalog: readonly { id: string; available?: boolean }[],
  configured: readonly string[],
): string[] {
  const explicit = new Set(configured);
  return [...new Set(catalog
    .filter((item) =>
      item.available !== false
      && (BOT_BASELINE_PLUGIN_IDS.has(item.id) || explicit.has(item.id)))
    .map((item) => item.id))];
}

export const HOSTED_ELSEWHERE_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'android',
  'browser',
  'computer',
]);

export const DEFAULT_DISABLED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'android',
  'computer',
]);

export const GLOBAL_PLUGIN_IDS: ReadonlySet<string> = new Set(['android', 'computer']);
