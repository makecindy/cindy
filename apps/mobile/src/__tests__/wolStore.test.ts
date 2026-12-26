import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, readWolPeerLinkIdentity, WOL_PEER_VERDICT_TTL_MS, WOL_WAKE_CHANNEL, type DeviceView } from '@cindy/device-link';
import { toDeviceListItems } from '@/device-link/devices';
import { probeDeviceListLive } from '@/device-link/deviceListLiveProbe';
import type { MachineStatusInvoker } from '@/device-link/machineStatusStore';
import {
  clearMobileWolTimeout,
  deriveMobileRemotePowerActions,
  deriveMobileWolTargets,
  mobileWolStore,
  probeMobileWolProxies,
  requestMobileRemotePower,
  syncMobileWolOnlineDevices,
  wakeMobileOfflineDevice,
  type MobileWolPeerReader,
} from '@/device-link/wolStore';

function makeDevice(device: Partial<DeviceView> & { deviceId: string }): DeviceView {
  return {
    name: device.name ?? device.deviceId,
    platform: device.platform ?? 'darwin',
    app: 'cindy',
    appVersion: '1.0.0',
    lastSeenAt: null,
    online: device.online ?? false,
    busy: false,
    remoteControlEnabled: device.remoteControlEnabled ?? true,
    isSelf: false,
    ...device,
  };
}

describe('Mobile wolStore', () => {
  afterEach(() => {
    mobileWolStore.resetForTests();
    vi.useRealTimers();
  });

  it('probes online proxies, derives wakeable offline targets, and clears waiting state when target comes online', async () => {
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[], options?: { background?: boolean }) => {
      expect(channel).toBe(WOL_WAKE_CHANNEL);
      const req = args?.[0] as { op?: string; targetDeviceId?: string };
      if (req.op === 'probe') {
        expect(options?.background).toBe(true);
        return {
          version: 1,
          selfSubnets: ['192.168.1.0/24'],
          wakeableTargets: [{ deviceId: 'offline-pc', subnetCidrs: ['192.168.1.0/24'], updatedAt: 100 }],
          remotePowerEnabled: false,
        };
      }
      if (req.op === 'wake' && req.targetDeviceId === 'offline-pc') {
        expect(options?.background).toBe(false);
        return {
          version: 1,
          targetDeviceId: 'offline-pc',
          proxyDeviceId: 'online-mac',
          alreadyOnline: false,
          packetsSent: 1,
          port: 9,
          subnetCidrs: ['192.168.1.0/24'],
          sentAt: 200,
        };
      }
      throw new Error('unexpected');
    }) as unknown as MachineStatusInvoker;

    await probeMobileWolProxies(invoke, ['online-mac'], { force: true });

    const rows = toDeviceListItems(
      [
        makeDevice({ deviceId: 'online-mac', online: true, platform: 'darwin' }),
        makeDevice({ deviceId: 'offline-pc', online: false, platform: 'win32' }),
      ],
      1_700_000_000_000,
    );
    const beforeWake = deriveMobileWolTargets(
      rows,
      mobileWolStore.getSnapshot().proxyEntries,
      mobileWolStore.getSnapshot().wakePhases,
    );
    expect(beforeWake.get('offline-pc')).toEqual({
      deviceId: 'offline-pc',
      canWake: true,
      proxyDeviceIds: ['online-mac'],
      proxyUpdateRequired: false,
      phase: 'idle',
    });

    const wakeResult = await wakeMobileOfflineDevice(invoke, 'offline-pc', ['online-mac']);
    expect(wakeResult).toEqual({
      ok: true,
      alreadyOnline: false,
      proxyDeviceId: 'online-mac',
      packetsSent: 1,
    });
    expect(mobileWolStore.getSnapshot().wakePhases.get('offline-pc')).toBe('waiting');

    syncMobileWolOnlineDevices(
      [{ deviceId: 'online-mac', online: true }, { deviceId: 'offline-pc', online: true }],
      { loaded: true },
    );
    expect(mobileWolStore.getSnapshot().wakePhases.has('offline-pc')).toBe(false);
  });

  it('surfaces WOL_PROXY_UPDATE_REQUIRED only for legacy allowlist rejections, not transport policy denials', async () => {
    const invoke = vi.fn(async (deviceId: string) => {
      if (deviceId === 'policy-mac') {
        throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Encrypted transport required');
      }
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`);
    }) as unknown as MachineStatusInvoker;

    await probeMobileWolProxies(invoke, ['policy-mac'], { force: true });
    const policyRows = toDeviceListItems(
      [
        makeDevice({ deviceId: 'policy-mac', online: true, platform: 'darwin' }),
        makeDevice({ deviceId: 'offline-pc', online: false, platform: 'win32' }),
      ],
      1_700_000_000_000,
    );
    expect(mobileWolStore.getSnapshot().proxyEntries.get('policy-mac')?.kind).toBe('unavailable');
    expect(
      deriveMobileWolTargets(
        policyRows,
        mobileWolStore.getSnapshot().proxyEntries,
        mobileWolStore.getSnapshot().wakePhases,
      ).get('offline-pc'),
    ).toBeUndefined();

    await probeMobileWolProxies(invoke, ['legacy-mac'], { force: true });

    const rows = toDeviceListItems(
      [
        makeDevice({ deviceId: 'legacy-mac', online: true, platform: 'darwin' }),
        makeDevice({ deviceId: 'offline-pc', online: false, platform: 'win32' }),
      ],
      1_700_000_000_000,
    );
    const derived = deriveMobileWolTargets(
      rows,
      mobileWolStore.getSnapshot().proxyEntries,
      mobileWolStore.getSnapshot().wakePhases,
    );
    expect(derived.get('offline-pc')).toMatchObject({
      canWake: false,
      proxyDeviceIds: [],
      proxyUpdateRequired: true,
    });

    const wakeResult = await wakeMobileOfflineDevice(invoke, 'offline-pc', ['legacy-mac']);
    expect(wakeResult).toEqual({ ok: false, errorCode: 'WOL_PROXY_UPDATE_REQUIRED' });
  });

  it('asks an older proxy once per link identity and directory version from the device list probe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const calls: Record<string, string[]> = {};
    let legacySupportsWol = false;
    const invoke = vi.fn(async (deviceId: string, _channel: string, args?: unknown[]) => {
      const op = (args?.[0] as { op: string }).op;
      (calls[deviceId] ??= []).push(op);
      if (deviceId === 'legacy-mac' && legacySupportsWol) {
        return { version: 1, selfSubnets: [], wakeableTargets: [], remotePowerEnabled: false };
      }
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`);
    }) as unknown as MachineStatusInvoker;
    const carrier = { epoch: 4, generation: 2 };
    const connection = {
      getConnectionEpoch: () => carrier.epoch,
      getPeerLinkGeneration: () => carrier.generation,
    };
    const linkSource = { connectionFor: () => connection };
    let directoryVersion: string | null = '0.1.157';
    const readWolPeer: MobileWolPeerReader = (deviceId) => ({
      link: readWolPeerLinkIdentity(linkSource, deviceId),
      appVersion: directoryVersion,
    });
    const listRound = async (force: boolean) => {
      await probeDeviceListLive(invoke, [], [], { force, wolProxyTargets: ['legacy-mac'], readWolPeer });
      vi.advanceTimersByTime(16_000);
    };

    for (let round = 0; round < 6; round += 1) await listRound(round % 2 === 0);
    expect(calls['legacy-mac']).toEqual(['probe']);
    expect(mobileWolStore.getSnapshot().proxyEntries.get('legacy-mac')?.kind).toBe('update-required');

    directoryVersion = null;
    await listRound(true);
    expect(calls['legacy-mac']).toHaveLength(1);

    carrier.generation += 1;
    for (let round = 0; round < 3; round += 1) await listRound(false);
    carrier.epoch += 1;
    for (let round = 0; round < 3; round += 1) await listRound(true);
    expect(calls['legacy-mac']).toEqual(['probe', 'probe', 'probe']);

    directoryVersion = '0.1.161';
    legacySupportsWol = true;
    await listRound(false);
    expect(calls['legacy-mac']).toHaveLength(4);
    expect(mobileWolStore.getSnapshot().proxyEntries.get('legacy-mac')?.kind).toBe('ready');

    for (let round = 0; round < 3; round += 1) {
      await probeDeviceListLive(invoke, [], [], { wolProxyTargets: ['other-legacy'] });
      vi.advanceTimersByTime(16_000);
    }
    expect(calls['other-legacy']).toEqual(['probe', 'probe', 'probe']);
  });
  it('asks again right away, inside the cooldown, once the update-required verdict no longer holds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    let probes = 0;
    const invoke = vi.fn(async () => {
      probes += 1;
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`);
    }) as unknown as MachineStatusInvoker;
    const connection = { getConnectionEpoch: () => 4, getPeerLinkGeneration: () => 1 };
    let version = '0.1.157';
    const readWolPeer: MobileWolPeerReader = (deviceId) => ({
      link: readWolPeerLinkIdentity({ connectionFor: () => connection }, deviceId),
      appVersion: version,
    });
    const listProbe = () => probeDeviceListLive(invoke, [], [], { wolProxyTargets: ['legacy-mac'], readWolPeer });

    await listProbe();
    vi.advanceTimersByTime(5_000);
    await listProbe();
    expect(probes).toBe(1);

    version = '0.1.161';
    await listProbe();
    expect(probes).toBe(2);
  });

  it('bounds the update-required verdict by time, by going offline and by changes while the probe is in flight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    let probes = 0;
    let duringProbe: (() => Promise<void> | void) | null = null;
    const connection = { generation: 1, getConnectionEpoch: () => 4, getPeerLinkGeneration: () => connection.generation };
    const invoke = vi.fn(async () => {
      probes += 1;
      const during = duringProbe;
      duringProbe = null;
      await during?.();
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`);
    }) as unknown as MachineStatusInvoker;
    const readWolPeer: MobileWolPeerReader = (deviceId) => ({
      link: readWolPeerLinkIdentity({ connectionFor: () => connection }, deviceId),
      appVersion: '0.1.157',
    });
    const round = async (advanceMs = 60_000) => {
      await probeDeviceListLive(invoke, [], [], { force: true, wolProxyTargets: ['legacy-mac'], readWolPeer });
      vi.advanceTimersByTime(advanceMs);
    };
    const listed = (online: boolean) => [{ deviceId: 'legacy-mac', online }];
    const offlineAndBack = () => {
      syncMobileWolOnlineDevices(listed(false), { loaded: true });
      syncMobileWolOnlineDevices(listed(true), { loaded: true });
    };

    for (let i = 0; i < 15; i += 1) await round();
    expect(probes).toBe(1);
    await round();
    expect(WOL_PEER_VERDICT_TTL_MS).toBe(15 * 60_000);
    expect(probes).toBe(2);

    offlineAndBack();
    await round();
    await round();
    expect(probes).toBe(3);

    offlineAndBack();
    duringProbe = () => { connection.generation += 1; };
    await round();
    await round();
    await round();
    expect(probes).toBe(5);

    offlineAndBack();
    let release: () => void = () => {};
    duringProbe = () => new Promise<void>((resolve) => { release = resolve; });
    const held = probeDeviceListLive(invoke, [], [], { force: true, wolProxyTargets: ['legacy-mac'], readWolPeer });
    await vi.advanceTimersByTimeAsync(0);
    syncMobileWolOnlineDevices(listed(false), { loaded: true });
    release();
    await held;
    syncMobileWolOnlineDevices(listed(true), { loaded: true });
    await round();
    await round();
    expect(probes).toBe(7);

    syncMobileWolOnlineDevices([], { loaded: false });
    syncMobileWolOnlineDevices(listed(true), { loaded: true });
    await round();
    await round();
    expect(probes).toBe(7);

    syncMobileWolOnlineDevices([], { loaded: true });
    syncMobileWolOnlineDevices(listed(true), { loaded: true });
    await round();
    await round();
    expect(probes).toBe(8);
  });

  it('derives supported remote power actions with legacy fallback and invokes shutdown', async () => {
    const invoke = vi.fn(async (deviceId: string, channel: string, args?: unknown[]) => {
      expect(channel).toBe(WOL_WAKE_CHANNEL);
      const req = args?.[0] as { op?: string; action?: string };
      if (req.op === 'probe') {
        if (deviceId === 'legacy-power-mac') {
          return {
            version: 1,
            selfSubnets: ['192.168.1.0/24'],
            wakeableTargets: [],
            remotePowerEnabled: true,
          };
        }
        return {
          version: 1,
          selfSubnets: ['192.168.1.0/24'],
          wakeableTargets: [],
          remotePowerEnabled: true,
          supportedPowerActions: ['sleep', 'restart', 'shutdown'],
        };
      }
      if (req.op === 'power' && req.action === 'shutdown') {
        return { version: 1, action: 'shutdown', accepted: true, requestedAt: 100 };
      }
      throw new DeviceLinkError('INTERNAL', '[WOL_POWER_CONTROL_DISABLED] disabled');
    }) as unknown as MachineStatusInvoker;

    await probeMobileWolProxies(invoke, ['legacy-power-mac', 'modern-power-mac'], { force: true });
    const entries = mobileWolStore.getSnapshot().proxyEntries;
    expect(deriveMobileRemotePowerActions('legacy-power-mac', entries)).toEqual(['sleep', 'restart']);
    expect(deriveMobileRemotePowerActions('modern-power-mac', entries)).toEqual(['sleep', 'restart', 'shutdown']);

    expect(await requestMobileRemotePower(invoke, 'modern-power-mac', 'shutdown')).toEqual({
      ok: true,
      action: 'shutdown',
    });
    expect(await requestMobileRemotePower(invoke, 'modern-power-mac', 'restart')).toEqual({
      ok: false,
      errorCode: 'WOL_POWER_CONTROL_DISABLED',
    });
  });

  it('marks target timedOut and fires onTimeout after 60 seconds, then clears on retry or online', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
      expect(channel).toBe(WOL_WAKE_CHANNEL);
      const req = args?.[0] as { op?: string };
      if (req.op === 'probe') {
        return {
          version: 1,
          selfSubnets: ['192.168.1.0/24'],
          wakeableTargets: [{ deviceId: 'offline-pc', subnetCidrs: ['192.168.1.0/24'], updatedAt: 100 }],
          remotePowerEnabled: false,
        };
      }
      return {
        version: 1,
        targetDeviceId: 'offline-pc',
        proxyDeviceId: 'online-mac',
        alreadyOnline: false,
        packetsSent: 1,
        port: 9,
        subnetCidrs: ['192.168.1.0/24'],
        sentAt: 200,
      };
    }) as unknown as MachineStatusInvoker;

    await probeMobileWolProxies(invoke, ['online-mac'], { force: true });
    const rows = toDeviceListItems(
      [
        makeDevice({ deviceId: 'online-mac', online: true, platform: 'darwin' }),
        makeDevice({ deviceId: 'offline-pc', online: false, platform: 'win32' }),
      ],
      1_700_000_000_000,
    );

    const onTimeout = vi.fn();
    await wakeMobileOfflineDevice(invoke, 'offline-pc', ['online-mac'], { onTimeout });
    expect(mobileWolStore.getSnapshot().wakePhases.get('offline-pc')).toBe('waiting');
    expect(mobileWolStore.getSnapshot().wakeTimedOutIds.has('offline-pc')).toBe(false);

    vi.advanceTimersByTime(60_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(mobileWolStore.getSnapshot().wakePhases.has('offline-pc')).toBe(false);
    expect(mobileWolStore.getSnapshot().wakeTimedOutIds.has('offline-pc')).toBe(true);

    const snapAfterTimeout = mobileWolStore.getSnapshot();
    const timedOutTarget = deriveMobileWolTargets(
      rows,
      snapAfterTimeout.proxyEntries,
      snapAfterTimeout.wakePhases,
      snapAfterTimeout.wakeTimedOutIds,
    ).get('offline-pc');
    expect(timedOutTarget).toMatchObject({ phase: 'idle', timedOut: true, canWake: true });

    await wakeMobileOfflineDevice(invoke, 'offline-pc', ['online-mac'], { onTimeout });
    expect(mobileWolStore.getSnapshot().wakeTimedOutIds.has('offline-pc')).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(mobileWolStore.getSnapshot().wakeTimedOutIds.has('offline-pc')).toBe(true);
    clearMobileWolTimeout('offline-pc');
    expect(mobileWolStore.getSnapshot().wakeTimedOutIds.has('offline-pc')).toBe(false);

    let releaseSlowWake!: (value: unknown) => void;
    const slowInvoke = vi.fn(async () => new Promise((resolve) => {
      releaseSlowWake = resolve;
    })) as unknown as MachineStatusInvoker;
    const pendingWake = wakeMobileOfflineDevice(slowInvoke, 'offline-pc', ['online-mac'], { onTimeout });
    syncMobileWolOnlineDevices(
      [{ deviceId: 'online-mac', online: true }, { deviceId: 'offline-pc', online: true }],
      { loaded: true },
    );
    releaseSlowWake({
      version: 1,
      targetDeviceId: 'offline-pc',
      proxyDeviceId: 'online-mac',
      alreadyOnline: false,
      packetsSent: 1,
      port: 9,
      subnetCidrs: ['192.168.1.0/24'],
      sentAt: 300,
    });
    await pendingWake;
    vi.advanceTimersByTime(60_000);
    expect(mobileWolStore.getSnapshot().wakePhases.has('offline-pc')).toBe(false);
    expect(mobileWolStore.getSnapshot().wakeTimedOutIds.has('offline-pc')).toBe(false);
    expect(onTimeout).toHaveBeenCalledTimes(2);
  });
});
