import { useEffect, useRef, useState } from 'react';
import {
  isSharedTaskPeer,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  type ProviderShareReceived,
} from '@cindy/device-link';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';

const EMPTY_IDS: ReadonlySet<string> = new Set();
const RECEIVED_LIST_RETRY_BASE_MS = 250;
const RECEIVED_LIST_RETRY_MAX_MS = 30_000;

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

export function useControlledShareIds(
  deviceId: string | null | undefined,
  received: readonly ProviderShareReceived[],
): ReadonlySet<string> {
  const owner = getDataOwnerGeneration();
  const [snapshot, setSnapshot] = useState<{
    deviceId: string;
    owner: typeof owner;
    ids: ReadonlySet<string>;
  } | null>(null);

  const controlStateRef = useRef<{
    deviceId: string;
    owner: typeof owner;
    enabled: boolean | undefined;
  } | null>(null);

  useEffect(() => {
    const link = window.electronAPI?.deviceLink;
    if (!deviceId || isSharedTaskPeer(deviceId) || !link) {
      controlStateRef.current = null;
      return;
    }
    const previousControlState = controlStateRef.current;
    const controlState = previousControlState?.deviceId === deviceId && previousControlState.owner === owner
      ? previousControlState : { deviceId, owner, enabled: undefined };
    controlStateRef.current = controlState;
    let active = true;
    let revision = 0;
    let pending = false;
    let peerAvailable: boolean | undefined;
    let relayAvailable: boolean | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let readinessRetryAttempt = 0;
    const invalidate = () => {
      revision += 1;
      pending = false;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      readinessRetryAttempt = 0;
      setSnapshot(null);
    };
    const scheduleReadinessRetry = () => {
      if (retryTimer) clearTimeout(retryTimer);
      const delay = Math.min(
        RECEIVED_LIST_RETRY_MAX_MS,
        RECEIVED_LIST_RETRY_BASE_MS * 2 ** Math.min(readinessRetryAttempt, 7),
      );
      readinessRetryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void refresh();
      }, delay);
    };
    const refresh = async () => {
      if (!active || pending || peerAvailable === false || relayAvailable === false
        || controlState.enabled === false || received.length === 0 || !isDataOwnerGenerationCurrent(owner)) return;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      pending = true;
      const request = ++revision;
      const current = () => active && request === revision && isDataOwnerGenerationCurrent(owner);
      try {
        const value = await link.invoke(deviceId, PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, [
          { includeCatalog: false },
        ]);
        if (!current()) return;
        const ids = readControlledShareIds(value, received);
        setSnapshot({ deviceId, owner, ids });
        const ready = !(value && typeof value === 'object' && !Array.isArray(value)
          && (value as { ready?: unknown }).ready === false);
        if (!ready) {
          scheduleReadinessRetry();
          return;
        }
        readinessRetryAttempt = 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (current()) {
          setSnapshot((previous) => isTemporaryCatalogFailure(message) && previous
            && previous.deviceId === deviceId && previous.owner === owner ? previous : null);
        }
      } finally {
        if (current()) pending = false;
      }
    };
    const unsubscribeControlTarget = link.onControlTargetChanged?.((event) => {
      if (event.deviceId !== deviceId || event.enabled === controlState.enabled) return;
      controlState.enabled = event.enabled;
      invalidate();
      if (event.enabled) void refresh();
    });
    if (received.length === 0) return unsubscribeControlTarget;
    const onFocus = () => { void refresh(); };
    const unsubscribe = link.onStatusChanged?.(({ status }) => {
      relayAvailable = status === 'online';
      peerAvailable = undefined;
      invalidate();
      if (status === 'online') void refresh();
    });
    const unsubscribePresence = link.onPresenceChanged?.((presence) => {
      if (presence.deviceId !== deviceId) return;
      const available = presence.online && presence.remoteControlEnabled;
      if (available === peerAvailable) return;
      peerAvailable = available;
      invalidate();
      if (available) void refresh();
    });
    const unsubscribePeerReset = link.onPeerLinkReset?.((event) => {
      if (event.deviceId !== deviceId) return;
      invalidate();
      void refresh();
    });
    window.addEventListener('focus', onFocus);
    void refresh();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      unsubscribe?.();
      unsubscribePresence?.();
      unsubscribePeerReset?.();
      unsubscribeControlTarget?.();
      window.removeEventListener('focus', onFocus);
    };
  }, [deviceId, owner, received]);

  return snapshot && snapshot.deviceId === deviceId && snapshot.owner === owner ? snapshot.ids : EMPTY_IDS;
}
