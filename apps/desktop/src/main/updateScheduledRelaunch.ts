import type { AutoRelaunchBlockReason } from './updateAutoRelaunchPolicy';

export const SCHEDULED_RELAUNCH_LATE_TOLERANCE_MS = 5 * 60 * 1000;
export const SCHEDULED_RELAUNCH_COUNTDOWN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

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
}

export type ScheduledRelaunchDecision = 'wait' | 'fire' | 'missed';

export function stepScheduledRelaunch(
  arm: ScheduledRelaunchArm | null,
  hour: number | null,
  nowMs: number,
  lateToleranceMs: number = SCHEDULED_RELAUNCH_LATE_TOLERANCE_MS,
): { arm: ScheduledRelaunchArm | null; decision: ScheduledRelaunchDecision } {
  if (hour === null) return { arm: null, decision: 'wait' };
  const clockMovedBackPastArm = arm !== null && arm.dueAtMs - nowMs > DAY_MS;
  if (!arm || arm.hour !== hour || clockMovedBackPastArm) {
    return { arm: { hour, dueAtMs: nextScheduledRelaunchAtMs(hour, nowMs) }, decision: 'wait' };
  }
  if (nowMs < arm.dueAtMs) return { arm, decision: 'wait' };
  const nextArm = { hour, dueAtMs: nextScheduledRelaunchAtMs(hour, nowMs) };
  return { arm: nextArm, decision: nowMs - arm.dueAtMs <= lateToleranceMs ? 'fire' : 'missed' };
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
