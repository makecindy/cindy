import type { PresentationLocalizer } from '@cindy/maker-shared/presentation-localization';
import {
  buildMobileScheduleInput,
  createMobileScheduleDraft,
  SUPPORTED_INTERVAL_MINUTES,
  validateMobileScheduleDraft,
  type MobileScheduleDraft,
  type ScheduleDraftValidation,
} from '@cindy/maker-shared/schedule-form';
import { toMillis } from '@cindy/maker-shared/schedule-model';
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

export interface AutomationCadenceState {
  preset: AutomationCadencePreset;
  clock: string;
  intervalMinutes: string;
  cronExpr: string;
  /**
   * True when editing an existing one-shot schedule (`recurring === false && !manual`) so
   * saving unrelated fields preserves one-shot semantics instead of converting to recurring.
   */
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

/**
 * Applies live in-place timing patches from `remoteScheduleEventStore` so list
 * and detail screens reflect fresh `lastFiredAt` / `nextFireAt` timestamps
 * immediately without forcing a full schedule list reload.
 */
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

const SCHEDULE_STATUS_RANK: Record<RemoteScheduleStatus, number> = {
  active: 0,
  expired: 0,
  paused: 1,
};

/**
 * Single freshness predicate shared by detail hydration and merge paths:
 * a cached full schedule from `maker:schedule:get` is authoritative only when its
 * `updatedAt` version is at least as fresh as the list item's `updatedAt`.
 */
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

/**
 * Overlays live list status and timing patches onto a hydrated full schedule from
 * `maker:schedule:get` so Detail & Edit screens keep full configuration (`prompt`,
 * `preRunHook`, `notify`, model routing) while reflecting real-time status/timing updates.
 * When the cached detail lags behind the list item's `updatedAt`, returns `item` unchanged
 * so `summaryOnly` stays set and stale config can never overwrite newer computer-side edits.
 */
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

/**
 * Filters and sorts hosted automations across multiple computers in a single
 * keyed pass (zero schedule cloning, zero secondary sort) so thousands of items
 * stay sub-millisecond on mobile. Matches Desktop ranking (`active`/`expired`
 * above `paused`, then `lastFiredAt` desc, `updatedAt` desc, `deviceName` asc).
 */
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
    if (statusFilter === 'active' && status === 'paused') continue;
    if (statusFilter === 'paused' && status !== 'paused') continue;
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
    else active += 1;
  }
  return { all, active, paused };
}

/**
 * Infers the most ergonomic cadence preset for an existing schedule while
 * preserving exotic cron expressions and non-preset intervals intact.
 */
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
    const minutes = Math.round(schedule.intervalMs / 60_000);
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

/**
 * Projects cadence preset UI fields onto a `MobileScheduleDraft`.
 * Preserves `sourceIntervalMs` when the user stayed on `custom` without editing
 * cadence so editing only prompt/name never silently drops an exotic interval.
 */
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

  // Custom cron mode
  return {
    ...base,
    runMode: 'recurring',
    cronExpr: cadence.cronExpr.trim(),
    intervalMinutes: '',
    intervalMinutesTouched: cadenceTouched,
  };
}

export function buildValidatedAutomationWriteInput(input: {
  draft: MobileScheduleDraft;
  cadence: AutomationCadenceState;
  cadenceTouched: boolean;
  localizer?: PresentationLocalizer;
  invalidClockMessage: string;
}): { ok: true; payload: RemoteScheduleWriteInput } | { ok: false; message: string; validation?: ScheduleDraftValidation } {
  const { draft, cadence, cadenceTouched, localizer, invalidClockMessage } = input;
  if ((cadence.preset === 'daily' || cadence.preset === 'weekdays') && !isValidClockText(cadence.clock)) {
    return { ok: false, message: invalidClockMessage };
  }
  const nextDraft = applyCadenceToScheduleDraft(draft, cadence, cadenceTouched);
  const validation = validateMobileScheduleDraft(nextDraft, localizer);
  if (validation) {
    return { ok: false, message: validation.message, validation };
  }
  const payload = buildMobileScheduleInput(nextDraft);
  if (cadence.preserveOneShot && !cadenceTouched && cadence.preset !== 'manual') {
    return {
      ok: true,
      payload: {
        ...payload,
        recurring: false,
        manual: false,
      },
    };
  }
  return { ok: true, payload };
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
      // Fallback to default timezone from createMobileScheduleDraft.
    }
  }
  return {
    draft,
    cadence: deriveAutomationCadenceState(schedule),
  };
}

export interface AutomationExecutorView {
  /** false = 这条自动化来自不支持查看执行体的旧电脑；状态名显示「不支持查看」。 */
  supported: boolean;
  state: import('@cindy/maker-shared/resident-executor').ResidentExecutorState;
  startedAt?: number;
  restartCount: number;
}

/** 仅持续运行自动化有执行体；旧宿主省略字段时 supported=false，不猜测。 */
export function deriveAutomationExecutor(
  schedule: Pick<RemoteSchedule, 'lifecycle' | 'residentExecutor'>,
): AutomationExecutorView | null {
  if (schedule.lifecycle !== 'resident') return null;
  const executor = schedule.residentExecutor;
  if (!executor) {
    return { supported: false, state: 'unknown', restartCount: 0 };
  }
  return {
    supported: true,
    state: executor.state,
    ...(typeof executor.startedAt === 'number' ? { startedAt: executor.startedAt } : {}),
    restartCount: typeof executor.restartCount === 'number' ? executor.restartCount : 0,
  };
}

/** 执行体已运行时长；用手机的时长文案，未开始计时返回 null。 */
export function formatExecutorUptime(
  startedAt: number | undefined,
  now: number,
  t: (key: string, options?: { count?: number }) => string,
): string | null {
  if (typeof startedAt !== 'number' || startedAt <= 0) return null;
  const minutes = Math.max(1, Math.floor((now - startedAt) / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours > 0) {
    return rest > 0
      ? `${t('automations.presentation.duration.hours', { count: hours })} ${t('automations.presentation.duration.minutes', { count: rest })}`
      : t('automations.presentation.duration.hours', { count: hours });
  }
  return t('automations.presentation.duration.minutes', { count: minutes });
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
