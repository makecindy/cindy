import { messageCacheStorage } from './messageCacheStorage';
import { registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import { nextHistoryCacheReceipt, historyCacheReceiptFollows, type HistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { compareMessageOrder, MESSAGE_PAGE_SIZE } from '@/session/messagePaging';
import type { RemoteMessage } from '@/session/types';

const STORAGE_KEY_PREFIX = 'xdt.mobileSessionMessageCache.v1';
export const MAX_CACHED_SESSION_MESSAGES = MESSAGE_PAGE_SIZE;
export const MAX_CACHED_MESSAGE_CONTENT_CHARS = 200000;
const HEAVY_BLOB_KEYS = new Set(['base64']);
const MAX_CONTENT_DEPTH = 12;
export const SESSION_MESSAGE_FLUSH_DELAY_MS = 300;
export const SESSION_MESSAGE_FLUSH_MAX_WAIT_MS = 2000;

type StoredSessionMessageCache = {
  version: 1;
  updatedAt: number;
  messages: RemoteMessage[];
};

const pendingOperations = new Map<string, Promise<void>>();
const keyWriteEpochs = new Map<string, number>();
let globalWriteEpoch = 0;
let globalClearInProgress = false;
let activeGlobalClear: Promise<void> | null = null;

export interface SessionMessageCacheWriteAuthority {
  readonly capturedReceipt: HistoryCacheReceipt;
  readonly key: string;
  readonly owner: MobileAuthOwnerGeneration;
  readonly globalEpoch: number;
  readonly keyEpoch: number;
}

interface PendingListWrite {
  authority: SessionMessageCacheWriteAuthority;
  messages: RemoteMessage[];
  timer: ReturnType<typeof setTimeout> | null;
  deadline: number;
  completion: Promise<void>;
  settle: () => void;
}
const pendingListWrites = new Map<string, PendingListWrite>();

function createPendingListWrite(authority: SessionMessageCacheWriteAuthority): PendingListWrite {
  let settle: () => void = () => undefined;
  const completion = new Promise<void>((resolve) => { settle = resolve; });
  return {
    authority,
    messages: [],
    timer: null,
    deadline: Date.now() + SESSION_MESSAGE_FLUSH_MAX_WAIT_MS,
    completion,
    settle,
  };
}

function enqueueCacheOperation(key: string, operation: () => Promise<void>): Promise<void> {
  const pendingBatch = pendingListWrites.get(key);
  if (pendingBatch) flushPendingListWrite(key, pendingBatch);
  const previous = pendingOperations.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation).catch(() => undefined);
  pendingOperations.set(key, next);
  void next.finally(() => {
    if (pendingOperations.get(key) === next) pendingOperations.delete(key);
  });
  return next;
}

export function isSessionMessageCacheWriteAuthorityCurrent(
  authority: SessionMessageCacheWriteAuthority | null | undefined,
): authority is SessionMessageCacheWriteAuthority {
  if (!authority) return false;
  return isMobileAuthOwnerCurrent(authority.owner)
    && authority.globalEpoch === globalWriteEpoch
    && authority.keyEpoch === (keyWriteEpochs.get(authority.key) ?? 0);
}

export function captureSessionMessageCacheWriteAuthority(
  deviceId: string,
  sessionId: string,
): SessionMessageCacheWriteAuthority | null {
  if (globalClearInProgress) return null;
  const owner = getMobileAuthOwner();
  if (!owner.accountKey) return null;
  const key = safeStorageKey(deviceId, sessionId);
  if (!key) return null;
  return {
    capturedReceipt: nextHistoryCacheReceipt(),
    key,
    owner,
    globalEpoch: globalWriteEpoch,
    keyEpoch: keyWriteEpochs.get(key) ?? 0,
  };
}

export async function cacheSessionMessagesIfCurrent(
  authority: SessionMessageCacheWriteAuthority | null,
  messages: readonly RemoteMessage[],
  preserveLaterReceipts = true,
): Promise<boolean> {
  if (!isSessionMessageCacheWriteAuthorityCurrent(authority)) return false;
  let normalized = normalizeCachedMessages(messages);
  let written = false;
  await enqueueCacheOperation(authority.key, async () => {
    if (!isSessionMessageCacheWriteAuthorityCurrent(authority)) return;
    if (normalized.length === 0) {
      await messageCacheStorage.removeItem(authority.key);
      return;
    }
    let previous: unknown = null;
    if (preserveLaterReceipts) {
      const raw = await messageCacheStorage.getItem(authority.key);
      try { previous = raw ? JSON.parse(raw) : null; } catch { }
    }
    const normalizedKeys = new Set(normalized.map(messageKey));
    const arrivals = isRecord(previous) && Array.isArray(previous.messages)
      ? normalizeCachedMessages(previous.messages).filter(row =>
        (isLocalSessionMessage(row) && !normalizedKeys.has(messageKey(row)))
        || historyCacheReceiptFollows(row.cacheReceipt, authority.capturedReceipt)) : [];
    if (!isSessionMessageCacheWriteAuthorityCurrent(authority)) return;
    normalized = normalizeCachedMessages([...normalized, ...arrivals]);
    const payload: StoredSessionMessageCache = {
      version: 1,
      updatedAt: Date.now(),
      messages: normalized,
    };
    await messageCacheStorage.setItem(authority.key, JSON.stringify(payload));
    written = true;
  });
  return written && isSessionMessageCacheWriteAuthorityCurrent(authority);
}

export async function replaceCachedSessionMessages(
  deviceId: string,
  sessionId: string,
  messages: readonly RemoteMessage[],
): Promise<boolean> {
  const key = safeStorageKey(deviceId, sessionId);
  if (!key) return false;
  keyWriteEpochs.set(key, (keyWriteEpochs.get(key) ?? 0) + 1);
  const authority = captureSessionMessageCacheWriteAuthority(deviceId, sessionId);
  return cacheSessionMessagesIfCurrent(authority, messages, false);
}

export function isLocalSessionMessage(message: RemoteMessage): boolean {
  return messageKey(message).startsWith('mobile-system-');
}

export async function retireCoveredSessionMessages(
  authority: SessionMessageCacheWriteAuthority | null,
  receipt: HistoryCacheReceipt,
  isHistoryCurrent: () => boolean = () => true,
): Promise<void> {
  if (!isSessionMessageCacheWriteAuthorityCurrent(authority)) return;
  const canRetire = () => isHistoryCurrent() && isSessionMessageCacheWriteAuthorityCurrent(authority);
  await enqueueCacheOperation(authority.key, async () => {
    if (!canRetire()) return;
    const raw = await messageCacheStorage.getItem(authority.key);
    if (!raw || !canRetire()) return;
    const parsed: unknown = JSON.parse(raw);
    const rows = normalizeCachedMessages(isRecord(parsed) && Array.isArray(parsed.messages)
      ? parsed.messages : Array.isArray(parsed) ? parsed : []);
    const retained = rows.filter(row => isLocalSessionMessage(row) || historyCacheReceiptFollows(row.cacheReceipt, receipt));
    if (retained.length === rows.length) return;
    if (retained.length === 0) await messageCacheStorage.removeItem(authority.key);
    else await messageCacheStorage.setItem(authority.key, JSON.stringify({ version: 1, updatedAt: Date.now(), messages: retained }));
  });
}

export async function hasCachedSessionMessages(
  deviceId: string,
  sessionId: string,
): Promise<boolean> {
  const authority = captureSessionMessageCacheWriteAuthority(deviceId, sessionId);
  if (!authority) return false;
  let exists = false;
  await enqueueCacheOperation(authority.key, async () => {
    if (!isSessionMessageCacheWriteAuthorityCurrent(authority)) return;
    if (typeof messageCacheStorage.hasItem === 'function') {
      exists = await messageCacheStorage.hasItem(authority.key);
      return;
    }
    exists = (await messageCacheStorage.getItem(authority.key)) !== null;
  });
  return exists && isSessionMessageCacheWriteAuthorityCurrent(authority);
}

export async function getCachedSessionMessages(
  deviceId: string,
  sessionId: string,
): Promise<RemoteMessage[]> {
  const authority = captureSessionMessageCacheWriteAuthority(deviceId, sessionId);
  if (!authority) return [];
  let messages: RemoteMessage[] = [];
  await enqueueCacheOperation(authority.key, async () => {
    if (!isSessionMessageCacheWriteAuthorityCurrent(authority)) return;
    const raw = await messageCacheStorage.getItem(authority.key);
    if (!raw || !isSessionMessageCacheWriteAuthorityCurrent(authority)) return;
    const parsed: unknown = JSON.parse(raw);
    const list = isRecord(parsed) && Array.isArray(parsed.messages)
      ? parsed.messages : Array.isArray(parsed) ? parsed : [];
    messages = normalizeCachedMessages(list);
  });
  return isSessionMessageCacheWriteAuthorityCurrent(authority) ? messages : [];
}

export async function cacheSessionMessages(
  deviceId: string,
  sessionId: string,
  messages: readonly RemoteMessage[],
): Promise<void> {
  const authority = captureSessionMessageCacheWriteAuthority(deviceId, sessionId);
  await cacheSessionMessagesIfCurrent(authority, messages);
}

function schedulePendingListWriteFlush(key: string, batch: PendingListWrite): void {
  const delay = Math.max(0, Math.min(SESSION_MESSAGE_FLUSH_DELAY_MS, batch.deadline - Date.now()));
  if (batch.timer) clearTimeout(batch.timer);
  batch.timer = setTimeout(() => flushPendingListWrite(key, batch), delay);
}

function dropPendingListWrite(key: string, batch: PendingListWrite): void {
  if (batch.timer) { clearTimeout(batch.timer); batch.timer = null; }
  if (pendingListWrites.get(key) === batch) pendingListWrites.delete(key);
  batch.settle();
}

function flushPendingListWrite(key: string, batch: PendingListWrite): void {
  if (pendingListWrites.get(key) !== batch) return;
  if (batch.timer) { clearTimeout(batch.timer); batch.timer = null; }
  pendingListWrites.delete(key);
  void enqueueCacheOperation(key, async () => {
    if (!isSessionMessageCacheWriteAuthorityCurrent(batch.authority)) return;
    const raw = await messageCacheStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const stored = isRecord(parsed) && Array.isArray(parsed.messages)
      ? parsed.messages : Array.isArray(parsed) ? parsed : [];
    const messages = mergeBatchedMessages(normalizeCachedMessages(stored), batch.messages);
    if (!isSessionMessageCacheWriteAuthorityCurrent(batch.authority)) return;
    await messageCacheStorage.setItem(key, JSON.stringify({ version: 1, updatedAt: Date.now(), messages }));
  }).finally(() => { batch.settle(); });
}

function mergeBatchedMessages(previous: readonly RemoteMessage[], incoming: readonly RemoteMessage[]): RemoteMessage[] {
  if (incoming.length === 0) return normalizeCachedMessages(previous);
  let messages = normalizeCachedMessages(previous);
  for (const message of incoming) {
    messages = normalizeCachedMessages([
      ...messages.filter(row => row.id !== message.id && (!message.clientId || row.clientId !== message.clientId)),
      message,
    ]);
  }
  return messages;
}

export async function cacheSessionListMessage(deviceId: string, sessionId: string, message: RemoteMessage): Promise<void> {
  const authority = captureSessionMessageCacheWriteAuthority(deviceId, sessionId);
  if (!authority) return;
  const pending = pendingListWrites.get(authority.key);
  if (pending && isSessionMessageCacheWriteAuthorityCurrent(pending.authority)) {
    pending.messages.push(message);
    schedulePendingListWriteFlush(authority.key, pending);
    return pending.completion;
  }
  if (pending) dropPendingListWrite(authority.key, pending);
  const batch = createPendingListWrite(authority);
  batch.messages.push(message);
  pendingListWrites.set(authority.key, batch);
  schedulePendingListWriteFlush(authority.key, batch);
  return batch.completion;
}

export async function flushSessionListMessageWrites(): Promise<void> {
  for (const batch of [...pendingListWrites.values()]) flushPendingListWrite(batch.authority.key, batch);
  await Promise.all([...pendingOperations.values()].map((operation) => operation.catch(() => undefined)));
}

registerBackgroundCacheFlusher('session-messages', flushSessionListMessageWrites);

export function clearCachedSessionMessages(): Promise<void> {
  if (activeGlobalClear) return activeGlobalClear;
  globalWriteEpoch += 1;
  globalClearInProgress = true;
  for (const [key, batch] of [...pendingListWrites.entries()]) dropPendingListWrite(key, batch);
  activeGlobalClear = (async () => {
    await Promise.all([...pendingOperations.values()].map((operation) =>
      operation.catch(() => undefined)));
    await messageCacheStorage.clear(STORAGE_KEY_PREFIX);
    keyWriteEpochs.clear();
  })().finally(() => {
    globalClearInProgress = false;
    activeGlobalClear = null;
  });
  return activeGlobalClear;
}

export async function migrateLegacySessionMessageCache(): Promise<void> {
  for (const key of await messageCacheStorage.legacyKeys(STORAGE_KEY_PREFIX)) {
    if (globalClearInProgress) return;
    const globalEpoch = globalWriteEpoch;
    const keyEpoch = keyWriteEpochs.get(key) ?? 0;
    await enqueueCacheOperation(key, async () => {
      if (globalEpoch !== globalWriteEpoch || keyEpoch !== (keyWriteEpochs.get(key) ?? 0)) return;
      await messageCacheStorage.migrateLegacy(key);
    });
  }
}

function normalizeCachedMessages(input: readonly unknown[]): RemoteMessage[] {
  const byKey = new Map<string, RemoteMessage>();
  for (const item of input) {
    const message = coerceRemoteMessage(item);
    if (!message) continue;
    byKey.set(messageKey(message), message);
  }
  const sorted = [...byKey.values()].sort(compareMessageOrder);
  const protectedRows = sorted.filter(isLocalSessionMessage);
  const protectedKeys = new Set(protectedRows.map(messageKey));
  const latestRows = sorted
    .filter((message) => !protectedKeys.has(messageKey(message)))
    .slice(-MAX_CACHED_SESSION_MESSAGES);
  return [...protectedRows, ...latestRows].sort(compareMessageOrder);
}

function messageKey(message: RemoteMessage): string {
  return message.id || message.clientId || `${message.role}:${message.createdAt}`;
}

function coerceRemoteMessage(item: unknown): RemoteMessage | null {
  if (!isRecord(item)) return null;
  const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
  if (!createdAt) return null;
  const id = typeof item.id === 'string' ? item.id : '';
  const clientId = typeof item.clientId === 'string' ? item.clientId : '';
  if (!id && !clientId) return null;
  return { ...item, content: sanitizeContentForCache(item.content) } as unknown as RemoteMessage;
}

function sanitizeContentForCache(content: unknown): unknown {
  return stripHeavyContent(content, 0);
}

function stripHeavyContent(value: unknown, depth: number): unknown {
  if (depth > MAX_CONTENT_DEPTH) return undefined;
  if (typeof value === 'string') return sanitizeContentString(value, depth);
  if (Array.isArray(value)) return value.map((item) => stripHeavyContent(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value)) {
      if (HEAVY_BLOB_KEYS.has(key)) continue;
      out[key] = stripHeavyContent(raw, depth + 1);
    }
    return out;
  }
  return value;
}

function sanitizeContentString(value: string, depth: number): string {
  if (value.startsWith('data:') && value.includes(';base64,')) return '';
  if (value.length > MAX_CACHED_MESSAGE_CONTENT_CHARS || (value.length > 16_000 && value.includes('base64'))) {
    const parsed = tryParseJson(value);
    if (parsed !== undefined) {
      try {
        return JSON.stringify(stripHeavyContent(parsed, depth + 1)) ?? '';
      } catch {
        return value.slice(0, MAX_CACHED_MESSAGE_CONTENT_CHARS);
      }
    }
    return value.slice(0, MAX_CACHED_MESSAGE_CONTENT_CHARS);
  }
  return value;
}

function tryParseJson(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function safeStorageKey(deviceId: string, sessionId: string): string | null {
  const host = deviceId.trim();
  const session = sessionId.trim();
  if (!host || !session) return null;
  return `${STORAGE_KEY_PREFIX}.${sanitizeSegment(host)}.${fnv1a(host)}.${sanitizeSegment(session)}.${fnv1a(session)}`;
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'x';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export const __testing = {
  storageKeyPrefix: STORAGE_KEY_PREFIX,
  safeStorageKey,
  normalizeCachedMessages,
  sanitizeContentForCache,
};
