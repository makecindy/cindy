import type { CompanionPayloadTarget } from '../cindy-brain/runtimeControl.js';
import { readCompanionPayloadGrants } from '../maker-host/runtime-plugin-settings.js';
import { captureLocalCompanionConversation } from './botCanonicalSessionRegistry.js';

/** Only the local owner's authoritative canonical link can supply companion payload grants. */
export async function readCompanionPayloadTargets(
  sessionId: string, signal?: AbortSignal,
): Promise<CompanionPayloadTarget[]> {
  const read = captureLocalCompanionConversation(sessionId);
  const link = await read();
  if (!link || signal?.aborted) return [];
  const isConversationCurrent = async () => {
    const latest = await read();
    return latest?.linkId === link.linkId && latest.botId === link.botId;
  };
  return Object.entries(readCompanionPayloadGrants(link.botId)).map(([pluginId, grant]) => ({
    pluginId,
    onFailure: 'allow' as const,
    payloadScope: {
      grant,
      isConversationCurrent,
      isGrantCurrent: () => !signal?.aborted && readCompanionPayloadGrants(link.botId)[pluginId] === grant,
    },
  }));
}
