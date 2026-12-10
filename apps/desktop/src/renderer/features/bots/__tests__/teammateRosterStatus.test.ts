import { beforeEach, describe, expect, it } from 'vitest';

import { __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  getRemoteLiveGeneration,
  removeRemoteSessionActivityEntry,
} from '@/features/device-link/remoteSessionActivityStore';

import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_OOPS_MS,
  companionAvatarTerminalKey,
  observeCompanionAvatarTerminal,
  resetCompanionAvatarHoldsForTests,
  resolveCompanionAvatarState,
} from '../animated-avatar/companionAvatarState';
import type { RemoteBot } from '../remoteBotRoster';
import {
  remoteCompanionAvatarActivity,
  resolveRemoteCompanionAvatarActivity,
} from '../teammateRosterStatus';

const NOW = 1_000_000;
const HOUR = 60 * 60_000;

beforeEach(() => {
  dataOwnerTesting.reset();
  resetCompanionAvatarHoldsForTests();
  clearRemoteSessionActivity();
});

function pushLive(activity: Record<string, unknown>) {
  applyRemoteSessionActivity('device-1', { sessionId: 'sess-1', ...activity });
}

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

function witnessTransition(phase: 'completed' | 'error', nowMs: number) {
  const running = remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'running' } }));
  observeCompanionAvatarTerminal(null, running, nowMs - 1_000);
  const terminal = remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase } }));
  return observeCompanionAvatarTerminal(null, terminal, nowMs);
}

describe('remoteCompanionAvatarActivity', () => {
  it('keeps in-flight remote work mapped to thinking and coding from the roster snapshot', () => {
    const identity = { deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1', stream: 'snapshot' };
    expect(remoteCompanionAvatarActivity(remoteBot({ generation: { phase: 'thinking', startedAt: 1 } })))
      .toEqual({ ...identity, phase: 'running', workingPhase: 'thinking' });
    expect(remoteCompanionAvatarActivity(remoteBot({ generation: { phase: 'replying', startedAt: 1 } })))
      .toEqual({ ...identity, phase: 'running', workingPhase: 'replying' });
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'running' } })))
      .toEqual({ ...identity, phase: 'running' });
  });

  it('keeps the terminal phase and its snapshot event identity without a clock', () => {
    const identity = { deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1', stream: 'snapshot' };
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'completed' } })))
      .toEqual({ ...identity, phase: 'completed' });
    expect(remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'error' },
      activityAt: Number.NaN,
      lastReplyAt: 0,
    }))).toEqual({ ...identity, phase: 'error' });
    expect(remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: 12_000,
      lastReplyAt: 15_000,
    }))).toEqual({ ...identity, phase: 'completed', lastActivityAtMs: 15_000, eventId: 'r15000' });
    expect(remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: 20_000,
      lastReplyAt: 15_000,
    }))).toEqual({ ...identity, phase: 'completed', lastActivityAtMs: 20_000, eventId: 'r15000' });
    expect(remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: 20_000,
    }))).toEqual({ ...identity, phase: 'completed', lastActivityAtMs: 20_000 });
  });

  it('stays idle on a first snapshot that is already terminal', () => {
    const terminal = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: NOW - 5,
    }));
    expect(resolveCompanionAvatarState(terminal, NOW)).toEqual({ state: 'idle', settlesAtMs: null });
    expect(companionAvatarTerminalKey(terminal)).toBeNull();
  });

  it.each([
    ['a clock an hour ahead', HOUR],
    ['a clock an hour behind', -HOUR],
    ['no timestamp', null],
  ] as const)('holds a witnessed completion for the nominal duration with %s', (_label, skew) => {
    const running = remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'running' } }));
    observeCompanionAvatarTerminal(null, running, NOW);
    const terminal = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: skew === null ? 0 : NOW + skew,
    }));
    const hold = observeCompanionAvatarTerminal(null, terminal, NOW + 400);
    expect(hold?.settlesAtMs).toBe(NOW + 400 + COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(terminal, NOW + 400, hold)).toEqual({
      state: 'done',
      settlesAtMs: NOW + 400 + COMPANION_AVATAR_DONE_MS,
    });
    expect(resolveCompanionAvatarState(terminal, NOW + 400 + COMPANION_AVATAR_DONE_MS, hold).state).toBe('idle');
  });

  it('holds a witnessed failure for the error window', () => {
    const hold = witnessTransition('error', NOW + 100);
    expect(hold?.settlesAtMs).toBe(NOW + 100 + COMPANION_AVATAR_OOPS_MS);
    const terminal = remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'error' } }));
    expect(resolveCompanionAvatarState(terminal, NOW + 100, hold).state).toBe('oops');
    expect(resolveCompanionAvatarState(terminal, NOW + 100 + COMPANION_AVATAR_OOPS_MS, hold).state).toBe('idle');
  });

  it('keeps a consumed completion closed when the same live terminal is repeated', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    const running = remoteCompanionAvatarActivity(remoteBot());
    observeCompanionAvatarTerminal(null, running, NOW);
    pushLive({ phase: 'completed', completionToken: 'turn-1', attention: true });
    const terminal = remoteCompanionAvatarActivity(remoteBot());
    const hold = observeCompanionAvatarTerminal(null, terminal, NOW + 1_100);
    expect(hold?.settlesAtMs).toBe(NOW + 1_100 + COMPANION_AVATAR_DONE_MS);
    expect(observeCompanionAvatarTerminal(null, terminal, NOW + 2_500)?.settlesAtMs)
      .toBe(NOW + 1_100 + COMPANION_AVATAR_DONE_MS);
    expect(observeCompanionAvatarTerminal(null, terminal, NOW + 5_000)).toBeNull();
  });

  it('shares one live hold between the header, the row and the session bubble', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    const running = remoteCompanionAvatarActivity(remoteBot());
    observeCompanionAvatarTerminal(null, running, NOW - 1_000);
    pushLive({ phase: 'completed', completionToken: 'turn-1', attention: true });
    const row = remoteCompanionAvatarActivity(remoteBot());
    const bubble = resolveRemoteCompanionAvatarActivity(
      { deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1' },
      remoteCompanionAvatarActivity(remoteBot()),
    );
    const hold = observeCompanionAvatarTerminal(null, row, NOW);
    expect(bubble).toEqual(row);
    expect(observeCompanionAvatarTerminal(null, bubble, NOW + 1_000)?.settlesAtMs).toBe(NOW + COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(bubble, NOW + 1_000, hold)).toEqual({
      state: 'done',
      settlesAtMs: NOW + COMPANION_AVATAR_DONE_MS,
    });
    expect(resolveCompanionAvatarState(bubble, NOW + COMPANION_AVATAR_DONE_MS, hold).state).toBe('idle');
  });

  it('a: keeps the live source in charge and never replays the lagging roster completion', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    observeCompanionAvatarTerminal(null, remoteCompanionAvatarActivity(remoteBot()), NOW + 500);
    pushLive({ phase: 'completed', completionToken: 'turn-a', attention: true });
    const liveA = remoteCompanionAvatarActivity(remoteBot());
    expect(liveA).toMatchObject({ stream: 'live', phase: 'completed', eventId: 'turn-a' });
    const holdA = observeCompanionAvatarTerminal(null, liveA, NOW + 1_000);
    expect(holdA?.settlesAtMs).toBe(NOW + 1_000 + COMPANION_AVATAR_DONE_MS);

    pushLive({ phase: 'running', workingPhase: 'replying', attention: false });
    const liveB = remoteCompanionAvatarActivity(remoteBot());
    expect(liveB).toMatchObject({ stream: 'live', phase: 'running' });
    const laggingRosterA = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: NOW + 2_000,
    }));
    expect(laggingRosterA).toEqual(liveB);
    expect(observeCompanionAvatarTerminal(null, laggingRosterA, NOW + 5_100)).toBeNull();

    pushLive({ phase: 'completed', completionToken: 'turn-b', attention: true });
    const liveBDone = remoteCompanionAvatarActivity(remoteBot());
    expect(liveBDone).toMatchObject({ stream: 'live', phase: 'completed', eventId: 'turn-b' });
    const holdB = observeCompanionAvatarTerminal(null, liveBDone, NOW + 5_200);
    expect(holdB?.settlesAtMs).toBe(NOW + 5_200 + COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(liveBDone, NOW + 5_200, holdB).state).toBe('done');
    expect(resolveCompanionAvatarState(liveBDone, NOW + 5_200 + COMPANION_AVATAR_DONE_MS, holdB).state).toBe('idle');
  });

  it('g: ignores roster running and unnamed roster terminals while the live entry exists', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    const rosterNewTurn = remoteCompanionAvatarActivity(remoteBot({
      generation: { phase: 'reading-file', startedAt: 2_000 },
    }));
    expect(rosterNewTurn).toMatchObject({ stream: 'live', phase: 'running', workingPhase: 'thinking' });
    const rosterUnnamedTerminal = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: NOW + 9_000,
    }));
    expect(rosterUnnamedTerminal).toMatchObject({ stream: 'live', phase: 'running' });
    expect(observeCompanionAvatarTerminal(null, rosterNewTurn, NOW + 5_000)).toBeNull();
    expect(observeCompanionAvatarTerminal(null, rosterUnnamedTerminal, NOW + 5_100)).toBeNull();

    pushLive({ phase: 'completed', completionToken: 'turn-b', attention: true });
    const liveBDone = remoteCompanionAvatarActivity(remoteBot());
    const hold = observeCompanionAvatarTerminal(null, liveBDone, NOW + 6_000);
    expect(hold?.settlesAtMs).toBe(NOW + 6_000 + COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(liveBDone, NOW + 6_000, hold).state).toBe('done');
  });

  it('e: resolves one source for the header, the row and the bubble of the same session', () => {
    pushLive({ phase: 'running', workingPhase: 'replying', attention: false });
    const bot = remoteBot({ generation: { phase: 'thinking', startedAt: 1_000 } });
    const row = remoteCompanionAvatarActivity(bot);
    const bubble = resolveRemoteCompanionAvatarActivity(
      { deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1' },
      remoteCompanionAvatarActivity(bot),
    );
    expect(row).toMatchObject({ stream: 'live', phase: 'running', workingPhase: 'replying' });
    expect(bubble).toEqual(row);
    clearRemoteSessionActivity();
    const rowFallback = remoteCompanionAvatarActivity(bot);
    expect(rowFallback).toMatchObject({ stream: 'snapshot', phase: 'running', workingPhase: 'thinking' });
  });

  it('d: records the roster terminal after the live entry disappears without replaying it', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    observeCompanionAvatarTerminal(null, remoteCompanionAvatarActivity(remoteBot()), NOW + 500);
    pushLive({ phase: 'completed', completionToken: 'turn-a', attention: true });
    const liveA = remoteCompanionAvatarActivity(remoteBot());
    expect(observeCompanionAvatarTerminal(null, liveA, NOW + 1_000)?.settlesAtMs).toBe(NOW + 1_000 + COMPANION_AVATAR_DONE_MS);
    clearRemoteSessionActivity();
    const rosterA = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: NOW + 1_000,
    }));
    expect(rosterA).toMatchObject({ stream: 'snapshot', phase: 'completed' });
    expect(observeCompanionAvatarTerminal(null, rosterA, NOW + 5_000)).toBeNull();
    const rosterB = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: NOW + 8_000,
    }));
    const hold = observeCompanionAvatarTerminal(null, rosterB, NOW + 8_100);
    expect(hold?.settlesAtMs).toBe(NOW + 8_100 + COMPANION_AVATAR_DONE_MS);
  });

  it('f2: records the first live terminal after a device reset without replaying it', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    const liveRunning = remoteCompanionAvatarActivity(remoteBot());
    observeCompanionAvatarTerminal(null, liveRunning, NOW);
    pushLive({ phase: 'completed', completionToken: 'turn-a', attention: true });
    const doneA = remoteCompanionAvatarActivity(remoteBot());
    const generation = doneA?.liveGeneration ?? 0;
    expect(observeCompanionAvatarTerminal(null, doneA, NOW + 1_000)?.settlesAtMs)
      .toBe(NOW + 1_000 + COMPANION_AVATAR_DONE_MS);
    clearRemoteSessionActivity((deviceId) => deviceId === 'device-1');
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'idle' } }))).toBeNull();
    pushLive({ phase: 'completed', completionToken: 'turn-b', attention: true });
    const doneB = remoteCompanionAvatarActivity(remoteBot());
    expect(doneB).toMatchObject({ stream: 'live', phase: 'completed', eventId: 'turn-b' });
    expect(doneB?.liveGeneration).toBe(generation + 1);
    expect(observeCompanionAvatarTerminal(null, doneB, NOW + 5_000)).toBeNull();
    pushLive({ phase: 'running', workingPhase: 'replying', attention: false });
    observeCompanionAvatarTerminal(null, remoteCompanionAvatarActivity(remoteBot()), NOW + 6_000);
    pushLive({ phase: 'completed', completionToken: 'turn-c', attention: true });
    const doneC = remoteCompanionAvatarActivity(remoteBot());
    expect(observeCompanionAvatarTerminal(null, doneC, NOW + 7_000)?.settlesAtMs)
      .toBe(NOW + 7_000 + COMPANION_AVATAR_DONE_MS);
  });

  it('f2: records the first live terminal after a disconnect that emptied the device map', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    observeCompanionAvatarTerminal(null, remoteCompanionAvatarActivity(remoteBot()), NOW);
    pushLive({ phase: 'completed', completionToken: 'turn-a', attention: true });
    const doneA = remoteCompanionAvatarActivity(remoteBot());
    const generation = doneA?.liveGeneration ?? 0;
    expect(observeCompanionAvatarTerminal(null, doneA, NOW + 1_000)?.settlesAtMs)
      .toBe(NOW + 1_000 + COMPANION_AVATAR_DONE_MS);
    removeRemoteSessionActivityEntry('sess-1', 'device-1');
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'idle' } }))).toBeNull();
    clearRemoteSessionActivity((deviceId) => deviceId === 'device-1');
    expect(getRemoteLiveGeneration('device-1')).toBe(generation + 1);
    pushLive({ phase: 'completed', completionToken: 'turn-b', attention: true });
    const doneB = remoteCompanionAvatarActivity(remoteBot());
    expect(doneB?.liveGeneration).toBe(generation + 1);
    expect(observeCompanionAvatarTerminal(null, doneB, NOW + 5_000)).toBeNull();
    pushLive({ phase: 'running', workingPhase: 'replying', attention: false });
    observeCompanionAvatarTerminal(null, remoteCompanionAvatarActivity(remoteBot()), NOW + 6_000);
    pushLive({ phase: 'completed', completionToken: 'turn-c', attention: true });
    expect(observeCompanionAvatarTerminal(null, remoteCompanionAvatarActivity(remoteBot()), NOW + 7_000)?.settlesAtMs)
      .toBe(NOW + 7_000 + COMPANION_AVATAR_DONE_MS);
  });

  it('f2: keeps a completion after needs-interaction within one live generation', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    observeCompanionAvatarTerminal(null, remoteCompanionAvatarActivity(remoteBot()), NOW);
    pushLive({ phase: 'needs-interaction', interactionKind: 'ask_user_question', attention: true });
    expect(remoteCompanionAvatarActivity(remoteBot())).toBeNull();
    pushLive({ phase: 'completed', completionToken: 'turn-next', attention: true });
    const done = remoteCompanionAvatarActivity(remoteBot());
    expect(observeCompanionAvatarTerminal(null, done, NOW + 2_000)?.settlesAtMs)
      .toBe(NOW + 2_000 + COMPANION_AVATAR_DONE_MS);
  });

  it('f2: keeps the roster-only r1 to idle to r2 sequence', () => {
    const first = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: NOW + 1_000,
    }));
    observeCompanionAvatarTerminal(null, first, NOW + 1_000);
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'idle' } }))).toBeNull();
    const second = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: NOW + 9_000,
    }));
    expect(observeCompanionAvatarTerminal(null, second, NOW + 9_000)?.settlesAtMs)
      .toBe(NOW + 9_000 + COMPANION_AVATAR_DONE_MS);
  });

  it('does not borrow the canonical session snapshot for another session', () => {
    const snapshot = remoteCompanionAvatarActivity(remoteBot({ generation: { phase: 'replying', startedAt: 1 } }));
    expect(snapshot).toMatchObject({ sessionId: 'sess-1', stream: 'snapshot', phase: 'running' });
    expect(resolveRemoteCompanionAvatarActivity(
      { deviceId: 'device-1', sessionId: 'sess-2', ownerId: 'bot-1' },
      snapshot,
    )).toBeNull();
    expect(resolveRemoteCompanionAvatarActivity(
      { deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1' },
      snapshot,
    )).toEqual(snapshot);
  });

  it('leaves idle and unknown phases without avatar activity', () => {
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'idle' } }))).toBeNull();
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'needs-interaction' } }))).toBeNull();
    expect(remoteCompanionAvatarActivity(remoteBot())).toBeNull();
  });
});
