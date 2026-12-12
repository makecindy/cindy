import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef } from 'react';
import { Appearance, AppState, Platform } from 'react-native';
import type { ThemeMode } from './tokens';

export type ResolvedStatusBarStyle = 'light' | 'dark';

export const ANDROID_STATUS_BAR_SETTLE_MS = 150;

export interface StatusBarStyleInput {
  platform: string;
  mode: ThemeMode;
  splashActive: boolean;
  showNativeBridge: boolean;
  stageTheme: ThemeMode;
  inAuthGroup: boolean;
  customSplashStatusBarStyle?: ResolvedStatusBarStyle | null;
}

export function isLoginStageSegment(firstSegment: string | undefined): boolean {
  return firstSegment === '(auth)' || firstSegment === 'add-account';
}

export function resolveStatusBarStyle({
  platform,
  mode,
  splashActive,
  showNativeBridge,
  stageTheme,
  inAuthGroup,
  customSplashStatusBarStyle = null,
}: StatusBarStyleInput): ResolvedStatusBarStyle {
  if (platform === 'android' && splashActive && showNativeBridge) {
    return 'light';
  }
  if (splashActive && customSplashStatusBarStyle) {
    return customSplashStatusBarStyle;
  }
  const effectiveTheme = splashActive || inAuthGroup ? stageTheme : mode;
  return effectiveTheme === 'dark' ? 'light' : 'dark';
}

export function useAndroidStatusBarSync(style: ResolvedStatusBarStyle): void {
  const latestStyleRef = useRef(style);
  latestStyleRef.current = style;
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const syncWithSettleRef = useRef<() => void>(() => undefined);
  syncWithSettleRef.current = () => {
    const applyLatest = () => {
      if (typeof StatusBar.setStyle === 'function') {
        StatusBar.setStyle(latestStyleRef.current);
      }
    };
    applyLatest();
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      applyLatest();
    }, ANDROID_STATUS_BAR_SETTLE_MS);
  };

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    syncWithSettleRef.current();
  }, [style]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;

    let prevState: string | null | undefined = AppState.currentState;
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      const becameActive = prevState !== 'active' && nextState === 'active';
      prevState = nextState;
      if (becameActive) {
        syncWithSettleRef.current();
      }
    });

    const appearanceSub = Appearance.addChangeListener(() => {
      syncWithSettleRef.current();
    });

    return () => {
      if (settleTimerRef.current !== null) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      appStateSub.remove();
      appearanceSub.remove();
    };
  }, []);
}
