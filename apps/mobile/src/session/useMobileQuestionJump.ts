import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { historyAfter, isHistoryViewUnavailable, type HistoryViewController } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '../device-link/mobileMakerTransport';
import { mobileDebugLog } from '../debug/mobileDebugLog';
import { classifyNavIndexError } from './mobileNavIndex';
import type { MessageReadingPosition } from './messageReadingPosition';
import {
  extendMobileQuestionLocation, locateMobileQuestion, MOBILE_QUESTION_NEWER_AUTO_LIMIT, type MobileQuestionReadingLocation,
} from './mobileQuestionJump';
import type { RemoteMessage } from './types';

export type MobileQuestionJumpOutcome = 'focused' | 'notFound' | 'unavailable' | 'failed' | 'stale';

const noSection = () => null;
const noSubscription = () => () => {};

export function useMobileQuestionReading({
  accountGeneration, deviceId, sessionId, tail, clearedAtMs, sideChatBoundary, remoteHistoryAvailable, routeFocusKey,
}: {
  accountGeneration: number;
  deviceId?: string | null;
  sessionId: string;
  tail: HistoryViewController<RemoteMessage>;
  clearedAtMs: number | null;
  sideChatBoundary?: number;
  remoteHistoryAvailable: boolean;
  routeFocusKey?: string | null;
}) {
  const [readingLocation, setReadingLocation] = useState<MobileQuestionReadingLocation | null>(null);
  const locationRef = useRef<MobileQuestionReadingLocation | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const seq = useRef(0);
  const newer = useRef<{ remaining: number; pending: (() => boolean) | null }>(
    { remaining: MOBILE_QUESTION_NEWER_AUTO_LIMIT, pending: null });
  const allowNewer = useCallback(() => { newer.current.remaining = MOBILE_QUESTION_NEWER_AUTO_LIMIT; }, []);
  const setLocation = useCallback((next: MobileQuestionReadingLocation | null) => {
    if (locationRef.current === next) return;
    locationRef.current?.section.setActive(false);
    locationRef.current = next;
    allowNewer();
    setReadingLocation(next);
  }, [allowNewer]);
  const cancelJump = useCallback(() => { seq.current += 1; }, []);
  const exit = useCallback(() => {
    cancelJump();
    setLocation(null);
  }, [cancelJump, setLocation]);
  const begin = useCallback(() => {
    const requested = ++seq.current;
    return () => requested === seq.current;
  }, []);
  useLayoutEffect(() => {
    setReadingLocation(null);
    return () => {
      cancelJump();
      locationRef.current?.section.setActive(false);
      locationRef.current = null;
    };
  }, [accountGeneration, deviceId, sessionId, clearedAtMs, sideChatBoundary, tail, routeFocusKey, cancelJump]);
  useLayoutEffect(() => {
    let ready = tail.getSnapshot().ready;
    return tail.subscribe(() => {
      const nextReady = tail.getSnapshot().ready;
      const invalidated = ready && !nextReady;
      ready = nextReady;
      if (invalidated) {
        exit();
        setHistoryRevision(value => value + 1);
      }
    });
  }, [exit, tail]);
  const active = readingLocation && readingLocation.tail === tail
    && readingLocation.deviceId === deviceId && readingLocation.sessionId === sessionId ? readingLocation : null;
  const section = active?.section;
  useEffect(() => { section?.setNetworkAvailable(remoteHistoryAvailable); }, [section, remoteHistoryAvailable]);
  const snapshot = useSyncExternalStore(section?.subscribe ?? noSubscription, section?.getSnapshot ?? noSection, noSection);
  const visibleSnapshot = useMemo(() => historyAfter(snapshot, sideChatBoundary), [snapshot, sideChatBoundary]);
  const position = useMemo(() => {
    let value: MessageReadingPosition | undefined;
    return {
      read: () => value,
      write: (next: MessageReadingPosition) => { value = next; },
      isHydrating: () => false,
    };
  }, [section]);
  const loadOlder = useCallback(async ({ onHistoryError, onHistoryUnavailable }: {
    onHistoryError: (error: unknown) => void;
    onHistoryUnavailable: () => Promise<void>;
  }) => {
    if (!section || !visibleSnapshot?.hasMore) return;
    await section.refresh(true);
    if (!section.isActive() || locationRef.current?.section !== section) return;
    const { error, olderError } = section.getSnapshot();
    const failure = error ?? olderError;
    if (isHistoryViewUnavailable(failure)) {
      mobileDebugLog('warn', 'device-link', '[nav-index]', {
        stage: 'reading-older', code: 'NAV_INDEX_HISTORY_UNAVAILABLE',
      });
      onHistoryError(null);
      await onHistoryUnavailable();
      return;
    }
    if (failure) {
      const classified = classifyNavIndexError(failure);
      if (classified.kind !== 'aborted') {
        mobileDebugLog('warn', 'device-link', '[nav-index]', { stage: 'reading-older', code: classified.code });
      }
    }
    onHistoryError(failure ?? null);
  }, [section, visibleSnapshot?.hasMore]);
  const loadNewer = useCallback(async (around: MobileMakerTransport['aroundMessagesByClientId']) => {
    const location = locationRef.current;
    const budget = newer.current;
    if (!location || !remoteHistoryAvailable || budget.pending?.() || budget.remaining <= 0) return;
    budget.remaining -= 1;
    const requested = seq.current;
    const isCurrent = () => seq.current === requested && locationRef.current === location;
    budget.pending = isCurrent;
    let result: Awaited<ReturnType<typeof extendMobileQuestionLocation>> = null;
    try {
      result = await extendMobileQuestionLocation({ location, around, isCurrent });
    } catch (error) {
      const failure = classifyNavIndexError(error);
      if (isCurrent() && failure.kind !== 'aborted') {
        mobileDebugLog('warn', 'device-link', '[nav-index]', { stage: 'reading-newer', code: failure.code });
      }
    } finally {
      if (budget.pending === isCurrent) budget.pending = null;
    }
    if (!isCurrent()) return;
    if (result === 'connected') setLocation(null);
    else if (result === null) budget.remaining = 0;
  }, [remoteHistoryAvailable, setLocation]);
  return {
    active, snapshot: visibleSnapshot, position, begin, cancelJump, exit, setLocation, loadOlder, loadNewer, allowNewer, historyRevision,
  };
}

export function useMobileQuestionJump(input: {
  reading: ReturnType<typeof useMobileQuestionReading>;
  deviceId?: string | null;
  sessionId: string;
  tail: HistoryViewController<RemoteMessage>;
  clearedAtMs: number | null;
  sideChatBoundary?: number;
  around: MobileMakerTransport['aroundMessagesByClientId'];
  isInTimeline: (clientId: string) => boolean;
  captureRawAuthority: () => { isCurrent: () => boolean; merge: (rows: RemoteMessage[]) => void };
  syncHistory: () => Promise<void>;
  onFocus: (clientId: string) => void;
  onNotFound: () => void;
  onError: (error: unknown) => void;
}) {
  const latest = useRef(input);
  useLayoutEffect(() => { latest.current = input; });
  const logged = useRef<string | null>(null);
  return useCallback(async (clientId: string): Promise<MobileQuestionJumpOutcome> => {
    const {
      reading, deviceId, sessionId, tail, clearedAtMs, sideChatBoundary, around,
      isInTimeline, captureRawAuthority, syncHistory, onFocus, onNotFound, onError,
    } = latest.current;
    if (!deviceId) return 'stale';
    const stillSelected = reading.begin();
    if (isInTimeline(clientId)) {
      onFocus(clientId);
      return 'focused';
    }
    const authority = captureRawAuthority();
    const isCurrent = () => stillSelected() && authority.isCurrent();
    const report = (code: string) => {
      const key = JSON.stringify([deviceId, sessionId, code]);
      if (logged.current === key) return;
      logged.current = key;
      mobileDebugLog('warn', 'device-link', '[nav-index]', { stage: 'jump', code });
    };
    try {
      const result = await locateMobileQuestion({
        clientId, deviceId, sessionId, tail, clearedAtMs, sideChatBoundary, around, isCurrent,
        detachedReading: Boolean(reading.active), inCurrentTimeline: false, mergeRaw: authority.merge,
      });
      if (!isCurrent()) {
        if (result?.kind === 'section') result.location.section.setActive(false);
        return 'stale';
      }
      if (!result) {
        report('NAV_INDEX_TARGET_NOT_FOUND');
        onNotFound();
        return 'notFound';
      }
      if (result.kind !== 'current') reading.setLocation(result.kind === 'section' ? result.location : null);
      onFocus(clientId);
      return 'focused';
    } catch (error) {
      if (!isCurrent()) return 'stale';
      if (isHistoryViewUnavailable(error)) {
        report('NAV_INDEX_HISTORY_UNAVAILABLE');
        await syncHistory().catch(() => undefined);
        return 'unavailable';
      }
      const failure = classifyNavIndexError(error);
      if (failure.kind === 'aborted') return 'stale';
      if (failure.code === 'SYNC_NOT_FOUND') {
        report('NAV_INDEX_TARGET_NOT_FOUND');
        onNotFound();
        return 'notFound';
      }
      report(failure.code);
      onError(error);
      return 'failed';
    }
  }, []);
}
