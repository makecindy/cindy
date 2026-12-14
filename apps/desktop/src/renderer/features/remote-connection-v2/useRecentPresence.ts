import { useEffect, useState } from 'react';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export interface PresenceEvent {
  deviceId: string;
  name: string;
  app?: string;
  online: boolean;
  at: number;
}

const MAX_EVENTS = 20;

export function appendPresenceEvent(list: readonly PresenceEvent[], next: PresenceEvent): readonly PresenceEvent[] {
  const last = list.find((e) => e.deviceId === next.deviceId);
  if (last && last.online === next.online) return list;
  return [next, ...list].slice(0, MAX_EVENTS);
}

export function useRecentPresence(active: boolean): readonly PresenceEvent[] {
  const [events, setEvents] = useState<readonly PresenceEvent[]>([]);
  useEffect(() => subscribeDataOwnerGeneration(() => setEvents([])), []);
  useEffect(() => {
    const api = window.electronAPI?.deviceLink;
    if (!active || !api?.onPresenceChanged) return undefined;
    const off = api.onPresenceChanged((snap) => {
      setEvents((prev) => appendPresenceEvent(prev, {
        deviceId: snap.deviceId,
        name: snap.deviceName,
        app: snap.app,
        online: snap.online,
        at: Date.now(),
      }));
    });
    return off;
  }, [active]);
  return events;
}
