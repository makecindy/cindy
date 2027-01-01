import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSelfHostedRelayCommand } from '../../../shared/selfHostedRelay';

import {
  createPeerAppUpdateHandler,
  IDLE_INSTALL_CHECK_MS,
  IDLE_INSTALL_MAX_WAIT_MS,
  IDLE_INSTALL_RECHECK_FAILED_MS,
  peerIdleWait,
  PEER_APP_UPDATE_APPLY_DELAY_MS,
  SELF_REQUESTER_ID,
  type PeerAppUpdateApplyResult,
  type PeerAppUpdateCheckResult,
  type PeerAppUpdatePorts,
} from '../peerAppUpdate.js';

function setup(overrides: Partial<PeerAppUpdatePorts> = {}) {
  let nowMs = 1_000_000;
  let ownerCurrent = true;
  let ownerGeneration = 0;
  let checkResult: PeerAppUpdateCheckResult = {
    status: 'available',
    currentVersion: '0.1.143',
    targetVersion: '0.1.145',
  };
  let busyResult: Promise<boolean> | (() => Promise<boolean>) = async () => false;
  let applyImpl: PeerAppUpdatePorts['apply'] = async (options) => {
    const ok = await options.beforeRelaunch();
    if (!ok) return { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
    if (options.beforeSpawn && !options.beforeSpawn()) {
      return { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
    }
    return { status: 'relaunching', targetVersion: options.expectedVersion };
  };

  const check = vi.fn(async () => checkResult);
  const apply = vi.fn((options: Parameters<PeerAppUpdatePorts['apply']>[0]) => applyImpl(options));
  const isBusy = vi.fn(() => (typeof busyResult === 'function' ? busyResult() : busyResult));

  const ports: PeerAppUpdatePorts = {
    platform: 'darwin',
    appVersion: () => checkResult.currentVersion,
    check,
    apply,
    isBusy,
    captureScope: () => {
      const generation = ownerGeneration;
      const wasCurrent = ownerCurrent;
      return () => wasCurrent && ownerCurrent && generation === ownerGeneration;
    },
    now: () => nowMs,
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };

  const handler = createPeerAppUpdateHandler(ports);
  return {
    handler,
    check,
    apply,
    isBusy,
    advanceNow: (ms: number) => { nowMs += ms; },
    setCheck: (next: PeerAppUpdateCheckResult) => { checkResult = next; },
    setBusy: (fn: () => Promise<boolean>) => { busyResult = fn; },
    setOwnerCurrent: (current: boolean) => {
      if (ownerCurrent !== current) ownerGeneration++;
      ownerCurrent = current;
    },
    setApply: (fn: PeerAppUpdatePorts['apply']) => { applyImpl = fn; },
  };
}

describe('createPeerAppUpdateHandler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports available updates with fail-closed busy status and short-caches repeated status reads', async () => {
    const ctx = setup();
    ctx.setBusy(async () => { throw new Error('probe failed'); });

    const first = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(first).toEqual({
      version: 1,
      state: 'available',
      currentVersion: '0.1.143',
      targetVersion: '0.1.145',
      busy: true,
      platform: 'darwin',
    });

    const second = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(second).toMatchObject({ state: 'available', targetVersion: '0.1.145', busy: true });
    expect(ctx.check).toHaveBeenCalledTimes(1);

    ctx.advanceNow(31_000);
    await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(ctx.check).toHaveBeenCalledTimes(2);
    ctx.handler.dispose();
  });

  it('reports unsupported for dev or blocked builds and rejects install', async () => {
    const ctx = setup();
    ctx.setCheck({ status: 'unsupported', currentVersion: '0.0.0', reason: 'dev' });

    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      state: 'unsupported',
      currentVersion: '0.0.0',
    });
    await expect(
      ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-1', 'Studio Mac'),
    ).rejects.toThrow('[PEER_APP_UPDATE_UNSUPPORTED]');
    expect(ctx.apply).not.toHaveBeenCalled();
    ctx.handler.dispose();
  });

  it('rejects malformed requests and version drift before touching the built-in updater', async () => {
    const ctx = setup();
    await expect(ctx.handler.handle({ action: 'install', expectedVersion: 'not-a-version' }, 'ctrl-1', 'Studio Mac'))
      .rejects.toThrow('[PEER_APP_UPDATE_INVALID]');
    await expect(ctx.handler.handle({ action: 'install', expectedVersion: '0.1.144' }, 'ctrl-1', 'Studio Mac'))
      .rejects.toThrow('[PEER_APP_UPDATE_VERSION_CHANGED]');
    expect(ctx.apply).not.toHaveBeenCalled();
    ctx.handler.dispose();
  });

  it('acknowledges install before applying, stays idempotent for same version, and delegates to apply', async () => {
    const ctx = setup();
    const accepted = await ctx.handler.handle(
      { action: 'install', expectedVersion: '0.1.145' },
      'ctrl-1',
      'Studio Mac',
    );
    expect(accepted).toEqual({
      version: 1,
      accepted: true,
      state: 'downloading',
      targetVersion: '0.1.145',
    });
    expect(ctx.apply).not.toHaveBeenCalled();

    await expect(ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-1', 'Studio Mac'))
      .resolves.toEqual(accepted);
    await expect(ctx.handler.handle({ action: 'install', expectedVersion: '0.1.146' }, 'ctrl-1', 'Studio Mac'))
      .rejects.toThrow('[PEER_APP_UPDATE_BUSY]');

    await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledTimes(1);
    expect(ctx.apply.mock.calls[0]?.[0]?.expectedVersion).toBe('0.1.145');
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      state: 'relaunching',
      targetVersion: '0.1.145',
    });
    ctx.handler.dispose();
  });

  it('cancels relaunch if account scope changes before spawn and reports failure code via status', async () => {
    const ctx = setup();
    ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
      ctx.setOwnerCurrent(false);
      const proceed = await options.beforeRelaunch();
      expect(proceed).toBe(false);
      return { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
    });

    await ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-1', 'Studio Mac');
    await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);

    ctx.setOwnerCurrent(true);
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      state: 'available',
      targetVersion: '0.1.145',
      lastErrorCode: 'relaunch_cancelled',
    });
    ctx.handler.dispose();
  });

  it('coalesces concurrent install requests across awaited check so apply runs once without false failure', async () => {
    const resolvers: Array<(v: PeerAppUpdateCheckResult) => void> = [];
    const ctx = setup({
      check: vi.fn(() => new Promise<PeerAppUpdateCheckResult>((resolve) => { resolvers.push(resolve); })),
    });
    const first = ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-1', 'Mac A');
    const second = ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-2', 'Mac B');
    for (const resolve of resolvers) {
      resolve({ status: 'available', currentVersion: '0.1.143', targetVersion: '0.1.145' });
    }
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toEqual({ version: 1, accepted: true, state: 'downloading', targetVersion: '0.1.145' });
    expect(r2).toEqual(r1);

    await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledTimes(1);
    ctx.handler.dispose();
  });

  it('exposes auto-update policy, bypasses cache on forceRefresh, and applies scoped set-policy writes', async () => {
    let policy = {
      autoRelaunchOnIdle: false,
      autoUpdateWindow: null as { startHour: number; durationHours: number } | null,
      unattendedInstallSupported: true,
      timeZone: 'Asia/Shanghai',
    };
    const writePolicy = vi.fn((patch: { autoRelaunchOnIdle?: boolean; autoUpdateWindow?: { startHour: number; durationHours: number } | null }) => {
      policy = { ...policy, ...patch };
    });
    const ctx = setup({
      runtimeKind: 'desktop',
      readPolicy: () => policy,
      writePolicy,
    });

    const initial = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Mac');
    expect(initial).toMatchObject({
      state: 'available',
      runtimeKind: 'desktop',
      autoRelaunchOnIdle: false,
      autoUpdateWindow: null,
      unattendedInstallSupported: true,
      canManageAutoUpdate: true,
      timeZone: 'Asia/Shanghai',
    });
    expect(ctx.check).toHaveBeenCalledTimes(1);

    await ctx.handler.handle({ action: 'status', forceRefresh: true }, 'ctrl-1', 'Mac');
    expect(ctx.check).toHaveBeenCalledTimes(2);

    const updated = await ctx.handler.handle(
      { action: 'set-policy', autoRelaunchOnIdle: true, autoUpdateWindow: { startHour: 3, durationHours: 2 } },
      'ctrl-1',
      'Mac',
    );
    expect(writePolicy).toHaveBeenCalledWith({
      autoRelaunchOnIdle: true,
      autoUpdateWindow: { startHour: 3, durationHours: 2 },
    });
    expect(updated).toMatchObject({
      autoRelaunchOnIdle: true,
      autoUpdateWindow: { startHour: 3, durationHours: 2 },
    });

    ctx.setOwnerCurrent(false);
    await expect(
      ctx.handler.handle({ action: 'set-policy', autoRelaunchOnIdle: false }, 'ctrl-1', 'Mac'),
    ).rejects.toThrow('[PEER_APP_UPDATE_UNAVAILABLE]');
    ctx.handler.dispose();
  });

  it('preserves forceRefresh and set-policy across parseSelfHostedRelayCommand IPC parsing', () => {
    expect(
      parseSelfHostedRelayCommand({
        type: 'peer-app-update',
        deviceId: 'peer-1',
        request: { action: 'status', forceRefresh: true },
      }),
    ).toEqual({
      type: 'peer-app-update',
      deviceId: 'peer-1',
      request: { action: 'status', forceRefresh: true },
    });

    expect(
      parseSelfHostedRelayCommand({
        type: 'peer-app-update',
        deviceId: 'peer-1',
        request: {
          action: 'set-policy',
          autoRelaunchOnIdle: true,
          autoUpdateWindow: { startHour: 2, durationHours: 4 },
        },
      }),
    ).toEqual({
      type: 'peer-app-update',
      deviceId: 'peer-1',
      request: {
        action: 'set-policy',
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 2, durationHours: 4 },
      },
    });
  });

  it('includes activeTaskCount and hasNonResumableBackgroundWork when readActivity is wired, failing closed on error', async () => {
    let failProbe = false;
    const ctx = setup({
      readActivity: async () => {
        if (failProbe) throw new Error('boom');
        return { busy: true, activeTaskCount: 2, hasNonResumableBackgroundWork: false };
      },
    });
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Mac')).resolves.toMatchObject({
      state: 'available',
      busy: true,
      activeTaskCount: 2,
      hasNonResumableBackgroundWork: false,
    });

    failProbe = true;
    await expect(ctx.handler.handle({ action: 'status', forceRefresh: true }, 'ctrl-1', 'Mac')).resolves.toEqual({
      version: 1,
      state: 'available',
      currentVersion: '0.1.143',
      targetVersion: '0.1.145',
      busy: true,
      platform: 'darwin',
    });
    ctx.handler.dispose();
  });

  it('reads current policy after awaited status check completes when set-policy runs concurrently', async () => {
    let policy = {
      autoRelaunchOnIdle: false,
      autoUpdateWindow: null as { startHour: number; durationHours: number } | null,
      unattendedInstallSupported: true,
      timeZone: 'Asia/Shanghai',
    };
    let resolveCheck!: (result: PeerAppUpdateCheckResult) => void;
    let checkCalls = 0;
    const ctx = setup({
      check: vi.fn((options) => {
        checkCalls += 1;
        if (options?.refreshChannel) {
          return new Promise<PeerAppUpdateCheckResult>((resolve) => {
            resolveCheck = resolve;
          });
        }
        return Promise.resolve({
          status: 'available',
          currentVersion: '0.1.143',
          targetVersion: '0.1.145',
        });
      }),
      readPolicy: () => ({ ...policy }),
      writePolicy: (patch) => {
        policy = { ...policy, ...patch };
      },
    });

    const slowForceStatus = ctx.handler.handle({ action: 'status', forceRefresh: true }, 'ctrl-1', 'iPhone');
    expect(checkCalls).toBe(1);

    const saved = await ctx.handler.handle(
      {
        action: 'set-policy',
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 2, durationHours: 3 },
      },
      'ctrl-1',
      'iPhone',
    );
    expect(saved).toMatchObject({
      autoRelaunchOnIdle: true,
      autoUpdateWindow: { startHour: 2, durationHours: 3 },
      timeZone: 'Asia/Shanghai',
    });

    resolveCheck({
      status: 'available',
      currentVersion: '0.1.143',
      targetVersion: '0.1.146',
      channelChecked: true,
    });
    await expect(slowForceStatus).resolves.toMatchObject({
      state: 'available',
      targetVersion: '0.1.146',
      channelChecked: true,
      autoRelaunchOnIdle: true,
      autoUpdateWindow: { startHour: 2, durationHours: 3 },
    });
    ctx.handler.dispose();
  });
});

describe('installing once this computer is idle', () => {
  type IdleWait = 'tasks' | 'remote' | 'person' | 'unknown' | null;
  const whenIdle = { action: 'install', expectedVersion: '0.1.145', whenIdle: true };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setupIdle(initial: IdleWait, overrides: Partial<PeerAppUpdatePorts> = {}) {
    let wait: IdleWait = initial;
    const readIdleWait = vi.fn(async () => wait);
    const ctx = setup({ readIdleWait, ...overrides });
    const pass = async (ms: number) => {
      ctx.advanceNow(ms);
      await vi.advanceTimersByTimeAsync(ms);
    };
    return { ...ctx, readIdleWait, pass, setWait: (next: IdleWait) => { wait = next; } };
  }

  it('waits while someone needs the computer and installs on its own once it is idle', async () => {
    const ctx = setupIdle('tasks');
    await expect(ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      state: 'available',
      idleInstallSupported: true,
      idleInstall: { targetVersion: '0.1.145', waitingFor: 'tasks', requestedBy: 'Studio Mac' },
    });

    await ctx.pass(IDLE_INSTALL_CHECK_MS * 3);
    expect(ctx.apply).not.toHaveBeenCalled();

    ctx.setWait('person');
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      idleInstall: { waitingFor: 'person' },
    });

    ctx.setWait(null);
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledTimes(1);
    expect(ctx.apply.mock.calls[0]?.[0]).toMatchObject({ expectedVersion: '0.1.145', unattended: true });
    const relaunching = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(relaunching).toMatchObject({ state: 'relaunching', targetVersion: '0.1.145' });
    expect(relaunching).not.toHaveProperty('idleInstall');
    ctx.handler.dispose();
  });

  it('names no requester when this computer asked itself', async () => {
    const ctx = setupIdle('person');
    const waiting = await ctx.handler.handle(whenIdle, SELF_REQUESTER_ID, SELF_REQUESTER_ID);
    expect(waiting).toMatchObject({ idleInstall: { targetVersion: '0.1.145', waitingFor: 'person' } });
    expect(waiting).not.toHaveProperty('idleInstall.requestedBy');
    ctx.handler.dispose();
  });

  it('says what an idle install would wait for before anyone asks for one', async () => {
    const ctx = setupIdle('person');
    const status = { action: 'status' };
    const before = await ctx.handler.handle(status, 'ctrl-1', 'Studio Mac');
    expect(before).toMatchObject({ state: 'available', idleInstallSupported: true, idleBlockedBy: 'person' });
    expect(before).not.toHaveProperty('idleInstall');
    expect(ctx.readIdleWait).toHaveBeenLastCalledWith('ctrl-1', '0.1.145');

    ctx.setWait(null);
    await expect(ctx.handler.handle(status, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({ idleBlockedBy: null });
    ctx.handler.dispose();

    const manual = setupIdle(null, {
      readPolicy: () => ({ autoRelaunchOnIdle: false, autoUpdateWindow: null, unattendedInstallSupported: false }),
    });
    expect(await manual.handler.handle(status, 'ctrl-1', 'Studio Mac')).not.toHaveProperty('idleBlockedBy');
    manual.handler.dispose();
  });

  it('starts right away on an idle computer', async () => {
    const ctx = setupIdle(null);
    await expect(ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      state: 'downloading',
      targetVersion: '0.1.145',
    });
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledTimes(1);
    ctx.handler.dispose();
  });

  it('goes back to waiting when someone returns while the update downloads', async () => {
    const ctx = setupIdle(null);
    let returned = false;
    ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
      if (!returned) {
        returned = true;
        ctx.setWait('person');
      }
      return await options.beforeRelaunch()
        ? { status: 'relaunching', targetVersion: options.expectedVersion }
        : { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
    });
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    const waiting = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(waiting).toMatchObject({ state: 'available', idleInstall: { waitingFor: 'person' } });
    expect(waiting).not.toHaveProperty('lastErrorCode');

    ctx.setWait(null);
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledTimes(2);
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      state: 'relaunching',
    });
    ctx.handler.dispose();
  });

  it('waits again when the updater itself puts the unattended relaunch off', async () => {
    const ctx = setupIdle(null);
    ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
      await options.beforeRelaunch();
      ctx.setWait('tasks');
      return { status: 'failed', reason: 'deferred', errorCode: 'relaunch_not_started' };
    });
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      idleInstall: { waitingFor: 'tasks' },
    });
    ctx.handler.dispose();
  });

  it('installs the newest version when the channel moved on during the wait', async () => {
    const ctx = setupIdle('tasks');
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    ctx.setCheck({ status: 'ready', currentVersion: '0.1.143', targetVersion: '0.1.146' });
    ctx.setWait(null);
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply.mock.calls[0]?.[0]).toMatchObject({ expectedVersion: '0.1.146' });
    ctx.handler.dispose();
  });

  it('keeps waiting through an unreachable update feed and stops when there is nothing left to install', async () => {
    const ctx = setupIdle('tasks');
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    ctx.setCheck({ status: 'manifest_failed', currentVersion: '0.1.143' });
    ctx.setWait(null);
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      state: 'failed',
      idleInstall: { targetVersion: '0.1.145' },
    });
    const checksAfterFailure = ctx.check.mock.calls.length;
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    expect(ctx.check).toHaveBeenCalledTimes(checksAfterFailure);

    ctx.setCheck({ status: 'no_installable_update', currentVersion: '0.1.145' });
    await ctx.pass(IDLE_INSTALL_RECHECK_FAILED_MS);
    const status = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(status).toMatchObject({ state: 'up-to-date' });
    expect(status).not.toHaveProperty('idleInstall');
    expect(ctx.apply).not.toHaveBeenCalled();
    ctx.handler.dispose();
  });

  it('reports a failed download instead of silently waiting', async () => {
    const ctx = setupIdle(null);
    ctx.setApply(async () => ({ status: 'failed', reason: 'download failed', errorCode: 'download_failed' }));
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    const status = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(status).toMatchObject({ state: 'available', lastErrorCode: 'download_failed' });
    expect(status).not.toHaveProperty('idleInstall');

    ctx.setCheck({ status: 'downloading', currentVersion: '0.1.143', targetVersion: '0.1.145' });
    const retrying = await ctx.handler.handle({ action: 'status', forceRefresh: true }, 'ctrl-1', 'Studio Mac');
    expect(retrying).toMatchObject({ state: 'downloading' });
    expect(retrying).not.toHaveProperty('lastErrorCode');
    ctx.handler.dispose();
  });

  it('forgets the wait when it is cancelled, even while the update downloads', async () => {
    const ctx = setupIdle('person');
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    const cancelled = await ctx.handler.handle({ action: 'cancel-idle-install' }, 'ctrl-1', 'Studio Mac');
    expect(cancelled).toMatchObject({ state: 'available' });
    expect(cancelled).not.toHaveProperty('idleInstall');
    expect(cancelled).not.toHaveProperty('idleInstallDeclined');
    ctx.setWait(null);
    await ctx.pass(IDLE_INSTALL_CHECK_MS * 2);
    expect(ctx.apply).not.toHaveBeenCalled();

    let proceeded: boolean | null = null;
    ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
      await ctx.handler.handle({ action: 'cancel-idle-install' }, 'ctrl-1', 'Studio Mac');
      proceeded = await options.beforeRelaunch();
      return { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
    });
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(proceeded).toBe(false);
    const status = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(status).toMatchObject({ state: 'available' });
    expect(status).not.toHaveProperty('lastErrorCode');
    expect(status).not.toHaveProperty('idleInstall');
    ctx.handler.dispose();
  });

  it('waits for everyone who asked and lets each of them take back only their own request', async () => {
    const ctx = setupIdle('person');
    const cancel = { action: 'cancel-idle-install' };
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await expect(ctx.handler.handle(whenIdle, 'ctrl-2', 'MacBook')).resolves.toMatchObject({
      idleInstall: { requestedBy: 'Studio Mac' },
    });
    await expect(ctx.handler.handle(cancel, 'ctrl-3', 'iMac')).resolves.toMatchObject({
      idleInstall: { requestedBy: 'Studio Mac' },
    });
    await expect(ctx.handler.handle(cancel, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      idleInstall: { requestedBy: 'MacBook' },
    });

    const own = await ctx.handler.handle(whenIdle, SELF_REQUESTER_ID, SELF_REQUESTER_ID);
    expect(own).toHaveProperty('idleInstall');
    expect(own).not.toHaveProperty('idleInstall.requestedBy');
    await expect(ctx.handler.handle(cancel, 'ctrl-2', 'MacBook')).resolves.toHaveProperty('idleInstall');

    ctx.setWait(null);
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledTimes(1);
    ctx.handler.dispose();
  });

  it('tells every asking computer when it is called off here, until that computer asks again', async () => {
    const ctx = setupIdle('person');
    const status = { action: 'status' };
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.handler.handle(whenIdle, 'ctrl-2', 'MacBook');
    const own = await ctx.handler.handle({ action: 'cancel-idle-install' }, SELF_REQUESTER_ID, SELF_REQUESTER_ID);
    expect(own).not.toHaveProperty('idleInstall');
    expect(own).not.toHaveProperty('idleInstallDeclined');
    await expect(ctx.handler.handle(status, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({ idleInstallDeclined: true });
    await expect(ctx.handler.handle(status, 'ctrl-2', 'MacBook')).resolves.toMatchObject({ idleInstallDeclined: true });
    expect(await ctx.handler.handle(status, 'ctrl-3', 'iPhone')).not.toHaveProperty('idleInstallDeclined');

    const again = await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    expect(again).toMatchObject({ idleInstall: { requestedBy: 'Studio Mac' } });
    expect(again).not.toHaveProperty('idleInstallDeclined');
    await ctx.handler.handle({ action: 'cancel-idle-install' }, 'ctrl-1', 'Studio Mac');
    expect(await ctx.handler.handle(status, 'ctrl-1', 'Studio Mac')).not.toHaveProperty('idleInstallDeclined');
    await expect(ctx.handler.handle(status, 'ctrl-2', 'MacBook')).resolves.toMatchObject({ idleInstallDeclined: true });
    ctx.handler.dispose();
  });

  it('does not restart when it is called off here while the update downloads', async () => {
    const ctx = setupIdle(null);
    let proceeded: boolean | null = null;
    let whileDownloading: unknown = null;
    ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
      await ctx.handler.handle({ action: 'cancel-idle-install' }, SELF_REQUESTER_ID, SELF_REQUESTER_ID);
      whileDownloading = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
      proceeded = await options.beforeRelaunch();
      return { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
    });
    await expect(ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({ installing: true });
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(whileDownloading).toMatchObject({ state: 'downloading', idleInstallDeclined: true });
    expect(whileDownloading).not.toHaveProperty('installing');
    expect(proceeded).toBe(false);
    const status = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(status).toMatchObject({ state: 'available', idleInstallDeclined: true });
    expect(status).not.toHaveProperty('lastErrorCode');
    ctx.handler.dispose();
  });

  it('does not restart when it is called off here at the very last moment', async () => {
    const ctx = setupIdle(null);
    const answers: boolean[] = [];
    ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
      answers.push(await options.beforeRelaunch());
      await ctx.handler.handle({ action: 'cancel-idle-install' }, SELF_REQUESTER_ID, SELF_REQUESTER_ID);
      answers.push(options.beforeSpawn?.() ?? true);
      return { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
    });
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(answers).toEqual([true, false]);
    const status = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(status).toMatchObject({ state: 'available', idleInstallDeclined: true });
    expect(status).not.toHaveProperty('lastErrorCode');
    ctx.handler.dispose();
  });

  it.each([
    ['called off by the computer that asked', 'ctrl-1'],
    ['called off here', SELF_REQUESTER_ID],
    ['no longer allowed', null],
  ])('does not even start when it is %s right after it was accepted', async (_reason, calledOffBy) => {
    let allowed = true;
    const ctx = setupIdle(null, { allowsRequester: () => allowed });
    ctx.setCheck({ status: 'ready', currentVersion: '0.1.143', targetVersion: '0.1.145' });
    await expect(ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({ state: 'relaunching' });
    if (calledOffBy) {
      const calledOff = await ctx.handler.handle({ action: 'cancel-idle-install' }, calledOffBy, calledOffBy);
      expect(calledOff).toMatchObject({ state: 'ready' });
      expect(calledOff).not.toHaveProperty('installing');
    } else {
      allowed = false;
    }
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).not.toHaveBeenCalled();
    ctx.handler.dispose();
  });

  it('checks that the computer is idle for a request that comes back while a called off update downloads', async () => {
    const ctx = setupIdle(null);
    const cancel = { action: 'cancel-idle-install' };
    const answers: boolean[] = [];
    let isFirst = true;
    ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
      if (isFirst) {
        isFirst = false;
        await ctx.handler.handle(cancel, 'ctrl-1', 'Studio Mac');
        await expect(ctx.handler.handle(whenIdle, 'ctrl-2', 'MacBook')).resolves.toMatchObject({ installing: true });
        ctx.setWait('person');
      }
      answers.push(await options.beforeRelaunch());
      return answers.at(-1)
        ? { status: 'relaunching', targetVersion: options.expectedVersion }
        : { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
    });
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(answers).toEqual([false]);
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      idleInstall: { waitingFor: 'person', requestedBy: 'MacBook' },
    });

    ctx.setWait(null);
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(answers).toEqual([false, true]);
    ctx.handler.dispose();
  });

  it('asks for permission once more right before restarting', async () => {
    for (const stage of ['beforeRelaunch', 'beforeSpawn'] as const) {
      let allowed = true;
      const answers: boolean[] = [];
      const ctx = setupIdle(null, { allowsRequester: () => allowed });
      ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
        if (stage === 'beforeRelaunch') allowed = false;
        answers.push(await options.beforeRelaunch());
        allowed = false;
        answers.push(options.beforeSpawn?.() ?? true);
        return { status: 'failed', reason: 'cancelled', errorCode: 'relaunch_cancelled' };
      });
      await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
      await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
      expect(answers).toEqual([stage === 'beforeSpawn', false]);
      const status = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
      expect(status).toMatchObject({ state: 'available' });
      expect(status).not.toHaveProperty('idleInstall');
      ctx.handler.dispose();
    }
  });

  it('tells an accepted install apart from a download that this computer started itself', async () => {
    const ctx = setupIdle('person');
    ctx.setCheck({ status: 'downloading', currentVersion: '0.1.143', targetVersion: '0.1.145' });
    ctx.setBusy(async () => true);
    const own = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(own).toMatchObject({ state: 'downloading', idleInstallSupported: true, idleBlockedBy: 'person', busy: true });
    expect(own).not.toHaveProperty('installing');

    await expect(ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      state: 'downloading',
      idleInstall: { waitingFor: 'person' },
    });
    await ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-1', 'Studio Mac');
    const accepted = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(accepted).toMatchObject({ state: 'downloading', installing: true });
    expect(accepted).not.toHaveProperty('idleInstall');
    ctx.handler.dispose();
  });

  it('rejects an immediate install received during an account switch and preserves the active idle install', async () => {
    let switchingAccount = false;
    const ctx = setupIdle(null, {
      captureScope: () => switchingAccount ? () => false : () => !switchingAccount,
    });
    const immediate = { action: 'install', expectedVersion: whenIdle.expectedVersion };
    await expect(ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({ installing: true });

    switchingAccount = true;
    const result = await ctx.handler.handle(immediate, 'ctrl-2', 'iPhone').catch((error: unknown) => error);
    expect.soft(result).toMatchObject({
      code: 'PEER_APP_UPDATE_UNAVAILABLE',
    });
    switchingAccount = false;

    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ unattended: true }));
    ctx.handler.dispose();
  });

  it.each([
    { waitingFor: null, idleState: 'active' },
    { waitingFor: 'tasks', idleState: 'waiting' },
  ] as const)('rejects an immediate install from an old account generation and preserves the $idleState idle install', async ({ waitingFor }) => {
    let generation = 1;
    const ctx = setupIdle(waitingFor, {
      captureScope: () => {
        const capturedGeneration = generation;
        return () => capturedGeneration === generation;
      },
    });
    const manifest = Promise.withResolvers<PeerAppUpdateCheckResult>();
    ctx.check.mockImplementationOnce(() => manifest.promise);
    const pending = ctx.handler.handle(
      { action: 'install', expectedVersion: whenIdle.expectedVersion }, 'ctrl-1', 'Studio Mac',
    ).catch((error: unknown) => error);
    expect(ctx.check).toHaveBeenCalledTimes(1);

    generation++;
    await ctx.handler.handle(whenIdle, 'ctrl-2', 'iPhone');
    manifest.resolve({ status: 'available', currentVersion: '0.1.143', targetVersion: whenIdle.expectedVersion });
    expect.soft(await pending).toMatchObject({ code: 'PEER_APP_UPDATE_UNAVAILABLE' });

    if (waitingFor) {
      await expect.soft(ctx.handler.handle({ action: 'status' }, 'ctrl-2', 'iPhone')).resolves.toMatchObject({
        idleInstall: { targetVersion: whenIdle.expectedVersion, waitingFor, requestedBy: 'iPhone' },
      });
      expect(ctx.apply).not.toHaveBeenCalled();
      ctx.setWait(null);
      await ctx.pass(IDLE_INSTALL_CHECK_MS);
    }
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ unattended: true }));
    ctx.handler.dispose();
  });

  it('lets a plain install from any client replace the wait and go ahead at once', async () => {
    const ctx = setupIdle('tasks');
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await expect(ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-2', 'iPhone')).resolves.toEqual({
      version: 1,
      accepted: true,
      state: 'downloading',
      targetVersion: '0.1.145',
    });
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(ctx.apply).toHaveBeenCalledTimes(1);
    expect(ctx.apply.mock.calls[0]?.[0]).not.toHaveProperty('unattended');
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({ state: 'relaunching' });
    ctx.handler.dispose();
  });

  it.each(['before', 'during'])('goes ahead for a plain install that arrives %s the last idle check', async (moment) => {
    let allowed = true;
    const ctx = setupIdle(null, { allowsRequester: () => allowed });
    const installNow = async () => {
      allowed = false;
      await ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-2', 'iPhone');
    };
    const answers: boolean[] = [];
    ctx.setApply(async (options): Promise<PeerAppUpdateApplyResult> => {
      ctx.setWait('person');
      if (moment === 'before') await installNow();
      else ctx.readIdleWait.mockImplementationOnce(async () => {
        await installNow();
        return 'person';
      });
      answers.push(await options.beforeRelaunch(), options.beforeSpawn?.() ?? false);
      return { status: 'relaunching', targetVersion: options.expectedVersion };
    });
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    expect(answers).toEqual([true, true]);
    ctx.handler.dispose();
  });

  it('does not fall back to the wait when the plain install that replaced it fails', async () => {
    const ctx = setupIdle('tasks');
    ctx.setApply(async () => ({ status: 'failed', reason: 'download failed', errorCode: 'download_failed' }));
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    await ctx.handler.handle({ action: 'install', expectedVersion: '0.1.145' }, 'ctrl-2', 'iPhone');
    await ctx.pass(PEER_APP_UPDATE_APPLY_DELAY_MS);
    const status = await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac');
    expect(status).toMatchObject({ state: 'available', lastErrorCode: 'download_failed' });
    expect(status).not.toHaveProperty('idleInstall');
    ctx.setWait(null);
    await ctx.pass(IDLE_INSTALL_CHECK_MS * 2);
    expect(ctx.apply).toHaveBeenCalledTimes(1);
    ctx.handler.dispose();
  });

  it('stops waiting when the account, the permission or the time limit is gone', async () => {
    let allowed = true;
    const ctx = setupIdle('tasks', { allowsRequester: () => allowed });
    const waits = async () => 'idleInstall' in (await ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac') as object);

    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    allowed = false;
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    expect(await waits()).toBe(false);

    allowed = true;
    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    ctx.setOwnerCurrent(false);
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).rejects.toMatchObject({
      code: 'PEER_APP_UPDATE_UNAVAILABLE',
    });
    ctx.setOwnerCurrent(true);
    expect(await waits()).toBe(false);

    await ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac');
    ctx.advanceNow(IDLE_INSTALL_MAX_WAIT_MS);
    await ctx.pass(IDLE_INSTALL_CHECK_MS);
    expect(await waits()).toBe(false);
    expect(ctx.apply).not.toHaveBeenCalled();
    ctx.handler.dispose();
  });

  it('keeps waiting when nobody can tell whether the computer is in use', async () => {
    const ctx = setupIdle(null, { readIdleWait: async () => { throw new Error('probe failed'); } });
    await expect(ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      idleInstall: { waitingFor: 'unknown' },
    });
    await ctx.pass(IDLE_INSTALL_CHECK_MS * 2);
    expect(ctx.apply).not.toHaveBeenCalled();
    ctx.handler.dispose();
  });

  it('does not offer the wait where an update needs a password on that computer', async () => {
    const ctx = setupIdle(null, {
      readPolicy: () => ({ autoRelaunchOnIdle: false, autoUpdateWindow: null, unattendedInstallSupported: false }),
    });
    await expect(ctx.handler.handle({ action: 'status' }, 'ctrl-1', 'Studio Mac')).resolves.toMatchObject({
      idleInstallSupported: false,
    });
    await expect(ctx.handler.handle(whenIdle, 'ctrl-1', 'Studio Mac')).rejects.toThrow('[PEER_APP_UPDATE_UNSUPPORTED]');
    ctx.handler.dispose();
  });

  it('names what the computer is waiting for', async () => {
    const probes = (tasks: boolean, remote: boolean) => ({ tasksRunning: async () => tasks, remotelyUsed: () => remote });
    await expect(peerIdleWait(null, probes(false, false))).resolves.toBeNull();
    await expect(peerIdleWait('busy', probes(true, true))).resolves.toBe('tasks');
    await expect(peerIdleWait('busy', probes(false, true))).resolves.toBe('remote');
    await expect(peerIdleWait('recent-busy', probes(false, false))).resolves.toBe('tasks');
    await expect(peerIdleWait('user-active', probes(false, false))).resolves.toBe('person');
    await expect(peerIdleWait('recent-resume', probes(false, false))).resolves.toBe('person');
    await expect(peerIdleWait('screen-state-unknown', probes(false, false))).resolves.toBe('unknown');
  });
});

describe('R1 account generation at the Desktop update handler', () => {
  const version = '0.1.145';
  const immediate = { action: 'install', expectedVersion: version };
  const unattended = { ...immediate, whenIdle: true };
  const status = { action: 'status' };
  const manifestResult = { status: 'available', currentVersion: '0.1.143', targetVersion: version };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setupGenerations(readIdleWait: PeerAppUpdatePorts['readIdleWait'] = async () => 'tasks') {
    let generation = 1;
    const ctx = setup({
      readIdleWait,
      captureScope: () => {
        const captured = generation;
        return () => captured === generation;
      },
    });
    return { ...ctx, switchAccount: () => { generation++; } };
  }

  it('keeps the current waiting install when the previous immediate manifest rejects', async () => {
    const ctx = setupGenerations();
    try {
      const manifest = Promise.withResolvers<PeerAppUpdateCheckResult>();
      ctx.check.mockReturnValueOnce(manifest.promise);
      const oldRequest = ctx.handler.handle(immediate, 'account-a-peer', 'Old device').catch((error: unknown) => error);
      expect(ctx.check).toHaveBeenCalledTimes(1);
      ctx.switchAccount();
      await expect(ctx.handler.handle(unattended, 'account-b-peer', 'Current device')).resolves.toMatchObject({
        idleInstall: { targetVersion: version, requestedBy: 'Current device', waitingFor: 'tasks' },
      });
      const checkFailure = new Error('manifest unavailable');
      manifest.reject(checkFailure);
      expect(await oldRequest).toBe(checkFailure);
      await expect(ctx.handler.handle(status, 'account-b-peer', 'Current device')).resolves.toMatchObject({
        idleInstall: { targetVersion: version, requestedBy: 'Current device', waitingFor: 'tasks' },
      });
      expect(ctx.apply).not.toHaveBeenCalled();
    } finally {
      ctx.handler.dispose();
    }
  });

  it('backs a current immediate acceptance with a current install after account switch', async () => {
    const ctx = setupGenerations();
    try {
      await expect(ctx.handler.handle(immediate, 'account-a-peer', 'Old device')).resolves.toMatchObject({
        accepted: true, targetVersion: version,
      });
      ctx.switchAccount();
      await expect.soft(ctx.handler.handle(immediate, 'account-b-peer', 'Current device')).resolves.toMatchObject({
        accepted: true, targetVersion: version,
      });
      await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
      expect(ctx.apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedVersion: version }));
    } finally {
      ctx.handler.dispose();
    }
  });

  it('does not accept an immediate install by reauthorizing the previous account’s running updater', async () => {
    const ctx = setupGenerations();
    try {
      const download = Promise.withResolvers<void>();
      const update = Promise.withResolvers<PeerAppUpdateApplyResult>();
      ctx.setApply(async (options) => {
        await download.promise;
        const canRelaunch = await options.beforeRelaunch();
        update.resolve(canRelaunch && options.beforeSpawn?.()
          ? { status: 'relaunching' }
          : { status: 'failed', reason: 'account changed', errorCode: 'relaunch_cancelled' });
        return update.promise;
      });
      await ctx.handler.handle(immediate, 'account-a-peer', 'Old device');
      await vi.advanceTimersByTimeAsync(PEER_APP_UPDATE_APPLY_DELAY_MS);
      expect(ctx.apply).toHaveBeenCalledTimes(1);
      ctx.switchAccount();
      await expect.soft(ctx.handler.handle(immediate, 'account-b-peer', 'Current device')).rejects.toMatchObject({
        code: 'PEER_APP_UPDATE_BUSY',
      });
      download.resolve();
      await expect(update.promise).resolves.toMatchObject({ errorCode: 'relaunch_cancelled' });
    } finally {
      ctx.handler.dispose();
    }
  });

  it('does not publish a previous generation requester after its idle manifest arrives late', async () => {
    const ctx = setupGenerations();
    try {
      const manifest = Promise.withResolvers<PeerAppUpdateCheckResult>();
      ctx.check.mockReturnValueOnce(manifest.promise);
      const oldRequest = ctx.handler.handle(unattended, 'account-a-peer', 'Old device').catch((error: unknown) => error);
      expect(ctx.check).toHaveBeenCalledTimes(1);
      ctx.switchAccount();
      manifest.resolve(manifestResult);
      expect.soft(await oldRequest).toMatchObject({ code: 'PEER_APP_UPDATE_UNAVAILABLE' });
      const currentStatus = await ctx.handler.handle(status, 'account-b-peer', 'Current device');
      expect(currentStatus).not.toHaveProperty('idleInstall');
    } finally {
      ctx.handler.dispose();
    }
  });

  it('keeps the current waiting install after late force-refresh from the previous account', async () => {
    const ctx = setupGenerations(async () => 'not-ready');
    try {
      const manifest = Promise.withResolvers<PeerAppUpdateCheckResult>();
      ctx.check.mockReturnValueOnce(manifest.promise);
      const oldStatus = ctx.handler.handle({ ...status, forceRefresh: true }, 'account-a-peer', 'Old device')
        .catch((error: unknown) => error);
      expect(ctx.check).toHaveBeenCalledTimes(1);
      ctx.switchAccount();
      await expect(ctx.handler.handle(unattended, 'account-b-peer', 'Current device')).resolves.toMatchObject({
        idleInstall: { targetVersion: version, requestedBy: 'Current device' },
      });
      manifest.resolve({ ...manifestResult, targetVersion: '0.1.146', channelChecked: true });
      const oldReceipt = await oldStatus;
      expect.soft(oldReceipt).toMatchObject({ code: 'PEER_APP_UPDATE_UNAVAILABLE' });
      expect.soft(oldReceipt).not.toHaveProperty('idleInstall.requestedBy');
      const currentStatus = await ctx.handler.handle(status, 'account-b-peer', 'Current device');
      expect(currentStatus).toMatchObject({
        targetVersion: version,
        idleInstall: { targetVersion: version, requestedBy: 'Current device' },
      });
    } finally {
      ctx.handler.dispose();
    }
  });

  it('does not reveal an old requester to the new account when a current requester cancels', async () => {
    const ctx = setupGenerations();
    try {
      const manifest = Promise.withResolvers<PeerAppUpdateCheckResult>();
      ctx.check.mockReturnValueOnce(manifest.promise);
      const oldRequest = ctx.handler.handle(unattended, 'account-a-peer', 'Old device').catch((error: unknown) => error);
      expect(ctx.check).toHaveBeenCalledTimes(1);
      ctx.switchAccount();
      await expect(ctx.handler.handle(unattended, 'account-b-peer', 'Current device')).resolves.toMatchObject({
        idleInstall: { targetVersion: version, requestedBy: 'Current device' },
      });
      manifest.resolve(manifestResult);
      expect.soft(await oldRequest).toMatchObject({ code: 'PEER_APP_UPDATE_UNAVAILABLE' });
      const cancelled = await ctx.handler.handle({ action: 'cancel-idle-install' }, 'account-b-peer', 'Current device');
      expect(cancelled).not.toHaveProperty('idleInstall');
    } finally {
      ctx.handler.dispose();
    }
  });

  it('hides an existing idle requester as soon as its generation ends', async () => {
    const ctx = setupGenerations();
    try {
      await ctx.handler.handle(unattended, 'account-a-peer', 'Old device');
      ctx.switchAccount();
      await expect(ctx.handler.handle(status, 'account-b-peer', 'Current device')).resolves.not.toHaveProperty('idleInstall');
    } finally {
      ctx.handler.dispose();
    }
  });

  it('rejects an old status reply after the activity probe even when the manifest was current', async () => {
    const ctx = setupGenerations();
    try {
      const activity = Promise.withResolvers<boolean>();
      ctx.setBusy(() => activity.promise);
      const oldStatus = ctx.handler.handle(status, 'account-a-peer', 'Old device').catch((error: unknown) => error);
      await vi.waitFor(() => expect(ctx.isBusy).toHaveBeenCalledTimes(1));
      ctx.switchAccount();
      ctx.setBusy(async () => false);
      await ctx.handler.handle(unattended, 'account-b-peer', 'Current device');
      activity.resolve(false);
      expect(await oldStatus).toMatchObject({ code: 'PEER_APP_UPDATE_UNAVAILABLE' });
    } finally {
      ctx.handler.dispose();
    }
  });
});
