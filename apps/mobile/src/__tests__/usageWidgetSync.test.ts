import { describe, expect, it, vi } from 'vitest';
import type { DeviceView } from '@cindy/device-link';
import { DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL } from '@cindy/maker-shared/device-link-contract';

const native = vi.hoisted(() => ({
  readSnapshot: () => null,
  readPinnedDeviceIds: () => ['b'],
  writeSnapshot: vi.fn(() => true),
  clearSnapshot: vi.fn(),
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => native }));

const {
  clearUsageWidgetState,
  readUsageWidgetStore,
  refreshSelectedUsageWidgetStore,
  refreshUsageWidgetStore,
  refreshUsageWidgets,
  usageWidgetStoreForAccount,
  writeUsageWidgetStore,
} = await import('@/widgets/usageWidgetSync');

function device(deviceId: string, patch: Partial<DeviceView> = {}): DeviceView {
  return {
    deviceId, name: deviceId, platform: 'darwin', appVersion: '1', lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: false, ...patch,
  };
}

const snapshot = { version: 1, sources: [], usage: { scope: 'all', days: [], daily: [] }, strings: {} };
const tooOld = Object.assign(new Error('[CHANNEL_NOT_ALLOWED] not allowed'), { code: 'CHANNEL_NOT_ALLOWED' });

describe('refreshUsageWidgetStore', () => {
  it('asks Macs first, skips this phone and remote-off devices, and lists offline computers', async () => {
    const asked: string[] = [];
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      asked.push(deviceId);
      expect(channel).toBe(DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL);
      return { ok: true, snapshot };
    });
    const store = await refreshUsageWidgetStore(null, [
      device('pc', { platform: 'win32' }),
      device('phone', { platform: 'ios', isSelf: true }),
      device('off', { online: false }),
      device('locked', { remoteControlEnabled: false }),
      device('mac'),
    ], invoke as never, [], () => 7);
    expect(asked).toEqual(['mac']);
    expect(store.autoDeviceId).toBe('mac');
    expect(store.computers.map(computer => computer.id)).toEqual(['pc', 'off', 'mac']);
    expect(store.states.mac).toMatchObject({ kind: 'snapshot', deviceName: 'mac', receivedAtMs: 7 });
  });

  it('prefers the computer that answered last, asks pinned ones too, and keeps what went unanswered', async () => {
    const first = await refreshUsageWidgetStore(null, [device('mac'), device('pc', { platform: 'win32' })],
      (async () => ({ ok: true, snapshot })) as never, ['pc'], () => 1);
    const previous = { ...first, autoDeviceId: 'pc' };
    const asked: string[] = [];
    const invoke = vi.fn(async (deviceId: string) => {
      asked.push(deviceId);
      if (deviceId === 'pc') throw new Error('timeout');
      return { ok: true, snapshot };
    });
    const store = await refreshUsageWidgetStore(previous, [device('mac'), device('pc', { platform: 'win32' }), device('mini')],
      invoke as never, ['mini'], () => 2);
    expect(asked).toEqual(['pc', 'mac', 'mini']);
    expect(store.autoDeviceId).toBe('mac');
    expect(store.states.pc).toMatchObject({ kind: 'snapshot', receivedAtMs: 1 });
    expect(store.states.mini).toMatchObject({ kind: 'snapshot', receivedAtMs: 2 });
  });

  it('prompts for an update only when every reachable computer lacks the channel', async () => {
    const allOld = await refreshUsageWidgetStore(null, [device('a'), device('b')], (async () => { throw tooOld; }) as never, [], () => 1);
    expect(allOld.autoDeviceId).toBe('a');
    expect(allOld.states.a).toEqual({ kind: 'update-desktop', receivedAtMs: 1 });

    const mixed = vi.fn()
      .mockRejectedValueOnce(tooOld)
      .mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
    expect((await refreshUsageWidgetStore(null, [device('a'), device('b')], mixed as never)).autoDeviceId).toBeNull();
  });

  it('keeps a downgraded computer\'s snapshot unless a widget is set to it', async () => {
    const kept = { kind: 'snapshot' as const, receivedAtMs: 5, deviceName: 'a', snapshot: snapshot as never };
    const previous = { version: 2 as const, autoDeviceId: 'a', computers: [], states: { a: kept } };
    const answer = () => vi.fn().mockRejectedValueOnce(tooOld).mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
    const auto = await refreshUsageWidgetStore(previous, [device('a'), device('b')], answer() as never, [], () => 9);
    expect(auto.autoDeviceId).toBe('a');
    expect(auto.states.a).toBe(kept);
    const pinned = await refreshUsageWidgetStore(previous, [device('a'), device('b')], answer() as never, ['a'], () => 9);
    expect(pinned.states.a).toEqual({ kind: 'update-desktop', receivedAtMs: 9 });
  });

  it('keeps the reading of a computer that is briefly unreachable, drops one that left the account', async () => {
    const kept = { kind: 'snapshot' as const, receivedAtMs: 5, deviceName: 'mac', snapshot: snapshot as never };
    const previous = { version: 2 as const, autoDeviceId: 'mac', computers: [{ id: 'mac', name: 'mac' }],
      states: { mac: kept, gone: kept } };
    const invoke = vi.fn();
    const store = await refreshUsageWidgetStore(previous,
      [device('mac', { online: false, remoteControlEnabled: false })], invoke as never, [], () => 9);
    expect(invoke).not.toHaveBeenCalled();
    expect(store.autoDeviceId).toBe('mac');
    expect(store.states).toEqual({ mac: kept });
  });
});

it.each(['list', 'peer', 'last-peer'] as const)('discards an expired refresh waiting on %s', async (stage) => {
  native.writeSnapshot.mockClear();
  let resume!: () => void;
  const suspended = new Promise<void>((resolve) => { resume = resolve; });
  let active = true;
  const invoke = vi.fn(async () => { if (stage !== 'list') await suspended; return { ok: true, snapshot }; });
  const latest = { current: {
    readDeviceList: async () => { if (stage === 'list') await suspended; return { devices: stage === 'last-peer' ? [device('a')] : [device('a'), device('b')] }; },
    invoke: invoke as never, accountGeneration: 1, userId: 'account',
  } };
  const pending = refreshUsageWidgets(latest, 1, () => active).catch(() => false);
  await Promise.resolve();
  active = false;
  resume();
  expect(await pending).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(stage === 'list' ? 0 : 1);
  expect(native.writeSnapshot).not.toHaveBeenCalled();
});

it('publishes the automatic reading to the active account only', async () => {
  const { automaticUsageState, readUsageWidgetStore, subscribeUsageWidgetStore, writeUsageWidgetStore } = await import('@/widgets/usageWidgetSync');
  const store = await refreshUsageWidgetStore(null, [device('a'), device('b')],
    (async () => ({ ok: true, snapshot })) as never, ['b']);
  const notify = vi.fn();
  const unsubscribe = subscribeUsageWidgetStore(notify);
  writeUsageWidgetStore({ ...store, accountId: 'owner' });
  expect(notify).toHaveBeenCalledOnce();
  expect(automaticUsageState(readUsageWidgetStore(), 'owner')).toBe(store.states.a);
  expect(automaticUsageState(readUsageWidgetStore(), 'other')).toBeNull();
  expect(automaticUsageState(readUsageWidgetStore())).toBeNull();
  unsubscribe();
});

it('falls back in automaticUsageState to the only remaining enabled computer when autoDeviceId is remote-control-off', async () => {
  const { automaticUsageState } = await import('@/widgets/usageWidgetSync');
  const studioState = { kind: 'snapshot' as const, receivedAtMs: 10, deviceName: 'Studio', snapshot: snapshot as never };
  const laptopState = { kind: 'snapshot' as const, receivedAtMs: 9, deviceName: 'Laptop', snapshot: snapshot as never };
  expect(automaticUsageState({
    version: 2,
    accountId: 'owner',
    autoDeviceId: 'studio',
    remoteControlOff: ['studio'],
    computers: [{ id: 'laptop', name: 'Laptop' }],
    states: { studio: studioState, laptop: laptopState },
  }, 'owner')).toBe(laptopState);
  expect(automaticUsageState({
    version: 2,
    accountId: 'owner',
    autoDeviceId: 'studio',
    remoteControlOff: ['studio'],
    computers: [{ id: 'laptop', name: 'Laptop' }],
    states: { studio: studioState },
  }, 'owner')).toBeNull();
});

describe('usage page computer selection', () => {
  it.each([undefined, 'auto', 'all', { deviceId: 'mac' }] as const)(
    'keeps the last reading through incomplete directories and reconciles verified changes in %j',
    async scope => {
      clearUsageWidgetState();
      const mac = device('mac', { name: 'Studio' });
      const readDeviceList = vi.fn()
        .mockResolvedValueOnce({ devices: [mac], accountDirectory: true })
        .mockResolvedValueOnce({ devices: [], partial: true })
        .mockResolvedValueOnce({ devices: [], stale: true })
        .mockResolvedValueOnce({ devices: [] })
        .mockResolvedValueOnce({ devices: [mac], accountDirectory: true })
        .mockResolvedValueOnce({ devices: [], accountDirectory: true });
      const invoke = vi.fn(async () => ({ ok: true, snapshot }));
      const latest = { current: { readDeviceList, invoke: invoke as never, accountGeneration: 1, userId: 'user' } };
      await refreshUsageWidgets(latest, 1, () => true, { scope: 'auto', nowMs: () => 10 });
      const cached = readUsageWidgetStore();
      expect(cached).toMatchObject({
        autoDeviceId: 'mac', computers: [{ id: 'mac', name: 'Studio' }],
        states: { mac: { kind: 'snapshot', deviceName: 'Studio', receivedAtMs: 10, snapshot } },
      });
      for (let i = 0; i < 3; i++) {
        await refreshUsageWidgets(latest, 1, () => true, { scope });
        expect(readUsageWidgetStore()).toBe(cached);
      }
      expect(invoke).toHaveBeenCalledOnce();
      await refreshUsageWidgets(latest, 1, () => true, { scope, nowMs: () => 20 });
      expect(readUsageWidgetStore()?.states.mac?.receivedAtMs).toBe(20);
      await refreshUsageWidgets(latest, 1, () => true, { scope });
      expect(readUsageWidgetStore()).toEqual({
        version: 2, accountId: 'user', autoDeviceId: null, computers: [], states: {},
      });
      expect(invoke).toHaveBeenCalledTimes(2);
    },
  );

  it('updates listed computers without requesting missing or disabled computers in a partial directory', async () => {
    clearUsageWidgetState();
    const readDeviceList = vi.fn()
      .mockResolvedValueOnce({ devices: [device('mac'), device('pc')], accountDirectory: true })
      .mockResolvedValueOnce({ devices: [device('pc', { remoteControlEnabled: false }), device('new')], partial: true });
    const invoke = vi.fn(async (_id: string) => ({ ok: true, snapshot }));
    const latest = { current: { readDeviceList, invoke: invoke as never, accountGeneration: 1, userId: 'user' } };
    await refreshUsageWidgets(latest, 1, () => true, { scope: 'auto' });
    await refreshUsageWidgets(latest, 1, () => true, { scope: 'all' });
    expect(invoke.mock.calls.map(([id]) => id)).toEqual(['mac', 'pc', 'new']);
    const store = readUsageWidgetStore();
    expect(store?.computers.map(c => c.id).sort()).toEqual(['mac', 'new']);
    expect(store?.autoDeviceId).toBe('mac');
    expect(store?.states.mac?.kind).toBe('snapshot');
    expect(store?.states.new?.kind).toBe('snapshot');
  });

  it('tries the usual automatic computer first, requests only the selected computer and leaves widget pins alone', async () => {
    clearUsageWidgetState();
    const devices = [device('a'), device('b'), device('c', { platform: 'win32' }), device('sleep', { online: false })];
    const calls: string[] = [];
    const latest = { current: {
      readDeviceList: async () => ({ devices }),
      invoke: (async (id: string) => { calls.push(id); return { ok: true, snapshot }; }) as never,
      accountGeneration: 1, userId: 'user',
    } };
    writeUsageWidgetStore({
      version: 2, accountId: 'user', autoDeviceId: 'c', computers: [], states: {},
    });
    await refreshUsageWidgets(latest, 1, () => true, { scope: 'auto' });
    expect(calls.splice(0)).toEqual(['c', 'a', 'b']);
    await refreshUsageWidgets(latest, 1, () => true, { scope: 'auto' });
    expect(calls.splice(0)).toEqual(['c']);
    expect(readUsageWidgetStore()?.computers.map(item => item.id)).toEqual(['a', 'b', 'c', 'sleep']);

    await refreshUsageWidgets(latest, 1, () => true, { scope: { deviceId: 'a' } });
    expect(calls.splice(0)).toEqual(['a']);
    expect(readUsageWidgetStore()?.autoDeviceId).toBe('c');
    expect(readUsageWidgetStore()?.states.a?.kind).toBe('snapshot');
    await refreshUsageWidgets(latest, 1, () => true, { scope: { deviceId: 'sleep' } });
    expect(calls).toEqual([]);
    expect(readUsageWidgetStore()?.states.sleep).toBeUndefined();

    await refreshUsageWidgets(latest, 1, () => true);
    expect(calls.splice(0)).toEqual(['c', 'b']);
    await refreshUsageWidgets(latest, 1, () => true, { scope: 'all' });
    expect(calls.sort()).toEqual(['a', 'b', 'c']);
    expect(readUsageWidgetStore()?.autoDeviceId).toBe('c');
  });

  it('keeps manual results out of automatic selection even when no computer has answered yet', async () => {
    clearUsageWidgetState();
    const calls: string[] = [];
    const latest = { current: {
      readDeviceList: async () => ({ devices: [device('pc', { platform: 'win32' }), device('mac'), device('mini')] }),
      invoke: (async (id: string) => {
        calls.push(id);
        if (id === 'mac') throw tooOld;
        return { ok: true, snapshot };
      }) as never,
      accountGeneration: 1, userId: 'user',
    } };
    await refreshUsageWidgets(latest, 1, () => true, { scope: { deviceId: 'pc' } });
    expect(readUsageWidgetStore()?.autoDeviceId).toBeNull();
    expect(readUsageWidgetStore()?.states.pc?.kind).toBe('snapshot');
    await refreshUsageWidgets(latest, 1, () => true, { scope: 'auto' });
    expect(calls).toEqual(['pc', 'mac', 'mini', 'pc']);
    expect(readUsageWidgetStore()?.autoDeviceId).toBe('mini');
    expect(readUsageWidgetStore()?.states.pc?.kind).toBe('snapshot');
  });
});

describe('refreshSelectedUsageWidgetStore', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it('merges each computer incrementally without head-of-line blocking and caps concurrency', async () => {
    const gates = new Map<string, ReturnType<typeof deferred<{ ok: boolean; snapshot: typeof snapshot }>>>();
    let inFlight = 0;
    let maxInFlight = 0;
    const invoke = vi.fn(async (deviceId: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = deferred<{ ok: boolean; snapshot: typeof snapshot }>();
      gates.set(deviceId, gate);
      try {
        return await gate.promise;
      } finally {
        inFlight -= 1;
      }
    });

    let current = null as ReturnType<typeof readUsageWidgetStore>;
    const emitted: string[][] = [];
    const devices = [
      device('mac-slow', { name: 'Slow Mac' }),
      device('mac-fast', { name: 'Fast Mac' }),
      device('pc-third', { platform: 'win32', name: 'Office PC' }),
    ];

    const running = refreshSelectedUsageWidgetStore(() => current, devices, invoke as never, {
      concurrency: 2,
      nowMs: () => 100,
      onStoreUpdate: (next) => {
        current = next;
        emitted.push(Object.keys(next.states).sort());
      },
    });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    await flushMicrotasks();
    expect(maxInFlight).toBe(2);
    expect([...gates.keys()].sort()).toEqual(['mac-fast', 'mac-slow']);

    gates.get('mac-fast')!.resolve({ ok: true, snapshot });
    await flushMicrotasks();
    expect(current?.states['mac-fast']).toMatchObject({ kind: 'snapshot', deviceName: 'Fast Mac', receivedAtMs: 100 });
    expect(current?.states['mac-slow']).toBeUndefined();
    expect(current?.autoDeviceId).toBe('mac-fast');

    expect(gates.has('pc-third')).toBe(true);
    gates.get('pc-third')!.resolve({ ok: true, snapshot });
    await flushMicrotasks();
    expect(current?.states['pc-third']).toMatchObject({ kind: 'snapshot', deviceName: 'Office PC' });
    expect(current?.autoDeviceId).toBe('mac-fast');

    gates.get('mac-slow')!.resolve({ ok: true, snapshot });
    const finalStore = await running;
    expect(maxInFlight).toBe(2);
    expect(finalStore).toMatchObject({
      version: 2,
      autoDeviceId: 'mac-fast',
      computers: [
        { id: 'mac-slow', name: 'Slow Mac' },
        { id: 'mac-fast', name: 'Fast Mac' },
        { id: 'pc-third', name: 'Office PC' },
      ],
    });
    expect(Object.keys(finalStore!.states).sort()).toEqual(['mac-fast', 'mac-slow', 'pc-third']);
    expect(emitted).toContainEqual(['mac-fast']);
    expect(emitted).toContainEqual(['mac-fast', 'pc-third']);
  });

  it('preserves cached snapshots on failure/offline, marks CHANNEL_NOT_ALLOWED as update-desktop, and keeps v2 contract', async () => {
    const cachedOffline = { kind: 'snapshot' as const, receivedAtMs: 10, deviceName: 'Offline Mac', snapshot: snapshot as never };
    const cachedFlaky = { kind: 'snapshot' as const, receivedAtMs: 20, deviceName: 'Flaky PC', snapshot: snapshot as never };
    let current: NonNullable<ReturnType<typeof readUsageWidgetStore>> = {
      version: 2,
      accountId: 'account-a',
      autoDeviceId: 'offline-mac',
      computers: [
        { id: 'offline-mac', name: 'Offline Mac' },
        { id: 'flaky-pc', name: 'Flaky PC' },
      ],
      states: { 'offline-mac': cachedOffline, 'flaky-pc': cachedFlaky, removed: cachedOffline },
    };

    const invoke = vi.fn(async (deviceId: string) => {
      if (deviceId === 'fresh-mac') return { ok: true, snapshot };
      if (deviceId === 'old-pc') throw tooOld;
      throw new Error('timeout');
    });

    const devices = [
      device('offline-mac', { name: 'Offline Mac', online: false }),
      device('flaky-pc', { name: 'Flaky PC', platform: 'win32' }),
      device('fresh-mac', { name: 'Fresh Mac' }),
      device('old-pc', { name: 'Old PC', platform: 'win32' }),
      device('phone', { platform: 'ios', isSelf: true }),
    ];

    const finalStore = await refreshSelectedUsageWidgetStore(() => current, devices, invoke as never, {
      nowMs: () => 50,
      onStoreUpdate: (next) => { current = next; },
    });

    expect(invoke).not.toHaveBeenCalledWith('offline-mac', expect.anything(), expect.anything());
    expect(finalStore).toEqual({
      version: 2,
      accountId: 'account-a',
      autoDeviceId: 'offline-mac',
      computers: [
        { id: 'offline-mac', name: 'Offline Mac' },
        { id: 'flaky-pc', name: 'Flaky PC' },
        { id: 'fresh-mac', name: 'Fresh Mac' },
        { id: 'old-pc', name: 'Old PC' },
      ],
      states: {
        'offline-mac': cachedOffline,
        'flaky-pc': cachedFlaky,
        'fresh-mac': { kind: 'snapshot', receivedAtMs: 50, deviceName: 'Fresh Mac', snapshot },
        'old-pc': { kind: 'update-desktop', receivedAtMs: 50 },
      },
    });
  });

  it('drops in-flight all-computer responses after account switch or sign-out', async () => {
    clearUsageWidgetState();
    native.writeSnapshot.mockClear();

    let resolvePeer!: (value: { ok: boolean; snapshot: typeof snapshot }) => void;
    const peerPromise = new Promise<{ ok: boolean; snapshot: typeof snapshot }>((res) => { resolvePeer = res; });
    const latest = {
      current: {
        readDeviceList: async () => ({ devices: [device('mac-a', { name: 'Mac A' })] }),
        invoke: vi.fn(async () => peerPromise) as never,
        accountGeneration: 1,
        userId: 'account-a' as string | null,
      },
    };

    const pending = refreshUsageWidgets(latest, 1, () => true, { scope: 'all' });
    await Promise.resolve();
    await Promise.resolve();

    const writesBeforeSwitch = native.writeSnapshot.mock.calls.length;
    clearUsageWidgetState();
    latest.current.accountGeneration = 2;
    latest.current.userId = 'account-b';
    resolvePeer({ ok: true, snapshot });

    expect(await pending).toBe(false);
    expect(native.writeSnapshot.mock.calls.length).toBe(writesBeforeSwitch);
    expect(usageWidgetStoreForAccount(readUsageWidgetStore(), 'account-b')).toBeNull();

    writeUsageWidgetStore({ version: 2, accountId: 'account-b', autoDeviceId: null, computers: [], states: {} });
    expect(usageWidgetStoreForAccount(readUsageWidgetStore(), 'account-b')?.accountId).toBe('account-b');
    expect(usageWidgetStoreForAccount(readUsageWidgetStore(), 'account-a')).toBeNull();
  });

  it('coordinates interleaved automatic and all-computer refreshes without losing or regressing snapshots', async () => {
    clearUsageWidgetState();
    const bridgeGateA = deferred<{ ok: boolean; snapshot: typeof snapshot }>();
    const snapA100 = { ...snapshot, generatedAtMs: 100 };
    const snapA200 = { ...snapshot, generatedAtMs: 200 };
    const snapB200 = { ...snapshot, generatedAtMs: 200 };

    const bridgeLatest = {
      current: {
        readDeviceList: async () => ({ devices: [device('a', { name: 'Mac A' })] }),
        invoke: vi.fn(async () => bridgeGateA.promise) as never,
        accountGeneration: 1,
        userId: 'account-a' as string | null,
      },
    };
    const pageLatest = {
      current: {
        readDeviceList: async () => ({
          devices: [device('a', { name: 'Mac A Renamed' }), device('b', { name: 'Office PC', platform: 'win32' })],
        }),
        invoke: vi.fn(async (deviceId: string) => ({
          ok: true,
          snapshot: deviceId === 'a' ? snapA200 : snapB200,
        })) as never,
        accountGeneration: 1,
        userId: 'account-a' as string | null,
      },
    };

    const bridgeRun = refreshUsageWidgets(bridgeLatest, 1, () => true, { nowMs: () => 100 });
    await Promise.resolve();
    await Promise.resolve();

    expect(await refreshUsageWidgets(pageLatest, 1, () => true, { scope: 'all', nowMs: () => 200 })).toBe(true);
    expect(readUsageWidgetStore()?.states).toMatchObject({
      a: { kind: 'snapshot', receivedAtMs: 200 },
      b: { kind: 'snapshot', receivedAtMs: 200 },
    });

    bridgeGateA.resolve({ ok: true, snapshot: snapA100 });
    await bridgeRun;
    const afterBridge = readUsageWidgetStore();
    expect(afterBridge?.computers).toEqual([
      { id: 'a', name: 'Mac A Renamed' },
      { id: 'b', name: 'Office PC' },
    ]);
    expect(afterBridge?.states.a).toMatchObject({ kind: 'snapshot', receivedAtMs: 200, snapshot: snapA200 });
    expect(afterBridge?.states.b).toMatchObject({ kind: 'snapshot', receivedAtMs: 200, snapshot: snapB200 });

    const slowPageA = deferred<{ ok: boolean; snapshot: typeof snapshot }>();
    const snapA300 = { ...snapshot, generatedAtMs: 300 };
    const snapC260 = { ...snapshot, generatedAtMs: 260 };
    const symmetricPageLatest = {
      current: {
        readDeviceList: async () => ({
          devices: [device('a', { name: 'Mac A Renamed' }), device('c', { name: 'Linux Box', platform: 'linux' })],
        }),
        invoke: vi.fn(async (deviceId: string) => (
          deviceId === 'a' ? slowPageA.promise : { ok: true, snapshot: snapC260 }
        )) as never,
        accountGeneration: 1,
        userId: 'account-a' as string | null,
      },
    };
    const fastBridgeLatest = {
      current: {
        readDeviceList: async () => ({
          devices: [device('a', { name: 'Mac A Renamed' }), device('c', { name: 'Linux Box', platform: 'linux' })],
        }),
        invoke: vi.fn(async (deviceId: string) => {
          expect(deviceId).toBe('a');
          return { ok: true, snapshot: snapA300 };
        }) as never,
        accountGeneration: 1,
        userId: 'account-a' as string | null,
      },
    };

    const slowPageRun = refreshUsageWidgets(symmetricPageLatest, 1, () => true, { scope: 'all', nowMs: () => 260 });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(readUsageWidgetStore()?.states.c).toMatchObject({ kind: 'snapshot', receivedAtMs: 260, snapshot: snapC260 });

    await refreshUsageWidgets(fastBridgeLatest, 1, () => true, { nowMs: () => 300 });
    expect(readUsageWidgetStore()?.states.a).toMatchObject({ kind: 'snapshot', receivedAtMs: 300, snapshot: snapA300 });
    expect(readUsageWidgetStore()?.states.c).toMatchObject({ kind: 'snapshot', receivedAtMs: 260, snapshot: snapC260 });

    slowPageA.resolve({ ok: true, snapshot: snapA200 });
    await slowPageRun;
    expect(readUsageWidgetStore()?.states.a).toMatchObject({ kind: 'snapshot', receivedAtMs: 300, snapshot: snapA300 });
    expect(readUsageWidgetStore()?.states.c).toMatchObject({ kind: 'snapshot', receivedAtMs: 260, snapshot: snapC260 });
  });

  it('re-selects another snapshot computer as autoDeviceId when the current automatic device becomes update-desktop', async () => {
    clearUsageWidgetState();
    writeUsageWidgetStore({
      version: 2,
      accountId: 'account-a',
      autoDeviceId: 'a',
      computers: [
        { id: 'a', name: 'Old Mac A' },
        { id: 'b', name: 'Fresh PC B' },
      ],
      states: {
        a: { kind: 'snapshot', receivedAtMs: 10, deviceName: 'Old Mac A', snapshot: snapshot as never },
      },
    });

    const gateA = deferred<{ ok: boolean; snapshot: typeof snapshot }>();
    const gateB = deferred<{ ok: boolean; snapshot: typeof snapshot }>();
    const latest = {
      current: {
        readDeviceList: async () => ({
          devices: [
            device('a', { name: 'Old Mac A' }),
            device('b', { name: 'Fresh PC B', platform: 'win32' }),
          ],
        }),
        invoke: vi.fn(async (deviceId: string) => (deviceId === 'a' ? gateA.promise : gateB.promise)) as never,
        accountGeneration: 1,
        userId: 'account-a' as string | null,
      },
    };

    const run = refreshUsageWidgets(latest, 1, () => true, { scope: 'all', nowMs: () => 50 });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    gateB.resolve({ ok: true, snapshot });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(readUsageWidgetStore()?.autoDeviceId).toBe('a');

    gateA.reject(tooOld);
    await run;
    const finalStore = readUsageWidgetStore();
    expect(finalStore?.states.a).toEqual({ kind: 'update-desktop', receivedAtMs: 50 });
    expect(finalStore?.states.b).toMatchObject({ kind: 'snapshot', deviceName: 'Fresh PC B', receivedAtMs: 50 });
    expect(finalStore?.autoDeviceId).toBe('b');
  });

  it('does not let an empty partial refresh mask a pending verified removal or a late peer undo it', async () => {
    clearUsageWidgetState();
    const removal = deferred<{ devices: DeviceView[]; accountDirectory: true }>();
    const peer = deferred<{ ok: boolean; snapshot: typeof snapshot }>();
    const readDeviceList = vi.fn()
      .mockResolvedValueOnce({ devices: [device('mac')], accountDirectory: true })
      .mockResolvedValueOnce({ devices: [device('mac')], partial: true })
      .mockReturnValueOnce(removal.promise)
      .mockResolvedValueOnce({ devices: [], partial: true });
    const invoke = vi.fn().mockResolvedValueOnce({ ok: true, snapshot }).mockReturnValueOnce(peer.promise);
    const latest = { current: { readDeviceList, invoke, accountGeneration: 1, userId: 'user' } };
    await refreshUsageWidgets(latest, 1, () => true);
    const pendingPeer = refreshUsageWidgets(latest, 1, () => true, { scope: 'all' });
    const pendingRemoval = refreshUsageWidgets(latest, 1, () => true);
    await refreshUsageWidgets(latest, 1, () => true, { scope: 'auto' });
    expect(readUsageWidgetStore()?.states.mac?.kind).toBe('snapshot');
    removal.resolve({ devices: [], accountDirectory: true });
    await pendingRemoval;
    expect(readUsageWidgetStore()?.states).toEqual({});
    peer.resolve({ ok: true, snapshot });
    await pendingPeer;
    expect(readUsageWidgetStore()?.computers).toEqual([]);
    expect(readUsageWidgetStore()?.states).toEqual({});
  });

  it('applies verified removals around newer partial results without reverting the devices they reported', async () => {
    clearUsageWidgetState();
    const slowPeer = deferred<{ ok: boolean; snapshot: typeof snapshot }>();
    const readDeviceList = vi.fn()
      .mockResolvedValueOnce({ devices: [device('a')], accountDirectory: true })
      .mockResolvedValueOnce({ devices: [device('b')], accountDirectory: true })
      .mockResolvedValueOnce({
        devices: [device('b', { online: false, name: 'Renamed' }), device('c')], partial: true,
      });
    const invoke = vi.fn()
      .mockResolvedValueOnce({ ok: true, snapshot })
      .mockReturnValueOnce(slowPeer.promise)
      .mockResolvedValueOnce({ ok: true, snapshot });
    const latest = { current: { readDeviceList, invoke, accountGeneration: 1, userId: 'user' } };
    await refreshUsageWidgets(latest, 1, () => true);
    const bridge = refreshUsageWidgets(latest, 1, () => true);
    await Promise.resolve();
    await refreshUsageWidgets(latest, 1, () => true, { scope: 'all', nowMs: () => 20 });
    expect(readUsageWidgetStore()?.autoDeviceId).toBe('a');
    slowPeer.reject(new Error('timeout'));
    await bridge;
    const store = readUsageWidgetStore();
    expect(store?.computers).toEqual([{ id: 'b', name: 'Renamed' }, { id: 'c', name: 'c' }]);
    expect(store?.states.a).toBeUndefined();
    expect(store?.states.c?.receivedAtMs).toBe(20);
    expect(store?.autoDeviceId).toBe('c');
  });

  it('preserves a newer roster and snapshots when an earlier readDeviceList resolves late', async () => {
    clearUsageWidgetState();
    const olderDirGate = deferred<{ devices: DeviceView[] }>();
    const snapA100 = { ...snapshot, generatedAtMs: 100 };
    const snapA200 = { ...snapshot, generatedAtMs: 200 };
    const snapB200 = { ...snapshot, generatedAtMs: 200 };

    const olderBridgeLatest = {
      current: {
        readDeviceList: () => olderDirGate.promise,
        invoke: vi.fn(async () => ({ ok: true, snapshot: snapA100 })) as never,
        accountGeneration: 1,
        userId: 'account-a' as string | null,
      },
    };
    const newerPageLatest = {
      current: {
        readDeviceList: async () => ({
          devices: [device('a', { name: 'Mac A' }), device('b', { name: 'Office PC', platform: 'win32' })],
        }),
        invoke: vi.fn(async (deviceId: string) => ({
          ok: true,
          snapshot: deviceId === 'a' ? snapA200 : snapB200,
        })) as never,
        accountGeneration: 1,
        userId: 'account-a' as string | null,
      },
    };

    const olderBridgeRun = refreshUsageWidgets(olderBridgeLatest, 1, () => true, { nowMs: () => 100 });

    expect(await refreshUsageWidgets(newerPageLatest, 1, () => true, { scope: 'all', nowMs: () => 200 })).toBe(true);
    expect(readUsageWidgetStore()?.computers.map(c => c.id)).toEqual(['a', 'b']);

    olderDirGate.resolve({ devices: [device('a', { name: 'Mac A' })] });
    await olderBridgeRun;

    const finalStore = readUsageWidgetStore();
    expect(finalStore?.computers.map(c => c.id)).toEqual(['a', 'b']);
    expect(finalStore?.states.b).toMatchObject({ kind: 'snapshot', receivedAtMs: 200, snapshot: snapB200 });
  });
});
