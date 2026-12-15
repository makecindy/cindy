import { createId } from '@paralleldrive/cuid2';
import { eq } from 'drizzle-orm';
import { dbToMakerEngineKind } from '../../../shared/agentKindConversion.js';
import { bindingStore } from '../../im/binding.js';
import {
  buildHandoff,
  COMPANION_SESSION_IDS_LIMIT,
  type HandoffCoverage,
  type HandoffSourceMessage,
} from '../../maker-ipc/agentHandoff.js';
import { retargetScheduleGrants } from '../../scheduler-host/feishuDeliveryStore.js';
import {
  listMessagesForAgentHandoff,
  type AgentHandoffHistoryRow,
} from '../agentHandoffHistory.js';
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

export interface BuiltBotNativeRotationHandoff {
  handoff: string;
  handoffCoverage: HandoffCoverage;
  sourceUserClientId: string | null;
  sourceAgentKind: 'cc' | 'codex' | 'pi' | 'acp';
  sourceModel: string | null;
  sourceProviderId: string | null;
  marker: BotCanonicalRotationHandoffMarker;
}

export interface BuildBotNativeRotationHandoffInput {
  client: DbClient;
  sessionId: string;
  extraSourceSessionIds?: readonly string[];
  agentKind?: string | null;
  model?: string | null;
  providerId?: string | null;
  sdkSessionId?: string | null;
}

export interface BotCanonicalRotatedRuntimeEvent {
  botId: string;
  previousSessionIds: readonly string[];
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

export function normalizeBotRotationDbAgentKind(
  agentKind: string | null | undefined,
): 'cc' | 'codex' | 'pi' | 'acp' {
  if (agentKind === 'codex') return 'codex';
  if (agentKind === 'pi') return 'pi';
  if (agentKind === 'acp') return 'acp';
  return 'cc';
}

async function loadRecentRotationMessages(
  client: DbClient,
  sessionIds: readonly string[],
): Promise<AgentHandoffHistoryRow[]> {
  const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  if (uniqueIds.length === 1) {
    return listMessagesForAgentHandoff(
      uniqueIds[0]!,
      BOT_CANONICAL_ROTATE_HANDOFF_SOURCE_LIMIT,
      undefined,
      undefined,
      undefined,
      client,
    );
  }
  const combined: AgentHandoffHistoryRow[] = [];
  for (const id of uniqueIds) {
    const rows = await listMessagesForAgentHandoff(
      id,
      BOT_CANONICAL_ROTATE_HANDOFF_SOURCE_LIMIT,
      undefined,
      undefined,
      undefined,
      client,
    );
    combined.push(...rows);
  }
  combined.sort((a, b) => a.createdAt - b.createdAt);
  return combined.slice(-BOT_CANONICAL_ROTATE_HANDOFF_SOURCE_LIMIT);
}

export async function buildBotNativeRotationHandoff(
  input: BuildBotNativeRotationHandoffInput,
): Promise<BuiltBotNativeRotationHandoff | null> {
  const sourceSessionIds = [input.sessionId, ...(input.extraSourceSessionIds ?? [])];
  const recentMessages = await loadRecentRotationMessages(input.client, sourceSessionIds);
  if (recentMessages.length === 0) return null;

  let agentKind = input.agentKind;
  let model = input.model;
  let providerId = input.providerId;
  if (agentKind === undefined || model === undefined || providerId === undefined) {
    const [row] = await input.client.drizzle
      .select({
        agentKind: sessions.agentKind,
        model: sessions.model,
        providerId: sessions.providerId,
      })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .limit(1);
    agentKind ??= row?.agentKind ?? null;
    if (model === undefined) model = row?.model ?? null;
    if (providerId === undefined) providerId = row?.providerId ?? null;
  }

  const recall = await listBotRecallSessionIds(
    input.sessionId,
    COMPANION_SESSION_IDS_LIMIT,
    input.client,
  ).catch(() => ({ sessionIds: [input.sessionId], chatsTruncated: false }));

  const companionSessionIds = [
    ...new Set([input.sessionId, ...recall.sessionIds]),
  ].slice(0, COMPANION_SESSION_IDS_LIMIT);

  const normalizedKind = normalizeBotRotationDbAgentKind(agentKind);
  const makerEngineKind = dbToMakerEngineKind(normalizedKind);
  const label = engineLabel(normalizedKind);

  const built = buildHandoff(recentMessages as HandoffSourceMessage[], {
    fromLabel: label,
    toLabel: label,
    fromAgentKind: makerEngineKind,
    toAgentKind: makerEngineKind,
    sessionId: input.sessionId,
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

  let sourceUserClientId: string | null = null;
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const row = recentMessages[i];
    if (row && row.role === 'user' && typeof row.clientId === 'string' && row.clientId) {
      sourceUserClientId = row.clientId;
      break;
    }
  }

  const marker: BotCanonicalRotationHandoffMarker = {
    id: createId(),
    clientId: `context-rebuild:canonical-rotation:${createId()}`,
    content: JSON.stringify({
      handoff: built.handoff,
      handoffCoverage: built.handoffCoverage,
      consumed: false,
      reason: 'canonical-rotation',
      sourceUserClientId,
      ...(input.sdkSessionId ? { sourceSdkSessionId: input.sdkSessionId } : {}),
      sourceAgentKind: normalizedKind,
      sourceModel: model ?? null,
      sourceProviderId: providerId ?? null,
    }),
  };

  return {
    handoff: built.handoff,
    handoffCoverage: built.handoffCoverage,
    sourceUserClientId,
    sourceAgentKind: normalizedKind,
    sourceModel: model ?? null,
    sourceProviderId: providerId ?? null,
    marker,
  };
}

export async function syncPostCanonicalRotationRuntime(
  event: BotCanonicalRotatedRuntimeEvent,
): Promise<void> {
  const previousIds = [...new Set(event.previousSessionIds.filter(id => id && id !== event.nextSessionId))];
  for (const previousSessionId of previousIds) {
    if (event.retargetedImBindings > 0) {
      try {
        await bindingStore.retargetSession(previousSessionId, event.nextSessionId);
      } catch (error) {
        event.warn('Failed to retarget in-memory IM binding after canonical restore', {
          botId: event.botId,
          previousSessionId,
          nextSessionId: event.nextSessionId,
          error: String(error),
        });
      }
    }
    if (event.retargetedScheduleIds.length > 0) {
      try {
        await retargetScheduleGrants(
          previousSessionId,
          event.nextSessionId,
          event.retargetedScheduleIds,
          { assertCurrent: event.assertCurrent, assertWritable: event.assertWritable },
        );
      } catch (error) {
        event.warn('Failed to retarget Feishu schedule grants after canonical restore', {
          botId: event.botId,
          previousSessionId,
          nextSessionId: event.nextSessionId,
          scheduleCount: event.retargetedScheduleIds.length,
          error: String(error),
        });
      }
    }
  }
}
