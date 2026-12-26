import type { InteractionDecision } from '@cindy/maker-core';

export type PlanDecisionSource = 'user' | 'system' | 'shared_member' | 'unverified';
export type MigratedDecisionResolver = (decision: InteractionDecision, source?: PlanDecisionSource) => void;

interface DeferredInteraction {
  deferredDecision?: InteractionDecision;
  deferredPlanSource?: PlanDecisionSource;
}

export function migratedDecisionResolver(entry: DeferredInteraction, isCurrent: () => boolean,
  isPaused: () => boolean, resolve: MigratedDecisionResolver): MigratedDecisionResolver {
  return (decision, source) => {
    if (!isCurrent() || entry.deferredDecision) return;
    if (isPaused()) {
      entry.deferredDecision = decision;
      entry.deferredPlanSource = source;
    } else resolve(decision, source);
  };
}

export interface SessionExecutionPauseInteractions {
  pending: ReadonlyMap<string, DeferredInteraction & { sessionId: string;
    timeoutId?: ReturnType<typeof setTimeout>; timeoutDeadlineAt?: number; timeoutRemainingMs?: number }>;
  resolve(requestId: string, decision: InteractionDecision, source?: PlanDecisionSource): void;
  resumeTimeout(requestId: string): void;
}

export function applySessionExecutionPause(
  id: string,
  paused: boolean,
  deps: {
    coordinator: {
      setExecutionPaused(id: string, paused: boolean): void;
      isExecutionPaused?(id: string): boolean;
    };
    interactions?: SessionExecutionPauseInteractions;
  },
): void {
  deps.coordinator.setExecutionPaused(id, paused);
  for (const [requestId, entry] of deps.interactions?.pending ?? []) {
    if (entry.sessionId !== id) continue;
    if (paused) {
      if (entry.timeoutId !== undefined) clearTimeout(entry.timeoutId);
      entry.timeoutId = undefined;
      if (entry.timeoutDeadlineAt !== undefined) entry.timeoutRemainingMs = Math.max(0, entry.timeoutDeadlineAt - Date.now());
      entry.timeoutDeadlineAt = undefined;
    } else if (!deps.coordinator.isExecutionPaused?.(id)) {
      if (entry.deferredDecision) {
        const decision = entry.deferredDecision;
        const source = entry.deferredPlanSource;
        entry.deferredDecision = undefined;
        entry.deferredPlanSource = undefined;
        if (source) deps.interactions!.resolve(requestId, decision, source);
        else deps.interactions!.resolve(requestId, decision);
      } else deps.interactions!.resumeTimeout(requestId);
    }
  }
}

export async function runSessionExecutionAction(params: {
  targetSessionId: string;
  action: 'pause' | 'resume' | 'retry' | 'compact';
  instructions?: string;
  beforeMutation: () => Promise<void>;
  beforeDelivery?: () => Promise<void>;
  assertCompactAuthority?: () => void;
}, deps: {
  coordinator: {
    ensureQueueRestored(id: string): Promise<void>;
    setExecutionPaused(id: string, paused: boolean): void;
    isExecutionPaused(id: string): boolean;
    isQueuePaused(id: string): boolean;
    getQueueBlock(id: string): { code: string; queuedMessageId: string; nextAction: string; message: string } | undefined;
    resume(id: string): unknown;
    retryLastErrorWithOutcome(id: string, expectedQueueHeadClientId?: string, expectedSwitchRevision?: number,
      guards?: { beforeMutation?: () => Promise<void>; beforeDelivery?: () => Promise<void>; ownerConfirmed?: boolean }): Promise<{
        outcome: 'resumed' | 'superseded' | 'no-progress';
      }>;
  };
  persist(id: string): Promise<void>;
  compact(id: string, instructions: string | undefined, beforeMutation: () => Promise<void>, beforeDelivery: () => Promise<void>, assertCompactAuthority?: () => void): Promise<unknown>;
  interactions?: SessionExecutionPauseInteractions;
}) {
  const { targetSessionId: id, action, beforeMutation } = params;
  const { coordinator } = deps;
  await coordinator.ensureQueueRestored(id);
  await beforeMutation();
  const beforeDelivery = params.beforeDelivery ?? beforeMutation;
  if (action === 'compact') {
    const native = await deps.compact(id, params.instructions, beforeMutation, beforeDelivery, params.assertCompactAuthority) as {
      error?: unknown; tokensBefore?: unknown; estimatedTokensAfter?: unknown; noop?: unknown } | null;
    if (typeof native?.error === 'string' && native.error) {
      return { ok: false as const, errorCode: 'COMPACT_FAILED', message: native.error };
    }
    return { ok: true as const, result: { status: 'requested' as const,
      ...(typeof native?.tokensBefore === 'number' ? { tokensBefore: native.tokensBefore } : {}),
      ...(typeof native?.estimatedTokensAfter === 'number' ? { estimatedTokensAfter: native.estimatedTokensAfter } : {}),
      ...(typeof native?.noop === 'boolean' ? { noop: native.noop } : {}) } };
  }
  if (action === 'pause' || action === 'resume') {
    const paused = action === 'pause';
    applySessionExecutionPause(id, paused, { coordinator, interactions: deps.interactions });
    if (!paused) coordinator.resume(id);
  } else {
    const { outcome } = await coordinator.retryLastErrorWithOutcome(id, undefined, undefined,
      { beforeMutation, beforeDelivery, ownerConfirmed: false });
    if (outcome !== 'resumed') {
      await beforeMutation();
      return { ok: false as const, errorCode: 'RETRY_NOT_STARTED',
        message: 'No retry was scheduled. The recoverable input is unavailable, has changed, or cannot be safely retried.' };
    }
  }
  await deps.persist(id);
  await beforeMutation();
  const queueBlock = action === 'resume' ? coordinator.getQueueBlock(id) : undefined;
  return { ok: true as const, result: {
    ...(action === 'retry' ? { status: 'requested' as const } : {}),
    executionPaused: coordinator.isExecutionPaused(id),
    queuePaused: coordinator.isQueuePaused(id),
    ...(queueBlock ? { queueBlock } : {}),
  } };
}
