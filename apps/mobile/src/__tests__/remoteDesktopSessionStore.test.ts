import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { __testing as authOwnerTesting, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { MachineStatusInvoker } from '@/device-link/machineStatusStore';
import {
  canLockMobileRemoteDesktop,
  forceStopMobileRemoteDesktop,
  lockMobileRemoteDesktopScreen,
  MOBILE_REMOTE_DESKTOP_SESSION_COOLDOWN_MS,
  mobileRemoteDesktopSessionStore,
  probeMobileRemoteDesktopSessions,
  probeMobileRemoteDesktopSessionsBatch,
  syncMobileRemoteDesktopPeers,
} from '@/device-link/remoteDesktopSessionStore';

describe('mobileRemoteDesktopSessionStore', () => {
  beforeEach(() => {
    authOwnerTesting.reset();
    setMobileAuthOwner('account-a');
    mobileRemoteDesktopSessionStore.resetForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('probes sessions, respects cooldown, marks legacy peers unsupported, and clears on account switch', async () => {
    let clock = 10_000;
    const invoke = vi.fn(async (deviceId: string, channel: string, args?: unknown[]) => {
      expect(channel).toBe(REMOTE_DESKTOP_CHANNEL);
      expect(args).toEqual([{ op: 'sessions' }]);
      if (deviceId === 'legacy-mac') {
        throw new DeviceLinkError('INTERNAL', 'INVALID_REQUEST');
      }
      if (deviceId === 'legacy-0198') {
        throw new DeviceLinkError('INTERNAL', 'INVALID_LEASE');
      }
      return {
        sessions: [
          {
            peerDeviceId: 'controller-mac',
            displayIds: ['display:1'],
            controlling: true,
            kind: 'desktop',
          },
        ],
      };
    }) as unknown as MachineStatusInvoker;

    const first = await probeMobileRemoteDesktopSessions(invoke, 'mac-1', { now: () => clock });
    expect(first).toEqual({
      kind: 'ready',
      sessions: [
        {
          peerDeviceId: 'controller-mac',
          displayIds: ['display:1'],
          controlling: true,
          kind: 'desktop',
        },
      ],
      fetchedAt: 10_000,
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    clock += MOBILE_REMOTE_DESKTOP_SESSION_COOLDOWN_MS - 1;
    await probeMobileRemoteDesktopSessions(invoke, 'mac-1', { now: () => clock });
    expect(invoke).toHaveBeenCalledTimes(1);

    const legacy = await probeMobileRemoteDesktopSessions(invoke, 'legacy-mac', { now: () => clock });
    expect(legacy.kind).toBe('unsupported');

    const legacyLease = await probeMobileRemoteDesktopSessions(invoke, 'legacy-0198', { now: () => clock });
    expect(legacyLease.kind).toBe('unsupported');

    setMobileAuthOwner('account-b');
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.size).toBe(0);
  });

  it('supports forceStop (optimistically updating cached sessions) and standalone lockScreen', async () => {
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
      expect(channel).toBe(REMOTE_DESKTOP_CHANNEL);
      const req = args?.[0] as { op?: string; peerDeviceId?: string; lockScreen?: boolean };
      if (req.op === 'sessions') {
        return {
          sessions: [
            { peerDeviceId: 'peer-a', displayIds: ['display:1'], controlling: true, kind: 'desktop' },
            { peerDeviceId: 'peer-b', displayIds: ['display:1'], controlling: false, kind: 'desktop' },
          ],
        };
      }
      if (req.op === 'forceStop') {
        return { stopped: 1, locked: Boolean(req.lockScreen) };
      }
      if (req.op === 'lockScreen') {
        return { locked: true };
      }
      throw new Error('unexpected');
    }) as unknown as MachineStatusInvoker;

    await probeMobileRemoteDesktopSessionsBatch(invoke, ['mac-1'], { force: true });
    const singleStop = await forceStopMobileRemoteDesktop(invoke, 'mac-1', { peerDeviceId: 'peer-a' });
    expect(singleStop).toEqual({ ok: true, stopped: 1, locked: false });
    const afterSingle = mobileRemoteDesktopSessionStore.getSnapshot().entries.get('mac-1');
    expect(afterSingle?.kind === 'ready' ? afterSingle.sessions.map((s) => s.peerDeviceId) : []).toEqual(['peer-b']);

    const stopAllAndLock = await forceStopMobileRemoteDesktop(invoke, 'mac-1', { lockScreen: true });
    expect(stopAllAndLock).toEqual({ ok: true, stopped: 1, locked: true });
    const afterAll = mobileRemoteDesktopSessionStore.getSnapshot().entries.get('mac-1');
    expect(afterAll?.kind === 'ready' ? afterAll.sessions : null).toEqual([]);

    const lockResult = await lockMobileRemoteDesktopScreen(invoke, 'mac-1');
    expect(lockResult).toEqual({ ok: true, locked: true });
  });

  it('keeps transient and DESKTOP_UNAVAILABLE errors recoverable instead of marking peers unsupported, and drops stale probes after forceStop', async () => {
    let clock = 50_000;
    let releaseSlowProbe!: (value: unknown) => void;
    let callIdx = 0;
    const invoke = vi.fn(async (deviceId: string, _channel: string, args?: unknown[]) => {
      const op = (args?.[0] as { op?: string })?.op;
      if (deviceId === 'flaky-mac' && op === 'sessions') {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            sessions: [{ peerDeviceId: 'peer-1', displayIds: ['1'], controlling: true, kind: 'desktop' }],
          };
        }
        if (callIdx === 2) {
          throw new Error('network timeout');
        }
        if (callIdx === 3) {
          throw new DeviceLinkError('INTERNAL', 'DESKTOP_UNAVAILABLE');
        }
        return new Promise((resolve) => {
          releaseSlowProbe = resolve;
        });
      }
      if (deviceId === 'flaky-mac' && op === 'forceStop') {
        return { stopped: 1, locked: false };
      }
      throw new DeviceLinkError('INTERNAL', 'INVALID_LEASE');
    }) as unknown as MachineStatusInvoker;

    const initial = await probeMobileRemoteDesktopSessions(invoke, 'flaky-mac', { now: () => clock });
    expect(initial.kind).toBe('ready');

    clock += MOBILE_REMOTE_DESKTOP_SESSION_COOLDOWN_MS + 1;
    const afterNetworkErr = await probeMobileRemoteDesktopSessions(invoke, 'flaky-mac', { now: () => clock });
    expect(afterNetworkErr.kind).toBe('ready');

    const afterForceUnavailable = await probeMobileRemoteDesktopSessions(invoke, 'flaky-mac', {
      force: true,
      now: () => clock,
    });
    expect(afterForceUnavailable.kind).toBe('unavailable');

    const slowProbe = probeMobileRemoteDesktopSessions(invoke, 'flaky-mac', {
      force: true,
      now: () => clock,
    });
    await Promise.resolve();
    const stopRes = await forceStopMobileRemoteDesktop(invoke, 'flaky-mac');
    expect(stopRes).toEqual({ ok: true, stopped: 1, locked: false });
    releaseSlowProbe({
      sessions: [{ peerDeviceId: 'stale-peer', displayIds: ['1'], controlling: true, kind: 'desktop' }],
    });
    await slowProbe;
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('flaky-mac')?.kind).toBe(
      'unavailable',
    );
  });

  it('marks DESKTOP_DISABLED peers as disabled, disables lock-screen eligibility, and recovers once re-enabled', async () => {
    let clock = 20_000;
    let enabled = true;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
      expect(channel).toBe(REMOTE_DESKTOP_CHANNEL);
      const op = (args?.[0] as { op?: string })?.op;
      if (!enabled) {
        throw new DeviceLinkError('INTERNAL', 'DESKTOP_DISABLED');
      }
      if (op === 'sessions') {
        return {
          sessions: [{ peerDeviceId: 'peer-1', displayIds: ['display:1'], controlling: true, kind: 'desktop' }],
        };
      }
      if (op === 'lockScreen') {
        return { locked: true };
      }
      throw new Error('unexpected');
    }) as unknown as MachineStatusInvoker;

    const ready = await probeMobileRemoteDesktopSessions(invoke, 'mac-disabled', { now: () => clock });
    expect(ready.kind).toBe('ready');
    expect(canLockMobileRemoteDesktop(true, ready)).toBe(true);

    enabled = false;
    clock += MOBILE_REMOTE_DESKTOP_SESSION_COOLDOWN_MS + 1;
    const disabled = await probeMobileRemoteDesktopSessions(invoke, 'mac-disabled', { now: () => clock });
    expect(disabled).toEqual({ kind: 'disabled', fetchedAt: clock });
    expect(canLockMobileRemoteDesktop(true, disabled)).toBe(false);
    expect(canLockMobileRemoteDesktop(true, { kind: 'unsupported', fetchedAt: clock })).toBe(false);
    expect(canLockMobileRemoteDesktop(true, { kind: 'unavailable', fetchedAt: clock })).toBe(true);

    enabled = true;
    const recovered = await probeMobileRemoteDesktopSessions(invoke, 'mac-disabled', {
      force: true,
      now: () => clock + 1_000,
    });
    expect(recovered.kind).toBe('ready');
    expect(canLockMobileRemoteDesktop(true, recovered)).toBe(true);

    enabled = false;
    const lockAttempt = await lockMobileRemoteDesktopScreen(invoke, 'mac-disabled');
    expect(lockAttempt).toEqual({ ok: false, code: 'DESKTOP_DISABLED' });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('mac-disabled')?.kind).toBe('disabled');
  });

  it('marks desktop peers disabled when sessions or lockScreen returns DESKTOP_UNAVAILABLE and capabilities reports enabled=false', async () => {
    let clock = 30_000;
    let enabled = true;
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const op = (args?.[0] as { op?: string })?.op;
      if (op === 'capabilities') {
        return { version: 1, enabled, canControl: enabled, platform: 'darwin', displays: [] };
      }
      if (!enabled) {
        throw new DeviceLinkError('INTERNAL', 'DESKTOP_UNAVAILABLE');
      }
      if (op === 'sessions') return { sessions: [] };
      if (op === 'lockScreen') return { locked: true };
      throw new Error('unexpected');
    }) as unknown as MachineStatusInvoker;

    const ready = await probeMobileRemoteDesktopSessions(invoke, 'desktop-off', { now: () => clock });
    expect(ready.kind).toBe('ready');

    enabled = false;
    clock += MOBILE_REMOTE_DESKTOP_SESSION_COOLDOWN_MS + 1;
    const disabled = await probeMobileRemoteDesktopSessions(invoke, 'desktop-off', { now: () => clock });
    expect(disabled.kind).toBe('disabled');
    expect(canLockMobileRemoteDesktop(true, disabled)).toBe(false);

    enabled = true;
    const recovered = await probeMobileRemoteDesktopSessions(invoke, 'desktop-off', { force: true, now: () => clock + 1_000 });
    expect(recovered.kind).toBe('ready');

    enabled = false;
    const lockAttempt = await lockMobileRemoteDesktopScreen(invoke, 'desktop-off');
    expect(lockAttempt).toEqual({ ok: false, code: 'DESKTOP_DISABLED' });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-off')?.kind).toBe('disabled');
  });

  it('ignores stale lockScreen disabled replies after the device goes offline and reconnects ready', async () => {
    const initialProbeInvoke = vi.fn(async () => ({ version: 1, sessions: [] })) as unknown as MachineStatusInvoker;
    await probeMobileRemoteDesktopSessions(
      initialProbeInvoke,
      'desktop-reconnect',
      { now: () => 1_000 },
    );
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-reconnect')?.kind).toBe('ready');

    let rejectLock!: (error: Error) => void;
    const lockInvoke = vi.fn(
      () => new Promise<unknown>((_resolve, reject) => {
        rejectLock = reject;
      }),
    ) as unknown as MachineStatusInvoker;
    const lockPromise = lockMobileRemoteDesktopScreen(lockInvoke, 'desktop-reconnect');

    syncMobileRemoteDesktopPeers([{ deviceId: 'desktop-reconnect', online: false }], { loaded: true });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-reconnect')).toBeUndefined();

    const probeSpy = vi.fn(async () => ({ version: 1, sessions: [] }));
    const probeInvoke = probeSpy as unknown as MachineStatusInvoker;
    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-reconnect', { now: () => 2_000 });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-reconnect')?.kind).toBe('ready');

    rejectLock(new Error('DESKTOP_DISABLED'));
    const result = await lockPromise;
    expect(result).toEqual({ ok: false, code: 'DESKTOP_DISABLED' });
    const entry = mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-reconnect');
    expect(entry?.kind).toBe('ready');
    expect(canLockMobileRemoteDesktop(true, entry)).toBe(true);

    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-reconnect', { now: () => 20_000 });
    expect(probeSpy).toHaveBeenCalledTimes(2);
  });

  it('ignores stale lockScreen capabilities disabled reply when device reconnects during recheck', async () => {
    const initialProbeInvoke = vi.fn(async () => ({ version: 1, sessions: [] })) as unknown as MachineStatusInvoker;
    await probeMobileRemoteDesktopSessions(
      initialProbeInvoke,
      'desktop-cap-race',
      { now: () => 1_000 },
    );

    let resolveCapabilities!: (value: unknown) => void;
    const lockInvoke = vi.fn(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const op = (args?.[0] as { op?: string } | undefined)?.op;
      if (op === 'lockScreen') {
        throw new Error('DESKTOP_UNAVAILABLE');
      }
      return new Promise<unknown>((resolve) => {
        resolveCapabilities = resolve;
      });
    }) as unknown as MachineStatusInvoker;

    const lockPromise = lockMobileRemoteDesktopScreen(lockInvoke, 'desktop-cap-race');
    await vi.waitFor(() => {
      expect(resolveCapabilities).toBeDefined();
    });

    syncMobileRemoteDesktopPeers([{ deviceId: 'desktop-cap-race', online: false }], { loaded: true });
    const probeSpy = vi.fn(async () => ({ version: 1, sessions: [] }));
    const probeInvoke = probeSpy as unknown as MachineStatusInvoker;
    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-cap-race', { now: () => 2_000 });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-cap-race')?.kind).toBe('ready');

    resolveCapabilities({ version: 1, enabled: false });
    const result = await lockPromise;
    expect(result).toEqual({ ok: false, code: 'DESKTOP_DISABLED' });
    const entry = mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-cap-race');
    expect(entry?.kind).toBe('ready');
    expect(canLockMobileRemoteDesktop(true, entry)).toBe(true);

    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-cap-race', { now: () => 20_000 });
    expect(probeSpy).toHaveBeenCalledTimes(2);
  });

  it('invalidates an uncached in-flight lockScreen when peer goes offline before first probe completes', async () => {
    let rejectLock!: (error: Error) => void;
    const lockInvoke = vi.fn(
      () => new Promise<unknown>((_resolve, reject) => {
        rejectLock = reject;
      }),
    ) as unknown as MachineStatusInvoker;

    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-uncached-lock')).toBeUndefined();
    const lockPromise = lockMobileRemoteDesktopScreen(lockInvoke, 'desktop-uncached-lock');

    syncMobileRemoteDesktopPeers([{ deviceId: 'desktop-uncached-lock', online: false }], { loaded: true });
    const probeSpy = vi.fn(async () => ({ version: 1, sessions: [] }));
    const probeInvoke = probeSpy as unknown as MachineStatusInvoker;
    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-uncached-lock', { now: () => 2_000 });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-uncached-lock')?.kind).toBe('ready');

    rejectLock(new Error('DESKTOP_DISABLED'));
    const result = await lockPromise;
    expect(result).toEqual({ ok: false, code: 'DESKTOP_DISABLED' });
    const entry = mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-uncached-lock');
    expect(entry?.kind).toBe('ready');
    expect(canLockMobileRemoteDesktop(true, entry)).toBe(true);

    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-uncached-lock', { now: () => 20_000 });
    expect(probeSpy).toHaveBeenCalledTimes(2);
  });

  it('invalidates an uncached in-flight lockScreen capabilities check when peer drops from directory before first probe completes', async () => {
    let resolveCapabilities!: (reply: unknown) => void;
    const lockInvoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const op = (args?.[0] as { op?: string } | undefined)?.op;
      if (op === 'lockScreen') {
        throw new Error('DESKTOP_UNAVAILABLE');
      }
      return new Promise<unknown>((resolve) => {
        resolveCapabilities = resolve;
      });
    }) as unknown as MachineStatusInvoker;

    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-uncached-cap')).toBeUndefined();
    const lockPromise = lockMobileRemoteDesktopScreen(lockInvoke, 'desktop-uncached-cap');
    await vi.waitFor(() => {
      expect(resolveCapabilities).toBeDefined();
    });

    syncMobileRemoteDesktopPeers([], { loaded: true });
    const probeSpy = vi.fn(async () => ({ version: 1, sessions: [] }));
    const probeInvoke = probeSpy as unknown as MachineStatusInvoker;
    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-uncached-cap', { now: () => 2_000 });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-uncached-cap')?.kind).toBe('ready');

    resolveCapabilities({ version: 1, enabled: false });
    const result = await lockPromise;
    expect(result).toEqual({ ok: false, code: 'DESKTOP_DISABLED' });
    const entry = mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-uncached-cap');
    expect(entry?.kind).toBe('ready');
    expect(canLockMobileRemoteDesktop(true, entry)).toBe(true);

    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-uncached-cap', { now: () => 20_000 });
    expect(probeSpy).toHaveBeenCalledTimes(2);
  });

  it('ignores out-of-order lockScreen DESKTOP_DISABLED reply after a newer same-connection probe writes ready', async () => {
    let rejectLock!: (error: Error) => void;
    const lockInvoke = vi.fn(
      () => new Promise<unknown>((_resolve, reject) => {
        rejectLock = reject;
      }),
    ) as unknown as MachineStatusInvoker;

    const lockPromise = lockMobileRemoteDesktopScreen(lockInvoke, 'desktop-ooo-direct');

    const probeSpy = vi.fn(async () => ({ version: 1, sessions: [] }));
    const probeInvoke = probeSpy as unknown as MachineStatusInvoker;
    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-ooo-direct', { force: true, now: () => 2_000 });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-ooo-direct')?.kind).toBe('ready');

    rejectLock(new Error('DESKTOP_DISABLED'));
    const result = await lockPromise;
    expect(result).toEqual({ ok: false, code: 'DESKTOP_DISABLED' });
    const entry = mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-ooo-direct');
    expect(entry?.kind).toBe('ready');
    expect(canLockMobileRemoteDesktop(true, entry)).toBe(true);

    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-ooo-direct', { now: () => 20_000 });
    expect(probeSpy).toHaveBeenCalledTimes(2);
  });

  it('ignores out-of-order lockScreen capabilities disabled reply after a newer same-connection probe writes ready', async () => {
    let resolveCapabilities!: (reply: unknown) => void;
    const lockInvoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const op = (args?.[0] as { op?: string } | undefined)?.op;
      if (op === 'lockScreen') {
        throw new Error('DESKTOP_UNAVAILABLE');
      }
      return new Promise<unknown>((resolve) => {
        resolveCapabilities = resolve;
      });
    }) as unknown as MachineStatusInvoker;

    const lockPromise = lockMobileRemoteDesktopScreen(lockInvoke, 'desktop-ooo-cap');
    await vi.waitFor(() => {
      expect(resolveCapabilities).toBeDefined();
    });

    const probeSpy = vi.fn(async () => ({ version: 1, sessions: [] }));
    const probeInvoke = probeSpy as unknown as MachineStatusInvoker;
    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-ooo-cap', { force: true, now: () => 2_000 });
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-ooo-cap')?.kind).toBe('ready');

    resolveCapabilities({ version: 1, enabled: false });
    const result = await lockPromise;
    expect(result).toEqual({ ok: false, code: 'DESKTOP_DISABLED' });
    const entry = mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-ooo-cap');
    expect(entry?.kind).toBe('ready');
    expect(canLockMobileRemoteDesktop(true, entry)).toBe(true);

    await probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-ooo-cap', { now: () => 20_000 });
    expect(probeSpy).toHaveBeenCalledTimes(2);
  });

  it('allows a newer in-flight probe to restore ready after an older lockScreen reports disabled', async () => {
    let rejectLock!: (error: Error) => void;
    let resolveProbe!: (reply: unknown) => void;
    const lockInvoke = vi.fn(
      () => new Promise<unknown>((_resolve, reject) => {
        rejectLock = reject;
      }),
    ) as unknown as MachineStatusInvoker;
    const probeInvoke = vi.fn(
      () => new Promise<unknown>((resolve) => {
        resolveProbe = resolve;
      }),
    ) as unknown as MachineStatusInvoker;

    const lockPromise = lockMobileRemoteDesktopScreen(lockInvoke, 'desktop-newer-inflight');
    const probePromise = probeMobileRemoteDesktopSessions(probeInvoke, 'desktop-newer-inflight', {
      force: true,
      now: () => 2_000,
    });

    rejectLock(new Error('DESKTOP_DISABLED'));
    await lockPromise;
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-newer-inflight')?.kind).toBe('disabled');

    resolveProbe({ version: 1, sessions: [] });
    const entry = await probePromise;
    expect(entry.kind).toBe('ready');
    expect(mobileRemoteDesktopSessionStore.getSnapshot().entries.get('desktop-newer-inflight')?.kind).toBe('ready');
  });
});
