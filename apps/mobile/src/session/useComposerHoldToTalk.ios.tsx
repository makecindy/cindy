import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { getLocales } from 'expo-localization';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { processColor, StyleSheet, type ViewProps } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useTheme } from '@/theme';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import {
  parseHoldToTalkOutcome,
  resolveHoldToTalkAction,
  resolveHoldToTalkSpeechLocale,
  type HoldToTalkNotice,
} from './composerHoldToTalk';
import type { ComposerHoldToTalk, ComposerHoldToTalkOptions } from './useComposerHoldToTalk';

type NativeEvent<T> = { nativeEvent: T };

type NativeProps = ViewProps & {
  enabled: boolean;
  locale: string;
  strings: Record<string, string>;
  palette: Record<string, number | boolean>;
  onHoldStart(event: NativeEvent<Record<string, never>>): void;
  onOutcome(event: NativeEvent<unknown>): void;
};

const NOTICE_MS = 5000;

const nativeModule = requireOptionalNativeModule<{
  supported?: boolean;
  availability(locale: string): Promise<string>;
}>('CindyHoldToTalk');
const NativeTarget = nativeModule?.supported === true ? requireNativeView<NativeProps>('CindyHoldToTalk') : null;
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

function colorValue(value: string): number | null {
  const processed = processColor(value);
  return typeof processed === 'number' ? processed : null;
}

export function useComposerHoldToTalk({ enabled, onAction, onHoldStart, onHoldActiveChange, testID }: ComposerHoldToTalkOptions): ComposerHoldToTalk {
  const { t, i18n } = useTranslation();
  const { colors, mode } = useTheme();
  const locale = useMemo(
    () => resolveHoldToTalkSpeechLocale(i18n.language, getLocales()[0]?.languageTag),
    [i18n.language],
  );
  const [available, setAvailable] = useState(() => NativeTarget != null && availabilityResults.get(locale) === true);
  const callActive = useSyncExternalStore(mobileVoiceCallStore.subscribe, voiceCallActive, voiceCallActive);
  const [notice, setNotice] = useState<HoldToTalkNotice | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const onHoldStartRef = useRef(onHoldStart);
  onHoldStartRef.current = onHoldStart;

  useEffect(() => {
    if (!NativeTarget) return undefined;
    let live = true;
    void requestAvailability(locale).then((value) => {
      if (live) setAvailable(value);
    });
    return () => { live = false; };
  }, [locale]);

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

  const activeHold = useRef<ComposerHoldToTalkOptions['onHoldActiveChange']>(undefined);
  const endHold = useCallback(() => {
    const notify = activeHold.current;
    activeHold.current = undefined;
    notify?.(false);
  }, []);
  const handleHoldStart = useCallback(() => {
    activeHold.current = onHoldActiveChange;
    onHoldActiveChange?.(true);
    clearNotice();
    onHoldStartRef.current?.();
  }, [clearNotice, onHoldActiveChange]);

  const handleOutcome = useCallback((event: NativeEvent<unknown>) => {
    try {
      const outcome = parseHoldToTalkOutcome(event.nativeEvent);
      if (!outcome) return;
      if (outcome.kind === 'failed' && outcome.reason === 'unsupported') {
        rememberUnsupported(locale);
        setAvailable(false);
      }
      const action = resolveHoldToTalkAction(outcome);
      if (action.type === 'notice') showNotice(action.notice);
      else if (action.type !== 'none') onActionRef.current(action);
    } finally {
      endHold();
    }
  }, [endHold, locale, showNotice]);

  const usable = NativeTarget != null && available && !callActive;
  useEffect(() => usable ? endHold : undefined, [usable, endHold]);
  const element = NativeTarget && usable ? (
    <NativeTarget
      enabled={enabled}
      locale={locale}
      onHoldStart={handleHoldStart}
      onOutcome={handleOutcome}
      palette={palette}
      pointerEvents="none"
      strings={strings}
      style={StyleSheet.absoluteFill}
      testID={testID}
    />
  ) : null;

  return {
    available: usable,
    element,
    notice,
    noticeText: notice ? t(`composer.holdToTalk.notice.${notice}`) : null,
    clearNotice,
  };
}
