import { useCallback, useEffect, useState } from 'react';

import type { ModelAccessBalance, ModelAccessCreditUsage } from '../../shared/modelAccess';
import { billingApi } from '../features/billing/api';
import { useAuth } from '../contexts/AuthContext';
import { extractIpcError } from '../utils/ipcError';
import { isWindowShown, startVisibleInterval } from './useWindowVisible';

const REFRESH_INTERVAL_MS = 60_000;

interface CreditUsageSnapshot {
  ownerKey: string;
  cachedAt: number;
  usage: ModelAccessCreditUsage;
}

interface CreditRequest {
  ownerKey: string;
  loading: boolean;
  fallback?: ModelAccessBalance;
  issue?: 'notProvided' | 'notProvisioned' | 'unavailable';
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

export function useModelAccessCreditUsageResult(
  enabled: boolean,
  { fallbackToBalance = false }: { fallbackToBalance?: boolean } = {},
) {
  const { dataOwnerId, dataOwnerGeneration, mode, user } = useAuth();
  const creditEnabled = enabled && mode === 'cloud' && user?.membershipKind === 'personal';
  const ownerKey = creditEnabled && dataOwnerId ? `${dataOwnerId}:${dataOwnerGeneration}` : null;
  const [snapshot, setSnapshot] = useState<CreditUsageSnapshot | null>(() =>
    readCache(ownerKey),
  );

  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const [request, setRequest] = useState<CreditRequest | null>(() => {
    const cached = readCache(ownerKey);
    return ownerKey && cached && Date.now() - cached.cachedAt < REFRESH_INTERVAL_MS
      ? { ownerKey, loading: false }
      : null;
  });
  useEffect(() => {
    if (!ownerKey) return;
    const cached = readCache(ownerKey);
    if (cached) setSnapshot(cached);
    let latest = 0;

    const load = async () => {
      const id = ++latest;
      setRequest((prev) => prev?.ownerKey === ownerKey ? { ...prev, loading: true } : { ownerKey, loading: true });
      const result: CreditRequest = { ownerKey, loading: false };
      try {
        const usage = await billingApi.getCreditUsage();
        if (id !== latest) return;
        if (!isCreditUsage(usage)) throw new Error('Invalid credit usage');
        cache = { ownerKey, cachedAt: Date.now(), usage };
        setSnapshot(cache);
      } catch {
        if (id !== latest) return;
        if (fallbackToBalance) {
          try {
            const balance = await billingApi.getBalance();
            if (typeof balance?.available !== 'string') throw new Error('Invalid balance');
            result.fallback = balance;
          } catch (error) {
            const code = extractIpcError(error)?.code;
            result.issue = code === 'UNSUPPORTED_CAPABILITY' ? 'notProvided'
              : code === 'NOT_FOUND' ? 'notProvisioned' : 'unavailable';
          }
        }
      }
      if (id === latest) setRequest(result);
    };

    const needsInitialLoad = revision > 0 || !cached || Date.now() - cached.cachedAt >= REFRESH_INTERVAL_MS;
    let stopPolling: () => void;
    if (revision > 0) {
      void load();
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS);
    } else if (needsInitialLoad) {
      if (!isWindowShown()) setRequest({ ownerKey, loading: false });
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS, { immediate: true });
    } else {
      setRequest({ ownerKey, loading: false });
      stopPolling = startVisibleInterval(load, REFRESH_INTERVAL_MS, { lastRunAt: cached.cachedAt });
    }
    return () => {
      latest++;
      stopPolling();
    };
  }, [ownerKey, revision, fallbackToBalance]);

  const currentSnapshot = readCache(ownerKey) ?? snapshot;
  const usage =
    ownerKey && currentSnapshot?.ownerKey === ownerKey
      ? currentSnapshot.usage
      : null;
  const warmFresh =
    Boolean(ownerKey && revision === 0 && currentSnapshot?.ownerKey === ownerKey)
    && Date.now() - currentSnapshot!.cachedAt < REFRESH_INTERVAL_MS;
  const current = request?.ownerKey === ownerKey ? request : null;
  const basic = fallbackToBalance ? current?.fallback : undefined;
  const issue = fallbackToBalance ? current?.issue : undefined;
  return {
    usage: basic || issue ? null : usage,
    ...(fallbackToBalance && ownerKey ? { balance: issue ? null : basic ?? usage, issue } : {}),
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
