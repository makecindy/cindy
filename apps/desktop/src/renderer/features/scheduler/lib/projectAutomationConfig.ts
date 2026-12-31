import type { CreateScheduleInput, Schedule, UpdateScheduleInput } from '@cindy/maker-scheduler';
import { parseScheduleDeadline } from '@cindy/maker-shared/schedule-form';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';

import {
  buildPreRunHook,
  scheduleAgentKindForForm,
  scheduleToUserCreateInput,
} from './scheduleFormLogic';
import type { ScheduleFormState } from '../hooks/useScheduleForm';
import { stripTrailingPathSeparators } from '../../../../shared/pathText';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../../shared/projectAutomationPaths';

export interface ProjectScheduleConfig {
  id: string;
  name: string;
  prompt: string;
  cronExpr: string;
  timezone?: string;
  recurring?: boolean;
  manual?: boolean;
  intervalMs?: number;
  expireAt?: number;
  agentKind?: 'claude-code' | 'codex' | 'pi' | 'acp';
  modelAgentKind?: 'claude-code' | 'codex' | 'pi' | 'acp';
  modelAgentDeviceId?: string;
  followTeammateModel?: boolean;
  model?: string;
  providerId?: string;
  agentDeviceId?: string;
  effort?: string;
  modelGroup?: string;
  fastMode?: boolean | 'ultrafast';
  useWorktree?: boolean;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  preRunHook?: { command: string; timeoutMs?: number };
  notify?: { desktop?: boolean; feishu?: boolean; wecomGroup?: boolean };
}

export function generateProjectScheduleId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `auto-${random}`;
}

export function projectAutomationConfigPath(workingDir: string): string {
  const trimmed = stripTrailingPathSeparators(workingDir);
  const sep = trimmed.includes('\\') ? '\\' : '/';
  return [trimmed, ...PROJECT_AUTOMATION_REL_SEGMENTS].join(sep);
}

export type PromoteUnsupportedFeature =
  | 'prTrigger'
  | 'webhookTrigger'
  | 'pluginEventTrigger'
  | 'preRunPlugin'
  | 'groupDelivery'
  | 'targetSession'
  | 'primaryHost'
  | 'jobType';

export function getPromoteUnsupportedFeatures(schedule: Schedule): PromoteUnsupportedFeature[] {
  const unsupported: PromoteUnsupportedFeature[] = [];
  if (schedule.prTrigger) unsupported.push('prTrigger');
  if (schedule.webhookTrigger) {
    unsupported.push(
      schedule.webhookTrigger.source?.preset === 'plugin' ? 'pluginEventTrigger' : 'webhookTrigger',
    );
  }
  if (schedule.preRunPlugin) unsupported.push('preRunPlugin');
  if (schedule.groupDelivery) unsupported.push('groupDelivery');
  if (schedule.targetSessionId) unsupported.push('targetSession');
  if (schedule.primaryHostKey) unsupported.push('primaryHost');
  if ((schedule.jobType && schedule.jobType !== 'prompt') || schedule.jobConfig) {
    unsupported.push('jobType');
  }
  return unsupported;
}

export function scheduleToProjectConfig(
  schedule: Schedule,
  id = schedule.projectConfigId ?? generateProjectScheduleId(),
): ProjectScheduleConfig {
  const rawProviderId = schedule.providerId || undefined;
  const model = schedule.model?.trim() ? schedule.model : undefined;
  const hasValidAcpProvider =
    typeof rawProviderId === 'string' &&
    rawProviderId.startsWith('acp-plugin:') &&
    rawProviderId.length > 'acp-plugin:'.length;
  const canKeepAcp =
    hasValidAcpProvider && schedule.modelAgentKind === 'acp' && Boolean(model);
  const modelAgentKind = canKeepAcp
    ? 'acp'
    : schedule.modelAgentKind === 'acp'
      ? undefined
      : schedule.modelAgentKind;
  const agentKind = canKeepAcp
    ? 'acp'
    : schedule.agentKind === 'acp'
      ? modelAgentKind
      : schedule.agentKind;
  const dropAcpRoute = !canKeepAcp && (schedule.modelAgentKind === 'acp' || hasValidAcpProvider);
  const providerId = !canKeepAcp && hasValidAcpProvider ? undefined : rawProviderId;
  return {
    id,
    name: schedule.name,
    prompt: schedule.prompt,
    cronExpr: schedule.cronExpr,
    timezone: schedule.timezone,
    recurring: schedule.recurring,
    manual: schedule.manual,
    intervalMs: schedule.intervalMs,
    expireAt: schedule.expireAt,
    agentKind,
    modelAgentKind,
    modelAgentDeviceId: dropAcpRoute ? undefined : schedule.modelAgentDeviceId,
    model,
    providerId,
    agentDeviceId: dropAcpRoute ? undefined : schedule.agentDeviceId,
    effort: schedule.effort,
    modelGroup: schedule.modelGroup,
    fastMode: schedule.fastMode,
    useWorktree: schedule.useWorktree,
    persistentSession: schedule.persistentSession,
    silentWhenIdle: schedule.silentWhenIdle,
    preRunHook: schedule.preRunHook?.command
      ? { command: schedule.preRunHook.command, timeoutMs: schedule.preRunHook.timeoutMs }
      : undefined,
    notify: schedule.notify,
  };
}

export function formToProjectConfig(
  form: ScheduleFormState,
  id: string,
): ProjectScheduleConfig {
  const cronExpr = form.cronExpr.trim();
  const followsBuddy = form.followTeammateModel === true;
  const pluginEngine = !followsBuddy ? form.pluginEngine ?? null : null;
  const pluginDeviceId = pluginEngine?.deviceId?.trim() || undefined;
  return {
    id,
    name: form.name.trim(),
    prompt: form.prompt,
    cronExpr,
    timezone: form.timezone.trim(),
    recurring: form.recurring,
    manual: form.manual,
    intervalMs: form.intervalMs,
    expireAt: parseScheduleDeadline(form.deadline ?? '', form.sourceExpireAt) ?? undefined,
    followTeammateModel: form.followTeammateModel,
    agentKind: followsBuddy ? undefined : pluginEngine ? 'acp' : scheduleAgentKindForForm(form),
    modelAgentKind: followsBuddy ? undefined : pluginEngine ? 'acp' : form.model.trim() ? form.modelAgentKind : undefined,
    modelAgentDeviceId: followsBuddy ? undefined : pluginEngine ? pluginDeviceId : form.model.trim() ? form.modelAgentDeviceId : undefined,
    model: followsBuddy ? undefined : pluginEngine ? (pluginEngine.modelId || PLUGIN_ENGINE_DEFAULT_MODEL) : form.model.trim() || undefined,
    providerId: followsBuddy ? undefined : pluginEngine ? (pluginEngine.providerId || undefined) : form.providerId.trim() || undefined,
    agentDeviceId: followsBuddy ? undefined : pluginEngine ? pluginDeviceId : form.model.trim() ? form.agentDeviceId?.trim() || undefined : undefined,
    effort: followsBuddy ? undefined : pluginEngine ? (pluginEngine.effort || undefined) : form.effort || undefined,
    modelGroup: (form.executionMode ?? 'agent') !== 'script' && !form.pluginEngine && form.modelGroup ? form.modelGroup : undefined,
    fastMode: !followsBuddy && !pluginEngine && (form.agentKind === 'codex' || form.agentKind === 'pi') && form.fastMode ? form.fastMode : undefined,
    useWorktree: form.useWorktree,
    persistentSession: form.persistentSession,
    silentWhenIdle: form.silentWhenIdle,
    preRunHook: buildPreRunHook(form) ?? undefined,
    notify: {
      desktop: form.notifyDesktop,
      feishu: form.notifyFeishu,
      wecomGroup: form.notifyWecomGroup === true,
    },
  };
}

export type ScheduleConversionErrorCode = 'PAUSE_FAILED_ROLLED_BACK' | 'INCOMPLETE_CONVERSION';

export class ScheduleConversionError extends Error {
  readonly code: ScheduleConversionErrorCode;
  readonly causeMessage: string;

  constructor(code: ScheduleConversionErrorCode, causeMessage: string) {
    super(causeMessage);
    this.name = 'ScheduleConversionError';
    this.code = code;
    this.causeMessage = causeMessage;
  }
}

export interface PromoteScheduleDeps {
  generateId?: () => string;
  upsertProjectAutomation: (params: {
    workingDir: string;
    config: ProjectScheduleConfig;
  }) => Promise<unknown>;
  removeProjectAutomation: (params: { workingDir: string; id: string }) => Promise<unknown>;
  listSchedules: () => Promise<Schedule[]>;
  pauseSchedule: (scheduleId: string) => Promise<unknown>;
  deleteSchedule: (scheduleId: string) => Promise<unknown>;
}

export interface CopyScheduleToUserDeps {
  createSchedule: (input: CreateScheduleInput) => Promise<Schedule>;
  pauseSchedule: (scheduleId: string) => Promise<unknown>;
  updateSchedule: (scheduleId: string, patch: UpdateScheduleInput) => Promise<Schedule>;
  deleteSchedule: (scheduleId: string) => Promise<unknown>;
}

export interface DemoteScheduleDeps {
  createSchedule: (input: CreateScheduleInput) => Promise<Schedule>;
  pauseSchedule: (scheduleId: string) => Promise<unknown>;
  deleteSchedule: (scheduleId: string) => Promise<unknown>;
  removeProjectAutomation: (params: { workingDir: string; id: string }) => Promise<unknown>;
}

function conversionErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function pauseNewScheduleOrRollback<T>(
  pauseNew: () => Promise<T>,
  rollbackNew: () => Promise<unknown>,
): Promise<T> {
  try {
    return await pauseNew();
  } catch (pauseErr) {
    const msg = conversionErrorMessage(pauseErr);
    try {
      await rollbackNew();
    } catch {
      throw new ScheduleConversionError('INCOMPLETE_CONVERSION', msg);
    }
    throw new ScheduleConversionError('PAUSE_FAILED_ROLLED_BACK', msg);
  }
}

export async function copyProjectScheduleToUser(
  schedule: Schedule,
  deps: CopyScheduleToUserDeps,
  overrides: Partial<CreateScheduleInput> = {},
): Promise<Schedule> {
  const inactive = schedule.status !== 'active';
  const deferredPreRunHook = inactive && schedule.preRunHook?.command?.trim()
    ? { command: schedule.preRunHook.command, timeoutMs: schedule.preRunHook.timeoutMs }
    : undefined;
  const restoreTimed = inactive && !schedule.manual;
  const created = await deps.createSchedule(scheduleToUserCreateInput(schedule, {
    ...overrides,
    ...(inactive ? { manual: true, preRunHook: undefined } : {}),
  }));
  let finalSchedule = created;
  if (inactive && created.status === 'active') {
    const paused = await pauseNewScheduleOrRollback(
      () => deps.pauseSchedule(created.id),
      () => deps.deleteSchedule(created.id),
    );
    if (paused && typeof paused === 'object' && 'id' in paused) finalSchedule = paused as Schedule;
  }
  if (!deferredPreRunHook && !restoreTimed) return finalSchedule;
  const patch: UpdateScheduleInput = {
    ...(deferredPreRunHook ? { preRunHook: deferredPreRunHook } : {}),
    ...(restoreTimed ? { manual: false } : {}),
  };
  try {
    const updated = await deps.updateSchedule(created.id, patch);
    const hookOk = !deferredPreRunHook || (
      updated?.preRunHook?.command === deferredPreRunHook.command &&
      updated?.preRunHook?.timeoutMs === deferredPreRunHook.timeoutMs
    );
    const timingOk = !restoreTimed || (
      updated?.intervalMs === schedule.intervalMs &&
      updated?.cronExpr === schedule.cronExpr &&
      updated?.recurring === schedule.recurring
    );
    if (!updated || typeof updated !== 'object' || !hookOk || updated.manual !== Boolean(schedule.manual) || !timingOk || updated.status === 'active') {
      throw new Error('Failed to preserve schedule settings on personal schedule copy');
    }
    return updated;
  } catch (updateErr) {
    try { await deps.deleteSchedule(created.id); } catch {
      throw new ScheduleConversionError('INCOMPLETE_CONVERSION', conversionErrorMessage(updateErr));
    }
    throw updateErr;
  }
}

export async function promoteScheduleToProject(
  schedule: Schedule,
  deps: PromoteScheduleDeps,
): Promise<string> {
  const workingDir = schedule.workingDir;
  if (!workingDir) throw new Error('Working directory is required to promote a schedule');

  const configId = (deps.generateId ?? generateProjectScheduleId)();
  await deps.upsertProjectAutomation({
    workingDir,
    config: scheduleToProjectConfig(schedule, configId),
  });

  if (schedule.status !== 'active') {
    await pauseNewScheduleOrRollback(
      async () => {
        const list = await deps.listSchedules();
        const created = list.find(
          (entry) => entry.source === 'project' && entry.projectConfigId === configId,
        );
        if (!created) {
          throw new Error('Created project automation could not be found to preserve inactive state');
        }
        if (created.status === 'active') {
          await deps.pauseSchedule(created.id);
        }
      },
      () => deps.removeProjectAutomation({ workingDir, id: configId }),
    );
  }

  try {
    await deps.deleteSchedule(schedule.id);
  } catch (deleteErr) {
    throw new ScheduleConversionError('INCOMPLETE_CONVERSION', conversionErrorMessage(deleteErr));
  }

  return configId;
}

export async function demoteProjectScheduleToUser(
  schedule: Schedule,
  deps: DemoteScheduleDeps,
): Promise<Schedule> {
  const workingDir = schedule.workingDir;
  const projectConfigId = schedule.projectConfigId;
  if (!workingDir || !projectConfigId) {
    throw new Error('Project working directory and config id are required to demote a schedule');
  }

  const input = scheduleToUserCreateInput(
    schedule,
    schedule.persistentSession && schedule.targetSessionId
      ? { agentKind: schedule.agentKind, targetSessionId: schedule.targetSessionId }
      : {},
  );
  const created = await deps.createSchedule(input);

  if (schedule.status !== 'active' && created.status === 'active') {
    await pauseNewScheduleOrRollback(
      () => deps.pauseSchedule(created.id),
      () => deps.deleteSchedule(created.id),
    );
  }

  try {
    await deps.removeProjectAutomation({ workingDir, id: projectConfigId });
  } catch (removeErr) {
    throw new ScheduleConversionError('INCOMPLETE_CONVERSION', conversionErrorMessage(removeErr));
  }

  return created;
}
