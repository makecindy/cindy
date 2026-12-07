import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { creationOperation, remoteSessionCreationSchema, type RemoteSessionCreation, type RemoteSessionCreated } from '../../shared/remoteSessionCreation.js';
import type { CapturedAgentRequest } from '../maker-ipc/forwardedRequest.js';
import type { ForwardedRequestSource } from '../../shared/forwardedRequest.js';
import {
  DeviceLinkError,
  DL_SESSION_HANDOFF_CHANNEL,
  type InvokeResultPayload,
} from '@cindy/device-link';
import { issueRemoteTaskActionReceipt, releaseRemoteTaskActionReceipt } from '../maker-ipc/remoteTaskActionReceipt.js';

/**
 * send_to_session 的跨电脑发送端：把消息交给目标电脑，由它用本机 send_to_session 的
 * 同一条通路投递到既有任务（恢复、排队、落库一致）。授权沿用同账号远程控制。
 * 不重试：没有回执时报 DELIVERY_UNKNOWN，由调用方先查再决定是否重发。
 */
export interface QualifiedSessionTarget {
  deviceId: string;
  sessionId: string;
}

export interface RemoteSessionHandoffRequest {
  sessionId: string;
  action?: 'create';
  create?: RemoteSessionCreation;
  message: string;
  sender: { sessionId: string; title?: string; messageClientId?: string } | { kind: 'plugin'; pluginId: string; name?: string };
  requestSource?: ForwardedRequestSource;
  taskActionReceipt?: string;
  silent?: boolean;
}

export type RemoteSessionHandoffResult =
  | ({
      ok: true;
      agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
      wakeKind: 'resumed' | 'already-active' | 'queued' | 'created';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
    } & Partial<RemoteSessionCreated>)
  | {
      ok: false;
      errorCode: RemoteSessionHandoffErrorCode;
      message: string;
      /** TASK_MOVED: the task continues there now; send to it instead. */
      movedTo?: TaskMovedTo;
    };

/** Where a task that moved to another computer continues (TASK_MOVED). */
export interface TaskMovedTo {
  deviceId: string;
  sessionId: string;
  deviceName?: string;
}

/** A well-formed `movedTo` from the target computer, or undefined. */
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
  | 'TASK_MOVED'
  | 'TASK_MOVING';

/**
 * 目标电脑明确拒绝、消息没有进入目标任务的错误码（与本机 send_to_session 同名同义）。
 * AGENT_NOT_READY 不在其中：它可能发生在消息已记入目标任务之后，按结果未知处理。
 */
const TARGET_REJECTIONS = new Set<string>([
  // The task moved to another computer (or is moving): nothing was recorded here.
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
]);
const AGENT_KINDS = new Set(['claude-code', 'codex', 'pi', 'acp']);
const WAKE_KINDS = new Set(['resumed', 'already-active', 'queued']);

function encodedIpcCode(message: string): string | null {
  return /(?:^|:\s*(?:Error:\s*)?)\[([A-Z0-9_]+)]/.exec(message)?.[1] ?? null;
}

/** 只有能证明「请求没有到达对方业务处理」的错误才报未发出；其余一律按结果未知。 */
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
    // 隧道层的 NOT_FOUND 不在此列：被控端在 handler 完成后复核可见性与账号时也抛它，
    // 无法与投递前的拒绝区分，落到下面的结果未知。目标任务不存在由 handler 以数据返回。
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

export function createRemoteSessionHandoff(deps: {
  captureRequest?: (sessionId: string, supplement: string, target?: { sessionId?: string }) => Promise<CapturedAgentRequest>;
  captureAccess(): () => void;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload>;
}) {
  return async (
    target: QualifiedSessionTarget,
    request: {
      message: string;
      /** 在账号记录之后读取，使来源查询也落在同一道 owner 检查之内。 */
      sender(): Promise<RemoteSessionHandoffRequest['sender']>;
      create?(): Promise<RemoteSessionCreation>;
      silent?: boolean;
    },
  ): Promise<RemoteSessionHandoffResult> => {
    const notSent = (): RemoteSessionHandoffResult => ({
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: '账号正在切换，消息没有发出。',
    });
    // 同一份账号记录覆盖整次调用：读来源之前记录，发送前与收到回执后各核对一次。
    let assertCurrent: () => void;
    let sender: RemoteSessionHandoffRequest['sender'];
    let captured: CapturedAgentRequest | undefined;
    let creation: RemoteSessionCreation | undefined;
    try {
      assertCurrent = deps.captureAccess();
      sender = await request.sender();
      if (request.create) creation = remoteSessionCreationSchema.parse(await request.create());
      if ('sessionId' in sender) captured = await deps.captureRequest?.(sender.sessionId, request.message, { sessionId: target.sessionId });
      assertCurrent();
    } catch {
      return notSent();
    }
    let response: InvokeResultPayload;
    let taskActionReceipt: string | undefined;
    let mutationStarted = false;
    const releaseReceipt = () => {
      if (taskActionReceipt) releaseRemoteTaskActionReceipt(taskActionReceipt);
    };
    const finishTransportFailure = (code: string, message: string, responseReceived = false) => {
      // The remote DB can overload while reading a receipt after its write.
      const actual = code === 'IPC_ERROR' ? encodedIpcCode(message) : code;
      const result = transportFailure(responseReceived && actual === 'BACKPRESSURE' ? 'UNKNOWN' : code, message);
      if (result.errorCode !== 'DELIVERY_UNKNOWN') releaseReceipt();
      return result;
    };
    const capabilityProbeFailure = (code: string, message: string) => {
      const failure = transportFailure(code, message);
      return creation && failure.errorCode === 'DELIVERY_UNKNOWN'
        ? { ok: false as const, errorCode: 'REMOTE_UNAVAILABLE' as const, message: 'Could not check the destination capability. No creation request was sent.' }
        : failure;
    };
    try {
      // Old Hosts cannot recheck queued authority. Probe before sending any content.
      const support = await deps.invoke(target.deviceId, DL_SESSION_HANDOFF_CHANNEL,
        [{ action: 'task-action-capability', sessionId: target.sessionId }], { preSend: assertCurrent });
      if (!support.ok) return capabilityProbeFailure(support.error.code, support.error.message);
      const capability = support.result as {
        taskActionVersion?: unknown; plainRequestBody?: unknown; ordinaryCreateVersion?: unknown;
        ordinaryCreatePluginEngine?: unknown; ordinaryCreateModelGroup?: unknown;
        ordinaryCreateAutoTitle?: unknown; pluginCaller?: unknown;
        ordinaryCreateBaseRef?: unknown; silentDelivery?: unknown;
      } | null;
      if (capability?.taskActionVersion !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'The other computer must support task-action authorization before a message can be sent.' };
      if (creation && capability.ordinaryCreateVersion !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support ordinary task creation. No task was created.' };
      if (creation && (creation.agentKind === 'acp' || creation.providerId !== undefined) && capability.ordinaryCreatePluginEngine !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support plugin-engine task creation. No task was created.' };
      if (creation?.modelGroup !== undefined && capability.ordinaryCreateModelGroup !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support custom routes / model_group for new tasks. No task was created.' };
      // An older destination would reject the unknown key or, worse, cut the worktree from its
      // default branch. Refuse before anything is created.
      if (creation?.baseRef !== undefined && capability.ordinaryCreateBaseRef !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support base_ref for new task worktrees. No task was created.' };
      if (request.silent === true && capability.silentDelivery !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Update the destination computer to support silent delivery (silent=true). No message was sent.' };
      if ('pluginId' in sender && capability.pluginCaller !== 1)
        return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'The other computer does not support Plugin callers; no message was sent.' };
      assertCurrent();
      // Older hosts verify the quoted 用户原话 / Agent补充 envelope; keep it for them unchanged.
      const delivered = capability.plainRequestBody === 1 || !captured?.legacy ? captured : { ...captured, ...captured.legacy };
      const body = delivered?.message ?? request.message;
      const source = delivered?.autoReviewUserText.request;
      // Bind the fallback to the same receipt as the create that older hosts will persist.
      if (creation && !creation.title?.trim() && 'sessionId' in sender && capability.ordinaryCreateAutoTitle !== 1) {
        creation = { ...creation, title: normalizeAutoTitle(request.message) };
      }
      taskActionReceipt = issueRemoteTaskActionReceipt({ ...target, ...('pluginId' in sender
        ? { senderPluginId: sender.pluginId } : { senderSessionId: sender.sessionId }), message: body,
        ...(creation ? { operation: creationOperation(creation) } : {}) }, assertCurrent);
      const wire: RemoteSessionHandoffRequest = {
        sessionId: target.sessionId,
        ...(creation ? { action: 'create' as const, create: creation } : {}),
        message: body,
        // A plain body sends only a checked hand-off; its provenance stays on this computer.
        ...(source && (source.plainBody ? source.delegatedText !== undefined : source.userText != null)
          ? { requestSource: source } : {}),
        sender,
        taskActionReceipt,
        ...(request.silent === true ? { silent: true } : {}),
      };
      mutationStarted = true;
      response = await deps.invoke(target.deviceId, DL_SESSION_HANDOFF_CHANNEL, [wire], {
        preSend: assertCurrent,
      });
      // Queued/unknown deliveries retain their receipt; completed or proven-unsent
      // attempts release it so offline retries cannot exhaust the live receipt cap.
      if (response.ok && (response.result as { ok?: boolean; wakeKind?: string } | null)?.ok === true
        && ['resumed', 'already-active'].includes((response.result as { wakeKind: string }).wakeKind)) releaseReceipt();
    } catch (error) {
      if (creation && !mutationStarted) {
        return error instanceof DeviceLinkError ? capabilityProbeFailure(error.code, error.message)
          : capabilityProbeFailure('IPC_ERROR', error instanceof Error ? error.message : '');
      }
      // inFlight = 请求帧已发出、只是回执丢了：对端可能已执行，不能报「没有发出」。
      if (error instanceof DeviceLinkError) {
        if (error.inFlight === false) releaseReceipt();
        return finishTransportFailure(error.inFlight ? 'UNKNOWN' : error.code, error.message);
      }
      // 发送前的本机拒绝（另一实例持有连接、本机关闭了对该设备的控制等）以 [CODE] 前缀抛出。
      return finishTransportFailure('IPC_ERROR', error instanceof Error ? error.message : '');
    }
    try {
      assertCurrent();
    } catch {
      // 请求已发出、账号随后切换：回执属于上一个账号，不读取也不返回其中的任务信息。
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
      // 其它错误（如目标电脑的内部错误）可能发生在消息已记入目标任务之后，不能说没有发出。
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
      !AGENT_KINDS.has(String(result.agentKind)) ||
      !(creation ? result.wakeKind === 'created' && result.targetSessionId === target.sessionId : WAKE_KINDS.has(String(result.wakeKind)))
    ) {
      return transportFailure('UNKNOWN', '');
    }
    return {
      ...(creation ? {
        targetSessionId: target.sessionId,
        projectDir: typeof result.projectDir === 'string' ? result.projectDir : null,
        workspaceKind: result.workspaceKind === 'project' ? 'project' as const : 'dialogue' as const,
        workingDir: typeof result.workingDir === 'string' ? result.workingDir : '',
        worktreePath: typeof result.worktreePath === 'string' ? result.worktreePath : null,
        ...(typeof result.worktreeBaseRef === 'string' && result.worktreeBaseRef
          ? { worktreeBaseRef: result.worktreeBaseRef.slice(0, 1024) } : {}),
        ...(typeof result.worktreeBaseStaleReason === 'string' && result.worktreeBaseStaleReason
          ? { worktreeBaseStaleReason: result.worktreeBaseStaleReason.slice(0, 200) } : {}),
        // Older destinations do not report the provider location: leave it unknown, never assume local.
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
      wakeKind: result.wakeKind as 'resumed' | 'already-active' | 'queued' | 'created',
      targetTitle: typeof result.targetTitle === 'string' ? result.targetTitle : null,
      targetLastUserSendAt:
        typeof result.targetLastUserSendAt === 'string' ? result.targetLastUserSendAt : null,
    };
  };
}
