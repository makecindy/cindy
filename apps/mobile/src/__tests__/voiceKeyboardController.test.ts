import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nativeState = vi.hoisted(() => ({
  os: 'ios' as 'ios' | 'android',
  module: null as Record<string, unknown> | null,
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return nativeState.os;
    },
  },
}));

import type { TFunction } from 'i18next';
import {
  isVoiceKeyboardAddedInSystemSettings,
  isVoiceKeyboardNativeAvailable,
  resetNativeVoiceKeyboardCacheForTests,
  setNativeVoiceKeyboardModuleForTests,
  type NativeVoiceKeyboardModule,
} from '@/voice-keyboard/native';
import { formatVoiceKeyboardEntryStatus } from '@/voice-keyboard/useVoiceKeyboardStatus';
import {
  armVoiceKeyboard,
  disarmVoiceKeyboard,
  readVoiceKeyboardStatusSnapshot,
  registerVoiceKeyboardBridge,
  resetVoiceKeyboardControllerForTests,
  subscribeVoiceKeyboardState,
} from '@/voice-keyboard/voiceKeyboardController';

beforeEach(() => {
  setNativeVoiceKeyboardModuleForTests(
    () => nativeState.module as NativeVoiceKeyboardModule | null,
  );
});

afterEach(() => {
  nativeState.os = 'ios';
  nativeState.module = null;
  resetNativeVoiceKeyboardCacheForTests();
  resetVoiceKeyboardControllerForTests();
});

describe('voice keyboard native status and controller bridge', () => {
  it('returns unavailable on non-iOS or when native module is disabled', () => {
    nativeState.os = 'android';
    nativeState.module = { enabled: true, getArmedUntilMs: () => Date.now() + 60_000 };
    expect(isVoiceKeyboardNativeAvailable()).toBe(false);
    expect(readVoiceKeyboardStatusSnapshot()).toEqual({
      available: false,
      systemEnabled: null,
      armedUntilMs: 0,
      armed: false,
      remainingMinutes: 0,
    });

    resetNativeVoiceKeyboardCacheForTests();
    nativeState.os = 'ios';
    nativeState.module = { enabled: false, getArmedUntilMs: () => 0 };
    expect(isVoiceKeyboardNativeAvailable()).toBe(false);
    expect(isVoiceKeyboardAddedInSystemSettings()).toBeNull();
  });

  it('degrades systemEnabled to null on older native binaries without isKeyboardEnabled', () => {
    const now = 1_700_000_000_000;
    nativeState.module = {
      enabled: true,
      getArmedUntilMs: () => now + 5 * 60_000 + 10_000,
    };

    expect(isVoiceKeyboardAddedInSystemSettings()).toBeNull();
    expect(readVoiceKeyboardStatusSnapshot(now)).toEqual({
      available: true,
      systemEnabled: null,
      armedUntilMs: now + 5 * 60_000 + 10_000,
      armed: true,
      remainingMinutes: 6,
    });
  });

  it('reports system keyboard state and handles throwing native probe safely', () => {
    const isKeyboardEnabled = vi.fn(() => true);
    const now = 1_700_000_000_000;
    nativeState.module = {
      enabled: true,
      getArmedUntilMs: () => now - 1_000,
      isKeyboardEnabled,
    };

    expect(readVoiceKeyboardStatusSnapshot(now)).toEqual({
      available: true,
      systemEnabled: true,
      armedUntilMs: now - 1_000,
      armed: false,
      remainingMinutes: 0,
    });

    isKeyboardEnabled.mockImplementation(() => {
      throw new Error('probe failed');
    });
    expect(isVoiceKeyboardAddedInSystemSettings()).toBeNull();
  });

  it('delegates arm and disarm to the registered bridge and notifies subscribers', async () => {
    const arm = vi.fn(async () => 1_700_000_900_000);
    const disarm = vi.fn(async () => undefined);
    const listener = vi.fn();

    const unsubscribe = subscribeVoiceKeyboardState(listener);
    const unregister = registerVoiceKeyboardBridge({ arm, disarm });
    expect(listener).toHaveBeenCalledTimes(1);

    const armedUntilMs = await armVoiceKeyboard();
    expect(armedUntilMs).toBe(1_700_000_900_000);
    expect(arm).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(2);

    await disarmVoiceKeyboard();
    expect(disarm).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(3);

    unregister();
    expect(listener).toHaveBeenCalledTimes(4);
    expect(await armVoiceKeyboard()).toBe(0);

    unsubscribe();
  });

  it('reports Added without claiming Ready when Full Access cannot be verified by the host app', () => {
    const t = ((key: string) => key) as unknown as TFunction;

    expect(formatVoiceKeyboardEntryStatus({
      available: true,
      systemEnabled: false,
      armedUntilMs: 0,
      armed: false,
      remainingMinutes: 0,
    }, t)).toBe('settings.voiceKeyboard.statusSetup');

    expect(formatVoiceKeyboardEntryStatus({
      available: true,
      systemEnabled: true,
      armedUntilMs: 1_700_000_900_000,
      armed: true,
      remainingMinutes: 15,
    }, t)).toBe('settings.voiceKeyboard.statusAdded');

    expect(formatVoiceKeyboardEntryStatus({
      available: true,
      systemEnabled: null,
      armedUntilMs: 1_700_000_900_000,
      armed: true,
      remainingMinutes: 15,
    }, t)).toBe('');
  });
});
