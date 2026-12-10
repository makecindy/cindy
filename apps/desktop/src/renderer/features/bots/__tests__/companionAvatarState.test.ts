import { beforeEach, describe, expect, it } from 'vitest';

import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_HOLD_LIMIT,
  COMPANION_AVATAR_OOPS_MS,
  companionAvatarHoldStatsForTests,
  companionAvatarOwnerKey,
  companionAvatarScope,
  companionAvatarSettleDelayMs,
  companionAvatarTerminalKey,
  liveCompanionActivity,
  observeCompanionAvatarTerminal,
  resetCompanionAvatarHoldsForTests,
  resolveCompanionAvatarState,
  type CompanionAvatarActivity,
} from '../animated-avatar/companionAvatarState';

const NOW = 1_000_000;
const HOUR = 60 * 60_000;

beforeEach(() => {
  dataOwnerTesting.reset();
  resetCompanionAvatarHoldsForTests();
});

function remoteActivity(
  phase: string,
  overrides: Partial<CompanionAvatarActivity> = {},
): CompanionAvatarActivity {
  return { phase, deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1', ...overrides };
}

function observe(activity: CompanionAvatarActivity, nowMs: number) {
  return observeCompanionAvatarTerminal(null, activity, nowMs);
}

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

  it('celebrates a fresh local completion and settles back to idle', () => {
    const finishedAt = NOW - 1000;
    expect(resolveCompanionAvatarState({ phase: 'completed', lastActivityAtMs: finishedAt }, NOW)).toEqual({
      state: 'done',
      settlesAtMs: finishedAt + COMPANION_AVATAR_DONE_MS,
    });
    expect(
      resolveCompanionAvatarState({ phase: 'completed', lastActivityAtMs: finishedAt }, finishedAt + COMPANION_AVATAR_DONE_MS).state,
    ).toBe('idle');
  });

  it('shows a fresh local error for its hold window only', () => {
    const failedAt = NOW - 2000;
    expect(resolveCompanionAvatarState({ phase: 'error', lastActivityAtMs: failedAt }, NOW).state).toBe('oops');
    expect(resolveCompanionAvatarState({ phase: 'error', lastActivityAtMs: failedAt }, failedAt + COMPANION_AVATAR_OOPS_MS).state).toBe('idle');
    expect(resolveCompanionAvatarState({ phase: 'error' }, NOW).state).toBe('idle');
  });

  it('keeps waiting-for-user phases calm', () => {
    expect(resolveCompanionAvatarState({ phase: 'needs-interaction', lastActivityAtMs: NOW }, NOW).state).toBe('idle');
  });
});

describe('companion avatar shared terminal holds', () => {
  it.each([
    ['ahead of the local clock', HOUR],
    ['behind the local clock', -HOUR],
    ['without a timestamp', null],
  ] as const)('holds a witnessed remote completion for the nominal duration %s', (_label, skew) => {
    observe(remoteActivity('running', { workingPhase: 'thinking' }), NOW);
    const terminal = remoteActivity('completed', skew === null ? {} : { lastActivityAtMs: NOW + skew });
    const hold = observe(terminal, NOW + 500);
    expect(hold?.settlesAtMs).toBe(NOW + 500 + COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(terminal, NOW + 500, hold)).toEqual({
      state: 'done',
      settlesAtMs: NOW + 500 + COMPANION_AVATAR_DONE_MS,
    });
    expect(resolveCompanionAvatarState(terminal, NOW + 500 + COMPANION_AVATAR_DONE_MS - 1, hold).state).toBe('done');
    expect(resolveCompanionAvatarState(terminal, NOW + 500 + COMPANION_AVATAR_DONE_MS, hold).state).toBe('idle');
  });

  it.each([
    ['ahead of the local clock', HOUR],
    ['behind the local clock', -HOUR],
    ['without a timestamp', null],
  ] as const)('holds a witnessed remote failure for the nominal duration %s', (_label, skew) => {
    observe(remoteActivity('running', { workingPhase: 'testing' }), NOW);
    const terminal = remoteActivity('error', skew === null ? {} : { lastActivityAtMs: NOW + skew });
    const hold = observe(terminal, NOW + 200);
    expect(hold?.settlesAtMs).toBe(NOW + 200 + COMPANION_AVATAR_OOPS_MS);
    expect(resolveCompanionAvatarState(terminal, NOW + 200, hold).state).toBe('oops');
    expect(resolveCompanionAvatarState(terminal, NOW + 200 + COMPANION_AVATAR_OOPS_MS, hold).state).toBe('idle');
  });

  it('keeps a first-seen remote terminal idle instead of replaying a finished turn', () => {
    const terminal = remoteActivity('completed', { lastActivityAtMs: NOW - 5 });
    expect(observe(terminal, NOW)).toBeNull();
    expect(companionAvatarTerminalKey(terminal)).toBeNull();
    expect(resolveCompanionAvatarState(terminal, NOW)).toEqual({ state: 'idle', settlesAtMs: null });
    const failure = remoteActivity('error', { sessionId: 'sess-2' });
    expect(observe(failure, NOW)).toBeNull();
    expect(resolveCompanionAvatarState(failure, NOW).state).toBe('idle');
  });

  it('does not extend a hold when the same terminal snapshot keeps arriving', () => {
    observe(remoteActivity('running'), NOW);
    const terminal = remoteActivity('completed');
    const first = observe(terminal, NOW);
    const repeated = observe({ ...terminal }, NOW + 1_000);
    expect(repeated?.key).toBe(first?.key);
    expect(repeated?.settlesAtMs).toBe(first?.settlesAtMs);
    expect(observe({ ...terminal }, NOW + COMPANION_AVATAR_DONE_MS - 1)?.settlesAtMs).toBe(first?.settlesAtMs);
    expect(observe({ ...terminal }, NOW + COMPANION_AVATAR_DONE_MS)).toBeNull();
    expect(resolveCompanionAvatarState(terminal, NOW + COMPANION_AVATAR_DONE_MS)).toEqual({
      state: 'idle',
      settlesAtMs: null,
    });
    expect(observe({ ...terminal }, NOW + 2 * COMPANION_AVATAR_DONE_MS)).toBeNull();
  });

  it('opens a fresh hold for the next witnessed turn of the same remote session', () => {
    observe(remoteActivity('running'), NOW);
    const first = observe(remoteActivity('completed'), NOW + 100);
    observe(remoteActivity('running'), NOW + 1_000);
    const second = observe(remoteActivity('completed'), NOW + 2_000);
    expect(second?.key).not.toBe(first?.key);
    expect(second?.settlesAtMs).toBe(NOW + 2_000 + COMPANION_AVATAR_DONE_MS);
  });

  it('shares one hold between the roster surface and the session bubble', () => {
    const bubbleRunning = remoteActivity('running', { workingPhase: 'replying' });
    observe(bubbleRunning, NOW);
    const rosterTerminal = remoteActivity('completed', { lastActivityAtMs: NOW + HOUR });
    const rosterHold = observe(rosterTerminal, NOW + 300);
    const bubbleTerminal = remoteActivity('completed');
    expect(companionAvatarTerminalKey(bubbleTerminal)).toBe(companionAvatarTerminalKey(rosterTerminal));
    expect(resolveCompanionAvatarState(bubbleTerminal, NOW + 300, rosterHold)).toEqual({
      state: 'done',
      settlesAtMs: NOW + 300 + COMPANION_AVATAR_DONE_MS,
    });
    expect(resolveCompanionAvatarState(rosterTerminal, NOW + 300 + COMPANION_AVATAR_DONE_MS, rosterHold).state).toBe('idle');
    expect(resolveCompanionAvatarState(bubbleTerminal, NOW + 300 + COMPANION_AVATAR_DONE_MS, rosterHold).state).toBe('idle');
  });

  it('clears the shared holds when the data owner changes', () => {
    observe(remoteActivity('running'), NOW);
    const hold = observe(remoteActivity('completed'), NOW);
    expect(resolveCompanionAvatarState(remoteActivity('completed'), NOW + 1, hold).state).toBe('done');
    setDataOwnerGeneration('owner-b', 3);
    expect(companionAvatarHoldStatsForTests()).toEqual({ records: 0, holds: 0 });
    expect(companionAvatarTerminalKey(remoteActivity('completed'))).toBeNull();
    expect(observe(remoteActivity('completed'), NOW + 1)).toBeNull();
    expect(resolveCompanionAvatarState(remoteActivity('completed'), NOW + 1)).toEqual({
      state: 'idle',
      settlesAtMs: null,
    });
  });

  it('drops expired holds on read and bounds the store', () => {
    for (let index = 0; index < COMPANION_AVATAR_HOLD_LIMIT * 2; index += 1) {
      const scope = { sessionId: `sess-${index}` };
      observe(remoteActivity('running', scope), NOW);
      observe(remoteActivity('completed', scope), NOW + 1);
    }
    const stats = companionAvatarHoldStatsForTests();
    expect(stats.records).toBeLessThanOrEqual(COMPANION_AVATAR_HOLD_LIMIT);
    expect(stats.holds).toBeLessThanOrEqual(COMPANION_AVATAR_HOLD_LIMIT);
    const lateSession = { sessionId: 'sess-recent' };
    observe(remoteActivity('running', lateSession), NOW + 10_000);
    expect(observe(remoteActivity('completed', lateSession), NOW + 10_000)).not.toBeNull();
    expect(observe(remoteActivity('completed', lateSession), NOW + 10_000 + COMPANION_AVATAR_DONE_MS)).toBeNull();
    expect(companionAvatarHoldStatsForTests().holds).toBe(0);
  });

  it('keeps local holds tied to the local session timestamp', () => {
    const finishedAt = NOW - 500;
    const local = { phase: 'completed', sessionId: 'local-session', lastActivityAtMs: finishedAt };
    const hold = observe(local, NOW);
    expect(hold?.settlesAtMs).toBe(finishedAt + COMPANION_AVATAR_DONE_MS);
    expect(hold?.observedAtMs).toBe(finishedAt);
    expect(companionAvatarTerminalKey(local)).toBe(`local|local-session|done|s${finishedAt}`);
    expect(observe({ ...local }, finishedAt + COMPANION_AVATAR_DONE_MS)).toBeNull();
  });

  it('bounds a local hold to the local clock even when its timestamp is ahead', () => {
    const future = { phase: 'completed', sessionId: 'local-future', lastActivityAtMs: NOW + HOUR };
    const hold = observe(future, NOW);
    expect(hold?.settlesAtMs).toBe(NOW + COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(future, NOW, hold).state).toBe('done');
    expect(resolveCompanionAvatarState(future, NOW + COMPANION_AVATAR_DONE_MS, hold).state).toBe('idle');
  });

  it('names holds per device, session and terminal phase', () => {
    const running = remoteActivity('running');
    observe(running, NOW);
    observe(remoteActivity('completed'), NOW);
    expect(companionAvatarScope(remoteActivity('completed'))).toBe('device:device-1|sess-1');
    expect(companionAvatarScope({ phase: 'completed', ownerId: 'bot-9' })).toBe('local|bot-9');
    expect(companionAvatarScope({ phase: 'completed' })).toBe('local|');
    expect(companionAvatarTerminalKey(remoteActivity('running'))).toBeNull();
    expect(companionAvatarTerminalKey(remoteActivity('completed'))).toMatch(/^device:device-1\|sess-1\|done\|#\d+$/);
    expect(companionAvatarTerminalKey(remoteActivity('error'))).toBeNull();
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
