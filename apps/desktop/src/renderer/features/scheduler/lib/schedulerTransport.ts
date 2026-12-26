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

export type SchedulerDeviceScope = typeof LOCAL_SCHEDULE_DEVICE | typeof ALL_SCHEDULE_DEVICES | (string & {});

export function scheduleItemKey(deviceId: string | null | undefined, scheduleId: string): string {
  return `${deviceId || LOCAL_SCHEDULE_DEVICE}:${scheduleId}`;
}

export interface ScopedSchedule {
  key: string;
  deviceId: string | null;
  deviceName: string | null;
  deviceOnline: boolean;
  devicePlatform?: string | null;
  schedule: Schedule;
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
  return withRemoteDesktopNotificationSupport(deviceId, input, (next) => routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.create(next) as Promise<Schedule>,
    'maker:schedule:create',
    [next],
  ));
}

const DESKTOP_NOTIFICATION_PROBE_BUDGET_MS = 5_000;
const DESKTOP_NOTIFICATION_PROBE_TIMEOUT_MS = 4_000;
type BuiltinScheduleAgent = 'claude-code' | 'codex' | 'pi';

function builtinScheduleAgent(kind: unknown): BuiltinScheduleAgent | null {
  if (kind === 'claude-code' || kind === 'cc') return 'claude-code';
  if (kind === 'codex' || kind === 'pi') return kind;
  return null;
}

function isUnregisteredAgentError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Agent '[^']+' is not registered/i.test(message);
}

async function probeRemoteDesktopNotificationSupport(
  deviceId: string,
  preferredAgent: BuiltinScheduleAgent | null,
): Promise<boolean | undefined> {
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return undefined;
  const builtins: readonly BuiltinScheduleAgent[] = ['claude-code', 'codex', 'pi'];
  const candidates = preferredAgent
    ? [preferredAgent, ...builtins.filter((kind) => kind !== preferredAgent)]
    : [...builtins];
  const deadline = Date.now() + DESKTOP_NOTIFICATION_PROBE_BUDGET_MS;
  for (const agentKind of candidates) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    try {
      const result = await Promise.race([
        invoke(deviceId, 'maker:get-capabilities', [agentKind], { background: false }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            expired = true;
            resolve(undefined);
          }, Math.min(DESKTOP_NOTIFICATION_PROBE_TIMEOUT_MS, remainingMs));
        }),
      ]);
      if (expired) return undefined;
      const supported = result && typeof result === 'object'
        ? (result as { supportsScheduleDesktopNotification?: unknown }).supportsScheduleDesktopNotification
        : undefined;
      return typeof supported === 'boolean' ? supported : undefined;
    } catch (error) {
      if (isUnregisteredAgentError(error)) continue;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  return undefined;
}

function withRemoteDesktopNotificationSupport(
  deviceId: string | null | undefined,
  input: CreateScheduleInput,
  submit: (input: CreateScheduleInput) => Promise<Schedule>,
): Promise<Schedule> {
  if (!deviceId || !input.notify?.desktop) return submit(input);
  const preferred = builtinScheduleAgent(input.modelAgentKind ?? input.agentKind);
  return probeRemoteDesktopNotificationSupport(deviceId, preferred).then((supported) => {
    const next = supported === false
      ? { ...input, notify: { ...input.notify, desktop: false } }
      : input;
    return submit(next);
  });
}

const REMOTE_CLEARABLE_KEYS = [
  'targetSessionId', 'modelGroup', 'model', 'providerId', 'modelAgentKind', 'modelAgentDeviceId', 'effort',
  'preRunHook', 'scriptConfig',
] as const;

export function updateScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
  patch: UpdateScheduleInput,
  initial?: Pick<Schedule, (typeof REMOTE_CLEARABLE_KEYS)[number] | 'fastMode' | 'agentDeviceId'>,
): Promise<Schedule> {
  const clearAgentDevice = patch.agentDeviceId === undefined && Object.prototype.hasOwnProperty.call(patch, 'agentDeviceId')
    && ((patch.modelAgentDeviceId === '' && (!patch.targetSessionId || patch.persistentSession))
      || (patch.executionMode === 'script' && initial?.agentDeviceId !== undefined));
  const clears = REMOTE_CLEARABLE_KEYS.filter((key) =>
    Object.prototype.hasOwnProperty.call(patch, key) && patch[key] === undefined
    && (initial ? initial[key] !== undefined : key === 'targetSessionId' || key === 'modelGroup'));
  const clearSpeed = initial?.fastMode && clears.includes('model') && patch.modelAgentKind === undefined
    && Object.prototype.hasOwnProperty.call(patch, 'fastMode') && patch.fastMode === undefined;
  const remotePatch = clearAgentDevice || clears.length
    ? {
        ...patch,
        ...(clearAgentDevice ? { agentDeviceId: null } : {}),
        ...(clearSpeed ? { fastMode: false } : {}),
        ...Object.fromEntries(clears.map((key) => [key, null])),
      }
    : patch;
  return routeDeviceCall(
    deviceId,
    () => window.electronAPI.maker.schedule.update(scheduleId, patch) as Promise<Schedule>,
    'maker:schedule:update',
    [scheduleId, remotePatch],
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
): Promise<Schedule> {
  return routeDeviceCall(
    deviceId,
    async () => (await window.electronAPI.maker.schedule.pause(scheduleId)) as Schedule,
    'maker:schedule:pause',
    [scheduleId],
  );
}

export async function resumeScheduleOnDevice(
  deviceId: string | null | undefined,
  scheduleId: string,
  expected?: Schedule,
): Promise<void> {
  await routeDeviceCall(
    deviceId,
    () => expected
      ? window.electronAPI.maker.schedule.resume(scheduleId, expected)
      : window.electronAPI.maker.schedule.resume(scheduleId),
    'maker:schedule:resume',
    expected ? [scheduleId, expected] : [scheduleId],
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
