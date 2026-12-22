import { isBotMcpServerAllowed, type CreateSessionOptions } from '@cindy/maker-core';
import { CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY, CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY } from '../mcp-integrations/codexBuiltinToolPolicy.js';
import { RUNTIME_MCP_NAMES_KEY } from './agentCapabilityCatalog.js';
import { resolveBotAllowedBuiltinPluginIds } from './plugins/types.js';
import type { BotProfileRuntimeSnapshot } from '../maker-ipc/botProfileRuntime.js';

export function applyBotRuntimeToolPolicy(opts: CreateSessionOptions, snapshot: BotProfileRuntimeSnapshot | null,
  disabledPlugins: string[], mcpProviders: readonly { name: string }[]) {
  const profile = opts.botRuntimeProfile;
  const orcaRole = opts.vendorOptions?.orcaRole;
  const isOrcaSession = orcaRole === 'lead' || orcaRole === 'worker';
  const mergedDisabled = [...new Set([...disabledPlugins, ...(snapshot?.disabledToolsets ?? [])])];
  const effectiveDisabled = isOrcaSession
    ? mergedDisabled.filter((id) => id !== 'collab')
    : mergedDisabled;
  const allowedMcpNames = snapshot && !profile?.projectContext
    ? mcpProviders.filter(provider => {
        if (orcaRole === 'lead' && provider.name === 'cindy_orca') return true;
        if (orcaRole === 'worker' && (provider.name === 'orca_worker_bridge' || provider.name === 'cindy_orca')) return true;
        return isBotMcpServerAllowed(profile?.mcpPolicy, provider.name);
      }).map(provider => provider.name)
    : undefined;
  const allowedBuiltinPlugins = snapshot && !profile?.projectContext
    ? [...new Set([
        ...resolveBotAllowedBuiltinPluginIds(profile?.toolsetPolicy.catalog ?? [],
          profile?.toolsetPolicy.configured ?? []),
        ...(isOrcaSession ? ['collab'] : []),
      ])]
    : undefined;
  opts.vendorOptions = {
    ...opts.vendorOptions,
    [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: effectiveDisabled,
    ...(snapshot && !profile?.projectContext ? {
      [RUNTIME_MCP_NAMES_KEY]: allowedMcpNames,
      [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: allowedBuiltinPlugins,
    } : {}),
  };
}
