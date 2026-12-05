import { createElement, type ReactNode } from 'react';
import { AppRegistry, Platform } from 'react-native';
import {
  initialWindowMetrics,
  SafeAreaFrameContext,
  SafeAreaInsetsContext,
} from 'react-native-safe-area-context';
import { native as carPlayNative } from './native';

const HEADLESS_INSETS = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });
const HEADLESS_FRAME = Object.freeze({ x: 0, y: 0, width: 0, height: 0 });

export function CarPlayHeadlessSafeAreaWrapper({ children }: { children?: ReactNode }) {
  return createElement(
    SafeAreaFrameContext.Provider,
    { value: HEADLESS_FRAME },
    createElement(SafeAreaInsetsContext.Provider, { value: HEADLESS_INSETS }, children),
  );
}

/**
 * CarPlay cold start boots Expo into a hidden zero-frame holder window before any iPhone
 * UIWindowScene connects, so `RNCSafeAreaProvider` skips `onInsetsChange` (zero frame) and
 * Expo Router's outer `SafeAreaProvider` would otherwise keep `RootLayout` unmounted until
 * the user opens the iPhone app. Providing zero parent safe-area contexts only when CarPlay
 * is enabled and no native window metrics exist lets `ExpoRoot` and `RootLayout` mount
 * immediately; once a real phone `UIWindowScene` connects, the inner native
 * `SafeAreaProvider`s receive `onInsetsChange` with real device insets and frame.
 */
export function installCarPlayHeadlessSafeAreaWrapper(): boolean {
  if (Platform.OS !== 'ios' || !carPlayNative?.enabled || initialWindowMetrics != null) {
    return false;
  }
  AppRegistry.setWrapperComponentProvider(() => CarPlayHeadlessSafeAreaWrapper);
  return true;
}
