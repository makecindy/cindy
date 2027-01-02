import { Platform } from 'react-native';
import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

export interface NativeVoiceKeyboardModule {
  enabled?: boolean;
  armBackgroundAudio(durationSeconds: number): number;
  disarmBackgroundAudio(): void;
  getArmedUntilMs(): number;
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

export function getNativeVoiceKeyboardModule(): NativeVoiceKeyboardModule | null {
  if (Platform.OS !== 'ios') return null;
  if (cachedModule !== undefined) return cachedModule;
  try {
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

export function resetNativeVoiceKeyboardCacheForTests(): void {
  cachedModule = undefined;
}
