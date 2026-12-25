import type { RemoteAgentRequest } from '@cindy/device-link';
import type { DelegationCheckInput } from '../../../../desktop/src/main/device-link/providerShareDelegationChecks.js';
import type {
  OwnerInboundJointActiveSession,
  OwnerInboundJointDelegationPort,
} from './providerShareOwnerInboundJointCore.js';

type DelegateRequest = Extract<RemoteAgentRequest, { op: 'delegate' }>;
export type OwnerDelegationFastPolicy = NonNullable<DelegateRequest['fastPolicy']>;
export type OwnerDelegationFence = 'none' | 'clean' | 'pending_cleanup' | 'unreadable';
export type OwnerDelegationAction = 'grant' | 'revoke' | 'check' | 'cleanup';
export type OwnerDelegationSettlement = 'superseded' | 'delivered' | 'cleanup';

export type OwnerDelegationCheckInput = Readonly<DelegationCheckInput>;
export type OwnerDelegationLease = { generation: string; expiresAt: number };
export type OwnerDelegationRevoke = OwnerDelegationCheckInput & { generation: string; linkedShareAgentNet?: boolean };
export type OwnerDelegationProof = OwnerDelegationLease & { ownerDeviceId: string; delegation: { id: string } };
export type OwnerDelegationActiveProof = OwnerDelegationLease & { active: true; ownerDeviceId: string; proofId?: string };
export type OwnerDelegationDecision = OwnerDelegationActiveProof | { active: false };
export type OwnerDelegationOrigin = Readonly<{
  server: string;
  networkId: string;
  rootPublicKey: string;
  hostDeviceId: string;
}>;
export type OwnerDelegationTask = OwnerDelegationLease & {
  input: OwnerDelegationCheckInput;
  route: OwnerDelegationOrigin;
};
export type OwnerDelegationCleanup = OwnerDelegationLease & { input: OwnerDelegationCheckInput } & (
  | { kind: 'legacy'; endpoint: string }
  | { kind: 'private' | 'linked'; route: OwnerDelegationOrigin }
);
export type OwnerDelegationQueueGuard = { beforeSend(): void; signal: AbortSignal; timeoutMs: number };

export interface OwnerDelegationCoreScope {
  readonly owner: string;
  readonly device: string;
  readonly revision: number;
  allowLegacy(): boolean;
  legacyEndpoint(): string;
  origin(input: OwnerDelegationCheckInput, kind: 'private' | 'linked'): OwnerDelegationOrigin | null;
  capture(input: OwnerDelegationCheckInput, action: OwnerDelegationAction): { current(): boolean; admit(): void };
  writer(binding: {
    current(): void;
    admit(): void;
    reserve(task: OwnerDelegationTask): { settle(outcome: OwnerDelegationSettlement): void };
  }): {
    private: {
      grant(input: OwnerDelegationCheckInput): Promise<OwnerDelegationLease | null>;
      revoke(input: OwnerDelegationRevoke): Promise<boolean>;
    };
    linked: {
      grant(input: OwnerDelegationCheckInput, signal?: AbortSignal): Promise<OwnerDelegationLease | null>;
      revoke(input: OwnerDelegationRevoke, signal?: AbortSignal): Promise<boolean>;
    };
  };
  routes: {
    proof(input: OwnerDelegationCheckInput, generation: string): OwnerDelegationActiveProof | null;
    check(input: OwnerDelegationCheckInput, signal?: AbortSignal, generation?: string): Promise<OwnerDelegationDecision | null>;
  };
  private: {
    proof(input: OwnerDelegationCheckInput, generation?: string): OwnerDelegationProof | null;
    wait(input: OwnerDelegationCheckInput, generation?: string, signal?: AbortSignal): Promise<OwnerDelegationProof | null> | null;
  };
  linked: {
    proof(input: OwnerDelegationCheckInput, generation?: string): OwnerDelegationProof | null;
    connected(): boolean;
    wait(input: OwnerDelegationCheckInput, generation?: string, signal?: AbortSignal): Promise<OwnerDelegationDecision>;
  };
  legacy: {
    grant(input: OwnerDelegationCheckInput, guard: OwnerDelegationQueueGuard): Promise<unknown>;
    revoke(input: OwnerDelegationRevoke, guard: OwnerDelegationQueueGuard): Promise<void>;
    check(input: OwnerDelegationCheckInput, guard: OwnerDelegationQueueGuard): Promise<unknown>;
  };
  cleanup(task: Readonly<OwnerDelegationCleanup>, beforeSend: () => void, signal?: AbortSignal): Promise<void>;
}

export interface OwnerDelegationGuard {
  current(): void;
  check(): void;
  readonly signal: AbortSignal;
}

export interface OwnerDelegationLeaseIdentity {
  readonly peer: string;
  readonly sessionId: string;
  readonly ownerDeviceId: string;
  readonly generation: string;
  readonly cleanupEpoch: number;
}

export interface OwnerDelegationStandbyPort {
  prepare(peer: string, session: string, guard: OwnerDelegationGuard): Promise<void>;
  accept(task: Readonly<OwnerDelegationLeaseIdentity>, guard: OwnerDelegationGuard, execution?: string): Promise<void>;
  complete(task: Readonly<OwnerDelegationLeaseIdentity>, execution: string): Promise<void>;
}

export interface OwnerDelegationLeaseCoreScope {
  readonly owner: string;
  readonly device: string;
  readonly signal: AbortSignal;
  control(): { enabled: boolean; epoch: number; revoked(owner: string): boolean };
  provider(id: string, model: string): { allowed: boolean; epoch: string };
  fence(peer: string): OwnerDelegationFence;
  proof(input: OwnerDelegationCheckInput, generation?: string, linked?: boolean): OwnerDelegationActiveProof | null;
  check(
    input: OwnerDelegationCheckInput,
    generation: string,
    options: { linkedShareAgentNet?: boolean; signal: AbortSignal },
  ): Promise<OwnerDelegationDecision>;
  running(): Promise<ReadonlyMap<string, number> | null>;
  origin(peer: string, session: string, owner: string, beforeWrite: () => void): void;
  receive(peer: string, session: string, owner: string, policy: OwnerDelegationFastPolicy, beforeWrite: () => void): Promise<void>;
  suppress(peer: string, session: string, owner: string, group: string, beforeWrite: () => void): void;
  availability: OwnerDelegationStandbyPort;
}

export interface OwnerDelegationCoreLike {
  proof(value: OwnerDelegationCheckInput, generation?: string, linked?: boolean): OwnerDelegationActiveProof | null;
  check(
    value: OwnerDelegationCheckInput,
    generation?: string,
    options?: { linkedShareAgentNet?: boolean; background?: boolean; signal?: AbortSignal },
  ): Promise<OwnerDelegationDecision>;
  clear?(): void;
}

export interface OwnerDelegationLeaseLike {
  guestAccess: OwnerInboundJointDelegationPort['guestAccess'];
  taskAccess: OwnerInboundJointDelegationPort['taskAccess'];
  denial: NonNullable<OwnerInboundJointDelegationPort['denial']>;
  leases: OwnerInboundJointDelegationPort['leases'];
  invalidate: OwnerInboundJointDelegationPort['invalidate'];
  locallyProven: NonNullable<OwnerInboundJointDelegationPort['locallyProven']>;
}

export interface OwnerDelegationSessionInput<TActive extends OwnerInboundJointActiveSession> {
  readonly active: TActive;
  readonly signal: AbortSignal;
  readonly ownerScope: string;
  readonly ownerDeviceId: string;
  isCurrent(): boolean;
}

export interface OwnerDelegationSessionHandle<
  TDelegation extends OwnerDelegationCoreLike,
  TLease extends OwnerDelegationLeaseLike,
  TStandby extends OwnerDelegationStandbyPort = OwnerDelegationStandbyPort,
> {
  readonly signal: AbortSignal;
  readonly delegation: TDelegation;
  readonly lease: TLease;
  readonly port: OwnerInboundJointDelegationPort;
  readonly standby: TStandby | null;
}

export interface OwnerDelegationAuthorizationSource {
  control(): { enabled: boolean; epoch: number; revoked(owner: string): boolean };
  provider(id: string, model: string): { allowed: boolean; epoch: string };
}

export interface OwnerDelegationTransportSource {
  allowLegacy(): boolean;
  legacyEndpoint(): string;
  origin(input: OwnerDelegationCheckInput, kind: 'private' | 'linked'): OwnerDelegationOrigin | null;
  capture?(input: OwnerDelegationCheckInput, action: OwnerDelegationAction): { current(): boolean; admit(): void };
  writer: OwnerDelegationCoreScope['writer'];
  routes: OwnerDelegationCoreScope['routes'];
  private: OwnerDelegationCoreScope['private'];
  linked: OwnerDelegationCoreScope['linked'];
  legacy: OwnerDelegationCoreScope['legacy'];
  cleanup: OwnerDelegationCoreScope['cleanup'];
}

export interface OwnerDelegationLeaseSource {
  running(): Promise<ReadonlyMap<string, number> | null>;
  origin: OwnerDelegationLeaseCoreScope['origin'];
  receive: OwnerDelegationLeaseCoreScope['receive'];
  suppress: OwnerDelegationLeaseCoreScope['suppress'];
}

export interface OwnerDelegationStandbyContext<
  TActive extends OwnerInboundJointActiveSession,
  TDelegation extends OwnerDelegationCoreLike,
  TLease extends OwnerDelegationLeaseLike,
> {
  readonly active: TActive;
  readonly signal: AbortSignal;
  readonly ownerScope: string;
  readonly ownerDeviceId: string;
  readonly delegation: TDelegation;
  readonly lease: TLease;
  isCurrent(): boolean;
}

export interface OwnerDelegationFactoryDeps<
  TActive extends OwnerInboundJointActiveSession,
  TDelegation extends OwnerDelegationCoreLike,
  TLease extends OwnerDelegationLeaseLike,
  TStandby extends OwnerDelegationStandbyPort = OwnerDelegationStandbyPort,
> {
  readonly factories: {
    createDelegation(live: () => OwnerDelegationCoreScope | null): TDelegation;
    createLease(
      scope: OwnerDelegationLeaseCoreScope,
      live: () => OwnerDelegationLeaseCoreScope | null,
      clock?: { wall(): number; mono(): number },
    ): TLease;
  };
  readonly sources: {
    policyRevision(): number;
    fence(peer: string): OwnerDelegationFence;
    readonly authorization: OwnerDelegationAuthorizationSource;
    delegation(context: OwnerDelegationSessionInput<TActive>): OwnerDelegationTransportSource | null;
    lease(context: OwnerDelegationSessionInput<TActive>): OwnerDelegationLeaseSource | null;
    standby?(context: OwnerDelegationStandbyContext<TActive, TDelegation, TLease>): TStandby | null;
    isScopeCurrent?(context: OwnerDelegationSessionInput<TActive>): boolean;
    assertWritable?(active: TActive): void;
    readonly clock?: { wall(): number; mono(): number };
  };
}

const VALID_FENCES = new Set<OwnerDelegationFence>(['none', 'clean', 'pending_cleanup', 'unreadable']);

function scopeExpired(): Error {
  return new Error('[REMOTE_AGENT_UNAVAILABLE] Owner delegation scope expired');
}

function standbyUnavailable(): Error {
  return new Error('[REMOTE_AGENT_UNAVAILABLE] Standby availability source is unavailable');
}

function normalizeFence(value: unknown): OwnerDelegationFence {
  return typeof value === 'string' && VALID_FENCES.has(value as OwnerDelegationFence)
    ? value as OwnerDelegationFence
    : 'unreadable';
}

function combineSignals(sessionSignal: AbortSignal, callerSignal?: AbortSignal): AbortSignal {
  if (!callerSignal || callerSignal === sessionSignal) return sessionSignal;
  return AbortSignal.any([sessionSignal, callerSignal]);
}

function hasValidInput<TActive extends OwnerInboundJointActiveSession>(
  input: OwnerDelegationSessionInput<TActive>,
): boolean {
  return !!input
    && !!input.active
    && typeof input.active.writable === 'function'
    && typeof input.active.check === 'function'
    && typeof input.active.command?.owner?.capture === 'function'
    && typeof input.ownerScope === 'string'
    && input.ownerScope.length > 0
    && typeof input.ownerDeviceId === 'string'
    && input.ownerDeviceId.length > 0
    && !!input.signal
    && !input.signal.aborted
    && typeof input.isCurrent === 'function';
}

export function createProviderShareOwnerDelegationCore<
  TActive extends OwnerInboundJointActiveSession,
  TDelegation extends OwnerDelegationCoreLike,
  TLease extends OwnerDelegationLeaseLike,
  TStandby extends OwnerDelegationStandbyPort = OwnerDelegationStandbyPort,
>(
  deps: OwnerDelegationFactoryDeps<TActive, TDelegation, TLease, TStandby>,
): (
  input: OwnerDelegationSessionInput<TActive>,
) => OwnerDelegationSessionHandle<TDelegation, TLease, TStandby> | null {
  return function createDelegationSession(input) {
    if (!hasValidInput(input)) return null;
    const { active, signal, ownerScope, ownerDeviceId, isCurrent } = input;
    try {
      if (isCurrent() !== true) return null;
      if (deps.sources.isScopeCurrent && deps.sources.isScopeCurrent(input) !== true) return null;
      if (!Number.isSafeInteger(deps.sources.policyRevision())) return null;
    } catch {
      return null;
    }

    const delegationSource = deps.sources.delegation(input);
    const leaseSource = deps.sources.lease(input);
    if (!delegationSource || !leaseSource || signal.aborted) return null;

    let disposed = false;
    let cleared = false;
    let delegationRef: TDelegation | null = null;
    let boundStandby: TStandby | null = null;
    const sessionController = new AbortController();
    const sessionSignal = sessionController.signal;
    const onParentAbort = () => dispose();

    function dispose(): void {
      disposed = true;
      signal.removeEventListener('abort', onParentAbort);
      if (!sessionController.signal.aborted) {
        sessionController.abort(signal.aborted ? signal.reason : undefined);
      }
      if (cleared || !delegationRef) return;
      cleared = true;
      try {
        delegationRef.clear?.();
      } catch {}
    }

    signal.addEventListener('abort', onParentAbort, { once: true });

    function alive(): boolean {
      if (disposed || signal.aborted || sessionSignal.aborted) {
        dispose();
        return false;
      }
      try {
        const current = isCurrent() === true
          && (!deps.sources.isScopeCurrent || deps.sources.isScopeCurrent(input) === true);
        if (!current) {
          dispose();
          return false;
        }
        return true;
      } catch {
        dispose();
        return false;
      }
    }

    function assertAlive(): void {
      if (!alive()) throw scopeExpired();
    }

    function assertWritable(): void {
      assertAlive();
      active.check();
      deps.sources.assertWritable?.(active);
      assertAlive();
    }

    function readFence(peer: string): OwnerDelegationFence {
      if (!alive()) return 'unreadable';
      try {
        const value = normalizeFence(deps.sources.fence(peer));
        return alive() ? value : 'unreadable';
      } catch {
        return 'unreadable';
      }
    }

    const delegScope: OwnerDelegationCoreScope = {
      owner: ownerScope,
      device: ownerDeviceId,
      get revision() {
        return deps.sources.policyRevision();
      },
      allowLegacy() {
        return alive() && delegationSource.allowLegacy() === true;
      },
      legacyEndpoint() {
        return alive() ? delegationSource.legacyEndpoint() : '';
      },
      origin(checkInput, kind) {
        return alive() ? delegationSource.origin(checkInput, kind) : null;
      },
      capture(checkInput, action) {
        if (action === 'check') {
          assertAlive();
          const inner = delegationSource.capture?.(checkInput, action);
          return {
            current: () => alive() && (inner ? inner.current() === true : true),
            admit: () => {
              assertWritable();
              inner?.admit();
              assertWritable();
            },
          };
        }
        assertWritable();
        const ownerCheck = active.command.owner.capture();
        ownerCheck();
        const inner = delegationSource.capture?.(checkInput, action);
        return {
          current: () => {
            if (!alive() || !active.writable()) return false;
            try {
              assertWritable();
              ownerCheck();
              return inner ? inner.current() === true : true;
            } catch {
              return false;
            }
          },
          admit: () => {
            assertWritable();
            ownerCheck();
            inner?.admit();
            assertWritable();
            ownerCheck();
          },
        };
      },
      writer(binding) {
        assertWritable();
        const wrappedBinding = {
          current: () => {
            assertWritable();
            binding.current();
          },
          admit: () => {
            assertWritable();
            binding.admit();
          },
          reserve: (task: OwnerDelegationTask) => {
            assertWritable();
            return binding.reserve(task);
          },
        };
        const inner = delegationSource.writer(wrappedBinding);
        return {
          private: {
            async grant(checkInput) {
              assertWritable();
              const ownerCheck = active.command.owner.capture();
              ownerCheck();
              const granted = await inner.private.grant(checkInput);
              assertWritable();
              ownerCheck();
              return granted;
            },
            async revoke(revokeInput) {
              assertWritable();
              const ownerCheck = active.command.owner.capture();
              ownerCheck();
              const ok = await inner.private.revoke(revokeInput);
              assertWritable();
              ownerCheck();
              return ok;
            },
          },
          linked: {
            async grant(checkInput, callerSignal) {
              assertWritable();
              const ownerCheck = active.command.owner.capture();
              ownerCheck();
              const granted = await inner.linked.grant(checkInput, combineSignals(sessionSignal, callerSignal));
              assertWritable();
              ownerCheck();
              return granted;
            },
            async revoke(revokeInput, callerSignal) {
              assertWritable();
              const ownerCheck = active.command.owner.capture();
              ownerCheck();
              const ok = await inner.linked.revoke(revokeInput, combineSignals(sessionSignal, callerSignal));
              assertWritable();
              ownerCheck();
              return ok;
            },
          },
        };
      },
      routes: {
        proof(checkInput, generation) {
          if (!alive()) return null;
          const found = delegationSource.routes.proof(checkInput, generation);
          return alive() ? found : null;
        },
        async check(checkInput, callerSignal, generation) {
          assertAlive();
          const checked = await delegationSource.routes.check(
            checkInput,
            combineSignals(sessionSignal, callerSignal),
            generation,
          );
          assertAlive();
          return checked;
        },
      },
      private: {
        proof(checkInput, generation) {
          if (!alive()) return null;
          const found = delegationSource.private.proof(checkInput, generation);
          return alive() ? found : null;
        },
        wait(checkInput, generation, callerSignal) {
          if (!alive()) return null;
          const pending = delegationSource.private.wait(checkInput, generation, combineSignals(sessionSignal, callerSignal));
          if (!pending) return null;
          return pending.then(found => (alive() ? found : null));
        },
      },
      linked: {
        proof(checkInput, generation) {
          if (!alive()) return null;
          const found = delegationSource.linked.proof(checkInput, generation);
          return alive() ? found : null;
        },
        connected() {
          return alive() && delegationSource.linked.connected() === true;
        },
        async wait(checkInput, generation, callerSignal) {
          assertAlive();
          const decision = await delegationSource.linked.wait(
            checkInput,
            generation,
            combineSignals(sessionSignal, callerSignal),
          );
          assertAlive();
          return decision;
        },
      },
      legacy: {
        async grant(checkInput, guard) {
          assertWritable();
          const ownerCheck = active.command.owner.capture();
          ownerCheck();
          const combined = combineSignals(sessionSignal, guard.signal);
          const result = await delegationSource.legacy.grant(checkInput, {
            timeoutMs: guard.timeoutMs,
            signal: combined,
            beforeSend: () => {
              combined.throwIfAborted();
              assertWritable();
              ownerCheck();
              guard.beforeSend();
            },
          });
          assertWritable();
          ownerCheck();
          return result;
        },
        async revoke(revokeInput, guard) {
          assertWritable();
          const ownerCheck = active.command.owner.capture();
          ownerCheck();
          const combined = combineSignals(sessionSignal, guard.signal);
          await delegationSource.legacy.revoke(revokeInput, {
            timeoutMs: guard.timeoutMs,
            signal: combined,
            beforeSend: () => {
              combined.throwIfAborted();
              assertWritable();
              ownerCheck();
              guard.beforeSend();
            },
          });
          assertWritable();
          ownerCheck();
        },
        async check(checkInput, guard) {
          assertAlive();
          const combined = combineSignals(sessionSignal, guard.signal);
          const result = await delegationSource.legacy.check(checkInput, {
            timeoutMs: guard.timeoutMs,
            signal: combined,
            beforeSend: () => {
              combined.throwIfAborted();
              assertAlive();
              guard.beforeSend();
            },
          });
          assertAlive();
          return result;
        },
      },
      async cleanup(task, beforeSend, callerSignal) {
        assertWritable();
        const ownerCheck = active.command.owner.capture();
        ownerCheck();
        const combined = combineSignals(sessionSignal, callerSignal);
        await delegationSource.cleanup(task, () => {
          combined.throwIfAborted();
          assertWritable();
          ownerCheck();
          beforeSend();
        }, combined);
        assertWritable();
        ownerCheck();
      },
    };

    let delegation: TDelegation;
    try {
      delegation = deps.factories.createDelegation(() => (alive() ? delegScope : null));
    } catch (error) {
      dispose();
      throw error;
    }
    delegationRef = delegation;
    if (disposed || !alive()) {
      dispose();
      return null;
    }

    function createWritableStandbyGuard(callerGuard?: OwnerDelegationGuard): OwnerDelegationGuard {
      assertWritable();
      const ownerCheck = active.command.owner.capture();
      ownerCheck();
      const combined = combineSignals(sessionSignal, callerGuard?.signal);
      return {
        signal: combined,
        current: () => {
          combined.throwIfAborted();
          assertAlive();
          callerGuard?.current();
        },
        check: () => {
          combined.throwIfAborted();
          assertWritable();
          ownerCheck();
          callerGuard?.check();
        },
      };
    }

    const leaseScope: OwnerDelegationLeaseCoreScope = {
      owner: ownerScope,
      device: ownerDeviceId,
      signal: sessionSignal,
      control() {
        if (!alive()) return { enabled: false, epoch: -1, revoked: () => true };
        const value = deps.sources.authorization.control();
        if (!alive()) return { enabled: false, epoch: -1, revoked: () => true };
        return value;
      },
      provider(id, model) {
        if (!alive()) return { allowed: false, epoch: '' };
        const value = deps.sources.authorization.provider(id, model);
        if (!alive()) return { allowed: false, epoch: '' };
        return value;
      },
      fence: readFence,
      proof(checkInput, generation, linked) {
        if (!alive()) return null;
        const found = delegation.proof(checkInput, generation, linked);
        return alive() ? found : null;
      },
      async check(checkInput, generation, options) {
        assertWritable();
        const ownerCheck = active.command.owner.capture();
        ownerCheck();
        const combined = combineSignals(sessionSignal, options.signal);
        const decision = await delegation.check(checkInput, generation, {
          linkedShareAgentNet: options.linkedShareAgentNet,
          signal: combined,
        });
        combined.throwIfAborted();
        assertWritable();
        ownerCheck();
        return decision;
      },
      async running() {
        if (!alive()) return null;
        const result = await leaseSource.running();
        return alive() ? result : null;
      },
      origin(peer, session, owner, beforeWrite) {
        assertWritable();
        const ownerCheck = active.command.owner.capture();
        ownerCheck();
        const guarded = () => {
          assertWritable();
          ownerCheck();
          beforeWrite();
        };
        guarded();
        leaseSource.origin(peer, session, owner, guarded);
        assertWritable();
        ownerCheck();
      },
      async receive(peer, session, owner, policy, beforeWrite) {
        assertWritable();
        const ownerCheck = active.command.owner.capture();
        ownerCheck();
        const guarded = () => {
          assertWritable();
          ownerCheck();
          beforeWrite();
        };
        guarded();
        await leaseSource.receive(peer, session, owner, policy, guarded);
        assertWritable();
        ownerCheck();
      },
      suppress(peer, session, owner, group, beforeWrite) {
        assertWritable();
        const ownerCheck = active.command.owner.capture();
        ownerCheck();
        const guarded = () => {
          assertWritable();
          ownerCheck();
          beforeWrite();
        };
        guarded();
        leaseSource.suppress(peer, session, owner, group, guarded);
        assertWritable();
        ownerCheck();
      },
      availability: {
        async prepare(peer, session, guard) {
          const boundGuard = createWritableStandbyGuard(guard);
          if (!boundStandby) throw standbyUnavailable();
          boundGuard.check();
          await boundStandby.prepare(peer, session, boundGuard);
          boundGuard.check();
        },
        async accept(task, guard, execution) {
          const boundGuard = createWritableStandbyGuard(guard);
          if (!boundStandby) throw standbyUnavailable();
          boundGuard.check();
          await boundStandby.accept(task, boundGuard, execution);
          boundGuard.check();
        },
        async complete(task, execution) {
          assertWritable();
          const ownerCheck = active.command.owner.capture();
          ownerCheck();
          if (!boundStandby) throw standbyUnavailable();
          await boundStandby.complete(task, execution);
          assertWritable();
          ownerCheck();
        },
      },
    };

    let lease: TLease;
    try {
      lease = deps.factories.createLease(leaseScope, () => (alive() ? leaseScope : null), deps.sources.clock);
    } catch (error) {
      dispose();
      throw error;
    }

    if (deps.sources.standby) {
      try {
        boundStandby = deps.sources.standby({
          active,
          signal: sessionSignal,
          ownerScope,
          ownerDeviceId,
          delegation,
          lease,
          isCurrent: alive,
        });
      } catch (error) {
        dispose();
        throw error;
      }
    }

    if (!alive()) {
      dispose();
      return null;
    }

    const port: OwnerInboundJointDelegationPort = Object.freeze({
      signal: sessionSignal,
      guestAccess: (peer: string) => (alive() ? lease.guestAccess(peer) : null),
      taskAccess: (peer: string, sessionId: string) => (alive() ? lease.taskAccess(peer, sessionId) : null),
      denial: (peer: string) => (alive() ? lease.denial(peer) : null),
      fence: readFence,
      leases: () => (alive() ? lease.leases() : []),
      invalidate(peer: string, sessionId: string, nonce: string, guard: OwnerDelegationGuard) {
        assertAlive();
        guard.signal.throwIfAborted();
        const combined = combineSignals(sessionSignal, guard.signal);
        const readOnlyGuard: OwnerDelegationGuard = {
          signal: combined,
          current: () => {
            combined.throwIfAborted();
            assertAlive();
            guard.current();
          },
          check: () => {
            combined.throwIfAborted();
            assertAlive();
            guard.check();
          },
        };
        lease.invalidate(peer, sessionId, nonce, readOnlyGuard);
      },
      proof(checkInput: OwnerDelegationCheckInput, generation?: string, linked?: boolean) {
        if (!alive()) return null;
        const found = delegation.proof(checkInput, generation, linked);
        return alive() ? found : null;
      },
      locallyProven: (peer: string) => (alive() ? lease.locallyProven(peer) === true && alive() : false),
      ...(boundStandby
        ? {
          async prepareAvailability(controller: string) {
            const writeGuard = createWritableStandbyGuard();
            writeGuard.check();
            await boundStandby!.prepare(controller, '', writeGuard);
            writeGuard.check();
          },
        }
        : {}),
    });

    return Object.freeze({
      signal: sessionSignal,
      delegation,
      lease,
      port,
      standby: boundStandby,
    });
  };
}
