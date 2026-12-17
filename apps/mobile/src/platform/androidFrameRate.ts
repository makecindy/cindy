import { Platform } from 'react-native';

type WindowLayout = { boostWindowFrameRate?: () => void };

function lookupWindowLayout(name: string) {
  const { requireOptionalNativeModule } = require('expo-modules-core') as typeof import('expo-modules-core');
  return requireOptionalNativeModule<WindowLayout>(name);
}

export function createAndroidFrameRateBridge(lookup = lookupWindowLayout) {
  let pendingFrame = false;
  return function boostAndroidWindowFrameRate(): void {
    if (pendingFrame) return;
    try {
      if (Platform?.OS !== 'android') return;
      const native = lookup('CindyWindowLayout');
      if (typeof native?.boostWindowFrameRate !== 'function') return;
      native.boostWindowFrameRate();
      if (typeof requestAnimationFrame !== 'function') return;
      pendingFrame = true;
      requestAnimationFrame(() => {
        pendingFrame = false;
      });
    } catch {
      pendingFrame = false;
    }
  };
}

export const boostAndroidWindowFrameRate = createAndroidFrameRateBridge();
