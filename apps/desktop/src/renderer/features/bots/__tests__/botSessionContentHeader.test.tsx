// @vitest-environment jsdom

import { useCallback, useRef, useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';
import { LIVE_BLACK_CAT_AVATAR } from '../botAvatarIdentity';
import { setMessageReadAloudVoiceActive } from '../companionVoiceActivity';
import { publishVoiceCallStatus } from '../voice/voiceCallStore';
import {
  companionPresenceKey,
  resetSidebarCompanionVisibilityForTest,
  setSidebarCompanionVisibleForTest,
} from '../companionSidebarVisibility';

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeAll(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
afterAll(() => { HTMLElement.prototype.scrollIntoView = originalScrollIntoView; });

const navigate = vi.fn();
const deviceData = vi.hoisted(() => ({
  pathname: '/bots/bot-1/session/sess-1',
  sessions: [] as import('@/lib/ccAgent.types').Session[],
  remoteSessions: [] as import('@/lib/ccAgent.types').Session[],
  attention: new Map<string, 'awaiting'>(),
  local: [] as import('../botStore').BotProfile[],
  remote: [] as import('../remoteBotRoster').RemoteBot[],
  activity: new Map<string, import('../../../../shared/agentIsland').AgentIslandSessionActivity>(),
  listeners: new Set<() => void>(),
  avatarRenders: 0,
}));
vi.mock('../botStore', () => ({
  useBotProfiles: () => deviceData.local,
  useBotUnreadCounts: () => ({}),
  canonicalBotSessionId: (bot: { sessions: Array<{ id: string; role?: unknown }> }) =>
    bot.sessions.find((session) => session.role === 'canonical')?.id,
}));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => deviceData.remote, useRemoteCindyIds: () => new Set<string>() }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => [] }));
vi.mock('@/state/agentIslandActivity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/state/agentIslandActivity')>();
  return {
    ...actual,
    useAgentIslandActivity: (sessionId: string) => deviceData.activity.get(sessionId) ?? null,
    useAgentIslandActivityMap: useDeviceActivityMap,
    useAgentIslandActivitySelection: useDeviceActivitySelection,
  };
});

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => navigate,
  useLocation: () => ({ pathname: deviceData.pathname, search: '' }),
}));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ sessions: deviceData.sessions }) }));
vi.mock('@/features/device-link/remoteProjectsStore', async importOriginal => ({
  ...await importOriginal<typeof import('@/features/device-link/remoteProjectsStore')>(),
  useRemoteProjectSessions: () => deviceData.remoteSessions,
}));
vi.mock('@/lib/sessionAttentionStore', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/sessionAttentionStore')>(),
  useSessionAttentionKinds: () => deviceData.attention,
}));
vi.mock('../BotAvatar', () => ({
  BotAvatar: ({ motion, liveState }: {
    motion?: { ownerKey?: string; activity?: { phase: string; workingPhase?: string; lastActivityAtMs?: number | null } | null };
    liveState?: string;
  }) => {
    deviceData.avatarRenders += 1;
    return (
      <span
        data-testid="bot-avatar"
        data-state={liveState}
        data-owner-key={motion?.ownerKey ?? ''}
        data-activity-phase={motion?.activity?.phase ?? ''}
        data-activity-working-phase={motion?.activity?.workingPhase ?? ''}
        data-activity-at={motion?.activity?.lastActivityAtMs ?? ''}
      />
    );
  },
}));
vi.mock('../BotGlancePopover', () => ({
  BotGlanceButton: ({ cloudHome }: { cloudHome: boolean }) => (
    <button type="button" data-cloud-home={String(cloudHome)}>bots.glance.open</button>
  ),
}));

const { BotSessionContentHeader, BotSessionContentHeaderRegistration } = await import('../BotSessionContentHeader');
const { localCompanionAvatarActivity, remoteCompanionAvatarActivity } = await import('../teammateRosterStatus');
const { companionAvatarOwnerKey } = await import('../animated-avatar/companionAvatarState');
const { companionPortraitHubKey } = await import('../animated-avatar/companionPortraitRuntime');
const { FeatureSidebarSlotProvider, useFeatureContentHeader } = await import('../../feature-context');
const { resetCompanionCloudStoreForTests } = await import('../companionCloudStore');

const bot = { id: 'bot-1', name: '小可' };
const localCindy = { id: 'local-cindy', name: 'Cindy', templateId: 'cindy', status: 'active', sessions: [] } as unknown as import('../botStore').BotProfile;
const remoteCindy = { id: 'cindy-default', name: 'Cindy', deviceId: 'cloud', deviceName: 'Cloud',
  avatar: '', avatarColor: '', description: '', preview: '', activityAt: 0, sessionId: 'remote-chat', online: true };

function islandActivity(
  sessionId: string,
  phase: 'running' | 'completed' | 'error',
  extra: Record<string, unknown> = {},
): import('../../../../shared/agentIsland').AgentIslandSessionActivity {
  return { sessionId, phase, workingPhase: 'thinking', lastActivityAtMs: 1, ...extra } as unknown as
    import('../../../../shared/agentIsland').AgentIslandSessionActivity;
}

function appRegionOf(element: HTMLElement): string {
  return (
    (element.style as CSSStyleDeclaration & { WebkitAppRegion?: string }).WebkitAppRegion ?? ''
  );
}

function useDeviceActivityMap(): ReadonlyMap<string, import('../../../../shared/agentIsland').AgentIslandSessionActivity> {
  return useSyncExternalStore(subscribeDeviceActivity, readActivityMap, readActivityMap);
}

function readActivityMap(): ReadonlyMap<string, import('../../../../shared/agentIsland').AgentIslandSessionActivity> {
  return deviceData.activity;
}

function setActivity(
  sessionId: string,
  activity: import('../../../../shared/agentIsland').AgentIslandSessionActivity,
): void {
  deviceData.activity = new Map(deviceData.activity).set(sessionId, activity);
}

function useDeviceActivitySelection<T>(
  select: (activities: ReadonlyMap<string, import('../../../../shared/agentIsland').AgentIslandSessionActivity>) => T,
  isEqual: (left: T, right: T) => boolean,
): T {
  const cache = useRef<{ value: T } | null>(null);
  const read = useCallback(() => {
    const next = select(deviceData.activity);
    if (cache.current && isEqual(cache.current.value, next)) return cache.current.value;
    cache.current = { value: next };
    return next;
  }, [isEqual, select]);
  return useSyncExternalStore(subscribeDeviceActivity, read, read);
}

function subscribeDeviceActivity(listener: () => void): () => void {
  deviceData.listeners.add(listener);
  return () => {
    deviceData.listeners.delete(listener);
  };
}

function emitActivity(): void {
  act(() => {
    for (const listener of deviceData.listeners) listener();
  });
}

function setRemote(bots: import('../remoteBotRoster').RemoteBot[]): void {
  deviceData.remote = bots;
  setRemoteBotsSnapshot(bots);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetCompanionCloudStoreForTests();
  clearRemoteSessionActivity();
  setRemoteBotsSnapshot([]);
  navigate.mockClear();
  deviceData.sessions = [];
  deviceData.remoteSessions = [];
  deviceData.attention = new Map();
  deviceData.local = [];
  setRemote([]);
  deviceData.activity = new Map();
  deviceData.listeners.clear();
  deviceData.avatarRenders = 0;
  deviceData.pathname = '/bots/bot-1/session/sess-1';
});

describe('BotSessionContentHeader', () => {
  it.each(['win32', 'darwin'] as const)('places the settings button in the correct %s region', (platform) => {
    vi.stubGlobal('electronAPI', { ...window.electronAPI, platform });
    function HeaderSlot() {
      return <header data-testid="window-titlebar">{useFeatureContentHeader()}</header>;
    }
    render(
      <FeatureSidebarSlotProvider isCollapsed={false}>
        <HeaderSlot />
        <main><BotSessionContentHeaderRegistration bot={bot} /></main>
      </FeatureSidebarSlotProvider>,
    );
    const settings = screen.getByRole('button', { name: 'bots.settings' });
    expect(screen.getByTestId('window-titlebar').contains(settings)).toBe(platform === 'darwin');
    expect(screen.getByRole('main').contains(settings)).toBe(platform === 'win32');
    fireEvent.click(settings);
    expect(navigate).toHaveBeenCalledWith('/bots/bot-1/session/sess-1?settings=1');
  });

  it.each([
    [[2, 1], '3', 'bots.groupChat.server.thread.openIndex · sidebar.teammateUnreadMessageCount'],
    [[100, 60], '99+', 'bots.groupChat.server.thread.openIndex · sidebar.teammateUnreadMessageCount'],
    [[0, undefined], null, 'bots.groupChat.server.thread.openIndex'],
  ] as const)('adds up unread topic replies %j on the topic button only', (counts, badge, label) => {
    deviceData.local = [{ ...localCindy, id: bot.id, sessions: counts.map((unreadCount, index) => (
      { id: `topic-${index}`, role: 'thread', status: 'active', unreadCount })) } as unknown as import('../botStore').BotProfile];
    const view = render(<BotSessionContentHeader bot={bot} toggleIndex={vi.fn()} />);
    const button = screen.getByRole('button', { name: label });
    expect(button.textContent).toBe(badge ?? '');
    view.rerender(<BotSessionContentHeader bot={bot} />);
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    view.rerender(<BotSessionContentHeader bot={{ ...bot, deviceId: 'desk' }} toggleIndex={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'bots.groupChat.server.thread.openIndex' }).textContent).toBe('');
  });

  it.each([
    [4, '4', 'bots.groupChat.server.thread.openIndex · sidebar.teammateUnreadMessageCount'],
    [160, '99+', 'bots.groupChat.server.thread.openIndex · sidebar.teammateUnreadMessageCount'],
    [0, '', 'bots.groupChat.server.thread.openIndex'],
    [undefined, '', 'bots.groupChat.server.thread.openIndex'],
  ] as const)('shows %s unread topic replies of a companion on another computer', (topicUnreadCount, badge, label) => {
    setRemote([{ ...remoteCindy, deviceId: 'elsewhere', topicUnreadCount: 7 },
      { ...remoteCindy, lastReplyAt: 2, readAt: 1, unreadCount: 2, topicUnreadCount }]);
    render(<BotSessionContentHeader bot={remoteCindy} toggleIndex={vi.fn()} />);
    expect(screen.getByRole('button', { name: label }).textContent).toBe(badge);
  });

  it('follows topic replies on the live avatar of a companion on another computer', () => {
    const cat = { ...remoteCindy, avatar: LIVE_BLACK_CAT_AVATAR, lastReplyAt: 1, readAt: 1, hostReadAt: 1, unreadCount: 0 };
    const shown = (topicUnreadCount: number) => {
      setRemote([{ ...cat, topicUnreadCount }]);
      const view = render(<BotSessionContentHeader bot={cat} />);
      const state = screen.getByTestId('bot-avatar').getAttribute('data-state');
      view.unmount();
      return state;
    };
    expect([shown(1), shown(0)]).toEqual(['unread', 'idle']);
  });

  it('shows no topic count where topics cannot be opened', () => {
    vi.stubGlobal('electronAPI', { ...window.electronAPI, hostClientMode: true });
    deviceData.local = [{ ...localCindy, id: bot.id, sessions: [{ id: 'topic', role: 'thread', status: 'active', unreadCount: 2 }] } as unknown as import('../botStore').BotProfile];
    render(<BotSessionContentHeader bot={bot} toggleIndex={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'bots.groupChat.server.thread.openIndex' }).textContent).toBe('');
  });

  it.each([true, false])('puts pinned topics between the name and the actions (actions in the header: %s)', (showActions) => {
    const open = vi.fn();
    const chatBot = { ...bot, sessionId: 'sess-1' };
    const topic = { sessionId: 'topic-1', rootSessionId: chatBot.sessionId, rootClientId: 'root-1', title: '全局进度', unread: true };
    const { rerender } = render(<BotSessionContentHeader bot={chatBot} showActions={showActions} pinned={{ topics: [topic], open }} />);
    const pill = screen.getByTestId('bot-pinned-topic');
    const follows = (before: Element, after: Element) =>
      Boolean(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(screen.getByText(chatBot.name), pill)).toBe(true);
    if (showActions) expect(follows(pill, screen.getByText('bots.glance.open'))).toBe(true);
    expect(appRegionOf(pill)).toBe('no-drag');
    expect(appRegionOf(screen.getByTestId('bot-pinned-topics'))).toBe('');
    fireEvent.click(pill);
    expect(open).toHaveBeenCalledExactlyOnceWith(topic);
    expect(navigate).not.toHaveBeenCalled();

    rerender(<BotSessionContentHeader bot={chatBot} showActions={showActions} pinned={{ topics: [], open }} />);
    expect(screen.queryByTestId('bot-pinned-topics')).toBeNull();
  });

  it('keeps voice startup in the composer and configuration behind settings', () => {
    render(<BotSessionContentHeader bot={bot} />);
    expect(screen.queryByRole('button', { name: 'bots.voiceMode.title' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'bots.settings' }));
    expect(navigate).toHaveBeenCalledWith('/bots/bot-1/session/sess-1?settings=1');
  });

  it('keeps computers out of the header even when Cindy runs on several computers', () => {
    deviceData.local = [localCindy];
    setRemote([remoteCindy]);
    render(<BotSessionContentHeader bot={localCindy} />);
    expect(screen.queryByRole('combobox', { name: 'bots.devicePicker.switchDevice' })).toBeNull();
    expect(screen.queryByText('Cloud')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(2);
  });

  it('offers add-to-group in canonical private chats for active local and cloud-backed remote teammates', () => {
    deviceData.local = [localCindy];
    resetCompanionCloudStoreForTests();
    const view = render(<BotSessionContentHeader bot={{ ...localCindy, canonicalChat: true }} />);
    expect(screen.getByRole('button', { name: 'bots.groupChat.addFromChat.triggerFor' })).toBeTruthy();
    view.rerender(<BotSessionContentHeader bot={localCindy} />);
    expect(screen.queryByRole('button', { name: 'bots.groupChat.addFromChat.triggerFor' })).toBeNull();
    view.rerender(<BotSessionContentHeader bot={{ ...localCindy, canonicalChat: true, deviceId: 'cloud', deviceName: 'Cloud' }} />);
    expect(screen.queryByRole('button', { name: 'bots.groupChat.addFromChat.triggerFor' })).toBeNull();
    act(() => {
      resetCompanionCloudStoreForTests({
        enabled: true,
        selfDeviceId: 'desk-a',
        humanActorId: 'human-1',
        actors: [{ id: 'actor-remote', externalId: localCindy.id, name: localCindy.name, avatar: null, homeDeviceId: 'cloud' }],
        demotedBotIds: [],
      });
    });
    expect(screen.getByRole('button', { name: 'bots.groupChat.addFromChat.triggerFor' })).toBeTruthy();
    resetCompanionCloudStoreForTests();
  });

  it('opens settings and offers 近况 for a remote teammate with a live main task', () => {
    setRemote([remoteCindy]);
    deviceData.pathname = '/bots/remote/cloud/cindy-default';
    render(<BotSessionContentHeader bot={remoteCindy} />);
    expect(screen.queryByText('Cloud')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Cindy' }));
    expect(navigate).toHaveBeenCalledWith('/bots/remote/cloud/cindy-default?settings=1');
    expect(screen.getByRole('button', { name: 'bots.glance.open' }).dataset.cloudHome).toBe('false');
  });

  it('leaves the header whitespace in the native window drag region', () => {
    render(<BotSessionContentHeader bot={bot} />);

    expect(appRegionOf(screen.getByTestId('bot-session-content-header'))).toBe('');
    expect(appRegionOf(screen.getByTitle('bots.settings'))).toBe('no-drag');
    expect(appRegionOf(screen.getByLabelText('bots.settings'))).toBe('no-drag');
  });

  it('opens settings from either the name lockup or the gear button', () => {
    render(<BotSessionContentHeader bot={bot} />);

    fireEvent.click(screen.getByTitle('bots.settings'));
    expect(navigate).toHaveBeenCalledWith('/bots/bot-1/session/sess-1?settings=1');

    fireEvent.click(screen.getByLabelText('bots.settings'));
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('opens settings on the remote route from both entry points', () => {
    deviceData.pathname = '/bots/remote/remote-1/bot-1';
    render(<BotSessionContentHeader bot={{ ...bot, deviceId: 'remote-1', deviceName: 'Office' }} />);
    fireEvent.click(screen.getByRole('button', { name: '小可' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.settings' }));
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate.mock.calls).toEqual([
      ['/bots/remote/remote-1/bot-1?settings=1'],
      ['/bots/remote/remote-1/bot-1?settings=1'],
    ]);
    expect(screen.queryByText('Office')).toBeNull();
  });

  it('describes settings on keyboard focus and opens them with Enter', async () => {
    const user = userEvent.setup();
    render(<BotSessionContentHeader bot={bot} />);
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'bots.settings' }));
    expect((await screen.findByRole('tooltip')).textContent).toBe('bots.settings');
    await user.keyboard('{Enter}');
    expect(navigate).toHaveBeenCalledWith('/bots/bot-1/session/sess-1?settings=1');
  });

  it('hands a cloud companion to 近况 as one teammate instead of listing per-computer copies', () => {
    resetCompanionCloudStoreForTests({ enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [],
      actors: [{ id: 'a-cindy', externalId: 'cindy-default', name: 'Cindy', avatar: null, homeDeviceId: 'cloud',
        homeDevice: { deviceId: 'cloud', name: 'Cloud', online: true, isSelf: false } }] });
    deviceData.local = [localCindy];
    setRemote([remoteCindy]);
    render(<BotSessionContentHeader bot={remoteCindy} />);
    expect(screen.getByRole('button', { name: 'bots.glance.open' }).dataset.cloudHome).toBe('true');
    expect(screen.queryByRole('combobox', { name: 'bots.devicePicker.switchDevice' })).toBeNull();
    expect(screen.queryByText('Cloud')).toBeNull();
  });

  it('feeds the header the same synthesized activity as a local teammate row', () => {
    const profile = {
      ...localCindy,
      sessions: [
        { id: 'canonical-1', role: 'canonical', status: 'active' },
        { id: 'delegated-1', role: 'delegation', status: 'active' },
      ],
    } as unknown as import('../botStore').BotProfile;
    deviceData.local = [profile];
    deviceData.activity.set('delegated-1', islandActivity('delegated-1', 'running'));
    render(<BotSessionContentHeader bot={{ id: profile.id, name: profile.name, sessionId: 'canonical-1' }} />);
    const expected = localCompanionAvatarActivity(profile, deviceData.activity);
    expect(expected?.phase).toBe('running');
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe(expected?.phase);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('running');
  });

  it('feeds the header the same synthesized activity as a remote teammate row', () => {
    const remote = { ...remoteCindy, teammateActivity: { phase: 'completed' }, activityAt: 5_000 } as import('../remoteBotRoster').RemoteBot;
    setRemote([remote]);
    render(<BotSessionContentHeader bot={{ ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud' }} />);
    const expected = remoteCompanionAvatarActivity(remote);
    const avatar = screen.getByTestId('bot-avatar').dataset;
    expect(expected).toEqual({
      deviceId: 'cloud',
      sessionId: 'remote-chat',
      ownerId: 'cindy-default',
      stream: 'snapshot',
      phase: 'completed',
      lastActivityAtMs: 5_000,
    });
    expect(avatar.activityPhase).toBe(expected?.phase);
    expect(avatar.activityAt).toBe(String(expected?.lastActivityAtMs));
  });

  it('reacts to a live push without a roster rerender', () => {
    const remote = { ...remoteCindy, generation: { phase: 'replying' as const, startedAt: 1 }, activityAt: 5_000 } as import('../remoteBotRoster').RemoteBot;
    setRemote([remote]);
    render(<BotSessionContentHeader bot={{ ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud' }} />);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('running');
    const before = deviceData.avatarRenders;
    act(() => {
      applyRemoteSessionActivity('cloud', {
        sessionId: 'remote-chat',
        phase: 'completed',
        completionToken: 'turn-live-1',
        attention: false,
        turnInboxPolicy: 'silent',
      });
    });
    expect(deviceData.avatarRenders).toBeGreaterThan(before);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('completed');
    expect(screen.getByTestId('bot-avatar').dataset.activityWorkingPhase).toBe('');
  });

  it('does not rerender for live pushes of other sessions', () => {
    const remote = { ...remoteCindy, generation: { phase: 'replying' as const, startedAt: 1 }, activityAt: 5_000 } as import('../remoteBotRoster').RemoteBot;
    setRemote([remote]);
    render(<BotSessionContentHeader bot={{ ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud' }} />);
    const before = deviceData.avatarRenders;
    act(() => {
      applyRemoteSessionActivity('cloud', {
        sessionId: 'another-session',
        phase: 'completed',
        completionToken: 'other-1',
        attention: true,
      });
    });
    expect(deviceData.avatarRenders).toBe(before);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('running');
  });

  it('feeds the header the live activity while the session has a live entry', () => {
    const remote = { ...remoteCindy, generation: { phase: 'replying' as const, startedAt: 1 }, activityAt: 5_000 } as import('../remoteBotRoster').RemoteBot;
    setRemote([remote]);
    applyRemoteSessionActivity('cloud', {
      sessionId: 'remote-chat',
      phase: 'completed',
      completionToken: 'turn-silent-1',
      attention: false,
      turnInboxPolicy: 'silent',
    });
    render(<BotSessionContentHeader bot={{ ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud' }} />);
    const avatar = screen.getByTestId('bot-avatar').dataset;
    expect(avatar.activityPhase).toBe('completed');
    expect(avatar.activityAt).toBe('');
  });

  it('returns the header avatar to idle when the remote snapshot stops reporting a run', () => {
    const remote = { ...remoteCindy, generation: { phase: 'replying' as const, startedAt: 1 }, activityAt: 5_000 } as import('../remoteBotRoster').RemoteBot;
    setRemote([remote]);
    const identity = { ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud' };
    const view = render(<BotSessionContentHeader bot={identity} />);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('running');
    setRemote([{ ...remote, generation: undefined, teammateActivity: { phase: 'idle' } }]);
    view.rerender(<BotSessionContentHeader bot={identity} />);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('');
  });

  it('keeps a remote companion header idle until its own device reports activity', () => {
    const identity = { ...remoteCindy, id: 'cindy-default', deviceId: 'cloud', deviceName: 'Cloud', sessionId: 'shared-chat' };
    setActivity('shared-chat', islandActivity('shared-chat', 'running', { workingPhase: 'reading-file' }));
    setRemote([]);
    const view = render(<BotSessionContentHeader bot={identity} />);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('');
    const idleRenders = deviceData.avatarRenders;

    setActivity('shared-chat', islandActivity('shared-chat', 'completed', { lastActivityAtMs: 5_000 }));
    emitActivity();
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('');
    expect(deviceData.avatarRenders).toBe(idleRenders);

    setRemote([{
      ...remoteCindy,
      id: 'cindy-default',
      deviceId: 'cloud',
      sessionId: 'shared-chat',
      generation: { phase: 'thinking', startedAt: 1 },
    } as import('../remoteBotRoster').RemoteBot]);
    view.rerender(<BotSessionContentHeader bot={identity} />);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('running');
  });

  it('resolves the open session instead of a stale roster session', () => {
    const identity = { ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud', sessionId: 'open-session' };
    setRemote([{
      ...remoteCindy,
      deviceId: 'cloud',
      sessionId: 'old-session',
      teammateActivity: { phase: 'completed' },
      lastReplyAt: 5_000,
    } as import('../remoteBotRoster').RemoteBot]);
    render(<BotSessionContentHeader bot={identity} />);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('');
    act(() => {
      applyRemoteSessionActivity('cloud', {
        sessionId: 'open-session',
        phase: 'running',
        workingPhase: 'replying',
        attention: false,
      });
    });
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('running');
    act(() => {
      applyRemoteSessionActivity('cloud', {
        sessionId: 'open-session',
        phase: 'completed',
        completionToken: 'turn-open-1',
        attention: true,
      });
    });
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('completed');
  });

  it('subscribes to live for its own session without any roster entry', () => {
    const identity = { ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud', sessionId: 'open-session' };
    setRemote([]);
    render(<BotSessionContentHeader bot={identity} />);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('');
    act(() => {
      applyRemoteSessionActivity('cloud', {
        sessionId: 'open-session',
        phase: 'running',
        workingPhase: 'reading-file',
        attention: false,
      });
    });
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('running');
    act(() => {
      applyRemoteSessionActivity('cloud', {
        sessionId: 'open-session',
        phase: 'completed',
        completionToken: 'turn-open-2',
        attention: true,
      });
    });
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('completed');
  });

  it('does not rerender the header avatar for other companions roster updates', () => {
    const remote = {
      ...remoteCindy,
      deviceId: 'cloud',
      generation: { phase: 'thinking' as const, startedAt: 1 },
    } as import('../remoteBotRoster').RemoteBot;
    setRemote([remote]);
    render(<BotSessionContentHeader bot={{ ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud' }} />);
    const before = deviceData.avatarRenders;
    act(() => {
      setRemoteBotsSnapshot([remote, { ...remote, id: 'other-companion' }]);
    });
    expect(deviceData.avatarRenders).toBe(before);
  });

  it('never treats another device roster entry as this remote companion activity', () => {
    const identity = { ...remoteCindy, id: 'cindy-default', deviceId: 'office', deviceName: 'Office', sessionId: 'shared-2' };
    setActivity('shared-2', islandActivity('shared-2', 'running'));
    setRemote([{ ...remoteCindy, id: 'cindy-default', deviceId: 'home', generation: { phase: 'replying', startedAt: 1 } } as import('../remoteBotRoster').RemoteBot]);
    render(<BotSessionContentHeader bot={identity} />);
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('');
  });

  it('stays still while unrelated companion lanes report activity', () => {
    const profile = {
      ...localCindy,
      sessions: [{ id: 'canonical-1', role: 'canonical', status: 'active' }],
    } as unknown as import('../botStore').BotProfile;
    deviceData.local = [profile];
    setActivity('canonical-1', islandActivity('canonical-1', 'running'));
    render(<BotSessionContentHeader bot={{ id: profile.id, name: profile.name, sessionId: 'canonical-1' }} />);
    const mountedRenders = deviceData.avatarRenders;
    expect(screen.getByTestId('bot-avatar').dataset.activityPhase).toBe('running');

    setActivity('another-companion-chat', islandActivity('another-companion-chat', 'running', { workingPhase: 'reading-file' }));
    emitActivity();
    expect(deviceData.avatarRenders).toBe(mountedRenders);
    expect(screen.getByTestId('bot-avatar').dataset.activityWorkingPhase).toBe('thinking');
  });

  it('follows only the avatar state-machine fields of its own lanes', () => {
    const profile = {
      ...localCindy,
      sessions: [{ id: 'canonical-1', role: 'canonical', status: 'active' }],
    } as unknown as import('../botStore').BotProfile;
    deviceData.local = [profile];
    setActivity('canonical-1', islandActivity('canonical-1', 'running'));
    render(<BotSessionContentHeader bot={{ id: profile.id, name: profile.name, sessionId: 'canonical-1' }} />);
    const mountedRenders = deviceData.avatarRenders;

    setActivity('canonical-1', islandActivity('canonical-1', 'running', {
      currentActionSummary: 'reading the plan',
      compactDetail: 'reading the plan',
      attention: true,
    }));
    emitActivity();
    expect(deviceData.avatarRenders).toBe(mountedRenders);

    setActivity('canonical-1', islandActivity('canonical-1', 'running', { workingPhase: 'reading-file' }));
    emitActivity();
    expect(deviceData.avatarRenders).toBe(mountedRenders + 1);
    expect(screen.getByTestId('bot-avatar').dataset.activityWorkingPhase).toBe('reading-file');
  });

  it('keeps the header avatar on the partner-level hub key instead of a session-scoped one', () => {
    const profile = {
      ...localCindy,
      sessions: [
        { id: 'canonical-1', role: 'canonical', status: 'active' },
        { id: 'delegated-1', role: 'delegation', status: 'active' },
      ],
    } as unknown as import('../botStore').BotProfile;
    deviceData.local = [profile];
    render(<BotSessionContentHeader bot={{ id: profile.id, name: profile.name, sessionId: 'delegated-1' }} />);
    const ownerKey = screen.getByTestId('bot-avatar').dataset.ownerKey;
    expect(ownerKey).toBe(companionAvatarOwnerKey({ id: profile.id }));
    expect(ownerKey).not.toContain('#session:');
  });

  it('gives a remote header its own session-scoped hub so a diverging roster row cannot overwrite it', () => {
    const identity = { ...remoteCindy, deviceId: 'cloud', deviceName: 'Cloud', sessionId: 'open-session' };
    setRemote([{
      ...remoteCindy,
      deviceId: 'cloud',
      sessionId: 'roster-session',
      teammateActivity: { phase: 'running' },
    } as import('../remoteBotRoster').RemoteBot]);
    render(<BotSessionContentHeader bot={identity} />);
    const partnerKey = companionAvatarOwnerKey({ id: identity.id, deviceId: 'cloud' });
    expect(screen.getByTestId('bot-avatar').dataset.ownerKey)
      .toBe(companionPortraitHubKey(partnerKey, 'open-session'));
    expect(screen.getByTestId('bot-avatar').dataset.ownerKey).not.toBe(partnerKey);
  });

  it('hides the duplicate header live black cat when visible in sidebar and reveals it smoothly when sidebar hides or scrolls past it', () => {
    const liveCatBot = { ...bot, avatar: LIVE_BLACK_CAT_AVATAR };
    const key = companionPresenceKey(liveCatBot.id);
    setSidebarCompanionVisibleForTest(key, true);
    render(<BotSessionContentHeader bot={liveCatBot} />);

    const slot = screen.getByTestId('header-live-cat-slot');
    expect(slot.getAttribute('data-visible')).toBe('false');
    expect(screen.queryByTestId('bot-avatar')).toBeNull();

    act(() => setSidebarCompanionVisibleForTest(key, false));
    expect(slot.getAttribute('data-visible')).toBe('true');
    expect(screen.getByTestId('bot-avatar')).toBeTruthy();

    resetSidebarCompanionVisibilityForTest();
  });

  it.each([false, true])('hands an unanswered canonical choice to the header after completion (remote=%s)', remote => {
    const target = { ...bot, avatar: LIVE_BLACK_CAT_AVATAR, sessionId: 'main', deviceId: remote ? 'desk' : undefined };
    const project = (hasPendingChoice: boolean) => {
      if (remote) deviceData.remote = [{ ...remoteCindy, ...target, deviceId: 'desk', hasPendingChoice, teammateActivity: { phase: 'completed' } }];
      else deviceData.local = [{ ...localCindy, ...target, sessions: [], canonicalSessionId: 'main', lastMessageRole: 'assistant', hasPendingChoice }];
    };
    project(true);
    const key = companionPresenceKey(bot.id, target.deviceId);
    setSidebarCompanionVisibleForTest(key, true);
    const view = render(<BotSessionContentHeader bot={target} />);
    act(() => setSidebarCompanionVisibleForTest(key, false));
    expect(screen.getByTestId('bot-avatar').dataset.state).toBe('awaiting');
    project(false);
    view.rerender(<BotSessionContentHeader bot={target} />);
    expect(screen.getByTestId('bot-avatar').dataset.state).not.toBe('awaiting');
  });

  it.each([false, true])('keeps a pending routine visible through header handoff (remote=%s)', remote => {
    const deviceId = remote ? 'desk' : undefined;
    const target = { ...bot, deviceId, sessionId: 'main', avatar: LIVE_BLACK_CAT_AVATAR };
    deviceData.local = [{ ...localCindy, ...bot, templateId: undefined, sessions: [], avatar: target.avatar }];
    if (remote) deviceData.remote = [{ ...remoteCindy, ...target, deviceId: 'desk' }];
    const routine = { id: 'routine', title: 'Routine', source: 'bot', status: 'active', deviceLinkDeviceId: deviceId,
      companion: { id: bot.id, role: 'routine' }, createdAt: new Date().toISOString() } as import('@/lib/ccAgent.types').Session;
    if (remote) deviceData.remoteSessions = [routine]; else deviceData.sessions = [routine];
    deviceData.attention = new Map([[routine.id, 'awaiting']]);
    const key = companionPresenceKey(bot.id, deviceId);
    setSidebarCompanionVisibleForTest(key, true);
    const header = <BotSessionContentHeader bot={target} />;
    const view = render(header);
    expect(screen.queryByTestId('bot-avatar')).toBeNull();
    act(() => setSidebarCompanionVisibleForTest(key, false));
    expect(screen.getByTestId('bot-avatar').dataset.state).toBe('awaiting');

    deviceData.attention = new Map();
    view.rerender(<BotSessionContentHeader bot={target} />);
    expect(screen.getByTestId('bot-avatar').dataset.state).toBe('idle');
  });

  it('keeps local read-aloud on the local cat when another device shares the default bot id', () => {
    const remote = { ...remoteCindy, avatar: LIVE_BLACK_CAT_AVATAR };
    const local = { id: remote.id, name: remote.name, avatar: remote.avatar, sessionId: 'local-chat' };
    deviceData.remote = [remote];
    const view = render(<BotSessionContentHeader bot={remote} />);
    try {
      act(() => setMessageReadAloudVoiceActive('local-topic', local.id, true));
      expect(screen.getByTestId('bot-avatar').dataset.state).toBe('idle');
      view.rerender(<BotSessionContentHeader bot={local} />);
      expect(screen.getByTestId('bot-avatar').dataset.state).toBe('voice');
    } finally {
      act(() => setMessageReadAloudVoiceActive('local-topic', local.id, false));
    }
    expect(screen.getByTestId('bot-avatar').dataset.state).toBe('idle');
  });

  it.each(['desk-chat', remoteCindy.sessionId])('isolates calls when the other device uses session %s', sessionId => {
    const target = { ...remoteCindy, avatar: LIVE_BLACK_CAT_AVATAR };
    const other = { ...target, deviceId: 'desk', sessionId };
    deviceData.remote = [target, other];
    const view = render(<BotSessionContentHeader bot={target} />);
    try {
      act(() => publishVoiceCallStatus({
        open: true, bot: target, sessionId: target.sessionId, callId: 'call',
        loading: false, blocked: false, configurationError: false, questionPending: false, questionElsewhere: false,
        state: {
          phase: 'listening', transcript: '', unsent: '', level: 0, error: null, muted: false,
          microphonePending: false, microphoneError: false, speakerFiltered: false, exitCountdown: null,
        },
      }));
      expect(screen.getByTestId('bot-avatar').dataset.state).toBe('voice');
      view.rerender(<BotSessionContentHeader bot={other} />);
      expect(screen.getByTestId('bot-avatar').dataset.state).toBe('idle');
      view.rerender(<BotSessionContentHeader bot={{ ...target, sessionId: 'topic' }} />);
      expect(screen.getByTestId('bot-avatar').dataset.state).toBe('voice');
    } finally {
      act(() => publishVoiceCallStatus(null));
    }
    expect(screen.getByTestId('bot-avatar').dataset.state).toBe('idle');
  });

  it('overlays live roster avatar onto stale route identity so header immediately switches to live black cat and hands off cleanly from sidebar', () => {
    const staleRouteBot = { ...bot, avatar: '🤖' };
    deviceData.local = [
      { ...localCindy, id: bot.id, name: '能工智人', avatar: LIVE_BLACK_CAT_AVATAR },
    ];
    const key = companionPresenceKey(bot.id);
    setSidebarCompanionVisibleForTest(key, true);
    render(<BotSessionContentHeader bot={staleRouteBot} />);

    const slot = screen.getByTestId('header-live-cat-slot');
    expect(slot.getAttribute('data-visible')).toBe('false');
    expect(screen.queryByTestId('bot-avatar')).toBeNull();

    act(() => setSidebarCompanionVisibleForTest(key, false));
    expect(slot.getAttribute('data-visible')).toBe('true');
    expect(screen.getByTestId('bot-avatar')).toBeTruthy();

    resetSidebarCompanionVisibilityForTest();
  });
});
