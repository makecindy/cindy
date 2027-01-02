import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { beginOutboxBackgroundSend, endOutboxBackgroundSend, hasOutboxBackgroundSend } from '@/session/outboxBackgroundSend';

type HeadlessTaskFactory = () => (data: { id: number }) => Promise<void>;

const moduleFixtures = vi.hoisted(() => ({
  native: {
    begin: vi.fn(async () => ({ id: 4, remainingMs: 20_000 })),
    end: vi.fn(async (_id: number): Promise<void> => {}),
    waitUntilEnded: vi.fn(async (_id: number): Promise<void> => {}),
  },
  registeredKey: null as string | null,
  registeredTask: null as HeadlessTaskFactory | null,
}));

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: vi.fn(() => moduleFixtures.native),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppRegistry: {
    registerHeadlessTask: vi.fn((key: string, task: HeadlessTaskFactory) => {
      moduleFixtures.registeredKey = key;
      moduleFixtures.registeredTask = task;
    }),
  },
}));

import {
  beginBackgroundWork,
  createBackgroundWorkAdapter,
  type NativeBackgroundWork,
  type NativeForegroundState,
} from '@/notifications/backgroundWork';

interface MockNativeModule extends NativeBackgroundWork {
  begin: ReturnType<typeof vi.fn<() => Promise<{ id: number; remainingMs: number }>>>;
  end: ReturnType<typeof vi.fn<(id: number) => Promise<void>>>;
  waitUntilEnded?: ReturnType<typeof vi.fn<(id: number) => Promise<void>>>;
  getForegroundState?: ReturnType<typeof vi.fn<() => Promise<NativeForegroundState>>>;
}

function createTestAdapter(options: {
  platform: 'android' | 'ios';
  native: MockNativeModule | null;
}) {
  let registeredKey: string | null = null;
  let registeredTask: HeadlessTaskFactory | null = null;
  const registerHeadlessTask = vi.fn((key: string, task: HeadlessTaskFactory) => {
    registeredKey = key;
    registeredTask = task;
  });
  const adapter = createBackgroundWorkAdapter({
    platform: options.platform,
    native: options.native,
    registerHeadlessTask,
  });
  return {
    beginBackgroundWork: adapter.beginBackgroundWork,
    beginExpiringBackgroundWork: adapter.beginExpiringBackgroundWork,
    supportsExpiringBackgroundWork: adapter.supportsExpiringBackgroundWork,
    getNativeForegroundState: adapter.getNativeForegroundState,
    registerHeadlessTask,
    getRegisteredHeadlessTask: () => ({ key: registeredKey, task: registeredTask }),
  };
}

afterEach(() => {
  moduleFixtures.native.begin.mockReset().mockResolvedValue({ id: 4, remainingMs: 20_000 });
  moduleFixtures.native.end.mockReset().mockResolvedValue(undefined);
  moduleFixtures.native.waitUntilEnded.mockReset().mockResolvedValue(undefined);
  vi.useRealTimers();
});

describe('backgroundWork native adapter', () => {
  it('registers the Android headless task on module load and keeps it pending until native release', async () => {
    expect(moduleFixtures.registeredKey).toBe('CindyBackgroundWork');
    expect(moduleFixtures.registeredTask).toBeTypeOf('function');

    let finish!: () => void;
    moduleFixtures.native.waitUntilEnded.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));

    const settled = vi.fn();
    const run = moduleFixtures.registeredTask!()({ id: 4 }).then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(moduleFixtures.native.waitUntilEnded).toHaveBeenCalledExactlyOnceWith(4);

    finish();
    await run;
    expect(settled).toHaveBeenCalledOnce();

    const work = await beginBackgroundWork(20_000);
    expect(work.budgetMs).toBe(20_000);
    work.end();
    expect(moduleFixtures.native.end).toHaveBeenCalledExactlyOnceWith(4);
  });

  it('uses the full Android native lease up to maxMs and ends overlapping leases independently', async () => {
    const native: MockNativeModule = {
      begin: vi.fn<() => Promise<{ id: number; remainingMs: number }>>()
        .mockResolvedValueOnce({ id: 1, remainingMs: 20_000 })
        .mockResolvedValueOnce({ id: 2, remainingMs: 20_000 }),
      end: vi.fn(async () => undefined),
      waitUntilEnded: vi.fn(async () => undefined),
    };

    const adapter = createTestAdapter({ platform: 'android', native });
    const first = await adapter.beginBackgroundWork(20_000);
    const second = await adapter.beginBackgroundWork(8_000);
    expect(first.budgetMs).toBe(20_000);
    expect(second.budgetMs).toBe(8_000);

    first.end();
    first.end();
    expect(native.end).toHaveBeenCalledExactlyOnceWith(1);

    second.end();
    expect(native.end.mock.calls).toEqual([[1], [2]]);
  });

  it.each([
    ['missing native module (old Android binary)', null],
    ['denied native lease (id=0)', {
      begin: vi.fn(async () => ({ id: 0, remainingMs: 0 })),
      end: vi.fn(async () => undefined),
      waitUntilEnded: vi.fn(async () => undefined),
    }],
    ['rejected native begin', {
      begin: vi.fn(async () => { throw new Error('service restricted'); }),
      end: vi.fn(async () => undefined),
      waitUntilEnded: vi.fn(async () => undefined),
    }],
  ] as const)('falls back cleanly to the short ungranted budget on Android when %s', async (_label, native) => {
    const adapter = createTestAdapter({ platform: 'android', native });
    if (!native) {
      expect(adapter.registerHeadlessTask).not.toHaveBeenCalled();
    }

    const work = await adapter.beginBackgroundWork(20_000);
    expect(work.budgetMs).toBe(8_000);
    work.end();
    if (native) {
      expect(native.end).not.toHaveBeenCalled();
    }
  });

  it('preserves iOS safety margin and skips Android headless task registration on iOS', async () => {
    const native: MockNativeModule = {
      begin: vi.fn<() => Promise<{ id: number; remainingMs: number }>>()
        .mockResolvedValueOnce({ id: 9, remainingMs: 20_000 })
        .mockResolvedValueOnce({ id: 10, remainingMs: -1 }),
      end: vi.fn(async () => undefined),
    };

    const adapter = createTestAdapter({ platform: 'ios', native });
    expect(adapter.registerHeadlessTask).not.toHaveBeenCalled();

    const bounded = await adapter.beginBackgroundWork(25_000);
    expect(bounded.budgetMs).toBe(17_000);
    bounded.end();

    const foreground = await adapter.beginBackgroundWork(25_000);
    expect(foreground.budgetMs).toBe(25_000);
    foreground.end();
    expect(native.end.mock.calls).toEqual([[9], [10]]);
  });

  it('releases an outbox background send immediately when the iOS grant has no remaining budget', async () => {
    vi.useFakeTimers();
    const native: MockNativeModule = {
      begin: vi.fn(async () => ({ id: 12, remainingMs: 1_500 })),
      end: vi.fn(async () => undefined),
    };
    const adapter = createTestAdapter({ platform: 'ios', native });
    const release = vi.fn();
    const record = {
      accountId: 'alice:cn',
      deviceId: 'desktop',
      state: 'queued',
      uploads: [],
      item: { sessionId: 'session-1', clientId: 'client-1', attachmentSlots: [] },
    } as unknown as DurableOutboxRecord;

    beginOutboxBackgroundSend(record, () => release, adapter.beginBackgroundWork);
    await vi.advanceTimersByTimeAsync(0);
    expect(hasOutboxBackgroundSend(record)).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(native.end).toHaveBeenCalledExactlyOnceWith(12);
  });

  it('releases a late Android native grant when outbox background send already finished', async () => {
    vi.useFakeTimers();
    let grant!: (value: { id: number; remainingMs: number }) => void;
    const native: MockNativeModule = {
      begin: vi.fn(() => new Promise<{ id: number; remainingMs: number }>((resolve) => { grant = resolve; })),
      end: vi.fn(async () => undefined),
      waitUntilEnded: vi.fn(async () => undefined),
    };

    const adapter = createTestAdapter({ platform: 'android', native });
    const release = vi.fn();
    const record = {
      accountId: 'alice:cn',
      deviceId: 'desktop',
      state: 'queued',
      uploads: [],
      item: { sessionId: 'session-1', clientId: 'client-1', attachmentSlots: [] },
    } as unknown as DurableOutboxRecord;

    beginOutboxBackgroundSend(record, () => release, adapter.beginBackgroundWork);
    endOutboxBackgroundSend(record);
    expect(release).toHaveBeenCalledOnce();

    grant({ id: 11, remainingMs: 20_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(native.end).toHaveBeenCalledExactlyOnceWith(11);
  });

  it('reads UIKit foreground state on iOS and gracefully degrades on Android and old iOS binaries', async () => {
    const snapshot: NativeForegroundState = {
      appState: 'background',
      windowSceneState: 'foregroundActive',
      hasVisibleWindow: true,
      hasKeyWindow: true,
    };
    const iosWithProbe = createTestAdapter({
      platform: 'ios',
      native: {
        begin: vi.fn(async () => ({ id: 1, remainingMs: -1 })),
        end: vi.fn(async () => undefined),
        getForegroundState: vi.fn(async () => snapshot),
      },
    });
    expect(await iosWithProbe.getNativeForegroundState()).toEqual(snapshot);

    const oldIosBinary = createTestAdapter({
      platform: 'ios',
      native: {
        begin: vi.fn(async () => ({ id: 1, remainingMs: -1 })),
        end: vi.fn(async () => undefined),
      },
    });
    expect(await oldIosBinary.getNativeForegroundState()).toBeNull();

    const rejectedProbe = createTestAdapter({
      platform: 'ios',
      native: {
        begin: vi.fn(async () => ({ id: 1, remainingMs: -1 })),
        end: vi.fn(async () => undefined),
        getForegroundState: vi.fn(async () => { throw new Error('bridge unavailable'); }),
      },
    });
    expect(await rejectedProbe.getNativeForegroundState()).toBeNull();

    const androidAdapter = createTestAdapter({
      platform: 'android',
      native: {
        begin: vi.fn(async () => ({ id: 1, remainingMs: 20_000 })),
        end: vi.fn(async () => undefined),
        getForegroundState: vi.fn(async () => snapshot),
      },
    });
    expect(await androidAdapter.getNativeForegroundState()).toBeNull();
  });

  it('enables expiring background work only on iOS binaries that expose beginExpiring and event listeners', async () => {
    const remove = vi.fn();
    const listenerHolder: { current?: (event: { id: number }) => void } = {};
    const iosNative: MockNativeModule = {
      begin: vi.fn(async () => ({ id: 1, remainingMs: -1 })),
      beginExpiring: vi.fn(async () => ({ id: 21, remainingMs: 16_000 })),
      end: vi.fn(async () => undefined),
      addListener: vi.fn((_eventName: 'onTaskExpiring', listener: (event: { id: number }) => void) => {
        listenerHolder.current = listener;
        return { remove };
      }),
    };
    const iosAdapter = createTestAdapter({ platform: 'ios', native: iosNative });
    expect(iosAdapter.supportsExpiringBackgroundWork()).toBe(true);

    const onExpiring = vi.fn();
    const lease = await iosAdapter.beginExpiringBackgroundWork(13_000, {
      name: 'cindy.connection-keepalive',
      onExpiring,
    });
    expect(iosNative.beginExpiring).toHaveBeenCalledExactlyOnceWith('cindy.connection-keepalive');
    expect(lease.granted).toBe(true);
    expect(lease.budgetMs).toBe(13_000);

    listenerHolder.current?.({ id: 999 });
    expect(onExpiring).not.toHaveBeenCalled();

    listenerHolder.current?.({ id: 21 });
    expect(onExpiring).toHaveBeenCalledOnce();
    expect(iosNative.end).toHaveBeenCalledExactlyOnceWith(21);
    expect(remove).toHaveBeenCalledOnce();

    lease.end();
    expect(iosNative.end).toHaveBeenCalledExactlyOnceWith(21);

    const oldIosAdapter = createTestAdapter({
      platform: 'ios',
      native: {
        begin: vi.fn(async () => ({ id: 1, remainingMs: -1 })),
        end: vi.fn(async () => undefined),
      },
    });
    expect(oldIosAdapter.supportsExpiringBackgroundWork()).toBe(false);
    expect(await oldIosAdapter.beginExpiringBackgroundWork(13_000)).toEqual(
      expect.objectContaining({ granted: false, budgetMs: 0 }),
    );

    const androidAdapter = createTestAdapter({
      platform: 'android',
      native: {
        begin: vi.fn(async () => ({ id: 1, remainingMs: 20_000 })),
        beginExpiring: vi.fn(async () => ({ id: 22, remainingMs: 20_000 })),
        end: vi.fn(async () => undefined),
        addListener: vi.fn(() => ({ remove: vi.fn() })),
      },
    });
    expect(androidAdapter.supportsExpiringBackgroundWork()).toBe(false);
    expect(await androidAdapter.beginExpiringBackgroundWork(13_000)).toEqual(
      expect.objectContaining({ granted: false, budgetMs: 0 }),
    );
  });

  it('immediately ends and rejects an iOS expiring grant whose remaining time falls within the safety margin', async () => {
    const remove = vi.fn();
    const iosNative: MockNativeModule = {
      begin: vi.fn(async () => ({ id: 1, remainingMs: -1 })),
      beginExpiring: vi.fn(async () => ({ id: 31, remainingMs: 2_500 })),
      end: vi.fn(async () => undefined),
      addListener: vi.fn(() => ({ remove })),
    };
    const iosAdapter = createTestAdapter({ platform: 'ios', native: iosNative });
    const lease = await iosAdapter.beginExpiringBackgroundWork(13_000, {
      name: 'cindy.connection-keepalive',
    });
    expect(lease.granted).toBe(false);
    expect(lease.budgetMs).toBe(0);
    expect(iosNative.end).toHaveBeenCalledExactlyOnceWith(31);
    expect(iosNative.addListener).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
  });

  it('subscribes onTaskExpiring before calling beginExpiring and handles an expiration event emitted before beginExpiring resolves', async () => {
    const remove = vi.fn();
    const callOrder: string[] = [];
    const listenerHolder: { current?: (event: { id: number }) => void } = {};
    const iosNative: MockNativeModule = {
      begin: vi.fn(async () => ({ id: 1, remainingMs: -1 })),
      beginExpiring: vi.fn(async () => {
        callOrder.push('beginExpiring');
        listenerHolder.current?.({ id: 44 });
        return { id: 44, remainingMs: 16_000 };
      }),
      end: vi.fn(async () => undefined),
      addListener: vi.fn((_eventName: 'onTaskExpiring', listener: (event: { id: number }) => void) => {
        callOrder.push('addListener');
        listenerHolder.current = listener;
        return { remove };
      }),
    };
    const iosAdapter = createTestAdapter({ platform: 'ios', native: iosNative });
    const onExpiring = vi.fn();
    const lease = await iosAdapter.beginExpiringBackgroundWork(13_000, {
      name: 'cindy.connection-keepalive',
      onExpiring,
    });
    expect(callOrder).toEqual(['addListener', 'beginExpiring']);
    expect(lease.granted).toBe(false);
    expect(onExpiring).toHaveBeenCalledOnce();
    expect(iosNative.end).toHaveBeenCalledExactlyOnceWith(44);
    expect(remove).toHaveBeenCalledOnce();
  });
});
