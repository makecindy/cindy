import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Keyboard, PanResponder, Platform, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { playHaptic } from '@/platform/haptics';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { isMobileRealtimeAudioAvailable } from '@/session/mobileRealtimeAudio';
import {
  resolveHoldToTalkAction,
  type HoldToTalkAction,
  type HoldToTalkExternalActionKind,
  type HoldToTalkNotice,
  type HoldToTalkOutcome,
} from './composerHoldToTalk';
import {
  chooseMobileVoiceOverlayAction,
  dismissMobileVoiceOverlay,
  hasPendingMobileVoiceOverlayResizeRelease,
  isMobileVoiceOverlayActive,
  moveMobileVoiceOverlayPointer,
  presentMobileVoiceOverlay,
  releaseMobileVoiceOverlayPointer,
  updateMobileVoiceOverlay,
  type MobileVoiceOverlayStrings,
} from './mobileVoiceOverlayStore';

export interface HoldToTalkOverlaySink {
  update(input: {
    settled: string;
    pending: string;
    level: number;
    phase: 'preparing' | 'listening' | 'finishing';
  }): void;
  dismiss(): void;
}

export interface HoldToTalkHybridDriver {
  limitSeconds?: number;
  start(overlay: HoldToTalkOverlaySink): Promise<HoldToTalkOutcome | null>;
  pauseForLimit?(): Promise<void>;
  finish(kind: HoldToTalkExternalActionKind): Promise<HoldToTalkOutcome>;
  cancel(): void;
}

export interface ComposerHoldToTalkOptions {
  enabled: boolean;
  tapEnabled?: boolean;
  inputFocused?: boolean;
  onAction(action: Exclude<HoldToTalkAction, { type: 'notice' } | { type: 'none' }>): void;
  onHoldStart?(input?: { tapMode: boolean }): void;
  onHoldActiveChange?(active: boolean): void;
  onShortPress?(): void;
  hybridDriver?: HoldToTalkHybridDriver | null;
  testID?: string;
}

export interface ComposerHoldToTalk {
  available: boolean;
  tapOverlayAvailable: boolean;
  openTapOverlay(): boolean;
  element: ReactNode;
  notice: HoldToTalkNotice | null;
  noticeText: string | null;
  clearNotice(): void;
}

const NOTICE_MS = 5000;
const HYBRID_HOLD_LIMIT_SECONDS = 180;
const HOLD_PRESS_DURATION_MS = 300;
const HOLD_ALLOWABLE_MOVEMENT = 24;
const SHORT_PRESS_MAX_MOVEMENT = 16;

let nextOverlaySessionId = 0;

function voiceCallActive(): boolean {
  return mobileVoiceCallStore.isActiveOrVisible();
}

export function useComposerHoldToTalk({
  enabled,
  tapEnabled = true,
  inputFocused = false,
  onAction,
  onHoldStart,
  onHoldActiveChange,
  onShortPress,
  hybridDriver,
  testID,
}: ComposerHoldToTalkOptions): ComposerHoldToTalk {
  const { t, i18n } = useTranslation();
  const callActive = useSyncExternalStore(mobileVoiceCallStore.subscribe, voiceCallActive, voiceCallActive);
  const [notice, setNotice] = useState<HoldToTalkNotice | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const onHoldStartRef = useRef(onHoldStart);
  onHoldStartRef.current = onHoldStart;
  const onHoldActiveChangeRef = useRef(onHoldActiveChange);
  onHoldActiveChangeRef.current = onHoldActiveChange;
  const onShortPressRef = useRef(onShortPress);
  onShortPressRef.current = onShortPress;
  const hybridDriverRef = useRef(hybridDriver);
  hybridDriverRef.current = hybridDriver;
  const activeDriverRef = useRef<HoldToTalkHybridDriver | null>(null);
  const holdGestureEnabled = enabled && !inputFocused;
  const enabledRef = useRef(holdGestureEnabled);
  enabledRef.current = holdGestureEnabled;
  const composerOutcomeAllowedRef = useRef(enabled || tapEnabled);
  composerOutcomeAllowedRef.current = enabled || tapEnabled;

  const activeSessionIdRef = useRef<string | null>(null);
  const runSeqRef = useRef(0);
  const activeHoldNotifyRef = useRef<ComposerHoldToTalkOptions['onHoldActiveChange']>(undefined);

  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdEngagedRef = useRef(false);
  const holdOriginRef = useRef({ x: 0, y: 0 });
  const holdMovedTooFarRef = useRef(false);

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const clearNotice = useCallback(() => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = null;
    setNotice(null);
  }, []);

  const showNotice = useCallback((next: HoldToTalkNotice) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice(next);
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, NOTICE_MS);
  }, []);

  const endHold = useCallback(() => {
    const notify = activeHoldNotifyRef.current;
    activeHoldNotifyRef.current = undefined;
    notify?.(false);
  }, []);

  const deliverOutcome = useCallback((outcome: HoldToTalkOutcome) => {
    try {
      const action = resolveHoldToTalkAction(outcome);
      if (action.type === 'notice') showNotice(action.notice);
      else if (action.type !== 'none' && composerOutcomeAllowedRef.current) onActionRef.current(action);
    } finally {
      endHold();
    }
  }, [endHold, showNotice]);

  const strings = useMemo<MobileVoiceOverlayStrings>(() => ({
    releaseToSend: t('composer.holdToTalk.releaseToSend'),
    releaseToCancel: t('composer.holdToTalk.releaseToCancel'),
    releaseToEdit: t('composer.holdToTalk.releaseToEdit'),
    secondsLeft: t('composer.holdToTalk.secondsLeft', { seconds: '{count}' }),
    tapToSend: t('composer.holdToTalk.tapToSend'),
    tapLimitReached: t('composer.holdToTalk.tapLimitReached', { seconds: '{count}' }),
    cancel: t('composer.holdToTalk.cancel'),
    edit: t('composer.holdToTalk.edit'),
    send: t('composer.holdToTalk.send'),
    listening: t('composer.holdToTalk.listening'),
    preparing: t('composer.holdToTalk.preparing'),
  }), [t, i18n.language]);
  const stringsRef = useRef(strings);
  stringsRef.current = strings;

  const canUseOverlay = Platform.OS === 'android'
    && Boolean(hybridDriver)
    && !callActive
    && isMobileRealtimeAudioAvailable();

  const beginOverlayRun = useCallback((tapMode: boolean): string | null => {
    const driver = hybridDriverRef.current;
    if (!driver || voiceCallActive() || !isMobileRealtimeAudioAvailable() || isMobileVoiceOverlayActive()) {
      return null;
    }
    const seq = ++runSeqRef.current;
    const sessionId = `rn-voice-overlay-${++nextOverlaySessionId}`;
    activeSessionIdRef.current = sessionId;
    const previousDriver = activeDriverRef.current;
    if (previousDriver && previousDriver !== driver) {
      previousDriver.cancel();
    }
    activeDriverRef.current = driver;
    activeHoldNotifyRef.current = onHoldActiveChangeRef.current;
    onHoldActiveChangeRef.current?.(true);
    clearNotice();
    Keyboard.dismiss();
    onHoldStartRef.current?.({ tapMode });

    const cleanupOverlayRun = () => {
      if (runSeqRef.current === seq) {
        runSeqRef.current += 1;
      }
      if (activeSessionIdRef.current === sessionId) {
        activeSessionIdRef.current = null;
      }
      if (activeDriverRef.current === driver) {
        activeDriverRef.current = null;
      }
      dismissMobileVoiceOverlay(sessionId);
    };

    const presented = presentMobileVoiceOverlay({
      sessionId,
      tapMode,
      limitSeconds: driver.limitSeconds ?? HYBRID_HOLD_LIMIT_SECONDS,
      strings: stringsRef.current,
      onAction: (kind) => {
        if (runSeqRef.current !== seq) return;
        if (kind === 'limitReached') {
          void driver.pauseForLimit?.().catch(() => undefined);
          return;
        }
        void driver.finish(kind).then((outcome) => {
          if (runSeqRef.current !== seq) return;
          cleanupOverlayRun();
          deliverOutcome(outcome);
        }, () => {
          if (runSeqRef.current !== seq) return;
          cleanupOverlayRun();
          deliverOutcome({ kind: 'failed', reason: 'recognition' });
        });
      },
    });
    if (!presented) {
      activeSessionIdRef.current = null;
      if (activeDriverRef.current === driver) {
        activeDriverRef.current = null;
      }
      endHold();
      return null;
    }

    const overlaySink: HoldToTalkOverlaySink = {
      update: (input) => {
        if (runSeqRef.current !== seq) return;
        updateMobileVoiceOverlay(sessionId, input);
      },
      dismiss: () => {
        if (runSeqRef.current !== seq) return;
        cleanupOverlayRun();
      },
    };

    void driver.start(overlaySink).then((earlyOutcome) => {
      if (runSeqRef.current !== seq || !earlyOutcome) return;
      cleanupOverlayRun();
      deliverOutcome(earlyOutcome);
    }, () => {
      if (runSeqRef.current !== seq) return;
      cleanupOverlayRun();
      deliverOutcome({ kind: 'failed', reason: 'recognition' });
    });

    return sessionId;
  }, [clearNotice, deliverOutcome, endHold]);

  const openTapOverlay = useCallback((): boolean => {
    if (!canUseOverlay || !tapEnabled) return false;
    playHaptic('commit');
    return beginOverlayRun(true) !== null;
  }, [beginOverlayRun, canUseOverlay, tapEnabled]);

  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => enabledRef.current && !voiceCallActive() && !isMobileVoiceOverlayActive(),
    onMoveShouldSetPanResponder: () => holdEngagedRef.current,
    onPanResponderTerminationRequest: () => !holdEngagedRef.current,
    onPanResponderGrant: (event) => {
      clearHoldTimer();
      holdEngagedRef.current = false;
      holdMovedTooFarRef.current = false;
      const { pageX, pageY } = event.nativeEvent;
      holdOriginRef.current = { x: pageX, y: pageY };
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null;
        if (!enabledRef.current || holdMovedTooFarRef.current) return;
        playHaptic('commit');
        const sessionId = beginOverlayRun(false);
        holdEngagedRef.current = sessionId !== null;
      }, HOLD_PRESS_DURATION_MS);
    },
    onPanResponderMove: (event) => {
      const { pageX, pageY } = event.nativeEvent;
      if (!holdEngagedRef.current) {
        const distance = Math.hypot(pageX - holdOriginRef.current.x, pageY - holdOriginRef.current.y);
        if (distance > HOLD_ALLOWABLE_MOVEMENT) {
          holdMovedTooFarRef.current = true;
          clearHoldTimer();
        }
        return;
      }
      const sessionId = activeSessionIdRef.current;
      if (sessionId && moveMobileVoiceOverlayPointer(sessionId, pageX, pageY)) {
        playHaptic('selection');
      }
    },
    onPanResponderRelease: (event) => {
      clearHoldTimer();
      const { pageX, pageY } = event.nativeEvent;
      if (!holdEngagedRef.current) {
        const distance = Math.hypot(pageX - holdOriginRef.current.x, pageY - holdOriginRef.current.y);
        if (!holdMovedTooFarRef.current && distance <= SHORT_PRESS_MAX_MOVEMENT) {
          onShortPressRef.current?.();
        }
        return;
      }
      holdEngagedRef.current = false;
      const sessionId = activeSessionIdRef.current;
      if (sessionId) {
        releaseMobileVoiceOverlayPointer(sessionId, { x: pageX, y: pageY });
        if (!composerOutcomeAllowedRef.current && hasPendingMobileVoiceOverlayResizeRelease(sessionId)) {
          chooseMobileVoiceOverlayAction(sessionId, 'cancel');
        }
      }
    },
    onPanResponderTerminate: () => {
      clearHoldTimer();
      const sessionId = activeSessionIdRef.current;
      if (!holdEngagedRef.current && !(sessionId && hasPendingMobileVoiceOverlayResizeRelease(sessionId))) return;
      holdEngagedRef.current = false;
      if (sessionId) {
        chooseMobileVoiceOverlayAction(sessionId, 'interrupted');
      }
    },
  }), [beginOverlayRun, clearHoldTimer]);

  useEffect(() => () => {
    clearHoldTimer();
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
  }, [clearHoldTimer]);

  const cancelActiveRun = useCallback(() => {
    clearHoldTimer();
    holdEngagedRef.current = false;
    const sessionId = activeSessionIdRef.current;
    const activeDriver = activeDriverRef.current;
    activeSessionIdRef.current = null;
    activeDriverRef.current = null;
    if (sessionId || activeDriver) {
      runSeqRef.current += 1;
      activeDriver?.cancel();
      if (sessionId) dismissMobileVoiceOverlay(sessionId);
    }
    endHold();
  }, [clearHoldTimer, endHold]);

  useEffect(() => {
    const sessionId = activeSessionIdRef.current;
    if (!canUseOverlay || (!enabled && !tapEnabled && sessionId && hasPendingMobileVoiceOverlayResizeRelease(sessionId))) {
      cancelActiveRun();
    }
  }, [canUseOverlay, enabled, tapEnabled, cancelActiveRun]);

  useEffect(() => cancelActiveRun, [cancelActiveRun]);

  const element = canUseOverlay && holdGestureEnabled ? (
    <View
      {...panResponder.panHandlers}
      collapsable={false}
      style={StyleSheet.absoluteFill}
      testID={testID}
    />
  ) : null;

  return {
    available: canUseOverlay,
    tapOverlayAvailable: canUseOverlay && tapEnabled,
    openTapOverlay,
    element,
    notice,
    noticeText: notice
      ? (notice === 'rateLimited' ? t('composer.voice.rateLimited') : t(`composer.holdToTalk.notice.${notice}`))
      : null,
    clearNotice,
  };
}
