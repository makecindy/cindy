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

import type { Schedule, CreateScheduleInput, PreRunPluginFailureAction, ScheduleGroupDelivery, ScheduleTemplate, ScheduleWorkspaceKind, ScriptCapability } from '@cindy/maker-scheduler';
import {
  effectiveSourceIdForModel,
  getModel,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import type { SessionReference } from '../../../../shared/sessionReference';
import { PLUGIN_ENGINE_DEFAULT_MODEL, restrictedPluginEngine, type PluginEngineChoice, type PluginEngineSelection } from '@/lib/pluginEngineSelection';
import { isPluginEngineEffort } from '../../../../shared/pluginEngines';
import {
  DEFAULT_SCHEDULE_WEBHOOK_PRESET,
  parseWebhookFormat,
  scheduleWebhookPreset,
  type ScheduleWebhookSource,
} from '@cindy/maker-scheduler/webhook-formats';
import { MAX_WEBHOOK_COOLDOWN_MS } from '@cindy/maker-scheduler/types';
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

export const EFFORT_VALUES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
export type EffortValue = (typeof EFFORT_VALUES)[number];

export function isEffortValue(v: string): v is EffortValue {
  return (EFFORT_VALUES as readonly string[]).includes(v);
}

export function isExplicitScheduleModelUnavailable(
  model: string,
  availableModels: readonly { id: string }[] | undefined,
): boolean {
  const explicitModel = model.trim();
  return availableModels !== undefined
    && explicitModel.length > 0
    && !availableModels.some((candidate) => candidate.id === explicitModel);
}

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

export function resolveScheduleGenerationProviderId(input: {
  providers: ProviderView[];
  providerId: string;
  model: string;
  agentKind: AgentKind;
}): string | null {
  const model = input.model.trim();
  if (!model) return null;
  const explicitProviderId = input.providerId.trim();
  if (explicitProviderId) return explicitProviderId;
  return effectiveSourceIdForModel(
    input.providers,
    null,
    model,
    input.agentKind,
  );
}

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
  followTeammateModel?: boolean;
  deadline?: string;
  sourceExpireAt?: number;
  name: string;
  prompt: string;
  executionMode?: 'agent' | 'script';
  scriptCommand?: string;
  scriptTimeoutSec?: string;
  scriptCapabilities?: ScriptCapability[];
  cronExpr: string;
  intervalMs?: number;
  timezone: string;
  recurring: boolean;
  manual: boolean;
  prEnabled?: boolean;
  prUrl?: string;
  prChange?: import('@cindy/maker-scheduler/pr-trigger').PrChange;
  webhookEnabled?: boolean;
  webhookEvents?: string;
  webhookPreset?: string;
  webhookRepositories?: string;
  webhookSigned?: boolean;
  webhookCooldownSeconds?: string;
  webhookFormat?: string;
  webhookPluginSources?: SchedulePluginEventSource[];
  githubItem?: string;
  githubItemRepository?: string;
  githubItemNumber?: number;
  issueChange?: IssueChange;
  gitlabItem?: string;
  gitlabItemHost?: string;
  gitlabItemProject?: string;
  gitlabItemNumber?: number;
  gitlabItemKind?: 'mr' | 'issue';
  gitlabIssueChange?: GitlabIssueChange;
  gitlabPluginId?: string;
  gitlabPluginProject?: string;
  gitlabPluginEvents?: string[];
  gitlabPluginIssueChange?: GitlabPluginIssueChange;
  agentKind: 'claude-code' | 'codex' | 'pi';
  modelAgentKind?: 'claude-code' | 'codex' | 'pi';
  pluginEngine?: PluginEngineSelection | null;
  modelAgentDeviceId?: string;
  modelGroup?: string;
  boundAgent?: { sessionId: string; agentKind: ScheduleFormState['agentKind'] };
  model: string;
  providerId: string;
  agentDeviceId?: string;
  effort: EffortValue | '';
  fastMode: boolean | 'ultrafast';
  workspaceKind: ScheduleWorkspaceKind;
  workingDir: string;
  useWorktree: boolean;
  targetSessionId: string;
  persistentSession: boolean;
  silentWhenIdle: boolean;
  preRunHookEnabled: boolean;
  preRunHookCommand: string;
  preRunHookTimeoutSec: string;
  preRunSource: 'script' | 'plugin';
  preRunKeepScript?: boolean;
  primaryHostKey?: string;
  preRunPluginId: string;
  preRunPluginOnFailure: PreRunPluginFailureAction;
  notifyDesktop: boolean;
  notifyFeishu: boolean;
  notifyWecomGroup?: boolean;
  groupDelivery?: ScheduleGroupDelivery | null;
}

export const PENDING_SESSION_ID = '__pending__';

export type RunMode = 'fresh' | 'persistent' | 'bound';

export function canSubmitSessionBinding(
  executionMode: ScheduleFormState['executionMode'],
  runMode: RunMode,
  reference: SessionReference | undefined,
): boolean {
  return executionMode === 'script'
    || runMode !== 'bound'
    || (reference?.state === 'available' && reference.status !== 'archived');
}

export function hasRealBinding(form: Pick<ScheduleFormState, 'targetSessionId'>): boolean {
  const tgt = form.targetSessionId.trim();
  return !!tgt && tgt !== PENDING_SESSION_ID;
}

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

export function usesBoundSessionGenerationModel(
  form: Pick<ScheduleFormState, 'persistentSession' | 'targetSessionId' | 'model'>,
): boolean {
  return deriveRunMode(form) === 'bound'
    && hasRealBinding(form)
    && !form.model.trim();
}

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

export function usesBoundSessionModel(input: {
  followSession?: boolean;
  model: string;
}): boolean {
  return Boolean(input.followSession && !input.model.trim());
}

export function deriveRunMode(
  form: Pick<ScheduleFormState, 'persistentSession' | 'targetSessionId'>,
): RunMode {
  if (form.persistentSession) return 'persistent';
  if (form.targetSessionId.trim()) return 'bound';
  return 'fresh';
}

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

export function applyRunMode(
  form: ScheduleFormState,
  mode: RunMode,
  remembered: RememberedBinding | null = null,
): ScheduleFormState {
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
  const unchanged = (Object.keys(next) as Array<keyof ScheduleFormState>).every(
    (k) => next[k] === form[k],
  );
  return unchanged ? form : next;
}

export function sessionAgentKindToScheduleAgentKind(
  kind: 'cc' | 'codex' | 'pi',
): ScheduleFormState['agentKind'] {
  if (kind === 'codex') return 'codex';
  if (kind === 'pi') return 'pi';
  return 'claude-code';
}

interface TemplateAgentDefaults {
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
  const useLocalDefaults = agentChanged || (!!(form.modelAgentDeviceId ?? form.agentDeviceId) && selectsLocalRoute);
  const agentPrefs = useLocalDefaults ? defaults.getAgentPrefs(agentKind) : null;
  const templateEffort = template.effort && isEffortValue(template.effort) ? template.effort : undefined;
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
      return `node ${quote(ref)}`;
    case 'py':
      return `${win ? 'python' : 'python3'} ${quote(ref)}`;
    case 'sh':
      return `bash ${quote(ref)}`;
    case 'ps1':
      return `${win ? 'powershell' : 'pwsh'} -ExecutionPolicy Bypass -File ${quote(ref)}`;
    default: {
      const direct = win ? ref.replace(/\//g, '\\') : ref;
      return quote(direct);
    }
  }
}

export function parsePreRunHookTimeoutMs(sec: string): number | undefined {
  const n = Number(sec.trim());
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n * 1000);
}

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
  return {
    command,
    timeoutMs: parsePreRunHookTimeoutMs(form.preRunHookTimeoutSec),
  };
}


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
        ...(s.fastMode ? { fastMode: s.fastMode } : {}),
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

export function keepsUnconfirmedSchedulePluginModel(
  initial: Schedule | null,
  selection: PluginEngineSelection,
  engines: readonly PluginEngineChoice[],
): boolean {
  const saved = initial ? scheduleEngineFormFields(initial).pluginEngine : null;
  if (!saved || saved.deviceId || selection.deviceId || saved.modelId === PLUGIN_ENGINE_DEFAULT_MODEL
    || saved.providerId !== selection.providerId || saved.modelId !== selection.modelId
    || saved.effort !== selection.effort) return false;
  const engine = restrictedPluginEngine(engines, selection);
  return engine !== null && engine.models.length === 0 && !engine.disabledModels?.length;
}

export function scheduleAgentKindForForm(form: ScheduleFormState): ScheduleFormState['agentKind'] {
  return form.executionMode !== 'script' && hasRealBinding(form) &&
    form.boundAgent?.sessionId === form.targetSessionId.trim()
    ? form.boundAgent.agentKind : form.agentKind;
}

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
    ...(item ? { gitlabItem: `${item.repository}#${item.number}`, gitlabItemProject: item.repository,
      gitlabItemNumber: item.number, gitlabItemKind: 'issue' as const,
      ...(gitlabChange ? { gitlabIssueChange: gitlabChange } : {}) } : {}),
  };
}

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

function webhookSourceInput(form: ScheduleFormState): { source?: ScheduleWebhookSource } {
  const preset = form.webhookPreset;
  if (preset === undefined) return {};
  if (preset === 'github-app' && form.githubItemNumber !== undefined && form.githubItemRepository) {
    return { source: { preset, repositories: [form.githubItemRepository], number: form.githubItemNumber } };
  }
  if (preset === 'github-app') return { source: { preset, repositories: parseGithubRepositories(form.webhookRepositories) } };
  if (preset === 'plugin') {
    const sources = (form.webhookPluginSources ?? []).map((source) => {
      const filters = source.filters?.filter((filter) => filter.value.trim() !== '');
      return { plugin: source.plugin, ...(source.events ? { events: source.events } : {}), ...(filters?.length ? { filters } : {}) };
    });
    return { source: { preset, sources } };
  }
  if (preset === 'gitlab-plugin') {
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

export function supportsWebhookCooldown(preset: string = DEFAULT_SCHEDULE_WEBHOOK_PRESET): boolean {
  return preset === 'custom' || !!scheduleWebhookPreset(preset);
}

export function parseWebhookCooldownSeconds(text: string): number | null | undefined {
  const value = text.trim();
  if (!value) return null;
  if (!/^\d+(?:[.,]\d{1,3})?$/.test(value)) return undefined;
  const milliseconds = Math.round(Number(value.replace(',', '.')) * 1_000);
  return milliseconds <= MAX_WEBHOOK_COOLDOWN_MS ? milliseconds : undefined;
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
    intervalMs: form.intervalMs,
    agentKind: scheduleAgentKindForForm(form),
    modelAgentKind: !isScript ? form.modelAgentKind : undefined,
    modelAgentDeviceId: !isScript && (form.model.trim() || form.modelAgentKind) ? form.modelAgentDeviceId : undefined,
    modelGroup: !isScript && !form.pluginEngine && form.modelGroup ? form.modelGroup : undefined,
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
    ...(form.webhookEnabled === undefined ? {} : {
      webhookTrigger: form.webhookEnabled
        ? {
            events: form.webhookPreset === 'plugin' || form.webhookPreset === 'gitlab-plugin'
              ? []
              : form.webhookPreset === 'github-app' && form.githubItemNumber !== undefined && form.issueChange
                ? issueChangeEvents(form.issueChange)
                : form.gitlabItemKind !== 'mr' && form.gitlabItemNumber !== undefined && form.gitlabIssueChange
                  ? gitlabIssueChangeEvents(form.gitlabIssueChange)
                  : (form.webhookEvents ?? '').split(',').map((name) => name.trim()).filter(Boolean),
            ...webhookSourceInput(form),
            ...(form.webhookCooldownSeconds !== undefined && supportsWebhookCooldown(form.webhookPreset)
              ? { cooldownMs: parseWebhookCooldownSeconds(form.webhookCooldownSeconds) }
              : {}),
          }
        : null,
    }),
    ...(form.groupDelivery === undefined ? {} : { groupDelivery: form.groupDelivery }),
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
    if (form.modelAgentDeviceId !== undefined) {
      base.modelAgentDeviceId = form.modelAgentDeviceId;
      base.modelAgentKind = form.modelAgentKind;
      base.model = form.model.trim();
      base.providerId = form.providerId.trim();
      base.effort = form.effort && isEffortValue(form.effort) ? form.effort : undefined;
      base.fastMode = form.fastMode;
    }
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
        fastMode: form.pluginEngine.fastMode ?? false,
        agentDeviceId: form.persistentSession ? (pluginDeviceId || undefined) : undefined,
        modelAgentDeviceId: pluginDeviceId,
      };
    }
    base.fastMode = form.modelAgentKind ? form.fastMode : undefined;
    base.model = form.model.trim() || undefined;
    base.providerId = form.providerId.trim() || undefined;
    base.effort = form.effort && isEffortValue(form.effort) ? form.effort : undefined;
    return base;
  }
  if (form.workspaceKind === 'project') base.workingDir = form.workingDir.trim();
  else base.useWorktree = false;
  if (form.model.trim()) base.model = form.model.trim();
  base.providerId = form.providerId.trim() || undefined;
  if (form.effort && isEffortValue(form.effort)) base.effort = form.effort;
  else if (form.modelAgentKind && form.model.trim()) base.effort = undefined;
  if (form.agentKind === 'codex' || form.agentKind === 'pi') base.fastMode = form.fastMode;
  if (form.pluginEngine) {
    const pluginDeviceId = form.pluginEngine.deviceId?.trim() || '';
    return {
      ...base,
      agentKind: 'acp',
      modelAgentKind: 'acp',
      model: form.pluginEngine.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
      providerId: form.pluginEngine.providerId,
      effort: form.pluginEngine.effort,
      fastMode: form.pluginEngine.fastMode ?? false,
      agentDeviceId: pluginDeviceId || undefined,
      modelAgentDeviceId: pluginDeviceId,
    };
  }
  return base;
}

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
