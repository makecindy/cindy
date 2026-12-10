import { beforeEach, describe, expect, it } from 'vitest';

import { __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';

import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_OOPS_MS,
  companionAvatarTerminalKey,
  observeCompanionAvatarTerminal,
  resetCompanionAvatarHoldsForTests,
  resolveCompanionAvatarState,
} from '../animated-avatar/companionAvatarState';
import type { RemoteBot } from '../remoteBotRoster';
import { remoteCompanionAvatarActivity } from '../teammateRosterStatus';

const NOW = 1_000_000;
const HOUR = 60 * 60_000;

beforeEach(() => {
  dataOwnerTesting.reset();
  resetCompanionAvatarHoldsForTests();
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

function bubbleActivity(phase: string) {
  return { phase, deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1' };
}

function witnessTransition(phase: 'completed' | 'error', nowMs: number) {
  const running = remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'running' } }));
  observeCompanionAvatarTerminal(null, running, nowMs - 1_000);
  const terminal = remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase } }));
  return observeCompanionAvatarTerminal(null, terminal, nowMs);
}

describe('remoteCompanionAvatarActivity', () => {
  it('keeps in-flight remote work mapped to thinking and coding with its turn identity', () => {
    const identity = { deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1', stream: 'snapshot' };
    expect(remoteCompanionAvatarActivity(remoteBot({ generation: { phase: 'thinking', startedAt: 1 } })))
      .toEqual({ ...identity, phase: 'running', workingPhase: 'thinking', turnId: 'g1' });
    expect(remoteCompanionAvatarActivity(remoteBot({ generation: { phase: 'replying', startedAt: 1 } })))
      .toEqual({ ...identity, phase: 'running', workingPhase: 'replying', turnId: 'g1' });
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'running' } })))
      .toEqual({ ...identity, phase: 'running' });
    expect(remoteCompanionAvatarActivity(remoteBot({
      generation: { phase: 'thinking', startedAt: null },
    }))).toEqual({ ...identity, phase: 'running', workingPhase: 'thinking', turnId: null });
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

  it('keeps a consumed completion closed when the roster still reports the old running', () => {
    const staleRunning = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'running' },
      generation: { phase: 'thinking', startedAt: 1_000 },
    }));
    observeCompanionAvatarTerminal(null, staleRunning, NOW);
    const liveTerminal = { ...bubbleActivity('completed'), stream: 'live' as const, eventId: 'turn-1' };
    const hold = observeCompanionAvatarTerminal(null, liveTerminal, NOW + 1_100);
    expect(hold?.settlesAtMs).toBe(NOW + 1_100 + COMPANION_AVATAR_DONE_MS);
    observeCompanionAvatarTerminal(null, staleRunning, NOW + 2_000);
    const rosterTerminal = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: NOW + HOUR,
    }));
    expect(observeCompanionAvatarTerminal(null, rosterTerminal, NOW + 2_500)?.settlesAtMs)
      .toBe(NOW + 1_100 + COMPANION_AVATAR_DONE_MS);
    expect(observeCompanionAvatarTerminal(null, liveTerminal, NOW + 5_000)).toBeNull();
    expect(observeCompanionAvatarTerminal(null, rosterTerminal, NOW + 5_000)).toBeNull();
  });

  it('shares the roster hold with the session bubble of the same terminal event', () => {
    const hold = witnessTransition('completed', NOW);
    const rosterTerminal = remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'completed' } }));
    const bubbleTerminal = { ...bubbleActivity('completed'), stream: 'live' as const, eventId: 'turn-1' };
    expect(companionAvatarTerminalKey(rosterTerminal)).toBe(companionAvatarTerminalKey(bubbleTerminal));
    expect(resolveCompanionAvatarState(bubbleTerminal, NOW, hold)).toEqual({
      state: 'done',
      settlesAtMs: NOW + COMPANION_AVATAR_DONE_MS,
    });
    expect(resolveCompanionAvatarState(bubbleTerminal, NOW + COMPANION_AVATAR_DONE_MS, hold).state).toBe('idle');
    expect(resolveCompanionAvatarState(rosterTerminal, NOW + COMPANION_AVATAR_DONE_MS, hold).state).toBe('idle');
  });

  it('leaves idle and unknown phases without avatar activity', () => {
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'idle' } }))).toBeNull();
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'needs-interaction' } }))).toBeNull();
    expect(remoteCompanionAvatarActivity(remoteBot())).toBeNull();
  });
});
