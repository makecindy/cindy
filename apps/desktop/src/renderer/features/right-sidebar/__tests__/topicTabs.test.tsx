// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../../shared/ipc-errors';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: mocks.t, i18n: { language: 'en' } }),
}));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
}));

vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () => [],
  hasLoadedBotProfiles: () => true,
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => [],
  useRemoteDevices: () => [],
  getSessionDeviceId: () => undefined,
}));

vi.mock('@/features/bots/ChatThreadPanel', async () => {
  const { useNavigate } = await import('react-router-dom');
  return {
    ChatThreadPanel: ({ group, rootId, sharedReplies }: {
      group: { id: string };
      rootId: string;
      sharedReplies?: ReadonlyMap<string, { messageId: string; bySelf: boolean }>;
    }) => {
      if (mocks.inSidebarWindow) useNavigate();
      mocks.sharedReplies.set(rootId, sharedReplies);
      return <div data-testid="mock-chat-thread-panel">{`${group.id}:${rootId}`}</div>;
    },
  };
});

vi.mock('@/features/bots/botDmThreads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/bots/botDmThreads')>()),
  useBotDmThreadList: () => mocks.dmThreads,
}));

vi.mock('@/features/cc-agent/CCAgentSessionView', async () => {
  const { useTaskInfoWorktree } = await import('@/features/cc-agent/sidebar/sessionWorktreeInfo');
  return {
    CCAgentSessionView: ({ sessionIdProp, messageStreamHeader, sidebarTargetSessionId }: {
      sessionIdProp: string;
      sidebarTargetSessionId?: string;
      messageStreamHeader: import('react').ReactNode;
    }) => {
      useTaskInfoWorktree({ id: sessionIdProp, workingDir: null }, true, { observeTelemetry: true });
      return <>{messageStreamHeader}<textarea data-sidebar-target={sidebarTargetSessionId} aria-label="Topic reply" /></>;
    },
  };
});

vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    subscribe: () => () => {},
    findById: () => null,
  },
}));

vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcutDisplay: () => undefined,
}));

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  dmThreads: { threads: new Map(), reload: vi.fn() },
  poppedOutIds: new Set<string>(),
  poppedOutByTopicKey: new Map<string, string>(),
  focusTabWindow: vi.fn(async () => undefined),
  adoptTab: vi.fn(async () => true),
  visibilityRequests: [] as Array<{ visibility: string; sessionId?: string }>,
  inSidebarWindow: false,
  detached: false,
  windowReady: null as Promise<void> | null,
  inSidebarTabWindow: false,
  sharedReplies: new Map<string, ReadonlyMap<string, { messageId: string; bySelf: boolean }> | undefined>(),
}));

vi.mock('@/lib/rightSidebarWindowState', () => ({
  getRsbWindowUiState: () => ({ loaded: !mocks.windowReady, detached: mocks.detached, open: false }),
  ensureRsbWindowStateLoaded: async () => {
    await mocks.windowReady;
    return { loaded: true, detached: mocks.detached, open: false };
  },
}));

vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => mocks.inSidebarWindow,
}));

vi.mock('@/lib/sidebarTabWindow', () => ({
  isSidebarTabWindow: () => mocks.inSidebarTabWindow,
}));

vi.mock('@/lib/sidebarTabWindowState', () => ({
  isTabPoppedOut: (tabId: string) => mocks.poppedOutIds.has(tabId),
  ensureSidebarTabWindowsStateReady: async () => ({}),
  findPoppedOutTabIdByTopicKey: (topicKey: string) =>
    mocks.poppedOutByTopicKey.get(topicKey) ?? null,
}));

import '../plugins';
import { _resetStore, closeTab, ensureHydrated, getBucket, refreshSessionFromDb, setActiveTab } from '../store';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  getActiveGlobalTabId,
  setActiveGlobalTabId,
  setActiveSidebarSessionId,
} from '../globalTabs';
import { onRequestRightSidebarVisibility } from '../lib/sidebarCommands';
import {
  openDmThreadTab,
  openGroupThreadListTab,
  openGroupThreadTab,
  toggleGroupThreadListTab,
} from '../lib/openTopicTab';
import { useTabCreationMenu } from '../lib/useTabCreationMenu';
import {
  botGroupSidebarSessionId,
  dmThreadTopicKey,
  formatGroupThreadTabTitle,
  groupThreadListTopicKey,
  groupThreadTopicKey,
  hydrateDmThreadTabState,
  hydrateGroupThreadTabState,
  topicKeyForTab,
} from '@/features/bots/botGroupSidebarSession';
import type { BotGroupMemberView, BotGroupMessageView, BotGroupThreadSummary } from '../../../../shared/botGroupChat';
import type { TFunction } from 'i18next';
import { ThreadPanel } from '@/features/bots/ThreadPanel';
import { beginBotGroupDetailRead, clearBotGroupDetails, preloadBotGroupDetail } from '@/features/bots/botGroupDetailCache';
import { __resetTabHostingForTest } from '../lib/tabHosting';
import {
  __testing as dataOwnerTesting,
  getDataOwnerGeneration,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { UnavailableWorktreeProvider } from '@/contexts/WorktreeContext';
import { DmThreadTabBody } from '../plugins/dm-thread/DmThreadTabBody';
import { GroupThreadListTabBody, GroupThreadTabBody } from '../plugins/group-thread/GroupThreadTabBody';

let offVisibility: (() => void) | null = null;

function holdTabWrite() {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return {
    started: started.promise,
    release: gate.resolve,
    write: async () => {
      started.resolve();
      await gate.promise;
      return { ok: true as const };
    },
  };
}

beforeEach(() => {
  _resetStore();
  __resetGlobalTabsForTest();
  __resetTabHostingForTest();
  dataOwnerTesting.reset();
  mocks.poppedOutIds.clear();
  mocks.poppedOutByTopicKey.clear();
  mocks.focusTabWindow.mockClear();
  mocks.adoptTab.mockReset().mockResolvedValue(true);
  mocks.visibilityRequests = [];
  mocks.inSidebarWindow = false;
  mocks.detached = false;
  mocks.windowReady = null;
  mocks.inSidebarTabWindow = false;
  mocks.sharedReplies.clear();
  offVisibility = onRequestRightSidebarVisibility((visibility, opts) => {
    mocks.visibilityRequests.push({ visibility, sessionId: opts.sessionId });
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: {
      rightSidebarTabs: {
        list: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
          tabs: [],
          activeTabId: null,
          persistable: !sessionId.startsWith('bot-group:'),
        })),
        upsert: vi.fn(async () => ({ ok: true })),
        close: vi.fn(async () => ({ ok: true })),
        setActive: vi.fn(async () => ({ ok: true })),
        reorder: vi.fn(async () => ({ ok: true })),
      },
    },
    sidebarTabWindow: {
      focus: mocks.focusTabWindow,
      adoptTab: mocks.adoptTab,
    },
  };
});

afterEach(() => {
  offVisibility?.();
  offVisibility = null;
  cleanup();
});

describe('RightSidebar topic tabs (group & companion DM)', () => {
  it('explains an unavailable topic in a detached sidebar without offering retry', async () => {
    mocks.inSidebarWindow = true;
    mocks.inSidebarTabWindow = true;
    const ensure = vi.fn().mockRejectedValue(createIpcError('UNSUPPORTED_CAPABILITY', 'open topic'));
    Object.assign(window.electronAPI.localDb, { bots: { dmThread: { ensure } } });
    render(<DmThreadTabBody
      state={{ botId: 'companion', rootSessionId: 'dm', rootClientId: 'root' }}
      ctx={{ sessionId: 'dm', tabId: 'topic-tab', workdir: '', remoteHostId: null,
        patchState: vi.fn(), onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {} }}
    />);
    await screen.findByText('bots.dmThread.clientUnavailable');
    expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it('shows the companion topic reply box in a detached sidebar window', () => {
    mocks.inSidebarWindow = true;
    mocks.inSidebarTabWindow = true;
    const listWorktrees = vi.fn(async () => []);
    Object.assign(window.electronAPI, { worktreeListAll: listWorktrees });
    render(
      <DmThreadTabBody
        active={false}
        state={{ botId: 'companion', rootSessionId: 'dm', rootClientId: 'root', threadSessionId: 'topic' }}
        ctx={{
          sessionId: 'dm',
          tabId: 'topic-tab',
          workdir: '',
          remoteHostId: null,
          patchState: vi.fn(),
          onVisibilityChange: () => () => {},
          setCloseInterceptor: () => () => {},
        }}
      />,
    );
    expect(screen.getByRole('textbox', { name: 'Topic reply' })).toBeInstanceOf(HTMLTextAreaElement);
    expect(listWorktrees).not.toHaveBeenCalled();
  });

  it('uses the same group topic identity when the detached list has an older renderer snapshot', async () => {
    const topic = { groupId: 'g-stale', rootId: 'root-stale' };
    const mainTab = await openGroupThreadTab(topic);
    _resetStore();
    mocks.inSidebarWindow = true;
    mocks.inSidebarTabWindow = true;
    expect(getBucket(botGroupSidebarSessionId(topic.groupId)).tabs).toHaveLength(0);

    await expect(openGroupThreadTab(topic)).resolves.toBe(mainTab);
    expect(mocks.adoptTab).toHaveBeenCalledWith(expect.objectContaining({
      tabId: mainTab,
      topicKey: groupThreadTopicKey(topic.groupId, topic.rootId),
    }));
  });

  it('shows the sidebar without sliding only when the topic replaces a list', async () => {
    const animated: Array<boolean | undefined> = [];
    const off = onRequestRightSidebarVisibility((_visibility, { animate }) => { animated.push(animate); });
    await openDmThreadTab({ botId: 'bot-swap', rootSessionId: 'dm-swap', rootClientId: 'first', animate: false });
    await openDmThreadTab({ botId: 'bot-swap', rootSessionId: 'dm-swap', rootClientId: 'second' });
    off();
    expect(animated).toEqual([false, undefined]);
  });

  it('routes reveal-session-tab to the detached sidebar when opening a companion DM or group topic', async () => {
    mocks.detached = true;
    const sendCommand = vi.fn(async () => 'queued' as const);
    Object.assign(window.electronAPI, { rightSidebarWindow: { sendCommand } });

    const dmTabId = await openDmThreadTab({
      botId: 'bot-b',
      rootSessionId: 'dm-b',
      rootClientId: 'root-1',
    });
    expect(dmTabId).toBeTruthy();
    expect(sendCommand).toHaveBeenCalledWith({
      command: { type: 'reveal-session-tab', sessionId: 'dm-b', tabId: dmTabId },
      allowOpen: true,
      userInitiated: true,
    });
    expect(mocks.visibilityRequests).toEqual([]);

    const groupTabId = await openGroupThreadTab({ groupId: 'g-1', rootId: 'r-1' });
    expect(sendCommand).toHaveBeenLastCalledWith({
      command: { type: 'reveal-session-tab', sessionId: botGroupSidebarSessionId('g-1'), tabId: groupTabId },
      allowOpen: true,
      userInitiated: true,
    });
  });

  it('logs a sanitized diagnostic code and falls back when detached topic command routing fails', async () => {
    mocks.detached = true;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sendCommand = vi.fn()
        .mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', 'secret-dm-topic-body'))
        .mockRejectedValueOnce(new Error('raw-secret-group-detail'));
      Object.assign(window.electronAPI, { rightSidebarWindow: { sendCommand } });

      const globalTab = addGlobalPluginTab('inst-global');
      expect(globalTab).toBeTruthy();
      setActiveGlobalTabId(globalTab!.id);

      await openDmThreadTab({
        botId: 'bot-b',
        rootSessionId: 'dm-timeout',
        rootClientId: 'root-timeout',
      });
      expect(getActiveGlobalTabId()).toBeNull();
      expect(mocks.visibilityRequests).toEqual([{ visibility: 'open', sessionId: 'dm-timeout' }]);
      expect(warnSpy).toHaveBeenCalledWith(
        '[warn] [rightSidebar.openTopicTab]',
        'topic open detached route failed',
        {
          operation: 'revealTopicTabInHost',
          stage: 'route-command',
          code: 'PRECONDITION_FAILED',
        },
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('secret-dm-topic-body');

      warnSpy.mockClear();
      mocks.visibilityRequests.length = 0;
      setActiveGlobalTabId(globalTab!.id);

      await openGroupThreadTab({ groupId: 'g-fail', rootId: 'r-fail' });
      expect(getActiveGlobalTabId()).toBeNull();
      expect(mocks.visibilityRequests).toEqual([
        { visibility: 'open', sessionId: botGroupSidebarSessionId('g-fail') },
      ]);
      expect(warnSpy).toHaveBeenCalledWith(
        '[warn] [rightSidebar.openTopicTab]',
        'topic open detached route failed',
        {
          operation: 'revealTopicTabInHost',
          stage: 'route-command',
          code: 'DETACHED_TOPIC_ROUTE_FAILED',
        },
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('raw-secret-group-detail');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('hands a simultaneous detached open to the winning window instead of hosting a second copy', async () => {
    mocks.inSidebarWindow = true;
    mocks.inSidebarTabWindow = true;
    mocks.adoptTab.mockResolvedValueOnce(false);
    const tabId = await openGroupThreadTab({ groupId: 'g-stale', rootId: 'root-stale', focusMessageId: 'reply' });
    expect(mocks.focusTabWindow).toHaveBeenCalledWith(tabId, {
      userInitiated: true,
      statePatch: { focusMessageId: 'reply', focusNonce: expect.any(Number) },
    });
  });

  it('shares a pending detail read across visible tabs and folds a notification burst into a single follow-up', async () => {
    const pending: Array<(value: { ok: false }) => void> = [];
    const getBotGroup = vi.fn(() => new Promise<{ ok: false }>(resolve => { pending.push(resolve); }));
    const onBotGroupChanged = vi.fn<Window['electronAPI']['maker']['onBotGroupChanged']>(() => unsubscribe);
    const unsubscribe = vi.fn();
    Object.assign(window.electronAPI, { maker: { getBotGroup, onBotGroupChanged, listBotGroups: vi.fn() } });
    const groupId = 'g-burst';
    const ctx = {
      sessionId: botGroupSidebarSessionId(groupId),
      workdir: '',
      remoteHostId: null,
      patchState: vi.fn(),
      onVisibilityChange: () => () => {},
      setCloseInterceptor: () => () => {},
    };
    const view = render(<>
      <GroupThreadTabBody state={{ groupId, rootId: 'alpha' }} ctx={{ ...ctx, tabId: 'alpha' }} />
      <GroupThreadTabBody state={{ groupId, rootId: 'bravo' }} ctx={{ ...ctx, tabId: 'bravo' }} />
      <GroupThreadTabBody active={false} state={{ groupId, rootId: 'charlie' }} ctx={{ ...ctx, tabId: 'charlie' }} />
    </>, { wrapper: ConfirmDialogProvider });
    expect(getBotGroup).toHaveBeenCalledTimes(1);
    expect(onBotGroupChanged).toHaveBeenCalledTimes(1);
    const notify = onBotGroupChanged.mock.calls[0]![0];
    notify({ groupId, change: 'messages' });
    notify({ groupId, change: 'round' });
    notify({ groupId, change: 'plan' });
    expect(getBotGroup).toHaveBeenCalledTimes(1);
    await act(async () => pending[0]!({ ok: false }));
    expect(getBotGroup).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
    await act(async () => pending[1]!({ ok: false }));
    expect(getBotGroup).toHaveBeenCalledTimes(2);
  });

  it('keeps the reader\'s own share of a thread reply when another member shares the same reply', async () => {
    const groupId = 'g-shared';
    const share = (overrides: Record<string, unknown> = {}) => ({
      messageId: 'reply-u1', threadRootId: 'u1', status: 'available', authorKind: 'user', authorBotId: null,
      authorName: '我', sharedByAuthor: true, content: '原话', attachments: [], createdAt: 1, edited: false, ...overrides,
    });
    const getBotGroup = vi.fn(async () => ({
      ok: true,
      group: {
        id: groupId, serverBacked: true, members: [], round: { status: 'idle', speakers: [] },
        messages: [
          { id: 's-own', isSelf: true, authorKind: 'user', threadShare: share() },
          { id: 's-other', isSelf: false, authorKind: 'user', threadShare: share() },
          { id: 's-loading', isSelf: true, authorKind: 'user', threadShare: share({ messageId: 'reply-u2', status: 'loading' }) },
          { id: 's-bot', authorKind: 'bot', threadShare: share({ messageId: 'reply-u3', authorKind: 'bot' }) },
          { id: 's-elsewhere', isSelf: true, authorKind: 'user', threadShare: share({ messageId: 'reply-u4', threadRootId: 'other' }) },
        ],
      },
    }));
    Object.assign(window.electronAPI, { maker: { getBotGroup, listBotGroups: vi.fn() } });
    const ctx = {
      sessionId: botGroupSidebarSessionId(groupId),
      tabId: 'shared-tab',
      workdir: '',
      remoteHostId: null,
      patchState: vi.fn(),
      onVisibilityChange: () => () => {},
      setCloseInterceptor: () => () => {},
    };
    render(<GroupThreadTabBody state={{ groupId, rootId: 'u1' }} ctx={ctx} />, { wrapper: ConfirmDialogProvider });
    await waitFor(() => expect(screen.getByTestId('mock-chat-thread-panel')).toBeTruthy());
    const shared = mocks.sharedReplies.get('u1');
    expect(shared?.get('reply-u1')).toEqual({ messageId: 's-own', bySelf: true });
    expect(shared?.has('reply-u2')).toBe(false);
    expect(shared?.get('reply-u3')).toEqual({ messageId: 's-bot', bySelf: false });
    expect(shared?.has('reply-u4')).toBe(false);
  });
  it('opens, deduplicates, updates focus, and focuses popped-out windows for group topic tabs', async () => {
    const sid = botGroupSidebarSessionId('g1');

    const tabId = await openGroupThreadTab({
      groupId: 'g1',
      rootId: 'root-1',
      title: 'Release plan',
    });
    expect(getBucket(sid).tabs).toHaveLength(1);
    expect(getBucket(sid).activeTabId).toBe(tabId);
    expect(hydrateGroupThreadTabState(getBucket(sid).tabs[0]!.state)).toMatchObject({
      groupId: 'g1',
      rootId: 'root-1',
      title: 'Release plan',
    });
    expect(mocks.visibilityRequests.at(-1)).toEqual({ visibility: 'open', sessionId: sid });

    const sameId = await openGroupThreadTab({
      groupId: 'g1',
      rootId: 'root-1',
      focusMessageId: 'reply-9',
    });
    expect(sameId).toBe(tabId);
    expect(getBucket(sid).tabs).toHaveLength(1);
    expect(hydrateGroupThreadTabState(getBucket(sid).tabs[0]!.state).focusMessageId).toBe('reply-9');

    const secondId = await openGroupThreadTab({ groupId: 'g1', rootId: 'root-2' });
    expect(secondId).not.toBe(tabId);
    expect(getBucket(sid).tabs).toHaveLength(2);
    expect(getBucket(sid).activeTabId).toBe(secondId);

    mocks.poppedOutIds.add(tabId);
    await openGroupThreadTab({ groupId: 'g1', rootId: 'root-1' });
    expect(mocks.focusTabWindow).toHaveBeenCalledWith(tabId, { userInitiated: true });
  });

  it('opens and toggles the singleton group topic-list tab', async () => {
    const sid = botGroupSidebarSessionId('g2');

    const listId = await openGroupThreadListTab({ groupId: 'g2', filter: 'all' });
    expect(getBucket(sid).tabs).toHaveLength(1);
    expect(getBucket(sid).tabs[0]!.kind).toBe('group-thread-list');
    expect(getBucket(sid).activeTabId).toBe(listId);

    await toggleGroupThreadListTab('g2', false);
    expect(getBucket(sid).tabs).toHaveLength(0);

    await toggleGroupThreadListTab('g2', true);
    expect(getBucket(sid).tabs).toHaveLength(1);
  });

  it('loads, paginates, and searches the server index from the native topic-list tab with an empty local index', async () => {
    const groupId = 'g-indexed';
    const getBotGroup = vi.fn(async () => ({
      ok: true,
      group: { id: groupId, serverBacked: true, supportsGroupThreadIndex: true, members: [], threads: [] },
    }));
    const thread = (rootId: string, rootText: string, lastReplySeq: string) => ({
      rootId, rootText, lastReplySeq, rootAuthorName: 'Alice', rootAuthorBotId: null,
      rootCreatedAt: Date.now(), replyCount: 1, lastReply: null, unread: { count: 0, mentioned: false },
    });
    const listThreads = vi.fn<NonNullable<Window['electronAPI']['maker']['chatServer']['listThreads']>>()
      .mockResolvedValueOnce({
        ok: true, threads: [thread('recent', 'Recent server topic', '20')], hasMore: true, nextBefore: '20',
      })
      .mockResolvedValueOnce({
        ok: true, threads: [thread('older', 'Older server topic', '10')], hasMore: false, nextBefore: null,
      })
      .mockResolvedValueOnce({
        ok: true, threads: [thread('match', 'Unloaded archive match', '5')], hasMore: false, nextBefore: null,
      });
    Object.assign(window.electronAPI, { maker: { getBotGroup, listBotGroups: vi.fn(), chatServer: { listThreads } } });
    setDataOwnerGeneration('indexed-topic-owner', 1);
    await preloadBotGroupDetail(groupId, false);
    getBotGroup.mockClear();
    const state = { groupId, filter: 'all' as const };
    const ctx = {
      sessionId: botGroupSidebarSessionId(groupId),
      tabId: 'topic-list',
      workdir: '',
      remoteHostId: null,
      patchState: vi.fn(),
      onVisibilityChange: () => () => {},
      setCloseInterceptor: () => () => {},
    };
    const view = render(<GroupThreadListTabBody active={false} state={state} ctx={ctx} />);
    expect(screen.getByTestId('bot-group-thread-list-panel')).toBeTruthy();
    expect(getBotGroup).not.toHaveBeenCalled();
    expect(listThreads).not.toHaveBeenCalled();
    await act(async () => {
      view.rerender(<GroupThreadListTabBody state={state} ctx={ctx} />);
    });
    expect(getBotGroup).toHaveBeenCalledExactlyOnceWith(groupId, { includeHistoricalThreads: true });
    expect(listThreads).toHaveBeenCalledExactlyOnceWith({ groupId, scope: 'all', limit: 20 });
    expect(screen.getByText('Recent server topic')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.thread.loadMore' }));
    });
    expect(screen.getByText('Older server topic')).toBeTruthy();
    expect(listThreads).toHaveBeenNthCalledWith(2, { groupId, scope: 'all', before: '20', limit: 20 });

    vi.useFakeTimers();
    try {
      fireEvent.change(screen.getByTestId('bot-group-thread-search'), { target: { value: 'archive' } });
      view.rerender(<GroupThreadListTabBody state={state} ctx={ctx} shellVisible={false} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(listThreads).toHaveBeenCalledTimes(2);
      await act(async () => {
        view.rerender(<GroupThreadListTabBody state={state} ctx={ctx} />);
      });
      expect(screen.getByText('Unloaded archive match')).toBeTruthy();
      expect(listThreads).toHaveBeenLastCalledWith({ groupId, scope: 'all', query: 'archive', limit: 20 });
      expect(listThreads).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses the same companion topic for later replies and keeps another root independent', async () => {
    const topic = { botId: 'bot', rootSessionId: 'chat', rootClientId: 'a', threadSessionId: 'one' };
    const first = await openDmThreadTab({ ...topic, focusMessageId: 'second' });
    const other = await openDmThreadTab({ ...topic, rootClientId: 'b', threadSessionId: 'two', focusMessageId: 'fourth' });
    expect(other).not.toBe(first);
    expect(await openDmThreadTab({ ...topic, focusMessageId: 'third' })).toBe(first);
    const tabs = getBucket('chat').tabs;
    expect(tabs).toHaveLength(2);
    expect(tabs.find(tab => tab.id === first)?.state).toMatchObject({ ...topic, focusMessageId: 'third' });
    expect(tabs.find(tab => tab.id === other)?.state).toMatchObject({ threadSessionId: 'two', focusMessageId: 'fourth' });
  });

  describe('when an earlier companion topic open settles late', () => {
    const topicA = { botId: 'bot', rootSessionId: 'chat', rootClientId: 'a', threadSessionId: 'one' };
    const topicB = { botId: 'bot', rootSessionId: 'chat', rootClientId: 'b' };
    const tabsApi = () => window.electronAPI.localDb.rightSidebarTabs;
    const holdNextWrite = () => {
      const gate = Promise.withResolvers<void>();
      vi.mocked(tabsApi().upsert).mockClear();
      vi.mocked(tabsApi().upsert).mockImplementationOnce(async () => {
        await gate.promise;
        return { ok: true } as never;
      });
      return gate.resolve;
    };
    const writeStarted = () => waitFor(() => expect(tabsApi().upsert).toHaveBeenCalled());

    it.each(['attached', 'detached', 'left'])('waits for cold sidebar readiness before revealing a topic: %s', async (host) => {
      setActiveSidebarSessionId('chat');
      const ready = Promise.withResolvers<void>();
      mocks.windowReady = ready.promise;
      const opening = openDmThreadTab(topicA);
      await waitFor(() => expect(tabsApi().list).toHaveBeenCalled());
      const early = [...mocks.visibilityRequests];
      if (host === 'left') setActiveSidebarSessionId('other-chat');
      mocks.detached = host === 'detached';
      mocks.windowReady = null;
      ready.resolve();
      const id = await opening;
      expect(early).toEqual([]);
      expect(mocks.visibilityRequests).toEqual(host === 'left' ? [] : [{ visibility: 'open', sessionId: 'chat' }]);
      expect(getBucket('chat').activeTabId).toBe(host === 'left' ? null : id);
    });

    it.each(['first', 'second', 'manual', 'success'])('handles overlapping topic writes over a plugin: %s', async (order) => {
      const plugin = addGlobalPluginTab('demo')!;
      setActiveGlobalTabId(plugin.id);
      const first = Promise.withResolvers<never>();
      const second = Promise.withResolvers<never>();
      const upsert = vi.mocked(tabsApi().upsert);
      upsert.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
      const a = openDmThreadTab(topicA);
      await writeStarted();
      const b = openDmThreadTab(topicB);
      await waitFor(() => expect(upsert).toHaveBeenCalledTimes(2));
      const picked = order === 'manual' ? addGlobalPluginTab('other')!.id : null;
      if (picked) setActiveGlobalTabId(picked);
      if (order === 'second') {
        second.reject(new Error('B failed'));
        await expect(b).rejects.toThrow('B failed');
        expect(getActiveGlobalTabId()).toBeNull();
      }
      first.reject(new Error('A failed'));
      await expect(a).rejects.toThrow('A failed');
      if (order === 'success') {
        second.resolve({ ok: true } as never);
        expect(await b).toBe(getBucket('chat').activeTabId);
      } else if (order !== 'second') {
        second.reject(new Error('B failed'));
        await expect(b).rejects.toThrow('B failed');
      }
      expect(getActiveGlobalTabId()).toBe(order === 'success' ? null : picked ?? plugin.id);
    });

    it.each(['same', 'next'])('keeps the plugin if the %s topic is requested just before an insert fails', async (target) => {
      const plugin = addGlobalPluginTab('demo')!;
      setActiveGlobalTabId(plugin.id);
      const first = Promise.withResolvers<never>();
      vi.mocked(tabsApi().upsert).mockImplementationOnce(() => first.promise).mockRejectedValueOnce(new Error('next failed'));
      const opening = openDmThreadTab(topicB);
      await writeStarted();
      const retry = openDmThreadTab(target === 'same' ? topicB : topicA);
      if (target === 'same') await retry;
      first.reject(new Error('insert failed'));
      await expect(opening).rejects.toThrow('insert failed');
      if (target === 'next') await expect(retry).rejects.toThrow('next failed');
      expect(getActiveGlobalTabId()).toBe(plugin.id);
    });

    it.each(['restore', 'manual', 'leave'])('finishes a failed activation cleanup after the other insert rolls back: %s', async (action) => {
      setActiveSidebarSessionId('chat');
      const plugin = addGlobalPluginTab('demo')!;
      setActiveGlobalTabId(plugin.id);
      const activation = Promise.withResolvers<never>();
      const cleanupRow = Promise.withResolvers<never>();
      const api = tabsApi();
      vi.mocked(api.setActive).mockImplementationOnce(() => activation.promise);
      vi.mocked(api.close).mockImplementationOnce(() => cleanupRow.promise);
      const first = expect(openDmThreadTab(topicA)).rejects.toThrow('activation failed');
      await waitFor(() => expect(api.setActive).toHaveBeenCalled());
      const insert = Promise.withResolvers<never>();
      vi.mocked(api.upsert).mockImplementationOnce(() => insert.promise);
      const second = expect(openDmThreadTab(topicB)).rejects.toThrow('insert failed');
      await waitFor(() => expect(api.upsert).toHaveBeenCalledTimes(2));
      activation.reject(new Error('activation failed'));
      await waitFor(() => expect(api.close).toHaveBeenCalled());
      insert.reject(new Error('insert failed'));
      await second;
      const picked = action === 'manual' ? addGlobalPluginTab('other')!.id : null;
      if (picked) setActiveGlobalTabId(picked);
      if (action === 'leave') setActiveSidebarSessionId('other-chat');
      cleanupRow.resolve({ ok: true } as never);
      await first;
      expect(getActiveGlobalTabId()).toBe(action === 'restore' ? plugin.id : picked);
    });

    it('keeps the previous tab when replacing a remote route with a local one fails', async () => {
      const remote = { ...topicA, deviceId: 'home', threadSessionId: 'remote-thread' };
      const a = await openDmThreadTab(remote);
      const b = await openDmThreadTab(topicB);
      mocks.visibilityRequests = [];
      vi.mocked(tabsApi().setActive).mockClear();
      vi.mocked(tabsApi().upsert).mockRejectedValueOnce(new Error('route write failed'));
      await expect(openDmThreadTab(topicA)).rejects.toThrow('route write failed');
      expect(getBucket('chat').activeTabId).toBe(b);
      expect(getBucket('chat').tabs.find(tab => tab.id === a)?.state).toMatchObject(remote);
      expect(tabsApi().setActive).not.toHaveBeenCalled();
      expect(mocks.visibilityRequests).toEqual([]);
    });

    it('does not reveal a changed device after leaving the companion during the save', async () => {
      setActiveSidebarSessionId('chat');
      await openDmThreadTab({ ...topicA, deviceId: 'home' });
      const b = await openDmThreadTab(topicB);
      mocks.visibilityRequests = [];
      const release = holdNextWrite();
      const opening = openDmThreadTab(topicA);
      await writeStarted();
      setActiveSidebarSessionId('other-chat');
      release();
      await opening;
      expect(getBucket('chat').activeTabId).toBe(b);
      expect(mocks.visibilityRequests).toEqual([]);
    });

    it.each(['new', 'existing'])('first loads the detached sidebar with the selected %s topic after activation commits', async (kind) => {
      if (kind === 'existing') await openDmThreadTab(topicA);
      let storedActive = await openDmThreadTab(topicB);
      const activation = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      vi.mocked(tabsApi().setActive).mockImplementationOnce(async ({ id }) => {
        started.resolve();
        await activation.promise;
        storedActive = id;
        return { ok: true as const };
      });
      vi.mocked(tabsApi().list).mockImplementation(async ({ sessionId }) => ({
        tabs: getBucket('chat').tabs.map((tab, position) => ({
          ...tab, sessionId, position, isActive: tab.id === storedActive, createdAt: 1, updatedAt: 1,
        })),
        activeTabId: storedActive,
      }));
      mocks.detached = true;
      mocks.visibilityRequests = [];
      const opening = openDmThreadTab(topicA);
      await started.promise;
      if (mocks.visibilityRequests.length) await ensureHydrated('detached');
      activation.resolve();
      const target = await opening;
      await ensureHydrated('detached');
      await refreshSessionFromDb('detached');
      expect(mocks.visibilityRequests).toEqual([{ visibility: 'open', sessionId: 'chat' }]);
      expect(getBucket('detached').activeTabId).toBe(target);
    });

    it('does not reveal a detached topic after another tab is selected during activation', async () => {
      const b = await openDmThreadTab(topicB);
      mocks.detached = true;
      mocks.visibilityRequests = [];
      const activation = Promise.withResolvers<{ ok: true }>();
      vi.mocked(tabsApi().setActive).mockClear().mockImplementationOnce(() => activation.promise);
      const opening = openDmThreadTab(topicA);
      await waitFor(() => expect(tabsApi().setActive).toHaveBeenCalled());
      await setActiveTab('chat', b);
      activation.resolve({ ok: true });
      await opening;
      expect(getBucket('chat').activeTabId).toBe(b);
      expect(mocks.visibilityRequests).toEqual([]);
    });

    it('reveals a new topic in the attached sidebar without waiting for the write', async () => {
      const release = holdNextWrite();
      const opening = openDmThreadTab(topicA);
      await writeStarted();
      const whileSaving = [...mocks.visibilityRequests];
      release();
      await opening;
      expect(whileSaving).toEqual([{ visibility: 'open', sessionId: 'chat' }]);
      expect(mocks.visibilityRequests).toEqual(whileSaving);
    });

    it('keeps the tab the user picked while the topic was being saved', async () => {
      const a = await openDmThreadTab(topicA);
      const b = await openDmThreadTab(topicB);
      const release = holdNextWrite();
      const opening = openDmThreadTab({ ...topicA, focusMessageId: 'reply' });
      await writeStarted();
      const activeWhileSaving = getBucket('chat').activeTabId;
      await setActiveTab('chat', b);
      release();
      expect(await opening).toBe(a);
      expect(activeWhileSaving).toBe(a);
      expect(getBucket('chat').activeTabId).toBe(b);
      expect(vi.mocked(tabsApi().setActive).mock.lastCall![0]).toEqual({ sessionId: 'chat', id: b });
      expect(getBucket('chat').tabs.find(tab => tab.id === a)?.state).toMatchObject({ focusMessageId: 'reply' });
    });

    it('does not reopen the sidebar or drop a plugin tab after the topic was closed', async () => {
      const a = (await openDmThreadTab(topicA))!;
      const release = holdNextWrite();
      const opening = openDmThreadTab({ ...topicA, focusMessageId: 'reply' });
      await writeStarted();
      const closing = closeTab('chat', a);
      const plugin = addGlobalPluginTab('demo')!;
      setActiveGlobalTabId(plugin.id);
      mocks.visibilityRequests = [];
      release();
      await Promise.all([opening, closing]);
      expect(getBucket('chat').tabs).toHaveLength(0);
      expect(getActiveGlobalTabId()).toBe(plugin.id);
      expect(mocks.visibilityRequests).toEqual([]);
    });

    it('does not pull the user back after switching to another companion', async () => {
      setActiveSidebarSessionId('chat');
      await openDmThreadTab(topicA);
      const release = holdNextWrite();
      const opening = openDmThreadTab({ ...topicA, focusMessageId: 'reply' });
      await writeStarted();
      setActiveSidebarSessionId('other-chat');
      mocks.visibilityRequests = [];
      release();
      await opening;
      expect(mocks.visibilityRequests).toEqual([]);
    });

    it('keeps the second topic when it finishes before the first', async () => {
      await openDmThreadTab(topicA);
      const b = await openDmThreadTab(topicB);
      const release = holdNextWrite();
      const first = openDmThreadTab({ ...topicA, focusMessageId: 'reply' });
      await writeStarted();
      await openDmThreadTab(topicB);
      release();
      await first;
      expect(getBucket('chat').activeTabId).toBe(b);
    });

    it('keeps and remembers the picked tab while a new topic is still being created', async () => {
      const b = await openDmThreadTab(topicB);
      const release = holdNextWrite();
      const opening = openDmThreadTab(topicA);
      await writeStarted();
      await setActiveTab('chat', b);
      const plugin = addGlobalPluginTab('demo')!;
      setActiveGlobalTabId(plugin.id);
      mocks.visibilityRequests = [];
      release();
      await opening;
      expect(getBucket('chat').activeTabId).toBe(b);
      expect(vi.mocked(tabsApi().setActive).mock.lastCall![0]).toEqual({ sessionId: 'chat', id: b });
      expect(getActiveGlobalTabId()).toBe(plugin.id);
      expect(mocks.visibilityRequests).toEqual([]);
    });

    it.each(['missing', 'already open'])('leaves a slow-loading companion untouched when its topic is %s but a newer one was opened', async (saved) => {
      const cold = Promise.withResolvers<void>();
      const tabs = saved === 'missing' ? [] : [{ id: 'tab-a', kind: 'dm-thread', position: 0, state: topicA }];
      vi.mocked(tabsApi().list).mockImplementationOnce(async () => {
        await cold.promise;
        return { tabs, activeTabId: null, persistable: true } as never;
      });
      setActiveSidebarSessionId('chat');
      const first = openDmThreadTab({ ...topicA, focusMessageId: 'reply' });
      await waitFor(() => expect(tabsApi().list).toHaveBeenCalled());
      setActiveSidebarSessionId('other-chat');
      const second = await openDmThreadTab({ ...topicB, rootSessionId: 'other-chat' });
      vi.mocked(tabsApi().upsert).mockClear();
      mocks.visibilityRequests = [];
      cold.resolve();
      expect(await first).toBeNull();
      expect(getBucket('other-chat').activeTabId).toBe(second);
      expect(getBucket('chat').tabs.map(tab => tab.state)).toEqual(tabs.map(tab => tab.state));
      expect(getBucket('chat').activeTabId).toBeNull();
      expect(tabsApi().upsert).not.toHaveBeenCalled();
      expect(mocks.visibilityRequests).toEqual([]);
    });

    it.each([['another companion', 'other-chat'], ['a page without a chat', null]])(
      'stays closed after the user left for %s and came back while it was loading', async (_label, elsewhere) => {
        const cold = Promise.withResolvers<never>();
        vi.mocked(tabsApi().list).mockImplementationOnce(() => cold.promise);
        setActiveSidebarSessionId('chat');
        const opening = openDmThreadTab(topicA);
        await waitFor(() => expect(tabsApi().list).toHaveBeenCalled());
        setActiveSidebarSessionId(elsewhere);
        await Promise.resolve();
        setActiveSidebarSessionId('chat');
        cold.resolve({ tabs: [], activeTabId: null, persistable: true } as never);
        expect(await opening).toBeNull();
        expect(getBucket('chat').tabs).toHaveLength(0);
        expect(mocks.visibilityRequests).toEqual([]);
      },
    );

    it('still opens when the current companion only registers itself again while loading', async () => {
      const cold = Promise.withResolvers<never>();
      vi.mocked(tabsApi().list).mockImplementationOnce(() => cold.promise);
      setActiveSidebarSessionId('chat');
      const opening = openDmThreadTab(topicA);
      await waitFor(() => expect(tabsApi().list).toHaveBeenCalled());
      setActiveSidebarSessionId(null);
      setActiveSidebarSessionId('chat');
      await Promise.resolve();
      cold.resolve({ tabs: [], activeTabId: null, persistable: true } as never);
      const a = await opening;
      expect(a).not.toBeNull();
      expect(getBucket('chat').activeTabId).toBe(a);
    });

    it.each(['new', 'already open', 'already open with a focus target'])('returns to the plugin tab when opening a topic that is %s fails', async (saved) => {
      if (saved !== 'new') await openDmThreadTab(topicA);
      const b = await openDmThreadTab(topicB);
      const tabs = getBucket('chat').tabs.map(tab => tab.id);
      const plugin = addGlobalPluginTab('demo')!;
      setActiveGlobalTabId(plugin.id);
      vi.mocked(saved === 'already open' ? tabsApi().setActive : tabsApi().upsert).mockRejectedValueOnce(new Error('boom'));
      const target = saved === 'already open with a focus target' ? { ...topicA, focusMessageId: 'reply' } : topicA;
      await expect(openDmThreadTab(target)).rejects.toThrow('boom');
      expect(getActiveGlobalTabId()).toBe(plugin.id);
      expect(getBucket('chat').activeTabId).toBe(b);
      expect(getBucket('chat').tabs.map(tab => tab.id)).toEqual(tabs);
    });

    it.each(['picked another tab', 'closed the topic', 'left for another companion'])(
      'does not return to the plugin tab when the open fails after the user %s', async (action) => {
        setActiveSidebarSessionId('chat');
        const b = await openDmThreadTab(topicB);
        setActiveGlobalTabId(addGlobalPluginTab('demo')!.id);
        const failure = Promise.withResolvers<never>();
        vi.mocked(tabsApi().upsert).mockClear();
        vi.mocked(tabsApi().upsert).mockImplementationOnce(() => failure.promise);
        const opening = openDmThreadTab({ ...topicA, threadSessionId: null });
        const failed = expect(opening).rejects.toThrow('boom');
        await writeStarted();
        let closing: Promise<void> | undefined;
        if (action === 'picked another tab') await setActiveTab('chat', b);
        else if (action === 'closed the topic') {
          closing = closeTab('chat', getBucket('chat').activeTabId!);
          await waitFor(() => expect(getBucket('chat').activeTabId).toBe(b));
        } else setActiveSidebarSessionId('other-chat');
        failure.reject(new Error('boom'));
        await failed;
        await closing;
        expect(getActiveGlobalTabId()).toBeNull();
        expect(getBucket('chat').activeTabId).toBe(b);
        expect(getBucket('chat').tabs.map(tab => tab.id)).toEqual([b]);
      },
    );

    it('still opens when its own companion becomes the current one during loading', async () => {
      const cold = Promise.withResolvers<never>();
      vi.mocked(tabsApi().list).mockImplementationOnce(() => cold.promise);
      setActiveSidebarSessionId(null);
      const opening = openDmThreadTab(topicA);
      setActiveSidebarSessionId('chat');
      cold.resolve({ tabs: [], activeTabId: null, persistable: true } as never);
      expect(getBucket('chat').activeTabId).toBeNull();
      const a = await opening;
      expect(getBucket('chat').activeTabId).toBe(a);
      expect(mocks.visibilityRequests).toEqual([{ visibility: 'open', sessionId: 'chat' }]);
    });
  });

  it('keeps the private topic open during editing and composition but allows Escape outside the editor', async () => {
    const state = { botId: 'bot', rootSessionId: 'chat', rootClientId: 'root', threadSessionId: 'one' };
    const tabId = await openDmThreadTab(state);
    if (tabId === null) throw new Error('Expected the private topic to open');
    const ctx = { sessionId: 'chat', tabId, workdir: '', remoteHostId: null,
      patchState: vi.fn(), onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {} };
    render(<UnavailableWorktreeProvider><DmThreadTabBody active ctx={ctx} state={state} /></UnavailableWorktreeProvider>);
    const draft = screen.getByRole('textbox', { name: 'Topic reply' });
    draft.focus();
    await act(async () => { fireEvent.keyDown(draft, { key: 'Escape' }); });
    expect(getBucket('chat').activeTabId).toBe(tabId);
    const panel = screen.getByRole('complementary');
    panel.tabIndex = -1;
    panel.focus();
    await act(async () => {
      fireEvent.keyDown(panel, { key: 'Escape', isComposing: true });
      fireEvent.keyDown(panel, { key: 'Escape', keyCode: 229 });
    });
    expect(getBucket('chat').activeTabId).toBe(tabId);
    fireEvent.keyDown(panel, { key: 'Escape' });
    await waitFor(() => expect(getBucket('chat').tabs).toHaveLength(0));
  });

  it('does not reactivate a private topic when its state write finishes after a newer selection', async () => {
    const topic = { botId: 'bot', rootSessionId: 'chat', rootClientId: 'a', threadSessionId: 'one' };
    const first = await openDmThreadTab(topic);
    const second = await openDmThreadTab({ ...topic, rootClientId: 'b', threadSessionId: 'two' });
    await openDmThreadTab({ ...topic, rootClientId: 'c', threadSessionId: 'three' });
    const tabs = window.electronAPI.localDb.rightSidebarTabs;
    const write = holdTabWrite();
    vi.mocked(tabs.upsert).mockImplementationOnce(write.write);
    const reopening = openDmThreadTab({ ...topic, focusMessageId: 'reply' });
    await write.started;
    await setActiveTab('chat', second, { userInitiated: true });
    write.release();
    expect(await reopening).toBe(first);
    expect(getBucket('chat').activeTabId).toBe(second);
    expect(getBucket('chat').tabs.find(tab => tab.id === first)?.state).toMatchObject({ focusMessageId: 'reply' });
    await openDmThreadTab(topic);
    expect(getBucket('chat').activeTabId).toBe(first);
  });

  it('keeps a newer global selection when activating a private topic takes time to persist', async () => {
    const topic = { botId: 'bot', rootSessionId: 'chat', rootClientId: 'a', threadSessionId: 'one' };
    const first = await openDmThreadTab(topic);
    await openDmThreadTab({ ...topic, rootClientId: 'b', threadSessionId: 'two' });
    const tabs = window.electronAPI.localDb.rightSidebarTabs;
    const write = holdTabWrite();
    vi.mocked(tabs.setActive).mockImplementationOnce(write.write);
    const reopening = openDmThreadTab(topic);
    await write.started;
    const globalTab = addGlobalPluginTab('demo')!;
    setActiveGlobalTabId(globalTab.id);
    write.release();
    expect(await reopening).toBe(first);
    expect(getActiveGlobalTabId()).toBe(globalTab.id);
  });

  it('opens, deduplicates, and focuses popped-out windows for companion DM topic tabs', async () => {
    const tabId = (await openDmThreadTab({
      botId: 'bot-1',
      rootSessionId: 'session-dm-1',
      rootClientId: 'msg-client-1',
      threadSessionId: 'thread-session-1',
      title: 'Follow up',
    }))!;
    expect(getBucket('session-dm-1').tabs).toHaveLength(1);
    expect(hydrateDmThreadTabState(getBucket('session-dm-1').tabs[0]!.state)).toEqual({
      botId: 'bot-1',
      rootSessionId: 'session-dm-1',
      rootClientId: 'msg-client-1',
      threadSessionId: 'thread-session-1',
      title: 'Follow up',
    });

    const sameId = await openDmThreadTab({
      botId: 'bot-1',
      rootSessionId: 'session-dm-1',
      rootClientId: 'msg-client-1',
    });
    expect(sameId).toBe(tabId);
    expect(getBucket('session-dm-1').tabs).toHaveLength(1);

    mocks.poppedOutIds.add(tabId);
    await openDmThreadTab({
      botId: 'bot-1',
      rootSessionId: 'session-dm-1',
      rootClientId: 'msg-client-1',
    });
    expect(mocks.focusTabWindow).toHaveBeenCalledWith(tabId, { userInitiated: true });
  });

  it('keeps remote topic tabs bound to their owning device and switches the target when reopened for another device', async () => {
    const tabId = await openDmThreadTab({
      botId: 'bot-1',
      rootSessionId: 'session-dm-remote',
      rootClientId: 'msg-client-remote',
      threadSessionId: 'thread-remote-1',
      title: 'Remote follow up',
      deviceId: 'home',
      deviceName: 'Home',
      botName: 'Writer',
    });
    expect(hydrateDmThreadTabState(getBucket('session-dm-remote').tabs[0]!.state)).toEqual({
      botId: 'bot-1',
      rootSessionId: 'session-dm-remote',
      rootClientId: 'msg-client-remote',
      threadSessionId: 'thread-remote-1',
      title: 'Remote follow up',
      deviceId: 'home',
      deviceName: 'Home',
      botName: 'Writer',
    });
    const sameId = await openDmThreadTab({
      botId: 'bot-1',
      rootSessionId: 'session-dm-remote',
      rootClientId: 'msg-client-remote',
      threadSessionId: 'thread-remote-2',
      deviceId: 'other',
      deviceName: 'Other',
      botName: 'Writer',
    });
    expect(sameId).toBe(tabId);
    expect(hydrateDmThreadTabState(getBucket('session-dm-remote').tabs[0]!.state)).toMatchObject({
      deviceId: 'other',
      deviceName: 'Other',
      threadSessionId: 'thread-remote-2',
    });
  });

  it.each([
    [true, 'other'],
    [true, undefined],
    [false, 'other'],
    [false, undefined],
  ] as const)('routes matching DM roots across devices (popup %s, target %s)', async (popup, deviceId) => {
    const root = { rootSessionId: 'shared', rootClientId: 'msg', botId: 'bot' };
    const home = { ...root, deviceId: 'home', deviceName: 'Home', botName: 'Writer', threadSessionId: 'old' };
    const first = (await openDmThreadTab(home))!;
    const bucket = () => getBucket(root.rootSessionId);
    if (popup) {
      mocks.poppedOutIds.add(first);
      mocks.poppedOutByTopicKey.set(topicKeyForTab(bucket().tabs[0]!)!, first);
    }
    const target = await openDmThreadTab({ ...root, deviceId, threadSessionId: 'new', focusMessageId: 'reply' });
    expect(mocks.focusTabWindow).not.toHaveBeenCalled();
    expect(bucket().activeTabId).toBe(target);
    const state = hydrateDmThreadTabState(bucket().tabs.find(tab => tab.id === target)!.state);
    expect(state).toMatchObject({ threadSessionId: 'new', focusMessageId: 'reply' });
    expect(state.deviceId).toBe(deviceId);
    expect(state.deviceName).toBeUndefined();
    expect(state.botName).toBeUndefined();
    if (popup) {
      expect(target).not.toBe(first);
      expect(await openDmThreadTab(home)).toBe(first);
      expect(mocks.focusTabWindow).toHaveBeenCalledWith(first, { userInitiated: true });
    } else {
      expect(target).toBe(first);
    }
  });

  it('filters the "+" tab creation menu for group buckets vs task buckets', () => {
    const groupMenu = renderHook(() =>
      useTabCreationMenu({
        sessionId: botGroupSidebarSessionId('g1'),
        subagentsAvailable: true,
        reviewAvailable: true,
        onSelect: vi.fn(),
      }),
    );
    const groupKinds = groupMenu.result.current.items.map((item) => item.kind);
    expect(groupKinds).toContain('group-thread-list');
    expect(groupKinds).toContain('web-browser');
    expect(groupKinds).not.toContain('file-browser');
    expect(groupKinds).not.toContain('terminal');
    expect(groupKinds).not.toContain('review');

    const taskMenu = renderHook(() =>
      useTabCreationMenu({
        sessionId: 'task-session-1',
        subagentsAvailable: false,
        reviewAvailable: true,
        onSelect: vi.fn(),
      }),
    );
    const taskKinds = taskMenu.result.current.items.map((item) => item.kind);
    expect(taskKinds).not.toContain('group-thread-list');
    expect(taskKinds).toContain('file-browser');
    expect(taskKinds).toContain('web-browser');
  });

  it('omits duplicate header and private resize separator when ThreadPanel is embedded in a tab', () => {
    render(
      <ThreadPanel
        embedded
        title="Duplicate Title"
        onClose={vi.fn()}
        actions={<button type="button">Follow</button>}
        resize={{
          width: 400,
          isDragging: false,
          handleProps: {
            'aria-valuemin': 280,
            'aria-valuemax': 600,
            'aria-valuenow': 400,
            onPointerDown: vi.fn(),
            onPointerMove: vi.fn(),
            onPointerUp: vi.fn(),
            onPointerCancel: vi.fn(),
            onLostPointerCapture: vi.fn(),
            onKeyDown: vi.fn(),
          },
        }}
      >
        <div>Body</div>
      </ThreadPanel>,
    );

    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.queryByRole('separator')).toBeNull();
    expect(screen.getByText('Follow')).not.toBeNull();
    expect(screen.getByText('Body')).not.toBeNull();
  });

  it('clears active global tab when opening a topic tab so the topic tab becomes visible immediately', async () => {
    const globalTab = addGlobalPluginTab('demo')!;
    setActiveGlobalTabId(globalTab.id);
    expect(getActiveGlobalTabId()).toBe(globalTab.id);

    await openGroupThreadTab({ groupId: 'g-focus', rootId: 'root-focus', title: 'Focus topic' });
    expect(getActiveGlobalTabId()).toBeNull();

    setActiveGlobalTabId(globalTab.id);
    await openDmThreadTab({
      botId: 'bot-focus',
      rootSessionId: 'dm-focus',
      rootClientId: 'client-1',
    });
    expect(getActiveGlobalTabId()).toBeNull();
  });

  it('reloads GroupThreadTabBody when dataOwnerGeneration advances during pop-out window auth bootstrap and supplies a Router for useNavigate()', async () => {
    mocks.inSidebarWindow = true;
    let resolveStale!: (value: unknown) => void;
    let callCount = 0;
    const getBotGroup = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((resolve) => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        group: {
          id: 'g-popout',
          name: 'Popout Group',
          serverBacked: true,
          members: [],
          messages: [],
          round: { status: 'idle', speakers: [] },
        },
      });
    });

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      ...(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI,
      maker: {
        listBotGroups: vi.fn(async () => ({ ok: true, groups: [] })),
        getBotGroup,
        onBotGroupChanged: vi.fn(() => () => {}),
        chatServer: {
          mask: vi.fn(async () => ({ ok: true, masked: false })),
          mentions: vi.fn(async () => ({ ok: true, mentions: [] })),
        },
      },
    };

    render(
      <GroupThreadTabBody
        state={{ groupId: 'g-popout', rootId: 'root-popout', title: 'Topic' }}
        ctx={{
          tabId: 't-popout',
          sessionId: botGroupSidebarSessionId('g-popout'),
          workdir: '',
          remoteHostId: null,
          patchState: vi.fn(),
          onVisibilityChange: () => () => {},
          setCloseInterceptor: () => () => {},
        }}
      />,
      { wrapper: ConfirmDialogProvider },
    );

    await waitFor(() => expect(getBotGroup).toHaveBeenCalledTimes(1));

    act(() => {
      setDataOwnerGeneration('user-1', 1);
    });
    await act(async () => {
      resolveStale({ ok: true, group: { id: 'g-popout', members: [], messages: [], round: { status: 'idle', speakers: [] } } });
    });

    await waitFor(() => {
      expect(screen.getByTestId('mock-chat-thread-panel').textContent).toBe('g-popout:root-popout');
    });
    expect(getBotGroup).toHaveBeenCalledTimes(2);
  });

  it('restores a saved old topic in the new main chat and reads its cold root on activation', async () => {
    const tabs = window.electronAPI.localDb.rightSidebarTabs;
    const tabId = (await openDmThreadTab({ botId: 'companion', sidebarSessionId: 'current', rootSessionId: 'previous',
      rootClientId: 'same-opening', threadSessionId: 'old-topic' }))!;
    const [saved] = vi.mocked(tabs.upsert).mock.calls[0]!;
    expect(saved.sessionId).toBe('current');
    const ctx = { sessionId: 'current', tabId, workdir: '', remoteHostId: null,
      patchState: vi.fn(), onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {} };
    const panel = (active: boolean) => <UnavailableWorktreeProvider><DmThreadTabBody active={active} ctx={ctx}
      state={hydrateDmThreadTabState(getBucket('current').tabs[0]!.state)} /></UnavailableWorktreeProvider>;
    render(panel(false)).unmount();
    _resetStore();
    vi.mocked(tabs.list).mockResolvedValue({ activeTabId: tabId,
      tabs: [{ ...saved, state: saved.state, isActive: true, createdAt: 1, updatedAt: 1 }] });
    await ensureHydrated('current');
    expect(getBucket('current').activeTabId).toBe(tabId);
    const pending = Promise.withResolvers<{ id: string; clientId: string; role: string; content: string; createdAt: string }[]>();
    const around = vi.fn(() => pending.promise);
    Object.assign(window.electronAPI.localDb, { messages: { aroundClientId: around } });
    const restored = render(panel(false));
    expect(around).not.toHaveBeenCalled();
    restored.rerender(panel(true));
    await waitFor(() => expect(around).toHaveBeenCalledWith('previous', 'same-opening', { radius: 0 }));
    expect(screen.queryByText('bots.dmThread.rootNotLoaded')).toBeNull();
    await act(async () => pending.resolve([{ id: 'm1', clientId: 'same-opening', role: 'user', content: 'original after restore',
      createdAt: '2026-12-13T12:00:00Z' }]));
    expect(await screen.findByText('original after restore')).toBeTruthy();
    expect(screen.getByLabelText('Topic reply').getAttribute('data-sidebar-target')).toBe('current');
  });

  it('distinguishes identical message IDs from two main chats inside the current sidebar', async () => {
    const shared = { botId: 'bot', sidebarSessionId: 'current', rootClientId: 'same-message' };
    const current = await openDmThreadTab({ ...shared, rootSessionId: 'current', threadSessionId: 'current-topic' });
    const previous = await openDmThreadTab({ ...shared, rootSessionId: 'previous', threadSessionId: 'previous-topic' });
    expect(previous).not.toBe(current);
    expect(getBucket('current').activeTabId).toBe(previous);
    expect(await openDmThreadTab({ ...shared, rootSessionId: 'current', threadSessionId: 'current-topic' })).toBe(current);
  });

  it('focuses an already popped-out topic window via topicKey even when the tab is absent from the local bucket', async () => {
    const groupId = 'g-cross';
    const sid = botGroupSidebarSessionId(groupId);
    mocks.poppedOutByTopicKey.set(groupThreadTopicKey(groupId, 'root-remote'), 'tab-pop-topic');
    mocks.poppedOutByTopicKey.set(groupThreadListTopicKey(groupId), 'tab-pop-list');
    mocks.poppedOutByTopicKey.set(dmThreadTopicKey('dm-cross', 'client-remote'), 'tab-pop-dm');

    const focusedGroupId = await openGroupThreadTab({
      groupId,
      rootId: 'root-remote',
      focusMessageId: 'reply-77',
    });
    expect(focusedGroupId).toBe('tab-pop-topic');
    expect(getBucket(sid).tabs).toHaveLength(0);
    expect(mocks.focusTabWindow).toHaveBeenCalledWith('tab-pop-topic', {
      userInitiated: true,
      statePatch: expect.objectContaining({
        focusMessageId: 'reply-77',
        focusNonce: expect.any(Number),
      }),
    });

    mocks.focusTabWindow.mockClear();
    await toggleGroupThreadListTab(groupId, false);
    expect(getBucket(sid).tabs).toHaveLength(0);
    expect(mocks.focusTabWindow).toHaveBeenCalledWith('tab-pop-list', { userInitiated: true });

    mocks.focusTabWindow.mockClear();
    const focusedDmId = await openDmThreadTab({
      botId: 'bot-cross',
      rootSessionId: 'dm-cross',
      rootClientId: 'client-remote',
    });
    expect(focusedDmId).toBe('tab-pop-dm');
    expect(getBucket('dm-cross').tabs).toHaveLength(0);
    expect(mocks.focusTabWindow).toHaveBeenCalledWith('tab-pop-dm', { userInitiated: true });
  });

  it('reveals a hidden group-thread-list instead of closing it when a global tab is active, and adopts an existing main-window topic clicked from a popped-out window', async () => {
    const groupId = 'g-adopt';
    const sid = botGroupSidebarSessionId(groupId);
    const listId = await openGroupThreadListTab({ groupId });
    const topicId = await openGroupThreadTab({ groupId, rootId: 'root-main', title: 'Main topic' });
    await openGroupThreadListTab({ groupId });
    expect(getBucket(sid).activeTabId).toBe(listId);

    const globalTab = addGlobalPluginTab('demo')!;
    setActiveGlobalTabId(globalTab.id);
    await toggleGroupThreadListTab(groupId, false);
    expect(getBucket(sid).tabs.some((tab) => tab.id === listId)).toBe(true);
    expect(getActiveGlobalTabId()).toBeNull();

    mocks.inSidebarTabWindow = true;
    const adoptedId = await openGroupThreadTab({ groupId, rootId: 'root-main' });
    expect(adoptedId).toBe(topicId);
    expect(mocks.adoptTab).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: topicId,
        sessionId: sid,
        topicKey: groupThreadTopicKey(groupId, 'root-main'),
      }),
    );
  });

  it('formats group thread tab titles as author + mention-stripped content with clean fallbacks', () => {
    const zhT = ((key: string, params?: Record<string, unknown>) => {
      if (key === 'bots.groupChat.sidebar.preview') return `${params?.name}：${params?.text}`;
      if (key === 'bots.groupChat.server.thread.rootKind.image') return '图片';
      if (key === 'bots.groupChat.server.thread.rootKind.file') return '文件';
      if (key === 'bots.groupChat.server.thread.rootKind.task') return '任务';
      if (key === 'bots.dmThread.you') return '你';
      return key;
    }) as unknown as TFunction;

    const members: BotGroupMemberView[] = [
      {
        botId: 'ask-cindy',
        actorId: 'ask-cindy',
        actorKind: 'bot',
        isOwned: false,
        ownerName: 'Kai',
        name: 'Ask Cindy (Kai)',
        displayName: 'Ask Cindy',
        avatar: '',
        avatarColor: '',
        status: 'active',
      },
      {
        botId: 'u-self',
        actorId: 'u-self',
        actorKind: 'human',
        isSelf: true,
        name: '林溪',
        orgName: '示例团队',
        showOrgName: true,
        avatar: '',
        avatarColor: '',
        status: 'active',
      },
    ];

    const root = (overrides: Partial<BotGroupMessageView>): BotGroupMessageView => ({
      id: 'm1',
      sequence: 1,
      kind: 'message',
      authorKind: 'user',
      isSelf: true,
      authorBotId: 'u-self',
      authorName: '林溪',
      content: '',
      mentions: { all: false, botIds: ['ask-cindy'] },
      noticeCode: null,
      planId: null,
      files: [],
      attachments: [],
      createdAt: 1000,
      ...overrides,
    });

    expect(
      formatGroupThreadTabTitle({
        root: root({ content: '@Ask Cindy (Kai) 伙伴列表状态不对' }),
        members,
        t: zhT,
      }),
    ).toBe('林溪：伙伴列表状态不对');

    expect(
      formatGroupThreadTabTitle({
        root: root({ content: '@Ask Cindy (Kai) @所有人 **# [需求文档](https://example.com) 评审**' }),
        members,
        t: zhT,
      }),
    ).toBe('林溪：需求文档 评审');

    expect(
      formatGroupThreadTabTitle({
        root: root({ title: '话题模式一期评审', content: '@Ask Cindy (Kai) 详细说明' }),
        members,
        t: zhT,
      }),
    ).toBe('林溪：话题模式一期评审');

    expect(
      formatGroupThreadTabTitle({
        root: root({ content: '@cindy/maker-shared 排查 @Ask Cindy' }),
        members,
        t: zhT,
      }),
    ).toBe('林溪：@cindy/maker-shared 排查 @Ask Cindy');

    expect(
      formatGroupThreadTabTitle({
        root: root({ authorKind: 'bot', isSelf: false, authorBotId: 'ask-cindy', authorName: 'Ask Cindy (Kai)', content: '已完成排查' }),
        members,
        t: zhT,
      }),
    ).toBe('Ask Cindy：已完成排查');
    expect(
      formatGroupThreadTabTitle({
        root: root({ authorBotId: null, isSelf: false, authorName: 'Christopher Alexander', content: '检查发布脚本' }),
        members,
        t: zhT,
      }),
    ).toBe('Christoph…：检查发布脚本');

    expect(
      formatGroupThreadTabTitle({
        root: root({
          content: '@Ask Cindy (Kai)',
          attachments: [{ id: 'a1', name: 'screen.png', category: 'image', mimeType: 'image/png', size: 10, url: null, path: null }],
        }),
        members,
        t: zhT,
      }),
    ).toBe('林溪：[图片]');
    expect(
      formatGroupThreadTabTitle({
        root: root({ content: '@Ask Cindy (Kai)' }),
        members,
        t: zhT,
      }),
    ).toBe('林溪：@Ask Cindy (Kai)');

    expect(formatGroupThreadTabTitle({ root: root({ deleted: true, content: '已删除' }), members, t: zhT })).toBeUndefined();

    expect(
      formatGroupThreadTabTitle({
        root: root({
          authorKind: 'bot',
          isSelf: false,
          authorBotId: 'ask-cindy',
          authorName: 'Ask Cindy (Kai)',
          content: '已生成 [验收报告](cindy-attachment://60000000-0000-4000-8000-000000000001) 请查收',
        }),
        members,
        t: zhT,
      }),
    ).toBe('Ask Cindy：已生成 验收报告 请查收');
  });

  it('opens a server-indexed group thread from the list tab with author + mention-stripped tab title', async () => {
    const groupId = 'g-thread-title';
    const members: BotGroupMemberView[] = [
      {
        botId: 'ask-cindy',
        actorId: 'ask-cindy',
        actorKind: 'bot',
        isOwned: false,
        ownerName: 'Kai',
        name: 'Ask Cindy (Kai)',
        displayName: 'Ask Cindy',
        avatar: '',
        avatarColor: '',
        status: 'active',
      },
    ];
    const indexedSummary: BotGroupThreadSummary = {
      rootId: 'root-indexed',
      rootText: '@Ask Cindy (Kai) Cindy 侧边栏优化',
      rootAuthorName: 'Kai',
      rootAuthorBotId: null,
      rootCreatedAt: Date.now(),
      replyCount: 2,
      lastReply: null,
      unread: { count: 0, mentioned: false },
    };
    const getBotGroup = vi.fn(async () => ({
      ok: true,
      group: { id: groupId, serverBacked: true, supportsGroupThreadIndex: true, members, threads: [] },
    }));
    const listThreads = vi.fn(async () => ({
      ok: true,
      threads: [indexedSummary],
      hasMore: false,
      nextBefore: null,
    }));
    Object.assign(window.electronAPI, { maker: { getBotGroup, listBotGroups: vi.fn(), chatServer: { listThreads } } });
    setDataOwnerGeneration('thread-title-owner', 1);

    const ctx = {
      sessionId: botGroupSidebarSessionId(groupId),
      tabId: 'topic-list-title',
      workdir: '',
      remoteHostId: null,
      patchState: vi.fn(),
      onVisibilityChange: () => () => {},
      setCloseInterceptor: () => () => {},
    };
    render(<GroupThreadListTabBody state={{ groupId, filter: 'all' }} ctx={ctx} />);
    const rowButton = await screen.findByText('@Ask Cindy (Kai) Cindy 侧边栏优化');
    await act(async () => {
      fireEvent.click(rowButton);
    });

    const opened = getBucket(botGroupSidebarSessionId(groupId)).tabs.find((tab) => tab.kind === 'group-thread');
    expect(opened).toBeTruthy();
    expect(hydrateGroupThreadTabState(opened!.state).title).toBe('Kai: Cindy 侧边栏优化');
  });

  it('reuses a live cached group detail in GroupThreadTabBody without an immediate getBotGroup reload', async () => {
    clearBotGroupDetails();
    setDataOwnerGeneration('user-cached', 1);
    const getBotGroup = vi.fn(async () => ({ ok: true, group: { id: 'g-cached', members: [], messages: [], round: { status: 'idle', speakers: [] } } }));
    let onChanged: ((payload: { groupId?: string; change?: string }, stamp?: unknown) => void) | undefined;
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      ...(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI,
      maker: {
        listBotGroups: vi.fn(async () => ({ ok: true, groups: [] })),
        getBotGroup,
        onBotGroupChanged: vi.fn((cb) => {
          onChanged = cb;
          return () => {};
        }),
        chatServer: {
          mask: vi.fn(async () => ({ ok: true, masked: false })),
          mentions: vi.fn(async () => ({ ok: true, mentions: [] })),
        },
      },
    };
    const commit = beginBotGroupDetailRead(getDataOwnerGeneration(), 'g-cached', false);
    commit({
      id: 'g-cached',
      name: 'Cached Group',
      serverBacked: true,
      members: [],
      messages: [],
      round: { status: 'idle', speakers: [] },
    } as never);

    render(
      <GroupThreadTabBody
        state={{ groupId: 'g-cached', rootId: 'root-cached', title: 'Topic' }}
        ctx={{
          tabId: 't-cached',
          sessionId: botGroupSidebarSessionId('g-cached'),
          workdir: '',
          remoteHostId: null,
          patchState: vi.fn(),
          onVisibilityChange: () => () => {},
          setCloseInterceptor: () => () => {},
        }}
      />,
      { wrapper: ConfirmDialogProvider },
    );

    await waitFor(() => {
      expect(screen.getByTestId('mock-chat-thread-panel').textContent).toBe('g-cached:root-cached');
    });
    expect(getBotGroup).not.toHaveBeenCalled();

    act(() => {
      onChanged?.({ groupId: 'g-cached', change: 'messages' }, { dataOwnerId: 'user-cached', generation: 1 });
    });
    expect(getBotGroup).not.toHaveBeenCalled();
    clearBotGroupDetails();
  });

  it('derives topic keys from bot-group sessionId when tab state omits groupId', () => {
    const sid = botGroupSidebarSessionId('g-fallback');
    expect(topicKeyForTab({ kind: 'group-thread', state: { rootId: 'root-1' } }, sid)).toBe(
      'group-thread:g-fallback:root-1',
    );
    expect(topicKeyForTab({ kind: 'group-thread-list', state: {} }, sid)).toBe(
      'group-thread-list:g-fallback',
    );
  });
});
