// @vitest-environment jsdom
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';

import { Tooltip } from '@/components/ui/tooltip';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { resetTaskTagCatalogCache } from '@/features/task-tags/taskTagEvents';
import type { DeviceLinkConnectionStatus, Session } from '@/lib/ccAgent.types';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { sessionsStore } from '@/lib/sessionsStore';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import type {
  ConversationSearchResultItem,
  ConversationSearchSessionSummary,
  ConversationSearchStatusFilter,
} from '../../../../../shared/conversationSearch';
import {
  ConversationSearchBox,
  SearchResultsBody,
  useConversationSearch,
} from '../ConversationSearchBox';
import { setSearchDraft } from '../conversationSearchDraft';
import {
  buildFallbackSessionFromSearchSummary,
  CONVERSATION_SEARCH_KEEPALIVE_SELECTOR,
  createSearchResultTaskMenuActions,
} from '../SearchResultTaskMenu';
import {
  SPLIT_GROUP_SESSION_LINK_MIME,
  SPLIT_GROUP_SESSION_MIME,
} from '../../splitGroupDnd';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  searchConversations: vi.fn(),
  hostSharedTask: vi.fn(),
  accountSharedTask: vi.fn(),
  deviceLinkInvoke: vi.fn(),
  deviceLinkOpenLink: vi.fn(),
  deviceLinkCloseLink: vi.fn(),
  openSessionInNewWindow: vi.fn(),
  openSessionInNewWindowIfDroppedOutside: vi.fn(),
  beginSessionDragPreview: vi.fn(),
  endSessionDragPreview: vi.fn(),
  worktreeRemovalPreview: vi.fn(),
  taskTagsExecute: vi.fn(),
  writeClipboard: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  openSideChatTab: vi.fn(async () => true),
}));

vi.mock('@/features/right-sidebar/lib/openSideChatTab', () => ({
  openSideChatTab: mocks.openSideChatTab,
}));

vi.mock('@/lib/conversationSearchService', () => ({
  searchConversations: (...args: unknown[]) => mocks.searchConversations(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string) => key === 'chat.sideChat.title' ? 'sideChat' : (key.split('.').at(-1) ?? key),
  }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'owner-1', isAuthenticated: true }),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map(), subscribeAll: () => () => {}, stopSession: vi.fn() },
}));

vi.mock('@/lib/sessionService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sessionService')>();
  return {
    ...actual,
    get: mocks.getSession,
  };
});

vi.mock('@/lib/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError,
  },
}));

function makeSummary(
  overrides: Partial<ConversationSearchSessionSummary> = {},
): ConversationSearchSessionSummary {
  return {
    id: 'task-1',
    title: 'Deploy search feature',
    workingDir: '/repo/cindy',
    workspaceKind: 'project',
    agentKind: 'cc',
    status: 'active',
    userSendAt: '2026-09-01T10:00:00.000Z',
    updatedAt: '2026-09-01T10:00:00.000Z',
    createdAt: '2026-09-01T09:00:00.000Z',
    _count: { messages: 4 },
    ...overrides,
  };
}

function makeResult(
  summaryOverrides: Partial<ConversationSearchSessionSummary> = {},
  itemOverrides: Partial<ConversationSearchResultItem> = {},
): ConversationSearchResultItem {
  return {
    session: makeSummary(summaryOverrides),
    matchKind: 'title',
    titleMatchIndices: [0, 1, 2, 3, 4, 5],
    titleScore: 1,
    contentHit: null,
    contentHits: [],
    rankScore: 1,
    ...itemOverrides,
  };
}

function renderSearchResults({
  results,
  liveSessions = [],
  remoteStatuses = {},
  statusFilter = 'all',
  onSelect = vi.fn(),
  onAction = vi.fn(),
  onRename = vi.fn(),
  onTogglePin = vi.fn(),
  onMoveSession = vi.fn(),
}: {
  results: ConversationSearchResultItem[];
  liveSessions?: Session[];
  remoteStatuses?: Record<string, DeviceLinkConnectionStatus>;
  statusFilter?: ConversationSearchStatusFilter;
  onSelect?: ReturnType<typeof vi.fn>;
  onAction?: ReturnType<typeof vi.fn>;
  onRename?: ReturnType<typeof vi.fn>;
  onTogglePin?: ReturnType<typeof vi.fn>;
  onMoveSession?: ReturnType<typeof vi.fn>;
}) {
  const liveByKey = new Map(
    liveSessions.map((session) => [`${session.deviceLinkDeviceId ?? ''}:${session.id}`, session]),
  );
  const taskMenu = createSearchResultTaskMenuActions({
    resolveSession: (summary) =>
      liveByKey.get(`${summary.deviceLinkDeviceId ?? ''}:${summary.id}`) ?? null,
    getRemoteConnectionStatus: (deviceId) => remoteStatuses[deviceId] ?? null,
    onAction,
    onRename,
    onTogglePin,
    onMoveSession,
    projectOptions: [],
  });
  const renderWith = (nextResults: ConversationSearchResultItem[]) => (
    <MemoryRouter>
      <Tooltip.Provider>
        <SearchResultsBody
          trimmed="Deploy"
          status="done"
          results={nextResults}
          statusFilter={statusFilter}
          taskMenu={taskMenu}
          onSelect={onSelect}
        />
      </Tooltip.Provider>
    </MemoryRouter>
  );
  const view = render(renderWith(results));
  return {
    view,
    rerenderResults: (nextResults: ConversationSearchResultItem[]) => view.rerender(renderWith(nextResults)),
    onSelect,
    onAction,
    onRename,
    onTogglePin,
    onMoveSession,
  };
}

beforeEach(() => {
  __resetInstalledGhostsStoreForTest();
  resetTaskTagCatalogCache();
  remoteProjectsStore.clear();
  setSearchDraft('');
  setDataOwnerGeneration('owner-1');
  vi.clearAllMocks();

  mocks.hostSharedTask.mockResolvedValue({ available: false, detail: null });
  mocks.accountSharedTask.mockResolvedValue([]);
  mocks.deviceLinkInvoke.mockResolvedValue(null);
  mocks.deviceLinkOpenLink.mockResolvedValue(undefined);
  mocks.deviceLinkCloseLink.mockResolvedValue(undefined);
  mocks.openSideChatTab.mockResolvedValue(true);
  mocks.openSessionInNewWindow.mockResolvedValue(undefined);
  mocks.openSessionInNewWindowIfDroppedOutside.mockResolvedValue(false);
  mocks.beginSessionDragPreview.mockResolvedValue(undefined);
  mocks.endSessionDragPreview.mockReturnValue(undefined);
  mocks.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: false, dirty: false });
  mocks.taskTagsExecute.mockResolvedValue({ tags: [], sessions: [] });
  mocks.writeClipboard.mockResolvedValue(undefined);
  mocks.getSession.mockResolvedValue(null);
  mocks.searchConversations.mockResolvedValue({
    query: '',
    results: [],
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
  });

  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: mocks.writeClipboard },
  });
  Object.assign(window, {
    electronAPI: {
      platform: 'darwin',
      worktreeRemovalPreview: mocks.worktreeRemovalPreview,
      maker: {
        openSessionInNewWindow: mocks.openSessionInNewWindow,
        openSessionInNewWindowIfDroppedOutside: mocks.openSessionInNewWindowIfDroppedOutside,
        beginSessionDragPreview: mocks.beginSessionDragPreview,
        endSessionDragPreview: mocks.endSessionDragPreview,
      },
      sharedTask: {
        host: mocks.hostSharedTask,
        account: mocks.accountSharedTask,
      },
      deviceLink: {
        invoke: mocks.deviceLinkInvoke,
        openLink: mocks.deviceLinkOpenLink,
        closeLink: mocks.deviceLinkCloseLink,
      },
      localDb: {
        taskTags: {
          execute: mocks.taskTagsExecute,
        },
      },
      ghosts: {
        listSync: () => ({ ghosts: [] }),
        onChanged: () => () => {},
        runtimePlugins: async () => ({}),
        listControlPointCandidates: async () => [],
      },
    },
  });
});

afterEach(() => {
  cleanup();
  remoteProjectsStore.clear();
});

describe('SearchResultTaskMenu', () => {
  it('opens the standard task menu when right-clicking a row or nested content hit without navigating', async () => {
    const hit = {
      messageId: 'msg-1',
      messageClientId: 'client-1',
      role: 'assistant' as const,
      createdAt: '2026-09-01T10:00:00.000Z',
      snippet: null,
      preview: 'Deploy preview snippet',
      score: 1,
      ftsRank: 1,
      vectorRank: null,
    };
    const item = makeResult({}, { matchKind: 'both', contentHit: hit, contentHits: [hit] });
    const live = buildFallbackSessionFromSearchSummary(item.session);
    const { onSelect } = renderSearchResults({ results: [item], liveSessions: [live] });

    const hitButton = screen.getByRole('button', { name: /Deploy preview snippet/ });
    fireEvent.contextMenu(hitButton, { clientX: 120, clientY: 90 });

    const menu = await screen.findByRole('menu');
    const labels = Array.from(menu.querySelectorAll('[role="menuitem"]')).map(
      (node) => node.textContent,
    );
    expect(labels).toEqual([
      'pin',
      'markAsUnread',
      'rename',
      'muteNotifications',
      'copySessionLink',
      'title',
      'moveToProject',
      'exportShare',
      'sideChat',
      'openInNewWindowopenInNewWindowShortcutMac',
      'archived',
      'delete',
    ]);
    expect(onSelect).not.toHaveBeenCalled();
    expect(mocks.worktreeRemovalPreview).toHaveBeenCalledWith('task-1');
  });

  it('passes hydrated remote parent metadata to side chat for an uncached remote search hit', async () => {
    const pinSpy = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    const item = makeResult({
      id: 'same-id',
      title: 'Deploy remote search task',
      deviceLinkDeviceId: 'dev-remote',
      deviceLinkDeviceName: 'Studio',
    });
    const remoteParent = {
      ...buildFallbackSessionFromSearchSummary(item.session, 'connected'),
      id: item.session.id,
      source: 'desktop',
      status: 'active',
    } as Session;
    mocks.deviceLinkInvoke.mockResolvedValue(remoteParent);
    renderSearchResults({ results: [item], remoteStatuses: { 'dev-remote': 'connected' } });

    const row = document.querySelector('[data-session-id="same-id"]') as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 45, clientY: 75 });
    await waitFor(() => expect(mocks.deviceLinkInvoke).toHaveBeenCalledWith(
      'dev-remote', 'local-db:sessions:get', ['same-id'],
    ));
    expect(pinSpy).not.toHaveBeenCalled();
    const sideChat = await screen.findByRole('menuitem', { name: 'sideChat' });
    await waitFor(() => expect(sideChat.getAttribute('data-disabled')).not.toBe('true'));
    fireEvent.click(sideChat);

    await waitFor(() => expect(mocks.openSideChatTab).toHaveBeenCalledWith('same-id', {
      deviceId: 'dev-remote',
      activateTargetSession: true,
      parentSession: expect.objectContaining({
        id: 'same-id',
        status: 'active',
        deviceLinkDeviceId: 'dev-remote',
      }),
    }));
  });

  it('excludes companion canonical and history private chats while allowing companion channel tasks', async () => {
    const canonical = makeResult({
      id: 'bot-canonical',
      title: 'Deploy canonical chat',
      source: 'bot',
      companion: { id: 'bot-1', name: 'Melody', role: 'canonical', readOnly: false },
    });
    const history = makeResult({
      id: 'bot-history',
      title: 'Deploy archived chat',
      status: 'archived',
      source: 'bot',
      companion: { id: 'bot-1', name: 'Melody', role: 'history', readOnly: true },
    });
    const channel = makeResult({
      id: 'bot-channel',
      title: 'Deploy channel task',
      source: 'bot',
      companion: { id: 'bot-1', name: 'Melody', role: 'channel', readOnly: false },
    });

    renderSearchResults({
      results: [canonical, history, channel],
      liveSessions: [
        buildFallbackSessionFromSearchSummary(canonical.session),
        buildFallbackSessionFromSearchSummary(history.session),
        buildFallbackSessionFromSearchSummary(channel.session),
      ],
    });

    for (const id of ['bot-canonical', 'bot-history']) {
      const row = document.querySelector(`[data-session-id="${id}"]`) as HTMLElement;
      fireEvent.contextMenu(row, { clientX: 40, clientY: 40 });
      expect(screen.queryByRole('menu')).toBeNull();
    }

    const channelRow = document.querySelector('[data-session-id="bot-channel"]') as HTMLElement;
    fireEvent.contextMenu(channelRow, { clientX: 40, clientY: 40 });
    expect(await screen.findByRole('menu')).toBeTruthy();
  });

  it('dispatches pin, archive, delete, unarchive, open in new window, and deep-link copy actions', async () => {
    const activeItem = makeResult({ id: 'task-active', title: 'Deploy active' });
    const archivedItem = makeResult({
      id: 'task-archived',
      title: 'Deploy archived',
      status: 'archived',
    });
    const activeSession = buildFallbackSessionFromSearchSummary(activeItem.session);
    const archivedSession = buildFallbackSessionFromSearchSummary(archivedItem.session);

    const { onAction, onTogglePin } = renderSearchResults({
      results: [activeItem, archivedItem],
      liveSessions: [activeSession, archivedSession],
    });

    const activeRow = document.querySelector('[data-session-id="task-active"]') as HTMLElement;
    fireEvent.contextMenu(activeRow, { clientX: 40, clientY: 40 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'pin' }));
    expect(onTogglePin).toHaveBeenCalledWith('task-active', false, activeSession);

    fireEvent.contextMenu(activeRow, { clientX: 40, clientY: 40 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'archived' }));
    expect(onAction).toHaveBeenCalledWith('task-active', 'archive', activeSession);

    fireEvent.contextMenu(activeRow, { clientX: 40, clientY: 40 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'delete' }));
    expect(onAction).toHaveBeenCalledWith('task-active', 'delete', activeSession);

    fireEvent.contextMenu(activeRow, { clientX: 40, clientY: 40 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'openInNewWindow' }));
    expect(mocks.openSessionInNewWindow).toHaveBeenCalledWith('task-active', undefined);

    fireEvent.contextMenu(activeRow, { clientX: 40, clientY: 40 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'copySessionLink' }));
    await waitFor(() =>
      expect(mocks.writeClipboard).toHaveBeenCalledWith(buildSessionDeepLink('task-active')),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith('copied');

    const archivedRow = document.querySelector('[data-session-id="task-archived"]') as HTMLElement;
    fireEvent.contextMenu(archivedRow, { clientX: 40, clientY: 80 });
    expect(screen.queryByRole('menuitem', { name: 'moveToProject' })).toBeNull();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'unarchive' }));
    expect(onAction).toHaveBeenCalledWith('task-archived', 'unarchive', archivedSession);
  });

  it('supports inline rename, cancels on Escape, commits on Enter, and clears stale title highlights', async () => {
    const item = makeResult({ id: 'task-rename', title: 'Deploy search feature' });
    const onRenameSpy = vi.fn();

    function RenameHarness() {
      const [live, setLive] = useState<Session>(() =>
        buildFallbackSessionFromSearchSummary(item.session),
      );
      const taskMenu = createSearchResultTaskMenuActions({
        resolveSession: (summary) => (summary.id === live.id ? live : null),
        onAction: vi.fn(),
        onRename: async (sessionId, newTitle, session) => {
          onRenameSpy(sessionId, newTitle, session);
          setLive((prev) => ({ ...prev, title: newTitle }));
          return true;
        },
        onTogglePin: vi.fn(),
      });
      return (
        <MemoryRouter>
          <Tooltip.Provider>
            <SearchResultsBody
              trimmed="Deploy"
              status="done"
              results={[item]}
              taskMenu={taskMenu}
              onSelect={vi.fn()}
            />
          </Tooltip.Provider>
        </MemoryRouter>
      );
    }

    render(<RenameHarness />);
    const row = document.querySelector('[data-session-id="task-rename"]') as HTMLElement;
    expect(row.querySelector('mark')?.textContent).toBe('Deploy');

    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'rename' }));
    const cancelInput = screen.getByRole('textbox') as HTMLInputElement;
    expect(cancelInput.value).toBe('Deploy search feature');
    fireEvent.change(cancelInput, { target: { value: 'Temporary draft' } });
    fireEvent.keyDown(cancelInput, { key: 'Escape' });
    expect(onRenameSpy).not.toHaveBeenCalled();

    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'rename' }));
    const commitInput = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(commitInput, { target: { value: 'Shipped search menu' } });
    fireEvent.keyDown(commitInput, { key: 'Enter' });

    expect(onRenameSpy).toHaveBeenCalledWith(
      'task-rename',
      'Shipped search menu',
      expect.objectContaining({ id: 'task-rename' }),
    );
    expect(screen.getByText('Shipped search menu')).toBeTruthy();
    expect(row.querySelector('mark')).toBeNull();
  });

  it('pins remote origin on right-click and enforces offline write-block and shared-guest gates', async () => {
    const pinSpy = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    const onlineRemote = makeResult({
      id: 'remote-online',
      title: 'Deploy on Studio',
      deviceLinkDeviceId: 'dev-online',
      deviceLinkDeviceName: 'Studio',
    });
    const offlineRemote = makeResult({
      id: 'remote-offline',
      title: 'Deploy offline',
      deviceLinkDeviceId: 'dev-offline',
      deviceLinkDeviceName: 'Offline Mac',
    });
    const sharedPeer = sharedTaskHostPeer('share-1', 'dev-host');
    const sharedGuest = makeResult({
      id: 'remote-shared',
      title: 'Deploy shared task',
      deviceLinkDeviceId: sharedPeer,
      deviceLinkDeviceName: 'Teammate Mac',
    });

    renderSearchResults({
      results: [onlineRemote, offlineRemote, sharedGuest],
      liveSessions: [
        buildFallbackSessionFromSearchSummary(onlineRemote.session, 'connected'),
        buildFallbackSessionFromSearchSummary(offlineRemote.session, 'disconnected'),
        buildFallbackSessionFromSearchSummary(sharedGuest.session, 'connected'),
      ],
      remoteStatuses: {
        'dev-online': 'connected',
        'dev-offline': 'disconnected',
      },
    });

    const onlineRow = document.querySelector('[data-session-id="remote-online"]') as HTMLElement;
    fireEvent.contextMenu(onlineRow, { clientX: 40, clientY: 40 });
    expect(pinSpy).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'openInNewWindow' }));
    expect(mocks.openSessionInNewWindow).toHaveBeenCalledWith('remote-online', 'dev-online');
    expect(pinSpy).not.toHaveBeenCalled();

    const offlineRow = document.querySelector('[data-session-id="remote-offline"]') as HTMLElement;
    fireEvent.contextMenu(offlineRow, { clientX: 40, clientY: 80 });
    await screen.findByRole('menu');
    for (const name of ['pin', 'rename', 'openInNewWindow', 'archived', 'delete']) {
      expect(screen.getByRole('menuitem', { name }).getAttribute('aria-disabled')).toBe('true');
    }
    expect(
      screen.getByRole('menuitem', { name: 'copySessionLink' }).getAttribute('aria-disabled'),
    ).not.toBe('true');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    mocks.worktreeRemovalPreview.mockClear();
    const sharedRow = document.querySelector('[data-session-id="remote-shared"]') as HTMLElement;
    fireEvent.contextMenu(sharedRow, { clientX: 40, clientY: 120 });
    const guestMenu = await screen.findByRole('menu');
    const guestLabels = Array.from(guestMenu.querySelectorAll('[role="menuitem"]')).map(
      (node) => node.textContent,
    );
    expect(guestLabels).toEqual(['copySessionLink', 'leaveShort']);
    expect(mocks.worktreeRemovalPreview).not.toHaveBeenCalled();
  });

  it('blocks mutations while out-of-window hydration is pending and unlocks with authoritative state', async () => {
    const outOfWindow = makeResult({ id: 'old-local', title: 'Deploy legacy task' });
    let resolveSession!: (session: Session | null) => void;
    mocks.getSession.mockReturnValueOnce(
      new Promise<Session | null>((resolve) => {
        resolveSession = resolve;
      }),
    );

    const { onTogglePin, onAction } = renderSearchResults({ results: [outOfWindow], liveSessions: [] });
    const row = document.querySelector('[data-session-id="old-local"]') as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });

    await screen.findByRole('status');
    expect(screen.getByRole('status').textContent).toBe('loading');
    for (const name of [
      'pin',
      'rename',
      'muteNotifications',
      'moveToProject',
      'sideChat',
      'openInNewWindow',
      'archived',
      'delete',
    ]) {
      expect(screen.getByRole('menuitem', { name }).getAttribute('aria-disabled')).toBe('true');
    }
    expect(screen.queryByRole('menuitem', { name: 'exportShare' })).toBeNull();
    expect(
      screen.getByRole('menuitem', { name: 'copySessionLink' }).getAttribute('aria-disabled'),
    ).not.toBe('true');

    fireEvent.click(screen.getByRole('menuitem', { name: 'pin' }));
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();

    await act(async () => {
      resolveSession({
        ...buildFallbackSessionFromSearchSummary(outOfWindow.session),
        pinnedAt: '2026-09-01T12:00:00.000Z',
        notificationsMuted: true,
        remoteHostId: 'ssh-prod',
      });
    });

    const unpinItem = await screen.findByRole('menuitem', { name: 'unpin' });
    expect(unpinItem.getAttribute('aria-disabled')).not.toBe('true');
    expect(mocks.getSession).toHaveBeenCalledWith('old-local');
    expect(screen.getByRole('menuitem', { name: 'unmuteNotifications' }).getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.queryByRole('menuitem', { name: 'moveToProject' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'exportShare' })).toBeNull();
  });

  it('keeps out-of-window mutations disabled after hydration failure and recovers via retry', async () => {
    const outOfWindow = makeResult({ id: 'old-retry', title: 'Deploy flaky task' });
    mocks.getSession
      .mockRejectedValueOnce(new Error('db busy'))
      .mockResolvedValueOnce({
        ...buildFallbackSessionFromSearchSummary(outOfWindow.session),
        pinnedAt: '2026-09-02T00:00:00.000Z',
      });

    renderSearchResults({ results: [outOfWindow], liveSessions: [] });
    const row = document.querySelector('[data-session-id="old-retry"]') as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });

    const retryItem = await screen.findByRole('menuitem', { name: 'retry' });
    expect(screen.getByRole('menuitem', { name: 'pin' }).getAttribute('aria-disabled')).toBe('true');
    expect(
      screen.getByRole('menuitem', { name: 'copySessionLink' }).getAttribute('aria-disabled'),
    ).not.toBe('true');

    fireEvent.click(retryItem);
    const unpinItem = await screen.findByRole('menuitem', { name: 'unpin' });
    expect(unpinItem.getAttribute('aria-disabled')).not.toBe('true');
    expect(mocks.getSession).toHaveBeenCalledTimes(2);
  });

  it('syncs out-of-window remote archive/unarchive outcomes into results and leaves cancelled transitions intact', async () => {
    const remoteActive = makeResult({
      id: 'remote-oow-active',
      title: 'Deploy remote archive',
      status: 'active',
      deviceLinkDeviceId: 'dev-oow',
      deviceLinkDeviceName: 'Studio',
    });
    const remoteArchived = makeResult({
      id: 'remote-oow-archived',
      title: 'Deploy remote restore',
      status: 'archived',
      deviceLinkDeviceId: 'dev-oow',
      deviceLinkDeviceName: 'Studio',
    });
    mocks.deviceLinkInvoke.mockImplementation(async (_device, channel, [id]) => {
      if (channel !== 'local-db:sessions:get') return null;
      const target = id === remoteActive.session.id ? remoteActive.session : remoteArchived.session;
      return buildFallbackSessionFromSearchSummary(target, 'connected');
    });

    const activeView = renderSearchResults({
      results: [remoteActive],
      liveSessions: [],
      remoteStatuses: { 'dev-oow': 'connected' },
      statusFilter: 'active',
    });
    expect(document.querySelector('[data-session-id="remote-oow-active"]')).not.toBeNull();
    act(() => {
      const cancelled = remoteProjectsStore.beginPendingStatus('dev-oow', 'remote-oow-active', 'archived');
      remoteProjectsStore.rollbackPendingStatus(cancelled);
    });
    expect(document.querySelector('[data-session-id="remote-oow-active"]')).not.toBeNull();
    act(() => {
      const confirmed = remoteProjectsStore.beginPendingStatus('dev-oow', 'remote-oow-active', 'archived');
      remoteProjectsStore.completePendingStatus(confirmed, { status: 'archived', pinnedAt: null });
    });
    expect(document.querySelector('[data-session-id="remote-oow-active"]')).toBeNull();
    activeView.view.unmount();

    const allView = renderSearchResults({
      results: [remoteActive],
      liveSessions: [],
      remoteStatuses: { 'dev-oow': 'connected' },
      statusFilter: 'all',
    });
    act(() => {
      const confirmed = remoteProjectsStore.beginPendingStatus('dev-oow', 'remote-oow-active', 'archived');
      remoteProjectsStore.completePendingStatus(confirmed, { status: 'archived', pinnedAt: null });
    });
    const stayedRow = document.querySelector('[data-session-id="remote-oow-active"]') as HTMLElement;
    expect(stayedRow).not.toBeNull();
    fireEvent.contextMenu(stayedRow, { clientX: 50, clientY: 50 });
    expect(await screen.findByRole('menuitem', { name: 'unarchive' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'archived' })).toBeNull();
    allView.view.unmount();

    renderSearchResults({
      results: [remoteArchived],
      liveSessions: [],
      remoteStatuses: { 'dev-oow': 'connected' },
      statusFilter: 'archived',
    });
    expect(document.querySelector('[data-session-id="remote-oow-archived"]')).not.toBeNull();
    act(() => {
      const restored = remoteProjectsStore.beginPendingStatus('dev-oow', 'remote-oow-archived', 'active');
      remoteProjectsStore.completePendingStatus(restored, { status: 'active' });
    });
    expect(document.querySelector('[data-session-id="remote-oow-archived"]')).toBeNull();
  });

  it('removes deleted local/remote rows immediately and filters archived rows when statusFilter is active', () => {
    const localItem = makeResult({ id: 'local-del', title: 'Deploy local' });
    const remoteItem = makeResult({
      id: 'remote-del',
      title: 'Deploy remote',
      deviceLinkDeviceId: 'dev-b',
      deviceLinkDeviceName: 'Remote Box',
    });
    const archiveItem = makeResult({ id: 'local-arch', title: 'Deploy archive candidate' });

    renderSearchResults({
      results: [localItem, remoteItem, archiveItem],
      liveSessions: [],
      statusFilter: 'active',
    });

    expect(document.querySelector('[data-session-id="local-del"]')).not.toBeNull();
    expect(document.querySelector('[data-session-id="remote-del"]')).not.toBeNull();
    expect(document.querySelector('[data-session-id="local-arch"]')).not.toBeNull();

    act(() => {
      sessionsStore.patchLocal('local-del', { status: 'deleted' });
      remoteProjectsStore.applyPatch('dev-b', 'remote-del', { status: 'deleted' });
      sessionsStore.patchLocal('local-arch', { status: 'archived' });
    });

    expect(document.querySelector('[data-session-id="local-del"]')).toBeNull();
    expect(document.querySelector('[data-session-id="remote-del"]')).toBeNull();
    expect(document.querySelector('[data-session-id="local-arch"]')).toBeNull();
  });

  it('keeps deleted rows hidden when slower remote results replace the visible result list', () => {
    const localItem = makeResult({ id: 'local-del', title: 'Deploy local' });
    const remoteItem = makeResult({
      id: 'remote-del',
      title: 'Deploy remote',
      deviceLinkDeviceId: 'dev-b',
      deviceLinkDeviceName: 'Remote Box',
    });
    const slowRemote = makeResult({
      id: 'remote-late',
      title: 'Deploy remote late',
      deviceLinkDeviceId: 'dev-c',
      deviceLinkDeviceName: 'Remote Box 2',
    });

    const { rerenderResults } = renderSearchResults({
      results: [localItem, remoteItem],
      liveSessions: [],
    });

    act(() => {
      sessionsStore.patchLocal('local-del', { status: 'deleted' });
      remoteProjectsStore.applyPatch('dev-b', 'remote-del', { status: 'deleted' });
    });
    expect(document.querySelector('[data-session-id="local-del"]')).toBeNull();
    expect(document.querySelector('[data-session-id="remote-del"]')).toBeNull();

    act(() => {
      rerenderResults([localItem, remoteItem, slowRemote]);
    });

    expect(document.querySelector('[data-session-id="local-del"]')).toBeNull();
    expect(document.querySelector('[data-session-id="remote-del"]')).toBeNull();
    expect(document.querySelector('[data-session-id="remote-late"]')).not.toBeNull();
  });

  it('drops a stale local patch when its row leaves and later returns with new data', () => {
    const item = makeResult({ id: 'local-stale-patch', title: 'Deploy initial' });
    const other = makeResult({ id: 'local-stale-other', title: 'Deploy other' });
    const { rerenderResults } = renderSearchResults({ results: [item], liveSessions: [] });

    act(() => {
      sessionsStore.patchLocal('local-stale-patch', { title: 'Deploy T1' });
    });
    expect(document.querySelector('[data-session-id="local-stale-patch"]')?.textContent).toContain('T1');

    act(() => {
      rerenderResults([other]);
    });
    act(() => {
      sessionsStore.patchLocal('local-stale-patch', { title: 'Deploy T2' });
    });
    act(() => {
      rerenderResults([
        makeResult({ id: 'local-stale-patch', title: 'Deploy T2' }),
        other,
      ]);
    });

    const row = document.querySelector('[data-session-id="local-stale-patch"]');
    expect(row?.textContent).toContain('T2');
    expect(row?.textContent).not.toContain('T1');
  });

  it('drops a stale remote patch when its row leaves and later returns with new data', () => {
    const item = makeResult({
      id: 'remote-stale-patch',
      title: 'Deploy initial',
      deviceLinkDeviceId: 'dev-stale',
      deviceLinkDeviceName: 'Stale Box',
    });
    const other = makeResult({ id: 'remote-stale-other', title: 'Deploy other' });
    const { rerenderResults } = renderSearchResults({ results: [item], liveSessions: [] });

    act(() => {
      remoteProjectsStore.applyPatch('dev-stale', 'remote-stale-patch', { title: 'Deploy T1' });
    });
    expect(document.querySelector('[data-session-id="remote-stale-patch"]')?.textContent).toContain('T1');

    act(() => {
      rerenderResults([other]);
    });
    act(() => {
      remoteProjectsStore.applyPatch('dev-stale', 'remote-stale-patch', { title: 'Deploy T2' });
    });
    act(() => {
      rerenderResults([
        makeResult({
          id: 'remote-stale-patch',
          title: 'Deploy T2',
          deviceLinkDeviceId: 'dev-stale',
          deviceLinkDeviceName: 'Stale Box',
        }),
        other,
      ]);
    });

    const row = document.querySelector('[data-session-id="remote-stale-patch"]');
    expect(row?.textContent).toContain('T2');
    expect(row?.textContent).not.toContain('T1');
  });

  it('prefers fresh search results over stale patches after a missed mutation notification', () => {
    const localItem = makeResult({ id: 'local-missed-patch', title: 'Deploy T0' });
    const remoteItem = makeResult({
      id: 'remote-missed-patch',
      title: 'Deploy T0',
      deviceLinkDeviceId: 'dev-missed',
      deviceLinkDeviceName: 'Missed Box',
    });
    const { rerenderResults } = renderSearchResults({ results: [localItem, remoteItem], liveSessions: [] });

    act(() => {
      sessionsStore.patchLocal('local-missed-patch', { title: 'Deploy T1' });
      remoteProjectsStore.applyPatch('dev-missed', 'remote-missed-patch', { title: 'Deploy T1' });
    });
    expect(document.querySelector('[data-session-id="local-missed-patch"]')?.textContent).toContain('T1');
    expect(document.querySelector('[data-session-id="remote-missed-patch"]')?.textContent).toContain('T1');

    act(() => {
      rerenderResults([
        makeResult({ id: 'local-missed-patch', title: 'Deploy T2' }),
        makeResult({
          id: 'remote-missed-patch',
          title: 'Deploy T2',
          deviceLinkDeviceId: 'dev-missed',
          deviceLinkDeviceName: 'Missed Box',
        }),
      ]);
    });

    const localRow = document.querySelector('[data-session-id="local-missed-patch"]');
    const remoteRow = document.querySelector('[data-session-id="remote-missed-patch"]');
    expect(localRow?.textContent).toContain('T2');
    expect(localRow?.textContent).not.toContain('T1');
    expect(remoteRow?.textContent).toContain('T2');
    expect(remoteRow?.textContent).not.toContain('T1');
  });

  it('restores a deleted local row after it becomes active while temporarily absent', () => {
    const item = makeResult({ id: 'local-restore', title: 'Deploy restore' });
    const other = makeResult({ id: 'local-restore-other', title: 'Deploy other' });
    const { rerenderResults } = renderSearchResults({ results: [item, other], liveSessions: [] });

    act(() => {
      sessionsStore.patchLocal('local-restore', { status: 'deleted' });
    });
    expect(document.querySelector('[data-session-id="local-restore"]')).toBeNull();

    act(() => {
      rerenderResults([other]);
    });
    expect(document.querySelector('[data-session-id="local-restore"]')).toBeNull();

    act(() => {
      sessionsStore.patchLocal('local-restore', { status: 'active' });
    });
    act(() => {
      rerenderResults([item, other]);
    });
    expect(document.querySelector('[data-session-id="local-restore"]')).not.toBeNull();
  });

  it('restores a deleted remote row after it becomes active while temporarily absent', () => {
    const item = makeResult({
      id: 'remote-restore',
      title: 'Deploy restore',
      deviceLinkDeviceId: 'dev-restore',
      deviceLinkDeviceName: 'Restore Box',
    });
    const other = makeResult({ id: 'remote-restore-other', title: 'Deploy other' });
    const { rerenderResults } = renderSearchResults({ results: [item, other], liveSessions: [] });

    act(() => {
      remoteProjectsStore.applyPatch('dev-restore', 'remote-restore', { status: 'deleted' });
    });
    expect(document.querySelector('[data-session-id="remote-restore"]')).toBeNull();

    act(() => {
      rerenderResults([other]);
    });
    expect(document.querySelector('[data-session-id="remote-restore"]')).toBeNull();

    act(() => {
      remoteProjectsStore.applyPatch('dev-restore', 'remote-restore', { status: 'active' });
    });
    act(() => {
      rerenderResults([item, other]);
    });
    expect(document.querySelector('[data-session-id="remote-restore"]')).not.toBeNull();
  });

  it('keeps a remote row whose id was only deleted on another device', () => {
    const onDevice = (deviceId: string) => makeResult({
      id: 'remote-shared-id',
      title: `Deploy ${deviceId}`,
      deviceLinkDeviceId: deviceId,
      deviceLinkDeviceName: deviceId,
    });
    const { rerenderResults } = renderSearchResults({ results: [onDevice('dev-a')], liveSessions: [] });

    act(() => {
      remoteProjectsStore.applyPatch('dev-a', 'remote-shared-id', { status: 'deleted' });
    });
    expect(document.querySelector('[data-session-id="remote-shared-id"]')).toBeNull();

    act(() => {
      rerenderResults([onDevice('dev-a'), onDevice('dev-b')]);
    });
    const rows = document.querySelectorAll('[data-session-id="remote-shared-id"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('dev-b');

    act(() => {
      remoteProjectsStore.applyPatch('dev-b', 'remote-shared-id', { status: 'active' });
    });
    expect(document.querySelectorAll('[data-session-id="remote-shared-id"]')).toHaveLength(1);
  });

  it('keeps tag editor and export dialogs inside the conversation search keepalive selector', async () => {
    const item = makeResult({ id: 'task-dialogs', title: 'Deploy dialog task' });
    const live = buildFallbackSessionFromSearchSummary(item.session);
    renderSearchResults({ results: [item], liveSessions: [live] });

    const row = document.querySelector('[data-session-id="task-dialogs"]') as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });
    fireEvent.click(await screen.findByRole('button', { name: 'more' }));
    const tagDialog = await screen.findByRole('dialog');
    expect(tagDialog.closest(CONVERSATION_SEARCH_KEEPALIVE_SELECTOR)).not.toBeNull();
    fireEvent.keyDown(tagDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'exportShare' }));
    const exportDialog = await screen.findByRole('alertdialog');
    expect(exportDialog.closest(CONVERSATION_SEARCH_KEEPALIVE_SELECTOR)).not.toBeNull();
  });

  it('opens search rows and nested hits in a new window on Cmd/Ctrl-click and middle-click with platform and remote gates', async () => {
    const navigate = vi.fn();
    const pinSpy = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    const hit1 = {
      messageId: 'msg-1',
      messageClientId: 'client-1',
      role: 'assistant' as const,
      createdAt: '2026-09-01T10:00:00.000Z',
      snippet: null,
      preview: 'First matching snippet',
      score: 1,
      ftsRank: 1,
      vectorRank: null,
    };
    const hit2 = {
      messageId: 'msg-2',
      messageClientId: 'client-2',
      role: 'user' as const,
      createdAt: '2026-09-01T10:05:00.000Z',
      snippet: null,
      preview: 'Second matching snippet',
      score: 0.9,
      ftsRank: 2,
      vectorRank: null,
    };
    const localItem = makeResult(
      { id: 'task-jump', title: 'Deploy jump target' },
      { matchKind: 'both', contentHit: hit1, contentHits: [hit1, hit2] },
    );
    const onlineRemote = makeResult({
      id: 'remote-online',
      title: 'Deploy remote online',
      deviceLinkDeviceId: 'dev-online',
      deviceLinkDeviceName: 'Studio',
    });
    const offlineRemote = makeResult({
      id: 'remote-offline',
      title: 'Deploy remote offline',
      deviceLinkDeviceId: 'dev-offline',
      deviceLinkDeviceName: 'Offline Box',
    });
    const sharedPeer = sharedTaskHostPeer('share-2', 'dev-host');
    const sharedGuest = makeResult({
      id: 'remote-shared',
      title: 'Deploy shared guest',
      deviceLinkDeviceId: sharedPeer,
      deviceLinkDeviceName: 'Host Mac',
    });

    const liveByKey = new Map<string, Session>([
      [':task-jump', buildFallbackSessionFromSearchSummary(localItem.session)],
      ['dev-online:remote-online', buildFallbackSessionFromSearchSummary(onlineRemote.session, 'connected')],
      ['dev-offline:remote-offline', buildFallbackSessionFromSearchSummary(offlineRemote.session, 'disconnected')],
      [`${sharedPeer}:remote-shared`, buildFallbackSessionFromSearchSummary(sharedGuest.session, 'connected')],
    ]);

    function Harness() {
      const search = useConversationSearch({
        enabled: true,
        navigate,
        allKnownProjects: [],
      });
      const taskMenu = createSearchResultTaskMenuActions({
        resolveSession: (summary) =>
          liveByKey.get(`${summary.deviceLinkDeviceId ?? ''}:${summary.id}`) ?? null,
        getRemoteConnectionStatus: (deviceId) =>
          deviceId === 'dev-offline' ? 'disconnected' : 'connected',
        onAction: vi.fn(),
        onRename: vi.fn(),
        onTogglePin: vi.fn(),
      });
      return (
        <MemoryRouter>
          <Tooltip.Provider>
            <SearchResultsBody
              trimmed="Deploy"
              status="done"
              results={[localItem, onlineRemote, offlineRemote, sharedGuest]}
              taskMenu={taskMenu}
              onSelect={search.handleSelect}
            />
          </Tooltip.Provider>
        </MemoryRouter>
      );
    }

    render(<Harness />);

    const localRowButton = document.querySelector(
      '[data-session-id="task-jump"] > button',
    ) as HTMLButtonElement;
    const hit2Button = screen.getByRole('button', { name: /Second matching snippet/ });

    fireEvent.click(localRowButton, { metaKey: true });
    await waitFor(() =>
      expect(mocks.openSessionInNewWindow).toHaveBeenLastCalledWith('task-jump', undefined, null),
    );
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.click(hit2Button, { metaKey: true });
    await waitFor(() =>
      expect(mocks.openSessionInNewWindow).toHaveBeenLastCalledWith('task-jump', undefined, 'client-2'),
    );
    expect(navigate).not.toHaveBeenCalled();

    fireEvent(hit2Button, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(3));
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.click(localRowButton, { ctrlKey: true });
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/cc-agent/task-jump', { state: undefined }),
    );
    expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(3);

    const onlineButton = document.querySelector(
      '[data-session-id="remote-online"] > button',
    ) as HTMLButtonElement;
    fireEvent.click(onlineButton, { metaKey: true });
    await waitFor(() =>
      expect(mocks.openSessionInNewWindow).toHaveBeenLastCalledWith('remote-online', 'dev-online', null),
    );
    expect(pinSpy).toHaveBeenCalledWith('dev-online', 'remote-online');

    mocks.openSessionInNewWindow.mockClear();
    const offlineButton = document.querySelector(
      '[data-session-id="remote-offline"] > button',
    ) as HTMLButtonElement;
    fireEvent.click(offlineButton, { metaKey: true });
    expect(mocks.toastWarning).toHaveBeenCalledWith('actionsUnavailable');
    expect(mocks.openSessionInNewWindow).not.toHaveBeenCalled();

    const sharedButton = document.querySelector(
      '[data-session-id="remote-shared"] > button',
    ) as HTMLButtonElement;
    fireEvent.click(sharedButton, { metaKey: true });
    await waitFor(() =>
      expect(mocks.openSessionInNewWindow).toHaveBeenLastCalledWith('remote-shared', sharedPeer, null),
    );
    expect(pinSpy).toHaveBeenCalledWith(sharedPeer, 'remote-shared');
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);

    window.electronAPI.platform = 'win32';
    navigate.mockClear();
    fireEvent.click(localRowButton, { ctrlKey: true });
    await waitFor(() =>
      expect(mocks.openSessionInNewWindow).toHaveBeenLastCalledWith('task-jump', undefined, null),
    );
    const hit1Button = screen.getByRole('button', { name: /First matching snippet/ });
    fireEvent.click(hit1Button, { ctrlKey: true });
    await waitFor(() =>
      expect(mocks.openSessionInNewWindow).toHaveBeenLastCalledWith('task-jump', undefined, 'client-1'),
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it('supports dragging search rows and nested hits to split panes or new windows and respects drag gates', async () => {
    const pinSpy = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    const hit = {
      messageId: 'msg-drag',
      messageClientId: 'client-drag',
      role: 'assistant' as const,
      createdAt: '2026-09-01T10:00:00.000Z',
      snippet: null,
      preview: 'Draggable hit snippet',
      score: 1,
      ftsRank: 1,
      vectorRank: null,
    };
    const localItem = makeResult(
      { id: 'task-drag', title: 'Deploy draggable task' },
      { matchKind: 'both', contentHit: hit, contentHits: [hit] },
    );
    const remoteItem = makeResult({
      id: 'remote-drag',
      title: 'Deploy remote drag',
      deviceLinkDeviceId: 'dev-drag',
      deviceLinkDeviceName: 'Studio',
    });
    const workerItem = makeResult({
      id: 'worker-no-drag',
      title: 'Deploy archived Worker',
      status: 'archived',
      orcaRole: 'worker',
    });
    const activeWorker = makeResult({ id: 'worker-hidden', title: 'Deploy active Worker', orcaRole: 'worker' });
    const sharedGuest = makeResult({
      id: 'shared-no-drag',
      title: 'Deploy shared',
      deviceLinkDeviceId: sharedTaskHostPeer('share-3', 'dev-host'),
      deviceLinkDeviceName: 'Host',
    });

    renderSearchResults({
      results: [localItem, remoteItem, workerItem, activeWorker, sharedGuest],
      liveSessions: [
        buildFallbackSessionFromSearchSummary(localItem.session),
        buildFallbackSessionFromSearchSummary(remoteItem.session, 'connected'),
        buildFallbackSessionFromSearchSummary(workerItem.session),
        buildFallbackSessionFromSearchSummary(sharedGuest.session, 'connected'),
      ],
      remoteStatuses: { 'dev-drag': 'connected' },
    });

    const createDataTransfer = (dropEffect = 'none') => {
      const values = new Map<string, string>();
      return {
        values,
        dataTransfer: {
          effectAllowed: '',
          dropEffect,
          clearData: () => values.clear(),
          setData: (type: string, value: string) => values.set(type, value),
          setDragImage: vi.fn(),
        },
      };
    };

    const localButton = document.querySelector(
      '[data-session-id="task-drag"] > button',
    ) as HTMLButtonElement;
    expect(localButton.getAttribute('draggable')).toBe('true');
    expect(localButton.getAttribute('data-split-group-drag-source')).toBe('true');

    const localDt = createDataTransfer('none');
    fireEvent.pointerDown(localButton.querySelector('span') ?? localButton);
    fireEvent.dragStart(localButton, { dataTransfer: localDt.dataTransfer });
    expect(document.querySelector('[data-session-id="task-drag"] > button')).toBe(localButton);
    expect(localButton.getAttribute('data-session-dragging')).toBe('true');
    expect(localDt.values.get(SPLIT_GROUP_SESSION_MIME)).toBe('task-drag');
    expect(localDt.values.get(SPLIT_GROUP_SESSION_LINK_MIME)).toBe(buildSessionDeepLink('task-drag'));
    expect(mocks.beginSessionDragPreview).toHaveBeenCalledWith(
      'Deploy draggable task',
      'task-drag',
      undefined,
      expect.any(Object),
    );
    fireEvent.dragEnd(localButton, { dataTransfer: localDt.dataTransfer });
    expect(mocks.openSessionInNewWindowIfDroppedOutside).toHaveBeenLastCalledWith('task-drag', undefined);

    const hitButton = screen.getByRole('button', { name: /Draggable hit snippet/ });
    expect(hitButton.getAttribute('draggable')).toBe('true');
    expect(hitButton.getAttribute('data-split-group-drag-source')).toBe('true');
    const hitDt = createDataTransfer('move');
    fireEvent.dragStart(hitButton, { dataTransfer: hitDt.dataTransfer });
    expect(hitDt.values.get(SPLIT_GROUP_SESSION_MIME)).toBe('task-drag');
    fireEvent.dragEnd(hitButton, { dataTransfer: hitDt.dataTransfer });
    expect(mocks.openSessionInNewWindowIfDroppedOutside).toHaveBeenLastCalledWith('task-drag', undefined);

    const remoteButton = document.querySelector(
      '[data-session-id="remote-drag"] > button',
    ) as HTMLButtonElement;
    const remoteDt = createDataTransfer('none');
    fireEvent.dragStart(remoteButton, { dataTransfer: remoteDt.dataTransfer });
    expect(pinSpy).toHaveBeenCalledWith('dev-drag', 'remote-drag');
    expect(remoteDt.values.get(SPLIT_GROUP_SESSION_MIME)).toBe('remote-drag');
    expect(remoteDt.values.get(SPLIT_GROUP_SESSION_LINK_MIME)).toBe(
      buildSessionDeepLink('remote-drag', { deviceId: 'dev-drag' }),
    );
    fireEvent.dragEnd(remoteButton, { dataTransfer: remoteDt.dataTransfer });
    expect(mocks.openSessionInNewWindowIfDroppedOutside).toHaveBeenLastCalledWith(
      'remote-drag',
      'dev-drag',
    );

    const workerButton = document.querySelector(
      '[data-session-id="worker-no-drag"] > button',
    ) as HTMLButtonElement;
    expect(workerButton.getAttribute('draggable')).toBe('false');
    expect(workerButton.getAttribute('data-split-group-drag-source')).toBeNull();
    expect(document.querySelector('[data-session-id="worker-hidden"]')).toBeNull();

    const sharedButton = document.querySelector(
      '[data-session-id="shared-no-drag"] > button',
    ) as HTMLButtonElement;
    expect(sharedButton.getAttribute('draggable')).toBe('false');
    expect(sharedButton.getAttribute('data-split-group-drag-source')).toBeNull();

    const localRow = document.querySelector('[data-session-id="task-drag"]') as HTMLElement;
    fireEvent.contextMenu(localRow, { clientX: 50, clientY: 50 });
    await screen.findByRole('menu');
    expect(localButton.getAttribute('draggable')).toBe('false');
    expect(localButton.getAttribute('data-split-group-drag-source')).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'rename' }));
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(hitButton.getAttribute('draggable')).toBe('false');
  });

  it('hides rail ConversationSearchBox popover transparently during drag, restores on cancel, and closes on in-window drop', async () => {
    const item = makeResult({ id: 'rail-drag-task', title: 'Deploy from rail' });
    mocks.searchConversations.mockResolvedValue({
      query: 'Deploy',
      results: [item],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });

    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const onOpenChange = vi.fn();

    try {
      render(
        <MemoryRouter>
          <Tooltip.Provider>
            <ConversationSearchBox
              navigate={vi.fn()}
              allKnownProjects={[]}
              allowedSessionIds={['rail-drag-task']}
              hiddenProjectKeys={new Set()}
              defaultOpen
              onOpenChange={onOpenChange}
            />
          </Tooltip.Provider>
        </MemoryRouter>,
      );

      const input = await screen.findByRole('textbox', { name: 'placeholder' });
      fireEvent.change(input, { target: { value: 'Deploy' } });

      const resultRow = await waitFor(() => {
        const node = document.querySelector(
          '[data-session-id="rail-drag-task"] > button',
        ) as HTMLButtonElement | null;
        expect(node).not.toBeNull();
        return node!;
      });

      const popoverContent = resultRow.closest('[role="dialog"]') as HTMLElement;
      expect(popoverContent).not.toBeNull();

      const makeDt = (dropEffect: string) => {
        const values = new Map<string, string>();
        return {
          effectAllowed: '',
          dropEffect,
          clearData: () => values.clear(),
          setData: (type: string, value: string) => values.set(type, value),
          setDragImage: vi.fn(),
        };
      };

      fireEvent.dragStart(resultRow, { dataTransfer: makeDt('none') });
      expect(popoverContent.className).not.toContain('pointer-events-none');
      act(() => {
        while (rafCallbacks.length > 0) rafCallbacks.shift()!(16);
      });
      expect(popoverContent.className).toContain('pointer-events-none');
      expect(popoverContent.className).toContain('opacity-0');

      fireEvent.dragEnd(resultRow, { dataTransfer: makeDt('none') });
      expect(popoverContent.className).not.toContain('pointer-events-none');
      expect(popoverContent.className).not.toContain('opacity-0');
      expect(onOpenChange).not.toHaveBeenCalledWith(false);

      fireEvent.dragStart(resultRow, { dataTransfer: makeDt('move') });
      act(() => {
        while (rafCallbacks.length > 0) rafCallbacks.shift()!(32);
      });
      fireEvent.dragEnd(resultRow, { dataTransfer: makeDt('move') });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });
});

it('renders an indexed archived Worker even if the remote roster still says active', () => {
  const indexed = makeResult({
    id: 'archived-worker', title: 'Deploy archived Worker', status: 'archived',
    deviceLinkDeviceId: 'exec', orcaRole: null,
  });
  const cached: Session = {
    ...buildFallbackSessionFromSearchSummary(indexed.session),
    status: 'active',
    orcaRemoteLead: { leadDeviceId: 'lead-computer', leadDeviceName: 'Lead computer', leadSessionId: 'lead',
      leadTitle: 'Lead task', workerLabel: 'developer' },
  };
  renderSearchResults({ results: [indexed], liveSessions: [cached], statusFilter: 'archived' });
  const row = document.querySelector('[data-session-id="archived-worker"]');
  expect(row).not.toBeNull();
  fireEvent.contextMenu(row!, { clientX: 40, clientY: 40 });
  expect(screen.queryByRole('menu')).toBeNull();
});
