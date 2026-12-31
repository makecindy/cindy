/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { clearBotGroupDetails } from '@/features/bots/botGroupDetailCache';
import { botGroupSidebarSessionId } from '@/features/bots/botGroupSidebarSession';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { makerChatStore } from '@/lib/makerChatStore';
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
vi.mock('@/features/bots/botStore', async (original) => {
  const actual = await original<typeof import('@/features/bots/botStore')>();
  return { ...actual, useBotProfiles: () => [{ id: 'bot-1', name: 'Aster', sessions: [] }] };
});
vi.mock('@/features/bots/useRemoteBots', () => ({ useRemoteBots: () => [] }));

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
    clientEndpoints: { shareBaseUrl: 'https://share.example' },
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
      sessions: { get: vi.fn(async (id: string) => ({ id, workingDir: '', status: 'active' })) },
      messages: {
        aroundClientId: vi.fn(async () => []),
        onCreated: () => noopUnsub,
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
      listBotDelegations: vi.fn(async () => ({ ok: true, delegations: [] })),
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
      invoke: vi.fn(async () => null),
      onRemotePush: () => noopUnsub,
      subscribe: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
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
const answer = (id: string, sequence: number, extra: object) => makeMessage({
  id, sequence, authorKind: 'bot', authorBotId: 'bot-1', authorName: 'Aster', content: id, ...extra,
} as Partial<BotGroupMessageView>);

async function mount(replies: BotGroupMessageView[], ready: string, topic = 'root-1', tabId = 'tab-1', pluginMarket?: object, rootContent?: string) {
  installElectronApi();
  Object.assign(window.electronAPI, { sidebarTabWindow: { navigateGroupTopic, groupPluginShare: pluginMarket } });
  const root = makeMessage({ id: topic, ...(rootContent && { content: rootContent }) });
  const group = makeGroup({
    messages: [root],
    round: { roundId: 'round-1', status: 'running', roundLimit: 1, turns: 0, speakers: [speaker(topic), speaker('other-topic')] },
  } as unknown as Partial<BotGroupDetail>);
  mocks.getBotGroup.mockResolvedValue({ ok: true, group });
  mocks.thread.mockResolvedValue({ ok: true, revision: '1', root, replies, executionFailures: [], hasMore: false });
  vi.spyOn(makerChatStore, 'getLightSnapshot').mockReturnValue(idle as never);
  const ctx = {
    tabId, sessionId: botGroupSidebarSessionId('g1'), workdir: '', remoteHostId: null,
    patchState: vi.fn(), onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {},
  };
  const content = <GroupThreadTabBody state={{ groupId: 'g1', rootId: topic }} ctx={ctx} />;
  render(<ConfirmDialogProvider><Tooltip.Provider>{content}</Tooltip.Provider></ConfirmDialogProvider>);
  await screen.findByText(ready);
  return ctx;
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

describe('detached topic window remaining session entries', () => {
  it('uses the verified public plugin label in the tab title and opens its market page', async () => {
    mocks.sidebar = true;
    mocks.tab = true;
    const pluginId = 'c' + '9'.repeat(24);
    const url = 'https://share.example/s/' + 'n'.repeat(32);
    const publicSharePreview = vi.fn().mockResolvedValue({ pluginId, name: 'Shared tasks', description: null });
    const ctx = await mount([], 'Shared tasks', 'root-1', 'tab-1', { publicSharePreview }, url);
    await click(screen.getByText('Shared tasks'));
    await vi.waitFor(() => expect(navigateGroupTopic).toHaveBeenCalledWith('tab-1', { type: 'plugin', pluginId }));
    expect(ctx.patchState).toHaveBeenCalledWith({ title: expect.stringContaining('[settings.tabs.ghosts]') });
    expect(publicSharePreview).toHaveBeenCalledExactlyOnceWith(url);
  });

  it('opens a plugin from a detached reply in the owning main window', async () => {
    mocks.sidebar = true;
    mocks.tab = true;
    const pluginId = 'c' + '3'.repeat(24);
    const plugin = { pluginId, name: 'Team calendar', scope: 'organization', sourceType: 'server', icon: null };
    await mount([makeMessage({ id: 'plugin-reply', sequence: 2, content: 'See below\n[[cindy:org-plugin:' + pluginId + ']]' })],
      'See below', 'root-1', 'tab-1', { groupPreviews: async () => [plugin] });
    await click(await screen.findByText(plugin.name));
    await vi.waitFor(() => expect(navigateGroupTopic).toHaveBeenCalledWith('tab-1', { type: 'plugin', pluginId }));
  });

  it('opens the original conversation from a bot reply menu through the main window', async () => {
    mocks.sidebar = true;
    mocks.tab = true;
    await mount([
      answer('origin-reply', 2, {
        process: {
          groupId: 'g1',
          executionId: 'exec-origin',
          sessionId: 'lane-1',
          clientId: 'client-1',
          deviceId: 'device-self',
        },
      }),
    ], 'origin-reply');
    const article = screen.getByText('origin-reply').closest('article')!;
    fireEvent.pointerDown(within(article).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    const action = await screen.findByRole('menuitem', { name: 'bots.groupChat.timeline.openOriginalSession' });
    await click(action);
    await vi.waitFor(() => expect(navigateGroupTopic).toHaveBeenCalledWith('tab-1', {
      type: 'session',
      sessionId: 'lane-1',
      deviceId: 'local',
      messageClientId: 'client-1',
    }));
  });

  it('opens a delegated task card in the main window', async () => {
    mocks.sidebar = true;
    mocks.tab = true;
    await mount([
      answer('task-reply', 2, {
        task: {
          meta: {
            v: 1,
            role: 'delegation-request',
            delegationId: 'delegation-1',
            fromBotId: 'bot-1',
            fromBotName: 'Aster',
            toBotId: null,
            toBotName: 'Cindy',
            parentSessionId: 'parent-session',
            childSessionId: 'child-session',
            objective: 'Write launch post',
          },
          state: 'started',
          title: 'Launch post task',
        },
      }),
    ], 'task-reply');
    const button = await vi.waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>('[data-bot-task-card] button');
      expect(found).toBeTruthy();
      return found!;
    });
    await click(button);
    await vi.waitFor(() => expect(navigateGroupTopic).toHaveBeenCalledWith('tab-1', {
      type: 'session',
      sessionId: 'child-session',
      deviceId: 'local',
    }));
  });
});
