import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from './mobileColdStartCache';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteSession } from './types';

export interface SideChatsCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

export interface CachedSideChatsEntry {
  rows: RemoteSession[];
  parent: RemoteSession | null;
  confirmedHostIds?: string[];
  count?: number;
  updatedAt: number;
}

const MAX_SIDE_CHAT_ENTRIES = 64;
const SIDE_CHAT_CACHE_TTL_MS = 10 * 60 * 1000;

const cache = new Map<string, CachedSideChatsEntry>();

let lastOwnerKey = '';
let lastOwnerGen = -1;
let lastRelayKey = '';
let lastRelayGen = -1;

function currentRelayKey(): string {
  return coldStartRelayKey(getActiveSelfHostedRelay());
}

function syncScope(): void {
  const owner = getMobileAuthOwner();
  const relayKey = currentRelayKey();
  const relayGen = getSelfHostedRelayRouteGeneration();
  if (
    owner.accountKey !== lastOwnerKey
    || owner.generation !== lastOwnerGen
    || relayKey !== lastRelayKey
    || relayGen !== lastRelayGen
  ) {
    cache.clear();
    lastOwnerKey = owner.accountKey;
    lastOwnerGen = owner.generation;
    lastRelayKey = relayKey;
    lastRelayGen = relayGen;
  }
}

export function clearSideChatsCache(): void {
  cache.clear();
}

export function captureSideChatsCacheScope(): SideChatsCacheScope | null {
  syncScope();
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: currentRelayKey(),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

export function isSideChatsCacheScopeCurrent(
  scope: SideChatsCacheScope | null,
): scope is SideChatsCacheScope {
  if (!scope) return false;
  if (!isMobileAuthOwnerCurrent(scope.owner)) return false;
  return (
    currentRelayKey() === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function entryKey(
  scope: SideChatsCacheScope,
  deviceId: string,
  parentSessionId: string,
): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    deviceId,
    parentSessionId,
  ]);
}

function setBounded(key: string, entry: CachedSideChatsEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_SIDE_CHAT_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

function readEntry(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
  now = Date.now(),
): { key: string; entry: CachedSideChatsEntry } | null {
  const scope = captureSideChatsCacheScope();
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!scope || !normalizedDevice || !normalizedParent) return null;
  const key = entryKey(scope, normalizedDevice, normalizedParent);
  const existing = cache.get(key);
  if (!existing) return null;
  if (now - existing.updatedAt > SIDE_CHAT_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, existing);
  return { key, entry: existing };
}

function matchesDevice(row: RemoteSession, deviceId: string): boolean {
  if (!deviceId) return true;
  return row.deviceLinkDeviceId === deviceId || row.canonicalDeviceId === deviceId;
}

export function hydrateSideChatsFromStore(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
): { rows: RemoteSession[]; parent: RemoteSession | null } {
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!normalizedParent) return { rows: [], parent: null };
  const normalizedDevice = deviceId?.trim() ?? '';
  const sessions = remoteSessionStore.getSessions();
  let parent: RemoteSession | null = null;
  const rows: RemoteSession[] = [];
  for (const row of sessions) {
    if (normalizedDevice && !matchesDevice(row, normalizedDevice)) continue;
    if (row.id === normalizedParent && row.status === 'active') {
      parent = row;
    } else if (
      row.source === 'side-chat'
      && row.parentSessionId === normalizedParent
      && (row.status === 'active' || row.status === 'archived')
    ) {
      rows.push(row);
    }
  }
  return { rows, parent };
}

function getStoredSideChats(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
  now = Date.now(),
): CachedSideChatsEntry | null {
  const found = readEntry(deviceId, parentSessionId, now);
  if (found) {
    return {
      rows: [...found.entry.rows],
      parent: found.entry.parent,
      confirmedHostIds: found.entry.confirmedHostIds ? [...found.entry.confirmedHostIds] : undefined,
      count: found.entry.count,
      updatedAt: found.entry.updatedAt,
    };
  }
  return null;
}

export function getCachedSideChats(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
  now = Date.now(),
): CachedSideChatsEntry | null {
  const stored = getStoredSideChats(deviceId, parentSessionId, now);
  if (stored) return stored;
  const scope = captureSideChatsCacheScope();
  if (!scope) return null;
  const fromStore = hydrateSideChatsFromStore(deviceId, parentSessionId);
  if (fromStore.rows.length === 0 && !fromStore.parent) return null;
  return {
    rows: fromStore.rows,
    parent: fromStore.parent,
    count: fromStore.rows.length > 0 ? fromStore.rows.length : undefined,
    updatedAt: now,
  };
}

export function putCachedSideChats(
  scope: SideChatsCacheScope | null,
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
  patch: {
    rows?: RemoteSession[];
    parent?: RemoteSession | null;
    confirmedHostIds?: readonly string[];
    count?: number;
  },
  now = Date.now(),
): void {
  if (!isSideChatsCacheScopeCurrent(scope)) return;
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!normalizedDevice || !normalizedParent) return;
  const key = entryKey(scope, normalizedDevice, normalizedParent);
  const existing = cache.get(key);
  const seed = existing ? null : hydrateSideChatsFromStore(normalizedDevice, normalizedParent);
  const rows = patch.rows !== undefined ? [...patch.rows] : (existing?.rows ?? seed?.rows ?? []);
  const parent = patch.parent !== undefined ? patch.parent : (existing?.parent ?? seed?.parent ?? null);
  const confirmedHostIds = patch.confirmedHostIds !== undefined
    ? [...patch.confirmedHostIds]
    : existing?.confirmedHostIds;
  const count = patch.count !== undefined ? patch.count : existing?.count;
  setBounded(key, {
    rows,
    parent,
    confirmedHostIds,
    count,
    updatedAt: now,
  });
}

export function upsertCachedSideChatRow(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
  row: RemoteSession,
  scope: SideChatsCacheScope | null = captureSideChatsCacheScope(),
): void {
  if (!isSideChatsCacheScopeCurrent(scope)) return;
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!normalizedDevice || !normalizedParent) return;
  const key = entryKey(scope, normalizedDevice, normalizedParent);
  const existing = cache.get(key);
  const prevRows = existing?.rows ?? [];
  const nextRows = prevRows.some((item) => item.id === row.id)
    ? prevRows.map((item) => (item.id === row.id ? row : item))
    : [...prevRows, row];
  const nextIds = new Set(existing?.confirmedHostIds ?? []);
  if (!row.pendingLocalCreation) nextIds.add(row.id);
  setBounded(key, {
    rows: nextRows,
    parent: existing?.parent ?? null,
    confirmedHostIds: existing?.confirmedHostIds ? [...nextIds] : undefined,
    count: Math.max(nextRows.length, existing?.count ?? 0),
    updatedAt: Date.now(),
  });
}

export function removeCachedSideChatRow(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
  rowId: string,
  scope: SideChatsCacheScope | null = captureSideChatsCacheScope(),
): void {
  if (!isSideChatsCacheScopeCurrent(scope)) return;
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!normalizedDevice || !normalizedParent) return;
  const key = entryKey(scope, normalizedDevice, normalizedParent);
  const existing = cache.get(key);
  if (!existing) return;
  const nextRows = existing.rows.filter((item) => item.id !== rowId);
  const nextConfirmed = existing.confirmedHostIds?.filter((id) => id !== rowId);
  setBounded(key, {
    rows: nextRows,
    parent: existing.parent,
    confirmedHostIds: nextConfirmed,
    count: existing.count !== undefined ? Math.max(0, nextRows.length) : undefined,
    updatedAt: Date.now(),
  });
}

export const sideChatsCache = {
  captureScope: captureSideChatsCacheScope,
  get: getCachedSideChats,
  getStored: getStoredSideChats,
  put: putCachedSideChats,
  upsertRow: upsertCachedSideChatRow,
  removeRow: removeCachedSideChatRow,
  clear: clearSideChatsCache,
};

subscribeMobileAuthOwner(() => {
  clearSideChatsCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearSideChatsCache();
});
