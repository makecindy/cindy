import React, { lazy, Suspense, useEffect, useState } from 'react';
import { recapSeason } from '@/components/settings/usage/recapThemes';
import { useVisibleNow } from '@/hooks/useWindowVisible';

const RecapInvitation = lazy(() => import('@/components/settings/usage/RecapInvitation'));

export function YearRecapGift({ owner }: { owner: string }) {
  const year = recapSeason(new Date(useVisibleNow(60_000)));
  return year === null ? null : <Season key={JSON.stringify([year, owner])} owner={owner} year={year} />;
}

const dismissed = new Set<string>();
function Season({ owner, year }: { owner: string; year: number }) {
  const storageKey = 'cindy.recap.' + year + '.' + owner;
  const [hidden, setHidden] = useState(() => {
    try {
      return dismissed.has(storageKey) || localStorage.getItem(storageKey) === '1';
    } catch {
      return dismissed.has(storageKey);
    }
  });
  useEffect(() => {
    if (hidden) return;
    const sync = (e: StorageEvent) => {
      if (e.key === storageKey && e.newValue === '1') setHidden(true);
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [hidden, storageKey]);
  if (hidden) return null;
  return (
    <Suspense fallback={null}>
      <RecapInvitation
        owner={owner}
        year={year}
        remember={() => {
          dismissed.add(storageKey);
          try {
            localStorage.setItem(storageKey, '1');
          } catch {
            return;
          }
        }}
        hide={() => setHidden(true)}
      />
    </Suspense>
  );
}
