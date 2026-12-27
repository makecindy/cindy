import { useEffect, useRef, useState } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';

export function usePersonalBotOwner() {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [scope] = useState(() => {
    const { dataOwnerId } = getDataOwnerGeneration();
    const isCurrent = (owner = getDataOwnerGeneration()) =>
      mounted.current && owner.dataOwnerId === dataOwnerId && isDataOwnerGenerationCurrent(owner);
    let queuedFor = getDataOwnerGeneration();
    let schedule = createCoalescedRefresh<void>();
    const refresh = (read: (owner: DataOwnerGeneration) => Promise<void>) => {
      const owner = getDataOwnerGeneration();
      if (queuedFor !== owner) {
        queuedFor = owner;
        schedule = createCoalescedRefresh<void>();
      }
      return schedule(() => read(owner));
    };
    let stopInitial: (() => void) | undefined;
    const loadInitial = (read: () => Promise<unknown>) => {
      const load = () => { if (isCurrent()) void read(); };
      stopInitial = subscribeDataOwnerGeneration(load);
      load();
      return stopInitial;
    };
    return { isCurrent, refresh, loadInitial, finishInitial: () => stopInitial?.() };
  });
  return scope;
}
