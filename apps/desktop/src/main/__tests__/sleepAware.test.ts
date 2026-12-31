import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createHeldRequests, loadHostConnectivity } from '../maker-ipc/__tests__/hostConnectivityHarness.js';
import {
  createSleepAware,
  createSleepSchedulerGate,
  installSleepAware,
  isSleepWorkHeld,
  resolveSleepAwareMode,
  type SleepAwareDeps,
  type SleepAwareMode,
  SLEEP_CLOCK_FALLBACK_MS,
  SLEEP_CANCEL_INPUT_GRACE_MS,
  SLEEP_INPUT_CONFIRMATION_MS,
  SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS,
  SLEEP_SAMPLE_INTERVAL_MS,
  SLEEP_SCHEDULER_NETWORK_WAIT_MS,
  SLEEP_SCHEDULER_RESUME_FALLBACK_MS,
  SLEEP_WAKE_STABLE_MS,
} from '../sleepAware.js';

function sleepEvents(now = 0) {
  let idleSeconds = Number.POSITIVE_INFINITY;
  let sample: (() => void) | undefined;
  const events = new EventEmitter();
  const log = vi.fn();
  const deps: Omit<SleepAwareDeps, 'platform' | 'mode'> = {
    subscribe(event, listener) {
      events.on(event, listener);
      return () => { events.off(event, listener); };
    },
    now: () => now,
    monotonicNow: () => now,
    getSystemIdleTime: () => idleSeconds,
    startSampling(listener) {
      sample = listener;
      return () => { sample = undefined; };
    },
    log,
  };
  return {
    deps, log, events,
    emit: (event: string) => events.emit(event),
    setIdle(seconds: number) { idleSeconds = seconds; },
    getNow: () => now,
    jump(ms: number) { now += ms; sample?.(); },
    advance(ms: number) {
      const end = now + ms;
      while (sample && now + SLEEP_SAMPLE_INTERVAL_MS <= end) {
        now += SLEEP_SAMPLE_INTERVAL_MS;
        sample();
      }
      now = end;
    },
  };
}

function harness(platform: NodeJS.Platform = 'darwin', mode?: SleepAwareMode) {
  const h = sleepEvents();
  const tracker = createSleepAware({ ...h.deps, platform, mode });
  return { ...h, tracker };
}

describe('system presence', () => {
  it('reports sleep until the wake is confirmed and reads the lock state on demand', () => {
    const h = sleepEvents();
    let locked = false;
    const tracker = createSleepAware({ ...h.deps, platform: 'darwin', isScreenLocked: () => locked });
    expect(tracker.getPresence()).toBe('active');
    locked = true;
    expect(tracker.getPresence()).toBe('locked');
    h.emit('suspend');
    expect(tracker.getPresence()).toBe('asleep');
    h.emit('resume');
    expect(tracker.getPresence()).toBe('asleep');
    h.advance(SLEEP_WAKE_STABLE_MS);
    expect(tracker.getPresence()).toBe('locked');
    locked = false;
    expect(tracker.getPresence()).toBe('active');
  });

  it('keeps lock detection where sleep tracking is off and falls back to lock events when the probe fails', () => {
    const windows = createSleepAware({ ...sleepEvents().deps, platform: 'win32', isScreenLocked: () => true });
    expect(windows.getPresence()).toBe('locked');

    const h = sleepEvents();
    const mac = createSleepAware({ ...h.deps, platform: 'darwin', isScreenLocked: () => { throw new Error('unavailable'); } });
    expect(mac.getPresence()).toBe('active');
    h.emit('lock-screen');
    expect(mac.getPresence()).toBe('locked');
  });
});

describe('power-event awake clock', () => {
  it.each(['shadow', 'enforce', 'off'] as const)('records paired power events in %s mode', mode => {
    const h = harness('darwin', mode);
    h.emit('suspend');
    h.jump(180_000);
    expect(h.tracker.powerSleepTime()).toEqual({ suspended: mode !== 'off', suspendedMs: mode === 'off' ? 0 : 180_000 });
    h.emit('resume');
    h.advance(5_000);
    expect(h.tracker.powerSleepTime()).toEqual({ suspended: false, suspendedMs: mode === 'off' ? 0 : 180_000 });
  });

  it('continues ticking after unlock without a resume event', () => {
    const h = harness();
    h.emit('suspend');
    h.jump(180_000);
    h.emit('unlock-screen');
    h.advance(5_000);
    expect(h.tracker.powerSleepTime()).toEqual({ suspended: false, suspendedMs: 180_000 });
  });

  it('counts the stable awake interval on the missing-resume fallback', () => {
    const h = harness();
    h.emit('suspend');
    h.jump(180_000);
    h.advance(SLEEP_CLOCK_FALLBACK_MS);
    expect(h.tracker.powerSleepTime()).toEqual({ suspended: false, suspendedMs: 180_000 });
  });
});

describe('remote wake confirmation', () => {
  it('waits through short resume segments and releases after 20 stable seconds without unlock', () => {
    const h = harness();
    const wake = vi.fn();
    h.tracker.subscribeRemoteWake(wake);
    h.emit('lock-screen');
    h.emit('suspend');
    h.jump(12 * 60_000);
    h.emit('resume');
    h.setIdle(0);
    h.advance(10_000);
    expect(h.tracker.isRemoteWakeHeld()).toBe(true);
    expect(h.tracker.isHeld()).toBe(false);
    h.emit('suspend');
    h.jump(400_000);
    h.emit('resume');
    h.advance(SLEEP_WAKE_STABLE_MS - 1_000);
    expect(wake).not.toHaveBeenCalled();
    h.advance(1_000);
    expect(wake).toHaveBeenCalledOnce();
    expect(h.tracker.isRemoteWakeHeld()).toBe(false);
    expect(h.tracker.isSchedulerHeld()).toBe(true);
  });

  it('rejects a single HID input without resume and accepts sustained unlocked input', () => {
    const h = harness();
    h.emit('suspend');
    h.jump(150_000);
    h.setIdle(0);
    h.advance(3_000);
    h.setIdle(2);
    h.advance(1_000);
    expect(h.tracker.isRemoteWakeHeld()).toBe(true);
    h.setIdle(0);
    h.advance(SLEEP_INPUT_CONFIRMATION_MS + 1_000);
    expect(h.tracker.isRemoteWakeHeld()).toBe(false);
  });

  it('releases after the clock fallback if resume and unlock are both lost', () => {
    const h = harness();
    const start = h.tracker.remoteWakeNow();
    h.emit('suspend');
    h.jump(150_000);
    h.advance(SLEEP_CLOCK_FALLBACK_MS);
    expect(h.tracker.isRemoteWakeHeld()).toBe(false);
    expect(h.tracker.remoteWakeNow()).toBe(start + SLEEP_CLOCK_FALLBACK_MS);
  });

  it('freezes remoteWakeNow and restores powerSleepTime across a locked shadow user-input false wake', () => {
    const h = harness();
    const wake = vi.fn();
    h.tracker.subscribeRemoteWake(wake);
    h.emit('lock-screen');
    h.emit('suspend');
    const frozenAt = h.tracker.remoteWakeNow();
    h.jump(143_000);
    h.setIdle(8);
    h.advance(10_000);
    expect(h.tracker.getState()).toBe('awake');
    expect(h.tracker.isRemoteWakeHeld()).toBe(true);
    expect(h.tracker.remoteWakeNow()).toBe(frozenAt);
    h.setIdle(Number.POSITIVE_INFINITY);
    h.jump(55_000);
    expect(h.tracker.getState()).toBe('asleep');
    expect(h.tracker.powerSleepTime()).toEqual({ suspended: true, suspendedMs: 208_000 });
    h.jump(300_000);
    expect(h.tracker.remoteWakeNow()).toBe(frozenAt);
    h.emit('resume');
    h.advance(2_500);
    expect(h.tracker.remoteWakeNow()).toBe(frozenAt);
    expect(wake).not.toHaveBeenCalled();
    h.emit('unlock-screen');
    expect(wake).toHaveBeenCalledOnce();
    expect(h.tracker.isRemoteWakeHeld()).toBe(false);
    expect(h.tracker.remoteWakeNow()).toBe(frozenAt);
    expect(h.tracker.powerSleepTime()).toEqual({ suspended: false, suspendedMs: 508_000 });
    h.advance(24_000);
    expect(h.tracker.remoteWakeNow()).toBe(frozenAt + 24_000);
  });

  it.each([{ platform: 'darwin', mode: 'off' }, { platform: 'linux', mode: 'enforce' }] as const)(
    'does not hold on $platform with $mode', ({ platform, mode }) => {
      const h = harness(platform, mode);
      h.emit('suspend');
      expect(h.tracker.isRemoteWakeHeld()).toBe(false);
    },
  );
});

describe('sleep-aware shadow state', () => {
  it('wakes on screen unlock after a system resume, never on screen lock alone', () => {
    const h = harness();
    h.emit('lock-screen');
    expect(h.tracker.getState()).toBe('awake');
    h.emit('suspend');
    h.jump(60 * 60_000);
    expect(h.tracker.getState()).toBe('asleep');
    h.emit('resume');
    expect(h.tracker.getState()).toBe('waking');
    h.advance(3_000);
    h.emit('unlock-screen');
    expect(h.tracker.getState()).toBe('awake');
    expect(h.log.mock.calls.filter(([message]) => message === 'state changed')).toEqual([
      ['state changed', { from: 'awake', to: 'asleep', reason: 'suspend' }],
      ['state changed', { from: 'asleep', to: 'waking', reason: 'resume' }],
      ['state changed', { from: 'waking', to: 'awake', reason: 'unlock', sinceResumeMs: 3_000 }],
    ]);
    h.tracker.dispose();
    expect(h.events.eventNames()).toEqual([]);
  });

  it('keeps each five-second bounce waking until the next suspend', () => {
    const h = harness();
    h.emit('suspend');
    for (let i = 0; i < 4; i++) {
      h.jump(200_000);
      h.emit('resume');
      h.advance(5_000);
      expect(h.tracker.getState()).toBe('waking');
      h.emit('suspend');
      expect(h.tracker.getState()).toBe('asleep');
    }
    expect(h.log.mock.calls.filter(([message]) => message === 'interrupted wake segment')).toEqual(
      Array.from({ length: 4 }, () => ['interrupted wake segment', { durationMs: 5_000 }]),
    );
    h.jump(100_000);
    h.emit('resume');
    h.advance(3_000);
    h.emit('unlock-screen');
    expect(h.tracker.getState()).toBe('awake');
  });

  it('recognizes input after resume, but ignores input from before resume', () => {
    const h = harness();
    h.emit('suspend');
    h.jump(60_000);
    h.emit('resume');
    h.setIdle(20);
    h.advance(5_000);
    expect(h.tracker.getState()).toBe('waking');
    h.setIdle(0);
    h.advance(1_000);
    expect(h.tracker.getState()).toBe('awake');
    expect(h.log).toHaveBeenLastCalledWith('state changed', { from: 'waking', to: 'awake', reason: 'user-input', idleSeconds: 0, sinceResumeMs: 6_000 });
  });

  it('records idle time and elapsed time when HID idle resets during a brief wake', () => {
    const h = harness();
    h.emit('suspend');
    h.jump(100_000);
    h.emit('resume');
    h.setIdle(0);
    h.advance(1_000);
    expect(h.tracker.getState()).toBe('waking');
    h.advance(1_000);
    expect(h.tracker.getState()).toBe('awake');
    expect(h.log).toHaveBeenLastCalledWith('state changed', {
      from: 'waking', to: 'awake', reason: 'user-input', idleSeconds: 0, sinceResumeMs: 2_000,
    });
    h.advance(3_000);
    h.emit('suspend');
    expect(h.tracker.getState()).toBe('asleep');
    expect(h.log).toHaveBeenCalledWith('possible false wake', { reason: 'user-input', durationMs: 3_000 });
  });

  it('accepts a stable unattended wake and does not count wall clock gaps toward stability', () => {
    const h = harness();
    h.emit('suspend');
    h.jump(3600_000);
    h.emit('resume');
    h.advance(5_000);
    h.jump(100_000);
    h.advance(SLEEP_WAKE_STABLE_MS - SLEEP_SAMPLE_INTERVAL_MS);
    expect(h.tracker.getState()).toBe('waking');
    h.advance(SLEEP_SAMPLE_INTERVAL_MS);
    expect(h.tracker.getState()).toBe('awake');
    expect(h.log).toHaveBeenLastCalledWith('state changed', { from: 'waking', to: 'awake', reason: 'stable', sinceResumeMs: 125_000 });
  });

  it('records short wake segments without resume and falls back only after thirty continuously awake minutes', () => {
    const h = harness();
    h.emit('suspend');
    for (let i = 0; i < 3; i++) {
      h.jump(600_000);
      h.advance(5_000);
      expect(h.tracker.getState()).toBe('asleep');
    }
    h.jump(600_000);
    expect(h.log.mock.calls.filter(([message]) => message === 'asleep wake segment')).toEqual(
      Array.from({ length: 3 }, () => ['asleep wake segment', { durationMs: 5_000 }]),
    );
    h.advance(SLEEP_CLOCK_FALLBACK_MS - SLEEP_SAMPLE_INTERVAL_MS);
    expect(h.tracker.getState()).toBe('asleep');
    h.advance(SLEEP_SAMPLE_INTERVAL_MS);
    expect(h.tracker.getState()).toBe('awake');
    expect(h.log).toHaveBeenLastCalledWith('state changed', { from: 'asleep', to: 'awake', reason: 'clock-fallback' });
  });

  it.each(['darwin', 'win32', 'linux'] as const)('does not treat lock, screen activity, idle time or clock jumps as sleep on %s', platform => {
    const h = harness(platform);
    h.emit('lock-screen');
    h.emit('user-did-resign-active');
    h.jump(8 * 60 * 60_000);
    h.emit('resume');
    h.emit('unlock-screen');
    expect(h.tracker.getState()).toBe('awake');
    if (platform !== 'darwin') {
      h.emit('suspend');
      expect(h.tracker.getState()).toBe('awake');
    }
    h.tracker.observe('would-defer');
    expect(h.log).not.toHaveBeenCalled();
  });

  it('logs decisions only in shadow while asleep or waking, never returning a gate decision', () => {
    const h = harness();
    h.tracker.observe('would-hold', { scheduleId: 'schedule', plannedFireAt: 0, lateMs: 123 });
    expect(h.log).not.toHaveBeenCalled();
    h.emit('suspend');
    expect(h.tracker.observe('would-keep-holding')).toBeUndefined();
    expect(h.log).toHaveBeenLastCalledWith('would-keep-holding', { state: 'asleep' });
    h.emit('resume');
    expect(h.tracker.observe('would-hold', { scheduleId: 'schedule', plannedFireAt: 0, lateMs: 123 })).toBeUndefined();
    expect(h.log).toHaveBeenLastCalledWith('would-hold', { scheduleId: 'schedule', plannedFireAt: 0, lateMs: 123, state: 'waking' });
    h.log.mockImplementation(() => { throw new Error('logger unavailable'); });
    expect(() => h.tracker.observe('would-defer')).not.toThrow();
    h.emit('unlock-screen');
    expect(h.tracker.getState()).toBe('awake');
  });
});

describe('sleep-aware enforcement', () => {
  it.each([
    ['darwin', 'enforce', true], ['darwin', 'shadow', false], ['darwin', 'off', false], ['linux', 'enforce', false],
  ] as const)('holds only for actual sleep in %s %s', (platform, mode, holds) => {
    const h = harness(platform, mode);
    const listener = vi.fn();
    h.tracker.subscribe(listener);
    h.emit('lock-screen');
    expect(h.tracker.hold('would-hold')).toBe(false);
    h.emit('suspend');
    expect(h.tracker.hold('would-hold')).toBe(holds);
    if (holds) expect(h.log).toHaveBeenLastCalledWith('hold', { state: 'asleep' });
    h.emit('unlock-screen');
    expect(h.tracker.getState()).toBe('awake');
    expect(h.tracker.hold('would-hold')).toBe(false);
    if (h.tracker.getMode() !== 'off') expect(listener.mock.calls).toEqual([['asleep'], ['awake']]);
    else expect(listener).not.toHaveBeenCalled();
  });

  it.each(['enforce', 'shadow'] as const)('accounts for awake time across suspend and waking in %s', mode => {
    const h = harness('darwin', mode);
    h.advance(40_000);
    h.emit('suspend');
    h.jump(4 * 60_000);
    h.emit('resume');
    h.advance(5_000);
    expect(h.tracker.workNow()).toBe(mode === 'enforce' ? 40_000 : 285_000);
    h.emit('unlock-screen');
    h.advance(20_000);
    expect(h.tracker.workNow()).toBe(mode === 'enforce' ? 60_000 : 305_000);
    h.tracker.dispose();
  });

  it('logs ignored HID idle resets once per asleep segment while locked', () => {
    const h = harness('darwin', 'enforce');
    h.emit('lock-screen');
    h.emit('suspend');
    h.jump(66_000);
    h.setIdle(0);
    h.advance(9_000);
    expect(h.tracker.getState()).toBe('asleep');
    const inputLogs = () => h.log.mock.calls.filter(([message]) => message === 'wake input observed');
    expect(inputLogs()).toEqual([['wake input observed', { idleSeconds: 0, screenLocked: true, reason: 'screen-locked' }]]);
    h.jump(120_000);
    h.advance(5_000);
    expect(inputLogs()).toHaveLength(2);
    expect(h.tracker.getState()).toBe('asleep');
    h.tracker.dispose();
  });

  it('keeps device-link as an observation only in the local enforcement stage', () => {
    const h = harness('darwin', 'enforce');
    h.emit('suspend');
    expect(h.tracker.observe('would-keep-holding')).toBeUndefined();
    expect(h.log).toHaveBeenLastCalledWith('would-keep-holding', { state: 'asleep' });
  });

  it.each([true, false])('keeps tasks held across the December 9 DarkWake input resets (screen locked: %s)', locked => {
    const h = harness('darwin', 'enforce');
    const listener = vi.fn();
    h.tracker.subscribe(listener);
    h.emit('suspend');
    h.advance(1_000);
    if (locked) h.emit('lock-screen');
    h.jump(65_000);
    h.setIdle(0);
    for (const elapsed of [5_894, 6_166, 4_117]) {
      h.advance(elapsed);
      h.jump(4_000);
      expect(h.tracker.isHeld()).toBe(true);
    }
    h.advance(2_000);
    expect(h.tracker.isHeld()).toBe(true);
    h.setIdle(2);
    h.advance(11_000);
    expect(listener.mock.calls).toEqual([['asleep']]);
  });

  it('keeps input from waking a locked screen, then releases immediately on resume and unlock', () => {
    const h = harness('darwin', 'enforce');
    h.emit('suspend');
    h.emit('lock-screen');
    h.jump(66_000);
    h.setIdle(0);
    h.advance(SLEEP_INPUT_CONFIRMATION_MS + 3_000);
    expect(h.tracker.getState()).toBe('asleep');
    h.emit('resume');
    expect(h.tracker.getState()).toBe('waking');
    h.emit('unlock-screen');
    expect(h.tracker.isHeld()).toBe(false);
  });

  it('keeps enforce awake when only the screen locks and no suspend arrives', () => {
    const h = harness('darwin', 'enforce');
    h.emit('lock-screen');
    h.jump(8 * 60 * 60_000);
    expect(h.tracker.getState()).toBe('awake');
    expect(h.tracker.hold('would-hold')).toBe(false);
    h.emit('unlock-screen');
    expect(h.log).not.toHaveBeenCalled();
  });

  it('preserves the default shadow behavior when the HID idle timer resets', () => {
    const h = harness();
    h.emit('suspend');
    h.emit('lock-screen');
    h.jump(66_000);
    expect(h.tracker.hold('would-hold')).toBe(false);
    expect(h.log).toHaveBeenLastCalledWith('would-hold', { state: 'asleep' });
    h.setIdle(0);
    h.advance(2_000);
    expect(h.tracker.getState()).toBe('awake');
  });

  it('confirms missed resume after sustained user activity and rejects a single idle reset', () => {
    const h = harness('darwin', 'enforce');
    h.emit('suspend');
    h.jump(60_000);
    h.setIdle(300);
    h.advance(5_000);
    expect(h.tracker.isHeld()).toBe(true);
    h.setIdle(0);
    h.advance(1_000);
    expect(h.tracker.isHeld()).toBe(true);
    h.setIdle(2);
    h.advance(SLEEP_INPUT_CONFIRMATION_MS);
    expect(h.tracker.isHeld()).toBe(true);
    h.setIdle(0);
    h.advance(SLEEP_INPUT_CONFIRMATION_MS);
    expect(h.tracker.isHeld()).toBe(true);
    h.advance(1_000);
    expect(h.tracker.isHeld()).toBe(false);
    expect(h.log).toHaveBeenLastCalledWith('state changed', {
      from: 'asleep', to: 'awake', reason: 'user-input', idleSeconds: 0,
    });
  });

  it('does not mistake input during the suspend-to-sleep tail for wake', () => {
    const h = harness('darwin', 'enforce');
    h.emit('suspend');
    h.advance(2_000);
    h.setIdle(0);
    h.advance(1_000);
    expect(h.tracker.getState()).toBe('asleep');
    h.setIdle(10);
    h.advance(11_000);
    expect(h.tracker.isHeld()).toBe(true);
    h.jump(60_000);
    h.setIdle(80);
    h.advance(5_000);
    expect(h.tracker.isHeld()).toBe(true);
    expect(h.log.mock.calls.filter(([message, fields]) => message === 'state changed' && fields.to === 'awake')).toHaveLength(0);
  });

  it.each(['unlock-without-resume', 'unlock-after-resume', 'stable'] as const)(
    'does not reuse a previous sleep gap after %s and a new suspend', reason => {
      const h = harness('darwin', 'enforce');
      h.emit('suspend');
      h.jump(60_000);
      if (reason !== 'unlock-without-resume') h.emit('resume');
      if (reason === 'stable') h.advance(SLEEP_WAKE_STABLE_MS);
      else h.emit('unlock-screen');
      expect(h.tracker.isHeld()).toBe(false);

      h.emit('suspend');
      h.advance(2_000);
      h.setIdle(0);
      h.advance(1_000);
      expect(h.tracker.getState()).toBe('asleep');
      expect(h.tracker.isHeld()).toBe(true);
      expect(h.log.mock.calls.filter(([message, fields]) => message === 'state changed' && fields.to === 'awake')).toHaveLength(1);

      h.setIdle(300);
      h.jump(60_000);
      h.advance(2_000);
      h.setIdle(0);
      h.advance(1_000 + SLEEP_INPUT_CONFIRMATION_MS);
      expect(h.tracker.getState()).toBe('awake');
    },
  );

  it.each(['asleep', 'waking'] as const)('clears sleep gap evidence on a repeated suspend while %s', state => {
    const h = harness('darwin', 'enforce');
    h.emit('suspend');
    h.jump(60_000);
    if (state === 'waking') h.emit('resume');
    expect(h.tracker.getState()).toBe(state);
    h.emit('suspend');
    h.advance(2_000);
    h.setIdle(0);
    h.advance(1_000);
    expect(h.tracker.getState()).toBe('asleep');
    expect(h.tracker.isHeld()).toBe(true);
  });

  it('accepts cancelled suspend only for input occurring after the quiet 30 second threshold', () => {
    const h = harness('darwin', 'enforce');
    h.emit('suspend');
    h.advance(SLEEP_CANCEL_INPUT_GRACE_MS);
    h.setIdle(5);
    h.advance(2_000);
    expect(h.tracker.isHeld()).toBe(true);
    h.setIdle(0);
    h.advance(1_000 + SLEEP_INPUT_CONFIRMATION_MS);
    expect(h.tracker.getState()).toBe('awake');
  });

  it.each(['unlock', 'user-input', 'clock-fallback'] as const)('reverts a no-resume %s wake if a clock gap follows during observation', reason => {
    const h = harness('darwin', 'enforce');
    const listener = vi.fn();
    h.tracker.subscribe(listener);
    h.emit('suspend');
    h.jump(60_000);
    if (reason === 'unlock') h.emit('unlock-screen');
    if (reason === 'user-input') { h.advance(2_000); h.setIdle(0); h.advance(1_000 + SLEEP_INPUT_CONFIRMATION_MS); }
    if (reason === 'clock-fallback') h.advance(SLEEP_CLOCK_FALLBACK_MS);
    expect(h.tracker.isHeld()).toBe(false);
    h.setIdle(300);
    const awakeBudgetUsed = SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS - SLEEP_SAMPLE_INTERVAL_MS;
    h.advance(awakeBudgetUsed);
    expect(h.tracker.workNow()).toBe(awakeBudgetUsed);
    h.jump(220_000);
    expect(h.tracker.isHeld()).toBe(true);
    expect(h.tracker.workNow()).toBe(awakeBudgetUsed);
    expect(listener.mock.calls).toEqual([['asleep'], ['awake'], ['asleep']]);
    expect(h.log).toHaveBeenCalledWith('false wake reverted', { reason, durationMs: 220_000 });
    expect(h.log).toHaveBeenLastCalledWith('state changed', { from: 'awake', to: 'asleep', reason: 'false-wake-reverted' });
    h.emit('resume');
    h.advance(5_000);
    h.emit('unlock-screen');
    expect(h.tracker.getState()).toBe('awake');
    expect(h.tracker.workNow()).toBe(awakeBudgetUsed);
    h.advance(1_000);
    expect(h.tracker.workNow()).toBe(awakeBudgetUsed + 1_000);
  });

  it('stops the no-resume observation after 120 stable seconds and never infers a new sleep from a later gap', () => {
    const h = harness('darwin', 'enforce');
    h.emit('suspend');
    h.emit('unlock-screen');
    h.advance(SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS);
    h.jump(60_000);
    expect(h.tracker.getState()).toBe('awake');
    expect(h.log.mock.calls.some(([message]) => message === 'false wake reverted')).toBe(false);
  });

  it('stays shadow on macOS by default and off outside macOS', () => {
    expect(resolveSleepAwareMode('darwin')).toBe('shadow');
    expect(resolveSleepAwareMode('darwin', 'enforce')).toBe('enforce');
    expect(resolveSleepAwareMode('win32', 'enforce')).toBe('off');
  });

});

describe('sleep-aware scheduler gate', () => {
  function schedulerGate(
    mode?: SleepAwareMode, probeConnectivity = vi.fn(async () => true), platform: NodeJS.Platform = 'darwin',
    isSystemReportedOffline?: () => boolean,
  ) {
    const h = sleepEvents(1_000);
    const dispose = installSleepAware({ ...h.deps, platform, mode });
    const log = vi.fn();
    const canTick = createSleepSchedulerGate({ now: h.getNow, probeConnectivity, isSystemReportedOffline, log });
    const due = { scheduleId: 'poll-5min', plannedFireAt: 2_000, lateMs: 500 };
    return {
      ...h, canTick, dispose, due, log, probeConnectivity,
      wake() {
        h.emit('suspend');
        h.jump(13 * 60_000);
        h.emit('resume');
        h.advance(11_975);
        h.emit('unlock-screen');
      },
      async advance(ms: number) {
        await Promise.resolve();
        await Promise.resolve();
        h.advance(ms);
      },
    };
  }

  it.each([undefined, 'enforce'] as const)('keeps an overdue hook queued until the network recovers in mode %s', async mode => {
    let online = false;
    const probe = vi.fn(async () => online);
    const h = schedulerGate(mode, probe);
    const preRun = vi.fn(() => online);
    try {
      h.wake();
      for (let elapsed = 0; elapsed < 11; elapsed += 1) {
        if (elapsed === 9) online = true;
        if (h.canTick(h.due)) preRun();
        expect(preRun).toHaveBeenCalledTimes(elapsed === 10 ? 1 : 0);
        await h.advance(1_000);
      }
      expect(preRun).toHaveReturnedWith(true);
      expect(probe).toHaveBeenCalledTimes(4);
      expect(h.log).toHaveBeenCalledWith('scheduler released after wake', expect.objectContaining({ reason: 'network-ready', sinceWakeMs: 10_000 }));
    } finally { h.dispose(); }
  });

  it('spaces failed probes out while the system reports offline and checks at once when it reports online', async () => {
    let systemOffline = true;
    let online = false;
    const probe = vi.fn(async () => online);
    const h = schedulerGate(undefined, probe, 'darwin', () => systemOffline);
    const tickFor = async (seconds: number) => {
      for (let elapsed = 0; elapsed < seconds; elapsed += 1) {
        expect(h.canTick(h.due)).toBe(false);
        await h.advance(1_000);
      }
    };
    try {
      h.wake();
      await tickFor(60);
      expect(probe).toHaveBeenCalledTimes(4);
      systemOffline = false;
      online = true;
      await tickFor(1);
      expect(probe).toHaveBeenCalledTimes(5);
      expect(h.canTick(h.due)).toBe('sleep-catch-up');
    } finally { h.dispose(); }
  });

  it('waits the full interval after a slow failed probe while the system reports offline', async () => {
    let fail!: (online: boolean) => void;
    const probe = vi.fn(() => new Promise<boolean>((resolve) => { fail = resolve; }));
    const h = schedulerGate(undefined, probe, 'darwin', () => true);
    try {
      h.wake();
      expect(h.canTick(h.due)).toBe(false);
      await h.advance(4_000);
      fail(false);
      await h.advance(0);
      await h.advance(14_000);
      expect(h.canTick(h.due)).toBe(false);
      expect(probe).toHaveBeenCalledOnce();
      await h.advance(1_000);
      expect(h.canTick(h.due)).toBe(false);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally { h.dispose(); }
  });

  it('keeps scheduled tasks held when an outage is reported before an older probe succeeds', async () => {
    const { requests, outboundFetch } = createHeldRequests();
    const host = loadHostConnectivity({ outboundFetch });
    const h = schedulerGate(undefined, vi.fn(() => host.check()));
    try {
      h.wake();
      expect(h.canTick(h.due)).toBe(false);
      host.noteFailure({ message: 'ENOTFOUND' });
      requests[0].resolve({ status: 200 });
      await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledTimes(2));
      await h.advance(1_000);
      expect(h.canTick(h.due)).toBe(false);
      requests[1].resolve({ status: 200 });
      await vi.waitFor(() => expect(h.canTick(h.due)).toBe('sleep-catch-up'));
      expect(outboundFetch).toHaveBeenCalledTimes(2);
    } finally { h.dispose(); }
  });

  it.each([undefined, 'enforce'] as const)('fails open at the 90-second limit in mode %s even with an unanswered probe', async mode => {
    const probe = vi.fn(() => new Promise<boolean>(() => {}));
    const h = schedulerGate(mode, probe);
    try {
      h.wake();
      expect(h.canTick(h.due)).toBe(false);
      await h.advance(SLEEP_SCHEDULER_NETWORK_WAIT_MS - 1);
      expect(h.canTick(h.due)).toBe(false);
      await h.advance(1);
      expect(h.canTick(h.due)).toBe('sleep-catch-up');
      expect(probe).toHaveBeenCalledOnce();
      expect(h.log).toHaveBeenCalledWith('scheduler released after wake', expect.objectContaining({ reason: 'network-timeout' }));
    } finally { h.dispose(); }
  });

  it.each([undefined, 'enforce'] as const)('keeps the three-second stagger in mode %s after the first online result', async mode => {
    const probe = vi.fn(async () => true);
    const h = schedulerGate(mode, probe);
    try {
      h.wake();
      expect(h.canTick(h.due)).toBe(false);
      await h.advance(0);
      expect(h.canTick(h.due)).toBe('sleep-catch-up');
      expect(h.canTick({ ...h.due, scheduleId: 'two' })).toBe(false);
      await h.advance(3_000);
      expect(h.canTick({ ...h.due, scheduleId: 'two' })).toBe('sleep-catch-up');
      expect(probe).toHaveBeenCalledOnce();
    } finally { h.dispose(); }
  });

  it.each([undefined, 'enforce'] as const)('holds through the 8- and 26-second notification wakes in mode %s', async mode => {
    const h = schedulerGate(mode);
    try {
      h.emit('suspend');
      expect(h.canTick()).toBe(false);
      for (const duration of [8_000, 26_000]) {
        h.jump(5 * 60_000);
        h.emit('resume');
        await h.advance(duration);
        expect(h.canTick(h.due)).toBe(false);
        h.emit('suspend');
      }
      h.jump(5 * 60_000);
      h.emit('resume');
      await h.advance(SLEEP_WAKE_STABLE_MS);
      expect(isSleepWorkHeld()).toBe(false);
      expect(h.canTick()).toBe(false);
      expect(h.probeConnectivity).not.toHaveBeenCalled();
      h.emit('unlock-screen');
      expect(h.canTick()).toBe(true);
      expect(h.canTick(h.due)).toBe(false);
      await h.advance(0);
      expect(h.canTick(h.due)).toBe('sleep-catch-up');
      expect(h.log).toHaveBeenCalledWith('scheduler released after wake', expect.objectContaining({ wakeConfirmation: 'unlock' }));
    } finally { h.dispose(); }
  });

  it('ignores a single HID idle reset even after shadow has recorded a wake, then requires eight seconds of input', async () => {
    const h = schedulerGate();
    try {
      h.emit('suspend');
      h.jump(60_000);
      h.emit('resume');
      await h.advance(2_000);
      h.setIdle(0);
      await h.advance(1_000);
      expect(h.deps.log).toHaveBeenCalledWith('state changed', expect.objectContaining({ to: 'awake', reason: 'user-input' }));
      h.setIdle(2);
      await h.advance(SLEEP_INPUT_CONFIRMATION_MS);
      expect(h.canTick(h.due)).toBe(false);
      h.setIdle(0);
      await h.advance(SLEEP_INPUT_CONFIRMATION_MS);
      expect(h.canTick()).toBe(false);
      await h.advance(1_000);
      expect(h.canTick()).toBe(true);
    } finally { h.dispose(); }
  });

  it('ignores sustained input while locked and allows immediate unlock even without resume', async () => {
    const h = schedulerGate();
    try {
      h.emit('lock-screen');
      h.emit('suspend');
      h.jump(60_000);
      h.setIdle(0);
      await h.advance(2 * SLEEP_INPUT_CONFIRMATION_MS);
      expect(h.canTick()).toBe(false);
      h.emit('unlock-screen');
      expect(h.canTick()).toBe(true);
    } finally { h.dispose(); }
  });

  it.each(['shadow', 'enforce'] as const)('holds an overdue task after a wake is reverted in mode %s', async mode => {
    const h = schedulerGate(mode);
    try {
      h.emit('suspend');
      h.jump(60_000);
      h.emit('unlock-screen');
      expect(h.canTick()).toBe(true);
      await h.advance(SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS - SLEEP_SAMPLE_INTERVAL_MS);
      h.jump(220_000);

      expect(h.deps.log).toHaveBeenCalledWith('false wake reverted', { reason: 'unlock', durationMs: 220_000 });
      expect(h.canTick(h.due)).toBe(false);
      expect(h.probeConnectivity).not.toHaveBeenCalled();

      h.emit('resume');
      expect(h.canTick(h.due)).toBe(false);
      h.emit('unlock-screen');
      expect(h.canTick(h.due)).toBe(false);
      await h.advance(0);
      expect(h.canTick(h.due)).toBe('sleep-catch-up');
      expect(h.probeConnectivity).toHaveBeenCalledOnce();
    } finally { h.dispose(); }
  });

  it('releases a scheduled task after 120 stable seconds following a short gap after unlock', async () => {
    const h = schedulerGate();
    try {
      h.emit('suspend');
      h.jump(60_000);
      h.emit('unlock-screen');
      expect(h.canTick()).toBe(true);
      await h.advance(10_000);
      h.jump(4_000);

      expect(h.deps.log).toHaveBeenCalledWith('false wake reverted', { reason: 'unlock', durationMs: 4_000 });
      await h.advance(SLEEP_SCHEDULER_RESUME_FALLBACK_MS - SLEEP_SAMPLE_INTERVAL_MS);
      expect(h.canTick(h.due)).toBe(false);
      expect(h.probeConnectivity).not.toHaveBeenCalled();
      await h.advance(SLEEP_SAMPLE_INTERVAL_MS);
      expect(h.canTick()).toBe(true);
      expect(h.canTick(h.due)).toBe(false);
      await h.advance(0);
      expect(h.canTick(h.due)).toBe('sleep-catch-up');
      expect(h.log).toHaveBeenCalledWith('scheduler released after wake', expect.objectContaining({ wakeConfirmation: 'resume-fallback' }));
    } finally { h.dispose(); }
  });

  it.each([5_000, -4_000])('clears partially confirmed input across a %i ms clock discontinuity', async gap => {
    const h = schedulerGate();
    try {
      h.emit('suspend');
      h.jump(60_000);
      h.emit('resume');
      h.setIdle(0);
      await h.advance(SLEEP_INPUT_CONFIRMATION_MS);
      expect(h.canTick()).toBe(false);
      h.jump(gap);
      await h.advance(SLEEP_INPUT_CONFIRMATION_MS + 1_000);
      expect(h.canTick()).toBe(false);
      await h.advance(1_000);
      expect(h.canTick()).toBe(true);
    } finally { h.dispose(); }
  });

  it.each([
    [true, SLEEP_SCHEDULER_RESUME_FALLBACK_MS, 'resume-fallback'],
    [false, SLEEP_CLOCK_FALLBACK_MS, 'clock-fallback'],
  ] as const)('releases an unattended locked Mac after stable samples (resume: %s)', async (resumed, duration, reason) => {
    const h = schedulerGate();
    try {
      h.emit('suspend');
      h.emit('lock-screen');
      h.jump(10 * 60_000);
      if (resumed) h.emit('resume');
      await h.advance(duration - SLEEP_SAMPLE_INTERVAL_MS);
      expect(h.canTick(h.due)).toBe(false);
      expect(h.probeConnectivity).not.toHaveBeenCalled();
      await h.advance(SLEEP_SAMPLE_INTERVAL_MS);
      expect(h.canTick()).toBe(true);
      expect(h.canTick(h.due)).toBe(false);
      await h.advance(0);
      expect(h.canTick(h.due)).toBe('sleep-catch-up');
      expect(h.log).toHaveBeenCalledWith('scheduler released after wake', expect.objectContaining({ wakeConfirmation: reason }));
    } finally { h.dispose(); }
  });

  it('starts the stable observation again after a gap and discards the resume on a new suspend', async () => {
    const h = schedulerGate();
    try {
      h.emit('suspend');
      h.jump(60_000);
      h.emit('resume');
      const almostStable = SLEEP_SCHEDULER_RESUME_FALLBACK_MS - SLEEP_SAMPLE_INTERVAL_MS;
      await h.advance(almostStable);
      h.jump(60_000);
      await h.advance(almostStable);
      expect(h.canTick()).toBe(false);
      h.emit('suspend');
      await h.advance(SLEEP_SCHEDULER_RESUME_FALLBACK_MS);
      expect(h.canTick()).toBe(false);
      h.emit('resume');
      await h.advance(almostStable);
      expect(h.canTick()).toBe(false);
      await h.advance(SLEEP_SAMPLE_INTERVAL_MS);
      expect(h.canTick()).toBe(true);
    } finally { h.dispose(); }
  });

  it('does not reuse a pending network result across a second sleep even at the same clock time', async () => {
    let completeFirst!: (online: boolean) => void;
    const probe = vi.fn(() => new Promise<boolean>(() => {}))
      .mockImplementationOnce(() => new Promise(resolve => { completeFirst = resolve; }));
    const h = schedulerGate(undefined, probe);
    try {
      h.wake();
      expect(h.canTick(h.due)).toBe(false);
      h.emit('suspend');
      h.emit('unlock-screen');
      expect(h.canTick(h.due)).toBe(false);
      completeFirst(true);
      await h.advance(0);
      expect(h.canTick(h.due)).toBe(false);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally { h.dispose(); }
  });

  it.each([
    ['darwin', 'off'],
    ['linux', 'enforce'],
  ] as const)('bypasses the scheduler gate on %s in mode %s', (platform, mode) => {
    const h = schedulerGate(mode, undefined, platform);
    try {
      h.emit('suspend');
      expect(h.canTick()).toBe(true);
      h.jump(6 * 60 * 60_000);
      h.emit('resume');
      h.emit('unlock-screen');
      expect(h.canTick(h.due)).toBe(true);
      expect(h.probeConnectivity).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });

  it.each([
    { plannedOffset: -1, catchUp: false },
    { plannedOffset: 0, catchUp: true },
    { plannedOffset: 1, catchUp: false },
  ])('requires a due time within the observed sleep and at least 60 seconds late ($plannedOffset)', async ({ plannedOffset, catchUp }) => {
    const h = schedulerGate();
    try {
      const suspendedAt = h.getNow();
      const due = { ...h.due, plannedFireAt: suspendedAt + plannedOffset };
      h.emit('suspend');
      h.jump(60_000);
      h.emit('resume');
      h.emit('unlock-screen');
      expect(h.canTick(due)).toBe(false);
      await h.advance(0);
      expect(h.canTick(due)).toBe(catchUp ? 'sleep-catch-up' : true);
    } finally { h.dispose(); }
  });

  it('does not probe while there has been no suspend or for a schedule due after wake', () => {
    const probe = vi.fn(async () => false);
    const h = schedulerGate('enforce', probe);
    try {
      h.events.emit('lock-screen');
      h.jump(8 * 60 * 60_000);
      h.events.emit('resume');
      h.events.emit('unlock-screen');
      expect(h.canTick(h.due)).toBe(true);
      h.wake();
      expect(h.canTick({ ...h.due, plannedFireAt: h.getNow() + 1_000 })).toBe(true);
      expect(probe).not.toHaveBeenCalled();
    } finally { h.dispose(); }
  });
});

describe('sleep-aware chronological replay', () => {
  it('keeps genuine sleeps asleep and brief bounces unconfirmed, but recognizes unlocks and unattended stable wakes', () => {
    const h = harness();
    const events = JSON.parse(readFileSync(new URL('./fixtures/sleep-power-events.json', import.meta.url), 'utf8')) as Array<[number, string]>;
    const lockOnlyStartMs = 2_506_566_436;
    const lockOnlyEndMs = 2_533_719_780;
    let resumes = 0;
    let unlockBeforeResume = 0;
    let bounces = 0;
    let resumeAt: number | undefined;
    let unlocked = false;
    for (const [at, event] of events) {
      const before = h.tracker.getState();
      if (before === 'asleep') {
        h.jump(at - h.getNow());
        expect(h.tracker.getState()).toBe('asleep');
      } else {
        h.advance(at - h.getNow());
      }
      if (event === 'suspend') {
        if (resumeAt !== undefined && at - resumeAt < 60_000 && !unlocked) {
          expect(h.tracker.getState()).toBe('waking');
          bounces++;
        }
        resumeAt = undefined;
        unlocked = false;
      }
      h.emit(event);
      if (event === 'suspend') expect(h.tracker.getState()).toBe('asleep');
      if (event === 'resume') {
        expect(h.tracker.getState()).toBe(before === 'awake' && unlocked ? 'awake' : 'waking');
        resumes++;
        resumeAt = at;
      }
      if (event === 'unlock-screen') {
        unlocked = true;
        if (before === 'asleep') unlockBeforeResume++;
        expect(h.tracker.getState()).toBe('awake');
      }
      if (at >= lockOnlyStartMs && at <= lockOnlyEndMs) {
        expect(h.tracker.getState()).toBe('awake');
      }
    }
    expect(resumes).toBe(213);
    expect(unlockBeforeResume).toBe(2);
    expect(bounces).toBe(147);
    expect(h.log.mock.calls.filter(([message, fields]) => message === 'state changed' && fields.reason === 'unlock').length).toBeGreaterThan(0);
  });

  it.each(['linux', 'win32'] as const)('tracks real OS suspend and resume timestamps on %s even when sleep work gating is off', (platform) => {
    const off = harness(platform);
    expect(off.tracker.getMode()).toBe('off');
    expect(off.tracker.didSystemSuspendSince(0)).toBe(false);

    const beforeSuspend = off.getNow();
    off.jump(45_000);
    expect(off.tracker.didSystemSuspendSince(beforeSuspend)).toBe(false);

    const suspendedAt = off.getNow();
    off.emit('suspend');
    expect(off.tracker.didSystemSuspendSince(suspendedAt)).toBe(true);

    off.jump(60_000);
    off.emit('resume');
    const resumedAt = off.getNow();
    expect(off.tracker.didSystemSuspendSince(suspendedAt)).toBe(true);
    expect(off.tracker.didSystemSuspendSince(resumedAt + 1)).toBe(false);
    expect(off.tracker.isHeld()).toBe(false);
    expect(off.tracker.powerSleepTime()).toEqual({ suspended: false, suspendedMs: 0 });
  });

  it('tracks real OS suspend and resume timestamps independently of shadow mode for gap classification', () => {
    const h = harness('darwin', 'shadow');
    const t0 = h.getNow();
    expect(h.tracker.didSystemSuspendSince(t0)).toBe(false);

    h.jump(45_000);
    expect(h.tracker.didSystemSuspendSince(t0)).toBe(false);

    const beforeSuspend = h.getNow();
    h.emit('suspend');
    expect(h.tracker.didSystemSuspendSince(beforeSuspend)).toBe(true);

    h.jump(60_000);
    h.emit('resume');
    const afterResume = h.getNow();
    expect(h.tracker.didSystemSuspendSince(beforeSuspend)).toBe(true);

    h.advance(SLEEP_WAKE_STABLE_MS);
    expect(h.tracker.getState()).toBe('awake');
    expect(h.tracker.didSystemSuspendSince(afterResume + 1)).toBe(false);
  });
});
