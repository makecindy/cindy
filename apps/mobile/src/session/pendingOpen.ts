import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { motionDuration } from '@/theme/tokens';

export const PENDING_OPEN_FALLBACK_MS = 2000;

export interface PendingOpenTarget {
  kind: 'task' | 'companion' | 'group';
  id: string;
  deviceId?: string | null;
}

export type PendingOpenPhase = 'off' | 'lit' | 'leaving';

let current: RowOpen | null = null;
let shownPage: Record<string, string> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(next: RowOpen | null) {
  current = next;
  for (const listener of [...listeners]) listener();
}

function sameTarget(left: PendingOpenTarget, right: PendingOpenTarget) {
  return left.kind === right.kind && left.id === right.id
    && (!left.deviceId || !right.deviceId || left.deviceId === right.deviceId);
}

function isShown({ kind, id, deviceId }: PendingOpenTarget) {
  if (!shownPage || deviceId && shownPage.deviceId !== deviceId) return false;
  if (kind === 'task') return shownPage.sessionId === id;
  return kind === 'group' ? shownPage.groupId === id : shownPage.resourceId === id || shownPage.botId === id;
}

export class RowOpen {
  live = true;
  sent = false;
  private released = false;
  private navigate?: () => boolean | void;
  private timer = setTimeout(() => this.cancel(), PENDING_OPEN_FALLBACK_MS);

  constructor(readonly target: PendingOpenTarget) {
    const release = () => {
      if (this.released) return;
      this.released = true;
      this.send();
    };
    globalThis.requestIdleCallback?.(release);
    requestAnimationFrame(release);
  }

  go(navigate: () => boolean | void) {
    this.navigate = navigate;
    if (this.released) this.send();
  }

  arrive() {
    if (!this.live || !this.sent) return;
    this.live = false;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (current === this) publish(null); }, motionDuration.exit);
    publish(this);
  }

  cancel() {
    if (!this.live) return;
    this.live = false;
    clearTimeout(this.timer);
    if (current === this) publish(null);
  }

  private send() {
    if (!this.live || !this.navigate) return;
    this.sent = true;
    try { if (this.navigate() === false) this.cancel(); } catch (error) { this.cancel(); throw error; }
    if (isShown(this.target)) this.arrive();
  }
}

export function beginPendingOpen(target: PendingOpenTarget): RowOpen | null {
  if (current?.live && (current.sent || sameTarget(current.target, target))) return null;
  const previous = current;
  const request = new RowOpen(target);
  publish(request);
  previous?.cancel();
  return request;
}

export function usePendingOpen() {
  const mine = useRef<RowOpen | null>(null);
  useEffect(() => () => { if (!mine.current?.sent) mine.current?.cancel(); }, []);
  return useCallback((target: PendingOpenTarget) => {
    const request = beginPendingOpen(target);
    if (request) mine.current = request;
    return request;
  }, []);
}

export function cancelWaitingOpen() {
  if (!current?.sent) current?.cancel();
}

subscribeMobileAuthOwner(() => current?.cancel());

export function usePendingOpenArrival(params: object, focused: boolean) {
  const page = JSON.stringify(Object.fromEntries(['sessionId', 'groupId', 'actorId', 'resourceId', 'botId', 'deviceId'].map(key => {
    const value = (params as Record<string, unknown>)[key];
    return [key, Array.isArray(value) ? value[0] : value];
  })));
  useLayoutEffect(() => {
    if (!focused) return;
    const mine = shownPage = JSON.parse(page);
    current?.arrive();
    return () => { if (shownPage === mine) shownPage = null; };
  }, [focused, page]);
}

export function usePendingOpenPhase(target: PendingOpenTarget): PendingOpenPhase {
  const read = useCallback((): PendingOpenPhase => {
    if (!current || !sameTarget(current.target, target)) return 'off';
    return current.live ? 'lit' : 'leaving';
  }, [target.deviceId, target.id, target.kind]);
  return useSyncExternalStore(subscribe, read, read);
}

export function useShownSelection(selected: boolean | undefined, target: PendingOpenTarget): boolean | undefined {
  const read = () => selected && (!current || sameTarget(current.target, target));
  return useSyncExternalStore(subscribe, read, read);
}
