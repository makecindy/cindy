import { useCallback, useEffect, useState } from 'react';

import type { ModelAccessCreditUsage } from '../../shared/modelAccess';
import { billingApi } from '../features/billing/api';
import { useAuth } from '../contexts/AuthContext';
import { isWindowShown, startVisibleInterval } from './useWindowVisible';

const REFRESH_INTERVAL_MS = 60_000;

interface CreditUsageSnapshot {
  accountId: string;
  cachedAt: number;
  usage: ModelAccessCreditUsage;
}

let cache: CreditUsageSnapshot | null = null;

function readCache(accountId: string | null): CreditUsageSnapshot | null {
  if (!accountId || cache?.accountId !== accountId) return null;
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
  const { dataOwnerId, mode, user } = useAuth();
  const creditEnabled = enabled && mode === 'cloud' && user?.membershipKind === 'personal';
  const [snapshot, setSnapshot] = useState<CreditUsageSnapshot | null>(() =>
    readCache(dataOwnerId),
  );

  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const [request, setRequest] = useState<{ accountId: string; loading: boolean } | null>(null);
  useEffect(() => {
    if (!creditEnabled || !dataOwnerId) return;
    const cached = readCache(dataOwnerId);
    if (cached) setSnapshot(cached);
    let cancelled = false;

    const load = () => {
      setRequest({ accountId: dataOwnerId, loading: true });
      void billingApi
        .getCreditUsage()
        .then((res) => {
          if (cancelled) return;
          if (!isCreditUsage(res)) return;
          cache = { accountId: dataOwnerId, cachedAt: Date.now(), usage: res };
          setSnapshot(cache);
        })
        .catch(() => {
        })
        .finally(() => {
          if (!cancelled) setRequest({ accountId: dataOwnerId, loading: false });
        });
    };

    const needsInitialLoad = revision > 0 || !cached || Date.now() - cached.cachedAt >= REFRESH_INTERVAL_MS;
    let stopPolling: () => void;
    if (revision > 0) {
      load();
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS);
    } else if (needsInitialLoad) {
      if (!isWindowShown()) setRequest({ accountId: dataOwnerId, loading: false });
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS, { immediate: true });
    } else {
      setRequest({ accountId: dataOwnerId, loading: false });
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS, { lastRunAt: cached.cachedAt });
    }
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [creditEnabled, dataOwnerId, revision]);

  const currentSnapshot = readCache(dataOwnerId) ?? snapshot;
  const usage =
    creditEnabled && dataOwnerId && currentSnapshot?.accountId === dataOwnerId
      ? currentSnapshot.usage
      : null;
  return {
    usage,
    refresh,
    loading: Boolean(
      creditEnabled && dataOwnerId && (request?.accountId !== dataOwnerId || request.loading),
    ),
  };
}

export function useModelAccessCreditUsage(enabled: boolean): ModelAccessCreditUsage | null {
  return useModelAccessCreditUsageResult(enabled).usage;
}
