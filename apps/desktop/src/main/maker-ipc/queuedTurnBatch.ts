import { channelReplyRequestFor } from './channelTurnSignal.js';
import { isDeepStrictEqual } from 'node:util';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import type { AgentInputMakerMessage, AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import {
  HOST_ONLY_AGENT_PREFIX,
  isOrcaPeerDeliveryItem,
  isUncertainIsolatedQueueItem,
} from '../../shared/agentInputQueue.js';
import { isOrcaCollaborationMessage } from './orcaQueueNote.js';
import { queuedAppMessageGuard } from '../mcp-apps/message.js';
import type { AgentInputSendOpts } from './agent-input-coordinator.js';
import { TASK_ACTION_INPUT_GUARD } from './taskActionAuthorization.js';

export const QUEUED_TURN_BATCH = Symbol('queued turn batch');
export const QUEUED_TURN_BATCH_ATTEMPT = Symbol('queued turn batch attempt');
export interface QueuedTurnBatchAttempt { handedToVendor: boolean; accepted: boolean }
export const QUEUE_BATCH_MAX_ITEMS = 8;
export const QUEUE_BATCH_MAX_CHARS = 32_000;
export const QUEUE_BATCH_SEPARATOR = '\n\n---\n\n';
const workerHeader = (count: number) => `[Auto-bridged batch: ${count} worker reports]\n\n`;

export function queuedTurnBatchSource(item: AgentInputQueuedMessage): string | null {
  if (isUncertainIsolatedQueueItem(item)) return null;
  if (item.origin?.kind !== 'orca' && item.origin?.kind !== 'session') return null;
  if (item.sourcePlugin || item.botTaskCoordination || item.sharedTaskAuthor ||
      item.feishuGuestScope || item.channelGuestInput ||
      (item.origin.kind !== 'session' && (item.taskActionRequiresAuthorization || Object.hasOwn(item, TASK_ACTION_INPUT_GUARD))) ||
      queuedAppMessageGuard(item) || item.directSessionRecovery || item.waitingForRemoteAccount ||
      item.autoResume || item.autoResumeInfo || item.recoveryCheckpoint || item.retrySourceClientId ||
      item.supersedesUserClientId || item.originalSyntheticTrigger || item.agentOmitsTriggerPrefix ||
      item.toolsDisabled || item[HOST_ONLY_AGENT_PREFIX] ||
      item.mergedDeliveryClientIds?.length || item.orcaReportDeliveryFence ||
      item.orcaReportDelivery?.recoveryBlocked || item.orcaReportDelivery?.members ||
      item.sessionRefs?.length ||
      item.agentReferences?.length || item.trustedSessionReferenceContexts?.length ||
      item.sessionReferencesRequireTrustedSnapshot || item.contextFiles?.length ||
      item.files?.some(file => file.annotated) ||
      isHiddenPendingQueueClientId(item.clientId) ||
      /^(plugin-|bot-|question-reply:|goal-|scheduler-|hook-)/.test(item.clientId) ||
      isSyntheticTriggerText(item.text.trimStart()) || isSyntheticTriggerText(item.persistedContent.trimStart()) || item.text.trimStart().startsWith('/')) return null;
  const receipt = item.autoReviewUserText;
  if (item.origin.kind === 'session' && typeof receipt === 'string' && receipt.length > 0) return null;
  if (typeof receipt === 'object') {
    if (item.origin.kind === 'session') {
      if (receipt.kind !== 'agent-request' || (receipt.request &&
          (receipt.request.ownerVerified || receipt.request.delegatedText !== undefined ||
           typeof receipt.request.userText === 'string'))) return null;
    } else if (receipt.kind !== 'delegated-continuation' || receipt.request) return null;
  }
  if (item.origin.kind === 'orca') {
    if (item.origin.followUpEvent === true) return null;
    if (!isOrcaCollaborationMessage(item) || item.origin.autoBridgeBatchCount !== undefined && item.origin.autoBridgeBatchCount !== 1) return null;
    if (isOrcaPeerDeliveryItem(item)) {
      if (!item.origin.senderSessionId) return null;
      const peer = item.orcaPeerDelivery!;
      if (peer.messageKind === 'correction' || peer.correctsMessageId) return null;
      const epochPart = peer.linkEpoch !== undefined ? `:e:${peer.linkEpoch}` : '';
      if (peer.messageKind === 'reply' || peer.replyToMessageId) {
        if (peer.assignmentId) {
          return `orca-peer-reply:${item.origin.senderSessionId}${epochPart}:a:${peer.assignmentId}`;
        }
        if (peer.replyToMessageId) {
          return `orca-peer-reply:${item.origin.senderSessionId}${epochPart}:r:${peer.replyToMessageId}`;
        }
        return null;
      }
      if (peer.assignmentId) {
        return `orca-peer:${item.origin.senderSessionId}${epochPart}:a:${peer.assignmentId}`;
      }
      return `orca-peer:${item.origin.senderSessionId}${epochPart}`;
    }
    if (item.origin.autoBridge) {
      if (item.files?.length || item.mentions?.length) return null;
      try {
        const record = JSON.parse(item.persistedContent);
        if (record.orcaSource !== 'worker' || typeof record.content !== 'string') return null;
      } catch { return null; }
      return 'orca-auto-bridge';
    }
    if (!item.origin.senderSessionId) return null;
    try {
      const record = JSON.parse(item.persistedContent);
      if (record?.orcaSource === 'worker' && typeof record.content === 'string') return 'orca-worker-report';
    } catch { }
    return `orca:${item.origin.senderSessionId}`;
  }
  if (item.origin?.kind === 'session') {
    if (item.origin.pluginReply || item.origin.groupThread || item.origin.groupRequest ||
        !item.origin.senderSessionId) return null;
    const receipt = item.origin.dispatchReceipt ? [`receipt:${item.origin.dispatchReceipt.status ?? ''}`] : [];
    return `session:${JSON.stringify([item.origin.senderSessionId, item.origin.senderBotId ?? '', ...receipt])}`;
  }
  return null;
}

export function sameReplySource(first: unknown, second: unknown): boolean {
  const a = channelReplyRequestFor(first);
  const b = channelReplyRequestFor(second);
  return a?.sessionId === b?.sessionId && a?.clientId === b?.clientId;
}

export function sameQueueBatchDispatchOptions(a: AgentInputQueuedMessage, b: AgentInputQueuedMessage): boolean {
  return sameReplySource(a.autoReviewUserText, b.autoReviewUserText) && a.model === b.model && a.effort === b.effort && a.permissionMode === b.permissionMode &&
    a.workingDir === b.workingDir && a.userName === b.userName &&
    a.toolsDisabled === b.toolsDisabled && a.uiLanguage === b.uiLanguage &&
    a.classicalStyle === b.classicalStyle && a.fromMobileClient === b.fromMobileClient &&
    a.fromDeviceLinkClient === b.fromDeviceLinkClient &&
    Boolean(a.silent) === Boolean(b.silent) &&
    isDeepStrictEqual(a.quietArchiveOnSilentComplete, b.quietArchiveOnSilentComplete) &&
    Boolean(a.orcaReportDelivery) === Boolean(b.orcaReportDelivery) &&
    Boolean(a.orcaPeerDelivery) === Boolean(b.orcaPeerDelivery) &&
    a.orcaPeerDelivery?.linkEpoch === b.orcaPeerDelivery?.linkEpoch &&
    a.orcaPeerDelivery?.assignmentId === b.orcaPeerDelivery?.assignmentId &&
    isDeepStrictEqual(a.sourceDevice, b.sourceDevice) &&
    isDeepStrictEqual(a.createOpts, b.createOpts) && isDeepStrictEqual(a.vendorOptions, b.vendorOptions);
}

const sessionHeader = (count: number) => `[${count} queued messages, in the order they were sent]\n\n`;
const sessionMessagePrefix = (index: number, count: number) => `[Message ${index + 1} of ${count}]\n`;

function batchHeader(count: number, source: string | null): string {
  if (source === 'orca-auto-bridge') return workerHeader(count);
  if (source === 'orca-worker-report') return `[${count} worker reports, in the order they were sent]\n\n`;
  return source?.startsWith('session:') ? sessionHeader(count) : '';
}

function batchMessagePrefix(index: number, count: number, source: string | null): string {
  return source?.startsWith('session:') ? sessionMessagePrefix(index, count) : '';
}

export function queueBatchTextLength(items: readonly AgentInputQueuedMessage[], source: string): number {
  return items.reduce((sum, item, index) => sum + item.text.length +
    batchMessagePrefix(index, items.length, source).length, 0) +
    (items.length - 1) * QUEUE_BATCH_SEPARATOR.length + batchHeader(items.length, source).length;
}

export function combineQueuedTurnMessages(messages: readonly AgentInputMakerMessage[], source: string | null): AgentInputMakerMessage {
  if (messages.length === 1) return messages[0]!;
  const contents = messages.map(message => typeof message === 'string' ? message : message.content);
  const header = batchHeader(messages.length, source);
  if (contents.every((content): content is string => typeof content === 'string')) {
    return { type: 'user', content: header + contents.map((content, index) =>
      batchMessagePrefix(index, messages.length, source) + content).join(QUEUE_BATCH_SEPARATOR) };
  }
  const blocks: Array<{ type: string; [key: string]: unknown }> = [];
  if (header) blocks.push({ type: 'text', text: header });
  for (const [index, content] of contents.entries()) {
    if (index > 0) blocks.push({ type: 'text', text: QUEUE_BATCH_SEPARATOR });
    const prefix = batchMessagePrefix(index, messages.length, source);
    if (typeof content === 'string') blocks.push({ type: 'text', text: prefix + content });
    else {
      if (prefix) blocks.push({ type: 'text', text: prefix });
      blocks.push(...content);
    }
  }
  return { type: 'user', content: blocks };
}

export function queuedSendClientIds(sendOpts: AgentInputSendOpts): string[] {
  return [sendOpts.persistUserMessage?.clientId, ...(sendOpts[QUEUED_TURN_BATCH] ?? []).map(row => row.clientId)]
    .filter((id): id is string => !!id);
}

export function retainQueuedBatchCallbacks(sendOpts: AgentInputSendOpts, error?: unknown): boolean {
  if (!sendOpts[QUEUED_TURN_BATCH]?.length || sendOpts.signal?.aborted) return false;
  const attempt = sendOpts[QUEUED_TURN_BATCH_ATTEMPT];
  return !attempt?.accepted && (error === undefined || !queuedBatchDeliveryUncertain(attempt, error));
}

export function queuedBatchDeliveryUncertain(attempt: QueuedTurnBatchAttempt | undefined, error: unknown): boolean {
  const failure = error as { code?: unknown; name?: unknown } | undefined;
  if (
    attempt?.accepted
    || failure?.code === 'TURN_DISPATCH_UNCONFIRMED'
    || failure?.code === 'TURN_OUTCOME_UNKNOWN'
    || failure?.code === 'DELIVERY_UNKNOWN'
    || failure?.name === 'TurnDispatchUnconfirmedError'
  ) return true;
  if (failure?.code === 'TURN_DISPATCH_REJECTED' || failure?.name === 'TurnDispatchRejectedError') return false;
  return attempt?.handedToVendor === true;
}
