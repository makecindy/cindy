import { resolveWorkerCreationDefaults, type OrcaWorkerCreateRequest, type WorkerDefaultsResolution } from './orcaWorkerDefaults';
import type { OrcaRemoteWorkerCompanionSummary } from '@cindy/device-link';
import type { WorkerCreationSelection } from '../../shared/workerCreationSelection';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES, type WorkerWorktreeRequest, type WorkerOwnedWorktree, type WorkerWorktreeSourceSelection } from '../../shared/orca-worker-project';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import { isCodexGatewayWireModel, type AuthStrategy, type CatalogModel, type ProviderAccess } from '@cindy/model-providers';
import { normalizeOrcaWorkerLabel, normalizeOrcaWorkerRole, orcaWorkerSessionTitle } from '@cindy/maker-shared/orca-team';
import path from 'node:path';
import { revokedWorkerModelAccess } from './orcaServiceFailure.js';

import { isCredentialModeSwitchBusyError } from '../maker-host/credentialSwitchError.js';
import { isSubscriptionDirectModel } from '../../shared/subscriptionModels.js';
import { isDisallowedPluginEngineDeviceId } from './pluginEngineSessionAdmission.js';
import type { DispatchWorkerTaskResult, OrcaWorkerEffort, OrcaWorkerStatus } from './orcaTeamService.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import type { ModelGroupSessionStart } from '../model-groups/sessionStart.js';
import type { OrcaRemoteWorkerProxySessionSeed } from '../localDb/client/tx/types.js';
import {
  resolveDefaultOrcaWorkerPermissionMode,
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';

/** active team 的最小快照；创建 service 不直接持有 Drizzle row。 */
export interface OrcaTeamSnapshot {
  id: string;
  leadSessionId: string;
  /** 团队创建时显式指定的 Worker 权限；缺省/ null = 未显式选择。 */
  workerPermissionMode?: OrcaWorkerPermissionMode | null;
}

/** 解析 worker 默认 model/effort/fastMode 所需的 lead session 字段。 */
export interface OrcaLeadSessionSnapshot {
  id: string;
  agentKind: EngineKind;
  workspaceKind: 'project' | 'dialogue';
  workingDir: string | null;
  model: string;
  effort: string | null;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  providerId: string | null;
  /**
   * lead 的 SSH 远端 host id;非空时 worker 必须继承 (在同一个远端跑),
   * 否则 worker 会以远端 workingDir 在本机 spawn —— 指向不存在或同名的
   * 本机目录。null = 本地 lead,worker 也是本地。
   */
  remoteHostId: string | null;
  /**
   * lead 的 Agent 在同账号另一台电脑上运行时那台电脑的设备 id(或分享 `share:<id>`)。Worker 未指定
   * 自己的位置时跟它一样(Agent 同样在那台运行，模型与来源按那台的目录选)；任务与文件都在本机。
   * 缺省 = Agent 在本机。
   */
  agentDeviceId?: string | null;
  /**
   * Lead 归在供应商组里时那个组那一项：组在本机时 `agentDeviceId` 为 null，组在同账号另一台电脑上时是那台；
   * `providerId` 是组所在电脑上的供应商 id。跟 Lead 的 Worker 跟的是这个组(由组选电脑、出问题时换电脑)，
   * 而不是 Lead 这次落到的那台。缺省 = Lead 不归组。
   */
  providerGroupEntry?: { agentDeviceId: string | null; providerId: string } | null;
}

export interface OrcaLeadSessionRowInput {
  id: string;
  agentKind: EngineKind;
  workspaceKind: 'project' | 'dialogue';
  workingDir: string | null;
  model: string;
  effort: string | null;
  permissionMode: string;
  fastMode?: boolean | 'ultrafast' | null;
  providerId?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

/**
 * 将持久化的 Lead session 行转换为 `createWorker` 使用的快照。
 *
 * 插件引擎 (`acp`) Lead 必须保留 `model` 与 `providerId`，这样它省略 `provider_id` 或 `model`
 * 创建 `acp` Worker 时才能正确继承所属引擎与模型；内置 Worker 路径各自按 `lead.agentKind !== 'acp'`
 * 隔离，不会误继承插件引擎的 `model`/`providerId`/`effort`/`fastMode`。`effort` 与 `fastMode`
 * 对 `acp` Lead 清空（插件引擎档位按模型独立声明，且无 Fast 模式）。
 */
export function buildOrcaLeadSessionSnapshot(
  leadRow: OrcaLeadSessionRowInput,
  providerGroupEntry?: Pick<OrcaLeadSessionSnapshot, 'providerGroupEntry'>,
): OrcaLeadSessionSnapshot {
  const isAcpLead = leadRow.agentKind === 'acp';
  return {
    ...(isAcpLead ? {} : providerGroupEntry),
    id: leadRow.id,
    agentKind: leadRow.agentKind,
    workspaceKind: leadRow.workspaceKind,
    workingDir: leadRow.workingDir,
    model: leadRow.model,
    effort: isAcpLead ? '' : leadRow.effort,
    permissionMode: leadRow.permissionMode,
    fastMode: isAcpLead ? false : (leadRow.fastMode ?? false),
    providerId: leadRow.providerId ?? null,
    remoteHostId: leadRow.remoteHostId ?? null,
    ...(leadRow.agentDeviceId && !leadRow.remoteHostId ? { agentDeviceId: leadRow.agentDeviceId } : {}),
  };
}

/** worker limit 与 duplicate label 校验只需要 worker 的身份、label 与占槽状态。 */
export interface OrcaWorkerListSnapshot {
  id: string;
  label: string | null;
  status: OrcaWorkerStatus;
}

/**
 * New Maker 面板传来的按 agent 默认值缓存；undefined/null 都表示继续 fallback，
 * providerId 的空串或纯空白也按未选择处理。
 */
export interface OrcaWorkerDefaultsSnapshot {
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  providerId?: string | null;
}

/** Worker 创建前所需的已连接供应商最小视图。 */
export interface OrcaWorkerProviderSnapshot {
  id: string;
  name: string;
  models: readonly string[];
  access?: ProviderAccess;
  /** Non-secret picker metadata for automation model discovery, scoped to this source. */
  modelDetailsByModel?: Readonly<Record<string, Pick<CatalogModel,
    'description' | 'contextWindow' | 'efforts' | 'defaultEffort' | 'effortsUnknown' | 'supportsFastMode'
    | 'supportsUltrafastMode' | 'supportsToolCalls' | 'cost' | 'currency' | 'costDiscount' | 'displayPricing'
  >>>;
  /**
   * 运行 model id 对应的 Model Registry 稳定身份。缺失表示目录无法证明该路由 model
   * 与规范身份相同；这种情况下只能使用精确 ID，不能仅凭后缀推断 managed alias。
   */
  registryIdentityByModel?: Readonly<Record<string, string>>;
  /**
   * 该来源下 supportsFastMode 的模型 id 集合。Fast 能力是 per-(provider, model) 的,
   * 同 id 模型在不同来源可分叉;缺省 = 该快照来源未提供 Fast 元数据,Fast 判定
   * 回落拍平清单解析(兼容旧组装方,不整体压灭 Fast)。
   */
  fastModels?: readonly string[];
  ultrafastModels?: readonly string[];
  /**
   * 该来源下各模型的 effort 元数据。effort 档位同样是 per-(provider, model) 的:
   * 自定义来源追加同 id 模型时不经过基础目录的跨来源一致性校验,efforts /
   * defaultEffort 可与拍平清单的首见条目分叉;缺省 = 该快照来源未提供 effort
   * 元数据,effort 归一保留拍平清单解析(兼容旧组装方)。
   */
  effortMetaByModel?: Readonly<
    Record<
      string,
      { efforts: readonly string[]; defaultEffort: string | null; effortsUnknown?: boolean }
    >
  >;
  /** true 表示该来源必须写入 session provider store 才能注入自己的 API key/OAuth token。 */
  requiresExplicitRoute?: boolean;
  /**
   * Local execution required for this provider/agent pair. Shares
   * isLocalOnlyProviderForAgent with the picker.
   */
  localOnlyForSsh?: boolean;
}

/** 自带凭证或明确无鉴权的第三方路由都不能回落到 worker/lead 的默认上游。 */
export function providerRouteRequiresExplicitSelection(
  authStrategy: AuthStrategy | undefined,
): boolean {
  return authStrategy === 'api-key-header'
    || authStrategy === 'oauth-token'
    || authStrategy === 'none';
}

/** 同一次 provider registry 快照派生出的可用性与默认模型路由，避免两次读取产生竞态。 */
export interface OrcaWorkerProviderRoutingContext {
  /**
   * SSH catalogs own both admission and defaults; never mix controller capabilities.
   * 运行 Agent 的另一台电脑的目录同理(本机目录里没有那台的模型)。
   */
  remoteCodexModels?: OrcaWorkerModelCapabilities[];
  /** 远端目录的 worker 默认值(缺省时沿用 SSH Codex 的默认规则)。 */
  remoteWorkerDefaults?: (lead: OrcaLeadSessionSnapshot, agent: AgentKind) => OrcaWorkerDefaultsSnapshot;
  availability: Record<AgentKind, OrcaWorkerProviderSnapshot[]>;
  resolveDefaultProviderIdForModel(agent: AgentKind, model: string): string | null;
}

/** worker 创建边界只依赖 model 的运行能力，不直接耦合完整 capabilities 类型。 */
export interface OrcaWorkerModelCapabilities {
  id: string;
  efforts?: readonly string[];
  defaultEffort?: string | null;
  /** true = 没有任何来源声明过档位,efforts 只是占位;显式档位交给引擎裁决而不是拒绝(#5535)。 */
  effortsUnknown?: boolean;
  supportsFastMode?: boolean;
}

/** 写入 orca_workers 的最小输入；createdAt/updatedAt 等 store 默认值仍由 store 负责。 */
export interface OrcaWorkerRecordInput {
  id: string;
  teamId: string;
  sessionId: string;
  status: OrcaWorkerStatus;
  label: string;
  role: string;
  focused: boolean;
}

/** create_worker 返回给 MCP 编排层的数量闸快照。 */
export interface OrcaWorkerLimitSnapshot {
  workerHardLimit: number;
  occupiedSlots: number;
  remainingSlots: number;
}

/**
 * 团队容量投影：只把上限与占用数换算成剩余，不做任何判定。
 * 判定只发生在创建闸（`createWorkerInTeam`），发送／派发／唤醒路径读不到上限。
 */
export function workerCapacitySnapshot(
  settings: { workerHardLimit: number },
  occupiedSlots: number,
): { hardLimit: number; occupiedSlots: number; remainingSlots: number } {
  return {
    hardLimit: settings.workerHardLimit,
    occupiedSlots,
    remainingSlots: Math.max(0, settings.workerHardLimit - occupiedSlots),
  };
}

/** create_worker 的稳定业务错误码，IPC 与 MCP adapter 各自翻译。 */
export type OrcaWorkerCreationErrorCode =
  | 'INVALID_PARAMS'
  | 'NOT_FOUND'
  | 'DUPLICATE_LABEL'
  | 'WORKER_CREATION_IN_PROGRESS'
  | 'WORKER_LIMIT_HARD_EXCEEDED'
  | 'BUDGET_MODEL_REQUIRES_API_MODE'
  | 'NO_PROVIDER_FOR_AGENT'
  | 'PROVIDER_ROUTE_UNAVAILABLE'
  | 'DEVICE_LINK_ACCESS_REVOKED'
  | 'BUSY'
  /** 指定的运行设备或 Worker 的 Agent 所在电脑离线、未开启远程控制或调用失败。 */
  | 'REMOTE_AGENT_DEVICE_UNREACHABLE'
  /** Worker 用的分享来的供应商已暂停 / 已不可用 / 暂时不可用。 */
  | 'REMOTE_AGENT_SHARE_PAUSED'
  | 'REMOTE_AGENT_SHARE_REMOVED'
  | 'REMOTE_AGENT_SHARE_UNAVAILABLE'
  | 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
  /** 指定的运行设备版本过旧，不支持协同远端 Worker。 */
  | 'UNSUPPORTED_CAPABILITY'
  | 'REMOTE_WORKDIR_NOT_FOUND'
  | 'REMOTE_WORKDIR_NOT_DIRECTORY'
  | 'REMOTE_WORKDIR_INVALID'
  | 'REMOTE_WORKDIR_UNAVAILABLE'
  | 'DELIVERY_UNKNOWN'
  | 'INTERNAL';

/** worker 创建结果保留首条派活 outcome，让调用方区分 created-but-not-dispatched。 */
export type OrcaWorkerCreationResult =
  | {
      ok: true;
      teamId: string;
      workerId: string;
      workerSessionId: string;
      workingDir: string;
      worktree?: WorkerOwnedWorktree;
      worktreeSource?: WorkerWorktreeSourceSelection;
      softLimitExceeded?: boolean;
      dispatched?: boolean;
      dispatchOutcome?: DispatchWorkerTaskResult['dispatchOutcome'];
      /** initial_task 入队(未直发)时回传:排队消息的可寻址句柄,供 lead 查看/修改/撤回。 */
      queuedMessageId?: string;
      limit?: OrcaWorkerLimitSnapshot;
      /** 在另一台电脑运行的 Worker 才有；workerSessionId 此时是本机代理任务。 */
      executionDeviceId?: string;
      defaults?: WorkerDefaultsResolution;
      resolved: {
        /** 'acp' = 插件引擎 Worker(providerId 指出是哪一个)。 */
        agent: EngineKind;
        model: string;
        effort: string | null;
        fastMode: boolean | 'ultrafast';
        providerId: string | null;
        modelGroup?: string;
        role: string;
        label: string;
        /** Worker 的 Agent 所在电脑；null = Worker 的任务所在电脑。 */
        agentDeviceId?: string | null;
        remoteHostId?: string | null;
      };
    }
  | {
      ok: false;
      errorCode: OrcaWorkerCreationErrorCode;
      message: string;
      limit?: OrcaWorkerLimitSnapshot;
    };

/** 普通 create_worker 入参，已由 IPC/MCP adapter 做过粗校验。 */
export interface OrcaWorkerCreateParams {
  leadSessionId: string;
  role: string;
  /**
   * 'acp' = 本机插件提供的执行引擎(docs/plans/acp-plugin-bridge.md)：providerId 必为 acp-plugin:<插件>:<引擎>，
   * 只在本机运行，不走内置模型目录与来源路由；可用 worktree。
   */
  agent: EngineKind;
  label: string;
  model?: string;
  effort?: OrcaWorkerEffort;
  fast?: boolean | 'ultrafast';
  /**
   * 显式选定的模型来源(标准模型选择面板的 per-worker 选择)。string = 显式来源,
   * 走下方精确 preflight 校验「已连接且提供该模型」,不满足即失败,不静默换路由;
   * undefined / null = 未显式选择,沿用兼容的 Lead / defaults 来源,否则解析并保存
   * 当前默认来源。Lead 已绑定但当前断连的来源会在创建前失败,不静默改走其它凭证。
   */
  providerId?: string | null;
  initialTask?: string;
  /** Model group on the task host. The concrete model is retained as a fallback. */
  modelGroup?: string;
  /** 可选, 随 initial_task 发给 worker 的本机图片绝对路径; 仅本机 worker。 */
  initialTaskImages?: string[];
  /** Batch admission owns one retry of a definitely rejected first input. */
  retryRejectedInitialTask?: boolean;
  /**
   * Existing absolute directory on the Worker's host; omission inherits Lead.
   * 指定运行设备时是那台电脑上的目录，缺省由那台按自身设置分配任务目录。
   */
  workingDir?: string;
  /** Explicit isolated dialogue on the Lead computer; omission retains legacy inheritance. */
  workerDialogue?: true;
  /** Local creation only; tools may omit the source revision to use the target HEAD. */
  worktree?: Partial<WorkerWorktreeRequest>;
  /** 显式值用于本次创建；缺省读取全局 Worker 创建偏好。 */
  workerPermissionMode?: OrcaWorkerPermissionMode;
  /**
   * 表单显示「跟随默认」时置 true：创建端按 Lead 权限与已保存偏好解析，
   * 不再用团队级显式权限替换，保证弹窗显示的权限就是实际创建的权限。
   */
  followsWorkerPermissionDefault?: true;
  /**
   * 运行设备：同账号另一台电脑的设备 id。指定时 Worker 的任务、目录与命令都在那台；
   * 缺省 = 与 Lead 的任务同一台。SSH Lead 不支持；远程 Agent Lead 可独立选工作电脑。
   */
  executionDeviceId?: string;
  /** 可选，直接以已有伙伴上岗为本次 Worker（复用其模型配置、记忆、Skill 与能力）。 */
  botId?: string;
  /**
   * Worker 的 Agent 在哪运行(远程供应商)，与普通任务的 `agentDeviceId` 同一含义：任务、目录与命令
   * 始终在 Lead 所在电脑，只有 Agent 在那台运行，模型与来源按那台允许被远程调用的目录选。
   * undefined = 与 Lead 相同(旧调用方与旧控制端的行为)；null = 任务所在电脑；string = 同账号另一台
   * 电脑的设备 id 或分享来的供应商(`share:<id>`)。SSH Lead 与运行设备 Worker 只接受 undefined / null。
   */
  agentDeviceId?: string | null;
}

/** 运行设备已建好任务；代理数据随后与 Worker 路由一起提交。 */
export type OrcaRemoteWorkerOpenResult =
  | {
      ok: true;
      proxySessionId: string;
      proxySession: OrcaRemoteWorkerProxySessionSeed;
      remoteSessionId: string;
      agent: EngineKind;
      model: string;
      workingDir: string;
      agentDeviceId?: string | null;
      providerId?: string | null;
      companion?: OrcaRemoteWorkerCompanionSummary;
    }
  | {
      ok: false;
      errorCode: Extract<OrcaWorkerCreationErrorCode,
        `REMOTE_AGENT_${string}` | 'DEVICE_LINK_ACCESS_REVOKED' | 'PROVIDER_ROUTE_UNAVAILABLE' | 'UNSUPPORTED_CAPABILITY' | 'INVALID_PARAMS' | 'NOT_FOUND' | 'DELIVERY_UNKNOWN' | 'INTERNAL' |
        'REMOTE_WORKDIR_NOT_FOUND' | 'REMOTE_WORKDIR_NOT_DIRECTORY' | 'REMOTE_WORKDIR_INVALID' | 'REMOTE_WORKDIR_UNAVAILABLE'>;
      message: string;
    };

/** enableOrca 已经创建 team 后，可复用同一 worker 创建内核。 */
export interface OrcaWorkerCreateInTeamParams extends OrcaWorkerCreateParams {
  teamId: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
}

/** creation service 的 I/O 边界；register.ts 负责把 DB、Maker 与 broadcast 注入进来。 */
export interface OrcaWorkerCreationDeps {
  getActiveTeamByLead(leadSessionId: string): Promise<OrcaTeamSnapshot | null>;
  listWorkersByLead(leadSessionId: string): Promise<OrcaWorkerListSnapshot[]>;
  isActiveWorkerStatus(status: OrcaWorkerStatus): boolean;
  withLeadSendLock?<T>(leadSessionId: string, operation: () => Promise<T>): Promise<T>;
  readCollaborationSettings(): { workerSoftLimit: number; workerHardLimit: number };
  getLeadSessionRow(leadSessionId: string): Promise<OrcaLeadSessionSnapshot | null>;
  getWorkerDefaults(agent: AgentKind): OrcaWorkerDefaultsSnapshot;
  modelGroupStart?: Pick<ModelGroupSessionStart, 'prepare'>;
  getCreationSelection?(): WorkerCreationSelection | null;
  getWorkerPermissionMode(): OrcaWorkerPermissionMode;
  /** Validate existence and target project policy before reserving or bootstrapping. */
  resolveWorkerWorkingDir(dir: string, lead: OrcaLeadSessionSnapshot): Promise<string>;
  resolveWorkerWorktreeSource?(directory: string, sourceBranch?: string, leadDirectory?: string | null): Promise<string | WorkerWorktreeSourceSelection>;
  getWorkerWorktree?(sessionId: string): WorkerOwnedWorktree | undefined;
  createWorkerWorktree?(sessionId: string, directory: string, sourceBranch: string): Promise<string>;
  discardWorkerWorktree?(sessionId: string): Promise<void>;
  getAvailableModels(agent: AgentKind): OrcaWorkerModelCapabilities[];
  /**
   * 从同一次 provider registry 读取构造 Worker 路由上下文。
   * availability 只保留已连接 provider 的最小视图；显式 model 的默认来源解析复用
   * model-providers 的 effectiveSourceIdForModel，避免在创建服务里复制供应商优先级。
   */
  getProviderRoutingContext(
    agent?: AgentKind,
    remoteHostId?: string | null,
    /**
     * Worker 的 Agent 在另一台电脑(或分享)运行时，按那台允许被远程调用的目录。读不到时抛错，
     * 消息带 `[REMOTE_AGENT_SHARE_*]` 前缀的按分享原因处理，其余按那台连不上。
     */
    agentDeviceId?: string | null,
  ): Promise<OrcaWorkerProviderRoutingContext>;
  /** 本机设备 id 判定：Worker 指向本机时按任务所在电脑处理。缺省 = 不判定。 */
  isSelfDeviceId?(deviceId: string): boolean;
  readClaudeApiKey(): string | null;
  reserveWorkerCreation(input: {
    reservationId: string;
    teamId: string;
    label: string;
    hardLimit: number;
    leaseMs: number;
  }): Promise<
    | { ok: true; occupiedSlotsBefore: number }
    | { ok: false; errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED' }
  >;
  renewWorkerCreationReservation(reservationId: string, leaseMs: number): Promise<boolean>;
  releaseWorkerCreationReservation(reservationId: string): Promise<void>;
  createId(): string;
  createSessionId(): string;
  buildCreateOptsWithStderr(opts: MakerSessionCreateOpts): MakerSessionCreateOpts;
  /**
   * 远端 session start 前置 (SSH 重连 / agent 安装 / codex daemon MCP 注入)。
   * remote lead 的 worker 继承了 remoteHostId,创建前必须走与本机
   * send/resume 相同的 ensure,否则远端 daemon 的协同 MCP 通道不就绪。
   * 可选:未注入时按本地创建处理 (测试与本地 lead 场景)。
   */
  ensureRemoteReadyForSessionStart?: (params: {
    createOpts: MakerSessionCreateOpts;
  }) => Promise<void>;
  allocateDialogueWorkspace?(sessionId: string, nowMs: number): string;
  bootstrapSession(opts: MakerSessionCreateOpts): Promise<{
    session: { id: string; agentKind: EngineKind };
    didInjectOrcaInstructions: boolean;
    didInjectProjectContext: boolean;
  }>;
  /**
   * 插件引擎 Worker 的准入，规则与在它上面新建任务相同：引擎此刻由本机或目标电脑/分享提供且可用，返回该引擎下实际使用的
   * 模型、思考深度('' = 引擎自己决定)与权限模式；不可用时抛错。缺省 = 不支持插件引擎 Worker。
   */
  admitPluginEngineWorker?(target: {
    providerId: string | null;
    model: string;
    effort?: unknown;
    permissionMode?: string | null;
    agentDeviceId?: string | null;
  }):
    | { model: string; effort: string; permissionMode: string }
    | Promise<{ model: string; effort: string; permissionMode: string }>;
  addOrUpdateWorker(worker: OrcaWorkerRecordInput): Promise<void>;
  markOrcaRoleIfNeeded(sessionId: string, role: 'worker'): Promise<void>;
  /** 可选：校验并读取伙伴的默认运行配置，用于 `botId` 创建 Worker 时自动补齐模型/引擎。 */
  resolveBotWorkerSpec?(botId: string): Promise<
    | {
        ok: true;
        botId: string;
        displayName: string;
        agent?: EngineKind;
        model?: string;
        providerId?: string | null;
        effort?: OrcaWorkerEffort;
        fast?: boolean | 'ultrafast';
        agentDeviceId?: string | null;
        modelGroup?: string;
      }
    | { ok: false; errorCode: 'NOT_FOUND' | 'INVALID_PARAMS'; message: string }
  >;
  /** 可选：将新建的 Worker session 绑定到已有伙伴（bot_session_links.role = 'collab'）。 */
  linkBotToCollabSession?(botId: string, sessionId: string): Promise<boolean>;
  /** 回滚清理：移除 collab 伙伴绑定。 */
  unlinkBotCollabSession?(sessionId: string): Promise<void>;
  closeWorkerSession(sessionId: string): Promise<void>;
  archiveWorkerSession(sessionId: string): Promise<void>;
  forgetWorkerSession(sessionId: string): void;
  removeWorker(workerId: string): Promise<void>;
  dispatchWorkerTask(params: {
    targetSessionId: string;
    message: string;
    imagePaths?: string[];
    dispatchMeta: {
      source: string;
      context: string;
    };
  }): Promise<DispatchWorkerTaskResult>;
  broadcastSessionCreated(sessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
  /**
   * 协同远端 Worker：在运行设备上新建任务，并在本机写一条不跑 Agent 的代理任务行。
   * 未注入 = 本机不支持远端 Worker。
   */
  openRemoteWorker?(input: {
    deviceId: string;
    workerId: string;
    teamId: string;
    leadSessionId: string;
    label: string;
    role: string;
    agent: EngineKind;
    botId?: string;
    useCompanionModelDefaults?: boolean;
    model?: string;
    modelGroup?: string;
    providerId?: string;
    agentDeviceId?: string | null;
    effort?: string;
    fast?: boolean | 'ultrafast';
    permissionMode: OrcaWorkerPermissionMode;
    workingDir?: string;
    title: string;
  }): Promise<OrcaRemoteWorkerOpenResult>;
  /** 原子写入 Worker 与运行设备路由，再开始轮询。 */
  recordRemoteWorker?(input: {
    workerId: string;
    teamId: string;
    leadSessionId: string;
    proxySessionId: string;
    proxySession: OrcaRemoteWorkerProxySessionSeed;
    deviceId: string;
    remoteSessionId: string;
    label: string;
    role: string;
    /** 运行设备上实际使用的工作目录，只做展示。 */
    workingDir?: string;
    companion?: OrcaRemoteWorkerCompanionSummary;
  }): Promise<void>;
  /** 创建失败时回收：通知运行设备结束协同并归档本机代理行。 */
  discardRemoteWorker?(input: { proxySessionId: string; deviceId: string; remoteSessionId: string }): Promise<void>;
}

/** Orca worker 创建服务，只负责创建既有 team 下的新 worker，不负责 team lifecycle。 */
export interface OrcaWorkerCreationService {
  createWorker(params: OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>): Promise<OrcaWorkerCreationResult>;
  createWorkerInTeam(params: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>,
    onCreated?: (assertCreatedCurrent: () => Promise<void>) => void): Promise<OrcaWorkerCreationResult>;
}

function toInternalFailure(err: unknown): Extract<OrcaWorkerCreationResult, { ok: false }> {
  if (isCredentialModeSwitchBusyError(err)) {
    return {
      ok: false,
      errorCode: 'BUSY',
      message: err.message,
    };
  }
  return {
    ok: false,
    errorCode: 'INTERNAL',
    message: err instanceof Error ? err.message : String(err),
  };
}

const ORCA_WORKER_CREATION_RESERVATION_LEASE_MS = 5 * 60 * 1000;

/** Worker 任务标题：label 与角色名相同时只写一次(「Worker · reader」而非「Worker · reader · reader」)。与 maker-shared 的 orcaWorkerSessionTitle 同一形态，创建与改名共用。 */
export function orcaWorkerTitle(role: string, label: string): string {
  return orcaWorkerSessionTitle(role, label);
}

function isWorkerLabelConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes("uniq_orca_workers_team_label");
}

type ResolveWorkerConfigResult =
  | {
      ok: true;
      model: string;
      effort: string | null;
      fastMode: boolean | 'ultrafast';
      providerId: string | null;
      /**
       * 显式 effort 被拍平首见条目拒绝的**暂存**错误:拍平清单(首来源 wins,不含
       * 连接态)不是档位权威 —— 实际路由来源(显式/缓存/默认解析)的条目可能支持
       * 该档(如首见来源已断开且缺 xhigh,而生效默认来源提供,codex review)。由
       * 调用方在解析出路由来源后裁决:有该来源元数据则按它重归一定论;没有(旧
       * 组装方)才按本错误落地。
       */
      pendingEffortError?: string;
    }
  | {
      ok: false;
      message: string;
    };

type ResolveWorkerModelIdResult =
  | { ok: true; model: string }
  | { ok: false; message: string };

const ORCA_MANAGED_GATEWAY_PROVIDER_ID = 'xd';

/** Worker 的候选 model；此函数只读快照，不迁移 Lead/default 的持久化值。 */
function selectWorkerModel(params: {
  input: OrcaWorkerCreateParams;
  lead: OrcaLeadSessionSnapshot;
  defaults: OrcaWorkerDefaultsSnapshot;
  /** Worker 那一处的目录里有 Lead 的模型(或与 Lead 同一处)时才沿用它；缺省沿用。 */
  inheritLeadModel?: boolean;
  availableModels: readonly OrcaWorkerModelCapabilities[];
  providers: readonly OrcaWorkerProviderSnapshot[];
}): string {
  const { input, lead, defaults, inheritLeadModel = true } = params;
  return input.model
    ?? defaults.model
    ?? (input.agent === lead.agentKind && inheritLeadModel ? lead.model : undefined)
    // 新建任务草稿还没推过来时不写死型号：取目录里排第一、且有已连接来源提供的模型；
    // 一个都没有则留空，由后续模型解析明确报错。
    ?? params.availableModels.find((model) =>
      params.providers.some((provider) => provider.models.includes(model.id)))?.id
    ?? '';
}

/**
 * 将旧短 ID 解析为 managed Gateway 的规范 ID。
 *
 * 精确匹配只在目标/默认路由可用集内判定；否则扁平 availableModels 中来自未连接
 * Custom Provider 的短 ID 会错误地遮蔽 managed alias。alias 只接受无 namespace 的
 * 输入，并要求 managed 路由中恰好一个 `namespace/short-id` 候选且该规范 ID 同时
 * 存在于 capabilities（list_available_models 的数据源）中。
 */
function resolveWorkerModelId(params: {
  agent: AgentKind;
  model: string;
  providerId: string | null;
  /** cached defaults 可在自身路由不可用时搜索当前已连接来源；显式/Lead 配对来源保持严格。 */
  allowProviderFallback?: boolean;
  availableModels: OrcaWorkerModelCapabilities[];
  providers: OrcaWorkerProviderSnapshot[];
}): ResolveWorkerModelIdResult {
  const {
    agent,
    model,
    providerId,
    allowProviderFallback = false,
    availableModels,
    providers,
  } = params;
  const listedModelIds = new Set(availableModels.map((candidate) => candidate.id));
  const scopedRouteProviders = providerId === null
    ? providers
    : providers.filter((provider) => provider.id === providerId);
  const providerCanResolveInput = (provider: OrcaWorkerProviderSnapshot): boolean => {
    if (listedModelIds.has(model) && provider.models.includes(model)) return true;
    if (model.includes('/') || provider.id !== ORCA_MANAGED_GATEWAY_PROVIDER_ID) return false;
    return provider.models.some(
      (candidate) => candidate.endsWith(`/${model}`)
        && listedModelIds.has(candidate)
        && provider.registryIdentityByModel?.[candidate] === candidate,
    );
  };
  // 成对缓存的 defaults model/provider 只有在该来源无法解析当前模型时，才允许回退到
  // 当前已连接来源；显式来源与 Lead 配对来源不会进入此分支。
  const routeProviders = providerId !== null
    && allowProviderFallback
    && !scopedRouteProviders.some(providerCanResolveInput)
    ? providers
    : scopedRouteProviders;

  if (
    listedModelIds.has(model)
    && routeProviders.some((provider) => provider.models.includes(model))
  ) {
    return { ok: true, model };
  }

  const canonicalCandidates = new Set<string>();
  if (!model.includes('/')) {
    for (const provider of routeProviders) {
      if (provider.id !== ORCA_MANAGED_GATEWAY_PROVIDER_ID) continue;
      for (const candidate of provider.models) {
        if (
          candidate.endsWith(`/${model}`)
          && listedModelIds.has(candidate)
          && provider.registryIdentityByModel?.[candidate] === candidate
        ) {
          canonicalCandidates.add(candidate);
        }
      }
    }
  }
  if (canonicalCandidates.size === 1) {
    return { ok: true, model: [...canonicalCandidates][0] };
  }
  if (canonicalCandidates.size > 1) {
    return {
      ok: false,
      message:
        `model alias "${model}" is ambiguous for ${agent} on a managed Gateway provider. `
        + `candidates: ${[...canonicalCandidates].join(', ')}. `
        + 'Use an exact model ID returned by list_available_models.',
    };
  }
  return { ok: true, model };
}

function modelValidEfforts(model: OrcaWorkerModelCapabilities): readonly string[] {
  return model.efforts ?? [];
}

function normalizeResolvedEffort(params: {
  model: OrcaWorkerModelCapabilities;
  effort: string | null | undefined;
  explicit: boolean;
}): { ok: true; effort: string | null } | { ok: false; message: string } {
  const { model, effort, explicit } = params;
  const validEfforts = modelValidEfforts(model);
  const defaultEffort = model.defaultEffort ?? null;
  if (effort == null) return { ok: true, effort: defaultEffort };
  if (validEfforts.includes(effort)) return { ok: true, effort };
  // 未声明档位(#5535):目录与路由来源都没说过这个模型支持什么,[] 只是占位。显式档位
  // 原样交给引擎/供应商裁决,不再以 valid: none 拒绝;明确无档位(已声明空表)仍走下方拒绝。
  if (explicit && model.effortsUnknown === true) return { ok: true, effort };
  if (effort === 'minimal' && !explicit && validEfforts.includes('low')) {
    return { ok: true, effort: 'low' };
  }
  if (effort === 'ultra' && !explicit && validEfforts.includes('max')) {
    return { ok: true, effort: 'max' };
  }
  // ultra 但模型无 max(只到 xhigh)时,级联到 xhigh,别掉回 defaultEffort 丢掉最高兼容档。
  if (effort === 'ultra' && !explicit && validEfforts.includes('xhigh')) {
    return { ok: true, effort: 'xhigh' };
  }
  if (effort === 'max' && !explicit && validEfforts.includes('xhigh')) {
    return { ok: true, effort: 'xhigh' };
  }
  if (effort === 'xhigh' && !explicit && validEfforts.includes('max')) {
    return { ok: true, effort: 'max' };
  }
  if (!explicit) return { ok: true, effort: defaultEffort };
  return {
    ok: false,
    message: `effort "${effort}" not supported by model "${model.id}". valid: ${validEfforts.join(', ') || 'none'}`,
  };
}

function resolveWorkerConfig(params: {
  input: OrcaWorkerCreateParams;
  lead: OrcaLeadSessionSnapshot;
  defaults: OrcaWorkerDefaultsSnapshot;
  availableModels: OrcaWorkerModelCapabilities[];
  model: string;
  providerId: string | null;
  useModelDefaultEffort?: boolean;
}): ResolveWorkerConfigResult {
  const { input, lead, defaults, availableModels, model, providerId } = params;
  const modelCapabilities = availableModels.find((candidate) => candidate.id === model);
  if (!modelCapabilities) {
    return {
      ok: false,
      message: `model "${model}" not available for ${input.agent}. valid: ${availableModels.map((candidate) => candidate.id).join(', ')}`,
    };
  }
  const leadFallbackEffort = lead.agentKind === 'acp' ? undefined : lead.effort;
  const leadFallbackFast = lead.agentKind === 'acp' ? false : (lead.fastMode ?? false);
  const normalizedEffort = normalizeResolvedEffort({
    model: modelCapabilities,
    effort: input.effort ?? (params.useModelDefaultEffort ? undefined : defaults.effort ?? leadFallbackEffort),
    explicit: input.effort !== undefined,
  });
  return {
    ok: true,
    model,
    // 归一 !ok 只发生在 explicit 输入:此处不 error 早退,暂存给调用方按实际路由
    // 来源的档位表裁决(见 pendingEffortError 注);其余字段照常解析。
    effort: normalizedEffort.ok ? normalizedEffort.effort : null,
    ...(normalizedEffort.ok ? {} : { pendingEffortError: normalizedEffort.message }),
    providerId,
    fastMode: modelCapabilities.supportsFastMode === false
      ? false
      : ((agentConsumesExplicitFast(input.agent) && input.fast !== undefined)
          ? input.fast
          : (defaults.fastMode ?? leadFallbackFast)),
  };
}

export function budgetModelRequiresApiKey(agent: AgentKind, model: string, hasApiKey: boolean): boolean {
  return agent === 'codex' && isCodexGatewayWireModel(model) && !hasApiKey;
}

export function budgetModelRequiresApiKeyMessage(model: string): string {
  return `模型 "${model}"（openai-codex/ 或 codex/ 路由）需要先在设置里连接 Cindy AI 才能使用。`;
}

/** agent 的人类可读名,用于 preflight 失败信息。 */
function agentDisplayName(agent: AgentKind): string {
  return agent === 'codex' ? 'Codex' : agent === 'pi' ? 'Pi' : 'Claude Code';
}

/**
 * 会消费显式 `fast` 输入的 agent:Codex 与 Pi(两者 agent 层都支持 Fast 模式)。
 * claude-code 的 fast 在 agent 层是 no-op,故不接线。实际是否生效仍由该 (来源, 模型)
 * 的 `supportsFastMode` 收口 —— 与 Pi 自动任务路径同口径(runner 按模型能力裁决)。
 */
function agentConsumesExplicitFast(agent: EngineKind): boolean {
  return agent === 'codex' || agent === 'pi';
}

/**
 * worker 启动 preflight 失败信息:该 agent 无任何已连接的模型供应商时,
 * 引导用户去「设置 → 模型供应商」配置;若**其它** agent 已有可用供应商,则一并建议改用该 agent。
 * 纯函数(无 IO),便于单测。
 */
export function buildNoProviderMessage(
  agent: AgentKind,
  availability: Record<AgentKind, OrcaWorkerProviderSnapshot[]>,
): string {
  const base = `${agentDisplayName(agent)} 当前没有可用的模型供应商(provider)。请在「设置 → 模型供应商」连接一个支持 ${agentDisplayName(agent)} 的供应商后重试`;
  const others = (['claude-code', 'codex', 'pi'] as AgentKind[]).filter(
    (a) => a !== agent && (availability[a]?.length ?? 0) > 0,
  );
  if (others.length === 0) return `${base}。`;
  const suggestion = others
    .map((a) => `${agentDisplayName(a)}(已连接:${availability[a].map((provider) => provider.name).join(' / ')})`)
    .join('、');
  return `${base},或改用已连接供应商的 agent 创建 worker(可用:${suggestion})。`;
}

function buildProviderRouteUnavailableMessage(
  agent: AgentKind,
  providerId: string | null,
  model: string,
  provider: OrcaWorkerProviderSnapshot | undefined,
): string {
  if (providerId === null) {
    return `${agentDisplayName(agent)} 当前没有已连接的供应商提供模型 "${model}",请调整模型或在「设置 → 模型供应商」连接对应供应商后重试。`;
  }
  if (!provider) {
    return `${agentDisplayName(agent)} Worker 选择的供应商 "${providerId}" 当前未连接或不支持该 agent,请在「设置 → 模型供应商」检查后重试。`;
  }
  return `${agentDisplayName(agent)} Worker 选择的供应商 "${provider.name}" 不提供模型 "${model}",请调整供应商或模型后重试。`;
}

/** 与 create-session 的 agentDeviceId 同一格式(设备 id 或 `share:<id>`)。 */
const AGENT_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * IPC / 远程入口的 Worker Agent 位置：null = 任务所在电脑，非空 string = 那台电脑或分享；
 * 其余(缺省 / 空白 / 异型)一律不带，跟 Lead，与旧控制端行为一致。格式由创建服务校验。
 */
export function pickWorkerAgentDeviceId(value: unknown): { agentDeviceId?: string | null } {
  if (value === null) return { agentDeviceId: null };
  if (typeof value === 'string' && value.trim()) return { agentDeviceId: value.trim() };
  return {};
}

/** Lead 的 Agent 所在位置：SSH Lead 的 Agent 在 SSH 主机上，不按电脑算。 */
function leadAgentDeviceId(lead: OrcaLeadSessionSnapshot): string | null {
  return lead.remoteHostId ? null : (lead.agentDeviceId ?? null);
}

/**
 * 新任务 / Worker 的 Agent 所在位置(null = 任务所在电脑)。不指定时用来源的位置；本机设备 id 等于本机；
 * SSH 来源的 Agent 在 SSH 主机上，不能指定到另一台电脑。Worker 与 send_to_session create 共用。
 */
export function resolveRequestedAgentDeviceId(params: {
  requested: string | null | undefined;
  inherited: string | null;
  sourceIsSsh: boolean;
  /** 不传 = 不把本机设备 id 当本机(运行设备 Worker 的位置相对运行设备)。 */
  isSelfDeviceId?: (deviceId: string) => boolean;
}): { ok: true; agentDeviceId: string | null } | { ok: false; reason: 'invalid_format' | 'ssh_source' } {
  const { requested } = params;
  if (requested === undefined) return { ok: true, agentDeviceId: params.inherited };
  if (requested === null) return { ok: true, agentDeviceId: null };
  const deviceId = typeof requested === 'string' ? requested.trim() : '';
  if (!AGENT_DEVICE_ID_PATTERN.test(deviceId)) return { ok: false, reason: 'invalid_format' };
  if (params.isSelfDeviceId?.(deviceId)) return { ok: true, agentDeviceId: null };
  if (params.sourceIsSsh) return { ok: false, reason: 'ssh_source' };
  return { ok: true, agentDeviceId: deviceId };
}

/**
 * 解析 Worker 的 Agent 所在位置(null = 任务所在电脑)。不指定时跟 Lead；SSH Lead 与运行设备 Worker
 * 不能把 Agent 放到另一台电脑。
 */
function resolveWorkerAgentDeviceId(
  params: OrcaWorkerCreateParams,
  lead: OrcaLeadSessionSnapshot,
  isSelfDeviceId: ((deviceId: string) => boolean) | undefined,
): { ok: true; agentDeviceId: string | null } | { ok: false; message: string } {
  const resolved = resolveRequestedAgentDeviceId({
    requested: params.agentDeviceId,
    inherited: leadAgentDeviceId(lead),
    sourceIsSsh: Boolean(lead.remoteHostId),
    // For an execution-device Worker, an explicit id names a model computer
    // relative to that execution host; the Lead’s own id is not its local route.
    ...(params.executionDeviceId === undefined && isSelfDeviceId ? { isSelfDeviceId } : {}),
  });
  if (resolved.ok) return resolved;
  return {
    ok: false,
    message: resolved.reason === 'invalid_format'
      ? 'agent_device_id must be a device id or a shared provider id'
      : 'Workers of an SSH Lead run their Agent on the SSH host; agent_device_id is not supported',
  };
}

/**
 * 跟 Lead 的 Worker 遇上归组的 Lead：Worker 选的位置就是 Lead 现在所在(没指定，或指定的正是那里)、来源没另选
 * (或选的正是 Lead 现在的来源 / 组那一项)、同一种 Agent 时，改跟 Lead 的组那一项。由调用方再核对组那一项确实
 * 提供这个模型，不提供时照旧跟 Lead 所在那台。
 */
function leadProviderGroupFollowCandidate(
  params: OrcaWorkerCreateParams,
  lead: OrcaLeadSessionSnapshot,
  requestedAgentDeviceId: string | null,
  explicitSourceId: string | null,
): { agentDeviceId: string | null; providerId: string } | null {
  const entry = lead.providerGroupEntry;
  if (!entry || lead.remoteHostId || params.agent !== lead.agentKind) return null;
  if (requestedAgentDeviceId !== leadAgentDeviceId(lead)) return null;
  if (explicitSourceId !== null && explicitSourceId !== lead.providerId && explicitSourceId !== entry.providerId) {
    return null;
  }
  // Lead 正落在组那一项本身(组在本机且 Lead 在本机运行)：位置与来源不变，组照常给新 Worker 选电脑。
  if (entry.agentDeviceId === leadAgentDeviceId(lead) && entry.providerId === lead.providerId) return null;
  return entry;
}

const SHARE_ROUTE_REJECTION = /\[(REMOTE_AGENT_SHARE_(?:PAUSED|REMOVED|UNAVAILABLE|LEGACY_DISABLED))\]/;

/** 保留模型位置明确返回的路由、分享和撤权原因；其余目录读取失败按电脑不可达。 */
export function agentDeviceCatalogFailure(err: unknown): {
  ok: false;
  errorCode: Extract<OrcaWorkerCreationErrorCode, `REMOTE_AGENT_${string}` | 'DEVICE_LINK_ACCESS_REVOKED' | 'PROVIDER_ROUTE_UNAVAILABLE'>;
  message: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('[PROVIDER_ROUTE_UNAVAILABLE]')) {
    return { ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', message };
  }
  const share = SHARE_ROUTE_REJECTION.exec(message)?.[1] as
    | 'REMOTE_AGENT_SHARE_PAUSED'
    | 'REMOTE_AGENT_SHARE_REMOVED'
    | 'REMOTE_AGENT_SHARE_UNAVAILABLE'
    | 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
    | undefined;
  if (share) return { ok: false, errorCode: share, message: `the shared provider for this Worker is not available: ${message}` };
  return revokedWorkerModelAccess(err) ?? {
    ok: false,
    errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
    message: `the computer that would run this Worker's Agent is not reachable: ${message}`,
  };
}

export function createOrcaWorkerCreationService(deps: OrcaWorkerCreationDeps): OrcaWorkerCreationService {
  function limitSnapshot(workerHardLimit: number, occupiedSlots: number): OrcaWorkerLimitSnapshot {
    return {
      workerHardLimit,
      occupiedSlots,
      remainingSlots: Math.max(0, workerHardLimit - occupiedSlots),
    };
  }

  async function cleanupBootstrappedWorkerSession(sessionId: string): Promise<void> {
    await deps.closeWorkerSession(sessionId).catch(() => undefined);
    try {
      deps.forgetWorkerSession(sessionId);
    } catch {
      // cache 清理是 best-effort；DB 归档仍继续执行。
    }
    await deps.unlinkBotCollabSession?.(sessionId).catch(() => undefined);
    await deps.archiveWorkerSession(sessionId).catch(() => undefined);
  }

  /**
   * 协同远端 Worker：任务、目录、命令都在运行设备上。模型与来源由运行设备按它自己的目录准入
   * (缺省用那台的默认)，本机不按自身目录预检；本机只占槽、建代理任务行并登记 Worker。
   */
  async function createRemoteWorkerInTeam(input: {
    params: OrcaWorkerCreateInTeamParams;
    role: string;
    label: string;
    lead: OrcaLeadSessionSnapshot;
    settings: { workerSoftLimit: number; workerHardLimit: number };
    assertCurrent?: () => Promise<void>;
    onCreated?: (assertCreatedCurrent: () => Promise<void>) => void;
  }): Promise<OrcaWorkerCreationResult> {
    const { params, role, label, lead, settings, assertCurrent, onCreated } = input;
    const deviceId = typeof params.executionDeviceId === 'string' ? params.executionDeviceId.trim() : '';
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(deviceId)) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'execution_device_id must be a device id' };
    }
    if (!deps.openRemoteWorker || !deps.recordRemoteWorker || !deps.discardRemoteWorker) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'this computer cannot run Workers on other devices' };
    }
    if (lead.remoteHostId) {
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        message: 'a Lead on an SSH host cannot place Workers on other devices',
      };
    }
    let requestedDir: string | undefined;
    if (params.workingDir !== undefined) {
      const dir = typeof params.workingDir === 'string' ? params.workingDir : '';
      // 运行设备的系统未知：POSIX 或 Windows 绝对路径都接受，是否存在由那台校验。
      if (
        !dir ||
        dir.length > 4096 ||
        /[\0\r\n]/.test(dir) ||
        !(path.posix.isAbsolute(dir) || path.win32.isAbsolute(dir))
      ) {
        return {
          ok: false,
          errorCode: 'INVALID_PARAMS',
          message: 'working_dir must be an absolute directory on the execution device',
        };
      }
      requestedDir = dir;
    }
    const permissionMode = resolveOrcaWorkerPermissionMode(params.workerPermissionMode);
    const explicitSourceId =
      typeof params.providerId === 'string' && params.providerId.trim() ? params.providerId.trim() : undefined;

    const workerId = deps.createId();
    let reservation:
      | { ok: true; occupiedSlotsBefore: number }
      | { ok: false; errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED' };
    try {
      const admit = async () => {
        await assertCurrent?.();
        settings.workerHardLimit = deps.readCollaborationSettings().workerHardLimit;
        return deps.reserveWorkerCreation({
          reservationId: workerId,
          teamId: params.teamId,
          label,
          hardLimit: settings.workerHardLimit,
          leaseMs: ORCA_WORKER_CREATION_RESERVATION_LEASE_MS,
        });
      };
      reservation = deps.withLeadSendLock
        ? await deps.withLeadSendLock(params.leadSessionId, admit)
        : await admit();
    } catch (err) {
      return toInternalFailure(err);
    }
    if (!reservation.ok) {
      if (reservation.errorCode === 'DUPLICATE_LABEL') {
        return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${label}" already used in this team` };
      }
      if (reservation.errorCode === 'WORKER_CREATION_IN_PROGRESS') {
        return { ok: false, errorCode: 'WORKER_CREATION_IN_PROGRESS', message: `label "${label}" is currently being created` };
      }
      return {
        ok: false,
        errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
        message: `hard limit ${settings.workerHardLimit} reached`,
        limit: limitSnapshot(settings.workerHardLimit, settings.workerHardLimit),
      };
    }
    const softLimitExceeded = reservation.occupiedSlotsBefore >= settings.workerSoftLimit;
    let reservationValid = true;
    const renewalTimer = setInterval(() => {
      void deps.renewWorkerCreationReservation(workerId, ORCA_WORKER_CREATION_RESERVATION_LEASE_MS)
        .then((renewed) => { if (!renewed) reservationValid = false; })
        .catch(() => { reservationValid = false; });
    }, Math.floor(ORCA_WORKER_CREATION_RESERVATION_LEASE_MS / 3));
    renewalTimer.unref?.();

    try {
      await assertCurrent?.();
      let opened: Extract<OrcaRemoteWorkerOpenResult, { ok: true }>;
      try {
        const trimmedModel = typeof params.model === 'string' && params.model.trim().length > 0
          ? params.model.trim()
          : undefined;
        const useCompanionModelDefaults = Boolean(
          params.botId && !trimmedModel && !params.modelGroup && !explicitSourceId,
        );
        const result = await deps.openRemoteWorker({
          deviceId,
          workerId,
          teamId: params.teamId,
          leadSessionId: params.leadSessionId,
          label,
          role,
          agent: params.agent,
          ...(params.botId ? { botId: params.botId } : {}),
          ...(useCompanionModelDefaults ? { useCompanionModelDefaults: true } : {}),
          ...(params.modelGroup ? { modelGroup: params.modelGroup } : {}),
          ...(trimmedModel !== undefined ? { model: trimmedModel } : {}),
          ...(explicitSourceId ? { providerId: explicitSourceId } : {}),
          ...(params.agentDeviceId !== undefined ? { agentDeviceId: params.agentDeviceId } : {}),
          ...(params.effort !== undefined ? { effort: params.effort } : {}),
          ...(params.fast !== undefined ? { fast: params.fast } : {}),
          permissionMode,
          ...(requestedDir ? { workingDir: requestedDir } : {}),
          title: orcaWorkerTitle(role, label),
        });
        if (!result.ok) return { ok: false, errorCode: result.errorCode, message: result.message };
        opened = result;
      } catch (err) {
        return toInternalFailure(err);
      }
      const discard = () =>
        deps.discardRemoteWorker!({
          proxySessionId: opened.proxySessionId,
          deviceId,
          remoteSessionId: opened.remoteSessionId,
        }).catch(() => undefined);

      const renewed = reservationValid
        ? await deps.renewWorkerCreationReservation(workerId, ORCA_WORKER_CREATION_RESERVATION_LEASE_MS).catch(() => false)
        : false;
      if (!renewed) {
        await discard();
        return { ok: false, errorCode: 'INTERNAL', message: 'worker creation reservation expired before persistence' };
      }
      try {
        await assertCurrent?.();
        await deps.recordRemoteWorker({
          workerId,
          teamId: params.teamId,
          leadSessionId: params.leadSessionId,
          proxySessionId: opened.proxySessionId,
          proxySession: opened.proxySession,
          deviceId,
          remoteSessionId: opened.remoteSessionId,
          label,
          role,
          ...(opened.workingDir ? { workingDir: opened.workingDir } : {}),
          ...(opened.companion ? { companion: opened.companion } : {}),
        });
      } catch (err) {
        await discard();
        if (isWorkerLabelConstraintError(err)) {
          return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${label}" already used in this team` };
        }
        return toInternalFailure(err);
      }

      onCreated?.(async () => { await assertCurrent?.(); });
      return {
        ok: true,
        teamId: params.teamId,
        workerId,
        workerSessionId: opened.proxySessionId,
        workingDir: opened.workingDir,
        executionDeviceId: deviceId,
        softLimitExceeded,
        limit: limitSnapshot(settings.workerHardLimit, reservation.occupiedSlotsBefore + 1),
        resolved: {
          agent: opened.agent,
          model: opened.model,
          effort: opened.proxySession.effort || null,
          fastMode: opened.proxySession.fastMode,
          providerId: opened.providerId ?? explicitSourceId ?? null,
          ...(opened.agentDeviceId !== undefined ? { agentDeviceId: opened.agentDeviceId } : {}),
          role,
          label,
        },
      };
    } finally {
      clearInterval(renewalTimer);
      await deps.releaseWorkerCreationReservation(workerId).catch(() => undefined);
    }
  }

  async function createWorker(params: OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>): Promise<OrcaWorkerCreationResult> {
    const team = await deps.getActiveTeamByLead(params.leadSessionId);
    if (!team) {
      return { ok: false, errorCode: 'NOT_FOUND', message: 'no active team for this lead' };
    }
    return createWorkerInTeam({
      ...params,
      teamId: team.id,
      ...(params.workerPermissionMode !== undefined
        ? { workerPermissionMode: resolveOrcaWorkerPermissionMode(params.workerPermissionMode) }
        : {}),
    }, assertCurrent);
  }

  async function checkWorkerCreationAdmission(leadSessionId: string, label: string,
    assertCurrent?: () => Promise<void>): Promise<
      | { ok: true; settings: ReturnType<OrcaWorkerCreationDeps['readCollaborationSettings']> }
      | Extract<OrcaWorkerCreationResult, { ok: false }>
    > {
    const existing = await deps.listWorkersByLead(leadSessionId);
    if (existing.some((worker) => worker.label?.toLowerCase() === label)) {
      return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${label}" already used in this team` };
    }

    await assertCurrent?.();
    const settings = {...deps.readCollaborationSettings()};
    const activeCount = existing.filter((worker) => deps.isActiveWorkerStatus(worker.status)).length;
    if (activeCount >= settings.workerHardLimit) {
      return {
        ok: false,
        errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
        message: `hard limit ${settings.workerHardLimit} reached`,
        limit: limitSnapshot(settings.workerHardLimit, activeCount),
      };
    }
    return { ok: true, settings };
  }

  async function createWorkerInTeam(request: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & OrcaWorkerCreateRequest,
    assertCurrent?: () => Promise<void>, onCreated?: (guard: () => Promise<void>) => void): Promise<OrcaWorkerCreationResult> {
    if (request.botId !== undefined) {
      const botId = request.botId.trim();
      if (!botId) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'botId must be a non-empty companion id' };
      }
      if (request.executionDeviceId !== undefined) {
        // Remote companion Worker: the companion lives on `executionDeviceId`, so do not query
        // local `bot_profiles`. If the caller did not specify an engine/model override, let the
        // execution computer resolve the companion's own configured engine/model defaults.
        request = {
          ...request,
          botId,
          useCreationPrefs: false,
          ...(!request.agent && !request.modelGroup ? { agent: 'claude-code' as EngineKind } : {}),
        };
      } else if (deps.resolveBotWorkerSpec && deps.linkBotToCollabSession) {
        const botSpec = await deps.resolveBotWorkerSpec(botId);
        if (!botSpec.ok) return botSpec;
        await assertCurrent?.();
        request = {
          ...request,
          botId: botSpec.botId,
          useCreationPrefs: false,
          ...((!request.agent || (!request.model && !request.providerId)) && !request.modelGroup && botSpec.agent
            ? {
                agent: botSpec.agent,
                ...(!request.model?.trim() && botSpec.model ? { model: botSpec.model } : {}),
                ...(request.providerId === undefined && botSpec.providerId !== undefined ? { providerId: botSpec.providerId } : {}),
                ...(request.effort === undefined && botSpec.effort ? { effort: botSpec.effort } : {}),
                ...(request.fast === undefined && botSpec.fast !== undefined ? { fast: botSpec.fast } : {}),
                ...(request.agentDeviceId === undefined && botSpec.agentDeviceId !== undefined ? { agentDeviceId: botSpec.agentDeviceId } : {}),
                ...(!request.model && !request.providerId && botSpec.modelGroup ? { modelGroup: botSpec.modelGroup } : {}),
              }
            : {}),
        };
      } else {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Companion Workers are unavailable on this host' };
      }
    }
    // 插件引擎是显式选择：不读也不写创建偏好(偏好会同步到其他设备，插件引擎只在本机)。
    if ((!request.useCreationPrefs || request.agent === 'acp') && request.agent) {
      return createResolvedWorkerInTeam({ ...request, agent: request.agent }, assertCurrent, onCreated);
    }
    // 显式按模型组创建(未传 concrete agent): 不读手工创建偏好，交由目标运行设备的模型组解析；不可用时 fail-closed。
    if (request.modelGroup && !request.agent) {
      return createResolvedWorkerInTeam(request, assertCurrent, onCreated, undefined, false);
    }
    const role = normalizeOrcaWorkerRole(request.role);
    if (!role.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: role.message };
    const label = normalizeOrcaWorkerLabel(request.label);
    if (!label.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: label.message };
    request = { ...request, role: role.value, label: label.value };
    // Preserve admission before catalog I/O, including remote routes restored from memory.
    await assertCurrent?.();
    const admission = await checkWorkerCreationAdmission(request.leadSessionId, label.value, assertCurrent);
    if (!admission.ok) return admission;
    const lead = await deps.getLeadSessionRow(request.leadSessionId);
    if (!lead) return { ok: false, errorCode: 'NOT_FOUND', message: 'Lead session not found' };
    const selection = await resolveWorkerCreationDefaults(request, lead, deps);
    if (!selection.ok) return selection;
    await assertCurrent?.();
    const result = await createResolvedWorkerInTeam({ ...request, ...selection.params }, assertCurrent, onCreated,
      selection.defaults.source === 'memory' ? selection.routing : undefined);
    return result.ok ? { ...result, defaults: selection.defaults }
      : selection.defaults.fallbackReason ? { ...result, message: `${selection.defaults.fallbackReason} ${result.message}` } : result;
  }

  async function createResolvedWorkerInTeam(
    rawParams: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & { agent?: EngineKind },
    assertCurrent?: () => Promise<void>,
    onCreated?: (assertCreatedCurrent: () => Promise<void>) => void,
    rememberedRouting?: OrcaWorkerProviderRoutingContext,
    hasExplicitFallbackAgent = true,
  ): Promise<OrcaWorkerCreationResult> {
    const role = normalizeOrcaWorkerRole(rawParams.role);
    if (!role.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: role.message };
    const label = normalizeOrcaWorkerLabel(rawParams.label);
    if (!label.ok) return { ok: false, errorCode: 'INVALID_PARAMS', message: label.message };
    let workingParams = { ...rawParams, label: label.value };
    // finishWorkerCreation(下方)是闭包，拿不到上面的收窄，先取出值。
    const roleValue = role.value;
    const labelValue = label.value;

    const admission = await checkWorkerCreationAdmission(workingParams.leadSessionId, label.value, assertCurrent);
    if (!admission.ok) return admission;
    const { settings } = admission;
    const lead = await deps.getLeadSessionRow(workingParams.leadSessionId);
    if (!lead) {
      return { ok: false, errorCode: 'NOT_FOUND', message: `lead session ${workingParams.leadSessionId} not found` };
    }
    // 同上：给 finishWorkerCreation 用的已确认 Lead。
    const workerLead: OrcaLeadSessionSnapshot = lead;
    if (workingParams.workerPermissionMode === undefined) {
      workingParams = {
        ...workingParams,
        workerPermissionMode: resolveDefaultOrcaWorkerPermissionMode(
          deps.getWorkerPermissionMode(),
          lead.permissionMode,
        ),
      };
    }
    if (workingParams.workerDialogue !== undefined && (
      workingParams.workerDialogue !== true || workingParams.workingDir !== undefined
      || workingParams.worktree !== undefined || workingParams.executionDeviceId !== undefined
      || lead.remoteHostId || !deps.allocateDialogueWorkspace
    )) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Worker dialogue requires local execution without project or worktree options' };
    }
    if (workingParams.worktree !== undefined && (!workingParams.worktree || typeof workingParams.worktree !== 'object'
      || Array.isArray(workingParams.worktree) || lead.remoteHostId || workingParams.executionDeviceId !== undefined
      || (lead.workspaceKind === 'dialogue' && workingParams.workingDir === undefined)
      || !deps.resolveWorkerWorktreeSource || !deps.getWorkerWorktree
      || !deps.createWorkerWorktree || !deps.discardWorkerWorktree)) {
      return {ok: false, errorCode: 'INVALID_PARAMS', message: 'Worker worktree requires a local project'};
    }
    if (workingParams.modelGroup && workingParams.executionDeviceId === undefined && !deps.modelGroupStart) {
      return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Model groups are unavailable for this Worker location' };
    }
    const callerExplicitModelGroupEffort = workingParams.modelGroup && workingParams.executionDeviceId === undefined
      && workingParams.effort !== undefined && (!hasExplicitFallbackAgent || (!workingParams.model && !workingParams.providerId))
      ? workingParams.effort : undefined;
    const modelGroup = workingParams.modelGroup && workingParams.executionDeviceId === undefined ? await deps.modelGroupStart!.prepare(workingParams.modelGroup, {
      keptModelName: workingParams.model || (lead.agentKind === 'acp' ? '' : lead.model),
      ...(callerExplicitModelGroupEffort ? { context: { effort: callerExplicitModelGroupEffort, taskEffort: true } } : {}),
      ...(lead.remoteHostId ? { sshHostId: lead.remoteHostId } : {}),
    }) : null;
    const groupRoute = modelGroup?.route;
    if (workingParams.modelGroup && workingParams.executionDeviceId === undefined && !groupRoute && !hasExplicitFallbackAgent) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: `Model group "${workingParams.modelGroup}" has no available route right now.`,
      };
    }
    if (groupRoute) {
      workingParams = {
        ...workingParams,
        agent: groupRoute.agentKind === 'cc' ? 'claude-code' : groupRoute.agentKind,
        providerId: groupRoute.providerId,
        model: groupRoute.model,
        effort: groupRoute.effort as OrcaWorkerEffort | undefined,
        fast: !hasExplicitFallbackAgent && workingParams.fast !== undefined
          ? workingParams.fast
          : (groupRoute.fastMode ?? false),
        agentDeviceId: groupRoute.agentDeviceId,
      };
      rememberedRouting = undefined;
    }
    let resolvedAgent = workingParams.agent;
    if (!resolvedAgent) {
      // 跨电脑显式按模型组创建：执行端按 modelGroup 决定真实 agentKind/model/providerId；
      // wire 协议要求 agentKind 非空且不为 acp，这里只传兼容占位，不改变远端选路。
      if (workingParams.executionDeviceId !== undefined && workingParams.modelGroup) {
        resolvedAgent = lead.agentKind === 'codex' || lead.agentKind === 'pi' ? lead.agentKind : 'claude-code';
      } else {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Worker agent is required' };
      }
    }
    const params: OrcaWorkerCreateInTeamParams = { ...workingParams, agent: resolvedAgent };
    const workerLocation = resolveWorkerAgentDeviceId(params, lead, deps.isSelfDeviceId);
    if (!workerLocation.ok) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: workerLocation.message };
    }
    if (params.executionDeviceId !== undefined) {
      return createRemoteWorkerInTeam({
        params,
        role: role.value,
        label: label.value,
        lead,
        settings,
        assertCurrent,
        onCreated,
      });
    }
    if (params.agent === 'acp') {
      // 插件引擎 Worker(docs/plans/acp-plugin-bridge.md)：支持本机、另一台同账号电脑与分享来的插件引擎；
      // SSH 远端主机不支持插件引擎。
      if (lead.remoteHostId) {
        return { ok: false, errorCode: 'INVALID_PARAMS',
          message: 'plugin engines are not supported for SSH Lead Workers' };
      }
      if (isDisallowedPluginEngineDeviceId(workerLocation.agentDeviceId)) {
        return { ok: false, errorCode: 'INVALID_PARAMS',
          message: 'this plugin engine location cannot be used for Workers' };
      }
      if (!deps.admitPluginEngineWorker) {
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'plugin engine Workers are not available here' };
      }
      const pluginProviderId =
        (typeof params.providerId === 'string' && params.providerId.trim())
        || (lead.agentKind === 'acp' && typeof lead.providerId === 'string' && lead.providerId.trim()
          ? lead.providerId.trim()
          : null);
      const pluginModel =
        params.model?.trim()
        || (lead.agentKind === 'acp'
          && pluginProviderId
          && pluginProviderId === lead.providerId?.trim()
          && lead.model?.trim()
          ? lead.model.trim()
          : 'default');
      let admitted: Awaited<ReturnType<NonNullable<typeof deps.admitPluginEngineWorker>>>;
      try {
        admitted = await deps.admitPluginEngineWorker({
          providerId: pluginProviderId,
          model: pluginModel,
          effort: params.effort,
          permissionMode: resolveOrcaWorkerPermissionMode(params.workerPermissionMode),
          ...(workerLocation.agentDeviceId ? { agentDeviceId: workerLocation.agentDeviceId } : {}),
        });
      } catch (err) {
        const revoked = workerLocation.agentDeviceId && revokedWorkerModelAccess(err);
        if (revoked) return revoked;
        return { ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', message: err instanceof Error ? err.message : String(err) };
      }
      let pluginWorkingDir = lead.workingDir ?? '';
      if (params.workingDir !== undefined) {
        const requested = typeof params.workingDir === 'string' ? params.workingDir : '';
        if (!requested || requested.length > 4096 || requested.includes('\0') || !path.isAbsolute(requested)) {
          return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirInvalid };
        }
        try {
          pluginWorkingDir = await deps.resolveWorkerWorkingDir(requested, lead);
        } catch {
          return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable };
        }
      }
      // worktree 与内置 Worker 同一套(Lead 在本机项目里时由 finishWorkerCreation 检出)。
      let pluginWorktreeSource: string | undefined;
      let pluginWorktreeSelection: WorkerWorktreeSourceSelection | undefined;
      if (params.worktree) {
        try {
          const source = await deps.resolveWorkerWorktreeSource!(pluginWorkingDir, params.worktree.sourceBranch, lead.workingDir);
          pluginWorktreeSelection = typeof source === 'string'
            ? { sourceBranch: source, source: params.worktree.sourceBranch ? 'explicit' : 'current' } : source;
          pluginWorktreeSource = pluginWorktreeSelection.sourceBranch;
        } catch (error) {
          return { ok: false, errorCode: 'INVALID_PARAMS', message: error instanceof Error ? error.message : 'Worker worktree target is unavailable' };
        }
      }
      return finishWorkerCreation({
        workingDir: pluginWorkingDir,
        ...(pluginWorktreeSource ? { worktreeSource: pluginWorktreeSource, worktreeSourceSelection: pluginWorktreeSelection } : {}),
        workerAgentDeviceId: workerLocation.agentDeviceId,
        resolved: {
          model: admitted.model,
          providerId: pluginProviderId,
          effort: admitted.effort || null,
          fastMode: false,
        },
        permissionMode: admitted.permissionMode as OrcaWorkerPermissionMode,
      });
    }
    // 标准面板显式选定的来源(非空 string)直接生效,由下方精确 preflight 把关「已连接且
    // 提供该模型」;空串/null/undefined 一律按未显式处理(与 IPC 边界同口径,service 作为
    // 共用内核自防调用方漏归一)。
    const requestedSourceId =
      typeof params.providerId === 'string' && params.providerId.trim().length > 0
        ? params.providerId.trim()
        : null;
    // Lead 归在供应商组里：跟 Lead 的 Worker 跟那个组(组按策略给它选电脑、出问题时换电脑，与普通任务选组那一项
    // 一样)。组那一项不提供这个模型或读不到时照旧跟 Lead 所在那台。
    let groupFollow = rememberedRouting || groupRoute ? null : leadProviderGroupFollowCandidate(params, lead, workerLocation.agentDeviceId, requestedSourceId);
    let groupFollowRouting: OrcaWorkerProviderRoutingContext | undefined;
    if (groupFollow) {
      try {
        groupFollowRouting = groupFollow.agentDeviceId
          ? await deps.getProviderRoutingContext(params.agent, lead.remoteHostId, groupFollow.agentDeviceId)
          : await deps.getProviderRoutingContext(params.agent, lead.remoteHostId);
        const groupProvider = groupFollowRouting.availability[params.agent]
          ?.find((provider) => provider.id === groupFollow!.providerId);
        if (!groupProvider?.models.includes(params.model ?? lead.model)) groupFollow = null;
      } catch {
        groupFollow = null;
      }
    }
    const followedLead: OrcaLeadSessionSnapshot = groupFollow
      ? { ...lead, agentDeviceId: groupFollow.agentDeviceId, providerId: groupFollow.providerId }
      : lead;
    const explicitSourceId = groupFollow && requestedSourceId !== null ? groupFollow.providerId : requestedSourceId;
    const workerAgentDeviceId = groupFollow ? groupFollow.agentDeviceId : workerLocation.agentDeviceId;
    // Lead 的模型与来源属于它自己所在位置的目录：Worker 换了位置就不沿用 Lead 的来源(来源 id 在
    // 不同电脑上不是一回事)，只在同一位置时继承；模型只在那一处也有时沿用。
    const sameLocationAsLead = workerAgentDeviceId === leadAgentDeviceId(followedLead);
    const routeLead: OrcaLeadSessionSnapshot = sameLocationAsLead
      ? followedLead
      : { ...lead, providerId: null };
    let providerRouting: OrcaWorkerProviderRoutingContext;
    if (rememberedRouting) {
      providerRouting = rememberedRouting;
    } else if (groupFollow && groupFollowRouting) {
      providerRouting = groupFollowRouting;
    } else if (workerAgentDeviceId) {
      try {
        providerRouting = await deps.getProviderRoutingContext(params.agent, lead.remoteHostId, workerAgentDeviceId);
      } catch (err) {
        return agentDeviceCatalogFailure(err);
      }
    } else {
      providerRouting = await deps.getProviderRoutingContext(params.agent, lead.remoteHostId);
    }
    const availableModels = providerRouting.remoteCodexModels ?? deps.getAvailableModels(params.agent);
    const providerAvailability = providerRouting.availability;
    const agentProviders = providerAvailability[params.agent] ?? [];
    const explicitModelResolution = params.model !== undefined
      ? resolveWorkerModelId({
          agent: params.agent,
          model: params.model,
          providerId: explicitSourceId,
          availableModels,
          providers: agentProviders,
        })
      : null;
    if (explicitModelResolution?.ok === false) {
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        message: explicitModelResolution.message,
      };
    }
    if (
      explicitModelResolution
      && !availableModels.some((model) => model.id === explicitModelResolution.model)
    ) {
      const validModels = availableModels.map((model) => model.id);
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        message: `model "${explicitModelResolution.model}" not available for ${params.agent}. valid: ${validModels.join(', ')}`,
      };
    }

    // 先保留无 provider 的快速失败；精确的 provider + model 校验要等 Lead/defaults 解析完成。
    if (agentProviders.length === 0) {
      return {
        ok: false,
        errorCode: 'NO_PROVIDER_FOR_AGENT',
        message: buildNoProviderMessage(params.agent, providerAvailability),
      };
    }

    let workingDir = lead.workingDir ?? '';
    if (params.workingDir !== undefined) {
      const requested = typeof params.workingDir === 'string' ? params.workingDir : '';
      const paths = lead.remoteHostId ? path.posix : path;
      if (!requested || requested.length > 4096 || requested.includes('\0') || !paths.isAbsolute(requested)) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirInvalid };
      }
      try {
        workingDir = await deps.resolveWorkerWorkingDir(requested, lead);
      } catch {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable };
      }
    }

    let worktreeSource: string | undefined;
    let worktreeSourceSelection: WorkerWorktreeSourceSelection | undefined;
    if (params.worktree) {
      try {
        const source = await deps.resolveWorkerWorktreeSource!(workingDir, params.worktree.sourceBranch, lead.workingDir);
        worktreeSourceSelection = typeof source === 'string' ? { sourceBranch: source, source: params.worktree.sourceBranch ? 'explicit' : 'current' } : source;
        worktreeSource = worktreeSourceSelection.sourceBranch;
      } catch (error) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: error instanceof Error ? error.message : 'Worker worktree target is unavailable' };
      }
    }

    // 轮 42:解除「SSH remote lead 禁 Pi worker」闸 —— 该闸写于 Pi SSH remote 能力
    // 落地之前(前提「PiAgent.startSession 对 remoteHostId 一律 NotSupportedError」
    // 已不成立, 现 remote pi 会话全链路可用)。worker 创建走通用 remote 路径:
    // createWorkerInTeam 里 worker 继承 lead.remoteHostId(同远端主机 spawn, 共享远端
    // workingDir), ensureRemoteReadyForSessionStart 对 pi 已支持 silent install +
    // pi-manager 预上传, orca_worker_bridge 工具面经 SSH remote-forward 隧道注入。
    // 与 CC/Codex remote worker 同构;此闸会让 remote pi lead 完全无法使用 pi worker。
    const defaults: OrcaWorkerDefaultsSnapshot = providerRouting.remoteWorkerDefaults
      ? providerRouting.remoteWorkerDefaults(routeLead, params.agent)
      : providerRouting.remoteCodexModels
        ? { model: lead.agentKind === 'codex' && availableModels.some((model) => model.id === lead.model)
            ? lead.model : availableModels[0]?.id, providerId: 'openai' }
        : deps.getWorkerDefaults(params.agent);
    const workerDefaultProviderId =
      typeof defaults.providerId === 'string' && defaults.providerId.trim()
        ? defaults.providerId.trim()
        : null;
    const inheritedModelComesFromDefaults =
      params.model === undefined
      && defaults.model !== undefined
      && defaults.model !== null;
    const selectedModel = explicitModelResolution?.model ?? selectWorkerModel({
      input: params,
      lead,
      defaults,
      inheritLeadModel: sameLocationAsLead || availableModels.some((model) => model.id === lead.model),
      availableModels,
      providers: agentProviders,
    });
    const leadProviderId =
      params.agent === routeLead.agentKind && typeof routeLead.providerId === 'string' && routeLead.providerId.trim()
        ? routeLead.providerId.trim()
        : null;
    const leadProviderSnapshot = leadProviderId === null
      ? undefined
      : agentProviders.find((provider) => provider.id === leadProviderId);
    const leadRouteModelResolution = explicitSourceId === null && leadProviderSnapshot
      ? resolveWorkerModelId({
          agent: params.agent,
          model: selectedModel,
          providerId: leadProviderId,
          availableModels,
          providers: agentProviders,
        })
      : null;
    const routableLeadModelResolution =
      leadRouteModelResolution?.ok === true
      && leadProviderSnapshot?.models.includes(leadRouteModelResolution.model)
        ? leadRouteModelResolution
        : null;
    const explicitModelKeepsLeadRoute =
      params.model !== undefined
      && explicitModelResolution?.ok === true
      && (
        selectedModel === lead.model
        || explicitModelResolution.model === lead.model
        || leadProviderSnapshot?.models.includes(explicitModelResolution.model) === true
      );
    const compatibleLeadModelResolution =
      routableLeadModelResolution !== null
      && (params.model === undefined || explicitModelKeepsLeadRoute)
        ? routableLeadModelResolution
        : null;
    const compatibleLeadProviderId = compatibleLeadModelResolution === null
      ? null
      : leadProviderId;
    const inheritedLeadProviderUnusable =
      explicitSourceId === null
      && leadProviderId !== null
      && selectedModel === lead.model
      && routableLeadModelResolution === null;
    const inheritedProviderComesFromDefaults =
      explicitSourceId === null
      && compatibleLeadModelResolution === null
      && !inheritedLeadProviderUnusable
      && inheritedModelComesFromDefaults;
    const inheritedProviderId = explicitSourceId
      ?? compatibleLeadProviderId
      ?? (inheritedLeadProviderUnusable
        ? leadProviderId
        : inheritedProviderComesFromDefaults
          ? workerDefaultProviderId
          : null);
    const cachedProviderMayFallback =
      inheritedProviderComesFromDefaults
      && workerDefaultProviderId !== null;
    const modelResolution = compatibleLeadModelResolution
      ?? explicitModelResolution
      ?? resolveWorkerModelId({
        agent: params.agent,
        model: selectedModel,
        providerId: inheritedProviderId,
        allowProviderFallback: cachedProviderMayFallback,
        availableModels,
        providers: agentProviders,
      });
    if (!modelResolution.ok) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: modelResolution.message };
    }
    const resolvedConfig = resolveWorkerConfig({
      input: params,
      lead,
      defaults,
      availableModels,
      model: modelResolution.model,
      providerId: inheritedProviderId,
      useModelDefaultEffort: !!groupRoute,
    });
    if (!resolvedConfig.ok) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: resolvedConfig.message };
    }
    const defaultProviderId = providerRouting.resolveDefaultProviderIdForModel(
      params.agent,
      resolvedConfig.model,
    );
    const cachedProviderRouteIsStale = params.model === undefined
      && inheritedProviderComesFromDefaults
      && workerDefaultProviderId !== null
      && !agentProviders.some(
        (provider) =>
          provider.id === workerDefaultProviderId
          && provider.models.includes(resolvedConfig.model),
      );
    const inheritedProviderSnapshot = inheritedProviderId === null
      ? undefined
      : agentProviders.find((provider) => provider.id === inheritedProviderId);
    const inheritedProvider = inheritedProviderSnapshot?.models.includes(resolvedConfig.model)
      ? inheritedProviderSnapshot
      : undefined;
    const resolved = {
      ...resolvedConfig,
      // Worker session 必须保存实际生效的来源身份，凭证层才能把官方订阅解析为
      // oauth-bearer。显式来源优先；否则先保留仍提供目标模型的 Lead 来源，再看 defaults；
      // Lead 已绑定但当前断连时保留其意图交给下方 preflight 明确拒绝，不能静默改走
      // Cindy AI；仅 defaults 失效或来源不提供目标模型时回落当前默认来源。
      providerId: explicitSourceId
        ?? inheritedProvider?.id
        ?? (inheritedLeadProviderUnusable ? leadProviderId : defaultProviderId),
    };
    // Fast 与 effort 都按**实际路由来源**自己的模型条目判定(显式来源、defaults 缓存
    // 来源、spawn 默认来源统一)—— getAvailableModels 是跨来源拍平清单(首来源 wins,
    // 且不含连接态),同 id 模型的 supportsFastMode / efforts 在不同来源可分叉:首来源
    // 的元数据会误杀或误放行真实路由来源的能力(codex review 三轮)。
    const routeProviderId = resolved.providerId ?? defaultProviderId;
    const routeProvider = routeProviderId === null
      ? undefined
      : agentProviders.find((provider) => provider.id === routeProviderId);
    // 只有该来源确实带了 Fast 元数据才覆盖;无元数据(旧组装方)保留拍平解析。
    if (routeProvider?.fastModels) {
      const providerSupportsFast = routeProvider.fastModels.includes(resolved.model);
      const leadFallbackFast = lead.agentKind === 'acp' ? false : (lead.fastMode ?? false);
      const requestedFast = agentConsumesExplicitFast(params.agent) && params.fast !== undefined
        ? params.fast
        : (defaults.fastMode ?? leadFallbackFast);
      resolved.fastMode = providerSupportsFast && requestedFast;
    }
    if ((resolved.fastMode === 'ultrafast' || params.fast === 'ultrafast') &&
        (params.agent !== 'codex' || !routeProvider?.ultrafastModels?.includes(resolved.model))) {
      if (params.fast === 'ultrafast') {
        return { ok: false, errorCode: 'INVALID_PARAMS',
          message: `Ultrafast is unavailable for model "${resolved.model}" on the selected account` };
      }
      resolved.fastMode = false;
    }
    // effort 按路由来源自己的条目**重归一定论**:resolveWorkerConfig 按拍平首见
    // 条目归一只是初值(该条目不含连接态、同 id 模型档位表跨来源可分叉),显式
    // 来源、defaults 缓存来源与默认解析来源统一在这里按权威档位表收口 —— 误放行
    // (无档副本携带拍平档位)与误拒(路由来源支持而拍平缺档,explicit 输入已被
    // 暂存为 pendingEffortError,不在归一处 error 早退)两个方向都在此裁决
    // (codex review 两轮)。重归一用与 resolveWorkerConfig 相同的**原始输入**,
    // 不拿已归一值二次级联;路由来源无元数据(旧组装方)时没有更权威的档位表,
    // 按拍平结果落地 —— 含暂存的拒绝。
    const routeEffortMeta = routeProvider?.effortMetaByModel?.[resolved.model];
    if (routeEffortMeta) {
      const leadFallbackEffort = lead.agentKind === 'acp' ? undefined : lead.effort;
      const renormalized = normalizeResolvedEffort({
        model: {
          id: resolved.model,
          efforts: routeEffortMeta.efforts,
          defaultEffort: routeEffortMeta.defaultEffort,
          effortsUnknown: routeEffortMeta.effortsUnknown,
        },
        effort: params.effort ?? (groupRoute ? undefined : defaults.effort ?? leadFallbackEffort),
        explicit: params.effort !== undefined,
      });
      if (!renormalized.ok) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: renormalized.message };
      }
      resolved.effort = renormalized.effort;
    } else if (resolvedConfig.pendingEffortError) {
      return { ok: false, errorCode: 'INVALID_PARAMS', message: resolvedConfig.pendingEffortError };
    }
    const budgetRouteProviderId = resolved.providerId;

    // codex/ 预算模型依赖 Cindy AI API key；XD/default 路由即使因 provider 缺失，
    // 也要先返回这条可操作的凭证错误，避免被下方通用的精确路由失败遮蔽。
    // Agent 在另一台电脑运行时用的是那台的登录与供应商，不按本机的 key 判。
    if (
      !workerAgentDeviceId
      && budgetModelRequiresApiKey(params.agent, resolved.model, deps.readClaudeApiKey() != null)
      && (budgetRouteProviderId === null || budgetRouteProviderId === 'xd')
    ) {
      return {
        ok: false,
        errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
        message: budgetModelRequiresApiKeyMessage(resolved.model),
      };
    }

    // SSH 远端 worker 的模型/来源兼容闸 (codex-connector R23 P2):remote
    // transport 不经本地 proxy — subscription-direct 模型 (chatgpt/xai) 与
    // chat-bridged codex 供应商 (wireProtocol=openai-chat, 其 Responses→Chat
    // 翻译只挂在本地 codex-proxy) 送到远端必失败。ChatInput 对 remoteHostId
    // 已用 excludeSubscriptionDirect / excludeChatBridgedCodex 隐藏
    // (renderer/lib/providerModels.ts 同语义), worker 创建 (UI popover 与
    // MCP 调用) 在此统一拒绝, 失败提前到创建前而非远端运行期。
    if (lead.remoteHostId) {
      if (isSubscriptionDirectModel(resolved.model)) {
        return {
          ok: false,
          errorCode: 'INVALID_PARAMS',
          message:
            `model "${resolved.model}" is not available for SSH remote workers: ` +
            'subscription-direct models require the local proxy path — pick an SSH-compatible model',
        };
      }
      // 未显式来源的 Worker 也必须按最终持久化的实际 routeProvider 判定；否则
      // 默认来源上的 chat-bridged provider 会漏过远端兼容闸。
      if (routeProvider?.localOnlyForSsh === true) {
        return {
          ok: false,
          errorCode: 'INVALID_PARAMS',
          message:
            `provider "${routeProvider.id}" is not available for SSH remote workers: ` +
            'this provider requires local execution — pick an SSH-compatible provider',
        };
      }
    }

    if (
      params.model !== undefined
      && defaultProviderId === null
      && explicitSourceId === null
    ) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: buildProviderRouteUnavailableMessage(
          params.agent,
          null,
          resolved.model,
          undefined,
        ),
      };
    }

    if (cachedProviderRouteIsStale && defaultProviderId === null) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: buildProviderRouteUnavailableMessage(
          params.agent,
          null,
          resolved.model,
          undefined,
        ),
      };
    }

    // 按 Worker 最终解析出的 provider + model 做精确 preflight。只检查“任意 provider 可用”会
    // 掩盖来源丢失,让请求静默落到无关的全局凭证路由。
    if (resolved.providerId !== null) {
      const provider = agentProviders.find((candidate) => candidate.id === resolved.providerId);
      if (!provider || !provider.models.includes(resolved.model)) {
        return {
          ok: false,
          errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
          message: buildProviderRouteUnavailableMessage(
            params.agent,
            resolved.providerId,
            resolved.model,
            provider,
          ),
        };
      }
    }
    if (
      resolved.providerId === null
      && !agentProviders.some((provider) => provider.models.includes(resolved.model))
    ) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: buildProviderRouteUnavailableMessage(
          params.agent,
          null,
          resolved.model,
          undefined,
        ),
      };
    }
    return finishWorkerCreation({ workingDir, worktreeSource, worktreeSourceSelection, workerAgentDeviceId, resolved });

    /** Reserve, start and persist the Worker once its route is settled (built-in and plugin-engine paths). */
    async function finishWorkerCreation(route: {
      workingDir: string;
      worktreeSource?: string;
      worktreeSourceSelection?: WorkerWorktreeSourceSelection;
      workerAgentDeviceId: string | null | undefined;
      resolved: { model: string; providerId: string | null; effort: string | null; fastMode: boolean | 'ultrafast' };
      /** Plugin engines narrow the mode to what they offer; built-in Workers use the creation preference. */
      permissionMode?: OrcaWorkerPermissionMode;
    }): Promise<OrcaWorkerCreationResult> {
      let workingDir = route.workingDir;
      const { worktreeSource, worktreeSourceSelection, workerAgentDeviceId, resolved } = route;
      const workerId = deps.createId();
      let reservation:
        | { ok: true; occupiedSlotsBefore: number }
        | { ok: false; errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED' };
      try {
        const admit = async () => {
          // Preparation may await providers or remote state; recheck the task
          // operation before the final reservation.
          await assertCurrent?.();
          settings.workerHardLimit = deps.readCollaborationSettings().workerHardLimit;
          return deps.reserveWorkerCreation({
            reservationId: workerId,
            teamId: params.teamId,
            label: labelValue,
            hardLimit: settings.workerHardLimit,
            leaseMs: ORCA_WORKER_CREATION_RESERVATION_LEASE_MS,
          });
        };
        reservation = deps.withLeadSendLock
          ? await deps.withLeadSendLock(params.leadSessionId, admit)
          : await admit();
      } catch (err) {
        return toInternalFailure(err);
      }
      if (!reservation.ok) {
        if (reservation.errorCode === 'DUPLICATE_LABEL') {
          return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${labelValue}" already used in this team` };
        }
        if (reservation.errorCode === 'WORKER_CREATION_IN_PROGRESS') {
          return { ok: false, errorCode: 'WORKER_CREATION_IN_PROGRESS', message: `label "${labelValue}" is currently being created` };
        }
        return {
          ok: false,
          errorCode: 'WORKER_LIMIT_HARD_EXCEEDED',
          message: `hard limit ${settings.workerHardLimit} reached`,
          limit: limitSnapshot(settings.workerHardLimit, settings.workerHardLimit),
        };
      }
      const softLimitExceeded = reservation.occupiedSlotsBefore >= settings.workerSoftLimit;
      let reservationValid = true;
      const renewalTimer = setInterval(() => {
        void deps.renewWorkerCreationReservation(workerId, ORCA_WORKER_CREATION_RESERVATION_LEASE_MS)
          .then((renewed) => { if (!renewed) reservationValid = false; })
          .catch(() => { reservationValid = false; });
      }, Math.floor(ORCA_WORKER_CREATION_RESERVATION_LEASE_MS / 3));
      renewalTimer.unref?.();

      let createdWorktreeSessionId: string | undefined;
      let ownedWorktree: WorkerOwnedWorktree | undefined;
      let creationSucceeded = false;
      try {
        await assertCurrent?.();
        const workerSessionId = deps.createSessionId();
        if (params.workerDialogue === true) {
          workingDir = deps.allocateDialogueWorkspace!(workerSessionId, Date.now());
        }
        if (params.worktree) {
          createdWorktreeSessionId = workerSessionId;
          workingDir = await deps.createWorkerWorktree!(workerSessionId, workingDir, worktreeSource!);
          // Checkout may fall back from a missing subproject to its root. Authorize
          // the final directory before any runtime starts, for both UI and tool calls.
          try {
            workingDir = await deps.resolveWorkerWorkingDir(workingDir, workerLead);
          } catch {
            return { ok: false, errorCode: 'INVALID_PARAMS', message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable };
          }
          ownedWorktree = deps.getWorkerWorktree!(workerSessionId);
          if (!ownedWorktree) throw new Error('Worker worktree ownership metadata is unavailable');
          await assertCurrent?.();
        }
        const workerVendorOptions = {
          orcaRole: 'worker' as const,
          orcaWorkflowId: params.teamId,
          orcaLeadSessionId: params.leadSessionId,
          orcaWorkerId: workerId,
          orcaWorkerSessionId: workerSessionId,
          ...(params.botId ? { collabBotId: params.botId } : {}),
        };

        const workerOpts = deps.buildCreateOptsWithStderr({
          id: workerSessionId,
          ...(modelGroup ? { modelGroupStart: modelGroup.token } : {}),
          agentKind: params.agent,
          // 独立对话使用自己的托管目录；未指定意图时保留 Lead 的 workspace 语义。
          // 显式选择项目目录仍在 bootstrap 前完成校验。
          workspaceKind: params.workerDialogue === true ? 'dialogue' : params.workingDir === undefined ? workerLead.workspaceKind : 'project',
          workingDir,
          // remote workerLead 的 worker 继承 remoteHostId:在同一台远端主机上 spawn,
          // workingDir 在该远端校验；本地 workerLead 不带此字段（本地 worker）。
          ...(workerLead.remoteHostId ? { remoteHostId: workerLead.remoteHostId } : {}),
          // Worker 的 Agent 在另一台电脑(或分享)运行：任务与文件仍在本机。缺省跟 Lead。
          ...(workerAgentDeviceId ? { agentDeviceId: workerAgentDeviceId } : {}),
          model: resolved.model,
          providerId: resolved.providerId,
          effort: resolved.effort as MakerSessionCreateOpts['effort'],
          fastMode: resolved.fastMode,
          // 所有创建入口先解析 Worker 创建偏好，再统一透传到这里；不继承 Lead 权限。
          permissionMode: route.permissionMode ?? resolveOrcaWorkerPermissionMode(params.workerPermissionMode),
          title: orcaWorkerTitle(roleValue, labelValue),
          orcaRole: 'worker',
          vendorOptions: workerVendorOptions,
        });

        let workerSession: { id: string; agentKind: EngineKind };
        try {
          // 远端 worker:创建前确保 SSH / agent / codex daemon MCP 注入就绪
          // (本地 workerLead 时 remoteHostId 为空, ensure 内部直接返回)。
          if (workerLead.remoteHostId && deps.ensureRemoteReadyForSessionStart) {
            await deps.ensureRemoteReadyForSessionStart({ createOpts: workerOpts });
          }
          await assertCurrent?.();
          const bootstrapped = await deps.bootstrapSession(workerOpts);
          workerSession = bootstrapped.session;
        } catch (err) {
          if (createdWorktreeSessionId) await cleanupBootstrappedWorkerSession(createdWorktreeSessionId);
          return toInternalFailure(err);
        }

        const renewed = reservationValid
          ? await deps.renewWorkerCreationReservation(workerId, ORCA_WORKER_CREATION_RESERVATION_LEASE_MS).catch(() => false)
          : false;
        if (!renewed) {
          await cleanupBootstrappedWorkerSession(workerSession.id);
          return { ok: false, errorCode: 'INTERNAL', message: 'worker creation reservation expired before persistence' };
        }

        try {
          // Bootstrap and lease renewal both await external work.
          await assertCurrent?.();
          await deps.addOrUpdateWorker({
            id: workerId,
            teamId: params.teamId,
            sessionId: workerSession.id,
            status: 'idle',
            label: labelValue,
            role: roleValue,
            focused: false,
          });
        } catch (err) {
          await cleanupBootstrappedWorkerSession(workerSession.id);
          if (isWorkerLabelConstraintError(err)) {
            return { ok: false, errorCode: 'DUPLICATE_LABEL', message: `label "${labelValue}" already used in this team` };
          }
          return toInternalFailure(err);
        }

        try {
          await deps.markOrcaRoleIfNeeded(workerSession.id, 'worker');
          if (params.botId && deps.linkBotToCollabSession) {
            const linked = await deps.linkBotToCollabSession(params.botId, workerSession.id);
            if (!linked) {
              throw new Error(`companion ${params.botId} is no longer active`);
            }
          }
          await assertCurrent?.();
        } catch (err) {
          await cleanupBootstrappedWorkerSession(workerSession.id);
          await deps.removeWorker(workerId).catch(() => undefined);
          return toInternalFailure(err);
        }

        // Carry the resolved spawn facts through lifecycle/accepted callbacks only;
        // neither the function nor its closure is part of the public result.
        onCreated?.(async () => { await assertCurrent?.(); });
        creationSucceeded = true;
        return {
          ok: true,
          teamId: params.teamId,
          workerId,
          workerSessionId: workerSession.id,
          workingDir,
          ...(ownedWorktree ? { worktree: ownedWorktree, worktreeSource: worktreeSourceSelection } : {}),
          softLimitExceeded,
          limit: limitSnapshot(settings.workerHardLimit, reservation.occupiedSlotsBefore + 1),
          resolved: {
            agent: params.agent,
            model: resolved.model,
            effort: resolved.effort,
            fastMode: resolved.fastMode,
            providerId: resolved.providerId,
            ...(params.modelGroup && groupRoute ? { modelGroup: params.modelGroup } : {}),
            role: roleValue,
            label: labelValue,
            agentDeviceId: workerAgentDeviceId,
            remoteHostId: workerLead.remoteHostId,
          },
        };
      } catch (err) {
        if (!params.worktree) throw err;
        return toInternalFailure(err);
      } finally {
        // Keep the reservation alive until checkout and safe compensation have settled.
        try {
          if (createdWorktreeSessionId && !creationSucceeded) {
            await deps.discardWorkerWorktree!(createdWorktreeSessionId);
          }
        } finally {
          clearInterval(renewalTimer);
          await deps.releaseWorkerCreationReservation(workerId).catch(() => undefined);
        }
      }
    }
  }

  return {
    createWorker,
    createWorkerInTeam,
  };
}
