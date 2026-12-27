import { randomUUID } from 'node:crypto';
import {
  isProviderSharePeer, parseProviderSharePeer, parseRemoteAgentRequest, providerShareGuestPeer, type RemoteAgentRequest,
} from '@cindy/device-link';

type Delegate = Extract<RemoteAgentRequest, { op: 'delegate' }>;
type Standby = Extract<RemoteAgentRequest, { op: 'standby-admit' }>;
type Release = Extract<RemoteAgentRequest, { op: 'direct-release' }>;
type Access = Readonly<{ shareId: string; memberId: string; providerId: string }>;
type Input = { shareId: string; memberId: string; guestDeviceId: string; executorDeviceId: string };
type Approval = { active: true; generation: string; ownerDeviceId: string; expiresAt: number; proofId?: string };
type Guard = { current(): void; check(): void; signal: AbortSignal };
type Complete = (finish: () => Promise<void>, countsLocally?: true) => void;
type Identity = { peer: string; sessionId: string; ownerDeviceId: string; generation: string; cleanupEpoch: number };
type Deadline = { wallUntil: number; monoUntil: number };
type Permit = NonNullable<Delegate['standby']> & { token: string; proofId: string };
type Lease = Identity & Deadline & {
  nonce: string;
  access: Access;
  model: string;
  availability: boolean;
  linkedShareAgentNet?: true;
  controlEpoch: number;
  providerEpoch: string;
  standby?: Permit;
  source?: { sessionId: string; token: string; agentKind: Standby['agentKind']; generation: string };
};
type Receipt = Identity & Deadline & { availability: boolean; receiptSessionId?: string };
type Pending = Identity & { only: boolean; admission?: true };
type Reservation = { active: boolean; until: number; provider: string };

export interface ShareLeaseScope {
  readonly owner: string;
  readonly device: string;
  readonly signal: AbortSignal;
  control(): { enabled: boolean; epoch: number; revoked(owner: string): boolean };
  provider(id: string, model: string): { allowed: boolean; epoch: string };
  fence(peer: string): 'none' | 'clean' | 'pending_cleanup' | 'unreadable';
  proof(input: Input, generation?: string, linked?: boolean): Approval | null;
  check(input: Input, generation: string, options: { linkedShareAgentNet?: boolean; signal: AbortSignal }):
    Promise<Approval | { active: false }>;
  running(): Promise<ReadonlyMap<string, number> | null>;
  origin(peer: string, session: string, owner: string, beforeWrite: () => void): void;
  receive(peer: string, session: string, owner: string, policy: NonNullable<Delegate['fastPolicy']>, beforeWrite: () => void): Promise<void>;
  suppress(peer: string, session: string, owner: string, group: string, beforeWrite: () => void): void;
  availability: {
    prepare(peer: string, session: string, guard: Guard): Promise<void>;
    accept(task: Readonly<Identity>, guard: Guard, execution?: string): Promise<void>;
    complete(task: Readonly<Identity>, execution: string): Promise<void>;
  };
}

const key = (peer: string, id: string) => JSON.stringify([peer, id]);
const unavailable = () => new Error('[REMOTE_AGENT_UNAVAILABLE] Delegation unavailable');
function ensure(value: unknown): asserts value {
  if (!value) throw unavailable();
}
function busy(): never {
  throw new Error('[REMOTE_AGENT_BUSY] Standby capacity unavailable');
}
function trim<T>(entries: Map<string, T>, limit: number) {
  while (entries.size > limit) entries.delete(entries.keys().next().value!);
}
function identity({ peer, sessionId, ownerDeviceId, generation, cleanupEpoch }: Identity) {
  return Object.freeze({ peer, sessionId, ownerDeviceId, generation, cleanupEpoch });
}

export function createShareLeaseCore(scope: ShareLeaseScope, live: () => ShareLeaseScope | null,
  clock = { wall: Date.now, mono: () => performance.now() }) {
  const { owner, device, signal } = scope;
  const leases = new Map<string, Lease>();
  const pending = new Map<string, Pending>();
  const blocked = new Map<string, { device: string; epoch: number; active: boolean }>();
  const history = new Map<string, 'delegation-expired' | 'delegation-revoked'>();
  const receipts = new Map<string, Receipt>();
  const reservations = new Map<string, Reservation>();
  let version = 0;
  const alive = () => !signal.aborted && live() === scope && scope.owner === owner && scope.device === device;
  const expired = (row: Deadline) => row.wallUntil <= clock.wall() || row.monoUntil <= clock.mono();
  const clear = (peer: string) => ['none', 'clean'].includes(scope.fence(peer));
  const check = (guard: Guard) => {
    guard.signal.throwIfAborted();
    guard.check();
    ensure(alive());
  };
  signal.addEventListener('abort', () => {
    leases.clear();
    pending.clear();
    blocked.clear();
    receipts.clear();
    reservations.clear();
    history.clear();
  }, { once: true });

  function release(id: string) {
    if (reservations.delete(id)) version++;
  }

  function retire(row: Lease, reason: 'expired' | 'revoked', retain = true) {
    const id = key(row.peer, row.sessionId);
    if (leases.get(id) !== row) return;
    leases.delete(id);
    release(id);
    if (retain) {
      const receipt: Receipt = {
        ...identity(row), availability: row.availability,
        wallUntil: Math.min(row.wallUntil, clock.wall()) + 300_000,
        monoUntil: Math.min(row.monoUntil, clock.mono()) + 300_000,
        ...(row.source ? { generation: row.source.generation, receiptSessionId: row.source.sessionId } : {}),
      };
      if (!expired(receipt)) receipts.set(row.nonce, receipt);
      trim(receipts, 20_000);
    }
    if (row.standby) removeChildren(row.standby.token, reason, retain);
    if (![...leases.values()].some(r => r.peer === row.peer)) {
      history.set(row.peer, reason === 'expired' ? 'delegation-expired' : 'delegation-revoked');
      trim(history, 2048);
    }
  }

  function removeChildren(token: string, reason: 'expired' | 'revoked', retain: boolean) {
    for (const row of leases.values()) if (row.source?.token === token) retire(row, reason, retain);
  }

  function prune() {
    ensure(alive());
    for (const row of leases.values()) if (expired(row)) retire(row, 'expired');
    for (const [nonce, receipt] of receipts) if (expired(receipt)) receipts.delete(nonce);
    for (const [id, row] of reservations) if (!row.active && row.until <= clock.mono()) release(id);
  }

  function input(peer: string) {
    const guest = parseProviderSharePeer(peer);
    ensure(guest?.role === 'guest' && guest.deviceId !== device);
    return { shareId: guest.shareId, memberId: guest.memberId, guestDeviceId: guest.deviceId, executorDeviceId: device };
  }

  function allowed(row: Lease) {
    const control = scope.control();
    const provider = scope.provider(row.access.providerId, row.model);
    return !blocked.get(row.peer)?.active && clear(row.peer) && control.enabled && !control.revoked(row.ownerDeviceId) &&
      provider.allowed && provider.epoch === row.providerEpoch && control.epoch === row.controlEpoch &&
      !expired(row) && alive();
  }

  function proven(row: Lease) {
    const proof = scope.proof(input(row.peer), undefined, row.linkedShareAgentNet);
    return proof?.active === true && proof.ownerDeviceId === row.ownerDeviceId && !!proof.generation &&
      proof.expiresAt > clock.wall() && proof.proofId && (!row.standby || row.standby.proofId === proof.proofId);
  }

  function anchor(peer: string, session: string) {
    const row = leases.get(key(peer, session));
    return row?.standby && proven(row) && allowed(row) ? row : undefined;
  }

  function task(peer: string, session: string) {
    if (!alive()) return;
    prune();
    const row = leases.get(key(peer, session));
    if (!row || row.standby?.only || !allowed(row)) return;
    if (row.source && anchor(peer, row.source.sessionId)?.standby?.token !== row.source.token) return;
    return row;
  }

  function capacity(id: string, only: boolean) {
    const slots = new Set([...leases.keys(), ...pending.keys()]);
    if (!slots.has(id) && slots.size >= 512) busy();
    if (!only) return;
    let count = 0;
    for (const k of slots) if (k !== id && (leases.get(k)?.standby?.only || pending.get(k)?.only)) count++;
    if (count >= 128) busy();
  }

  function ownerMatches(peer: string, ownerDeviceId: string) {
    return [...leases.values(), ...pending.values()].every(r => r.peer !== peer || r.ownerDeviceId === ownerDeviceId);
  }

  async function delegate(ownerDeviceId: string, value: Delegate, guard: Guard,
    availability?: Approval) {
    check(guard);
    ensure(ownerDeviceId && !isProviderSharePeer(ownerDeviceId) && ownerDeviceId !== device);
    const request = parseRemoteAgentRequest(value.action === 'revoke' ?
      { ...value, standby: undefined, linkedShareAgentNet: undefined } : value);
    ensure(request.op === 'delegate' && request.guestDeviceId !== ownerDeviceId);
    const { shareId, memberId, guestDeviceId, generation, providerId, sessionId, model, standby, fastPolicy } = request;
    const peer = providerShareGuestPeer(shareId, memberId, guestDeviceId);
    const subject = input(peer);
    const id = key(peer, sessionId);
    prune();
    const previous = leases.get(id);
    const prior = pending.get(id);
    if (request.action !== 'grant') {
      if (prior && prior.ownerDeviceId === ownerDeviceId && prior.generation === generation) pending.delete(id);
      if (!previous || previous.ownerDeviceId !== ownerDeviceId || previous.generation !== generation) return false;
      if (request.action === 'disarm-standby') {
        if (!previous.standby) return false;
        if (!previous.standby.only) {
          removeChildren(previous.standby.token, 'revoked', true);
          delete previous.standby;
          return true;
        }
      }
      retire(previous, 'revoked');
      return true;
    }
    ensure(generation && (!availability || !previous || previous.availability));
    ensure(!previous?.source || (!standby?.only && previous.access.providerId === providerId && previous.model === model));
    const cleanupEpoch = request.cleanupEpoch ?? 0;
    const block = blocked.get(peer);
    ensure(!block || (block.device === ownerDeviceId && (cleanupEpoch > block.epoch || (availability && scope.fence(peer) === 'clean'))));
    ensure(ownerMatches(peer, ownerDeviceId) && (!previous || cleanupEpoch >= previous.cleanupEpoch) &&
      (!prior || cleanupEpoch >= prior.cleanupEpoch));
    capacity(id, !!standby?.only);
    const providerEpoch = scope.provider(providerId, model).epoch;
    const controlEpoch = scope.control().epoch;
    const grant = { peer, sessionId, generation, ownerDeviceId, cleanupEpoch, only: !!standby?.only };
    pending.set(id, grant);
    try {
      const current = () => {
        check(guard);
        const policy = scope.provider(providerId, model);
        const control = scope.control();
        ensure(pending.get(id) === grant && clear(peer) && ownerMatches(peer, ownerDeviceId) &&
          control.enabled && !control.revoked(ownerDeviceId) && control.epoch === controlEpoch &&
          policy.allowed && policy.epoch === providerEpoch);
      };
      current();
      const approved = availability ?? await scope.check(subject, generation, {
        linkedShareAgentNet: request.linkedShareAgentNet, signal: guard.signal,
      });
      const approvedWall = clock.wall(), approvedMono = clock.mono();
      ensure(approved.active && approved.ownerDeviceId === ownerDeviceId && approved.generation === generation &&
        Number.isSafeInteger(approved.expiresAt));
      const beforeWrite = () => {
        current();
        ensure(approved.expiresAt > clock.wall());
      };
      beforeWrite();
      const permit: Permit | undefined = standby && !availability && approved.proofId ?
        { ...standby, proofId: approved.proofId, token: randomUUID() } : undefined;
      ensure(!standby?.only || permit);
      if (fastPolicy) {
        try {
          await scope.receive(peer, sessionId, ownerDeviceId, fastPolicy, beforeWrite);
        } catch {
          beforeWrite();
          scope.suppress(peer, sessionId, ownerDeviceId, fastPolicy.group, beforeWrite);
        }
        beforeWrite();
      }
      scope.origin(peer, sessionId, ownerDeviceId, beforeWrite);
      beforeWrite();
      const wall = clock.wall();
      const duration = Math.min(1_800_000, approved.expiresAt - wall, approved.expiresAt - approvedWall - (clock.mono() - approvedMono));
      ensure(duration > 0);
      if (previous) {
        const old = previous.standby;
        if (permit && old && old.proofId === permit.proofId &&
          old.only === permit.only && old.limit === permit.limit && old.agentKind === permit.agentKind &&
          previous.access.providerId === providerId && previous.model === model &&
          previous.controlEpoch === controlEpoch && previous.providerEpoch === providerEpoch &&
          previous.linkedShareAgentNet === request.linkedShareAgentNet && !expired(previous)) {
          permit.token = old.token;
          delete previous.standby;
        }
        retire(previous, 'revoked');
      }
      leases.set(id, {
        ...identity(grant), nonce: randomUUID(), model, availability: !!availability, providerEpoch, controlEpoch,
        access: Object.freeze({ shareId, memberId, providerId }), linkedShareAgentNet: request.linkedShareAgentNet,
        wallUntil: wall + duration, monoUntil: clock.mono() + duration, standby: permit,
      });
      if (block) block.active = false;
      history.delete(peer);
      return false;
    } finally {
      if (pending.get(id) === grant) pending.delete(id);
    }
  }

  function forget(ownerDeviceId: string, peer: string, epoch: number, confirmed: boolean | undefined, guard: Guard) {
    check(guard);
    input(peer);
    ensure(Number.isSafeInteger(epoch) && epoch >= 0 && ownerDeviceId && ownerDeviceId !== device && !isProviderSharePeer(ownerDeviceId));
    prune();
    const matches = (row: Identity) => row.peer === peer && row.ownerDeviceId === ownerDeviceId;
    const rows = [...leases.values(), ...pending.values(), ...receipts.values()].filter(matches);
    if (rows.some(row => row.cleanupEpoch > epoch)) return false;
    if (!rows.length && !confirmed) return true;
    if (!ownerMatches(peer, ownerDeviceId)) return false;
    const old = blocked.get(peer);
    if (old && (old.device !== ownerDeviceId || old.epoch > epoch)) return false;
    for (const row of leases.values()) if (matches(row)) retire(row, 'revoked', false);
    for (const [id, row] of pending) if (matches(row)) pending.delete(id);
    for (const [nonce, row] of receipts) if (matches(row)) receipts.delete(nonce);
    blocked.set(peer, { device: ownerDeviceId, epoch, active: true });
    trim(blocked, 20_000);
    return true;
  }

  async function withLoad<T>(guard: Guard, use: (running: ReadonlyMap<string, number>) => T) {
    for (let attempt = 0; attempt < 3; attempt++) {
      check(guard);
      const snapshot = version;
      const running = await scope.running();
      check(guard);
      prune();
      ensure(running);
      if (snapshot === version) return use(running);
    }
    return busy();
  }

  function reserve(id: string, source: Lease, running: ReadonlyMap<string, number>, active: boolean) {
    const provider = source.access.providerId;
    const count = running.get(provider) ?? 0;
    ensure(Number.isSafeInteger(count) && count >= 0 && source.standby);
    let waiting = 0;
    for (const [k, r] of reservations) if (k !== id && r.provider === provider && !r.active) waiting++;
    if (reservations.get(id)?.active || (source.standby.limit !== null && count + waiting >= source.standby.limit)) busy();
    const item = { active, provider, until: clock.mono() + 30_000 };
    reservations.set(id, item);
    version++;
    return item;
  }

  async function admitStandby(peer: string, value: Standby, guard: Guard) {
    check(guard);
    prune();
    const req = parseRemoteAgentRequest(value);
    ensure(req.op === 'standby-admit');
    const { sessionId, sourceSessionId, admissionId, model, agentKind } = req;
    const source = anchor(peer, sourceSessionId);
    ensure(source?.standby && source.model === model && source.standby.agentKind === agentKind);
    const permit = source.standby;
    const id = key(peer, sessionId);
    if (pending.has(id)) busy();
    capacity(id, false);
    const work: Pending = { ...identity(source), generation: admissionId, sessionId, only: false, admission: true };
    pending.set(id, work);
    return withLoad(guard, running => {
      const current = () => {
        check(guard);
        ensure(anchor(peer, sourceSessionId) === source && source.standby === permit && pending.get(id) === work);
      };
      current();
      let lease = leases.get(id);
      if (lease && (lease.generation !== admissionId || lease.source?.token !== permit.token)) busy();
      if (!lease) {
        capacity(id, false);
        reserve(id, source, running, false);
        try {
          scope.origin(peer, sessionId, source.ownerDeviceId, current);
          current();
          lease = { ...source, sessionId, generation: admissionId, standby: undefined, nonce: randomUUID(),
            source: { sessionId: sourceSessionId, token: permit.token, agentKind, generation: source.generation } };
          leases.set(id, lease);
        } catch (error) {
          release(id);
          throw error;
        }
      }
      const leaseDurationMs = Math.floor(Math.min(lease.wallUntil - clock.wall(), lease.monoUntil - clock.mono()));
      ensure(leaseDurationMs > 0);
      return { generation: lease.generation, leaseDurationMs };
    }).finally(() => {
      if (pending.get(id) === work) pending.delete(id);
    });
  }

  function releaseStandby(peer: string, req: Release, guard: Guard) {
    check(guard);
    prune();
    const id = key(peer, req.sessionId);
    const work = pending.get(id);
    const cancelled = !!work?.admission && work.generation === req.generation;
    if (cancelled) pending.delete(id);
    const row = leases.get(id);
    if (!row && cancelled) return true;
    if (!row?.source || row.generation !== req.generation || reservations.get(key(peer, req.sessionId))?.active) return false;
    retire(row, 'revoked', false);
    return true;
  }

  function taskGuard(row: Lease, guard: Guard): Guard {
    const current = () => {
      guard.current();
      ensure(task(row.peer, row.sessionId) === row);
    };
    return { signal: guard.signal, current, check() { check(guard); current(); } };
  }

  async function beginDelegatedTurn(peer: string, session: string, execution: string, complete: Complete, guard: Guard) {
    check(guard);
    const row = task(peer, session);
    ensure(row);
    if (row.availability) {
      const captured = identity(row);
      complete(async () => { ensure(alive()); await scope.availability.complete(captured, execution); });
      await scope.availability.accept(captured, taskGuard(row, guard), execution);
      guard.current();
      ensure(task(peer, session) === row);
    } else if (row.source) {
      const sourceId = row.source.sessionId;
      await withLoad(guard, running => {
        const source = anchor(peer, sourceId);
        ensure(source && task(peer, session) === row);
        const id = key(peer, session);
        const ticket = reserve(id, source, running, true);
        const finish = async () => { if (reservations.get(id) === ticket) release(id); };
        try { complete(finish, true); } catch (error) { release(id); throw error; }
      });
    }
  }

  function guestAccess(peer: string) {
    if (!alive()) return null;
    prune();
    for (const row of leases.values()) {
      if (row.peer === peer && allowed(row) && (!row.source || task(peer, row.sessionId))) return row.access;
    }
    return null;
  }

  function denial(peer: string) {
    if (!alive() || parseProviderSharePeer(peer)?.role !== 'guest') return null;
    if (blocked.get(peer)?.active || !clear(peer)) return 'delegation-blocked';
    if (guestAccess(peer)) return null;
    const control = scope.control();
    const rows = [...leases.values()].filter(row => row.peer === peer);
    if (rows.length) {
      if (!control.enabled) return 'remote-control-off';
      if (rows.every(row => control.revoked(row.ownerDeviceId))) return 'delegation-owner-revoked';
      return 'provider-not-remote';
    }
    if ([...pending.values()].some(row => row.peer === peer)) return 'delegation-pending';
    const reason = history.get(peer);
    if (reason) return reason;
    return scope.proof(input(peer)) || scope.proof(input(peer), undefined, true) ? 'delegation-missing' : null;
  }

  function captureReceipt(peer: string, session: string) {
    if (!alive()) return null;
    prune();
    const id = key(peer, session);
    const row = leases.get(id);
    if (!row || !task(peer, session)) return null;
    const captured = Object.freeze({ ownerDeviceId: row.ownerDeviceId, generation: row.source?.generation ?? row.generation,
      ...(row.source ? { receiptSessionId: row.source.sessionId } : {}),
      ...(row.availability ? { availability: true as const } : {}) });
    return () => {
      if (!alive()) return null;
      prune();
      return leases.get(id) === row || receipts.has(row.nonce) ? captured : null;
    };
  }

  const delegation = {
    delegate: (controller: string, request: Delegate, guard: Guard) => delegate(controller, request, guard),
    forget, admitStandby, releaseStandby, beginDelegatedTurn,
    sessionAllowed(peer: string, session: string, kind?: Standby['agentKind']) {
      const row = task(peer, session);
      return !!row && (!kind || !row.source || row.source.agentKind === kind);
    },
    sessionDelegated: (peer: string, session: string) => !!task(peer, session),
    async prepareDelegatedOpen(peer: string, session: string, guard: Guard) {
      check(guard);
      if (!guestAccess(peer)) return;
      const row = task(peer, session);
      if (row && !row.availability && scope.fence(peer) === 'none' && proven(row)) return;
      await scope.availability.prepare(peer, session, guard);
      guard.current();
    },
    async acceptDelegated(peer: string, session: string, guard: Guard) {
      check(guard);
      const row = task(peer, session);
      if (!row?.availability) return;
      await scope.availability.accept(identity(row), taskGuard(row, guard));
      guard.current();
      ensure(task(peer, session) === row);
    },
  };
  function locallyProven(peer: string): boolean {
    if (!alive()) return false;
    const guest = parseProviderSharePeer(peer);
    if (guest?.role !== 'guest' || guest.deviceId === device) return false;
    if (blocked.get(peer)?.active || scope.fence(peer) !== 'none') return false;
    prune();
    let nativeProof: Approval | null | undefined;
    let linkedProof: Approval | null | undefined;
    const subject = input(peer);
    const proofFor = (linked?: true) => (linked
      ? (linkedProof === undefined ? (linkedProof = scope.proof(subject, undefined, true)) : linkedProof)
      : (nativeProof === undefined ? (nativeProof = scope.proof(subject, undefined, false)) : nativeProof));
    const wall = clock.wall();
    for (const row of leases.values()) {
      if (row.peer !== peer || row.availability || !allowed(row)) continue;
      if (row.source && anchor(peer, row.source.sessionId)?.standby?.token !== row.source.token) continue;
      const proof = proofFor(row.linkedShareAgentNet);
      if (
        proof?.active === true
        && proof.ownerDeviceId === row.ownerDeviceId
        && !!proof.generation
        && proof.expiresAt > wall
        && !!proof.proofId
        && (!row.standby || row.standby.proofId === proof.proofId)
      ) {
        return true;
      }
    }
    return false;
  }

  return {
    delegation, captureReceipt, guestAccess, denial, locallyProven,
    taskAccess: (peer: string, session: string) => task(peer, session)?.access ?? null,
    modelAllowed: (peer: string, model: string, session: string) => !!model && task(peer, session)?.model === model,
    ownerDevice: (peer: string, session: string) => task(peer, session)?.ownerDeviceId ?? null,
    applyAvailability(controller: string, request: Delegate, approval: Approval, guard: Guard) {
      ensure(request.action === 'grant' && !request.standby && !request.linkedShareAgentNet && approval.active);
      return delegate(controller, request, guard, { ...approval });
    },
    leases() {
      prune();
      return [...leases.values()].map(row => Object.freeze({
        ...identity(row),
        nonce: row.nonce,
        access: Object.freeze({
          shareId: row.access.shareId,
          memberId: row.access.memberId,
          providerId: row.access.providerId,
        }),
        model: row.model,
        wallUntil: row.wallUntil,
        monoUntil: row.monoUntil,
        availability: row.availability,
        linkedShareAgentNet: row.linkedShareAgentNet,
        standbyOnly: !!row.standby?.only,
        ...(row.standby
          ? {
            standby: Object.freeze({
              only: !!row.standby.only,
              limit: row.standby.limit,
              agentKind: row.standby.agentKind,
            }),
          }
          : {}),
      }));
    },
    invalidate(peer: string, session: string, nonce: string, guard: Guard) {
      check(guard);
      const row = leases.get(key(peer, session));
      if (row?.nonce === nonce) retire(row, 'revoked');
    },
  };
}
