import { createHash, randomUUID } from 'node:crypto';
import { ID_PATTERN, type Delegation } from '@cindy/agent-net-protocol';
import { invalidParams, notFound, permissionDenied } from '@cindy/device-link-sharing/errors';
import type { ProviderPoolRoute, SharingState } from '@cindy/device-link-sharing/repositories';
import { PROVIDER_SHARE_MAX_MEMBER_DEVICES } from '@cindy/device-link-sharing/provider-shares';
import { verifyCertificate, verifySignature } from './identity.js';
import type { SharingActor, SharingHost } from './sharing.js';

type Snapshot<T> = T extends readonly (infer U)[] ? readonly Snapshot<U>[] :
  T extends object ? { readonly [K in keyof T]: Snapshot<T[K]> } : T;
type State = Snapshot<SharingState>;
type Route = Snapshot<ProviderPoolRoute>;

export const isPoolResource = (id: string) => /^pool-[0-9a-f-]{36}$/.test(id);

function id(value: unknown) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw invalidParams('Invalid pool identifier');
  return value;
}

function entries(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw) || raw.length > 512 || raw.some(x => !x || typeof x !== 'object' || Array.isArray(x))) {
    throw invalidParams('Invalid pool entries');
  }
  return raw;
}

function policy(input: Record<string, unknown>) {
  const { models, limit } = input;
  if (limit !== null && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0)) throw invalidParams('Invalid limit');
  if (models !== null && (!Array.isArray(models) || models.length > 512 ||
    models.some(m => typeof m !== 'string' || !m.trim() || m.length > 512))) throw invalidParams('Invalid models');
  return { models: models === null ? null : [...new Set<string>(models)].sort(), limit };
}

function directory(state: State) {
  const networks = new Map(state.bindings.filter(b => b.kind === 'provider-share').map(b => [b.resourceId, b.networkId]));
  const shares = new Map(state.shares.filter(s => s.status === 'active' && networks.has(s.shareId)).map(s => [s.shareId, s]));
  function chain(row: Pick<Route, 'shareId' | 'sourceShareId' | 'sourceMemberId' | 'memberId'>) {
    const group = shares.get(row.shareId), source = shares.get(row.sourceShareId);
    if (!group || !source || group.ownerAccountId === source.ownerAccountId
      || !networks.get(source.shareId)?.startsWith('account:') || !networks.get(group.shareId)?.startsWith('account:')) return;
    const owner = source.members.find(m => m.memberId === row.sourceMemberId && m.guestKey === group.ownerAccountId
      && m.status === 'active' && m.deviceIds.includes(group.hostDeviceId));
    const guest = group.members.find(m => m.memberId === row.memberId && m.status === 'active');
    if (!owner || !guest || guest.guestKey === source.ownerAccountId) return;
    return { group, source, owner, guest, networkId: networks.get(source.shareId)! };
  }
  function resolve(row: Route) {
    const result = chain(row);
    if (result && result.group.hostDeviceId === row.sourceDeviceId && result.networkId === row.networkId
      && result.owner.version === row.sourceVersion && result.guest.version === row.memberVersion) return result;
  }
  function owned(actor: SharingActor, shareId: string) {
    const share = shares.get(shareId);
    if (!share || actor.networkId !== networks.get(shareId) || share.ownerAccountId !== actor.accountId
      || share.hostDeviceId !== actor.deviceId) throw permissionDenied();
  }
  return { networks, chain, resolve, owned };
}

export function* activePoolRoutes(state: State) {
  if (!state.poolRoutes?.length) return;
  const { resolve } = directory(state);
  for (const row of state.poolRoutes) {
    if (!row.approval) continue;
    const current = resolve(row);
    if (current) yield { ...current, row, resourceId: row.approval.resourceId };
  }
}

export function authorizedPoolGrant(state: State,
  grant: Pick<Delegation, 'networkId' | 'resourceId' | 'guestDeviceId' | 'hostDeviceId' | 'scope'>) {
  for (const { resourceId, row, source, guest } of activePoolRoutes(state)) {
    if (resourceId === grant.resourceId) return grant.networkId === row.networkId && grant.hostDeviceId === source.hostDeviceId
      && grant.scope?.guestSubject === guest.guestKey && grant.scope.memberId === guest.memberId
      && grant.scope.memberVersion === guest.version && guest.deviceIds.includes(grant.guestDeviceId);
  }
  return false;
}

export async function poolTransport(host: SharingHost, actor: SharingActor, resourceId: string, memberId: string) {
  const find = (state: State) => {
    for (const route of activePoolRoutes(state)) {
      if (route.resourceId === resourceId && route.networkId === actor.networkId && route.guest.memberId === memberId
        && route.guest.guestKey === actor.accountId) return route;
    }
    throw notFound();
  };
  const route = find(host.storage.read());
  if (!route.guest.deviceIds.includes(actor.deviceId)) {
    await host.storage.transaction(async state => {
      const current = find(state);
      const devices = state.shares.find(s => s.shareId === current.group.shareId)!.members.find(m => m.memberId === memberId)!.deviceIds;
      if (!devices.includes(actor.deviceId)) {
        if (devices.length >= PROVIDER_SHARE_MAX_MEMBER_DEVICES) throw permissionDenied();
        devices.push(actor.deviceId);
      }
    });
  }
  return { hostDeviceId: route.source.hostDeviceId, version: route.guest.version, networkId: route.networkId };
}

function publish(host: SharingHost, state: SharingState, actor: SharingActor, shareId: string, input: Record<string, unknown>[]) {
  const book = directory(state);
  book.owned(actor, shareId);
  const prior = state.poolRoutes ?? [];
  const next = prior.filter(r => r.shareId !== shareId && book.resolve(r));
  const unique = new Set<string>();
  for (const entry of input) {
    const keys = { shareId, memberId: id(entry.memberId), sourceShareId: id(entry.sourceShareId), sourceMemberId: id(entry.sourceMemberId) };
    const key = createHash('sha256').update('provider-group-reshare\0' + shareId + '\0' + keys.memberId).digest('hex').slice(0, 32);
    const identity = key + '\0' + keys.sourceShareId;
    if (unique.has(identity)) throw invalidParams('Duplicate pool entry');
    unique.add(identity);
    const constraints = policy(entry);
    const current = book.chain(keys);
    if (!current) continue;
    const pin = entry.pin as { certificate?: unknown; signature?: unknown } | undefined;
    const cert = host.memberCertificate?.(actor.networkId, actor.deviceId);
    const payload = JSON.stringify(['cindy-agent-net/pool-route/1', shareId, keys.memberId, current.networkId,
      host.rootPublicKey(current.networkId), current.source.hostDeviceId, current.source.providerId]);
    if (!cert || !verifyCertificate(host.rootPublicKey(actor.networkId), pin?.certificate, host.now())
      || pin.certificate.networkId !== actor.networkId || pin.certificate.deviceId !== actor.deviceId
      || pin.certificate.signingKey !== cert.signingKey || pin.certificate.transportKey !== cert.transportKey
      || typeof pin.signature !== 'string' || !verifySignature(cert.signingKey, payload, pin.signature)) {
      throw permissionDenied('Invalid pool route proof');
    }
    const old = prior.find(row => row.key === key && row.sourceShareId === keys.sourceShareId && row.sourceMemberId === keys.sourceMemberId);
    const row: ProviderPoolRoute = { ...keys, ...constraints, key, pin: { certificate: cert, signature: pin.signature }, memberVersion: current.guest.version,
      sourceDeviceId: actor.deviceId, sourceVersion: current.owner.version, networkId: current.networkId };
    if (old?.approval && book.resolve(old) && old.sourceDeviceId === row.sourceDeviceId
      && old.sourceVersion === row.sourceVersion && old.memberVersion === row.memberVersion
      && old.networkId === row.networkId) {
      row.approval = old.approval;
    }
    next.push(row);
  }
  if (state.poolDecisions) {
    const active = new Set(state.shares.filter(s => s.status === 'active').map(s => s.shareId));
    state.poolDecisions = state.poolDecisions.filter(d => active.has(d.sourceShareId) && active.has(d.shareId));
  }
  state.poolRoutes = next;
  return { routes: [] };
}

function approve(state: SharingState, actor: SharingActor, sourceShareId: string, input: Record<string, unknown>[]) {
  const book = directory(state);
  book.owned(actor, sourceShareId);
  const approvals = new Map<string, { generation: string; approvedAt: number }>();
  for (const entry of input) {
    const identity = [id(entry.sourceMemberId), id(entry.sourceDeviceId), id(entry.key)].join('\0');
    if (approvals.has(identity) || typeof entry.approvedAt !== 'number' || !Number.isSafeInteger(entry.approvedAt)) {
      throw invalidParams('Invalid pool approval');
    }
    approvals.set(identity, { generation: id(entry.generation), approvedAt: entry.approvedAt });
  }
  const decisions = state.poolDecisions ??= [];
  const known = new Map(decisions.filter(d => d.sourceShareId === sourceShareId).map(d => [d.key, d]));
  const present = new Set(input.map(entry => entry.key));
  for (const decision of known.values()) if (!present.has(decision.key)) decision.revoked = true;
  const routes = [];
  for (const row of state.poolRoutes ?? []) {
    if (row.sourceShareId !== sourceShareId) continue;
    const current = book.resolve(row);
    const approval = approvals.get([row.sourceMemberId, row.sourceDeviceId, row.key].join('\0'));
    if (!current || !approval || approval.approvedAt < Math.max(current.guest.joinedAt, current.owner.joinedAt)) {
      delete row.approval;
      continue;
    }
    const prior = known.get(row.key);
    if (prior && (prior.generation === approval.generation
      ? prior.revoked || prior.sourceJoinedAt !== current.owner.joinedAt || prior.guestJoinedAt !== current.guest.joinedAt
      : approval.approvedAt <= prior.approvedAt)) {
      delete row.approval;
      continue;
    }
    if (!prior || prior.generation !== approval.generation) {
      const decision = { sourceShareId, shareId: row.shareId, key: row.key, ...approval, revoked: false,
        sourceJoinedAt: current.owner.joinedAt, guestJoinedAt: current.guest.joinedAt };
      if (prior) Object.assign(prior, decision);
      else decisions.push(decision);
    }
    if (row.approval?.generation !== approval.generation) {
      row.approval = { resourceId: 'pool-' + randomUUID(), generation: approval.generation };
    }
    const { memberId, memberVersion, sourceMemberId, sourceDeviceId, key, models, limit } = row;
    routes.push({ ...row.approval, memberId, memberVersion, sourceMemberId, sourceDeviceId, key, models, limit,
      guestSubject: current.guest.guestKey });
  }
  return { routes };
}

export async function attachPoolRoutes<T extends { memberId: string; shareId: string }>(
  host: SharingHost, actor: SharingActor, shares: T[],
) {
  const wanted = new Map(shares.map(s => [s.shareId, s.memberId]));
  const matching = (state: State) => {
    const visible = new Set(state.bindings.filter(b => b.kind === 'provider-share' && b.networkId === actor.networkId)
      .map(b => b.resourceId));
    return [...activePoolRoutes(state)].filter(({ row, guest }) => visible.has(row.shareId)
      && wanted.get(row.shareId) === guest.memberId && guest.guestKey === actor.accountId);
  };
  const statuses = new Map<string, Promise<boolean>>();
  const available = await Promise.all(matching(host.storage.read()).map(async ({ resourceId, source, networkId, row }) => {
    const { hostDeviceId, providerId } = source;
    const key = networkId + '\0' + hostDeviceId;
    let status = statuses.get(key);
    if (!status) {
      status = Promise.resolve(host.hostStatus(hostDeviceId, networkId)).then(s => s.online);
      statuses.set(key, status);
    }
    return { shareId: row.shareId, route: { resourceId, networkId, memberId: row.memberId, hostDeviceId, providerId, pin: row.pin,
      rootPublicKey: host.rootPublicKey(networkId), hostDeviceOnline: await status } };
  }));
  const active = new Set(available.length ? matching(host.storage.read()).map(r => r.resourceId) : []);
  return shares.map(share => {
    const poolRoutes = available.filter(row => row.shareId === share.shareId && active.has(row.route.resourceId)).map(r => r.route);
    return poolRoutes.length ? { ...share, poolRoutes } : { ...share, poolRoutes: undefined };
  });
}

export function poolNetworks(state: State, actor: SharingActor) {
  const owned = new Set(state.bindings.filter(b => b.kind === 'provider-share' && b.networkId === actor.networkId).map(b => b.resourceId));
  return new Set([actor.networkId, ...(state.poolRoutes ?? []).filter(row => owned.has(row.shareId)).map(row => row.networkId)]);
}

export async function poolRequest(host: SharingHost, actor: SharingActor, action: string, input: Record<string, unknown>) {
  if (!actor.networkId.startsWith('account:')) throw permissionDenied();
  if (action === 'received') {
    const [share] = await attachPoolRoutes(host, actor, [{ shareId: id(input.shareId), memberId: id(input.memberId) }]);
    return { routes: share.poolRoutes ?? [] };
  }
  const root = host.rootPublicKey(actor.networkId);
  const items = entries(input.entries);
  const { result, changed } = await host.storage.transaction(async state => {
    if (root !== host.rootPublicKey(actor.networkId)) throw permissionDenied();
    const before = new Map(state.poolRoutes?.map(row => [row.approval?.resourceId, row.networkId]));
    const result = action === 'publish' ? publish(host, state, actor, id(input.shareId), items)
      : action === 'approve' ? approve(state, actor, id(input.sourceShareId), items) : undefined;
    if (!result) throw notFound();
    for (const row of state.poolRoutes ?? []) before.delete(row.approval?.resourceId);
    before.delete(undefined);
    return { result, changed: [...new Set(before.values())] };
  });
  if (changed.length) host.changed(changed);
  return result;
}
