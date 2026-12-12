import { requireOptionalNativeModule } from 'expo-modules-core';

export function isQrScanSupported(): boolean {
  return requireOptionalNativeModule('ExpoCamera') != null;
}
