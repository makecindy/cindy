import type {
  RemoteSchedule,
  RemoteScheduleAgentKind,
  RemoteScheduleExecutionMode,
  RemoteScheduleTemplate,
  RemoteScheduleWorkspaceKind,
  RemoteScheduleWriteInput,
  RemoteTemplateParameter,
} from './scheduleTypes';
import {
  presentationText,
  type PresentationInterpolationValue,
  type PresentationLocalizer,
} from './presentationLocalization.js';

export const MOBILE_SCHEDULE_EFFORT_VALUES = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const;

export const SUPPORTED_INTERVAL_MINUTES = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30] as const;

export type MobileScheduleEffort = (typeof MOBILE_SCHEDULE_EFFORT_VALUES)[number];
export type MobileScheduleRunMode = 'recurring' | 'manual';
export type MobileScheduleSessionMode = 'fresh' | 'persistent' | 'bound';

export const MOBILE_SCHEDULE_PENDING_SESSION_ID = '__pending__';

export interface MobileScheduleDraft {
  name: string;
  prompt: string;
  executionMode: RemoteScheduleExecutionMode;
  runMode: MobileScheduleRunMode;
  cronExpr: string;
  timezone: string;
  intervalMinutes: string;
  sourceIntervalMs?: number;
  intervalMinutesTouched?: boolean;
  agentKind: RemoteScheduleAgentKind;
  modelAgentKind?: RemoteScheduleAgentKind;
  modelAgentDeviceId?: string;
  boundAgent?: { sessionId: string; agentKind: RemoteScheduleAgentKind };
  model: string;
  providerId: string;
  effort: string;
  fastMode: boolean | 'ultrafast';
  modelGroup?: string | null;
  workspaceKind: RemoteScheduleWorkspaceKind;
  workingDir: string;
  useWorktree: boolean;
  notifyDesktop: boolean;
  notifyFeishu: boolean;
  notifyWecomGroup?: boolean;
  targetSessionId: string;
  persistentSession: boolean;
  silentWhenIdle: boolean;
  preRunHook?: { command: string; timeoutMs?: number } | null;
}

export interface ScheduleDraftValidation {
  field: keyof MobileScheduleDraft;
  message: string;
  messageFallback: string;
  messageKey: string;
  messageValues?: Readonly<Record<string, PresentationInterpolationValue>>;
}

export interface TemplateParamValidation extends ScheduleDraftValidation {
  parameterKey: string;
}

function scheduleDraftValidation(
  field: keyof MobileScheduleDraft,
  localizer: PresentationLocalizer | undefined,
  messageKey: string,
  messageFallback: string,
  messageValues?: Readonly<Record<string, PresentationInterpolationValue>>,
): ScheduleDraftValidation {
  return {
    field,
    message: presentationText(localizer, messageKey, messageFallback, messageValues),
    messageFallback,
    messageKey,
    messageValues,
  };
}

export function localizeScheduleDraftValidation(
  validation: ScheduleDraftValidation,
  localizer?: PresentationLocalizer,
): string {
  return presentationText(
    localizer,
    validation.messageKey,
    validation.messageFallback,
    validation.messageValues,
  );
}

export function localizeTemplateParamValidation(
  validation: TemplateParamValidation,
  template: Pick<RemoteScheduleTemplate, 'parameters'>,
  localizer?: PresentationLocalizer,
): string {
  const parameter = template.parameters?.find((item) => item.key === validation.parameterKey);
  const label = parameter?.label || validation.parameterKey;
  return presentationText(
    localizer,
    validation.messageKey,
    `请输入模板参数：${label}`,
    { label },
  );
}

const DEFAULT_CRON = '0 9 * * *';

export function resolveSystemTimezone(): string {
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof timeZone === 'string' && timeZone.trim()) {
      return timeZone.trim();
    }
  } catch {
    return 'UTC';
  }
  return 'UTC';
}

function deadlineTimestamp(value: number | string | null | undefined): number | undefined {
  if (value == null) return undefined;
  const ms = typeof value === 'number' ? value : /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function formatScheduleDeadline(value: number | string | null | undefined): string {
  const ms = deadlineTimestamp(value);
  if (ms === undefined) return '';
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseScheduleDeadline(value: string, original?: number): number | null {
  if (!value.trim()) return null;
  const local = value.trim().replace(' ', 'T');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return NaN;
  const ms = new Date(local).getTime();
  if (!Number.isFinite(ms) || formatScheduleDeadline(ms) !== local) return NaN;
  return original !== undefined && formatScheduleDeadline(original) === local ? original : ms;
}

export function createMobileScheduleDraft(
  schedule?: RemoteSchedule | null,
  opts: { fallbackWorkingDir?: string | null } = {},
): MobileScheduleDraft {
  if (!schedule) {
    const workingDir = opts.fallbackWorkingDir?.trim() ?? '';
    return {
      name: '',
      prompt: '',
      executionMode: 'agent',
      runMode: 'recurring',
      cronExpr: DEFAULT_CRON,
      timezone: resolveSystemTimezone(),
      intervalMinutes: '',
      agentKind: 'claude-code',
      model: '',
      providerId: '',
      effort: '',
      fastMode: false,
      workspaceKind: workingDir ? 'project' : 'dialogue',
      workingDir,
      useWorktree: false,
      notifyDesktop: true,
      notifyFeishu: false,
      targetSessionId: '',
      persistentSession: false,
      silentWhenIdle: false,
    };
  }

  const workspaceKind = schedule.workspaceKind ?? (schedule.workingDir ? 'project' : 'dialogue');
  return {
    name: schedule.name ?? '',
    prompt: schedule.prompt ?? '',
    executionMode: schedule.executionMode ?? 'agent',
    runMode: schedule.manual ? 'manual' : 'recurring',
    cronExpr: schedule.cronExpr?.trim() || DEFAULT_CRON,
    timezone: schedule.timezone?.trim() || resolveSystemTimezone(),
    intervalMinutes: intervalMsToSupportedMinutes(schedule.intervalMs),
    ...(typeof schedule.intervalMs === 'number' ? { sourceIntervalMs: schedule.intervalMs } : {}),
    agentKind: schedule.modelAgentKind ?? schedule.agentKind ?? 'claude-code',
    modelAgentKind: schedule.modelAgentKind,
    modelAgentDeviceId: schedule.modelAgentDeviceId,
    boundAgent: schedule.targetSessionId
      ? { sessionId: schedule.targetSessionId, agentKind: schedule.agentKind ?? 'claude-code' } : undefined,
    model: schedule.model ?? '',
    providerId: schedule.providerId ?? '',
    effort: schedule.effort ?? '',
    fastMode: (schedule.fastMode ?? false),
    ...(schedule.modelGroup ? { modelGroup: schedule.modelGroup } : {}),
    workspaceKind,
    workingDir: schedule.workingDir ?? '',
    useWorktree: workspaceKind === 'project' && !!schedule.useWorktree,
    notifyDesktop: schedule.notify?.desktop !== false,
    notifyFeishu: schedule.notify?.feishu === true,
    ...(schedule.notify?.wecomGroup === true ? { notifyWecomGroup: true } : {}),
    targetSessionId: schedule.targetSessionId ?? '',
    persistentSession: !!schedule.persistentSession,
    silentWhenIdle: !!schedule.silentWhenIdle,
    ...(schedule.preRunHook === undefined ? {} : { preRunHook: schedule.preRunHook }),
  };
}

export function createTemplateParamDefaults(
  template: Pick<RemoteScheduleTemplate, 'parameters'>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const parameter of template.parameters ?? []) {
    if (parameter.default !== undefined) out[parameter.key] = parameter.default;
  }
  return out;
}

export function applyTemplateToMobileScheduleDraft(
  draft: MobileScheduleDraft,
  template: RemoteScheduleTemplate,
  paramValues: Record<string, string> = {},
): MobileScheduleDraft {
  const agentKind = template.agentKind ?? draft.agentKind;
  const selectsLocalRoute = agentKind !== draft.agentKind || !!template.model?.trim() || template.providerId !== undefined;
  const keepRoute = agentKind === draft.agentKind && !(draft.modelAgentDeviceId && selectsLocalRoute);
  const model = template.model ?? (keepRoute ? draft.model : '');
  return {
    ...draft,
    name: template.name || draft.name,
    prompt: applyMobileTemplateParams(template.prompt ?? '', paramValues, template.parameters),
    runMode: template.recurring === false ? 'manual' : 'recurring',
    cronExpr: template.cronExpr?.trim() || draft.cronExpr,
    timezone: template.timezone?.trim() || draft.timezone,
    intervalMinutes: '',
    intervalMinutesTouched: true,
    agentKind,
    ...(model.trim() || draft.modelAgentKind ? { modelAgentKind: agentKind } : {}),
    modelAgentDeviceId: selectsLocalRoute
      ? (draft.modelAgentDeviceId === undefined ? undefined : '') : draft.modelAgentDeviceId,
    model,
    providerId: template.providerId ?? (keepRoute ? draft.providerId : ''),
    effort: template.effort ?? '',
    fastMode: (template.fastMode === 'ultrafast' ? 'ultrafast' : template.fastMode === true),
    useWorktree: template.useWorktree ?? draft.useWorktree,
    workspaceKind: template.useWorktree ? 'project' : draft.workspaceKind,
    targetSessionId: template.useWorktree ? '' : draft.targetSessionId,
    persistentSession: template.persistentSession ?? draft.persistentSession,
    notifyDesktop: template.notify?.desktop ?? draft.notifyDesktop,
    notifyFeishu: template.notify?.feishu ?? draft.notifyFeishu,
    ...((template.notify?.wecomGroup ?? draft.notifyWecomGroup) !== undefined
      ? { notifyWecomGroup: template.notify?.wecomGroup ?? draft.notifyWecomGroup }
      : {}),
  };
}

export function validateTemplateParamValues(
  template: Pick<RemoteScheduleTemplate, 'parameters'>,
  values: Record<string, string>,
  localizer?: PresentationLocalizer,
): TemplateParamValidation | null {
  for (const parameter of template.parameters ?? []) {
    if (!parameter.required) continue;
    if ((values[parameter.key] ?? parameter.default ?? '').trim()) continue;
    const label = parameter.label || parameter.key;
    return {
      ...scheduleDraftValidation(
        'prompt',
        localizer,
        'devices.automations.presentation.validation.templateParameter',
        `请输入模板参数：${label}`,
        { label },
      ),
      parameterKey: parameter.key,
    };
  }
  return null;
}

export function applyMobileTemplateParams(
  prompt: string,
  params: Record<string, string>,
  definitions?: RemoteTemplateParameter[],
): string {
  if (prompt === '') return '';
  const definitionsByKey = new Map<string, RemoteTemplateParameter>();
  for (const definition of definitions ?? []) {
    definitionsByKey.set(definition.key, definition);
    if (!definition.required) continue;
    const provided = hasTemplateParam(params, definition.key);
    const hasDefault = definition.default !== undefined && definition.default !== '';
    if (!provided && !hasDefault) {
      throw new Error(`Missing required template parameter: ${definition.key}`);
    }
  }

  return prompt.replace(/\{\{([A-Za-z0-9_-]+)\}\}/g, (match, key: string) => {
    if (hasTemplateParam(params, key)) return params[key];
    const definition = definitionsByKey.get(key);
    if (definition?.default !== undefined) return definition.default;
    return definition ? '' : match;
  });
}

export function validateMobileScheduleDraft(
  draft: MobileScheduleDraft,
  localizer?: PresentationLocalizer,
): ScheduleDraftValidation | null {
  if (!draft.name.trim()) {
    return scheduleDraftValidation(
      'name',
      localizer,
      'devices.automations.presentation.validation.name',
      '请输入任务名称',
    );
  }
  if (draft.executionMode !== 'script' && !draft.prompt.trim()) {
    return scheduleDraftValidation(
      'prompt',
      localizer,
      'devices.automations.presentation.validation.prompt',
      '请输入任务提示词',
    );
  }
  if (!draft.timezone.trim()) {
    return scheduleDraftValidation(
      'timezone',
      localizer,
      'devices.automations.presentation.validation.timezone',
      '请输入时区',
    );
  }
  if (draft.targetSessionId.trim() === MOBILE_SCHEDULE_PENDING_SESSION_ID) {
    return scheduleDraftValidation(
      'targetSessionId',
      localizer,
      'devices.automations.presentation.validation.boundSession',
      '请选择要绑定的任务',
    );
  }
  if (draft.runMode === 'recurring') {
    if (!draft.cronExpr.trim()) {
      return scheduleDraftValidation(
        'cronExpr',
        localizer,
        'devices.automations.presentation.validation.cron',
        '请输入 cron 表达式',
      );
    }
    const intervalValidation = validateIntervalMinutes(draft.intervalMinutes, localizer);
    if (intervalValidation) return intervalValidation;
  }
  if (
    draft.workspaceKind === 'project' &&
    !draft.targetSessionId.trim() &&
    !draft.workingDir.trim()
  ) {
    return scheduleDraftValidation(
      'workingDir',
      localizer,
      'devices.automations.presentation.validation.workingDir',
      '请输入项目目录',
    );
  }
  if (draft.effort.trim() && !isMobileScheduleEffort(draft.effort.trim())) {
    return scheduleDraftValidation(
      'effort',
      localizer,
      'devices.automations.presentation.validation.effort',
      `推理强度只能是 ${MOBILE_SCHEDULE_EFFORT_VALUES.join(' / ')}`,
      {
        values: MOBILE_SCHEDULE_EFFORT_VALUES.join(' / '),
      },
    );
  }
  const checkTimeoutMs = draft.preRunHook?.timeoutMs;
  if (checkTimeoutMs !== undefined && (!Number.isSafeInteger(checkTimeoutMs) || checkTimeoutMs <= 0)) {
    return scheduleDraftValidation(
      'preRunHook',
      localizer,
      'devices.automations.presentation.validation.preRunHookTimeout',
      '检查超时必须是正整数毫秒',
    );
  }
  return null;
}

export const ONCE_SCHEDULE_MAX_AHEAD_MS = 364 * 86_400_000;

export function suggestOnceRescheduleTime(plannedAt: number, now: number): Date {
  const planned = new Date(plannedAt);
  const next = new Date(now);
  next.setHours(planned.getHours(), planned.getMinutes(), 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next;
}

export function buildOnceScheduleTiming(
  at: Date,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): Required<Pick<RemoteScheduleWriteInput, 'cronExpr' | 'timezone' | 'recurring' | 'manual'>> & { intervalMs: null } {
  return {
    cronExpr: `${at.getMinutes()} ${at.getHours()} ${at.getDate()} ${at.getMonth() + 1} *`,
    timezone,
    recurring: false,
    manual: false,
    intervalMs: null,
  };
}

export function buildMobileScheduleInput(draft: MobileScheduleDraft): RemoteScheduleWriteInput {
  const intervalMinutes = parseSupportedIntervalMinutes(draft.intervalMinutes);
  const recurring = draft.runMode === 'recurring';
  const intervalCronExpr = intervalMinutes ? intervalMinutesToCronExpr(intervalMinutes) : null;
  const cronExpr = recurring && intervalCronExpr ? intervalCronExpr : draft.cronExpr.trim();
  const rawTargetSessionId = draft.targetSessionId.trim();
  const targetSessionId = rawTargetSessionId === MOBILE_SCHEDULE_PENDING_SESSION_ID
    ? ''
    : rawTargetSessionId;
  const input: RemoteScheduleWriteInput = {
    name: draft.name.trim(),
    prompt: draft.prompt,
    kind: 'cron',
    cronExpr,
    timezone: draft.timezone.trim(),
    recurring,
    manual: !recurring,
    intervalMs: recurring && intervalMinutes
      ? intervalMinutes * 60_000
      : recurring
          && !draft.intervalMinutesTouched
          && typeof draft.sourceIntervalMs === 'number'
        ? draft.sourceIntervalMs
        : null,
    agentKind: draft.executionMode !== 'script' && targetSessionId && draft.boundAgent?.sessionId === targetSessionId
      ? draft.boundAgent.agentKind : draft.agentKind,
    workspaceKind: draft.workspaceKind,
    useWorktree: draft.workspaceKind === 'project' && draft.useWorktree,
    persistentSession: draft.persistentSession,
    targetSessionId: targetSessionId || undefined,
    silentWhenIdle: draft.silentWhenIdle,
    ...(draft.preRunHook === undefined ? {} : { preRunHook: draft.preRunHook }),
    notify: {
      desktop: draft.notifyDesktop,
      feishu: draft.notifyFeishu,
      wecomGroup: draft.notifyWecomGroup === true,
    },
  };
  if (draft.executionMode === 'script') {
    if (draft.modelAgentDeviceId !== undefined) {
      input.modelAgentDeviceId = draft.modelAgentDeviceId;
      input.modelAgentKind = draft.modelAgentKind;
      input.model = draft.model.trim();
      input.providerId = draft.providerId.trim();
      input.effort = draft.effort.trim();
      input.fastMode = draft.fastMode;
    }
    return {
      ...input,
      workspaceKind: 'project',
      workingDir: draft.workingDir.trim(),
      useWorktree: false,
      persistentSession: false,
      targetSessionId: targetSessionId || undefined,
      silentWhenIdle: false,
    };
  }

  if (draft.modelAgentDeviceId !== undefined) {
    input.modelAgentDeviceId = draft.model.trim() ? draft.modelAgentDeviceId : '';
  }
  if ((draft.modelAgentKind || draft.agentKind === 'acp') && draft.model.trim()) {
    input.modelAgentKind = draft.agentKind;
    input.model = draft.model.trim();
    input.providerId = draft.providerId.trim();
    input.effort = draft.effort.trim();
    input.fastMode = draft.fastMode;
  }

  if (draft.modelGroup !== undefined) input.modelGroup = draft.modelGroup;

  if (targetSessionId) {
    input.useWorktree = false;
    input.model = draft.modelAgentKind ? draft.model.trim() : draft.model.trim() || undefined;
    const effort = draft.effort.trim();
    input.effort = isMobileScheduleEffort(effort) ? effort : draft.modelAgentKind ? '' : undefined;
    return input;
  }

  const providerId = draft.providerId.trim();
  if (providerId) input.providerId = providerId;

  if (draft.workspaceKind === 'project' && !input.targetSessionId) {
    input.workingDir = draft.workingDir.trim();
  }
  const model = draft.model.trim();
  if (model) input.model = model;
  const effort = draft.effort.trim();
  if (isMobileScheduleEffort(effort)) input.effort = effort;
  if (draft.agentKind === 'codex' || draft.agentKind === 'pi') input.fastMode = draft.fastMode;
  return input;
}

export class ScheduleModelSelectionUnsupportedError extends Error {}
export class SchedulePreRunHookUnsupportedError extends Error {}

export function applyScheduleWireCompat(
  input: RemoteScheduleWriteInput,
  opts: { supportsIntervalNullClear: boolean; supportsModelSelection?: boolean; supportsPreRunHook?: boolean; supportsAgentDeviceSelection?: boolean },
): RemoteScheduleWriteInput {
  if (input.modelAgentDeviceId !== undefined && !opts.supportsAgentDeviceSelection) {
    throw new ScheduleModelSelectionUnsupportedError('Scheduled Agent location selection requires a newer desktop');
  }
  if (!opts.supportsPreRunHook && input.preRunHook !== undefined) {
    throw new SchedulePreRunHookUnsupportedError('Scheduled pre-run checks require a newer desktop');
  }
  let compatible = input;
  if (!opts.supportsModelSelection && input.modelAgentKind) {
    if (input.targetSessionId) {
      throw new ScheduleModelSelectionUnsupportedError('Scheduled model selection requires a newer desktop');
    }
    const { modelAgentKind, ...legacy } = input;
    compatible = { ...legacy, agentKind: modelAgentKind };
  }
  if (opts.supportsIntervalNullClear || compatible.intervalMs !== null) return compatible;
  const { intervalMs: _legacyDropped, ...legacy } = compatible;
  return legacy;
}

export function updateDraftAgentKind(
  draft: MobileScheduleDraft,
  agentKind: RemoteScheduleAgentKind,
): MobileScheduleDraft {
  if (draft.agentKind === agentKind) return draft;
  return {
    ...draft,
    agentKind,
    ...(draft.modelAgentKind || draft.targetSessionId.trim() ? { modelAgentKind: agentKind } : {}),
    modelAgentDeviceId: draft.modelAgentDeviceId === undefined ? undefined : '',
    model: '',
    providerId: '',
    effort: '',
    fastMode: false,
  };
}

export function updateDraftIntervalMinutes(
  draft: MobileScheduleDraft,
  intervalMinutes: string,
): MobileScheduleDraft {
  return { ...draft, intervalMinutes, intervalMinutesTouched: true };
}

export function updateDraftCronExpr(
  draft: MobileScheduleDraft,
  cronExpr: string,
): MobileScheduleDraft {
  return { ...draft, cronExpr, intervalMinutesTouched: true };
}

export function updateDraftTimezone(
  draft: MobileScheduleDraft,
  timezone: string,
): MobileScheduleDraft {
  return { ...draft, timezone, intervalMinutesTouched: true };
}

export function updateDraftRunMode(
  draft: MobileScheduleDraft,
  runMode: MobileScheduleRunMode,
): MobileScheduleDraft {
  if (draft.runMode === runMode) return draft;
  return {
    ...draft,
    runMode,
    intervalMinutes: runMode === 'manual' ? '' : draft.intervalMinutes,
    ...(runMode === 'manual' ? { intervalMinutesTouched: true } : {}),
  };
}

export function updateDraftWorkspaceKind(
  draft: MobileScheduleDraft,
  workspaceKind: RemoteScheduleWorkspaceKind,
): MobileScheduleDraft {
  if (draft.workspaceKind === workspaceKind) return draft;
  return {
    ...draft,
    workspaceKind,
    useWorktree: workspaceKind === 'project' && draft.useWorktree,
  };
}

export function hasMobileScheduleRealBinding(
  draft: Pick<MobileScheduleDraft, 'targetSessionId'>,
): boolean {
  const targetSessionId = draft.targetSessionId.trim();
  return !!targetSessionId && targetSessionId !== MOBILE_SCHEDULE_PENDING_SESSION_ID;
}

export function deriveMobileScheduleSessionMode(
  draft: Pick<MobileScheduleDraft, 'persistentSession' | 'targetSessionId'>,
): MobileScheduleSessionMode {
  if (draft.persistentSession) return 'persistent';
  if (draft.targetSessionId.trim()) return 'bound';
  return 'fresh';
}

export function updateDraftSessionMode(
  draft: MobileScheduleDraft,
  sessionMode: MobileScheduleSessionMode,
): MobileScheduleDraft {
  switch (sessionMode) {
    case 'fresh':
      if (!draft.persistentSession && draft.targetSessionId === '') return draft;
      return { ...draft, persistentSession: false, targetSessionId: '' };
    case 'persistent':
      if (
        draft.persistentSession &&
        draft.targetSessionId.trim() !== MOBILE_SCHEDULE_PENDING_SESSION_ID
      ) {
        return draft;
      }
      return {
        ...draft,
        persistentSession: true,
        targetSessionId: draft.targetSessionId.trim() === MOBILE_SCHEDULE_PENDING_SESSION_ID
          ? ''
          : draft.targetSessionId,
      };
    case 'bound':
      if (!draft.persistentSession && draft.targetSessionId.trim()) return draft;
      return {
        ...draft,
        persistentSession: false,
        targetSessionId: draft.targetSessionId.trim() || MOBILE_SCHEDULE_PENDING_SESSION_ID,
        useWorktree: false,
      };
  }
}

export function updateDraftBoundSessionId(
  draft: MobileScheduleDraft,
  targetSessionId: string,
  targetAgentKind?: RemoteScheduleAgentKind | 'cc',
): MobileScheduleDraft {
  const nextTargetSessionId = targetSessionId.trim() || MOBILE_SCHEDULE_PENDING_SESSION_ID;
  const boundAgent = targetAgentKind && nextTargetSessionId !== MOBILE_SCHEDULE_PENDING_SESSION_ID
    ? { sessionId: nextTargetSessionId, agentKind: targetAgentKind === 'cc' ? 'claude-code' as const : targetAgentKind }
    : draft.boundAgent?.sessionId === nextTargetSessionId ? draft.boundAgent : undefined;
  const agentKind = !draft.modelAgentKind && !draft.model.trim() && boundAgent
    ? boundAgent.agentKind : draft.agentKind;
  if (
    !draft.persistentSession &&
    draft.targetSessionId === nextTargetSessionId &&
    !draft.useWorktree &&
    draft.boundAgent?.sessionId === boundAgent?.sessionId &&
    draft.boundAgent?.agentKind === boundAgent?.agentKind &&
    draft.agentKind === agentKind
  ) {
    return draft;
  }
  return {
    ...draft,
    persistentSession: false,
    targetSessionId: nextTargetSessionId,
    boundAgent,
    agentKind,
    useWorktree: false,
  };
}

export async function resolveMobileScheduleBinding(
  draft: MobileScheduleDraft,
  getSession: (id: string) => Promise<{ id: string; agentKind: RemoteScheduleAgentKind | 'cc' }>,
): Promise<MobileScheduleDraft> {
  if (draft.executionMode === 'script' || !hasMobileScheduleRealBinding(draft)) return draft;
  const targetSessionId = draft.targetSessionId.trim();
  if (draft.boundAgent?.sessionId === targetSessionId) return draft;
  const target = await getSession(targetSessionId);
  return {
    ...updateDraftBoundSessionId(draft, targetSessionId, target.agentKind),
    persistentSession: draft.persistentSession,
  };
}

function isMobileScheduleEffort(value: string): value is MobileScheduleEffort {
  return (MOBILE_SCHEDULE_EFFORT_VALUES as readonly string[]).includes(value);
}

function hasTemplateParam(params: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(params, key) && params[key] !== '';
}

function validateIntervalMinutes(
  value: string,
  localizer?: PresentationLocalizer,
): ScheduleDraftValidation | null {
  if (!value.trim()) return null;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes <= 0) {
    return scheduleDraftValidation(
      'intervalMinutes',
      localizer,
      'devices.automations.presentation.validation.intervalPositiveInteger',
      '间隔分钟必须是正整数',
    );
  }
  if (intervalMinutesToCronExpr(minutes) === null) {
    return scheduleDraftValidation(
      'intervalMinutes',
      localizer,
      'devices.automations.presentation.validation.intervalUnsupported',
      '分钟间隔必须能整除 60：请选择 ' + SUPPORTED_INTERVAL_MINUTES.join('、') + ' 分钟，或 1-23 小时的整点间隔',
    );
  }
  return null;
}

function parseSupportedIntervalMinutes(value: string): number | null {
  if (!value.trim()) return null;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes <= 0) return null;
  return intervalMinutesToCronExpr(minutes) ? minutes : null;
}

function intervalMinutesToCronExpr(minutes: number): string | null {
  if (minutes === 1) return '* * * * *';
  if ((SUPPORTED_INTERVAL_MINUTES as readonly number[]).includes(minutes)) return `*/${minutes} * * * *`;
  if (minutes === 60) return '0 * * * *';
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    if (hours >= 1 && hours <= 23) return `0 */${hours} * * *`;
  }
  return null;
}

function intervalMsToSupportedMinutes(intervalMs: number | undefined): string {
  if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs % 60_000 !== 0) return '';
  const minutes = intervalMs / 60_000;
  return intervalMinutesToCronExpr(minutes) ? String(minutes) : '';
}
