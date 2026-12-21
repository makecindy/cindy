import { requireOptionalNativeModule } from 'expo-modules-core';
import { AppState, Platform } from 'react-native';

interface NativeHistoryPressure {
  addListener(name: 'onHistoryTrim', listener: (event: { id: number }) => void): { remove(): void };
  addListener(
    name: 'onForegroundMemoryCritical',
    listener: (event: { id: number }) => void,
  ): { remove(): void };
  consumeTrim(id: number): boolean;
  consumeForegroundTrim?: (id: number) => boolean;
}

export function observeAndroidHistoryPressure(
  trim: () => void,
  trimForeground?: () => void,
) {
  if (Platform.OS !== 'android') return;
  const native = requireOptionalNativeModule<NativeHistoryPressure>('CindyHistoryPressure');
  if (typeof native?.consumeTrim !== 'function' || typeof native.addListener !== 'function') return;
  let disposed = false;
  let pendingBackground: number | undefined;
  let pendingForeground: number | undefined;
  const consumeBackground = () => {
    if (disposed || pendingBackground === undefined || AppState.currentState !== 'background') return;
    const id = pendingBackground;
    pendingBackground = undefined;
    if (native.consumeTrim(id)) trim();
  };
  const consumeForeground = () => {
    if (disposed || pendingForeground === undefined || AppState.currentState !== 'active') return;
    const id = pendingForeground;
    pendingForeground = undefined;
    if (typeof native.consumeForegroundTrim === 'function' && native.consumeForegroundTrim(id)) {
      trimForeground?.();
    }
  };
  const backgroundSubscription = native.addListener('onHistoryTrim', ({ id }) => {
    if (disposed) return;
    pendingBackground = id;
    consumeBackground();
  });
  const foregroundSubscription = trimForeground && typeof native.consumeForegroundTrim === 'function'
    ? native.addListener('onForegroundMemoryCritical', ({ id }) => {
      if (disposed) return;
      pendingForeground = id;
      consumeForeground();
    })
    : undefined;
  return {
    sync(state: string | null | undefined) {
      if (state === 'background') {
        pendingForeground = undefined;
        consumeBackground();
      } else if (state === 'active') {
        pendingBackground = undefined;
        consumeForeground();
      } else {
        pendingBackground = undefined;
        pendingForeground = undefined;
      }
    },
    remove() {
      disposed = true;
      pendingBackground = undefined;
      pendingForeground = undefined;
      backgroundSubscription.remove();
      foregroundSubscription?.remove();
    },
  };
}
