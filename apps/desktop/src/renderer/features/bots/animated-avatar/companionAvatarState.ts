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
  liveGeneration?: number | null;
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

type CompanionAvatarActivitySource = 'live' | 'snapshot' | 'local';

interface CompanionAvatarTerminalIdentity {
  id: string | null;
  state: CompanionAvatarState;
}

interface CompanionAvatarSessionRecord {
  phase: string;
  source: CompanionAvatarActivitySource | null;
  sourceGeneration: number;
  awaitingTerminal: boolean;
  terminal: CompanionAvatarTerminalIdentity | null;
  hold: CompanionAvatarHold | null;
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

function activitySource(activity: CompanionAvatarActivity): 'live' | 'snapshot' {
  return activity.stream === 'live' ? 'live' : 'snapshot';
}

function activityGeneration(activity: CompanionAvatarActivity, source: 'live' | 'snapshot'): number {
  return source === 'live' ? activity.liveGeneration ?? 0 : 0;
}

function eventMarker(
  source: CompanionAvatarActivitySource,
  generation: number,
  eventId: string | null,
  nowMs: number,
): string {
  return `${source}:${generation}:${eventId ?? '-'}:${nowMs}`;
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
    source: null,
    sourceGeneration: 0,
    awaitingTerminal: false,
    terminal: null,
    hold: null,
  };
  records.set(scope, created);
  return created;
}

function trimHoldRecords(records: Map<string, CompanionAvatarSessionRecord>, nowMs: number): void {
  for (const record of records.values()) {
    if (record.hold && record.hold.settlesAtMs <= nowMs) record.hold = null;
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
  record.phase = activity.phase;
  if (!activity.deviceId) {
    if (state === null) {
      record.source = 'local';
      record.sourceGeneration = 0;
      trimHoldRecords(records, nowMs);
      return previous;
    }
    const marker = activityMarker(activity);
    const since = activitySinceMs(activity);
    const hold = marker === null || since === null ? null : terminalHold(scope, state, marker, Math.min(since, nowMs));
    record.source = 'local';
    record.sourceGeneration = 0;
    record.terminal = marker === null ? null : { id: marker, state };
    record.hold = hold;
    record.awaitingTerminal = false;
    trimHoldRecords(records, nowMs);
    return activeHold(hold, nowMs);
  }
  const source = activitySource(activity);
  const generation = activityGeneration(activity, source);
  const switched = record.source !== source || record.sourceGeneration !== generation;
  if (switched) {
    record.source = source;
    record.sourceGeneration = generation;
    record.awaitingTerminal = false;
    record.terminal = null;
  }
  if (state === null) {
    if (activity.phase === 'running') {
      record.awaitingTerminal = true;
      record.hold = null;
    }
    trimHoldRecords(records, nowMs);
    return previous;
  }
  const eventId = activity.eventId ?? null;
  if (switched) {
    record.terminal = { id: eventId, state };
    record.awaitingTerminal = false;
    const continued = record.hold && record.hold.state === state ? activeHold(record.hold, nowMs) : null;
    if (!continued) record.hold = null;
    trimHoldRecords(records, nowMs);
    return continued;
  }
  const known = record.terminal;
  if (record.awaitingTerminal) {
    record.awaitingTerminal = false;
    if (state === 'done' && known !== null && eventId !== null && known.id === eventId && known.state === state) {
      record.terminal = { id: eventId, state };
      trimHoldRecords(records, nowMs);
      return activeHold(record.hold, nowMs);
    }
    const hold = terminalHold(scope, state, eventMarker(source, generation, eventId, nowMs), nowMs);
    record.terminal = { id: eventId, state };
    record.hold = hold;
    trimHoldRecords(records, nowMs);
    return activeHold(hold, nowMs);
  }
  if (known !== null && known.id === eventId && known.state === state) {
    record.terminal = { id: eventId, state };
    trimHoldRecords(records, nowMs);
    return activeHold(record.hold, nowMs);
  }
  if (eventId === null) {
    record.terminal = { id: null, state };
    trimHoldRecords(records, nowMs);
    return activeHold(record.hold, nowMs);
  }
  const hold = terminalHold(scope, state, eventMarker(source, generation, eventId, nowMs), nowMs);
  record.terminal = { id: eventId, state };
  record.hold = hold;
  trimHoldRecords(records, nowMs);
  return activeHold(hold, nowMs);
}

export function companionAvatarTerminalKey(activity: CompanionAvatarActivity | null | undefined): string | null {
  const state = terminalState(activity);
  if (state === null || !activity) return null;
  const record = touchHoldRecord(scopedHoldRecords(), companionAvatarScope(activity));
  if (!record) return null;
  const source = activity.deviceId ? activitySource(activity) : 'local';
  const generation = activity.deviceId ? activityGeneration(activity, source === 'live' ? 'live' : 'snapshot') : 0;
  if (record.source !== source || record.sourceGeneration !== generation) return null;
  return record.hold && record.hold.state === state ? record.hold.key : null;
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
  for (const record of records.values()) if (record.hold) holds += 1;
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
