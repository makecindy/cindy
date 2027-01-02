import type { SharingRequestOptions } from '@cindy/agent-net';
import { createProviderShareApi, type ProviderShareInvitation, type ProviderShareOwned, type ProviderShareReceived } from '@cindy/device-link';
import type { AgentNetSharingRoute, ProviderShareMemberCommit, ProviderShareMemberIdentity }
  from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { classifyAgentNetSharingError } from '../../../../desktop/src/main/device-link/agentNetSharingDiagnostics.js';
import { directoryRetryDeadline, directoryThrottleMembershipOf, recordDirectoryRetryDeadline }
  from '../../../../desktop/src/main/device-link/directoryThrottle.js';
import { captureProviderShareMemberCommitFrom, isTransientProviderListFailure, matchesProviderShareMember, remainingAuthorityGraceMs }
  from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { ProviderShareListUnavailableError, publishProviderShareAuthorityObservation }
  from '../../../../desktop/src/main/device-link/providerShareListContinuity.js';
import { providerShareSource, type ProviderShareSourceList } from '../../../../desktop/src/main/device-link/providerShareSourceCore.js';
import type { createHostAgentNetShareRoutes, HostSharingNetwork } from './agentNetShareRoutesCore.js';

export const PROVIDER_SHARE_OWNED_PATH = '/api/device-link/provider-shares';
export const PROVIDER_SHARE_RECEIVED_PATH = PROVIDER_SHARE_OWNED_PATH + '/received';

type Confirmed = { wall: number; mono: number; expired?: true };
interface Health { revision: number; evidenceRevision?: number; invalidatedRevision?: number; confirmed?: Confirmed; failed?: Confirmed; failures: number }
type Row = { shareId: string; hostDeviceId?: string; memberId?: string; status?: string; hostDeviceOnline?: boolean; hostOnline?: boolean;
  members?: { memberId: string }[]; requests?: { requestId: string; linkId?: string }[]; links?: { linkId?: string }[] };
type Listed = readonly Row[];
type ListedWithInvitations = Listed & { invitations?: readonly ProviderShareInvitation[] };
type Settled = { status: 'fulfilled'; value: Listed } | { status: 'rejected'; reason: unknown };
type MemberStatus = 'active' | 'paused' | 'removed';
type Aliases = NonNullable<AgentNetSharingRoute['aliases']>;
interface Read { key: string; departed: Set<string>; memberChanges?: { member: ProviderShareMemberIdentity; status: 'paused' | 'removed' }[]; forgotten?: boolean }
interface Source extends Read { route?: AgentNetSharingRoute; work(signal: AbortSignal): Promise<unknown> }

export interface ProviderShareListAgentNet {
  device(): string;
  selected(): AgentNetSharingRoute | null;
  active(): boolean;
  allowsLegacy(): boolean;
  known(): readonly AgentNetSharingRoute[];
  services(): readonly AgentNetSharingRoute[];
  hosts(route: AgentNetSharingRoute): boolean;
  read(route: AgentNetSharingRoute, path: string, signal: AbortSignal): Promise<unknown>;
  rememberHost(shareId: string, origin: AgentNetSharingRoute): AgentNetSharingRoute | null;
  rememberGuest(route: AgentNetSharingRoute, memberId: string): AgentNetSharingRoute | null;
  rememberAliases(route: AgentNetSharingRoute, aliases: (latest: AgentNetSharingRoute) => Aliases): void;
  retireGuest(shareId: string): void;
  commit?(change: (writes: ProviderShareListAgentNetWrites) => void): Promise<void>;
}

export type ProviderShareListAgentNetWrites = Pick<ProviderShareListAgentNet,
  'known' | 'rememberHost' | 'rememberGuest' | 'rememberAliases' | 'retireGuest'>;

export interface ProviderShareListMergeDeps {
  authorityOwnerKey(): string;
  ownerScopeKey(): string;
  endpoint(): string;
  encryptedSharing(): boolean;
  agentNet?(check: () => void): ProviderShareListAgentNet | null;
  log: { warn(message: string, fields: Record<string, unknown>): void };
}

const originKey = (route: AgentNetSharingRoute) => JSON.stringify([route.v, route.server, route.networkId, route.rootPublicKey]);
const listIdentityKey = (route: AgentNetSharingRoute) => route.v === 3
  ? originKey(route) + (route.memberId || route.guest ? ':guest' : ':member') : originKey(route);
const listKeyAt = (received: boolean, endpoint: string, route?: AgentNetSharingRoute | null) =>
  (received ? PROVIDER_SHARE_RECEIVED_PATH : PROVIDER_SHARE_OWNED_PATH) + (route ? listIdentityKey(route) : ':legacy:' + endpoint);
function listOrigins(net: Pick<ProviderShareListAgentNet, 'hosts'>, received: boolean, selected: AgentNetSharingRoute | null,
  known: readonly AgentNetSharingRoute[], services: readonly AgentNetSharingRoute[]) {
  const origins = new Map<string, AgentNetSharingRoute>();
  for (const route of [...selected ? [selected] : [], ...known, ...services.map(item => ({ ...item, kind: 'provider-share' as const }))]) {
    if (received || !route.memberId && !route.guest && net.hosts(route)) origins.set(listIdentityKey(route), route);
  }
  return origins;
}
export function ownedShareLists(net: Pick<ProviderShareListAgentNet, 'selected' | 'known' | 'services' | 'hosts' | 'allowsLegacy'>,
  endpoint: string, region: string): ProviderShareSourceList[] {
  const routes = [...listOrigins(net, false, net.selected(), net.known(), net.services()).values(), ...net.allowsLegacy() ? [null] : []];
  return routes.map(route => ({ source: providerShareSource(route, region), key: listKeyAt(false, endpoint, route) }));
}
export const ownedLegacyList = (endpoint: string) => listKeyAt(false, endpoint);
const resourceRoute = (origin: AgentNetSharingRoute, resourceId: string, hostDeviceId: string): AgentNetSharingRoute => ({ v: origin.v,
  kind: 'provider-share', resourceId, server: origin.server, networkId: origin.networkId, rootPublicKey: origin.rootPublicKey,
  region: origin.region, hostDeviceId });
const ids = (items: readonly { shareId: string }[] | undefined) => new Set((items ?? []).map(item => item.shareId));
const rejected = (reason: unknown): Settled => ({ status: 'rejected', reason });
function applyMemberChange(shares: readonly ProviderShareOwned[], member: ProviderShareMemberIdentity, status: MemberStatus) {
  return shares.map(share => !matchesProviderShareMember(share, member) ? share : { ...share, members: share.members.flatMap(row =>
    row.memberId !== member.memberId || row.joinedAt !== member.joinedAt ? [row] : status === 'removed' ? [] : [{ ...row, status }]) });
}

function filterListedRows(listed: Listed, departed: ReadonlySet<string>, received: boolean): Listed {
  const rawInvitations = received ? (listed as ListedWithInvitations).invitations : undefined;
  const items = departed.size ? listed.filter(row => !departed.has(row.memberId ?? '')) : listed;
  if (received && rawInvitations !== undefined) {
    const filteredInvitations = departed.size
      ? rawInvitations.filter(invitation => !departed.has(invitation.memberId))
      : rawInvitations;
    if (items !== listed || filteredInvitations !== rawInvitations) {
      Object.defineProperty(items, 'invitations', { value: filteredInvitations, enumerable: false });
    }
  }
  return items;
}

function unreadableVault(error: unknown): boolean {
  return error instanceof Error && (error.message === 'AGENT_NET_SHARING_VAULT_UNREADABLE' || error.message === 'AGENT_NET_SHARING_VAULT_UNAVAILABLE');
}

export const PROVIDER_SHARE_LIST_SOURCE_NOTES = {
  commit: '提供 commit 时（经写闸的保险库口），Agent-Net 来源的读取结果不再同步写路由：先按当时的名单把该来源的分享认领下来（同一分享已被别的来源持有或认领就按冲突失败），再用一次短事务把补存（rememberHost、rememberGuest、rememberAliases）和清理（retireGuest）一起落盘；事务里按当时的离开与成员变更重算行，只清理读取开始前就已存在、且成员未变的来宾路由，读取期间新加入的不会被旧响应清掉。事务回来后重新核名单作用域、来源是否已被遗忘、读取序号是否被更新的读取取代、分享是否已归别的来源，并按等待期间到达的成员变更与退出重算最终行，全部通过才确认该来源；落盘失败或来源对不上就按读取失败处理，不确认、不清空旧名单，沿用现有宽限规则。不提供 commit 时保持原来的同步写法。',
  sourceRoute: 'sourceRoute 给 G1 闸门和 owner-write 的别名缺失防护判断列表行来源，宁可报 unknown 也不误报 legacy：只有恰好一个列表源持有该分享、它是当前端点的服务器旧列表，并且最近一轮列表要查的每个 Agent-Net 源都已有成功读取、没有失败或待确认的失效时才算 legacy。Agent-Net 源读取失败（含它把同一分享报成 Agent-Net、因 AGENT_NET_SHARING_ROUTE_CONFLICT 被拒）或首次读取还没回来时，旧列表里的行也报 unknown，下次全部读取成功后恢复。只看最近一轮实际要查的源：不再查询的源留下的失败不挡 legacy，它留在缓存里的行仍按持有者计数。',
} as const;

export function createProviderShareListMerge(deps: ProviderShareListMergeDeps) {
  type State = { key: string; lists: Map<string, Listed>; health: Map<string, Health>; unqueried: Map<string, number>; reads: Set<Read>;
    polled: Map<string, ReadonlySet<string>>; claims: Map<string, { key: string; holds: number }> };
  let authority: State | null = null;
  const state = () => {
    const key = deps.authorityOwnerKey();
    if (authority?.key !== key) {
      authority = { key, lists: new Map(), health: new Map(), unqueried: new Map(), reads: new Set(), polled: new Map(), claims: new Map() };
    }
    return authority;
  };
  const live = () => authority && authority.key === deps.authorityOwnerKey() ? authority : null;
  const listKey = (received: boolean, route?: AgentNetSharingRoute | null) => listKeyAt(received, deps.endpoint(), route);

  async function aggregate(received: boolean, legacy: () => Promise<unknown>, scope: { isCurrent(): boolean }, onFresh?: (sources: ReadonlySet<string>) => void) {
    const path = received ? PROVIDER_SHARE_RECEIVED_PATH : PROVIDER_SHARE_OWNED_PATH;
    const requested = { wall: Date.now(), mono: performance.now() };
    const current = state();
    const assertListScope = () => {
      if (authority !== current || !scope.isCurrent() || deps.authorityOwnerKey() !== current.key) throw new Error('AGENT_NET_OWNER_CHANGED');
    };
    const listed = (key: string) => key.startsWith(path + '[') || key.startsWith(path + ':');
    let net = deps.agentNet?.(assertListScope) ?? null;
    let legacyAllowed = net ? net.allowsLegacy() : !deps.encryptedSharing();
    let selected: AgentNetSharingRoute | null = null, known: readonly AgentNetSharingRoute[] = [], services: readonly AgentNetSharingRoute[] = [];
    let vaultSkipped = false;
    if (net) {
      try { selected = net.selected(); known = net.known(); services = net.services(); }
      catch (error) {
        assertListScope();
        if (!received || !unreadableVault(error) || !net.allowsLegacy()) throw error;
        net = null; selected = null; known = []; services = []; legacyAllowed = true; vaultSkipped = true;
      }
    }
    const hostedHere = (route: AgentNetSharingRoute) => !route.memberId && !route.guest && route.hostDeviceId === net?.device();
    const expected = () => {
      const keys = new Set([...current.lists].filter(([key, items]) => items.length > 0 && listed(key)).map(([key]) => key));
      if (net) for (const route of net.known()) if (received || hostedHere(route)) keys.add(listKey(received, route));
      return keys;
    };
    const sameOrigin = (route: AgentNetSharingRoute, origin?: AgentNetSharingRoute) => !!origin && listIdentityKey(route) === listIdentityKey(origin);
    const discoveryPending = !!net && received && !selected && net.active();
    const sources: Source[] = [];
    if (net) {
      const reader = net;
      for (const route of listOrigins(net, received, selected, known, services).values()) sources.push({ route, key: listKey(received, route), departed: new Set(),
        work: signal => reader.read(route, path, signal) });
    }
    if (legacyAllowed) sources.push({ key: listKey(received), departed: new Set(), work: () => legacy() });
    if (!sources.length) {
      const unavailableSources = expected(), refused = new Set<string>();
      for (const key of unavailableSources) for (const id of ids(current.lists.get(key))) refused.add(id);
      for (const route of known) if (unavailableSources.has(listKey(received, route))) refused.add(route.resourceId);
      const isCurrent = () => { try { assertListScope(); return true; } catch { return false; } };
      publishProviderShareAuthorityObservation({ received, shareIds: refused, unavailableSources, unavailableAll: true, incomplete: true, isCurrent });
      throw new ProviderShareListUnavailableError([...refused], isCurrent, 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
    }
    const revisions = sources.map(source => {
      const health = current.health.get(source.key) ?? { failures: 0, revision: 0 };
      health.revision++;
      current.health.set(source.key, health);
      return health.revision;
    });
    for (const source of sources) current.reads.add(source);
    current.polled.set(path, new Set(sources.map(source => source.key)));
    const values: Settled[] = new Array(sources.length);

    const remember = (source: Source & { route: AgentNetSharingRoute }, row: Row,
      ops: ProviderShareListAgentNetWrites | null = net, routes: readonly AgentNetSharingRoute[] = known) => {
      if (!net || !ops) return;
      let route = routes.find(item => item.resourceId === row.shareId) ?? null;
      if (!received && row.hostDeviceId === net.device()) route = ops.rememberHost(row.shareId, resourceRoute(source.route, row.shareId, row.hostDeviceId));
      else if (received && row.memberId) route = ops.rememberGuest(resourceRoute(source.route, row.shareId, row.hostDeviceId ?? ''), row.memberId);
      if (route) ops.rememberAliases(route, latest => ({
        members: row.memberId ? [row.memberId] : row.members?.map(member => member.memberId) ?? [],
        requests: row.requests?.map(request => request.requestId) ?? latest.aliases?.requests ?? [],
        invitations: [...new Set([...latest.aliases?.invitations ?? [], ...row.requests?.flatMap(request => request.linkId ? [request.linkId] : []) ?? [],
          ...row.links?.flatMap(link => link.linkId ? [link.linkId] : []) ?? []])],
      }));
    };
    const claimKey = (shareId: string) => path + '#' + shareId;
    const claimedByOther = (source: Source, shareId: string) => {
      const claim = current.claims.get(claimKey(shareId));
      return claim !== undefined && claim.key !== source.key;
    };
    const admitted = (i: number) => {
      assertListScope();
      const source = sources[i], health = current.health.get(source.key);
      if (source.forgotten || !health) { values[i] = rejected(new Error('AGENT_NET_PROVIDER_LIST_FORGOTTEN')); return null; }
      if (revisions[i] < (health.evidenceRevision ?? 0)) { values[i] = rejected(new Error('AGENT_NET_PROVIDER_LIST_SUPERSEDED')); return null; }
      return health;
    };
    const rowsOf = (source: Source, value: Listed) => {
      const owners = new Map<string, string>();
      for (const [key, items] of current.lists) if (listed(key)) {
        if (!source.route && key !== source.key && key.startsWith(path + ':legacy:')) continue;
        for (const item of items) owners.set(item.shareId, key);
      }
      let rows = value;
      if (!received) for (const change of source.memberChanges ?? []) rows = applyMemberChange(rows as ProviderShareOwned[], change.member, change.status);
      const items = filterListedRows(rows, source.departed, received);
      const seen = new Set<string>();
      for (const row of items) {
        if (seen.has(row.shareId) || owners.has(row.shareId) && owners.get(row.shareId) !== source.key || claimedByOther(source, row.shareId)) {
          throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        }
        seen.add(row.shareId);
      }
      return items;
    };
    const persist = async (i: number, source: Source & { route: AgentNetSharingRoute }, value: Listed,
      commit: NonNullable<ProviderShareListAgentNet['commit']>) => {
      const held: string[] = [];
      let result: Settled;
      try {
        for (const row of rowsOf(source, value)) {
          const key = claimKey(row.shareId), claim = current.claims.get(key);
          if (claim) claim.holds++; else current.claims.set(key, { key: source.key, holds: 1 });
          held.push(key);
        }
        await commit(writes => {
          assertListScope();
          const items = rowsOf(source, value), seen = new Set(items.map(row => row.shareId));
          const routes = writes.known();
          for (const row of items) remember(source, row, writes, routes);
          if (received) for (const route of writes.known()) {
            if (route.memberId && sameOrigin(route, source.route) && !seen.has(route.resourceId)
              && known.some(item => item.resourceId === route.resourceId && item.memberId === route.memberId)) writes.retireGuest(route.resourceId);
          }
        });
        if (!admitted(i)) return;
        result = { status: 'fulfilled', value: rowsOf(source, value) };
      } catch (reason) {
        if (!admitted(i)) return;
        result = rejected(reason);
      } finally {
        for (const key of held) {
          const claim = current.claims.get(key);
          if (claim && --claim.holds === 0) current.claims.delete(key);
        }
      }
      settle(i, source, current.health.get(source.key)!, current.lists.get(source.key) ?? [], result);
    };
    const complete = (i: number, input: Settled): void | Promise<void> => {
      const health = admitted(i);
      if (!health) return;
      const source = sources[i];
      if (input.status === 'fulfilled' && source.route && net?.commit) {
        return persist(i, source as Source & { route: AgentNetSharingRoute }, input.value, net.commit);
      }
      const previous = current.lists.get(source.key) ?? [];
      let result = input;
      if (result.status === 'fulfilled') try {
        const owners = new Map<string, string>();
        for (const [key, items] of current.lists) if (listed(key)) {
          if (!source.route && key !== source.key && key.startsWith(path + ':legacy:')) continue;
          for (const item of items) owners.set(item.shareId, key);
        }
        let rows = result.value;
        if (!received) for (const change of source.memberChanges ?? []) rows = applyMemberChange(rows as ProviderShareOwned[], change.member, change.status);
        const items = filterListedRows(rows, source.departed, received);
        const seen = new Set<string>();
        for (const row of items) {
          if (seen.has(row.shareId) || owners.has(row.shareId) && owners.get(row.shareId) !== source.key || claimedByOther(source, row.shareId)) {
            throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
          }
          seen.add(row.shareId);
          if (source.route) remember(source as Source & { route: AgentNetSharingRoute }, row);
        }
        if (received && source.route && net) for (const route of known) {
          if (route.memberId && sameOrigin(route, source.route) && !seen.has(route.resourceId)) net.retireGuest(route.resourceId);
        }
        result = { status: 'fulfilled', value: items };
      } catch (reason) {
        assertListScope();
        result = rejected(reason);
      }
      settle(i, source, health, previous, result);
    };
    const settle = (i: number, source: Source, health: Health, previous: Listed, result: Settled) => {
      values[i] = result;
      const next: Health = { ...health };
      if (result.status === 'fulfilled') {
        next.confirmed = requested; next.failed = undefined; next.failures = 0; next.evidenceRevision = revisions[i];
      } else {
        next.failed ??= requested; next.failures++;
        if (!isTransientProviderListFailure(result.reason)) { next.confirmed = undefined; next.evidenceRevision = revisions[i]; }
        deps.log.warn('provider share authority read failed', { source: source.route ? 'agent-net' : 'device-link', received,
          failureDurationMs: Math.max(0, Date.now() - next.failed.wall, performance.now() - next.failed.mono),
          retainedSnapshot: remainingAuthorityGraceMs(next.confirmed) > 0, ...classifyAgentNetSharingError(result.reason) });
      }
      current.health.set(source.key, next);
      if (result.status === 'fulfilled') current.lists.set(source.key, result.value);
      const remaining = remainingAuthorityGraceMs(next.confirmed);
      const shareIds = new Set<string>();
      if (!remaining) {
        for (const id of ids(current.lists.get(source.key))) shareIds.add(id);
        for (const route of known) if (sameOrigin(route, source.route)) shareIds.add(route.resourceId);
      }
      const isCurrent = () => { try { assertListScope(); } catch { return false; } return current.health.get(source.key) === next; };
      publishProviderShareAuthorityObservation({ received, shareIds, unavailableSources: remaining ? new Set() : new Set([source.key]),
        incomplete: result.status === 'rejected' || !remaining, isCurrent,
        ...(received && result.status === 'rejected' && remaining ? { retainedShareIds: ids(previous) } : {}) });
      if (result.status === 'fulfilled') {
        const previousShareIds = ids(previous);
        for (const route of known) if (sameOrigin(route, source.route)) previousShareIds.add(route.resourceId);
        const snapshot = { sourceKey: source.key, confirmedAt: next.confirmed, previousShareIds };
        publishProviderShareAuthorityObservation({ received, shareIds: new Set(), incomplete: !remaining, isCurrent,
          ...(received ? { receivedList: { ...snapshot, shares: result.value as ProviderShareReceived[] } }
            : { owned: { ...snapshot, shares: result.value as ProviderShareOwned[] } }) });
      }
    };

    const throttleOwner = directoryThrottleMembershipOf(deps.ownerScopeKey());
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12_000);
    let cursor = 0;
    try {
      await Promise.all(Array.from({ length: Math.min(4, sources.length) }, async () => {
        for (;;) {
          const i = cursor++;
          if (i >= sources.length) break;
          const source = sources[i];
          if (directoryRetryDeadline(throttleOwner, source.key)) { complete(i, rejected({ status: 429 })); continue; }
          try {
            assertListScope();
            if (controller.signal.aborted) throw new Error('AGENT_NET_DIRECTORY_DEADLINE');
            const value = await source.work(controller.signal);
            const parser = createProviderShareApi({ captureScope: () => ({ isCurrent: () => { assertListScope(); return true; } }),
              request: async () => value });
            const landed = complete(i, { status: 'fulfilled', value: received ? await parser.listReceived() : await parser.listOwned() });
            if (landed) await landed;
          } catch (reason) {
            const failure = reason as { status?: number; statusCode?: number; code?: string; retryAt?: number } | null | undefined;
            const status = failure?.statusCode ?? failure?.status;
            if (status !== 401 && status !== 403 && (status === 429 || failure?.code === 'RATE_LIMITED')) {
              assertListScope();
              const retryAt = failure?.retryAt;
              recordDirectoryRetryDeadline(throttleOwner, source.key, typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : Date.now() + 60_000);
            }
            const landed = complete(i, rejected(reason));
            if (landed) await landed;
          }
        }
      }));
    } finally {
      clearTimeout(timer);
      controller.abort();
      for (const source of sources) current.reads.delete(source);
    }
    assertListScope();
    const active = sources.map((source, i) => ({ source, i })).filter(({ source }) => !source.forgotten && current.health.has(source.key));
    for (const { source, i } of active) {
      if (revisions[i] < (current.health.get(source.key)!.evidenceRevision ?? 0)) values[i] = rejected(new Error('AGENT_NET_PROVIDER_LIST_SUPERSEDED'));
    }
    const usable = new Set<string>(), failed = new Set<string>(), budgets = new Map<string, number>(), healthAt = new Map<string, Health>();
    let retryAfterMs = 60_000;
    for (const { source } of active) {
      const health = current.health.get(source.key)!;
      const requestedBudget = remainingAuthorityGraceMs(health.confirmed, requested);
      if (Math.min(remainingAuthorityGraceMs(health.confirmed), requestedBudget) > 0) usable.add(source.key);
      const unconfirmedCommit = (health.invalidatedRevision ?? 0) > (health.evidenceRevision ?? 0);
      if (health.failed || unconfirmedCommit) {
        failed.add(source.key);
        if (!health.failed && unconfirmedCommit) retryAfterMs = Math.min(retryAfterMs, 5_000);
        if (health.failed) retryAfterMs = Math.min(retryAfterMs, 5_000 * 2 ** Math.min(4, Math.max(0, health.failures - 1)));
      }
      budgets.set(source.key, usable.has(source.key) ? requestedBudget : 0);
      healthAt.set(source.key, health);
    }
    const expectedSources = expected();
    const authorityCurrent = (sourceKey?: string) => {
      try {
        assertListScope();
        if (sourceKey !== undefined) return healthAt.has(sourceKey) && current.health.get(sourceKey) === healthAt.get(sourceKey);
        const now = expected();
        return now.size === expectedSources.size && [...now].every(key => expectedSources.has(key))
          && [...healthAt].every(([key, health]) => current.health.get(key) === health);
      } catch { return false; }
    };
    const unavailableSources = new Set(active.filter(({ source }) => !usable.has(source.key)).map(({ source }) => source.key));
    const queried = new Set(active.map(({ source }) => source.key));
    for (const key of queried) current.unqueried.delete(key);
    for (const key of [...current.unqueried.keys()]) if (listed(key) && !expectedSources.has(key)) current.unqueried.delete(key);
    for (const key of expectedSources) if (!queried.has(key)) {
      unavailableSources.add(key);
      const failures = (current.unqueried.get(key) ?? 0) + 1;
      current.unqueried.set(key, failures);
      retryAfterMs = Math.min(retryAfterMs, 5_000 * 2 ** Math.min(4, failures - 1));
    }
    const confirmed = new Set([...usable].filter(key => !failed.has(key)));
    const hasUnavailable = failed.size > 0 || unavailableSources.size > 0;
    const authorityIncomplete = discoveryPending || hasUnavailable || vaultSkipped;
    if (vaultSkipped) retryAfterMs = Math.min(retryAfterMs, 5_000);
    const publishUnavailable = (shareIds: ReadonlySet<string>) => publishProviderShareAuthorityObservation({ received, shareIds,
      incomplete: authorityIncomplete, unavailableSources, isCurrent: authorityCurrent });
    const refused = new Set<string>();
    for (const { source } of active) if (!usable.has(source.key)) {
      for (const id of ids(current.lists.get(source.key))) refused.add(id);
      for (const route of known) if (sameOrigin(route, source.route)) refused.add(route.resourceId);
    }
    publishUnavailable(refused);
    if (active.every(({ i }) => values[i].status === 'rejected') && !active.some(({ source }) => current.lists.has(source.key))) {
      throw new ProviderShareListUnavailableError([...refused], authorityCurrent, 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
    }
    const rows = new Map<string, Row>(), owners = new Map<string, string>(), unavailable = new Set<string>(), retained = new Set<string>();
    const shareBudgets: { shareId: string; remainingMs: number }[] = [];
    const invitationsByMember = new Map<string, ProviderShareInvitation>();
    for (const { source } of active) {
      if (!usable.has(source.key)) for (const route of known) if (sameOrigin(route, source.route)) unavailable.add(route.resourceId);
      const sourceItems = current.lists.get(source.key) ?? [];
      for (const item of sourceItems) {
        if (rows.has(item.shareId) || rows.size >= 10_000) {
          const all = new Set([...rows.keys(), ...active.flatMap(({ source: other }) => [...ids(current.lists.get(other.key))])]);
          publishUnavailable(all);
          throw new ProviderShareListUnavailableError([...all], authorityCurrent);
        }
        rows.set(item.shareId, item);
        owners.set(item.shareId, source.key);
        shareBudgets.push({ shareId: item.shareId, remainingMs: budgets.get(source.key) ?? 0 });
        if (failed.has(source.key)) retained.add(item.shareId);
        if (!usable.has(source.key)) unavailable.add(item.shareId);
      }
      if (received && usable.has(source.key)) {
        const sourceInvitations = (sourceItems as ListedWithInvitations).invitations;
        if (sourceInvitations) {
          for (const invitation of sourceInvitations) {
            if (!invitationsByMember.has(invitation.memberId)) {
              invitationsByMember.set(invitation.memberId, invitation);
            }
          }
        }
      }
    }
    const invitationsAuthoritative = received
      && active.some(({ source }) => usable.has(source.key))
      && active.every(({ source }) => usable.has(source.key) || (
        Boolean(source.route)
        && !((current.lists.get(source.key) as ListedWithInvitations | undefined)?.invitations?.length)
      ));
    const mergedInvitations = invitationsAuthoritative
      ? [...invitationsByMember.values()].filter(invitation => !rows.has(invitation.shareId))
      : undefined;
    assertListScope();
    const fresh = new Set(active.filter(({ i }) => values[i].status === 'fulfilled').map(({ source }) => source.key));
    if (received && !vaultSkipped && fresh.size > 0) onFresh?.(fresh);
    return { shares: [...rows.values()], ...(mergedInvitations !== undefined ? { invitations: mergedInvitations } : {}),
      unavailableShareIds: [...unavailable], shareBudgets, authorityCurrent,
      authoritySource: (shareId: string) => owners.get(shareId),
      authorityConfirmed: (sourceKey: string) => confirmed.has(sourceKey),
      ...authorityIncomplete ? { authorityIncomplete: true, retainedShareIds: [...retained] } : {},
      ...hasUnavailable || vaultSkipped ? { retryAfterMs } : {} };
  }

  function invalidate(received: boolean): void {
    const current = live();
    if (!current) return;
    const path = received ? PROVIDER_SHARE_RECEIVED_PATH : PROVIDER_SHARE_OWNED_PATH;
    const now = { wall: Date.now(), mono: performance.now() };
    for (const [key, health] of current.health) if (key.startsWith(path + '[') || key.startsWith(path + ':')) {
      const revision = health.revision + 1;
      current.health.set(key, { ...health, confirmed: undefined, failed: health.failed ?? now,
        failures: health.failures + 1, revision, evidenceRevision: revision, invalidatedRevision: revision });
    }
  }

  function forgetMember(memberId: string, route: AgentNetSharingRoute | null): void {
    const current = live();
    if (!current) return;
    const key = listKey(true, route), cached = current.lists.get(key);
    if (cached) current.lists.set(key, filterListedRows(cached, new Set([memberId]), true));
    for (const read of current.reads) if (read.key === key) read.departed.add(memberId);
  }

  function captureMemberCommit(memberId: string, route: AgentNetSharingRoute | null = null) {
    const key = listKey(false, route), captured = live();
    return captureProviderShareMemberCommitFrom(captured ? {
      key,
      state: { lists: captured.lists as Map<string, unknown[]>, providerListHealth: captured.health },
      current: () => live() === captured,
      recordChange(member, status) {
        for (const read of captured.reads) if (read.key === key) (read.memberChanges ??= []).push({ member, status });
      },
    } : undefined, memberId);
  }

  function sources(received: boolean): ReadonlyMap<string, string> {
    const path = received ? PROVIDER_SHARE_RECEIVED_PATH : PROVIDER_SHARE_OWNED_PATH, owners = new Map<string, string>();
    for (const [key, items] of live()?.lists ?? []) {
      if (key.startsWith(path + '[') || key.startsWith(path + ':')) for (const item of items) if (!owners.has(item.shareId)) owners.set(item.shareId, key);
    }
    return owners;
  }
  const sourceOf = (received: boolean, shareId: string) => sources(received).get(shareId);
  function sourceRoute(received: boolean, shareId: string): 'legacy' | 'agent-net' | 'unknown' {
    const current = live(), path = received ? PROVIDER_SHARE_RECEIVED_PATH : PROVIDER_SHARE_OWNED_PATH, holders: string[] = [];
    if (!current) return 'unknown';
    for (const [key, items] of current.lists) {
      if ((key.startsWith(path + '[') || key.startsWith(path + ':')) && items.some(item => item.shareId === shareId)) holders.push(key);
    }
    if (holders.length !== 1) return 'unknown';
    const [key] = holders as [string];
    if (key.startsWith(path + '[')) return 'agent-net';
    if (key !== listKey(received)) return 'unknown';
    const polled = current.polled.get(path);
    if (!polled?.has(key)) return 'unknown';
    for (const source of polled) {
      if (!source.startsWith(path + '[')) continue;
      const health = current.health.get(source);
      if (!health?.confirmed || health.failed || (health.invalidatedRevision ?? 0) > (health.evidenceRevision ?? 0)) return 'unknown';
    }
    return 'legacy';
  }

  return { aggregate, invalidate, forgetMember, captureMemberCommit, sources, sourceOf, sourceRoute, epoch: (): object | null => live() };
}

type HostAgentNetShareRoutes = ReturnType<typeof createHostAgentNetShareRoutes>;

export interface ProviderShareListAgentNetInput {
  open(check: () => void): Pick<HostAgentNetShareRoutes, 'routes' | 'services' | 'pinnedMember' | 'request' | 'remember' | 'rememberGuest' | 'retireGuest'
    | 'seedPersisted' | 'persistSeed'>;
  network: Pick<HostSharingNetwork, 'service' | 'encryptedActive' | 'allowLegacy'>;
  device(): string;
  writable(): boolean;
  assertWritable(): void;
}

export function providerShareListAgentNet(input: ProviderShareListAgentNetInput) {
  return (check: () => void): ProviderShareListAgentNet => {
    let writing = false;
    const routes = input.open(() => { check(); if (writing) input.assertWritable(); });
    const attempt = <T>(work: () => T): T => {
      writing = true;
      try { return work(); } finally { writing = false; }
    };
    const write = <T>(work: () => T, skipped: () => T): T => {
      if (!input.writable()) return skipped();
      try { return attempt(work); }
      catch (error) {
        if (!(error instanceof Error && error.message === 'AGENT_NET_SHARING_VAULT_CHANGED')) throw error;
        return attempt(work);
      }
    };
    const stored = (shareId: string) => routes.routes('provider-share').find(route => route.resourceId === shareId) ?? null;
    return {
      device: () => input.device(),
      selected: () => {
        const service = input.network.service();
        return service && { ...service, kind: 'provider-share', resourceId: 'pending-resource' };
      },
      active: () => input.network.encryptedActive(),
      allowsLegacy: () => input.network.allowLegacy(),
      known: () => routes.routes('provider-share'),
      services: () => routes.services(),
      hosts: route => Boolean(routes.pinnedMember(route)),
      read: async (route, path, signal) => {
        write(() => routes.persistSeed(route.v), () => {
          if (!routes.seedPersisted(route.v)) throw Object.assign(new Error('AGENT_NET_SHARING_VAULT_HELD'), { status: 503 });
        });
        return routes.request(route, path, { method: 'GET', signal });
      },
      rememberHost: (shareId, origin) => write(() => routes.remember({ ...origin, kind: 'provider-share', resourceId: shareId, guest: undefined }),
        () => stored(shareId)),
      rememberGuest: (route, memberId) => write(() => routes.rememberGuest(route, memberId), () => stored(route.resourceId)),
      rememberAliases: (route, aliases) => write(() => {
        const latest = stored(route.resourceId) ?? route;
        routes.remember({ ...latest, aliases: { ...latest.aliases, ...aliases(latest) } });
      }, () => {}),
      retireGuest: shareId => write(() => routes.retireGuest('provider-share', shareId), () => {}),
    };
  };
}

type Version = AgentNetSharingRoute['v'];

export interface ProviderShareListVaultView
  extends Pick<ProviderShareListAgentNet, 'device' | 'selected' | 'active' | 'allowsLegacy' | 'known' | 'services' | 'hosts'> {
  seedPersisted(version: Version): boolean;
  request(route: AgentNetSharingRoute, path: string, options: SharingRequestOptions, beforeSend?: () => void): Promise<unknown>;
}

export interface ProviderShareListVaultWrites extends ProviderShareListAgentNetWrites {
  persistSeed(version: Version): void;
}

export interface ProviderShareListVault {
  open(check: () => void): ProviderShareListVaultView;
  commit<T>(check: () => void, change: (writes: ProviderShareListVaultWrites) => T): Promise<T>;
}

export interface ProviderShareListVaultInput {
  vault: ProviderShareListVault;
  writable(): boolean;
  assertWritable(): void;
}

export const PROVIDER_SHARE_LIST_VAULT_NOTES = {
  open: 'open(check) 是只读口：不取锁，只读已落盘内容，任何写都拒绝；给名单的 device、selected、active、allowsLegacy、known、services、hosts、seedPersisted，以及发请求的 request（与 createHostAgentNetShareRoutes 同名方法同义，种子没落盘时 request 不得自建）。',
  commit: 'commit(check, change) 是经写闸的短事务：change 是同步函数，锁里不可能等网络；writes 提供 persistSeed、rememberHost、rememberGuest、rememberAliases、retireGuest（语义与 providerShareListAgentNet 现有写法相同，rememberAliases 的回调拿当时最新的路由）和当时最新的 known；返回 Promise，落盘失败就拒绝。',
  seed: '发网前，种子没落盘且可写时按版本各用一次短事务准备种子，同一轮读取共用；不可写（hold 等）时不写，种子已落盘就照常读，没落盘报 AGENT_NET_SHARING_VAULT_HELD。网络读取走 open 的 request，在锁外。',
  held: '每个来源的补存与清理在一次 commit 里落盘；不可写时保持原来的做法，不写，用已存的路由继续确认；可写但事务失败（含事务期间进 hold、写权转走）时该来源按失败处理。顶层的同步写方法一律拒绝，不能绕过事务。',
} as const;

export function providerShareListVaultAgentNet(input: ProviderShareListVaultInput) {
  return (check: () => void): ProviderShareListAgentNet => {
    const view = input.vault.open(check);
    const writeCheck = () => { check(); input.assertWritable(); };
    const seeds = new Map<Version, Promise<void>>();
    const readOnly = (): never => { throw new Error('AGENT_NET_SHARING_VAULT_READ_ONLY'); };
    const stored = (routes: readonly AgentNetSharingRoute[], shareId: string) => routes.find(route => route.resourceId === shareId) ?? null;
    return {
      device: () => view.device(),
      selected: () => view.selected(),
      active: () => view.active(),
      allowsLegacy: () => view.allowsLegacy(),
      known: () => view.known(),
      services: () => view.services(),
      hosts: route => view.hosts(route),
      read: async (route, path, signal) => {
        if (!input.vault.open(check).seedPersisted(route.v)) {
          if (!input.writable()) throw Object.assign(new Error('AGENT_NET_SHARING_VAULT_HELD'), { status: 503 });
          let seed = seeds.get(route.v);
          if (!seed) seeds.set(route.v, seed = input.vault.commit(writeCheck, writes => writes.persistSeed(route.v)));
          await seed;
        }
        return input.vault.open(check).request(route, path, { method: 'GET', signal });
      },
      rememberHost: readOnly,
      rememberGuest: readOnly,
      rememberAliases: readOnly,
      retireGuest: readOnly,
      async commit(change) {
        if (input.writable()) {
          await input.vault.commit(writeCheck, change);
          return;
        }
        const routes = input.vault.open(check).known();
        change({ known: () => routes, rememberHost: shareId => stored(routes, shareId), rememberGuest: route => stored(routes, route.resourceId),
          rememberAliases: () => {}, retireGuest: () => {} });
      },
    };
  };
}
