import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef } from 'react';
import { Appearance, AppState, Platform } from 'react-native';
import type { ThemeMode } from './tokens';

export type ResolvedStatusBarStyle = 'light' | 'dark';

/**
 * Delay (ms) before re-applying Android status bar appearance after lifecycle
 * transitions (foreground resume, uiMode change, or initial attach).
 *
 * Xiaomi HyperOS and Android 15+ edge-to-edge windows can re-evaluate the
 * Activity theme's default `windowLightStatusBar` (false) asynchronously right
 * after `AppCompatDelegate.setDefaultNightMode` or Activity focus restoration.
 */
export const ANDROID_STATUS_BAR_SETTLE_MS = 150;

export interface StatusBarStyleInput {
  platform: string;
  mode: ThemeMode;
  splashActive: boolean;
  showNativeBridge: boolean;
  stageTheme: ThemeMode;
  /** True for any route rendered inside the login brand stage (`(auth)` or `add-account`). */
  inAuthGroup: boolean;
  /** Optional status bar icon style configured for an active enterprise custom splash screen. */
  customSplashStatusBarStyle?: ResolvedStatusBarStyle | null;
}

/**
 * Returns true when the active root segment renders `LoginScreen` /
 * `MobileLoginHandoffStage` (which follows `stageTheme` under the first-launch
 * light gate rather than the global `mode`).
 */
export function isLoginStageSegment(firstSegment: string | undefined): boolean {
  return firstSegment === '(auth)' || firstSegment === 'add-account';
}

/**
 * Resolves the status bar icon style (`'dark'` = dark icons on light surface,
 * `'light'` = white icons on dark/brand surface) for both `react-native-screens`
 * `statusBarStyle` options and Android's `expo-status-bar`.
 */
export function resolveStatusBarStyle({
  platform,
  mode,
  splashActive,
  showNativeBridge,
  stageTheme,
  inAuthGroup,
  customSplashStatusBarStyle = null,
}: StatusBarStyleInput): ResolvedStatusBarStyle {
  // While Android's solid red native splash bridge covers the viewport, keep
  // white status bar icons regardless of light/dark preference.
  if (platform === 'android' && splashActive && showNativeBridge) {
    return 'light';
  }
  if (splashActive && customSplashStatusBarStyle) {
    return customSplashStatusBarStyle;
  }
  const effectiveTheme = splashActive || inAuthGroup ? stageTheme : mode;
  return effectiveTheme === 'dark' ? 'light' : 'dark';
}

/**
 * Re-applies Android status bar icon style via `StatusBar.setStyle` whenever
 * the resolved style changes, the app returns to the foreground, or Android's
 * native `uiMode` configuration changes (e.g. `Appearance.setColorScheme`).
 *
 * No-op on non-Android platforms (iOS 27 rejects global UIApplication status
 * bar mutations and uses view-controller-based `statusBarStyle` options only).
 */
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
