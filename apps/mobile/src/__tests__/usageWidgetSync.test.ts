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
  refreshAllUsageWidgetComputers,
  refreshAllUsageWidgetStore,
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

// A computer that does not answer keeps its last state; "automatic" sticks to the computer
// that answered last; only "every reachable computer is too old" shows the update prompt.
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

  // Regression (2026-11-22 phone log): right after the phone reconnects, the roster briefly
  // shows the computer as offline and not controllable. That refresh used to drop the kept
  // reading and the automatic choice, so the drawer said there was no quota until the next
  // answer. Minimum input: kept reading for 'mac', roster row { online: false,
  // remoteControlEnabled: false }. Tier: unit, in-process fake invoke.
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

// Production refreshUsageWidgets: late reads cannot write or issue another peer request
// after timeout/account change/new refresh (#11178). Prior coverage only tested peer selection.
// Minimum input: suspend the list, first or last peer; invalidate, resume. Tier: unit; no real waits.
// Measured wall time for this file: 1.31 s.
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

// Both mobile surfaces subscribe to the widget's automatic selection. A pinned
// computer finishing later must not replace it or expose another account's data.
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

// Foreground all-computer refresh: incremental writes prevent a slow or hung computer from
// blocking fast ones, bounded concurrency caps in-flight RPCs, failures keep cached readings,
// CHANNEL_NOT_ALLOWED records update-desktop, and v2 widget store shape remains intact.
describe('refreshAllUsageWidgetStore', () => {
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

    const running = refreshAllUsageWidgetStore(() => current, devices, invoke as never, {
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

    // Two workers start immediately (concurrency=2); third waits until a slot frees.
    await flushMicrotasks();
    expect(maxInFlight).toBe(2);
    expect([...gates.keys()].sort()).toEqual(['mac-fast', 'mac-slow']);

    // Fast Mac answers while Slow Mac is still pending -> UI receives Fast Mac immediately.
    gates.get('mac-fast')!.resolve({ ok: true, snapshot });
    await flushMicrotasks();
    expect(current?.states['mac-fast']).toMatchObject({ kind: 'snapshot', deviceName: 'Fast Mac', receivedAtMs: 100 });
    expect(current?.states['mac-slow']).toBeUndefined();
    expect(current?.autoDeviceId).toBe('mac-fast');

    // Freed slot launches Office PC; it finishes while Slow Mac is still hanging.
    expect(gates.has('pc-third')).toBe(true);
    gates.get('pc-third')!.resolve({ ok: true, snapshot });
    await flushMicrotasks();
    expect(current?.states['pc-third']).toMatchObject({ kind: 'snapshot', deviceName: 'Office PC' });
    expect(current?.autoDeviceId).toBe('mac-fast');

    // Slow Mac finally answers.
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
    // Incremental emissions happened before Slow Mac finished.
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

    const finalStore = await refreshAllUsageWidgetStore(() => current, devices, invoke as never, {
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

    const pending = refreshAllUsageWidgetComputers(latest, 1, () => true);
    await Promise.resolve();
    await Promise.resolve();

    // Initial roster sync wrote account-a's computer list; now switch to account-b before peer resolves.
    const writesBeforeSwitch = native.writeSnapshot.mock.calls.length;
    clearUsageWidgetState();
    latest.current.accountGeneration = 2;
    latest.current.userId = 'account-b';
    resolvePeer({ ok: true, snapshot });

    expect(await pending).toBe(false);
    expect(native.writeSnapshot.mock.calls.length).toBe(writesBeforeSwitch);
    expect(usageWidgetStoreForAccount(readUsageWidgetStore(), 'account-b')).toBeNull();

    // Verify writing account-b store stays isolated from account-a.
    writeUsageWidgetStore({ version: 2, accountId: 'account-b', autoDeviceId: null, computers: [], states: {} });
    expect(usageWidgetStoreForAccount(readUsageWidgetStore(), 'account-b')?.accountId).toBe('account-b');
    expect(usageWidgetStoreForAccount(readUsageWidgetStore(), 'account-a')).toBeNull();
  });

  // Regression (review P1): UsageWidgetBridge (`refreshUsageWidgets`) and UsageScreen
  // (`refreshAllUsageWidgetComputers`) can overlap while online or reconnecting. Neither
  // entry may overwrite a newer per-device reading, drop another computer's snapshot, or
  // roll back a newer computer roster when an older RPC resolves late.
  it('coordinates interleaved refreshUsageWidgets and refreshAllUsageWidgetComputers without losing or regressing snapshots', async () => {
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

    // 1. Bridge starts first with older roster [a] and suspends on RPC a.
    const bridgeRun = refreshUsageWidgets(bridgeLatest, 1, () => true, () => 100);
    await Promise.resolve();
    await Promise.resolve();

    // 2. Usage page runs with newer roster [a, b] and commits a=200, b=200.
    expect(await refreshAllUsageWidgetComputers(pageLatest, 1, () => true, { nowMs: () => 200 })).toBe(true);
    expect(readUsageWidgetStore()?.states).toMatchObject({
      a: { kind: 'snapshot', receivedAtMs: 200 },
      b: { kind: 'snapshot', receivedAtMs: 200 },
    });

    // 3. Bridge's older RPC a resolves late -> must NOT erase b, regress a, or roll back roster.
    bridgeGateA.resolve({ ok: true, snapshot: snapA100 });
    await bridgeRun;
    const afterBridge = readUsageWidgetStore();
    expect(afterBridge?.computers).toEqual([
      { id: 'a', name: 'Mac A Renamed' },
      { id: 'b', name: 'Office PC' },
    ]);
    expect(afterBridge?.states.a).toMatchObject({ kind: 'snapshot', receivedAtMs: 200, snapshot: snapA200 });
    expect(afterBridge?.states.b).toMatchObject({ kind: 'snapshot', receivedAtMs: 200, snapshot: snapB200 });

    // 4. Symmetric race: page starts first with slow a (200) and fast unpinned c (260); Bridge starts
    //    later and finishes faster a (300) without querying unpinned c. Bridge must keep c (260),
    //    and slow page a must not regress a (300).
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

    const slowPageRun = refreshAllUsageWidgetComputers(symmetricPageLatest, 1, () => true, { nowMs: () => 260 });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(readUsageWidgetStore()?.states.c).toMatchObject({ kind: 'snapshot', receivedAtMs: 260, snapshot: snapC260 });

    await refreshUsageWidgets(fastBridgeLatest, 1, () => true, () => 300);
    expect(readUsageWidgetStore()?.states.a).toMatchObject({ kind: 'snapshot', receivedAtMs: 300, snapshot: snapA300 });
    expect(readUsageWidgetStore()?.states.c).toMatchObject({ kind: 'snapshot', receivedAtMs: 260, snapshot: snapC260 });

    slowPageA.resolve({ ok: true, snapshot: snapA200 });
    await slowPageRun;
    expect(readUsageWidgetStore()?.states.a).toMatchObject({ kind: 'snapshot', receivedAtMs: 300, snapshot: snapA300 });
    expect(readUsageWidgetStore()?.states.c).toMatchObject({ kind: 'snapshot', receivedAtMs: 260, snapshot: snapC260 });
  });

  // Regression (review P2): if automatic computer A has a cached snapshot, B answers first with
  // a valid snapshot, and A later returns CHANNEL_NOT_ALLOWED (`update-desktop`), autoDeviceId
  // must immediately re-select B rather than leaving widgets/drawer stuck on A's update prompt.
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

    const run = refreshAllUsageWidgetComputers(latest, 1, () => true, { nowMs: () => 50 });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    // B answers first while A still holds its cached snapshot.
    gateB.resolve({ ok: true, snapshot });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(readUsageWidgetStore()?.autoDeviceId).toBe('a');

    // A later fails with CHANNEL_NOT_ALLOWED -> autoDeviceId must promote B immediately.
    gateA.reject(tooOld);
    await run;
    const finalStore = readUsageWidgetStore();
    expect(finalStore?.states.a).toEqual({ kind: 'update-desktop', receivedAtMs: 50 });
    expect(finalStore?.states.b).toMatchObject({ kind: 'snapshot', deviceName: 'Fresh PC B', receivedAtMs: 50 });
    expect(finalStore?.autoDeviceId).toBe('b');
  });

  // Regression (review P2): roster ordering must be allocated BEFORE awaiting readDeviceList so
  // an older directory read that resolves after a newer refresh committed [a, b] cannot obtain a
  // higher watermark and prune b's freshly fetched snapshot or switcher entry.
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

    // 1. Older bridge starts readDeviceList first and suspends BEFORE resolving the directory.
    const olderBridgeRun = refreshUsageWidgets(olderBridgeLatest, 1, () => true, () => 100);

    // 2. Newer UsageScreen refresh runs and commits [a, b] with a=200, b=200.
    expect(await refreshAllUsageWidgetComputers(newerPageLatest, 1, () => true, { nowMs: () => 200 })).toBe(true);
    expect(readUsageWidgetStore()?.computers.map(c => c.id)).toEqual(['a', 'b']);

    // 3. Older bridge's directory read resolves late with only [a] -> must NOT prune b or overwrite computers.
    olderDirGate.resolve({ devices: [device('a', { name: 'Mac A' })] });
    await olderBridgeRun;

    const finalStore = readUsageWidgetStore();
    expect(finalStore?.computers.map(c => c.id)).toEqual(['a', 'b']);
    expect(finalStore?.states.b).toMatchObject({ kind: 'snapshot', receivedAtMs: 200, snapshot: snapB200 });
  });
});
