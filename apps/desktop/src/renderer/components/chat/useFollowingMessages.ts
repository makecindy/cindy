import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { historyPrefetchThreshold } from '@cindy/maker-shared/message-window';

import { centeredScrollOffset } from './animateFocusScroll';

export const MAX_JUMP_FOLLOWING_ROUNDS = 8;
const MAX_ALIGN_WINDOW_GROWTHS = 3;
const MAX_ALIGN_WRITES = 4;

export type FollowingMessagesResult = 'extended' | 'connected' | 'stale' | 'failed';

export interface FollowingMessagesRequest {
  isCurrent: () => boolean;
  beforeExit: () => void;
}

export type JumpAlignment =
  | { clientId: string; place: 'top'; offset: number }
  | { clientId: string; place: 'center' };

type PendingAlignment = JumpAlignment & { rounds: number; growths: number; writes: number };

interface Flight {
  section: object;
  generation: number;
  run: Promise<FollowingMessagesResult>;
}

export interface FollowingMessagesOptions {
  section: object | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  renderedItems: readonly unknown[];
  windowCoversEnd: boolean;
  load?: (request: FollowingMessagesRequest) => Promise<FollowingMessagesResult>;
  findTarget: (root: HTMLElement, clientId: string) => HTMLElement | null;
  syncViewport: () => void;
  writeScrollTop: (root: HTMLElement, top: number) => void;
  growWindow: () => void;
  holdWindow: () => void;
  beforeExit: () => void;
}

export function useFollowingMessages(options: FollowingMessagesOptions) {
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });
  const [stopped, setStopped] = useState<{ section: object; reason: 'failed' | 'limit' } | null>(null);
  const [loading, setLoading] = useState(false);
  const stoppedRef = useRef(stopped);
  stoppedRef.current = stopped;
  const alignmentRef = useRef<PendingAlignment | null>(null);
  const generationRef = useRef(0);
  const inFlightRef = useRef<Flight | null>(null);
  const frameRef = useRef(0);
  const stepRef = useRef<() => void>(() => {});

  const schedule = useCallback(() => {
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = 0;
        stepRef.current();
      });
    });
  }, []);

  const stop = useCallback((section: object, reason: 'failed' | 'limit') => {
    stoppedRef.current = { section, reason };
    setStopped(stoppedRef.current);
  }, []);

  const currentFlight = useCallback(() => {
    const flight = inFlightRef.current;
    return flight && flight.section === latest.current.section && flight.generation === generationRef.current
      ? flight : null;
  }, []);

  const loadFollowing = useCallback((): Promise<FollowingMessagesResult> => {
    const pending = currentFlight();
    if (pending) return pending.run;
    const { section, load, holdWindow } = latest.current;
    if (!section || !load) return Promise.resolve('stale');
    const generation = generationRef.current;
    holdWindow();
    setLoading(true);
    const run = load({
      isCurrent: () => generation === generationRef.current,
      beforeExit: () => latest.current.beforeExit(),
    }).catch((): FollowingMessagesResult => 'failed').then((result) => {
      if (inFlightRef.current?.run !== run) return result;
      inFlightRef.current = null;
      setLoading(false);
      if (result === 'failed') stop(section, 'failed');
      else if (result !== 'stale') {
        stoppedRef.current = null;
        setStopped(null);
      }
      return result;
    });
    inFlightRef.current = { section, generation, run };
    return run;
  }, [currentFlight, stop]);

  stepRef.current = () => {
    const alignment = alignmentRef.current;
    const { section, scrollRef, windowCoversEnd, findTarget, syncViewport, growWindow, writeScrollTop } = latest.current;
    const root = scrollRef.current;
    if (!alignment || !root) return;
    const flight = currentFlight();
    if (flight) {
      void flight.run.then(schedule);
      return;
    }
    syncViewport();
    const target = findTarget(root, alignment.clientId);
    if (!target) {
      alignmentRef.current = null;
      return;
    }
    const delta = alignment.place === 'top'
      ? target.getBoundingClientRect().top - root.getBoundingClientRect().top - alignment.offset
      : centeredScrollOffset(root, target);
    const desired = root.scrollTop + delta;
    const max = Math.max(0, root.scrollHeight - root.clientHeight);
    if (desired > max + 1) {
      if (!windowCoversEnd && alignment.growths < MAX_ALIGN_WINDOW_GROWTHS) {
        alignment.growths += 1;
        growWindow();
        schedule();
        return;
      }
      if (section && stoppedRef.current?.section !== section) {
        if (alignment.rounds < MAX_JUMP_FOLLOWING_ROUNDS) {
          alignment.rounds += 1;
          void loadFollowing().then(schedule);
          return;
        }
        stop(section, 'limit');
      }
    }
    const top = Math.max(0, Math.min(desired, max));
    if (Math.abs(top - root.scrollTop) >= 1 && alignment.writes < MAX_ALIGN_WRITES) {
      alignment.writes += 1;
      writeScrollTop(root, top);
      schedule();
      return;
    }
    alignmentRef.current = null;
  };

  useEffect(() => {
    if (alignmentRef.current) schedule();
  }, [options.renderedItems, options.section, schedule]);
  useEffect(() => () => {
    generationRef.current += 1;
    alignmentRef.current = null;
    if (frameRef.current) cancelAnimationFrame(frameRef.current);
    frameRef.current = 0;
  }, []);

  const alignJump = useCallback((alignment: JumpAlignment) => {
    stoppedRef.current = null;
    setStopped(null);
    alignmentRef.current = { ...alignment, rounds: 0, growths: 0, writes: 0 };
    schedule();
  }, [schedule]);
  const cancelAlignment = useCallback(() => {
    alignmentRef.current = null;
  }, []);
  const cancelJump = useCallback(() => {
    alignmentRef.current = null;
    generationRef.current += 1;
  }, []);
  const loadOnScrollDown = useCallback(() => {
    const { section, scrollRef, windowCoversEnd } = latest.current;
    const root = scrollRef.current;
    if (!section || !root || !windowCoversEnd || alignmentRef.current || currentFlight()) return;
    if (stoppedRef.current?.section === section && stoppedRef.current.reason === 'failed') return;
    if (root.scrollHeight - root.scrollTop - root.clientHeight >= historyPrefetchThreshold(root.clientHeight)) return;
    void loadFollowing();
  }, [currentFlight, loadFollowing]);

  return {
    needsManualLoad: Boolean(options.section) && stopped?.section === options.section,
    loading: loading && inFlightRef.current?.section === options.section
      && inFlightRef.current?.generation === generationRef.current,
    loadFollowing,
    loadOnScrollDown,
    alignJump,
    cancelAlignment,
    cancelJump,
  };
}
