import type { IncomingMessage } from 'node:http';
import { AppError, invalidParams, notFound, permissionDenied } from '@cindy/device-link-sharing/errors';
import { createSharingRepositories, type LinkedProviderShare, type SharingStorage } from '@cindy/device-link-sharing/repositories';
import { createSharedTaskService } from '@cindy/device-link-sharing/shared-tasks';
import { createProviderShareService, type ProviderShareServiceOptions } from '@cindy/device-link-sharing/provider-shares';
import { createHash, randomUUID } from 'node:crypto';
import { ID_PATTERN, KEY_PATTERN, MAX_GRANT_LIFETIME_MS, type Delegation, type DelegationRequest, type DeviceCertificate } from '@cindy/agent-net-protocol';
import { verifyRequestProof } from './identity.js';

export interface SharingActor { accountId: string; deviceId: string; networkId: string; }
export interface SharingAuthenticationContext {
  rootPublicKey(networkId: string): string;
  /** Throws on replay. Asynchronous when replicas share the replay window. */
  remember(account: string, device: string, nonce: string): void | Promise<void>;
}
export interface AgentNetSharingOptions {
  /** A separate, audience-bound account identity surface. Full account access
   * tokens never authenticate business, member, media or datagram routes. */
  authenticate(req: IncomingMessage, body: Buffer, context: SharingAuthenticationContext): Promise<SharingActor>;
  providers: Omit<ProviderShareServiceOptions, 'hostStatus' | 'now'>;
  /** Accept linked Device Link provider shares (`linked-provider-shares-v1`); only the account sharing service does. */
  linkedProviderShares?: boolean;
}
/** Per network: the host's linked V1 shares, and the distinct guest devices waiting on one of them. */
export const MAX_LINKED_SHARES_PER_NETWORK = 256;
export const MAX_LINKED_SHARE_PENDING_GUESTS = 256;
/** Per-directory batch cap: kept at 128 so older host clients (which enforce <= 128) stay compatible while a time-sliced rotating window drains larger queues. */
export const MAX_DIRECTORY_DELEGATION_REQUESTS = 128;
/** Time slice for rotating an overflowing (>128) delegation-request window: stable within a slice so grant announces do not churn the approver, and advancing across slices so rejected head requests never starve others. */
export const DELEGATION_REQUEST_ROTATION_MS = 5_000;

export function selectDirectoryDelegationRequests(
  pending: readonly DelegationRequest[],
  nowMs: number,
  rotationMs = DELEGATION_REQUEST_ROTATION_MS,
): { requests: DelegationRequest[]; truncated: boolean } {
  if (pending.length <= MAX_DIRECTORY_DELEGATION_REQUESTS) {
    return { requests: [...pending], truncated: false };
  }
  const ordered = [...pending].reverse();
  const slice = Math.floor(Math.max(0, nowMs) / Math.max(1, rotationMs));
  const start = (slice * MAX_DIRECTORY_DELEGATION_REQUESTS) % ordered.length;
  const requests: DelegationRequest[] = [];
  for (let i = 0; i < MAX_DIRECTORY_DELEGATION_REQUESTS; i++) requests.push(ordered[(start + i) % ordered.length]);
  return { requests, truncated: true };
}
/** How long an unlinked share keeps its generation: past every lease and request it could have signed. */
const LINKED_SHARE_TOMBSTONE_MS = 2 * MAX_GRANT_LIFETIME_MS;
/**
 * A network another account owns on this relay (self-hosted-relay-plan.md §5.5) may belong to the peer region:
 * its certificate carries the account's own ID, the relay names that account `x:<region>:<ID>`.
 * The member certificate (signed by that network's root, held only by its owner) still has to match.
 */
export function sameAccount(member: { subject: string; tenant?: boolean }, accountId: string): boolean {
  if (member.subject === accountId) return true;
  const peer = /^x:(?:cn|global):(.+)$/.exec(accountId);
  return member.tenant === true && peer?.[1] === member.subject;
}
export interface SharingHost {
  storage: SharingStorage;
  /** Refresh the authenticated actor's network before reading authorization documents. */
  synchronize?(req: IncomingMessage, networkId: string): Promise<void>;
  /** `tenant`: the network another account owns on this relay. */
  member(req: IncomingMessage, bytes: Buffer): Promise<{ networkId: string; deviceId: string; subject: string; tenant?: boolean }>;
  hostStatus(deviceId: string, networkId: string): { online: boolean; capabilities: readonly string[] } | Promise<{ online: boolean; capabilities: readonly string[] }>;
  changed(networkIds: readonly string[]): void;
  requests(): DelegationRequest[];
  /** `admit` reruns inside the write (and on every retry) with the other unexpired requests; false refuses with 429. */
  /** `bySubject`: replace only this account's request for the device (device IDs are unique per account, not globally). */
  saveRequest(request: DelegationRequest, admit?: (pending: readonly DelegationRequest[]) => boolean, bySubject?: boolean): Promise<void>;
  grant(request: DelegationRequest): { rootPublicKey: string; certificate: DeviceCertificate; delegation?: Delegation; revoked?: boolean };
  remember(account: string, device: string, nonce: string): void | Promise<void>;
  /** Per-device request budget, applied once the identity is verified; throws to refuse. */
  admit?(actor: SharingActor): void;
  rootPublicKey(networkId: string): string;
  now(): number;
  grants?(networkId: string): Delegation[];
  memberCertificate?(networkId: string, deviceId: string): DeviceCertificate | undefined;
}
const text = (value: unknown): string => {
  if (typeof value !== 'string') throw invalidParams('Expected a string'); return value;
};
/** Authenticated CRUD reuses the V1 domain. A visitor gets membership in one
 * resource; only a certified physical host may create an authority namespace. */
export function createAgentNetSharing(options: AgentNetSharingOptions, host: SharingHost) {
  let cachedRevision: unknown;
  let authority: ReturnType<SharingStorage['read']> | undefined;
  const admissions = new Map<string, boolean>();
  const services = (scope: string, networkId?: string) => {
    const expectedRoot = networkId === undefined ? undefined : host.rootPublicKey(networkId);
    const storage: SharingStorage = networkId === undefined ? host.storage : {
      read: () => host.storage.read(),
      transaction: work => host.storage.transaction(draft => {
        // A write waiting in the queue can outlive the authenticated network.
        if (host.rootPublicKey(networkId) !== expectedRoot) throw permissionDenied('Network identity changed');
        return work(draft);
      }),
    };
    const repo = createSharingRepositories(storage, networkId);
    const state = host.storage.read();
    const bindings = new Map(state.bindings.filter(b => b.kind === 'provider-share' && b.networkId === scope)
      .map(b => [b.resourceId, b]));
    // Filter before the domain service starts live host queries, not after receiving its results.
    const listReceived = repo.providers.listReceived;
    repo.providers.listReceived = async guest => (await listReceived(guest)).filter(share => bindings.has(share.shareId));
    const statuses = new Map<string, Promise<{ online: boolean; capabilities: readonly string[] }>>();
    return { tasks: createSharedTaskService(repo.tasks, host.now),
      providers: createProviderShareService(repo.providers, { ...options.providers, now: host.now,
        async hostStatus(_account, deviceId) {
          const share = state.shares.find(s => s.hostDeviceId === deviceId && s.ownerAccountId === _account && bindings.has(s.shareId));
          const binding = share && bindings.get(share.shareId);
          if (!binding) return { online: false, capabilities: [] };
          const key = binding.networkId + '\0' + deviceId;
          let status = statuses.get(key);
          if (!status) { status = Promise.resolve(host.hostStatus(deviceId, binding.networkId)); statuses.set(key, status); }
          return status;
        } }) };
  };
  /** Only on a service that advertises linked shares; a native V2 resource with that ID always wins.
   * Scoped to `networkId` so another account linking a known V1 share ID in its own network never blocks the real host. */
  function linkedShare(state: ReturnType<SharingStorage['read']>, kind: string, id: string, networkId: string) {
    if (!options.linkedProviderShares || kind !== 'provider-share') return undefined;
    const row = state.linkedShares?.find(l => l.shareId === id && l.networkId === networkId && l.removedAt === undefined);
    return row && !state.shares.some(s => s.shareId === id) && !state.bindings.some(b => b.kind === 'provider-share' && b.resourceId === id) ? row : undefined;
  }
  async function linkShare(actor: SharingActor, shareId: string): Promise<{ shareId: string; linked: true }> {
    const expectedRoot = host.rootPublicKey(actor.networkId);
    await host.storage.transaction(async s => {
      if (host.rootPublicKey(actor.networkId) !== expectedRoot) throw permissionDenied('Network identity changed');
      if (s.shares.some(p => p.shareId === shareId) || s.bindings.some(b => b.kind === 'provider-share' && b.resourceId === shareId))
        throw new AppError('PROVIDER_SHARE_LINK_CONFLICT', 409, 'The share already belongs to this service');
      const rows = s.linkedShares = pruneTombstones(s.linkedShares ?? []);
      const existing = rows.find(l => l.shareId === shareId && l.networkId === actor.networkId);
      if (existing?.removedAt !== undefined) {
        // Linked again after a removal: continue from its generation, never reuse one an old lease still carries.
        if (rows.filter(l => l.networkId === actor.networkId && l.removedAt === undefined).length >= MAX_LINKED_SHARES_PER_NETWORK)
          throw new AppError('LINKED_SHARE_LIMIT', 429, 'Too many linked shares');
        Object.assign(existing, { networkId: actor.networkId, hostDeviceId: actor.deviceId, ownerAccountId: actor.accountId,
          linkedAt: host.now(), generation: nextGeneration(existing.generation) });
        delete existing.removedAt; return;
      }
      if (existing && existing.ownerAccountId !== actor.accountId)
        throw new AppError('PROVIDER_SHARE_LINK_CONFLICT', 409, 'The share is linked by another account');
      // Another computer of the account now hosts it: a new generation, so the previous host's leases stay withdrawn.
      if (existing) {
        if (existing.hostDeviceId !== actor.deviceId) { existing.hostDeviceId = actor.deviceId; existing.generation = nextGeneration(existing.generation); }
        existing.linkedAt = host.now(); return;
      }
      if (rows.filter(l => l.networkId === actor.networkId && l.removedAt === undefined).length >= MAX_LINKED_SHARES_PER_NETWORK)
        throw new AppError('LINKED_SHARE_LIMIT', 429, 'Too many linked shares');
      // A removed registration leaves its signed leases behind until they expire; a fresh generation keeps them dead.
      rows.push({ shareId, networkId: actor.networkId, hostDeviceId: actor.deviceId, ownerAccountId: actor.accountId, linkedAt: host.now(),
        generation: nextGeneration(0) });
    });
    return { shareId, linked: true };
  }
  /** Time-based so that it also exceeds any generation of a registration that was removed (and forgotten) earlier. */
  const nextGeneration = (previous: number) => Math.max(previous + 1, Math.floor(host.now()));
  const pruneTombstones = (rows: LinkedProviderShare[]) => rows.filter(l => l.removedAt === undefined || host.now() - l.removedAt < LINKED_SHARE_TOMBSTONE_MS);
  async function unlinkShare(actor: SharingActor, shareId: string): Promise<{ removed: boolean }> {
    let removed = false;
    await host.storage.transaction(async s => {
      const rows = pruneTombstones(s.linkedShares ?? []);
      const row = rows.find(l => l.shareId === shareId && l.networkId === actor.networkId && l.ownerAccountId === actor.accountId && l.removedAt === undefined);
      if (row) { row.removedAt = host.now(); removed = true; }
      if (removed || rows.length !== (s.linkedShares ?? []).length) s.linkedShares = rows;
    });
    return { removed };
  }
  let resourceRevision: unknown;
  let privateResources = new Set<string>();
  function ownsResource(kind: string, id: string) {
    const revision = host.storage.revision?.();
    if (!host.storage.revision || resourceRevision !== revision) {
      privateResources = new Set(host.storage.read().bindings.map(b => b.kind + '/' + b.resourceId));
      resourceRevision = revision;
    }
    return privateResources.has(kind + '/' + id);
  }
  function authorized(d: Delegation): boolean {
    if (!d.scope) return true; // Original datagram-only owner delegation.
    const revision = host.storage.revision?.();
    if (!authority || !host.storage.revision || cachedRevision !== revision) {
      authority = host.storage.read(); cachedRevision = revision; admissions.clear();
    }
    const cached = admissions.get(d.signature);
    if (cached !== undefined) return cached;
    const request = host.requests().find(r => r.id === d.id && r.guestSigningKey === d.guestSigningKey
      && r.guestTransportKey === d.guestTransportKey && r.expiresAt > host.now() && r.kind === d.kind
      && r.resourceId === d.resourceId && r.networkId === d.networkId && r.hostDeviceId === d.hostDeviceId
      && r.guestDeviceId === d.guestDeviceId && r.scope.memberId === d.scope!.memberId
      && r.scope.memberVersion === d.scope!.memberVersion && r.scope.guestSubject === d.scope!.guestSubject);
    const allowed = !!request && d.expiresAt <= request.expiresAt && check(d, authority);
    if (admissions.size >= 4096) admissions.clear();
    admissions.set(d.signature, allowed); return allowed;
  }
  function check(d: Pick<Delegation, 'kind' | 'resourceId' | 'networkId' | 'hostDeviceId' | 'guestDeviceId' | 'scope'>, state: ReturnType<SharingStorage['read']>): boolean {
    // A linked V1 share has no member book here: its host device signs only guests its V1 share admits,
    // and removing the link withdraws every lease at once (`changed` closes their sessions).
    const linked = linkedShare(state, d.kind, d.resourceId, d.networkId);
    if (linked) return linked.hostDeviceId === d.hostDeviceId && d.scope?.memberVersion === linked.generation;
    const binding = state.bindings.find(b => b.kind === d.kind && b.resourceId === d.resourceId && b.networkId === d.networkId);
    if (!binding) return false;
    if (d.kind === 'shared-task') {
      const task = state.tasks.find(t => t.sharedTaskId === d.resourceId && t.hostDeviceId === d.hostDeviceId && t.status === 'active');
      return !!task?.guests.some(g => g.status === 'joined' && g.memberId === d.scope!.memberId
        && g.accountId === d.scope!.guestSubject && g.version === d.scope!.memberVersion && g.deviceIds.includes(d.guestDeviceId));
    }
    const share = state.shares.find(s => s.shareId === d.resourceId && s.hostDeviceId === d.hostDeviceId && s.status === 'active');
    return !!share?.members.some(m => m.status === 'active' && m.memberId === d.scope!.memberId
      && m.guestKey === d.scope!.guestSubject && m.version === d.scope!.memberVersion && m.deviceIds.includes(d.guestDeviceId));
  }
  async function handle(req: IncomingMessage, bytes: Buffer): Promise<unknown> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/^\/api\/agent-net\/(?:private-sharing|sharing)/, '');
    const method = req.method ?? 'GET';
    const actor = await options.authenticate(req, bytes, { rootPublicKey: host.rootPublicKey, remember: host.remember });
    if (!actor || typeof actor.accountId !== 'string' || typeof actor.deviceId !== 'string'
      || !actor.accountId || !actor.deviceId || typeof actor.networkId !== 'string' || !ID_PATTERN.test(actor.networkId))
      throw new AppError('UNAUTHORIZED', 401, 'Verified network/device identity required');
    host.admit?.(actor);
    await host.synchronize?.(req, actor.networkId);
    let input: Record<string, unknown> = {};
    if (bytes.length) {
      try { input = JSON.parse(bytes.toString('utf8')); } catch { throw invalidParams('Invalid JSON'); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidParams('Expected an object');
    }
    const body = (keys: readonly string[]) => {
      if (Object.keys(input).some(key => !keys.includes(key))) throw invalidParams('Unexpected fields'); return input;
    };
    const inNetwork = (kind: Delegation['kind'], id: string) => host.storage.read().bindings.some(binding =>
      binding.kind === kind && binding.resourceId === id && binding.networkId === actor.networkId);
    const scoped = (kind: Delegation['kind'], id: string | undefined) => { if (!id || !inNetwork(kind, id)) throw notFound(); };
    const repositories = createSharingRepositories(host.storage);
    const digest = (value: unknown) => createHash('sha256').update(text(value)).digest('hex');
    let networkId: string | undefined;
    const certified = async () => {
      const member = await host.member(req, bytes);
      if (member.deviceId !== actor.deviceId || member.networkId !== actor.networkId || !sameAccount(member, actor.accountId)) throw permissionDenied('Network/account/device identity mismatch');
      networkId = member.networkId; return services(actor.networkId, networkId);
    };
    const ordinary = services(actor.networkId);
    let result: unknown;
    if ((path === '/provider-shares/delegations/prepare' || path === '/provider-shares/delegations/check') && method === 'POST') {
      body(['shareId', 'memberId', 'guestDeviceId', 'executorDeviceId']);
      const shareId = text(input.shareId), memberId = text(input.memberId), guestDeviceId = text(input.guestDeviceId), executorDeviceId = text(input.executorDeviceId);
      if (![shareId, memberId, guestDeviceId, executorDeviceId].every(value => ID_PATTERN.test(value))) throw invalidParams('Invalid executor request');
      scoped('provider-share', shareId); await certified();
      const share = await repositories.providers.findShare(shareId);
      if (!share || share.ownerAccountId !== actor.accountId || ![share.hostDeviceId, executorDeviceId].includes(actor.deviceId)) throw permissionDenied();
      const prepare = path.endsWith('/prepare');
      if (prepare && actor.deviceId !== share.hostDeviceId) throw permissionDenied();
      const certificate = host.memberCertificate?.(actor.networkId, executorDeviceId);
      const grants = (host.grants?.(actor.networkId) ?? []).filter(d => d.kind === 'provider-share' && d.scope?.memberId === memberId
        && d.resourceId === shareId && d.guestDeviceId === guestDeviceId && d.hostDeviceId === share.hostDeviceId
        && authorized(d) && d.expiresAt > host.now()).sort((a, b) => b.expiresAt - a.expiresAt);
      const delegation = grants[0];
      if (prepare) {
        if (!delegation || !certificate || certificate.deviceId === share.hostDeviceId
          || certificate.subject !== delegation.issuerCertificate.subject) throw notFound();
        result = { delegation, executorCertificate: certificate };
      } else {
        const executor = delegation?.executors?.find(e => e.certificate.deviceId === executorDeviceId && e.expiresAt > host.now()
          && e.certificate.signingKey === certificate?.signingKey && e.certificate.transportKey === certificate.transportKey);
        result = delegation && executor ? { active: true, ownerDeviceId: share.hostDeviceId, generation: executor.generation,
          expiresAt: executor.expiresAt, delegation, executorCertificate: executor.certificate } : { active: false };
      }
    } else if ((path === '/transport' || path === '/transport/status') && method === 'POST') {
      const status = path.endsWith('/status');
      body(status ? ['id', 'signingKey', 'transportKey'] : ['kind', 'resourceId', 'memberId', 'signingKey', 'transportKey']);
      const signingKey = text(input.signingKey), transportKey = text(input.transportKey);
      const validKey = (key: string) => KEY_PATTERN.test(key) && Buffer.from(key, 'base64url').toString('base64url') === key;
      if (!validKey(signingKey) || !validKey(transportKey)) throw invalidParams('Invalid public key');
      const header = req.headers['x-agent-net-applicant'];
      let proof: unknown;
      try { if (typeof header !== 'string' || header.length > 1024) throw new Error();
        proof = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')); } catch { throw permissionDenied('Applicant proof required'); }
      if (!verifyRequestProof(signingKey, proof, method, req.url ?? '/', bytes, host.now())) throw permissionDenied('Invalid applicant proof');
      await host.remember(actor.accountId, actor.deviceId, proof.nonce);
      let request: DelegationRequest | undefined;
      if (status) {
        request = host.requests().find(r => r.id === text(input.id) && r.guestDeviceId === actor.deviceId
          && r.scope.guestSubject === actor.accountId && r.guestSigningKey === signingKey && r.guestTransportKey === transportKey);
        if (!request || request.expiresAt <= host.now() || !check(request, host.storage.read())) throw notFound();
        if (request.networkId !== actor.networkId) throw notFound();
      } else {
        const kind = input.kind, resourceId = text(input.resourceId), memberId = text(input.memberId);
        if ((kind !== 'shared-task' && kind !== 'provider-share') || !ID_PATTERN.test(resourceId) || !ID_PATTERN.test(memberId))
          throw invalidParams('Invalid resource');
        const linked = linkedShare(host.storage.read(), kind, resourceId, actor.networkId);
        if (linked) {
          // The member book is the V1 share's. Stage the possession-proved CSR for the host device, which
          // signs it only for a guest its own V1 share admits; the relay pins the account and device.
          const now = host.now();
          const waiting = host.requests().filter(r => r.networkId === linked.networkId && r.kind === 'provider-share'
            && r.resourceId === resourceId && r.expiresAt > now);
          const existing = waiting.find(r => r.guestDeviceId === actor.deviceId && r.scope.memberId === memberId
            && r.scope.guestSubject === actor.accountId && r.guestSigningKey === signingKey && r.guestTransportKey === transportKey
            && r.hostDeviceId === linked.hostDeviceId && r.scope.memberVersion === linked.generation);
          // A place is a request of the current registration (host and generation) still waiting for its signature;
          // requests left from an earlier registration can never be signed and hold none. Checked again inside the
          // write, so concurrent new guests cannot both take the last place.
          const waitingForSignature = (r: DelegationRequest) => r.networkId === linked.networkId && r.kind === 'provider-share'
            && r.resourceId === resourceId && r.expiresAt > now && r.hostDeviceId === linked.hostDeviceId
            && r.scope.memberVersion === linked.generation && !host.grant(r).delegation;
          // A guest is its device within its account: device IDs are unique per account only, so another account claiming the
          // same ID is a different guest and never replaces (or shares a place with) this one.
          const own = (r: DelegationRequest) => r.guestDeviceId === actor.deviceId && r.scope.guestSubject === actor.accountId;
          // No new place: renewing a signed request with the same keys, or replacing this guest's own waiting request.
          const exempt = (!!existing && !!host.grant(existing).delegation) || waiting.some(r => own(r) && waitingForSignature(r));
          const unsignedGuests = (pending: readonly DelegationRequest[]) => new Set(pending.filter(r => !own(r) && waitingForSignature(r))
            .map(r => r.guestDeviceId + '\0' + r.scope.guestSubject)).size;
          const admit = (pending: readonly DelegationRequest[]) => exempt || unsignedGuests(pending) < MAX_LINKED_SHARE_PENDING_GUESTS;
          if (!admit(waiting)) throw new AppError('TOO_MANY_REQUESTS', 429, 'Too many pending guests');
          request = { id: existing && !host.grant(existing).revoked ? existing.id : randomUUID(), kind: 'provider-share', resourceId,
            hostDeviceId: linked.hostDeviceId, networkId: linked.networkId, scope: { memberId, guestSubject: actor.accountId, memberVersion: linked.generation },
            guestDeviceId: actor.deviceId, guestSigningKey: signingKey, guestTransportKey: transportKey,
            requestedAt: now, expiresAt: now + MAX_GRANT_LIFETIME_MS };
          await host.saveRequest(request, admit, true); host.changed([linked.networkId]);
          const grant = host.grant(request);
          result = { id: request.id, status: grant.delegation ? 'ready' : 'pending', networkId: request.networkId,
            rootPublicKey: grant.rootPublicKey, certificate: grant.certificate, ...(grant.delegation ? { delegation: grant.delegation } : {}) };
          return result;
        }
        scoped(kind, resourceId);
        const repo = createSharingRepositories(host.storage);
        const row = kind === 'shared-task' ? await repo.tasks.find(resourceId) : await repo.providers.findShare(resourceId);
        if (!row) throw notFound();
        const attached = kind === 'shared-task' ? await ordinary.tasks.connectDevice(actor, resourceId, memberId, row.hostDeviceId)
          : await ordinary.providers.connectDevice(actor, resourceId, memberId, row.hostDeviceId);
        if (!attached) throw notFound();
        const state = host.storage.read();
        const binding = state.bindings.find(b => b.kind === kind && b.resourceId === resourceId);
        const member = kind === 'shared-task' ? state.tasks.find(t => t.sharedTaskId === resourceId)?.guests.find(g => g.memberId === memberId)
          : state.shares.find(s => s.shareId === resourceId)?.members.find(m => m.memberId === memberId);
        if (!binding || !member) throw notFound();
        const scope = { memberId, guestSubject: actor.accountId, memberVersion: member.version };
        const existing = host.requests().find(r => r.networkId === actor.networkId && r.kind === kind && r.resourceId === resourceId && r.guestDeviceId === actor.deviceId
          && r.scope.memberId === memberId && r.scope.memberVersion === member.version && r.guestSigningKey === signingKey && r.guestTransportKey === transportKey);
        const requestedAt = host.now();
        request = { id: existing && !host.grant(existing).revoked ? existing.id : randomUUID(), kind, resourceId, hostDeviceId: row.hostDeviceId,
          networkId: binding.networkId, scope, guestDeviceId: actor.deviceId, guestSigningKey: signingKey, guestTransportKey: transportKey,
          requestedAt, expiresAt: requestedAt + MAX_GRANT_LIFETIME_MS };
        if (!check(request, state)) throw notFound();
        await host.saveRequest(request); host.changed([binding.networkId]);
      }
      const grant = host.grant(request);
      result = { id: request.id, status: grant.delegation ? 'ready' : 'pending', networkId: request.networkId,
        rootPublicKey: grant.rootPublicKey, certificate: grant.certificate, ...(grant.delegation ? { delegation: grant.delegation } : {}) };
    } else if (path === '/shared-tasks' && method === 'GET') result = { sharedTasks: (await ordinary.tasks.list(actor)).filter(row => inNetwork('shared-task', row.sharedTaskId)) };
    else if (path === '/shared-tasks' && method === 'POST') {
      body(['sessionId', 'title', 'sessionSource']); const { tasks } = await certified();
      const sessionSource = input.sessionSource === undefined || input.sessionSource === null
        ? input.sessionSource
        : text(input.sessionSource);
      const row = await tasks.create(actor, text(input.sessionId), text(input.title), sessionSource);
      result = { sharedTaskId: row.sharedTaskId, revision: row.revision };
    } else if (path === '/shared-tasks/join' && method === 'POST') {
      body(['invitation', 'displayName']);
      scoped('shared-task', (await repositories.tasks.findInvitation(digest(input.invitation)))?.sharedTaskId);
      result = await ordinary.tasks.join(actor, text(input.invitation), text(input.displayName));
    } else if (/^\/shared-tasks\/[^/]+(?:\/.*)?$/.test(path)) {
      const parts = path.split('/').slice(2).map(decodeURIComponent), [id, action] = parts;
      scoped('shared-task', id);
      if (parts.length === 1 && method === 'GET') result = await ordinary.tasks.get(actor, id);
      else if (action === 'leave' && parts.length === 2 && method === 'POST') {
        body([]); result = await ordinary.tasks.depart(actor, id);
      } else if (method === 'POST') {
        body([]); const { tasks } = await certified();
        if (action === 'invites' && parts.length === 2) result = await tasks.invite(actor, id);
        else if (action === 'close' && parts.length === 2) result = await tasks.close(actor, id);
        else if (action === 'members' && parts.length === 4 && parts[3] === 'remove') result = await tasks.depart(actor, id, parts[2]);
        else throw notFound();
      } else throw notFound();
    } else if (path === '/provider-shares' && method === 'GET') result = { shares: (await (await certified()).providers.listOwner(actor)).filter(row => inNetwork('provider-share', row.shareId)) };
    else if (path === '/provider-shares/links' && method === 'POST') {
      body(['providerId', 'providerLabel', 'deviceName', 'identityCard']);
      result = await (await certified()).providers.createLink(actor, input as Parameters<typeof ordinary.providers.createLink>[1]);
    } else if (path === '/provider-shares/preview' && method === 'POST') {
      body(['invitation']); scoped('provider-share', (await repositories.providers.findLink(digest(input.invitation)))?.shareId);
      result = await ordinary.providers.preview(actor, input.invitation);
    } else if (path === '/provider-shares/requests' && method === 'POST') {
      body(['invitation', 'identityCard']); scoped('provider-share', (await repositories.providers.findLink(digest(input.invitation)))?.shareId);
      result = await ordinary.providers.createRequest(actor, input.invitation, input.identityCard);
    } else if (path === '/provider-shares/received' && method === 'GET') result = { shares: await ordinary.providers.listReceived(actor) };
    else if (options.linkedProviderShares && path === '/provider-shares/linked' && method === 'POST') {
      // Only a certified device of the actor's own network: the host of a V1 share registers where its guests may reach it.
      body(['shareId']); const shareId = text(input.shareId);
      if (!ID_PATTERN.test(shareId)) throw invalidParams('Invalid share');
      await certified(); result = await linkShare(actor, shareId);
    } else if (options.linkedProviderShares && /^\/provider-shares\/linked\/[^/]+\/remove$/.test(path) && method === 'POST') {
      body([]); const shareId = decodeURIComponent(path.split('/')[3]);
      if (!ID_PATTERN.test(shareId)) throw invalidParams('Invalid share');
      await certified(); result = await unlinkShare(actor, shareId);
    } else {
      const parts = path.split('/').slice(1).map(decodeURIComponent);
      if (parts[0] !== 'provider-shares') throw notFound();
      const [, group, id, action] = parts;
      if (group === 'requests' && id) scoped('provider-share', (await repositories.providers.findRequest(id))?.shareId);
      if ((group === 'members' || group === 'received') && id) scoped('provider-share', (await repositories.providers.findMember(id))?.shareId);
      if (group === 'requests' && parts.length === 3 && method === 'GET') result = await ordinary.providers.getRequest(actor, id);
      else if (method === 'POST' && parts.length === 4) {
        body([]);
        if (group === 'requests' && action === 'withdraw') result = await ordinary.providers.withdraw(actor, id);
        else if (group === 'received' && action === 'leave') result = await ordinary.providers.leave(actor, id);
        else {
          const { providers } = await certified();
          if (group === 'requests' && action === 'approve') result = await providers.approve(actor, id);
          else if (group === 'requests' && action === 'reject') result = await providers.reject(actor, id);
          else if (group === 'members' && (action === 'pause' || action === 'resume' || action === 'remove'))
            result = await providers.setMemberStatus(actor, id, action);
          else throw notFound();
        }
      } else throw notFound();
    }
    if (method !== 'GET' && !path.startsWith('/transport') && path !== '/provider-shares/preview') host.changed([actor.networkId]);
    return result;
  }
  function pendingRequestsFor(networkId: string, deviceId: string): DelegationRequest[] {
    const state = host.storage.read();
    return host.requests().filter(r => r.networkId === networkId && r.hostDeviceId === deviceId
      && r.expiresAt > host.now() && check(r, state)
      && (host.grant(r).delegation?.expiresAt ?? 0) < r.expiresAt - 30_000);
  }
  function requestsFor(networkId: string, deviceId: string, rotationMs = DELEGATION_REQUEST_ROTATION_MS): DelegationRequest[] {
    return selectDirectoryDelegationRequests(pendingRequestsFor(networkId, deviceId), host.now(), rotationMs).requests;
  }
  function requestsWindowFor(networkId: string, deviceId: string, rotationMs = DELEGATION_REQUEST_ROTATION_MS): { requests: DelegationRequest[]; truncated: boolean } {
    return selectDirectoryDelegationRequests(pendingRequestsFor(networkId, deviceId), host.now(), rotationMs);
  }
  return { handle, authorized, requestsFor, requestsWindowFor, pendingRequestsFor, ownsResource };
}
