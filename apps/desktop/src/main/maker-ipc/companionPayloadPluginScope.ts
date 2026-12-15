import type { CompanionPayloadTarget } from '../cindy-brain/runtimeControl.js';
import type { CompanionPayloadScope } from '../../shared/pluginRuntime.js';
import { hasCompanionPayloadPluginsFor, readCompanionPayloadGrants } from '../maker-host/runtime-plugin-settings.js';
import { captureLocalCompanionConversation, captureLocalCompanionDelegation } from './botCanonicalSessionRegistry.js';

export async function readCompanionPayloadTargets(
  sessionId: string, signal?: AbortSignal,
): Promise<CompanionPayloadTarget[]> {
  const main = captureLocalCompanionConversation(sessionId);
  const delegated = captureLocalCompanionDelegation(sessionId);
  const canonical = await main();
  const scope: CompanionPayloadScope = canonical ? 'main' : 'delegations';
  if (signal?.aborted || !hasCompanionPayloadPluginsFor(scope)) return [];
  const read = canonical ? main : delegated;
  const link = canonical ?? await read();
  if (!link || signal?.aborted) return [];
  const isConversationCurrent = async () => {
    if (scope === 'delegations' && await main()) return false;
    const latest = await read();
    return latest?.linkId === link.linkId && latest.botId === link.botId;
  };
  return Object.entries(readCompanionPayloadGrants(link.botId, scope)).map(([pluginId, grant]) => ({
    pluginId,
    onFailure: 'allow' as const,
    payloadScope: {
      grant,
      isConversationCurrent,
      isGrantCurrent: () => !signal?.aborted && readCompanionPayloadGrants(link.botId, scope)[pluginId] === grant,
    },
  }));
}
