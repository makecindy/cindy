// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openUrlInSidebarBrowser: vi.fn(async () => 'opened'),
  openExternal: vi.fn(async () => ({ success: true })),
  linkPreference: 'sidebar' as 'sidebar' | 'external',
  inSidebarTabWindow: false,
  getBotGroup: vi.fn(),
  thread: vi.fn(),
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  DropdownMenuFixedAnchor: () => null,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  DropdownMenuSeparator: () => <span role="separator" />,
  DropdownMenuShortcut: ({ children }: { children: ReactNode }) => (
    <span aria-hidden>{children}</span>
  ),
  DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  DropdownMenuSub: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/hooks/useLinkOpenPreference', () => ({
  getLinkOpenPreference: () => mocks.linkPreference,
  getLinkOpenPreferenceForUrl: () => mocks.linkPreference,
}));

vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openUrlInSidebarBrowser: mocks.openUrlInSidebarBrowser,
  pathToFileUrl: (path: string) => `file://${path}`,
}));

vi.mock('@/features/right-sidebar/lib/mailPreview', () => ({
  readMailPreview: vi.fn(async () => ({ supported: false })),
  openMailPreview: vi.fn(async () => undefined),
}));

vi.mock('@/lib/sidebarTabWindow', () => ({
  isSidebarTabWindow: () => mocks.inSidebarTabWindow,
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/features/bots/botGroupStore', async (original) => ({
  ...(await original<typeof import('@/features/bots/botGroupStore')>()),
  botGroupApi: () => ({
    getBotGroup: mocks.getBotGroup,
    stopBotGroupRound: vi.fn(async () => ({ ok: true })),
  }),
}));

import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { useOpenWithMenu } from '@/components/chat/useOpenWithMenu';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { GroupThreadTabBody } from '@/features/right-sidebar/plugins/group-thread/GroupThreadTabBody';
import type { BotGroupMessageView } from '../../../../shared/botGroupChat';
import { BotGroupTimelineItem } from '../BotGroupTimelineItem';
import { botGroupSidebarSessionId } from '../botGroupSidebarSession';

function makeMessage(overrides: Partial<BotGroupMessageView> = {}): BotGroupMessageView {
  return {
    id: 'm-1',
    sequence: 1,
    kind: 'message',
    authorKind: 'bot',
    authorBotId: 'bot-a',
    authorName: 'Bot A',
    content: 'See [Docs](https://example.com/docs)',
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: Date.parse('2026-12-20T00:00:00Z'),
    ...overrides,
  };
}

function renderItem(
  message: BotGroupMessageView,
  opts: { sidebarSessionId?: string; topicMode?: boolean } = {},
) {
  return render(
    <Tooltip.Provider>
      <BotGroupTimelineItem
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        message={message}
        continued={false}
        authorName={message.authorName || 'Member'}
        members={[]}
        mentionLabels={[]}
        locale="en"
        shareScope="bot-group:g1"
        sidebarSessionId={opts.sidebarSessionId}
        topicMode={opts.topicMode}
        sharing={false}
        onChanged={() => undefined}
      />
    </Tooltip.Provider>,
  );
}

function OpenWithProbe({ sessionId, url }: { sessionId?: string; url: string }) {
  const menu = useOpenWithMenu({ sessionId });
  return (
    <>
      <button type="button" onClick={() => menu.openAt(10, 20, url)}>
        open-menu
      </button>
      {menu.menu}
    </>
  );
}

describe('bot group message links in right sidebar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.linkPreference = 'sidebar';
    mocks.inSidebarTabWindow = false;
    setDataOwnerGeneration('owner-1', 1);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal: mocks.openExternal,
        onSelectionContextMenuAddToChat: () => () => undefined,
        maker: {
          chatServer: {
            thread: mocks.thread,
            mask: vi.fn(async () => ({ ok: true, masked: false })),
            mentions: vi.fn(async () => ({ ok: true, mentions: [] })),
          },
          onBotGroupChanged: () => () => undefined,
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    setDataOwnerGeneration(null);
    vi.unstubAllGlobals();
  });

  it('opens links from ordinary, self, topic-card and shared-quote group messages in the group sidebar', async () => {
    const sid = botGroupSidebarSessionId('g1');

    const { unmount } = renderItem(makeMessage(), { sidebarSessionId: sid });
    fireEvent.click(screen.getByRole('link', { name: 'Docs' }));
    await waitFor(() =>
      expect(mocks.openUrlInSidebarBrowser).toHaveBeenCalledWith(sid, 'https://example.com/docs'),
    );
    expect(mocks.openExternal).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: 'Docs' }), { shiftKey: true });
    await waitFor(() =>
      expect(mocks.openExternal).toHaveBeenCalledWith('https://example.com/docs'),
    );
    unmount();

    vi.clearAllMocks();
    const selfView = renderItem(
      makeMessage({
        id: 'm-self',
        authorKind: 'user',
        isSelf: true,
        authorBotId: null,
        authorName: 'You',
        content: 'My [Link](https://example.com/self)',
      }),
      { sidebarSessionId: sid },
    );
    fireEvent.click(screen.getByRole('link', { name: 'Link' }));
    await waitFor(() =>
      expect(mocks.openUrlInSidebarBrowser).toHaveBeenCalledWith(sid, 'https://example.com/self'),
    );
    selfView.unmount();

    vi.clearAllMocks();
    const topicView = renderItem(
      makeMessage({
        id: 'm-topic',
        title: 'Topic',
        content: 'Topic [Spec](https://example.com/topic)',
      }),
      { sidebarSessionId: sid, topicMode: true },
    );
    fireEvent.click(screen.getByRole('link', { name: 'Spec' }));
    await waitFor(() =>
      expect(mocks.openUrlInSidebarBrowser).toHaveBeenCalledWith(sid, 'https://example.com/topic'),
    );
    topicView.unmount();

    vi.clearAllMocks();
    renderItem(
      makeMessage({
        id: 'm-share',
        content: '',
        threadShare: {
          status: 'available',
          threadRootId: 'root-1',
          messageId: 'reply-1',
          authorKind: 'bot',
          authorBotId: 'bot-a',
          authorName: 'Bot A',
          sharedByAuthor: false,
          content: 'Quoted [Guide](https://example.com/shared)',
          attachments: [],
          createdAt: Date.parse('2026-12-20T00:00:00Z'),
          edited: false,
        },
      }),
      { sidebarSessionId: sid },
    );
    fireEvent.click(screen.getByRole('link', { name: 'Guide' }));
    await waitFor(() =>
      expect(mocks.openUrlInSidebarBrowser).toHaveBeenCalledWith(sid, 'https://example.com/shared'),
    );
  });

  it('shows open-in-sidebar in context menu and falls back to external when sidebarSessionId is omitted', async () => {
    const sid = botGroupSidebarSessionId('g1');
    const { rerender } = renderItem(makeMessage(), { sidebarSessionId: sid });

    fireEvent.contextMenu(screen.getByRole('link', { name: 'Docs' }));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarBrowser'));
    await waitFor(() =>
      expect(mocks.openUrlInSidebarBrowser).toHaveBeenCalledWith(sid, 'https://example.com/docs'),
    );

    vi.clearAllMocks();
    rerender(
      <Tooltip.Provider>
        <BotGroupTimelineItem
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={makeMessage()}
          continued={false}
          authorName="Bot A"
          members={[]}
          mentionLabels={[]}
          locale="en"
          shareScope="bot-group:g1"
          sharing={false}
          onChanged={() => undefined}
        />
      </Tooltip.Provider>,
    );

    fireEvent.contextMenu(screen.getByRole('link', { name: 'Docs' }));
    expect(screen.queryByText('chat.markdownRenderer.openInSidebarBrowser')).toBeNull();

    fireEvent.click(screen.getByRole('link', { name: 'Docs' }));
    await waitFor(() =>
      expect(mocks.openExternal).toHaveBeenCalledWith('https://example.com/docs'),
    );
    expect(mocks.openUrlInSidebarBrowser).not.toHaveBeenCalled();
  });

  it('hides add-PR-to-header for virtual bot-group sidebar sessions while keeping it for task sessions', () => {
    const prUrl = 'https://github.com/makecindy/cindy/pull/15362';
    const { rerender } = render(
      <OpenWithProbe sessionId={botGroupSidebarSessionId('g1')} url={prUrl} />,
    );

    fireEvent.click(screen.getByText('open-menu'));
    expect(screen.getByText('chat.markdownRenderer.openInSidebarBrowser')).toBeTruthy();
    expect(screen.queryByText('chat.markdownRenderer.addPrToHeader')).toBeNull();

    rerender(<OpenWithProbe sessionId="task-session-1" url={prUrl} />);
    fireEvent.click(screen.getByText('open-menu'));
    expect(screen.getByText('chat.markdownRenderer.openInSidebarBrowser')).toBeTruthy();
    expect(screen.getByText('chat.markdownRenderer.addPrToHeader')).toBeTruthy();
  });

  it('opens links in group sidebar from main-window GroupThreadTabBody and falls back to external in popped-out tab windows', async () => {
    const rootMsg = makeMessage({
      id: 'root-1',
      sequence: 1,
      content: 'Root [Ref](https://example.com/thread-root)',
    });
    const replyMsg = makeMessage({
      id: 'reply-1',
      sequence: 2,
      threadRootId: 'root-1',
      content: 'Reply [Note](https://example.com/thread-reply)',
    });
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: {
        id: 'g-thread',
        name: 'Group',
        members: [],
        messages: [rootMsg],
        threads: [],
        round: { status: 'idle', speakers: [] },
        serverBacked: true,
      },
    });
    mocks.thread.mockResolvedValue({
      ok: true,
      root: rootMsg,
      replies: [replyMsg],
      hasMore: false,
    });
    const tabCtx = {
      sessionId: botGroupSidebarSessionId('g-thread'),
      tabId: 'tab-1',
      workdir: '',
      remoteHostId: null,
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => undefined,
    };

    const mainView = render(
      <ConfirmDialogProvider>
        <Tooltip.Provider>
          <GroupThreadTabBody ctx={tabCtx} state={{ groupId: 'g-thread', rootId: 'root-1' }} />
        </Tooltip.Provider>
      </ConfirmDialogProvider>,
    );
    const replyLink = await mainView.findByRole('link', { name: 'Note' });
    fireEvent.click(replyLink);
    await waitFor(() =>
      expect(mocks.openUrlInSidebarBrowser).toHaveBeenCalledWith(
        botGroupSidebarSessionId('g-thread'),
        'https://example.com/thread-reply',
      ),
    );
    mainView.unmount();

    vi.clearAllMocks();
    mocks.inSidebarTabWindow = true;
    const popupView = render(
      <ConfirmDialogProvider>
        <Tooltip.Provider>
          <GroupThreadTabBody ctx={tabCtx} state={{ groupId: 'g-thread', rootId: 'root-1' }} />
        </Tooltip.Provider>
      </ConfirmDialogProvider>,
    );
    const popupReplyLink = await popupView.findByRole('link', { name: 'Note' });
    fireEvent.click(popupReplyLink);
    await waitFor(() =>
      expect(mocks.openExternal).toHaveBeenCalledWith('https://example.com/thread-reply'),
    );
    expect(mocks.openUrlInSidebarBrowser).not.toHaveBeenCalled();
  });
});
