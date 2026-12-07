// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：调用 `openGroupThreadTab`、`openGroupThreadListTab`、`toggleGroupThreadListTab`、
 *   `openDmThreadTab`、`useTabCreationMenu` 与 `ThreadPanel(embedded)`，验证群聊话题、群聊话题列表和
 *   伙伴私聊话题作为原生 `RightSidebar` 页签打开、去重、聚焦已弹出独立窗口、切换关闭以及群聊菜单过滤。
 * - Bug／规则依据：伙伴与群聊话题统一走主窗口右侧边栏页签体系，支持扩缩窗、多页签并存和弹出独立窗口。
 * - 现有覆盖缺口：既有 `RightSidebar` 测试不含 `group-thread` / `group-thread-list` / `dm-thread` 三类页签与
 *   `bot-group:` 虚拟桶的菜单过滤与弹出窗口聚焦分支。
 * - 最小失败输入：向群聊桶连续打开同一 `rootId` 话题、对已弹出 tab 再次打开、在群聊桶与任务桶下分别拉取创建菜单。
 * - #15651：用已保存的私聊话题挂载独立窗口的实际页签体和任务工作树读取，
 *   验证在没有工作树上下文和读权限时仍能显示回复框。
 * - #15099：服务端支持话题索引、群详情无本地话题时，原生话题列表页签仍能显示服务端首屏、
 *   按游标加载历史页，并搜索本地尚未加载的话题。已缓存群详情的隐藏页签保持停读，显示时继续查询。
 * - tier：unit（jsdom，纯内存 store 与 mock IPC，无真实等待）。
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: mocks.t }),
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
    ChatThreadPanel: ({ group, rootId }: { group: { id: string }; rootId: string }) => {
      // Mirrors BotGroupSingleProgressStrip calling useNavigate() inside ChatThreadPanel.
      if (mocks.inSidebarWindow) useNavigate();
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
    CCAgentSessionView: ({ sessionIdProp, messageStreamHeader }: {
      sessionIdProp: string;
      messageStreamHeader: import('react').ReactNode;
    }) => {
      useTaskInfoWorktree({ id: sessionIdProp, workingDir: null }, true, { observeTelemetry: true });
      return <>{messageStreamHeader}<textarea aria-label="Topic reply" /></>;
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
  inSidebarTabWindow: false,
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
import { _resetStore, getBucket } from '../store';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  getActiveGlobalTabId,
  setActiveGlobalTabId,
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
  groupThreadListTopicKey,
  groupThreadTopicKey,
  hydrateDmThreadTabState,
  hydrateGroupThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import { ThreadPanel } from '@/features/bots/ThreadPanel';
import { preloadBotGroupDetail } from '@/features/bots/botGroupDetailCache';
import { __resetTabHostingForTest } from '../lib/tabHosting';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { DmThreadTabBody } from '../plugins/dm-thread/DmThreadTabBody';
import { GroupThreadListTabBody, GroupThreadTabBody } from '../plugins/group-thread/GroupThreadTabBody';

let offVisibility: (() => void) | null = null;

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
  mocks.inSidebarTabWindow = false;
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
  // #15651: a persisted private topic opens directly in a detached renderer with no worktree IPC.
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
    </>);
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

    // Reopening the same rootId reuses the tab and updates focusMessageId instead of duplicating.
    const sameId = await openGroupThreadTab({
      groupId: 'g1',
      rootId: 'root-1',
      focusMessageId: 'reply-9',
    });
    expect(sameId).toBe(tabId);
    expect(getBucket(sid).tabs).toHaveLength(1);
    expect(hydrateGroupThreadTabState(getBucket(sid).tabs[0]!.state).focusMessageId).toBe('reply-9');

    // A second root opens a sibling tab so multiple group topics coexist in the tab strip.
    const secondId = await openGroupThreadTab({ groupId: 'g1', rootId: 'root-2' });
    expect(secondId).not.toBe(tabId);
    expect(getBucket(sid).tabs).toHaveLength(2);
    expect(getBucket(sid).activeTabId).toBe(secondId);

    // If the first topic tab was popped out into its own window, opening it focuses that window.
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

    // Toggling while visible & active closes the list tab.
    await toggleGroupThreadListTab('g2', false);
    expect(getBucket(sid).tabs).toHaveLength(0);

    // Toggling again reopens it.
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

  it('opens, deduplicates, and focuses popped-out windows for companion DM topic tabs', async () => {
    const tabId = await openDmThreadTab({
      botId: 'bot-1',
      rootSessionId: 'session-dm-1',
      rootClientId: 'msg-client-1',
      threadSessionId: 'thread-session-1',
      title: 'Follow up',
    });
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
    );

    await waitFor(() => expect(getBotGroup).toHaveBeenCalledTimes(1));

    // AuthProvider finishes initialize() in the newly opened SidebarTabWindow, bumping generation 0 -> 1.
    act(() => {
      setDataOwnerGeneration('user-1', 1);
    });
    // Even if the stale generation-0 response resolves now, the generation-1 reload must succeed and render.
    await act(async () => {
      resolveStale({ ok: true, group: { id: 'g-popout', members: [], messages: [], round: { status: 'idle', speakers: [] } } });
    });

    await waitFor(() => {
      expect(screen.getByTestId('mock-chat-thread-panel').textContent).toBe('g-popout:root-popout');
    });
    expect(getBotGroup).toHaveBeenCalledTimes(2);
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

    // Group topic opened inside a popped-out window (absent from main window bucket):
    // clicking it again in main chat must focus that window and forward focusMessageId, not duplicate.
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

    // Toggling the header topic-list button while the list lives in a popped-out window focuses it.
    mocks.focusTabWindow.mockClear();
    await toggleGroupThreadListTab(groupId, false);
    expect(getBucket(sid).tabs).toHaveLength(0);
    expect(mocks.focusTabWindow).toHaveBeenCalledWith('tab-pop-list', { userInitiated: true });

    // DM topic popped out in another window focuses that window without duplicating locally.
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

    // When a global tab covers the topic list, toggling the header Topics button reveals the list instead of closing it.
    const globalTab = addGlobalPluginTab('demo')!;
    setActiveGlobalTabId(globalTab.id);
    await toggleGroupThreadListTab(groupId, false);
    expect(getBucket(sid).tabs.some((tab) => tab.id === listId)).toBe(true);
    expect(getActiveGlobalTabId()).toBeNull();

    // Inside a popped-out window, clicking an existing main-window topic (present in handoff bucket but not hosted here)
    // adopts it into the popped-out window instead of dropping the click.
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
});
