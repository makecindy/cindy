import { projectHandoffPreview, type HandoffCoverage } from '../../maker-ipc/agentHandoff.js';
import { commitContextRebuildWithPorts } from '../contextRebuildPersistence.js';
import { rebroadcastAgentSwitchBoundaryWith } from '../agentSwitchRows.js';
import { patchMessageAgentMetaWithResultRow, findVisibleToolUseMessageByAliasesRow,
  writeMessageContentRow, rollbackAssistantMessageRow, readVisiblePiUserEntry, writeWindowMessageAgentMeta } from '../messageMutations.js';
import { cancelPendingAsyncAskUserByRequestId } from '../staleAsyncAskUserReconcile.js';
import type { MessageAgentMetaPatchResult, VisibleToolUseMessageLink } from '../messageMutations.js';
export type { MessageAgentMetaPatchResult, VisibleToolUseMessageLink } from '../messageMutations.js';
import { broadcastSubagentRunsInvalidated } from './subagentRuns.js';
import { invalidateSessionGetFlight } from './sessionGetSingleFlight.js';
import type { GoalEdit } from '../../goal-host/goalEditCore.js';
import { writeGoalEdit } from '../../goal-host/writeGoalEdit.js';
import { assertTaskAcceptsInput } from '../../task-migration/moveFence.js';
import { writeMessageRow, type MessageWriteOptions } from '../messageWrite.js';
import { scheduleNativeHistoryBackupCleanup } from '../../remote-agent/controller/nativeHistoryBackup.js';

import { ipcMain, BrowserWindow } from 'electron';
import {
  and,
  asc,
  eq,
  lt,
  gt,
  desc,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { historyViewLeaves, isHistoryViewUnavailable } from '@cindy/maker-shared/message-window';
import { projectMcpAppHistory } from '../../mcp-apps/history.js';

import { getDbClient } from '../client/current';
import type { DbClient } from '../client/DbClient';
import { lastUserMessageOriginSql } from '../sessionLastUserMessageOrigin.js';
import { isProvisionalSession } from '../provisionalSessions.js';
import { latestVisiblePreviewRow } from '../latestMessageText';
import { parseNavIndexPageOptions, readSessionNavIndex } from '../messageNavIndex';
import { finishMessageEdit, publishMessagePreview } from './messageEditExecutionCore.js';
import { dailySessionUsage, messages, sessions } from '../schema';
import { messageRowid, supersedeRetriedUserTurnWithPorts } from '../retriedUserTurnSupersede.js';
import { readMessagesAround } from '../messagesAroundRead.js';
import {
  messageToCamel,
  messageCreateToRow,
  extractMessagePreview,
  safeStringify,
} from '../mapper';
import { assertAccountMessageContentAvailable } from './accountRecordActionsCore.js';
import { throwIpcError, requireString } from '../../utils/ipcValidate';
import * as broadcastTap from '../../device-link/broadcast-tap';
import { createLogger } from '../../logger';
import { collectCindyMediaHashes, commitMessageMediaRefs } from '../../cindy-media/chatAttachments';
import { restoreTaskImageRows } from '../../cindy-media/taskImageDelivery';
import {
  removeRefs as removeMediaRefs,
  removeSessionAttachmentRefIfUnreferencedByLiveMessage,
} from '../../cindy-media/ledger';
import { adoptLegacySessionBeforeOpen } from '../../session-import/legacy';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../../device-link/invoke-context';
import { onMessageCreated as onChatMessageCreatedForEmbedding } from '../../embedders/chat-history-embedder';
import { recomputePrRefsForSession } from '../../git-context/prRefsStore';
import { reconcileCorrectedMessagePrRefs, trackMessagePrRefs } from '../messagePrRefs';
import {
  isSyntheticTriggerText,
  mergeDismissedIntoErrorContent,
} from '../../../shared/interruptedTurn.js';
import { turnEstimateAmounts } from '../../../shared/turnEstimateAmounts.js';
import { mediaValueEstimates } from '../../../shared/mediaValueEstimates.js';
import { readSessionCostDetails } from '../../usage/sessionCostDetails.js';
import {
  addCompatibleRegionalMoney,
  sumMoneyByCurrency,
  type RegionalMoney,
} from '../../../shared/regionalMoney.js';
import { capReferenceMessageRows, clampAroundRadius, requireReferenceContentCharLimit } from './history.js';
import type { Message, MessageRole, AgentMeta } from '../../../renderer/lib/ccAgent.types';
import { scheduleBotRemoteResourceChangedForSession } from '../../maker-ipc/botRemoteResourceInvalidation';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { selectMakerBroadcastTargets } from '../../maker-ipc/broadcastTargets';
import {
  discardLocalDeltaBroadcastForMessages,
  flushLocalDeltaBroadcastForSession,
} from '../../maker-ipc/localDeltaBroadcast';
import { MAX_HISTORY_SCAN_ROWS, type HistoryPageShape } from './historyViewReader';
import {
  createLocalHistoryViewReader,
  createReadMessagesList,
  getMessageSelectFields,
  hydrateLegacyUserTurnCosts,
  isAutoResumeUserMessage,
  messageToCamelWithRowid,
} from './localHistoryViewReader';
import { setHistoryWorkPageReader } from '../../device-link/historyViewPush';
import { encodeHistoryViewDelta } from '../../device-link/historyViewDelta';
import { isScopedPeer, parseHistoryViewDeltaOptions } from '@cindy/device-link';
import { hasTaskChangeListener, publishTaskChange } from '../taskEvents.js';
import { createMessageClearRecovery } from '../messageClearRecovery.js';
import { markLatestAgentHandoffConsumedWithPorts } from '../agentHandoffPendingQueries.js';

export { listMessagesForAgentHandoff, readAgentHandoffHistoryPage, readReplayHistoryPage, readAutoReviewHistoryPage } from '../agentHandoffHistory.js';
export { findLatestContextRebuildMeta, findLatestUserMessageForRebuild } from '../contextRebuildQueries.js';
export { findForkParentSessionId, findPendingAgentHandoff, findPendingForkOrigin } from '../agentHandoffPendingQueries.js';

const log = createLogger('localDb/messages');

const MESSAGE_DELETION_USER_BOUNDARY_PAGE_SIZE = 32;

const pendingMediaWrites = new WeakMap<DbClient, Map<string, Set<Promise<void>>>>();

function trackMessageMediaWrite(dbClient: DbClient, rowId: string, write: Promise<void>): Promise<void> {
  let rows = pendingMediaWrites.get(dbClient);
  if (!rows) {
    rows = new Map();
    pendingMediaWrites.set(dbClient, rows);
  }
  let writes = rows.get(rowId);
  if (!writes) {
    writes = new Set();
    rows.set(rowId, writes);
  }
  writes.add(write);
  const tracked = writes;
  const trackedRows = rows;
  void write.then(() => {
    tracked.delete(write);
    if (tracked.size === 0 && trackedRows.get(rowId) === tracked) trackedRows.delete(rowId);
  });
  return write;
}

type MessageRow = typeof messages.$inferSelect;
type DataOwnerBroadcastScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope>;

function captureOwnerBroadcastScope(): DataOwnerBroadcastScope | null {
  try {
    const capture = broadcastTap.captureDataOwnerBroadcastScope;
    return capture ? capture() : null;
  } catch {
    return null;
  }
}

function isOwnerBroadcastScopeCurrent(scope: DataOwnerBroadcastScope | null | undefined): boolean {
  if (scope === null || scope === undefined) return true;
  try {
    const isCurrent = broadcastTap.isDataOwnerBroadcastScopeCurrent;
    return isCurrent ? isCurrent(scope) : true;
  } catch {
    return true;
  }
}

function getSafeOwnerPushStamp(): ReturnType<typeof broadcastTap.getSafeDataOwnerPushStamp> {
  try {
    return broadcastTap.getSafeDataOwnerPushStamp?.();
  } catch {
    return undefined;
  }
}

function ownerStampForBroadcast(
  scope: DataOwnerBroadcastScope | null | undefined,
): DataOwnerBroadcastScope['ownerStamp'] | null {
  if (!isOwnerBroadcastScopeCurrent(scope)) return null;
  if (scope !== undefined && scope !== null) return scope.ownerStamp;
  return getSafeOwnerPushStamp();
}

function broadcastOwnedPayload(
  channel: string,
  payload: unknown,
  ownerScope?: DataOwnerBroadcastScope | null,
  localWindowsOnly = false,
): void {
  const ownerStamp = ownerStampForBroadcast(ownerScope);
  if (ownerStamp === null) return;
  const includeOwnerStamp = ownerScope != null || ownerStamp !== undefined;
  if (!localWindowsOnly) {
    if (includeOwnerStamp) {
      broadcastTap.tapWindowBroadcast(channel, payload, ownerStamp);
    } else {
      broadcastTap.tapWindowBroadcast(channel, payload);
    }
  }
  if (
    payload &&
    typeof payload === 'object' &&
    typeof (payload as { sessionId?: unknown }).sessionId === 'string'
  ) {
    flushLocalDeltaBroadcastForSession((payload as { sessionId: string }).sessionId);
  }
  for (const win of selectMakerBroadcastTargets(BrowserWindow.getAllWindows())) {
    try {
      if (includeOwnerStamp) {
        win.webContents.send(channel, payload, ownerStamp);
      } else {
        win.webContents.send(channel, payload);
      }
    } catch {
    }
  }
}

export interface EstimatedSessionValueEntry {
  clientId: string;
  money: RegionalMoney;
  additionalEstimates?: RegionalMoney[];
  costUsd?: number;
}

export type { PriorUserRoundCost } from './localHistoryViewReader';
export { readPriorUserRoundCost } from './localHistoryViewReader';

const VALID_ROLES: ReadonlySet<MessageRole> = new Set([
  'user',
  'assistant',
  'tool_use',
  'tool_result',
  'ask_user',
  'plan_review',
  'thinking',
] as const);

export const readMessagesList = createReadMessagesList({
  importBeforeList: (sessionId, opts) => runMessagesListImportSideEffects(sessionId, {}, opts),
  restoreTaskImages: (client, rows) => restoreTaskImageRows(client, rows),
});

export function registerMessageIpc(
  readRunning: (sessionId: string) => boolean = () => false,
  readLive: (sessionId: string) => Message[] = () => [],
  accountEditFor?: (event: Electron.IpcMainInvokeEvent) => (id: string, clientId: string, content: unknown) => Promise<unknown>,
  reopenVideoSettlementForSession?: (sessionId: string) => Promise<void>,
): void {
  ipcMain.handle('local-db:messages:list', (_e, sessionId: unknown, opts: unknown) =>
    readMessagesList(sessionId, opts));

  const historyView = createLocalHistoryViewReader({
    running: readRunning,
    live: readLive,
    isDeviceLinkCaller: () => isDeviceLinkInvoke(),
    importBeforeList: (sessionId, opts) => runMessagesListImportSideEffects(sessionId, {}, opts),
    restoreTaskImages: (client, rows) => restoreTaskImageRows(client, rows),
  });
  ipcMain.handle('local-db:messages:view', async (event, sessionId: unknown, opts: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    const sid = requireString(sessionId, 'sessionId');
    const before = (opts as { before?: unknown } | null)?.before;
    const context = getDeviceLinkInvokeContext();
    const workLines = (opts as { workLines?: unknown } | null)?.workLines === true && !!context?.historyView && !context.sharedTask;
    const historyDelta = context && !context.sharedTask && !isScopedPeer(context.controllerDeviceId)
      ? parseHistoryViewDeltaOptions(opts) : null;
    const lazyDetails = (opts as { lazyDetails?: unknown } | null)?.lazyDetails === true;
    const retryPending = !isDeviceLinkInvoke() && (opts as { retryPending?: unknown } | null)?.retryPending === true;
    let shape: HistoryPageShape | undefined;
    const page = await historyView.page(sid, before == null ? undefined : requireString(before, 'before'),
      lazyDetails,
      workLines || historyDelta ? { workLines, onShape: (value) => { shape = value; } } : { retryPending }).catch((error) => {
      if (isHistoryViewUnavailable(error)) context?.historyView?.disable();
      throw error;
    });
    if (before == null) {
      if (!context && reopenVideoSettlementForSession) void reopenVideoSettlementForSession(sid).catch(() => undefined);
      const liveKeys = historyViewLeaves(page.items)
        .filter((item) => item.type === 'work' && (item.summary.isStreaming || item.summary.hasRunningTools === true))
        .map((item) => item.key);
      context?.historyView?.update(liveKeys, { workLines, shape });
    }
    return historyDelta && context
      ? encodeHistoryViewDelta(context.controllerDeviceId, sid, `${lazyDetails}:${workLines}`, historyDelta, page, shape) : page;
  });
  setHistoryWorkPageReader((sid, onShape) => historyView.page(sid, undefined, true, { workLines: true, onShape }));
  ipcMain.handle('local-db:messages:view-intent', (event, sessionId: unknown, refs: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    requireString(sessionId, 'sessionId');
    if (!Array.isArray(refs) || refs.length > 100) throwIpcError('INVALID_PARAMS', 'Invalid expanded work groups');
    const keys = refs.map((ref) => requireString(ref?.key, 'key').replace(/^(?:running-)?preview-work-/, 'work-'));
    getDeviceLinkInvokeContext()?.historyView?.setExpanded(keys);
  });
  ipcMain.handle('local-db:messages:work-details', async (event, sessionId: unknown, ref: unknown, opts: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    const sid = requireString(sessionId, 'sessionId');
    const value = ref as { key?: unknown; firstMessageId?: unknown; lastMessageId?: unknown; firstStoredMessageId?: unknown; lastStoredMessageId?: unknown; liveMessageIds?: unknown; parentToolUseId?: unknown } | null;
    const after = (opts as { after?: unknown } | null)?.after;
    if (value?.liveMessageIds != null && (!Array.isArray(value.liveMessageIds) || value.liveMessageIds.length > MAX_HISTORY_SCAN_ROWS)) throwIpcError('INVALID_PARAMS', 'Invalid live work range');
    return historyView.details(sid, {
      key: requireString(value?.key, 'key'),
      ...(value?.parentToolUseId == null ? {} : { parentToolUseId: requireString(value.parentToolUseId, 'parentToolUseId') }),
      firstMessageId: requireString(value?.firstMessageId, 'firstMessageId'),
      lastMessageId: requireString(value?.lastMessageId, 'lastMessageId'),
      ...(value?.firstStoredMessageId == null ? {} : { firstStoredMessageId: requireString(value.firstStoredMessageId, 'firstStoredMessageId') }),
      ...(value?.lastStoredMessageId == null ? {} : { lastStoredMessageId: requireString(value.lastStoredMessageId, 'lastStoredMessageId') }),
      ...(Array.isArray(value?.liveMessageIds) ? { liveMessageIds: value.liveMessageIds.map((id) => requireString(id, 'liveMessageId')) } : {}),
    }, after == null ? undefined : requireString(after, 'after'));
  });

  ipcMain.handle('local-db:messages:around', (_e, sessionId: unknown, messageId: unknown, opts: unknown) =>
    readMessagesAround(getDbClient(), sessionId, messageId, opts, restoreTaskImageRows));

  ipcMain.handle(
    'local-db:messages:around-client-id',
    async (_e, sessionId: unknown, clientId: unknown, opts: unknown) => {
      const sid = requireString(sessionId, 'sessionId');
      const cid = requireString(clientId, 'clientId');
      const aroundOpts = opts as { radius?: unknown; contentCharLimit?: unknown } | undefined;
      const radius = clampAroundRadius(aroundOpts?.radius);
      const contentCharLimit = requireReferenceContentCharLimit(aroundOpts?.contentCharLimit);
      const imageDbClient = getDbClient();
      const db = imageDbClient.drizzle;

      const [sessionRow] = await db
        .select({ clearedAt: sessions.clearedAt })
        .from(sessions)
        .where(eq(sessions.id, sid))
        .limit(1);
      if (!sessionRow) throwIpcError('NOT_FOUND', 'Session 不存在');

      const clearedAtMs = sessionRow.clearedAt ?? null;
      const visibleConds = clearedAtMs === null ? [] : [gt(messages.createdAt, clearedAtMs)];

      const [anchor] = await db
        .select({
          ...getMessageSelectFields(),
          rowid: messageRowid,
        })
        .from(messages)
        .where(
          and(
            eq(messages.clientId, cid),
            eq(messages.sessionId, sid),
            isNull(messages.rewindAt),
            ...visibleConds,
          ),
        )
        .limit(1);
      if (!anchor) throwIpcError('NOT_FOUND', 'Message 不存在');
      const anchorRowid = anchor.rowid;

      const before = await db
        .select({
          ...getMessageSelectFields(),
          rowid: messageRowid,
        })
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, sid),
            isNull(messages.rewindAt),
            sql`(${messages.createdAt}, ${messageRowid}) < (${anchor.createdAt}, ${anchorRowid})`,
            ...visibleConds,
          ),
        )
        .orderBy(desc(messages.createdAt), desc(messageRowid))
        .limit(radius);

      const after = await db
        .select({
          ...getMessageSelectFields(),
          rowid: messageRowid,
        })
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, sid),
            isNull(messages.rewindAt),
            sql`(${messages.createdAt}, ${messageRowid}) > (${anchor.createdAt}, ${anchorRowid})`,
            ...visibleConds,
          ),
        )
        .orderBy(asc(messages.createdAt), asc(messageRowid))
        .limit(radius);

      const rows = await hydrateLegacyUserTurnCosts(
        (await restoreTaskImageRows(imageDbClient, [...before.reverse(), anchor, ...after])).map(messageToCamelWithRowid),
        { clearedAtMs, contiguousWindow: true },
      );
      return capReferenceMessageRows(rows, contentCharLimit);
    },
  );

  ipcMain.handle('local-db:messages:nav-index', async (event, sessionId: unknown, opts?: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    const sid = requireString(sessionId, 'sessionId');
    return readSessionNavIndex(sid, parseNavIndexPageOptions(opts));
  });

  ipcMain.handle('local-db:messages:estimatedSessionValue', async (_e, sessionId: unknown, options?: { includeBreakdown?: boolean; clientId?: unknown }) => {
    const sid = requireString(sessionId, 'sessionId');
    if (options?.includeBreakdown === true && options.clientId !== undefined) {
      return {
        costBreakdown: await readSessionCostDetails(getDbClient(), sid, requireString(options.clientId, 'clientId')),
        totalValueMoney: null,
        entries: [],
      };
    }
    const db = getDbClient().drizzle;

    const [sessionRow] = await db
      .select({
        clearedAt: sessions.clearedAt,
        ...(options?.includeBreakdown === true && {
          recordedTaskTokens: sql<number>`(
            SELECT COALESCE(SUM(${dailySessionUsage.tokens}), 0)
            FROM ${dailySessionUsage}
            WHERE ${dailySessionUsage.sessionId} = ${sid}
          )`,
        }),
      })
      .from(sessions)
      .where(eq(sessions.id, sid))
      .limit(1);
    const clearedAtMs = sessionRow?.clearedAt ?? null;

    const visibleConds = clearedAtMs === null ? [] : [gt(messages.createdAt, clearedAtMs)];
    const rows = await db
      .select({
        clientId: messages.clientId,
        role: messages.role,
        agentMeta: messages.agentMeta,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sid),
          inArray(messages.role, ['assistant', 'user']),
          isNull(messages.rewindAt),
          ...visibleConds,
        ),
      );
    const entries = extractEstimatedSessionValueEntries(rows);
    const totalValueAmounts = sumMoneyByCurrency(entries.flatMap(entry => [entry.money, ...(entry.additionalEstimates ?? [])]));
    const totalValueMoney = addCompatibleRegionalMoney(totalValueAmounts);
    const hasCompleteUsdProjection = entries.every((entry) => typeof entry.costUsd === 'number');
    return {
      ...(options?.includeBreakdown === true ? {
        costBreakdown: await readSessionCostDetails(getDbClient(), sid),
        recordedTaskTokens: sessionRow?.recordedTaskTokens,
      } : {}),
      totalValueMoney,
      ...(totalValueAmounts.length > 1 && { totalValueAmounts }),
      ...(hasCompleteUsdProjection
        ? {
            totalValueUsd: entries.reduce((sum, item) => sum + (item.costUsd ?? 0), 0),
          }
        : {}),
      entries,
    };
  });

  ipcMain.handle('local-db:messages:create', async (_e, sessionId: unknown, body: unknown) => {
    const sid = requireString(sessionId, 'sessionId');
    if (!body || typeof body !== 'object') {
      throwIpcError('INVALID_PARAMS', 'body 必须是对象');
    }
    const b = body as {
      clientId?: unknown;
      role?: unknown;
      content?: unknown;
      toolUseId?: unknown;
      agentMeta?: unknown;
      createdAt?: unknown;
    };
    const cid = requireString(b.clientId, 'clientId');
    if (typeof b.role !== 'string' || !VALID_ROLES.has(b.role as MessageRole)) {
      throwIpcError('INVALID_PARAMS', 'role 不合法');
    }
    if (
      b.agentMeta !== undefined &&
      b.agentMeta !== null &&
      (typeof b.agentMeta !== 'object' || Array.isArray(b.agentMeta))
    ) {
      throwIpcError('INVALID_PARAMS', 'agentMeta 必须是对象或 null');
    }
    let createdAt: number | undefined;
    if (b.createdAt !== undefined) {
      const parsed =
        typeof b.createdAt === 'number'
          ? b.createdAt
          : typeof b.createdAt === 'string'
            ? Date.parse(b.createdAt)
            : Number.NaN;
      if (!Number.isFinite(parsed)) {
        throwIpcError('INVALID_PARAMS', 'createdAt 必须是合法时间');
      }
      createdAt = parsed;
    }

    const ipcMeta = b.agentMeta ? { ...(b.agentMeta as Record<string, unknown>) } : null;
    if (ipcMeta) {
      delete ipcMeta.autoReviewUserText;
      delete ipcMeta.botOpening;
    }
    return createMessage(sid, {
      clientId: cid,
      role: b.role as MessageRole,
      content: b.content,
      toolUseId: typeof b.toolUseId === 'string' ? b.toolUseId : undefined,
      agentMeta: ipcMeta as AgentMeta | null,
      createdAt,
    });
  });

  ipcMain.handle(
    'local-db:messages:updateAgentMeta',
    async (_e, sessionId: unknown, clientId: unknown, agentMeta: unknown) => {
      const sid = requireString(sessionId, 'sessionId');
      const cid = requireString(clientId, 'clientId');
      await writeWindowMessageAgentMeta(getDbClient(), sid, cid, agentMeta);
    },
  );

  ipcMain.handle(
    'local-db:messages:updateContent',
    async (_e, sessionId: unknown, clientId: unknown, content: unknown) => {
      const sid = requireString(sessionId, 'sessionId');
      const cid = requireString(clientId, 'clientId');
      if (accountEditFor) return withAccountMessageEditAdmission(accountEditFor(_e))(sid, cid, content);
      await getDbClient().drizzle.update(messages).set({
        agentMeta: sql`CASE WHEN json_valid(${messages.agentMeta})
          THEN json_remove(${messages.agentMeta}, '$.autoReviewUserText') ELSE ${messages.agentMeta} END`,
      }).where(and(eq(messages.sessionId, sid), eq(messages.clientId, cid), eq(messages.role, 'user')));
      const msg = await updateMessageContent(sid, cid, content);
      if (!msg) throwIpcError('NOT_FOUND', 'Message 不存在');
      return msg;
    },
  );

  ipcMain.handle(
    'local-db:messages:dismiss-error',
    async (_e, sessionId: unknown, clientId: unknown) => {
      const sid = requireString(sessionId, 'sessionId');
      const cid = requireString(clientId, 'clientId');
      const { whenTurnErrorPersisted } = await import('../../messagePersistBroadcaster.desktop.js');
      await whenTurnErrorPersisted(sid, cid);
      const msg = await dismissErrorMessage(sid, cid);
      if (!msg) throwIpcError('NOT_FOUND', 'Error message 不存在');
      return msg;
    },
  );
}

export async function runMessagesListImportSideEffects(
  sessionId: string,
  deps: {
    isDeviceLink?: () => boolean;
    adoptLegacy?: (id: string) => Promise<void>;
  } = {},
  opts: { deviceLinkFirstPage?: boolean } = {},
): Promise<void> {
  const isDeviceLink = deps.isDeviceLink ?? isDeviceLinkInvoke;
  if (isDeviceLink() && !opts.deviceLinkFirstPage) return;
  if (!sessionId.startsWith('codex-') && !sessionId.startsWith('claude-')) return;
  const adopt = deps.adoptLegacy ?? adoptLegacySessionBeforeOpen;
  await adopt(sessionId).catch((err) => {
    log.warn('legacy imported session adoption failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
}

const sessionBroadcastListeners = new Map<string, Set<() => void>>();

export function subscribeSessionMessageBroadcast(
  sessionId: string,
  listener: () => void,
): () => void {
  let set = sessionBroadcastListeners.get(sessionId);
  if (!set) {
    set = new Set();
    sessionBroadcastListeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    const current = sessionBroadcastListeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) sessionBroadcastListeners.delete(sessionId);
  };
}

export function broadcastMessageRow(
  sessionId: string,
  msg: Message,
  ownerScope?: DataOwnerBroadcastScope | null,
  options?: { localWindowsOnly: boolean },
): void {
  const historyContent = projectMcpAppHistory(msg.content, msg.agentMeta?.mcpApp === true);
  const content = msg.role === 'agent_switch' ? projectHandoffPreview(historyContent) : historyContent;
  const message = content === msg.content ? msg : { ...msg, content };
  const localWindowsOnly = options?.localWindowsOnly ?? false;
  broadcastOwnedPayload('local-db:messages:created', { sessionId, message }, ownerScope, localWindowsOnly);
  if (!localWindowsOnly && (msg.role === 'user' || msg.role === 'assistant')) {
    if (hasTaskChangeListener('message')) publishTaskChange({ kind: 'message', sessionId, message }, ownerStampForBroadcast(ownerScope));
    scheduleBotRemoteResourceChangedForSession(sessionId, ownerScope?.ownerScopeKey, 'message');
  }
  if (
    msg.role === 'user' ||
    msg.role === 'assistant' ||
    msg.role === 'error' ||
    msg.role === 'tool_use'
  ) {
    const listeners = sessionBroadcastListeners.get(sessionId);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
        }
      }
    }
  }
}

export interface MessageDeletedPayload {
  sessionId: string;
  clientId: string;
  clientIds?: string[];
}

const AI_TURN_DELETION_ROLES = new Set([
  'assistant',
  'tool_use',
  'tool_result',
  'ask_user',
  'plan_review',
  'thinking',
  'error',
]);

export interface SubagentTurnDeletionWindow {
  startedAtInclusive: number;
  startedAtExclusive?: number;
}

export interface MessageDeletionTarget {
  id: string;
  role: 'user' | 'assistant';
  deletedClientIds: string[];
  subagentTurnWindow?: SubagentTurnDeletionWindow;
}

export async function getMessageDeletionTarget(
  sessionId: string,
  clientId: string,
): Promise<MessageDeletionTarget | null> {
  const db = getDbClient().drizzle;
  const [session] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!session) return null;
  const afterClear =
    session.clearedAt === null ? undefined : gt(messages.createdAt, session.clearedAt);
  const [row] = await db
    .select({
      id: messages.id,
      role: messages.role,
      createdAt: messages.createdAt,
      rowid: messageRowid,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.clientId, clientId),
        isNull(messages.rewindAt),
        afterClear,
      ),
    )
    .limit(1);
  if (!row || (row.role !== 'user' && row.role !== 'assistant')) return null;
  if (row.role === 'user') {
    return { id: row.id, role: row.role, deletedClientIds: [clientId] };
  }

  const beforeTarget = or(
    lt(messages.createdAt, row.createdAt),
    and(eq(messages.createdAt, row.createdAt), lt(messageRowid, row.rowid)),
  );
  const afterTarget = or(
    gt(messages.createdAt, row.createdAt),
    and(eq(messages.createdAt, row.createdAt), gt(messageRowid, row.rowid)),
  );
  const visibleUser = and(
    eq(messages.sessionId, sessionId),
    afterClear,
    or(
      and(eq(messages.role, 'user'), isNull(messages.rewindAt)),
      and(
        eq(messages.role, 'message_tombstone'),
        sql`CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.deleteEvidence') END = 1`,
        sql`CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.head') END = 1`,
      ),
    ),
  );
  type UserBoundaryRow = {
    id: string;
    role: string;
    createdAt: number;
    rowid: number;
    agentMeta: string | null;
    content: string;
  };
  const scanRealUserBoundary = async (
    direction: 'prior' | 'next',
  ): Promise<UserBoundaryRow | undefined> => {
    let cursor: SQL<unknown> | undefined = direction === 'prior' ? beforeTarget : afterTarget;
    while (cursor) {
      const candidates = await db
        .select({
          id: messages.id,
          role: messages.role,
          createdAt: messages.createdAt,
          rowid: messageRowid,
          agentMeta: messages.agentMeta,
          content: messages.content,
        })
        .from(messages)
        .where(and(visibleUser, cursor))
        .orderBy(
          direction === 'prior' ? desc(messages.createdAt) : asc(messages.createdAt),
          direction === 'prior' ? desc(messageRowid) : asc(messageRowid),
        )
        .limit(MESSAGE_DELETION_USER_BOUNDARY_PAGE_SIZE);
      const boundary = candidates.find(
        (candidate) => candidate.role === 'message_tombstone'
          ? isDeletedUserHeadTombstone(candidate.id, candidate.agentMeta)
          : !isHiddenContinuationUserMessage(candidate.agentMeta, candidate.content),
      );
      if (boundary) return boundary;
      const last = candidates.at(-1);
      if (!last || candidates.length < MESSAGE_DELETION_USER_BOUNDARY_PAGE_SIZE) return undefined;
      cursor =
        direction === 'prior'
          ? or(
              lt(messages.createdAt, last.createdAt),
              and(eq(messages.createdAt, last.createdAt), lt(messageRowid, last.rowid)),
            )
          : or(
              gt(messages.createdAt, last.createdAt),
              and(eq(messages.createdAt, last.createdAt), gt(messageRowid, last.rowid)),
            );
    }
    return undefined;
  };
  const [priorUser, nextUser] = await Promise.all([
    scanRealUserBoundary('prior'),
    scanRealUserBoundary('next'),
  ]);
  const afterPriorUser = priorUser
    ? or(
        gt(messages.createdAt, priorUser.createdAt),
        and(eq(messages.createdAt, priorUser.createdAt), gt(messageRowid, priorUser.rowid)),
      )
    : undefined;
  const beforeNextUser = nextUser
    ? or(
        lt(messages.createdAt, nextUser.createdAt),
        and(eq(messages.createdAt, nextUser.createdAt), lt(messageRowid, nextUser.rowid)),
      )
    : undefined;
  const roundRows = await db
    .select({
      clientId: messages.clientId,
      role: messages.role,
      agentMeta: messages.agentMeta,
      content: messages.content,
    })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        isNull(messages.rewindAt),
        afterClear,
        afterPriorUser,
        beforeNextUser,
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messageRowid));
  const deletedClientIds = roundRows.flatMap((candidate) => {
    if (AI_TURN_DELETION_ROLES.has(candidate.role)) return [candidate.clientId];
    if (
      candidate.role === 'user' &&
      isHiddenContinuationUserMessage(candidate.agentMeta, candidate.content)
    ) {
      return [candidate.clientId];
    }
    return [];
  });
  if (!deletedClientIds.includes(clientId)) return null;
  return {
    id: row.id,
    role: row.role,
    deletedClientIds,
    subagentTurnWindow: {
      startedAtInclusive: priorUser?.createdAt ?? session.clearedAt ?? 0,
      ...(nextUser ? { startedAtExclusive: nextUser.createdAt } : {}),
    },
  };
}

export async function commitMessageDeletion(
  sessionId: string,
  clientIds: string[],
  handoff: string,
  subagentTurnWindow?: SubagentTurnDeletionWindow,
  handoffCoverage?: HandoffCoverage,
): Promise<{
  sessionId: string;
  deletedClientIds: string[];
  subagentRunIds: string[];
  updatedAt: number;
  preview: string | null;
}> {
  const dbClient = getDbClient();
  const now = Date.now();
  const result = await (async () => {
    invalidateSessionGetFlight(sessionId);
    try {
      return await dbClient.tx('message.delete', {
        sessionId,
        clientIds,
        ...(subagentTurnWindow ? { subagentTurnWindow } : {}),
        contextMarker: {
          id: createId(),
          clientId: `context-rebuild:${createId()}`,
          content: JSON.stringify({ handoff, handoffCoverage, consumed: false, reason: 'message-deletion' }),
          createdAt: now,
        },
        updatedAt: now,
      });
    } finally {
      invalidateSessionGetFlight(sessionId);
    }
  })();

  const mediaRefIds = [
    ...new Set(result.messages.flatMap((message) => [message.messageId, message.clientId])),
  ];
  const mediaCleanup = await Promise.allSettled(
    mediaRefIds.map((refId) => removeMediaRefs({ refKind: 'message', refId })),
  );
  for (const [index, cleanup] of mediaCleanup.entries()) {
    if (cleanup.status === 'fulfilled') continue;
    log.warn('message media ref cleanup failed', {
      sessionId,
      deletedClientIds: clientIds,
      refId: mediaRefIds[index],
      error: cleanup.reason instanceof Error ? cleanup.reason.message : String(cleanup.reason),
    });
  }

  void recomputePrRefsForSession(sessionId).catch(() => undefined);

  let preview: string | null = null;
  try {
    const latest = await latestVisiblePreviewRow(sessionId, dbClient);
    preview = extractMessagePreview(latest?.content, latest?.role);
  } catch (error) {
    log.warn('message delete session projection refresh failed', {
      sessionId,
      deletedClientIds: clientIds,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    sessionId,
    deletedClientIds: result.messages.map((message) => message.clientId),
    subagentRunIds: result.subagentRunIds,
    updatedAt: now,
    preview,
  };
}

export function commitContextRebuild(
  sessionId: string,
  handoff: string,
  meta: Parameters<typeof commitContextRebuildWithPorts>[3],
): Promise<{ updatedAt: number }> {
  return commitContextRebuildWithPorts({
    now: () => Date.now(),
    createId: () => createId(),
    tx: (...args) => getDbClient().tx(...args),
  }, sessionId, handoff, meta);
}

const originRefreshes = new Map<string, symbol>();

export async function refreshLastUserMessageOriginInDb(
  sessionId: string,
  ownerScope = captureOwnerBroadcastScope(),
): Promise<void> {
  const refresh = Symbol();
  originRefreshes.set(sessionId, refresh);
  invalidateSessionGetFlight(sessionId);
  try {
    const dbClient = getDbClient();
    const [row] = await dbClient.drizzle
      .select({ lastUserMessageOrigin: lastUserMessageOriginSql })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row || originRefreshes.get(sessionId) !== refresh ||
        !isOwnerBroadcastScopeCurrent(ownerScope) || getDbClient() !== dbClient) return;
    broadcastOwnedPayload('local-db:sessions:patched', {
      sessionId, patch: { lastUserMessageOrigin: row.lastUserMessageOrigin ?? null },
    }, ownerScope, isProvisionalSession(sessionId));
  } catch {
    log.warn('Failed to refresh live user message origin', { sessionId });
  } finally {
    if (originRefreshes.get(sessionId) === refresh) originRefreshes.delete(sessionId);
  }
}

export function broadcastMessageDeleted(
  payload: MessageDeletedPayload,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  scheduleBotRemoteResourceChangedForSession(payload.sessionId, ownerScope?.ownerScopeKey);
  const ownerStamp = ownerStampForBroadcast(ownerScope);
  if (ownerStamp === null) return;
  scheduleNativeHistoryBackupCleanup(payload.sessionId);
  if (ownerScope !== undefined && ownerScope !== null) {
    broadcastTap.tapWindowBroadcast('local-db:messages:deleted', payload, ownerStamp);
  } else if (ownerStamp === undefined) {
    broadcastTap.tapWindowBroadcast('local-db:messages:deleted', payload);
  } else {
    broadcastTap.tapWindowBroadcast('local-db:messages:deleted', payload, ownerStamp);
  }
  const hasCapturedScope = ownerScope !== undefined && ownerScope !== null;
  discardLocalDeltaBroadcastForMessages(
    payload.sessionId,
    payload.clientIds ?? [payload.clientId],
  );
  for (const win of selectMakerBroadcastTargets(BrowserWindow.getAllWindows())) {
    try {
      if (hasCapturedScope) win.webContents.send('local-db:messages:deleted', payload, ownerStamp);
      else if (ownerStamp === undefined) win.webContents.send('local-db:messages:deleted', payload);
      else win.webContents.send('local-db:messages:deleted', payload, ownerStamp);
    } catch {
    }
  }
}

export const rewindPersistedUserMessageAfterClear = createMessageClearRecovery({
  captureOwnerBroadcastScope: () => captureOwnerBroadcastScope(),
  isOwnerBroadcastScopeCurrent: scope => isOwnerBroadcastScopeCurrent(scope),
  getDbClient: () => getDbClient(),
  removeMediaRefs: params => removeMediaRefs(params),
  collectCindyMediaHashes: content => collectCindyMediaHashes(content),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: params => removeSessionAttachmentRefIfUnreferencedByLiveMessage(params),
  broadcastMessageDeleted: (payload, scope) => {
    broadcastMessageDeleted(payload, scope);
    void refreshLastUserMessageOriginInDb(payload.sessionId, scope);
  },
  recomputePrRefsForSession: id => recomputePrRefsForSession(id),
  log,
});

export async function purgeRewoundSchedulerPrompts(
  limit = 100,
  cursor = 0,
): Promise<{ deleted: number; sessionIds: string[]; cursor: number | null }> {
  const ownerScope = captureOwnerBroadcastScope();
  if (!isOwnerBroadcastScopeCurrent(ownerScope)) return { deleted: 0, sessionIds: [], cursor: null };
  return getDbClient().tx('message.purgeRewoundSchedulerPrompts', { limit, cursor });
}
export async function dismissErrorMessage(
  sessionId: string,
  clientId: string,
): Promise<Message | null> {
  const ownerScope = captureOwnerBroadcastScope();
  const db = getDbClient().drizzle;
  const [row] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)))
    .limit(1);
  if (!row || row.role !== 'error') return null;
  const updated = await updateMessageContent(
    sessionId,
    clientId,
    mergeDismissedIntoErrorContent(row.content),
  );
  if (updated && isOwnerBroadcastScopeCurrent(ownerScope)) {
    broadcastMessageRow(sessionId, updated, ownerScope);
  }
  return updated;
}

export async function supersedeRetriedUserTurn(
  sessionId: string,
  args: { supersededUserClientId: string; retryUserClientId: string },
): Promise<string[]> {
  invalidateSessionGetFlight(sessionId);
  try {
    return await supersedeRetriedUserTurnWithPorts(sessionId, args, {
      captureOwnerBroadcastScope,
      isOwnerBroadcastScopeCurrent,
      broadcastMessageDeleted: (payload, scope) => {
        broadcastMessageDeleted(payload, scope);
        void refreshLastUserMessageOriginInDb(payload.sessionId, scope);
      },
    });
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
}

async function reconcileAssistantMediaRefs(row: MessageRow, dbClient: DbClient): Promise<void> {
  await Promise.all([...(pendingMediaWrites.get(dbClient)?.get(row.id) ?? [])]);
  for (const hash of collectCindyMediaHashes(row.content)) {
    try {
      await removeSessionAttachmentRefIfUnreferencedByLiveMessage(
        { sessionId: row.sessionId, hash }, dbClient.drizzle,
      );
    } catch (error) {
      log.warn('assistant correction media reference reconciliation failed', {
        sessionId: row.sessionId, clientId: row.clientId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function reconcileAssistantDerivedState(
  row: MessageRow,
  dbClient: DbClient,
  isCurrent: () => boolean,
  ownerScope: DataOwnerBroadcastScope | null,
  refreshPreview: boolean,
): Promise<void> {
  void reconcileAssistantMediaRefs(row, dbClient).catch((error) => {
    log.warn('assistant correction media reconciliation failed', {
      sessionId: row.sessionId, clientId: row.clientId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  await reconcileCorrectedMessagePrRefs(row, dbClient, isCurrent);
  if (!refreshPreview || !isCurrent()) return;
  try {
    const latest = await latestVisiblePreviewRow(row.sessionId);
    if (!isCurrent()) return;
    broadcastOwnedPayload('local-db:sessions:patched', {
      sessionId: row.sessionId,
      patch: { preview: extractMessagePreview(latest?.content, latest?.role) },
    }, ownerScope);
  } catch (error) {
    log.warn('assistant retraction preview refresh failed', {
      sessionId: row.sessionId, clientId: row.clientId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function discardPersistedAssistantMessage(
  sessionId: string,
  clientId: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  const ownerScope = captureOwnerBroadcastScope();
  const dbClient = getDbClient();
  if (!isCurrent() || !isOwnerBroadcastScopeCurrent(ownerScope)) return false;
  invalidateSessionGetFlight(sessionId);
  let row: Awaited<ReturnType<typeof rollbackAssistantMessageRow>>;
  try {
    row = await rollbackAssistantMessageRow(dbClient, sessionId, clientId,
      () => isCurrent() && isOwnerBroadcastScopeCurrent(ownerScope));
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
  if (!row) return false;
  await reconcileAssistantDerivedState(row, dbClient,
    () => isCurrent() && isOwnerBroadcastScopeCurrent(ownerScope), ownerScope, true);
  return true;
}

export async function updateMessageContent(
  sessionId: string,
  clientId: string,
  content: unknown,
  autoReviewAnswer?: { text: string; acceptedAt: number; replyClientId?: string },
  finalSnapshot?: {
    isCurrent: () => boolean;
    assertCommit?: () => void;
    role?: MessageRole;
    remoteReadCursor?: Parameters<typeof writeMessageContentRow>[6];
    toolResultIsError?: boolean | null;
  },
  unlessRewound?: boolean,
): Promise<Message | null> {
  const ownerScope = captureOwnerBroadcastScope();
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  const isCurrent = () => isOwnerBroadcastScopeCurrent(ownerScope) && finalSnapshot?.isCurrent() !== false;
  const [original] = finalSnapshot
    ? await db.select().from(messages).where(and(eq(messages.sessionId, sessionId),
      eq(messages.clientId, clientId), eq(messages.role, finalSnapshot.role ?? 'assistant'), isNull(messages.rewindAt))).limit(1)
    : [];
  if (finalSnapshot && (!original || !isCurrent())) return null;
  invalidateSessionGetFlight(sessionId);
  let updated: Awaited<ReturnType<typeof writeMessageContentRow>>;
  try {
    updated = await writeMessageContentRow(dbClient, sessionId, clientId, content, autoReviewAnswer,
      finalSnapshot?.assertCommit, finalSnapshot?.remoteReadCursor, finalSnapshot?.toolResultIsError, unlessRewound);
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
  return finishMessageContentEdit(dbClient, sessionId, clientId, updated, ownerScope, isCurrent, original, undefined, finalSnapshot?.isCurrent);
}

export async function reconcilePendingAsyncAskUserByRequestId(
  sessionId: string,
  requestId: string,
  acceptedAt = Date.now(),
): Promise<Message[]> {
  if (!sessionId || !requestId) return [];
  const dbClient = getDbClient();
  invalidateSessionGetFlight(sessionId);
  let rows: Awaited<ReturnType<typeof cancelPendingAsyncAskUserByRequestId>>;
  try {
    rows = await cancelPendingAsyncAskUserByRequestId(dbClient, sessionId, requestId, acceptedAt);
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
  return rows.map((row) => messageToCamel(row));
}

export function withAccountMessageEditAdmission<T>(edit: (sessionId: string, clientId: string, content: unknown) => Promise<T>) {
  return (sessionId: string, clientId: string, content: unknown) => {
    assertAccountMessageContentAvailable(safeStringify(content));
    return edit(sessionId, clientId, content);
  };
}

function messageEditEffects(owner: DataOwnerBroadcastScope | null | undefined) {
  return {
    restore: restoreTaskImageRows,
    invalidate: (id: string) => broadcastSubagentRunsInvalidated(id, owner),
    preview(sessionId: string, preview: ReturnType<typeof extractMessagePreview>) {
      if (isOwnerBroadcastScopeCurrent(owner)) broadcastOwnedPayload('local-db:sessions:patched', { sessionId, patch: { preview } }, owner);
    },
  };
}

export function createAccountMessageEditExecutor(dbClient: DbClient) {
  return async (raw: unknown, deliver: () => void, write: () => void) => {
    const row = raw as MessageRow;
    const guard = () => {
      write();
      if (getDbClient() !== dbClient) throwIpcError('PRECONDITION_FAILED', 'Message database changed');
    };
    guard();
    const current = () => { deliver(); return true; };
    const result = await finishMessageContentEdit(dbClient, row.sessionId, row.clientId, row, captureOwnerBroadcastScope(),
      current, undefined, guard, current);
    deliver();
    return result;
  };
}

async function finishMessageContentEdit(dbClient: DbClient, sessionId: string, clientId: string,
  updated: MessageRow | null | undefined, ownerScope: ReturnType<typeof captureOwnerBroadcastScope>,
  isCurrent: () => boolean, original?: MessageRow, guard?: () => void, previewCurrent?: () => boolean) {
  return finishMessageEdit(dbClient, sessionId, updated, messageEditEffects(ownerScope), isCurrent, guard, previewCurrent,
    guard ? undefined : {
      reconcileAssistant: original?.role === 'assistant'
        ? () => reconcileAssistantDerivedState(original, dbClient, isCurrent, ownerScope, false) : undefined,
      commit(row) {
        trackMessageMediaWrite(dbClient, row.id, commitMessageMediaRefs({
          sessionId,
          role: row.role,
          content: row.content,
        }).then(() => undefined).catch((err) => {
          log.warn('message media ref commit failed (update)', {
            sessionId,
            clientId,
            error: err instanceof Error ? err.message : String(err),
          });
        }));
      },
    });
}

export async function commitDesktopGoalEdit(edit: GoalEdit, assertCurrent: () => void, noteCommitted: () => void) {
  const dbClient = getDbClient();
  const ownerScope = captureOwnerBroadcastScope();
  const { result, history } = await writeGoalEdit(dbClient, edit, () => {
    assertCurrent();
    if (getDbClient() !== dbClient) throw new Error('Goal database changed');
    assertTaskAcceptsInput(edit.expected.sessionId);
  });
  noteCommitted();
  if (history) {
    await finishCreatedMessage(dbClient, history.sessionId, { role: 'user', clientId: edit.clientId },
      history, ownerScope);
  }
  return result;
}

export async function createMessage(
  sessionId: string,
  body: {
    clientId: string;
    role: MessageRole;
    content: unknown;
    toolUseId?: string;
    agentMeta?: AgentMeta | null;
    agentKind?: 'cc' | 'codex' | 'pi' | 'acp' | null;
    createdAt?: number;
  },
  opts?: {
    shouldBroadcast?: () => boolean;
    beforePublish?: () => Promise<void>;
    onPublished?: () => void;
    publicationGuard?: MessageWriteOptions['publicationGuard'];
    assertCommit?: MessageWriteOptions['assertCommit'];
    deferMediaRefs?: boolean;
    expectedClearBoundaryMs?: number | null;
    requireNoUserMessage?: boolean;
    broadcastOwnerScope?: DataOwnerBroadcastScope | null;
  },
): Promise<Message> {
  const ownerScope = opts?.broadcastOwnerScope ?? captureOwnerBroadcastScope();
  const dbClient = getDbClient();
  invalidateSessionGetFlight(sessionId);
  let writeResult: Awaited<ReturnType<typeof writeMessageRow>>;
  try {
    writeResult = await writeMessageRow(dbClient, sessionId, body, {
      ...opts,
      onLateCommit: async (row) => {
        if (!isCurrentDbClient(dbClient) || !isOwnerBroadcastScopeCurrent(ownerScope)) return;
        invalidateSessionGetFlight(sessionId);
        await finishCreatedMessage(dbClient, sessionId, body, row, ownerScope, opts);
      },
    });
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
  const { row, created } = writeResult;
  if (!created) return messageToCamel(row);
  return finishCreatedMessage(dbClient, sessionId, body, row, ownerScope, opts);
}

function isCurrentDbClient(dbClient: DbClient): boolean {
  try {
    return getDbClient() === dbClient;
  } catch {
    return false;
  }
}

async function finishCreatedMessage(
  dbClient: ReturnType<typeof getDbClient>, sessionId: string,
  body: { role: MessageRole; clientId: string }, row: Awaited<ReturnType<typeof writeMessageRow>>['row'],
  ownerScope: ReturnType<typeof captureOwnerBroadcastScope>, opts?: Parameters<typeof createMessage>[2],
): Promise<Message> {
  const [restoredRow] = await restoreTaskImageRows(dbClient, [row]);
  const msg = messageToCamel(restoredRow);
  if (!isCurrentDbClient(dbClient)) return msg;
  const commitMediaRefs = async (): Promise<void> => {
    try {
      await commitMessageMediaRefs({
        sessionId,
        role: body.role,
        content: row.content,
      }, dbClient.drizzle);
    } catch (err) {
      log.warn('message media ref commit failed', {
        sessionId,
        clientId: body.clientId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const shouldAwaitMediaRefs =
    body.role === 'user' &&
    opts !== undefined &&
    Object.prototype.hasOwnProperty.call(opts, 'expectedClearBoundaryMs');
  if (!opts?.deferMediaRefs) {
    const mediaWrite = trackMessageMediaWrite(dbClient, row.id, commitMediaRefs());
    if (shouldAwaitMediaRefs) await mediaWrite;
  }
  if (opts?.shouldBroadcast?.() !== false && isOwnerBroadcastScopeCurrent(ownerScope)) {
    if (body.role === 'user') void refreshLastUserMessageOriginInDb(sessionId, ownerScope);
    broadcastMessageRow(sessionId, msg, ownerScope);
    await publishMessagePreview(undefined, sessionId, restoredRow, messageEditEffects(ownerScope).preview, opts?.shouldBroadcast);
  }
  if (!isCurrentDbClient(dbClient)) return msg;
  void onChatMessageCreatedForEmbedding(msg).catch(() => {
  });
  trackMessagePrRefs(dbClient, msg);
  return msg;
}

export async function updateAgentMeta(
  sessionId: string,
  clientId: string,
  agentMetaJson: string | null,
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(messages)
    .set({ agentMeta: agentMetaJson })
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId)));
}

export function extractEstimatedSessionValueEntries(
  rows: Array<{ clientId: string; agentMeta: string | null; role?: string }>,
): EstimatedSessionValueEntry[] {
  const entries: EstimatedSessionValueEntry[] = [];
  for (const row of rows) {
    if (!row.clientId || !row.agentMeta) continue;
    let meta: AgentMeta | null = null;
    try {
      const parsed = JSON.parse(row.agentMeta);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        meta = parsed as AgentMeta;
      }
    } catch {
      continue;
    }
    if (!meta) continue;
    if (row.role === 'user') {
      const [media, ...moreMedia] = mediaValueEstimates(meta);
      if (media) entries.push({ clientId: row.clientId, money: media, ...(moreMedia.length ? { additionalEstimates: moreMedia } : {}) });
      continue;
    }
    if (row.role !== undefined && row.role !== 'assistant') continue;
    const [money, ...additionalEstimates] = turnEstimateAmounts(meta);
    if (!money) continue;
    entries.push({
      clientId: row.clientId,
      money,
      ...(additionalEstimates.length ? { additionalEstimates } : {}),
      ...(money.currency === 'USD' && !additionalEstimates.length ? { costUsd: money.amount } : {}),
    });
  }
  return entries;
}

export async function readPiUserEntry(sessionId: string, clientId: string): Promise<string | undefined> {
  return readVisiblePiUserEntry(getDbClient(), sessionId, clientId);
}

export async function patchMessageAgentMetaWithResult(sessionId: string, clientId: string, patch: Record<string, unknown>, guard?: () => void): Promise<MessageAgentMetaPatchResult | null> {
  guard?.();
  return patchMessageAgentMetaWithResultRow(getDbClient(), sessionId, clientId, patch, guard);
}


export async function findVisibleToolUseMessageByAliases(sessionId: string, aliases: readonly string[]): Promise<VisibleToolUseMessageLink | null> {
  return findVisibleToolUseMessageByAliasesRow(getDbClient(), sessionId, aliases);
}

export async function patchMessageAgentMeta(
  sessionId: string,
  clientId: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  return (await patchMessageAgentMetaWithResult(sessionId, clientId, patch)) !== null;
}

export async function broadcastMessageAgentMetaUpdate(
  sessionId: string,
  clientId: string,
  ownerScope?: DataOwnerBroadcastScope | null,
): Promise<boolean> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.clientId, clientId),
        isNull(messages.rewindAt),
      ),
    )
    .limit(1);
  if (!row) return false;
  if (!isOwnerBroadcastScopeCurrent(ownerScope)) return false;
  broadcastMessageRow(sessionId, messageToCamel(row), ownerScope);
  return true;
}

function readMessageText(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (typeof parsed === 'string') return parsed;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).text === 'string'
    ) {
      return (parsed as Record<string, unknown>).text as string;
    }
  } catch {
  }
  return content;
}

function isHiddenContinuationUserMessage(agentMeta: string | null, content: string): boolean {
  return isAutoResumeUserMessage(agentMeta) || isSyntheticTriggerText(readMessageText(content));
}

function isDeletedUserHeadTombstone(id: string, agentMeta: string | null): boolean {
  if (!agentMeta) return false;
  let meta: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(agentMeta);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    meta = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  return meta.deleteEvidence === 1
    && meta.messageId === id
    && meta.head === true
    && meta.round === id
    && (meta.tool === null || (typeof meta.tool === 'string' && /^[a-f0-9]{64}$/.test(meta.tool)));
}


export type { ParkedEngineSession } from '../agentSwitchRows.js';
export { findParkedEngineSession } from '../agentSwitchRows.js';

export async function updateAgentSwitchBoundaryContent(
  sessionId: string,
  clientId: string,
  content: unknown,
  ownerScope: DataOwnerBroadcastScope | null = captureOwnerBroadcastScope(),
): Promise<boolean> {
  const updated = await updateMessageContent(sessionId, clientId, content);
  if (!updated) return false;
  if (isOwnerBroadcastScopeCurrent(ownerScope)) {
    broadcastMessageRow(sessionId, updated, ownerScope);
  }
  return true;
}

export function markLatestAgentHandoffConsumed(sessionId: string): Promise<void> {
  return markLatestAgentHandoffConsumedWithPorts({
    captureOwnerBroadcastScope,
    updateAgentSwitchBoundaryContent,
  }, sessionId);
}

export async function rebroadcastAgentSwitchBoundary(
  sessionId: string,
  boundaryClientId: string,
  ownerScope: DataOwnerBroadcastScope | null = captureOwnerBroadcastScope(),
): Promise<void> {
  return rebroadcastAgentSwitchBoundaryWith({ isOwnerBroadcastScopeCurrent, broadcastMessageRow }, sessionId, boundaryClientId, ownerScope);
}
