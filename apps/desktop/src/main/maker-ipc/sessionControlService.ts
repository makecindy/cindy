import { sanitizeSourceMessageClientId, type MessageSourceGroupThread } from '@cindy/maker-shared/message-source';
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
import {
  assertTaskActionCurrent,
  bindTaskActionInput,
  captureTaskActionGuard,
  captureTaskActionDeliveryGuard,
  captureTaskActionSyncGuard,
  combineInputGuards,
  preserveLocalTaskActionDeliveryGuard,
  hasTaskActionAuthorization,
  settleTaskActionInput,
  type TaskActionDeliveryGuard,
} from './taskActionAuthorization.js';
import { revokeTrustedDesktopQueuedOrigin } from './queuedInputOrigin.js';
import type { SessionQueueBlock } from '@cindy/maker-shared/queue';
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

export type SessionRuntimePendingProjection<Kind extends EngineKind = EngineKind> =
  | (Omit<PendingSessionRuntimeMutation, 'profile'> & { profile: ToolRuntimeProfile<Kind> })
  | { generation: number; source: 'agent' | 'user'; profile: ToolRuntimeProfile<Kind> };

export interface SessionRuntimeRouteSource {
  kind: 'local' | 'device' | 'share';
  providerDeviceId: string;
  providerDeviceName: string | null;
  accountId?: string | null;
  managedBy?: 'model-group' | 'provider-group' | null;
  modelGroup?: { id: string; name: string } | null;
}

export interface SessionRuntimeDetails extends SessionActivitySnapshot {
  queueBlock?: SessionQueueBlock;
  localAppToolPolicy?: import('../../shared/localAgent.js').LocalAppToolPolicy;
  permissionMode?: PermissionMode;
  readonly contextTokens?: number;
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
      pendingMutation: SessionRuntimePendingProjection<Kind> | null;
      permissionMode?: PermissionMode;
      modelGroup?: string;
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
  getUsageSnapshot?(): { contextWindow: number };
}

export interface SessionSteerTurnIdentity {
  session: SessionControlLiveSession;
  turnGeneration: number;
  beforeMutation?: () => Promise<void>;
}

export interface SessionControlRemotePluginCaller {
  source: NonNullable<AgentInputQueuedMessage['sourcePlugin']>;
  assertCurrent(): void;
}

export type SessionControlRemoteSteerSender =
  | {
      kind: 'session';
      senderSessionId: string;
      senderSessionTitle?: string;
      senderMessageClientId?: string;
      replyUnavailable?: true;
      groupReplyUnavailable?: true;
      autoReviewUserText: AgentRequestReceipt | string;
    }
  | {
      kind: 'plugin';
      sourcePlugin: NonNullable<AgentInputQueuedMessage['sourcePlugin']>;
      autoReviewUserText: string;
    };

export interface SessionControlServiceDeps {
  getPluginCaller?(): { source: NonNullable<AgentInputQueuedMessage['sourcePlugin']>; assertCurrent(): void } | undefined;
  runSessionAction?(params: {
    targetSessionId: string;
    action: 'pause' | 'resume' | 'retry' | 'compact';
    instructions?: string;
    beforeMutation: () => Promise<void>;
    beforeDelivery?: TaskActionDeliveryGuard;
    assertCompactAuthority?(): void;
  }): Promise<{ ok: true; result: unknown } | Failure<string>>;
  sessionExists(sessionId: string): Promise<boolean>;
  isPluginEngineTask(sessionId: string): Promise<boolean>;
  getLiveSession(sessionId: string): SessionControlLiveSession | null;
  /** May return a function that withdraws the note when the stop turns out not to apply. */
  noteStopRequested?(sessionId: string): void | (() => void);
  getSessionActivitySnapshot(sessionId: string): Promise<SessionActivitySnapshot>;
  readQueueBlock(sessionId: string): Promise<SessionQueueBlock | undefined>;
  getSessionRuntimeDetails(sessionId: string): Promise<SessionRuntimeDetails>;
  setSessionPermissionMode?(params: {
    sessionId: string;
    mode: PermissionMode;
    beforeMutation?: () => Promise<void>;
    reportUnsupportedPiPermissionMode?: true;
  }): Promise<unknown>;
  setSessionRuntime(params: {
    targetSessionId: string;
    expectedGeneration?: number;
    beforeMutation?: () => Promise<void>;
    preserveModelGroupBinding?: boolean;
    modelGroupPickedKey?: string;
    builtinSourceOnly?: true;
    patch: {
      harness?: EngineKind;
      agentDeviceId?: string | null;
      model?: string;
      modelGroup?: string;
      providerId?: string | null;
      effort?: Effort | null;
      fastMode?: boolean | 'ultrafast';
      permissionMode?: PermissionMode;
    };
  }): Promise<SessionRuntimeSetResult<EngineKind>>;
  detachSessionModelGroup(sessionId: string, beforeMutation: () => Promise<void>): Promise<boolean>;
  readSessionContextWindow(sessionId: string): Promise<SessionContextWindowSource | null>;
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
  releaseQueueHold(sessionId: string, gate?: SessionQueueHoldGate, clientId?: string): void | Promise<void>;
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
      beforeMutation?: () => Promise<void>;
      preserveLocalTaskActionBaseline?: boolean;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<{ ok: true; result: unknown } | Failure<string>> {
      const plugin = params.remotePluginCaller ?? deps.getPluginCaller?.();
      await assertTaskActionCurrent();
      const actionGuard = captureTaskActionGuard();
      const syncGuard = params.action === 'compact' ? captureTaskActionSyncGuard() : undefined;
      const deliveryGuard = captureTaskActionDeliveryGuard();
      const beforeMutation = async () => { await params.beforeMutation?.(); await actionGuard?.(); plugin?.assertCurrent(); };
      const beforeDelivery: TaskActionDeliveryGuard | undefined = deliveryGuard
        ? (!params.beforeMutation && !plugin
            ? deliveryGuard
            : (() => {
                const wrapped: TaskActionDeliveryGuard = async () => {
                  await params.beforeMutation?.();
                  await deliveryGuard();
                  plugin?.assertCurrent();
                };
                if (params.preserveLocalTaskActionBaseline && !plugin) {
                  preserveLocalTaskActionDeliveryGuard(wrapped, deliveryGuard);
                }
                return wrapped;
              })())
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
          ...(params.action === 'compact' ? { assertCompactAuthority: () => { syncGuard?.(); plugin?.assertCurrent(); } } : {}),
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
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
      remoteCapturedRequest?: AgentRequestReceipt;
      remoteReplyUnavailable?: boolean;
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
          if (next.origin?.kind === 'session' && params.remoteReplyUnavailable !== undefined) {
            next.origin.replyUnavailable = params.remoteReplyUnavailable ? true : undefined;
          }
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

    async holdQueuedMessage(params: {
      callerSessionId?: string;
      targetSessionId: string;
      queuedMessageId: string;
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<SessionQueuedMessageControlResult | Failure<'NOT_FOUND'>> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      const plugin = params.callerSessionId ? undefined : (params.remotePluginCaller ?? deps.getPluginCaller?.());
      return queueControl.hold({
        sessionId: params.targetSessionId,
        queuedMessageId: params.queuedMessageId,
        beforeMutation: combineInputGuards(params.beforeMutation, assertTaskActionCurrent, plugin ? async () => plugin.assertCurrent() : undefined),
        authorize: (item) =>
          plugin ? { ok: true } : authorizeSessionQueueReorder(item, params.callerSessionId, params.targetSessionId),
      });
    },

    async releaseQueueHold(params: {
      callerSessionId?: string;
      targetSessionId: string;
      queuedMessageId?: string;
      beforeMutation?: () => Promise<void>;
      remotePluginCaller?: SessionControlRemotePluginCaller;
    }): Promise<SessionQueueHoldReleaseResult | Failure<'NOT_FOUND' | 'NOT_AUTHORIZED'>> {
      const missing = await ensureTarget(params.targetSessionId);
      if (missing) return missing;
      const plugin = params.callerSessionId ? undefined : (params.remotePluginCaller ?? deps.getPluginCaller?.());
      if (!plugin && params.callerSessionId !== params.targetSessionId) {
        return {
          ok: false,
          errorCode: 'NOT_AUTHORIZED',
          message: 'only the session that owns the queue can resume its paused messages',
        };
      }
      return queueControl.releaseHold({
        sessionId: params.targetSessionId,
        ...(params.queuedMessageId !== undefined ? { queuedMessageId: params.queuedMessageId } : {}),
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
      // Note the stop first: the turn can finish while the provider is still confirming it.
      const withdrawStopNote = deps.noteStopRequested?.(params.targetSessionId);
      let result: Awaited<ReturnType<typeof live.requestGracefulStop>>;
      try {
        result = await live.requestGracefulStop();
      } catch (error) {
        withdrawStopNote?.();
        throw error;
      }
      if (result.status === 'unsupported' || result.status === 'no-active-turn') withdrawStopNote?.();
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
      const queueBlock = await deps.readQueueBlock(params.targetSessionId);
      const control = deps.getLiveSession(params.targetSessionId)?.getTurnControlSnapshot();
      const runningWithoutSnapshot = control?.active && control.pendingInteractionCount === 0
        && (activity.source === 'persisted' || activity.source === 'fallback');
      return {
        ok: true,
        runtime: {
          ...details,
          ...activity,
          ...(queueBlock && { queueBlock }),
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
      reportUnsupportedPiPermissionMode?: true;
      preserveModelGroupBinding?: boolean;
      modelGroupPickedKey?: string;
      builtinSourceOnly?: true;
      patch: {
        harness?: EngineKind;
        agentDeviceId?: string | null;
        model?: string;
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
      if (params.builtinSourceOnly && (params.patch.harness === 'acp' || await deps.isPluginEngineTask(params.targetSessionId))) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_CAPABILITY',
          message: 'Plugin engines are unavailable for this built-in runtime control.',
        };
      }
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
        const details = await deps.getSessionRuntimeDetails(params.targetSessionId);
        if (details.localAppToolPolicy) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
          message: 'The local application controls permissions for this task.' };
        if (hasRuntimePatch) {
          const live = deps.getLiveSession(params.targetSessionId);
          if (live && (!live.capabilities.permissionModes?.some(mode => mode.id === permissionMode) ||
            live.capabilities.setPermissionModeMidSession?.supported !== true)) {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
              message: `The live ${live.agentKind} session does not support permission mode '${permissionMode}'. Runtime settings were not changed.` };
          }
          result = await deps.setSessionRuntime({ ...runtimeParams, patch: runtimePatch, beforeMutation });
        } else {
          await beforeMutation?.();
          if (params.expectedGeneration !== undefined && details.runtimeGeneration !== params.expectedGeneration)
            return { ok: false, errorCode: 'CONFLICT', message: 'Runtime generation changed; read it again before retrying.' };
          result = { ok: true, status: 'applied', generation: details.runtimeGeneration,
            effectiveProfile: details.effectiveProfile, pendingMutation: details.pendingMutation };
        }
        if (!result.ok) return result;
        try {
          await beforeMutation?.();
          await deps.setSessionPermissionMode({
            sessionId: params.targetSessionId, mode: permissionMode, beforeMutation,
            ...(!hasRuntimePatch && params.reportUnsupportedPiPermissionMode && { reportUnsupportedPiPermissionMode: true }),
          });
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
  captured?: AgentRequestReceipt,
): AgentInputQueuedMessage {
  const request = typeof item.autoReviewUserText === 'object' ? item.autoReviewUserText.request : undefined;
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
    if (!item.files?.length) updated.persistedContent = item.botTaskCoordination ? updated.text : message;
    updated.origin = { ...updated.origin, displayText: message };
  }
  return updated;
}

export function sessionQueueOriginForDispatcher(params: {
  dispatcherSessionId?: string;
  dispatcherSessionTitle?: string | null;
  dispatcherMessageClientId?: string | null;
  dispatcherBot?: { id: string; name: string } | null;
  dispatcherGroupThread?: MessageSourceGroupThread | null;
  dispatcherGroupReplyUnavailable?: boolean;
  message: string;
  explicitOrigin?: AgentInputQueuedMessage['origin'];
  pluginReply?: Extract<NonNullable<AgentInputQueuedMessage['origin']>, { kind: 'session' }>['pluginReply'];
  dispatchReceipt?: Extract<NonNullable<AgentInputQueuedMessage['origin']>, { kind: 'session' }>['dispatchReceipt'];
  groupTaskReturnUnavailable?: true;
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
    ...(params.dispatcherGroupThread ? { groupThread: params.dispatcherGroupThread } : {}),
    ...(params.dispatcherGroupReplyUnavailable ? { groupReplyUnavailable: true as const } : {}),
    ...(params.pluginReply ? { pluginReply: params.pluginReply } : {}),
    ...(params.dispatchReceipt
      ? { dispatchReceipt: params.dispatchReceipt.status ? { status: params.dispatchReceipt.status } : {} }
      : {}),
    ...(params.groupTaskReturnUnavailable ? { groupTaskReturnUnavailable: true } : {}),
  };
}
