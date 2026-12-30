/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { BotGroupMessageTasks } from '@/features/bots/BotGroupTaskCard';
import { BotGroupViewSessionContext } from '@/features/bots/botGroupViewSessionContext';
import { clearBotGroupDetails } from '@/features/bots/botGroupDetailCache';
import * as groupMessageLocate from '@/features/bots/groupMessageLocate';
import { botGroupSidebarSessionId, hydrateGroupThreadTabState } from '@/features/bots/botGroupSidebarSession';
import { CindyMakeSessionGate } from '@/features/cc-agent/CindyMakeSessionGate';
import { SessionRouteOriginGate } from '@/features/cc-agent/SessionRouteOriginGate';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { makerChatStore } from '@/lib/makerChatStore';
import { sessionsStore } from '@/lib/sessionsStore';
import type { BotGroupDetail, BotGroupMessageView } from '../../../../shared/botGroupChat';
import { GroupThreadTabBody } from '../plugins/group-thread/GroupThreadTabBody';

const mocks = vi.hoisted(() => ({
  t: (key: string) => key, sidebar: true, tab: true, selfDeviceId: 'device-self' as string | null,
  getBotGroup: vi.fn(), sendBotGroupMessage: vi.fn(), thread: vi.fn(), reply: vi.fn(), shareToMain: vi.fn(),
  classifyPath: vi.fn(), cacheImageFromPath: vi.fn(), filePaths: new Map<File, string>(),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: mocks.t, i18n: { language: 'en-US', resolvedLanguage: 'en' } }),
}));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => mocks.sidebar }));
vi.mock('@/lib/sidebarTabWindow', () => ({ isSidebarTabWindow: () => mocks.tab }));
vi.mock('@/features/bots/companionCloudStore', async (original) => {
  const actual = await original<typeof import('@/features/bots/companionCloudStore')>();
  return { ...actual, useCompanionCloud: () => ({ ...actual.getCompanionCloudSnapshot(), selfDeviceId: mocks.selfDeviceId }) };
});

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 0 });
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});
function makeMessage(overrides: Partial<BotGroupMessageView> = {}): BotGroupMessageView {
  return {
    id: 'root-1',
    sequence: 1,
    kind: 'message',
    authorKind: 'user',
    authorBotId: null,
    authorName: 'Alice',
    content: 'Topic root message',
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<BotGroupDetail> = {}): BotGroupDetail {
  const root = makeMessage();
  return {
    id: 'g1',
    name: 'Test Group',
    serverBacked: true,
    replyMode: 'all',
    speakingMode: 'auto',
    members: [
      {
        actorId: 'me',
        botId: 'me',
        actorKind: 'human',
        isSelf: true,
        role: 'owner',
        name: 'Alice',
        avatar: '',
        avatarColor: 'blue',
        status: 'active',
      },
      {
        botId: 'bot-1',
        name: 'Aster',
        avatar: '',
        avatarColor: 'green',
        status: 'active',
        isOwned: true,
      },
    ],
    organizerBotId: 'bot-1',
    projectDir: null,
    messages: [root],
    round: {
      roundId: null,
      status: 'idle',
      roundLimit: 1,
      turns: 0,
      speakers: [],
    },
    openPlan: null,
    plans: [],
    threads: [],
    historyRevision: 'rev-1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  } as BotGroupDetail;
}

function installElectronApi() {
  const noopUnsub = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    onSelectionContextMenuAddToChat: () => noopUnsub,
    getFilePath: (file: File) => mocks.filePaths.get(file) ?? '',
    getFileThumbnail: vi.fn(async () => null),
    cacheImageFromPath: mocks.cacheImageFromPath,
    cleanupCachedImages: vi.fn(async () => {}),
    localDb: {
      sessionShare: {
        classifyPath: mocks.classifyPath,
      },
      bots: {
        readState: {
          get: vi.fn(async () => ({ ownerId: 'account-a', positions: {} })),
          update: vi.fn(async () => ({ ownerId: 'account-a', positions: {} })),
          onChanged: () => noopUnsub,
        },
      },
    },
    maker: {
      onBotGroupChanged: () => noopUnsub,
      onBotGroupOutboxChanged: () => noopUnsub,
      onBotGroupMaskChanged: () => noopUnsub,
      getBotGroup: mocks.getBotGroup,
      listBotGroups: vi.fn(async () => ({ ok: true, groups: [] })),
      sendBotGroupMessage: mocks.sendBotGroupMessage,
      listBotGroupOutbox: vi.fn(async () => ({ ok: true, entries: [] })),
      getBotGroupMask: vi.fn(async () => ({ ok: true, active: false })),
      chatServer: {
        thread: mocks.thread,
        reply: mocks.reply,
        shareToMain: mocks.shareToMain,
        reactors: vi.fn(async () => ({ ok: true, reactors: [] })),
        reactorsPage: vi.fn(async () => ({ ok: true, reactors: [] })),
        readers: vi.fn(async () => ({ ok: true, readers: null })),
        followThread: vi.fn(async () => ({ ok: true, following: true })),
        listMentionHistory: vi.fn(async () => ({ ok: true, unreadMentions: [], history: [] })),
        markMentionsRead: vi.fn(async () => ({ ok: true })),
      },
    },
    onAuthStateChange: () => noopUnsub,
    deviceLink: {
      listDevices: vi.fn(async () => []),
      onPresenceChanged: () => noopUnsub,
      onStatusChanged: () => noopUnsub,
      getControlledState: vi.fn(async () => ({ controllers: [] })),
      onControlledChanged: () => noopUnsub,
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: () => noopUnsub,
      onRuntimeChanged: () => noopUnsub,
      onUiContributionsChanged: () => noopUnsub,
    },
    appearanceSettings: {
      getSync: () => ({}),
      onChanged: () => noopUnsub,
    },
    voiceInput: {
      getDataSnapshot: () => ({ settings: { shortcut: '' }, history: [] }),
      onDataChanged: () => noopUnsub,
      onEvent: () => noopUnsub,
    },
  });
}


const navigateGroupTopic = vi.fn(async () => true);
const idle = {
  pendingPermission: null, pendingAskUser: null, pendingInputHandoff: null, pendingPlanReview: {},
  pendingPluginSetup: null, pendingIssueConfirm: null, pendingRenameSessionsConfirm: null,
  pendingGhostGrantConfirm: null, pendingRemoteDesktopConfirmation: null,
};
const speaker = (topic: string) => ({
  botId: 'bot-1', threadRootId: topic, activity: 'reply', executionId: `execution-${topic}`,
  sessionId: `session-${topic}`, executionStatus: 'needs_input', isSelfRequested: true, startedAt: 1,
});
const liveTask = (taskId: string, extra: object) => ({ taskId, title: taskId, state: 'running', openable: true, ...extra });
const answer = (id: string, sequence: number, extra: object) => makeMessage({
  id, sequence, authorKind: 'bot', authorBotId: 'bot-1', authorName: 'Aster', content: id, ...extra,
} as Partial<BotGroupMessageView>);

function installTopicApi() {
  installElectronApi();
  Object.assign(window.electronAPI, { sidebarTabWindow: { navigateGroupTopic } });
  Object.assign(window.electronAPI.localDb, {
    sessions: { get: vi.fn(async (id: string) => ({ id, workingDir: '', status: 'active' })) },
  });
  Object.assign(window.electronAPI.deviceLink, { invoke: vi.fn(async () => null), onRemotePush: () => () => {},
    subscribe: vi.fn(async () => {}), unsubscribe: vi.fn(async () => {}) });
}

async function mount(topic = 'root-1', tabId = 'tab-1', override: {
  replies?: BotGroupMessageView[]; speakers?: object[]; ready?: string;
} = {}) {
  installTopicApi();
  const root = makeMessage({ id: topic });
  const replies = override.replies ?? [
    answer('reply-local', 2, {
      liveTask: liveTask('task-local', { here: true, deviceId: 'device-self' }),
      process: { groupId: 'g1', startedTasks: [{ taskId: 'task-private', deviceId: 'device-self' }] },
    }),
    answer('reply-remote', 3, {
      liveTask: liveTask('task-remote', { deviceId: 'device-other' }),
      process: { groupId: 'g1', startedTasks: [{ taskId: 'task-private-remote', deviceId: 'device-other' }] },
    }),
    answer('reply-closed', 4, { liveTask: liveTask('task-closed', { here: true, openable: false }) }),
  ];
  const group = makeGroup({
    messages: [root],
    round: { roundId: 'round-1', status: 'running', roundLimit: 1, turns: 0, speakers: override.speakers ?? [speaker(topic), speaker('other-topic')] },
  } as unknown as Partial<BotGroupDetail>);
  mocks.getBotGroup.mockResolvedValue({ ok: true, group });
  mocks.thread.mockResolvedValue({ ok: true, revision: '1', root, replies, executionFailures: [], hasMore: false });
  vi.spyOn(makerChatStore, 'getLightSnapshot').mockReturnValue(idle as never);
  const ctx = {
    tabId, sessionId: botGroupSidebarSessionId('g1'), workdir: '', remoteHostId: null,
    patchState: vi.fn(), onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {},
  };
  const content = <GroupThreadTabBody state={{ groupId: 'g1', rootId: topic }} ctx={ctx} />;
  const location = { path: '' };
  const Location = () => { location.path = useLocation().pathname; return null; };
  render(<ConfirmDialogProvider><Tooltip.Provider>{mocks.sidebar ? content : (
    <MemoryRouter initialEntries={['/bots/groups/g1']}>
      <Location /><Routes><Route path="*" element={content} /></Routes>
    </MemoryRouter>
  )}</Tooltip.Provider></ConfirmDialogProvider>);
  await screen.findByText(override.ready ?? 'task-local');
  return location;
}

function entries() {
  const process = screen.getAllByRole('button', { name: 'bots.groupChat.progress.viewProcess' });
  const notices = process.filter(button => !button.closest('[data-testid="bot-group-work"]'));
  expect(process).toHaveLength(2);
  expect(notices).toHaveLength(1);
  const cards = screen.getAllByRole('button').filter(button =>
    button.getAttribute('aria-label') === 'bots.groupChat.task.open'
    || button.closest('[data-testid="bot-group-private-task"]'));
  expect(cards).toHaveLength(4);
  expect(screen.getByText('task-closed').closest('button')).toBeNull();
  return [notices[0]!, ...cards];
}

async function click(button: HTMLElement) {
  await act(async () => { fireEvent.click(button); });
}

afterEach(() => {
  cleanup();
  clearBotGroupDetails();
  navigateGroupTopic.mockClear();
  mocks.selfDeviceId = 'device-self';
  remoteProjectsStore.__resetPinnedOriginsForTest();
  __resetStickySessionOriginForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('consumes a sidebar jump only after locating the reply and allows a fresh jump after remount', async () => {
  installTopicApi();
  const root = makeMessage();
  const replies = [answer('earlier', 2, {}), answer('latest', 3, {})];
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: makeGroup() });
  mocks.thread.mockResolvedValue({ ok: true, root, replies, hasMore: false });
  const locate = vi.spyOn(groupMessageLocate, 'locateGroupMessage').mockReturnValue(false);
  let state = hydrateGroupThreadTabState({ groupId: 'g1', rootId: root.id });
  const ctx = {
    tabId: 'tab-1', sessionId: botGroupSidebarSessionId('g1'), workdir: '', remoteHostId: null,
    patchState: (patch: unknown) => { state = hydrateGroupThreadTabState({ ...state, ...patch as object }); },
    onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {},
  };
  const open = async () => {
    const view = render(<ConfirmDialogProvider><Tooltip.Provider>
      <GroupThreadTabBody state={state} ctx={ctx} />
    </Tooltip.Provider></ConfirmDialogProvider>);
    await screen.findByText('latest');
    return view;
  };
  const ordinary = await open();
  expect(locate).not.toHaveBeenCalled();
  ordinary.unmount();
  state = { ...state, focusMessageId: 'earlier', focusNonce: 1 };
  const pending = await open();
  expect(locate).toHaveBeenCalled();
  pending.unmount();
  locate.mockClear().mockReturnValue(true);
  const first = await open();
  expect(locate).toHaveBeenCalledTimes(1);
  first.unmount();
  const restored = await open();
  expect(locate).toHaveBeenCalledTimes(1);
  restored.unmount();
  state = { ...state, focusMessageId: 'earlier', focusNonce: 2, focusMentionNonce: 2 };
  await open();
  expect(locate).toHaveBeenCalledTimes(2);
  expect(locate).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ align: 'nearest' }));
});

function topicViewportGeometry(height: () => number, viewport = 500) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-group-mention-viewport') ? height() : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-group-mention-viewport') ? viewport : 0;
  });
}

function jumpToBottomButton() {
  const button = screen.queryByRole('button', { name: 'chat.jumpToBottom' });
  if (!button) return null;
  for (let node: HTMLElement | null = button; node; node = node.parentElement) {
    if (node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return null;
    if (typeof node.className === 'string' && node.className.includes('opacity-0')) return null;
  }
  return button;
}

function makeTopicContext(patchState: (patch: unknown) => void = vi.fn()) {
  return {
    tabId: 'tab-1', sessionId: botGroupSidebarSessionId('g1'), workdir: '', remoteHostId: null,
    patchState, onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {},
  };
}

it('keeps a topic at the latest bottom after locating an older reply, scrolling to the bottom, and switching away and back', async () => {
  installTopicApi();
  topicViewportGeometry(() => 2000);
  const root = makeMessage();
  const replies = [answer('earlier', 2, {}), answer('latest', 3, {})];
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: makeGroup() });
  mocks.thread.mockResolvedValue({ ok: true, root, replies, hasMore: false });
  const locate = vi.spyOn(groupMessageLocate, 'locateGroupMessage').mockReturnValue(true);
  let state = hydrateGroupThreadTabState({ groupId: 'g1', rootId: root.id, focusMessageId: 'earlier', focusNonce: 1 });
  const ctx = makeTopicContext((patch) => { state = hydrateGroupThreadTabState({ ...state, ...patch as object }); });
  const open = async () => {
    const view = render(<ConfirmDialogProvider><Tooltip.Provider>
      <GroupThreadTabBody state={state} ctx={ctx} />
    </Tooltip.Provider></ConfirmDialogProvider>);
    await screen.findByText('latest');
    return view;
  };
  const located = await open();
  expect(locate).toHaveBeenCalledTimes(1);
  expect(state.consumedFocusNonce).toBe(1);
  const scroller = located.container.querySelector<HTMLElement>('[data-group-mention-viewport]')!;
  scroller.scrollTop = 1500;
  fireEvent.scroll(scroller);
  located.unmount();
  locate.mockClear();
  const restored = await open();
  expect(locate).not.toHaveBeenCalled();
  const restoredScroller = restored.container.querySelector<HTMLElement>('[data-group-mention-viewport]')!;
  expect(restoredScroller.scrollHeight - restoredScroller.scrollTop - restoredScroller.clientHeight).toBeLessThan(48);
});

it('offers the topic jump-to-bottom control after scrolling down away from the bottom and hides it after two seconds idle', async () => {
  installTopicApi();
  const root = makeMessage();
  const replies = Array.from({ length: 6 }, (_, index) => answer(`reply-${index}`, index + 2, {}));
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: makeGroup() });
  mocks.thread.mockResolvedValue({ ok: true, root, replies, hasMore: false });
  const view = render(<ConfirmDialogProvider><Tooltip.Provider>
    <GroupThreadTabBody state={{ groupId: 'g1', rootId: root.id }} ctx={makeTopicContext()} />
  </Tooltip.Provider></ConfirmDialogProvider>);
  await screen.findByText('reply-5');
  const scroller = view.container.querySelector<HTMLElement>('[data-group-mention-viewport]')!;
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 500 },
  });
  expect(jumpToBottomButton()).toBeNull();
  vi.useFakeTimers();
  try {
    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);
    expect(jumpToBottomButton()).not.toBeNull();
    act(() => vi.advanceTimersByTime(2000));
    expect(jumpToBottomButton()).toBeNull();
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);
    expect(jumpToBottomButton()).not.toBeNull();
    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);
    expect(jumpToBottomButton()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('returns a topic to the latest reply and resumes following when the jump-to-bottom control is clicked', async () => {
  installTopicApi();
  const pushes: Array<(payload: { groupId: string; change: string }) => void> = [];
  Object.assign(window.electronAPI.maker, {
    onBotGroupChanged: (handler: (payload: { groupId: string; change: string }) => void) => {
      pushes.push(handler);
      return () => {};
    },
  });
  const root = makeMessage();
  const replies = Array.from({ length: 6 }, (_, index) => answer(`reply-${index}`, index + 2, {}));
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: makeGroup() });
  mocks.thread.mockResolvedValue({ ok: true, root, replies, hasMore: false });
  const view = render(<ConfirmDialogProvider><Tooltip.Provider>
    <GroupThreadTabBody state={{ groupId: 'g1', rootId: root.id }} ctx={makeTopicContext()} />
  </Tooltip.Provider></ConfirmDialogProvider>);
  await screen.findByText('reply-5');
  const scroller = view.container.querySelector<HTMLElement>('[data-group-mention-viewport]')!;
  let contentHeight = 2000;
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, get: () => contentHeight },
    clientHeight: { configurable: true, value: 500 },
    scrollTo: { configurable: true, value: (options?: ScrollToOptions | number, y?: number) => {
      const top = typeof options === 'object' ? options.top : y;
      if (top !== undefined) scroller.scrollTop = top;
      fireEvent.scroll(scroller);
    } },
  });
  scroller.scrollTop = 100;
  fireEvent.scroll(scroller);
  const jump = jumpToBottomButton();
  expect(jump).not.toBeNull();
  fireEvent.click(jump!);
  expect(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight).toBeLessThan(48);
  contentHeight = 3000;
  mocks.thread.mockResolvedValue({ ok: true, root, replies: [...replies, answer('latest-reply', 8, {})], hasMore: false });
  act(() => { pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
  await screen.findByText('latest-reply');
  expect(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight).toBeLessThan(48);
});

it('keeps a following topic pinned to the newest reply when replies arrive', async () => {
  installTopicApi();
  const pushes: Array<(payload: { groupId: string; change: string }) => void> = [];
  Object.assign(window.electronAPI.maker, {
    onBotGroupChanged: (handler: (payload: { groupId: string; change: string }) => void) => {
      pushes.push(handler);
      return () => {};
    },
  });
  const root = makeMessage();
  const replies = [answer('earlier', 2, {}), answer('latest', 3, {})];
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: makeGroup() });
  mocks.thread.mockResolvedValue({ ok: true, root, replies, hasMore: false });
  let contentHeight = 2000;
  topicViewportGeometry(() => contentHeight);
  const view = render(<ConfirmDialogProvider><Tooltip.Provider>
    <GroupThreadTabBody state={{ groupId: 'g1', rootId: root.id }} ctx={makeTopicContext()} />
  </Tooltip.Provider></ConfirmDialogProvider>);
  await screen.findByText('latest');
  const scroller = view.container.querySelector<HTMLElement>('[data-group-mention-viewport]')!;
  expect(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight).toBeLessThan(48);
  contentHeight = 3000;
  mocks.thread.mockResolvedValue({ ok: true, root, replies: [...replies, answer('newest', 4, {})], hasMore: false });
  act(() => { pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
  await screen.findByText('newest');
  expect(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight).toBeLessThan(48);
});

describe('group topic session entries', () => {
  it.each([['root-1', 'tab-1'], ['root-2', 'tab-2']])('jumps from the popped-out tab of %s', async (topic, tabId) => {
    mocks.sidebar = true;
    mocks.tab = true;
    await mount(topic, tabId);
    const buttons = entries();
    expect(navigateGroupTopic).not.toHaveBeenCalled();
    for (const button of buttons) await click(button);
    const sent = navigateGroupTopic.mock.calls as unknown as [string, { type: string; sessionId: string; deviceId?: string }][];
    expect(sent.every(([id, target]) => id === tabId && target.type === 'session')).toBe(true);
    expect(sent.map(([, target]) => [target.sessionId, target.deviceId]).sort()).toEqual([
      [`session-${topic}`, 'local'],
      ['task-local', 'local'],
      ['task-private', 'local'],
      ['task-private-remote', 'device-other'],
      ['task-remote', 'device-other'],
    ].sort());
  });

  it('adds no jump for unknown or conflicting targets', async () => {
    mocks.sidebar = true;
    mocks.tab = true;
    await mount('root-1', 'tab-1', {
      ready: 'task-unknown-here',
      speakers: [{ ...speaker('root-1'), executor: { deviceId: 'device-other' } }],
      replies: [
        answer('reply-unknown', 2, {
          liveTask: liveTask('task-unknown-here', { here: true, deviceId: null }),
          process: { groupId: 'g1', startedTasks: [{ taskId: 'task-private-unknown' }] },
        }),
        answer('reply-conflict', 3, {
          liveTask: liveTask('task-unknown-away', { deviceId: null }),
          process: { groupId: 'g1', deviceId: 'device-other', startedTasks: [{ taskId: 'task-private-conflict', deviceId: null }] },
        }),
        answer('reply-other-group', 4, { process: { groupId: 'g2', startedTasks: [{ taskId: 'task-other-group', deviceId: 'device-self' }] } }),
      ],
    });
    const notices = screen.getAllByRole('button', { name: 'bots.groupChat.progress.viewProcess' })
      .filter(button => !button.closest('[data-testid="bot-group-work"]'));
    const cards = screen.getAllByRole('button').filter(button =>
      button.getAttribute('aria-label') === 'bots.groupChat.task.open'
      || button.closest('[data-testid="bot-group-private-task"]'));
    expect(notices).toHaveLength(1);
    expect(cards).toHaveLength(4);
    const pin = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    for (const button of [...notices, ...cards]) await click(button);
    expect(pin).not.toHaveBeenCalled();
    expect(navigateGroupTopic).not.toHaveBeenCalled();
  });

  it.each(['live', 'private', 'conflict'])('keeps the detached route and origins unchanged for an uncertain %s target', async kind => {
    installTopicApi();
    const view = vi.fn();
    const pin = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    const Location = () => <output data-testid="topic-location">{useLocation().pathname}</output>;
    const taskId = 'uncertain-task';
    render(
      <MemoryRouter initialEntries={['/bots/groups/g1']}>
        <Location />
        <BotGroupViewSessionContext.Provider value={view}>
          <BotGroupMessageTasks
            liveTasks={kind === 'live' ? [{
              taskId, title: taskId, openable: true, here: true, deviceId: null,
              state: 'running', botName: 'Aster', requesterName: 'Member',
            }] : []}
            process={kind === 'live' ? undefined : {
              groupId: 'g1', executionId: 'exec', sessionId: 'speaker', clientId: 'msg',
              ...(kind === 'conflict' ? { deviceId: 'device-other' } : {}),
              startedTasks: [kind === 'conflict' ? { taskId, deviceId: null } : { taskId }],
            }}
          />
        </BotGroupViewSessionContext.Provider>
      </MemoryRouter>,
    );
    await click(screen.getByRole('button'));
    expect(view).not.toHaveBeenCalled();
    expect(pin).not.toHaveBeenCalled();
    expect(remoteProjectsStore.getSessionDeviceId(taskId)).toBeUndefined();
    expect(screen.getByTestId('topic-location').textContent).toBe('/bots/groups/g1');
  });

  it('leaves the progress strip jump as it was', async () => {
    mocks.sidebar = true;
    mocks.tab = true;
    await mount();
    const progress = screen.getAllByRole('button', { name: 'bots.groupChat.progress.viewProcess' })
      .filter(button => button.closest('[data-testid="bot-group-work"]'));
    expect(progress).toHaveLength(1);
    await click(progress[0]!);
    expect(navigateGroupTopic).toHaveBeenCalledExactlyOnceWith('tab-1', { type: 'session', sessionId: 'session-root-1', deviceId: undefined });
  });

  it('jumps only to definitely local targets while this device is unknown', async () => {
    mocks.sidebar = true;
    mocks.tab = true;
    mocks.selfDeviceId = null;
    await mount();
    for (const button of entries()) await click(button);
    const sent = navigateGroupTopic.mock.calls as unknown as [string, { sessionId: string; deviceId?: string }][];
    expect(sent.map(([, target]) => [target.sessionId, target.deviceId]).sort()).toEqual([
      ['session-root-1', 'local'],
      ['task-local', 'local'],
    ]);
  });

  it('keeps the detached sidebar window off the tab window jump', async () => {
    mocks.sidebar = true;
    mocks.tab = false;
    await mount();
    for (const button of entries()) await click(button);
    expect(navigateGroupTopic).not.toHaveBeenCalled();
  });

  it('keeps router navigation in the main window', async () => {
    mocks.sidebar = false;
    mocks.tab = false;
    const location = await mount();
    const [notice] = entries();
    await click(notice!);
    expect(location.path).toBe('/cc-agent/session-root-1');
    await click(screen.getAllByRole('button', { name: 'bots.groupChat.task.open' })[0]!);
    await vi.waitFor(() => expect(location.path).toBe('/cc-agent/task-local'));
    expect(navigateGroupTopic).not.toHaveBeenCalled();
  });
});

describe('local session target on the main window route', () => {
  function open(sessionId: string) {
    const location = { path: '' };
    const Location = () => { location.path = useLocation().pathname; return null; };
    render(
      <MemoryRouter initialEntries={[`/cc-agent/${sessionId}?device=local`]}>
        <Location />
        <Routes>
          <Route path="/cc-agent" element={null} />
          <Route path="/cc-agent/:sessionId" element={(
            <SessionRouteOriginGate sessionId={sessionId} ownsWindowRoute>
              <CindyMakeSessionGate sessionId={sessionId}><p>session opened</p></CindyMakeSessionGate>
            </SessionRouteOriginGate>
          )} />
        </Routes>
      </MemoryRouter>,
    );
    return location;
  }

  function localSession(id: string, source: string) {
    vi.spyOn(sessionsStore, 'findById').mockReturnValue({ id, source } as never);
  }

  it('opens an ordinary local task', () => {
    localSession('task-plain', 'desktop');
    open('task-plain');
    expect(screen.getByText('session opened')).toBeTruthy();
  });

  it('still turns a disabled Cindy Make task away', () => {
    localSession('task-make', 'cindy-make');
    const location = open('task-make');
    expect(screen.queryByText('session opened')).toBeNull();
    expect(location.path).toBe('/cc-agent');
  });

  it('refuses a local target that another computer also records', () => {
    localSession('task-shared-id', 'desktop');
    remoteProjectsStore.pinSessionOrigin('device-other', 'task-shared-id');
    open('task-shared-id');
    expect(screen.queryByText('session opened')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});
