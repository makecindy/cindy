import { useEffect, useState } from 'react';

import { useOptionalAuthUser, useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { cloudComputerEntry } from '@cindy/maker-shared/device-list';

export type CloudComputerEntry = NonNullable<ReturnType<typeof cloudComputerEntry>>;
export type CloudComputerAction = CloudComputerEntry['action'] | 'addCloud';

let cloudEntryCacheByApi = new WeakMap<object, { owner: string; entry: CloudComputerEntry | null }>();
subscribeDataOwnerGeneration(() => {
  cloudEntryCacheByApi = new WeakMap<object, { owner: string; entry: CloudComputerEntry | null }>();
});

function readCloudEntryCache(owner: string): { owner: string; entry: CloudComputerEntry | null } | null {
  const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!api) return null;
  const cached = cloudEntryCacheByApi.get(api);
  return cached && cached.owner === owner ? cached : null;
}

export function useCloudComputerEntry(enabled = true): CloudComputerEntry | null {
  const user = useOptionalAuthUser();
  const generation = useOptionalDataOwnerGeneration();
  const member = user?.membershipKind === 'org' ? user.id : undefined;
  const org = user?.orgId;
  const owner = JSON.stringify([member, org, generation]);
  const [result, setResult] = useState<{ owner: string; entry: CloudComputerEntry | null } | null>(() =>
    readCloudEntryCache(owner),
  );
  useEffect(() => {
    if (!enabled || !member || !org) return;
    const cached = readCloudEntryCache(owner);
    if (cached) setResult(cached);
    let current = true;
    const api = window.electronAPI?.deviceLink;
    const read = api?.cloudComputerEntry;
    if (read)
      void read()
        .then((value) => {
          if (!current) return;
          const next = { owner, entry: cloudComputerEntry(value, member, org) };
          if (api) cloudEntryCacheByApi.set(api, next);
          setResult(next);
        })
        .catch(() => {
          if (current) setResult(null);
        });
    return () => {
      current = false;
    };
  }, [enabled, member, org, owner]);
  return enabled && result?.owner === owner ? result.entry : null;
}

export function cloudComputerActions(entry: CloudComputerEntry): CloudComputerAction[] {
  return 'canAdd' in entry && entry.canAdd ? [entry.action, 'addCloud'] : [entry.action];
}

export async function openCloudComputerPage(entry: CloudComputerEntry, action: CloudComputerAction): Promise<void> {
  const url = new URL(entry.url);
  url.searchParams.set('app', BRAND_IDENTITY.primaryScheme);
  if (action === 'addCloud') url.searchParams.set('add', '1');
  const result = await window.electronAPI.openExternal(url.href);
  if (!result.success) throw new Error('The cloud computer page did not open');
}
