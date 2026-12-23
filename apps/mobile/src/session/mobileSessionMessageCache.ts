import AsyncStorage from '@react-native-async-storage/async-storage';
import { messageCacheStorage } from './messageCacheStorage';
import { oncePerInstall } from './oncePerInstall';
import { nextHistoryCacheReceipt, historyCacheReceiptFollows, type HistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { compareMessageOrder, MESSAGE_PAGE_SIZE } from '@/session/messagePaging';
import type { RemoteMessage } from '@/session/types';

const STORAGE_KEY_PREFIX = 'xdt.mobileSessionMessageCache.v1';
const LEGACY_SWEEP_MARKER = 'cindy.mobile.session-message-cache.legacy-swept.v1';
export const MAX_CACHED_SESSION_MESSAGES = MESSAGE_PAGE_SIZE;
export const MAX_CACHED_MESSAGE_CONTENT_CHARS = 200000;
const HEAVY_BLOB_KEYS = new Set(['base64']);
const MAX_CONTENT_DEPTH = 12;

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
  completion: Promise<void>;
}
const pendingListWrites = new Map<string, PendingListWrite>();

function enqueueCacheOperation(key: string, operation: () => Promise<void>): Promise<void> {
  pendingListWrites.delete(key);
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

export async function cacheSessionListMessage(deviceId: string, sessionId: string, message: RemoteMessage): Promise<void> {
  const authority = captureSessionMessageCacheWriteAuthority(deviceId, sessionId);
  if (!authority) return;
  const pending = pendingListWrites.get(authority.key);
  if (pending && isSessionMessageCacheWriteAuthorityCurrent(pending.authority)) {
    pending.messages.push(message);
    return pending.completion;
  }
  const batch: PendingListWrite = { authority, messages: [message], completion: Promise.resolve() };
  batch.completion = enqueueCacheOperation(authority.key, async () => {
    if (pendingListWrites.get(authority.key) === batch) pendingListWrites.delete(authority.key);
    if (!isSessionMessageCacheWriteAuthorityCurrent(authority)) return;
    const raw = await messageCacheStorage.getItem(authority.key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    let messages = normalizeCachedMessages(isRecord(parsed) && Array.isArray(parsed.messages)
      ? parsed.messages : Array.isArray(parsed) ? parsed : []);
    for (const incoming of batch.messages) {
      messages = normalizeCachedMessages([...messages.filter(row =>
        row.id !== incoming.id && (!incoming.clientId || row.clientId !== incoming.clientId)), incoming]);
    }
    if (!isSessionMessageCacheWriteAuthorityCurrent(authority)) return;
    await messageCacheStorage.setItem(authority.key, JSON.stringify({ version: 1, updatedAt: Date.now(), messages }));
  });
  pendingListWrites.set(authority.key, batch);
  return batch.completion;
}

export function clearCachedSessionMessages(): Promise<void> {
  if (activeGlobalClear) return activeGlobalClear;
  globalWriteEpoch += 1;
  globalClearInProgress = true;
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

export function migrateLegacySessionMessageCache(): Promise<void> {
  return oncePerInstall(AsyncStorage, LEGACY_SWEEP_MARKER, async () => {
    const keys = await messageCacheStorage.legacyKeys(STORAGE_KEY_PREFIX);
    for (const key of keys) {
      if (globalClearInProgress) return false;
      const globalEpoch = globalWriteEpoch;
      const keyEpoch = keyWriteEpochs.get(key) ?? 0;
      await enqueueCacheOperation(key, async () => {
        if (globalEpoch !== globalWriteEpoch || keyEpoch !== (keyWriteEpochs.get(key) ?? 0)) return;
        await messageCacheStorage.migrateLegacy(key);
      });
    }
    return keys.length === 0 || (await messageCacheStorage.legacyKeys(STORAGE_KEY_PREFIX)).length === 0;
  });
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
