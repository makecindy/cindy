import { visibleSessionQueueBlock, type SessionQueueBlock } from '@cindy/maker-shared/queue';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import type { AgentKind, Effort, EngineKind, PermissionMode } from '@cindy/maker-core';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';
import { failedDelivery, movedFields, type TaskMovedReceipt } from './_taskMoved.js';
import { LOCAL_AGENT_DEVICE, resolveProviderDevicePatch } from './create_worker.js';

export type RemoteSessionControlErrorCode =
  | 'REMOTE_UNSUPPORTED'
  | 'REMOTE_DEVICE_OFFLINE'
  | 'REMOTE_DISABLED'
  | 'REMOTE_ACCESS_REVOKED'
  | 'REMOTE_UNAVAILABLE'
  | 'REMOTE_RESULT_UNKNOWN'
  | 'DELIVERY_UNKNOWN'
  | 'TASK_ACTION_AUTHORIZATION_EXPIRED';

export type SessionQueueControlErrorCode =
  | 'NOT_FOUND'
  | 'QUEUED_MESSAGE_NOT_FOUND'
  | 'MESSAGE_CONSUMING'
  | 'MESSAGE_HELD'
  | 'QUEUE_HELD_BOUNDARY'
  | 'NOT_AUTHORIZED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'INVALID_ARGS'
  | RemoteSessionControlErrorCode;

export type SessionQueueSteerReason =
  | 'NO_ACTIVE_TURN'
  | 'STEER_UNSUPPORTED'
  | 'INPUT_BOUNDARY_BUSY'
  | 'STEER_UNCERTAIN';

export type SessionSteerErrorCode =
  | 'NOT_FOUND'
  | 'NO_ACTIVE_TURN'
  | 'UNSUPPORTED_CAPABILITY'
  | 'INPUT_LOCKED'
  | 'DELIVERY_FAILED'
  | 'INVALID_ARGS'
  | 'TASK_MOVED'
  | 'TASK_MOVING'
  | RemoteSessionControlErrorCode;

export type SessionStopErrorCode = 'NOT_FOUND' | 'UNSUPPORTED_CAPABILITY' | 'INVALID_ARGS' | RemoteSessionControlErrorCode;

export interface SessionRuntimeProfile<Kind extends EngineKind = AgentKind> {
  agentDeviceId?: string | null;
  agentKind: Kind;
  model: string;
  providerId: string | null;
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
}

export type SessionRuntimeRouteChangeActor =
  | 'user'
  | 'agent'
  | 'fallback'
  | 'model-group'
  | 'provider-group'
  | 'config-sync'
  | 'scheduler'
  | 'unknown';

export interface SessionRuntimeRouteEndpoint {
  agentKind: EngineKind;
  model: string | null;
  providerId: string | null;
  agentDeviceId: string | null;
}

export interface SessionRuntimeRouteChange {
  at: string;
  by: SessionRuntimeRouteChangeActor;
  reason: string | null;
  from: SessionRuntimeRouteEndpoint;
  to: SessionRuntimeRouteEndpoint;
}

export interface SessionRuntimeRouteSource {
  kind: 'local' | 'device' | 'share';
  providerDeviceId: string;
  providerDeviceName: string | null;
  accountId?: string | null;
  managedBy?: 'model-group' | 'provider-group' | null;
  modelGroup?: { id: string; name: string } | null;
}

export interface SessionRuntimeSnapshot<Kind extends EngineKind = AgentKind> extends SessionActivitySnapshot {
  queueBlock?: SessionQueueBlock;
  localAppToolPolicy?: 'native' | 'client-only';
  permissionMode?: PermissionMode;
  readonly contextTokens?: number;
  runtimeGeneration?: number;
  baselineProfile?: SessionRuntimeProfile<Kind>;
  effectiveProfile?: SessionRuntimeProfile<Kind>;
  pendingMutation?: {
    generation: number;
    source: 'agent' | 'fallback' | 'user';
    profile: SessionRuntimeProfile<Kind>;
  } | null;
  fallbackEnabled?: boolean;
  routeSource?: SessionRuntimeRouteSource;
  lastRouteChange?: SessionRuntimeRouteChange | null;
}

export interface SessionContextWindowSnapshot {
  harness: string;
  model: string;
  providerId: string | null;
  available: boolean;
  currentWindow: number | null;
  defaultWindow: number | null;
  maxWindow: number | null;
  customized: boolean;
  budget: number | null;
  modelLimit: number | null;
  options: { tokens: number; kind: 'default' | 'percent' | 'current'; percent: number | null }[];
  compactionPercent: number | null;
}

export type SessionContextWindowRequest = number | 'default' | 'max';

export interface SessionControlDeps {
  crossDeviceAvailable?: boolean;
  getSessionContext: () => LiziMcpSessionContext;
  getSessionContextWindow?(params: {
    callerSessionId?: string;
    targetSessionId: string;
  }): Promise<ControlResult<{ contextWindow: SessionContextWindowSnapshot }, 'NOT_FOUND' | 'INVALID_ARGS' | 'UNSUPPORTED_CAPABILITY' | RemoteSessionControlErrorCode>>;
  setSessionContextWindow?(params: {
    callerSessionId?: string;
    targetSessionId: string;
    window: SessionContextWindowRequest;
  }): Promise<ControlResult<
    { changed: boolean; effectiveBoundary: 'next_send'; contextWindow: SessionContextWindowSnapshot },
    'NOT_FOUND' | 'INVALID_ARGS' | 'UNSUPPORTED_CAPABILITY' | RemoteSessionControlErrorCode
  >>;
  controlSession?(params: {
    callerSessionId?: string;
    targetSessionId: string;
    action: 'pause' | 'resume' | 'retry' | 'compact';
    instructions?: string;
  }): Promise<ControlResult<{ result: unknown }, string>>;
  updateQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
    message: string;
  }): Promise<ControlResult<{ queuedMessageId: string }, SessionQueueControlErrorCode>>;
  cancelQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
  }): Promise<ControlResult<{ queuedMessageId: string }, SessionQueueControlErrorCode>>;
  steerQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
  }): Promise<
    ControlResult<
      {
        queuedMessageId: string;
        delivery: 'steered' | 'queued';
        reason?: SessionQueueSteerReason;
      },
      SessionQueueControlErrorCode
    >
  >;
  moveQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
    position: number;
  }): Promise<
    ControlResult<{ queuedMessageId: string; position: number }, SessionQueueControlErrorCode>
  >;
  holdQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
  }): Promise<ControlResult<{ queuedMessageId: string }, SessionQueueControlErrorCode>>;
  releaseQueueHold(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId?: string;
  }): Promise<ControlResult<{ released: true }, SessionQueueControlErrorCode>>;
  steerSession(params: {
    callerSessionId?: string;
    targetSessionId: string;
    message: string;
  }): Promise<
    ControlResult<{ queuedMessageId: string }, SessionSteerErrorCode> & {
      movedTo?: TaskMovedReceipt;
      data?: Record<string, unknown>;
    }
  >;
  stopSessionTurn(params: {
    callerSessionId?: string;
    targetSessionId: string;
  }): Promise<
    ControlResult<
      {
        status: 'no-active-turn' | 'waiting-for-safe-point' | 'requested' | 'unconfirmed';
        turnGeneration?: number;
        reason?: string;
      },
      SessionStopErrorCode
    >
  >;
  getSessionRuntime(params: {
    callerSessionId?: string;
    targetSessionId: string;
  }): Promise<ControlResult<{ runtime: SessionRuntimeSnapshot<EngineKind> }, 'NOT_FOUND' | 'INVALID_ARGS' | RemoteSessionControlErrorCode>>;
  setSessionRuntime(params: {
    callerSessionId?: string;
    targetSessionId: string;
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
  }): Promise<
    ControlResult<
      {
        status: 'applied' | 'deferred';
        effectiveBoundary?: 'next_send';
        generation: number;
        effectiveProfile: SessionRuntimeProfile<EngineKind>;
        pendingMutation: SessionRuntimeSnapshot<EngineKind>['pendingMutation'];
        permissionMode?: PermissionMode;
        modelGroup?: string;
        detached?: boolean;
      },
      'NOT_FOUND' | 'CONFLICT' | 'INVALID_ARGS' | 'ROUTE_UNAVAILABLE' | 'UNSUPPORTED_CAPABILITY' | RemoteSessionControlErrorCode
    > & { data?: Record<string, unknown> }
  >;
}

function requireCallerSession(deps: SessionControlDeps): string | null {
  return deps.getSessionContext().sessionId ?? null;
}

function hasCallerContext(deps: SessionControlDeps): boolean {
  const ctx = deps.getSessionContext();
  return Boolean(ctx.sessionId) || ctx.hostCaller?.kind === 'plugin';
}

const LOCAL_TASK_ONLY_PREFIX =
  '【仅本机】当前宿主尚不支持作为发起端操作其它电脑上的任务（其它电脑在线也一样）；重连或升级其它电脑均无效。';
const LOCAL_SESSION_ID_DESCRIPTION = '目标 session id；仅本机，当前宿主尚不支持作为发起端跨电脑操作任务。';
const LOCAL_REMOTE_TASK_MESSAGE =
  '当前宿主尚不支持作为发起端操作其它电脑上的任务（目标电脑在线也一样）；重连或升级目标电脑均无效。';

function remoteTaskUnsupported() {
  return errorPayload('REMOTE_UNSUPPORTED', LOCAL_REMOTE_TASK_MESSAGE);
}

function isLocalOnly(deps: SessionControlDeps): boolean {
  return deps.crossDeviceAvailable === false;
}

function sessionIdDescription(deps: SessionControlDeps, wired: string): string {
  return isLocalOnly(deps) ? LOCAL_SESSION_ID_DESCRIPTION : wired;
}

function taskScope(deps: SessionControlDeps, wired: string, localOnly: string): string {
  return isLocalOnly(deps) ? localOnly : wired;
}

function normalizeControlSessionId(
  raw: string,
): { ok: true; sessionId: string; remote: boolean } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: 'session_id 不能为空。' };
  if (trimmed.startsWith('local::')) {
    const localId = trimmed.slice(7);
    if (!localId || localId.includes('::')) {
      return { ok: false, message: 'local:: 后必须是本机任务 ID，不能嵌套设备前缀。' };
    }
    return { ok: true, sessionId: localId, remote: false };
  }
  const parts = trimmed.split('::');
  if (parts.length > 2 || parts.some((part) => !part)) {
    return { ok: false, message: 'session_id 格式无效：本机传任务 ID（或 local::sessionId），跨电脑传 deviceId::sessionId。' };
  }
  return { ok: true, sessionId: trimmed, remote: parts.length === 2 };
}

function mapControlFailure(result: { ok: false; errorCode: string; message: string; data?: Record<string, unknown> }) {
  if (result.errorCode === 'HOST_NOT_READY') {
    return errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程会话服务尚未就绪，请稍后重试。`);
  }
  return errorPayload(result.errorCode, result.message, result.data);
}

export function registerControlSessionTool(registry: XdtHelperToolRegistry, deps: SessionControlDeps): void {
  if (!deps.controlSession) return;
  registry.register({
    name: 'control_session', category: 'control',
    description: taskScope(deps,
      '控制本机或同账号已授权电脑上的指定任务（本机传 session_id 或 local::sessionId，跨电脑传 deviceId::sessionId）：',
      `${LOCAL_TASK_ONLY_PREFIX}控制本机上的指定任务（传 session_id 或 local::sessionId）：`) +
      'pause 暂停后续输入和待答交互的执行，不中止已在运行的模型或工具；' +
      '暂停不冻结 IM 渠道已发出提问的原有超时，到期按原逻辑取消。' +
      'resume 解除执行暂停，queuePaused=false 时仍可能有失败队首，按 queueBlock 核查。' +
      'retry 请求重试原错误，requested 仅表示已请求，请用 get_session_runtime 和 list_session_queue 核实结果。' +
      'compact 使用目标引擎的原生手动压缩。仅 Pi 任务支持附加 instructions。' +
      '送达未知的消息不会自动重放；显式 resume/retry 沿用用户继续／重试入口，调用前须核实投递状态。' +
      '原生能力或目标电脑版本不支持时明确报错。Agent 与声明 control 的插件共用原生产事务。',
    inputShape: {
      session_id: z.string().min(1).describe(sessionIdDescription(deps, '目标 session id；跨电脑传 deviceId::sessionId。')),
      action: z.enum(['pause', 'resume', 'retry', 'compact']),
      instructions: z.string().max(32768).optional().describe(
        '仅当 action 为 compact 且目标任务使用 Pi 时可传入压缩说明。Codex 原生压缩不支持自定义说明，请省略此参数。',
      ),
    },
    handler: async ({ session_id, action, instructions }) => {
      if (instructions !== undefined && action !== 'compact')
        return errorPayload('INVALID_ARGS', 'instructions is only supported for compact');
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (normalized.remote && !hasCallerContext(deps)) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法跨电脑控制任务。');
      }
      const result = await deps.controlSession!({
        ...(normalized.remote && callerSessionId ? { callerSessionId } : {}),
        targetSessionId: normalized.sessionId,
        action,
        ...(instructions !== undefined ? { instructions } : {}),
      });
      return result.ok ? okPayload({ session_id: normalized.sessionId, action, result: result.result }) : mapControlFailure(result);
    },
  });
}

export function registerUpdateSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'update_session_queued_message',
    category: 'control',
    description:
      taskScope(deps,
        '修改你通过 send_to_session 投递、且目标 session 尚未消费的一条排队消息（支持本机及跨电脑 deviceId::sessionId）。',
        `${LOCAL_TASK_ONLY_PREFIX}修改你通过 send_to_session 投递、且本机目标 session 尚未消费的一条排队消息。`) +
      '任务只能修改自己投递的消息；声明 control 的插件仅可编辑任务界面允许编辑的待发消息，其余类型返回 UNSUPPORTED_CAPABILITY。正在投递的消息不可修改。',
    inputShape: {
      session_id: z.string().min(1).describe(sessionIdDescription(deps, '目标 session id；跨电脑传 deviceId::sessionId。')),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
      message: z.string().min(1).describe('替换后的完整消息正文。'),
    },
    handler: async ({ session_id, queued_message_id, message }) => {
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.updateQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: normalized.sessionId,
        queuedMessageId: queued_message_id,
        message,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id: normalized.sessionId,
        queued_message_id: result.queuedMessageId,
        updated: true,
      });
    },
  });
}

export function registerCancelSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'cancel_session_queued_message',
    category: 'control',
    description:
      taskScope(deps,
        '撤回你通过 send_to_session 投递、且目标 session 尚未消费的一条排队消息（支持本机及跨电脑 deviceId::sessionId）。',
        `${LOCAL_TASK_ONLY_PREFIX}撤回你通过 send_to_session 投递、且本机目标 session 尚未消费的一条排队消息。`) +
      '任务只能撤回自己投递的消息；声明 control 的插件可撤回所有来源的待发消息。正在投递或已消费的消息不可撤回。',
    inputShape: {
      session_id: z.string().min(1).describe(sessionIdDescription(deps, '目标 session id；跨电脑传 deviceId::sessionId。')),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.cancelQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: normalized.sessionId,
        queuedMessageId: queued_message_id,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id: normalized.sessionId,
        queued_message_id: result.queuedMessageId,
        cancelled: true,
      });
    },
  });
}

const SESSION_QUEUE_MANAGEABLE_SCOPE =
  '可操作的是你通过 send_to_session 投递的消息,或你自己任务队列里由其它任务 / 协同成员发来的机器消息;' +
  '任务不能操作用户手打、伙伴委派、插件、定时任务消息；声明 control 的插件可管理所有来源的待发消息。';

export function registerSteerSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'steer_session_queued_message',
    category: 'control',
    description:
      taskScope(deps,
        '把一条排队中的消息转为插话,插进目标 session 当前 turn（支持本机及跨电脑 deviceId::sessionId）。',
        `${LOCAL_TASK_ONLY_PREFIX}把一条排队中的消息转为插话,插进本机目标 session 当前 turn。`) +
      SESSION_QUEUE_MANAGEABLE_SCOPE +
      'delivery=steered 表示已插进当前 turn;delivery=queued 表示没插成、消息仍留在队列,reason: ' +
      'NO_ACTIVE_TURN(目标没在运行,会按顺序发出) / STEER_UNSUPPORTED / INPUT_BOUNDARY_BUSY(输入边界暂被占用) / ' +
      'STEER_UNCERTAIN(无法确认是否送达,已暂停队列待用户处置)。',
    inputShape: {
      session_id: z.string().min(1).describe(sessionIdDescription(deps, '目标 session id（操作自己任务的队列时传当前 session id；跨电脑传 deviceId::sessionId）。')),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.steerQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: normalized.sessionId,
        queuedMessageId: queued_message_id,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id: normalized.sessionId,
        queued_message_id: result.queuedMessageId,
        delivery: result.delivery,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    },
  });
}

export function registerMoveSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'move_session_queued_message',
    category: 'control',
    description:
      taskScope(deps,
        '把目标 session 中一条尚未消费的排队消息移到指定位置(0 = 队首,超出队列长度放到队尾),返回实际最终位置（支持本机及跨电脑 deviceId::sessionId）。',
        `${LOCAL_TASK_ONLY_PREFIX}把本机目标 session 中一条尚未消费的排队消息移到指定位置(0 = 队首,超出队列长度放到队尾),返回实际最终位置。`) +
      SESSION_QUEUE_MANAGEABLE_SCOPE,
    inputShape: {
      session_id: z.string().min(1).describe(sessionIdDescription(deps, '目标 session id（操作自己任务的队列时传当前 session id；跨电脑传 deviceId::sessionId）。')),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
      position: z.number().int().min(0).describe('目标位置,0 = 队首;超出队列长度时放到队尾。'),
    },
    handler: async ({ session_id, queued_message_id, position }) => {
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.moveQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: normalized.sessionId,
        queuedMessageId: queued_message_id,
        position,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id: normalized.sessionId,
        queued_message_id: result.queuedMessageId,
        position: result.position,
      });
    },
  });
}

export function registerHoldSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'hold_session_queued_message',
    category: 'control',
    description:
      (isLocalOnly(deps) ? LOCAL_TASK_ONLY_PREFIX : '') +
      '暂停一条排队消息:只有这条先不自动发送,队列里其他消息照常按顺序发送,等你决定。' +
      '可以同时暂停多条,互不影响。' +
      SESSION_QUEUE_MANAGEABLE_SCOPE +
      '失败码: QUEUED_MESSAGE_NOT_FOUND / MESSAGE_CONSUMING(已开始投递,没暂停上) / NOT_AUTHORIZED。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id(操作自己任务的队列时传当前 session id)。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.holdQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: normalized.sessionId,
        queuedMessageId: queued_message_id,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({ session_id: normalized.sessionId, queued_message_id: result.queuedMessageId, held: true });
    },
  });
}

export function registerReleaseSessionQueueHoldTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'release_session_queue_hold',
    category: 'control',
    description:
      (isLocalOnly(deps) ? LOCAL_TASK_ONLY_PREFIX : '') +
      '恢复目标队列里被暂停的消息，让它回到原位置继续自动发送。传 queued_message_id 只恢复这一条，省略时恢复全部暂停的消息。' +
      'session 调用只能恢复自己任务的队列；插件调用与暂停同权限，由宿主复核插件身份。',
    inputShape: {
      session_id: z.string().min(1).describe('要恢复暂停消息的 session id。'),
      queued_message_id: z.string().min(1).optional().describe('只恢复这一条排队消息;省略时恢复全部暂停的消息。'),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.releaseQueueHold({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: normalized.sessionId,
        ...(queued_message_id ? { queuedMessageId: queued_message_id } : {}),
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({ session_id: normalized.sessionId, held: false });
    },
  });
}

export function registerSteerSessionTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'steer_session',
    category: 'control',
    description:
      taskScope(deps,
        '向正在运行的本机或同账号已授权电脑上的 session 严格同轮插话（跨电脑传 deviceId::sessionId）；',
        `${LOCAL_TASK_ONLY_PREFIX}向正在运行的本机 session 严格同轮插话；`) +
      '消息复用该 session 的原生 same-turn steer，' +
      '在 provider 的下一个输入安全间隙可见，不等待当前 turn 结束。目标不在运行、不支持或目标电脑版本过旧时明确失败，不会退化成排队或唤醒。' +
      '常规给已有任务发消息/纠偏时优先用 handoff 类的 send_to_session(..., delivery="steer")（运行中优先插话、空闲自动启动、不支持或边界忙时安全回退排队）；' +
      '仅在明确要求「只在当前轮仍在跑时注入、跑完则放弃不发」时使用本工具。',
    inputShape: {
      session_id: z.string().min(1).describe(sessionIdDescription(deps, '目标 session id；跨电脑传 deviceId::sessionId。')),
      message: z.string().min(1).describe('要注入当前 turn 的完整消息正文。'),
    },
    handler: async ({ session_id, message }) => {
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法记录插话来源。');
      }
      const result = await deps.steerSession({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: normalized.sessionId,
        message,
      });
      if (!result.ok)
        return mapControlFailure(
          result.movedTo ? { ...result, data: { ...result.data, ...movedFields(result.movedTo, failedDelivery(result.errorCode)) } } : result,
        );
      return okPayload({
        session_id: result.movedTo?.targetSessionId ?? normalized.sessionId,
        queued_message_id: result.queuedMessageId,
        steered: true,
        ...movedFields(result.movedTo, 'delivered'),
      });
    },
  });
}

export function registerStopSessionTurnTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'stop_session_turn',
    category: 'control',
    description:
      taskScope(deps,
        '请求本机或同账号已授权电脑上另一个 session 的当前 turn 优雅停止（跨电脑传 deviceId::sessionId）。',
        `${LOCAL_TASK_ONLY_PREFIX}请求本机另一个 session 的当前 turn 优雅停止。`) +
      '若正在执行工具，会等全部当前工具结果返回后再发送 provider 软中断；' +
      '不会关闭 transport、重建 session 或硬杀进程。',
    inputShape: {
      session_id: z.string().min(1).describe(sessionIdDescription(deps, '目标 session id；跨电脑传 deviceId::sessionId。')),
    },
    handler: async ({ session_id }) => {
      const normalized = normalizeControlSessionId(session_id);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (normalized.remote && !hasCallerContext(deps)) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法跨电脑停止任务。');
      }
      const result = await deps.stopSessionTurn({
        ...(normalized.remote && callerSessionId ? { callerSessionId } : {}),
        targetSessionId: normalized.sessionId,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id: normalized.sessionId,
        status: result.status,
        ...(result.turnGeneration !== undefined
          ? { turn_generation: result.turnGeneration }
          : {}),
        ...(result.reason ? { reason: result.reason } : {}),
      });
    },
  });
}

export function registerGetSessionRuntimeTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'get_session_runtime',
    category: 'control',
    description:
      'queue_block 标明当前受阻的队首 ID。先核对目标队列和历史，仅在目标可用且确认未受理后显式重试。' +
      taskScope(deps,
        '只读查询本机或同账号已授权电脑上 session 的统一状态（本机传 session_id 或省略查当前任务，跨电脑传 deviceId::sessionId）：',
        `${LOCAL_TASK_ONLY_PREFIX}只读查询本机 session 的统一状态（传 session_id 或省略查当前任务）：`) +
      '记录生命周期、运行/等待/正常结束/出错结束、标题工作流语义、开始时间、最后活动时间、动作摘要、优雅停止状态，' +
      '以及运行时模型组合（含 provider_device_id 供应电脑）、脱敏来源投影（route_source：local/device/share、设备名、本机订阅账号槽位、路由托管方与当前绑定的自定义路由/模型组 model_group）、' +
      '最近一次路由切换归因（last_route_change：时间/发起方/原因码/from→to）、待生效修改和 generation；' +
      'pending.source=user 表示用户在面板里登记、下一条消息发送时才生效的选择。不返回提示词正文、工具参数、邮箱或凭证。' +
      'fallback_enabled=true 表示该任务由智能路由托管、出错会自动换来源（关掉用 set_session_runtime 的 model_group=null）。可选 context_tokens 为当前上下文 token 数；上下文窗口与档位用 get_session_context_window。',
    inputShape: {
      session_id: z.string().min(1).optional().describe(sessionIdDescription(deps, '目标 session id；省略时查询当前任务，跨电脑传 deviceId::sessionId。')),
    },
    handler: async ({ session_id }) => {
      const rawTarget = session_id ?? requireCallerSession(deps);
      if (!rawTarget) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，请显式提供 session_id。');
      }
      const normalized = normalizeControlSessionId(rawTarget);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (normalized.remote && !hasCallerContext(deps)) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法跨电脑查询任务状态。');
      }
      const result = await deps.getSessionRuntime({
        ...(normalized.remote && callerSessionId ? { callerSessionId } : {}),
        targetSessionId: normalized.sessionId,
      });
      if (!result.ok) return mapControlFailure(result);
      const runtime = result.runtime;
      const queueBlock = visibleSessionQueueBlock(runtime.queueBlock);
      return okPayload({
        ...(queueBlock && { queue_block: queueBlock }),
        session_id: normalized.sessionId,
        phase: runtime.phase,
        active: runtime.phase === 'running' || runtime.phase === 'needs-interaction',
        record_status: runtime.recordStatus ?? null,
        ...(runtime.localAppToolPolicy && { local_app_tool_policy: runtime.localAppToolPolicy }),
        ...(runtime.permissionMode !== undefined ? { permission_mode: runtime.permissionMode } : {}),
        ...(runtime.contextTokens !== undefined ? { context_tokens: runtime.contextTokens } : {}),
        source: runtime.source,
        attention: runtime.attention,
        workflow: runtime.workflow,
        turn_generation: runtime.turnGeneration,
        started_at: runtime.startedAtMs === null ? null : new Date(runtime.startedAtMs).toISOString(),
        last_activity_at:
          runtime.lastActivityAtMs === null ? null : new Date(runtime.lastActivityAtMs).toISOString(),
        current_action_summary: runtime.currentActionSummary,
        graceful_stop_state: runtime.gracefulStopState,
        generation: runtime.runtimeGeneration ?? 0,
        baseline: runtime.baselineProfile ? runtimeProfilePayload(runtime.baselineProfile) : null,
        effective: runtime.effectiveProfile ? runtimeProfilePayload(runtime.effectiveProfile) : null,
        pending: runtime.pendingMutation
          ? {
              generation: runtime.pendingMutation.generation,
              source: runtime.pendingMutation.source,
              profile: runtimeProfilePayload(runtime.pendingMutation.profile),
            }
          : null,
        fallback_enabled: runtime.fallbackEnabled ?? false,
        ...(runtime.routeSource !== undefined ? { route_source: routeSourcePayload(runtime.routeSource) } : {}),
        ...(runtime.lastRouteChange !== undefined
          ? { last_route_change: runtime.lastRouteChange ? routeChangePayload(runtime.lastRouteChange) : null }
          : {}),
      });
    },
  });
}

const EFFORT_VALUES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;

function formatProviderDeviceId(agentDeviceId: string | null | undefined): string {
  return agentDeviceId ?? LOCAL_AGENT_DEVICE;
}

function runtimeProfilePayload(profile: SessionRuntimeProfile<EngineKind>) {
  return {
    harness: profile.agentKind,
    model: profile.model,
    provider_id: profile.providerId,
    provider_device_id: formatProviderDeviceId(profile.agentDeviceId),
    effort: profile.effort,
    fast: profile.fastMode,
  };
}

function routeSourcePayload(source: SessionRuntimeRouteSource) {
  return {
    kind: source.kind,
    provider_device_id: source.providerDeviceId,
    provider_device_name: source.providerDeviceName,
    ...(source.accountId !== undefined ? { account_id: source.accountId } : {}),
    ...(source.managedBy !== undefined ? { managed_by: source.managedBy } : {}),
    ...(source.modelGroup ? { model_group: source.modelGroup } : {}),
  };
}

function routeEndpointPayload(endpoint: SessionRuntimeRouteEndpoint) {
  return {
    harness: endpoint.agentKind,
    model: endpoint.model,
    provider_id: endpoint.providerId,
    provider_device_id: formatProviderDeviceId(endpoint.agentDeviceId),
  };
}

function routeChangePayload(change: SessionRuntimeRouteChange) {
  return {
    at: change.at,
    by: change.by,
    reason: change.reason,
    from: routeEndpointPayload(change.from),
    to: routeEndpointPayload(change.to),
  };
}

export function registerSetSessionRuntimeTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'set_session_runtime',
    category: 'control',
    description:
      taskScope(deps,
        '原子调整当前、本机指定或同账号已授权电脑上任务（跨电脑传 deviceId::sessionId）的自定义路由/模型组（model_group）、模型供应电脑（provider_device_id）、引擎（harness）、来源（provider_id）、模型、推理强度、Fast 与权限档。',
        `${LOCAL_TASK_ONLY_PREFIX}原子调整当前或本机指定任务的自定义路由/模型组（model_group）、模型供应电脑（provider_device_id）、引擎（harness）、来源（provider_id）、模型、推理强度、Fast 与权限档。`) +
      '当用户说「把模型换成专家/苦工/某某路由」时，先用 list_available_models 查看 custom_routes[].id，再用 get_session_runtime 获取 generation，最后传 model_group: id 切换并绑定持续托管（可搭配 effort / fast / permission_mode，不可与 harness / model / provider_id / provider_device_id 同传）。' +
      '省略 session_id 时作用于当前任务；临时调整在忙碌任务的当前 turn 结束后生效。先用 get_session_runtime 或 get_task_digest 读取 generation，再用 expected_generation 防止覆盖并发修改。' +
      '提供内置 harness（claude-code / codex / pi）时必须同时指定 model；提供 harness="acp"（插件引擎）时必须同时指定 provider_id（取 list_available_models.plugin_engines[].provider_id），model 省略时默认 "default"，且不支持 fast。提供 provider_device_id（或兼容别名 agent_device_id）时可单独切供应电脑（省略 harness/model 即保持当前引擎与模型；内置引擎不沿用旧电脑的 provider_id，acp 保留当前 provider_id），' +
      '也可搭配 harness/model/provider_id 一起切换。完整引擎选择或跨供应电脑切换会保存到目标任务并在下一条消息发送时切换（返回 next_send）；' +
      '省略 harness 与 provider_device_id 保持临时调整语义；但目标任务已有等待下一条消息生效的选择时，省略它们改为修改那次选择（未提供的字段沿用它），同样返回 next_send。' +
      '协同 Worker 出错或撞用量上限时，登记新选择后用 send_to_worker 发下一条消息：宿主先换到新路线再启动，不会先用旧路线。不修改全局默认选择。' +
      'model_group=null 等同任务里「退出智能路由」：只对这个任务关闭按路由自动选路与出错自动换来源（get_session_runtime 的 fallback_enabled 随之为 false），保留当前模型与来源，必须单独提交；重新开启就传一个 model_group id。' +
      '改路由本身的「出问题时自动换来源」开关会影响所有用这条路由的任务，用 manage_custom_routes。上下文窗口用 set_session_context_window。',
    inputShape: {
      harness: z.enum(['claude-code', 'codex', 'pi', 'acp']).optional().describe('目标执行引擎；内置引擎必须同时指定 model；acp 必须同时指定 provider_id（acp-plugin:...），model 省略时默认 "default"。'),
      session_id: z.string().min(1).optional().describe(sessionIdDescription(deps, '目标 session id；省略时使用当前任务，跨电脑传 deviceId::sessionId。')),
      model_group: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .nullable()
        .optional()
        .describe('自定义路由 / 模型组 id（取 list_available_models 的 custom_routes[].id 或 merged_provider_routes[].id）。按路由自动选路并绑定持续托管；不能与 harness / model / provider_id / provider_device_id / agent_device_id 同传，可搭配 effort / fast / permission_mode。null = 这个任务退出智能路由托管（单独提交）。'),
      provider_device_id: z
        .string()
        .min(1)
        .optional()
        .describe('模型供应电脑："local" 表示目标任务所在本机，或取 list_available_models 的 locations[].agent_device_id（同账号电脑或 share:...）。提供后在下一条消息发送时生效（next_send）。'),
      agent_device_id: z
        .string()
        .min(1)
        .optional()
        .describe('provider_device_id 的兼容别名；两者同时提供且不一致时返回 INVALID_ARGS。'),
      provider_id: z
        .string()
        .min(1)
        .nullable()
        .optional()
        .describe('来源 id；null 表示恢复该模型的默认来源。'),
      model: z.string().min(1).optional().describe('目标模型 id。'),
      effort: z.enum(EFFORT_VALUES).optional().describe('推理强度。省略表示保持当前值。'),
      fast: z.union([z.boolean(), z.literal('ultrafast')]).optional().describe('false=标准，true=快速，ultrafast=超快（仅支持该档位的 Codex 模型）。'),
      permission_mode: z.enum(['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']).optional()
        .describe('任务权限档，复用界面的权限提交与回滚；提高权限走逐次确认。持有任务操作授权的调用任务不支持修改自身权限（含混合 patch），返回 UNSUPPORTED_CAPABILITY。'),
      expected_generation: z
        .number()
        .int()
        .nonnegative()
        .describe(
          '必填:先调用 get_session_runtime 或 get_task_digest 读取当前 generation 并原样传回,用于防止覆盖并发修改。',
        ),
    },
    handler: async ({ session_id, harness, model_group, provider_device_id, agent_device_id, provider_id, model, effort, fast, permission_mode, expected_generation }) => {
      const rawTarget = session_id ?? requireCallerSession(deps);
      if (!rawTarget) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，请显式提供 session_id。');
      }
      const normalized = normalizeControlSessionId(rawTarget);
      if (!normalized.ok) return errorPayload('INVALID_ARGS', normalized.message);
      if (normalized.remote && isLocalOnly(deps)) return remoteTaskUnsupported();
      const callerSessionId = requireCallerSession(deps);
      if (normalized.remote && !hasCallerContext(deps)) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法跨电脑修改任务运行设置。');
      }
      const devicePatch = resolveProviderDevicePatch(provider_device_id, agent_device_id);
      if (!devicePatch.ok) {
        return errorPayload('INVALID_ARGS', devicePatch.message);
      }
      if (
        model_group !== undefined
        && (
          harness !== undefined
          || devicePatch.agentDeviceId !== undefined
          || provider_id !== undefined
          || model !== undefined
        )
      ) {
        return errorPayload('INVALID_ARGS', 'model_group 不能与 harness / model / provider_id / provider_device_id 同时提供。');
      }
      if (harness === 'acp') {
        if (!provider_id || !provider_id.trim().startsWith('acp-plugin:')) {
          return errorPayload('INVALID_ARGS', '提供 harness="acp" 时必须同时指定插件引擎的 provider_id（acp-plugin:...）。');
        }
        if (fast !== undefined && fast !== false) {
          return errorPayload('INVALID_ARGS', '插件引擎不支持 fast 模式。');
        }
      } else if (harness !== undefined && !model?.trim()) {
        return errorPayload('INVALID_ARGS', '提供 harness 时必须同时指定目标 model。');
      }
      const normalizedModel = model?.trim() || (harness === 'acp' ? 'default' : undefined);
      if (
        model_group === null
        && (effort !== undefined || fast !== undefined || permission_mode !== undefined)
      ) {
        return errorPayload('INVALID_ARGS', 'model_group=null（退出智能路由）必须单独提交。');
      }
      if (
        harness === undefined &&
        model_group === undefined &&
        devicePatch.agentDeviceId === undefined &&
        provider_id === undefined &&
        normalizedModel === undefined &&
        effort === undefined &&
        fast === undefined &&
        permission_mode === undefined
      ) {
        return errorPayload('INVALID_ARGS', '至少提供 model_group、harness、provider_device_id、provider_id、model、effort、fast 或 permission_mode 之一。');
      }
      if (expected_generation === undefined) {
        return errorPayload('INVALID_ARGS', '请先调用 get_session_runtime 获取 generation,并作为 expected_generation 传回。');
      }
      const result = await deps.setSessionRuntime({
        ...(normalized.remote && callerSessionId ? { callerSessionId } : {}),
        targetSessionId: normalized.sessionId,
        expectedGeneration: expected_generation,
        patch: {
          ...(harness !== undefined ? { harness } : {}),
          ...(model_group !== undefined ? { modelGroup: model_group } : {}),
          ...(devicePatch.agentDeviceId !== undefined ? { agentDeviceId: devicePatch.agentDeviceId } : {}),
          ...(provider_id !== undefined ? { providerId: provider_id } : {}),
          ...(normalizedModel !== undefined ? { model: normalizedModel } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(fast !== undefined ? { fastMode: fast } : {}),
          ...(permission_mode !== undefined ? { permissionMode: permission_mode } : {}),
        },
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id: normalized.sessionId,
        status: result.status,
        generation: result.generation,
        ...(result.modelGroup ? { model_group: result.modelGroup } : {}),
        ...(result.permissionMode !== undefined ? { permission_mode: result.permissionMode } : {}),
        ...(result.detached !== undefined ? { detached: result.detached } : {}),
        effective: runtimeProfilePayload(result.effectiveProfile),
        pending: result.pendingMutation
          ? {
              generation: result.pendingMutation.generation,
              source: result.pendingMutation.source,
              profile: runtimeProfilePayload(result.pendingMutation.profile),
            }
          : null,
        effective_boundary: result.effectiveBoundary ?? (result.status === 'deferred' ? 'next_turn' : 'immediate'),
      });
    },
  });
}

function contextWindowPayload(view: SessionContextWindowSnapshot) {
  return {
    harness: view.harness,
    model: view.model,
    provider_id: view.providerId,
    available: view.available,
    current_window: view.currentWindow,
    default_window: view.defaultWindow,
    max_window: view.maxWindow,
    customized: view.customized,
    model_limit: view.modelLimit,
    presets: view.options.map((option) => ({ tokens: option.tokens, kind: option.kind, percent: option.percent })),
    compaction_percent: view.compactionPercent,
  };
}

function resolveControlTarget(deps: SessionControlDeps, sessionId: string | undefined, verb: string) {
  const rawTarget = sessionId ?? requireCallerSession(deps);
  if (!rawTarget) {
    return { ok: false as const, payload: errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，请显式提供 session_id。') };
  }
  const normalized = normalizeControlSessionId(rawTarget);
  if (!normalized.ok) return { ok: false as const, payload: errorPayload('INVALID_ARGS', normalized.message) };
  if (normalized.remote && isLocalOnly(deps)) return { ok: false as const, payload: remoteTaskUnsupported() };
  const callerSessionId = requireCallerSession(deps);
  if (normalized.remote && !hasCallerContext(deps)) {
    return { ok: false as const, payload: errorPayload('NO_SESSION_CONTEXT', `当前 MCP 调用没有绑定 session，无法跨电脑${verb}。`) };
  }
  return {
    ok: true as const,
    sessionId: normalized.sessionId,
    callerSessionId: normalized.remote && callerSessionId ? callerSessionId : undefined,
  };
}

const contextWindowScope = (deps: SessionControlDeps) =>
  taskScope(deps,
    '只影响这一个任务（本机任务传 session_id 或省略查当前任务；同账号另一台电脑的任务传 deviceId::sessionId；协同 Worker 传它的 session_id）。',
    `${LOCAL_TASK_ONLY_PREFIX}只影响本机上的这一个任务（传 session_id 或省略查当前任务；协同 Worker 传它的 session_id）。`) +
  '它就是任务右下角上下文环里的「调整窗口」，不改模型的全局默认窗口、上下文上限或压缩阈值——那些是全局模型设置，用 get_model_configuration / set_model_configuration（会影响所有用这个模型的任务）。';

export function registerGetSessionContextWindowTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  if (!deps.getSessionContextWindow) return;
  registry.register({
    name: 'get_session_context_window',
    category: 'control',
    description:
      '读取任务的上下文窗口档位：当前窗口 current_window、恢复默认会得到的 default_window、本任务能设的上限 max_window、是否单独设过 customized，' +
      '以及与界面同一套的预设档 presets（kind=default 模型默认 / percent 比例档，如 Claude 1M 的 400K/700K/1M、GPT 的 272K/525K/1.05M；current 为已存值不在档位里时补的当前档）。' +
      'compaction_percent 是该模型的自动压缩阈值（模型级全局设置，只读）。available=false 表示当前路由没有可靠边界，只能恢复默认。' +
      contextWindowScope(deps),
    inputShape: {
      session_id: z.string().min(1).optional().describe(sessionIdDescription(deps, '目标 session id；省略时查询当前任务，跨电脑传 deviceId::sessionId。')),
    },
    handler: async ({ session_id }) => {
      const target = resolveControlTarget(deps, session_id, '查询任务上下文窗口');
      if (!target.ok) return target.payload;
      const result = await deps.getSessionContextWindow!({
        ...(target.callerSessionId ? { callerSessionId: target.callerSessionId } : {}),
        targetSessionId: target.sessionId,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({ session_id: target.sessionId, ...contextWindowPayload(result.contextWindow) });
    },
  });
}

export function registerSetSessionContextWindowTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  if (!deps.setSessionContextWindow) return;
  registry.register({
    name: 'set_session_context_window',
    category: 'control',
    description:
      '调整任务的上下文窗口（复用上下文环「调整窗口」的同一条保存与校验）：window 传 tokens 整数（如 700000）、"max"（本任务能设的上限）或 "default"（恢复模型默认、清除任务覆盖）。' +
      '选到恰好等于模型默认的值等同恢复默认。超过 max_window 会被拒绝，不会静默夹紧；先用 get_session_context_window 查看 presets 与上限。' +
      '更大的窗口能容纳更多内容，也可能落到更贵的价带；调小到低于当前已用量时，下一条消息会先压缩或换窗。修改在下一条消息生效（运行中的回合结束后生效）。' +
      contextWindowScope(deps),
    inputShape: {
      session_id: z.string().min(1).optional().describe(sessionIdDescription(deps, '目标 session id；省略时作用于当前任务，跨电脑传 deviceId::sessionId。')),
      window: z
        .union([z.literal('default'), z.literal('max'), z.number().int().min(1000).max(100_000_000)])
        .describe('目标窗口：tokens 整数、"max" 或 "default"。'),
    },
    handler: async ({ session_id, window }) => {
      const target = resolveControlTarget(deps, session_id, '调整任务上下文窗口');
      if (!target.ok) return target.payload;
      const result = await deps.setSessionContextWindow!({
        ...(target.callerSessionId ? { callerSessionId: target.callerSessionId } : {}),
        targetSessionId: target.sessionId,
        window,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id: target.sessionId,
        changed: result.changed,
        effective_boundary: result.effectiveBoundary,
        ...contextWindowPayload(result.contextWindow),
      });
    },
  });
}
