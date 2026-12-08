import { describe, expect, it } from 'vitest';

import {
  getScheduledRelaunchBlockReason,
  nextScheduledRelaunchAtMs,
  SCHEDULED_RELAUNCH_LATE_TOLERANCE_MS,
  stepScheduledRelaunch,
  type ScheduledRelaunchReadinessInput,
} from '../updateScheduledRelaunch';
import {
  formatScheduledRelaunchHour,
  parseScheduledRelaunchHour,
} from '../../shared/scheduledRelaunchHour';

const at = (hour: number, minute = 0, day = 8) => new Date(2026, 11, day, hour, minute, 0).getTime();

describe('scheduled relaunch hour', () => {
  it('accepts only whole local hours', () => {
    expect(parseScheduledRelaunchHour(0)).toBe(0);
    expect(parseScheduledRelaunchHour(23)).toBe(23);
    expect(parseScheduledRelaunchHour(24)).toBeNull();
    expect(parseScheduledRelaunchHour(-1)).toBeNull();
    expect(parseScheduledRelaunchHour(3.5)).toBeNull();
    expect(parseScheduledRelaunchHour('3')).toBeNull();
    expect(parseScheduledRelaunchHour(null)).toBeNull();
  });

  it('formats the hour as a clock time', () => {
    expect(formatScheduledRelaunchHour(3)).toBe('03:00');
    expect(formatScheduledRelaunchHour(23)).toBe('23:00');
  });

  it('picks the next occurrence strictly after now', () => {
    expect(nextScheduledRelaunchAtMs(3, at(2, 59))).toBe(at(3));
    expect(nextScheduledRelaunchAtMs(3, at(3))).toBe(at(3, 0, 9));
    expect(nextScheduledRelaunchAtMs(3, at(14))).toBe(at(3, 0, 9));
  });
});

describe('stepScheduledRelaunch', () => {
  it('stays idle while the switch is off', () => {
    expect(stepScheduledRelaunch({ hour: 3, dueAtMs: at(3) }, null, at(3))).toEqual({ arm: null, decision: 'wait' });
  });

  it('arms for the next occurrence before it can fire', () => {
    expect(stepScheduledRelaunch(null, 3, at(3))).toEqual({
      arm: { hour: 3, dueAtMs: at(3, 0, 9) },
      decision: 'wait',
    });
  });

  it('fires once when the scheduled time arrives and re-arms for the next day', () => {
    const armed = stepScheduledRelaunch(null, 3, at(2, 59)).arm;
    expect(stepScheduledRelaunch(armed, 3, at(2, 59) + 30_000)).toMatchObject({ decision: 'wait' });
    const fired = stepScheduledRelaunch(armed, 3, at(3, 0));
    expect(fired).toEqual({ arm: { hour: 3, dueAtMs: at(3, 0, 9) }, decision: 'fire' });
    expect(stepScheduledRelaunch(fired.arm, 3, at(3, 0) + 30_000).decision).toBe('wait');
  });

  it('still fires when the check runs a little late', () => {
    const armed = { hour: 3, dueAtMs: at(3) };
    expect(stepScheduledRelaunch(armed, 3, at(3) + SCHEDULED_RELAUNCH_LATE_TOLERANCE_MS).decision).toBe('fire');
  });

  it('skips the day instead of catching up after a long gap such as sleep', () => {
    const armed = { hour: 3, dueAtMs: at(3) };
    expect(stepScheduledRelaunch(armed, 3, at(3, 10))).toEqual({
      arm: { hour: 3, dueAtMs: at(3, 0, 9) },
      decision: 'missed',
    });
  });

  it('re-arms when the hour changes', () => {
    const armed = { hour: 3, dueAtMs: at(3) };
    expect(stepScheduledRelaunch(armed, 5, at(3, 1))).toEqual({ arm: { hour: 5, dueAtMs: at(5) }, decision: 'wait' });
  });

  it('re-arms when the clock moved back by more than a day', () => {
    const armed = { hour: 3, dueAtMs: at(3, 0, 12) };
    expect(stepScheduledRelaunch(armed, 3, at(2, 0))).toEqual({ arm: { hour: 3, dueAtMs: at(3) }, decision: 'wait' });
  });
});

describe('getScheduledRelaunchBlockReason', () => {
  const READY: ScheduledRelaunchReadinessInput = {
    enabled: true,
    isDev: false,
    status: 'ready',
    hasUserActionInstallBlocker: false,
    isRelaunching: false,
    requiresInteractiveAuth: false,
  };
  const check = (patch: Partial<ScheduledRelaunchReadinessInput> = {}) =>
    getScheduledRelaunchBlockReason({ ...READY, ...patch });

  it('allows a staged update without checking idle or busy state', () => {
    expect(check()).toBeNull();
  });

  it('blocks for the same safety reasons as other unattended installs', () => {
    expect(check({ enabled: false })).toBe('disabled');
    expect(check({ isDev: true })).toBe('dev');
    expect(check({ status: 'downloading' })).toBe('not-ready');
    expect(check({ status: 'superseding' })).toBe('not-ready');
    expect(check({ hasUserActionInstallBlocker: true })).toBe('not-ready');
    expect(check({ isRelaunching: true })).toBe('relaunching');
    expect(check({ requiresInteractiveAuth: true })).toBe('interactive-auth');
  });
});
