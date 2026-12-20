import { requireOptionalNativeModule } from 'expo-modules-core';
import { AppState, Platform } from 'react-native';

interface NativeHistoryPressure {
  addListener(name: 'onHistoryTrim', listener: (event: { id: number }) => void): { remove(): void };
  consumeTrim(id: number): boolean;
}

export function observeAndroidHistoryPressure(trim: () => void) {
  if (Platform.OS !== 'android') return;
  const native = requireOptionalNativeModule<NativeHistoryPressure>('CindyHistoryPressure');
  if (typeof native?.consumeTrim !== 'function' || typeof native.addListener !== 'function') return;
  let disposed = false;
  let pending: number | undefined;
  const consume = () => {
    if (disposed || pending === undefined || AppState.currentState !== 'background') return;
    const id = pending;
    pending = undefined;
    if (native.consumeTrim(id)) trim();
  };
  const subscription = native.addListener('onHistoryTrim', ({ id }) => {
    if (disposed) return;
    pending = id;
    consume();
  });
  return {
    sync(state: string | null | undefined) {
      if (state === 'background') consume();
      else pending = undefined;
    },
    remove() {
      disposed = true;
      subscription.remove();
    },
  };
}
