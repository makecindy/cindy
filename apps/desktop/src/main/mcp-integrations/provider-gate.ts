import type { LiziMcpProvider, LiziMcpSessionContext } from '@cindy/mcps';
import type { PluginRegistry } from '../maker-host/plugins/plugin-registry.js';
import { pluginIdForProviderName } from '../maker-host/plugins/builtin-plugins.js';
import { GLOBAL_PLUGIN_IDS } from '../maker-host/plugins/types.js';
import { isFrozenBuiltinPluginAllowed } from './codexBuiltinToolPolicy.js';

export function gateBuiltinMcpProviders(providers: LiziMcpProvider[], getPluginRegistry: () => PluginRegistry): LiziMcpProvider[] {
  return providers.map((p) => {
    const originalIsEnabled = p.isEnabled;
    const pluginId = pluginIdForProviderName(p.name);
    const declaration = getPluginRegistry().getPlugins().find((entry) => entry.id === pluginId);
    return {
      ...p,
      capability: {
        title: declaration?.name ?? p.name,
        description: declaration?.description ?? '',
        source: 'builtin' as const,
      },
      isEnabled: (ctx: LiziMcpSessionContext) => {
        const deferOrdinaryGate =
          (ctx.agentKind === 'codex' || ctx.agentKind === 'pi')
          && !ctx.workingDir
          && !GLOBAL_PLUGIN_IDS.has(pluginId);
        const keepOrcaProviderStable = pluginId === 'collab';
        if (!isFrozenBuiltinPluginAllowed(ctx.vendorOptions, pluginId)) {
          return false;
        }
        if (
          !keepOrcaProviderStable &&
          !deferOrdinaryGate &&
          !getPluginRegistry().isEnabled(pluginId, ctx.workingDir)
        ) {
          return false;
        }
        return originalIsEnabled?.(ctx) ?? true;
      },
    };
  });
}
