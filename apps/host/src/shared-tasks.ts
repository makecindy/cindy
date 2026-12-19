import { createHash, randomBytes } from 'node:crypto';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation, AgentNetSharingClient, AgentNetSharingTransport } from '@cindy/agent-net';
import { identityFromSeed, signature, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { agentNetSharingSubject } from '@cindy/agent-net-protocol';
import { AgentNetClient, type AgentNetClientTransport } from '@cindy/agent-net-relay/client';
import { buildSharedTaskInvitationLink, createSharedTaskApi, parseSharedTaskInvitation, sharedTaskAccountName,
  type SharedTaskApiOptions, type SharedTaskListing, type SharedTaskOfflineRetention } from '@cindy/device-link';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../desktop/src/main/device-link/agentNetSharing.js';
import { sharingVaultFiles, publishSharingVault, readSharingVault, validSharingRoute, type SharingVaultCodec, type SharingVaultFile } from '../../desktop/src/main/device-link/agentNetSharingVaultCore.js';

export interface HostSharingNetwork {
  service(): AgentNetSharingRoute | null;
  allowLegacy(): boolean;
  encryptedActive(): boolean;
  serverRoot: string;
  app: 'cindy' | 'cindycn' | 'cindydev';
  realm: 'global' | 'cn';
  displayName(): string | null;
  legacyRequest: SharedTaskApiOptions['request'];
  member(route: AgentNetSharingRoute): AgentNetClient | null;
  identityCard(nonce: string, check: () => void): Promise<{ card: string; expiresAt: string }>;
  fetch: typeof fetch;
  createWebSocket: NonNullable<AgentNetClientTransport['createWebSocket']>;
}
function originKey(r: AgentNetSharingRoute) {
  return JSON.stringify([r.v, r.region, r.server, r.networkId, r.rootPublicKey]);
}
function sameOrigin(a: AgentNetSharingRoute, b: AgentNetSharingRoute) {
  return originKey(a) === originKey(b) && a.hostDeviceId === b.hostDeviceId;
}

export function createHostSharedTaskApi(profile: string, owner: string, device: string, codec: SharingVaultCodec,
  net: HostSharingNetwork, check: () => void, journalIds: () => Promise<string[]> = async () => []) {
  const paths = (version: 2 | 3) => ownerScopedPath(profile, owner, 'device-link-relay', 'agent-net', `sharing-v${version}.enc`);
  const ciphertexts = new Map<2 | 3, string | null>();
  const documents = new Map<2 | 3, SharingVaultFile>();
  const guardRoute = (r: AgentNetSharingRoute) => {
    if (!validSharingRoute(r, () => Boolean(pinnedMember(r)))) throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
  };
  function pinnedMember(r: AgentNetSharingRoute) {
    const m = net.member(r);
    return m && m.rootPublicKey === r.rootPublicKey && m.certificate.networkId === r.networkId && m.base === r.server ? m : null;
  }
  function load(version: 2 | 3) {
    check();
    const cached = documents.get(version);
    if (cached) return cached;
    const saved = readSharingVault(profile, paths(version), version, codec, cipher => ciphertexts.set(version, cipher));
    for (const route of [...saved.routes, ...saved.services ?? []]) {
      if (!route || route.v !== version) throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
      guardRoute(route);
    }
    documents.set(version, saved);
    return saved;
  }
  function routes() {
    const all = [...load(2).routes, ...load(3).routes].filter(r => r.kind === 'shared-task');
    if (new Set(all.map(r => r.resourceId)).size !== all.length) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
    return all;
  }
  function routeFor(id: string) { return routes().find(r => r.resourceId === id); }
  function save(saved: SharingVaultFile) {
    const file = paths(saved.version);
    if (sharingVaultFiles.read(profile, file) !== ciphertexts.get(saved.version)) {
      documents.delete(saved.version);
      throw new Error('AGENT_NET_SHARING_VAULT_CHANGED');
    }
    ciphertexts.set(saved.version, publishSharingVault(profile, file, saved, codec, check));
    documents.set(saved.version, saved);
  }
  function remember(r: AgentNetSharingRoute) {
    guardRoute(r);
    const previous = routeFor(r.resourceId);
    if (previous && !sameOrigin(previous, r)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
    if (previous && Object.keys(r).every(k => Object.is(previous[k as keyof typeof r], r[k as keyof typeof r]))) return;
    const doc = load(r.v);
    if (!previous && doc.routes.length >= 1024) throw new Error('AGENT_NET_SHARING_ROUTE_LIMIT');
    save({ ...doc, routes: previous ? doc.routes.map(item => item === previous ? { ...item, ...r } : item) : [...doc.routes, r] });
  }
  function business(r: AgentNetSharingRoute) {
    guardRoute(r);
    if (r.retired) throw new Error('PERMISSION_DENIED');
    const doc = load(r.v);
    const member = r.memberId || r.guest ? null : pinnedMember(r);
    if (r.v === 3 && !r.guest && !r.memberId && !member) throw new Error('AGENT_NET_SHARING_MEMBER_UNAVAILABLE');
    if (ciphertexts.get(r.v) === null) save(doc);
    const identity = identityFromSeed('cindy-agent-net/sharing-business/2', doc.seed, device);
    const client = new AgentNetSharingClient({
      base: r.server, networkId: r.networkId, rootPublicKey: r.rootPublicKey, privateSharing: r.v === 3,
      ownerPinnedHttp: Boolean(member), assertCurrent: check, hash: bytes => createHash('sha256').update(bytes).digest(),
      signer: { identity, random: async () => randomBytes(18).toString('base64url'), sign: async data => signature(identity.signingPrivateKey, data) },
      fetch: (...args) => { check(); return net.fetch(...args); },
      memberAuthorization: member ? (method, route, body) => { check(); return member.header(method, route, body); } : undefined,
      getIdentityCard: nonce => net.identityCard(nonce, check),
    });
    return { client, member, identity };
  }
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
      const known = routes();
      const sources = new Map<string, AgentNetSharingRoute | null>();
      if (net.allowLegacy()) sources.set('legacy', null);
      for (const r of [...known, ...load(2).services ?? [], ...load(3).services ?? [], net.service()]) {
        if (r && !r.retired) sources.set(sourceKey(r), r);
      }
      if (!sources.size) throw new Error('DEVICE_LINK_NOT_CONNECTED');
      const previousIds = await journalIds();
      check();
      const unavailable = new Set(net.allowLegacy() ? [] : previousIds.filter(id => !known.some(r => r.resourceId === id)));
      const byId = new Map<string, { origin: AgentNetSharingRoute | null; row: SharedTaskListing[number]; owned: boolean }>();
      let succeeded = false, incomplete = false;
      for (const origin of sources.values()) {
        let page: SharedTaskListing;
        try { page = await apiFor(origin).list(); }
        catch (error) {
          check();
          if (sources.size === 1) throw error;
          incomplete = true;
          continue;
        }
        check();
        succeeded = true;
        incomplete ||= !!page.authorityIncomplete;
        for (const id of page.unavailableSharedTaskIds ?? []) unavailable.add(id);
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
        if (origin && !page.authorityIncomplete) {
          for (const existing of known) {
            if (!existing.guest || existing.retired || sourceKey(existing) !== sourceKey(origin)) continue;
            if (!originIds.has(existing.resourceId)) {
              remember({ ...existing, retired: true });
            }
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
      if (unavailable.size) rows.unavailableSharedTaskIds = [...unavailable];
      return rows;
    },
    async create(...args: Parameters<ReturnType<typeof createSharedTaskApi>['create']>) {
      const selected = net.service();
      if (!selected && net.encryptedActive()) throw new Error('DEVICE_LINK_NOT_CONNECTED');
      if (selected) {
        const doc = load(selected.v);
        if (!doc.services?.some(r => originKey(r) === originKey(selected))) {
          if ((doc.services?.length ?? 0) >= 1024) throw new Error('AGENT_NET_SHARING_SERVICE_LIMIT');
          guardRoute(selected);
          save({ ...doc, services: [...doc.services ?? [], selected] });
        }
      }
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
      if (route?.guest && !route.memberId && detail.status === 'active') {
        const subject = route.v === 3 ? 'guest:' + identityFromSeed('cindy-agent-net/sharing-business/2', load(3).seed, device).signingKey
          : agentNetSharingSubject(owner, net.realm, route.region);
        const member = detail.guests.find(g => g.accountId === subject);
        if (member) remember({ ...route, memberId: member.memberId, seed: randomBytes(32).toString('base64url') });
      }
      return detail;
    },
    setOfflineRetention: (id: string, retention: SharedTaskOfflineRetention) => api(id).setOfflineRetention(id, retention),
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
      const invitationLink = r ? buildAgentNetSharingInvitation({
        v: r.v, kind: 'shared-task', networkId: r.networkId, rootPublicKey: r.rootPublicKey,
        resourceId: id, hostDeviceId: r.hostDeviceId, region: r.region, invitation: result.invitation,
      }, r.server, net.app) : buildSharedTaskInvitationLink(result.invitation, net.serverRoot, net.app);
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
      if (r.v === 3 && pinnedMember(r)) throw new Error('SHARED_TASK_SELF_JOIN');
      const previous = routeFor(r.resourceId);
      if (previous && !sameOrigin(previous, r)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      const result = await apiFor(r).join(invitation, displayName);
      check();
      if (previous !== routeFor(r.resourceId)) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
      if (result.sharedTaskId !== r.resourceId) throw new Error('INVALID_AGENT_NET_SHARING_ADMISSION');
      remember({ ...r, memberId: result.memberId, retired: false, seed: previous?.memberId === result.memberId && !previous.retired
        ? previous.seed : randomBytes(32).toString('base64url') });
      return result;
    },
  };
  routes();
  async function guestClient(r: AgentNetSharingRoute, current: () => void) {
    if (!r.memberId || !r.seed || !r.guest || r.retired) throw new Error('PERMISSION_DENIED');
    const { client, identity } = business(r);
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
  return { tasks, routeFor, guestClient };
}
