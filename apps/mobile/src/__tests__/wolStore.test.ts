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
import { DeviceLinkError, WOL_WAKE_CHANNEL, type DeviceView } from '@cindy/device-link';
import { toDeviceListItems } from '@/device-link/devices';
import type { MachineStatusInvoker } from '@/device-link/machineStatusStore';
import {
  deriveMobileWolTargets,
  invalidateMobileWolPeerCapability,
  mobileWolStore,
  noteMobileWolPeerVersion,
  probeMobileWolProxies,
  syncMobileWolOnlineDevices,
  syncMobileWolPeers,
  wakeMobileOfflineDevice,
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
    syncMobileWolOnlineDevices(['online-mac', 'offline-pc']);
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

  // Test value (Mobile negative capability caching across focus/cooldown rounds):
  // - Production entry & observable result: `probeMobileWolProxies`, `syncMobileWolPeers`,
  //   `invalidateMobileWolPeerCapability`, and `deriveMobileWolTargets`; verifies invoke count
  //   stays 1 across repeated >15s cooldown passes within a link epoch/version, then re-probes
  //   once after offline, version change, connectionEpoch bump, or transport reset.
  // - Bug / rule basis: sibling audit for c18882f9c428b471; docs/dev-rules/server-channel-review.md.
  // - Existing coverage gap: prior test only probed once with `{ force: true }`, never repeated
  //   non-forced probes past `MOBILE_WOL_PROBE_COOLDOWN_MS` or link/version invalidation.
  // - Minimal failing input: legacy proxy probed twice >15s apart in the same connectionEpoch/version.
  // - Tier: unit (in-process store with mocked invoke and injectable clock).
  it('caches legacy proxy CHANNEL_NOT_ALLOWED across cooldown passes until offline, version change, connectionEpoch bump, or link reset', async () => {
    let clock = 1_700_000_000_000;
    let upgraded = false;
    let deferred: { reject: (err: Error) => void } | null = null;
    let notifyEntered: (() => void) | null = null;
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    let holdNext = false;

    const invoke = vi.fn(async () => {
      if (holdNext) {
        holdNext = false;
        return new Promise<unknown>((_resolve, reject) => {
          deferred = { reject };
          notifyEntered?.();
        });
      }
      if (upgraded) {
        return {
          version: 1,
          selfSubnets: ['192.168.1.0/24'],
          wakeableTargets: [{ deviceId: 'offline-pc', subnetCidrs: ['192.168.1.0/24'], updatedAt: clock }],
          remotePowerEnabled: false,
        };
      }
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`);
    }) as unknown as MachineStatusInvoker;

    syncMobileWolPeers([{ deviceId: 'legacy-mac', online: true, appVersion: '0.1.160' }], 1);

    // 5 focus/refresh passes each >15s apart -> only 1 wire probe sent.
    for (let i = 0; i < 5; i += 1) {
      await probeMobileWolProxies(invoke, ['legacy-mac'], { now: () => clock });
      syncMobileWolPeers([{ deviceId: 'legacy-mac', online: true, appVersion: '0.1.160' }], 1);
      clock += 30_000;
    }
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(mobileWolStore.getSnapshot().proxyEntries.get('legacy-mac')?.kind).toBe('update-required');

    // Peer goes offline then comes back online -> re-probes once.
    syncMobileWolPeers([{ deviceId: 'legacy-mac', online: false, appVersion: '0.1.160' }], 1);
    syncMobileWolPeers([{ deviceId: 'legacy-mac', online: true, appVersion: '0.1.160' }], 1);
    await probeMobileWolProxies(invoke, ['legacy-mac'], { now: () => clock });
    clock += 30_000;
    await probeMobileWolProxies(invoke, ['legacy-mac'], { now: () => clock });
    expect(invoke).toHaveBeenCalledTimes(2);

    // Connection epoch advances (reconnect) -> re-probes once.
    syncMobileWolPeers([{ deviceId: 'legacy-mac', online: true, appVersion: '0.1.160' }], 2);
    await probeMobileWolProxies(invoke, ['legacy-mac'], { now: () => clock });
    expect(invoke).toHaveBeenCalledTimes(3);

    // Per-peer transport reset + in-flight stale rejection from pre-reset epoch must not poison new epoch.
    invalidateMobileWolPeerCapability('legacy-mac');
    holdNext = true;
    const inflight = probeMobileWolProxies(invoke, ['legacy-mac'], { now: () => clock });
    await entered;
    expect(deferred).not.toBeNull();
    upgraded = true;
    syncMobileWolPeers([{ deviceId: 'legacy-mac', online: true, appVersion: '0.1.161' }], 2);
    deferred!.reject(new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`));
    await inflight;

    await probeMobileWolProxies(invoke, ['legacy-mac'], { now: () => clock });
    expect(invoke).toHaveBeenCalledTimes(5);
    expect(mobileWolStore.getSnapshot().proxyEntries.get('legacy-mac')).toMatchObject({
      kind: 'ready',
      wakeableDeviceIds: ['offline-pc'],
    });
  });

  it('evicts negative entries with capability scopes past 256 peers, preserves live presence precedence, and scopes disconnect resets', async () => {
    let clock = 1_700_000_000_000;
    const upgraded = new Set<string>();
    const invoke = vi.fn(async (deviceId: string) => {
      if (upgraded.has(deviceId)) {
        return {
          version: 1,
          selfSubnets: ['192.168.1.0/24'],
          wakeableTargets: [{ deviceId: 'offline-pc', subnetCidrs: ['192.168.1.0/24'], updatedAt: clock }],
          remotePowerEnabled: false,
        };
      }
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`);
    }) as unknown as MachineStatusInvoker;

    // 1. Probe 257 distinct legacy peers to trigger bounded-map eviction of peer-0.
    const ids = Array.from({ length: 257 }, (_, i) => `peer-${i}`);
    await probeMobileWolProxies(invoke, ids, { now: () => clock });
    expect(invoke).toHaveBeenCalledTimes(257);
    expect(mobileWolStore.getSnapshot().proxyEntries.has('peer-0')).toBe(false);

    // peer-0 upgrades: re-probing MUST hit the wire and become ready (no orphaned update-required entry).
    upgraded.add('peer-0');
    syncMobileWolPeers([{ deviceId: 'peer-0', online: true, appVersion: '0.1.161', connectionEpoch: 1 }]);
    await probeMobileWolProxies(invoke, ['peer-0'], { now: () => clock });
    expect(invoke).toHaveBeenCalledTimes(258);
    expect(mobileWolStore.getSnapshot().proxyEntries.get('peer-0')?.kind).toBe('ready');

    // 2. Live WS presence version precedence prevents lagging REST roster rows from flapping.
    mobileWolStore.resetForTests();
    const invoke2 = vi.fn(async () => {
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`);
    }) as unknown as MachineStatusInvoker;

    noteMobileWolPeerVersion('legacy-main', '0.1.160', { fromPresence: true });
    noteMobileWolPeerVersion('legacy-direct', '0.1.158', { fromPresence: true });
    await probeMobileWolProxies(invoke2, ['legacy-main', 'legacy-direct'], { now: () => clock });
    expect(invoke2).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 3; i += 1) {
      clock += 30_000;
      syncMobileWolPeers([
        { deviceId: 'legacy-main', online: true, appVersion: '0.1.159', connectionEpoch: 1 },
        { deviceId: 'legacy-direct', online: true, appVersion: '0.1.157', connectionEpoch: 1 },
      ]);
      noteMobileWolPeerVersion('legacy-main', '0.1.160', { fromPresence: true });
      await probeMobileWolProxies(invoke2, ['legacy-main', 'legacy-direct'], { now: () => clock });
    }
    expect(invoke2).toHaveBeenCalledTimes(2);

    // 3. Predicate-scoped disconnect reset invalidates ONLY legacy-main; legacy-direct stays cached.
    invalidateMobileWolPeerCapability((id) => id === 'legacy-main');
    clock += 30_000;
    await probeMobileWolProxies(invoke2, ['legacy-main', 'legacy-direct'], { now: () => clock });
    expect(invoke2).toHaveBeenCalledTimes(3);
  });
});
