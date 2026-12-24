// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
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
  CCAgentSessionView: ({ sessionIdProp, messageStreamHeader }: { sessionIdProp: string; messageStreamHeader?: React.ReactNode }) => {
    h.view(sessionIdProp);
    return <div data-thread-session={sessionIdProp}>{messageStreamHeader}</div>;
  },
}));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false }));

import { DmThreadTabBody } from '@/features/right-sidebar/plugins/dm-thread/DmThreadTabBody';
import type { DmThreadTabState } from '@/features/bots/botGroupSidebarSession';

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
  h.localList.mockReset();
  h.localEnsure.mockReset();
  h.localGet.mockReset();
  h.localAround.mockReset();
  h.invoke.mockReset().mockImplementation(async (device: string, channel: string, args: unknown[]) => {
    if (channel === 'local-db:bots:get') return profile;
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
    expect(h.localList).not.toHaveBeenCalled();
    expect(h.localEnsure).not.toHaveBeenCalled();
    expect(h.localGet).not.toHaveBeenCalled();
    expect(h.localAround).not.toHaveBeenCalled();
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
});
