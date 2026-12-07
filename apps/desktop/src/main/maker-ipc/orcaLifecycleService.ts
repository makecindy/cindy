import { createId } from '@paralleldrive/cuid2';
import type { OrcaWorkerCreateRequest } from './orcaWorkerDefaults';
import type { AgentKind, EngineKind } from '@cindy/maker-core';

import { normalizeOrcaWorkerLabel } from '@cindy/maker-shared/orca-team';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import { buildUiAssignmentInitialTask } from './orcaUiAssignment.js';
import type { DispatchWorkerTaskResult, OrcaWorkerEffort } from './orcaTeamService.js';
import type {
  OrcaTeamSnapshot,
  OrcaWorkerCreateInTeamParams,
  OrcaWorkerCreateParams,
  OrcaWorkerCreationResult,
} from './orcaWorkerCreationService.js';
import {
  resolveDefaultOrcaWorkerPermissionMode,
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';

export const ORCA_WORKER_READY_MESSAGE =
  '[系统] Orca Worker 已就绪，当前没有待执行任务。不要调用任何工具来等待、观察或轮询 Lead。只回复一句简短确认并立即结束本轮；Lead 后续会主动发送任务。';

function canRetryInitialTask(result: DispatchWorkerTaskResult | undefined): boolean {
  if (!result || result.dispatched || result.queued) return false;
  const outcome = result.dispatchOutcome;
  if (outcome.kind === 'session-dispatch') return outcome.reason === 'provider-rejected-before-dispatch';
  // SEND_FAILED also covers exceptions without a receipt. Never replay those.
  return outcome.code === 'HOST_NOT_READY' || outcome.code === 'SESSION_RUNNING'
    || outcome.code === 'SESSION_NOT_FOUND' || outcome.code === 'LAZY_CREATE_FAILED';
}

/** 开启协同时的一次性入参；负责把 UI/MCP 的 worker 偏好归一到 worker 创建内核。 */
export interface OrcaEnableTeamParams {
  leadSessionId: string;
  admittedLeadAgentKind?: EngineKind;
  /** 'acp' = 插件引擎 Worker(providerId 指出是哪一个)。 */
  workerAgent: EngineKind;
  role?: string;
  label?: string;
  model?: string;
  modelGroup?: string;
  effort?: OrcaWorkerEffort;
  fast?: boolean | 'ultrafast';
  /** 显式选定的模型来源;语义见 OrcaWorkerCreateParams.providerId。 */
  providerId?: string | null;
  delegateTask?: string;
  /** UI 新建 Lead 时先建 Worker，把首任务留到 Lead 首条输入可查询后再派。 */
  deferDelegateTask?: boolean;
  /** 本次首个 Worker 权限；缺省读取 Worker 创建偏好。显式值同时更新后续默认。 */
  workerPermissionMode?: OrcaWorkerPermissionMode;
  /** 首个 Worker 放到同账号另一台电脑运行；语义见 OrcaWorkerCreateParams.executionDeviceId。 */
  executionDeviceId?: string;
  /** 显式工作目录；本机可选项目，指定运行设备时为那台电脑上的路径。 */
  workingDir?: string;
  worktree?: OrcaWorkerCreateParams['worktree'];
  workerDialogue?: true;
  /** 首个 Worker 绑定的已有伙伴 id（可选）。 */
  botId?: string;
  /** 从伙伴主对话发起协同时携带的来源上下文摘要（可选，注入首个 Worker 派单提示）。 */
  sourceContextHandoff?: string;
  /** 首个 Worker 的 Agent 所在位置(远程供应商)；语义见 OrcaWorkerCreateParams.agentDeviceId。 */
  agentDeviceId?: string | null;
}

/** MCP start_team 只建立 lead team，不创建 worker；worker 后续由 create_worker 添加。 */
export interface OrcaStartTeamParams {
  leadSessionId: string;
  admittedLeadAgentKind?: EngineKind;
  /** Worker 创建默认权限；缺省沿用当前偏好（完全访问 Lead 默认完全访问），显式值会更新偏好。 */
  workerPermissionMode?: OrcaWorkerPermissionMode;
  /** 为 false 时只对当前 Team 生效，不改写全局 Worker 创建偏好。 */
  persistWorkerPermissionMode?: boolean;
}

/** lifecycle 内部统一使用 INTERNAL 承载依赖异常，adapter 再决定 IPC/MCP 如何翻译。 */
type OrcaInternalFailure = {
  ok: false;
  errorCode: 'INTERNAL';
  message: string;
};

/** start_team 的领域结果；reused 表示复用已有 active team，并已刷新 lead 运行态。 */
export type OrcaStartTeamResult =
  | {
      ok: true;
      teamId: string;
      workerPermissionMode: OrcaWorkerPermissionMode;
      reused?: boolean;
    }
  | OrcaInternalFailure;

/** enable_collab_mode 的领域结果，保留初始任务派发 outcome 供 IPC/MCP 区分 created-but-not-dispatched。 */
export type OrcaEnableTeamResult =
  | {
      ok: true;
      teamId: string;
      workerSessionId: string;
      workerId: string;
      dispatched: boolean;
      /** 由 Worker 所在主机生成，供后续 history gate 避免跨设备时钟偏差。 */
      uiAssignmentSnapshotBeforeMs: number;
      workerPermissionMode: OrcaWorkerPermissionMode;
      dispatchOutcome?: DispatchWorkerTaskResult['dispatchOutcome'];
    }
  | Extract<OrcaWorkerCreationResult, { ok: false }>
  | {
      ok: false;
      errorCode: 'ALREADY_EXISTS' | 'INTERNAL' | 'INVALID_PARAMS';
      message: string;
    };

/** lifecycle service 的 I/O 边界；register.ts 只负责注入 DB、Maker session 与广播能力。 */
export interface OrcaLifecycleDeps {
  getActiveTeamByLead(leadSessionId: string): Promise<OrcaTeamSnapshot | null>;
  createActiveTeam(leadSessionId: string): Promise<OrcaTeamSnapshot>;
  /** 持久化团队创建时显式指定的 Worker 权限；null 清除。旧宿主可缺省。 */
  setTeamWorkerPermissionMode?(teamId: string, mode: OrcaWorkerPermissionMode | null): Promise<void>;
  /** #3555:active team 是否为初始化中断遗留的孤儿(零 worker 行且无存活创建 reservation)。 */
  isOrphanedTeamInit(teamId: string): Promise<boolean>;
  getWorkerPermissionMode(): OrcaWorkerPermissionMode;
  /** Lead 会话当前权限档；返回 `bypassPermissions` 时未显式指定权限的协同 Worker 默认完全访问。 */
  getLeadPermissionMode?(leadSessionId: string): Promise<string | null | undefined> | string | null | undefined;
  /** Host-only per-call provenance, captured with the permission before lifecycle I/O. */
  getWorkerPermissionModeOverride?(leadSessionId: string): Promise<{
    permissionMode?: OrcaWorkerPermissionMode;
    assertCurrent: () => Promise<void>;
  }>;
  setWorkerPermissionMode(workerPermissionMode: OrcaWorkerPermissionMode): void | Promise<void>;
  createWorkerInTeam(params: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>,
    onCreated?: (assertCreatedCurrent: () => Promise<void>) => void): Promise<OrcaWorkerCreationResult>;
  notifyBotJoinedCollab?(params: { botId: string; leadSessionId: string; workerSessionId: string }): Promise<void>;
  dispatchWorkerTask(params: {
    targetSessionId: string;
    message: string;
    initialTaskClientId?: string;
    imagePaths?: string[];
    dispatchMeta: {
      source: string;
      context: string;
    };
  }, assertCurrent?: () => Promise<void>): Promise<DispatchWorkerTaskResult>;
  markTeamEnded(teamId: string, status: 'completed' | 'cancelled' | 'failed'): Promise<void>;
  setSessionOrcaRole(sessionId: string, role: 'lead' | null): Promise<void>;
  clearKnownNonOrcaSession(sessionId: string): void;
  setLeadVendorOptions(params: {
    leadSessionId: string;
    teamId: string;
    newTeam?: true;
    admittedLeadAgentKind?: EngineKind;
    workerId?: string;
    workerSessionId?: string;
  }): Promise<void>;
  clearLeadVendorOptions(leadSessionId: string): Promise<void>;
  sendWorkerReadyPlaceholder(params: {
    workerSessionId: string;
    agentKind: EngineKind;
    entrypoint: 'create_worker' | 'enable_collab_mode';
    context: string;
  }, assertCurrent?: () => Promise<void>): Promise<void>;
  rollbackCreatedWorker(params: { workerId: string; workerSessionId: string }): Promise<void>;
  promoteSideChatLead?(leadSessionId: string, teamId: string, workerId: string, assertCurrent?: () => Promise<void>): Promise<void>;
  broadcastSessionCreated(sessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
}

/** 协同生命周期入口，集中处理 start_team、enable_collab_mode 和 create_worker 的补偿顺序。 */
export interface OrcaLifecycleService {
  /** 查询 Lead 当前权限档（供 start_team 权限门禁复用，与默认 Worker 权限解析同源）。 */
  getLeadPermissionMode?(leadSessionId: string): Promise<string | null | undefined> | string | null | undefined;
  /** Host-only admission check; kept inside native work and its existing compensation. */
  startTeam(params: OrcaStartTeamParams, assertCurrent?: () => Promise<void>): Promise<OrcaStartTeamResult>;
  createWorker(params: OrcaWorkerCreateRequest): Promise<OrcaWorkerCreationResult>;
  enableTeam(params: OrcaEnableTeamParams): Promise<OrcaEnableTeamResult>;
}

function internalFailure(err: unknown): OrcaInternalFailure {
  return {
    ok: false,
    errorCode: 'INTERNAL',
    message: err instanceof Error ? err.message : String(err),
  };
}

function normalizeEnableParams(params: OrcaEnableTeamParams): OrcaWorkerCreateParams {
  const delegateTask = params.delegateTask?.trim() || undefined;
  const role = params.role?.trim() || 'developer';
  const explicitLabel = params.label !== undefined ? params.label.trim() : undefined;
  return {
    leadSessionId: params.leadSessionId,
    role,
    label: explicitLabel ?? createDefaultWorkerLabel(role),
    agent: params.workerAgent,
    model: params.model?.trim() || undefined,
    modelGroup: params.modelGroup,
    effort: params.effort,
    fast: params.fast,
    providerId: params.providerId,
    initialTask: delegateTask,
    ...(params.executionDeviceId
      ? {
          executionDeviceId: params.executionDeviceId,
        }
      : {}),
    ...(params.workingDir !== undefined ? { workingDir: params.workingDir } : {}),
    ...(params.workerDialogue !== undefined ? { workerDialogue: params.workerDialogue } : {}),
    ...(params.worktree ? { worktree: params.worktree } : {}),
    ...(params.botId !== undefined ? { botId: params.botId } : {}),
    ...(params.agentDeviceId !== undefined ? { agentDeviceId: params.agentDeviceId } : {}),
  };
}

function createDefaultWorkerLabel(role: string): string {
  return role
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'worker';
}

function validateEnableParams(normalized: OrcaWorkerCreateParams): Extract<OrcaEnableTeamResult, { ok: false }> | null {
  if (normalized.role.length < 1 || normalized.role.length > 32) {
    return { ok: false, errorCode: 'INVALID_PARAMS', message: 'role must be 1-32 chars' };
  }
  const label = normalizeOrcaWorkerLabel(normalized.label);
  if (!label.ok) {
    return { ok: false, errorCode: 'INVALID_PARAMS', message: label.message };
  }
  return null;
}

function hasNonEmptyInitialTask(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function createOrcaLifecycleService(deps: OrcaLifecycleDeps): OrcaLifecycleService {
  // #3555 review(并发误判竞态):本进程正在初始化的 team(已 createActiveTeam、
  // worker/reservation 尚未落地)绝不能被并发的 enableTeam 判为孤儿收口——
  // 否则先到的请求会把 worker 写进已被标 failed 的 team,返回成功但 worker
  // 不出现在 active team 列表。in-flight 集合覆盖同进程全部并发窗口(含长
  // 初始化);跨进程残余由 store 侧孤儿判定的最小年龄地板兜底。
  const initializingTeamIds = new Set<string>();
  const dispatchSource = 'maker-ipc/collab';

  async function workerPermissionModeForCreate(
    leadSessionId: string,
    explicitMode: OrcaWorkerPermissionMode | undefined,
    override: Awaited<ReturnType<NonNullable<OrcaLifecycleDeps['getWorkerPermissionModeOverride']>>> | undefined,
    options?: {
      teamId?: string;
      /** 团队记录里持久化的显式权限；跨重启仍生效。 */
      teamWorkerPermissionMode?: OrcaWorkerPermissionMode | null;
      persistPreference?: boolean;
    },
  ): Promise<{ workerPermissionMode: OrcaWorkerPermissionMode; assertCurrent?: () => Promise<void> }> {
    if (override?.permissionMode !== undefined) return { workerPermissionMode: override.permissionMode, assertCurrent: override.assertCurrent };
    if (explicitMode === undefined) {
      if (options?.teamWorkerPermissionMode) {
        return { workerPermissionMode: options.teamWorkerPermissionMode, assertCurrent: override?.assertCurrent };
      }
      const leadPermissionMode = await deps.getLeadPermissionMode?.(leadSessionId);
      await override?.assertCurrent();
      return {
        workerPermissionMode: resolveDefaultOrcaWorkerPermissionMode(
          deps.getWorkerPermissionMode(),
          leadPermissionMode,
        ),
        assertCurrent: override?.assertCurrent,
      };
    }
    const resolved = resolveOrcaWorkerPermissionMode(explicitMode);
    await override?.assertCurrent();
    if (options?.persistPreference !== false) {
      await deps.setWorkerPermissionMode(resolved);
    }
    return { workerPermissionMode: resolved, assertCurrent: override?.assertCurrent };
  }

  async function dispatchInitialTask(params: {
    workerSessionId: string;
    message: string | undefined;
    initialTaskClientId?: string;
    imagePaths?: string[];
    context: string;
  }, assertCurrent?: () => Promise<void>): Promise<DispatchWorkerTaskResult | undefined> {
    if (!params.message) return undefined;
    // The dispatcher maps accepted cancellation to a send result. Remember only
    // this call's authorization failure so cleanup runs after its locks release.
    // A queued callback may run later: it rejects that input, not the Worker.
    let rejected: { error: unknown } | undefined;
    const assertAccepted = assertCurrent ? async () => {
      try {
        await assertCurrent();
      } catch (error) {
        rejected = { error };
        throw error;
      }
    } : undefined;
    try {
      const result = await deps.dispatchWorkerTask({
        targetSessionId: params.workerSessionId,
        message: params.message,
        ...(params.initialTaskClientId ? { initialTaskClientId: params.initialTaskClientId } : {}),
        ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
        dispatchMeta: {
          source: dispatchSource,
          context: params.context,
        },
      }, assertAccepted);
      if (!result.queued && rejected) throw rejected.error;
      return result;
    } catch {
      if (rejected) throw rejected.error;
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure(
            'SEND_FAILED',
            `Collab delegate send failed before vendor dispatch: ${params.context}`,
          ),
          source: dispatchSource,
          context: params.context,
        },
      };
    }
  }

  async function createWorker(params: OrcaWorkerCreateRequest): Promise<OrcaWorkerCreationResult> {
    const override = await deps.getWorkerPermissionModeOverride?.(params.leadSessionId);
    const team = await deps.getActiveTeamByLead(params.leadSessionId);
    await override?.assertCurrent();
    if (!team) {
      return { ok: false, errorCode: 'NOT_FOUND', message: 'no active team for this lead' };
    }
    const { workerPermissionMode, assertCurrent } = await workerPermissionModeForCreate(
      params.leadSessionId,
      params.workerPermissionMode,
      override,
      {
        teamId: team.id,
        teamWorkerPermissionMode: params.followsWorkerPermissionDefault
          ? null
          : (team.workerPermissionMode ?? null),
      },
    );
    const initialTask = hasNonEmptyInitialTask(params.initialTask) ? params.initialTask : undefined;
    let assertCreatedCurrent = assertCurrent;
    const created = await deps.createWorkerInTeam({
      ...params,
      teamId: team.id,
      workerPermissionMode,
    }, assertCurrent, guard => { assertCreatedCurrent = guard; });
    if (!created.ok) return created;
    try {
      await assertCreatedCurrent?.();
    } catch (err) {
      await deps.rollbackCreatedWorker(created).catch(() => undefined);
      return internalFailure(err);
    }

    let dispatchResult: DispatchWorkerTaskResult | undefined;
    try {
      if (initialTask) {
        const task = {
          workerSessionId: created.workerSessionId,
          message: initialTask,
          ...(params.retryRejectedInitialTask ? { initialTaskClientId: createId() } : {}),
          ...(params.initialTaskImages ? { imagePaths: params.initialTaskImages } : {}),
          context: `create_worker/${created.workerSessionId}/initial_task`,
        };
        dispatchResult = await dispatchInitialTask(task, assertCreatedCurrent);
        // Only retry an explicit pre-dispatch rejection. An exception, remote
        // acknowledgement loss, or queued input can all hide a successful send.
        if (params.retryRejectedInitialTask && canRetryInitialTask(dispatchResult)) {
          await assertCreatedCurrent?.();
          dispatchResult = await dispatchInitialTask(task, assertCreatedCurrent);
        }
        // SEND_FAILED is also used for exceptions after handing input to an
        // adapter. A missing acknowledgement cannot prove the worker is idle.
        if (params.retryRejectedInitialTask && dispatchResult?.dispatchOutcome.kind === 'host-send'
          && dispatchResult.dispatchOutcome.code === 'SEND_FAILED' && !dispatchResult.dispatchOutcome.rejectedBeforeDispatch) {
          dispatchResult = { dispatched: false, dispatchOutcome: {
            ...dispatchResult.dispatchOutcome, code: 'DELIVERY_UNKNOWN',
            message: 'Initial task delivery could not be confirmed.',
          } };
        }
      } else {
        await deps.sendWorkerReadyPlaceholder({
          workerSessionId: created.workerSessionId,
          agentKind: created.resolved.agent,
          entrypoint: 'create_worker',
          context: `create_worker/${created.workerSessionId}/worker-ready-placeholder`,
        }, assertCreatedCurrent);
      }
    } catch (err) {
      await deps.rollbackCreatedWorker(created).catch(() => undefined);
      return internalFailure(err);
    }
    await deps.promoteSideChatLead?.(params.leadSessionId, team.id, created.workerId, assertCreatedCurrent);
    if (params.botId && !created.executionDeviceId) {
      void deps.notifyBotJoinedCollab?.({
        botId: params.botId, leadSessionId: params.leadSessionId, workerSessionId: created.workerSessionId,
      }).catch(() => undefined);
    }
    deps.broadcastSessionCreated(created.workerSessionId);
    deps.broadcastOrcaWorkerChanged(params.leadSessionId);
    return {
      ...created,
      ...(initialTask ? { dispatched: dispatchResult?.dispatched ?? false } : {}),
      ...(dispatchResult ? { dispatchOutcome: dispatchResult.dispatchOutcome } : {}),
      ...(dispatchResult?.queued === true ? { queuedMessageId: dispatchResult.queuedMessageId } : {}),
    };
  }

  async function failCreatedTeam(params: {
    teamId: string;
    leadSessionId: string;
    workerId?: string;
    workerSessionId?: string;
    clearLeadVendorOptions?: boolean;
    err?: unknown;
    failure?: Extract<OrcaEnableTeamResult, { ok: false }>;
  }): Promise<Extract<OrcaEnableTeamResult, { ok: false }>> {
    if (params.workerId && params.workerSessionId) {
      await deps.rollbackCreatedWorker({
        workerId: params.workerId,
        workerSessionId: params.workerSessionId,
      }).catch(() => undefined);
    }
    await deps.markTeamEnded(params.teamId, 'failed').catch(() => undefined);
    await deps.setSessionOrcaRole(params.leadSessionId, null).catch(() => undefined);
    if (params.clearLeadVendorOptions) {
      await deps.clearLeadVendorOptions(params.leadSessionId).catch(() => undefined);
    }
    return params.failure ?? internalFailure(params.err);
  }

  async function failCreatedTeamOnly(params: {
    teamId: string;
    leadSessionId: string;
    err: unknown;
  }): Promise<Extract<OrcaStartTeamResult, { ok: false }>> {
    await deps.markTeamEnded(params.teamId, 'failed').catch(() => undefined);
    await deps.setSessionOrcaRole(params.leadSessionId, null).catch(() => undefined);
    await deps.clearLeadVendorOptions(params.leadSessionId).catch(() => undefined);
    return internalFailure(params.err);
  }

  async function activateLeadTeam(params: {
    leadSessionId: string;
    teamId: string;
    newTeam?: true;
    admittedLeadAgentKind?: EngineKind;
  }, assertCurrent: () => Promise<void>): Promise<void> {
    await deps.setSessionOrcaRole(params.leadSessionId, 'lead');
    await assertCurrent();
    deps.clearKnownNonOrcaSession(params.leadSessionId);
    await deps.setLeadVendorOptions(params);
  }

  async function startTeam(params: OrcaStartTeamParams, assertCurrent?: () => Promise<void>): Promise<OrcaStartTeamResult> {
    const override = await deps.getWorkerPermissionModeOverride?.(params.leadSessionId);
    const existing = await deps.getActiveTeamByLead(params.leadSessionId);
    await assertCurrent?.();
    await override?.assertCurrent();
    const admission = await workerPermissionModeForCreate(
      params.leadSessionId,
      params.workerPermissionMode,
      override,
      {
        teamId: existing?.id,
        teamWorkerPermissionMode: existing?.workerPermissionMode ?? null,
        persistPreference: params.persistWorkerPermissionMode,
      },
    );
    const { workerPermissionMode } = admission;
    const assertAdmission = async () => {
      await assertCurrent?.();
      await admission.assertCurrent?.();
    };
    await assertAdmission();
    if (existing) {
      try {
        await activateLeadTeam({ leadSessionId: params.leadSessionId, teamId: existing.id }, assertAdmission);
        await assertAdmission();
      } catch (err) {
        return internalFailure(err);
      }
      if (params.workerPermissionMode !== undefined && override?.permissionMode === undefined) {
        await deps.setTeamWorkerPermissionMode?.(existing.id, workerPermissionMode);
      }
      return { ok: true, teamId: existing.id, workerPermissionMode, reused: true };
    }

    const team = await deps.createActiveTeam(params.leadSessionId);
    initializingTeamIds.add(team.id);
    try {
      await assertAdmission();
      await activateLeadTeam({ leadSessionId: params.leadSessionId, teamId: team.id, newTeam: true, admittedLeadAgentKind: params.admittedLeadAgentKind }, assertAdmission);
      await assertAdmission();
    } catch (err) {
      return failCreatedTeamOnly({ teamId: team.id, leadSessionId: params.leadSessionId, err });
    } finally {
      initializingTeamIds.delete(team.id);
    }
    if (params.workerPermissionMode !== undefined && override?.permissionMode === undefined) {
      await deps.setTeamWorkerPermissionMode?.(team.id, workerPermissionMode);
    }
    return { ok: true, teamId: team.id, workerPermissionMode };
  }

  async function enableTeam(params: OrcaEnableTeamParams): Promise<OrcaEnableTeamResult> {
    const normalized = normalizeEnableParams(params);
    const validationFailure = validateEnableParams(normalized);
    if (validationFailure) return validationFailure;
    const { workerPermissionMode, assertCurrent } = await workerPermissionModeForCreate(
      params.leadSessionId,
      params.workerPermissionMode,
      await deps.getWorkerPermissionModeOverride?.(params.leadSessionId),
    );
    let assertCreatedCurrent = assertCurrent;

    const existing = await deps.getActiveTeamByLead(params.leadSessionId);
    await assertCurrent?.();
    if (existing) {
      // #3555:初始化补偿依赖原进程的 finally / failCreatedTeam,跨进程不原子——
      // 进程在 createActiveTeam 之后、worker 落地之前退出会遗留 active 空团队,
      // 此后每次启用都撞 ALREADY_EXISTS,永久阻塞。零 worker 行(任意状态)且无
      // 存活创建 reservation 的 team 不可能承载用户状态,按 failed 收口后继续本
      // 次启用;判定失败时保守维持 ALREADY_EXISTS,绝不误收可能有内容的 team。
      const orphaned = initializingTeamIds.has(existing.id)
        ? false
        : await deps.isOrphanedTeamInit(existing.id).catch(() => false);
      await assertCurrent?.();
      if (!orphaned) {
        return {
          ok: false,
          errorCode: 'ALREADY_EXISTS',
          message: `lead session already has active orca team ${existing.id}`,
        };
      }
      await deps.markTeamEnded(existing.id, 'failed');
      await assertCurrent?.();
    }

    const team = await deps.createActiveTeam(params.leadSessionId);
    initializingTeamIds.add(team.id);
    let created: OrcaWorkerCreationResult;
    try {
      await assertCurrent?.();
      created = await deps.createWorkerInTeam({
        ...normalized,
        teamId: team.id,
        workerPermissionMode,
      }, assertCurrent, guard => { assertCreatedCurrent = guard; });
    } catch (err) {
      return failCreatedTeam({ teamId: team.id, leadSessionId: params.leadSessionId, err });
    } finally {
      // worker 行(或其失败补偿)落地后,后续判定交还给持久化状态。
      initializingTeamIds.delete(team.id);
    }
    if (!created.ok) {
      return failCreatedTeam({
        teamId: team.id,
        leadSessionId: params.leadSessionId,
        failure: created,
      });
    }

    let leadVendorOptionsSet = false;
    try {
      await assertCreatedCurrent?.();
      await deps.setSessionOrcaRole(params.leadSessionId, 'lead');
      deps.clearKnownNonOrcaSession(params.leadSessionId);
      await deps.setLeadVendorOptions({
        leadSessionId: params.leadSessionId,
        teamId: team.id,
        newTeam: true,
        admittedLeadAgentKind: params.admittedLeadAgentKind,
        workerId: created.workerId,
        workerSessionId: created.workerSessionId,
      });
      leadVendorOptionsSet = true;
      await assertCreatedCurrent?.();
    } catch (err) {
      return failCreatedTeam({
        teamId: team.id,
        leadSessionId: params.leadSessionId,
        workerId: created.workerId,
        workerSessionId: created.workerSessionId,
        clearLeadVendorOptions: leadVendorOptionsSet,
        err,
      });
    }

    let dispatchResult: DispatchWorkerTaskResult | undefined;
    try {
      if (normalized.initialTask && !params.deferDelegateTask) {
        dispatchResult = await dispatchInitialTask({
          workerSessionId: created.workerSessionId,
          // 远端 Worker 没有读取 Lead 历史的 Worker 桥，只发任务原文。
          message: created.executionDeviceId
            ? normalized.initialTask
            : buildUiAssignmentInitialTask({
                leadSessionId: params.leadSessionId,
                initialTask: normalized.initialTask,
                ...(params.sourceContextHandoff ? { sourceContextHandoff: params.sourceContextHandoff } : {}),
              }),
          context: `enable_collab_mode/${created.workerSessionId}/delegate_task`,
        }, assertCreatedCurrent);
      } else {
        await deps.sendWorkerReadyPlaceholder({
          workerSessionId: created.workerSessionId,
          agentKind: created.resolved.agent,
          entrypoint: 'enable_collab_mode',
          context: `enable_collab_mode/${created.workerSessionId}/worker-ready-placeholder`,
        }, assertCreatedCurrent);
      }
    } catch (err) {
      return failCreatedTeam({
        teamId: team.id,
        leadSessionId: params.leadSessionId,
        workerId: created.workerId,
        workerSessionId: created.workerSessionId,
        clearLeadVendorOptions: true,
        err,
      });
    }

    await deps.promoteSideChatLead?.(params.leadSessionId, team.id, created.workerId, assertCreatedCurrent);
    if (params.botId && !created.executionDeviceId) {
      void deps.notifyBotJoinedCollab?.({
        botId: params.botId, leadSessionId: params.leadSessionId, workerSessionId: created.workerSessionId,
      }).catch(() => undefined);
    }
    deps.broadcastSessionCreated(created.workerSessionId);
    deps.broadcastOrcaWorkerChanged(params.leadSessionId);
    return {
      ok: true,
      teamId: team.id,
      workerSessionId: created.workerSessionId,
      workerId: created.workerId,
      dispatched: dispatchResult?.dispatched ?? false,
      uiAssignmentSnapshotBeforeMs: Date.now(),
      workerPermissionMode,
      ...(dispatchResult ? { dispatchOutcome: dispatchResult.dispatchOutcome } : {}),
    };
  }

  return {
    ...(deps.getLeadPermissionMode ? { getLeadPermissionMode: deps.getLeadPermissionMode } : {}),
    startTeam,
    createWorker,
    enableTeam,
  };
}
