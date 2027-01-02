// @vitest-environment jsdom
import { useLayoutEffect, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { formatRelative } from '@/hooks/useRelativeTime';
import type { BotChatIdentity } from '../BotSessionContentHeader';
import { SESSION_READ_BATCH_LIMIT } from '../../../../shared/sessionRead';

const h = vi.hoisted(() => ({
  deviceId: 'home',
  botId: 'writer',
  online: true,
  openOnAppear: false,
  invoke: vi.fn(),
  noteFocus: vi.fn(),
  markRead: vi.fn(),
  retryRoster: vi.fn(),
  retryDirectory: vi.fn(),
  view: vi.fn(),
  navigate: vi.fn(),
  localList: vi.fn(),
  localEnsure: vi.fn(),
  localGet: vi.fn(),
  localAround: vi.fn(),
  openTab: vi.fn((..._args: unknown[]) => Promise.resolve('remote-tab')),
  snapshots: new Map<string, { messages: Array<{ clientId: string; role: string; content: string }> }>(),
  profilesByDevice: {} as Record<string, unknown>,
  threadsByDevice: {} as Record<string, unknown[]>,
  ensureByDevice: {} as Record<string, (body: Record<string, unknown>) => unknown>,
  pushListeners: new Set<(push: unknown, stamp?: unknown) => void>(),
  relayStatus: null as ((state: { status: 'stopped' | 'connecting' | 'online' }) => void) | null,
  cloud: { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] },
  t: (key: string) => key,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: h.t, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ search: '', state: null }),
  useNavigate: () => h.navigate,
  Navigate: (props: unknown) => { h.navigate(props); return <div>redirect</div>; },
  useParams: () => ({ deviceId: h.deviceId, botId: h.botId, sessionId: undefined }),
}));
vi.mock('../companionCloudStore', () => ({
  useCompanionCloud: () => h.cloud,
  companionCloudApi: () => ({ getCompanionCloudState: async () => h.cloud }),
}));
vi.mock('../botStore', () => ({
  useBotProfilesLoadState: () => 'ready',
  useBotProfiles: () => [],
  hasLoadedBotProfiles: () => true,
  ensureBotProfilesLoaded: async () => [],
}));
vi.mock('../useCompanionNestedTasks', () => ({ useCompanionNestedTasks: () => ({ nestedTasksByPartner: new Map() }) }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  retryDeviceLinkDeviceList: h.retryDirectory,
  useDeviceLinkDeviceList: () => null,
  useDeviceLinkDeviceListRequestState: () => ({ status: 'ready', error: null }),
  useDeviceLinkDeviceListAuthoritative: () => true,
}));
vi.mock('../CloudCompanionOfflineView', () => ({
  CloudCompanionOfflineView: () => <div>cloud-offline-view</div>,
}));
vi.mock('../useRemoteBots', () => ({
  useRemoteCindyIds: () => new Set<string>(),
  markRemoteBotRead: h.markRead,
  readRemoteBots: () => [],
  retryRemoteBotRoster: h.retryRoster,
  useRemoteBots: () => [{
    id: h.botId,
    deviceId: h.deviceId,
    deviceName: h.deviceId === 'home' ? 'Home' : 'Other',
    name: 'Writer',
    avatar: '',
    avatarColor: '',
    sessionId: 'canonical',
    online: h.online,
    lastReplyAt: 0,
  }],
}));
vi.mock('../botReadState', () => ({
  botDmThreadReadKey: (id: string) => `dm-thread:${id}`,
  markBotRead: vi.fn(),
  isBotDmThreadUnread: () => false,
  subscribeBotReadState: () => () => {},
}));
vi.mock('../BotGroupTimelineItem', () => ({
  BotGroupTimelineItem: ({ message }: { message: { content: string } }) => <p>{message.content}</p>,
}));
vi.mock('../useThreadPanelResize', () => ({ useThreadPanelResize: () => undefined }));
vi.mock('@/lib/messageService', () => ({ aroundClientId: (...args: unknown[]) => h.localAround(...args) }));
vi.mock('@/lib/makerChatStore', () => ({
  mapServerMessages: (rows: unknown[]) => rows,
  makerChatStore: {
    getSnapshot: (sessionId: string) => h.snapshots.get(sessionId) ?? { messages: [] },
    subscribe: () => () => {},
    subscribeAll: () => () => {},
    getRunningSnapshot: () => new Map(),
  },
}));
vi.mock('@/features/right-sidebar/lib/openTopicTab', () => ({ openDmThreadTab: (...args: unknown[]) => h.openTab(...args) }));
vi.mock('@/features/right-sidebar/plugins/dm-thread/DmThreadTabBody', () => ({
  DmThreadTabBody: () => <div>dm-tab</div>,
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: (props: {
    sessionIdProp?: string;
    readOnly?: boolean;
    botIdentity?: BotChatIdentity;
  }) => {
    h.view(props);
    if (props.sessionIdProp !== 'canonical' && props.sessionIdProp !== 'other-canonical') {
      return <div data-thread-session={props.sessionIdProp} />;
    }
    return <><div>remote-conversation</div><MessageTopicMenus sessionId={props.sessionIdProp as string} /></>;
  },
}));

import { RightSidebarHostProvider } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { beginDmThreadOpen, supersedeDmThreadOpen } from '@/features/right-sidebar/lib/dmThreadOpenIntent';
import { startDeviceLinkFirstConnectionWatch } from '@/features/device-link/deviceLinkFirstConnection';
import { getTabKind } from '@/features/right-sidebar/registry';
import '@/features/right-sidebar/plugins/dm-thread';
import { toast } from '@/lib/toast';
import type { Session } from '@/lib/ccAgent.types';
import '../BotDmThreadViews';
import { BotDmPinnedTopics } from '../BotDmPinnedTopics';
import { useBotDmThreadForMessage, useBotDmThreads } from '../botDmThreadsContext';
import { renameDmTopic } from '../dmTopicTitle';
import { BotDmThreadIndexPanel, type BotDmThreadIndexRow } from '../BotDmThreadIndexPanel';
import { RemoteBotSessionView } from '../RemoteBotSessionView';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';
import { markBotRead } from '../botReadState';

function MessageTopicMenus({ sessionId }: { sessionId: string }) {
  const user = useBotDmThreadForMessage(sessionId, 'user-root');
  const assistant = useBotDmThreadForMessage(sessionId, 'assistant-root');
  const threads = useBotDmThreads();
  const toggleIndex = threads?.toggleIndex;
  const available = Boolean(user);
  useLayoutEffect(() => {
    if (available && h.openOnAppear) user?.open();
  }, [available]);
  return (
    <div>
      {toggleIndex ? <button type="button" onClick={toggleIndex}>topic-list</button> : null}
      {threads?.pinned && threads.pinned.topics.length > 0
        ? <BotDmPinnedTopics pinned={threads.pinned} openRootClientId={threads.openRootClientId} /> : null}
      {user ? (
        <button type="button" onClick={user.open}>
          {user.thread ? `user-open-topic:${user.thread.replyCount}` : 'user-start-topic'}
        </button>
      ) : null}
      {assistant ? (
        <button type="button" onClick={assistant.open}>
          {assistant.thread ? `assistant-open-topic:${assistant.thread.replyCount}` : 'assistant-start-topic'}
        </button>
      ) : null}
    </div>
  );
}

const canonicalFor = (deviceId: string) => deviceId === 'home' ? 'canonical' : 'other-canonical';
const supportedProfile = (deviceId: string, extra: Record<string, unknown> = {}) => ({
  id: 'writer',
  name: deviceId === 'home' ? 'Writer' : 'Other Writer',
  avatar: '',
  avatarColor: '',
  dmThreadsSupported: true,
  canonicalSessionId: canonicalFor(deviceId),
  sessions: [{ id: canonicalFor(deviceId), role: 'canonical', status: 'active' }],
  ...extra,
});

const threadSession = (id: string) => ({
  id,
  source: 'bot',
  status: 'active',
  role: 'thread',
  title: 'Topic',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
});

function invokeCalls(channel: string, deviceId?: string) {
  return h.invoke.mock.calls.filter(([device, name]) => name === channel && (!deviceId || device === deviceId));
}

beforeEach(() => {
  window.localStorage.clear();
  setDataOwnerGeneration('remote-topic-owner');
  remoteProjectsStore.clear();
  h.deviceId = 'home';
  h.botId = 'writer';
  h.online = true;
  h.openOnAppear = false;
  h.view.mockReset();
  h.navigate.mockReset();
  h.openTab.mockReset().mockResolvedValue('remote-tab');
  h.noteFocus.mockReset();
  h.markRead.mockReset();
  h.localList.mockReset();
  h.localEnsure.mockReset();
  h.localGet.mockReset();
  h.localAround.mockReset();
  h.pushListeners.clear();
  h.profilesByDevice = { home: supportedProfile('home') };
  h.threadsByDevice = { home: [] };
  h.ensureByDevice = { home: () => ({ ok: true, sessionId: 'topic-new', created: true }) };
  h.snapshots = new Map([
    ['canonical', { messages: [
      { clientId: 'user-root', role: 'user', content: 'Plan the launch' },
      { clientId: 'assistant-root', role: 'assistant', content: 'Here is the plan' },
    ] }],
    ['other-canonical', { messages: [
      { clientId: 'user-root', role: 'user', content: 'Other plan' },
      { clientId: 'assistant-root', role: 'assistant', content: 'Other reply' },
    ] }],
  ]);
  h.invoke.mockReset().mockImplementation(async (device: string, channel: string, args: unknown[]) => {
    if (channel === 'maker:remote-resources:get') {
      return {
        ref: { collectionId: 'teammates', kind: 'bot', id: h.botId },
        display: { title: 'Writer' },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: canonicalFor(device) } }],
      };
    }
    if (channel === 'local-db:bots:get') {
      const profile = h.profilesByDevice[device];
      if (!profile) throw new Error('[NOT_FOUND] Bot unavailable');
      if (profile instanceof Error) throw profile;
      return typeof profile === 'function' ? (profile as () => unknown)() : profile;
    }
    if (channel === 'local-db:bots:dm-thread:list') return h.threadsByDevice[device] ?? [];
    if (channel === 'local-db:bots:dm-thread:ensure') {
      const ensure = h.ensureByDevice[device];
      if (!ensure) throw new Error('[NOT_FOUND] no handler');
      return ensure(args[0] as Record<string, unknown>);
    }
    if (channel === 'local-db:sessions:get') {
      const sessionId = args[0] as string;
      return sessionId === 'canonical' || sessionId === 'other-canonical'
        ? { id: sessionId, source: 'bot', status: 'active', role: 'canonical' }
        : threadSession(sessionId);
    }
    if (channel === 'local-db:messages:around-client-id') {
      const [rootSessionId, rootClientId] = args as [string, string];
      return h.snapshots.get(rootSessionId)?.messages.filter(row => row.clientId === rootClientId) ?? [];
    }
    throw new Error(`unexpected remote channel ${channel}`);
  });
  window.electronAPI = {
    ghosts: { noteSessionFocused: h.noteFocus },
    localDb: {
      bots: {
        get: h.localGet,
        dmThread: { list: h.localList, ensure: h.localEnsure },
      },
      messages: { aroundClientId: h.localAround, onCreated: () => () => {} },
    },
    deviceLink: {
      invoke: h.invoke,
      getState: async () => ({ linkStatus: 'online' }),
      onStatusChanged: (fn: NonNullable<typeof h.relayStatus>) => { h.relayStatus = fn; return () => undefined; },
      onRemotePush: (listener: (push: unknown, stamp?: unknown) => void) => {
        h.pushListeners.add(listener);
        return () => h.pushListeners.delete(listener);
      },
    },
  } as unknown as Window['electronAPI'];
  startDeviceLinkFirstConnectionWatch();
  act(() => h.relayStatus?.({ status: 'online' }));
});

afterEach(() => {
  cleanup();
  setRemoteBotsSnapshot([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('remote companion private topics', () => {
  it('offers the topic action for user and assistant messages in a writable supported remote chat', async () => {
    render(<RemoteBotSessionView />);
    await waitFor(() => {
      expect(invokeCalls('local-db:bots:dm-thread:list', 'home')).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'user-start-topic' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'assistant-start-topic' })).toBeTruthy();
    });
    expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1);
    expect(h.localList).not.toHaveBeenCalled();
    expect(h.localEnsure).not.toHaveBeenCalled();
    expect(h.localGet).not.toHaveBeenCalled();
  });

  it.each([
    ['user', 'user-start-topic', 'Plan the launch'],
    ['assistant', 'assistant-start-topic', 'Here is the plan'],
  ] as const)('opens a new topic for a %s message on the owning device and root message', async (_kind, label, title) => {
    render(<RemoteBotSessionView />);
    fireEvent.click(await screen.findByRole('button', { name: label }));
    await waitFor(() => expect(invokeCalls('local-db:bots:dm-thread:ensure', 'home')).toHaveLength(1));
    expect(invokeCalls('local-db:bots:dm-thread:ensure', 'home')[0]![2]).toEqual([{
      botId: 'writer',
      rootSessionId: 'canonical',
      rootClientId: _kind === 'user' ? 'user-root' : 'assistant-root',
      title,
    }]);
    expect(invokeCalls('local-db:sessions:get', 'home').map(call => call[2])).toContainEqual(['topic-new']);
    await waitFor(() => expect(document.querySelector('[data-thread-session="topic-new"]')).not.toBeNull(), { timeout: 5000 });
    expect(h.view.mock.calls.some(([props]) => props.sessionIdProp === 'topic-new')).toBe(true);
    expect(remoteProjectsStore.getSessionDeviceId('topic-new')).toBe('home');
    expect(h.localList).not.toHaveBeenCalled();
    expect(h.localEnsure).not.toHaveBeenCalled();
    expect(h.localGet).not.toHaveBeenCalled();
  });

  it('opens a topic pressed the moment the action appears', async () => {
    h.openOnAppear = true;
    render(<RemoteBotSessionView />);
    await waitFor(() => expect(document.querySelector('[data-thread-session="topic-new"]')).not.toBeNull(), { timeout: 4000 });
  });

  it('reuses an existing topic without creating another session on the remote device', async () => {
    h.threadsByDevice = {
      home: [{
        rootClientId: 'user-root',
        rootSessionId: 'canonical',
        sessionId: 'existing-topic',
        replyCount: 2,
        lastReplyAt: 100,
        lastAssistantAt: 100,
        createdAt: 1,
      }],
    };
    render(<RemoteBotSessionView />);
    fireEvent.click(await screen.findByRole('button', { name: 'user-open-topic:2' }));
    await waitFor(() => expect(document.querySelector('[data-thread-session="existing-topic"]')).not.toBeNull(), { timeout: 5000 });
    expect(h.view.mock.calls.some(([props]) => props.sessionIdProp === 'existing-topic')).toBe(true);
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(invokeCalls('local-db:sessions:get', 'home').map(call => call[2])).toContainEqual(['existing-topic']);
    expect(remoteProjectsStore.getSessionDeviceId('existing-topic')).toBe('home');
    expect(h.localList).not.toHaveBeenCalled();
    expect(h.localEnsure).not.toHaveBeenCalled();
  });

  it('reuses an existing topic projected in the remote companion profile during an inline open', async () => {
    h.profilesByDevice = {
      home: supportedProfile('home', {
        sessions: [
          { id: 'canonical', role: 'canonical', status: 'active' },
          { id: 'profile-topic', role: 'thread', status: 'active', threadRoot: { rootSessionId: 'canonical', rootClientId: 'assistant-root' } },
        ],
      }),
    };
    render(<RemoteBotSessionView />);
    fireEvent.click(await screen.findByRole('button', { name: 'assistant-start-topic' }));
    await waitFor(() => expect(document.querySelector('[data-thread-session="profile-topic"]')).not.toBeNull(), { timeout: 5000 });
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(invokeCalls('local-db:sessions:get', 'home').map(call => call[2])).toContainEqual(['profile-topic']);
  });

  it('opens an existing remote topic in the native right sidebar with the owning device identity', async () => {
    h.threadsByDevice = {
      home: [{
        rootClientId: 'user-root',
        rootSessionId: 'canonical',
        sessionId: 'existing-topic',
        replyCount: 2,
        lastReplyAt: 100,
        lastAssistantAt: 100,
        createdAt: 1,
      }],
    };
    render(
      <RightSidebarHostProvider value={{
        isCollapsed: () => false,
        setAvailable: vi.fn(),
        setSessionId: vi.fn(),
        setWorkdir: vi.fn(),
      }}>
        <RemoteBotSessionView />
      </RightSidebarHostProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'user-open-topic:2' }));
    await waitFor(() => expect(h.openTab).toHaveBeenCalledWith(expect.objectContaining({
      botId: 'writer',
      sidebarSessionId: 'canonical',
      rootSessionId: 'canonical',
      rootClientId: 'user-root',
      threadSessionId: 'existing-topic',
      title: 'Plan the launch',
      deviceId: 'home',
      deviceName: 'Home',
      botName: 'Writer',
    })));
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(h.localEnsure).not.toHaveBeenCalled();
  });

  it('opens only the last remote topic when two are clicked before the first is ready', async () => {
    render(
      <RightSidebarHostProvider value={{
        isCollapsed: () => false,
        setAvailable: vi.fn(),
        setSessionId: vi.fn(),
        setWorkdir: vi.fn(),
      }}>
        <RemoteBotSessionView />
      </RightSidebarHostProvider>,
    );
    const first = await screen.findByRole('button', { name: 'user-start-topic' });
    const last = screen.getByRole('button', { name: 'assistant-start-topic' });
    await act(async () => {
      first.click();
      last.click();
      await vi.dynamicImportSettled();
    });
    expect(h.openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rootClientId: 'assistant-root' }));
  });

  it('keeps each device topic list and opening target isolated when the route switches devices', async () => {
    let resolveOther!: (value: unknown) => void;
    const otherProfile = new Promise(resolve => { resolveOther = resolve; });
    h.profilesByDevice = {
      home: supportedProfile('home'),
      other: () => otherProfile,
    };
    h.threadsByDevice = {
      home: [{
        rootClientId: 'user-root',
        rootSessionId: 'canonical',
        sessionId: 'home-topic',
        replyCount: 1,
        lastReplyAt: 10,
        lastAssistantAt: 10,
        createdAt: 1,
      }],
      other: [],
    };
    h.ensureByDevice = {
      home: () => ({ ok: true, sessionId: 'home-new-topic', created: true }),
      other: () => ({ ok: true, sessionId: 'other-new-topic', created: true }),
    };
    const view = render(<RemoteBotSessionView />);
    expect(await screen.findByRole('button', { name: 'user-open-topic:1' })).toBeTruthy();

    h.deviceId = 'other';
    view.rerender(<RemoteBotSessionView />);
    expect(screen.queryByRole('button', { name: 'user-open-topic:1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'user-start-topic' })).toBeNull();

    await act(async () => {
      resolveOther(supportedProfile('other'));
    });
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'other')).toHaveLength(1));
    const otherButton = await screen.findByRole('button', { name: 'user-start-topic' });
    expect(screen.queryByRole('button', { name: 'user-open-topic:1' })).toBeNull();
    fireEvent.click(otherButton);
    await waitFor(() => expect(invokeCalls('local-db:bots:dm-thread:ensure', 'other')).toHaveLength(1));
    expect(invokeCalls('local-db:bots:dm-thread:ensure', 'home')).toHaveLength(0);
    expect(invokeCalls('local-db:bots:dm-thread:ensure', 'other')[0]![2]).toEqual([expect.objectContaining({
      botId: 'writer', rootSessionId: 'other-canonical', rootClientId: 'user-root',
    })]);
    await waitFor(() => expect(document.querySelector('[data-thread-session="other-new-topic"]')).not.toBeNull(), { timeout: 5000 });
    expect(remoteProjectsStore.getSessionDeviceId('other-new-topic')).toBe('other');
  });

  it('disables topic actions when the remote companion becomes read-only offline', async () => {
    const view = render(<RemoteBotSessionView />);
    expect(await screen.findByRole('button', { name: 'user-start-topic' })).toBeTruthy();
    h.online = false;
    view.rerender(<RemoteBotSessionView />);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'user-start-topic' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'assistant-start-topic' })).toBeNull();
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
  });

  it.each([
    ['capability disabled', { ...supportedProfile('home'), dmThreadsSupported: false }],
    ['legacy device without channel', new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely')],
    ['canonical mismatch', { ...supportedProfile('home'), canonicalSessionId: 'another-session' }],
  ] as const)('keeps topic actions disabled for an unsupported remote peer: %s', async (_label, profile) => {
    h.profilesByDevice = { home: profile };
    render(<RemoteBotSessionView />);
    await screen.findByText('remote-conversation');
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'user-start-topic' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'assistant-start-topic' })).toBeNull();
  });

  it('does not expose local database topic calls when the remote peer is unsupported', async () => {
    h.profilesByDevice = { home: { ...supportedProfile('home'), dmThreadsSupported: false } };
    render(<RemoteBotSessionView />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'user-start-topic' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'assistant-start-topic' })).toBeNull();
    expect(invokeCalls('local-db:bots:dm-thread:list')).toHaveLength(0);
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(h.localList).not.toHaveBeenCalled();
    expect(h.localEnsure).not.toHaveBeenCalled();
  });
});

describe('remote companion topic list', () => {
  const topicRow = (id: string, extra: Record<string, unknown> = {}) => ({
    ...threadSession(id), workingDir: null, model: 'model', agentKind: 'codex', ...extra,
  });
  const projection = (id: string, rootClientId = id, extra: Record<string, unknown> = {}) => ({
    id, role: 'thread', status: 'active', threadRoot: { rootSessionId: 'canonical', rootClientId }, ...extra,
  });
  const emptyText = 'bots.dmThread.empty';
  const loadingText = 'bots.groupChat.server.thread.syncingHistory';
  let sessions: Record<string, unknown>;
  let readSessions: (ids: string[], device: string) => unknown;

  const setTopics = (...rows: Array<ReturnType<typeof projection>>) => {
    h.profilesByDevice.home = supportedProfile('home', { sessions: rows });
  };
  const reads = () => [invokeCalls('local-db:bots:get').length, invokeCalls('local-db:sessions:get-many').length];
  const topicTitles = () => [...document.querySelectorAll('[data-topic-session] > span:first-child > span:first-child')].map(node => node.textContent);
  const notice = (channel: string, payload: unknown, deviceId = 'home') => {
    for (const listener of [...h.pushListeners]) listener({ deviceId, channel, payload });
  };
  const push = (channel: string, payload: unknown, deviceId = 'home') => act(async () => notice(channel, payload, deviceId));
  const findEntry = async () => {
    const entry = await screen.findByRole('button', { name: 'topic-list' });
    await waitFor(() => expect(invokeCalls('local-db:bots:dm-thread:list', h.deviceId).length).toBeGreaterThan(0));
    await act(async () => {});
    return entry;
  };
  const openList = async () => fireEvent.click(await findEntry());
  const writer = (topicUnreadCount?: number, extra: Record<string, unknown> = {}) => ({
    id: 'writer', deviceId: 'home', deviceName: 'Home', name: 'Writer', avatar: '', avatarColor: '', description: '',
    preview: '', activityAt: 1, sessionId: 'canonical', online: true, topicUnreadCount, ...extra });
  const setRoster = (...bots: Array<ReturnType<typeof writer>>) => act(() => setRemoteBotsSnapshot(bots));
  const rowUnread = () => [...document.querySelectorAll('[data-topic-session]')]
    .map(row => [row.getAttribute('data-topic-session'), row.querySelector('[data-topic-unread]')?.textContent ?? null]);
  const countsChanged = (kind: string, id = 'writer', deviceId = 'home') => push(REMOTE_RESOURCE_CHANGED_CHANNEL, {
    collectionId: 'teammates', activity: { kind }, resourceRefs: [{ collectionId: 'teammates', kind: 'bot', id }],
  }, deviceId);
  const withClock = async (run: (settle: () => Promise<void>) => Promise<void>) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await run(() => act(async () => { await vi.advanceTimersByTimeAsync(500); }));
    } finally {
      vi.useRealTimers();
    }
  };
  const showWindow = (state: 'visible' | 'hidden') => act(async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const nativeHost = (children: ReactNode) => (
    <RightSidebarHostProvider value={{ isCollapsed: () => true, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() }}>
      {children}
    </RightSidebarHostProvider>
  );

  beforeEach(() => {
    sessions = {
      older: topicRow('older', { title: 'Older topic', updatedAt: '2026-12-01T00:00:00Z' }),
      newer: topicRow('newer', { title: 'Newer topic', updatedAt: '2026-12-02T00:00:00Z' }),
    };
    setTopics(projection('older', 'user-root'), projection('newer', 'assistant-root'));
    readSessions = ids => ids.flatMap(id => sessions[id] ? [sessions[id]] : []);
    const invoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) =>
      channel === 'local-db:sessions:get-many' ? readSessions(args[0] as string[], device) : invoke(device, channel, args));
  });

  it('lists every active topic by its own title, newest first, and opens the original one inline', async () => {
    setTopics(projection('older', 'user-root'), projection('newer', 'assistant-root'), projection('archived', 'a', { status: 'archived' }),
      projection('chat', 'b', { role: 'history' }), projection('gone', 'c'), projection('just-archived', 'd'));
    sessions['just-archived'] = topicRow('just-archived', { status: 'archived' });
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
    fireEvent.click(screen.getByText('Older topic'));
    await waitFor(() => expect(document.querySelector('[data-thread-session="older"]')).not.toBeNull(), { timeout: 5000 });
    expect(screen.queryByText('Newer topic')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
    expect(document.querySelector('aside')).toBeNull();
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(h.localGet).not.toHaveBeenCalled();
  });

  it('shows previews without unread labels or unread ordering when the companion computer lacks topic counts', async () => {
    const activity = (unreadCount: unknown, lastMessagePreview: string | null, day: string) =>
      ({ unreadCount, lastMessagePreview, lastMessageAt: Date.parse(`2026-12-${day}T00:00:00Z`) });
    setTopics(projection('older', 'user-root', activity(2, 'Second draft is ready', '03')),
      projection('newer', 'assistant-root', activity(0, null, '04')));
    render(<RemoteBotSessionView />);
    await openList();
    const row = await screen.findByRole('button', { name: /Older topic/ }, { timeout: 5000 });
    expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
    expect(row.textContent).toContain('Second draft is ready');
    expect(document.querySelector('[data-topic-unread]')).toBeNull();
    expect(screen.queryByRole('img', { name: /teammateUnreadMessageCount/ })).toBeNull();
    const titleClass = (id: string) => document.querySelector(`[data-topic-session="${id}"] > span > span`)?.className;
    expect(titleClass('older')).toBe(titleClass('newer'));
  });

  it('shows the last sentence, time and unread count from the companion computer, unread first', async () => {
    setRoster(writer(2));
    const activity = (unreadCount: unknown, lastMessagePreview: string | null, day: string) =>
      ({ unreadCount, lastMessagePreview, lastMessageAt: Date.parse(`2026-12-${day}T00:00:00Z`) });
    setTopics(projection('older', 'user-root', activity(2, 'Second draft is ready', '03')),
      projection('newer', 'assistant-root', activity(0, null, '04')));
    render(<RemoteBotSessionView />);
    await openList();
    const row = await screen.findByRole('button', { name: /Older topic/ }, { timeout: 5000 });
    expect(topicTitles()).toEqual(['Older topic', 'Newer topic']);
    expect(row.textContent).toContain('Second draft is ready');
    expect(rowUnread()).toEqual([['older', '2'], ['newer', null]]);
    expect(screen.getAllByRole('img', { name: /teammateUnreadMessageCount/ })).toHaveLength(1);
  });

  it.each([[-1], ['3'], [1.5], [null], [undefined]])('shows no unread for a topic whose count is %j', async (unreadCount) => {
    setRoster(writer(1));
    setTopics(projection('older', 'user-root', { ...activity('Older reply', '03'), unreadCount }),
      projection('newer', 'assistant-root', { ...activity('Newer reply', '02'), unreadCount: 1 }));
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    expect(rowUnread()).toEqual([['newer', '1'], ['older', null]]);
  });

  it('follows unread counts of this companion while the list is open without reading the topics again', async () => {
    setRoster(writer(1));
    const counts = (older: number, newer: number) => setTopics(
      projection('older', 'user-root', { ...activity('Older reply', '03'), unreadCount: older }),
      projection('newer', 'assistant-root', { ...activity('Newer reply', '04'), unreadCount: newer }));
    counts(1, 0);
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    expect(rowUnread()).toEqual([['older', '1'], ['newer', null]]);
    await withClock(async (settle) => {
      const before = reads();
      counts(0, 1);
      await countsChanged('read-position', 'editor');
      await countsChanged('read-position', 'writer', 'other');
      await countsChanged('message');
      await settle();
      expect(reads()).toEqual(before);
      await countsChanged('topic-message');
      await countsChanged('read-position');
      await settle();
      expect(rowUnread()).toEqual([['newer', '1'], ['older', null]]);
      expect(reads()).toEqual([before[0]! + 1, before[1]!]);
    });
  });

  it('falls back to the topic update time when the companion computer provides no last message', async () => {
    setTopics(projection('older', 'user-root', { lastMessageAt: 'today', lastMessagePreview: 7 }), projection('newer', 'assistant-root'));
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
  });

  const activity = (lastMessagePreview: string, day: string) =>
    ({ lastMessagePreview, lastMessageAt: Date.parse(`2026-12-${day}T00:00:00Z`) });
  const topicRows = () => [...document.querySelectorAll('[data-topic-session]')].map(row => ({
    id: row.getAttribute('data-topic-session'),
    time: row.querySelector(':scope > span:first-child > span:last-child')?.textContent,
    preview: row.querySelector(':scope > span:nth-child(2)')?.textContent,
  }));
  const shownTime = (iso: string) => formatRelative(Date.parse(iso), Date.now(), h.t);

  it('orders by the last message rather than the session update time and follows a reply that only changes the companion profile', async () => {
    setTopics(projection('older', 'user-root', activity('Older reply', '04')), projection('newer', 'assistant-root', activity('Newer reply', '03')));
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    expect(topicRows()).toEqual([
      { id: 'older', time: shownTime('2026-12-04T00:00:00Z'), preview: 'Older reply' },
      { id: 'newer', time: shownTime('2026-12-03T00:00:00Z'), preview: 'Newer reply' },
    ]);
    await withClock(async (settle) => {
      setTopics(projection('older', 'user-root', activity('Older reply', '04')), projection('newer', 'assistant-root', activity('Latest reply', '05')));
      await push('local-db:messages:created', { sessionId: 'newer', message: { clientId: 'reply' } });
      await settle();
      expect(topicRows()).toEqual([
        { id: 'newer', time: shownTime('2026-12-05T00:00:00Z'), preview: 'Latest reply' },
        { id: 'older', time: shownTime('2026-12-04T00:00:00Z'), preview: 'Older reply' },
      ]);
    });
  });

  it('returns to the previous sentence, time and place when the last turn of a topic is withdrawn', async () => {
    setTopics(projection('older', 'user-root', activity('Withdrawn reply', '05')), projection('newer', 'assistant-root', activity('Newer reply', '04')));
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Withdrawn reply');
    await withClock(async (settle) => {
      const before = reads();
      setTopics(projection('older', 'user-root', activity('Earlier reply', '03')), projection('newer', 'assistant-root', activity('Newer reply', '04')));
      await push('local-db:messages:deleted', { sessionId: 'unrelated', clientId: 'x', clientIds: ['x'] });
      await push('local-db:messages:deleted', { sessionId: 'older', clientId: 'x', clientIds: ['x'] }, 'other');
      await settle();
      expect(reads()).toEqual(before);
      await push('local-db:messages:deleted', { sessionId: 'older', clientId: 'ask', clientIds: ['ask', 'reply'] });
      await settle();
      expect(topicRows()).toEqual([
        { id: 'newer', time: shownTime('2026-12-04T00:00:00Z'), preview: 'Newer reply' },
        { id: 'older', time: shownTime('2026-12-03T00:00:00Z'), preview: 'Earlier reply' },
      ]);
      expect(reads()).toEqual([before[0]! + 1, before[1]! + 1]);
    });
  });

  it('drops a topic whose root message is withdrawn from the main chat and only checks the names for other withdrawals', async () => {
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    await withClock(async (settle) => {
      const before = reads();
      await push('local-db:messages:deleted', { sessionId: 'canonical', clientId: 'other', clientIds: ['other'] });
      await settle();
      expect(reads()).toEqual([before[0]! + 1, before[1]]);
      setTopics(projection('newer', 'assistant-root'));
      await push('local-db:messages:deleted', { sessionId: 'canonical', clientId: 'user-root', clientIds: ['user-root'] });
      await settle();
      expect(topicTitles()).toEqual(['Newer topic']);
    });
  });

  it('picks up a withdrawal that arrives while the topic is being read for the first time', async () => {
    const slow = Promise.withResolvers<unknown[]>();
    const details = readSessions;
    readSessions = () => slow.promise;
    setTopics(projection('older', 'user-root', activity('Withdrawn reply', '05')));
    render(<RemoteBotSessionView />);
    await openList();
    await waitFor(() => expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(2));
    readSessions = details;
    setTopics(projection('older', 'user-root', activity('Earlier reply', '03')));
    await push('local-db:messages:deleted', { sessionId: 'older', clientId: 'ask', clientIds: ['ask'] });
    await act(async () => slow.resolve([sessions.older]));
    expect(await screen.findByText('Earlier reply')).toBeTruthy();
    expect(screen.queryByText('Withdrawn reply')).toBeNull();
  });

  it('uses the update time when the last message time is outside the calendar', async () => {
    setTopics(projection('older', 'user-root', { lastMessageAt: 9_000_000_000_000_000 }), projection('newer', 'assistant-root'));
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    expect(topicRows().map(({ id, time }) => [id, time])).toEqual([
      ['newer', shownTime('2026-12-02T00:00:00Z')], ['older', shownTime('2026-12-01T00:00:00Z')],
    ]);
  });

  it('keeps a topic without any usable time last and shows no time for it', async () => {
    sessions.older = topicRow('older', { title: 'Older topic', updatedAt: 'not a date' });
    sessions.dated = topicRow('dated', { title: 'Dated topic', updatedAt: 'not a date' });
    setTopics(projection('older', 'user-root', { lastMessageAt: 9_000_000_000_000_000 }), projection('newer', 'assistant-root'),
      projection('dated', 'dated-root', activity('Dated reply', '03')));
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    expect(topicRows().map(({ id, time }) => [id, time])).toEqual([
      ['dated', shownTime('2026-12-03T00:00:00Z')], ['newer', shownTime('2026-12-02T00:00:00Z')], ['older', ''],
    ]);
  });

  it('opens the original topic in the native sidebar under its session title', async () => {
    render(
      <RightSidebarHostProvider value={{ isCollapsed: () => true, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() }}>
        <RemoteBotSessionView />
      </RightSidebarHostProvider>,
    );
    await openList();
    fireEvent.click(await screen.findByText('Older topic'));
    await waitFor(() => expect(h.openTab).toHaveBeenCalledExactlyOnceWith({
      botId: 'writer', sidebarSessionId: 'canonical', rootSessionId: 'canonical', rootClientId: 'user-root',
      threadSessionId: 'older', title: 'Older topic', deviceId: 'home', deviceName: 'Home', botName: 'Writer', animate: false,
    }));
    await waitFor(() => expect(document.querySelector('aside')).toBeNull());
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
  });

  it('reads the details of a long list in batches and opens its first topic under the name it just read', async () => {
    const ids = Array.from({ length: 70 }, (_, index) => `topic-${index}`);
    setTopics(...ids.map(id => projection(id)));
    sessions = Object.fromEntries(ids.map(id => [id, topicRow(id, { title: id })]));
    const batches = () => invokeCalls('local-db:sessions:get-many').map(([device, , args]) => [device, (args as [string[]])[0]]);
    const round = [ids.slice(0, 32), ids.slice(32, 64), ids.slice(64)].map(batch => ['home', batch]);
    render(<RemoteBotSessionView />);
    await waitFor(() => expect(batches()).toEqual(round));
    await openList();
    await screen.findByText('topic-69');
    expect(topicTitles()).toHaveLength(70);
    await act(async () => {});
    expect(batches()).toEqual([...round, ...round]);
    const invoke = h.invoke.getMockImplementation()!;
    const topicReads = () => invokeCalls('local-db:sessions:get', 'home').filter(call => call[2][0] === 'topic-0');
    h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
      if (channel !== 'local-db:sessions:get' || args[0] !== 'topic-0') return invoke(device, channel, args);
      if (topicReads().length > 1) throw new Error('[DEVICE_LINK_TIMEOUT] slow');
      return sessions['topic-0'];
    });
    fireEvent.click(screen.getByText('topic-0'));
    await waitFor(() => expect(document.querySelector('[data-thread-session="topic-0"]')).not.toBeNull(), { timeout: 5000 });
    await act(async () => {});
    expect(document.querySelector('aside h2')?.textContent).toBe('topic-0');
    expect(topicReads()).toHaveLength(1);
  });

  it.each(['profile', 'details'])('shows loading, then a retry when the %s cannot be read, then the topics', async (failing) => {
    const first = Promise.withResolvers<never>();
    render(<RemoteBotSessionView />);
    const entry = await findEntry();
    const profile = h.profilesByDevice.home;
    const details = readSessions;
    if (failing === 'profile') h.profilesByDevice.home = () => first.promise;
    else readSessions = () => first.promise;
    fireEvent.click(entry);
    expect(await screen.findByText(loadingText)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
    await act(async () => first.reject(new Error('[DEVICE_LINK_TIMEOUT] slow')));
    expect(await screen.findByText('bots.dmThread.openFailed')).toBeTruthy();
    expect(screen.queryByText(emptyText)).toBeNull();
    h.profilesByDevice.home = profile;
    readSessions = details;
    fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
    expect(screen.getByText(loadingText)).toBeTruthy();
    expect(await screen.findByText('Newer topic')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
  });

  it('says so when the companion has no topics', async () => {
    setTopics();
    render(<RemoteBotSessionView />);
    await openList();
    expect(await screen.findByText(emptyText)).toBeTruthy();
    expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(0);
  });

  it('follows titles and removals pushed by the companion computer and keeps the rows when a refresh fails', async () => {
    sessions.older = topicRow('older', { title: '' });
    render(<RemoteBotSessionView />);
    await openList();
    await waitFor(() => expect(topicTitles()).toEqual(['Newer topic', 'bots.groupChat.server.topic']));
    await withClock(async (settle) => {
      sessions.older = topicRow('older', { title: 'Renamed topic' });
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'Renamed topic' } });
      await settle();
      expect(topicTitles()).toEqual(['Newer topic', 'Renamed topic']);
      const before = reads();
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { contextTokens: 5 } });
      await push('local-db:sessions:patched', { sessionId: 'unrelated', patch: { title: 'x' } });
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'x' } }, 'other');
      await push('local-db:messages:created', { sessionId: 'unrelated' });
      await settle();
      expect(reads()).toEqual(before);
      const details = readSessions;
      readSessions = () => { throw new Error('[DEVICE_LINK_TIMEOUT] slow'); };
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'x' } });
      await settle();
      expect(topicTitles()).toEqual(['Newer topic', 'x']);
      readSessions = details;
      sessions.newer = topicRow('newer', { status: 'archived' });
      await push('local-db:sessions:patched', { sessionId: 'newer', patch: { status: 'archived' } });
      await settle();
      expect(topicTitles()).toEqual(['Renamed topic']);
    });
  });

  it('shows a topic started on the companion computer and follows its replies while the list stays open', async () => {
    setTopics();
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText(emptyText);
    await withClock(async (settle) => {
      setTopics(projection('older', 'user-root'), projection('newer', 'assistant-root'));
      await push('local-db:sessions:created', { sessionId: 'older' });
      await push('local-db:sessions:created', { sessionId: 'newer', source: 'bot' });
      const before = reads();
      await settle();
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
      expect(reads()).toEqual([before[0]! + 1, before[1]! + 1]);
      sessions.older = topicRow('older', { title: 'Older topic', updatedAt: '2026-12-03T00:00:00Z' });
      await push('local-db:messages:created', { sessionId: 'older', message: { clientId: 'reply' } });
      await settle();
      expect(topicTitles()).toEqual(['Older topic', 'Newer topic']);
    });
  });

  it('reads nothing for an unrelated task and only the topic names when a notice does not say what was created', async () => {
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    await withClock(async (settle) => {
      const before = reads();
      await push('local-db:sessions:created', { id: 'task', source: 'user' });
      await push('local-db:sessions:created', { sessionId: 'elsewhere' }, 'other');
      await settle();
      expect(reads()).toEqual(before);
      await push('local-db:sessions:created', { sessionId: 'task-1' });
      await push('local-db:sessions:created', { sessionId: 'task-2' });
      await settle();
      expect(reads()).toEqual([before[0]! + 1, before[1]]);
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
    });
  });

  it('reads once per opening and once per burst of notices, and never on a timer', async () => {
    render(<RemoteBotSessionView />);
    const entry = await screen.findByRole('button', { name: 'topic-list' });
    await waitFor(() => expect(reads()).toEqual([1, 1]));
    await withClock(async (settle) => {
      fireEvent.click(entry);
      await settle();
      expect(reads()).toEqual([2, 2]);
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(reads()).toEqual([2, 2]);
      await push('local-db:messages:created', { sessionId: 'older' });
      await push('local-db:messages:created', { sessionId: 'older' });
      await settle();
      expect(reads()).toEqual([3, 3]);
      fireEvent.click(entry);
      await push('local-db:messages:created', { sessionId: 'older' });
      await push('local-db:sessions:created', { sessionId: 'another' });
      await settle();
      expect(reads()).toEqual([3, 3]);
    });
  });

  it('does not read while the window is hidden and catches up once when it is shown again', async () => {
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    await withClock(async (settle) => {
      const before = reads();
      await showWindow('hidden');
      sessions.older = topicRow('older', { title: 'Changed while hidden' });
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { status: 'active' } });
      await push('local-db:sessions:created', { sessionId: 'another' });
      await settle();
      expect(reads()).toEqual(before);
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'x' } });
      await settle();
      expect(reads()).toEqual(before);
      expect(topicTitles()).toEqual(['Newer topic', 'x']);
      await showWindow('visible');
      act(() => { window.dispatchEvent(new Event('focus')); });
      await settle();
      expect(topicTitles()).toEqual(['Newer topic', 'Changed while hidden']);
      expect(reads()).toEqual([before[0]! + 1, before[1]! + 1]);
    });
  });

  it.each([
    ['a new title', 'local-db:sessions:patched', { sessionId: 'older', patch: { title: 'Latest' } }],
    ['a new message', 'local-db:messages:created', { sessionId: 'older', message: { clientId: 'reply' } }],
  ])('recovers on %s after the catch-up read of a shown window failed', async (_label, channel, payload) => {
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    await withClock(async (settle) => {
      await showWindow('hidden');
      const details = readSessions;
      readSessions = () => { throw new Error('[DEVICE_LINK_TIMEOUT] slow'); };
      const [before] = reads();
      await showWindow('visible');
      await settle();
      expect(reads()[0]).toBe(before! + 1);
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
      readSessions = details;
      sessions.older = topicRow('older', { title: 'Latest', updatedAt: '2026-12-03T00:00:00Z' });
      await push(channel, payload);
      await settle();
      expect(topicTitles()).toEqual(['Latest', 'Newer topic']);
    });
  });

  it('forgets the earlier topics when closed so a reopened list recovers from a failed first read', async () => {
    render(<RemoteBotSessionView />);
    const entry = await findEntry();
    fireEvent.click(entry);
    await screen.findByText('Older topic');
    fireEvent.click(entry);
    const details = readSessions;
    readSessions = () => { throw new Error('[DEVICE_LINK_TIMEOUT] slow'); };
    fireEvent.click(entry);
    expect(await screen.findByText('bots.dmThread.openFailed')).toBeTruthy();
    readSessions = details;
    await push('local-db:sessions:created', { sessionId: 'another' });
    await waitFor(() => expect(topicTitles()).toEqual(['Newer topic', 'Older topic']));
  });

  it('joins notices that arrive during a read into one more read and ends on the latest titles', async () => {
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    await withClock(async (settle) => {
      const [, before] = reads();
      const slow = Promise.withResolvers<unknown[]>();
      const details = readSessions;
      readSessions = () => slow.promise;
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'First' } });
      await settle();
      readSessions = details;
      sessions.older = topicRow('older', { title: 'Latest' });
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'Second' } });
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'Latest' } });
      await act(async () => slow.resolve([topicRow('older', { title: 'First' })]));
      await settle();
      expect(topicTitles()).toEqual(['Newer topic', 'Latest']);
      expect(reads()[1]).toBe(before! + 2);
    });
  });

  it('picks up a title that changed while the topic was being read for the first time', async () => {
    const slow = Promise.withResolvers<unknown[]>();
    const details = readSessions;
    readSessions = () => slow.promise;
    render(<RemoteBotSessionView />);
    await openList();
    await waitFor(() => expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(2));
    readSessions = details;
    const outdated = Object.values(sessions);
    sessions.older = topicRow('older', { title: 'Named meanwhile' });
    await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'Named meanwhile' } });
    await act(async () => slow.resolve(outdated));
    expect(await screen.findByText('Named meanwhile')).toBeTruthy();
  });

  it.each(['list', 'device', 'companion', 'account'])('sends no further batches once the %s is left', async (left) => {
    const ids = Array.from({ length: SESSION_READ_BATCH_LIMIT + 1 }, (_, index) => `topic-${index}`);
    setTopics(...ids.map(id => projection(id)));
    const gate = Promise.withResolvers<unknown[]>();
    readSessions = () => gate.promise;
    const view = render(<RemoteBotSessionView />);
    const entry = await findEntry();
    fireEvent.click(entry);
    await waitFor(() => expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(2));
    h.profilesByDevice = {
      home: left === 'companion' ? { ...supportedProfile('home'), id: 'editor' } : h.profilesByDevice.home,
      other: supportedProfile('other'),
    };
    if (left === 'list') fireEvent.click(entry);
    if (left === 'device') h.deviceId = 'other';
    if (left === 'companion') h.botId = 'editor';
    if (left === 'account') act(() => setDataOwnerGeneration('next-owner'));
    view.rerender(<RemoteBotSessionView />);
    await act(async () => gate.resolve(ids.slice(0, SESSION_READ_BATCH_LIMIT).map(id => topicRow(id))));
    await findEntry();
    await waitFor(() => expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(left === 'list' || left === 'account' ? 4 : 2));
    await act(async () => {});
    expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(left === 'list' || left === 'account' ? 4 : 2);
  });

  describe.each([['beside the chat', false], ['in the native sidebar', true]] as const)('opening a listed topic %s', (_label, native) => {
    const mount = async () => {
      render(native ? nativeHost(<RemoteBotSessionView />) : <RemoteBotSessionView />);
      await openList();
      return screen.findByRole('button', { name: /Older topic/ }, { timeout: 5000 });
    };
    const failOnce = (error: Error) => {
      const invoke = h.invoke.getMockImplementation()!;
      let failed = false;
      h.invoke.mockImplementation((device: string, channel: string, args: unknown[]) => {
        if (channel !== 'local-db:sessions:get' || args[0] !== 'older' || failed) return invoke(device, channel, args);
        failed = true;
        return Promise.reject(error);
      });
    };
    const opened = () => native ? h.openTab.mock.calls.length : document.querySelectorAll('[data-thread-session]').length;

    it.each(['archived', 'deleted'])('drops an %s topic instead of opening or creating one', async (gone) => {
      const row = await mount();
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
        if (channel !== 'local-db:sessions:get' || args[0] !== 'older') return invoke(device, channel, args);
        if (gone === 'deleted') throw new Error('[NOT_FOUND] Session does not exist');
        return { ...threadSession('older'), status: 'archived' };
      });
      setTopics(projection('newer', 'assistant-root'));
      fireEvent.click(row);
      await waitFor(() => expect(topicTitles()).toEqual(['Newer topic']), { timeout: 5000 });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(opened()).toBe(0);
      expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    });

    it('keeps the list through a temporary failure and retries the same topic', async () => {
      const row = await mount();
      failOnce(new Error('[DEVICE_LINK_TIMEOUT] slow'));
      fireEvent.click(row);
      expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toBeTruthy();
      expect(screen.getByText('bots.dmThread.openFailed')).toBeTruthy();
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
      expect(opened()).toBe(0);
      fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
      await waitFor(() => expect(opened()).toBe(1), { timeout: 5000 });
      expect(invokeCalls('local-db:sessions:get', 'home').filter(call => call[2][0] !== 'canonical').map(call => call[2][0]))
        .toEqual(['older', 'older']);
      if (native) expect(h.openTab).toHaveBeenCalledWith(expect.objectContaining({ threadSessionId: 'older', rootClientId: 'user-root' }));
      else expect(document.querySelector('[data-thread-session="older"]')).not.toBeNull();
      expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    });

    it('checks once for repeated presses and opens nothing after the list is closed', async () => {
      const row = await mount();
      const slow = Promise.withResolvers<unknown>();
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation((device: string, channel: string, args: unknown[]) =>
        channel === 'local-db:sessions:get' && args[0] === 'older' ? slow.promise : invoke(device, channel, args));
      fireEvent.click(row);
      fireEvent.click(row);
      expect(row.getAttribute('aria-busy')).toBe('true');
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
      expect(invokeCalls('local-db:sessions:get', 'home').filter(call => call[2][0] === 'older')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
      await act(async () => slow.resolve(threadSession('older')));
      expect(opened()).toBe(0);
      expect(document.querySelector('aside')).toBeNull();
    });

    it('opens only the topic pressed last', async () => {
      const row = await mount();
      const slow = Promise.withResolvers<unknown>();
      const next = Promise.withResolvers<unknown>();
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation((device: string, channel: string, args: unknown[]) =>
        channel !== 'local-db:sessions:get' || !['older', 'newer'].includes(args[0] as string) ? invoke(device, channel, args)
          : args[0] === 'older' ? slow.promise : next.promise);
      fireEvent.click(row);
      fireEvent.click(screen.getByRole('button', { name: /Newer topic/ }));
      await act(async () => slow.resolve(threadSession('older')));
      expect(opened()).toBe(0);
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
      await act(async () => next.resolve(threadSession('newer')));
      await waitFor(() => expect(opened()).toBe(1), { timeout: 5000 });
      if (native) expect(h.openTab).toHaveBeenCalledWith(expect.objectContaining({ threadSessionId: 'newer' }));
      else expect(document.querySelector('[data-thread-session="newer"]')).not.toBeNull();
    });
  });

  it('keeps a topic pressed in the chat from appearing once the list is opened', async () => {
    render(nativeHost(<RemoteBotSessionView />));
    const entry = await findEntry();
    const message = screen.getByRole('button', { name: 'user-start-topic' });
    await act(async () => {
      message.click();
      entry.click();
      await vi.dynamicImportSettled();
    });
    await screen.findByText('Older topic');
    expect(h.openTab).not.toHaveBeenCalled();
    expect(document.querySelectorAll('aside')).toHaveLength(1);
  });

  it('retires an earlier sidebar request when a topic opens beside the chat', async () => {
    render(<RemoteBotSessionView />);
    const message = await screen.findByRole('button', { name: 'user-start-topic' });
    const isCurrent = beginDmThreadOpen('canonical');
    fireEvent.click(message);
    expect(isCurrent()).toBe(false);
  });

  describe('a listed topic that is still being checked', () => {
    const pressSlowly = async () => {
      render(nativeHost(<RemoteBotSessionView />));
      await openList();
      const row = await screen.findByRole('button', { name: /Older topic/ }, { timeout: 5000 });
      const slow = Promise.withResolvers<unknown>();
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation((device: string, channel: string, args: unknown[]) =>
        channel === 'local-db:sessions:get' && args[0] === 'older' ? slow.promise : invoke(device, channel, args));
      fireEvent.click(row);
      return { row, slow };
    };

    it('gives way to a topic pressed in the chat', async () => {
      const { slow } = await pressSlowly();
      await act(async () => {
        screen.getByRole('button', { name: 'assistant-start-topic' }).click();
        await vi.dynamicImportSettled();
      });
      await act(async () => slow.resolve(threadSession('older')));
      expect(h.openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rootClientId: 'assistant-root' }));
    });

    it('cancels nothing that was started after it', async () => {
      await pressSlowly();
      const isCurrent = beginDmThreadOpen('canonical');
      fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
      expect(isCurrent()).toBe(true);
    });

    it.each(['answered', 'failed'])('can be pressed again after something else took over and its check %s', async (outcome) => {
      const { row, slow } = await pressSlowly();
      act(() => supersedeDmThreadOpen());
      await act(async () => outcome === 'answered' ? slow.resolve(threadSession('older')) : slow.reject(new Error('[DEVICE_LINK_TIMEOUT] slow')));
      expect(h.openTab).not.toHaveBeenCalled();
      expect(row.getAttribute('aria-busy')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) =>
        channel === 'local-db:sessions:get' && args[0] === 'older' ? threadSession('older') : invoke(device, channel, args));
      fireEvent.click(row);
      await waitFor(() => expect(h.openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadSessionId: 'older' })));
    });

    it('stays the current request while its tab opens and the list closes', async () => {
      const { slow } = await pressSlowly();
      let isCurrent = () => false;
      h.openTab.mockImplementationOnce(() => {
        isCurrent = beginDmThreadOpen('canonical', 'older');
        return Promise.resolve('remote-tab');
      });
      await act(async () => slow.resolve(threadSession('older')));
      await waitFor(() => expect(document.querySelector('aside')).toBeNull());
      expect(h.openTab).toHaveBeenCalledOnce();
      expect(isCurrent()).toBe(true);
    });
  });

  it('keeps the newest result when the list is reopened before an earlier read returns', async () => {
    render(<RemoteBotSessionView />);
    const entry = await findEntry();
    const slow = Promise.withResolvers<unknown[]>();
    const details = readSessions;
    readSessions = () => slow.promise;
    fireEvent.click(entry);
    await waitFor(() => expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(2));
    fireEvent.click(entry);
    readSessions = details;
    fireEvent.click(entry);
    await screen.findByText('Newer topic');
    await act(async () => slow.resolve([topicRow('older', { title: 'Outdated' })]));
    expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
  });

  it.each(['device', 'companion', 'account'])('ignores a late list after the %s changes and asks the old computer for nothing more', async (change) => {
    const view = render(<RemoteBotSessionView />);
    const entry = await findEntry();
    const late = Promise.withResolvers<unknown>();
    const profile = h.profilesByDevice.home;
    h.profilesByDevice.home = () => late.promise;
    fireEvent.click(entry);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(2));
    h.profilesByDevice = {
      home: change === 'companion' ? { ...supportedProfile('home'), id: 'editor' } : supportedProfile('home'),
      other: supportedProfile('other'),
    };
    if (change === 'device') h.deviceId = 'other';
    if (change === 'companion') h.botId = 'editor';
    if (change === 'account') act(() => setDataOwnerGeneration('next-owner'));
    view.rerender(<RemoteBotSessionView />);
    await screen.findByRole('button', { name: 'topic-list' });
    await act(async () => late.resolve(profile));
    expect(document.querySelector('aside')).toBeNull();
    expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(1);
    await openList();
    expect(await screen.findByText(emptyText)).toBeTruthy();
  });

  describe('renaming a listed topic', () => {
    let save: (id: string, title: string) => Promise<unknown>;
    const writes = () => invokeCalls('local-db:sessions:patch-meta').map(([device, , args]) => [device, ...args as unknown[]]);
    const nameOnOwner = async (id: string, title: string) => {
      sessions[id] = { ...sessions[id] as object, title };
      notice('local-db:sessions:patched', { sessionId: id, patch: { title } });
      return sessions[id];
    };
    const openEditor = (title: string) => openEditorFor(screen.getByText(title));
    const openEditorFor = async (target: Element) => {
      fireEvent.contextMenu(target, { clientX: 20, clientY: 20 });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' }));
      await screen.findByRole('textbox');
    };
    const submit = (title: string) => act(async () => {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: title } });
      fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
    });
    function OpenTab() {
      const Title = getTabKind('dm-thread')!.TabPillTitle;
      return <span data-testid="tab"><Title sessionId="canonical" active={false} t={h.t as never} state={{
        botId: 'writer', rootSessionId: 'canonical', rootClientId: 'user-root', threadSessionId: 'older', title: 'Plan the launch', deviceId: 'home',
      }} /></span>;
    }
    const tabTitle = () => screen.getByTestId('tab').textContent;
    const openWithTab = async () => {
      render(<><OpenTab />{nativeHost(<RemoteBotSessionView />)}</>);
      await openList();
      await screen.findAllByText('Older topic');
      await waitFor(() => expect(tabTitle()).toBe('Older topic'));
    };
    const row = () => document.querySelector('[data-topic-session="older"] > span:first-child > span:first-child')!;

    beforeEach(() => {
      vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
      save = nameOnOwner;
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
        if (channel === 'local-db:sessions:patch-meta') return save(args[0] as string, (args[1] as { title: string }).title);
        if (channel === 'local-db:sessions:get' && sessions[args[0] as string]) return sessions[args[0] as string];
        return invoke(device, channel, args);
      });
    });

    it('writes once on the owning computer, reads the list once more and never shows the old name again', async () => {
      await openWithTab();
      fireEvent.contextMenu(row(), { clientX: 20, clientY: 20 });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' }));
      await screen.findByRole('textbox');
      const release = Promise.withResolvers<void>();
      save = async (id, title) => { await release.promise; return nameOnOwner(id, title); };
      await withClock(async (settle) => {
        const before = reads();
        const topicReads = invokeCalls('local-db:sessions:get').length;
        await submit('  Launch plan ');
        const shown = new Set<string | null>();
        const observer = new MutationObserver(() => shown.add(row().textContent));
        observer.observe(document.body, { childList: true, characterData: true, subtree: true });
        expect([topicTitles(), tabTitle()]).toEqual([['Newer topic', 'Launch plan'], 'Launch plan']);
        await act(async () => release.resolve());
        await settle();
        await settle();
        observer.disconnect();
        expect([topicTitles(), tabTitle()]).toEqual([['Newer topic', 'Launch plan'], 'Launch plan']);
        expect([...shown].filter(title => title !== 'Launch plan')).toEqual([]);
        expect(writes()).toEqual([['home', 'older', { title: 'Launch plan' }, { titleRepeatsInput: false }]]);
        expect(reads()).toEqual([before[0]! + 1, before[1]! + 1]);
        expect(invokeCalls('local-db:sessions:get')).toHaveLength(topicReads);
      });
      fireEvent.click(row());
      await waitFor(() => expect(h.openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadSessionId: 'older', title: 'Launch plan', deviceId: 'home' })));
    });

    it('goes back to the previous name and says so when the owning computer refuses', async () => {
      const failed = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      await openEditor('Older topic');
      const before = reads();
      const answer = Promise.withResolvers<unknown>();
      save = () => answer.promise;
      await submit('Refused');
      expect(topicTitles()).toEqual(['Newer topic', 'Refused']);
      await act(async () => answer.reject(new Error('[DEVICE_OFFLINE] gone')));
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
      expect(failed).toHaveBeenCalledExactlyOnceWith('ccAgent.sidebar.renameFailed');
      expect(reads()).toEqual(before);
    });

    it('cannot be started while the owning computer is disconnected', async () => {
      remoteProjectsStore.addSessionDetail('home', topicRow('older') as unknown as Session);
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      act(() => remoteProjectsStore.markDeviceDisconnected('home'));
      fireEvent.contextMenu(screen.getByText('Older topic'), { clientX: 20, clientY: 20 });
      const item = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' });
      expect(item.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(item);
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(writes()).toEqual([]);
    });

    it.each(['the notice', 'only the answer'])('keeps the new name when an earlier list arrives after %s', async (confirmation) => {
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      await openEditor('Older topic');
      if (confirmation === 'only the answer') save = async (id, title) => { sessions[id] = topicRow(id, { title }); return sessions[id]; };
      await withClock(async (settle) => {
        const earlier = Promise.withResolvers<unknown[]>();
        const details = readSessions;
        readSessions = () => earlier.promise;
        await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'Named on the owner' } });
        await settle();
        readSessions = details;
        await submit('Launch plan');
        await act(async () => earlier.resolve([topicRow('older', { title: 'Named on the owner' }), sessions.newer]));
        expect(topicTitles()).toContain('Launch plan');
        await settle();
        expect(topicTitles()).toContain('Launch plan');
      });
    });

    it('keeps a new name that had to be read back when an earlier list arrives afterwards', async () => {
      await openWithTab();
      await openEditorFor(row());
      const listed = Promise.withResolvers<unknown[]>();
      const opened = Promise.withResolvers<unknown>();
      const saved = Promise.withResolvers<void>();
      const invoke = h.invoke.getMockImplementation()!;
      const topicReads = () => invokeCalls('local-db:sessions:get').filter(call => call[2][0] === 'older').length;
      const [listReads, titleReads] = [reads(), topicReads()];
      const names = () => [topicTitles(), tabTitle()];
      h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) =>
        channel === 'local-db:sessions:get' && args[0] === 'older' && topicReads() === titleReads + 1 ? opened.promise : invoke(device, channel, args));
      readSessions = () => listed.promise;
      save = async (id, title) => { await saved.promise; sessions[id] = topicRow(id, { title }); return sessions[id]; };
      const earlier = [sessions.older, sessions.newer];
      await withClock(async (settle) => {
        await push('local-db:messages:created', { sessionId: 'older' });
        await settle();
        act(() => h.relayStatus?.({ status: 'online' }));
        expect([reads(), topicReads()]).toEqual([[listReads[0]! + 1, listReads[1]! + 1], titleReads + 1]);
        await submit('Launch plan');
        await act(async () => opened.resolve(earlier[0]));
        await act(async () => saved.resolve());
        expect(topicReads()).toBe(titleReads + 2);
        expect(names()).toEqual([['Newer topic', 'Launch plan'], 'Launch plan']);
        await act(async () => listed.resolve(earlier));
        await settle();
        expect(names()).toEqual([['Newer topic', 'Launch plan'], 'Launch plan']);
        expect(reads()).toEqual([listReads[0]! + 1, listReads[1]! + 2]);
      });
    });

    it.each(['the list', 'a message'])('takes the name read when a topic is opened from %s, even when no notice of the rename arrived', async (from) => {
      const topicReads = () => invokeCalls('local-db:sessions:get').filter(call => call[2][0] === 'older').length;
      if (from === 'the list') await openWithTab();
      else {
        h.threadsByDevice.home = [{ rootClientId: 'user-root', rootSessionId: 'canonical', sessionId: 'older', replyCount: 1, lastReplyAt: 10, lastAssistantAt: 10, createdAt: 1 }];
        render(<><OpenTab /><RemoteBotSessionView /></>);
        await waitFor(() => expect(tabTitle()).toBe('Older topic'));
      }
      const before = topicReads();
      sessions.older = topicRow('older', { title: 'Renamed meanwhile' });
      fireEvent.click(from === 'the list' ? row() : await screen.findByRole('button', { name: 'user-open-topic:1' }));
      if (from === 'the list') {
        await waitFor(() => expect(h.openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadSessionId: 'older', deviceId: 'home' })));
      } else {
        await waitFor(() => expect(document.querySelector('[data-thread-session="older"]')).not.toBeNull(), { timeout: 5000 });
        expect(document.querySelector('aside h2')?.textContent).toBe('Renamed meanwhile');
      }
      expect(tabTitle()).toBe('Renamed meanwhile');
      expect(topicReads()).toBe(before + 1);
      await showWindow('hidden');
      await showWindow('visible');
      expect(topicReads()).toBe(before + 2);
    });

    it('opens a topic pressed while its new name is still being saved under that name', async () => {
      await openWithTab();
      const release = Promise.withResolvers<void>();
      save = async (id, title) => { await release.promise; return nameOnOwner(id, title); };
      fireEvent.contextMenu(row(), { clientX: 20, clientY: 20 });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' }));
      await screen.findByRole('textbox');
      await submit('Launch plan');
      fireEvent.click(row());
      await waitFor(() => expect(h.openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadSessionId: 'older', deviceId: 'home' })));
      expect(tabTitle()).toBe('Launch plan');
      await act(async () => release.resolve());
      expect(tabTitle()).toBe('Launch plan');
      expect(writes()).toHaveLength(1);
    });
  });

  describe('losing and regaining the connection', () => {
    const connect = async (view: ReturnType<typeof render>, online: boolean) => {
      h.online = online;
      view.rerender(<RemoteBotSessionView />);
      await act(async () => {});
    };

    it('hides the open list without reading and brings it back with the topics started meanwhile', async () => {
      const view = render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      await withClock(async (settle) => {
        const before = reads();
        await connect(view, false);
        expect(screen.queryByRole('button', { name: 'topic-list' })).toBeNull();
        expect(document.querySelector('aside')).toBeNull();
        sessions.older = topicRow('older', { title: 'Changed while away', updatedAt: '2026-12-01T00:00:00Z' });
        sessions.started = topicRow('started', { title: 'Started while away', updatedAt: '2026-12-03T00:00:00Z' });
        setTopics(projection('older', 'user-root'), projection('newer', 'assistant-root'), projection('started', 'started-root'));
        await push('local-db:sessions:created', { sessionId: 'started', source: 'bot' });
        await settle();
        expect(reads()).toEqual(before);
        const verified = Promise.withResolvers<void>();
        const invoke = h.invoke.getMockImplementation()!;
        h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
          if (channel === 'maker:remote-resources:get') await verified.promise;
          return invoke(device, channel, args);
        });
        const listReads = () => invokeCalls('local-db:bots:dm-thread:list').length;
        const beforeListReads = listReads();
        await connect(view, true);
        await settle();
        expect(document.querySelector('aside')).toBeNull();
        expect([reads()[1], listReads()]).toEqual([before[1], beforeListReads]);
        await act(async () => verified.resolve());
        await settle();
        expect(topicTitles()).toEqual(['Started while away', 'Newer topic', 'Changed while away']);
        expect(document.querySelectorAll('aside')).toHaveLength(1);
        expect(reads()).toEqual([before[0]! + 3, before[1]! + 1]);
        expect(listReads()).toBe(beforeListReads + 1);
        fireEvent.click(screen.getByRole('button', { name: 'topic-list' }));
        expect(document.querySelector('aside')).toBeNull();
      });
    });

    it('keeps a closed list closed', async () => {
      const view = render(<RemoteBotSessionView />);
      const entry = await findEntry();
      fireEvent.click(entry);
      await screen.findByText('Older topic');
      fireEvent.click(entry);
      await connect(view, false);
      await connect(view, true);
      await findEntry();
      expect(document.querySelector('aside')).toBeNull();
      await waitFor(() => expect(invokeCalls('local-db:sessions:get-many')).toHaveLength(3));
    });

    it.each(['answered', 'failed'])('forgets a topic that was being opened when its check is %s after reconnecting', async (outcome) => {
      const view = render(<RemoteBotSessionView />);
      await openList();
      const row = await screen.findByRole('button', { name: /Older topic/ }, { timeout: 5000 });
      const slow = Promise.withResolvers<unknown>();
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation((device: string, channel: string, args: unknown[]) =>
        channel === 'local-db:sessions:get' && args[0] === 'older' ? slow.promise : invoke(device, channel, args));
      fireEvent.click(row);
      expect(row.getAttribute('aria-busy')).toBe('true');
      await connect(view, false);
      await connect(view, true);
      expect((await screen.findByRole('button', { name: /Older topic/ })).getAttribute('aria-busy')).toBeNull();
      await act(async () => outcome === 'answered' ? slow.resolve(threadSession('older')) : slow.reject(new Error('[DEVICE_LINK_TIMEOUT] slow')));
      expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
      expect(document.querySelector('[data-thread-session]')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('drops the notice about a topic that could not be opened', async () => {
      const view = render(<RemoteBotSessionView />);
      await openList();
      const row = await screen.findByRole('button', { name: /Older topic/ }, { timeout: 5000 });
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation((device: string, channel: string, args: unknown[]) =>
        channel === 'local-db:sessions:get' && args[0] === 'older' ? Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] slow')) : invoke(device, channel, args));
      fireEvent.click(row);
      await screen.findByRole('alert');
      await connect(view, false);
      await connect(view, true);
      await screen.findByText('Older topic');
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  it.each([
    ['capability disabled', { ...supportedProfile('home'), dmThreadsSupported: false }],
    ['legacy device without channel', new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely')],
  ] as const)('offers no list on an older computer: %s', async (_label, profile) => {
    h.profilesByDevice = { home: profile };
    render(<RemoteBotSessionView />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));
    await act(async () => {});
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'topic-list' })).toBeNull();
  });

  describe('pinned topics beside the companion name', () => {
    const pinnedTitles = () => screen.queryAllByTestId('bot-pinned-topic').map((pill) => pill.textContent);
    const pinnedAt = (day: string) => `2026-12-${day}T00:00:00.000Z`;
    const pin = (id: string, value: string | null) => {
      sessions[id] = { ...sessions[id] as object, pinnedAt: value };
    };
    const writes = () => invokeCalls('local-db:sessions:patch-meta').map(([device, , args]) => [device, ...args as unknown[]]);
    const answerWrites = (answer: (id: string, patch: { pinnedAt: string | null }) => unknown) => {
      const invoke = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) =>
        channel === 'local-db:sessions:patch-meta'
          ? answer(args[0] as string, args[1] as { pinnedAt: string | null }) : invoke(device, channel, args));
    };
    const unpin = async (title: string) => {
      fireEvent.contextMenu(screen.getByRole('button', { name: title }), { clientX: 20, clientY: 20 });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.unpin' }));
    };

    it('shows them with one batched read, the latest pin first, without opening the list', async () => {
      pin('older', pinnedAt('05'));
      pin('newer', pinnedAt('04'));
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(pinnedTitles()).toEqual(['Older topic', 'Newer topic']));
      expect(reads()).toEqual([1, 1]);
      await push('local-db:messages:created', { sessionId: 'newer', message: { clientId: 'reply' } });
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'Renamed topic' } });
      expect(pinnedTitles()).toEqual(['Renamed topic', 'Newer topic']);
      expect(reads()).toEqual([1, 1]);
    });

    const pillUnread = () => screen.queryAllByTestId('bot-pinned-topic')
      .map((pill) => [pill.getAttribute('data-pinned-topic'), pill.querySelector('[data-pinned-topic-unread]') !== null]);
    const unreadOf = (older: number, newer: number) => setTopics(
      projection('older', 'user-root', { unreadCount: older }), projection('newer', 'assistant-root', { unreadCount: newer }));

    it('follows unread on the owning computer without moving a pin or reading the topics again', async () => {
      pin('older', pinnedAt('05'));
      pin('newer', pinnedAt('04'));
      unreadOf(0, 2);
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(pillUnread()).toEqual([['older', false], ['newer', true]]));
      await withClock(async (settle) => {
        const before = reads();
        unreadOf(1, 0);
        await countsChanged('topic-message', 'editor');
        await countsChanged('topic-message', 'writer', 'other');
        await settle();
        expect(reads()).toEqual(before);
        await countsChanged('topic-message');
        await countsChanged('topic-message');
        await countsChanged('read-position');
        await settle();
        expect(pillUnread()).toEqual([['older', true], ['newer', false]]);
        expect(reads()).toEqual([before[0]! + 1, before[1]!]);
      });
    });

    it('clears the pinned dot after a read on another computer without opening the list or moving pins', async () => {
      setRoster(writer(2));
      pin('older', pinnedAt('05'));
      pin('newer', pinnedAt('04'));
      unreadOf(0, 2);
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(pillUnread()).toEqual([['older', false], ['newer', true]]));
      await withClock(async (settle) => {
        const before = reads();
        unreadOf(0, 0);
        setRoster(writer(0));
        await settle();
        expect(pillUnread()).toEqual([['older', false], ['newer', false]]);
        expect(reads()).toEqual([before[0]! + 1, before[1]!]);
      });
    });

    it('asks for unread once more when it changes in the middle of asking', async () => {
      pin('older', pinnedAt('05'));
      unreadOf(0, 0);
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(pillUnread()).toEqual([['older', false]]));
      await withClock(async (settle) => {
        const before = reads();
        unreadOf(1, 0);
        const first = Promise.withResolvers<unknown>();
        const outdated = h.profilesByDevice.home;
        h.profilesByDevice.home = () => first.promise;
        await countsChanged('topic-message');
        await settle();
        unreadOf(0, 0);
        await countsChanged('read-position');
        await act(async () => first.resolve(outdated));
        await settle();
        expect(pillUnread()).toEqual([['older', false]]);
        expect(reads()).toEqual([before[0]! + 2, before[1]!]);
      });
    });

    it('asks for nothing while nothing is pinned and catches up when a topic is pinned elsewhere', async () => {
      unreadOf(0, 0);
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(reads()).toEqual([1, 1]));
      await findEntry();
      await withClock(async (settle) => {
        unreadOf(3, 0);
        await countsChanged('topic-message');
        await settle();
        expect(reads()).toEqual([1, 1]);
        await push('local-db:sessions:patched', { sessionId: 'older', patch: { pinnedAt: pinnedAt('05') } });
        await settle();
        expect(pillUnread()).toEqual([['older', true]]);
        expect(reads()).toEqual([2, 1]);
      });
    });

    it('keeps the unread of the topic list after it closes, also when it changed at the last moment', async () => {
      pin('older', pinnedAt('05'));
      setRoster(writer(2));
      unreadOf(2, 0);
      render(<RemoteBotSessionView />);
      await openList();
      await waitFor(() => expect(rowUnread()).toEqual([['older', '2'], ['newer', null]]));
      expect(pillUnread()).toEqual([['older', true]]);
      await withClock(async (settle) => {
        unreadOf(0, 0);
        await countsChanged('read-position');
        fireEvent.click(screen.getByRole('button', { name: 'topic-list' }));
        await settle();
        expect(pillUnread()).toEqual([['older', false]]);
      });
    });

    it('takes no space when nothing is pinned', async () => {
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(reads()).toEqual([1, 1]));
      await findEntry();
      expect(screen.queryByTestId('bot-pinned-topics')).toBeNull();
    });

    it('opens the original topic directly and opens nothing once it has ended', async () => {
      pin('older', pinnedAt('05'));
      render(<RemoteBotSessionView />);
      const pill = await screen.findByRole('button', { name: 'Older topic' });
      fireEvent.click(pill);
      await waitFor(() => expect(document.querySelector('[data-thread-session="older"]')).not.toBeNull(), { timeout: 5000 });
      expect(screen.getByTestId('bot-pinned-topic').getAttribute('aria-current')).toBe('true');
      expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
      cleanup();
      sessions.older = topicRow('older', { status: 'archived' });
      pin('older', pinnedAt('05'));
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'topic-list' })).toBeTruthy());
      await act(async () => {});
      expect(pinnedTitles()).toEqual([]);
    });

    it('follows pins, endings and withdrawals on the owning computer only', async () => {
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(reads()).toEqual([1, 1]));
      await findEntry();
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { pinnedAt: pinnedAt('05') } }, 'other');
      expect(pinnedTitles()).toEqual([]);
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { pinnedAt: pinnedAt('05') } });
      await push('local-db:sessions:patched', { sessionId: 'newer', patch: { pinnedAt: pinnedAt('06') } });
      expect(pinnedTitles()).toEqual(['Newer topic', 'Older topic']);
      expect(reads()).toEqual([1, 1]);
      await push('local-db:sessions:patched', { sessionId: 'newer', patch: { status: 'archived' } });
      expect(pinnedTitles()).toEqual(['Older topic']);
      await push('local-db:messages:deleted', { sessionId: 'canonical', clientId: 'user-root', clientIds: ['user-root'] });
      expect(pinnedTitles()).toEqual([]);
      expect(reads()).toEqual([1, 1]);
    });

    it('finds a topic that was started and pinned elsewhere after the chat opened', async () => {
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(reads()).toEqual([1, 1]));
      await findEntry();
      sessions.started = topicRow('started', { title: 'Started elsewhere', pinnedAt: pinnedAt('07') });
      setTopics(projection('older', 'user-root'), projection('newer', 'assistant-root'), projection('started', 'started-root'));
      await push('local-db:sessions:patched', { sessionId: 'started', patch: { pinnedAt: pinnedAt('07') } });
      await waitFor(() => expect(pinnedTitles()).toEqual(['Started elsewhere']));
      expect(reads()).toEqual([2, 2]);
      expect(invokeCalls('local-db:sessions:get-many').at(-1)![2]).toEqual([['started']]);
    });

    it('checks the companion once and reads no topic again when something unrelated is pinned', async () => {
      pin('older', pinnedAt('05'));
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(pinnedTitles()).toEqual(['Older topic']));
      await withClock(async (settle) => {
        const before = reads();
        await push('local-db:sessions:patched', { sessionId: 'ordinary-task', patch: { pinnedAt: pinnedAt('06') } });
        await push('local-db:sessions:patched', { sessionId: 'topic-of-editor', patch: { pinnedAt: pinnedAt('07') } });
        await settle();
        expect(reads()).toEqual([before[0]! + 1, before[1]!]);
        expect(pinnedTitles()).toEqual(['Older topic']);
      });
    });

    const mainChat = (clearedAt: string | null, sessionId = 'canonical', deviceId = 'home') =>
      push('local-db:sessions:patched', { sessionId, patch: { clearedAt } }, deviceId);
    const bothTopics = () => setTopics(projection('older', 'user-root'), projection('newer', 'assistant-root'));

    it('lets go of its topics when the main chat is cleared on the owning computer and brings them back once restored', async () => {
      pin('older', pinnedAt('05'));
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(pinnedTitles()).toEqual(['Older topic']));
      await withClock(async (settle) => {
        const before = reads();
        setTopics();
        await mainChat(pinnedAt('08'), 'canonical', 'other');
        await mainChat(pinnedAt('08'), 'another-chat');
        await settle();
        expect(pinnedTitles()).toEqual(['Older topic']);
        expect(reads()).toEqual(before);
        await mainChat(pinnedAt('08'));
        await settle();
        expect(pinnedTitles()).toEqual([]);
        expect(reads()).toEqual([before[0]! + 1, before[1]!]);
        bothTopics();
        await mainChat(null);
        await settle();
        expect(pinnedTitles()).toEqual(['Older topic']);
        expect(reads()).toEqual([before[0]! + 2, before[1]! + 1]);
      });
    });

    it.each(['cleared', 'restored'])('does not take an answer from before the main chat was %s', async (change) => {
      pin('older', pinnedAt('05'));
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(pinnedTitles()).toEqual(['Older topic']));
      await withClock(async (settle) => {
        const earlier = Promise.withResolvers<unknown>();
        if (change === 'restored') setTopics();
        const outdated = h.profilesByDevice.home;
        h.profilesByDevice.home = () => earlier.promise;
        await countsChanged('topic-message');
        await settle();
        if (change === 'cleared') setTopics();
        else bothTopics();
        await mainChat(change === 'cleared' ? pinnedAt('08') : null);
        await act(async () => earlier.resolve(outdated));
        await settle();
        expect(pinnedTitles()).toEqual(change === 'cleared' ? [] : ['Older topic']);
      });
    });

    it('keeps an archived topic away when an earlier read still lists it', async () => {
      pin('older', pinnedAt('05'));
      const slow = Promise.withResolvers<unknown[]>();
      readSessions = () => slow.promise;
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(reads()).toEqual([1, 1]));
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { status: 'archived' } });
      await act(async () => slow.resolve([sessions.older, sessions.newer]));
      expect(pinnedTitles()).toEqual([]);
    });

    it('empties the open list with the main chat, ignores an earlier answer and shows no pin after it closes', async () => {
      pin('older', pinnedAt('05'));
      render(<RemoteBotSessionView />);
      await openList();
      await waitFor(() => expect(topicTitles()).toEqual(['Older topic', 'Newer topic']));
      await withClock(async (settle) => {
        const earlier = Promise.withResolvers<unknown>();
        const outdated = h.profilesByDevice.home;
        h.profilesByDevice.home = () => earlier.promise;
        await countsChanged('topic-message');
        await settle();
        setTopics();
        await mainChat(pinnedAt('08'));
        await act(async () => earlier.resolve(outdated));
        await settle();
        expect(topicTitles()).toEqual([]);
        expect(pinnedTitles()).toEqual([]);
        fireEvent.click(screen.getByRole('button', { name: 'topic-list' }));
        await settle();
        expect(pinnedTitles()).toEqual([]);
        fireEvent.click(screen.getByRole('button', { name: 'topic-list' }));
        await settle();
        bothTopics();
        await mainChat(null);
        await settle();
        expect(topicTitles()).toEqual(['Older topic', 'Newer topic']);
        expect(pinnedTitles()).toEqual(['Older topic']);
      });
    });

    it('reads them again when the window is shown or the connection returns', async () => {
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(reads()).toEqual([1, 1]));
      await findEntry();
      await showWindow('hidden');
      pin('older', pinnedAt('05'));
      await showWindow('visible');
      await waitFor(() => expect(pinnedTitles()).toEqual(['Older topic']));
      await withClock(async (settle) => {
        const before = reads();
        pin('older', null);
        pin('newer', pinnedAt('06'));
        act(() => h.relayStatus?.({ status: 'connecting' }));
        act(() => h.relayStatus?.({ status: 'online' }));
        await settle();
        expect(pinnedTitles()).toEqual(['Newer topic']);
        expect(reads()).toEqual([before[0]! + 1, before[1]! + 1]);
      });
    });

    const rename = (title: string) => act(() => renameDmTopic({ sessionId: 'older', deviceId: 'home', title }));

    it('pins a topic renamed in the list under its new name', async () => {
      answerWrites((id, patch) => {
        sessions[id] = { ...sessions[id] as object, ...patch };
        return sessions[id];
      });
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      const before = reads();
      await rename('Launch plan');
      await push('local-db:sessions:patched', { sessionId: 'newer', patch: { pinnedAt: pinnedAt('05') } });
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { pinnedAt: pinnedAt('06') } });
      expect(pinnedTitles()).toEqual(['Launch plan', 'Newer topic']);
      fireEvent.click(screen.getByRole('button', { name: 'topic-list' }));
      await act(async () => {});
      expect(pinnedTitles()).toEqual(['Launch plan', 'Newer topic']);
      expect(reads()).toEqual(before);
    });

    it.each(['Renamed while away', 'Older topic'])('takes the name %s given on the owning computer while disconnected', async (current) => {
      pin('older', pinnedAt('05'));
      answerWrites((id, patch) => ({ ...sessions[id] as object, ...patch }));
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(pinnedTitles()).toEqual(['Older topic']));
      await findEntry();
      await rename('Launch plan');
      expect(pinnedTitles()).toEqual(['Launch plan']);
      await withClock(async (settle) => {
        const before = reads();
        sessions.older = { ...sessions.older as object, title: current };
        act(() => h.relayStatus?.({ status: 'connecting' }));
        act(() => h.relayStatus?.({ status: 'online' }));
        await settle();
        expect(pinnedTitles()).toEqual([current]);
        expect(reads()).toEqual([before[0]! + 1, before[1]! + 1]);
      });
    });

    it('keeps a name that changed while the pinned topics were being read', async () => {
      pin('older', pinnedAt('05'));
      const slow = Promise.withResolvers<unknown[]>();
      readSessions = () => slow.promise;
      render(<RemoteBotSessionView />);
      await waitFor(() => expect(reads()).toEqual([1, 1]));
      await push('local-db:sessions:patched', { sessionId: 'older', patch: { title: 'Named meanwhile' } });
      await act(async () => slow.resolve([sessions.older, sessions.newer]));
      await waitFor(() => expect(pinnedTitles()).toEqual(['Named meanwhile']));
      expect(reads()).toEqual([1, 1]);
    });

    it('unpins on the owning computer with a single field and hides the topic at once', async () => {
      pin('older', pinnedAt('05'));
      const saved = Promise.withResolvers<unknown>();
      answerWrites(() => saved.promise);
      render(<RemoteBotSessionView />);
      await screen.findByRole('button', { name: 'Older topic' });
      await unpin('Older topic');
      expect(pinnedTitles()).toEqual([]);
      await act(async () => saved.resolve({ ...sessions.older as object, pinnedAt: null }));
      expect(pinnedTitles()).toEqual([]);
      expect(writes()).toEqual([['home', 'older', { pinnedAt: null }]]);
    });

    it('brings the topic back and says so when the owning computer refuses', async () => {
      const failed = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
      pin('older', pinnedAt('05'));
      answerWrites(() => { throw new Error('[DEVICE_OFFLINE] gone'); });
      render(<RemoteBotSessionView />);
      await screen.findByRole('button', { name: 'Older topic' });
      await unpin('Older topic');
      await waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith('ccAgent.sidebar.pinFailed'));
      expect(pinnedTitles()).toEqual(['Older topic']);
    });

    it('cannot be unpinned while the owning computer is disconnected', async () => {
      pin('older', pinnedAt('05'));
      remoteProjectsStore.addSessionDetail('home', topicRow('older') as unknown as Session);
      render(<RemoteBotSessionView />);
      await screen.findByRole('button', { name: 'Older topic' });
      act(() => remoteProjectsStore.markDeviceDisconnected('home'));
      fireEvent.contextMenu(screen.getByRole('button', { name: 'Older topic' }), { clientX: 20, clientY: 20 });
      const item = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.unpin' });
      expect(item.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(item);
      expect(writes()).toEqual([]);
    });

    it('cannot be pinned from the list while the owning computer is disconnected', async () => {
      remoteProjectsStore.addSessionDetail('home', topicRow('older') as unknown as Session);
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      const button = document.querySelector<HTMLButtonElement>('[data-topic-pin="older"]')!;
      expect(button.disabled).toBe(false);
      act(() => remoteProjectsStore.markDeviceDisconnected('home'));
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
      await push('local-db:sessions:patched', { sessionId: 'newer', patch: { pinnedAt: pinnedAt('06') } });
      expect(document.activeElement).toBe(document.body);
      expect(writes()).toEqual([]);
      expect(h.openTab).not.toHaveBeenCalled();
    });

    it('forgets the pins of the previous account', async () => {
      pin('older', pinnedAt('05'));
      const view = render(<RemoteBotSessionView />);
      await screen.findByRole('button', { name: 'Older topic' });
      pin('older', null);
      act(() => setDataOwnerGeneration('next-owner'));
      view.rerender(<RemoteBotSessionView />);
      expect(pinnedTitles()).toEqual([]);
      await findEntry();
      expect(pinnedTitles()).toEqual([]);
    });
  });

  it('withdraws the list when the other computer turns out not to answer topic calls', async () => {
    const invoke = h.invoke.getMockImplementation()!;
    const answer = Promise.withResolvers<never>();
    h.invoke.mockImplementation((device: string, channel: string, args: unknown[]) =>
      channel === 'local-db:bots:dm-thread:list' ? answer.promise : invoke(device, channel, args));
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    await act(async () => answer.reject(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely')));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'topic-list' })).toBeNull());
    expect(document.querySelector('aside')).toBeNull();
  });

  describe('unread topic replies', () => {
    const reply = (unreadCount: unknown, day: string) => ({ ...activity(`Reply ${day}`, day), unreadCount });
    const shownTopic = () => h.view.mock.calls.map(([props]) => props).filter(props => props.sessionIdProp === 'older').at(-1);
    const openOlder = async () => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const view = render(<RemoteBotSessionView />);
      await openList();
      fireEvent.click(await screen.findByText('Older topic'));
      await waitFor(() => expect(document.querySelector('[data-thread-session="older"]')).not.toBeNull(), { timeout: 5000 });
      return view;
    };

    it('shows the number of each topic, unread first, and caps long numbers', async () => {
      setRoster(writer(101));
      setTopics(projection('older', 'user-root', reply(100, '03')), projection('newer', 'assistant-root', reply(0, '04')),
        projection('oldest', 'c', reply(1, '01')));
      sessions.oldest = topicRow('oldest', { title: 'Oldest topic' });
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      expect(rowUnread()).toEqual([['older', '99+'], ['oldest', '1'], ['newer', null]]);
    });

    it.each([[-1], ['3'], [Number.NaN], [undefined]])('shows no number for a topic whose count is %j', async (unreadCount) => {
      setRoster(writer(2));
      setTopics(projection('older', 'user-root', reply(unreadCount, '03')), projection('newer', 'assistant-root', reply(2, '02')));
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      expect(rowUnread()).toEqual([['newer', '2'], ['older', null]]);
    });

    it('follows a topic read on the other computer while the list is open, reading only the counts again', async () => {
      setRoster(writer(3));
      setTopics(projection('older', 'user-root', reply(3, '03')), projection('newer', 'assistant-root', reply(0, '04')));
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      expect(rowUnread()).toEqual([['older', '3'], ['newer', null]]);
      await withClock(async (settle) => {
        const before = reads();
        setRoster(writer(3, { activityAt: 2, online: true }), writer(9, { id: 'editor' }), writer(9, { deviceId: 'other' }));
        await settle();
        expect(reads()).toEqual(before);
        setTopics(projection('older', 'user-root', reply(0, '03')), projection('newer', 'assistant-root', reply(0, '04')));
        setRoster(writer(0));
        await settle();
        expect(rowUnread()).toEqual([['newer', null], ['older', null]]);
        expect(topicTitles()).toEqual(['Newer topic', 'Older topic']);
        expect(reads()).toEqual([before[0]! + 1, before[1]!]);
      });
    });

    it('reads the counts again when two topics change but their total does not, also in the middle of a read', async () => {
      const changed = (kind: string, id = 'writer', deviceId = 'home') => push(REMOTE_RESOURCE_CHANGED_CHANNEL, {
        collectionId: 'teammates', activity: { kind }, resourceRefs: [{ collectionId: 'teammates', kind: 'bot', id }],
      }, deviceId);
      const counts = (older: number, newer: number) => supportedProfile('home', { sessions: [
        projection('older', 'user-root', reply(older, '03')), projection('newer', 'assistant-root', reply(newer, '04'))] });
      setRoster(writer(1));
      h.profilesByDevice.home = counts(1, 0);
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      expect(rowUnread()).toEqual([['older', '1'], ['newer', null]]);
      await withClock(async (settle) => {
        const before = reads();
        await changed('read-position', 'editor');
        await changed('read-position', 'writer', 'other');
        await changed('message');
        await settle();
        expect(reads()).toEqual(before);

        let finishFirst!: () => void;
        const first = new Promise<unknown>((resolve) => { finishFirst = () => resolve(counts(1, 1)); });
        h.profilesByDevice.home = () => first;
        await changed('topic-message');
        await settle();
        expect(reads()).toEqual([before[0]! + 1, before[1]!]);
        h.profilesByDevice.home = counts(0, 1);
        await changed('read-position');
        await act(async () => finishFirst());
        await settle();
        expect(rowUnread()).toEqual([['newer', '1'], ['older', null]]);
        expect(reads()).toEqual([before[0]! + 2, before[1]!]);
      });
    });

    it('shows the empty list once the last topic is gone', async () => {
      setRoster(writer(1));
      setTopics(projection('older', 'user-root', reply(1, '03')));
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Older topic');
      await withClock(async (settle) => {
        setTopics();
        setRoster(writer(0));
        await settle();
        expect(rowUnread()).toEqual([]);
        expect(screen.getByText(emptyText)).toBeTruthy();
      });
    });

    const placeRows = () => {
      const rect = Element.prototype.getBoundingClientRect;
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        if (!this.hasAttribute('data-topic-session')) return rect.call(this);
        const scroller = this.closest('.overflow-y-auto')!;
        const top = [...scroller.querySelectorAll('[data-topic-session]')].indexOf(this) * 50 - scroller.scrollTop;
        return new DOMRect(0, top, 100, 50);
      });
    };
    const placeOf = (id: string) => document.querySelector(`[data-topic-session="${id}"]`)!.getBoundingClientRect().top;

    it('keeps the other row in place when only two rows show and the first one moves to the end', async () => {
      placeRows();
      const ids = Array.from({ length: 12 }, (_, index) => `t${index}`);
      ids.forEach((id) => { sessions[id] = topicRow(id, { title: `Topic ${id}` }); });
      const topicsWith = (readTopic: string | null) => setTopics(...ids.map((id, index) => projection(id, id,
        reply(index < 6 && id !== readTopic ? 1 : 0, String(index < 6 ? 10 - index : 30 - index).padStart(2, '0')))));
      setRoster(writer(6));
      topicsWith(null);
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Topic t11');
      expect(rowUnread().map(([id]) => id)).toEqual(ids);
      const list = document.querySelector('[data-topic-session]')!.closest<HTMLElement>('.overflow-y-auto')!;
      vi.spyOn(list, 'clientHeight', 'get').mockReturnValue(100);
      list.scrollTop = 200;
      const place = placeOf('t5');
      const moved = vi.spyOn(list, 'scrollTop', 'set');
      await withClock(async (settle) => {
        topicsWith('t4');
        setRoster(writer(5));
        await settle();
        expect(rowUnread().at(-1)).toEqual(['t4', null]);
        expect(placeOf('t5')).toBe(place);
        moved.mockClear();
        setRoster(writer(5, { topicTimestamp: 2 }));
        await settle();
        expect(moved).not.toHaveBeenCalled();
      });
    });

    it('keeps the rows being read in place when a topic above them is read or replied to', async () => {
      placeRows();
      const ids = Array.from({ length: 12 }, (_, index) => `t${index}`);
      ids.forEach((id) => { sessions[id] = topicRow(id, { title: `Topic ${id}` }); });
      const day = (index: number) => String(28 - index).padStart(2, '0');
      const topicsWith = (unread: string | null, latest: string | null = null) => setTopics(...ids.map((id, index) =>
        projection(id, id, reply(id === unread ? 1 : 0, id === latest ? '30' : day(index)))));
      setRoster(writer(1));
      topicsWith('t11');
      render(<RemoteBotSessionView />);
      await openList();
      await screen.findByText('Topic t11');
      const list = document.querySelector('[data-topic-session]')!.closest<HTMLElement>('.overflow-y-auto')!;
      vi.spyOn(list, 'clientHeight', 'get').mockReturnValue(200);
      expect(rowUnread()[0]).toEqual(['t11', '1']);
      list.scrollTop = 220;
      const place = placeOf('t5');
      await withClock(async (settle) => {
        topicsWith(null);
        setRoster(writer(0));
        await settle();
        expect(rowUnread().at(-1)).toEqual(['t11', null]);
        expect(placeOf('t5')).toBe(place);
        topicsWith('t4', 't4');
        setRoster(writer(1));
        await settle();
        expect(rowUnread()[0]).toEqual(['t4', '1']);
        expect(placeOf('t5')).toBe(place);
        list.scrollTop = 0;
        topicsWith('t9', 't9');
        setRoster(writer(1, { topicTimestamp: 2 }));
        await settle();
        expect(rowUnread()[0]).toEqual(['t9', '1']);
        expect(list.scrollTop).toBe(0);
      });
    });

    describe('when rows come and go around the ones on screen', () => {
      const ids = Array.from({ length: 20 }, (_, index) => `t${index}`);
      const showRows = (scrollTop: number) => {
        placeRows();
        const panel = (ids: string[]) => (
          <BotDmThreadIndexPanel status="ready" resize={undefined as never} onOpen={vi.fn()} onClose={vi.fn()}
            rows={ids.map((id, index) => ({ sessionId: id, title: id, updatedAt: 1_000 - index, unreadCount: 0,
              rootSessionId: 'root', rootClientId: id }) as BotDmThreadIndexRow)} />
        );
        const view = render(panel(ids));
        const list = document.querySelector('[data-topic-session]')!.closest<HTMLElement>('.overflow-y-auto')!;
        let offset = 0;
        const withinEnd = (top: number) =>
          Math.max(0, Math.min(top, list.querySelectorAll('[data-topic-session]').length * 50 - list.clientHeight));
        vi.spyOn(list, 'clientHeight', 'get').mockReturnValue(200);
        Object.defineProperty(list, 'scrollTop', {
          configurable: true,
          get: () => (offset = withinEnd(offset)),
          set: (top: number) => { offset = withinEnd(top); },
        });
        list.scrollTop = scrollTop;
        return { list, show: (ids: string[]) => view.rerender(panel(ids)) };
      };
      const without = (ids: string[], ...gone: string[]) => ids.filter((id) => !gone.includes(id));

      it.each([
        { name: 'at the end, one row above goes', from: 800, to: without(ids, 't3'), stays: ['t16', 't19'] },
        { name: 'at the end, rows above go and others trade places', from: 800,
          to: ['t5', 't4', ...without(ids, 't1', 't2', 't3', 't4', 't5')], stays: ['t16', 't19'] },
        { name: 'at the end, a row above goes and one in view moves to the top', from: 800,
          to: ['t17', ...without(ids, 't3', 't17')], stays: ['t18', 't19'] },
        { name: 'near the end, one row above goes', from: 770, to: without(ids, 't3'), stays: ['t16', 't19'] },
        { name: 'in the middle, one row above goes', from: 420, to: without(ids, 't3'), stays: ['t9', 't12'] },
        { name: 'in the middle, one row above arrives', from: 420, to: ['new', ...ids], stays: ['t9', 't12'] },
      ])('keeps the rows on screen still: $name', ({ from, to, stays }) => {
        const { show } = showRows(from);
        const places = stays.map(placeOf);
        show(to);
        expect(stays.map(placeOf)).toEqual(places);
      });

      it('moves no further than the end when a row on screen there is the one that goes', () => {
        const { list, show } = showRows(800);
        show(without(ids, 't18'));
        expect(list.scrollTop).toBe(750);
        expect(placeOf('t19')).toBe(150);
      });

      it('keeps the rows still again when another row goes right after', () => {
        const { show } = showRows(800);
        const place = placeOf('t19');
        show(without(ids, 't3'));
        show(without(ids, 't3', 't4'));
        expect(placeOf('t19')).toBe(place);
      });

      it('follows where the person has just scrolled to', () => {
        const { list, show } = showRows(800);
        list.scrollTop = 300;
        const place = placeOf('t7');
        show(without(ids, 't3'));
        expect(placeOf('t7')).toBe(place);
        list.scrollTop = 750;
        const last = placeOf('t19');
        show(without(ids, 't3', 't4'));
        expect(placeOf('t19')).toBe(last);
      });
    });

    it('reports a topic read to the end only while this window is in front, and nothing to this computer', async () => {
      setRoster(writer(1));
      await openOlder();
      const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      act(() => shownTopic().onBotReadThrough(400, 300, 200));
      expect(h.markRead).not.toHaveBeenCalled();
      focused.mockReturnValue(true);
      act(() => shownTopic().onBotReadThrough(400, 300, 200));
      expect(h.markRead.mock.calls).toEqual([['home', 'writer', 300, 'older', 200]]);
      await showWindow('hidden');
      expect(shownTopic().onBotReadThrough).toBeUndefined();
      expect(markBotRead).not.toHaveBeenCalled();
      expect(h.localList).not.toHaveBeenCalled();
    });

    it('reports nothing while the home computer has not saved any reply on screen', async () => {
      setRoster(writer(1));
      await openOlder();
      act(() => shownTopic().onBotReadThrough(400, 0, 0));
      expect(h.markRead).not.toHaveBeenCalled();
      act(() => shownTopic().onBotReadThrough(400, 400, 0));
      expect(h.markRead.mock.calls).toEqual([['home', 'writer', 400, 'older', 0]]);
    });

    it('does not report after the topic was left or the account changed', async () => {
      setRoster(writer(1));
      await openOlder();
      const seen = shownTopic().onBotReadThrough;
      fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
      act(() => seen(300, 300, 300));
      expect(h.markRead).not.toHaveBeenCalled();
      cleanup();
      h.view.mockClear();
      await openOlder();
      const beforeSwitch = shownTopic().onBotReadThrough;
      act(() => setDataOwnerGeneration('next-owner'));
      act(() => beforeSwitch(300, 300, 300));
      expect(h.markRead).not.toHaveBeenCalled();
    });

    it('asks the topic for its read position again when the other computer counts a finished reply', async () => {
      setRoster(writer(0));
      await openOlder();
      const first = shownTopic().onBotReadThrough;
      setRoster(writer(0, { activityAt: 2 }));
      expect(shownTopic().onBotReadThrough).toBe(first);
      setRoster(writer(1));
      expect(shownTopic().onBotReadThrough).not.toBe(first);
    });

    it('never offers to report a topic to a computer that gives no topic counts', async () => {
      setRoster(writer());
      await openOlder();
      expect(shownTopic().onBotReadThrough).toBeUndefined();
    });
  });

  it('shows either the list or one topic, never both', async () => {
    render(<RemoteBotSessionView />);
    await openList();
    await screen.findByText('Older topic');
    fireEvent.click(screen.getByRole('button', { name: 'user-start-topic' }));
    await waitFor(() => expect(document.querySelector('[data-thread-session="older"]')).not.toBeNull(), { timeout: 5000 });
    expect(screen.queryByText('Newer topic')).toBeNull();
    await openList();
    expect(await screen.findByText('Newer topic')).toBeTruthy();
    expect(document.querySelector('[data-thread-session]')).toBeNull();
    expect(document.querySelectorAll('aside')).toHaveLength(1);
    fireEvent.click(screen.getByText('Newer topic'));
    await waitFor(() => expect(document.querySelector('[data-thread-session="newer"]')).not.toBeNull());
    expect(screen.queryByText('Older topic')).toBeNull();
    expect(document.querySelectorAll('aside')).toHaveLength(1);
  });

  it('refreshes reply counts when a newly created remote topic receives a reply push', async () => {
    h.profilesByDevice = {
      home: supportedProfile('home', { sessions: [{ id: 'canonical', role: 'canonical', status: 'active' }] }),
    };
    h.threadsByDevice = {
      home: [{
        rootClientId: 'user-root',
        rootSessionId: 'canonical',
        sessionId: 'brand-new-topic',
        replyCount: 0,
        lastReplyAt: 10,
        lastAssistantAt: 10,
        createdAt: 1,
      }],
    };
    render(<RemoteBotSessionView />);
    expect(await screen.findByRole('button', { name: 'user-open-topic:0' })).toBeTruthy();

    h.threadsByDevice = {
      home: [{
        rootClientId: 'user-root',
        rootSessionId: 'canonical',
        sessionId: 'brand-new-topic',
        replyCount: 1,
        lastReplyAt: 20,
        lastAssistantAt: 20,
        createdAt: 1,
      }],
    };
    await act(async () => {
      for (const listener of h.pushListeners) {
        listener({
          deviceId: 'home',
          channel: 'local-db:messages:created',
          payload: { sessionId: 'brand-new-topic', message: { clientId: 'reply-1' } },
        });
      }
    });
    expect(await screen.findByRole('button', { name: 'user-open-topic:1' })).toBeTruthy();
  });

  it('retries remote topic profile detection after reconnect when the initial read fails transiently', async () => {
    let failFirst = true;
    h.profilesByDevice = {
      home: () => {
        if (failFirst) {
          failFirst = false;
          return Promise.reject(new Error('DEVICE_OFFLINE'));
        }
        return supportedProfile('home');
      },
    };
    render(<RemoteBotSessionView />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));
    expect(screen.queryByRole('button', { name: 'user-start-topic' })).toBeNull();

    act(() => h.relayStatus?.({ status: 'connecting' }));
    act(() => h.relayStatus?.({ status: 'online' }));

    expect(await screen.findByRole('button', { name: 'user-start-topic' })).toBeTruthy();
    expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(2);
  });

  it('retries remote topic profile detection when reconnect fires while the first request is still in flight', async () => {
    let rejectFirst!: (error: Error) => void;
    let firstAttempt = true;
    h.profilesByDevice = {
      home: () => {
        if (firstAttempt) {
          firstAttempt = false;
          return new Promise((_, reject) => {
            rejectFirst = reject;
          });
        }
        return supportedProfile('home');
      },
    };
    render(<RemoteBotSessionView />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));

    act(() => h.relayStatus?.({ status: 'connecting' }));
    act(() => h.relayStatus?.({ status: 'online' }));
    await act(async () => {
      rejectFirst(new Error('DEVICE_OFFLINE'));
      await Promise.resolve();
    });

    expect(await screen.findByRole('button', { name: 'user-start-topic' })).toBeTruthy();
    expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(2);
  });

  it('does not ask an old peer again after reconnect once it rejected the topic channel', async () => {
    h.profilesByDevice = { home: new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely') };
    render(<RemoteBotSessionView />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));
    await act(async () => {});

    act(() => h.relayStatus?.({ status: 'connecting' }));
    act(() => h.relayStatus?.({ status: 'online' }));
    await act(async () => {});

    expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'user-start-topic' })).toBeNull();
  });

  it('does not ask an old peer again when reconnect fires while its rejection is still in flight', async () => {
    let rejectFirst!: (error: Error) => void;
    h.profilesByDevice = { home: () => new Promise((_, reject) => { rejectFirst = reject; }) };
    render(<RemoteBotSessionView />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));

    act(() => h.relayStatus?.({ status: 'connecting' }));
    act(() => h.relayStatus?.({ status: 'online' }));
    await act(async () => {
      rejectFirst(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely'));
      await Promise.resolve();
    });
    await act(async () => {});

    expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'user-start-topic' })).toBeNull();
  });
});
