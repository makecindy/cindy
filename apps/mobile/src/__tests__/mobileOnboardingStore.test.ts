import { beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({
  values: new Map<string, string>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.values.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      disk.values.set(key, value);
    }),
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import {
  completeMobileOnboarding,
  markMobileOnboardingEligible,
  readMobileOnboardingState,
} from '@/onboarding/mobileOnboardingStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('mobileOnboardingStore', () => {
  beforeEach(() => {
    disk.values.clear();
    vi.clearAllMocks();
  });

  it('keeps completed state when an earlier disk read resolves late', async () => {
    const accountId = 'acct-late-read';
    const slowRead = deferred<string | null>();
    vi.mocked(AsyncStorage.getItem).mockReturnValueOnce(slowRead.promise);

    const pendingRead = readMobileOnboardingState(accountId);
    await completeMobileOnboarding(accountId);
    slowRead.resolve('eligible');

    await expect(pendingRead).resolves.toBe('completed');
    await expect(readMobileOnboardingState(accountId)).resolves.toBe('completed');
  });

  it('does not regress completed state when an overlapping eligible mark settles late', async () => {
    const accountId = 'acct-eligible-race';
    const slowRead = deferred<string | null>();
    vi.mocked(AsyncStorage.getItem).mockReturnValueOnce(slowRead.promise);

    const markPending = markMobileOnboardingEligible(accountId);
    await completeMobileOnboarding(accountId);
    slowRead.resolve(null);
    await markPending;

    await expect(readMobileOnboardingState(accountId)).resolves.toBe('completed');
    expect(disk.values.get(`cindy.mobile.onboarding.v1.${encodeURIComponent(accountId)}`)).toBe('completed');
  });

  it('logs persistence errors instead of silently swallowing them', async () => {
    const events: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => {
      events.push({ level, scope, args });
    });
    try {
      const readErr = new Error('read blocked');
      const writeErr = new Error('write blocked');
      vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(readErr);
      vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(writeErr);

      await expect(readMobileOnboardingState('acct-err-read')).resolves.toBeNull();
      await completeMobileOnboarding('acct-err-write');

      expect(events).toEqual([
        { level: 'warn', scope: 'lifecycle', args: ['mobile onboarding read failed', readErr] },
        { level: 'warn', scope: 'lifecycle', args: ['mobile onboarding write failed', writeErr] },
      ]);
    } finally {
      setMobileDebugSink(undefined);
    }
  });
});
