import type { AutoRelaunchBlockReason } from './updateAutoRelaunchPolicy';

export const SCHEDULED_RELAUNCH_MAX_CHECK_GAP_MS = 2 * 60 * 1000;
export const SCHEDULED_RELAUNCH_COUNTDOWN_MS = 60 * 1000;

export function nextScheduledRelaunchAtMs(hour: number, afterMs: number): number {
  const candidate = new Date(afterMs);
  candidate.setHours(hour, 0, 0, 0);
  if (candidate.getTime() <= afterMs) {
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(hour, 0, 0, 0);
  }
  return candidate.getTime();
}

export interface ScheduledRelaunchArm {
  hour: number;
  dueAtMs: number;
  checkedAtMs: number;
}

export type ScheduledRelaunchDecision = 'wait' | 'fire' | 'missed';

function armFrom(hour: number, nowMs: number): ScheduledRelaunchArm {
  return { hour, dueAtMs: nextScheduledRelaunchAtMs(hour, nowMs), checkedAtMs: nowMs };
}

export function stepScheduledRelaunch(
  arm: ScheduledRelaunchArm | null,
  hour: number | null,
  nowMs: number,
  maxCheckGapMs: number = SCHEDULED_RELAUNCH_MAX_CHECK_GAP_MS,
): { arm: ScheduledRelaunchArm | null; decision: ScheduledRelaunchDecision } {
  if (hour === null) return { arm: null, decision: 'wait' };
  if (!arm || arm.hour !== hour || nowMs < arm.checkedAtMs) {
    return { arm: armFrom(hour, nowMs), decision: 'wait' };
  }
  const dueAtMs = nextScheduledRelaunchAtMs(hour, arm.checkedAtMs);
  if (nowMs < dueAtMs) return { arm: { hour, dueAtMs, checkedAtMs: nowMs }, decision: 'wait' };
  const checkedContinuously = nowMs - arm.checkedAtMs <= maxCheckGapMs;
  return { arm: armFrom(hour, nowMs), decision: checkedContinuously ? 'fire' : 'missed' };
}

export interface ScheduledRelaunchReadinessInput {
  enabled: boolean;
  isDev: boolean;
  status: string;
  hasUserActionInstallBlocker: boolean;
  isRelaunching: boolean;
  requiresInteractiveAuth: boolean;
}

export function getScheduledRelaunchBlockReason(
  input: ScheduledRelaunchReadinessInput,
): AutoRelaunchBlockReason | null {
  if (!input.enabled) return 'disabled';
  if (input.isDev) return 'dev';
  if (input.status !== 'ready' || input.hasUserActionInstallBlocker) return 'not-ready';
  if (input.isRelaunching) return 'relaunching';
  if (input.requiresInteractiveAuth) return 'interactive-auth';
  return null;
}
