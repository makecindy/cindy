import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { WorkingPhase } from '../../../../shared/workingStatus';

export const COMPANION_AVATAR_STATES = ['idle', 'thinking', 'coding', 'done', 'oops'] as const;
export type CompanionAvatarState = (typeof COMPANION_AVATAR_STATES)[number];

export const COMPANION_AVATAR_DONE_MS = 3600;
export const COMPANION_AVATAR_OOPS_MS = 5200;
export const COMPANION_AVATAR_HOLD_LIMIT = 64;

export interface CompanionAvatarActivity {
  phase: string;
  workingPhase?: WorkingPhase;
  lastActivityAtMs?: number | null;
  gracefulStopState?: string;
  sessionId?: string | null;
  deviceId?: string | null;
  ownerId?: string | null;
  turnGeneration?: number | null;
  stream?: 'live' | 'snapshot';
  turnId?: string | null;
  eventId?: string | null;
}

export interface CompanionAvatarStateResolution {
  state: CompanionAvatarState;
  settlesAtMs: number | null;
}

export interface CompanionAvatarHold {
  key: string;
  observedAtMs: number;
  settlesAtMs: number;
  scope: string;
  state: CompanionAvatarState;
}

export function companionAvatarOwnerKey(companion: { id: string; deviceId?: string | null }): string {
  return companion.deviceId ? `${companion.deviceId}:${companion.id}` : companion.id;
}

const THINKING_PHASES: ReadonlySet<WorkingPhase> = new Set(['thinking', 'processing', 'compacting']);

const TERMINAL_HOLD_MS: Readonly<Partial<Record<CompanionAvatarState, number>>> = {
  done: COMPANION_AVATAR_DONE_MS,
  oops: COMPANION_AVATAR_OOPS_MS,
};

const IDLE: CompanionAvatarStateResolution = { state: 'idle', settlesAtMs: null };

interface CompanionAvatarConsumedEvent {
  turnId: string | null;
  state: CompanionAvatarState;
  liveEventId: string | null;
  snapshotEventId: string | null;
  hold: CompanionAvatarHold | null;
}

interface CompanionAvatarSessionRecord {
  phase: string;
  pendingTurn: boolean;
  pendingTurnId: string | null;
  pendingTurnLive: boolean;
  consumed: CompanionAvatarConsumedEvent | null;
}

let holdOwnerKey = '';
let holdRecords = new Map<string, CompanionAvatarSessionRecord>();

function terminalState(activity: CompanionAvatarActivity | null | undefined): 'done' | 'oops' | null {
  if (activity?.phase === 'completed') return 'done';
  return activity?.phase === 'error' ? 'oops' : null;
}

function terminalHoldMs(state: CompanionAvatarState): number {
  return TERMINAL_HOLD_MS[state] ?? 0;
}

function activitySinceMs(activity: CompanionAvatarActivity | null | undefined): number | null {
  const since = activity?.lastActivityAtMs;
  return typeof since === 'number' && Number.isFinite(since) ? since : null;
}

function activityMarker(activity: CompanionAvatarActivity | null | undefined): string | null {
  const generation = activity?.turnGeneration;
  if (typeof generation === 'number' && Number.isFinite(generation)) return `t${generation}`;
  const since = activitySinceMs(activity);
  return since === null ? null : `s${since}`;
}

export function companionAvatarScope(activity: CompanionAvatarActivity | null | undefined): string {
  const device = activity?.deviceId ? `device:${activity.deviceId}` : 'local';
  const session = activity?.sessionId || activity?.ownerId || '';
  return `${device}|${session}`;
}

function terminalHold(
  scope: string,
  state: CompanionAvatarState,
  marker: string,
  startMs: number,
): CompanionAvatarHold {
  return {
    key: `${scope}|${state}|${marker}`,
    observedAtMs: startMs,
    settlesAtMs: startMs + terminalHoldMs(state),
    scope,
    state,
  };
}

function eventMarker(live: boolean, turnId: string | null, eventId: string | null, nowMs: number): string {
  return `${live ? 'live' : 'snapshot'}:${turnId ?? '-'}:${eventId ?? '-'}:${nowMs}`;
}

function turnTimestamp(turnId: string | null): number | null {
  const match = turnId === null ? null : /^g(\d+)$/.exec(turnId);
  return match ? Number(match[1]) : null;
}

function isNewerTurn(turnId: string, knownTurnId: string | null): boolean {
  if (knownTurnId === null) return false;
  const next = turnTimestamp(turnId);
  const known = turnTimestamp(knownTurnId);
  if (next !== null && known !== null) return next > known;
  return turnId !== knownTurnId;
}

function scopedHoldRecords(): Map<string, CompanionAvatarSessionRecord> {
  const owner = getDataOwnerGeneration();
  const ownerKey = `${owner.dataOwnerId}:${owner.generation}`;
  if (ownerKey !== holdOwnerKey) {
    holdOwnerKey = ownerKey;
    holdRecords = new Map();
  }
  return holdRecords;
}

function touchHoldRecord(
  records: Map<string, CompanionAvatarSessionRecord>,
  scope: string,
): CompanionAvatarSessionRecord | null {
  const record = records.get(scope);
  if (!record) return null;
  records.delete(scope);
  records.set(scope, record);
  return record;
}

function sessionRecord(
  records: Map<string, CompanionAvatarSessionRecord>,
  scope: string,
  phase: string,
): CompanionAvatarSessionRecord {
  const known = touchHoldRecord(records, scope);
  if (known) return known;
  const created: CompanionAvatarSessionRecord = {
    phase,
    pendingTurn: false,
    pendingTurnId: null,
    pendingTurnLive: false,
    consumed: null,
  };
  records.set(scope, created);
  return created;
}

function trimHoldRecords(records: Map<string, CompanionAvatarSessionRecord>, nowMs: number): void {
  for (const record of records.values()) {
    if (record.consumed?.hold && record.consumed.hold.settlesAtMs <= nowMs) record.consumed.hold = null;
  }
  while (records.size > COMPANION_AVATAR_HOLD_LIMIT) {
    const oldest = records.keys().next().value;
    if (oldest === undefined) return;
    records.delete(oldest);
  }
}

function activeHold(hold: CompanionAvatarHold | null, nowMs: number): CompanionAvatarHold | null {
  return hold && hold.settlesAtMs > nowMs ? hold : null;
}

export function observeCompanionAvatarTerminal(
  previous: CompanionAvatarHold | null,
  activity: CompanionAvatarActivity | null | undefined,
  nowMs: number,
): CompanionAvatarHold | null {
  if (!activity) return previous;
  if (activity.gracefulStopState && activity.gracefulStopState !== 'none') return previous;
  const records = scopedHoldRecords();
  const scope = companionAvatarScope(activity);
  const record = sessionRecord(records, scope, activity.phase);
  const state = terminalState(activity);
  if (state === null) {
    const turnId = activity.turnId ?? null;
    const live = activity.stream === 'live';
    if (record.consumed === null) {
      record.pendingTurn = true;
      record.pendingTurnId = turnId;
      record.pendingTurnLive = live;
    } else if (live) {
      record.pendingTurn = true;
      record.pendingTurnId = null;
      record.pendingTurnLive = true;
    } else if (turnId !== null && record.consumed.turnId === null) {
      record.consumed.turnId = turnId;
    } else if (turnId !== null && isNewerTurn(turnId, record.consumed.turnId)) {
      record.pendingTurn = true;
      record.pendingTurnId = turnId;
      record.pendingTurnLive = false;
    }
    record.phase = activity.phase;
    trimHoldRecords(records, nowMs);
    return previous;
  }
  if (!activity.deviceId) {
    const marker = activityMarker(activity);
    const since = activitySinceMs(activity);
    const hold = marker === null || since === null
      ? null
      : terminalHold(scope, state, marker, Math.min(since, nowMs));
    record.phase = activity.phase;
    record.consumed = { turnId: marker, state, liveEventId: null, snapshotEventId: null, hold };
    trimHoldRecords(records, nowMs);
    return activeHold(hold, nowMs);
  }
  const live = activity.stream === 'live';
  const turnId = activity.turnId ?? null;
  const eventId = activity.eventId ?? null;
  record.phase = activity.phase;
  if (record.pendingTurn) {
    const consumedForSource = live ? record.consumed?.liveEventId ?? null : record.consumed?.snapshotEventId ?? null;
    const replayed = eventId !== null && consumedForSource === eventId;
    const unattributed = !live && eventId === null && record.pendingTurnLive && record.consumed !== null;
    if (replayed || unattributed) {
      trimHoldRecords(records, nowMs);
      return activeHold(record.consumed?.hold ?? null, nowMs);
    }
    const hold = terminalHold(scope, state, eventMarker(live, turnId, eventId, nowMs), nowMs);
    record.consumed = {
      turnId: record.pendingTurnId ?? turnId,
      state,
      liveEventId: live ? eventId : null,
      snapshotEventId: live ? null : eventId,
      hold,
    };
    record.pendingTurn = false;
    record.pendingTurnId = null;
    record.pendingTurnLive = false;
    trimHoldRecords(records, nowMs);
    return activeHold(hold, nowMs);
  }
  const consumed = record.consumed;
  if (consumed === null) {
    record.consumed = {
      turnId,
      state,
      liveEventId: live ? eventId : null,
      snapshotEventId: live ? null : eventId,
      hold: null,
    };
    trimHoldRecords(records, nowMs);
    return null;
  }
  const sameTurn = consumed.turnId === turnId || turnId === null || consumed.turnId === null;
  if (!sameTurn) {
    const hold = terminalHold(scope, state, eventMarker(live, turnId, eventId, nowMs), nowMs);
    record.consumed = {
      turnId,
      state,
      liveEventId: live ? eventId : null,
      snapshotEventId: live ? null : eventId,
      hold,
    };
    trimHoldRecords(records, nowMs);
    return activeHold(record.consumed.hold, nowMs);
  }
  if (consumed.turnId === null && turnId !== null) consumed.turnId = turnId;
  const knownEventId = live ? consumed.liveEventId : consumed.snapshotEventId;
  if (knownEventId === null) {
    if (consumed.state !== state) {
      consumed.state = state;
      consumed.hold = terminalHold(scope, state, eventMarker(live, turnId, eventId, nowMs), nowMs);
    }
    if (live) consumed.liveEventId = eventId;
    else consumed.snapshotEventId = eventId;
  } else if (eventId !== null && eventId !== knownEventId) {
    if (!live && consumed.liveEventId !== null && consumed.state === state) {
      consumed.snapshotEventId = eventId;
    } else {
      consumed.state = state;
      consumed.hold = terminalHold(scope, state, eventMarker(live, turnId, eventId, nowMs), nowMs);
      if (live) consumed.liveEventId = eventId;
      else consumed.snapshotEventId = eventId;
    }
  } else if (consumed.state !== state) {
    consumed.state = state;
    consumed.hold = terminalHold(scope, state, eventMarker(live, turnId, eventId, nowMs), nowMs);
  }
  trimHoldRecords(records, nowMs);
  return activeHold(consumed.hold, nowMs);
}

export function companionAvatarTerminalKey(activity: CompanionAvatarActivity | null | undefined): string | null {
  const state = terminalState(activity);
  if (state === null) return null;
  const record = touchHoldRecord(scopedHoldRecords(), companionAvatarScope(activity));
  return record?.consumed?.hold && record.consumed.hold.state === state ? record.consumed.hold.key : null;
}

function terminalResolution(
  state: CompanionAvatarState,
  activity: CompanionAvatarActivity,
  nowMs: number,
  hold: CompanionAvatarHold | null,
): CompanionAvatarStateResolution {
  if (hold && companionAvatarTerminalKey(activity) === hold.key) {
    return hold.settlesAtMs > nowMs ? { state, settlesAtMs: hold.settlesAtMs } : IDLE;
  }
  const since = activitySinceMs(activity);
  if (activity.deviceId || since === null) return IDLE;
  const settlesAtMs = Math.min(since, nowMs) + terminalHoldMs(state);
  return settlesAtMs > nowMs ? { state, settlesAtMs } : IDLE;
}

export function resolveCompanionAvatarState(
  activity: CompanionAvatarActivity | null | undefined,
  nowMs: number,
  hold: CompanionAvatarHold | null = null,
): CompanionAvatarStateResolution {
  if (!activity) return IDLE;
  if (activity.gracefulStopState && activity.gracefulStopState !== 'none') return IDLE;
  switch (activity.phase) {
    case 'running':
      return {
        state: !activity.workingPhase || THINKING_PHASES.has(activity.workingPhase) ? 'thinking' : 'coding',
        settlesAtMs: null,
      };
    case 'completed':
      return terminalResolution('done', activity, nowMs, hold);
    case 'error':
      return terminalResolution('oops', activity, nowMs, hold);
    default:
      return IDLE;
  }
}

export function companionAvatarSettleDelayMs(
  resolution: CompanionAvatarStateResolution,
  nowMs: number,
): number | null {
  if (resolution.settlesAtMs === null) return null;
  const remainingMs = resolution.settlesAtMs - nowMs;
  return Math.min(Math.max(remainingMs, 0), terminalHoldMs(resolution.state));
}

export function companionAvatarHoldStatsForTests(): { records: number; holds: number } {
  const records = scopedHoldRecords();
  let holds = 0;
  for (const record of records.values()) if (record.consumed?.hold) holds += 1;
  return { records: records.size, holds };
}

export function resetCompanionAvatarHoldsForTests(): void {
  const owner = getDataOwnerGeneration();
  holdOwnerKey = `${owner.dataOwnerId}:${owner.generation}`;
  holdRecords = new Map();
}

export function liveCompanionActivity<T extends CompanionAvatarActivity>(
  activities: readonly (T | null | undefined)[],
): T | null {
  const present = activities.filter((activity): activity is T => !!activity);
  const running = present.find((activity) => activity.phase === 'running');
  if (running) return running;
  return present.reduce<T | null>(
    (latest, activity) =>
      !latest || (activity.lastActivityAtMs ?? 0) > (latest.lastActivityAtMs ?? 0) ? activity : latest,
    null,
  );
}
