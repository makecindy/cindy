/**
 * scheduleFormLogic — Schedule 表单的纯函数层(无 React / window 依赖)
 * ---------------------------------------------------------------------------
 * 从 useScheduleForm 抽出,@vitest-environment node 可直接测。包含:
 *
 *   - ScheduleFormState 类型与 effort 白名单(原 useScheduleForm 迁入,
 *     原处 re-export 保持既有 import 不变)
 *   - RunMode 三态("运行会话"概念,合并 persistentSession 与手绑会话):
 *       fresh      每次新建会话(persistentSession=false, targetSessionId='')
 *       persistent 持续会话·自动创建(persistentSession=true;首次 fire 后
 *                  runner 回写 targetSessionId,归档后恢复原任务)
 *       bound      绑定已有会话(targetSessionId=<id>, persistentSession=false;
 *                  归档后恢复原任务，删除/丢失时 runner 自动 pause)
 *   - buildScheduleInput:表单 → CreateScheduleInput(原 toInput 迁入)
 */

import type { Schedule, CreateScheduleInput, PreRunPluginFailureAction, ScheduleGroupDelivery, ScheduleResidentConfig, ScheduleTemplate, ScheduleWorkspaceKind, ScriptCapability } from '@cindy/maker-scheduler';
import {
  effectiveSourceIdForModel,
  getModel,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import type { SessionReference } from '../../../../shared/sessionReference';
import { PLUGIN_ENGINE_DEFAULT_MODEL, type PluginEngineSelection } from '@/lib/pluginEngineSelection';
import { isPluginEngineEffort } from '../../../../shared/pluginEngines';
import {
  DEFAULT_SCHEDULE_WEBHOOK_PRESET,
  parseWebhookFormat,
  scheduleWebhookPreset,
  type ScheduleWebhookSource,
} from '@cindy/maker-scheduler/webhook-formats';
import type { SchedulePluginEventSource } from '@cindy/maker-scheduler/plugin-events';
import {
  githubItemUrl,
  gitlabIssueChangeEvents,
  gitlabIssueChangeFromEvents,
  gitlabPluginIssueChangeEvents,
  gitlabPluginIssueChangeFromEvents,
  gitlabPluginMrChangeEvents,
  gitlabPluginMrChangeFromEvents,
  gitlabPluginScopeFromSource,
  gitlabPluginSource,
  issueChangeEvents,
  issueChangeFromEvents,
  parseGitlabProjectReference,
  type GitlabIssueChange,
  type GitlabPluginIssueChange,
  type IssueChange,
} from '@cindy/maker-scheduler/github-item';
import { parseScheduleDeadline } from '@cindy/maker-shared/schedule-form';

/** Effort 白名单 — 与 Phase 2 mapper enum 一致;UI 提交前的最后一道关卡。 */
export const EFFORT_VALUES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type EffortValue = (typeof EFFORT_VALUES)[number];

export function isEffortValue(v: string): v is EffortValue {
  return (EFFORT_VALUES as readonly string[]).includes(v);
}

/**
 * 已完成 capabilities 加载后，判断显式 schedule model 是否已从目录移除。
 * availableModels 为 undefined 表示快照尚未就绪，此时保留表单值等待联合刷新完成。
 */
export function isExplicitScheduleModelUnavailable(
  model: string,
  availableModels: readonly { id: string }[] | undefined,
): boolean {
  const explicitModel = model.trim();
  return availableModels !== undefined
    && explicitModel.length > 0
    && !availableModels.some((candidate) => candidate.id === explicitModel);
}

/**
 * First required template parameter the scheduler engine would reject.
 * Empty string is not "provided" and falls back to a non-empty default, matching
 * applyTemplateParams. Whitespace is provided: the engine inserts it as-is.
 */
export function missingRequiredTemplateParamLabel(
  template: Pick<ScheduleTemplate, 'parameters'>,
  values: Record<string, string>,
): string | null {
  for (const parameter of template.parameters ?? []) {
    if (!parameter.required) continue;
    const raw = values[parameter.key];
    const provided = Object.prototype.hasOwnProperty.call(values, parameter.key) && raw !== '';
    const hasDefault = parameter.default !== undefined && parameter.default !== '';
    if (!provided && !hasDefault) return parameter.label || parameter.key;
  }
  return null;
}

/**
 * Resolve the provider represented by the schedule picker. An empty stored
 * providerId means "use the effective source", not "use the utility fallback
 * chain", so generation must materialize that source before crossing IPC.
 */
export function resolveScheduleGenerationProviderId(input: {
  providers: ProviderView[];
  providerId: string;
  model: string;
  agentKind: AgentKind;
}): string | null {
  const model = input.model.trim();
  if (!model) return null;
  const explicitProviderId = input.providerId.trim();
  // An explicit provider is a routing boundary, even while disconnected.
  // Preserve it so main can report that provider's credential/model failure
  // instead of silently selecting another connected source for the same id.
  if (explicitProviderId) return explicitProviderId;
  return effectiveSourceIdForModel(
    input.providers,
    null,
    model,
    input.agentKind,
  );
}

/**
 * Resolve effort options without crossing an explicit provider boundary.
 * A stale pinned provider preserves its effort until the provider is repaired;
 * only an unpinned selection may follow the effective fallback.
 */
export function resolveScheduleModelEfforts(input: {
  providers: ProviderView[];
  providerId: string;
  model: string;
  agentKind: AgentKind;
  fallbackEfforts?: readonly string[];
}): readonly string[] | undefined {
  const model = input.model.trim();
  if (!model) return undefined;
  const explicitProviderId = input.providerId.trim();
  const sourceId = effectiveSourceIdForModel(
    input.providers,
    explicitProviderId || null,
    model,
    input.agentKind,
  );
  if (explicitProviderId && sourceId !== explicitProviderId) return undefined;
  const source = sourceId
    ? input.providers.find((provider) => provider.id === sourceId)
    : undefined;
  return source
    ? getModel(source, model, input.agentKind)?.efforts
    : input.fallbackEfforts;
}

export interface ScheduleFormState {
  /** Project review opt-in; empty model alone never means buddy inheritance. */
  followTeammateModel?: boolean;
  deadline?: string;
  sourceExpireAt?: number;
  name: string;
  prompt: string;
  /** agent = run an AI turn; script = host executes scriptConfig without an AI turn. */
  executionMode?: 'agent' | 'script';
  scriptCommand?: string;
  scriptTimeoutSec?: string;
  scriptCapabilities?: ScriptCapability[];
  cronExpr: string;
  /**
   * 相对间隔模式的权威间隔。非空 = 上次完成后等待 N 毫秒；undefined = Cron 槽位模式。
   * cronExpr 在 interval 模式下只保留兼容/切换用的表达式，不能反向覆盖本字段。
   */
  intervalMs?: number;
  timezone: string;
  recurring: boolean;
  /** 手动模式:true → 创建后永不自动 fire,只能 Run now。UI 上需要 recurring=false 才能勾。 */
  manual: boolean;
  /** undefined = 这次编辑不涉及 Webhook，保存时不动已有配置。 */
  prEnabled?: boolean;
  prUrl?: string;
  prChange?: import('@cindy/maker-scheduler/pr-trigger').PrChange;
  webhookEnabled?: boolean;
  /** 逗号分隔的事件筛选，原样保留用户输入。 */
  webhookEvents?: string;
  /** 发送方预设 id，或 custom。 */
  webhookPreset?: string;
  webhookRepositories?: string;
  /** 是否验证签名；只对预设生效，自定义格式在 JSON 里写。 */
  webhookSigned?: boolean;
  /** 自定义格式的 JSON 文本，原样保留用户输入。 */
  webhookFormat?: string;
  /** 插件事件来源（preset=plugin）。界面不编辑字段条件，但原样保留 Agent 设置的 filters。 */
  webhookPluginSources?: SchedulePluginEventSource[];
  /**
   * GitHub「指定 PR 或 Issue」的输入框原文。识别为 PR 时存为 prTrigger；识别为 Issue 时
   * 存为 github-app 来源加 githubItemRepository / githubItemNumber。webhookPreset 为 github-item
   * 表示已选该范围但还没识别出来，不能保存。
   */
  githubItem?: string;
  githubItemRepository?: string;
  /** 识别为 Issue 时的编号；为空表示不是指定 Issue。 */
  githubItemNumber?: number;
  /** 指定 Issue 的条件；为空时保留已保存的事件筛选。 */
  issueChange?: IssueChange;
  /**
   * GitLab「指定 MR 或 Issue」的输入框原文。MR 存为 prTrigger（GitLab MR 链接）；Issue 存为地址型
   * GitLab 发送方加 gitlabItemProject / gitlabItemNumber。webhookPreset 为 gitlab-item 表示尚未识别。
   */
  gitlabItem?: string;
  gitlabItemHost?: string;
  gitlabItemProject?: string;
  /** 识别出的 GitLab 单对象编号（MR 或 Issue）；为空表示不是单对象或尚未识别。 */
  gitlabItemNumber?: number;
  gitlabItemKind?: 'mr' | 'issue';
  gitlabIssueChange?: GitlabIssueChange;
  /**
   * 「通过 GitLab 插件」（webhookPreset=gitlab-plugin，保存为插件来源）：插件安装身份、整个项目时的项目原文
   * 与所选事件（空表示全部）；指定 Issue 时用 gitlabItem* 字段，条件存在 gitlabPluginIssueChange。
   */
  gitlabPluginId?: string;
  gitlabPluginProject?: string;
  gitlabPluginEvents?: string[];
  gitlabPluginIssueChange?: GitlabPluginIssueChange;
  agentKind: 'claude-code' | 'codex' | 'pi';
  modelAgentKind?: 'claude-code' | 'codex' | 'pi';
  /**
   * 选中的插件引擎(docs/plans/acp-plugin-bridge.md)。和新建任务草稿一样单独保存在内置引擎的选择旁边：
   * 有值时保存为 agentKind / modelAgentKind = 'acp'，内置的 agentKind / model 只是切回内置引擎时的初值。
   * 只用于每次新建任务、在本机运行的自动任务；绑定 / 持续会话 / 脚本 / worktree 都会清掉它。
   */
  pluginEngine?: PluginEngineSelection | null;
  modelAgentDeviceId?: string;
  /**
   * 模型组(模式)id：设了时新建任务按模式选来源(model-groups.md §6.3)，下面的具体模型是选不出来时沿用的。
   * 选任何一个具体模型或插件引擎都会清掉它。
   */
  modelGroup?: string;
  /** The bound task's baseline, independent of the editable model choice. Form-only. */
  boundAgent?: { sessionId: string; agentKind: ScheduleFormState['agentKind'] };
  model: string;
  /**
   * 显式选定的来源(供应商)id。'' = 跟随该 agent 原生默认来源（no-break，与未升级
   * 行为一致）；非空才把任务钉在该来源（如 'anthropic' 订阅档）。UI 显示时用
   * `form.providerId || nativeDefaultSourceId(agentKind)` 算出当前高亮的来源。
   */
  providerId: string;
  /**
   * 每次新建任务时 Agent 在哪台电脑运行(同账号另一台电脑或分享来的供应商);'' / 缺省 = 本机。
   * 与 providerId 成对:来源属于那台电脑的目录。绑定已有任务时运行位置跟随任务,不保存。
   */
  agentDeviceId?: string;
  effort: EffortValue | '';
  /** Codex Fast 模式开关。仅 Codex 有意义;切到 Claude / 不支持 fast 的模型时自动清为 false。 */
  fastMode: boolean | 'ultrafast';
  workspaceKind: ScheduleWorkspaceKind;
  workingDir: string;
  useWorktree: boolean;
  /** 非空 → heartbeat 模式;'__pending__' = bound 态已选中但还没挑会话的占位 */
  targetSessionId: string;
  /**
   * 持续会话:true → runner 首次 fire 完把新建 sessionId 回写 targetSessionId,
   * 后续每次 fire 都在同一 session 中接着跑;归档后恢复原任务，删除/丢失后重建续绑。
   * RunMode 三态中它是 persistent 与 bound 的判别器(bound 恒为 false)。
   */
  persistentSession: boolean;
  /** 静默运行:true → 成功 run 默认不提醒;AI 主动上报时才按通知渠道提醒。 */
  silentWhenIdle: boolean;
  /** 前置检查脚本开关。false = 未启用,保存时 preRunHook 清空(写 NULL)。 */
  preRunHookEnabled: boolean;
  /** 前置检查脚本命令(经系统 shell 执行;exit 0 放行 / exit 2 跳过本轮)。 */
  preRunHookCommand: string;
  /** 前置检查超时(秒,文本输入,无 UI 入口)。空/非法 → 不限时。 */
  preRunHookTimeoutSec: string;
  /** 前置检查用脚本还是插件(仅 preRunHookEnabled 时有意义)。 */
  preRunSource: 'script' | 'plugin';
  /** 打开时脚本与插件都已配置(Agent 设的)：界面显示插件，保存时脚本原样保留。 */
  preRunKeepScript?: boolean;
  /** 插件前置检查选定的插件实例 id;空 = 还没选。 */
  primaryHostKey?: string;
  preRunPluginId: string;
  /** 插件没回应、出错或不可用时的处理。 */
  preRunPluginOnFailure: PreRunPluginFailureAction;
  notifyDesktop: boolean;
  notifyFeishu: boolean;
  notifyWecomGroup?: boolean;
  /** 显式配置的 Cindy 群聊投递目标；null 表示关闭/清除，undefined 表示表单未触碰。 */
  groupDelivery?: ScheduleGroupDelivery | null;
  /**
   * 运行形态。缺省按单次处理（老表单状态与测试字面量不必补）。
   * 持续运行只能配脚本执行方式：它没有「一轮对话结束」这个生命周期锚点。
   */
  lifecycle?: 'oneshot' | 'resident';
  /** 持续运行心跳间隔（秒，文本输入）。空 → 不下发，按引擎默认值。 */
  residentHeartbeatSec?: string;
  /** 持续运行心跳超时（秒，文本输入）。必须 ≥ 心跳间隔；空 → 按引擎默认值。 */
  residentHeartbeatTimeoutSec?: string;
  /**
   * 打开编辑时已有的完整常驻配置。界面只暴露两项，其余项（启动超时、停止宽限、
   * 重启上限、熔断冷却、内存上限）原样带回，避免保存一次就把 API 设过的值抹回默认。
   */
  residentConfigBase?: ScheduleResidentConfig;
}

/** bound 态"已选绑定但尚未挑会话"的占位 id;validate 用 selectThread 拦截。 */
export const PENDING_SESSION_ID = '__pending__';

/** "运行会话"三态。 */
export type RunMode = 'fresh' | 'persistent' | 'bound';

/**
 * Agent-mode bound schedules may only be persisted after the selected session
 * has resolved as available and active. Archived sessions remain openable, so
 * their reference state is still `available`, but the runner cannot use them as
 * ordinary heartbeat targets. Script bindings are lifecycle owners: editing them remains allowed,
 * and the runner pauses unavailable owners before executing hooks or scripts.
 */
export function canSubmitSessionBinding(
  executionMode: ScheduleFormState['executionMode'],
  runMode: RunMode,
  reference: SessionReference | undefined,
): boolean {
  return executionMode === 'script'
    || runMode !== 'bound'
    || (reference?.state === 'available' && reference.status !== 'archived');
}

/** targetSessionId 是真实会话 id(非空且非占位)。 */
export function hasRealBinding(form: Pick<ScheduleFormState, 'targetSessionId'>): boolean {
  const tgt = form.targetSessionId.trim();
  return !!tgt && tgt !== PENDING_SESSION_ID;
}

/**
 * A bound schedule follows its session route when model and provider are both
 * inherited. Effort is an independent runtime override and must not alter the
 * generation route predicate.
 */
export function isFollowingSessionSelection(input: {
  followSession?: boolean;
  model: string;
  providerId: string;
  effort: string;
}): boolean {
  return Boolean(
    input.followSession &&
      !input.model.trim() &&
      !input.providerId.trim() &&
      !input.effort.trim(),
  );
}

/**
 * 前置脚本生成是否应沿用绑定会话的模型。
 *
 * model 是绑定任务的继承维度；provider/effort 可以独立覆盖，不能因为这两个
 * 覆盖值存在就把空 model 当成“没有可生成的模型”。
 */
export function usesBoundSessionGenerationModel(
  form: Pick<ScheduleFormState, 'persistentSession' | 'targetSessionId' | 'model'>,
): boolean {
  return deriveRunMode(form) === 'bound'
    && hasRealBinding(form)
    && !form.model.trim();
}

/** bound 任务生成前置脚本时，是否需要 main 用会话路由补齐缺省维度。 */
export function needsBoundSessionGenerationRouteResolution(
  form: Pick<
    ScheduleFormState,
    'persistentSession' | 'targetSessionId' | 'providerId' | 'model'
  >,
): boolean {
  return deriveRunMode(form) === 'bound'
    && hasRealBinding(form)
    && (!form.model.trim() || !form.providerId.trim());
}

/** 前置脚本生成沿用绑定会话的完整模型/来源路由(努力强度是独立覆盖)。 */
export function shouldFollowBoundSessionGenerationRoute(
  form: Pick<
    ScheduleFormState,
    'persistentSession' | 'targetSessionId' | 'providerId' | 'model' | 'effort'
  >,
): boolean {
  return needsBoundSessionGenerationRouteResolution(form)
    && usesBoundSessionGenerationModel(form)
    && !form.providerId.trim();
}

/** 绑定任务 model 为空时，运行模型仍来自绑定会话；provider/effort 可独立覆盖。 */
export function usesBoundSessionModel(input: {
  followSession?: boolean;
  model: string;
}): boolean {
  return Boolean(input.followSession && !input.model.trim());
}

/**
 * 从 form 派生当前 RunMode。persistentSession flag 是 persistent 与 bound 的
 * 唯一判别器:B 已绑(runner 回写)是 persistentSession=true + targetSessionId 真实 id,
 * C 手绑(MCP / picker)是 persistentSession=false + targetSessionId 非空。
 */
export function deriveRunMode(
  form: Pick<ScheduleFormState, 'persistentSession' | 'targetSessionId'>,
): RunMode {
  if (form.persistentSession) return 'persistent';
  if (form.targetSessionId.trim()) return 'bound';
  return 'fresh';
}

/**
 * "上一次真实绑定"的完整快照。只记 id 不够:切到 fresh 后,空 model 回填
 * effect 会把"跟随会话"(model='')填成显式默认模型,切回绑定态若只还原 id,
 * 保存就会把默认模型 patch 给任务、下次 fire setModel 反向改掉绑定会话的
 * 模型(PR #103 review 发现的逃逸路径)。所以离开绑定态时连 model/effort/
 * fastMode/agentKind 一起快照,还原时整组恢复。
 */
export interface RememberedBinding {
  targetSessionId: string;
  model: string;
  providerId: string;
  agentDeviceId?: string;
  effort: EffortValue | '';
  fastMode: boolean | 'ultrafast';
  agentKind: ScheduleFormState['agentKind'];
  modelAgentKind?: ScheduleFormState['modelAgentKind'];
  modelAgentDeviceId?: string;
  pluginEngine?: PluginEngineSelection | null;
  boundAgent?: ScheduleFormState['boundAgent'];
}

/** 从 form 提取绑定快照;无真实绑定返回 null。 */
export function captureBinding(form: ScheduleFormState): RememberedBinding | null {
  if (!hasRealBinding(form)) return null;
  return {
    targetSessionId: form.targetSessionId,
    model: form.model,
    providerId: form.providerId,
    agentDeviceId: form.agentDeviceId,
    effort: form.effort,
    fastMode: form.fastMode,
    agentKind: form.agentKind,
    modelAgentKind: form.modelAgentKind,
    modelAgentDeviceId: form.modelAgentDeviceId,
    pluginEngine: form.pluginEngine ?? null,
    boundAgent: form.boundAgent,
  };
}

/**
 * 切换 RunMode 的状态转换(纯函数)。
 *
 * 切换是**非破坏性**的:表单里的绑定只有保存才真正生效/丢失。
 *   fresh      → persistentSession=false + targetSessionId 清空(form 值清掉,
 *                但调用方 hook 会把真实绑定快照进 remembered,切回来可还原)
 *   persistent → persistentSession=true;现有真实绑定保留,没有则整组还原
 *                remembered(没有 remembered = 空,等 runner 首次 fire 回写)
 *   bound      → persistentSession=false;现有真实绑定保留,没有则整组还原
 *                remembered,再没有才置占位
 *
 * @param remembered hook 层维护的"上一次真实绑定"快照,用于 fresh/persistent
 *   ↔ bound 来回切换不丢绑定(含 model/effort 等关联字段,见 RememberedBinding)。
 */
export function applyRunMode(
  form: ScheduleFormState,
  mode: RunMode,
  remembered: RememberedBinding | null = null,
): ScheduleFormState {
  // 还原 remembered 时整组恢复,杜绝"id 还原了但 model 已被回填成显式值"的撕裂态
  const restored = (f: ScheduleFormState): ScheduleFormState =>
    remembered
      ? {
          ...f,
          targetSessionId: remembered.targetSessionId,
          model: remembered.model,
          providerId: remembered.providerId,
          agentDeviceId: remembered.agentDeviceId,
          effort: remembered.effort,
          fastMode: remembered.fastMode,
          agentKind: remembered.agentKind,
          modelAgentKind: remembered.modelAgentKind,
          modelAgentDeviceId: remembered.modelAgentDeviceId,
          ...(remembered.pluginEngine !== undefined ? { pluginEngine: remembered.pluginEngine } : {}),
          boundAgent: remembered.boundAgent,
        }
      : f;

  let next: ScheduleFormState;
  switch (mode) {
    case 'fresh':
      next = { ...form, persistentSession: false, targetSessionId: '' };
      break;
    case 'persistent':
      next = hasRealBinding(form)
        ? { ...form, persistentSession: true }
        : restored({ ...form, persistentSession: true, targetSessionId: '' });
      break;
    case 'bound':
      next = hasRealBinding(form)
        ? { ...form, persistentSession: false }
        : remembered
          ? restored({ ...form, persistentSession: false })
          : { ...form, persistentSession: false, targetSessionId: PENDING_SESSION_ID };
      break;
  }
  // 无字段变化时返回原引用,避免 React 无谓重渲染
  const unchanged = (Object.keys(next) as Array<keyof ScheduleFormState>).every(
    (k) => next[k] === form[k],
  );
  return unchanged ? form : next;
}

/** renderer Session.agentKind('cc'|'codex')→ schedule agentKind 映射。 */
export function sessionAgentKindToScheduleAgentKind(
  kind: 'cc' | 'codex' | 'pi',
): ScheduleFormState['agentKind'] {
  if (kind === 'codex') return 'codex';
  if (kind === 'pi') return 'pi';
  return 'claude-code';
}

interface TemplateAgentDefaults {
  /** 目标 agent 在给定来源内的默认模型及与之成对的来源(null = 跟随原生默认)。 */
  getDefaultRoute: (
    agentKind: ScheduleFormState['agentKind'],
    preferredProviderId?: string | null,
  ) => { model: string; providerId: string | null };
  getAgentPrefs: (
    agentKind: ScheduleFormState['agentKind'],
  ) => Pick<ScheduleFormState, 'providerId' | 'effort' | 'fastMode'>;
}

export function resolveTemplateAgentFields(
  form: ScheduleFormState,
  template: Pick<ScheduleTemplate, 'agentKind' | 'model' | 'providerId' | 'effort' | 'fastMode'>,
  defaults: TemplateAgentDefaults,
): Pick<ScheduleFormState, 'agentKind' | 'model' | 'providerId' | 'effort' | 'fastMode' | 'modelAgentDeviceId'> {
  const agentKind = template.agentKind ?? form.agentKind;
  const agentChanged = agentKind !== form.agentKind;
  const templateModel = typeof template.model === 'string' ? template.model.trim() : '';
  const templateProviderId = typeof template.providerId === 'string' ? template.providerId.trim() : undefined;
  const selectsLocalRoute = agentChanged || !!templateModel || templateProviderId !== undefined;
  // Retaining a route also retains its location. An explicit local template must
  // resolve missing fields from local defaults, never from the previous share.
  const useLocalDefaults = agentChanged || (!!(form.modelAgentDeviceId ?? form.agentDeviceId) && selectsLocalRoute);
  const agentPrefs = useLocalDefaults ? defaults.getAgentPrefs(agentKind) : null;
  const templateEffort = template.effort && isEffortValue(template.effort) ? template.effort : undefined;
  // 模板没给模型、切换引擎或回到本机时用本机默认路由,模型与来源整对应用。
  const defaultRoute =
    useLocalDefaults && !templateModel
      ? defaults.getDefaultRoute(agentKind, templateProviderId ?? (agentPrefs?.providerId || null))
      : null;

  return {
    agentKind,
    modelAgentDeviceId: selectsLocalRoute ? '' : form.modelAgentDeviceId,
    model: templateModel || (useLocalDefaults ? (defaultRoute?.model ?? '') : form.model),
    providerId:
      templateProviderId ??
      (useLocalDefaults
        ? defaultRoute
          ? (defaultRoute.providerId ?? '')
          : (agentPrefs?.providerId ?? '')
        : form.providerId),
    effort: templateEffort ?? (useLocalDefaults ? (agentPrefs?.effort ?? '') : form.effort),
    fastMode: template.fastMode ?? (useLocalDefaults ? (agentPrefs?.fastMode ?? false) : form.fastMode),
  };
}

/**
 * 表单 → CreateScheduleInput。
 *
 * Heartbeat 分支(targetSessionId 非空)的 key 语义:
 *   - workingDir 不带、useWorktree 强制 false(runner 从 SessionMeta 取,传了也被忽略)
 *   - model / effort **恒带 key**(空值为 undefined):update patch 走
 *     schedulePatchToRow 的 hasKey 判定,key 在且值 undefined → 写 NULL,
 *     这是"跟随会话"(清掉显式模型)能落库的唯一通道。
 *     ⚠️ 依赖 IPC 链路对 undefined-valued own key 的保真(structured clone +
 *     engine spread),链路中间不许加 JSON 序列化,否则清列静默失效。
 *   - 显式 model 优先于 session meta,且下次 fire runner 会 setModel 推给绑定会话。
 * 非 heartbeat 分支保持历史行为:model/effort 空值省略 key(GUI 路径 model 永远非空)。
 */
/**
 * 用户选中/拖入的脚本文件 → preRunHook 调用命令(纯函数,规则 9:映射全在代码里)。
 *   - 解释器按扩展名判定:js/mjs/cjs→node;py→python(win)/python3(其它);
 *     sh→bash;ps1→powershell -File;bat/cmd/exe→直接执行;其它→直接执行
 *     (POSIX 依赖 shebang/可执行位,Windows 依赖扩展名关联)。
 *   - 文件在任务工作目录之下 → 相对路径(正斜杠,随项目走;Windows 大小写不敏感比较);
 *     否则绝对路径。含空格或绝对路径一律加引号。
 * 与 main 侧 hook-script-generator.buildHookCommand 的路径口径一致。
 */
export function buildHookCommandForScriptFile(
  filePath: string,
  opts: { workingDir?: string; platform: string },
): string {
  const win = opts.platform === 'win32';
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const file = norm(filePath.trim());
  let ref = file;
  const wd = opts.workingDir?.trim() ? norm(opts.workingDir) : '';
  if (wd) {
    const fileCmp = win ? file.toLowerCase() : file;
    const wdCmp = win ? wd.toLowerCase() : wd;
    if (fileCmp.startsWith(`${wdCmp}/`)) ref = file.slice(wd.length + 1);
  }
  const isRelative = ref !== file || (!/^[a-zA-Z]:\//.test(ref) && !ref.startsWith('/'));
  // 命令经 shell:true 执行,只有"纯安全字符"的相对路径才免包裹;其余必须做
  // **平台 shell 转义**(双引号不是转义:POSIX 双引号内 $()/`` /$var/\ 照样展开):
  //   - POSIX  → 单引号包裹(单引号内无任何解释),内嵌单引号按 '\'' 拼接;
  //   - Windows → 双引号包裹(文件名不允许含 "),cmd 引号内 & ( ) ^ 均为字面量;
  //     `%VAR%` 命中已存在环境变量时的展开是 cmd 关不掉的边缘,接受。
  // Windows 反斜杠是路径分隔符属安全字符,POSIX 反斜杠是转义符必须包裹。
  const safeRe = win ? /^[A-Za-z0-9_\-.\\/]+$/ : /^[A-Za-z0-9_\-./]+$/;
  const quote = (p: string): string => {
    if (isRelative && safeRe.test(p)) return p;
    return win ? `"${p}"` : `'${p.replace(/'/g, `'\\''`)}'`;
  };
  const ext = /\.([a-zA-Z0-9]+)$/.exec(ref)?.[1]?.toLowerCase() ?? '';
  switch (ext) {
    case 'js':
    case 'mjs':
    case 'cjs':
      // 路径作为解释器的**参数**,正斜杠双平台都安全
      return `node ${quote(ref)}`;
    case 'py':
      // macOS 无裸 `python`(仅 python3);Windows 官方安装器装的是 `python`
      return `${win ? 'python' : 'python3'} ${quote(ref)}`;
    case 'sh':
      // Windows 下依赖 git-bash 在 PATH;缺失时执行器会阻止本轮并展示错误
      return `bash ${quote(ref)}`;
    case 'ps1':
      // Windows 内置 powershell;macOS/Linux 只有 PowerShell Core(pwsh)
      return `${win ? 'powershell' : 'pwsh'} -ExecutionPolicy Bypass -File ${quote(ref)}`;
    default: {
      // bat / cmd / exe / 无扩展名等:路径就是**命令本身**。cmd.exe 对命令位置的
      // 正斜杠不可靠(参数位置才安全),Windows 必须回写反斜杠。
      const direct = win ? ref.replace(/\//g, '\\') : ref;
      return quote(direct);
    }
  }
}

/** 秒文本 → 毫秒;空 / 非法 / ≤0 → undefined(不限时)。 */
export function parsePreRunHookTimeoutMs(sec: string): number | undefined {
  const n = Number(sec.trim());
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n * 1000);
}

/**
 * 复制任务 / 复用到其他设备时的表单清洗：
 * - 永远解绑 `targetSessionId`（副本不得抢占原任务会话）并写入新名称；
 * - 当目标设备与原设备不同（`crossDevice=true`）时，额外清空强绑原机上下文的字段
 *   （目录、worktree、模型路线、插件钩子与插件事件源），避免离线缓存或跨机复制串机误提交。
 */
export function sanitizeDuplicateFormValues(
  base: ScheduleFormState,
  copyName: string,
  crossDevice: boolean,
): Partial<ScheduleFormState> {
  if (!crossDevice) {
    return {
      ...base,
      name: copyName,
      targetSessionId: '',
    };
  }
  const disablePluginWebhook =
    base.webhookPreset === 'plugin' || base.webhookPreset === 'gitlab-plugin';
  return {
    ...base,
    name: copyName,
    targetSessionId: '',
    workingDir: '',
    useWorktree: false,
    model: '',
    providerId: '',
    effort: '',
    modelAgentKind: undefined,
    agentDeviceId: '',
    modelAgentDeviceId: undefined,
    modelGroup: undefined,
    preRunPluginId: '',
    ...(disablePluginWebhook ? { webhookEnabled: false } : {}),
  };
}

export function buildPreRunHook(
  form: Pick<ScheduleFormState, 'preRunHookEnabled' | 'preRunHookCommand' | 'preRunHookTimeoutSec'>
    & Partial<Pick<ScheduleFormState, 'preRunSource' | 'preRunKeepScript'>>,
): CreateScheduleInput['preRunHook'] {
  const command = form.preRunHookCommand.trim();
  if (!form.preRunHookEnabled || !command) return undefined;
  if (form.preRunSource === 'plugin' && !form.preRunKeepScript) return undefined;
  // 显式填写的超时原样落库;空 / 非法 → undefined = 不限时(与 main 侧
  // resolvePreRunHookTimeoutMs 语义一致)。不再对任何值做"等于默认就不落库"
  // 的过滤——默认超时已移除,undefined 的含义是不限时而非跟随默认。
  return {
    command,
    timeoutMs: parsePreRunHookTimeoutMs(form.preRunHookTimeoutSec),
  };
}


/** 插件前置检查;null = 清除(脚本来源、未启用或还没选插件)。 */
export function buildPreRunPlugin(
  form: Pick<ScheduleFormState, 'preRunHookEnabled' | 'preRunSource' | 'preRunPluginId' | 'preRunPluginOnFailure'>,
): CreateScheduleInput['preRunPlugin'] {
  const pluginId = form.preRunPluginId.trim();
  if (!form.preRunHookEnabled || form.preRunSource !== 'plugin' || !pluginId) return null;
  return { pluginId, onFailure: form.preRunPluginOnFailure };
}

export function buildScriptConfig(
  form: Pick<ScheduleFormState, 'executionMode' | 'scriptCommand' | 'scriptTimeoutSec' | 'scriptCapabilities'>,
): CreateScheduleInput['scriptConfig'] {
  if (form.executionMode !== 'script' || !form.scriptCommand?.trim()) return undefined;
  const timeoutMs = parseScriptTimeoutMs(form.scriptTimeoutSec ?? '');
  return {
    command: form.scriptCommand.trim(),
    capabilities: [...new Set(form.scriptCapabilities ?? [])],
    ...(timeoutMs ? { timeoutMs } : {}),
  };
}

export function parseScriptTimeoutMs(sec: string): number | undefined {
  const n = Number(sec.trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n * 1000) : undefined;
}

/** 持续运行的心跳阈值:只收用户显式填写的那几项,空 → 不下发(引擎取默认值)。 */
export function buildResidentConfig(
  form: Pick<
    ScheduleFormState,
    'lifecycle' | 'residentHeartbeatSec' | 'residentHeartbeatTimeoutSec' | 'residentConfigBase'
  >,
): CreateScheduleInput['residentConfig'] {
  if (form.lifecycle !== 'resident') return undefined;
  const heartbeatIntervalMs = parseScriptTimeoutMs(form.residentHeartbeatSec ?? '');
  const heartbeatTimeoutMs = parseScriptTimeoutMs(form.residentHeartbeatTimeoutSec ?? '');
  // 从已有配置出发：界面只改两项，其余（启动超时、停止宽限、重启上限、
  // 熔断冷却、内存上限）必须原样带回，否则保存一次就把其他入口设的值抹回默认。
  // 这两个可编辑字段必须先摘掉再按输入重建：清空输入表示恢复引擎默认值，
  // 若只做条件覆盖，旧值会继续被保存，界面看起来「清不掉」。
  const { heartbeatIntervalMs: _ignoredInterval, heartbeatTimeoutMs: _ignoredTimeout, ...base } =
    form.residentConfigBase ?? {};
  return {
    ...base,
    ...(heartbeatIntervalMs ? { heartbeatIntervalMs } : {}),
    ...(heartbeatTimeoutMs ? { heartbeatTimeoutMs } : {}),
  };
}

/** Preserve a binding's baseline when saving; unbound tasks use the selected Harness. */
/**
 * 已保存的自动任务 → 表单的引擎字段。插件引擎任务('acp')放进 pluginEngine，内置引擎的字段回到默认
 * (切回内置引擎时由表单的默认模型回填)；其余与旧版一致。
 */
export function scheduleEngineFormFields(
  s: Schedule,
): Pick<ScheduleFormState, 'agentKind' | 'modelAgentKind' | 'boundAgent' | 'model' | 'providerId' | 'pluginEngine'> {
  if (s.modelAgentKind === 'acp' || ((!s.targetSessionId || s.persistentSession) && s.agentKind === 'acp')) {
    const deviceId = (s.modelAgentDeviceId ?? (!s.targetSessionId || s.persistentSession ? s.agentDeviceId : undefined))?.trim() || undefined;
    return {
      agentKind: 'claude-code',
      modelAgentKind: undefined,
      boundAgent: s.targetSessionId
        ? { sessionId: s.targetSessionId, agentKind: s.agentKind === 'acp' ? 'claude-code' : s.agentKind }
        : undefined,
      model: '',
      providerId: '',
      pluginEngine: {
        providerId: s.providerId ?? '',
        modelId: s.model?.trim() || PLUGIN_ENGINE_DEFAULT_MODEL,
        ...(deviceId ? { deviceId } : {}),
        ...(isPluginEngineEffort(s.effort) ? { effort: s.effort } : {}),
      },
    };
  }
  const normalizedAgentKind = s.agentKind === 'acp' ? 'claude-code' : s.agentKind;
  return {
    agentKind: s.modelAgentKind ?? normalizedAgentKind,
    modelAgentKind: s.modelAgentKind,
    boundAgent: s.targetSessionId ? { sessionId: s.targetSessionId, agentKind: normalizedAgentKind } : undefined,
    model: s.model ?? '',
    providerId: s.providerId ?? '',
    pluginEngine: null,
  };
}

export function scheduleAgentKindForForm(form: ScheduleFormState): ScheduleFormState['agentKind'] {
  return form.executionMode !== 'script' && hasRealBinding(form) &&
    form.boundAgent?.sessionId === form.targetSessionId.trim()
    ? form.boundAgent.agentKind : form.agentKind;
}

/** 编辑已有任务时，从它的发送方得到表单初值。 */
export function webhookSourceFormFields(
  source: ScheduleWebhookSource | undefined,
  events?: readonly string[],
): Pick<ScheduleFormState, 'webhookPreset' | 'webhookSigned' | 'webhookFormat' | 'webhookRepositories' | 'webhookPluginSources'
  | 'githubItem' | 'githubItemRepository' | 'githubItemNumber' | 'issueChange'
  | 'gitlabItem' | 'gitlabItemHost' | 'gitlabItemProject' | 'gitlabItemNumber' | 'gitlabItemKind' | 'gitlabIssueChange'
  | 'gitlabPluginId' | 'gitlabPluginProject' | 'gitlabPluginEvents' | 'gitlabPluginIssueChange' | 'prChange'> {
  if (source?.preset === 'github-app' && source.number !== undefined) {
    const repository = source.repositories[0] ?? '';
    const change = issueChangeFromEvents(events);
    return { webhookPreset: 'github-app', webhookRepositories: repository, webhookSigned: true, webhookFormat: '',
      githubItem: githubItemUrl({ repository, number: source.number }, 'issue'), githubItemRepository: repository,
      githubItemNumber: source.number, ...(change ? { issueChange: change } : {}) };
  }
  if (source?.preset === 'plugin') {
    // Saved from「通过 GitLab 插件」: reopen it as GitLab; any other combination stays a plain plugin source.
    const gitlab = gitlabPluginScopeFromSource(source.sources);
    const mrChange = gitlab?.mr !== undefined ? gitlabPluginMrChangeFromEvents(gitlab.events) : null;
    const issueChange = gitlab?.issue !== undefined ? gitlabPluginIssueChangeFromEvents(gitlab.events) : null;
    if (gitlab && (gitlab.mr !== undefined ? Boolean(mrChange) : gitlab.issue === undefined || Boolean(issueChange))) {
      const project = gitlab.host ? `https://${gitlab.host}/${gitlab.project}` : gitlab.project;
      return {
        webhookPreset: 'gitlab-plugin', webhookPluginSources: source.sources.map((item) => ({ ...item })),
        webhookSigned: true, webhookFormat: '', gitlabPluginId: gitlab.plugin,
        ...(gitlab.mr !== undefined
          ? { gitlabItem: gitlab.host ? `${project}/-/merge_requests/${gitlab.mr}` : `${gitlab.project}!${gitlab.mr}`,
            ...(gitlab.host ? { gitlabItemHost: gitlab.host } : {}), gitlabItemProject: gitlab.project,
            gitlabItemNumber: gitlab.mr, gitlabItemKind: 'mr' as const, prChange: mrChange! }
          : gitlab.issue !== undefined
            ? { gitlabItem: gitlab.host ? `${project}/-/issues/${gitlab.issue}` : `${gitlab.project}#${gitlab.issue}`,
              ...(gitlab.host ? { gitlabItemHost: gitlab.host } : {}), gitlabItemProject: gitlab.project,
              gitlabItemNumber: gitlab.issue, gitlabItemKind: 'issue' as const, gitlabPluginIssueChange: issueChange! }
            : { gitlabPluginProject: project, gitlabPluginEvents: gitlab.events }),
      };
    }
    return { webhookPreset: 'plugin', webhookPluginSources: source.sources.map((item) => ({ ...item })), webhookSigned: true, webhookFormat: '' };
  }
  if (source?.preset === 'github-app') {
    return { webhookPreset: 'github-app', webhookRepositories: source.repositories.join('\n'), webhookSigned: true, webhookFormat: '' };
  }
  if (source?.preset === 'custom') {
    return { webhookPreset: 'custom', webhookSigned: true, webhookFormat: JSON.stringify(source.format, null, 2) };
  }
  const item = source && 'number' in source && source.number !== undefined && source.repository
    ? { repository: source.repository, number: source.number } : null;
  const gitlabChange = item ? gitlabIssueChangeFromEvents(events) : null;
  return {
    webhookPreset: source?.preset ?? DEFAULT_SCHEDULE_WEBHOOK_PRESET,
    webhookSigned: !(source && 'signed' in source && source.signed === false),
    webhookFormat: '',
    // A specific GitLab issue: an address-based GitLab sender narrowed to one project and number.
    ...(item ? { gitlabItem: `${item.repository}#${item.number}`, gitlabItemProject: item.repository,
      gitlabItemNumber: item.number, gitlabItemKind: 'issue' as const,
      ...(gitlabChange ? { gitlabIssueChange: gitlabChange } : {}) } : {}),
  };
}

/** 自定义格式的 JSON 文本；不合法时返回 null。 */
export function parseWebhookFormatText(text: string | undefined): ScheduleWebhookSource | null {
  let value: unknown;
  try {
    value = JSON.parse(text ?? '');
  } catch {
    return null;
  }
  const format = parseWebhookFormat(value);
  return format ? { preset: 'custom', format } : null;
}

/**
 * 保存时提交的发送方。本机认不出的预设（来自更新的版本）不提交，由引擎沿用原值，
 * 否则会被当成 GitHub 覆盖掉。
 */
function webhookSourceInput(form: ScheduleFormState): { source?: ScheduleWebhookSource } {
  const preset = form.webhookPreset;
  if (preset === undefined) return {};
  if (preset === 'github-app' && form.githubItemNumber !== undefined && form.githubItemRepository) {
    return { source: { preset, repositories: [form.githubItemRepository], number: form.githubItemNumber } };
  }
  if (preset === 'github-app') return { source: { preset, repositories: parseGithubRepositories(form.webhookRepositories) } };
  if (preset === 'plugin') {
    // A condition row whose value was left empty is not a condition yet.
    const sources = (form.webhookPluginSources ?? []).map((source) => {
      const filters = source.filters?.filter((filter) => filter.value.trim() !== '');
      return { plugin: source.plugin, ...(source.events ? { events: source.events } : {}), ...(filters?.length ? { filters } : {}) };
    });
    return { source: { preset, sources } };
  }
  if (preset === 'gitlab-plugin') {
    // GitLab through the GitLab plugin is stored as that plugin's event source with project / MR / issue conditions.
    if (!form.gitlabPluginId) return {};
    if (form.gitlabItemNumber !== undefined && form.gitlabItemProject) {
      if (form.gitlabItemKind === 'mr') {
        return { source: { preset: 'plugin', sources: [gitlabPluginSource({
          plugin: form.gitlabPluginId, ...(form.gitlabItemHost ? { host: form.gitlabItemHost } : {}),
          project: form.gitlabItemProject, mr: form.gitlabItemNumber,
          events: gitlabPluginMrChangeEvents(form.prChange ?? 'any'),
        })] } };
      }
      return { source: { preset: 'plugin', sources: [gitlabPluginSource({
        plugin: form.gitlabPluginId, ...(form.gitlabItemHost ? { host: form.gitlabItemHost } : {}),
        project: form.gitlabItemProject, issue: form.gitlabItemNumber,
        events: gitlabPluginIssueChangeEvents(form.gitlabPluginIssueChange ?? 'any'),
      })] } };
    }
    const project = parseGitlabProjectReference(form.gitlabPluginProject ?? '');
    return project ? { source: { preset: 'plugin', sources: [gitlabPluginSource({
      plugin: form.gitlabPluginId, ...project, events: form.gitlabPluginEvents ?? [],
    })] } } : {};
  }
  if (preset === 'custom') {
    const source = parseWebhookFormatText(form.webhookFormat);
    return source ? { source } : {};
  }
  const known = scheduleWebhookPreset(preset);
  if (!known) return {};
  const base = form.webhookSigned === false ? { preset: known.id, signed: false } : { preset: known.id };
  return form.gitlabItemNumber !== undefined && form.gitlabItemProject
    ? { source: { ...base, repository: form.gitlabItemProject, number: form.gitlabItemNumber } }
    : { source: base };
}

export function parseGithubRepositories(text: string | undefined): string[] {
  return [...new Set((text ?? '').split(/[\s,]+/).filter(Boolean).map(repo => repo.toLowerCase()))];
}

export function validGithubRepositories(text: string | undefined): boolean {
  const repositories = parseGithubRepositories(text);
  return repositories.length > 0 && repositories.length <= 50
    && repositories.every(repo => /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repo));
}

export function buildScheduleInput(form: ScheduleFormState): CreateScheduleInput {
  const isHeartbeat = !!form.targetSessionId.trim();
  const isScript = (form.executionMode ?? 'agent') === 'script';
  const cronExpr = form.cronExpr.trim();
  const base: CreateScheduleInput = {
    name: form.name.trim(),
    prompt: form.prompt,
    executionMode: form.executionMode ?? 'agent',
    scriptConfig: buildScriptConfig(form),
    kind: 'cron',
    cronExpr,
    timezone: form.timezone.trim(),
    expireAt: parseScheduleDeadline(form.deadline ?? '', form.sourceExpireAt),
    recurring: form.recurring,
    manual: form.manual,
    // 恒带 key：编辑 Cron 任务时 undefined 会沿 storage patch 契约清空旧 intervalMs；
    // 相对间隔任务则原样保留权威值，不能从可能陈旧的 cronExpr 重新推导。
    intervalMs: form.intervalMs,
    agentKind: scheduleAgentKindForForm(form),
    modelAgentKind: !isScript ? form.modelAgentKind : undefined,
    modelAgentDeviceId: !isScript && (form.model.trim() || form.modelAgentKind) ? form.modelAgentDeviceId : undefined,
    // 恒带 key：去掉模式时 undefined 沿 patch 契约清空。脚本与插件引擎任务不按模式选。
    modelGroup: !isScript && !form.pluginEngine && form.modelGroup ? form.modelGroup : undefined,
    // 恒带 key:运行位置与模型 / 来源成对,update 时 undefined 清回本机。只有每次新建任务
    // (含持续会话首次与重建)才用它;绑定任务的运行位置跟随任务本身。
    agentDeviceId:
      !isScript && form.model.trim() && (!isHeartbeat || form.persistentSession)
        ? form.agentDeviceId?.trim() || undefined
        : undefined,
    workspaceKind: form.workspaceKind,
    useWorktree: !isScript && form.workspaceKind === 'project' && form.useWorktree,
    persistentSession: !isScript && form.persistentSession,
    silentWhenIdle: !isScript && form.silentWhenIdle,
    targetSessionId: hasRealBinding(form) ? form.targetSessionId.trim() : undefined,
    ...(form.prEnabled === undefined ? {} : { prTrigger: form.prEnabled
      ? { url: form.prUrl?.trim() ?? '', change: form.prChange ?? 'any' } : null }),
    preRunHook: buildPreRunHook(form),
    ...(form.primaryHostKey ? { primaryHostKey: form.primaryHostKey } : {}),
    preRunPlugin: buildPreRunPlugin(form),
    // 表单带这个字段时恒带 key：关闭时 null 清空触发条件，接收地址和密钥一并作废。
    ...(form.webhookEnabled === undefined ? {} : {
      webhookTrigger: form.webhookEnabled
        ? {
            // Plugin sources choose event types per plugin; the engine rejects a top-level filter.
            events: form.webhookPreset === 'plugin' || form.webhookPreset === 'gitlab-plugin'
              ? []
              // A specific Issue saves its condition as event filters; an unknown saved set is kept as is.
              : form.webhookPreset === 'github-app' && form.githubItemNumber !== undefined && form.issueChange
                ? issueChangeEvents(form.issueChange)
                : form.gitlabItemKind !== 'mr' && form.gitlabItemNumber !== undefined && form.gitlabIssueChange
                  ? gitlabIssueChangeEvents(form.gitlabIssueChange)
                  : (form.webhookEvents ?? '').split(',').map((name) => name.trim()).filter(Boolean),
            ...webhookSourceInput(form),
          }
        : null,
    }),
    ...(form.groupDelivery === undefined ? {} : { groupDelivery: form.groupDelivery }),
    // 运行方式：缺省跑完即止。持续运行只在脚本模式下有效；AI 任务表单里
    // 这个轴不可选，切过来也会在这里回退成 oneshot。
    lifecycle: form.lifecycle === 'resident' && isScript ? 'resident' : 'oneshot',
    // 恒带 key：从持续运行改回跑完即止时 null 清掉阈值行，否则旧心跳配置跟着更新落库。
    residentConfig: form.lifecycle === 'resident' && isScript ? buildResidentConfig(form) ?? null : null,
    notify: {
      desktop: form.notifyDesktop,
      feishu: form.notifyFeishu,
      wecomGroup: form.notifyWecomGroup === true,
    },
  };

  if (isScript) {
    base.workspaceKind = 'project';
    base.workingDir = form.workingDir.trim();
    base.useWorktree = false;
    if (base.lifecycle === 'resident') {
      // 持续运行不配前置检查：区域不出现，保存时也不能带着旧的启用标记进去。
      base.preRunHook = undefined;
      base.preRunPlugin = null;
      // 常驻脚本总挂在项目目录上：对话工作区没有 cwd，隔离工作区会随任务结束被回收。
      base.workspaceKind = 'project';
      base.useWorktree = false;
    }
    // Preserve the complete route so host validation rejects the unsupported
    // combination without silently turning a remote provider into a local one.
    if (form.modelAgentDeviceId !== undefined) {
      base.modelAgentDeviceId = form.modelAgentDeviceId;
      base.modelAgentKind = form.modelAgentKind;
      base.model = form.model.trim();
      base.providerId = form.providerId.trim();
      base.effort = form.effort && isEffortValue(form.effort) ? form.effort : undefined;
      base.fastMode = form.fastMode;
    }
    // Preserve installed script gates when editing; hidden controls must not erase them.
    if (form.scriptCapabilities?.includes('sessions.dispatch') && form.modelGroup) {
      base.modelGroup = form.modelGroup;
    }
    return base;
  }

  if (isHeartbeat) {
    base.useWorktree = false;
    if (form.pluginEngine) {
      const pluginDeviceId = form.pluginEngine.deviceId?.trim() || '';
      return {
        ...base,
        agentKind: 'acp',
        modelAgentKind: 'acp',
        model: form.pluginEngine.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
        providerId: form.pluginEngine.providerId,
        effort: form.pluginEngine.effort,
        fastMode: false,
        agentDeviceId: form.persistentSession ? (pluginDeviceId || undefined) : undefined,
        // 绑定任务显式保存插件引擎的位置：'' = 本机(使绑定的远程任务能切回本机)，或远程 deviceId。
        modelAgentDeviceId: pluginDeviceId,
      };
    }
    // Keep the key when following so an update clears a previously saved Fast override.
    base.fastMode = form.modelAgentKind ? form.fastMode : undefined;
    base.model = form.model.trim() || undefined;
    base.providerId = form.providerId.trim() || undefined;
    base.effort = form.effort && isEffortValue(form.effort) ? form.effort : undefined;
    return base;
  }
  if (form.workspaceKind === 'project') base.workingDir = form.workingDir.trim();
  else base.useWorktree = false;
  if (form.model.trim()) base.model = form.model.trim();
  // providerId 是可清除的来源 override：表单选回原生默认来源时值为空，仍须保留 key，
  // 让 update patch 按「key 在 + undefined」把旧 provider_id 清成 NULL。
  base.providerId = form.providerId.trim() || undefined;
  if (form.effort && isEffortValue(form.effort)) base.effort = form.effort;
  // An explicit model choice replaces all its axes, including no effort. Keep
  // the own key so updating an unbound automation clears the previous route's tier.
  else if (form.modelAgentKind && form.model.trim()) base.effort = undefined;
  // fastMode 对 Codex / Pi 都生效(runner.ts:665 明确 claude-code 忽略此字段);只序列化
  // codex 会让用户在 Pi 任务里开的 Fast 被静默丢弃(codex review)。表单侧 Fast 开关已按
  // capability × 模型 supportsFastMode 门控,Pi 只有真支持时才可能为 true。
  if (form.agentKind === 'codex' || form.agentKind === 'pi') base.fastMode = form.fastMode;
  if (form.pluginEngine) {
    // 插件引擎：每次新建任务或持续会话(本机或另一台电脑)；没有 Fast，worktree 与内置引擎相同。
    const pluginDeviceId = form.pluginEngine.deviceId?.trim() || undefined;
    return {
      ...base,
      agentKind: 'acp',
      modelAgentKind: 'acp',
      model: form.pluginEngine.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
      providerId: form.pluginEngine.providerId,
      effort: form.pluginEngine.effort,
      fastMode: false,
      agentDeviceId: pluginDeviceId,
      modelAgentDeviceId: pluginDeviceId,
    };
  }
  return base;
}

/** Clone/demote drops the binding, so freeze the explicitly selected Harness for the new task. */
export function scheduleToUserCreateInput(
  schedule: Schedule,
  overrides: Partial<CreateScheduleInput> = {},
): CreateScheduleInput {
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    kind: schedule.kind,
    cronExpr: schedule.cronExpr,
    timezone: schedule.timezone,
    expireAt: schedule.expireAt,
    recurring: schedule.recurring,
    manual: schedule.manual,
    intervalMs: schedule.intervalMs,
    agentKind: schedule.modelAgentKind ?? schedule.agentKind,
    modelAgentKind: schedule.modelAgentKind,
    modelAgentDeviceId: schedule.modelAgentDeviceId,
    modelGroup: schedule.modelGroup,
    model: schedule.model,
    providerId: schedule.providerId,
    agentDeviceId: schedule.agentDeviceId,
    fastMode: schedule.fastMode,
    effort: schedule.effort,
    workspaceKind: schedule.workspaceKind,
    workingDir: schedule.workingDir,
    useWorktree: schedule.useWorktree,
    persistentSession: schedule.persistentSession,
    notify: schedule.notify,
    ...overrides,
  };
}
