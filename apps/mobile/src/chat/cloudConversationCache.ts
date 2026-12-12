import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { HISTORY_DISK_ITEM_BYTES, historyValueBytes } from '@/session/historyDiskStore';
import { clearHistoryDisk, historyDiskAuthority, readConversationDisk, writeConversationDisk } from '@/session/remoteHistoryDiskCache';
import type { ChatMessage } from './chatServerClient';

export interface CachedCloudConversation { roomId: string; messages: ChatMessage[]; before: string | null; historyRevision?: string }
const namespace = 'cloud-companion';
const SHRINK_CLOUD_MESSAGE_COUNTS = [100, 50, 20, 10, 5, 1] as const;

function shrinkCloudConversationForDisk(page: CachedCloudConversation): CachedCloudConversation {
  const lean: CachedCloudConversation = {
    roomId: page.roomId,
    messages: page.messages,
    before: page.before,
    ...(page.historyRevision !== undefined ? { historyRevision: page.historyRevision } : {}),
  };
  if (historyValueBytes(lean, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return lean;
  for (const keep of SHRINK_CLOUD_MESSAGE_COUNTS) {
    if (lean.messages.length <= keep) continue;
    const messages = lean.messages.slice(0, keep);
    const oldest = messages.at(-1);
    const candidate: CachedCloudConversation = {
      ...lean,
      messages,
      before: oldest ? oldest.seq : lean.before,
    };
    if (historyValueBytes(candidate, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return candidate;
  }
  return lean;
}

export const MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES = 16;
let owner = getMobileAuthOwner();
const pages = new Map<string, CachedCloudConversation>();
const invalidated = new Set<(actorId: string) => void>();
function rememberCloudConversation(actorId: string, page: CachedCloudConversation): void {
  pages.delete(actorId);
  pages.set(actorId, page);
  while (pages.size > MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES) {
    const oldest = pages.keys().next().value;
    if (oldest === undefined) break;
    pages.delete(oldest);
  }
}
export function subscribeCloudConversationInvalidation(listener: (actorId: string) => void) {
  invalidated.add(listener); return () => { invalidated.delete(listener); };
}
function own() { if (!isMobileAuthOwnerCurrent(owner)) { owner = getMobileAuthOwner(); pages.clear(); } }
export function peekCloudConversation(actorId: string) {
  own();
  if (!owner.accountId) return null;
  const cached = pages.get(actorId) ?? null;
  if (cached) rememberCloudConversation(actorId, cached);
  return cached;
}
export async function readCloudConversation(actorId: string) {
  own();
  const cached = peekCloudConversation(actorId);
  if (cached) return cached;
  const authority = historyDiskAuthority(namespace, actorId);
  const saved = await readConversationDisk(authority, (value): value is CachedCloudConversation => {
    const page = value as CachedCloudConversation | null;
    return !!page && typeof page.roomId === 'string' && (page.before === null || typeof page.before === 'string')
      && Array.isArray(page.messages) && page.messages.every(message => message && typeof message.id === 'string'
        && /^\d{1,30}$/.test(message.seq) && typeof message.authorId === 'string' && !!message.author
        && typeof message.author.name === 'string' && Array.isArray(message.content));
  });
  if (saved && authority.current() && !pages.has(actorId)) rememberCloudConversation(actorId, saved);
  return authority.current() ? peekCloudConversation(actorId) : null;
}
export async function cacheCloudConversation(actorId: string, page: CachedCloudConversation) {
  own();
  const authority = historyDiskAuthority(namespace, actorId);
  if (!authority.current()) return;
  rememberCloudConversation(actorId, page);
  await writeConversationDisk(authority, shrinkCloudConversationForDisk(page));
}
export function forgetCloudConversation(actorId: string) {
  own(); pages.delete(actorId);
  invalidated.forEach(listener => listener(actorId));
  return clearHistoryDisk(namespace, actorId);
}
