import type { BotGroupMessageView, BotGroupQuoteView } from '@cindy/maker-shared/botGroupChat';
import type { DurableOutboxRecord, DurableOutboxStore } from '@/session/durableOutbox';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { chatAccessLost, chatRateLimitDeadline, chatRejection, chatRetryWaitMs, chatThreadMetadata, isCompleteChatMessage, type ChatMember, type ChatMessage, type ChatSendInput, type createChatServerClient } from './chatServerClient';
import { cacheChatMessages, chatMessageCacheAuthority, peekChatMessages, type CachedChatPage } from './chatMessageCache';

const MAX_CONCURRENT_SEND_ROOMS = 4;
const RETRY_BACKOFF_MS = [500, 1_000, 2_000, 5_000];
const ACCOUNT_COOLDOWN = Symbol('CHAT_ACCOUNT_COOLDOWN');

export async function enqueueChatMessage(store: DurableOutboxStore, accountId: string, roomId: string,
  input: ChatSendInput, after: number, quote?: BotGroupQuoteView, afterServerSequence?: string): Promise<void> {
  if (!accountId || store.getAccountId() !== accountId) throw new Error('OUTBOX_OWNER_CHANGED');
  await store.add({ version: 1, accountId, deviceId: '', createdAt: Date.now(), state: 'queued', uploads: [],
    enqueueStarted: false, chat: { roomId, input, after, afterServerSequence,
      ...(input.alsoSendToMain && input.threadRootId ? { shareToMain: { state: 'pending' as const } } : {}), ...(quote ? { quote } : {}) },
    item: buildOutboxItem({ clientId: input.clientId, sessionId: roomId, text: input.text,
      permissionModeAtSend: 'default', readyAttachments: [...(input.attachments ?? [])], claimedUploads: [] }) });
}

/** Sharing an existing reply enters the same ledger already past the reply stage. */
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
  return { id: `local:${record.item.clientId}`, sequence: record.chat!.after, kind: 'message',
    authorKind: 'user', authorBotId: null, authorName: '', isSelf: true,
    content: record.chat!.input.text, mentions: record.chat!.input.mentions,
    quote: record.chat!.quote, threadRootId: record.chat!.input.threadRootId,
    noticeCode: null, planId: null, files: [], attachments: (record.chat!.input.attachments ?? []).map(attachment => ({
      id: attachment.id, name: attachment.name, size: attachment.size ?? 0, mimeType: attachment.mimeType ?? 'application/octet-stream', category: attachment.category, url: null, path: null,
    })), createdAt: record.createdAt };
}

/** Remove a receipt only after its canonical message is durable on this phone. */
export async function settleChatOutbox(store: DurableOutboxStore, roomId: string, messageIds: ReadonlySet<string>, sharedReplyIds: ReadonlySet<string> = new Set()) {
  for (const row of store.getSnapshot()) {
    if (row.chat?.roomId === roomId && row.chat.messageId && messageIds.has(row.chat.messageId)
      && (!row.chat.shareToMain || row.chat.shareToMain.state === 'sent' && sharedReplyIds.has(row.chat.messageId))) await store.remove(row);
  }
}

/** A later rejoin must not silently send drafts written before access was removed. */
export async function suspendChatOutbox(store: DurableOutboxStore, roomId: string) {
  for (const initial of store.getSnapshot()) {
    if (initial.chat?.roomId !== roomId) continue;
    let row: DurableOutboxRecord | undefined = initial;
    while (row && !row.suspended) {
      try {
        await store.update(row, { state: 'failed', suspended: true, error: 'CONVERSATION_NOT_FOUND' });
        break;
      } catch (error) {
        // A receipt or a prepared body can finish writing while the other pass
        // discovers revocation. Suspend that revision, keeping its exact body.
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

/**
 * Reconstruct a canonical ChatMessage from either a full server message or the
 * compact `{ id, seq, revision }` receipt returned by POST /conversations/:id/messages.
 * Returns null when `seq` or the durable POST body / cached self context is absent,
 * so the caller falls back cleanly to the background confirm lane.
 */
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
    mentions: body.mentions,
    ...(body.mentionAudience ? { mentionAudience: body.mentionAudience } : {}),
    content: body.content,
  };
}

function diagnosticErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  if (error instanceof Error) {
    if (/^[A-Z][A-Z0-9_]{2,64}$/.test(error.message)) return error.message;
    return error.name || 'Error';
  }
  return 'CHAT_SEND_FAILED';
}

/** One account runner; uses the existing durable ledger, never the computer/session transport. */
export function createChatOutboxDelivery(deps: {
  store: DurableOutboxStore; client: ReturnType<typeof createChatServerClient>;
  signal?: AbortSignal; current(): boolean;
  /**
   * May delivery run now? Called with the message it is about when one send is being
   * decided, and without it for a whole pass (scan, retry, confirmation): a chat message
   * inside its own background window may still start, everything else needs the foreground.
   */
  canRun(row?: DurableOutboxRecord): boolean;
  accessLost(roomId: string): Promise<void>;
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
  const roomRetry = new Map<string, { attempts: number; nextRetryAt: number }>();

  const isConfirmingRow = (row: DurableOutboxRecord) =>
    !!row.chat?.messageId && row.chat.shareToMain?.state !== 'pending';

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
    const lost = chatAccessLost(error);
    if (lost) revoking.add(room);
    const status = (error as { status?: number })?.status;
    const message = row.chat?.messageId && row.chat.shareToMain
      ? lost ? 'CONVERSATION_NOT_FOUND' : 'THREAD_SHARE_FAILED'
      : error instanceof Error ? error.message : 'CHAT_SEND_FAILED';
    const refused = (status !== undefined && status >= 400 && status < 500 && ![401, 408, 429].includes(status))
      || ['MENTION_UNAVAILABLE', 'QUOTE_UNAVAILABLE', 'ALL_BOTS_MENTION_DISABLED', 'ALL_HUMANS_MENTION_FORBIDDEN'].includes(message);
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
        // Only a definitive refusal with no earlier uncertain attempt releases the
        // intent for cancellation/recomposition. Never release a known receipt.
        ...(refused && !previouslyStarted && !row.chat!.messageId
          ? { enqueueStarted: false, chat: { ...row.chat!, body: undefined } } : {}),
        ...(lost ? { suspended: true } : {}) });
    } catch { /* A failed disk write retains the last committed intent for the next foreground retry. */ }
    try {
      if (lost && deps.current()) {
        await suspendChatOutbox(store, room);
        if (deps.current()) await deps.accessLost(room);
      }
    } finally { if (lost) revoking.delete(room); }
    return { refused };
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

  /** Drain one room's sendable queue in strict FIFO order without blocking other rooms. */
  const drainSendRoom = async (room: string, failures: Set<string>, progressedItems: Set<object>): Promise<void> => {
    for (;;) {
      if (!deps.current()) return;
      if (roomWaitMs(room) > 0) return; // The pump schedules the next eligible deadline.
      const nextRow = store.getSnapshot().find(row => row.chat?.roomId === room && sendCandidate(row, progressedItems));
      if (!nextRow || nextRow.suspended || nextRow.state === 'failed' || !current(nextRow)) return;
      // Asked about this row: a message the user just submitted may finish inside its
      // background window; reaching any other row means the room stops here.
      if (!deps.canRun(nextRow)) return;
      let row = nextRow;
      const authority = chatMessageCacheAuthority(room, row.chat!.input.threadRootId);
      // A later rejection cannot disprove a previous POST whose outcome was lost.
      const previouslyStarted = row.enqueueStarted === true;
      const guard = () => {
        if (!current(row) || !deps.canRun(row) || !authority.current()) throw new Error('OUTBOX_OWNER_CHANGED');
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
            if (error === ACCOUNT_COOLDOWN || !authority.current() || chatAccessLost(error)) throw error;
            if (!current(row)) continue;
            const unavailable = error instanceof Error && error.message === 'SHARE_UNAVAILABLE';
            await store.update(row, { chat: { ...row.chat!, shareToMain: { ...row.chat!.shareToMain!,
              state: unavailable ? 'unavailable' : 'failed', error: unavailable ? 'SHARE_UNAVAILABLE' : 'THREAD_SHARE_FAILED' } } });
            continue;
          }
          continue;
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
          // Keep the receipt until a durable history page contains the actual message.
          // This closes the restart gap between POST success and the next history read.
          if (posted && deps.current()) deps.onPosted?.(room, posted);
          row = await store.update(row, { state: 'confirming', chat: { ...row.chat!, messageId: receipt.id } });
          if (row.chat!.shareToMain?.state === 'pending') progressedItems.add(row.item);
          guard();
          if (canDirectConfirm && posted) {
            // Another history read or WebSocket delivery can advance the page while
            // the receipt is being saved. Merge into that page, never the old snapshot.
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
              } catch { /* Fall back to confirm lane history load. */ }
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
        if (outcome.stale) continue;
        if (outcome.refused ? current(row) : !deps.respectBackoff) failures.add(room);
        return;
      }
    }
  };

  /** Background confirmation pass: settles receipts already posted to the server. */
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
      // A cross-device duplicate is already sent; retain its posted marker without polling for an unknown ID.
      if (row.chat.shareToMain?.state === 'sent' && row.chat.shareToMain.messageId === null && !newlyShared.delete(row)) continue;
      const previouslyStarted = row.enqueueStarted === true;
      if (blocked.has(room)) continue;
      if (row.chat.messageId && row.chat.shareToMain && (row.suspended || ['failed', 'unavailable'].includes(row.chat.shareToMain.state))) continue;
      if (row.suspended || row.state === 'failed') { blocked.add(room); continue; }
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
        // A newer writer owns the page; let the next confirmation pass read from it.
        if (peekChatMessages(room, row.chat!.input.threadRootId) !== previous) continue;
        if (await cacheChatMessages(room, { version: 1, page, self, actors })) {
          guard(); await settleChatOutbox(store, room, new Set(page.messages.map(message => message.id)),
            new Set(Object.entries(chatThreadMetadata(page, self).shares).filter(([, share]) => share.bySelf).map(([replyId]) => replyId)));
        }
      } catch (error) {
        if (!authority.current()) continue;
        const outcome = await handleRoomError(row, room, previouslyStarted, 'confirm', startedAt, error);
        if (outcome.stale) return deps.current() && deps.canRun();
        blocked.add(room);
        if (!outcome.refused) retryableFailures.add(room);
      }
    }
  };

  // A batch promise joins active workers for callers; it never gates new work.
  // Reconsider readiness on external wakes or when a worker releases its slot,
  // not by racing immediately resolved promises for rooms still in cooldown.
  const activeRooms = new Set<string>();
  let batch: { done: Promise<void>; finish(): void; failures: Set<string>; progressed: Set<object> } | undefined;
  const pump = () => {
    const work = batch;
    if (!work) return;
    if (deps.current()) {
      const seen = new Set<string>();
      for (const row of store.getSnapshot()) {
        if (!sendCandidate(row, work.progressed)) continue;
        if (!deps.canRun(row)) continue;
        const room = row.chat!.roomId;
        if (seen.has(room)) continue;
        seen.add(room);
        if (activeRooms.has(room) || work.failures.has(room) || row.suspended || row.state === 'failed') continue;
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
