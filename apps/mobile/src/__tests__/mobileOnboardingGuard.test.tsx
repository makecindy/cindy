// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({
  getItem: vi.fn<(key: string) => Promise<string | null>>(),
  setItem: vi.fn<(key: string, value: string) => Promise<void>>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: storage.getItem,
    setItem: storage.setItem,
  },
}));

import {
  completeMobileOnboarding,
  isMobileOnboardingEntrySegment,
  markMobileOnboardingEligible,
  readMobileOnboardingState,
  resetMobileOnboardingStoreForTests,
  resolveMobileOnboardingRedirect,
  useMobileOnboardingState,
  type MobileOnboardingState,
} from '@/onboarding/mobileOnboardingStore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('resolveMobileOnboardingRedirect', () => {
  it('redirects to /onboarding only from home entry routes when eligible and unblocked', () => {
    for (const segments of [[], ['index'], ['devices'], ['devices', 'index']]) {
      expect(isMobileOnboardingEntrySegment(segments)).toBe(true);
      expect(
        resolveMobileOnboardingRedirect({
          initialized: true,
          isAuthenticated: true,
          onboardingState: 'eligible',
          segments,
          blockedByIntent: false,
        }),
      ).toBe('/onboarding');
    }
  });

  it('does not hijack /incoming-share or other non-entry routes when eligible', () => {
    for (const segments of [
      ['incoming-share'],
      ['relay-join'],
      ['shared-session'],
      ['sessions', 's1'],
      ['settings'],
    ]) {
      expect(isMobileOnboardingEntrySegment(segments)).toBe(false);
      expect(
        resolveMobileOnboardingRedirect({
          initialized: true,
          isAuthenticated: true,
          onboardingState: 'eligible',
          segments,
          blockedByIntent: false,
        }),
      ).toBeNull();
    }
  });

  it('defers redirect on home entry routes while an incoming share or other intent is pending', () => {
    expect(
      resolveMobileOnboardingRedirect({
        initialized: true,
        isAuthenticated: true,
        onboardingState: 'eligible',
        segments: ['index'],
        blockedByIntent: true,
      }),
    ).toBeNull();
  });

  it('leaves /onboarding once onboarding is no longer eligible and stays idle while loading', () => {
    expect(
      resolveMobileOnboardingRedirect({
        initialized: true,
        isAuthenticated: true,
        onboardingState: 'completed',
        segments: ['onboarding'],
        blockedByIntent: false,
      }),
    ).toBe('/');
    expect(
      resolveMobileOnboardingRedirect({
        initialized: true,
        isAuthenticated: true,
        onboardingState: 'loading',
        segments: ['index'],
        blockedByIntent: false,
      }),
    ).toBeNull();
  });
});

describe('useMobileOnboardingState concurrency and account isolation', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    resetMobileOnboardingStoreForTests();
    vi.clearAllMocks();
    storage.getItem.mockResolvedValue(null);
    storage.setItem.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    resetMobileOnboardingStoreForTests();
  });

  it('deduplicates concurrent reads for the same account', async () => {
    const pending = deferred<string | null>();
    storage.getItem.mockReturnValueOnce(pending.promise);

    const first = readMobileOnboardingState('u-dedup');
    const second = readMobileOnboardingState('u-dedup');
    expect(storage.getItem).toHaveBeenCalledTimes(1);

    pending.resolve('eligible');
    await expect(Promise.all([first, second])).resolves.toEqual(['eligible', 'eligible']);
  });

  it('serializes eligible and completed writes so completed is never overwritten out of order', async () => {
    const writes: string[] = [];
    const firstWrite = deferred<void>();
    storage.setItem
      .mockImplementationOnce(async (_k, value) => {
        writes.push(value);
        await firstWrite.promise;
      })
      .mockImplementationOnce(async (_k, value) => {
        writes.push(value);
      });

    const p1 = markMobileOnboardingEligible('u-serial');
    await Promise.resolve();
    const p2 = completeMobileOnboarding('u-serial');
    firstWrite.resolve();
    await Promise.all([p1, p2]);

    expect(writes.at(-1)).toBe('completed');
    expect(await readMobileOnboardingState('u-serial')).toBe('completed');
  });

  it('does not leak the previous account eligible state on the first render after switching accounts', async () => {
    storage.getItem.mockResolvedValueOnce(null);
    await markMobileOnboardingEligible('u-switch-1');

    const u2Read = deferred<string | null>();
    storage.getItem.mockReturnValueOnce(u2Read.promise);

    const observed: Array<{ accountId: string | null; state: MobileOnboardingState }> = [];
    function Probe({ accountId }: { accountId: string | null }) {
      observed.push({ accountId, state: useMobileOnboardingState(accountId) });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(React.createElement(Probe, { accountId: 'u-switch-1' }));
    });
    expect(observed.at(-1)).toEqual({ accountId: 'u-switch-1', state: 'eligible' });

    act(() => {
      root!.render(React.createElement(Probe, { accountId: 'u-switch-2' }));
    });
    expect(observed.filter((item) => item.accountId === 'u-switch-2')[0]).toEqual({
      accountId: 'u-switch-2',
      state: 'loading',
    });

    await act(async () => {
      u2Read.resolve(null);
      await u2Read.promise;
    });
    expect(observed.at(-1)).toEqual({ accountId: 'u-switch-2', state: 'none' });
  });

  it('settles to none when AsyncStorage read rejects without overwriting concurrent writes', async () => {
    const failedRead = deferred<string | null>();
    storage.getItem.mockReturnValueOnce(failedRead.promise);

    const observed: MobileOnboardingState[] = [];
    function Probe({ accountId }: { accountId: string | null }) {
      observed.push(useMobileOnboardingState(accountId));
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(React.createElement(Probe, { accountId: 'u-err-hook' }));
    });
    expect(observed.at(-1)).toBe('loading');

    await act(async () => {
      failedRead.reject(new Error('storage offline'));
      await failedRead.promise.catch(() => undefined);
    });
    expect(observed.at(-1)).toBe('none');

    storage.getItem.mockResolvedValueOnce(null).mockResolvedValueOnce('eligible');
    await act(async () => {
      root!.render(React.createElement(Probe, { accountId: 'u-other' }));
    });
    await act(async () => {
      root!.render(React.createElement(Probe, { accountId: 'u-err-hook' }));
    });
    expect(observed.at(-1)).toBe('eligible');

    const racingRead = deferred<string | null>();
    storage.getItem.mockReturnValueOnce(racingRead.promise);
    const readPromise = readMobileOnboardingState('u-err-race');
    const completePromise = completeMobileOnboarding('u-err-race');
    racingRead.reject(new Error('storage offline'));
    await Promise.all([readPromise, completePromise]);
    expect(await readMobileOnboardingState('u-err-race')).toBe('completed');
  });

  it('retries AsyncStorage read after remounting following a transient read failure', async () => {
    storage.getItem.mockRejectedValueOnce(new Error('transient io error'));
    const observed: MobileOnboardingState[] = [];
    function Probe({ accountId }: { accountId: string | null }) {
      observed.push(useMobileOnboardingState(accountId));
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(React.createElement(Probe, { accountId: 'u-remount' }));
    });
    expect(observed.at(-1)).toBe('none');

    await act(async () => {
      root!.unmount();
    });
    storage.getItem.mockResolvedValueOnce('eligible');
    root = createRoot(container);
    await act(async () => {
      root!.render(React.createElement(Probe, { accountId: 'u-remount' }));
    });
    expect(observed.at(-1)).toBe('eligible');
  });
});
