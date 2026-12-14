import { useEffect, useRef, useState } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { isWindowVisiblyFocused, useWindowVisible } from '@/hooks/useWindowVisible';
import { createLogger } from '@/lib/logger';
import { markScheduleRunsReadAndSync } from '../lib/scheduleRunReadSync';

const log = createLogger('ReadFailedScheduleRuns');

function scopeKey(deviceId?: string, sessionId?: string): string {
  return `${deviceId ?? ''}\u0000${sessionId ?? ''}`;
}

function runKey(scope: string, runId: string): string {
  return `${scope}\u0000${runId}`;
}

function isRemoteDeviceReady(deviceId: string): boolean {
  return !unresponsiveDevicesStore.has(deviceId) && remoteProjectsStore.getDeviceIds().includes(deviceId);
}

export function useReadFailedScheduleRuns(
  runIds: readonly string[],
  viewVisible: boolean,
  deviceId?: string,
  sessionId?: string,
) {
  const windowVisible = useWindowVisible(viewVisible);
  const runIdsKey = JSON.stringify([...runIds].sort());
  const [retryRevision, setRetryRevision] = useState(0);
  const mountedRef = useRef(true);
  const visitRef = useRef({
    scope: scopeKey(deviceId, sessionId),
    active: false,
    gen: 0,
    failed: new Set<string>(),
    inFlight: new Map<string, symbol>(),
    retryAfterInFlight: new Set<string>(),
  });

  useEffect(() => {
    mountedRef.current = true;
    const visit = visitRef.current;
    return () => {
      mountedRef.current = false;
      visit.active = false;
      visit.gen += 1;
      visit.failed.clear();
      visit.retryAfterInFlight.clear();
    };
  }, []);

  useEffect(() => subscribeDataOwnerGeneration(() => {
    const visit = visitRef.current;
    visit.gen += 1;
    visit.failed.clear();
    visit.retryAfterInFlight.clear();
    if (mountedRef.current) setRetryRevision((n) => n + 1);
  }), []);

  useEffect(() => {
    if (!deviceId) return undefined;
    let wasReady = isRemoteDeviceReady(deviceId);
    const onStoreChange = () => {
      const nowReady = isRemoteDeviceReady(deviceId);
      const recovered = !wasReady && nowReady;
      wasReady = nowReady;
      if (!recovered) return;
      const visit = visitRef.current;
      visit.gen += 1;
      visit.failed.clear();
      visit.retryAfterInFlight.clear();
      if (mountedRef.current) setRetryRevision((n) => n + 1);
    };
    const offUnresponsive = unresponsiveDevicesStore.subscribe(onStoreChange);
    const offRemote = remoteProjectsStore.subscribe(onStoreChange);
    return () => {
      offUnresponsive();
      offRemote();
    };
  }, [deviceId]);

  useEffect(() => {
    const visit = visitRef.current;
    const scope = scopeKey(deviceId, sessionId);
    const active = viewVisible && windowVisible && isWindowVisiblyFocused();

    if (visit.scope !== scope) {
      visit.scope = scope;
      visit.gen += 1;
      visit.failed.clear();
      visit.retryAfterInFlight.clear();
    }

    if (!active) {
      if (visit.active) {
        visit.active = false;
        visit.gen += 1;
        visit.failed.clear();
        visit.retryAfterInFlight.clear();
      }
      return;
    }

    visit.active = true;
    const seenRunIds: string[] = runIdsKey === '[]' ? [] : JSON.parse(runIdsKey);
    const present = new Set(seenRunIds);
    for (const id of [...visit.failed]) {
      if (!present.has(id) && !visit.inFlight.has(runKey(scope, id))) {
        visit.failed.delete(id);
      }
    }

    const toMark: string[] = [];
    for (const id of seenRunIds) {
      const key = runKey(scope, id);
      if (visit.failed.has(id)) continue;
      if (visit.inFlight.has(key)) {
        visit.retryAfterInFlight.add(key);
        continue;
      }
      toMark.push(id);
    }

    if (toMark.length === 0) return;

    const batchGen = visit.gen;
    const owner = getDataOwnerGeneration();
    const token = Symbol();
    for (const id of toMark) {
      const key = runKey(scope, id);
      visit.inFlight.set(key, token);
      visit.retryAfterInFlight.delete(key);
    }

    const settleBatch = (failedIds: readonly string[]): void => {
      let shouldRetry = false;
      if (failedIds.length > 0) {
        if (visit.gen === batchGen && visit.scope === scope && isDataOwnerGenerationCurrent(owner)) {
          for (const id of failedIds) visit.failed.add(id);
        } else if (mountedRef.current && visit.active && visit.scope === scope) {
          for (const id of failedIds) {
            if (visit.retryAfterInFlight.has(runKey(scope, id))) {
              shouldRetry = true;
            }
          }
        }
      }
      for (const id of toMark) {
        const key = runKey(scope, id);
        if (visit.inFlight.get(key) === token) {
          visit.inFlight.delete(key);
        }
        visit.retryAfterInFlight.delete(key);
      }
      if (shouldRetry) setRetryRevision((n) => n + 1);
    };

    void markScheduleRunsReadAndSync(toMark, deviceId)
      .then(({ failed }) => {
        settleBatch(failed);
        if (failed.length > 0) log.warn('Could not mark seen runs read', { count: failed.length });
      })
      .catch(() => {
        settleBatch(toMark);
        log.warn('Could not sync seen runs');
      });
  }, [runIdsKey, viewVisible, windowVisible, deviceId, sessionId, retryRevision]);
}
