import { useMinimizedVoiceOverlay } from './useMinimizedVoiceOverlay';
import { useVoiceSendPreview } from './useVoiceSendPreview';
import { requireNativeView, requireOptionalNativeModule } from 'expo';
import type { EventSubscription } from 'expo-modules-core';
import { getLocales } from 'expo-localization';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Keyboard, processColor, StyleSheet, type ViewProps } from 'react-native';
import { useTranslation } from 'react-i18next';
import { playHaptic } from '@/platform/haptics';
import { useTheme } from '@/theme';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { DL_VOICE_CALL_CHANNEL, isScopedPeer } from '@cindy/device-link';
import { parseRemoteVoiceSettingsResult } from '@/voice-call/mobileVoiceSettingsModel';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { isMobileRealtimeAudioAvailable } from '@/session/mobileRealtimeAudio';
import {
  parseHoldToTalkExternalAction,
  parseHoldToTalkOutcome,
  resolveHoldToTalkAction,
  type HoldToTalkNotice,
  type HoldToTalkExternalActionKind,
  type HoldToTalkOverlayAction,
  type HoldToTalkOutcome,
} from './composerHoldToTalk';
import {
  hydrateMobileSpokenLocale,
  resolveMobileOnDeviceSpeechLocale,
  subscribeMobileSpokenLocale,
} from './mobileSpokenLocaleStore';
import {
  dismissMobileVoiceOverlay,
  isMobileVoiceOverlayActive,
  presentMobileVoiceOverlay,
  updateMobileVoiceOverlay,
} from './mobileVoiceOverlayStore';
import { diagnosticHoldId, diagnosticHoldTouch } from '@/debug/holdToTalkDiagnostics';
import { logMobileVoice } from './mobileVoiceDiagnostics';
import { composeVoiceOverlayText } from './voiceDraftText';
import type {
  ComposerHoldToTalk,
  ComposerHoldToTalkOptions,
  HoldToTalkHybridDriver,
  HoldToTalkOverlaySink,
  OpenTapOverlayOptions,
} from './useComposerHoldToTalk';

type NativeEvent<T> = { nativeEvent: T };

type NativeOverlayActionEvent = {
  sessionId?: string;
  kind?: string;
};

type NativeProps = ViewProps & {
  enabled: boolean;
  externalEngine?: boolean;
  limitSeconds?: number;
  locale: string;
  strings: Record<string, string>;
  palette: Record<string, number | boolean>;
  onHoldStart(event: NativeEvent<Record<string, unknown>>): void;
  onOutcome(event: NativeEvent<unknown>): void;
  onExternalAction?(event: NativeEvent<NativeOverlayActionEvent>): void;
};

type NativeHoldToTalkBridge = {
  voiceKeyboardTrace?: boolean;
  markVoiceKeyboard?(round: string, stage: string): void;
  supported?: boolean;
  externalOverlaySupported?: boolean;
  tapOverlaySupported?: boolean;
  tapOverlayMinimizeSupported?: boolean;
  availability(locale: string): Promise<string>;
  presentExternalTapOverlay?(
    sessionId: string,
    limitSeconds: number,
    strings: Record<string, string>,
    palette: Record<string, number | boolean>,
    elapsedSeconds?: number,
  ): Promise<boolean>;
  updateExternalOverlay?(settled: string, pending: string, level: number, phase: string, sessionId?: string): void;
  dismissExternalOverlay?(sessionId?: string): void;
  addListener?(
    eventName: 'onOverlayAction',
    listener: (event: NativeOverlayActionEvent) => void,
  ): EventSubscription;
};

const NOTICE_MS = 5000;
const UNLIMITED_NATIVE_OVERLAY_SECONDS = 10 * 365 * 24 * 60 * 60;

let nextTapOverlaySessionId = 0;

const nativeModule = requireOptionalNativeModule<NativeHoldToTalkBridge>('CindyHoldToTalk');
const externalOverlayCapable = Boolean(
  nativeModule
  && nativeModule.externalOverlaySupported === true
  && typeof nativeModule.updateExternalOverlay === 'function'
  && typeof nativeModule.dismissExternalOverlay === 'function',
);
const nativeTapOverlayCapable = Boolean(
  externalOverlayCapable
  && nativeModule?.tapOverlaySupported === true
  && typeof nativeModule.presentExternalTapOverlay === 'function'
  && typeof nativeModule.addListener === 'function',
);
const tapMinimizeCapable = nativeModule?.tapOverlayMinimizeSupported === true;
const NativeTarget = (nativeModule?.supported === true || externalOverlayCapable)
  ? requireNativeView<NativeProps>('CindyHoldToTalk')
  : null;
const availabilityRequests = new Map<string, Promise<boolean>>();
const availabilityResults = new Map<string, boolean>();

function requestAvailability(locale: string): Promise<boolean> {
  const cached = availabilityRequests.get(locale);
  if (cached) return cached;
  const request = (nativeModule?.availability(locale) ?? Promise.resolve('unsupported'))
    .then((value) => value !== 'unsupported')
    .catch(() => false)
    .then((available) => {
      availabilityResults.set(locale, available);
      return available;
    });
  availabilityRequests.set(locale, request);
  return request;
}

function rememberUnsupported(locale: string): void {
  availabilityResults.set(locale, false);
  availabilityRequests.set(locale, Promise.resolve(false));
}

function voiceCallActive(): boolean {
  return mobileVoiceCallStore.isActiveOrVisible();
}

function elapsedSince(startedAt: number): number | undefined {
  return startedAt > 0 ? Date.now() - startedAt : undefined;
}

function HoldToTalkTargetPresence({ onDetach }: { onDetach(): void }) {
  useLayoutEffect(() => onDetach, [onDetach]);
  return null;
}

function colorValue(value: string): number | null {
  const processed = processColor(value);
  return typeof processed === 'number' ? processed : null;
}

export function useComposerHoldToTalk({
  enabled,
  focused = true,
  tapEnabled = true,
  inputFocused = false,
  onAction,
  onHoldStart,
  onHoldActiveChange,
  hybridDriver,
  draftSnapshotRef,
  testID,
}: ComposerHoldToTalkOptions): ComposerHoldToTalk {
  const { t, i18n } = useTranslation();
  const { colors, mode } = useTheme();
  const { invoke } = useDeviceLinkActions();
  const readInteractionSound = useCallback(async (deviceId: string) => {
    if (isScopedPeer(deviceId)) return undefined;
    const raw = await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'get-settings' }], {
      noResultCache: true,
    });
    return parseRemoteVoiceSettingsResult(raw)?.playInteractionSound;
  }, [invoke]);
  const [spokenLocaleVersion, setSpokenLocaleVersion] = useState(0);
  useEffect(() => {
    void hydrateMobileSpokenLocale();
    return subscribeMobileSpokenLocale(() => {
      setSpokenLocaleVersion((value) => value + 1);
    });
  }, []);
  const useExternalHybrid = Boolean(hybridDriver && externalOverlayCapable);
  const locale = useMemo(
    () => resolveMobileOnDeviceSpeechLocale({
      appLanguage: i18n.language,
      deviceLanguageTag: getLocales()[0]?.languageTag,
    }),
    [i18n.language, spokenLocaleVersion],
  );
  const [available, setAvailable] = useState(
    () => NativeTarget != null && (useExternalHybrid || availabilityResults.get(locale) === true),
  );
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
  const hybridDriverRef = useRef(hybridDriver);
  hybridDriverRef.current = hybridDriver;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const activeDriverRef = useRef<HoldToTalkHybridDriver | null>(null);
  const activeRunKindRef = useRef<'hold' | 'nativeTap' | 'fallbackTap' | null>(null);
  const activeNativeSessionIdRef = useRef<string | undefined>(undefined);
  const holdOverlayDismissedRef = useRef(false);
  const pendingInlineDismiss = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const round = pendingInlineDismiss.current;
    if (round && !minimized) {
      pendingInlineDismiss.current = undefined;
      nativeModule?.markVoiceKeyboard?.(round, 'inlineDismissCommit');
    }
  }, [minimized]);
  const externalRunSeqRef = useRef(0);
  const finishingSeqRef = useRef(-1);
  const interruptActiveRunRef = useRef<(() => void) | null>(null);
  const activeTapSubscriptionRef = useRef<EventSubscription | null>(null);
  const activeFallbackOverlayIdRef = useRef<string | null>(null);
  const runStartedAtRef = useRef(0);
  const holdIdRef = useRef<string | undefined>(undefined);
  const runTargetDetachedRef = useRef(false);

  useEffect(() => {
    if (!NativeTarget) return undefined;
    if (useExternalHybrid) {
      setAvailable(true);
      return undefined;
    }
    let live = true;
    void requestAvailability(locale).then((value) => {
      if (live) setAvailable(value);
    });
    return () => { live = false; };
  }, [locale, useExternalHybrid]);

  useEffect(() => () => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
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

  const strings = useMemo(() => ({
    releaseToSend: t('composer.holdToTalk.releaseToSend'),
    releaseToCancel: t('composer.holdToTalk.releaseToCancel'),
    releaseToEdit: t('composer.holdToTalk.releaseToEdit'),
    tapToSend: t('composer.holdToTalk.tapToSend'),
    cancel: t('composer.holdToTalk.cancel'),
    edit: t('composer.holdToTalk.edit'),
    send: t('composer.holdToTalk.send'),
    listening: t('composer.holdToTalk.listening'),
    preparing: t('composer.holdToTalk.preparing'),
    ...(tapMinimizeCapable ? { minimize: t('composer.holdToTalk.minimize') } : {}),
    accessibilityAction: t('composer.holdToTalk.accessibilityAction'),
  }), [t, i18n.language]);
  const stringsRef = useRef(strings);
  stringsRef.current = strings;

  const palette = useMemo(() => {
    const entries: Array<[string, string]> = [
      ['background', colors.surface],
      ['raised', colors.surfaceElevated],
      ['text', colors.textPrimary],
      ['secondary', colors.textSecondary],
      ['tertiary', colors.textTertiary],
      ['border', colors.border],
      ['accent', colors.cta],
      ['onAccent', colors.ctaText],
    ];
    const result: Record<string, number | boolean> = { dark: mode === 'dark' };
    for (const [key, value] of entries) {
      const color = colorValue(value);
      if (color != null) result[key] = color;
    }
    return result;
  }, [colors, mode]);
  const paletteRef = useRef(palette);
  paletteRef.current = palette;

  const activeHold = useRef<ComposerHoldToTalkOptions['onHoldActiveChange']>(undefined);
  const endHold = useCallback(() => {
    clear();
    holdIdRef.current = undefined;
    const notify = activeHold.current;
    activeHold.current = undefined;
    notify?.(false);
  }, [clear]);

  const clearTapOverlaySubscription = useCallback(() => {
    activeTapSubscriptionRef.current?.remove();
    activeTapSubscriptionRef.current = null;
  }, []);

  const deliverOutcome = useCallback((outcome: HoldToTalkOutcome, round?: string) => {
    logMobileVoice(outcome.kind === 'failed' ? 'warn' : 'info', 'hold-to-talk outcome', {
      kind: outcome.kind,
      reason: outcome.kind === 'failed' ? outcome.reason : undefined,
      hasText: 'text' in outcome ? outcome.text.trim().length > 0 : undefined,
      holdId: holdIdRef.current,
      elapsedMs: elapsedSince(runStartedAtRef.current),
    });
    try {
      if (outcome.kind === 'failed' && outcome.reason === 'unsupported' && !useExternalHybrid) {
        rememberUnsupported(locale);
        setAvailable(false);
      }
      const action = resolveHoldToTalkAction(outcome);
      if (action.type === 'notice') showNotice(action.notice);
      else if (action.type === 'edit' && round && nativeModule?.voiceKeyboardTrace) {
        onActionRef.current(action, { round, mark: stage => nativeModule.markVoiceKeyboard?.(round, stage) });
      } else if (action.type !== 'none') onActionRef.current(action);
    } finally {
      endHold();
    }
  }, [endHold, locale, showNotice, useExternalHybrid]);

  const startHybridDriverRun = useCallback((
    seq: number,
    driver: HoldToTalkHybridDriver,
    overlaySink: HoldToTalkOverlaySink,
    onCleanup: () => void,
  ) => {
    const previousDriver = activeDriverRef.current;
    if (previousDriver && previousDriver !== driver) {
      previousDriver.cancel();
    }
    activeDriverRef.current = driver;
    void driver.start({
      ...overlaySink,
      update(input) {
        if (externalRunSeqRef.current !== seq) return;
        capture(input);
        if (!released.current) overlaySink.update(input);
      },
    }, readInteractionSound).then((earlyOutcome) => {
      if (externalRunSeqRef.current !== seq || !earlyOutcome) return;
      onCleanup();
      deliverOutcome(earlyOutcome);
    }, () => {
      if (externalRunSeqRef.current !== seq) return;
      onCleanup();
      deliverOutcome({ kind: 'failed', reason: 'recognition' });
    });
  }, [capture, deliverOutcome, readInteractionSound, released]);

  const finishHybridDriverRun = useCallback((
    seq: number,
    kind: HoldToTalkExternalActionKind,
    onCleanup: () => void,
    options?: { preserveWithoutFocus?: boolean; inlineRound?: string; onInterruptDismiss?: () => void },
  ) => {
    if (externalRunSeqRef.current !== seq || finishingSeqRef.current === seq) return;
    const driver = activeDriverRef.current ?? hybridDriverRef.current;
    if (!driver) {
      onCleanup();
      endHold();
      return;
    }
    finishingSeqRef.current = seq;
    const wasMinimized = minimizedRef.current !== null;
    const actsWithoutSpeech = wasMinimized || Boolean(draftSnapshotRef?.current?.initialDraft.trim());
    const preserveWithoutFocus = options?.preserveWithoutFocus === true;
    if (kind === 'send') {
      release();
      leaveMinimized();
      if (activeFallbackOverlayIdRef.current) {
        dismissMobileVoiceOverlay(activeFallbackOverlayIdRef.current);
      } else if (!wasMinimized) {
        nativeModule?.dismissExternalOverlay?.(activeNativeSessionIdRef.current);
      }
    } else if (kind === 'interrupted') {
      leaveMinimized();
      options?.onInterruptDismiss?.();
    } else if (kind === 'edit') finishEdit();
    const round = activeRunKindRef.current === 'nativeTap' ? activeNativeSessionIdRef.current : options?.inlineRound;
    void driver.finish(kind).then((outcome) => {
      if (externalRunSeqRef.current !== seq) return;
      onCleanup();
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
      deliverOutcome(outcome, round);
    }, () => {
      if (externalRunSeqRef.current !== seq) return;
      onCleanup();
      deliverOutcome({ kind: 'failed', reason: 'recognition' });
    });
  }, [deliverOutcome, draftSnapshotRef, endHold, leaveMinimized, minimizedRef, release, setKeepCardOpen]);

  const cleanupNativeHold = useCallback((seq: number) => {
    if (externalRunSeqRef.current !== seq || activeRunKindRef.current !== 'hold') return;
    interruptActiveRunRef.current = null;
    const sessionId = activeNativeSessionIdRef.current;
    const alreadyDismissed = holdOverlayDismissedRef.current;
    holdOverlayDismissedRef.current = false;
    externalRunSeqRef.current += 1;
    activeRunKindRef.current = null;
    activeNativeSessionIdRef.current = undefined;
    activeDriverRef.current = null;
    if (!released.current && !alreadyDismissed) nativeModule?.dismissExternalOverlay?.(sessionId);
  }, [released]);

  const handleHoldStart = useCallback((event: NativeEvent<Record<string, unknown>>) => {
    const sessionId = typeof event.nativeEvent?.sessionId === 'string' ? event.nativeEvent.sessionId : undefined;
    if (released.current || !focusedRef.current) {
      if (sessionId && activeNativeSessionIdRef.current !== sessionId) nativeModule?.dismissExternalOverlay?.(sessionId);
      return;
    }
    if (useExternalHybrid && activeRunKindRef.current === 'hold' && activeNativeSessionIdRef.current === sessionId
      && (sessionId !== undefined || finishingSeqRef.current !== externalRunSeqRef.current)) return;
    const tapMode = event.nativeEvent?.tapMode === true;
    activeHold.current = onHoldActiveChangeRef.current;
    onHoldActiveChangeRef.current?.(true);
    clearNotice();
    onHoldStartRef.current?.({ tapMode });
    if (!useExternalHybrid) return;
    const driver = hybridDriverRef.current;
    if (!driver) return;
    clearTapOverlaySubscription();
    const seq = ++externalRunSeqRef.current;
    activeRunKindRef.current = 'hold';
    activeNativeSessionIdRef.current = sessionId;
    holdOverlayDismissedRef.current = false;
    runStartedAtRef.current = Date.now();
    runTargetDetachedRef.current = false;
    holdIdRef.current = diagnosticHoldId(sessionId);
    const diagnosticsActive = event.nativeEvent?.interruptionDiagnosticsActive;
    logMobileVoice('info', 'hold-to-talk started', {
      tapMode,
      holdId: holdIdRef.current,
      nativeDiagnostics: typeof diagnosticsActive !== 'boolean' ? 'unsupported' : diagnosticsActive ? 'active' : 'inactive',
      ...diagnosticHoldTouch(event.nativeEvent),
    });
    const cleanupHold = () => cleanupNativeHold(seq);
    const dismissHoldOverlay = () => {
      if (holdOverlayDismissedRef.current) return;
      holdOverlayDismissedRef.current = true;
      const id = activeNativeSessionIdRef.current;
      activeNativeSessionIdRef.current = undefined;
      nativeModule?.dismissExternalOverlay?.(id);
    };
    interruptActiveRunRef.current = () => finishHybridDriverRun(seq, 'interrupted', cleanupHold, {
      onInterruptDismiss: dismissHoldOverlay,
    });
    const draftSnapshot = draftSnapshotRef?.current;
    const overlaySink: HoldToTalkOverlaySink = {
      update: (input) => {
        if (externalRunSeqRef.current !== seq) return;
        const text = composeVoiceOverlayText(input, draftSnapshot);
        nativeModule?.updateExternalOverlay?.(
          text.settled,
          text.pending,
          Number.isFinite(input.level) ? Math.max(0, Math.min(1, input.level)) : 0,
          input.phase,
          sessionId,
        );
      },
      dismiss: () => {
        if (externalRunSeqRef.current !== seq) return;
        cleanupHold();
      },
    };
    startHybridDriverRun(seq, driver, overlaySink, cleanupHold);
  }, [cleanupNativeHold, clearNotice, clearTapOverlaySubscription, draftSnapshotRef, released, startHybridDriverRun, useExternalHybrid]);

  const handleOutcome = useCallback((event: NativeEvent<unknown>) => {
    const outcome = parseHoldToTalkOutcome(event.nativeEvent);
    if (!outcome) {
      endHold();
      return;
    }
    deliverOutcome(outcome);
  }, [deliverOutcome, endHold]);

  const handleExternalAction = useCallback((event: NativeEvent<NativeOverlayActionEvent>) => {
    if (activeRunKindRef.current !== 'hold' || event.nativeEvent?.sessionId !== activeNativeSessionIdRef.current) return;
    if (finishingSeqRef.current === externalRunSeqRef.current) return;
    const kind = parseHoldToTalkExternalAction(event.nativeEvent);
    logMobileVoice(kind === 'interrupted' ? 'warn' : 'info', 'hold-to-talk overlay action', {
      kind: kind ?? 'unknown',
      holdId: holdIdRef.current,
      elapsedMs: elapsedSince(runStartedAtRef.current),
      targetDetached: runTargetDetachedRef.current,
    });
    const seq = externalRunSeqRef.current;
    const cleanupHold = () => cleanupNativeHold(seq);
    if (kind === 'minimize') return;
    if (!kind) {
      activeDriverRef.current?.cancel();
      cleanupHold();
      endHold();
      return;
    }
    finishHybridDriverRun(seq, kind, cleanupHold);
  }, [cleanupNativeHold, endHold, finishHybridDriverRun]);

  useLayoutEffect(() => {
    if (!useExternalHybrid || !nativeModule?.addListener) return;
    const subscription = nativeModule.addListener('onOverlayAction', (event) => {
      if (!event.sessionId || event.kind === 'minimize') return;
      handleExternalAction({ nativeEvent: event });
    });
    return () => subscription.remove();
  }, [handleExternalAction, useExternalHybrid]);

  const tapDriverAvailable = Boolean(
    hybridDriver
    && !callActive
    && isMobileRealtimeAudioAvailable(),
  );
  const tapOverlayAvailable = tapEnabled && tapDriverAvailable;

  const openTapOverlay = useCallback((options?: OpenTapOverlayOptions): boolean => {
    if (!focused || !tapEnabled || voiceCallActive() || !isMobileRealtimeAudioAvailable() || activeRunKindRef.current !== null) {
      return false;
    }
    const driver = hybridDriverRef.current;
    if (!driver) return false;

    const inline = options?.startsMinimized === true;
    const useNative = !inline && nativeTapOverlayCapable;
    if (!useNative && isMobileVoiceOverlayActive()) return false;

    resetMinimized();
    const seq = ++externalRunSeqRef.current;
    const startedAtMs = Date.now();
    const inlineRound = inline && nativeModule?.voiceKeyboardTrace ? `ios-tap-${++nextTapOverlaySessionId}` : undefined;
    if (inlineRound) nativeModule?.markVoiceKeyboard?.(inlineRound, 'beforeTap');
    activeRunKindRef.current = inline ? 'fallbackTap' : useNative ? 'nativeTap' : 'fallbackTap';
    runStartedAtRef.current = startedAtMs;
    runTargetDetachedRef.current = false;
    activeHold.current = onHoldActiveChangeRef.current;
    onHoldActiveChangeRef.current?.(true);
    clearNotice();
    if (!useNative) {
      Keyboard.dismiss();
      if (inlineRound) nativeModule?.markVoiceKeyboard?.(inlineRound, 'afterKeyboardDismiss');
      playHaptic('commit');
    }
    onHoldStartRef.current?.({ tapMode: true });
    const draftSnapshot = draftSnapshotRef?.current;

    let presentedNativeId: string | undefined;

    const cleanupTap = () => {
      if (externalRunSeqRef.current !== seq) return;
      interruptActiveRunRef.current = null;
      externalRunSeqRef.current += 1;
      activeRunKindRef.current = null;
      activeDriverRef.current = null;
      clearTapOverlaySubscription();
      if (presentedNativeId && !released.current) {
        nativeModule?.dismissExternalOverlay?.(presentedNativeId);
      }
      activeNativeSessionIdRef.current = undefined;
      if (activeFallbackOverlayIdRef.current) {
        dismissMobileVoiceOverlay(activeFallbackOverlayIdRef.current);
        activeFallbackOverlayIdRef.current = null;
      }
      if (inlineRound && minimizedRef.current) {
        pendingInlineDismiss.current = inlineRound;
        nativeModule?.markVoiceKeyboard?.(inlineRound, 'inlineDismissRequest');
      }
      leaveMinimized();
    };

    const dismissTapOverlay = () => {
      clearTapOverlaySubscription();
      const nativeId = presentedNativeId ?? activeNativeSessionIdRef.current;
      presentedNativeId = undefined;
      activeNativeSessionIdRef.current = undefined;
      if (nativeId) {
        nativeModule?.dismissExternalOverlay?.(nativeId);
      }
      if (activeFallbackOverlayIdRef.current) {
        dismissMobileVoiceOverlay(activeFallbackOverlayIdRef.current);
        activeFallbackOverlayIdRef.current = null;
      }
    };

    const sendNativeUpdate = (sessionId: string, input: Parameters<HoldToTalkOverlaySink['update']>[0]) => {
      const text = composeVoiceOverlayText(input, draftSnapshot);
      nativeModule?.updateExternalOverlay?.(
        text.settled,
        text.pending,
        Number.isFinite(input.level) ? Math.max(0, Math.min(1, input.level)) : 0,
        input.phase,
        sessionId,
      );
    };

    const updateFallback = (input: Parameters<HoldToTalkOverlaySink['update']>[0]) => {
      const overlayId = activeFallbackOverlayIdRef.current;
      if (overlayId) updateMobileVoiceOverlay(overlayId, { ...input, ...composeVoiceOverlayText(input, draftSnapshot) });
    };

    const enter = () => enterMinimized({
      startedAtMs,
      expandable: !inline,
      expand: () => {
        if (inline || externalRunSeqRef.current !== seq || finishingSeqRef.current === seq
          || !minimizedRef.current || activeNativeSessionIdRef.current) return;
        if (present(true) && activeFallbackOverlayIdRef.current) {
          leaveMinimized();
          updateFallback(latestOverlayRef.current);
        }
      },
      stop: () => finishHybridDriverRun(seq, 'edit', cleanupTap, { preserveWithoutFocus: true }),
      interrupt: () => finishHybridDriverRun(seq, 'interrupted', cleanupTap, { onInterruptDismiss: dismissTapOverlay }),
      edit: () => finishHybridDriverRun(seq, 'edit', cleanupTap, { inlineRound }),
      cancel: () => finishHybridDriverRun(seq, 'cancel', cleanupTap),
      send: () => finishHybridDriverRun(seq, 'send', cleanupTap),
    });

    const handleAction = (kind: HoldToTalkOverlayAction) => {
      if (externalRunSeqRef.current !== seq || finishingSeqRef.current === seq) return;
      if (kind === 'minimize') {
        if (useNative && !tapMinimizeCapable) return;
        clearTapOverlaySubscription();
        activeNativeSessionIdRef.current = undefined;
        activeFallbackOverlayIdRef.current = null;
        presentedNativeId = undefined;
        enter();
        return;
      }
      clearTapOverlaySubscription();
      finishHybridDriverRun(
        seq,
        kind,
        cleanupTap,
        kind === 'interrupted' ? { onInterruptDismiss: dismissTapOverlay } : undefined,
      );
    };

    const present = (reopening: boolean) => {
      const sessionId = `ios-${useNative ? 'tap' : 'fallback-tap'}-${++nextTapOverlaySessionId}`;
      if (!useNative) {
        const didPresent = presentMobileVoiceOverlay({
          sessionId,
          tapMode: true,
          minimizeSupported: true,
          strings: { ...stringsRef.current, minimize: t('composer.holdToTalk.minimize') },
          onAction: handleAction,
        });
        if (didPresent) {
          activeFallbackOverlayIdRef.current = sessionId;
          updateFallback(latestOverlayRef.current);
        }
        return didPresent;
      }

      activeNativeSessionIdRef.current = sessionId;
      activeTapSubscriptionRef.current = nativeModule!.addListener!('onOverlayAction', (event) => {
        if (event.sessionId !== sessionId || activeNativeSessionIdRef.current !== sessionId
          || externalRunSeqRef.current !== seq) return;
        const kind = parseHoldToTalkExternalAction(event);
        if (kind) {
          handleAction(kind);
        } else {
          driver.cancel();
          cleanupTap();
          endHold();
        }
      });
      const nativeArgs = [
        sessionId, UNLIMITED_NATIVE_OVERLAY_SECONDS, stringsRef.current, paletteRef.current,
      ] as const;
      const presentation = tapMinimizeCapable
        ? nativeModule!.presentExternalTapOverlay!(...nativeArgs, Math.max(0, (Date.now() - startedAtMs) / 1000))
        : nativeModule!.presentExternalTapOverlay!(...nativeArgs);
      void presentation.catch(() => false).then((didPresent) => {
        if (externalRunSeqRef.current !== seq || activeNativeSessionIdRef.current !== sessionId
          || finishingSeqRef.current === seq) {
          if (didPresent) nativeModule?.dismissExternalOverlay?.(sessionId);
          return;
        }
        if (didPresent) {
          presentedNativeId = sessionId;
          if (reopening) leaveMinimized();
          if (latestOverlayRef.current !== initialUpdate || draftSnapshot?.initialDraft.trim()) sendNativeUpdate(sessionId, latestOverlayRef.current);
          return;
        }
        clearTapOverlaySubscription();
        activeNativeSessionIdRef.current = undefined;
        if (!reopening) {
          driver.cancel();
          cleanupTap();
          endHold();
        }
      });
      return true;
    };

    const initialUpdate = latestOverlayRef.current;
    interruptActiveRunRef.current = () => handleAction('interrupted');
    if (inline) {
      enter();
    } else if (!present(false)) {
      cleanupTap();
      endHold();
      return false;
    }

    startHybridDriverRun(seq, driver, {
      update: (input) => {
        if (minimizedRef.current && finishingSeqRef.current === seq) return;
        updateMinimized(input);
        if (presentedNativeId) {
          sendNativeUpdate(presentedNativeId, input);
        } else {
          updateFallback(input);
        }
      },
      dismiss: cleanupTap,
    }, cleanupTap);
    return true;
  }, [clearNotice, clearTapOverlaySubscription, draftSnapshotRef, endHold, enterMinimized, finishHybridDriverRun,
    focused, latestOverlayRef, leaveMinimized, minimizedRef, released, resetMinimized, startHybridDriverRun,
    t, tapEnabled, updateMinimized]);

  const cancelActiveRun = useCallback((reason: 'unmount' | 'unavailable') => {
    interruptActiveRunRef.current = null;
    if (activeRunKindRef.current !== null) {
      logMobileVoice('warn', 'hold-to-talk run cancelled', {
        reason,
        runKind: activeRunKindRef.current,
        holdId: holdIdRef.current,
        elapsedMs: elapsedSince(runStartedAtRef.current),
        targetDetached: runTargetDetachedRef.current,
      });
    }
    const wasNativeTap = activeRunKindRef.current === 'nativeTap';
    const hadNativeOverlay = activeRunKindRef.current === 'hold' || wasNativeTap;
    const alreadyDismissed = holdOverlayDismissedRef.current;
    holdOverlayDismissedRef.current = false;
    externalRunSeqRef.current += 1;
    activeRunKindRef.current = null;
    clearTapOverlaySubscription();
    const activeDriver = activeDriverRef.current;
    activeDriverRef.current = null;
    activeDriver?.cancel();
    if (hadNativeOverlay && !alreadyDismissed && (activeNativeSessionIdRef.current || !wasNativeTap) && !released.current) {
      nativeModule?.dismissExternalOverlay?.(activeNativeSessionIdRef.current);
      activeNativeSessionIdRef.current = undefined;
    }
    if (activeFallbackOverlayIdRef.current) {
      dismissMobileVoiceOverlay(activeFallbackOverlayIdRef.current);
      activeFallbackOverlayIdRef.current = null;
    }
    resetMinimized();
    endHold();
  }, [clearTapOverlaySubscription, endHold, released, resetMinimized]);

  useEffect(() => {
    if (focused) return;
    interruptActiveRunRef.current?.();
  }, [focused]);

  const usable = NativeTarget != null && available && !callActive;
  useEffect(() => {
    if (activeRunKindRef.current === 'fallbackTap' && released.current && tapDriverAvailable) return;
    if ((!usable && !tapOverlayAvailable) || (!tapOverlayAvailable && minimizedRef.current)) {
      cancelActiveRun('unavailable');
    }
  }, [cancelActiveRun, minimizedRef, released, tapDriverAvailable, tapOverlayAvailable, usable]);

  useEffect(() => () => cancelActiveRun('unmount'), [cancelActiveRun]);

  const markTargetDetached = useCallback(() => {
    if (activeRunKindRef.current === 'hold' || activeRunKindRef.current === 'nativeTap') {
      runTargetDetachedRef.current = true;
    }
  }, []);

  const holdGestureEnabled = enabled && focused && !inputFocused && pendingSend === null;
  const element = NativeTarget && usable ? (
    <>
      <NativeTarget
        enabled={holdGestureEnabled}
        {...(useExternalHybrid ? { externalEngine: true } : {})}
        limitSeconds={useExternalHybrid ? UNLIMITED_NATIVE_OVERLAY_SECONDS : undefined}
        locale={locale}
        onExternalAction={useExternalHybrid ? handleExternalAction : undefined}
        onHoldStart={handleHoldStart}
        onOutcome={handleOutcome}
        palette={palette}
        pointerEvents="none"
        strings={strings}
        style={StyleSheet.absoluteFill}
        testID={testID}
      />
      <HoldToTalkTargetPresence onDetach={markTargetDetached} />
    </>
  ) : null;

  return {
    available: usable,
    tapOverlayAvailable,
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
