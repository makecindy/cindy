import { sanitizeSourceMessageClientId } from '@cindy/maker-shared/message-source';
import { formatForwardedRequest, type CapturedAgentRequest } from './forwardedRequest.js';
import type { AgentRequestReceipt } from '../../shared/forwardedRequest.js';
import type {
  AgentKind,
  EngineKind,
  Effort,
  PermissionMode,
  SessionGracefulStopResult,
  SessionTurnControlSnapshot,
} from '@cindy/maker-core';
import { assertTaskActionCurrent, bindTaskActionInput, captureTaskActionGuard, captureTaskActionDeliveryGuard, combineInputGuards, hasTaskActionAuthorization, settleTaskActionInput, type TaskActionDeliveryGuard } from './taskActionAuthorization.js';
import { revokeTrustedDesktopQueuedOrigin } from './queuedInputOrigin.js';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import type { SessionRuntimeProfile as ToolRuntimeProfile } from '@cindy/mcps';
import {
  projectSessionContextWindow,
  resolveSessionContextWindowBudget,
  type SessionContextWindowRequest,
  type SessionContextWindowSource,
  type SessionContextWindowView,
} from './sessionContextWindowControl.js';

import type {
  PendingSessionRuntimeMutation,
  SessionRuntimeProfile,
  SessionRuntimeRouteChange,
} from './sessionRuntimeControl.js';

import {
  canEditQueuedMessage,
  updateQueuedMessageText,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import {
  createSessionQueueControlService,
  type QueuedSteerOutcome,
  type SessionQueueHoldGate,
  type SessionQueueHoldReleaseResult,
  type SessionQueueMoveResult,
  type SessionQueueSteerResult,
} from './sessionQueueControl.js';

type Failure<Code extends string> = { ok: false; errorCode: Code; message: string; data?: Record<string, unknown> };

export type SessionQueuedMessageControlResult =
  | { ok: true; queuedMessageId: string }
  | Failure<
      | 'NOT_FOUND'
      | 'QUEUED_MESSAGE_NOT_FOUND'
      | 'MESSAGE_CONSUMING'
      | 'MESSAGE_HELD'
      | 'QUEUE_HELD_BOUNDARY'
      | 'NOT_AUTHORIZED'
      | 'INVALID_ARGS'
      | 'UNSUPPORTED_CAPABILITY'
    >;

export type SessionSteerResult =
  | { ok: true; queuedMessageId: string }
  | Failure<'NOT_FOUND' | 'NO_ACTIVE_TURN' | 'UNSUPPORTED_CAPABILITY' | 'DELIVERY_FAILED'>;

export type SessionStopResult =
  | {
      ok: true;
      status: 'no-active-turn' | 'waiting-for-safe-point' | 'requested' | 'unconfirmed';
      turnGeneration?: number;
      reason?: string;
    }
  | Failure<'NOT_FOUND' | 'UNSUPPORTED_CAPABILITY'>;

/**
 * A route change waiting for its boundary. `user` marks a picker choice staged for the next
 * send; Agent tools see it so they do not revise a selection they cannot see.
 */
export type SessionRuntimePendingProjection =
  | PendingSessionRuntimeMutation
  | { generation: number; source: 'user'; profile: SessionRuntimeProfile };

export interface SessionRuntimeRouteSource {
  kind: 'local' | 'device' | 'share';
  providerDeviceId: string;
  providerDeviceName: string | null;
  accountId?: string | null;
  managedBy?: 'model-group' | 'provider-group' | null;
  modelGroup?: { id: string; name: string } | null;
}

export interface SessionRuntimeDetails extends SessionActivitySnapshot {
  permissionMode?: PermissionMode;
  runtimeGeneration: number;
  baselineProfile: ToolRuntimeProfile<EngineKind>;
  effectiveProfile: ToolRuntimeProfile<EngineKind>;
  pendingMutation: SessionRuntimePendingProjection | null;
  fallbackEnabled: boolean;
  routeSource?: SessionRuntimeRouteSource;
  lastRouteChange?: SessionRuntimeRouteChange | null;
}

export type SessionRuntimeResult =
  { ok: true; runtime: SessionRuntimeDetails } | Failure<'NOT_FOUND'>;

export type SessionRuntimeSetResult<Kind extends EngineKind = AgentKind> =
  | {
      ok: true;
      status: 'applied' | 'deferred';
      effectiveBoundary?: 'next_send';
      generation: number;
      effectiveProfile: ToolRuntimeProfile<Kind>;
      pendingMutation: SessionRuntimePendingProjection | null;
      permissionMode?: PermissionMode;
      modelGroup?: string;
      /** model_group=null：是否真的解除了智能路由托管（false = 本来就没有托管）。 */
      detached?: boolean;
    }
  | Failure<'NOT_FOUND' | 'CONFLICT' | 'INVALID_ARGS' | 'ROUTE_UNAVAILABLE' | 'UNSUPPORTED_CAPABILITY' | 'INTERNAL'>;

export type SessionContextWindowResult =
  | { ok: true; contextWindow: SessionContextWindowView }
  | Failure<'NOT_FOUND' | 'UNSUPPORTED_CAPABILITY'>;

export type SessionContextWindowSetResult =
  | { ok: true; changed: boolean; effectiveBoundary: 'next_send'; contextWindow: SessionContextWindowView }
  | Failure<'NOT_FOUND' | 'UNSUPPORTED_CAPABILITY' | 'INVALID_ARGS'>;

export interface SessionControlLiveSession {
  agentKind: EngineKind;
  capabilities: {
    sameTurnSteer: { supported: boolean };
    permissionModes?: readonly { id: PermissionMode }[];
    setPermissionModeMidSession?: { supported: boolean };
  };
  isTurnRunning(): boolean;
  getTurnGeneration(): number;
  requestGracefulStop(): Promise<SessionGracefulStopResult>;
  getTurnControlSnapshot(): SessionTurnControlSnapshot;
  /** 运行期用量快照；只读其中的工作窗口（get_session_context_window 以实际生效的值为准）。 */
  getUsageSnapshot?(): { contextWindow: number };
}

export interface SessionSteerTurnIdentity {
  session: SessionControlLiveSession;
  turnGeneration: number;
  beforeMutation?: () => Promise<void>;
}

/** Host-authenticated remote plugin caller (from maker:session:handoff, never MCP args). */
export interface SessionControlRemotePluginCaller {
  source: NonNullable<AgentInputQueuedMessage['sourcePlugin']>;
  assertCurrent(): void;
}

/** Host-authenticated remote steer sender (from maker:session:handoff, never MCP args). */
export type SessionControlRemoteSteerSender =
  | {
      kind: 'session';
      senderSessionId: string;
      senderSessionTitle?: string;
      senderMessageClientId?: string;
      autoReviewUserText: AgentRequestReceipt | string;
    }
  | {
      kind: 'plugin';
      sourcePlugin: NonNullable<AgentInputQueuedMessage['sourcePlugin']>;
      autoReviewUserText: string;
    };

export interface SessionControlServiceDeps {
  /** The gateway supplies the real plugin identity; tool arguments cannot grant this access. */
  getPluginCaller?(): { source: NonNullable<AgentInputQueuedMessage['sourcePlugin']>; assertCurrent(): void } | undefined;
  runSessionAction?(params: {
    targetSessionId: string;
    action: 'pause' | 'resume' | 'retry' | 'compact';
    instructions?: string;
    beforeMutation: () => Promise<void>;
    beforeDelivery?: () => Promise<void>;
  }): Promise<{ ok: true; result: unknown } | Failure<string>>;
  sessionExists(sessionId: string): Promise<boolean>;
  /**
   * The task runs on a plugin-provided engine (ACP), whose runtime is not controlled here.
   * Required so both launchers (Desktop and Node Host) wire it.
   */
  isPluginEngineTask(sessionId: string): Promise<boolean>;
  getLiveSession(sessionId: string): SessionControlLiveSession | null;
  getSessionActivitySnapshot(sessionId: string): Promise<SessionActivitySnapshot>;
  getSessionRuntimeDetails(sessionId: string): Promise<SessionRuntimeDetails>;
  setSessionPermissionMode?(params: { sessionId: string; mode: PermissionMode; beforeMutation?: () => Promise<void> }): Promise<unknown>;
  setSessionRuntime(params: {
    targetSessionId: string;
    expectedGeneration?: number;
    beforeMutation?: () => Promise<void>;
    /** Host-only: keep/replace model-group binding when switching via a model group. */
    preserveModelGroupBinding?: boolean;
    builtinSourceOnly?: true;
    patch: {
      harness?: AgentKind;
      agentDeviceId?: string | null;
      model?: string;
      modelGroup?: string;
      providerId?: string | null;
      effort?: Effort | null;
      fastMode?: boolean | 'ultrafast';
      permissionMode?: PermissionMode;
    };
  }): Promise<SessionRuntimeSetResult<EngineKind>>;
  /**
   * 退出任务的智能路由托管（与任务里「退出智能路由」同一条：取消待生效的路由选择并解除绑定，
   * 保留当前模型与来源）。返回是否真的解除了什么。Desktop 与 Node Host 都必须接入。
   */
  detachSessionModelGroup(sessionId: string, beforeMutation: () => Promise<void>): Promise<boolean>;
  /**
   * 任务窗口档位的事实（与上下文圆环浮层同一份权威边界）；null = 解不出路由（工具报不支持）。
   * Desktop 与 Node Host 都必须接入。
   */
  readSessionContextWindow(sessionId: string): Promise<SessionContextWindowSource | null>;
  /** 与浮层同一条写入链路（review 锁 + 落库 + 运行时应用）。 */
  commitSessionContextWindowBudget(params: {
    sessionId: string;
    budget: number | null;
    beforeMutation: () => Promise<void>;
  }): Promise<void>;
  assertExternalInputAllowed(sessionId: string): Promise<void>;
  createQueuedMessage(params: {
    targetSessionId: string;
    callerSessionId?: string;
    queuedMessageId: string;
    message: string;
    remoteSender?: SessionControlRemoteSteerSender;
    taskActionDeliveryGuard?: TaskActionDeliveryGuard;
  }): Promise<AgentInputQueuedMessage>;
  /**
   * The editing task's current request decides whether an edited hand-off still speaks for
   * the owner. Omitted keeps the item's provenance without owner authority.
   */
  captureRequest?(callerSessionId: string, message: string, target: { sessionId: string }): Promise<CapturedAgentRequest>;
  steerQueuedMessage(
    sessionId: string,
    item: AgentInputQueuedMessage,
    expectedTurn: SessionSteerTurnIdentity,
  ): Promise<boolean>;
  getQueueSnapshot(sessionId: string): Promise<{
    pendingQueue: AgentInputQueuedMessage[];
    consumingClientIds: string[];
  }>;
  replaceQueuedMessage(sessionId: string, clientId: string, next: AgentInputQueuedMessage, expected?: AgentInputQueuedMessage): boolean;
  updateQueuedMessageText?(sessionId: string, expected: AgentInputQueuedMessage, text: string,
    finalize: (updated: AgentInputQueuedMessage) => AgentInputQueuedMessage): boolean;
  removeQueuedMessage(sessionId: string, clientId: string, expected?: AgentInputQueuedMessage): boolean;
  steerStoredQueuedMessage(sessionId: string, clientId: string): Promise<QueuedSteerOutcome>;
  moveQueuedMessage(sessionId: string, clientId: string, position: number): number | null | 'locked';
  holdQueuedMessage(sessionId: string, clientId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
  releaseQueueHold(sessionId: string, gate?: SessionQueueHoldGate): void | Promise<void>;
  createId(): string;
}

export function createSessionControlService(deps: SessionControlServiceDeps) {
  const queueControl = createSessionQueueControlService({
    getSnapshot: deps.getQueueSnapshot,
    replaceQueuedMessage: deps.replaceQueuedMessage,
    removeQueuedMessage: deps.removeQueuedMessage,
    steerQueuedMessage: deps.steerStoredQueuedMessage,
    moveQueuedMessage: deps.moveQueuedMessage,
    holdQueuedMessage: deps.holdQueuedMessage,
    releaseQueueHold: deps.releaseQueueHold,
  });

  async function ensureTarget(sessionId: string): Promise<Failure<'NOT_FOUND'> | null> {
    // A live Session is authoritative even when its persisted metadata is temporarily
    // unavailable. Only a successful metadata lookup may classify the target as absent.
    if (deps.getLiveSession(sessionId)) return null;
    return (await deps.sessionExists(sessionId))
      ? null
      : { ok: false, errorCode: 'NOT_FOUND', message: `session ${sessionId} not found` };
  }

  async function getSessionContextWindow(params: {
    targetSessionId: string;
  }): Promise<SessionContextWindowResult> {
    const missing = await ensureTarget(params.targetSessionId);
    if (missing) return missing;
    if (await deps.isPluginEngineTask(params.targetSessionId)) {
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
        message: 'This task runs on a plugin engine, whose context window is managed by the plugin.' };
    }
    const source = await deps.readSessionContextWindow(params.targetSessionId);
    if (!source) {
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'This task has no model route with a context window yet.' };
    }
    const runtimeWindow = deps.getLiveSession(params.targetSessionId)?.getUsageSnapshot?.().contextWindow;
    return { ok: true, contextWindow: projectSessionContextWindow(
      runtimeWindow === undefined ? source : { ...source, runtimeWindow },
    ) };
  }

  async function setSessionContextWindow(params: {
    targetSessionId: string;
    window: SessionContextWindowRequest;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionContextWindowSetResult> {
    const beforeMutation = combineInputGuards(params.beforeMutation, assertTaskActionCurrent) ?? (async () => {});
    const read = await getSessionContextWindow({ targetSessionId: params.targetSessionId });
    if (!read.ok) return read;
    const resolved = resolveSessionContextWindowBudget(read.contextWindow, params.window);
    if (!resolved.ok) return { ok: false, errorCode: 'INVALID_ARGS', message: resolved.message };
    await beforeMutation();
    if (resolved.budget === read.contextWindow.budget) {
      return { ok: true, changed: false, effectiveBoundary: 'next_send', contextWindow: read.contextWindow };
    }
    await deps.commitSessionContextWindowBudget({
      sessionId: params.targetSessionId,
      budget: resolved.budget,
      beforeMutation,
    });
    const after = await getSessionContextWindow({ targetSessionId: params.targetSessionId });
    return {
      ok: true,
      changed: true,
      effectiveBoundary: 'next_send',
      contextWindow: after.ok ? after.contextWindow : read.contextWindow,
    };
  }

  return {
    async controlSession(params: {
      targetSessionId: string;
      action: 'pause' | 'resume' | 'retry' | 'compact';
      instructions?: string;
      /** Host-only authorization check after async reads, immediately before mutation. */
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<{ ok: true; result: unknown } | Failure<string>> {
      const plugin = params.remotePluginCaller ?? deps.getPluginCaller?.();
      await assertTaskActionCurrent();
      const actionGuard = captureTaskActionGuard();
      const deliveryGuard = captureTaskActionDeliveryGuard();
      const beforeMutation = async () => { await params.beforeMutation?.(); await actionGuard?.(); plugin?.assertCurrent(); };
      const beforeDelivery = deliveryGuard
        ? async () => { await params.beforeMutation?.(); await deliveryGuard(); plugin?.assertCurrent(); }
        : beforeMutation;
      const missing = await ensureTarget(params.targetSessionId);
      await beforeMutation();
      if (missing) return missing;
      if (!deps.runSessionAction) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Session control is unavailable on this Host' };
      await deps.assertExternalInputAllowed(params.targetSessionId);
      await beforeMutation();
      try {
        return await deps.runSessionAction({
          targetSessionId: params.targetSessionId,
          action: params.action,
          ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
          beforeMutation,
          beforeDelivery,
        });
      } catch (error) {
        const code = error instanceof Error && error.name === 'NotSupportedError' && params.action === 'compact'
          ? 'UNSUPPORTED_CAPABILITY' : (error as { code?: unknown } | null)?.code;
        if (typeof code === 'string' && ['UNSUPPORTED_CAPABILITY', 'PRECONDITION_FAILED', 'NOT_FOUND', 'SESSION_RUNNING', 'COMPACT_FAILED'].includes(code))
          return { ok: false, errorCode: code, message: error instanceof Error ? error.message : 'Session action is unavailable' };
        throw error;
      }
    },
    async updateQueuedMessage(params: {
      callerSessionId?: string;
      targetSessionId: string;
      queuedMessageId: string;
      /** Host-only authorization check after async reads, immediately before mutation. */
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
      remoteCapturedRequest?: AgentRequestReceipt;
      taskActionDeliveryGuard?: TaskActionDeliveryGuard;
      message: string;
    }): Promise<SessionQueuedMessageControlResult> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      const plugin = params.callerSessionId ? undefined : (params.remotePluginCaller ?? deps.getPluginCaller?.());
      const update = {
        sessionId: params.targetSessionId,
        queuedMessageId: params.queuedMessageId,
        message: params.message,
        beforeMutation: combineInputGuards(params.beforeMutation, assertTaskActionCurrent, plugin ? async () => plugin.assertCurrent() : undefined),
      };
      let previousItem: AgentInputQueuedMessage | undefined;
      if (plugin) {
        const edit = deps.updateQueuedMessageText;
        if (!edit) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Queued message text editing is unavailable' };
        const result = await queueControl.update({
          ...update,
          authorize: (item) => canEditQueuedMessage(item)
            ? { ok: true }
            : { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'This queued message is not editable in the task interface' },
          updateText: (expected) => {
            previousItem = expected;
            return edit(params.targetSessionId, expected, params.message, (updated) => {
              revokeTrustedDesktopQueuedOrigin(updated);
              updated.sourcePlugin = plugin.source;
              updated.autoReviewUserText = { kind: 'agent-request' };
              bindTaskActionInput(params.targetSessionId, updated, params.taskActionDeliveryGuard);
              return updated;
            });
          },
        });
        if (result.ok && previousItem && params.taskActionDeliveryGuard) {
          await settleTaskActionInput(previousItem).catch(() => undefined);
        }
        return result;
      }
      const captured = params.remoteCapturedRequest !== undefined
        ? { autoReviewUserText: params.remoteCapturedRequest }
        : params.callerSessionId && !params.callerSessionId.includes('::')
          ? await deps.captureRequest?.(params.callerSessionId, params.message, { sessionId: params.targetSessionId })
          : undefined;
      const result = await queueControl.update({
        ...update,
        authorize: (item) => authorizeSessionQueueItem(item, params.callerSessionId),
        rebuild: (item, message) => {
          previousItem = item;
          const next = rebuildSessionQueueItem(item, message, captured?.autoReviewUserText);
          bindTaskActionInput(params.targetSessionId, next, params.taskActionDeliveryGuard);
          return next;
        },
      });
      if (result.ok && previousItem && params.taskActionDeliveryGuard) {
        await settleTaskActionInput(previousItem).catch(() => undefined);
      }
      return result;
    },

    async cancelQueuedMessage(params: {
      callerSessionId?: string;
      targetSessionId: string;
      queuedMessageId: string;
      /** Host-only authorization check after async reads, immediately before mutation. */
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<SessionQueuedMessageControlResult> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      const plugin = params.callerSessionId ? undefined : (params.remotePluginCaller ?? deps.getPluginCaller?.());
      return queueControl.cancel({
        sessionId: params.targetSessionId,
        queuedMessageId: params.queuedMessageId,
        authorize: (item) => plugin ? { ok: true } : authorizeSessionQueueItem(item, params.callerSessionId),
        beforeMutation: combineInputGuards(params.beforeMutation, assertTaskActionCurrent, plugin ? async () => plugin.assertCurrent() : undefined),
      });
    },

    async steerQueuedMessage(params: {
      callerSessionId?: string;
      targetSessionId: string;
      queuedMessageId: string;
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<SessionQueueSteerResult | Failure<'NOT_FOUND'>> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      const plugin = params.callerSessionId ? undefined : (params.remotePluginCaller ?? deps.getPluginCaller?.());
      return queueControl.steer({
        sessionId: params.targetSessionId,
        queuedMessageId: params.queuedMessageId,
        beforeMutation: combineInputGuards(params.beforeMutation, assertTaskActionCurrent, plugin ? async () => plugin.assertCurrent() : undefined),
        authorize: (item) =>
          plugin ? { ok: true } : authorizeSessionQueueReorder(item, params.callerSessionId, params.targetSessionId),
      });
    },

    async moveQueuedMessage(params: {
      callerSessionId?: string;
      targetSessionId: string;
      queuedMessageId: string;
      position: number;
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<SessionQueueMoveResult | Failure<'NOT_FOUND'>> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      const plugin = params.callerSessionId ? undefined : (params.remotePluginCaller ?? deps.getPluginCaller?.());
      return queueControl.move({
        sessionId: params.targetSessionId,
        queuedMessageId: params.queuedMessageId,
        position: params.position,
        beforeMutation: combineInputGuards(params.beforeMutation, assertTaskActionCurrent, plugin ? async () => plugin.assertCurrent() : undefined),
        authorize: (item) =>
          plugin ? { ok: true } : authorizeSessionQueueReorder(item, params.callerSessionId, params.targetSessionId),
      });
    },

    /** 把队列停点移到这条消息上；权限口径与插话/排序一致。 */
    async holdQueuedMessage(params: {
      callerSessionId?: string;
      targetSessionId: string;
      queuedMessageId: string;
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<SessionQueuedMessageControlResult | Failure<'NOT_FOUND'>> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      // 插件调用没有自己的队列，与插话/排序一致：停点放到目标队列，由宿主复核插件身份。
      const plugin = params.callerSessionId ? undefined : (params.remotePluginCaller ?? deps.getPluginCaller?.());
      return queueControl.hold({
        sessionId: params.targetSessionId,
        queuedMessageId: params.queuedMessageId,
        beforeMutation: combineInputGuards(params.beforeMutation, assertTaskActionCurrent, plugin ? async () => plugin.assertCurrent() : undefined),
        authorize: (item) =>
          plugin ? { ok: true } : authorizeSessionQueueReorder(item, params.callerSessionId, params.targetSessionId),
      });
    },

    /** 解掉目标队列的停点；session 调用只解自己的队列，插件调用与设置停点同权限。 */
    async releaseQueueHold(params: {
      callerSessionId?: string;
      targetSessionId: string;
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<SessionQueueHoldReleaseResult | Failure<'NOT_FOUND' | 'NOT_AUTHORIZED'>> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      // 插件没有自己的队列：与 hold/插话/排序 一致，由宿主复核插件身份。
      const plugin = params.callerSessionId ? undefined : (params.remotePluginCaller ?? deps.getPluginCaller?.());
      if (!plugin && params.callerSessionId !== params.targetSessionId) {
        return {
          ok: false,
          errorCode: 'NOT_AUTHORIZED',
          message: 'only the session that owns the queue can release its stop point',
        };
      }
      return queueControl.releaseHold({
        sessionId: params.targetSessionId,
        beforeMutation: combineInputGuards(
          params.beforeMutation,
          assertTaskActionCurrent,
          plugin ? async () => plugin.assertCurrent() : undefined,
        ),
      });
    },

    async steerSession(params: {
      callerSessionId?: string;
      targetSessionId: string;
      message: string;
      /** Host-owned stable ID; the input coordinator owns acceptance deduplication. */
      queuedMessageId?: string;
      remoteSender?: SessionControlRemoteSteerSender;
      taskActionDeliveryGuard?: TaskActionDeliveryGuard;
      beforeMutation?: () => Promise<void>;
    }): Promise<SessionSteerResult> {
      const beforeMutation = combineInputGuards(params.beforeMutation, assertTaskActionCurrent);
      const missing = await ensureTarget(params.targetSessionId);
      await beforeMutation?.();
      if (missing) return missing;
      try {
        await deps.assertExternalInputAllowed(params.targetSessionId);
      } catch (error) {
        await beforeMutation?.();
        if ((error as { code?: unknown }).code === 'UNSUPPORTED_CAPABILITY') {
          return {
            ok: false,
            errorCode: 'UNSUPPORTED_CAPABILITY',
            message: error instanceof Error ? error.message : String(error),
          };
        }
        throw error;
      }
      await beforeMutation?.();
      const live = deps.getLiveSession(params.targetSessionId);
      if (!live?.isTurnRunning()) {
        return {
          ok: false,
          errorCode: 'NO_ACTIVE_TURN',
          message: `session ${params.targetSessionId} has no active turn`,
        };
      }
      if (!live.capabilities.sameTurnSteer.supported) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_CAPABILITY',
          message: `agent ${live.agentKind} does not support same-turn steer`,
        };
      }
      const turnGeneration = live.getTurnGeneration();
      const queuedMessageId = params.queuedMessageId ?? deps.createId();
      const item: AgentInputQueuedMessage = await deps.createQueuedMessage({
        ...params,
        queuedMessageId,
      });
      await beforeMutation?.();
      const current = deps.getLiveSession(params.targetSessionId);
      if (
        current !== live ||
        !current.isTurnRunning() ||
        current.getTurnGeneration() !== turnGeneration
      ) {
        return {
          ok: false,
          errorCode: 'NO_ACTIVE_TURN',
          message: `session ${params.targetSessionId} changed turns before steer was accepted`,
        };
      }
      const expectedTurn = { session: live, turnGeneration, beforeMutation };
      const accepted = await deps.steerQueuedMessage(params.targetSessionId, item, expectedTurn);
      if (!accepted) {
        const latest = deps.getLiveSession(params.targetSessionId);
        return latest === live &&
          latest.isTurnRunning() &&
          latest.getTurnGeneration() === turnGeneration
          ? {
              ok: false,
              errorCode: 'DELIVERY_FAILED',
              message: 'steer was not accepted at the current input boundary',
            }
          : {
              ok: false,
              errorCode: 'NO_ACTIVE_TURN',
              message: `session ${params.targetSessionId} turn ended before steer was accepted`,
            };
      }
      return { ok: true, queuedMessageId };
    },

    async stopSessionTurn(params: { targetSessionId: string; beforeMutation?: () => Promise<void> }): Promise<SessionStopResult> {
      const missing = await ensureTarget(params.targetSessionId);
      await combineInputGuards(params.beforeMutation, assertTaskActionCurrent)?.();
      if (missing) return missing;
      const live = deps.getLiveSession(params.targetSessionId);
      if (!live) return { ok: true, status: 'no-active-turn' };
      const result = await live.requestGracefulStop();
      if (result.status === 'unsupported') {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_CAPABILITY',
          message: `agent ${live.agentKind} does not support graceful stop`,
        };
      }
      return {
        ok: true,
        status: result.status,
        ...('turnGeneration' in result ? { turnGeneration: result.turnGeneration } : {}),
        ...('reason' in result ? { reason: result.reason } : {}),
      };
    },

    async getSessionRuntime(params: { targetSessionId: string }): Promise<SessionRuntimeResult> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      const [activity, details] = await Promise.all([
        deps.getSessionActivitySnapshot(params.targetSessionId),
        deps.getSessionRuntimeDetails(params.targetSessionId),
      ]);
      const control = deps.getLiveSession(params.targetSessionId)?.getTurnControlSnapshot();
      // Durable turn markers can still describe the previous turn when the
      // island has no snapshot for this session. Prefer current execution.
      const runningWithoutSnapshot = control?.active && control.pendingInteractionCount === 0
        && (activity.source === 'persisted' || activity.source === 'fallback');
      return {
        ok: true,
        runtime: {
          ...details,
          ...activity,
          ...(runningWithoutSnapshot && {
            source: 'live',
            phase: 'running',
            currentTurnActive: true,
            currentActionSummary: null,
            attention: false,
            lastActivityAtMs: null,
          }),
          turnGeneration: control?.turnGeneration ?? null,
          gracefulStopState: control?.gracefulStopState ?? 'none',
        },
      };
    },

    getSessionContextWindow,
    setSessionContextWindow,

    async setSessionRuntime(params: {
      targetSessionId: string;
      expectedGeneration?: number;
      beforeMutation?: () => Promise<void>;
      preserveModelGroupBinding?: boolean;
      builtinSourceOnly?: true;
      patch: {
        harness?: AgentKind;
        agentDeviceId?: string | null;
        model?: string;
        /** null = 退出智能路由托管（只能单独提交）。 */
        modelGroup?: string | null;
        providerId?: string | null;
        effort?: Effort | null;
        fastMode?: boolean | 'ultrafast';
        permissionMode?: PermissionMode;
      };
    }): Promise<SessionRuntimeSetResult<EngineKind>> {
      const missing = await ensureTarget(params.targetSessionId);
      if (params.beforeMutation) await params.beforeMutation();
      if (missing) return missing;
      if (params.patch.modelGroup === null) {
        const { modelGroup: _detach, ...rest } = params.patch;
        void _detach;
        if (Object.keys(rest).length > 0) {
          return { ok: false, errorCode: 'INVALID_ARGS', message: 'model_group=null (leave smart routing) must be sent on its own.' };
        }
        const plugin = deps.getPluginCaller?.();
        const beforeMutation = combineInputGuards(params.beforeMutation, assertTaskActionCurrent, plugin && (async () => plugin.assertCurrent()));
        const conflict = new Error('Runtime generation changed; read it again before retrying.');
        let detached: boolean;
        try {
          detached = await deps.detachSessionModelGroup(params.targetSessionId, async () => {
            const before = await deps.getSessionRuntimeDetails(params.targetSessionId);
            await beforeMutation?.();
            if (params.expectedGeneration !== undefined && before.runtimeGeneration !== params.expectedGeneration) throw conflict;
          });
        } catch (error) {
          if (error !== conflict) throw error;
          return { ok: false, errorCode: 'CONFLICT', message: conflict.message };
        }
        const after = await deps.getSessionRuntimeDetails(params.targetSessionId);
        return { ok: true, status: 'applied', generation: after.runtimeGeneration,
          effectiveProfile: after.effectiveProfile, pendingMutation: after.pendingMutation, detached };
      }
      // Plugin-engine tasks have no catalog runtime profile for in-place model/axis/permission changes (#14179),
      // but switching off the plugin engine onto an explicit built-in harness or custom route (model_group) is supported.
      const switchesOffPluginEngine = !params.builtinSourceOnly && params.patch.permissionMode === undefined
        && (params.patch.harness !== undefined || (typeof params.patch.modelGroup === 'string' && params.patch.modelGroup.trim().length > 0));
      if (!switchesOffPluginEngine && await deps.isPluginEngineTask(params.targetSessionId)) {
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
          message: 'This task runs on a plugin engine; set_session_runtime cannot change it. Change its model in the task\'s model picker.' };
      }
      // model_group=null 已在上面单独处理；其余路径只会带具体路由 id。
      const runtimeParams = { ...params, patch: params.patch as Omit<typeof params.patch, 'modelGroup'> & { modelGroup?: string } };
      if (runtimeParams.patch.permissionMode !== undefined) {
        if (hasTaskActionAuthorization(params.targetSessionId)) {
          return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
            message: 'An admitted task cannot change its own permission mode, including in a mixed runtime patch.' };
        }
        if (!deps.setSessionPermissionMode) return { ok: false, errorCode: 'INVALID_ARGS', message: 'Permission control is unavailable.' };
        const beforeMutation = combineInputGuards(params.beforeMutation, assertTaskActionCurrent);
        const { permissionMode, ...runtimePatch } = runtimeParams.patch;
        const hasRuntimePatch = Object.keys(runtimePatch).length > 0;
        let result: SessionRuntimeSetResult<EngineKind>;
        if (hasRuntimePatch) {
          const live = deps.getLiveSession(params.targetSessionId);
          if (live && (!live.capabilities.permissionModes?.some(mode => mode.id === permissionMode) ||
            live.capabilities.setPermissionModeMidSession?.supported !== true)) {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
              message: `The live ${live.agentKind} session does not support permission mode '${permissionMode}'. Runtime settings were not changed.` };
          }
          result = await deps.setSessionRuntime({ ...runtimeParams, patch: runtimePatch, beforeMutation });
        } else {
          const details = await deps.getSessionRuntimeDetails(params.targetSessionId);
          await beforeMutation?.();
          if (params.expectedGeneration !== undefined && details.runtimeGeneration !== params.expectedGeneration)
            return { ok: false, errorCode: 'CONFLICT', message: 'Runtime generation changed; read it again before retrying.' };
          result = { ok: true, status: 'applied', generation: details.runtimeGeneration,
            effectiveProfile: details.effectiveProfile, pendingMutation: details.pendingMutation };
        }
        if (!result.ok) return result;
        try {
          await beforeMutation?.();
          await deps.setSessionPermissionMode({ sessionId: params.targetSessionId, mode: permissionMode, beforeMutation });
        } catch (error) {
          if (!hasRuntimePatch) throw error;
          return { ok: false, errorCode: 'INTERNAL',
            message: `Runtime settings were ${result.status}, but permission_mode failed. Read get_session_runtime before retrying.`,
            data: { runtime: { status: result.status, generation: result.generation, fields: Object.keys(runtimePatch),
              ...(result.effectiveBoundary ? { effective_boundary: result.effectiveBoundary } : {}) },
              failed: 'permission_mode', original_error: {
                code: typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : null,
                message: error instanceof Error ? error.message : String(error),
              } },
          };
        }
        return { ...result, permissionMode };
      }
      return deps.setSessionRuntime({ ...runtimeParams,
        beforeMutation: combineInputGuards(params.beforeMutation, assertTaskActionCurrent),
      });
    },
  };
}

export function authorizeSessionQueueItem(
  item: AgentInputQueuedMessage,
  callerSessionId: string | undefined,
): { ok: true } | { ok: false; message: string } {
  return !!callerSessionId && item.origin?.kind === 'session' && item.origin.senderSessionId === callerSessionId
    ? { ok: true }
    : { ok: false, message: 'queued message was not sent by the current session' };
}

/**
 * 插话 / 排序不改正文：除了自己投递的消息，任务还可以处理自己队列里由其它任务或协同
 * 成员发来的机器消息。用户手打、伙伴委派、插件与定时任务的条目有各自的接受簿记，不开放。
 */
export function authorizeSessionQueueReorder(
  item: AgentInputQueuedMessage,
  callerSessionId: string | undefined,
  targetSessionId: string,
): { ok: true } | { ok: false; message: string } {
  const plainMachineMessage =
    !item.sourcePlugin &&
    (item.origin?.kind === 'orca' ||
      item.origin?.kind === 'session');
  const owned =
    authorizeSessionQueueItem(item, callerSessionId).ok || callerSessionId === targetSessionId;
  return plainMachineMessage && owned
    ? { ok: true }
    : {
        ok: false,
        message:
          'queued message is neither sent by the current session nor a task/collaboration message in its own queue',
      };
}

export function rebuildSessionQueueItem(
  item: AgentInputQueuedMessage,
  message: string,
  /** The editor's freshly captured receipt; edited text is a new hand-off, not the old one. */
  captured?: AgentRequestReceipt,
): AgentInputQueuedMessage {
  const request = typeof item.autoReviewUserText === 'object' ? item.autoReviewUserText.request : undefined;
  // Older envelopes keep their quoted user words when edited. Any other item (a plain hand-off or
  // an ordinary message without authority) speaks for the user only if the editor's own request
  // re-checked exactly the new text; otherwise it keeps its provenance without authority.
  const legacyEnvelope = request?.plainBody !== true && typeof request?.userText === 'string';
  const plainRequest = legacyEnvelope ? undefined
    : captured?.request?.delegatedText === message ? captured.request
      : request?.plainBody ? { sessionId: request.sessionId, clientId: request.clientId, plainBody: true as const }
        : undefined;
  const nextRequest = plainRequest ?? request;
  if (item.origin?.kind === 'session') message = formatForwardedRequest(nextRequest ?? { userText: null }, message);
  const updated = updateQueuedMessageText(item, message);
  if (updated.origin?.kind === 'session') {
    updated.autoReviewUserText = {
      kind: typeof item.autoReviewUserText === 'object' ? item.autoReviewUserText.kind : 'agent-request',
      request: nextRequest ?? { userText: null },
    };
    // send_to_session owns raw user text, not a renderer composer envelope.
    // A valid JSON object/array is still literal message content, so editing it
    // must replace the persisted history row wholesale instead of merging a
    // synthetic `text` property into the old JSON value. Attachment items are
    // the exception: their persisted row is the host-built `{text, images, files}`
    // envelope, which updateQueuedMessageText already rewrote in place.
    if (!item.files?.length) updated.persistedContent = item.botTaskCoordination ? updated.text : message;
    updated.origin = { ...updated.origin, displayText: message };
  }
  return updated;
}

export function sessionQueueOriginForDispatcher(params: {
  dispatcherSessionId?: string;
  /** 来源会话当前标题快照；缺失时接收方 renderer 回退实时查询或通用文案。 */
  dispatcherSessionTitle?: string | null;
  /** 来源会话发出这条消息所在对话的锚点消息 clientId（仅用于点击定位）。 */
  dispatcherMessageClientId?: string | null;
  /** 来源会话所属伙伴；有则接收方标签显示「由伙伴「X」发送」。 */
  dispatcherBot?: { id: string; name: string } | null;
  message: string;
  explicitOrigin?: AgentInputQueuedMessage['origin'];
  /** Host-stamped: a plugin follows this word back (plugin task follow-up); only with a dispatcher task. */
  pluginReply?: Extract<NonNullable<AgentInputQueuedMessage['origin']>, { kind: 'session' }>['pluginReply'];
}): AgentInputQueuedMessage['origin'] | undefined {
  if (params.explicitOrigin) return params.explicitOrigin;
  if (!params.dispatcherSessionId) return undefined;
  const senderSessionTitle = params.dispatcherSessionTitle?.trim();
  const senderMessageClientId = sanitizeSourceMessageClientId(params.dispatcherMessageClientId);
  return {
    kind: 'session',
    senderSessionId: params.dispatcherSessionId,
    ...(senderMessageClientId ? { senderMessageClientId } : {}),
    displayText: params.message,
    ...(senderSessionTitle ? { senderSessionTitle } : {}),
    ...(params.dispatcherBot
      ? { senderBotId: params.dispatcherBot.id, senderBotName: params.dispatcherBot.name }
      : {}),
    ...(params.pluginReply ? { pluginReply: params.pluginReply } : {}),
  };
}
