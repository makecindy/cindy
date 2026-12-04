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
  mobileWolStore,
  probeMobileWolProxies,
  syncMobileWolOnlineDevices,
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
});
