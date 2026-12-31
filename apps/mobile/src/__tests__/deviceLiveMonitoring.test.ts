import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  MACHINE_STATUS_CHANNEL,
  PEER_APP_UPDATE_CHANNEL,
  PEER_APP_UPDATE_VERSION,
  type MachineStatus,
} from '@cindy/device-link';
import { __testing as authOwnerTesting, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  formatBytesCompact,
  formatDeviceListHighLoadAlert,
  formatDeviceListLiveHeadline,
  formatDeviceListLiveMetrics,
  isHighLoadPercent,
  memoryUsageStats,
  resolveLiveDeviceBusy,
} from '@/device-link/machineStatusPresentation';
import {
  MACHINE_STATUS_COOLDOWN_MS,
  machineStatusStore,
  probeMachineStatus,
  probeMachineStatuses,
} from '@/device-link/machineStatusStore';
import { probeDeviceListLive } from '@/device-link/deviceListLiveProbe';
import {
  PEER_UPDATE_PROBE_COOLDOWN_MS,
  canProbeMobilePeerUpdate,
  isNonDevAppVersion,
  peerAppUpdateStore,
  probeMobilePeerUpdate,
  saveMobilePeerUpdatePolicy,
  startMobilePeerUpdate,
  suspendMobilePeerUpdateVerification,
  syncMobilePeerUpdateVersion,
  type PeerAppUpdateInvoker,
} from '@/device-link/peerAppUpdateStore';

const GB = 1024 ** 3;

const sampleStatus: MachineStatus = {
  capturedAt: '2026-11-30T12:00:00.000Z',
  cpu: { logicalCores: 16, busyPercent: 42.4, loadAverage1m: 2.1 },
  memory: { totalBytes: 32 * GB, availableBytes: 18 * GB },
  disk: { freeBytes: 120 * GB, totalBytes: 512 * GB },
  idleSeconds: 300,
  onBattery: true,
  runningTasks: 2,
};

beforeEach(() => {
  authOwnerTesting.reset();
  setMobileAuthOwner('account-a');
  machineStatusStore.resetForTests();
  peerAppUpdateStore.resetForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let leaving = false;

describe('machineStatusStore', () => {
  it('probes via background invoke, caches within cooldown, and classifies CHANNEL_NOT_ALLOWED as update-required', async () => {
    let clock = 10_000;
    const invoke = vi.fn().mockResolvedValueOnce(sampleStatus);

    const first = await probeMachineStatus(invoke, 'mac-1', { now: () => clock });
    expect(first).toEqual({ kind: 'ready', status: sampleStatus, fetchedAt: 10_000 });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('mac-1', MACHINE_STATUS_CHANNEL, [], {
      background: true,
      noResultCache: true,
    });

    clock += MACHINE_STATUS_COOLDOWN_MS - 1;
    const cached = await probeMachineStatus(invoke, 'mac-1', { now: () => clock });
    expect(cached).toEqual(first);
    expect(invoke).toHaveBeenCalledTimes(1);

    const oldInvoke = vi.fn().mockRejectedValueOnce(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'blocked'));
    const oldEntry = await probeMachineStatus(oldInvoke, 'old-mac', { now: () => clock });
    expect(oldEntry.kind).toBe('update-required');
  });

  it('bounds multi-computer fan-out concurrency and clears state on account switch', async () => {
    let active = 0;
    let peak = 0;
    const invoke = vi.fn(async <T = unknown>(): Promise<T> => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return sampleStatus as T;
    });

    await probeMachineStatuses(invoke as unknown as Parameters<typeof probeMachineStatuses>[0], ['d1', 'd2', 'd3', 'd4', 'd5', 'd6']);
    expect(peak).toBeLessThanOrEqual(4);
    expect(machineStatusStore.getSnapshot().entries.size).toBe(6);

    setMobileAuthOwner('account-b');
    expect(machineStatusStore.getSnapshot().entries.size).toBe(0);
  });

  it.each([
    ['leaves the screen', () => { leaving = true; }],
    ['switches account', () => { setMobileAuthOwner('account-b'); }],
  ])('stops claiming remaining devices when the user %s mid-batch', async (_label, interrupt) => {
    leaving = false;
    const releases: (() => void)[] = [];
    const invoke = vi.fn(<T = unknown>() => new Promise<T>((resolve) => {
      releases.push(() => resolve(sampleStatus as T));
    }));

    const batch = probeMachineStatuses(
      invoke as unknown as Parameters<typeof probeMachineStatuses>[0],
      ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'],
      { shouldContinue: () => !leaving },
    );
    expect(invoke).toHaveBeenCalledTimes(4);
    interrupt();
    for (const release of releases) release();
    await batch;
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('keeps the status and update batches of one list pass under one shared 4-request cap', async () => {
    let active = 0;
    let peak = 0;
    const invoke = vi.fn(async <T = unknown>(_deviceId: string, channel: string): Promise<T> => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active -= 1;
      return (channel === MACHINE_STATUS_CHANNEL
        ? sampleStatus
        : { version: PEER_APP_UPDATE_VERSION, state: 'up-to-date', currentVersion: '2.3.1' }) as T;
    });
    const ids = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'];

    await probeDeviceListLive(
      invoke as unknown as Parameters<typeof probeDeviceListLive>[0],
      ids,
      ids.map((deviceId) => ({ deviceId, observedVersion: '2.3.1' })),
    );
    expect(invoke).toHaveBeenCalledTimes(12);
    expect(peak).toBeLessThanOrEqual(4);
  });
});

describe('peerAppUpdateStore', () => {
  it('filters dev/mobile/uncontrollable devices before probing', () => {
    expect(isNonDevAppVersion('2.3.1')).toBe(true);
    expect(isNonDevAppVersion('2.3.1-beta.1')).toBe(true);
    expect(isNonDevAppVersion('0.0.0-visual-mock')).toBe(false);
    expect(isNonDevAppVersion('2.3.1-dev.1')).toBe(false);
    expect(isNonDevAppVersion(undefined)).toBe(false);

    const base = {
      app: 'cindy',
      appVersion: '2.3.1',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      isSelf: false,
    };
    expect(canProbeMobilePeerUpdate(base, true)).toBe(true);
    expect(canProbeMobilePeerUpdate({ ...base, platform: 'ios' }, true)).toBe(false);
    expect(canProbeMobilePeerUpdate({ ...base, platform: 'harmonyos' }, true)).toBe(false);
    expect(canProbeMobilePeerUpdate({ ...base, appVersion: '0.0.0-dev' }, true)).toBe(false);
    expect(canProbeMobilePeerUpdate(base, false)).toBe(false);
  });

  it('probes, triggers install, watches downloading -> relaunching, and rechecks after disconnect even when the directory reports the intended version', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn()
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.3.1',
        targetVersion: '2.4.0',
        busy: true,
        platform: 'darwin',
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        accepted: true,
        state: 'downloading',
        targetVersion: '2.4.0',
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'relaunching',
        currentVersion: '2.3.1',
        targetVersion: '2.4.0',
      })
      .mockRejectedValueOnce(new DeviceLinkError('DEVICE_OFFLINE', 'restarting'))
      .mockResolvedValueOnce({ version: 1, state: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', channelChecked: true });

    const probed = await probeMobilePeerUpdate(invoke, 'mac-1');
    expect(probed).toEqual({
      kind: 'available',
      currentVersion: '2.3.1',
      targetVersion: '2.4.0',
      busy: true,
      platform: 'darwin',
      ready: false,
    });

    const started = await startMobilePeerUpdate(invoke, 'mac-1', '2.4.0', '2.3.1');
    expect(started).toEqual({ ok: true, state: 'downloading', targetVersion: '2.4.0' });
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-1')).toEqual({
      kind: 'updating',
      phase: 'downloading',
      currentVersion: '2.3.1',
      targetVersion: '2.4.0',
    });

    await vi.advanceTimersByTimeAsync(3_000);
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-1')).toMatchObject({
      kind: 'updating',
      phase: 'relaunching',
    });

    await vi.advanceTimersByTimeAsync(4_000);
    expect(vi.getTimerCount()).toBe(0);

    syncMobilePeerUpdateVersion('mac-1', '2.4.0');
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-1')).toEqual({
      kind: 'unavailable', reason: 'DEVICE_OFFLINE',
    });
    expect(await probeMobilePeerUpdate(invoke, 'mac-1', {
      force: true, observedVersion: '2.4.0', now: () => 50_000,
    })).toMatchObject({
      kind: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', verifiedAt: 50_000,
    });
    expect(invoke).toHaveBeenLastCalledWith(
      'mac-1', PEER_APP_UPDATE_CHANNEL, [{ action: 'status', forceRefresh: true }],
      { background: true, noResultCache: true },
    );
  });

  it('hides update UI on CHANNEL_NOT_ALLOWED and reports version-changed / busy error codes', async () => {
    const oldInvoke = vi.fn().mockRejectedValueOnce(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'not allowed'));
    expect(await probeMobilePeerUpdate(oldInvoke, 'old-mac')).toEqual({ kind: 'unsupported' });

    const errorInvoke = vi.fn()
      .mockRejectedValueOnce(new Error('[PEER_APP_UPDATE_BUSY] already updating'))
      .mockRejectedValueOnce(new Error('[PEER_APP_UPDATE_VERSION_CHANGED] changed'))
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.3.1',
        targetVersion: '2.4.1',
      });

    expect(await startMobilePeerUpdate(errorInvoke, 'mac-2', '2.4.0', '2.3.1')).toEqual({
      ok: false,
      code: 'PEER_APP_UPDATE_BUSY',
    });
    expect(await startMobilePeerUpdate(errorInvoke, 'mac-2', '2.4.0', '2.3.1')).toEqual({
      ok: false,
      code: 'PEER_APP_UPDATE_VERSION_CHANGED',
    });
    expect(errorInvoke).toHaveBeenCalledWith(
      'mac-2',
      PEER_APP_UPDATE_CHANNEL,
      [{ action: 'status', forceRefresh: true }],
      { background: true, noResultCache: true },
    );
  });

  it('fences an in-flight probe started for an older reported version', async () => {
    const releases: ((value: unknown) => void)[] = [];
    const invoke = vi.fn(() => new Promise((resolve) => { releases.push(resolve); }));
    const call = invoke as unknown as Parameters<typeof probeMobilePeerUpdate>[0];

    const stale = probeMobilePeerUpdate(call, 'mac-7', { observedVersion: '2.3.1' });
    const fresh = probeMobilePeerUpdate(call, 'mac-7', { observedVersion: '2.5.0' });
    expect(invoke).toHaveBeenCalledTimes(2);

    releases[1]?.({ version: PEER_APP_UPDATE_VERSION, state: 'up-to-date', currentVersion: '2.5.0' });
    await fresh;
    releases[0]?.({
      version: PEER_APP_UPDATE_VERSION, state: 'available', currentVersion: '2.3.1', targetVersion: '2.4.0',
    });
    await stale;
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-7')).toEqual({ kind: 'up-to-date', currentVersion: '2.5.0' });
  });

  it('drops a stalled update once the bounded watcher runs out and lets the next probe rediscover it', async () => {
    vi.useFakeTimers();
    const stalled = {
      version: PEER_APP_UPDATE_VERSION, state: 'downloading', currentVersion: '2.3.1', targetVersion: '2.4.0',
    };
    const invoke = vi.fn()
      .mockResolvedValueOnce({ version: PEER_APP_UPDATE_VERSION, accepted: true, state: 'downloading', targetVersion: '2.4.0' });
    for (let i = 0; i < 60; i += 1) invoke.mockResolvedValueOnce(stalled);
    invoke.mockResolvedValueOnce({
      version: PEER_APP_UPDATE_VERSION, state: 'available', currentVersion: '2.3.1', targetVersion: '2.4.0',
    });

    await startMobilePeerUpdate(invoke, 'mac-6', '2.4.0', '2.3.1');
    await vi.advanceTimersByTimeAsync(60 * 3_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-6')).toEqual({
      kind: 'unavailable', reason: 'restart_unverified',
    });

    expect(await probeMobilePeerUpdate(invoke, 'mac-6')).toMatchObject({ kind: 'available', targetVersion: '2.4.0' });
    expect(invoke).toHaveBeenCalledTimes(62);
  });

  it('keeps tracking an update it did not start and exposes a terminal download failure', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn()
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'downloading',
        currentVersion: '2.3.1',
        targetVersion: '2.4.0',
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.3.1',
        targetVersion: '2.4.0',
        lastErrorCode: 'PEER_APP_UPDATE_DOWNLOAD_FAILED',
      });

    expect(await probeMobilePeerUpdate(invoke, 'mac-3')).toMatchObject({ kind: 'updating', phase: 'downloading' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-3')).toMatchObject({
      kind: 'unavailable', reason: 'PEER_APP_UPDATE_DOWNLOAD_FAILED',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops a stale cached update when the device reports a different version and re-probes at once', async () => {
    let clock = 50_000;
    const invoke = vi.fn()
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION, state: 'available', currentVersion: '2.3.1', targetVersion: '2.4.0',
      })
      .mockResolvedValueOnce({ version: PEER_APP_UPDATE_VERSION, state: 'up-to-date', currentVersion: '2.5.0' });

    await probeMobilePeerUpdate(invoke, 'mac-5', { now: () => clock });
    syncMobilePeerUpdateVersion('mac-5', '2.3.1');
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-5')).toMatchObject({ kind: 'available' });

    clock += 1_000;
    expect(await probeMobilePeerUpdate(invoke, 'mac-5', { observedVersion: '2.5.0', now: () => clock })).toEqual({
      kind: 'up-to-date',
      currentVersion: '2.5.0',
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('surfaces a terminal failed status reported through errorCode', async () => {
    vi.useFakeTimers();
    const onBackgroundError = vi.fn();
    const invoke = vi.fn()
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        accepted: true,
        state: 'downloading',
        targetVersion: '2.4.0',
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'failed',
        currentVersion: '2.3.1',
        errorCode: 'PEER_APP_UPDATE_DOWNLOAD_FAILED',
      });

    await startMobilePeerUpdate(invoke, 'mac-4', '2.4.0', '2.3.1', onBackgroundError);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onBackgroundError).toHaveBeenCalledExactlyOnceWith('PEER_APP_UPDATE_DOWNLOAD_FAILED');
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-4')).toEqual({
      kind: 'unavailable', reason: 'PEER_APP_UPDATE_DOWNLOAD_FAILED', currentVersion: '2.3.1',
    });
  });

  it('keeps a fresh channel result when the directory keeps reporting the pre-restart version', async () => {
    const invoke = vi.fn().mockResolvedValueOnce({
      version: 1, state: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', channelChecked: true,
    });
    await probeMobilePeerUpdate(invoke, 'mac-directory', { force: true, observedVersion: '2.3.1', now: () => 50_000 });
    syncMobilePeerUpdateVersion('mac-directory', '2.3.1');
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-directory')).toMatchObject({
      kind: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', verifiedAt: 50_000,
    });
  });

  it('checks the channel again when an in-progress update first returns a cached terminal status', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn()
      .mockResolvedValueOnce({ version: 1, accepted: true, state: 'relaunching', targetVersion: '2.4.0' })
      .mockResolvedValueOnce({ version: 1, state: 'up-to-date', currentVersion: '2.4.0' })
      .mockResolvedValueOnce({ version: 1, state: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', channelChecked: true });

    await startMobilePeerUpdate(invoke, 'mac-channel', '2.4.0', '2.3.1');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-channel')).toMatchObject({
      kind: 'available', currentVersion: '2.4.0', targetVersion: '2.5.0', verifiedAt: Date.now(),
    });
    expect(invoke.mock.calls.map((call) => call[2])).toEqual([
      [{ action: 'install', expectedVersion: '2.4.0' }],
      [{ action: 'status' }],
      [{ action: 'status', forceRefresh: true }],
    ]);
  });

  it('keeps the old desktop running version and staged package without claiming a current channel result', async () => {
    const invoke = vi.fn()
      .mockResolvedValueOnce({ version: 1, state: 'ready', currentVersion: '2.3.1', targetVersion: '2.4.0' })
      .mockResolvedValueOnce({ version: 1, state: 'up-to-date', currentVersion: '2.4.0' })
      .mockResolvedValueOnce({ version: 1, state: 'up-to-date', currentVersion: '2.4.0', channelChecked: true });

    expect(await probeMobilePeerUpdate(invoke, 'mac-legacy', { force: true })).toEqual({
      kind: 'available', currentVersion: '2.3.1', targetVersion: '2.4.0',
      busy: false, platform: undefined, ready: true, legacyChannel: true,
    });
    expect(await probeMobilePeerUpdate(invoke, 'mac-legacy', { force: true })).toEqual({
      kind: 'unavailable', currentVersion: '2.4.0', reason: 'legacy_channel_unverified',
    });
    expect(await probeMobilePeerUpdate(invoke, 'mac-legacy', { force: true, now: () => 50_000 })).toEqual({
      kind: 'up-to-date', currentVersion: '2.4.0', verifiedAt: 50_000,
    });
  });

  it('uses policy from the computer readback and reports when it differs from the write', async () => {
    const original = {
      version: 1, state: 'up-to-date', currentVersion: '2.4.0', canManageAutoUpdate: true,
      unattendedInstallSupported: true, autoRelaunchOnIdle: false, autoUpdateWindow: null, timeZone: 'Asia/Shanghai',
    };
    const invoke = vi.fn()
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ ...original, autoRelaunchOnIdle: true })
      .mockResolvedValueOnce(original);
    await probeMobilePeerUpdate(invoke, 'mac-policy');
    expect(await saveMobilePeerUpdatePolicy(invoke, 'mac-policy', { autoRelaunchOnIdle: true })).toBe(false);
    expect(peerAppUpdateStore.getSnapshot().policies.get('mac-policy')).toEqual({
      autoRelaunchOnIdle: false, autoUpdateWindow: null, timeZone: 'Asia/Shanghai',
    });
    expect(invoke.mock.calls.map((call) => call[2])).toEqual([
      [{ action: 'status' }],
      [{ action: 'set-policy', autoRelaunchOnIdle: true }],
      [{ action: 'status' }],
    ]);
  });

  it.each(['available', 'ready', 'downloading', 'relaunching'] as const)(
    'treats %s status without targetVersion as unavailable instead of up-to-date or fabricating targetVersion',
    async (state) => {
      const invoke = vi.fn().mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state,
        currentVersion: '2.3.1',
      });
      const entry = await probeMobilePeerUpdate(invoke, `mac-missing-${state}`);
      expect(entry).toEqual({ kind: 'unavailable' });
      expect(peerAppUpdateStore.getSnapshot().entries.get(`mac-missing-${state}`)).toEqual({ kind: 'unavailable' });
    },
  );

  it('supersedes an in-flight status probe when install fails with a stale target version', async () => {
    let resolveStaleProbe!: (value: unknown) => void;
    const staleProbe = new Promise((resolve) => {
      resolveStaleProbe = resolve;
    });
    const invoke = vi.fn()
      .mockReturnValueOnce(staleProbe)
      .mockRejectedValueOnce(new Error('[PEER_APP_UPDATE_VERSION_CHANGED] target changed'))
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.3.1',
        targetVersion: '2.5.0',
      });

    const firstProbe = probeMobilePeerUpdate(invoke, 'mac-stale-race');
    const installResult = await startMobilePeerUpdate(invoke, 'mac-stale-race', '2.4.0', '2.3.1');
    expect(installResult).toEqual({ ok: false, code: 'PEER_APP_UPDATE_VERSION_CHANGED' });
    expect(invoke).toHaveBeenCalledTimes(3);
    await Promise.resolve();
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-stale-race')).toMatchObject({
      kind: 'available',
      targetVersion: '2.5.0',
    });

    resolveStaleProbe({
      version: PEER_APP_UPDATE_VERSION,
      state: 'available',
      currentVersion: '2.3.1',
      targetVersion: '2.4.0',
    });
    await firstProbe;
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-stale-race')).toMatchObject({
      kind: 'available',
      targetVersion: '2.5.0',
    });
  });

  it('preserves same-version verifiedAt on non-force status replies after cooldown and drops it on version or status change', async () => {
    let clock = 10_000;
    const invoke = vi.fn()
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'up-to-date',
        currentVersion: '2.4.0',
        channelChecked: true,
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'up-to-date',
        currentVersion: '2.4.0',
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'up-to-date',
        currentVersion: '2.5.0',
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.5.0',
        targetVersion: '2.6.0',
        channelChecked: true,
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.5.0',
        targetVersion: '2.6.0',
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.5.0',
        targetVersion: '2.7.0',
      })
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'up-to-date',
        currentVersion: '2.5.0',
        lastErrorCode: 'relaunch_not_started',
      });

    expect(await probeMobilePeerUpdate(invoke, 'mac-preserve', { force: true, now: () => clock })).toEqual({
      kind: 'up-to-date',
      currentVersion: '2.4.0',
      verifiedAt: 10_000,
    });

    clock += PEER_UPDATE_PROBE_COOLDOWN_MS + 1_000;
    expect(await probeMobilePeerUpdate(invoke, 'mac-preserve', { now: () => clock })).toEqual({
      kind: 'up-to-date',
      currentVersion: '2.4.0',
      verifiedAt: 10_000,
    });

    clock += PEER_UPDATE_PROBE_COOLDOWN_MS + 1_000;
    expect(await probeMobilePeerUpdate(invoke, 'mac-preserve', { now: () => clock })).toEqual({
      kind: 'up-to-date',
      currentVersion: '2.5.0',
    });

    clock += 1_000;
    expect(await probeMobilePeerUpdate(invoke, 'mac-preserve', { force: true, now: () => clock })).toMatchObject({
      kind: 'available',
      currentVersion: '2.5.0',
      targetVersion: '2.6.0',
      verifiedAt: clock,
    });
    const availableVerifiedAt = clock;

    clock += PEER_UPDATE_PROBE_COOLDOWN_MS + 1_000;
    expect(await probeMobilePeerUpdate(invoke, 'mac-preserve', { now: () => clock })).toMatchObject({
      kind: 'available',
      currentVersion: '2.5.0',
      targetVersion: '2.6.0',
      verifiedAt: availableVerifiedAt,
    });

    clock += PEER_UPDATE_PROBE_COOLDOWN_MS + 1_000;
    const changedTarget = await probeMobilePeerUpdate(invoke, 'mac-preserve', { now: () => clock });
    expect(changedTarget).toMatchObject({
      kind: 'available',
      currentVersion: '2.5.0',
      targetVersion: '2.7.0',
    });
    expect(changedTarget.kind === 'available' ? changedTarget.verifiedAt : undefined).toBeUndefined();

    clock += PEER_UPDATE_PROBE_COOLDOWN_MS + 1_000;
    expect(await probeMobilePeerUpdate(invoke, 'mac-preserve', { now: () => clock })).toEqual({
      kind: 'unavailable',
      reason: 'relaunch_not_started',
      currentVersion: '2.5.0',
    });
  });

  it('refreshes version from a delayed status reply without overwriting a saved policy or leaking across devices and accounts', async () => {
    vi.useFakeTimers();
    try {
      setMobileAuthOwner('account-a');
      let clock = 20_000;
      const basePolicy = {
        canManageAutoUpdate: true,
        unattendedInstallSupported: true,
        timeZone: 'Asia/Shanghai',
      };
      const statusWithPolicy = (
        targetVersion: string,
        autoRelaunchOnIdle: boolean,
        autoUpdateWindow: { startHour: number; durationHours: number } | null,
        extra: Record<string, unknown> = {},
      ) => ({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.3.1',
        targetVersion,
        busy: false,
        platform: 'darwin',
        ...basePolicy,
        autoRelaunchOnIdle,
        autoUpdateWindow,
        ...extra,
      });

      const asInvoker = (
        fn: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown>,
      ): PeerAppUpdateInvoker => vi.fn(fn) as unknown as PeerAppUpdateInvoker;

      let resolveDelayedForce!: (value: unknown) => void;
      const invoke = asInvoker(async (deviceId, _channel, args) => {
        const req = (args?.[0] ?? {}) as { action?: string; forceRefresh?: boolean; autoRelaunchOnIdle?: boolean; autoUpdateWindow?: { startHour: number; durationHours: number } | null };
        if (deviceId === 'mac-other') {
          return statusWithPolicy('2.4.0', true, { startHour: 4, durationHours: 1 }, { channelChecked: true });
        }
        if (req.action === 'status' && req.forceRefresh) {
          return new Promise((resolve) => { resolveDelayedForce = resolve; });
        }
        if (req.action === 'set-policy') {
          return statusWithPolicy('2.4.0', Boolean(req.autoRelaunchOnIdle), req.autoUpdateWindow ?? null);
        }
        return statusWithPolicy('2.4.0', true, { startHour: 2, durationHours: 3 });
      });

      const initInvoke = vi.fn().mockResolvedValueOnce(statusWithPolicy('2.4.0', false, null, { channelChecked: true }));
      await probeMobilePeerUpdate(initInvoke, 'mac-race', { force: true, now: () => clock });
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toEqual({
        autoRelaunchOnIdle: false,
        autoUpdateWindow: null,
        timeZone: 'Asia/Shanghai',
      });

      clock += 1_000;
      const delayedForce = probeMobilePeerUpdate(invoke, 'mac-race', {
        force: true,
        silent: true,
        now: () => clock,
      });
      await Promise.resolve();

      const saved = await saveMobilePeerUpdatePolicy(invoke, 'mac-race', {
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 2, durationHours: 3 },
      });
      expect(saved).toBe(true);
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toEqual({
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 2, durationHours: 3 },
        timeZone: 'Asia/Shanghai',
      });

      await probeMobilePeerUpdate(invoke, 'mac-other', { force: true, now: () => clock });
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-other')).toEqual({
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 4, durationHours: 1 },
        timeZone: 'Asia/Shanghai',
      });

      resolveDelayedForce(statusWithPolicy('2.5.0', false, null, { channelChecked: true }));
      const resolvedEntry = await delayedForce;
      expect(resolvedEntry).toMatchObject({
        kind: 'available',
        currentVersion: '2.3.1',
        targetVersion: '2.5.0',
        verifiedAt: clock,
      });
      expect(peerAppUpdateStore.getSnapshot().entries.get('mac-race')).toMatchObject({
        kind: 'available',
        targetVersion: '2.5.0',
      });
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toEqual({
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 2, durationHours: 3 },
        timeZone: 'Asia/Shanghai',
      });

      let rejectDelayedFailure!: (reason: unknown) => void;
      const failProbeInvoke = asInvoker(() => new Promise((_, reject) => { rejectDelayedFailure = reject; }));
      clock += 1_000;
      const failingForce = probeMobilePeerUpdate(failProbeInvoke, 'mac-race', { force: true, silent: true, now: () => clock });
      await Promise.resolve();
      const savedAgain = await saveMobilePeerUpdatePolicy(
        asInvoker(async (_id, _ch, args) => {
          const req = (args?.[0] ?? {}) as { action?: string };
          return req.action === 'set-policy'
            ? statusWithPolicy('2.5.0', true, { startHour: 5, durationHours: 2 })
            : statusWithPolicy('2.5.0', true, { startHour: 5, durationHours: 2 });
        }),
        'mac-race',
        { autoRelaunchOnIdle: true, autoUpdateWindow: { startHour: 5, durationHours: 2 } },
      );
      expect(savedAgain).toBe(true);
      rejectDelayedFailure(new DeviceLinkError('INVOKE_TIMEOUT', 'late timeout'));
      expect(await failingForce).toMatchObject({ kind: 'unavailable', reason: 'INVOKE_TIMEOUT' });
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toEqual({
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 5, durationHours: 2 },
        timeZone: 'Asia/Shanghai',
      });

      let resolveFirstReadback!: (value: unknown) => void;
      let saveCall = 0;
      let readbackCall = 0;
      const overlapInvoke = asInvoker(async (_id, _ch, args) => {
        const req = (args?.[0] ?? {}) as { action?: string };
        if (req.action === 'set-policy') {
          saveCall += 1;
          return statusWithPolicy('2.5.0', saveCall === 1, saveCall === 1 ? { startHour: 1, durationHours: 1 } : null);
        }
        readbackCall += 1;
        if (readbackCall === 1) {
          return new Promise((resolve) => { resolveFirstReadback = resolve; });
        }
        return statusWithPolicy('2.5.0', false, null);
      });
      const firstSave = saveMobilePeerUpdatePolicy(overlapInvoke, 'mac-race', {
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 1, durationHours: 1 },
      });
      await vi.waitFor(() => { expect(resolveFirstReadback).toBeTypeOf('function'); });
      const secondSave = await saveMobilePeerUpdatePolicy(overlapInvoke, 'mac-race', {
        autoRelaunchOnIdle: false,
        autoUpdateWindow: null,
      });
      expect(secondSave).toBe(true);
      resolveFirstReadback(statusWithPolicy('2.5.0', true, { startHour: 1, durationHours: 1 }));
      expect(await firstSave).toBe(false);
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toEqual({
        autoRelaunchOnIdle: false,
        autoUpdateWindow: null,
        timeZone: 'Asia/Shanghai',
      });

      let resolveMidSaveProbe!: (value: unknown) => void;
      let resolveSaveSet!: (value: unknown) => void;
      const midSaveInvoke = asInvoker(async (_id, _ch, args) => {
        const req = (args?.[0] ?? {}) as { action?: string; forceRefresh?: boolean };
        if (req.action === 'set-policy') {
          return new Promise((resolve) => { resolveSaveSet = resolve; });
        }
        if (req.forceRefresh) {
          return new Promise((resolve) => { resolveMidSaveProbe = resolve; });
        }
        return statusWithPolicy('2.5.0', true, { startHour: 3, durationHours: 2 });
      });
      const inFlightSave = saveMobilePeerUpdatePolicy(midSaveInvoke, 'mac-race', {
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 3, durationHours: 2 },
      });
      await Promise.resolve();
      clock += 1_000;
      const midSaveProbe = probeMobilePeerUpdate(midSaveInvoke, 'mac-race', { force: true, silent: true, now: () => clock });
      await Promise.resolve();
      resolveSaveSet(statusWithPolicy('2.5.0', true, { startHour: 3, durationHours: 2 }));
      expect(await inFlightSave).toBe(true);
      resolveMidSaveProbe(statusWithPolicy('2.6.0', false, null, { channelChecked: true }));
      expect(await midSaveProbe).toMatchObject({ kind: 'available', targetVersion: '2.6.0' });
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toEqual({
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 3, durationHours: 2 },
        timeZone: 'Asia/Shanghai',
      });

      let resolveSuspendedSave!: (value: unknown) => void;
      const suspendInvoke = asInvoker(async (_id, _ch, args) => {
        const req = (args?.[0] ?? {}) as { action?: string };
        if (req.action === 'set-policy') {
          return new Promise((resolve) => { resolveSuspendedSave = resolve; });
        }
        return statusWithPolicy('2.6.0', true, { startHour: 6, durationHours: 2 });
      });
      const suspendedSave = saveMobilePeerUpdatePolicy(suspendInvoke, 'mac-race', {
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 6, durationHours: 2 },
      });
      await Promise.resolve();
      suspendMobilePeerUpdateVerification('mac-race');
      resolveSuspendedSave(statusWithPolicy('2.6.0', true, { startHour: 6, durationHours: 2 }));
      expect(await suspendedSave).toBe(false);
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toBeUndefined();

      const freshInvoke = vi.fn().mockResolvedValueOnce(statusWithPolicy('2.6.0', false, null, { channelChecked: true }));
      clock += 1_000;
      await probeMobilePeerUpdate(freshInvoke, 'mac-race', { force: true, now: () => clock });
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toEqual({
        autoRelaunchOnIdle: false,
        autoUpdateWindow: null,
        timeZone: 'Asia/Shanghai',
      });

      let resolveAccountAProbe!: (value: unknown) => void;
      let resolveAccountASave!: (value: unknown) => void;
      const accountAInvoke = asInvoker(async (_id, _ch, args) => {
        const req = (args?.[0] ?? {}) as { action?: string };
        if (req.action === 'set-policy') {
          return new Promise((resolve) => { resolveAccountASave = resolve; });
        }
        return new Promise((resolve) => { resolveAccountAProbe = resolve; });
      });
      clock += 1_000;
      const accountAProbe = probeMobilePeerUpdate(accountAInvoke, 'mac-race', { force: true, silent: true, now: () => clock });
      const accountASave = saveMobilePeerUpdatePolicy(accountAInvoke, 'mac-race', {
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 2, durationHours: 2 },
      });
      await Promise.resolve();

      setMobileAuthOwner('account-b');
      expect(peerAppUpdateStore.getSnapshot().policies.size).toBe(0);
      expect(peerAppUpdateStore.getSnapshot().entries.size).toBe(0);

      const accountBInvoke = vi.fn().mockResolvedValueOnce(statusWithPolicy('2.4.0', false, null, { channelChecked: true }));
      await probeMobilePeerUpdate(accountBInvoke, 'mac-race', { force: true, now: () => clock });

      resolveAccountASave(statusWithPolicy('2.9.0', true, { startHour: 2, durationHours: 2 }));
      resolveAccountAProbe(statusWithPolicy('2.9.0', true, { startHour: 2, durationHours: 2 }, { channelChecked: true }));
      expect(await accountASave).toBe(false);
      await accountAProbe;

      expect(peerAppUpdateStore.getSnapshot().entries.get('mac-race')).toMatchObject({
        kind: 'available',
        targetVersion: '2.4.0',
      });
      expect(peerAppUpdateStore.getSnapshot().policies.get('mac-race')).toEqual({
        autoRelaunchOnIdle: false,
        autoUpdateWindow: null,
        timeZone: 'Asia/Shanghai',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('machineStatusPresentation', () => {
  const t = (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key;

  it('formats factual readings and omits null fields without fabricating metrics', () => {
    expect(formatBytesCompact(18 * GB)).toBe('18 GB');
    expect(formatBytesCompact(18.4 * GB)).toBe('18.4 GB');
    expect(formatBytesCompact(120 * GB)).toBe('120 GB');
    expect(isHighLoadPercent(85)).toBe(true);
    expect(isHighLoadPercent(84)).toBe(false);
    expect(memoryUsageStats({ totalBytes: 32 * GB, availableBytes: null })).toEqual({
      usedPercent: null,
      availableLabel: null,
      totalLabel: '32 GB',
    });

    const summary = formatDeviceListLiveMetrics(sampleStatus, t);
    expect(summary).toContain('compactCpu:{"percent":42}');
    expect(summary).toContain('compactMemoryFree:{"size":"18 GB"}');
    expect(summary).toContain('compactDiskFree:{"size":"120 GB"}');
    expect(summary).toContain('onBatteryShort');

    const partial: MachineStatus = {
      capturedAt: '2026-11-30T12:00:00.000Z',
      cpu: { logicalCores: 8, busyPercent: null, loadAverage1m: null },
      memory: { totalBytes: 16 * GB, availableBytes: null },
      disk: null,
      idleSeconds: null,
      onBattery: null,
      runningTasks: null,
    };
    expect(formatDeviceListLiveMetrics(partial, t)).toBe('');
    expect(formatDeviceListLiveHeadline(partial, t)).toBeNull();

    expect(formatDeviceListHighLoadAlert(sampleStatus, t)).toBeNull();
    expect(formatDeviceListHighLoadAlert({
      ...sampleStatus,
      cpu: { ...sampleStatus.cpu, busyPercent: 91 },
    }, t)).toBe('devices.management.liveStatus.cpuLabel 91%');
    expect(formatDeviceListHighLoadAlert({
      ...sampleStatus,
      disk: { freeBytes: 25 * GB, totalBytes: 512 * GB },
    }, t)).toBe('devices.management.liveStatus.diskLabel 95%');

    expect(resolveLiveDeviceBusy(partial, true)).toBe(true);
    expect(resolveLiveDeviceBusy(partial, false)).toBe(false);
    expect(resolveLiveDeviceBusy({ runningTasks: 0 }, true)).toBe(false);
    expect(resolveLiveDeviceBusy({ runningTasks: 2 }, false)).toBe(true);
    expect(resolveLiveDeviceBusy(null, true)).toBe(true);
  });
});
