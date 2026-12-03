/**
 * Test value:
 * - Production entry & observable result: `createWolService`, `createWolRegistryStore`, and
 *   `createInboundDispatch` handling `WOL_WAKE_CHANNEL` (account-scoped persistence, MAC/subnet
 *   verification, 102-byte UDP magic packet send, rate limit, default-OFF remote sleep, shared-task
 *   guest & provider-share denial, legacy proxy downgrade).
 * - Rule basis: docs/dev-rules/protocol-compatibility/device-link-wol.md & AGENTS.md security boundary.
 * - Existing coverage gap: new WOL service & dispatch interception have no prior tests.
 * - Minimal failing inputs: unregistered targetDeviceId, cross-account switch, LAN subnet mismatch,
 *   guest peer invoke, disabled remotePowerControlEnabled, legacy proxy CHANNEL_NOT_ALLOWED.
 * - Tier: unit (temp dir cleaned in afterEach, injected UDP/power ports & clock, <200ms).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  providerShareGuestPeer,
  sharedTaskGuestPeer,
  WOL_MAGIC_PACKET_BYTES,
  WOL_WAKE_CHANNEL,
  type WolPort,
  type WolPowerAction,
  type WolRequest,
} from '@cindy/device-link';
import { createWolRegistryStore } from '../wolRegistryStore.js';
import { createWolService, type WolAccountDevice } from '../wolServiceCore.js';
import { createInboundDispatch } from '../dispatch.js';

describe('WolService & WolRegistryStore', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wol-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function makeHarness(overrides: {
    accountScope?: string | null;
    selfDeviceId?: string;
    devices?: WolAccountDevice[];
    localNetworks?: Record<string, Array<{ address: string; netmask: string; family: 'IPv4'; mac: string; internal: boolean }>>;
    remotePowerEnabled?: boolean;
    invokePeerWol?: (deviceId: string, request: WolRequest) => Promise<unknown>;
  } = {}) {
    let clock = 1_700_000_000_000;
    let accountScope = overrides.accountScope !== undefined ? overrides.accountScope : 'global:user-1';
    let devices: WolAccountDevice[] = overrides.devices ?? [
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'phone-1', online: false, platform: 'ios', remoteControlEnabled: false, controlEnabled: false, isSelf: false },
    ];
    let remotePowerEnabled = overrides.remotePowerEnabled ?? false;
    let localNetworks = overrides.localNetworks ?? {
      en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
    };

    const sentPackets: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const powerActions: WolPowerAction[] = [];
    const invokePeerWol = vi.fn(
      overrides.invokePeerWol
        ?? (async () => {
          throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
        }),
    );

    const registryStore = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      now: () => clock,
    });

    const service = createWolService({
      getUserDataDir: () => tempDir,
      getAccountScope: () => accountScope,
      getSelfDeviceId: () => overrides.selfDeviceId ?? 'proxy-mac',
      listAccountDevices: async () => devices,
      isRemotePowerControlEnabled: () => remotePowerEnabled,
      invokePeerWol,
      readNetworkInterfaces: () => localNetworks,
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sentPackets.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      executePowerAction: async (action) => {
        powerActions.push(action);
      },
      schedulePowerAction: (fn) => fn(),
      now: () => clock,
      registryStore,
    });

    return {
      service,
      registryStore,
      sentPackets,
      powerActions,
      invokePeerWol,
      setClock: (v: number) => { clock = v; },
      advanceClock: (ms: number) => { clock += ms; },
      setAccountScope: (s: string | null) => { accountScope = s; },
      setDevices: (d: WolAccountDevice[]) => { devices = d; },
      setRemotePowerEnabled: (v: boolean) => { remotePowerEnabled = v; },
      setLocalNetworks: (n: typeof localNetworks) => { localNetworks = n; },
    };
  }

  it('persists peer profiles per account, hides MACs in probe, and broadcasts 102-byte magic packet on wake', async () => {
    const h = makeHarness({
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId, req) => {
        if (deviceId === 'target-pc' && req.op === 'profile') {
          return {
            version: 1,
            interfaces: [
              { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
            ],
            remotePowerEnabled: false,
          };
        }
        throw new Error('unexpected');
      },
    });

    // While target-pc is online, proxy caches its WOL profile.
    await h.service.syncOnlinePeers();

    // Target goes offline.
    h.setDevices([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);

    // Probe exposes wakeable deviceId & subnet CIDR, NEVER raw MAC.
    const probe = await h.service.handleRemoteRequest({ op: 'probe' }, 'mobile-1');
    expect(probe).toMatchObject({
      version: 1,
      selfSubnets: ['192.168.1.0/24'],
      wakeableTargets: [{ deviceId: 'target-pc', subnetCidrs: ['192.168.1.0/24'] }],
      remotePowerEnabled: false,
    });
    expect(JSON.stringify(probe)).not.toContain('A4:83:E7:12:34:56');

    // Wake broadcasts exact 102-byte magic packet to subnet directed broadcast on port 9.
    const reply = await h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'mobile-1');
    expect(reply).toMatchObject({
      targetDeviceId: 'target-pc',
      proxyDeviceId: 'proxy-mac',
      alreadyOnline: false,
      packetsSent: 1,
      port: 9,
      subnetCidrs: ['192.168.1.0/24'],
    });
    expect(h.sentPackets).toHaveLength(1);
    expect(h.sentPackets[0]!.packet.byteLength).toBe(WOL_MAGIC_PACKET_BYTES);
    expect(h.sentPackets[0]!.broadcastAddress).toBe('192.168.1.255');
    expect(h.sentPackets[0]!.port).toBe(9);

    // Rate limiter blocks immediate repeated wake within cooldown.
    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'mobile-1'),
    ).rejects.toThrow(/\[WOL_RATE_LIMITED\]/);

    // Account isolation: switching account cannot see or wake user-1's cached device.
    h.setAccountScope('global:user-2');
    h.advanceClock(20_000);
    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'mobile-2'),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
  });

  it('rejects unregistered targets, mobile targets, arbitrary MAC overrides, and LAN mismatches', async () => {
    const h = makeHarness();
    h.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);

    // Unregistered device ID rejected even if somehow queried
    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'stranger-pc' }, 'mobile-1'),
    ).rejects.toThrow(/\[WOL_TARGET_NOT_REGISTERED\]/);

    // Mobile device rejected
    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'phone-1' }, 'mobile-1'),
    ).rejects.toThrow(/\[WOL_INVALID_TARGET\]/);

    // Arbitrary MAC override rejected at request parsing
    await expect(
      h.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'target-pc', mac: 'DE:AD:BE:EF:00:01' },
        'mobile-1',
      ),
    ).rejects.toThrow(/\[WOL_INVALID_PARAMS\]/);

    // Proxy moved to different LAN subnet -> LAN mismatch, no packet sent
    h.setLocalNetworks({
      en0: [{ address: '10.99.0.5', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
    });
    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'mobile-1'),
    ).rejects.toThrow(/\[WOL_LAN_MISMATCH\]/);
    expect(h.sentPackets).toHaveLength(0);
  });

  it('keeps remote sleep disabled by default and executes only when explicitly opted in', async () => {
    const h = makeHarness({ remotePowerEnabled: false });
    await expect(
      h.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1'),
    ).rejects.toThrow(/\[WOL_POWER_CONTROL_DISABLED\]/);
    expect(h.powerActions).toEqual([]);

    h.setRemotePowerEnabled(true);
    const accepted = await h.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    expect(accepted).toMatchObject({ action: 'sleep', accepted: true });
    expect(h.powerActions).toEqual(['sleep']);

    // Power action rate limit blocks immediate repeat
    await expect(
      h.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1'),
    ).rejects.toThrow(/\[WOL_RATE_LIMITED\]/);
  });

  it('surfaces WOL_PROXY_UPDATE_REQUIRED when online LAN proxy returns CHANNEL_NOT_ALLOWED', async () => {
    const h = makeHarness({
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'old-proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      selfDeviceId: 'controller-mac',
      invokePeerWol: async () => {
        throw Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed`), {
          code: 'CHANNEL_NOT_ALLOWED',
        });
      },
    });

    const snapshot = await h.service.getControllerStatusSnapshot();
    expect(snapshot.offlineTargets['target-pc']).toEqual({
      deviceId: 'target-pc',
      canWake: false,
      proxyDeviceIds: [],
      proxyUpdateRequired: true,
    });

    const wakeRes = await h.service.wakeTargetFromController('target-pc');
    expect(wakeRes).toMatchObject({ ok: false, errorCode: 'WOL_PROXY_UPDATE_REQUIRED' });
  });

  it('forgets cached WOL profile when a device is removed', () => {
    const h = makeHarness();
    h.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);
    expect(h.registryStore.getDevice('global:user-1', 'target-pc')).not.toBeNull();
    h.service.forgetDevice('target-pc');
    expect(h.registryStore.getDevice('global:user-1', 'target-pc')).toBeNull();
  });

  it('rejects shared-task guests and provider-share guests in real inbound dispatch', async () => {
    const wolHandle = vi.fn(async () => ({ version: 1, interfaces: [], remotePowerEnabled: false }));
    const dispatch = createInboundDispatch({
      readDeviceLinkSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: false,
        keepAwake: false,
        revokedControllers: [],
        disabledControlDeviceIds: [],
        lastKnownDeviceNames: {},
      }),
      app: { getVersion: () => '1.0.0' },
      noteControllerAccessAllowed: () => undefined,
      noteControllerAccessDenied: () => undefined,
      syncRemoteControlAccessGeneration: () => undefined,
      captureSharedTaskPeer: () => ({ sharedTaskId: 'task-1', memberId: 'guest-1', deviceId: 'guest-dev' }),
      assertSharedTaskInvoke: () => {
        throw Object.assign(new Error('not allowed'), { code: 'CHANNEL_NOT_ALLOWED' });
      },
      sharedTaskAccessFailure: () => ({
        ok: false as const,
        error: { code: 'CHANNEL_NOT_ALLOWED' as const, message: `channel '${WOL_WAKE_CHANNEL}' not allowed` },
      }),
    } as never);
    dispatch.setWolRemoteHandler({ handle: wolHandle });

    // Shared-task guest peer rejected before reaching WOL handler
    const guestRes = await dispatch.runInvoke(
      sharedTaskGuestPeer('task-1', 'guest-1', 'guest-dev'),
      { channel: WOL_WAKE_CHANNEL, args: [{ op: 'probe' }] },
    );
    expect(guestRes.ok).toBe(false);
    if (!guestRes.ok) expect(guestRes.error.code).toBe('CHANNEL_NOT_ALLOWED');

    // Provider-share guest peer rejected before reaching WOL handler
    const shareRes = await dispatch.runInvoke(
      providerShareGuestPeer('share-1', 'guest-1', 'guest-dev'),
      { channel: WOL_WAKE_CHANNEL, args: [{ op: 'probe' }] },
    );
    expect(shareRes.ok).toBe(false);
    if (!shareRes.ok) {
      expect(['CHANNEL_NOT_ALLOWED', 'ACCESS_REVOKED']).toContain(shareRes.error.code);
    }
    expect(wolHandle).not.toHaveBeenCalled();

    // Same-account controller succeeds
    const ownerRes = await dispatch.runInvoke('same-account-ctrl', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'profile' }],
    });
    expect(ownerRes.ok).toBe(true);
    expect(wolHandle).toHaveBeenCalledOnce();
  });
});
