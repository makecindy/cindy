import { useMinimizedVoiceOverlay, type MinimizedVoiceOverlay } from './useMinimizedVoiceOverlay';
import { useVoiceSendPreview } from './useVoiceSendPreview';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { Keyboard, PanResponder, Platform, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { DL_VOICE_CALL_CHANNEL, isScopedPeer } from '@cindy/device-link';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { playHaptic } from '@/platform/haptics';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { parseRemoteVoiceSettingsResult } from '@/voice-call/mobileVoiceSettingsModel';
import { isMobileRealtimeAudioAvailable } from '@/session/mobileRealtimeAudio';
import {
  resolveHoldToTalkAction,
  type HoldToTalkAction,
  type HoldToTalkExternalActionKind,
  type HoldToTalkNotice,
  type HoldToTalkOverlayAction,
  type HoldToTalkOutcome,
} from './composerHoldToTalk';
import {
  chooseMobileVoiceOverlayAction,
  dismissMobileVoiceOverlay,
  isMobileVoiceOverlayActive,
  moveMobileVoiceOverlayPointer,
  presentMobileVoiceOverlay,
  releaseMobileVoiceOverlayPointer,
  updateMobileVoiceOverlay,
  type MobileVoiceOverlayStrings,
} from './mobileVoiceOverlayStore';
import { composeVoiceOverlayText, type VoiceDraftSnapshot } from './voiceDraftText';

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
  start(
    overlay: HoldToTalkOverlaySink,
    readInteractionSound?: (deviceId: string) => Promise<boolean | undefined>,
  ): Promise<HoldToTalkOutcome | null>;
  finish(kind: HoldToTalkExternalActionKind): Promise<HoldToTalkOutcome>;
  cancel(): void;
}

export interface OpenTapOverlayOptions {
  startsMinimized?: boolean;
}

export interface VoiceKeyboardTrace {
  round: string;
  mark(stage: 'edit' | 'refocusRequested' | 'refocusSkipped'): void;
}

export interface ComposerHoldToTalkOptions {
  enabled: boolean;
  focused?: boolean;
  tapEnabled?: boolean;
  inputFocused?: boolean;
  onAction(action: Exclude<HoldToTalkAction, { type: 'notice' } | { type: 'none' }>, trace?: VoiceKeyboardTrace): void;
  onHoldStart?(input?: { tapMode: boolean }): void;
  onHoldActiveChange?(active: boolean): void;
  onShortPress?(): void;
  hybridDriver?: HoldToTalkHybridDriver | null;
  draftSnapshotRef?: RefObject<VoiceDraftSnapshot | null>;
  accessibilityLabel?: string;
  testID?: string;
}

export interface ComposerHoldToTalk {
  available: boolean;
  tapOverlayAvailable: boolean;
  openTapOverlay(options?: OpenTapOverlayOptions): boolean;
  element: ReactNode;
  pendingSend: string | null;
  finishingEdit: boolean;
  minimized: MinimizedVoiceOverlay | null;
  keepCardOpen: boolean;
  closeCard(): void;
  notice: HoldToTalkNotice | null;
  noticeText: string | null;
  clearNotice(): void;
}

const NOTICE_MS = 5000;
const HOLD_PRESS_DURATION_MS = 300;
const HOLD_ALLOWABLE_MOVEMENT = 24;
const SHORT_PRESS_MAX_MOVEMENT = 16;

let nextOverlaySessionId = 0;

function voiceCallActive(): boolean {
  return mobileVoiceCallStore.isActiveOrVisible();
}

export function useComposerHoldToTalk({
  enabled,
  focused = true,
  tapEnabled = true,
  inputFocused = false,
  onAction,
  onHoldStart,
  onHoldActiveChange,
  onShortPress,
  hybridDriver,
  draftSnapshotRef,
  accessibilityLabel,
  testID,
}: ComposerHoldToTalkOptions): ComposerHoldToTalk {
  const { t, i18n } = useTranslation();
  const { invoke } = useDeviceLinkActions();
  const readInteractionSound = useCallback(async (deviceId: string) => {
    if (isScopedPeer(deviceId)) return undefined;
    const raw = await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'get-settings' }], {
      noResultCache: true,
    });
    return parseRemoteVoiceSettingsResult(raw)?.playInteractionSound;
  }, [invoke]);
  const callActive = useSyncExternalStore(mobileVoiceCallStore.subscribe, voiceCallActive, voiceCallActive);
  const { pendingSend, finishingEdit, capture, release, finishEdit, clear, released } = useVoiceSendPreview();
  const {
    minimized, keepCardOpen, setKeepCardOpen, current: minimizedRef, latest: latestOverlayRef,
    enter: enterMinimized, leave: leaveMinimized, reset: resetMinimized, update: updateMinimized,
  } = useMinimizedVoiceOverlay(focused);
  const closeCard = useCallback(() => setKeepCardOpen(false), [setKeepCardOpen]);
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
  const holdGestureEnabled = enabled && focused && !inputFocused && pendingSend === null;
  const enabledRef = useRef(holdGestureEnabled);
  enabledRef.current = holdGestureEnabled;

  const activeSessionIdRef = useRef<string | null>(null);
  const runSeqRef = useRef(0);
  const finishingSeqRef = useRef(-1);
  const interruptActiveRunRef = useRef<(() => void) | null>(null);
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
    clear();
    const notify = activeHoldNotifyRef.current;
    activeHoldNotifyRef.current = undefined;
    notify?.(false);
  }, [clear]);

  const deliverOutcome = useCallback((outcome: HoldToTalkOutcome) => {
    try {
      const action = resolveHoldToTalkAction(outcome);
      if (action.type === 'notice') showNotice(action.notice);
      else if (action.type !== 'none') onActionRef.current(action);
    } finally {
      endHold();
    }
  }, [endHold, showNotice]);

  const strings = useMemo<MobileVoiceOverlayStrings>(() => ({
    releaseToSend: t('composer.holdToTalk.releaseToSend'),
    releaseToCancel: t('composer.holdToTalk.releaseToCancel'),
    releaseToEdit: t('composer.holdToTalk.releaseToEdit'),
    tapToSend: t('composer.holdToTalk.tapToSend'),
    cancel: t('composer.holdToTalk.cancel'),
    edit: t('composer.holdToTalk.edit'),
    send: t('composer.holdToTalk.send'),
    listening: t('composer.holdToTalk.listening'),
    preparing: t('composer.holdToTalk.preparing'),
    minimize: t('composer.holdToTalk.minimize'),
  }), [t, i18n.language]);
  const stringsRef = useRef(strings);
  stringsRef.current = strings;

  const canUseOverlay = Platform.OS === 'android'
    && Boolean(hybridDriver)
    && !callActive
    && isMobileRealtimeAudioAvailable();

  const beginOverlayRun = useCallback((tapMode: boolean): string | null => {
    const driver = hybridDriverRef.current;
    if (activeSessionIdRef.current || !driver || voiceCallActive() || !isMobileRealtimeAudioAvailable() || isMobileVoiceOverlayActive()) {
      return null;
    }
    resetMinimized();
    const seq = ++runSeqRef.current;
    const startedAtMs = Date.now();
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

    const draftSnapshot = draftSnapshotRef?.current;
    const updateOverlay = (input: Parameters<HoldToTalkOverlaySink['update']>[0]) => {
      updateMobileVoiceOverlay(sessionId, { ...input, ...composeVoiceOverlayText(input, draftSnapshot) });
    };

    const cleanupOverlayRun = () => {
      if (runSeqRef.current === seq) {
        interruptActiveRunRef.current = null;
        runSeqRef.current += 1;
      }
      if (activeSessionIdRef.current === sessionId) {
        activeSessionIdRef.current = null;
      }
      if (activeDriverRef.current === driver) {
        activeDriverRef.current = null;
      }
      dismissMobileVoiceOverlay(sessionId);
      leaveMinimized();
    };

    const handleAction = (kind: HoldToTalkOverlayAction, options?: { preserveWithoutFocus?: boolean }) => {
      if (runSeqRef.current !== seq || finishingSeqRef.current === seq) return;
      if (kind === 'minimize') {
        if (!tapMode || minimizedRef.current) return;
        enterMinimized({
          startedAtMs,
          expand: () => {
            if (runSeqRef.current !== seq || finishingSeqRef.current === seq || !minimizedRef.current) return;
            if (!present()) return;
            leaveMinimized();
            updateOverlay(latestOverlayRef.current);
          },
          stop: () => handleAction('edit', { preserveWithoutFocus: true }),
          interrupt: () => handleAction('interrupted'),
          edit: () => handleAction('edit'),
          cancel: () => handleAction('cancel'),
          send: () => handleAction('send'),
        });
        return;
      }
      finishingSeqRef.current = seq;
      const wasMinimized = minimizedRef.current !== null;
      const actsWithoutSpeech = wasMinimized || Boolean(draftSnapshot?.initialDraft.trim());
      const preserveWithoutFocus = options?.preserveWithoutFocus === true;
      if (kind === 'send') {
        if (!tapMode) playHaptic('selection');
        release();
        dismissMobileVoiceOverlay(sessionId);
        leaveMinimized();
      } else if (kind === 'interrupted') {
        dismissMobileVoiceOverlay(sessionId);
        leaveMinimized();
      } else if (kind === 'edit') finishEdit();
      void driver.finish(kind).then((outcome) => {
        if (runSeqRef.current !== seq) return;
        cleanupOverlayRun();
        const restored = wasMinimized && (kind === 'interrupted' || preserveWithoutFocus);
        if (restored && outcome.kind !== 'failed') {
          setKeepCardOpen(true);
        }
        if (restored && preserveWithoutFocus) {
          if (outcome.kind === 'edit' || outcome.kind === 'send') {
            deliverOutcome({ kind: 'interrupted', text: outcome.text });
            return;
          }
          if (outcome.kind === 'empty') {
            deliverOutcome({ kind: 'cancelled' });
            return;
          }
        }
        if (actsWithoutSpeech && !preserveWithoutFocus && (kind === 'edit' || kind === 'send')
          && (outcome.kind === 'empty' || outcome.kind === 'cancelled')) {
          onActionRef.current({ type: kind, text: '' });
          endHold();
          return;
        }
        deliverOutcome(outcome);
      }, () => {
        if (runSeqRef.current !== seq) return;
        cleanupOverlayRun();
        deliverOutcome({ kind: 'failed', reason: 'recognition' });
      });
    };

    const present = () => presentMobileVoiceOverlay({
      sessionId,
      tapMode,
      minimizeSupported: tapMode,
      strings: stringsRef.current,
      onAction: handleAction,
    });
    const presented = present();
    if (!presented) {
      activeSessionIdRef.current = null;
      if (activeDriverRef.current === driver) {
        activeDriverRef.current = null;
      }
      endHold();
      return null;
    }
    interruptActiveRunRef.current = () => handleAction('interrupted');
    updateOverlay(latestOverlayRef.current);

    const overlaySink: HoldToTalkOverlaySink = {
      update: (input) => {
        if (runSeqRef.current !== seq) return;
        capture(input);
        if (!released.current) {
          if (minimizedRef.current && finishingSeqRef.current === seq) return;
          if (tapMode) updateMinimized(input);
          if (!minimizedRef.current) updateOverlay(input);
        }
      },
      dismiss: () => {
        if (runSeqRef.current !== seq) return;
        cleanupOverlayRun();
      },
    };

    void driver.start(overlaySink, readInteractionSound).then((earlyOutcome) => {
      if (runSeqRef.current !== seq || !earlyOutcome) return;
      cleanupOverlayRun();
      deliverOutcome(earlyOutcome);
    }, () => {
      if (runSeqRef.current !== seq) return;
      cleanupOverlayRun();
      deliverOutcome({ kind: 'failed', reason: 'recognition' });
    });

    return sessionId;
  }, [capture, clearNotice, deliverOutcome, draftSnapshotRef, endHold, enterMinimized, latestOverlayRef, leaveMinimized,
    minimizedRef, readInteractionSound, release, released, resetMinimized, setKeepCardOpen, updateMinimized]);

  const openTapOverlay = useCallback((): boolean => {
    if (!focused || !canUseOverlay || !tapEnabled) return false;
    playHaptic('commit');
    return beginOverlayRun(true) !== null;
  }, [beginOverlayRun, canUseOverlay, focused, tapEnabled]);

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
      }
    },
    onPanResponderTerminate: () => {
      clearHoldTimer();
      if (!holdEngagedRef.current) return;
      holdEngagedRef.current = false;
      const sessionId = activeSessionIdRef.current;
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
    interruptActiveRunRef.current = null;
    const sessionId = activeSessionIdRef.current;
    const activeDriver = activeDriverRef.current;
    activeSessionIdRef.current = null;
    activeDriverRef.current = null;
    if (sessionId || activeDriver) {
      runSeqRef.current += 1;
      activeDriver?.cancel();
      if (sessionId) dismissMobileVoiceOverlay(sessionId);
    }
    resetMinimized();
    endHold();
  }, [clearHoldTimer, endHold, resetMinimized]);

  useEffect(() => {
    if (focused) return;
    clearHoldTimer();
    holdEngagedRef.current = false;
    interruptActiveRunRef.current?.();
  }, [clearHoldTimer, focused]);

  useEffect(() => {
    if (!canUseOverlay || (!tapEnabled && minimizedRef.current)) {
      cancelActiveRun();
    }
  }, [canUseOverlay, cancelActiveRun, minimizedRef, tapEnabled]);

  useEffect(() => cancelActiveRun, [cancelActiveRun]);

  const element = canUseOverlay && holdGestureEnabled ? (
    <View
      {...panResponder.panHandlers}
      collapsable={false}
      {...(accessibilityLabel ? {
        accessible: true,
        accessibilityRole: 'button' as const,
        accessibilityLabel,
        accessibilityActions: [{ name: 'activate' }],
        onAccessibilityAction: () => onShortPressRef.current?.(),
      } : undefined)}
      style={StyleSheet.absoluteFill}
      testID={testID}
    />
  ) : null;

  return {
    available: canUseOverlay,
    tapOverlayAvailable: canUseOverlay && tapEnabled,
    openTapOverlay,
    element,
    pendingSend,
    finishingEdit,
    minimized,
    keepCardOpen,
    closeCard,
    notice,
    noticeText: notice
      ? (notice === 'rateLimited' ? t('composer.voice.rateLimited') : t(`composer.holdToTalk.notice.${notice}`))
      : null,
    clearNotice,
  };
}
