import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useOptionalAuthUser, useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { earliestQuotaReset, unexpiredQuotaGroups } from '../../../shared/byokGroupQuotaExpiry';
import type { ByokGroupQuotaSnapshot, ByokQuotaGroup } from '../../../shared/modelAccess';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

function takesPriority(group: ByokQuotaGroup, previous: ByokQuotaGroup): boolean {
  const remaining = group.limit - group.spend;
  const otherRemaining = previous.limit - previous.spend;
  if (remaining <= 0 && otherRemaining <= 0) {
    const reset = group.resetAt ? Date.parse(group.resetAt) : 0;
    const otherReset = previous.resetAt ? Date.parse(previous.resetAt) : 0;
    return reset && otherReset && reset !== otherReset ? reset > otherReset : !group.daily && !group.weekly;
  }
  return remaining < otherRemaining;
}

interface QuotaSession {
  request: 'idle' | 'pending' | 'done';
  pendingExpiryRefetch: boolean;
  lastGroups: ByokGroupQuotaSnapshot['groups'];
  load?: () => void;
}

export function useByokGroupQuota(panel: RefObject<HTMLDivElement | null>, open: boolean, hasCandidates: boolean) {
  const user = useOptionalAuthUser();
  const generation = useOptionalDataOwnerGeneration();
  const organizationId = user?.membershipKind === 'org' ? user.orgId : null;
  const owner = organizationId ? JSON.stringify([generation, organizationId, user?.id]) : null;
  const [result, setResult] = useState<{ owner: string; data: ByokGroupQuotaSnapshot } | null>(null);
  const session = useRef<QuotaSession | null>(null);

  useEffect(() => {
    setResult(null);
    if (!open || !owner) return;
    session.current = { request: 'idle', pendingExpiryRefetch: false, lastGroups: [] };
    return () => { session.current = null; };
  }, [open, owner]);

  useEffect(() => {
    const element = panel.current;
    const current = session.current;
    if (!open || !owner || !organizationId || !element || !hasCandidates || !current
      || typeof IntersectionObserver === 'undefined') return;
    let intersecting = false;
    const load = () => {
      if (current.load !== load || session.current !== current || current.request !== 'idle' || !intersecting || document.visibilityState === 'hidden'
        || !element.isConnected || element.closest('[hidden], [aria-hidden="true"], [inert]')
        || element.checkVisibility?.({ visibilityProperty: true }) === false) return;
      const read = window.electronAPI?.modelAccess?.getByokGroupQuota;
      if (!read) return;
      const nextResetAt = earliestQuotaReset(unexpiredQuotaGroups(current.lastGroups, Date.now()));
      current.request = 'pending';
      void read().then(data => {
        if (session.current !== current) return;
        const snapshot = data?.organizationId === organizationId
          ? { ...data, groups: unexpiredQuotaGroups(data.groups, Date.now()) }
          : null;
        current.lastGroups = snapshot?.groups ?? [];
        setResult(snapshot ? { owner, data: snapshot } : null);
      }).catch(() => undefined).finally(() => {
        if (session.current !== current) return;
        const refetch = current.pendingExpiryRefetch || Date.now() >= nextResetAt;
        current.pendingExpiryRefetch = false;
        current.request = refetch ? 'idle' : 'done';
        if (refetch) current.load?.();
      });
    };
    current.load = load;
    const observer = new IntersectionObserver(entries => {
      intersecting = entries.some(entry => entry.isIntersecting && entry.intersectionRatio > 0);
      load();
    });
    observer.observe(element);
    document.addEventListener('visibilitychange', load);
    return () => {
      delete current.load;
      observer.disconnect();
      document.removeEventListener('visibilitychange', load);
    };
  }, [panel, open, owner, organizationId, hasCandidates]);

  useEffect(() => {
    const current = session.current;
    if (!open || !current || !owner || result?.owner !== owner) return;
    const resetAt = earliestQuotaReset(result.data.groups);
    if (!Number.isFinite(resetAt)) return;
    let timer: number;
    const expire = () => {
      if (session.current !== current || current.lastGroups !== result.data.groups) return;
      const now = Date.now();
      if (now < resetAt) {
        timer = window.setTimeout(expire, Math.min(resetAt - now, MAX_TIMEOUT_MS));
        return;
      }
      const groups = unexpiredQuotaGroups(result.data.groups, now);
      current.lastGroups = groups;
      setResult({ owner, data: { ...result.data, groups } });
      if (current.request === 'pending') {
        current.pendingExpiryRefetch = true;
      } else {
        current.request = 'idle';
        current.load?.();
      }
    };
    expire();
    return () => window.clearTimeout(timer);
  }, [open, owner, result]);

  return useMemo(() => {
    if (!open || !owner || result?.owner !== owner) return null;
    const { groups, currency, consoleUsageUrl } = result.data;
    const models = new Map<string, ByokQuotaGroup>();
    const otherPeriods = new Map<string, ByokQuotaGroup[]>();
    for (const group of groups) {
      for (const id of group.modelIds) {
        const previous = models.get(id);
        const primary = !previous || takesPriority(group, previous);
        if (primary) models.set(id, group);
        if (previous) otherPeriods.set(id, [...(otherPeriods.get(id) ?? []), primary ? previous : group]);
      }
    }
    return { currency, consoleUsageUrl, models, otherPeriods };
  }, [open, owner, result]);
}
