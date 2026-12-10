import { describe, expect, it } from 'vitest';
import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_OOPS_MS,
  companionAvatarOwnerKey,
  companionAvatarSettleDelayMs,
  companionAvatarTerminalKey,
  liveCompanionActivity,
  observeCompanionAvatarTerminal,
  resolveCompanionAvatarState,
} from '../animated-avatar/companionAvatarState';

const NOW = 1_000_000;

describe('resolveCompanionAvatarState', () => {
  it('stays idle without activity or while a stop is in flight', () => {
    expect(resolveCompanionAvatarState(null, NOW)).toEqual({ state: 'idle', settlesAtMs: null });
    expect(resolveCompanionAvatarState({ phase: 'running', gracefulStopState: 'requested' }, NOW).state).toBe('idle');
  });

  it.each([
    [undefined, 'thinking'],
    ['thinking', 'thinking'],
    ['processing', 'thinking'],
    ['compacting', 'thinking'],
    ['replying', 'coding'],
    ['reading-file', 'coding'],
    ['saving-file', 'coding'],
    ['testing', 'coding'],
  ] as const)('maps running phase %s to %s', (workingPhase, state) => {
    expect(resolveCompanionAvatarState({ phase: 'running', workingPhase }, NOW)).toEqual({ state, settlesAtMs: null });
  });

  it('celebrates a fresh completion and settles back to idle', () => {
    const finishedAt = NOW - 1000;
    expect(resolveCompanionAvatarState({ phase: 'completed', lastActivityAtMs: finishedAt }, NOW)).toEqual({
      state: 'done',
      settlesAtMs: finishedAt + COMPANION_AVATAR_DONE_MS,
    });
    expect(
      resolveCompanionAvatarState({ phase: 'completed', lastActivityAtMs: finishedAt }, finishedAt + COMPANION_AVATAR_DONE_MS).state,
    ).toBe('idle');
  });

  it('shows a fresh error for its hold window only', () => {
    const failedAt = NOW - 2000;
    expect(resolveCompanionAvatarState({ phase: 'error', lastActivityAtMs: failedAt }, NOW).state).toBe('oops');
    expect(resolveCompanionAvatarState({ phase: 'error', lastActivityAtMs: failedAt }, failedAt + COMPANION_AVATAR_OOPS_MS).state).toBe('idle');
    expect(resolveCompanionAvatarState({ phase: 'error' }, NOW).state).toBe('idle');
  });

  it('keeps waiting-for-user phases calm', () => {
    expect(resolveCompanionAvatarState({ phase: 'needs-interaction', lastActivityAtMs: NOW }, NOW).state).toBe('idle');
  });
});

describe('companion avatar terminal holds', () => {
  const HOUR = 60 * 60_000;
  const remoteClockSkews = [5 * 60_000, HOUR, 30 * 24 * HOUR];

  it.each(remoteClockSkews)('bounds a completion to the local hold when the remote clock runs %i ms ahead', (skew) => {
    const activity = { phase: 'completed', lastActivityAtMs: NOW + skew };
    const hold = observeCompanionAvatarTerminal(null, activity, NOW);
    expect(resolveCompanionAvatarState(activity, NOW, hold)).toEqual({
      state: 'done',
      settlesAtMs: NOW + COMPANION_AVATAR_DONE_MS,
    });
    expect(resolveCompanionAvatarState(activity, NOW + COMPANION_AVATAR_DONE_MS - 1, hold).state).toBe('done');
    expect(resolveCompanionAvatarState(activity, NOW + COMPANION_AVATAR_DONE_MS, hold).state).toBe('idle');
  });

  it.each(remoteClockSkews)('bounds a failure to the local hold when the remote clock runs %i ms ahead', (skew) => {
    const activity = { phase: 'error', lastActivityAtMs: NOW + skew };
    const hold = observeCompanionAvatarTerminal(null, activity, NOW);
    expect(resolveCompanionAvatarState(activity, NOW, hold)).toEqual({
      state: 'oops',
      settlesAtMs: NOW + COMPANION_AVATAR_OOPS_MS,
    });
    expect(resolveCompanionAvatarState(activity, NOW + COMPANION_AVATAR_OOPS_MS, hold).state).toBe('idle');
  });

  it('bounds a terminal hold to the local clock without a recorded observation', () => {
    expect(resolveCompanionAvatarState({ phase: 'completed', lastActivityAtMs: NOW + 30 * 24 * HOUR }, NOW)).toEqual({
      state: 'done',
      settlesAtMs: NOW + COMPANION_AVATAR_DONE_MS,
    });
    expect(resolveCompanionAvatarState({ phase: 'error', lastActivityAtMs: NOW + 30 * 24 * HOUR }, NOW)).toEqual({
      state: 'oops',
      settlesAtMs: NOW + COMPANION_AVATAR_OOPS_MS,
    });
  });

  it('keeps the first local observation for repeated snapshots of the same terminal event', () => {
    const activity = { phase: 'completed', lastActivityAtMs: NOW + HOUR };
    const first = observeCompanionAvatarTerminal(null, activity, NOW);
    const repeated = observeCompanionAvatarTerminal(first, { ...activity }, NOW + COMPANION_AVATAR_DONE_MS + HOUR);
    expect(repeated).toBe(first);
    expect(resolveCompanionAvatarState({ ...activity }, NOW + COMPANION_AVATAR_DONE_MS + HOUR, repeated).state).toBe('idle');
  });

  it('keeps the first observation across a running interval and a snapshot restore', () => {
    const terminal = { phase: 'completed', lastActivityAtMs: NOW + HOUR };
    const first = observeCompanionAvatarTerminal(null, terminal, NOW);
    const throughRunning = observeCompanionAvatarTerminal(first, { phase: 'running' }, NOW + 1_000);
    const restored = observeCompanionAvatarTerminal(throughRunning, terminal, NOW + COMPANION_AVATAR_DONE_MS + 1);
    expect(restored).toBe(first);
    expect(resolveCompanionAvatarState(terminal, NOW + COMPANION_AVATAR_DONE_MS + 1, restored).state).toBe('idle');
  });

  it('opens a fresh observation for a new terminal event', () => {
    const first = observeCompanionAvatarTerminal(null, { phase: 'completed', lastActivityAtMs: NOW }, NOW);
    const failure = { phase: 'error', lastActivityAtMs: NOW + 10_000 };
    const next = observeCompanionAvatarTerminal(first, failure, NOW + 10_000);
    expect(next).not.toBe(first);
    expect(resolveCompanionAvatarState(failure, NOW + 10_000, next).state).toBe('oops');
  });

  it('ignores a stale observation recorded for another terminal event', () => {
    const hold = observeCompanionAvatarTerminal(null, { phase: 'completed', lastActivityAtMs: NOW }, NOW);
    const failure = { phase: 'error', lastActivityAtMs: NOW + 10_000 };
    expect(resolveCompanionAvatarState(failure, NOW + 10_000, hold).state).toBe('oops');
  });

  it('names holds only for timed terminal events', () => {
    expect(companionAvatarTerminalKey({ phase: 'completed', lastActivityAtMs: 7 })).not.toBeNull();
    expect(companionAvatarTerminalKey({ phase: 'error', lastActivityAtMs: 7 })).not.toBeNull();
    expect(companionAvatarTerminalKey({ phase: 'completed' })).toBeNull();
    expect(companionAvatarTerminalKey({ phase: 'running' })).toBeNull();
    expect(companionAvatarTerminalKey(null)).toBeNull();
  });

  it('clamps the settle timer delay into the hold window', () => {
    expect(companionAvatarSettleDelayMs({ state: 'done', settlesAtMs: NOW + 30 * 24 * HOUR }, NOW))
      .toBe(COMPANION_AVATAR_DONE_MS);
    expect(companionAvatarSettleDelayMs({ state: 'oops', settlesAtMs: NOW + 100 }, NOW)).toBe(100);
    expect(companionAvatarSettleDelayMs({ state: 'oops', settlesAtMs: NOW - 1 }, NOW)).toBe(0);
    expect(companionAvatarSettleDelayMs({ state: 'thinking', settlesAtMs: null }, NOW)).toBeNull();
  });
});

describe('liveCompanionActivity', () => {
  it('prefers a running session over newer settled ones', () => {
    const running = { phase: 'running', lastActivityAtMs: 10 };
    expect(liveCompanionActivity([{ phase: 'completed', lastActivityAtMs: 50 }, undefined, running])).toBe(running);
  });

  it('falls back to the most recent activity', () => {
    const latest = { phase: 'error', lastActivityAtMs: 40 };
    expect(liveCompanionActivity([{ phase: 'completed', lastActivityAtMs: 30 }, latest, null])).toBe(latest);
    expect(liveCompanionActivity([])).toBeNull();
  });
});

describe('companionAvatarOwnerKey', () => {
  it('scopes remote companions by device', () => {
    expect(companionAvatarOwnerKey({ id: 'bot-1' })).toBe('bot-1');
    expect(companionAvatarOwnerKey({ id: 'bot-1', deviceId: 'mac-2' })).toBe('mac-2:bot-1');
  });
});
