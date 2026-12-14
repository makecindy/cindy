import { useCallback, useEffect, useRef, useState } from 'react';
import type { SchedulerEvent } from '@cindy/maker-scheduler';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { scheduleItemKey } from '../lib/schedulerTransport';

export interface RunNowBusyGuard {
  busyIds: ReadonlySet<string>;
  begin: (scheduleId: string) => boolean;
  release: (scheduleId: string) => void;
}

export function useRunNowBusyGuard(): RunNowBusyGuard {
  const ref = useRef<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const begin = useCallback((scheduleId: string): boolean => {
    if (ref.current.has(scheduleId)) return false;
    ref.current.add(scheduleId);
    setBusyIds(new Set(ref.current));
    return true;
  }, []);

  const release = useCallback((scheduleId: string) => {
    if (ref.current.delete(scheduleId)) {
      setBusyIds(new Set(ref.current));
    }
  }, []);

  useEffect(() => {
    const handleEvent = (ev: SchedulerEvent, deviceId: string | null) => {
      if (
        ev.type === 'fired' ||
        ev.type === 'completed' ||
        ev.type === 'failed' ||
        ev.type === 'deferred' ||
        ev.type === 'skipped'
      ) {
        release(scheduleItemKey(deviceId, ev.scheduleId));
        if (!deviceId) release(ev.scheduleId);
      }
    };
    const offLocal = window.electronAPI.maker.schedule.onEvent((raw, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      handleEvent(raw as SchedulerEvent, null);
    });
    const offRemote = window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
      if (push.channel !== 'maker:schedule:event') return;
      if (!isDeviceLinkRemotePushCurrent(push, stamp)) return;
      const ev = push.payload as SchedulerEvent | undefined;
      if (ev && typeof ev === 'object') {
        handleEvent(ev, push.deviceId);
      }
    });
    return () => {
      offLocal();
      offRemote?.();
    };
  }, [release]);

  return { busyIds, begin, release };
}
