import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from './mobileColdStartCache';
import { remoteSessionStore } from './remoteSessionStore';
import type { SideChatPanelPreferences } from './sideChatSplit';
import type { RemoteSession } from './types';

export interface SideChatsCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
  deviceId: string;
  revocation: object | undefined;
}

export interface CachedSideChatsEntry {
  rows: RemoteSession[];
  parent: RemoteSession | null;
  confirmedHostIds?: string[];
  count?: number;
  updatedAt: number;
}

const MAX_SIDE_CHAT_ENTRIES = 64;

type StoredEntry = CachedSideChatsEntry & { deviceId: string; panel?: SideChatPanelPreferences };
const panelListeners = new Set<() => void>();

let pendingNotification = false;

function notifyPanels() {
  if (!panelListeners.size || pendingNotification) return;
  pendingNotification = true;
  queueMicrotask(() => {
    pendingNotification = false;
    for (const listener of panelListeners) listener();
  });
}

export function subscribeSideChatPanel(listener: () => void) {
  panelListeners.add(listener);
  return () => { panelListeners.delete(listener); };
}

export function readSideChatPanel(deviceId: string, parentId: string): StoredEntry | null {
  const scope = captureSideChatsCacheScope(deviceId);
  if (!scope || !parentId) return null;
  return cache.get(entryKey(scope, deviceId, parentId)) ?? null;
}

export function updateSideChatPanel(scope: SideChatsCacheScope, parentId: string, changes: Partial<SideChatPanelPreferences>) {
  if (!parentId || !scope.deviceId || !isSideChatsCacheScopeCurrent(scope)) return;
  const key = entryKey(scope, scope.deviceId, parentId);
  const existing = cache.get(key) ?? {
    deviceId: scope.deviceId, ...hydrateSideChatsFromStore(scope.deviceId, parentId), updatedAt: Date.now(),
  };
  setBounded(key, { ...existing, panel: { ...cache.get(key)?.panel, ...changes } });
}
const cache = new Map<string, StoredEntry>();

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
  notifyPanels();
}

export function captureSideChatsCacheScope(deviceId = ''): SideChatsCacheScope | null {
  syncScope();
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim() || revokedDevicesStore.has(deviceId)) return null;
  return {
    owner,
    relayKey: currentRelayKey(),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
    deviceId,
    revocation: revokedDevicesStore.getRevocationToken(deviceId),
  };
}

export function isSideChatsCacheScopeCurrent(
  scope: SideChatsCacheScope | null,
  deviceId = scope?.deviceId,
): scope is SideChatsCacheScope {
  if (!scope) return false;
  if (!isMobileAuthOwnerCurrent(scope.owner)) return false;
  if (scope.deviceId && scope.deviceId !== deviceId) return false;
  if (deviceId && (revokedDevicesStore.has(deviceId)
    || revokedDevicesStore.getRevocationToken(deviceId) !== scope.revocation)) return false;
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

function setBounded(key: string, entry: StoredEntry): void {
  const panel = entry.panel ?? cache.get(key)?.panel;
  cache.delete(key);
  cache.set(key, panel ? { ...entry, panel } : entry);
  while (cache.size > MAX_SIDE_CHAT_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
  notifyPanels();
}

function readEntry(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
): { key: string; entry: CachedSideChatsEntry } | null {
  const normalizedDevice = deviceId?.trim() ?? '';
  const scope = captureSideChatsCacheScope(normalizedDevice);
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!scope || !normalizedDevice || !normalizedParent) return null;
  const key = entryKey(scope, normalizedDevice, normalizedParent);
  const existing = cache.get(key);
  if (!existing) return null;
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

export function getCachedSideChats(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
  now = Date.now(),
): CachedSideChatsEntry | null {
  const found = readEntry(deviceId, parentSessionId);
  if (found) {
    const rows = [...found.entry.rows];
    if (rows.some(row => row.pendingLocalCreation)) {
      const stored = hydrateSideChatsFromStore(deviceId, parentSessionId);
      const confirmed = new Map(stored.rows.filter(row => !row.pendingLocalCreation).map(row => [row.id, row]));
      for (const [index, row] of rows.entries()) {
        if (!row.pendingLocalCreation) continue;
        rows[index] = confirmed.get(row.id) ?? (found.entry.confirmedHostIds?.includes(row.id)
          ? { ...row, pendingLocalCreation: undefined } : row);
      }
    }
    return {
      rows,
      parent: found.entry.parent,
      confirmedHostIds: found.entry.confirmedHostIds ? [...found.entry.confirmedHostIds] : undefined,
      count: found.entry.count,
      updatedAt: found.entry.updatedAt,
    };
  }
  if (!deviceId?.trim() || !captureSideChatsCacheScope(deviceId.trim())) return null;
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
  const normalizedDevice = deviceId?.trim() ?? '';
  if (!isSideChatsCacheScopeCurrent(scope, normalizedDevice)) return;
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!normalizedDevice || !normalizedParent) return;
  const key = entryKey(scope, normalizedDevice, normalizedParent);
  const existing = cache.get(key);
  const seed = existing ? null : hydrateSideChatsFromStore(normalizedDevice, normalizedParent);
  const previous = existing?.rows ?? seed?.rows ?? [];
  const hostIds = patch.confirmedHostIds && new Set(patch.confirmedHostIds);
  const rows = patch.rows !== undefined ? [...patch.rows]
    : hostIds ? previous.filter(row => hostIds.has(row.id)) : previous;
  const parent = patch.parent !== undefined ? patch.parent : (existing?.parent ?? seed?.parent ?? null);
  const confirmedHostIds = patch.confirmedHostIds !== undefined
    ? [...patch.confirmedHostIds]
    : existing?.confirmedHostIds;
  const count = patch.count !== undefined ? patch.count : existing?.count;
  setBounded(key, {
    deviceId: normalizedDevice,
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
  scope: SideChatsCacheScope | null = captureSideChatsCacheScope(deviceId?.trim()),
): void {
  const normalizedDevice = deviceId?.trim() ?? '';
  if (!isSideChatsCacheScopeCurrent(scope, normalizedDevice)) return;
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!normalizedDevice || !normalizedParent) return;
  const key = entryKey(scope, normalizedDevice, normalizedParent);
  const existing = cache.get(key);
  const seed = existing ? null : hydrateSideChatsFromStore(normalizedDevice, normalizedParent);
  const prevRows = existing?.rows ?? seed?.rows ?? [];
  const nextRows = prevRows.some((item) => item.id === row.id)
    ? prevRows.map((item) => (item.id === row.id ? row : item))
    : [...prevRows, row];
  const nextIds = new Set(existing?.confirmedHostIds ?? []);
  if (!row.pendingLocalCreation) nextIds.add(row.id);
  setBounded(key, {
    deviceId: normalizedDevice,
    rows: nextRows,
    parent: existing?.parent ?? seed?.parent ?? null,
    confirmedHostIds: existing?.confirmedHostIds ? [...nextIds] : undefined,
    count: Math.max(nextRows.length, existing?.confirmedHostIds ? nextIds.size : 0, existing?.count ?? 0),
    updatedAt: Date.now(),
  });
}

export function removeCachedSideChatRow(
  deviceId: string | null | undefined,
  parentSessionId: string | null | undefined,
  rowId: string,
  scope: SideChatsCacheScope | null = captureSideChatsCacheScope(deviceId?.trim()),
): void {
  const normalizedDevice = deviceId?.trim() ?? '';
  if (!isSideChatsCacheScopeCurrent(scope, normalizedDevice)) return;
  const normalizedParent = parentSessionId?.trim() ?? '';
  if (!normalizedDevice || !normalizedParent) return;
  const key = entryKey(scope, normalizedDevice, normalizedParent);
  const existing = cache.get(key);
  if (!existing) return;
  const nextRows = existing.rows.filter((item) => item.id !== rowId);
  const nextConfirmed = existing.confirmedHostIds?.filter((id) => id !== rowId);
  const panel = existing.panel;
  const numbers = new Map(panel?.numbers);
  numbers.delete(rowId);
  const labels = new Map(panel?.labels);
  const pinned = new Set(panel?.pinned);
  labels.delete(rowId);
  pinned.delete(rowId);
  setBounded(key, {
    deviceId: normalizedDevice,
    rows: nextRows,
    parent: existing.parent,
    confirmedHostIds: nextConfirmed,
    panel: panel && {
      ...panel, numbers, labels, pinned,
      selectedId: panel.selectedId === rowId ? undefined : panel.selectedId,
      pendingQuote: panel.pendingQuote?.sourceId === rowId ? undefined : panel.pendingQuote,
    },
    count: existing.count !== undefined ? Math.max(0, nextRows.length) : undefined,
    updatedAt: Date.now(),
  });
}

export const sideChatsCache = {
  captureScope: captureSideChatsCacheScope,
  isCurrent: isSideChatsCacheScopeCurrent,
  subscribeInvalidation(scope: SideChatsCacheScope, invalidate: () => void) {
    const check = () => { if (!isSideChatsCacheScopeCurrent(scope)) invalidate(); };
    const unsubscribeOwner = subscribeMobileAuthOwner(check);
    const unsubscribeRelay = subscribeSelfHostedRelayRoute(check);
    const unsubscribeDevices = revokedDevicesStore.subscribe(check);
    return () => { unsubscribeOwner(); unsubscribeRelay(); unsubscribeDevices(); };
  },
  get: getCachedSideChats,
  put: putCachedSideChats,
  upsertRow: upsertCachedSideChatRow,
  removeRow: removeCachedSideChatRow,
  clear: clearSideChatsCache,
};

revokedDevicesStore.subscribe(() => {
  for (const [key, entry] of cache) {
    if (revokedDevicesStore.has(entry.deviceId)) cache.delete(key);
  }
  notifyPanels();
});

subscribeMobileAuthOwner(() => {
  clearSideChatsCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearSideChatsCache();
});
