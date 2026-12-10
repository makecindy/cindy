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

function running(overrides: Partial<CompanionAvatarActivity> = {}): CompanionAvatarActivity {
  return { phase: 'running', workingPhase: 'thinking', deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1', ...overrides };
}

function terminal(phase: 'completed' | 'error', overrides: Partial<CompanionAvatarActivity> = {}): CompanionAvatarActivity {
  return { phase, deviceId: 'device-1', sessionId: 'sess-1', ownerId: 'bot-1', ...overrides };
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

describe('useCompanionAvatarState remote terminal holds', () => {
  it.each([
    ['a clock ahead by an hour', { lastActivityAtMs: NOW + HOUR }],
    ['a clock behind by an hour', { lastActivityAtMs: NOW - HOUR }],
    ['no timestamp at all', {}],
  ] as const)('holds a witnessed completion for the nominal duration with %s', (_label, timing) => {
    const { result, rerender } = renderState(running());
    expect(result.current).toBe('thinking');
    advance(2_000);
    rerender({ activity: terminal('completed', { ...timing }) });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 1);
    expect(result.current).toBe('done');
    advance(2);
    expect(result.current).toBe('idle');
  });

  it('holds a witnessed failure for its own nominal duration without a timestamp', () => {
    const { result, rerender } = renderState(running());
    advance(1_000);
    rerender({ activity: terminal('error') });
    expect(result.current).toBe('oops');
    advance(COMPANION_AVATAR_OOPS_MS - 1);
    expect(result.current).toBe('oops');
    advance(2);
    expect(result.current).toBe('idle');
  });

  it('keeps a first-seen remote terminal idle instead of replaying it', () => {
    const { result } = renderState(terminal('completed', { lastActivityAtMs: NOW - DAY }));
    expect(result.current).toBe('idle');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
  });

  it('does not restart the hold when the same terminal snapshot keeps arriving', () => {
    const { result, rerender } = renderState(running());
    rerender({ activity: terminal('completed') });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 10);
    rerender({ activity: terminal('completed') });
    advance(20);
    expect(result.current).toBe('idle');
    rerender({ activity: terminal('completed') });
    expect(result.current).toBe('idle');
    advance(HOUR);
    expect(result.current).toBe('idle');
  });

  it('continues the remaining hold after the view is remounted', () => {
    const first = renderState(running());
    first.rerender({ activity: terminal('completed') });
    expect(first.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS / 2);
    first.unmount();
    const second = renderState(terminal('completed'));
    expect(second.result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS / 2 - 2);
    expect(second.result.current).toBe('done');
    advance(3);
    expect(second.result.current).toBe('idle');
  });

  it('does not replay a terminal event that already settled before a remount', () => {
    const first = renderState(running());
    first.rerender({ activity: terminal('completed') });
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(first.result.current).toBe('idle');
    first.unmount();
    advance(MINUTE);
    const second = renderState(terminal('completed'));
    expect(second.result.current).toBe('idle');
  });

  it('opens a new hold when the same remote session completes again after running', () => {
    const { result, rerender } = renderState(running());
    rerender({ activity: terminal('completed') });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
    rerender({ activity: running() });
    expect(result.current).toBe('thinking');
    advance(1_000);
    rerender({ activity: terminal('completed') });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
  });

  it('ends the top surface and the message bubble hold at the same moment', () => {
    const top = renderState(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'running' } })));
    const bubble = renderState(running({ workingPhase: 'replying', ownerId: 'bot-1' }));
    expect(top.result.current).toBe('thinking');
    expect(bubble.result.current).toBe('coding');
    advance(700);
    top.rerender({ activity: remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'completed' }, activityAt: NOW + HOUR })) });
    bubble.rerender({ activity: terminal('completed', { workingPhase: undefined }) });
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
