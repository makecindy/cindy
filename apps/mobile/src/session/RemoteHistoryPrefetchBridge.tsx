import { useEffect, useRef } from 'react';
import { mergeHistoryPrefetchRequest, type HistoryPrefetchRequest } from '@cindy/maker-shared/message-window';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { historyPrefetchInvoke, prefetchRemoteHistories } from './remoteHistoryPrefetch';
import { hasActiveRemoteHistoryView } from './remoteHistoryViews';
import { remoteSessionStore } from './remoteSessionStore';

const PREFETCH_DELAY_MS = 1500;
const ACTIVE_SESSION_PREFETCH_DELAY_MS = 8000;

export function RemoteHistoryPrefetchBridge() {
  const { invoke } = useDeviceLinkActions();
  const { accountGeneration } = useAuth();
  const latest = useRef({ invoke, accountGeneration });
  latest.current = { invoke, accountGeneration };
  useEffect(() => {
    const generation = accountGeneration;
    let active = true;
    const isCurrent = () => active && latest.current.accountGeneration === generation;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const pending = new Map<string, HistoryPrefetchRequest>();
    const runDevicePrefetch = (deviceId: string) => {
      timers.delete(deviceId);
      const request = pending.get(deviceId);
      if (!request) return;
      pending.delete(deviceId);
      if (!isCurrent()) return;
      const start = () => {
        if (!isCurrent()) return;
        const reader = createMobileMakerTransport({
          deviceId, invoke: historyPrefetchInvoke(latest.current.invoke, isCurrent), isCurrent,
        });
        void prefetchRemoteHistories(deviceId, reader, isCurrent, request.targets, request.recent);
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (isCurrent()) start();
        });
      } else {
        start();
      }
    };
    const unsubscribe = remoteSessionStore.onSessionHistoryPrefetchRequested((deviceId, sessionId) => {
      pending.set(deviceId, mergeHistoryPrefetchRequest(pending.get(deviceId), sessionId ? new Set([sessionId]) : undefined));
      if (timers.has(deviceId)) return;
      const delayMs = hasActiveRemoteHistoryView() ? ACTIVE_SESSION_PREFETCH_DELAY_MS : PREFETCH_DELAY_MS;
      timers.set(deviceId, setTimeout(() => runDevicePrefetch(deviceId), delayMs));
    });
    return () => {
      active = false;
      unsubscribe();
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, [accountGeneration]);
  return null;
}
