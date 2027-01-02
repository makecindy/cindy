import { Platform } from 'react-native';
import type { EventSubscription } from 'expo-modules-core';

export interface NativeVoiceKeyboardModule {
  enabled?: boolean;
  armBackgroundAudio(durationSeconds: number): number;
  disarmBackgroundAudio(): void;
  getArmedUntilMs(): number;
  isKeyboardEnabled?(): boolean;
  setAudioCaptureActive(active: boolean): void;
  publishState(json: string): boolean;
  readLatestCommand(): string | null;
  addListener?(
    eventName: 'onCommand',
    listener: (event: { json: string }) => void,
  ): EventSubscription;
  addListener?(
    eventName: 'onArmedExpired',
    listener: () => void,
  ): EventSubscription;
}

let cachedModule: NativeVoiceKeyboardModule | null | undefined;
let testModuleOverride: (() => NativeVoiceKeyboardModule | null) | undefined;

function readPlatformOs(): string | undefined {
  try {
    return Platform?.OS;
  } catch {
    return undefined;
  }
}

export function getNativeVoiceKeyboardModule(): NativeVoiceKeyboardModule | null {
  if (readPlatformOs() !== 'ios') return null;
  if (testModuleOverride) return testModuleOverride();
  if (cachedModule !== undefined) return cachedModule;
  try {
    const { requireOptionalNativeModule } =
      require('expo-modules-core') as typeof import('expo-modules-core');
    cachedModule = requireOptionalNativeModule<NativeVoiceKeyboardModule>('CindyVoiceKeyboard') ?? null;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

export function isVoiceKeyboardNativeAvailable(): boolean {
  const mod = getNativeVoiceKeyboardModule();
  return Boolean(mod && mod.enabled === true);
}

export function isVoiceKeyboardAddedInSystemSettings(): boolean | null {
  const mod = getNativeVoiceKeyboardModule();
  if (!mod || mod.enabled !== true) return null;
  if (typeof mod.isKeyboardEnabled !== 'function') return null;
  try {
    return Boolean(mod.isKeyboardEnabled());
  } catch {
    return null;
  }
}

export function setNativeVoiceKeyboardModuleForTests(
  getter: (() => NativeVoiceKeyboardModule | null) | undefined,
): void {
  testModuleOverride = getter;
  cachedModule = undefined;
}

export function resetNativeVoiceKeyboardCacheForTests(): void {
  cachedModule = undefined;
  testModuleOverride = undefined;
}
