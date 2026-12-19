import { useVoiceSendPreview } from './useVoiceSendPreview';
import { requireNativeView, requireOptionalNativeModule } from 'expo';
import type { EventSubscription } from 'expo-modules-core';
import { getLocales } from 'expo-localization';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Keyboard, processColor, StyleSheet, type ViewProps } from 'react-native';
import { useTranslation } from 'react-i18next';
import { playHaptic } from '@/platform/haptics';
import { useTheme } from '@/theme';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { isMobileRealtimeAudioAvailable } from '@/session/mobileRealtimeAudio';
import {
  parseHoldToTalkExternalAction,
  parseHoldToTalkOutcome,
  resolveHoldToTalkAction,
  type HoldToTalkNotice,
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
import { logMobileVoice } from './mobileVoiceDiagnostics';
import type {
  ComposerHoldToTalk,
  ComposerHoldToTalkOptions,
  HoldToTalkHybridDriver,
  HoldToTalkOverlaySink,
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
  supported?: boolean;
  externalOverlaySupported?: boolean;
  tapOverlaySupported?: boolean;
  availability(locale: string): Promise<string>;
  presentExternalTapOverlay?(
    sessionId: string,
    limitSeconds: number,
    strings: Record<string, string>,
    palette: Record<string, number | boolean>,
  ): Promise<boolean>;
  updateExternalOverlay?(settled: string, pending: string, level: number, phase: string, sessionId?: string): void;
  dismissExternalOverlay?(sessionId?: string): void;
  addListener?(
    eventName: 'onOverlayAction',
    listener: (event: NativeOverlayActionEvent) => void,
  ): EventSubscription;
};

const NOTICE_MS = 5000;
const HYBRID_HOLD_LIMIT_SECONDS = 180;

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
  tapEnabled = true,
  onAction,
  onHoldStart,
  onHoldActiveChange,
  hybridDriver,
  testID,
}: ComposerHoldToTalkOptions): ComposerHoldToTalk {
  const { t, i18n } = useTranslation();
  const { colors, mode } = useTheme();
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
  const { pendingSend, capture, release, clear, released } = useVoiceSendPreview();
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
  const activeDriverRef = useRef<HoldToTalkHybridDriver | null>(null);
  const activeRunKindRef = useRef<'hold' | 'nativeTap' | 'fallbackTap' | null>(null);
  const activeNativeSessionIdRef = useRef<string | undefined>(undefined);
  const externalRunSeqRef = useRef(0);
  const finishingSeqRef = useRef(-1);
  const activeTapSubscriptionRef = useRef<EventSubscription | null>(null);
  const activeFallbackOverlayIdRef = useRef<string | null>(null);
  const runStartedAtRef = useRef(0);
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
    secondsLeft: t('composer.holdToTalk.secondsLeft', { seconds: '{count}' }),
    tapToSend: t('composer.holdToTalk.tapToSend'),
    tapLimitReached: t('composer.holdToTalk.tapLimitReached', { seconds: '{count}' }),
    cancel: t('composer.holdToTalk.cancel'),
    edit: t('composer.holdToTalk.edit'),
    send: t('composer.holdToTalk.send'),
    listening: t('composer.holdToTalk.listening'),
    preparing: t('composer.holdToTalk.preparing'),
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
    const notify = activeHold.current;
    activeHold.current = undefined;
    notify?.(false);
  }, [clear]);

  const clearTapOverlaySubscription = useCallback(() => {
    activeTapSubscriptionRef.current?.remove();
    activeTapSubscriptionRef.current = null;
  }, []);

  const deliverOutcome = useCallback((outcome: HoldToTalkOutcome) => {
    logMobileVoice(outcome.kind === 'failed' ? 'warn' : 'info', 'hold-to-talk outcome', {
      kind: outcome.kind,
      reason: outcome.kind === 'failed' ? outcome.reason : undefined,
      hasText: 'text' in outcome ? outcome.text.trim().length > 0 : undefined,
      elapsedMs: elapsedSince(runStartedAtRef.current),
    });
    try {
      if (outcome.kind === 'failed' && outcome.reason === 'unsupported' && !useExternalHybrid) {
        rememberUnsupported(locale);
        setAvailable(false);
      }
      const action = resolveHoldToTalkAction(outcome);
      if (action.type === 'notice') showNotice(action.notice);
      else if (action.type !== 'none') onActionRef.current(action);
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
    }).then((earlyOutcome) => {
      if (externalRunSeqRef.current !== seq || !earlyOutcome) return;
      onCleanup();
      deliverOutcome(earlyOutcome);
    }, () => {
      if (externalRunSeqRef.current !== seq) return;
      onCleanup();
      deliverOutcome({ kind: 'failed', reason: 'recognition' });
    });
  }, [capture, deliverOutcome, released]);

  const finishHybridDriverRun = useCallback((
    seq: number,
    kind: NonNullable<ReturnType<typeof parseHoldToTalkExternalAction>>,
    onCleanup: () => void,
  ) => {
    const driver = activeDriverRef.current ?? hybridDriverRef.current;
    if (!driver) {
      onCleanup();
      endHold();
      return;
    }
    if (kind === 'limitReached') {
      void driver.pauseForLimit?.().catch(() => undefined);
      return;
    }
    if (finishingSeqRef.current === seq) return;
    finishingSeqRef.current = seq;
    if (kind === 'send') {
      release();
      if (activeFallbackOverlayIdRef.current) {
        dismissMobileVoiceOverlay(activeFallbackOverlayIdRef.current);
      } else {
        nativeModule?.dismissExternalOverlay?.(activeNativeSessionIdRef.current);
      }
    }
    void driver.finish(kind).then((outcome) => {
      if (externalRunSeqRef.current !== seq) return;
      onCleanup();
      deliverOutcome(outcome);
    }, () => {
      if (externalRunSeqRef.current !== seq) return;
      onCleanup();
      deliverOutcome({ kind: 'failed', reason: 'recognition' });
    });
  }, [deliverOutcome, endHold, release]);

  const cleanupNativeHold = useCallback((seq: number) => {
    if (externalRunSeqRef.current !== seq || activeRunKindRef.current !== 'hold') return;
    const sessionId = activeNativeSessionIdRef.current;
    externalRunSeqRef.current += 1;
    activeRunKindRef.current = null;
    activeNativeSessionIdRef.current = undefined;
    activeDriverRef.current = null;
    if (!released.current) nativeModule?.dismissExternalOverlay?.(sessionId);
  }, [released]);

  const handleHoldStart = useCallback((event: NativeEvent<Record<string, unknown>>) => {
    const sessionId = typeof event.nativeEvent?.sessionId === 'string' ? event.nativeEvent.sessionId : undefined;
    if (released.current) {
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
    runStartedAtRef.current = Date.now();
    runTargetDetachedRef.current = false;
    logMobileVoice('info', 'hold-to-talk started', { tapMode });
    const cleanupHold = () => cleanupNativeHold(seq);
    const overlaySink: HoldToTalkOverlaySink = {
      update: (input) => {
        if (externalRunSeqRef.current !== seq) return;
        nativeModule?.updateExternalOverlay?.(
          input.settled,
          input.pending,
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
  }, [cleanupNativeHold, clearNotice, clearTapOverlaySubscription, released, startHybridDriverRun, useExternalHybrid]);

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
    const kind = parseHoldToTalkExternalAction(event.nativeEvent);
    logMobileVoice(kind === 'interrupted' ? 'warn' : 'info', 'hold-to-talk overlay action', {
      kind: kind ?? 'unknown',
      elapsedMs: elapsedSince(runStartedAtRef.current),
      targetDetached: runTargetDetachedRef.current,
    });
    const seq = externalRunSeqRef.current;
    const cleanupHold = () => cleanupNativeHold(seq);
    if (!kind) {
      cleanupHold();
      endHold();
      return;
    }
    finishHybridDriverRun(seq, kind, cleanupHold);
  }, [cleanupNativeHold, endHold, finishHybridDriverRun]);

  const tapOverlayAvailable = Boolean(
    tapEnabled
    && hybridDriver
    && !callActive
    && isMobileRealtimeAudioAvailable(),
  );

  const openTapOverlay = useCallback((): boolean => {
    if (!tapEnabled || voiceCallActive() || !isMobileRealtimeAudioAvailable() || activeRunKindRef.current !== null) {
      return false;
    }
    const driver = hybridDriverRef.current;
    if (!driver) return false;

    if (nativeTapOverlayCapable && nativeModule?.presentExternalTapOverlay && nativeModule.addListener) {
      clearTapOverlaySubscription();
      const seq = ++externalRunSeqRef.current;
      const overlaySessionId = `ios-tap-${++nextTapOverlaySessionId}`;
      activeRunKindRef.current = 'nativeTap';
      activeNativeSessionIdRef.current = overlaySessionId;
      runStartedAtRef.current = Date.now();
      runTargetDetachedRef.current = false;
      activeHold.current = onHoldActiveChangeRef.current;
      onHoldActiveChangeRef.current?.(true);
      clearNotice();
      onHoldStartRef.current?.({ tapMode: true });

      let closed = false;
      let presented = false;
      let bufferedUpdate: Parameters<HoldToTalkOverlaySink['update']>[0] | null = null;

      const sendNativeOverlayUpdate = (input: Parameters<HoldToTalkOverlaySink['update']>[0]) => {
        nativeModule.updateExternalOverlay?.(
          input.settled,
          input.pending,
          Number.isFinite(input.level) ? Math.max(0, Math.min(1, input.level)) : 0,
          input.phase,
          overlaySessionId,
        );
      };

      const cleanupNativeTap = () => {
        if (closed) return;
        closed = true;
        bufferedUpdate = null;
        if (externalRunSeqRef.current === seq) {
          externalRunSeqRef.current += 1;
        }
        if (activeRunKindRef.current === 'nativeTap') {
          activeNativeSessionIdRef.current = undefined;
          activeRunKindRef.current = null;
        }
        if (activeDriverRef.current === driver) {
          activeDriverRef.current = null;
        }
        clearTapOverlaySubscription();
        if (presented && !released.current) {
          nativeModule.dismissExternalOverlay?.(overlaySessionId);
        }
      };

      activeTapSubscriptionRef.current = nativeModule.addListener('onOverlayAction', (event) => {
        if (event.sessionId !== overlaySessionId || externalRunSeqRef.current !== seq) return;
        const kind = parseHoldToTalkExternalAction(event);
        if (!kind) {
          cleanupNativeTap();
          endHold();
          return;
        }
        if (kind !== 'limitReached') {
          clearTapOverlaySubscription();
        }
        finishHybridDriverRun(seq, kind, cleanupNativeTap);
      });

      const overlaySink: HoldToTalkOverlaySink = {
        update: (input) => {
          if (closed || externalRunSeqRef.current !== seq) return;
          if (!presented) {
            bufferedUpdate = input;
            return;
          }
          sendNativeOverlayUpdate(input);
        },
        dismiss: () => {
          if (externalRunSeqRef.current !== seq) return;
          cleanupNativeTap();
        },
      };

      const limitSeconds = driver.limitSeconds ?? HYBRID_HOLD_LIMIT_SECONDS;
      void nativeModule.presentExternalTapOverlay(
        overlaySessionId,
        limitSeconds,
        stringsRef.current,
        paletteRef.current,
      ).then((didPresent) => {
        if (closed || externalRunSeqRef.current !== seq) {
          if (didPresent) nativeModule.dismissExternalOverlay?.(overlaySessionId);
          return;
        }
        if (!didPresent) {
          driver.cancel();
          cleanupNativeTap();
          endHold();
          return;
        }
        presented = true;
        if (bufferedUpdate) {
          const latest = bufferedUpdate;
          bufferedUpdate = null;
          sendNativeOverlayUpdate(latest);
        }
      }, () => {
        if (closed || externalRunSeqRef.current !== seq) return;
        driver.cancel();
        cleanupNativeTap();
        endHold();
      });

      startHybridDriverRun(seq, driver, overlaySink, cleanupNativeTap);
      return true;
    }

    if (isMobileVoiceOverlayActive()) return false;
    const seq = ++externalRunSeqRef.current;
    const overlaySessionId = `ios-fallback-tap-${++nextTapOverlaySessionId}`;
    activeRunKindRef.current = 'fallbackTap';
    activeFallbackOverlayIdRef.current = overlaySessionId;
    runStartedAtRef.current = Date.now();
    runTargetDetachedRef.current = false;
    activeHold.current = onHoldActiveChangeRef.current;
    onHoldActiveChangeRef.current?.(true);
    clearNotice();
    Keyboard.dismiss();
    playHaptic('commit');
    onHoldStartRef.current?.({ tapMode: true });

    const cleanupFallbackTap = () => {
      if (externalRunSeqRef.current === seq) {
        externalRunSeqRef.current += 1;
      }
      if (activeRunKindRef.current === 'fallbackTap') {
        activeRunKindRef.current = null;
      }
      if (activeDriverRef.current === driver) {
        activeDriverRef.current = null;
      }
      if (activeFallbackOverlayIdRef.current === overlaySessionId) {
        activeFallbackOverlayIdRef.current = null;
      }
      dismissMobileVoiceOverlay(overlaySessionId);
    };

    const presented = presentMobileVoiceOverlay({
      sessionId: overlaySessionId,
      tapMode: true,
      limitSeconds: driver.limitSeconds ?? HYBRID_HOLD_LIMIT_SECONDS,
      strings: stringsRef.current,
      onAction: (kind) => {
        if (externalRunSeqRef.current !== seq) return;
        finishHybridDriverRun(seq, kind, cleanupFallbackTap);
      },
    });
    if (!presented) {
      activeRunKindRef.current = null;
      activeFallbackOverlayIdRef.current = null;
      endHold();
      return false;
    }

    const overlaySink: HoldToTalkOverlaySink = {
      update: (input) => {
        if (externalRunSeqRef.current !== seq) return;
        updateMobileVoiceOverlay(overlaySessionId, input);
      },
      dismiss: () => {
        if (externalRunSeqRef.current !== seq) return;
        cleanupFallbackTap();
      },
    };
    startHybridDriverRun(seq, driver, overlaySink, cleanupFallbackTap);
    return true;
  }, [clearNotice, clearTapOverlaySubscription, endHold, finishHybridDriverRun, released, startHybridDriverRun, tapEnabled]);

  const cancelActiveRun = useCallback((reason: 'unmount' | 'unavailable') => {
    if (activeRunKindRef.current !== null) {
      logMobileVoice('warn', 'hold-to-talk run cancelled', {
        reason,
        runKind: activeRunKindRef.current,
        elapsedMs: elapsedSince(runStartedAtRef.current),
        targetDetached: runTargetDetachedRef.current,
      });
    }
    const hadNativeOverlay = activeRunKindRef.current === 'hold' || activeRunKindRef.current === 'nativeTap';
    externalRunSeqRef.current += 1;
    activeRunKindRef.current = null;
    clearTapOverlaySubscription();
    const activeDriver = activeDriverRef.current;
    activeDriverRef.current = null;
    activeDriver?.cancel();
    if (hadNativeOverlay && externalOverlayCapable && !released.current) {
      nativeModule?.dismissExternalOverlay?.(activeNativeSessionIdRef.current);
      activeNativeSessionIdRef.current = undefined;
    }
    if (activeFallbackOverlayIdRef.current) {
      dismissMobileVoiceOverlay(activeFallbackOverlayIdRef.current);
      activeFallbackOverlayIdRef.current = null;
    }
    endHold();
  }, [clearTapOverlaySubscription, endHold, released]);

  const usable = NativeTarget != null && available && !callActive;
  useEffect(() => {
    if (!usable && !tapOverlayAvailable) {
      cancelActiveRun('unavailable');
    }
  }, [cancelActiveRun, tapOverlayAvailable, usable]);

  useEffect(() => () => cancelActiveRun('unmount'), [cancelActiveRun]);

  const markTargetDetached = useCallback(() => {
    if (activeRunKindRef.current === 'hold' || activeRunKindRef.current === 'nativeTap') {
      runTargetDetachedRef.current = true;
    }
  }, []);

  const element = NativeTarget && usable ? (
    <>
      <NativeTarget
        enabled={enabled && pendingSend === null}
        {...(useExternalHybrid ? { externalEngine: true } : {})}
        limitSeconds={useExternalHybrid ? (hybridDriver?.limitSeconds ?? HYBRID_HOLD_LIMIT_SECONDS) : undefined}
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
    notice,
    noticeText: notice
      ? (notice === 'rateLimited' ? t('composer.voice.rateLimited') : t(`composer.holdToTalk.notice.${notice}`))
      : null,
    clearNotice,
  };
}
