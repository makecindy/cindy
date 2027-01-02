import type { ChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import { i18n } from '@/i18n';
import { humanizeOutboxFailureError } from '@/device-link/remoteStatus';
import { isDurableOutboxHandedOff, type DurableOutboxRecord } from '@/session/durableOutbox';
import type { MobileSessionReference } from '@/session/sessionReferences';
import type { RemoteSerializedAttachment } from '@/session/types';
import { isInFlightDeviceLinkError } from '@cindy/device-link';
import type { AgentInputReference } from '@cindy/maker-shared/agent-input-projection';
import {
  composerDocumentFromSerializedMessage,
  normalizeComposerDocument,
  type ComposerDocument,
  type ComposerNode,
} from '@/session/composerDocument';
import {
  joinChatQuoteTextSegments,
  parseChatQuoteSegments,
  stripChatQuoteMarkerLines,
  type ChatQuote,
} from '@cindy/maker-shared/chat-quotes';

export function createOutboxClientId(): string {
  const cryptoWithUuid = globalThis.crypto as Crypto | undefined;
  if (typeof cryptoWithUuid?.randomUUID === 'function') return cryptoWithUuid.randomUUID();
  return `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface MobileOutboxConnectionState {
  relayOnline: boolean;
  targetAvailable: boolean | null;
  deviceUnresponsive: boolean;
  autoRecoveringError: boolean;
  syncInProgress: boolean;
}

export function shouldHoldOutboxDispatchForConnection(
  state: MobileOutboxConnectionState,
): boolean {
  return !state.relayOnline
    || state.targetAvailable === false
    || state.deviceUnresponsive
    || state.autoRecoveringError
    || state.syncInProgress;
}

function canReachOutboxTarget(connection: MobileOutboxConnectionState): boolean {
  return connection.relayOnline
    && connection.targetAvailable !== false
    && !connection.deviceUnresponsive
    && !connection.autoRecoveringError;
}

export function hasActiveOutboxHandoff(
  records: readonly Pick<
    DurableOutboxRecord,
    'deviceId' | 'item' | 'state' | 'error' | 'cancelRequested' | 'suspended' | 'retrySafe' | 'historyConfirmed' | 'cleanupOutcome'
  >[],
  target: { deviceId: string; sessionId: string },
  connection: MobileOutboxConnectionState,
  settledClientIds: ReadonlySet<string> | (() => ReadonlySet<string>),
): boolean {
  if (!canReachOutboxTarget(connection)) return false;
  const group = taskOutboxGroup(records, target);
  let settled: ReadonlySet<string> | undefined;
  for (const record of group) {
    if (!isDurableOutboxHandedOff(record) || record.cancelRequested) continue;
    settled ??= typeof settledClientIds === 'function' ? settledClientIds() : settledClientIds;
    if (!settled.has(record.item.clientId)) return true;
  }
  return isOutboxHeadLeaving(group);
}

type OutboxHandoffRecord = Parameters<typeof hasActiveOutboxHandoff>[0][number];

function isOutboxHeadLeaving(group: readonly OutboxHandoffRecord[]): boolean {
  const head = group.find((record) => !isDurableOutboxHandedOff(record));
  return !!head
    && (head.state === 'queued' || head.state === 'sending')
    && !head.error
    && !head.cancelRequested
    && !head.suspended;
}

function taskOutboxGroup<T extends OutboxHandoffRecord>(
  records: readonly T[],
  target: { deviceId: string; sessionId: string },
): T[] {
  return records.filter((record) => record.deviceId === target.deviceId
    && record.item.sessionId === target.sessionId
    && record.cleanupOutcome === undefined);
}

export function isOutboxMessageLeaving(
  records: readonly OutboxHandoffRecord[],
  target: { deviceId: string; sessionId: string },
  connection: MobileOutboxConnectionState,
): boolean {
  return canReachOutboxTarget(connection) && isOutboxHeadLeaving(taskOutboxGroup(records, target));
}

export function unacknowledgedOutboxClientIds(
  records: readonly OutboxHandoffRecord[],
  target: { deviceId: string; sessionId: string },
): string[] {
  return taskOutboxGroup(records, target)
    .filter((record) => !isDurableOutboxHandedOff(record) && record.state !== 'failed'
      && !record.cancelRequested && !record.suspended)
    .map((record) => record.item.clientId);
}

export function isSafelyUnsentOutboxEnqueueError(error: unknown): boolean {
  if (isInFlightDeviceLinkError(error)) return false;
  const code = (error as { code?: unknown } | null)?.code;
  if (
    code === 'NOT_CONNECTED'
    || code === 'BACKPRESSURE'
    || code === 'LINK_NOT_OPEN'
    || code === 'DEVICE_OFFLINE'
    || code === 'DEVICE_UNRESPONSIVE'
  ) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('[NOT_CONNECTED]')
    || message.includes('[DEVICE_LINK_NOT_CONNECTED]')
    || message.includes('[BACKPRESSURE]')
    || message.includes('[LINK_NOT_OPEN]')
    || message.includes('[DEVICE_OFFLINE]')
    || message.includes('[DEVICE_UNRESPONSIVE]');
}

export type MobileOutboxPhase =
  | 'uploading'
  | 'dispatching'
  | 'failed';

export interface MobileOutboxItem {
  clientId: string;
  sessionId: string;
  text: string;
  quotesEncoded: boolean;
  sessionRefs?: MobileSessionReference[];
  agentReferences: AgentInputReference[];
  pastedTextRanges: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges: Array<{ start: number; end: number }>;
  replyQuote?: ChatReplyQuote;
  permissionModeAtSend: string;
  planModeAtSend?: boolean;
  voiceDictation?: true;
  attachmentSlots: ReadonlyArray<RemoteSerializedAttachment | null>;
  slotMeta: ReadonlyArray<{ kind: 'image' | 'file'; previewUri: string | null; name?: string }>;
  slotByLocalId: Readonly<Record<string, number>>;
  waitingIds: readonly string[];
  failedIds: readonly string[];
  failedUploadSlot?: number;
  enqueueError: string | null;
  phase: MobileOutboxPhase;
}

export interface MobileOutboxThumb {
  key: string;
  uri: string | null;
  ossRef: string | null;
  previewRef?: string;
  uploading: boolean;
  failed?: boolean;
}

export interface MobileOutboxDisplayItem {
  savingLocally?: boolean;
  maintenanceDraft?: import('./durableOutbox').DurableOutboxRecord;
  deliveryAccepted?: boolean;
  waitingForPrevious?: boolean;
  historyConfirmation?: import('./durableOutbox').OutboxHistoryConfirmation;
  historyAnchor?: import('./durableOutbox').DurableHistoryAnchor;
  timelineAnchor?: import('./durableOutbox').DurableOutboxTimelineAnchor;
  clientId: string;
  text: string;
  quotesEncoded: boolean;
  pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges?: Array<{ start: number; end: number }>;
  replyQuote?: ChatReplyQuote;
  attachmentCount: number;
  uploadedCount: number;
  uploadKey?: string;
  thumbnails: MobileOutboxThumb[];
  fileCount: number;
  fileNames?: string[];
  failed: boolean;
  dispatching?: boolean;
  pendingDelivery?: boolean;
  sentAt?: number;
  canCancel?: boolean;
  hideFailureNotice?: boolean;
  errorText: string | null;
}

export interface MobileOutboxDraftRecovery {
  visibleText: string;
  encodedBody: string;
  quotes: ChatQuote[];
  document: ComposerDocument;
}

export interface MobileOutboxExistingDraft {
  visibleText: string;
  encodedBody: string;
  quotes: readonly ChatQuote[];
  document?: ComposerDocument;
}

export function buildOutboxItem(input: {
  clientId: string;
  sessionId: string;
  text: string;
  quotesEncoded?: boolean;
  sessionRefs?: readonly MobileSessionReference[];
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges?: Array<{ start: number; end: number }>;
  replyQuote?: ChatReplyQuote;
  permissionModeAtSend: string;
  planModeAtSend?: boolean;
  voiceDictation?: boolean;
  attachmentOrder?: readonly number[];
  readyAttachments: readonly RemoteSerializedAttachment[];
  readyPreviews?: ReadonlyArray<string | null>;
  claimedUploads: ReadonlyArray<{
    localId: string;
    failed: boolean;
    kind?: 'image' | 'file';
    previewUri?: string;
    name?: string;
  }>;
}): MobileOutboxItem {
  const slots: Array<RemoteSerializedAttachment | null> = [...input.readyAttachments];
  const slotMeta: Array<{ kind: 'image' | 'file'; previewUri: string | null; name?: string }> =
    input.readyAttachments.map((attachment, index) => ({
      kind: attachment.category === 'image' ? 'image' : 'file',
      name: attachment.name,
      previewUri: input.readyPreviews?.[index] ?? null,
    }));
  const slotByLocalId: Record<string, number> = {};
  const waitingIds: string[] = [];
  const failedIds: string[] = [];
  for (const upload of input.claimedUploads) {
    slotByLocalId[upload.localId] = slots.length;
    slots.push(null);
    slotMeta.push({ kind: upload.kind ?? 'image', previewUri: upload.previewUri ?? null, name: upload.name });
    if (upload.failed) failedIds.push(upload.localId);
    else waitingIds.push(upload.localId);
  }
  if (input.attachmentOrder) {
    const originalSlots = [...slots], originalMeta = [...slotMeta];
    input.attachmentOrder.forEach((original, position) => {
      slots[position] = originalSlots[original]; slotMeta[position] = originalMeta[original];
    });
    for (const localId of Object.keys(slotByLocalId)) {
      slotByLocalId[localId] = input.attachmentOrder.indexOf(slotByLocalId[localId]);
    }
  }
  return {
    clientId: input.clientId,
    sessionId: input.sessionId,
    text: input.text,
    quotesEncoded: input.quotesEncoded === true,
    ...(input.sessionRefs && input.sessionRefs.length > 0
      ? { sessionRefs: [...input.sessionRefs] }
      : {}),
    agentReferences: input.agentReferences ?? [],
    pastedTextRanges: input.pastedTextRanges ?? [],
    slashCommandRanges: input.slashCommandRanges ?? [],
    ...(input.replyQuote ? { replyQuote: input.replyQuote } : {}),
    permissionModeAtSend: input.permissionModeAtSend,
    ...(input.planModeAtSend !== undefined ? { planModeAtSend: input.planModeAtSend } : {}),
    ...(input.voiceDictation === true ? { voiceDictation: true as const } : {}),
    attachmentSlots: slots,
    slotMeta,
    slotByLocalId,
    waitingIds,
    failedIds,
    enqueueError: null,
    phase: failedIds.length > 0 ? 'failed' : 'uploading',
  };
}

export type MobileRecoverableDraftItem = Pick<
  MobileOutboxItem,
  'text' | 'quotesEncoded' | 'pastedTextRanges' | 'slashCommandRanges' | 'agentReferences'
>;

export function recoverOutboxItemsToComposerDraft(
  items: readonly MobileRecoverableDraftItem[],
  existingDraft?: MobileOutboxExistingDraft | null,
): MobileOutboxDraftRecovery {
  const visibleParts: string[] = [];
  const encodedParts: string[] = [];
  const quotes: ChatQuote[] = [];
  const documents: ComposerDocument[] = [];

  for (const item of items) {
    const encodedText = item.text.trim();
    if (!encodedText) continue;
    encodedParts.push(encodedText);
    documents.push(composerDocumentFromSerializedMessage(encodedText, {
      quotesEncoded: item.quotesEncoded,
      pastedTextRanges: item.pastedTextRanges,
      slashCommandRanges: item.slashCommandRanges,
      agentReferences: item.agentReferences,
    }));
    if (!item.quotesEncoded) {
      visibleParts.push(encodedText);
      continue;
    }

    const segments = parseChatQuoteSegments(encodedText);
    const itemQuotes = segments.flatMap((segment) => (
      segment.kind === 'quote' ? [segment.quote] : []
    ));
    quotes.push(...itemQuotes);
    const visibleText = (
      itemQuotes.length > 0
        ? joinChatQuoteTextSegments(segments)
        : stripChatQuoteMarkerLines(encodedText)
    ).trim();
    if (visibleText) visibleParts.push(visibleText);
  }

  const normalizedExistingVisibleText = existingDraft?.visibleText.trim() ?? '';
  const normalizedExistingEncodedBody = existingDraft?.encodedBody.trim() ?? '';
  if (normalizedExistingVisibleText) {
    visibleParts.push(normalizedExistingVisibleText);
  }
  if (normalizedExistingEncodedBody) {
    encodedParts.push(normalizedExistingEncodedBody);
  }
  quotes.push(...(existingDraft?.quotes ?? []));
  if (existingDraft?.document) {
    documents.push(existingDraft.document);
  } else if (normalizedExistingEncodedBody) {
    documents.push(composerDocumentFromSerializedMessage(normalizedExistingEncodedBody, {
      quotesEncoded: (existingDraft?.quotes.length ?? 0) > 0,
    }));
  }

  const nodes: ComposerNode[] = [];
  documents.forEach((document, index) => {
    const previous = nodes.at(-1);
    const first = document.nodes[0];
    if (index > 0 && previous?.type !== 'quote' && first?.type !== 'quote') {
      nodes.push({ type: 'text', text: '\n\n' });
    }
    nodes.push(...document.nodes);
  });

  return {
    visibleText: visibleParts.join('\n\n'),
    encodedBody: encodedParts.join('\n\n'),
    quotes,
    document: normalizeComposerDocument({ version: 1, nodes }),
  };
}

export function outboxItemWithUpload(
  item: MobileOutboxItem,
  localId: string,
  attachment: RemoteSerializedAttachment,
): MobileOutboxItem {
  const slot = item.slotByLocalId[localId];
  if (slot === undefined) return item;
  const attachmentSlots = item.attachmentSlots.map((existing, index) => (
    index === slot ? attachment : existing
  ));
  const waitingIds = item.waitingIds.filter((id) => id !== localId);
  const failedIds = item.failedIds.filter((id) => id !== localId);
  return {
    ...item,
    attachmentSlots,
    waitingIds,
    failedIds,
    phase: item.phase === 'failed' && failedIds.length === 0 && item.enqueueError === null
      ? 'uploading'
      : item.phase,
  };
}

export function outboxItemWithUploadFailure(item: MobileOutboxItem, localId: string): MobileOutboxItem {
  if (item.slotByLocalId[localId] === undefined) return item;
  if (item.failedIds.includes(localId)) return item;
  return {
    ...item,
    waitingIds: item.waitingIds.filter((id) => id !== localId),
    failedIds: [...item.failedIds, localId],
    phase: 'failed',
  };
}

export function outboxItemRetrying(item: MobileOutboxItem): MobileOutboxItem {
  return {
    ...item,
    waitingIds: [...item.waitingIds, ...item.failedIds],
    failedIds: [],
    enqueueError: null,
    phase: 'uploading',
  };
}

export function outboxItemWaitingForConnection(item: MobileOutboxItem): MobileOutboxItem {
  return { ...item, enqueueError: null, phase: 'uploading' };
}

export function outboxItemWithEnqueueFailure(item: MobileOutboxItem, error: string): MobileOutboxItem {
  return { ...item, enqueueError: error, phase: 'failed' };
}

export function outboxItemReady(item: MobileOutboxItem): boolean {
  return item.phase === 'uploading' && item.waitingIds.length === 0 && item.failedIds.length === 0;
}

export function outboxItemAttachments(item: MobileOutboxItem): RemoteSerializedAttachment[] {
  const out: RemoteSerializedAttachment[] = [];
  for (const slot of item.attachmentSlots) {
    if (slot) out.push(slot);
  }
  return out;
}

export function outboxDisplayItem(item: MobileOutboxItem): MobileOutboxDisplayItem {
  const attachmentCount = item.attachmentSlots.length;
  const uploadedCount = item.attachmentSlots.filter((slot) => slot !== null).length;
  const thumbnails: MobileOutboxThumb[] = [];
  let fileCount = 0;
  const fileNames: string[] = [];
  const failedSlots = new Set(item.failedIds.map((localId) => item.slotByLocalId[localId]));
  const failed = item.phase === 'failed';
  if (failed && item.failedUploadSlot !== undefined) failedSlots.add(item.failedUploadSlot);
  item.attachmentSlots.forEach((slot, index) => {
    const meta = item.slotMeta[index];
    if (meta?.kind !== 'image') {
      fileCount += 1;
      fileNames.push(slot?.name ?? meta?.name ?? i18n.t('message.queue.attachmentMessage'));
      return;
    }
    thumbnails.push({
      key: `${item.clientId}-slot-${index}`,
      uri: meta.previewUri,
      ossRef: slot ? (slot.url ?? slot.path) : null,
      uploading: slot === null && !failed,
      ...(slot === null && failedSlots.has(index) ? { failed: true } : {}),
    });
  });
  return {
    clientId: item.clientId,
    text: item.text,
    quotesEncoded: item.quotesEncoded,
    pastedTextRanges: item.pastedTextRanges,
    slashCommandRanges: item.slashCommandRanges,
    ...(item.replyQuote ? { replyQuote: item.replyQuote } : {}),
    attachmentCount,
    uploadedCount,
    thumbnails,
    fileCount,
    fileNames,
    failed: item.phase === 'failed',
    ...(item.phase === 'dispatching' ? { dispatching: true } : {}),
    errorText: item.phase !== 'failed'
      ? null
      : (item.enqueueError
        ? (humanizeOutboxFailureError(item.enqueueError) ?? item.enqueueError)
        : (item.failedIds.length > 0 ? i18n.t('session.row.attachmentUploadFailed') : null)),
  };
}

export function replaceOutboxItem(
  items: readonly MobileOutboxItem[],
  next: MobileOutboxItem,
): readonly MobileOutboxItem[] {
  const index = items.findIndex((item) => item.clientId === next.clientId);
  if (index < 0) return items;
  const out = [...items];
  out[index] = next;
  return out;
}

export function outboxWithUploadResult(
  items: readonly MobileOutboxItem[],
  localId: string,
  result: { attachment: RemoteSerializedAttachment } | { failed: true },
): readonly MobileOutboxItem[] {
  for (const item of items) {
    if (item.slotByLocalId[localId] === undefined) continue;
    const next = 'failed' in result
      ? outboxItemWithUploadFailure(item, localId)
      : outboxItemWithUpload(item, localId, result.attachment);
    return next === item ? items : replaceOutboxItem(items, next);
  }
  return items;
}

export function outboxOwnsUpload(items: readonly MobileOutboxItem[], localId: string): boolean {
  return items.some((item) => item.slotByLocalId[localId] !== undefined);
}
