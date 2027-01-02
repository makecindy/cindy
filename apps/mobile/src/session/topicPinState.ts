import { useCallback, useEffect, useState } from 'react';
import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';

type PendingPins = ReadonlyMap<string, { pinnedAt: string | null }>;

let pendingPins: PendingPins = new Map();
const listeners = new Set<(pins: PendingPins) => void>();
const topicKey = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);

function publish(next: PendingPins): void {
  pendingPins = next;
  for (const listener of listeners) listener(next);
}

subscribeMobileAuthOwner(() => { if (pendingPins.size > 0) publish(new Map()); });

export function showPendingTopicPin(deviceId: string, sessionId: string, pinnedAt: string | null): () => void {
  const key = topicKey(deviceId, sessionId);
  const entry = { pinnedAt };
  publish(new Map(pendingPins).set(key, entry));
  return () => {
    if (pendingPins.get(key) !== entry) return;
    const next = new Map(pendingPins);
    next.delete(key);
    publish(next);
  };
}

export type ShownPinnedAt = (sessionId: string, saved: string | null | undefined) => string | null;

export function useShownPinnedAt(deviceId: string): ShownPinnedAt {
  const [pins, setPins] = useState(() => pendingPins);
  useEffect(() => {
    setPins(pendingPins);
    listeners.add(setPins);
    return () => { listeners.delete(setPins); };
  }, []);
  return useCallback((sessionId, saved) => {
    const pending = pins.get(topicKey(deviceId, sessionId));
    return pending ? pending.pinnedAt : saved || null;
  }, [deviceId, pins]);
}
