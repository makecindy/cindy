import type { WorkingPhase } from '../../../../shared/workingStatus';

export const COMPANION_AVATAR_STATES = ['idle', 'thinking', 'coding', 'done', 'oops'] as const;
export type CompanionAvatarState = (typeof COMPANION_AVATAR_STATES)[number];

export const COMPANION_AVATAR_DONE_MS = 3600;
export const COMPANION_AVATAR_OOPS_MS = 5200;

export interface CompanionAvatarActivity {
  phase: string;
  workingPhase?: WorkingPhase;
  lastActivityAtMs?: number | null;
  gracefulStopState?: string;
}

export interface CompanionAvatarStateResolution {
  state: CompanionAvatarState;
  settlesAtMs: number | null;
}

export interface CompanionAvatarHold {
  key: string;
  observedAtMs: number;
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

function activityTimestampMs(activity: CompanionAvatarActivity | null | undefined): number | null {
  const since = activity?.lastActivityAtMs;
  return typeof since === 'number' && Number.isFinite(since) ? since : null;
}

function terminalState(activity: CompanionAvatarActivity | null | undefined): 'done' | 'oops' | null {
  if (activity?.phase === 'completed') return 'done';
  return activity?.phase === 'error' ? 'oops' : null;
}

export function companionAvatarTerminalKey(activity: CompanionAvatarActivity | null | undefined): string | null {
  const state = terminalState(activity);
  const since = activityTimestampMs(activity);
  return state === null || since === null ? null : `${state}:${since}`;
}

export function observeCompanionAvatarTerminal(
  previous: CompanionAvatarHold | null,
  activity: CompanionAvatarActivity | null | undefined,
  nowMs: number,
): CompanionAvatarHold | null {
  const key = companionAvatarTerminalKey(activity);
  if (key === null) return previous;
  return previous?.key === key ? previous : { key, observedAtMs: nowMs };
}

export function companionAvatarSettleDelayMs(
  resolution: CompanionAvatarStateResolution,
  nowMs: number,
): number | null {
  if (resolution.settlesAtMs === null) return null;
  const remainingMs = resolution.settlesAtMs - nowMs;
  return Math.min(Math.max(remainingMs, 0), TERMINAL_HOLD_MS[resolution.state] ?? 0);
}

function transient(
  state: CompanionAvatarState,
  since: number | null,
  holdMs: number,
  nowMs: number,
  observedAtMs: number | null,
) {
  if (since === null) return IDLE;
  const startMs = Math.min(since, nowMs, observedAtMs ?? Number.POSITIVE_INFINITY);
  const settlesAtMs = startMs + holdMs;
  return settlesAtMs > nowMs ? { state, settlesAtMs } : IDLE;
}

export function resolveCompanionAvatarState(
  activity: CompanionAvatarActivity | null | undefined,
  nowMs: number,
  hold: CompanionAvatarHold | null = null,
): CompanionAvatarStateResolution {
  if (!activity) return IDLE;
  if (activity.gracefulStopState && activity.gracefulStopState !== 'none') return IDLE;
  const observedAtMs = hold && hold.key === companionAvatarTerminalKey(activity) ? hold.observedAtMs : null;
  switch (activity.phase) {
    case 'running':
      return {
        state: !activity.workingPhase || THINKING_PHASES.has(activity.workingPhase) ? 'thinking' : 'coding',
        settlesAtMs: null,
      };
    case 'completed':
      return transient('done', activityTimestampMs(activity), COMPANION_AVATAR_DONE_MS, nowMs, observedAtMs);
    case 'error':
      return transient('oops', activityTimestampMs(activity), COMPANION_AVATAR_OOPS_MS, nowMs, observedAtMs);
    default:
      return IDLE;
  }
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
