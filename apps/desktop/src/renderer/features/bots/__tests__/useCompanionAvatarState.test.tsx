// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_OOPS_MS,
  type CompanionAvatarActivity,
} from '../animated-avatar/companionAvatarState';
import { useCompanionAvatarState } from '../animated-avatar/useCompanionAvatarState';

const NOW = 1_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function renderState(initialActivity: CompanionAvatarActivity) {
  return renderHook(
    ({ activity }: { activity: CompanionAvatarActivity }) => useCompanionAvatarState(activity),
    { initialProps: { activity: initialActivity } },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useCompanionAvatarState terminal holds', () => {
  it.each([5 * MINUTE, HOUR, 30 * DAY])('settles a remote-ahead completion after the nominal hold (%i ms skew)', (skew) => {
    const { result } = renderState({ phase: 'completed', lastActivityAtMs: NOW + skew });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 1);
    expect(result.current).toBe('done');
    advance(2);
    expect(result.current).toBe('idle');
  });

  it.each([5 * MINUTE, HOUR, 30 * DAY])('settles a remote-ahead failure after the nominal hold (%i ms skew)', (skew) => {
    const { result } = renderState({ phase: 'error', lastActivityAtMs: NOW + skew });
    expect(result.current).toBe('oops');
    advance(COMPANION_AVATAR_OOPS_MS - 1);
    expect(result.current).toBe('oops');
    advance(2);
    expect(result.current).toBe('idle');
  });

  it('does not renew the hold when the same terminal snapshot keeps arriving', () => {
    const snapshot: CompanionAvatarActivity = { phase: 'completed', lastActivityAtMs: NOW + HOUR };
    const { result, rerender } = renderState(snapshot);
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS - 10);
    rerender({ activity: { ...snapshot } });
    advance(20);
    expect(result.current).toBe('idle');
    rerender({ activity: { ...snapshot } });
    expect(result.current).toBe('idle');
    advance(HOUR);
    expect(result.current).toBe('idle');
  });

  it('starts a fresh hold for the next terminal event', () => {
    const { result, rerender } = renderState({ phase: 'completed', lastActivityAtMs: NOW + HOUR });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
    rerender({ activity: { phase: 'completed', lastActivityAtMs: NOW + 2 * HOUR } });
    expect(result.current).toBe('done');
    advance(COMPANION_AVATAR_DONE_MS + 1);
    expect(result.current).toBe('idle');
  });

  it('holds a completion that arrives for a clock that lags behind', () => {
    const { result } = renderState({ phase: 'completed', lastActivityAtMs: NOW - HOUR });
    expect(result.current).toBe('idle');
  });
});
