import { createId } from '@paralleldrive/cuid2';
import { eq } from 'drizzle-orm';
import { dbToMakerEngineKind } from '../../../shared/agentKindConversion.js';
import { bindingStore } from '../../im/binding.js';
import {
  buildHandoff,
  COMPANION_SESSION_IDS_LIMIT,
  type HandoffSourceMessage,
} from '../../maker-ipc/agentHandoff.js';
import { retargetScheduleGrants } from '../../scheduler-host/feishuDeliveryStore.js';
import { listMessagesForAgentHandoff } from '../agentHandoffHistory.js';
import { listBotRecallSessionIds } from '../botHistoryScope.js';
import type { DbClient } from '../client/DbClient.js';
import { sessions } from '../schema.js';

export const BOT_CANONICAL_ROTATE_HANDOFF_SOURCE_LIMIT = 80;
export const BOT_CANONICAL_ROTATE_HANDOFF_MAX_BYTES = 24 * 1024;
export const BOT_CANONICAL_ROTATE_HANDOFF_CONTEXT_WINDOW = 24_000;

export interface BotCanonicalRotationHandoffMarker {
  id: string;
  clientId: string;
  content: string;
}

export interface BuildBotCanonicalRotationHandoffInput {
  client: DbClient;
  previousSessionId: string;
  nextSessionId: string;
  nextAgentKind: string;
}

export interface BotCanonicalRotatedRuntimeEvent {
  botId: string;
  previousSessionId: string;
  nextSessionId: string;
  retargetedScheduleIds: string[];
  retargetedImBindings: number;
  retargetedDelegations: number;
  assertCurrent: () => void;
  assertWritable?: () => void;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

function engineLabel(agentKind: string | null | undefined): string {
  if (agentKind === 'codex') return 'Codex';
  if (agentKind === 'pi') return 'Pi';
  if (agentKind === 'acp') return 'ACP';
  return 'Claude Code';
}

export async function buildBotCanonicalRotationHandoff(
  input: BuildBotCanonicalRotationHandoffInput,
): Promise<BotCanonicalRotationHandoffMarker | null> {
  const recentMessages = await listMessagesForAgentHandoff(
    input.previousSessionId,
    BOT_CANONICAL_ROTATE_HANDOFF_SOURCE_LIMIT,
    undefined,
    undefined,
    undefined,
    input.client,
  );
  if (recentMessages.length === 0) return null;

  const [previousRow] = await input.client.drizzle
    .select({ agentKind: sessions.agentKind, model: sessions.model, providerId: sessions.providerId })
    .from(sessions)
    .where(eq(sessions.id, input.previousSessionId))
    .limit(1);

  const recall = await listBotRecallSessionIds(
    input.previousSessionId,
    COMPANION_SESSION_IDS_LIMIT,
    input.client,
  ).catch(() => ({ sessionIds: [input.previousSessionId], chatsTruncated: false }));

  const companionSessionIds = [
    ...new Set([input.previousSessionId, ...recall.sessionIds]),
  ].slice(0, COMPANION_SESSION_IDS_LIMIT);

  const built = buildHandoff(recentMessages as HandoffSourceMessage[], {
    fromLabel: engineLabel(previousRow?.agentKind),
    toLabel: engineLabel(input.nextAgentKind),
    fromAgentKind: dbToMakerEngineKind(previousRow?.agentKind),
    toAgentKind: dbToMakerEngineKind(input.nextAgentKind),
    sessionId: input.nextSessionId,
    reason: 'canonical-rotation',
    companion: true,
    companionSessionIds,
    companionSessionIdsTruncated: recall.chatsTruncated,
    compactMode: true,
    targetContextWindow: BOT_CANONICAL_ROTATE_HANDOFF_CONTEXT_WINDOW,
    maxUtf8Bytes: BOT_CANONICAL_ROTATE_HANDOFF_MAX_BYTES,
    sqlTruncated: true,
  });

  if (!built.handoff.trim()) return null;

  return {
    id: createId(),
    clientId: `context-rebuild:canonical-rotation:${createId()}`,
    content: JSON.stringify({
      handoff: built.handoff,
      handoffCoverage: built.handoffCoverage,
      consumed: false,
      reason: 'canonical-rotation',
      sourceUserClientId: null,
      previousCanonicalSessionId: input.previousSessionId,
      ...(previousRow?.agentKind ? { sourceAgentKind: previousRow.agentKind } : {}),
      ...(previousRow?.model !== undefined ? { sourceModel: previousRow.model } : {}),
      ...(previousRow?.providerId !== undefined ? { sourceProviderId: previousRow.providerId } : {}),
    }),
  };
}

export async function syncPostCanonicalRotationRuntime(
  event: BotCanonicalRotatedRuntimeEvent,
): Promise<void> {
  if (event.retargetedImBindings > 0) {
    try {
      await bindingStore.retargetSession(event.previousSessionId, event.nextSessionId);
    } catch (error) {
      event.warn('Failed to retarget in-memory IM binding after canonical rotation', {
        botId: event.botId,
        previousSessionId: event.previousSessionId,
        nextSessionId: event.nextSessionId,
        error: String(error),
      });
    }
  }
  if (event.retargetedScheduleIds.length > 0) {
    try {
      await retargetScheduleGrants(
        event.previousSessionId,
        event.nextSessionId,
        event.retargetedScheduleIds,
        { assertCurrent: event.assertCurrent, assertWritable: event.assertWritable },
      );
    } catch (error) {
      event.warn('Failed to retarget Feishu schedule grants after canonical rotation', {
        botId: event.botId,
        previousSessionId: event.previousSessionId,
        nextSessionId: event.nextSessionId,
        scheduleCount: event.retargetedScheduleIds.length,
        error: String(error),
      });
    }
  }
}
