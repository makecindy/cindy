import type { SavedTeamWorkerCreation } from '../orca/savedTeamCreation.js';
import type { OrcaRosterReceipt } from '../orca/rosterReceipt.js';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { normalizeOrcaWorkerLabel } from '@cindy/maker-shared/orca-team';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlDispatchOutcome, ControlResult, ControlWorkerEngine } from '../lizi_xdtHelperMcpServer.js';
import { okPayload, errorPayload } from './_payload.js';

const WORKER_LABEL_PATTERN = /^[a-z0-9_-]+$/i;

export interface WorkerLimitSnapshot {
  workerHardLimit: number;
  occupiedSlots: number;
  remainingSlots: number;
}

type CreateWorkerErrorCode =
  | 'INVALID_PARAMS'
  | 'NOT_FOUND'
  | 'WORKER_LIMIT_HARD_EXCEEDED'
  | 'DUPLICATE_LABEL'
  | 'WORKER_CREATION_IN_PROGRESS'
  | 'WORKTREE_CREATION_FAILED'
  | 'BUDGET_MODEL_REQUIRES_API_MODE'
  | 'NO_PROVIDER_FOR_AGENT'
  | 'PROVIDER_ROUTE_UNAVAILABLE'
  | 'DEVICE_LINK_ACCESS_REVOKED'
  | 'REMOTE_AGENT_DEVICE_UNREACHABLE'
  | 'REMOTE_AGENT_SHARE_PAUSED'
  | 'REMOTE_AGENT_SHARE_REMOVED'
  | 'REMOTE_AGENT_SHARE_UNAVAILABLE'
  | 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'BUSY'
  | 'REMOTE_WORKDIR_NOT_FOUND'
  | 'REMOTE_WORKDIR_NOT_DIRECTORY'
  | 'REMOTE_WORKDIR_INVALID'
  | 'REMOTE_WORKDIR_UNAVAILABLE'
  | 'DELIVERY_UNKNOWN'
  | 'USER_CANCELLED'
  | 'CONFIRM_TIMEOUT'
  | 'PERMISSION_DENIED'
  | 'TEAM_ENDED_SKIPPED'
  | 'CONFLICT';

export const LOCAL_AGENT_DEVICE = 'local';

export function toHostAgentDeviceId(value: string | undefined): { agentDeviceId?: string | null } {
  if (value === undefined) return {};
  return { agentDeviceId: value === LOCAL_AGENT_DEVICE ? null : value };
}

export function resolveProviderDevicePatch(
  providerDeviceId: string | undefined,
  agentDeviceId: string | undefined,
): { ok: true; agentDeviceId?: string | null } | { ok: false; message: string } {
  const p = providerDeviceId?.trim();
  const a = agentDeviceId?.trim();
  if (providerDeviceId !== undefined && !p) {
    return { ok: false, message: 'provider_device_id 不能为空。' };
  }
  if (agentDeviceId !== undefined && !a) {
    return { ok: false, message: 'agent_device_id 不能为空。' };
  }
  if (p !== undefined && a !== undefined && p !== a) {
    return { ok: false, message: 'provider_device_id 与 agent_device_id 同时提供时必须一致。' };
  }
  const chosen = p ?? a;
  if (chosen === undefined) return { ok: true };
  return { ok: true, agentDeviceId: chosen === LOCAL_AGENT_DEVICE ? null : chosen };
}

export interface WorkerCreationResolved {
  agent: ControlWorkerEngine;
  model: string;
  providerId: string | null;
  modelGroup?: string;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
}
export interface WorkerCreationDefaults {
  source: 'memory' | 'original-policy' | 'explicit' | 'remote-default';
  fallbackReason?: string;
}
export interface CreateWorkerSuccessData {
  worktreeSource?: { sourceBranch: string; source: 'memory' | 'current' | 'explicit'; fallbackReason?: string };
  resolved?: WorkerCreationResolved;
  defaults?: WorkerCreationDefaults;
  executionDeviceId?: string;
  workerId: string;
  workerSessionId: string;
  recovered?: boolean;
  workingDir?: string;
  worktree?: { path: string; branch: string };
  softLimitExceeded?: boolean;
  dispatched?: boolean;
  dispatchOutcome?: ControlDispatchOutcome;
  queuedMessageId?: string;
}

export type CreateWorkerControlResult = ControlResult<CreateWorkerSuccessData, CreateWorkerErrorCode> & {
  limit?: WorkerLimitSnapshot;
};

export interface CreateWorkerDeps extends OrcaRosterReceipt {
  sessionId: string | undefined;
  vendorOptions?: Record<string, unknown>;
  getSessionContext?: () => {
    sessionId?: string;
    vendorOptions?: Record<string, unknown>;
  };
  createWorker: (params: {
    leadSessionId: string;
    role: string;
    botId?: string;
    agent?: ControlWorkerEngine;
    model?: string;
    providerId?: string;
    modelGroup?: string;
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
    fast?: boolean | 'ultrafast';
    label: string;
    workingDir?: string;
    worktree?: { sourceBranch?: string };
    executionDeviceId?: string;
    agentDeviceId?: string | null;
    initialTask?: string;
    initialTaskImages?: string[];
    retryRejectedInitialTask?: boolean;
    savedTeam?: SavedTeamWorkerCreation;
  }) => Promise<CreateWorkerControlResult>;
}

export const imagesListSchema = z.preprocess(
  (value) => {
    if (Array.isArray(value)) {
      return value.some((item) => Array.isArray(item)) ? (value as unknown[]).flat(1) : value;
    }
    if (value && typeof value === 'object') {
      const item = (value as { item?: unknown }).item;
      if (item === undefined) return value;
      value = item;
      if (Array.isArray(value)) {
        return value.some((x) => Array.isArray(x)) ? (value as unknown[]).flat(1) : value;
      }
    }
    if (typeof value === 'string' && value.trim().length > 0) return [value];
    return value;
  },
  z.array(z.string().min(1)).max(8),
);

export const createWorkerSpecSchema = z.object({
  role: z
    .string()
    .min(1)
    .max(32)
    .describe('worker 角色: developer / reviewer / tester / merger 或自定义 string'),
  agent: z
    .enum(['claude-code', 'codex', 'pi', 'acp'])
    .optional()
    .describe('可选，当 Lead 本身运行在 ACP 插件引擎且未显式指定路由时（本机省略 agent/provider_id/model_group/bot_id，跨电脑同时省略 model/agent_device_id），会优先自动沿用同一可用 ACP 引擎；不可用时再回退。跨电脑有 remote_worker_default 时省略即可使用该默认值。其他情况省略时使用适用的手工组合，无法确定时需指定 agent。acp = 插件提供的执行引擎（list_available_models 的 plugin_engines），须同时传 provider_id。'),
  model: z
    .string()
    .optional()
    .describe('可选，Worker 模型 id；ACP Lead 本机省略 agent 且仅传本引擎支持的 model 时自动沿用当前 ACP 引擎，传内置模型 id 时回退内置推断。其他情况不传优先使用适用的手工组合，否则走原默认策略。有适用的手工组合时，只传 model 可按目录推断 agent，歧义时须指定 agent；没有适用组合时需同时指定 agent。'),
  provider_id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('可选, 模型来源 provider id; 应使用 list_available_models 返回的 provider_id, 不传使用适用的手工组合，否则由 host 按原策略解析'),
  model_group: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('可选，自定义路由 / 模型组 id(取 list_available_models 的 custom_routes[].id 或 merged_provider_routes[].id；跨电脑建 Worker 时先查目标 execution_device_id 的 list_available_models)。按路由自动选路并持续托管该 Worker；不能与 agent / model / provider_id / agent_device_id 同传，可搭配 execution_device_id / effort / fast。'),
  effort: z
    .enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
    .optional()
    .describe('可选, reasoning/thinking 强度。Codex GPT worker 支持 low/medium/high/xhigh，部分模型(如 GPT-5.6 Sol)还支持 max/ultra；Claude 支持到 max。显式传入时必须匹配所选 model 能力；当前 worker 模型都不把 minimal 作为可选档。'),
  fast: z
    .union([z.boolean(), z.literal('ultrafast')])
    .optional()
    .describe('可选, 是否给 worker 开启 Fast 模式。对 codex 与 pi worker 生效(且需所选模型支持 Fast); acp 按 models[].speeds; claude-code 忽略。不传则继承默认。'),
  label: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(WORKER_LABEL_PATTERN)
    .describe('worker 短标识, 1-32 chars, 只能含字母、数字、-、_, 同 workflow 内唯一'),
  initial_task: z
    .string()
    .min(1)
    .optional()
    .describe('可选, 创建后立即派给 worker 的第一条消息。正文要自包含：目标、背景、边界与交付要求直接写在这里，文件只作补充并给绝对路径——新建 worktree 的 worker 目录里没有你未提交的文件，另一台电脑上的 worker 读不到这台电脑的任何文件'),
  images: imagesListSchema
    .optional()
    .describe('可选, 随 initial_task 发给 worker 的图片(png/jpeg/gif/webp, 最多 8 张); 必须是扁平字符串数组, 每张图一个字符串, 如 ["cindy-media://...png"]; 仅本机 worker 支持, SSH 远端 worker 会拒绝; 不传 initial_task 时忽略。地址两类: (a) 用户在对话里贴的图 — 把上下文 <cindy-host-image-references> 里的 uri 原样传入; (b) Lead 自己落盘的本机绝对路径'),
  working_dir: z.string().min(1).max(4096).refine((value) => value.trim().length > 0).optional()
    .describe('可选，Worker 所在主机上已存在的绝对目录。省略时继承 Lead 任务记录的工作目录（启动时的目录），不会跟随之后 cd 进入的 worktree。希望共用你当前的 worktree（含 git worktree add 自建的）时，请显式传其绝对路径；需要独立的新 worktree 时用 new_worktree。显式 working_dir / new_worktree 按会话权限审批。指定 execution_device_id 时目录属于那台电脑，省略由那台分配；校验失败不回退。'),
  new_worktree: z.object({
    source_branch: z.string().min(1).max(1024)
      .refine((value) => value.trim().length > 0 && !value.startsWith('-') && !Array.from(value).some((character) => character.charCodeAt(0) < 32))
      .optional()
      .describe('可选，源分支或提交；省略时：与 Lead 同一仓库时使用目标目录当前分支或提交；其他仓库或另一台电脑上的项目优先使用该项目的新任务源分支记忆，没有可用记忆则使用当前分支或提交。'),
  }).strict().optional()
    .describe('可选，为 Worker 新建自有 Git worktree，传 {} 使用默认源分支。适用于有提交的 Git 项目；SSH 不支持；指定 execution_device_id 时须提供目标电脑的 working_dir，且目标电脑须支持远程 Worker worktree。working_dir 指定源项目，返回 working_dir 才是 Worker 实际目录。此选项按会话权限审批。归档 Worker 时按普通任务规则回收该 worktree，未提交改动先快照。'),
  execution_device_id: z.string().trim().min(1).max(128).optional()
    .describe('可选，运行设备：同账号另一台电脑的设备 id，只能取 get_workspace_info 返回的 execution_devices 中 supported=true 的 device_id。指定后 Worker 的任务、目录、命令与文件都在那台电脑；省略则与 Lead 同一台。那台离线、未开启远程控制或版本过旧时创建失败，不会回退到本机。'),
  agent_device_id: z.string().trim().min(1).max(128).optional()
    .describe('可选，Worker 的 Agent 位置：取 list_available_models 的 locations[].agent_device_id；"local" 为 Worker 工作电脑。指定 execution_device_id 时省略用那台的默认；否则优先使用适用的手工组合，没有适用记忆时跟 Lead。'),
  bot_id: z.string().trim().min(1).max(128).optional()
    .describe('可选，直接指定已有伙伴 id（来自 list_agents 或队友名册）作为本次 Worker 上岗，复用该伙伴的模型配置、记忆、Skill 与能力。不传则建普通临时 Worker。'),
}).strict();

export type CreateWorkerSpec = z.infer<typeof createWorkerSpecSchema>;

export function validateCreateWorkerModelGroup(
  spec: Pick<CreateWorkerSpec, 'model_group' | 'agent' | 'model' | 'provider_id' | 'agent_device_id' | 'execution_device_id'>,
): string | null {
  if (spec.model_group === undefined) return null;
  if (
    spec.agent !== undefined
    || spec.model !== undefined
    || spec.provider_id !== undefined
    || spec.agent_device_id !== undefined
  ) {
    return 'model_group 与 agent / model / provider_id / agent_device_id 不能同时提供。';
  }
  return null;
}

export function hardLimitSuggestions(): string[] {
  return [
    '在协同设置中提高 Worker hard limit 后，只重试未创建项。',
    '复用已有 Worker，通过 send_to_worker 继续派发任务。',
    '归档不再需要的 Worker 释放名额，或把剩余任务分批执行。',
  ];
}

export function hardLimitUserReport(limit: WorkerLimitSnapshot): string {
  return `已到 Worker 数量上限 ${limit.workerHardLimit}（已占用 ${limit.occupiedSlots} 个槽位，剩余 ${limit.remainingSlots} 个）。既有 Worker 不受影响，可以继续通过 send_to_worker 派活；要再加 Worker，需在协同设置里提高上限，或归档不再需要的 Worker 释放名额。`;
}

export function toWorkerLimitPayload(limit: WorkerLimitSnapshot | undefined): Record<string, number> | undefined {
  if (!limit) return undefined;
  return {
    hard_limit: limit.workerHardLimit,
    occupied_slots: limit.occupiedSlots,
    remaining_slots: limit.remainingSlots,
  };
}

export const REMOTE_WORKER_DEFAULT_HINT = '跨电脑派活前先查 get_workspace_info。若有 remote_worker_default，普通 Worker 优先用该默认配置，优先级高于自动匹配的路由和手工记忆。传 execution_device_id 和任务参数，省略 agent、model、provider_id、agent_device_id、model_group 和 effort，由任务所在电脑填入默认值。用户指定的参数照传。默认模型不可用时告知用户，不要自行替换。';

const DESCRIPTION = [
  '在当前 workflow 内创建新 worker session。',
  REMOTE_WORKER_DEFAULT_HINT,
  '注:create_worker 建的是 Orca worker(session 级、持久、UI 可见),不是 subagent。若用户要的是 subagent(一次性、用完即弃),请用你自己的原生 subagent 机制(如 Codex 的 spawn_agent、Claude Code 的 Task 工具),不要用 create_worker。' +
  'Orca worker 永远不是 subagent 的替代品;你没有原生 subagent 机制时,如实告知用户并请他决定,不要拿 worker 顶替。',
  '用户一次要求创建 2 个及以上 Worker 时必须改用 create_workers；不要并行或连续多次调用 create_worker。',
  '',
  '参数:',
  '- role: worker 角色 (developer / reviewer / tester / merger 或自定义 string)',
  '- agent: 可选 (codex / claude-code / pi / acp)。acp = 插件提供的引擎：取同一 execution_device_id / agent_device_id 查询的 list_available_models.plugin_engines，传其 provider_id 与 models[].id（default = 由引擎自己选）。跨电脑工作设备须为同账号电脑；模型来源由工作电脑按其可用目录和权限校验。当 Lead 本身运行在 ACP 插件引擎且未显式指定路由（本机省略 agent/provider_id/model_group/bot_id，跨电脑同时省略 model/agent_device_id）时，会优先自动沿用同一可用 ACP 引擎，不可用再回退手工记忆 / remote_worker_default。选择插件引擎时不使用创建偏好。其他情况不传按用户在创建 Worker 面板手工提交过的组合；没有适用记忆时需指定 agent。记忆整条不可用且未能确定 agent 时返回 INVALID_PARAMS，指定 agent 后重试即可。显式来源或位置完全禁用记忆，agent/model/effort/fast 都走原策略。',
  '- model: 可选，Worker 模型 id；ACP Lead 本机省略 agent 且仅传当前 ACP 引擎提供的 model 时会解析为该 ACP 引擎，传内置模型 id 时无缝回退手工组合或内置推断。其他情况不传优先使用适用的手工组合，否则走原默认策略。有适用的手工组合时，只传 model 可按目录推断 agent，歧义时须指定 agent；没有适用组合时需同时指定 agent。',
  '- provider_id: 可选, 模型来源 provider id。优先使用 list_available_models 对应模型返回的 provider_id；显式传入后 host 会严格校验该来源已连接且提供所选模型。',
  '- model_group: 可选，自定义路由 / 模型组 id（取 list_available_models 的 custom_routes[].id 或 merged_provider_routes[].id）。当用户按路由名/角色派活（如「找苦工去写测试」「让专家来 review」）或未指定具体模型且存在匹配的自定义路由时，优先传 model_group 由路由自动选路并持续托管（撞配额/故障自动接替）；支持搭配 execution_device_id（须取目标运行设备的 list_available_models 返回的 custom_routes[].id）、effort / fast；不能与 agent / model / provider_id / agent_device_id 同传。',
  '- effort: 可选, reasoning/thinking 强度 (low / medium / high / xhigh / max / ultra)。Codex: 映射 OpenAI reasoning effort(max/ultra 仅部分模型如 GPT-5.6 Sol 支持); Claude Code: 映射 extended thinking token 预算(无 ultra,自动降级为 max)。显式传入时必须匹配所选 model 能力；当前 worker 模型都不把 minimal 作为可选思考档。',
  '- fast: 可选 boolean 或 "ultrafast"（仅支持该档位的 Codex 模型，或 speeds 含 ultrafast 的插件引擎模型）, 是否给 worker 开启 Fast 模式 (更快输出)。用户明确说「fast / 快速 / 开/关 fast」时显式传。对 codex 与 pi worker 生效 (且需所选模型声明 supportsFastMode; 否则自动降级为关); acp worker 只能选 plugin_engines[].models[].speeds 声明的档位，否则创建失败; claude-code worker 忽略此参数 (其 fast mode 在 agent 层为 no-op)。不传优先用适用的手工组合，否则按原策略用 New Maker 面板默认或 Lead 的 fastMode。',
  '- label: worker 短标识, 1-32 chars, 只能含字母、数字、-、_, 同 workflow 内唯一, 用于 switch_focus 定位',
  '- working_dir: 可选，Worker 所在主机上已存在的绝对目录。省略时继承 Lead 任务记录的工作目录（启动时的目录），不会跟随之后 cd 进入的 worktree。希望共用你当前的 worktree（含 git worktree add 自建的）时，请显式传其绝对路径；需要独立的新 worktree 时用 new_worktree。显式 working_dir / new_worktree 按会话权限审批。指定 execution_device_id 时目录属于那台电脑，省略由那台分配；校验失败不回退。',
  '- new_worktree: 可选对象，为 Worker 新建自有 worktree；source_branch 可省略，与 Lead 同一仓库时默认目标目录当前分支或提交，其他仓库或另一台电脑上的项目优先使用该项目的新任务源分支记忆，再回退当前分支或提交。适用于有提交的 Git 项目，SSH 不支持。指定 execution_device_id 时必须显式提供目标电脑上项目根目录的 working_dir，且目标电脑须支持远程 Worker worktree；不会改用别的电脑或目录。对话 Lead 创建 worktree 时也须显式指定项目。返回 working_dir 为实际启动目录，worktree 包含自有检出目录和新分支；Worker 在本机运行时，worktree_source 返回实际源分支及回退原因。归档按普通任务规则回收，未提交改动先快照。',
  '- execution_device_id: 可选，运行设备(同账号另一台电脑)的 device_id，只能取 get_workspace_info 的 execution_devices 里 supported=true 的值；指定后 Worker 的任务、目录、命令与文件都在那台电脑，结果仍自动回报给你。用户没有要求放到别的电脑时不要传。',
  '- agent_device_id: 可选，Agent 使用哪台电脑的远程供应商；"local" 为 Worker 工作电脑。指定 execution_device_id 时先用同参数的 list_available_models 查 model / provider_id / locations；省略位置优先使用适用的手工组合，否则按原策略跟 Lead（运行设备使用工作电脑默认）。',
  '- initial_task 的正文要自包含：目标、背景、边界与交付要求写进正文，文件只作补充并给绝对路径。返回的 file_access 说明这个 worker 能看到什么：lead_working_directory = 与你同一目录；own_worktree / explicit_directory = 同一台电脑的另一个目录（没有你未提交的文件，代码用提交或分支交接）；other_computer = 另一台电脑，读不到这台电脑的任何文件。',
  '- 返回的 initial_task_state 说明首条任务的真实状态：delivered = 已送达并开始处理；queued = 已排队、尚未开始；unknown = 送达未确认、正在核对，请勿重复派发；not_delivered = worker 已创建但任务没送到；none = 没有附任务。创建成功不等于任务已完成，向用户汇报时按这个状态如实说。',
  "- initial_task: 可选, 创建后立即派给 worker 的第一条消息；dispatch_outcome.wakeKind=queued 表示首条任务已成功入队(此时回传 queued_message_id, 被消费前可用 get_worker_queue_status / update_queued_message / cancel_queued_message / merge_queued_messages 管理)；dispatch_outcome.kind='session-dispatch' 且 dispatched=false，或 kind='host-send' 且 accepted=false（DELIVERY_UNKNOWN 除外），表示 worker 已创建但首条任务未送达 / 派发失败",
  "- images: 可选, 随 initial_task 发的图片(最多 8 张, 仅本机 worker)。用户在对话里贴的图, 把上下文 <cindy-host-image-references> 里的 uri 原样传入; Lead 自己落盘的文件传本机绝对路径。",
  '',
  '【硬边界】',
  '- worker 数量达软上限 → 创建仍成功, payload.warning = WORKER_LIMIT_SOFT_EXCEEDED',
  '- worker 数量达硬上限 → 返 WORKER_LIMIT_HARD_EXCEEDED (拒绝创建)；payload.user_report 是面向用户的现成句子（含剩余槽位与可行动作），逐字转告，不要只报错误码',
  '- label 与团队里现有的 worker 重复 → 返 DUPLICATE_LABEL（已归档 worker 的名字可以直接重新使用）',
  '- 同 label 的另一个 Worker 正在创建 → 返 WORKER_CREATION_IN_PROGRESS',
  '- 远程 worktree 创建失败且已清理 → 返 WORKTREE_CREATION_FAILED。告知用户回执原因，修正后可以用同名重试。',
  '- 当前 lead session 不存在或没有 active team → 返 NOT_FOUND',
  '- role / label / model 等参数不合法 → 返 INVALID_PARAMS',
  '- 选了 tier=budget (openai-codex/ 或 codex/ 前缀模型) 但当前 Codex 不在 API key 模式 → 返 BUDGET_MODEL_REQUIRES_API_MODE: 应如实告知用户「该模型需切换到 API key 模式才能使用」, 不要擅自改用官方版顶替 (除非用户明确同意)。',
  '- 该 agent 没有任何已连接的模型供应商 (provider) → 返 NO_PROVIDER_FOR_AGENT: 应如实把 message 转告用户 (去「设置 → 模型供应商」连接一个支持该 agent 的供应商), 或按 message 建议改用「已连接供应商的另一个 agent」创建 worker; 不要反复重试同一 agent。',
  '- Worker 解析出的精确 provider + model 路由当前不可用 → 返 PROVIDER_ROUTE_UNAVAILABLE: 应如实把 message 转告用户并调整模型或供应商; 不要按“完全没有供应商”处理，也不要反复重试同一路由。',
  '- DEVICE_LINK_ACCESS_REVOKED 表示模型电脑已撤销任务电脑的访问权限。请告知用户可在模型电脑上重新允许访问后重试。',
  '- 指定的运行设备或 agent_device_id 那台离线 / 未开启远程控制 → 返 REMOTE_AGENT_DEVICE_UNREACHABLE(分享来的供应商不可用 → REMOTE_AGENT_SHARE_*)；运行设备版本过旧 → 返 UNSUPPORTED_CAPABILITY。都不会改在本机创建：如实告知用户，由用户决定换设备或改在本机。',
].join('\n');

export function createdWorkerRosterMember(workerId: string, label: string, role: string) {
  const normalizedLabel = normalizeOrcaWorkerLabel(label);
  return { workerId, label: normalizedLabel.ok ? normalizedLabel.value : label, role: role.trim() };
}

export function registerCreateWorkerTool(
  registry: XdtHelperToolRegistry,
  deps: CreateWorkerDeps,
): void {
  registry.register({
    name: 'create_worker',
    category: 'control',
    description: DESCRIPTION,
    inputShape: createWorkerSpecSchema.shape,
    handler: async ({ role, bot_id, agent, model, provider_id, model_group, effort, fast, label, initial_task, images, working_dir, new_worktree, execution_device_id, agent_device_id }) => {
      const ctx = deps.getSessionContext?.() ?? deps;
      if (!ctx.sessionId) {
        return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead。');
      }
      if (ctx.vendorOptions?.orcaRole === 'worker') {
        return errorPayload(
          'WORKER_CANNOT_NEST',
          'create_worker 是 Orca Lead 创建 worker session 的入口,不是 subagent 入口。若用户明确要求 subagent / 子代理,请使用你自己的原生 subagent 机制(如 Codex 的 spawn_agent、Claude Code 的 Task/Agent 工具),不要使用 Orca create_worker / start_team。没有原生 subagent 机制时如实告知用户,Orca worker 不是它的替代品。',
        );
      }
      const modelGroupError = validateCreateWorkerModelGroup({
        model_group,
        agent,
        model,
        provider_id,
        agent_device_id,
        execution_device_id,
      });
      if (modelGroupError) {
        return errorPayload('INVALID_PARAMS', modelGroupError);
      }
      const receipt = await deps.captureRosterReceipt?.(ctx.sessionId);
      const result = await deps.createWorker({
        leadSessionId: ctx.sessionId,
        role,
        ...(bot_id !== undefined ? { botId: bot_id } : {}),
        agent,
        model,
        providerId: provider_id,
        ...(model_group !== undefined ? { modelGroup: model_group } : {}),
        effort,
        fast,
        label,
        ...(working_dir !== undefined ? { workingDir: working_dir } : {}),
        ...(images ? { initialTaskImages: images } : {}),
        ...(new_worktree !== undefined ? { worktree: new_worktree.source_branch === undefined ? {} : { sourceBranch: new_worktree.source_branch } } : {}),
        ...(execution_device_id !== undefined ? { executionDeviceId: execution_device_id } : {}),
        ...toHostAgentDeviceId(agent_device_id),
        initialTask: initial_task,
      });
      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程协同服务尚未就绪。`);
        }
        return errorPayload(result.errorCode, result.message, {
          ...(result.limit ? { limit: toWorkerLimitPayload(result.limit) } : {}),
          ...(result.errorCode === 'WORKER_LIMIT_HARD_EXCEEDED' && result.limit
            ? {
                user_report: hardLimitUserReport(result.limit),
                suggestions: hardLimitSuggestions(),
              }
            : {}),
        });
      }
      receipt?.confirmMembers([createdWorkerRosterMember(result.workerId, label, role)]);
      return okPayload({
        worker_id: result.workerId,
        worker_session_id: result.workerSessionId,
        ...(result.workingDir !== undefined ? { working_dir: result.workingDir } : {}),
        ...(result.worktree ? { worktree: result.worktree } : {}),
        role,
        ...workerCreationRoutePayload(result, agent),
        ...workerHandoffPayload({ initial_task, working_dir }, result),
        label,
        ...(result.dispatched !== undefined ? { dispatched: result.dispatched } : {}),
        ...(result.dispatchOutcome ? { dispatch_outcome: result.dispatchOutcome } : {}),
        ...(result.queuedMessageId ? { queued_message_id: result.queuedMessageId } : {}),
        ...(result.softLimitExceeded ? { warning: 'WORKER_LIMIT_SOFT_EXCEEDED' } : {}),
        ...(result.limit ? { limit: toWorkerLimitPayload(result.limit) } : {}),
      });
    },
  });
}

export type InitialTaskState = 'none' | 'delivered' | 'queued' | 'unknown' | 'not_delivered';

export function initialTaskState(
  hasInitialTask: boolean,
  result: Pick<CreateWorkerSuccessData, 'dispatched' | 'dispatchOutcome' | 'queuedMessageId'>,
): InitialTaskState {
  if (!hasInitialTask) return 'none';
  const outcome = result.dispatchOutcome;
  if (outcome?.kind === 'host-send' && outcome.code === 'DELIVERY_UNKNOWN') return 'unknown';
  const sessionDispatched = outcome?.kind === 'session-dispatch' && outcome.dispatched;
  if (result.queuedMessageId || (sessionDispatched && outcome.wakeKind === 'queued')) return 'queued';
  if (result.dispatched === true || sessionDispatched) return 'delivered';
  return result.dispatched === false || outcome ? 'not_delivered' : 'unknown';
}

export type WorkerFileAccess =
  | 'lead_working_directory'
  | 'own_worktree'
  | 'explicit_directory'
  | 'other_computer';

const HANDOFF_HINTS: Record<Exclude<WorkerFileAccess, 'lead_working_directory'>, string> = {
  own_worktree:
    'This worker has its own worktree on the same computer: files you have not committed are not in it. ' +
    'Give absolute paths for files it should read, and hand code over through commits or branches.',
  explicit_directory:
    'This worker runs in another directory on the same computer: give absolute paths for files outside it.',
  other_computer:
    'This worker runs on another computer and cannot read any file on this one: put what it needs in the message ' +
    'text, and hand code over through a pushed branch.',
};

export function workerHandoffPayload(
  spec: { initial_task?: string; working_dir?: string },
  result: CreateWorkerSuccessData,
): { initial_task_state: InitialTaskState; file_access: WorkerFileAccess; handoff_hint?: string } {
  const fileAccess: WorkerFileAccess = result.executionDeviceId
    ? 'other_computer'
    : result.worktree
      ? 'own_worktree'
      : spec.working_dir !== undefined
        ? 'explicit_directory'
        : 'lead_working_directory';
  return {
    initial_task_state: initialTaskState(spec.initial_task !== undefined, result),
    file_access: fileAccess,
    ...(fileAccess === 'lead_working_directory' ? {} : { handoff_hint: HANDOFF_HINTS[fileAccess] }),
  };
}

export function workerCreationRoutePayload(result: CreateWorkerSuccessData, requestedAgent?: ControlWorkerEngine) {
  return {
    agent: result.resolved?.agent ?? requestedAgent,
    ...(result.worktreeSource ? { worktree_source: { source_branch: result.worktreeSource.sourceBranch,
      source: result.worktreeSource.source,
      ...(result.worktreeSource.fallbackReason ? { fallback_reason: result.worktreeSource.fallbackReason } : {}) } } : {}),
    ...(result.resolved ? { model: result.resolved.model, provider_id: result.resolved.providerId,
      ...(result.resolved.modelGroup ? { model_group: result.resolved.modelGroup } : {}),
      agent_device_id: result.resolved.agentDeviceId ?? LOCAL_AGENT_DEVICE,
      ...(result.resolved.remoteHostId ? { remote_host_id: result.resolved.remoteHostId } : {}),
      effort: result.resolved.effort, fast: result.resolved.fastMode } : {}),
    ...(result.executionDeviceId ? { execution_device_id: result.executionDeviceId } : {}),
    ...(result.recovered && result.executionDeviceId ? { execution_availability: 'unknown' as const } : {}),
    ...(result.defaults ? { defaults: { source: result.defaults.source,
      ...(result.defaults.fallbackReason ? { fallback_reason: result.defaults.fallbackReason } : {}) } } : {}),
  };
}
