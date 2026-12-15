import { useEffect, useState, useSyncExternalStore } from 'react';

import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';

import { coldStartRelayKey } from './mobileColdStartCache';
import { parseSessionProviderGroup, type MobileProviderGroupEntry } from './remoteProviderGroups';

const MAX_CACHE_ENTRIES = 64;
const sessionProviderGroupCache = new Map<string, MobileProviderGroupEntry | null>();
const getAuthOwnerGeneration = () => getMobileAuthOwner().generation;

export function clearSessionProviderGroupCache(): void {
  sessionProviderGroupCache.clear();
}

subscribeMobileAuthOwner(clearSessionProviderGroupCache);
subscribeSelfHostedRelayRoute(clearSessionProviderGroupCache);

function putCacheEntry(cacheKey: string, entry: MobileProviderGroupEntry | null): void {
  sessionProviderGroupCache.delete(cacheKey);
  sessionProviderGroupCache.set(cacheKey, entry);
  while (sessionProviderGroupCache.size > MAX_CACHE_ENTRIES) {
    const oldest = sessionProviderGroupCache.keys().next().value;
    if (oldest === undefined) break;
    sessionProviderGroupCache.delete(oldest);
  }
}

export function useSessionProviderGroup(input: {
  enabled: boolean;
  hostDeviceId: string;
  sessionId: string;
  routeKey: string;
}): MobileProviderGroupEntry | null {
  const { invoke } = useDeviceLinkActions();
  const ownerGeneration = useSyncExternalStore(
    subscribeMobileAuthOwner,
    getAuthOwnerGeneration,
    getAuthOwnerGeneration,
  );
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const owner = getMobileAuthOwner();
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const key = JSON.stringify([
    owner.accountKey,
    ownerGeneration,
    relayKey,
    relayGeneration,
    input.hostDeviceId,
    input.sessionId,
    input.routeKey,
  ]);
  const [state, setState] = useState<{ key: string; entry: MobileProviderGroupEntry | null } | null>(null);
  useEffect(() => {
    if (!input.enabled || !input.hostDeviceId || !input.sessionId) return;
    let cancelled = false;
    const capturedOwner = getMobileAuthOwner();
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    const canCommit = () =>
      !cancelled
      && isMobileAuthOwnerCurrent(capturedOwner)
      && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;
    invoke(input.hostDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'session-group', sessionId: input.sessionId }])
      .then(
        (raw) => {
          if (!canCommit()) return;
          const entry = parseSessionProviderGroup(raw, input.hostDeviceId);
          putCacheEntry(key, entry);
          setState({ key, entry });
        },
        () => {
          if (!canCommit()) return;
          if (!sessionProviderGroupCache.has(key)) {
            setState({ key, entry: null });
          }
        },
      );
    return () => {
      cancelled = true;
    };
  }, [input.enabled, input.hostDeviceId, input.sessionId, invoke, key]);
  if (!input.enabled) return null;
  if (state?.key === key) return state.entry;
  return sessionProviderGroupCache.get(key) ?? null;
}
