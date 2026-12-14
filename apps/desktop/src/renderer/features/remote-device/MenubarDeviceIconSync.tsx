import { useEffect, useRef, useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';

import { useDeviceIconPreferences } from './deviceIconStore';

const log = createLogger('MenubarDeviceIconSync');

export function MenubarDeviceIconSync() {
  const preferences = useDeviceIconPreferences();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const pushed = useRef<{ preferences: typeof preferences; owner: typeof owner } | null>(null);
  useEffect(() => {
    if (!owner.dataOwnerId) return;
    if (pushed.current?.preferences === preferences && pushed.current.owner === owner) return;
    const attempt = { preferences, owner };
    pushed.current = attempt;
    void Promise.resolve(
      window.electronAPI.menubarSetDeviceIconPrefs({
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.generation,
        icons: { ...preferences.icons },
        cloudIds: [...preferences.cloudIds],
      }),
    ).catch((error: unknown) => {
      if (pushed.current === attempt) pushed.current = null;
      log.warn('failed to sync device icons to the menu bar panel', error);
    });
  }, [preferences, owner]);
  return null;
}
