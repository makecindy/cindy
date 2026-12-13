import { useEffect, useState } from 'react';

export interface RetainedRightSidebarMountInput {
  available: boolean;
  loaded: boolean;
  detached: boolean;
}

export interface RetainedRightSidebarMount {
  mounted: boolean;
  forceCollapsed: boolean;
}

export function useRetainedRightSidebarMount({
  available,
  loaded,
  detached,
}: RetainedRightSidebarMountInput): RetainedRightSidebarMount {
  const mountable = loaded && !detached;
  const [everMounted, setEverMounted] = useState(false);
  useEffect(() => {
    if (!mountable) setEverMounted(false);
    else if (available) setEverMounted(true);
  }, [available, mountable]);

  return { mounted: mountable && (available || everMounted), forceCollapsed: !available };
}
