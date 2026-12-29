import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  isSharedTaskPeer,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  type ProviderShareReceived,
} from '@cindy/device-link';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';
import { subscribeProviderShareReceivedRepeat } from './providerShareReceivedRepeat';

const EMPTY_IDS: ReadonlySet<string> = new Set();
const RECEIVED_LIST_RETRY_BASE_MS = 250;
const RECEIVED_LIST_RETRY_MAX_MS = 30_000;
const CONTROLLED_SHARE_REUSE_MS = 30_000;

type DeviceLinkApi = NonNullable<Window['electronAPI']>['deviceLink'];

interface ControlledShareEntry {
  deviceId: string;
  owner: DataOwnerGeneration;
  link: DeviceLinkApi;
  ids: ReadonlySet<string>;
  hasSnapshot: boolean;
  ready: boolean;
  settledAt: number;
  callerReceived: Map<symbol, readonly ProviderShareReceived[]>;
  received: readonly ProviderShareReceived[];
  receivedKey: string;
  revision: number;
  pending: boolean;
  peerAvailable: boolean | undefined;
  relayAvailable: boolean | undefined;
  controlEnabled: boolean | undefined;
  retryTimer: ReturnType<typeof setTimeout> | null;
  readinessRetryAttempt: number;
  listeners: Set<() => void>;
  detachControlTarget: (() => void) | null;
  detachWatchers: (() => void) | null;
}

const entriesByLink = new WeakMap<object, Map<string, ControlledShareEntry>>();

function readControlledShareIds(value: unknown, received: readonly ProviderShareReceived[]): ReadonlySet<string> {
  const shares = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as { shares?: unknown }).shares : undefined;
  const ids = new Set<string>();
  if (!Array.isArray(shares)) return ids;
  const knownShareIds = new Set(received.map((share) => share.shareId));
  for (const raw of shares) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.shareId !== 'string' || !knownShareIds.has(entry.shareId) || entry.status !== 'active') continue;
    const agentDeviceId = `share:${entry.shareId}`;
    if (entry.agentDeviceId === agentDeviceId) ids.add(agentDeviceId);
  }
  return ids;
}

function entryKey(owner: DataOwnerGeneration, deviceId: string): string {
  return `${owner.dataOwnerId ?? ''}\u0000${owner.generation}\u0000${deviceId}`;
}

function mergeCallerReceived(
  callers: ReadonlyMap<symbol, readonly ProviderShareReceived[]>,
): { list: readonly ProviderShareReceived[]; key: string } {
  const byId = new Map<string, ProviderShareReceived>();
  for (const list of callers.values()) {
    for (const share of list) {
      if (!byId.has(share.shareId)) byId.set(share.shareId, share);
    }
  }
  const ids = [...byId.keys()].sort();
  return {
    list: ids.map((id) => byId.get(id)!),
    key: ids.join('\u0000'),
  };
}

function getOrCreateEntry(
  link: DeviceLinkApi,
  owner: DataOwnerGeneration,
  deviceId: string,
): ControlledShareEntry {
  let byKey = entriesByLink.get(link);
  if (!byKey) {
    byKey = new Map();
    entriesByLink.set(link, byKey);
  }
  const key = entryKey(owner, deviceId);
  let entry = byKey.get(key);
  if (!entry) {
    entry = {
      deviceId,
      owner,
      link,
      ids: EMPTY_IDS,
      hasSnapshot: false,
      ready: false,
      settledAt: 0,
      callerReceived: new Map(),
      received: [],
      receivedKey: '',
      revision: 0,
      pending: false,
      peerAvailable: undefined,
      relayAvailable: undefined,
      controlEnabled: undefined,
      retryTimer: null,
      readinessRetryAttempt: 0,
      listeners: new Set(),
      detachControlTarget: null,
      detachWatchers: null,
    };
    byKey.set(key, entry);
  }
  return entry;
}

function notifyEntry(entry: ControlledShareEntry): void {
  for (const listener of entry.listeners) listener();
}

function clearRetryTimer(entry: ControlledShareEntry): void {
  if (entry.retryTimer) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }
}

function invalidateEntry(entry: ControlledShareEntry): void {
  entry.revision += 1;
  entry.pending = false;
  clearRetryTimer(entry);
  entry.readinessRetryAttempt = 0;
  entry.ready = false;
  entry.settledAt = 0;
  if (entry.hasSnapshot || entry.ids !== EMPTY_IDS) {
    entry.hasSnapshot = false;
    entry.ids = EMPTY_IDS;
    notifyEntry(entry);
  }
}

function scheduleReadinessRetry(entry: ControlledShareEntry): void {
  clearRetryTimer(entry);
  const delay = Math.min(
    RECEIVED_LIST_RETRY_MAX_MS,
    RECEIVED_LIST_RETRY_BASE_MS * 2 ** Math.min(entry.readinessRetryAttempt, 7),
  );
  entry.readinessRetryAttempt += 1;
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    void refreshEntry(entry);
  }, delay);
}

async function refreshEntry(entry: ControlledShareEntry): Promise<void> {
  if (
    entry.listeners.size === 0
    || entry.pending
    || entry.peerAvailable === false
    || entry.relayAvailable === false
    || entry.controlEnabled === false
    || entry.received.length === 0
    || !isDataOwnerGenerationCurrent(entry.owner)
  ) {
    return;
  }
  clearRetryTimer(entry);
  entry.pending = true;
  const request = ++entry.revision;
  const receivedAtRequest = entry.received;
  const current = () =>
    entry.listeners.size > 0
    && request === entry.revision
    && isDataOwnerGenerationCurrent(entry.owner);
  try {
    const value = await entry.link.invoke(entry.deviceId, PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, [
      { includeCatalog: false },
    ]);
    if (!current()) return;
    const ids = readControlledShareIds(value, receivedAtRequest);
    const ready = !(value && typeof value === 'object' && !Array.isArray(value)
      && (value as { ready?: unknown }).ready === false);
    entry.ids = ids;
    entry.hasSnapshot = true;
    entry.ready = ready;
    entry.settledAt = ready ? Date.now() : 0;
    notifyEntry(entry);
    if (!ready) {
      scheduleReadinessRetry(entry);
      return;
    }
    entry.readinessRetryAttempt = 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (current()) {
      entry.ready = false;
      entry.settledAt = 0;
      if (!isTemporaryCatalogFailure(message) || !entry.hasSnapshot) {
        entry.hasSnapshot = false;
        entry.ids = EMPTY_IDS;
        notifyEntry(entry);
      }
    }
  } finally {
    if (current()) entry.pending = false;
  }
}

function attachControlTarget(entry: ControlledShareEntry): void {
  if (entry.detachControlTarget) return;
  const off = entry.link.onControlTargetChanged?.((event) => {
    if (event.deviceId !== entry.deviceId || event.enabled === entry.controlEnabled) return;
    entry.controlEnabled = event.enabled;
    invalidateEntry(entry);
    if (event.enabled) void refreshEntry(entry);
  });
  entry.detachControlTarget = () => {
    off?.();
    entry.detachControlTarget = null;
  };
}

function detachWatchers(entry: ControlledShareEntry): void {
  clearRetryTimer(entry);
  entry.detachWatchers?.();
  entry.detachWatchers = null;
}

function attachWatchers(entry: ControlledShareEntry): void {
  if (entry.detachWatchers) return;
  const onFocus = () => {
    void refreshEntry(entry);
  };
  const unsubscribeStatus = entry.link.onStatusChanged?.(({ status }) => {
    entry.relayAvailable = status === 'online';
    entry.peerAvailable = undefined;
    invalidateEntry(entry);
    if (status === 'online') void refreshEntry(entry);
  });
  const unsubscribePresence = entry.link.onPresenceChanged?.((presence) => {
    if (presence.deviceId !== entry.deviceId) return;
    const available = presence.online && presence.remoteControlEnabled;
    if (available === entry.peerAvailable) return;
    entry.peerAvailable = available;
    invalidateEntry(entry);
    if (available) void refreshEntry(entry);
  });
  const unsubscribePeerReset = entry.link.onPeerLinkReset?.((event) => {
    if (event.deviceId !== entry.deviceId) return;
    invalidateEntry(entry);
    void refreshEntry(entry);
  });
  window.addEventListener('focus', onFocus);
  entry.detachWatchers = () => {
    unsubscribeStatus?.();
    unsubscribePresence?.();
    unsubscribePeerReset?.();
    window.removeEventListener('focus', onFocus);
  };
}

function readSnapshot(entry: ControlledShareEntry | null, owner: DataOwnerGeneration): ReadonlySet<string> {
  if (!entry || !entry.hasSnapshot || !isDataOwnerGenerationCurrent(owner)) return EMPTY_IDS;
  return entry.ids;
}

const NOOP_SUBSCRIBE = () => () => undefined;

export function useControlledShareIds(
  deviceId: string | null | undefined,
  received: readonly ProviderShareReceived[],
): ReadonlySet<string> {
  const owner = getDataOwnerGeneration();
  const link = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  const entry = deviceId && !isSharedTaskPeer(deviceId) && link
    ? getOrCreateEntry(link, owner, deviceId)
    : null;

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!entry) return NOOP_SUBSCRIBE();
      entry.listeners.add(onStoreChange);
      attachControlTarget(entry);
      return () => {
        entry.listeners.delete(onStoreChange);
        if (entry.listeners.size === 0) {
          detachWatchers(entry);
          entry.detachControlTarget?.();
          if (entry.pending) {
            entry.revision += 1;
            entry.pending = false;
          }
          entry.peerAvailable = undefined;
          entry.relayAvailable = undefined;
          entry.controlEnabled = undefined;
          entry.readinessRetryAttempt = 0;
          entry.settledAt = 0;
        }
      };
    },
    [entry],
  );
  const getSnapshot = useCallback(() => readSnapshot(entry, owner), [entry, owner]);
  const ids = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_IDS);

  const callerIdRef = useRef<symbol | null>(null);
  if (callerIdRef.current === null) {
    callerIdRef.current = Symbol('controlled-share-caller');
  }
  const callerId = callerIdRef.current;

  useEffect(() => {
    if (!entry) return;
    return () => {
      entry.callerReceived.delete(callerId);
      if (entry.listeners.size > 0) {
        const merged = mergeCallerReceived(entry.callerReceived);
        entry.received = merged.list;
        entry.receivedKey = merged.key;
        if (merged.list.length === 0) {
          detachWatchers(entry);
          invalidateEntry(entry);
        }
      }
    };
  }, [entry, callerId]);

  useEffect(() => {
    if (!entry) return;
    return subscribeProviderShareReceivedRepeat(() => {
      if (entry.callerReceived.get(callerId)?.length) void refreshEntry(entry);
    });
  }, [entry, callerId]);

  useEffect(() => {
    if (!entry) return;
    const previousReceived = entry.callerReceived.get(callerId);
    const callerUpdated = previousReceived !== undefined && previousReceived !== received;
    entry.callerReceived.set(callerId, received);
    const merged = mergeCallerReceived(entry.callerReceived);
    const receivedChanged = entry.receivedKey !== merged.key;
    entry.received = merged.list;
    entry.receivedKey = merged.key;
    if (merged.list.length === 0) {
      detachWatchers(entry);
      invalidateEntry(entry);
      return;
    }
    attachWatchers(entry);
    const fresh =
      !callerUpdated
      && !receivedChanged
      && entry.ready
      && entry.hasSnapshot
      && entry.settledAt > 0
      && Date.now() - entry.settledAt < CONTROLLED_SHARE_REUSE_MS;
    if (receivedChanged && entry.pending) {
      entry.revision += 1;
      entry.pending = false;
    }
    if (!fresh) {
      void refreshEntry(entry);
    }
  }, [entry, callerId, received]);

  return ids;
}
