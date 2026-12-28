export const SCHEDULE_CHANGE_MAX_TEAMMATES = 4;

export type SchedulerEvent =
  | { type: 'fired'; scheduleId: string; runId: string; lastFiredAt?: number }
  | { type: 'completed'; scheduleId: string; runId: string; sessionId: string }
  | { type: 'failed'; scheduleId: string; runId: string; error: string; sessionId?: string; silenced?: boolean }
  | {
      type: 'deferred';
      scheduleId: string;
      runId: string;
      revertedFire?: { firedAt: number; lastFiredAt?: number };
    }
  | {
      type: 'skipped';
      scheduleId: string;
      runId: string;
      sessionId: string;
      lastFiredAt?: number;
      lastFinishedAt?: number;
      nextFireAt?: number;
      preRunCheckSucceeded?: boolean;
    }
  | { type: 'session-bound'; scheduleId: string; runId: string; sessionId: string }
  | { type: 'changed'; scheduleId: string; skippedRunId?: string; projectTeammateIds?: string[] | null }
  | { type: 'read'; scheduleId: string }
  | { type: 'all-read' }
  | { type: 'ready' }
  | { type: 'runtime-state' }
  | { type: 'silenced' | 'notified'; scheduleId: string; runId: string };

export type SchedulerEventType = SchedulerEvent['type'];
export type NormalizedSchedulerEvent = SchedulerEvent | { type: 'unknown'; rawType: string | null };
export type ScheduleRunRefreshIntent =
  | { mode: 'none' }
  | { mode: 'all' }
  | { mode: 'schedule'; scheduleId: string };
export type ScheduleUnreadImpact = 'none' | 'may-increase' | 'may-clear-schedule' | 'clear-all';
export type ScheduleRunPatchStatus = 'running' | 'terminal' | 'deferred' | 'read' | 'bound' | 'unknown';

export interface ScheduleEventRunPatch {
  scheduleId: string | null;
  runId: string | null;
  sessionId: string | null;
  status: ScheduleRunPatchStatus;
}

export interface ScheduleEventRefreshIntent {
  runRefresh: ScheduleRunRefreshIntent;
  scheduleList: boolean;
  sessionIndex: boolean;
  unreadSummary: boolean;
}

export interface ScheduleEventProjection {
  event: NormalizedSchedulerEvent;
  refresh: ScheduleEventRefreshIntent;
  runPatch: ScheduleEventRunPatch;
  unreadImpact: ScheduleUnreadImpact;
}

export function normalizeSchedulerEvent(value: unknown): NormalizedSchedulerEvent {
  if (!isRecord(value)) return { type: 'unknown', rawType: null };
  const type = readString(value.type);
  switch (type) {
    case 'fired': {
      const scheduleId = readString(value.scheduleId);
      const runId = readString(value.runId);
      if (!scheduleId || !runId) return unknownEvent(type);
      const lastFiredAt = readFiniteNumber(value.lastFiredAt);
      return { type, scheduleId, runId, ...(lastFiredAt !== undefined ? { lastFiredAt } : {}) };
    }
    case 'deferred': {
      const scheduleId = readString(value.scheduleId);
      const runId = readString(value.runId);
      if (!scheduleId || !runId) return unknownEvent(type);
      const revertedFire = readRevertedFire(value.revertedFire);
      return { type, scheduleId, runId, ...(revertedFire ? { revertedFire } : {}) };
    }
    case 'silenced':
    case 'notified': {
      const scheduleId = readString(value.scheduleId);
      const runId = readString(value.runId);
      return scheduleId && runId ? { type, scheduleId, runId } : unknownEvent(type);
    }
    case 'completed':
    case 'session-bound': {
      const scheduleId = readString(value.scheduleId);
      const runId = readString(value.runId);
      const sessionId = type === 'completed' && value.sessionId === '' ? '' : readString(value.sessionId);
      return scheduleId && runId && sessionId !== null ? { type, scheduleId, runId, sessionId } : unknownEvent(type);
    }
    case 'failed': {
      const scheduleId = readString(value.scheduleId);
      const runId = readString(value.runId);
      if (!scheduleId || !runId) return unknownEvent(type);
      const sessionId = readString(value.sessionId);
      const silenced = value.silenced === true;
      return {
        type,
        scheduleId,
        runId,
        error: readString(value.error) ?? '',
        ...(sessionId ? { sessionId } : {}),
        ...(silenced ? { silenced: true } : {}),
      };
    }
    case 'skipped': {
      const scheduleId = readString(value.scheduleId);
      const runId = readString(value.runId);
      if (!scheduleId || !runId) return unknownEvent(type);
      const lastFiredAt = readFiniteNumber(value.lastFiredAt);
      const lastFinishedAt = readFiniteNumber(value.lastFinishedAt);
      const nextFireAt = readFiniteNumber(value.nextFireAt);
      const preRunCheckSucceeded = value.preRunCheckSucceeded === true;
      return {
        type,
        scheduleId,
        runId,
        sessionId: readString(value.sessionId) ?? '',
        ...(lastFiredAt !== undefined ? { lastFiredAt } : {}),
        ...(lastFinishedAt !== undefined ? { lastFinishedAt } : {}),
        ...(nextFireAt !== undefined ? { nextFireAt } : {}),
        ...(preRunCheckSucceeded ? { preRunCheckSucceeded: true } : {}),
      };
    }
    case 'changed': {
      const scheduleId = readString(value.scheduleId);
      if (!scheduleId) return unknownEvent(type);
      const skippedRunId = readString(value.skippedRunId);
      const ids = value.projectTeammateIds;
      const projectTeammateIds = ids === null ? null
        : Array.isArray(ids) && ids.length > 0 && ids.length <= SCHEDULE_CHANGE_MAX_TEAMMATES
          && ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200)
          ? [...new Set(ids as string[])] : undefined;
      return { type, scheduleId, ...(skippedRunId ? { skippedRunId } : {}),
        ...(projectTeammateIds !== undefined ? { projectTeammateIds } : {}) };
    }
    case 'read': {
      const scheduleId = readString(value.scheduleId);
      return scheduleId ? { type, scheduleId } : unknownEvent(type);
    }
    case 'all-read':
    case 'ready':
    case 'runtime-state':
      return { type };
    default:
      return unknownEvent(type);
  }
}

export function isPatchableSkippedScheduleEvent(
  event: NormalizedSchedulerEvent,
): event is Extract<SchedulerEvent, { type: 'skipped' }> & {
  lastFinishedAt: number;
  nextFireAt: number;
} {
  return (
    event.type === 'skipped' &&
    event.sessionId === '' &&
    event.lastFinishedAt !== undefined &&
    event.nextFireAt !== undefined
  );
}

export function isScheduleTimingOlderThanRun(
  timing: Pick<Extract<SchedulerEvent, { type: 'skipped' }>, 'lastFinishedAt' | 'lastFiredAt'>,
  runAt: number | undefined,
): boolean {
  const timingAt = timing.lastFinishedAt ?? timing.lastFiredAt;
  return timingAt !== undefined && runAt !== undefined && timingAt < runAt;
}

export function projectScheduleEvent(value: unknown): ScheduleEventProjection {
  return projectNormalizedScheduleEvent(normalizeSchedulerEvent(value));
}

export function projectNormalizedScheduleEvent(event: NormalizedSchedulerEvent): ScheduleEventProjection {
  switch (event.type) {
    case 'ready':
      return projection(event, {
        runRefresh: { mode: 'none' },
        scheduleList: true,
        sessionIndex: true,
        unreadSummary: false,
      }, 'none', runPatch(null, null, null, 'unknown'));
    case 'changed':
      return projection(event, {
        runRefresh: { mode: 'schedule', scheduleId: event.scheduleId },
        scheduleList: true,
        sessionIndex: true,
        unreadSummary: true,
      }, 'none', runPatch(event.scheduleId, null, null, 'unknown'));
    case 'fired':
      return projection(event, {
        runRefresh: { mode: 'schedule', scheduleId: event.scheduleId },
        scheduleList: event.lastFiredAt !== undefined,
        sessionIndex: true,
        unreadSummary: false,
      }, 'none', runPatch(event.scheduleId, event.runId, null, 'running'));
    case 'deferred':
      return projection(event, {
        runRefresh: { mode: 'schedule', scheduleId: event.scheduleId },
        scheduleList: event.revertedFire !== undefined,
        sessionIndex: false,
        unreadSummary: false,
      }, 'none', runPatch(event.scheduleId, event.runId, null, 'deferred'));
    case 'completed':
      return projection(event, {
        runRefresh: { mode: 'schedule', scheduleId: event.scheduleId },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: true,
      }, 'may-increase', runPatch(event.scheduleId, event.runId, event.sessionId || null, 'terminal'));
    case 'skipped': {
      const patchable = isPatchableSkippedScheduleEvent(event);
      return projection(event, {
        runRefresh: { mode: 'schedule', scheduleId: event.scheduleId },
        scheduleList: false,
        sessionIndex: !patchable,
        unreadSummary: !patchable && event.preRunCheckSucceeded === true,
      }, 'none', runPatch(event.scheduleId, event.runId, event.sessionId || null, 'terminal'));
    }
    case 'failed': {
      const silenced = event.silenced === true;
      return projection(event, {
        runRefresh: { mode: 'schedule', scheduleId: event.scheduleId },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: !silenced,
      }, silenced ? 'none' : 'may-increase', runPatch(event.scheduleId, event.runId, event.sessionId ?? null, 'terminal'));
    }
    case 'session-bound':
      return projection(event, {
        runRefresh: { mode: 'schedule', scheduleId: event.scheduleId },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: false,
      }, 'none', runPatch(event.scheduleId, event.runId, event.sessionId, 'bound'));
    case 'read':
      return projection(event, {
        runRefresh: { mode: 'schedule', scheduleId: event.scheduleId },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: true,
      }, 'may-clear-schedule', runPatch(event.scheduleId, null, null, 'read'));
    case 'all-read':
      return projection(event, {
        runRefresh: { mode: 'all' },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: true,
      }, 'clear-all', runPatch(null, null, null, 'read'));
    case 'silenced':
    case 'notified':
    case 'runtime-state':
      return projection(event, {
        runRefresh: { mode: 'none' },
        scheduleList: false,
        sessionIndex: false,
        unreadSummary: false,
      }, 'none', runPatch(null, null, null, 'unknown'));
    case 'unknown':
      return projection(event, {
        runRefresh: { mode: 'all' },
        scheduleList: true,
        sessionIndex: true,
        unreadSummary: true,
      }, 'none', runPatch(null, null, null, 'unknown'));
  }
}

export function shouldRefreshRunsForSchedule(
  intent: ScheduleRunRefreshIntent,
  selectedScheduleId: string | null | undefined,
): boolean {
  if (!selectedScheduleId) return false;
  if (intent.mode === 'all') return true;
  return intent.mode === 'schedule' && intent.scheduleId === selectedScheduleId;
}

function projection(
  event: NormalizedSchedulerEvent,
  refresh: ScheduleEventRefreshIntent,
  unreadImpact: ScheduleUnreadImpact,
  runPatch: ScheduleEventRunPatch,
): ScheduleEventProjection {
  return { event, refresh, runPatch, unreadImpact };
}

function runPatch(
  scheduleId: string | null,
  runId: string | null,
  sessionId: string | null,
  status: ScheduleRunPatchStatus,
): ScheduleEventRunPatch {
  return { scheduleId, runId, sessionId, status };
}

function unknownEvent(rawType: string | null): NormalizedSchedulerEvent {
  return { type: 'unknown', rawType };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readRevertedFire(value: unknown): { firedAt: number; lastFiredAt?: number } | undefined {
  if (!isRecord(value)) return undefined;
  const firedAt = readFiniteNumber(value.firedAt);
  if (firedAt === undefined) return undefined;
  if (value.lastFiredAt !== undefined && readFiniteNumber(value.lastFiredAt) === undefined) return undefined;
  const lastFiredAt = readFiniteNumber(value.lastFiredAt);
  return { firedAt, ...(lastFiredAt !== undefined ? { lastFiredAt } : {}) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
