import { useCallback, useEffect, useState } from 'react';

import {
  addTab as storeAddTab,
  closeTabs as storeCloseTabs,
  getTabs,
  removeTab as storeRemoveTab,
  reorderTabs as storeReorderTabs,
  subscribe,
} from '../lib/openTabsStore';

export interface UseOpenTabsReturn {
  tabs: string[];
  addTab: (relPath: string) => void;
  removeTab: (relPath: string) => void;
  closeTabs: (paths: readonly string[]) => string[];
  reorderTabs: (fromIdx: number, toIdx: number) => void;
}

export function useOpenTabs(workdir: string): UseOpenTabsReturn {
  const [tabs, setTabs] = useState<string[]>(() => getTabs(workdir));

  useEffect(() => {
    setTabs(getTabs(workdir));
    return subscribe((wd) => {
      if (wd === workdir) setTabs(getTabs(workdir));
    });
  }, [workdir]);

  const addTab = useCallback((relPath: string) => storeAddTab(workdir, relPath), [workdir]);
  const removeTab = useCallback((relPath: string) => storeRemoveTab(workdir, relPath), [workdir]);
  const closeTabs = useCallback(
    (paths: readonly string[]) => storeCloseTabs(workdir, paths),
    [workdir],
  );
  const reorderTabs = useCallback(
    (fromIdx: number, toIdx: number) => storeReorderTabs(workdir, fromIdx, toIdx),
    [workdir],
  );

  return { tabs, addTab, removeTab, closeTabs, reorderTabs };
}
