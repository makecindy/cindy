import type { McpProvider, McpProviderContext } from '@cindy/maker-core';
import type { McpTransport } from '../../shared/customMcp.js';
import { isPiCustomMcpProviderAvailable } from '../mcp-integrations/piMcpTransport.js';
import { CustomMcpProvider } from '../mcp-integrations/custom-mcp-provider.js';
import { getHarnessMcpCatalog } from './harnessMcpCatalog.js';

function isCustomMcpAvailable(input: {
  agentKind: McpProviderContext['agentKind'];
  remoteHostId?: string | null;
  provider: McpProvider;
  custom?: { transport: McpTransport };
}): boolean {
  if (input.provider instanceof CustomMcpProvider && input.provider.supportsApps) return true;
  if (input.custom?.transport === 'stdio') return false;
  if (input.agentKind === 'codex') {
    return !input.remoteHostId && input.custom?.transport !== 'sse';
  }
  if (input.agentKind === 'pi' && input.custom) {
    return isPiCustomMcpProviderAvailable(input.provider, { remoteHostId: input.remoteHostId });
  }
  return true;
}

export function buildBotMcpCatalog(input: {
  agentKind: McpProviderContext['agentKind'];
  remoteHostId?: string | null;
  providers: readonly McpProvider[];
  builtinNames: readonly string[];
  customServers: readonly { id: string; transport: McpTransport; updatedAt: number }[];
}) {
  const builtinNames = new Set(input.builtinNames);
  const customServers = new Map(input.customServers.map((entry) => [entry.id, entry]));
  const providers = [...new Map(input.providers.map((provider) => {
    const builtin = builtinNames.has(provider.name) && provider.name !== 'companion_connections';
    const custom = customServers.get(provider.name);
    const available = builtin || isCustomMcpAvailable({
      agentKind: input.agentKind,
      remoteHostId: input.remoteHostId,
      provider,
      custom,
    });
    return [provider.name, {
      name: provider.name,
      source: builtin ? 'builtin' as const : 'custom' as const,
      available,
      generation: builtin ? 'builtin:1'
        : custom ? `${custom.transport}:${custom.updatedAt}` : 'custom:unknown',
    }];
  })).values()];
  const harness = getHarnessMcpCatalog(input);
  return [...providers.filter((provider) => !harness.some((entry) => entry.name === provider.name)), ...harness];
}
