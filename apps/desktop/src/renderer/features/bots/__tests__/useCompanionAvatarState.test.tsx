// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';

import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_OOPS_MS,
  resetCompanionAvatarHoldsForTests,
  type CompanionAvatarActivity,
} from '../animated-avatar/companionAvatarState';
import { useCompanionAvatarState } from '../animated-avatar/useCompanionAvatarState';
import {
  remoteCompanionAvatarActivity,
  resolveRemoteCompanionAvatarActivity,
} from '../teammateRosterStatus';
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
  clearRemoteSessionActivity();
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

function pushLive(activity: Record<string, unknown>) {
  applyRemoteSessionActivity('device-1', { sessionId: 'sess-1', ...activity });
}

function resolvedBubble() {
  return resolveRemoteCompanionAvatarActivity(
    { deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1' },
    null,
  );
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

  it('keeps a live completion closed while the roster still reports the previous turn', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    const top = renderState(remoteCompanionAvatarActivity(remoteBot()));
    const bubble = renderState(resolvedBubble());
    expect(top.result.current).toBe('thinking');
    expect(bubble.result.current).toBe('thinking');
    advance(1_100);
    pushLive({ phase: 'completed', completionToken: 'turn-a', attention: true });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    bubble.rerender({ activity: resolvedBubble() });
    expect(top.result.current).toBe('done');
    expect(bubble.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(top.result.current).toBe('idle');
    expect(bubble.result.current).toBe('idle');
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'running' },
      generation: { phase: 'thinking', startedAt: 2_000 },
    })) });
    expect(top.result.current).toBe('idle');
    advance(500);
    pushLive({ phase: 'running', workingPhase: 'replying', attention: false });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    bubble.rerender({ activity: resolvedBubble() });
    expect(top.result.current).toBe('coding');
    expect(bubble.result.current).toBe('coding');
    advance(900);
    pushLive({ phase: 'completed', completionToken: 'turn-b', attention: true });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    bubble.rerender({ activity: resolvedBubble() });
    expect(top.result.current).toBe('done');
    expect(bubble.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(top.result.current).toBe('idle');
    expect(bubble.result.current).toBe('idle');
  });

  it('continues the live hold through a source switch and starts the next roster completion', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    const top = renderState(remoteCompanionAvatarActivity(remoteBot()));
    expect(top.result.current).toBe('thinking');
    advance(1_000);
    pushLive({ phase: 'completed', completionToken: 'turn-a', attention: true });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    expect(top.result.current).toBe('done');
    clearRemoteSessionActivity();
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: NOW + 1_000,
    })) });
    expect(top.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(top.result.current).toBe('idle');
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: NOW + 1_000,
    })) });
    expect(top.result.current).toBe('idle');
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: NOW + 8_000,
    })) });
    expect(top.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(top.result.current).toBe('idle');
  });

  it('records the first live terminal after a device reset while mounted', () => {
    pushLive({ phase: 'running', workingPhase: 'thinking', attention: false });
    const top = renderState(remoteCompanionAvatarActivity(remoteBot()));
    expect(top.result.current).toBe('thinking');
    advance(1_000);
    pushLive({ phase: 'completed', completionToken: 'turn-a', attention: true });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    expect(top.result.current).toBe('done');
    clearRemoteSessionActivity((deviceId) => deviceId === 'device-1');
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'idle' } })) });
    expect(top.result.current).toBe('idle');
    advance(COMPANION_AVATAR_DONE_MS);
    pushLive({ phase: 'completed', completionToken: 'turn-b', attention: true });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    expect(top.result.current).toBe('idle');
    pushLive({ phase: 'running', workingPhase: 'replying', attention: false });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    expect(top.result.current).toBe('coding');
    pushLive({ phase: 'completed', completionToken: 'turn-c', attention: true });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    expect(top.result.current).toBe('done');
  });

  it('does not display a superseded completion after a new running', () => {
    const { result, rerender } = renderState(liveRunning());
    rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(result.current).toBe('done');
    advance(1_000);
    rerender({ activity: liveRunning() });
    expect(result.current).toBe('thinking');
    rerender({ activity: liveTerminal('completed', 'turn-1') });
    expect(result.current).toBe('idle');
    advance(1_000);
    rerender({ activity: liveTerminal('completed', 'turn-2') });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
  });

  it('shows each failure after a new running even with the same identity', () => {
    const { result, rerender } = renderState(liveRunning());
    rerender({ activity: liveTerminal('error', 'turn-1') });
    expect(result.current).toBe('oops');
    advance(COMPANION_AVATAR_OOPS_MS + 1);
    expect(result.current).toBe('idle');
    rerender({ activity: liveRunning() });
    expect(result.current).toBe('thinking');
    advance(1_000);
    rerender({ activity: liveTerminal('error', 'turn-1') });
    expect(result.current).toBe('oops');
    advance(COMPANION_AVATAR_OOPS_MS - 1);
    expect(result.current).toBe('oops');
    advance(2);
    expect(result.current).toBe('idle');
  });

  it('ends the top surface and the message bubble hold at the same moment', () => {
    pushLive({ phase: 'running', workingPhase: 'replying', attention: false });
    const top = renderState(remoteCompanionAvatarActivity(remoteBot()));
    const bubble = renderState(resolvedBubble());
    expect(top.result.current).toBe('coding');
    expect(bubble.result.current).toBe('coding');
    advance(700);
    pushLive({ phase: 'completed', completionToken: 'turn-1', attention: true });
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot()) });
    bubble.rerender({ activity: resolvedBubble() });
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
