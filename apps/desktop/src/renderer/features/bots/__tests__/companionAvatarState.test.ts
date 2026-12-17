import { beforeEach, describe, expect, it } from 'vitest';

import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { RemoteBot } from '../remoteBotRoster';
import { remoteCompanionAvatarActivity } from '../teammateRosterStatus';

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
  clearRemoteSessionActivity();
});

function remoteBot(overrides: Partial<RemoteBot> = {}): RemoteBot {
  return {
    id: 'bot-1',
    deviceId: 'device-1',
    deviceName: 'Office',
    name: '小可',
    avatar: '',
    avatarColor: '',
    description: '',
    preview: '',
    activityAt: 0,
    sessionId: 'sess-1',
    online: true,
    ...overrides,
  };
}

function remoteActivity(
  phase: string,
  overrides: Partial<CompanionAvatarActivity> = {},
): CompanionAvatarActivity {
  return { phase, deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1', ...overrides };
}

function observe(activity: CompanionAvatarActivity | null | undefined, nowMs: number) {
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
  function liveRunning(overrides: Partial<CompanionAvatarActivity> = {}): CompanionAvatarActivity {
    return remoteActivity('running', { workingPhase: 'thinking', stream: 'live', ...overrides });
  }

  function liveTerminal(eventId: string, phase = 'completed'): CompanionAvatarActivity {
    return remoteActivity(phase, { stream: 'live', eventId });
  }

  function rosterRunning(): CompanionAvatarActivity {
    return remoteActivity('running', { workingPhase: 'thinking' });
  }

  it.each([
    ['ahead of the local clock', HOUR],
    ['behind the local clock', -HOUR],
    ['without a timestamp', null],
  ] as const)('holds a witnessed remote completion for the nominal duration %s', (_label, skew) => {
    observe(rosterRunning(), NOW);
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
    observe(rosterRunning(), NOW);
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
    observe(rosterRunning(), NOW);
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

  it('opens a new hold for a new roster completion identity without a running snapshot', () => {
    observe(rosterRunning(), NOW);
    const first = observe(remoteActivity('completed', { eventId: 'r1' }), NOW + 100);
    expect(first?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    const second = observe(remoteActivity('completed', { eventId: 'r2' }), NOW + 2_000);
    expect(second?.key).not.toBe(first?.key);
    expect(second?.settlesAtMs).toBe(NOW + 2_000 + COMPANION_AVATAR_DONE_MS);
    expect(observe(remoteActivity('completed', { eventId: 'r2' }), NOW + 2_100)?.settlesAtMs)
      .toBe(NOW + 2_000 + COMPANION_AVATAR_DONE_MS);
  });

  it('opens a new hold for a new live completion token and ignores the old one', () => {
    observe(liveRunning(), NOW);
    const first = observe(liveTerminal('turn-1'), NOW + 100);
    expect(observe(liveTerminal('turn-1'), NOW + 2_000)?.key).toBe(first?.key);
    const second = observe(liveTerminal('turn-2'), NOW + 2_500);
    expect(second?.key).not.toBe(first?.key);
    expect(second?.settlesAtMs).toBe(NOW + 2_500 + COMPANION_AVATAR_DONE_MS);
    expect(observe(liveTerminal('turn-2'), NOW + 3_000)?.key).toBe(second?.key);
  });

  it('treats terminals without an identity the same way on the first and later turns', () => {
    expect(observe(remoteActivity('completed'), NOW)).toBeNull();
    observe(rosterRunning(), NOW + 100);
    const first = observe(remoteActivity('completed'), NOW + 200);
    expect(first?.settlesAtMs).toBe(NOW + 200 + COMPANION_AVATAR_DONE_MS);
    expect(observe(remoteActivity('completed'), NOW + 2_000)?.key).toBe(first?.key);
    observe(rosterRunning(), NOW + 4_000);
    const second = observe(remoteActivity('completed'), NOW + 4_100);
    expect(second?.key).not.toBe(first?.key);
    expect(second?.settlesAtMs).toBe(NOW + 4_100 + COMPANION_AVATAR_DONE_MS);
  });

  it('keeps an unfinished hold when the source switches and only records the new identity', () => {
    observe(rosterRunning(), NOW);
    const snapshotHold = observe(remoteActivity('completed', { eventId: 'r1' }), NOW + 100);
    expect(snapshotHold?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    const live = observe(liveTerminal('turn-1'), NOW + 1_000);
    expect(live?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(liveTerminal('turn-1'), NOW + 1_000, live)).toEqual({
      state: 'done',
      settlesAtMs: NOW + 100 + COMPANION_AVATAR_DONE_MS,
    });
    expect(observe(liveTerminal('turn-1'), NOW + 100 + COMPANION_AVATAR_DONE_MS)).toBeNull();
    const fresh = observe(liveTerminal('turn-2'), NOW + 5_000);
    expect(fresh?.settlesAtMs).toBe(NOW + 5_000 + COMPANION_AVATAR_DONE_MS);
    observe(liveRunning(), NOW + 6_000);
    expect(resolveCompanionAvatarState(liveRunning(), NOW + 6_000).state).toBe('thinking');
    const snapshot = observe(remoteActivity('completed', { eventId: 'r2' }), NOW + 8_000);
    expect(snapshot).toBeNull();
    const next = observe(remoteActivity('completed', { eventId: 'r3' }), NOW + 9_000);
    expect(next?.settlesAtMs).toBe(NOW + 9_000 + COMPANION_AVATAR_DONE_MS);
  });

  it('treats a new terminal type with the same event id as a new failure', () => {
    observe(rosterRunning(), NOW);
    const done = observe(remoteActivity('completed', { eventId: 'r1000' }), NOW);
    expect(done?.state).toBe('done');
    expect(done?.settlesAtMs).toBe(NOW + COMPANION_AVATAR_DONE_MS);
    observe(rosterRunning(), NOW + 1_000);
    const oops = observe(remoteActivity('error', { eventId: 'r1000' }), NOW + 1_100);
    expect(oops?.state).toBe('oops');
    expect(oops?.settlesAtMs).toBe(NOW + 1_100 + COMPANION_AVATAR_OOPS_MS);
  });

  it('shows a same-id failure even without an observed running', () => {
    observe(remoteActivity('completed', { eventId: 'r1000' }), NOW);
    const oops = observe(remoteActivity('error', { eventId: 'r1000' }), NOW + 500);
    expect(oops?.state).toBe('oops');
    expect(oops?.settlesAtMs).toBe(NOW + 500 + COMPANION_AVATAR_OOPS_MS);
  });

  it('does not replay the same terminal type and identity after a new running', () => {
    observe(rosterRunning(), NOW);
    const done = observe(remoteActivity('completed', { eventId: 'r1000' }), NOW);
    expect(done?.settlesAtMs).toBe(NOW + COMPANION_AVATAR_DONE_MS);
    observe(rosterRunning(), NOW + 500);
    expect(observe(remoteActivity('completed', { eventId: 'r1000' }), NOW + 600)).toBeNull();
    expect(resolveCompanionAvatarState(remoteActivity('completed', { eventId: 'r1000' }), NOW + 600))
      .toEqual({ state: 'idle', settlesAtMs: null });
  });

  it('keeps an active roster hold when the live source shows a completion', () => {
    observe(rosterRunning(), NOW);
    const hold = observe(remoteActivity('completed', { eventId: 'r1' }), NOW + 100);
    expect(hold?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    const live = observe(liveTerminal('turn-T'), NOW + 1_100);
    expect(live?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    expect(observe(liveTerminal('turn-T'), NOW + 1_200)?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(liveTerminal('turn-T'), NOW + 1_200, live).state).toBe('done');
  });

  it('shows a running first live entry immediately after a source switch', () => {
    observe(rosterRunning(), NOW);
    observe(remoteActivity('completed', { eventId: 'r1' }), NOW + 100);
    expect(observe(liveRunning(), NOW + 1_100)).toBeNull();
    expect(resolveCompanionAvatarState(liveRunning(), NOW + 1_100).state).toBe('thinking');
  });

  it('keeps a new live completion when a running reopens the same source', () => {
    observe(liveRunning(), NOW);
    const first = observe(liveTerminal('turn-1'), NOW + 100);
    expect(first?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    observe(liveRunning(), NOW + 2_000);
    expect(observe(liveTerminal('turn-1'), NOW + 2_100)).toBeNull();
    const second = observe(liveTerminal('turn-2'), NOW + 2_200);
    expect(second?.key).not.toBe(first?.key);
    expect(second?.settlesAtMs).toBe(NOW + 2_200 + COMPANION_AVATAR_DONE_MS);
  });

  it('shares one hold between the surfaces that resolve the same source', () => {
    observe(liveRunning(), NOW);
    const first = observe(liveTerminal('turn-1'), NOW + 300);
    const second = observe(liveTerminal('turn-1'), NOW + 400);
    expect(second?.key).toBe(first?.key);
    expect(companionAvatarTerminalKey(liveTerminal('turn-1'))).toBe(first?.key);
    expect(resolveCompanionAvatarState(liveTerminal('turn-1'), NOW + 400, second)).toEqual({
      state: 'done',
      settlesAtMs: NOW + 300 + COMPANION_AVATAR_DONE_MS,
    });
    expect(resolveCompanionAvatarState(liveTerminal('turn-1'), NOW + 300 + COMPANION_AVATAR_DONE_MS, second).state).toBe('idle');
  });

  it('opens a new hold when a new terminal identity reports another state', () => {
    observe(rosterRunning(), NOW);
    const done = observe(remoteActivity('completed', { eventId: 'r1' }), NOW);
    expect(done?.state).toBe('done');
    const oops = observe(remoteActivity('error', { eventId: 'r2' }), NOW + 500);
    expect(oops?.state).toBe('oops');
    expect(oops?.settlesAtMs).toBe(NOW + 500 + COMPANION_AVATAR_OOPS_MS);
    const failure = remoteActivity('error', { eventId: 'r2' });
    expect(resolveCompanionAvatarState(failure, NOW + 500, oops).state).toBe('oops');
    expect(resolveCompanionAvatarState(failure, NOW + 500 + COMPANION_AVATAR_OOPS_MS, oops).state).toBe('idle');
  });

  it('clears the shared holds when the data owner changes', () => {
    observe(rosterRunning(), NOW);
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

  it('keeps an active session hold while more than the limit of other sessions come and go', () => {
    const active = { sessionId: 'active-session' };
    observe(remoteActivity('running', { ...active, stream: 'live' }), NOW);
    const hold = observe(remoteActivity('completed', { ...active, stream: 'live', eventId: 'turn-active' }), NOW + 100);
    expect(hold?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    for (let index = 0; index < COMPANION_AVATAR_HOLD_LIMIT * 2; index += 1) {
      const churn = { sessionId: `churn-${index}` };
      observe(remoteActivity('running', churn), NOW + 200);
      observe(remoteActivity('completed', churn), NOW + 300);
      const touched = observe(remoteActivity('completed', { ...active, stream: 'live', eventId: 'turn-active' }), NOW + 400 + index);
      expect(touched?.key).toBe(hold?.key);
    }
    expect(companionAvatarHoldStatsForTests().records).toBeLessThanOrEqual(COMPANION_AVATAR_HOLD_LIMIT);
    expect(observe(remoteActivity('completed', { ...active, stream: 'live', eventId: 'turn-active' }), NOW + 100 + COMPANION_AVATAR_DONE_MS - 1)?.key)
      .toBe(hold?.key);
    expect(observe(remoteActivity('completed', { ...active, stream: 'live', eventId: 'turn-active' }), NOW + 100 + COMPANION_AVATAR_DONE_MS)).toBeNull();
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

  it('names holds per device, session, source and event identity', () => {
    observe(liveRunning(), NOW);
    observe(liveTerminal('turn-1'), NOW);
    expect(companionAvatarScope(liveTerminal('turn-1'))).toBe('device:device-1|sess-1');
    expect(companionAvatarScope({ phase: 'completed', ownerId: 'bot-9' })).toBe('local|bot-9');
    expect(companionAvatarScope({ phase: 'completed' })).toBe('local|');
    expect(companionAvatarTerminalKey(remoteActivity('running'))).toBeNull();
    expect(companionAvatarTerminalKey(liveTerminal('turn-1'))).toMatch(/^device:device-1\|sess-1\|done\|live:0:turn-1:/);
    expect(companionAvatarTerminalKey(remoteActivity('completed', { eventId: 'r1' }))).toBeNull();
  });

  it('ends a superseded hold when a new running arrives before the device resets', () => {
    observe(remoteCompanionAvatarActivity(remoteBot({ generation: { phase: 'thinking', startedAt: 1 } })), NOW);
    const bot = remoteBot({ teammateActivity: { phase: 'completed' }, lastReplyAt: NOW + 1_000 });
    const done = remoteCompanionAvatarActivity(bot);
    expect(done).toMatchObject({ stream: 'snapshot', phase: 'completed' });
    expect(observe(done, NOW + 1_000)?.settlesAtMs).toBe(NOW + 1_000 + COMPANION_AVATAR_DONE_MS);
    applyRemoteSessionActivity('device-1', {
      sessionId: 'sess-1',
      phase: 'running',
      workingPhase: 'replying',
      attention: false,
    });
    const running = remoteCompanionAvatarActivity(bot);
    expect(running).toMatchObject({ stream: 'live', phase: 'running' });
    expect(resolveCompanionAvatarState(running, NOW + 3_000).state).toBe('coding');
    observe(running, NOW + 3_000);
    clearRemoteSessionActivity((deviceId) => deviceId === 'device-1');
    const fallback = remoteCompanionAvatarActivity(bot);
    expect(fallback).toMatchObject({ stream: 'snapshot', phase: 'completed' });
    expect(observe(fallback, NOW + 4_000)).toBeNull();
    expect(resolveCompanionAvatarState(fallback, NOW + 4_000)).toEqual({ state: 'idle', settlesAtMs: null });
  });

  it('does not show a superseded hold for a late same-source terminal', () => {
    observe(liveRunning(), NOW);
    expect(observe(liveTerminal('turn-a'), NOW + 100)?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    observe(liveRunning(), NOW + 1_000);
    expect(observe(liveTerminal('turn-a'), NOW + 2_000)).toBeNull();
    expect(resolveCompanionAvatarState(liveTerminal('turn-a'), NOW + 2_000)).toEqual({ state: 'idle', settlesAtMs: null });
    expect(observe(liveTerminal('turn-b'), NOW + 3_000)?.settlesAtMs).toBe(NOW + 3_000 + COMPANION_AVATAR_DONE_MS);
  });

  it('plays the completion that follows a new running', () => {
    observe(rosterRunning(), NOW);
    expect(observe(remoteActivity('completed', { eventId: 'r1000' }), NOW)?.settlesAtMs)
      .toBe(NOW + COMPANION_AVATAR_DONE_MS);
    observe(rosterRunning(), NOW + 500);
    expect(observe(remoteActivity('completed', { eventId: 'r2000' }), NOW + 600)?.settlesAtMs)
      .toBe(NOW + 600 + COMPANION_AVATAR_DONE_MS);
  });

  it('shows each failure after an observed running even with an unchanged identity', () => {
    observe(rosterRunning(), NOW);
    expect(observe(remoteActivity('error', { eventId: 'r1000' }), NOW)?.settlesAtMs)
      .toBe(NOW + COMPANION_AVATAR_OOPS_MS);
    observe(rosterRunning(), NOW + 4_000);
    expect(observe(remoteActivity('error', { eventId: 'r1000' }), NOW + 5_000)?.settlesAtMs)
      .toBe(NOW + 5_000 + COMPANION_AVATAR_OOPS_MS);
  });

  it('does not replay a repeated failure without an observed running', () => {
    observe(rosterRunning(), NOW);
    expect(observe(remoteActivity('error', { eventId: 'r1000' }), NOW)?.settlesAtMs)
      .toBe(NOW + COMPANION_AVATAR_OOPS_MS);
    expect(observe(remoteActivity('error', { eventId: 'r1000' }), NOW + 6_000)).toBeNull();
  });

  it('keeps a type-mismatched source switch idle without extending the old hold', () => {
    observe(rosterRunning(), NOW);
    expect(observe(remoteActivity('completed', { eventId: 'r1' }), NOW + 100)?.settlesAtMs)
      .toBe(NOW + 100 + COMPANION_AVATAR_DONE_MS);
    const switched = observe(liveTerminal('turn-e', 'error'), NOW + 1_000);
    expect(switched).toBeNull();
    expect(resolveCompanionAvatarState(liveTerminal('turn-e', 'error'), NOW + 1_000)).toEqual({ state: 'idle', settlesAtMs: null });
    expect(observe(liveTerminal('turn-e', 'error'), NOW + 3_000)).toBeNull();
    expect(resolveCompanionAvatarState(liveTerminal('turn-e', 'error'), NOW + 100 + COMPANION_AVATAR_DONE_MS)).toEqual({ state: 'idle', settlesAtMs: null });
  });

  it('keeps the reverse type-mismatched source switch idle', () => {
    observe(rosterRunning(), NOW);
    expect(observe(remoteActivity('error', { eventId: 'r1' }), NOW + 100)?.settlesAtMs)
      .toBe(NOW + 100 + COMPANION_AVATAR_OOPS_MS);
    expect(observe(liveTerminal('turn-c'), NOW + 1_000)).toBeNull();
    expect(resolveCompanionAvatarState(liveTerminal('turn-c'), NOW + 1_000)).toEqual({ state: 'idle', settlesAtMs: null });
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
