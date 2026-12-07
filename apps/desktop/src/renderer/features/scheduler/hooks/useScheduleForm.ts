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
  }
}

export function getScheduleAgentPrefs(agentKind: ScheduleFormState['agentKind']): ScheduleAgentPrefs {
  return loadScheduleFormPrefs().lastByAgent[agentKind] ?? EMPTY_AGENT_PREFS;
}

export function getScheduleDefaultRoute(
  agentKind: ScheduleFormState['agentKind'],
  providers?: readonly ProviderView[],
  preferredProviderId?: string | null,
): { model: string; providerId: string | null } {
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
  const defaultRoute = getScheduleDefaultRoute(prefs.agentKind, undefined, agentPrefs.providerId);
  return {
    ...DEFAULT_FORM,
    agentKind: prefs.agentKind,
    model: defaultRoute.model,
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

export type Destination = 'local' | 'worktree' | 'thread';

export interface UseScheduleFormResult {
  form: ScheduleFormState;
  selectModelConfiguration: (
    selection: Pick<ScheduleFormState, 'agentKind' | 'model' | 'providerId' | 'effort' | 'fastMode' | 'modelAgentDeviceId'> | null,
    followedAgentKind?: ScheduleFormState['agentKind'],
  ) => void;
  selectPluginEngine: (selection: PluginEngineSelection) => void;
  selectModelGroup: (modelGroup: string) => void;
  setField: <K extends keyof ScheduleFormState>(k: K, v: ScheduleFormState[K]) => void;
  setDestination: (d: Destination) => void;
  setRunMode: (mode: RunMode) => void;
  selectBoundSession: (session: Session | null) => void;
  applyTemplateAgentFields: (template: ScheduleTemplate, providers?: readonly ProviderView[]) => void;
  reset: (s?: Schedule | null, overrides?: Partial<ScheduleFormState>) => void;
  toInput: (override?: Partial<ScheduleFormState>) => CreateScheduleInput;
  validate: (override?: Partial<ScheduleFormState>) => { key: string; values?: Record<string, string> } | null;
}

function withMrTiming(form: ScheduleFormState): ScheduleFormState {
  if (!form.prEnabled || !isGitlabMrTriggerUrl(form.prUrl) || (!form.manual && form.recurring)) return form;
  return {
    ...form,
    manual: false,
    recurring: true,
    ...(form.manual ? { cronExpr: '*/10 * * * *', intervalMs: undefined } : {}),
  };
}

export function useScheduleForm(initial: Schedule | null = null): UseScheduleFormResult {
  const [form, setForm] = useState<ScheduleFormState>(() => withMrTiming(makeFormFromSchedule(initial)));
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
      next.boundAgent = { sessionId: next.targetSessionId, agentKind: s && s.agentKind !== 'acp' ? s.agentKind : next.agentKind };
    }
    lastBindingRef.current = captureBinding(next);
    setForm(withMrTiming(next));
  }, []);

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
      const sameRoute = selection.agentKind === f.agentKind && selection.model === f.model && selection.providerId === f.providerId;
      return { ...f, ...selection, pluginEngine: null, agentDeviceId: sameRoute ? f.agentDeviceId : '',
        modelGroup: sameRoute ? f.modelGroup : undefined,
        modelAgentKind: template.model?.trim() || (f.targetSessionId.trim() && selection.modelAgentDeviceId === '')
          ? selection.agentKind : sameRoute ? f.modelAgentKind : undefined };
    });
  }, []);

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
      const snapshot = captureBinding(f);
      if (snapshot) lastBindingRef.current = snapshot;
      const next = applyRunMode(f, mode, lastBindingRef.current);
      return next;
    });
  }, []);

  const selectBoundSession = useCallback((session: Session | null) => {
    setForm((f) => {
      if (!session) {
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

  const toInput = useCallback(
    (override?: Partial<ScheduleFormState>): CreateScheduleInput =>
      buildScheduleInput(override ? { ...form, ...override } : form),
    [form],
  );

  return { form, setField, selectModelConfiguration, selectPluginEngine, selectModelGroup, setDestination, setRunMode, selectBoundSession, applyTemplateAgentFields, reset, toInput, validate };
}
