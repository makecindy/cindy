// @vitest-environment jsdom

import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const avatarRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock('../BotAvatar', () => ({
  BotAvatar: ({ bot, motion }: {
    bot?: { avatarUrl?: string | null };
    motion?: { activity?: { phase?: string } | null } | null;
  }) => {
    avatarRenders.count += 1;
    const publicArtwork = bot?.avatarUrl?.startsWith('https://') ? bot.avatarUrl : '';
    return publicArtwork
      ? <img data-testid="bot-avatar" alt="" src={publicArtwork} />
      : <span data-testid="bot-avatar" data-phase={motion?.activity?.phase ?? ''} />;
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
import {
  remoteCompanionRosterIndexStatsForTests,
  resetRemoteCompanionRosterIndexStatsForTests,
  useRemoteCompanionBot,
} from '../animated-avatar/useRemoteCompanionAvatarActivity';
import type { CompanionAvatarActivity } from '../animated-avatar/companionAvatarState';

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

function instrumentedRoster(bots: RemoteBot[]): { roster: readonly RemoteBot[]; scans: () => number } {
  let scanCount = 0;
  const roster = new Proxy(bots, {
    get(target, property, receiver) {
      if (property === 'find') {
        return (...args: Parameters<Array<RemoteBot>['find']>) => {
          scanCount += 1;
          return target.find(...args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return { roster, scans: () => scanCount };
}

describe('remote companion roster lookup cost', () => {
  it.each([50, 200])('keeps one roster publish linear for %i subscribers', (subscriberCount) => {
    const bots = Array.from({ length: subscriberCount }, (_, index) =>
      remoteBot({ id: `bot-${index}`, sessionId: `sess-${index}` }));
    setRemoteBotsSnapshot(bots);
    const hooks = Array.from({ length: subscriberCount }, (_, index) =>
      renderHook(({ botId }: { botId: string }) => useRemoteCompanionBot('device-1', botId), {
        initialProps: { botId: `bot-${index}` },
      }));
    const renders = hooks.map((hook) => hook.result.current);
    const { roster, scans } = instrumentedRoster([...bots, remoteBot({ id: 'unrelated-bot', sessionId: 'sess-other' })]);
    resetRemoteCompanionRosterIndexStatsForTests();
    act(() => {
      setRemoteBotsSnapshot(roster);
    });
    expect(scans()).toBeLessThanOrEqual(2);
    expect(remoteCompanionRosterIndexStatsForTests()).toEqual({ builds: 1, entryVisits: subscriberCount + 1 });
    hooks.forEach((hook, index) => {
      expect(hook.result.current).toBe(renders[index]);
      expect(hook.result.current?.id).toBe(`bot-${index}`);
    });
  });
});

describe('teammate avatar render isolation for local companions', () => {
  const LOCAL_PROPS = {
    ownerId: 'bot-local',
    name: '本地伙伴',
    avatar: '',
    avatarColor: '',
    ownerKey: 'local:bot-local',
    size: 'row' as const,
  };

  function activityVariant(
    overrides: Partial<CompanionAvatarActivity> & { currentActionSummary?: string } = {},
  ): CompanionAvatarActivity & { currentActionSummary?: string } {
    return {
      phase: 'running',
      workingPhase: 'thinking',
      lastActivityAtMs: 10,
      turnGeneration: 3,
      sessionId: 'sess-local',
      ...overrides,
    };
  }

  it('ignores activity fields the state machine never reads', () => {
    const view = render(<TeammateAvatar {...LOCAL_PROPS} activity={activityVariant({ currentActionSummary: 'reading' })} />);
    expect(avatarRenders.count).toBe(1);
    view.rerender(<TeammateAvatar {...LOCAL_PROPS} activity={activityVariant({ currentActionSummary: 'writing' })} />);
    expect(avatarRenders.count).toBe(1);
    view.rerender(<TeammateAvatar {...LOCAL_PROPS} activity={activityVariant({ currentActionSummary: 'writing', workingPhase: 'replying' })} />);
    expect(avatarRenders.count).toBe(2);
    view.rerender(<TeammateAvatar {...LOCAL_PROPS} activity={activityVariant({ phase: 'completed' })} />);
    expect(avatarRenders.count).toBe(3);
    view.rerender(<TeammateAvatar {...LOCAL_PROPS} activity={activityVariant({ phase: 'completed', lastActivityAtMs: 20 })} />);
    expect(avatarRenders.count).toBe(4);
    view.rerender(<TeammateAvatar {...LOCAL_PROPS} activity={activityVariant({ phase: 'completed', lastActivityAtMs: 20, turnGeneration: 4 })} />);
    expect(avatarRenders.count).toBe(5);
  });
});

describe('companion avatar public artwork passthrough', () => {
  it('forwards the raw avatarUrl from a remote row', () => {
    render(<RemoteCompanionAvatar {...AVATAR_PROPS} size="row" avatarUrl="https://cdn.example/remote.png" />);
    expect(screen.getByTestId('bot-avatar').getAttribute('src')).toBe('https://cdn.example/remote.png');
  });

  it('forwards the raw avatarUrl from a local row', () => {
    render(
      <TeammateAvatar
        ownerId="bot-local"
        name="本地伙伴"
        avatar=""
        avatarUrl="https://cdn.example/local.png"
        avatarColor=""
        ownerKey="local:bot-local"
        size="row"
        activity={null}
      />,
    );
    expect(screen.getByTestId('bot-avatar').getAttribute('src')).toBe('https://cdn.example/local.png');
  });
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
