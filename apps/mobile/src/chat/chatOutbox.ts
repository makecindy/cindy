import type { BotGroupMessageView, BotGroupQuoteView } from '@cindy/maker-shared/botGroupChat';
import {
  persistDurableUploadResult,
  type DurableChatDraftMetadata,
  type DurableOutboxRecord,
  type DurableOutboxStore,
  type DurableUpload,
  type DurableUploadPendingTransfer,
} from '@/session/durableOutbox';
import { finishDurableUploadTransfer } from '@/session/durableOutboxUpload';
import {
  durableOutboxUploadUri,
  removeOutboxFiles,
  removeRejectedDraftFiles,
  retainRejectedDraftFile,
} from '@/session/durableOutboxFiles';
import { cancelAdoptedInFlightUploads, claimAdoptedInFlightUpload, outboxUploadAdoptionKey } from '@/session/inFlightUploadAdoption';
import { cancelNativeBackgroundUpload } from '@/session/nativeBackgroundUpload';
import {
  consumeBotGroupRejectedDraft,
  hydrateBotGroupRejectedDrafts,
  publishBotGroupRejectedDraft,
  reconcilePendingBotGroupRejectedDrafts,
  saveBotGroupRejectedDraft,
  type BotGroupRejectedDraft,
  type BotGroupRejectedDraftReason,
  type BotGroupRejectedPendingFile,
} from '@/session/botGroupRejectedDrafts';
import { buildOutboxItem, outboxItemAttachments, type MobileOutboxItem } from '@/session/sessionOutbox';
import type { RemoteSerializedAttachment } from '@/session/types';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { ChatServerUploadOptions } from './chatServerUpload';
import { chatAccessLost, chatRateLimitDeadline, chatRejection, chatRetryWaitMs, chatThreadMetadata, isCompleteChatMessage, type ChatMember, type ChatMessage, type ChatSendInput, type createChatServerClient } from './chatServerClient';
import { recordMobileBotGroupSlowmodeLimit, recordMobileBotGroupSlowmodeSent } from '@/session/botGroupSlowmode';
import { cacheChatMessages, chatMessageCacheAuthority, peekChatMessages, type CachedChatPage } from './chatMessageCache';

const MAX_CONCURRENT_SEND_ROOMS = 4;
const MAX_CONCURRENT_CHAT_UPLOADS = 3;
const RETRY_BACKOFF_MS = [500, 1_000, 2_000, 5_000];
const ACCOUNT_COOLDOWN = Symbol('CHAT_ACCOUNT_COOLDOWN');

export async function enqueueChatMessage(
  store: DurableOutboxStore,
  accountId: string,
  roomId: string,
  input: ChatSendInput,
  after: number,
  quote?: BotGroupQuoteView,
  afterServerSequence?: string,
  retained?: {
    uploads?: DurableUpload[];
    item?: MobileOutboxItem;
    beforePublish?: (record: DurableOutboxRecord) => void;
    draft?: DurableChatDraftMetadata;
  },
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
      ...(input.alsoSendToMain && input.threadRootId ? { shareToMain: { state: 'pending' as const } } : {}),
      ...(quote ? { quote } : {}),
      ...(retained?.draft ? { draft: retained.draft } : {}),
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
    content: record.chat!.input.text, mentions: record.chat!.input.mentions,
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
        row = store.getSnapshot().find(candidate => candidate.item === initial.item);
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

const UPPER_ERROR_CODE = /^[A-Z][A-Z0-9_]{2,64}$/;
const GENERIC_HTTP_CODE = /^HTTP_\d+$/;
const GENERIC_ERROR_CODES = new Set(['INVALID_PARAMS', 'INTERNAL']);
const REFUSED_OPERATION_CODES = new Set([
  'TOPIC_POST_FORBIDDEN',
  'THREAD_SHARE_FORBIDDEN',
  'ALL_HUMANS_MENTION_FORBIDDEN',
  'ALL_BOTS_MENTION_DISABLED',
  'TOPIC_LOCK_FORBIDDEN',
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

function laneOf(row: DurableOutboxRecord): string {
  return row.chat!.input.threadRootId ?? '';
}

function laneKey(room: string, lane: string): string {
  return `${room}\0${lane}`;
}

export function createChatOutboxDelivery(deps: {
  store: DurableOutboxStore; client: ReturnType<typeof createChatServerClient>;
  signal?: AbortSignal; current(): boolean; canRun(): boolean; accessLost(roomId: string): Promise<void>;
  upload?: (
    roomId: string,
    upload: DurableUpload,
    fileUri: string,
    signal?: AbortSignal,
    options?: ChatServerUploadOptions,
  ) => Promise<RemoteSerializedAttachment>;
  onPosted?: (roomId: string, message: ChatMessage) => void;
  onWithdrawn?: (roomId: string, row: DurableOutboxRecord, code: BotGroupRejectedDraftReason) => void;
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
  const roomRetry = new Map<string, { attempts: number; nextRetryAt: number }>();

  const isConfirmingRow = (row: DurableOutboxRecord) =>
    !!row.chat?.messageId && row.chat.shareToMain?.state !== 'pending';

  const withdrawRejectedRow = async (
    row: DurableOutboxRecord,
    room: string,
    reason: BotGroupRejectedDraftReason,
  ): Promise<boolean> => {
    try {
      await hydrateBotGroupRejectedDrafts(row.accountId, room, row.chat!.input.threadRootId);
    } catch {
      return false;
    }
    cancelAdoptedInFlightUploads(row);
    for (const upload of row.uploads) {
      if (upload.pendingTransfer?.transferId) {
        void cancelNativeBackgroundUpload(upload.pendingTransfer.transferId).catch(() => undefined);
      }
    }
    const draft = row.chat!.draft;
    const readyAttachments = row.uploads.length > 0 && row.item.attachmentSlots.length > 0
      ? outboxItemAttachments(row.item)
      : [...(row.chat!.input.attachments ?? [])];
    const attachmentSlots: Record<string, number> = {};
    if (row.uploads.length > 0 && row.item.attachmentSlots.length > 0) {
      for (let slot = 0; slot < row.item.attachmentSlots.length; slot += 1) {
        const ready = row.item.attachmentSlots[slot];
        if (ready) attachmentSlots[ready.id] = slot;
      }
    }
    const previews: Record<string, string> = { ...(draft?.previews ?? {}) };
    const previewFileKeys: Record<string, string> = {};
    const pendingFiles: BotGroupRejectedPendingFile[] = [];
    const cleanupCopiedFiles = () => {
      void removeRejectedDraftFiles(row.accountId, row.item.clientId).catch(() => undefined);
    };
    let copiedAnyFile = false;
    for (const upload of row.uploads) {
      const uploadedAttachment = row.item.attachmentSlots[upload.slot];
      let srcUri: string | null = null;
      try {
        srcUri = durableOutboxUploadUri(row, upload);
      } catch {
        srcUri = null;
      }
      if (uploadedAttachment) {
        if (srcUri && upload.kind === 'image' && !previews[uploadedAttachment.id]) {
          try {
            const fileKey = `preview-${upload.slot}-${upload.fileName}`;
            await retainRejectedDraftFile(
              row.accountId,
              row.item.clientId,
              fileKey,
              srcUri,
              upload.size,
            );
            previewFileKeys[uploadedAttachment.id] = fileKey;
            copiedAnyFile = true;
          } catch { }
        }
        continue;
      }
      if (!srcUri) {
        if (copiedAnyFile) cleanupCopiedFiles();
        return false;
      }
      try {
        const fileKey = `pending-${upload.slot}-${upload.fileName}`;
        await retainRejectedDraftFile(
          row.accountId,
          row.item.clientId,
          fileKey,
          srcUri,
          upload.size,
        );
        copiedAnyFile = true;
        pendingFiles.push({
          fileKey,
          name: upload.name,
          mimeType: upload.mimeType,
          kind: upload.kind,
          size: upload.size,
          slot: upload.slot,
        });
      } catch {
        if (copiedAnyFile) cleanupCopiedFiles();
        return false;
      }
    }
    if (!current(row)) {
      if (copiedAnyFile) cleanupCopiedFiles();
      return false;
    }
    const rejectedDraft: BotGroupRejectedDraft = {
      clientId: row.item.clientId,
      accountId: row.accountId,
      roomId: room,
      ...(row.chat!.input.threadRootId ? { threadRootId: row.chat!.input.threadRootId } : {}),
      reason,
      text: draft?.text ?? row.chat!.input.text,
      ...(row.chat!.input.title ? { title: row.chat!.input.title } : {}),
      ...(draft?.tracked?.length ? { tracked: draft.tracked } : {}),
      ...(row.chat!.input.alsoSendToMain ? { alsoSendToMain: true as const } : {}),
      ...(draft?.topicComposerOpen ? { topicComposerOpen: true } : {}),
      ...(row.chat!.quote ? { quote: row.chat!.quote } : {}),
      attachments: readyAttachments,
      ...(Object.keys(attachmentSlots).length > 0 ? { attachmentSlots } : {}),
      ...(Object.keys(previews).length > 0 ? { previews } : {}),
      ...(Object.keys(previewFileKeys).length > 0 ? { previewFileKeys } : {}),
      ...(pendingFiles.length > 0 ? { pendingFiles } : {}),
      createdAt: row.createdAt,
    };
    try {
      await saveBotGroupRejectedDraft(rejectedDraft, { deferPublish: true });
    } catch {
      if (copiedAnyFile) cleanupCopiedFiles();
      return false;
    }
    if (!current(row)) {
      await consumeBotGroupRejectedDraft(row.accountId, room, row.chat!.input.threadRootId, row.item.clientId).catch(() => undefined);
      if (copiedAnyFile) cleanupCopiedFiles();
      return false;
    }
    try {
      await store.remove(row);
    } catch {
      await consumeBotGroupRejectedDraft(row.accountId, room, row.chat!.input.threadRootId, row.item.clientId).catch(() => undefined);
      if (copiedAnyFile) cleanupCopiedFiles();
      return false;
    }
    deps.onWithdrawn?.(room, row, reason);
    await publishBotGroupRejectedDraft(row.accountId, room, row.chat!.input.threadRootId, row.item.clientId);
    if (row.uploads.length > 0) {
      void removeOutboxFiles(row).catch(() => undefined);
    }
    return true;
  };

  const handleRoomError = async (
    row: DurableOutboxRecord,
    room: string,
    previouslyStarted: boolean,
    stage: string,
    startedAt: number,
    error: unknown,
  ): Promise<{ stale?: boolean; refused?: boolean; withdrawn?: boolean; lost?: boolean }> => {
    if (!current(row)) return { stale: true };
    if (revoking.has(room)) return {};
    const errorCode = chatErrorCode(error);
    const lost = chatAccessLost(error) && !refusedOperation(error);
    if (lost) revoking.add(room);
    const status = (error as { status?: number })?.status;
    const isShareFailure = Boolean(row.chat?.messageId && row.chat.shareToMain && row.chat.shareToMain.state !== 'sent');
    const message = isShareFailure
      ? lost ? 'CONVERSATION_NOT_FOUND' : 'THREAD_SHARE_FAILED'
      : errorCode;
    const refused = (status !== undefined && status >= 400 && status < 500 && ![401, 408, 429].includes(status))
      || REFUSED_SEND_CODES.has(errorCode);
    if (errorCode === 'SLOWMODE_LIMITED') {
      const details = (error as { details?: Record<string, unknown> })?.details;
      const isTopicPost = !row.chat?.input.threadRootId
        && (Boolean(row.chat?.input.title)
          || row.chat?.draft?.topicComposerOpen === true
          || peekChatMessages(room)?.page.snapshot.room.chat_mode === 'topic');
      const scope = details?.scope === 'topic_post' || details?.scope === 'message'
        ? details.scope
        : (isTopicPost ? 'topic_post' : 'message');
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
      roomRetry.set(room, { attempts: attempt, nextRetryAt: now + retryWaitMs });
      deps.onRetryScheduled?.(retryWaitMs);
    }
    const isWithdrawable = (errorCode === 'SLOWMODE_LIMITED' || errorCode === 'TOPIC_LOCKED')
      && stage !== 'confirm'
      && stage !== 'shareToMain'
      && !row.chat?.messageId
      && !previouslyStarted;
    if (isWithdrawable) {
      const withdrawn = await withdrawRejectedRow(row, room, errorCode as BotGroupRejectedDraftReason);
      if (withdrawn) {
        mobileDebugLog('warn', 'network', 'chat-outbox-send-failed', {
          client: row.item.clientId.slice(-8),
          stage,
          attempt,
          ...(status !== undefined ? { status } : {}),
          code: diagnosticErrorCode(error),
          refused: true,
          withdrawn: true,
          elapsedMs: Date.now() - startedAt,
        });
        return { refused: true, withdrawn: true };
      }
      if (!current(row)) return { stale: true };
    }
    if (errorCode === 'SLOWMODE_LIMITED' || errorCode === 'TOPIC_LOCKED') {
      deps.onWithdrawn?.(room, row, errorCode);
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
    try {
      await store.update(row, { state: refused ? 'failed' : 'queued', error: message,
        ...(refused && !previouslyStarted && !row.chat!.messageId
          ? { enqueueStarted: false, chat: { ...row.chat!, body: undefined } } : {}),
        ...(lost ? { suspended: true } : {}) });
    } catch { }
    try {
      if (lost && deps.current()) {
        await suspendChatOutbox(store, room);
        if (deps.current()) await deps.accessLost(room);
      }
    } finally { if (lost) revoking.delete(room); }
    return { refused, lost };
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
    !!row.chat && row.accountId === store.getAccountId() && !isConfirmingRow(row)
    && !progressed.has(row.item)
    && !(row.chat.messageId && row.chat.shareToMain && (row.suspended || ['failed', 'unavailable'].includes(row.chat.shareToMain.state)));

  const nextSendableRow = (room: string, progressedItems: Set<object>): DurableOutboxRecord | undefined => {
    const blockedLanes = new Set<string>();
    for (const row of store.getSnapshot()) {
      if (row.chat?.roomId !== room || !sendCandidate(row, progressedItems)) continue;
      if (row.suspended) return undefined;
      const lane = laneOf(row);
      if (row.state === 'failed') {
        blockedLanes.add(lane);
        continue;
      }
      if (blockedLanes.has(lane)) continue;
      return row;
    }
    return undefined;
  };

  const drainSendRoom = async (room: string, failures: Set<string>, progressedItems: Set<object>): Promise<void> => {
    const accountId = store.getAccountId();
    if (accountId) {
      try {
        await reconcilePendingBotGroupRejectedDrafts(accountId);
      } catch {
        failures.add(room);
        return;
      }
      if (!deps.canRun() || !deps.current() || store.getAccountId() !== accountId) return;
    }
    for (;;) {
      if (!deps.canRun() || !deps.current()) return;
      if (roomWaitMs(room) > 0) return;
      const nextRow = nextSendableRow(room, progressedItems);
      if (!nextRow || !current(nextRow)) return;
      let row = nextRow;
      const authority = chatMessageCacheAuthority(room, row.chat!.input.threadRootId);
      const previouslyStarted = row.enqueueStarted === true;
      const guard = () => {
        if (!current(row) || !deps.canRun() || !authority.current()) throw new Error('OUTBOX_OWNER_CHANGED');
        if (revoking.has(room) || client.personalList.hidden(room)) throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
      };
      const beforePost = () => { guard(); beforeRequest(); };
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
            const code = chatErrorCode(error);
            const refused = refusedOperation(error);
            if (error === ACCOUNT_COOLDOWN || !authority.current() || (chatAccessLost(error) && !refused)) throw error;
            if (!current(row)) continue;
            const unavailable = !!refused || code === 'SHARE_UNAVAILABLE' || code === 'TOPIC_ROOT_DELETED' || code === 'MESSAGE_NOT_FOUND';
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
            let updatingRow = false;
            let writeChain: Promise<void> = Promise.resolve();
            const enqueueWrite = (op: () => Promise<void>): Promise<void> => {
              const next = writeChain.then(op, op);
              writeChain = next.catch(() => undefined);
              return next;
            };
            const isUploadCurrent = () => deps.current() && deps.canRun() && authority.current()
              && (updatingRow || current(row)) && !revoking.has(room) && !client.personalList.hidden(room);
            const uploadWorker = async (): Promise<void> => {
              while (true) {
                if (firstFailure !== null || !isUploadCurrent()) return;
                const index = nextIndex++;
                if (index >= pendingUploads.length) return;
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
                  const adopted = claimAdoptedInFlightUpload(outboxUploadAdoptionKey(row, upload.slot));
                  if (adopted) {
                    const onAbort = () => adopted.abort();
                    if (deps.signal?.aborted) adopted.abort();
                    else deps.signal?.addEventListener('abort', onAbort, { once: true });
                    try {
                      attachment = await adopted.promise;
                    } catch (error) {
                      if (!isUploadCurrent() || deps.signal?.aborted) throw error;
                    } finally {
                      deps.signal?.removeEventListener('abort', onAbort);
                    }
                  }
                  if (!attachment) {
                    attachment = await deps.upload!(
                      room,
                      upload,
                      durableOutboxUploadUri(row, upload),
                      deps.signal,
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
                        onPendingTransfer: (transfer) => onPendingTransfer(transfer),
                      },
                    );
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
            await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));
            await writeChain;
            if (firstFailure !== null) throw firstFailure;
            guard();
          }
        }
        stage = 'prep';
        const prepStart = Date.now();
        let input = row.chat!.input;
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
        guard();
        const postMs = Date.now() - postStart;
        if (!receipt || typeof receipt.id !== 'string' || !receipt.id) throw new Error('INVALID_CHAT_RECEIPT');
        roomRetry.delete(room);
        const threadRootId = row.chat!.input.threadRootId;
        const previous = peekChatMessages(room, threadRootId);
        const posted = postedMessageFromReceipt(receipt, row, previous);
        const canDirectConfirm = !!(previous && posted && !row.chat!.shareToMain);
        if (canDirectConfirm) settlingReceipts.add(receipt.id);
        let directConfirm = false;
        try {
          if (posted && deps.current()) {
            const postedEntryMode = posted.entryMode ?? posted.entry_mode;
            const sentScope = posted.threadRootId
              ? 'message'
              : postedEntryMode === 'topic'
                ? 'topic_post'
                : postedEntryMode === 'standard'
                  ? 'message'
                  : (Boolean(row.chat?.input.title)
                    || row.chat?.draft?.topicComposerOpen === true
                    || previous?.page.snapshot.room.chat_mode === 'topic'
                    ? 'topic_post'
                    : 'message');
            recordMobileBotGroupSlowmodeSent(room, sentScope, Date.parse(posted.createdAt) || Date.now());
            deps.onPosted?.(room, posted);
          }
          row = await store.update(row, { state: 'confirming', chat: { ...row.chat!, messageId: receipt.id } });
          if (row.chat!.shareToMain?.state === 'pending') progressedItems.add(row.item);
          guard();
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
        if (error === ACCOUNT_COOLDOWN) return;
        const outcome = await handleRoomError(row, room, previouslyStarted, stage, startedAt, error);
        if (outcome.stale || outcome.withdrawn) continue;
        if (outcome.refused) {
          if (current(row)) {
            failures.add(room);
            return;
          }
          continue;
        }
        if (!deps.respectBackoff) failures.add(room);
        return;
      }
    }
  };

  const passConfirm = async (retryableFailures: Set<string>) => {
    const accountId = store.getAccountId();
    if (accountId) {
      try {
        await reconcilePendingBotGroupRejectedDrafts(accountId);
      } catch {
        return;
      }
      if (!deps.canRun() || !deps.current() || store.getAccountId() !== accountId) return;
    }
    const suspendedRooms = new Set<string>();
    const blockedLanes = new Set<string>();
    for (let row of store.getSnapshot()) {
      if (!deps.canRun() || !deps.current() || accountWaitMs() > 0) return;
      if (!row.chat || store.getAccountId() !== row.accountId) continue;
      if (!isConfirmingRow(row)) continue;
      if (row.chat.messageId && settlingReceipts.has(row.chat.messageId)) continue;
      const room = row.chat.roomId;
      const lane = laneKey(room, laneOf(row));
      if (retryableFailures.has(room)) continue;
      if (!current(row)) return true;
      if (row.chat.shareToMain?.state === 'sent' && row.chat.shareToMain.messageId === null && !newlyShared.delete(row)) continue;
      const previouslyStarted = row.enqueueStarted === true;
      if (suspendedRooms.has(room) || blockedLanes.has(lane)) continue;
      if (row.chat.messageId && row.chat.shareToMain && (row.suspended || ['failed', 'unavailable'].includes(row.chat.shareToMain.state))) continue;
      if (row.suspended) { suspendedRooms.add(room); continue; }
      if (row.state === 'failed') { blockedLanes.add(lane); continue; }
      const authority = chatMessageCacheAuthority(room, row.chat.input.threadRootId);
      const guard = () => {
        if (!current(row) || !deps.canRun() || !authority.current()) throw new Error('OUTBOX_OWNER_CHANGED');
        if (revoking.has(room) || client.personalList.hidden(room)) throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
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
        const outcome = await handleRoomError(row, room, previouslyStarted, 'confirm', startedAt, error);
        if (outcome.stale) return deps.current() && deps.canRun();
        if (outcome.lost) suspendedRooms.add(room);
        else blockedLanes.add(lane);
        if (!outcome.refused) retryableFailures.add(room);
      }
    }
  };

  const activeRooms = new Set<string>();
  let batch: { done: Promise<void>; finish(): void; failures: Set<string>; progressed: Set<object> } | undefined;
  const pump = () => {
    const work = batch;
    if (!work) return;
    if (deps.current() && deps.canRun()) {
      const suspendedRooms = new Set<string>();
      const blockedLanes = new Set<string>();
      const startedRooms = new Set<string>();
      for (const row of store.getSnapshot()) {
        if (!sendCandidate(row, work.progressed)) continue;
        const room = row.chat!.roomId;
        const lane = laneKey(room, laneOf(row));
        if (row.suspended) { suspendedRooms.add(room); continue; }
        if (row.state === 'failed') { blockedLanes.add(lane); continue; }
        if (suspendedRooms.has(room) || blockedLanes.has(lane)) continue;
        if (startedRooms.has(room) || activeRooms.has(room) || work.failures.has(room)) continue;
        startedRooms.add(room);
        if (activeRooms.size >= MAX_CONCURRENT_SEND_ROOMS) break;
        const wait = roomWaitMs(room);
        if (wait > 0) { deps.onRetryScheduled?.(wait); continue; }
        activeRooms.add(room);
        const done = () => { activeRooms.delete(room); pump(); };
        void drainSendRoom(room, work.failures, work.progressed).then(done, () => {
          work.failures.add(room);
          done();
        });
      }
    }
    if (activeRooms.size === 0) {
      batch = undefined;
      work.finish();
    }
  };

  const send = (wake: boolean): Promise<void> => {
    if (!batch) {
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      batch = { done, finish, failures: new Set(), progressed: new Set() };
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
    clearBackoff(roomId?: string) {
      if (roomId) roomRetry.delete(roomId);
      else roomRetry.clear();
    },
    run: async () => { await Promise.all([confirm(false), send(false)]); await historyWork; },
  };
}
