// @vitest-environment jsdom
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import type { RenderOptions } from '@testing-library/react';
import { act, cleanup, fireEvent, render as testingRender, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Sortable, { type SortableEvent } from 'sortablejs';
import type { ComponentProps } from 'react';

const render = (ui: ReactElement, options?: RenderOptions) =>
  testingRender(ui, { wrapper: MemoryRouter, ...options });

const installedGhostsMock = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => installedGhostsMock.list,
  readInstalledGhostsSnapshot: () => installedGhostsMock.list,
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/features/bots/botStore', () => ({ useBotProfiles: () => [] }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { subscribe: () => () => {}, findById: () => null } }));
vi.mock('@/features/device-link/remoteProjectsStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/remoteProjectsStore')>(),
  useRemoteProjectSessions: () => [],
}));
vi.mock('../lib/openSideChatTab', () => ({ canOpenSideChat: () => false, openSideChatTab: vi.fn() }));

import { TabStrip } from '../TabBar';
import { useTabCreationMenu } from '../lib/useTabCreationMenu';
import '../plugins/side-chat';
import { ParentSideChatRunningIndicator } from '../plugins/side-chat/SideChatRunningIndicator';
import {
  _resetStore, ensureHydrated, getBucket, importTabSnapshot, invalidateSessionCaches,
  refreshSessionFromDb, resetCachesForHostTransition,
} from '../store';
import type { TabState } from '../types';
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

function StripWithMenu(props: Omit<ComponentProps<typeof TabStrip>, 'creationMenu'>) {
  const menu = useTabCreationMenu({ sessionId: 'task-1', subagentsAvailable: false, onSelect: vi.fn() });
  return <TabStrip {...props} creationMenu={menu} />;
}

const TABS: TabState[] = [
  { id: 'tab-file', kind: 'file-browser', state: null },
  { id: 'tab-web', kind: 'web-browser', state: null },
  { id: 'tab-orca', kind: 'orca-workers', state: null },
];
const LABEL_FILE = 'rightSidebar.tabs.kinds.fileBrowser';
const LABEL_WEB = 'rightSidebar.tabs.kinds.browser';
const LABEL_ORCA = 'rightSidebar.tabs.kinds.collaboration';

function pillFor(labelKey: string): HTMLElement {
  const pill = screen.getByText(labelKey).closest('.group');
  if (!pill) throw new Error(`未找到 label=${labelKey} 对应的 tab pill`);
  return pill as HTMLElement;
}

function fireAux(el: HTMLElement, button: number): void {
  fireEvent(el, new MouseEvent('auxclick', { button, bubbles: true, cancelable: true }));
}

function renderStrip(overrides?: {
  onClose?: () => void;
  onActivate?: () => void;
  onReorder?: (orderedIds: string[]) => void;
}) {
  const onClose = vi.fn(overrides?.onClose);
  const onActivate = vi.fn(overrides?.onActivate);
  const onReorder = vi.fn(overrides?.onReorder);
  render(
    <StripWithMenu
      tabs={TABS}
      activeTabId={null}
      onActivate={onActivate}
      onClose={onClose}
      onReorder={onReorder}
    />,
  );
  return { onClose, onActivate, onReorder };
}

describe('TabStrip Cindy Make menu visibility', () => {
  it('keeps Cindy Make out of the add menu', () => {
    renderStrip();
    const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
    vi.spyOn(addButton.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      x: 20,
      y: 20,
      top: 20,
      right: 44,
      bottom: 44,
      left: 20,
      width: 24,
      height: 24,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
    expect(screen.queryByText('settings.cindyMake.title')).toBeNull();
  });
});

describe('TabStrip add menu · plugins group', () => {
  it('lists panel plugins and pins the chosen one as a global tab', async () => {
    const { __resetGlobalTabsForTest, getGlobalTabs } = await import('../globalTabs');
    __resetGlobalTabsForTest();
    window.localStorage.clear();
    installedGhostsMock.list = [
      { manifest: { id: 'xd-mivo', name: 'XD Mivo', panel: { html: 'panel.html', title: 'Mivo 资产库' } }, enabled: true },
      { manifest: { id: 'tool-only', name: 'Tool Only' }, enabled: true },
    ];
    renderStrip();
    const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
    vi.spyOn(addButton.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      x: 20, y: 20, top: 20, right: 44, bottom: 44, left: 20, width: 24, height: 24, toJSON: () => ({}),
    });
    fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
    expect(screen.getByText('rightSidebar.tabs.menu.pluginsLabel')).toBeTruthy();
    expect(screen.queryByText('Tool Only')).toBeNull();
    fireEvent.click(screen.getByText('Mivo 资产库'));
    expect(getGlobalTabs().map((tab) => (tab.state as { instanceId: string }).instanceId)).toEqual(['xd-mivo']);
    installedGhostsMock.list = [];
    __resetGlobalTabsForTest();
    window.localStorage.clear();
  });
});

describe('TabStrip context menu · move to group', () => {
  it('lists the other three groups and reports the chosen target', () => {
    const onMoveTab = vi.fn();
    render(
      <TabStrip
        tabs={TABS}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
        groupId="right"
        onMoveTab={onMoveTab}
      />,
    );
    fireEvent.contextMenu(pillFor(LABEL_WEB));
    expect(screen.queryByTestId('right-sidebar-tab-move-right')).toBeNull();
    expect(screen.getByTestId('right-sidebar-tab-move-top')).toBeTruthy();
    expect(screen.getByTestId('right-sidebar-tab-move-bottom')).toBeTruthy();
    fireEvent.click(screen.getByTestId('right-sidebar-tab-move-left'));
    expect(onMoveTab).toHaveBeenCalledWith('tab-web', 'left');
  });

  it('offers no move items when the host does not support moving (popped-out window)', () => {
    renderStrip();
    fireEvent.contextMenu(pillFor(LABEL_FILE));
    expect(screen.getByText('rightSidebar.tabs.contextMenu.close')).toBeTruthy();
    expect(screen.queryByTestId('right-sidebar-tab-move-left')).toBeNull();
  });
});

describe('TabStrip context menu · popped-out windows', () => {
  it('offers existing popped-out windows as move targets and merge-back inside a window', () => {
    const onDetachTab = vi.fn();
    const onMergeBackTab = vi.fn();
    render(
      <TabStrip
        tabs={TABS}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
        onDetachTab={onDetachTab}
        popoutWindows={[{ windowId: 'w7', label: <span>Docs</span> }]}
        onMergeBackTab={onMergeBackTab}
      />,
    );
    fireEvent.contextMenu(pillFor(LABEL_FILE));
    fireEvent.click(screen.getByTestId('right-sidebar-tab-move-window-w7'));
    expect(onDetachTab).toHaveBeenCalledWith('tab-file', 'w7');
    fireEvent.contextMenu(pillFor(LABEL_ORCA));
    fireEvent.click(screen.getByTestId('right-sidebar-tab-merge-back'));
    expect(onMergeBackTab).toHaveBeenCalledWith('tab-orca');
  });
});

afterEach(() => cleanup());

it('shows the running accent on the inactive side chat until its remote reply finishes', () => {
  const sideChat = { id: 'side-tab', kind: 'side-chat' as const, state: { sessionId: 'child', deviceId: 'studio' } };
  const runningLabel = 'ccAgent.sidebar.status.running';
  render(
    <TabStrip
      tabs={[TABS[0], sideChat]}
      activeTabId={null}
      onActivate={vi.fn()}
      onClose={vi.fn()}
      onReorder={vi.fn()}
      creationMenu={{ items: [], select: vi.fn() }}
    />,
  );
  try {
    expect(screen.queryByRole('img', { name: runningLabel })).toBeNull();
    act(() => applyRemoteSessionActivity('another-device', { sessionId: 'child', phase: 'running' }));
    expect(screen.queryByRole('img', { name: runningLabel })).toBeNull();
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'child', phase: 'running' }));
    const indicator = screen.getByRole('img', { name: runningLabel });
    expect(indicator.closest('[data-tab-pill]')?.getAttribute('data-tab-pill')).toBe(sideChat.id);
    expect(indicator.classList.contains('text-[var(--status-bar-accent)]')).toBe(true);
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'child', phase: 'completed' }));
    expect(screen.queryByRole('img', { name: runningLabel })).toBeNull();
  } finally {
    act(() => clearRemoteSessionActivity());
  }
});

it('follows the local side chat turn while its tab is inactive', () => {
  const sessionId = 'local-side-chat-child';
  const runningLabel = 'ccAgent.sidebar.status.running';
  render(
    <TabStrip
      tabs={[{ id: 'local-side-tab', kind: 'side-chat', state: { sessionId, deviceId: null } }]}
      activeTabId={null}
      onActivate={vi.fn()}
      onClose={vi.fn()}
      onReorder={vi.fn()}
      creationMenu={{ items: [], select: vi.fn() }}
    />,
  );
  const update = (isRunning: boolean) => makerChatStore.__applyStatusUpdateForTest(sessionId, {
    sessionId, isRunning, status: isRunning ? 'Working' : 'Done', tokenUsage: 0, contextTokens: 0, contextWindow: 0,
  });
  expect(screen.queryByRole('img', { name: runningLabel })).toBeNull();
  act(() => update(true));
  expect(screen.queryByRole('img', { name: runningLabel })).toBeTruthy();
  act(() => update(false));
  expect(screen.queryByRole('img', { name: runningLabel })).toBeNull();
});

const askUser = {
  kind: 'ask_user_question',
  questions: [{ question: 'Proceed?', header: 'Proceed', options: [], multiSelect: false }],
};
const issueConfirm = {
  kind: 'issue_confirm',
  draft: { title: 'Example issue', body: 'Example description', type: 'bug' },
  env: { appVersion: '1', platform: 'win32', arch: 'x64', osVersion: '1' },
  submissionIdentity: { kind: 'platform', login: 'cindy-issue' },
};
const ghostGrant = {
  kind: 'ghost_grant_confirm', ghostId: 'files', ghostName: 'Files', lane: 'fs_write',
  items: [{ name: 'report.txt', absPath: '/workspace/report.txt', size: 12 }],
};
const pluginSetup = {
  kind: 'plugin_setup', revision: 1, ghost: { id: 'calendar', name: 'Calendar' },
  intro: 'Connect your account', steps: [{ id: 'calendar', title: 'Account', description: 'Authorize access', phase: 'pending' }],
};
const inputHandoff = {
  kind: 'input_handoff', revision: 1, stepNumber: 1, phase: 'reading',
  purpose: 'Enter the reference', source: { app: 'Browser' }, controls: [],
};

it.each([
  { name: 'blocking question', requests: [askUser], running: false },
  { name: 'async question', requests: [{ ...askUser, delivery: 'async' }], running: true },
  { name: 'explicitly nonblocking question', requests: [{ ...askUser, isBlocking: false }], running: true },
  { name: 'nonblocking question selected over a pending blocking question',
    requests: [askUser, { ...askUser, isBlocking: false }], running: false, resumesOnFirstDismissal: true },
  { name: 'permission', requests: [{ kind: 'permission', toolName: 'Write' }], running: false },
  { name: 'plan review', requests: [{ kind: 'plan_review', plan: '# Plan' }], running: false },
  { name: 'issue confirmation', requests: [issueConfirm], running: false },
  { name: 'rename confirmation', requests: [{ kind: 'rename_sessions_confirm', changes: [
    { sessionId: 'renamed-task', newTitle: 'New title', updatedAt: '2026-12-21T00:00:00Z' },
  ] }], running: false },
  { name: 'plugin setup', requests: [pluginSetup], running: false },
  { name: 'terminal plugin setup', requests: [{ ...pluginSetup, terminal: true }], running: true },
  { name: 'independent interactive-view permission', requests: [{ kind: 'permission', toolName: 'Write',
    metadata: { mcpApp: { clientId: 'view', serverId: 'calendar', title: 'Calendar' } } }], running: true },
  { name: 'plugin file grant', requests: [ghostGrant], running: false },
  { name: 'queued plugin file grants', requests: [ghostGrant, ghostGrant], running: false },
  { name: 'overlapping permission and issue confirmation',
    requests: [{ kind: 'permission', toolName: 'Write' }, issueConfirm], running: false },
  { name: 'input handoff reading', requests: [inputHandoff], running: false },
  { name: 'input handoff ready', requests: [{ ...inputHandoff, phase: 'ready',
    controls: [{ kind: 'text', id: 'reference', label: 'Reference' }] }], running: false },
  { name: 'input handoff finishing', requests: [{ ...inputHandoff, phase: 'finishing' }], running: false },
  { name: 'terminal input handoff', requests: [{ ...inputHandoff, phase: 'succeeded', terminal: true }], running: true },
])('projects a local side chat through $name, dismissal and completion', ({ name, requests, running, resumesOnFirstDismissal }) => {
  const parentId = 'interaction-parent';
  const sessionId = 'side-chat-' + name;
  const tab = { id: 'interaction-tab', kind: 'side-chat' as const, state: { sessionId, deviceId: null } };
  const labels = ['ccAgent.sidebar.status.running', 'chat.sideChat.title · ccAgent.sidebar.status.running'];
  const subscribe = () => () => {};
  const onInteractionRequest = vi.fn((_callback: (payload: unknown) => void) => subscribe());
  const onInteractionDismissed = vi.fn((_callback: (payload: unknown) => void) => subscribe());
  vi.stubGlobal('electronAPI', {
    maker: { onEvent: subscribe, onStatusChanged: subscribe, onInputProjection: subscribe, onInteractionRequest, onInteractionDismissed },
    deviceLink: { onRemotePush: subscribe, onStatusChanged: subscribe, onPresenceChanged: subscribe },
    localDb: { messages: { onCreated: subscribe, onDeleted: subscribe, onErrorPersisted: subscribe } },
  });
  const update = (isRunning: boolean) => makerChatStore.__applyStatusUpdateForTest(sessionId, {
    sessionId, isRunning, status: isRunning ? 'Working' : 'Done', tokenUsage: 0, contextTokens: 0, contextWindow: 0,
  });
  try {
    makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false });
    const [[receiveRequest]] = onInteractionRequest.mock.calls;
    const [[dismissRequest]] = onInteractionDismissed.mock.calls;
    importTabSnapshot({ sessionId: parentId, tabs: [tab], activeTabId: null, persistable: false });
    render(<>
      <ParentSideChatRunningIndicator sessionId={parentId} />
      <TabStrip tabs={[tab]} activeTabId={null} onActivate={vi.fn()} onClose={vi.fn()} onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }} />
    </>);

    const expectRunning = (expected: boolean) => {
      for (const label of labels) expect(Boolean(screen.queryByRole('img', { name: label }))).toBe(expected);
    };
    expectRunning(false);
    act(() => update(true));
    expectRunning(true);
    requests.forEach((request, index) => {
      act(() => receiveRequest({ sessionId, request: { ...request, requestId: String(index) } }));
      expectRunning(running);
    });
    act(() => dismissRequest({ sessionId, requestId: 'other', reason: 'resolved' }));
    expectRunning(running);
    requests.forEach((_, index) => {
      act(() => dismissRequest({ sessionId, requestId: String(index), reason: 'resolved' }));
      expectRunning(index === requests.length - 1 || running || resumesOnFirstDismissal === true);
    });
    act(() => update(false));
    expectRunning(false);
  } finally {
    cleanup();
    invalidateSessionCaches();
    makerChatStore.__teardownGlobalListeners();
    vi.unstubAllGlobals();
  }
});

it('keeps the parent task running hint when the whole right sidebar detaches', async () => {
  const parentId = 'detached-side-chat-parent';
  const sessionId = 'detached-side-chat-child';
  const tab = { id: 'detached-side-chat-tab', kind: 'side-chat', state: { sessionId, deviceId: null } };
  const label = 'chat.sideChat.title · ccAgent.sidebar.status.running';
  const list = vi.fn().mockResolvedValue({ tabs: [tab], activeTabId: tab.id, persistable: true });
  vi.stubGlobal('electronAPI', { localDb: { rightSidebarTabs: { list } } });
  const update = (isRunning: boolean) => makerChatStore.__applyStatusUpdateForTest(sessionId, {
    sessionId, isRunning, status: isRunning ? 'Working' : 'Done', tokenUsage: 0, contextTokens: 0, contextWindow: 0,
  });
  try {
    await ensureHydrated(parentId);
    const view = render(<ParentSideChatRunningIndicator sessionId={parentId} />);
    act(() => update(true));
    expect(screen.getByRole('img', { name: label })).toBeTruthy();

    act(() => resetCachesForHostTransition());
    expect(getBucket(parentId).hydrated).toBe(false);
    expect(screen.getByRole('img', { name: label })).toBeTruthy();
    act(() => update(false));
    expect(screen.queryByRole('img', { name: label })).toBeNull();
    act(() => update(true));
    view.unmount();
    render(<ParentSideChatRunningIndicator sessionId={parentId} />);
    expect(screen.getByRole('img', { name: label })).toBeTruthy();
    expect(list).toHaveBeenCalledOnce();

    let resolveEarlierList!: (result: { tabs: typeof tab[]; activeTabId: string }) => void;
    list.mockImplementationOnce(() => new Promise(resolve => { resolveEarlierList = resolve; }));
    const earlierRefresh = refreshSessionFromDb(parentId);
    list.mockResolvedValueOnce({ tabs: [], activeTabId: null, persistable: true });
    await act(() => refreshSessionFromDb(parentId));
    resolveEarlierList({ tabs: [tab], activeTabId: tab.id });
    await act(() => earlierRefresh);
    expect(getBucket(parentId).hydrated).toBe(false);
    expect(screen.queryByRole('img', { name: label })).toBeNull();

    await act(() => refreshSessionFromDb(parentId));
    expect(getBucket(parentId).hydrated).toBe(false);
    expect(screen.getByRole('img', { name: label })).toBeTruthy();
    act(() => resetCachesForHostTransition());
    await act(() => ensureHydrated(parentId));
    expect(getBucket(parentId).hydrated).toBe(true);
    expect(screen.getByRole('img', { name: label })).toBeTruthy();
  } finally {
    cleanup();
    invalidateSessionCaches();
    act(() => update(false));
    vi.unstubAllGlobals();
  }
});

it.each(['attached', 'detached'] as const)('restores %s side-chat links only when the account boundary rolls back', async (host) => {
  const parentId = 'account-parent';
  const sessionId = 'account-side-chat';
  const tab = { id: 'account-tab', kind: 'side-chat' as const, state: { sessionId, deviceId: null } };
  const label = 'chat.sideChat.title · ccAgent.sidebar.status.running';
  const result = { tabs: [tab], activeTabId: tab.id, persistable: true };
  const list = vi.fn().mockResolvedValue(result);
  vi.stubGlobal('electronAPI', { localDb: { rightSidebarTabs: { list } } });
  const update = (isRunning: boolean) => makerChatStore.__applyStatusUpdateForTest(sessionId, {
    sessionId, isRunning, status: isRunning ? 'Working' : 'Done', tokenUsage: 0, contextTokens: 0, contextWindow: 0,
  });
  try {
    setDataOwnerGeneration('original', 1);
    await ensureHydrated(parentId);
    if (host === 'detached') resetCachesForHostTransition();
    render(<ParentSideChatRunningIndicator sessionId={parentId} />);
    act(() => update(true));
    expect(screen.getByRole('img', { name: label })).toBeTruthy();

    let finishOldRefresh!: (value: typeof result) => void;
    list.mockImplementationOnce(() => new Promise(resolve => { finishOldRefresh = resolve; }));
    const stale = refreshSessionFromDb(parentId);
    act(() => setDataOwnerGeneration(null, 2, true));
    expect(screen.queryByRole('img', { name: label })).toBeNull();
    act(() => setDataOwnerGeneration('original', 1));
    expect(screen.getByRole('img', { name: label })).toBeTruthy();

    act(() => setDataOwnerGeneration(null, 2, true));
    act(() => setDataOwnerGeneration(null, 2));
    expect(screen.queryByRole('img', { name: label })).toBeNull();
    act(() => setDataOwnerGeneration('different', 3));
    finishOldRefresh(result);
    await act(() => stale);
    expect(screen.queryByRole('img', { name: label })).toBeNull();

    list.mockResolvedValue({ tabs: [], activeTabId: null, persistable: true });
    await act(() => ensureHydrated(parentId));
    expect(screen.queryByRole('img', { name: label })).toBeNull();
  } finally {
    cleanup();
    invalidateSessionCaches();
    update(false);
    setDataOwnerGeneration(null, 0);
    vi.unstubAllGlobals();
  }
});

it('replays a detached tab change received during an account rollback', async () => {
  const parentId = 'rollback-refresh-parent';
  const sessionId = 'rollback-refresh-side-chat';
  const tab = { id: 'rollback-refresh-tab', kind: 'side-chat' as const, state: { sessionId, deviceId: null } };
  const label = 'chat.sideChat.title · ccAgent.sidebar.status.running';
  const list = vi.fn().mockResolvedValue({ tabs: [tab], activeTabId: tab.id, persistable: true });
  const onChanged = vi.fn((_callback: (event: { sessionId: string }) => void) => () => {});
  const update = (isRunning: boolean) => makerChatStore.__applyStatusUpdateForTest(sessionId, {
    sessionId, isRunning, status: isRunning ? 'Working' : 'Done', tokenUsage: 0, contextTokens: 0, contextWindow: 0,
  });
  vi.stubGlobal('electronAPI', { localDb: { rightSidebarTabs: { list, onChanged } } });
  vi.useFakeTimers();
  try {
    setDataOwnerGeneration('original', 1);
    await ensureHydrated(parentId);
    const [[tabsChanged]] = onChanged.mock.calls;
    resetCachesForHostTransition();
    render(<ParentSideChatRunningIndicator sessionId={parentId} />);
    act(() => update(true));
    expect(screen.queryByRole('img', { name: label })).toBeTruthy();

    act(() => setDataOwnerGeneration(null, 2, true));
    list.mockResolvedValue({ tabs: [], activeTabId: null, persistable: true });
    tabsChanged({ sessionId: parentId });
    await act(() => vi.advanceTimersByTimeAsync(200));
    act(() => setDataOwnerGeneration('original', 1));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.queryByRole('img', { name: label })).toBeNull();
  } finally {
    cleanup();
    _resetStore();
    update(false);
    setDataOwnerGeneration(null, 0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('aggregates only running remote follow-ups on the parent task device', () => {
  const parentId = 'remote-parent';
  const label = 'chat.sideChat.title · ccAgent.sidebar.status.running';
  importTabSnapshot({ sessionId: parentId, activeTabId: null, persistable: false, tabs: [
    { id: 'one', kind: 'side-chat', state: { sessionId: 'first', deviceId: 'studio' } },
    { id: 'two', kind: 'side-chat', state: { sessionId: 'second', deviceId: 'studio' } },
    { id: 'other', kind: 'side-chat', state: { sessionId: 'first', deviceId: 'laptop' } },
  ] });
  const expectRunning = (running: boolean) => {
    expect(Boolean(screen.queryByRole('img', { name: label }))).toBe(running);
  };
  try {
    render(<ParentSideChatRunningIndicator sessionId={parentId} deviceId="studio" />);
    act(() => applyRemoteSessionActivity('laptop', { sessionId: 'first', phase: 'running' }));
    expectRunning(false);
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'first', phase: 'running' }));
    expectRunning(true);
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'second', phase: 'running' }));
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'first', phase: 'needs-interaction' }));
    expectRunning(true);
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'second', phase: 'error', attention: true }));
    expectRunning(false);
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'first', phase: 'running' }));
    expectRunning(true);
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'first', phase: 'completed', attention: true }));
    expectRunning(false);
  } finally {
    cleanup();
    invalidateSessionCaches();
    clearRemoteSessionActivity();
  }
});

describe('TabStrip 中键关闭 tab', () => {
  it('renders the collaboration tab fallback label when the plugin is not registered', () => {
    renderStrip();
    expect(screen.getByText(LABEL_ORCA)).toBeTruthy();
  });

  it('中键(button === 1)关闭被点击的 tab,并传入正确的 tab id', () => {
    const { onClose, onActivate } = renderStrip();
    fireAux(pillFor(LABEL_FILE), 1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('tab-file');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('中键关闭第二个 tab 时传入的是它自己的 id(而非首个)', () => {
    const { onClose } = renderStrip();
    fireAux(pillFor(LABEL_WEB), 1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('tab-web');
  });

  it('右键(button === 2)不关闭 tab —— 右键仍归右键菜单', () => {
    const { onClose } = renderStrip();
    fireAux(pillFor(LABEL_FILE), 2);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('TabStrip 拖拽重排', () => {
  it('activates a group topic after slight pointer movement but not after a drag', () => {
    vi.useFakeTimers();
    try {
      const onActivate = vi.fn();
      const topic = { id: 'topic', kind: 'group-thread', state: null } as const;
      render(
        <StripWithMenu
          tabs={[...TABS, topic]}
          activeTabId={null}
          onActivate={onActivate}
          onClose={vi.fn()}
          onReorder={vi.fn()}
        />,
      );
      const button = screen.getByRole('button', { name: 'bots.groupChat.server.topic' });
      const sortable = Sortable.get(button.closest('[data-sortable-id]')!.parentElement!);
      const pointer = (type: string, clientX: number, buttons: number) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, buttons });
        Object.defineProperty(event, 'pointerType', { value: 'mouse' });
        fireEvent(button, event);
      };
      const gesture = (movement: number) => {
        pointer('pointerdown', 100, 1);
        pointer('pointermove', 100 + movement, 1);
        act(() => vi.advanceTimersByTime(1));
        const dragging = Sortable.active === sortable;
        pointer('pointerup', 100 + movement, 0);
        fireEvent.click(button);
        return dragging;
      };

      expect(gesture(5)).toBe(false);
      expect(onActivate).toHaveBeenCalledExactlyOnceWith('topic');
      expect(gesture(12)).toBe(true);
      expect(onActivate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drop 后按新顺序上报全部 tab id,并让 React 保持 DOM 唯一写入者', () => {
    const { onReorder } = renderStrip();
    const firstRow = document.querySelector<HTMLElement>('[data-sortable-id="tab-file"]');
    const list = firstRow?.parentElement;
    if (!firstRow || !list) throw new Error('sortable tab list not found');

    const sortable = Sortable.get(list);
    const onEnd = sortable?.option('onEnd') as ((evt: SortableEvent) => void) | undefined;
    if (!onEnd) throw new Error('Sortable onEnd handler not found');

    list.appendChild(firstRow);
    act(() => {
      onEnd({ item: firstRow, from: list, oldIndex: 0, newIndex: 2 } as SortableEvent);
    });

    expect(onReorder).toHaveBeenCalledWith(['tab-web', 'tab-orca', 'tab-file']);
    expect(Array.from(list.children).map((row) => row.getAttribute('data-sortable-id'))).toEqual([
      'tab-file',
      'tab-web',
      'tab-orca',
    ]);
  });

  it('关闭按钮不作为拖拽起点', () => {
    renderStrip();
    const close = screen.getAllByRole('button', {
      name: 'rightSidebar.tabs.tabCloseAria',
    })[0];
    expect(close?.hasAttribute('data-no-drag')).toBe(true);
  });
});

describe('TabStrip 未知 kind 前向兼容(2026-07-09 React #130 事故回归)', () => {
  const UNKNOWN_TAB = {
    id: 'tab-future',
    kind: 'kind-from-future-version',
    state: null,
  } as unknown as TabState;
  const LABEL_UNKNOWN = 'rightSidebar.tabs.kinds.unknown';

  it('未知 kind 的 tab 正常渲染为「未知标签页」pill,不抛 React #130', () => {
    render(
      <TabStrip
        tabs={[...TABS, UNKNOWN_TAB]}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
      />,
    );
    expect(screen.getByText(LABEL_FILE)).toBeTruthy();
    expect(screen.getByText(LABEL_UNKNOWN)).toBeTruthy();
  });

  it('未知 kind 的 tab 可以被关闭(用户能自行清掉新版本留下的 tab)', () => {
    const onClose = vi.fn();
    render(
      <TabStrip
        tabs={[UNKNOWN_TAB]}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={onClose}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
      />,
    );
    fireAux(pillFor(LABEL_UNKNOWN), 1);
    expect(onClose).toHaveBeenCalledWith('tab-future');
  });
});
