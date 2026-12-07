/**
 * schedulerTransport — 本机与 Device Link 远程设备的自动化统一传输层。
 * ---------------------------------------------------------------------------
 * deviceId 为 null / undefined 时走本机 window.electronAPI.maker.schedule.*，
 * deviceId 非空时经 window.electronAPI.deviceLink.invoke(deviceId, channel, args)
 * 路由到目标被控设备（所有通道均在 packages/device-link/src/allowlist.ts 放行）。
 */

import type {
  CreateScheduleInput,
  Schedule,
  ScheduleRun,
  ScheduleTemplate,
  SchedulerRuntimeSnapshot,
  UpdateScheduleInput,
} from '@cindy/maker-scheduler';

import type { ScheduleSidebarIndexRun, ScheduleSidebarIndexSnapshot } from './scheduleSidebarIndexRuns';

export const LOCAL_SCHEDULE_DEVICE = 'local' as const;
export const ALL_SCHEDULE_DEVICES = 'all' as const;

/** 'local' = 仅本机；'all' = 全部设备；其它字符串 = 指定远程 deviceId。 */
export type SchedulerDeviceScope = typeof LOCAL_SCHEDULE_DEVICE | typeof ALL_SCHEDULE_DEVICES | (string & {});

/** 跨设备唯一键：避免两台机器存在相同 scheduleId 时选中态、未读与 busy 串台。 */
export function scheduleItemKey(deviceId: string | null | undefined, scheduleId: string): string {
  return `${deviceId || LOCAL_SCHEDULE_DEVICE}:${scheduleId}`;
}

export interface ScopedSchedule {
  /** scheduleItemKey(deviceId, schedule.id) */
  key: string;
  /** null = 本机；非空 = 远程被控设备 ID。 */
  deviceId: string | null;
  /** 远程设备名（本机为 null）。 */
  deviceName: string | null;
  /** 设备是否在线（本机恒为 true）。 */
  deviceOnline: boolean;
  /** 设备 OS 平台，供 DeviceIcon 使用。 */
  devicePlatform?: string | null;
  schedule: Schedule;
  /** true = 列表用 { summaryOnly: true } 拉回的轻量摘要，编辑前需经 getSchedule 水合完整字段。 */
  summaryOnly?: boolean;
}

export type WebhookReceiverKind = Awaited<
  ReturnType<typeof window.electronAPI.maker.schedule.webhookReceiver>
>;
export type WebhookStatusPayload = Awaited<
  ReturnType<typeof window.electronAPI.maker.schedule.webhookStatus>
>;

async function invokeRemote<T>(
  deviceId: string,
  channel: string,
  args: unknown[] = [],
): Promise<T> {
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) {
    throw new Error('Device Link is unavailable');
  }
  return (await invoke(deviceId, channel, args)) as T;
}

export interface ListSchedulesOptions {
  summaryOnly?: boolean;
}

export async function listSchedulesOnDevice(
  deviceId: string | null | undefined,
  options?: ListSchedulesOptions,
): Promise<Schedule[]> {
  if (!deviceId) {
    return (await window.electronAPI.maker.schedule.list()) as Schedule[];
  }
  const raw = await invokeRemote<unknown>(
    deviceId,
    'maker:schedule:list',
    // maker:schedule:list 的签名为 (filter?, options?)，Device Link 隧道投影读 args[1]。
    options ? [null, options] : [],
  );
  return Array.isArray(raw) ? (raw as Schedule[]) : [];
}

export async function getScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<Schedule | null> {
  if (!deviceId) {
    const raw = await window.electronAPI.maker.schedule.get?.(scheduleId);
    return (raw as Schedule | null) ?? null;
  }
  const raw = await invokeRemote<Schedule | null>(deviceId, 'maker:schedule:get', [scheduleId]);
  return raw ?? null;
}

export async function createScheduleOnDevice(
  deviceId: string | null | undefined,
  input: CreateScheduleInput,
): Promise<Schedule> {
  if (!deviceId) {
    return (await window.electronAPI.maker.schedule.create(input)) as Schedule;
  }
  return invokeRemote<Schedule>(deviceId, 'maker:schedule:create', [input]);
}

export async function updateScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
  patch: UpdateScheduleInput,
): Promise<Schedule> {
  if (!deviceId) {
    return (await window.electronAPI.maker.schedule.update(scheduleId, patch)) as Schedule;
  }
  return invokeRemote<Schedule>(deviceId, 'maker:schedule:update', [scheduleId, patch]);
}

export async function deleteScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<void> {
  if (!deviceId) {
    await window.electronAPI.maker.schedule.delete(scheduleId);
    return;
  }
  await invokeRemote<unknown>(deviceId, 'maker:schedule:delete', [scheduleId]);
}

export async function pauseScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<void> {
  if (!deviceId) {
    await window.electronAPI.maker.schedule.pause(scheduleId);
    return;
  }
  await invokeRemote<unknown>(deviceId, 'maker:schedule:pause', [scheduleId]);
}

export async function resumeScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<void> {
  if (!deviceId) {
    await window.electronAPI.maker.schedule.resume(scheduleId);
    return;
  }
  await invokeRemote<unknown>(deviceId, 'maker:schedule:resume', [scheduleId]);
}

export async function runNowScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<unknown> {
  if (!deviceId) {
    return window.electronAPI.maker.schedule.runNow(scheduleId);
  }
  return invokeRemote<unknown>(deviceId, 'maker:schedule:run-now', [scheduleId]);
}

export async function listScheduleRunsOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
  limit = 50,
): Promise<ScheduleRun[]> {
  if (!deviceId) {
    return (await window.electronAPI.maker.schedule.listRuns(scheduleId, limit)) as ScheduleRun[];
  }
  const raw = await invokeRemote<unknown>(deviceId, 'maker:schedule:list-runs', [scheduleId, limit]);
  return Array.isArray(raw) ? (raw as ScheduleRun[]) : [];
}

export async function deleteScheduleRunOnDevice(
  deviceId: string | null | undefined,
  runId: string,
): Promise<void> {
  if (!deviceId) {
    await window.electronAPI.maker.schedule.deleteRun(runId);
    return;
  }
  await invokeRemote<unknown>(deviceId, 'maker:schedule:delete-run', [runId]);
}

export async function getScheduleRuntimeStateOnDevice(
  deviceId: string | null | undefined,
): Promise<SchedulerRuntimeSnapshot | null> {
  if (!deviceId) {
    const fn = window.electronAPI.maker.schedule.getRuntimeState;
    if (!fn) return null;
    return (await fn()) as SchedulerRuntimeSnapshot;
  }
  const raw = await invokeRemote<SchedulerRuntimeSnapshot | null>(
    deviceId,
    'maker:schedule:get-runtime-state',
    [],
  );
  return raw ?? null;
}

export async function getScheduleInflightCountOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<number> {
  if (!deviceId) {
    return window.electronAPI.maker.schedule.getInflightCount(scheduleId);
  }
  const raw = await invokeRemote<unknown>(deviceId, 'maker:schedule:get-inflight-count', [scheduleId]);
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

export async function listScheduleSidebarIndexRunsOnDevice(
  deviceId: string | null | undefined,
): Promise<ScheduleSidebarIndexRun[]> {
  if (!deviceId) {
    const raw = (await window.electronAPI.maker.schedule.listSidebarIndexRuns()) as
      | ScheduleSidebarIndexSnapshot
      | undefined;
    return raw?.runs ?? [];
  }
  const raw = await invokeRemote<ScheduleSidebarIndexSnapshot | ScheduleSidebarIndexRun[] | undefined>(
    deviceId,
    'maker:schedule:list-sidebar-index-runs',
    [],
  );
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.runs) ? raw.runs : [];
}

export async function listScheduleTemplatesOnDevice(
  deviceId: string | null | undefined,
): Promise<ScheduleTemplate[]> {
  if (!deviceId) {
    return (await window.electronAPI.maker.schedule.listTemplates()) as ScheduleTemplate[];
  }
  try {
    const raw = await invokeRemote<unknown>(deviceId, 'maker:schedule:list-templates', []);
    if (Array.isArray(raw) && raw.length > 0) return raw as ScheduleTemplate[];
  } catch {
    // 旧被控端无此通道时回退本机内置模板（模板本身是纯结构化预设）。
  }
  return (await window.electronAPI.maker.schedule.listTemplates()) as ScheduleTemplate[];
}

export async function getWebhookReceiverOnDevice(
  deviceId: string | null | undefined,
): Promise<WebhookReceiverKind> {
  if (!deviceId) {
    return window.electronAPI.maker.schedule.webhookReceiver();
  }
  return invokeRemote<WebhookReceiverKind>(deviceId, 'maker:schedule:webhook-receiver', []);
}

export async function getWebhookStatusOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<WebhookStatusPayload> {
  if (!deviceId) {
    return window.electronAPI.maker.schedule.webhookStatus(scheduleId);
  }
  return invokeRemote<WebhookStatusPayload>(deviceId, 'maker:schedule:webhook-status', [scheduleId]);
}

export async function reconcileProjectAutomationOnDevice(
  deviceId: string | null | undefined,
  params: { workingDir: string; approvedHash?: string },
): Promise<unknown> {
  if (!deviceId) {
    return window.electronAPI.maker.projectAutomation.reconcile(params);
  }
  return invokeRemote<unknown>(deviceId, 'maker:project-automation:reconcile', [params]);
}

export async function upsertProjectAutomationOnDevice(
  deviceId: string | null | undefined,
  params: { workingDir: string; config: unknown },
): Promise<unknown> {
  if (!deviceId) {
    return window.electronAPI.maker.projectAutomation.upsertSchedule(params);
  }
  return invokeRemote<unknown>(deviceId, 'maker:project-automation:upsert-schedule', [params]);
}

export async function removeProjectAutomationOnDevice(
  deviceId: string | null | undefined,
  params: { workingDir: string; id: string },
): Promise<unknown> {
  if (!deviceId) {
    return window.electronAPI.maker.projectAutomation.removeSchedule(params);
  }
  return invokeRemote<unknown>(deviceId, 'maker:project-automation:remove-schedule', [params]);
}
