import type { PresentationLocalizer } from '@cindy/maker-shared/presentation-localization';
import {
  buildMobileScheduleInput,
  createMobileScheduleDraft,
  SUPPORTED_INTERVAL_MINUTES,
  validateMobileScheduleDraft,
  type MobileScheduleDraft,
  type ScheduleDraftValidation,
} from '@cindy/maker-shared/schedule-form';
import { SCHEDULE_STATUS_RANK, toMillis } from '@cindy/maker-shared/schedule-model';
import type {
  RemoteSchedule,
  RemoteScheduleStatus,
  RemoteScheduleWriteInput,
} from '@cindy/maker-shared/schedule-types';
import type { RemoteScheduleTimingPatch } from './remoteScheduleEvents';

export type AutomationsStatusFilter = 'all' | 'active' | 'paused';

export type AutomationCadencePreset = 'daily' | 'weekdays' | 'interval' | 'manual' | 'custom';

export interface AutomationHostTarget {
  deviceId: string;
  deviceName: string;
  online: boolean;
}

export interface HostedAutomationItem {
  key: string;
  deviceId: string;
  deviceName: string;
  online: boolean;
  schedule: RemoteSchedule;
}

export type PendingAutomationStatuses = ReadonlyMap<string, 'active' | 'paused'>;

export function withPendingStatus<T extends HostedAutomationItem | null>(item: T, pending: PendingAutomationStatuses): T {
  const status = item && pending.get(item.key);
  return item && status ? { ...item, schedule: { ...item.schedule, status } } : item;
}

export interface AutomationCadenceState {
  preset: AutomationCadencePreset;
  clock: string;
  intervalMinutes: string;
  cronExpr: string;
  preserveOneShot?: boolean;
}

export const QUICK_INTERVAL_MINUTES: readonly number[] = [5, 15, 30, 60, 120];

export const ALL_INTERVAL_OPTION_MINUTES: readonly number[] = [
  1, 2, 3, 5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720,
];

export const QUICK_CLOCK_PRESETS: readonly string[] = [
  '08:00',
  '09:00',
  '12:00',
  '18:00',
  '21:00',
];

export const CLOCK_HOURS: readonly string[] = Array.from({ length: 24 }, (_, h) =>
  String(h).padStart(2, '0'),
);

export const CLOCK_MINUTE_STEPS: readonly string[] = [
  '00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55',
];

export function parseClockParts(clock: string): { hour: string; minute: string } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock.trim());
  if (!match) return { hour: '09', minute: '00' };
  return { hour: match[1]!, minute: match[2]! };
}

export function automationItemKey(deviceId: string, scheduleId: string): string {
  return `${deviceId}:${scheduleId}`;
}

export function applyTimingPatchToSchedule(
  schedule: RemoteSchedule,
  patch: RemoteScheduleTimingPatch | undefined,
): RemoteSchedule {
  if (!patch) return schedule;
  const next: RemoteSchedule = { ...schedule };
  let changed = false;
  if (typeof patch.lastFiredAt === 'number' && patch.lastFiredAt !== toMillis(schedule.lastFiredAt)) {
    next.lastFiredAt = patch.lastFiredAt;
    changed = true;
  }
  if (typeof patch.lastFinishedAt === 'number' && patch.lastFinishedAt !== toMillis(schedule.lastFinishedAt)) {
    next.lastFinishedAt = patch.lastFinishedAt;
    changed = true;
  }
  if (typeof patch.nextFireAt === 'number' && patch.nextFireAt !== toMillis(schedule.nextFireAt)) {
    next.nextFireAt = patch.nextFireAt;
    changed = true;
  }
  return changed ? next : schedule;
}

export const LIST_INITIAL_VISIBLE_COUNT = 50;
export const LIST_VISIBLE_PAGE_STEP = 50;

export function isHydratedScheduleFresh(
  summary: RemoteSchedule,
  hydrated: RemoteSchedule | null | undefined,
): boolean {
  if (!hydrated || hydrated.id !== summary.id) return false;
  const summaryUpdatedMs = toMillis(summary.updatedAt);
  const hydratedUpdatedMs = toMillis(hydrated.updatedAt);
  if (summaryUpdatedMs > 0) {
    return hydratedUpdatedMs > 0 && hydratedUpdatedMs >= summaryUpdatedMs;
  }
  if (hydratedUpdatedMs > 0) return true;
  return summary.updatedAt === hydrated.updatedAt;
}

export function mergeHydratedSchedule(
  item: HostedAutomationItem,
  hydrated: RemoteSchedule | null | undefined,
): HostedAutomationItem {
  if (!hydrated || !isHydratedScheduleFresh(item.schedule, hydrated)) return item;
  const merged: RemoteSchedule = {
    ...hydrated,
    status: item.schedule.status,
    lastFiredAt: item.schedule.lastFiredAt ?? hydrated.lastFiredAt,
    lastFinishedAt: item.schedule.lastFinishedAt ?? hydrated.lastFinishedAt,
    nextFireAt: item.schedule.nextFireAt ?? hydrated.nextFireAt,
  };
  delete merged.summaryOnly;
  return {
    ...item,
    schedule: merged,
  };
}

export function selectHostedAutomations(input: {
  items: readonly HostedAutomationItem[];
  deviceId: string;
  statusFilter: AutomationsStatusFilter;
  query: string;
}): HostedAutomationItem[] {
  const { items, deviceId, statusFilter, query } = input;
  const normalizedQuery = query.trim().toLowerCase();

  const keyed: Array<{
    item: HostedAutomationItem;
    rank: number;
    lastFiredMs: number;
    updatedMs: number;
  }> = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (deviceId && item.deviceId !== deviceId) continue;
    const status = item.schedule.status;
    if (statusFilter !== 'all' && status !== statusFilter) continue;
    if (normalizedQuery) {
      const matched =
        item.schedule.name.toLowerCase().includes(normalizedQuery) ||
        item.deviceName.toLowerCase().includes(normalizedQuery) ||
        (item.schedule.workingDir?.toLowerCase().includes(normalizedQuery) ?? false) ||
        (item.schedule.prompt?.toLowerCase().includes(normalizedQuery) ?? false);
      if (!matched) continue;
    }
    keyed.push({
      item,
      rank: SCHEDULE_STATUS_RANK[status] ?? 0,
      lastFiredMs: toMillis(item.schedule.lastFiredAt),
      updatedMs: toMillis(item.schedule.updatedAt),
    });
  }

  keyed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.lastFiredMs !== b.lastFiredMs) return b.lastFiredMs - a.lastFiredMs;
    if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
    const devCmp = a.item.deviceName.localeCompare(b.item.deviceName);
    if (devCmp !== 0) return devCmp;
    return a.item.key.localeCompare(b.item.key);
  });

  return keyed.map((entry) => entry.item);
}

export function countHostedAutomationsByStatus(
  items: readonly HostedAutomationItem[],
  deviceId: string,
): { all: number; active: number; paused: number } {
  let all = 0;
  let active = 0;
  let paused = 0;
  for (const item of items) {
    if (deviceId && item.deviceId !== deviceId) continue;
    all += 1;
    if (item.schedule.status === 'paused') paused += 1;
    else if (item.schedule.status === 'active') active += 1;
  }
  return { all, active, paused };
}

export function deriveAutomationCadenceState(schedule?: RemoteSchedule | null): AutomationCadenceState {
  if (!schedule) {
    return {
      preset: 'daily',
      clock: '09:00',
      intervalMinutes: '15',
      cronExpr: '0 9 * * *',
    };
  }
  if (schedule.manual) {
    return {
      preset: 'manual',
      clock: '09:00',
      intervalMinutes: '',
      cronExpr: schedule.cronExpr?.trim() || '0 9 * * *',
    };
  }
  if (schedule.recurring === false) {
    return {
      preset: 'custom',
      clock: '09:00',
      intervalMinutes: '',
      cronExpr: schedule.cronExpr?.trim() || '0 9 * * *',
      preserveOneShot: true,
    };
  }
  if (typeof schedule.intervalMs === 'number' && schedule.intervalMs > 0) {
    const minutes = schedule.intervalMs % 60_000 === 0
      ? schedule.intervalMs / 60_000
      : Number.NaN;
    const isSupportedMinute = (SUPPORTED_INTERVAL_MINUTES as readonly number[]).includes(minutes);
    const isWholeHour = schedule.intervalMs % 3_600_000 === 0 && minutes >= 60 && minutes <= 23 * 60;
    if (isSupportedMinute || isWholeHour) {
      return {
        preset: 'interval',
        clock: '09:00',
        intervalMinutes: String(minutes),
        cronExpr: schedule.cronExpr?.trim() || '0 9 * * *',
      };
    }
    return {
      preset: 'custom',
      clock: '09:00',
      intervalMinutes: '',
      cronExpr: schedule.cronExpr?.trim() || '0 9 * * *',
    };
  }
  const cron = schedule.cronExpr?.trim() || '0 9 * * *';
  const dailyMatch = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\*|1-5)$/.exec(cron);
  if (dailyMatch) {
    const minute = Number(dailyMatch[1]);
    const hour = Number(dailyMatch[2]);
    if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      const clock = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      return {
        preset: dailyMatch[3] === '1-5' ? 'weekdays' : 'daily',
        clock,
        intervalMinutes: '',
        cronExpr: cron,
      };
    }
  }
  return {
    preset: 'custom',
    clock: '09:00',
    intervalMinutes: '',
    cronExpr: cron,
  };
}

export function isValidClockText(clock: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(clock.trim());
}

export function applyCadenceToScheduleDraft(
  base: MobileScheduleDraft,
  cadence: AutomationCadenceState,
  cadenceTouched: boolean,
): MobileScheduleDraft {
  if (cadence.preset === 'manual') {
    return {
      ...base,
      runMode: 'manual',
      intervalMinutes: '',
      intervalMinutesTouched: true,
    };
  }

  if (cadence.preset === 'daily' || cadence.preset === 'weekdays') {
    const trimmedClock = cadence.clock.trim();
    let cronExpr = base.cronExpr;
    if (isValidClockText(trimmedClock)) {
      const [hourStr, minStr] = trimmedClock.split(':');
      const hour = Number(hourStr);
      const minute = Number(minStr);
      cronExpr = `${minute} ${hour} * * ${cadence.preset === 'weekdays' ? '1-5' : '*'}`;
    }
    return {
      ...base,
      runMode: 'recurring',
      cronExpr,
      intervalMinutes: '',
      intervalMinutesTouched: true,
    };
  }

  if (cadence.preset === 'interval') {
    const numeric = Number(cadence.intervalMinutes.trim());
    if (Number.isInteger(numeric) && numeric >= 60 && numeric % 60 === 0 && numeric <= 23 * 60) {
      const hours = numeric / 60;
      return {
        ...base,
        runMode: 'recurring',
        cronExpr: hours === 1 ? '0 * * * *' : `0 */${hours} * * *`,
        intervalMinutes: '',
        intervalMinutesTouched: false,
        sourceIntervalMs: numeric * 60_000,
      };
    }
    return {
      ...base,
      runMode: 'recurring',
      intervalMinutes: cadence.intervalMinutes.trim(),
      intervalMinutesTouched: true,
    };
  }

  return {
    ...base,
    runMode: 'recurring',
    cronExpr: cadence.cronExpr.trim(),
    intervalMinutes: '',
    intervalMinutesTouched: cadenceTouched,
  };
}

export function applyScheduleDesktopNotificationCapability(
  payload: RemoteScheduleWriteInput,
  supportsScheduleDesktopNotification?: boolean,
): RemoteScheduleWriteInput {
  if (supportsScheduleDesktopNotification !== false || !payload.notify?.desktop) return payload;
  return {
    ...payload,
    notify: {
      ...payload.notify,
      desktop: false,
    },
  };
}

export function withAutomationUpdateClears(
  payload: RemoteScheduleWriteInput,
  initial?: Pick<RemoteSchedule, 'modelGroup' | 'model' | 'providerId' | 'modelAgentKind' | 'modelAgentDeviceId' | 'effort' | 'fastMode'> | null,
  draft?: Pick<MobileScheduleDraft, 'executionMode' | 'model' | 'modelGroup' | 'providerId' | 'modelAgentKind' | 'modelAgentDeviceId' | 'effort'> | null,
): RemoteScheduleWriteInput {
  if (!initial || !draft || draft.executionMode === 'script') return payload;
  if (!initial.model?.trim() && !initial.modelGroup) return payload;
  if (draft.model.trim() || draft.modelGroup) return payload;
  const clears = new Set<string>();
  if (initial.modelGroup) clears.add('modelGroup');
  if (initial.model?.trim()) clears.add('model');
  if (initial.providerId?.trim()) clears.add('providerId');
  if (initial.modelAgentKind !== undefined) clears.add('modelAgentKind');
  if (initial.effort?.trim()) clears.add('effort');
  if (clears.size === 0) return payload;
  if (initial.modelAgentDeviceId !== undefined) clears.add('modelAgentDeviceId');
  const wire = { ...payload } as Record<string, unknown>;
  for (const key of clears) wire[key] = null;
  if (initial.fastMode && wire.fastMode === undefined) wire.fastMode = false;
  return wire as unknown as RemoteScheduleWriteInput;
}

export function buildValidatedAutomationWriteInput(input: {
  draft: MobileScheduleDraft;
  cadence: AutomationCadenceState;
  cadenceTouched: boolean;
  localizer?: PresentationLocalizer;
  invalidClockMessage: string;
  initialSchedule?: RemoteSchedule | null;
}): { ok: true; payload: RemoteScheduleWriteInput } | { ok: false; message: string; validation?: ScheduleDraftValidation } {
  const { draft, cadence, cadenceTouched, localizer, invalidClockMessage } = input;
  if ((cadence.preset === 'daily' || cadence.preset === 'weekdays') && !isValidClockText(cadence.clock)) {
    return { ok: false, message: invalidClockMessage };
  }
  const updatedDraft = applyCadenceToScheduleDraft(draft, cadence, cadenceTouched);
  const unbind = !!input.initialSchedule?.persistentSession && !updatedDraft.persistentSession && updatedDraft.executionMode !== 'script';
  const nextDraft = unbind ? { ...updatedDraft, targetSessionId: '' } : updatedDraft;
  const validation = validateMobileScheduleDraft(nextDraft, localizer);
  if (validation) {
    return { ok: false, message: validation.message, validation };
  }
  const payload = buildMobileScheduleInput(nextDraft);
  const base = cadence.preserveOneShot && !cadenceTouched && cadence.preset !== 'manual'
    ? {
        ...payload,
        recurring: false,
        manual: false,
      }
    : payload;
  const result = withAutomationUpdateClears(base, input.initialSchedule, nextDraft);
  if (unbind) (result as unknown as Record<string, unknown>).targetSessionId = null;
  return {
    ok: true,
    payload: result,
  };
}

export function createInitialAutomationFormState(schedule?: RemoteSchedule | null): {
  draft: MobileScheduleDraft;
  cadence: AutomationCadenceState;
} {
  const draft = createMobileScheduleDraft(schedule);
  if (!schedule) {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) draft.timezone = tz;
    } catch {
    }
  }
  return {
    draft,
    cadence: deriveAutomationCadenceState(schedule),
  };
}

export interface AutomationFormSnapshot {
  draft: MobileScheduleDraft;
  cadence: AutomationCadenceState;
}

export function isAutomationFormDirty(
  initial: AutomationFormSnapshot | null,
  draft: MobileScheduleDraft,
  cadence: AutomationCadenceState,
  cadenceTouched: boolean,
): boolean {
  if (!initial) {
    return Boolean(
      draft.name.trim()
      || draft.prompt.trim()
      || draft.workingDir.trim()
      || draft.model
      || draft.modelGroup
      || cadenceTouched,
    );
  }
  if (cadenceTouched) return true;
  return !isSameAutomationFormSnapshot(initial, { draft, cadence });
}

function isSameAutomationFormSnapshot(
  a: AutomationFormSnapshot,
  b: AutomationFormSnapshot,
): boolean {
  return isSameValueRecord(a.draft, b.draft) && isSameValueRecord(a.cadence, b.cadence);
}

function isSameValueRecord<T extends object>(a: T, b: T): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!Object.is(a[key as keyof T], b[key as keyof T])) return false;
  }
  return true;
}

export function automationStatusTone(
  status: RemoteScheduleStatus,
  running: boolean,
): 'running' | 'active' | 'paused' | 'expired' {
  if (running) return 'running';
  if (status === 'paused') return 'paused';
  if (status === 'expired') return 'expired';
  return 'active';
}
