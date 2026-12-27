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
let listBeside = false;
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
  held = false;
  faded = false;
  readonly fromBeside = listBeside;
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
    this.held = listBeside;
    if (!this.held) clearTimeout(this.timer);
    setTimeout(() => {
      this.faded = true;
      if (current === this) publish(this.held ? this : null);
    }, motionDuration.exit);
    publish(this);
  }

  cancel() {
    if (!this.live && !this.held) return;
    this.live = this.held = false;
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

export function usePendingOpenArrival(params: object, focused: boolean, beside = false) {
  const page = JSON.stringify(Object.fromEntries(['sessionId', 'groupId', 'actorId', 'resourceId', 'botId', 'deviceId'].map(key => {
    const value = (params as Record<string, unknown>)[key];
    return [key, Array.isArray(value) ? value[0] : value];
  })));
  const opened = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!focused) return;
    return () => {
      opened.current = undefined;
      cancelWaitingOpen();
    };
  }, [focused]);
  useLayoutEffect(() => {
    if (!focused) return;
    listBeside = beside;
    if (!beside && current?.held) current.cancel();
  }, [beside, focused, page]);
  useLayoutEffect(() => {
    if (!focused) return;
    const mine: Record<string, string> = shownPage = JSON.parse(page);
    const previous = opened.current;
    opened.current = mine.sessionId ?? mine.groupId ?? mine.actorId ?? mine.resourceId;
    if (opened.current !== previous || current && isShown(current.target)) current?.arrive();
    return () => {
      if (shownPage !== mine) return;
      shownPage = null;
      listBeside = false;
      if (current?.held) current.cancel();
    };
  }, [focused, page]);
}

export function usePendingOpenPhase(target: PendingOpenTarget, becomesCurrent = false): PendingOpenPhase {
  const read = useCallback((): PendingOpenPhase => {
    if (!current || !sameTarget(current.target, target)) return 'off';
    if (current.live || becomesCurrent && current.held && shownPage?.sessionId === target.id) return 'lit';
    return current.faded ? 'off' : 'leaving';
  }, [becomesCurrent, target.deviceId, target.id, target.kind]);
  return useSyncExternalStore(subscribe, read, read);
}

export function useShownSelection(selected: boolean | undefined, target: PendingOpenTarget, alwaysYields = true, members?: readonly string[]): boolean | undefined {
  const opensHere = (open: RowOpen) => sameTarget(open.target, target) || !alwaysYields && !!members?.includes(open.target.id);
  const read = () => selected && (!current || opensHere(current) || !alwaysYields && !current.fromBeside
    || current.held && shownPage?.sessionId === target.id);
  const shown = useSyncExternalStore(subscribe, read, read);
  useLayoutEffect(() => { if (shown && current?.held && opensHere(current)) current.cancel(); }, [shown]);
  return shown;
}
