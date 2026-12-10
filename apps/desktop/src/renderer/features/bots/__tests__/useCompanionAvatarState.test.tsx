// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';

import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_OOPS_MS,
  resetCompanionAvatarHoldsForTests,
  type CompanionAvatarActivity,
} from '../animated-avatar/companionAvatarState';
import { useCompanionAvatarState } from '../animated-avatar/useCompanionAvatarState';
import { remoteCompanionAvatarActivity } from '../teammateRosterStatus';
import type { RemoteBot } from '../remoteBotRoster';

const NOW = 1_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function renderState(initialActivity: CompanionAvatarActivity | null) {
  return renderHook(
    ({ activity }: { activity: CompanionAvatarActivity | null }) => useCompanionAvatarState(activity),
    { initialProps: { activity: initialActivity } },
  );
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

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  dataOwnerTesting.reset();
  resetCompanionAvatarHoldsForTests();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function liveRunning(overrides: Partial<CompanionAvatarActivity> = {}): CompanionAvatarActivity {
  return {
    phase: 'running',
    workingPhase: 'thinking',
    deviceId: 'device-1',
    sessionId: 'sess-1',
    ownerId: 'bot-1',
    stream: 'live',
    ...overrides,
  };
}

function liveTerminal(
  phase: 'completed' | 'error',
  eventId: string,
  overrides: Partial<CompanionAvatarActivity> = {},
): CompanionAvatarActivity {
  return {
    phase,
    deviceId: 'device-1',
    sessionId: 'sess-1',
    ownerId: 'bot-1',
    stream: 'live',
    eventId,
    ...overrides,
  };
}

function rosterRunning(startedAt = 1_000) {
  return remoteCompanionAvatarActivity(remoteBot({
    teammateActivity: { phase: 'running' },
    generation: { phase: 'thinking', startedAt },
  }));
}

function rosterTerminal(activityAt: number) {
  return remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'completed' }, activityAt }));
}

function rosterTerminalWithReply(lastReplyAt: number) {
  return remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'completed' }, lastReplyAt }));
}

describe('useCompanionAvatarState remote terminal holds', () => {
  it.each([
    ['a clock ahead by an hour', { lastActivityAtMs: NOW + HOUR }],
    ['a clock behind by an hour', { lastActivityAtMs: NOW - HOUR }],
    ['no timestamp at all', {}],
  ] as const)('holds a witnessed completion for the nominal duration with %s', (_label, timing) => {
    const { result, rerender } = renderState(liveRunning());
    expect(result.current).toBe('thinking');
    advance(2_000);
    rerender({ activity: liveTerminal('completed', 'turn-1', { ...timing }) });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 1);
    expect(result.current).toBe('done');
    advance(2);
    expect(result.current).toBe('idle');
  });

  it('holds a witnessed failure for its own nominal duration without a timestamp', () => {
    const { result, rerender } = renderState(liveRunning());
    advance(1_000);
    rerender({ activity: liveTerminal('error', 'turn-1') });
    expect(result.current).toBe('oops');
    advance(COMPANION_AVATAR_OOPS_MS - 1);
    expect(result.current).toBe('oops');
    advance(2);
    expect(result.current).toBe('idle');
  });

  it('keeps a first-seen remote terminal idle instead of replaying it', () => {
    const { result } = renderState(liveTerminal('completed', 'turn-1', { lastActivityAtMs: NOW - DAY }));
    expect(result.current).toBe('idle');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
  });

  it('does not restart the hold when the same terminal snapshot keeps arriving', () => {
    const { result, rerender } = renderState(liveRunning());
    rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 10);
    rerender({ activity: liveTerminal('completed', 'turn-1') });
    advance(20);
    expect(result.current).toBe('idle');
    rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(result.current).toBe('idle');
    advance(HOUR);
    expect(result.current).toBe('idle');
  });

  it('continues the remaining hold after the view is remounted', () => {
    const first = renderState(liveRunning());
    first.rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(first.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS / 2);
    first.unmount();
    const second = renderState(liveTerminal('completed', 'turn-1'));
    expect(second.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS / 2 - 2);
    expect(second.result.current).toBe('done');
    advance(3);
    expect(second.result.current).toBe('idle');
  });

  it('does not replay a terminal event that already settled before a remount', () => {
    const first = renderState(liveRunning());
    first.rerender({ activity: liveTerminal('completed', 'turn-1') });
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(first.result.current).toBe('idle');
    first.unmount();
    advance(MINUTE);
    const second = renderState(liveTerminal('completed', 'turn-1'));
    expect(second.result.current).toBe('idle');
  });

  it('opens a new hold when the same remote session completes again after running', () => {
    const { result, rerender } = renderState(liveRunning());
    rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
    rerender({ activity: liveRunning() });
    expect(result.current).toBe('thinking');
    advance(1_000);
    rerender({ activity: liveTerminal('completed', 'turn-2') });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
  });

  it('keeps a consumed completion closed while the roster still reports the old running', () => {
    const top = renderState(rosterRunning());
    const bubble = renderState(liveRunning());
    expect(top.result.current).toBe('thinking');
    expect(bubble.result.current).toBe('thinking');
    advance(1_100);
    bubble.rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(bubble.result.current).toBe('done');
    advance(1_000);
    top.rerender({ activity: rosterRunning() });
    expect(top.result.current).toBe('thinking');
    bubble.rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(bubble.result.current).toBe('done');
    advance(1_000);
    top.rerender({ activity: rosterTerminal(NOW + HOUR) });
    expect(top.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 1_000 - 1_000 - 1);
    expect(top.result.current).toBe('done');
    expect(bubble.result.current).toBe('done');
    advance(2);
    expect(top.result.current).toBe('idle');
    expect(bubble.result.current).toBe('idle');
    top.rerender({ activity: rosterRunning() });
    expect(top.result.current).toBe('thinking');
    bubble.rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(bubble.result.current).toBe('idle');
    advance(1_000);
    top.rerender({ activity: rosterTerminal(NOW + HOUR) });
    expect(top.result.current).toBe('idle');
  });

  it('keeps the next turn completion after the roster lags a turn behind', () => {
    const top = renderState(rosterRunning());
    const bubble = renderState(liveRunning());
    expect(top.result.current).toBe('thinking');
    expect(bubble.result.current).toBe('thinking');
    advance(1_000);
    bubble.rerender({ activity: liveTerminal('completed', 'turn-a') });
    expect(bubble.result.current).toBe('done');
    advance(1_000);
    top.rerender({ activity: rosterTerminalWithReply(NOW + 2_000) });
    expect(top.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 1_000 + 2);
    expect(top.result.current).toBe('idle');
    expect(bubble.result.current).toBe('idle');
    top.rerender({ activity: rosterRunning(2_000) });
    bubble.rerender({ activity: liveRunning() });
    advance(400);
    top.rerender({ activity: rosterTerminalWithReply(NOW + 2_000) });
    expect(top.result.current).toBe('idle');
    advance(4_900);
    bubble.rerender({ activity: liveTerminal('completed', 'turn-b') });
    expect(bubble.result.current).toBe('done');
    top.rerender({ activity: rosterTerminalWithReply(NOW + 10_000) });
    expect(top.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 1);
    expect(bubble.result.current).toBe('done');
    expect(top.result.current).toBe('done');
    advance(2);
    expect(bubble.result.current).toBe('idle');
    expect(top.result.current).toBe('idle');
  });

  it('ends the top surface and the message bubble hold at the same moment', () => {
    const top = renderState(rosterRunning());
    const bubble = renderState(liveRunning({ workingPhase: 'replying' }));
    expect(top.result.current).toBe('thinking');
    expect(bubble.result.current).toBe('coding');
    advance(700);
    bubble.rerender({ activity: liveTerminal('completed', 'turn-1') });
    top.rerender({ activity: rosterTerminal(NOW + HOUR) });
    expect(top.result.current).toBe('done');
    expect(bubble.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 1);
    expect(top.result.current).toBe('done');
    expect(bubble.result.current).toBe('done');
    advance(2);
    expect(top.result.current).toBe('idle');
    expect(bubble.result.current).toBe('idle');
  });
});

describe('useCompanionAvatarState local terminal holds', () => {
  it('keeps a local completion on its local timestamp window', () => {
    const { result } = renderState({ phase: 'completed', sessionId: 'local-session', lastActivityAtMs: NOW - 1_000 });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 1_000 - 1);
    expect(result.current).toBe('done');
    advance(2);
    expect(result.current).toBe('idle');
  });

  it('does not replay a local terminal event after its window closed', () => {
    const stale = { phase: 'completed', sessionId: 'local-session', lastActivityAtMs: NOW - HOUR };
    expect(renderState(stale).result.current).toBe('idle');
  });
});
