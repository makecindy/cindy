// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => [],
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  },
}));
vi.mock('expo-file-system', () => ({
  Directory: class {
    exists = false;
    delete() {}
  },
}));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  cacheDirectory: 'file:///cache/',
  deleteAsync: async () => undefined,
  makeDirectoryAsync: async () => undefined,
  copyAsync: async () => undefined,
  getInfoAsync: async () => ({ exists: true, isDirectory: false, size: 100 }),
  readDirectoryAsync: async () => [],
}));

import {
  __testing as authOwnerTesting,
  getMobileAuthOwner,
  invalidateMobileAuthOwnerForSwitch,
  isMobileAuthOwnerCurrent,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { createChatOutboxDelivery, enqueueChatMessage } from '@/chat/chatOutbox';
import {
  clearMobileBotGroupSlowmodeCooldown,
  recordMobileBotGroupSlowmodeLimit,
  recordMobileBotGroupSlowmodeSent,
  useMobileBotGroupSlowmodeCooldown,
} from '@/session/botGroupSlowmode';
import { createDurableOutbox } from '@/session/durableOutbox';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getAllKeys: async () => [...data.keys()],
    getItem: async (key: string) => data.get(key) ?? null,
    setItem: async (key: string, value: string) => { data.set(key, value); },
    removeItem: async (key: string) => { data.delete(key); },
  };
}

function SlowmodeProbe(props: {
  groupId: string;
  scope: 'message' | 'topic_post';
  intervalSeconds: number;
  onResult: (res: { remainingMs: number; remainingSeconds: number; active: boolean }) => void;
}) {
  const res = useMobileBotGroupSlowmodeCooldown({
    groupId: props.groupId,
    scope: props.scope,
    intervalSeconds: props.intervalSeconds,
  });
  props.onResult(res);
  return null;
}

describe('botGroupSlowmode per-account isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T12:00:00.000Z'));
    clearMobileBotGroupSlowmodeCooldown();
    authOwnerTesting.reset();
  });

  afterEach(() => {
    cleanup();
    clearMobileBotGroupSlowmodeCooldown();
    authOwnerTesting.reset();
    vi.useRealTimers();
  });

  it.each(['message', 'topic_post'] as const)('shortens the first %s limit without restarting elapsed time', scope => {
    setMobileAuthOwner('account-a', 'global');
    let remaining = -1;
    const probe = (interval: number) => (
      <SlowmodeProbe groupId="g" scope={scope} intervalSeconds={interval}
        onResult={result => { remaining = result.remainingSeconds; }} />
    );
    const page = render(probe(3600));
    expect(remaining).toBe(0);
    act(() => recordMobileBotGroupSlowmodeLimit('g', scope, Date.now() + 3_600_000));
    expect(remaining).toBe(3600);

    act(() => { vi.advanceTimersByTime(4_000); });
    page.rerender(probe(10));
    expect(remaining).toBe(6);
    act(() => { vi.advanceTimersByTime(6_000); });
    expect(remaining).toBe(0);
  });

  it('preserves a fresh server deadline when a stale interval catches up', () => {
    setMobileAuthOwner('account-a', 'global');
    let remaining = -1;
    const probe = (interval: number) => (
      <SlowmodeProbe groupId="g" scope="message" intervalSeconds={interval}
        onResult={result => { remaining = result.remainingSeconds; }} />
    );
    const page = render(probe(60));
    act(() => recordMobileBotGroupSlowmodeLimit('g', 'message', Date.now() + 9_000));
    page.rerender(probe(10));
    expect(remaining).toBe(9);
    act(() => { vi.advanceTimersByTime(9_000); });
    expect(remaining).toBe(0);
  });

  it.each([
    { interval: 0, background: false, limit: 'before' },
    { interval: 10, background: false, limit: 'before' },
    { interval: 10, background: true, limit: 'before' },
    { interval: 0, background: false, limit: 'both' },
    { interval: 0, background: false, limit: 'after' },
    { interval: 10, background: false, limit: 'after' },
  ])('reconciles a cached deadline on remount %o', ({ interval, background, limit }) => {
    setMobileAuthOwner('account-a', 'global');
    let remaining = -1;
    const probe = (seconds: number) => (
      <SlowmodeProbe groupId="g" scope="message" intervalSeconds={seconds}
        onResult={result => { remaining = result.remainingSeconds; }} />
    );
    if (background) render(probe(3600));
    const page = render(probe(3600));
    const retryAt = Date.now() + 3_600_000;
    if (limit !== 'after') act(() => recordMobileBotGroupSlowmodeLimit('g', 'message', retryAt));
    page.unmount();
    if (limit !== 'before') act(() => recordMobileBotGroupSlowmodeLimit('g', 'message', retryAt));
    act(() => { vi.advanceTimersByTime(4_000); });
    const restored = render(probe(interval));
    restored.rerender(probe(10));
    expect(remaining).toBe(interval === 0 ? 0 : 6);
  });

  it('keeps a later shorter rejection when settings arrive after the rejection', () => {
    setMobileAuthOwner('account-a', 'global');
    let remaining = -1;
    const probe = (interval: number) => (
      <SlowmodeProbe groupId="g" scope="message" intervalSeconds={interval}
        onResult={result => { remaining = result.remainingSeconds; }} />
    );
    const page = render(probe(3600));
    act(() => recordMobileBotGroupSlowmodeLimit('g', 'message', Date.now() + 3_600_000));
    act(() => { vi.advanceTimersByTime(12_000); });
    act(() => recordMobileBotGroupSlowmodeLimit('g', 'message', Date.now() + 9_000));
    expect(remaining).toBe(3588);
    act(() => { vi.advanceTimersByTime(1_000); });
    page.rerender(probe(10));
    expect(remaining).toBe(8);
    act(() => { vi.advanceTimersByTime(8_000); });
    expect(remaining).toBe(0);
  });

  it('does not apply the previous account’s interval to a new account or revive a disabled limit', () => {
    setMobileAuthOwner('account-a', 'global');
    let remaining = -1;
    const probe = (interval: number) => (
      <SlowmodeProbe groupId="g" scope="message" intervalSeconds={interval}
        onResult={result => { remaining = result.remainingSeconds; }} />
    );
    const page = render(probe(3600));
    act(() => {
      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-b', 'global');
      recordMobileBotGroupSlowmodeLimit('g', 'message', Date.now() + 8_000);
      page.rerender(probe(10));
    });
    expect(remaining).toBe(8);
    page.rerender(probe(0));
    expect(remaining).toBe(0);
    page.rerender(probe(10));
    expect(remaining).toBe(0);
  });

  it('isolates cooldown when switching from Account A to Account B and preserves Account A cooldown on switch back', () => {
    const now = Date.now();
    setMobileAuthOwner('account-a', 'global');
    recordMobileBotGroupSlowmodeSent('group-shared', 'message', now);
    recordMobileBotGroupSlowmodeLimit('group-shared', 'message', now + 3_600_000);

    let observed = { remainingMs: -1, remainingSeconds: -1, active: false };
    render(
      <SlowmodeProbe
        groupId="group-shared"
        scope="message"
        intervalSeconds={3_600}
        onResult={(res) => {
          observed = res;
        }}
      />,
    );
    expect(observed.active).toBe(true);
    expect(observed.remainingMs).toBeGreaterThan(0);

    act(() => {
      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-b', 'global');
    });
    expect(observed.active).toBe(false);
    expect(observed.remainingMs).toBe(0);

    act(() => {
      vi.advanceTimersByTime(10_000);
      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-a', 'global');
    });
    expect(observed.active).toBe(true);
    expect(observed.remainingMs).toBeGreaterThan(3_500_000);
  });

  it('scopes clearMobileBotGroupSlowmodeCooldown(groupId) to the active account and ignores writes while switching', () => {
    const now = Date.now();
    setMobileAuthOwner('account-a', 'global');
    recordMobileBotGroupSlowmodeLimit('group-shared', 'message', now + 120_000);

    invalidateMobileAuthOwnerForSwitch();
    recordMobileBotGroupSlowmodeSent('group-shared', 'message', now);
    recordMobileBotGroupSlowmodeLimit('group-shared', 'message', now + 180_000);

    setMobileAuthOwner('account-b', 'global');
    recordMobileBotGroupSlowmodeLimit('group-shared', 'message', now + 60_000);
    clearMobileBotGroupSlowmodeCooldown('group-shared', 'message');

    let observed = { remainingMs: -1, remainingSeconds: -1, active: false };
    render(
      <SlowmodeProbe
        groupId="group-shared"
        scope="message"
        intervalSeconds={120}
        onResult={(res) => {
          observed = res;
        }}
      />,
    );
    expect(observed.active).toBe(false);

    act(() => {
      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-a', 'global');
    });
    expect(observed.active).toBe(true);
    expect(observed.remainingMs).toBe(120_000);
  });

  it('does not write slowmode cooldown onto the new account when switching accounts mid-send', async () => {
    setMobileAuthOwner('account-a', 'global');
    const ownerA = getMobileAuthOwner();
    const store = createDurableOutbox(memoryStorage());
    await store.activate(ownerA.accountKey);

    await enqueueChatMessage(
      store,
      ownerA.accountKey,
      'group-shared',
      { clientId: 'client-slowmode-limit', text: 'hello A', mentions: { all: false, botIds: [] } },
      1,
    );

    let rejectLimit!: (err: Error) => void;
    const limitDelivery = createChatOutboxDelivery({
      store,
      client: {
        syncListState: async () => undefined,
        personalList: { hidden: () => false },
        send: () => new Promise<never>((_resolve, reject) => {
          rejectLimit = reject;
        }),
        load: async () => ({ messages: [], snapshot: { cursor: '1', members: [], messages: [] } }),
        me: async () => 'self-a',
        actors: async () => [],
      } as never,
      current: () => isMobileAuthOwnerCurrent(ownerA),
      canRun: () => true,
      accessLost: async () => undefined,
    });

    const limitRun = limitDelivery.send(true);
    await vi.waitFor(() => {
      expect(typeof rejectLimit).toBe('function');
    });

    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('account-b', 'global');
    rejectLimit(Object.assign(new Error('SLOWMODE_LIMITED'), {
      status: 429,
      code: 'SLOWMODE_LIMITED',
      details: { scope: 'message', retryAfterMs: 300_000 },
    }));
    await limitRun;

    let observed = { remainingMs: -1, remainingSeconds: -1, active: false };
    render(
      <SlowmodeProbe
        groupId="group-shared"
        scope="message"
        intervalSeconds={300}
        onResult={(res) => {
          observed = res;
        }}
      />,
    );
    expect(observed.active).toBe(false);
    expect(observed.remainingMs).toBe(0);

    cleanup();
    clearMobileBotGroupSlowmodeCooldown();
    setMobileAuthOwner('account-a', 'global');
    const ownerA2 = getMobileAuthOwner();
    const store2 = createDurableOutbox(memoryStorage());
    await store2.activate(ownerA2.accountKey);
    await enqueueChatMessage(
      store2,
      ownerA2.accountKey,
      'group-shared',
      { clientId: 'client-slowmode-sent', text: 'hello A2', mentions: { all: false, botIds: [] } },
      1,
    );

    let resolveSent!: (receipt: { id: string; seq: string; createdAt: string }) => void;
    const sentDelivery = createChatOutboxDelivery({
      store: store2,
      client: {
        syncListState: async () => undefined,
        personalList: { hidden: () => false },
        send: () => new Promise((resolve) => {
          resolveSent = resolve;
        }),
        load: async () => ({ messages: [], snapshot: { cursor: '1', members: [], messages: [] } }),
        me: async () => 'self-a',
        actors: async () => [],
      } as never,
      current: () => isMobileAuthOwnerCurrent(ownerA2),
      canRun: () => true,
      accessLost: async () => undefined,
    });

    const sentRun = sentDelivery.send(true);
    await vi.waitFor(() => {
      expect(typeof resolveSent).toBe('function');
    });

    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('account-b', 'global');
    resolveSent({ id: 'msg-a2', seq: '2', createdAt: new Date().toISOString() });
    await sentRun;

    render(
      <SlowmodeProbe
        groupId="group-shared"
        scope="message"
        intervalSeconds={300}
        onResult={(res) => {
          observed = res;
        }}
      />,
    );
    expect(observed.active).toBe(false);
    expect(observed.remainingMs).toBe(0);
  });

  it('still records SLOWMODE_LIMITED cooldown for the current account without leaking to another account', async () => {
    setMobileAuthOwner('account-a', 'global');
    const ownerA = getMobileAuthOwner();
    const store = createDurableOutbox(memoryStorage());
    await store.activate(ownerA.accountKey);

    await enqueueChatMessage(
      store,
      ownerA.accountKey,
      'group-shared',
      { clientId: 'client-active-limit', text: 'hello A', mentions: { all: false, botIds: [] } },
      1,
    );

    const delivery = createChatOutboxDelivery({
      store,
      client: {
        syncListState: async () => undefined,
        personalList: { hidden: () => false },
        send: async () => {
          throw Object.assign(new Error('SLOWMODE_LIMITED'), {
            status: 429,
            code: 'SLOWMODE_LIMITED',
            details: { scope: 'message', retryAfterMs: 180_000 },
          });
        },
        load: async () => ({ messages: [], snapshot: { cursor: '1', members: [], messages: [] } }),
        me: async () => 'self-a',
        actors: async () => [],
      } as never,
      current: () => isMobileAuthOwnerCurrent(ownerA),
      canRun: () => true,
      accessLost: async () => undefined,
    });

    await delivery.send(true);

    let observed = { remainingMs: -1, remainingSeconds: -1, active: false };
    render(
      <SlowmodeProbe
        groupId="group-shared"
        scope="message"
        intervalSeconds={180}
        onResult={(res) => {
          observed = res;
        }}
      />,
    );
    expect(observed.active).toBe(true);
    expect(observed.remainingMs).toBeGreaterThan(0);

    act(() => {
      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-b', 'global');
    });
    expect(observed.active).toBe(false);
    expect(observed.remainingMs).toBe(0);
  });
});
