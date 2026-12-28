// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { BotChatIdentity } from '../BotSessionContentHeader';

const h = vi.hoisted(() => ({
  deviceId: 'home',
  online: true,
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
  useParams: () => ({ deviceId: h.deviceId, botId: 'writer', sessionId: undefined }),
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
    id: 'writer',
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
import { startDeviceLinkFirstConnectionWatch } from '@/features/device-link/deviceLinkFirstConnection';
import '../BotDmThreadViews';
import { useBotDmThreadForMessage } from '../botDmThreadsContext';
import { RemoteBotSessionView } from '../RemoteBotSessionView';

function MessageTopicMenus({ sessionId }: { sessionId: string }) {
  const user = useBotDmThreadForMessage(sessionId, 'user-root');
  const assistant = useBotDmThreadForMessage(sessionId, 'assistant-root');
  return (
    <div>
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
  h.online = true;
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
        ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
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
