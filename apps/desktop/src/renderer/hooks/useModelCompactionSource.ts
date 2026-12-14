import { useEffect, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useModelSettingsSource } from '@/components/settings/modelSettingsSource';
import {
  type GlobalCompactionView,
} from '@/lib/modelCompactionSource';
import type {
  ModelCompactionSource,
  ModelContextLimitView,
} from '../../shared/modelContextLimit';

export function useModelCompactionSource(
  compaction: ModelContextLimitView['compaction'],
  localSettingsAvailable = true,
): ModelCompactionSource | null {
  const remote = useModelSettingsSource() !== null || !localSettingsAvailable;
  const [globalState, setGlobalState] = useState<
    { status: 'loading' | 'error' | 'unsupported' } | { status: 'available'; value: GlobalCompactionView }
  >({ status: 'loading' });
  useEffect(() => {
    if (remote) {
      setGlobalState({ status: 'unsupported' });
      return;
    }
    let stale = false;
    let latest = 0;
    const getGlobal = window.electronAPI?.maker?.getGlobalModelCompaction;
    if (typeof getGlobal !== 'function') {
      setGlobalState({ status: 'unsupported' });
      return;
    }
    const read = async () => {
      const request = ++latest;
      const owner = getDataOwnerGeneration();
      setGlobalState({ status: 'loading' });
      try {
        const next = await getGlobal();
        if (!stale && request === latest && isDataOwnerGenerationCurrent(owner)) {
          if (next && Number.isFinite(next.pct) && (next.source === 'global' || next.source === 'default'))
            setGlobalState({ status: 'available', value: next });
          else
            setGlobalState({ status: 'error' });
        }
      } catch {
        if (!stale && request === latest && isDataOwnerGenerationCurrent(owner))
          setGlobalState({ status: 'error' });
      }
    };
    void read();
    const unsubscribeProviders = window.electronAPI?.maker?.onProvidersChanged?.(() => {
      void read();
    });
    const unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      setGlobalState({ status: 'loading' });
      void read();
    });
    return () => {
      stale = true;
      latest += 1;
      unsubscribeProviders?.();
      unsubscribeOwner();
    };
  }, [remote]);
  if (!compaction) return null;
  if (compaction.isCustomized) return 'custom';
  if (remote) return null;
  if (globalState.status === 'unsupported') return 'default';
  if (globalState.status !== 'available') return null;
  return globalState.value.source === 'global' ? 'global' : 'default';
}
