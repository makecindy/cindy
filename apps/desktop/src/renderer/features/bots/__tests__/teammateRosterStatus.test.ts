import { describe, expect, it } from 'vitest';

import {
  COMPANION_AVATAR_DONE_MS,
  COMPANION_AVATAR_OOPS_MS,
  companionAvatarSettleDelayMs,
  observeCompanionAvatarTerminal,
  resolveCompanionAvatarState,
} from '../animated-avatar/companionAvatarState';
import type { RemoteBot } from '../remoteBotRoster';
import { remoteCompanionAvatarActivity } from '../teammateRosterStatus';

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

describe('remoteCompanionAvatarActivity', () => {
  it('keeps in-flight remote work mapped to thinking and coding', () => {
    expect(remoteCompanionAvatarActivity(remoteBot({ generation: { phase: 'thinking', startedAt: 1 } })))
      .toEqual({ phase: 'running', workingPhase: 'thinking' });
    expect(remoteCompanionAvatarActivity(remoteBot({ generation: { phase: 'replying', startedAt: 1 } })))
      .toEqual({ phase: 'running', workingPhase: 'replying' });
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'running' } })))
      .toEqual({ phase: 'running' });
  });

  it('shows done briefly for a completed remote turn at the snapshot timestamp', () => {
    const activity = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: 20_000,
    }));
    expect(activity).toEqual({ phase: 'completed', lastActivityAtMs: 20_000 });
    expect(resolveCompanionAvatarState(activity, 20_001).state).toBe('done');
    expect(resolveCompanionAvatarState(activity, 20_000 + COMPANION_AVATAR_DONE_MS - 1).state).toBe('done');
    expect(resolveCompanionAvatarState(activity, 20_000 + COMPANION_AVATAR_DONE_MS + 1).state).toBe('idle');
  });

  it('shows oops briefly for a failed remote turn at the snapshot timestamp', () => {
    const activity = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'error' },
      activityAt: 30_000,
    }));
    expect(activity).toEqual({ phase: 'error', lastActivityAtMs: 30_000 });
    expect(resolveCompanionAvatarState(activity, 30_001).state).toBe('oops');
    expect(resolveCompanionAvatarState(activity, 30_000 + COMPANION_AVATAR_OOPS_MS - 1).state).toBe('oops');
    expect(resolveCompanionAvatarState(activity, 30_000 + COMPANION_AVATAR_OOPS_MS + 1).state).toBe('idle');
  });

  it('bounds a remote-ahead completion to the local observation window', () => {
    const now = 1_000_000;
    const activity = remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: now + 60 * 60_000,
    }));
    expect(activity).toEqual({ phase: 'completed', lastActivityAtMs: now + 60 * 60_000 });
    const hold = observeCompanionAvatarTerminal(null, activity, now);
    expect(resolveCompanionAvatarState(activity, now, hold)).toEqual({
      state: 'done',
      settlesAtMs: now + COMPANION_AVATAR_DONE_MS,
    });
    expect(companionAvatarSettleDelayMs({ state: 'done', settlesAtMs: now + COMPANION_AVATAR_DONE_MS }, now))
      .toBe(COMPANION_AVATAR_DONE_MS);
    expect(resolveCompanionAvatarState(activity, now + COMPANION_AVATAR_DONE_MS, hold).state).toBe('idle');
  });

  it('falls back to the last reply timestamp when the snapshot has no activity time', () => {
    expect(remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      lastReplyAt: 12_000,
    }))).toEqual({ phase: 'completed', lastActivityAtMs: 12_000 });
    expect(remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'error' },
      lastReplyAt: 12_000,
    }))).toEqual({ phase: 'error', lastActivityAtMs: 12_000 });
    expect(remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'completed' },
      activityAt: 12_000,
      lastReplyAt: 15_000,
    }))).toEqual({ phase: 'completed', lastActivityAtMs: 15_000 });
  });

  it('stays idle instead of pinning a terminal state when the snapshot has no timestamp', () => {
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'completed' } }))).toBeNull();
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'error' } }))).toBeNull();
    expect(remoteCompanionAvatarActivity(remoteBot({
      teammateActivity: { phase: 'error' },
      activityAt: Number.NaN,
      lastReplyAt: 0,
    }))).toBeNull();
    expect(resolveCompanionAvatarState(null, 1).state).toBe('idle');
  });

  it('leaves idle and unknown phases without avatar activity', () => {
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'idle' } }))).toBeNull();
    expect(remoteCompanionAvatarActivity(remoteBot({ teammateActivity: { phase: 'needs-interaction' } }))).toBeNull();
    expect(remoteCompanionAvatarActivity(remoteBot())).toBeNull();
  });
});
