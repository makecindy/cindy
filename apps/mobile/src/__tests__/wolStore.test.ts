/**
 * Test value:
 * - Production entry & observable result: Mobile `wolStore` (`probeMobileWolProxies`,
 *   `deriveMobileWolTargets`, `wakeMobileOfflineDevice`, `syncMobileWolOnlineDevices`).
 * - Rule basis: docs/dev-rules/protocol-compatibility/device-link-wol.md (Mobile pure-TS WOL
 *   discovery, waking/waiting state lifecycle, legacy proxy CHANNEL_NOT_ALLOWED upgrade notice,
 *   account-change cleanup).
 * - Existing coverage gap: new Mobile WOL store with no prior tests.
 * - Minimal failing inputs: legacy proxy returning CHANNEL_NOT_ALLOWED, target coming back online
 *   clearing waiting phase, rate-limited proxy short-circuiting fallback.
 * - Tier: unit (in-process store with mocked invoke, <100ms).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, readWolPeerLinkIdentity, WOL_PEER_VERDICT_TTL_MS, WOL_WAKE_CHANNEL, type DeviceView } from '@cindy/device-link';
import { toDeviceListItems } from '@/device-link/devices';
import { probeDeviceListLive } from '@/device-link/deviceListLiveProbe';
import type { MachineStatusInvoker } from '@/device-link/machineStatusStore';
import {
  deriveMobileWolTargets,
  mobileWolStore,
  probeMobileWolProxies,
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
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
      expect(channel).toBe(WOL_WAKE_CHANNEL);
      const req = args?.[0] as { op?: string; targetDeviceId?: string };
      if (req.op === 'probe') {
        return {
          version: 1,
          selfSubnets: ['192.168.1.0/24'],
          wakeableTargets: [{ deviceId: 'offline-pc', subnetCidrs: ['192.168.1.0/24'], updatedAt: 100 }],
          remotePowerEnabled: false,
        };
      }
      if (req.op === 'wake' && req.targetDeviceId === 'offline-pc') {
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

    // Presence reports offline-pc is now online -> waiting phase clears immediately.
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

  // Regression (fingerprints 274c40d37fb1bb0f / c18882f9c428b471, #15747): the device list re-probed an
  // older Cindy every 15 s cooldown (and on every pull-to-refresh) although it rejects the WOL channel
  // until it is upgraded. Through `probeDeviceListLive` (the list screen's entry), the same link and
  // directory version keep the verdict; a new link generation, a new connection epoch or a new
  // version re-probes once; without a link reader the old cooldown behaviour is unchanged.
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
    // Like the routed Device Link client: `connectionFor` returns the same connection object for a same-account peer.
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
  // Cursor Bugbot（#15747）：结论作废（链路、版本或时间变了）时不再等 15 秒冷却，非强制的列表探测立即重问一次，
  // 界面不会一直停在「需要更新」直到下拉刷新。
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

  // #15747 终审：结论有时间上限（对端重启升级但链路和版本都没变时靠它）；设备离线或移出列表即作废；
  // 探测在途时链路换了、或设备离线了，迟到的拒绝不记。都经设备列表的入口（probeDeviceListLive 与 syncMobileWolOnlineDevices）。
  // #15747 第 2 轮终审 P2：设备页刚挂载、目录还没读回时是空列表，不能当作全部离线；只有读回的目录里确实没有它才算移出。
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

    // Time limit: the rounds in the first 15 minutes ask once, the round at minute 15 asks again.
    for (let i = 0; i < 15; i += 1) await round();
    expect(probes).toBe(1);
    await round();
    expect(WOL_PEER_VERDICT_TTL_MS).toBe(15 * 60_000);
    expect(probes).toBe(2);

    // Offline (possibly restarting) and back: asked again once.
    offlineAndBack();
    await round();
    await round();
    expect(probes).toBe(3);

    // A new link accepted while the rejection is in flight: nothing remembered, the next round asks and remembers.
    offlineAndBack();
    duringProbe = () => { connection.generation += 1; };
    await round();
    await round();
    await round();
    expect(probes).toBe(5);

    // Gone offline while the probe is in flight: the late rejection is not written back.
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

    // A screen mounting again starts with an empty list before the first read: the verdict is kept.
    syncMobileWolOnlineDevices([], { loaded: false });
    syncMobileWolOnlineDevices(listed(true), { loaded: true });
    await round();
    await round();
    expect(probes).toBe(7);

    // Missing from a list read from the server (removed from the account) and back: asked again once.
    syncMobileWolOnlineDevices([], { loaded: true });
    syncMobileWolOnlineDevices(listed(true), { loaded: true });
    await round();
    await round();
    expect(probes).toBe(8);
  });
});
