import { randomBytes } from 'node:crypto';
import { parseAgentNetSharingInvitation, AgentNetSharingTransport } from '@cindy/agent-net';
import { identityFromSeed, signature, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { agentNetSharingSubject } from '@cindy/agent-net-protocol';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { buildSharedTaskInvitationLink, createSharedTaskApi, parseSharedTaskInvitation, sharedTaskAccountName, sharedTaskHostPeer,
  type SharedTaskListing } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../desktop/src/main/device-link/agentNetSharing.js';
import type { SharingVaultCodec } from '../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { agentNetShareOriginKey as originKey, createHostAgentNetShareRoutes, sameAgentNetShareOrigin as sameOrigin,
  type HostSharingNetwork } from './agent/wave4/agentNetShareRoutesCore.js';

export type { HostSharingNetwork };

export function createHostSharedTaskApi(profile: string, owner: string, device: string, codec: SharingVaultCodec,
  net: HostSharingNetwork, check: () => void, journalIds: () => Promise<string[]> = async () => []) {
  const vault = createHostAgentNetShareRoutes({ profile, owner, device, codec, network: net, check });
  const { pinnedMember } = vault;
  const business = (r: AgentNetSharingRoute) => vault.business(r, { refuseRetired: true });
  const routes = () => vault.routes('shared-task');
  const routeFor = (id: string) => vault.route('shared-task', id) ?? undefined;
  const admissionEpoch = new Map<string, number>();
  const routeAdmission = (r: AgentNetSharingRoute) => JSON.stringify([
    r.memberId ?? null, r.seed ?? null, r.retired === true, admissionEpoch.get(r.resourceId) ?? 0,
  ]);
  const remember = (r: AgentNetSharingRoute) => {
    vault.remember(r, { newAdmission: true });
    admissionEpoch.set(r.resourceId, (admissionEpoch.get(r.resourceId) ?? 0) + 1);
  };
  function apiFor(r: AgentNetSharingRoute | null) {
    return createSharedTaskApi({
      captureScope: () => ({ isCurrent() { check(); return true; } }),
      async request(resource, options) {
        check();
        if (!r) {
          if (!net.allowLegacy()) throw new Error('DEVICE_LINK_NOT_CONNECTED');
          return net.legacyRequest(resource, options);
        }
        const { client, member } = business(r);
        try {
          const value = await client.request(resource, options);
          check();
          if (value && typeof value === 'object' && 'ownerAccountId' in value && value.ownerAccountId ===
            (r.v === 3 ? member?.certificate.subject : agentNetSharingSubject(owner, net.realm, r.region)))
            return { ...value, ownerAccountId: owner };
          return value;
        } finally { client.close(); }
      },
    });
  }
  const sourceKey = (r: AgentNetSharingRoute) => originKey(r) + (r.v === 3 && (r.guest || r.memberId) ? ':guest' : ':owner');
  function api(id: string) { return apiFor(routeFor(id) ?? null); }
  const tasks = {
    async list(): Promise<SharedTaskListing> {
      const previousIds = await journalIds();
      check();
      const known = routes();
      const sources = new Map<string, AgentNetSharingRoute | null>();
      if (net.allowLegacy()) sources.set('legacy', null);
      for (const r of [...known, ...vault.services(), net.service()]) {
        if (r && !r.retired) sources.set(sourceKey(r), r);
      }
      if (!sources.size) throw new Error('DEVICE_LINK_NOT_CONNECTED');
      const requestedAdmissions = new Map(known.map(r => [r.resourceId, routeAdmission(r)]));
      const unavailable = new Set(net.allowLegacy() ? [] : previousIds.filter(id => !known.some(r => r.resourceId === id)));
      const pendingGuestPeers = new Set<string>();
      const byId = new Map<string, { origin: AgentNetSharingRoute | null; row: SharedTaskListing[number]; owned: boolean }>();
      let succeeded = false, incomplete = false;
      for (const origin of sources.values()) {
        let page: SharedTaskListing;
        try { page = await apiFor(origin).list(); }
        catch (error) {
          check();
          if (sources.size === 1) throw error;
          incomplete = true;
          if (origin) {
            for (const existing of known) {
              if (!existing.guest || existing.retired || sourceKey(existing) !== sourceKey(origin)) continue;
              const latest = routeFor(existing.resourceId);
              if (!latest || latest.retired || routeAdmission(latest) !== requestedAdmissions.get(existing.resourceId)) continue;
              if (latest.memberId) pendingGuestPeers.add(sharedTaskHostPeer(latest.resourceId, latest.hostDeviceId));
            }
          }
          continue;
        }
        check();
        succeeded = true;
        incomplete ||= !!page.authorityIncomplete;
        const unavailableHere = new Set(page.unavailableSharedTaskIds);
        for (const id of unavailableHere) unavailable.add(id);
        const member = origin && !origin.memberId && !origin.guest ? pinnedMember(origin) : null;
        const subject = origin?.v === 3 ? member?.certificate.subject : origin && agentNetSharingSubject(owner, net.realm, origin.region);
        const originIds = new Set<string>();
        for (const row of page) {
          originIds.add(row.sharedTaskId);
          const existing = known.find(r => r.resourceId === row.sharedTaskId);
          if (existing && (!origin || !sameOrigin(existing, { ...origin, hostDeviceId: row.hostDeviceId }))) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
          const owned = !!subject && row.ownerAccountId === subject;
          const prior = byId.get(row.sharedTaskId);
          if (prior) {
            if (origin?.v !== 3 || !prior.origin || originKey(prior.origin) !== originKey(origin) || prior.owned === owned
              || prior.row.hostDeviceId !== row.hostDeviceId || prior.row.ownerAccountId !== row.ownerAccountId) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
            if (!owned) continue;
          }
          byId.set(row.sharedTaskId, { origin, owned, row });
        }
        if (origin) {
          for (const existing of known) {
            if (!existing.guest || existing.retired || sourceKey(existing) !== sourceKey(origin)) continue;
            const latest = routeFor(existing.resourceId);
            if (!latest || latest.retired || routeAdmission(latest) !== requestedAdmissions.get(existing.resourceId)) continue;
            if (originIds.has(existing.resourceId)) continue;
            if (page.authorityIncomplete || unavailableHere.has(existing.resourceId)) {
              if (latest.memberId) pendingGuestPeers.add(sharedTaskHostPeer(latest.resourceId, latest.hostDeviceId));
              continue;
            }
            remember({ ...latest, retired: true });
          }
        }
      }
      if (!succeeded) throw new Error('AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
      const rows: SharedTaskListing = [];
      for (const { origin, owned, row } of byId.values()) {
        const existing = routeFor(row.sharedTaskId);
        if (origin && !existing) {
          const { v, region, server, networkId, rootPublicKey } = origin;
          remember({ v, region, server, networkId, rootPublicKey, kind: 'shared-task', resourceId: row.sharedTaskId,
            hostDeviceId: row.hostDeviceId, ...(!owned ? { guest: true as const } : {}) });
        }
        rows.push(owned ? { ...row, ownerAccountId: owner } : row);
      }
      if (incomplete) {
        rows.authorityIncomplete = true;
        for (const id of previousIds) if (!byId.has(id)) unavailable.add(id);
      }
      if (pendingGuestPeers.size) {
        rows.authorityIncomplete = true;
        rows.pendingGuestPeers = pendingGuestPeers;
      }
      if (unavailable.size) rows.unavailableSharedTaskIds = [...unavailable];
      return rows;
    },
    async create(...args: Parameters<ReturnType<typeof createSharedTaskApi>['create']>) {
      const selected = net.service();
      if (!selected && net.encryptedActive()) throw new Error('DEVICE_LINK_NOT_CONNECTED');
      if (selected) vault.rememberService(selected);
      const value = await apiFor(selected).create(...args);
      check();
      if (selected) remember({ ...selected, kind: 'shared-task', resourceId: value.sharedTaskId, hostDeviceId: device });
      return value;
    },
    async get(id: string) {
      const route = routeFor(id);
      const detail = await apiFor(route ?? null).get(id);
      check();
      if (route !== routeFor(id)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      if (route?.guest && !route.retired && detail.status === 'active') {
        const subject = route.v === 3 ? 'guest:' + vault.identity(3).signingKey
          : agentNetSharingSubject(owner, net.realm, route.region);
        const member = detail.guests.find(g => g.accountId === subject);
        if (member && member.memberId !== route.memberId) {
          remember({ ...route, memberId: member.memberId, seed: randomBytes(32).toString('base64url') });
        }
      }
      return detail;
    },
    remove: (id: string, member: string) => api(id).remove(id, member),
    close: (id: string) => api(id).close(id),
    async leave(id: string) {
      const r = routeFor(id);
      const result = await apiFor(r ?? null).leave(id);
      check();
      if (r !== routeFor(id)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      if (r) remember({ ...r, retired: true });
      return result;
    },
    async invite(id: string) {
      const result = await api(id).invite(id);
      check();
      const r = routeFor(id);
      const invitationLink = r ? vault.linkFor(r, result.invitation)
        : buildSharedTaskInvitationLink(result.invitation, net.serverRoot, net.app);
      return { ...result, invitationLink };
    },
    async join(input: string, _displayName: string) {
      const displayName = sharedTaskAccountName(net.displayName());
      const encrypted = parseAgentNetSharingInvitation(input, 'shared-task');
      if (!encrypted) {
        const plain = parseSharedTaskInvitation(input, net.serverRoot);
        if (!plain.ok) throw new Error(plain.reason === 'different-server' ? 'REGION_MISMATCH' : 'INVALID_PARAMS');
        return apiFor(null).join(plain.invitation, displayName);
      }
      const { invitation, ...receipt } = encrypted.receipt;
      const r: AgentNetSharingRoute = { ...receipt, server: encrypted.server, guest: true };
      if (vault.ownsRoute(r)) throw new Error('SHARED_TASK_SELF_JOIN');
      const previous = routeFor(r.resourceId);
      if (previous && !sameOrigin(previous, r)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      const result = await apiFor(r).join(invitation, displayName);
      check();
      const latest = routeFor(r.resourceId);
      if (latest && !sameOrigin(latest, r)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      if (result.sharedTaskId !== r.resourceId) throw new Error('INVALID_AGENT_NET_SHARING_ADMISSION');
      remember({ ...r, memberId: result.memberId, retired: false, seed: latest?.memberId === result.memberId && !latest.retired
        ? latest.seed : randomBytes(32).toString('base64url') });
      return result;
    },
  };
  routes();
  const guestClient = (r: AgentNetSharingRoute, current: () => void) => openHostGuestClient(vault, net, owner, device, r, current);
  return { tasks, routeFor, guestClient };
}

export async function openHostGuestClient(
  vault: ReturnType<typeof createHostAgentNetShareRoutes>, net: HostSharingNetwork, owner: string, device: string,
  r: AgentNetSharingRoute, current: () => void,
) {
  if (!r.memberId || !r.seed || !r.guest || r.retired) throw new Error('PERMISSION_DENIED');
  const { client, identity } = vault.business(r, { refuseRetired: true });
  const subject = r.v === 3 ? 'guest:' + identity.signingKey : agentNetSharingSubject(owner, net.realm, r.region);
  const applicant = identityFromSeed(JSON.stringify(['cindy-agent-net/sharing-transport/2', r.rootPublicKey, r.kind, r.resourceId]),
    r.seed, r.v === 3 ? subject : device);
  const grant = new AgentNetSharingTransport({
    client, applicant: { identity: applicant, random: async () => randomBytes(18).toString('base64url'),
      sign: async data => signature(applicant.signingPrivateKey, data) },
    scope: { ...r, memberId: r.memberId, guestSubject: subject },
    verifyCertificate, verifyDelegation, assertCurrent: current,
  });
  try {
    const delegation = await grant.acquire();
    current();
    return new AgentNetClient(r.server, applicant, delegation.issuerCertificate, r.rootPublicKey, delegation, {
      fetch: (...args) => { current(); return net.fetch(...args); },
      createWebSocket: (...args) => { current(); return net.createWebSocket(...args); },
    });
  } finally { grant.close(); client.close(); }
}
