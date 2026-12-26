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
import {
  createWolRegistryStore,
  getVerifiedWolDirectoryScopes,
  isWolRecordWakeable,
  type WolRegistryFsOps,
} from '../wolRegistryStore.js';
import {
  createWolService,
  isWolProfileProxyAuthorizedForAccount,
  readTrustedWolProxyIdsForAccount,
  sendWolMagicPacketUdp,
  updateTrustedWolProxyMapForAccount,
  type WolAccountDevice,
  type WolAccountDevicesResult,
  type WolUdpSocketLike,
} from '../wolServiceCore.js';
import { createInboundDispatch } from '../dispatch.js';
import { clearControllerPlatforms, setControllerPlatform } from '../controllerPlatform.js';

describe('WolService & WolRegistryStore', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wol-test-'));
  });

  afterEach(() => {
    clearControllerPlatforms();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function makeHarness(overrides: {
    accountScope?: string | null;
    selfDeviceId?: string;
    devices?: WolAccountDevice[];
    listAccountDevices?: () => Promise<WolAccountDevicesResult>;
    localNetworks?: Record<string, Array<{ address: string; netmask: string; family: 'IPv4'; mac: string; internal: boolean }>>;
    remotePowerEnabled?: boolean;
    isControllerAuthorized?: (controllerDeviceId: string) => boolean;
    isProfileProxyAuthorized?: (controllerDeviceId: string) => boolean;
    invokePeerWol?: (deviceId: string, request: WolRequest) => Promise<unknown>;
    sendUdpPacket?: (
      packet: Uint8Array,
      broadcastAddress: string,
      port: WolPort,
      beforeSend?: () => void,
    ) => Promise<void>;
    schedulePowerAction?: (fn: () => void, delayMs: number) => (() => void) | void;
    probeTimeoutMs?: number;
    snapshotTotalTimeoutMs?: number;
    registryFsOps?: Partial<WolRegistryFsOps>;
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
      fsOps: overrides.registryFsOps,
    });

    const service = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => tempDir,
      getAccountScope: () => accountScope,
      getSelfDeviceId: () => overrides.selfDeviceId ?? 'proxy-mac',
      listAccountDevices: overrides.listAccountDevices ?? (async () => devices),
      isRemotePowerControlEnabled: () => remotePowerEnabled,
      isControllerAuthorized: overrides.isControllerAuthorized,
      isProfileProxyAuthorized: overrides.isProfileProxyAuthorized,
      invokePeerWol,
      readNetworkInterfaces: () => localNetworks,
      sendUdpPacket:
        overrides.sendUdpPacket
        ?? (async (packet, broadcastAddress, port) => {
          sentPackets.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        }),
      executePowerAction: async (action) => {
        powerActions.push(action);
      },
      schedulePowerAction: overrides.schedulePowerAction ?? ((fn) => { fn(); }),
      probeTimeoutMs: overrides.probeTimeoutMs,
      snapshotTotalTimeoutMs: overrides.snapshotTotalTimeoutMs,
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

    await h.service.syncOnlinePeers();

    h.setDevices([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);

    const probe = await h.service.handleRemoteRequest({ op: 'probe' }, 'mobile-1');
    expect(probe).toMatchObject({
      version: 1,
      selfSubnets: ['192.168.1.0/24'],
      wakeableTargets: [{ deviceId: 'target-pc', subnetCidrs: ['192.168.1.0/24'] }],
      remotePowerEnabled: false,
    });
    expect(JSON.stringify(probe)).not.toContain('A4:83:E7:12:34:56');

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

    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'mobile-1'),
    ).rejects.toThrow(/\[WOL_RATE_LIMITED\]/);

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

    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'stranger-pc' }, 'mobile-1'),
    ).rejects.toThrow(/\[WOL_TARGET_NOT_REGISTERED\]/);

    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'phone-1' }, 'mobile-1'),
    ).rejects.toThrow(/\[WOL_INVALID_TARGET\]/);

    await expect(
      h.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'target-pc', mac: 'DE:AD:BE:EF:00:01' },
        'mobile-1',
      ),
    ).rejects.toThrow(/\[WOL_INVALID_PARAMS\]/);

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
        throw Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed remotely`), {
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

    const guestRes = await dispatch.runInvoke(
      sharedTaskGuestPeer('task-1', 'guest-1', 'guest-dev'),
      { channel: WOL_WAKE_CHANNEL, args: [{ op: 'probe' }] },
    );
    expect(guestRes.ok).toBe(false);
    if (!guestRes.ok) expect(guestRes.error.code).toBe('CHANNEL_NOT_ALLOWED');

    const shareRes = await dispatch.runInvoke(
      providerShareGuestPeer('share-1', 'guest-1', 'guest-dev'),
      { channel: WOL_WAKE_CHANNEL, args: [{ op: 'probe' }] },
    );
    expect(shareRes.ok).toBe(false);
    if (!shareRes.ok) {
      expect(['CHANNEL_NOT_ALLOWED', 'ACCESS_REVOKED']).toContain(shareRes.error.code);
    }
    expect(wolHandle).not.toHaveBeenCalled();

    setControllerPlatform('same-account-ctrl', 'darwin');
    const ownerRes = await dispatch.runInvoke('same-account-ctrl', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'profile' }],
    });
    expect(ownerRes.ok).toBe(true);
    expect(wolHandle).toHaveBeenCalledOnce();
  });

  it('requires independent identity-bound proxy authorization for raw NIC profiles and serves only probe summaries otherwise', async () => {
    const trustedProxies = new Set<string>(['trusted-host']);
    const h = makeHarness({
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'trusted-host', online: true, platform: 'linux', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'spoofed-desktop', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'phone-1', online: true, platform: 'ios', remoteControlEnabled: false, controlEnabled: true, isSelf: false },
      ],
      isProfileProxyAuthorized: (id) => trustedProxies.has(id),
    });
    h.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);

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
    } as never);
    dispatch.setWolRemoteHandler({
      handle: (raw, controllerDeviceId, context) =>
        h.service.handleRemoteRequest(raw, controllerDeviceId, context),
    });

    setControllerPlatform('trusted-host', 'linux');
    const hostProfile = await dispatch.runInvoke('trusted-host', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'profile' }],
    });
    expect(hostProfile.ok).toBe(true);
    if (hostProfile.ok) {
      expect(hostProfile.result).toMatchObject({
        interfaces: [{ mac: 'DC:A6:32:10:20:30', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      });
    }

    setControllerPlatform('spoofed-desktop', 'darwin');
    const spoofedProfile = await dispatch.runInvoke('spoofed-desktop', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'profile' }],
    });
    expect(spoofedProfile.ok).toBe(false);
    if (!spoofedProfile.ok) {
      expect(spoofedProfile.error.message).toContain('[WOL_PROFILE_FORBIDDEN]');
      expect(spoofedProfile.error.message).not.toContain('DC:A6:32:10:20:30');
    }

    const spoofedProbe = await dispatch.runInvoke('spoofed-desktop', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'probe' }],
    });
    expect(spoofedProbe.ok).toBe(true);
    if (spoofedProbe.ok) {
      expect(JSON.stringify(spoofedProbe.result)).not.toContain('A4:83:E7:12:34:56');
      expect(JSON.stringify(spoofedProbe.result)).not.toContain('DC:A6:32:10:20:30');
    }

    setControllerPlatform('phone-1', 'ios');
    const mobileProfile = await dispatch.runInvoke('phone-1', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'profile' }],
    });
    expect(mobileProfile.ok).toBe(false);
    if (!mobileProfile.ok) {
      expect(mobileProfile.error.message).toContain('[WOL_PROFILE_FORBIDDEN]');
      expect(mobileProfile.error.message).not.toContain('DC:A6:32:10:20:30');
    }

    const mobileProbe = await dispatch.runInvoke('phone-1', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'probe' }],
    });
    expect(mobileProbe.ok).toBe(true);
    if (mobileProbe.ok) {
      expect(JSON.stringify(mobileProbe.result)).not.toContain('A4:83:E7:12:34:56');
      expect(JSON.stringify(mobileProbe.result)).not.toContain('DC:A6:32:10:20:30');
    }

    trustedProxies.delete('trusted-host');
    const revokedProfile = await dispatch.runInvoke('trusted-host', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'profile' }],
    });
    expect(revokedProfile.ok).toBe(false);
    if (!revokedProfile.ok) {
      expect(revokedProfile.error.message).toContain('[WOL_PROFILE_FORBIDDEN]');
    }
  });

  it('prevents in-flight sync or stale directory reads from writing back after forgetDevice or account switch', async () => {
    let resolveProfile!: (val: unknown) => void;
    const profilePending = new Promise((resolve) => {
      resolveProfile = resolve;
    });
    const h = makeHarness({
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId, req) => {
        if (deviceId === 'target-pc' && req.op === 'profile') return profilePending;
        throw new Error('unexpected');
      },
    });

    const syncPromise = h.service.syncOnlinePeers();
    await Promise.resolve();
    await Promise.resolve();
    h.service.forgetDevice('target-pc');
    resolveProfile({
      version: 1,
      interfaces: [
        { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ],
      remotePowerEnabled: false,
    });
    await syncPromise;

    const diskReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(diskReader.getDevice('global:user-1', 'target-pc')).toBeNull();

    let resolveDir!: (val: readonly WolAccountDevice[]) => void;
    const staleDirPending = new Promise<readonly WolAccountDevice[]>((resolve) => {
      resolveDir = resolve;
    });
    const h2 = makeHarness({
      listAccountDevices: () => staleDirPending,
      invokePeerWol: async () => ({
        version: 1,
        interfaces: [
          { mac: 'A4:83:E7:12:34:57', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ],
        remotePowerEnabled: false,
      }),
    });
    const staleSync = h2.service.syncOnlinePeers();
    h2.setAccountScope('global:user-2');
    h2.service.resetRuntimeState();
    resolveDir([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    await staleSync;
    const diskReader2 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(diskReader2.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(diskReader2.getDevice('global:user-2', 'target-pc')).toBeNull();
  });

  it('cancels or aborts queued remote power actions on toggle-off, revoke, account switch, or dispose', async () => {
    const queuedTimers: Array<{ fn: () => void; cancelled: boolean }> = [];
    let authorized = true;
    const makeControlled = () =>
      makeHarness({
        remotePowerEnabled: true,
        isControllerAuthorized: () => authorized,
        schedulePowerAction: (fn) => {
          const entry = { fn, cancelled: false };
          queuedTimers.push(entry);
          return () => {
            entry.cancelled = true;
          };
        },
      });
    const flushTimers = () => {
      while (queuedTimers.length > 0) {
        const next = queuedTimers.shift()!;
        if (!next.cancelled) next.fn();
      }
    };

    const h1 = makeControlled();
    await h1.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    h1.setRemotePowerEnabled(false);
    flushTimers();
    expect(h1.powerActions).toEqual([]);

    authorized = true;
    const h2 = makeControlled();
    await h2.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    authorized = false;
    flushTimers();
    expect(h2.powerActions).toEqual([]);

    authorized = true;
    const h3 = makeControlled();
    await h3.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    h3.setAccountScope('global:user-2');
    flushTimers();
    expect(h3.powerActions).toEqual([]);

    authorized = true;
    const h4 = makeControlled();
    await h4.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    h4.service.dispose();
    flushTimers();
    expect(h4.powerActions).toEqual([]);

    authorized = true;
    const h5 = makeControlled();
    await h5.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    expect(h5.powerActions).toEqual([]);
    flushTimers();
    expect(h5.powerActions).toEqual(['sleep']);
  });

  it('prevents concurrent wake requests from bypassing per-target cooldown', async () => {
    let releaseUdp!: () => void;
    const udpGate = new Promise<void>((resolve) => {
      releaseUdp = resolve;
    });
    const sent: Array<{ broadcastAddress: string; port: WolPort }> = [];
    const h = makeHarness({
      sendUdpPacket: async (_packet, broadcastAddress, port) => {
        sent.push({ broadcastAddress, port });
        await udpGate;
      },
    });
    h.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);

    const p1 = h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'ctrl-1');
    const p2 = h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'ctrl-2');
    releaseUdp();
    const results = await Promise.allSettled([p1, p2]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toContain('[WOL_RATE_LIMITED]');
    expect(sent).toHaveLength(1);
  });

  it('preserves local and fast proxy wake results when another online peer hangs during probe', async () => {
    const h = makeHarness({
      selfDeviceId: 'controller-mac',
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'hung-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'fast-mac', online: true, platform: 'linux', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId, req) => {
        if (deviceId === 'hung-mac' && req.op === 'probe') {
          return new Promise(() => undefined);
        }
        if (deviceId === 'fast-mac' && req.op === 'probe') {
          return {
            version: 1,
            selfSubnets: ['192.168.1.0/24'],
            wakeableTargets: [{ deviceId: 'target-pc', subnetCidrs: ['192.168.1.0/24'], updatedAt: 100 }],
            remotePowerEnabled: true,
          };
        }
        throw new Error('unexpected');
      },
      probeTimeoutMs: 40,
    });

    const snapshot = await h.service.getControllerStatusSnapshot();
    expect(snapshot.offlineTargets['target-pc']).toEqual({
      deviceId: 'target-pc',
      canWake: true,
      proxyDeviceIds: ['fast-mac'],
      proxyUpdateRequired: false,
    });
    expect(snapshot.remotePowerEnabledDeviceIds).toEqual(['fast-mac']);
  });

  it('skips a queued peer deleted while all concurrency slots are full (never writes back on slot release)', async () => {
    const slotResolvers: Array<() => void> = [];
    const invokedPeers: string[] = [];
    const h = makeHarness({
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'peer-1', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'peer-2', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'peer-3', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'peer-4', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'peer-5', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId, req) => {
        expect(req.op).toBe('profile');
        invokedPeers.push(deviceId);
        await new Promise<void>((resolve) => {
          slotResolvers.push(resolve);
        });
        return {
          version: 1,
          interfaces: [
            { mac: 'A4:83:E7:12:34:59', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
          ],
          remotePowerEnabled: false,
        };
      },
    });

    const syncPromise = h.service.syncOnlinePeers();
    await Promise.resolve();
    await Promise.resolve();
    expect(invokedPeers).toEqual(['peer-1', 'peer-2', 'peer-3', 'peer-4']);

    h.service.forgetDevice('peer-5');

    while (slotResolvers.length > 0) slotResolvers.shift()!();
    await syncPromise;

    expect(invokedPeers).not.toContain('peer-5');
    const diskReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(diskReader.getDevice('global:user-1', 'peer-5')).toBeNull();
  });

  it('aborts wake without sending UDP packets if revoked, account switched, or disposed while directory read is pending', async () => {
    const runPendingWakeCase = async (invalidate: (h: ReturnType<typeof makeHarness>, setAuth: (v: boolean) => void) => void) => {
      let authorized = true;
      let releaseDir!: () => void;
      const dirPending = new Promise<void>((resolve) => {
        releaseDir = resolve;
      });
      const h = makeHarness({
        isControllerAuthorized: () => authorized,
        listAccountDevices: async () => {
          await dirPending;
          return [
            { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
            { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
          ];
        },
      });
      h.registryStore.upsertDevice('global:user-1', 'target-pc', [
        { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]);

      const wakePromise = h.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'target-pc' },
        'ctrl-1',
        {
          assertAccessCurrent: () => {
            if (!authorized) throw new Error('[WOL_ACCESS_REVOKED] revoked');
          },
        },
      );
      await Promise.resolve();
      invalidate(h, (v) => { authorized = v; });
      releaseDir();
      await expect(wakePromise).rejects.toThrow(/\[WOL_(?:ACCESS_REVOKED|UNAVAILABLE)\]/);
      expect(h.sentPackets).toHaveLength(0);
    };

    await runPendingWakeCase((_h, setAuth) => setAuth(false));
    await runPendingWakeCase((h) => h.setAccountScope('global:user-2'));
    await runPendingWakeCase((h) => h.service.dispose());

    let sentCount = 0;
    let releaseFirstUdp!: () => void;
    const firstUdpGate = new Promise<void>((resolve) => {
      releaseFirstUdp = resolve;
    });
    const hMulti = makeHarness({
      localNetworks: {
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        en1: [{ address: '10.0.0.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:31', internal: false }],
      },
      sendUdpPacket: async () => {
        sentCount += 1;
        if (sentCount === 1) await firstUdpGate;
      },
    });
    hMulti.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      { mac: 'A4:83:E7:12:34:57', broadcastAddress: '10.0.0.255', subnetCidr: '10.0.0.0/24' },
    ]);
    const multiWake = hMulti.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'ctrl-1');
    await Promise.resolve();
    await Promise.resolve();
    hMulti.service.dispose();
    releaseFirstUdp();
    await expect(multiWake).rejects.toThrow(/\[WOL_UNAVAILABLE\]/);
    expect(sentCount).toBe(1);
  });

  it('bounds multi-batch slow proxies by a single overall deadline and preserves completed fast-proxy results', async () => {
    const h = makeHarness({
      selfDeviceId: 'controller-mac',
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'fast-1', online: true, platform: 'linux', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'slow-1', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'slow-2', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'slow-3', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'slow-4', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'slow-5', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId, req) => {
        if (deviceId === 'fast-1' && req.op === 'probe') {
          return {
            version: 1,
            selfSubnets: ['192.168.1.0/24'],
            wakeableTargets: [{ deviceId: 'target-pc', subnetCidrs: ['192.168.1.0/24'], updatedAt: 100 }],
            remotePowerEnabled: true,
          };
        }
        return new Promise(() => undefined);
      },
      probeTimeoutMs: 70,
      snapshotTotalTimeoutMs: 90,
    });

    const startedAt = Date.now();
    const snapshot = await h.service.getControllerStatusSnapshot(undefined, {
      probeTimeoutMs: 70,
      totalTimeoutMs: 90,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(135);
    expect(snapshot.offlineTargets['target-pc']).toEqual({
      deviceId: 'target-pc',
      canWake: true,
      proxyDeviceIds: ['fast-1'],
      proxyUpdateRequired: false,
    });
    expect(snapshot.remotePowerEnabledDeviceIds).toEqual(['fast-1']);
  });

  it('purges cached & persisted profile when target revokes proxy authorization, blocks stale in-flight sync, and retains cache on transient offline errors', async () => {
    let mode: 'allow' | 'offline' | 'timeout' | 'revoked' | 'slow-allow' = 'allow';
    let releaseSlowProfile!: (value: unknown) => void;

    const h = makeHarness({
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (_deviceId, req) => {
        if (req.op !== 'profile') throw new Error('unexpected op');
        if (mode === 'allow') {
          return {
            version: 1,
            interfaces: [{ mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
            remotePowerEnabled: false,
          };
        }
        if (mode === 'slow-allow') {
          return new Promise((resolve) => {
            releaseSlowProfile = resolve;
          });
        }
        if (mode === 'offline') {
          throw Object.assign(new Error('Device offline'), { code: 'DEVICE_OFFLINE' });
        }
        if (mode === 'timeout') {
          throw Object.assign(new Error('Invoke timed out'), { code: 'INVOKE_TIMEOUT' });
        }
        throw new Error('[WOL_PROFILE_FORBIDDEN] Peer is not authorized as a LAN wake proxy for this computer');
      },
    });

    await h.service.syncOnlinePeers();
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:56');

    h.advanceClock(65_000);
    mode = 'offline';
    await h.service.syncOnlinePeers();
    expect(freshReader.getDevice('global:user-1', 'target-pc')).not.toBeNull();

    h.advanceClock(65_000);
    mode = 'timeout';
    await h.service.syncOnlinePeers();
    expect(freshReader.getDevice('global:user-1', 'target-pc')).not.toBeNull();

    h.setDevices([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    const probeWhileOffline = await h.service.handleRemoteRequest({ op: 'probe' }, 'phone-1');
    expect('wakeableTargets' in probeWhileOffline && probeWhileOffline.wakeableTargets.map((t) => t.deviceId)).toEqual(['target-pc']);
    const wakeOffline = await h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'phone-1');
    expect('packetsSent' in wakeOffline && wakeOffline.packetsSent).toBe(1);
    expect(h.sentPackets).toHaveLength(1);

    h.advanceClock(65_000);
    h.setDevices([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    mode = 'slow-allow';
    const staleSync = h.service.syncOnlinePeers();
    await Promise.resolve();
    await Promise.resolve();

    mode = 'revoked';
    await h.service.syncOnlinePeers(undefined, { force: true });

    releaseSlowProfile({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await staleSync;

    expect(freshReader.getDevice('global:user-1', 'target-pc')).toBeNull();
    h.setDevices([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    const probeAfterRevoke = await h.service.handleRemoteRequest({ op: 'probe' }, 'phone-1');
    expect('wakeableTargets' in probeAfterRevoke && probeAfterRevoke.wakeableTargets).toEqual([]);
    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'phone-1'),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(h.sentPackets).toHaveLength(1);
  });

  it('aborts inside sendWolMagicPacketUdp after socket.bind before socket.send when authorization is revoked or service is disposed', async () => {
    const createDeferredSocket = () => {
      let bindCb: (() => void) | null = null;
      let sendCalls = 0;
      let closeCalls = 0;
      const socket: WolUdpSocketLike = {
        once: () => socket,
        bind: (_port, cb) => {
          bindCb = cb;
          return socket;
        },
        setBroadcast: () => socket,
        send: (_msg, _offset, _length, _port, _addr, cb) => {
          sendCalls += 1;
          cb(null);
          return socket;
        },
        close: () => {
          closeCalls += 1;
          return socket;
        },
      };
      return {
        socket,
        triggerBind: () => bindCb?.(),
        getSendCalls: () => sendCalls,
        getCloseCalls: () => closeCalls,
      };
    };

    let authorized = true;
    const socketsA: Array<ReturnType<typeof createDeferredSocket>> = [];
    const hRevoke = makeHarness({
      localNetworks: {
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        en1: [{ address: '10.0.0.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:31', internal: false }],
      },
      isControllerAuthorized: () => authorized,
      sendUdpPacket: (packet, broadcastAddress, port, beforeSend) => {
        const fake = createDeferredSocket();
        socketsA.push(fake);
        return sendWolMagicPacketUdp(packet, broadcastAddress, port, beforeSend, () => fake.socket);
      },
    });
    hRevoke.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      { mac: 'A4:83:E7:12:34:57', broadcastAddress: '10.0.0.255', subnetCidr: '10.0.0.0/24' },
    ]);
    const wakeRevoke = hRevoke.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'ctrl-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(socketsA).toHaveLength(1);
    authorized = false;
    socketsA[0]!.triggerBind();
    await expect(wakeRevoke).rejects.toThrow(/\[WOL_ACCESS_REVOKED\]/);
    expect(socketsA).toHaveLength(1);
    expect(socketsA[0]!.getSendCalls()).toBe(0);
    expect(socketsA[0]!.getCloseCalls()).toBe(1);

    const socketsB: Array<ReturnType<typeof createDeferredSocket>> = [];
    const hDispose = makeHarness({
      sendUdpPacket: (packet, broadcastAddress, port, beforeSend) => {
        const fake = createDeferredSocket();
        socketsB.push(fake);
        return sendWolMagicPacketUdp(packet, broadcastAddress, port, beforeSend, () => fake.socket);
      },
    });
    hDispose.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);
    const wakeDispose = hDispose.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'ctrl-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(socketsB).toHaveLength(1);
    hDispose.service.dispose();
    socketsB[0]!.triggerBind();
    await expect(wakeDispose).rejects.toThrow(/\[WOL_UNAVAILABLE\]/);
    expect(socketsB[0]!.getSendCalls()).toBe(0);
    expect(socketsB[0]!.getCloseCalls()).toBe(1);
  });

  it('isolates trusted WOL proxy grants per account scope so switching accounts defaults to denied for the same deviceId', async () => {
    let trustedByAccount: Record<string, string[]> | undefined;
    trustedByAccount = updateTrustedWolProxyMapForAccount(trustedByAccount, 'global:user-1', 'proxy-pc', true);

    expect(readTrustedWolProxyIdsForAccount(trustedByAccount, 'global:user-1')).toEqual(['proxy-pc']);
    expect(readTrustedWolProxyIdsForAccount(trustedByAccount, 'global:user-2')).toEqual([]);
    expect(readTrustedWolProxyIdsForAccount(trustedByAccount, null)).toEqual([]);

    let activeAccount: string | null = 'global:user-1';
    const h = makeHarness({
      accountScope: 'global:user-1',
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'proxy-pc', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      isProfileProxyAuthorized: (controllerDeviceId) =>
        isWolProfileProxyAuthorizedForAccount({
          remoteControlEnabled: true,
          isControllerAllowed: true,
          trustedByAccount,
          accountScope: activeAccount,
          controllerDeviceId,
        }),
    });

    const replyUser1 = await h.service.handleRemoteRequest(
      { op: 'profile' },
      'proxy-pc',
      { controllerPlatform: 'darwin', isMobileController: false },
    );
    expect('interfaces' in replyUser1 && replyUser1.interfaces).toHaveLength(1);

    activeAccount = 'global:user-2';
    h.setAccountScope('global:user-2');
    await expect(
      h.service.handleRemoteRequest(
        { op: 'profile' },
        'proxy-pc',
        { controllerPlatform: 'darwin', isMobileController: false },
      ),
    ).rejects.toThrow(/\[WOL_PROFILE_FORBIDDEN\]/);

    trustedByAccount = updateTrustedWolProxyMapForAccount(trustedByAccount, 'global:user-1', 'proxy-pc', false);
    expect(trustedByAccount).toBeUndefined();
    activeAccount = 'global:user-1';
    h.setAccountScope('global:user-1');
    await expect(
      h.service.handleRemoteRequest(
        { op: 'profile' },
        'proxy-pc',
        { controllerPlatform: 'darwin', isMobileController: false },
      ),
    ).rejects.toThrow(/\[WOL_PROFILE_FORBIDDEN\]/);
  });

  it('aborts inside sendWolMagicPacketUdp with zero sends when target profile is deleted or revoked while socket.bind is pending', async () => {
    const createDeferredSocket = () => {
      let bindCb: (() => void) | null = null;
      let sendCalls = 0;
      let closeCalls = 0;
      const socket: WolUdpSocketLike = {
        once: () => socket,
        bind: (_port, cb) => {
          bindCb = cb;
          return socket;
        },
        setBroadcast: () => socket,
        send: (_msg, _offset, _length, _port, _addr, cb) => {
          sendCalls += 1;
          cb(null);
          return socket;
        },
        close: () => {
          closeCalls += 1;
          return socket;
        },
      };
      return {
        socket,
        triggerBind: () => bindCb?.(),
        getSendCalls: () => sendCalls,
        getCloseCalls: () => closeCalls,
      };
    };

    const socketsDelete: Array<ReturnType<typeof createDeferredSocket>> = [];
    const hDelete = makeHarness({
      localNetworks: {
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        en1: [{ address: '10.0.0.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:31', internal: false }],
      },
      sendUdpPacket: (packet, broadcastAddress, port, beforeSend) => {
        const fake = createDeferredSocket();
        socketsDelete.push(fake);
        return sendWolMagicPacketUdp(packet, broadcastAddress, port, beforeSend, () => fake.socket);
      },
    });
    hDelete.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      { mac: 'A4:83:E7:12:34:57', broadcastAddress: '10.0.0.255', subnetCidr: '10.0.0.0/24' },
    ]);
    const wakeDelete = hDelete.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'ctrl-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(socketsDelete).toHaveLength(1);
    hDelete.service.forgetDevice('target-pc');
    socketsDelete[0]!.triggerBind();
    await expect(wakeDelete).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(socketsDelete).toHaveLength(1);
    expect(socketsDelete[0]!.getSendCalls()).toBe(0);
    expect(socketsDelete[0]!.getCloseCalls()).toBe(1);

    const socketsRevoke: Array<ReturnType<typeof createDeferredSocket>> = [];
    const hRevoke = makeHarness({
      invokePeerWol: async () => {
        throw new Error('[WOL_PROFILE_FORBIDDEN] Peer is not authorized as a LAN wake proxy for this computer');
      },
      sendUdpPacket: (packet, broadcastAddress, port, beforeSend) => {
        const fake = createDeferredSocket();
        socketsRevoke.push(fake);
        return sendWolMagicPacketUdp(packet, broadcastAddress, port, beforeSend, () => fake.socket);
      },
    });
    hRevoke.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);
    const wakeRevoke = hRevoke.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'ctrl-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(socketsRevoke).toHaveLength(1);
    await hRevoke.service.syncOnlinePeers(
      [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      { force: true },
    );
    socketsRevoke[0]!.triggerBind();
    await expect(wakeRevoke).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(socketsRevoke[0]!.getSendCalls()).toBe(0);
    expect(socketsRevoke[0]!.getCloseCalls()).toBe(1);
  });

  it('invalidates cached profile and in-flight sync when an online target disables remote control before going offline, while preserving normal offline cache', async () => {
    let releaseSlowProfile!: (value: unknown) => void;
    let slowMode = false;
    const h = makeHarness({
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-disabled', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'target-normal', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId, req) => {
        if (req.op !== 'profile') throw new Error('unexpected op');
        if (deviceId === 'target-disabled' && slowMode) {
          return new Promise((resolve) => {
            releaseSlowProfile = resolve;
          });
        }
        return {
          version: 1,
          interfaces: [
            {
              mac: deviceId === 'target-disabled' ? 'A4:83:E7:12:34:56' : 'A4:83:E7:12:34:57',
              broadcastAddress: '192.168.1.255',
              subnetCidr: '192.168.1.0/24',
            },
          ],
          remotePowerEnabled: false,
        };
      },
    });

    await h.service.syncOnlinePeers();
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-disabled')).not.toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-normal')).not.toBeNull();

    h.advanceClock(65_000);
    slowMode = true;
    const staleSync = h.service.syncOnlinePeers();
    await Promise.resolve();
    await Promise.resolve();

    const onlineDisabledDirectory: WolAccountDevice[] = [
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-disabled', online: true, platform: 'win32', remoteControlEnabled: false, controlEnabled: true, isSelf: false },
      { deviceId: 'target-normal', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    const disableSync = h.service.syncOnlinePeers(onlineDisabledDirectory);
    expect(freshReader.getDevice('global:user-1', 'target-disabled')).toBeNull();

    releaseSlowProfile({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await Promise.all([staleSync, disableSync]);

    h.setDevices([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-disabled', online: false, platform: 'win32', remoteControlEnabled: false, controlEnabled: true, isSelf: false },
      { deviceId: 'target-normal', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    expect(freshReader.getDevice('global:user-1', 'target-disabled')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-normal')).not.toBeNull();

    const probe = await h.service.handleRemoteRequest({ op: 'probe' }, 'phone-1');
    expect('wakeableTargets' in probe && probe.wakeableTargets.map((t) => t.deviceId)).toEqual(['target-normal']);
    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-disabled' }, 'phone-1'),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    const normalWake = await h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-normal' }, 'phone-1');
    expect('packetsSent' in normalWake && normalWake.packetsSent).toBe(1);
    expect(h.sentPackets).toHaveLength(1);
  });

  it('blocks revoked profiles immediately in-process and reports explicit persistence failure on registry write or rename errors, flushing once disk recovers', async () => {
    let failMode: 'none' | 'write' | 'rename' = 'none';
    const h = makeHarness({
      registryFsOps: {
        writeFileSync: ((file, data, options) => {
          if (failMode === 'write') {
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          }
          return fs.writeFileSync(file, data, options);
        }) as typeof fs.writeFileSync,
        renameSync: ((oldPath, newPath) => {
          if (failMode === 'rename') {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          }
          return fs.renameSync(oldPath, newPath);
        }) as typeof fs.renameSync,
      },
    });

    expect(
      h.registryStore.upsertDevice('global:user-1', 'target-pc', [
        { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);
    expect(
      h.registryStore.upsertDevice('global:user-1', 'target-2', [
        { mac: 'A4:83:E7:12:34:57', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);

    failMode = 'rename';
    const renameFail = h.registryStore.removeDevice('global:user-1', 'target-pc');
    expect(renameFail).toEqual({ removed: true, persisted: false, errorCode: 'EACCES' });
    expect(h.registryStore.hasPendingPersistenceFailure()).toBe(true);

    const registryPath = path.join(tempDir, 'device-link-wol-registry.json');
    const futureTime = new Date(Date.now() + 10_000);
    fs.utimesSync(registryPath, futureTime, futureTime);

    expect(h.registryStore.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(h.registryStore.listAccountDevices('global:user-1').map((r) => r.deviceId)).toEqual(['target-2']);
    const probeAfterRenameFail = await h.service.handleRemoteRequest({ op: 'probe' }, 'phone-1');
    expect('wakeableTargets' in probeAfterRenameFail && probeAfterRenameFail.wakeableTargets).toEqual([]);
    await expect(
      h.service.handleRemoteRequest({ op: 'wake', targetDeviceId: 'target-pc' }, 'phone-1'),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(h.sentPackets).toHaveLength(0);

    failMode = 'write';
    const writeFail = h.registryStore.removeDevice('global:user-1', 'target-2');
    expect(writeFail).toEqual({ removed: true, persisted: false, errorCode: 'ENOSPC' });
    expect(h.registryStore.getDevice('global:user-1', 'target-2')).toBeNull();

    failMode = 'none';
    const flushed = h.registryStore.flushPendingChanges();
    expect(flushed).toEqual({ persisted: true });
    expect(h.registryStore.hasPendingPersistenceFailure()).toBe(false);

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-2')).toBeNull();
  });

  it('distinguishes transient registry read failures from missing files on delete and retry without erasing other accounts', async () => {
    const seeder = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(
      seeder.upsertDevice('global:user-1', 'target-pc', [
        { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);
    expect(
      seeder.upsertDevice('global:user-2', 'other-account-pc', [
        { mac: 'A4:83:E7:12:34:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);

    let readError: NodeJS.ErrnoException | null = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    let writeError: NodeJS.ErrnoException | null = null;
    const h1 = makeHarness({
      registryFsOps: {
        readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
          if (readError) throw readError;
          return fs.readFileSync(...args);
        }) as typeof fs.readFileSync,
        writeFileSync: ((...args: Parameters<typeof fs.writeFileSync>) => {
          if (writeError) throw writeError;
          return fs.writeFileSync(...args);
        }) as typeof fs.writeFileSync,
      },
    });

    const delDuringReadErr = h1.registryStore.removeDevice('global:user-1', 'target-pc');
    expect(delDuringReadErr).toEqual({ removed: true, persisted: false, errorCode: 'EACCES' });
    expect(h1.registryStore.hasPendingPersistenceFailure()).toBe(true);
    expect(h1.registryStore.getDevice('global:user-1', 'target-pc')).toBeNull();

    readError = null;
    expect(h1.registryStore.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(h1.registryStore.getDevice('global:user-2', 'other-account-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:99');

    expect(h1.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    expect(h1.registryStore.hasPendingPersistenceFailure()).toBe(false);
    const readerAfterPath1 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerAfterPath1.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(readerAfterPath1.getDevice('global:user-2', 'other-account-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:99');

    expect(
      seeder.upsertDevice('global:user-1', 'target-pc', [
        { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);
    const h2 = makeHarness({
      registryFsOps: {
        readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
          if (readError) throw readError;
          return fs.readFileSync(...args);
        }) as typeof fs.readFileSync,
        writeFileSync: ((...args: Parameters<typeof fs.writeFileSync>) => {
          if (writeError) throw writeError;
          return fs.writeFileSync(...args);
        }) as typeof fs.writeFileSync,
      },
    });
    writeError = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    expect(h2.registryStore.removeDevice('global:user-1', 'target-pc')).toEqual({
      removed: true,
      persisted: false,
      errorCode: 'ENOSPC',
    });

    writeError = null;
    readError = Object.assign(new Error('io error'), { code: 'EIO' });
    const registryPath = path.join(tempDir, 'device-link-wol-registry.json');
    const futureTime = new Date(Date.now() + 20_000);
    fs.utimesSync(registryPath, futureTime, futureTime);

    expect(h2.registryStore.flushPendingChanges()).toEqual({ persisted: false, errorCode: 'EIO' });
    expect(h2.registryStore.hasPendingPersistenceFailure()).toBe(true);
    const readerDuringRetryReadFail = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerDuringRetryReadFail.getDevice('global:user-2', 'other-account-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:99');

    readError = null;
    expect(h2.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    const readerAfterPath2 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerAfterPath2.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(readerAfterPath2.getDevice('global:user-2', 'other-account-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:99');
  });

  it('invalidates queued and in-flight first-time profile syncs when a peer is removed from an authoritative directory with no prior disk record', async () => {
    const resolvers = new Map<string, (value: unknown) => void>();
    const invokedPeers: string[] = [];
    const h = makeHarness({
      invokePeerWol: (deviceId) => {
        invokedPeers.push(deviceId);
        return new Promise((resolve) => {
          resolvers.set(deviceId, resolve);
        });
      },
    });

    const initialDirectory: WolAccountDevice[] = [
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'peer-inflight', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-keep-1', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-keep-2', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-keep-3', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-queued', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    const firstSync = h.service.syncOnlinePeers(initialDirectory);
    await Promise.resolve();
    await Promise.resolve();
    expect(invokedPeers).toEqual(['peer-inflight', 'peer-keep-1', 'peer-keep-2', 'peer-keep-3']);

    const reducedDirectory = initialDirectory.filter(
      (d) => d.deviceId !== 'peer-inflight' && d.deviceId !== 'peer-queued',
    );
    const secondSync = h.service.syncOnlinePeers(reducedDirectory);

    for (const [id, resolve] of resolvers.entries()) {
      resolve({
        version: 1,
        interfaces: [{ mac: `A4:83:E7:12:34:0${id.slice(-1).replace(/\D/g, '1')}`, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
    }
    await Promise.all([firstSync, secondSync]);

    expect(invokedPeers).not.toContain('peer-queued');
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-inflight')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-queued')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-keep-1')).not.toBeNull();
  });

  it('invalidates cached profile on authenticated online-disabled presence and preserves cache on offline or transient control unavailability', async () => {
    const h = makeHarness();
    h.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);

    await h.service.syncOnlinePeers([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, remoteControlExplicitlyDisabled: false, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: false, remoteControlExplicitlyDisabled: false, controlEnabled: true, isSelf: false },
    ]);
    expect(h.registryStore.getDevice('global:user-1', 'target-pc')).not.toBeNull();

    expect(h.service.handlePeerPresenceChange({ deviceId: 'target-pc', online: false })).toEqual({ invalidated: false });
    expect(h.registryStore.getDevice('global:user-1', 'target-pc')).not.toBeNull();

    expect(
      h.service.handlePeerPresenceChange({ deviceId: 'target-pc', online: true, remoteControlEnabled: false }),
    ).toEqual({ invalidated: true });
    expect(h.registryStore.getDevice('global:user-1', 'target-pc')).toBeNull();
  });

  it('accumulates unpersisted removals across consecutive directory refreshes during disk read failure so a re-registered device never resurrects its stale profile', async () => {
    const seeder = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(
      seeder.upsertDevice('global:user-1', 'target-pc', [
        { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ], undefined, { directoryScope: 'official' }),
    ).toBe(true);
    expect(
      seeder.upsertDevice('global:user-1', 'target-keep', [
        { mac: 'A4:83:E7:12:34:57', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ], undefined, { directoryScope: 'official' }),
    ).toBe(true);

    let readError: NodeJS.ErrnoException | null = Object.assign(new Error('io error'), { code: 'EIO' });
    const store = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
          if (readError) throw readError;
          return fs.readFileSync(...args);
        }) as typeof fs.readFileSync,
      },
    });

    expect(
      store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac', 'target-keep'])),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });

    expect(
      store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac', 'target-keep', 'target-pc'])),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });

    readError = null;
    expect(store.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(store.getDevice('global:user-1', 'target-keep')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:57');
    expect(store.flushPendingChanges()).toEqual({ persisted: true });
    expect(store.hasPendingPersistenceFailure()).toBe(false);

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-keep')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:57');

    expect(
      store.upsertDevice('global:user-1', 'target-pc', [
        { mac: 'A4:83:E7:99:88:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);
    expect(freshReader.getDevice('global:user-1', 'target-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:99:88:77');
  });

  it('returns retryable WOL_UNAVAILABLE instead of WOL_PROFILE_FORBIDDEN when a partial/stale directory omits an authorized proxy, preserving proxy cache', async () => {
    const target = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => path.join(tempDir, 'target'),
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'target-pc',
      listAccountDevices: async () => ({
        authoritative: false,
        devices: [
          { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        ],
      }),
      isRemotePowerControlEnabled: () => false,
      isControllerAuthorized: () => true,
      isProfileProxyAuthorized: (id) => id === 'proxy-mac',
      invokePeerWol: async () => { throw new Error('unused'); },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', mac: 'a4:83:e7:12:34:56', internal: false }],
      }),
    });

    await expect(
      target.handleRemoteRequest({ op: 'profile' }, 'proxy-mac', { controllerPlatform: 'darwin', isMobileController: false }),
    ).rejects.toThrow(/\[WOL_UNAVAILABLE\]/);

    const proxy = makeHarness({
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (_deviceId, req) =>
        target.handleRemoteRequest(req, 'proxy-mac', { controllerPlatform: 'darwin', isMobileController: false }),
    });
    proxy.registryStore.upsertDevice('global:user-1', 'target-pc', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);
    await proxy.service.syncOnlinePeers(undefined, { force: true });
    expect(proxy.registryStore.getDevice('global:user-1', 'target-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:56');
  });

  it('prunes cached profiles, invalidates in-flight first-time syncs, and clears sync cooldown on an authoritative empty directory while preserving cache on non-authoritative empty reads', async () => {
    let releaseInFlight!: (value: unknown) => void;
    let reRegisteredSyncCount = 0;
    const h = makeHarness({
      invokePeerWol: (deviceId, req) => {
        if (req.op !== 'profile') throw new Error('unexpected op');
        if (deviceId === 'peer-first-inflight') {
          return new Promise((resolve) => {
            releaseInFlight = resolve;
          });
        }
        if (deviceId === 'target-existing') {
          reRegisteredSyncCount += 1;
          return Promise.resolve({
            version: 1,
            interfaces: [{ mac: 'A4:83:E7:99:88:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
            remotePowerEnabled: false,
          });
        }
        throw new Error('unexpected device');
      },
    });

    await h.service.syncOnlinePeers([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    expect(reRegisteredSyncCount).toBe(1);
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-existing')).not.toBeNull();

    const firstSync = h.service.syncOnlinePeers([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-first-inflight', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    const nonAuthSync = h.service.syncOnlinePeers({ devices: [], authoritative: false });
    expect(freshReader.getDevice('global:user-1', 'target-existing')).not.toBeNull();

    const authEmptySync = h.service.syncOnlinePeers({ devices: [], authoritative: true });
    expect(freshReader.getDevice('global:user-1', 'target-existing')).toBeNull();

    releaseInFlight({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await Promise.all([firstSync, nonAuthSync, authEmptySync]);
    expect(freshReader.getDevice('global:user-1', 'peer-first-inflight')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-existing')).toBeNull();

    await h.service.syncOnlinePeers([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    expect(reRegisteredSyncCount).toBe(2);
    expect(freshReader.getDevice('global:user-1', 'target-existing')?.interfaces[0]?.mac).toBe('A4:83:E7:99:88:77');
  });

  it('reads a fresh authoritative empty directory on a second argument-free syncOnlinePeers call even while an earlier first-time profile sync is hung', async () => {
    let releaseHungProfile!: (value: unknown) => void;
    let directoryReadCount = 0;
    let currentDirectory: WolAccountDevice[] = [
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'peer-hung-first', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    const h = makeHarness({
      listAccountDevices: async () => {
        directoryReadCount += 1;
        return currentDirectory;
      },
      invokePeerWol: (deviceId) => {
        if (deviceId === 'peer-hung-first') {
          return new Promise((resolve) => {
            releaseHungProfile = resolve;
          });
        }
        throw new Error('unexpected peer');
      },
    });
    h.registryStore.upsertDevice('global:user-1', 'peer-existing', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'official' });

    const hungSync = h.service.syncOnlinePeers();
    await Promise.resolve();
    await Promise.resolve();
    expect(directoryReadCount).toBe(1);

    currentDirectory = [];
    await h.service.syncOnlinePeers();
    expect(directoryReadCount).toBe(2);
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-existing')).toBeNull();

    releaseHungProfile({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:12:34:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await hungSync;
    expect(freshReader.getDevice('global:user-1', 'peer-hung-first')).toBeNull();
  });

  it('enforces a single service-wide 4-way profile concurrency cap across overlapping batches while allowing directory pruning to run immediately', async () => {
    const resolvers = new Map<string, (value: unknown) => void>();
    let inFlight = 0;
    let maxInFlight = 0;
    const h = makeHarness({
      invokePeerWol: (deviceId) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise((resolve) => {
          resolvers.set(deviceId, (val) => {
            inFlight -= 1;
            resolve(val);
          });
        });
      },
    });
    h.registryStore.upsertDevice('global:user-1', 'peer-removed', [
      { mac: 'A4:83:E7:12:34:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'official' });

    const makePeer = (id: string): WolAccountDevice => ({
      deviceId: id,
      online: true,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };

    const batch1 = h.service.syncOnlinePeers([
      selfRow,
      makePeer('peer-1'),
      makePeer('peer-2'),
      makePeer('peer-3'),
      makePeer('peer-4'),
      makePeer('peer-removed'),
    ]);
    await Promise.resolve();
    await Promise.resolve();
    expect(inFlight).toBe(4);
    expect(maxInFlight).toBe(4);

    const batch2 = h.service.syncOnlinePeers([
      selfRow,
      makePeer('peer-1'),
      makePeer('peer-2'),
      makePeer('peer-3'),
      makePeer('peer-4'),
      makePeer('peer-5'),
      makePeer('peer-6'),
      makePeer('peer-7'),
      makePeer('peer-8'),
    ]);
    await Promise.resolve();
    await Promise.resolve();

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-removed')).toBeNull();
    expect(inFlight).toBe(4);
    expect(maxInFlight).toBe(4);

    for (let i = 1; i <= 4; i += 1) {
      resolvers.get(`peer-${i}`)!({
        version: 1,
        interfaces: [{ mac: `A4:83:E7:12:34:0${i}`, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
    }
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(maxInFlight).toBe(4);
    expect(inFlight).toBe(4);

    for (let i = 5; i <= 8; i += 1) {
      resolvers.get(`peer-${i}`)!({
        version: 1,
        interfaces: [{ mac: `A4:83:E7:12:34:0${i}`, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
    }
    await Promise.all([batch1, batch2]);
    expect(inFlight).toBe(0);
    expect(maxInFlight).toBe(4);
    for (let i = 1; i <= 8; i += 1) {
      expect(freshReader.getDevice('global:user-1', `peer-${i}`)).not.toBeNull();
    }
    expect(freshReader.getDevice('global:user-1', 'peer-removed')).toBeNull();
  });

  it('invalidates wolRegistryStore cache on atomic rewrite even when stat.mtimeMs is unchanged (Windows NTFS coarse mtime)', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wol-ntfs-mtime-'));
    try {
      const writer = createWolRegistryStore({ getUserDataDir: () => tempDir });
      expect(
        writer.upsertDevice('global:user-1', 'target-existing', [
          { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ]),
      ).toBe(true);
      expect(
        writer.upsertDevice('global:user-1', 'target-updated', [
          { mac: 'A4:83:E7:11:11:11', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ]),
      ).toBe(true);

      const frozenMs = 1_760_000_000_000;
      const reader = createWolRegistryStore({
        getUserDataDir: () => tempDir,
        fsOps: {
          statSync: ((targetPath: fs.PathLike) => {
            const real = fs.statSync(targetPath);
            return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
              mtimeMs: frozenMs,
              ctimeMs: frozenMs,
            });
          }) as typeof fs.statSync,
        },
      });

      expect(reader.getDevice('global:user-1', 'target-existing')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:56');
      expect(reader.getDevice('global:user-1', 'target-updated')?.interfaces[0]?.mac).toBe('A4:83:E7:11:11:11');

      expect(writer.removeDevice('global:user-1', 'target-existing')).toMatchObject({ removed: true, persisted: true });
      expect(
        writer.upsertDevice('global:user-1', 'target-updated', [
          { mac: 'A4:83:E7:99:88:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ]),
      ).toBe(true);

      expect(reader.getDevice('global:user-1', 'target-existing')).toBeNull();
      expect(reader.getDevice('global:user-1', 'target-updated')?.interfaces[0]?.mac).toBe('A4:83:E7:99:88:77');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('scopes directory pruning and in-flight sync invalidation to directoryScope while preserving legacy unknown-source records until explicit revocation', async () => {
    let releaseRelayFirstSync!: (val: unknown) => void;
    let releaseRelayRemovedSync!: (val: unknown) => void;
    const h = makeHarness({
      invokePeerWol: (deviceId) => {
        if (deviceId === 'relay-a-inflight') {
          return new Promise((resolve) => { releaseRelayFirstSync = resolve; });
        }
        if (deviceId === 'relay-a-removed-inflight') {
          return new Promise((resolve) => { releaseRelayRemovedSync = resolve; });
        }
        return Promise.resolve({
          version: 1,
          interfaces: [{ mac: 'A4:83:E7:22:33:44', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          remotePowerEnabled: false,
        });
      },
    });

    h.registryStore.upsertDevice('global:user-1', 'legacy-unknown-pc', [
      { mac: 'A4:83:E7:10:20:30', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);
    h.registryStore.upsertDevice('global:user-1', 'dual-scope-pc', [
      { mac: 'A4:83:E7:30:40:50', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'official' });
    h.registryStore.upsertDevice('global:user-1', 'dual-scope-pc', [
      { mac: 'A4:83:E7:30:40:50', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:aaa' });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makeOnlinePeer = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: true,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const relaySync = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:aaa',
      devices: [
        selfRow,
        makeOnlinePeer('relay-a-inflight'),
        makeOnlinePeer('relay-a-removed-inflight'),
        { ...makeOnlinePeer('dual-scope-pc'), online: false },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'legacy-unknown-pc')).not.toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'dual-scope-pc')?.directoryScopes).toEqual(['relay:aaa']);

    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:aaa',
      devices: [selfRow, makeOnlinePeer('relay-a-inflight')],
    });
    expect(h.registryStore.getDevice('global:user-1', 'dual-scope-pc')).toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'legacy-unknown-pc')).not.toBeNull();

    releaseRelayFirstSync({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:55:66:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    releaseRelayRemovedSync({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:88:99:AA', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await relaySync;

    expect(h.registryStore.getDevice('global:user-1', 'relay-a-inflight')?.directoryScopes).toEqual(['relay:aaa']);
    expect(h.registryStore.getDevice('global:user-1', 'relay-a-removed-inflight')).toBeNull();

    h.service.forgetDevice('legacy-unknown-pc');
    expect(h.registryStore.getDevice('global:user-1', 'legacy-unknown-pc')).toBeNull();
  });

  it('isolates cross-directory generation checks: A prune preserves in-flight B sync while aborting in-flight A wake before UDP send', async () => {
    let releaseBProfile!: (val: unknown) => void;
    let releaseUdpSend!: () => void;
    let udpBeforeSendRan = 0;
    let packetsActuallySent = 0;
    let activeDirectorySnapshot: {
      authoritative: boolean;
      directoryScope: string;
      devices: WolAccountDevice[];
    } = {
      authoritative: false,
      directoryScope: 'relay:aaa',
      devices: [],
    };
    let suspendNextUdp = false;

    const h = makeHarness({
      listAccountDevices: async () => activeDirectorySnapshot,
      invokePeerWol: (deviceId) => {
        if (deviceId === 'same-device-ab') {
          return new Promise((resolve) => {
            releaseBProfile = resolve;
          });
        }
        throw new Error(`unexpected invokePeerWol: ${deviceId}`);
      },
      sendUdpPacket: async (_packet, _broadcast, _port, beforeSend) => {
        if (suspendNextUdp) {
          suspendNextUdp = false;
          await new Promise<void>((resolve) => {
            releaseUdpSend = resolve;
          });
        }
        udpBeforeSendRan += 1;
        beforeSend?.();
        packetsActuallySent += 1;
      },
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      online,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    h.registryStore.upsertDevice('global:user-1', 'same-device-ab', [
      { mac: 'A4:83:E7:11:22:33', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:aaa' });

    const bSyncPromise = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer('same-device-ab', true)],
    });
    await Promise.resolve();
    await Promise.resolve();

    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:aaa',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'same-device-ab')).toBeNull();

    releaseBProfile({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:44:55:66', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await bSyncPromise;
    const savedFromB = h.registryStore.getDevice('global:user-1', 'same-device-ab');
    expect(savedFromB?.interfaces[0]?.mac).toBe('A4:83:E7:44:55:66');
    expect(savedFromB?.directoryScopes).toEqual(['official']);

    h.registryStore.upsertDevice('global:user-1', 'dual-wake-target', [
      { mac: 'A4:83:E7:77:88:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:aaa' });
    h.registryStore.upsertDevice('global:user-1', 'dual-wake-target', [
      { mac: 'A4:83:E7:77:88:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'official' });

    activeDirectorySnapshot = {
      authoritative: false,
      directoryScope: 'relay:aaa',
      devices: [selfRow, makePeer('dual-wake-target', false)],
    };
    suspendNextUdp = true;
    const wakeAPromise = h.service.executeLocalWake('dual-wake-target', 'controller-ios');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:aaa',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'dual-wake-target')?.directoryScopes).toEqual(['official']);

    releaseUdpSend();
    await expect(wakeAPromise).rejects.toThrow('[WOL_TARGET_UNKNOWN]');
    expect(udpBeforeSendRan).toBe(1);
    expect(packetsActuallySent).toBe(0);

    activeDirectorySnapshot = {
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer('dual-wake-target', false)],
    };
    h.advanceClock(11_000);
    const wakeB = await h.service.executeLocalWake('dual-wake-target', 'controller-2');
    expect(wakeB.packetsSent).toBe(1);
    expect(packetsActuallySent).toBe(1);
  });

  it('cancels wakes admitted by partial/unscoped snapshots on later removal and isolates wake/sync tokens across account switches', async () => {
    let packetsActuallySent = 0;
    let releaseUdpSend!: () => void;
    let suspendNextUdp = false;
    let nextDirectoryRead: () => Promise<WolAccountDevicesResult> = async () => ({
      authoritative: false,
      devices: [],
    });
    const profileResolvers: Array<(val: unknown) => void> = [];

    const h = makeHarness({
      listAccountDevices: () => nextDirectoryRead(),
      invokePeerWol: () => new Promise((resolve) => {
        profileResolvers.push(resolve);
      }),
      sendUdpPacket: async (_packet, _broadcast, _port, beforeSend) => {
        if (suspendNextUdp) {
          suspendNextUdp = false;
          await new Promise<void>((resolve) => {
            releaseUdpSend = resolve;
          });
        }
        beforeSend?.();
        packetsActuallySent += 1;
      },
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const offlineTarget: WolAccountDevice = {
      deviceId: 'target-shared',
      online: false,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    };
    const onlineTarget: WolAccountDevice = {
      ...offlineTarget,
      online: true,
    };

    h.registryStore.upsertDevice('global:user-1', 'target-shared', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:other' });

    nextDirectoryRead = async () => ({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, offlineTarget],
    });
    suspendNextUdp = true;
    const partialWake = h.service.executeLocalWake('target-shared', 'ios-1');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'target-shared')?.directoryScopes).toEqual(['relay:other']);
    releaseUdpSend();
    await expect(partialWake).rejects.toThrow('[WOL_TARGET_UNKNOWN]');
    expect(packetsActuallySent).toBe(0);

    h.advanceClock(11_000);
    nextDirectoryRead = async () => ({
      authoritative: false,
      devices: [selfRow, offlineTarget],
    });
    suspendNextUdp = true;
    const unscopedWake = h.service.executeLocalWake('target-shared', 'ios-1');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'target-shared')?.directoryScopes).toEqual(['relay:other']);
    releaseUdpSend();
    await expect(unscopedWake).rejects.toThrow('[WOL_TARGET_UNKNOWN]');
    expect(packetsActuallySent).toBe(0);

    let resolveOldAccountDir!: (val: WolAccountDevicesResult) => void;
    nextDirectoryRead = () => new Promise<WolAccountDevicesResult>((resolve) => {
      resolveOldAccountDir = resolve;
    });
    const oldAccountWake = h.service.executeLocalWake('target-shared', 'ios-old');
    await Promise.resolve();

    h.setAccountScope('global:user-2');
    h.registryStore.upsertDevice('global:user-2', 'target-shared', [
      { mac: 'A4:83:E7:65:43:21', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:other' });

    nextDirectoryRead = async () => ({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, offlineTarget],
    });
    suspendNextUdp = true;
    const newAccountWake = h.service.executeLocalWake('target-shared', 'ios-new');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    resolveOldAccountDir({ authoritative: true, directoryScope: 'official', devices: [selfRow, offlineTarget] });
    await expect(oldAccountWake).rejects.toThrow('[WOL_UNAVAILABLE]');

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-2', 'target-shared')?.directoryScopes).toEqual(['relay:other']);
    releaseUdpSend();
    await expect(newAccountWake).rejects.toThrow('[WOL_TARGET_UNKNOWN]');
    expect(packetsActuallySent).toBe(0);

    h.setAccountScope('global:user-3');
    const oldSync = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, onlineTarget],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(profileResolvers).toHaveLength(1);

    h.setAccountScope('global:user-4');
    const newSync = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, onlineTarget],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(profileResolvers).toHaveLength(2);

    profileResolvers[0]!({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:AA:AA:AA', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await oldSync;

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });

    profileResolvers[1]!({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:BB:BB:BB', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await newSync;
    expect(h.registryStore.getDevice('global:user-4', 'target-shared')).toBeNull();

    h.setAccountScope('global:user-5');
    const partialKeepSync = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, { ...onlineTarget, deviceId: 'partial-keep' }],
    });
    const partialDropSync = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, { ...onlineTarget, deviceId: 'partial-drop' }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(profileResolvers).toHaveLength(4);

    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:unrelated',
      devices: [selfRow],
    });
    profileResolvers[2]!({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:CC:CC:CC', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await partialKeepSync;
    const savedPartialKeep = h.registryStore.getDevice('global:user-5', 'partial-keep');
    expect(savedPartialKeep?.interfaces[0]?.mac).toBe('A4:83:E7:CC:CC:CC');
    expect(savedPartialKeep?.directoryScopes).toBeUndefined();

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    profileResolvers[3]!({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:DD:DD:DD', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await partialDropSync;
    expect(h.registryStore.getDevice('global:user-5', 'partial-drop')).toBeNull();
  });

  it('keeps complete directory tagging independent of partial sync dedup and cooldown for both finished and in-flight timings while preserving other relay scopes', async () => {
    const pendingByPeer = new Map<string, Array<(val: unknown) => void>>();
    const invokeCountByPeer = new Map<string, number>();

    const h = makeHarness({
      invokePeerWol: (deviceId) => {
        invokeCountByPeer.set(deviceId, (invokeCountByPeer.get(deviceId) ?? 0) + 1);
        return new Promise((resolve) => {
          const list = pendingByPeer.get(deviceId) ?? [];
          list.push(resolve);
          pendingByPeer.set(deviceId, list);
        });
      },
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makeOnlinePeer = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: true,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });
    const macReply = (mac: string) => ({
      version: 1,
      interfaces: [{ mac, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });

    h.registryStore.upsertDevice('global:user-1', 'relay-other-pc', [
      { mac: 'A4:83:E7:00:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:other' });

    const partialA = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, makeOnlinePeer('peer-timing-a')],
    });
    await Promise.resolve();
    await Promise.resolve();
    pendingByPeer.get('peer-timing-a')!.shift()!(macReply('A4:83:E7:11:00:01'));
    await partialA;
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-a')?.directoryScopes).toBeUndefined();

    const completeA = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOnlinePeer('peer-timing-a')],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(invokeCountByPeer.get('peer-timing-a')).toBe(2);
    pendingByPeer.get('peer-timing-a')!.shift()!(macReply('A4:83:E7:11:00:01'));
    await completeA;
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-a')?.directoryScopes).toEqual(['official']);

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-a')).toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'relay-other-pc')?.directoryScopes).toEqual(['relay:other']);

    h.registryStore.upsertDevice('global:user-1', 'peer-timing-b-dual', [
      { mac: 'A4:83:E7:22:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:other' });

    const partialB = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, makeOnlinePeer('peer-timing-b'), makeOnlinePeer('peer-timing-b-dual')],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(invokeCountByPeer.get('peer-timing-b')).toBe(1);
    expect(invokeCountByPeer.get('peer-timing-b-dual')).toBe(1);

    const completeB = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOnlinePeer('peer-timing-b'), makeOnlinePeer('peer-timing-b-dual')],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(invokeCountByPeer.get('peer-timing-b')).toBe(2);
    expect(invokeCountByPeer.get('peer-timing-b-dual')).toBe(2);

    const partialBResolver = pendingByPeer.get('peer-timing-b')!.shift()!;
    const completeBResolver = pendingByPeer.get('peer-timing-b')!.shift()!;
    const partialDualResolver = pendingByPeer.get('peer-timing-b-dual')!.shift()!;
    const completeDualResolver = pendingByPeer.get('peer-timing-b-dual')!.shift()!;

    completeBResolver({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:99:00:01', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
      remotePowerEnabled: false,
    });
    completeDualResolver({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:99:00:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
      remotePowerEnabled: false,
    });
    await completeB;
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-b')?.directoryScopes).toEqual(['official']);
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-b-dual')?.directoryScopes).toEqual(['relay:other', 'official']);

    partialBResolver(macReply('A4:83:E7:22:00:01'));
    partialDualResolver(macReply('A4:83:E7:22:00:02'));
    await partialB;
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-b')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:99:00:01', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-b-dual')).toMatchObject({
      directoryScopes: ['relay:other', 'official'],
      interfaces: [{ mac: 'A4:83:E7:99:00:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-b')).toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-b-dual')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:99:00:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });
    expect(h.registryStore.getDevice('global:user-1', 'relay-other-pc')?.directoryScopes).toEqual(['relay:other']);

    const partialC = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, makeOnlinePeer('peer-offline-after-partial'), makeOnlinePeer('peer-timeout-complete')],
    });
    await Promise.resolve();
    await Promise.resolve();
    pendingByPeer.get('peer-offline-after-partial')!.shift()!(macReply('A4:83:E7:33:00:01'));
    pendingByPeer.get('peer-timeout-complete')!.shift()!(macReply('A4:83:E7:33:00:02'));
    await partialC;
    expect(h.registryStore.getDevice('global:user-1', 'peer-offline-after-partial')?.directoryScopes).toBeUndefined();
    expect(h.registryStore.getDevice('global:user-1', 'peer-timeout-complete')?.directoryScopes).toBeUndefined();

    const partialD = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, makeOnlinePeer('peer-late-after-offline-confirm')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const completeCDE = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [
        selfRow,
        { ...makeOnlinePeer('peer-offline-after-partial'), online: false },
        { ...makeOnlinePeer('peer-late-after-offline-confirm'), online: false },
        makeOnlinePeer('peer-timeout-complete'),
      ],
    });
    await Promise.resolve();
    await Promise.resolve();
    pendingByPeer.get('peer-timeout-complete')!.shift()!(null);
    await completeCDE;

    expect(h.registryStore.getDevice('global:user-1', 'peer-offline-after-partial')?.directoryScopes).toEqual(['official']);
    expect(h.registryStore.getDevice('global:user-1', 'peer-timeout-complete')?.directoryScopes).toEqual(['official']);

    pendingByPeer.get('peer-late-after-offline-confirm')!.shift()!(macReply('A4:83:E7:33:00:03'));
    await partialD;
    expect(h.registryStore.getDevice('global:user-1', 'peer-late-after-offline-confirm')?.directoryScopes).toEqual(['official']);

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-offline-after-partial')).toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'peer-timeout-complete')).toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'peer-late-after-offline-confirm')).toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'relay-other-pc')?.directoryScopes).toEqual(['relay:other']);
  });

  it('persists an earlier in-flight relay B profile when relay A wrote first and was then pruned by A', async () => {
    const pendingByPeer = new Map<string, Array<(val: unknown) => void>>();
    const h = makeHarness({
      invokePeerWol: (deviceId) =>
        new Promise((resolve) => {
          const list = pendingByPeer.get(deviceId) ?? [];
          list.push(resolve);
          pendingByPeer.set(deviceId, list);
        }),
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const peerRow: WolAccountDevice = {
      deviceId: 'peer-a-pruned',
      online: true,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    };

    const syncB = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      devices: [selfRow, peerRow],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingByPeer.get('peer-a-pruned')).toHaveLength(1);

    const syncA = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, peerRow],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingByPeer.get('peer-a-pruned')).toHaveLength(2);

    const resolveB = pendingByPeer.get('peer-a-pruned')!.shift()!;
    const resolveA = pendingByPeer.get('peer-a-pruned')!.shift()!;
    resolveA({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:AA:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await syncA;
    expect(h.registryStore.getDevice('global:user-1', 'peer-a-pruned')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:AA:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });

    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-a-pruned')).toBeNull();

    resolveB({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:BB:00:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
      remotePowerEnabled: false,
    });
    await syncB;
    expect(h.registryStore.getDevice('global:user-1', 'peer-a-pruned')).toMatchObject({
      directoryScopes: ['relay:bbb'],
      interfaces: [{ mac: 'A4:83:E7:BB:00:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });

    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-a-pruned')).toBeNull();
  });

  it('does not advance accepted profile seq on disk EIO so an earlier relay B reply persists after recovery', async () => {
    let failRenameWithEio = false;
    const pendingByPeer = new Map<string, Array<(val: unknown) => void>>();
    const h = makeHarness({
      registryFsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameWithEio) {
            throw Object.assign(new Error('injected rename EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
      invokePeerWol: (deviceId) =>
        new Promise((resolve) => {
          const list = pendingByPeer.get(deviceId) ?? [];
          list.push(resolve);
          pendingByPeer.set(deviceId, list);
        }),
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: true,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const syncBEmpty = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      devices: [selfRow, makePeer('peer-eio-empty')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const syncAEmpty = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer('peer-eio-empty')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const resolveBEmpty = pendingByPeer.get('peer-eio-empty')!.shift()!;
    const resolveAEmpty = pendingByPeer.get('peer-eio-empty')!.shift()!;

    failRenameWithEio = true;
    resolveAEmpty({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:AA:10:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await syncAEmpty;
    expect(h.registryStore.getDevice('global:user-1', 'peer-eio-empty')).toBeNull();
    expect(h.registryStore.hasPendingPersistenceFailure()).toBe(true);

    failRenameWithEio = false;
    resolveBEmpty({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:BB:10:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
      remotePowerEnabled: false,
    });
    await syncBEmpty;
    expect(h.registryStore.hasPendingPersistenceFailure()).toBe(false);
    expect(h.registryStore.getDevice('global:user-1', 'peer-eio-empty')).toMatchObject({
      directoryScopes: ['relay:bbb'],
      interfaces: [{ mac: 'A4:83:E7:BB:10:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });

    h.registryStore.upsertDevice('global:user-1', 'peer-eio-existing', [
      { mac: 'A4:83:E7:00:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:seed' });

    const syncBExisting = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      devices: [selfRow, makePeer('peer-eio-existing')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const syncAExisting = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer('peer-eio-existing')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const resolveBExisting = pendingByPeer.get('peer-eio-existing')!.shift()!;
    const resolveAExisting = pendingByPeer.get('peer-eio-existing')!.shift()!;

    failRenameWithEio = true;
    resolveAExisting({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:AA:20:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await syncAExisting;
    expect(h.registryStore.getDevice('global:user-1', 'peer-eio-existing')).toMatchObject({
      directoryScopes: ['relay:seed'],
      interfaces: [{ mac: 'A4:83:E7:00:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });

    failRenameWithEio = false;
    resolveBExisting({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:BB:20:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
      remotePowerEnabled: false,
    });
    await syncBExisting;
    expect(h.registryStore.getDevice('global:user-1', 'peer-eio-existing')).toMatchObject({
      directoryScopes: ['relay:seed', 'relay:bbb'],
      interfaces: [{ mac: 'A4:83:E7:BB:20:02', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });
  });

  it('preserves newer on-disk interfaces and attaches confirmed scope after a single transient statSync EIO', async () => {
    let failNextStatCount = 0;
    const pendingByPeer = new Map<string, Array<(val: unknown) => void>>();
    const h = makeHarness({
      registryFsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (failNextStatCount > 0) {
            failNextStatCount -= 1;
            throw Object.assign(new Error('injected single statSync EIO'), { code: 'EIO' });
          }
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
      invokePeerWol: (deviceId) =>
        new Promise((resolve) => {
          const list = pendingByPeer.get(deviceId) ?? [];
          list.push(resolve);
          pendingByPeer.set(deviceId, list);
        }),
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: true,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const syncB = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      devices: [selfRow, makePeer('peer-stat-eio')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const syncA = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer('peer-stat-eio')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const resolveB = pendingByPeer.get('peer-stat-eio')!.shift()!;
    const resolveA = pendingByPeer.get('peer-stat-eio')!.shift()!;

    resolveA({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:AA:30:01', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
      remotePowerEnabled: false,
    });
    await syncA;
    expect(h.registryStore.getDevice('global:user-1', 'peer-stat-eio')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:AA:30:01', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });

    failNextStatCount = 1;
    resolveB({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:BB:30:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await syncB;
    expect(failNextStatCount).toBe(0);

    expect(h.registryStore.getDevice('global:user-1', 'peer-stat-eio')).toMatchObject({
      directoryScopes: ['official', 'relay:bbb'],
      interfaces: [{ mac: 'A4:83:E7:AA:30:01', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });
    expect(h.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-stat-eio')).toMatchObject({
      directoryScopes: ['official', 'relay:bbb'],
      interfaces: [{ mac: 'A4:83:E7:AA:30:01', broadcastAddress: '10.0.2.255', subnetCidr: '10.0.2.0/24' }],
    });

    const syncBPartial = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      pruneAuthoritative: false,
      devices: [selfRow, makePeer('peer-stat-eio-partial')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const syncAPartial = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer('peer-stat-eio-partial')],
    });
    await Promise.resolve();
    await Promise.resolve();

    const resolveBPartial = pendingByPeer.get('peer-stat-eio-partial')!.shift()!;
    const resolveAPartial = pendingByPeer.get('peer-stat-eio-partial')!.shift()!;

    resolveAPartial({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:AA:40:01', broadcastAddress: '10.0.3.255', subnetCidr: '10.0.3.0/24' }],
      remotePowerEnabled: false,
    });
    await syncAPartial;

    failNextStatCount = 1;
    resolveBPartial({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:BB:40:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await syncBPartial;
    expect(failNextStatCount).toBe(0);

    expect(freshReader.getDevice('global:user-1', 'peer-stat-eio-partial')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:AA:40:01', broadcastAddress: '10.0.3.255', subnetCidr: '10.0.3.0/24' }],
    });
  });

  it('prunes an untagged profile confirmed and then removed during continuous disk EIO after flush recovery while preserving independent relay scopes', async () => {
    let continuousReadEio = false;
    const h = makeHarness({
      registryFsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (continuousReadEio) {
            throw Object.assign(new Error('injected continuous statSync EIO'), { code: 'EIO' });
          }
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
      invokePeerWol: async (deviceId) => ({
        version: 1,
        interfaces: [
          {
            mac: deviceId === 'peer-untagged-eio' ? 'A4:83:E7:55:00:01' : 'A4:83:E7:55:00:02',
            broadcastAddress: '192.168.1.255',
            subnetCidr: '192.168.1.0/24',
          },
        ],
        remotePowerEnabled: false,
      }),
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const peerUntagged: WolAccountDevice = {
      deviceId: 'peer-untagged-eio',
      online: true,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    };

    h.registryStore.upsertDevice('global:user-1', 'peer-other-relay', [
      { mac: 'A4:83:E7:55:00:99', broadcastAddress: '10.0.9.255', subnetCidr: '10.0.9.0/24' },
    ], undefined, { directoryScope: 'relay:other' });
    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, peerUntagged],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-untagged-eio')).toMatchObject({
      interfaces: [{ mac: 'A4:83:E7:55:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-untagged-eio')?.directoryScopes).toBeUndefined();

    continuousReadEio = true;
    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, { ...peerUntagged, online: false }],
    });
    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.hasPendingPersistenceFailure()).toBe(true);

    continuousReadEio = false;
    expect(h.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    expect(h.registryStore.hasPendingPersistenceFailure()).toBe(false);

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-untagged-eio')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-other-relay')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:55:00:99', broadcastAddress: '10.0.9.255', subnetCidr: '10.0.9.0/24' }],
    });
  });

  it('does not resurrect a pruned untagged profile when another directory lists the offline device later during continuous EIO, while preserving pre-existing independent ownership', async () => {
    let continuousReadEio = false;
    const h = makeHarness({
      registryFsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (continuousReadEio) {
            throw Object.assign(new Error('injected continuous statSync EIO'), { code: 'EIO' });
          }
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
      invokePeerWol: async () => ({
        version: 1,
        interfaces: [{ mac: 'A4:83:E7:66:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      }),
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      online,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, makePeer('peer-no-resurrect', true)],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-no-resurrect')?.directoryScopes).toBeUndefined();

    h.registryStore.upsertDevice('global:user-1', 'peer-preowned-b', [
      { mac: 'A4:83:E7:66:00:02', broadcastAddress: '10.0.6.255', subnetCidr: '10.0.6.0/24' },
    ], undefined, { directoryScope: 'official' });
    h.registryStore.attachDirectoryScope('global:user-1', 'peer-preowned-b', 'relay:bbb');
    expect(h.registryStore.getDevice('global:user-1', 'peer-preowned-b')?.directoryScopes).toEqual([
      'official',
      'relay:bbb',
    ]);

    continuousReadEio = true;
    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer('peer-no-resurrect', false), makePeer('peer-preowned-b', false)],
    });
    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      devices: [selfRow, makePeer('peer-no-resurrect', false), makePeer('peer-preowned-b', false)],
    });

    continuousReadEio = false;
    expect(h.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-no-resurrect')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-preowned-b')).toMatchObject({
      directoryScopes: ['relay:bbb'],
      interfaces: [{ mac: 'A4:83:E7:66:00:02', broadcastAddress: '10.0.6.255', subnetCidr: '10.0.6.0/24' }],
    });
  });

  it('does not evict existing official scope at the 16-scope cap when a pending relay attachment is pruned before recovery', async () => {
    let readEio = false;
    const pendingByPeer = new Map<string, Array<(val: unknown) => void>>();
    const h = makeHarness({
      registryFsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (readEio) {
            throw Object.assign(new Error('injected statSync EIO'), { code: 'EIO' });
          }
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
      invokePeerWol: (deviceId) =>
        new Promise((resolve) => {
          const list = pendingByPeer.get(deviceId) ?? [];
          list.push(resolve);
          pendingByPeer.set(deviceId, list);
        }),
    });

    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const peerRow: WolAccountDevice = {
      deviceId: 'peer-16-scopes',
      online: true,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    };

    const selfHostedScopes = Array.from({ length: 15 }, (_, idx) => `relay:r${String(idx + 1).padStart(2, '0')}`);
    const initial16Scopes = ['official', ...selfHostedScopes];
    h.registryStore.upsertDevice('global:user-1', 'peer-16-scopes', [
      { mac: 'A4:83:E7:77:00:01', broadcastAddress: '10.0.7.255', subnetCidr: '10.0.7.0/24' },
    ], undefined, { directoryScope: 'official' });
    for (const s of selfHostedScopes) {
      h.registryStore.attachDirectoryScope('global:user-1', 'peer-16-scopes', s);
    }
    expect(h.registryStore.getDevice('global:user-1', 'peer-16-scopes')?.directoryScopes).toEqual(initial16Scopes);

    const syncTemp = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:temp',
      devices: [selfRow, peerRow],
    });
    await Promise.resolve();
    await Promise.resolve();
    const syncOfficial = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, peerRow],
    });
    await Promise.resolve();
    await Promise.resolve();

    const resolveTemp = pendingByPeer.get('peer-16-scopes')!.shift()!;
    const resolveOfficial = pendingByPeer.get('peer-16-scopes')!.shift()!;

    resolveOfficial({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '10.0.7.255', subnetCidr: '10.0.7.0/24' }],
      remotePowerEnabled: false,
    });
    await syncOfficial;
    expect(h.registryStore.getDevice('global:user-1', 'peer-16-scopes')?.directoryScopes).toEqual(initial16Scopes);

    readEio = true;
    resolveTemp({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:77:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await syncTemp;
    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:temp',
      devices: [selfRow],
    });

    readEio = false;
    expect(h.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-16-scopes')).toMatchObject({
      directoryScopes: initial16Scopes,
      interfaces: [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '10.0.7.255', subnetCidr: '10.0.7.0/24' }],
    });

    for (const s of selfHostedScopes) {
      await h.service.syncOnlinePeers({
        authoritative: false,
        directoryScope: s,
        devices: [selfRow],
      });
    }
    expect(freshReader.getDevice('global:user-1', 'peer-16-scopes')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '10.0.7.255', subnetCidr: '10.0.7.0/24' }],
    });
  });

  it('preserves a new device persisted by another handle when flushing after a clean-read renameSync EIO', () => {
    let failRenameOnA = false;
    const handleA = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameOnA) {
            throw Object.assign(new Error('injected handle A renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const handleB = createWolRegistryStore({ getUserDataDir: () => tempDir });

    expect(
      handleB.upsertDevice('global:user-1', 'peer-adopt-only', [
        { mac: 'A4:83:E7:88:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);
    expect(handleB.getDevice('global:user-1', 'peer-adopt-only')?.directoryScopes).toBeUndefined();

    failRenameOnA = true;
    const pruneResA = handleA.pruneUnregisteredDevices(
      'global:user-1',
      new Set(['proxy-mac', 'peer-adopt-only']),
      'official',
      { tagRegisteredMembers: true },
    );
    expect(pruneResA.persisted).toBe(false);
    expect(pruneResA.removedIds).toEqual([]);

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-new-by-b',
        [{ mac: 'A4:83:E7:88:00:02', broadcastAddress: '10.0.8.255', subnetCidr: '10.0.8.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader1 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader1.getDevice('global:user-1', 'peer-adopt-only')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:88:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    expect(freshReader1.getDevice('global:user-1', 'peer-new-by-b')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:88:00:02', broadcastAddress: '10.0.8.255', subnetCidr: '10.0.8.0/24' }],
    });

    expect(
      handleB.upsertDevice('global:user-1', 'peer-b-tagged', [
        { mac: 'A4:83:E7:88:00:03', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-old-prune',
        [{ mac: 'A4:83:E7:88:00:04', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failRenameOnA = true;
    const pruneResB = handleA.pruneUnregisteredDevices(
      'global:user-1',
      new Set(['proxy-mac', 'peer-adopt-only', 'peer-new-by-b', 'peer-b-tagged']),
      'official',
      { tagRegisteredMembers: true },
    );
    expect(pruneResB.persisted).toBe(false);
    expect(pruneResB.removedIds).toEqual(['peer-old-prune']);

    expect(handleB.attachDirectoryScope('global:user-1', 'peer-b-tagged', 'relay:other')).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-new-by-b-2',
        [{ mac: 'A4:83:E7:88:00:05', broadcastAddress: '10.0.8.255', subnetCidr: '10.0.8.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader2 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader2.getDevice('global:user-1', 'peer-old-prune')).toBeNull();
    expect(freshReader2.getDevice('global:user-1', 'peer-b-tagged')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:88:00:03', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    expect(freshReader2.getDevice('global:user-1', 'peer-new-by-b-2')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:88:00:05', broadcastAddress: '10.0.8.255', subnetCidr: '10.0.8.0/24' }],
    });
  });

  it('prunes an oldest official scope pushed past the 16-scope cap during consecutive renameSync EIO failures', () => {
    let failRenameWithEio = false;
    const store = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameWithEio) {
            throw Object.assign(new Error('injected continuous renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });

    const other15Scopes = Array.from({ length: 15 }, (_, idx) => `relay:r${String(idx + 1).padStart(2, '0')}`);
    const initial16Scopes = ['official', ...other15Scopes];
    expect(
      store.upsertDevice(
        'global:user-1',
        'peer-16-write-eio',
        [{ mac: 'A4:83:E7:99:00:01', broadcastAddress: '10.0.9.255', subnetCidr: '10.0.9.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    for (const s of other15Scopes) {
      expect(store.attachDirectoryScope('global:user-1', 'peer-16-write-eio', s)).toBe(true);
    }
    expect(store.getDevice('global:user-1', 'peer-16-write-eio')?.directoryScopes).toEqual(initial16Scopes);

    failRenameWithEio = true;
    expect(store.attachDirectoryScope('global:user-1', 'peer-16-write-eio', 'relay:temp')).toBe(false);
    const officialPrune = store.pruneUnregisteredDevices(
      'global:user-1',
      new Set(['proxy-mac']),
      'official',
      { tagRegisteredMembers: true },
    );
    expect(officialPrune.persisted).toBe(false);
    expect(officialPrune.prunedScopeIds).toEqual(['peer-16-write-eio']);

    const tempPrune = store.pruneUnregisteredDevices(
      'global:user-1',
      new Set(['proxy-mac']),
      'relay:temp',
      { tagRegisteredMembers: true },
    );
    expect(tempPrune.persisted).toBe(false);
    expect(tempPrune.prunedScopeIds).toEqual(['peer-16-write-eio']);

    failRenameWithEio = false;
    expect(store.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-16-write-eio')).toMatchObject({
      directoryScopes: other15Scopes,
      interfaces: [{ mac: 'A4:83:E7:99:00:01', broadcastAddress: '10.0.9.255', subnetCidr: '10.0.9.0/24' }],
    });
  });

  it('cancels stale pending attach_scope on omitted devices during dual-handle renameSync EIO without resurrecting revoked scopes or pruning later independent ownership', () => {
    let failRenameOnA = false;
    const handleA = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameOnA) {
            throw Object.assign(new Error('injected handle A renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const handleB = createWolRegistryStore({ getUserDataDir: () => tempDir });

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-keep',
        [{ mac: 'A4:83:E7:AA:00:00', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn',
        [{ mac: 'A4:83:E7:AA:00:01', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
        undefined,
        { directoryScope: 'relay:seed' },
      ),
    ).toBe(true);

    failRenameOnA = true;
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-reborn', 'official')).toBe(false);

    expect(handleB.removeDevice('global:user-1', 'peer-reborn')).toEqual({ removed: true, persisted: true });

    handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac', 'peer-keep']), 'official', {
      tagRegisteredMembers: true,
    });

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn',
        [{ mac: 'A4:83:E7:AA:00:02', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
        undefined,
        { directoryScope: 'relay:b' },
      ),
    ).toBe(true);

    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader1 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader1.getDevice('global:user-1', 'peer-reborn')).toMatchObject({
      directoryScopes: ['relay:b'],
      interfaces: [{ mac: 'A4:83:E7:AA:00:02', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
    });

    expect(
      handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:b', {
        tagRegisteredMembers: true,
      }),
    ).toMatchObject({ removedIds: ['peer-reborn'], persisted: true });
    expect(freshReader1.getDevice('global:user-1', 'peer-reborn')).toBeNull();

    expect(
      handleB.upsertDevice('global:user-1', 'peer-other-untagged', [
        { mac: 'A4:83:E7:AA:00:10', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' },
      ]),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn-2',
        [{ mac: 'A4:83:E7:AA:00:11', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
        undefined,
        { directoryScope: 'relay:seed' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn-official',
        [{ mac: 'A4:83:E7:AA:00:12', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
        undefined,
        { directoryScope: 'relay:seed' },
      ),
    ).toBe(true);

    failRenameOnA = true;
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-reborn-2', 'official')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-reborn-official', 'official')).toBe(false);
    expect(
      handleA.pruneUnregisteredDevices(
        'global:user-1',
        new Set(['proxy-mac', 'peer-keep', 'peer-other-untagged', 'peer-reborn-2', 'peer-reborn-official']),
        'official',
        { tagRegisteredMembers: true },
      ).persisted,
    ).toBe(false);

    expect(handleB.removeDevice('global:user-1', 'peer-reborn-2')).toEqual({ removed: true, persisted: true });
    expect(handleB.removeDevice('global:user-1', 'peer-reborn-official')).toEqual({ removed: true, persisted: true });
    expect(
      handleA.pruneUnregisteredDevices(
        'global:user-1',
        new Set(['proxy-mac', 'peer-keep', 'peer-other-untagged']),
        'official',
        { tagRegisteredMembers: true },
      ).persisted,
    ).toBe(false);

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn-2',
        [{ mac: 'A4:83:E7:AA:00:21', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
        undefined,
        { directoryScope: 'relay:b' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn-official',
        [{ mac: 'A4:83:E7:AA:00:22', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader2 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader2.getDevice('global:user-1', 'peer-other-untagged')?.directoryScopes).toEqual(['official']);
    expect(freshReader2.getDevice('global:user-1', 'peer-reborn-2')).toMatchObject({
      directoryScopes: ['relay:b'],
      interfaces: [{ mac: 'A4:83:E7:AA:00:21', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
    });
    expect(freshReader2.getDevice('global:user-1', 'peer-reborn-official')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:AA:00:22', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
    });

    expect(
      handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:b', {
        tagRegisteredMembers: true,
      }),
    ).toMatchObject({ removedIds: ['peer-reborn-2'], persisted: true });
    expect(freshReader2.getDevice('global:user-1', 'peer-reborn-2')).toBeNull();
    expect(freshReader2.getDevice('global:user-1', 'peer-reborn-official')?.directoryScopes).toEqual(['official']);
  });

  it('does not resurrect an untagged profile on recovery after repeated omissions by the same directory during continuous renameSync EIO (both adoption and direct attach)', () => {
    let failRenameWithEio = false;
    const store = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameWithEio) {
            throw Object.assign(new Error('injected continuous renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });

    expect(
      store.upsertDevice('global:user-1', 'peer-adopted-double-omit', [
        { mac: 'A4:83:E7:BB:00:01', broadcastAddress: '10.0.11.255', subnetCidr: '10.0.11.0/24' },
      ]),
    ).toBe(true);
    expect(
      store.upsertDevice('global:user-1', 'peer-attached-double-omit', [
        { mac: 'A4:83:E7:BB:00:02', broadcastAddress: '10.0.11.255', subnetCidr: '10.0.11.0/24' },
      ]),
    ).toBe(true);
    expect(
      store.upsertDevice(
        'global:user-1',
        'peer-other-keep',
        [{ mac: 'A4:83:E7:BB:00:99', broadcastAddress: '10.0.11.255', subnetCidr: '10.0.11.0/24' }],
        undefined,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);

    failRenameWithEio = true;

    expect(
      store.pruneUnregisteredDevices(
        'global:user-1',
        new Set(['proxy-mac', 'peer-adopted-double-omit']),
        'official',
        { tagRegisteredMembers: true },
      ).persisted,
    ).toBe(false);

    expect(store.attachDirectoryScope('global:user-1', 'peer-attached-double-omit', 'official')).toBe(false);

    const firstOmit = store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
      tagRegisteredMembers: true,
    });
    expect(firstOmit.persisted).toBe(false);
    expect(firstOmit.removedIds.sort()).toEqual(['peer-adopted-double-omit', 'peer-attached-double-omit']);
    expect(store.getDevice('global:user-1', 'peer-adopted-double-omit')).toBeNull();
    expect(store.getDevice('global:user-1', 'peer-attached-double-omit')).toBeNull();

    const secondOmit = store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
      tagRegisteredMembers: true,
    });
    expect(secondOmit.persisted).toBe(false);
    expect(store.getDevice('global:user-1', 'peer-adopted-double-omit')).toBeNull();
    expect(store.getDevice('global:user-1', 'peer-attached-double-omit')).toBeNull();

    failRenameWithEio = false;
    expect(store.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-adopted-double-omit')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-attached-double-omit')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-other-keep')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:BB:00:99', broadcastAddress: '10.0.11.255', subnetCidr: '10.0.11.0/24' }],
    });
  });

  it('preserves independent official scope written by handle B after handle A pruned its own unpersisted attach, while still deleting unmodified untagged records', () => {
    let failRenameOnA = false;
    const handleA = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameOnA) {
            throw Object.assign(new Error('injected handle A renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const handleB = createWolRegistryStore({ getUserDataDir: () => tempDir });

    expect(
      handleB.upsertDevice('global:user-1', 'peer-b-new-official', [
        { mac: 'A4:83:E7:CC:00:01', broadcastAddress: '10.0.12.255', subnetCidr: '10.0.12.0/24' },
      ]),
    ).toBe(true);
    expect(
      handleB.upsertDevice('global:user-1', 'peer-untagged-dual', [
        { mac: 'A4:83:E7:CC:00:02', broadcastAddress: '10.0.12.255', subnetCidr: '10.0.12.0/24' },
      ]),
    ).toBe(true);
    expect(
      handleB.upsertDevice('global:user-1', 'peer-untagged-solo', [
        { mac: 'A4:83:E7:CC:00:03', broadcastAddress: '10.0.12.255', subnetCidr: '10.0.12.0/24' },
      ]),
    ).toBe(true);

    failRenameOnA = true;
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-b-new-official', 'official')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-b-new-official', 'relay:b')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-untagged-dual', 'official')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-untagged-dual', 'relay:b')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-untagged-solo', 'official')).toBe(false);
    expect(
      handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }).persisted,
    ).toBe(false);

    expect(handleB.attachDirectoryScope('global:user-1', 'peer-b-new-official', 'official')).toBe(true);
    const readerBeforeRecovery = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerBeforeRecovery.getDevice('global:user-1', 'peer-b-new-official')?.directoryScopes).toEqual([
      'official',
    ]);

    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-b-new-official')).toMatchObject({
      directoryScopes: ['official', 'relay:b'],
      interfaces: [{ mac: 'A4:83:E7:CC:00:01', broadcastAddress: '10.0.12.255', subnetCidr: '10.0.12.0/24' }],
    });
    expect(freshReader.getDevice('global:user-1', 'peer-untagged-dual')).toMatchObject({
      directoryScopes: ['relay:b'],
      interfaces: [{ mac: 'A4:83:E7:CC:00:02', broadcastAddress: '10.0.12.255', subnetCidr: '10.0.12.0/24' }],
    });
    expect(freshReader.getDevice('global:user-1', 'peer-untagged-solo')).toBeNull();
  });

  it('preserves ordered replay dependency chain (attach temp -> prune official -> attach survivor -> prune temp) across continuous renameSync EIO', () => {
    let failRenameWithEio = false;
    const store = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameWithEio) {
            throw Object.assign(new Error('injected continuous renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });

    expect(
      store.upsertDevice(
        'global:user-1',
        'peer-chain-survivor',
        [{ mac: 'A4:83:E7:DD:00:01', broadcastAddress: '10.0.13.255', subnetCidr: '10.0.13.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failRenameWithEio = true;
    expect(store.attachDirectoryScope('global:user-1', 'peer-chain-survivor', 'relay:temp')).toBe(false);
    expect(
      store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }).persisted,
    ).toBe(false);
    expect(store.attachDirectoryScope('global:user-1', 'peer-chain-survivor', 'relay:survivor')).toBe(false);
    expect(
      store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:temp', {
        tagRegisteredMembers: true,
      }).persisted,
    ).toBe(false);

    failRenameWithEio = false;
    expect(store.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-chain-survivor')).toMatchObject({
      directoryScopes: ['relay:survivor'],
      interfaces: [{ mac: 'A4:83:E7:DD:00:01', broadcastAddress: '10.0.13.255', subnetCidr: '10.0.13.0/24' }],
    });
  });

  it('binds pending attach and prune targets to observed record version so handle B re-registering same ID with a new NIC as untagged survives handle A recovery', () => {
    let failRenameOnA = false;
    const handleA = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameOnA) {
            throw Object.assign(new Error('injected handle A renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const handleB = createWolRegistryStore({ getUserDataDir: () => tempDir });

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn-from-relay',
        [{ mac: 'A4:83:E7:EE:00:01', broadcastAddress: '10.0.14.255', subnetCidr: '10.0.14.0/24' }],
        undefined,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice('global:user-1', 'peer-orig-untagged-reborn', [
        { mac: 'A4:83:E7:EE:00:03', broadcastAddress: '10.0.14.255', subnetCidr: '10.0.14.0/24' },
      ]),
    ).toBe(true);
    expect(
      handleB.upsertDevice('global:user-1', 'peer-orig-untagged-pruned', [
        { mac: 'A4:83:E7:EE:00:04', broadcastAddress: '10.0.14.255', subnetCidr: '10.0.14.0/24' },
      ]),
    ).toBe(true);

    failRenameOnA = true;
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-reborn-from-relay', 'official')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-orig-untagged-reborn', 'official')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-orig-untagged-pruned', 'official')).toBe(false);
    expect(
      handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }).persisted,
    ).toBe(false);

    expect(handleB.removeDevice('global:user-1', 'peer-reborn-from-relay')).toEqual({ removed: true, persisted: true });
    expect(
      handleB.upsertDevice('global:user-1', 'peer-reborn-from-relay', [
        { mac: 'A4:83:E7:EE:00:02', broadcastAddress: '10.0.15.255', subnetCidr: '10.0.15.0/24' },
      ]),
    ).toBe(true);
    expect(handleB.removeDevice('global:user-1', 'peer-orig-untagged-reborn')).toEqual({ removed: true, persisted: true });
    expect(
      handleB.upsertDevice('global:user-1', 'peer-orig-untagged-reborn', [
        { mac: 'A4:83:E7:EE:00:99', broadcastAddress: '10.0.15.255', subnetCidr: '10.0.15.0/24' },
      ]),
    ).toBe(true);

    const readerBeforeFlush = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerBeforeFlush.getDevice('global:user-1', 'peer-reborn-from-relay')).toMatchObject({
      interfaces: [{ mac: 'A4:83:E7:EE:00:02', broadcastAddress: '10.0.15.255', subnetCidr: '10.0.15.0/24' }],
    });
    expect(readerBeforeFlush.getDevice('global:user-1', 'peer-reborn-from-relay')?.directoryScopes).toBeUndefined();
    expect(readerBeforeFlush.getDevice('global:user-1', 'peer-orig-untagged-reborn')).toMatchObject({
      interfaces: [{ mac: 'A4:83:E7:EE:00:99', broadcastAddress: '10.0.15.255', subnetCidr: '10.0.15.0/24' }],
    });

    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const readerAfterFlush = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerAfterFlush.getDevice('global:user-1', 'peer-reborn-from-relay')).toMatchObject({
      interfaces: [{ mac: 'A4:83:E7:EE:00:02', broadcastAddress: '10.0.15.255', subnetCidr: '10.0.15.0/24' }],
    });
    expect(readerAfterFlush.getDevice('global:user-1', 'peer-reborn-from-relay')?.directoryScopes).toBeUndefined();
    expect(readerAfterFlush.getDevice('global:user-1', 'peer-orig-untagged-reborn')).toMatchObject({
      interfaces: [{ mac: 'A4:83:E7:EE:00:99', broadcastAddress: '10.0.15.255', subnetCidr: '10.0.15.0/24' }],
    });
    expect(readerAfterFlush.getDevice('global:user-1', 'peer-orig-untagged-reborn')?.directoryScopes).toBeUndefined();
    expect(readerAfterFlush.getDevice('global:user-1', 'peer-orig-untagged-pruned')).toBeNull();
  });

  it('keeps pending official prune effective across in-place NIC and timestamp refreshes via stable registrationId while protecting delete-and-reregister', () => {
    let failRenameOnA = false;
    let clock = 1_700_000_000_000;
    const handleA = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      now: () => clock,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameOnA) {
            throw Object.assign(new Error('injected handle A renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const handleB = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      now: () => clock,
    });

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-refresh-multi',
        [{ mac: 'A4:83:E7:FF:00:01', broadcastAddress: '10.0.16.255', subnetCidr: '10.0.16.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-refresh-ts',
        [{ mac: 'A4:83:E7:FF:00:02', broadcastAddress: '10.0.16.255', subnetCidr: '10.0.16.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reregistered',
        [{ mac: 'A4:83:E7:FF:00:03', broadcastAddress: '10.0.16.255', subnetCidr: '10.0.16.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failRenameOnA = true;
    const pruneRes = handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
      tagRegisteredMembers: true,
    });
    expect(pruneRes.persisted).toBe(false);
    expect(pruneRes.removedIds.sort()).toEqual([
      'peer-refresh-multi',
      'peer-refresh-ts',
      'peer-reregistered',
    ]);

    clock += 360_000;
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-refresh-multi',
        [{ mac: 'A4:83:E7:FF:00:11', broadcastAddress: '10.0.17.255', subnetCidr: '10.0.17.0/24' }],
        clock,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-refresh-ts',
        [{ mac: 'A4:83:E7:FF:00:02', broadcastAddress: '10.0.16.255', subnetCidr: '10.0.16.0/24' }],
        clock,
      ),
    ).toBe(true);
    expect(handleB.removeDevice('global:user-1', 'peer-reregistered')).toEqual({ removed: true, persisted: true });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reregistered',
        [{ mac: 'A4:83:E7:FF:00:03', broadcastAddress: '10.0.16.255', subnetCidr: '10.0.16.0/24' }],
        clock,
      ),
    ).toBe(true);

    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-refresh-multi')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:FF:00:11', broadcastAddress: '10.0.17.255', subnetCidr: '10.0.17.0/24' }],
    });
    expect(freshReader.getDevice('global:user-1', 'peer-refresh-ts')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-reregistered')).toMatchObject({
      interfaces: [{ mac: 'A4:83:E7:FF:00:03', broadcastAddress: '10.0.16.255', subnetCidr: '10.0.16.0/24' }],
    });
    expect(freshReader.getDevice('global:user-1', 'peer-reregistered')?.directoryScopes).toBeUndefined();
  });

  it('preserves a re-acquired official scope on the same registrationId while still pruning an inherited official scope after renameSync EIO recovery', () => {
    let failRenameOnA = false;
    let clock = 1_760_000_000_000;
    const handleA = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      now: () => clock,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameOnA) {
            throw Object.assign(new Error('injected handle A renameSync EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const handleB = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      now: () => clock,
    });

    for (const [id, mac] of [
      ['peer-reacquired-official', 'A4:83:E7:EE:00:01'],
      ['peer-inherited-official', 'A4:83:E7:EE:00:02'],
    ] as const) {
      expect(
        handleB.upsertDevice(
          'global:user-1',
          id,
          [{ mac, broadcastAddress: '10.0.18.255', subnetCidr: '10.0.18.0/24' }],
          clock,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
      expect(handleB.attachDirectoryScope('global:user-1', id, 'relay:other')).toBe(true);
    }

    failRenameOnA = true;
    const pruneRes = handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
      tagRegisteredMembers: true,
    });
    expect(pruneRes.persisted).toBe(false);
    expect(pruneRes.prunedScopeIds?.sort()).toEqual([
      'peer-inherited-official',
      'peer-reacquired-official',
    ]);

    clock += 10_000;
    expect(
      handleB.pruneUnregisteredDevices(
        'global:user-1',
        new Set(['proxy-mac', 'peer-inherited-official']),
        'official',
      ),
    ).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-reacquired-official'],
      persisted: true,
    });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reacquired-official',
        [{ mac: 'A4:83:E7:EE:11:01', broadcastAddress: '10.0.19.255', subnetCidr: '10.0.19.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-inherited-official',
        [{ mac: 'A4:83:E7:EE:11:02', broadcastAddress: '10.0.19.255', subnetCidr: '10.0.19.0/24' }],
        clock,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);

    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-reacquired-official')).toMatchObject({
      directoryScopes: ['relay:other', 'official'],
      interfaces: [{ mac: 'A4:83:E7:EE:11:01', broadcastAddress: '10.0.19.255', subnetCidr: '10.0.19.0/24' }],
    });
    expect(freshReader.getDevice('global:user-1', 'peer-inherited-official')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:EE:11:02', broadcastAddress: '10.0.19.255', subnetCidr: '10.0.19.0/24' }],
    });
  });

  it('preserves a new registration and re-acquired scope created by another handle during statSync EIO while pruning verified stale records on flush', () => {
    let failStatOnA = false;
    let clock = 1_760_000_000_000;
    const handleA = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      now: () => clock,
      fsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (failStatOnA) {
            throw Object.assign(new Error('injected handle A statSync EIO'), { code: 'EIO' });
          }
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
    });
    const handleB = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      now: () => clock,
    });

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn-official',
        [{ mac: 'A4:83:E7:DD:00:01', broadcastAddress: '10.0.20.255', subnetCidr: '10.0.20.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-stale-official',
        [{ mac: 'A4:83:E7:DD:00:02', broadcastAddress: '10.0.20.255', subnetCidr: '10.0.20.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reacquired-stat-eio',
        [{ mac: 'A4:83:E7:DD:00:03', broadcastAddress: '10.0.20.255', subnetCidr: '10.0.20.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB.attachDirectoryScope('global:user-1', 'peer-reacquired-stat-eio', 'relay:other')).toBe(true);

    expect(handleA.getDevice('global:user-1', 'peer-reborn-official')?.directoryScopes).toEqual(['official']);
    expect(handleA.getDevice('global:user-1', 'peer-stale-official')?.directoryScopes).toEqual(['official']);
    expect(handleA.getDevice('global:user-1', 'peer-reacquired-stat-eio')?.directoryScopes).toEqual([
      'official',
      'relay:other',
    ]);

    failStatOnA = true;
    expect(
      handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });

    clock += 10_000;
    expect(handleB.removeDevice('global:user-1', 'peer-reborn-official')).toEqual({
      removed: true,
      persisted: true,
    });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn-official',
        [{ mac: 'A4:83:E7:DD:99:01', broadcastAddress: '10.0.21.255', subnetCidr: '10.0.21.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleB.pruneUnregisteredDevices(
        'global:user-1',
        new Set(['proxy-mac', 'peer-reborn-official', 'peer-stale-official']),
        'official',
      ),
    ).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-reacquired-stat-eio'],
      persisted: true,
    });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reacquired-stat-eio',
        [{ mac: 'A4:83:E7:DD:99:03', broadcastAddress: '10.0.21.255', subnetCidr: '10.0.21.0/24' }],
        clock,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failStatOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-reborn-official')).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:DD:99:01', broadcastAddress: '10.0.21.255', subnetCidr: '10.0.21.0/24' }],
    });
    expect(freshReader.getDevice('global:user-1', 'peer-reacquired-stat-eio')).toMatchObject({
      directoryScopes: ['relay:other', 'official'],
      interfaces: [{ mac: 'A4:83:E7:DD:99:03', broadcastAddress: '10.0.21.255', subnetCidr: '10.0.21.0/24' }],
    });
    expect(freshReader.getDevice('global:user-1', 'peer-stale-official')).toBeNull();
  });

  it('prunes omitted pre-existing official targets on cold-start statSync EIO and readFileSync EIO with unrelated relay write so wake never sends stale MAC', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makeOfflineTarget = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: false,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const seederA = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(
      seederA.upsertDevice(
        'global:user-1',
        'target-cold-stat',
        [{ mac: 'A4:83:E7:CC:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    let failStatA = true;
    const hA = makeHarness({
      devices: [selfRow, makeOfflineTarget('target-cold-stat')],
      registryFsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (failStatA) {
            throw Object.assign(new Error('injected cold-start statSync EIO'), { code: 'EIO' });
          }
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
    });

    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    }, { force: true });
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOfflineTarget('target-cold-stat')],
    }, { force: true });

    failStatA = false;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOfflineTarget('target-cold-stat')],
    }, { force: true });

    const recA = hA.registryStore.getDevice('global:user-1', 'target-cold-stat');
    expect(recA?.unverifiedDirectoryScopes).toEqual(['official']);
    expect(isWolRecordWakeable(recA)).toBe(false);
    await expect(
      hA.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'target-cold-stat' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(hA.sentPackets).toHaveLength(0);

    const dirB = fs.mkdtempSync(path.join(tempDir, 'cold-read-eio-'));
    const seederB = createWolRegistryStore({ getUserDataDir: () => dirB });
    expect(
      seederB.upsertDevice(
        'global:user-1',
        'target-cold-read',
        [{ mac: 'A4:83:E7:CC:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    let failReadB = true;
    const sentPacketsB: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const registryB = createWolRegistryStore({
      getUserDataDir: () => dirB,
      fsOps: {
        readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
          if (failReadB) {
            throw Object.assign(new Error('injected cold-start readFileSync EIO'), { code: 'EIO' });
          }
          return fs.readFileSync(...args);
        }) as typeof fs.readFileSync,
      },
    });
    const serviceB = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dirB,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makeOfflineTarget('target-cold-read')],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sentPacketsB.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: registryB,
    });

    await serviceB.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    }, { force: true });

    const otherHandleB = createWolRegistryStore({ getUserDataDir: () => dirB });
    expect(
      otherHandleB.upsertDevice(
        'global:user-1',
        'other-relay-device',
        [{ mac: 'A4:83:E7:CC:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);

    await serviceB.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOfflineTarget('target-cold-read')],
    }, { force: true });

    failReadB = false;
    await serviceB.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOfflineTarget('target-cold-read')],
    }, { force: true });

    const recB = registryB.getDevice('global:user-1', 'target-cold-read');
    expect(recB?.unverifiedDirectoryScopes).toEqual(['official']);
    expect(isWolRecordWakeable(recB)).toBe(false);
    const freshReaderB = createWolRegistryStore({ getUserDataDir: () => dirB });
    expect(freshReaderB.getDevice('global:user-1', 'other-relay-device')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:CC:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    await expect(
      serviceB.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'target-cold-read' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sentPacketsB).toHaveLength(0);
  });

  it('uses unchanged observedFileSignature to prune records added after older warm cache on readFileSync EIO recovery', async () => {
    const handleB = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-cached-x',
        [{ mac: 'A4:83:E7:BB:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    let failReadOnA = false;
    const hA = makeHarness({
      devices: [
        { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'peer-added-y', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      registryFsOps: {
        readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
          if (failReadOnA) {
            throw Object.assign(new Error('injected handle A readFileSync EIO'), { code: 'EIO' });
          }
          return fs.readFileSync(...args);
        }) as typeof fs.readFileSync,
      },
    });

    expect(hA.registryStore.getDevice('global:user-1', 'peer-cached-x')?.directoryScopes).toEqual(['official']);

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-added-y',
        [{ mac: 'A4:83:E7:BB:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failReadOnA = true;
    expect(
      hA.registryStore.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });

    failReadOnA = false;
    expect(hA.registryStore.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-cached-x')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-added-y')).toBeNull();

    await expect(
      hA.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-added-y' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(hA.sentPackets).toHaveLength(0);
  });

  it('preserves concurrent new registrations and re-acquired official scopes on disk across cold-start statSync EIO and readFileSync EIO recovery', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makeOffline = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: false,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    for (const faultMode of ['statSync', 'readFileSync'] as const) {
      const dir = fs.mkdtempSync(path.join(tempDir, `cold-dual-${faultMode}-`));
      const handleB = createWolRegistryStore({ getUserDataDir: () => dir });

      expect(
        handleB.upsertDevice(
          'global:user-1',
          'peer-cold-reborn',
          [{ mac: 'A4:83:E7:AA:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
      expect(
        handleB.upsertDevice(
          'global:user-1',
          'peer-cold-reacquired',
          [{ mac: 'A4:83:E7:AA:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
      expect(handleB.attachDirectoryScope('global:user-1', 'peer-cold-reacquired', 'relay:other')).toBe(true);

      let injectEio = true;
      const registryA = createWolRegistryStore({
        getUserDataDir: () => dir,
        fsOps: faultMode === 'statSync'
          ? {
            statSync: ((...args: Parameters<typeof fs.statSync>) => {
              if (injectEio) throw Object.assign(new Error('cold statSync EIO'), { code: 'EIO' });
              return fs.statSync(...args);
            }) as typeof fs.statSync,
          }
          : {
            readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
              if (injectEio) throw Object.assign(new Error('cold readFileSync EIO'), { code: 'EIO' });
              return fs.readFileSync(...args);
            }) as typeof fs.readFileSync,
          },
      });
      const serviceA = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [
          selfRow,
          makeOffline('peer-cold-reborn'),
          makeOffline('peer-cold-reacquired'),
        ],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => {
          throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async () => {},
        registryStore: registryA,
      });

      await serviceA.syncOnlinePeers({
        authoritative: true,
        directoryScope: 'official',
        devices: [selfRow],
      }, { force: true });

      expect(handleB.removeDevice('global:user-1', 'peer-cold-reborn')).toEqual({ removed: true, persisted: true });
      expect(
        handleB.upsertDevice(
          'global:user-1',
          'peer-cold-reborn',
          [{ mac: 'A4:83:E7:AA:99:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
      expect(
        handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac', 'peer-cold-reborn']), 'official'),
      ).toEqual({
        removedIds: [],
        prunedScopeIds: ['peer-cold-reacquired'],
        persisted: true,
      });
      expect(
        handleB.upsertDevice(
          'global:user-1',
          'peer-cold-reacquired',
          [{ mac: 'A4:83:E7:AA:99:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);

      const preRecoveryReader = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(preRecoveryReader.getDevice('global:user-1', 'peer-cold-reborn')).toMatchObject({
        directoryScopes: ['official'],
        interfaces: [{ mac: 'A4:83:E7:AA:99:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      });

      injectEio = false;
      await serviceA.syncOnlinePeers({
        authoritative: true,
        directoryScope: 'official',
        devices: [selfRow, makeOffline('peer-cold-reborn'), makeOffline('peer-cold-reacquired')],
      }, { force: true });

      const postRecoveryReader = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(postRecoveryReader.getDevice('global:user-1', 'peer-cold-reborn')).toMatchObject({
        directoryScopes: ['official'],
        interfaces: [{ mac: 'A4:83:E7:AA:99:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      });
      expect(postRecoveryReader.getDevice('global:user-1', 'peer-cold-reacquired')).toMatchObject({
        directoryScopes: ['relay:other', 'official'],
        interfaces: [{ mac: 'A4:83:E7:AA:99:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      });
      const reacquiredOnA = registryA.getDevice('global:user-1', 'peer-cold-reacquired');
      expect(getVerifiedWolDirectoryScopes(reacquiredOnA!)).toEqual(['relay:other']);
      expect(isWolRecordWakeable(reacquiredOnA)).toBe(true);
    }
  });

  it('quarantines unverified official scope on warm-cache readFileSync EIO after unrelated write so offline re-listed Y sends zero UDP packets while independent relay scope stays usable', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makeOffline = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: false,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const handleB = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-warm-x',
        [{ mac: 'A4:83:E7:77:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    let failReadOnA = false;
    const hA = makeHarness({
      devices: [selfRow, makeOffline('peer-warm-y'), makeOffline('peer-warm-y-multi')],
      registryFsOps: {
        readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
          if (failReadOnA) {
            throw Object.assign(new Error('injected warm readFileSync EIO'), { code: 'EIO' });
          }
          return fs.readFileSync(...args);
        }) as typeof fs.readFileSync,
      },
    });

    expect(hA.registryStore.getDevice('global:user-1', 'peer-warm-x')?.directoryScopes).toEqual(['official']);

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-warm-y',
        [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-warm-y-multi',
        [{ mac: 'A4:83:E7:77:00:03', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB.attachDirectoryScope('global:user-1', 'peer-warm-y-multi', 'relay:other')).toBe(true);

    failReadOnA = true;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    }, { force: true });

    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-unrelated-relay',
        [{ mac: 'A4:83:E7:77:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);

    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-warm-y'), makeOffline('peer-warm-y-multi')],
    }, { force: true });

    failReadOnA = false;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-warm-y'), makeOffline('peer-warm-y-multi')],
    }, { force: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-warm-x')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-unrelated-relay')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:77:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });

    const warmYRec = hA.registryStore.getDevice('global:user-1', 'peer-warm-y');
    expect(warmYRec).toMatchObject({
      directoryScopes: ['official'],
      unverifiedDirectoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    expect(isWolRecordWakeable(warmYRec)).toBe(false);
    await expect(
      hA.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-warm-y' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(hA.sentPackets).toHaveLength(0);

    const warmYMultiRec = hA.registryStore.getDevice('global:user-1', 'peer-warm-y-multi');
    expect(warmYMultiRec).toMatchObject({
      directoryScopes: ['official', 'relay:other'],
      unverifiedDirectoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:77:00:03', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    expect(getVerifiedWolDirectoryScopes(warmYMultiRec!)).toEqual(['relay:other']);
    expect(isWolRecordWakeable(warmYMultiRec)).toBe(true);

    const restartedSentPackets: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const restartedRegistry = createWolRegistryStore({ getUserDataDir: () => tempDir });
    const restartedService = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => tempDir,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makeOffline('peer-warm-y'), makeOffline('peer-warm-y-multi')],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        restartedSentPackets.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: restartedRegistry,
    });
    await restartedService.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-warm-y'), makeOffline('peer-warm-y-multi')],
    }, { force: true });

    const restartedProbe = await restartedService.handleRemoteRequest(
      { op: 'probe' },
      'phone-1',
      { controllerPlatform: 'ios', isMobileController: true },
    ) as { wakeableTargets: Array<{ deviceId: string }> };
    expect(restartedProbe.wakeableTargets.map((t) => t.deviceId)).toEqual(['peer-warm-y-multi']);
    await expect(
      restartedService.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-warm-y' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(restartedSentPackets).toHaveLength(0);

    const multiWakeReply = await restartedService.handleRemoteRequest(
      { op: 'wake', targetDeviceId: 'peer-warm-y-multi' },
      'phone-1',
      { controllerPlatform: 'ios', isMobileController: true },
    ) as { packetsSent: number };
    expect(multiWakeReply.packetsSent).toBe(1);
    expect(restartedSentPackets).toHaveLength(1);

    expect(
      restartedRegistry.upsertDevice(
        'global:user-1',
        'peer-warm-y',
        [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    const afterFreshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    const recoveredY = afterFreshReader.getDevice('global:user-1', 'peer-warm-y');
    expect(recoveredY).toMatchObject({
      directoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    expect(recoveredY?.unverifiedDirectoryScopes).toBeUndefined();
    expect(isWolRecordWakeable(recoveredY)).toBe(true);
    const yWakeReply = await restartedService.handleRemoteRequest(
      { op: 'wake', targetDeviceId: 'peer-warm-y' },
      'phone-1',
      { controllerPlatform: 'ios', isMobileController: true },
    ) as { packetsSent: number };
    expect(yWakeReply.packetsSent).toBe(1);
  });

  it('suspends official wakeability on disk for warm-cache changed registrations regardless of whether re-registration happened before or after read-failed omission', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makeOffline = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: false,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const handleB = createWolRegistryStore({ getUserDataDir: () => tempDir });
    for (const [id, mac] of [
      ['peer-rereg-before', 'A4:83:E7:66:00:01'],
      ['peer-rereg-after', 'A4:83:E7:66:00:02'],
    ] as const) {
      expect(
        handleB.upsertDevice(
          'global:user-1',
          id,
          [{ mac, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
    }

    let failStatOnA = false;
    const hA = makeHarness({
      devices: [selfRow, makeOffline('peer-rereg-before'), makeOffline('peer-rereg-after')],
      registryFsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (failStatOnA) {
            throw Object.assign(new Error('injected statSync EIO'), { code: 'EIO' });
          }
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
    });

    expect(hA.registryStore.getDevice('global:user-1', 'peer-rereg-before')?.directoryScopes).toEqual(['official']);
    expect(hA.registryStore.getDevice('global:user-1', 'peer-rereg-after')?.directoryScopes).toEqual(['official']);

    expect(handleB.removeDevice('global:user-1', 'peer-rereg-before')).toEqual({ removed: true, persisted: true });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-rereg-before',
        [{ mac: 'A4:83:E7:66:11:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    failStatOnA = true;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    }, { force: true });

    expect(handleB.removeDevice('global:user-1', 'peer-rereg-after')).toEqual({ removed: true, persisted: true });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-rereg-after',
        [{ mac: 'A4:83:E7:66:22:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-rereg-before'), makeOffline('peer-rereg-after')],
    }, { force: true });

    failStatOnA = false;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-rereg-before'), makeOffline('peer-rereg-after')],
    }, { force: true });

    const restartedPackets: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const restartedRegistry = createWolRegistryStore({ getUserDataDir: () => tempDir });
    const restartedService = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => tempDir,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makeOffline('peer-rereg-before'), makeOffline('peer-rereg-after')],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        restartedPackets.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: restartedRegistry,
    });

    for (const [id, expectedMac] of [
      ['peer-rereg-before', 'A4:83:E7:66:11:01'],
      ['peer-rereg-after', 'A4:83:E7:66:22:02'],
    ] as const) {
      const rec = restartedRegistry.getDevice('global:user-1', id);
      expect(rec).toMatchObject({
        directoryScopes: ['official'],
        unverifiedDirectoryScopes: ['official'],
        interfaces: [{ mac: expectedMac, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      });
      expect(isWolRecordWakeable(rec)).toBe(false);
      await expect(
        restartedService.handleRemoteRequest(
          { op: 'wake', targetDeviceId: id },
          'phone-1',
          { controllerPlatform: 'ios', isMobileController: true },
        ),
      ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    }
    expect(restartedPackets).toHaveLength(0);

    expect(
      restartedRegistry.upsertDevice(
        'global:user-1',
        'peer-rereg-after',
        [{ mac: 'A4:83:E7:66:22:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    const wakeAfter = await restartedService.handleRemoteRequest(
      { op: 'wake', targetDeviceId: 'peer-rereg-after' },
      'phone-1',
      { controllerPlatform: 'ios', isMobileController: true },
    ) as { packetsSent: number };
    expect(wakeAfter.packetsSent).toBe(1);
    expect(restartedPackets).toHaveLength(1);
  });

  it('does not let a queued superseded attach_scope clear a newer unverifiedDirectoryScopes isolation written by another handle', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const offlineTarget: WolAccountDevice = {
      deviceId: 'peer-ooo-unverified',
      online: false,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    };

    const seeder = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(
      seeder.upsertDevice(
        'global:user-1',
        'peer-ooo-unverified',
        [{ mac: 'A4:83:E7:55:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    let failStatOnA = true;
    const hA = makeHarness({
      devices: [selfRow, offlineTarget],
      registryFsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (failStatOnA) throw Object.assign(new Error('handle A statSync EIO'), { code: 'EIO' });
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
    });
    expect(
      hA.registryStore.upsertDeviceProfile(
        'global:user-1',
        'peer-ooo-unverified',
        [{ mac: 'A4:83:E7:55:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'read_failed', persisted: false, interfacesPersisted: false });

    let failStatOnB = true;
    const handleB = createWolRegistryStore({
      getUserDataDir: () => tempDir,
      fsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (failStatOnB) throw Object.assign(new Error('handle B statSync EIO'), { code: 'EIO' });
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
    });
    expect(
      handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });
    failStatOnB = false;
    expect(handleB.flushPendingChanges()).toEqual({ persisted: true });
    expect(handleB.getDevice('global:user-1', 'peer-ooo-unverified')?.unverifiedDirectoryScopes).toEqual(['official']);

    failStatOnA = false;
    expect(hA.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    expect(
      hA.registryStore.upsertDeviceProfile(
        'global:user-1',
        'peer-ooo-unverified',
        [{ mac: 'A4:83:E7:55:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'preserved', persisted: true, interfacesPersisted: false });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    const afterReplay = freshReader.getDevice('global:user-1', 'peer-ooo-unverified');
    expect(afterReplay).toMatchObject({
      directoryScopes: ['official'],
      unverifiedDirectoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:55:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    expect(isWolRecordWakeable(afterReplay)).toBe(false);
    await expect(
      hA.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-ooo-unverified' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(hA.sentPackets).toHaveLength(0);

    expect(
      hA.registryStore.upsertDeviceProfile(
        'global:user-1',
        'peer-ooo-unverified',
        [{ mac: 'A4:83:E7:55:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toMatchObject({ outcome: 'updated', persisted: true, interfacesPersisted: true });
    expect(freshReader.getDevice('global:user-1', 'peer-ooo-unverified')?.unverifiedDirectoryScopes).toBeUndefined();
    const wakeReply = await hA.service.handleRemoteRequest(
      { op: 'wake', targetDeviceId: 'peer-ooo-unverified' },
      'phone-1',
      { controllerPlatform: 'ios', isMobileController: true },
    ) as { packetsSent: number };
    expect(wakeReply.packetsSent).toBe(1);
    expect(hA.sentPackets).toHaveLength(1);
  });

  it('does not re-attach a pruned official scope as verified when replaying deferred attach_scope after read_failed or renameSync EIO', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makeOffline = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: false,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const handleB = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-pruned-read-eio',
        [{ mac: 'A4:83:E7:44:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB.attachDirectoryScope('global:user-1', 'peer-pruned-read-eio', 'relay:other')).toBe(true);

    let failStatOnA = false;
    const hA = makeHarness({
      devices: [selfRow, makeOffline('peer-pruned-read-eio')],
      registryFsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (failStatOnA) throw Object.assign(new Error('handle A statSync EIO'), { code: 'EIO' });
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
    });
    expect(hA.registryStore.getDevice('global:user-1', 'peer-pruned-read-eio')?.directoryScopes).toEqual([
      'official',
      'relay:other',
    ]);

    failStatOnA = true;
    expect(
      hA.registryStore.upsertDeviceProfile(
        'global:user-1',
        'peer-pruned-read-eio',
        [{ mac: 'A4:83:E7:44:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'read_failed', persisted: false });

    expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-pruned-read-eio'],
      persisted: true,
    });

    failStatOnA = false;
    expect(hA.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    const readerA = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerA.getDevice('global:user-1', 'peer-pruned-read-eio')?.directoryScopes).toEqual(['relay:other']);

    expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:other')).toEqual({
      removedIds: ['peer-pruned-read-eio'],
      prunedScopeIds: ['peer-pruned-read-eio'],
      persisted: true,
    });
    expect(readerA.getDevice('global:user-1', 'peer-pruned-read-eio')).toBeNull();
    await expect(
      hA.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-pruned-read-eio' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(hA.sentPackets).toHaveLength(0);

    const dirB = fs.mkdtempSync(path.join(tempDir, 'pruned-write-eio-'));
    const handleB2 = createWolRegistryStore({ getUserDataDir: () => dirB });
    expect(
      handleB2.upsertDevice(
        'global:user-1',
        'peer-pruned-write-eio',
        [{ mac: 'A4:83:E7:44:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);

    let failRenameOnA2 = true;
    const sentPackets2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const registryA2 = createWolRegistryStore({
      getUserDataDir: () => dirB,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRenameOnA2) throw Object.assign(new Error('handle A2 renameSync EIO'), { code: 'EIO' });
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const serviceA2 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dirB,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makeOffline('peer-pruned-write-eio')],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sentPackets2.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: registryA2,
    });

    expect(
      registryA2.upsertDeviceProfile(
        'global:user-1',
        'peer-pruned-write-eio',
        [{ mac: 'A4:83:E7:44:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'preserved', persisted: false });

    expect(handleB2.attachDirectoryScope('global:user-1', 'peer-pruned-write-eio', 'official')).toBe(true);
    expect(handleB2.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-pruned-write-eio'],
      persisted: true,
    });

    failRenameOnA2 = false;
    expect(registryA2.flushPendingChanges()).toEqual({ persisted: true });
    const readerB2 = createWolRegistryStore({ getUserDataDir: () => dirB });
    expect(readerB2.getDevice('global:user-1', 'peer-pruned-write-eio')?.directoryScopes).toEqual(['relay:other']);

    expect(handleB2.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:other')).toEqual({
      removedIds: ['peer-pruned-write-eio'],
      prunedScopeIds: ['peer-pruned-write-eio'],
      persisted: true,
    });
    expect(readerB2.getDevice('global:user-1', 'peer-pruned-write-eio')).toBeNull();
    await expect(
      serviceA2.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-pruned-write-eio' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sentPackets2).toHaveLength(0);
  });

  it('blocks stale deferred attach_scope across post-prune readFileSync EIO, independent dual-handle prunes, and >64 historical pruned scopes', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makeOffline = (deviceId: string): WolAccountDevice => ({
      deviceId,
      online: false,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    for (const mode of ['warm', 'cold'] as const) {
      const dir = fs.mkdtempSync(path.join(tempDir, `r36-p1-${mode}-`));
      const handleB = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(
        handleB.upsertDevice(
          'global:user-1',
          'peer-r36-readfile',
          [{ mac: 'A4:83:E7:33:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
      expect(handleB.attachDirectoryScope('global:user-1', 'peer-r36-readfile', 'relay:other')).toBe(true);

      let failReadOnA = false;
      const sent: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const registryA = createWolRegistryStore({
        getUserDataDir: () => dir,
        fsOps: {
          readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
            if (failReadOnA) throw Object.assign(new Error('handle A readFileSync EIO'), { code: 'EIO' });
            return fs.readFileSync(...args);
          }) as typeof fs.readFileSync,
        },
      });
      const serviceA = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makeOffline('peer-r36-readfile')],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => {
          throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async (packet, broadcastAddress, port) => {
          sent.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        },
        registryStore: registryA,
      });

      if (mode === 'warm') {
        expect(registryA.getDevice('global:user-1', 'peer-r36-readfile')?.directoryScopes).toEqual([
          'official',
          'relay:other',
        ]);
      }

      expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
        removedIds: [],
        prunedScopeIds: ['peer-r36-readfile'],
        persisted: true,
      });

      failReadOnA = true;
      expect(
        registryA.upsertDeviceProfile(
          'global:user-1',
          'peer-r36-readfile',
          [{ mac: 'A4:83:E7:33:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', preserveExistingInterfaces: true },
        ),
      ).toMatchObject({ outcome: 'read_failed', persisted: false });

      failReadOnA = false;
      expect(registryA.flushPendingChanges()).toEqual({ persisted: true });
      const reader = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(reader.getDevice('global:user-1', 'peer-r36-readfile')?.directoryScopes).toEqual(['relay:other']);

      expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:other')).toEqual({
        removedIds: ['peer-r36-readfile'],
        prunedScopeIds: ['peer-r36-readfile'],
        persisted: true,
      });
      expect(reader.getDevice('global:user-1', 'peer-r36-readfile')).toBeNull();
      await expect(
        serviceA.handleRemoteRequest(
          { op: 'wake', targetDeviceId: 'peer-r36-readfile' },
          'phone-1',
          { controllerPlatform: 'ios', isMobileController: true },
        ),
      ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
      expect(sent).toHaveLength(0);
    }

    const dir2 = fs.mkdtempSync(path.join(tempDir, 'r36-p2-'));
    const handleB2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
    expect(
      handleB2.upsertDevice(
        'global:user-1',
        'peer-r36-dual-prune',
        [{ mac: 'A4:83:E7:33:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB2.attachDirectoryScope('global:user-1', 'peer-r36-dual-prune', 'relay:other')).toBe(true);

    let failRename2 = true;
    const sent2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const registryA2 = createWolRegistryStore({
      getUserDataDir: () => dir2,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRename2) throw Object.assign(new Error('handle A2 renameSync EIO'), { code: 'EIO' });
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const serviceA2 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir2,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makeOffline('peer-r36-dual-prune')],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sent2.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: registryA2,
    });

    expect(
      registryA2.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official').persisted,
    ).toBe(false);
    expect(
      registryA2.upsertDeviceProfile(
        'global:user-1',
        'peer-r36-dual-prune',
        [{ mac: 'A4:83:E7:33:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'preserved', persisted: false });

    expect(handleB2.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r36-dual-prune'],
      persisted: true,
    });

    failRename2 = false;
    expect(registryA2.flushPendingChanges()).toEqual({ persisted: true });
    const reader2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
    expect(reader2.getDevice('global:user-1', 'peer-r36-dual-prune')?.directoryScopes).toEqual(['relay:other']);

    expect(handleB2.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:other')).toEqual({
      removedIds: ['peer-r36-dual-prune'],
      prunedScopeIds: ['peer-r36-dual-prune'],
      persisted: true,
    });
    expect(reader2.getDevice('global:user-1', 'peer-r36-dual-prune')).toBeNull();
    await expect(
      serviceA2.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-r36-dual-prune' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sent2).toHaveLength(0);

    const dir3 = fs.mkdtempSync(path.join(tempDir, 'r36-p3-'));
    const handleB3 = createWolRegistryStore({ getUserDataDir: () => dir3 });
    expect(
      handleB3.upsertDevice(
        'global:user-1',
        'peer-r36-65scopes',
        [{ mac: 'A4:83:E7:33:00:03', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:anchor' },
      ),
    ).toBe(true);
    for (let i = 1; i <= 70; i += 1) {
      const scope = `relay:hist-${String(i).padStart(2, '0')}`;
      expect(handleB3.attachDirectoryScope('global:user-1', 'peer-r36-65scopes', scope)).toBe(true);
      expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), scope).persisted).toBe(true);
    }
    expect(handleB3.attachDirectoryScope('global:user-1', 'peer-r36-65scopes', 'official')).toBe(true);

    let failStat3 = false;
    const sent3: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const registryA3 = createWolRegistryStore({
      getUserDataDir: () => dir3,
      fsOps: {
        statSync: ((...args: Parameters<typeof fs.statSync>) => {
          if (failStat3) throw Object.assign(new Error('handle A3 statSync EIO'), { code: 'EIO' });
          return fs.statSync(...args);
        }) as typeof fs.statSync,
      },
    });
    const serviceA3 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir3,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makeOffline('peer-r36-65scopes')],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sent3.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: registryA3,
    });

    expect(registryA3.getDevice('global:user-1', 'peer-r36-65scopes')?.directoryScopes).toEqual([
      'relay:anchor',
      'official',
    ]);
    failStat3 = true;
    expect(
      registryA3.upsertDeviceProfile(
        'global:user-1',
        'peer-r36-65scopes',
        [{ mac: 'A4:83:E7:33:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'read_failed', persisted: false });

    expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r36-65scopes'],
      persisted: true,
    });

    failStat3 = false;
    expect(registryA3.flushPendingChanges()).toEqual({ persisted: true });
    const reader3 = createWolRegistryStore({ getUserDataDir: () => dir3 });
    expect(reader3.getDevice('global:user-1', 'peer-r36-65scopes')?.directoryScopes).toEqual(['relay:anchor']);

    expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:anchor')).toEqual({
      removedIds: ['peer-r36-65scopes'],
      prunedScopeIds: ['peer-r36-65scopes'],
      persisted: true,
    });
    expect(reader3.getDevice('global:user-1', 'peer-r36-65scopes')).toBeNull();
    await expect(
      serviceA3.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-r36-65scopes' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sent3).toHaveLength(0);

    const dir4a = fs.mkdtempSync(path.join(tempDir, 'r36-p4a-'));
    const handleB4a = createWolRegistryStore({ getUserDataDir: () => dir4a });
    expect(
      handleB4a.upsertDevice(
        'global:user-1',
        'peer-r37-preserve-valid',
        [{ mac: 'A4:83:E7:33:00:04', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB4a.attachDirectoryScope('global:user-1', 'peer-r37-preserve-valid', 'relay:anchor')).toBe(true);

    let failRename4a = true;
    const sent4a: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const registryA4a = createWolRegistryStore({
      getUserDataDir: () => dir4a,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRename4a) throw Object.assign(new Error('handle A4a renameSync EIO'), { code: 'EIO' });
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const serviceA4a = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir4a,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makeOffline('peer-r37-preserve-valid')],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sent4a.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: registryA4a,
    });

    expect(
      registryA4a.upsertDeviceProfile(
        'global:user-1',
        'peer-r37-preserve-valid',
        [{ mac: 'A4:83:E7:33:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:survivor', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'preserved', persisted: false });
    expect(registryA4a.hasPendingPersistenceFailure()).toBe(true);

    expect(handleB4a.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r37-preserve-valid'],
      persisted: true,
    });

    failRename4a = false;
    expect(registryA4a.flushPendingChanges()).toEqual({ persisted: true });
    const reader4a = createWolRegistryStore({ getUserDataDir: () => dir4a });
    expect(reader4a.getDevice('global:user-1', 'peer-r37-preserve-valid')?.directoryScopes).toEqual([
      'relay:anchor',
      'relay:survivor',
    ]);
    expect(handleB4a.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:anchor')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r37-preserve-valid'],
      persisted: true,
    });
    expect(reader4a.getDevice('global:user-1', 'peer-r37-preserve-valid')?.directoryScopes).toEqual(['relay:survivor']);
    const wakeRes4a = await serviceA4a.handleRemoteRequest(
      { op: 'wake', targetDeviceId: 'peer-r37-preserve-valid' },
      'phone-1',
      { controllerPlatform: 'ios', isMobileController: true },
    );
    expect(wakeRes4a).toMatchObject({ packetsSent: 1, alreadyOnline: false });
    expect(sent4a).toHaveLength(1);
    expect(sent4a[0]!.packet).toHaveLength(102);

    const dir4b = fs.mkdtempSync(path.join(tempDir, 'r36-p4b-'));
    const handleB4b = createWolRegistryStore({ getUserDataDir: () => dir4b });
    expect(
      handleB4b.upsertDevice(
        'global:user-1',
        'peer-r36-cross-scope',
        [{ mac: 'A4:83:E7:33:00:05', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB4b.attachDirectoryScope('global:user-1', 'peer-r36-cross-scope', 'relay:anchor')).toBe(true);

    let failRename4b = true;
    const sent4b: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const registryA4b = createWolRegistryStore({
      getUserDataDir: () => dir4b,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRename4b) throw Object.assign(new Error('handle A4b renameSync EIO'), { code: 'EIO' });
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const serviceA4b = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir4b,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makeOffline('peer-r36-cross-scope')],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('not mocked'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sent4b.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: registryA4b,
    });

    expect(
      registryA4b.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official').persisted,
    ).toBe(false);
    expect(
      registryA4b.upsertDeviceProfile(
        'global:user-1',
        'peer-r36-cross-scope',
        [{ mac: 'A4:83:E7:33:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:survivor', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'preserved', persisted: false });
    expect(handleB4b.attachDirectoryScope('global:user-1', 'peer-r36-cross-scope', 'relay:survivor')).toBe(true);
    expect(handleB4b.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:survivor')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r36-cross-scope'],
      persisted: true,
    });

    failRename4b = false;
    expect(registryA4b.flushPendingChanges()).toEqual({ persisted: true });
    const reader4b = createWolRegistryStore({ getUserDataDir: () => dir4b });
    expect(reader4b.getDevice('global:user-1', 'peer-r36-cross-scope')?.directoryScopes).toEqual(['relay:anchor']);
    expect(handleB4b.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:anchor')).toMatchObject({
      removedIds: ['peer-r36-cross-scope'],
      prunedScopeIds: ['peer-r36-cross-scope'],
      persisted: true,
    });
    expect(reader4b.getDevice('global:user-1', 'peer-r36-cross-scope')).toBeNull();
    await expect(
      serviceA4b.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-r36-cross-scope' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sent4b).toHaveLength(0);
  });

  it('rejects stale profile replies on clean disk reads after another handle pruned the scope so wake fails once independent scopes expire', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      online,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    for (const mode of ['preexisting', 'brand_new'] as const) {
      const dir = fs.mkdtempSync(path.join(tempDir, `r37-rpc-${mode}-`));
      const targetId = `peer-r37-${mode}`;
      const handleB = createWolRegistryStore({ getUserDataDir: () => dir });
      if (mode === 'preexisting') {
        expect(
          handleB.upsertDevice(
            'global:user-1',
            targetId,
            [{ mac: 'A4:83:E7:44:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
            undefined,
            { directoryScope: 'official' },
          ),
        ).toBe(true);
        expect(handleB.attachDirectoryScope('global:user-1', targetId, 'relay:other')).toBe(true);
      }

      const resolvers: Array<(reply: unknown) => void> = [];
      let targetOnline = true;
      const sent: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const registryA = createWolRegistryStore({ getUserDataDir: () => dir });
      const serviceA = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(targetId, targetOnline)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () =>
          await new Promise((resolve) => {
            resolvers.push(resolve);
          }),
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async (packet, broadcastAddress, port) => {
          sent.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        },
        registryStore: registryA,
      });

      const rpc1 = serviceA.syncOnlinePeers({
        authoritative: true,
        directoryScope: 'official',
        devices: [selfRow, makePeer(targetId, true)],
      });
      await Promise.resolve();
      const rpc2 = serviceA.syncOnlinePeers(
        {
          authoritative: true,
          directoryScope: 'official',
          devices: [selfRow, makePeer(targetId, true)],
        },
        { force: true },
      );
      await Promise.resolve();
      expect(resolvers).toHaveLength(2);

      resolvers[1]!({
        version: 1,
        interfaces: [{ mac: 'A4:83:E7:44:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
      await rpc2;

      if (mode === 'brand_new') {
        expect(handleB.attachDirectoryScope('global:user-1', targetId, 'relay:other')).toBe(true);
      }

      expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
        removedIds: [],
        prunedScopeIds: [targetId],
        persisted: true,
      });

      resolvers[0]!({
        version: 1,
        interfaces: [{ mac: 'A4:83:E7:44:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
      await rpc1;

      const reader = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(reader.getDevice('global:user-1', targetId)?.directoryScopes).toEqual(['relay:other']);

      expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:other')).toEqual({
        removedIds: [targetId],
        prunedScopeIds: [targetId],
        persisted: true,
      });
      expect(reader.getDevice('global:user-1', targetId)).toBeNull();
      targetOnline = false;
      await expect(
        serviceA.handleRemoteRequest(
          { op: 'wake', targetDeviceId: targetId },
          'phone-1',
          { controllerPlatform: 'ios', isMobileController: true },
        ),
      ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
      expect(sent).toHaveLength(0);
    }

    const dir3 = fs.mkdtempSync(path.join(tempDir, 'r37-rpc-single-'));
    const target3 = 'peer-r37-single';
    const handleB3 = createWolRegistryStore({ getUserDataDir: () => dir3 });
    expect(
      handleB3.upsertDevice(
        'global:user-1',
        target3,
        [{ mac: 'A4:83:E7:44:00:03', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB3.attachDirectoryScope('global:user-1', target3, 'relay:other')).toBe(true);

    let resolveSingle!: (reply: unknown) => void;
    let target3Online = true;
    const sent3: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const registryA3 = createWolRegistryStore({ getUserDataDir: () => dir3 });
    const serviceA3 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir3,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makePeer(target3, target3Online)],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () =>
        await new Promise((resolve) => {
          resolveSingle = resolve;
        }),
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sent3.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: registryA3,
    });

    const singleRpc = serviceA3.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer(target3, true)],
    });
    await Promise.resolve();
    expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: [target3],
      persisted: true,
    });
    resolveSingle({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:44:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await singleRpc;

    const reader3 = createWolRegistryStore({ getUserDataDir: () => dir3 });
    expect(reader3.getDevice('global:user-1', target3)?.directoryScopes).toEqual(['relay:other']);
    expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:other')).toEqual({
      removedIds: [target3],
      prunedScopeIds: [target3],
      persisted: true,
    });
    expect(reader3.getDevice('global:user-1', target3)).toBeNull();
    target3Online = false;
    await expect(
      serviceA3.handleRemoteRequest(
        { op: 'wake', targetDeviceId: target3 },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sent3).toHaveLength(0);
  });

  it('retains deleted-scope prune tokens across deletion, checks partial-directory checkScope, and marks overflow-ambiguous attach_scope unverified for re-confirmation', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      online,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    for (const mode of ['deleted', 'reregistered'] as const) {
      const dir1 = fs.mkdtempSync(path.join(tempDir, `r38-p1-${mode}-`));
      const targetId = `peer-r38-first-${mode}`;
      const handleB1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
      let resolveOfficial!: (reply: unknown) => void;
      let resolveRelay!: (reply: unknown) => void;
      let rpcCall = 0;
      let targetOnline = true;
      const sent1: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const serviceA1 = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir1,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(targetId, targetOnline)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () =>
          await new Promise((resolve) => {
            rpcCall += 1;
            if (rpcCall === 1) resolveOfficial = resolve;
            else resolveRelay = resolve;
          }),
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async (packet, broadcastAddress, port) => {
          sent1.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        },
      });

      const officialRpc = serviceA1.syncOnlinePeers({
        authoritative: true,
        directoryScope: 'official',
        devices: [selfRow, makePeer(targetId, true)],
      });
      await Promise.resolve();
      const relayRpc =
        mode === 'deleted'
          ? serviceA1.syncOnlinePeers({
            authoritative: true,
            directoryScope: 'relay:other',
            devices: [selfRow, makePeer(targetId, true)],
          })
          : null;
      await Promise.resolve();

      expect(
        handleB1.upsertDevice(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:55:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
      expect(handleB1.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
        removedIds: [targetId],
        prunedScopeIds: [targetId],
        persisted: true,
      });
      expect(handleB1.getDevice('global:user-1', targetId)).toBeNull();

      if (mode === 'reregistered') {
        expect(
          handleB1.upsertDevice(
            'global:user-1',
            targetId,
            [{ mac: 'A4:83:E7:55:00:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
            undefined,
            { directoryScope: 'official' },
          ),
        ).toBe(true);
      }

      resolveOfficial({
        version: 1,
        interfaces: [{ mac: 'A4:83:E7:55:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
      await officialRpc;

      const reader1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
      if (mode === 'deleted') {
        expect(reader1.getDevice('global:user-1', targetId)).toBeNull();
        targetOnline = false;
        await expect(
          serviceA1.handleRemoteRequest(
            { op: 'wake', targetDeviceId: targetId },
            'phone-1',
            { controllerPlatform: 'ios', isMobileController: true },
          ),
        ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
        expect(sent1).toHaveLength(0);

        targetOnline = true;
        resolveRelay({
          version: 1,
          interfaces: [{ mac: 'A4:83:E7:55:00:88', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          remotePowerEnabled: false,
        });
        await relayRpc;
        const savedIndep = reader1.getDevice('global:user-1', targetId);
        expect(savedIndep?.directoryScopes).toEqual(['relay:other']);
        expect(savedIndep?.interfaces[0]?.mac).toBe('A4:83:E7:55:00:88');
      } else {
        const saved = reader1.getDevice('global:user-1', targetId);
        expect(saved?.interfaces[0]?.mac).toBe('A4:83:E7:55:00:77');
        expect(saved?.directoryScopes).toEqual(['official']);
      }
    }

    const dir2 = fs.mkdtempSync(path.join(tempDir, 'r38-p2-partial-'));
    const target2 = 'peer-r38-partial';
    const handleB2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
    expect(
      handleB2.upsertDevice(
        'global:user-1',
        target2,
        [{ mac: 'A4:83:E7:56:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB2.attachDirectoryScope('global:user-1', target2, 'relay:other')).toBe(true);

    let resolvePartial!: (reply: unknown) => void;
    const serviceA2 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir2,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makePeer(target2, true)],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () =>
        await new Promise((resolve) => {
          resolvePartial = resolve;
        }),
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async () => {},
    });

    const partialRpc = serviceA2.syncOnlinePeers({
      authoritative: false,
      pruneAuthoritative: false,
      directoryScope: 'official',
      devices: [selfRow, makePeer(target2, true)],
    });
    await Promise.resolve();

    expect(handleB2.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: [target2],
      persisted: true,
    });
    expect(
      handleB2.upsertDevice(
        'global:user-1',
        target2,
        [{ mac: 'A4:83:E7:56:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);

    resolvePartial({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:56:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await partialRpc;

    const reader2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
    const afterPartial = reader2.getDevice('global:user-1', target2);
    expect(afterPartial?.directoryScopes).toEqual(['relay:other']);
    expect(afterPartial?.interfaces[0]?.mac).toBe('A4:83:E7:56:00:02');

    const dir3 = fs.mkdtempSync(path.join(tempDir, 'r38-p3-overflow-'));
    const target3 = 'peer-r38-overflow';
    const handleB3 = createWolRegistryStore({ getUserDataDir: () => dir3 });
    expect(
      handleB3.upsertDevice(
        'global:user-1',
        target3,
        [{ mac: 'A4:83:E7:57:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:anchor' },
      ),
    ).toBe(true);
    for (let i = 1; i <= 64; i += 1) {
      const s = `relay:hist-${String(i).padStart(2, '0')}`;
      expect(handleB3.attachDirectoryScope('global:user-1', target3, s)).toBe(true);
      expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), s).persisted).toBe(true);
    }

    let failRename3 = true;
    let target3Online = false;
    const sent3: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const registryA3 = createWolRegistryStore({
      getUserDataDir: () => dir3,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRename3) throw Object.assign(new Error('handle A3 renameSync EIO'), { code: 'EIO' });
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const serviceA3 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir3,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makePeer(target3, target3Online)],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => ({
        version: 1,
        interfaces: [{ mac: 'A4:83:E7:57:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      }),
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sent3.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: registryA3,
    });

    expect(
      registryA3.upsertDeviceProfile(
        'global:user-1',
        target3,
        [{ mac: 'A4:83:E7:57:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:survivor', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'preserved', persisted: false });

    expect(handleB3.attachDirectoryScope('global:user-1', target3, 'relay:hist-65')).toBe(true);
    expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:hist-65').persisted).toBe(true);

    failRename3 = false;
    expect(registryA3.flushPendingChanges()).toEqual({ persisted: true });
    const reader3 = createWolRegistryStore({ getUserDataDir: () => dir3 });
    expect(reader3.getDevice('global:user-1', target3)?.directoryScopes).toEqual(['relay:anchor', 'relay:survivor']);
    expect(reader3.getDevice('global:user-1', target3)?.unverifiedDirectoryScopes).toEqual(['relay:survivor']);

    expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:anchor')).toEqual({
      removedIds: [],
      prunedScopeIds: [target3],
      persisted: true,
    });
    expect(reader3.getDevice('global:user-1', target3)?.directoryScopes).toEqual(['relay:survivor']);
    expect(reader3.getDevice('global:user-1', target3)?.unverifiedDirectoryScopes).toEqual(['relay:survivor']);
    await expect(
      serviceA3.handleRemoteRequest(
        { op: 'wake', targetDeviceId: target3 },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sent3).toHaveLength(0);

    await serviceA3.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'relay:survivor',
      devices: [selfRow, makePeer(target3, true)],
    });
    expect(reader3.getDevice('global:user-1', target3)?.unverifiedDirectoryScopes).toBeUndefined();
    const wakeRes3 = await serviceA3.handleRemoteRequest(
      { op: 'wake', targetDeviceId: target3 },
      'phone-1',
      { controllerPlatform: 'ios', isMobileController: true },
    );
    expect(wakeRes3).toMatchObject({ packetsSent: 1, alreadyOnline: false });
    expect(sent3).toHaveLength(1);
    expect(sent3[0]!.packet).toHaveLength(102);
  });

  it('blocks stale first-time replies after 128-device deletion eviction and after absent-disk explicit revocation across handles', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      online,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const dir1 = fs.mkdtempSync(path.join(tempDir, 'r39-p1-evict128-'));
    const target1 = 'peer-r39-evicted';
    const handleA1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    const handleB1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    const sent1: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const serviceA1 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir1,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makePeer(target1, false)],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('offline'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sent1.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: handleA1,
    });

    const capturedA1 = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(capturedA1).toMatchObject({
      readable: true,
      registrationId: null,
      scopePresent: false,
      directoryScope: 'official',
      scopePruneToken: '',
    });

    expect(
      handleB1.upsertDevice(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:66:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(handleB1.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [target1],
      prunedScopeIds: [target1],
      persisted: true,
    });
    expect(
      handleA1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:66:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedA1 },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

    for (let i = 1; i <= 128; i += 1) {
      const filler = `peer-r39-fill-${String(i).padStart(3, '0')}`;
      expect(
        handleB1.upsertDevice(
          'global:user-1',
          filler,
          [{ mac: `A4:83:E7:67:${Math.floor(i / 256).toString(16).padStart(2, '0')}:${(i % 256).toString(16).padStart(2, '0')}`, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
      expect(
        handleB1.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official').persisted,
      ).toBe(true);
    }

    expect(
      handleA1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:66:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedA1 },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });
    const reader1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    expect(reader1.getDevice('global:user-1', target1)).toBeNull();
    await expect(
      serviceA1.handleRemoteRequest(
        { op: 'wake', targetDeviceId: target1 },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sent1).toHaveLength(0);

    const freshCaptured = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(freshCaptured.scopePruneToken).not.toBe('');
    expect(
      handleB1.upsertDevice(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:66:00:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);
    expect(
      handleA1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:66:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedA1 },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });
    expect(reader1.getDevice('global:user-1', target1)?.interfaces[0]?.mac).toBe('A4:83:E7:66:00:77');
    expect(
      handleA1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:66:00:88', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: freshCaptured },
      ),
    ).toMatchObject({ outcome: 'updated', interfacesPersisted: true });
    expect(reader1.getDevice('global:user-1', target1)?.interfaces[0]?.mac).toBe('A4:83:E7:66:00:88');

    const dir2 = fs.mkdtempSync(path.join(tempDir, 'r39-p2-absent-revoke-'));
    const target2 = 'peer-r39-revoked';
    let resolveA2!: (reply: unknown) => void;
    let target2Online = true;
    const sent2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const serviceA2 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir2,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makePeer(target2, target2Online)],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () =>
        await new Promise((resolve) => {
          resolveA2 = resolve;
        }),
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sent2.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
    });
    const serviceB2 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir2,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makePeer(target2, target2Online)],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('unused'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async () => {},
    });

    const firstRpcA2 = serviceA2.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer(target2, true)],
    });
    await Promise.resolve();

    serviceB2.handlePeerPresenceChange({
      deviceId: target2,
      online: true,
      remoteControlEnabled: false,
    });
    const rawDisk2 = fs.readFileSync(path.join(dir2, 'device-link-wol-registry.json'), 'utf8');
    expect(rawDisk2).not.toContain(target2);

    resolveA2({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:68:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await firstRpcA2;

    const reader2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
    expect(reader2.getDevice('global:user-1', target2)).toBeNull();
    target2Online = false;
    await expect(
      serviceA2.handleRemoteRequest(
        { op: 'wake', targetDeviceId: target2 },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sent2).toHaveLength(0);
  });

  it('preserves revocation tokens across full 128-device cap and blocks sibling write-backs and wakes while revocation renameSync EIO is pending', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      online,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const dir1 = fs.mkdtempSync(path.join(tempDir, 'r40-p1-full128-'));
    const target1 = 'peer-r40-full-target';
    const handleA1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    const handleB1 = createWolRegistryStore({ getUserDataDir: () => dir1 });

    const capturedA1 = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(capturedA1).toMatchObject({ readable: true, registrationId: null, scopePruneToken: '' });

    for (let i = 1; i <= 128; i += 1) {
      const filler = `peer-r40-live-${String(i).padStart(3, '0')}`;
      expect(
        handleB1.upsertDevice(
          'global:user-1',
          filler,
          [{ mac: `A4:83:E7:71:${Math.floor(i / 256).toString(16).padStart(2, '0')}:${(i % 256).toString(16).padStart(2, '0')}`, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
    }
    expect(handleB1.removeDevice('global:user-1', target1)).toEqual({ removed: false, persisted: true });
    expect(
      handleA1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:70:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedA1 },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

    expect(
      handleB1.upsertDevice(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:70:00:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    const freshReader1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    expect(freshReader1.listAccountDevices('global:user-1')).toHaveLength(128);
    expect(freshReader1.getDevice('global:user-1', target1)?.interfaces[0]?.mac).toBe('A4:83:E7:70:00:77');
    expect(
      freshReader1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:70:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedA1 },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });
    expect(freshReader1.getDevice('global:user-1', target1)?.interfaces[0]?.mac).toBe('A4:83:E7:70:00:77');

    for (let i = 129; i <= 256; i += 1) {
      const filler = `peer-r40-live-${String(i).padStart(3, '0')}`;
      expect(
        handleB1.upsertDevice(
          'global:user-1',
          filler,
          [{ mac: `A4:83:E7:72:${Math.floor(i / 256).toString(16).padStart(2, '0')}:${(i % 256).toString(16).padStart(2, '0')}`, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toBe(true);
    }
    const freshReaderAfterEvict = createWolRegistryStore({ getUserDataDir: () => dir1 });
    expect(freshReaderAfterEvict.getDevice('global:user-1', target1)).toBeNull();
    expect(
      freshReaderAfterEvict.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:70:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedA1 },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });
    expect(freshReaderAfterEvict.getDevice('global:user-1', target1)).toBeNull();

    for (const mode of ['empty_disk', 'preexisting_disk'] as const) {
      const dir2 = fs.mkdtempSync(path.join(tempDir, `r40-p2-${mode}-`));
      const target2 = `peer-r40-eio-${mode}`;
      if (mode === 'preexisting_disk') {
        const seeder = createWolRegistryStore({ getUserDataDir: () => dir2 });
        expect(
          seeder.upsertDevice(
            'global:user-1',
            target2,
            [{ mac: 'A4:83:E7:73:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
            undefined,
            { directoryScope: 'official' },
          ),
        ).toBe(true);
      }

      const handleA2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
      const capturedA2 = handleA2.captureDeviceScopeVersion('global:user-1', target2, 'official');

      let failRenameB2 = true;
      const registryB2 = createWolRegistryStore({
        getUserDataDir: () => dir2,
        fsOps: {
          renameSync: (oldPath, newPath) => {
            if (failRenameB2) throw Object.assign(new Error('handle B2 renameSync EIO'), { code: 'EIO' });
            fs.renameSync(oldPath, newPath);
          },
        },
      });
      const serviceB2 = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir2,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(target2, false)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => {
          throw Object.assign(new Error('unused'), { code: 'WOL_UNAVAILABLE' });
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async () => {},
        registryStore: registryB2,
      });

      serviceB2.handlePeerPresenceChange({
        deviceId: target2,
        online: true,
        remoteControlEnabled: false,
      });
      expect(registryB2.hasPendingPersistenceFailure()).toBe(true);

      expect(
        handleA2.upsertDeviceProfile(
          'global:user-1',
          target2,
          [{ mac: 'A4:83:E7:73:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedA2 },
        ),
      ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

      const sentC2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const registryC2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
      const serviceC2 = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir2,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(target2, false)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => {
          throw Object.assign(new Error('offline'), { code: 'WOL_UNAVAILABLE' });
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async (packet, broadcastAddress, port) => {
          sentC2.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        },
        registryStore: registryC2,
      });
      expect(registryC2.getDevice('global:user-1', target2)).toBeNull();
      expect(registryC2.listAccountDevices('global:user-1')).toEqual([]);
      await expect(
        serviceC2.handleRemoteRequest(
          { op: 'wake', targetDeviceId: target2 },
          'phone-1',
          { controllerPlatform: 'ios', isMobileController: true },
        ),
      ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
      expect(sentC2).toHaveLength(0);

      failRenameB2 = false;
      expect(registryB2.flushPendingChanges()).toEqual({ persisted: true });
      const sentD2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const registryD2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
      const serviceD2 = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir2,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(target2, false)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => {
          throw Object.assign(new Error('offline'), { code: 'WOL_UNAVAILABLE' });
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async (packet, broadcastAddress, port) => {
          sentD2.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        },
        registryStore: registryD2,
      });
      expect(
        handleA2.upsertDeviceProfile(
          'global:user-1',
          target2,
          [{ mac: 'A4:83:E7:73:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedA2 },
        ),
      ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });
      expect(registryD2.getDevice('global:user-1', target2)).toBeNull();
      await expect(
        serviceD2.handleRemoteRequest(
          { op: 'wake', targetDeviceId: target2 },
          'phone-1',
          { controllerPlatform: 'ios', isMobileController: true },
        ),
      ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
      expect(sentD2).toHaveLength(0);
    }
  });

  it('chains consecutive unpersisted revocations and lets a rebuilt handle take over orphaned revocations then recover on re-authorization', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      online,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    const dir1 = fs.mkdtempSync(path.join(tempDir, 'r41-p1-consec-revoke-'));
    const target1 = 'peer-r41-consec';
    let failRename1 = true;
    const registryB1 = createWolRegistryStore({
      getUserDataDir: () => dir1,
      fsOps: {
        renameSync: (oldPath, newPath) => {
          if (failRename1) throw Object.assign(new Error('handle B1 renameSync EIO'), { code: 'EIO' });
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    const serviceB1 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir1,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makePeer(target1, false)],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('unused'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async () => {},
      registryStore: registryB1,
    });

    serviceB1.handlePeerPresenceChange({ deviceId: target1, online: true, remoteControlEnabled: false });
    expect(registryB1.hasPendingPersistenceFailure()).toBe(true);

    const handleA1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    const capturedBetween = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(capturedBetween.scopePruneToken).not.toBe('');

    serviceB1.handlePeerPresenceChange({ deviceId: target1, online: true, remoteControlEnabled: false });
    const capturedAfterSecond = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(capturedAfterSecond.scopePruneToken).not.toBe(capturedBetween.scopePruneToken);

    expect(
      handleA1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:81:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedBetween },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

    failRename1 = false;
    expect(registryB1.flushPendingChanges()).toEqual({ persisted: true });
    expect(
      handleA1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:81:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedBetween },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });
    expect(handleA1.getDevice('global:user-1', target1)).toBeNull();

    const sentA1: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const serviceA1 = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir1,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'proxy-mac',
      listAccountDevices: async () => [selfRow, makePeer(target1, false)],
      isRemotePowerControlEnabled: () => false,
      invokePeerWol: async () => {
        throw Object.assign(new Error('offline'), { code: 'WOL_UNAVAILABLE' });
      },
      readNetworkInterfaces: () => ({
        en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
      }),
      sendUdpPacket: async (packet, broadcastAddress, port) => {
        sentA1.push({ packet: new Uint8Array(packet), broadcastAddress, port });
      },
      registryStore: handleA1,
    });
    await expect(
      serviceA1.handleRemoteRequest(
        { op: 'wake', targetDeviceId: target1 },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(sentA1).toHaveLength(0);

    for (const mode of ['empty_disk', 'preexisting_disk'] as const) {
      const dir2 = fs.mkdtempSync(path.join(tempDir, `r41-p2-takeover-${mode}-`));
      const target2 = `peer-r41-takeover-${mode}`;
      if (mode === 'preexisting_disk') {
        const seeder = createWolRegistryStore({ getUserDataDir: () => dir2 });
        expect(
          seeder.upsertDevice(
            'global:user-1',
            target2,
            [{ mac: 'A4:83:E7:82:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
            undefined,
            { directoryScope: 'official' },
          ),
        ).toBe(true);
      }

      const handleA2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
      const capturedBefore = handleA2.captureDeviceScopeVersion('global:user-1', target2, 'official');

      let failRename2 = true;
      const registryB2 = createWolRegistryStore({
        getUserDataDir: () => dir2,
        fsOps: {
          renameSync: (oldPath, newPath) => {
            if (failRename2) throw Object.assign(new Error('handle B2 renameSync EIO'), { code: 'EIO' });
            fs.renameSync(oldPath, newPath);
          },
        },
      });
      const serviceB2 = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir2,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(target2, false)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => {
          throw Object.assign(new Error('unused'), { code: 'WOL_UNAVAILABLE' });
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async () => {},
        registryStore: registryB2,
      });

      serviceB2.handlePeerPresenceChange({ deviceId: target2, online: true, remoteControlEnabled: false });
      expect(registryB2.hasPendingPersistenceFailure()).toBe(true);
      serviceB2.dispose();

      failRename2 = false;
      let target2Online = false;
      const sentC2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const registryC2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
      const serviceC2 = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir2,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(target2, target2Online)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => ({
          version: 1,
          interfaces: [{ mac: 'A4:83:E7:82:00:88', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          remotePowerEnabled: false,
        }),
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async (packet, broadcastAddress, port) => {
          sentC2.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        },
        registryStore: registryC2,
      });

      expect(registryC2.hasPendingPersistenceFailure()).toBe(true);
      expect(registryC2.flushPendingChanges()).toEqual({ persisted: true });
      expect(registryC2.hasPendingPersistenceFailure()).toBe(false);
      expect(registryB2.hasPendingPersistenceFailure()).toBe(false);

      expect(
        handleA2.upsertDeviceProfile(
          'global:user-1',
          target2,
          [{ mac: 'A4:83:E7:82:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedBefore },
        ),
      ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });
      expect(registryC2.getDevice('global:user-1', target2)).toBeNull();
      await expect(
        serviceC2.handleRemoteRequest(
          { op: 'wake', targetDeviceId: target2 },
          'phone-1',
          { controllerPlatform: 'ios', isMobileController: true },
        ),
      ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
      expect(sentC2).toHaveLength(0);

      target2Online = true;
      await serviceC2.syncOnlinePeers({
        authoritative: true,
        directoryScope: 'official',
        devices: [selfRow, makePeer(target2, true)],
      });
      const reauthorized = registryC2.getDevice('global:user-1', target2);
      expect(reauthorized?.interfaces[0]?.mac).toBe('A4:83:E7:82:00:88');
      expect(reauthorized?.directoryScopes).toEqual(['official']);

      target2Online = false;
      const wakeRes = await serviceC2.handleRemoteRequest(
        { op: 'wake', targetDeviceId: target2 },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      );
      expect(wakeRes).toMatchObject({ packetsSent: 1, alreadyOnline: false });
      expect(sentC2).toHaveLength(1);
      expect(sentC2[0]!.packet).toHaveLength(102);
    }
  });

  it('produces identical canonical revocation tokens regardless of which handle flushes a multi-handle pending revocation batch', async () => {
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      online: true,
      platform: 'darwin',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      online,
      platform: 'win32',
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });

    for (const flusher of ['A', 'B', 'C'] as const) {
      const dir = fs.mkdtempSync(path.join(tempDir, `r42-flush-${flusher}-`));
      const targetId = `peer-r42-${flusher}`;
      let failRename = true;
      const makeStore = () =>
        createWolRegistryStore({
          getUserDataDir: () => dir,
          fsOps: {
            renameSync: (oldPath, newPath) => {
              if (failRename) throw Object.assign(new Error('injected renameSync EIO'), { code: 'EIO' });
              fs.renameSync(oldPath, newPath);
            },
          },
        });
      const handleA = makeStore();
      const handleB = makeStore();
      const handleC = makeStore();

      const capturedBeforeA = handleC.captureDeviceScopeVersion('global:user-1', targetId, 'official');

      expect(handleA.removeDevice('global:user-1', targetId)).toEqual({
        removed: false,
        persisted: false,
        errorCode: 'EIO',
      });
      const capturedBetweenAB = handleC.captureDeviceScopeVersion('global:user-1', targetId, 'official');

      expect(handleB.removeDevice('global:user-1', targetId)).toEqual({
        removed: true,
        persisted: false,
        errorCode: 'EIO',
      });

      const capturedAfterBoth = handleC.captureDeviceScopeVersion('global:user-1', targetId, 'official');
      expect(capturedAfterBoth.scopePruneToken).not.toBe(capturedBeforeA.scopePruneToken);
      expect(capturedAfterBoth.scopePruneToken).not.toBe(capturedBetweenAB.scopePruneToken);

      failRename = false;
      const flusherStore = flusher === 'A' ? handleA : flusher === 'B' ? handleB : handleC;
      expect(flusherStore.flushPendingChanges()).toEqual({ persisted: true });
      expect(handleA.hasPendingPersistenceFailure()).toBe(false);
      expect(handleB.hasPendingPersistenceFailure()).toBe(false);
      expect(handleC.hasPendingPersistenceFailure()).toBe(false);

      expect(
        handleC.upsertDeviceProfile(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:90:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedBeforeA },
        ),
      ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });
      expect(
        handleC.upsertDeviceProfile(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:90:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedBetweenAB },
        ),
      ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

      expect(
        handleC.upsertDeviceProfile(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:90:00:88', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedAfterBoth },
        ),
      ).toMatchObject({ outcome: 'created', persisted: true, interfacesPersisted: true });
      expect(handleC.getDevice('global:user-1', targetId)?.interfaces[0]?.mac).toBe('A4:83:E7:90:00:88');

      const sent: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const serviceC = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(targetId, false)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => {
          throw Object.assign(new Error('offline'), { code: 'WOL_UNAVAILABLE' });
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async (packet, broadcastAddress, port) => {
          sent.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        },
        registryStore: handleC,
      });
      const wakeRes = await serviceC.handleRemoteRequest(
        { op: 'wake', targetDeviceId: targetId },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      );
      expect(wakeRes).toMatchObject({ packetsSent: 1, alreadyOnline: false });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.packet).toHaveLength(102);
    }
  });

  it('preserves empty-token live baseline across original and sibling flush when account deletion history overflows', async () => {
    const makePeer = (deviceId: string, online: boolean): WolAccountDevice => ({
      deviceId,
      platform: 'linux',
      online,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    });
    const selfRow: WolAccountDevice = {
      deviceId: 'proxy-mac',
      platform: 'darwin',
      online: true,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    };

    for (const flusher of ['A', 'B'] as const) {
      const dir = fs.mkdtempSync(path.join(tempDir, `r43-overflow-${flusher}-`));
      let failRename = false;
      const fsOps = {
        renameSync: (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (failRename) {
            throw Object.assign(new Error('transient EIO'), { code: 'EIO' });
          }
          fs.renameSync(oldPath, newPath);
        },
      };
      const handleA = createWolRegistryStore({ getUserDataDir: () => dir, fsOps });
      const handleB = createWolRegistryStore({ getUserDataDir: () => dir, fsOps });
      const targetId = `existing-overflow-${flusher}`;

      expect(
        handleA.upsertDeviceProfile(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:AA:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toMatchObject({ outcome: 'created', persisted: true });

      for (let i = 0; i < 129; i += 1) {
        expect(handleA.removeDevice('global:user-1', `overflow-other-${flusher}-${i}`)).toMatchObject({
          persisted: true,
        });
      }

      const capturedBeforeRevoke = handleB.captureDeviceScopeVersion('global:user-1', targetId, 'official');
      expect(capturedBeforeRevoke.registrationId).not.toBeNull();
      expect(capturedBeforeRevoke.scopePruneToken).toBe('');

      failRename = true;
      expect(handleA.removeDevice('global:user-1', targetId)).toEqual({
        removed: true,
        persisted: false,
        errorCode: 'EIO',
      });
      expect(handleA.getDevice('global:user-1', targetId)).toBeNull();
      expect(handleB.getDevice('global:user-1', targetId)).toBeNull();

      expect(handleB.attachDirectoryScope('global:user-1', targetId, 'relay:alt')).toBe(false);
      expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(), 'official')).toEqual({
        removedIds: [],
        prunedScopeIds: [],
        persisted: false,
        errorCode: 'EIO',
      });

      const capturedAfterRevoke = handleB.captureDeviceScopeVersion('global:user-1', targetId, 'official');
      expect(capturedAfterRevoke.registrationId).toBeNull();
      expect(capturedAfterRevoke.scopePruneToken).not.toBe('');
      expect(capturedAfterRevoke.scopePruneToken).toBe(
        handleA.captureDeviceScopeVersion('global:user-1', targetId, 'official').scopePruneToken,
      );

      failRename = false;
      const flusherStore = flusher === 'A' ? handleA : handleB;
      expect(flusherStore.flushPendingChanges()).toEqual({ persisted: true });
      expect(handleA.hasPendingPersistenceFailure()).toBe(false);
      expect(handleB.hasPendingPersistenceFailure()).toBe(false);

      expect(
        handleB.upsertDeviceProfile(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:AA:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedBeforeRevoke },
        ),
      ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

      expect(
        handleB.upsertDeviceProfile(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:AA:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedAfterRevoke },
        ),
      ).toMatchObject({ outcome: 'created', persisted: true, interfacesPersisted: true });
      expect(handleB.getDevice('global:user-1', targetId)?.interfaces[0]?.mac).toBe('A4:83:E7:AA:00:99');

      const sent: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const serviceB = createWolService({
        readPeerLinkIdentity: () => null,
        getUserDataDir: () => dir,
        getAccountScope: () => 'global:user-1',
        getSelfDeviceId: () => 'proxy-mac',
        listAccountDevices: async () => [selfRow, makePeer(targetId, false)],
        isRemotePowerControlEnabled: () => false,
        invokePeerWol: async () => {
          throw Object.assign(new Error('offline'), { code: 'WOL_UNAVAILABLE' });
        },
        readNetworkInterfaces: () => ({
          en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: 'dc:a6:32:10:20:30', internal: false }],
        }),
        sendUdpPacket: async (packet, broadcastAddress, port) => {
          sent.push({ packet: new Uint8Array(packet), broadcastAddress, port });
        },
        registryStore: handleB,
      });
      const wakeRes = await serviceB.handleRemoteRequest(
        { op: 'wake', targetDeviceId: targetId },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      );
      expect(wakeRes).toMatchObject({ packetsSent: 1, alreadyOnline: false });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.packet).toHaveLength(102);
    }
  });

  it('advertises supportedPowerActions, negotiates legacy sleep/restart fallback, and schedules remote shutdown', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'power-shutdown-'));
    const triggered: string[] = [];
    const scheduled: Array<() => void> = [];
    const host = createWolService({
      readPeerLinkIdentity: () => null,
      getUserDataDir: () => dir,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'mac-mini',
      listAccountDevices: async () => [
        {
          deviceId: 'mac-mini',
          online: true,
          platform: 'darwin',
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: true,
        },
        {
          deviceId: 'ctrl-1',
          online: true,
          platform: 'darwin',
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: false,
        },
        {
          deviceId: 'legacy-win',
          online: true,
          platform: 'win32',
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: false,
        },
        {
          deviceId: 'power-off-pc',
          online: true,
          platform: 'win32',
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: false,
        },
      ],
      isRemotePowerControlEnabled: () => true,
      invokePeerWol: async (peerId, req) => {
        if (req.op === 'probe' && peerId === 'ctrl-1') {
          return {
            version: 1,
            selfSubnets: [],
            wakeableTargets: [],
            remotePowerEnabled: true,
            supportedPowerActions: ['sleep', 'restart', 'shutdown'],
          };
        }
        if (req.op === 'probe' && peerId === 'legacy-win') {
          return {
            version: 1,
            selfSubnets: [],
            wakeableTargets: [],
            remotePowerEnabled: true,
          };
        }
        if (req.op === 'probe' && peerId === 'power-off-pc') {
          return {
            version: 1,
            selfSubnets: [],
            wakeableTargets: [],
            remotePowerEnabled: false,
          };
        }
        if (req.op === 'probe' && peerId === 'empty-actions-pc') {
          return {
            version: 1,
            selfSubnets: [],
            wakeableTargets: [],
            remotePowerEnabled: true,
            supportedPowerActions: [],
          };
        }
        throw new Error('WOL_UNAVAILABLE');
      },
      executePowerAction: async (action) => {
        triggered.push(action);
      },
      schedulePowerAction: (fn) => {
        scheduled.push(fn);
        return () => {};
      },
      readNetworkInterfaces: () => ({}),
    });

    const probeReply = await host.handleRemoteRequest({ op: 'probe' }, 'ctrl-1');
    expect(probeReply).toMatchObject({
      remotePowerEnabled: true,
      supportedPowerActions: ['sleep', 'restart', 'shutdown'],
    });

    const snapshot = await host.getControllerStatusSnapshot([
      { deviceId: 'self-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'ctrl-1', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'legacy-win', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'power-off-pc', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'empty-actions-pc', online: true, platform: 'linux', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    expect(snapshot.remotePowerActionsByDeviceId).toEqual({
      'ctrl-1': ['sleep', 'restart', 'shutdown'],
      'legacy-win': ['sleep', 'restart'],
      'empty-actions-pc': [],
    });
    expect(snapshot.remotePowerDisabledDeviceIds).toEqual(['power-off-pc']);

    const reply = await host.handleRemoteRequest({ op: 'power', action: 'shutdown' }, 'ctrl-1');
    expect(reply).toMatchObject({ action: 'shutdown', accepted: true });
    for (const run of scheduled) run();
    expect(triggered).toEqual(['shutdown']);
  });
});
