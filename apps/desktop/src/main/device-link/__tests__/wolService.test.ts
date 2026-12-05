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
import {
  createWolRegistryStore,
  getVerifiedWolDirectoryScopes,
  isWolRecordWakeable,
  type WolRegistryFsOps,
} from '../wolRegistryStore.js';
import {
  attachWolPeerLinkResetObservers,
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

    // Same-account desktop proxy controller succeeds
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
        // Registered peer self-reporting desktop platform (e.g. via self-hosted relay hello) WITHOUT explicit proxy grant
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

    // 1. Explicitly authorized same-account desktop/host proxy is allowed to fetch raw profile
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

    // 2. Registered same-account device self-reporting desktop platform WITHOUT explicit proxy grant is DENIED raw profile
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

    // 3. Unauthorized peer can still call `probe` and receives ONLY redacted summary without raw MACs
    const spoofedProbe = await dispatch.runInvoke('spoofed-desktop', {
      channel: WOL_WAKE_CHANNEL,
      args: [{ op: 'probe' }],
    });
    expect(spoofedProbe.ok).toBe(true);
    if (spoofedProbe.ok) {
      expect(JSON.stringify(spoofedProbe.result)).not.toContain('A4:83:E7:12:34:56');
      expect(JSON.stringify(spoofedProbe.result)).not.toContain('DC:A6:32:10:20:30');
    }

    // 4. Same-account mobile device is denied raw profile and only receives redacted `probe` summary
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

    // 5. Revoking proxy grant immediately blocks previously trusted proxy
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

    // Start sync, suspend profile response, then delete target-pc, then release profile response.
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

    // Fresh reader from disk must confirm target-pc was NOT resurrected.
    const diskReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(diskReader.getDevice('global:user-1', 'target-pc')).toBeNull();

    // Account switch while an earlier directory read is pending must not write back either.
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

    // Case 1: toggle turned OFF before scheduled callback fires
    const h1 = makeControlled();
    await h1.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    h1.setRemotePowerEnabled(false);
    flushTimers();
    expect(h1.powerActions).toEqual([]);

    // Case 2: controller revoked before scheduled callback fires
    authorized = true;
    const h2 = makeControlled();
    await h2.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    authorized = false;
    flushTimers();
    expect(h2.powerActions).toEqual([]);

    // Case 3: account switched before scheduled callback fires
    authorized = true;
    const h3 = makeControlled();
    await h3.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    h3.setAccountScope('global:user-2');
    flushTimers();
    expect(h3.powerActions).toEqual([]);

    // Case 4: Host/service disposed before scheduled callback fires
    authorized = true;
    const h4 = makeControlled();
    await h4.service.handleRemoteRequest({ op: 'power', action: 'sleep' }, 'ctrl-1');
    h4.service.dispose();
    flushTimers();
    expect(h4.powerActions).toEqual([]);

    // Case 5: permissions remain valid -> fires once when timer elapses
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
          return new Promise(() => undefined); // never resolves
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
    // All 4 concurrency slots are occupied by peer-1..4; peer-5 has not started yet.
    expect(invokedPeers).toEqual(['peer-1', 'peer-2', 'peer-3', 'peer-4']);

    // Delete peer-5 BEFORE releasing any concurrency slot.
    h.service.forgetDevice('peer-5');

    // Release slots 1..4 so the workers advance to peer-5.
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

    // Multi-NIC async continuation must also stop before sending to the 2nd NIC if disposed mid-loop.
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
        // Batch 2 peers (concurrency cap = 4)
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
        return new Promise(() => undefined); // never resolves across both batches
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

    // Without overall deadline, 2 batches x 70ms would take >= 140ms and exceed a 120ms caller budget.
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

    // 1) Initial authorized sync populates memory + disk registry.
    await h.service.syncOnlinePeers();
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:56');

    // 2) Transient offline / timeout errors MUST keep cached profile so offline WOL still works.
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

    // 3) Target comes back online, starts a slow profile sync, then revokes "代发唤醒"
    //    before the slow reply arrives. A forced revocation sync must purge disk & memory
    //    and prevent the stale slow reply from writing back.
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

    // Stale pre-revocation profile reply resolves after revocation; must NOT resurrect cache.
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
    // Still only the single pre-revocation packet; zero packets sent after revocation.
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

    // Case A: controller revoked while UDP socket.bind is pending (even with 2 matched NICs).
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

    // Case B: service disposed while UDP socket.bind is pending -> 0 sends, socket closed.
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

    // Authorized under global:user-1
    const replyUser1 = await h.service.handleRemoteRequest(
      { op: 'profile' },
      'proxy-pc',
      { controllerPlatform: 'darwin', isMobileController: false },
    );
    expect('interfaces' in replyUser1 && replyUser1.interfaces).toHaveLength(1);

    // Switch to global:user-2 on the same computer: the exact same proxy-pc must be denied by default
    activeAccount = 'global:user-2';
    h.setAccountScope('global:user-2');
    await expect(
      h.service.handleRemoteRequest(
        { op: 'profile' },
        'proxy-pc',
        { controllerPlatform: 'darwin', isMobileController: false },
      ),
    ).rejects.toThrow(/\[WOL_PROFILE_FORBIDDEN\]/);

    // Revoking under global:user-1 clears only global:user-1 without leaving stale entries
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

    // Case A: forgetDevice(target-pc) while UDP socket.bind is pending across 2 matched NICs -> 0 sends.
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

    // Case B: target explicitly revokes proxy authorization while UDP socket.bind is pending -> 0 sends.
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

    // Both targets start online with remote control enabled and persist their profiles.
    await h.service.syncOnlinePeers();
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-disabled')).not.toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-normal')).not.toBeNull();

    // Start an in-flight sync for target-disabled, then receive authoritative directory state
    // showing target-disabled is online with remoteControlEnabled: false (while target-normal went offline).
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
    // Authoritative online-disabled directory state invalidates the cached profile immediately,
    // even while the earlier sync is still awaiting its in-flight reply.
    expect(freshReader.getDevice('global:user-1', 'target-disabled')).toBeNull();

    // Release the pre-disable in-flight profile reply: must NOT resurrect target-disabled.
    releaseSlowProfile({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await Promise.all([staleSync, disableSync]);

    // target-disabled later goes offline: cached profile must stay purged; target-normal stays wakeable.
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

    // Save two targets while filesystem is healthy.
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

    // Case 1: renameSync fails on removeDevice -> explicit persisted: false, but in-process reads/probe/wake immediately block target-pc.
    failMode = 'rename';
    const renameFail = h.registryStore.removeDevice('global:user-1', 'target-pc');
    expect(renameFail).toEqual({ removed: true, persisted: false, errorCode: 'EACCES' });
    expect(h.registryStore.hasPendingPersistenceFailure()).toBe(true);

    // Even if disk file mtime changes (forcing a reload from stale disk file), tombstone blocks target-pc in this process.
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

    // Case 2: writeFileSync fails on removing target-2 -> explicit persisted: false (ENOSPC) and blocked in-process.
    failMode = 'write';
    const writeFail = h.registryStore.removeDevice('global:user-1', 'target-2');
    expect(writeFail).toEqual({ removed: true, persisted: false, errorCode: 'ENOSPC' });
    expect(h.registryStore.getDevice('global:user-1', 'target-2')).toBeNull();

    // Once filesystem recovers, syncOnlinePeers / flushPendingChanges persists the pending removals to disk.
    failMode = 'none';
    const flushed = h.registryStore.flushPendingChanges();
    expect(flushed).toEqual({ persisted: true });
    expect(h.registryStore.hasPendingPersistenceFailure()).toBe(false);

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-2')).toBeNull();
  });

  it('distinguishes transient registry read failures from missing files on delete and retry without erasing other accounts', async () => {
    // Seed disk with two distinct accounts using a clean writer first.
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

    // Path 1: transient read failure during removeDevice MUST report persisted: false,
    // immediately block target-pc in-process, keep it blocked after read recovery,
    // and merge the deletion on flush without touching global:user-2.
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

    // Once read recovers, target-pc MUST NOT reappear in-process, while user-2 remains visible.
    readError = null;
    expect(h1.registryStore.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(h1.registryStore.getDevice('global:user-2', 'other-account-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:99');

    // Flushing merges the pending deletion onto the loaded disk state and preserves user-2.
    expect(h1.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    expect(h1.registryStore.hasPendingPersistenceFailure()).toBe(false);
    const readerAfterPath1 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerAfterPath1.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(readerAfterPath1.getDevice('global:user-2', 'other-account-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:99');

    // Path 2: write failure leaves pending delete, then retry (flushPendingChanges) encounters a
    // read failure -> MUST return persisted: false and MUST NOT overwrite disk with an empty file.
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

    // Bump file mtime so flushPendingChanges must re-read disk, and fail that read with EIO.
    writeError = null;
    readError = Object.assign(new Error('io error'), { code: 'EIO' });
    const registryPath = path.join(tempDir, 'device-link-wol-registry.json');
    const futureTime = new Date(Date.now() + 20_000);
    fs.utimesSync(registryPath, futureTime, futureTime);

    expect(h2.registryStore.flushPendingChanges()).toEqual({ persisted: false, errorCode: 'EIO' });
    expect(h2.registryStore.hasPendingPersistenceFailure()).toBe(true);
    // Unrelated account on disk MUST still be untouched (no empty-fallback clobber).
    const readerDuringRetryReadFail = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerDuringRetryReadFail.getDevice('global:user-2', 'other-account-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:99');

    // When read recovers, flush merges the delete and keeps global:user-2 intact on disk.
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

    // Empty registry: neither peer-inflight nor peer-queued has ever been persisted on disk.
    const initialDirectory: WolAccountDevice[] = [
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'peer-inflight', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-keep-1', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-keep-2', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-keep-3', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      // 5th peer waits behind MAX_CONCURRENT_PEER_OPS = 4
      { deviceId: 'peer-queued', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    const firstSync = h.service.syncOnlinePeers(initialDirectory);
    await Promise.resolve();
    await Promise.resolve();
    expect(invokedPeers).toEqual(['peer-inflight', 'peer-keep-1', 'peer-keep-2', 'peer-keep-3']);

    // Authoritative directory removes both peer-inflight (in-flight) and peer-queued (waiting for slot).
    const reducedDirectory = initialDirectory.filter(
      (d) => d.deviceId !== 'peer-inflight' && d.deviceId !== 'peer-queued',
    );
    const secondSync = h.service.syncOnlinePeers(reducedDirectory);

    // Resolve all 4 in-flight requests with valid profiles.
    for (const [id, resolve] of resolvers.entries()) {
      resolve({
        version: 1,
        interfaces: [{ mac: `A4:83:E7:12:34:0${id.slice(-1).replace(/\D/g, '1')}`, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
    }
    await Promise.all([firstSync, secondSync]);

    // peer-queued must never have been invoked; neither removed peer may exist in memory or on disk.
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

    // Transient UI reachability blip (`remoteControlEnabled: false`, `remoteControlExplicitlyDisabled: false`) MUST keep cache.
    await h.service.syncOnlinePeers([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, remoteControlExplicitlyDisabled: false, controlEnabled: true, isSelf: true },
      { deviceId: 'target-pc', online: true, platform: 'win32', remoteControlEnabled: false, remoteControlExplicitlyDisabled: false, controlEnabled: true, isSelf: false },
    ]);
    expect(h.registryStore.getDevice('global:user-1', 'target-pc')).not.toBeNull();

    // Normal offline presence MUST keep cache.
    expect(h.service.handlePeerPresenceChange({ deviceId: 'target-pc', online: false })).toEqual({ invalidated: false });
    expect(h.registryStore.getDevice('global:user-1', 'target-pc')).not.toBeNull();

    // Authenticated online-disabled presence MUST purge immediately (even before target goes offline).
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

    // Refresh #1 during EIO: complete directory omits target-pc (device removed).
    expect(
      store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac', 'target-keep'])),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });

    // Refresh #2 still during EIO: complete directory re-includes target-pc (re-registered with same ID).
    expect(
      store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac', 'target-keep', 'target-pc'])),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });

    // Disk read recovers: stale pre-removal profile MUST remain blocked and be deleted on flush.
    readError = null;
    expect(store.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(store.getDevice('global:user-1', 'target-keep')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:57');
    expect(store.flushPendingChanges()).toEqual({ persisted: true });
    expect(store.hasPendingPersistenceFailure()).toBe(false);

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-pc')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-keep')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:57');

    // Only a freshly synced profile restores wakeability for the re-registered device.
    expect(
      store.upsertDevice('global:user-1', 'target-pc', [
        { mac: 'A4:83:E7:99:88:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      ]),
    ).toBe(true);
    expect(freshReader.getDevice('global:user-1', 'target-pc')?.interfaces[0]?.mac).toBe('A4:83:E7:99:88:77');
  });

  it('returns retryable WOL_UNAVAILABLE instead of WOL_PROFILE_FORBIDDEN when a partial/stale directory omits an authorized proxy, preserving proxy cache', async () => {
    // Target side: proxy-mac is authorized locally, but target's directory snapshot is incomplete (partial/stale) and omits proxy-mac.
    const target = createWolService({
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

    // Proxy side: caches target-pc earlier; subsequent sync receiving target's [WOL_UNAVAILABLE] MUST keep the cached profile.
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

    // Seed an existing persisted profile (recently synced so cooldown would otherwise skip it).
    await h.service.syncOnlinePeers([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    expect(reRegisteredSyncCount).toBe(1);
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'target-existing')).not.toBeNull();

    // Start a first-time in-flight sync for peer-first-inflight (no prior disk record).
    const firstSync = h.service.syncOnlinePeers([
      { deviceId: 'proxy-mac', online: true, platform: 'darwin', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'target-existing', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'peer-first-inflight', online: true, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    // 1) Non-authoritative empty snapshot (e.g. unreadable directory) MUST keep existing cache.
    const nonAuthSync = h.service.syncOnlinePeers({ devices: [], authoritative: false });
    expect(freshReader.getDevice('global:user-1', 'target-existing')).not.toBeNull();

    // 2) Authoritative empty snapshot MUST purge target-existing, clear its cooldown, AND invalidate peer-first-inflight.
    const authEmptySync = h.service.syncOnlinePeers({ devices: [], authoritative: true });
    expect(freshReader.getDevice('global:user-1', 'target-existing')).toBeNull();

    // Late first-time profile reply for peer-first-inflight resolves AFTER authoritative empty directory -> must NOT write back.
    releaseInFlight({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await Promise.all([firstSync, nonAuthSync, authEmptySync]);
    expect(freshReader.getDevice('global:user-1', 'peer-first-inflight')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'target-existing')).toBeNull();

    // 3) Re-registering target-existing with same ID immediately (no clock advance) MUST re-sync fresh profile rather than skipping cooldown.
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

    // 1) First argument-free sync reads directory (#1) and hangs waiting for peer-hung-first's first profile.
    const hungSync = h.service.syncOnlinePeers();
    await Promise.resolve();
    await Promise.resolve();
    expect(directoryReadCount).toBe(1);

    // 2) Switch directory to authoritative empty list and call argument-free syncOnlinePeers() again.
    currentDirectory = [];
    await h.service.syncOnlinePeers();
    expect(directoryReadCount).toBe(2);
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-existing')).toBeNull();

    // 3) Late profile reply for peer-hung-first resolves -> must NOT write to disk.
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

    // Batch 1: 4 online devices fill all 4 shared profile slots.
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

    // Batch 2 arrives while Batch 1's 4 RPCs are still hung: adds 4 NEW devices and removes peer-removed.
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

    // Directory pruning ran immediately (peer-removed purged), while shared profile concurrency stayed capped at 4.
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-removed')).toBeNull();
    expect(inFlight).toBe(4);
    expect(maxInFlight).toBe(4);

    // Release Batch 1's 4 RPCs -> Batch 2's 4 queued RPCs now take the freed slots without ever exceeding 4.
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

  // Regression (PR #15380): on filesystems with coarse mtime granularity (e.g. Windows NTFS ~15.6ms
  // ticks), rapid atomic renameSync replacements can share identical stat.mtimeMs. Caching purely by
  // mtimeMs caused freshReader to return stale profiles/deletions on Windows CI.
  // Minimal failing input: frozen stat.mtimeMs across writer.removeDevice + writer.upsertDevice.
  // Tier: unit.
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

      // Freeze mtimeMs & ctimeMs on the reader's statSync to simulate a same-tick Windows NTFS rewrite.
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

      // Warm reader cache.
      expect(reader.getDevice('global:user-1', 'target-existing')?.interfaces[0]?.mac).toBe('A4:83:E7:12:34:56');
      expect(reader.getDevice('global:user-1', 'target-updated')?.interfaces[0]?.mac).toBe('A4:83:E7:11:11:11');

      // Writer atomically deletes target-existing and updates target-updated within the same frozen tick.
      expect(writer.removeDevice('global:user-1', 'target-existing')).toMatchObject({ removed: true, persisted: true });
      expect(
        writer.upsertDevice('global:user-1', 'target-updated', [
          { mac: 'A4:83:E7:99:88:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ]),
      ).toBe(true);

      // Reader must observe both the deletion and the updated MAC immediately despite identical mtimeMs.
      expect(reader.getDevice('global:user-1', 'target-existing')).toBeNull();
      expect(reader.getDevice('global:user-1', 'target-updated')?.interfaces[0]?.mac).toBe('A4:83:E7:99:88:77');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // Regression (PR #15380): directory-absence pruning and in-flight sync invalidation MUST stay
  // scoped to the member directory's coverage (`directoryScope`), preserving records from other
  // relays and legacy unknown-source records (`directoryScopes === undefined`), while explicit
  // removals (`forgetDevice` / online-disabled / `WOL_PROFILE_FORBIDDEN`) still revoke immediately.
  // Minimal failing input: legacy unknown-source record + in-flight relay-A sync + official prune.
  // Tier: unit.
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

    // Seed: legacy unknown-source record (no directoryScope) + dual-scope record (official + relay:A).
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

    // Start two first-time syncs under relay:aaa (dual-scope-pc is offline on relay:aaa).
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

    // Official directory refresh omitting ALL relay:aaa peers & legacy-unknown-pc:
    // - MUST NOT prune legacy-unknown-pc
    // - MUST NOT delete dual-scope-pc (still covered by relay:aaa)
    // - MUST NOT invalidate relay-a-inflight (owned by relay:aaa)
    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'legacy-unknown-pc')).not.toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'dual-scope-pc')?.directoryScopes).toEqual(['relay:aaa']);

    // Newer relay:aaa directory keeps relay-a-inflight but omits relay-a-removed-inflight and dual-scope-pc:
    // - MUST invalidate relay-a-removed-inflight's in-flight sync
    // - MUST delete dual-scope-pc (last covering scope removed)
    // - MUST STILL preserve legacy-unknown-pc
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

    // Explicit revocation (`forgetDevice`) DOES immediately delete legacy unknown-source records.
    h.service.forgetDevice('legacy-unknown-pc');
    expect(h.registryStore.getDevice('global:user-1', 'legacy-unknown-pc')).toBeNull();
  });

  // Regression (PR #15380): removing a device from directory A (even when A was its only on-disk
  // tag) MUST NOT bump global deviceGeneration and drop an in-flight profile reply for the SAME
  // device arriving from directory B; meanwhile an in-flight wake bound to directory A (even when
  // the device still has directory B on disk) MUST abort in `beforeSend` with 0 packets sent once
  // directory A removes the device, while directory B's profile and wake remain intact.
  // Minimal failing inputs: (1) target persisted under A only + in-flight B profile + A prune;
  // (2) dual-scope [A,B] target + UDP-suspended wake on A + A prune before beforeSend.
  // Tier: unit.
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

    // --- Part 1: Same device persisted ONLY under A ('relay:aaa'), B ('official') sync in flight ---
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

    // Directory A refreshes omitting same-device-ab -> deletes A's sole persisted tag on disk,
    // but MUST NOT bump global deviceGeneration so B's in-flight profile reply still lands.
    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:aaa',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'same-device-ab')).toBeNull();

    // B's in-flight profile reply succeeds -> MUST persist under 'official' (not dropped!).
    releaseBProfile({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:44:55:66', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await bSyncPromise;
    const savedFromB = h.registryStore.getDevice('global:user-1', 'same-device-ab');
    expect(savedFromB?.interfaces[0]?.mac).toBe('A4:83:E7:44:55:66');
    expect(savedFromB?.directoryScopes).toEqual(['official']);

    // --- Part 2: Dual-scope [A, B] device; wake on A suspends before UDP beforeSend; A removes it ---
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

    // While wake A is suspended pre-beforeSend, directory A removes dual-wake-target.
    // Profile remains on disk under 'official', yet wake A MUST be aborted in beforeSend!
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

    // Directory B's profile and wake for dual-wake-target remain completely intact.
    activeDirectorySnapshot = {
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer('dual-wake-target', false)],
    };
    // Advance past per-target cooldown reserved by the aborted attempt before verifying wake on B.
    h.advanceClock(11_000);
    const wakeB = await h.service.executeLocalWake('dual-wake-target', 'controller-2');
    expect(wakeB.packetsSent).toBe(1);
    expect(packetsActuallySent).toBe(1);
  });

  // Regression (PR #15380):
  // (1) Wakes admitted by a partial/stale snapshot (`pruneAuthoritative: false`) OR an unscoped
  //     snapshot (`directoryScope: undefined`) MUST still abort in `beforeSend` with 0 packets sent
  //     when an authoritative directory subsequently removes the target — even if another relay's
  //     profile still exists on disk.
  // (2) After an account switch, an exiting pre-switch wake or sync MUST NOT clear the new
  //     account's active registration for the same `deviceId` (per-request token isolation).
  // Tier: unit.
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

    // Target holds a cached profile ONLY under another relay ('relay:other'), so official prune
    // leaves the on-disk record intact.
    h.registryStore.upsertDevice('global:user-1', 'target-shared', [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:other' });

    // --- Part 1a: Partial official snapshot (`directoryScope: 'official', pruneAuthoritative: false`) ---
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

    // --- Part 1b: Truly unscoped snapshot (`directoryScope: undefined`) ---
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

    // --- Part 2a: Account switch interleaving (old wake exits AFTER new account wake registers) ---
    let resolveOldAccountDir!: (val: WolAccountDevicesResult) => void;
    nextDirectoryRead = () => new Promise<WolAccountDevicesResult>((resolve) => {
      resolveOldAccountDir = resolve;
    });
    const oldAccountWake = h.service.executeLocalWake('target-shared', 'ios-old');
    await Promise.resolve();

    // Switch to new account with same deviceId cached under 'relay:other'.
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

    // Old account's wake finishes now (rejects due to account switch) and runs its finally block.
    resolveOldAccountDir({ authoritative: true, directoryScope: 'official', devices: [selfRow, offlineTarget] });
    await expect(oldAccountWake).rejects.toThrow('[WOL_UNAVAILABLE]');

    // Official directory removes target-shared for global:user-2 -> MUST STILL invalidate newAccountWake!
    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-2', 'target-shared')?.directoryScopes).toEqual(['relay:other']);
    releaseUdpSend();
    await expect(newAccountWake).rejects.toThrow('[WOL_TARGET_UNKNOWN]');
    expect(packetsActuallySent).toBe(0);

    // --- Part 2b: Same per-request token safety for `releasePeerSync` across account switches ---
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

    // Old account's sync finishes and releases its token; must NOT wipe global:user-4's registration.
    profileResolvers[0]!({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:AA:AA:AA', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await oldSync;

    // Official directory removes target-shared for global:user-4 while newSync is still in flight.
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

    // --- Part 3: Partial official sync (`directoryScope: 'official', pruneAuthoritative: false`) ---
    // Unrelated relay removal must NOT drop it, whereas complete official removal MUST drop it.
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

    // Unrelated relay removes partial-keep -> must NOT drop partial-keep's official-sourced sync.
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

    // Complete official directory omits partial-drop -> MUST drop partial-drop's late profile reply.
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

  // Regression (PR #15380): a partial official directory sync MUST NOT consume the complete
  // official directory's in-flight dedup or 60s cooldown. Cover BOTH timings:
  // (A) partial sync already finished (untagged) -> complete official directory arrives -> stamps
  //     `'official'` -> later complete official removal deletes the record from disk;
  // (B) partial sync still in flight -> complete official directory arrives -> stamps `'official'`
  //     -> partial sync finishes late without erasing `'official'` -> later complete official
  //     removal deletes the record from disk;
  // while preserving independent other-relay scopes (e.g. `'relay:other'`).
  // Tier: unit.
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

    // Seed an independent relay-other device that must survive all official prunes.
    h.registryStore.upsertDevice('global:user-1', 'relay-other-pc', [
      { mac: 'A4:83:E7:00:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ], undefined, { directoryScope: 'relay:other' });

    // --- Timing A: partial sync finishes FIRST -> complete official arrives within 60s -> official removes ---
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

    // Immediately (0ms elapsed, well within 60s cooldown), complete official directory arrives with peer-timing-a.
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

    // Complete official directory removes peer-timing-a -> MUST delete from disk while keeping relay-other-pc.
    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-timing-a')).toBeNull();
    expect(h.registryStore.getDevice('global:user-1', 'relay-other-pc')?.directoryScopes).toEqual(['relay:other']);

    // --- Timing B: partial sync STILL IN FLIGHT -> complete official arrives -> partial finishes late -> official removes ---
    // Also seed peer-timing-b-dual with an existing independent `'relay:other'` scope to verify preservation.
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

    // Complete official directory arrives while partialB is still in flight -> MUST NOT be skipped by dedup.
    const completeB = h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOnlinePeer('peer-timing-b'), makeOnlinePeer('peer-timing-b-dual')],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(invokeCountByPeer.get('peer-timing-b')).toBe(2);
    expect(invokeCountByPeer.get('peer-timing-b-dual')).toBe(2);

    // Complete official replies resolve FIRST with NEWER MAC & subnet, stamping `'official'`.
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

    // Partial sync replies finish LATE with OLDER MAC & subnet -> MUST NOT overwrite newer MAC/subnet
    // AND MUST NOT erase `'official'` tag.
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

    // Subsequent complete official directory removes both -> peer-timing-b is deleted from disk,
    // while peer-timing-b-dual & relay-other-pc retain their independent `'relay:other'` scope.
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

    // --- Timing C: partial sync finishes -> target sleeps (offline) -> complete official confirms ---
    // --- Timing D: partial sync still in flight -> complete official confirms (offline) -> partial finishes late ---
    // --- Timing E: partial sync finishes -> complete official 2nd RPC times out -> official removes ---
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

    // Start in-flight partial sync for peer-late-after-offline-confirm (no disk record yet).
    const partialD = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'official',
      pruneAuthoritative: false,
      devices: [selfRow, makeOnlinePeer('peer-late-after-offline-confirm')],
    });
    await Promise.resolve();
    await Promise.resolve();

    // Complete official directory lists peer-offline-after-partial & peer-late-after-offline-confirm as OFFLINE,
    // and peer-timeout-complete as ONLINE (whose 2nd profile RPC fails/times out), plus relay-other-pc is absent.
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
    // Simulate 2nd profile RPC failing/timing out for peer-timeout-complete (returns invalid/null reply).
    pendingByPeer.get('peer-timeout-complete')!.shift()!(null);
    await completeCDE;

    // Existing disk records for offline and timed-out confirmed members MUST already have `'official'`.
    expect(h.registryStore.getDevice('global:user-1', 'peer-offline-after-partial')?.directoryScopes).toEqual(['official']);
    expect(h.registryStore.getDevice('global:user-1', 'peer-timeout-complete')?.directoryScopes).toEqual(['official']);

    // Late partial reply for peer-late-after-offline-confirm now lands -> MUST ALSO inherit `'official'`.
    pendingByPeer.get('peer-late-after-offline-confirm')!.shift()!(macReply('A4:83:E7:33:00:03'));
    await partialD;
    expect(h.registryStore.getDevice('global:user-1', 'peer-late-after-offline-confirm')?.directoryScopes).toEqual(['official']);

    // Complete official directory removes all three -> ALL three MUST be deleted from disk while relay-other-pc stays.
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

  // Regression (PR #15380): if a newer profile RPC from relay A wrote and was then pruned by A's
  // complete directory, an earlier still-valid in-flight profile RPC from relay B MUST NOT be
  // dropped by the stale `lastAcceptedProfileSeqByPeer` counter; it must persist B's profile.
  // Tier: unit.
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

    // 1. Relay B starts `op: 'profile'` first (rpcSeq = 1) and stays suspended in flight.
    const syncB = h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      devices: [selfRow, peerRow],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingByPeer.get('peer-a-pruned')).toHaveLength(1);

    // 2. Relay A starts `op: 'profile'` second (rpcSeq = 2) and returns first.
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

    // 3. Relay A's complete directory omits peer-a-pruned -> disk record is deleted (`removedIds`).
    await h.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-a-pruned')).toBeNull();

    // 4. Relay B's valid earlier reply now lands -> MUST persist B's profile instead of being dropped.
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

    // 5. Subsequent complete relay B directory removing peer-a-pruned cleans it up cleanly.
    await h.service.syncOnlinePeers({
      authoritative: false,
      directoryScope: 'relay:bbb',
      devices: [selfRow],
    });
    expect(h.registryStore.getDevice('global:user-1', 'peer-a-pruned')).toBeNull();
  });

  // Regression (PR #15380): if a newer profile RPC from relay A fails to persist to disk (e.g.
  // `renameSync` throws EIO), `lastAcceptedProfileSeqByPeer` MUST NOT advance so an earlier
  // still-valid in-flight relay B reply can persist after disk recovers (both empty-disk and
  // pre-existing-record cases).
  // Tier: unit.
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

    // --- Part A: empty disk when A fails with EIO ---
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

    // Disk recovers -> B's valid earlier reply must now persist on disk.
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

    // --- Part B: pre-existing older record on disk when A fails with EIO ---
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

    // Disk recovers -> B's reply must update interfaces + attach `'relay:bbb'` (not blocked by failed A).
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

  // Regression (PR #15380): a single transient `statSync EIO` while processing an earlier in-flight
  // relay B profile reply MUST NOT be mistaken for "record absent" and overwrite relay A's newer
  // on-disk NIC/subnet on the next read. Instead, the single atomic read-modify-write treats
  // `read_failed` as unknown state, preserves A's newer interfaces, and queues B's confirmed
  // directory scope so disk recovery attaches `'relay:bbb'` without clobbering A's NIC/subnet.
  // Tier: unit.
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

    // --- Part A: complete relay B reply hits a single transient statSync EIO ---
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

    // A returns first with newer NIC/subnet and persists cleanly.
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

    // Inject exactly ONE transient `statSync EIO` when B's older reply lands.
    failNextStatCount = 1;
    resolveB({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:BB:30:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await syncB;
    expect(failNextStatCount).toBe(0);

    // After disk recovers: A's newer NIC/subnet MUST remain intact AND confirmed `'relay:bbb'` is attached.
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

    // --- Part B: partial older reply (no confirmed persistScope) hits a single transient statSync EIO ---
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

  // Regression (PR #15380): when an untagged profile (saved by a partial directory sync) is on disk
  // and disk continuously returns EIO while the complete directory FIRST confirms membership and
  // NEXT removes that device, recovery + flush MUST still adopt and prune the removed device from
  // disk while preserving independent other-relay profiles.
  // Tier: unit.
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

    // 1. Seed an independent relay-other profile and save an untagged profile via partial official sync.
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

    // 2. Disk continuously returns EIO: official complete directory first confirms peer-untagged-eio
    //    as a member, then the next refresh removes it.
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

    // 3. Disk recovers and flushes -> brand-new reader MUST NOT see the removed untagged profile,
    //    while the independent `'relay:other'` profile remains intact on disk.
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

  // Regression (PR #15380): chronological replay of pending registry ops during continuous EIO:
  // (A) An untagged profile confirmed and then removed by directory A MUST NOT be resurrected by
  //     a later offline listing of the same device ID in directory B (with no profile RPC).
  // (B) If directory B already held independent ownership before A's removal, B's profile survives.
  // Tier: unit.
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

    // Save untagged record for `peer-no-resurrect` via partial sync, and seed `peer-preowned-b`
    // with pre-existing dual ownership `['official', 'relay:bbb']`.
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

    // Continuous EIO:
    // 1. Directory A (`'official'`) confirms `peer-no-resurrect` (offline) and `peer-preowned-b`.
    // 2. Directory A (`'official'`) removes BOTH.
    // 3. Directory B (`'relay:bbb'`) lists BOTH offline (no profile RPC occurs).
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

    // Disk recovers & flushes: `peer-no-resurrect` MUST be deleted (not resurrected under `'relay:bbb'`),
    // while `peer-preowned-b` (which already belonged to `'relay:bbb'` before A's removal) survives.
    continuousReadEio = false;
    expect(h.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-no-resurrect')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-preowned-b')).toMatchObject({
      directoryScopes: ['relay:bbb'],
      interfaces: [{ mac: 'A4:83:E7:66:00:02', broadcastAddress: '10.0.6.255', subnetCidr: '10.0.6.0/24' }],
    });
  });

  // Regression (PR #15380): an invalidated pending scope attachment queued during `statSync EIO`
  // MUST NOT evict unrelated older scopes (e.g. `'official'`) when a device is already at the
  // 16-scope cap; the cap is enforced only AFTER queued attachments and subsequent prunes settle.
  // Tier: unit.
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

    // Seed 16 scopes with `'official'` as the oldest entry plus 15 self-hosted relays.
    const selfHostedScopes = Array.from({ length: 15 }, (_, idx) => `relay:r${String(idx + 1).padStart(2, '0')}`);
    const initial16Scopes = ['official', ...selfHostedScopes];
    h.registryStore.upsertDevice('global:user-1', 'peer-16-scopes', [
      { mac: 'A4:83:E7:77:00:01', broadcastAddress: '10.0.7.255', subnetCidr: '10.0.7.0/24' },
    ], undefined, { directoryScope: 'official' });
    for (const s of selfHostedScopes) {
      h.registryStore.attachDirectoryScope('global:user-1', 'peer-16-scopes', s);
    }
    expect(h.registryStore.getDevice('global:user-1', 'peer-16-scopes')?.directoryScopes).toEqual(initial16Scopes);

    // 1. Start earlier self-hosted `'relay:temp'` sync (rpcSeq = 1) and later `'official'` sync (rpcSeq = 2).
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

    // 2. Newer `'official'` returns first -> advances accepted seq so `'relay:temp'` takes the preserve/attach path.
    resolveOfficial({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '10.0.7.255', subnetCidr: '10.0.7.0/24' }],
      remotePowerEnabled: false,
    });
    await syncOfficial;
    expect(h.registryStore.getDevice('global:user-1', 'peer-16-scopes')?.directoryScopes).toEqual(initial16Scopes);

    // 3. During `statSync EIO`, `'relay:temp'` reply arrives (queues attach_scope), then `'relay:temp'`
    //    removes the device before disk recovers.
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

    // 4. Disk recovers & flushes -> original 16 scopes (including oldest `'official'`) MUST stay untouched.
    readEio = false;
    expect(h.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-16-scopes')).toMatchObject({
      directoryScopes: initial16Scopes,
      interfaces: [{ mac: 'A4:83:E7:77:00:02', broadcastAddress: '10.0.7.255', subnetCidr: '10.0.7.0/24' }],
    });

    // 5. Removing all 15 self-hosted relay scopes leaves `'official'` intact on disk.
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

  // Regression (PR #15380): dual-handle write failure recovery MUST replay only the exact adopt /
  // prune targets computed from the clean disk read (re-checking record preconditions on recovery)
  // rather than a stale full-directory allowlist, so a new device later persisted by handle B is
  // never deleted when handle A flushes after `renameSync EIO`.
  // Tier: unit.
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

    // --- Part A: Handle A only needs to adopt `'official'` on existing untagged peer; rename fails;
    //             Handle B writes a brand-new `'official'` peer; Handle A recovers & flushes. ---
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

    // Handle B persists a brand-new device under `'official'` while Handle A's write is pending.
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-new-by-b',
        [{ mac: 'A4:83:E7:88:00:02', broadcastAddress: '10.0.8.255', subnetCidr: '10.0.8.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    // Handle A recovers & flushes -> original peer finishes adopting `'official'` AND Handle B's new peer survives.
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

    // --- Part B: Handle A computes both adopt + prune targets; rename fails; Handle B concurrently
    //             tags the untagged peer with `'relay:other'` and writes another new `'official'` peer. ---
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

    // Before Handle A recovers, Handle B claims `peer-b-tagged` under `'relay:other'` and saves `peer-new-by-b-2`.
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

  // Regression (PR #15380): during consecutive `renameSync EIO` write failures at the 16-scope cap,
  // `pruneUnregisteredDevices` MUST compute adopt/prune targets against the uncapped pending-op
  // replay so an older scope (`'official'`) temporarily pushed past 16 by a pending `attach_scope`
  // (`'relay:temp'`) is still pruned when its directory removes the device, rather than reappearing
  // once `'relay:temp'` is later pruned and flushed.
  // Tier: unit.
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

    // Consecutive `renameSync EIO`:
    // 1. Attach `'relay:temp'` (temporarily pushes `'official'` past the 16-scope cap).
    // 2. `'official'` complete directory removes the device.
    // 3. `'relay:temp'` complete directory also removes the device.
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

    // Disk recovers & flushes -> independent reader MUST see ONLY the 15 remaining valid scopes
    // (neither `'official'` nor `'relay:temp'` may reappear).
    failRenameWithEio = false;
    expect(store.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-16-write-eio')).toMatchObject({
      directoryScopes: other15Scopes,
      interfaces: [{ mac: 'A4:83:E7:99:00:01', broadcastAddress: '10.0.9.255', subnetCidr: '10.0.9.0/24' }],
    });
  });

  // Regression (PR #15380): when handle A queues an `attach_scope` that fails with `renameSync EIO`,
  // handle B deletes that device (with other devices remaining in the account), and handle A then
  // observes a complete directory omitting that device, handle A MUST cancel its earlier pending
  // `attach_scope` directly so re-registering the same device ID via handle B under `'relay:b'`
  // does NOT resurrect `'official'` on recovery—and independently re-acquiring `'official'` via
  // handle B is NOT wrongly pruned either.
  // Tier: unit.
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

    // --- Part A: exact dual-handle delete -> official omit -> re-register under `'relay:b'` -> prune `'relay:b'` ---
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

    // Handle B removes `peer-reborn` while `peer-keep` stays in the account.
    expect(handleB.removeDevice('global:user-1', 'peer-reborn')).toEqual({ removed: true, persisted: true });

    // Handle A receives complete `'official'` directory omitting `peer-reborn` -> cancels stale pending attach.
    handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac', 'peer-keep']), 'official', {
      tagRegisteredMembers: true,
    });

    // Handle B re-registers `peer-reborn` under `'relay:b'`.
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-reborn',
        [{ mac: 'A4:83:E7:AA:00:02', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
        undefined,
        { directoryScope: 'relay:b' },
      ),
    ).toBe(true);

    // Handle A recovers & flushes -> independent reader MUST see ONLY `'relay:b'` (no resurrected `'official'`).
    failRenameOnA = false;
    expect(handleA.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader1 = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader1.getDevice('global:user-1', 'peer-reborn')).toMatchObject({
      directoryScopes: ['relay:b'],
      interfaces: [{ mac: 'A4:83:E7:AA:00:02', broadcastAddress: '10.0.10.255', subnetCidr: '10.0.10.0/24' }],
    });

    // Pruning `'relay:b'` removes the record completely from disk.
    expect(
      handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:b', {
        tagRegisteredMembers: true,
      }),
    ).toMatchObject({ removedIds: ['peer-reborn'], persisted: true });
    expect(freshReader1.getDevice('global:user-1', 'peer-reborn')).toBeNull();

    // --- Part B: Handle A still has another pending op (forces actual disk flush on recovery) AND
    //             Handle B independently re-acquires `'official'` on one of the re-registered devices ---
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

    // Handle B deletes both devices; Handle A then sees complete `'official'` omitting both (still rename EIO).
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

    // Handle B re-registers `peer-reborn-2` under `'relay:b'` AND independently registers `peer-reborn-official` under `'official'`.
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

    // Pruning `'relay:b'` removes `peer-reborn-2` completely while `peer-reborn-official` stays intact.
    expect(
      handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:b', {
        tagRegisteredMembers: true,
      }),
    ).toMatchObject({ removedIds: ['peer-reborn-2'], persisted: true });
    expect(freshReader2.getDevice('global:user-1', 'peer-reborn-2')).toBeNull();
    expect(freshReader2.getDevice('global:user-1', 'peer-reborn-official')?.directoryScopes).toEqual(['official']);
  });

  // Regression (PR #15380): when an untagged profile on disk is tagged under `'official'` (either
  // via complete-directory adoption OR direct `attachDirectoryScope`) and then omitted TWICE in a
  // row by `'official'` while `renameSync EIO` persists, the 2nd omission MUST NOT cancel the
  // prerequisite queued adoption/attachment while the untagged record still sits on disk. After
  // recovery and flush, an independent reader MUST observe `null` for both paths.
  // Tier: unit.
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

    // Seed two untagged profiles (one for complete-directory adoption, one for direct attach)
    // plus an independent `'relay:other'` profile that must survive.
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

    // Path 1: complete-directory adoption (`tagRegisteredMembers: true`), then TWO consecutive omissions.
    expect(
      store.pruneUnregisteredDevices(
        'global:user-1',
        new Set(['proxy-mac', 'peer-adopted-double-omit']),
        'official',
        { tagRegisteredMembers: true },
      ).persisted,
    ).toBe(false);

    // Path 2: direct `attachDirectoryScope`, then TWO consecutive omissions.
    expect(store.attachDirectoryScope('global:user-1', 'peer-attached-double-omit', 'official')).toBe(false);

    // 1st omission of both devices by `'official'` -> in-process reads immediately return `null`.
    const firstOmit = store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
      tagRegisteredMembers: true,
    });
    expect(firstOmit.persisted).toBe(false);
    expect(firstOmit.removedIds.sort()).toEqual(['peer-adopted-double-omit', 'peer-attached-double-omit']);
    expect(store.getDevice('global:user-1', 'peer-adopted-double-omit')).toBeNull();
    expect(store.getDevice('global:user-1', 'peer-attached-double-omit')).toBeNull();

    // 2nd consecutive omission of both devices by `'official'` (still `renameSync EIO`).
    const secondOmit = store.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
      tagRegisteredMembers: true,
    });
    expect(secondOmit.persisted).toBe(false);
    expect(store.getDevice('global:user-1', 'peer-adopted-double-omit')).toBeNull();
    expect(store.getDevice('global:user-1', 'peer-attached-double-omit')).toBeNull();

    // Disk recovers & flushes -> independent reader MUST observe `null` for BOTH devices while keeping `'relay:other'`.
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

  // Regression (PR #15380): origin-pinned `prune_scope_targets` MUST only remove the specific
  // unpersisted attachment (`matchOrigin: opId`) that triggered it—preserving an independent
  // `'official'` scope later persisted by handle B (`origin: 'disk'`) while still pruning or
  // deleting records that remained untagged on disk.
  // Tier: unit.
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

    // Seed three untagged records on disk:
    // - `peer-b-new-official`: handle B will later independently attach `'official'`
    // - `peer-untagged-dual`: stays untagged on disk, handle A attaches `'official'` + `'relay:b'` then omits `'official'`
    // - `peer-untagged-solo`: stays untagged on disk, handle A attaches `'official'` then omits `'official'`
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

    // Handle A hits continuous `renameSync EIO`: attaches `'official'` + `'relay:b'` (or `'official'` alone),
    // then `'official'` omits all three.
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

    // After handle A's omission, handle B independently attaches `'official'` to `peer-b-new-official`.
    expect(handleB.attachDirectoryScope('global:user-1', 'peer-b-new-official', 'official')).toBe(true);
    const readerBeforeRecovery = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerBeforeRecovery.getDevice('global:user-1', 'peer-b-new-official')?.directoryScopes).toEqual([
      'official',
    ]);

    // Handle A recovers & flushes:
    // - `peer-b-new-official` MUST keep handle B's `'official'` AND handle A's `'relay:b'`
    // - `peer-untagged-dual` MUST keep ONLY `'relay:b'`
    // - `peer-untagged-solo` MUST be deleted (`null`)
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

  // Regression (PR #15380): append-only ordered replay MUST preserve inter-op dependencies during
  // continuous `renameSync EIO`: `['official']` -> attach `'relay:temp'` -> prune `'official'` ->
  // attach `'relay:survivor'` -> prune `'relay:temp'` -> recover & flush MUST retain `'relay:survivor'`
  // (never retroactively deleting `'relay:temp'` so `'official'` prune deletes the record prematurely).
  // Tier: unit.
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

  // Regression (PR #15380): clean-read pending `attach_scope`, `adopt_untagged_targets`, and
  // `prune_scope_targets` MUST bind to the observed record version fingerprint (`updatedAt` +
  // `interfaces`). When handle B deletes the old record and re-registers the same device ID with
  // a different NIC as an untagged record before handle A recovers from `renameSync EIO`, handle
  // A's flush MUST preserve handle B's new untagged record while still deleting unmodified
  // original untagged records.
  // Tier: unit.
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

    // Seed:
    // 1. `peer-reborn-from-relay`: starts with `['relay:other']` and old NIC
    // 2. `peer-orig-untagged-reborn`: starts untagged with old NIC (will be replaced by handle B)
    // 3. `peer-orig-untagged-pruned`: starts untagged with old NIC (stays untouched -> must be deleted)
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

    // Handle A hits continuous `renameSync EIO`: temporarily attaches `'official'` to all three,
    // then receives complete `'official'` omitting all three.
    failRenameOnA = true;
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-reborn-from-relay', 'official')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-orig-untagged-reborn', 'official')).toBe(false);
    expect(handleA.attachDirectoryScope('global:user-1', 'peer-orig-untagged-pruned', 'official')).toBe(false);
    expect(
      handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }).persisted,
    ).toBe(false);

    // Handle B deletes old records for `peer-reborn-from-relay` and `peer-orig-untagged-reborn`,
    // and re-registers both with the SAME device IDs, NEW NICs, and NO directoryScopes (untagged).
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

    // Independent reader BEFORE handle A flush confirms both new untagged records are on disk.
    const readerBeforeFlush = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerBeforeFlush.getDevice('global:user-1', 'peer-reborn-from-relay')).toMatchObject({
      interfaces: [{ mac: 'A4:83:E7:EE:00:02', broadcastAddress: '10.0.15.255', subnetCidr: '10.0.15.0/24' }],
    });
    expect(readerBeforeFlush.getDevice('global:user-1', 'peer-reborn-from-relay')?.directoryScopes).toBeUndefined();
    expect(readerBeforeFlush.getDevice('global:user-1', 'peer-orig-untagged-reborn')).toMatchObject({
      interfaces: [{ mac: 'A4:83:E7:EE:00:99', broadcastAddress: '10.0.15.255', subnetCidr: '10.0.15.0/24' }],
    });

    // Handle A recovers & flushes -> both handle B re-registered records MUST survive intact,
    // while the unmodified original untagged record (`peer-orig-untagged-pruned`) IS deleted.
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

  // Regression (PR #15380): normal in-place profile refreshes (another relay updating NIC/subnet or
  // a >5-minute `updatedAt` refresh with identical NIC) MUST preserve `registrationId` so pending
  // authoritative directory prunes still take effect on recovery (deleting single-scope records and
  // stripping `'official'` while keeping `'relay:other'` on multi-scope records), whereas deleting
  // and re-registering the same device ID mints a fresh `registrationId` and survives recovery.
  // Tier: unit.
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

    // Seed three `'official'`-only records:
    // 1. `peer-refresh-multi`: handle B will refresh NIC under `'relay:other'` (in-place upsert)
    // 2. `peer-refresh-ts`: handle B will refresh same NIC >5 min later (updates `updatedAt` in-place)
    // 3. `peer-reregistered`: handle B will delete and re-register same device ID (new `registrationId`)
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

    // Handle A receives complete `'official'` omitting all three, but `renameSync` fails with EIO.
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

    // Handle B performs:
    // 1. In-place NIC update via `'relay:other'` on `peer-refresh-multi` (inherits `'official'`, keeps registrationId)
    // 2. In-place >5-minute `updatedAt` refresh with identical NIC on `peer-refresh-ts` (keeps registrationId)
    // 3. Delete + re-register on `peer-reregistered` (mints a brand-new registrationId)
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

    // Handle A recovers & flushes -> independent reader MUST see:
    // - `peer-refresh-multi`: ONLY `['relay:other']` with handle B's updated NIC (`'official'` stripped)
    // - `peer-refresh-ts`: `null` (single-scope `'official'` pruned despite >5 min `updatedAt` refresh)
    // - `peer-reregistered`: preserved intact (fresh registrationId from delete + re-register)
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

  // Regression (PR #15380): per-scope grant instance tokens (`scopeVersions`) distinguish an
  // inherited `'official'` scope from an `'official'` scope that another handle removed and later
  // re-acquired on the SAME `registrationId`.
  // Coverage gap: previous tests contrasted delete+re-register (new `registrationId`) against
  // in-place refresh, but not removing and re-acquiring `'official'` while `registrationId` stayed
  // constant on a multi-scope record (`['official', 'relay:other']`).
  // Minimal failing input: Handle A sees `['official', 'relay:other']` and hits `renameSync EIO`
  // while pruning `'official'`; Handle B prunes `'official'` and re-acquires `'official'` via
  // normal upsert on device 1 while refreshing device 2 via `'relay:other'` (inheriting `'official'`).
  // Tier: unit.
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

    // Seed both devices with `['official', 'relay:other']`.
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

    // Handle A receives complete `'official'` omitting both, hitting `renameSync EIO`.
    failRenameOnA = true;
    const pruneRes = handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
      tagRegisteredMembers: true,
    });
    expect(pruneRes.persisted).toBe(false);
    expect(pruneRes.prunedScopeIds?.sort()).toEqual([
      'peer-inherited-official',
      'peer-reacquired-official',
    ]);

    // Handle B:
    // 1. Removes `'official'` from `peer-reacquired-official` (keeping `['relay:other']` and the
    //    same `registrationId`), then re-acquires `'official'` via normal sync with a new NIC.
    // 2. Refreshes `peer-inherited-official` via `'relay:other'` (inheriting the old `'official'`).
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

    // Handle A recovers & flushes -> independent reader MUST see:
    // - `peer-reacquired-official`: BOTH `['relay:other', 'official']` preserved
    // - `peer-inherited-official`: ONLY `['relay:other']` (`'official'` stripped)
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

  // Regression (PR #15380): when a handle reads old records, then hits `statSync EIO` while
  // receiving an authoritative directory omission, recovery `reconcile_scope` MUST only prune
  // verified pre-failure registrations and scope grants—never deleting a brand-new registration
  // created by another handle under the same device ID during the outage.
  // Coverage gap: prior `statSync EIO` tests ran single-handle without another handle deleting
  // and re-registering an `'official'`-only record under the same ID before flush recovery.
  // Minimal failing input: Handle A reads old `['official']` records, then hits `statSync EIO`
  // on `pruneUnregisteredDevices`; Handle B deletes & re-creates `peer-reborn-official` (`['official']`)
  // and re-acquires `'official'` on `peer-reacquired-stat-eio` while leaving `peer-stale-official`
  // untouched; Handle A recovers and flushes.
  // Tier: unit.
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

    // Seed three pre-outage records via Handle B, then warm Handle A's cache by reading them.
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

    // Handle A observes the pre-outage records cleanly before `statSync EIO`.
    expect(handleA.getDevice('global:user-1', 'peer-reborn-official')?.directoryScopes).toEqual(['official']);
    expect(handleA.getDevice('global:user-1', 'peer-stale-official')?.directoryScopes).toEqual(['official']);
    expect(handleA.getDevice('global:user-1', 'peer-reacquired-stat-eio')?.directoryScopes).toEqual([
      'official',
      'relay:other',
    ]);

    // Handle A receives complete `'official'` omitting all three while `statSync` throws EIO.
    failStatOnA = true;
    expect(
      handleA.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });

    // Handle B:
    // 1. Deletes `peer-reborn-official` and creates a brand-new `'official'`-only record with same ID.
    // 2. Prunes & re-acquires `'official'` on `peer-reacquired-stat-eio`.
    // 3. Leaves `peer-stale-official` untouched.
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

    // Handle A recovers & flushes -> independent reader MUST see:
    // - `peer-reborn-official`: preserved intact with Handle B's brand-new `'official'` record
    // - `peer-reacquired-stat-eio`: preserved with BOTH `['relay:other', 'official']`
    // - `peer-stale-official`: deleted (`null`)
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

  // Regression (PR #15380): cold-start `statSync EIO` or `readFileSync EIO` (even when another
  // handle concurrently writes an unrelated relay device) MUST NOT drop an authoritative directory
  // omission when the same device ID later re-enters the directory while still offline. On recovery,
  // independent disk reads and the production `syncOnlinePeers` + `handleRemoteRequest(wake)` entry
  // MUST reject with `WOL_TARGET_UNKNOWN` and deliver ZERO UDP packets with the stale MAC.
  // Coverage gap: prior cold-start read-failure tests only covered `readFileSync EIO` with an
  // unmodified file signature, not `statSync EIO` or `readFileSync EIO` with an unrelated relay
  // write, and did not verify `handleRemoteRequest(wake)` does not emit a stale UDP packet.
  // Minimal failing input: pre-seed an `'official'` target record; cold-start proxy hits
  // `statSync EIO` (Part A) or `readFileSync EIO` + unrelated `'relay:other'` write (Part B),
  // receives complete `'official'` omitting target then re-listing target offline, recovers, syncs,
  // and receives `op: 'wake'`.
  // Tier: unit.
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

    // --- Part A: cold-start `statSync EIO` (no concurrent disk writes) ---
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

    // Omit target, then re-list same ID offline while `statSync EIO` persists.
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

    // Disk recovers -> sync flushes & marks unverified `'official'` grant on disk so neither
    // handle A nor any restarted handle may wake the stale MAC (zero UDP packets delivered).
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

    // --- Part B: cold-start `readFileSync EIO` while Handle B writes unrelated `'relay:other'` device ---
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

    // Omit target during `readFileSync EIO`.
    await serviceB.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    }, { force: true });

    // Another handle writes an unrelated device under `'relay:other'`, changing the file signature.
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

    // Same ID re-enters `'official'` offline while `readFileSync EIO` still persists.
    await serviceB.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOfflineTarget('target-cold-read')],
    }, { force: true });

    // Disk recovers -> sync flushes & marks unverified `'official'` grant on disk;
    // unrelated relay device survives, and handle B wake delivers zero UDP packets.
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

  // Regression (PR #15380): when a warm-cache handle (`cachedData` contains X) encounters
  // `readFileSync EIO` after another handle already persisted Y, and `statSync` confirms the file
  // signature is identical at failure and recovery time, recovery MUST prune BOTH X and Y so Y's
  // stale MAC is deleted on disk and cannot be woken.
  // Coverage gap: prior recovery logic restricted `observedFileSignature === diskFileSignature` to
  // `knownRecords === null`, skipping Y when the handle held an older cache containing only X.
  // Minimal failing input: Handle A caches X; Handle B writes Y (`'official'`); Handle A can stat
  // but fails `readFileSync` with EIO on directory omitting X and Y; Handle A recovers with the
  // same file signature and flushes.
  // Tier: unit.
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

    // Warm Handle A's cache with ONLY `peer-cached-x`.
    expect(hA.registryStore.getDevice('global:user-1', 'peer-cached-x')?.directoryScopes).toEqual(['official']);

    // Handle B persists `peer-added-y` before Handle A's directory omission.
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-added-y',
        [{ mac: 'A4:83:E7:BB:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    // Handle A can stat the updated file (capturing its new signature) but fails `readFileSync`
    // while processing an authoritative `'official'` directory omitting BOTH X and Y.
    failReadOnA = true;
    expect(
      hA.registryStore.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official', {
        tagRegisteredMembers: true,
      }),
    ).toEqual({ removedIds: [], persisted: false, errorCode: 'EIO' });

    // Recovery with unchanged file signature MUST delete BOTH X and Y.
    failReadOnA = false;
    expect(hA.registryStore.flushPendingChanges()).toEqual({ persisted: true });

    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-cached-x')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-added-y')).toBeNull();

    // Production wake entry for Y MUST reject with `WOL_TARGET_UNKNOWN` and emit zero UDP packets.
    await expect(
      hA.service.handleRemoteRequest(
        { op: 'wake', targetDeviceId: 'peer-added-y' },
        'phone-1',
        { controllerPlatform: 'ios', isMobileController: true },
      ),
    ).rejects.toThrow(/\[WOL_TARGET_UNKNOWN\]/);
    expect(hA.sentPackets).toHaveLength(0);
  });

  // Regression (PR #15380): cold-start `statSync EIO` and `readFileSync EIO` recovery MUST NOT
  // delete a brand-new `'official'` registration or strip a re-acquired `'official'` scope written
  // by another handle during the outage.
  // Coverage gap: prior cold-start tests only checked omitting a pre-existing untouched record, not
  // another handle deleting+re-creating an `'official'`-only record or re-acquiring `'official'`
  // while the cold-start handle had no pre-failure cache baseline.
  // Minimal failing input: cold-start Handle A hits `statSync EIO` (Part A) or `readFileSync EIO`
  // (Part B) on `'official'` omission; Handle B deletes+re-creates `peer-cold-reborn` (`'official'`)
  // with new MAC and prunes+re-acquires `'official'` on `peer-cold-reacquired` (`['official',
  // 'relay:other']`); Handle A recovers and syncs offline members; independent reader verifies both.
  // Tier: unit.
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

      // Seed initial pre-outage records.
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

      // Cold-start Handle A receives complete `'official'` omitting both while EIO is active.
      await serviceA.syncOnlinePeers({
        authoritative: true,
        directoryScope: 'official',
        devices: [selfRow],
      }, { force: true });

      // Handle B deletes & re-registers `peer-cold-reborn` (`'official'` only) with new MAC,
      // and removes+re-acquires `'official'` on `peer-cold-reacquired`.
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

      // Independent reader confirms Handle B's new records are on disk before Handle A recovers.
      const preRecoveryReader = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(preRecoveryReader.getDevice('global:user-1', 'peer-cold-reborn')).toMatchObject({
        directoryScopes: ['official'],
        interfaces: [{ mac: 'A4:83:E7:AA:99:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      });

      // Handle A recovers and syncs complete `'official'` including both offline devices.
      injectEio = false;
      await serviceA.syncOnlinePeers({
        authoritative: true,
        directoryScope: 'official',
        devices: [selfRow, makeOffline('peer-cold-reborn'), makeOffline('peer-cold-reacquired')],
      }, { force: true });

      // Independent reader MUST still see BOTH Handle B's new `'official'` registration AND
      // re-acquired `'official'` scope intact on disk.
      const postRecoveryReader = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(postRecoveryReader.getDevice('global:user-1', 'peer-cold-reborn')).toMatchObject({
        directoryScopes: ['official'],
        interfaces: [{ mac: 'A4:83:E7:AA:99:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      });
      expect(postRecoveryReader.getDevice('global:user-1', 'peer-cold-reacquired')).toMatchObject({
        directoryScopes: ['relay:other', 'official'],
        interfaces: [{ mac: 'A4:83:E7:AA:99:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      });
      // And Handle A (and any sibling/restarted handle) keeps independent valid `'relay:other'`
      // verified on `peer-cold-reacquired` while suspending unverified `'official'`.
      const reacquiredOnA = registryA.getDevice('global:user-1', 'peer-cold-reacquired');
      expect(getVerifiedWolDirectoryScopes(reacquiredOnA!)).toEqual(['relay:other']);
      expect(isWolRecordWakeable(reacquiredOnA)).toBe(true);
    }
  });

  // Regression (PR #15380): when a warm-cache handle (cached only X) encounters `readFileSync EIO`
  // after Handle B already wrote Y (`'official'`) and Y-multi (`['official', 'relay:other']`), and
  // Handle B then writes an unrelated `'relay:other'` device (changing the file signature) while Y
  // re-enters `'official'` offline, recovery MUST delete verified X on disk, quarantine unverified
  // `'official'` on Y/Y-multi in Handle A (zero UDP packets on wake for Y, while keeping independent
  // `'relay:other'` usable on Y-multi), and lift quarantine once fresh profile data arrives.
  // Coverage gap: prior warm-cache `readFileSync EIO` test assumed an unmodified file signature and
  // did not cover an unrelated write changing the file signature followed by offline re-listing.
  // Minimal failing input: A caches X; B writes Y & Y-multi; A hits `readFileSync EIO` omitting all;
  // B writes unrelated `other-relay-pc` (`'relay:other'`); Y & Y-multi re-enter `'official'` offline;
  // A recovers, syncs, and receives `op: 'wake'` for Y.
  // Tier: unit.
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

    // Warm Handle A's cache with ONLY `peer-warm-x`.
    expect(hA.registryStore.getDevice('global:user-1', 'peer-warm-x')?.directoryScopes).toEqual(['official']);

    // Handle B writes Y (`'official'`) and Y-multi (`['official', 'relay:other']`) BEFORE outage.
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

    // Handle A hits `readFileSync EIO` on complete `'official'` omitting X, Y, and Y-multi.
    failReadOnA = true;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    }, { force: true });

    // Handle B writes an unrelated `'relay:other'` device, changing the whole file signature.
    expect(
      handleB.upsertDevice(
        'global:user-1',
        'peer-unrelated-relay',
        [{ mac: 'A4:83:E7:77:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:other' },
      ),
    ).toBe(true);

    // Still during `readFileSync EIO`, Y and Y-multi re-enter `'official'` offline.
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-warm-y'), makeOffline('peer-warm-y-multi')],
    }, { force: true });

    // Handle A recovers and syncs offline Y & Y-multi.
    failReadOnA = false;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-warm-y'), makeOffline('peer-warm-y-multi')],
    }, { force: true });

    // Verified old X is deleted on disk; unrelated relay device survives on disk.
    const freshReader = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(freshReader.getDevice('global:user-1', 'peer-warm-x')).toBeNull();
    expect(freshReader.getDevice('global:user-1', 'peer-unrelated-relay')).toMatchObject({
      directoryScopes: ['relay:other'],
      interfaces: [{ mac: 'A4:83:E7:77:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });

    // Unverified `'official'` on Y is persisted on disk -> wake rejects with WOL_TARGET_UNKNOWN
    // and delivers ZERO UDP packets with stale MAC (both in Handle A and across a proxy restart!).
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

    // Independent valid `'relay:other'` on Y-multi remains verified and wakeable while `'official'` is unverified.
    const warmYMultiRec = hA.registryStore.getDevice('global:user-1', 'peer-warm-y-multi');
    expect(warmYMultiRec).toMatchObject({
      directoryScopes: ['official', 'relay:other'],
      unverifiedDirectoryScopes: ['official'],
      interfaces: [{ mac: 'A4:83:E7:77:00:03', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
    });
    expect(getVerifiedWolDirectoryScopes(warmYMultiRec!)).toEqual(['relay:other']);
    expect(isWolRecordWakeable(warmYMultiRec)).toBe(true);

    // Rebuild a brand-new proxy (simulating proxy restart after offline re-listing):
    // authoritative directory still lists offline Y, yet restarted proxy MUST still refuse to
    // wake Y (0 UDP packets) and exclude Y from `probe`, while Y-multi remains wakeable via
    // independent `'relay:other'`.
    const restartedSentPackets: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const restartedRegistry = createWolRegistryStore({ getUserDataDir: () => tempDir });
    const restartedService = createWolService({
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

    // Y-multi CAN still be woken via its independent valid `'relay:other'` scope after restart.
    const multiWakeReply = await restartedService.handleRemoteRequest(
      { op: 'wake', targetDeviceId: 'peer-warm-y-multi' },
      'phone-1',
      { controllerPlatform: 'ios', isMobileController: true },
    ) as { packetsSent: number };
    expect(multiWakeReply.packetsSent).toBe(1);
    expect(restartedSentPackets).toHaveLength(1);

    // Once fresh `'official'` profile data arrives for Y (even with the same MAC within <5 min),
    // `unverifiedDirectoryScopes` clears on disk and a subsequent restart can wake Y cleanly.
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

  // Regression (PR #15380): a changed `registrationId` relative to Handle A's stale cache proves
  // only that Handle B re-registered AFTER Handle A's cache read—NOT whether Handle B re-registered
  // BEFORE or AFTER Handle A's `read_failed` directory omission. In BOTH orderings, recovery MUST
  // preserve the on-disk record while persisting `unverifiedDirectoryScopes: ['official']` (zero
  // wake UDP packets even after proxy restart) until same-scope `'official'` profile confirmation
  // arrives.
  // Coverage gap: prior warm-cache `statSync EIO` test left a changed `registrationId` completely
  // unquarantined, allowing a re-registration that occurred BEFORE the omission to be woken with
  // its stale MAC after offline re-listing.
  // Minimal failing input: Handle A caches `peer-rereg-before` and `peer-rereg-after` (`reg1`,
  // `'official'`); Handle B re-registers `peer-rereg-before` BEFORE A's `statSync EIO` omission
  // and re-registers `peer-rereg-after` AFTER A's `statSync EIO` omission; both re-enter offline;
  // A recovers and restarts.
  // Tier: unit.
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

    // 1. Handle A caches both initial registrations (`reg1`).
    expect(hA.registryStore.getDevice('global:user-1', 'peer-rereg-before')?.directoryScopes).toEqual(['official']);
    expect(hA.registryStore.getDevice('global:user-1', 'peer-rereg-after')?.directoryScopes).toEqual(['official']);

    // 2. BEFORE Handle A's omission: Handle B deletes and re-registers `peer-rereg-before` (`reg2`).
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

    // 3. Handle A hits `statSync EIO` while receiving authoritative `'official'` omitting both.
    failStatOnA = true;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow],
    }, { force: true });

    // 4. AFTER Handle A's omission: Handle B deletes and re-registers `peer-rereg-after` (`reg3`).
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

    // Both re-enter `'official'` offline while `statSync EIO` still persists.
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-rereg-before'), makeOffline('peer-rereg-after')],
    }, { force: true });

    // 5. Handle A recovers and syncs offline directory.
    failStatOnA = false;
    await hA.service.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makeOffline('peer-rereg-before'), makeOffline('peer-rereg-after')],
    }, { force: true });

    // Both disk records MUST be preserved (never deleted) AND persisted with
    // `unverifiedDirectoryScopes: ['official']` so neither A nor a restarted proxy sends any UDP
    // packet until fresh same-scope `'official'` profile data confirms them.
    const restartedPackets: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const restartedRegistry = createWolRegistryStore({ getUserDataDir: () => tempDir });
    const restartedService = createWolService({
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

    // Fresh same-scope `'official'` profile confirmation clears `unverifiedDirectoryScopes` and restores wake.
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

  // Regression (PR #15380): an older superseded `preserveExistingInterfaces` profile reply queued
  // as `attach_scope` during `read_failed` on Handle A MUST NOT clear a newer
  // `unverifiedDirectoryScopes` isolation persisted by Handle B when Handle A replays on recovery.
  // Only a genuinely new non-superseded same-scope profile update clears `unverifiedDirectoryScopes`.
  // Coverage gap: prior tests did not interleave a `read_failed` `attach_scope` on Handle A with
  // Handle B persisting `unverifiedDirectoryScopes` before Handle A flushed.
  // Minimal failing input: seed `peer-ooo-unverified` (`'official'`); Handle A queues
  // `preserveExistingInterfaces: true` (`'official'`) during `statSync EIO`; Handle B omits
  // `peer-ooo-unverified` during cold-start `statSync EIO` and flushes `unverifiedDirectoryScopes`;
  // Handle A recovers & flushes -> wake MUST still reject with `WOL_TARGET_UNKNOWN` and 0 packets.
  // Tier: unit.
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

    // 1. Handle A encounters `statSync EIO` while processing a superseded (`preserveExistingInterfaces`)
    //    `'official'` profile reply, queueing an unpersisted `attach_scope('official')`.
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

    // 2. Handle B later processes an `'official'` omission (cold-start `statSync EIO` -> recovery)
    //    and persists `unverifiedDirectoryScopes: ['official']` on disk.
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

    // 3. Handle A recovers and flushes its older queued `attach_scope('official')`, and also
    //    processes a clean-read superseded `preserveExistingInterfaces: true` call: NEITHER may
    //    clear Handle B's newer `unverifiedDirectoryScopes: ['official']`.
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

    // 4. Only a genuine fresh non-superseded `'official'` profile reply restores wakeability.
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

  // Regression (PR #15380): when Handle B's authoritative `'official'` directory actually REMOVES
  // `'official'` from a multi-scope record (`['official', 'relay:other']` -> `['relay:other']`,
  // same `registrationId`), a deferred `attach_scope('official')` queued earlier by Handle A
  // (either during `read_failed` or clean-read `renameSync EIO`) MUST NOT re-attach `'official'`
  // as verified on recovery. Once the independent `'relay:other'` scope is also removed, the old
  // record MUST NOT remain wakeable (0 UDP packets).
  // Coverage gap: prior tests verified `attach_scope` not clearing `unverifiedDirectoryScopes` when
  // `'official'` stayed on disk, but not when `'official'` was actually pruned off a surviving
  // multi-scope record with the same `registrationId`.
  // Minimal failing input: Part A: `['official', 'relay:other']`, Handle A queues `attach_scope`
  // during `statSync EIO`, Handle B prunes `'official'`, A flushes, then `'relay:other'` prunes.
  // Part B: `['relay:other']`, Handle A queues clean-read `attach_scope` during `renameSync EIO`,
  // Handle B attaches+prunes `'official'` (same `registrationId`), A flushes, then `'relay:other'`
  // prunes.
  // Tier: unit.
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

    // --- Part A: `read_failed` (`statSync EIO`) deferred `attach_scope` + Handle B prunes `'official'` ---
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
    // Warm Handle A's cache before `statSync EIO`.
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

    // Handle B removes `'official'` (surviving via `'relay:other'` with same `registrationId`).
    expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-pruned-read-eio'],
      persisted: true,
    });

    // Handle A recovers & flushes -> MUST keep ONLY `['relay:other']` (MUST NOT re-add `'official'`).
    failStatOnA = false;
    expect(hA.registryStore.flushPendingChanges()).toEqual({ persisted: true });
    const readerA = createWolRegistryStore({ getUserDataDir: () => tempDir });
    expect(readerA.getDevice('global:user-1', 'peer-pruned-read-eio')?.directoryScopes).toEqual(['relay:other']);

    // Once independent `'relay:other'` also removes the device, old record is gone & wake sends 0 packets.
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

    // --- Part B: clean-read `renameSync EIO` `attach_scope` + Handle B attaches & prunes `'official'` ---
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

    // Handle A2 reads cleanly and queues `attach_scope('official')` while `renameSync` fails.
    expect(
      registryA2.upsertDeviceProfile(
        'global:user-1',
        'peer-pruned-write-eio',
        [{ mac: 'A4:83:E7:44:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'preserved', persisted: false });

    // Handle B2 attaches `'official'` and then prunes `'official'` (same `registrationId`).
    expect(handleB2.attachDirectoryScope('global:user-1', 'peer-pruned-write-eio', 'official')).toBe(true);
    expect(handleB2.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-pruned-write-eio'],
      persisted: true,
    });

    // Handle A2 recovers & flushes -> MUST keep ONLY `['relay:other']` (MUST NOT re-add `'official'`).
    failRenameOnA2 = false;
    expect(registryA2.flushPendingChanges()).toEqual({ persisted: true });
    const readerB2 = createWolRegistryStore({ getUserDataDir: () => dirB });
    expect(readerB2.getDevice('global:user-1', 'peer-pruned-write-eio')?.directoryScopes).toEqual(['relay:other']);

    // Once independent `'relay:other'` is also removed, old record is deleted & wake sends 0 packets.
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

  // Regression (PR #15380): `scopePruneToken` (per-record random UUID rotated on every disk-origin
  // scope prune) closes three deferred `attach_scope` bypasses without bounded-map truncation or
  // file-signature overrides:
  // 1. Handle B prunes `'official'` BEFORE Handle A hits `readFileSync EIO` (same file signature
  //    at fail & recovery time) — both warm-cache and cold-start Handle A MUST NOT re-add `'official'`.
  // 2. Handle A locally prunes `'official'` (unpersisted `renameSync EIO`) then queues `attach_scope`
  //    while Handle B independently prunes `'official'` on disk — distinct UUID prune tokens prevent
  //    integer count collision (`1 === 1`).
  // 3. After >64 historical scopes are added and pruned on a surviving record, re-reading disk and
  //    replaying a deferred `attach_scope` on the 71st pruned scope MUST still reject the stale attach.
  // In all three cases, independent valid scopes survive until removed, after which wake emits 0 UDP packets.
  // Tier: unit.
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

    // --- Part 1: Handle B prunes `'official'` BEFORE Handle A hits `readFileSync EIO` (warm & cold) ---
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

      // Handle B persists `'official'` prune BEFORE Handle A's `readFileSync EIO`.
      expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
        removedIds: [],
        prunedScopeIds: ['peer-r36-readfile'],
        persisted: true,
      });

      // Handle A can `statSync` (seeing post-prune file signature) but fails `readFileSync`.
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

      // Recovery with unchanged post-prune file signature MUST NOT re-add `'official'`.
      failReadOnA = false;
      expect(registryA.flushPendingChanges()).toEqual({ persisted: true });
      const reader = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(reader.getDevice('global:user-1', 'peer-r36-readfile')?.directoryScopes).toEqual(['relay:other']);

      // Removing last valid scope deletes record & wake sends 0 UDP packets.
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

    // --- Part 2: Independent dual-handle prunes (local unpersisted prune vs Handle B disk prune) ---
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

    // Handle A2 locally prunes `'official'` (unpersisted) and then queues `attach_scope('official')`.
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

    // Handle B2 independently prunes `'official'` on disk (mints a distinct `scopePruneToken`).
    expect(handleB2.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r36-dual-prune'],
      persisted: true,
    });

    // Handle A2 recovers & flushes -> distinct UUID tokens prevent collision, keeping ONLY `['relay:other']`.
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

    // --- Part 3: >64 historical pruned scopes never truncate on re-read ---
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
    // Add and prune 70 distinct historical scopes while `relay:anchor` keeps the record alive.
    for (let i = 1; i <= 70; i += 1) {
      const scope = `relay:hist-${String(i).padStart(2, '0')}`;
      expect(handleB3.attachDirectoryScope('global:user-1', 'peer-r36-65scopes', scope)).toBe(true);
      expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), scope).persisted).toBe(true);
    }
    expect(handleB3.attachDirectoryScope('global:user-1', 'peer-r36-65scopes', 'official')).toBe(true);

    // Fresh Handle A3 reads from disk after 70 historical prunes, then hits `statSync EIO` on attach.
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

    // Handle B3 prunes `'official'` (71st historical prune -> rotates `scopePruneToken`).
    expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r36-65scopes'],
      persisted: true,
    });

    // Handle A3 recovers & flushes -> MUST keep ONLY `['relay:anchor']` (no truncation bypass).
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

    // --- Part 4a: Unrelated scope prune by Handle B MUST preserve Handle A's genuinely queued
    // brand-new `attach_scope('relay:survivor')` (previously absent on disk) ---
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

    // `'relay:survivor'` is NOT yet on disk -> this call genuinely enqueues `attach_scope('relay:survivor')`!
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

    // Handle B4a prunes ONLY the unrelated `'official'` scope on disk.
    expect(handleB4a.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r37-preserve-valid'],
      persisted: true,
    });

    // Handle A4a recovers & flushes -> per-scope prune tokens keep `'relay:survivor'` intact!
    failRename4a = false;
    expect(registryA4a.flushPendingChanges()).toEqual({ persisted: true });
    const reader4a = createWolRegistryStore({ getUserDataDir: () => dir4a });
    expect(reader4a.getDevice('global:user-1', 'peer-r37-preserve-valid')?.directoryScopes).toEqual([
      'relay:anchor',
      'relay:survivor',
    ]);
    // Even after `'relay:anchor'` is removed, `'relay:survivor'` keeps the record alive & wakeable!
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

    // --- Part 4b: Cross-scope negative safety (Handle A prunes `'official'` + genuinely enqueues
    // brand-new `attach_scope('relay:survivor')` under `renameSync EIO` while Handle B independently
    // attaches & prunes `'relay:survivor'` on disk; Handle A's `'official'` prune replay MUST NOT
    // clobber Handle B's `'relay:survivor'` prune token) ---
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

    // Handle A4b queues prune('official') AND brand-new attach('relay:survivor') under `renameSync EIO`.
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
    // Handle B4b independently attaches & prunes `'relay:survivor'` on disk while `'official'` is still on disk.
    expect(handleB4b.attachDirectoryScope('global:user-1', 'peer-r36-cross-scope', 'relay:survivor')).toBe(true);
    expect(handleB4b.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:survivor')).toEqual({
      removedIds: [],
      prunedScopeIds: ['peer-r36-cross-scope'],
      persisted: true,
    });

    // Handle A4b recovers & flushes: `'official'` is pruned, stale `'relay:survivor'` attach is rejected!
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

  // Regression (PR #15380): when Handle A dispatches `profile` RPC(s) from an older `'official'`
  // directory and Handle B prunes `'official'` on disk (while `'relay:other'` keeps the record
  // alive) before Handle A's older reply returns on a clean readable disk, Handle A MUST reject
  // restoring `'official'` (for both superseded `preserveExistingInterfaces: true` AND single-RPC
  // `preserveExistingInterfaces: false` paths, and for both pre-existing and brand-new records).
  // Coverage gap: prior service generation checks were instance-local and `upsertDeviceProfile`
  // seeded `attach_scope` with the post-prune token it just read from disk, re-adding `'official'`.
  // Minimal failing input: Handle A dispatches two `'official'` profile RPCs (2nd completes first),
  // Handle B prunes `'official'` on disk while `'relay:other'` survives, then Handle A's 1st reply
  // returns on clean readable disk; subsequently `'relay:other'` is pruned and wake is attempted.
  // Tier: unit.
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

    // Sub-case 1 (pre-existing multi-scope record, two overlapping `'official'` RPCs, 2nd finishes first)
    // and Sub-case 2 (brand-new device from empty disk, two overlapping `'official'` RPCs, 2nd finishes first).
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

      // Handle A dispatches two overlapping `'official'` profile RPCs from the old directory.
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

      // 2nd RPC finishes first -> persists interfaces & sets `lastAcceptedSeq = 2`.
      resolvers[1]!({
        version: 1,
        interfaces: [{ mac: 'A4:83:E7:44:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
      await rpc2;

      if (mode === 'brand_new') {
        expect(handleB.attachDirectoryScope('global:user-1', targetId, 'relay:other')).toBe(true);
      }

      // Handle B prunes `'official'` on disk while `'relay:other'` keeps the record alive.
      expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'official')).toEqual({
        removedIds: [],
        prunedScopeIds: [targetId],
        persisted: true,
      });

      // Handle A's earlier 1st RPC resolves last on clean readable disk (`preserveExistingInterfaces: true`).
      resolvers[0]!({
        version: 1,
        interfaces: [{ mac: 'A4:83:E7:44:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        remotePowerEnabled: false,
      });
      await rpc1;

      // Disk MUST NOT have `'official'` restored; only `'relay:other'` survives.
      const reader = createWolRegistryStore({ getUserDataDir: () => dir });
      expect(reader.getDevice('global:user-1', targetId)?.directoryScopes).toEqual(['relay:other']);

      // Once `'relay:other'` is also removed, record is deleted & wake sends 0 UDP packets.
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

    // Sub-case 3: single non-superseded `'official'` RPC (`preserveExistingInterfaces: false`)
    // started before Handle B pruned `'official'` on disk MUST also be rejected on clean read.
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

  // Regression (PR #15380): three cross-handle timing boundaries:
  // 1) First-time single RPC from empty disk MUST NOT recreate a deleted record or overwrite a
  //    re-registered NIC after Handle B wrote & pruned that sole scope, while an independent scope's
  //    first-time sync still succeeds.
  // 2) Partial-directory RPC with known originating scope (`finalPersistScope === undefined`) MUST
  //    still verify that scope's prune version so Handle B's prune protects independent NIC data.
  // 3) Pending `attach_scope` waiting across the 64-entry prune-history cap MUST NOT be silently
  //    dropped when unrelated scopes overflow: it lands as `unverified` (suspended until same-scope
  //    re-confirmation, never silently lost when anchor exits, never wakes prematurely).
  // Coverage gap: prior prune tokens lived only on live records (vanishing on last-scope delete),
  // `upsertDeviceProfile` skipped prune checks when `directoryScope` was undefined, and `attach_scope`
  // dropped pending mounts on overflow-token mismatch instead of marking them unverified.
  // Minimal failing input: (1) empty disk -> A single `'official'` RPC -> B upsert+prune `'official'`
  // (plus optional B re-register) -> A reply arrives; (2) partial `'official'` RPC -> B prunes
  // `'official'` & updates NIC via `'relay:other'` -> A partial reply arrives; (3) 64 historical
  // prunes -> A queues brand-new `attach_scope('relay:survivor')` under `renameSync EIO` -> B prunes
  // 65th unrelated scope triggering overflow -> A flushes -> anchor pruned -> same-scope re-sync.
  // Tier: unit.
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

    // --- Part 1: Empty disk single RPC -> Handle B creates & deletes sole `'official'` scope ---
    // (a) B leaves deleted (A must NOT recreate); (b) B re-registers new NIC (A must NOT overwrite);
    // (c) Independent `'relay:other'` first-time RPC from empty disk MUST still succeed.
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

      // Handle A starts first-time `'official'` RPC from empty disk (and in `'deleted'` mode also
      // starts an independent `'relay:other'` first-time RPC for a second device `peer-r38-indep`
      // — even better, test the SAME device ID for `'relay:other'` after `'official'` is rejected!).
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

      // Handle B writes `targetId` under `'official'`, then prunes its sole `'official'` scope (deleting record).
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

      // Handle A's stale `'official'` first-time reply arrives -> MUST be rejected!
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

        // Meanwhile Handle A's independent `'relay:other'` first-time RPC MUST still succeed!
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
        // Re-registered NIC `A4:83:E7:55:00:77` MUST NOT be overwritten by stale `A4:83:E7:55:00:99`.
        const saved = reader1.getDevice('global:user-1', targetId);
        expect(saved?.interfaces[0]?.mac).toBe('A4:83:E7:55:00:77');
        expect(saved?.directoryScopes).toEqual(['official']);
      }
    }

    // --- Part 2: Partial-directory RPC with known originating scope (`finalPersistScope === undefined`) ---
    // Handle B prunes `'official'` & updates NIC under `'relay:other'` -> Handle A's stale partial
    // `'official'` reply MUST NOT overwrite `'relay:other'`'s NIC!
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

    // Handle B prunes `'official'` (record kept alive by `'relay:other'`) and updates NIC to `:02`.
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

    // Handle A's stale partial `'official'` reply arrives with `:99` -> MUST be rejected!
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

    // --- Part 3: Pending `attach_scope('relay:survivor')` crosses 64-entry prune-history cap ---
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
    // Fill `scopePruneTokens` to exact 64-entry cap (overflow token still empty).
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

    // Handle A3 queues brand-new `attach_scope('relay:survivor')` under `renameSync EIO` while at 64 entries.
    expect(
      registryA3.upsertDeviceProfile(
        'global:user-1',
        target3,
        [{ mac: 'A4:83:E7:57:00:00', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'relay:survivor', preserveExistingInterfaces: true },
      ),
    ).toMatchObject({ outcome: 'preserved', persisted: false });

    // Handle B3 prunes a 65th unrelated scope, crossing the 64-entry cap and changing `scopePruneOverflowToken`.
    expect(handleB3.attachDirectoryScope('global:user-1', target3, 'relay:hist-65')).toBe(true);
    expect(handleB3.pruneUnregisteredDevices('global:user-1', new Set(['proxy-mac']), 'relay:hist-65').persisted).toBe(true);

    // Handle A3 recovers & flushes: `'relay:survivor'` MUST NOT be silently dropped; it lands as `unverified`.
    failRename3 = false;
    expect(registryA3.flushPendingChanges()).toEqual({ persisted: true });
    const reader3 = createWolRegistryStore({ getUserDataDir: () => dir3 });
    expect(reader3.getDevice('global:user-1', target3)?.directoryScopes).toEqual(['relay:anchor', 'relay:survivor']);
    expect(reader3.getDevice('global:user-1', target3)?.unverifiedDirectoryScopes).toEqual(['relay:survivor']);

    // Even after `'relay:anchor'` exits, record is preserved (NOT deleted) yet wake stays blocked until re-confirmed.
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

    // Fresh `'relay:survivor'` sync (without `force: true`) re-confirms & restores wakeability!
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

  // Regression (PR #15380): two cross-handle boundaries where stale first-time replies previously
  // recreated revoked/pruned devices:
  // 1) After Handle B deletes a device AND deletes 128 other devices (evicting the original entry
  //    past the per-account deletedDevices cap), Handle A's stale first-time reply MUST still
  //    return `stale` (via the folded account-level overflow token), even if Handle B later
  //    re-registered the device, while a fresh sync after eviction succeeds.
  // 2) When Handle B receives an explicit revocation (`onPresenceChanged` online-disabled) while
  //    the target has NO record on disk yet and Handle A's first-time profile RPC is in flight,
  //    Handle B MUST persist a hashed revocation token so Handle A's late pre-revocation reply
  //    cannot write back and offline wake fails with 0 UDP packets.
  // Coverage gap: `deletedDevices` previously dropped the oldest evicted entry without advancing an
  // account-level overflow token, and `removeDevice` returned early without writing when absent.
  // Minimal failing input: (1) empty disk -> A captures version -> B creates+prunes target + 128
  // other devices -> A attempts stale write-back; (2) empty disk -> A starts first-time RPC ->
  // B receives online-disabled presence -> A late reply lands -> target offline -> wake attempted.
  // Tier: unit.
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

    // --- Part 1: Eviction past 128 deleted devices folds into account-level overflow token ---
    const dir1 = fs.mkdtempSync(path.join(tempDir, 'r39-p1-evict128-'));
    const target1 = 'peer-r39-evicted';
    const handleA1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    const handleB1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    const sent1: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const serviceA1 = createWolService({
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

    // Handle A1 captures version from empty disk.
    const capturedA1 = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(capturedA1).toMatchObject({
      readable: true,
      registrationId: null,
      scopePresent: false,
      directoryScope: 'official',
      scopePruneToken: '',
    });

    // Handle B1 creates & prunes `target1` -> stale reply returns `stale`.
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

    // Handle B1 creates & prunes 128 OTHER devices, evicting `target1` from `deletedDevices`.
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

    // Same stale Handle A1 reply MUST STILL return `stale` (NEVER `created`), and wake sends 0 UDP packets!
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

    // Even if Handle B1 later re-registers `target1`, Handle A1's stale reply STILL returns `stale`,
    // while a fresh capture after eviction succeeds!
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

    // --- Part 2: Explicit revocation on empty disk while sibling handle's first-time RPC is in flight ---
    const dir2 = fs.mkdtempSync(path.join(tempDir, 'r39-p2-absent-revoke-'));
    const target2 = 'peer-r39-revoked';
    let resolveA2!: (reply: unknown) => void;
    let target2Online = true;
    const sent2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
    const serviceA2 = createWolService({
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

    // Empty disk: Handle A2 starts first-time `'official'` profile RPC for `target2`.
    const firstRpcA2 = serviceA2.syncOnlinePeers({
      authoritative: true,
      directoryScope: 'official',
      devices: [selfRow, makePeer(target2, true)],
    });
    await Promise.resolve();

    // Handle B2 receives explicit online-disabled presence while disk still has NO record for `target2`.
    serviceB2.handlePeerPresenceChange({
      deviceId: target2,
      online: true,
      remoteControlEnabled: false,
    });
    // Hashed revocation token persisted without leaking plaintext deviceId.
    const rawDisk2 = fs.readFileSync(path.join(dir2, 'device-link-wol-registry.json'), 'utf8');
    expect(rawDisk2).not.toContain(target2);

    // Handle A2's late pre-revocation profile reply arrives -> MUST be rejected!
    resolveA2({
      version: 1,
      interfaces: [{ mac: 'A4:83:E7:68:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
      remotePowerEnabled: false,
    });
    await firstRpcA2;

    const reader2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
    expect(reader2.getDevice('global:user-1', target2)).toBeNull();
    // Target goes offline -> wake MUST fail with `WOL_TARGET_UNKNOWN` and 0 UDP packets!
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

  // Regression (PR #15380): two cross-handle revocation durability boundaries:
  // 1) When the live table is full (128 devices), revoking and re-registering a target MUST
  //    enforce the same newest-128 cap on write & read while preserving evicted devices'
  //    revocation tokens so re-reading never drops the 129th target or its revocation version.
  // 2) While Handle B's `removeDevice` is pending persistence after `renameSync EIO` (on empty OR
  //    pre-existing disk), sibling Handle A and any newly opened Handle C sharing the same
  //    registry path in-process MUST reject stale write-backs (`stale`) and refuse wakes with 0
  //    UDP packets both during the failure and after Handle B flushes and recovers.
  // Coverage gap: `upsertDeviceProfile` previously wrote a 129th entry without enforcing the
  // 128-device cap (which `normalizeRegistryData` truncated on re-read, losing the revocation
  // token), and unpersisted `remove_device` ops were isolated to the failing handle's closure.
  // Minimal failing input: (1) A captures empty version -> B writes 128 other devices + revokes
  // target + re-registers target -> fresh handle re-reads -> A attempts stale write-back;
  // (2) A captures version -> B revokes under `renameSync EIO` -> A writes stale reply + fresh
  // handle C attempts wake before B flushes, then again after B flushes.
  // Tier: unit.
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

    // --- Part 1: Full 128-device table + revoke + re-register + re-read ---
    const dir1 = fs.mkdtempSync(path.join(tempDir, 'r40-p1-full128-'));
    const target1 = 'peer-r40-full-target';
    const handleA1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    const handleB1 = createWolRegistryStore({ getUserDataDir: () => dir1 });

    const capturedA1 = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(capturedA1).toMatchObject({ readable: true, registrationId: null, scopePruneToken: '' });

    // Handle B1 fills 128 OTHER live devices and explicitly revokes `target1`.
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

    // Handle B1 re-registers `target1` with a new NIC (would be 129th entry -> unified cap keeps newest 128).
    expect(
      handleB1.upsertDevice(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:70:00:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official' },
      ),
    ).toBe(true);

    // Fresh handle re-reading disk MUST see 128 devices including `target1` with `:77` and reject Handle A1's stale reply!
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

    // Even if 128 more devices later evict `target1` out of the live 128 table, its revocation
    // token is preserved in `deletedDevices`, so stale Handle A1 reply STILL returns `stale`!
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

    // --- Part 2: Sibling & reopened handles block write-back and wake while Handle B's revocation
    // `renameSync EIO` is pending (both empty-disk and pre-existing-disk modes, before & after flush) ---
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

      // Handle B2 revokes `target2` via online-disabled presence while `renameSync` fails with EIO.
      serviceB2.handlePeerPresenceChange({
        deviceId: target2,
        online: true,
        remoteControlEnabled: false,
      });
      expect(registryB2.hasPendingPersistenceFailure()).toBe(true);

      // While Handle B2 is STILL unpersisted:
      // 1) Sibling Handle A2 MUST reject stale pre-revocation reply as `stale` (NOT `created`).
      expect(
        handleA2.upsertDeviceProfile(
          'global:user-1',
          target2,
          [{ mac: 'A4:83:E7:73:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedA2 },
        ),
      ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

      // 2) Newly opened Handle C2 MUST read `null` and refuse wake with 0 UDP packets!
      const sentC2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const registryC2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
      const serviceC2 = createWolService({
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

      // Once Handle B2 recovers & flushes, reopened Handle D2 MUST continue blocking both stale write-back and wake!
      failRenameB2 = false;
      expect(registryB2.flushPendingChanges()).toEqual({ persisted: true });
      const sentD2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const registryD2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
      const serviceD2 = createWolService({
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

  // Regression (PR #15380): two unpersisted explicit-revocation lifecycles:
  // 1) Consecutive unpersisted revocations on the same handle MUST advance both the shared overlay
  //    token and the persisted token so a sync captured between the 1st and 2nd revocation is
  //    rejected both during failure and after flush recovery, keeping the target un-wakeable.
  // 2) When a service/handle holding an unpersisted revocation is stopped/disposed and a new
  //    service opens on the same `profileDir` (Host runtime rebuild), the new active handle MUST
  //    take over and persist the orphaned revocation once disk recovers—still rejecting stale
  //    pre-revocation replies while allowing fresh re-authorization to recover normal wakeability.
  // Coverage gap: `enqueuePendingOp` previously deduplicated consecutive `remove_device` ops
  // keeping only the 1st token, and `flushPendingChanges()` returned early when the new handle's
  // own queue was empty, leaving orphaned overlay entries permanently hiding the re-authorized device.
  // Minimal failing input: (1) B revokes under `renameSync EIO` -> A captures version -> B revokes
  // a 2nd time under `renameSync EIO` -> B recovers & flushes -> A attempts write-back; (2) B
  // revokes under `renameSync EIO` -> B stops (`dispose`) -> disk recovers -> new Service C takes
  // over -> A's stale reply rejected -> C re-syncs fresh authorization -> offline wake succeeds.
  // Tier: unit.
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

    // --- Part 1: Consecutive unpersisted explicit revocations invalidate sync captured in between ---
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

    // 1st explicit revocation fails with `renameSync EIO`.
    serviceB1.handlePeerPresenceChange({ deviceId: target1, online: true, remoteControlEnabled: false });
    expect(registryB1.hasPendingPersistenceFailure()).toBe(true);

    // Handle A1 captures version BETWEEN the 1st and 2nd revocation.
    const handleA1 = createWolRegistryStore({ getUserDataDir: () => dir1 });
    const capturedBetween = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(capturedBetween.scopePruneToken).not.toBe('');

    // 2nd explicit revocation on Handle B1 while STILL under `renameSync EIO` MUST advance token.
    serviceB1.handlePeerPresenceChange({ deviceId: target1, online: true, remoteControlEnabled: false });
    const capturedAfterSecond = handleA1.captureDeviceScopeVersion('global:user-1', target1, 'official');
    expect(capturedAfterSecond.scopePruneToken).not.toBe(capturedBetween.scopePruneToken);

    // During failure: sync captured between 1st & 2nd revocation MUST return `stale`.
    expect(
      handleA1.upsertDeviceProfile(
        'global:user-1',
        target1,
        [{ mac: 'A4:83:E7:81:00:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
        undefined,
        { directoryScope: 'official', expectedScopeVersion: capturedBetween },
      ),
    ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

    // After disk recovers and Handle B1 flushes: sync captured between 1st & 2nd revocation STILL returns `stale`!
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

    // --- Part 2: Old service stopped after unpersisted revocation -> disk recovers -> rebuilt
    // service C takes over orphaned revocation, rejects stale reply, and recovers on re-auth ---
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

      // Old service B2 revokes under `renameSync EIO`, then Host stops/disposes old service B2!
      serviceB2.handlePeerPresenceChange({ deviceId: target2, online: true, remoteControlEnabled: false });
      expect(registryB2.hasPendingPersistenceFailure()).toBe(true);
      serviceB2.dispose();

      // New service C2 is created on the exact same `profileDir` (disk recovers).
      failRename2 = false;
      let target2Online = false;
      const sentC2: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const registryC2 = createWolRegistryStore({ getUserDataDir: () => dir2 });
      const serviceC2 = createWolService({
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

      // New handle C2 sees the orphaned revocation and takes it over via `flushPendingChanges()`.
      expect(registryC2.hasPendingPersistenceFailure()).toBe(true);
      expect(registryC2.flushPendingChanges()).toEqual({ persisted: true });
      expect(registryC2.hasPendingPersistenceFailure()).toBe(false);
      expect(registryB2.hasPendingPersistenceFailure()).toBe(false);

      // Stale pre-revocation reply MUST still be rejected after takeover, and wake sends 0 UDP packets!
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

      // Fresh re-authorization on new service C2 MUST persist cleanly (not hidden by orphaned overlay)
      // and restore normal offline wakeability!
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

  // Regression (PR #15380): when Handles A and B both have pending unpersisted revocations for the
  // same device and Handle C captures version AFTER both revocations (starting a valid
  // re-authorized sync), flushing via ANY handle (A, B, or C) once disk recovers MUST produce the
  // exact same canonical prune token—so Handle C's valid re-authorized reply succeeds (and wakes
  // once offline) while replies captured before A's or between A's and B's revocations return `stale`.
  // Coverage gap: prior flush applied local `remove_device` before external revocations, so B
  // flushing computed `H(H(prior:B):A)` while C read `H(H(prior:A):B)`, falsely rejecting C.
  // Minimal failing input: A revokes under `renameSync EIO` -> B revokes under `renameSync EIO` ->
  // C captures version -> disk recovers -> B flushes -> C attempts valid re-authorized write-back.
  // Tier: unit.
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

      // Handle A revokes under `renameSync EIO`.
      expect(handleA.removeDevice('global:user-1', targetId)).toEqual({
        removed: false,
        persisted: false,
        errorCode: 'EIO',
      });
      const capturedBetweenAB = handleC.captureDeviceScopeVersion('global:user-1', targetId, 'official');

      // Handle B also revokes the same device under `renameSync EIO` (already tombstoned in shared path overlay).
      expect(handleB.removeDevice('global:user-1', targetId)).toEqual({
        removed: true,
        persisted: false,
        errorCode: 'EIO',
      });

      // Handle C captures version AFTER both revocations and starts fetching the re-authorized profile.
      const capturedAfterBoth = handleC.captureDeviceScopeVersion('global:user-1', targetId, 'official');
      expect(capturedAfterBoth.scopePruneToken).not.toBe(capturedBeforeA.scopePruneToken);
      expect(capturedAfterBoth.scopePruneToken).not.toBe(capturedBetweenAB.scopePruneToken);

      // Disk recovers and `flusher` (A, B, or C) flushes with zero new revocations.
      failRename = false;
      const flusherStore = flusher === 'A' ? handleA : flusher === 'B' ? handleB : handleC;
      expect(flusherStore.flushPendingChanges()).toEqual({ persisted: true });
      expect(handleA.hasPendingPersistenceFailure()).toBe(false);
      expect(handleB.hasPendingPersistenceFailure()).toBe(false);
      expect(handleC.hasPendingPersistenceFailure()).toBe(false);

      // Pre-revocation and between-revocation replies MUST still return `stale`.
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

      // Handle C's valid re-authorized reply started after both revocations MUST succeed!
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

      // Target goes offline -> wake succeeds with 102-byte Magic Packet.
      const sent: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const serviceC = createWolService({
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

      // 1. Seed an existing live profile for `targetId` with EMPTY device-level prune tokens.
      expect(
        handleA.upsertDeviceProfile(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:AA:00:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official' },
        ),
      ).toMatchObject({ outcome: 'created', persisted: true });

      // 2. Delete 129 other devices so the account builds a non-empty `deletedDevicesOverflowTokens`.
      for (let i = 0; i < 129; i += 1) {
        expect(handleA.removeDevice('global:user-1', `overflow-other-${flusher}-${i}`)).toMatchObject({
          persisted: true,
        });
      }

      // Capture pre-revocation snapshot (still pointing at the live record with empty device token).
      const capturedBeforeRevoke = handleB.captureDeviceScopeVersion('global:user-1', targetId, 'official');
      expect(capturedBeforeRevoke.registrationId).not.toBeNull();
      expect(capturedBeforeRevoke.scopePruneToken).toBe('');

      // 3. Handle A revokes `targetId` during a transient `renameSync EIO`.
      failRename = true;
      expect(handleA.removeDevice('global:user-1', targetId)).toEqual({
        removed: true,
        persisted: false,
        errorCode: 'EIO',
      });
      expect(handleA.getDevice('global:user-1', targetId)).toBeNull();
      expect(handleB.getDevice('global:user-1', targetId)).toBeNull();

      // Sibling handle must also respect the pending revocation on `attachDirectoryScope` and
      // `pruneUnregisteredDevices` without resurrecting or diverging the revocation baseline.
      expect(handleB.attachDirectoryScope('global:user-1', targetId, 'relay:alt')).toBe(false);
      expect(handleB.pruneUnregisteredDevices('global:user-1', new Set(), 'official')).toEqual({
        removedIds: [],
        prunedScopeIds: [],
        persisted: false,
        errorCode: 'EIO',
      });

      // 4. Target re-authorizes; Handle B captures post-revocation version before disk recovers.
      const capturedAfterRevoke = handleB.captureDeviceScopeVersion('global:user-1', targetId, 'official');
      expect(capturedAfterRevoke.registrationId).toBeNull();
      expect(capturedAfterRevoke.scopePruneToken).not.toBe('');
      expect(capturedAfterRevoke.scopePruneToken).toBe(
        handleA.captureDeviceScopeVersion('global:user-1', targetId, 'official').scopePruneToken,
      );

      // 5. Disk recovers; EITHER original revoking handle A OR sibling handle B flushes.
      failRename = false;
      const flusherStore = flusher === 'A' ? handleA : handleB;
      expect(flusherStore.flushPendingChanges()).toEqual({ persisted: true });
      expect(handleA.hasPendingPersistenceFailure()).toBe(false);
      expect(handleB.hasPendingPersistenceFailure()).toBe(false);

      // Pre-revocation reply MUST still be rejected as `stale`.
      expect(
        handleB.upsertDeviceProfile(
          'global:user-1',
          targetId,
          [{ mac: 'A4:83:E7:AA:00:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
          undefined,
          { directoryScope: 'official', expectedScopeVersion: capturedBeforeRevoke },
        ),
      ).toMatchObject({ outcome: 'stale', interfacesPersisted: false });

      // Re-authorized reply started after revocation MUST succeed regardless of which handle flushed.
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

      // Offline wake succeeds with a 102-byte Magic Packet.
      const sent: Array<{ packet: Uint8Array; broadcastAddress: string; port: WolPort }> = [];
      const serviceB = createWolService({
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

  // Test value (negative capability caching for legacy peers without WOL_WAKE_CHANNEL):
  // - Production entry & observable result: `syncOnlinePeers`, `getControllerStatusSnapshot`,
  //   `wakeTargetFromController`, `requestRemotePowerFromController`, `handlePeerPresenceChange`,
  //   and `handlePeerLinkReset` on `createWolService`; verifies RPC count sent to legacy vs modern
  //   peers, `outdatedProxyDeviceIds`/`proxyUpdateRequired` projection, and invalidation boundaries.
  // - Bug / rule basis: auto-triage fingerprints c18882f9c428b471 / 274c40d37fb1bb0f (legacy peers
  //   emitting ~1 CHANNEL_NOT_ALLOWED WARN per 60s cooldown); docs/dev-rules/server-channel-review.md,
  //   docs/dev-rules/engineering-conventions.md §8, docs/dev-rules/protocol-compatibility/device-link-wol.md.
  // - Existing coverage gap: prior tests only checked a single `getControllerStatusSnapshot` call
  //   returning `WOL_PROXY_UPDATE_REQUIRED`, never repeated 60s sync rounds, cross-entry sharing,
  //   link-reset/version-change invalidation, or in-flight rejection races.
  // - Minimal failing input: legacy peer returning CHANNEL_NOT_ALLOWED (`not allowed remotely`) across
  //   multiple 60s `syncOnlinePeers` rounds and status snapshots within one link generation.
  // - Tier: unit (in-process fake transport & injectable clock).
  it('caches unsupported WOL channel per peer across 10-minute sync rounds and status snapshots while keeping outdatedProxyDeviceIds semantics', async () => {
    const legacyCalls: WolRequest[] = [];
    const modernCalls: WolRequest[] = [];
    const h = makeHarness({
      selfDeviceId: 'controller-mac',
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'legacy-mac', online: true, platform: 'darwin', appVersion: '0.1.160', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'modern-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'sleeping-pc', online: false, platform: 'win32', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId, request) => {
        if (deviceId === 'legacy-mac') {
          legacyCalls.push(request);
          throw Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed remotely`), {
            code: 'CHANNEL_NOT_ALLOWED',
          });
        }
        modernCalls.push(request);
        if (request.op === 'profile') {
          return {
            version: 1,
            interfaces: [
              { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
            ],
            remotePowerEnabled: true,
          };
        }
        if (request.op === 'probe') {
          return {
            version: 1,
            selfSubnets: ['192.168.1.0/24'],
            wakeableTargets: [],
            remotePowerEnabled: true,
          };
        }
        throw new Error('unexpected');
      },
    });

    // Simulate 10 minutes of directory refreshes (one every 60s = 10 rounds).
    for (let round = 0; round < 10; round += 1) {
      await h.service.syncOnlinePeers();
      h.advanceClock(60_000);
    }

    // Multiple controller status snapshots, wake, and remote power calls share the same negative cache.
    for (let i = 0; i < 3; i += 1) {
      const snapshot = await h.service.getControllerStatusSnapshot();
      expect(snapshot.outdatedProxyDeviceIds).toEqual(['legacy-mac']);
      expect(snapshot.remotePowerEnabledDeviceIds).toEqual(['modern-mac']);
      expect(snapshot.offlineTargets['sleeping-pc']).toEqual({
        deviceId: 'sleeping-pc',
        canWake: false,
        proxyDeviceIds: [],
        proxyUpdateRequired: true,
      });
    }
    const wakeRes = await h.service.wakeTargetFromController('sleeping-pc');
    expect(wakeRes).toMatchObject({ ok: false, errorCode: 'WOL_PROXY_UPDATE_REQUIRED' });

    const powerRes = await h.service.requestRemotePowerFromController('legacy-mac', 'sleep');
    expect(powerRes).toMatchObject({ ok: false, errorCode: 'WOL_PROXY_UPDATE_REQUIRED' });

    // Legacy peer was contacted ONLY ONCE across all 10 sync rounds + 3 snapshots + wake + power.
    expect(legacyCalls).toEqual([{ op: 'profile' }]);
    // Healthy modern peer stayed completely unaffected (10 profile syncs + 4 probes including wake).
    expect(modernCalls.filter((r) => r.op === 'profile')).toHaveLength(10);
    expect(modernCalls.filter((r) => r.op === 'probe')).toHaveLength(4);

    // Reverse entry order: discovering CHANNEL_NOT_ALLOWED via `getControllerStatusSnapshot` also stops `syncOnlinePeers`.
    const reverseCalls: WolRequest[] = [];
    const h2 = makeHarness({
      selfDeviceId: 'controller-mac',
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'legacy-mac', online: true, platform: 'darwin', appVersion: '0.1.160', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'sleeping-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (_deviceId, request) => {
        reverseCalls.push(request);
        throw Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed remotely`), {
          code: 'CHANNEL_NOT_ALLOWED',
        });
      },
    });
    const firstSnap = await h2.service.getControllerStatusSnapshot();
    expect(firstSnap.outdatedProxyDeviceIds).toEqual(['legacy-mac']);
    await h2.service.syncOnlinePeers();
    h2.advanceClock(60_000);
    await h2.service.syncOnlinePeers();
    const secondSnap = await h2.service.getControllerStatusSnapshot();
    expect(secondSnap.outdatedProxyDeviceIds).toEqual(['legacy-mac']);
    expect(reverseCalls).toEqual([{ op: 'probe' }]);
  });

  it('invalidates unsupported WOL peer cache on peer link reset, offline presence, version change, or account switch while rejecting stale in-flight failures', async () => {
    const callsByPeer: Record<string, number> = { 'legacy-a': 0, 'legacy-b': 0 };
    let upgradedA = false;
    let deferredA: { reject: (err: Error) => void } | null = null;
    let notifyEnteredA: (() => void) | null = null;
    const enteredA = new Promise<void>((resolve) => {
      notifyEnteredA = resolve;
    });
    let holdNextA = false;

    const makeDevices = (versionA: string, onlineA = true): WolAccountDevice[] => [
      { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'legacy-a', online: onlineA, platform: 'darwin', appVersion: versionA, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'legacy-b', online: true, platform: 'darwin', appVersion: '0.1.157', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];

    const h = makeHarness({
      selfDeviceId: 'controller-mac',
      devices: makeDevices('0.1.160'),
      invokePeerWol: async (deviceId, req) => {
        callsByPeer[deviceId] = (callsByPeer[deviceId] ?? 0) + 1;
        if (deviceId === 'legacy-a' && holdNextA) {
          holdNextA = false;
          return new Promise<unknown>((_resolve, reject) => {
            deferredA = { reject };
            notifyEnteredA?.();
          });
        }
        if (deviceId === 'legacy-a' && upgradedA) {
          if (req.op === 'profile') {
            return {
              version: 1,
              interfaces: [
                { mac: 'AA:BB:CC:DD:EE:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
              ],
              remotePowerEnabled: false,
            };
          }
          return { version: 1, selfSubnets: ['192.168.1.0/24'], wakeableTargets: [], remotePowerEnabled: false };
        }
        throw Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed remotely`), {
          code: 'CHANNEL_NOT_ALLOWED',
        });
      },
    });

    // Seed a cached MAC profile for legacy-a to confirm offline presence keeps cached MAC profiles intact.
    h.registryStore.upsertDevice('global:user-1', 'legacy-a', [
      { mac: 'AA:BB:CC:DD:EE:01', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);

    // 1. Initial sync discovers both legacy peers once.
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 1, 'legacy-b': 1 });

    // Routine presence with same version and repeated syncs do NOT re-probe.
    expect(
      h.service.handlePeerPresenceChange({
        deviceId: 'legacy-a',
        online: true,
        remoteControlEnabled: true,
        appVersion: '0.1.160',
      }),
    ).toEqual({ invalidated: false });
    h.advanceClock(60_000);
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 1, 'legacy-b': 1 });

    // 2. Per-peer link reset clears ONLY legacy-a (legacy-b stays cached).
    h.service.handlePeerLinkReset('legacy-a');
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 2, 'legacy-b': 1 });

    // 3. Offline presence clears legacy-a's negative cache without deleting its persisted MAC profile.
    expect(
      h.service.handlePeerPresenceChange({ deviceId: 'legacy-a', online: false }),
    ).toEqual({ invalidated: false });
    expect(h.registryStore.getDevice('global:user-1', 'legacy-a')).not.toBeNull();
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 3, 'legacy-b': 1 });

    // 4. Local disconnect (no-arg handlePeerLinkReset) clears all peers.
    h.service.handlePeerLinkReset();
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 4, 'legacy-b': 2 });

    // 5. In-flight stale CHANNEL_NOT_ALLOWED from before a link reset / version upgrade must NOT poison the new epoch.
    h.service.handlePeerLinkReset('legacy-a');
    holdNextA = true;
    const inFlightSync = h.service.syncOnlinePeers();
    await enteredA;
    expect(deferredA).not.toBeNull();
    // Peer upgrades while old RPC is still in flight.
    upgradedA = true;
    h.setDevices(makeDevices('0.1.161'));
    h.service.handlePeerPresenceChange({
      deviceId: 'legacy-a',
      online: true,
      remoteControlEnabled: true,
      appVersion: '0.1.161',
    });
    // Late stale rejection from pre-upgrade RPC settles.
    deferredA!.reject(
      Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed remotely`), {
        code: 'CHANNEL_NOT_ALLOWED',
      }),
    );
    await inFlightSync;
    // Next sync MUST probe the upgraded peer immediately (even without waiting 60s) and succeed!
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 6, 'legacy-b': 2 });
    const postUpgradeSnap = await h.service.getControllerStatusSnapshot();
    expect(postUpgradeSnap.outdatedProxyDeviceIds).toEqual(['legacy-b']);

    // 6. Account switch clears negative capability cache for all peers.
    h.setAccountScope('global:user-2');
    await h.service.syncOnlinePeers();
    expect(callsByPeer['legacy-b']).toBe(3);
  });

  it('prevents stale/older directory versions from flapping against live presence and scopes disconnect resets via predicate', async () => {
    const callsByPeer: Record<string, number> = { 'legacy-main': 0, 'legacy-direct': 0 };
    const h = makeHarness({
      selfDeviceId: 'controller-mac',
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'legacy-main', online: true, platform: 'darwin', appVersion: '0.1.160', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'legacy-direct', online: true, platform: 'darwin', appVersion: '0.1.158', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId) => {
        callsByPeer[deviceId] = (callsByPeer[deviceId] ?? 0) + 1;
        throw Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed remotely`), {
          code: 'CHANNEL_NOT_ALLOWED',
        });
      },
    });

    // Live presence establishes authoritative version 0.1.160 for legacy-main.
    h.service.handlePeerPresenceChange({
      deviceId: 'legacy-main',
      online: true,
      remoteControlEnabled: true,
      appVersion: '0.1.160',
    });
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-main': 1, 'legacy-direct': 1 });

    // Alternating lagging REST directory rows (older 0.1.159, both authoritative and partial/non-pruning)
    // with live presence 0.1.160 must NOT flap or re-probe either peer.
    for (let round = 0; round < 3; round += 1) {
      h.advanceClock(60_000);
      await h.service.syncOnlinePeers({
        devices: [
          { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
          { deviceId: 'legacy-main', online: true, platform: 'darwin', appVersion: '0.1.159', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
          { deviceId: 'legacy-direct', online: true, platform: 'darwin', appVersion: '0.1.157', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        ],
        authoritative: round % 2 === 0,
        pruneAuthoritative: false,
      });
      // Even an authoritative REST directory row with lagging 0.1.159 cannot override fresher live presence 0.1.160.
      await h.service.syncOnlinePeers([
        { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'legacy-main', online: true, platform: 'darwin', appVersion: '0.1.159', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'legacy-direct', online: true, platform: 'darwin', appVersion: '0.1.158', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ]);
      h.service.handlePeerPresenceChange({
        deviceId: 'legacy-main',
        online: true,
        remoteControlEnabled: true,
        appVersion: '0.1.160',
      });
    }
    expect(callsByPeer).toEqual({ 'legacy-main': 1, 'legacy-direct': 1 });

    // Predicate-scoped disconnect reset (e.g. main relay dropped while legacy-direct keeps an offline direct path)
    // invalidates ONLY legacy-main and leaves legacy-direct cached.
    h.service.handlePeerLinkReset((id) => id === 'legacy-main');
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-main': 2, 'legacy-direct': 1 });

    // Stale/non-pruning directory snapshot consumed by `wakeTargetFromController` must preserve
    // `pruneAuthoritative: false` so stale offline rows never evict cached legacy peers.
    let staleDirectory: WolAccountDevicesResult = {
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'legacy-main', online: false, platform: 'darwin', appVersion: '0.1.159', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'sleeping-pc', online: false, platform: 'win32', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      authoritative: false,
      pruneAuthoritative: false,
    };
    const hStale = makeHarness({
      selfDeviceId: 'controller-mac',
      listAccountDevices: async () => staleDirectory,
      invokePeerWol: async () => {
        callsByPeer['legacy-stale'] = (callsByPeer['legacy-stale'] ?? 0) + 1;
        throw Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed remotely`), {
          code: 'CHANNEL_NOT_ALLOWED',
        });
      },
    });
    const freshList: WolAccountDevice[] = [
      { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'legacy-main', online: true, platform: 'darwin', appVersion: '0.1.160', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'sleeping-pc', online: false, platform: 'win32', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    await hStale.service.syncOnlinePeers(freshList);
    expect(callsByPeer['legacy-stale']).toBe(1);
    const wakeDuringStale = await hStale.service.wakeTargetFromController('sleeping-pc');
    expect(wakeDuringStale).toMatchObject({ ok: false, errorCode: 'WOL_LAN_MISMATCH' });
    staleDirectory = { devices: freshList, authoritative: true, pruneAuthoritative: true };
    const snapAfterStale = await hStale.service.getControllerStatusSnapshot();
    expect(snapAfterStale.outdatedProxyDeviceIds).toEqual(['legacy-main']);
    expect(callsByPeer['legacy-stale']).toBe(1);
  });

  it('never caches transport/policy denials or explicit revocations as unsupported and preserves revocation purging', async () => {
    const errors: Error[] = [
      Object.assign(new Error('Encrypted transport required'), { code: 'CHANNEL_NOT_ALLOWED' }),
      Object.assign(new Error('Untrusted transport mode'), { code: 'CHANNEL_NOT_ALLOWED' }),
      Object.assign(new Error('Transport disabled by current host policy'), { code: 'CHANNEL_NOT_ALLOWED' }),
      new Error('[WOL_PROFILE_FORBIDDEN] Device is not explicitly authorized'),
    ];
    let idx = 0;
    const h = makeHarness({
      selfDeviceId: 'controller-mac',
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'peer-pc', online: true, platform: 'win32', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async () => {
        if (idx < errors.length) {
          throw errors[idx++]!;
        }
        return {
          version: 1,
          interfaces: [
            { mac: 'AA:BB:CC:DD:EE:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
          ],
          remotePowerEnabled: false,
        };
      },
    });

    h.registryStore.upsertDevice('global:user-1', 'peer-pc', [
      { mac: 'AA:BB:CC:DD:EE:02', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);

    // First 3 policy denials do NOT purge cached profile and do NOT block retries after cooldown.
    for (let i = 0; i < 3; i += 1) {
      await h.service.syncOnlinePeers();
      expect(h.registryStore.getDevice('global:user-1', 'peer-pc')).not.toBeNull();
      const snap = await h.service.getControllerStatusSnapshot();
      expect(snap.outdatedProxyDeviceIds).toEqual([]);
      h.advanceClock(60_000);
    }

    // 4th call hits explicit WOL_PROFILE_FORBIDDEN -> purges cached profile on disk, does NOT cache unsupported.
    // Note: reset idx to 3 so syncOnlinePeers receives WOL_PROFILE_FORBIDDEN directly.
    idx = 3;
    await h.service.syncOnlinePeers();
    expect(h.registryStore.getDevice('global:user-1', 'peer-pc')).toBeNull();

    // After authorization is granted and cooldown passes, sync succeeds and persists the profile again.
    h.advanceClock(60_000);
    await h.service.syncOnlinePeers();
    expect(h.registryStore.getDevice('global:user-1', 'peer-pc')?.interfaces[0]?.mac).toBe('AA:BB:CC:DD:EE:02');
  });

  // Regression (#15747, docs/dev-rules/remote-and-mobile-adaptation.md, unit):
  // `handlePeerLinkReset` and `attachWolPeerLinkResetObservers` must ignore scoped peers,
  // isolate predicate / callback exceptions so link recovery never breaks, enforce stale
  // route-offline epoch/generation guards, and detach cleanly.
  it('isolates handlePeerLinkReset predicate faults and detaches sidecar link-reset observers cleanly', async () => {
    const callsByPeer: Record<string, number> = { 'legacy-a': 0, 'legacy-b': 0 };
    const h = makeHarness({
      selfDeviceId: 'controller-mac',
      devices: [
        { deviceId: 'controller-mac', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'legacy-a', online: true, platform: 'darwin', appVersion: '0.1.160', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: 'legacy-b', online: true, platform: 'darwin', appVersion: '0.1.158', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ],
      invokePeerWol: async (deviceId) => {
        callsByPeer[deviceId] = (callsByPeer[deviceId] ?? 0) + 1;
        throw Object.assign(new Error(`channel '${WOL_WAKE_CHANNEL}' not allowed remotely`), {
          code: 'CHANNEL_NOT_ALLOWED',
        });
      },
    });

    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 1, 'legacy-b': 1 });

    // Scoped peer reset is a no-op and a throwing predicate on one peer still invalidates other matching peers.
    expect(() => h.service.handlePeerLinkReset(sharedTaskGuestPeer('task-1', 'guest-1', 'guest-dev'))).not.toThrow();
    expect(() => h.service.handlePeerLinkReset((id) => {
      if (id === 'legacy-a') throw new Error('predicate boom');
      return id === 'legacy-b';
    })).not.toThrow();
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 1, 'legacy-b': 2 });

    // Sidecar observers invalidate on valid route-offline / transport-reset / disconnect and detach cleanly.
    let routeCb!: (change: { state: string; deviceId: string; connectionEpoch: number; linkGeneration: number }) => void;
    let resetCb!: (event: { deviceId: string }) => void;
    let statusCb!: (status: string) => void;
    const offRoute = vi.fn();
    const offReset = vi.fn();
    const offStatus = vi.fn();
    let connEpoch = 3;
    let linkGen = 4;
    const detach = attachWolPeerLinkResetObservers(
      {
        connectionFor: () => ({ getConnectionEpoch: () => connEpoch, getPeerLinkGeneration: () => linkGen }),
        onPeerRouteStateChanged: (cb) => { routeCb = cb; return offRoute; },
        onPeerTransportReset: (cb) => { resetCb = cb; return offReset; },
        onStatusChange: (cb) => { statusCb = cb; return offStatus; },
      },
      h.service,
      { shouldResetOnDisconnect: (id) => id === 'legacy-a' },
    );

    // Stale route-offline (old epoch or old linkGeneration) must NOT invalidate legacy-a.
    routeCb({ state: 'offline', deviceId: 'legacy-a', connectionEpoch: 2, linkGeneration: 4 });
    routeCb({ state: 'offline', deviceId: 'legacy-a', connectionEpoch: 3, linkGeneration: 3 });
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 1, 'legacy-b': 2 });

    // Matching route-offline invalidates legacy-a only.
    routeCb({ state: 'offline', deviceId: 'legacy-a', connectionEpoch: 3, linkGeneration: 4 });
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 2, 'legacy-b': 2 });

    // Transport reset invalidates legacy-b only.
    resetCb({ deviceId: 'legacy-b' });
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 2, 'legacy-b': 3 });

    // Disconnect scopes to shouldResetOnDisconnect (legacy-a only); online status is a no-op.
    statusCb('online');
    statusCb('connecting');
    await h.service.syncOnlinePeers();
    expect(callsByPeer).toEqual({ 'legacy-a': 3, 'legacy-b': 3 });

    // Sidecar swallows errors if a wrapped service throws during observer dispatch.
    const detachFaulty = attachWolPeerLinkResetObservers(
      {
        connectionFor: () => { throw new Error('conn boom'); },
        onPeerRouteStateChanged: (cb) => { routeCb = cb; return () => {}; },
        onPeerTransportReset: (cb) => { resetCb = cb; return () => {}; },
        onStatusChange: (cb) => { statusCb = cb; return () => {}; },
      },
      { handlePeerLinkReset: () => { throw new Error('service boom'); } },
    );
    expect(() => routeCb({ state: 'offline', deviceId: 'legacy-a', connectionEpoch: 3, linkGeneration: 4 })).not.toThrow();
    expect(() => resetCb({ deviceId: 'legacy-a' })).not.toThrow();
    expect(() => statusCb('disconnected')).not.toThrow();
    detachFaulty();

    detach();
    detach();
    expect(offRoute).toHaveBeenCalledTimes(1);
    expect(offReset).toHaveBeenCalledTimes(1);
    expect(offStatus).toHaveBeenCalledTimes(1);
  });
});
