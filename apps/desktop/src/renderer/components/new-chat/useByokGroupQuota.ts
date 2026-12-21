import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useOptionalAuthUser, useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import type { ByokGroupQuotaSnapshot } from '../../../shared/modelAccess';

export function useByokGroupQuota(panel: RefObject<HTMLDivElement | null>, open: boolean, hasCandidates: boolean) {
  const user = useOptionalAuthUser();
  const generation = useOptionalDataOwnerGeneration();
  const organizationId = user?.membershipKind === 'org' ? user.orgId : null;
  const owner = organizationId ? JSON.stringify([generation, organizationId, user?.id]) : null;
  const [result, setResult] = useState<{ owner: string; data: ByokGroupQuotaSnapshot } | null>(null);
  const session = useRef<{ requested: boolean } | null>(null);

  useEffect(() => {
    setResult(null);
    if (!open || !owner) return;
    session.current = { requested: false };
    return () => { session.current = null; };
  }, [open, owner]);

  useEffect(() => {
    const element = panel.current;
    const current = session.current;
    if (!open || !owner || !organizationId || !element || !hasCandidates || !current || current.requested
      || typeof IntersectionObserver === 'undefined') return;
    let disposed = false;
    let intersecting = false;
    const load = () => {
      if (disposed || session.current !== current || current.requested || !intersecting || document.visibilityState === 'hidden'
        || !element.isConnected || element.closest('[hidden], [aria-hidden="true"], [inert]')
        || element.checkVisibility?.({ visibilityProperty: true }) === false) return;
      const read = window.electronAPI?.modelAccess?.getByokGroupQuota;
      if (!read) return;
      current.requested = true;
      void read().then(data => {
        if (session.current === current && data?.organizationId === organizationId) setResult({ owner, data });
      }).catch(() => undefined);
    };
    const observer = new IntersectionObserver(entries => {
      intersecting = entries.some(entry => entry.isIntersecting && entry.intersectionRatio > 0);
      load();
    });
    observer.observe(element);
    document.addEventListener('visibilitychange', load);
    return () => {
      disposed = true;
      observer.disconnect();
      document.removeEventListener('visibilitychange', load);
    };
  }, [panel, open, owner, organizationId, hasCandidates]);

  return useMemo(() => {
    if (!open || !owner || result?.owner !== owner) return null;
    const { groups, currency, consoleUsageUrl } = result.data;
    return { currency, consoleUsageUrl, models: new Map(groups.flatMap(group => group.modelIds.map(id => [id, group] as const))) };
  }, [open, owner, result]);
}
