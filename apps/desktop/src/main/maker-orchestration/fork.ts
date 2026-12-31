import { getUserDataDir } from '../userDataPath.js';
import { bindHistoryDirectory, canRecoverAcpRewind, claimSideChat, forkError, type ForkErrorCode } from './sessionBranchCreationCore.js';
import { activeDataOwnerId, ownerGeneration, isOwnerBoundaryPending, ownerScopedPath } from '../ownerContext.js';
import { randomFillSync } from 'node:crypto';
import type { ForkTarget, ForkOutcome } from '@cindy/maker-shared/fork-request';
import { eq, and, lt, gt, asc, desc, inArray, isNull, or, sql, count, type SQL } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { CodexResumePreparationBlockedError, NotSupportedError, isCodexHistoryRecoveryRequired, type Maker } from '@cindy/maker-core';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { isClaudeSessionOwnerRefusedError } from '@cindy/maker-shared/error-redaction';

import { isCompanionShadowed } from '../companion-cloud/homes.js';
import { assertCindyMakeSessionAvailable } from '../cindy-make/featureGate.js';
import type { remoteBackgroundInvoke } from '../device-link/index.js';
import { forkRemoteAgentSession } from '../remote-agent/controller/fork.js';
import { remoteAgentInvoker } from '../remote-agent/controller/runClient.js';
import { isSharedTaskPeer, parseProviderSharePeer, remoteAgentErrorCode } from '@cindy/device-link';
import type {
  authorizeSharedTaskHistory, authorizeSharedTaskExecutor, releaseSharedTaskAuthorization,
} from '../remote-agent/controller/providerShareTaskLocation.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import type { ForkSessionArgs } from '../localDb/client/tx/types.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { botProfiles, botSessionLinks, sessions, messages } from '../localDb/schema';
import { parseStoredContent, sessionToCamel } from '../localDb/mapper';
import { parseAgentMetaRecord } from '../localDb/messageMutations.js';
import { DELETED_USER_HEAD_TOMBSTONE_SQL, isValidDeletedMessageTombstone } from '../localDb/messageTombstoneEvidence.js';
import { computeForkSourceMessagesDigest } from '../localDb/forkRecoverySnapshot.js';
import type { resolveDesktopHandoffWindow } from '../maker-host/model-context-settings.js';
import { inferProviderIdForModel } from '../maker-host/provider-route.js';
import { createBusinessSessionId } from '../sessionIds.js';
import { dbToMakerAgentKind, dbToMakerEngineKind, normalizeDbAgentKind } from '../../shared/agentKindConversion.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { copySessionContextWindowBudget, inheritForkBudget, pruneSessionContextWindowBudget } from '../maker-host/session-context-budget-store.js';
import type { TaskAccountSession } from '../subscription-accounts/taskAccount.js';
import { readBoundClaudeConfigDir } from '../subscription-accounts/store.js';
import type { Session } from '../../renderer/lib/ccAgent.types';
import { buildHandoff, handoffPreviewText, isHandoffSafetyRefusal, refusedUserAtSwitch, stripRefusedTurnFragments } from '../maker-ipc/agentHandoff.js';
import { assertTaskActionCurrent } from '../maker-ipc/taskActionAuthorization.js';
import {
  type ClaudeTranscriptAnchorIndex,
  loadClaudeTranscriptAnchorIndex,
  parseClaudeAgentMeta,
  resolveClaudeForkAssistantAnchor,
} from './claudeTranscriptAnchors';
import { createLogger } from '../logger';
import { assertCompanionMainChatEligible } from './sideChatEligibilityCore.js';

const log = createLogger('maker-orchestration/fork');

export interface ForkOrchestrationPorts {
  getMaker(): Pick<Maker, 'forkSdkSession'>;
  resolveHandoffWindow: typeof resolveDesktopHandoffWindow;
  inheritTaskAccount?(source: TaskAccountSession & { id: string }, forkPoint: Pick<TaskAccountSession, 'providerId' | 'agentKind' | 'sdkSessionId'>,
    childId: string, assertCurrent?: () => void): Promise<void>;
  sharedTask: {
    authorizeHistory: typeof authorizeSharedTaskHistory;
    authorizeExecutor: typeof authorizeSharedTaskExecutor;
    release: typeof releaseSharedTaskAuthorization;
    invoke: typeof remoteBackgroundInvoke;
  };
}

export type { ForkErrorCode };

const STRIP_FORK_TITLE_PREFIX = '[Fork·已剥离]';

const UUID_V7_HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));
const UUID_V7_RANDOM_POOL_BYTES = 8192;
const uuidV7RandomPool = Buffer.allocUnsafe(UUID_V7_RANDOM_POOL_BYTES);
let uuidV7RandomOffset = UUID_V7_RANDOM_POOL_BYTES;
let lastUuidV7Ms = -1;
let lastUuidV7Seq = 0;

export function createMonotonicUuidV7(nowMs: number = Date.now()): string {
  if (uuidV7RandomOffset + 10 > UUID_V7_RANDOM_POOL_BYTES) {
    randomFillSync(uuidV7RandomPool);
    uuidV7RandomOffset = 0;
  }
  const ms = Number.isFinite(nowMs) && nowMs >= 0 ? Math.floor(nowMs) : Date.now();
  if (ms > lastUuidV7Ms) {
    lastUuidV7Ms = ms;
    lastUuidV7Seq =
      ((uuidV7RandomPool[uuidV7RandomOffset]! & 0x07) << 8) |
      uuidV7RandomPool[uuidV7RandomOffset + 1]!;
    uuidV7RandomOffset += 2;
  } else {
    lastUuidV7Seq += 1;
    if (lastUuidV7Seq > 0xfff) {
      lastUuidV7Ms += 1;
      lastUuidV7Seq = 0;
    }
  }
  const ts = lastUuidV7Ms;
  const seq = lastUuidV7Seq;
  const off = uuidV7RandomOffset;
  uuidV7RandomOffset += 8;
  const b0 = Math.floor(ts / 0x10000000000) & 0xff;
  const b1 = Math.floor(ts / 0x100000000) & 0xff;
  const b2 = (ts >>> 24) & 0xff;
  const b3 = (ts >>> 16) & 0xff;
  const b4 = (ts >>> 8) & 0xff;
  const b5 = ts & 0xff;
  const b6 = 0x70 | ((seq >>> 8) & 0x0f);
  const b7 = seq & 0xff;
  const b8 = (uuidV7RandomPool[off]! & 0x3f) | 0x80;
  return (
    UUID_V7_HEX[b0]! +
    UUID_V7_HEX[b1]! +
    UUID_V7_HEX[b2]! +
    UUID_V7_HEX[b3]! +
    '-' +
    UUID_V7_HEX[b4]! +
    UUID_V7_HEX[b5]! +
    '-' +
    UUID_V7_HEX[b6]! +
    UUID_V7_HEX[b7]! +
    '-' +
    UUID_V7_HEX[b8]! +
    UUID_V7_HEX[uuidV7RandomPool[off + 1]!]! +
    '-' +
    UUID_V7_HEX[uuidV7RandomPool[off + 2]!]! +
    UUID_V7_HEX[uuidV7RandomPool[off + 3]!]! +
    UUID_V7_HEX[uuidV7RandomPool[off + 4]!]! +
    UUID_V7_HEX[uuidV7RandomPool[off + 5]!]! +
    UUID_V7_HEX[uuidV7RandomPool[off + 6]!]! +
    UUID_V7_HEX[uuidV7RandomPool[off + 7]!]!
  );
}

export { listSideChats } from './side-chat-list.js';

const sideChatsInFlight = new Set<string>();

async function findCodexSideChatAnchor(db: DbClient['drizzle'], eligible: SQL | undefined) {
  const pageSize = 16;
  let before: MessagePosition | undefined;
  for (;;) {
    const rows = await db.select({
      clientId: messages.clientId,
      createdAt: messages.createdAt,
      rowid: messageRowid,
      content: messages.content,
      agentMeta: messages.agentMeta,
    }).from(messages)
      .where(and(eligible, before ? beforePosition(before) : undefined))
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(pageSize);
    const anchor = rows.find(row => {
      if (!row.clientId || isSyntheticAssistantRow(row)) return false;
      const meta = parseAgentMetaRecord(row.agentMeta);
      const pending = meta?.samplingAttemptPending;
      if (meta?.failedSamplingAttempt || (pending !== undefined && pending !== false)) return false;
      return meta?.turnCompleted === true ||
        (meta?.turnCompleted !== false && meta?.assistantPhase !== 'commentary');
    });
    if (anchor || rows.length < pageSize) return anchor;
    before = rows.at(-1);
  }
}

async function createSideChat(ports: ForkOrchestrationPorts, sourceSessionId: string, childId?: string, writer?: () => void): Promise<Session> {
  writer?.();
  if (!childId) return forkSideChat(ports, sourceSessionId, undefined, writer);
  if (sideChatsInFlight.has(childId)) throw forkError('UNSUPPORTED_HISTORY', 'Side chat creation is in progress');
  sideChatsInFlight.add(childId);
  try {
    return await forkSideChat(ports, sourceSessionId, childId, writer);
  } finally {
    sideChatsInFlight.delete(childId);
  }
}

async function forkSideChat(ports: ForkOrchestrationPorts, sourceSessionId: string, childId?: string, writer?: () => void): Promise<Session> {
  const client = getDbClient();
  const db = client.drizzle;
  const owner = activeDataOwnerId();
  const generation = ownerGeneration();
  const directory = childId && owner ? ownerScopedPath('side-chat-requests') : undefined;
  const profile = directory ? getUserDataDir() : undefined;
  const checkProfile = profile ? bindHistoryDirectory(profile, profile) : undefined;
  const check = () => {
    writer?.();
    checkProfile?.();
    if (childId && (!directory || ownerScopedPath('side-chat-requests') !== directory))
      throw forkError('UNSUPPORTED_HISTORY', 'A current side chat owner is required');
    if ((writer && getDbClient() !== client) || activeDataOwnerId() !== owner || ownerGeneration() !== generation || isOwnerBoundaryPending())
      throw forkError('UNSUPPORTED_HISTORY', 'Side chat owner changed');
  };
  check();
  const [source] = await db.select().from(sessions).where(eq(sessions.id, sourceSessionId)).limit(1);
  if (!source || source.status !== 'active') {
    throw forkError('SOURCE_NOT_FOUND', 'Source task is unavailable');
  }
  if ((source.source === 'side-chat' && !source.sideChatPromoted) || source.source === 'review') {
    throw forkError('UNSUPPORTED_HISTORY', 'Open a side chat from the main task');
  }
  const assertCompanionMainChat = () => assertCompanionMainChatEligible({
    db,
    schema: { botProfiles, botSessionLinks, sessions },
    owner,
    isShadowed: isCompanionShadowed,
    assertCurrent: check,
  }, sourceSessionId);
  if (source.source === 'bot') await assertCompanionMainChat();
  if (childId) {
    const [existing] = await db.select().from(sessions).where(eq(sessions.id, childId)).limit(1);
    if (existing) {
      if (existing.source !== 'side-chat' || existing.parentSessionId !== sourceSessionId || existing.status !== 'active' || existing.sideChatPromoted) {
        throw forkError('UNSUPPORTED_HISTORY', 'Side chat ID is unavailable');
      }
      const [history] = await db.select({ total: count() }).from(messages).where(eq(messages.sessionId, childId));
      await assertTaskActionCurrent();
      if (source.source === 'bot') await assertCompanionMainChat();
      check();
      return sessionToCamel({ ...existing, messageCount: history.total });
    }
  }
  const inFlight = (source.activeTurnStartedAt ?? 0) > (source.lastTurnEndedAt ?? 0);
  const completedBefore = source.lastTurnEndedAt
    ? source.lastTurnEndedAt + 1
    : inFlight ? source.activeTurnStartedAt : undefined;
  const eligibleAnchors = and(
    eq(messages.sessionId, sourceSessionId),
    eq(messages.role, 'assistant'),
    isNull(messages.rewindAt),
    source.clearedAt === null ? undefined : gt(messages.createdAt, source.clearedAt),
    completedBefore ? lt(messages.createdAt, completedBefore) : undefined,
  );
  const anchor = source.agentKind === 'codex'
    ? await findCodexSideChatAnchor(db, eligibleAnchors)
    : (await db.select({ clientId: messages.clientId }).from(messages).where(and(eligibleAnchors, sql`CASE WHEN json_valid(${messages.agentMeta})
      THEN json_type(${messages.agentMeta}, '$.sessionImport') IS NOT 'object' ELSE 1 END`))
      .orderBy(desc(messages.createdAt), desc(messageRowid)).limit(1))[0];
  if (!anchor?.clientId) throw forkError('NO_PRIOR_ASSISTANT', 'Wait for the first completed reply');
  let claim: ReturnType<typeof claimSideChat> | undefined;
  let canRetry = true;
  const beforeEffect = () => { check(); claim?.assertCurrent(); };
  try {
    return await forkSessionAtMessage(ports, sourceSessionId, anchor.clientId, {
      sideChat: true, childId,
      reserveSideChat: childId && directory && profile ? snapshot => {
        claim = claimSideChat(profile, directory, childId, sourceSessionId, anchor.clientId!, snapshot, check);
      } : undefined,
      ...(childId ? { setSideChatRetryable: (value: boolean) => { canRetry = value; } } : {}),
      beforeEffect,
      assertCurrent: async () => {
        if (source.source === 'bot') await assertCompanionMainChat();
        beforeEffect();
      },
    });
  } catch (error) {
    if (childId && claim && canRetry) {
      beforeEffect();
      const [child] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, childId)).limit(1);
      if (!child) claim.release();
    }
    throw error;
  }
}

function isRemoteNativeForkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return remoteAgentErrorCode(error.message) === 'REMOTE_AGENT_FORK_FAILED'
    || (error as { code?: unknown }).code === 'REMOTE_AGENT_FORK_FAILED';
}

async function isCodexThreadArchivedInDb(
  dbClient: DbClient,
  sdkSessionId: string,
  remoteHostId: string | null,
  sourceSessionId: string,
  assertCurrent?: () => void | Promise<void>,
): Promise<boolean> {
  await assertCurrent?.();
  const rows = await dbClient.drizzle
    .select({ status: sessions.status, agentDeviceId: sessions.agentDeviceId })
    .from(sessions)
    .where(
      and(
        eq(sessions.agentKind, 'codex'),
        eq(sessions.sdkSessionId, sdkSessionId),
        remoteHostId === null ? isNull(sessions.remoteHostId) : eq(sessions.remoteHostId, remoteHostId),
        or(eq(sessions.status, 'active'), eq(sessions.status, 'archived')),
      ),
    );
  await assertCurrent?.();
  const localRows = rows.filter((row) => !row.agentDeviceId || row.agentDeviceId.trim() === '');
  if (localRows.length > 0) {
    return localRows.every((row) => row.status === 'archived');
  }
  const [sourceRow] = await dbClient.drizzle
    .select({ status: sessions.status, agentDeviceId: sessions.agentDeviceId })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sourceSessionId),
        or(eq(sessions.status, 'active'), eq(sessions.status, 'archived')),
      ),
    )
    .limit(1);
  await assertCurrent?.();
  return Boolean(
    sourceRow
    && (!sourceRow.agentDeviceId || sourceRow.agentDeviceId.trim() === '')
    && sourceRow.status === 'archived',
  );
}

function codexForkFailureDetail(err: unknown): string {
  if (err instanceof CodexResumePreparationBlockedError) {
    return CODEX_RESUME_NOT_READY_WIRE_MESSAGE;
  }
  return err instanceof Error ? err.message : String(err);
}

function normalizePositiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

const messageRowid = sql<number>`rowid`;

type DbAgentKind = 'cc' | 'codex' | 'pi';
type ForkEngineKind = DbAgentKind | 'acp';

function forkEngineKind(dbKind: string): ForkEngineKind {
  return dbKind === 'acp' ? 'acp' : normalizeDbAgentKind(dbKind);
}

interface MessagePosition {
  createdAt: number;
  rowid: number | null;
}

interface ForkNativeSource {
  agentKind: ForkEngineKind;
  agentDeviceId: string | null;
  sdkSessionId: string | null;
  model: string;
  providerId: string | null;
  nextSwitch: MessagePosition | null;
  rewindBoundary?: MessagePosition;
  rebuildCutoff?: MessagePosition;
  reuseVendorSession: boolean;
  rebuildReason?: 'context-overflow' | 'model-window-switch' | 'pi-prompt-timeout' | 'native-session-recovery' | 'idle-gap';
}

interface ForkTimelineMessage {
  id: string;
  clientId: string;
  role: string;
  content: string;
  toolUseId: string | null;
  agentMeta: string | null;
  agentKind: string | null;
  createdAt: number;
  rowid: number;
}

interface ParsedAgentSwitchBoundary {
  fromAgentKind: ForkEngineKind;
  fromAgentDeviceId?: string | null;
  toAgentKind?: ForkEngineKind;
  fromModel: string | null;
  fromProviderId?: string | null;
  toProviderId?: string | null;
  fromSdkSessionId: string | null;
  resumed?: boolean;
  handoff?: string;
  handoffCompacted: boolean;
  nativeHistoryRestored: boolean;
}

function parseJsonContent(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return content;
  }
}

type ForkDeliveryRow = Pick<ForkTimelineMessage, 'role' | 'content' | 'agentMeta'>;

function isClaudeSessionOwnerRefusal(row: ForkDeliveryRow): boolean {
  if (row.role !== 'error') return false;
  const content = parseJsonContent(row.content);
  const error = (content && typeof content === 'object' ? content : {}) as { message?: unknown; reason?: unknown };
  const text = typeof content === 'string' ? content : typeof error.message === 'string' ? error.message : '';
  return isClaudeSessionOwnerRefusedError(text, error.reason);
}

function withoutInputsClaudeNeverReceived<T extends ForkDeliveryRow>(rows: T[]): T[] {
  const delivered = rows.findLastIndex((row) => row.role !== 'user' && !isClaudeSessionOwnerRefusal(row)
    && !(row.role === 'assistant' && isSyntheticAssistantRow(row))) + 1;
  return rows.slice(delivered).some(isClaudeSessionOwnerRefusal) ? rows.slice(0, delivered) : rows;
}

function forkHandoffContent(row: ForkDeliveryRow): unknown {
  if (row.role !== 'user') return parseJsonContent(row.content);
  if (parseAgentMetaRecord(row.agentMeta)?.autoReviewUserText === row.content) {
    return row.content;
  }
  return parseStoredContent('user', row.content);
}

function embeddedRefusedTurnStart(row: ForkTimelineMessage): { afterClientId?: string; createdAt?: number } | undefined {
  if (row.role !== 'agent_switch') return undefined;
  const parsed = parseJsonContent(row.content);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const start = (parsed as Record<string, unknown>).refusedTurnStart;
  if (!start || typeof start !== 'object' || Array.isArray(start)) return undefined;
  const record = start as Record<string, unknown>;
  const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
    ? record.createdAt
    : undefined;
  const afterClientId = typeof record.afterClientId === 'string'
    ? record.afterClientId.trim() || undefined
    : undefined;
  if (afterClientId) return createdAt === undefined ? { afterClientId } : { createdAt, afterClientId };
  if (createdAt !== undefined && record.rowid === undefined) return { createdAt };
  return undefined;
}

async function recoverForkRefusalPositions(db: DbClient['drizzle'], sessionId: string, rows: ForkTimelineMessage[]) {
  const missing = new Map<ForkTimelineMessage, string>();
  const embeddedStarts = new Map<ForkTimelineMessage, { afterClientId?: string; createdAt?: number }>();
  const users = new Set<string>();
  for (const row of rows) {
    if (row.role === 'user') users.add(row.clientId);
    const clientId = refusedUserAtSwitch(row);
    if (clientId && !users.has(clientId)) {
      missing.set(row, clientId);
      const embedded = embeddedRefusedTurnStart(row);
      if (embedded) embeddedStarts.set(row, embedded);
    }
  }
  if (!missing.size) return rows;
  const starts = await db.select({ clientId: messages.clientId, createdAt: messages.createdAt, rowid: messageRowid })
    .from(messages).where(and(eq(messages.sessionId, sessionId), inArray(messages.role, ['user', 'message_tombstone']),
      inArray(messages.clientId, [...new Set(missing.values())])));
  const positions = new Map(starts.map(({ clientId, createdAt, rowid }) => [clientId, { createdAt, rowid }]));
  const rowStarts = new Map(rows.map(row => [row.clientId, { createdAt: row.createdAt, rowid: row.rowid }]));
  const missingAfterIds = [...new Set(
    [...embeddedStarts.entries()]
      .filter(([row, start]) => {
        const clientId = missing.get(row);
        return clientId !== undefined && !positions.has(clientId) && !!start.afterClientId && !rowStarts.has(start.afterClientId);
      })
      .map(([, start]) => start.afterClientId!),
  )];
  if (missingAfterIds.length > 0) {
    const afterStarts = await db.select({ clientId: messages.clientId, createdAt: messages.createdAt, rowid: messageRowid })
      .from(messages).where(and(eq(messages.sessionId, sessionId), inArray(messages.clientId, missingAfterIds)));
    for (const start of afterStarts) rowStarts.set(start.clientId, { createdAt: start.createdAt, rowid: start.rowid });
  }
  return rows.map(row => {
    const clientId = missing.get(row);
    let refusedTurnStart = clientId ? positions.get(clientId) : undefined;
    if (!refusedTurnStart && clientId) {
      const embedded = embeddedStarts.get(row);
      if (embedded?.afterClientId) {
        refusedTurnStart = rowStarts.get(embedded.afterClientId)
          ?? (embedded.createdAt !== undefined ? { createdAt: embedded.createdAt, rowid: Number.POSITIVE_INFINITY } : undefined);
      } else if (embedded?.createdAt !== undefined) {
        refusedTurnStart = { createdAt: embedded.createdAt, rowid: 0 };
      }
    }
    return refusedTurnStart && isBefore(refusedTurnStart, row) ? { ...row, refusedTurnStart } : row;
  });
}

const MAX_FORK_ANCESTRY_DEPTH = 64;

async function collectForkAttachmentSessionIds(
  db: DbClient['drizzle'],
  source: { id: string; parentSessionId: string | null; createdAt: number; clearedAt: number | null },
): Promise<string[]> {
  const sessionIds = [source.id];
  const visited = new Set(sessionIds);
  if (source.clearedAt !== null && source.clearedAt >= source.createdAt) {
    return sessionIds;
  }
  let nextParentId = source.parentSessionId;
  let childCreatedAt = source.createdAt;
  while (nextParentId && !visited.has(nextParentId) && visited.size < MAX_FORK_ANCESTRY_DEPTH) {
    visited.add(nextParentId);
    const [parent] = await db
      .select({
        id: sessions.id,
        parentSessionId: sessions.parentSessionId,
        createdAt: sessions.createdAt,
        clearedAt: sessions.clearedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, nextParentId))
      .limit(1);
    if (!parent) break;
    sessionIds.push(parent.id);
    if (parent.clearedAt !== null && parent.clearedAt >= parent.createdAt && parent.clearedAt < childCreatedAt) {
      break;
    }
    nextParentId = parent.parentSessionId;
    childCreatedAt = parent.createdAt;
  }
  return sessionIds;
}

function buildForkHandoff(opts: {
  agentKind: ForkEngineKind;
  reason: NonNullable<ForkNativeSource['rebuildReason']>;
  rows: Array<Omit<ForkTimelineMessage, 'id' | 'rowid'> & { rowid?: number; refusedTurnStart?: { createdAt: number; rowid: number } }>;
  targetContextWindow?: number | null;
  sessionId: string;
  sourceSessionIds: readonly string[];
  includeContextBoundaries?: boolean;
}) {
  const label = opts.agentKind === 'codex' ? 'Codex' : opts.agentKind === 'pi' ? 'Pi'
    : opts.agentKind === 'acp' ? 'plugin' : 'Claude Code';
  const handoffRows = opts.includeContextBoundaries ? opts.rows : stripRefusedTurnFragments(opts.rows)
    .filter((row) => row.role !== 'context_rebuild' && row.role !== 'agent_switch');
  const deliveredRows = opts.agentKind === 'cc' ? withoutInputsClaudeNeverReceived(handoffRows) : handoffRows;
  const replayRows = deliveredRows.map((row) => ({
    clientId: row.clientId,
    role: row.role,
    content: forkHandoffContent(row),
    createdAt: row.createdAt,
    rowid: row.rowid,
    refusedTurnStart: row.refusedTurnStart,
    toolUseId: row.toolUseId,
    agentMeta: row.agentMeta,
  })).filter((row) => row.role !== 'error' || isHandoffSafetyRefusal(row));
  return buildHandoff(replayRows, {
    fromLabel: label,
    toLabel: label,
    fromAgentKind: dbToMakerEngineKind(opts.agentKind),
    targetContextWindow: opts.targetContextWindow,
    sessionId: opts.sessionId,
    companionSessionIds: opts.sourceSessionIds,
    reason: opts.reason === 'idle-gap' ? 'native-session-recovery' : opts.reason,
  });
}

function buildForkRecoveryMarker(opts: Omit<Parameters<typeof buildForkHandoff>[0], 'includeContextBoundaries'> & {
  source: { model: string; providerId: string | null; sdkSessionId: string | null };
  sourceMessagesDigest?: string;
  newMessageIds: Array<{ clientId: string }>;
  now: number;
  chatHistoryOnly?: boolean;
}) {
  const nativeCodexRecovery = !opts.chatHistoryOnly
    && opts.agentKind === 'codex'
    && opts.reason === 'native-session-recovery'
    && Boolean(opts.source.sdkSessionId);
  const replay = buildForkHandoff({ ...opts, includeContextBoundaries: nativeCodexRecovery });
  return {
    id: createId(),
    clientId: createId(),
    sourceMessagesDigest: opts.sourceMessagesDigest ?? computeForkSourceMessagesDigest(opts.rows),
    createdAt: opts.now,
    content: JSON.stringify({
      reason: opts.reason,
      consumed: false,
      sourceAgentKind: opts.agentKind,
      sourceModel: opts.source.model,
      sourceProviderId: opts.source.providerId,
      ...(nativeCodexRecovery ? { sourceSdkSessionId: opts.source.sdkSessionId } : {}),
      sourceUserClientId: opts.newMessageIds[opts.rows.findLastIndex((row) => row.role === 'user')]?.clientId ?? null,
      ...replay,
      handoffPreview: handoffPreviewText(replay.handoff),
    }),
  };
}

interface ParsedContextRebuildBoundary {
  reason: 'context-overflow' | 'model-window-switch' | 'pi-prompt-timeout' | 'native-session-recovery' | 'idle-gap';
  rewound: boolean;
  handoffOnly: boolean;
  sourceAgentKind?: ForkEngineKind;
  sourceModel?: string | null;
  sourceProviderId?: string | null;
}

function parseContextRebuildBoundary(content: string): ParsedContextRebuildBoundary | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const handoffOnly = parsed.reason === 'message-deletion' || parsed.reason === 'session-import'
      || parsed.reason === 'canonical-rotation';
    if (handoffOnly && (typeof parsed.handoff !== 'string' || typeof parsed.consumed !== 'boolean')) return null;
    const reason = handoffOnly || parsed.reason === 'message-rewind' ? 'native-session-recovery' : parsed.reason;
    if (
      reason !== 'context-overflow' &&
      reason !== 'model-window-switch' &&
      reason !== 'pi-prompt-timeout' &&
      reason !== 'native-session-recovery' &&
      reason !== 'idle-gap'
    ) {
      return null;
    }
    return {
      reason,
      rewound: parsed.reason === 'message-rewind',
      handoffOnly,
      ...(parsed.sourceAgentKind === 'cc' ||
      parsed.sourceAgentKind === 'codex' ||
      parsed.sourceAgentKind === 'pi' ||
      parsed.sourceAgentKind === 'acp'
        ? { sourceAgentKind: parsed.sourceAgentKind }
        : {}),
      ...(typeof parsed.sourceModel === 'string' ? { sourceModel: parsed.sourceModel } : {}),
      ...(Object.hasOwn(parsed, 'sourceProviderId')
        ? {
            sourceProviderId:
              typeof parsed.sourceProviderId === 'string' ? parsed.sourceProviderId : null,
          }
        : {}),
    };
  } catch {
    return null;
  }
}

function parseContextRebuildReason(
  content: string,
): 'context-overflow' | 'model-window-switch' | 'pi-prompt-timeout' | 'native-session-recovery' | 'idle-gap' | null {
  return parseContextRebuildBoundary(content)?.reason ?? null;
}

function parseAgentSwitchBoundary(content: string): ParsedAgentSwitchBoundary | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (
      parsed.fromAgentKind !== 'cc' &&
      parsed.fromAgentKind !== 'codex' &&
      parsed.fromAgentKind !== 'pi' &&
      parsed.fromAgentKind !== 'acp'
    )
      return null;
    const toAgentKind =
      parsed.toAgentKind === 'cc' ||
      parsed.toAgentKind === 'codex' ||
      parsed.toAgentKind === 'pi' ||
      parsed.toAgentKind === 'acp'
        ? parsed.toAgentKind
        : undefined;
    return {
      fromAgentKind: parsed.fromAgentKind,
      ...(Object.hasOwn(parsed, 'fromAgentDeviceId')
        ? { fromAgentDeviceId: typeof parsed.fromAgentDeviceId === 'string' ? parsed.fromAgentDeviceId : null }
        : {}),
      toAgentKind,
      fromModel: typeof parsed.fromModel === 'string' ? parsed.fromModel : null,
      ...(Object.hasOwn(parsed, 'fromProviderId')
        ? {
            fromProviderId:
              typeof parsed.fromProviderId === 'string' ? parsed.fromProviderId : null,
          }
        : {}),
      ...(Object.hasOwn(parsed, 'toProviderId')
        ? {
            toProviderId: typeof parsed.toProviderId === 'string' ? parsed.toProviderId : null,
          }
        : {}),
      fromSdkSessionId:
        typeof parsed.fromSdkSessionId === 'string' && parsed.fromSdkSessionId
          ? parsed.fromSdkSessionId
          : null,
      resumed: typeof parsed.resumed === 'boolean' ? parsed.resumed : undefined,
      handoff: typeof parsed.handoff === 'string' && parsed.handoff ? parsed.handoff : undefined,
      handoffCompacted: typeof parsed.handoff === 'string' && typeof parsed.handoffChars === 'number'
        && parsed.handoff.length < parsed.handoffChars,
      nativeHistoryRestored: parsed.nativeHistory === 'restored',
    };
  } catch {
    return null;
  }
}

function parsePluginEngineSwitchExit(content: string): {
  fromModel: string | null;
  fromProviderId: string;
  fromAgentDeviceId?: string | null;
} | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed.fromAgentKind !== 'acp' || typeof parsed.fromProviderId !== 'string'
      || !pluginEngineKeyFromProviderId(parsed.fromProviderId)) return null;
    return {
      fromModel: typeof parsed.fromModel === 'string' ? parsed.fromModel : null,
      fromProviderId: parsed.fromProviderId,
      ...(Object.hasOwn(parsed, 'fromAgentDeviceId')
        ? { fromAgentDeviceId: typeof parsed.fromAgentDeviceId === 'string' ? parsed.fromAgentDeviceId : null }
        : {}),
    };
  } catch {
    return null;
  }
}

function parseCodexNativeForkAnchor(raw: string | null): {
  sdkSessionId: string;
  turnId: string;
} | null {
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw) as Record<string, unknown>;
    if (meta.turnCompleted !== true) return null;
    const anchor = meta.nativeForkAnchor;
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return null;
    const candidate = anchor as Record<string, unknown>;
    if (
      candidate.agentKind !== 'codex' ||
      candidate.kind !== 'turn' ||
      typeof candidate.sdkSessionId !== 'string' ||
      !candidate.sdkSessionId ||
      typeof candidate.id !== 'string' ||
      !candidate.id
    ) {
      return null;
    }
    return { sdkSessionId: candidate.sdkSessionId, turnId: candidate.id };
  } catch {
    return null;
  }
}

function isBefore(left: MessagePosition, right: MessagePosition): boolean {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt;
  if (left.rowid === null) return false;
  if (right.rowid === null) return true;
  return left.rowid < right.rowid;
}

async function resolveForkNativeSource(
  sourceSessionId: string,
  source: {
    agentKind: string;
    agentDeviceId?: string | null;
    sdkSessionId: string | null;
    model: string;
    providerId: string | null;
    clearedAt: number | null;
  },
  target: { createdAt: number; rowid: number },
  historyTarget?: ForkTarget,
): Promise<ForkNativeSource> {
  if (source.clearedAt !== null && target.createdAt <= source.clearedAt) {
    throw forkError('UNSUPPORTED_HISTORY', '目标消息位于已清除的上下文中');
  }
  const client = getDbClient();
  const positionParams = [sourceSessionId, target.createdAt, target.createdAt, target.rowid];
  const invalidated = await client.queryOne<{
    id: string;
    content: string;
    rewind_at: number | null;
    created_at: number;
    rowid: number;
  }>(
    `SELECT id, content, rewind_at, created_at, rowid FROM messages
      WHERE session_id = ?
        AND role = 'context_rebuild'
        AND (created_at > ? OR (created_at = ? AND rowid > ?))
      ORDER BY created_at ASC, rowid ASC
      LIMIT 1`,
    positionParams,
  );
  const rebuildBoundary = invalidated ? parseContextRebuildBoundary(invalidated.content) : null;
  const rebuildReason = rebuildBoundary?.reason ?? null;
  if (!historyTarget && invalidated && !rebuildBoundary) {
    throw forkError('UNSUPPORTED_HISTORY', '目标消息对应的历史引擎会话已因上下文重建失效');
  }
  const rebuildCutoff = !historyTarget && invalidated && rebuildBoundary?.handoffOnly
    ? { createdAt: invalidated.created_at, rowid: invalidated.rowid }
    : undefined;
  const nextSwitch = await client.queryOne<{
    content: string;
    created_at: number;
    rowid: number;
  }>(
    `SELECT content, created_at, rowid FROM messages
      WHERE session_id = ?
        AND role = 'agent_switch'
        AND (created_at > ? OR (created_at = ? AND rowid > ?))
        AND (rewind_at IS NULL OR ?)
      ORDER BY created_at ASC, rowid ASC
      LIMIT 1`,
    [...positionParams, rebuildCutoff ? 1 : 0],
  );
  if (rebuildCutoff && nextSwitch) {
    throw forkError('UNSUPPORTED_HISTORY', '无法确认目标消息对应的历史引擎');
  }
  const rewindMarker = !invalidated || rebuildBoundary?.rewound
    ? invalidated
    : await client.queryOne<{
      id: string;
      content: string;
      rewind_at: number | null;
      created_at: number;
      rowid: number;
    }>(
      `SELECT id, content, rewind_at, created_at, rowid FROM messages
        WHERE session_id = ?
          AND role = 'context_rebuild'
          AND (created_at > ? OR (created_at = ? AND rowid > ?))
          AND json_valid(content)
          AND json_extract(content, '$.reason') = 'message-rewind'
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1`,
      positionParams,
    );
  const rewindMarkerBoundary = rewindMarker
    ? (rewindMarker === invalidated ? rebuildBoundary : parseContextRebuildBoundary(rewindMarker.content))
    : null;
  if (!historyTarget && rewindMarker && rewindMarkerBoundary?.rewound) {
    const firstSwitchBeforeMarker = await client.queryOne<{ rewind_at: number | null }>(
      `SELECT rewind_at FROM messages
        WHERE session_id = ?
          AND role = 'agent_switch'
          AND (created_at > ? OR (created_at = ? AND rowid > ?))
          AND (created_at < ? OR (created_at = ? AND rowid < ?))
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1`,
      [...positionParams, rewindMarker.created_at, rewindMarker.created_at, rewindMarker.rowid],
    );
    const rewoundAcpHistory = source.agentKind === 'acp' || rewindMarkerBoundary.sourceAgentKind === 'acp';
    if (firstSwitchBeforeMarker
      ? firstSwitchBeforeMarker.rewind_at !== null
      : rewoundAcpHistory && !canRecoverAcpRewind(rewindMarker)) {
      throw forkError('UNSUPPORTED_HISTORY', '目标消息对应的历史引擎会话已因上下文重建失效');
    }
  }
  const rewindBoundary: MessagePosition | undefined = rewindMarker
    ? { createdAt: rewindMarker.created_at, rowid: rewindMarker.rowid }
    : undefined;
  if (historyTarget) {
    return {
      ...historyTarget,
      agentKind: historyTarget.agentKind === 'claude-code' ? 'cc' : historyTarget.agentKind,
      sdkSessionId: null,
      nextSwitch: nextSwitch ? { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid } : null,
      rewindBoundary,
      reuseVendorSession: false,
      rebuildReason: 'native-session-recovery',
    };
  }
  const parsedNextSwitch = nextSwitch ? parseAgentSwitchBoundary(nextSwitch.content) : null;
  const pluginEngineExit = nextSwitch && !parsedNextSwitch
    ? parsePluginEngineSwitchExit(nextSwitch.content)
    : null;
  const exitBoundary = parsedNextSwitch ?? pluginEngineExit;
  const rawAgentDeviceId = exitBoundary && Object.hasOwn(exitBoundary, 'fromAgentDeviceId')
    ? exitBoundary.fromAgentDeviceId ?? null : source.agentDeviceId ?? null;
  const agentDeviceId = rawAgentDeviceId === '' ? null : rawAgentDeviceId;
  if (
    nextSwitch &&
    (!invalidated ||
      isBefore(
        { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid },
        { createdAt: invalidated.created_at, rowid: invalidated.rowid },
      ))
  ) {
    if (pluginEngineExit) {
      return {
        agentKind: 'acp',
        agentDeviceId,
        sdkSessionId: null,
        model: pluginEngineExit.fromModel ?? source.model,
        providerId: pluginEngineExit.fromProviderId,
        nextSwitch: { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid },
        reuseVendorSession: false,
        rebuildReason: 'native-session-recovery',
      };
    }
    const parsed = parsedNextSwitch;
    if (!parsed) {
      throw forkError('UNSUPPORTED_HISTORY', '目标消息对应的历史引擎会话不可用');
    }
    if (!parsed.fromSdkSessionId || parsed.fromAgentKind === 'acp') {
      const model = parsed.fromModel ?? source.model;
      let providerId: string | null;
      if (Object.hasOwn(parsed, 'fromProviderId')) {
        providerId = parsed.fromProviderId ?? null;
      } else {
        const previousSwitch = await client.queryOne<{ content: string }>(
          `SELECT content FROM messages
            WHERE session_id = ?
              AND role = 'agent_switch'
              AND rewind_at IS NULL
              AND (created_at < ? OR (created_at = ? AND rowid < ?))
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1`,
          positionParams,
        );
        const previousBoundary = previousSwitch
          ? parseAgentSwitchBoundary(previousSwitch.content)
          : null;
        if (
          previousBoundary?.toAgentKind === parsed.fromAgentKind &&
          Object.hasOwn(previousBoundary, 'toProviderId')
        ) {
          providerId = previousBoundary.toProviderId ?? null;
        } else if (parsed.fromAgentKind === forkEngineKind(source.agentKind)) {
          providerId = source.providerId;
        } else if (parsed.fromAgentKind === 'codex') {
          providerId = inferProviderIdForModel(model, 'codex');
        } else {
          providerId = null;
        }
      }
      return {
        agentKind: parsed.fromAgentKind,
        agentDeviceId,
        sdkSessionId: null,
        model,
        providerId,
        nextSwitch: { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid },
        reuseVendorSession: false,
        rebuildReason: 'native-session-recovery',
      };
    }
    const model = parsed.fromModel ?? source.model;
    let providerId: string | null;
    if (Object.hasOwn(parsed, 'fromProviderId')) {
      providerId = parsed.fromProviderId ?? null;
    } else {
      const previousSwitch = await client.queryOne<{ content: string }>(
        `SELECT content FROM messages
          WHERE session_id = ?
            AND role = 'agent_switch'
            AND rewind_at IS NULL
            AND (created_at < ? OR (created_at = ? AND rowid < ?))
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
        positionParams,
      );
      const previousBoundary = previousSwitch
        ? parseAgentSwitchBoundary(previousSwitch.content)
        : null;
      if (
        previousBoundary?.toAgentKind === parsed.fromAgentKind &&
        Object.hasOwn(previousBoundary, 'toProviderId')
      ) {
        providerId = previousBoundary.toProviderId ?? null;
      } else if (parsed.fromAgentKind === normalizeDbAgentKind(source.agentKind)) {
        providerId = source.providerId;
      } else if (parsed.fromAgentKind === 'codex') {
        providerId = inferProviderIdForModel(model, 'codex');
      } else {
        providerId = null;
      }
    }
    return {
      agentKind: parsed.fromAgentKind,
      agentDeviceId,
      sdkSessionId: parsed.fromSdkSessionId,
      model,
      providerId,
      nextSwitch: { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid },
      reuseVendorSession: true,
    };
  }
  if (rebuildReason) {
    if (rebuildBoundary?.sourceAgentKind) {
      const switchedAfterRebuild = Boolean(nextSwitch);
      const exitMatchesRebuild = switchedAfterRebuild && (
        (Boolean(pluginEngineExit) && rebuildBoundary.sourceAgentKind === 'acp')
        || parsedNextSwitch?.fromAgentKind === rebuildBoundary.sourceAgentKind
      );
      const model = rebuildBoundary.sourceModel
        ?? (switchedAfterRebuild ? (exitMatchesRebuild ? exitBoundary?.fromModel ?? null : null) : source.model);
      const hasProvider = Object.hasOwn(rebuildBoundary, 'sourceProviderId');
      const providerId = hasProvider
        ? (rebuildBoundary.sourceProviderId ?? null)
        : switchedAfterRebuild
          ? (exitMatchesRebuild && exitBoundary && Object.hasOwn(exitBoundary, 'fromProviderId')
            ? (exitBoundary.fromProviderId ?? null)
            : undefined)
          : source.providerId;
      if (switchedAfterRebuild && (!model || providerId === undefined)) {
        throw forkError('UNSUPPORTED_HISTORY', '无法确认目标消息对应的历史引擎');
      }
      return {
        agentKind: rebuildBoundary.sourceAgentKind,
        agentDeviceId,
        sdkSessionId: null,
        model: model ?? source.model,
        providerId: providerId === undefined ? source.providerId : providerId,
        nextSwitch: nextSwitch ? { createdAt: nextSwitch.created_at, rowid: nextSwitch.rowid } : null,
        rewindBoundary,
        rebuildCutoff,
        reuseVendorSession: false,
        rebuildReason,
      };
    }
    if (nextSwitch) {
      throw forkError('UNSUPPORTED_HISTORY', '无法确认目标消息对应的历史引擎');
    }
    return {
      agentKind: forkEngineKind(source.agentKind),
      agentDeviceId,
      sdkSessionId: null,
      model: source.model,
      providerId: source.providerId,
      nextSwitch: null,
      rewindBoundary,
      rebuildCutoff,
      reuseVendorSession: false,
      rebuildReason,
    };
  }
  if (source.agentKind === 'acp') {
    return {
      agentKind: 'acp',
      agentDeviceId,
      sdkSessionId: null,
      model: source.model,
      providerId: source.providerId,
      nextSwitch: null,
      reuseVendorSession: false,
      rebuildReason: 'native-session-recovery',
    };
  }
  if (!source.sdkSessionId) {
    throw forkError('SOURCE_NEVER_RAN', '原会话尚未运行，无法 fork');
  }
  if (source.agentKind === 'acp') {
    return {
      agentKind: 'acp',
      agentDeviceId,
      sdkSessionId: null,
      model: source.model,
      providerId: source.providerId,
      nextSwitch: null,
      reuseVendorSession: false,
      rebuildReason: 'native-session-recovery',
    };
  }
  return {
    agentKind: normalizeDbAgentKind(source.agentKind),
    agentDeviceId,
    sdkSessionId: source.sdkSessionId,
    model: source.model,
    providerId: source.providerId,
    nextSwitch: null,
    reuseVendorSession: true,
  };
}

function beforePosition(position: MessagePosition) {
  return position.rowid === null
    ? lt(messages.createdAt, position.createdAt)
    : or(
        lt(messages.createdAt, position.createdAt),
        and(eq(messages.createdAt, position.createdAt), lt(messageRowid, position.rowid)),
      );
}

function isPlainCodexCompact(content: string): boolean {
  const decoded = parseJsonContent(content);
  if (typeof decoded === 'string') return decoded.trim().toLowerCase() === '/compact';
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return false;
  const { text, images, files } = decoded as Record<string, unknown>;
  return typeof text === 'string' && text.trim().toLowerCase() === '/compact'
    && Array.isArray(images) && images.length === 0 && Array.isArray(files) && files.length === 0;
}

function findFirstUserAfterSwitchBoundary(
  rows: ForkTimelineMessage[],
  targetRole: string,
  targetAgentKind: ForkEngineKind,
  freshLocalCodexSource: { sdkSessionId: string | null } | null,
): {
  clientId: string;
  handoffCompacted: boolean;
  nativeHistoryRestored: boolean;
  freshLocalCodexRecovery: boolean;
  nativeCodexSwitchIndex?: number;
} | null {
  if (targetAgentKind === 'acp') return null;
  let boundaryIndex = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].role === 'agent_switch') {
      boundaryIndex = i;
      break;
    }
  }
  if (boundaryIndex < 0) return null;
  const boundary = parseAgentSwitchBoundary(rows[boundaryIndex].content);
  if (boundary?.toAgentKind !== targetAgentKind || !boundary.handoff) return null;

  const interveningRows = rows.slice(boundaryIndex + 1);
  const eligibleFreshCodexSwitch = freshLocalCodexSource !== null
    && targetAgentKind === 'codex'
    && boundary.fromAgentKind !== 'codex'
    && !boundary.fromAgentDeviceId
    && boundary.resumed === false
    && interveningRows.every((row) => row.role !== 'context_rebuild'
      && (row.role !== 'user' || isPlainCodexCompact(row.content)));
  const hasNativeCodexTurn = eligibleFreshCodexSwitch && Boolean(freshLocalCodexSource.sdkSessionId)
    && interveningRows.some(isCodexForkEvent);
  if (targetRole !== 'user' && !hasNativeCodexTurn) return null;
  if (!eligibleFreshCodexSwitch && interveningRows.some((row) => row.role === 'user')) return null;
  return {
    clientId: rows[boundaryIndex].clientId,
    handoffCompacted: boundary.handoffCompacted,
    nativeHistoryRestored: boundary.nativeHistoryRestored,
    freshLocalCodexRecovery: eligibleFreshCodexSwitch && !hasNativeCodexTurn,
    ...(hasNativeCodexTurn ? { nativeCodexSwitchIndex: boundaryIndex } : {}),
  };
}

function resolveClaudeAssistantAnchor(
  rows: ForkTimelineMessage[],
  sourceSdkSessionId: string,
  index: ClaudeTranscriptAnchorIndex | null,
): string | undefined {
  let timelineSdkSessionId: string | null = sourceSdkSessionId;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.role === 'context_rebuild') {
      timelineSdkSessionId = null;
      continue;
    }
    if (row.role === 'agent_switch') {
      const boundary = parseAgentSwitchBoundary(row.content);
      if (!boundary?.nativeHistoryRestored) timelineSdkSessionId = boundary?.fromSdkSessionId ?? null;
      continue;
    }
    if (row.role !== 'assistant' || timelineSdkSessionId !== sourceSdkSessionId) continue;
    const resolved = resolveClaudeForkAssistantAnchor(parseClaudeAgentMeta(row.agentMeta), index);
    if (resolved) return resolved;
  }
  return undefined;
}

export type CodexNativeBoundaryRow = Pick<ForkTimelineMessage, 'role' | 'content' | 'agentMeta' | 'createdAt'>;

export function isSyntheticAssistantRow(
  row: Pick<CodexNativeBoundaryRow, 'content' | 'agentMeta'>,
): boolean {
  if (row.agentMeta) {
    try {
      const meta = JSON.parse(row.agentMeta) as Record<string, unknown> | null;
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        if (
          Boolean(meta.pluginModelRoute) ||
          Boolean(meta.contextRebuild) ||
          Boolean(meta.modelChange) ||
          Boolean(meta.taskMove) ||
          Boolean(meta.mcpApp) ||
          Boolean(meta.systemCardType) ||
          Boolean(meta.goalCompletion) ||
          Boolean(meta.goalNotice) ||
          Boolean(meta.cindyMakeCompletion) ||
          Boolean(meta.reviewRun) ||
          Boolean(meta.scheduleSkip) ||
          Boolean(meta.voiceCall) ||
          Boolean(meta.botCollaboration) ||
          Boolean(meta.botDirectMessage) ||
          Boolean(meta.botAuthorization) ||
          Boolean(meta.botStarterOptions) ||
          Boolean(meta.sessionImport)
        ) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  if (row.content && row.content.includes('__cindyMakeCard')) {
    try {
      const parsed = JSON.parse(row.content) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Boolean(parsed.__cindyMakeCard)) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function resolveCodexTurnAnchor(
  rows: CodexNativeBoundaryRow[],
  sourceSdkSessionId: string,
): string | undefined {
  let timelineSdkSessionId: string | null = sourceSdkSessionId;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.role === 'context_rebuild') {
      return undefined;
    }
    if (row.role === 'agent_switch') {
      timelineSdkSessionId = parseAgentSwitchBoundary(row.content)?.fromSdkSessionId ?? null;
      continue;
    }
    if (row.role === 'user' && timelineSdkSessionId === sourceSdkSessionId) {
      return undefined;
    }
    if (
      row.role !== 'assistant' ||
      timelineSdkSessionId !== sourceSdkSessionId ||
      isSyntheticAssistantRow(row)
    ) {
      continue;
    }
    const anchor = parseCodexNativeForkAnchor(row.agentMeta);
    return anchor?.sdkSessionId === sourceSdkSessionId ? anchor.turnId : undefined;
  }
  return undefined;
}

function isCodexForkEvent(row: CodexNativeBoundaryRow): boolean {
  if (row.role === 'assistant') return !isSyntheticAssistantRow(row);
  return row.role === 'tool_use' || row.role === 'tool_result' || row.role === 'thinking';
}

export function resolveCodexForkEventTimestamp(rows: CodexNativeBoundaryRow[]): number | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.role === 'agent_switch' || row.role === 'context_rebuild' || row.role === 'user') return undefined;
    if (isCodexForkEvent(row)) return row.createdAt;
  }
  return undefined;
}

export function isCodexNativeThreadStart(
  rows: CodexNativeBoundaryRow[],
  sourceSdkSessionId: string,
): boolean {
  let timelineSdkSessionId: string | null = sourceSdkSessionId;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.role === 'context_rebuild') {
      break;
    }
    if (row.role === 'agent_switch') {
      const boundary = parseAgentSwitchBoundary(row.content);
      if (!boundary) return false;
      timelineSdkSessionId = boundary.fromSdkSessionId;
      continue;
    }
    if (
      row.role === 'user' &&
      (timelineSdkSessionId === null || timelineSdkSessionId === sourceSdkSessionId)
    ) {
      return false;
    }
  }
  return true;
}

export function readQueuedBatchHead(agentMeta: string | null | undefined): string | undefined {
  try {
    const value: unknown = JSON.parse(agentMeta ?? 'null')?.queuedBatchHeadClientId;
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  } catch { return undefined; }
}

async function countCodexTailTurns(
  sourceSessionId: string,
  sourceCurrentSdkSessionId: string | null,
  forkSourceSdkSessionId: string,
  sourceClearedAt: number | null,
  boundary: MessagePosition,
): Promise<number> {
  const rowPredicate =
    boundary.rowid === null
      ? 'created_at >= ?'
      : '(created_at > ? OR (created_at = ? AND rowid >= ?))';
  const rowParams =
    boundary.rowid === null
      ? [boundary.createdAt]
      : [boundary.createdAt, boundary.createdAt, boundary.rowid];
  const rows = await getDbClient().query<{
    role: string;
    content: string;
    agent_meta?: string | null;
  }>(
    `SELECT role, content, agent_meta FROM messages
      WHERE session_id = ?
        AND (? IS NULL OR created_at > ?)
        AND ${rowPredicate}
        AND (role = 'user' OR role = 'agent_switch' OR role = 'context_rebuild')
        AND (role = 'context_rebuild' OR rewind_at IS NULL)
      ORDER BY created_at DESC, rowid DESC`,
    [sourceSessionId, sourceClearedAt, sourceClearedAt, ...rowParams],
  );
  let timelineSdkSessionId = sourceCurrentSdkSessionId;
  let count = 0;
  const countedBatches = new Set<string>();
  for (const row of rows) {
    if (row.role === 'context_rebuild') {
      timelineSdkSessionId = null;
    } else if (row.role === 'agent_switch') {
      timelineSdkSessionId = parseAgentSwitchBoundary(row.content)?.fromSdkSessionId ?? null;
    } else if (timelineSdkSessionId === forkSourceSdkSessionId) {
      const batchHead = readQueuedBatchHead(row.agent_meta);
      if (batchHead) {
        if (countedBatches.has(batchHead)) continue;
        countedBatches.add(batchHead);
      }
      count += 1;
    }
  }
  return count;
}

async function assertForkRangeDoesNotCrossAgentSwitch(
  sourceSessionId: string,
  clearedAt: number | null,
  boundaryCreatedAt: number,
): Promise<void> {
  const boundary = await getDbClient().queryOne<{ id: string }>(
    `SELECT id FROM messages
      WHERE session_id = ?
        AND role = 'agent_switch'
        AND rewind_at IS NULL
        AND created_at < ?
        AND (? IS NULL OR created_at > ?)
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1`,
    [sourceSessionId, boundaryCreatedAt, clearedAt, clearedAt],
  );
  if (boundary) {
    throw forkError(
      'UNSUPPORTED_HISTORY',
      '目标消息之前包含引擎切换边界,无法把混合引擎历史复制到单一原生会话',
    );
  }
}

function augmentClaudeForkUuidMapForSyntheticRows(
  rows: Array<{ agentMeta: string | null }>,
  uuidMap: Map<string, string>,
  anchorIndex: ClaudeTranscriptAnchorIndex | null,
): Map<string, string> {
  if (!anchorIndex || uuidMap.size === 0) return uuidMap;
  const augmented = new Map(uuidMap);
  for (const row of rows) {
    const meta = parseClaudeAgentMeta(row.agentMeta);
    if (!meta.uuid || augmented.has(meta.uuid)) continue;
    const realSourceUuid = resolveClaudeForkAssistantAnchor(meta, anchorIndex);
    if (!realSourceUuid || realSourceUuid === meta.uuid) continue;
    const newUuid = augmented.get(realSourceUuid);
    if (newUuid) augmented.set(meta.uuid, newUuid);
  }
  return augmented;
}

function collectLegacyClaudeTranscriptParentUuids(
  rows: Array<{ agentMeta: string | null }>,
  index: ClaudeTranscriptAnchorIndex | null,
): string[] {
  if (!index) return [];
  const uuids = new Set<string>();
  for (const row of rows) {
    const meta = parseClaudeAgentMeta(row.agentMeta);
    if (!meta.uuid || !meta.parentUuid || meta.transcriptParentUuid) continue;
    const entry =
      index.byUuid.get(meta.uuid) ??
      (meta.requestId ? index.assistantByRequestId.get(meta.requestId) : undefined);
    if (!entry) continue;
    if (entry.type === 'assistant' && entry.toolParentUuid === meta.parentUuid) continue;
    if (
      entry.type !== 'assistant' ||
      index.assistantByUuid.has(entry.uuid) ||
      meta.parentUuid === entry.parentUuid
    ) {
      uuids.add(meta.uuid);
    }
  }
  return [...uuids];
}

function collectClaudeToolParentUuids(
  rows: Array<{ agentMeta: string | null }>,
  index: ClaudeTranscriptAnchorIndex | null,
): string[] {
  if (!index) return [];
  const uuids = new Set<string>();
  for (const row of rows) {
    const meta = parseClaudeAgentMeta(row.agentMeta);
    if (!meta.parentUuid) continue;
    const entry =
      (meta.uuid ? index.byUuid.get(meta.uuid) : undefined) ??
      (meta.requestId ? index.assistantByRequestId.get(meta.requestId) : undefined);
    if (entry?.toolParentUuid === meta.parentUuid) uuids.add(meta.parentUuid);
  }
  return [...uuids];
}

async function commitForkSession<T extends ForkSessionArgs>(client: DbClient, inheritedBudget: number | (() => Promise<void>) | null, args: T, preSend?: () => void, retainNative?: () => void) {
  const child = args.newSession;
  const readChild = async () => {
    const [row] = await client.drizzle.select().from(sessions).where(eq(sessions.id, child.id));
    return row;
  };
  try {
    if (preSend) await client.tx('fork.session', args, undefined, preSend);
    else await client.tx('fork.session', args);
    retainNative?.();
  } catch (error) {
    if (isDbTransportOutcomeUnknown(error)) {
      retainNative?.();
      const row = await readChild().catch(() => undefined);
      if (row?.id === child.id && row.parentSessionId === child.parentSessionId
        && row.sdkSessionId === child.sdkSessionId && row.forkedAtMessageId === child.forkedAtMessageId) {
        return row;
      }
      log.warn('fork: transaction outcome could not be confirmed', {
        sourceSessionId: args.sourceSessionId, childSessionId: child.id, sdkSessionId: child.sdkSessionId,
      });
      throw error;
    }
    if (inheritedBudget !== null) {
      preSend?.();
      if (typeof inheritedBudget === 'function') await inheritedBudget();
      else pruneSessionContextWindowBudget(child.id);
    }
    if (child.sdkSessionId) {
      log.error('fork: native session created but DB transaction failed', {
        sourceSessionId: args.sourceSessionId, childSessionId: child.id, sdkSessionId: child.sdkSessionId,
      });
    }
    throw error;
  }
  return readChild();
}

async function forkSessionAtMessage(
  ports: ForkOrchestrationPorts,
  sourceSessionId: string,
  messageClientId: string,
  options: {
    sideChat?: boolean; childId?: string; target?: ForkTarget;
    reserveSideChat?: (snapshot: string) => void;
    setSideChatRetryable?: (retryable: boolean) => void;
    admitTarget?: (target: ForkTarget) => Promise<ForkTarget>;
    assertCurrent?: () => Promise<void>;
    onPrepared?: (snapshot: string) => Promise<void>;
    onOutcome?: (outcome: ForkOutcome, sdkSessionId?: string) => Promise<void>;
    beforeEffect?: () => void;
    beforeNativeWrite?: (scope: 'local' | 'remote') => Promise<void>;
  } = {},
): Promise<Session & { forkOutcome: ForkOutcome }> {
  await assertTaskActionCurrent();
  await options.assertCurrent?.();
  const dbClient = getDbClient();
  const db = dbClient.drizzle;

  const [source] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.id, sourceSessionId))
    .limit(1);
  if (!source || source.status === 'deleted') {
    throw forkError('SOURCE_NOT_FOUND', `Source session ${sourceSessionId} 不存在`);
  }

  assertCindyMakeSessionAvailable(source.source);

  if (source.remoteHostId) {
    throw forkError('REMOTE_NOT_SUPPORTED', '远端会话暂不支持在本地 fork');
  }

  const [target] = await db
    .select({
      id: messages.id,
      clientId: messages.clientId,
      role: messages.role,
      createdAt: messages.createdAt,
      rowid: messageRowid,
    })
    .from(messages)
    .where(and(eq(messages.sessionId, sourceSessionId), eq(messages.clientId, messageClientId),
      isNull(messages.rewindAt), source.clearedAt === null ? undefined : gt(messages.createdAt, source.clearedAt)))
    .limit(1);
  if (!target) {
    throw forkError('MESSAGE_NOT_FOUND', `Message ${messageClientId} 不存在于 ${sourceSessionId}`);
  }
  if (target.role !== 'user' && target.role !== 'assistant') {
    throw forkError('NOT_USER_MESSAGE', 'fork 只能在 user 或 assistant 消息上发起');
  }

  let selectedTarget: ForkTarget | undefined;
  if (options.target) {
    if (!options.admitTarget) throw forkError('UNSUPPORTED_HISTORY', 'History handoff is not supported by this host');
    options.beforeEffect?.();
    selectedTarget = await options.admitTarget(options.target);
    await options.assertCurrent?.();
  }
  const nativeSource = await resolveForkNativeSource(sourceSessionId, source, target, selectedTarget);
  const forkSource = nativeSource;
  if (forkSource.agentKind === 'acp') {
    if (!pluginEngineKeyFromProviderId(forkSource.providerId)) {
      throw forkError('UNSUPPORTED_HISTORY', 'Plugin engine task is missing its engine identity');
    }
    if (
      forkSource.agentDeviceId
      && (
        isSharedTaskPeer(forkSource.agentDeviceId)
        || Boolean(parseProviderSharePeer(forkSource.agentDeviceId))
        || !/^[A-Za-z0-9_.:-]{1,128}$/.test(forkSource.agentDeviceId)
      )
    ) {
      throw forkError('UNSUPPORTED_HISTORY', 'Invalid plugin engine target device');
    }
  }

  let copyBoundary: MessagePosition;
  if (target.role === 'user') {
    copyBoundary = { createdAt: target.createdAt, rowid: target.rowid };
  } else {
    let historyBoundary: MessagePosition | undefined;
    for (const boundary of [forkSource.nextSwitch, forkSource.rewindBoundary, forkSource.rebuildCutoff]) {
      if (boundary && (!historyBoundary || isBefore(boundary, historyBoundary))) historyBoundary = boundary;
    }
    const [nextBoundary] = await db
      .select({ createdAt: messages.createdAt, rowid: messageRowid })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sourceSessionId),
          or(
            and(eq(messages.role, 'user'), isNull(messages.rewindAt)),
            and(eq(messages.role, 'message_tombstone'), sql.raw(DELETED_USER_HEAD_TOMBSTONE_SQL)),
          ),
          or(
            gt(messages.createdAt, target.createdAt),
            and(eq(messages.createdAt, target.createdAt), gt(messageRowid, target.rowid)),
          ),
          historyBoundary ? beforePosition(historyBoundary) : undefined,
        ),
      )
      .orderBy(asc(messages.createdAt), asc(messageRowid))
      .limit(1);
    copyBoundary = nextBoundary
      ? { createdAt: nextBoundary.createdAt, rowid: nextBoundary.rowid }
      : { createdAt: Number.MAX_SAFE_INTEGER, rowid: null };
    if (historyBoundary && isBefore(historyBoundary, copyBoundary)) copyBoundary = historyBoundary;
  }
  const afterClear = source.clearedAt === null ? undefined : gt(messages.createdAt, source.clearedAt);
  if (forkSource.rebuildCutoff) {
    const tombstoneRows = await db
      .select({ id: messages.id, agentMeta: messages.agentMeta })
      .from(messages)
      .where(and(
        eq(messages.sessionId, sourceSessionId),
        eq(messages.role, 'message_tombstone'),
        afterClear,
        beforePosition(copyBoundary),
      ));
    if (tombstoneRows.some(row => !isValidDeletedMessageTombstone(row.id, row.agentMeta))) {
      throw forkError('UNSUPPORTED_HISTORY', '无法确认已删除消息对应的历史轮次');
    }
  }

  const copyRows = await db
    .select({
      id: messages.id,
      clientId: messages.clientId,
      role: messages.role,
      content: messages.content,
      toolUseId: messages.toolUseId,
      agentMeta: messages.agentMeta,
      agentKind: messages.agentKind,
      createdAt: messages.createdAt,
      rowid: messageRowid,
      rewindAt: messages.rewindAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sourceSessionId),
        afterClear,
        beforePosition(copyBoundary),
        or(isNull(messages.rewindAt), and(
          eq(messages.role, 'message_tombstone'),
          eq(messages.content, 'null'),
          isNull(messages.toolUseId),
          isNull(messages.agentKind),
          sql.raw(DELETED_USER_HEAD_TOMBSTONE_SQL),
        )),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));

  const sourceMessages = copyRows.filter(row => row.rewindAt == null);
  const sourceMessagesDigest = computeForkSourceMessagesDigest(copyRows);
  if (options.onPrepared || options.reserveSideChat) {
    const snapshot = JSON.stringify([source.clearedAt, target.id, sourceMessagesDigest, nativeSource]);
    options.reserveSideChat?.(snapshot);
    await options.onPrepared?.(snapshot);
  }
  await options.assertCurrent?.();

  const isCodex = forkSource.agentKind === 'codex';
  const usesTailTurnFork = isCodex || forkSource.agentKind === 'pi' || forkSource.agentKind === 'acp';
  let assistantUuid: string | undefined;
  let lastTurnId: string | undefined;
  let forkAtTimestampMs: number | undefined;
  let tailTurnsToDrop: number | undefined;
  let claudeAnchorIndex: ClaudeTranscriptAnchorIndex | null = null;
  let claudeHistoryHandoff = false;
  const firstUserSwitchBoundary = findFirstUserAfterSwitchBoundary(
    sourceMessages,
    target.role,
    forkSource.agentKind,
    !selectedTarget && !source.remoteHostId && !forkSource.agentDeviceId ? forkSource : null,
  );
  const rebuildFreshCodexHandoff = firstUserSwitchBoundary?.freshLocalCodexRecovery === true;
  if (!usesTailTurnFork && forkSource.sdkSessionId) {
    claudeAnchorIndex = forkSource.agentDeviceId ? null : await loadClaudeTranscriptAnchorIndex({
      sdkSessionId: forkSource.sdkSessionId,
      workingDir: source.workingDir,
      claudeConfigDir: readBoundClaudeConfigDir(forkSource.sdkSessionId),
    }).catch(() => null);
    assistantUuid = resolveClaudeAssistantAnchor(
      sourceMessages,
      forkSource.sdkSessionId,
      claudeAnchorIndex,
    );
    if (!assistantUuid && (!firstUserSwitchBoundary || firstUserSwitchBoundary.nativeHistoryRestored)) {
      if (!firstUserSwitchBoundary && !sourceMessages.some((row) => row.role === 'assistant')) {
        throw forkError('NO_PRIOR_ASSISTANT', '请在 AI 回复之后的提问上 fork');
      }
      claudeHistoryHandoff = true;
    }
  } else if (!rebuildFreshCodexHandoff && forkSource.reuseVendorSession && forkSource.sdkSessionId) {
    if (isCodex) {
      lastTurnId = resolveCodexTurnAnchor(sourceMessages, forkSource.sdkSessionId);
      if (!lastTurnId) forkAtTimestampMs = resolveCodexForkEventTimestamp(sourceMessages);
    }
    tailTurnsToDrop = await countCodexTailTurns(
      sourceSessionId,
      source.sdkSessionId,
      forkSource.sdkSessionId,
      source.clearedAt,
      copyBoundary,
    );
  }

  const newTitle = source.title.startsWith('[Fork') ? source.title : `[Fork] ${source.title}`;
  const newSessionId = options.childId ?? createBusinessSessionId();
  await assertTaskActionCurrent();
  let newSdkSessionId: string | null = null;
  let uuidMap = new Map<string, string>();
  let initialContextTokens: number | undefined;
  let usedNativeForkAnchor = false;
  let needsHistoryRecovery = isCodex
    && !forkSource.reuseVendorSession
    && forkSource.rebuildReason === 'native-session-recovery';
  if (
    !rebuildFreshCodexHandoff &&
    forkSource.reuseVendorSession &&
    forkSource.sdkSessionId &&
    (usesTailTurnFork || assistantUuid)
  ) {
    const agentKind = dbToMakerAgentKind(forkSource.agentKind);
    const sourceSdkSessionId = forkSource.sdkSessionId;
    const forkOptions = {
      sourceSdkSessionId,
      model: forkSource.model,
      providerId: forkSource.providerId,
      upToMessageId: assistantUuid,
      ...(lastTurnId ? { lastTurnId } : {}),
      ...(forkAtTimestampMs !== undefined ? { forkAtTimestampMs } : {}),
      ...(tailTurnsToDrop !== undefined ? { tailTurnsToDrop } : {}),
      title: newTitle,
      workingDir: source.workingDir ?? undefined,
      remoteHostId: source.remoteHostId ?? null,
    };
    const forkRemote = async () => {
      const ownerRoute = forkSource.agentDeviceId!;
      options.beforeEffect?.();
      const location = await ports.sharedTask.authorizeHistory(ownerRoute, sourceSessionId, agentKind, forkSource.model,
        undefined, undefined, undefined, options.beforeEffect);
      let childGeneration: string | undefined;
      if (location.direct) {
        const deviceId = parseProviderSharePeer(location.target)?.deviceId;
        if (!deviceId) throw new Error('[REMOTE_AGENT_INVALID] invalid shared history executor');
        options.beforeEffect?.();
        options.setSideChatRetryable?.(false);
        const child = await ports.sharedTask.authorizeExecutor(ownerRoute, newSessionId, agentKind, forkSource.model, deviceId, options.beforeEffect ?? true);
        childGeneration = child.generation;
      }
      try {
        return await forkRemoteAgentSession(remoteAgentInvoker(location.target, ports.sharedTask.invoke), {
          sourceSdkSessionId,
          upToMessageId: assistantUuid,
          lastTurnId,
          tailTurnsToDrop,
          forkAtTimestampMs,
          sourceSessionId,
          newSessionId,
          agentKind,
          model: forkSource.model,
          providerId: forkSource.providerId,
        }, options.beforeNativeWrite || options.setSideChatRetryable ? async () => {
          await options.beforeNativeWrite?.('remote');
          options.setSideChatRetryable?.(false);
        } : undefined, options.beforeEffect);
      } catch (error) {
        if (location.direct) {
          options.beforeEffect?.();
          await ports.sharedTask.release(ownerRoute, newSessionId, childGeneration, options.beforeEffect).catch(() => undefined);
        }
        throw error;
      }
    };
    const localCodexFork = isCodex && !forkSource.agentDeviceId;
    const preserveArchivedCodexSource = localCodexFork && source.status === 'archived';
    const localForkOptions = localCodexFork
      ? {
          ...forkOptions,
          shouldRestoreArchivedSource: () => isCodexThreadArchivedInDb(
            dbClient,
            sourceSdkSessionId,
            source.remoteHostId ?? null,
            sourceSessionId,
            async () => {
              await assertTaskActionCurrent();
              await options.assertCurrent?.();
            },
          ),
        }
      : forkOptions;
    const runLocalFork = async () => {
      await options.beforeNativeWrite?.('local');
      await options.assertCurrent?.();
      options.beforeEffect?.();
      const maker = ports.getMaker();
      options.setSideChatRetryable?.(false);
      try {
        return await maker.forkSdkSession(agentKind, localForkOptions);
      } catch (error) {
        if (error instanceof NotSupportedError || error instanceof CodexResumePreparationBlockedError ||
            (error instanceof Error && agentKind === 'pi' && /^(pi fork: session load failed:|pi get_fork_messages failed:|pi get_tree failed:|pi fork target unavailable )/.test(error.message)))
          options.setSideChatRetryable?.(true);
        if (!isCodex) throw error;
        await assertTaskActionCurrent();
        await options.assertCurrent?.();
        if (isIpcError(error)) throw error;
        if (isCodexHistoryRecoveryRequired(error) && (sourceMessages.length > 0 || target.role === 'user')) {
          needsHistoryRecovery = true;
          return {
            newSdkSessionId: null,
            uuidMap: new Map<string, string>(),
            initialContextTokens: undefined,
            usedNativeForkAnchor: false,
          };
        }
        const detail = codexForkFailureDetail(error);
        throw forkError('CODEX_FORK_STATE_UNAVAILABLE', detail);
      }
    };
    const forkResult = await (forkSource.agentDeviceId
      ? forkRemote().catch((err: unknown) => {
          if (forkSource.agentKind === 'cc' && isRemoteNativeForkFailure(err)) {
            claudeHistoryHandoff = true;
            return {
              newSdkSessionId: null,
              uuidMap: new Map<string, string>(),
              initialContextTokens: undefined,
              usedNativeForkAnchor: false,
            };
          }
          throw err;
        })
      : preserveArchivedCodexSource
        ? withSessionRouteLock(sourceSessionId, runLocalFork)
        : runLocalFork());
    ({ newSdkSessionId, uuidMap, initialContextTokens, usedNativeForkAnchor = false } = forkResult);
  }
  const canCopyFrozenPrefix = !newSdkSessionId || !usesTailTurnFork || usedNativeForkAnchor;
  const lastSourceMessage = copyRows.at(-1);
  const snapshotBoundary = canCopyFrozenPrefix
    && copyBoundary.createdAt === Number.MAX_SAFE_INTEGER && lastSourceMessage
    ? { createdAt: lastSourceMessage.createdAt, rowid: lastSourceMessage.rowid + 1 }
    : copyBoundary;
  const forkContextTokens = normalizePositiveInt(initialContextTokens);
  const pluginEngineFork = forkSource.agentKind === 'acp';
  const nativeCodexSwitchIndex = newSdkSessionId && firstUserSwitchBoundary?.handoffCompacted
    ? firstUserSwitchBoundary.nativeCodexSwitchIndex : undefined;
  const rebuildSwitchHandoff = rebuildFreshCodexHandoff
    || (firstUserSwitchBoundary?.handoffCompacted === true && !newSdkSessionId);
  const handoffReason = needsHistoryRecovery || claudeHistoryHandoff || rebuildSwitchHandoff
    ? 'native-session-recovery' as const
    : !forkSource.reuseVendorSession ? forkSource.rebuildReason : undefined;
  const needsHandoff = handoffReason && (!pluginEngineFork || sourceMessages.length > 0);
  const forkContextWindow = (needsHandoff && !newSdkSessionId) || selectedTarget ? 0 : normalizePositiveInt(source.contextWindow);
  const sameContextRoute = forkSource.agentKind === forkEngineKind(source.agentKind) &&
    forkSource.model === source.model && forkSource.providerId === source.providerId;

  const now = Date.now();

  const newMessageIds = copyRows.map(() => ({
    id: createMonotonicUuidV7(now),
    clientId: createMonotonicUuidV7(now),
  }));
  const targetContextWindow = needsHandoff || nativeCodexSwitchIndex !== undefined
    ? pluginEngineFork
      ? (selectedTarget ? null : source.contextWindow && source.contextWindow > 0 ? source.contextWindow : null)
      : await ports.resolveHandoffWindow(sourceSessionId, {
          ...forkSource, agentKind: dbToMakerAgentKind(forkSource.agentKind), remoteHostId: source.remoteHostId,
        })
    : null;
  const handoffRows = needsHandoff || nativeCodexSwitchIndex !== undefined
    ? await recoverForkRefusalPositions(db, sourceSessionId, sourceMessages) : sourceMessages;
  const attachmentSessionIds = needsHandoff || nativeCodexSwitchIndex !== undefined
    ? await collectForkAttachmentSessionIds(db, source)
    : [source.id];
  const resetHandoff = nativeCodexSwitchIndex !== undefined ? buildForkHandoff({
    rows: handoffRows.slice(0, nativeCodexSwitchIndex + 1),
    agentKind: forkSource.agentKind, reason: 'native-session-recovery',
    sessionId: newSessionId, sourceSessionIds: attachmentSessionIds, targetContextWindow,
  }) : undefined;
  const recoveryMarker = needsHandoff ? buildForkRecoveryMarker({
    source: forkSource, rows: handoffRows, sessionId: newSessionId, sourceSessionIds: attachmentSessionIds, now, sourceMessagesDigest,
    newMessageIds: newMessageIds.filter((_, index) => copyRows[index].rewindAt == null),
    agentKind: forkSource.agentKind,
    chatHistoryOnly: Boolean(selectedTarget) || rebuildSwitchHandoff,
    reason: handoffReason,
    targetContextWindow,
  }) : undefined;
  const txUuidMap = usesTailTurnFork
    ? uuidMap
    : augmentClaudeForkUuidMapForSyntheticRows(sourceMessages, uuidMap, claudeAnchorIndex);
  const legacyTranscriptParentUuids = usesTailTurnFork
    ? []
    : collectLegacyClaudeTranscriptParentUuids(sourceMessages, claudeAnchorIndex);
  const toolParentUuids = usesTailTurnFork
    ? []
    : collectClaudeToolParentUuids(sourceMessages, claudeAnchorIndex);
  await options.onOutcome?.(newSdkSessionId ? 'native' : 'history-handoff', newSdkSessionId ?? undefined);
  await assertTaskActionCurrent();
  await options.assertCurrent?.();
  options.beforeEffect?.();
  options.setSideChatRetryable?.(false);
  const inheritedBudget = options.beforeEffect
    ? await inheritForkBudget(sourceSessionId, newSessionId, options.beforeEffect)
    : copySessionContextWindowBudget(sourceSessionId, newSessionId);
  await ports.inheritTaskAccount?.(source, forkSource, newSessionId, options.beforeEffect);
  const row = await commitForkSession(
    dbClient,
    inheritedBudget,
    {
      sourceSessionId,
      ...((options.onPrepared || options.target) ? { sourceAnchorClientId: messageClientId } : {}),
      sourceClearedAt: source.clearedAt,
      targetCreatedAt: snapshotBoundary.createdAt,
      targetRowid: snapshotBoundary.rowid,
      sourceMessagesDigest,
      copyDeletedUserHeads: true,
      newSession: {
        id: newSessionId,
        ...(options.sideChat ? { source: 'side-chat' as const } : {}),
        title: newTitle,
        workingDir: source.workingDir,
        model: forkSource.model,
        providerId: forkSource.providerId,
        effort: selectedTarget?.effort === undefined ? source.effort : selectedTarget.effort as typeof source.effort,
        permissionMode: source.permissionMode,
        status: 'active',
        sdkSessionId: newSdkSessionId,
        totalTokenUsage: 0,
        totalCostUsd: 0,
        contextTokens: forkContextTokens,
        contextWindow: forkContextWindow,
        contextWindowRuntime: sameContextRoute && forkContextWindow > 0 && source.contextWindowRuntime === forkContextWindow
          ? forkContextWindow : null,
        fastMode: selectedTarget?.fastMode ?? (forkSource.agentKind === source.agentKind ? source.fastMode : false),
        clearedAt: null,
        pinnedAt: null,
        userSendAt: now,
        agentKind: forkSource.agentKind,
        workspaceKind: source.workspaceKind,
        remoteHostId: source.remoteHostId ?? null,
        agentDeviceId: forkSource.agentDeviceId,
        codexHistoryHasProductPrompt: selectedTarget ? false : source.codexHistoryHasProductPrompt,
        parentSessionId: source.id,
        forkedAtMessageId: messageClientId,
        createdAt: now,
        updatedAt: now,
      },
      uuidMap: Array.from(txUuidMap.entries()),
      ...(usedNativeForkAnchor && forkSource.sdkSessionId && newSdkSessionId
        ? { nativeForkAnchorSessionMap: [[forkSource.sdkSessionId, newSdkSessionId]] }
        : {}),
      ...(legacyTranscriptParentUuids.length > 0 ? { legacyTranscriptParentUuids } : {}),
      ...(toolParentUuids.length > 0 ? { toolParentUuids } : {}),
      detachAgentSwitchSessions: true,
      resetHandoffBoundaryClientId: rebuildSwitchHandoff || claudeHistoryHandoff
        ? null
        : firstUserSwitchBoundary?.clientId ?? null,
      ...(resetHandoff ? { resetHandoff: {
        handoff: resetHandoff.handoff,
        handoffChars: resetHandoff.handoff.length,
        handoffTokens: resetHandoff.handoffTokens,
        handoffCoverage: resetHandoff.handoffCoverage,
      } } : {}),
      newMessageIds,
      recoveryMarker,
    },
    options.beforeEffect,
  );
  if (!row) {
    throw new Error('Fork session 创建后查询失败');
  }
  if (claudeHistoryHandoff) {
    log.warn('fork: Claude native anchor unavailable, handing off from chat history', {
      sourceSessionId,
      remote: Boolean(forkSource.agentDeviceId),
      copiedMessages: sourceMessages.length,
    });
  }
  return { ...sessionToCamel({ ...row, messageCount: sourceMessages.length + (recoveryMarker ? 1 : 0) }),
    forkOutcome: newSdkSessionId ? 'native' : 'history-handoff' };
}

type StripWriter = {
  assertCurrent(): void;
  registerRollout(receipt: { check(): void; discard(): void }): void;
  assertBound(): void;
  retain(): void;
  discard(): void;
};

async function forkSessionStripEncrypted(ports: ForkOrchestrationPorts, sourceSessionId: string, assertWrite?: () => void): Promise<Session> {
  const dbClient = getDbClient();
  if (!assertWrite) return stripFork(ports, sourceSessionId, dbClient);
  const snapshot = getCurrentDbClientSnapshot();
  const owner = activeDataOwnerId();
  const generation = ownerGeneration();
  let rollout: { check(): void; discard(): void } | undefined;
  const writer: StripWriter = {
    assertCurrent() {
      assertWrite();
      if (!owner || owner !== activeDataOwnerId() || generation !== ownerGeneration() || isOwnerBoundaryPending()
        || snapshot?.client !== dbClient || getCurrentDbClientSnapshot() !== snapshot)
        throw new Error('The original fork writer changed');
      rollout?.check();
    },
    registerRollout(receipt) { rollout = receipt; },
    assertBound() { if (!rollout) throw new Error('Missing native fork receipt'); },
    retain() { rollout = undefined; },
    discard() { rollout?.discard(); rollout = undefined; },
  };
  writer.assertCurrent();
  try { return await stripFork(ports, sourceSessionId, dbClient, writer); }
  finally { writer.discard(); }
}

async function stripFork(ports: ForkOrchestrationPorts, sourceSessionId: string, dbClient: DbClient, writer?: StripWriter): Promise<Session> {
  const db = dbClient.drizzle;

  const [source] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.id, sourceSessionId))
    .limit(1);
  writer?.assertCurrent();
  if (!source) {
    throw forkError('SOURCE_NOT_FOUND', `Source session ${sourceSessionId} 不存在`);
  }

  assertCindyMakeSessionAvailable(source.source);

  if (source.agentKind !== 'codex') {
    throw forkError('NOT_CODEX_SESSION', '仅 Codex 会话支持剥离协议加密内容');
  }
  if (source.remoteHostId) {
    throw forkError(
      'REMOTE_NOT_SUPPORTED',
      '远端 Codex 会话暂不支持剥离 fork(rollout 在远端,本地无法剥离)',
    );
  }
  if (source.agentDeviceId) {
    throw forkError('REMOTE_NOT_SUPPORTED', '这个任务的 Agent 在另一台电脑运行，暂不支持分叉');
  }
  if (!source.sdkSessionId) {
    throw forkError('SOURCE_NEVER_RAN', '原会话尚未运行，无法 fork');
  }

  const childRows = await db
    .select()
    .from(sessions)
    .where(
      and(eq(sessions.parentSessionId, sourceSessionId), isNull(sessions.forkedAtMessageId)),
    );
  const reused = childRows.reduce<(typeof childRows)[number] | null>((latest, row) => {
    if (row.status === 'deleted' || !String(row.title).startsWith(STRIP_FORK_TITLE_PREFIX)) {
      return latest;
    }
    if (!latest || Number(row.createdAt ?? 0) > Number(latest.createdAt ?? 0)) return row;
    return latest;
  }, null);

  const sourceMessages = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sourceSessionId),
        source.clearedAt === null ? undefined : gt(messages.createdAt, source.clearedAt),
        isNull(messages.rewindAt),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));
  const maxCreatedAt = sourceMessages.reduce(
    (max, message) => Math.max(max, Number(message.createdAt ?? 0)),
    0,
  );
  if (reused) {
    const [latestCopied] = await db
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, reused.id),
          isNull(messages.rewindAt),
          lt(messages.createdAt, Number(reused.createdAt ?? 0)),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(1);
    if (Number(latestCopied?.createdAt ?? 0) >= maxCreatedAt) {
      writer?.assertCurrent();
      return sessionToCamel({ ...reused, messageCount: 0 });
    }
  }
  const copyBeforeCreatedAt = maxCreatedAt + 1;

  await assertForkRangeDoesNotCrossAgentSwitch(
    sourceSessionId,
    source.clearedAt,
    copyBeforeCreatedAt,
  );

  const newTitle = source.title.startsWith(STRIP_FORK_TITLE_PREFIX)
    ? source.title
    : `${STRIP_FORK_TITLE_PREFIX} ${source.title}`;
  const preserveArchivedCodexSource = source.status === 'archived';
  const runStripFork = async () => {
    writer?.assertCurrent();
    try {
      return await ports.getMaker().forkSdkSession('codex', {
        sourceSdkSessionId: source.sdkSessionId!,
        model: source.model,
        providerId: source.providerId,
        upToMessageId: undefined,
        title: newTitle,
        workingDir: source.workingDir ?? undefined,
        stripEncryptedReasoning: true,
        ...(writer && { localStripWriter: writer }),
        remoteHostId: source.remoteHostId ?? null,
        shouldRestoreArchivedSource: () => isCodexThreadArchivedInDb(
          dbClient,
          source.sdkSessionId!,
          source.remoteHostId ?? null,
          sourceSessionId,
          () => writer?.assertCurrent(),
        ),
      });
    } catch (err) {
      writer?.assertCurrent();
      if (isIpcError(err)) throw err;
      if (isCodexHistoryRecoveryRequired(err) && (sourceMessages.length > 0 || source.contextTokens === 0)) {
        writer?.discard();
        return { newSdkSessionId: null, uuidMap: new Map<string, string>() };
      }
      const detail = codexForkFailureDetail(err);
      throw forkError('CODEX_FORK_STATE_UNAVAILABLE', detail);
    }
  };
  const { newSdkSessionId, uuidMap } = await (preserveArchivedCodexSource
    ? withSessionRouteLock(sourceSessionId, runStripFork)
    : runStripFork());

  if (newSdkSessionId) writer?.assertBound();
  const now = Date.now();
  const newSessionId = createBusinessSessionId();
  const newMessageIds = sourceMessages.map(() => ({
    id: createMonotonicUuidV7(now),
    clientId: createMonotonicUuidV7(now),
  }));
  const recoveryMarker = newSdkSessionId === null ? buildForkRecoveryMarker({
    source, rows: sourceMessages, newMessageIds, sessionId: newSessionId,
    sourceSessionIds: await collectForkAttachmentSessionIds(db, source), now,
    agentKind: 'codex', reason: 'native-session-recovery',
    targetContextWindow: await ports.resolveHandoffWindow(sourceSessionId, { ...source, agentKind: 'codex' }),
  }) : undefined;
  writer?.assertCurrent();
  const inheritedBudget = writer ? await inheritForkBudget(sourceSessionId, newSessionId, writer.assertCurrent)
    : copySessionContextWindowBudget(sourceSessionId, newSessionId);
  await ports.inheritTaskAccount?.(source, source, newSessionId, writer?.assertCurrent);
  const row = await commitForkSession(
    dbClient,
    inheritedBudget,
    {
      sourceSessionId,
      sourceClearedAt: source.clearedAt,
      targetCreatedAt: copyBeforeCreatedAt,
      targetRowid: null,
      newSession: {
        id: newSessionId,
        title: newTitle,
        workingDir: source.workingDir,
        model: source.model,
        providerId: source.providerId,
        effort: source.effort,
        permissionMode: source.permissionMode,
        status: 'active',
        sdkSessionId: newSdkSessionId,
        totalTokenUsage: 0,
        totalCostUsd: 0,
        contextTokens: 0,
        contextWindow: 0,
        fastMode: source.fastMode,
        clearedAt: null,
        pinnedAt: null,
        userSendAt: now,
        agentKind: source.agentKind,
        workspaceKind: source.workspaceKind,
        codexHistoryHasProductPrompt: source.codexHistoryHasProductPrompt,
        parentSessionId: source.id,
        forkedAtMessageId: null,
        createdAt: now,
        updatedAt: now,
      },
      uuidMap: Array.from(uuidMap.entries()),
      newMessageIds,
      recoveryMarker,
    },
    writer?.assertCurrent, writer?.retain,
  );
  if (!row) {
    throw new Error('Fork session 创建后查询失败');
  }
  return sessionToCamel({ ...row, messageCount: sourceMessages.length + (recoveryMarker ? 1 : 0) });
}

type BoundToPorts<F> = F extends (ports: ForkOrchestrationPorts, ...args: infer A) => infer R ? (...args: A) => R : never;

export interface ForkOrchestration {
  createSideChat: BoundToPorts<typeof createSideChat>;
  forkSessionAtMessage: BoundToPorts<typeof forkSessionAtMessage>;
  forkSessionStripEncrypted: BoundToPorts<typeof forkSessionStripEncrypted>;
}

export function createForkOrchestration(ports: ForkOrchestrationPorts): ForkOrchestration {
  return {
    createSideChat: (...args) => createSideChat(ports, ...args),
    forkSessionAtMessage: (...args) => forkSessionAtMessage(ports, ...args),
    forkSessionStripEncrypted: (...args) => forkSessionStripEncrypted(ports, ...args),
  };
}
