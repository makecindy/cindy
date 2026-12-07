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

async function routeDeviceCall<T>(
  deviceId: string | null | undefined,
  localCall: () => Promise<T>,
  channel: string,
  args: unknown[] = [],
): Promise<T> {
  if (!deviceId) return localCall();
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
  const raw = await routeDeviceCall<unknown>(
    deviceId,
    () => window.electronAPI.maker.schedule.list(),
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
  const raw = await routeDeviceCall<Schedule | null | undefined>(
    deviceId,
    async () => (await window.electronAPI.maker.schedule.get?.(scheduleId)) as Schedule | null | undefined,
    'maker:schedule:get',
    [scheduleId],
  );
  return raw ?? null;
}

export function createScheduleOnDevice(
  deviceId: string | null | undefined,
  input: CreateScheduleInput,
): Promise<Schedule> {
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.create(input) as Promise<Schedule>,
    'maker:schedule:create',
    [input],
  );
}

export function updateScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
  patch: UpdateScheduleInput,
): Promise<Schedule> {
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.update(scheduleId, patch) as Promise<Schedule>,
    'maker:schedule:update',
    [scheduleId, patch],
  );
}

export async function deleteScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<void> {
  await routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.delete(scheduleId),
    'maker:schedule:delete',
    [scheduleId],
  );
}

export async function pauseScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<void> {
  await routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.pause(scheduleId),
    'maker:schedule:pause',
    [scheduleId],
  );
}

export async function resumeScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<void> {
  await routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.resume(scheduleId),
    'maker:schedule:resume',
    [scheduleId],
  );
}

export function runNowScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<unknown> {
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.runNow(scheduleId),
    'maker:schedule:run-now',
    [scheduleId],
  );
}

export async function listScheduleRunsOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
  limit = 50,
): Promise<ScheduleRun[]> {
  const raw = await routeDeviceCall<unknown>(
    deviceId,
    () => window.electronAPI.maker.schedule.listRuns(scheduleId, limit),
    'maker:schedule:list-runs',
    [scheduleId, limit],
  );
  return Array.isArray(raw) ? (raw as ScheduleRun[]) : [];
}

export async function deleteScheduleRunOnDevice(
  deviceId: string | null | undefined,
  runId: string,
): Promise<void> {
  await routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.deleteRun(runId),
    'maker:schedule:delete-run',
    [runId],
  );
}

export async function getScheduleRuntimeStateOnDevice(
  deviceId: string | null | undefined,
): Promise<SchedulerRuntimeSnapshot | null> {
  const raw = await routeDeviceCall<SchedulerRuntimeSnapshot | null>(
    deviceId,
    async () => {
      const fn = window.electronAPI.maker.schedule.getRuntimeState;
      return fn ? ((await fn()) as SchedulerRuntimeSnapshot) : null;
    },
    'maker:schedule:get-runtime-state',
    [],
  );
  return raw ?? null;
}

export async function getScheduleInflightCountOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<number> {
  const raw = await routeDeviceCall<unknown>(
    deviceId,
    () => window.electronAPI.maker.schedule.getInflightCount(scheduleId),
    'maker:schedule:get-inflight-count',
    [scheduleId],
  );
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

export async function listScheduleSidebarIndexRunsOnDevice(
  deviceId: string | null | undefined,
): Promise<ScheduleSidebarIndexRun[]> {
  const raw = await routeDeviceCall<ScheduleSidebarIndexSnapshot | ScheduleSidebarIndexRun[] | undefined>(
    deviceId,
    () => window.electronAPI.maker.schedule.listSidebarIndexRuns() as Promise<ScheduleSidebarIndexSnapshot | undefined>,
    'maker:schedule:list-sidebar-index-runs',
    [],
  );
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.runs) ? raw.runs : [];
}

export async function listScheduleTemplatesOnDevice(
  deviceId: string | null | undefined,
): Promise<ScheduleTemplate[]> {
  if (deviceId) {
    try {
      const raw = await routeDeviceCall<unknown>(
        deviceId,
        () => Promise.resolve([]),
        'maker:schedule:list-templates',
        [],
      );
      if (Array.isArray(raw) && raw.length > 0) return raw as ScheduleTemplate[];
    } catch {
      // 旧被控端无此通道时回退本机内置模板（模板本身是纯结构化预设）。
    }
  }
  return (await window.electronAPI.maker.schedule.listTemplates()) as ScheduleTemplate[];
}

export function getWebhookReceiverOnDevice(
  deviceId: string | null | undefined,
): Promise<WebhookReceiverKind> {
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.webhookReceiver(),
    'maker:schedule:webhook-receiver',
    [],
  );
}

export function getWebhookStatusOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
): Promise<WebhookStatusPayload> {
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.webhookStatus(scheduleId),
    'maker:schedule:webhook-status',
    [scheduleId],
  );
}

export function reconcileProjectAutomationOnDevice(
  deviceId: string | null | undefined,
  params: { workingDir: string; approvedHash?: string },
): Promise<unknown> {
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.projectAutomation.reconcile(params),
    'maker:project-automation:reconcile',
    [params],
  );
}

export function upsertProjectAutomationOnDevice(
  deviceId: string | null | undefined,
  params: { workingDir: string; config: unknown },
): Promise<unknown> {
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.projectAutomation.upsertSchedule(params),
    'maker:project-automation:upsert-schedule',
    [params],
  );
}

export function removeProjectAutomationOnDevice(
  deviceId: string | null | undefined,
  params: { workingDir: string; id: string },
): Promise<unknown> {
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.projectAutomation.removeSchedule(params),
    'maker:project-automation:remove-schedule',
    [params],
  );
}
