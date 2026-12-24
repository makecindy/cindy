import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

type Sender = (text: string, current: () => boolean) => Promise<boolean>;
const senders = new Map<string, (text: string) => Promise<boolean>>();
const listeners = new Set<() => void>();

export function useReviewKey(sessionId: string, deviceId: string | null) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  return JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, sessionId]);
}

export function useReviewSender(sessionId: string, deviceId: string | null, send: Sender | null) {
  const key = useReviewKey(sessionId, deviceId);
  const latest = useRef(send);
  useLayoutEffect(() => { latest.current = send; });
  const enabled = !!send;
  useLayoutEffect(() => {
    if (!enabled) return;
    const current = (): boolean => senders.get(key) === submit && !!latest.current;
    const submit = (text: string) => current() && latest.current
      ? latest.current(text, current) : Promise.resolve(false);
    senders.set(key, submit);
    listeners.forEach(listener => listener());
    return () => {
      if (senders.get(key) !== submit) return;
      senders.delete(key);
      listeners.forEach(listener => listener());
    };
  }, [key, enabled]);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useRegisteredReviewSender(key: string) {
  return useSyncExternalStore(subscribe, () => senders.get(key));
}

interface ReviewReceipt {
  onRemoteAccepted?: () => void;
  onRemoteInputRejected?: () => void;
  onRemoteOptimisticFailure?: () => void;
}

// Device-link enqueue returns optimistically. Only its receipt confirms delivery.
export async function sendReviewMessage(
  remote: boolean,
  dispatch: (receipt: ReviewReceipt) => Promise<boolean | void>,
): Promise<boolean> {
  if (!remote) return (await dispatch({})) === true;
  let settle!: (accepted: boolean) => void;
  const receipt = new Promise<boolean>(resolve => { settle = resolve; });
  const queued = await dispatch({
    onRemoteAccepted: () => settle(true),
    onRemoteInputRejected: () => settle(false),
    onRemoteOptimisticFailure: () => settle(false),
  });
  return queued === true && receipt;
}
