import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { ControlSteerOutcome } from './agent-input-coordinator.desktop.js';
import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';

export type SessionQueueControlFailureCode =
  | 'QUEUED_MESSAGE_NOT_FOUND'
  | 'MESSAGE_CONSUMING'
  | 'MESSAGE_HELD'
  | 'QUEUE_HELD_BOUNDARY'
  | 'NOT_AUTHORIZED'
  | 'INVALID_ARGS'
  | 'UNSUPPORTED_CAPABILITY';

export type SessionQueueControlResult =
  | { ok: true; queuedMessageId: string }
  | {
      ok: false;
      errorCode: SessionQueueControlFailureCode;
      message: string;
    };

export interface SessionQueueControlSnapshot {
  pendingQueue: AgentInputQueuedMessage[];
  consumingClientIds: string[];
}

export type UnsupportedQueueSnapshot = { ok: false; errorCode: 'UNSUPPORTED_CAPABILITY'; message: string };

export type QueuedSteerFallbackReason =
  'NO_ACTIVE_TURN' | 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';

export type QueuedSteerOutcome =
  | { kind: 'steered' }
  | { kind: 'queued'; reason: QueuedSteerFallbackReason }
  | { kind: 'gone' };

export type SessionQueueSteerResult =
  | { ok: true; queuedMessageId: string; delivery: 'steered' }
  | { ok: true; queuedMessageId: string; delivery: 'queued'; reason: QueuedSteerFallbackReason }
  | Exclude<SessionQueueControlResult, { ok: true }>;

export type SessionQueueMoveResult =
  | { ok: true; queuedMessageId: string; position: number }
  | Exclude<SessionQueueControlResult, { ok: true }>;

export type SessionQueueHoldReleaseResult =
  | { ok: true; released: true }
  | Exclude<SessionQueueControlResult, { ok: true }>;

export interface SessionQueueControlDeps {
  getSnapshot(sessionId: string): Promise<SessionQueueControlSnapshot | UnsupportedQueueSnapshot>;
  replaceQueuedMessage(sessionId: string, clientId: string, next: AgentInputQueuedMessage, expected?: AgentInputQueuedMessage): boolean;
  removeQueuedMessage(sessionId: string, clientId: string, expected?: AgentInputQueuedMessage): boolean;
  steerQueuedMessage(sessionId: string, clientId: string): Promise<QueuedSteerOutcome>;
  moveQueuedMessage(sessionId: string, clientId: string, position: number): number | null | 'locked';
  holdQueuedMessage(sessionId: string, clientId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
  releaseQueueHold(sessionId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
}

export type SessionQueueHoldGate = { assertAuthorized?: () => void | Promise<void> };

export type SessionQueueAuthorization = (
  item: AgentInputQueuedMessage,
) => { ok: true } | { ok: false; message: string; errorCode?: 'UNSUPPORTED_CAPABILITY' };

type AcknowledgeControlResult = SessionQueueControlResult | { ok: false; errorCode: 'QUEUE_CHANGED' | 'INTERNAL' | 'LEAD_NOT_SUPPORTED'; message: string };

type BaseControlParams = {
  sessionId: string;
  queuedMessageId: string;
  authorize: SessionQueueAuthorization;
  beforeMutation?: () => Promise<void>;
};

export function createSessionQueueControlService(deps: SessionQueueControlDeps) {
  async function resolve(
    params: BaseControlParams,
  ): Promise<
    | { ok: true; item: AgentInputQueuedMessage; queue: readonly AgentInputQueuedMessage[] }
    | Exclude<SessionQueueControlResult, { ok: true }>
  > {
    const snapshot = await deps.getSnapshot(params.sessionId);
    if ('errorCode' in snapshot) return snapshot;
    if (snapshot.consumingClientIds.includes(params.queuedMessageId)) {
      return consumingFailure(params.queuedMessageId);
    }
    const item = snapshot.pendingQueue.find(
      (candidate) => candidate.clientId === params.queuedMessageId,
    );
    if (!item) return missingFailure(params.queuedMessageId);
    const authorization = params.authorize(item);
    if (!authorization.ok) {
      return {
        ok: false,
        errorCode: authorization.errorCode ?? 'NOT_AUTHORIZED',
        message: authorization.message,
      };
    }
    return { ok: true, item, queue: snapshot.pendingQueue };
  }

  async function classifyLostRace(
    sessionId: string,
    queuedMessageId: string,
  ): Promise<Exclude<SessionQueueControlResult, { ok: true }>> {
    const latest = await deps.getSnapshot(sessionId);
    if ('errorCode' in latest) return latest;
    return latest.consumingClientIds.includes(queuedMessageId)
      ? consumingFailure(queuedMessageId)
      : missingFailure(queuedMessageId);
  }

  return {
    async update(
      params: BaseControlParams & { message: string } & (
        | { rebuild: (item: AgentInputQueuedMessage, message: string) => AgentInputQueuedMessage }
        | { updateText: (expected: AgentInputQueuedMessage) => boolean }
      ),
    ): Promise<SessionQueueControlResult> {
      if (params.message.trim().length === 0) {
        return { ok: false, errorCode: 'INVALID_ARGS', message: 'message must not be empty' };
      }
      const resolved = await resolve(params);
      if (!resolved.ok) return resolved;
      await params.beforeMutation?.();
      if ('updateText' in params) {
        return params.updateText(resolved.item)
          ? { ok: true, queuedMessageId: params.queuedMessageId }
          : classifyLostRace(params.sessionId, params.queuedMessageId);
      }
      const next = params.rebuild(resolved.item, params.message);
      if (
        next.clientId !== params.queuedMessageId ||
        next.chatMessage.clientId !== params.queuedMessageId
      ) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: 'replacement must preserve queued message identity',
        };
      }
      if (!deps.replaceQueuedMessage(params.sessionId, params.queuedMessageId, next, resolved.item)) {
        return classifyLostRace(params.sessionId, params.queuedMessageId);
      }
      return { ok: true, queuedMessageId: params.queuedMessageId };
    },

    async cancel(params: BaseControlParams): Promise<SessionQueueControlResult> {
      const resolved = await resolve(params);
      if (!resolved.ok) return resolved;
      await params.beforeMutation?.();
      if (!deps.removeQueuedMessage(params.sessionId, params.queuedMessageId, resolved.item)) {
        return classifyLostRace(params.sessionId, params.queuedMessageId);
      }
      return { ok: true, queuedMessageId: params.queuedMessageId };
    },

    async acknowledge(
      params: BaseControlParams & {
        matchesReadVersion: (item: AgentInputQueuedMessage) => boolean;
        finish: (item: AgentInputQueuedMessage) => Promise<'acknowledged' | 'changed' | 'busy' | 'held' | 'unrestored' | 'uncertain' | 'not-lead'>;
      },
    ): Promise<AcknowledgeControlResult> {
      const resolved = await resolve(params);
      if (!resolved.ok) return resolved;
      if (!resolved.item.held && !params.matchesReadVersion(resolved.item)) return acknowledgementChanged();
      await params.beforeMutation?.();
      const outcome = resolved.item.held ? 'held' : await params.finish(resolved.item);
      if (outcome === 'held') return {
        ok: false, errorCode: 'MESSAGE_HELD', message: 'Release the queue stop point before acknowledging this report',
      };
      if (outcome === 'busy') return consumingFailure(params.queuedMessageId);
      if (outcome === 'unrestored') return {
        ok: false, errorCode: 'INTERNAL', message: 'Lead queue could not be restored; no messages were changed',
      };
      if (outcome === 'not-lead') return { ok: false, errorCode: 'LEAD_NOT_SUPPORTED', message: 'Acknowledgement requires an active Orca Lead' };
      if (outcome === 'changed') {
        const latest = await deps.getSnapshot(params.sessionId);
        if ('errorCode' in latest) return latest;
        if (latest.consumingClientIds.includes(params.queuedMessageId)) return consumingFailure(params.queuedMessageId);
        return latest.pendingQueue.some(item => item.clientId === params.queuedMessageId)
          ? acknowledgementChanged() : missingFailure(params.queuedMessageId);
      }
      if (outcome === 'uncertain') return {
        ok: false, errorCode: 'INTERNAL', message: 'Could not confirm acknowledgement on disk; do not retry blindly',
      };
      return { ok: true, queuedMessageId: params.queuedMessageId };
    },

    async steer(params: BaseControlParams): Promise<SessionQueueSteerResult> {
      const resolved = await resolve(params);
      if (!resolved.ok) return resolved;
      if (resolved.item.held === true) {
        return {
          ok: false,
          errorCode: 'MESSAGE_HELD',
          message: `queued message ${params.queuedMessageId} is the queue stop point; resume it before steering`,
        };
      }
      await params.beforeMutation?.();
      const outcome = await deps.steerQueuedMessage(params.sessionId, params.queuedMessageId);
      if (outcome.kind === 'gone') return classifyLostRace(params.sessionId, params.queuedMessageId);
      return outcome.kind === 'steered'
        ? { ok: true, queuedMessageId: params.queuedMessageId, delivery: 'steered' }
        : {
            ok: true,
            queuedMessageId: params.queuedMessageId,
            delivery: 'queued',
            reason: outcome.reason,
          };
    },

    async move(params: BaseControlParams & { position: number }): Promise<SessionQueueMoveResult> {
      if (!Number.isInteger(params.position) || params.position < 0) {
        return { ok: false, errorCode: 'INVALID_ARGS', message: 'position must be a non-negative integer' };
      }
      const resolved = await resolve(params);
      if (!resolved.ok) return resolved;
      await params.beforeMutation?.();
      if (resolved.item.held !== true) {
        const snapshot = await deps.getSnapshot(params.sessionId);
        if ('errorCode' in snapshot) return snapshot;
        const queue = snapshot.pendingQueue;
        const stopIndex = queue.findIndex((candidate) => candidate.held === true);
        const movingIndex = queue.findIndex(
          (candidate) => candidate.clientId === params.queuedMessageId,
        );
        if (stopIndex >= 0 && movingIndex >= 0) {
          const others = queue.filter((candidate) => candidate.clientId !== params.queuedMessageId);
          const insertAt = Math.max(0, Math.min(params.position, others.length));
          const simulated = [
            ...others.slice(0, insertAt),
            resolved.item,
            ...others.slice(insertAt),
          ];
          const finalStopIndex = simulated.findIndex((candidate) => candidate.held === true);
          const startsBeforeStop = movingIndex < stopIndex;
          const endsBeforeStop = insertAt < finalStopIndex;
          if (startsBeforeStop !== endsBeforeStop) {
            return {
              ok: false,
              errorCode: 'QUEUE_HELD_BOUNDARY',
              message: `queued message ${params.queuedMessageId} cannot move across the queue stop point`,
            };
          }
        }
      }
      const position = deps.moveQueuedMessage(
        params.sessionId,
        params.queuedMessageId,
        params.position,
      );
      if (position === null) return classifyLostRace(params.sessionId, params.queuedMessageId);
      if (position === 'locked') {
        return {
          ok: false,
          errorCode: 'MESSAGE_CONSUMING',
          message: `queued message ${params.queuedMessageId} is being edited and cannot be moved now`,
        };
      }
      return { ok: true, queuedMessageId: params.queuedMessageId, position };
    },

    async hold(params: BaseControlParams): Promise<SessionQueueControlResult> {
      const resolved = await resolve(params);
      if (!resolved.ok) return resolved;
      if (isAnsweredAsyncQuestionClientId(params.queuedMessageId)) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: `queued message ${params.queuedMessageId} is an automatic answer with no row in the queue; hold a visible message instead`,
        };
      }
      await params.beforeMutation?.();
      await deps.holdQueuedMessage(params.sessionId, params.queuedMessageId, {
        assertAuthorized: params.beforeMutation,
      });
      const latest = await deps.getSnapshot(params.sessionId);
      if ('errorCode' in latest) return latest;
      const row = latest.pendingQueue.find(
        (candidate) => candidate.clientId === params.queuedMessageId,
      );
      if (!row) return classifyLostRace(params.sessionId, params.queuedMessageId);
      if (row.held !== true) return consumingFailure(params.queuedMessageId);
      return { ok: true, queuedMessageId: params.queuedMessageId };
    },

    async releaseHold(params: {
      sessionId: string;
      beforeMutation?: () => Promise<void>;
    }): Promise<SessionQueueHoldReleaseResult> {
      const snapshot = await deps.getSnapshot(params.sessionId);
      if ('errorCode' in snapshot) return snapshot;
      await params.beforeMutation?.();
      await deps.releaseQueueHold(params.sessionId, { assertAuthorized: params.beforeMutation });
      return { ok: true, released: true };
    },
  };
}

function acknowledgementChanged(): AcknowledgeControlResult {
  return { ok: false, errorCode: 'QUEUE_CHANGED', message: 'Worker report changed; read the current queue before handling it' };
}

function missingFailure(queuedMessageId: string): Exclude<SessionQueueControlResult, { ok: true }> {
  return {
    ok: false,
    errorCode: 'QUEUED_MESSAGE_NOT_FOUND',
    message: `queued message ${queuedMessageId} not found — it may have been dispatched or cancelled already`,
  };
}

function consumingFailure(
  queuedMessageId: string,
): Exclude<SessionQueueControlResult, { ok: true }> {
  return {
    ok: false,
    errorCode: 'MESSAGE_CONSUMING',
    message: `queued message ${queuedMessageId} is being delivered and can no longer be modified`,
  };
}

export interface QueueReorderCoordinator {
  steerControlInput(
    sessionId: string,
    target: { queuedClientId: string },
    expectedTurn: { session: object; turnGeneration: number },
  ): Promise<ControlSteerOutcome>;
  isQueuePaused(sessionId: string): boolean;
  getQueueControlSnapshot(sessionId: string): { pendingQueue: readonly AgentInputQueuedMessage[] };
  getProjection(sessionId: string): {
    queueEditLocks: readonly string[];
    steeringQueueClientIds: readonly string[];
  };
  move(sessionId: string, clientId: string, targetIndex: number): unknown;
}

export function createQueueReorderAdapter(deps: {
  getLiveSession(sessionId: string):
    | {
        isTurnRunning(): boolean;
        getTurnGeneration(): number;
        capabilities: { sameTurnSteer: { supported: boolean } };
        remoteHostId?: string | null;
      }
    | null
    | undefined;
  hasSendToSessionLock(sessionId: string): boolean;
  getCoordinator(): QueueReorderCoordinator;
}): {
  steerStoredControlMessage(sessionId: string, clientId: string): Promise<QueuedSteerOutcome>;
  moveStoredControlMessage(sessionId: string, clientId: string, position: number): number | null | 'locked';
} {
  const waitingIndex = (sessionId: string, clientId: string): number =>
    deps
      .getCoordinator()
      .getQueueControlSnapshot(sessionId)
      .pendingQueue.findIndex((item) => item.clientId === clientId);
  return {
    async steerStoredControlMessage(sessionId, clientId) {
      const live = deps.getLiveSession(sessionId);
      if (!live?.isTurnRunning()) return { kind: 'queued', reason: 'NO_ACTIVE_TURN' };
      if (!live.capabilities.sameTurnSteer.supported || live.remoteHostId) {
        return { kind: 'queued', reason: 'STEER_UNSUPPORTED' };
      }
      if (deps.hasSendToSessionLock(sessionId)) return { kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' };
      const coordinator = deps.getCoordinator();
      const outcome = await coordinator.steerControlInput(
        sessionId,
        { queuedClientId: clientId },
        { session: live, turnGeneration: live.getTurnGeneration() },
      );
      if (outcome === 'steered') return { kind: 'steered' };
      if (outcome === 'rejected' || waitingIndex(sessionId, clientId) < 0) return { kind: 'gone' };
      if (outcome === 'queued' && coordinator.isQueuePaused(sessionId)) {
        return { kind: 'queued', reason: 'STEER_UNCERTAIN' };
      }
      return {
        kind: 'queued',
        reason: deps.getLiveSession(sessionId)?.isTurnRunning() ? 'INPUT_BOUNDARY_BUSY' : 'NO_ACTIVE_TURN',
      };
    },
    moveStoredControlMessage(sessionId, clientId, position) {
      const from = waitingIndex(sessionId, clientId);
      if (from < 0) return null;
      const coordinator = deps.getCoordinator();
      const projection = coordinator.getProjection(sessionId);
      if (projection.steeringQueueClientIds.includes(clientId)) return null;
      if (projection.queueEditLocks.includes(clientId)) return 'locked';
      const waitingCount = coordinator.getQueueControlSnapshot(sessionId).pendingQueue.length;
      const to = Math.min(position, waitingCount - 1);
      coordinator.move(sessionId, clientId, to > from ? to + 1 : to);
      const index = waitingIndex(sessionId, clientId);
      return index < 0 ? null : index;
    },
  };
}
