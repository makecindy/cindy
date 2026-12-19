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
} from '../onboarding/mobileOnboardingStore';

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

  it('defers onboarding when an incoming share or other intent is pending on home', () => {
    expect(
      resolveMobileOnboardingRedirect({
        initialized: true,
        isAuthenticated: true,
        onboardingState: 'eligible',
        segments: [],
        blockedByIntent: true,
      }),
    ).toBeNull();
  });

  it('never clobbers /incoming-share or other non-home routes while eligible', () => {
    const protectedRoutes = [
      ['incoming-share'],
      ['provider-share'],
      ['relay-join'],
      ['shared-session'],
      ['qr-scan'],
      ['add-account'],
      ['(auth)', 'login'],
      ['account-deletion'],
      ['sessions', 'new'],
      ['sessions', '[sessionId]'],
      ['devices', 'manage', '[deviceId]'],
    ];
    for (const segments of protectedRoutes) {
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

  it('leaves /onboarding once onboarding is completed or ineligible', () => {
    for (const onboardingState of ['completed', 'none'] as const) {
      expect(
        resolveMobileOnboardingRedirect({
          initialized: true,
          isAuthenticated: true,
          onboardingState,
          segments: ['onboarding'],
          blockedByIntent: false,
        }),
      ).toBe('/');
    }
  });

  it('does nothing before auth settles or while onboarding state is loading', () => {
    expect(
      resolveMobileOnboardingRedirect({
        initialized: false,
        isAuthenticated: true,
        onboardingState: 'eligible',
        segments: [],
        blockedByIntent: false,
      }),
    ).toBeNull();
    expect(
      resolveMobileOnboardingRedirect({
        initialized: true,
        isAuthenticated: true,
        onboardingState: 'loading',
        segments: [],
        blockedByIntent: false,
      }),
    ).toBeNull();
  });
});

describe('mobileOnboardingStore concurrency and hook isolation', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetMobileOnboardingStoreForTests();
    storage.getItem.mockReset();
    storage.setItem.mockReset();
    storage.getItem.mockResolvedValue(null);
    storage.setItem.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
  });

  it('does not let a stale in-flight read overwrite concurrent markMobileOnboardingEligible', async () => {
    const readGate = deferred<string | null>();
    storage.getItem.mockReturnValue(readGate.promise);

    const readPromise = readMobileOnboardingState('u1');
    const markPromise = markMobileOnboardingEligible('u1');
    expect(storage.getItem).toHaveBeenCalledTimes(1);

    readGate.resolve(null);
    const [readResult] = await Promise.all([readPromise, markPromise]);
    expect(readResult).toBeNull();
    expect(await readMobileOnboardingState('u1')).toBe('eligible');
  });

  it('preserves completed state when a stale read resolves after completeMobileOnboarding', async () => {
    const readGate = deferred<string | null>();
    storage.getItem.mockReturnValue(readGate.promise);

    const readPromise = readMobileOnboardingState('u2');
    await completeMobileOnboarding('u2');
    readGate.resolve(null);

    expect(await readPromise).toBe('completed');
    expect(await readMobileOnboardingState('u2')).toBe('completed');
    expect(storage.setItem).toHaveBeenCalledWith('cindy.mobile.onboarding.v1.u2', 'completed');
  });

  it('never downgrades completed back to eligible when markMobileOnboardingEligible races completeMobileOnboarding', async () => {
    const readGate = deferred<string | null>();
    storage.getItem.mockReturnValue(readGate.promise);

    const markPromise = markMobileOnboardingEligible('u3');
    await completeMobileOnboarding('u3');
    readGate.resolve(null);
    await markPromise;

    expect(await readMobileOnboardingState('u3')).toBe('completed');
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(storage.setItem).toHaveBeenLastCalledWith('cindy.mobile.onboarding.v1.u3', 'completed');
  });

  it('serializes disk writes so eligible cannot overwrite completed out of order', async () => {
    const firstWriteEntered = deferred<void>();
    const firstWrite = deferred<void>();
    storage.setItem
      .mockImplementationOnce(async () => {
        firstWriteEntered.resolve(undefined);
        await firstWrite.promise;
      })
      .mockResolvedValueOnce(undefined);

    const markPromise = markMobileOnboardingEligible('u4');
    await firstWriteEntered.promise;
    const completePromise = completeMobileOnboarding('u4');
    firstWrite.resolve(undefined);
    await Promise.all([markPromise, completePromise]);

    expect(await readMobileOnboardingState('u4')).toBe('completed');
    expect(storage.setItem).toHaveBeenNthCalledWith(1, 'cindy.mobile.onboarding.v1.u4', 'eligible');
    expect(storage.setItem).toHaveBeenNthCalledWith(2, 'cindy.mobile.onboarding.v1.u4', 'completed');
  });

  it('synchronously returns loading on account switch instead of leaking the previous account eligible state', async () => {
    await markMobileOnboardingEligible('u1');
    const u2Read = deferred<string | null>();
    storage.getItem.mockReturnValue(u2Read.promise);

    const observed: Array<{ accountId: string | null; state: MobileOnboardingState }> = [];
    function Probe({ accountId }: { accountId: string | null }) {
      const state = useMobileOnboardingState(accountId);
      observed.push({ accountId, state });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(React.createElement(Probe, { accountId: 'u1' }));
    });
    expect(observed[observed.length - 1]).toEqual({ accountId: 'u1', state: 'eligible' });

    act(() => {
      root!.render(React.createElement(Probe, { accountId: 'u2' }));
    });
    expect(observed.filter((item) => item.accountId === 'u2')[0]).toEqual({
      accountId: 'u2',
      state: 'loading',
    });

    await act(async () => {
      u2Read.resolve(null);
      await u2Read.promise;
    });
    expect(observed[observed.length - 1]).toEqual({ accountId: 'u2', state: 'none' });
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
      root!.render(React.createElement(Probe, { accountId: 'u-err' }));
    });
    expect(observed[observed.length - 1]).toBe('loading');

    await act(async () => {
      failedRead.reject(new Error('storage offline'));
      await failedRead.promise.catch(() => undefined);
    });
    expect(observed[observed.length - 1]).toBe('none');

    const racingRead = deferred<string | null>();
    storage.getItem.mockReturnValueOnce(racingRead.promise);
    const readPromise = readMobileOnboardingState('u-race');
    const completePromise = completeMobileOnboarding('u-race');
    racingRead.reject(new Error('storage offline'));
    await Promise.all([readPromise, completePromise]);
    expect(await readMobileOnboardingState('u-race')).toBe('completed');
  });
});
