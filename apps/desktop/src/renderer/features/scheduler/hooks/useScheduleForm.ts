/**
 * useScheduleForm — Form state machine（new / edit 共用）
 * ---------------------------------------------------------------------------
 * 字段直接对应 CreateScheduleInput；新建用空白 default，编辑用现有 Schedule 回填。
 *
 * Heartbeat 模式（targetSessionId 非空）下 workingDir/useWorktree 两字段 runner 会忽略
 *（绑定 session 的 workDir 是权威），submit 时不发送；model/effort 则照常发送 ——
 * runner 在 heartbeat fire 时 schedule.model 优先于 session meta（用户改了要生效）。
 */

import { useCallback, useRef, useState } from 'react';
import { formatScheduleDeadline, parseScheduleDeadline } from '@cindy/maker-shared/schedule-form';
import {
  resolveResidentConfig,
  type CreateScheduleInput,
  type Schedule,
  type ScheduleTemplate,
  type ScheduleWorkspaceKind,
} from '@cindy/maker-scheduler';
import { effectiveSourceIdForModel, type ProviderView } from '@cindy/model-providers';
import { getDraft, getPersistedVendorModel } from '@/state/newMakerDraft';
import { isModelEnabled } from '@/state/modelVisibilityPrefs';
import { resolveNewTaskDefaultRoute } from '@/lib/draftModelCalibration';
import { GHOST_CONTROL_POINTS } from '../../../../shared/ghost';
import type { Session } from '@/lib/ccAgent.types';
import type { PluginEngineSelection } from '@/lib/pluginEngineSelection';
import {
  EFFORT_VALUES,
  isEffortValue,
  applyRunMode,
  buildScheduleInput,
  captureBinding,
  parseScriptTimeoutMs,
  scheduleEngineFormFields,
  sessionAgentKindToScheduleAgentKind,
  PENDING_SESSION_ID,
  resolveTemplateAgentFields,
} from '../lib/scheduleFormLogic';
import type { ScheduleFormState, RunMode, RememberedBinding } from '../lib/scheduleFormLogic';
import { parseWebhookFormatText, webhookSourceFormFields, validGithubRepositories } from '../lib/scheduleFormLogic';

// 类型与 effort 白名单已迁入 lib/scheduleFormLogic(纯函数层,node 环境可测);
// 原处 re-export 保持既有 import 路径不变(ScheduleChips / projectAutomationConfig 等)。
export { EFFORT_VALUES, isEffortValue } from '../lib/scheduleFormLogic';
export type { EffortValue, ScheduleFormState, RunMode } from '../lib/scheduleFormLogic';
export { deriveRunMode, hasRealBinding, PENDING_SESSION_ID } from '../lib/scheduleFormLogic';

import { isGithubPrTriggerUrl, isGitlabMrTriggerUrl, normalizePrTrigger, schedulePrTriggers } from '@cindy/maker-scheduler/pr-trigger';
import { parseGitlabItemReference, parseGitlabProjectReference } from '@cindy/maker-scheduler/github-item';

function prFields(schedule: Schedule): Partial<ScheduleFormState> {
  if (schedule.webhookTrigger && schedule.prTrigger === undefined) return {};
  const rules = schedulePrTriggers(schedule);
  if (rules.length !== 1) return schedule.prTrigger === null ? { prEnabled: false } : {};
  const url = rules[0]!.url;
  const gitlab = isGithubPrTriggerUrl(url) ? null : parseGitlabItemReference(url);
  return { prEnabled: true, prUrl: url, prChange: rules[0]!.change,
    ...(gitlab
      ? { gitlabItem: url, gitlabItemHost: gitlab.host, gitlabItemProject: gitlab.project, gitlabItemNumber: gitlab.number, gitlabItemKind: 'mr' as const }
      : { githubItem: url, githubItemRepository: url.split('/').slice(3, 5).join('/') }) };
}

const DEFAULT_FORM: ScheduleFormState = {
  name: '',
  prompt: '',
  executionMode: 'agent',
  lifecycle: 'oneshot',
  residentHeartbeatSec: '',
  residentHeartbeatTimeoutSec: '',
  scriptCommand: '',
  scriptTimeoutSec: '',
  scriptCapabilities: [],
  cronExpr: '0 9 * * *',
  intervalMs: undefined,
  timezone: 'Asia/Shanghai',
  recurring: true,
  manual: false,
  webhookEnabled: false,
  webhookEvents: '',
  webhookPreset: 'github-app',
  webhookSigned: true,
  webhookFormat: '',
  agentKind: 'claude-code',
  model: '',
  providerId: '',
  agentDeviceId: '',
  effort: '',
  fastMode: false,
  workspaceKind: 'dialogue',
  workingDir: '',
  useWorktree: false,
  targetSessionId: '',
  persistentSession: false,
  silentWhenIdle: false,
  preRunHookEnabled: false,
  preRunHookCommand: '',
  preRunHookTimeoutSec: '',
  preRunSource: 'script',
  preRunPluginId: '',
  preRunPluginOnFailure: GHOST_CONTROL_POINTS['will-schedule-run'].defaultOnFailure,
  notifyDesktop: true,
  notifyFeishu: false,
  notifyWecomGroup: false,
  groupDelivery: undefined,
};

const SCHEDULE_FORM_PREFS_KEY = 'xdt:scheduleFormPrefs:v1';

type ScheduleAgentPrefs = Pick<ScheduleFormState, 'model' | 'providerId' | 'effort' | 'fastMode'>;

interface ScheduleFormPrefs {
  agentKind: ScheduleFormState['agentKind'];
  workspaceKind: ScheduleWorkspaceKind;
  workingDir: string;
  useWorktree: boolean;
  lastByAgent: Record<ScheduleFormState['agentKind'], ScheduleAgentPrefs>;
}

const EMPTY_AGENT_PREFS: ScheduleAgentPrefs = { model: '', providerId: '', effort: '', fastMode: false };

function defaultScheduleFormPrefs(): ScheduleFormPrefs {
  return {
    agentKind: DEFAULT_FORM.agentKind,
    workspaceKind: DEFAULT_FORM.workspaceKind,
    workingDir: '',
    useWorktree: false,
    lastByAgent: {
      'claude-code': EMPTY_AGENT_PREFS,
      codex: EMPTY_AGENT_PREFS,
      pi: EMPTY_AGENT_PREFS,
    },
  };
}

function loadScheduleFormPrefs(): ScheduleFormPrefs {
  if (typeof window === 'undefined') return defaultScheduleFormPrefs();
  try {
    const raw = window.localStorage.getItem(SCHEDULE_FORM_PREFS_KEY);
    if (!raw) return defaultScheduleFormPrefs();
    const parsed = JSON.parse(raw) as Partial<ScheduleFormPrefs>;
    const agentKind = parsed.agentKind === 'codex' ? 'codex' : parsed.agentKind === 'pi' ? 'pi' : 'claude-code';
    const workingDir = typeof parsed.workingDir === 'string' ? parsed.workingDir : '';
    const workspaceKind = normalizePrefsWorkspaceKind(parsed.workspaceKind, workingDir);
    return {
      agentKind,
      workspaceKind,
      workingDir: workspaceKind === 'project' ? workingDir : '',
      useWorktree: workspaceKind === 'project' && parsed.useWorktree === true,
      lastByAgent: {
        'claude-code': sanitizeAgentPrefs(parsed.lastByAgent?.['claude-code']),
        codex: sanitizeAgentPrefs(parsed.lastByAgent?.codex),
        pi: sanitizeAgentPrefs(parsed.lastByAgent?.pi),
      },
    };
  } catch {
    return defaultScheduleFormPrefs();
  }
}

function normalizePrefsWorkspaceKind(
  raw: unknown,
  workingDir: string,
): ScheduleWorkspaceKind {
  if (raw === 'dialogue') return 'dialogue';
  if (raw === 'project' || workingDir.trim()) return 'project';
  return DEFAULT_FORM.workspaceKind;
}

function sanitizeAgentPrefs(raw: Partial<ScheduleAgentPrefs> | undefined): ScheduleAgentPrefs {
  return {
    model: typeof raw?.model === 'string' ? raw.model : '',
    providerId: typeof raw?.providerId === 'string' ? raw.providerId : '',
    effort: raw?.effort && isEffortValue(raw.effort) ? raw.effort : '',
    fastMode: (raw?.fastMode === 'ultrafast' ? 'ultrafast' : raw?.fastMode === true),
  };
}

function saveScheduleFormPrefs(prefs: ScheduleFormPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SCHEDULE_FORM_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage failures; form state still works for the current dialog.
  }
}

export function getScheduleAgentPrefs(agentKind: ScheduleFormState['agentKind']): ScheduleAgentPrefs {
  return loadScheduleFormPrefs().lastByAgent[agentKind] ?? EMPTY_AGENT_PREFS;
}

/**
 * 新任务的默认模型(及第三级回退时与之成对的来源),三级回退:
 *   1. 上次建自动化任务时选的模型(scheduleFormPrefs,任务维度记忆)
 *   2. 对话上次选择的模型(newMakerDraft 真实持久化值 —— 与新建对话同源,
 *      跟着用户实际在用的模型走)
 *   3. 新建任务默认(shared/draftModelCalibration resolveNewTaskDefaultRoute,与 runner
 *      对空 model 任务的实时解析同源)。不写死型号:供应商清单未到位(`providers` 缺省)
 *      或一个可用来源都没有时返回 '',由表单在清单到位后回填。第三级返回的来源必须与模型
 *      一起落到表单:只存模型会让 runner 把空来源重新解析成原生默认(可能是网关)。
 * 不变量:返回值是原子的 (模型, 来源) 对,调用方整对应用,不拿别处的来源去拼模型。
 * 三级都返回与模型成对的来源(一级取任务记忆的来源,二级取对话草稿记着的来源),
 * 清单未到位且没有记来源时为 null；清单就绪后保留校验命中的可见来源。
 * `preferredProviderId` 是表单 / 模板已定下的来源:
 * 给定时只接受同一来源的一、二级结果,第三级只在该来源内挑,保证模型一定由这个来源提供。
 */
export function getScheduleDefaultRoute(
  agentKind: ScheduleFormState['agentKind'],
  providers?: readonly ProviderView[],
  preferredProviderId?: string | null,
): { model: string; providerId: string | null } {
  // Match the picker before both history validation and fallback. Catalog membership
  // alone includes bridge routes hidden by default and user-disabled display rows.
  const candidates = providers?.map((provider) => ({
    ...provider,
    models: { ...provider.models, [agentKind]: (provider.models[agentKind] ?? [])
      .filter((model) => isModelEnabled(agentKind, provider.id, model)) },
  }));
  const preferred = preferredProviderId?.trim() || null;
  const compatible = (providerId: string | null) => !preferred || providerId === preferred;
  const rememberedRoute = (model: string, providerId: string | null) => {
    if (!model.trim() || !compatible(providerId)) return null;
    if (!candidates) return { model, providerId };
    const sourceId = effectiveSourceIdForModel(candidates, providerId, model, agentKind);
    // Pin the source that passed visibility checks. Returning the remembered null
    // would let downstream resolution use the full catalog and pick a hidden copy.
    // Auto relocation may resolve another source; an explicit template/source
    // constraint still applies to the result, not only to the remembered input.
    return sourceId && compatible(sourceId) ? { model, providerId: sourceId } : null;
  };
  const prefs = getScheduleAgentPrefs(agentKind);
  const scheduleRoute = rememberedRoute(prefs.model, prefs.providerId || null);
  if (scheduleRoute) return scheduleRoute;
  const vendor = agentKind === 'codex' ? 'codex' : agentKind === 'pi' ? 'pi' : 'cc';
  const draft = getDraft();
  const chatLast = getPersistedVendorModel(vendor);
  const chatRoute = rememberedRoute(chatLast, draft.lastByVendor[vendor]?.providerId || null);
  if (chatRoute) return chatRoute;
  if (!candidates) return { model: '', providerId: preferred };
  return (
    resolveNewTaskDefaultRoute({
      providers: candidates,
      agent: agentKind,
      requiredProviderId: preferred,
      draft: {
        model: draft.lastByVendor[vendor]?.model,
        providerId: draft.lastByVendor[vendor]?.providerId,
        chosenByUser: draft.modelChosenByVendor[vendor] === true,
      },
    }) ?? { model: '', providerId: preferred }
  );
}

export function getScheduleDefaultModel(
  agentKind: ScheduleFormState['agentKind'],
  providers?: readonly ProviderView[],
): string {
  return getScheduleDefaultRoute(agentKind, providers).model;
}

export function rememberScheduleFormPrefs(form: ScheduleFormState): void {
  const current = loadScheduleFormPrefs();
  const workspaceKind = form.workspaceKind;
  saveScheduleFormPrefs({
    agentKind: form.agentKind,
    workspaceKind,
    workingDir: workspaceKind === 'project' ? form.workingDir : '',
    useWorktree: workspaceKind === 'project' && form.useWorktree,
    // 另一台电脑上的选择属于那台的目录,不作为本机新建任务的默认记忆。
    lastByAgent: (form.modelAgentDeviceId ?? form.agentDeviceId) ? current.lastByAgent : {
      ...current.lastByAgent,
      [form.agentKind]: {
        model: form.model,
        providerId: form.providerId,
        effort: form.effort,
        fastMode: form.fastMode,
      },
    },
  });
}

function makeDefaultForm(): ScheduleFormState {
  const prefs = loadScheduleFormPrefs();
  const agentPrefs = prefs.lastByAgent[prefs.agentKind] ?? EMPTY_AGENT_PREFS;
  // 三级回退:任务上次选择 → 对话上次选择 → 新建任务默认;清单未到位时先留空,
  // 由 ScheduleFormDialog 在清单到位后回填显式值(所见即所存)。模型与来源成对应用。
  const defaultRoute = getScheduleDefaultRoute(prefs.agentKind, undefined, agentPrefs.providerId);
  return {
    ...DEFAULT_FORM,
    agentKind: prefs.agentKind,
    model: defaultRoute.model,
    // providerId 空 = 跟随原生默认来源（no-break）。默认路由已限定在任务记忆的来源内,
    // 整对应用;UI 显示时用 form.providerId || nativeDefaultSourceId(agentKind) 算高亮来源。
    providerId: defaultRoute.providerId ?? '',
    effort: agentPrefs.effort,
    fastMode: agentPrefs.fastMode,
    workspaceKind: prefs.workspaceKind,
    workingDir: prefs.workingDir,
    useWorktree: prefs.useWorktree,
  };
}

export function makeFormFromSchedule(s: Schedule | null): ScheduleFormState {
  if (!s) return makeDefaultForm();
  const workspaceKind = s.workspaceKind ?? (s.workingDir ? 'project' : 'dialogue');
  return {
    name: s.name,
    prompt: s.prompt,
    executionMode: s.executionMode ?? 'agent',
    lifecycle: s.lifecycle === 'resident' ? 'resident' : 'oneshot',
    residentHeartbeatSec: s.residentConfig?.heartbeatIntervalMs
      ? String(Math.round(s.residentConfig.heartbeatIntervalMs / 1000))
      : '',
    residentHeartbeatTimeoutSec: s.residentConfig?.heartbeatTimeoutMs
      ? String(Math.round(s.residentConfig.heartbeatTimeoutMs / 1000))
      : '',
    // 界面只改两项心跳阀值，其余项保存时原样带回（见 buildResidentConfig）。
    residentConfigBase: s.residentConfig ?? undefined,
    scriptCommand: s.scriptConfig?.command ?? '',
    scriptTimeoutSec: s.scriptConfig?.timeoutMs
      ? String(Math.round(s.scriptConfig.timeoutMs / 1000))
      : '',
    scriptCapabilities: [...(s.scriptConfig?.capabilities ?? [])],
    cronExpr: s.cronExpr,
    intervalMs: s.intervalMs,
    timezone: s.timezone,
    deadline: formatScheduleDeadline(s.expireAt),
    sourceExpireAt: s.expireAt,
    recurring: s.recurring,
    manual: s.manual,
    ...prFields(s),
    webhookEnabled: Boolean(s.webhookTrigger),
    webhookEvents: (s.webhookTrigger?.events ?? []).join(', '),
    ...webhookSourceFormFields(s.webhookTrigger?.source, s.webhookTrigger?.events),
    ...scheduleEngineFormFields(s),
    modelAgentDeviceId: s.modelAgentDeviceId,
    modelGroup: s.modelGroup,
    agentDeviceId: s.agentDeviceId ?? '',
    effort: s.effort && isEffortValue(s.effort) ? s.effort : '',
    fastMode: (s.fastMode ?? false),
    workspaceKind,
    workingDir: s.workingDir ?? '',
    useWorktree: workspaceKind === 'project' && s.useWorktree,
    targetSessionId: s.targetSessionId ?? '',
    persistentSession: !!s.persistentSession,
    silentWhenIdle: !!s.silentWhenIdle,
    preRunHookEnabled: !!s.preRunHook?.command || !!s.preRunPlugin,
    // 两者都有时(Agent 设的)界面显示插件;脚本保持原样直到用户改成脚本来源。
    preRunSource: s.preRunPlugin ? 'plugin' : 'script',
    preRunKeepScript: !!s.preRunPlugin && !!s.preRunHook?.command,
    primaryHostKey: s.primaryHostKey,
    preRunPluginId: s.preRunPlugin?.pluginId ?? '',
    preRunPluginOnFailure: s.preRunPlugin?.onFailure ?? GHOST_CONTROL_POINTS['will-schedule-run'].defaultOnFailure,
    preRunHookCommand: s.preRunHook?.command ?? '',
    preRunHookTimeoutSec: s.preRunHook?.timeoutMs
      ? String(Math.round(s.preRunHook.timeoutMs / 1000))
      : '',
    notifyDesktop: s.notify.desktop,
    notifyFeishu: s.notify.feishu,
    notifyWecomGroup: s.notify.wecomGroup === true,
    groupDelivery: s.groupDelivery,
  };
}

/** UI destination 三态：local / worktree / thread(=heartbeat)。 */
export type Destination = 'local' | 'worktree' | 'thread';

export interface UseScheduleFormResult {
  form: ScheduleFormState;
  selectModelConfiguration: (
    selection: Pick<ScheduleFormState, 'agentKind' | 'model' | 'providerId' | 'effort' | 'fastMode' | 'modelAgentDeviceId'> | null,
    followedAgentKind?: ScheduleFormState['agentKind'],
  ) => void;
  /**
   * 选中插件引擎(docs/plans/acp-plugin-bridge.md)：每次新建任务、在本机运行，清掉运行位置
   * 与 Fast(worktree 保留)；选内置模型(selectModelConfiguration)时清掉它。
   */
  selectPluginEngine: (selection: PluginEngineSelection) => void;
  /** 选一个模型组(模式)。 */
  selectModelGroup: (modelGroup: string) => void;
  setField: <K extends keyof ScheduleFormState>(k: K, v: ScheduleFormState[K]) => void;
  /** 改 destination 时同步改 useWorktree / targetSessionId 三态互斥。 */
  setDestination: (d: Destination) => void;
  /** "运行会话"三态切换(fresh / persistent / bound),转换逻辑见 applyRunMode。 */
  setRunMode: (mode: RunMode) => void;
  /**
   * bound 态从 picker 选中会话:写 targetSessionId + agentKind 跟随会话 +
   * model/effort 清空(默认"跟随会话")+ fastMode=false(heartbeat 下 runner
   * 忽略 schedule.fastMode,清掉防脏值)。传 null = 选回占位(保持 bound 态)。
   */
  selectBoundSession: (session: Session | null) => void;
  /** 应用模板里的 agent/model/provider/effort/fast 字段,并在跨 agent 时重建成目标 agent 的默认组合。 */
  applyTemplateAgentFields: (template: ScheduleTemplate, providers?: readonly ProviderView[]) => void;
  reset: (s?: Schedule | null, overrides?: Partial<ScheduleFormState>) => void;
  /**
   * 把表单转成 CreateScheduleInput；
   * heartbeat 模式（targetSessionId 非空）只跳过 workingDir/useWorktree
   * （runner 从 SessionMeta 取，传了也被忽略）；model/effort 照常发送。
   */
  toInput: (override?: Partial<ScheduleFormState>) => CreateScheduleInput;
  /**
   * 校验 + 返回错误 i18n key + 可选 interpolation values。null = 通过。
   * 调用方负责用 t() 翻译。
   */
  validate: (override?: Partial<ScheduleFormState>) => { key: string; values?: Record<string, string> } | null;
}

function withMrTiming(form: ScheduleFormState): ScheduleFormState {
  if (!form.prEnabled || !isGitlabMrTriggerUrl(form.prUrl) || (!form.manual && form.recurring)) return form;
  // A manual schedule has no active cadence. Start with the 10-minute timed status check.
  return {
    ...form,
    manual: false,
    recurring: true,
    ...(form.manual ? { cronExpr: '*/10 * * * *', intervalMs: undefined } : {}),
  };
}

export function useScheduleForm(initial: Schedule | null = null): UseScheduleFormResult {
  const [form, setForm] = useState<ScheduleFormState>(() => withMrTiming(makeFormFromSchedule(initial)));
  // "记住的真实绑定"快照:三态来回切换(bound → fresh/persistent → bound)时
  // 不丢用户已选/任务已有的绑定 —— 表单切换是非破坏性的,只有保存才落库。
  // 快照含 model/effort 等关联字段:切到 fresh 后空 model 会被回填 effect 填成
  // 显式值,只记 id 还原会把该显式值 patch 给"跟随会话"任务(review 逃逸路径)。
  const lastBindingRef = useRef<RememberedBinding | null>(null);
  if (lastBindingRef.current === null) {
    lastBindingRef.current = captureBinding(form);
  }

  const setField = useCallback(
    <K extends keyof ScheduleFormState>(k: K, v: ScheduleFormState[K]) => {
      setForm((f) => withMrTiming({ ...f, [k]: v }));
    },
    [],
  );

  const selectModelConfiguration: UseScheduleFormResult['selectModelConfiguration'] = useCallback((selection, followedAgentKind) => {
    setForm((form) => {
      if (selection) {
        const boundAgent = form.targetSessionId && form.targetSessionId !== PENDING_SESSION_ID &&
          form.boundAgent?.sessionId !== form.targetSessionId
          ? { sessionId: form.targetSessionId, agentKind: form.agentKind } : form.boundAgent;
        return { ...form, ...selection, followTeammateModel: false, boundAgent, modelAgentKind: selection.agentKind, pluginEngine: null, modelGroup: undefined };
      }
      const agentKind = followedAgentKind ??
        (form.boundAgent?.sessionId === form.targetSessionId
          ? form.boundAgent.agentKind : form.agentKind);
      const boundAgent = followedAgentKind && form.targetSessionId
        ? { sessionId: form.targetSessionId, agentKind } : form.boundAgent;
      return { ...form, agentKind, boundAgent, model: '', providerId: '', agentDeviceId: '', effort: '', fastMode: false,
        modelAgentKind: undefined, modelAgentDeviceId: undefined, pluginEngine: null, modelGroup: undefined };
    });
  }, []);

  const reset = useCallback((s: Schedule | null = null, overrides?: Partial<ScheduleFormState>) => {
    const next = { ...makeFormFromSchedule(s), ...overrides };
    if (next.targetSessionId && next.boundAgent?.sessionId !== next.targetSessionId) {
      // A bound automation never runs on a plugin engine (refused on save).
      next.boundAgent = { sessionId: next.targetSessionId, agentKind: s && s.agentKind !== 'acp' ? s.agentKind : next.agentKind };
    }
    lastBindingRef.current = captureBinding(next);
    setForm(withMrTiming(next));
  }, []);

  // 选模式：具体模型留作选不出来时沿用的，插件引擎不再生效。
  const selectModelGroup = useCallback((modelGroup: string) => {
    setForm((f) => ({ ...f, modelGroup, pluginEngine: null, followTeammateModel: false }));
  }, []);

  const selectPluginEngine = useCallback((selection: PluginEngineSelection) => {
    const deviceId = selection.deviceId?.trim() || '';
    setForm((f) => ({
      ...f,
      modelGroup: undefined,
      pluginEngine: selection,
      agentDeviceId: deviceId,
      modelAgentDeviceId: deviceId,
      fastMode: false,
    }));
  }, []);

  const applyTemplateAgentFields = useCallback((template: ScheduleTemplate, providers?: readonly ProviderView[]) => {
    setForm((f) => {
      const selection = resolveTemplateAgentFields(f, template, {
        getDefaultRoute: (agentKind, preferredProviderId) =>
          getScheduleDefaultRoute(agentKind, providers, preferredProviderId),
        getAgentPrefs: getScheduleAgentPrefs,
      });
      // A template that supplies a model is an explicit selection, even while following a bound task.
      // 模板的模型与来源属于本机目录;路由变了就回到本机运行。
      const sameRoute = selection.agentKind === f.agentKind && selection.model === f.model && selection.providerId === f.providerId;
      // 模板换了模型就是选了一个具体模型：去掉模式；没换沿用。
      return { ...f, ...selection, pluginEngine: null, agentDeviceId: sameRoute ? f.agentDeviceId : '',
        modelGroup: sameRoute ? f.modelGroup : undefined,
        modelAgentKind: template.model?.trim() || (f.targetSessionId.trim() && selection.modelAgentDeviceId === '')
          ? selection.agentKind : sameRoute ? f.modelAgentKind : undefined };
    });
  }, []);

  /**
   * 切 destination：
   *   local    → useWorktree=false, targetSessionId=''
   *   worktree → useWorktree=true,  targetSessionId=''
   *   thread   → useWorktree=false, targetSessionId 保持（用户后续会在 picker 选具体 id）
   *               若当前 targetSessionId 空，置为占位 '__pending__' 让 isHeartbeat 判定生效，
   *               picker 内部把 '__pending__' 显示为空选；validate 会拦真正空 id。
   */
  const setDestination = useCallback((d: Destination) => {
    setForm((f) => {
      switch (d) {
        case 'local':
          return { ...f, useWorktree: false, targetSessionId: '' };
        case 'worktree':
          return { ...f, useWorktree: true, targetSessionId: '' };
        case 'thread':
          return {
            ...f,
            useWorktree: false,
            targetSessionId: f.targetSessionId.trim() ? f.targetSessionId : PENDING_SESSION_ID,
          };
      }
    });
  }, []);

  const setRunMode = useCallback((mode: RunMode) => {
    setForm((f) => {
      // 切走前快照真实绑定(含 model/effort 等),切回 bound/persistent 时整组
      // 还原 —— 模式切换非破坏性,绑定只有保存才真正丢失。
      const snapshot = captureBinding(f);
      if (snapshot) lastBindingRef.current = snapshot;
      const next = applyRunMode(f, mode, lastBindingRef.current);
      return next;
    });
  }, []);

  const selectBoundSession = useCallback((session: Session | null) => {
    setForm((f) => {
      if (!session) {
        // 选回占位项:保持 bound 态,绝不能写 ''(会被 deriveRunMode 判成 fresh 跳态)。
        // remembered 保留旧快照 —— 用户切走再切回还能还原上一个真实绑定。
        return { ...f, targetSessionId: PENDING_SESSION_ID };
      }
      const next: ScheduleFormState = {
        ...f,
        targetSessionId: session.id,
        pluginEngine: null,
        agentKind: sessionAgentKindToScheduleAgentKind(session.agentKind),
        boundAgent: { sessionId: session.id, agentKind: sessionAgentKindToScheduleAgentKind(session.agentKind) },
        model: '',
        modelAgentKind: undefined,
        modelAgentDeviceId: undefined,
        // 绑定会话 = 跟随其模型/来源,providerId 一并清空(与 model/effort 同语义)。
        providerId: '',
        agentDeviceId: '',
        effort: '',
        fastMode: false,
      };
      lastBindingRef.current = captureBinding(next);
      return next;
    });
  }, []);

  const validate = useCallback((override?: Partial<ScheduleFormState>): { key: string; values?: Record<string, string> } | null => {
    const current = override ? { ...form, ...override } : form;
    if (Number.isNaN(parseScheduleDeadline(current.deadline ?? '', current.sourceExpireAt))) {
      return { key: 'scheduler.deadline.invalid' };
    }
    if (!current.name.trim()) return { key: 'scheduler.editor.validation.nameRequired' };
    if ((current.executionMode ?? 'agent') === 'agent' && !current.prompt.trim()) {
      return { key: 'scheduler.editor.validation.promptRequired' };
    }
    if ((current.executionMode ?? 'agent') === 'agent' && current.modelAgentKind && !current.model.trim()) {
      return { key: 'scheduler.editor.validation.modelUnavailable', values: { model: current.providerId } };
    }
    if (current.executionMode === 'script' && !current.scriptCommand?.trim()) {
      return { key: 'scheduler.editor.validation.scriptCommandRequired' };
    }
    if (current.lifecycle === 'resident') {
      // 持续运行第一期只支持脚本：表单里这个轴对 AI 任务不可选，绕过界面也拦下。
      if (current.executionMode !== 'script') return { key: 'scheduler.editor.lifecycle.scriptOnly' };
      // 常驻脚本挂在项目目录上：对话工作区没有目录可给脚本当 cwd。
      if (current.workspaceKind !== 'project' || !current.workingDir.trim()) {
        return { key: 'scheduler.editor.lifecycle.projectWorkspaceRequired' };
      }
      // 心跳超时小于心跳间隔 = 下一拍还没到就被判无响应，保存时就直接拦下。
      // 留空的一项按引擎默认值算：只填 30s 间隔时默认 60s 超时仍合法；
      // 只填 5s 超时时默认 10s 间隔会被拦下，而不是交给宿主拒收。
      const heartbeatIntervalMs = parseScriptTimeoutMs(current.residentHeartbeatSec ?? '');
      const heartbeatTimeoutMs = parseScriptTimeoutMs(current.residentHeartbeatTimeoutSec ?? '');
      if (heartbeatIntervalMs !== undefined || heartbeatTimeoutMs !== undefined) {
        const resolved = resolveResidentConfig({
          ...(heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs } : {}),
          ...(heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs } : {}),
        });
        if (resolved.heartbeatTimeoutMs < resolved.heartbeatIntervalMs) {
          return { key: 'scheduler.editor.lifecycle.heartbeatTimeoutTooSmall' };
        }
      }
    }
    if (!current.cronExpr.trim()) return { key: 'scheduler.editor.validation.scheduleRequired' };
    if (!current.timezone.trim()) return { key: 'scheduler.editor.validation.timezoneRequired' };

    const tgt = current.targetSessionId.trim();
    const isHeartbeat = !!tgt;
    if (current.executionMode === 'script') {
      if (!current.workingDir.trim()) return { key: 'scheduler.editor.validation.selectProject' };
      // Script bindings survive editing; unavailable owners are paused by the host.
    } else if (isHeartbeat) {
      if (tgt === '__pending__') return { key: 'scheduler.editor.validation.selectThread' };
    } else {
      if (current.workspaceKind === 'project' && !current.workingDir.trim()) {
        return { key: 'scheduler.editor.validation.selectProject' };
      }
      if (current.effort && !isEffortValue(current.effort)) {
        return { key: 'scheduler.editor.validation.reasoningInvalid', values: { values: EFFORT_VALUES.join(' / ') } };
      }
    }
    // script 模式保留已有前置检查;切换时命令留空不创建 hook,
    // 否则用户明明看不到该区块也点不到那个开关,却被挡在保存之外。
    if (current.executionMode !== 'script' && current.preRunHookEnabled && current.preRunSource === 'plugin' && !current.preRunPluginId.trim()) {
      return { key: 'scheduler.editor.validation.preRunPluginRequired' };
    }
    if (current.executionMode !== 'script' && current.preRunHookEnabled && current.preRunSource !== 'plugin' && !current.preRunHookCommand.trim()) {
      return { key: 'scheduler.editor.validation.preRunHookCommandRequired' };
    }
    if (current.prEnabled) {
      try { normalizePrTrigger({ url: current.prUrl ?? '', change: current.prChange ?? 'any' }); }
      catch { return { key: 'scheduler.prTrigger.invalid' }; }
    }
    if (current.webhookEnabled && current.webhookPreset === 'custom' && !parseWebhookFormatText(current.webhookFormat)) {
      return { key: 'scheduler.editor.webhook.customInvalid' };
    }
    if (current.webhookEnabled && current.webhookPreset === 'github-app' && current.githubItemNumber === undefined
      && !validGithubRepositories(current.webhookRepositories)) {
      return { key: 'scheduler.editor.webhook.repositoriesInvalid' };
    }
    if (current.webhookEnabled && current.webhookPreset === 'github-item') {
      return { key: 'scheduler.editor.webhook.item.required' };
    }
    if (current.webhookEnabled && (current.webhookPreset === 'gitlab-item' || current.webhookPreset === 'gitlab-mr-poll')) {
      return { key: 'scheduler.editor.webhook.gitlabItem.required' };
    }
    if (current.webhookEnabled && current.webhookPreset === 'gitlab-plugin') {
      if (!current.gitlabPluginId) return { key: 'scheduler.editor.webhook.gitlabPlugin.unavailable' };
      if (current.gitlabItemNumber === undefined && !parseGitlabProjectReference(current.gitlabPluginProject ?? '')) {
        return { key: 'scheduler.editor.webhook.gitlabPlugin.projectInvalid' };
      }
    }
    if (current.webhookEnabled && current.webhookPreset === 'plugin' && !current.webhookPluginSources?.length) {
      return { key: 'scheduler.editor.webhook.plugin.required' };
    }
    return null;
  }, [form]);

  // 核心转换在 lib/scheduleFormLogic.buildScheduleInput(纯函数,node 单测覆盖);
  // heartbeat 分支 model/effort 恒带 key(空值 undefined → update patch 清列 = 跟随会话)。
  const toInput = useCallback(
    (override?: Partial<ScheduleFormState>): CreateScheduleInput =>
      buildScheduleInput(override ? { ...form, ...override } : form),
    [form],
  );

  return { form, setField, selectModelConfiguration, selectPluginEngine, selectModelGroup, setDestination, setRunMode, selectBoundSession, applyTemplateAgentFields, reset, toInput, validate };
}
