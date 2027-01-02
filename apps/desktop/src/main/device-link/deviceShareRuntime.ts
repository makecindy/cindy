import path from 'node:path';
import { executionCapabilities } from '@cindy/maker-shared/execution-target';
import { z } from 'zod';
import { DEVICE_SHARE_CHANNEL, deviceShareHostPeer } from '@cindy/device-link';
import { ownerScopedUserDataPath, activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { getDeviceId, getActiveAuthRealm } from '../authManager.js';
import { userDataPath } from '../userDataPath.js';
import { deviceName } from './deviceName.js';
import {
  deviceSharePolicySchema, deviceShareCommandSchema,
  type DeviceShareList, type DeviceShareView,
} from '../../shared/deviceShare.js';
import { prepareDeviceShareBinding } from './deviceShareBindingCore.js';
import { DeviceShareHost, deviceShareOwnerKey } from './deviceShareCore.js';
import { captureDeviceShareAccess, deviceShareSnapshot } from './deviceShareManagementCore.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import { deviceShareWorkspace, normalizeDeviceSharePolicy } from './deviceShareWorkspaceCore.js';
import {
  agentNetSharingRoute, createAgentNetDeviceShare, joinAgentNetDeviceShare,
  listAgentNetDeviceShares, revokeAgentNetDeviceShare,
} from './agentNetSharing.js';
import { currentAgentNetClient } from './agentNetRuntime.js';

function unavailable(): never { throw new Error('DEVICE_SHARE_UNAVAILABLE'); }

function providerKey() {
  const client = currentAgentNetClient();
  const owner = getActiveAppSession().dataOwnerId;
  return client && owner ? deviceShareOwnerKey(getActiveAuthRealm(), owner, getDeviceId(), client.certificate.networkId, client.rootPublicKey) : undefined;
}

type RemoteInvoke = typeof import('./index.js').remoteInvoke;

class DeviceShareRuntime {
  readonly host: DeviceShareHost;
  private closed = false;
  private readonly key = providerKey();
  private readonly owner = activeOwnerScopeKey();
  constructor() {
    const session = getActiveAppSession();
    if (session.mode !== 'cloud' || !session.dataOwnerId || isAppSessionBoundaryPending()) unavailable();
    this.host = new DeviceShareHost(path.join(userDataPath('device-shares'), this.key ?? 'offline', 'host'),
      deviceShareWorkspace, () => !!this.key && this.valid(), () => executionHolds === 0);
  }
  valid() { return !this.closed && this.owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending() && this.key === providerKey(); }
  private assert() { if (!this.valid()) unavailable(); }
  close() {
    this.closed = true;
    this.host.close();
  }
  async invoke(shareId: string, request: unknown, remoteInvoke: RemoteInvoke) {
    this.assert();
    const route = agentNetSharingRoute('device-share', shareId);
    if (!route?.guest || !route.memberId || route.retired) unavailable();
    const peer = deviceShareHostPeer(shareId, route.hostDeviceId);
    const guard = () => {
      this.assert();
      const current = agentNetSharingRoute('device-share', shareId);
      if (!current?.guest || current.retired || current.memberId !== route.memberId ||
        current.hostDeviceId !== route.hostDeviceId || current.networkId !== route.networkId) unavailable();
    };
    const result = await remoteInvoke(peer, DEVICE_SHARE_CHANNEL, [request], {
      preSend: guard, noResultCache: true,
    });
    guard();
    if (!result.ok) unavailable();
    return result.result;
  }
  private async received(remoteInvoke: RemoteInvoke): Promise<DeviceShareList> {
    const { shares: received, ...partial } = await listAgentNetDeviceShares(true);
    this.assert();
    const views: DeviceShareView[] = [];
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(received.length, 4) }, async () => {
      while (cursor < received.length) {
        const index = cursor++;
        const row = received[index];
        const peerId = deviceShareHostPeer(row.shareId, row.hostDeviceId);
        try {
          const { policy, platform, projectContext } = z.object({ policy: deviceSharePolicySchema, projectContext: z.boolean().optional(), platform: z.enum(['win32', 'linux', 'darwin']) }).parse(await this.invoke(row.shareId, { op: 'describe' }, remoteInvoke));
          views[index] = { ...row, ...executionCapabilities({ projectContext }), policy, platform, peerId, online: true };
        } catch { views[index] = { ...row, peerId, online: false }; }
      }
    }));
    this.assert();
    return { shares: views, ...partial };
  }
  async command(raw: unknown, remoteInvoke: RemoteInvoke) {
    const cmd = deviceShareCommandSchema.parse(raw);
    this.assert();
    if (cmd.op === 'list') return deviceShareSnapshot(async () => {
      const { shares, ...partial } = await listAgentNetDeviceShares(false);
      this.assert();
      return { ...partial, shares: shares.map(row => ({
        ...row, policy: this.host.policy(row.shareId), online: true, running: this.host.running(row.shareId),
      })) };
    }, () => this.received(remoteInvoke), () => this.assert());
    if (cmd.op === 'received') return this.received(remoteInvoke);
    if (cmd.op === 'join') { await joinAgentNetDeviceShare(cmd.invitation); return; }
    const enabled = cmd.op === 'create' || cmd.op === 'update' ? captureDeviceShareAccess(readDeviceLinkSettings) : null;
    const assertEnabled = () => { this.assert(); if (enabled && !enabled()) unavailable(); };
    assertEnabled();
    if (cmd.op === 'create') {
      const policy = await normalizeDeviceSharePolicy(cmd.policy);
      assertEnabled();
      const created = await createAgentNetDeviceShare(deviceName() || 'Cindy');
      this.assert();
      try { assertEnabled(); this.host.update(created.shareId, policy); }
      catch (error) {
        await revokeAgentNetDeviceShare(created.shareId).catch(() => undefined);
        throw error;
      }
      return { invitation: created.invitation };
    }
    if (cmd.op === 'update' || cmd.op === 'revoke') {
      const route = agentNetSharingRoute('device-share', cmd.shareId);
      if (!route || route.guest || route.memberId) unavailable();
      if (cmd.op === 'revoke') {
        this.host.update(cmd.shareId, null);
        await revokeAgentNetDeviceShare(cmd.shareId);
        void this.host.cleanupRevoked(cmd.shareId).catch(() => undefined);
      } else {
        const policy = await normalizeDeviceSharePolicy(cmd.policy);
        assertEnabled();
        if (agentNetSharingRoute('device-share', cmd.shareId)?.retired || !this.host.policy(cmd.shareId)) unavailable();
        this.host.update(cmd.shareId, policy);
      }
      return;
    }
    const remote = await this.invoke(cmd.shareId, cmd, remoteInvoke);
    this.assert();
    return prepareDeviceShareBinding(deviceShareProfile(), cmd, remote);
  }
}
let runtime: DeviceShareRuntime | undefined;
let executionHolds = 0;

export function hasSharedExecution() {
  return runtime?.host.hasSharedExecution() ?? false;
}

export function holdSharedExecution() {
  executionHolds++;
  return () => { executionHolds--; };
}
onAppSessionInvalidated(() => {
  runtime?.close();
  runtime = undefined;
});
function activeRuntime() {
  if (!runtime?.valid()) {
    runtime?.close();
    runtime = new DeviceShareRuntime();
    void runtime.host.resumeRevokedCleanup().catch(() => undefined);
  }
  return runtime;
}
export function deviceShareHost() { return activeRuntime().host; }
export async function deviceShareCommand(raw: unknown, remoteInvoke: RemoteInvoke) {
  const active = activeRuntime();
  const result = await active.command(raw, remoteInvoke);
  if (!active.valid()) unavailable();
  return result;
}
export function invokeDeviceShare(shareId: string, request: unknown, remoteInvoke: RemoteInvoke) {
  return activeRuntime().invoke(shareId, request, remoteInvoke);
}
export function deviceShareProfile() {
  return ownerScopedUserDataPath();
}
