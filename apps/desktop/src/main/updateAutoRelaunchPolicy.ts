import { isHourInAutoUpdateWindow, type AutoUpdateWindow } from '@cindy/device-link';
import type { UpdateSystemIdleState } from './updateRelaunchSafety';

export const AUTO_UPDATE_IDLE_THRESHOLD_SECONDS = 10 * 60;
export const AUTO_UPDATE_RESUME_COOLDOWN_MS = 60 * 1000;
export const AUTO_UPDATE_BUSY_QUIET_PERIOD_MS = 60 * 1000;

export type AutoRelaunchBlockReason =
  | 'disabled'
  | 'dev'
  | 'not-ready'
  | 'relaunching'
  | 'outside-update-window'
  | 'busy'
  | 'recent-busy'
  | 'recent-resume'
  | 'user-active'
  | 'screen-state-unknown'
  | 'interactive-auth';

export interface AutoRelaunchReadinessInput {
  enabled: boolean;
  isDev: boolean;
  status: string;
  isRelaunching: boolean;
  hasBusyTasks: boolean;
  idleTimeSeconds: number;
  idleState: UpdateSystemIdleState;
  nowMs: number;
  lastBusyAtMs: number | null;
  lastResumeAtMs: number | null;
  idleThresholdSeconds?: number;
  busyQuietPeriodMs?: number;
  resumeCooldownMs?: number;
  requiresInteractiveAuth?: boolean;
  autoUpdateWindow?: AutoUpdateWindow | null;
  localHour?: number;
}

export function getAutoRelaunchBlockReason(
  input: AutoRelaunchReadinessInput,
): AutoRelaunchBlockReason | null {
  const idleThresholdSeconds = input.idleThresholdSeconds ?? AUTO_UPDATE_IDLE_THRESHOLD_SECONDS;
  const busyQuietPeriodMs = input.busyQuietPeriodMs ?? AUTO_UPDATE_BUSY_QUIET_PERIOD_MS;
  const resumeCooldownMs = input.resumeCooldownMs ?? AUTO_UPDATE_RESUME_COOLDOWN_MS;

  if (!input.enabled) return 'disabled';
  if (input.requiresInteractiveAuth) return 'interactive-auth';
  if (input.isDev) return 'dev';
  if (input.status !== 'ready') return 'not-ready';
  if (input.isRelaunching) return 'relaunching';
  if (input.autoUpdateWindow) {
    const localHour = input.localHour ?? new Date(input.nowMs).getHours();
    if (!isHourInAutoUpdateWindow(localHour, input.autoUpdateWindow)) {
      return 'outside-update-window';
    }
  }
  if (input.hasBusyTasks) return 'busy';
  if (input.lastBusyAtMs !== null && input.nowMs - input.lastBusyAtMs < busyQuietPeriodMs) {
    return 'recent-busy';
  }
  if (
    input.lastResumeAtMs !== null
    && input.nowMs - input.lastResumeAtMs < resumeCooldownMs
  ) {
    return 'recent-resume';
  }
  if (input.idleState === 'unknown') return 'screen-state-unknown';
  if (input.idleState === 'active') return 'user-active';
  if (input.idleTimeSeconds < idleThresholdSeconds) return 'user-active';
  return null;
}
