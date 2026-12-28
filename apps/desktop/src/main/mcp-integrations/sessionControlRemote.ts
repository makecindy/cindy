import type { SessionContextWindowRequest, SessionContextWindowView } from '../maker-ipc/sessionContextWindowControl.js';
import {
  DeviceLinkError,
  DL_SESSION_HANDOFF_CHANNEL,
  type InvokeResultPayload,
} from '@cindy/device-link';
import type {
  AgentKind,
  Effort,
  EngineKind,
  PermissionMode,
} from '@cindy/maker-core';
import type {
  SessionQueueDeps,
  SessionRuntimeSnapshot,
} from '@cindy/mcps';
import type { CapturedAgentRequest } from '../maker-ipc/forwardedRequest.js';
import {
  assertRemoteTaskActionReceiptCurrent,
  confirmRemoteTaskActionReceiptAdmission,
  issueRemoteTaskActionReceipt,
  releaseRemoteTaskActionReceipt,
} from '../maker-ipc/remoteTaskActionReceipt.js';
import { TASK_ACTION_LEASE_VERSION } from '../maker-ipc/taskActionLease.js';
import {
  assertTaskActionCurrent,
  captureTaskActionSyncGuard,
} from '../maker-ipc/taskActionAuthorization.js';
import { LEGACY_TARGET_NEEDS_INBOUND_MESSAGE, readTaskMovedTo, type RemoteSessionHandoffRequest, type ReplyAccessBlock, type TaskMovedTo } from './sessionHandoffRemote.js';

export interface RemoteSessionControlDeps {
  captureAccess(): () => void;
  captureRequest?: (
    sessionId: string,
    supplement: string,
    target?: { sessionId?: string },
  ) => Promise<CapturedAgentRequest>;
  resolveSender(callerSessionId?: string): Promise<RemoteSessionHandoffRequest['sender']>;
  inboundAccessBlock?(deviceId: string): ReplyAccessBlock | null;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<InvokeResultPayload>;
}

type Failure<Code extends string = string> = {
  ok: false;
  errorCode: Code;
  message: string;
  data?: Record<string, unknown>;
  movedTo?: TaskMovedTo;
};

const READ_TARGET_REJECTIONS = new Set([
  'HOST_NOT_READY',
  'INVALID_ARGS',
  'TASK_ACTION_AUTHORIZATION_EXPIRED',
]);

export type RemoteSessionControlCapability = 'sessionControlContextWindow' | 'sessionControlModelGroupDetach';

const REMOTE_CAPABILITY_MESSAGES: Record<RemoteSessionControlCapability, string> = {
  sessionControlContextWindow: '目标电脑的版本不支持调整任务上下文窗口，请更新目标电脑。',
  sessionControlModelGroupDetach: '目标电脑的版本不支持远程退出任务的智能路由，请更新目标电脑。',
};

const WRITE_TARGET_REJECTIONS = new Set([
  'NOT_FOUND',
  'HOST_NOT_READY',
  'INVALID_ARGS',
  'CONFLICT',
  'ROUTE_UNAVAILABLE',
  'UNSUPPORTED_CAPABILITY',
  'PRECONDITION_FAILED',
  'SESSION_RUNNING',
  'COMPACT_FAILED',
  'RETRY_NOT_STARTED',
  'NO_ACTIVE_TURN',
  'INPUT_LOCKED',
  'DELIVERY_FAILED',
  'QUEUED_MESSAGE_NOT_FOUND',
  'MESSAGE_CONSUMING',
  'MESSAGE_HELD',
  'QUEUE_HELD_BOUNDARY',
  'NOT_AUTHORIZED',
  'TASK_ACTION_AUTHORIZATION_EXPIRED',
  'TASK_MOVED',
  'TASK_MOVING',
]);

function encodedIpcCode(message: string): string | null {
  return /(?:^|:\s*(?:Error:\s*)?)\[([A-Z0-9_]+)]/.exec(message)?.[1] ?? null;
}

function unknownWriteFailure(kind: 'steer' | 'mutation'): Failure<'DELIVERY_UNKNOWN' | 'REMOTE_RESULT_UNKNOWN'> {
  return kind === 'steer'
    ? {
        ok: false,
        errorCode: 'DELIVERY_UNKNOWN',
        message: '没有收到目标电脑的回执，插话可能已送达。重发前请先读取该任务的聊天记录或运行状态确认。',
      }
    : {
        ok: false,
        errorCode: 'REMOTE_RESULT_UNKNOWN',
        message: '未收到目标电脑的可信回执，操作可能已生效；请先查询目标任务状态或队列再决定是否重试。',
      };
}

function mapTransportFailure(
  code: string,
  message: string,
  options: { read?: boolean; beforeSend?: boolean; unknownKind?: 'steer' | 'mutation' },
): Failure {
  const actual = code === 'IPC_ERROR' ? (encodedIpcCode(message) ?? code) : code;
  switch (actual) {
    case 'CHANNEL_NOT_ALLOWED':
    case 'VERSION_MISMATCH':
    case 'UNSUPPORTED_CAPABILITY':
      return {
        ok: false,
        errorCode: 'REMOTE_UNSUPPORTED',
        message: '目标电脑的版本不支持跨电脑运行控制与队列管理，请更新目标电脑。',
      };
    case 'DEVICE_OFFLINE':
      return {
        ok: false,
        errorCode: 'REMOTE_DEVICE_OFFLINE',
        message: '目标电脑不在线。',
      };
    case 'ACCESS_REVOKED':
      return {
        ok: false,
        errorCode: 'REMOTE_ACCESS_REVOKED',
        message: '目标电脑已撤销远程控制授权。',
      };
    case 'PERMISSION_DENIED':
    case 'REMOTE_DISABLED':
    case 'DEVICE_LINK_CONTROL_DISABLED':
      return {
        ok: false,
        errorCode: 'REMOTE_DISABLED',
        message: '目标电脑未允许本机远程控制。',
      };
    case 'BACKPRESSURE':
      if (options.read || options.beforeSend) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNAVAILABLE',
          message: '发送队列拥塞，暂时无法连接目标电脑。',
        };
      }
      return unknownWriteFailure(options.unknownKind ?? 'mutation');
    case 'LINK_NOT_OPEN':
    case 'NOT_CONNECTED':
    case 'DEVICE_LINK_NOT_CONNECTED':
    case 'DEVICE_LINK_STANDBY':
    case 'DEVICE_UNRESPONSIVE':
      return {
        ok: false,
        errorCode: 'REMOTE_UNAVAILABLE',
        message: '暂时无法连接目标电脑。',
      };
    case 'INVALID_PARAMS':
      if (/Unknown handoff action/.test(message)) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑的版本不支持跨电脑运行控制与队列管理，请更新目标电脑。',
        };
      }
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: '目标电脑拒绝了该请求的参数。',
      };
    case 'NOT_FOUND':
      if (options.read) {
        return { ok: false, errorCode: 'NOT_FOUND', message: '目标电脑上找不到该任务。' };
      }
      return unknownWriteFailure(options.unknownKind ?? 'mutation');
    default:
      if (options.read || options.beforeSend) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNAVAILABLE',
          message: '暂时无法连接目标电脑或请求超时。',
        };
      }
      return unknownWriteFailure(options.unknownKind ?? 'mutation');
  }
}

function controlWireSender(
  sender: RemoteSessionHandoffRequest['sender'],
  keepGroupReplyUnavailable = false,
): RemoteSessionHandoffRequest['sender'] {
  if ('pluginId' in sender) return sender;
  const { sessionRole, groupReplyUnavailable, ...rest } = sender;
  return keepGroupReplyUnavailable && (sessionRole === 'group' || groupReplyUnavailable === true)
    ? { ...rest, groupReplyUnavailable: true as const }
    : rest;
}

export function createRemoteSessionControl(deps: RemoteSessionControlDeps) {
  const resolveWireSender = async (callerSessionId?: string, keepGroupReplyUnavailable = false) =>
    controlWireSender(await deps.resolveSender(callerSessionId), keepGroupReplyUnavailable);

  async function probeCapability(
    deviceId: string,
    sessionId: string,
    assertCurrent: () => void,
    options: {
      assertActionSync?: () => void;
      requireTaskAction?: boolean;
      requirePluginCaller?: boolean;
      requireSessionControlModelGroup?: boolean;
      requireCapabilities?: readonly RemoteSessionControlCapability[];
      read?: boolean;
    } = {},
  ): Promise<{ ok: true; plainRequestBody: boolean; taskActionLease: boolean } | Failure> {
    let actionExpiredBeforeSend = false;
    try {
      const support = await deps.invoke(
        deviceId,
        DL_SESSION_HANDOFF_CHANNEL,
        [{ action: 'task-action-capability', sessionId }],
        {
          preSend: () => {
            assertCurrent();
            try {
              options.assertActionSync?.();
            } catch (error) {
              actionExpiredBeforeSend = true;
              throw error;
            }
          },
        },
      );
      assertCurrent();
      if (!support.ok) {
        return mapTransportFailure(support.error.code, support.error.message, {
          read: options.read,
          beforeSend: true,
        });
      }
      const capability = support.result as {
        sessionControlVersion?: unknown;
        sessionControlModelGroup?: unknown;
        taskActionVersion?: unknown;
        taskActionLease?: unknown;
        plainRequestBody?: unknown;
        pluginCaller?: unknown;
      } | null;
      if (capability?.sessionControlVersion !== 1) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑的版本不支持跨电脑运行控制与队列管理，请更新目标电脑。',
        };
      }
      if (options.requireSessionControlModelGroup && capability.sessionControlModelGroup !== 1) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑的版本不支持通过自定义路由 / 模型组切换运行设置，请更新目标电脑。',
        };
      }
      for (const name of options.requireCapabilities ?? []) {
        if ((capability as Record<string, unknown>)[name] !== 1) {
          return {
            ok: false,
            errorCode: 'REMOTE_UNSUPPORTED',
            message: REMOTE_CAPABILITY_MESSAGES[name],
          };
        }
      }
      if (options.requireTaskAction && capability.taskActionVersion !== 1) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑的版本不支持跨电脑任务行动授权，请更新目标电脑。',
        };
      }
      if (options.requirePluginCaller && capability.pluginCaller !== 1) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑不支持插件身份发起跨电脑控制，请更新目标电脑。',
        };
      }
      return {
        ok: true,
        plainRequestBody: capability.plainRequestBody === 1,
        taskActionLease: capability.taskActionLease === TASK_ACTION_LEASE_VERSION,
      };
    } catch (error) {
      if (actionExpiredBeforeSend) {
        return {
          ok: false,
          errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
          message: '当前任务操作授权已失效，操作未发出。',
        };
      }
      try {
        assertCurrent();
      } catch {
        return { ok: false, errorCode: 'HOST_NOT_READY', message: '账号正在切换，操作未发出。' };
      }
      if (error instanceof DeviceLinkError) {
        return mapTransportFailure(error.code, error.message, {
          read: options.read,
          beforeSend: true,
        });
      }
      return mapTransportFailure('IPC_ERROR', error instanceof Error ? error.message : '', {
        read: options.read,
        beforeSend: true,
      });
    }
  }

  async function invokeRead<T>(
    deviceId: string,
    sessionId: string,
    payload: Record<string, unknown>,
    validateResult: (result: Record<string, unknown>) => T | null,
    requireCapabilities?: readonly RemoteSessionControlCapability[],
  ): Promise<T | Failure> {
    let assertCurrent: () => void;
    try {
      assertCurrent = deps.captureAccess();
    } catch {
      return { ok: false, errorCode: 'HOST_NOT_READY', message: '账号正在切换，请稍后重试。' };
    }
    const probe = await probeCapability(deviceId, sessionId, assertCurrent, { read: true, requireCapabilities });
    if (!probe.ok) return probe;
    let response: InvokeResultPayload;
    try {
      response = await deps.invoke(deviceId, DL_SESSION_HANDOFF_CHANNEL, [payload], {
        preSend: assertCurrent,
      });
    } catch (error) {
      try {
        assertCurrent();
      } catch {
        return { ok: false, errorCode: 'HOST_NOT_READY', message: '账号已切换，读取已中止。' };
      }
      if (error instanceof DeviceLinkError) {
        return mapTransportFailure(error.code, error.message, { read: true, beforeSend: error.inFlight === false });
      }
      return mapTransportFailure('IPC_ERROR', error instanceof Error ? error.message : '', { read: true });
    }
    try {
      assertCurrent();
    } catch {
      return { ok: false, errorCode: 'HOST_NOT_READY', message: '账号已切换，读取结果已丢弃。' };
    }
    if (!response.ok) return mapTransportFailure(response.error.code, response.error.message, { read: true });
    const raw = response.result as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errorCode: 'REMOTE_UNAVAILABLE', message: '目标电脑返回了无法识别的响应格式。' };
    }
    if (raw.ok === false) {
      if (raw.errorCode === 'NOT_FOUND') return mapTransportFailure('NOT_FOUND', '', { read: true });
      if (raw.errorCode === 'UNSUPPORTED_CAPABILITY') {
        return { ok: false, errorCode: raw.errorCode, message: '目标电脑不支持此查询。' };
      }
      if (typeof raw.errorCode === 'string' && READ_TARGET_REJECTIONS.has(raw.errorCode)) {
        return {
          ok: false,
          errorCode: raw.errorCode,
          message: typeof raw.message === 'string' ? raw.message.slice(0, 500) : '目标电脑拒绝了查询请求。',
        };
      }
      return { ok: false, errorCode: 'REMOTE_UNAVAILABLE', message: '目标电脑未能完成本次查询。' };
    }
    const parsed = validateResult(raw);
    return parsed ?? { ok: false, errorCode: 'REMOTE_UNAVAILABLE', message: '目标电脑返回了不完整的响应。' };
  }

  async function invokeWrite<T>(params: {
    deviceId: string;
    sessionId: string;
    unknownKind?: 'steer' | 'mutation';
    requirePluginCaller?: boolean;
    requireTaskAction?: boolean;
    requireSessionControlModelGroup?: boolean;
    requireCapabilities?: readonly RemoteSessionControlCapability[];
    allowPartialInternalData?: boolean;
    buildPayload(plainRequestBody: boolean, assertCurrent: () => void, lease: boolean): Promise<
      | { ok: true; wire: Record<string, unknown>; receiptId?: string; releaseOnSuccess?: boolean }
      | Failure
    >;
    validateResult(result: Record<string, unknown>): T | null;
  }): Promise<T | Failure> {
    const unknownKind = params.unknownKind ?? 'mutation';
    let assertCurrent: () => void;
    try {
      assertCurrent = deps.captureAccess();
      await assertTaskActionCurrent();
      assertCurrent();
    } catch (error) {
      if (error instanceof Error && error.message === 'TASK_ACTION_AUTHORIZATION_EXPIRED') {
        return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: '当前任务操作授权已失效，操作未发出。' };
      }
      return { ok: false, errorCode: 'HOST_NOT_READY', message: '账号正在切换，操作未发出。' };
    }
    const assertActionSync = captureTaskActionSyncGuard();
    const probe = await probeCapability(params.deviceId, params.sessionId, assertCurrent, {
      assertActionSync,
      requireTaskAction: params.requireTaskAction,
      requirePluginCaller: params.requirePluginCaller,
      requireSessionControlModelGroup: params.requireSessionControlModelGroup,
      requireCapabilities: params.requireCapabilities,
    });
    if (!probe.ok) return probe;
    if (params.requireTaskAction && !probe.taskActionLease && deps.inboundAccessBlock?.(params.deviceId)) {
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: LEGACY_TARGET_NEEDS_INBOUND_MESSAGE };
    }

    try {
      await assertTaskActionCurrent();
      assertCurrent();
    } catch {
      return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: '当前任务操作授权已失效，操作未发出。' };
    }

    const built = await params.buildPayload(probe.plainRequestBody, assertCurrent, probe.taskActionLease);
    if (!built.ok) return built;
    const receiptId = built.receiptId;
    const releaseReceipt = () => {
      if (receiptId) releaseRemoteTaskActionReceipt(receiptId);
    };
    if (receiptId && probe.taskActionLease) {
      try {
        await assertRemoteTaskActionReceiptCurrent(receiptId);
      } catch {
        releaseReceipt();
        return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', message: '当前任务操作授权已失效，操作未发出。' };
      }
    }

    let response: InvokeResultPayload;
    let accessAbortedBeforeSend = false;
    let actionExpiredBeforeSend = false;
    try {
      response = await deps.invoke(params.deviceId, DL_SESSION_HANDOFF_CHANNEL, [built.wire], {
        preSend: () => {
          try {
            assertCurrent();
          } catch (error) {
            accessAbortedBeforeSend = true;
            throw error;
          }
          try {
            assertActionSync?.();
          } catch (error) {
            actionExpiredBeforeSend = true;
            throw error;
          }
        },
      });
    } catch (error) {
      if (actionExpiredBeforeSend) {
        releaseReceipt();
        return {
          ok: false,
          errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
          message: '当前任务操作授权已失效，操作未发出。',
        };
      }
      if (accessAbortedBeforeSend) {
        releaseReceipt();
        return {
          ok: false,
          errorCode: 'HOST_NOT_READY',
          message: '账号正在切换，操作未发出。',
        };
      }
      if (error instanceof DeviceLinkError) {
        if (error.inFlight === false) releaseReceipt();
        return mapTransportFailure(error.inFlight ? 'UNKNOWN' : error.code, error.message, {
          beforeSend: error.inFlight === false,
          unknownKind,
        });
      }
      const failure = mapTransportFailure('IPC_ERROR', error instanceof Error ? error.message : '', {
        unknownKind,
      });
      if (failure.errorCode !== 'REMOTE_RESULT_UNKNOWN' && failure.errorCode !== 'DELIVERY_UNKNOWN') {
        releaseReceipt();
      }
      return failure;
    }

    try {
      assertCurrent();
    } catch {
      return unknownWriteFailure(unknownKind);
    }

    if (!response.ok) {
      const actual = response.error.code === 'IPC_ERROR'
        ? (encodedIpcCode(response.error.message) ?? response.error.code)
        : response.error.code;
      const failure = mapTransportFailure(
        actual === 'BACKPRESSURE' ? 'UNKNOWN' : response.error.code,
        response.error.message,
        { unknownKind },
      );
      if (failure.errorCode !== 'REMOTE_RESULT_UNKNOWN' && failure.errorCode !== 'DELIVERY_UNKNOWN') {
        releaseReceipt();
      }
      return failure;
    }

    const raw = response.result as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return unknownWriteFailure(unknownKind);
    }
    if (raw.ok === false) {
      if (
        params.allowPartialInternalData
        && raw.errorCode === 'INTERNAL'
        && raw.data
        && typeof raw.data === 'object'
        && !Array.isArray(raw.data)
      ) {
        releaseReceipt();
        return {
          ok: false,
          errorCode: 'INTERNAL',
          message: typeof raw.message === 'string' ? raw.message.slice(0, 500) : '部分运行时修改未完成，请重读状态。',
          data: raw.data as Record<string, unknown>,
        };
      }
      if (typeof raw.errorCode === 'string' && WRITE_TARGET_REJECTIONS.has(raw.errorCode)) {
        releaseReceipt();
        const movedTo = raw.errorCode === 'TASK_MOVED' ? readTaskMovedTo(raw.movedTo) : undefined;
        return {
          ok: false,
          errorCode: raw.errorCode,
          message: typeof raw.message === 'string' ? raw.message.slice(0, 500) : '目标电脑拒绝了该操作。',
          ...(raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
            ? { data: raw.data as Record<string, unknown> }
            : {}),
          ...(movedTo ? { movedTo } : {}),
        };
      }
      return unknownWriteFailure(unknownKind);
    }

    const parsed = params.validateResult(raw);
    if (!parsed) return unknownWriteFailure(unknownKind);
    if (built.releaseOnSuccess) releaseReceipt();
    else if (receiptId) confirmRemoteTaskActionReceiptAdmission(receiptId);
    return parsed;
  }

  return {
    getSessionRuntime(deviceId: string, sessionId: string) {
      return invokeRead<{ ok: true; runtime: SessionRuntimeSnapshot<EngineKind> }>(
        deviceId,
        sessionId,
        { action: 'get-runtime', sessionId },
        (raw) =>
          raw.ok === true && raw.runtime && typeof raw.runtime === 'object' && !Array.isArray(raw.runtime)
            ? { ok: true, runtime: raw.runtime as SessionRuntimeSnapshot<EngineKind> }
            : null,
      );
    },

    listSessionQueue(deviceId: string, sessionId: string) {
      type QueueResult = Extract<Awaited<ReturnType<SessionQueueDeps['listSessionQueue']>>, { ok: true }>;
      return invokeRead<QueueResult>(
        deviceId,
        sessionId,
        { action: 'list-queue', sessionId },
        (raw) => {
          if (raw.ok !== true || !Array.isArray(raw.messages)) return null;
          const result: QueueResult = { ok: true, messages: raw.messages };
          if (raw.autoSteerManaged === true) result.autoSteerManaged = true;
          const stall = raw.queueStall;
          if (stall && typeof stall === 'object' && 'queuedMessageId' in stall && 'reason' in stall
            && typeof stall.queuedMessageId === 'string'
            && (stall.reason === 'dispatch_blocked' || stall.reason === 'delivery_unknown' || stall.reason === 'retry_required')) {
            const index = result.messages.findIndex(
              (entry) => entry?.queuedMessageId === stall.queuedMessageId && entry?.held !== true,
            );
            if (index >= 0 && result.messages.slice(0, index).every((entry) => entry?.held === true || entry?.source === 'orca')) {
              result.queueStall = { queuedMessageId: stall.queuedMessageId, reason: stall.reason };
            }
          }
          return result;
        },
      );
    },

    setSessionRuntime(params: {
      deviceId: string;
      sessionId: string;
      expectedGeneration?: number;
      patch: {
        harness?: EngineKind;
        agentDeviceId?: string | null;
        model?: string;
        modelGroup?: string | null;
        providerId?: string | null;
        effort?: Effort;
        fastMode?: boolean | 'ultrafast';
        permissionMode?: PermissionMode;
      };
    }) {
      return invokeWrite<{
        ok: true;
        status: 'applied' | 'deferred';
        effectiveBoundary?: 'next_send';
        generation: number;
        effectiveProfile: NonNullable<SessionRuntimeSnapshot<EngineKind>['effectiveProfile']>;
        pendingMutation: SessionRuntimeSnapshot<EngineKind>['pendingMutation'];
        permissionMode?: PermissionMode;
        modelGroup?: string;
        detached?: boolean;
      }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        requireSessionControlModelGroup: Boolean(params.patch.modelGroup),
        ...(params.patch.modelGroup === null ? { requireCapabilities: ['sessionControlModelGroupDetach'] as const } : {}),
        allowPartialInternalData: true,
        buildPayload: async () => ({
          ok: true,
          wire: {
            action: 'set-runtime',
            sessionId: params.sessionId,
            ...(params.expectedGeneration !== undefined ? { expectedGeneration: params.expectedGeneration } : {}),
            patch: params.patch,
          },
        }),
        validateResult: (raw) =>
          raw.ok === true
          && (raw.status === 'applied' || raw.status === 'deferred')
          && typeof raw.generation === 'number'
          && raw.effectiveProfile
          && typeof raw.effectiveProfile === 'object'
          && !Array.isArray(raw.effectiveProfile)
            ? {
                ok: true,
                status: raw.status,
                ...(raw.effectiveBoundary === 'next_send' ? { effectiveBoundary: 'next_send' as const } : {}),
                generation: raw.generation,
                effectiveProfile: raw.effectiveProfile as NonNullable<SessionRuntimeSnapshot<EngineKind>['effectiveProfile']>,
                pendingMutation: (raw.pendingMutation ?? null) as SessionRuntimeSnapshot<EngineKind>['pendingMutation'],
                ...(typeof raw.permissionMode === 'string'
                  ? { permissionMode: raw.permissionMode as PermissionMode }
                  : {}),
                ...(typeof raw.modelGroup === 'string' && raw.modelGroup
                  ? { modelGroup: raw.modelGroup }
                  : {}),
                ...(typeof raw.detached === 'boolean' ? { detached: raw.detached } : {}),
              }
            : null,
      });
    },

    getSessionContextWindow(deviceId: string, sessionId: string) {
      return invokeRead<{ ok: true; contextWindow: SessionContextWindowView }>(
        deviceId,
        sessionId,
        { action: 'get-context-window', sessionId },
        (raw) => {
          const contextWindow = parseRemoteContextWindowView(raw.contextWindow);
          return raw.ok === true && contextWindow ? { ok: true, contextWindow } : null;
        },
        ['sessionControlContextWindow'],
      );
    },

    setSessionContextWindow(params: { deviceId: string; sessionId: string; window: SessionContextWindowRequest }) {
      return invokeWrite<{ ok: true; changed: boolean; effectiveBoundary: 'next_send'; contextWindow: SessionContextWindowView }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        requireCapabilities: ['sessionControlContextWindow'],
        buildPayload: async () => ({
          ok: true,
          wire: { action: 'set-context-window', sessionId: params.sessionId, window: params.window },
        }),
        validateResult: (raw) => {
          const contextWindow = parseRemoteContextWindowView(raw.contextWindow);
          return raw.ok === true && typeof raw.changed === 'boolean' && contextWindow
            ? { ok: true, changed: raw.changed, effectiveBoundary: 'next_send', contextWindow }
            : null;
        },
      });
    },

    stopSessionTurn(deviceId: string, sessionId: string) {
      return invokeWrite<{
        ok: true;
        status: 'no-active-turn' | 'waiting-for-safe-point' | 'requested' | 'unconfirmed';
        turnGeneration?: number;
        reason?: string;
      }>({
        deviceId,
        sessionId,
        buildPayload: async () => ({
          ok: true,
          wire: { action: 'stop-turn', sessionId },
        }),
        validateResult: (raw) =>
          raw.ok === true
          && ['no-active-turn', 'waiting-for-safe-point', 'requested', 'unconfirmed'].includes(String(raw.status))
            ? {
                ok: true,
                status: raw.status as 'no-active-turn' | 'waiting-for-safe-point' | 'requested' | 'unconfirmed',
                ...(typeof raw.turnGeneration === 'number' ? { turnGeneration: raw.turnGeneration } : {}),
                ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
              }
            : null,
      });
    },

    async controlSession(params: {
      deviceId: string;
      sessionId: string;
      callerSessionId?: string;
      action: 'pause' | 'resume' | 'retry' | 'compact';
      instructions?: string;
    }) {
      let sender: RemoteSessionHandoffRequest['sender'] | undefined;
      if (!params.callerSessionId) {
        try {
          sender = await resolveWireSender(undefined);
        } catch {
          sender = undefined;
        }
      }
      const isPlugin = !!sender && 'pluginId' in sender;
      return invokeWrite<{ ok: true; result: unknown }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        requirePluginCaller: isPlugin,
        buildPayload: async () => ({
          ok: true,
          wire: {
            action: 'control-session',
            sessionId: params.sessionId,
            control: {
              action: params.action,
              ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
            },
            ...(isPlugin ? { sender } : {}),
          },
        }),
        validateResult: (raw) => (raw.ok === true && 'result' in raw ? { ok: true, result: raw.result } : null),
      });
    },

    async steerSession(params: {
      deviceId: string;
      sessionId: string;
      callerSessionId?: string;
      message: string;
    }) {
      let sender: RemoteSessionHandoffRequest['sender'];
      try {
        sender = await resolveWireSender(params.callerSessionId, true);
      } catch {
        return { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: '无法确定当前调用方身份，插话未发出。' };
      }
      const isPlugin = 'pluginId' in sender;
      const senderSessionId = 'pluginId' in sender ? undefined : sender.sessionId;
      const senderActor = 'pluginId' in sender
        ? { senderPluginId: sender.pluginId }
        : { senderSessionId: sender.sessionId };
      return invokeWrite<{ ok: true; queuedMessageId: string }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        unknownKind: 'steer',
        requireTaskAction: true,
        requirePluginCaller: isPlugin,
        buildPayload: async (plainRequestBody, assertCurrent, lease) => {
          let captured: CapturedAgentRequest | undefined;
          if (senderSessionId && deps.captureRequest) {
            try {
              captured = await deps.captureRequest(senderSessionId, params.message, { sessionId: params.sessionId });
              assertCurrent();
            } catch {
              return { ok: false, errorCode: 'HOST_NOT_READY', message: '账号正在切换，插话未发出。' };
            }
          }
          const delivered = plainRequestBody || !captured?.legacy ? captured : { ...captured, ...captured.legacy };
          const body = delivered?.message ?? params.message;
          const source = delivered?.autoReviewUserText.request;
          let receiptId: string;
          try {
            receiptId = issueRemoteTaskActionReceipt(
              {
                deviceId: params.deviceId,
                sessionId: params.sessionId,
                ...senderActor,
                message: body,
                operation: 'steer',
              },
              assertCurrent,
              { lease },
            );
          } catch {
            return { ok: false, errorCode: 'HOST_NOT_READY', message: '跨电脑任务操作回执已满，请稍后重试。' };
          }
          const replyUnavailable = !isPlugin && deps.inboundAccessBlock?.(params.deviceId);
          return {
            ok: true,
            receiptId,
            releaseOnSuccess: true,
            wire: {
              action: 'steer',
              sessionId: params.sessionId,
              message: body,
              ...(source && (source.plainBody ? source.delegatedText !== undefined : source.userText != null)
                ? { requestSource: source }
                : {}),
              sender: replyUnavailable ? { ...sender, replyUnavailable: true } : sender,
              taskActionReceipt: receiptId,
              ...(lease ? { taskActionLease: TASK_ACTION_LEASE_VERSION } : {}),
            },
          };
        },
        validateResult: (raw) =>
          raw.ok === true && typeof raw.queuedMessageId === 'string'
            ? { ok: true, queuedMessageId: raw.queuedMessageId }
            : null,
      });
    },

    async updateQueuedMessage(params: {
      deviceId: string;
      sessionId: string;
      callerSessionId?: string;
      queuedMessageId: string;
      message: string;
    }) {
      let sender: RemoteSessionHandoffRequest['sender'];
      try {
        sender = await resolveWireSender(params.callerSessionId);
      } catch {
        return { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: '无法确定当前调用方身份，队列消息未修改。' };
      }
      const isPlugin = 'pluginId' in sender;
      const senderSessionId = 'pluginId' in sender ? undefined : sender.sessionId;
      const senderActor = 'pluginId' in sender
        ? { senderPluginId: sender.pluginId }
        : { senderSessionId: sender.sessionId };
      return invokeWrite<{ ok: true; queuedMessageId: string }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        requireTaskAction: true,
        requirePluginCaller: isPlugin,
        buildPayload: async (plainRequestBody, assertCurrent, lease) => {
          let captured: CapturedAgentRequest | undefined;
          if (senderSessionId && deps.captureRequest) {
            try {
              captured = await deps.captureRequest(senderSessionId, params.message, { sessionId: params.sessionId });
              assertCurrent();
            } catch {
              return { ok: false, errorCode: 'HOST_NOT_READY', message: '账号正在切换，队列消息未修改。' };
            }
          }
          const delivered = plainRequestBody || !captured?.legacy ? captured : { ...captured, ...captured.legacy };
          const body = delivered?.message ?? params.message;
          const source = delivered?.autoReviewUserText.request;
          let receiptId: string;
          try {
            receiptId = issueRemoteTaskActionReceipt(
              {
                deviceId: params.deviceId,
                sessionId: params.sessionId,
                ...senderActor,
                message: body,
                operation: `queue-update:${params.queuedMessageId}`,
              },
              assertCurrent,
              { lease },
            );
          } catch {
            return { ok: false, errorCode: 'HOST_NOT_READY', message: '跨电脑任务操作回执已满，请稍后重试。' };
          }
          return {
            ok: true,
            receiptId,
            releaseOnSuccess: false,
            wire: {
              action: 'queue-update',
              sessionId: params.sessionId,
              queuedMessageId: params.queuedMessageId,
              message: body,
              ...(source && (source.plainBody ? source.delegatedText !== undefined : source.userText != null)
                ? { requestSource: source }
                : {}),
              sender: lease && !isPlugin && deps.inboundAccessBlock
                ? { ...sender, replyUnavailable: Boolean(deps.inboundAccessBlock(params.deviceId)) }
                : sender,
              taskActionReceipt: receiptId,
              ...(lease ? { taskActionLease: TASK_ACTION_LEASE_VERSION } : {}),
            },
          };
        },
        validateResult: (raw) =>
          raw.ok === true && typeof raw.queuedMessageId === 'string'
            ? { ok: true, queuedMessageId: raw.queuedMessageId }
            : null,
      });
    },

    async cancelQueuedMessage(params: {
      deviceId: string;
      sessionId: string;
      callerSessionId?: string;
      queuedMessageId: string;
    }) {
      let sender: RemoteSessionHandoffRequest['sender'];
      try {
        sender = await resolveWireSender(params.callerSessionId);
      } catch {
        return { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: '无法确定当前调用方身份，队列消息未撤回。' };
      }
      return invokeWrite<{ ok: true; queuedMessageId: string }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        requirePluginCaller: 'pluginId' in sender,
        buildPayload: async () => ({
          ok: true,
          wire: {
            action: 'queue-cancel',
            sessionId: params.sessionId,
            queuedMessageId: params.queuedMessageId,
            sender,
          },
        }),
        validateResult: (raw) =>
          raw.ok === true && typeof raw.queuedMessageId === 'string'
            ? { ok: true, queuedMessageId: raw.queuedMessageId }
            : null,
      });
    },

    async steerQueuedMessage(params: {
      deviceId: string;
      sessionId: string;
      callerSessionId?: string;
      queuedMessageId: string;
    }) {
      let sender: RemoteSessionHandoffRequest['sender'];
      try {
        sender = await resolveWireSender(params.callerSessionId);
      } catch {
        return { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: '无法确定当前调用方身份，排队消息未转插话。' };
      }
      return invokeWrite<{
        ok: true;
        queuedMessageId: string;
        delivery: 'steered' | 'queued';
        reason?: 'NO_ACTIVE_TURN' | 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN';
      }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        requirePluginCaller: 'pluginId' in sender,
        buildPayload: async () => ({
          ok: true,
          wire: {
            action: 'queue-steer',
            sessionId: params.sessionId,
            queuedMessageId: params.queuedMessageId,
            sender,
          },
        }),
        validateResult: (raw) =>
          raw.ok === true
          && typeof raw.queuedMessageId === 'string'
          && (raw.delivery === 'steered' || raw.delivery === 'queued')
            ? {
                ok: true,
                queuedMessageId: raw.queuedMessageId,
                delivery: raw.delivery,
                ...(typeof raw.reason === 'string'
                  ? { reason: raw.reason as 'NO_ACTIVE_TURN' | 'STEER_UNSUPPORTED' | 'INPUT_BOUNDARY_BUSY' | 'STEER_UNCERTAIN' }
                  : {}),
              }
            : null,
      });
    },

    async moveQueuedMessage(params: {
      deviceId: string;
      sessionId: string;
      callerSessionId?: string;
      queuedMessageId: string;
      position: number;
    }) {
      let sender: RemoteSessionHandoffRequest['sender'];
      try {
        sender = await resolveWireSender(params.callerSessionId);
      } catch {
        return { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: '无法确定当前调用方身份，队列顺序未调整。' };
      }
      return invokeWrite<{ ok: true; queuedMessageId: string; position: number }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        requirePluginCaller: 'pluginId' in sender,
        buildPayload: async () => ({
          ok: true,
          wire: {
            action: 'queue-move',
            sessionId: params.sessionId,
            queuedMessageId: params.queuedMessageId,
            position: params.position,
            sender,
          },
        }),
        validateResult: (raw) =>
          raw.ok === true && typeof raw.queuedMessageId === 'string' && typeof raw.position === 'number'
            ? { ok: true, queuedMessageId: raw.queuedMessageId, position: raw.position }
            : null,
      });
    },
    async holdQueuedMessage(params: {
      deviceId: string;
      sessionId: string;
      callerSessionId?: string;
      queuedMessageId: string;
    }) {
      let sender: RemoteSessionHandoffRequest['sender'];
      try {
        sender = await resolveWireSender(params.callerSessionId);
      } catch {
        return { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: '无法确定当前调用方身份，停点未设置。' };
      }
      return invokeWrite<{ ok: true; queuedMessageId: string }>({
        deviceId: params.deviceId,
        sessionId: params.sessionId,
        requirePluginCaller: 'pluginId' in sender,
        buildPayload: async () => ({
          ok: true,
          wire: {
            action: 'queue-hold',
            sessionId: params.sessionId,
            queuedMessageId: params.queuedMessageId,
            sender,
          },
        }),
        validateResult: (raw) =>
          raw.ok === true && typeof raw.queuedMessageId === 'string'
            ? { ok: true as const, queuedMessageId: raw.queuedMessageId }
            : null,
      });
    },
  };
}

export function parseRemoteContextWindowView(value: unknown): SessionContextWindowView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const tokens = (input: unknown): number | null =>
    typeof input === 'number' && Number.isFinite(input) && input > 0 ? Math.round(input) : null;
  if (typeof raw.harness !== 'string' || typeof raw.model !== 'string' || typeof raw.available !== 'boolean') return null;
  const options: SessionContextWindowView['options'] = Array.isArray(raw.options) ? raw.options.flatMap((option): SessionContextWindowView['options'] => {
    if (!option || typeof option !== 'object') return [];
    const entry = option as Record<string, unknown>;
    const value = tokens(entry.tokens);
    const kind = entry.kind === 'default' || entry.kind === 'percent' || entry.kind === 'current' ? entry.kind : null;
    if (value === null || kind === null) return [];
    return [{ tokens: value, kind, percent: typeof entry.percent === 'number' && Number.isFinite(entry.percent) ? entry.percent : null }];
  }).slice(0, 16) : [];
  return {
    harness: raw.harness as SessionContextWindowView['harness'],
    model: raw.model.slice(0, 256),
    providerId: typeof raw.providerId === 'string' ? raw.providerId.slice(0, 256) : null,
    available: raw.available,
    currentWindow: tokens(raw.currentWindow),
    defaultWindow: tokens(raw.defaultWindow),
    maxWindow: tokens(raw.maxWindow),
    customized: raw.customized === true,
    budget: tokens(raw.budget),
    modelLimit: tokens(raw.modelLimit),
    options,
    compactionPercent: typeof raw.compactionPercent === 'number' && Number.isFinite(raw.compactionPercent) ? raw.compactionPercent : null,
  };
}
