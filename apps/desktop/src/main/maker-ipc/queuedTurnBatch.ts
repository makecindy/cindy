import { isDeepStrictEqual } from 'node:util';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import type { AgentInputMakerMessage, AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { HOST_ONLY_AGENT_PREFIX } from '../../shared/agentInputQueue.js';
import { isOrcaCollaborationMessage } from './orcaQueueNote.js';
import { queuedAppMessageGuard } from '../mcp-apps/message.js';
import type { AgentInputSendOpts } from './agent-input-coordinator.js';
import { TASK_ACTION_INPUT_GUARD } from './taskActionAuthorization.js';

/** Main-only persistence descriptors for additional rows in the same native send. */
export const QUEUED_TURN_BATCH = Symbol('queued turn batch');
/** Mutable host-local evidence survives launcher wrappers that may fail after
 * the vendor dispatch begins. It is never serialized as a SendOption. */
export const QUEUED_TURN_BATCH_ATTEMPT = Symbol('queued turn batch attempt');
export interface QueuedTurnBatchAttempt { handedToVendor: boolean; accepted: boolean }
export const QUEUE_BATCH_MAX_ITEMS = 8;
export const QUEUE_BATCH_MAX_CHARS = 32_000;
export const QUEUE_BATCH_SEPARATOR = '\n\n---\n\n';
const workerHeader = (count: number) => `[Auto-bridged batch: ${count} worker reports]\n\n`;

/** A turn has one source and one authority. Do not generalize unknown or independently
 * routed sources into this batch. Human input and legacy compacted rows dispatch unchanged. */
export function queuedTurnBatchSource(item: AgentInputQueuedMessage): string | null {
  if (item.origin?.kind !== 'orca') return null;
  if (item.sourcePlugin || item.botTaskCoordination || item.sharedTaskAuthor ||
      item.taskActionRequiresAuthorization || Object.hasOwn(item, TASK_ACTION_INPUT_GUARD) ||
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
  if (typeof receipt === 'object' && (receipt.kind !== 'delegated-continuation' || receipt.request)) return null;
  if (!isOrcaCollaborationMessage(item) || item.origin.autoBridgeBatchCount !== undefined && item.origin.autoBridgeBatchCount !== 1) return null;
  // Host-stamped worker reports share a route to the receiving Lead. Keep
  // system fallback reports separate from explicit send_to_lead reports.
  if (item.origin.autoBridge) {
    if (item.files?.length || item.mentions?.length) return null;
    try {
      const record = JSON.parse(item.persistedContent);
      if (record.orcaSource !== 'worker' || typeof record.content !== 'string') return null;
    } catch { return null; }
    return 'orca-auto-bridge';
  }
  if (!item.origin.senderSessionId) return null;
  // The dispatcher stamps the direction in persistedContent (not the user-editable
  // body or sender label). Legacy/unrecognized rows retain same-sender batching.
  try {
    const record = JSON.parse(item.persistedContent);
    if (record?.orcaSource === 'worker' && typeof record.content === 'string') return 'orca-worker-report';
  } catch { /* Legacy rows need not have a structured body. */ }
  return `orca:${item.origin.senderSessionId}`;
}

export function sameQueueBatchDispatchOptions(a: AgentInputQueuedMessage, b: AgentInputQueuedMessage): boolean {
  return a.model === b.model && a.effort === b.effort && a.permissionMode === b.permissionMode &&
    a.workingDir === b.workingDir && a.userName === b.userName &&
    a.toolsDisabled === b.toolsDisabled && a.uiLanguage === b.uiLanguage &&
    a.classicalStyle === b.classicalStyle && a.fromMobileClient === b.fromMobileClient &&
    a.fromDeviceLinkClient === b.fromDeviceLinkClient &&
    Boolean(a.orcaReportDelivery) === Boolean(b.orcaReportDelivery) &&
    isDeepStrictEqual(a.sourceDevice, b.sourceDevice) &&
    isDeepStrictEqual(a.createOpts, b.createOpts) && isDeepStrictEqual(a.vendorOptions, b.vendorOptions);
}

function batchHeader(count: number, source: string | null): string {
  if (source === 'orca-auto-bridge') return workerHeader(count);
  if (source === 'orca-worker-report') return `[${count} worker reports, in the order they were sent]\n\n`;
  return '';
}

export function queueBatchTextLength(items: readonly AgentInputQueuedMessage[], source: string): number {
  return items.reduce((sum, item) => sum + item.text.length, 0) +
    (items.length - 1) * QUEUE_BATCH_SEPARATOR.length + batchHeader(items.length, source).length;
}

/** Only the engine input is joined. Each row's replay wire, visible content and ID remain distinct. */
export function combineQueuedTurnMessages(messages: readonly AgentInputMakerMessage[], source: string | null): AgentInputMakerMessage {
  if (messages.length === 1) return messages[0]!;
  const contents = messages.map(message => typeof message === 'string' ? message : message.content);
  const header = batchHeader(messages.length, source);
  if (contents.every((content): content is string => typeof content === 'string')) {
    return { type: 'user', content: header + contents.join(QUEUE_BATCH_SEPARATOR) };
  }
  const blocks: Array<{ type: string; [key: string]: unknown }> = [];
  if (header) blocks.push({ type: 'text', text: header });
  for (const [index, content] of contents.entries()) {
    if (index > 0) blocks.push({ type: 'text', text: QUEUE_BATCH_SEPARATOR });
    if (typeof content === 'string') blocks.push({ type: 'text', text: content });
    else blocks.push(...content);
  }
  return { type: 'user', content: blocks };
}

export function queuedSendClientIds(sendOpts: AgentInputSendOpts): string[] {
  return [sendOpts.persistUserMessage?.clientId, ...(sendOpts[QUEUED_TURN_BATCH] ?? []).map(row => row.clientId)]
    .filter((id): id is string => !!id);
}

/** Only a known-undelivered batch keeps its per-row callback registrations for a retry. */
export function retainQueuedBatchCallbacks(sendOpts: AgentInputSendOpts, error?: unknown): boolean {
  if (!sendOpts[QUEUED_TURN_BATCH]?.length || sendOpts.signal?.aborted) return false;
  const attempt = sendOpts[QUEUED_TURN_BATCH_ATTEMPT];
  return !attempt?.accepted && (error === undefined || !queuedBatchDeliveryUncertain(attempt, error));
}

export function queuedBatchDeliveryUncertain(attempt: QueuedTurnBatchAttempt | undefined, error: unknown): boolean {
  const failure = error as { code?: unknown; name?: unknown } | undefined;
  if (attempt?.accepted || failure?.code === 'TURN_DISPATCH_UNCONFIRMED' || failure?.name === 'TurnDispatchUnconfirmedError') return true;
  // The adapter distinguishes a proven rejection from an unacknowledged prompt.
  if (failure?.code === 'TURN_DISPATCH_REJECTED' || failure?.name === 'TurnDispatchRejectedError') return false;
  return attempt?.handedToVendor === true;
}
