import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { toDeviceListItems } from '@/device-link/devices';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';

import {
  classifyShareManagementError,
  readOwnedShares,
  type ShareManagementErrorCode,
  type ShareManagementShare,
} from './providerShareManagement';

const READ_CONCURRENCY = 4;
const MAX_OVERVIEW_CACHE = 16;
const OVERVIEW_CACHE_TTL_MS = 5 * 60 * 1000;

interface OverviewCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

interface OverviewCacheEntry {
  computers: ProviderShareComputer[];
  updatedAt: number;
}

const overviewCache = new Map<string, OverviewCacheEntry>();

export function clearProviderShareOverviewCache(): void {
  overviewCache.clear();
}

export function invalidateProviderShareOverviewCache(deviceId?: string): void {
  if (!deviceId) {
    overviewCache.clear();
    return;
  }
  for (const [key, entry] of overviewCache.entries()) {
    if (entry.computers.some((computer) => computer.deviceId === deviceId)) {
      overviewCache.delete(key);
    }
  }
}

function captureOverviewScope(): OverviewCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function isOverviewScopeCurrent(scope: OverviewCacheScope | null): scope is OverviewCacheScope {
  if (!scope) return false;
  return (
    isMobileAuthOwnerCurrent(scope.owner)
    && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function overviewCacheKey(scope: OverviewCacheScope, onlyDeviceId?: string): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    onlyDeviceId ?? '',
  ]);
}

function getCachedOverview(onlyDeviceId?: string): ProviderShareComputer[] | null {
  const scope = captureOverviewScope();
  if (!scope) return null;
  const key = overviewCacheKey(scope, onlyDeviceId);
  const entry = overviewCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > OVERVIEW_CACHE_TTL_MS) {
    overviewCache.delete(key);
    return null;
  }
  overviewCache.delete(key);
  overviewCache.set(key, entry);
  return entry.computers.map((computer) => ({ ...computer, loading: false }));
}

function putCachedOverview(
  scope: OverviewCacheScope | null,
  onlyDeviceId: string | undefined,
  computers: ProviderShareComputer[],
): void {
  if (!isOverviewScopeCurrent(scope)) return;
  const key = overviewCacheKey(scope, onlyDeviceId);
  overviewCache.delete(key);
  overviewCache.set(key, {
    computers: computers.map((computer) => ({ ...computer, loading: false })),
    updatedAt: Date.now(),
  });
  while (overviewCache.size > MAX_OVERVIEW_CACHE) {
    const oldest = overviewCache.keys().next().value;
    if (oldest === undefined) return;
    overviewCache.delete(oldest);
  }
}

subscribeMobileAuthOwner(() => {
  clearProviderShareOverviewCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearProviderShareOverviewCache();
});

export interface ProviderShareComputer {
  deviceId: string;
  name: string;
  reachable: boolean;
  loading: boolean;
  shares: ShareManagementShare[] | null;
  error: ShareManagementErrorCode | null;
}

export interface ProviderShareOverview {
  computers: ProviderShareComputer[];
  loaded: boolean;
  loading: boolean;
  failed: boolean;
  refresh(): Promise<void>;
}

export function useProviderShareOverview(active: boolean, onlyDeviceId?: string): ProviderShareOverview {
  const { invoke, readDeviceList } = useDeviceLinkActions();
  const revoked = useRevokedDevices();
  const revokedRef = useRef(revoked);
  revokedRef.current = revoked;
  const initialCached = getCachedOverview(onlyDeviceId);
  const [computers, setComputers] = useState<ProviderShareComputer[]>(() => initialCached ?? []);
  const [loaded, setLoaded] = useState(() => initialCached !== null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const epoch = useRef(0);
  const running = useRef<Promise<void> | null>(null);
  const owed = useRef(false);
  const readWith = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);

  const load = useCallback(async () => {
    const round = ++epoch.current;
    owed.current = true;
    const owner = getMobileAuthOwner();
    const cacheScope = captureOverviewScope();
    const relayKeyAtStart = coldStartRelayKey(getActiveSelfHostedRelay());
    const relayGenAtStart = getSelfHostedRelayRouteGeneration();
    const current = () => (
      round === epoch.current
      && isMobileAuthOwnerCurrent(owner)
      && coldStartRelayKey(getActiveSelfHostedRelay()) === relayKeyAtStart
      && getSelfHostedRelayRouteGeneration() === relayGenAtStart
    );
    setLoading(true);
    try {
      const roster = await readDeviceList();
      if (!current()) return;
      const items = toDeviceListItems(roster.devices, Date.now(), revokedRef.current)
        .filter((item) => !onlyDeviceId || item.device.deviceId === onlyDeviceId);
      setFailed(false);
      setLoaded(true);
      setComputers((previous) => {
        const next = items.map((item) => {
          const before = previous.find((entry) => entry.deviceId === item.device.deviceId);
          return {
            deviceId: item.device.deviceId,
            name: item.device.name,
            reachable: item.canOpen,
            loading: item.canOpen,
            shares: before?.shares ?? null,
            error: null,
          };
        });
        putCachedOverview(cacheScope, onlyDeviceId, next);
        return next;
      });
      const queue = items.filter((item) => item.canOpen).map((item) => item.device.deviceId);
      let unread = false;
      const settle = (deviceId: string, patch: Partial<ProviderShareComputer>) => {
        if (!current()) return;
        setComputers((value) => {
          const next = value.map((entry) => entry.deviceId === deviceId
            ? { ...entry, loading: false, ...patch }
            : entry);
          putCachedOverview(cacheScope, onlyDeviceId, next);
          return next;
        });
      };
      await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, queue.length) }, async () => {
        for (let deviceId = queue.shift(); deviceId; deviceId = queue.shift()) {
          if (!current()) return;
          try {
            settle(deviceId, { shares: await readOwnedShares(invoke, deviceId), error: null });
          } catch (error) {
            unread = true;
            settle(deviceId, { error: classifyShareManagementError(error) });
          }
        }
      }));
      if (current() && !unread) owed.current = false;
    } catch {
      if (current()) {
        setFailed(true);
        setLoaded(true);
      }
    } finally {
      if (current()) setLoading(false);
    }
  }, [invoke, onlyDeviceId, readDeviceList]);

  const refresh = useCallback(() => {
    if (!running.current) {
      const round: Promise<void> = load().finally(() => {
        if (running.current === round) running.current = null;
      });
      running.current = round;
    }
    return running.current;
  }, [load]);

  useEffect(() => {
    if (!active || !foreground) return;
    if (owed.current || readWith.current !== refresh || getCachedOverview(onlyDeviceId) === null) {
      readWith.current = refresh;
      void refresh();
    }
    return () => {
      epoch.current++;
      running.current = null;
    };
  }, [active, foreground, onlyDeviceId, refresh]);

  return { computers, loaded, loading, failed, refresh };
}
