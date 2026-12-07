import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { hasUnsavedAnnotationPreviewForHosts } from '@/components/chat/messageStreamAnnotationGuard';
import { browserWebviewPool } from '../lib/browserWebviewPool';
import { isTabHostedHere } from '../lib/tabHosting';
import { getBucket, subscribe } from '../store';
import type { TabState } from '../types';

export interface TabBodyHostDescriptor {
  tab: TabState;
  sessionId: string | null;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
}

function canHostGuest(tab: TabState): boolean {
  return tab.kind === 'web-browser' || tab.kind === 'file-browser';
}

export function useRetainedBrowserTabHosts(
  current: readonly TabBodyHostDescriptor[],
): TabBodyHostDescriptor[] {
  const previous = useRef<readonly TabBodyHostDescriptor[]>([]);
  const [, refresh] = useState(0);

  useEffect(() => {
    const onChange = () => refresh((version) => version + 1);
    const unsubscribeStore = subscribe(onChange);
    const unsubscribeRelease = browserWebviewPool.onRelease(onChange);
    const unsubscribeCreated = browserWebviewPool.onEntryCreated(onChange);
    return () => {
      unsubscribeStore();
      unsubscribeRelease();
      unsubscribeCreated();
    };
  }, []);

  function ownsUnsavedPreview(host: TabBodyHostDescriptor): boolean {
    return hasUnsavedAnnotationPreviewForHosts([host.sessionId, host.tab.id]);
  }

  const hosts: TabBodyHostDescriptor[] = [];
  const remaining = new Map(current.map((host) => [host.tab.id, host]));
  for (const host of previous.current) {
    const foreground = remaining.get(host.tab.id);
    if (foreground) {
      hosts.push(foreground);
      remaining.delete(host.tab.id);
      continue;
    }
    if (!host.sessionId || !isTabHostedHere(host.tab.id)) continue;
    const hasPooledGuest = Boolean(browserWebviewPool.peek(host.tab.id));
    const hasUnsavedPreview = ownsUnsavedPreview(host);
    if (!hasPooledGuest && !hasUnsavedPreview) continue;
    const bucket = getBucket(host.sessionId);
    const tab = bucket.hydrated && bucket.tabs.find((candidate) => candidate.id === host.tab.id);
    if (tab && (hasUnsavedPreview || canHostGuest(tab))) hosts.push({ ...host, tab });
  }
  hosts.push(...remaining.values());

  useLayoutEffect(() => {
    previous.current = hosts;
  });

  return hosts;
}
