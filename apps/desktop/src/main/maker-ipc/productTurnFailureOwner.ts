import type { AgentEvent, Session } from '@cindy/maker-core';

const MAX_FINGERPRINT_CHARS = 2048;

function boundedScalar(value: unknown): string | number | boolean | null {
  if (typeof value === 'string') return value.slice(0, MAX_FINGERPRINT_CHARS);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  return null;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface ProductTurnFailureReceipt {
  readonly data?: unknown;
  readonly meta?: unknown;
}

export interface ProductTurnFailureFingerprint {
  readonly error: string;
  readonly meta: string | null;
}

export function fingerprintProductTurnFailure(
  receipt: ProductTurnFailureReceipt,
): ProductTurnFailureFingerprint {
  const data = recordOf(receipt.data);
  const meta = recordOf(receipt.meta);
  const error = JSON.stringify([
    boundedScalar(data?.message),
    boundedScalar(data?.reason),
    boundedScalar(data?.sdkError),
    boundedScalar(data?.errorStatus),
  ]);
  const metaValues = [
    boundedScalar(meta?.uuid),
    boundedScalar(meta?.requestId),
    boundedScalar(meta?.sdkSessionId),
  ];
  return {
    error,
    meta: metaValues.some((value) => value !== null) ? JSON.stringify(metaValues) : null,
  };
}

export interface ProductTurnFailureOwner {
  readonly session: Session;
  readonly sessionId: string;
  readonly instanceId: string;
  readonly generation: number;
  readonly fingerprint: ProductTurnFailureFingerprint;
  readonly originalExecution?: { readonly instanceId: string; readonly generation: number };
  readonly pluginTargetInputIds?: string[];
  readonly childTaskFailure?: { readonly kind: 'model-unavailable' | 'quota-exceeded' };
}

export function captureProductTurnFailureOwner(
  session: Session,
  event: AgentEvent,
  agentMeta?: unknown,
  pluginTargetInputIds?: string[],
  childTaskFailure?: ProductTurnFailureOwner['childTaskFailure'],
): ProductTurnFailureOwner {
  return {
    session,
    sessionId: session.id,
    pluginTargetInputIds: pluginTargetInputIds?.length ? [...pluginTargetInputIds] : undefined,
    ...(childTaskFailure ? { childTaskFailure } : {}),
    instanceId:
      typeof event.sessionInstanceId === 'string' && event.sessionInstanceId.length > 0
        ? event.sessionInstanceId
        : session.instanceId,
    generation:
      typeof event.sessionTurnGeneration === 'number'
        ? event.sessionTurnGeneration
        : session.getTurnGeneration(),
    fingerprint: fingerprintProductTurnFailure({
      data: event.data,
      meta: agentMeta ?? (event as AgentEvent & { agentMeta?: unknown }).agentMeta,
    }),
  };
}

export interface DeferredProductTurnFailureGate {
  defer(owner: ProductTurnFailureOwner): void;
  clear(owner: ProductTurnFailureOwner): void;
  clearSession(sessionId: string, session?: Session, options?: { preserveRecovery: boolean }): void;
  rebindSession(sessionId: string, session: Session): void;
  settle(
    sessionId: string,
    isCurrent: (owner: ProductTurnFailureOwner) => boolean,
    callback: (owner: ProductTurnFailureOwner) => void,
    receipt?: ProductTurnFailureReceipt,
  ): boolean;
  pending(sessionId: string): ProductTurnFailureOwner | undefined;
}

export function createProductTurnFailureFinalizer(deps: {
  gate: Pick<DeferredProductTurnFailureGate, 'clear'>;
  isCurrentOwner: (owner: ProductTurnFailureOwner) => boolean;
  commitActivity: (sessionId: string) => void;
  settlePluginTasks: (sessionId: string, execution: { instanceId: string; generation: number }, inputClientIds?: string[]) => void;
  interrupt: (sessionId: string, owner?: ProductTurnFailureOwner) => Promise<void>;
}): (sessionId: string, owner?: ProductTurnFailureOwner) => Promise<void> {
  return async (sessionId, owner) => {
    if (owner) {
      deps.gate.clear(owner);
      if (!deps.isCurrentOwner(owner)) return;
    }
    deps.commitActivity(sessionId);
    if (owner) {
      const target = owner.originalExecution ?? owner;
      deps.settlePluginTasks(
        sessionId,
        { instanceId: target.instanceId, generation: target.generation },
        owner.pluginTargetInputIds,
      );
    }
    await deps.interrupt(sessionId, owner);
  };
}

function sameOwner(a: ProductTurnFailureOwner, b: ProductTurnFailureOwner): boolean {
  return (
    a.session === b.session &&
    a.sessionId === b.sessionId &&
    a.instanceId === b.instanceId &&
    a.generation === b.generation
  );
}

export function createDeferredProductTurnFailureGate(): DeferredProductTurnFailureGate {
  const pendingOwners = new Map<string, ProductTurnFailureOwner[]>();

  const removeOwner = (
    sessionId: string,
    predicate: (owner: ProductTurnFailureOwner) => boolean,
  ): void => {
    const owners = pendingOwners.get(sessionId);
    if (!owners) return;
    const remaining = owners.filter((owner) => !predicate(owner));
    if (remaining.length) pendingOwners.set(sessionId, remaining);
    else pendingOwners.delete(sessionId);
  };

  return {
    defer(owner) {
      const owners = pendingOwners.get(owner.sessionId) ?? [];
      if (!owners.some((pending) => sameOwner(pending, owner))) owners.push(owner);
      pendingOwners.set(owner.sessionId, owners);
    },
    clear(owner) {
      removeOwner(owner.sessionId, (pending) => sameOwner(pending, owner));
    },
    clearSession(sessionId, session, options) {
      if (session && options?.preserveRecovery) return;
      if (session === undefined) pendingOwners.delete(sessionId);
      else removeOwner(sessionId, (pending) => pending.session === session);
    },
    rebindSession(sessionId, session) {
      const owners = pendingOwners.get(sessionId);
      if (!owners) return;
      pendingOwners.set(
        sessionId,
        owners.map((pending) =>
          pending.session === session
            ? pending
            : {
                ...pending,
                originalExecution: pending.originalExecution ?? {
                  instanceId: pending.instanceId,
                  generation: pending.generation,
                },
                session,
                instanceId: session.instanceId,
                generation: session.getTurnGeneration(),
              },
        ),
      );
    },
    settle(sessionId, isCurrent, callback, receipt) {
      const owners = pendingOwners.get(sessionId);
      if (!owners?.length) return false;
      let candidates = owners;
      if (receipt) {
        const fingerprint = fingerprintProductTurnFailure(receipt);
        candidates = owners.filter((owner) => {
          if (owner.fingerprint.error !== fingerprint.error) return false;
          return fingerprint.meta === null || owner.fingerprint.meta === fingerprint.meta;
        });
      }
      if (candidates.length !== 1) return false;
      const pending = candidates[0];
      removeOwner(sessionId, (owner) => sameOwner(owner, pending));
      if (!isCurrent(pending)) return false;
      callback(pending);
      return true;
    },
    pending(sessionId) {
      return pendingOwners.get(sessionId)?.[0];
    },
  };
}
