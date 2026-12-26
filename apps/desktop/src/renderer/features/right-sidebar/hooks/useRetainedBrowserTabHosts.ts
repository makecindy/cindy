import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerIdCurrent,
  type DataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { subscribeRemoteSessionRemoval } from '@/features/device-link/remoteProjectsStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { browserWebviewPool } from '../lib/browserWebviewPool';
import { isTabHostedHere } from '../lib/tabHosting';
import { getUnsavedFileTabIds, subscribeUnsavedFileTabs } from '../lib/unsavedFileTabs';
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
  inGroup: (tabId: string) => boolean = () => true,
): TabBodyHostDescriptor[] {
  const previous = useRef<readonly TabBodyHostDescriptor[]>([]);
  const currentIdsRef = useRef<ReadonlySet<string>>(new Set());
  const pinnedIdsRef = useRef<ReadonlySet<string>>(new Set());
  const deletedSessions = useRef(new Set<string>());
  const ownersRef = useRef<ReadonlyMap<string, DataOwnerGeneration>>(new Map());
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
      if (!previous.current.some((host) => host.tab.id === createdTabId)) return;
      refresh((version) => version + 1);
    });
    const releaseDeletedSession = (sessionId: string) => {
      deletedSessions.current.add(sessionId);
      if (hasBackgroundRetained((host) => host.sessionId === sessionId)) refresh((version) => version + 1);
    };
    const unsubscribePatches = sessionsStore.subscribePatches((sessionId, patch) => {
      if (patch.status === 'deleted') releaseDeletedSession(sessionId);
      else if (patch.status) deletedSessions.current.delete(sessionId);
    });
    const unsubscribeRemoval = subscribeRemoteSessionRemoval(releaseDeletedSession);
    const unsubscribeUnsaved = subscribeUnsavedFileTabs((tabId) => {
      if (!pinnedIdsRef.current.has(tabId) && !hasBackgroundRetained((host) => host.tab.id === tabId)) return;
      refresh((version) => version + 1);
    });
    const unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      if (hasBackgroundRetained(() => true)) refresh((version) => version + 1);
    });
    return () => {
      unsubscribeStore();
      unsubscribeRelease();
      unsubscribeCreated();
      unsubscribePatches();
      unsubscribeRemoval();
      unsubscribeUnsaved();
      unsubscribeOwner();
    };
  }, []);

  const unsavedTabIds = getUnsavedFileTabIds();
  const pinnedIds = new Set<string>();
  const hosts: TabBodyHostDescriptor[] = [];
  for (const host of previous.current) {
    const owner = ownersRef.current.get(host.tab.id);
    const unsaved = unsavedTabIds.has(host.tab.id) && owner !== undefined && isDataOwnerIdCurrent(owner);
    const foreground = remaining.get(host.tab.id);
    if (foreground) {
      const { workdir, remoteHostId, deviceLinkDeviceId } = host;
      const moved = workdir !== foreground.workdir || remoteHostId !== foreground.remoteHostId
        || deviceLinkDeviceId !== foreground.deviceLinkDeviceId;
      if (unsaved && moved) pinnedIds.add(host.tab.id);
      hosts.push(unsaved && moved ? { ...foreground, workdir, remoteHostId, deviceLinkDeviceId } : foreground);
      remaining.delete(host.tab.id);
      continue;
    }
    if (!host.sessionId || !isTabHostedHere(host.tab.id)) continue;
    const keepsEdits = unsaved && inGroup(host.tab.id) && !deletedSessions.current.has(host.sessionId);
    if (!keepsEdits && !browserWebviewPool.peek(host.tab.id)) continue;
    const bucket = getBucket(host.sessionId);
    const tab = bucket.hydrated && bucket.tabs.find((candidate) => candidate.id === host.tab.id);
    if (tab && canHostGuest(tab)) hosts.push({ ...host, tab });
  }
  hosts.push(...remaining.values());

  useLayoutEffect(() => {
    currentIdsRef.current = new Set(current.map((host) => host.tab.id));
    pinnedIdsRef.current = pinnedIds;
    previous.current = hosts.filter(({ tab }) => canHostGuest(tab));
    ownersRef.current = new Map(previous.current.map(({ tab }) =>
      [tab.id, ownersRef.current.get(tab.id) ?? getDataOwnerGeneration()]));
  });

  return hosts;
}
