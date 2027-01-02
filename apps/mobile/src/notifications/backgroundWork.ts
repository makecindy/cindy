import { requireOptionalNativeModule } from 'expo-modules-core';
import { AppRegistry, Platform } from 'react-native';
import {
  createBackgroundWorkAdapter,
  type ExpiringBackgroundWorkHandle,
  type NativeBackgroundWork,
  type NativeForegroundState,
} from './backgroundWorkAdapter';

export {
  createBackgroundWorkAdapter,
  type ExpiringBackgroundWorkHandle,
  type NativeBackgroundWork,
  type NativeForegroundState,
};

const currentPlatform = Platform?.OS ?? 'unknown';
const defaultAdapter = createBackgroundWorkAdapter({
  platform: currentPlatform,
  native: currentPlatform === 'ios' || currentPlatform === 'android'
    ? requireOptionalNativeModule<NativeBackgroundWork>('CindyBackgroundWork')
    : null,
  registerHeadlessTask: (taskKey, taskProvider) => AppRegistry?.registerHeadlessTask?.(taskKey, taskProvider),
});

export const beginBackgroundWork = defaultAdapter.beginBackgroundWork;

export const beginExpiringBackgroundWork = defaultAdapter.beginExpiringBackgroundWork;

export const supportsExpiringBackgroundWork = defaultAdapter.supportsExpiringBackgroundWork;

export const supportsContinuedWork = defaultAdapter.supportsContinuedWork;

export const beginContinuedWork = defaultAdapter.beginContinuedWork;

export const getNativeForegroundState = defaultAdapter.getNativeForegroundState;
