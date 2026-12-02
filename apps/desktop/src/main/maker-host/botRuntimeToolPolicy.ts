import { isBotMcpServerAllowed, type CreateSessionOptions } from '@cindy/maker-core';
import { CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY, CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY } from '../mcp-integrations/codexBuiltinToolPolicy.js';
import { RUNTIME_MCP_NAMES_KEY } from './agentCapabilityCatalog.js';
import { resolveBotAllowedBuiltinPluginIds } from './plugins/types.js';
import type { BotProfileRuntimeSnapshot } from '../maker-ipc/botProfileRuntime.js';

export function applyBotRuntimeToolPolicy(opts: CreateSessionOptions, snapshot: BotProfileRuntimeSnapshot | null,
  disabledPlugins: string[], mcpProviders: readonly { name: string }[]) {
  const profile = opts.botRuntimeProfile;
  opts.vendorOptions = {
    ...opts.vendorOptions,
    [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: [...new Set([...disabledPlugins, ...(snapshot?.disabledToolsets ?? [])])],
    ...(snapshot && !profile?.projectContext ? {
      [RUNTIME_MCP_NAMES_KEY]: mcpProviders.filter(provider => isBotMcpServerAllowed(profile?.mcpPolicy, provider.name)).map(provider => provider.name),
      [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: [...resolveBotAllowedBuiltinPluginIds(profile?.toolsetPolicy.catalog ?? [],
        profile?.toolsetPolicy.configured ?? [])],
    } : {}),
  };
}
