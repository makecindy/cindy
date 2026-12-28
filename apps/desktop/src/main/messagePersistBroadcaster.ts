import { ACP_ACTION_REQUIRED_REASON, readAcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import {
  persistAnnotationMarks,
  readPersistedAnnotationMarks,
} from '@cindy/maker-shared/image-annotation-marks';
import { createHash } from 'node:crypto';
import type { materializeToolProcessMedia } from './cindy-media/toolProcessMedia.js';
import {
  commandImageSource,
  readCommandImageScope,
  type CommandImageScope,
  type CommandImageSource,
} from './cindy-media/commandImagePaths.js';
import { taskMediaFromBytes } from './cindy-media/taskMediaProvenance.js';
import {
  withToolProcessMedia,
  type ProcessMediaRef,
  type NativeToolMedia,
} from '@cindy/maker-shared/tool-process-media';
import { readTaskResultsForReply } from './botTaskReplyResults.js';
import { readAcpUsageLimitAttribution } from '../shared/usageLimitRecovery.js';

import {
  isAskUserDecisionCancelled,
  normalizeAskQuestionResponder,
  normalizeAskSkippedKeys,
  parseOutputLimitDetails,
  type OutputLimitDetails,
} from '@cindy/maker-shared';

import { createId } from '@paralleldrive/cuid2';
import type {
  assistantSamplingSettlements,
  PendingSamplingSettlement,
} from './assistantSamplingSettlement.js';

import { isSubagentParentToolUseId, readAcpPlanTerminal } from '@cindy/maker-shared/message-render';
import { resolveHistoryToolName } from '@cindy/maker-shared/message-window';
import { desc, eq } from 'drizzle-orm';

import type {
  broadcastMessageRow,
  broadcastMessageDeleted,
  discardPersistedAssistantMessage,
  broadcastMessageAgentMetaUpdate,
  createMessage as createDbMessage,
  findVisibleToolUseMessageByAliases,
  patchMessageAgentMetaWithResult,
  updateMessageContent as updateDbMessageContent,
} from './localDb/ipc/messages.js';
import { getDbClient } from './localDb/client/current.js';
import {
  markCodexPlanInterrupted,
  parseCodexPlanTerminal,
  parseCodexPlanUpdate,
  writeCodexPlanTerminal,
  writeCodexPlanUpdate,
} from './localDb/codexPlanState.js';
import { isTopLevelTitleAssistant } from './localDb/latestMessageText.logic.js';
import { messages as messagesTable } from './localDb/schema.js';
import { getSubagentRunDetail } from './localDb/subagentRuns.js';
import { createLogger } from './logger.js';
import type * as broadcastTap from './device-link/broadcast-tap.js';
import type { commitMessageMediaRefs } from './cindy-media/chatAttachments.js';
import { takeMediaToolResult } from './mcp-integrations/mediaToolResultFallback.js';
import {
  clearHostMcpPresentationReceipts,
  recoverHostMcpPresentationResult,
} from './mcp-integrations/hostMcpPresentationStore.js';
import { capToolResultTextForPersist } from '../shared/toolResultPersistCap.js';
import { readModelGroupRecoveryStop } from '../shared/modelGroupRecoveryStop.js';
import { recoveryStopForError } from './maker-ipc/terminalTurnErrorSignals.js';
import { snapshotTurnStallDiagnostics, type TurnStallDiagnostics } from './turnStallDiagnostics.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { redactToolInputForUntrustedBoundary } from './toolInputRedaction.js';
import {
  isAgentTaskToolName,
  normalizeAgentTaskTerminalStatus,
  normalizeAgentTaskUpdate,
  type AgentTaskTerminalStatus,
} from '@cindy/maker-shared/agent-task';
import { normalizeSubagentObservation } from '@cindy/maker-shared/subagent-observation';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { getSessionProvider } from './maker-host/session-provider-store.js';
import type { AgentMeta, Message } from '../renderer/lib/ccAgent.types';
import { parseToolLoopErrorDetails, type ToolLoopErrorDetails, type UserMessageEventData } from '@cindy/maker-core';

function stripNulChars(text: string): string {
  return text.includes('\u0000') ? text.replace(/\u0000/g, '') : text;
}

function parseBashTerminalExitCode(summary: string | undefined): string | undefined {
  const text = summary?.trimEnd();
  if (!text) return undefined;
  const plain = text.match(/\bexit(?:ed with)?\s+code[:\s]\s*(-?\d{1,4})\)?\.?$/i);
  if (plain) return plain[1];

  const end = text.endsWith('.') ? text.length - 2 : text.length - 1;
  if (text[end] !== ')') return undefined;
  let depth = 1;
  for (let i = end - 1; i >= 0; i--) {
    if (text[i] === ')') {
      depth++;
      if (depth > 2) return undefined;
    } else if (text[i] === '(') {
      depth--;
      if (depth === 0) return text.slice(i + 1).match(/^\s*exit(?:ed with)?\s+code[:\s]\s*(-?\d{1,4}):/i)?.[1];
    }
  }
  return undefined;
}

export interface MessagePersistencePorts {
  onPersistenceError?: (error: unknown) => void;
  assistantSamplingSettlements: typeof assistantSamplingSettlements;
  broadcastTap: Pick<
    typeof broadcastTap,
    'captureDataOwnerBroadcastScope' | 'isDataOwnerBroadcastScopeCurrent'
  >;
  commitMessageMediaRefs: typeof commitMessageMediaRefs;
  broadcastMessageRow: typeof broadcastMessageRow;
  broadcastMessageDeleted: typeof broadcastMessageDeleted;
  discardPersistedAssistantMessage: typeof discardPersistedAssistantMessage;
  broadcastMessageAgentMetaUpdate: typeof broadcastMessageAgentMetaUpdate;
  createDbMessage: typeof createDbMessage;
  findVisibleToolUseMessageByAliases: typeof findVisibleToolUseMessageByAliases;
  patchMessageAgentMetaWithResult: typeof patchMessageAgentMetaWithResult;
  updateDbMessageContent: typeof updateDbMessageContent;
  reconcilePendingAsyncQuestionInDb?: (
    sessionId: string,
    requestId: string,
    acceptedAt: number,
  ) => Promise<Message[]>;
  materializeToolProcessMedia: typeof materializeToolProcessMedia;
  onTurnErrorQueued?: (sessionId: string, persistId: string, errorInstanceId: string) => void;
  onErrorPersisted: (
    sessionId: string,
    persistId: string,
    ownerScope: ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null,
    errorInstanceId?: string,
  ) => void;
}

type TurnErrorData = Partial<Record<
  | 'message' | 'reason' | 'sdkError' | 'toolLoop' | 'outputLimit' | 'reconnectHandoff' | 'errorInstanceId' | 'providerId' | 'usageResetAt' | 'actionRequired'
  | keyof TurnStallDiagnostics,
  unknown
>>;

export interface DeferredTurnErrorRow {
  content: Record<string, unknown>;
  agentMeta: AgentMeta | null;
  agentKind: 'cc' | 'codex' | 'pi' | 'acp' | undefined;
  turnStartedAt: number;
  occurredAt: number;
}

export function createMessagePersistence(deps: MessagePersistencePorts) {
  const {
    broadcastMessageRow,
    broadcastMessageDeleted,
    discardPersistedAssistantMessage,
    broadcastMessageAgentMetaUpdate,
    createDbMessage,
    findVisibleToolUseMessageByAliases,
    patchMessageAgentMetaWithResult,
    updateDbMessageContent,
    materializeToolProcessMedia,
    assistantSamplingSettlements,
    broadcastTap,
    commitMessageMediaRefs,
  } = deps;
  const log = createLogger('messagePersistBroadcaster');

  interface AssistantBlock {
    persistId: string;
    text: string;
    agentMessageId?: string;
    agentMeta: AgentMeta | null;
    pluginProgressInputId?: string;
    createdAt: number;
  }

  interface PendingPluginProgressCandidate {
    persistId: string;
    inputId: string;
    persisted: boolean;
  }

  interface AssistantStream {
    block?: AssistantBlock;
    itemPersistIds?: Map<string, string>;
    sealed?: SealedAssistantLateFinalCandidate;
    boundary?: { persistId: string; text: string; agentMessageId?: string };
    last?: { role: string; text: string; persistId: string; agentMessageId?: string };
  }

  const MAIN_ASSISTANT = '';
  const assistantStreams = new Map<string, Map<string, AssistantStream>>();

  function mainAssistantStream(sessionId: string): AssistantStream | undefined {
    return assistantStreams.get(sessionId)?.get(MAIN_ASSISTANT);
  }

  function assistantParent(meta: AgentMeta | null): string {
    const parent = meta?.parentUuid;
    return typeof parent === 'string' && isSubagentParentToolUseId(parent) ? parent : MAIN_ASSISTANT;
  }

  function assistantStream(sessionId: string, meta: AgentMeta | null = null): AssistantStream {
    const streams = getOrCreateSessionMap(assistantStreams, sessionId);
    const parent = assistantParent(meta);
    let stream = streams.get(parent);
    if (!stream) {
      stream = {};
      streams.set(parent, stream);
    }
    return stream;
  }

  function resetAssistantStreams(sessionId: string, keepSealed: boolean): void {
    const streams = assistantStreams.get(sessionId);
    if (!streams) return;
    for (const [parent, { block, sealed }] of streams) {
      if (block || (keepSealed && sealed)) streams.set(parent, { block, sealed: keepSealed ? sealed : undefined });
      else streams.delete(parent);
    }
    if (!streams.size) assistantStreams.delete(sessionId);
  }

  const pendingPluginProgressBySession = new Map<string, PendingPluginProgressCandidate>();

  function clearPluginProgressState(sessionId: string): void {
    pendingPluginProgressBySession.delete(sessionId);
  }

  function notePluginProgressCandidate(
    sessionId: string,
    persistId: string,
    inputId: string | undefined,
    persisted: boolean,
    text: string,
  ): void {
    const block = mainAssistantStream(sessionId)?.block;
    if (!inputId) {
      if (block?.persistId === persistId) block.pluginProgressInputId = undefined;
      if (pendingPluginProgressBySession.get(sessionId)?.persistId === persistId) {
        pendingPluginProgressBySession.delete(sessionId);
      }
      return;
    }
    if (text.trim() && (block?.persistId !== persistId || !block.pluginProgressInputId)) {
      pendingPluginProgressBySession.set(sessionId, { persistId, inputId, persisted });
    }
  }

  function promotePluginProgress(
    sessionId: string,
    inputId: string,
  ): void {
    const candidate = pendingPluginProgressBySession.get(sessionId);
    if (!candidate || candidate.inputId !== inputId) return;
    pendingPluginProgressBySession.delete(sessionId);
    const block = mainAssistantStream(sessionId)?.block;
    if (block?.persistId === candidate.persistId) {
      if (
        block.agentMeta?.parentUuid ||
        block.agentMeta?.botPrivateReply ||
        block.agentMeta?.botTaskCoordination ||
        block.agentMeta?.pluginProgressInputId
      ) {
        return;
      }
      block.pluginProgressInputId = inputId;
      return;
    }
    if (!candidate.persisted) return;
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    const isCurrentBoundary = () => clearBoundaryBySession.get(sessionId) === clearBoundary;
    const persistId = candidate.persistId;
    enqueueWrite(sessionId, `plugin_progress_meta:${sessionId}:${persistId}`, async (ownerScope) => {
      if (!isCurrentBoundary() || !isOwnerScopeCurrent(ownerScope)) return;
      const patched = await patchMessageAgentMetaWithResult(
        sessionId,
        persistId,
        { pluginProgressInputId: inputId },
      );
      if (patched && isCurrentBoundary() && isOwnerScopeCurrent(ownerScope)) {
        await broadcastMessageAgentMetaUpdate(sessionId, persistId, ownerScope);
      }
    });
  }
  const pendingSamplingItems = new Map<string, Set<string>>();
  const samplingRuntimeIds = new Map<string, string>();
  function getAssistantSamplingRuntimeId(sessionId: string): string | null {
    return samplingRuntimeIds.get(sessionId) ?? null;
  }
  function getPendingAssistantSamplingItemIds(sessionId: string): string[] {
    return [...(pendingSamplingItems.get(sessionId) ?? [])];
  }
  function queueSamplingMetaPatch(
    sessionId: string,
    persistId: string,
    patch: Record<string, unknown>,
  ): void {
    queueSamplingSettlement(assistantSamplingSettlements.put({ sessionId, persistId, patch }));
  }

  function queueSamplingSettlement(entry: PendingSamplingSettlement, guard?: () => void): void {
    enqueueWrite(
      entry.sessionId,
      `assistant_sampling_meta:${entry.sessionId}:${entry.persistId}`,
      async (ownerScope) => {
        guard?.();
        const patched = guard
          ? await patchMessageAgentMetaWithResult(entry.sessionId, entry.persistId, entry.patch, guard)
          : await patchMessageAgentMetaWithResult(entry.sessionId, entry.persistId, entry.patch);
        guard?.();
        assistantSamplingSettlements.acknowledge(entry);
        if (patched)
          await broadcastMessageAgentMetaUpdate(entry.sessionId, entry.persistId, ownerScope);
      },
      !guard,
    );
  }

  async function flushAssistantSamplingMetadata(sessionId: string, guard?: () => void): Promise<boolean> {
    guard?.();
    await drainSessionWrites(sessionId);
    guard?.();
    const unsettled = assistantSamplingSettlements.list(sessionId);
    if (!unsettled.length) return true;
    for (const entry of unsettled) queueSamplingSettlement(entry, guard);
    await drainSessionWrites(sessionId);
    guard?.();
    return assistantSamplingSettlements.list(sessionId).length === 0;
  }

  function onAssistantSamplingAccepted(sessionId: string, itemIds?: readonly string[]): void {
    const pending = pendingSamplingItems.get(sessionId);
    if (!pending) return;
    const links = mainAssistantStream(sessionId)?.itemPersistIds;
    for (const itemId of itemIds ?? [...pending]) {
      if (!pending.delete(itemId)) continue;
      const persistId = links?.get(itemId);
      if (!persistId) continue;
      const block = mainAssistantStream(sessionId)?.block;
      if (block?.persistId === persistId) {
        block.agentMeta = {
          ...(block.agentMeta ?? mainAssistantFallback(sessionId)),
          samplingAttemptPending: false,
        };
      } else {
        queueSamplingMetaPatch(sessionId, persistId, { samplingAttemptPending: false });
      }
    }
    if (!pending.size) pendingSamplingItems.delete(sessionId);
  }

  function onAssistantAttemptFailure(sessionId: string, data: unknown): void {
    if (!data || typeof data !== 'object') return;
    const failure = (data as { assistantAttemptFailure?: unknown }).assistantAttemptFailure;
    if (!failure || typeof failure !== 'object') return;
    const { threadId, turnId, attempt, agentMessageIds } = failure as Record<string, unknown>;
    if (
      typeof threadId !== 'string' ||
      typeof turnId !== 'string' ||
      !Number.isSafeInteger(attempt) ||
      typeof attempt !== 'number' ||
      attempt < 1 ||
      !Array.isArray(agentMessageIds)
    )
      return;
    const links = mainAssistantStream(sessionId)?.itemPersistIds;
    if (!links) return;
    for (const itemId of agentMessageIds) {
      if (typeof itemId !== 'string') continue;
      const persistId = links.get(itemId);
      if (!persistId) continue;
      const message = (data as { message?: unknown }).message;
      const marker = {
        threadId,
        turnId,
        attempt,
        itemId,
        ...(typeof message === 'string' ? { error: redactSensitiveText(message) } : {}),
      };
      links.delete(itemId);
      pendingSamplingItems.get(sessionId)?.delete(itemId);
      const block = mainAssistantStream(sessionId)?.block;
      if (block?.persistId === persistId) {
        block.agentMeta = {
          ...(block.agentMeta ?? mainAssistantFallback(sessionId)),
          failedSamplingAttempt: marker,
          samplingAttemptPending: false,
          turnCompleted: false,
        };
        flushAssistantBlock(sessionId, null, 'stream');
      } else {
        queueSamplingMetaPatch(sessionId, persistId, {
          failedSamplingAttempt: marker,
          samplingAttemptPending: false,
          turnCompleted: false,
        });
      }
      if (lastTopLevelAssistantPersistIdBySession.get(sessionId) === persistId) {
        lastTopLevelAssistantPersistIdBySession.delete(sessionId);
      }
    }
  }

  function stampBlockAfterTurnStart(
    sessionId: string,
    block: AssistantBlock,
    turnScope: 'turn' | 'background' | undefined,
  ): void {
    if (turnScope === 'background') return;
    const turnStartedAt = _turnStartedAtBySession.get(sessionId);
    if (turnStartedAt === undefined || turnStartedAt <= block.createdAt) return;
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    if (clearBoundary !== undefined && block.createdAt <= clearBoundary) return;
    block.createdAt = turnStartedAt;
  }
  const historyThinkingBlocks = new Map<string, Map<string, Message>>();
  const historyThinkingFinalBlocks = new Map<string, Map<string, Message>>();
  const historyThinkingOwners = new Map<string, OwnerScope>();
  function clearSessionThinkingSnapshots(sessionId: string): void {
    historyThinkingBlocks.delete(sessionId);
    historyThinkingFinalBlocks.delete(sessionId);
    historyThinkingOwners.delete(sessionId);
  }
  function getSessionThinkingSnapshots(sessionId: string): Message[] {
    if (!isOwnerScopeCurrent(historyThinkingOwners.get(sessionId) ?? null)) {
      clearSessionThinkingSnapshots(sessionId);
      return [];
    }
    return [...(historyThinkingBlocks.get(sessionId)?.values() ?? [])];
  }

  function getSessionTextSnapshot(sessionId: string, agentMeta?: AgentMeta | null) {
    const streams = assistantStreams.get(sessionId);
    if (!streams) return null;
    let block = streams.get(assistantParent(agentMeta ?? null))?.block;
    if (!block && agentMeta === undefined) {
      for (const stream of streams.values()) {
        if (stream.block) {
          block = stream.block;
          break;
        }
      }
    }
    if (!block?.text) return null;
    return {
      sessionId,
      persistId: block.persistId,
      event: {
        type: 'text',
        data: {
          text: block.text,
          isFinal: false,
          isFullText: true,
          createdAt: new Date(block.createdAt).toISOString(),
        },
        agentMeta: block.agentMeta,
      },
    };
  }
  interface SealedAssistantLateFinalCandidate {
    persistId: string;
    text: string;
    agentMessageId?: string;
    requestId?: string;
    uuid?: string;
  }

  function matchesSealedAssistantIdentity(
    candidate: SealedAssistantLateFinalCandidate,
    agentMeta: AgentMeta | null,
    agentMessageId: string | undefined,
  ): boolean {
    if (
      candidate.agentMessageId !== undefined &&
      agentMessageId !== undefined &&
      candidate.agentMessageId !== agentMessageId
    ) {
      return false;
    }
    if (!agentMeta) return false;
    if (candidate.requestId !== undefined && agentMeta.requestId !== undefined) {
      return candidate.requestId === agentMeta.requestId;
    }
    return (
      candidate.uuid !== undefined &&
      agentMeta.uuid !== undefined &&
      candidate.uuid === agentMeta.uuid
    );
  }

  const MAX_CLEAR_BOUNDARY_SESSIONS = 1024;
  const clearBoundaryBySession = new Map<string, number>();

  function noteSessionClearBoundary(
    sessionId: string,
    clearedAt: string | number | null | undefined,
  ): boolean {
    if (clearedAt === null || clearedAt === undefined) {
      clearBoundaryBySession.delete(sessionId);
      return false;
    }
    const parsed = typeof clearedAt === 'number' ? clearedAt : new Date(clearedAt).getTime();
    if (!Number.isFinite(parsed)) return false;
    const current = clearBoundaryBySession.get(sessionId);
    if (current !== undefined && parsed <= current) return false;
    resetAssistantStreams(sessionId, false);
    pendingSamplingItems.delete(sessionId);
    clearSessionThinkingSnapshots(sessionId);
    clearBoundaryBySession.delete(sessionId);
    clearBoundaryBySession.set(sessionId, parsed);
    while (clearBoundaryBySession.size > MAX_CLEAR_BOUNDARY_SESSIONS) {
      const oldest = clearBoundaryBySession.keys().next().value;
      if (oldest === undefined) break;
      clearBoundaryBySession.delete(oldest);
    }
    clearPluginProgressState(sessionId);
    clearAgentTaskPersistState(sessionId);
    return true;
  }

  function backgroundTurnPredatesSessionClear(sessionId: string, turnStartedAt: unknown): boolean {
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    if (clearBoundary === undefined) return false;
    return (
      typeof turnStartedAt !== 'number' ||
      !Number.isFinite(turnStartedAt) ||
      turnStartedAt <= clearBoundary
    );
  }

  type CreateDbMessageBody = Parameters<typeof createDbMessage>[1];
  type OwnerScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null;

  const dbAgentKindBySession = new Map<string, 'cc' | 'codex' | 'pi' | 'acp'>();

  function noteSessionAgentKind(sessionId: string, dbAgentKind: 'cc' | 'codex' | 'pi' | 'acp'): void {
    if (dbAgentKindBySession.get(sessionId) === 'codex' || dbAgentKind === 'codex') {
      flushAssistantBlock(sessionId);
      assistantStreams.delete(sessionId);
      pendingSamplingItems.delete(sessionId);
      lastAssistantPersistIdBySession.delete(sessionId);
      lastTopLevelAssistantPersistIdBySession.delete(sessionId);
    }
    clearPluginProgressState(sessionId);
    pendingPiToolUseRowsBySession.delete(sessionId);
    samplingRuntimeIds.set(sessionId, createId());
    dbAgentKindBySession.set(sessionId, dbAgentKind);
  }

  function getSessionDbAgentKind(sessionId: string): 'cc' | 'codex' | 'pi' | 'acp' | null {
    return dbAgentKindBySession.get(sessionId) ?? null;
  }

  function withAgentKindStamp(sessionId: string, body: CreateDbMessageBody): CreateDbMessageBody {
    if (body.agentKind !== undefined) return body;
    const kind = dbAgentKindBySession.get(sessionId);
    return kind ? { ...body, agentKind: kind } : body;
  }

  function createVisibleDbMessage(
    sessionId: string,
    body: CreateDbMessageBody,
    ownerScope: OwnerScope,
  ): ReturnType<typeof createDbMessage> {
    const createdAt =
      typeof body.createdAt === 'number' && Number.isFinite(body.createdAt)
        ? body.createdAt
        : undefined;
    return createDbMessage(sessionId, body, {
      ...(createdAt === undefined
        ? {}
        : {
            shouldBroadcast: () => {
              const latestBoundary = clearBoundaryBySession.get(sessionId);
              return latestBoundary === undefined || createdAt > latestBoundary;
            },
          }),
      broadcastOwnerScope: ownerScope,
    });
  }

  const lastAgentMetaBySession = new Map<string, AgentMeta>();

  const _turnStartedAtBySession = new Map<string, number>();
  const _turnAttemptTokenBySession = new Map<string, number>();
  const _turnDedupIdBySession = new Map<string, string>();
  let _turnDedupSeq = 0;

  const _savedTurnStartedAtForDeferred = new Map<string, number>();
  const _savedTurnDedupIdForDeferred = new Map<string, string>();

  function noteTurnStarted(sessionId: string, turnAttemptToken?: number): void {
    if (!_turnStartedAtBySession.has(sessionId)) {
      const now = Date.now();
      _turnStartedAtBySession.set(sessionId, now);
      if (typeof turnAttemptToken === 'number') {
        _turnAttemptTokenBySession.set(sessionId, turnAttemptToken);
      }
      _turnDedupIdBySession.set(sessionId, `${now}:${++_turnDedupSeq}`);
      _savedTurnStartedAtForDeferred.delete(sessionId);
      _savedTurnDedupIdForDeferred.delete(sessionId);
    }
  }

  function saveTurnStartedAtForDeferred(sessionId: string): void {
    const ts = _turnStartedAtBySession.get(sessionId);
    if (ts !== undefined) _savedTurnStartedAtForDeferred.set(sessionId, ts);
    const dedupId = _turnDedupIdBySession.get(sessionId);
    if (dedupId !== undefined) _savedTurnDedupIdForDeferred.set(sessionId, dedupId);
  }

  function mainAssistantFallback(sessionId: string): AgentMeta | null {
    const meta = lastAgentMetaBySession.get(sessionId) ?? null;
    return assistantParent(meta) ? null : meta;
  }

  function noteAgentMeta(sessionId: string, meta: AgentMeta): void {
    lastAgentMetaBySession.set(sessionId, meta);
  }

  const lastAssistantTranscriptUuidBySession = new Map<string, string>();

  function noteAssistantTranscriptUuid(sessionId: string, meta: AgentMeta | null): void {
    const uuid = typeof meta?.uuid === 'string' && meta.uuid ? meta.uuid : undefined;
    const parentToolUseId =
      typeof meta?.parentUuid === 'string' && meta.parentUuid ? meta.parentUuid : undefined;
    if (uuid && !parentToolUseId) lastAssistantTranscriptUuidBySession.set(sessionId, uuid);
  }

  function getLastAssistantTranscriptUuid(sessionId: string): string | undefined {
    return lastAssistantTranscriptUuidBySession.get(sessionId);
  }

  function setLastAssistantTranscriptUuid(sessionId: string, uuid: string | undefined): void {
    if (uuid) {
      lastAssistantTranscriptUuidBySession.set(sessionId, uuid);
    } else {
      lastAssistantTranscriptUuidBySession.delete(sessionId);
    }
  }

  function notePersistedMessage(
    sessionId: string,
    role: string,
    persistId: string,
    agentMeta: AgentMeta | null = null,
    text = '',
    agentMessageId?: string,
  ): void {
    const stream = assistantStream(sessionId, agentMeta);
    if (role !== 'ask_user' && role !== 'plan_review') stream.boundary = undefined;
    stream.last = { role, text, persistId, agentMessageId };
  }

  const lastAssistantPersistIdBySession = new Map<string, string>();
  const lastTopLevelAssistantPersistIdBySession = new Map<string, string>();
  const lastStreamRowAtBySession = new Map<string, number>();
  const EMPTY_TOOL_USE_IDS: ReadonlySet<string> = new Set<string>();

  function consumeLastAssistantPersistId(sessionId: string): string | undefined {
    const id = lastAssistantPersistIdBySession.get(sessionId);
    lastAssistantPersistIdBySession.delete(sessionId);
    return id;
  }

  function consumeLastTopLevelAssistantPersistId(sessionId: string): string | undefined {
    const id = lastTopLevelAssistantPersistIdBySession.get(sessionId);
    lastTopLevelAssistantPersistIdBySession.delete(sessionId);
    return id;
  }

  function markAssistantTurnBoundary(
    sessionId: string,
    clientId: string | undefined,
    completed: boolean,
    metaPatch?: Pick<AgentMeta, 'nativeForkAnchor'>,
    taskResultInputIds?: readonly string[],
  ): Promise<boolean> {
    if (!sessionId || !clientId) return Promise.resolve(false);
    return queueDurableWrite(
      sessionId,
      `turn-boundary:${sessionId}:${clientId}:${completed}`,
      async (ownerScope) => {
        const botTaskResults =
          completed && taskResultInputIds?.length
            ? await readTaskResultsForReply(sessionId, clientId, taskResultInputIds).catch(() => {
                log.warn('Could not attach teammate results; standalone receipts remain available');
                return [];
              })
            : [];
        const patched = await patchMessageAgentMetaWithResult(sessionId, clientId, {
          ...metaPatch,
          ...(botTaskResults.length ? { botTaskResults } : {}),
          turnCompleted: completed,
        });
        if (!patched) return false;
        return broadcastMessageAgentMetaUpdate(sessionId, clientId, ownerScope);
      },
    );
  }

  function markAssistantTurnCompleted(
    sessionId: string,
    clientId: string | undefined,
    metaPatch?: Pick<AgentMeta, 'nativeForkAnchor'>,
    taskResultInputIds?: readonly string[],
  ): Promise<boolean> {
    return markAssistantTurnBoundary(sessionId, clientId, true, metaPatch, taskResultInputIds);
  }

  function markAssistantTurnFailed(
    sessionId: string,
    clientId: string | undefined,
  ): Promise<boolean> {
    return markAssistantTurnBoundary(sessionId, clientId, false);
  }

  function markSilentHandoffCompleted(sessionId: string, clientId: string, completedAt: number): void {
    enqueueWrite(sessionId, `silent-handoff-completed:${sessionId}:${clientId}`, async () => {
      await patchMessageAgentMetaWithResult(sessionId, clientId, { silentHandoffCompletedAt: completedAt });
    });
  }

  function isSuccessfulCodexDoneEventData(data: unknown): boolean {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const done = data as { cancelled?: unknown; raw?: unknown };
    if (done.cancelled === true) return false;
    if (!done.raw || typeof done.raw !== 'object' || Array.isArray(done.raw)) return false;
    const status = (done.raw as { status?: unknown }).status;
    return status === 'completed';
  }

  function markAutoResumeOutcome(
    sessionId: string,
    clientId: string | undefined,
    outcome: 'succeeded' | 'failed',
  ): Promise<boolean> {
    if (!sessionId || !clientId) return Promise.resolve(false);
    return queueDurableWrite(
      sessionId,
      `auto-resume-outcome:${sessionId}:${clientId}`,
      async (ownerScope) => {
        const patched = await patchMessageAgentMetaWithResult(sessionId, clientId, {
          autoResumeOutcome: outcome,
        });
        if (!patched) return false;
        return broadcastMessageAgentMetaUpdate(sessionId, clientId, ownerScope);
      },
    );
  }

  async function markTurnTriggersSilenced(
    sessionId: string,
    clientIds: readonly string[],
  ): Promise<void> {
    await Promise.all([...new Set(clientIds)].map(clientId => queueDurableWrite(
      sessionId,
      `turn-silenced:${sessionId}:${clientId}`,
      async (ownerScope) => {
        const patched = await patchMessageAgentMetaWithResult(sessionId, clientId, { turnSilenced: true });
        return patched ? broadcastMessageAgentMetaUpdate(sessionId, clientId, ownerScope) : false;
      },
    ).catch(() => false)));
  }

  let writeChain: Promise<unknown> = Promise.resolve();
  const sessionWriteTails = new Map<string, Promise<unknown>>();
  let unattributedWriteTail: Promise<unknown> | null = null;

  function noteQueuedWrite(sessionId: string | null, tail: Promise<unknown>): void {
    if (sessionId === null) {
      unattributedWriteTail = tail;
      void tail.then(() => {
        if (unattributedWriteTail === tail) unattributedWriteTail = null;
      });
      return;
    }
    sessionWriteTails.set(sessionId, tail);
    void tail.then(() => {
      if (sessionWriteTails.get(sessionId) === tail) sessionWriteTails.delete(sessionId);
    });
  }

  async function drainSessionWrites(sessionId: string): Promise<void> {
    if (failedWrites.length) return drainPersistQueue();
    await Promise.all([sessionWriteTails.get(sessionId), unattributedWriteTail]);
  }
  const MAX_FAILED_WRITES = 512;
  const failedWrites: {
    label: string;
    ownerScope: OwnerScope;
    canStart?: () => boolean;
    perform: (scope: OwnerScope) => Promise<unknown>;
  }[] = [];
  let droppedFailedWritesCount = 0;
  const OWNER_SCOPE_SUPERSEDED = 'OWNER_SCOPE_SUPERSEDED';

  function pushFailedWrite(entry: (typeof failedWrites)[number]): void {
    for (let i = failedWrites.length - 1; i >= 0; i -= 1) {
      const existing = failedWrites[i]!;
      const valid = existing.canStart ? existing.canStart() : isOwnerScopeCurrent(existing.ownerScope);
      if (!valid) failedWrites.splice(i, 1);
    }
    while (failedWrites.length >= MAX_FAILED_WRITES) {
      failedWrites.shift();
      droppedFailedWritesCount += 1;
      if (droppedFailedWritesCount === 1 || droppedFailedWritesCount % 100 === 0) {
        log.warn('failedWrites queue reached cap; dropping oldest pending write', {
          cap: MAX_FAILED_WRITES,
          droppedTotal: droppedFailedWritesCount,
        });
      }
    }
    failedWrites.push(entry);
  }

  function captureOwnerScope(): ReturnType<
    typeof broadcastTap.captureDataOwnerBroadcastScope
  > | null {
    return broadcastTap.captureDataOwnerBroadcastScope?.() ?? null;
  }

  function isOwnerScopeCurrent(
    scope: ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null,
  ): boolean {
    return scope === null || broadcastTap.isDataOwnerBroadcastScopeCurrent?.(scope) !== false;
  }

  function ownerScopeSupersededError(): Error & { code: string } {
    return Object.assign(new Error('durable write superseded by an app-session boundary'), {
      code: OWNER_SCOPE_SUPERSEDED,
    });
  }

  function isOwnerScopeSupersededError(error: unknown): boolean {
    return (
      error !== null &&
      typeof error === 'object' &&
      (error as { code?: unknown }).code === OWNER_SCOPE_SUPERSEDED
    );
  }

  function enqueueWrite(
    sessionId: string,
    label: string,
    fn: (ownerScope: OwnerScope) => Promise<unknown>,
    retryOnFailure = true,
  ): void {
    const ownerScope = captureOwnerScope();
    writeChain = writeChain
      .then(() => {
        if (!isOwnerScopeCurrent(ownerScope)) {
          log.debug('message persist skipped after app-session boundary', { label });
          return;
        }
        if (deps.onPersistenceError && failedWrites.length) {
          if (!retryOnFailure) return;
          pushFailedWrite({ label, ownerScope, perform: fn });
          return;
        }
        return fn(ownerScope);
      })
      .catch((err) => {
        if (retryOnFailure && deps.onPersistenceError && isOwnerScopeCurrent(ownerScope)) {
          pushFailedWrite({ label, ownerScope, perform: fn });
          deps.onPersistenceError(err);
        }
        log.warn('message persist failed', {
          label,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    noteQueuedWrite(sessionId, writeChain);
  }

  function enqueueTurnErrorWrite(
    sessionId: string,
    persistId: string,
    fn: (ownerScope: OwnerScope) => Promise<unknown>,
  ): void {
    const ownerScope = captureOwnerScope();
    const label = `turn_error:${sessionId}:${persistId}`;
    createTurnErrorWaiter(sessionId, persistId);
    writeChain = writeChain
      .then(async () => {
        try {
          if (!isOwnerScopeCurrent(ownerScope)) {
            log.debug('message persist skipped after app-session boundary', { label });
            return;
          }
          if (deps.onPersistenceError && failedWrites.length) {
            pushFailedWrite({ label, ownerScope, perform: fn });
          } else await fn(ownerScope);
        } finally {
          resolveTurnErrorWaiter(sessionId, persistId);
        }
      })
      .catch((err) => {
        if (deps.onPersistenceError && isOwnerScopeCurrent(ownerScope)) {
          pushFailedWrite({ label, ownerScope, perform: fn });
          deps.onPersistenceError(err);
        }
        log.warn('message persist failed', {
          label,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    noteQueuedWrite(sessionId, writeChain);
  }

  function enqueueVisibleDbMessage(
    label: string,
    sessionId: string,
    body: CreateDbMessageBody,
    onPersisted?: () => void,
  ): void {
    const stamped = withAgentKindStamp(sessionId, body);
    if (body.role !== 'ask_user' && body.role !== 'plan_review' && typeof body.createdAt === 'number') {
      lastStreamRowAtBySession.set(sessionId, Math.max(body.createdAt, lastStreamRowAtBySession.get(sessionId) ?? 0));
    }
    enqueueWrite(sessionId, label, async (ownerScope) => {
      const result = await createVisibleDbMessage(sessionId, stamped, ownerScope);
      onPersisted?.();
      return result;
    });
  }

  function enqueueDurableWrite<T>(
    label: string,
    fn: (ownerScope: OwnerScope) => Promise<T> | T,
    canStart?: () => boolean,
  ): Promise<T> {
    return queueDurableWrite(null, label, fn, canStart);
  }

  function queueDurableWrite<T>(
    sessionId: string | null,
    label: string,
    fn: (ownerScope: OwnerScope) => Promise<T> | T,
    canStart?: () => boolean,
  ): Promise<T> {
    const ownerScope = captureOwnerScope();
    const current = canStart ?? (() => isOwnerScopeCurrent(ownerScope));
    return new Promise<T>((resolve, reject) => {
      writeChain = writeChain
        .then(async () => {
          if (!current()) {
            reject(ownerScopeSupersededError());
            return;
          }
          if (deps.onPersistenceError && failedWrites.length) {
            pushFailedWrite({ label, ownerScope, canStart, perform: async (scope) => fn(scope) });
            reject(new Error('Message persistence is paused'));
            return;
          }
          try {
            const value = await fn(ownerScope);
            resolve(value);
          } catch (err) {
            if (deps.onPersistenceError && current()) {
              pushFailedWrite({ label, ownerScope, canStart, perform: async (scope) => fn(scope) });
              deps.onPersistenceError(err);
            }
            if (!isOwnerScopeSupersededError(err)) {
              log.warn('durable write failed', {
                label,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            reject(err);
          }
        })
        .catch(() => undefined);
      noteQueuedWrite(sessionId, writeChain);
    });
  }

  async function drainPersistQueue(): Promise<void> {
    const snapshot = writeChain;
    try {
      await snapshot;
    } catch {
    }
  }

  async function retryFailedWrites(): Promise<void> {
    const retry = writeChain.then(async () => {
      while (failedWrites.length) {
        const entry = failedWrites[0]!;
        if (entry.canStart ? entry.canStart() : isOwnerScopeCurrent(entry.ownerScope)) await entry.perform(entry.ownerScope);
        failedWrites.shift();
      }
    });
    writeChain = retry.catch(() => undefined);
    noteQueuedWrite(null, writeChain);
    await retry;
  }

  function enqueuePersistAssistant(
    sessionId: string,
    clientId: string,
    content: string,
    agentMeta: AgentMeta | null,
    createdAt: number,
    agentMessageId?: string,
  ): void {
    noteAssistantTranscriptUuid(sessionId, agentMeta);
    enqueueVisibleDbMessage(`assistant:${sessionId}:${clientId}`, sessionId, {
      clientId,
      role: 'assistant',
      content,
      agentMeta: agentMessageId
        ? {
            ...agentMeta,
            agentMessageId,
            ...(!assistantParent(agentMeta) && pendingSamplingItems.get(sessionId)?.has(agentMessageId)
              ? { samplingAttemptPending: { runtimeId: samplingRuntimeIds.get(sessionId)! } }
              : {}),
          }
        : (agentMeta ?? null),
      createdAt,
    });
    notePersistedMessage(sessionId, 'assistant', clientId, agentMeta, content, agentMessageId);
    lastAssistantPersistIdBySession.set(sessionId, clientId);
    if (
      isTopLevelTitleAssistant(
        agentMeta as Record<string, unknown> | null,
        knownToolUseIdsBySession.get(sessionId) ?? EMPTY_TOOL_USE_IDS,
      )
    ) {
      lastTopLevelAssistantPersistIdBySession.set(sessionId, clientId);
    }
  }

  const knownToolUseIdsBySession = new Map<string, Set<string>>();
  const toolUseCreatedAtBySession = new Map<string, Map<string, number>>();
  const settledAcpPlanKeysBySession = new Map<string, Set<string>>();
  const codexPlanRowByTurnToolUseId = new Map<
    string,
    Map<string, { persistId: string; input: unknown }>
  >();

  const MAX_RETAINED_TOOL_USE_INPUT_CHARS = 64 * 1024;
  const MAX_TOOL_USE_INFO_PER_SESSION = 2000;
  const toolUseInfoBySession = new Map<
    string,
    Map<
      string,
      {
        toolName: string;
        historyToolName?: string;
        mcpToolName?: string;
        input?: unknown;
        isSnapshot?: boolean;
        commandImages?: CommandImageScope;
      }
    >
  >();
  const pendingPiToolUseRowsBySession = new Map<string, Map<string, string>>();

  function retainToolUseInputForTurn(
    toolName: string,
    input: unknown,
    mcpToolName?: string,
  ): unknown {
    if (toolName === 'update_plan') return input;
    const isMcpTool =
      Boolean(mcpToolName) ||
      toolName.startsWith('mcp__') ||
      toolName.startsWith('mcp:');
    if (!isMcpTool) {
      return undefined;
    }
    try {
      const serialized = JSON.stringify(input);
      if (serialized && serialized.length <= MAX_RETAINED_TOOL_USE_INPUT_CHARS) return input;
    } catch {
    }
    return undefined;
  }

  function rememberToolUseInfo(
    sessionId: string,
    toolUseId: string,
    toolName: string,
    input: unknown,
    isSnapshot = false,
    mcpToolName?: string,
    acpKind?: string,
  ): void {
    const map = getOrCreateSessionMap(toolUseInfoBySession, sessionId);
    const commandImages = mcpToolName ? undefined : readCommandImageScope(toolName, input, acpKind);
    const resolvedHistoryToolName = resolveHistoryToolName(toolName, input);
    map.set(toolUseId, {
      toolName,
      ...(resolvedHistoryToolName !== toolName ? { historyToolName: resolvedHistoryToolName } : {}),
      ...(mcpToolName ? { mcpToolName } : {}),
      ...(commandImages ? { commandImages } : {}),
      input: retainToolUseInputForTurn(toolName, input, mcpToolName),
      ...(isSnapshot ? { isSnapshot: true } : {}),
    });
    if (map.size > MAX_TOOL_USE_INFO_PER_SESSION) {
      for (const [id, info] of map) {
        if (map.size <= MAX_TOOL_USE_INFO_PER_SESSION) break;
        if (info.isSnapshot || info.toolName === 'update_plan' || info.toolName.startsWith('collab:')) continue;
        map.delete(id);
      }
    }
  }

  function releaseToolUseInputOnResult(sessionId: string, toolUseIds: readonly string[]): void {
    const map = toolUseInfoBySession.get(sessionId);
    if (!map) return;
    for (const id of toolUseIds) {
      const info = map.get(id);
      if (info && info.input !== undefined && info.toolName !== 'update_plan') {
        info.input = undefined;
      }
    }
  }
  function getHistoryToolName(sessionId: string, toolUseId: string): string {
    const info = toolUseInfoBySession.get(sessionId)?.get(toolUseId);
    return info?.historyToolName ?? info?.toolName ?? '';
  }

  const updatableToolUsePersistIdBySession = new Map<string, Map<string, string>>();
  const agentTaskToolUsePersistIdBySession = new Map<string, Map<string, string>>();
  type AgentTaskHistoryPatch = { agentTaskStatus?: AgentTaskTerminalStatus; observedThinking?: string | null };
  const pendingAgentTaskMetaBySession = new Map<string, Map<string, AgentTaskHistoryPatch>>();
  const lastTaskThinkingBySession = new Map<string, Map<string, string | null>>();
  const agentTaskPersistScopeBySession = new Map<string, object>();

  type AgentTaskPersistLink = { alias: string; persistId: string };

  function clearAgentTaskPersistState(sessionId: string): void {
    agentTaskToolUsePersistIdBySession.delete(sessionId);
    pendingAgentTaskMetaBySession.delete(sessionId);
    lastTaskThinkingBySession.delete(sessionId);
    agentTaskPersistScopeBySession.delete(sessionId);
  }

  function captureAgentTaskPersistScope(sessionId: string): object {
    const existing = agentTaskPersistScopeBySession.get(sessionId);
    if (existing) return existing;
    const scope = {};
    agentTaskPersistScopeBySession.set(sessionId, scope);
    return scope;
  }

  function findAgentTaskPersistLink(
    sessionId: string,
    aliases: readonly string[],
  ): AgentTaskPersistLink | undefined {
    const persistIds = agentTaskToolUsePersistIdBySession.get(sessionId);
    for (const alias of aliases) {
      const persistId = persistIds?.get(alias);
      if (persistId) return { alias, persistId };
    }
    return undefined;
  }

  function rememberAgentTaskAliases(
    sessionId: string,
    aliases: readonly string[],
    persistId: string,
  ): void {
    const persistIds = getOrCreateSessionMap(agentTaskToolUsePersistIdBySession, sessionId);
    for (const alias of aliases) persistIds.set(alias, persistId);
  }

  async function patchAgentTaskHistory(
    sessionId: string,
    link: AgentTaskPersistLink,
    patch: AgentTaskHistoryPatch,
    ownerScope: OwnerScope,
  ): Promise<void> {
    const isLinkCurrent = () =>
      agentTaskToolUsePersistIdBySession.get(sessionId)?.get(link.alias) === link.persistId;
    if (!isLinkCurrent()) return;
    const patched = await patchMessageAgentMetaWithResult(sessionId, link.persistId, patch);
    if (patched && isLinkCurrent()) {
      await broadcastMessageAgentMetaUpdate(sessionId, link.persistId, ownerScope);
    }
  }

  function clearRecoveredAgentTaskMeta(
    sessionId: string,
    aliases: readonly string[],
    patch: AgentTaskHistoryPatch,
  ): void {
    const pending = pendingAgentTaskMetaBySession.get(sessionId);
    if (!pending) return;
    for (const alias of aliases) {
      if (pending.get(alias) === patch) pending.delete(alias);
    }
    if (pending.size === 0) pendingAgentTaskMetaBySession.delete(sessionId);
  }

  function agentTaskMetaForToolUse(
    sessionId: string,
    toolUseId: string,
    toolName: string,
    agentMeta: AgentMeta | null,
  ): AgentMeta | null {
    if (!toolUseId || !isAgentTaskToolName(toolName)) return agentMeta;
    const pendingMeta = pendingAgentTaskMetaBySession.get(sessionId)?.get(toolUseId);
    if (!pendingMeta) return agentMeta;
    pendingAgentTaskMetaBySession.get(sessionId)?.delete(toolUseId);
    return { ...(agentMeta ?? {}), ...pendingMeta };
  }

  function rememberAgentTaskToolUse(
    sessionId: string,
    toolUseId: string,
    toolName: string,
    persistId: string,
  ): void {
    if (!toolUseId || !isAgentTaskToolName(toolName)) return;
    rememberAgentTaskAliases(sessionId, [toolUseId], persistId);
  }

  function onAgentTaskUpdateEvent(sessionId: string, data: unknown): boolean {
    const update = normalizeAgentTaskUpdate(data);
    if (!update || update.taskType === 'local_workflow') return false;
    const observation =
      data && typeof data === 'object' && !Array.isArray(data)
        ? normalizeSubagentObservation((data as Record<string, unknown>).subagentObservation)
        : null;
    const untypedTerminal = update.provider === 'claude-code' && !update.taskType && !observation && update.status !== 'running';
    if (update.taskType === 'local_bash' || untypedTerminal) {
      const status = normalizeAgentTaskTerminalStatus(update.status);
      const { parentToolUseId, taskId } = update;
      if (update.provider !== 'claude-code' || !parentToolUseId || !status) return false;
      const clearBoundary = clearBoundaryBySession.get(sessionId);
      const exitCode = parseBashTerminalExitCode(update.summary);
      enqueueWrite(sessionId, 'background_bash_terminal', async (ownerScope) => {
        const current = () => isOwnerScopeCurrent(ownerScope) && clearBoundaryBySession.get(sessionId) === clearBoundary;
        if (!current()) return;
        const row = await findVisibleToolUseMessageByAliases(sessionId, [parentToolUseId]);
        if (!current() || !row?.backgroundBash || row.toolUseId !== parentToolUseId) return;
        const patched = await patchMessageAgentMetaWithResult(sessionId, row.clientId, {
          agentTaskStatus: status,
          backgroundBashResult: { taskId, ...(exitCode ? { summary: 'exit code ' + exitCode } : {}) },
        });
        if (patched && current()) await broadcastMessageAgentMetaUpdate(sessionId, row.clientId, ownerScope);
      });
      return true;
    }

    const aliases = [update.parentToolUseId, update.taskId].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    let link = findAgentTaskPersistLink(sessionId, aliases);

    if (link) rememberAgentTaskAliases(sessionId, aliases, link.persistId);

    const status =
      observation?.kind === 'terminal'
        ? normalizeAgentTaskTerminalStatus(update.status)
        : undefined;
    const level = update.provider === 'pi' ? update.observedThinking : undefined;
    if (level === undefined && !status) return false;
    const pendingAlias = update.parentToolUseId ?? update.taskId;
    if (level !== undefined) {
      const last = getOrCreateSessionMap(lastTaskThinkingBySession, sessionId);
      if (!status && last.get(pendingAlias) === level) return false;
      last.set(pendingAlias, level);
    }
    const patch: AgentTaskHistoryPatch = {
      ...(!link ? pendingAgentTaskMetaBySession.get(sessionId)?.get(pendingAlias) : undefined),
      ...(status ? { agentTaskStatus: status } : {}),
      ...(level !== undefined ? { observedThinking: level } : {}),
    };
    if (!link) {
      const pending = getOrCreateSessionMap(pendingAgentTaskMetaBySession, sessionId);
      pending.set(pendingAlias, patch);
      const persistScope = captureAgentTaskPersistScope(sessionId);
      const isPatchStillPending = () =>
        pendingAgentTaskMetaBySession.get(sessionId)?.get(pendingAlias) === patch;
      const isRecoveryCurrent = () =>
        agentTaskPersistScopeBySession.get(sessionId) === persistScope && isPatchStillPending();
      enqueueWrite(
        sessionId,
        `agent_task_terminal_rehydrate:${sessionId}:${aliases.join(':')}`,
        async (ownerScope) => {
          if (!isRecoveryCurrent()) return;

          link = findAgentTaskPersistLink(sessionId, aliases);
          if (!link) {
            let resolvedAliases = aliases;
            let persisted = await findVisibleToolUseMessageByAliases(sessionId, resolvedAliases);
            if (!isRecoveryCurrent()) return;

            if (!persisted) {
              const run = await getSubagentRunDetail(sessionId, update.provider, update.taskId);
              if (!isRecoveryCurrent()) return;
              if (run?.parentToolUseId && !resolvedAliases.includes(run.parentToolUseId)) {
                resolvedAliases = [...resolvedAliases, run.parentToolUseId];
                persisted = await findVisibleToolUseMessageByAliases(sessionId, resolvedAliases);
                if (!isRecoveryCurrent()) return;
              }
            }
            if (!persisted) return;
            rememberAgentTaskAliases(
              sessionId,
              [...resolvedAliases, persisted.toolUseId],
              persisted.clientId,
            );
            link = { alias: persisted.toolUseId, persistId: persisted.clientId };
          } else {
            rememberAgentTaskAliases(sessionId, aliases, link.persistId);
          }

          clearRecoveredAgentTaskMeta(sessionId, aliases, patch);
          await patchAgentTaskHistory(sessionId, link, patch, ownerScope);
        },
      );
      return true;
    }

    const linkedTask = link;
    enqueueWrite(sessionId, `agent_task_terminal:${sessionId}:${linkedTask.persistId}`, async (ownerScope) => {
      await patchAgentTaskHistory(sessionId, linkedTask, patch, ownerScope);
    });
    return true;
  }

  interface BackgroundTurnPersistState {
    createdAt: number;
    agentMeta: AgentMeta | null;
    knownToolUseIds: Set<string>;
    pendingToolUseIds: Set<string>;
    toolUseCreatedAt: Map<string, number>;
    toolUseInfo?: Map<string, { toolName: string; mcpToolName?: string; input?: unknown; commandImages?: CommandImageScope }>;
    toolResultIdByToolUseId: Map<string, string>;
    pendingFullTextByToolUseId: Map<string, { text: string; createdAt: number; isError?: boolean; hasOutput: boolean }>;
    toolResultContentByClientId: Map<string, string>;
  }

  const MAX_BACKGROUND_TURN_STATES_PER_SESSION = 16;
  const BACKGROUND_TURN_STATE_TTL_MS = 30 * 60 * 1000;

  const backgroundTurnPersistStatesBySession = new Map<string, BackgroundTurnPersistState[]>();

  function pruneBackgroundTurnPersistStates(sessionId: string, now = Date.now()): void {
    const snapshots = backgroundTurnPersistStatesBySession.get(sessionId);
    if (!snapshots || snapshots.length === 0) return;
    const cutoff = now - BACKGROUND_TURN_STATE_TTL_MS;
    let writeIdx = 0;
    for (let i = 0; i < snapshots.length; i += 1) {
      const state = snapshots[i]!;
      if (state.createdAt > cutoff) {
        snapshots[writeIdx++] = state;
      }
    }
    snapshots.length = writeIdx;
    if (snapshots.length > MAX_BACKGROUND_TURN_STATES_PER_SESSION) {
      snapshots.splice(0, snapshots.length - MAX_BACKGROUND_TURN_STATES_PER_SESSION);
    }
    if (snapshots.length === 0) {
      backgroundTurnPersistStatesBySession.delete(sessionId);
    }
  }

  function pushBackgroundTurnPersistState(
    sessionId: string,
    snapshot: BackgroundTurnPersistState,
  ): void {
    const snapshots = backgroundTurnPersistStatesBySession.get(sessionId) ?? [];
    snapshots.push(snapshot);
    backgroundTurnPersistStatesBySession.set(sessionId, snapshots);
    pruneBackgroundTurnPersistStates(sessionId, snapshot.createdAt);
  }

  function preserveTurnPersistStateForBackground(sessionId: string): void {
    const knownToolUseIds = knownToolUseIdsBySession.get(sessionId) ?? new Set<string>();
    const toolUseInfo = toolUseInfoBySession.get(sessionId);
    const pluginEngine = getSessionDbAgentKind(sessionId) === 'acp';
    const collabToolUseIds = new Set(
      [...knownToolUseIds].filter((toolUseId) => {
        const info = toolUseInfo?.get(toolUseId);
        if (info?.isSnapshot) return false;
        return pluginEngine || info?.toolName.startsWith('collab:') === true;
      }),
    );
    const resultIds = toolResultIdByToolUseId.get(sessionId) ?? new Map<string, string>();
    const pendingToolUseIds = new Set(
      [...collabToolUseIds].filter((toolUseId) => !resultIds.has(toolUseId)),
    );
    if (pendingToolUseIds.size === 0) return;
    const collabResultIds = new Map(
      [...resultIds].filter(([toolUseId]) => collabToolUseIds.has(toolUseId)),
    );
    const collabPersistIds = new Set(collabResultIds.values());
    const snapshot: BackgroundTurnPersistState = {
      createdAt: Date.now(),
      agentMeta: lastAgentMetaBySession.get(sessionId) ?? null,
      knownToolUseIds: new Set(collabToolUseIds),
      pendingToolUseIds,
      toolUseCreatedAt: new Map(
        [...(toolUseCreatedAtBySession.get(sessionId) ?? [])].filter(([toolUseId]) =>
          collabToolUseIds.has(toolUseId),
        ),
      ),
      toolUseInfo: new Map(
        [...(toolUseInfo ?? [])].filter(([toolUseId]) => collabToolUseIds.has(toolUseId)),
      ),
      toolResultIdByToolUseId: collabResultIds,
      pendingFullTextByToolUseId: new Map(
        [...(pendingFullTextByToolUseId.get(sessionId) ?? [])].filter(([toolUseId]) =>
          collabToolUseIds.has(toolUseId),
        ),
      ),
      toolResultContentByClientId: new Map(
        [...(toolResultContentByClientId.get(sessionId) ?? [])].filter(([persistId]) =>
          collabPersistIds.has(persistId),
        ),
      ),
    };
    pushBackgroundTurnPersistState(sessionId, snapshot);
  }

  function backgroundStateForToolUse(
    sessionId: string,
    toolUseIds: string[],
  ): BackgroundTurnPersistState | null {
    pruneBackgroundTurnPersistStates(sessionId);
    const snapshots = backgroundTurnPersistStatesBySession.get(sessionId);
    if (!snapshots || snapshots.length === 0) return null;
    for (let i = snapshots.length - 1; i >= 0; i -= 1) {
      const state = snapshots[i];
      if (
        toolUseIds.some(
          (id) =>
            state.knownToolUseIds.has(id) ||
            state.toolResultIdByToolUseId.has(id) ||
            state.pendingFullTextByToolUseId.has(id),
        )
      ) {
        return state;
      }
    }
    return null;
  }

  function backgroundResultPredatesSessionClear(
    sessionId: string,
    state: BackgroundTurnPersistState,
    toolUseIds: string[],
  ): boolean {
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    if (clearBoundary === undefined) return false;
    return toolUseIds.some((toolUseId) => {
      const toolUseCreatedAt = state.toolUseCreatedAt.get(toolUseId);
      return toolUseCreatedAt !== undefined && toolUseCreatedAt <= clearBoundary;
    });
  }

  function releaseBackgroundStateForToolUses(
    sessionId: string,
    state: BackgroundTurnPersistState,
    toolUseIds: string[],
  ): void {
    for (const toolUseId of toolUseIds) state.pendingToolUseIds.delete(toolUseId);
    if (state.pendingToolUseIds.size !== 0 || state.pendingFullTextByToolUseId.size !== 0) return;
    const snapshots = backgroundTurnPersistStatesBySession.get(sessionId);
    if (!snapshots) return;
    const index = snapshots.indexOf(state);
    if (index >= 0) snapshots.splice(index, 1);
    if (snapshots.length === 0) backgroundTurnPersistStatesBySession.delete(sessionId);
  }

  function rememberToolUseId(sessionId: string, toolUseId: string, createdAt: number): void {
    let set = knownToolUseIdsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      knownToolUseIdsBySession.set(sessionId, set);
    }
    set.add(toolUseId);
    let createdAtMap = toolUseCreatedAtBySession.get(sessionId);
    if (!createdAtMap) {
      createdAtMap = new Map();
      toolUseCreatedAtBySession.set(sessionId, createdAtMap);
    }
    createdAtMap.set(toolUseId, createdAt);
  }

  function clampAfterToolUse(
    sessionId: string,
    toolUseId: string,
    createdAt: number,
    createdAtMap = toolUseCreatedAtBySession.get(sessionId),
  ): number {
    const toolUseCreatedAt = createdAtMap?.get(toolUseId);
    if (toolUseCreatedAt === undefined || createdAt > toolUseCreatedAt) return createdAt;
    return toolUseCreatedAt + 1;
  }

  function clampAfterLatestToolUse(
    sessionId: string,
    toolUseIds: string[],
    createdAt: number,
    createdAtMap = toolUseCreatedAtBySession.get(sessionId),
  ): number {
    if (!createdAtMap) return createdAt;
    let latestToolUseCreatedAt: number | undefined;
    for (const toolUseId of toolUseIds) {
      const toolUseCreatedAt = createdAtMap.get(toolUseId);
      if (toolUseCreatedAt === undefined) continue;
      if (latestToolUseCreatedAt === undefined || toolUseCreatedAt > latestToolUseCreatedAt) {
        latestToolUseCreatedAt = toolUseCreatedAt;
      }
    }
    if (latestToolUseCreatedAt === undefined || createdAt > latestToolUseCreatedAt)
      return createdAt;
    return latestToolUseCreatedAt + 1;
  }

  function isUpdatableToolUse(toolName: string): boolean {
    return toolName === 'update_plan' || toolName === 'web_search' || toolName === 'sleep';
  }

  function rememberCodexPlanRow(
    sessionId: string,
    toolName: string,
    toolUseId: string,
    persistId: string,
    input: unknown,
  ): void {
    if (toolName !== 'update_plan' || !toolUseId) return;
    getOrCreateSessionMap(codexPlanRowByTurnToolUseId, sessionId).set(toolUseId, {
      persistId,
      input,
    });
  }

  function rememberUpdatableToolUsePersistId(
    sessionId: string,
    toolUseId: string,
    persistId: string,
  ): void {
    let idMap = updatableToolUsePersistIdBySession.get(sessionId);
    if (!idMap) {
      idMap = new Map();
      updatableToolUsePersistIdBySession.set(sessionId, idMap);
    }
    idMap.set(toolUseId, persistId);
  }

  function onToolUseEvent(
    sessionId: string,
    data: {
      toolUseId?: unknown;
      toolName?: unknown;
      input?: unknown;
      mcpToolName?: unknown;
      acpInputPatch?: unknown;
      acpKind?: unknown;
      acpLocations?: unknown;
      runtimeActivity?: unknown;
    },
    agentMeta: AgentMeta | null,
    scope: 'turn' | 'background' = 'turn',
    backgroundTurnStartedAt?: number,
    turnAttemptToken?: number,
    acpTool = false,
  ): string | undefined {
    const createdAt = Date.now();
    const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : '';
    const toolName = typeof data.toolName === 'string' ? data.toolName : '';
    const isSnapshot = data.runtimeActivity === 'snapshot';
    const acpPlan = acpTool && isSnapshot && toolName === 'update_plan' && toolUseId.startsWith('plan:');
    if (acpPlan && settledAcpPlanKeysBySession.get(sessionId)?.has(toolUseId)) return undefined;
    const mcpToolName = acpTool && typeof data.mcpToolName === 'string' ? data.mcpToolName : undefined;
    const acpKind = acpTool && typeof data.acpKind === 'string' ? data.acpKind : undefined;
    const persistedInput = redactToolInputForUntrustedBoundary(toolName, data.input);
    const content = {
      toolUseId, toolName, input: persistedInput,
      ...(mcpToolName ? { mcpToolName } : {}),
      ...(acpKind ? { acpKind } : {}),
      ...(acpTool && Array.isArray(data.acpLocations) ? { acpLocations: data.acpLocations } : {}),
    };

    if (acpTool && data.acpInputPatch === true) {
      const persistId = updatableToolUsePersistIdBySession.get(sessionId)?.get(toolUseId);
      if (!persistId || (scope === 'background' && backgroundTurnPredatesSessionClear(sessionId, backgroundTurnStartedAt))) {
        return undefined;
      }
      const commandImages = mcpToolName ? undefined : readCommandImageScope(toolName, persistedInput, acpKind);
      const resolvedHistoryToolName = resolveHistoryToolName(toolName, persistedInput);
      const patchedInfo = {
        toolName,
        ...(resolvedHistoryToolName !== toolName ? { historyToolName: resolvedHistoryToolName } : {}),
        ...(mcpToolName ? { mcpToolName } : {}),
        ...(commandImages ? { commandImages } : {}),
        input: retainToolUseInputForTurn(toolName, persistedInput, mcpToolName),
      };
      const infoMaps = [
        toolUseInfoBySession.get(sessionId),
        ...(backgroundTurnPersistStatesBySession.get(sessionId) ?? []).map((state) => state.toolUseInfo),
      ];
      for (const infoMap of infoMaps) {
        if (infoMap?.has(toolUseId)) infoMap.set(toolUseId, patchedInfo);
      }
      enqueueWrite(sessionId, `tool_use_update:${sessionId}:${persistId}`, async (ownerScope) => {
        const updated = await updateDbMessageContent(sessionId, persistId, content);
        if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
      });
      return persistId;
    }

    if (scope === 'turn' && (acpPlan || getSessionDbAgentKind(sessionId) === 'codex')) {
      const planUpdate = parseCodexPlanUpdate(data);
      const currentTurnAttemptToken = _turnAttemptTokenBySession.get(sessionId);
      const turnStartedAt =
        currentTurnAttemptToken !== undefined && currentTurnAttemptToken !== turnAttemptToken
          ? undefined
          : _turnStartedAtBySession.get(sessionId);
      if (planUpdate && !backgroundTurnPredatesSessionClear(sessionId, turnStartedAt)) {
        const clearBoundaryAtEnqueue = clearBoundaryBySession.get(sessionId);
        enqueueWrite(sessionId, `codex_plan_state_update:${sessionId}:${planUpdate.turnId}`, () => {
          if (
            clearBoundaryBySession.get(sessionId) !== clearBoundaryAtEnqueue ||
            backgroundTurnPredatesSessionClear(sessionId, turnStartedAt)
          ) {
            return Promise.resolve();
          }
          return writeCodexPlanUpdate(sessionId, planUpdate);
        });
      }
    }

    if (scope === 'background') {
      if (backgroundTurnPredatesSessionClear(sessionId, backgroundTurnStartedAt)) {
        return undefined;
      }
      if (toolUseId && !isSnapshot) {
        const commandImages = mcpToolName ? undefined : readCommandImageScope(toolName, persistedInput, acpKind);
        const state: BackgroundTurnPersistState = {
          createdAt,
          agentMeta,
          knownToolUseIds: new Set([toolUseId]),
          pendingToolUseIds: new Set([toolUseId]),
          toolUseCreatedAt: new Map([[toolUseId, createdAt]]),
          toolUseInfo: new Map([
            [
              toolUseId,
              {
                toolName,
                ...(mcpToolName ? { mcpToolName } : {}),
                ...(commandImages ? { commandImages } : {}),
                input: retainToolUseInputForTurn(toolName, persistedInput, mcpToolName),
              },
            ],
          ]),
          toolResultIdByToolUseId: new Map(),
          pendingFullTextByToolUseId: new Map(),
          toolResultContentByClientId: new Map(),
        };
        pushBackgroundTurnPersistState(sessionId, state);
      }
      const persistId = createId();
      const persistedMeta = agentTaskMetaForToolUse(sessionId, toolUseId, toolName, agentMeta);
      rememberAgentTaskToolUse(sessionId, toolUseId, toolName, persistId);
      if (acpTool && toolUseId) rememberUpdatableToolUsePersistId(sessionId, toolUseId, persistId);
      enqueueVisibleDbMessage(`tool_use:${sessionId}:${persistId}`, sessionId, {
        clientId: persistId,
        role: 'tool_use',
        content,
        toolUseId: toolUseId || undefined,
        agentMeta: persistedMeta,
        createdAt,
      });
      return persistId;
    }

    if (toolUseId) {
      rememberToolUseId(sessionId, toolUseId, createdAt);
      rememberToolUseInfo(sessionId, toolUseId, toolName, persistedInput, isSnapshot, mcpToolName, acpKind);
    }
    const existingPersistId =
      acpPlan
        ? codexPlanRowByTurnToolUseId.get(sessionId)?.get(toolUseId)?.persistId
        : !acpTool && isUpdatableToolUse(toolName) && toolUseId
          ? updatableToolUsePersistIdBySession.get(sessionId)?.get(toolUseId)
          : undefined;
    const persistId = existingPersistId ?? createId();
    if (toolUseId && !isSnapshot && getSessionDbAgentKind(sessionId) === 'pi') {
      getOrCreateSessionMap(pendingPiToolUseRowsBySession, sessionId).set(toolUseId, persistId);
    }
    if (existingPersistId) {
      const content = { toolUseId, toolName, input: persistedInput };
      enqueueWrite(sessionId, `tool_use_update:${sessionId}:${existingPersistId}`, () =>
        updateDbMessageContent(sessionId, existingPersistId, content),
      );
      rememberCodexPlanRow(sessionId, toolName, toolUseId, existingPersistId, persistedInput);
      notePersistedMessage(sessionId, 'tool_use', existingPersistId, agentMeta);
      return existingPersistId;
    }
    if (toolUseId && !isSnapshot) {
      toolResultIdByToolUseId.get(sessionId)?.delete(toolUseId);
    }
    const meta = agentTaskMetaForToolUse(
      sessionId,
      toolUseId,
      toolName,
      agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null,
    );
    rememberAgentTaskToolUse(sessionId, toolUseId, toolName, persistId);
    noteAssistantTranscriptUuid(sessionId, meta);
    enqueueVisibleDbMessage(`tool_use:${sessionId}:${persistId}`, sessionId, {
      clientId: persistId,
      role: 'tool_use',
      content,
      toolUseId: toolUseId || undefined,
      agentMeta: meta,
      createdAt,
    });
    if ((acpTool || isUpdatableToolUse(toolName)) && toolUseId) {
      rememberUpdatableToolUsePersistId(sessionId, toolUseId, persistId);
    }
    if (!acpTool || acpPlan) rememberCodexPlanRow(sessionId, toolName, toolUseId, persistId, persistedInput);
    notePersistedMessage(sessionId, 'tool_use', persistId, agentMeta);
    return persistId;
  }

  function markPiToolResultsUnconfirmed(sessionId: string, toolUseIds: readonly string[]): void {
    const tools = pendingPiToolUseRowsBySession.get(sessionId);
    if (!tools) return;
    const clearBoundary = clearBoundaryBySession.get(sessionId);
    for (const toolUseId of new Set(toolUseIds)) {
      const persistId = tools.get(toolUseId);
      if (!persistId) continue;
      tools.delete(toolUseId);
      enqueueWrite(sessionId, `pi_tool_result_unknown:${sessionId}:${persistId}`, async (ownerScope) => {
        if (clearBoundaryBySession.get(sessionId) !== clearBoundary) return;
        const patched = await patchMessageAgentMetaWithResult(sessionId, persistId, {
          piToolResultUnconfirmed: true,
        });
        if (patched && clearBoundaryBySession.get(sessionId) === clearBoundary) {
          await broadcastMessageAgentMetaUpdate(sessionId, persistId, ownerScope);
        }
      });
    }
  }

  function persistCodexPlanOnDone(
    sessionId: string,
    data:
      | { cancelled?: unknown; plan?: unknown; raw?: { id?: unknown; status?: unknown } }
      | null
      | undefined,
  ): boolean {
    const planTerminal = parseCodexPlanTerminal(data);
    if (planTerminal) {
      enqueueWrite(sessionId, `codex_plan_state_terminal:${sessionId}:${planTerminal.turnId}`, () =>
        writeCodexPlanTerminal(sessionId, planTerminal),
      );
    }
    const turnId = typeof data?.raw?.id === 'string' ? data.raw.id : null;
    if (!turnId) return false;

    return persistPlanTerminalRow(sessionId, turnId, isSuccessfulCodexDoneEventData(data), data?.plan);
  }

  function persistAcpPlanTerminal(sessionId: string, event: Parameters<typeof readAcpPlanTerminal>[0]): boolean {
    const terminal = readAcpPlanTerminal(event);
    if (!terminal) return false;
    const key = `plan:${terminal.turnId}`;
    const rows = codexPlanRowByTurnToolUseId.get(sessionId);
    if (!rows?.has(key)) return false;
    const completed = terminal.status === 'completed';
    enqueueWrite(sessionId, `acp_plan_terminal:${sessionId}:${key}`, () =>
      writeCodexPlanTerminal(sessionId, { turnId: terminal.turnId, plan: null, state: completed ? 'sealed' : 'interrupted' }),
    );
    const persisted = persistPlanTerminalRow(sessionId, terminal.turnId, completed);
    const settledKeys = settledAcpPlanKeysBySession.get(sessionId) ?? new Set<string>();
    settledKeys.add(key);
    settledAcpPlanKeysBySession.set(sessionId, settledKeys);
    rows.delete(key);
    return persisted;
  }

  function persistPlanTerminalRow(sessionId: string, turnId: string, isSuccessfulTerminal: boolean, snapshot?: unknown): boolean {
    const toolUseId = `plan:${turnId}`;
    const planRowMap = codexPlanRowByTurnToolUseId.get(sessionId);
    const planRow = planRowMap?.get(toolUseId);
    const infoMap = toolUseInfoBySession.get(sessionId);
    const info = infoMap?.get(toolUseId);
    const persistId =
      planRow?.persistId ?? updatableToolUsePersistIdBySession.get(sessionId)?.get(toolUseId);
    const rawInput = planRow?.input ?? (info?.toolName === 'update_plan' ? info.input : undefined);
    if (!persistId) return false;

    const input =
      rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : null;
    if (!input || !Array.isArray(input.plan)) return false;

    const nextPlan = Array.isArray(snapshot) ? snapshot : input.plan;
    const terminalPlanAtMs = Date.now();
    const nextInput = { ...input, plan: nextPlan };
    if (info) infoMap?.set(toolUseId, { ...info, input: nextInput });
    planRowMap?.set(toolUseId, { persistId, input: nextInput });
    enqueueWrite(sessionId, `codex_plan_done:${sessionId}:${persistId}`, async (ownerScope) => {
      const updated = await updateDbMessageContent(sessionId, persistId, {
        toolUseId,
        toolName: 'update_plan',
        input: nextInput,
        ...(isSuccessfulTerminal
          ? { terminalPlanSnapshot: true, terminalPlanAtMs }
          : { turnCompleted: false }),
      });
      if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
    });
    return true;
  }

  function persistCodexPlanOnTerminalError(sessionId: string, turnId?: string | null): boolean {
    const planRowMap = codexPlanRowByTurnToolUseId.get(sessionId);
    if (!planRowMap || planRowMap.size === 0) return false;
    const expectedToolUseId = typeof turnId === 'string' && turnId ? `plan:${turnId}` : null;
    let stamped = false;
    for (const [toolUseId, planRow] of planRowMap) {
      if (expectedToolUseId && toolUseId !== expectedToolUseId) continue;
      const persistId = planRow.persistId;
      if (!persistId) continue;
      const input =
        planRow.input && typeof planRow.input === 'object' && !Array.isArray(planRow.input)
          ? (planRow.input as Record<string, unknown>)
          : null;
      if (!input || !Array.isArray(input.plan)) continue;
      const ownedTurnId = toolUseId.startsWith('plan:') ? toolUseId.slice('plan:'.length) : '';
      if (ownedTurnId) {
        enqueueWrite(sessionId, `codex_plan_state_error:${sessionId}:${ownedTurnId}`, () =>
          markCodexPlanInterrupted(sessionId, ownedTurnId),
        );
      }
      enqueueWrite(sessionId, `codex_plan_terminal_error:${sessionId}:${persistId}`, async (ownerScope) => {
        const updated = await updateDbMessageContent(sessionId, persistId, {
          toolUseId,
          toolName: 'update_plan',
          input,
          turnCompleted: false,
        });
        if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
      });
      stamped = true;
    }
    return stamped;
  }

  function prepareSyntheticToolEventForBroadcast(
    sessionId: string,
    event: { type: 'tool_use' | 'tool_result' | 'tool_result_full'; data: unknown },
    agentMeta: AgentMeta | null,
  ): { persistId?: string; resolvedContent?: string; toolResultIsError?: boolean } {
    if (agentMeta) noteAgentMeta(sessionId, agentMeta);

    if (event.type === 'tool_use') {
      flushAssistantBlock(sessionId, agentMeta, 'stream');
      return {
        persistId: onToolUseEvent(
          sessionId,
          event.data as { toolUseId?: unknown; toolName?: unknown; input?: unknown },
          agentMeta,
        ),
      };
    }

    if (event.type === 'tool_result_full') {
      const r = onToolResultFullEvent(
        sessionId,
        event.data as { toolUseId?: unknown; fullText?: unknown; isError?: unknown },
        agentMeta,
      );
      return {
        persistId: r?.persistId,
        resolvedContent: r?.content,
        ...(r?.toolResultIsError !== undefined ? { toolResultIsError: r.toolResultIsError } : {}),
      };
    }

    const r = onToolResultEvent(
      sessionId,
      event.data as { summary?: unknown; toolUseIds?: unknown },
      agentMeta,
    );
    return {
      persistId: r?.persistId,
      resolvedContent: r?.content,
      ...(r?.toolResultIsError !== undefined ? { toolResultIsError: r.toolResultIsError } : {}),
    };
  }

  function onThinkingEvent(
    sessionId: string,
    data: {
      stage?: unknown;
      blockId?: unknown;
      text?: unknown;
      durationMs?: unknown;
      startedAt?: unknown;
    },
    agentMeta: AgentMeta | null,
  ): void {
    const blockId = typeof data.blockId === 'string' ? data.blockId : '';
    if (!blockId) return;
    const receivedAt = Date.now();
    const meta = agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null;
    noteAssistantTranscriptUuid(sessionId, meta);

    getSessionThinkingSnapshots(sessionId);
    const blocks = historyThinkingBlocks.get(sessionId) ?? new Map<string, Message>();
    const previous = blocks.get(blockId);
    if (data.stage === 'start' || data.stage === 'delta' || data.stage === 'final') {
      const previousText = (previous?.content as { text?: string } | undefined)?.text ?? '';
      const text = typeof data.text === 'string' ? data.text : '';
      blocks.set(blockId, {
        id: `history-live:${blockId}`,
        clientId: blockId,
        sessionId,
        role: 'thinking',
        toolUseId: null,
        agentMeta: meta,
        createdAt:
          previous?.createdAt ??
          new Date(typeof data.startedAt === 'number' ? data.startedAt : receivedAt).toISOString(),
        content: {
          kind: 'thinking',
          text: data.stage === 'delta' ? previousText + text : text,
          durationMs: typeof data.durationMs === 'number' ? data.durationMs : 0,
        },
      });
      historyThinkingBlocks.set(sessionId, blocks);
      historyThinkingOwners.set(sessionId, captureOwnerScope());
    }
    const finalSnapshot = blocks.get(blockId);
    const releaseSnapshot = () => {
      if (blocks.get(blockId) !== finalSnapshot) return;
      blocks.delete(blockId);
      const finals = historyThinkingFinalBlocks.get(sessionId);
      if (
        finals !== undefined &&
        finalSnapshot !== undefined &&
        finals.get(blockId) === finalSnapshot
      ) {
        finals.delete(blockId);
        if (finals.size === 0) historyThinkingFinalBlocks.delete(sessionId);
      }
      if (blocks.size === 0 && historyThinkingBlocks.get(sessionId) === blocks) {
        historyThinkingBlocks.delete(sessionId);
        historyThinkingOwners.delete(sessionId);
      }
    };

    if (data.stage === 'final') {
      const finals = historyThinkingFinalBlocks.get(sessionId) ?? new Map<string, Message>();
      const marked = blocks.get(blockId);
      if (marked) {
        finals.set(blockId, marked);
        historyThinkingFinalBlocks.set(sessionId, finals);
      }
      const finishedAt = receivedAt;
      const text = typeof data.text === 'string' ? data.text : '';
      const durationMs = typeof data.durationMs === 'number' ? data.durationMs : 0;
      enqueueVisibleDbMessage(
        `thinking:${sessionId}:${blockId}`,
        sessionId,
        {
          clientId: blockId,
          role: 'thinking',
          content: { kind: 'thinking', text, durationMs, isRedacted: false, finishedAt },
          agentMeta: meta,
          createdAt: finishedAt - Math.max(0, durationMs),
        },
        releaseSnapshot,
      );
      notePersistedMessage(sessionId, 'thinking', blockId, agentMeta);
    } else if (data.stage === 'redacted') {
      releaseSnapshot();
      const finishedAt = receivedAt;
      enqueueVisibleDbMessage(`thinking_redacted:${sessionId}:${blockId}`, sessionId, {
        clientId: blockId,
        role: 'thinking',
        content: { kind: 'thinking', text: '', durationMs: 0, isRedacted: true, finishedAt },
        agentMeta: meta,
        createdAt: finishedAt,
      });
      notePersistedMessage(sessionId, 'thinking', blockId, agentMeta);
    }
  }

  const toolResultIdByToolUseId = new Map<string, Map<string, string>>();
  const pendingFullTextByToolUseId = new Map<
    string,
    Map<string, { text: string; createdAt: number; isError?: boolean; hasOutput: boolean }>
  >();
  const MAX_TOOL_RESULT_CONTENT_ENTRIES_PER_SESSION = 64;
  const MAX_TOOL_RESULT_CONTENT_ENTRY_CHARS = 64 * 1024;
  const toolResultContentByClientId = new Map<string, Map<string, string>>();
  const toolResultMetaByContentMap = new WeakMap<
    Map<string, string>,
    Map<string, ToolResultContentMeta>
  >();

  function hashToolResultText(text: string): string {
    return createHash('sha256').update(text).digest('hex');
  }

  type ToolResultContentMeta = { fullLength: number; fullHash: string; capped: string; isError?: boolean; hasOutput?: boolean };

  function getToolResultMetaMap(
    contentMap: Map<string, string>,
  ): Map<string, ToolResultContentMeta> {
    let meta = toolResultMetaByContentMap.get(contentMap);
    if (!meta) {
      meta = new Map();
      toolResultMetaByContentMap.set(contentMap, meta);
    }
    return meta;
  }

  function storeToolResultContent(
    contentMap: Map<string, string>,
    persistId: string,
    fullText: string,
    capped: string,
    explicitIsError?: boolean,
    hasOutput = false,
  ): void {
    const retained =
      fullText.length <= MAX_TOOL_RESULT_CONTENT_ENTRY_CHARS ? fullText : capped;
    contentMap.delete(persistId);
    contentMap.set(persistId, retained);
    const metaMap = getToolResultMetaMap(contentMap);
    const previousIsError = metaMap.get(persistId)?.isError;
    const isError = explicitIsError ?? previousIsError;
    metaMap.delete(persistId);
    metaMap.set(persistId, {
      fullLength: fullText.length,
      fullHash: fullText.length > MAX_TOOL_RESULT_CONTENT_ENTRY_CHARS ? hashToolResultText(fullText) : '',
      capped,
      ...(isError !== undefined ? { isError } : {}),
      hasOutput,
    });
    while (contentMap.size > MAX_TOOL_RESULT_CONTENT_ENTRIES_PER_SESSION) {
      const oldestKey = contentMap.keys().next().value;
      if (oldestKey === undefined) break;
      contentMap.delete(oldestKey);
      metaMap.delete(oldestKey);
      processMediaByContentMap.get(contentMap)?.delete(oldestKey);
    }
  }
  const processMediaByContentMap = new WeakMap<
    Map<string, string>,
    Map<string, ProcessMediaRef[]>
  >();
  function contentWithProcessMedia(map: Map<string, string>, id: string, text: string): string {
    const media = processMediaByContentMap.get(map)?.get(id);
    return media?.length ? withToolProcessMedia(text, media) : text;
  }

  function getOrCreateSessionMap<V>(
    outer: Map<string, Map<string, V>>,
    sessionId: string,
  ): Map<string, V> {
    let m = outer.get(sessionId);
    if (!m) {
      m = new Map<string, V>();
      outer.set(sessionId, m);
    }
    return m;
  }

  function toolResultMeta(sessionId: string, agentMeta: AgentMeta | null): AgentMeta | null {
    return agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null;
  }

  function toolResultAgentMeta(
    meta: AgentMeta | null,
    explicitIsError: boolean | undefined,
  ): AgentMeta | null {
    if (explicitIsError === undefined) return meta;
    return { ...(meta ?? {}), toolResultIsError: explicitIsError };
  }

  function updateToolResultExplicitIsError(
    contentMap: Map<string, string>,
    persistId: string,
    explicitIsError: boolean,
  ): void {
    const metaMap = getToolResultMetaMap(contentMap);
    const previous = metaMap.get(persistId);
    if (!previous || previous.isError === explicitIsError) {
      if (!previous) {
        metaMap.set(persistId, {
          fullLength: (contentMap.get(persistId) ?? '').length,
          fullHash: '',
          capped: capToolResultTextForPersist(contentMap.get(persistId) ?? ''),
          isError: explicitIsError,
        });
      }
      return;
    }
    metaMap.set(persistId, { ...previous, isError: explicitIsError });
  }

  function persistableToolResultContent(sessionId: string, fullText: string): string {
    const capped = capToolResultTextForPersist(fullText);
    if (capped !== fullText) {
      void commitMessageMediaRefs({ sessionId, role: 'tool_result', content: fullText }).catch(
        (err) => {
          log.warn('tool_result media ref commit failed (pre-truncation)', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
    }
    return capped;
  }

  function onToolResultEvent(
    sessionId: string,
    data: { summary?: unknown; toolUseIds?: unknown },
    agentMeta: AgentMeta | null,
    scope: 'turn' | 'background' = 'turn',
  ): { persistId: string; content: string; toolResultIsError?: boolean } | null {
    const summary = typeof data.summary === 'string' ? stripNulChars(data.summary) : '';
    const ids = Array.isArray(data.toolUseIds)
      ? data.toolUseIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : [];
    if (scope === 'background' && ids.length === 0) return null;

    const backgroundState =
      scope === 'background' ? backgroundStateForToolUse(sessionId, ids) : null;
    if (scope === 'background' && !backgroundState) return null;
    if (backgroundState && backgroundResultPredatesSessionClear(sessionId, backgroundState, ids)) {
      releaseBackgroundStateForToolUses(sessionId, backgroundState, ids);
      return null;
    }
    if (scope === 'turn') {
      const piRows = pendingPiToolUseRowsBySession.get(sessionId);
      if (piRows) for (const id of ids) piRows.delete(id);
    }
    const idMap =
      backgroundState?.toolResultIdByToolUseId ??
      getOrCreateSessionMap(toolResultIdByToolUseId, sessionId);
    const pending =
      backgroundState?.pendingFullTextByToolUseId ??
      getOrCreateSessionMap(pendingFullTextByToolUseId, sessionId);
    const contentMap =
      backgroundState?.toolResultContentByClientId ??
      getOrCreateSessionMap(toolResultContentByClientId, sessionId);
    const createdAtMap =
      backgroundState?.toolUseCreatedAt ?? toolUseCreatedAtBySession.get(sessionId);
    let createdAt = Date.now();
    let usedBufferedContent = false;
    let bufferedIsError: boolean | undefined;
    let bufferedHasOutput = false;
    const isSingleTool = ids.length === 1;

    let content = summary;
    for (const id of ids) {
      const buffered = pending.get(id);
      const isLonger = buffered !== undefined && buffered.text.length > content.length;
      if (buffered && (isLonger || (isSingleTool && buffered.hasOutput))) {
        content = buffered.text;
        if (isLonger) {
          createdAt = clampAfterToolUse(sessionId, id, buffered.createdAt, createdAtMap);
          usedBufferedContent = true;
        }
        bufferedIsError = buffered.isError;
        bufferedHasOutput = buffered.hasOutput;
      }
      pending.delete(id);
    }
    if (usedBufferedContent) {
      createdAt = clampAfterLatestToolUse(sessionId, ids, createdAt, createdAtMap);
    }
    const primaryToolUseId = ids[0];

    let existing: string | undefined;
    for (const id of ids) {
      const c = idMap.get(id);
      if (c) {
        existing = c;
        break;
      }
    }

    if (existing) {
      for (const id of ids) idMap.set(id, existing);
      releaseToolUseInputOnResult(sessionId, ids);
      const prev = contentMap.get(existing);
      const prevMeta = toolResultMetaByContentMap.get(contentMap)?.get(existing);
      const prevStatus = prevMeta?.isError;
      const statusChanged = bufferedIsError !== undefined && bufferedIsError !== prevStatus;
      const nextStatus = bufferedIsError ?? prevStatus;
      if (statusChanged && bufferedIsError !== undefined) {
        updateToolResultExplicitIsError(contentMap, existing, bufferedIsError);
        enqueueWrite(sessionId, `tool_result_status:${sessionId}:${existing}`, () =>
          patchMessageAgentMetaWithResult(sessionId, existing!, { toolResultIsError: bufferedIsError }),
        );
      }
      const statusField = nextStatus !== undefined ? { toolResultIsError: nextStatus } : {};
      const prevLength = prevMeta?.fullLength ?? prev?.length;
      const keepsOutput = isSingleTool && prevMeta?.hasOutput === true;
      if (prevLength === undefined || content.length <= prevLength || keepsOutput) {
        if (keepsOutput && prev !== undefined && content.length > prevMeta.fullLength) {
          contentMap.delete(existing);
          contentMap.set(existing, prev);
        }
        if (backgroundState) releaseBackgroundStateForToolUses(sessionId, backgroundState, ids);
        if (
          prev === undefined ||
          (prevMeta !== undefined && prevMeta.fullLength > MAX_TOOL_RESULT_CONTENT_ENTRY_CHARS)
        ) {
          return null;
        }
        return {
          persistId: existing,
          content: contentWithProcessMedia(contentMap, existing, prev),
          ...statusField,
        };
      }
      const cappedPrev = prevMeta?.capped ?? capToolResultTextForPersist(prev!);
      const capped = persistableToolResultContent(sessionId, content);
      storeToolResultContent(contentMap, existing, content, capped, bufferedIsError, bufferedHasOutput);
      if (capped !== cappedPrev) {
        enqueueWrite(sessionId, `tool_result_update:${sessionId}:${existing}`, () =>
          updateDbMessageContent(
            sessionId,
            existing!,
            contentWithProcessMedia(contentMap, existing!, capped),
          ),
        );
      }
      if (scope !== 'background') notePersistedMessage(sessionId, 'tool_result', existing, agentMeta);
      if (backgroundState) releaseBackgroundStateForToolUses(sessionId, backgroundState, ids);
      return {
        persistId: existing,
        content: contentWithProcessMedia(contentMap, existing, content),
        ...statusField,
      };
    }

    const persistId = createId();
    for (const id of ids) idMap.set(id, persistId);
    if (usedBufferedContent) releaseToolUseInputOnResult(sessionId, ids);
    const capped = persistableToolResultContent(sessionId, content);
    storeToolResultContent(contentMap, persistId, content, capped, bufferedIsError, bufferedHasOutput);
    enqueueVisibleDbMessage(`tool_result:${sessionId}:${persistId}`, sessionId, {
      clientId: persistId,
      role: 'tool_result',
      content: capped,
      toolUseId: primaryToolUseId,
      agentMeta: toolResultAgentMeta(
        backgroundState ? backgroundState.agentMeta : toolResultMeta(sessionId, agentMeta),
        bufferedIsError,
      ),
      createdAt,
    });
    if (scope !== 'background') notePersistedMessage(sessionId, 'tool_result', persistId, agentMeta);
    if (backgroundState) releaseBackgroundStateForToolUses(sessionId, backgroundState, ids);
    return {
      persistId,
      content,
      ...(bufferedIsError !== undefined ? { toolResultIsError: bufferedIsError } : {}),
    };
  }

  async function persistToolProcessMedia(
    sessionId: string,
    persistId: string,
    text: string,
    items: NativeToolMedia[],
    origin?: import('./cindy-media/toolProcessMedia').ToolMediaOrigin,
    scope: 'turn' | 'background' = 'turn',
  ): Promise<void> {
    if (!items.length) return;
    const ownerScope = captureOwnerScope();
    const assertStillValid = () => {
      if (!isOwnerScopeCurrent(ownerScope)) throw ownerScopeSupersededError();
    };
    const contentMap =
      scope === 'background'
        ? backgroundTurnPersistStatesBySession
            .get(sessionId)
            ?.find((state) => state.toolResultContentByClientId.has(persistId))
            ?.toolResultContentByClientId
        : (toolResultContentByClientId.get(sessionId) ?? new Map([[persistId, text]]));
    if (!contentMap) return;
    try {
      assertStillValid();
      const db = getDbClient().drizzle;
      const media = await materializeToolProcessMedia(items, db, assertStillValid, origin, (url) =>
        taskMediaFromBytes.remember(sessionId, url));
      assertStillValid();
      if (!media.length) return;
      let mediaMap = processMediaByContentMap.get(contentMap);
      if (!mediaMap) processMediaByContentMap.set(contentMap, (mediaMap = new Map()));
      mediaMap.set(persistId, [
        ...new Map(
          [...(mediaMap.get(persistId) ?? []), ...media].map((item) => [
            item.kind + ':' + item.url,
            item,
          ]),
        ).values(),
      ]);
      enqueueWrite(sessionId, `tool_media:${sessionId}:${persistId}`, async () => {
        assertStillValid();
        const content = contentWithProcessMedia(
          contentMap,
          persistId,
          contentMap.get(persistId) ?? text,
        );
        const updated = await updateDbMessageContent(sessionId, persistId, content);
        if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
      });
    } catch (error) {
      if (!isOwnerScopeSupersededError(error))
        log.warn('Native tool media persistence failed', { sessionId, persistId });
    }
  }

  function markFailedToolResultText(text: string, isError: boolean): string {
    if (!isError || text.includes('<tool_use_error>')) return text;
    return `<tool_use_error>${text}</tool_use_error>`;
  }

  function onToolResultFullEvent(
    sessionId: string,
    data: { toolUseId?: unknown; fullText?: unknown; isError?: unknown },
    agentMeta: AgentMeta | null,
    scope: 'turn' | 'background' = 'turn',
  ): { persistId: string; content: string; commandImages?: CommandImageSource; toolResultIsError?: boolean } | null {
    const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : '';
    const rawText = typeof data.fullText === 'string' ? stripNulChars(data.fullText) : null;
    const explicitIsError = typeof data.isError === 'boolean' ? data.isError : undefined;
    const isError = explicitIsError === true;
    if (!toolUseId || rawText === null) return null;

    const backgroundState =
      scope === 'background' ? backgroundStateForToolUse(sessionId, [toolUseId]) : null;
    if (scope === 'background' && !backgroundState) return null;
    if (
      backgroundState &&
      backgroundResultPredatesSessionClear(sessionId, backgroundState, [toolUseId])
    ) {
      releaseBackgroundStateForToolUses(sessionId, backgroundState, [toolUseId]);
      return null;
    }
    if (scope === 'turn') pendingPiToolUseRowsBySession.get(sessionId)?.delete(toolUseId);
    const toolInfo =
      backgroundState?.toolUseInfo?.get(toolUseId) ??
      toolUseInfoBySession.get(sessionId)?.get(toolUseId);
    const startedAt = (backgroundState?.toolUseCreatedAt ?? toolUseCreatedAtBySession.get(sessionId))?.get(toolUseId);
    const commandImages = toolInfo?.commandImages && startedAt !== undefined && !isError
      ? commandImageSource(toolInfo.commandImages, rawText, startedAt)
      : undefined;
    if (toolInfo) delete toolInfo.commandImages;
    const recoveredText =
      recoverHostMcpPresentationResult({
        sessionId,
        toolUseId,
        toolName: toolInfo?.toolName,
        mcpToolName: toolInfo?.mcpToolName,
        input: toolInfo?.input,
        content: rawText,
        isError,
      }) ?? rawText;
    const fullText = markFailedToolResultText(recoveredText, isError);
    const hasOutput = /\S/.test(recoveredText);
    const idMap =
      backgroundState?.toolResultIdByToolUseId ??
      getOrCreateSessionMap(toolResultIdByToolUseId, sessionId);
    const pending =
      backgroundState?.pendingFullTextByToolUseId ??
      getOrCreateSessionMap(pendingFullTextByToolUseId, sessionId);
    const contentMap =
      backgroundState?.toolResultContentByClientId ??
      getOrCreateSessionMap(toolResultContentByClientId, sessionId);
    const createdAt = Date.now();

    const target = idMap.get(toolUseId);
    if (!target) {
      const known = backgroundState?.knownToolUseIds ?? knownToolUseIdsBySession.get(sessionId);
      if (known?.has(toolUseId)) {
        const persistId = createId();
        idMap.set(toolUseId, persistId);
        releaseToolUseInputOnResult(sessionId, [toolUseId]);
        pending.delete(toolUseId);
        const capped = persistableToolResultContent(sessionId, fullText);
        storeToolResultContent(contentMap, persistId, fullText, capped, explicitIsError, hasOutput);
        enqueueVisibleDbMessage(`tool_result_eager:${sessionId}:${persistId}`, sessionId, {
          clientId: persistId,
          role: 'tool_result',
          content: capped,
          toolUseId,
          agentMeta: toolResultAgentMeta(
            backgroundState
              ? backgroundState.agentMeta
              : toolResultMeta(sessionId, agentMeta),
            explicitIsError,
          ),
          createdAt: clampAfterToolUse(
            sessionId,
            toolUseId,
            createdAt,
            backgroundState?.toolUseCreatedAt ?? toolUseCreatedAtBySession.get(sessionId),
          ),
        });
        if (scope !== 'background') notePersistedMessage(sessionId, 'tool_result', persistId, agentMeta);
        return {
          persistId,
          content: fullText,
          ...(commandImages ? { commandImages } : {}),
          ...(explicitIsError !== undefined ? { toolResultIsError: explicitIsError } : {}),
        };
      }
      pending.set(toolUseId, {
        text: fullText,
        createdAt,
        ...(explicitIsError !== undefined ? { isError: explicitIsError } : {}),
        hasOutput,
      });
      return null;
    }

    releaseToolUseInputOnResult(sessionId, [toolUseId]);
    const prev = contentMap.get(target);
    const prevMeta = toolResultMetaByContentMap.get(contentMap)?.get(target);
    const prevStatus = prevMeta?.isError;
    const statusChanged = explicitIsError !== undefined && explicitIsError !== prevStatus;
    const nextStatus = explicitIsError ?? prevStatus;
    const isSameContent =
      prev === fullText ||
      (prevMeta !== undefined &&
        prevMeta.fullHash !== '' &&
        prevMeta.fullLength === fullText.length &&
        prevMeta.fullHash === hashToolResultText(fullText));
    if (isSameContent && hasOutput && prevMeta) prevMeta.hasOutput = true;
    if (isSameContent && !statusChanged && !commandImages) return null;
    if (isSameContent) {
      if (statusChanged && explicitIsError !== undefined) updateToolResultExplicitIsError(contentMap, target, explicitIsError);
    } else {
      const cappedPrev =
        prevMeta?.capped ?? (prev === undefined ? undefined : capToolResultTextForPersist(prev));
      const capped = persistableToolResultContent(sessionId, fullText);
      storeToolResultContent(contentMap, target, fullText, capped, nextStatus, hasOutput);
      if (capped !== cappedPrev) {
        enqueueWrite(sessionId, `tool_result_full:${sessionId}:${target}`, () =>
          updateDbMessageContent(
            sessionId,
            target,
            contentWithProcessMedia(contentMap, target, capped),
          ),
        );
      }
    }
    if (statusChanged && explicitIsError !== undefined) {
      enqueueWrite(sessionId, `tool_result_status:${sessionId}:${target}`, () =>
        patchMessageAgentMetaWithResult(sessionId, target, { toolResultIsError: explicitIsError }),
      );
    }
    if (!isSameContent && scope !== 'background') notePersistedMessage(sessionId, 'tool_result', target, agentMeta);
    return {
      persistId: target,
      content: contentWithProcessMedia(contentMap, target, fullText),
      ...(commandImages ? { commandImages } : {}),
      ...(nextStatus !== undefined ? { toolResultIsError: nextStatus } : {}),
    };
  }

  function onInteractionMessage(
    sessionId: string,
    req: {
      kind?: unknown;
      requestId?: unknown;
      questions?: unknown;
      delivery?: unknown;
      plan?: unknown;
      planFilePath?: unknown;
    },
  ): string | undefined {
    const createdAt = Date.now();
    const requestId = typeof req.requestId === 'string' ? req.requestId : '';
    if (!requestId) return undefined;
    const meta: AgentMeta & { autoReviewUserText?: unknown; parentUuid?: unknown; parentToolUseId?: unknown } = {
      ...lastAgentMetaBySession.get(sessionId),
      autoReviewUserText: { kind: 'pending' },
    };
    delete meta.parentUuid;
    delete meta.parentToolUseId;

    if (req.kind === 'ask_user_question') {
      const persistId = createId();
      enqueueVisibleDbMessage(`ask_user:${sessionId}:${persistId}`, sessionId, {
        clientId: persistId,
        role: 'ask_user',
        content: {
          requestId, questions: req.questions ?? [], status: 'pending', answers: null,
          ...(req.delivery === 'async' ? { delivery: 'async' } : {}),
        },
        agentMeta: meta,
        createdAt,
      });
      if (req.delivery === 'async') rememberPendingAsyncQuestion(sessionId, requestId, persistId, req.questions ?? []);
      notePersistedMessage(sessionId, 'ask_user', persistId);
      return persistId;
    }

    if (req.kind === 'plan_review') {
      if (typeof req.plan !== 'string' || !req.plan) return undefined;
      const planFilePath = typeof req.planFilePath === 'string' ? req.planFilePath : '';
      const persistId = createId();
      enqueueVisibleDbMessage(`plan_review:${sessionId}:${persistId}`, sessionId, {
        clientId: persistId,
        role: 'plan_review',
        content: { requestId, plan: req.plan, planFilePath, status: 'pending', feedback: null },
        agentMeta: meta,
        createdAt,
      });
      notePersistedMessage(sessionId, 'plan_review', persistId);
      return persistId;
    }

    return undefined;
  }

  const finalizedInteractionPersistIdsBySession = new Map<string, Set<string>>();
  const pendingAsyncQuestionPersistIdsBySession = new Map<string, Map<string, {
    persistId: string;
    request: { requestId: string; questions: unknown; delivery: 'async' };
  }>>();

  function rememberPendingAsyncQuestion(
    sessionId: string,
    requestId: string,
    persistId: string,
    questions: unknown,
  ): void {
    let entries = pendingAsyncQuestionPersistIdsBySession.get(sessionId);
    if (!entries) {
      entries = new Map();
      pendingAsyncQuestionPersistIdsBySession.set(sessionId, entries);
    }
    entries.set(requestId, { persistId, request: { requestId, questions, delivery: 'async' } });
  }

  function pendingAsyncQuestionPersistId(sessionId: string, requestId: string): string | undefined {
    return pendingAsyncQuestionPersistIdsBySession.get(sessionId)?.get(requestId)?.persistId;
  }

  function forgetPendingAsyncQuestion(sessionId: string, requestId: string): void {
    const entries = pendingAsyncQuestionPersistIdsBySession.get(sessionId);
    entries?.delete(requestId);
    if (entries?.size === 0) pendingAsyncQuestionPersistIdsBySession.delete(sessionId);
  }

  function claimInteractionPersistId(sessionId: string, persistId: string): boolean {
    let claimed = finalizedInteractionPersistIdsBySession.get(sessionId);
    if (!claimed) {
      claimed = new Set<string>();
      finalizedInteractionPersistIdsBySession.set(sessionId, claimed);
    }
    if (claimed.has(persistId)) return false;
    claimed.add(persistId);
    return true;
  }

  function onInteractionResolved(
    sessionId: string,
    persistId: string | undefined,
    kind: 'ask_user_question' | 'plan_review',
    request: { requestId?: unknown; questions?: unknown; delivery?: unknown; plan?: unknown; planFilePath?: unknown },
    decision: Record<string, unknown>,
    replyClientId?: string,
    planCancellationSource?: import('./maker-ipc/sessionExecutionActions').PlanDecisionSource,
  ): void {
    if (!persistId) return;
    const requestId = typeof request.requestId === 'string' ? request.requestId : '';
    if (!requestId) return;
    if (kind === 'ask_user_question') forgetPendingAsyncQuestion(sessionId, requestId);
    if (!claimInteractionPersistId(sessionId, persistId)) return;
    const acceptedAt = Date.now();

    if (kind === 'ask_user_question') {
      const answers = (decision.answers as Record<string, string> | undefined) ?? {};
      const skippedKeys = normalizeAskSkippedKeys(decision.skippedKeys);
      const answeredBy = normalizeAskQuestionResponder(decision.answeredBy);
      const rawImages = Array.isArray(decision.attachments) ? decision.attachments : [];
      const cancelled = isAskUserDecisionCancelled(decision);
      const images = cancelled
        ? []
        : rawImages.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') return [];
            const item = entry as Record<string, unknown>;
            const url = typeof item.url === 'string' && item.url ? item.url : '';
            const mimeType = typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : '';
            if (!url || !mimeType) return [];
            const originalName = typeof item.originalName === 'string' && item.originalName
              ? item.originalName
              : typeof item.name === 'string' && item.name
                ? item.name
                : undefined;
            const annotationSourceUrl = typeof item.annotationSourceUrl === 'string' && item.annotationSourceUrl
              ? item.annotationSourceUrl
              : undefined;
            const annotationMarks = annotationSourceUrl ? readPersistedAnnotationMarks(item) : null;
            return [{
              url,
              mimeType,
              ...(originalName ? { originalName } : {}),
              ...(annotationSourceUrl && annotationMarks
                ? { annotationSourceUrl, ...persistAnnotationMarks(annotationMarks) }
                : {}),
            }];
          });
      const lines = Object.entries(answers)
        .filter(([, answer]) => typeof answer === 'string' && answer.trim())
        .map(([question, answer]) =>
          question.trim() ? `- ${question.trim()} → ${answer.trim()}` : `- ${answer.trim()}`,
        );
      enqueueWrite(sessionId, `ask_user_resolved:${sessionId}:${persistId}`, async (ownerScope) => {
        const updated = await updateDbMessageContent(
          sessionId,
          persistId,
          {
            requestId,
            questions: request.questions ?? [],
            status: cancelled ? 'cancelled' : 'answered',
            ...(request.delivery === 'async' ? { delivery: 'async' } : {}),
            ...(cancelled && typeof decision.withdrawalReason === 'string' ? { withdrawalReason: decision.withdrawalReason } : {}),
            answers,
            ...(!cancelled && skippedKeys?.length ? { skippedKeys } : {}),
            ...(!cancelled && answeredBy ? { answeredBy } : {}),
            ...(images.length ? { images } : {}),
          },
          {
            acceptedAt,
            text: cancelled || !lines.length ? '' : `Clarifications:\n${lines.join('\n')}`,
            ...(!cancelled && replyClientId ? { replyClientId } : {}),
          },
        );
        if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
      });
      return;
    }

    const behavior = decision.behavior === 'allow' ? 'allow' : 'deny';
    const dismissed = behavior === 'deny' && decision.dismissed === true;
    const status = behavior === 'allow' ? 'approved' : dismissed ? 'cancelled' : 'revised';
    const plan =
      typeof decision.editedPlan === 'string'
        ? decision.editedPlan
        : typeof request.plan === 'string'
          ? request.plan
          : '';
    const planFilePath = typeof request.planFilePath === 'string' ? request.planFilePath : '';
    const feedback =
      behavior === 'deny' && !dismissed ? ((decision.reason as string | undefined) ?? null) : null;
    enqueueWrite(sessionId, `plan_review_resolved:${sessionId}:${persistId}`, async (ownerScope) => {
      const updated = await updateDbMessageContent(
        sessionId,
        persistId,
        {
          requestId,
          plan,
          planFilePath,
          status,
          feedback,
        },
        {
          acceptedAt,
          text:
            behavior === 'allow'
              ? plan.trim()
                ? `Approved plan:\n${plan.trim()}`
                : ''
              : dismissed
                ? ''
                : (feedback ?? ''),
          ...(planCancellationSource ? { planCancellationSource } : {}),
        },
      );
      if (updated) broadcastMessageRow(sessionId, updated, ownerScope);
    });
  }

  function reconcileAsyncQuestionNotPending(sessionId: string, requestId: string): void {
    if (!sessionId || !requestId) return;
    const entries = pendingAsyncQuestionPersistIdsBySession.get(sessionId);
    const entry = entries?.get(requestId);
    if (!entry) {
      const reconcileInDb = deps.reconcilePendingAsyncQuestionInDb;
      if (!reconcileInDb) return;
      const acceptedAt = Date.now();
      enqueueWrite(sessionId, `ask_user_not_pending:${sessionId}:${requestId}`, async (ownerScope) => {
        const updated = await reconcileInDb(sessionId, requestId, acceptedAt);
        for (const row of updated) broadcastMessageRow(sessionId, row, ownerScope);
      });
      return;
    }
    forgetPendingAsyncQuestion(sessionId, requestId);
    onInteractionResolved(sessionId, entry.persistId, 'ask_user_question', entry.request, {
      answers: {},
      dismissed: true,
    });
  }

  function flushOrphanToolResults(sessionId: string, agentMeta: AgentMeta | null): void {
    const idMap = getOrCreateSessionMap(toolResultIdByToolUseId, sessionId);
    const contentMap = getOrCreateSessionMap(toolResultContentByClientId, sessionId);
    const meta = toolResultMeta(sessionId, agentMeta);
    const persistOrphan = (
      toolUseId: string,
      text: string,
      createdAt: number,
      explicitIsError?: boolean,
      hasOutput = false,
    ): void => {
      const persistId = createId();
      idMap.set(toolUseId, persistId);
      releaseToolUseInputOnResult(sessionId, [toolUseId]);
      const capped = persistableToolResultContent(sessionId, text);
      storeToolResultContent(contentMap, persistId, text, capped, explicitIsError, hasOutput);
      enqueueVisibleDbMessage(`tool_result_orphan:${sessionId}:${persistId}`, sessionId, {
        clientId: persistId,
        role: 'tool_result',
        content: capped,
        toolUseId,
        agentMeta: toolResultAgentMeta(meta, explicitIsError),
        createdAt: clampAfterToolUse(sessionId, toolUseId, createdAt),
      });
      notePersistedMessage(sessionId, 'tool_result', persistId, agentMeta);
    };

    const pending = pendingFullTextByToolUseId.get(sessionId);
    if (pending && pending.size > 0) {
      for (const [toolUseId, fullText] of pending) {
        persistOrphan(toolUseId, fullText.text, fullText.createdAt, fullText.isError, fullText.hasOutput);
      }
      pending.clear();
    }

    const known = knownToolUseIdsBySession.get(sessionId);
    const infoMap = toolUseInfoBySession.get(sessionId);
    if (known && infoMap) {
      for (const toolUseId of known) {
        if (idMap.has(toolUseId)) continue;
        const info = infoMap.get(toolUseId);
        if (!info) continue;
        if (
          !info.toolName.startsWith('mcp__lizi_art__') &&
          !info.toolName.startsWith('mcp__lizi_mivo__')
        ) {
          continue;
        }
        const reclaimed = takeMediaToolResult(info.input);
        if (reclaimed !== null) {
          log.info('media tool_result reclaimed via fallback pool (echo lost)', {
            sessionId,
            toolUseId,
            toolName: info.toolName,
          });
          persistOrphan(toolUseId, reclaimed, Date.now());
        }
      }
    }
  }

  function releaseUnfinalizedThinkingSnapshots(sessionId: string): void {
    const blocks = historyThinkingBlocks.get(sessionId);
    if (!blocks) return;
    const finals = historyThinkingFinalBlocks.get(sessionId);
    for (const [blockId, entry] of [...blocks]) {
      if (finals?.get(blockId) === entry) continue;
      blocks.delete(blockId);
    }
    if (blocks.size === 0 && historyThinkingBlocks.get(sessionId) === blocks) {
      historyThinkingBlocks.delete(sessionId);
      historyThinkingFinalBlocks.delete(sessionId);
      historyThinkingOwners.delete(sessionId);
    }
  }

  function resetTurnPersistState(sessionId: string): void {
    resetAssistantStreams(sessionId, true);
    pendingSamplingItems.delete(sessionId);
    releaseUnfinalizedThinkingSnapshots(sessionId);
    toolResultIdByToolUseId.delete(sessionId);
    pendingFullTextByToolUseId.delete(sessionId);
    toolResultContentByClientId.delete(sessionId);
    knownToolUseIdsBySession.delete(sessionId);
    toolUseCreatedAtBySession.delete(sessionId);
    toolUseInfoBySession.delete(sessionId);
    pendingPiToolUseRowsBySession.delete(sessionId);
    updatableToolUsePersistIdBySession.delete(sessionId);
    lastAgentMetaBySession.delete(sessionId);
    _turnStartedAtBySession.delete(sessionId);
    _turnAttemptTokenBySession.delete(sessionId);
    _turnDedupIdBySession.delete(sessionId);
    lastTopLevelAssistantPersistIdBySession.delete(sessionId);
    clearPluginProgressState(sessionId);
  }

  function onStandaloneTextEvent(
    sessionId: string,
    text: string,
    agentMeta: Pick<AgentMeta, 'botPrivateReply'> | null = null,
  ): string | undefined {
    if (!text.trim()) return undefined;
    const persistId = createId();
    enqueueVisibleDbMessage(`standalone_text:${sessionId}:${persistId}`, sessionId, {
      clientId: persistId,
      role: 'assistant',
      content: text,
      agentMeta,
      createdAt: Date.now(),
    });
    return persistId;
  }

  function onEngineUserMessage(sessionId: string, { text, receivedAt, sourcePlugin }: UserMessageEventData): void {
    const persistId = createId();
    enqueueVisibleDbMessage(`engine_user_message:${sessionId}:${persistId}`, sessionId, {
      clientId: persistId,
      role: 'user',
      content: { text, images: [], files: [] },
      agentMeta: { sourcePlugin, engineReported: true },
      createdAt: Math.max(receivedAt, lastStreamRowAtBySession.get(sessionId) ?? 0),
    });
  }

  const persistedCompactBoundaryIdsBySession = new Map<string, Set<string>>();

  function normalizeCompactBoundaryData(
    raw: unknown,
  ): NonNullable<AgentMeta['compactBoundary']> {
    const data = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
    const trigger: 'manual' | 'auto' = data.trigger === 'manual' ? 'manual' : 'auto';
    const boundaryId = typeof data.boundaryId === 'string' && data.boundaryId.trim()
      ? data.boundaryId.trim()
      : undefined;
    const preTokens = typeof data.preTokens === 'number' && Number.isFinite(data.preTokens) && data.preTokens >= 0
      ? data.preTokens
      : undefined;
    const postTokens = typeof data.postTokens === 'number' && Number.isFinite(data.postTokens) && data.postTokens >= 0
      ? data.postTokens
      : undefined;
    const contextWindow = typeof data.contextWindow === 'number' && Number.isFinite(data.contextWindow) && data.contextWindow > 0
      ? data.contextWindow
      : undefined;
    const durationMs = typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) && data.durationMs >= 0
      ? data.durationMs
      : undefined;
    return {
      trigger,
      ...(boundaryId !== undefined ? { boundaryId } : {}),
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  function onCompactBoundaryEvent(
    sessionId: string,
    rawData: unknown,
    agentMeta: AgentMeta | null = null,
    scope: 'turn' | 'background' = 'turn',
  ): string {
    const normalized = normalizeCompactBoundaryData(rawData);
    const compactBoundary: NonNullable<AgentMeta['compactBoundary']> = {
      ...normalized,
      ...(scope === 'background' ? { turnScope: 'background' as const } : {}),
    };
    const persistId = compactBoundary.boundaryId
      ? `compact:${compactBoundary.boundaryId}`
      : `compact:${createId()}`;
    if (compactBoundary.boundaryId) {
      let seen = persistedCompactBoundaryIdsBySession.get(sessionId);
      if (seen?.has(persistId)) return persistId;
      if (!seen) {
        seen = new Set();
        persistedCompactBoundaryIdsBySession.set(sessionId, seen);
      }
      seen.add(persistId);
    }
    const compactMeta: AgentMeta = {
      ...(agentMeta?.parentUuid ? { parentUuid: agentMeta.parentUuid } : {}),
      compactBoundary,
    };
    enqueueVisibleDbMessage(`compact_boundary:${sessionId}:${persistId}`, sessionId, {
      clientId: persistId,
      role: 'assistant',
      content: '',
      agentMeta: compactMeta,
      createdAt: Math.max(Date.now(), lastStreamRowAtBySession.get(sessionId) ?? 0),
    });
    return persistId;
  }

  function onAssistantTextEvent(
    sessionId: string,
    data: {
      text?: unknown;
      isFinal?: unknown;
      isFullText?: unknown;
      agentMessageId?: unknown;
      phase?: string;
      runtimeRecovery?: boolean;
    },
    agentMeta: AgentMeta | null,
    turnScope?: 'turn' | 'background',
    pluginProgressInputId?: string,
  ): string | undefined {
    const stream = assistantStream(sessionId, agentMeta);
    if (
      getSessionDbAgentKind(sessionId) === 'codex' &&
      !assistantParent(agentMeta) &&
      turnScope !== 'background' &&
      typeof data.agentMessageId === 'string'
    ) {
      const itemId = data.agentMessageId;
      let pending = pendingSamplingItems.get(sessionId);
      const accepted = stream.itemPersistIds?.has(itemId) && !pending?.has(itemId);
      if (!accepted) {
        if (!pending) {
          pending = new Set();
          pendingSamplingItems.set(sessionId, pending);
        }
        pending.add(itemId);
      }
    }
    const persistId = assembleAssistantTextEvent(sessionId, stream, data, agentMeta, turnScope, pluginProgressInputId);
    if (persistId && typeof data.agentMessageId === 'string' && turnScope !== 'background') {
      stream.itemPersistIds ??= new Map();
      stream.itemPersistIds.set(data.agentMessageId, persistId);
    }
    return persistId;
  }

  function assembleAssistantTextEvent(
    sessionId: string,
    stream: AssistantStream,
    data: {
      text?: unknown;
      isFinal?: unknown;
      isFullText?: unknown;
      agentMessageId?: unknown;
      phase?: string;
      runtimeRecovery?: boolean;
    },
    agentMeta: AgentMeta | null,
    turnScope?: 'turn' | 'background',
    pluginProgressInputId?: string,
  ): string | undefined {
    if (typeof data.phase === 'string' || data.runtimeRecovery === true) {
      agentMeta = {
        ...agentMeta,
        assistantPhase: data.runtimeRecovery === true ? 'commentary' : (data.phase as string),
      };
    }
    const rawText = typeof data.text === 'string' ? data.text : '';
    const isFinal = data.isFinal === true;
    const isFullText = data.isFullText === true;
    const agentMessageId =
      typeof data.agentMessageId === 'string' && data.agentMessageId
        ? data.agentMessageId
        : undefined;

    const activeBlock = stream.block;
    const linkedPersistId =
      agentMessageId && turnScope !== 'background'
        ? stream.itemPersistIds?.get(agentMessageId)
        : undefined;
    const visible = isFinal ? stripInternalWebCitations(rawText) : '';
    if (isFinal && isFullText && linkedPersistId && activeBlock?.persistId === linkedPersistId && !visible) {
      const ownerScope = captureOwnerScope();
      activeBlock.text = '';
      flushAssistantBlockInternal(sessionId, stream, null);
      broadcastMessageDeleted({ sessionId, clientId: linkedPersistId, clientIds: [linkedPersistId] }, ownerScope);
      return linkedPersistId;
    }
    if (isFinal && isFullText && linkedPersistId && activeBlock?.persistId !== linkedPersistId) {
      const clearBoundary = clearBoundaryBySession.get(sessionId);
      const isCurrentBoundary = () => clearBoundaryBySession.get(sessionId) === clearBoundary;
      enqueueWrite(sessionId, `assistant_item_final:${sessionId}:${linkedPersistId}`, async (ownerScope) => {
        if (!isCurrentBoundary()) return;
        if (!visible) {
          const discarded = await discardPersistedAssistantMessage(
            sessionId,
            linkedPersistId,
            () => isCurrentBoundary() && isOwnerScopeCurrent(ownerScope),
          );
          if (discarded && isCurrentBoundary() && isOwnerScopeCurrent(ownerScope)) {
            broadcastMessageDeleted(
              { sessionId, clientId: linkedPersistId, clientIds: [linkedPersistId] },
              ownerScope,
            );
          }
          return;
        }
        const updated = await updateDbMessageContent(
          sessionId,
          linkedPersistId,
          visible,
          undefined,
          {
            isCurrent: () => isCurrentBoundary() && isOwnerScopeCurrent(ownerScope),
          },
        );
        if (!isCurrentBoundary() || !isOwnerScopeCurrent(ownerScope)) return;
        if (updated) {
          broadcastMessageRow(sessionId, updated, ownerScope);
        }
        if (agentMeta) {
          const patched = await patchMessageAgentMetaWithResult(sessionId, linkedPersistId, {
            ...agentMeta,
          });
          if (patched && isCurrentBoundary()) {
            await broadcastMessageAgentMetaUpdate(sessionId, linkedPersistId, ownerScope);
          }
        }
      });
      if (!visible && lastTopLevelAssistantPersistIdBySession.get(sessionId) === linkedPersistId) {
        lastTopLevelAssistantPersistIdBySession.delete(sessionId);
      }
      if (!visible && lastAssistantPersistIdBySession.get(sessionId) === linkedPersistId) {
        lastAssistantPersistIdBySession.delete(sessionId);
      }
      if (!visible && pendingPluginProgressBySession.get(sessionId)?.persistId === linkedPersistId) {
        pendingPluginProgressBySession.delete(sessionId);
      }
      return linkedPersistId;
    }
    if (isFinal) {
      const lateFinalCandidate = stream.sealed;
      if (
        lateFinalCandidate &&
        visible.length > 0 &&
        matchesSealedAssistantIdentity(lateFinalCandidate, agentMeta, agentMessageId) &&
        (isFullText ||
          visible === lateFinalCandidate.text ||
          visible.startsWith(lateFinalCandidate.text))
      ) {
        const contentChanged = visible !== lateFinalCandidate.text;
        if (contentChanged) {
          const clearBoundary = clearBoundaryBySession.get(sessionId);
          const isCurrentBoundary = () => clearBoundaryBySession.get(sessionId) === clearBoundary;
          enqueueWrite(
            sessionId,
            `assistant_late_final:${sessionId}:${lateFinalCandidate.persistId}`,
            async (ownerScope) => {
              if (!isCurrentBoundary()) return;
              const updated = await updateDbMessageContent(
                sessionId,
                lateFinalCandidate.persistId,
                visible,
                undefined,
                { isCurrent: () => isCurrentBoundary() && isOwnerScopeCurrent(ownerScope) },
              );
              if (updated && isCurrentBoundary() && isOwnerScopeCurrent(ownerScope)) {
                lateFinalCandidate.text = visible;
                broadcastMessageRow(sessionId, updated, ownerScope);
              }
            },
          );
        }
        return lateFinalCandidate.persistId;
      }
    }

    if (
      activeBlock?.agentMessageId &&
      agentMessageId &&
      activeBlock.agentMessageId !== agentMessageId
    ) {
      flushAssistantBlockInternal(sessionId, stream, null);
    }

    if (isFinal) {
      const block = stream.block;
      if (block) {
        const acceptedLongerPrefix =
          rawText.length > block.text.length && rawText.startsWith(block.text);
        const finalBelongsToBlock = isFullText || rawText === block.text || acceptedLongerPrefix;
        if (isFullText || acceptedLongerPrefix) {
          block.text = rawText;
        }
        if (finalBelongsToBlock) {
          stampBlockAfterTurnStart(sessionId, block, turnScope);
          notePluginProgressCandidate(sessionId, block.persistId, pluginProgressInputId, false, visible);
        }
        if (agentMeta && (finalBelongsToBlock || agentMeta.pluginProgressInputId ||
          pendingPluginProgressBySession.get(sessionId)?.persistId !== block.persistId)) {
          block.agentMeta = agentMeta;
        }
        return block.persistId;
      }
      const boundaryFlushed = stream.boundary;
      const lastPersisted = stream.last;
      const atInteractionBoundary =
        lastPersisted?.role === 'ask_user' || lastPersisted?.role === 'plan_review';
      if (
        boundaryFlushed &&
        visible &&
        atInteractionBoundary &&
        (!agentMessageId || boundaryFlushed.agentMessageId === agentMessageId) &&
        (boundaryFlushed.text === visible || isFullText)
      ) {
        if (isFullText && boundaryFlushed.text !== visible) {
          const clearBoundary = clearBoundaryBySession.get(sessionId);
          const isCurrentBoundary = () => clearBoundaryBySession.get(sessionId) === clearBoundary;
          enqueueWrite(
            sessionId,
            `boundary_flushed_content:${sessionId}:${boundaryFlushed.persistId}`,
            async (ownerScope) => {
              const updated = await updateDbMessageContent(
                sessionId,
                boundaryFlushed.persistId,
                visible,
                undefined,
                { isCurrent: () => isCurrentBoundary() && isOwnerScopeCurrent(ownerScope) },
              );
              if (updated && isCurrentBoundary() && isOwnerScopeCurrent(ownerScope)) {
                boundaryFlushed.text = visible;
                broadcastMessageRow(sessionId, updated, ownerScope);
              }
            },
          );
        }
        if (agentMeta) {
          enqueueWrite(
            sessionId,
            `boundary_flushed_meta:${sessionId}:${boundaryFlushed.persistId}`,
            async (ownerScope) => {
              const patched = await patchMessageAgentMetaWithResult(
                sessionId,
                boundaryFlushed.persistId,
                { ...agentMeta },
              );
              if (patched) {
                await broadcastMessageAgentMetaUpdate(
                  sessionId,
                  boundaryFlushed.persistId,
                  ownerScope,
                );
              }
            },
          );
        }
        return boundaryFlushed.persistId;
      }
      if (visible) {
        const last = stream.last;
        if (
          last &&
          last.role === 'assistant' &&
          last.text === visible &&
          (!agentMessageId || last.agentMessageId === agentMessageId)
        ) {
          return last.persistId;
        }
        const persistId = createId();
        enqueuePersistAssistant(
          sessionId,
          persistId,
          visible,
          agentMeta,
          Date.now(),
          agentMessageId,
        );
        notePluginProgressCandidate(sessionId, persistId, pluginProgressInputId, true, visible);
        return persistId;
      }
      return undefined;
    }

    let block = stream.block;
    if (!block) {
      stream.boundary = undefined;
      block = {
        persistId: createId(),
        text: rawText,
        agentMessageId,
        agentMeta,
        createdAt: Date.now(),
      };
      stream.block = block;
    } else {
      block.text += rawText;
      stampBlockAfterTurnStart(sessionId, block, turnScope);
      if (agentMeta) block.agentMeta = agentMeta;
    }
    notePluginProgressCandidate(sessionId, block.persistId, pluginProgressInputId, false, rawText);
    return block.persistId;
  }

  function* assistantStreamsWithMainLast(streams: Map<string, AssistantStream>) {
    const main = streams.get(MAIN_ASSISTANT);
    for (const stream of streams.values()) {
      if (stream !== main) yield stream;
    }
    if (main) yield main;
  }

  function flushAssistantBlock(
    sessionId: string,
    agentMetaFallback: AgentMeta | null = null,
    scope: 'session' | 'stream' = 'session',
  ): void {
    const streams = assistantStreams.get(sessionId);
    if (!streams) return;
    if (scope === 'stream') {
      const stream = streams.get(assistantParent(agentMetaFallback));
      if (stream) flushAssistantBlockInternal(sessionId, stream, agentMetaFallback);
      return;
    }
    for (const stream of assistantStreamsWithMainLast(streams)) {
      flushAssistantBlockInternal(sessionId, stream, agentMetaFallback);
    }
  }

  function flushAssistantBlockInternal(
    sessionId: string,
    stream: AssistantStream,
    agentMetaFallback: AgentMeta | null,
  ):
    | {
        persistId: string;
        text: string;
        agentMessageId?: string;
        agentMeta: AgentMeta | null;
      }
    | undefined {
    const block = stream.block;
    if (!block) return undefined;
    stream.block = undefined;
    const visible = stripInternalWebCitations(block.text);
    if (!visible) {
      if (pendingPluginProgressBySession.get(sessionId)?.persistId === block.persistId) {
        pendingPluginProgressBySession.delete(sessionId);
      }
      if (block.agentMessageId) {
        const links = stream.itemPersistIds;
        if (links?.get(block.agentMessageId) === block.persistId)
          links.delete(block.agentMessageId);
      }
      return undefined;
    }
    const pendingCandidate = pendingPluginProgressBySession.get(sessionId);
    const candidateInputId = block.pluginProgressInputId ??
      (pendingCandidate?.persistId === block.persistId ? pendingCandidate.inputId : undefined);
    const fallback = agentMetaFallback ?? lastAgentMetaBySession.get(sessionId) ?? null;
    const incompatibleFallback = assistantParent(fallback) !== assistantParent(block.agentMeta) ||
      candidateInputId && (fallback?.parentUuid || fallback?.botPrivateReply ||
      fallback?.botTaskCoordination || fallback?.pluginProgressInputId ||
      (fallback?.replyToClientId && fallback.replyToClientId !== candidateInputId));
    const baseMeta = block.agentMeta ?? (incompatibleFallback ? null : fallback);
    const meta = block.pluginProgressInputId
      ? { ...baseMeta, pluginProgressInputId: block.pluginProgressInputId }
      : baseMeta;
    enqueuePersistAssistant(
      sessionId,
      block.persistId,
      visible,
      meta,
      block.createdAt,
      block.agentMessageId,
    );
    if (pendingCandidate?.persistId === block.persistId) {
      if (
        meta?.pluginProgressInputId ||
        meta?.parentUuid ||
        meta?.botPrivateReply ||
        meta?.botTaskCoordination
      ) {
        pendingPluginProgressBySession.delete(sessionId);
      } else {
        pendingCandidate.persisted = true;
      }
    }
    stream.boundary = {
      persistId: block.persistId,
      text: visible,
      ...(block.agentMessageId ? { agentMessageId: block.agentMessageId } : {}),
    };
    return {
      persistId: block.persistId,
      text: visible,
      ...(block.agentMessageId ? { agentMessageId: block.agentMessageId } : {}),
      agentMeta: meta,
    };
  }

  function sealAssistantBlockForLateFinal(
    sessionId: string,
    agentMetaFallback: AgentMeta | null = null,
  ): void {
    const streams = assistantStreams.get(sessionId);
    if (!streams) return;
    for (const stream of assistantStreamsWithMainLast(streams)) {
      const flushed = flushAssistantBlockInternal(sessionId, stream, agentMetaFallback);
      if (!flushed) continue;
      const requestId = flushed.agentMeta?.requestId;
      const uuid = flushed.agentMeta?.uuid;
      stream.sealed = requestId || uuid ? {
        persistId: flushed.persistId,
        text: flushed.text,
        agentMessageId: flushed.agentMessageId,
        requestId,
        uuid,
      } : undefined;
    }
  }

  async function latestMessageCreatedAt(sessionId: string): Promise<number | undefined> {
    try {
      const [row] = await getDbClient()
        .drizzle.select({ createdAt: messagesTable.createdAt })
        .from(messagesTable)
        .where(eq(messagesTable.sessionId, sessionId))
        .orderBy(desc(messagesTable.createdAt))
        .limit(1);
      return row?.createdAt ?? undefined;
    } catch {
      return undefined;
    }
  }

  interface RecentTurnErrorPersistClaim {
    capturedAt: number;
    persistId?: string;
  }

  const MAX_RECENT_ERROR_PERSIST_KEYS = 1024;
  const MAX_CONSUMED_TURN_ERROR_IDS = 1024;
  const _recentErrorPersistKeys = new Map<string, RecentTurnErrorPersistClaim>();
  const DEDUP_WINDOW_MS_MESSAGE = 300;
  function setRecentErrorPersistKey(dedupKey: string, claim: RecentTurnErrorPersistClaim): void {
    _recentErrorPersistKeys.delete(dedupKey);
    _recentErrorPersistKeys.set(dedupKey, claim);
    while (_recentErrorPersistKeys.size > MAX_RECENT_ERROR_PERSIST_KEYS) {
      const oldest = _recentErrorPersistKeys.keys().next().value;
      if (oldest === undefined) break;
      _recentErrorPersistKeys.delete(oldest);
    }
  }

  interface TurnErrorPersistWaiter {
    promise: Promise<void>;
    resolve: () => void;
  }

  const _turnErrorPersistWaiters = new Map<string, TurnErrorPersistWaiter>();
  const _reservedTurnErrorPersistIds = new Set<string>();
  const _consumedTurnErrorPersistIds = new Set<string>();

  function turnErrorPersistKey(sessionId: string, persistId: string): string {
    return `${sessionId}:${persistId}`;
  }

  function createTurnErrorWaiter(sessionId: string, persistId: string): void {
    const key = turnErrorPersistKey(sessionId, persistId);
    if (_turnErrorPersistWaiters.has(key)) return;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    _turnErrorPersistWaiters.set(key, { promise, resolve });
  }

  function resolveTurnErrorWaiter(sessionId: string, persistId: string): void {
    const key = turnErrorPersistKey(sessionId, persistId);
    const waiter = _turnErrorPersistWaiters.get(key);
    if (!waiter) return;
    waiter.resolve();
    _turnErrorPersistWaiters.delete(key);
  }

  function dropSessionTurnErrorReservations(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of [..._reservedTurnErrorPersistIds]) {
      if (!key.startsWith(prefix)) continue;
      _reservedTurnErrorPersistIds.delete(key);
      resolveTurnErrorWaiter(sessionId, key.slice(prefix.length));
    }
    for (const key of [..._consumedTurnErrorPersistIds]) {
      if (!_turnErrorPersistWaiters.has(key) && key.startsWith(prefix)) {
        _consumedTurnErrorPersistIds.delete(key);
      }
    }
  }

  function turnErrorDedupKey(
    sessionId: string,
    message: string,
    agentMeta: AgentMeta | null,
  ): { dedupKey: string; hasTurnIdentity: boolean } {
    const turnDedupId =
      _turnDedupIdBySession.get(sessionId) ?? _savedTurnDedupIdForDeferred.get(sessionId) ?? null;
    const turnId = agentMeta?.requestId ?? agentMeta?.uuid ?? null;
    const messageKey = message.slice(0, 100);
    return {
      dedupKey: `${sessionId}:${turnId ?? (turnDedupId ? `turn:${turnDedupId}:${messageKey}` : `message:${messageKey}`)}`,
      hasTurnIdentity: turnId !== null || turnDedupId !== null,
    };
  }

  function claimTurnErrorDedup(
    sessionId: string,
    message: string,
    agentMeta: AgentMeta | null,
    capturedAt: number,
  ): boolean {
    const { dedupKey, hasTurnIdentity } = turnErrorDedupKey(sessionId, message, agentMeta);
    const last = _recentErrorPersistKeys.get(dedupKey);
    if (
      last !== undefined &&
      (hasTurnIdentity || capturedAt - last.capturedAt < DEDUP_WINDOW_MS_MESSAGE)
    ) {
      return false;
    }
    setRecentErrorPersistKey(dedupKey, { capturedAt });
    return true;
  }

  function rememberTurnErrorPersistId(
    sessionId: string,
    message: string,
    agentMeta: AgentMeta | null,
    persistId: string,
  ): void {
    const { dedupKey } = turnErrorDedupKey(sessionId, message, agentMeta);
    const last = _recentErrorPersistKeys.get(dedupKey);
    if (last) {
      last.persistId = persistId;
      return;
    }
    setRecentErrorPersistKey(dedupKey, { capturedAt: Date.now(), persistId });
  }

  function lookupTurnErrorPersistId(
    sessionId: string,
    message: string,
    agentMeta: AgentMeta | null,
  ): string | undefined {
    const { dedupKey } = turnErrorDedupKey(sessionId, message, agentMeta);
    return _recentErrorPersistKeys.get(dedupKey)?.persistId;
  }

  function reserveTurnErrorPersistId(
    sessionId: string,
    data:
      | {
          message?: unknown;
          reason?: unknown;
          sdkError?: unknown;
          toolLoop?: unknown;
          outputLimit?: unknown;
          reconnectHandoff?: unknown;
        }
      | null
      | undefined,
    agentMeta: AgentMeta | null = null,
  ): string | undefined {
    const message = typeof data?.message === 'string' ? redactSensitiveText(data.message) : '';
    if (!message) return undefined;
    if (!claimTurnErrorDedup(sessionId, message, agentMeta, Date.now())) return undefined;
    const persistId = createId();
    rememberTurnErrorPersistId(sessionId, message, agentMeta, persistId);
    _reservedTurnErrorPersistIds.add(turnErrorPersistKey(sessionId, persistId));
    createTurnErrorWaiter(sessionId, persistId);
    return persistId;
  }

  function releaseReservedTurnErrorPersistId(sessionId: string, persistId: string): void {
    const key = turnErrorPersistKey(sessionId, persistId);
    _reservedTurnErrorPersistIds.delete(key);
    _consumedTurnErrorPersistIds.delete(key);
    _consumedTurnErrorPersistIds.add(key);
    while (_consumedTurnErrorPersistIds.size > MAX_CONSUMED_TURN_ERROR_IDS) {
      const oldest = _consumedTurnErrorPersistIds.values().next().value;
      if (oldest === undefined) break;
      _consumedTurnErrorPersistIds.delete(oldest);
    }
    resolveTurnErrorWaiter(sessionId, persistId);
  }

  function whenTurnErrorPersisted(sessionId: string, persistId: string): Promise<void> {
    const waiter = _turnErrorPersistWaiters.get(turnErrorPersistKey(sessionId, persistId));
    if (!waiter) return Promise.resolve();
    return waiter.promise;
  }

  function onTurnErrorEvent(
    sessionId: string,
    data: TurnErrorData | null | undefined,
    agentMeta: AgentMeta | null = null,
    reservedPersistId?: string,
  ): string | undefined {
    return persistTurnError(sessionId, data, agentMeta, { reservedPersistId });
  }

  function recordStartupError(sessionId: string, message: string, requestId: string, category?: { source: string; reason: string }): void {
    persistTurnError(sessionId, { message }, { requestId }, { standalone: true, category });
  }

  function persistTurnError(
    sessionId: string,
    data: TurnErrorData | null | undefined,
    agentMeta: AgentMeta | null,
    { reservedPersistId, standalone = false, category }: { reservedPersistId?: string; standalone?: boolean; category?: { source: string; reason: string } },
  ): string | undefined {
    const message = typeof data?.message === 'string' ? redactSensitiveText(data.message) : '';
    if (!message) return undefined;
    const capturedAt = Date.now();
    const recordedTurnStartedAt =
      _turnStartedAtBySession.get(sessionId) ?? _savedTurnStartedAtForDeferred.get(sessionId);
    const turnStartedAtSnapshot = standalone ? capturedAt : recordedTurnStartedAt ?? capturedAt;

    let persistId: string;
    if (reservedPersistId) {
      const key = turnErrorPersistKey(sessionId, reservedPersistId);
      if (_consumedTurnErrorPersistIds.has(key) || !_reservedTurnErrorPersistIds.has(key)) {
        return reservedPersistId;
      }
      _reservedTurnErrorPersistIds.delete(key);
      _consumedTurnErrorPersistIds.add(key);
      persistId = reservedPersistId;
    } else {
      if (!claimTurnErrorDedup(sessionId, message, agentMeta, capturedAt)) {
        return lookupTurnErrorPersistId(sessionId, message, agentMeta);
      }
      persistId = createId();
      rememberTurnErrorPersistId(sessionId, message, agentMeta, persistId);
      _consumedTurnErrorPersistIds.add(turnErrorPersistKey(sessionId, persistId));
      createTurnErrorWaiter(sessionId, persistId);
    }

    const blockCreatedAt = standalone ? undefined : mainAssistantStream(sessionId)?.block?.createdAt;
    if (!standalone) flushAssistantBlock(sessionId, agentMeta);
    enqueueTurnErrorRow(sessionId, persistId, {
      content: { ...buildTurnErrorContent(sessionId, data, message), ...category },
      errorInstanceId: typeof data?.errorInstanceId === 'string' ? data.errorInstanceId : undefined,
      agentMeta: agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null,
      agentKind: getSessionDbAgentKind(sessionId) ?? undefined,
      orderedAt: capturedAt,
      turnStartedAt: turnStartedAtSnapshot,
      blockCreatedAt,
      standalone,
    });
    if (!standalone) notePersistedMessage(sessionId, 'error', persistId);
    return persistId;
  }

  function buildTurnErrorContent(
    sessionId: string,
    data: TurnErrorData | null | undefined,
    message: string,
  ): Record<string, unknown> {
    const content: Record<string, unknown> = { message };
    if (typeof data?.reason === 'string' && data.reason) content.reason = data.reason;
    if (data?.reason === ACP_ACTION_REQUIRED_REASON) {
      content.actionRequired = readAcpActionRequiredDetails(data.actionRequired);
    }
    if (typeof data?.sdkError === 'string' && data.sdkError) {
      content.sdkError = redactSensitiveText(data.sdkError);
    }
    if (data?.reason === 'codex_reconnect_stalled' && (data.reconnectHandoff === 'disabled' || data.reconnectHandoff === 'exhausted')) {
      content.reconnectHandoff = data.reconnectHandoff;
    }
    const stop = data && readModelGroupRecoveryStop(recoveryStopForError(data));
    if (stop) content.modelGroupRecoveryStop = stop;
    Object.assign(content, snapshotTurnStallDiagnostics(data));
    const toolLoop = parseToolLoopErrorDetails(data?.toolLoop);
    const outputLimit = parseOutputLimitDetails(data?.outputLimit);
    if (toolLoop) content.toolLoop = toolLoop satisfies ToolLoopErrorDetails;
    if (outputLimit) content.outputLimit = outputLimit satisfies OutputLimitDetails;
    if (data?.reason === 'acp-usage-limit') {
      return { ...content, ...readAcpUsageLimitAttribution(data) };
    }
    const providerIdAtError = getSessionProvider(sessionId);
    if (providerIdAtError) content.providerId = providerIdAtError;
    return content;
  }

  function enqueueTurnErrorRow(
    sessionId: string,
    persistId: string,
    row: {
      content: Record<string, unknown>;
      agentMeta: AgentMeta | null;
      agentKind: 'cc' | 'codex' | 'pi' | 'acp' | undefined;
      orderedAt: number;
      occurredAt?: number;
      errorInstanceId?: string;
      turnStartedAt: number;
      blockCreatedAt?: number;
      standalone?: boolean;
    },
  ): void {
    if (row.errorInstanceId && !row.standalone) {
      deps.onTurnErrorQueued?.(sessionId, persistId, row.errorInstanceId);
    }
    const {
      content,
      agentMeta: meta,
      agentKind: dbAgentKindSnapshot,
      orderedAt,
      turnStartedAt,
      blockCreatedAt,
    } = row;
    enqueueTurnErrorWrite(sessionId, persistId, async (ownerScope) => {
      const rawLatestTs =
        blockCreatedAt != null ? blockCreatedAt : await latestMessageCreatedAt(sessionId);
      const latestTs = rawLatestTs != null ? Math.min(rawLatestTs, orderedAt) : orderedAt;
      const clearBoundary = clearBoundaryBySession.get(sessionId);
      const createdAt =
        clearBoundary != null && turnStartedAt <= clearBoundary
          ? Math.min(latestTs + 1, clearBoundary)
          : latestTs + 1;
      await createDbMessage(
        sessionId,
        {
          clientId: persistId,
          role: 'error',
          content: { ...content, occurredAtMs: row.occurredAt ?? orderedAt },
          agentMeta: meta,
          agentKind: dbAgentKindSnapshot,
          createdAt,
        },
        { shouldBroadcast: () => row.standalone === true && isOwnerScopeCurrent(ownerScope) },
      );
      if (row.standalone || !isOwnerScopeCurrent(ownerScope)) return;
      if (row.errorInstanceId) deps.onErrorPersisted(sessionId, persistId, ownerScope, row.errorInstanceId);
      else deps.onErrorPersisted(sessionId, persistId, ownerScope);
    });
  }

  function captureDeferredTurnError(
    sessionId: string,
    data: TurnErrorData | null | undefined,
    agentMeta: AgentMeta | null = null,
  ): DeferredTurnErrorRow | null {
    const message = typeof data?.message === 'string' ? redactSensitiveText(data.message) : '';
    if (!message) return null;
    const occurredAt = Date.now();
    return {
      content: buildTurnErrorContent(sessionId, data, message),
      agentMeta: agentMeta ?? lastAgentMetaBySession.get(sessionId) ?? null,
      agentKind: getSessionDbAgentKind(sessionId) ?? undefined,
      turnStartedAt:
        _turnStartedAtBySession.get(sessionId) ??
        _savedTurnStartedAtForDeferred.get(sessionId) ??
        occurredAt,
      occurredAt,
    };
  }

  function persistDeferredTurnError(sessionId: string, row: DeferredTurnErrorRow): string {
    const persistId = createId();
    enqueueTurnErrorRow(sessionId, persistId, {
      content: row.content,
      agentMeta: row.agentMeta,
      agentKind: row.agentKind,
      orderedAt: Math.min(row.occurredAt, Date.now()),
      occurredAt: row.occurredAt,
      turnStartedAt: row.turnStartedAt,
    });
    return persistId;
  }

  function clearCodexPlanRowsForSession(sessionId: string): void {
    settledAcpPlanKeysBySession.delete(sessionId);
    codexPlanRowByTurnToolUseId.delete(sessionId);
  }

  function clearSessionPersistState(sessionId: string): void {
    lastStreamRowAtBySession.delete(sessionId);
    samplingRuntimeIds.delete(sessionId);
    assistantStreams.delete(sessionId);
    pendingSamplingItems.delete(sessionId);
    clearSessionThinkingSnapshots(sessionId);
    clearCodexPlanRowsForSession(sessionId);
    backgroundTurnPersistStatesBySession.delete(sessionId);
    lastAgentMetaBySession.delete(sessionId);
    knownToolUseIdsBySession.delete(sessionId);
    toolUseCreatedAtBySession.delete(sessionId);
    toolUseInfoBySession.delete(sessionId);
    pendingPiToolUseRowsBySession.delete(sessionId);
    updatableToolUsePersistIdBySession.delete(sessionId);
    clearAgentTaskPersistState(sessionId);
    clearHostMcpPresentationReceipts(sessionId);
    toolResultIdByToolUseId.delete(sessionId);
    pendingFullTextByToolUseId.delete(sessionId);
    toolResultContentByClientId.delete(sessionId);
    lastAssistantPersistIdBySession.delete(sessionId);
    lastTopLevelAssistantPersistIdBySession.delete(sessionId);
    clearPluginProgressState(sessionId);
    lastAssistantTranscriptUuidBySession.delete(sessionId);
    finalizedInteractionPersistIdsBySession.delete(sessionId);
    pendingAsyncQuestionPersistIdsBySession.delete(sessionId);
    persistedCompactBoundaryIdsBySession.delete(sessionId);
    dbAgentKindBySession.delete(sessionId);
    _turnStartedAtBySession.delete(sessionId);
    _turnAttemptTokenBySession.delete(sessionId);
    _turnDedupIdBySession.delete(sessionId);
    _savedTurnStartedAtForDeferred.delete(sessionId);
    _savedTurnDedupIdForDeferred.delete(sessionId);
    for (const key of _recentErrorPersistKeys.keys()) {
      if (key.startsWith(`${sessionId}:`)) _recentErrorPersistKeys.delete(key);
    }
    dropSessionTurnErrorReservations(sessionId);
  }
  return {
    retryFailedWrites,
    hasFailedWrites: () => failedWrites.length > 0,
    redactToolInputForUntrustedBoundary,
    getAssistantSamplingRuntimeId,
    getPendingAssistantSamplingItemIds,
    flushAssistantSamplingMetadata,
    onAssistantSamplingAccepted,
    onAssistantAttemptFailure,
    clearSessionThinkingSnapshots,
    getSessionThinkingSnapshots,
    getSessionTextSnapshot,
    noteSessionClearBoundary,
    backgroundTurnPredatesSessionClear,
    noteSessionAgentKind,
    getSessionDbAgentKind,
    noteTurnStarted,
    saveTurnStartedAtForDeferred,
    noteAgentMeta,
    getLastAssistantTranscriptUuid,
    setLastAssistantTranscriptUuid,
    consumeLastAssistantPersistId,
    consumeLastTopLevelAssistantPersistId,
    markAssistantTurnCompleted,
    markAssistantTurnFailed,
    markSilentHandoffCompleted,
    isSuccessfulCodexDoneEventData,
    markAutoResumeOutcome,
    markTurnTriggersSilenced,
    enqueueDurableWrite,
    drainPersistQueue,
    getHistoryToolName,
    onAgentTaskUpdateEvent,
    preserveTurnPersistStateForBackground,
    onToolUseEvent,
    persistAcpPlanTerminal,
    markPiToolResultsUnconfirmed,
    persistCodexPlanOnDone,
    persistCodexPlanOnTerminalError,
    prepareSyntheticToolEventForBroadcast,
    onThinkingEvent,
    onToolResultEvent,
    persistToolProcessMedia,
    onToolResultFullEvent,
    onInteractionMessage,
    onInteractionResolved,
    reconcileAsyncQuestionNotPending,
    pendingAsyncQuestionPersistId,
    flushOrphanToolResults,
    resetTurnPersistState,
    onStandaloneTextEvent,
    onEngineUserMessage,
    onCompactBoundaryEvent,
    onAssistantTextEvent,
    promotePluginProgress,
    flushAssistantBlock,
    sealAssistantBlockForLateFinal,
    reserveTurnErrorPersistId,
    releaseReservedTurnErrorPersistId,
    whenTurnErrorPersisted,
    onTurnErrorEvent,
    recordStartupError,
    captureDeferredTurnError,
    persistDeferredTurnError,
    clearCodexPlanRowsForSession,
    clearSessionPersistState,
  };
}
