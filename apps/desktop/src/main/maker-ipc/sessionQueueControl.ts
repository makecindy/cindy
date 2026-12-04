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

/** 排队消息转插话没插成时的原因；消息仍留在队列里。 */
export type QueuedSteerFallbackReason =
  'NO_ACTIVE_TURN' | 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';

/** Host-side outcome; `gone` means the row left the queue without being steered. */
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
  /**
   * Moves among waiting rows; returns the final waiting-row index, null when it is gone,
   * or 'locked' while the user is editing it.
   */
  moveQueuedMessage(sessionId: string, clientId: string, position: number): number | null | 'locked';
  /** 把停点移到这条消息上（至多一个，已有的停点被清掉）。实现可以异步：宿主以异步持久化闸门收口。 */
  holdQueuedMessage(sessionId: string, clientId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
  /** 清掉目标队列上的停点；队列没有停点时无操作。 */
  releaseQueueHold(sessionId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
}

/** 停点真正落到队列前的最后一道权限断言；实现必须在排队等待结束后再跑一遍（与 stop 的 assertAuthority 同口径）。 */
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

/**
 * 排队消息控制的统一事务边界。Orca 与 cindy_helper 只提供身份策略和正文重建，
 * 恢复后定位、consuming 拒绝、replace/remove 竞态复核都只在这里维护。
 */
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
    // 把这次读到的队列一起带出去:停点判定复用同一份快照,不再多读一次
    // (调用方按次编排的快照序列不能被内部多出的读取打乱)。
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

    /** 转插话不改正文与身份；没插成时消息原位保留并说明原因。 */
    async steer(params: BaseControlParams): Promise<SessionQueueSteerResult> {
      const resolved = await resolve(params);
      if (!resolved.ok) return resolved;
      // 停点条目不会参与当前轮,插话与它的语义直接冲突;要先恢复再决定。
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
      // 其它条目不得跨过停点:否则停点会把一条本该执行的消息静默降到不执行
      // 的一侧。停点前后各自区间内的排序仍然可用,停点条目自身也可以移动。
      // 必须在**实际移动**这一步按最新队列判定:权限复核是异步的,期间用户可能刚设好
      // 或移动了停点,用复核前的副本会放行一次真正越界的移动。
      if (resolved.item.held !== true) {
        const snapshot = await deps.getSnapshot(params.sessionId);
        if ('errorCode' in snapshot) return snapshot;
        const queue = snapshot.pendingQueue;
        const stopIndex = queue.findIndex((candidate) => candidate.held === true);
        const movingIndex = queue.findIndex(
          (candidate) => candidate.clientId === params.queuedMessageId,
        );
        if (stopIndex >= 0 && movingIndex >= 0) {
          // `position` 是移动后的最终下标(适配器再换算成 coordinator 的插入下标),
          // 这里直接按同一语义模拟落点,避免两套下标语义混用。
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

    /** 把停点移到这条：前面的照常执行，到它为止不再自动发送。 */
    async hold(params: BaseControlParams): Promise<SessionQueueControlResult> {
      const resolved = await resolve(params);
      if (!resolved.ok) return resolved;
      // 异步回答不在队列界面上,没有「继续」入口;协调器会静默拒绝,这里先把原因说清楚,
      // 免得调用方把它当成「正在投递」而去等一个不会变的队列。
      if (isAnsweredAsyncQuestionClientId(params.queuedMessageId)) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: `queued message ${params.queuedMessageId} is an automatic answer with no row in the queue; hold a visible message instead`,
        };
      }
      await params.beforeMutation?.();
      // 守卫要传进宿主持久化闸门：入口断言只能拦住还没排队的调用，等压缩/发送
      // 命令让完后权限可能已被撤销，落停点前必须再断言一次。
      await deps.holdQueuedMessage(params.sessionId, params.queuedMessageId, {
        assertAuthorized: params.beforeMutation,
      });
      // coordinator 对「刚好开始投递」的那一帧是静默拒绝的，回读确认，别让调用方
      // 以为挂上了停点、实际队列还在往前跑。
      const latest = await deps.getSnapshot(params.sessionId);
      if ('errorCode' in latest) return latest;
      const row = latest.pendingQueue.find(
        (candidate) => candidate.clientId === params.queuedMessageId,
      );
      if (!row) return classifyLostRace(params.sessionId, params.queuedMessageId);
      if (row.held !== true) return consumingFailure(params.queuedMessageId);
      return { ok: true, queuedMessageId: params.queuedMessageId };
    },

    /** 解掉停点；没有停点也算成功（幂等）。 */
    async releaseHold(params: {
      sessionId: string;
      beforeMutation?: () => Promise<void>;
    }): Promise<SessionQueueHoldReleaseResult> {
      // 先按真实队列判:重启后还没装载的队列在内存里是空的,直接清会报成功却
      // 什么都没清,快照一装载旧停点又回来(插件能解尚未打开的任务)。
      const snapshot = await deps.getSnapshot(params.sessionId);
      if ('errorCode' in snapshot) return snapshot;
      await params.beforeMutation?.();
      // 与 hold 同口径：等待期间权限可能被撤销，落停点前在闸门内重断言。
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

/** createQueueReorderAdapter 只需要 coordinator 的这几项能力。 */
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

/**
 * Host adapter shared by cindy_orca and cindy_helper. Capability, remote-host and turn
 * identity are decided here; queue guards, the pre-dispatch re-check and acceptance
 * bookkeeping stay in the coordinator.
 */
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
      // rejected = screening discarded the row; any other outcome without the row is a lost race.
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
      // A row that started steering is being consumed; move() would silently refuse it.
      if (projection.steeringQueueClientIds.includes(clientId)) return null;
      // Same rule as the queue UI: a row the user is editing keeps its place.
      if (projection.queueEditLocks.includes(clientId)) return 'locked';
      const waitingCount = coordinator.getQueueControlSnapshot(sessionId).pendingQueue.length;
      const to = Math.min(position, waitingCount - 1);
      // coordinator.move 的 targetIndex 是「插到原队列第 n 条之前」。
      coordinator.move(sessionId, clientId, to > from ? to + 1 : to);
      const index = waitingIndex(sessionId, clientId);
      return index < 0 ? null : index;
    },
  };
}
