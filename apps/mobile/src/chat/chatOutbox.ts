import { beginOutboxUpload } from '@/session/outboxUploadProgress';
import { botGroupThreadShareOperationId, groupPluginMessage, resolveBotGroupSlowmodeScope, type BotGroupChatMode, type BotGroupMessageView, type BotGroupQuoteView, type BotGroupSlowmodeScope } from '@cindy/maker-shared/botGroupChat';
import {
  persistDurableUploadResult,
  type DurableOutboxRecord,
  type DurableOutboxStore,
  type DurableUpload,
  type DurableUploadPendingTransfer,
} from '@/session/durableOutbox';
import { finishDurableUploadTransfer } from '@/session/durableOutboxUpload';
import { durableOutboxUploadUri, removeOutboxFiles } from '@/session/durableOutboxFiles';
import { cancelAdoptedInFlightUploads, claimAdoptedInFlightUpload, outboxUploadAdoptionKey } from '@/session/inFlightUploadAdoption';
import { rememberLocalMessageIdentity } from '@/session/localSendMotion';
import { buildOutboxItem, outboxItemAttachments, type MobileOutboxItem } from '@/session/sessionOutbox';
import type { RemoteSerializedAttachment } from '@/session/types';
import { waitForRemoteSync } from '@/device-link/remoteSyncTask';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { ChatServerUploadOptions } from './chatServerUpload';
import { chatAccessLost, chatRateLimitDeadline, chatRejection, chatRetryWaitMs, chatThreadMetadata, isCompleteChatMessage, type ChatMember, type ChatMessage, type ChatSendInput, type createChatServerClient } from './chatServerClient';
import { recordMobileBotGroupSlowmodeLimit, recordMobileBotGroupSlowmodeSent } from '@/session/botGroupSlowmode';
import { cacheChatMessages, chatMessageCacheAuthority, peekChatMessages, type CachedChatPage } from './chatMessageCache';

const MAX_CONCURRENT_SEND_ROOMS = 4;
const MAX_CONCURRENT_CHAT_UPLOADS = 3;
const RETRY_BACKOFF_MS = [500, 1_000, 2_000, 5_000];
const ACCOUNT_COOLDOWN = Symbol('CHAT_ACCOUNT_COOLDOWN');
const RECEIPT_ALREADY_HELD = Symbol('CHAT_RECEIPT_ALREADY_HELD');
const DELIVERY_PAUSED = Symbol('CHAT_DELIVERY_PAUSED');

const pendingProjections = new WeakMap<MobileOutboxItem, Promise<void>>();

function isConfirmingRow(row: DurableOutboxRecord) {
  return !!row.chat?.messageId && row.chat.shareToMain?.state !== 'pending';
}

export type ChatPendingAction = 'retry' | 'cancel' | 'dismiss-share' | 'dismiss-receipt';

export function isChatSendCandidate(row: DurableOutboxRecord) {
  return !!row.chat && !isConfirmingRow(row) && !(row.chat.messageId && row.suspended)
    && !(row.state === 'failed' && !row.suspended && row.enqueueStarted === false && !row.chat.messageId
      && row.chat.attachmentRejected === true);
}

export function pendingChatProjection(row: DurableOutboxRecord) {
  return pendingProjections.get(row.item);
}

export async function enqueueChatMessage(
  store: DurableOutboxStore,
  accountId: string,
  roomId: string,
  input: ChatSendInput,
  after: number,
  quote?: BotGroupQuoteView,
  afterServerSequence?: string,
  retained?: { uploads: DurableUpload[]; item: MobileOutboxItem; beforePublish?: (record: DurableOutboxRecord) => void },
  slowmodeScope?: BotGroupSlowmodeScope,
): Promise<DurableOutboxRecord> {
  if (!accountId || store.getAccountId() !== accountId) throw new Error('OUTBOX_OWNER_CHANGED');
  const record: DurableOutboxRecord = {
    version: 1,
    accountId,
    deviceId: '',
    createdAt: Date.now(),
    state: 'queued',
    uploads: retained?.uploads ?? [],
    enqueueStarted: false,
    chat: {
      roomId,
      input,
      after,
      afterServerSequence,
      ...(slowmodeScope ? { slowmodeScope } : {}),
      ...(input.alsoSendToMain && input.threadRootId ? { shareToMain: { state: 'pending' as const } } : {}),
      ...(quote ? { quote } : {}),
    },
    item: retained?.item ?? buildOutboxItem({
      clientId: input.clientId,
      sessionId: roomId,
      text: input.text,
      permissionModeAtSend: 'default',
      readyAttachments: [...(input.attachments ?? [])],
      claimedUploads: [],
    }),
  };
  const beforePublish = retained?.beforePublish;
  await store.add(record, beforePublish ? () => beforePublish(record) : undefined);
  return record;
}

export async function enqueueChatShare(store: DurableOutboxStore, accountId: string, roomId: string, message: BotGroupMessageView) {
  if (!accountId || store.getAccountId() !== accountId) throw new Error('OUTBOX_OWNER_CHANGED');
  if (!message.threadRootId || message.deleted || message.kind !== 'message') throw new Error('SHARE_UNAVAILABLE');
  const clientId = `thread-share:${message.id}`;
  if (store.getSnapshot().some(row => row.chat?.roomId === roomId && (row.item.clientId === clientId || row.chat.messageId === message.id && !!row.chat.shareToMain))) return;
  try { await store.add({ version: 1, accountId, deviceId: '', createdAt: Date.now(), state: 'confirming', uploads: [], enqueueStarted: true,
    chat: { roomId, messageId: message.id, after: message.sequence, shareToMain: { state: 'pending' },
      input: { clientId, text: message.content, mentions: { all: false, botIds: [] }, threadRootId: message.threadRootId } },
    item: buildOutboxItem({ clientId, sessionId: roomId, text: message.content, permissionModeAtSend: 'default', readyAttachments: [], claimedUploads: [] }) }); }
  catch (error) {
    if (store.getAccountId() === accountId && store.getSnapshot().some(row => row.chat?.roomId === roomId && row.item.clientId === clientId)) return;
    throw error;
  }
}

export function pendingChatMessage(record: DurableOutboxRecord): BotGroupMessageView {
  const attachments: BotGroupMessageView['attachments'] = [];
  const uploads = Array.isArray(record.uploads) ? record.uploads : [];
  const slots = Array.isArray(record.item?.attachmentSlots) ? record.item.attachmentSlots : [];
  if (uploads.length > 0 && slots.length > 0) {
    const uploadBySlot = new Map(uploads.map((upload) => [upload.slot, upload]));
    for (let slot = 0; slot < slots.length; slot += 1) {
      const ready = slots[slot];
      if (ready) {
        attachments.push({
          id: ready.id,
          name: ready.name,
          size: ready.size ?? 0,
          mimeType: ready.mimeType ?? 'application/octet-stream',
          category: ready.category,
          url: null,
          path: null,
        });
        continue;
      }
      const upload = uploadBySlot.get(slot);
      if (!upload) continue;
      let previewUrl: string | null = null;
      if (upload.kind === 'image') {
        try {
          previewUrl = durableOutboxUploadUri(record, upload);
        } catch {
          previewUrl = null;
        }
      }
      attachments.push({
        id: `pending:${record.item.clientId}:${slot}`,
        name: upload.name,
        size: upload.size,
        mimeType: upload.mimeType ?? (upload.kind === 'image' ? 'image/jpeg' : 'application/octet-stream'),
        category: upload.kind === 'image' ? 'image' : 'file',
        url: previewUrl,
        path: previewUrl,
      });
    }
  } else {
    for (const attachment of record.chat!.input.attachments ?? []) {
      attachments.push({
        id: attachment.id,
        name: attachment.name,
        size: attachment.size ?? 0,
        mimeType: attachment.mimeType ?? 'application/octet-stream',
        category: attachment.category,
        url: null,
        path: null,
      });
    }
  }
  return { id: `local:${record.item.clientId}`, sequence: record.chat!.after, kind: 'message',
    authorKind: 'user', authorBotId: null, authorName: '', isSelf: true,
    ...(record.chat!.input.title ? { title: record.chat!.input.title } : {}),
    content: groupPluginMessage(record.chat!.input.text, record.chat!.input.pluginCard?.fallback),
    pluginCard: record.chat!.input.pluginCard, mentions: record.chat!.input.mentions,
    quote: record.chat!.quote, threadRootId: record.chat!.input.threadRootId,
    noticeCode: null, planId: null, files: [], attachments, createdAt: record.createdAt };
}

export async function settleChatOutbox(store: DurableOutboxStore, roomId: string, messageIds: ReadonlySet<string>, sharedReplyIds: ReadonlySet<string> = new Set()) {
  for (const row of store.getSnapshot()) {
    if (row.chat?.roomId === roomId && row.chat.messageId && messageIds.has(row.chat.messageId)
      && (!row.chat.shareToMain || row.chat.shareToMain.state === 'sent' && sharedReplyIds.has(row.chat.messageId))) {
      await store.remove(row);
      if (row.uploads.length > 0) {
        void removeOutboxFiles(row).catch(() => undefined);
      }
    }
  }
}

export async function suspendChatOutbox(store: DurableOutboxStore, roomId: string) {
  for (const initial of store.getSnapshot()) {
    if (initial.chat?.roomId !== roomId) continue;
    let row: DurableOutboxRecord | undefined = initial;
    while (row && !row.suspended) {
      try {
        await store.update(row, { state: 'failed', suspended: true, error: 'CONVERSATION_NOT_FOUND' });
        cancelAdoptedInFlightUploads(row);
        break;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'OUTBOX_STALE_WRITE') throw error;
        row = store.getSnapshot().find(candidate =>
          candidate.accountId === initial.accountId
          && candidate.deviceId === initial.deviceId
          && candidate.item.sessionId === initial.item.sessionId
          && candidate.item.clientId === initial.item.clientId);
      }
    }
  }
}

function mergePostedMessage(
  existing: readonly ChatMessage[],
  incoming: ChatMessage,
  threadRootId?: string,
): ChatMessage[] | null {
  const matches = threadRootId
    ? incoming.threadRootId === threadRootId || incoming.id === threadRootId
    : !incoming.threadRootId;
  if (!matches) return null;
  const byId = new Map<string, ChatMessage>();
  for (const message of existing) byId.set(message.id, message);
  const prev = byId.get(incoming.id);
  if (!prev || (incoming.revision ?? 0) > (prev.revision ?? 0)) {
    byId.set(incoming.id, prev ? { ...prev, ...incoming } : incoming);
  }
  return [...byId.values()].sort((a, b) => {
    const sa = BigInt(a.seq), sb = BigInt(b.seq);
    return sa > sb ? -1 : sa < sb ? 1 : 0;
  });
}

interface UnsavedReceipt {
  messageId: string;
  attempts: number;
  nextAttemptAt: number;
  saving?: Promise<DurableOutboxRecord | undefined>;
}
const unsavedReceipts = new WeakMap<MobileOutboxItem, UnsavedReceipt>();

export function hasUnsavedChatReceipt(row: DurableOutboxRecord): boolean {
  return !row.chat?.messageId && unsavedReceipts.has(row.item);
}

export function peekUnsavedChatReceiptId(row: DurableOutboxRecord): string | undefined {
  return unsavedReceipts.get(row.item)?.messageId;
}

function postedMessageFromReceipt(
  receipt: unknown,
  row: DurableOutboxRecord,
  previous: CachedChatPage | null,
): ChatMessage | null {
  if (isCompleteChatMessage(receipt)) return receipt;
  const partial = receipt as Partial<ChatMessage> | null;
  if (!partial || typeof partial !== 'object') return null;
  if (typeof partial.id !== 'string' || !partial.id) return null;
  if (typeof partial.seq !== 'string' || !/^\d{1,30}$/.test(partial.seq)) return null;
  const body = row.chat?.body;
  if (!body || !Array.isArray(body.content) || !previous?.self) return null;
  const selfMember = previous.page.snapshot.members.find(member => member.id === previous.self);
  return {
    id: partial.id,
    seq: partial.seq,
    revision: typeof partial.revision === 'number' ? partial.revision : 1,
    authorId: previous.self,
    author: {
      kind: selfMember?.kind ?? 'human',
      name: selfMember?.displayName || selfMember?.name || '',
    },
    createdAt: typeof partial.createdAt === 'string' && partial.createdAt
      ? partial.createdAt
      : new Date(row.createdAt).toISOString(),
    deleted: false,
    threadRootId: body.threadRootId ?? row.chat?.input.threadRootId ?? null,
    ...(body.title ? { title: body.title } : {}),
    mentions: body.mentions,
    ...(body.mentionAudience ? { mentionAudience: body.mentionAudience } : {}),
    content: body.content,
  };
}

function slowmodeScopeFor(row: DurableOutboxRecord, fallbackChatMode?: BotGroupChatMode | null): BotGroupSlowmodeScope {
  const stored = row.chat?.slowmodeScope;
  if (stored === 'topic_post' || stored === 'message') return stored;
  return resolveBotGroupSlowmodeScope({
    chatMode: fallbackChatMode ?? (row.chat?.input.title ? 'topic' : null),
    threadRootId: row.chat?.input.threadRootId,
  });
}

const UPPER_ERROR_CODE = /^[A-Z][A-Z0-9_]{2,64}$/;
const GENERIC_HTTP_CODE = /^HTTP_\d+$/;
const GENERIC_ERROR_CODES = new Set(['INVALID_PARAMS', 'INTERNAL']);
const REFUSED_OPERATION_CODES = new Set([
  'TOPIC_POST_FORBIDDEN',
  'THREAD_SHARE_FORBIDDEN',
  'ALL_HUMANS_MENTION_FORBIDDEN',
  'ALL_BOTS_MENTION_DISABLED',
  'TOPIC_LOCK_FORBIDDEN',
  'TOPIC_RENAME_FORBIDDEN',
  'TOPIC_LOCKED',
  'TOPIC_ROOT_DELETED',
  'QUOTE_UNAVAILABLE',
  'MENTION_UNAVAILABLE',
  'ATTACHMENT_UNAVAILABLE',
  'MEDIA_NOT_FOUND',
  'SHARE_UNAVAILABLE',
]);
const REFUSED_SEND_CODES = new Set([
  ...REFUSED_OPERATION_CODES,
  'SLOWMODE_LIMITED',
  'TOPIC_TITLE_REQUIRED',
  'ATTACHMENT_TOO_LARGE',
]);
const KNOWN_MESSAGE_ERROR_CODES = new Set([
  ...REFUSED_SEND_CODES,
  'NOT_MEMBER',
  'CONVERSATION_NOT_FOUND',
  'MESSAGE_NOT_FOUND',
]);

function isSpecificErrorCode(value: string): boolean {
  return UPPER_ERROR_CODE.test(value)
    && !GENERIC_HTTP_CODE.test(value)
    && !GENERIC_ERROR_CODES.has(value);
}

function extractErrorCodeFromMessage(message: string): string | undefined {
  const trimmed = message.trim();
  if (isSpecificErrorCode(trimmed)) return trimmed;
  let fallback: string | undefined;
  for (const match of trimmed.matchAll(/\b([A-Z][A-Z0-9_]{2,64})\b/g)) {
    const candidate = match[1];
    if (!candidate || !isSpecificErrorCode(candidate)) continue;
    if (KNOWN_MESSAGE_ERROR_CODES.has(candidate)) return candidate;
    if (!fallback && candidate.includes('_')) fallback = candidate;
  }
  return fallback;
}

export function chatErrorCode(error: unknown): string {
  if (chatRejection(error, 429, 'SLOWMODE_LIMITED')) return 'SLOWMODE_LIMITED';
  if (chatRejection(error, 409, 'TOPIC_LOCKED')) return 'TOPIC_LOCKED';
  const rawCode = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (typeof rawCode === 'string' && isSpecificErrorCode(rawCode)) return rawCode;
  if (error instanceof Error && error.message) {
    const fromMessage = extractErrorCodeFromMessage(error.message);
    if (fromMessage) return fromMessage;
  }
  if (typeof rawCode === 'string' && UPPER_ERROR_CODE.test(rawCode)) return rawCode;
  return 'CHAT_SEND_FAILED';
}

function diagnosticErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  if (error instanceof Error) {
    if (UPPER_ERROR_CODE.test(error.message)) return error.message;
    return error.name || 'Error';
  }
  return 'CHAT_SEND_FAILED';
}

function refusedOperation(error: unknown): string | undefined {
  const code = chatErrorCode(error);
  return REFUSED_OPERATION_CODES.has(code) ? code : undefined;
}

interface SendBatch {
  done: Promise<void>;
  finish(): void;
  failures: Set<string>;
  progressed: Set<object>;
  unsaved: Set<object>;
}

export function createChatOutboxDelivery(deps: {
  store: DurableOutboxStore; client: ReturnType<typeof createChatServerClient>;
  signal?: AbortSignal; current(): boolean;
  canRun(row?: DurableOutboxRecord): boolean;
  accessLost(roomId: string): Promise<void>;
  upload?: (
    roomId: string,
    upload: DurableUpload,
    fileUri: string,
    signal?: AbortSignal,
    options?: ChatServerUploadOptions,
  ) => Promise<RemoteSerializedAttachment>;
  onPosted?: (roomId: string, message: ChatMessage) => void;
  rateLimitRemainingMs?: () => number;
  respectBackoff?: boolean;
  onRetryScheduled?: (waitMs: number) => void;
}) {
  const { store, client } = deps;
  const current = (row: DurableOutboxRecord) => deps.current() && store.getAccountId() === row.accountId
    && store.getSnapshot().includes(row);
  const revoking = new Set<string>();
  const newlyShared = new WeakSet<DurableOutboxRecord>();
  const settlingReceipts = new Set<string>();
  const roomRetry = new Map<string, { attempts: number; nextRetryAt: number; uploadId?: string }>();

  const handleRoomError = async (
    row: DurableOutboxRecord,
    room: string,
    previouslyStarted: boolean,
    stage: string,
    startedAt: number,
    error: unknown,
  ): Promise<{ stale?: boolean; refused?: boolean }> => {
    if (!current(row)) return { stale: true };
    if (revoking.has(room)) return {};
    const errorCode = chatErrorCode(error);
    const lost = chatAccessLost(error) && !refusedOperation(error);
    if (lost) revoking.add(room);
    const status = (error as { status?: number })?.status;
    const isShareFailure = Boolean(row.chat?.messageId && row.chat.shareToMain && row.chat.shareToMain.state !== 'sent');
    const message = isShareFailure
      ? lost ? 'CONVERSATION_NOT_FOUND' : 'THREAD_SHARE_FAILED'
      : errorCode !== 'CHAT_SEND_FAILED'
        ? errorCode
        : error instanceof Error && error.message ? error.message : 'CHAT_SEND_FAILED';
    const refused = (status !== undefined && status >= 400 && status < 500 && ![401, 408, 429].includes(status))
      || REFUSED_SEND_CODES.has(errorCode);
    if (errorCode === 'SLOWMODE_LIMITED') {
      const details = (error as { details?: Record<string, unknown> })?.details;
      const scope = details?.scope === 'topic_post' || details?.scope === 'message'
        ? details.scope
        : slowmodeScopeFor(row, peekChatMessages(room, row.chat?.input.threadRootId)?.page.snapshot.room.chat_mode);
      const rawRetryAt = (error as { retryAt?: number })?.retryAt;
      const detailsRetryAt = typeof details?.retryAt === 'number'
        ? details.retryAt
        : typeof details?.retryAt === 'string' && Number.isFinite(Date.parse(details.retryAt))
          ? Date.parse(details.retryAt)
          : undefined;
      const retryAfterMs = typeof details?.retryAfterMs === 'number' && details.retryAfterMs > 0 ? details.retryAfterMs : undefined;
      const retryAt = detailsRetryAt ?? rawRetryAt ?? (retryAfterMs ? Date.now() + retryAfterMs : Date.now() + 5_000);
      recordMobileBotGroupSlowmodeLimit(room, scope, retryAt);
    }
    let retryWaitMs: number | undefined;
    const attempt = (roomRetry.get(room)?.attempts ?? 0) + 1;
    if (refused && stage !== 'confirm') {
      roomRetry.delete(room);
    } else if (!refused && stage !== 'confirm') {
      const now = Date.now();
      const retryAt = (error as { retryAt?: number })?.retryAt;
      const serverDeadline = chatRateLimitDeadline(error) ?? (status === 503 ? retryAt : undefined);
      retryWaitMs = Math.max(RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)]!,
        chatRetryWaitMs(serverDeadline, now), accountWaitMs());
      roomRetry.set(room, { attempts: attempt, nextRetryAt: now + retryWaitMs,
        ...(stage === 'uploads' && serverDeadline == null && status !== 429 ? { uploadId: row.item.clientId } : {}),
      });
      deps.onRetryScheduled?.(retryWaitMs);
    }
    mobileDebugLog('warn', 'network', 'chat-outbox-send-failed', {
      client: row.item.clientId.slice(-8),
      stage,
      attempt,
      ...(status !== undefined ? { status } : {}),
      code: diagnosticErrorCode(error),
      refused,
      ...(retryWaitMs !== undefined ? { retryWaitMs } : {}),
      elapsedMs: Date.now() - startedAt,
    });
    const code = (error as { code?: string })?.code ?? message;
    const operationConflict = stage === 'post' && status === 409 && code === 'OPERATION_CONFLICT';
    const attachmentRejected = stage === 'post' && row.enqueueStarted === true && !previouslyStarted
      && row.chat?.input.conversationKind === undefined && !!row.chat?.input.attachments?.length
      && (status === 400 || status === 413 || status === 422)
      && ['INVALID_PARAMS', 'INVALID_ATTACHMENT', 'ATTACHMENT_TOO_LARGE'].includes(code)
      && row.chat?.operationConflict !== true;
    try {
      await store.update(row, { state: refused ? 'failed' : 'queued', error: message,
        ...(refused && !previouslyStarted && !row.chat!.messageId
          ? { enqueueStarted: false, chat: { ...row.chat!, body: undefined, attachmentRejected: attachmentRejected || undefined,
            ...(operationConflict ? { operationConflict: true } : {}) } } : {}),
        ...(lost ? { suspended: true } : {}) });
    } catch { }
    try {
      if (lost && deps.current()) {
        try { await suspendChatOutbox(store, room); }
        finally { if (deps.current()) await deps.accessLost(room); }
      }
    } finally { if (lost) revoking.delete(room); }
    return { refused };
  };

  const writeReceipt = async (sent: DurableOutboxRecord, receipt: UnsavedReceipt): Promise<DurableOutboxRecord | undefined> => {
    let attempted: DurableOutboxRecord | undefined;
    for (;;) {
      if (store.getAccountId() !== sent.accountId) return undefined;
      const latest = store.getSnapshot().find(candidate => candidate.item === sent.item);
      if (!latest?.chat || latest.chat.messageId) {
        unsavedReceipts.delete(sent.item);
        return latest;
      }
      if (latest === attempted) throw new Error('OUTBOX_STALE_WRITE');
      attempted = latest;
      try {
        const saved = await store.update(latest, { ...(latest.suspended ? {} : { state: 'confirming', error: undefined }),
          chat: { ...latest.chat, messageId: receipt.messageId } });
        unsavedReceipts.delete(sent.item);
        return saved;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'OUTBOX_STALE_WRITE') throw error;
      }
    }
  };

  const notifyRetry = (waitMs: number) => {
    try { deps.onRetryScheduled?.(waitMs); } catch { }
  };

  const saveReceipt = async (sent: DurableOutboxRecord): Promise<DurableOutboxRecord | undefined> => {
    const receipt = unsavedReceipts.get(sent.item);
    if (!receipt) return undefined;
    receipt.saving ??= writeReceipt(sent, receipt).catch(error => {
      const retryWaitMs = RETRY_BACKOFF_MS[Math.min(receipt.attempts, RETRY_BACKOFF_MS.length - 1)]!;
      receipt.attempts += 1;
      receipt.nextAttemptAt = Date.now() + retryWaitMs;
      notifyRetry(retryWaitMs);
      mobileDebugLog('warn', 'recovery', 'chat-outbox-receipt-save-failed', {
        client: sent.item.clientId.slice(-8),
        attempt: receipt.attempts,
        code: diagnosticErrorCode(error),
        retryWaitMs,
      });
      return undefined;
    }).finally(() => { receipt.saving = undefined; });
    return receipt.saving;
  };

  const accountWaitMs = () => deps.rateLimitRemainingMs?.() ?? 0;
  const roomWaitMs = (room: string) => Math.max(accountWaitMs(),
    deps.respectBackoff ? (roomRetry.get(room)?.nextRetryAt ?? 0) - Date.now() : 0);
  const beforeRequest = () => {
    const wait = accountWaitMs();
    if (wait > 0) {
      deps.onRetryScheduled?.(wait);
      throw ACCOUNT_COOLDOWN;
    }
  };
  const sendCandidate = (row: DurableOutboxRecord, progressed: Set<object>) =>
    row.accountId === store.getAccountId() && isChatSendCandidate(row) && !progressed.has(row.item);

  const drainSendRoom = async (room: string, { failures, progressed: progressedItems, unsaved }: SendBatch): Promise<void> => {
    for (;;) {
      if (!deps.current()) return;
      if (roomWaitMs(room) > 0) return;
      const nextRow = store.getSnapshot().find(row => row.chat?.roomId === room && sendCandidate(row, progressedItems));
      if (!nextRow || nextRow.suspended || nextRow.state === 'failed' || hasUnsavedChatReceipt(nextRow) || !current(nextRow)) return;
      if (!deps.canRun(nextRow)) return;
      let row = nextRow;
      const authority = chatMessageCacheAuthority(room, row.chat!.input.threadRootId);
      let previouslyStarted = row.enqueueStarted === true;
      const guard = () => {
        if (!current(row) || !authority.current()) throw new Error('OUTBOX_OWNER_CHANGED');
        if (revoking.has(room) || client.personalList.hidden(room)) throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
        if (!deps.canRun(row)) throw DELIVERY_PAUSED;
      };
      const beforePost = () => {
        guard();
        if (hasUnsavedChatReceipt(row)) throw RECEIPT_ALREADY_HELD;
        beforeRequest();
      };
      const startedAt = Date.now();
      const queueWaitMs = Math.max(0, startedAt - row.createdAt);
      const attempt = (roomRetry.get(room)?.attempts ?? 0) + 1;
      let stage = 'syncList';
      try {
        await client.syncListState(false, { allowStaleIdentity: true, signal: deps.signal }); beforePost();
        const syncListMs = Date.now() - startedAt;
        if (row.chat!.messageId && row.chat!.shareToMain?.state === 'pending') {
          stage = 'shareToMain';
          try {
            const result = await client.shareToMain(room, row.chat!.messageId!, row.chat!.input.threadRootId!, {
              signal: deps.signal, body: row.chat!.shareToMain.body, beforePost,
              save: async body => {
                guard(); row = await store.update(row, { chat: { ...row.chat!, shareToMain: { state: 'pending', body } } }); guard();
              },
            });
            guard(); row = await store.update(row, { chat: { ...row.chat!, shareToMain: { ...row.chat!.shareToMain!, state: 'sent', messageId: result.messageId, error: undefined } } }); guard();
            roomRetry.delete(room);
            if (result.messageId === null) newlyShared.add(row);
            void confirm(true).catch(() => undefined);
          } catch (error) {
            const refused = refusedOperation(error);
            if (error === ACCOUNT_COOLDOWN || error === DELIVERY_PAUSED || !authority.current() || (chatAccessLost(error) && !refused)) throw error;
            if (!current(row)) continue;
            const code = chatErrorCode(error);
            const retryableShareRefusal = code === 'TOPIC_LOCKED' || code === 'SLOWMODE_LIMITED';
            const unavailable = (!retryableShareRefusal && !!refused) || code === 'SHARE_UNAVAILABLE' || code === 'TOPIC_ROOT_DELETED' || code === 'MESSAGE_NOT_FOUND';
            await store.update(row, { chat: { ...row.chat!, shareToMain: { ...row.chat!.shareToMain!,
              state: unavailable ? 'unavailable' : 'failed', error: unavailable ? 'SHARE_UNAVAILABLE' : 'THREAD_SHARE_FAILED' } } });
            continue;
          }
          continue;
        }
        if (row.uploads.length > 0 && !row.chat!.body) {
          const pendingUploads = row.uploads.filter((upload) => !row.item.attachmentSlots[upload.slot]);
          if (pendingUploads.length > 0) {
            if (!deps.upload) throw new Error('ATTACHMENT_UNAVAILABLE');
            stage = 'uploads';
            let nextIndex = 0;
            let firstFailure: unknown = null;
            let interrupted = false;
            let updatingRow = false;
            let writeChain: Promise<void> = Promise.resolve();
            const enqueueWrite = (op: () => Promise<void>): Promise<void> => {
              const next = writeChain.then(op, op);
              writeChain = next.catch(() => undefined);
              return next;
            };
            const controller = new AbortController();
            const abort = () => controller.abort();
            const { signal } = controller;
            const isUploadCurrent = () => !signal.aborted && deps.current() && deps.canRun(row) && authority.current()
              && (updatingRow || current(row)) && !revoking.has(room) && !client.personalList.hidden(room);
            const uploadWorker = async (): Promise<void> => {
              while (true) {
                if (firstFailure !== null) return;
                if (nextIndex >= pendingUploads.length) return;
                if (!isUploadCurrent()) {
                  interrupted = true;
                  return;
                }
                const index = nextIndex++;
                const upload = pendingUploads[index]!;
                const onPendingTransfer = async (transfer: DurableUploadPendingTransfer | null) => {
                  await enqueueWrite(async () => {
                    if (!current(row) || !authority.current() || revoking.has(room) || client.personalList.hidden(room)) {
                      throw new Error('OUTBOX_OWNER_CHANGED');
                    }
                    updatingRow = true;
                    try {
                      row = await store.update(row, {
                        uploads: row.uploads.map((entry) =>
                          entry.slot === upload.slot
                            ? { ...entry, ...(transfer ? { pendingTransfer: transfer } : { pendingTransfer: undefined }) }
                            : entry,
                        ),
                      });
                    } finally {
                      updatingRow = false;
                    }
                  });
                };
                let attachment: RemoteSerializedAttachment | undefined;
                try {
                  const key = outboxUploadAdoptionKey(row, upload.slot);
                  const adopted = claimAdoptedInFlightUpload(key);
                  if (adopted) {
                    const onAbort = () => adopted.abort();
                    if (signal.aborted) adopted.abort();
                    else signal.addEventListener('abort', onAbort, { once: true });
                    try {
                      attachment = await adopted.promise;
                    } catch (error) {
                      if (!isUploadCurrent()) throw error;
                    } finally {
                      signal.removeEventListener('abort', onAbort);
                    }
                  }
                  if (!attachment) {
                    const progress = beginOutboxUpload(key, signal);
                    attachment = await waitForRemoteSync(signal, () => deps.upload!(
                      room,
                      upload,
                      durableOutboxUploadUri(row, upload),
                      signal,
                      {
                        ...(upload.pendingTransfer?.kind === 'chat' && upload.pendingTransfer.mediaId && upload.pendingTransfer.roomId
                          ? {
                              pendingTransfer: {
                                transferId: upload.pendingTransfer.transferId,
                                kind: 'chat' as const,
                                mediaId: upload.pendingTransfer.mediaId,
                                roomId: upload.pendingTransfer.roomId,
                                mimeType: upload.pendingTransfer.mimeType,
                              },
                            }
                          : {}),
                        onPendingTransfer,
                        onProgress: progress.onProgress,
                        restartProgress: progress.restartProgress,
                      },
                    )).finally(progress.finish);
                  }
                } catch (error) {
                  if (firstFailure === null) firstFailure = error;
                  return;
                }
                const uploaded = attachment;
                await enqueueWrite(async () => {
                  if (!current(row)) {
                    if (firstFailure === null) firstFailure = new Error('OUTBOX_OWNER_CHANGED');
                    return;
                  }
                  updatingRow = true;
                  try {
                    row = await persistDurableUploadResult(row, upload.slot, uploaded, patch => store.update(row, {
                      ...patch,
                      chat: {
                        ...row.chat!,
                        input: {
                          ...row.chat!.input,
                          attachments: outboxItemAttachments(patch.item),
                        },
                      },
                    }), finishDurableUploadTransfer);
                  } catch (error) {
                    if (firstFailure === null) firstFailure = error;
                  } finally {
                    updatingRow = false;
                  }
                });
              }
            };
            const workerCount = Math.min(MAX_CONCURRENT_CHAT_UPLOADS, pendingUploads.length);
            if (deps.signal?.aborted) abort();
            else deps.signal?.addEventListener('abort', abort, { once: true });
            const unsubscribe = store.subscribe(() => {
              if (!store.getSnapshot().some(candidate => candidate.accountId === row.accountId
                && candidate.chat?.roomId === room && candidate.item.clientId === row.item.clientId
                && candidate.localSeq === row.localSeq && !candidate.suspended)) abort();
            });
            try {
              await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));
              await writeChain;
            } finally {
              unsubscribe();
              deps.signal?.removeEventListener('abort', abort);
            }
            if (firstFailure !== null) throw firstFailure;
            guard();
            if (row.uploads.some((upload) => !row.item.attachmentSlots[upload.slot])) {
              if (interrupted) continue;
              throw new Error('ATTACHMENT_UNAVAILABLE');
            }
          }
        }
        stage = 'prep';
        const prepStart = Date.now();
        let input = row.chat!.input;
        if (!row.chat!.body) {
          const slots = row.item.attachmentSlots;
          const files = input.attachments ?? [];
          if (slots.length !== files.length || slots.some((file, index) => !file?.id || file.id !== files[index]?.id)) {
            throw new Error('ATTACHMENT_UNAVAILABLE');
          }
        }
        let fetchedMembers: ChatMember[] | undefined;
        const hasMentions = input.mentions.all || input.mentions.allBots || input.mentions.botIds.length > 0;
        if (!row.chat!.body && hasMentions) {
          const [members, self] = await Promise.all([
            client.members(room, deps.signal),
            client.me({ allowStale: true, signal: deps.signal }),
          ]); guard();
          fetchedMembers = members;
          const joined = members.filter(member => member.state === 'joined');
          if (input.mentions.botIds.some(id => !joined.some(member => member.id === id))) throw new Error('MENTION_UNAVAILABLE');
          const explicit = input.conversationKind === 'direct' ? input.mentions.botIds.filter(id => id !== self) : input.mentions.botIds;
          const recipients = [...explicit, ...joined.filter(member => member.id !== self && ((input.mentions.all && member.kind === 'human') || (input.mentions.allBots && member.kind === 'bot'))).map(member => member.id)];
          input = { ...input, mentions: { ...input.mentions, botIds: [...new Set(recipients)] } };
        }
        row = await store.update(row, { state: 'sending', error: undefined,
          ...(row.chat!.body ? { enqueueStarted: true } : {}) }); guard();
        const prepMs = Date.now() - prepStart;
        stage = 'post';
        beforePost();
        const postStart = Date.now();
        const receipt = await client.send(room, input, {
          signal: deps.signal,
          members: fetchedMembers,
          beforePost,
          body: row.chat!.body,
          save: async body => {
            guard(); row = await store.update(row, { chat: { ...row.chat!, body }, enqueueStarted: true }); guard();
          },
        });
        previouslyStarted = true;
        const receiptId = receipt && typeof receipt.id === 'string' ? receipt.id : '';
        if (receiptId) {
          stage = 'receipt';
          if (row.item.clientId !== botGroupThreadShareOperationId(receiptId)) {
            rememberLocalMessageIdentity(receiptId, row.item.clientId);
          }
          if (!unsavedReceipts.has(row.item)) unsavedReceipts.set(row.item, { messageId: receiptId, attempts: 0, nextAttemptAt: 0 });
        }
        try { guard(); }
        catch (error) {
          const saved = receiptId ? await saveReceipt(row) : undefined;
          if (saved && !deps.current()) notifyRetry(0);
          if (saved && chatAccessLost(error)) row = saved;
          throw error;
        }
        const postMs = Date.now() - postStart;
        if (!receiptId) throw new Error('INVALID_CHAT_RECEIPT');
        roomRetry.delete(room);
        const threadRootId = row.chat!.input.threadRootId;
        const previous = peekChatMessages(room, threadRootId);
        const posted = postedMessageFromReceipt(receipt, row, previous);
        const canDirectConfirm = !!(previous && posted && !row.chat!.shareToMain);
        if (canDirectConfirm) settlingReceipts.add(receipt.id);
        let directConfirm = false;
        try {
          if (posted && deps.current()) {
            const entryMode = posted.entry_mode ?? posted.entryMode;
            const sentScope = entryMode === 'topic' || entryMode === 'standard'
              ? resolveBotGroupSlowmodeScope({ chatMode: entryMode, threadRootId: posted.threadRootId ?? threadRootId })
              : slowmodeScopeFor(row, previous?.page.snapshot.room.chat_mode);
            recordMobileBotGroupSlowmodeSent(room, sentScope, Date.parse(posted.createdAt) || Date.now());
          }
          const item = row.item;
          let finishProjection = () => {};
          if (posted && deps.onPosted) {
            pendingProjections.set(item, new Promise<void>(resolve => { finishProjection = resolve; }));
          }
          try {
            const saved = await saveReceipt(row);
            if (!saved || saved.suspended) throw new Error('CHAT_RECEIPT_NOT_APPLIED');
            row = saved;
            if (row.chat!.shareToMain?.state === 'pending') progressedItems.add(row.item);
            guard();
            if (posted) deps.onPosted?.(room, posted);
          } finally {
            pendingProjections.delete(item);
            finishProjection();
          }
          if (canDirectConfirm && posted) {
            const latest = peekChatMessages(room, threadRootId);
            const merged = latest ? mergePostedMessage(latest.page.messages, posted, threadRootId) : null;
            if (latest && merged) {
              const nextPage = { ...latest.page, messages: merged };
              try {
                if (await cacheChatMessages(room, { ...latest, page: nextPage }, false)
                  && authority.current() && current(row) && !client.personalList.hidden(room)) {
                  await settleChatOutbox(store, room, new Set([receipt.id]));
                  directConfirm = true;
                }
              } catch { }
            }
          }
        } finally {
          if (canDirectConfirm) {
            settlingReceipts.delete(receipt.id);
            if (!directConfirm && authority.current() && deps.current() && deps.canRun()) void confirm(true).catch(() => undefined);
          }
        }
        mobileDebugLog('info', 'performance', 'chat-outbox-send', {
          client: row.item.clientId.slice(-8),
          attempt,
          queueWaitMs,
          syncListMs,
          prepMs,
          postMs,
          totalMs: Date.now() - startedAt,
          hasMentions,
          hasQuote: !!input.quote,
          directConfirm,
        });
      } catch (error) {
        if (!authority.current()) { failures.add(room); return; }
        if (error === ACCOUNT_COOLDOWN || error === RECEIPT_ALREADY_HELD) return;
        if (stage === 'receipt' && hasUnsavedChatReceipt(row) && !chatAccessLost(error)) {
          if (!deps.respectBackoff) unsaved.add(row.item);
          if (current(row)) await store.update(row, { state: 'queued', error: 'CHAT_RECEIPT_NOT_SAVED' }).catch(() => undefined);
          return;
        }
        if (error === DELIVERY_PAUSED) {
          if (current(row) && row.state === 'sending' && !row.enqueueStarted) {
            try { await store.update(row, { state: 'queued' }); } catch { }
          }
          return;
        }
        const outcome = await handleRoomError(row, room, previouslyStarted, stage, startedAt, error);
        if (outcome.stale) continue;
        if (outcome.refused ? current(row) : !deps.respectBackoff) failures.add(room);
        return;
      }
    }
  };

  const passConfirm = async (retryableFailures: Set<string>) => {
    const blocked = new Set<string>();
    for (let row of store.getSnapshot()) {
      if (!deps.canRun() || !deps.current() || accountWaitMs() > 0) return;
      if (!row.chat || store.getAccountId() !== row.accountId) continue;
      if (!isConfirmingRow(row)) continue;
      if (row.chat.messageId && settlingReceipts.has(row.chat.messageId)) continue;
      const room = row.chat.roomId;
      if (retryableFailures.has(room)) continue;
      if (!current(row)) return true;
      if (row.chat.shareToMain?.state === 'sent' && row.chat.shareToMain.messageId === null && !newlyShared.delete(row)) continue;
      const previouslyStarted = row.enqueueStarted === true;
      if (blocked.has(room)) continue;
      if (row.chat.messageId && row.chat.shareToMain && (row.suspended || ['failed', 'unavailable'].includes(row.chat.shareToMain.state))) continue;
      if (row.suspended || row.state === 'failed') { blocked.add(room); continue; }
      const authority = chatMessageCacheAuthority(room, row.chat.input.threadRootId);
      const guard = () => {
        if (!current(row) || !authority.current()) throw new Error('OUTBOX_OWNER_CHANGED');
        if (revoking.has(room) || client.personalList.hidden(room)) throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
        if (!deps.canRun()) throw DELIVERY_PAUSED;
      };
      const startedAt = Date.now();
      try {
        await client.syncListState(false, { allowStaleIdentity: true, signal: deps.signal }); guard();
        const previous = peekChatMessages(room, row.chat!.input.threadRootId);
        const oldest = previous?.page.messages.reduce<string | undefined>((seq, message) => !seq || BigInt(message.seq) < BigInt(seq) ? message.seq : seq, undefined)
          ?? row.chat!.afterServerSequence;
        const [page, self, actors] = await Promise.all([
          client.load(room, oldest, row.chat!.input.threadRootId, 0, undefined, {
            ...(previous ? { previous: previous.page, skipMetadata: true } : {}),
            maxBackfillNetworkPages: Number.POSITIVE_INFINITY,
          }),
          client.me({ allowStale: true, signal: deps.signal }),
          previous ? Promise.resolve(previous.actors) : client.actors().catch(() => []),
        ]);
        guard();
        const sharedId = row.chat!.shareToMain?.state === 'sent' ? row.chat!.shareToMain.messageId : undefined;
        if (sharedId && !page.snapshot.messages.some(message => message.id === sharedId)) {
          try {
            const shared = await client.message(room, sharedId);
            guard();
            page.snapshot = { ...page.snapshot, messages: [...page.snapshot.messages, shared] };
          } catch (error) {
            if (!chatRejection(error, 404, 'MESSAGE_NOT_FOUND')) throw error;
            guard();
            row = await store.update(row, { chat: { ...row.chat!, shareToMain: { ...row.chat!.shareToMain!,
              state: 'unavailable', error: 'SHARE_UNAVAILABLE' } } });
            guard();
          }
        }
        if (peekChatMessages(room, row.chat!.input.threadRootId) !== previous) continue;
        if (await cacheChatMessages(room, { version: 1, page, self, actors })) {
          guard(); await settleChatOutbox(store, room, new Set(page.messages.map(message => message.id)),
            new Set(Object.entries(chatThreadMetadata(page, self).shares).filter(([, share]) => share.bySelf).map(([replyId]) => replyId)));
        }
      } catch (error) {
        if (!authority.current()) continue;
        if (error === DELIVERY_PAUSED) return;
        const outcome = await handleRoomError(row, room, previouslyStarted, 'confirm', startedAt, error);
        if (outcome.stale) return deps.current() && deps.canRun();
        blocked.add(room);
        if (!outcome.refused) retryableFailures.add(room);
      }
    }
  };

  const activeRooms = new Set<string>();
  const savingItems = new Set<object>();
  let batch: SendBatch | undefined;
  const startReceiptSaves = (work: SendBatch) => {
    for (const row of store.getSnapshot()) {
      if (row.accountId !== store.getAccountId() || !hasUnsavedChatReceipt(row) || !deps.canRun(row)) continue;
      const receipt = unsavedReceipts.get(row.item)!;
      const room = row.chat!.roomId;
      if (savingItems.has(row.item) || work.unsaved.has(row.item) || (receipt.saving && activeRooms.has(room))) continue;
      const wait = deps.respectBackoff && !receipt.saving ? receipt.nextAttemptAt - Date.now() : 0;
      if (wait > 0 && wait <= RETRY_BACKOFF_MS.at(-1)!) { notifyRetry(wait); continue; }
      savingItems.add(row.item);
      void saveReceipt(row).then(async saved => {
        if (saved) {
          work.failures.delete(room);
          if (saved.chat?.shareToMain?.state === 'pending') work.progressed.add(row.item);
          else if (deps.current()) void confirm(true).catch(() => undefined);
        } else {
          if (!deps.respectBackoff) work.unsaved.add(row.item);
          if (!row.suspended && client.personalList.hidden(room)) {
            await handleRoomError(row, room, true, 'receipt', Date.now(),
              Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 })).catch(() => undefined);
          }
        }
        savingItems.delete(row.item);
        pump();
      });
    }
  };
  const pump = () => {
    const work = batch;
    if (!work) return;
    if (deps.current()) {
      startReceiptSaves(work);
      const seen = new Set<string>();
      for (const row of store.getSnapshot()) {
        if (!sendCandidate(row, work.progressed)) continue;
        const room = row.chat!.roomId;
        if (seen.has(room)) continue;
        seen.add(room);
        if (activeRooms.has(room) || work.failures.has(room) || row.suspended || row.state === 'failed' || hasUnsavedChatReceipt(row)) continue;
        if (!deps.canRun(row)) continue;
        if (activeRooms.size >= MAX_CONCURRENT_SEND_ROOMS) break;
        const wait = roomWaitMs(room);
        if (wait > 0) { deps.onRetryScheduled?.(wait); continue; }
        activeRooms.add(room);
        const done = () => { activeRooms.delete(room); pump(); };
        void drainSendRoom(room, work).then(done, () => {
          work.failures.add(room);
          done();
        });
      }
    }
    if (activeRooms.size === 0 && savingItems.size === 0) {
      batch = undefined;
      work.finish();
    }
  };

  const send = (wake: boolean): Promise<void> => {
    if (!batch) {
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      batch = { done, finish, failures: new Set(), progressed: new Set(), unsaved: new Set() };
    }
    const work = batch;
    if (wake) work.progressed.clear();
    pump();
    return work.done;
  };

  let historyWork: Promise<void> | undefined;
  let confirmRunning: Promise<void> | undefined;
  let confirmAgain = false;
  const confirm = (wake: boolean) => {
    if (confirmRunning) {
      confirmAgain ||= wake;
      return confirmRunning;
    }
    const retryableFailures = new Set<string>();
    let settled = false;
    const running = (async () => {
      try {
        do {
          confirmAgain = false;
          if (await passConfirm(retryableFailures)) confirmAgain = true;
        } while (confirmAgain && deps.current() && deps.canRun());
      } finally {
        settled = true;
        confirmRunning = undefined;
      }
    })();
    if (!settled) confirmRunning = running;
    historyWork = running;
    return running;
  };

  return {
    send,
    confirm,
    releaseUploadRetry(roomId: string, clientId: string) {
      return roomRetry.get(roomId)?.uploadId === clientId && roomRetry.delete(roomId);
    },
    clearBackoff(roomId?: string) {
      if (roomId) roomRetry.delete(roomId);
      else roomRetry.clear();
    },
    run: async () => { await Promise.all([confirm(false), send(false)]); await historyWork; },
  };
}
