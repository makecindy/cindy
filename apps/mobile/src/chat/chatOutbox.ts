import type { BotGroupMessageView, BotGroupQuoteView } from '@cindy/maker-shared/botGroupChat';
import type { DurableOutboxRecord, DurableOutboxStore } from '@/session/durableOutbox';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { chatAccessLost, chatRejection, chatThreadMetadata, type ChatSendInput, type createChatServerClient } from './chatServerClient';
import { cacheChatMessages, peekChatMessages } from './chatMessageCache';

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

/** One account runner; uses the existing durable ledger, never the computer/session transport. */
export function createChatOutboxDelivery(deps: {
  store: DurableOutboxStore; client: ReturnType<typeof createChatServerClient>;
  signal?: AbortSignal; current(): boolean; canRun(): boolean; accessLost(roomId: string): Promise<void>;
}) {

  const { store, client } = deps;
  const current = (row: DurableOutboxRecord) => deps.current() && store.getAccountId() === row.accountId
    && store.getSnapshot().includes(row);
  const revoking = new Set<string>();
  const newlyShared = new WeakSet<DurableOutboxRecord>();
  const pass = async (history: boolean, retryableFailures: Set<string>) => {
    const blocked = new Set<string>();
    for (let row of store.getSnapshot()) {
      if (!deps.canRun() || !deps.current()) return;
      if (!row.chat || store.getAccountId() !== row.accountId) continue;
      const confirming = !!row.chat.messageId && row.chat.shareToMain?.state !== 'pending';
      if (confirming !== history) continue;
      const room = row.chat.roomId;
      if (retryableFailures.has(room)) continue;
      // A disk write begun before suspension may publish after this snapshot.
      // Re-read the head before attempting a later message from the same room.
      if (!current(row)) return true;
      // A cross-device duplicate is already sent; retain its posted marker without polling for an unknown ID.
      if (row.chat.shareToMain?.state === 'sent' && row.chat.shareToMain.messageId === null && !newlyShared.delete(row)) continue;
      // A later rejection cannot disprove a previous POST whose outcome was lost.
      const previouslyStarted = row.enqueueStarted === true;
      if (blocked.has(room)) continue;
      // A second-stage failure must not block unrelated replies in this room.
      if (row.chat.messageId && row.chat.shareToMain && (row.suspended || ['failed', 'unavailable'].includes(row.chat.shareToMain.state))) continue;
      if (row.suspended || row.state === 'failed') { blocked.add(room); continue; }
      const guard = () => {
        if (!current(row) || !deps.canRun()) throw new Error('OUTBOX_OWNER_CHANGED');
        if (revoking.has(room) || client.personalList.hidden(room)) throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
      };
      try {
        await client.syncListState(); guard();
        if (row.chat!.messageId) {
          if (row.chat!.shareToMain?.state === 'pending') {
            try {
              const result = await client.shareToMain(room, row.chat!.messageId!, row.chat!.input.threadRootId!, {
                signal: deps.signal, body: row.chat!.shareToMain.body,
                save: async body => {
                  guard(); row = await store.update(row, { chat: { ...row.chat!, shareToMain: { state: 'pending', body } } }); guard();
                },
              });
              guard(); row = await store.update(row, { chat: { ...row.chat!, shareToMain: { ...row.chat!.shareToMain!, state: 'sent', messageId: result.messageId, error: undefined } } }); guard();
              if (result.messageId === null) newlyShared.add(row);
              void confirm(true).catch(() => undefined);
            } catch (error) {
              if (!current(row)) return deps.current() && deps.canRun();
              if (chatAccessLost(error)) throw error;
              const unavailable = error instanceof Error && error.message === 'SHARE_UNAVAILABLE';
              await store.update(row, { chat: { ...row.chat!, shareToMain: { ...row.chat!.shareToMain!,
                state: unavailable ? 'unavailable' : 'failed', error: unavailable ? 'SHARE_UNAVAILABLE' : 'THREAD_SHARE_FAILED' } } });
              continue;
            }
          }
          if (!history) continue;
          const previous = peekChatMessages(room, row.chat!.input.threadRootId);
          const oldest = previous?.page.messages.reduce<string | undefined>((seq, message) => !seq || BigInt(message.seq) < BigInt(seq) ? message.seq : seq, undefined)
            ?? row.chat!.afterServerSequence;
          const [page, self, actors] = await Promise.all([client.load(room, oldest, row.chat!.input.threadRootId), client.me(), client.actors().catch(() => [])]);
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
          if (await cacheChatMessages(room, { version: 1, page, self, actors })) {
            guard(); await settleChatOutbox(store, room, new Set(page.messages.map(message => message.id)),
              new Set(Object.entries(chatThreadMetadata(page, self).shares).filter(([, share]) => share.bySelf).map(([replyId]) => replyId)));
          }
          continue;
        }
        let input = row.chat!.input;
        if (!row.chat!.body && (input.mentions.all || input.mentions.allBots || input.mentions.botIds.length)) {
          const [members, self] = await Promise.all([client.members(room), client.me()]); guard();
          const joined = members.filter(member => member.state === 'joined');
          if (input.mentions.botIds.some(id => !joined.some(member => member.id === id))) throw new Error('MENTION_UNAVAILABLE');
          const explicit = input.conversationKind === 'direct' ? input.mentions.botIds.filter(id => id !== self) : input.mentions.botIds;
          const recipients = [...explicit, ...joined.filter(member => member.id !== self && ((input.mentions.all && member.kind === 'human') || (input.mentions.allBots && member.kind === 'bot'))).map(member => member.id)];
          input = { ...input, mentions: { ...input.mentions, botIds: [...new Set(recipients)] } };
        }
        row = await store.update(row, { state: 'sending', error: undefined,
          ...(row.chat!.body ? { enqueueStarted: true } : {}) }); guard();
        const receipt = await client.send(room, input, { signal: deps.signal, body: row.chat!.body, save: async body => {
          guard(); row = await store.update(row, { chat: { ...row.chat!, body }, enqueueStarted: true }); guard();
        } });
        guard();
        if (!receipt || typeof receipt.id !== 'string' || !receipt.id) throw new Error('INVALID_CHAT_RECEIPT');
        // Keep the receipt until a durable history page contains the actual message.
        // This closes the restart gap between POST success and the next history read.
        await store.update(row, { state: 'confirming', chat: { ...row.chat!, messageId: receipt.id } });
      } catch (error) {
        if (!current(row)) return deps.current() && deps.canRun();
        if (revoking.has(room)) return;
        const lost = chatAccessLost(error);
        if (lost) revoking.add(room);
        const status = (error as { status?: number })?.status;
        const message = row.chat?.messageId && row.chat.shareToMain
          ? lost ? 'CONVERSATION_NOT_FOUND' : 'THREAD_SHARE_FAILED'
          : error instanceof Error ? error.message : 'CHAT_SEND_FAILED';
        const refused = (status !== undefined && status >= 400 && status < 500 && ![401, 408, 429].includes(status))
          || ['MENTION_UNAVAILABLE', 'QUOTE_UNAVAILABLE', 'ALL_BOTS_MENTION_DISABLED', 'ALL_HUMANS_MENTION_FORBIDDEN'].includes(message);
        blocked.add(room);
        if (!refused) retryableFailures.add(room);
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
      }
    }
  };
  // A slow cache fill holds only the history pass. A wake during transmission
  // is retained only for a change in sendable work, never for our own retry writes.
  let historyWork: Promise<void> | undefined;
  function lane(history: boolean) {
    let running: Promise<void> | undefined;
    let again = false;
    return (wake: boolean) => {
      if (running) {
        again ||= wake;
        return running;
      }
      // A rescan handles new or stale rows within this drain. Retry a failed
      // room only on a subsequent drain, as with an ordinary timer wake.
      const retryableFailures = new Set<string>();
      running = (async () => {
        try {
          do {
            again = false;
            if (await pass(history, retryableFailures)) again = true;
          } while (again && deps.current() && deps.canRun());
        } finally { running = undefined; }
      })();
      if (history) historyWork = running;
      return running;
    };
  }
  const send = lane(false);
  const confirm = lane(true);
  return { send, confirm, run: async () => { await Promise.all([confirm(false), send(false)]); await historyWork; } };
}
