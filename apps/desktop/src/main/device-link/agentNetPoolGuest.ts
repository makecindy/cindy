import type { RunUsageRecord } from '../remote-agent/host/runHost.js';
import type { Delegation, DelegationRequest } from '@cindy/agent-net-protocol';
import { parseProviderSharePeer, providerShareGuestPeer } from '@cindy/device-link';

export interface PoolGuest {
  resourceId: string;
  memberId: string;
  memberVersion: number;
  guestSubject: string;
  sourceMemberId: string;
  sourceDeviceId: string;
  key: string;
  generation: string;
  models: string[] | null;
  limit: number | null;
}

interface PoolPorts {
  owner(): string;
  host(): string;
  network(shareId: string): string | undefined;
  proof(peer: string, shareId: string): Delegation | null;
  source(peer: string): { providerId: string; shareId: string; memberId: string } | null;
  approvals(): readonly { shareId: string; memberId: string; deviceId: string; key: string;
    state: string; id: string; decidedAt?: number }[];
  revoke(matches: (controller: string) => boolean): void;
}

type Grant = PoolGuest & { owner: string; shareId: string; upstream: string; expires: number; deadline: number };
const grants = new Map<string, Grant>();
const active = new Map<string, number>();
const ttl = 40_000;
let ports: PoolPorts | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

export function configureAgentNetPoolGuests(next: PoolPorts | null) {
  clearAgentNetPoolGuests();
  ports = next;
}

function current(grant: Grant) {
  return grant.expires > Date.now() && grant.deadline > performance.now() && grant.owner === ports?.owner();
}

function scheduleExpiry() {
  clearTimeout(timer);
  if (!grants.size) return;
  let delay = ttl;
  for (const grant of grants.values()) delay = Math.min(delay, grant.expires - Date.now(), grant.deadline - performance.now());
  timer = setTimeout(() => remove(grant => !current(grant)), Math.max(1, Math.ceil(delay)));
  timer.unref?.();
}

function remove(matches: (grant: Grant) => boolean) {
  const revoked = new Set<string>();
  for (const [id, grant] of grants) {
    if (!matches(grant)) continue;
    revoked.add(id);
    grants.delete(id);
  }
  scheduleExpiry();
  if (revoked.size) ports?.revoke(controller => {
    const peer = parseProviderSharePeer(controller);
    return peer?.role === 'guest' && revoked.has(peer.shareId);
  });
}

export function clearAgentNetPoolGuests() {
  remove(() => true);
}

export function revokeAgentNetPoolGuests(match: (controller: string) => boolean, key?: string) {
  remove(grant => (!key || grant.key === key) && match(grant.upstream));
}

export function setAgentNetPoolGuests(shareId: string, routes: readonly PoolGuest[]) {
  if (!ports) return;
  const owner = ports.owner();
  const incoming = new Map<string, Grant>();
  for (const row of routes) {
    if (!row.resourceId?.startsWith('pool-') || !row.guestSubject || !row.memberId
      || !Number.isSafeInteger(row.memberVersion) || row.memberVersion < 1
      || !(row.models === null || (Array.isArray(row.models) && row.models.every(model => typeof model === 'string')))
      || !(row.limit === null || (Number.isSafeInteger(row.limit) && row.limit > 0))) continue;
    const upstream = providerShareGuestPeer(shareId, row.sourceMemberId, row.sourceDeviceId);
    incoming.set(row.resourceId, { ...row, owner, shareId, upstream,
      expires: Date.now() + ttl, deadline: performance.now() + ttl });
  }
  remove(old => {
    if (old.shareId !== shareId) return false;
    const next = incoming.get(old.resourceId);
    return !next || !current(old) || next.generation !== old.generation || next.upstream !== old.upstream
      || next.guestSubject !== old.guestSubject || next.memberId !== old.memberId || next.key !== old.key
      || next.memberVersion !== old.memberVersion || next.limit !== old.limit
      || JSON.stringify(next.models) !== JSON.stringify(old.models);
  });
  for (const [id, grant] of incoming) {
    if (!grants.has(id) || grants.get(id)?.shareId === shareId) grants.set(id, grant);
  }
  scheduleExpiry();
}

function authority(grant: Grant, proof: DelegationRequest | Delegation) {
  if (!ports || !current(grant) || proof.kind !== 'provider-share' || proof.resourceId !== grant.resourceId
    || proof.hostDeviceId !== ports.host() || proof.networkId !== ports.network(grant.shareId)
    || proof.expiresAt <= Date.now() || proof.scope?.memberId !== grant.memberId
    || proof.scope.memberVersion !== grant.memberVersion || proof.scope.guestSubject !== grant.guestSubject) return null;
  const access = ports.source(grant.upstream);
  if (!access || access.shareId !== grant.shareId || access.memberId !== grant.sourceMemberId) return null;
  return ports.approvals().some(row => row.shareId === grant.shareId && row.memberId === grant.sourceMemberId
    && row.deviceId === grant.sourceDeviceId && row.key === grant.key && row.state === 'approved'
    && row.decidedAt !== undefined && grant.generation === row.id + '-' + row.decidedAt) ? access : null;
}

export function authorizeAgentNetPoolGuest(request: DelegationRequest): boolean {
  const grant = grants.get(request.resourceId);
  return !!grant && !!authority(grant, request);
}

export function isAgentNetPoolGuest(controller: string) {
  const peer = parseProviderSharePeer(controller);
  return peer?.role === 'guest' && peer.shareId.startsWith('pool-');
}

export function agentNetPoolGuest(controller: string) {
  const peer = parseProviderSharePeer(controller);
  if (!ports || peer?.role !== 'guest') return null;
  const grant = grants.get(peer.shareId);
  if (!grant || grant.memberId !== peer.memberId) return null;
  const proof = ports.proof(controller, grant.shareId);
  if (!proof || proof.guestDeviceId !== peer.deviceId) return null;
  const access = authority(grant, proof);
  return access ? { access, grant } : null;
}

export function poolModelAllowed(controller: string, model: string) {
  if (!isAgentNetPoolGuest(controller)) return true;
  const guest = agentNetPoolGuest(controller);
  return !!guest && (guest.grant.models === null || guest.grant.models.includes(model));
}

export function capturePoolExecution(controller: string,
  record: (shareId: string, memberId: string, sample: RunUsageRecord) => void) {
  if (!isAgentNetPoolGuest(controller)) return undefined;
  const guest = agentNetPoolGuest(controller);
  if (!guest) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Pool access revoked');
  const { owner, generation } = guest.grant;
  return {
    current: () => owner === ports?.owner() && agentNetPoolGuest(controller)?.grant.generation === generation,
    recordGuestUsage: (_: string, sample: RunUsageRecord) => {
      if (owner === ports?.owner()) record(guest.access.shareId, guest.access.memberId, sample);
    },
  };
}

export function beginPoolTurn(controller: string, complete: (finish: () => Promise<void>, local: true) => void) {
  const guest = agentNetPoolGuest(controller);
  if (!guest) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Pool authorization expired');
  const { owner, upstream, limit } = guest.grant;
  const key = JSON.stringify([owner, upstream]);
  const count = active.get(key) ?? 0;
  if (limit !== null && count >= limit) throw new Error('[REMOTE_AGENT_BUSY] Pool executor is full');
  active.set(key, count + 1);
  let done = false;
  complete(async () => {
    if (done) return;
    done = true;
    const remaining = (active.get(key) ?? 1) - 1;
    if (remaining) active.set(key, remaining);
    else active.delete(key);
  }, true);
}
