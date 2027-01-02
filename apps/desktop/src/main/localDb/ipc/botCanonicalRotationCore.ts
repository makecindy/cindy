import { onBotRotationIntervalChanged } from '../../maker-host/collaborationSettingsCore.js';
import { defaultBotRotation, type BotRotationSettings } from '../../../shared/botRotationSettings.js';
import { readRotationContext } from '../../maker-ipc/botRotationContext.js';
import { createId } from '@paralleldrive/cuid2';
import { and, eq, inArray } from 'drizzle-orm';
import { extractIpcError } from '../../../shared/ipcError.js';
import { invalidateShownCards } from '../../git-context/shownCards.js';
import type { AgentHandoffPendingRegistry } from '../../maker-ipc/agentHandoff.js';
import { coordinateBotCanonicalReplacement } from '../../maker-ipc/botCanonicalReplacementCoordinator.js';
import { resolveBotCanonicalSession } from '../../maker-ipc/botCanonicalSessionRegistry.js';
import { isSessionClearInProgress } from '../../maker-ipc/clearSessionBoundary.js';
import { captureScheduleOrigins, replayScheduleOriginMoves, type ScheduleOriginRestorePorts } from './botScheduleOriginRestoreCore.js';
import type { DbClient } from '../client/DbClient.js';
import { runAsBackgroundDbRpc } from '../client/rpcAdmission.js';
import type {
  BotsRestoreRotatedCanonicalSessionPatch,
  BotsRestoreRotatedCanonicalSessionResult,
  ContextRebuildArgs,
} from '../client/tx/types.js';
import { commitContextRebuildWithPorts } from '../contextRebuildPersistence.js';
import { projectSessionRuntimeFields } from '../mapper.js';
import { botDelegations, sessions } from '../schema.js';
import {
  noteSessionHidden,
  noteSessionNotificationsMuted,
} from '../sessionFlagRegistry.js';
import {
  buildBotNativeRotationHandoff,
  syncPostCanonicalRotationRuntime,
} from './botCanonicalRotationHandoff.js';
import { maintainBotSessionsSlimming } from './botSessionSlimmingCore.js';

export const BOT_CANONICAL_ROTATE_SOFT_MESSAGES = defaultBotRotation.softMessages;
export const BOT_CANONICAL_ROTATE_HARD_MESSAGES = defaultBotRotation.hardMessages;
export const BOT_CANONICAL_ROTATE_SOFT_BYTES = defaultBotRotation.softBytes;
export const BOT_CANONICAL_ROTATE_HARD_BYTES = defaultBotRotation.hardBytes;
export const BOT_CANONICAL_ROTATE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES = 40;
export const BOT_CANONICAL_ROTATE_IDLE_MS = defaultBotRotation.idleMinutes * 60_000;
export const BOT_CANONICAL_RESTORE_INITIAL_DELAY_MS = 5_000;
export const BOT_CANONICAL_ROTATE_INITIAL_DELAY_MS = 90_000;
export const BOT_CANONICAL_ROTATE_INTERVAL_MS = defaultBotRotation.intervalMinutes * 60_000;

export type BotCanonicalRotationReason =
  | 'hard-messages'
  | 'hard-bytes'
  | 'soft-messages'
  | 'soft-bytes'
  | 'context-tokens'
  | 'age';

export interface BotCanonicalRotationPolicy {
  softMessages: number;
  hardMessages: number;
  softBytes: number;
  hardBytes: number;
  maxAgeMs: number;
  ageMinMessages: number;
  idleMs: number;
  contextTokens?: number;
}

export const DEFAULT_BOT_CANONICAL_ROTATION_POLICY: BotCanonicalRotationPolicy = {
  softMessages: BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
  hardMessages: BOT_CANONICAL_ROTATE_HARD_MESSAGES,
  softBytes: BOT_CANONICAL_ROTATE_SOFT_BYTES,
  hardBytes: BOT_CANONICAL_ROTATE_HARD_BYTES,
  maxAgeMs: BOT_CANONICAL_ROTATE_MAX_AGE_MS,
  ageMinMessages: BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES,
  idleMs: BOT_CANONICAL_ROTATE_IDLE_MS,
};

export interface BotCanonicalRotationMetrics {
  contextTokens?: number;
  messageCount: number;
  contentBytes: number;
  createdAt: number;
  lastActivityAt: number;
}

export type BotCanonicalRotationDecision =
  | { shouldRotate: false }
  | { shouldRotate: true; reason: BotCanonicalRotationReason };

export function evaluateBotCanonicalRotation(
  metrics: BotCanonicalRotationMetrics,
  now: number,
  policy: BotCanonicalRotationPolicy = DEFAULT_BOT_CANONICAL_ROTATION_POLICY,
): BotCanonicalRotationDecision {
  if (metrics.messageCount >= policy.hardMessages) {
    return { shouldRotate: true, reason: 'hard-messages' };
  }
  if (metrics.contentBytes >= policy.hardBytes) {
    return { shouldRotate: true, reason: 'hard-bytes' };
  }
  if (now - metrics.lastActivityAt < policy.idleMs) {
    return { shouldRotate: false };
  }
  if (policy.contextTokens !== undefined && Number.isSafeInteger(policy.contextTokens) && policy.contextTokens > 0
    && metrics.contextTokens !== undefined && Number.isSafeInteger(metrics.contextTokens)
    && metrics.contextTokens >= policy.contextTokens) {
    return { shouldRotate: true, reason: 'context-tokens' };
  }
  if (metrics.messageCount >= policy.softMessages) {
    return { shouldRotate: true, reason: 'soft-messages' };
  }
  if (metrics.contentBytes >= policy.softBytes) {
    return { shouldRotate: true, reason: 'soft-bytes' };
  }
  if (
    metrics.messageCount >= policy.ageMinMessages
    && now - metrics.createdAt >= policy.maxAgeMs
  ) {
    return { shouldRotate: true, reason: 'age' };
  }
  return { shouldRotate: false };
}

export type BotCanonicalRotationSessionPatch = BotsRestoreRotatedCanonicalSessionPatch & {
  status?: 'active' | 'archived';
  sdkSessionId?: null;
  contextTokens?: 0;
  archivedAt?: string | null;
  updatedAt: string;
  [key: string]: unknown;
};

export interface BotCanonicalRotationPorts {
  client: DbClient;
  assertCurrent(): void;
  assertWritable?: () => void;
  closeSession(sessionId: string): Promise<unknown>;
  onSessionPatched?(sessionId: string, patch: BotCanonicalRotationSessionPatch): void;
  onBotProfileChanged?(botId: string): void;
  hasDraft?(sessionId: string): Promise<boolean> | boolean;
  now?: () => number;
  policy?: BotCanonicalRotationPolicy;
  log?: {
    info?(message: string, fields?: Record<string, unknown>): void;
    warn?(message: string, fields?: Record<string, unknown>): void;
  };
}

type BotCanonicalPendingHandoffPorts = {
  pendingHandoff: Pick<AgentHandoffPendingRegistry, 'readGeneration' | 'clear'>;
};

function clearPendingHandoffIfUnchanged(
  pendingHandoff: BotCanonicalPendingHandoffPorts['pendingHandoff'],
  sessionId: string,
  generation: number,
): void {
  if (isSessionClearInProgress(sessionId)) return;
  if (pendingHandoff.readGeneration(sessionId) !== generation) return;
  pendingHandoff.clear(sessionId);
}

type NativeRotationPorts = BotCanonicalRotationPorts & {
  pendingHandoff: Pick<AgentHandoffPendingRegistry, 'readGeneration' | 'set' | 'clear'>;
  ensureQueueRestored?(sessionId: string): Promise<boolean>;
  hasPendingInput?(sessionId: string): boolean;
};

export interface BotCanonicalRotationOutcome {
  botId: string;
  sessionId: string;
  previousSdkSessionId: string;
  reason: BotCanonicalRotationReason;
  messageCount: number;
  contentBytes: number;
}

export interface BotCanonicalRestoreOutcome {
  botId: string;
  previousCanonicalSessionId: string;
  restoredCanonicalSessionId: string;
  restoredMessageCount: number;
}

function isHardRotationReason(reason: BotCanonicalRotationReason): boolean {
  return reason === 'hard-messages' || reason === 'hard-bytes';
}

async function hasActiveBotDelegation(client: DbClient, sessionId: string): Promise<boolean> {
  try {
    const rows = await client.drizzle
      .select({ id: botDelegations.id })
      .from(botDelegations)
      .where(
        and(
          eq(botDelegations.parentSessionId, sessionId),
          inArray(botDelegations.status, ['queued', 'running', 'waiting']),
        ),
      )
      .limit(1);
    return rows.length > 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return false;
    throw error;
  }
}

function isSkippableRotationError(error: unknown): boolean {
  const code = extractIpcError(error)?.code
    ?? (error
      && typeof error === 'object'
      && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined);
  return code === 'SESSION_RUNNING' || code === 'PRECONDITION_FAILED' || code === 'NOT_FOUND';
}

function parsePreviousCanonicalSessionId(payloadJson: string): string | null {
  try {
    const parsed = JSON.parse(payloadJson) as { previousCanonicalSessionId?: unknown } | null;
    if (
      parsed
      && typeof parsed.previousCanonicalSessionId === 'string'
      && parsed.previousCanonicalSessionId.trim()
    ) {
      return parsed.previousCanonicalSessionId.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export const BOT_CANONICAL_ROTATION_CANDIDATES_SQL = `SELECT bp.id AS botId,
       s.id AS sessionId
  FROM bot_profiles bp
  INNER JOIN bot_session_links bsl
    ON bsl.bot_id = bp.id AND bsl.role = 'canonical'
  INNER JOIN sessions s
    ON s.id = bsl.session_id
 WHERE bp.status = 'active'
   AND s.status = 'active'
   AND s.source = 'bot'
   AND s.sdk_session_id IS NOT NULL
   AND TRIM(s.sdk_session_id) != ''
 ORDER BY bp.id ASC, s.id ASC`;

export const BOT_CANONICAL_ROTATION_STATS_SQL = `WITH session_snapshot AS MATERIALIZED (
  SELECT id AS sessionId,
         sdk_session_id AS sdkSessionId,
         context_tokens AS contextTokens,
         cleared_at AS clearedAt,
         MAX(0, COALESCE(cleared_at, 0)) AS clearedBoundary,
         created_at AS createdAt,
         updated_at AS updatedAt,
         last_activity_at AS lastActivityAt
    FROM sessions
   WHERE id = ?
     AND status = 'active'
     AND source = 'bot'
     AND sdk_session_id IS NOT NULL
     AND TRIM(sdk_session_id) != ''
), latest_boundary AS MATERIALIZED (
  SELECT COALESCE(MAX(created_at), (SELECT clearedBoundary FROM session_snapshot)) AS boundaryAt
    FROM messages
   WHERE session_id = (SELECT sessionId FROM session_snapshot)
     AND created_at > (SELECT clearedBoundary FROM session_snapshot)
     AND role IN ('context_rebuild', 'agent_switch')
     AND (role = 'context_rebuild' OR rewind_at IS NULL)
)
SELECT s.sdkSessionId,
       s.contextTokens,
       s.clearedAt,
       s.createdAt,
       s.updatedAt,
       s.lastActivityAt,
       b.boundaryAt,
       COUNT(m.created_at) AS messageCount,
       COALESCE(SUM(octet_length(m.content)), 0) AS contentBytes,
       MIN(m.created_at) AS firstMessageAt,
       MAX(m.created_at) AS lastMessageAt
  FROM session_snapshot s
 CROSS JOIN latest_boundary b
  LEFT JOIN messages m
    ON m.session_id = s.sessionId
   AND m.rewind_at IS NULL
   AND m.created_at > b.boundaryAt
 HAVING COUNT(s.sessionId) > 0`;

interface NativeRotationCandidateRow {
  botId: string;
  sessionId: string;
}

interface NativeRotationStatsRow {
  contextTokens: number;
  sdkSessionId: string;
  clearedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number | null;
  boundaryAt: number;
  messageCount: number;
  contentBytes: number;
  firstMessageAt: number | null;
  lastMessageAt: number | null;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

interface RotatedBotCandidateRow {
  botId: string;
  currentSessionId: string;
  payloadJson: string;
}

interface RotatedEventRow {
  sessionId: string;
  payloadJson: string;
}

async function resolveRestoreChain(
  client: DbClient,
  botId: string,
  currentSessionId: string,
  initialPayloadJson: string,
): Promise<{ targetSessionId: string; transientSessionIds: string[] } | null> {
  const firstPrevious = parsePreviousCanonicalSessionId(initialPayloadJson);
  if (!firstPrevious || firstPrevious === currentSessionId) return null;

  const events = await client.query<RotatedEventRow>(
    `SELECT session_id AS sessionId, payload_json AS payloadJson
       FROM bot_lifecycle_events
      WHERE bot_id = ? AND event_type = 'canonical-rotated' AND session_id IS NOT NULL
      ORDER BY created_at DESC`,
    [botId],
  );
  const previousBySession = new Map<string, string>();
  for (const row of events) {
    if (!previousBySession.has(row.sessionId)) {
      const prev = parsePreviousCanonicalSessionId(row.payloadJson);
      if (prev) previousBySession.set(row.sessionId, prev);
    }
  }
  if (!previousBySession.has(currentSessionId)) {
    previousBySession.set(currentSessionId, firstPrevious);
  }

  const transientNewestFirst: string[] = [];
  const visited = new Set<string>();
  let cursor = currentSessionId;
  while (true) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const prev = previousBySession.get(cursor);
    if (!prev || visited.has(prev)) break;
    transientNewestFirst.push(cursor);
    cursor = prev;
  }

  if (transientNewestFirst.length === 0 || cursor === currentSessionId) return null;
  return {
    targetSessionId: cursor,
    transientSessionIds: transientNewestFirst.reverse(),
  };
}

type BotCanonicalRestorePorts = BotCanonicalRotationPorts & BotCanonicalPendingHandoffPorts & ScheduleOriginRestorePorts & {
  ensureQueueRestored(sessionId: string): Promise<boolean>;
  hasPendingInput(sessionId: string): boolean;
};

async function hasAnySessionDraft(
  ports: BotCanonicalRotationPorts,
  sessionIds: readonly string[],
): Promise<boolean> {
  if (!ports.hasDraft) return false;
  for (const sessionId of sessionIds) {
    if (await ports.hasDraft(sessionId)) return true;
    ports.assertCurrent();
  }
  return false;
}

export async function restoreRotatedBotCanonicalSessions(
  ports: BotCanonicalRestorePorts,
): Promise<BotCanonicalRestoreOutcome[]> {
  ports.assertCurrent();
  const now = (ports.now ?? Date.now)();

  let candidates: RotatedBotCandidateRow[];
  try {
    candidates = await ports.client.query<RotatedBotCandidateRow>(
      `SELECT bp.id AS botId,
              bp.canonical_session_id AS currentSessionId,
              e.payload_json AS payloadJson
         FROM bot_profiles bp
         INNER JOIN bot_session_links bsl
           ON bsl.bot_id = bp.id
          AND bsl.role = 'canonical'
          AND bsl.session_id = bp.canonical_session_id
         INNER JOIN bot_lifecycle_events e
           ON e.bot_id = bp.id
          AND e.session_id = bp.canonical_session_id
          AND e.event_type = 'canonical-rotated'
        WHERE bp.status = 'active'
        ORDER BY e.created_at DESC`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return [];
    throw error;
  }

  const seenBots = new Set<string>();
  const restored: BotCanonicalRestoreOutcome[] = [];
  const changedSchedules = new Set<string>();

  for (let index = 0; index < candidates.length; index += 1) {
    if (index > 0) {
      await yieldToEventLoop();
    }
    const candidate = candidates[index];
    if (seenBots.has(candidate.botId)) continue;
    seenBots.add(candidate.botId);
    ports.assertCurrent();

    const chain = await resolveRestoreChain(
      ports.client,
      candidate.botId,
      candidate.currentSessionId,
      candidate.payloadJson,
    );
    ports.assertCurrent();
    if (!chain) continue;

    if (await hasAnySessionDraft(ports, chain.transientSessionIds)) continue;
    ports.assertCurrent();

    try {
      if (!await ports.ensureQueueRestored(candidate.currentSessionId)) continue;
      ports.assertCurrent();
      const outcome = await coordinateBotCanonicalReplacement(
        candidate.currentSessionId,
        async () => {
          ports.assertCurrent();
          if (ports.hasPendingInput(candidate.currentSessionId)) return null;
          const handoffGenerations = new Map<string, number>();
          for (const id of new Set([chain.targetSessionId, ...chain.transientSessionIds])) {
            handoffGenerations.set(id, ports.pendingHandoff.readGeneration(id));
          }
          const [targetRow] = await ports.client.drizzle
            .select({
              id: sessions.id,
              source: sessions.source,
              status: sessions.status,
              agentKind: sessions.agentKind,
              model: sessions.model,
              providerId: sessions.providerId,
            })
            .from(sessions)
            .where(eq(sessions.id, chain.targetSessionId))
            .limit(1);
          ports.assertCurrent();
          const [currentRow] = await ports.client.drizzle
            .select({
              id: sessions.id,
              source: sessions.source,
              status: sessions.status,
              agentKind: sessions.agentKind,
              model: sessions.model,
              providerId: sessions.providerId,
            })
            .from(sessions)
            .where(eq(sessions.id, candidate.currentSessionId))
            .limit(1);
          if (
            !targetRow
            || targetRow.source !== 'bot'
            || targetRow.status !== 'archived'
            || !currentRow
            || currentRow.source !== 'bot'
            || currentRow.status === 'deleted'
          ) {
            return null;
          }

          let handoffMarker = null;
          try {
            const built = await buildBotNativeRotationHandoff({
              assertCurrent: ports.assertCurrent,
              client: ports.client,
              botId: candidate.botId,
              sessionId: chain.targetSessionId,
              extraSourceSessionIds: chain.transientSessionIds,
              agentKind: currentRow.agentKind,
              model: currentRow.model,
              providerId: currentRow.providerId,
            });
            handoffMarker = built?.marker ?? null;
          } catch (error) {
            ports.assertCurrent();
            ports.log?.warn?.('Skipped restore carry-over handoff after read error', {
              botId: candidate.botId,
              targetSessionId: chain.targetSessionId,
              error: String(error),
            });
          }
          ports.assertCurrent();

          const scheduleOrigins = await captureScheduleOrigins(ports, chain.transientSessionIds);
          ports.assertCurrent();
          for (const sessionIdToClose of [...chain.transientSessionIds, chain.targetSessionId]) {
            await ports.closeSession(sessionIdToClose).catch(() => undefined);
            ports.assertCurrent();
          }
          if (await hasAnySessionDraft(ports, chain.transientSessionIds)) return null;
          ports.assertCurrent();

          if (ports.hasPendingInput(candidate.currentSessionId)) return null;
          const txResult = await ports.client.tx<BotsRestoreRotatedCanonicalSessionResult>(
            'bots.restoreRotatedCanonicalSession',
            {
              botId: candidate.botId,
              currentCanonicalSessionId: candidate.currentSessionId,
              targetCanonicalSessionId: chain.targetSessionId,
              transientSessionIds: chain.transientSessionIds,
              scheduleOrigins,
              handoffMarker,
              now,
            },
            undefined,
            ports.assertWritable,
          ).finally(() => invalidateShownCards(ports.client, chain.targetSessionId));
          if (!txResult.restored || !txResult.canonicalSessionId) return null;
          for (const id of txResult.retargetedScheduleIds ?? []) changedSchedules.add(id);

          ports.assertCurrent();
          for (const id of new Set([txResult.canonicalSessionId, ...chain.transientSessionIds])) {
            const generation = handoffGenerations.get(id);
            if (generation !== undefined) clearPendingHandoffIfUnchanged(ports.pendingHandoff, id, generation);
          }
          const effectiveUpdatedIso = new Date(txResult.updatedAt ?? now).toISOString();
          const baseRestoredPatch = txResult.restoredPatch ?? {};
          try {
            type RuntimeProjectionInput = Parameters<typeof projectSessionRuntimeFields>[0];
            const projectedRuntime =
              typeof baseRestoredPatch.agentKind === 'string' && typeof baseRestoredPatch.model === 'string'
                ? projectSessionRuntimeFields({
                    id: txResult.canonicalSessionId,
                    agentKind: baseRestoredPatch.agentKind as RuntimeProjectionInput['agentKind'],
                    agentDeviceId: baseRestoredPatch.agentDeviceId ?? null,
                    model: baseRestoredPatch.model,
                    providerId: baseRestoredPatch.providerId ?? null,
                    effort: (baseRestoredPatch.effort ?? 'high') as RuntimeProjectionInput['effort'],
                    fastMode: baseRestoredPatch.fastMode ?? false,
                    scheduledModelBaseline: txResult.restoredRuntimeInputs?.scheduledModelBaseline ?? null,
                    pendingModelChoice: txResult.restoredRuntimeInputs?.pendingModelChoice ?? null,
                  })
                : {};
            if ('hiddenAt' in baseRestoredPatch) {
              noteSessionHidden(
                txResult.canonicalSessionId,
                baseRestoredPatch.hiddenAt != null,
                ports.client,
              );
            }
            if ('notificationsMuted' in baseRestoredPatch) {
              noteSessionNotificationsMuted(
                txResult.canonicalSessionId,
                baseRestoredPatch.notificationsMuted === true,
                ports.client,
              );
            }
            for (const transientId of chain.transientSessionIds) {
              noteSessionHidden(transientId, false, ports.client);
              noteSessionNotificationsMuted(transientId, false, ports.client);
            }
            ports.onSessionPatched?.(txResult.canonicalSessionId, {
              ...baseRestoredPatch,
              ...projectedRuntime,
              status: 'active',
              sdkSessionId: null,
              contextTokens: 0,
              updatedAt: effectiveUpdatedIso,
            });
            ports.onBotProfileChanged?.(candidate.botId);
          } catch (error) {
            ports.log?.warn?.('Post-restore UI notification failed', {
              botId: candidate.botId,
              restoredCanonicalSessionId: txResult.canonicalSessionId,
              error: String(error),
            });
          }

          await syncPostCanonicalRotationRuntime({
            botId: candidate.botId,
            previousSessionIds: chain.transientSessionIds,
            nextSessionId: txResult.canonicalSessionId,
            retargetedScheduleIds: txResult.retargetedScheduleIds ?? [],
            retargetedImBindings: txResult.retargetedImBindings ?? 0,
            retargetedDelegations: txResult.retargetedDelegations ?? 0,
            assertCurrent: ports.assertCurrent,
            assertWritable: ports.assertWritable,
            warn: (msg, fields) => ports.log?.warn?.(msg, fields),
          }).catch((error) => {
            ports.assertCurrent();
            ports.log?.warn?.('Post-restore runtime synchronization failed', {
              botId: candidate.botId,
              restoredCanonicalSessionId: txResult.canonicalSessionId,
              error: String(error),
            });
          });

          return {
            botId: candidate.botId,
            previousCanonicalSessionId: candidate.currentSessionId,
            restoredCanonicalSessionId: txResult.canonicalSessionId,
            restoredMessageCount: txResult.restoredMessageCount,
          } satisfies BotCanonicalRestoreOutcome;
        },
      );

      if (!outcome) continue;
      restored.push(outcome);
      ports.log?.info?.('Restored companion canonical session rotated by legacy canonical swap', {
        botId: outcome.botId,
        previousCanonicalSessionId: outcome.previousCanonicalSessionId,
        restoredCanonicalSessionId: outcome.restoredCanonicalSessionId,
        restoredMessageCount: outcome.restoredMessageCount,
      });
    } catch (error) {
      ports.assertCurrent();
      if (isSkippableRotationError(error)) continue;
      ports.log?.warn?.('Skipped companion canonical session restore after unexpected error', {
        botId: candidate.botId,
        currentSessionId: candidate.currentSessionId,
        targetSessionId: chain.targetSessionId,
        error: String(error),
      });
    }
  }

  await replayScheduleOriginMoves(ports, changedSchedules);
  return restored;
}

export async function rotateOversizedBotCanonicalSessions(
  ports: NativeRotationPorts,
): Promise<BotCanonicalRotationOutcome[]> {
  ports.assertCurrent();
  const now = (ports.now ?? Date.now)();
  const policy = ports.policy ?? DEFAULT_BOT_CANONICAL_ROTATION_POLICY;

  const candidates = await ports.client.query<NativeRotationCandidateRow>(
    BOT_CANONICAL_ROTATION_CANDIDATES_SQL,
  );
  ports.assertCurrent();

  const rotated: BotCanonicalRotationOutcome[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    if (index > 0) {
      await yieldToEventLoop();
    }
    ports.assertCurrent();
    const row = candidates[index];
    const stats = await ports.client.queryOne<NativeRotationStatsRow>(
      BOT_CANONICAL_ROTATION_STATS_SQL,
      [row.sessionId],
    );
    ports.assertCurrent();
    if (!stats) continue;

    const { boundaryAt, contentBytes, firstMessageAt, messageCount } = stats;
    const epochStartedAt =
      firstMessageAt !== null && Number(firstMessageAt) > 0
        ? Number(firstMessageAt)
        : boundaryAt > 0
          ? boundaryAt
          : Number(stats.createdAt ?? 0);
    const lastActivityAt = Math.max(
      Number(stats.lastMessageAt ?? 0),
      Number(stats.lastActivityAt ?? 0),
      Number(stats.updatedAt ?? 0),
      Number(stats.createdAt ?? 0),
    );
    const readContext = () => readRotationContext(ports.client, row.sessionId);
    const snapshot = policy.contextTokens ? readContext() : undefined;
    const contextTokens = snapshot && snapshot.sdkSessionId === stats.sdkSessionId
      && snapshot.capturedAt > boundaryAt && snapshot.contextTokens === stats.contextTokens
      ? snapshot.contextTokens : undefined;
    const decision = evaluateBotCanonicalRotation(
      {
        messageCount,
        contentBytes,
        contextTokens,
        createdAt: epochStartedAt,
        lastActivityAt,
      },
      now,
      policy,
    );
    if (!decision.shouldRotate) continue;
    const hard = isHardRotationReason(decision.reason);
    if (!hard && ports.hasDraft) {
      if (await ports.hasDraft(row.sessionId)) continue;
      ports.assertCurrent();
    }
    if (!hard && await hasActiveBotDelegation(ports.client, row.sessionId)) continue;
    ports.assertCurrent();

    try {
      if (ports.ensureQueueRestored) {
        if (!(await ports.ensureQueueRestored(row.sessionId))) continue;
        ports.assertCurrent();
      }
      const outcome = await coordinateBotCanonicalReplacement(row.sessionId, async () => {
        ports.assertCurrent();
        if (ports.hasPendingInput?.(row.sessionId)) return null;
        if (isSessionClearInProgress(row.sessionId)) return null;
        const generation = ports.pendingHandoff.readGeneration(row.sessionId);
        const handoffCurrent = () => !isSessionClearInProgress(row.sessionId)
          && ports.pendingHandoff.readGeneration(row.sessionId) === generation;
        const [current] = await ports.client.drizzle
          .select({
            id: sessions.id,
            status: sessions.status,
            source: sessions.source,
            sdkSessionId: sessions.sdkSessionId,
            clearedAt: sessions.clearedAt,
            agentKind: sessions.agentKind,
            model: sessions.model,
            providerId: sessions.providerId,
          })
          .from(sessions)
          .where(eq(sessions.id, row.sessionId))
          .limit(1);
        if (
          !current
          || current.status !== 'active'
          || current.source !== 'bot'
          || current.clearedAt !== stats.clearedAt
          || current.sdkSessionId !== stats.sdkSessionId
        ) {
          return null;
        }

        const built = await buildBotNativeRotationHandoff({
          assertCurrent: ports.assertCurrent,
          client: ports.client,
          sessionId: row.sessionId,
          agentKind: current.agentKind,
          model: current.model,
          providerId: current.providerId,
          sdkSessionId: current.sdkSessionId,
        });
        if (!built) return null;
        ports.assertCurrent();
        if (!handoffCurrent()) return null;

        if (decision.reason === 'context-tokens') {
          if (await ports.hasDraft?.(row.sessionId)) return null;
          ports.assertCurrent();
          if (await hasActiveBotDelegation(ports.client, row.sessionId)) return null;
          ports.assertCurrent();
          const latest = await ports.client.queryOne<NativeRotationStatsRow>(BOT_CANONICAL_ROTATION_STATS_SQL, [row.sessionId]);
          ports.assertCurrent();
          if (!latest || latest.sdkSessionId !== stats.sdkSessionId || latest.boundaryAt !== boundaryAt
            || latest.contextTokens !== contextTokens || latest.lastMessageAt !== stats.lastMessageAt
            || latest.updatedAt !== stats.updatedAt || latest.lastActivityAt !== stats.lastActivityAt
            || readContext() !== snapshot || !handoffCurrent()) return null;
        }
        await ports.closeSession(row.sessionId);
        ports.assertCurrent();
        if (!handoffCurrent() || ports.hasPendingInput?.(row.sessionId)) return null;

        const { updatedAt } = await commitContextRebuildWithPorts(
          {
            now: ports.now ?? Date.now,
            createId,
            tx: (name: 'context.rebuild', args: ContextRebuildArgs) =>
              ports.client.tx(name, args, undefined, ports.assertWritable),
          },
          row.sessionId,
          built.handoff,
          {
            reason: 'canonical-rotation',
            sourceUserClientId: built.sourceUserClientId,
            handoffCoverage: built.handoffCoverage,
            sourceAgentKind: built.sourceAgentKind,
            sourceModel: built.sourceModel,
            sourceProviderId: built.sourceProviderId,
            expectedClearedAt: current.clearedAt ?? null,
            expectedSdkSessionId: current.sdkSessionId,
          },
        );
        ports.assertCurrent();

        const canonical = await resolveBotCanonicalSession(row.botId, ports.client).catch((error: unknown) => {
          ports.log?.warn?.('Canonical lookup failed after rotation, deferring handoff to the next read', {
            botId: row.botId,
            sessionId: row.sessionId,
            code: extractIpcError(error)?.code,
          });
          return null;
        });
        ports.assertCurrent();
        if (!handoffCurrent()) return null;
        if (canonical === null) {
          ports.pendingHandoff.clear(row.sessionId);
        } else {
          if (canonical.sessionId !== row.sessionId) return null;
          ports.pendingHandoff.set(row.sessionId, built.handoff, generation);
        }
        ports.onSessionPatched?.(row.sessionId, {
          sdkSessionId: null,
          contextTokens: 0,
          updatedAt: new Date(updatedAt).toISOString(),
        });

        return {
          botId: row.botId,
          sessionId: row.sessionId,
          previousSdkSessionId: current.sdkSessionId,
          reason: decision.reason,
          messageCount,
          contentBytes,
        } satisfies BotCanonicalRotationOutcome;
      });

      if (!outcome) continue;
      rotated.push(outcome);
      ports.log?.info?.('Rotated oversized companion backing native session', {
        botId: outcome.botId,
        sessionId: outcome.sessionId,
        previousSdkSessionId: outcome.previousSdkSessionId,
        reason: outcome.reason,
        messageCount: outcome.messageCount,
        contentBytes: outcome.contentBytes,
      });
    } catch (error) {
      ports.assertCurrent();
      if (isSkippableRotationError(error)) continue;
      ports.log?.warn?.('Skipped companion backing native session rotation after unexpected error', {
        botId: row.botId,
        sessionId: row.sessionId,
        reason: decision.reason,
        error: String(error),
      });
    }
  }
  return rotated;
}

export function startBotCanonicalRotationMaintenance(
  read: () => (BotCanonicalRestorePorts & NativeRotationPorts) | null,
  options?: {
    restoreInitialDelayMs?: number;
    initialDelayMs?: number;
    intervalMs?: number;
    readSettings?: () => Promise<BotRotationSettings | undefined>;
    log?: { warn?(message: string, fields?: Record<string, unknown>): void };
  },
): () => void {
  const initialDelayMs = options?.initialDelayMs ?? BOT_CANONICAL_ROTATE_INITIAL_DELAY_MS;
  const restoreInitialDelayMs =
    options?.restoreInitialDelayMs ?? Math.min(BOT_CANONICAL_RESTORE_INITIAL_DELAY_MS, initialDelayMs);
  const intervalMs = options?.intervalMs ?? BOT_CANONICAL_ROTATE_INTERVAL_MS;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;
  let restoreInFlight: {
    client: DbClient;
    promise: Promise<BotCanonicalRestoreOutcome[]>;
  } | null = null;
  let watermarkClient: DbClient | null = null;
  const compactedPrefixWatermarks = new Map<string, import('./botSessionSlimmingCore.js').BotActivePrefixCompactionWatermark>();

  const guardedPorts = () => {
    const ports = read();
    if (!ports || stopped) return null;
    return {
      ...ports,
      assertCurrent() {
        if (stopped) throw new Error('Companion canonical rotation stopped');
        ports.assertCurrent();
      },
    };
  };

  const runRestore = (ports: BotCanonicalRestorePorts): Promise<BotCanonicalRestoreOutcome[]> => {
    if (restoreInFlight?.client === ports.client) {
      return restoreInFlight.promise;
    }
    const promise = runAsBackgroundDbRpc(() => restoreRotatedBotCanonicalSessions(ports));
    restoreInFlight = { client: ports.client, promise };
    void promise.then(
      () => {
        if (restoreInFlight?.promise === promise) restoreInFlight = null;
      },
      () => {
        if (restoreInFlight?.promise === promise) restoreInFlight = null;
      },
    );
    return promise;
  };

  const runRestoreOnly = async () => {
    try {
      const ports = guardedPorts();
      if (ports) {
        await runRestore(ports);
      }
    } catch (error) {
      options?.log?.warn?.('Companion canonical restore sweep postponed', {
        error: String(error),
      });
    }
  };

  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void scan();
    }, delayMs);
    timer.unref?.();
  };

  let changedDelay: number | undefined;
  const unsubscribe = onBotRotationIntervalChanged(minutes => {
    if (stopped || !options?.readSettings || options.intervalMs !== undefined) return;
    if (timer === undefined) {
      changedDelay = minutes * 60_000;
      return;
    }
    clearTimeout(timer);
    schedule(minutes * 60_000);
  });

  const scan = async () => {
    let nextDelay = intervalMs;
    try {
      const ports = guardedPorts();
      if (ports) {
        if (watermarkClient !== ports.client) {
          watermarkClient = ports.client;
          compactedPrefixWatermarks.clear();
        }
        await runRestore(ports);
        let settings: BotRotationSettings | undefined;
        try {
          settings = await options?.readSettings?.();
        } catch (error) {
          ports.assertCurrent();
          const code = (error as NodeJS.ErrnoException | null)?.code;
          options?.log?.warn?.('Companion canonical rotation settings unavailable, using defaults', {
            error: typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown',
          });
        }
        ports.assertCurrent();
        if (settings) {
          nextDelay = options?.intervalMs ?? settings.intervalMinutes * 60_000;
          ports.policy = {
            ...DEFAULT_BOT_CANONICAL_ROTATION_POLICY,
            softMessages: settings.softMessages,
            hardMessages: settings.hardMessages,
            softBytes: settings.softBytes,
            hardBytes: settings.hardBytes,
            idleMs: settings.idleMinutes * 60_000,
            contextTokens: settings.contextTokens,
          };
        }
        await runAsBackgroundDbRpc(() => rotateOversizedBotCanonicalSessions(ports));
        await runAsBackgroundDbRpc(() => maintainBotSessionsSlimming(ports, compactedPrefixWatermarks));
      }
    } catch (error) {
      options?.log?.warn?.('Companion canonical rotation sweep postponed', {
        error: String(error),
      });
    } finally {
      if (!stopped) schedule(changedDelay ?? nextDelay);
      changedDelay = undefined;
    }
  };

  if (restoreInitialDelayMs < initialDelayMs) {
    restoreTimer = setTimeout(() => {
      restoreTimer = undefined;
      void runRestoreOnly();
    }, restoreInitialDelayMs);
    restoreTimer.unref?.();
  }
  schedule(initialDelayMs);
  return () => {
    stopped = true;
    unsubscribe();
    if (restoreTimer !== undefined) clearTimeout(restoreTimer);
    restoreTimer = undefined;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
