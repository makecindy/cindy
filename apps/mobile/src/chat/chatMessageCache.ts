import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';
import { HISTORY_DISK_ITEM_BYTES, historyValueBytes } from '@/session/historyDiskStore';
import { clearConversationDisk, historyDiskAuthority, readConversationDisk, writeConversationDisk } from '@/session/remoteHistoryDiskCache';
import { forgetChatServerMediaRoom } from './chatServerMediaCache';
import type { ChatActor, ChatMessage, ChatPage, ThreadBackfill } from './chatServerClient';

export interface CachedChatPage { version: 1; page: ChatPage; self: string; actors: ChatActor[] }
export interface CachedChatThreadIndex { version: 1; roomId: string; cursor: string; revision?: string; mentionVersion: string; result: ThreadBackfill }
interface SerializedChatThreadIndex { version: 1; roomId: string; cursor: string; revision?: string; mentionVersion: string; messages: ChatMessage[]; roots: Record<string, ChatMessage | null>; retryRoots: string[]; pendingEdits: string[] }
const device = 'chat-server';
const SHRINK_CHAT_MESSAGE_COUNTS = [100, 50, 20, 10, 5, 1] as const;

function isCachedChatPage(value: unknown): value is CachedChatPage {
  return !!value && typeof value === 'object' && 'page' in value && !!(value as CachedChatPage).page
    && Array.isArray((value as CachedChatPage).page.messages);
}

/** Progressively shrink oversized chat pages so the latest window stays fresh on disk. */
function shrinkChatValueForDisk(value: unknown): unknown {
  if (historyValueBytes(value, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return value;
  if (!isCachedChatPage(value)) return value;
  const { cachedMessages: _cached, messageUpdates: _updates, ...leanPage } = value.page;
  const stripped: CachedChatPage = { ...value, page: leanPage };
  if (historyValueBytes(stripped, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return stripped;
  const { threadRootId, messages } = leanPage;
  const root = threadRootId ? messages.find(message => message.id === threadRootId) : undefined;
  const timeline = root ? messages.filter(message => message.id !== threadRootId) : messages;
  for (const keep of SHRINK_CHAT_MESSAGE_COUNTS) {
    if (timeline.length <= keep) continue;
    const keptTimeline = timeline.slice(0, keep);
    const oldestKept = keptTimeline.at(-1);
    const nextMessages = root ? [...keptTimeline, root] : keptTimeline;
    const candidate: CachedChatPage = {
      ...stripped,
      page: {
        ...leanPage,
        messages: nextMessages,
        before: oldestKept ? oldestKept.seq : leanPage.before,
      },
    };
    if (historyValueBytes(candidate, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return candidate;
  }
  return stripped;
}

let owner = getMobileAuthOwner();
const memory = new Map<string, CachedChatPage>();
const threadIndexMemory = new Map<string, CachedChatThreadIndex>();
const revisions = new Map<string, number>();
const invalidated = new Set<(roomId: string) => void>();
/** Serializing a whole page belongs after the screen has drawn it, and once per burst: a read
 * and the thread summaries that follow it replace the same page within a moment. */
const DISK_WRITE_DELAY_MS = 400;
type Authority = ReturnType<typeof historyDiskAuthority>;
const queued = new Map<string, { value: unknown; authority: Authority; settle: Array<(saved: boolean) => void>; timer: ReturnType<typeof setTimeout> }>();
const inFlightWrites = new Set<Promise<unknown>>();
function writeQueued(key: string): Promise<boolean> {
  const entry = queued.get(key);
  if (!entry) return Promise.resolve(false);
  queued.delete(key); clearTimeout(entry.timer);
  // The newest page speaks for every page it replaced while waiting.
  const write = writeConversationDisk(entry.authority, shrinkChatValueForDisk(entry.value)).catch(() => false)
    .then(saved => { for (const settle of entry.settle) settle(saved); return saved; });
  inFlightWrites.add(write);
  void write.finally(() => { inFlightWrites.delete(write); });
  return write;
}
/** Commit pages still waiting for their turn and await already in-flight disk writes. */
export async function flushChatMessageCache(): Promise<void> {
  while (queued.size > 0 || inFlightWrites.size > 0) {
    const pending: Array<Promise<unknown>> = [...inFlightWrites];
    for (const key of [...queued.keys()]) {
      pending.push(writeQueued(key));
    }
    await Promise.allSettled(pending);
  }
}
registerBackgroundCacheFlusher('chat-messages', flushChatMessageCache);
export function subscribeChatInvalidation(listener: (roomId: string) => void) {
  invalidated.add(listener); return () => { invalidated.delete(listener); };
}
function own() {
  if (!isMobileAuthOwnerCurrent(owner)) { owner = getMobileAuthOwner(); memory.clear(); threadIndexMemory.clear(); revisions.clear(); }
}
const keyFor = (roomId: string, threadRootId?: string) => JSON.stringify([roomId, threadRootId ?? null]);
/** Captured before async work so a later room purge also fences its memory writes. */
export function chatMessageCacheAuthority(roomId: string, threadRootId?: string) {
  return historyDiskAuthority(device, keyFor(roomId, threadRootId));
}
const threadIndexKeyFor = (roomId: string) => JSON.stringify([roomId, '__thread_index__']);
function validThreadIndex(value: unknown): value is SerializedChatThreadIndex {
  const e = value as SerializedChatThreadIndex | null;
  return e?.version === 1 && typeof e.roomId === 'string' && typeof e.cursor === 'string' && /^\d{1,30}$/.test(e.cursor) && typeof e.mentionVersion === 'string'
    && Array.isArray(e.messages) && !!e.roots && typeof e.roots === 'object' && !Array.isArray(e.roots)
    && Array.isArray(e.retryRoots) && Array.isArray(e.pendingEdits);
}
const MAX_THREAD_INDEX_MEMORY_ROOMS = 8;
function rememberThreadIndex(key: string, value: CachedChatThreadIndex): void {
  threadIndexMemory.delete(key);
  threadIndexMemory.set(key, value);
  while (threadIndexMemory.size > MAX_THREAD_INDEX_MEMORY_ROOMS) {
    const oldest = threadIndexMemory.keys().next().value;
    if (oldest === undefined) break;
    threadIndexMemory.delete(oldest);
  }
}
export function peekChatThreadIndex(roomId: string): CachedChatThreadIndex | null {
  own();
  if (!owner.accountId) return null;
  const key = threadIndexKeyFor(roomId);
  const value = threadIndexMemory.get(key) ?? null;
  if (value) rememberThreadIndex(key, value);
  return value;
}
export async function readChatThreadIndex(roomId: string): Promise<CachedChatThreadIndex | null> {
  own();
  const key = threadIndexKeyFor(roomId);
  if (threadIndexMemory.has(key)) return peekChatThreadIndex(roomId);
  const rev = revisions.get(key) ?? 0; revisions.set(key, rev);
  const authority = historyDiskAuthority(device, key);
  const v = await readConversationDisk(authority, validThreadIndex);
  if (!authority.current() || rev !== (revisions.get(key) ?? 0)) return null;
  if (v && v.roomId === roomId) {
    rememberThreadIndex(key, {
      version: 1, roomId: v.roomId, cursor: v.cursor, ...(v.revision !== undefined ? { revision: v.revision } : {}), mentionVersion: v.mentionVersion,
      result: { messages: v.messages, roots: v.roots, retryRoots: v.retryRoots, pendingEdits: new Set(v.pendingEdits) },
    });
  }
  return peekChatThreadIndex(roomId);
}
export function cacheChatThreadIndex(roomId: string, value: CachedChatThreadIndex): void {
  own();
  const key = threadIndexKeyFor(roomId);
  const authority = historyDiskAuthority(device, key);
  if (!authority.current()) return;
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  rememberThreadIndex(key, value);
  const serialized: SerializedChatThreadIndex = {
    version: 1, roomId: value.roomId, cursor: value.cursor, ...(value.revision !== undefined ? { revision: value.revision } : {}), mentionVersion: value.mentionVersion,
    messages: value.result.messages, roots: value.result.roots, retryRoots: value.result.retryRoots, pendingEdits: [...value.result.pendingEdits],
  };
  const waiting = queued.get(key);
  if (waiting) { waiting.value = serialized; waiting.authority = authority; }
  else queued.set(key, { value: serialized, authority, settle: [], timer: setTimeout(() => writeQueued(key), DISK_WRITE_DELAY_MS) });
}
export function forgetChatThreadIndex(roomId: string): void {
  own();
  const key = threadIndexKeyFor(roomId);
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  threadIndexMemory.delete(key);
  const waiting = queued.get(key);
  if (waiting) { queued.delete(key); clearTimeout(waiting.timer); for (const settle of waiting.settle) settle(false); }
}
function valid(value: unknown): value is CachedChatPage {
  const entry = value as CachedChatPage | null;
  return entry?.version === 1 && typeof entry.self === 'string' && Array.isArray(entry.actors)
    && entry.actors.every(actor => actor && typeof actor.id === 'string')
    && typeof entry.page?.snapshot?.room?.id === 'string' && typeof entry.page.snapshot.room.name === 'string'
    && Array.isArray(entry.page.snapshot.members) && entry.page.snapshot.members.every(member => member
      && typeof member.id === 'string' && typeof member.name === 'string' && typeof member.state === 'string')
    && (entry.page.before === null || typeof entry.page.before === 'string')
    && Array.isArray(entry.page.messages) && entry.page.messages.every(message => message
      && typeof message.id === 'string' && /^\d{1,30}$/.test(message.seq) && typeof message.authorId === 'string'
      && typeof message.author?.kind === 'string' && typeof message.author.name === 'string'
      && Array.isArray(message.content) && message.content.every(block => block && typeof block.type === 'string'));
}
export function peekChatMessages(roomId: string, threadRootId?: string): CachedChatPage | null {
  own(); return owner.accountId ? memory.get(keyFor(roomId, threadRootId)) ?? null : null;
}
export async function readChatMessages(roomId: string, threadRootId?: string): Promise<CachedChatPage | null> {
  own();
  const key = keyFor(roomId, threadRootId);
  if (memory.has(key)) return memory.get(key)!;
  const revision = revisions.get(key) ?? 0;
  revisions.set(key, revision);
  const authority = historyDiskAuthority(device, key);
  const value = await readConversationDisk(authority, valid);
  if (!authority.current() || revision !== (revisions.get(key) ?? 0)) return null;
  if (value && value.page.snapshot.room.id === roomId && value.page.threadRootId === threadRootId) memory.set(key, value);
  return peekChatMessages(roomId, threadRootId);
}
/** `afterPaint` is for a screen refreshing what it shows: memory is updated now, the disk a
 * moment later and once per burst. Callers that act on the saved copy (the outbox) write now. */
export async function cacheChatMessages(roomId: string, value: CachedChatPage, afterPaint = false): Promise<boolean> {
  own();
  const key = keyFor(roomId, value.page.threadRootId);
  const authority = chatMessageCacheAuthority(roomId, value.page.threadRootId);
  if (!authority.current()) return false;
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  memory.set(key, value);
  return new Promise<boolean>(resolve => {
    const waiting = queued.get(key);
    if (waiting) { waiting.value = value; waiting.authority = authority; waiting.settle.push(resolve); }
    else queued.set(key, { value, authority, settle: [resolve], timer: setTimeout(() => writeQueued(key), DISK_WRITE_DELAY_MS) });
    if (!afterPaint) writeQueued(key);
  });
}
/** Membership loss clears every opened thread too, and invalidates delayed hydration. */
export async function forgetChatMessages(roomId: string): Promise<void> {
  own();
  forgetChatServerMediaRoom(roomId);
  forgetChatThreadIndex(roomId);
  const keys = new Set([...memory.keys(), ...revisions.keys(), keyFor(roomId)]);
  for (const key of keys) {
    if (JSON.parse(key)[0] !== roomId) continue;
    revisions.set(key, (revisions.get(key) ?? 0) + 1); memory.delete(key);
    // A page waiting for its write must not land after the room was forgotten.
    const waiting = queued.get(key);
    if (waiting) { queued.delete(key); clearTimeout(waiting.timer); for (const settle of waiting.settle) settle(false); }
  }
  invalidated.forEach(listener => listener(roomId));
  await clearConversationDisk(roomId);
}
