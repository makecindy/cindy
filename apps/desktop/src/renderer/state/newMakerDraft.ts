import {
  markRemoteDraftEngineManuallySelected, persistedDraftVendor, resetRemoteDraftEngineFollow, vendorAfterRemotePreferenceWrite,
} from '@/features/cc-agent/remoteDraftEngineFollow';
/**
 * newMakerDraft —— "/cc-agent/new" 草稿状态 + vendor 偏好的 localStorage 持久化。
 *
 * 设计：
 *   - sidebar 顶部 "+ New Maker" 不再立即 createSession；改为 navigate('/cc-agent/new')
 *     并由 NewMakerDraftRoute 消费此 store 的状态。
 *   - vendor 当前选择 + 每个 vendor 上次的 model/effort/permissionMode 都存这里。
 *     Fast Mode 按模型记忆;workingDir 也存这里(初次为 null,Project 行内 + 会预填到此)。
 *   - 文本内容仍由 ChatInput 自己的 composerDraftStore 按 sessionId='new' 持久化,本 store 不掺和。
 *   - 附件不持久化(useAttachments 内存为主)。
 *   - localStorage key 带 v1 后缀便于将来 schema 升级时静默回退。
 *
 * 跨 app 重启行为(冒险者明确要求):
 *   - vendor / lastByVendor / fastModeByModel / workingDir → 保留
 *   - 文本(composerDraftStore) → 保留
 *   - 附件 → 丢失(产品决策)
 *   - extraDirs → 丢失(2026-07-25 用户定稿:引用目录是单次草稿的临时授权范围,
 *     不是偏好记忆;静默还原会让旧目录无感知地带进新会话)
 */

import { isSharedTaskPeer } from '@cindy/device-link';
import {
  sanitizeLocalCustomModelGroupSelection,
  sanitizeModelGroupSelection,
  type ModelGroupSelection,
} from '../../shared/modelGroups';
import { isPluginEngineEffort, isPluginEnginePermissionModeId, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import { isSharedPermissionMode, resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import type { PluginEngineSelection } from '@/lib/pluginEngineSelection';
import { useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import {
  sameAppDefaultModelOverlay,
  sameModelRoute,
  type AppDefaultModelOverlay,
  type AppDefaultModelSelection,
} from '../../shared/appDefaultModelSelection';
import type { BotModelRoute } from '../../shared/botModelChain';
import type { ModelRoute } from '@cindy/maker-shared/model-route';

import type { MakerVendor } from '@/lib/ccAgent.types';
import { isSelectableVendor, type SelectableVendor } from '@/lib/agentVendors';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import { getDefaultModelForVendor } from '@/lib/modelDefinitions';
import { isKnownProductDefaultTupleIdentity } from '@/lib/newMakerDefaultTuple';
import type { OrcaWorkerPermissionMode } from '../../shared/orca-worker-permission-mode';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths';

const STORAGE_KEY = 'xdt:newMakerDraft:v1';
let activeDataOwnerId: string | null = null;

function storageKey(): string {
  return activeDataOwnerId ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}` : STORAGE_KEY;
}

export interface VendorPrefs {
  model: string;
  /** Confirmed deletion invalidated this local default; its old route is diagnostic only. */
  modelSelectionPending?: true;
  effort: Effort;
  permissionMode: PermissionMode;
  /** Explicit picker choice; absent legacy non-auto values are preserved. */
  permissionModeCustomized?: boolean;
  /**
   * 计划模式一级开关(与 permissionMode 正交)。草稿开着时,发送建会话透传
   * planModeEnabled 落库 + createOpts.planMode 生效。老 localStorage 缺字段 → false。
   */
  planMode: boolean;
  /**
   * per-vendor 记忆的「来源(供应商)」显式选择。null = 跟随该 agent 原生默认路由。
   * 与 model/effort 同口径:切 vendor / 重启后由 ChatInput 的 initialProviderId seed 回填,
   * 发送建会话时透传给 createSession,使草稿选定的来源在新会话里生效(与会话内切来源一致)。
   */
  providerId?: string | null;
}

/**
 * 草稿阶段的协同(Lead+Worker)开关状态。
 *
 * 之前是 NewMakerDraftRoute 内部的 useState(纯内存),和 workingDir 的 localStorage
 * 持久化不一致——重启 / 切走再回 /cc-agent/new 都会丢。
 * 现在并入 draft store: 协同 + workdir 都从 newMakerDraft 这一个 store 读写,
 * 行为统一,重启也能恢复上次选择。
 *
 * 协同与工作区形态正交:项目和对话草稿都能开启;只有真正开始一次新草稿时才把
 * enabled 复位为 false,避免把上一次发送的协同选择静默带到下一次。
 */
/**
 * 「开启协同」弹窗(CreateWorkerPopover)收集的 Worker 详细配置。
 * 草稿态没有 sessionId 无法立刻起 worker,故把富配置存进 draft,createSession 后透传给 enableOrca
 * (与会话内 requestEnableCollab 同口径)。老 draft / 未配置时为 undefined,createSession 回退默认。
 */
export interface CollabWorkerConfig {
  role: string;
  /** 可选：首个 Worker 绑定已有本地伙伴（不跨重启持久化，与 initialTask 同口径）。 */
  botId?: string;
  model: string;
  modelGroup?: string;
  effort?: Effort;
  fast?: boolean | 'ultrafast';
  /** 显式选定的模型来源;null/缺省 = 未显式(main 侧按默认路由解析)。 */
  providerId?: string | null;
  /** 首条派工任务。一次性,故意不跨重启持久化(sanitize 加载时丢弃,见下方解析)。 */
  initialTask?: string;
  /** 当前协同 Team 后续新 Worker 共用的默认权限。 */
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followsWorkerPermissionDefault?: true;
  /**
   * 首个 Worker 的运行设备与那台上的目录。与 initialTask 一样不跨重启持久化：设备在线与
   * 版本随时会变，重启后回到这台电脑，由用户重新选择。
   */
  executionDeviceId?: string;
  executionWorkingDir?: string;
  /**
   * 首个 Worker 的 Agent 所在电脑(远程供应商)：string = 那台电脑或分享，null = 任务所在电脑，
   * 缺省 = 跟 Lead。模型与来源按这个位置的目录选择；Worker 的临时位置不跨重启
   * 保留，带着它的整份配置在加载时丢弃(只丢位置会让模型落到别的目录上)。
   */
  agentDeviceId?: string | null;
}

export interface CollabDraft {
  enabled: boolean;
  worker: 'cc' | 'codex' | 'pi' | 'acp';
  workerConfig?: CollabWorkerConfig;
}

export interface NewMakerDraft {
  /** 当前选中的 vendor。默认 'cc',用户切换后写回 + 持久化。 */
  vendor: MakerVendor;
  /** 选中的 workingDir;初次 null,Project 行内 + 会预填到此。 */
  workingDir: string | null;
  /** 用户明确选过「对话（不在项目中）」；本次草稿不得再由默认目录回填。 */
  explicitNoProject: boolean;
  /** 远程项目所属 host。null = 本地项目或对话。 */
  remoteHostId: string | null;
  /**
   * device-link 跨设备远程控制:本草稿目标被控设备 deviceId(非 null = 这是"在远程设备
   * 项目里新建对话")。**故意不跨重启持久化**——deviceId 绑定的是一台可能离线的活动设备,
   * sanitize 从 localStorage 加载时一律置 null(见 sanitize),只在单次会话内有效。
   */
  deviceLinkDeviceId: string | null;
  /** device-link 目标设备友好名(草稿页横幅展示),与 deviceLinkDeviceId 同源。 */
  deviceLinkDeviceName: string | null;
  /**
   * Agent 在同账号另一台电脑上运行(任务、项目文件与命令仍在任务所在电脑:本机,或 deviceLinkDeviceId
   * 那台被控电脑):运行 Agent 的那台电脑的 deviceId。模型目录、Agent 登录与供应商都来自那台。
   * 与 remoteHostId 互斥。本机新任务重启时，仅从完整的 remoteModelChoice 恢复此位置。
   */
  agentDeviceId: string | null;
  /** agentDeviceId 那台电脑的友好名(展示用)。 */
  agentDeviceName: string | null;
  /** Explicit model on another computer for a task created on this computer. */
  remoteModelChoice?: {
    deviceId: string;
    deviceName?: string;
    vendor: MakerVendor;
    model: string;
    providerId: string;
    effort: Effort;
    fastMode: boolean | 'ultrafast';
    /** 是否由用户或工具显式固定到该远端来源，独立于本机 `sourcePinned`。 */
    sourcePinned?: boolean;
  };
  /**
   * 本机最后选中的内置 Harness，独立于 `vendor` 保存。
   * 设为远程内置模型时 `vendor` 会切到远端引擎以驱动草稿 UI，但本机创建、会话导入和
   * 后台记忆整理仍必须回退到本机最后选中的内置路由，不能被远端引擎覆盖。
   */
  localBuiltinVendor?: SelectableVendor;
  /** 协同模式开关 + Worker 类型(草稿期持久化,Send 时由 enableOrca 消费)。 */
  collab: CollabDraft;
  /**
   * 「新建会话默认启用 worktree」勾选记忆。vendor 无关的根级布尔(同 collab 先例),
   * 语义是「这台工作端上新建会话时 worktree 开关的默认状态」——桌面本机草稿与手机 /
   * 桌面控制端远程草稿读写同一份(读经 maker:get-new-maker-defaults 镜像,写经
   * maker:apply-new-maker-worktree-pref 写穿)。
   * 只在用户**显式**切换开关时写入;切项目、选分支、资格探测、重连等其它操作
   * 一律保持原值,避免环境因素抹掉用户偏好。
   * 直接复用 Cindy 现有 newMakerDraft 配置命名空间,不另建 worktree 专用配置。
   * 有效值由系统默认 + worktreePreferenceCustomized override 合成。
   */
  worktreeEnabled: boolean;
  /**
   * worktreeEnabled 是否来自用户显式选择。false 时持久化快照里的布尔只是一份
   * 旧系统默认缓存，加载时必须按当前系统默认重新合成，不能把默认永久固化。
   */
  worktreePreferenceCustomized: boolean;
  /**
   * 按项目仓库路径独立记忆的新建 worktree 开关（P1-2）。
   * 仅由用户显式切换某项目的开关写入，防止在一个项目开启后波及所有其它项目。
   */
  worktreeEnabledByProject?: Record<string, boolean>;
  /**
   * New Maker 的 Fast Mode 记忆,按模型分开。
   * 缺省 false;实际是否可用还要由 UI 结合 capabilities 判定。
   */
  fastModeByModel: Record<string, boolean | 'ultrafast'>;
  /**
   * 每个 modelId 上一次显式选过的 effort,跨 ChatInput 实例 / 跨 New Maker
   * 创建持久化。场景:在 Opus 4.7 选了 high → 切到 Haiku (强制落到 low) →
   * 发送 → + New Maker → 再切回 Opus 4.7,应该恢复 high 而不是停在 low。
   * (在此字段加入之前,ChatInput 内的 effortByModelRef 只在单个实例生命周期里有效,
   * 新 ChatInput 一 mount 这份记忆就丢了,导致每个 model 默认沿用 lastByVendor.effort,
   * 而那个 effort 又被切到无 effort 的 Haiku 时硬塞成了 low。)
   */
  effortByModel: Record<string, Effort>;
  /**
   * 草稿期间用户加的附加只读引用目录列表(绝对路径)。draft-wide,不分 vendor。
   * Claude 与 Codex session 都会透传，并支持会话中途覆盖。
   * 生命周期是"单次草稿":发送后清空(resetDraftWorkspaceAfterSend)、进入草稿页
   * 清空(NewMakerDraftRoute mount)、**不跨重启还原**(sanitize 一律置空)。
   */
  extraDirs: string[];
  /** 单次草稿内用户明确授予的附加可读写目录；不跨重启。 */
  writableDirs: string[];
  /** 每个 vendor 的"上次使用配置"——切回该 vendor 时自动恢复。 */
  lastByVendor: Record<MakerVendor, VendorPrefs>;
  /**
   * 用户是否**显式**选过该 vendor 的模型（新建页 picker，或已有任务里换模）。
   * lastByVendor 整个快照随任意 draft 写入落盘,model 即使从没被用户碰过也会带上
   * sanitize 的种子默认值 —— 仅凭 lastByVendor 无法区分"真选过"和"默认回填"。
   * 调度任务默认模型的三级回退(getPersistedVendorModel 消费)只认这里标记过的
   * vendor,否则全新 / 没用过该 vendor 的用户会拿到未经供应商清单校准的种子默认。
   * patchVendorPrefs 收到显式 model 时置 true;只改思考档 / Fast
   * 的会话回写走 patchVendorPrefsPreservingModelChoice：不得打标、不得清标，
   * 也不得在已打标后改写 lastByVendor.model / providerId / effort。
   */
  modelChosenByVendor: Partial<Record<MakerVendor, boolean>>;
  /**
   * 用户是否明确改过新任务的模型组合（Harness / 来源 / 模型 / 思考深度 / Fast）。
   * false 才允许连接态为新任务下放产品默认；目录热更与登录变化不得覆盖 true。
   */
  defaultTupleCustomized: boolean;
  /** Local new-task default. null follows the last manual selection, initially auto. */
  newChatDefaultPermissionMode?: 'auto' | 'bypassPermissions' | null;
  /**
   * 新建任务跨 Harness / 插件引擎统一的权限模式记忆。
   * 用户在新建页任意引擎下手动切换权限档时写入，切到其他内置 Harness 或插件引擎
   * （以及反向切回）时沿用该选择；目标引擎不支持时安全回落，但保留这份记忆以便切回
   * 支持该档的引擎时恢复。null 表示尚未在新建页手动选过权限，跟随 newChatDefaultPermissionMode 或 auto。
   */
  permissionMode: PermissionMode | null;
  /**
   * 自定义里是否包含 Harness / 来源 / 模型选择。与只调 effort / Fast 分开记，
   * 这样「恢复推荐」只能撤销调档意图，不会顺手清掉真正的路由选择。
   */
  defaultTupleSelectionCustomized: boolean;
  /**
   * 新任务「让插件选」(2026-10-31)：选中后新任务第一条消息发出前问一次这个插件用哪个模型；
   * 记住为新任务默认，用户手动选任何模型即清除。null = 不用。
   */
  /** 选中的插件模型；底下的模型设置保留，插件没给结果时用它们。 */
  pluginModel: { pluginId: string; modelId: string } | null;
  /**
   * 新任务选中的模型组(用户建的路线；旧版的模式读取时丢弃)：第一条消息发出前按它选一个具体模型；记住为新任务默认，
   * 手动选任何模型或插件模型即清除。底下的模型设置保留，组里没有能用的模型时用它们。
   */
  modelGroup: ModelGroupSelection | null;
  /**
   * 本机内置模型的固定来源标记（「只用这一家」，2026-11-30 用户裁决）：它已经并进一条合并的供应商时，
   * 也不交给那条路由。缺省 false——升级前存下的草稿没有这个标记，照旧算作交给路由(implicitSourceRouteSelection)，
   * 这样老用户的选择行为不变；之后再在某一家那一格里选一次，才是只用它。选了路由或插件模型即清除。
   * 插件引擎与远程内置来源的固定标记分别保存在 `pluginEngineSourcePinned` / `remoteModelChoice.sourcePinned`。
   */
  sourcePinned: boolean;
  /**
   * 受控电脑 / SSH 任务草稿的窗口内固定来源标记（与 `deviceLinkDeviceId` / `remoteHostId` 同生命周期，
   * 不写入跨窗口默认偏好，切换目标或重载时归 false），避免在受控目标上的选择改写本机默认 `sourcePinned`。
   */
  remoteTargetSourcePinned?: boolean;
  /**
   * 新任务选中的插件引擎(docs/plans/acp-plugin-bridge.md)：记住为新任务默认，选任何内置模型、插件模型
   * 或模型组即清除。底下的内置模型设置保留；引擎被停用、卸载或报告不可用时按没选处理，用回它们。
   * 单独一个字段，不进 vendor / lastByVendor —— 内置 Harness 的类型与记忆保持不变。
   */
  pluginEngine: PluginEngineSelection | null;
  /** 是否由工具显式固定到当前插件引擎，独立于本机 `sourcePinned`；清除 `pluginEngine` 时一并归 false。 */
  pluginEngineSourcePinned?: boolean;
}

/**
 * 种子默认偏好。模型 id **一律经 getDefaultModelForVendor 从目录推荐位取**,不在这里写死:
 * 这里曾写死 codex → 'gpt-5.4',与 modelDefinitions 里写死的 'gpt-5.5' 漂移成两个值,而两者
 * 在目录里都是默认隐藏的模型 —— 种子默认模型压根不在用户看到的清单里。
 */
function defaultVendorPrefs(vendor: MakerVendor): VendorPrefs {
  if (vendor === 'pi') {
    return {
      // pi 走 XD 网关(anthropic-messages 可达面),默认给网关中档模型;
      // 目录未含该 id 时由 ChatInput 的 vendor 回退逻辑纠正。
      model: 'claude-sonnet-5',
      effort: 'high',
      // 新 Pi 草稿默认走 Auto Review；完全访问只能由用户显式选择并持久化。
      permissionMode: 'auto',
      permissionModeCustomized: false,
      planMode: false,
      providerId: null,
    };
  }
  if (vendor === 'codex') {
    return {
      model: getDefaultModelForVendor('codex').id,
      effort: 'high',
      permissionMode: 'auto',
      permissionModeCustomized: false,
      planMode: false,
      providerId: null,
    };
  }
  return {
    model: getDefaultModelForVendor('cc').id,
    effort: 'medium',
    // 三种 vendor 都保留 Auto-review 种子默认；已有用户落盘的
    // lastByVendor 记忆不受影响(sanitize 只在缺失 / 脏值时回落本默认)。
    permissionMode: 'auto',
    permissionModeCustomized: false,
    planMode: false,
    providerId: null,
  };
}

function defaultCollab(): CollabDraft {
  return { enabled: false, worker: 'codex' };
}

const DEFAULT_WORKTREE_ENABLED = false;

const ALL_BUILTIN_VENDORS = ['cc', 'pi', 'codex', 'orca'] as const;

const BUILTIN_VENDOR_PERMISSION_MODES: Record<MakerVendor, readonly PermissionMode[]> = {
  cc: ['ask', 'acceptEdits', 'auto', 'bypassPermissions'],
  orca: ['ask', 'acceptEdits', 'auto', 'bypassPermissions'],
  codex: ['ask', 'auto', 'bypassPermissions'],
  pi: ['ask', 'auto', 'bypassPermissions'],
};

/** 将跨引擎统一的权限偏好解析为指定内置 Harness 支持的权限档（ask <-> default，不支持时安全回落 ask）。 */
export function resolveBuiltinVendorPermissionMode(
  vendor: MakerVendor,
  preferred: PermissionMode | null | undefined,
  supportedIds?: readonly string[],
): PermissionMode {
  const options = supportedIds && supportedIds.length > 0
    ? supportedIds
    : BUILTIN_VENDOR_PERMISSION_MODES[vendor];
  return resolvePermissionModeForOptions(preferred, options, 'ask') as PermissionMode;
}

/** 保持 pluginEngine.permissionMode 与根级统一权限同步，避免跨窗口/旧快照残留过期的完全访问。 */
function syncPluginEnginePermission(
  pluginEngine: PluginEngineSelection | null,
  permissionMode: PermissionMode | null,
): PluginEngineSelection | null {
  if (!pluginEngine) return null;
  return {
    providerId: pluginEngine.providerId,
    ...(pluginEngine.deviceId ? { deviceId: pluginEngine.deviceId } : {}),
    modelId: pluginEngine.modelId,
    ...(permissionMode && isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
    ...(pluginEngine.effort ? { effort: pluginEngine.effort } : {}),
  };
}

/** 当前新建草稿跨引擎生效的权限偏好：设置里的固定权限 > 上一次手选的权限 > auto。 */
export function getDraftPermissionPreference(
  draft: Pick<NewMakerDraft, 'permissionMode' | 'newChatDefaultPermissionMode'>,
): PermissionMode {
  return draft.newChatDefaultPermissionMode ?? draft.permissionMode ?? 'auto';
}

const MAX_PROJECT_WORKTREE_PREFS = 200;

/** Canonicalize a repository / project path key for per-project worktree preference lookup. */
export function normalizeWorktreeProjectKey(repoOrCwd: string | null | undefined): string | null {
  if (typeof repoOrCwd !== 'string') return null;
  const trimmed = repoOrCwd.trim();
  if (!trimmed) return null;
  const normalizedSlashes = trimmed.replace(/\\/g, '/');
  const stripped = normalizedSlashes.replace(/\/+$/, '');
  const canonical = stripped || normalizedSlashes;
  return /^[A-Za-z]:/.test(canonical) ? canonical.toLowerCase() : canonical;
}

function sanitizeWorktreeEnabledByProject(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  const out: Record<string, boolean> = {};
  let count = 0;
  for (const [k, v] of entries) {
    if (typeof v !== 'boolean') continue;
    const key = normalizeWorktreeProjectKey(k);
    if (!key) continue;
    out[key] = v;
    count += 1;
    if (count >= MAX_PROJECT_WORKTREE_PREFS) break;
  }
  return out;
}

/** Resolve effective saved worktree switch for a project (per-project override > device fallback). */
export function resolveProjectWorktreeEnabled(
  draft: Pick<NewMakerDraft, 'worktreeEnabled' | 'worktreeEnabledByProject'>,
  repoOrCwd: string | null | undefined,
): boolean {
  const key = normalizeWorktreeProjectKey(repoOrCwd);
  if (key && draft.worktreeEnabledByProject && key in draft.worktreeEnabledByProject) {
    return draft.worktreeEnabledByProject[key] === true;
  }
  return draft.worktreeEnabled === true;
}

function sameProjectWorktreePrefs(
  a: Record<string, boolean> | undefined,
  b: Record<string, boolean> | undefined,
): boolean {
  const aEntries = Object.entries(a ?? {});
  const bMap = b ?? {};
  if (aEntries.length !== Object.keys(bMap).length) return false;
  return aEntries.every(([k, v]) => bMap[k] === v);
}

function makeDefault(): NewMakerDraft {
  return {
    vendor: 'cc',
    workingDir: null,
    explicitNoProject: false,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    agentDeviceId: null,
    agentDeviceName: null,
    collab: defaultCollab(),
    worktreeEnabled: DEFAULT_WORKTREE_ENABLED,
    worktreePreferenceCustomized: false,
    worktreeEnabledByProject: {},
    fastModeByModel: {},
    effortByModel: {},
    extraDirs: [],
    writableDirs: [],
    lastByVendor: {
      cc: defaultVendorPrefs('cc'),
      pi: defaultVendorPrefs('pi'),
      orca: defaultVendorPrefs('orca'),
      codex: defaultVendorPrefs('codex'),
    },
    modelChosenByVendor: {},
    defaultTupleCustomized: false,
    newChatDefaultPermissionMode: null,
    permissionMode: null,
    defaultTupleSelectionCustomized: false,
    pluginModel: null,
    modelGroup: null,
    sourcePinned: false,
    remoteTargetSourcePinned: false,
    pluginEngine: null,
    pluginEngineSourcePinned: false,
  };
}

/**
 * New Maker 的默认工作目录表示"项目入口",不是某次会话的隔离运行目录。
 * Cindy 自己创建的 worktree 固定在 `<repo>/.cindy-worktrees/<name>` 下；品牌
 * 迁移前的 `<repo>/.xdt-worktrees/<name>` 也继续识别。如果历史 localStorage
 * 或未来调用方误把它写进 draft,这里折回项目根目录,避免再次新建 Maker 时
 * 默认落到 worktree 里并触发"已在 worktree 中"。
 *
 * 这里故意只处理 Cindy 自己托管的目录：New Maker 草稿默认值不应折叠用户
 * 手选的 `.worktrees` / `.claude/worktrees`。侧边栏会话分组需要识别更多
 * worktree 形态,两边的职责不同,不要合并成同一套规则。
 */
function normalizeDraftWorkingDir(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = normalizeWorkingDirForStorage(raw);
  if (normalized == null) return null;
  return getManagedWorktreeBasePath(normalized) ?? normalized;
}

/** 严格校验 + 缺字段补齐——schema 损坏(老版本 / 手改 localStorage)时静默回退默认。 */
function sanitize(raw: unknown): NewMakerDraft {
  const def = makeDefault();
  if (!raw || typeof raw !== 'object') return def;
  const r = raw as Partial<NewMakerDraft>;
  // 引擎白名单按 SELECTABLE_VENDORS(选择器同一张表的来源)校验 —— 新增引擎时这里零改动。
  // 曾经是逐个写死的三元(`r.vendor === 'codex' || r.vendor === 'pi' ? … : 'cc'`),
  // 每上线一个引擎都得手工补一次;漏补则用户选中新引擎、重启后被静默重置回 Claude。
  // F-COLLAB (2026-05): 'orca' 不在表内,历史 localStorage 残留会走同一条回退路径
  // 迁到 'cc'(它已被 ChatInput 底部的协同 toggle 取代),避免空白入口。
  const vendor: MakerVendor = isSelectableVendor(r.vendor) ? r.vendor : def.vendor;
  // Device-link identity is transient in an unfinished draft. Never reload its path as local.
  const workingDir = r.deviceLinkDeviceId ? null : normalizeDraftWorkingDir(r.workingDir);
  const remoteHostId =
    typeof r.remoteHostId === 'string' && r.remoteHostId.trim().length > 0
      ? r.remoteHostId.trim()
      : null;
  const lastByVendorRaw = (r.lastByVendor ?? {}) as Partial<NewMakerDraft['lastByVendor']>;
  const choice = r.remoteModelChoice;
  const remoteModelChoice = choice &&
    typeof choice.deviceId === 'string' && choice.deviceId.length > 0 &&
    choice.vendor === vendor &&
    typeof choice.model === 'string' && choice.model.length > 0 &&
    typeof choice.providerId === 'string' && choice.providerId.length > 0 &&
    typeof choice.effort === 'string' &&
    (typeof choice.fastMode === 'boolean' || choice.fastMode === 'ultrafast')
    ? {
        ...choice,
        // 旧版主干草稿把远程面板单选的固定标记存在根级 `sourcePinned`，远程选择缺少独立标记时沿用它；
        // 新版显式写入布尔值（含 false）时一律尊重独立标记。
        sourcePinned: typeof choice.sourcePinned === 'boolean' ? choice.sourcePinned : r.sourcePinned === true,
      }
    : undefined;
  const fastModeByModelRaw =
    r.fastModeByModel && typeof r.fastModeByModel === 'object'
      ? (r.fastModeByModel as Record<string, unknown>)
      : {};
  const fastModeByModel = Object.fromEntries(
    Object.entries(fastModeByModelRaw)
      .filter(([modelId]) => modelId.length > 0)
      .map(([modelId, enabled]) => [modelId, enabled === 'ultrafast' ? 'ultrafast' as const : enabled === true]),
  );
  // effortByModel: 接受任何 string 值 (Effort 枚举校验交给消费方按当前模型 capabilities 过滤)。
  // 老版本 localStorage 没有这个字段 → 空对象兜底。
  const effortByModelRaw =
    r.effortByModel && typeof r.effortByModel === 'object'
      ? (r.effortByModel as Record<string, unknown>)
      : {};
  const effortByModel = Object.fromEntries(
    Object.entries(effortByModelRaw)
      .filter(
        ([modelId, effort]) =>
          modelId.length > 0 && typeof effort === 'string' && effort.length > 0,
      )
      .map(([modelId, effort]) => [modelId, effort as Effort]),
  );
  // extraDirs **故意不跨重启持久化**(同 deviceLinkDeviceId 先例):引用目录是
  // 单次草稿的临时授权范围,静默还原会让用户无感知地把旧目录带进新会话。
  // NewMakerDraftRoute mount 时也会清空(同一决定的双保险)。
  const extraDirs: string[] = [];
  const writableDirs: string[] = [];
  // collab 校验: 老版本无此字段 → 默认 OFF + codex worker。
  const collabRaw = (r as { collab?: Partial<CollabDraft> }).collab;
  const collabWorker: CollabDraft['worker'] =
    collabRaw?.worker === 'cc' || collabRaw?.worker === 'pi' || collabRaw?.worker === 'acp'
      ? collabRaw.worker : 'codex';
  // remote 项目的协同 codex / cc draft 均放行:worker 创建已继承 remoteHostId
  // (在同一台远端主机 spawn,见 OrcaLeadSessionSnapshot.remoteHostId),两端
  // 远端 MCP 注入均已落地 (codex daemon config + cc per-query http 注入)。
  // 本地项目(remoteHostId==null)不受影响。
  const collabEnabled = collabRaw?.enabled === true;
  // workerConfig 防御性解析:model 缺失/为空则整块丢弃(不存半截配置),createSession 回退默认。
  const workerConfig: CollabWorkerConfig | undefined = (() => {
    const wc = collabRaw?.workerConfig;
    if (!wc || typeof wc !== 'object') return undefined;
    // 按另一台电脑(远程供应商或跨机执行设备)目录选的配置不跨重启保留，见 CollabWorkerConfig.agentDeviceId。
    if (typeof wc.agentDeviceId === 'string' || (collabWorker === 'acp' && typeof wc.executionDeviceId === 'string' && wc.executionDeviceId)) {
      return undefined;
    }
    const modelGroup = sanitizeModelGroupSelection({ type: 'route', id: wc.modelGroup })?.id;
    // 恢复后不会连接原来的被控端，也不会恢复 Worker 的执行设备。
    if (modelGroup && (r.deviceLinkDeviceId || wc.executionDeviceId)) return undefined;
    const model = typeof wc.model === 'string' && wc.model.trim() ? wc.model : undefined;
    if (!model) return undefined;
    const role = typeof wc.role === 'string' && wc.role.trim() ? wc.role.trim() : 'developer';
    return {
      role,
      model,
      ...(modelGroup ? { modelGroup } : {}),
      effort: typeof wc.effort === 'string' ? (wc.effort as Effort) : undefined,
      fast: (typeof wc.fast === 'boolean' || wc.fast === 'ultrafast') ? wc.fast : undefined,
      // 来源与模型是同一次选择的两个维度,随 model 一起耐久保留;与 role 同样 trim,
      // 空白串回落未显式 —— IPC 侧把非空 string 当显式来源,漏 trim 会把无效 id
      // 一路带到 PROVIDER_ROUTE_UNAVAILABLE(copilot review)。
      providerId:
        typeof wc.providerId === 'string' && wc.providerId.trim()
          ? wc.providerId.trim()
          : undefined,
      // 持久化保留显式本机位置；能通过上文过滤的本机 ACP 草稿同样钉在本机，避免重启后继承远端 Lead 位置。
      ...(wc.agentDeviceId === null || collabWorker === 'acp' ? { agentDeviceId: null } : {}),
      ...(wc.followsWorkerPermissionDefault === true
        ? { followsWorkerPermissionDefault: true as const }
        : { workerPermissionMode: wc.workerPermissionMode === 'bypassPermissions' ? 'bypassPermissions' as const : 'auto' as const }),
      // initialTask 是一次性任务,**故意不跨重启持久化**(同 deviceLinkDeviceId 先例):
      // 重启后 Send/New Goal 会静默把过期任务当 delegateTask 发出去,而收起态 pill
      // 无从看见/编辑(codex P2)。其余 Worker 配置(含 Team 默认权限)可耐久保留。
    };
  })();
  const collab: CollabDraft = collabWorker === 'acp' && (remoteHostId || r.deviceLinkDeviceId || !workerConfig?.providerId)
    ? defaultCollab()
    : { enabled: collabEnabled, worker: collabWorker, workerConfig };
  const newChatDefaultPermissionMode =
    r.newChatDefaultPermissionMode === 'auto' || r.newChatDefaultPermissionMode === 'bypassPermissions'
      ? r.newChatDefaultPermissionMode : null;
  const sanitizeVendorPrefs = (p: Partial<VendorPrefs> | undefined, v: MakerVendor): VendorPrefs => {
    const fallback = { ...defaultVendorPrefs(v), permissionMode: newChatDefaultPermissionMode ?? 'auto' };
    const permissionModeCustomized = p?.permissionModeCustomized === true ||
      (p?.permissionModeCustomized === undefined && typeof p?.permissionMode === 'string' &&
        p.permissionMode !== 'auto' && p.permissionMode !== 'plan');
    if (!p || typeof p !== 'object') return fallback;
    // 计划模式独立成一级开关后, 历史草稿里 permissionMode='plan' 迁移为
    // planMode=true + 该 vendor 默认权限档(与 DB 迁移同语义)。
    const legacyPlanPermission = p.permissionMode === 'plan';
    return {
      model: typeof p.model === 'string' && p.model.length > 0 ? p.model : fallback.model,
      ...(p.modelSelectionPending === true ? { modelSelectionPending: true as const } : {}),
      effort: typeof p.effort === 'string' ? (p.effort as Effort) : fallback.effort,
      permissionMode:
        permissionModeCustomized && typeof p.permissionMode === 'string' && !legacyPlanPermission
          ? (p.permissionMode as PermissionMode)
          : fallback.permissionMode,
      permissionModeCustomized,
      planMode: p.planMode === true || legacyPlanPermission,
      // providerId: 接受非空 string 或 null;脏数据 / 缺字段一律落 null(跟随默认路由)。
      providerId:
        typeof p.providerId === 'string' && p.providerId.length > 0 ? p.providerId : null,
    };
  };
  // modelChosenByVendor: 老版本 localStorage 没有这个字段 → 空对象兜底
  //（语义上等于"全部 vendor 都没显式选过",调度三级回退会落到新建任务默认)。
  const modelChosenRaw =
    r.modelChosenByVendor && typeof r.modelChosenByVendor === 'object'
      ? (r.modelChosenByVendor as Record<string, unknown>)
      : {};
  const modelChosenByVendor: Partial<Record<MakerVendor, boolean>> = {};
  for (const v of ['cc', 'orca', 'codex', 'pi'] as const) {
    if (modelChosenRaw[v] === true) modelChosenByVendor[v] = true;
  }
  // 老版本没有独立的组合标记：显式选过模型/来源/思考深度/Fast 都是足够强的
  // 用户意图证据。preserving 写回会保留完整 vendor 快照与空 marker,所以不能再用
  // 「只有 cc 单槽单字段」识别；cc 模型偏离当时同源的 seed 才是可保护的旧选择。
  // 反过来,仅 vendor=codex/pi 不能算用户选择:旧版会在 cc 不可用时由系统自动 fallback。
  const legacyCcPrefs = lastByVendorRaw.cc;
  // 已经随旧版完整草稿自然落盘过的 cc seed。它们不是用户选择，不能因为新版目录换了
  // seed 就反过来把系统快照认成自定义；这里只服务一次性迁移，不参与新会话默认决策。
  const legacyCcSeedModels = new Set([def.lastByVendor.cc.model, 'claude-sonnet-4-6']);
  const isKnownProductTuple = (slotVendor: MakerVendor, prefs: Partial<VendorPrefs>): boolean =>
    typeof prefs.providerId === 'string' &&
    prefs.providerId.length > 0 &&
    typeof prefs.model === 'string' &&
    prefs.model.length > 0 &&
    isKnownProductDefaultTupleIdentity({
      vendor: slotVendor,
      providerId: prefs.providerId,
      model: prefs.model,
    });
  const legacyCcModelCandidate =
    vendor === 'cc' &&
    legacyCcPrefs &&
    typeof legacyCcPrefs === 'object' &&
    typeof legacyCcPrefs.model === 'string' &&
    legacyCcPrefs.model.length > 0 &&
    !legacyCcSeedModels.has(legacyCcPrefs.model);
  const legacyCcModel =
    legacyCcModelCandidate &&
    (r.defaultTupleCustomized === undefined || !isKnownProductTuple('cc', legacyCcPrefs));
  const legacySourceSelection = (['cc', 'orca', 'codex', 'pi'] as const).some((slotVendor) => {
    const prefs = lastByVendorRaw[slotVendor];
    if (
      !prefs ||
      typeof prefs !== 'object' ||
      typeof prefs.providerId !== 'string' ||
      prefs.providerId.length === 0
    ) {
      return false;
    }
    // 老版本完全没有组合标记时，来源是唯一可用的显式证据；已有单一 boolean 的过渡
    // 版本则只排除产品策略能够自动写出的精确 tuple，保住“只换来源”的真实选择。
    return r.defaultTupleCustomized === undefined || !isKnownProductTuple(slotVendor, prefs);
  });
  const legacySelectionCustomized =
    Object.values(modelChosenByVendor).some(Boolean) || legacyCcModel || legacySourceSelection;
  const legacyTuningCustomized =
    Object.keys(effortByModel).length > 0 || Object.keys(fastModeByModel).length > 0;
  const defaultTupleSelectionCustomized =
    r.defaultTupleSelectionCustomized === true ||
    (r.defaultTupleSelectionCustomized === undefined &&
      r.defaultTupleCustomized !== false &&
      legacySelectionCustomized);
  const defaultTupleCustomized =
    r.defaultTupleCustomized === true ||
    defaultTupleSelectionCustomized ||
    (r.defaultTupleCustomized === undefined && legacyTuningCustomized);
  // 2026-07 已落盘但尚无显式标记的 true，只可能来自用户把当时默认 false 切到 true，
  // 可安全迁移为 override；旧 false 无法区分“默认快照”与“明确关闭”，按未自定义处理。
  const worktreePreferenceCustomized =
    (
      r.worktreePreferenceCustomized === true
      && typeof r.worktreeEnabled === 'boolean'
    )
    || (
      r.worktreePreferenceCustomized === undefined
      && r.worktreeEnabled === true
    );
  const worktreeEnabled = worktreePreferenceCustomized
    ? r.worktreeEnabled === true
    : DEFAULT_WORKTREE_ENABLED;
  const worktreeEnabledByProject = sanitizeWorktreeEnabledByProject(r.worktreeEnabledByProject);
  const sanitizedLastByVendor: Record<MakerVendor, VendorPrefs> = {
    cc: sanitizeVendorPrefs(lastByVendorRaw.cc, 'cc'),
    pi: sanitizeVendorPrefs(lastByVendorRaw.pi, 'pi'),
    orca: sanitizeVendorPrefs(lastByVendorRaw.orca, 'orca'),
    codex: sanitizeVendorPrefs(lastByVendorRaw.codex, 'codex'),
  };
  const sanitizedPluginEngine = sanitizePluginEngine(r.pluginEngine);
  const permissionMode: PermissionMode | null =
    r.permissionMode === null
      ? null
      : isSharedPermissionMode(r.permissionMode)
        ? (r.permissionMode as PermissionMode)
        : sanitizedPluginEngine?.permissionMode
          ? (sanitizedPluginEngine.permissionMode as PermissionMode)
          : sanitizedLastByVendor[vendor].permissionModeCustomized
            ? sanitizedLastByVendor[vendor].permissionMode
            : null;
  if (permissionMode != null) {
    for (const v of ALL_BUILTIN_VENDORS) {
      sanitizedLastByVendor[v] = {
        ...sanitizedLastByVendor[v],
        permissionMode: resolveBuiltinVendorPermissionMode(v, permissionMode),
        permissionModeCustomized: true,
      };
    }
  }
  const syncedPluginEngine =
    permissionMode != null
      ? syncPluginEnginePermission(sanitizedPluginEngine, permissionMode)
      : sanitizedPluginEngine;
  const localBuiltinVendor = isSelectableVendor(r.localBuiltinVendor)
    ? r.localBuiltinVendor
    : undefined;
  return {
    vendor,
    ...(localBuiltinVendor ? { localBuiltinVendor } : {}),
    workingDir,
    explicitNoProject: workingDir == null && r.explicitNoProject === true,
    remoteHostId: workingDir == null ? null : remoteHostId,
    // device-link 目标**不跨重启恢复**:绑定的是活动设备,重启后可能已离线 → 一律置 null。
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    agentDeviceId: remoteHostId ? null : remoteModelChoice?.deviceId ?? null,
    agentDeviceName: remoteHostId ? null : remoteModelChoice?.deviceName ?? null,
    remoteModelChoice,
    collab,
    // worktree 勾选记忆:系统默认 + 显式 override 合成。注意历史残留的
    // wtEnabled/wtName/wtSourceBranch/wtBaseRepo 根字段(2026-07 前的短暂持久化实验)
    // 仍被忽略丢弃——本字段是新契约,不做旧值迁移(不猜测用户意图)。
    worktreeEnabled,
    worktreePreferenceCustomized,
    worktreeEnabledByProject,
    fastModeByModel,
    effortByModel,
    extraDirs,
    writableDirs,
    lastByVendor: sanitizedLastByVendor,
    modelChosenByVendor,
    defaultTupleCustomized,
    newChatDefaultPermissionMode,
    permissionMode,
    defaultTupleSelectionCustomized,
    pluginModel: sanitizePluginModel(r.pluginModel),
    modelGroup: sanitizeModelGroupSelection(r.modelGroup),
    sourcePinned: r.sourcePinned === true,
    remoteTargetSourcePinned: false,
    pluginEngine: syncedPluginEngine,
    // 旧版主干草稿把插件引擎单选的固定标记存在根级 `sourcePinned`，独立标记缺失时沿用它；
    // 新版显式写入布尔值（含 false）时一律尊重独立标记。
    pluginEngineSourcePinned: syncedPluginEngine
      ? (typeof r.pluginEngineSourcePinned === 'boolean' ? r.pluginEngineSourcePinned : r.sourcePinned === true)
      : false,
  };
}

/**
 * 只认 `acp-plugin:<插件>:<引擎>` 形态的来源；模型值是引擎给的不透明字符串。`deviceId` 可指向
 * 另一台电脑或收到的分享。这里只恢复来源标识，能否使用由当前目录及分享准入判定。
 */
function sanitizePluginEngine(value: unknown): NewMakerDraft['pluginEngine'] {
  if (!value || typeof value !== 'object') return null;
  const { providerId, modelId, permissionMode, effort, deviceId } = value as {
    providerId?: unknown; modelId?: unknown; permissionMode?: unknown; effort?: unknown; deviceId?: unknown;
  };
  if (deviceId !== undefined && (
    typeof deviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(deviceId)
    // Combine the common length/character check with the share parser's alphanumeric first character.
    || (isProviderShareAgentDeviceId(deviceId) && !/^share:[A-Za-z0-9]/.test(deviceId))
  )) return null;
  if (
    typeof providerId !== 'string' || providerId.length > 512 || !pluginEngineKeyFromProviderId(providerId)
    || typeof modelId !== 'string' || !modelId.trim() || modelId.length > 256
  ) return null;
  return {
    providerId,
    ...(typeof deviceId === 'string' ? { deviceId } : {}),
    modelId,
    ...(isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
    ...(isPluginEngineEffort(effort) ? { effort } : {}),
  };
}

function sanitizePluginModel(value: unknown): NewMakerDraft['pluginModel'] {
  if (!value || typeof value !== 'object') return null;
  const { pluginId, modelId } = value as { pluginId?: unknown; modelId?: unknown };
  return typeof pluginId === 'string' && pluginId.trim() && pluginId.length <= 512
    && typeof modelId === 'string' && modelId.trim() && modelId.length <= 64
    ? { pluginId, modelId }
    : null;
}

function loadFromStorage(): NewMakerDraft {
  if (typeof window === 'undefined') return makeDefault();
  try {
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) return makeDefault();
    return sanitize(JSON.parse(raw));
  } catch {
    return makeDefault();
  }
}

// 同步写: prefs 写入频率极低 (用户点击 dropdown 才触发), 不需要 batch。
// 之前的 100ms debounce 在 release 的"热更新→relaunch"路径上会丢失最近一次
// 改动 (lifecycle 走 app.exit() 强退, 来不及 fire 这个 setTimeout), 直接同步
// 落盘最稳。
type StoredDraftRecord = Record<string, unknown>;

// A failed deletion write must survive subsequent rebases from the pre-deletion
// snapshot. Keep only the invalidated provider identity, not a stale complete draft.
const unpersistedProviderDeletions = new Map<MakerVendor, {
  ownerStamp: DataOwnerPushStamp;
  providerId: string;
}>();

function parseStoredDraftRecord(raw: string | null): StoredDraftRecord | undefined {
  if (raw == null) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    let record = parsed as StoredDraftRecord;
    for (const [vendor, deletion] of unpersistedProviderDeletions) {
      if (activeDataOwnerId !== deletion.ownerStamp.dataOwnerId
        || !isDataOwnerPushStampCurrent(deletion.ownerStamp)) {
        unpersistedProviderDeletions.delete(vendor);
        continue;
      }
      const draft = sanitize(record);
      const prefs = draft.lastByVendor[vendor];
      if (prefs.providerId !== deletion.providerId || prefs.modelSelectionPending) {
        unpersistedProviderDeletions.delete(vendor);
        continue;
      }
      record = { ...record, defaultTupleCustomized: true, defaultTupleSelectionCustomized: true,
        lastByVendor: { ...draft.lastByVendor, [vendor]: { ...prefs, modelSelectionPending: true } } };
    }
    return record;
  } catch {
    return undefined;
  }
}

interface StoredWorktreePreference {
  worktreeEnabled: boolean;
  worktreePreferenceCustomized: boolean;
  worktreeEnabledByProject: Record<string, boolean>;
}

type StoredDefaultTuplePreference = Pick<
  NewMakerDraft,
  | 'vendor'
  | 'localBuiltinVendor'
  | 'fastModeByModel'
  | 'effortByModel'
  | 'lastByVendor'
  | 'remoteModelChoice'
  | 'pluginEngine'
  | 'pluginEngineSourcePinned'
  | 'pluginModel'
  | 'modelGroup'
  | 'sourcePinned'
  | 'modelChosenByVendor'
  | 'newChatDefaultPermissionMode'
  | 'permissionMode'
  | 'defaultTupleCustomized'
  | 'defaultTupleSelectionCustomized'
>;

function normalizeLocalBuiltinVendor(vendor: MakerVendor): SelectableVendor {
  return vendor === 'orca' ? 'cc' : vendor;
}

function defaultTuplePreferenceOf(draft: NewMakerDraft): StoredDefaultTuplePreference {
  return {
    vendor: draft.vendor,
    ...(draft.localBuiltinVendor ? { localBuiltinVendor: draft.localBuiltinVendor } : {}),
    fastModeByModel: draft.fastModeByModel,
    effortByModel: draft.effortByModel,
    lastByVendor: draft.lastByVendor,
    remoteModelChoice: draft.remoteModelChoice,
    pluginEngine: draft.pluginEngine,
    pluginEngineSourcePinned: Boolean(draft.pluginEngine && draft.pluginEngineSourcePinned === true),
    pluginModel: draft.pluginModel,
    modelGroup: draft.modelGroup,
    sourcePinned: draft.sourcePinned,
    modelChosenByVendor: draft.modelChosenByVendor,
    newChatDefaultPermissionMode: draft.newChatDefaultPermissionMode ?? null,
    permissionMode: draft.permissionMode ?? null,
    defaultTupleCustomized: draft.defaultTupleCustomized,
    defaultTupleSelectionCustomized: draft.defaultTupleSelectionCustomized,
  };
}

function extractStoredWorktreePreference(
  parsed: StoredDraftRecord | undefined,
  sanitized?: NewMakerDraft,
): StoredWorktreePreference | undefined {
  if (
    !parsed
    || (
      !('worktreeEnabled' in parsed)
      && !('worktreePreferenceCustomized' in parsed)
      && !('worktreeEnabledByProject' in parsed)
    )
  ) {
    return undefined;
  }
  const resolved = sanitized ?? sanitize(parsed);
  return {
    worktreeEnabled: resolved.worktreeEnabled,
    worktreePreferenceCustomized: resolved.worktreePreferenceCustomized,
    worktreeEnabledByProject: resolved.worktreeEnabledByProject ?? {},
  };
}

function parseStoredWorktreePreference(
  raw: string | null,
): StoredWorktreePreference | undefined {
  return extractStoredWorktreePreference(parseStoredDraftRecord(raw));
}

function applyStoredWorktreePreference(
  storedWorktreePreference: StoredWorktreePreference | undefined,
): boolean {
  if (
    storedWorktreePreference === undefined
    || (
      storedWorktreePreference.worktreeEnabled === currentDraft.worktreeEnabled
      && storedWorktreePreference.worktreePreferenceCustomized
        === currentDraft.worktreePreferenceCustomized
      && sameProjectWorktreePrefs(
        storedWorktreePreference.worktreeEnabledByProject,
        currentDraft.worktreeEnabledByProject,
      )
    )
  ) {
    return false;
  }
  currentDraft = { ...currentDraft, ...storedWorktreePreference };
  return true;
}

function parseStoredDefaultTuplePreference(
  raw: string | null,
): StoredDefaultTuplePreference | undefined {
  const parsed = parseStoredDraftRecord(raw);
  if (!parsed) return undefined;
  return defaultTuplePreferenceOf(sanitize(parsed));
}

function readStoredDraftRecord(): StoredDraftRecord | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return parseStoredDraftRecord(window.localStorage.getItem(storageKey()));
  } catch {
    return undefined;
  }
}

function readStoredWorktreePreference(): StoredWorktreePreference | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return parseStoredWorktreePreference(window.localStorage.getItem(storageKey()));
  } catch {
    return undefined;
  }
}

function readStoredDefaultTuplePreference(): StoredDefaultTuplePreference | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return parseStoredDefaultTuplePreference(window.localStorage.getItem(storageKey()));
  } catch {
    return undefined;
  }
}

function hasSameDefaultTuplePreference(
  left: StoredDefaultTuplePreference,
  right: StoredDefaultTuplePreference,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type PreferenceSyncFallback = 'full-draft' | 'worktree-only' | null;
let preferenceSyncFallback: PreferenceSyncFallback = null;

/**
 * 显式 tuple 操作先采用跨窗口持久真相，再只施加自己的字段变更。
 * 这样既不会带着旧整表复活已恢复的 override，也不会吞掉本窗口刚发生的真实选模意图。
 */
function mergeStoredTuple(stored: StoredDefaultTuplePreference): NewMakerDraft {
  const following = persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) !== currentDraft.vendor;
  const pluginEngine =
    stored.pluginEngine && stored.permissionMode != null
      ? syncPluginEnginePermission(stored.pluginEngine, stored.permissionMode)
      : stored.pluginEngine;
  const next = {
    ...currentDraft,
    ...stored,
    vendor: following ? currentDraft.vendor : stored.vendor,
    pluginEngine,
  };
  if (!next.deviceLinkDeviceId && !next.remoteHostId && (currentDraft.remoteModelChoice || stored.remoteModelChoice)) {
    next.agentDeviceId = stored.remoteModelChoice?.deviceId ?? null;
    next.agentDeviceName = stored.remoteModelChoice?.deviceName ?? null;
  }
  return next;
}

function rebaseStoredDefaultTuplePreference(): void {
  const stored = readStoredDefaultTuplePreference();
  if (
    stored !== undefined &&
    !hasSameDefaultTuplePreference(stored, defaultTuplePreferenceOf(currentDraft))
  ) {
    currentDraft = mergeStoredTuple(stored);
    // 等价于 storage event 已到达：即使后续显式操作因同值短路，订阅者也必须看到这次收敛。
    emit();
  }
}

/** 在读草稿做跨窗口互斥判断（如 onAttach / onSelect）或新窗口挂载前先对齐共享存储真相。 */
export function rebaseDraftFromStorage(): NewMakerDraft {
  const worktreeChanged = applyStoredWorktreePreference(readStoredWorktreePreference());
  const stored = readStoredDefaultTuplePreference();
  const tupleChanged =
    stored !== undefined &&
    !hasSameDefaultTuplePreference(stored, defaultTuplePreferenceOf(currentDraft));
  if (tupleChanged && stored) {
    currentDraft = mergeStoredTuple(stored);
  }
  if (worktreeChanged || tupleChanged) {
    emit();
  }
  return currentDraft;
}

/**
 * Persist a complete draft snapshot without letting another renderer's stale in-memory copy
 * overwrite workstation-wide worktree or user-customized default-tuple preferences.
 *
 * Electron windows do not share this module instance. A storage event normally refreshes the
 * other windows below, but that event is asynchronous; rebasing shared preferences at write
 * time also closes the race where a secondary/sidebar window mutates another draft field before
 * it has received the event.
 */
function scheduleWrite(
  options: {
    preserveStoredWorktreePreference?: boolean;
    preserveStoredDefaultTuplePreference?: boolean;
  } = {},
): void {
  if (typeof window === 'undefined') return;
  const storedWorktreePreference = options.preserveStoredWorktreePreference !== false
    ? readStoredWorktreePreference()
    : undefined;
  applyStoredWorktreePreference(storedWorktreePreference);
  const storedDefaultTuplePreference =
    options.preserveStoredDefaultTuplePreference !== false
      ? readStoredDefaultTuplePreference()
      : undefined;
  // 无关字段写入必须无条件采用最新完整 tuple，方向不能只保护 false → true：恢复推荐刚把
  // true 清成 false 后，旧窗口的 workdir/collab 写入同样不能把旧 tuple/true 整体复活。
  // 显式 tuple 操作已在变更前调用 rebaseStoredDefaultTuplePreference，再通过 option 跳过此处。
  if (
    storedDefaultTuplePreference !== undefined &&
    !hasSameDefaultTuplePreference(
      storedDefaultTuplePreference,
      defaultTuplePreferenceOf(currentDraft),
    )
  ) {
    currentDraft = mergeStoredTuple(storedDefaultTuplePreference);
  }
  try {
    const { remoteTargetSourcePinned: _windowLocalPinned, ...persistedDraft } = currentDraft;
    window.localStorage.setItem(
      storageKey(),
      JSON.stringify({ ...persistedDraft, vendor: persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) }),
    );
    preferenceSyncFallback = null;
  } catch {
    // localStorage 满 / 私密窗口禁写——忽略,不影响内存状态。
    preferenceSyncFallback = 'full-draft';
  }
}

let currentDraft: NewMakerDraft = loadFromStorage();
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey()) return;
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    // A queued storage event can arrive after this window has already written a newer value.
    // Re-read the shared storage truth first so the event payload itself cannot roll state back.
    const liveWorktreePreference = readStoredWorktreePreference();
    const nextWorktreePreference =
      liveWorktreePreference ??
      (
        event.newValue == null
          ? {
              worktreeEnabled: DEFAULT_WORKTREE_ENABLED,
              worktreePreferenceCustomized: false,
              worktreeEnabledByProject: {},
            }
          : parseStoredWorktreePreference(event.newValue)
      );
    const liveDefaultTuplePreference = readStoredDefaultTuplePreference();
    const nextDefaultTuplePreference =
      liveDefaultTuplePreference ??
      (
        event.newValue == null
          ? defaultTuplePreferenceOf(makeDefault())
          : parseStoredDefaultTuplePreference(event.newValue)
      );
    const worktreeChanged =
      nextWorktreePreference !== undefined
      && (
        nextWorktreePreference.worktreeEnabled !== currentDraft.worktreeEnabled
        || nextWorktreePreference.worktreePreferenceCustomized
          !== currentDraft.worktreePreferenceCustomized
        || !sameProjectWorktreePrefs(
          nextWorktreePreference.worktreeEnabledByProject,
          currentDraft.worktreeEnabledByProject,
        )
      );
    const defaultTupleChanged =
      nextDefaultTuplePreference !== undefined
      && !hasSameDefaultTuplePreference(
        nextDefaultTuplePreference,
        defaultTuplePreferenceOf(currentDraft),
      );
    if (!worktreeChanged && !defaultTupleChanged) return;
    // 只有工作端级偏好跨窗口同步；deviceLinkDeviceId / extraDirs 等单窗口临时目标保持不动。
    currentDraft = {
      ...currentDraft,
      ...(defaultTupleChanged && nextDefaultTuplePreference ? mergeStoredTuple(nextDefaultTuplePreference) : {}),
      ...(worktreeChanged ? nextWorktreePreference : {}),
    };
    emit();
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
  });
}

export function getDraft(): NewMakerDraft {
  return currentDraft;
}

/**
 * App 向 main 镜像偏好时读取的共享快照。
 *
 * 每个 Electron 窗口都有独立 currentDraft；跨窗口事件触发 emit 后，直接读本窗口内存会把
 * 旧 model / workingDir 等字段覆盖进 main 缓存。localStorage 是这些持久偏好的跨窗口真相，
 * 因此同步时优先读并 sanitize 它；完整草稿落盘失败才回退整份内存，单字段 worktree 写失败
 * 只覆盖该布尔，避免失败路径重新带回其它旧字段。
 */
export function getDraftForPreferenceSync(): NewMakerDraft {
  const stored = readStoredDraftRecord();
  if (!stored || preferenceSyncFallback === 'full-draft') return { ...currentDraft, vendor: persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) };
  const persistedDraft = sanitize(stored);
  return preferenceSyncFallback === 'worktree-only'
    ? {
        ...persistedDraft,
        worktreeEnabled: currentDraft.worktreeEnabled,
        worktreePreferenceCustomized: currentDraft.worktreePreferenceCustomized,
      }
    : persistedDraft;
}

/** Do not stamp a previous owner's draft during the auth namespace handoff. */
export function getDraftForOwnerPreferenceSync(ownerId: string | null): NewMakerDraft | null {
  return activeDataOwnerId === ownerId ? getDraftForPreferenceSync() : null;
}

/** Switch the persistent draft namespace together with the active data owner. */
export function setNewMakerDraftOwner(ownerId: string | null): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId === normalized) return;
  resetRemoteDraftEngineFollow();
  pendingLocalPluginEngineNavigation = false;
  activeDataOwnerId = normalized;
  unpersistedProviderDeletions.clear();
  currentDraft = loadFromStorage();
  preferenceSyncFallback = null;
  emit();
}

/**
 * 按字段更新工作端级 worktree 偏好。
 *
 * main 会把远程写穿广播给所有 renderer。这里必须从共享 localStorage 的最新对象合并目标
 * 字段，而不能让每个窗口用各自完整 currentDraft 回写；否则最后响应的旧窗口会回滚其它偏好。
 * 当前窗口内存也只更新该字段，保留 device-link / extraDirs 等窗口内临时草稿。
 */
export function setWorktreePreference(enabled: boolean): void {
  const worktreeEnabled = enabled === true;
  const worktreePreferenceCustomized = true;
  if (typeof window !== 'undefined') {
    const stored = readStoredDraftRecord();
    const base = stored ?? { ...currentDraft, vendor: persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) };
    if (
      stored?.worktreeEnabled !== worktreeEnabled
      || stored?.worktreePreferenceCustomized !== worktreePreferenceCustomized
    ) {
      try {
        window.localStorage.setItem(
          storageKey(),
          JSON.stringify({
            ...base,
            worktreeEnabled,
            worktreePreferenceCustomized,
          }),
        );
        preferenceSyncFallback = null;
      } catch {
        // 单字段落盘失败时仅让 main 从本窗口内存取 worktree 布尔；其它偏好继续使用共享
        // 持久快照，避免旧窗口借失败兜底重新带回整份旧草稿。
        preferenceSyncFallback = 'worktree-only';
      }
    } else {
      preferenceSyncFallback = null;
    }
  }
  currentDraft = {
    ...currentDraft,
    worktreeEnabled,
    worktreePreferenceCustomized,
  };
  emit();
}

/**
 * 按项目仓库路径更新 worktree 新建副本开关（P1-2）。
 * 不修改其它项目的记忆，也不覆盖全局默认字段。
 */
export function setProjectWorktreePreference(repoOrCwd: string, enabled: boolean): void {
  const key = normalizeWorktreeProjectKey(repoOrCwd);
  if (!key) {
    setWorktreePreference(enabled);
    return;
  }
  const flag = enabled === true;
  const stored = typeof window !== 'undefined' ? readStoredDraftRecord() : undefined;
  const storedMap = stored ? sanitizeWorktreeEnabledByProject(stored.worktreeEnabledByProject) : {};
  const mergedMap: Record<string, boolean> = {
    ...(stored ? storedMap : (currentDraft.worktreeEnabledByProject ?? {})),
    [key]: flag,
  };
  // Cap map size by dropping oldest inserted keys first.
  const keys = Object.keys(mergedMap);
  if (keys.length > MAX_PROJECT_WORKTREE_PREFS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_PROJECT_WORKTREE_PREFS)) {
      if (oldKey !== key) delete mergedMap[oldKey];
    }
  }
  if (typeof window !== 'undefined') {
    const base = stored ?? { ...currentDraft, vendor: persistedDraftVendor(activeDataOwnerId, currentDraft.vendor) };
    try {
      window.localStorage.setItem(
        storageKey(),
        JSON.stringify({
          ...base,
          worktreeEnabledByProject: mergedMap,
        }),
      );
      preferenceSyncFallback = null;
    } catch {
      preferenceSyncFallback = 'worktree-only';
    }
  }
  currentDraft = {
    ...currentDraft,
    worktreeEnabledByProject: mergedMap,
  };
  emit();
}

/** Only explicit settings changes update the default; preserve independent picker choices. */
export function setNewChatDefaultPermissionMode(mode: PermissionMode | null): void {
  if (mode !== null && mode !== 'auto' && mode !== 'bypassPermissions') return;
  rebaseStoredDefaultTuplePreference();
  const lastByVendor = { ...currentDraft.lastByVendor };
  if (currentDraft.permissionMode == null) {
    for (const vendor of ALL_BUILTIN_VENDORS) {
      if (!lastByVendor[vendor].permissionModeCustomized) {
        lastByVendor[vendor] = { ...lastByVendor[vendor], permissionMode: mode ?? 'auto', permissionModeCustomized: false };
      }
    }
  }
  const pluginEngine =
    currentDraft.permissionMode == null
      ? syncPluginEnginePermission(currentDraft.pluginEngine, null)
      : currentDraft.pluginEngine;
  currentDraft = { ...currentDraft, newChatDefaultPermissionMode: mode, lastByVendor, pluginEngine };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

/**
 * 统一更新新建任务的权限模式记忆（跨内置 Harness 与插件引擎共享）。
 * 写入根级 permissionMode，并同步各内置 vendor 的解析结果及当前插件引擎选择，
 * 以便切换任意模型/Harness 后都能沿用同一权限选择。
 */
export function setDraftPermissionMode(mode: PermissionMode): void {
  if (!isSharedPermissionMode(mode)) return;
  rebaseStoredDefaultTuplePreference();
  const lastByVendor = { ...currentDraft.lastByVendor };
  for (const vendor of ALL_BUILTIN_VENDORS) {
    lastByVendor[vendor] = {
      ...lastByVendor[vendor],
      permissionMode: resolveBuiltinVendorPermissionMode(vendor, mode),
      permissionModeCustomized: true,
    };
  }
  const pluginEngine = syncPluginEnginePermission(currentDraft.pluginEngine, mode);
  currentDraft = {
    ...currentDraft,
    permissionMode: mode,
    lastByVendor,
    pluginEngine,
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

/**
 * 省略 agentDeviceId 且非独立运行设备的旧宿主 ACP 协同依赖主进程继承宿主位置；
 * 一旦 Lead 实际运行或路由到另一台电脑/分享，该配置不再成立（独立运行设备不继承 Lead 位置）。
 */
export function isOmittedHostAcpCollabIncompatibleWithLead(
  collab: CollabDraft,
  leadAgentDeviceId: string | null | undefined,
): boolean {
  return collab.worker === 'acp'
    && !collab.workerConfig?.executionDeviceId
    && collab.workerConfig?.agentDeviceId === undefined
    && leadAgentDeviceId != null;
}

export function patchDraft(patch: Partial<NewMakerDraft>): void {
  rebaseStoredDefaultTuplePreference();
  const normalizedPatch: Partial<NewMakerDraft> = { ...patch };
  // worktree 偏好只能经 setWorktreePreference 写入。把这条约束放在 store 边界，
  // 避免项目切换、草稿恢复或未来的通用 patch 调用方绕过「仅 checkbox 修改」契约。
  delete normalizedPatch.newChatDefaultPermissionMode;
  delete normalizedPatch.worktreeEnabled;
  delete normalizedPatch.worktreePreferenceCustomized;
  delete normalizedPatch.worktreeEnabledByProject;
  if ('workingDir' in normalizedPatch) {
    normalizedPatch.workingDir = normalizeDraftWorkingDir(normalizedPatch.workingDir);
  }
  if ('remoteHostId' in normalizedPatch) {
    const remoteHostId = normalizedPatch.remoteHostId;
    normalizedPatch.remoteHostId =
      typeof remoteHostId === 'string' && remoteHostId.trim().length > 0
        ? remoteHostId.trim()
        : null;
  }
  const next: NewMakerDraft = { ...currentDraft, ...normalizedPatch };
  if ('workingDir' in normalizedPatch && next.workingDir != null) {
    next.explicitNoProject = false;
  }
  if ('workingDir' in patch && next.workingDir == null) {
    next.remoteHostId = null;
  } else if ('workingDir' in patch && !('remoteHostId' in patch)) {
    next.remoteHostId = null;
  }
  // 改 workingDir 但**没有显式带** deviceLink 字段 → 清除远程目标,避免把本地项目误当成
  // 远程设备项目。
  //
  // #807:原来这里还有一条「workingDir 变 null 就无条件清设备」的分支(即使同一个 patch
  // 显式提供了 deviceLinkDeviceId 也清)。那是「远程草稿必带项目目录」时代的不变量;设备
  // 提成一级维度后它直接把新流程打死 —— 选设备时传的正是
  // `{ deviceLinkDeviceId, workingDir: null }`,设备刚设上就被清成 null,选设备完全不生效。
  // 现在只保留「未显式带设备字段」这一条:显式指定设备的 patch 一律尊重,
  // 而 resetDraftWorkspaceAfterSend 之类不带设备字段的清空路径行为不变。
  if ('workingDir' in patch && !('deviceLinkDeviceId' in patch)) {
    next.deviceLinkDeviceId = null;
    next.deviceLinkDeviceName = null;
  }
  // 「Agent 在另一台电脑运行」：本机任务，或远程控制下建到被控电脑的任务(被控电脑是否支持由草稿页
  // 判定)。任务建到 SSH 主机时不成立；换了任务所在电脑(本机 ↔ 被控电脑、被控电脑之间)时上一台的
  // 选择不再适用，除非同一个 patch 显式给了新值。运行 Agent 的电脑不能就是任务所在电脑。
  if (next.remoteHostId != null) {
    next.agentDeviceId = null;
    next.agentDeviceName = null;
  } else if ('agentDeviceId' in normalizedPatch) {
    const agentDeviceId = normalizedPatch.agentDeviceId;
    next.agentDeviceId =
      typeof agentDeviceId === 'string' && agentDeviceId.trim().length > 0 ? agentDeviceId.trim() : null;
    if (next.agentDeviceId == null) next.agentDeviceName = null;
  } else if (currentDraft.deviceLinkDeviceId !== next.deviceLinkDeviceId) {
    next.agentDeviceId = null;
    next.agentDeviceName = null;
  }
  if (next.agentDeviceId != null && next.agentDeviceId === next.deviceLinkDeviceId) {
    next.agentDeviceId = null;
    next.agentDeviceName = null;
  }
  const wasRemoteTarget = !!(currentDraft.deviceLinkDeviceId || currentDraft.remoteHostId);
  if (!next.deviceLinkDeviceId && !next.remoteHostId && wasRemoteTarget && !('agentDeviceId' in normalizedPatch)) {
    next.agentDeviceId = next.remoteModelChoice?.deviceId ?? null;
    next.agentDeviceName = next.remoteModelChoice?.deviceName ?? null;
  }
  if (!wasRemoteTarget && !next.deviceLinkDeviceId && !next.remoteHostId &&
      'agentDeviceId' in normalizedPatch && next.remoteModelChoice?.deviceId !== next.agentDeviceId) {
    delete next.remoteModelChoice;
  }
  if ('remoteModelChoice' in normalizedPatch && next.remoteModelChoice) {
    if (!next.localBuiltinVendor) {
      next.localBuiltinVendor = normalizeLocalBuiltinVendor(persistedDraftVendor(activeDataOwnerId, currentDraft.vendor));
    }
    next.vendor = next.remoteModelChoice.vendor;
  }
  if ('vendor' in normalizedPatch && !next.remoteModelChoice && !next.agentDeviceId && !next.deviceLinkDeviceId) {
    next.localBuiltinVendor = normalizeLocalBuiltinVendor(next.vendor);
  }
  const clearedRemoteDefault =
    (Boolean(currentDraft.remoteModelChoice) && !next.remoteModelChoice) ||
    (Boolean(currentDraft.pluginEngine) && !next.pluginEngine);
  if (clearedRemoteDefault && !('vendor' in normalizedPatch) && next.localBuiltinVendor) {
    next.vendor = next.localBuiltinVendor;
  }
  if (!next.pluginEngine) {
    next.pluginEngineSourcePinned = false;
  }
  const taskTargetChanged =
    currentDraft.deviceLinkDeviceId !== next.deviceLinkDeviceId ||
    currentDraft.remoteHostId !== next.remoteHostId;
  const isRemoteTaskTarget = Boolean(next.deviceLinkDeviceId || next.remoteHostId);
  if (taskTargetChanged) {
    next.remoteTargetSourcePinned = false;
  }
  if (isRemoteTaskTarget) {
    if ('sourcePinned' in normalizedPatch) {
      next.remoteTargetSourcePinned = normalizedPatch.sourcePinned === true;
      // 受控电脑 / SSH 任务草稿的固定状态仅作用于当前目标，不改写本机默认 `sourcePinned`。
      next.sourcePinned = currentDraft.sourcePinned;
    }
  } else if (
    next.pluginEngine &&
    'sourcePinned' in normalizedPatch &&
    !('pluginEngineSourcePinned' in normalizedPatch)
  ) {
    // 插件引擎生效时将 `sourcePinned` 路由到独立的 `pluginEngineSourcePinned`，
    // 既支持具体插件引擎脱离/挂接合并路由，又不污染本机内置默认 `sourcePinned`。
    next.pluginEngineSourcePinned = normalizedPatch.sourcePinned === true;
    next.sourcePinned = currentDraft.sourcePinned;
  } else if (
    'sourcePinned' in normalizedPatch &&
    normalizedPatch.sourcePinned === false &&
    next.remoteModelChoice &&
    !('remoteModelChoice' in normalizedPatch)
  ) {
    next.remoteModelChoice = { ...next.remoteModelChoice, sourcePinned: false };
    next.sourcePinned = currentDraft.sourcePinned;
  }
  // 换目标设备(含本机 ↔ 被控设备、被控设备 A ↔ B)→ 丢掉 Worker 富配置,只留
  // enabled + worker。model / providerId / effort / fast 都是**设备作用域**的:被控端
  // 装的模型目录、连的供应商都是它自己那一套,原样透传过去会撞被控端 main 的精确
  // preflight(INVALID_PARAMS / PROVIDER_ROUTE_UNAVAILABLE),协同静默降级成单会话 ——
  // 正是 issue #1170 抱怨的「入口能点但走不完」。清掉后由被控端按自己的默认值起
  // Worker,与草稿里模型 pill 换设备重新校准的既有行为一致。
  //
  // 放在 store 层而不是 applyDraftTarget:换设备有四条路径(设备 pill、设备域浏览器、
  // 工作区 picker、所选设备失效后的自动回落),挂在这里全部自动覆盖,新增第五条也不用
  // 再对齐一格(与 NewMakerDraftRoute.applyDraftTarget 的「按什么变了而不是走了哪条
  // 路径」同一思路)。
  if (
    next.collab.worker === 'acp'
    && (next.remoteHostId
      || isSharedTaskPeer(next.deviceLinkDeviceId ?? '')
      || currentDraft.deviceLinkDeviceId !== next.deviceLinkDeviceId
      || isOmittedHostAcpCollabIncompatibleWithLead(next.collab, next.agentDeviceId))
  ) {
    next.collab = defaultCollab();
  } else if (currentDraft.deviceLinkDeviceId !== next.deviceLinkDeviceId && next.collab.workerConfig) {
    next.collab = { ...next.collab, workerConfig: undefined };
  }
  // 协同与项目/对话形态正交,切 workingDir 不再改 enabled。device-link 与 SSH 的 Worker
  // 创建和团队读写都在对应执行端完成;Worker 子会话不能嵌套协同,由会话侧入口判定兜住。
  currentDraft = next;
  scheduleWrite({ preserveStoredWorktreePreference: true, preserveStoredDefaultTuplePreference: false });
  emit();
}

export interface PluginEngineEffortExpectedRouting {
  modelGroupId: string | null;
  modelGroupDeviceId: string | null;
  sourcePinned: boolean;
}

/**
 * 单次读取当前持久化草稿并同时收敛 worktree 与默认模型组合，避免条件写路径在校验与落盘之间
 * 重复读取 localStorage 或提前触发订阅回调。返回内存草稿是否发生变化。
 */
function rebaseFromSingleStoredSnapshot(): boolean {
  const record = readStoredDraftRecord();
  if (!record) return false;
  const sanitized = sanitize(record);
  let changed = applyStoredWorktreePreference(
    extractStoredWorktreePreference(record, sanitized),
  );
  const storedTuple = defaultTuplePreferenceOf(sanitized);
  if (!hasSameDefaultTuplePreference(storedTuple, defaultTuplePreferenceOf(currentDraft))) {
    currentDraft = mergeStoredTuple(storedTuple);
    changed = true;
  }
  return changed;
}

/**
 * 仅调整当前生效插件引擎模型的思考深度：单次读取并合入跨窗口最新持久化状态，再就地按
 * (deviceId, providerId, modelId) 以及调用窗口预期的路由/固定状态核对当前选择是否未被其他窗口改走。
 * 仍匹配时只更新 effort 并直接落盘，保留既有 modelGroup 与固定标记且不再二次读盘；
 * 若另一窗口已切走来源、模型、路由或固定状态，则保留新选择并同步内存视图，不做覆写，
 * 并返回 false 阻止旧视图后续挂回旧路由。
 */
export function updatePluginEngineEffortIfCurrent(
  selection: Pick<PluginEngineSelection, 'providerId' | 'deviceId' | 'modelId' | 'effort'>,
  expectedRouting?: PluginEngineEffortExpectedRouting,
): boolean {
  const rebased = rebaseFromSingleStoredSnapshot();
  const previous = currentDraft.pluginEngine;
  const matchesEngine =
    Boolean(previous)
    && previous!.providerId === selection.providerId
    && (previous!.deviceId ?? null) === (selection.deviceId ?? null)
    && previous!.modelId === selection.modelId;
  const matchesRouting =
    !expectedRouting
    || (
      (currentDraft.modelGroup?.id ?? null) === expectedRouting.modelGroupId
      && (currentDraft.modelGroup?.deviceId ?? null) === expectedRouting.modelGroupDeviceId
      && isDraftSourcePinned(currentDraft) === expectedRouting.sourcePinned
    );
  if (!matchesEngine || !matchesRouting) {
    if (rebased) emit();
    return false;
  }
  const effort = selection.effort ?? previous!.effort;
  currentDraft = {
    ...currentDraft,
    pluginEngine: {
      ...previous!,
      ...(effort ? { effort } : {}),
    },
  };
  scheduleWrite({
    preserveStoredWorktreePreference: false,
    preserveStoredDefaultTuplePreference: false,
  });
  emit();
  return true;
}

/**
 * 仅在单次合入跨窗口持久状态后、当前远程内置来源（或非持久远程 Agent 设备）仍属于本次确认失效的设备时才清理并恢复原本机默认。
 * 若另一窗口已切到其他可用设备或本机模型，只收敛内存视图，不覆写新选择。
 */
export function clearUnavailableRemoteAgentDevice(expectedDeviceId: string): boolean {
  const targetDeviceId = expectedDeviceId.trim();
  if (!targetDeviceId) return false;
  const rebased = rebaseFromSingleStoredSnapshot();
  const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
  const matchesRemoteChoice = isLocalTaskDraft && currentDraft.remoteModelChoice?.deviceId === targetDeviceId;
  const matchesAgentDevice = currentDraft.agentDeviceId === targetDeviceId;
  if (!matchesRemoteChoice && !matchesAgentDevice) {
    if (rebased) emit();
    return false;
  }
  const next: NewMakerDraft = {
    ...currentDraft,
    ...(matchesAgentDevice ? { agentDeviceId: null, agentDeviceName: null } : {}),
  };
  if (matchesRemoteChoice) {
    delete next.remoteModelChoice;
    next.agentDeviceId = null;
    next.agentDeviceName = null;
    if (next.localBuiltinVendor) {
      next.vendor = next.localBuiltinVendor;
    }
  }
  currentDraft = next;
  scheduleWrite({
    preserveStoredWorktreePreference: false,
    preserveStoredDefaultTuplePreference: false,
  });
  emit();
  return true;
}

/**
 * 仅在单次合入跨窗口持久状态后、当前远程 ACP 来源仍与本次确认失效的条目一致时才清理并恢复原本机默认。
 * 若另一窗口已切到其他可用来源或本机模型，只收敛内存视图，不覆写新选择。
 */
export function clearUnavailableRemotePluginEngine(expected: {
  deviceId: string;
  providerId: string;
  modelId: string;
}): boolean {
  const targetDeviceId = expected.deviceId.trim();
  if (!targetDeviceId) return false;
  const rebased = rebaseFromSingleStoredSnapshot();
  const currentPlugin = currentDraft.pluginEngine;
  if (
    !currentPlugin ||
    currentPlugin.deviceId !== targetDeviceId ||
    currentPlugin.providerId !== expected.providerId ||
    currentPlugin.modelId !== expected.modelId
  ) {
    if (rebased) emit();
    return false;
  }
  const next: NewMakerDraft = {
    ...currentDraft,
    pluginEngine: null,
    pluginEngineSourcePinned: false,
  };
  if (next.localBuiltinVendor) {
    next.vendor = next.localBuiltinVendor;
  }
  currentDraft = next;
  scheduleWrite({
    preserveStoredWorktreePreference: false,
    preserveStoredDefaultTuplePreference: false,
  });
  emit();
  return true;
}

/**
 * 把草稿的「这次要跑在哪」复位成干净的本机对话态。
 *
 * workingDir=null 经 patchDraft 级联清掉 remoteHostId / deviceLink*;extraDirs 与
 * collab.enabled 是本次草稿的一次性选择,这里显式清掉。vendor / lastByVendor /
 * fastModeByModel 等模型偏好保持不变(那是「我常用哪个」的记忆,与「这次跑在哪」正交)。
 *
 * **任何「另起一段干净对话」的入口都必须走这里,不要各自手写字段清单。**
 * 功能引导默认保留「无项目」意图；发送成功后传 explicitNoProject=false，
 * 让下一次通用新建可以选用用户设置的默认目录。
 * extraDirs 是单次草稿的**目录读取授权**,漏掉它会让新会话悄悄继承对无关本地目录的
 * 访问权(#1103 review 实例:两个预填入口都手写了清单,把级联已经处理的三个字段
 * 抄了一遍,却都漏了真正需要清的这一个)。新增工作区字段时只改这一处。
 */
export function resetDraftWorkspaceTargets(
  { explicitNoProject = true }: { explicitNoProject?: boolean } = {},
): void {
  patchDraft({
    workingDir: null,
    explicitNoProject,
    extraDirs: [],
    writableDirs: [],
    collab: { ...currentDraft.collab, enabled: false },
  });
}

/** 单字段写入 collab(便捷 setter,语义比 patchDraft({ collab: ... }) 更直接)。 */
export function patchCollab(patch: Partial<CollabDraft>): void {
  patchDraft({ collab: { ...currentDraft.collab, ...patch } });
}

/**
 * 切 vendor 的便捷入口:
 *   1. 保留当前 vendor 已同步进草稿的 (model/effort/permissionMode)
 *   2. 切到新 vendor
 * NewMakerDraftRoute 的 VendorSegmentedSwitcher 切换时调本函数;切回某 vendor 时 ChatInput 通过 lastByVendor[vendor] 取上次值。
 */
export function switchVendor(next: MakerVendor, options?: { remoteFollow?: boolean; userSelected?: boolean }): void {
  if (options?.userSelected) markRemoteDraftEngineManuallySelected();
  if (!options?.remoteFollow) {
    rebaseStoredDefaultTuplePreference();
  }
  const isLocalSwitch =
    !options?.remoteFollow &&
    !currentDraft.remoteModelChoice &&
    !currentDraft.agentDeviceId &&
    !currentDraft.deviceLinkDeviceId;
  const nextLocalBuiltinVendor = isLocalSwitch
    ? normalizeLocalBuiltinVendor(next)
    : (currentDraft.localBuiltinVendor ?? normalizeLocalBuiltinVendor(persistedDraftVendor(activeDataOwnerId, currentDraft.vendor)));
  if (currentDraft.vendor === next && currentDraft.localBuiltinVendor === nextLocalBuiltinVendor) return;
  currentDraft = {
    ...currentDraft,
    vendor: next,
    localBuiltinVendor: nextLocalBuiltinVendor,
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

/**
 * Project the draft's last selected local built-in route (for local session creation,
 * session import, and background global memory tidy), independent of remote engine switches.
 * Returns null when the local built-in default is pending reselection after source deletion.
 */
export function readLocalBuiltinFallbackRoute(draft: NewMakerDraft): ModelRoute | null {
  const localVendor = draft.localBuiltinVendor ?? draft.vendor;
  const prefs = draft.lastByVendor[localVendor];
  if (prefs.modelSelectionPending) return null;
  return {
    harness: localVendor === 'cc' || localVendor === 'orca' ? 'claude' : localVendor,
    model: prefs.model,
    providerId: prefs.providerId ?? null,
    effort: prefs.effort ?? '',
    fastMode: (draft.fastModeByModel[prefs.model] ?? false),
  };
}

/** Project the draft's active application default route (plugin engine > remote built-in > local built-in). */
export function readAppDefaultModelRoute(draft: NewMakerDraft): BotModelRoute | null {
  if (draft.pluginEngine) {
    return {
      harness: 'acp',
      providerId: draft.pluginEngine.providerId,
      model: draft.pluginEngine.modelId,
      effort: draft.pluginEngine.effort ?? '',
      fastMode: false,
      ...(draft.pluginEngine.deviceId ? { agentDeviceId: draft.pluginEngine.deviceId } : {}),
    };
  }
  const localModelGroup = draft.modelGroup?.type === 'route' && !draft.modelGroup.deviceId ? draft.modelGroup.id : undefined;
  if (draft.remoteModelChoice) {
    const choice = draft.remoteModelChoice;
    return {
      harness: choice.vendor === 'cc' || choice.vendor === 'orca' ? 'claude' : choice.vendor,
      providerId: choice.providerId,
      model: choice.model,
      effort: choice.effort ?? '',
      fastMode: choice.fastMode,
      agentDeviceId: choice.deviceId,
      ...(localModelGroup ? { modelGroup: localModelGroup } : {}),
    };
  }
  const local = readLocalBuiltinFallbackRoute(draft);
  return local?.model ? { ...local, ...(localModelGroup ? { modelGroup: localModelGroup } : {}) } : null;
}

/**
 * 当前任务目标实际生效来源是否由用户或工具显式固定到单个供应商（不经隐式供应商路由改派）。
 * - 被控电脑 / SSH 任务草稿读窗口内独立的 `remoteTargetSourcePinned`，与本机默认 `sourcePinned` 互不覆盖。
 * - 本机任务草稿按实际生效来源分别取值：插件引擎读 `pluginEngineSourcePinned`，远程内置读
 *   `remoteModelChoice.sourcePinned`（缺省时兼容旧版根级 `sourcePinned`，显式 `false` 原样尊重），本机内置读 `sourcePinned`。
 */
export function isDraftSourcePinned(
  draft: Pick<
    NewMakerDraft,
    'deviceLinkDeviceId' | 'remoteHostId' | 'sourcePinned' | 'remoteTargetSourcePinned' | 'remoteModelChoice' | 'pluginEngine' | 'pluginEngineSourcePinned'
  >,
): boolean {
  if (draft.deviceLinkDeviceId || draft.remoteHostId) {
    return draft.remoteTargetSourcePinned === true;
  }
  if (draft.pluginEngine) {
    return typeof draft.pluginEngineSourcePinned === 'boolean'
      ? draft.pluginEngineSourcePinned
      : draft.sourcePinned === true;
  }
  if (draft.remoteModelChoice) {
    return typeof draft.remoteModelChoice.sourcePinned === 'boolean'
      ? draft.remoteModelChoice.sourcePinned
      : draft.sourcePinned === true;
  }
  return draft.sourcePinned === true;
}

/** The owner-fenced Main mirror must not advertise an invalidated default as a route. */
export function appDefaultModelRouteForDraft(draft: NewMakerDraft): BotModelRoute | undefined {
  return readAppDefaultModelRoute(draft) ?? undefined;
}

/** Capture before the async deletion. Only its successful, current-owner result may invalidate local slots still referencing the deleted provider. */
export function prepareAppDefaultProviderDeletion(providerId: string, ownerStamp: DataOwnerPushStamp): () => void {
  const owner = getDataOwnerGeneration();
  const isCurrent = () => owner.dataOwnerId === ownerStamp.dataOwnerId
    && owner.generation === ownerStamp.ownerGeneration
    && isDataOwnerPushStampCurrent(ownerStamp) && activeDataOwnerId === ownerStamp.dataOwnerId;
  if (!providerId || !isCurrent()) return () => {};
  return () => {
    if (!isCurrent()) return;
    const base = getDraftForPreferenceSync();
    // Deleting a provider removes the entire source across all models and local harnesses:
    // re-check every local built-in slot by providerId so concurrent model switches on the same
    // deleted source or local-harness switches never leave a stale deleted fallback behind,
    // while retaining the latest model/tuning, slots already switched to another provider, and
    // any active remote/ACP default.
    const nextLastByVendor: Record<MakerVendor, VendorPrefs> = { ...base.lastByVendor };
    const changedVendors: MakerVendor[] = [];
    for (const slotVendor of ALL_BUILTIN_VENDORS) {
      const slot = base.lastByVendor[slotVendor];
      if (slot.providerId === providerId && !slot.modelSelectionPending) {
        nextLastByVendor[slotVendor] = { ...slot, modelSelectionPending: true as const };
        changedVendors.push(slotVendor);
      }
    }
    if (changedVendors.length === 0) return;
    const next = {
      ...base,
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      lastByVendor: nextLastByVendor,
    };
    // Keep the exact source for diagnostics and older clients' fail-closed admission.
    // Never turn deletion into providerId=null (implicit gateway/default routing).
    try {
      window.localStorage.setItem(storageKey(), JSON.stringify(next));
    } catch (error) {
      // The connection is already gone: retain the fail-closed state in this window,
      // even when persistence fails, and report the incomplete deletion cleanup.
      for (const slotVendor of changedVendors) {
        unpersistedProviderDeletions.set(slotVendor, { ownerStamp, providerId });
      }
      currentDraft = mergeStoredTuple(defaultTuplePreferenceOf(next));
      preferenceSyncFallback = 'full-draft';
      emit();
      throw error;
    }
    currentDraft = mergeStoredTuple(defaultTuplePreferenceOf(next));
    preferenceSyncFallback = null;
    emit();
  };
}

/** Explicit Bot/Agent-requested default uses the same persisted draft store, with owner/CAS and no partial writes. */
export function applyAppDefaultModelSelection(selection: AppDefaultModelSelection): boolean {
  if (!isDataOwnerPushStampCurrent(selection.ownerStamp)
    || activeDataOwnerId !== selection.ownerStamp.dataOwnerId
    || Date.now() > selection.expiresAt) return false;
  const stored = readStoredDraftRecord();
  const base = stored ? sanitize(stored) : currentDraft;
  const current = readAppDefaultModelRoute(base);
  const currentOverlay: AppDefaultModelOverlay = {
    modelGroupId: base.modelGroup?.id ?? null,
    pluginModel: base.pluginModel
      ? { pluginId: base.pluginModel.pluginId, modelId: base.pluginModel.modelId }
      : null,
  };
  const route = selection.route;
  const nextModelGroup: ModelGroupSelection | null = route.modelGroup ? { type: 'route', id: route.modelGroup } : null;
  const expectedOverlay: AppDefaultModelOverlay = selection.expectedOverlay ?? {
    modelGroupId: selection.expectedRoute?.modelGroup ?? null,
    pluginModel: null,
  };
  const targetOverlay: AppDefaultModelOverlay = {
    modelGroupId: nextModelGroup?.id ?? null,
    pluginModel: null,
  };
  const matchesExpected = sameModelRoute(current, selection.expectedRoute)
    && sameAppDefaultModelOverlay(currentOverlay, expectedOverlay);
  const alreadyTarget = sameModelRoute(current, selection.route)
    && sameAppDefaultModelOverlay(currentOverlay, targetOverlay);
  if (!matchesExpected && !alreadyTarget) return false;
  const preservedLocalVendor = base.localBuiltinVendor
    ?? normalizeLocalBuiltinVendor(persistedDraftVendor(activeDataOwnerId, base.vendor));
  let next: NewMakerDraft;
  if (route.harness === 'acp') {
    if (route.fastMode) return false;
    if (route.effort && !isPluginEngineEffort(route.effort)) return false;
    const permissionMode = base.permissionMode ?? base.pluginEngine?.permissionMode ?? getDraftPermissionPreference(base);
    const pluginEngine = sanitizePluginEngine({
      providerId: route.providerId,
      ...(route.agentDeviceId ? { deviceId: route.agentDeviceId } : {}),
      modelId: route.model.trim(),
      ...(isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
      ...(isPluginEngineEffort(route.effort) ? { effort: route.effort } : {}),
    });
    if (!pluginEngine) return false;
    next = {
      ...base,
      ...(base.vendor === 'orca' ? { vendor: 'cc' as const } : {}),
      localBuiltinVendor: preservedLocalVendor,
      pluginEngine,
      pluginEngineSourcePinned: true,
      pluginModel: null,
      modelGroup: null,
      remoteModelChoice: undefined,
      agentDeviceId: null,
      agentDeviceName: null,
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    };
  } else if (route.agentDeviceId) {
    const deviceId = route.agentDeviceId.trim();
    if (!deviceId || !/^[A-Za-z0-9_.:-]{1,128}$/.test(deviceId)
      || (isProviderShareAgentDeviceId(deviceId) && !/^share:[A-Za-z0-9]/.test(deviceId))) return false;
    if (!route.providerId || !route.model.trim()) return false;
    const vendor = route.harness === 'claude' ? 'cc' : route.harness;
    const deviceName = selection.deviceName?.trim()
      || (base.remoteModelChoice?.deviceId === deviceId ? base.remoteModelChoice.deviceName : undefined);
    next = {
      ...base,
      vendor,
      localBuiltinVendor: preservedLocalVendor,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      pluginModel: null,
      modelGroup: nextModelGroup,
      agentDeviceId: base.remoteHostId ? null : deviceId,
      agentDeviceName: base.remoteHostId ? null : (deviceName ?? null),
      remoteModelChoice: {
        deviceId,
        ...(deviceName ? { deviceName } : {}),
        vendor,
        model: route.model.trim(),
        providerId: route.providerId,
        effort: route.effort as Effort,
        fastMode: route.fastMode,
        sourcePinned: !nextModelGroup,
      },
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
    };
  } else {
    if (!route.model.trim()) return false;
    const vendor = route.harness === 'claude' ? 'cc' : route.harness;
    next = {
      ...base,
      vendor,
      localBuiltinVendor: normalizeLocalBuiltinVendor(vendor),
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      pluginModel: null,
      modelGroup: nextModelGroup,
      sourcePinned: !nextModelGroup,
      remoteModelChoice: undefined,
      agentDeviceId: null,
      agentDeviceName: null,
      defaultTupleCustomized: true,
      defaultTupleSelectionCustomized: true,
      modelChosenByVendor: { ...base.modelChosenByVendor, [vendor]: true },
      lastByVendor: { ...base.lastByVendor, [vendor]: { ...base.lastByVendor[vendor],
        model: route.model, providerId: route.providerId, effort: route.effort as Effort, modelSelectionPending: undefined } },
      effortByModel: { ...base.effortByModel, [route.model]: route.effort as Effort },
      fastModeByModel: { ...base.fastModeByModel, [route.model]: route.fastMode },
    };
  }
  try {
    window.localStorage.setItem(storageKey(), JSON.stringify(next));
  } catch { return false; }
  if (route.harness !== 'acp' && !route.agentDeviceId) {
    unpersistedProviderDeletions.delete(next.vendor);
  }
  const merged = mergeStoredTuple(defaultTuplePreferenceOf(next));
  currentDraft = {
    ...merged,
    vendor: next.vendor,
    effortByModel: next.effortByModel,
    fastModeByModel: next.fastModeByModel,
    ...(!merged.deviceLinkDeviceId && !merged.remoteHostId
      ? { agentDeviceId: next.agentDeviceId, agentDeviceName: next.agentDeviceName }
      : {}),
  };
  preferenceSyncFallback = null;
  emit();
  return true;
}

let pendingLocalPluginEngineNavigation = false;

/** Consumes the one-shot local navigation flag set when preselecting a local plugin engine. */
export function consumePendingLocalPluginEngineNavigation(): boolean {
  if (!pendingLocalPluginEngineNavigation) return false;
  pendingLocalPluginEngineNavigation = false;
  return true;
}

/**
 * device-link 被控端：应用控制端写穿的新建任务自定义路由偏好。
 * - `selection === null`：清除当前新建默认的自定义路由，保留底层模型与窗口本地目标。
 * - `selection = { type: 'route', id }`：校验为本机自定义路由后写入默认，清除互斥的插件模型/
 *   插件引擎/远程模型覆盖，不改写当前窗口的 device-link / SSH 临时任务目标。
 */
export function applyRemoteDraftModelGroupPreference(
  selection: { type: 'route'; id: string } | null,
): boolean {
  rebaseStoredDefaultTuplePreference();
  if (selection === null) {
    if (currentDraft.modelGroup === null) return false;
    currentDraft = {
      ...currentDraft,
      modelGroup: null,
    };
    scheduleWrite({ preserveStoredDefaultTuplePreference: false });
    emit();
    return true;
  }
  const valid = sanitizeLocalCustomModelGroupSelection(selection);
  if (!valid) return false;
  const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
  const alreadyActive =
    currentDraft.modelGroup?.type === 'route'
    && currentDraft.modelGroup.id === valid.id
    && !currentDraft.modelGroup.deviceId
    && currentDraft.pluginModel === null
    && currentDraft.pluginEngine === null
    && !currentDraft.pluginEngineSourcePinned
    && !currentDraft.remoteModelChoice
    && currentDraft.sourcePinned === false
    && currentDraft.defaultTupleCustomized
    && currentDraft.defaultTupleSelectionCustomized
    && (!isLocalTaskDraft || currentDraft.agentDeviceId === null);
  if (alreadyActive) return false;
  const clearedRemoteDefault =
    Boolean(currentDraft.remoteModelChoice) || Boolean(currentDraft.pluginEngine);
  const next: NewMakerDraft = {
    ...currentDraft,
    modelGroup: valid,
    sourcePinned: false,
    pluginModel: null,
    pluginEngine: null,
    pluginEngineSourcePinned: false,
    defaultTupleCustomized: true,
    defaultTupleSelectionCustomized: true,
    ...(isLocalTaskDraft ? { agentDeviceId: null, agentDeviceName: null } : {}),
    ...(clearedRemoteDefault && currentDraft.localBuiltinVendor
      ? { vendor: currentDraft.localBuiltinVendor }
      : {}),
  };
  delete next.remoteModelChoice;
  currentDraft = next;
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  return true;
}

/**
 * device-link 被控端：应用控制端写穿的新建任务插件引擎偏好。
 * 与 `applyRemoteDraftModelGroupPreference` 对称：校验为有效插件引擎选择后写入默认，
 * 清除互斥的模型组 / 插件模型 / 远程内置模型覆盖，且**不**设置 `pendingLocalPluginEngineNavigation`、
 * **不**改写当前窗口正在查看的 device-link / SSH 临时任务目标。
 */
export function applyRemoteDraftPluginEnginePreference(
  selection: {
    providerId: string;
    modelId: string;
    effort?: string;
    deviceId?: string;
  } | null,
): boolean {
  rebaseStoredDefaultTuplePreference();
  if (selection === null) {
    if (currentDraft.pluginEngine === null) return false;
    currentDraft = {
      ...currentDraft,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
    };
    scheduleWrite({ preserveStoredDefaultTuplePreference: false });
    emit();
    return true;
  }
  const providerId = selection.providerId.trim();
  const modelId = selection.modelId.trim();
  if (!pluginEngineKeyFromProviderId(providerId) || !modelId) return false;
  const deviceId = typeof selection.deviceId === 'string' && selection.deviceId.trim()
    ? selection.deviceId.trim()
    : undefined;
  const previous = currentDraft.pluginEngine;
  const sameEngineModel =
    previous?.providerId === providerId &&
    previous.modelId === modelId &&
    (previous.deviceId ?? undefined) === deviceId;
  const effort = isPluginEngineEffort(selection.effort)
    ? selection.effort
    : sameEngineModel
      ? previous?.effort
      : undefined;
  const permissionMode = currentDraft.permissionMode ?? previous?.permissionMode ?? getDraftPermissionPreference(currentDraft);
  const nextPluginEngine: PluginEngineSelection = {
    providerId,
    modelId,
    ...(deviceId ? { deviceId } : {}),
    ...(isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
    ...(effort ? { effort } : {}),
  };
  const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
  const alreadyActive =
    JSON.stringify(currentDraft.pluginEngine) === JSON.stringify(nextPluginEngine)
    && currentDraft.pluginModel === null
    && currentDraft.modelGroup === null
    && currentDraft.pluginEngineSourcePinned === true
    && !currentDraft.remoteModelChoice
    && currentDraft.defaultTupleCustomized
    && currentDraft.defaultTupleSelectionCustomized
    && (!isLocalTaskDraft || currentDraft.agentDeviceId === null);
  if (alreadyActive) return false;
  const next: NewMakerDraft = {
    ...currentDraft,
    ...(currentDraft.vendor === 'orca' ? { vendor: 'cc' } : {}),
    pluginEngine: nextPluginEngine,
    pluginModel: null,
    modelGroup: null,
    pluginEngineSourcePinned: true,
    defaultTupleCustomized: true,
    defaultTupleSelectionCustomized: true,
    ...(isLocalTaskDraft ? { agentDeviceId: null, agentDeviceName: null } : {}),
  };
  delete next.remoteModelChoice;
  currentDraft = next;
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  return true;
}

/**
 * Preselects a local plugin engine on the new-task draft (for example from the quota panel's
 * "New task" action), routing the draft onto this computer and clearing mutually exclusive
 * selections without touching Claude/Codex/Pi prefs.
 */
export function applyPluginEngineDraftRoute(route: {
  providerId: string;
  modelId: string;
  effort?: string;
}): boolean {
  if (!pluginEngineKeyFromProviderId(route.providerId) || !route.modelId.trim()) return false;
  rebaseStoredDefaultTuplePreference();
  const current = getDraft();
  const previous = current.pluginEngine;
  const effort = isPluginEngineEffort(route.effort) ? route.effort : previous?.effort;
  const permissionMode = current.permissionMode ?? previous?.permissionMode ?? getDraftPermissionPreference(current);
  const leavesRemoteTask = !!current.deviceLinkDeviceId || !!current.remoteHostId;
  patchDraft({
    ...(current.vendor === 'orca' ? { vendor: 'cc' } : {}),
    pluginEngine: {
      providerId: route.providerId,
      modelId: route.modelId,
      ...(isPluginEnginePermissionModeId(permissionMode) ? { permissionMode } : {}),
      ...(effort ? { effort } : {}),
    },
    pluginModel: null,
    modelGroup: null,
    pluginEngineSourcePinned: true,
    ...(current.agentDeviceId ? { agentDeviceId: null, agentDeviceName: null } : {}),
    ...(leavesRemoteTask
      ? {
          deviceLinkDeviceId: null,
          deviceLinkDeviceName: null,
          remoteHostId: null,
          workingDir: null,
          explicitNoProject: false,
        }
      : {}),
  });
  pendingLocalPluginEngineNavigation = true;
  return true;
}

/**
 * 当前草稿 Harness 不可用时按系统顺序回退。
 *
 * 必须在调用瞬间读取模块级 currentDraft:产品默认 effect 可能刚把 cc 改成 Pi,若这里继续
 * 使用 React 上一轮 closure 的 cc/currentPrefs,会把 xAI→Pi 又覆盖成 Codex。系统回退不标记
 * defaultTupleCustomized,因为它不是用户选择。本机手动选定的引擎在可用列表短暂缺失时继续保留。
 */
export function fallbackUnavailableVendor(
  availableVendors: ReadonlySet<MakerVendor>,
  options?: { differentCatalog?: boolean },
): boolean {
  rebaseStoredDefaultTuplePreference();
  if (currentDraft.defaultTupleSelectionCustomized && !options?.differentCatalog) return false;
  const currentVendor = currentDraft.vendor;
  if (availableVendors.has(currentVendor)) return false;
  const fallback = (['cc', 'codex', 'pi'] as const).find((vendor) =>
    availableVendors.has(vendor),
  );
  if (!fallback) return false;
  switchVendor(fallback);
  return true;
}

export interface SuggestedDefaultTuple {
  vendor: Extract<MakerVendor, 'cc' | 'codex' | 'pi'>;
  providerId: string;
  model: string;
  effort?: Effort | null;
}

/** 原子应用产品默认；只改未自定义草稿，不把默认伪装成用户显式选模。 */
export function applySuggestedDefaultTuple(tuple: SuggestedDefaultTuple): boolean {
  rebaseStoredDefaultTuplePreference();
  if (currentDraft.defaultTupleCustomized) return false;
  const previous = currentDraft.lastByVendor[tuple.vendor];
  const nextPrefs: VendorPrefs = {
    ...previous,
    model: tuple.model,
    providerId: tuple.providerId,
    ...(tuple.effort ? { effort: tuple.effort } : {}),
  };
  if (
    currentDraft.vendor === tuple.vendor &&
    previous.model === nextPrefs.model &&
    previous.providerId === nextPrefs.providerId &&
    previous.effort === nextPrefs.effort
  ) {
    return false;
  }
  currentDraft = {
    ...currentDraft,
    vendor: tuple.vendor,
    ...(!currentDraft.remoteModelChoice ? { localBuiltinVendor: tuple.vendor } : {}),
    lastByVendor: { ...currentDraft.lastByVendor, [tuple.vendor]: nextPrefs },
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  return true;
}

/**
 * Cindy AI 目录把草稿记着的模型静默指定给另一个引擎（`silentSwitch`）时，把草稿换到那个引擎，
 * 模型 id 不变。自定义过的草稿同样换，否则新建任务会停在「当前引擎没有这个模型」。
 * 用户在原引擎上的选择标记随模型带到目标引擎，避免校准把这次选择当成默认值改写；原引擎槽位
 * 保持不动，目录撤回标记后切回原引擎仍是原来的选择。
 */
export function applySilentSwitchDraftTuple(from: MakerVendor, tuple: SuggestedDefaultTuple): boolean {
  rebaseStoredDefaultTuplePreference();
  if (currentDraft.lastByVendor[from].modelSelectionPending) return false;
  // Read the module draft: the product default may already have moved it this frame.
  if (currentDraft.vendor !== from || currentDraft.lastByVendor[from].model !== tuple.model) return false;
  const previous = currentDraft.lastByVendor[tuple.vendor];
  const chosen = currentDraft.modelChosenByVendor[from] === true;
  currentDraft = {
    ...currentDraft,
    vendor: tuple.vendor,
    ...(!currentDraft.remoteModelChoice ? { localBuiltinVendor: tuple.vendor } : {}),
    lastByVendor: {
      ...currentDraft.lastByVendor,
      [tuple.vendor]: {
        ...previous,
        model: tuple.model,
        providerId: tuple.providerId,
        ...(tuple.effort ? { effort: tuple.effort } : {}),
      },
    },
    ...(chosen ? { modelChosenByVendor: { ...currentDraft.modelChosenByVendor, [tuple.vendor]: true } } : {}),
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
  return true;
}

/** 用户开始调整默认组合后立刻封住后续自动下放。 */
export function markDefaultTupleCustomized(selectionCustomized = true): void {
  rebaseStoredDefaultTuplePreference();
  if (
    currentDraft.defaultTupleCustomized &&
    (!selectionCustomized || currentDraft.defaultTupleSelectionCustomized)
  ) {
    return;
  }
  currentDraft = {
    ...currentDraft,
    defaultTupleCustomized: true,
    defaultTupleSelectionCustomized:
      currentDraft.defaultTupleSelectionCustomized || selectionCustomized,
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

/**
 * 「恢复推荐」删除当前模型的旧草稿调档，并在所有 override 都已清空时撤销组合封锁。
 *
 * providerModelMemory / modelEnginePrefs 是独立 store，由调用方先删当前项、再把同步重读后的
 * 汇总结果传进来。草稿内仍需在同一次写入里删除 legacy effort / Fast 键；否则 marker 虽清，
 * 重启后残留记忆仍会把旧档顶回来。任一模型选择、其它模型调档或外部 override 仍存在时，
 * defaultTupleCustomized 必须继续保护用户意图。
 */
export function clearDefaultTupleTuningCustomization(args: {
  modelId: string;
  hasExternalOverrides: boolean;
}): void {
  rebaseStoredDefaultTuplePreference();
  const nextEffortByModel = { ...currentDraft.effortByModel };
  const nextFastModeByModel = { ...currentDraft.fastModeByModel };
  const hadEffortOverride = args.modelId in nextEffortByModel;
  const hadFastOverride = args.modelId in nextFastModeByModel;
  delete nextEffortByModel[args.modelId];
  delete nextFastModeByModel[args.modelId];

  const hasSelectionOverride =
    currentDraft.defaultTupleSelectionCustomized ||
    Object.values(currentDraft.modelChosenByVendor).some(Boolean);
  const hasRemainingDraftTuning =
    Object.keys(nextEffortByModel).length > 0 || Object.keys(nextFastModeByModel).length > 0;
  const shouldUnlock =
    currentDraft.defaultTupleCustomized &&
    !hasSelectionOverride &&
    !hasRemainingDraftTuning &&
    !args.hasExternalOverrides;
  if (!hadEffortOverride && !hadFastOverride && !shouldUnlock) return;

  currentDraft = {
    ...currentDraft,
    effortByModel: nextEffortByModel,
    fastModeByModel: nextFastModeByModel,
    ...(shouldUnlock ? { defaultTupleCustomized: false } : {}),
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

/**
 * 显式指定 vendor 的 pref 写入入口。读模块级 currentDraft (而非调用方 closure
 * 捕获的 draft), 避免连续调用之间相互覆盖 —— ChatInput 切 model 时会同步连发
 * onModelDidChange + onEffortDidChange, closure 模式下第二次调用拿到的是第一次
 * 未生效前的 lastByVendor, 会把 model 改动覆盖掉。
 */
function patchVendorPrefsInternal(
  vendor: MakerVendor,
  patch: Partial<VendorPrefs>,
  opts: { markModelChoice: boolean; selectVendor?: boolean },
): void {
  rebaseStoredDefaultTuplePreference();
  const marksSelection = opts.markModelChoice && ('model' in patch || 'providerId' in patch);
  const marksDefaultTuple = marksSelection || (opts.markModelChoice && 'effort' in patch);
  const modelChosen = { ...currentDraft.modelChosenByVendor };
  const nextPatch = { ...patch };
  delete nextPatch.permissionModeCustomized;
  const explicitPermissionMode =
    opts.markModelChoice && typeof nextPatch.permissionMode === 'string' && isSharedPermissionMode(nextPatch.permissionMode)
      ? (nextPatch.permissionMode as PermissionMode)
      : null;
  if (explicitPermissionMode) {
    nextPatch.permissionModeCustomized = true;
  }
  if (typeof nextPatch.model === 'string' && nextPatch.model.length > 0) {
    if (opts.markModelChoice) {
      // 新建页 picker 或已有任务换模 → 打标记,下次新建跟随这次选择,不再回落区域默认。
      modelChosen[vendor] = true;
    }
    // markModelChoice=false 仍可写回当前活动模型(远程草稿 / 旧控制端 wire
    // 会带 modelId),但不得打标,也不得清掉已有标记。
  }
  if (!opts.markModelChoice && modelChosen[vendor] === true) {
    const savedModel = currentDraft.lastByVendor[vendor].model;
    const incomingModel =
      typeof nextPatch.model === 'string' && nextPatch.model.length > 0
        ? nextPatch.model
        : savedModel;
    // 已显式选过时,不得替换那次选择的模型或来源。没带 model 视为仍在已保存
    // 模型上改档;带了不同 model 则丢掉这次 effort,避免 A/B 错配。
    delete nextPatch.model;
    delete nextPatch.providerId;
    if (incomingModel !== savedModel) {
      delete nextPatch.effort;
    }
  }
  const nextLastByVendor: Record<MakerVendor, VendorPrefs> = {
    ...currentDraft.lastByVendor,
    [vendor]: { ...currentDraft.lastByVendor[vendor], ...nextPatch },
  };
  if (marksSelection) delete nextLastByVendor[vendor].modelSelectionPending;
  if (marksSelection) unpersistedProviderDeletions.delete(vendor);
  if (explicitPermissionMode) {
    for (const slot of ALL_BUILTIN_VENDORS) {
      nextLastByVendor[slot] = {
        ...nextLastByVendor[slot],
        permissionMode: resolveBuiltinVendorPermissionMode(slot, explicitPermissionMode),
        permissionModeCustomized: true,
      };
    }
  }
  const clearsRemoteExclusiveOverlays = opts.selectVendor === true && opts.markModelChoice;
  const isLocalTaskDraft = !currentDraft.deviceLinkDeviceId && !currentDraft.remoteHostId;
  const nextPluginEngine = clearsRemoteExclusiveOverlays
    ? null
    : explicitPermissionMode
      ? syncPluginEnginePermission(currentDraft.pluginEngine, explicitPermissionMode)
      : currentDraft.pluginEngine;
  const updatesLocalBuiltinVendor =
    opts.selectVendor === true ||
    (opts.markModelChoice &&
      !currentDraft.remoteModelChoice &&
      !currentDraft.agentDeviceId &&
      !currentDraft.deviceLinkDeviceId &&
      vendor === currentDraft.vendor);
  const nextDraft: NewMakerDraft = {
    ...currentDraft,
    vendor: opts.selectVendor ? vendorAfterRemotePreferenceWrite(activeDataOwnerId, vendor, currentDraft.vendor) : currentDraft.vendor,
    ...(updatesLocalBuiltinVendor ? { localBuiltinVendor: normalizeLocalBuiltinVendor(vendor) } : {}),
    defaultTupleCustomized: currentDraft.defaultTupleCustomized || marksDefaultTuple,
    defaultTupleSelectionCustomized:
      currentDraft.defaultTupleSelectionCustomized || marksSelection,
    modelChosenByVendor: modelChosen,
    ...(explicitPermissionMode ? { permissionMode: explicitPermissionMode } : {}),
    lastByVendor: nextLastByVendor,
    pluginEngine: nextPluginEngine,
    ...(clearsRemoteExclusiveOverlays
      ? {
          pluginEngineSourcePinned: false,
          pluginModel: null,
          ...(isLocalTaskDraft ? { agentDeviceId: null, agentDeviceName: null } : {}),
        }
      : {}),
  };
  if (clearsRemoteExclusiveOverlays) delete nextDraft.remoteModelChoice;
  currentDraft = nextDraft;
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

export function patchVendorPrefs(
  vendor: MakerVendor,
  patch: Partial<VendorPrefs>,
  options?: { selectVendor?: boolean },
): void {
  patchVendorPrefsInternal(vendor, patch, { markModelChoice: true, selectVendor: options?.selectVendor });
}

/**
 * 已创建任务把思考档、以及 wire 上的当前活动模型同步回新建草稿时使用。
 * 未打标时可以更新 lastByVendor.model / providerId / effort,方便远程草稿 /
 * 旧控制端把活动值写回,但不把这次当成显式选模。已打标后不得替换那次选择的
 * 模型、来源或思考档;只有活动模型与已保存模型一致时才更新 effort。
 * 本机已有任务里换模型应走 patchVendorPrefs。
 */
export function patchVendorPrefsPreservingModelChoice(
  vendor: MakerVendor,
  patch: Partial<VendorPrefs>,
): void {
  patchVendorPrefsInternal(vendor, patch, { markModelChoice: false });
}

/**
 * 已有任务里只换模型(来源沿用任务自己的)时写回新建默认。
 *
 * 任务的来源不是这次选择的一部分：新建默认落在另一个来源上时整次不写，否则以后的新建
 * 任务会被悄悄搬到这个任务的来源(例：在 Cindy AI 任务里换个模型，新建默认就从 Anthropic
 * 变成 Cindy AI)。只有确认来源一致才照常写回并打标；来源无法确定时不写。换来源、跨引擎等
 * 显式选择仍走 patchVendorPrefs。
 *
 * `taskProviderId` 是任务实际生效的来源(null = 任务来源未知，照常写回)，只用于比较；`resolveDraftProviderId` 给跟随默认
 * 路由(providerId=null)的新建默认解析生效来源。返回是否写入。
 */
export function patchVendorPrefsFromTaskModelSwitch(
  vendor: MakerVendor,
  patch: Pick<VendorPrefs, 'model' | 'providerId'> & { effort?: Effort },
  taskProviderId: string | null,
  resolveDraftProviderId?: (prefs: VendorPrefs) => string | null,
): boolean {
  // 先吸收另一窗口刚保存的默认，再比较来源，避免用过期的内存值放行后覆盖它。
  rebaseStoredDefaultTuplePreference();
  const saved = currentDraft.lastByVendor[vendor];
  if (taskProviderId) {
    // 存着的来源可能已被服务端搬走(例如企业号池 Auto 搬到 XD)，先按实际路由解析，
    // 解析不出再用存的值。
    const draftProviderId = resolveDraftProviderId?.(saved) ?? saved.providerId ?? null;
    // 只有确认新建默认就在任务的来源上才写回；来源不明(目录未就绪、账号切换中、没有来源提供该
    // 模型)按保守处理，宁可这次不写，也不把默认搬到任务的来源。
    if (draftProviderId !== taskProviderId) return false;
  }
  // 走到这里说明新建默认的实际来源已确认等于任务来源(或任务来源未知的旧行为)。草稿本来跟随默认
  // 路由(providerId=null)就保持跟随，不因为任务显式用了某来源就把它固化成 override；草稿显式存着
  // 来源时写入已确认的任务来源(不信任 patch 里可能过期的值)——存着的旧来源可能已被搬走，不能复活。
  patchVendorPrefs(vendor, {
    ...patch,
    providerId: saved.providerId ? (taskProviderId ?? patch.providerId ?? saved.providerId) : null,
  });
  return true;
}

/** 单字段写入当前 vendor 的某个 pref(用户在 ChatInput 改 model 等时同步落地)。 */
export function patchCurrentVendorPrefs(patch: Partial<VendorPrefs>): void {
  patchVendorPrefs(currentDraft.vendor, patch);
}

export function getEffortForModel(modelId: string | null | undefined): Effort | undefined {
  if (!modelId) return undefined;
  return currentDraft.effortByModel[modelId];
}

export function setEffortForModel(modelId: string, effort: Effort): void {
  if (!modelId) return;
  rebaseStoredDefaultTuplePreference();
  // 同值短路,避免无意义的 emit / write。
  if (currentDraft.effortByModel[modelId] === effort) return;
  currentDraft = {
    ...currentDraft,
    effortByModel: {
      ...currentDraft.effortByModel,
      [modelId]: effort,
    },
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

export function getFastModeForModel(modelId: string | null | undefined): boolean | 'ultrafast' {
  if (!modelId) return false;
  return (currentDraft.fastModeByModel[modelId] ?? false);
}

export function setFastModeForModel(modelId: string, enabled: boolean | 'ultrafast'): void {
  if (!modelId) return;
  rebaseStoredDefaultTuplePreference();
  currentDraft = {
    ...currentDraft,
    fastModeByModel: {
      ...currentDraft.fastModeByModel,
      [modelId]: enabled,
    },
  };
  scheduleWrite({ preserveStoredDefaultTuplePreference: false });
  emit();
}

export function clearDraft(): void {
  currentDraft = makeDefault();
  scheduleWrite({
    preserveStoredWorktreePreference: false,
    preserveStoredDefaultTuplePreference: false,
  });
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeDraft(listener: () => void): () => void {
  return subscribe(listener);
}

/** React hook —— useSyncExternalStore 保证多组件订阅一致 + StrictMode 双 render 安全。 */
export function useNewMakerDraft(): NewMakerDraft {
  return useSyncExternalStore(subscribe, getDraft, getDraft);
}

/** 当前 vendor 的有效 prefs(读出来的快照)。 */
export function getCurrentVendorPrefs(): VendorPrefs {
  return currentDraft.lastByVendor[currentDraft.vendor];
}

/**
 * 读用户在 New Maker 界面**显式选择过**的 vendor model。
 *
 * 与 getDraft().lastByVendor[v].model 的区别:后者永远非空 —— sanitize 会用
 * getDefaultModelForVendor 兜底填充,且 lastByVendor 整个快照随任意 draft 写入
 * 落盘,即使用户从没碰过该 vendor 的模型,持久化里也躺着种子默认值。
 * 所以这里要求 modelChosenByVendor[vendor] === true(新建页 picker 或已有
 * 任务换模经 patchVendorPrefs 打的标)才返回,否则一律 ''。
 * 调度任务的默认模型三级回退(useScheduleForm getScheduleDefaultModel)依赖这个
 * 区分:没显式选过的用户应落到按供应商清单校准后的新建任务默认,而不是未经校准的
 * 种子默认。读 raw localStorage 而非 getDraft(),解析失败 → ''。
 */
export function getPersistedVendorModel(vendor: MakerVendor): string {
  if (typeof window === 'undefined') return '';
  try {
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) return '';
    const parsed = parseStoredDraftRecord(raw) as Partial<NewMakerDraft> | undefined;
    if (parsed?.modelChosenByVendor?.[vendor] !== true) return '';
    const model = parsed?.lastByVendor?.[vendor]?.model;
    if (parsed?.lastByVendor?.[vendor]?.modelSelectionPending) return '';
    return typeof model === 'string' ? model : '';
  } catch {
    return '';
  }
}

/** 测试用 —— 重置 store + 清 localStorage(其它代码不应调用)。 */
export function __resetForTest(): void {
  unpersistedProviderDeletions.clear();
  resetRemoteDraftEngineFollow();
  currentDraft = makeDefault();
  activeDataOwnerId = null;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  emit();
}

/**
 * 测试用 —— 模拟 renderer 重新加载本模块(app 重启):丢弃全部内存态,按模块首次求值的
 * 方式从 localStorage 恢复,不写盘、不通知。新增模块级状态时要在这里一并复位。
 */
export function __reloadForTest(): void {
  unpersistedProviderDeletions.clear();
  resetRemoteDraftEngineFollow();
  pendingLocalPluginEngineNavigation = false;
  activeDataOwnerId = null;
  preferenceSyncFallback = null;
  listeners.clear();
  currentDraft = loadFromStorage();
}

export const __STORAGE_KEY = STORAGE_KEY;
