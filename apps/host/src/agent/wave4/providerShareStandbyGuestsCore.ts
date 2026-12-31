import {
  isProviderSharePeer, parseProviderSharePeer, parseRemoteAgentRequest, providerShareGuestPeer,
  ProviderShareScopeChangedError, type RemoteAgentRequest,
} from '@cindy/device-link';
import {
  classifyStandbySyncFailure, createStandbySyncBackoff, expectedErrorsForStandbyProbe, STANDBY_PREPARE_BACKOFF_MAX_ENTRIES,
} from '../../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';

type Grant = Extract<RemoteAgentRequest, { op: 'delegate' }>;
type Guard = { current(): void; check(): void; signal: AbortSignal };
type Task = { peer: string; sessionId: string; ownerDeviceId: string; generation: string };
type Lease = Task & { nonce: string; availability: boolean; standbyOnly: boolean };
type Approval = { active: true; generation: string; ownerDeviceId: string; expiresAt: number };
type Member = { joinedAt: number; pendingCleanup?: boolean };
type Snapshot = { version: string; member: Member | null; size: number };
type Assignment = Pick<Grant, 'shareId' | 'memberId' | 'guestDeviceId' | 'sessionId' | 'model' | 'providerId'> &
  { executorDeviceId: string; generation: string; expiresAt: number; reshare?: unknown };
type Preparation = { joinedAt: number | null; ownerDeviceId?: string; groupProviderId?: string;
  allowFast?: boolean; revision?: number; assignments: Assignment[] };
type Options = { beforeSend(): void; signal: AbortSignal; expectedErrors?: readonly { status: number }[] };
type Identity = { memberId: string; guestDeviceId: string };
type Execution = { sessionId: string; generation: string; executionId?: string };
type Mode = 'open' | 'live' | 'cleanup';

export interface StandbyGuestsScope {
  readonly owner: string;
  readonly device: string;
  readonly endpoint: string;
  readonly signal: AbortSignal;
  guard(): Guard;
  route(peer: string): { ownerDeviceId: string; revision: string } | null;
  enabled(): boolean;
  pending(): readonly string[];
  read(peer: string): Snapshot;
  replace(peer: string, version: string, member: Member | null, beforeWrite: () => void): Promise<string>;
  cleanup(peer: string, reapproved: boolean, guard: Guard): Promise<void>;
  prepare(shareId: string, input: Identity, options: Options): Promise<Preparation>;
  accept(shareId: string, input: Identity & Execution, options: Options): Promise<void>;
  complete(shareId: string, input: Execution, options: Options): Promise<void>;
}

export interface StandbyLeases {
  leases(): Lease[];
  invalidate(peer: string, session: string, nonce: string, guard: Guard): void;
  applyAvailability(owner: string, request: Grant, approval: Approval, guard: Guard): Promise<boolean>;
}

function requireValue(value: unknown): asserts value {
  if (!value) throw new Error('Invalid standby guest state');
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0;
}

function guest(peer: string, device: string) {
  const parsed = parseProviderSharePeer(peer);
  requireValue(parsed?.role === 'guest' && parsed.deviceId !== device &&
    peer === providerShareGuestPeer(parsed.shareId, parsed.memberId, parsed.deviceId));
  return parsed;
}

function validated(data: Preparation, peer: ReturnType<typeof guest>, owner: string, device: string, now: number) {
  const { joinedAt, assignments, groupProviderId, revision, allowFast } = data;
  requireValue(joinedAt === null || (Number.isSafeInteger(joinedAt) && joinedAt >= 0));
  requireValue(Array.isArray(assignments) && assignments.length <= 512 && (joinedAt !== null || !assignments.length));
  requireValue(data.ownerDeviceId === owner || (data.ownerDeviceId === undefined && !assignments.length));
  const jobs = new Map<string, { request: Grant; approval: Approval }>();
  for (const row of assignments) {
    requireValue(row.shareId === peer.shareId && row.memberId === peer.memberId && row.guestDeviceId === peer.deviceId &&
      row.executorDeviceId === device && !jobs.has(row.sessionId) && identifier(row.generation) &&
      Number.isSafeInteger(row.expiresAt) && row.expiresAt > now);
    if (row.reshare !== undefined) continue;
    requireValue(identifier(groupProviderId) && typeof allowFast === 'boolean' && typeof revision === 'number' &&
      Number.isSafeInteger(revision) && revision >= 0);
    const request = parseRemoteAgentRequest({
      op: 'delegate', action: 'grant', shareId: row.shareId, memberId: row.memberId, guestDeviceId: row.guestDeviceId,
      providerId: row.providerId, model: row.model, sessionId: row.sessionId, generation: row.generation,
      fastPolicy: { group: groupProviderId, revision, allowFast },
    });
    requireValue(request.op === 'delegate' && request.sessionId === row.sessionId && request.generation === row.generation);
    jobs.set(row.sessionId, { request, approval: { active: true, generation: row.generation, ownerDeviceId: owner, expiresAt: row.expiresAt } });
  }
  return { joinedAt, jobs };
}

export function createStandbyGuestsCore(scope: StandbyGuestsScope, live: () => StandbyGuestsScope | null,
  leases: () => StandbyLeases, now: () => number, mono: () => number = now) {
  const { owner, device, endpoint, signal } = scope;
  const backoff = createStandbySyncBackoff({ now, maxEntries: STANDBY_PREPARE_BACKOFF_MAX_ENTRIES });
  const flights = new Map<string, Promise<void>>();

  function assertLive(guard: Guard) {
    signal.throwIfAborted();
    guard.signal.throwIfAborted();
    guard.current();
    if (live() !== scope || scope.owner !== owner || scope.device !== device || scope.endpoint !== endpoint) {
      throw new ProviderShareScopeChangedError();
    }
  }

  function pin(peer: string, guard: Guard) {
    assertLive(guard);
    const parsed = guest(peer, device);
    const route = scope.route(peer);
    if (!route) return;
    const { ownerDeviceId, revision } = route;
    requireValue(identifier(revision) && identifier(ownerDeviceId) && !isProviderSharePeer(ownerDeviceId) &&
      ownerDeviceId !== device && ownerDeviceId !== parsed.deviceId);
    const current = () => {
      assertLive(guard);
      const latest = scope.route(peer);
      if (latest?.revision !== revision || latest.ownerDeviceId !== ownerDeviceId) throw new ProviderShareScopeChangedError();
    };
    const check = () => { guard.check(); current(); };
    return { parsed, ownerDeviceId, key: JSON.stringify([peer, ownerDeviceId, revision]),
      guard: { current, check, signal: guard.signal } };
  }

  function read(peer: string) {
    const { version, member, size } = scope.read(peer);
    requireValue(identifier(version) && Number.isSafeInteger(size) && size >= 0);
    requireValue(member === null || (Number.isSafeInteger(member.joinedAt) && member.joinedAt >= 0 &&
      (member.pendingCleanup === undefined || typeof member.pendingCleanup === 'boolean')));
    return { version, member: member && { ...member }, size };
  }

  async function prepare(peer: string, mode: Mode, parent: Guard) {
    const pinned = pin(peer, parent);
    if (!pinned || (mode === 'open' && !scope.enabled())) return;
    const { parsed, ownerDeviceId, key, guard } = pinned;
    const port = leases();
    const previous = port.leases().filter(row => row.peer === peer);
    const active = previous.filter(row => row.availability);
    const { member, version, size } = read(peer);
    const mustCheck = active.length || (member && !member.pendingCleanup && previous.some(row => !row.standbyOnly));
    if (mode !== 'live' && !mustCheck && backoff.remaining(key) > 0) return;
    const existing = flights.get(key);
    if (existing) {
      await existing;
      guard.current();
      return;
    }
    let expected = version;
    const stable = () => {
      guard.current();
      requireValue(leases() === port && read(peer).version === expected);
    };
    const check = () => { guard.check(); stable(); };
    const bound = { current: stable, check, signal: guard.signal };
    async function save(value: Member | null) {
      check();
      const next = await scope.replace(peer, expected, value, check);
      requireValue(identifier(next) && next !== expected);
      expected = next;
      stable();
    }
    async function run() {
      check();
      let response: Preparation;
      try {
        response = await scope.prepare(parsed.shareId, { memberId: parsed.memberId, guestDeviceId: parsed.deviceId },
          { beforeSend: check, signal: guard.signal, expectedErrors: expectedErrorsForStandbyProbe(backoff.kind(key)) });
      } catch (error) {
        stable();
        const kind = classifyStandbySyncFailure(error);
        if (kind === 'not_found') {
          for (const row of active) {
            check();
            port.invalidate(peer, row.sessionId, row.nonce, bound);
          }
        }
        if (kind && mode !== 'live' && !mustCheck) backoff.fail(key, kind);
        throw error;
      }
      stable();
      const receivedWall = now();
      const receivedMono = mono();
      const { joinedAt, jobs } = validated(response, parsed, ownerDeviceId, device, receivedWall);
      const cleanup = member && (member.pendingCleanup || member.joinedAt !== joinedAt);
      if (cleanup) {
        await save({ joinedAt: joinedAt ?? member.joinedAt, pendingCleanup: true });
        check();
        await scope.cleanup(peer, joinedAt !== null, bound);
        await save(joinedAt === null ? null : { joinedAt });
      } else if (!member && joinedAt !== null) {
        requireValue(size < 20_000);
        await save({ joinedAt });
      }
      for (const row of active) {
        if (jobs.get(row.sessionId)?.approval.generation !== row.generation) {
          check();
          port.invalidate(peer, row.sessionId, row.nonce, bound);
        }
      }
      for (const [id, job] of jobs) {
        check();
        const row = port.leases().find(item => item.peer === peer && item.sessionId === id);
        const prior = previous.find(item => item.sessionId === id);
        requireValue(!row || (row.availability && row.nonce === prior?.nonce && row.generation === job.approval.generation));
        requireValue(row || !prior || cleanup || (prior.availability && prior.generation !== job.approval.generation));
        const wall = now();
        const left = Math.min(job.approval.expiresAt - wall, receivedMono + job.approval.expiresAt - receivedWall - mono());
        requireValue(Math.floor(left) > 0);
        await port.applyAvailability(ownerDeviceId, job.request, { ...job.approval, expiresAt: wall + Math.floor(left) }, bound);
        stable();
      }
      backoff.success(key);
    }
    const pending = Promise.resolve().then(run);
    flights.set(key, pending);
    try { await pending; } finally { flights.delete(key); }
  }

  async function refreshStandbyGuests() {
    const guard = scope.guard();
    assertLive(guard);
    const active = new Set(leases().leases().filter(row => row.availability).map(row => row.peer));
    const pending = new Set<string>();
    let incomplete = false;
    let failure: { error: unknown } | undefined;
    try {
      for (const peer of scope.pending()) if (!active.has(peer)) pending.add(peer);
    } catch (error) { failure = { error }; }
    const sync = async (peer: string, mode: Mode) => {
      try { await prepare(peer, mode, guard); }
      catch (error) {
        assertLive(guard);
        if (error instanceof ProviderShareScopeChangedError) throw error;
        incomplete = true;
      }
    };
    for (const peer of active) await sync(peer, 'live');
    assertLive(guard);
    if (failure) throw failure.error;
    for (const peer of pending) await sync(peer, 'cleanup');
    return !incomplete;
  }

  async function send(task: Readonly<Task>, guard: Guard, action: 'accept' | 'complete', executionId?: string) {
    const pinned = pin(task.peer, guard);
    requireValue(pinned && task.ownerDeviceId === pinned.ownerDeviceId && identifier(task.generation) && identifier(task.sessionId));
    const { parsed } = pinned;
    const options = { beforeSend: pinned.guard.check, signal: guard.signal };
    const input = { sessionId: task.sessionId, generation: task.generation, ...(executionId ? { executionId } : {}) };
    pinned.guard.check();
    if (action === 'accept') {
      await scope.accept(parsed.shareId, { ...input, memberId: parsed.memberId, guestDeviceId: parsed.deviceId }, options);
    } else {
      requireValue(identifier(executionId));
      await scope.complete(parsed.shareId, input, options);
    }
    pinned.guard.current();
  }

  return {
    refreshStandbyGuests,
    prepare: (peer: string, _session: string, guard: Guard) => prepare(peer, 'open', guard),
    accept: (task: Readonly<Task>, guard: Guard, execution?: string) => send(task, guard, 'accept', execution),
    complete: (task: Readonly<Task>, execution: string) => send(task, scope.guard(), 'complete', execution),
  };
}
