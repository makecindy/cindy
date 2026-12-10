// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const avatarRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock('../BotAvatar', () => ({
  BotAvatar: ({ motion }: { motion?: { activity?: { phase?: string } | null } | null }) => {
    avatarRenders.count += 1;
    return <span data-testid="bot-avatar" data-phase={motion?.activity?.phase ?? ''} />;
  },
}));

import { __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { RemoteBot } from '../remoteBotRoster';
import { resetCompanionAvatarHoldsForTests } from '../animated-avatar/companionAvatarState';
import { RemoteCompanionAvatar } from '../animated-avatar/RemoteCompanionAvatar';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';
import { TeammateAvatar } from '../TeammatesSection';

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

const AVATAR_PROPS = {
  deviceId: 'device-1',
  sessionId: 'sess-1',
  ownerId: 'bot-1',
  name: '小可',
  avatar: '',
  avatarColor: '',
  ownerKey: 'device-1:bot-1',
};

beforeEach(() => {
  avatarRenders.count = 0;
  dataOwnerTesting.reset();
  resetCompanionAvatarHoldsForTests();
  clearRemoteSessionActivity();
  setRemoteBotsSnapshot([]);
});

afterEach(() => {
  cleanup();
});

describe('remote companion avatar render isolation', () => {
  it('does not rerender after a parent rerender with the same primitives', () => {
    const view = render(<RemoteCompanionAvatar {...AVATAR_PROPS} size="row" />);
    expect(avatarRenders.count).toBe(1);
    view.rerender(<RemoteCompanionAvatar {...AVATAR_PROPS} size="row" />);
    expect(avatarRenders.count).toBe(1);
    view.rerender(<RemoteCompanionAvatar {...AVATAR_PROPS} size="row" name="改名" />);
    expect(avatarRenders.count).toBe(2);
  });

  it('does not rerender for other companions roster updates', () => {
    setRemoteBotsSnapshot([remoteBot({ generation: { phase: 'thinking', startedAt: 1 } })]);
    render(<RemoteCompanionAvatar {...AVATAR_PROPS} size="row" />);
    expect(avatarRenders.count).toBe(1);
    act(() => {
      setRemoteBotsSnapshot([
        remoteBot({ generation: { phase: 'thinking', startedAt: 1 } }),
        remoteBot({ id: 'other-bot', generation: { phase: 'replying', startedAt: 2 } }),
      ]);
    });
    expect(avatarRenders.count).toBe(1);
    act(() => {
      setRemoteBotsSnapshot([remoteBot({ generation: { phase: 'replying', startedAt: 2 } })]);
    });
    expect(avatarRenders.count).toBe(2);
  });

  it('keeps the row avatar out of other companions roster updates', () => {
    setRemoteBotsSnapshot([remoteBot({ generation: { phase: 'thinking', startedAt: 1 } })]);
    const view = render(<TeammateAvatar {...AVATAR_PROPS} size="row" activity={null} />);
    expect(avatarRenders.count).toBe(1);
    view.rerender(<TeammateAvatar {...AVATAR_PROPS} size="row" activity={null} />);
    expect(avatarRenders.count).toBe(1);
    act(() => {
      setRemoteBotsSnapshot([
        remoteBot({ generation: { phase: 'thinking', startedAt: 1 } }),
        remoteBot({ id: 'other-bot', generation: { phase: 'replying', startedAt: 2 } }),
      ]);
    });
    expect(avatarRenders.count).toBe(1);
    act(() => {
      applyRemoteSessionActivity('device-1', {
        sessionId: 'sess-1',
        phase: 'running',
        workingPhase: 'thinking',
        attention: false,
      });
    });
    expect(avatarRenders.count).toBe(2);
  });
});
