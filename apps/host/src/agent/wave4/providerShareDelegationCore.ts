import { createHash } from 'node:crypto';
import { providerShareGuestPeer } from '@cindy/device-link';
import {
  createProviderShareDelegationChecks, providerShareDelegationErrorKind, type DelegationCheckInput,
} from '../../../../desktop/src/main/device-link/providerShareDelegationChecks.js';

type Input = Readonly<DelegationCheckInput>;
type Target = Input & { ownerScope: string; ownerDeviceId: string };
type Lease = { generation: string; expiresAt: number };
type Grant = Lease & { linkedShareAgentNet?: true; delegationSource: string; settleRegistration(saved: boolean): void };
type Revoke = Input & { generation: string; linkedShareAgentNet?: boolean };
type Proof = Lease & { ownerDeviceId: string; delegation: { id: string } };
type Active = Lease & { active: true; ownerDeviceId: string; proofId?: string };
type Decision = Active | { active: false };
type Guard = { check(): void; current?(): void; signal: AbortSignal };
type Origin = Readonly<{ server: string; networkId: string; rootPublicKey: string; hostDeviceId: string }>;
type Task = Lease & { input: Input; route: Origin };
type Cleanup = Lease & { input: Input } & ({ kind: 'legacy'; endpoint: string } | { kind: 'private' | 'linked'; route: Origin });
type Action = 'grant' | 'revoke' | 'check' | 'cleanup';
type Settlement = 'superseded' | 'delivered' | 'cleanup';
type RecordEntry = { owner: string; device: string; task?: Readonly<Cleanup>; state: 'reserved' | 'issued' | 'cleanup' | 'running' };
type QueueGuard = { beforeSend(): void; signal: AbortSignal; timeoutMs: number };
type Options = { linkedShareAgentNet?: boolean; background?: boolean; signal?: AbortSignal };

export interface DelegationScope {
  readonly owner: string;
  readonly device: string;
  readonly revision: number;
  allowLegacy(): boolean;
  legacyEndpoint(): string;
  origin(input: Input, kind: 'private' | 'linked'): Origin | null;
  capture(input: Input, action: Action): { current(): boolean; admit(): void };
  writer(binding: {
    current(): void;
    admit(): void;
    reserve(task: Task): { settle(outcome: Settlement): void };
  }): {
    private: {
      grant(input: Input): Promise<Lease | null>;
      revoke(input: Revoke): Promise<boolean>;
    };
    linked: {
      grant(input: Input, signal?: AbortSignal): Promise<Lease | null>;
      revoke(input: Revoke, signal?: AbortSignal): Promise<boolean>;
    };
  };
  routes: {
    proof(input: Input, generation: string): Active | null;
    check(input: Input, signal?: AbortSignal, generation?: string): Promise<Decision | null>;
  };
  private: {
    proof(input: Input, generation?: string): Proof | null;
    wait(input: Input, generation?: string, signal?: AbortSignal): Promise<Proof | null> | null;
  };
  linked: {
    proof(input: Input, generation?: string): Proof | null;
    connected(): boolean;
    wait(input: Input, generation?: string, signal?: AbortSignal): Promise<Decision>;
  };
  legacy: {
    grant(input: Input, guard: QueueGuard): Promise<unknown>;
    revoke(input: Revoke, guard: QueueGuard): Promise<void>;
    check(input: Input, guard: QueueGuard): Promise<unknown>;
  };
  cleanup(task: Readonly<Cleanup>, beforeSend: () => void, signal?: AbortSignal): Promise<void>;
}

const inactive = Object.freeze({ active: false } as const);
const changed = () => new Error('Provider share delegation changed');
function requireValid(value: unknown): asserts value {
  if (!value) throw changed();
}

function snapshot({ shareId, memberId, guestDeviceId, executorDeviceId }: Input) {
  providerShareGuestPeer(shareId, memberId, guestDeviceId);
  requireValid(typeof executorDeviceId === 'string' && executorDeviceId && executorDeviceId !== guestDeviceId);
  return Object.freeze({ shareId, memberId, guestDeviceId, executorDeviceId });
}

function valid(lease: unknown): lease is Lease {
  return !!lease && typeof lease === 'object' && 'generation' in lease &&
    typeof lease.generation === 'string' && /^[0-9a-f-]{36}$/.test(lease.generation) &&
    'expiresAt' in lease && typeof lease.expiresAt === 'number' && Number.isSafeInteger(lease.expiresAt) &&
    lease.expiresAt > Date.now();
}

function result(value: unknown, generation?: string, signed = true): Decision {
  if (!valid(value) || !('active' in value) || value.active !== true ||
    !('ownerDeviceId' in value) || typeof value.ownerDeviceId !== 'string' || !value.ownerDeviceId ||
    (generation !== undefined && value.generation !== generation)) return inactive;
  const lease = { active: true as const, generation: value.generation, expiresAt: value.expiresAt,
    ownerDeviceId: value.ownerDeviceId };
  if (!signed) return lease;
  return 'proofId' in value && typeof value.proofId === 'string' && value.proofId ?
    { ...lease, proofId: value.proofId } : inactive;
}

function fromProof(value: Proof | null, generation?: string) {
  return value && result({ ...value, active: true, proofId: value.delegation.id }, generation);
}

function source(task: Cleanup) {
  const origin = task.kind === 'legacy' ? task.endpoint :
    [task.route.server, task.route.networkId, task.route.rootPublicKey, task.route.hostDeviceId];
  const value = [origin, task.input, task.generation];
  return task.kind + ':' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function createShareDelegationCore(live: () => DelegationScope | null) {
  const pending = new Set<RecordEntry>();
  let serial = 0;
  const queue = createProviderShareDelegationChecks({
    captureScope() {
      const scope = live();
      const key = JSON.stringify([scope?.owner, scope?.device]);
      return { key, isCurrent: () => !!scope && live() === scope &&
        JSON.stringify([scope.owner, scope.device]) === key };
    },
    scopeChanged: changed,
    async request() { throw changed(); },
  });

  function pin(value: Input, action: Action, signal?: AbortSignal) {
    const input = snapshot(value);
    const scope = live();
    requireValid(scope?.owner && scope.device && Number.isSafeInteger(scope.revision));
    const { owner, device, revision } = scope;
    const legacy = scope.allowLegacy();
    const capture = scope.capture(input, action);
    const current = () => {
      signal?.throwIfAborted();
      requireValid(live() === scope && scope.owner === owner && scope.device === device &&
        scope.revision === revision && scope.allowLegacy() === legacy && capture.current());
    };
    const admit = () => { current(); capture.admit(); current(); };
    current();
    return { scope, input, owner, device, current, admit, legacy, revision };
  }

  function bind(target: Target, action: 'grant' | 'revoke', guard: Guard) {
    const bound = pin(target, action, guard.signal);
    const { owner, device, input } = bound;
    requireValid(owner === target.ownerScope && device === target.ownerDeviceId &&
      device !== input.executorDeviceId && device !== input.guestDeviceId);
    const current = () => { guard.current?.(); bound.current(); };
    const admit = () => { current(); guard.check(); bound.admit(); };
    admit();
    return { ...bound, current, admit };
  }

  async function authorize(target: Target, linked: boolean, guard: Guard): Promise<Grant> {
    const { input, scope, current, admit, owner, device, legacy } = bind(target, 'grant', guard);
    for (const row of pending) {
      if (row.state !== 'running' && row.task && row.task.expiresAt <= Date.now()) pending.delete(row);
    }
    requireValid(pending.size < 512);
    const entry: RecordEntry = { owner, device, state: 'reserved' };
    pending.add(entry);
    let kind: 'private' | 'linked' = 'private';
    let delivered = false;
    let finished = false;
    function reserve(task: Task) {
      admit();
      const { server, networkId, rootPublicKey, hostDeviceId } = task.route;
      requireValid(!finished && !entry.task && valid(task) && server && networkId && rootPublicKey &&
        hostDeviceId === device && JSON.stringify(snapshot(task.input)) === JSON.stringify(input));
      const ticket = Object.freeze({ kind, route: Object.freeze({ server, networkId, rootPublicKey, hostDeviceId }),
        input, generation: task.generation, expiresAt: task.expiresAt });
      entry.task = ticket;
      let settled = false;
      return { settle(outcome: Settlement) {
        if (settled || finished || entry.task !== ticket) return;
        settled = true;
        if (outcome === 'superseded') entry.task = undefined;
        if (outcome === 'delivered') delivered = true;
      } };
    }
    try {
      const writer = scope.writer({ current, admit, reserve });
      let lease = await writer.private.grant(input);
      current();
      if (lease === null && linked) {
        requireValid(!entry.task);
        admit();
        kind = 'linked';
        lease = await writer.linked.grant(input, guard.signal);
        current();
      }
      if (lease === null) {
        const endpoint = scope.legacyEndpoint();
        requireValid(legacy && !entry.task && endpoint);
        lease = await queue.run(JSON.stringify(['grant', ++serial]), async (_, timeoutMs, signal) => {
          const beforeSend = () => {
            signal.throwIfAborted();
            admit();
            requireValid(scope.legacyEndpoint() === endpoint);
          };
          beforeSend();
          const value = await scope.legacy.grant(input, { timeoutMs, signal, beforeSend });
          requireValid(valid(value));
          const { generation, expiresAt } = value;
          entry.task = Object.freeze({ kind: 'legacy', endpoint, input, generation, expiresAt });
          if (finished) {
            entry.state = 'cleanup';
            pending.add(entry);
          }
          delivered = true;
          return { generation, expiresAt };
        }, { signal: guard.signal });
      }
      current();
      requireValid(delivered && valid(lease) && entry.task && entry.task.generation === lease.generation &&
        entry.task.expiresAt === lease.expiresAt);
      const delegationSource = source(entry.task);
      entry.state = 'issued';
      function settleRegistration(saved: boolean) {
        if (entry.state !== 'issued') return;
        entry.state = 'cleanup';
        if (saved) pending.delete(entry);
      }
      return { generation: lease.generation, expiresAt: lease.expiresAt, delegationSource, settleRegistration,
        ...(entry.task.kind === 'linked' ? { linkedShareAgentNet: true as const } : {}) };
    } finally {
      finished = true;
      if (!entry.task) pending.delete(entry);
      else if (entry.state === 'reserved') entry.state = 'cleanup';
    }
  }

  async function revoke(target: Target & Revoke & { delegationSource?: string; expiresAt: number }, guard: Guard) {
    const { input, scope, current, admit, legacy } = bind(target, 'revoke', guard);
    const { generation, expiresAt, linkedShareAgentNet, delegationSource } = target;
    requireValid(generation);
    const kind = delegationSource?.split(':')[0];
    requireValid(kind === 'legacy' || kind === 'private' || kind === 'linked');
    requireValid((kind === 'linked') === !!linkedShareAgentNet);
    const beforeWrite = () => {
      admit();
      const base = { input, generation, expiresAt };
      if (kind === 'legacy') {
        const endpoint = scope.legacyEndpoint();
        requireValid(legacy && endpoint && source({ ...base, kind, endpoint }) === delegationSource);
      } else {
        const route = scope.origin(input, kind);
        requireValid(route && source({ ...base, kind, route }) === delegationSource);
      }
    };
    beforeWrite();
    if (kind === 'legacy') {
      await queue.run(JSON.stringify(['revoke', ++serial]), async (_, timeoutMs, signal) => {
        const beforeSend = () => { signal.throwIfAborted(); beforeWrite(); };
        beforeSend();
        await scope.legacy.revoke({ ...input, generation }, { timeoutMs, signal, beforeSend });
      }, { signal: guard.signal });
    } else {
      const writer = scope.writer({ current, admit: beforeWrite, reserve() { throw changed(); } });
      if (kind === 'linked') {
        requireValid(await writer.linked.revoke({ ...input, generation, linkedShareAgentNet }, guard.signal));
      } else {
        requireValid(await writer.private.revoke({ ...input, generation }));
      }
    }
    current();
  }

  async function retry(signal?: AbortSignal) {
    const scope = live();
    requireValid(scope);
    const failed: unknown[] = [];
    for (const row of [...pending]) {
      signal?.throwIfAborted();
      requireValid(live() === scope);
      const { task } = row;
      if (row.state !== 'cleanup' || !task || row.owner !== scope.owner || row.device !== scope.device) continue;
      if (task.expiresAt <= Date.now()) { pending.delete(row); continue; }
      row.state = 'running';
      try {
        const { admit, current } = pin(task.input, 'cleanup', signal);
        admit();
        await scope.cleanup(task, admit, signal);
        current();
        pending.delete(row);
      } catch (error) {
        failed.push(error);
      } finally { row.state = 'cleanup'; }
    }
    if (failed.length) throw new AggregateError(failed, 'Delegation cleanup pending');
  }

  function local(bound: ReturnType<typeof pin>, generation?: string, linked?: boolean) {
    const { input, scope, current } = bound;
    requireValid(input.executorDeviceId === bound.device && generation !== '');
    const proof = linked ? fromProof(scope.linked.proof(input, generation), generation) :
      fromProof(scope.private.proof(input, generation), generation);
    current();
    if (proof?.active) return proof;
    if (!linked && generation) {
      const route = result(scope.routes.proof(input, generation), generation);
      current();
      if (route.active) return route;
    }
    return null;
  }

  function proof(value: Input, generation?: string, linked?: boolean) {
    return local(pin(value, 'check'), generation, linked);
  }

  async function check(value: Input, generation?: string, options: Options = {}): Promise<Decision> {
    const { signal, background, linkedShareAgentNet } = options;
    const expected = background ? undefined : generation;
    const bound = pin(value, 'check', signal);
    const { scope, input, current, legacy, revision } = bound;
    const found = local(bound, expected, linkedShareAgentNet);
    if (found) return found;
    if (linkedShareAgentNet) {
      if (!scope.linked.connected()) throw new Error('AGENT_NET_EXECUTOR_OFFLINE');
      if (background) return inactive;
      const decision = await scope.linked.wait(input, expected, signal);
      current();
      requireValid(scope.linked.connected());
      return result(decision, expected);
    }
    const key = JSON.stringify(['check', revision, input, expected, !!background]);
    try {
      const decision = await queue.run(key, async (_, timeoutMs, requestSignal) => {
        const captured = pin(input, 'check', requestSignal);
        const beforeSend = () => {
          captured.current();
          requireValid(captured.scope === scope && captured.revision === revision);
        };
        beforeSend();
        if (!background) {
          const waiting = await scope.private.wait(input, expected, requestSignal);
          beforeSend();
          const confirmed = fromProof(waiting, expected);
          if (confirmed?.active) return confirmed;
        }
        const next = await scope.routes.check(input, requestSignal, expected);
        beforeSend();
        if (next !== null) return result(next, expected);
        requireValid(legacy);
        return result(await scope.legacy.check(input, { timeoutMs, signal: requestSignal, beforeSend }), expected, false);
      }, { signal, background });
      current();
      return decision.active ? result(decision, expected, decision.proofId !== undefined) : inactive;
    } catch (error) {
      current();
      if (!background && providerShareDelegationErrorKind(error) === 'transient') {
        const late = local(bound, expected, false);
        if (late) return late;
      }
      throw error;
    }
  }

  return { authorize, revoke, proof, check, retry, retryAt: queue.retryAt, clear: queue.clear };
}
