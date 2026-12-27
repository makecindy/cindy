import { createId } from '@paralleldrive/cuid2';
import { and, eq, inArray } from 'drizzle-orm';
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
  readAgentHandoffHistoryPage,
  type AgentHandoffHistoryRow,
} from '../agentHandoffHistory.js';
import { listBotRecallSessionIds } from '../botHistoryScope.js';
import type { DbClient } from '../client/DbClient.js';
import { botSessionLinks, messages, sessions } from '../schema.js';

export const BOT_CANONICAL_ROTATE_HANDOFF_SOURCE_LIMIT = 80;
export const BOT_CANONICAL_ROTATE_HANDOFF_MAX_BYTES = 24 * 1024;
export const BOT_CANONICAL_ROTATE_HANDOFF_CONTEXT_WINDOW = 24_000;

export interface BotCanonicalRotationHandoffMarker {
  id: string;
  clientId: string;
  content: string;
  expectedClearedAt?: number | null;
}

export interface BuiltBotNativeRotationHandoff {
  handoff: string;
  handoffCoverage: HandoffCoverage;
  clearedAt: number | null;
  sourceUserClientId: string | null;
  sourceAgentKind: 'cc' | 'codex' | 'pi' | 'acp';
  sourceModel: string | null;
  sourceProviderId: string | null;
  marker: BotCanonicalRotationHandoffMarker;
}

export interface BuildBotNativeRotationHandoffInput {
  client: DbClient;
  assertCurrent?: () => void;
  botId?: string;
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

function resolveArchivedBoundary(
  sessionArchivedAt: number | null | undefined,
  linkArchivedAt: number | null | undefined,
): number | null {
  const sessionTs =
    typeof sessionArchivedAt === 'number' && Number.isFinite(sessionArchivedAt)
      ? sessionArchivedAt
      : null;
  const linkTs =
    typeof linkArchivedAt === 'number' && Number.isFinite(linkArchivedAt) ? linkArchivedAt : null;
  if (sessionTs !== null && linkTs !== null) return Math.min(sessionTs, linkTs);
  return sessionTs ?? linkTs;
}

function resolveEffectiveClearedAt(
  status: string | null | undefined,
  clearedAt: number | null | undefined,
  archivedAt: number | null,
  hasStoredMessages: boolean,
): number | null {
  if (typeof clearedAt !== 'number' || !Number.isFinite(clearedAt)) return null;
  if (status === 'archived' && archivedAt !== null && clearedAt > archivedAt && !hasStoredMessages) {
    return null;
  }
  return clearedAt;
}

async function loadRecentRotationMessages(
  client: DbClient,
  sessionIds: readonly string[],
  botId?: string,
  assertCurrent?: () => void,
): Promise<{ rows: AgentHandoffHistoryRow[]; maxClearedAt: number | null }> {
  const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
  if (uniqueIds.length === 0) return { rows: [], maxClearedAt: null };
  assertCurrent?.();
  let sessionRows: Array<{
    id: string;
    status: string | null;
    clearedAt: number | null;
    archivedAt: number | null;
  }>;
  try {
    sessionRows = await client.drizzle
      .select({
        id: sessions.id,
        status: sessions.status,
        clearedAt: sessions.clearedAt,
        archivedAt: sessions.archivedAt,
      })
      .from(sessions)
      .where(inArray(sessions.id, uniqueIds));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such column/i.test(message)) throw error;
    assertCurrent?.();
    const fallbackRows = await client.drizzle
      .select({
        id: sessions.id,
        status: sessions.status,
        clearedAt: sessions.clearedAt,
      })
      .from(sessions)
      .where(inArray(sessions.id, uniqueIds));
    sessionRows = fallbackRows.map(row => ({ ...row, archivedAt: null }));
  }
  const linkArchivedBySession = new Map<string, number>();
  if (uniqueIds.length > 1 || sessionRows.some(row => row.status === 'archived')) {
    try {
      assertCurrent?.();
      const linkRows = await client.drizzle
        .select({
          sessionId: botSessionLinks.sessionId,
          archivedAt: botSessionLinks.archivedAt,
        })
        .from(botSessionLinks)
        .where(
          botId
            ? and(
                eq(botSessionLinks.botId, botId),
                inArray(botSessionLinks.sessionId, uniqueIds),
              )
            : inArray(botSessionLinks.sessionId, uniqueIds),
        );
      for (const linkRow of linkRows) {
        if (typeof linkRow.archivedAt === 'number' && Number.isFinite(linkRow.archivedAt)) {
          const prev = linkArchivedBySession.get(linkRow.sessionId);
          if (prev === undefined || linkRow.archivedAt < prev) {
            linkArchivedBySession.set(linkRow.sessionId, linkRow.archivedAt);
          }
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/no such table/i.test(message)) throw error;
    }
  }
  const archivedPostClearCandidateIds: string[] = [];
  for (const row of sessionRows) {
    const archivedBoundary = resolveArchivedBoundary(
      row.archivedAt,
      linkArchivedBySession.get(row.id) ?? null,
    );
    if (
      row.status === 'archived'
      && archivedBoundary !== null
      && typeof row.clearedAt === 'number'
      && Number.isFinite(row.clearedAt)
      && row.clearedAt > archivedBoundary
    ) {
      archivedPostClearCandidateIds.push(row.id);
    }
  }
  const sessionsWithStoredMessages = new Set<string>();
  if (archivedPostClearCandidateIds.length > 0) {
    try {
      assertCurrent?.();
      const storedRows = await client.drizzle
        .selectDistinct({ sessionId: messages.sessionId })
        .from(messages)
        .where(inArray(messages.sessionId, archivedPostClearCandidateIds));
      for (const storedRow of storedRows) {
        sessionsWithStoredMessages.add(storedRow.sessionId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/no such table/i.test(message)) throw error;
    }
  }
  let maxClearedAt: number | null = null;
  for (const row of sessionRows) {
    const archivedBoundary = resolveArchivedBoundary(
      row.archivedAt,
      linkArchivedBySession.get(row.id) ?? null,
    );
    const effectiveClearedAt = resolveEffectiveClearedAt(
      row.status,
      row.clearedAt,
      archivedBoundary,
      sessionsWithStoredMessages.has(row.id),
    );
    if (effectiveClearedAt !== null && (maxClearedAt === null || effectiveClearedAt > maxClearedAt)) {
      maxClearedAt = effectiveClearedAt;
    }
  }
  const after = maxClearedAt !== null
    ? { createdAt: maxClearedAt, rowid: Number.MAX_SAFE_INTEGER }
    : undefined;
  const readMessages = async (id: string) => {
    assertCurrent?.();
    const page = await readAgentHandoffHistoryPage(id, {
      limit: BOT_CANONICAL_ROTATE_HANDOFF_SOURCE_LIMIT, after, client, assertCurrent,
    });
    return page.messages;
  };
  if (uniqueIds.length === 1) {
    const rows = await readMessages(uniqueIds[0]!);
    return {
      rows: maxClearedAt === null ? rows : rows.filter(row => row.createdAt > maxClearedAt),
      maxClearedAt,
    };
  }
  const combined: AgentHandoffHistoryRow[] = [];
  for (const id of uniqueIds) {
    const rows = await readMessages(id);
    for (const row of rows) {
      if (maxClearedAt === null || row.createdAt > maxClearedAt) {
        combined.push(row);
      }
    }
  }
  combined.sort((a, b) => (a.createdAt - b.createdAt) || ((a.rowid ?? 0) - (b.rowid ?? 0)));
  return {
    rows: combined.slice(-BOT_CANONICAL_ROTATE_HANDOFF_SOURCE_LIMIT),
    maxClearedAt,
  };
}

export async function buildBotNativeRotationHandoff(
  input: BuildBotNativeRotationHandoffInput,
): Promise<BuiltBotNativeRotationHandoff | null> {
  const sourceSessionIds = [input.sessionId, ...(input.extraSourceSessionIds ?? [])];
  const { rows: recentMessages, maxClearedAt } = await loadRecentRotationMessages(
    input.client,
    sourceSessionIds,
    input.botId,
    input.assertCurrent,
  );
  input.assertCurrent?.();
  if (recentMessages.length === 0) return null;

  let agentKind = input.agentKind;
  let model = input.model;
  let providerId = input.providerId;
  if (agentKind === undefined || model === undefined || providerId === undefined) {
    input.assertCurrent?.();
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

  input.assertCurrent?.();
  const recall = await listBotRecallSessionIds(
    input.sessionId,
    COMPANION_SESSION_IDS_LIMIT,
    input.client,
    input.assertCurrent,
  ).catch(() => ({ sessionIds: [input.sessionId], chatsTruncated: false }));
  input.assertCurrent?.();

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
    expectedClearedAt: maxClearedAt,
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
    clearedAt: maxClearedAt,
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
    event.assertCurrent();
    if (event.retargetedImBindings > 0) {
      try {
        await bindingStore.retargetSession(previousSessionId, event.nextSessionId);
      } catch (error) {
        event.assertCurrent();
        event.warn('Failed to retarget in-memory IM binding after canonical restore', {
          botId: event.botId,
          previousSessionId,
          nextSessionId: event.nextSessionId,
          error: String(error),
        });
      }
      event.assertCurrent();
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
        event.assertCurrent();
        event.warn('Failed to retarget Feishu schedule grants after canonical restore', {
          botId: event.botId,
          previousSessionId,
          nextSessionId: event.nextSessionId,
          scheduleCount: event.retargetedScheduleIds.length,
          error: String(error),
        });
      }
      event.assertCurrent();
    }
  }
}
