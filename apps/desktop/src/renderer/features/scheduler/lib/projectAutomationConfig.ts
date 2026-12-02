import type { Schedule, ScheduleCindyNotifyMode } from '@cindy/maker-scheduler';
import { parseScheduleDeadline } from '@cindy/maker-shared/schedule-form';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';

import { buildPreRunHook, scheduleAgentKindForForm } from './scheduleFormLogic';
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
  /** 显式模型选择的 Harness；省略时保留旧配置的跟随绑定任务语义。 */
  modelAgentKind?: 'claude-code' | 'codex' | 'pi' | 'acp';
  modelAgentDeviceId?: string;
  followTeammateModel?: boolean;
  model?: string;
  /** 显式来源(供应商)id;省略 = 使用该 Agent 的原生默认来源。 */
  providerId?: string;
  /** Agent 运行位置，相对项目自动化所在电脑；省略 = 本机。 */
  agentDeviceId?: string;
  effort?: string;
  /** 模型组(模式)id。与 main 侧同名字段同形。 */
  modelGroup?: string;
  /** Codex Fast 模式开关，仅 Codex 有意义。详见 Schedule.fastMode。 */
  fastMode?: boolean | 'ultrafast';
  useWorktree?: boolean;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  /**
   * 前置检查脚本(Pre-run Hook)。省略 = 未启用;reconcile 时恒带 key,
   * 配置文件里删掉即清空 DB 里的 hook(与表单「恒带 key」语义一致)。
   * ⚠️ 与 main 侧 project-automation-loader.ts 的 ProjectScheduleConfig 保持同形。
   */
  preRunHook?: { command: string; timeoutMs?: number };
  notify?: { desktop?: boolean; feishu?: boolean; wecomGroup?: boolean; cindy?: ScheduleCindyNotifyMode };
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

export function scheduleToProjectConfig(
  schedule: Schedule,
  id = schedule.projectConfigId ?? generateProjectScheduleId(),
): ProjectScheduleConfig {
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
    agentKind: schedule.agentKind,
    modelAgentKind: schedule.modelAgentKind,
    modelAgentDeviceId: schedule.modelAgentDeviceId,
    model: schedule.model,
    providerId: schedule.providerId || undefined,
    agentDeviceId: schedule.agentDeviceId,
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
    // 模型组(模式)：脚本与插件引擎任务不按模式选，与 buildScheduleInput 同源。
    modelGroup: (form.executionMode ?? 'agent') !== 'script' && !form.pluginEngine && form.modelGroup ? form.modelGroup : undefined,
    // Codex / Pi 都生效(runner.ts:665);只认 codex 会丢弃 Pi 任务的 Fast(codex review)。
    fastMode: !followsBuddy && !pluginEngine && (form.agentKind === 'codex' || form.agentKind === 'pi') && form.fastMode ? form.fastMode : undefined,
    useWorktree: form.useWorktree,
    persistentSession: form.persistentSession,
    silentWhenIdle: form.silentWhenIdle,
    // 与 buildScheduleInput 同源:未启用为 undefined(JSON 序列化时省略该字段;
    // 类型上抹掉 null——那是 update patch 的清空语义,config 文件里用"字段缺席"表达)
    preRunHook: buildPreRunHook(form) ?? undefined,
    notify: {
      desktop: form.notifyDesktop,
      feishu: form.notifyFeishu,
      wecomGroup: form.notifyWecomGroup === true,
      // Explicitly persist 'inherit' when desktop is false so project-automation-loader's
      // legacy { desktop: false } fallback does not silently revert it back to 'off'.
      ...(form.notifyCindy === 'on' ||
      form.notifyCindy === 'off' ||
      (form.notifyCindy === 'inherit' && !form.notifyDesktop)
        ? { cindy: form.notifyCindy }
        : {}),
    },
  };
}
