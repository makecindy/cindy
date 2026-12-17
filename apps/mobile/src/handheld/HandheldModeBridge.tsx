import { useEffect, useRef } from 'react';

import { useTheme } from '@/theme/ThemeProvider';
import { cindyHandheld, type HandheldDisplay } from '../../modules/cindy-handheld/src';
import {
  dispatchHandheldVoiceKey,
  hydrateHandheldSettings,
  isHandheldModeSupported,
  useHandheldSettings,
} from './handheldMode';

export function pickSecondaryDisplay(displays: readonly HandheldDisplay[]): HandheldDisplay | null {
  return displays.find((display) => !display.isDefault) ?? null;
}

export function HandheldModeBridge() {
  const supported = isHandheldModeSupported();
  const { hydrated, settings } = useHandheldSettings();
  const { colors } = useTheme();
  const placementRef = useRef<boolean | null>(null);

  useEffect(() => {
    if (!supported) return undefined;
    void hydrateHandheldSettings();
    const subscription = cindyHandheld!.addListener('onVoiceKey', (event) => dispatchHandheldVoiceKey(event.phase));
    return () => subscription.remove();
  }, [supported]);

  useEffect(() => {
    if (!supported || !hydrated) return;
    void cindyHandheld!.configure({
      enabled: settings.enabled,
      voiceKeyCode: settings.voiceKeyCode,
      focusColor: colors.inputCaret,
    }).catch((error: unknown) => {
      console.warn('[handheld]', 'configure failed', String(error));
    });
  }, [colors.inputCaret, hydrated, settings.enabled, settings.voiceKeyCode, supported]);

  const wantsSecondary = settings.enabled && settings.useSecondaryDisplay;
  useEffect(() => {
    if (!supported || !hydrated) return;
    const previous = placementRef.current;
    placementRef.current = wantsSecondary;
    if (previous === null && !wantsSecondary) return;
    if (previous === wantsSecondary) return;
    const target = wantsSecondary ? pickSecondaryDisplay(cindyHandheld!.getDisplays()) : null;
    const targetId = target?.id ?? 0;
    void cindyHandheld!.moveToDisplay(targetId).catch(() => false);
  }, [hydrated, supported, wantsSecondary]);

  return null;
}
