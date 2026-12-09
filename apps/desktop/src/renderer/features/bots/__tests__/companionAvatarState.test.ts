import { describe, expect, it } from 'vitest';
import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_OOPS_MS,
  companionAvatarOwnerKey,
  liveCompanionActivity,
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
