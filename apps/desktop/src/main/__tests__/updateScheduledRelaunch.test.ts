import { afterEach, describe, expect, it } from 'vitest';

import {
  getScheduledRelaunchBlockReason,
  nextScheduledRelaunchAtMs,
  SCHEDULED_RELAUNCH_MAX_CHECK_GAP_MS,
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
  const originalTimeZone = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTimeZone;
  });

  it('stays idle while the switch is off', () => {
    expect(stepScheduledRelaunch({ hour: 3, dueAtMs: at(3), checkedAtMs: at(2, 59) }, null, at(3)))
      .toEqual({ arm: null, decision: 'wait' });
  });

  it('arms for the next occurrence before it can fire', () => {
    expect(stepScheduledRelaunch(null, 3, at(3))).toEqual({
      arm: { hour: 3, dueAtMs: at(3, 0, 9), checkedAtMs: at(3) },
      decision: 'wait',
    });
  });

  it('fires once when regular checks reach the scheduled time and re-arms for the next day', () => {
    const armed = stepScheduledRelaunch(null, 3, at(2, 59)).arm;
    const beforeDue = stepScheduledRelaunch(armed, 3, at(2, 59) + 30_000);
    expect(beforeDue.decision).toBe('wait');
    const fired = stepScheduledRelaunch(beforeDue.arm, 3, at(3) + 30_000);
    expect(fired).toEqual({ arm: { hour: 3, dueAtMs: at(3, 0, 9), checkedAtMs: at(3) + 30_000 }, decision: 'fire' });
    expect(stepScheduledRelaunch(fired.arm, 3, at(3) + 60_000).decision).toBe('wait');
  });

  it('still fires when a check is a little late', () => {
    const armed = { hour: 3, dueAtMs: at(3), checkedAtMs: at(2, 59, 8) };
    expect(stepScheduledRelaunch(armed, 3, at(2, 59) + SCHEDULED_RELAUNCH_MAX_CHECK_GAP_MS).decision).toBe('fire');
  });

  it('skips the day when the computer slept across the scheduled time, even for a short sleep', () => {
    const armed = { hour: 3, dueAtMs: at(3), checkedAtMs: at(2, 59) };
    expect(stepScheduledRelaunch(armed, 3, at(3, 2))).toEqual({
      arm: { hour: 3, dueAtMs: at(3, 0, 9), checkedAtMs: at(3, 2) },
      decision: 'missed',
    });
    expect(stepScheduledRelaunch(armed, 3, at(3, 10)).decision).toBe('missed');
  });

  it('re-arms when the hour changes', () => {
    const armed = { hour: 3, dueAtMs: at(3), checkedAtMs: at(2, 59) };
    expect(stepScheduledRelaunch(armed, 5, at(3, 1))).toEqual({
      arm: { hour: 5, dueAtMs: at(5), checkedAtMs: at(3, 1) },
      decision: 'wait',
    });
  });

  it('re-arms when the clock moves backwards', () => {
    const armed = { hour: 3, dueAtMs: at(3, 0, 12), checkedAtMs: at(2, 0, 12) };
    expect(stepScheduledRelaunch(armed, 3, at(2, 0))).toEqual({
      arm: { hour: 3, dueAtMs: at(3), checkedAtMs: at(2, 0) },
      decision: 'wait',
    });
  });

  it('follows the current local time zone after the computer changes time zones', () => {
    process.env.TZ = 'Asia/Shanghai';
    const armed = stepScheduledRelaunch(null, 3, Date.UTC(2026, 11, 8, 17, 0)).arm;
    expect(armed?.dueAtMs).toBe(Date.UTC(2026, 11, 8, 19, 0));
    process.env.TZ = 'Asia/Tokyo';
    const moved = stepScheduledRelaunch(armed, 3, Date.UTC(2026, 11, 8, 17, 30));
    expect(moved).toEqual({
      arm: { hour: 3, dueAtMs: Date.UTC(2026, 11, 8, 18, 0), checkedAtMs: Date.UTC(2026, 11, 8, 17, 30) },
      decision: 'wait',
    });
    const beforeTokyoThree = stepScheduledRelaunch(moved.arm, 3, Date.UTC(2026, 11, 8, 17, 59, 45));
    expect(stepScheduledRelaunch(beforeTokyoThree.arm, 3, Date.UTC(2026, 11, 8, 18, 0, 15)).decision).toBe('fire');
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
