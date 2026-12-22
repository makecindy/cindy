import { CLAUDE_QUOTA_STATE_READ, isClaudeQuotaClear } from '../../shared/claudeQuotaState';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { MoneyCurrency } from '../../shared/regionalMoney';
import { useAuth } from '../contexts/AuthContext';

export interface ClaudeAccountUsageSnapshot {
  spend: number;
  maxBudget: number;
  currency: MoneyCurrency;
  budgetResetAt?: string | null;
  todaySpend: number | null;
  dailyLimitEnabled?: boolean;
  fetchedAt: number;
}

interface OwnerBoundSnapshot {
  ownerKey: string;
  cachedAt: number;
  usage: ClaudeAccountUsageSnapshot | null;
  unlimited: boolean;
}

let lastSnapshot: OwnerBoundSnapshot | null = null;

const reads = new Map<string, Promise<unknown>>();
function readQuota(ownerKey: string): Promise<unknown> {
  const pending = reads.get(ownerKey);
  if (pending) return pending;
  const request = Promise.resolve().then(() =>
    window.electronAPI.maker.usage.getAccount('claude-code', CLAUDE_QUOTA_STATE_READ),
  );
  reads.set(ownerKey, request);
  const clear = () => { if (reads.get(ownerKey) === request) reads.delete(ownerKey); };
  void request.then(clear, clear);
  return request;
}


function isSnapshot(v: unknown): v is ClaudeAccountUsageSnapshot {
  if (!v || typeof v !== 'object') return false;
  const r = v as Partial<ClaudeAccountUsageSnapshot>;
  return (
    typeof r.spend === 'number' &&
    typeof r.maxBudget === 'number' &&
    r.maxBudget > 0 &&
    (r.currency === 'CNY' || r.currency === 'USD') &&
    (typeof r.todaySpend === 'number' || r.todaySpend === null)
  );
}

export function useClaudeAccountUsageResult(enabled: boolean) {
  const { dataOwnerId, dataOwnerGeneration, mode, user } = useAuth();
  const ownerKey =
    enabled &&
    dataOwnerId &&
    (mode === 'local' || (mode === 'cloud' && user?.membershipKind === 'org'))
      ? `${mode}:${dataOwnerId}:${dataOwnerGeneration}`
      : null;
  const [snapshot, setSnapshot] = useState<OwnerBoundSnapshot | null>(() =>
    ownerKey && lastSnapshot?.ownerKey === ownerKey ? lastSnapshot : null,
  );

  const reading = useRef(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const [request, setRequest] = useState<{ ownerKey: string; loading: boolean } | null>(null);

  useEffect(() => {
    if (!ownerKey) return;
    const cached = lastSnapshot?.ownerKey === ownerKey ? lastSnapshot : null;
    if (cached) setSnapshot(cached);
    let cancelled = false;
    setRequest({ ownerKey, loading: true });
    reading.current = true;
    void readQuota(ownerKey)
      .then((res) => {
        if (cancelled) return;
        if (isClaudeQuotaClear(res)) {
          lastSnapshot = {
            ownerKey,
            cachedAt: Date.now(),
            usage: null,
            unlimited: res.quotaState === 'unlimited',
          };
          setSnapshot(lastSnapshot);
          return;
        }
        if (!isSnapshot(res)) return;
        lastSnapshot = { ownerKey, cachedAt: Date.now(), usage: res, unlimited: false };
        setSnapshot(lastSnapshot);
      })
      .catch(() => {
      })
      .finally(() => {
        if (!cancelled) {
          reading.current = false;
          setRequest({ ownerKey, loading: false });
        }
      });
    return () => {
      cancelled = true;
      reading.current = false;
    };
  }, [ownerKey, revision]);

  useEffect(() => {
    if (!ownerKey) return;
    return window.electronAPI.maker.usage.onClaudeAccountChanged((p) => {
      if (p === null) {
        if (lastSnapshot?.ownerKey === ownerKey) lastSnapshot = null;
        setSnapshot(null);
        if (!reading.current) refresh();
        return;
      }
      if (!isSnapshot(p)) return;
      lastSnapshot = { ownerKey, cachedAt: Date.now(), usage: p, unlimited: false };
      setSnapshot(lastSnapshot);
    });
  }, [ownerKey, refresh]);

  const currentSnapshot = lastSnapshot?.ownerKey === ownerKey ? lastSnapshot : snapshot;
  return {
    unlimited: Boolean(ownerKey && currentSnapshot?.ownerKey === ownerKey && currentSnapshot.unlimited),
    usage: ownerKey && currentSnapshot?.ownerKey === ownerKey ? currentSnapshot.usage : null,
    loading: Boolean(ownerKey && (request?.ownerKey !== ownerKey || request.loading)),
    refresh,
  };
}

export function useClaudeAccountUsage(enabled: boolean): ClaudeAccountUsageSnapshot | null {
  return useClaudeAccountUsageResult(enabled).usage;
}
