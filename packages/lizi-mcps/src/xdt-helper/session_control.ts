import { BRAND_NAME } from '@cindy/maker-shared/branding';
import type { AgentKind, Effort, EngineKind, PermissionMode } from '@cindy/maker-core';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';
import { LOCAL_AGENT_DEVICE, resolveProviderDevicePatch } from './create_worker.js';

export type SessionQueueControlErrorCode =
  | 'NOT_FOUND'
  | 'QUEUED_MESSAGE_NOT_FOUND'
  | 'MESSAGE_CONSUMING'
  | 'NOT_AUTHORIZED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'INVALID_ARGS';

/** 排队消息转插话未成功、消息仍留在队列时的原因。 */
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
  | 'DELIVERY_FAILED';

export type SessionStopErrorCode = 'NOT_FOUND' | 'UNSUPPORTED_CAPABILITY';

export interface SessionRuntimeProfile {
  agentDeviceId?: string | null;
  agentKind: AgentKind;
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
}

export interface SessionRuntimeSnapshot extends SessionActivitySnapshot {
  permissionMode?: PermissionMode;
  runtimeGeneration?: number;
  baselineProfile?: SessionRuntimeProfile;
  effectiveProfile?: SessionRuntimeProfile;
  pendingMutation?: {
    generation: number;
    /** user = 用户在面板里登记、下一次发送才生效的选择。 */
    source: 'agent' | 'fallback' | 'user';
    profile: SessionRuntimeProfile;
  } | null;
  fallbackEnabled?: boolean;
  routeSource?: SessionRuntimeRouteSource;
  lastRouteChange?: SessionRuntimeRouteChange | null;
  manualCompact?: { operationId: string; status: string; tokensBefore?: number; estimatedTokensAfter?: number; noop?: boolean; errorCode?: string };
}

export interface SessionControlDeps {
  getSessionContext: () => LiziMcpSessionContext;
  controlSession?(params: {
    targetSessionId: string;
    action: 'pause' | 'resume' | 'retry' | 'compact';
    instructions?: string;
    selfPiCaller?: { instanceId: string; signal?: AbortSignal };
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
  /** 把一条排队消息转为插话;没插成时消息留在队列,返回 delivery=queued + reason。 */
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
  /** 调整一条排队消息的位置(position 越界放队尾),返回实际最终位置。 */
  moveQueuedMessage(params: {
    callerSessionId?: string;
    targetSessionId: string;
    queuedMessageId: string;
    position: number;
  }): Promise<
    ControlResult<{ queuedMessageId: string; position: number }, SessionQueueControlErrorCode>
  >;
  steerSession(params: {
    callerSessionId?: string;
    targetSessionId: string;
    message: string;
  }): Promise<ControlResult<{ queuedMessageId: string }, SessionSteerErrorCode>>;
  stopSessionTurn(params: {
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
    targetSessionId: string;
  }): Promise<ControlResult<{ runtime: SessionRuntimeSnapshot }, 'NOT_FOUND'>>;
  setSessionRuntime(params: {
    targetSessionId: string;
    expectedGeneration?: number;
    patch: {
      harness?: AgentKind;
      agentDeviceId?: string | null;
      model?: string;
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
        effectiveProfile: SessionRuntimeProfile;
        pendingMutation: SessionRuntimeSnapshot['pendingMutation'];
        permissionMode?: PermissionMode;
      },
      'NOT_FOUND' | 'CONFLICT' | 'INVALID_ARGS' | 'ROUTE_UNAVAILABLE' | 'UNSUPPORTED_CAPABILITY'
    > & { data?: Record<string, unknown> }
  >;
}

function requireCallerSession(deps: SessionControlDeps): string | null {
  return deps.getSessionContext().sessionId ?? null;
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
    description: '控制本机指定任务：pause 暂停后续输入和待答交互的执行，不中止已在运行的模型或工具；' +
      '暂停不冻结 IM 渠道已发出提问的原有超时，到期按原逻辑取消。' +
      'resume 解除执行暂停并恢复原队列；retry 复用原错误重试；compact 复用引擎原生手动压缩。' +
      '本机 Pi 伙伴压缩自己的当前对话时，带 operationId 的 requested 表示已受理，将在本轮正常结束后执行。' +
      '用 get_session_runtime 的 manual_compact 核对同一 operationId 的终态；受理后无需再调用 compact。' +
      '送达未知的消息不会自动重放；显式 resume/retry 沿用用户继续／重试入口，调用前须核实投递状态。' +
      '原生能力不支持时明确报错。Agent 与声明 control 的插件共用原生产事务。',
    inputShape: {
      session_id: z.string().min(1),
      action: z.enum(['pause', 'resume', 'retry', 'compact']),
      instructions: z.string().max(32768).optional().describe('仅 compact 支持的压缩说明。'),
    },
    handler: async ({ session_id, action, instructions }, signal) => {
      if (instructions !== undefined && action !== 'compact')
        return errorPayload('INVALID_ARGS', 'instructions is only supported for compact');
      const caller = deps.getSessionContext();
      const selfPiCaller = action === 'compact' && caller.agentKind === 'pi' && !caller.remoteHostId
        && caller.sessionId === session_id && caller.sessionInstanceId
        && caller.mcpCallerAttested && caller.mcpCallerKind === 'root'
        ? { instanceId: caller.sessionInstanceId, signal } : undefined;
      const result = await deps.controlSession!({ targetSessionId: session_id, action,
        ...(selfPiCaller ? { selfPiCaller } : {}),
        ...(instructions !== undefined ? { instructions } : {}) });
      return result.ok ? okPayload({ session_id, action, result: result.result }) : mapControlFailure(result);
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
      '修改你通过 send_to_session 投递、且目标 session 尚未消费的一条排队消息。' +
      '任务只能修改自己投递的消息；声明 control 的插件仅可编辑任务界面允许编辑的待发消息，其余类型返回 UNSUPPORTED_CAPABILITY。正在投递的消息不可修改。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
      message: z.string().min(1).describe('替换后的完整消息正文。'),
    },
    handler: async ({ session_id, queued_message_id, message }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.updateQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: session_id,
        queuedMessageId: queued_message_id,
        message,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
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
      '撤回你通过 send_to_session 投递、且目标 session 尚未消费的一条排队消息。' +
      '任务只能撤回自己投递的消息；声明 control 的插件可撤回所有来源的待发消息。正在投递或已消费的消息不可撤回。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.cancelQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: session_id,
        queuedMessageId: queued_message_id,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        queued_message_id: result.queuedMessageId,
        cancelled: true,
      });
    },
  });
}

// 转插话 / 重排的可操作范围(host 校验,不满足返回 NOT_AUTHORIZED):调用方通过
// send_to_session 投递到目标的消息,或调用方自己任务队列里由其它任务 / 协同成员发来的
// 机器消息;用户手打、伙伴委派、插件、定时任务消息不可操作。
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
      '把一条排队中的消息转为插话,插进目标 session 当前 turn。' +
      SESSION_QUEUE_MANAGEABLE_SCOPE +
      'delivery=steered 表示已插进当前 turn;delivery=queued 表示没插成、消息仍留在队列,reason: ' +
      'NO_ACTIVE_TURN(目标没在运行,会按顺序发出) / STEER_UNSUPPORTED / INPUT_BOUNDARY_BUSY(输入边界暂被占用) / ' +
      'STEER_UNCERTAIN(无法确认是否送达,已暂停队列待用户处置)。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id(操作自己任务的队列时传当前 session id)。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.steerQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: session_id,
        queuedMessageId: queued_message_id,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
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
      '把目标 session 中一条尚未消费的排队消息移到指定位置(0 = 队首,超出队列长度放到队尾),返回实际最终位置。' +
      SESSION_QUEUE_MANAGEABLE_SCOPE,
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id(操作自己任务的队列时传当前 session id)。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
      position: z.number().int().min(0).describe('目标位置,0 = 队首;超出队列长度时放到队尾。'),
    },
    handler: async ({ session_id, queued_message_id, position }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.moveQueuedMessage({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: session_id,
        queuedMessageId: queued_message_id,
        position,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        queued_message_id: result.queuedMessageId,
        position: result.position,
      });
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
      '向正在运行的本机 session 高优先级插话；消息复用该 session 的原生 same-turn steer，' +
      '在 provider 的下一个输入安全间隙可见，不等待当前 turn 结束。目标不在运行或不支持时明确失败。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
      message: z.string().min(1).describe('要注入当前 turn 的完整消息正文。'),
    },
    handler: async ({ session_id, message }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId && deps.getSessionContext().hostCaller?.kind !== 'plugin') {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法记录插话来源。');
      }
      const result = await deps.steerSession({
        callerSessionId: callerSessionId ?? undefined,
        targetSessionId: session_id,
        message,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        queued_message_id: result.queuedMessageId,
        steered: true,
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
      '请求另一个本机 session 的当前 turn 优雅停止。若正在执行工具，会等全部当前工具结果返回后再发送 provider 软中断；' +
      '不会关闭 transport、重建 session 或硬杀进程。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
    },
    handler: async ({ session_id }) => {
      const result = await deps.stopSessionTurn({ targetSessionId: session_id });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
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
      '只读查询本机 session 的统一状态：记录生命周期、运行/等待/正常结束/出错结束、标题工作流语义、' +
      '开始时间、最后活动时间、动作摘要、优雅停止状态，以及运行时模型组合（含 provider_device_id 供应电脑）、' +
      '脱敏来源投影（route_source：local/device/share、设备名、本机订阅账号槽位与路由托管方）、' +
      '最近一次路由切换归因（last_route_change：时间/发起方/原因码/from→to）、待生效修改和 generation；' +
      '查询自身会话时 manual_compact 可返回当前实例最近一次延后压缩的 operationId、状态、原生估算或错误码。' +
      'pending.source=user 表示用户在面板里登记、下一条消息发送时才生效的选择。不返回提示词正文、工具参数、邮箱或凭证。',
    inputShape: {
      session_id: z.string().min(1).optional().describe('目标 session id；省略时查询当前任务。'),
    },
    handler: async ({ session_id }) => {
      const targetSessionId = session_id ?? requireCallerSession(deps);
      if (!targetSessionId) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，请显式提供 session_id。');
      }
      const result = await deps.getSessionRuntime({ targetSessionId });
      if (!result.ok) return mapControlFailure(result);
      const runtime = result.runtime;
      return okPayload({
        session_id: targetSessionId,
        phase: runtime.phase,
        active: runtime.phase === 'running' || runtime.phase === 'needs-interaction',
        record_status: runtime.recordStatus ?? null,
        ...(runtime.permissionMode !== undefined ? { permission_mode: runtime.permissionMode } : {}),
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
        ...(targetSessionId === requireCallerSession(deps) && runtime.manualCompact
          ? { manual_compact: runtime.manualCompact } : {}),
      });
    },
  });
}

const EFFORT_VALUES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

function formatProviderDeviceId(agentDeviceId: string | null | undefined): string {
  return agentDeviceId ?? LOCAL_AGENT_DEVICE;
}

function runtimeProfilePayload(profile: SessionRuntimeProfile) {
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
      '原子调整当前或指定本机任务的模型供应电脑（provider_device_id）、引擎（harness）、来源（provider_id）、模型、推理强度与 Fast。' +
      '省略 session_id 时作用于当前任务；临时调整在忙碌任务的当前 turn 结束后生效。先用 get_session_runtime 读取 generation，再用 expected_generation 防止覆盖并发修改。' +
      '提供 harness 时必须同时指定 model；提供 provider_device_id（或兼容别名 agent_device_id）时可单独切供应电脑（省略 harness/model 即保持当前引擎与模型、不沿用旧电脑的 provider_id），' +
      '也可搭配 harness/model/provider_id 一起切换。完整引擎选择或跨供应电脑切换会保存到目标任务并在下一条消息发送时切换（返回 next_send）；' +
      '省略 harness 与 provider_device_id 保持临时调整语义；但目标任务已有等待下一条消息生效的选择时，省略它们改为修改那次选择（未提供的字段沿用它），同样返回 next_send。' +
      '协同 Worker 出错或撞用量上限时，登记新选择后用 send_to_worker 发下一条消息：宿主先换到新路线再启动，不会先用旧路线。不修改全局默认选择。',
    inputShape: {
      harness: z.enum(['claude-code', 'codex', 'pi']).optional().describe('目标执行引擎；提供时必须同时指定 model。'),
      session_id: z.string().min(1).optional().describe('目标 session id；省略时使用当前任务。'),
      provider_device_id: z
        .string()
        .min(1)
        .optional()
        .describe('模型供应电脑："local" 表示任务所在本机，或取 list_available_models 的 locations[].agent_device_id（同账号电脑或 share:...）。提供后在下一条消息发送时生效（next_send）。'),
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
          '必填:先调用 get_session_runtime 读取当前 generation 并原样传回,用于防止覆盖并发修改。',
        ),
    },
    handler: async ({ session_id, harness, provider_device_id, agent_device_id, provider_id, model, effort, fast, permission_mode, expected_generation }) => {
      const targetSessionId = session_id ?? requireCallerSession(deps);
      if (!targetSessionId) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，请显式提供 session_id。');
      }
      const devicePatch = resolveProviderDevicePatch(provider_device_id, agent_device_id);
      if (!devicePatch.ok) {
        return errorPayload('INVALID_ARGS', devicePatch.message);
      }
      if (harness !== undefined && !model?.trim()) {
        return errorPayload('INVALID_ARGS', '提供 harness 时必须同时指定目标 model。');
      }
      if (
        devicePatch.agentDeviceId === undefined &&
        provider_id === undefined &&
        model === undefined &&
        effort === undefined &&
        fast === undefined &&
        permission_mode === undefined
      ) {
        return errorPayload('INVALID_ARGS', '至少提供 provider_device_id、provider_id、model、effort、fast 或 permission_mode 之一。');
      }
      if (expected_generation === undefined) {
        // schema 已必填,此分支为纵深防御:任何绕过 zod 的调用路径仍拿到同一引导。
        return errorPayload('INVALID_ARGS', '请先调用 get_session_runtime 获取 generation,并作为 expected_generation 传回。');
      }
      const result = await deps.setSessionRuntime({
        targetSessionId,
        expectedGeneration: expected_generation,
        patch: {
          ...(harness !== undefined ? { harness } : {}),
          ...(devicePatch.agentDeviceId !== undefined ? { agentDeviceId: devicePatch.agentDeviceId } : {}),
          ...(provider_id !== undefined ? { providerId: provider_id } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(fast !== undefined ? { fastMode: fast } : {}),
          ...(permission_mode !== undefined ? { permissionMode: permission_mode } : {}),
        },
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id: targetSessionId,
        status: result.status,
        generation: result.generation,
        ...(result.permissionMode !== undefined ? { permission_mode: result.permissionMode } : {}),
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
