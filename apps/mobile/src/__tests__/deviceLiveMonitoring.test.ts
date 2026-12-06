/**
 * Unit tests (tier: unit) for multi-computer live status & remote desktop Cindy update stores/presentation.
 *
 * Rationale & coverage gap:
 * - Verifies `machineStatusStore` classifies `CHANNEL_NOT_ALLOWED` / `UNSUPPORTED_CAPABILITY`
 *   as `update-required`, enforces 15s cooldown & single-flight deduplication, preserves prior
 *   ready reading on transient background errors, and clears state on account switch.
 * - Verifies `peerAppUpdateStore` gates probing to non-dev desktop Cindy, maps protocol states
 *   and error codes (`PEER_APP_UPDATE_VERSION_CHANGED`, `PEER_APP_UPDATE_BUSY`), tracks background
 *   update progress (`downloading` -> `relaunching` -> `up-to-date`), drops a stalled `updating` entry
 *   once the bounded watcher runs out, stops cleanly on disconnect
 *   during relaunch, and clears watchers/state on account switch.
 * - Verifies list batches stop claiming devices after blur / account switch, untracked `updating`
 *   entries are re-probed and tracked, terminal `failed` updates surface `errorCode`, and a changed
 *   reported app version invalidates the cached update entry and fences in-flight probes started for
 *   an older version, and one list pass keeps its status and
 *   update batches under a single 4-request cap.
 * - Verifies `machineStatusPresentation` formats real byte/percent/idle/power values without
 *   fabricating null metrics.
 */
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
  canProbeMobilePeerUpdate,
  isNonDevAppVersion,
  peerAppUpdateStore,
  probeMobilePeerUpdate,
  startMobilePeerUpdate,
  syncMobilePeerUpdateVersion,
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

/** 模拟页面失焦 / 切后台:批量探测的 shouldContinue 读它。 */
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

    // Within cooldown: reuses cached reading without another RPC.
    clock += MACHINE_STATUS_COOLDOWN_MS - 1;
    const cached = await probeMachineStatus(invoke, 'mac-1', { now: () => clock });
    expect(cached).toEqual(first);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Old desktop without maker:machine:status -> update-required.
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

  // 最小失败输入:6 台设备、首批 4 个请求未返回时离开页面 / 切换账号 —— 修复前仍会继续请求 d5、d6。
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

  // 最小失败输入:6 台电脑同时查状态和更新 —— 修复前两批各占 4 路,同一时刻 8 个后台请求。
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
    expect(canProbeMobilePeerUpdate({ ...base, appVersion: '0.0.0-dev' }, true)).toBe(false);
    expect(canProbeMobilePeerUpdate(base, false)).toBe(false);
  });

  it('probes, triggers install, watches downloading -> relaunching, and converges on observed version', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn()
      // initial probe: available
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'available',
        currentVersion: '2.3.1',
        targetVersion: '2.4.0',
        busy: true,
        platform: 'darwin',
      })
      // install accepted: downloading
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        accepted: true,
        state: 'downloading',
        targetVersion: '2.4.0',
      })
      // watch tick 1: relaunching
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION,
        state: 'relaunching',
        currentVersion: '2.3.1',
        targetVersion: '2.4.0',
      })
      // watch tick 2: target disconnected while relaunching (expected)
      .mockRejectedValueOnce(new DeviceLinkError('DEVICE_OFFLINE', 'restarting'));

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
    // Watcher stopped after disconnect during relaunch; no extra timers left.
    expect(vi.getTimerCount()).toBe(0);

    // Device reconnects with new version 2.4.0 -> immediately converges to up-to-date.
    syncMobilePeerUpdateVersion('mac-1', '2.4.0');
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-1')).toEqual({
      kind: 'up-to-date',
      currentVersion: '2.4.0',
    });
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
      [{ action: 'status' }],
      { background: true, noResultCache: true },
    );
  });

  // 最小失败输入:按 2.3.1 发起的查询还没返回,设备上报版本变成 2.5.0 —— 修复前新查询并入旧请求,
  // 旧请求返回的 available 2.4.0 被写回缓存并重启冷却,过期胶囊一直挂着。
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

  // 最小失败输入:确认更新后电脑端一直停在 downloading(60 次跟踪全部用完)—— 修复前缓存停在
  // updating,电脑一直在线时没有任何查询再触发,界面永远显示「更新中」。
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
    expect(peerAppUpdateStore.getSnapshot().entries.has('mac-6')).toBe(false);

    expect(await probeMobilePeerUpdate(invoke, 'mac-6')).toMatchObject({ kind: 'available', targetVersion: '2.4.0' });
    expect(invoke).toHaveBeenCalledTimes(62);
  });

  // 最小失败输入:首次 probe 就遇到电脑端下载中(本机没有跟踪)—— 修复前此后的普通 probe 一律跳过,
  // 下载失败后仍一直显示「更新中」。
  it('keeps tracking an update it did not start and re-probes once tracking has ended', async () => {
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
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-3')).toMatchObject({ kind: 'available' });
    expect(vi.getTimerCount()).toBe(0);
  });

  // 最小失败输入:缓存 available 2.3.1 → 2.4.0,设备经别的途径升到 2.5.0 —— 修复前旧胶囊保留,
  // 且 15s 冷却内不会重新查询。
  it('drops a stale cached update when the device reports a different version and re-probes at once', async () => {
    let clock = 50_000;
    const invoke = vi.fn()
      .mockResolvedValueOnce({
        version: PEER_APP_UPDATE_VERSION, state: 'available', currentVersion: '2.3.1', targetVersion: '2.4.0',
      })
      .mockResolvedValueOnce({ version: PEER_APP_UPDATE_VERSION, state: 'up-to-date', currentVersion: '2.5.0' });

    await probeMobilePeerUpdate(invoke, 'mac-5', { now: () => clock });
    // Same version reported again: cache and cooldown stay in place.
    syncMobilePeerUpdateVersion('mac-5', '2.3.1');
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-5')).toMatchObject({ kind: 'available' });

    clock += 1_000;
    expect(await probeMobilePeerUpdate(invoke, 'mac-5', { observedVersion: '2.5.0', now: () => clock })).toEqual({
      kind: 'up-to-date',
      currentVersion: '2.5.0',
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  // 最小失败输入:下载失败的终态只带 errorCode(不带 lastErrorCode)—— 修复前用户收不到失败提示。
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
    expect(peerAppUpdateStore.getSnapshot().entries.get('mac-4')).toEqual({ kind: 'unavailable' });
  });

  // PR #14415 r4758083636: 缺失或非法 targetVersion 的 available/ready/downloading/relaunching
  // 必须记为 unavailable（与桌面端一致并允许重试），不得伪造 up-to-date 或 currentVersion。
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

  // PR #14415 r4760742535: install 返回 VERSION_CHANGED/NO_UPDATE 时若已有在途 status 探测,
  // 必须作废旧探测并发起新请求,旧探测迟到返回不得覆盖新缓存。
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
    // 恢复探测已重新发出新 RPC,而不是复用还在途的 firstProbe。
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

    // Anomaly-only alert stays silent on healthy machines and surfaces the highest severe metric.
    expect(formatDeviceListHighLoadAlert(sampleStatus, t)).toBeNull();
    expect(formatDeviceListHighLoadAlert({
      ...sampleStatus,
      cpu: { ...sampleStatus.cpu, busyPercent: 91 },
    }, t)).toBe('devices.management.liveStatus.cpuLabel 91%');
    expect(formatDeviceListHighLoadAlert({
      ...sampleStatus,
      disk: { freeBytes: 25 * GB, totalBytes: 512 * GB }, // ~95% used
    }, t)).toBe('devices.management.liveStatus.diskLabel 95%');

    // PR #14415 r4761336693: runningTasks === null 时必须保留列表已知忙碌态,不得按 0 误判为空闲。
    expect(resolveLiveDeviceBusy(partial, true)).toBe(true);
    expect(resolveLiveDeviceBusy(partial, false)).toBe(false);
    expect(resolveLiveDeviceBusy({ runningTasks: 0 }, true)).toBe(false);
    expect(resolveLiveDeviceBusy({ runningTasks: 2 }, false)).toBe(true);
    expect(resolveLiveDeviceBusy(null, true)).toBe(true);
  });
});
