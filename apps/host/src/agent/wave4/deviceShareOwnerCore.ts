import path from 'node:path';
import { z } from 'zod';
import { parseDeviceSharePeer } from '@cindy/device-link';
import { delegationPrincipalMatches, type DelegationRequest } from '@cindy/agent-net-protocol';
import { verifyDelegation } from '@cindy/agent-net-relay';
import { deviceShareCommandSchema } from '../../../../desktop/src/shared/deviceShare.js';
import { DeviceShareHost, deviceShareOwnerKey } from '../../../../desktop/src/main/device-link/deviceShareCore.js';
import { captureDeviceShareAccess, confirmDeviceShareRevocation, type DeviceShareSettingsReader } from '../../../../desktop/src/main/device-link/deviceShareManagementCore.js';
import { deviceShareWorkspace, normalizeDeviceSharePolicy } from '../../../../desktop/src/main/device-link/deviceShareWorkspaceCore.js';
import type { AgentNetNode } from '../../../../desktop/src/main/device-link/agentNetNode.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { readHostDeviceName } from '../../platform/machine-status.js';
import { captureSharedTaskNetwork } from '../shared-task-network.js';
import { createHostAgentNetShareRoutes, type HostAgentNetShareRoutesInput } from './agentNetShareRoutesCore.js';
import type { SharedTasksDirectPorts } from './taskSharingCore.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const base = z.object({ shareId: id, hostDeviceId: id, deviceName: z.string().trim().min(1).max(128) });
const pending = base.extend({ expiresAt: z.number().int().positive() });
const joined = base.extend({ guestSubject: z.string().min(1).max(128), memberVersion: z.number().int().positive(), memberId: id });
const owned = z.object({ shares: z.array(z.union([pending.strict(), joined.strict()])).max(256) });
const api = '/api/device-link/device-shares';
type Check = () => void;
export interface DeviceShareRecovery {
  owner: string;
  direct: Pick<SharedTasksDirectPorts, 'credentials' | 'deviceId' | 'network'>;
  assertOwner: Check;
}

function denied(): never { return throwIpcError('PERMISSION_DENIED', 'Shared device unavailable'); }

const ownerPorts = { createHostAgentNetShareRoutes, captureSharedTaskNetwork, normalizeDeviceSharePolicy, readHostDeviceName };

export function createDeviceShareOwner(profile: string, node: Pick<AgentNetNode, 'currentMember' | 'scopedPeerTarget' | 'prepareTransportStatement'>, check: Check,
  readSettings: DeviceShareSettingsReader, recover?: () => DeviceShareRecovery | null, ports = ownerPorts) {
  let active: { key: string; host: DeviceShareHost; check: Check; verify(request: DelegationRequest): Promise<boolean> } | undefined;
  function close() {
    active?.host.close();
    active = undefined;
  }
  function activate({ owner, direct, assertOwner }: DeviceShareRecovery) {
    const current = () => { check(); assertOwner(); };
    current();
    const device = direct.deviceId() ?? denied();
    const { service, realm, subject } = direct.network.selection();
    if (!service || service.hostDeviceId !== device || subject !== owner) denied();
    const source = { ...service, kind: 'device-share' as const };
    const key = deviceShareOwnerKey(realm, owner, device, service.networkId, service.rootPublicKey);
    const live = () => {
      current();
      const member = node.currentMember();
      if (!member || member.certificate.networkId !== service.networkId || member.rootPublicKey !== service.rootPublicKey
        || member.identity.deviceId !== device || member.certificate.subject !== owner) denied();
    };
    live();
    if (active && active.key === key) {
      try { active.check(); return active.host; } catch { close(); }
    }
    if (!active || active.key !== key) {
      close();
      const host = new DeviceShareHost(path.join(profile, 'device-shares', key, 'host'), deviceShareWorkspace, () => {
        try { live(); return active?.key === key; } catch { return false; }
      });
      async function verify(request: DelegationRequest) {
        const selected = ports.captureSharedTaskNetwork(direct.network, device, live, live);
        const currentNetwork = await selected.prefetch([]);
        const credentials = direct.credentials(live);
        if (!credentials || !currentNetwork.member(source)) return false;
        const routeBook = ports.createHostAgentNetShareRoutes({
          profile, owner, device, codec: credentials, network: currentNetwork, check: selected.check,
        });
        const row = routeBook.route('device-share', request.resourceId);
        if (!row || row.guest || row.retired || row.memberId || row.networkId !== source.networkId
          || row.rootPublicKey !== source.rootPublicKey || row.hostDeviceId !== device || row.server !== source.server) return false;
        const members = owned.parse(await routeBook.request(row, api, { method: 'GET', signal: AbortSignal.timeout(12_000) }, live));
        live();
        return members.shares.some(s => 'memberId' in s && s.shareId === row.resourceId && s.hostDeviceId === device
          && s.memberId === request.scope.memberId && s.memberVersion === request.scope.memberVersion
          && s.guestSubject === request.scope.guestSubject);
      }
      active = { host, key, check: live, verify };
      void host.resumeRevokedCleanup().catch(() => undefined);
    }
    return active.host;
  }
  function restore() {
    if (active) {
      try { active.check(); return; } catch { close(); }
    }
    const recovery = recover?.();
    if (recovery) activate(recovery);
  }
  function grantFor(peer: string) {
    try {
      check();
      const remote = parseDeviceSharePeer(peer);
      if (remote?.role !== 'guest') return null;
      restore();
      if (!active) return null;
      const grant = node.scopedPeerTarget(peer)?.delegation;
      const member = node.currentMember();
      if (!grant?.scope || grant.expiresAt <= Date.now() || !member || grant.kind !== 'device-share' || grant.executors !== undefined
        || grant.networkId !== member.certificate.networkId || grant.hostDeviceId !== member.identity.deviceId
        || grant.resourceId !== remote.shareId || grant.guestDeviceId !== remote.deviceId || grant.scope.memberId !== remote.memberId
        || !verifyDelegation(member.rootPublicKey, grant) || !active.host.policy(remote.shareId)) return null;
      active.check();
      return { grant, scope: grant.scope };
    } catch { return null; }
  }
  return {
    close,
    hasSharedExecution: () => active?.host.hasSharedExecution() ?? false,
    host() { return active?.host ?? denied(); },
    capture(peer: string) {
      const enabled = captureDeviceShareAccess(readSettings);
      if (!enabled()) return null;
      const current = grantFor(peer);
      if (!current) return null;
      const { grant, scope } = current;
      const owner = active;
      return { ...scope, shareId: grant.resourceId, isCurrent: () => {
        const live = grantFor(peer);
        return !!live && owner === active && enabled() && delegationPrincipalMatches(grant, live.grant);
      } };
    },
    async authorize(request: DelegationRequest) {
      if (request.kind !== 'device-share') return false;
      try {
        check();
        const enabled = captureDeviceShareAccess(readSettings);
        if (!enabled()) return false;
        restore();
        if (!active) return false;
        active.check();
        const member = node.currentMember();
        const captured = active;
        return !!member && request.networkId === member.certificate.networkId
          && request.hostDeviceId === member.identity.deviceId && !!captured.host.policy(request.resourceId)
          && await captured.verify(request) && active === captured && enabled() && !!captured.host.policy(request.resourceId);
      } catch { return false; }
    },
    async manage(raw: unknown, direct: SharedTasksDirectPorts, owner: string, assertOwner: Check, assertWindow: Check) {
      const input = deviceShareCommandSchema.safeParse(raw);
      if (!input.success) denied();
      const command = input.data;
      if (command.op !== 'list' && command.op !== 'create' && command.op !== 'update' && command.op !== 'revoke') denied();
      const current = () => { check(); assertOwner(); };
      const enabled = command.op === 'create' || command.op === 'update' ? captureDeviceShareAccess(readSettings) : null;
      const guard = () => { current(); assertWindow(); if (enabled && !enabled()) denied(); };
      guard();
      if (!node.currentMember()) {
        await node.prepareTransportStatement();
        guard();
        if (!node.currentMember()) denied();
      }
      const device = direct.deviceId();
      const codec = direct.credentials(guard);
      if (!device || !codec) denied();
      const selection = ports.captureSharedTaskNetwork(direct.network, device, guard, guard);
      const network = await selection.prefetch([]);
      const service = network.service();
      if (!service || service.hostDeviceId !== device) denied();
      const source = { ...service, kind: 'device-share' as const };
      const routes = ports.createHostAgentNetShareRoutes({ profile, owner, device, codec, network, check: selection.check } satisfies HostAgentNetShareRoutesInput);
      const host = activate({ owner, direct, assertOwner });
      const ensure = () => { selection.check(); if (active?.host !== host) denied(); active.check(); };
      const revoke = (shareId: string) => routes.request(source, api + '/' + encodeURIComponent(shareId) + '/revoke', { method: 'POST', body: {} }, ensure);
      if (command.op === 'create') {
        const policy = await ports.normalizeDeviceSharePolicy(command.policy);
        ensure();
        const created = pending.extend({ invitation: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict().parse(
          await routes.request(source, api, { method: 'POST', body: { deviceName: ports.readHostDeviceName() || 'Cindy' } }, ensure));
        ensure();
        if (created.hostDeviceId !== device || created.expiresAt <= Date.now()) denied();
        try {
          const route = routes.remember({ ...source, resourceId: created.shareId });
          const invitation = routes.linkFor(route, created.invitation);
          ensure();
          host.update(created.shareId, policy);
          return { invitation };
        } catch (error) {
          await revoke(created.shareId).catch(() => undefined);
          throw error;
        }
      }
      const list = async () => {
        const rows = owned.parse(await routes.request(source, api, { method: 'GET', signal: AbortSignal.timeout(12_000) }, ensure)).shares;
        ensure();
        if (rows.some(row => row.hostDeviceId !== device)) denied();
        return rows;
      };
      if (command.op === 'revoke') {
        ensure();
        host.update(command.shareId, null);
        await confirmDeviceShareRevocation(() => revoke(command.shareId), ensure,
          async () => !(await list()).some(row => row.shareId === command.shareId));
        void host.cleanupRevoked(command.shareId).catch(() => undefined);
        return { ok: true };
      }
      const rows = await list();
      ensure();
      if (command.op === 'list') return {
        platform: process.platform, received: [], owned: rows.map(row => {
          const policy = host.policy(row.shareId);
          return { ...row, ...(policy ? { policy } : {}), online: true, running: host.running(row.shareId) };
        }),
      };
      if (!rows.some(row => row.shareId === command.shareId)) denied();
      const policy = await ports.normalizeDeviceSharePolicy(command.policy);
      ensure();
      if (!host.policy(command.shareId)) denied();
      host.update(command.shareId, policy);
      return { ok: true };
    },
  };
}
