import type { Plugin, PluginId } from './types.js';
import { ESSENTIAL_PLUGIN_IDS } from './types.js';
import type { LiziMcpId } from '@cindy/mcps';

interface BuiltinPluginMeta {
  id: PluginId;
  name: string;
  description: string;
}

const BUILTIN_META: BuiltinPluginMeta[] = [
  { id: 'android',     name: 'Android Automation', description: 'Android adb automation — screenshots, UI dump, taps, swipes, text input, and app launch on connected devices' },
  { id: 'browser',     name: 'Browser',      description: 'Browser automation — isolated browsing, snapshots, screenshots, and page actions' },
  { id: 'computer',    name: 'Computer Use', description: 'Local desktop automation — apps, windows, UI inspection, clicks, and typing via an installed driver' },
  { id: 'feishu_bot',   name: 'Feishu Bot',   description: 'Send files and notifications to Feishu users via bot messages' },
  { id: 'feishu_local_cli', name: 'Feishu Local CLI', description: 'First-party local lark-cli status, sheet cell reads, embedded cell images, true cell clears and native setup' },
  { id: 'wechat',       name: 'Personal WeChat', description: 'Send proactive messages to known personal WeChat contacts' },
  { id: 'slack',        name: 'Slack',        description: 'Slack tools via the bound Slack connection — search, read history, and post through Slack\'s hosted MCP as the bound user' },
  { id: 'scheduler',    name: 'Scheduler',    description: 'Task scheduling — cron-based recurring jobs and one-shot reminders' },
  { id: 'ssh',          name: 'SSH Remote',   description: 'Run commands on configured SSH hosts via the built-in connection pool (aliases, ssh-agent/keys) — nothing installed remotely' },
  { id: 'memory',       name: 'Maker Memory', description: 'Cross-agent long-term memory for persistent context across sessions' },
  { id: 'docs',         name: 'Document Toolkit', description: 'Turn content into real files — PDF, Word, Excel, and PowerPoint — and read them back to verify the result. No extra software to install.' },
  { id: 'xdt_helper',   name: 'Cindy Helper', description: 'Host capability disclosure — tells agents what tools and models are available' },
  { id: 'collab',       name: 'Collab Mode',  description: 'Multi-worker collaboration (Orca team) — start_team / create_worker / send_to_worker etc.' },
  { id: 'lsp',          name: 'LSP',          description: 'TypeScript LSP queries (Beta — gated by Settings → Experimental → LSP Mode)' },
];

export type KnownProviderName =
  | 'cindy_android'
  | 'cindy_browser'
  | 'cindy_computer'
  | 'cindy_feishu_bot'
  | 'cindy_feishu_local'
  | 'cindy_wechat'
  | 'cindy_slack'
  | 'cindy_scheduler'
  | 'cindy_ssh'
  | 'cindy_memory'
  | 'cindy_docs'
  | 'cindy_helper'
  | 'cindy_orca'
  | 'cindy_lsp';

export const PROVIDER_NAME_TO_PLUGIN_ID: Record<KnownProviderName, PluginId> = {
  cindy_android: 'android',
  cindy_browser: 'browser',
  cindy_computer: 'computer',
  cindy_feishu_bot: 'feishu_bot',
  cindy_feishu_local: 'feishu_local_cli',
  cindy_wechat: 'wechat',
  cindy_slack: 'slack',
  cindy_scheduler: 'scheduler',
  cindy_ssh: 'ssh',
  cindy_memory: 'memory',
  cindy_docs: 'docs',
  cindy_helper: 'xdt_helper',
  cindy_orca: 'collab',
  cindy_lsp: 'lsp',
};

export function pluginIdForProviderName(name: string): PluginId {
  return PROVIDER_NAME_TO_PLUGIN_ID[name as KnownProviderName] ?? name;
}

export function pluginIdForKnownProviderName(name: string): PluginId | null {
  return PROVIDER_NAME_TO_PLUGIN_ID[name as KnownProviderName] ?? null;
}

export function createBuiltinPlugins(): Plugin[] {
  return BUILTIN_META.map((meta) => ({
    id: meta.id,
    name: meta.name,
    description: meta.description,
    version: '1.0.0',
    source: 'builtin' as const,
    essential: ESSENTIAL_PLUGIN_IDS.has(meta.id),
    capabilities: {
      mcps: [],
    },
  }));
}

const PLUGIN_ID_TO_MCP_ID: Record<PluginId, LiziMcpId | undefined> = {
  android: 'android',
  browser: 'browser',
  computer: 'computer',
  feishu_bot: 'cindy_feishu_bot',
  feishu_local_cli: 'cindy_feishu_local',
  wechat: 'cindy_wechat',
  slack: 'cindy_slack',
  scheduler: 'cindy_scheduler',
  ssh: 'cindy_ssh',
  memory: 'cindy_memory',
  docs: 'cindy_docs',
  xdt_helper: 'cindy_helper',
  collab: 'cindy_orca',
  lsp: 'cindy_lsp',
};

export const BUILTIN_LIZI_MCP_IDS: readonly LiziMcpId[] = BUILTIN_META
  .map((m) => PLUGIN_ID_TO_MCP_ID[m.id])
  .filter((id): id is LiziMcpId => id !== undefined);
