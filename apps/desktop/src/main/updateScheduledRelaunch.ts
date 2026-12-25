import type { AutoRelaunchBlockReason } from './updateAutoRelaunchPolicy';
import type { ScheduledRelaunchSetting } from '../shared/scheduledRelaunch';

export const SCHEDULED_RELAUNCH_MAX_CHECK_GAP_MS = 2 * 60 * 1000;
export const SCHEDULED_RELAUNCH_COUNTDOWN_MS = 60 * 1000;
export const SCHEDULED_RELAUNCH_COUNTDOWN_SLEEP_SLACK_MS = 30 * 1000;

export function sleptDuringScheduledRelaunchCountdown(
  startedAtMs: number,
  nowMs: number,
  countdownMs = SCHEDULED_RELAUNCH_COUNTDOWN_MS,
): boolean {
  return nowMs - startedAtMs > countdownMs + SCHEDULED_RELAUNCH_COUNTDOWN_SLEEP_SLACK_MS;
}

export function nextScheduledRelaunchAtMs(setting: ScheduledRelaunchSetting, afterMs: number): number {
  const candidate = new Date(afterMs);
  candidate.setHours(setting.hour, 0, 0, 0);
  for (let offset = 0; offset <= 7; offset += 1) {
    if (candidate.getTime() > afterMs && setting.weekdays.includes(candidate.getDay())) {
      return candidate.getTime();
    }
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(setting.hour, 0, 0, 0);
  }
  return candidate.getTime();
}

export interface ScheduledRelaunchArm {
  key: string;
  dueAtMs: number;
  checkedAtMs: number;
}

export type ScheduledRelaunchDecision = 'wait' | 'fire' | 'missed';

export function scheduledRelaunchSettingKey(setting: ScheduledRelaunchSetting): string {
  return `${setting.hour}@${setting.weekdays.join(',')}`;
}

function armFrom(setting: ScheduledRelaunchSetting, nowMs: number): ScheduledRelaunchArm {
  return { key: scheduledRelaunchSettingKey(setting), dueAtMs: nextScheduledRelaunchAtMs(setting, nowMs), checkedAtMs: nowMs };
}

export function stepScheduledRelaunch(
  arm: ScheduledRelaunchArm | null,
  setting: ScheduledRelaunchSetting | null,
  nowMs: number,
  options: { suspendedAtMs?: number | null; maxCheckGapMs?: number } = {},
): { arm: ScheduledRelaunchArm | null; decision: ScheduledRelaunchDecision } {
  if (setting === null) return { arm: null, decision: 'wait' };
  if (!arm || arm.key !== scheduledRelaunchSettingKey(setting) || nowMs < arm.checkedAtMs) {
    return { arm: armFrom(setting, nowMs), decision: 'wait' };
  }
  const dueAtMs = nextScheduledRelaunchAtMs(setting, arm.checkedAtMs);
  if (nowMs < dueAtMs) return { arm: { key: arm.key, dueAtMs, checkedAtMs: nowMs }, decision: 'wait' };
  const maxCheckGapMs = options.maxCheckGapMs ?? SCHEDULED_RELAUNCH_MAX_CHECK_GAP_MS;
  const sleptSinceLastCheck = options.suspendedAtMs != null && options.suspendedAtMs >= arm.checkedAtMs;
  const checkedContinuously = nowMs - arm.checkedAtMs <= maxCheckGapMs && !sleptSinceLastCheck;
  return { arm: armFrom(setting, nowMs), decision: checkedContinuously ? 'fire' : 'missed' };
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
