import { describe, expect, it } from 'vitest';

import {
  getScheduledRelaunchBlockReason,
  nextScheduledRelaunchAtMs,
  SCHEDULED_RELAUNCH_MAX_CHECK_GAP_MS,
  sleptDuringScheduledRelaunchCountdown,
  stepScheduledRelaunch,
  type ScheduledRelaunchReadinessInput,
} from '../updateScheduledRelaunch';
import {
  formatScheduledRelaunchHour,
  parseScheduledRelaunch,
  parseScheduledRelaunchHour,
  parseScheduledRelaunchWeekdays,
  type ScheduledRelaunchSetting,
} from '../../shared/scheduledRelaunch';

const at = (hour: number, minute = 0, day = 8) => new Date(2026, 11, day, hour, minute, 0).getTime();
const EVERY_DAY: ScheduledRelaunchSetting = { hour: 3, weekdays: [0, 1, 2, 3, 4, 5, 6] };
const WORKDAYS: ScheduledRelaunchSetting = { hour: 3, weekdays: [1, 2, 3, 4, 5] };

describe('scheduled relaunch setting', () => {
  it('accepts only whole local hours', () => {
    expect(parseScheduledRelaunchHour(0)).toBe(0);
    expect(parseScheduledRelaunchHour(23)).toBe(23);
    expect(parseScheduledRelaunchHour(24)).toBeNull();
    expect(parseScheduledRelaunchHour(3.5)).toBeNull();
    expect(parseScheduledRelaunchHour('3')).toBeNull();
  });

  it('requires at least one valid weekday and normalizes the order', () => {
    expect(parseScheduledRelaunchWeekdays([5, 1, 1, 0])).toEqual([0, 1, 5]);
    expect(parseScheduledRelaunchWeekdays([])).toBeNull();
    expect(parseScheduledRelaunchWeekdays([7])).toBeNull();
    expect(parseScheduledRelaunchWeekdays([1.5])).toBeNull();
    expect(parseScheduledRelaunchWeekdays('1')).toBeNull();
  });

  it('parses the stored setting only when both parts are valid', () => {
    expect(parseScheduledRelaunch({ hour: 4, weekdays: [6, 0] })).toEqual({ hour: 4, weekdays: [0, 6] });
    expect(parseScheduledRelaunch({ hour: 4, weekdays: [] })).toBeNull();
    expect(parseScheduledRelaunch({ hour: 24, weekdays: [1] })).toBeNull();
    expect(parseScheduledRelaunch(3)).toBeNull();
    expect(parseScheduledRelaunch(null)).toBeNull();
  });

  it('formats the hour as a clock time', () => {
    expect(formatScheduledRelaunchHour(3)).toBe('03:00');
    expect(formatScheduledRelaunchHour(23)).toBe('23:00');
  });
});

describe('nextScheduledRelaunchAtMs', () => {
  it('picks the next occurrence strictly after now', () => {
    expect(nextScheduledRelaunchAtMs(EVERY_DAY, at(2, 59))).toBe(at(3));
    expect(nextScheduledRelaunchAtMs(EVERY_DAY, at(3))).toBe(at(3, 0, 9));
    expect(nextScheduledRelaunchAtMs(EVERY_DAY, at(14))).toBe(at(3, 0, 9));
  });

  it('skips days that are not selected', () => {
    expect(new Date(at(3, 0, 11)).getDay()).toBe(5);
    expect(nextScheduledRelaunchAtMs(WORKDAYS, at(4, 0, 11))).toBe(at(3, 0, 14));
    expect(nextScheduledRelaunchAtMs({ hour: 3, weekdays: [3] }, at(4, 0, 9))).toBe(at(3, 0, 16));
  });
});

describe('stepScheduledRelaunch', () => {
  it('stays idle while the switch is off', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(2, 59)).arm;
    expect(stepScheduledRelaunch(armed, null, at(3))).toEqual({ arm: null, decision: 'wait' });
  });

  it('arms for the next occurrence before it can fire', () => {
    const step = stepScheduledRelaunch(null, EVERY_DAY, at(3));
    expect(step.decision).toBe('wait');
    expect(step.arm?.dueAtMs).toBe(at(3, 0, 9));
  });

  it('fires once when regular checks reach the scheduled time and re-arms for the next selected day', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(2, 59)).arm;
    const beforeDue = stepScheduledRelaunch(armed, EVERY_DAY, at(2, 59) + 30_000);
    expect(beforeDue.decision).toBe('wait');
    const fired = stepScheduledRelaunch(beforeDue.arm, EVERY_DAY, at(3) + 30_000);
    expect(fired.decision).toBe('fire');
    expect(fired.arm?.dueAtMs).toBe(at(3, 0, 9));
    expect(stepScheduledRelaunch(fired.arm, EVERY_DAY, at(3) + 60_000).decision).toBe('wait');
  });

  it('does not fire on a day that is not selected', () => {
    const saturday = 12;
    expect(new Date(at(3, 0, saturday)).getDay()).toBe(6);
    const armed = stepScheduledRelaunch(null, WORKDAYS, at(2, 59, saturday)).arm;
    expect(armed?.dueAtMs).toBe(at(3, 0, 14));
    expect(stepScheduledRelaunch(armed, WORKDAYS, at(3, 0, saturday) + 30_000).decision).toBe('wait');
  });

  it('still fires when a check is a little late', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(3) - SCHEDULED_RELAUNCH_MAX_CHECK_GAP_MS + 1_000).arm;
    expect(stepScheduledRelaunch(armed, EVERY_DAY, at(3) + 1_000).decision).toBe('fire');
  });

  it('skips the day when the computer slept across the scheduled time, even for a short sleep', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(2, 59)).arm;
    const woke = stepScheduledRelaunch(armed, EVERY_DAY, at(3, 2));
    expect(woke.decision).toBe('missed');
    expect(woke.arm?.dueAtMs).toBe(at(3, 0, 9));
    expect(stepScheduledRelaunch(armed, EVERY_DAY, at(3, 10)).decision).toBe('missed');
  });

  it('skips the day when the computer reported sleep since the last check, even after a very short sleep', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(2, 59) + 30_000).arm;
    const woke = stepScheduledRelaunch(armed, EVERY_DAY, at(3, 1), { suspendedAtMs: at(2, 59) + 40_000 });
    expect(woke.decision).toBe('missed');
    expect(woke.arm?.dueAtMs).toBe(at(3, 0, 9));
  });

  it('ignores a sleep that ended before the last regular check', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(2, 59) + 30_000).arm;
    expect(stepScheduledRelaunch(armed, EVERY_DAY, at(3) + 15_000, { suspendedAtMs: at(2, 10) }).decision).toBe('fire');
  });

  it('re-arms when the hour or the selected days change', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(2, 59)).arm;
    const hourChanged = stepScheduledRelaunch(armed, { ...EVERY_DAY, hour: 5 }, at(3, 1));
    expect(hourChanged.decision).toBe('wait');
    expect(hourChanged.arm?.dueAtMs).toBe(at(5));
    const daysChanged = stepScheduledRelaunch(armed, { hour: 3, weekdays: [0] }, at(2, 59) + 30_000);
    expect(daysChanged.decision).toBe('wait');
    expect(daysChanged.arm?.dueAtMs).toBe(at(3, 0, 13));
  });

  it('re-arms when the clock moves backwards', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(2, 0, 12)).arm;
    const moved = stepScheduledRelaunch(armed, EVERY_DAY, at(2, 0));
    expect(moved.decision).toBe('wait');
    expect(moved.arm?.dueAtMs).toBe(at(3));
  });

  it('recomputes the due time from local time on every check, so a time zone change takes effect', () => {
    const armed = stepScheduledRelaunch(null, EVERY_DAY, at(1)).arm;
    expect(armed?.dueAtMs).toBe(at(3));
    const staleFromOldZone = armed && { ...armed, dueAtMs: at(4) };
    const beforeThree = stepScheduledRelaunch(staleFromOldZone, EVERY_DAY, at(2, 59) + 45_000);
    expect(beforeThree.arm?.dueAtMs).toBe(at(3));
    expect(stepScheduledRelaunch(beforeThree.arm, EVERY_DAY, at(3) + 15_000).decision).toBe('fire');
  });
});

describe('sleptDuringScheduledRelaunchCountdown', () => {
  it('treats a countdown that took about a minute of real time as continuous', () => {
    expect(sleptDuringScheduledRelaunchCountdown(at(3), at(3) + 60_000)).toBe(false);
    expect(sleptDuringScheduledRelaunchCountdown(at(3), at(3) + 85_000)).toBe(false);
  });

  it('detects that the computer went back to sleep before the countdown finished', () => {
    expect(sleptDuringScheduledRelaunchCountdown(at(3), at(3) + 95_000)).toBe(true);
    expect(sleptDuringScheduledRelaunchCountdown(at(3), at(8, 30))).toBe(true);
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
