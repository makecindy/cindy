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

export function companionAvatarOwnerKey(companion: { id: string; deviceId?: string | null }): string {
  return companion.deviceId ? `${companion.deviceId}:${companion.id}` : companion.id;
}

const THINKING_PHASES: ReadonlySet<WorkingPhase> = new Set(['thinking', 'processing', 'compacting']);

const IDLE: CompanionAvatarStateResolution = { state: 'idle', settlesAtMs: null };

function transient(state: CompanionAvatarState, since: number | null | undefined, holdMs: number, nowMs: number) {
  if (since === null || since === undefined) return IDLE;
  const settlesAtMs = since + holdMs;
  return settlesAtMs > nowMs ? { state, settlesAtMs } : IDLE;
}

export function resolveCompanionAvatarState(
  activity: CompanionAvatarActivity | null | undefined,
  nowMs: number,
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
      return transient('done', activity.lastActivityAtMs, COMPANION_AVATAR_DONE_MS, nowMs);
    case 'error':
      return transient('oops', activity.lastActivityAtMs, COMPANION_AVATAR_OOPS_MS, nowMs);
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
