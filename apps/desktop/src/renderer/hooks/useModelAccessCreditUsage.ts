import { useCallback, useEffect, useState } from 'react';

import type { ModelAccessCreditUsage } from '../../shared/modelAccess';
import { billingApi } from '../features/billing/api';
import { useAuth } from '../contexts/AuthContext';
import { isWindowShown, startVisibleInterval } from './useWindowVisible';

const REFRESH_INTERVAL_MS = 60_000;

interface CreditUsageSnapshot {
  ownerKey: string;
  cachedAt: number;
  usage: ModelAccessCreditUsage;
}

let cache: CreditUsageSnapshot | null = null;

function readCache(ownerKey: string | null): CreditUsageSnapshot | null {
  if (!ownerKey || cache?.ownerKey !== ownerKey) return null;
  return cache;
}

function isCreditPool(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const pool = v as { remaining?: unknown; used?: unknown; total?: unknown };
  return (
    typeof pool.remaining === 'string' &&
    (typeof pool.used === 'string' || pool.used === null) &&
    (typeof pool.total === 'string' || pool.total === null)
  );
}

function isCreditUsage(v: unknown): v is ModelAccessCreditUsage {
  if (!v || typeof v !== 'object') return false;
  const r = v as Partial<ModelAccessCreditUsage>;
  return (
    typeof r.available === 'string' &&
    isCreditPool(r.plan) &&
    isCreditPool(r.purchased) &&
    isCreditPool(r.promotional)
  );
}

export function useModelAccessCreditUsageResult(enabled: boolean) {
  const { dataOwnerId, dataOwnerGeneration, mode, user } = useAuth();
  const creditEnabled = enabled && mode === 'cloud' && user?.membershipKind === 'personal';
  const ownerKey = creditEnabled && dataOwnerId ? `${dataOwnerId}:${dataOwnerGeneration}` : null;
  const [snapshot, setSnapshot] = useState<CreditUsageSnapshot | null>(() =>
    readCache(ownerKey),
  );

  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const [request, setRequest] = useState<{ ownerKey: string; loading: boolean } | null>(() => {
    const cached = readCache(ownerKey);
    return ownerKey && cached && Date.now() - cached.cachedAt < REFRESH_INTERVAL_MS
      ? { ownerKey, loading: false }
      : null;
  });
  useEffect(() => {
    if (!ownerKey) return;
    const cached = readCache(ownerKey);
    if (cached) setSnapshot(cached);
    let cancelled = false;

    const load = () => {
      setRequest({ ownerKey, loading: true });
      void billingApi
        .getCreditUsage()
        .then((res) => {
          if (cancelled) return;
          if (!isCreditUsage(res)) return;
          cache = { ownerKey, cachedAt: Date.now(), usage: res };
          setSnapshot(cache);
        })
        .catch(() => {
        })
        .finally(() => {
          if (!cancelled) setRequest({ ownerKey, loading: false });
        });
    };

    const needsInitialLoad = revision > 0 || !cached || Date.now() - cached.cachedAt >= REFRESH_INTERVAL_MS;
    let stopPolling: () => void;
    if (revision > 0) {
      load();
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS);
    } else if (needsInitialLoad) {
      if (!isWindowShown()) setRequest({ ownerKey, loading: false });
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS, { immediate: true });
    } else {
      setRequest({ ownerKey, loading: false });
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS, { lastRunAt: cached.cachedAt });
    }
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [ownerKey, revision]);

  const currentSnapshot = readCache(ownerKey) ?? snapshot;
  const usage =
    ownerKey && currentSnapshot?.ownerKey === ownerKey
      ? currentSnapshot.usage
      : null;
  const warmFresh =
    Boolean(ownerKey && revision === 0 && currentSnapshot?.ownerKey === ownerKey)
    && Date.now() - currentSnapshot!.cachedAt < REFRESH_INTERVAL_MS;
  return {
    usage,
    refresh,
    loading: Boolean(
      ownerKey
      && !warmFresh
      && (request?.ownerKey !== ownerKey || request.loading),
    ),
  };
}

export function useModelAccessCreditUsage(enabled: boolean): ModelAccessCreditUsage | null {
  return useModelAccessCreditUsageResult(enabled).usage;
}
