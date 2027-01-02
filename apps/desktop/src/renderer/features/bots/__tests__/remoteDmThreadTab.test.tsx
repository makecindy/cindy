// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  patchState: vi.fn(),
  localList: vi.fn(),
  localEnsure: vi.fn(),
  localGet: vi.fn(),
  localAround: vi.fn(),
  view: vi.fn(),
  sidebarWindow: false,
  readThrough: undefined as ((at: number, savedAt: number, finishedAt: number) => void) | undefined,
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return {
    useTranslation: () => ({ t, i18n: { language: 'en' } }),
    initReactI18next: { type: '3rdParty', init: () => {} },
  };
});
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => [] }));
vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () => [],
  hasLoadedBotProfiles: () => true,
  ensureBotProfilesLoaded: async () => [],
}));
vi.mock('@/features/bots/botReadState', () => ({
  botDmThreadReadKey: (id: string) => `dm-thread:${id}`,
  markBotRead: vi.fn(),
  isBotDmThreadUnread: () => false,
  subscribeBotReadState: () => () => {},
}));
vi.mock('@/features/bots/BotGroupTimelineItem', () => ({
  BotGroupTimelineItem: ({ message }: { message: { content: string } }) => <p>{message.content}</p>,
}));
vi.mock('@/lib/messageService', () => ({ aroundClientId: (...args: unknown[]) => h.localAround(...args) }));
const emptyChat = { messages: [] };
vi.mock('@/lib/makerChatStore', () => ({
  mapServerMessages: (rows: unknown[]) => rows,
  makerChatStore: {
    getSnapshot: () => emptyChat,
    subscribe: () => () => {},
    subscribeAll: () => () => {},
    getRunningSnapshot: () => new Map(),
  },
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ sessionIdProp, messageStreamHeader, onBotReadThrough }: { onBotReadThrough?: (at: number, savedAt: number, finishedAt: number) => void; sessionIdProp: string; messageStreamHeader?: React.ReactNode }) => {
    h.view(sessionIdProp);
    h.readThrough = onBotReadThrough;
    return <div data-thread-session={sessionIdProp} data-local-read={!!onBotReadThrough}>{messageStreamHeader}</div>;
  },
}));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => h.sidebarWindow }));

import * as sidebarStore from '@/features/right-sidebar/store';
import { DmThreadTabBody } from '@/features/right-sidebar/plugins/dm-thread/DmThreadTabBody';
import type { DmThreadTabState } from '@/features/bots/botGroupSidebarSession';
import { BotDmThreadPanel } from '@/features/bots/BotDmThreadViews';
import { getTabKind } from '@/features/right-sidebar/registry';
import '@/features/right-sidebar/plugins/dm-thread';

const root = { id: 'root-row', clientId: 'root', sessionId: 'canonical', role: 'user', content: 'Remote root question', createdAt: '2026-12-01T00:00:00Z' };
const thread = {
  id: 'remote-topic',
  source: 'bot',
  status: 'active',
  role: 'thread',
  title: 'Remote topic',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const profile = {
  id: 'writer',
  name: 'Writer',
  avatar: '',
  avatarColor: '',
  dmThreadsSupported: true,
  canonicalSessionId: 'canonical',
  sessions: [{ id: 'canonical', role: 'canonical', status: 'active' }],
};
let profileResponse: unknown;

const ctx = () => ({
  sessionId: 'canonical',
  tabId: 'topic-tab',
  workdir: '',
  remoteHostId: null,
  patchState: h.patchState,
  onVisibilityChange: () => () => {},
  setCloseInterceptor: () => () => {},
});

beforeEach(() => {
  setDataOwnerGeneration('remote-tab-owner');
  remoteProjectsStore.clear();
  h.patchState.mockReset();
  h.view.mockReset();
  h.sidebarWindow = false;
  h.readThrough = undefined;
  h.localList.mockReset();
  h.localEnsure.mockReset();
  h.localGet.mockReset();
  h.localAround.mockReset();
  profileResponse = profile;
  h.invoke.mockReset().mockImplementation(async (device: string, channel: string, args: unknown[]) => {
    if (channel === 'local-db:bots:get') return profileResponse;
    if (channel === 'local-db:bots:dm-thread:list') return [];
    if (channel === 'local-db:bots:dm-thread:ensure') return { ok: true, sessionId: 'remote-topic', created: true };
    if (channel === 'local-db:sessions:get') return { ...thread, id: args[0] };
    if (channel === 'local-db:messages:around-client-id') return [root];
    throw new Error(`unexpected channel ${channel} on ${device}`);
  });
  window.electronAPI = {
    localDb: {
      bots: { get: h.localGet, dmThread: { list: h.localList, ensure: h.localEnsure } },
      messages: { aroundClientId: h.localAround },
    },
    deviceLink: { invoke: h.invoke },
  } as unknown as Window['electronAPI'];
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function invokeCalls(channel: string, deviceId?: string) {
  return h.invoke.mock.calls.filter(([device, name]) => name === channel && (!deviceId || device === deviceId));
}

const restoredState: DmThreadTabState = {
  botId: 'writer',
  rootSessionId: 'canonical',
  rootClientId: 'root',
  deviceId: 'home',
  deviceName: 'Home',
  botName: 'Writer',
};

function TabTitle({ state }: { state: DmThreadTabState }) {
  const Title = getTabKind('dm-thread')!.TabPillTitle;
  return <span data-testid="tab"><Title state={state} sessionId="canonical" active={false} t={((key: string) => key) as never} /></span>;
}
const settle = () => act(async () => { for (let turn = 0; turn < 40; turn += 1) await Promise.resolve(); });

describe('remote companion topic tab', () => {
  it('creates a remote topic through the owning device and never reads or writes local topic data', async () => {
    const state: DmThreadTabState = {
      botId: 'writer',
      rootSessionId: 'canonical',
      rootClientId: 'root',
      deviceId: 'home',
      deviceName: 'Home',
      botName: 'Writer',
    };
    render(<DmThreadTabBody state={state} ctx={ctx()} />);
    await waitFor(() => expect(
      h.invoke.mock.calls.some(([device, channel]) => device === 'home' && channel === 'local-db:bots:dm-thread:ensure'),
    ).toBe(true));
    expect(h.invoke).toHaveBeenCalledWith('home', 'local-db:bots:dm-thread:ensure', [{
      botId: 'writer', rootSessionId: 'canonical', rootClientId: 'root',
    }]);
    await waitFor(() => expect(document.querySelector('[data-thread-session="remote-topic"]')).not.toBeNull(), { timeout: 5000 });
    expect(await screen.findByText('Remote root question', {}, { timeout: 5000 })).toBeTruthy();
    expect(h.invoke).toHaveBeenCalledWith('home', 'local-db:sessions:get', ['remote-topic']);
    expect(h.invoke).toHaveBeenCalledWith('home', 'local-db:messages:around-client-id', ['canonical', 'root', { radius: 0 }]);
    expect(h.patchState).toHaveBeenCalledWith({ threadSessionId: 'remote-topic' });
    expect(remoteProjectsStore.getSessionDeviceId('remote-topic')).toBe('home');
    expect(document.querySelector('[data-thread-session="remote-topic"]')?.getAttribute('data-local-read')).toBe('false');
    expect(h.localList).not.toHaveBeenCalled();
    expect(h.localEnsure).not.toHaveBeenCalled();
    expect(h.localGet).not.toHaveBeenCalled();
    expect(h.localAround).not.toHaveBeenCalled();
  });

  it('protects the pinned topic on Escape and closes it after unpinning', async () => {
    render(<DmThreadTabBody state={{ ...restoredState, threadSessionId: 'remote-topic' }} ctx={ctx()} />);
    const target = await screen.findByText('Remote root question', {}, { timeout: 5000 });
    target.tabIndex = -1;
    const close = vi.spyOn(sidebarStore, 'closeTab').mockResolvedValue(undefined);
    const key = 'right-sidebar-pins-v1:canonical';
    try {
      target.focus();
      localStorage.setItem(key, '["topic-tab"]');
      fireEvent.keyDown(target, { key: 'Escape' });
      expect(close).not.toHaveBeenCalled();
      localStorage.removeItem(key);
      fireEvent.keyDown(target, { key: 'Escape' });
      expect(close).toHaveBeenCalledExactlyOnceWith('canonical', 'topic-tab');
    } finally {
      close.mockRestore();
      localStorage.removeItem(key);
    }
  });

  it('passes a topic read in a popped-out window on to the main window without sending it itself', async () => {
    h.sidebarWindow = true;
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    render(<DmThreadTabBody state={{ ...restoredState, threadSessionId: 'remote-topic' }} ctx={ctx()} />);
    await waitFor(() => expect(h.readThrough).toBeTypeOf('function'), { timeout: 5000 });
    act(() => h.readThrough!(400, 300, 200));
    const passed = setItem.mock.calls.map(([, value]) => value).filter(value => value.includes('remote-topic'));
    expect(passed.map(value => JSON.parse(value))).toEqual([
      expect.objectContaining({ ownerId: 'remote-tab-owner', deviceId: 'home', botId: 'writer', threadSessionId: 'remote-topic', at: 300, finishedAt: 200 }),
    ]);
    expect(invokeCalls('maker:remote-resources:invoke')).toHaveLength(0);
  });

  it('reopens an existing remote topic without calling ensure', async () => {
    const state: DmThreadTabState = {
      botId: 'writer',
      rootSessionId: 'canonical',
      rootClientId: 'root',
      threadSessionId: 'remote-topic',
      deviceId: 'home',
      deviceName: 'Home',
      botName: 'Writer',
    };
    render(<DmThreadTabBody state={state} ctx={ctx()} />);
    await waitFor(() => expect(document.querySelector('[data-thread-session="remote-topic"]')).not.toBeNull(), { timeout: 5000 });
    expect(h.invoke.mock.calls.some(([, channel]) => channel === 'local-db:bots:dm-thread:ensure')).toBe(false);
    expect(h.invoke).toHaveBeenCalledWith('home', 'local-db:sessions:get', ['remote-topic']);
    expect(await screen.findByText('Remote root question', {}, { timeout: 5000 })).toBeTruthy();
    expect(h.localList).not.toHaveBeenCalled();
    expect(h.localEnsure).not.toHaveBeenCalled();
    expect(h.localAround).not.toHaveBeenCalled();
  });

  it('reads the name once when the tab title, the tab and the topic appear one after another', async () => {
    const state = { ...restoredState, threadSessionId: 'named-topic' };
    const context = ctx();
    const steps = [
      <TabTitle key="title" state={state} />,
      <DmThreadTabBody key="tab" state={state} ctx={context} active={false} />,
      <BotDmThreadPanel key="topic" deviceId="home" bot={{ id: 'writer', name: 'Writer', avatar: null, avatarColor: null }}
        rootSessionId="canonical" rootClientId="root" state={{ kind: 'ready', sessionId: 'named-topic' }}
        mentions={[]} onRetry={() => undefined} onClose={() => undefined} />,
    ];
    const view = render(<>{steps.slice(0, 1)}</>);
    await settle();
    expect(view.container.textContent).toBe('Remote topic');
    view.rerender(<>{steps.slice(0, 2)}</>);
    await settle();
    expect(h.patchState).toHaveBeenCalledWith({ title: 'Remote topic' });
    view.rerender(<>{steps}</>);
    await settle();
    expect(document.querySelector('aside h2')?.textContent).toBe('Remote topic');
    expect(invokeCalls('local-db:sessions:get', 'home')).toHaveLength(1);
  });

  it('takes the name from the check that opens a restored tab, even when no notice of the rename arrived', async () => {
    const state = { ...restoredState, threadSessionId: 'restored-topic' };
    const context = ctx();
    const tab = (active: boolean) => <><TabTitle state={state} /><DmThreadTabBody state={state} ctx={context} active={active} /></>;
    const view = render(tab(false));
    await settle();
    expect(screen.getByTestId('tab').textContent).toBe('Remote topic');
    const invoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (device, channel, args) =>
      channel === 'local-db:sessions:get' ? { ...thread, id: args[0], title: 'Renamed meanwhile' } : invoke(device, channel, args));
    view.rerender(tab(true));
    await waitFor(() => expect(document.querySelector('[data-thread-session="restored-topic"]')).not.toBeNull(), { timeout: 5000 });
    await settle();
    expect(screen.getByTestId('tab').textContent).toBe('Renamed meanwhile');
    expect(document.querySelector('aside')?.getAttribute('aria-label')).toBe('Renamed meanwhile');
    expect(invokeCalls('local-db:sessions:get', 'home')).toHaveLength(2);
  });

  it('does not recreate a missing topic if the tab hides during lookup', async () => {
    let finishLookup!: () => void;
    const lookup = new Promise<null>((resolve) => { finishLookup = () => resolve(null); });
    const invoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((device, channel, args) =>
      channel === 'local-db:sessions:get' ? lookup : invoke(device, channel, args));
    const state = { ...restoredState, threadSessionId: 'remote-topic' };
    const context = ctx();
    const view = render(<DmThreadTabBody state={state} ctx={context} active />);
    await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('home', 'local-db:sessions:get', ['remote-topic']));
    view.rerender(<DmThreadTabBody state={state} ctx={context} active={false} />);
    await act(async () => { finishLookup(); });
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
  });

  it('waits for the capability query before creating a topic on the owning device', async () => {
    let resolveProfile!: (value: unknown) => void;
    profileResponse = new Promise((resolve) => { resolveProfile = resolve; });
    render(<DmThreadTabBody state={restoredState} ctx={ctx()} />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));
    await act(async () => {});
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(invokeCalls('local-db:bots:dm-thread:list')).toHaveLength(0);
    await act(async () => { resolveProfile(profile); });
    await waitFor(() => expect(invokeCalls('local-db:bots:dm-thread:ensure', 'home')).toHaveLength(1));
    await waitFor(() => expect(document.querySelector('[data-thread-session="remote-topic"]')).not.toBeNull(), { timeout: 5000 });
  });

  it('does not create a topic while the restored tab is hidden and opens it once shown', async () => {
    const context = ctx();
    const view = render(<DmThreadTabBody state={restoredState} ctx={context} active={false} shellVisible={false} />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));
    await act(async () => {});
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(invokeCalls('local-db:bots:dm-thread:list')).toHaveLength(0);
    view.rerender(<DmThreadTabBody state={restoredState} ctx={context} active shellVisible={false} />);
    await act(async () => {});
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(invokeCalls('local-db:bots:dm-thread:list')).toHaveLength(0);
    view.rerender(<DmThreadTabBody state={restoredState} ctx={context} active shellVisible />);
    await waitFor(() => expect(invokeCalls('local-db:bots:dm-thread:ensure', 'home')).toHaveLength(1));
    expect(h.localEnsure).not.toHaveBeenCalled();
    await waitFor(() => expect(document.querySelector('[data-thread-session="remote-topic"]')).not.toBeNull(), { timeout: 5000 });
  });

  it.each([
    ['capability disabled', { ...profile, dmThreadsSupported: false }],
    ['canonical session changed', { ...profile, canonicalSessionId: 'other-canonical' }],
    ['different companion profile', { ...profile, id: 'other-writer' }],
  ] as const)('keeps a restored topic tab disabled without creating a topic when %s', async (_label, remoteProfile) => {
    profileResponse = remoteProfile;
    render(<DmThreadTabBody state={restoredState} ctx={ctx()} />);
    await waitFor(() => expect(invokeCalls('local-db:bots:get', 'home')).toHaveLength(1));
    await act(async () => {});
    expect(await screen.findByText('bots.dmThread.clientUnavailable')).toBeTruthy();
    expect(invokeCalls('local-db:bots:dm-thread:ensure')).toHaveLength(0);
    expect(invokeCalls('local-db:bots:dm-thread:list')).toHaveLength(0);
    expect(h.localEnsure).not.toHaveBeenCalled();
    expect(h.localList).not.toHaveBeenCalled();
  });
});
