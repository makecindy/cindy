import { useCallback, useSyncExternalStore } from 'react';

export const STOP_SETTLE_MS = 5_000;

export interface SessionStopTarget {
  deviceId: string;
  sessionId: string;
}

export type SessionStopPhase = 'requested' | 'delivered';

interface SessionStopRequest {
  target: SessionStopTarget;
  arriving: Set<string>;
  inFlight: number;
  visible: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingStart {
  stopped: boolean;
}

const targetKey = ({ deviceId, sessionId }: SessionStopTarget) => JSON.stringify([deviceId, sessionId]);
const isDelivered = (request: SessionStopRequest) => request.inFlight === 0 && request.arriving.size === 0;

export function createSessionStopRequests() {
  const requests = new Map<string, SessionStopRequest>();
  // Resume and Retry show Stop before the computer answers; a Stop pressed in that window can reach the
  // computer first, so it is sent again once the request is accepted.
  const pendingStarts = new Map<string, Set<PendingStart>>();
  const lastSends = new Map<string, () => Promise<unknown>>();
  const listeners = new Set<() => void>();
  const failureListeners = new Map<string, Set<(error: unknown) => void>>();
  const emit = () => { for (const listener of [...listeners]) listener(); };
  const end = (key: string) => {
    const request = requests.get(key);
    if (!request) return;
    clearTimeout(request.timer);
    requests.delete(key);
    emit();
  };
  const refresh = (key: string, request: SessionStopRequest) => {
    clearTimeout(request.timer);
    request.timer = isDelivered(request)
      ? setTimeout(() => { if (requests.get(key) === request) end(key); }, STOP_SETTLE_MS)
      : undefined;
    emit();
  };
  const hide = (key: string) => {
    const request = requests.get(key);
    if (!request) return;
    if (isDelivered(request)) end(key);
    else if (request.visible) {
      request.visible = false;
      emit();
    }
  };
  const begin = (target: SessionStopTarget, arrivingClientIds: Iterable<string> = []) => {
    const key = targetKey(target);
    const request = requests.get(key)
      ?? { target, arriving: new Set<string>(), inFlight: 0, visible: true };
    for (const clientId of arrivingClientIds) request.arriving.add(clientId);
    for (const start of pendingStarts.get(key) ?? []) start.stopped = true;
    request.visible = true;
    requests.set(key, request);
    refresh(key, request);
    return request;
  };
  const api = {
    begin(target: SessionStopTarget, arrivingClientIds?: Iterable<string>): void {
      begin(target, arrivingClientIds);
    },
    track<T>(target: SessionStopTarget, run: () => Promise<T>): Promise<T> {
      const key = targetKey(target);
      const start: PendingStart = { stopped: false };
      const starts = pendingStarts.get(key) ?? new Set<PendingStart>();
      starts.add(start);
      pendingStarts.set(key, starts);
      return run().then((result) => {
        const send = lastSends.get(key);
        if (start.stopped && send) void api.deliver(target, send);
        return result;
      }).finally(() => {
        starts.delete(start);
        if (starts.size === 0 && pendingStarts.get(key) === starts) pendingStarts.delete(key);
      });
    },
    async deliver(target: SessionStopTarget, send: () => Promise<unknown>): Promise<void> {
      const key = targetKey(target);
      lastSends.set(key, send);
      const request = requests.get(key) ?? begin(target);
      request.inFlight += 1;
      refresh(key, request);
      try {
        await send();
        request.inFlight -= 1;
        if (requests.get(key) === request) refresh(key, request);
      } catch (error) {
        request.inFlight -= 1;
        if (requests.get(key) !== request) return;
        hide(key);
        for (const listener of [...failureListeners.get(key) ?? []]) listener(error);
      }
    },
    arriving: (): Array<{ target: SessionStopTarget; clientIds: string[] }> => [...requests.values()]
      .filter((request) => request.arriving.size > 0)
      .map(({ target, arriving }) => ({ target, clientIds: [...arriving] })),
    isArriving: (target: SessionStopTarget, clientId: string): boolean =>
      requests.get(targetKey(target))?.arriving.has(clientId) === true,
    takeArrival(target: SessionStopTarget, clientId: string): boolean {
      const key = targetKey(target);
      const request = requests.get(key);
      if (!request?.arriving.delete(clientId)) return false;
      refresh(key, request);
      return true;
    },
    forgetArrival(target: SessionStopTarget, clientId: string): void {
      const key = targetKey(target);
      const request = requests.get(key);
      if (!request?.arriving.delete(clientId)) return;
      if (isDelivered(request)) end(key);
    },
    settle(target: SessionStopTarget): void {
      const key = targetKey(target);
      const request = requests.get(key);
      if (request && isDelivered(request)) end(key);
    },
    cancel: (target: SessionStopTarget): void => end(targetKey(target)),
    yieldToNewSend: (target: SessionStopTarget): void => hide(targetKey(target)),
    phase(target: SessionStopTarget): SessionStopPhase | null {
      const request = requests.get(targetKey(target));
      if (!request?.visible) return null;
      return isDelivered(request) ? 'delivered' : 'requested';
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onFailure(target: SessionStopTarget, listener: (error: unknown) => void): () => void {
      const key = targetKey(target);
      const group = failureListeners.get(key) ?? new Set();
      group.add(listener);
      failureListeners.set(key, group);
      return () => {
        group.delete(listener);
        if (group.size === 0 && failureListeners.get(key) === group) failureListeners.delete(key);
      };
    },
    reset(): void {
      for (const request of requests.values()) clearTimeout(request.timer);
      requests.clear();
      pendingStarts.clear();
      lastSends.clear();
      emit();
    },
  };
  return api;
}

export type SessionStopRequests = ReturnType<typeof createSessionStopRequests>;
export const sessionStopRequests = createSessionStopRequests();

export function useSessionStopPhase(deviceId: string, sessionId: string): SessionStopPhase | null {
  const read = useCallback(
    () => sessionStopRequests.phase({ deviceId, sessionId }),
    [deviceId, sessionId],
  );
  return useSyncExternalStore(sessionStopRequests.subscribe, read, read);
}
