import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { AgentKind, Effort, EngineKind, PermissionMode } from '@cindy/maker-core';
import type { SessionRuntimeSnapshot } from '@cindy/mcps';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { z } from 'zod';
import { remoteSessionCreationSchema, creationOperation, type RemoteSessionCreated } from '../../shared/remoteSessionCreation.js';
import type { createRemoteSessionOpener } from './remoteSessionCreation.js';
import { matchesForwardedRequest, readForwardedRequestSource, type AgentRequestReceipt } from '../../shared/forwardedRequest.js';
import { DL_SESSION_HANDOFF_CHANNEL } from '@cindy/device-link';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import { sanitizeSourceMessageClientId, sanitizeSourceName } from '@cindy/maker-shared/message-source';
import { buildSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { isOrcaPeerDeliveryItem, type AgentInputQueuedMessage, type QuietTurnArchiveInput } from '../../shared/agentInputQueue.js';
import type { ControlSteerDetailOutcome } from './agent-input-coordinator.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { hasRemoteBotSessionLookup } from '../device-link/remoteBotSessionBoundary.js';
import { requireObject, throwIpcError } from '../utils/ipcValidate.js';
import { taskActionRevocationCode, type TaskActionDeliveryGuard } from './taskActionAuthorization.js';
import { RemoteTaskActionSourceControlDisabled, validateRemoteTaskActionReceipt } from './remoteTaskActionReceipt.js';
import { PluginFollowUpLookupError } from './pluginFollowUpLookupError.js';
import { readTaskActionLeaseIds, TASK_ACTION_LEASE_ACTION, TASK_ACTION_LEASE_VERSION, TaskActionLeaseBook } from './taskActionLease.js';
import { uiText } from '../uiText.js';
import type { SessionContextWindowResult, SessionContextWindowSetResult } from './sessionControlService.js';
import type { SessionContextWindowRequest } from './sessionContextWindowControl.js';
import type {
  SessionControlRemotePluginCaller,
  SessionControlRemoteSteerSender,
  SessionQueuedMessageControlResult,
  SessionRuntimeResult,
  SessionRuntimeSetResult,
  SessionSteerResult,
  SessionStopResult,
} from './sessionControlService.js';
import type {
  SessionQueueMoveResult,
  SessionQueueSteerResult,
} from './sessionQueueControl.js';

const MAX_MESSAGE_CHARS = 200_000;

function initialTaskActionReceiptRejection(error?: unknown) {
  const message = error instanceof RemoteTaskActionSourceControlDisabled
    ? uiText('ipcError.taskActionSourceControlOff',
      'Remote control is off on the computer that started this action. To continue, open the target task and perform the action there.')
    : 'Task action authorization expired; no message was sent.';
  return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message } as const;
}

export type SessionHandoffDelivery = 'queue' | 'steer';

export type SessionHandoffSteerFallbackReason =
  | 'STEER_UNSUPPORTED'
  | 'INPUT_BOUNDARY_BUSY'
  | 'STEER_UNCERTAIN';

export interface HandoffSteerLiveSession {
  isTurnRunning?: () => boolean;
  capabilities?: { sameTurnSteer: { supported: boolean } };
  remoteHostId?: string | null;
  getTurnGeneration?: () => number;
}

export type HandoffSteerOutcome =
  | { kind: 'steered' }
  | { kind: 'queued'; steerFallbackReason: 'STEER_UNCERTAIN' }
  | { kind: 'rejected'; message: string }
  | { kind: 'fallback'; steerFallbackReason?: 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY'; steerNotInserted?: true };

export async function attemptHandoffSteer(params: {
  delivery?: SessionHandoffDelivery;
  silent?: boolean;
  pluginReply?: boolean;
  expired?: boolean;
  deferredUntilIdle?: boolean;
  getLiveSession: () => HandoffSteerLiveSession | null | undefined;
  buildItem: () => Promise<AgentInputQueuedMessage>;
  beforeSteer?: () => Promise<void>;
  steerControlInput: (
    item: AgentInputQueuedMessage,
    expectedTurn: { session: object; turnGeneration: number; beforeMutation?: () => Promise<void> },
  ) => Promise<'steered' | 'queued' | 'rejected' | 'not-attempted'>;
  steerControlInputWithOutcome?: (
    item: AgentInputQueuedMessage,
    expectedTurn: { session: object; turnGeneration: number; beforeMutation?: () => Promise<void> },
  ) => Promise<ControlSteerDetailOutcome>;
}): Promise<HandoffSteerOutcome> {
  if (params.delivery !== 'steer') return { kind: 'fallback' };
  const live = params.getLiveSession();
  if (!live?.isTurnRunning?.()) return { kind: 'fallback' };
  if (
    params.silent === true ||
    params.pluginReply === true ||
    !live.capabilities?.sameTurnSteer.supported ||
    Boolean(live.remoteHostId) ||
    !live.getTurnGeneration
  ) {
    return { kind: 'fallback', steerFallbackReason: 'STEER_UNSUPPORTED' };
  }
  if (params.expired === true) return { kind: 'fallback' };
  if (params.deferredUntilIdle === true) {
    return { kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' };
  }
  const turnGeneration = live.getTurnGeneration();
  const item = await params.buildItem();
  await params.beforeSteer?.();
  const current = params.getLiveSession();
  if (!current?.isTurnRunning?.()) return { kind: 'fallback' };
  if (current !== live || current.getTurnGeneration?.() !== turnGeneration) {
    return { kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' };
  }
  if (isOrcaPeerDeliveryItem(item) && params.steerControlInputWithOutcome) {
    const detail = await params.steerControlInputWithOutcome(item, {
      session: live,
      turnGeneration,
      beforeMutation: params.beforeSteer,
    });
    if (detail.kind === 'steered') return { kind: 'steered' };
    if (detail.kind === 'uncertain') return { kind: 'queued', steerFallbackReason: 'STEER_UNCERTAIN' };
    if (detail.kind === 'rejected') return { kind: 'rejected', message: detail.message };
    if (detail.kind === 'gone') {
      return { kind: 'rejected', message: 'Steer target is no longer available.' };
    }
    if (detail.reason === 'NO_ACTIVE_TURN') return { kind: 'fallback' };
    if (detail.reason === 'STEER_UNSUPPORTED') {
      return { kind: 'fallback', steerFallbackReason: 'STEER_UNSUPPORTED' };
    }
    if (detail.reason === 'STEER_NOT_INSERTED') {
      return { kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY', steerNotInserted: true };
    }
    return params.getLiveSession()?.isTurnRunning?.() === true
      ? { kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' }
      : { kind: 'fallback' };
  }
  const outcome = await params.steerControlInput(item, {
    session: live,
    turnGeneration,
    beforeMutation: params.beforeSteer,
  });
  if (outcome === 'steered') return { kind: 'steered' };
  if (outcome === 'queued') return { kind: 'queued', steerFallbackReason: 'STEER_UNCERTAIN' };
  if (outcome === 'rejected') {
    return { kind: 'rejected', message: 'Message was blocked by input screening.' };
  }
  if (item.expiresAtMs !== undefined && Date.now() >= item.expiresAtMs) return { kind: 'fallback' };
  return params.getLiveSession()?.isTurnRunning?.() === true
    ? { kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' }
    : { kind: 'fallback' };
}

export const AUTHORIZED_QUIET_SESSION_HANDOFF = Symbol('authorized-quiet-session-handoff');

export interface SessionHandoffSendParams {
  handoffFirstInput?: true;
  [AUTHORIZED_QUIET_SESSION_HANDOFF]?: true;
  assertDispatchCurrent?: () => void;
  autoReviewUserText: AgentRequestReceipt | string;
  clientId?: string;
  delivery?: SessionHandoffDelivery;
  forceQueue?: boolean;
  taskActionDeliveryGuard?: TaskActionDeliveryGuard;
  targetSessionId: string;
  message: string;
  origin?: NonNullable<AgentInputQueuedMessage['origin']>;
  sourcePlugin?: AgentInputQueuedMessage['sourcePlugin'];
  inheritTargetPlanMode?: true;
  resumeWithStoredPermissionMode: true;
  silent?: boolean;
  quietArchiveOnSilentComplete?: QuietTurnArchiveInput;
}

export type SessionHandoffSendResult =
  | ({
      ok: true;
      agentKind: string;
      wakeKind: 'resumed' | 'already-active' | 'created' | 'queued' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      queuedMessageId?: string;
      steerFallbackReason?: SessionHandoffSteerFallbackReason;
    } & Partial<Omit<RemoteSessionCreated, 'agentKind'>>)
  | { ok: false; errorCode: string; message: string };

export type SessionHandoffMovedRejection = {
  ok: false;
  errorCode: 'TASK_MOVED' | 'TASK_MOVING';
  message: string;
  movedTo?: { deviceId: string; sessionId: string; deviceName?: string };
};

type SessionHandoffHostFailure = {
  ok: false;
  errorCode: 'HOST_NOT_READY' | 'INTERNAL';
  message: string;
};

export interface SessionHandoffControlDeps {
  getSessionRuntime(params: { targetSessionId: string }): Promise<
    | SessionRuntimeResult
    | { ok: true; runtime: SessionRuntimeSnapshot<EngineKind> }
    | SessionHandoffHostFailure
  >;
  setSessionRuntime(params: {
    targetSessionId: string;
    expectedGeneration?: number;
    beforeMutation?: () => Promise<void>;
    reportUnsupportedPiPermissionMode?: true;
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
  }): Promise<SessionRuntimeSetResult<EngineKind> | SessionHandoffHostFailure>;
  stopSessionTurn(params: {
    targetSessionId: string;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionStopResult | SessionHandoffHostFailure>;
  controlSession(params: {
    targetSessionId: string;
    action: 'pause' | 'resume' | 'retry' | 'compact';
    instructions?: string;
    beforeMutation?: () => Promise<void>;
    remotePluginCaller?: SessionControlRemotePluginCaller;
  }): Promise<{ ok: true; result: unknown } | { ok: false; errorCode: string; message: string; data?: Record<string, unknown> }>;
  listSessionQueue(sessionId: string, callerSessionId?: string): Promise<
    | { ok: true; messages: unknown[] }
    | { ok: false; errorCode: string; message: string }
  >;
  steerSession(params: {
    targetSessionId: string;
    message: string;
    queuedMessageId?: string;
    remoteSender?: SessionControlRemoteSteerSender;
    taskActionDeliveryGuard?: TaskActionDeliveryGuard;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionSteerResult | SessionHandoffHostFailure>;
  updateQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
    message: string;
    remotePluginCaller?: SessionControlRemotePluginCaller;
    remoteCapturedRequest?: AgentRequestReceipt;
    remoteReplyUnavailable?: boolean;
    taskActionDeliveryGuard?: TaskActionDeliveryGuard;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionQueuedMessageControlResult | SessionHandoffHostFailure>;
  cancelQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
    remotePluginCaller?: SessionControlRemotePluginCaller;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionQueuedMessageControlResult | SessionHandoffHostFailure>;
  steerQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
    remotePluginCaller?: SessionControlRemotePluginCaller;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionQueueSteerResult | { ok: false; errorCode: 'NOT_FOUND'; message: string } | SessionHandoffHostFailure>;
  moveQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
    position: number;
    remotePluginCaller?: SessionControlRemotePluginCaller;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionQueueMoveResult | { ok: false; errorCode: 'NOT_FOUND'; message: string } | SessionHandoffHostFailure>;
  holdQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
    remotePluginCaller?: SessionControlRemotePluginCaller;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionQueuedMessageControlResult | SessionHandoffHostFailure>;
  isSelfDeviceId?(deviceId: string): boolean;
  supportsModelGroupDetach?: boolean;
  getSessionContextWindow?(params: { targetSessionId: string }): Promise<SessionContextWindowResult | SessionHandoffHostFailure>;
  setSessionContextWindow?(params: {
    targetSessionId: string;
    window: SessionContextWindowRequest;
    beforeMutation?: () => Promise<void>;
  }): Promise<SessionContextWindowSetResult | SessionHandoffHostFailure>;
}

const SESSION_CONTROL_ACTIONS = new Set([
  'get-context-window',
  'set-context-window',
  'get-runtime',
  'set-runtime',
  'stop-turn',
  'control-session',
  'list-queue',
  'steer',
  'queue-update',
  'queue-cancel',
  'queue-steer',
  'queue-move',
  'queue-hold',
]);

const EFFORT_VALUES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
const PERMISSION_MODES = ['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const;

const sessionControlRuntimePatchSchema = z.object({
  harness: z.enum(['claude-code', 'codex', 'pi', 'acp']).optional(),
  agentDeviceId: z.string().min(1).max(256).nullable().optional(),
  model: z.string().min(1).max(256).optional(),
  modelGroup: z.string().trim().min(1).max(64).nullable().optional(),
  providerId: z.string().min(1).max(256).nullable().optional(),
  effort: z.enum(EFFORT_VALUES).nullable().optional(),
  fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
  permissionMode: z.enum(PERMISSION_MODES).optional(),
}).strict();

const sessionControlActionSchema = z.object({
  action: z.enum(['pause', 'resume', 'retry', 'compact']),
  instructions: z.string().max(32768).optional(),
}).strict();

function boundedString(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throwIpcError('INVALID_PARAMS', `Invalid ${name}`);
  }
  return value as string;
}

function optionalBoundedId(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : undefined;
}

function parseHandoffSender(raw: unknown, hasRequestSource: boolean) {
  const sender = requireObject(raw, 'sender');
  const plugin = sender.kind === 'plugin';
  const senderPluginId = plugin ? boundedString(sender.pluginId, 'sender.pluginId', 512) : undefined;
  const senderSessionId = plugin ? undefined : boundedString(sender.sessionId, 'sender.sessionId', 512);
  const actorId = senderPluginId ?? senderSessionId!;
  if (actorId.includes('::') || /[\s()「」]/.test(actorId) || (plugin && (sender.sessionId !== undefined || hasRequestSource))) {
    throwIpcError('INVALID_PARAMS', 'Invalid sender.sessionId');
  }
  const senderBotId = plugin ? undefined : optionalBoundedId(sender.botId, 128);
  const senderBotName = senderBotId ? sanitizeSourceName(sender.botName) : undefined;
  const senderGroupId = plugin || senderBotId ? undefined : optionalBoundedId(sender.groupId, 128);
  const senderGroupName = senderGroupId || senderBotId ? sanitizeSourceName(sender.groupName) : undefined;
  return {
    plugin,
    senderPluginId,
    senderSessionId,
    senderSessionTitle: sanitizeSourceName(sender.title),
    senderBotId,
    senderBotName,
    senderGroupId,
    senderGroupName,
    senderMessageClientId: plugin ? undefined : sanitizeSourceMessageClientId(sender.messageClientId),
    senderPluginName: plugin ? sanitizeSourceName(sender.name) : undefined,
    senderReplyUnavailable: !plugin && typeof sender.replyUnavailable === 'boolean' ? sender.replyUnavailable : undefined,
    senderGroupReplyUnavailable: !plugin && sender.groupReplyUnavailable === true ? true : undefined,
    actor: plugin ? { pluginId: senderPluginId! } : { sessionId: senderSessionId! },
  };
}

function leaseDeliveryGuard(
  leases: TaskActionLeaseBook,
  controllerDeviceId: string,
  receiptId: string,
  assertAccess: (() => void) | undefined,
): TaskActionDeliveryGuard & { onSettled: () => Promise<void> } & ((explainSourceControlDisabled?: boolean) => Promise<void>) {
  const guard = async () => {
    assertAccess?.();
    await leases.assertCurrent(controllerDeviceId, receiptId);
    assertAccess?.();
  };
  return Object.assign(guard, { onSettled: async () => { leases.settle(controllerDeviceId, receiptId); } });
}

export interface SessionHandoffHostDiagnosticsDeps {
  getPluginRuntimeStatus(pluginId?: string): Promise<unknown>;
  readHostLogs(options: {
    date?: string;
    lines?: number;
    query?: string;
    scope?: string;
    level?: 'debug' | 'info' | 'warn' | 'error';
  }): Promise<unknown>;
}

const hostDiagnosticsLogsOptionsSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  lines: z.number().int().min(1).max(200).optional(),
  query: z.string().min(1).max(200).optional(),
  scope: z.string().min(1).max(100).optional(),
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
}).strict();

export function createSessionHandoffHandler(deps: {
  send(params: SessionHandoffSendParams): Promise<SessionHandoffSendResult>;
  sendTaskReturn?(params: SessionHandoffSendParams, assertAccess: () => void): Promise<SessionHandoffSendResult>;
  create?: ReturnType<typeof createRemoteSessionOpener>;
  supportsPluginEngineCreate?: boolean;
  supportsModelGroupCreate?: boolean;
  supportsAsyncWorktreeCreate?: boolean;
  refineTitle?(sessionId: string, subject: string, initialTitle: string): void;
  listProjects?(options: { includeHidden: boolean; offset: number; limit: number }): Promise<unknown>;
  sessionControl?: SessionHandoffControlDeps;
  hostDiagnostics?: SessionHandoffHostDiagnosticsDeps;
  captureAccess?(controllerDeviceId: string, write?: boolean): () => void;
  validate?(controllerDeviceId: string, input: { receiptId: string; sessionId?: string; pluginId?: string; targetSessionId: string; message: string; release?: boolean; operation?: string }, assertAccess?: () => void, explainSourceControlDisabled?: boolean): Promise<boolean>;
  movedTask?(sessionId: string): SessionHandoffMovedRejection | null;
}, sharedClaimed?: Map<string, number>, sharedLeases?: TaskActionLeaseBook) {
  const claimed = sharedClaimed ?? new Map<string, number>();
  const leases = sharedLeases ?? new TaskActionLeaseBook();
  return async (
    controllerDeviceId: string,
    value: unknown,
    controllerDeviceName?: string,
  ): Promise<SessionHandoffSendResult> => {
    const request = requireObject(value, 'request');
    const targetSessionId = boundedString(request.sessionId, 'sessionId', 512);
    const creation = request.action === 'create' ? remoteSessionCreationSchema.parse(request.create) : undefined;
    if (request.action !== undefined && request.action !== 'create') throwIpcError('INVALID_PARAMS', 'Unknown handoff action');
    if (creation && (!deps.create || !z.uuid().safeParse(targetSessionId).success))
      return { ok: false, errorCode: 'INVALID_ARGS', message: 'Remote creation requires a new UUID and a supported host.' };
    const operation = creation ? creationOperation(creation) : undefined;
    if (targetSessionId.includes('::'))
      throwIpcError('INVALID_PARAMS', 'Handoff cannot forward to another device');
    const body = boundedString(request.message, 'message', MAX_MESSAGE_CHARS);
    const requestSource = readForwardedRequestSource(request.requestSource);
    if (request.requestSource !== undefined && (!requestSource || !matchesForwardedRequest(requestSource, body)))
      throwIpcError('INVALID_PARAMS', 'Request source does not match the forwarded body');
    const message = body;
    if (request.silent !== undefined && typeof request.silent !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'silent must be a boolean');
    }
    const silent = request.silent === true;
    if (request.delivery !== undefined && request.delivery !== 'queue' && request.delivery !== 'steer') {
      throwIpcError('INVALID_PARAMS', 'delivery must be queue or steer');
    }
    const delivery: SessionHandoffDelivery = request.delivery ?? 'queue';
    if (creation && delivery === 'steer') {
      throwIpcError('INVALID_PARAMS', 'delivery="steer" is only supported for existing tasks');
    }
    const {
      plugin,
      senderPluginId,
      senderSessionId,
      senderSessionTitle,
      senderBotId,
      senderBotName,
      senderGroupId,
      senderGroupName,
      senderMessageClientId,
      senderPluginName,
      senderReplyUnavailable,
      senderGroupReplyUnavailable,
      actor,
    } = parseHandoffSender(request.sender, request.requestSource !== undefined);
    const leaseMode = request.taskActionLease === TASK_ACTION_LEASE_VERSION;
    if (typeof request.taskActionReceipt !== 'string' || (!leaseMode && !deps.validate)) {
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Task action authorization is required; update the sending computer.' };
    }
    if (!creation) {
      const moved = deps.movedTask?.(targetSessionId);
      if (moved) {
        deps.captureAccess?.(controllerDeviceId);
        return moved;
      }
    }
    const receiptId = boundedString(request.taskActionReceipt, 'taskActionReceipt', 128);
    for (const [key, expires] of claimed) if (expires <= Date.now()) claimed.delete(key);
    const claimKey = JSON.stringify([controllerDeviceId, receiptId]);
    if (claimed.has(claimKey))
      return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Task action already claimed; inspect the target before retrying.' };
    if (claimed.size >= 1024)
      return { ok: false, errorCode: creation ? 'DELIVERY_UNKNOWN' : 'UNSUPPORTED_CAPABILITY', message: 'Pending task action limit reached; inspect the target before retrying.' };
    const assertAccess = deps.captureAccess?.(controllerDeviceId);
    const claimUntil = Date.now() + 2 * 60 * 60_000;
    const releaseLocalClaim = () => {
      if (claimed.get(claimKey) === claimUntil) claimed.delete(claimKey);
    };
    const opened = leaseMode ? leases.open(controllerDeviceId, receiptId, releaseLocalClaim) : 'opened';
    if (opened === 'revoked') return initialTaskActionReceiptRejection();
    if (opened === 'duplicate')
      return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Task action already claimed; inspect the target before retrying.' };
    if (opened === 'full')
      return { ok: false, errorCode: creation ? 'DELIVERY_UNKNOWN' : 'UNSUPPORTED_CAPABILITY', message: 'Pending task action limit reached; inspect the target before retrying.' };
    claimed.set(claimKey, claimUntil);
    const taskActionDeliveryGuard = leaseMode ? leaseDeliveryGuard(leases, controllerDeviceId, receiptId, assertAccess) : Object.assign(async (explainSourceControlDisabled = false) => {
      assertAccess?.();
      if (!await deps.validate!(controllerDeviceId, { receiptId, ...actor, targetSessionId, message: body, ...(operation ? { operation } : {}) }, assertAccess, explainSourceControlDisabled))
        throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      assertAccess?.();
    }, {
      onSettled: async () => {
        assertAccess?.();
        if (await deps.validate!(controllerDeviceId, { receiptId, ...actor,
          targetSessionId, message: body, release: true, ...(operation ? { operation } : {}) }, assertAccess)) releaseLocalClaim();
      },
    });
    try { await taskActionDeliveryGuard(true); } catch (error) {
      if (leaseMode) leases.settle(controllerDeviceId, receiptId);
      return initialTaskActionReceiptRejection(error);
    }
    const titleOwner = deps.refineTitle && creation && !plugin && !creation.title?.trim() ? getCurrentDbClientSnapshot() : null;
    let created: RemoteSessionCreated | undefined;
    if (creation) {
      const initial = !plugin && !creation.title?.trim() ? { ...creation, title: normalizeAutoTitle(body) } : creation;
      const createdBySession = !plugin
        ? buildSessionCreatedBy({
            sessionId: `${controllerDeviceId}::${senderSessionId}`,
            title: senderSessionTitle,
            deviceId: controllerDeviceId,
            deviceName: controllerDeviceName,
            botId: senderBotId,
            botName: senderBotName,
            groupId: senderGroupId,
            groupName: senderGroupName,
            messageClientId: senderMessageClientId,
          })
        : null;
      const createOptions = {
        ...(createdBySession ? { createdBySession } : {}),
        ...(silent ? { silentPendingArchive: true } : {}),
      };
      const opened = await deps.create!(
        targetSessionId,
        initial,
        taskActionDeliveryGuard,
        Object.keys(createOptions).length > 0 ? createOptions : undefined,
      );
      if (!opened.ok) {
        if (opened.errorCode !== 'DELIVERY_UNKNOWN') await taskActionDeliveryGuard.onSettled().catch(() => undefined);
        return opened;
      }
      created = opened;
    }
    const sendParams: SessionHandoffSendParams = {
      autoReviewUserText: plugin ? body : { kind: 'agent-request', request: requestSource ?? { userText: null } },
      clientId: `remote-task-action:${receiptId}`,
      ...(delivery === 'steer' ? { delivery: 'steer' as const } : {}),
      forceQueue: true,
      taskActionDeliveryGuard,
      targetSessionId,
      message,
      ...(plugin ? { inheritTargetPlanMode: true as const, sourcePlugin: { pluginId: `${controllerDeviceId}::${senderPluginId}`,
        ...(senderPluginName ? { name: senderPluginName } : {}) } } : { origin: {
        kind: 'session',
        senderSessionId: `${controllerDeviceId}::${senderSessionId}`,
        ...(senderMessageClientId ? { senderMessageClientId } : {}),
        displayText: message,
        ...(senderSessionTitle ? { senderSessionTitle } : {}),
        ...(senderBotId ? { senderBotId, ...(senderBotName ? { senderBotName } : {}) } : {}),
        ...(senderReplyUnavailable ? { replyUnavailable: true } : {}),
        ...(senderGroupReplyUnavailable ? { groupReplyUnavailable: true } : {}),
      } as NonNullable<AgentInputQueuedMessage['origin']> }),
      resumeWithStoredPermissionMode: true,
      ...(silent
        ? {
            silent: true,
            ...(!plugin && !senderBotId && !senderGroupId ? { [AUTHORIZED_QUIET_SESSION_HANDOFF]: true } : {}),
            ...(creation
              ? {
                  quietArchiveOnSilentComplete: {
                    startedAtMs: Date.now(),
                    createdForSilentDispatch: true,
                  },
                }
              : {}),
          }
        : {}),
    };
    let result: SessionHandoffSendResult;
    if (!creation && !plugin && deps.sendTaskReturn) {
      try {
        result = await deps.sendTaskReturn(sendParams, () => assertAccess?.());
      } catch (error) {
        if (!(error instanceof PluginFollowUpLookupError)) throw error;
        releaseLocalClaim();
        return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Could not check the existing delivery. The same receipt can be checked again.' };
      }
    } else {
      result = await deps.send(sendParams);
    }
    if (!result.ok) {
      if (created || result.errorCode !== 'DELIVERY_UNKNOWN') await taskActionDeliveryGuard.onSettled().catch(() => undefined);
      return { ok: false, errorCode: created ? 'CREATED_NOT_DELIVERED' : result.errorCode,
        message: created ? `Task ${targetSessionId} was created; inspect its queue/history before sending again. ${result.message}` : result.message };
    }
    if (result.wakeKind === 'steered') {
      await taskActionDeliveryGuard.onSettled().catch(() => undefined);
    }
    if (titleOwner && titleOwner === getCurrentDbClientSnapshot() && created?.targetTitle) {
      deps.refineTitle?.(targetSessionId, body, created.targetTitle);
    }
    return {
      ...created,
      ok: true,
      agentKind: result.agentKind,
      wakeKind: created ? 'created' : result.wakeKind,
      ...(result.queuedMessageId ? { queuedMessageId: result.queuedMessageId } : {}),
      ...(result.steerFallbackReason ? { steerFallbackReason: result.steerFallbackReason } : {}),
      targetTitle: result.targetTitle ?? created?.targetTitle ?? null,
      targetLastUserSendAt: result.targetLastUserSendAt,
    };
  };
}

async function handleRemoteSessionControlAction(
  deps: Pick<Parameters<typeof createSessionHandoffHandler>[0], 'sessionControl' | 'captureAccess' | 'validate' | 'movedTask'>,
  claimed: Map<string, number>,
  leases: TaskActionLeaseBook,
  controllerDeviceId: string,
  request: Record<string, unknown>,
): Promise<unknown> {
  const control = deps.sessionControl;
  if (!control) throwIpcError('UNSUPPORTED_CAPABILITY', 'Session control is unavailable');
  const action = String(request.action);
  const targetSessionId = boundedString(request.sessionId, 'sessionId', 512);
  if (targetSessionId.includes('::')) {
    throwIpcError('INVALID_PARAMS', 'Session control cannot forward to another device');
  }
  const isReadOnly = action === 'get-runtime' || action === 'list-queue' || action === 'get-context-window';
  let assertAccess: (() => void) | undefined;
  try {
    assertAccess = deps.captureAccess?.(controllerDeviceId, !isReadOnly);
  } catch {
    return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: 'Task action authorization expired.' };
  }
  if (!isReadOnly) {
    const moved = deps.movedTask?.(targetSessionId);
    if (moved) return moved;
  }
  const beforeMutation = async () => {
    assertAccess?.();
  };
  const mapControlError = (error: unknown): { ok: false; errorCode: string; message: string } | null => {
    const revoked = taskActionRevocationCode(error);
    if (revoked) return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: 'Task action authorization expired.' };
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && ['NOT_FOUND', 'UNSUPPORTED_CAPABILITY', 'PRECONDITION_FAILED', 'INVALID_PARAMS', 'HOST_NOT_READY'].includes(code)) {
      return {
        ok: false,
        errorCode: code === 'INVALID_PARAMS' ? 'INVALID_ARGS' : code,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    return null;
  };

  if (action === 'get-runtime' || action === 'list-queue') {
    let result;
    try {
      result = action === 'get-runtime'
        ? await control.getSessionRuntime({ targetSessionId })
        : await control.listSessionQueue(targetSessionId);
    } catch (error) {
      const mapped = mapControlError(error);
      if (!mapped) throw error;
      result = mapped;
    }
    try { assertAccess?.(); } catch {
      return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: 'Task action authorization expired.' };
    }
    return result;
  }

  if (action === 'get-context-window' || action === 'set-context-window') {
    if (!control.getSessionContextWindow || !control.setSessionContextWindow) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Task context window control is unavailable');
    }
    const window = action === 'set-context-window' ? request.window : undefined;
    if (action === 'set-context-window' && window !== 'default' && window !== 'max'
      && (typeof window !== 'number' || !Number.isInteger(window) || window <= 0)) {
      throwIpcError('INVALID_PARAMS', 'Invalid context window');
    }
    let result;
    try {
      result = action === 'get-context-window'
        ? await control.getSessionContextWindow({ targetSessionId })
        : await control.setSessionContextWindow({ targetSessionId, window: window as SessionContextWindowRequest, beforeMutation });
    } catch (error) {
      const mapped = mapControlError(error);
      if (!mapped) throw error;
      result = mapped;
    }
    if (action === 'get-context-window') {
      try { assertAccess?.(); } catch {
        return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: 'Task action authorization expired.' };
      }
    }
    return result;
  }

  if (action === 'stop-turn') {
    try {
      return await control.stopSessionTurn({ targetSessionId, beforeMutation });
    } catch (error) {
      const mapped = mapControlError(error);
      if (mapped) return mapped;
      throw error;
    }
  }

  if (action === 'control-session') {
    const parsedControl = sessionControlActionSchema.safeParse(request.control);
    if (!parsedControl.success) throwIpcError('INVALID_PARAMS', 'Invalid control_session action');
    if (parsedControl.data.instructions !== undefined && parsedControl.data.action !== 'compact') {
      throwIpcError('INVALID_PARAMS', 'instructions is only supported for compact');
    }
    let remotePluginCaller: SessionControlRemotePluginCaller | undefined;
    if (request.sender !== undefined) {
      const parsed = parseHandoffSender(request.sender, false);
      if (parsed.plugin) {
        remotePluginCaller = {
          source: {
            pluginId: `${controllerDeviceId}::${parsed.senderPluginId}`,
            ...(parsed.senderPluginName ? { name: parsed.senderPluginName } : {}),
          },
          assertCurrent: () => { assertAccess?.(); },
        };
      }
    }
    try {
      return await control.controlSession({
        targetSessionId,
        action: parsedControl.data.action,
        ...(parsedControl.data.instructions !== undefined ? { instructions: parsedControl.data.instructions } : {}),
        beforeMutation,
        ...(remotePluginCaller ? { remotePluginCaller } : {}),
      });
    } catch (error) {
      const mapped = mapControlError(error);
      if (mapped) return mapped;
      throw error;
    }
  }

  if (action === 'set-runtime') {
    const expectedGeneration = request.expectedGeneration;
    if (expectedGeneration !== undefined && (typeof expectedGeneration !== 'number' || !Number.isInteger(expectedGeneration) || expectedGeneration < 0)) {
      throwIpcError('INVALID_PARAMS', 'Invalid expectedGeneration');
    }
    const parsedPatch = sessionControlRuntimePatchSchema.safeParse(request.patch);
    if (!parsedPatch.success || Object.keys(parsedPatch.data).length === 0) {
      throwIpcError('INVALID_PARAMS', 'Invalid runtime patch');
    }
    if (parsedPatch.data.modelGroup === null && Object.keys(parsedPatch.data).length !== 1) {
      throwIpcError('INVALID_PARAMS', 'modelGroup=null must be sent on its own');
    }
    if (
      parsedPatch.data.modelGroup !== undefined
      && (
        parsedPatch.data.harness !== undefined
        || parsedPatch.data.agentDeviceId !== undefined
        || parsedPatch.data.model !== undefined
        || parsedPatch.data.providerId !== undefined
      )
    ) {
      throwIpcError('INVALID_PARAMS', 'modelGroup cannot be combined with harness, model, providerId, or agentDeviceId');
    }
    if (parsedPatch.data.harness === 'acp') {
      if (!parsedPatch.data.providerId?.trim().startsWith('acp-plugin:')) {
        throwIpcError('INVALID_PARAMS', 'harness "acp" requires a plugin engine providerId (acp-plugin:...)');
      }
    } else if (parsedPatch.data.harness !== undefined && !parsedPatch.data.model?.trim()) {
      throwIpcError('INVALID_PARAMS', 'harness requires a target model');
    }
    const rawAgentDeviceId = parsedPatch.data.agentDeviceId;
    const normalizedPatch = {
      ...parsedPatch.data,
      ...(parsedPatch.data.harness === 'acp' && !parsedPatch.data.model?.trim() ? { model: 'default' } : {}),
      ...(rawAgentDeviceId !== undefined
        ? {
            agentDeviceId:
              rawAgentDeviceId === null || rawAgentDeviceId === 'local' || control.isSelfDeviceId?.(rawAgentDeviceId)
                ? null
                : rawAgentDeviceId,
          }
        : {}),
    };
    try {
      return await control.setSessionRuntime({
        targetSessionId,
        ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
        beforeMutation,
        reportUnsupportedPiPermissionMode: true,
        patch: normalizedPatch,
      });
    } catch (error) {
      const mapped = mapControlError(error);
      if (mapped) return mapped;
      throw error;
    }
  }

  if (action === 'queue-cancel' || action === 'queue-steer' || action === 'queue-move' || action === 'queue-hold') {
    const queuedMessageId = boundedString(request.queuedMessageId, 'queuedMessageId', 256);
    const parsed = parseHandoffSender(request.sender, false);
    const remotePluginCaller: SessionControlRemotePluginCaller | undefined = parsed.plugin
      ? {
          source: {
            pluginId: `${controllerDeviceId}::${parsed.senderPluginId}`,
            ...(parsed.senderPluginName ? { name: parsed.senderPluginName } : {}),
          },
          assertCurrent: () => { assertAccess?.(); },
        }
      : undefined;
    const callerSessionId = parsed.plugin ? undefined : `${controllerDeviceId}::${parsed.senderSessionId}`;
    try {
      if (action === 'queue-cancel') {
        return await control.cancelQueuedMessage({ callerSessionId, targetSessionId, queuedMessageId, remotePluginCaller, beforeMutation });
      }
      if (action === 'queue-steer') {
        return await control.steerQueuedMessage({ callerSessionId, targetSessionId, queuedMessageId, remotePluginCaller, beforeMutation });
      }
      if (action === 'queue-hold') {
        return await control.holdQueuedMessage({ callerSessionId, targetSessionId, queuedMessageId, remotePluginCaller, beforeMutation });
      }
      const position = request.position;
      if (typeof position !== 'number' || !Number.isInteger(position) || position < 0) {
        throwIpcError('INVALID_PARAMS', 'Invalid queue position');
      }
      return await control.moveQueuedMessage({ callerSessionId, targetSessionId, queuedMessageId, position, remotePluginCaller, beforeMutation });
    } catch (error) {
      const mapped = mapControlError(error);
      if (mapped) return mapped;
      throw error;
    }
  }

  const body = boundedString(request.message, 'message', MAX_MESSAGE_CHARS);
  const queuedMessageId = action === 'queue-update' ? boundedString(request.queuedMessageId, 'queuedMessageId', 256) : undefined;
  const requestSource = readForwardedRequestSource(request.requestSource);
  if (request.requestSource !== undefined && (!requestSource || !matchesForwardedRequest(requestSource, body))) {
    throwIpcError('INVALID_PARAMS', 'Request source does not match the forwarded body');
  }
  const parsed = parseHandoffSender(request.sender, request.requestSource !== undefined);
  const leaseMode = request.taskActionLease === TASK_ACTION_LEASE_VERSION;
  if (typeof request.taskActionReceipt !== 'string' || (!leaseMode && !deps.validate)) {
    return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Task action authorization is required; update the sending computer.' };
  }
  const receiptId = boundedString(request.taskActionReceipt, 'taskActionReceipt', 128);
  const operation = action === 'steer' ? 'steer' : `queue-update:${queuedMessageId!}`;
  for (const [key, expires] of claimed) if (expires <= Date.now()) claimed.delete(key);
  const claimKey = JSON.stringify([controllerDeviceId, receiptId]);
  if (claimed.has(claimKey) || claimed.size >= 1024) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
      message: 'Task action already claimed or pending limit reached; inspect the target before retrying.',
    };
  }
  const claimUntil = Date.now() + 2 * 60 * 60_000;
  const releaseLocalClaim = () => {
    if (claimed.get(claimKey) === claimUntil) claimed.delete(claimKey);
  };
  const opened = leaseMode ? leases.open(controllerDeviceId, receiptId, releaseLocalClaim) : 'opened';
  if (opened === 'revoked') return initialTaskActionReceiptRejection();
  if (opened !== 'opened') {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
      message: 'Task action already claimed or pending limit reached; inspect the target before retrying.',
    };
  }
  claimed.set(claimKey, claimUntil);
  const taskActionDeliveryGuard = leaseMode ? leaseDeliveryGuard(leases, controllerDeviceId, receiptId, assertAccess) : Object.assign(async (explainSourceControlDisabled = false) => {
    assertAccess?.();
    if (!await deps.validate!(controllerDeviceId, { receiptId, ...parsed.actor, targetSessionId, message: body, operation }, assertAccess, explainSourceControlDisabled)) {
      throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
    }
    assertAccess?.();
  }, {
    onSettled: async () => {
      assertAccess?.();
      if (await deps.validate!(controllerDeviceId, { receiptId, ...parsed.actor, targetSessionId, message: body, release: true, operation }, assertAccess)) {
        releaseLocalClaim();
      }
    },
  });
  try {
    await taskActionDeliveryGuard(true);
  } catch (error) {
    if (leaseMode) leases.settle(controllerDeviceId, receiptId);
    return initialTaskActionReceiptRejection(error);
  }

  if (action === 'steer') {
    const remoteSender: SessionControlRemoteSteerSender = parsed.plugin
      ? {
          kind: 'plugin',
          sourcePlugin: {
            pluginId: `${controllerDeviceId}::${parsed.senderPluginId}`,
            ...(parsed.senderPluginName ? { name: parsed.senderPluginName } : {}),
          },
          autoReviewUserText: body,
        }
      : {
          kind: 'session',
          senderSessionId: `${controllerDeviceId}::${parsed.senderSessionId}`,
          ...(parsed.senderSessionTitle ? { senderSessionTitle: parsed.senderSessionTitle } : {}),
          ...(parsed.senderMessageClientId ? { senderMessageClientId: parsed.senderMessageClientId } : {}),
          ...(parsed.senderReplyUnavailable ? { replyUnavailable: true } : {}),
          ...(parsed.senderGroupReplyUnavailable ? { groupReplyUnavailable: true } : {}),
          autoReviewUserText: { kind: 'agent-request', request: requestSource ?? { userText: null } },
        };
    try {
      return await control.steerSession({
        targetSessionId,
        message: body,
        queuedMessageId: `remote-task-action:${receiptId}`,
        remoteSender,
        taskActionDeliveryGuard,
        beforeMutation: taskActionDeliveryGuard,
      });
    } catch (error) {
      const mapped = mapControlError(error);
      if (mapped) return mapped;
      throw error;
    } finally {
      await taskActionDeliveryGuard.onSettled?.().catch(() => undefined);
    }
  }

  const remotePluginCaller: SessionControlRemotePluginCaller | undefined = parsed.plugin
    ? {
        source: {
          pluginId: `${controllerDeviceId}::${parsed.senderPluginId}`,
          ...(parsed.senderPluginName ? { name: parsed.senderPluginName } : {}),
        },
        assertCurrent: () => { assertAccess?.(); },
      }
    : undefined;
  let result: SessionQueuedMessageControlResult | SessionHandoffHostFailure;
  try {
    result = await control.updateQueuedMessage({
      callerSessionId: parsed.plugin ? undefined : `${controllerDeviceId}::${parsed.senderSessionId}`,
      targetSessionId,
      queuedMessageId: queuedMessageId!,
      message: body,
      remotePluginCaller,
      remoteCapturedRequest: !parsed.plugin && requestSource ? { kind: 'agent-request', request: requestSource } : undefined,
      remoteReplyUnavailable: leaseMode ? parsed.senderReplyUnavailable : undefined,
      taskActionDeliveryGuard,
      beforeMutation: taskActionDeliveryGuard,
    });
  } catch (error) {
    await taskActionDeliveryGuard.onSettled?.().catch(() => undefined);
    const mapped = mapControlError(error);
    if (mapped) return mapped;
    throw error;
  }
  if (!result.ok) {
    await taskActionDeliveryGuard.onSettled?.().catch(() => undefined);
  }
  return result;
}

export const SESSION_HANDOFF_CAPABILITY = {
  taskActionVersion: 1,
  taskActionLease: TASK_ACTION_LEASE_VERSION,
  plainRequestBody: 1,
  pluginCaller: 1,
  silentDelivery: 1,
  steerDelivery: 1,
} as const;

export function registerSessionHandoffHandlers(
  registry: IpcHandlerRegistry,
  deps: Parameters<typeof createSessionHandoffHandler>[0],
): void {
  const claimed = new Map<string, number>();
  const leases = new TaskActionLeaseBook();
  const handle = createSessionHandoffHandler(deps, claimed, leases);
  registry.handle(DL_SESSION_HANDOFF_CHANNEL, async (_event, value: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (!context || context.sharedTask || context.channel !== DL_SESSION_HANDOFF_CHANNEL) {
      throwIpcError('PERMISSION_DENIED', 'An authorized device link is required');
    }
    if (!hasRemoteBotSessionLookup())
      throwIpcError('PRECONDITION_FAILED', 'Task visibility is not ready');
    const request = requireObject(value, 'request');
    if (request.action === 'task-action-capability') return {
      ...SESSION_HANDOFF_CAPABILITY,
      ...(deps.create ? { ordinaryCreateVersion: 1, ordinaryCreateBaseRef: 1, ordinaryCreateSparseProfile: 1 } : {}),
      ...(deps.create && deps.supportsPluginEngineCreate ? { ordinaryCreatePluginEngine: 1 } : {}),
      ...(deps.create && deps.supportsModelGroupCreate ? { ordinaryCreateModelGroup: 1 } : {}),
      ...(deps.create && deps.supportsAsyncWorktreeCreate ? { ordinaryCreateAsyncWorktree: 1 } : {}),
      ...(deps.create && deps.refineTitle ? { ordinaryCreateAutoTitle: 1 } : {}),
      ...(deps.listProjects ? { projectCatalogVersion: 1 } : {}),
      ...(deps.sessionControl ? { sessionControlVersion: 1, sessionControlModelGroup: 1 } : {}),
      ...(deps.sessionControl?.getSessionContextWindow && deps.sessionControl.setSessionContextWindow
        ? { sessionControlContextWindow: 1 } : {}),
      ...(deps.sessionControl?.supportsModelGroupDetach ? { sessionControlModelGroupDetach: 1 } : {}),
      ...(deps.hostDiagnostics ? { hostDiagnosticsVersion: 1 } : {}),
    };
    if (request.action === 'host-diagnostics-plugins') {
      if (!deps.hostDiagnostics) throwIpcError('UNSUPPORTED_CAPABILITY', 'Host diagnostics are unavailable');
      const assertAccess = deps.captureAccess?.(context!.controllerDeviceId, false);
      const pluginId = request.pluginId === undefined ? undefined : boundedString(request.pluginId, 'pluginId', 256);
      const result = await deps.hostDiagnostics.getPluginRuntimeStatus(pluginId);
      assertAccess?.();
      return result;
    }
    if (request.action === 'host-diagnostics-logs') {
      if (!deps.hostDiagnostics) throwIpcError('UNSUPPORTED_CAPABILITY', 'Host diagnostics are unavailable');
      const assertAccess = deps.captureAccess?.(context!.controllerDeviceId, false);
      const parsed = hostDiagnosticsLogsOptionsSchema.safeParse(request.options ?? {});
      if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid host diagnostics log options');
      const result = await deps.hostDiagnostics.readHostLogs(parsed.data);
      assertAccess?.();
      return result;
    }
    if (request.action === 'list-projects') {
      if (!deps.listProjects) throwIpcError('UNSUPPORTED_CAPABILITY', 'Project catalog is unavailable');
      const options = z.object({ includeHidden: z.boolean().default(true), offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(100) }).strict().parse(request.options ?? {});
      return deps.listProjects(options);
    }
    if (request.action === TASK_ACTION_LEASE_ACTION) {
      const renew = readTaskActionLeaseIds(request.renew);
      const revoke = readTaskActionLeaseIds(request.revoke);
      if (!renew || !revoke) throwIpcError('INVALID_PARAMS', 'Invalid task action lease ids');
      const assertAccess = deps.captureAccess?.(context!.controllerDeviceId, false);
      const result = leases.renew(context!.controllerDeviceId, { renew, revoke });
      assertAccess?.();
      return result;
    }
    if (request.action === 'validate-task-action') {
      const pluginId = request.pluginId === undefined ? undefined : boundedString(request.pluginId, 'pluginId', 512);
      const sessionId = request.sessionId === undefined ? undefined : boundedString(request.sessionId, 'sessionId', 512);
      if ((pluginId === undefined) === (sessionId === undefined)) throwIpcError('INVALID_PARAMS', 'Exactly one caller identity is required');
      const valid = await validateRemoteTaskActionReceipt(context!.controllerDeviceId, {
        receiptId: boundedString(request.receiptId, 'receiptId', 128),
        ...(pluginId ? { pluginId } : { sessionId }),
        targetSessionId: boundedString(request.targetSessionId, 'targetSessionId', 512),
        message: boundedString(request.message, 'message', MAX_MESSAGE_CHARS),
        release: request.release === true,
        ...(request.operation !== undefined ? { operation: boundedString(request.operation, 'operation', 12000) } : {}),
      });
      return { valid, ...(request.release === true ? { released: valid } : {}) };
    }
    if (typeof request.action === 'string' && SESSION_CONTROL_ACTIONS.has(request.action)) {
      return handleRemoteSessionControlAction(deps, claimed, leases, context!.controllerDeviceId, request);
    }
    return handle(context!.controllerDeviceId, value, context!.controllerName);
  });
}
