import { createId } from '@paralleldrive/cuid2';
import { eq } from 'drizzle-orm';
import { extractIpcError } from '../../../shared/ipcError.js';
import { invalidateShownCards } from '../../git-context/shownCards.js';
import type { AgentHandoffPendingRegistry } from '../../maker-ipc/agentHandoff.js';
import { coordinateBotCanonicalReplacement } from '../../maker-ipc/botCanonicalReplacementCoordinator.js';
import { isSessionClearInProgress } from '../../maker-ipc/clearSessionBoundary.js';
import type { DbClient } from '../client/DbClient.js';
import type { ContextRebuildArgs } from '../client/tx/types.js';
import { commitContextRebuildWithPorts } from '../contextRebuildPersistence.js';
import { botDelegations, botSessionLinks, sessions } from '../schema.js';
import { and, inArray } from 'drizzle-orm';
import { ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES } from '../worker/opHandlers/toolResultCompactionTx.js';
import {
  BOT_CANONICAL_ROTATION_STATS_SQL,
  evaluateBotCanonicalRotation,
  type BotCanonicalRotationOutcome,
  type BotCanonicalRotationPolicy,
  type BotCanonicalRotationPorts,
  type BotCanonicalRotationReason,
} from './botCanonicalRotationCore.js';
import { buildBotNativeRotationHandoff } from './botCanonicalRotationHandoff.js';

export const BOT_GROUP_MAIN_ROTATE_SOFT_MESSAGES = 400;
export const BOT_GROUP_MAIN_ROTATE_HARD_MESSAGES = 1_200;
export const BOT_GROUP_MAIN_ROTATE_SOFT_BYTES = 4 * 1024 * 1024;
export const BOT_GROUP_MAIN_ROTATE_HARD_BYTES = 8 * 1024 * 1024;
export const BOT_GROUP_MAIN_ROTATE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const BOT_GROUP_MAIN_ROTATE_AGE_MIN_MESSAGES = 30;
export const BOT_GROUP_MAIN_ROTATE_IDLE_MS = 30 * 60 * 1000;

export const DEFAULT_BOT_GROUP_MAIN_ROTATION_POLICY: BotCanonicalRotationPolicy = {
  softMessages: BOT_GROUP_MAIN_ROTATE_SOFT_MESSAGES,
  hardMessages: BOT_GROUP_MAIN_ROTATE_HARD_MESSAGES,
  softBytes: BOT_GROUP_MAIN_ROTATE_SOFT_BYTES,
  hardBytes: BOT_GROUP_MAIN_ROTATE_HARD_BYTES,
  maxAgeMs: BOT_GROUP_MAIN_ROTATE_MAX_AGE_MS,
  ageMinMessages: BOT_GROUP_MAIN_ROTATE_AGE_MIN_MESSAGES,
  idleMs: BOT_GROUP_MAIN_ROTATE_IDLE_MS,
};

export const BOT_GROUP_SUBLANE_IDLE_ARCHIVE_MS = 14 * 24 * 60 * 60 * 1000;
export const BOT_ACTIVE_PREFIX_COMPACTION_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_GROUP_SUBLANE_ARCHIVES_PER_SWEEP = 20;
const PREFIX_COMPACT_MAX_SCAN_ROWS = 500;
const PREFIX_COMPACT_MAX_ROWS = 100;
const PREFIX_COMPACT_MAX_TRANSCRIPT_DELETE_ROWS = 200;
const PREFIX_COMPACT_MAX_BATCHES_PER_SESSION = 50;

export const BOT_GROUP_MAIN_ROTATION_CANDIDATES_SQL = `SELECT bp.id AS botId,
       s.id AS sessionId
  FROM bot_profiles bp
  INNER JOIN bot_session_links bsl
    ON bsl.bot_id = bp.id AND bsl.role = 'group'
  INNER JOIN sessions s
    ON s.id = bsl.session_id
 WHERE bp.status = 'active'
   AND bsl.archived_at IS NULL
   AND bsl.route_key NOT LIKE '%:thread:%'
   AND bsl.route_key NOT LIKE '%:talk:%'
   AND bsl.route_key NOT LIKE '%:plan:%'
   AND bsl.route_key NOT LIKE '%:personal-digest'
   AND s.status = 'active'
   AND s.source = 'bot'
   AND s.sdk_session_id IS NOT NULL
   AND TRIM(s.sdk_session_id) != ''
 ORDER BY bp.id ASC, s.id ASC`;

export const BOT_GROUP_IDLE_SUBLANE_CANDIDATES_SQL = `SELECT bsl.bot_id AS botId,
       s.id AS sessionId,
       bsl.route_key AS routeKey
  FROM bot_session_links bsl
  INNER JOIN sessions s
    ON s.id = bsl.session_id
 WHERE bsl.role = 'group'
   AND bsl.archived_at IS NULL
   AND (
     bsl.route_key LIKE '%:thread:%'
     OR bsl.route_key LIKE '%:talk:%'
     OR bsl.route_key LIKE '%:plan:%'
     OR bsl.route_key LIKE '%:personal-digest'
   )
   AND s.status = 'active'
   AND s.source = 'bot'
   AND s.pinned_at IS NULL
   AND COALESCE(s.last_activity_at, s.updated_at, s.created_at) < ?
   AND COALESCE(s.active_turn_started_at, 0) <= COALESCE(s.last_turn_ended_at, 0)
 ORDER BY COALESCE(s.last_activity_at, s.updated_at, s.created_at) ASC, s.id ASC
 LIMIT ?`;

export const BOT_ACTIVE_PREFIX_COMPACTION_CANDIDATES_SQL = `SELECT bsl.bot_id AS botId,
       s.id AS sessionId,
       (SELECT MAX(m.created_at)
          FROM messages m
         WHERE m.session_id = s.id
           AND m.role IN ('context_rebuild', 'agent_switch')
           AND m.role = 'context_rebuild'
           AND m.created_at > MAX(0, COALESCE(s.cleared_at, 0))) AS latestBoundaryAt
  FROM bot_session_links bsl
  INNER JOIN bot_profiles bp
    ON bp.id = bsl.bot_id
  INNER JOIN sessions s
    ON s.id = bsl.session_id
 WHERE bp.status = 'active'
   AND bsl.role IN ('canonical', 'group')
   AND bsl.archived_at IS NULL
   AND s.status = 'active'
   AND s.source = 'bot'
 ORDER BY bsl.bot_id ASC, s.id ASC`;

export interface BotSessionSlimmingPorts extends BotCanonicalRotationPorts {
  pendingHandoff?: Pick<AgentHandoffPendingRegistry, 'readGeneration' | 'set' | 'clear'>;
  hasPendingInput?(sessionId: string): boolean;
  groupMainPolicy?: BotCanonicalRotationPolicy;
  groupSublaneIdleArchiveMs?: number;
  maxGroupSublaneArchivesPerSweep?: number;
  activePrefixCompactionMinAgeMs?: number;
  activePrefixMinBytes?: number;
  maxCompactionBatchesPerSession?: number;
  compactionScanBatchSize?: number;
  compactionRowsBatchSize?: number;
  transcriptDeleteBatchSize?: number;
}

export interface BotActivePrefixCompactionCursor {
  completedCutoffAt: number;
  inFlightCutoffAt: number;
  afterCreatedAt: number;
  afterRowid: number;
  skipMessageScan: boolean;
}

export type BotActivePrefixCompactionWatermark = number | BotActivePrefixCompactionCursor;

export interface BotGroupSublaneArchiveOutcome {
  botId: string;
  sessionId: string;
  routeKey: string;
  compactedRows: number;
  originalBytes: number;
  deletedSubagentTranscriptRows: number;
}

export interface BotActivePrefixCompactionOutcome {
  botId: string;
  sessionId: string;
  cutoffAt: number;
  compactedRows: number;
  originalBytes: number;
  deletedSubagentTranscriptRows: number;
  batches: number;
  completed: boolean;
}

export interface BotSessionsSlimmingOutcome {
  rotatedGroupMainLanes: BotCanonicalRotationOutcome[];
  archivedGroupSubLanes: BotGroupSublaneArchiveOutcome[];
  compactedActivePrefixes: BotActivePrefixCompactionOutcome[];
}

interface NativeRotationCandidateRow {
  botId: string;
  sessionId: string;
}

interface NativeRotationStatsRow {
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

interface IdleSublaneCandidateRow {
  botId: string;
  sessionId: string;
  routeKey: string;
}

interface ActivePrefixCandidateRow {
  botId: string;
  sessionId: string;
  latestBoundaryAt: number | null;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>(resolve => setImmediate(resolve));
}

function isHardRotationReason(reason: BotCanonicalRotationReason): boolean {
  return reason === 'hard-messages' || reason === 'hard-bytes';
}

function isSkippableError(error: unknown): boolean {
  const code = extractIpcError(error)?.code
    ?? (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined);
  return code === 'SESSION_BUSY' || code === 'PRECONDITION_FAILED' || code === 'NOT_FOUND';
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

const laneLookupErrorCodes = new Set([
  'SQLITE_BUSY', 'SQLITE_BUSY_RECOVERY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_BUSY_TIMEOUT',
  'SQLITE_LOCKED', 'SQLITE_LOCKED_SHAREDCACHE', 'SQLITE_IOERR', 'SQLITE_IOERR_READ',
  'SQLITE_ERROR', 'SQLITE_CORRUPT', 'SQLITE_NOTADB', 'SQLITE_CANTOPEN',
]);

function laneLookupErrorCode(error: unknown): string {
  const ipc = extractIpcError(error);
  if (ipc) return ipc.code;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && laneLookupErrorCodes.has(code) ? code : 'UNKNOWN';
}

async function isActiveBotGroupMainLane(
  client: DbClient,
  botId: string,
  sessionId: string,
): Promise<boolean> {
  const [link] = await client.drizzle
    .select({
      role: botSessionLinks.role,
      archivedAt: botSessionLinks.archivedAt,
      routeKey: botSessionLinks.routeKey,
    })
    .from(botSessionLinks)
    .where(and(eq(botSessionLinks.botId, botId), eq(botSessionLinks.sessionId, sessionId)))
    .limit(1);
  if (!link || link.role !== 'group' || link.archivedAt !== null || typeof link.routeKey !== 'string') return false;
  return !link.routeKey.includes(':thread:')
    && !link.routeKey.includes(':talk:')
    && !link.routeKey.includes(':plan:')
    && !link.routeKey.includes(':personal-digest');
}

async function compactArchivedSessionChunked(
  ports: BotSessionSlimmingPorts,
  sessionId: string,
  now: number,
): Promise<{ compactedRows: number; originalBytes: number; deletedSubagentTranscriptRows: number }> {
  const maxBatches = Math.max(1, Math.floor(ports.maxCompactionBatchesPerSession ?? PREFIX_COMPACT_MAX_BATCHES_PER_SESSION));
  const maxScanRows = ports.compactionScanBatchSize ?? PREFIX_COMPACT_MAX_SCAN_ROWS;
  const maxCompactRows = ports.compactionRowsBatchSize ?? PREFIX_COMPACT_MAX_ROWS;
  const maxDeleteTranscriptRows = ports.transcriptDeleteBatchSize ?? PREFIX_COMPACT_MAX_TRANSCRIPT_DELETE_ROWS;
  let compactedRows = 0;
  let originalBytes = 0;
  let deletedSubagentTranscriptRows = 0;
  let afterCreatedAt = -1;
  let afterRowid = 0;
  let skipMessageScan = false;

  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (batch > 0) await yieldToEventLoop();
    ports.assertCurrent();
    const result = await ports.client.tx(
      'toolResults.compactSession',
      {
        sessionId,
        now,
        allowActive: false,
        afterCreatedAt,
        afterRowid,
        maxScanRows,
        maxCompactRows,
        skipMessageScan,
        pruneSubagentTranscripts: true,
        maxDeleteTranscriptRows,
      },
      undefined,
      ports.assertWritable,
    );
    compactedRows += result.compactedRows;
    originalBytes += result.originalBytes;
    deletedSubagentTranscriptRows += result.deletedSubagentTranscriptRows ?? 0;
    if (!result.hasMore) break;
    if (result.nextAfterCreatedAt !== undefined && result.nextAfterRowid !== undefined) {
      afterCreatedAt = result.nextAfterCreatedAt;
      afterRowid = result.nextAfterRowid;
    } else {
      skipMessageScan = true;
    }
  }
  return { compactedRows, originalBytes, deletedSubagentTranscriptRows };
}

export async function rotateOversizedBotGroupMainLanes(
  ports: BotSessionSlimmingPorts,
): Promise<BotCanonicalRotationOutcome[]> {
  ports.assertCurrent();
  const now = (ports.now ?? Date.now)();
  const policy = ports.groupMainPolicy ?? DEFAULT_BOT_GROUP_MAIN_ROTATION_POLICY;

  let candidates: NativeRotationCandidateRow[];
  try {
    candidates = await ports.client.query<NativeRotationCandidateRow>(
      BOT_GROUP_MAIN_ROTATION_CANDIDATES_SQL,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return [];
    throw error;
  }
  ports.assertCurrent();

  const rotated: BotCanonicalRotationOutcome[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    if (index > 0) await yieldToEventLoop();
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
    const decision = evaluateBotCanonicalRotation(
      {
        messageCount,
        contentBytes,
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
      const outcome = await coordinateBotCanonicalReplacement(row.sessionId, async () => {
        ports.assertCurrent();
        if (isSessionClearInProgress(row.sessionId)) return null;
        const pendingHandoff = ports.pendingHandoff;
        const generation = pendingHandoff ? pendingHandoff.readGeneration(row.sessionId) : 0;
        const handoffCurrent = () => !isSessionClearInProgress(row.sessionId)
          && (!pendingHandoff || pendingHandoff.readGeneration(row.sessionId) === generation);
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

        await ports.closeSession(row.sessionId);
        ports.assertCurrent();
        if (!handoffCurrent()) return null;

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

        if (pendingHandoff) {
          const activeLane = await isActiveBotGroupMainLane(ports.client, row.botId, row.sessionId).catch((error: unknown) => {
            ports.log?.warn?.('Group lane lookup failed after rotation, deferring handoff to the next read', {
              botId: row.botId,
              sessionId: row.sessionId,
              code: laneLookupErrorCode(error),
            });
            return null;
          });
          ports.assertCurrent();
          if (!handoffCurrent()) return null;
          if (activeLane === null) {
            pendingHandoff.clear(row.sessionId);
          } else {
            if (!activeLane) {
              pendingHandoff.clear(row.sessionId);
              return null;
            }
            pendingHandoff.set(row.sessionId, built.handoff, generation);
          }
        } else if (!handoffCurrent()) {
          return null;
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
      ports.log?.info?.('Rotated oversized group main lane native session', {
        botId: outcome.botId,
        sessionId: outcome.sessionId,
        reason: outcome.reason,
        messageCount: outcome.messageCount,
        contentBytes: outcome.contentBytes,
      });
    } catch (error) {
      ports.assertCurrent();
      if (isSkippableError(error)) continue;
      ports.log?.warn?.('Skipped group main lane rotation after unexpected error', {
        botId: row.botId,
        sessionId: row.sessionId,
        reason: decision.reason,
        error: String(error),
      });
    }
  }
  return rotated;
}

export async function archiveIdleBotGroupSubLanes(
  ports: BotSessionSlimmingPorts,
): Promise<BotGroupSublaneArchiveOutcome[]> {
  ports.assertCurrent();
  const now = (ports.now ?? Date.now)();
  const idleMs = ports.groupSublaneIdleArchiveMs ?? BOT_GROUP_SUBLANE_IDLE_ARCHIVE_MS;
  const cutoffMs = now - idleMs;
  const maxArchives = Math.max(1, Math.floor(ports.maxGroupSublaneArchivesPerSweep ?? MAX_GROUP_SUBLANE_ARCHIVES_PER_SWEEP));

  let candidates: IdleSublaneCandidateRow[];
  try {
    candidates = await ports.client.query<IdleSublaneCandidateRow>(
      BOT_GROUP_IDLE_SUBLANE_CANDIDATES_SQL,
      [cutoffMs, maxArchives],
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return [];
    throw error;
  }
  ports.assertCurrent();

  const archived: BotGroupSublaneArchiveOutcome[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    if (index > 0) await yieldToEventLoop();
    ports.assertCurrent();
    const candidate = candidates[index];
    if (ports.hasPendingInput?.(candidate.sessionId)) continue;
    if (ports.hasDraft && await ports.hasDraft(candidate.sessionId)) continue;
    ports.assertCurrent();

    try {
      const archivedResult = await coordinateBotCanonicalReplacement(candidate.sessionId, async () => {
        ports.assertCurrent();
        if (ports.hasPendingInput?.(candidate.sessionId)) return null;
        await ports.closeSession(candidate.sessionId);
        ports.assertCurrent();
        const txResult = await ports.client.tx(
          'sessions.setTerminalStatus',
          {
            sessionId: candidate.sessionId,
            status: 'archived',
            botGroupIdleCutoff: cutoffMs,
          },
          undefined,
          ports.assertWritable,
        );
        ports.assertCurrent();
        ports.onSessionPatched?.(candidate.sessionId, {
          status: 'archived',
          archivedAt: txResult.archivedAt !== null ? new Date(txResult.archivedAt).toISOString() : new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        });
        return txResult;
      });
      if (!archivedResult) continue;

      const compacted = await compactArchivedSessionChunked(ports, candidate.sessionId, now);
      archived.push({
        botId: candidate.botId,
        sessionId: candidate.sessionId,
        routeKey: candidate.routeKey,
        ...compacted,
      });
      ports.log?.info?.('Archived idle group sub-lane session', {
        botId: candidate.botId,
        sessionId: candidate.sessionId,
        compactedRows: compacted.compactedRows,
        deletedSubagentTranscriptRows: compacted.deletedSubagentTranscriptRows,
      });
    } catch (error) {
      ports.assertCurrent();
      if (isSkippableError(error)) continue;
      ports.log?.warn?.('Skipped idle group sub-lane archive after unexpected error', {
        botId: candidate.botId,
        sessionId: candidate.sessionId,
        error: String(error),
      });
    }
  }
  return archived;
}

export async function compactBotActiveSessionPrefixes(
  ports: BotSessionSlimmingPorts,
  watermarks?: Map<string, BotActivePrefixCompactionWatermark>,
): Promise<BotActivePrefixCompactionOutcome[]> {
  ports.assertCurrent();
  const now = (ports.now ?? Date.now)();
  const minAgeMs = ports.activePrefixCompactionMinAgeMs ?? BOT_ACTIVE_PREFIX_COMPACTION_MIN_AGE_MS;
  const minBytes = Math.max(0, Math.floor(ports.activePrefixMinBytes ?? ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES));
  const maxBatches = Math.max(1, Math.floor(ports.maxCompactionBatchesPerSession ?? PREFIX_COMPACT_MAX_BATCHES_PER_SESSION));
  const maxScanRows = ports.compactionScanBatchSize ?? PREFIX_COMPACT_MAX_SCAN_ROWS;
  const maxCompactRows = ports.compactionRowsBatchSize ?? PREFIX_COMPACT_MAX_ROWS;
  const maxDeleteTranscriptRows = ports.transcriptDeleteBatchSize ?? PREFIX_COMPACT_MAX_TRANSCRIPT_DELETE_ROWS;

  let candidates: ActivePrefixCandidateRow[];
  try {
    candidates = await ports.client.query<ActivePrefixCandidateRow>(
      BOT_ACTIVE_PREFIX_COMPACTION_CANDIDATES_SQL,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return [];
    throw error;
  }
  ports.assertCurrent();

  const outcomes: BotActivePrefixCompactionOutcome[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    if (index > 0) await yieldToEventLoop();
    ports.assertCurrent();
    const row = candidates[index];
    const latestBoundaryAt = Number(row.latestBoundaryAt ?? 0);
    if (!Number.isFinite(latestBoundaryAt) || latestBoundaryAt <= 0) continue;

    const cutoffAt = Math.min(latestBoundaryAt, now - minAgeMs);
    if (!Number.isFinite(cutoffAt) || cutoffAt <= 0) continue;

    const previousEntry = watermarks?.get(row.sessionId);
    const completedWatermark = typeof previousEntry === 'number'
      ? previousEntry
      : (previousEntry?.completedCutoffAt ?? 0);
    if (completedWatermark >= cutoffAt) continue;

    let compactedRows = 0;
    let originalBytes = 0;
    let deletedSubagentTranscriptRows = 0;
    let batches = 0;
    let completed = false;
    let afterCreatedAt = completedWatermark > 0 ? completedWatermark - 1 : -1;
    let afterRowid = 0;
    let skipMessageScan = false;

    if (previousEntry && typeof previousEntry === 'object' && previousEntry.inFlightCutoffAt <= cutoffAt) {
      if (previousEntry.skipMessageScan) {
        if (previousEntry.inFlightCutoffAt === cutoffAt) {
          skipMessageScan = true;
          afterCreatedAt = previousEntry.afterCreatedAt;
          afterRowid = previousEntry.afterRowid;
        } else {
          afterCreatedAt = Math.max(-1, previousEntry.inFlightCutoffAt - 1);
          afterRowid = 0;
          skipMessageScan = false;
        }
      } else {
        afterCreatedAt = previousEntry.afterCreatedAt;
        afterRowid = previousEntry.afterRowid;
      }
    }

    try {
      for (let batch = 0; batch < maxBatches; batch += 1) {
        if (batch > 0) await yieldToEventLoop();
        ports.assertCurrent();
        const result = await ports.client.tx(
          'toolResults.compactSession',
          {
            sessionId: row.sessionId,
            now,
            allowActive: true,
            beforeCreatedAt: cutoffAt,
            afterCreatedAt,
            afterRowid,
            maxScanRows,
            maxCompactRows,
            minBytes,
            skipMessageScan,
            pruneSubagentTranscripts: true,
            maxDeleteTranscriptRows,
          },
          undefined,
          ports.assertWritable,
        ).catch((error: unknown) => {
          invalidateShownCards(ports.client, row.sessionId);
          throw error;
        });
        batches += 1;
        if (result.compactedRows > 0) invalidateShownCards(ports.client, row.sessionId);
        compactedRows += result.compactedRows;
        originalBytes += result.originalBytes;
        deletedSubagentTranscriptRows += result.deletedSubagentTranscriptRows ?? 0;
        if (!result.hasMore) {
          completed = true;
          break;
        }
        if (result.nextAfterCreatedAt !== undefined && result.nextAfterRowid !== undefined) {
          afterCreatedAt = result.nextAfterCreatedAt;
          afterRowid = result.nextAfterRowid;
        } else {
          skipMessageScan = true;
        }
      }
      if (completed) {
        watermarks?.set(row.sessionId, cutoffAt);
      } else {
        watermarks?.set(row.sessionId, {
          completedCutoffAt: completedWatermark,
          inFlightCutoffAt: cutoffAt,
          afterCreatedAt,
          afterRowid,
          skipMessageScan,
        });
      }
      if (compactedRows > 0 || deletedSubagentTranscriptRows > 0) {
        ports.log?.info?.('Compacted active bot session historical prefix', {
          botId: row.botId,
          sessionId: row.sessionId,
          compactedRows,
          originalBytes,
          deletedSubagentTranscriptRows,
          batches,
          completed,
        });
      }
      outcomes.push({
        botId: row.botId,
        sessionId: row.sessionId,
        cutoffAt,
        compactedRows,
        originalBytes,
        deletedSubagentTranscriptRows,
        batches,
        completed,
      });
    } catch (error) {
      ports.assertCurrent();
      if (isSkippableError(error)) continue;
      ports.log?.warn?.('Skipped active bot session prefix compaction after unexpected error', {
        botId: row.botId,
        sessionId: row.sessionId,
        error: String(error),
      });
    }
  }
  return outcomes;
}

export async function maintainBotSessionsSlimming(
  ports: BotSessionSlimmingPorts,
  watermarks?: Map<string, BotActivePrefixCompactionWatermark>,
): Promise<BotSessionsSlimmingOutcome> {
  const rotatedGroupMainLanes = await rotateOversizedBotGroupMainLanes(ports);
  const archivedGroupSubLanes = await archiveIdleBotGroupSubLanes(ports);
  const compactedActivePrefixes = await compactBotActiveSessionPrefixes(ports, watermarks);
  return {
    rotatedGroupMainLanes,
    archivedGroupSubLanes,
    compactedActivePrefixes,
  };
}
