import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useOptionalAuthUser, useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { earliestQuotaReset, unexpiredQuotaGroups } from '../../../shared/byokGroupQuotaExpiry';
import type { ByokGroupQuotaSnapshot } from '../../../shared/modelAccess';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

interface QuotaSession {
  request: 'idle' | 'pending' | 'done';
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
    session.current = { request: 'idle' };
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
      current.request = 'pending';
      void read().then(data => {
        if (session.current !== current) return;
        setResult(data?.organizationId === organizationId
          ? { owner, data: { ...data, groups: unexpiredQuotaGroups(data.groups, Date.now()) } }
          : null);
      }).catch(() => undefined).finally(() => { current.request = 'done'; });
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
      const now = Date.now();
      if (now < resetAt) {
        timer = window.setTimeout(expire, Math.min(resetAt - now, MAX_TIMEOUT_MS));
        return;
      }
      setResult(latest => latest === result
        ? { owner, data: { ...result.data, groups: unexpiredQuotaGroups(result.data.groups, now) } }
        : latest);
      if (current.request !== 'pending') {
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
    return { currency, consoleUsageUrl, models: new Map(groups.flatMap(group => group.modelIds.map(id => [id, group] as const))) };
  }, [open, owner, result]);
}
