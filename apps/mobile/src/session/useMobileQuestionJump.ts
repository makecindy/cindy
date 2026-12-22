import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { historyAfter, isHistoryViewUnavailable, type HistoryViewController } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '../device-link/mobileMakerTransport';
import { mobileDebugLog } from '../debug/mobileDebugLog';
import { classifyNavIndexError } from './mobileNavIndex';
import type { MessageReadingPosition } from './messageReadingPosition';
import { locateMobileQuestion, type MobileQuestionReadingLocation } from './mobileQuestionJump';
import type { RemoteMessage } from './types';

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
  const [cancelRevision, setCancelRevision] = useState(0);
  const seq = useRef(0);
  const setLocation = useCallback((next: MobileQuestionReadingLocation | null) => {
    if (locationRef.current === next) return;
    locationRef.current?.section.setActive(false);
    locationRef.current = next;
    setReadingLocation(next);
  }, []);
  const cancelJump = useCallback(() => {
    seq.current += 1;
    setCancelRevision(value => value + 1);
  }, []);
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
    const { error } = section.getSnapshot();
    if (isHistoryViewUnavailable(error)) {
      mobileDebugLog('warn', 'device-link', '[nav-index]', {
        stage: 'reading-older', code: 'NAV_INDEX_HISTORY_UNAVAILABLE',
      });
      onHistoryError(null);
      await onHistoryUnavailable();
      return;
    }
    if (error) {
      const failure = classifyNavIndexError(error);
      if (failure.kind !== 'aborted') {
        mobileDebugLog('warn', 'device-link', '[nav-index]', { stage: 'reading-older', code: failure.code });
      }
    }
    onHistoryError(error ?? null);
  }, [section, visibleSnapshot?.hasMore]);
  return { active, snapshot: visibleSnapshot, position, begin, exit, setLocation, loadOlder, historyRevision, cancelRevision };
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
  const { deviceId, sessionId } = input;
  const { cancelRevision } = input.reading;
  const [locating, setLocating] = useState(false);
  const pendingJump = useRef<{ live: () => boolean } | null>(null);
  const stopLocating = useCallback(() => {
    if (!pendingJump.current) return;
    pendingJump.current = null;
    setLocating(false);
  }, []);
  useLayoutEffect(() => { stopLocating(); }, [deviceId, sessionId, cancelRevision, stopLocating]);
  const jump = useCallback(async (clientId: string) => {
    const {
      reading, deviceId, sessionId, tail, clearedAtMs, sideChatBoundary, around,
      isInTimeline, captureRawAuthority, syncHistory, onFocus, onNotFound, onError,
    } = latest.current;
    if (!deviceId) return;
    const inTimeline = isInTimeline(clientId);
    if (pendingJump.current?.live() && !inTimeline) return;
    const stillSelected = reading.begin();
    if (inTimeline) {
      stopLocating();
      onFocus(clientId);
      return;
    }
    const authority = captureRawAuthority();
    const isCurrent = () => stillSelected() && authority.isCurrent();
    const report = (code: string) => {
      const key = JSON.stringify([deviceId, sessionId, code]);
      if (logged.current === key) return;
      logged.current = key;
      mobileDebugLog('warn', 'device-link', '[nav-index]', { stage: 'jump', code });
    };
    const pending = { live: isCurrent };
    const settle = () => { if (pendingJump.current === pending) stopLocating(); };
    pendingJump.current = pending;
    setLocating(true);
    try {
      const result = await locateMobileQuestion({
        clientId, deviceId, sessionId, tail, clearedAtMs, sideChatBoundary, around, isCurrent,
        detachedReading: Boolean(reading.active), inCurrentTimeline: false, mergeRaw: authority.merge,
      });
      if (!isCurrent()) {
        if (result?.kind === 'section') result.location.section.setActive(false);
        return;
      }
      if (!result) {
        report('NAV_INDEX_TARGET_NOT_FOUND');
        onNotFound();
        return;
      }
      if (result.kind !== 'current') reading.setLocation(result.kind === 'section' ? result.location : null);
      settle();
      onFocus(clientId);
    } catch (error) {
      if (!isCurrent()) return;
      if (isHistoryViewUnavailable(error)) {
        report('NAV_INDEX_HISTORY_UNAVAILABLE');
        await syncHistory().catch(() => undefined);
        return;
      }
      const failure = classifyNavIndexError(error);
      if (failure.kind === 'aborted') return;
      report(failure.code);
      onError(error);
    } finally {
      settle();
    }
  }, [stopLocating]);
  return useMemo(() => ({ jump, locating }), [jump, locating]);
}
