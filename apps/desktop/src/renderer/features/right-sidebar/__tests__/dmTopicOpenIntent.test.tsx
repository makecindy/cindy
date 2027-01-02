// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  profiles: [{ id: 'bot', name: 'Cindy', sessions: [] }],
  ghosts: [] as unknown[],
  openSideChat: vi.fn(async () => true),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: h.t, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  useRemoteProjectSessions: () => [],
  useRemoteDevices: () => [],
  subscribeRemoteSessionRemoval: () => () => {},
}));
vi.mock('../lib/openSideChatTab', () => ({ canOpenSideChat: () => true, openSideChatTab: h.openSideChat }));
vi.mock('../plugins', () => ({}));
vi.mock('../plugins/dm-thread/DmThreadTabBody', () => ({ DmThreadTabBody: () => null }));
vi.mock('../plugins/file-browser/FileBrowserBody', () => ({ FileBrowserBody: () => null }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => h.ghosts,
  readInstalledGhostsSnapshot: () => h.ghosts,
}));
vi.mock('@/lib/makerChatStore', () => ({
  mapServerMessages: (rows: unknown[]) => rows,
  makerChatStore: {
    getSnapshot: () => ({ messages: [] }),
    subscribe: () => () => {},
    subscribeAll: () => () => {},
    getRunningSnapshot: () => new Map(),
  },
}));
vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () => h.profiles,
  hasLoadedBotProfiles: () => true,
}));
vi.mock('@/features/bots/BotDmThreadViews', () => ({ BotDmThreadPanel: () => null }));

import { FolderTree } from 'lucide-react';
import '../plugins/dm-thread';
import { BotDmThreadHost } from '@/features/bots/BotDmThreadHost';
import { __resetSidebarTabWindowsStateForTest } from '@/lib/sidebarTabWindowState';
import { __resetGlobalTabsForTest, getActiveGlobalTabId } from '../globalTabs';
import { RightSidebarHostProvider } from '../lib/rightSidebarHostContext';
import { _resetRsbBrowserBridgeForTests } from '../lib/rsbBrowserBridge';
import { registerTabKind } from '../registry';
import { RightSidebarShell } from '../RightSidebarShell';
import { _resetStore, getBucket } from '../store';
import { __resetTabGroupsForTest } from '../tabGroups';

for (const [kind, labelText] of [['file-browser', 'Files'], ['side-chat', 'Side chat']] as const) {
  registerTabKind({
    kind,
    menu: { kind, labelKey: labelText, labelText, icon: FolderTree, order: 1, enabled: true },
    TabBody: () => null,
    TabPillTitle: () => null,
    defaultState: () => ({}),
  });
}

const topic = (id: string, title: string) => ({
  id: `tab-${id}`, sessionId: 'chat', kind: 'dm-thread', position: 0, isActive: false, createdAt: 1, updatedAt: 1,
  state: { botId: 'bot', rootSessionId: 'chat', rootClientId: `root-${id}`, threadSessionId: id, title },
});
const sidebarHost = { isCollapsed: () => false, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() };
let detail: PromiseWithResolvers<unknown>;

function Url() {
  const location = useLocation();
  return <>
    <output aria-label="url">{location.search}</output>
    <Link to="?thread=history">Open history</Link>
    <Link to="?thread=history&settings=1">Settings</Link>
    <Link replace to="?thread=history">Close settings</Link>
  </>;
}

async function openLink(rows = [topic('b', 'Topic B'), topic('c', 'Topic C')]) {
  vi.mocked(window.electronAPI.localDb.rightSidebarTabs.list).mockResolvedValue({ tabs: rows, activeTabId: 'tab-b' } as never);
  render(<MemoryRouter initialEntries={['/bots/bot/session/chat?thread=history']}>
    <RightSidebarHostProvider value={sidebarHost}>
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}><Url /></BotDmThreadHost>
      <RightSidebarShell sessionId="chat" workdir="" remoteHostId={null} shellVisible isMac />
    </RightSidebarHostProvider>
  </MemoryRouter>);
  await screen.findByText('Topic B');
  await waitFor(() => expect(window.electronAPI.localDb.bots.get).toHaveBeenCalled());
}

async function finishLink(remainingSearch = '') {
  await act(async () => {
    detail.resolve({ id: 'bot', sessions: [{ id: 'history', title: 'History', role: 'thread', status: 'active',
      threadRoot: { rootSessionId: 'chat', rootClientId: 'root-history' } }] });
  });
  await waitFor(() => expect(screen.getByLabelText('url').textContent).toBe(remainingSearch));
  await act(async () => {});
}

const activeThread = () => {
  const bucket = getBucket('chat');
  return (bucket.tabs.find(tab => tab.id === bucket.activeTabId)?.state as { threadSessionId?: string } | undefined)?.threadSessionId;
};
const threads = () => getBucket('chat').tabs.map(tab => (tab.state as { threadSessionId?: string }).threadSessionId);
function chooseFromAddMenu(label: string) {
  const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
  vi.spyOn(addButton.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
    x: 20, y: 20, top: 20, right: 44, bottom: 44, left: 20, width: 24, height: 24, toJSON: () => ({}),
  });
  fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
  fireEvent.click(screen.getByText(label));
}

const closeButton = (id: string) => document.querySelector<HTMLElement>(`[data-tab-pill="tab-${id}"] [data-no-drag]`)!;

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  window.localStorage.clear();
  h.ghosts = [];
  h.openSideChat.mockClear();
  _resetStore();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  __resetSidebarTabWindowsStateForTest();
  _resetRsbBrowserBridgeForTests();
  detail = Promise.withResolvers<unknown>();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    platform: 'darwin',
    appShortcuts: { getState: () => ({ platform: 'darwin', overrides: {} }), onChanged: () => () => {} },
    onRsbBrowserCommand: () => () => {},
    onRsbBrowserPopup: () => () => {},
    localDb: {
      rightSidebarTabs: {
        list: vi.fn(),
        upsert: vi.fn(async () => ({ ok: true })),
        close: vi.fn(async () => ({ ok: true })),
        setActive: vi.fn(async () => ({ ok: true })),
        reorder: vi.fn(async () => ({ ok: true })),
      },
      bots: { get: vi.fn(() => detail.promise), dmThread: { list: vi.fn(async () => []), ensure: vi.fn() } },
      messages: { onCreated: () => () => {} },
    },
  } });
});

afterEach(() => {
  cleanup();
  _resetStore();
  _resetRsbBrowserBridgeForTests();
});

describe('a topic link that resolves late', () => {
  it('opens its topic and stays open after the link leaves the address', async () => {
    await openLink();
    await finishLink();
    expect(activeThread()).toBe('history');
    expect(threads()).toEqual(['b', 'c', 'history']);
  });

  it.each(['retry', 'pick again'])('follows the latest choice when the same pending link is clicked again: %s', async (action) => {
    await openLink();
    fireEvent.click(screen.getByText('Topic C'));
    fireEvent.click(screen.getByRole('link', { name: 'Open history' }));
    if (action === 'pick again') fireEvent.click(screen.getByText('Topic B'));
    await finishLink();
    expect(activeThread()).toBe(action === 'retry' ? 'history' : 'b');
    expect(threads()).toEqual(action === 'retry' ? ['b', 'c', 'history'] : ['b', 'c']);
    expect(window.electronAPI.localDb.bots.get).toHaveBeenCalledTimes(1);
  });

  it.each(['open', 'close', 'retry after closing'])('keeps settings navigation separate from a pending link: %s', async (action) => {
    await openLink();
    fireEvent.click(screen.getByText('Topic C'));
    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    if (action !== 'open') fireEvent.click(screen.getByRole('link', { name: 'Close settings' }));
    if (action === 'retry after closing') fireEvent.click(screen.getByRole('link', { name: 'Open history' }));
    await finishLink(action === 'open' ? '?settings=1' : '');
    expect(activeThread()).toBe(action === 'retry after closing' ? 'history' : 'c');
    expect(threads()).toEqual(action === 'retry after closing' ? ['b', 'c', 'history'] : ['b', 'c']);
  });

  it.each([['another topic', 'c', 'Topic C'], ['the topic already shown', 'b', 'Topic B']])(
    'keeps %s picked from the tab bar', async (_label, id, title) => {
      await openLink();
      fireEvent.click(screen.getByText(title));
      await finishLink();
      expect(activeThread()).toBe(id);
      expect(threads()).toEqual(['b', 'c']);
    },
  );

  it.each(['Files', 'Side chat', 'Demo'])('keeps %s chosen from the add menu', async (label) => {
    h.ghosts = [{ enabled: true, manifest: { id: 'demo', name: 'Demo', mainView: { html: 'view.html' } } }];
    await openLink();
    chooseFromAddMenu(label);
    await finishLink();
    expect(threads()).not.toContain('history');
    const bucket = getBucket('chat');
    expect(bucket.tabs.find(tab => tab.id === bucket.activeTabId)?.kind).toBe(label === 'Files' ? 'file-browser' : 'dm-thread');
    expect(h.openSideChat).toHaveBeenCalledTimes(label === 'Side chat' ? 1 : 0);
    expect(getActiveGlobalTabId()).toBe(label === 'Demo' ? 'g_demo' : null);
  });

  it('does not bring back the same topic after it was closed', async () => {
    await openLink([topic('b', 'Topic B'), topic('history', 'History')]);
    fireEvent.click(closeButton('history'));
    await waitFor(() => expect(threads()).toEqual(['b']));
    await finishLink();
    expect(threads()).toEqual(['b']);
    expect(activeThread()).toBe('b');
  });

  it('still opens after an unrelated topic was closed', async () => {
    await openLink();
    fireEvent.click(closeButton('c'));
    await waitFor(() => expect(threads()).toEqual(['b']));
    await finishLink();
    expect(activeThread()).toBe('history');
  });
});
