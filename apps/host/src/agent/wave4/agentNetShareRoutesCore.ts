import { createHash, randomBytes } from 'node:crypto';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation, AgentNetSharingClient,
  type SharingRequestOptions } from '@cindy/agent-net';
import { identityFromSeed, signature } from '@cindy/agent-net-relay';
import type { AgentNetClient, AgentNetClientTransport } from '@cindy/agent-net-relay/client';
import { createProviderShareApi, ProviderShareScopeChangedError, type ProviderShareApi, type SharedTaskApiOptions } from '@cindy/device-link';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute, ProviderShareMemberCommit } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { sharingVaultFiles, publishSharingVault, readSharingVault, validSharingRoute, type SharingVaultCodec,
  type SharingVaultFile } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import type { ProviderShareAliasCategory, ProviderShareAliasPorts } from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';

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
  ownsPrivateRelay?(route: AgentNetSharingRoute): boolean;
  identityCard(nonce: string, check: () => void): Promise<{ card: string; expiresAt: string }>;
  fetch: typeof fetch;
  createWebSocket: NonNullable<AgentNetClientTransport['createWebSocket']>;
}

export type AgentNetShareKind = AgentNetSharingRoute['kind'];
type Version = AgentNetSharingRoute['v'];
type Aliases = NonNullable<AgentNetSharingRoute['aliases']>;
type MemberStatus = 'active' | 'paused' | 'removed';

export interface HostAgentNetShareRoutesInput {
  profile: string;
  owner: string;
  device: string;
  codec: SharingVaultCodec;
  network: Omit<HostSharingNetwork, 'legacyRequest'>;
  check(): void;
}

export interface HostProviderShareAliasExtras {
  identityCard(purpose: 'share-link', nonce: string): Promise<string>;
  failed(error: unknown): never;
  captureScope?(): { isCurrent(): boolean };
  captureMemberCommit?(memberId: string, route: AgentNetSharingRoute | null): (status: MemberStatus) => ProviderShareMemberCommit;
  forgetMember?(memberId: string, route: AgentNetSharingRoute | null): void;
}

export function agentNetShareOriginKey(route: AgentNetSharingRoute): string {
  return JSON.stringify([route.v, route.region, route.server, route.networkId, route.rootPublicKey]);
}

export function agentNetShareServiceKey(route: AgentNetSharingRoute): string {
  return JSON.stringify([route.v, route.server, route.networkId, route.rootPublicKey]);
}

export function sameAgentNetShareOrigin(a: AgentNetSharingRoute, b: AgentNetSharingRoute): boolean {
  return agentNetShareOriginKey(a) === agentNetShareOriginKey(b) && a.hostDeviceId === b.hostDeviceId;
}

export function createHostAgentNetShareRoutes(input: HostAgentNetShareRoutesInput) {
  const { profile, owner, device, codec, network: net, check } = input;
  const paths = (version: Version) => ownerScopedPath(profile, owner, 'device-link-relay', 'agent-net', `sharing-v${version}.enc`);
  const ciphertexts = new Map<Version, string | null>();
  const documents = new Map<Version, SharingVaultFile>();

  function pinnedMember(route: AgentNetSharingRoute) {
    const member = net.member(route);
    return member && member.rootPublicKey === route.rootPublicKey && member.certificate.networkId === route.networkId
      && member.base === route.server ? member : null;
  }
  function readableRoute(route: AgentNetSharingRoute) {
    return validSharingRoute(route, () => !route.guest && !route.retired);
  }
  function guardRoute(route: AgentNetSharingRoute) {
    if (!readableRoute(route)) throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
    if (!validSharingRoute(route, () => Boolean(pinnedMember(route)))) throw new Error('AGENT_NET_SHARING_MEMBER_UNAVAILABLE');
  }
  function ownsRoute(route: AgentNetSharingRoute) {
    const host = { ...route, memberId: undefined, seed: undefined, guest: undefined };
    return route.v === 3 && (Boolean(pinnedMember(host)) || net.ownsPrivateRelay?.(host) === true);
  }
  function load(version: Version) {
    check();
    const cached = documents.get(version);
    if (cached) return cached;
    const saved = readSharingVault(profile, paths(version), version, codec, cipher => ciphertexts.set(version, cipher));
    for (const route of [...saved.routes, ...saved.services ?? []]) {
      if (!route || route.v !== version || !readableRoute(route)) throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
    }
    documents.set(version, saved);
    return saved;
  }
  function save(saved: SharingVaultFile) {
    const file = paths(saved.version);
    if (sharingVaultFiles.read(profile, file) !== ciphertexts.get(saved.version)) {
      documents.delete(saved.version);
      throw new Error('AGENT_NET_SHARING_VAULT_CHANGED');
    }
    ciphertexts.set(saved.version, publishSharingVault(profile, file, saved, codec, check));
    documents.set(saved.version, saved);
  }
  function routes(kind: AgentNetShareKind) {
    const all = [...load(2).routes, ...load(3).routes].filter(route => route.kind === kind);
    if (new Set(all.map(route => route.resourceId)).size !== all.length) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
    return all;
  }
  function route(kind: AgentNetShareKind, resourceId: string) {
    return routes(kind).find(item => item.resourceId === resourceId) ?? null;
  }
  function alias(kind: AgentNetShareKind, category: ProviderShareAliasCategory, id: string) {
    return routes(kind).find(item => item.aliases?.[category]?.includes(id)) ?? null;
  }
  function services() {
    return [...load(2).services ?? [], ...load(3).services ?? []];
  }
  function remember(next: AgentNetSharingRoute, options: { newAdmission?: boolean } = {}): AgentNetSharingRoute {
    guardRoute(next);
    const previous = route(next.kind, next.resourceId);
    if (previous && (!sameAgentNetShareOrigin(previous, next) || !options.newAdmission && previous.memberId !== next.memberId))
      throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
    const doc = load(next.v);
    if (!previous) {
      if (doc.routes.length >= 1024) throw new Error('AGENT_NET_SHARING_ROUTE_LIMIT');
      save({ ...doc, routes: [...doc.routes, next] });
      return next;
    }
    const merged = { ...previous, ...next, ...previous.aliases || next.aliases ? { aliases: { ...previous.aliases, ...next.aliases } } : {} };
    if (JSON.stringify(previous) !== JSON.stringify(merged))
      save({ ...doc, routes: doc.routes.map(item => item === previous ? merged : item) });
    return merged;
  }
  function rememberService(selected: AgentNetSharingRoute) {
    if (selected.memberId !== undefined)
      throw new Error('INVALID_AGENT_NET_SHARING_SERVICE');
    guardRoute(selected);
    const doc = load(selected.v);
    if (doc.services?.some(item => agentNetShareServiceKey(item) === agentNetShareServiceKey(selected))) return;
    if ((doc.services?.length ?? 0) >= 1024) throw new Error('AGENT_NET_SHARING_SERVICE_LIMIT');
    save({ ...doc, services: [...doc.services ?? [], selected] });
  }
  function rememberGuest(next: AgentNetSharingRoute, memberId?: string) {
    const previous = route(next.kind, next.resourceId);
    return remember({ ...previous, ...next, guest: true, retired: memberId ? false : previous?.retired,
      ...memberId ? { memberId, seed: previous?.memberId === memberId && !previous.retired ? previous.seed : randomBytes(32).toString('base64url') }
        : previous?.memberId ? { memberId: previous.memberId, seed: previous.seed } : {} }, { newAdmission: !!memberId });
  }
  function retireGuest(kind: AgentNetShareKind, resourceId: string) {
    const previous = route(kind, resourceId);
    if (previous?.memberId && !previous.retired) remember({ ...previous, retired: true });
  }
  function seedPersisted(version: Version) {
    load(version);
    return ciphertexts.get(version) !== null;
  }
  function persistSeed(version: Version) {
    const doc = load(version);
    if (ciphertexts.get(version) === null) save(doc);
  }
  function identity(version: Version) {
    return identityFromSeed('cindy-agent-net/sharing-business/2', load(version).seed, device);
  }
  function business(target: AgentNetSharingRoute, options: { refuseRetired?: boolean; beforeSend?: () => void } = {}) {
    guardRoute(target);
    if (options.refuseRetired && target.retired) throw new Error('PERMISSION_DENIED');
    const doc = load(target.v);
    const member = target.memberId || target.guest ? null : pinnedMember(target);
    if (target.v === 3 && !target.guest && !target.memberId && !member) throw new Error('AGENT_NET_SHARING_MEMBER_UNAVAILABLE');
    if (ciphertexts.get(target.v) === null) save(doc);
    const signer = identityFromSeed('cindy-agent-net/sharing-business/2', doc.seed, device);
    const client = new AgentNetSharingClient({
      base: target.server, networkId: target.networkId, rootPublicKey: target.rootPublicKey, privateSharing: target.v === 3,
      ownerPinnedHttp: Boolean(member), assertCurrent: check, hash: bytes => createHash('sha256').update(bytes).digest(),
      signer: { identity: signer, random: async () => randomBytes(18).toString('base64url'), sign: async data => signature(signer.signingPrivateKey, data) },
      fetch: (...args) => { check(); options.beforeSend?.(); return net.fetch(...args); },
      memberAuthorization: member ? (method, path, body) => { check(); return member.header(method, path, body); } : undefined,
      getIdentityCard: nonce => net.identityCard(nonce, check),
    });
    return { client, member, identity: signer };
  }
  async function request(target: AgentNetSharingRoute, path: string, options: SharingRequestOptions, beforeSend?: () => void) {
    check();
    const { client } = business(target, beforeSend ? { beforeSend } : {});
    try {
      const value = await client.request(path, options);
      check();
      return value;
    } finally { client.close(); }
  }
  function invitationRoute(link: string, kind: AgentNetShareKind) {
    const parsed = parseAgentNetSharingInvitation(link, kind);
    if (!parsed) return null;
    const { invitation, ...receipt } = parsed.receipt;
    const target: AgentNetSharingRoute = { ...receipt, server: parsed.server, guest: true };
    const pinned = route(kind, target.resourceId);
    if (pinned && (pinned.v !== target.v || pinned.server !== target.server || pinned.networkId !== target.networkId
      || pinned.rootPublicKey !== target.rootPublicKey || pinned.hostDeviceId !== target.hostDeviceId || pinned.region !== target.region))
      throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
    if (ownsRoute(target)) {
      if (kind === 'device-share') throw new Error('DEVICE_SHARE_SELF_JOIN');
      throw kind === 'shared-task' ? new Error('SHARED_TASK_SELF_JOIN')
        : createIpcError('PROVIDER_SHARE_SELF', 'This provider belongs to your own account');
    }
    return { route: target, invitation };
  }
  function linkFor(target: AgentNetSharingRoute, invitation: string) {
    return buildAgentNetSharingInvitation({ v: target.v, kind: target.kind, networkId: target.networkId, rootPublicKey: target.rootPublicKey,
      resourceId: target.resourceId, hostDeviceId: target.hostDeviceId, region: target.region, invitation }, target.server, net.app);
  }

  function afterVaultChange<T>(write: () => T): T {
    try { return write(); } catch (error) {
      if (!(error instanceof Error && error.message === 'AGENT_NET_SHARING_VAULT_CHANGED')) throw error;
      return write();
    }
  }
  function providerShareAliasPorts(legacy: ProviderShareApi, extra: HostProviderShareAliasExtras): ProviderShareAliasPorts {
    const kind = 'provider-share';
    const captureScope = extra.captureScope ?? (() => ({ isCurrent() {
      try { check(); return true; } catch { return false; }
    } }));
    const scoped = (target: AgentNetSharingRoute) => createProviderShareApi({ captureScope, async request(path, options) {
      if (!options.isCurrent()) throw new ProviderShareScopeChangedError();
      try { return await request(target, path, options); } catch (error) { extra.failed(error); }
    } });
    return {
      legacy,
      scoped,
      active: () => net.encryptedActive(),
      allowsLegacy: () => net.allowLegacy(),
      selectedRoute: () => {
        const selected = net.service();
        return selected && { ...selected, kind, resourceId: 'pending-resource' };
      },
      alias: (category, id) => alias(kind, category, id),
      route: resourceId => route(kind, resourceId),
      rememberService: selected => afterVaultChange(() => rememberService(selected)),
      rememberHost: (resourceId, selected) => afterVaultChange(() => { remember({ ...selected, kind, resourceId, guest: undefined }); }),
      rememberAliases: (target, aliases: Aliases) => afterVaultChange(() => {
        const latest = route(kind, target.resourceId) ?? target;
        const merged: Aliases = { ...latest.aliases };
        for (const category of Object.keys(aliases) as (keyof Aliases)[])
          merged[category] = [...new Set([...latest.aliases?.[category] ?? [], ...aliases[category] ?? []])];
        remember({ ...latest, aliases: merged });
      }),
      rememberGuest: (target, memberId) => afterVaultChange(() => rememberGuest(target, memberId)),
      retireGuest: resourceId => afterVaultChange(() => retireGuest(kind, resourceId)),
      forgetMember: (memberId, target) => extra.forgetMember?.(memberId, target),
      captureMemberCommit: (memberId, target) => {
        if (extra.captureMemberCommit) return extra.captureMemberCommit(memberId, target);
        if (target) throw createIpcError('PRECONDITION_FAILED', 'Agent-Net provider share members are not available yet');
        return () => ({ isCurrent: () => false, allowsResume: () => false });
      },
      identityCard: extra.identityCard,
      deviceId: () => device,
      sha256Hex: value => createHash('sha256').update(value).digest('hex'),
      captureScope,
    };
  }

  return { routes, route, alias, services, remember, rememberService, rememberGuest, retireGuest, pinnedMember, ownsRoute,
    seedPersisted, persistSeed, identity, business, request, invitationRoute, linkFor, providerShareAliasPorts };
}
