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
  const currentIdsRef = useRef<ReadonlySet<string>>(new Set());
  const [, refresh] = useState(0);

  const remaining = new Map(current.map((host) => [host.tab.id, host]));

  useEffect(() => {
    const hasBackgroundRetained = (predicate: (host: TabBodyHostDescriptor) => boolean) =>
      previous.current.some(
        (host) => !currentIdsRef.current.has(host.tab.id) && predicate(host),
      );
    const unsubscribeStore = subscribe((changedSessionId) => {
      if (!hasBackgroundRetained((host) => !changedSessionId || host.sessionId === changedSessionId)) {
        return;
      }
      refresh((version) => version + 1);
    });
    const unsubscribeRelease = browserWebviewPool.onRelease((releasedTabId) => {
      if (!hasBackgroundRetained((host) => host.tab.id === releasedTabId)) return;
      refresh((version) => version + 1);
    });
    const unsubscribeCreated = browserWebviewPool.onEntryCreated((createdTabId) => {
      if (!previous.current.some((host) => host.tab.id === createdTabId && canHostGuest(host.tab))) return;
      refresh((version) => version + 1);
    });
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
    currentIdsRef.current = new Set(current.map((host) => host.tab.id));
    previous.current = hosts;
  });

  return hosts;
}
