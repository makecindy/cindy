import { checkWorktreeSparseProfileArg } from '@cindy/maker-shared/worktree-paths';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { creationOperation, remoteSessionCreationSchema, type RemoteSessionCreation, type RemoteSessionCreated } from '../../shared/remoteSessionCreation.js';
import type { CapturedAgentRequest } from '../maker-ipc/forwardedRequest.js';
import type { ForwardedRequestSource } from '../../shared/forwardedRequest.js';
import {
  DeviceLinkError,
  DL_SESSION_HANDOFF_CHANNEL,
  type InvokeResultPayload,
} from '@cindy/device-link';
import {
  assertRemoteTaskActionReceiptCurrent,
  confirmRemoteTaskActionReceiptAdmission,
  issueRemoteTaskActionReceipt,
  releaseRemoteTaskActionReceipt,
} from '../maker-ipc/remoteTaskActionReceipt.js';
import { TASK_ACTION_LEASE_VERSION } from '../maker-ipc/taskActionLease.js';
import { captureTaskActionSyncGuard } from '../maker-ipc/taskActionAuthorization.js';
import type {
  SessionHandoffDelivery,
  SessionHandoffSteerFallbackReason,
} from '../maker-ipc/sessionHandoffCore.js';

export type ReplyAccessBlock = 'remote-control' | 'controller-revoked';

export interface QualifiedSessionTarget {
  deviceId: string;
  sessionId: string;
}

export interface RemoteSessionHandoffRequest {
  sessionId: string;
  action?: 'create';
  create?: RemoteSessionCreation;
  message: string;
  delivery?: SessionHandoffDelivery;
  sender: { sessionId: string; title?: string; messageClientId?: string; replyUnavailable?: true; sessionRole?: 'group'; groupReplyUnavailable?: true } | { kind: 'plugin'; pluginId: string; name?: string };
  requestSource?: ForwardedRequestSource;
  taskActionReceipt?: string;
  taskActionLease?: typeof TASK_ACTION_LEASE_VERSION;
  silent?: boolean;
}

export type RemoteSessionHandoffResult =
  | ({
      ok: true;
      agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
      wakeKind: 'resumed' | 'already-active' | 'queued' | 'created' | 'steered';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      queuedMessageId?: string;
      steerFallbackReason?: SessionHandoffSteerFallbackReason;
      replyAccess?: ReplyAccessBlock;
    } & Partial<RemoteSessionCreated>)
  | {
      ok: false;
      errorCode: RemoteSessionHandoffErrorCode;
      message: string;
      movedTo?: TaskMovedTo;
      replyAccess?: ReplyAccessBlock;
    };

export interface TaskMovedTo {
  deviceId: string;
  sessionId: string;
  deviceName?: string;
}

export function readTaskMovedTo(value: unknown): TaskMovedTo | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { deviceId, sessionId, deviceName } = value as Record<string, unknown>;
  const valid = (text: unknown, max: number): text is string =>
    typeof text === 'string' && text.length > 0 && text.length <= max && !text.includes('::');
  if (!valid(deviceId, 256) || !valid(sessionId, 512)) return undefined;
  return { deviceId, sessionId, ...(valid(deviceName, 200) ? { deviceName } : {}) };
}

export type RemoteSessionHandoffErrorCode =
  | 'NOT_FOUND'
  | 'ARCHIVED'
  | 'DELETED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'INVALID_ARGS'
  | 'HOST_NOT_READY'
  | 'REMOTE_UNSUPPORTED'
  | 'REMOTE_DEVICE_OFFLINE'
  | 'REMOTE_DISABLED'
  | 'REMOTE_UNAVAILABLE'
  | 'DELIVERY_UNKNOWN'
  | 'CREATED_NOT_DELIVERED'
  | 'WORKTREE_UNAVAILABLE'
  | 'BUDGET_MODEL_REQUIRES_API_MODE'
  | 'PROVIDER_ROUTE_UNAVAILABLE'
  | 'MODEL_CATALOG_UNCONFIRMED'
  | 'PERMISSION_DENIED'
  | 'TASK_MOVED'
  | 'TASK_MOVING';

const TARGET_REJECTIONS = new Set<string>([
  'TASK_MOVED',
  'TASK_MOVING',
  'NOT_FOUND',
  'ARCHIVED',
  'DELETED',
  'UNSUPPORTED_CAPABILITY',
  'INVALID_ARGS',
  'HOST_NOT_READY',
  'WORKTREE_UNAVAILABLE',
  'BUDGET_MODEL_REQUIRES_API_MODE',
  'PROVIDER_ROUTE_UNAVAILABLE',
  'MODEL_CATALOG_UNCONFIRMED',
  'PERMISSION_DENIED',
]);
const AGENT_KINDS = new Set(['claude-code', 'codex', 'pi', 'acp']);
const WAKE_KINDS = new Set(['resumed', 'already-active', 'queued', 'steered']);
const STEER_FALLBACK_REASONS = new Set<SessionHandoffSteerFallbackReason>([
  'STEER_UNSUPPORTED',
  'INPUT_BOUNDARY_BUSY',
  'STEER_UNCERTAIN',
]);

function encodedIpcCode(message: string): string | null {
  return /(?:^|:\s*(?:Error:\s*)?)\[([A-Z0-9_]+)]/.exec(message)?.[1] ?? null;
}

function transportFailure(
  code: string,
  message: string,
): RemoteSessionHandoffResult & { ok: false } {
  const actual = code === 'IPC_ERROR' ? (encodedIpcCode(message) ?? code) : code;
  switch (actual) {
    case 'CHANNEL_NOT_ALLOWED':
    case 'VERSION_MISMATCH':
      return {
        ok: false,
        errorCode: 'REMOTE_UNSUPPORTED',
        message: '目标电脑的版本不支持接收其它电脑的任务消息，消息没有发出。',
      };
    case 'DEVICE_OFFLINE':
      return {
        ok: false,
        errorCode: 'REMOTE_DEVICE_OFFLINE',
        message: '目标电脑不在线，消息没有发出。',
      };
    case 'REMOTE_DISABLED':
    case 'DEVICE_LINK_CONTROL_DISABLED':
    case 'ACCESS_REVOKED':
    case 'PERMISSION_DENIED':
      return {
        ok: false,
        errorCode: 'REMOTE_DISABLED',
        message: '目标电脑未允许本机远程控制，消息没有发出。',
      };
    case 'LINK_NOT_OPEN':
    case 'NOT_CONNECTED':
    case 'BACKPRESSURE':
    case 'DEVICE_LINK_NOT_CONNECTED':
    case 'DEVICE_LINK_STANDBY':
      return {
        ok: false,
        errorCode: 'REMOTE_UNAVAILABLE',
        message: '暂时无法连接目标电脑，消息没有发出。',
      };
    case 'INVALID_PARAMS':
      return { ok: false, errorCode: 'INVALID_ARGS', message: '目标电脑拒绝了这条消息的参数。' };
    default:
      return {
        ok: false,
        errorCode: 'DELIVERY_UNKNOWN',
        message: '没有收到目标电脑的回执，消息可能已送达。重发前请先读取该任务的聊天记录确认。',
      };
  }
}

export const LEGACY_TARGET_NEEDS_INBOUND_MESSAGE =
  '对方电脑的 Cindy 版本较旧，只有本机允许其他电脑控制时才能把消息发过去，消息没有发出。更新对方电脑后可以直接发送，或在本机允许后重试。';

export function createRemoteSessionHandoff(deps: {
  captureRequest?: (sessionId: string, supplement: string, target?: { sessionId?: string }) => Promise<CapturedAgentRequest>;
  captureAccess(): () => void;
  inboundAccessBlock?(deviceId: string): ReplyAccessBlock | null;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void; onRequestWritten?: () => void },
  ): Promise<InvokeResultPayload>;
}) {
  return async (
    target: QualifiedSessionTarget,
    request: {
      message: string;
      delivery?: SessionHandoffDelivery;
      sender(): Promise<RemoteSessionHandoffRequest['sender']>;
      create?(): Promise<RemoteSessionCreation>;
      resolveInheritedAcpCreation?(): Promise<Partial<RemoteSessionCreation> | undefined>;
      silent?: boolean;
    },
  ): Promise<RemoteSessionHandoffResult> => {
    const notSent = (): RemoteSessionHandoffResult => ({
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: '账号正在切换，消息没有发出。',
    });
    let assertCurrent: () => void;
    let sender: RemoteSessionHandoffRequest['sender'];
    let captured: CapturedAgentRequest | undefined;
    let creation: RemoteSessionCreation | undefined;
    try {
      assertCurrent = deps.captureAccess();
      sender = await request.sender();
      if (request.create) {
        const input = await request.create();
        const failure = checkWorktreeSparseProfileArg(input.sparseProfile, input.useWorktree);
        if (failure) return failure;
        creation = remoteSessionCreationSchema.parse(input);
      }
      if ('sessionId' in sender) captured = await deps.captureRequest?.(sender.sessionId, request.message, { sessionId: target.sessionId });
      assertCurrent();
    } catch {
      return notSent();
    }
    let response: InvokeResultPayload;
    let taskActionReceipt: string | undefined;
    let replyAccess: ReplyAccessBlock | undefined;
    let supportsRemoteSteer = false;
    let mutationStarted = false;
    let preSendRejection: 'account' | 'action' | undefined;
    let requestWritten = false;
    let continuedAfterWrite = false;
    const assertActionSync = captureTaskActionSyncGuard();
    const releaseReceipt = () => {
      if (taskActionReceipt) releaseRemoteTaskActionReceipt(taskActionReceipt);
    };
    const finishTransportFailure = (code: string, message: string, responseReceived = false) => {
      const actual = code === 'IPC_ERROR' ? encodedIpcCode(message) : code;
      const deliveryUncertain = requestWritten && (!responseReceived || continuedAfterWrite);
      const result = transportFailure(deliveryUncertain || (responseReceived && actual === 'BACKPRESSURE') ? 'UNKNOWN' : code, message);
      if (result.errorCode !== 'DELIVERY_UNKNOWN') releaseReceipt();
      return result;
    };
    const capabilityProbeFailure = (code: string, message: string) => {
      const failure = transportFailure(code, message);
      if (failure.errorCode !== 'DELIVERY_UNKNOWN') return failure;
      return creation
        ? { ok: false as const, errorCode: 'REMOTE_UNAVAILABLE' as const, message: 'Could not check the destination capability. No creation request was sent.' }
        : transportFailure('NOT_CONNECTED', '');
    };
    let checkingCapability = true;
    try {
      const support = await deps.invoke(target.deviceId, DL_SESSION_HANDOFF_CHANNEL,
        [{ action: 'task-action-capability', sessionId: target.sessionId }], { preSend: assertCurrent });
      checkingCapability = false;
      if (!support.ok) return capabilityProbeFailure(support.error.code, support.error.message);
      const capability = support.result as {
        taskActionVersion?: unknown; plainRequestBody?: unknown; ordinaryCreateVersion?: unknown;
        ordinaryCreatePluginEngine?: unknown; ordinaryCreateModelGroup?: unknown;
        ordinaryCreateAutoTitle?: unknown; pluginCaller?: unknown;
        ordinaryCreateBaseRef?: unknown; ordinaryCreateSparseProfile?: unknown; silentDelivery?: unknown; steerDelivery?: unknown;
        taskActionLease?: unknown;
      } | null;
      if (capability?.taskActionVersion !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'The other computer must support task-action authorization before a message can be sent.' };
      if (creation && capability.ordinaryCreateVersion !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support ordinary task creation. No task was created.' };
      if (creation && capability.ordinaryCreatePluginEngine === 1 && request.resolveInheritedAcpCreation) {
        let inherited: Partial<RemoteSessionCreation> | undefined;
        try {
          inherited = await request.resolveInheritedAcpCreation();
        } catch {
          inherited = undefined;
        }
        try {
          assertCurrent();
        } catch {
          return notSent();
        }
        if (inherited) {
          creation = remoteSessionCreationSchema.parse({ ...creation, ...inherited });
        }
      }
      if (creation && (creation.agentKind === 'acp' || creation.providerId !== undefined) && capability.ordinaryCreatePluginEngine !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support plugin-engine task creation. No task was created.' };
      if (creation?.modelGroup !== undefined && capability.ordinaryCreateModelGroup !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support custom routes / model_group for new tasks. No task was created.' };
      if (creation?.sparseProfile !== undefined && capability.ordinaryCreateSparseProfile !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support sparse_profile. No task was created.' };
      if (creation?.baseRef !== undefined && capability.ordinaryCreateBaseRef !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support base_ref for new task worktrees. No task was created.' };
      if (request.silent === true && capability.silentDelivery !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support silent delivery (silent=true). No message was sent.' };
      if ('pluginId' in sender && capability.pluginCaller !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'The other computer does not support Plugin callers; no message was sent.' };
      const lease = capability.taskActionLease === TASK_ACTION_LEASE_VERSION;
      supportsRemoteSteer = capability.steerDelivery === 1;
      replyAccess = deps.inboundAccessBlock?.(target.deviceId) ?? undefined;
      if (!lease && replyAccess)
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: LEGACY_TARGET_NEEDS_INBOUND_MESSAGE, replyAccess };
      if (replyAccess && 'sessionId' in sender) sender = { ...sender, replyUnavailable: true };
      if ('sessionId' in sender && (sender.sessionRole !== undefined || sender.groupReplyUnavailable === true)) {
        const { sessionRole, groupReplyUnavailable, ...rest } = sender;
        sender = { ...rest, ...(!creation && (sessionRole === 'group' || groupReplyUnavailable === true)
          ? { groupReplyUnavailable: true as const } : {}) };
      }
      try {
        assertCurrent();
      } catch {
        return notSent();
      }
      const delivered = capability.plainRequestBody === 1 || !captured?.legacy ? captured : { ...captured, ...captured.legacy };
      const body = delivered?.message ?? request.message;
      const source = delivered?.autoReviewUserText.request;
      if (creation && !creation.title?.trim() && 'sessionId' in sender && capability.ordinaryCreateAutoTitle !== 1) {
        creation = { ...creation, title: normalizeAutoTitle(request.message) };
      }
      taskActionReceipt = issueRemoteTaskActionReceipt({ ...target, ...('pluginId' in sender
        ? { senderPluginId: sender.pluginId } : { senderSessionId: sender.sessionId }), message: body,
        ...(creation ? { operation: creationOperation(creation) } : {}) }, assertCurrent, { lease });
      if (lease) {
        try {
          await assertRemoteTaskActionReceiptCurrent(taskActionReceipt);
        } catch {
          releaseReceipt();
          return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Task action authorization expired; no message was sent.' };
        }
      }
      const wire: RemoteSessionHandoffRequest = {
        sessionId: target.sessionId,
        ...(creation ? { action: 'create' as const, create: creation } : {}),
        message: body,
        ...(!creation && request.delivery === 'steer' && supportsRemoteSteer ? { delivery: 'steer' as const } : {}),
        ...(source && (source.plainBody ? source.delegatedText !== undefined : source.userText != null)
          ? { requestSource: source } : {}),
        sender,
        taskActionReceipt,
        ...(lease ? { taskActionLease: TASK_ACTION_LEASE_VERSION } : {}),
        ...(request.silent === true ? { silent: true } : {}),
      };
      mutationStarted = true;
      response = await deps.invoke(target.deviceId, DL_SESSION_HANDOFF_CHANNEL, [wire], {
        onRequestWritten: () => { requestWritten = true; },
        preSend: () => {
          if (requestWritten) continuedAfterWrite = true;
          try {
            assertCurrent();
          } catch (error) {
            preSendRejection = 'account';
            throw error;
          }
          try {
            assertActionSync?.();
          } catch (error) {
            preSendRejection = 'action';
            throw error;
          }
        },
      });
    } catch (error) {
      if (mutationStarted && (requestWritten || (error instanceof DeviceLinkError && error.inFlight === true))) {
        return transportFailure('UNKNOWN', '');
      }
      if (preSendRejection) {
        releaseReceipt();
        if (preSendRejection === 'account') return notSent();
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Task action authorization expired; no message was sent.' };
      }
      if (checkingCapability || (creation && !mutationStarted)) {
        return error instanceof DeviceLinkError ? capabilityProbeFailure(error.code, error.message)
          : capabilityProbeFailure('IPC_ERROR', error instanceof Error ? error.message : '');
      }
      if (error instanceof DeviceLinkError) {
        if (error.inFlight === false) releaseReceipt();
        return finishTransportFailure(error.inFlight ? 'UNKNOWN' : error.code, error.message);
      }
      return finishTransportFailure('IPC_ERROR', error instanceof Error ? error.message : '');
    }
    try {
      assertCurrent();
    } catch {
      return transportFailure('UNKNOWN', '');
    }
    if (!response.ok) return finishTransportFailure(response.error.code, response.error.message, true);
    const result = response.result as Record<string, unknown> | null;
    if (!result || typeof result !== 'object' || Array.isArray(result))
      return transportFailure('UNKNOWN', '');
    if (result.ok === false) {
      if (creation && result.errorCode === 'CREATED_NOT_DELIVERED') {
        releaseReceipt();
        return { ok: false, errorCode: 'CREATED_NOT_DELIVERED', message: 'The task was created but message delivery was not confirmed. Inspect its history and queue before sending again.' };
      }
      if (typeof result.errorCode !== 'string' || !TARGET_REJECTIONS.has(result.errorCode)) {
        return transportFailure('UNKNOWN', '');
      }
      releaseReceipt();
      const movedTo = result.errorCode === 'TASK_MOVED' ? readTaskMovedTo(result.movedTo) : undefined;
      return {
        ok: false,
        errorCode: result.errorCode as RemoteSessionHandoffErrorCode,
        message:
          typeof result.message === 'string'
            ? result.message.slice(0, 500)
            : '目标电脑没有接受这条消息。',
        ...(movedTo ? { movedTo } : {}),
      };
    }
    if (
      result.ok !== true ||
      (creation?.sparseProfile !== undefined && creation.sparseProfile !== result.worktreeSparseProfile) ||
      !AGENT_KINDS.has(String(result.agentKind)) ||
      !(creation ? result.wakeKind === 'created' && result.targetSessionId === target.sessionId : WAKE_KINDS.has(String(result.wakeKind)))
    ) {
      return transportFailure('UNKNOWN', '');
    }
    if (result.wakeKind === 'resumed' || result.wakeKind === 'already-active' || result.wakeKind === 'steered') releaseReceipt();
    else if (taskActionReceipt) confirmRemoteTaskActionReceiptAdmission(taskActionReceipt);
    const remoteSteerFallbackReason =
      typeof result.steerFallbackReason === 'string'
      && STEER_FALLBACK_REASONS.has(result.steerFallbackReason as SessionHandoffSteerFallbackReason)
        ? (result.steerFallbackReason as SessionHandoffSteerFallbackReason)
        : undefined;
    const effectiveSteerFallbackReason: SessionHandoffSteerFallbackReason | undefined =
      remoteSteerFallbackReason ?? (
        !creation && request.delivery === 'steer' && !supportsRemoteSteer && result.wakeKind === 'queued'
          ? 'STEER_UNSUPPORTED'
          : undefined
      );
    const queuedMessageId =
      typeof result.queuedMessageId === 'string' && result.queuedMessageId
        ? result.queuedMessageId.slice(0, 256)
        : undefined;
    return {
      ...(creation ? {
        targetSessionId: target.sessionId,
        projectDir: typeof result.projectDir === 'string' ? result.projectDir : null,
        workspaceKind: result.workspaceKind === 'project' ? 'project' as const : 'dialogue' as const,
        workingDir: typeof result.workingDir === 'string' ? result.workingDir : '',
        worktreePath: typeof result.worktreePath === 'string' ? result.worktreePath : null,
        ...(creation.sparseProfile ? { worktreeSparseProfile: creation.sparseProfile } : {}),
        ...(typeof result.worktreeBaseRef === 'string' && result.worktreeBaseRef
          ? { worktreeBaseRef: result.worktreeBaseRef.slice(0, 1024) } : {}),
        ...(typeof result.worktreeBaseStaleReason === 'string' && result.worktreeBaseStaleReason
          ? { worktreeBaseStaleReason: result.worktreeBaseStaleReason.slice(0, 200) } : {}),
        ...(result.agentDeviceId === null || (typeof result.agentDeviceId === 'string' && result.agentDeviceId)
          ? { agentDeviceId: typeof result.agentDeviceId === 'string' ? result.agentDeviceId.slice(0, 128) : null } : {}),
        ...(result.worktreeStatus === 'provisioning' ? { worktreeStatus: 'provisioning' as const } : {}),
        model: typeof result.model === 'string' ? result.model : undefined,
        ...(typeof result.modelGroup === 'string' && result.modelGroup ? { modelGroup: result.modelGroup.slice(0, 64) } : {}),
        providerId: typeof result.providerId === 'string' ? result.providerId : null,
        effort: remoteSessionCreationSchema.shape.effort.safeParse(result.effort).data ?? null,
        fastMode: remoteSessionCreationSchema.shape.fast.safeParse(result.fastMode).data ?? false,
      } : {}),
      ok: true,
      agentKind: result.agentKind as 'claude-code' | 'codex' | 'pi' | 'acp',
      wakeKind: result.wakeKind as 'resumed' | 'already-active' | 'queued' | 'created' | 'steered',
      targetTitle: typeof result.targetTitle === 'string' ? result.targetTitle : null,
      targetLastUserSendAt:
        typeof result.targetLastUserSendAt === 'string' ? result.targetLastUserSendAt : null,
      ...(queuedMessageId ? { queuedMessageId } : {}),
      ...(effectiveSteerFallbackReason ? { steerFallbackReason: effectiveSteerFallbackReason } : {}),
      ...(replyAccess ? { replyAccess } : {}),
    };
  };
}
