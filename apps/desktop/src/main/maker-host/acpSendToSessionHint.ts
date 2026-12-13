import type { EngineKind, McpProvider, McpProviderContext } from '@cindy/maker-core';
import { resolveAgentSendToSessionHint, type AgentSendToSessionHint } from '@cindy/maker-shared/agent-input-projection';
import { readAgentCapabilityCatalog } from './agentCapabilityCatalog.js';

export async function readAcpSendToSessionHint(input: {
  agentKind: EngineKind;
  providers: readonly McpProvider[];
  context: McpProviderContext & { remoteHostId?: string | null };
  reviewMode?: boolean;
  supportsRemote?: boolean;
  hasAcceptedHelper(): boolean;
  isCurrent(): boolean;
}): Promise<AgentSendToSessionHint | undefined> {
  const { context } = input;
  if (input.agentKind !== 'acp' || context.remoteHostId || input.reviewMode
    || !input.isCurrent() || !input.hasAcceptedHelper()) return undefined;
  const providers = input.providers.filter(provider => provider.name === 'cindy_helper');
  const report = await readAgentCapabilityCatalog(providers, context,
    { server: 'cindy_helper', toolName: 'send_to_session' });
  if (!input.isCurrent() || !input.hasAcceptedHelper() || !report.ok
    || !('discovery' in report) || !report.discovery || typeof report.discovery !== 'object'
    || !('content' in report.discovery) || !Array.isArray(report.discovery.content)) return undefined;
  for (const block of report.discovery.content) {
    if (block.type !== 'text') continue;
    try {
      const discovery = JSON.parse(block.text);
      if (discovery.ok === true && discovery.tool?.name === 'send_to_session') {
        return resolveAgentSendToSessionHint({
          agentKind: 'acp',
          hasHelperMcp: true,
          hasSendToSession: true,
          supportsRemote: input.supportsRemote,
        });
      }
    } catch {}
  }
  return undefined;
}
