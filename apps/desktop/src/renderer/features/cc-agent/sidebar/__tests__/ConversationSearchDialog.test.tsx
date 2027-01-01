// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dispatchDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import { searchConversations } from '@/lib/conversationSearchService';
import type { Session } from '@/lib/ccAgent.types';
import {
  setSearchDraft,
  setSearchMatchAll,
  setSearchProjectScope,
} from '../conversationSearchDraft';
import {
  ConversationSearchProvider,
  useConversationSearchContext,
} from '../conversationSearchContext';
import { SidebarSearchButton } from '@/components/sidebar/SidebarSearchButton';
import {
  buildProjectLabelLookup,
  filterAndSortBrowseSessions,
  resolveHoverPreviewPlacement,
  resolveSessionImportSource,
  resolveSessionProjectDisplay,
  SEARCH_HOVER_PREVIEW_MAX_CHARS,
  truncateHighlightedSearchSnippet,
} from '../ConversationSearchDialog';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'ccAgent.time.relative.hour') return `${String(options?.count)}h`;
      if (key === 'ccAgent.time.relative.day') return `${String(options?.count)}d`;
      if (key === 'ccAgent.time.relative.minute') return `${String(options?.count)}m`;
      if (key === 'ccAgent.time.relative.now') return 'now';
      if (key === 'ccAgent.sidebar.filterSelectedProjects') {
        return `${String(options?.count)} projects`;
      }
      if (key === 'ccAgent.search.moreHits') {
        return `more:${String(options?.count)}`;
      }
      return key;
    },
  }),
}));

const fixture = vi.hoisted(() => ({
  sessions: [] as Session[],
  projects: [] as ProjectNodeData[],
  pinned: [] as Session[],
  hiddenProjectKeys: new Set<string>(),
}));

vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessionsAllStatuses: () => fixture.sessions,
}));
vi.mock('@/hooks/useRecentWorkdirs', () => ({
  useRecentWorkdirs: () => ({ entries: [] }),
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useEffectiveSelectedMachineId: () => 'all',
  useSwitcherDevices: () => [],
}));
vi.mock('@/features/device-link/remoteProjectsStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/remoteProjectsStore')>()),
  useRemoteProjectSessions: () => [],
}));
vi.mock('@/features/cc-agent/hooks/useHiddenProjects', () => ({
  useHiddenProjects: () => ({
    hiddenProjectKeys: fixture.hiddenProjectKeys,
    initialSnapshot: { dataOwnerId: 'dialog-test-owner' },
  }),
}));
vi.mock('@/features/cc-agent/hooks/useProjectGroups', () => ({
  useProjectGroups: () => ({
    projects: fixture.projects,
    pinned: fixture.pinned,
  }),
}));
vi.mock('@/features/cc-agent/hooks/useProjectAliases', () => ({
  useProjectAliases: () => ({ aliases: new Map() }),
}));
vi.mock('@/features/bots/TeammateSearchResults', () => ({
  useTeammateSearchMatches: () => [],
  TeammateSearchResults: () => null,
}));
vi.mock('@/lib/conversationSearchService', () => ({
  searchConversations: vi.fn(),
}));

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    userId: 'u1',
    title: 'Untitled',
    workingDir: '/work/cindy',
    projectDir: null,
    workspaceKind: 'project',
    model: 'claude-sonnet-4-6',
    effort: 'high',
    permissionMode: 'ask',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'cc',
    source: 'desktop',
    orcaRole: null,
    parentSessionId: null,
    extraDirs: [],
    createdAt: '2026-12-31T08:00:00.000Z',
    updatedAt: '2026-12-31T08:00:00.000Z',
    _count: { messages: 2 },
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectNodeData> & { projectKey: string; workingDir: string; displayName: string }): ProjectNodeData {
  return {
    scope: 'local',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    segments: 1,
    sessions: [],
    latestActivityAt: '2026-12-31T08:00:00.000Z',
    ...overrides,
  };
}

function TestTriggerAndLocation() {
  const { modalOpen, openModal } = useConversationSearchContext();
  const location = useLocation();
  const jump = (location.state as { searchJump?: { messageId?: string } } | null)?.searchJump;
  return (
    <>
      <SidebarSearchButton open={modalOpen} onClick={() => openModal({ clearLock: true })} />
      <output data-testid="current-location">{location.pathname}</output>
      <output data-testid="current-jump">{jump?.messageId ?? ''}</output>
    </>
  );
}

beforeEach(() => {
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
  });
  setSearchDraft('');
  setSearchMatchAll(false);
  setSearchProjectScope('all');
  vi.mocked(searchConversations).mockReset();
  fixture.hiddenProjectKeys = new Set();
  const now = Date.now();
  const s1 = makeSession({
    id: 'sess-docker',
    title: 'Local Docker Deployment And Exe Build',
    workingDir: '/projects/xianyu_manager',
    importSource: 'cursor',
    updatedAt: new Date(now - 3 * 3_600_000).toISOString(),
    userSendAt: new Date(now - 3 * 3_600_000).toISOString(),
  });
  const s2 = makeSession({
    id: 'sess-timer',
    title: '全局定时任务中止功能',
    workingDir: '/projects/Kiro-auto-register',
    updatedAt: new Date(now - 2 * 86_400_000).toISOString(),
    userSendAt: new Date(now - 2 * 86_400_000).toISOString(),
  });
  const s3 = makeSession({
    id: 'sess-dialogue',
    title: 'Quick Chat Without Folder',
    workingDir: '/tmp/dialogue-internal-uuid',
    workspaceKind: 'dialogue',
    updatedAt: new Date(now - 5 * 86_400_000).toISOString(),
    userSendAt: new Date(now - 5 * 86_400_000).toISOString(),
  });
  fixture.sessions = [s2, s3, s1];
  fixture.pinned = [s1];
  fixture.projects = [
    makeProject({
      projectKey: 'local:/projects/xianyu_manager',
      workingDir: '/projects/xianyu_manager',
      displayName: 'xianyu_manager',
      sessions: [s1],
    }),
    makeProject({
      projectKey: 'local:/projects/Kiro-auto-register',
      workingDir: '/projects/Kiro-auto-register',
      displayName: 'Kiro-auto-register',
      sessions: [s2],
    }),
  ];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ConversationSearchDialog helpers', () => {
  it('resolves project aliases, falls back to directory leaf, and hides internal dialogue paths', () => {
    const project = makeProject({
      projectKey: 'local:/Users/dev/work/my-app',
      workingDir: '/Users/dev/work/my-app',
      displayName: 'Custom Alias',
    });
    const lookup = buildProjectLabelLookup([project], 'darwin');

    expect(
      resolveSessionProjectDisplay(
        {
          workingDir: '/Users/dev/work/my-app',
          workspaceKind: 'project',
        },
        lookup,
        'darwin',
      ),
    ).toEqual({ label: 'Custom Alias', fullPath: '/Users/dev/work/my-app' });

    expect(
      resolveSessionProjectDisplay(
        {
          workingDir: 'E:\\项目\\Cindy\\cindy',
          workspaceKind: 'project',
        },
        lookup,
        'win32',
      ),
    ).toEqual({ label: 'cindy', fullPath: 'E:\\项目\\Cindy\\cindy' });

    expect(
      resolveSessionProjectDisplay(
        {
          workingDir: '/tmp/dialogue-1234',
          workspaceKind: 'dialogue',
        },
        lookup,
        'darwin',
      ),
    ).toBeNull();
  });

  it('filters and sorts recent browse sessions by status, project, pinned, and sort order', () => {
    const baseMs = Date.parse('2026-12-31T12:00:00.000Z');
    const a = makeSession({
      id: 'a',
      workingDir: '/repo/a',
      status: 'active',
      agentKind: 'cc',
      updatedAt: '2026-12-31T10:00:00.000Z',
    });
    const b = makeSession({
      id: 'b',
      workingDir: '/repo/b',
      status: 'archived',
      agentKind: 'codex',
      pinnedAt: '2026-12-31T09:00:00.000Z',
      updatedAt: '2026-12-31T11:00:00.000Z',
    });
    const common = {
      sessions: [a, b],
      pinnedSessions: [b],
      statusFilter: 'all' as const,
      agentFilter: 'all' as const,
      lastActivityFilter: 'all' as const,
      projectSelection: 'all' as const,
      lockedProjectKey: null,
      lockedProjectSessionIds: [],
      lockedSessionGroupName: null,
      lockedSessionGroupSessionIds: [],
      sortBy: 'relevance' as const,
      projectKeyScope: 'darwin' as const,
      nowMs: baseMs,
    };

    expect(filterAndSortBrowseSessions(common).map((s) => s.id)).toEqual(['b', 'a']);
    expect(filterAndSortBrowseSessions({ ...common, sortBy: 'activityAsc' }).map((s) => s.id)).toEqual(['a', 'b']);
    expect(filterAndSortBrowseSessions({ ...common, statusFilter: 'active' }).map((s) => s.id)).toEqual(['a']);
    expect(filterAndSortBrowseSessions({ ...common, agentFilter: 'codex' }).map((s) => s.id)).toEqual(['b']);
    expect(filterAndSortBrowseSessions({ ...common, projectSelection: 'pinned' }).map((s) => s.id)).toEqual(['b']);
    expect(
      filterAndSortBrowseSessions({ ...common, projectSelection: ['local:/repo/a'] }).map((s) => s.id),
    ).toEqual(['a']);
  });

  it('resolves external tool import sources while ignoring shared imports and native sessions', () => {
    expect(resolveSessionImportSource({ id: 's1', importSource: 'cursor' })).toBe('cursor');
    expect(resolveSessionImportSource({ id: 's2', importSource: 'custom-acp' })).toBe('custom-acp');
    expect(resolveSessionImportSource({ id: 's3', importSource: 'shared' })).toBeNull();
    expect(resolveSessionImportSource({ id: 'imp-cursor-abc' })).toBeNull();
    expect(
      resolveSessionImportSource({ id: 'imp-codex-abc123', deviceLinkDeviceId: 'peer-1' }),
    ).toBe('codex');
    expect(
      resolveSessionImportSource({ id: 'imp-acp-uuid', deviceLinkDeviceId: 'peer-1' }),
    ).toBeNull();
  });

  it('truncates hover preview snippets to at most 60 chars with ellipsis and preserves highlights', () => {
    const short = truncateHighlightedSearchSnippet('音频剪辑方案', '音频剪辑方案', '剪辑');
    expect(short.prefixEllipsis).toBe(false);
    expect(short.suffixEllipsis).toBe(false);
    expect(short.segments).toEqual([
      { text: '音频', marked: false },
      { text: '剪辑', marked: true },
      { text: '方案', marked: false },
    ]);

    const longHead = `我会先查视频剪辑工作台和协作剪辑模块，${'测试内容详情说明'.repeat(12)}`;
    const truncatedHead = truncateHighlightedSearchSnippet(null, longHead, '剪辑');
    const headChars = [...truncatedHead.segments.map((seg) => seg.text).join('')];
    expect(headChars.length).toBeLessThanOrEqual(SEARCH_HOVER_PREVIEW_MAX_CHARS);
    expect(truncatedHead.prefixEllipsis).toBe(false);
    expect(truncatedHead.suffixEllipsis).toBe(true);
    expect(truncatedHead.segments.some((seg) => seg.marked && seg.text === '剪辑')).toBe(true);

    const lateMatch = `...${'前置背景说明'.repeat(14)}核心剪辑工作流${'后续补充细节'.repeat(14)}...`;
    const shifted = truncateHighlightedSearchSnippet(lateMatch, lateMatch, '剪辑');
    const shiftedText = shifted.segments.map((seg) => seg.text).join('');
    expect([...shiftedText].length).toBeLessThanOrEqual(SEARCH_HOVER_PREVIEW_MAX_CHARS);
    expect(shifted.prefixEllipsis).toBe(true);
    expect(shifted.suffixEllipsis).toBe(true);
    expect(shifted.segments.some((seg) => seg.marked && seg.text === '剪辑')).toBe(true);
    expect(shiftedText.startsWith('...')).toBe(false);
    expect(shiftedText.endsWith('...')).toBe(false);
  });

  it('places hover preview on the side when viewport allows and switches to bottom/top on small windows', () => {
    expect(
      resolveHoverPreviewPlacement({ left: 380, right: 1060, top: 180, bottom: 220 }, 1440, 900),
    ).toEqual({ side: 'right', align: 'start', sideOffset: 0, maxWidthPx: 358 });

    expect(
      resolveHoverPreviewPlacement({ left: 400, right: 980, top: 180, bottom: 220 }, 1040, 800),
    ).toEqual({ side: 'left', align: 'start', sideOffset: 0, maxWidthPx: 360 });

    expect(
      resolveHoverPreviewPlacement({ left: 160, right: 840, top: 180, bottom: 220 }, 1000, 720),
    ).toEqual({ side: 'bottom', align: 'end', sideOffset: 0, maxWidthPx: 360 });

    expect(
      resolveHoverPreviewPlacement({ left: 160, right: 840, top: 560, bottom: 600 }, 1000, 720),
    ).toEqual({ side: 'top', align: 'end', sideOffset: 0, maxWidthPx: 360 });
  });
});

describe('ConversationSearchDialog UI', () => {
  it('opens on search icon click and immediately shows title, project directory, and relative time', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent/sess-docker']}>
        <ConversationSearchProvider>
          <TestTriggerAndLocation />
        </ConversationSearchProvider>
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('conversation-search-dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.search.open' }));

    const dialog = await screen.findByTestId('conversation-search-dialog');
    const listbox = within(dialog).getByRole('listbox');
    expect(listbox.className).toContain('morph-panel-list-scroll');
    expect(listbox.className).toContain('overflow-y-auto');
    const options = within(dialog).getAllByRole('option');
    expect(options).toHaveLength(3);

    expect(within(options[0]).getByText('Local Docker Deployment And Exe Build')).toBeTruthy();
    expect(within(options[0]).getByText('xianyu_manager')).toBeTruthy();
    expect(within(options[0]).getByText('3h')).toBeTruthy();
    expect(options[0].querySelector('[data-import-source-mark="cursor"]')).toBeTruthy();

    expect(within(options[1]).getByText('全局定时任务中止功能')).toBeTruthy();
    expect(within(options[1]).getByText('Kiro-auto-register')).toBeTruthy();
    expect(within(options[1]).getByText('2d')).toBeTruthy();
    expect(options[1].querySelector('[data-import-source-mark]')).toBeNull();

    expect(within(options[2]).getByText('Quick Chat Without Folder')).toBeTruthy();
    expect(within(options[2]).queryByText('dialogue-internal-uuid')).toBeNull();
    expect(within(options[2]).getByText('5d')).toBeTruthy();

    const scrim = document.querySelector<HTMLElement>('[data-conversation-search-scrim]');
    expect(scrim).toBeTruthy();
    fireEvent.pointerDown(scrim!);
    fireEvent.click(scrim!);
    expect(screen.queryByTestId('conversation-search-dialog')).toBeNull();
  });

  it('supports keyboard navigation, Enter to open conversation, and search-tasks shortcut', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent/sess-docker']}>
        <ConversationSearchProvider>
          <TestTriggerAndLocation />
        </ConversationSearchProvider>
      </MemoryRouter>,
    );

    act(() => {
      expect(dispatchDesktopShortcutCommand({ type: 'search-tasks' })).toBe(true);
    });

    const dialog = await screen.findByTestId('conversation-search-dialog');
    const input = within(dialog).getByLabelText('ccAgent.search.placeholder');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.queryByTestId('conversation-search-dialog')).toBeNull();
    expect(screen.getByTestId('current-location').textContent).toBe('/cc-agent/sess-timer');
  });

  it('keeps search rows compact, marks external tool, and shows multi-hit truncated hover preview with highlights', async () => {
    const updatedAt = new Date(Date.now() - 4 * 3_600_000).toISOString();
    const longHitText = `我会先查视频剪辑工作台和协作剪辑模块中的原生弹窗，并同步调整桌面默认宽度与窄屏适配效果以及完整列表边界显示测试验证用例补充说明`;
    const hits = [
      {
        messageId: 'm1',
        messageClientId: 'c1',
        role: 'assistant' as const,
        createdAt: updatedAt,
        snippet: longHitText,
        preview: longHitText,
        score: 3,
        ftsRank: 1,
        vectorRank: null,
      },
      {
        messageId: 'm2',
        messageClientId: 'c2',
        role: 'assistant' as const,
        createdAt: updatedAt,
        snippet: '第二条命中的剪辑日志说明',
        preview: '第二条命中的剪辑日志说明',
        score: 2,
        ftsRank: 2,
        vectorRank: null,
      },
      {
        messageId: 'm3',
        messageClientId: 'c3',
        role: 'assistant' as const,
        createdAt: updatedAt,
        snippet: '第三条命中的剪辑修复记录',
        preview: '第三条命中的剪辑修复记录',
        score: 1.5,
        ftsRank: 3,
        vectorRank: null,
      },
      {
        messageId: 'm4',
        messageClientId: 'c4',
        role: 'assistant' as const,
        createdAt: updatedAt,
        snippet: '第四条展开后可见的剪辑记录',
        preview: '第四条展开后可见的剪辑记录',
        score: 1,
        ftsRank: 4,
        vectorRank: null,
      },
    ];
    vi.mocked(searchConversations).mockResolvedValue({
      query: '剪辑',
      results: [
        {
          session: {
            id: 'sess-docker',
            title: '开源音频剪辑项目选型与实现方案',
            workingDir: '/projects/xianyu_manager',
            workspaceKind: 'project',
            agentKind: 'cc',
            status: 'active',
            importSource: 'codex',
            userSendAt: updatedAt,
            updatedAt,
            createdAt: updatedAt,
            _count: { messages: 8 },
          },
          matchKind: 'both',
          titleMatchIndices: [4, 5],
          titleScore: 1,
          contentHit: hits[0],
          contentHits: hits,
          rankScore: 1,
        },
      ],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });

    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ConversationSearchProvider>
          <TestTriggerAndLocation />
        </ConversationSearchProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.search.open' }));
    const dialog = await screen.findByTestId('conversation-search-dialog');
    const input = within(dialog).getByLabelText('ccAgent.search.placeholder');
    fireEvent.change(input, { target: { value: '剪辑' } });

    await waitFor(() => {
      expect(searchConversations).toHaveBeenCalled();
    }, { timeout: 1500 });

    await waitFor(() => {
      expect(within(dialog).getByText('xianyu_manager')).toBeTruthy();
      expect(within(dialog).getByText('4h')).toBeTruthy();
    }, { timeout: 1500 });

    const option = within(dialog).getByRole('option');
    expect(option.querySelector('[data-import-source-mark="codex"]')).toBeTruthy();
    expect(within(dialog).queryByText(/第二条命中/)).toBeNull();
    expect(document.querySelector('[data-search-hover-preview]')).toBeNull();

    const row = option.closest('[data-sidebar-session-row="true"]')!;
    fireEvent.mouseEnter(row);

    const preview = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-search-hover-preview]');
      expect(node).toBeTruthy();
      return node!;
    }, { timeout: 1500 });

    expect(dialog.contains(preview)).toBe(true);
    const hitsScroll = preview.querySelector<HTMLElement>('[data-search-hover-hits-scroll]');
    expect(hitsScroll?.className).toContain('search-hover-preview-scroll');
    expect(hitsScroll?.className).toContain('overflow-y-auto');
    expect(within(preview).getByText('Codex')).toBeTruthy();
    const firstHitButton = preview.querySelector<HTMLElement>('[data-search-hover-hit="m1"]')!;
    expect(firstHitButton).toBeTruthy();
    const firstHitBody = firstHitButton.querySelector('span')!;
    expect(firstHitBody.textContent?.endsWith('...')).toBe(true);
    expect([...(firstHitBody.textContent ?? '').slice(0, -3)].length).toBeLessThanOrEqual(
      SEARCH_HOVER_PREVIEW_MAX_CHARS,
    );
    expect(firstHitBody.querySelectorAll('mark').length).toBeGreaterThan(0);

    expect(preview.querySelector('[data-search-hover-hit="m2"]')).toBeTruthy();
    expect(preview.querySelector('[data-search-hover-hit="m3"]')).toBeTruthy();
    expect(preview.querySelector('[data-search-hover-hit="m4"]')).toBeNull();

    const moreButton = preview.querySelector<HTMLElement>('[data-search-hover-more]')!;
    expect(moreButton.textContent).toBe('more:1');
    fireEvent.click(moreButton);
    const fourthHitButton = preview.querySelector<HTMLElement>('[data-search-hover-hit="m4"]')!;
    expect(fourthHitButton).toBeTruthy();

    fireEvent.click(fourthHitButton);
    expect(screen.queryByTestId('conversation-search-dialog')).toBeNull();
    expect(screen.getByTestId('current-location').textContent).toBe('/cc-agent/sess-docker');
    expect(screen.getByTestId('current-jump').textContent).toBe('m4');

    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.search.open' }));
    const reopenedDialog = await screen.findByTestId('conversation-search-dialog');
    const reopenedInput = within(reopenedDialog).getByLabelText<HTMLInputElement>('ccAgent.search.placeholder');
    expect(reopenedInput.value).toBe('');
    expect(within(reopenedDialog).getAllByRole('option')).toHaveLength(3);

    fireEvent.change(reopenedInput, { target: { value: '剪辑' } });
    expect(reopenedInput.value).toBe('剪辑');
    const scrim = document.querySelector<HTMLElement>('[data-conversation-search-scrim]')!;
    fireEvent.pointerDown(scrim);
    fireEvent.click(scrim);
    expect(screen.queryByTestId('conversation-search-dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.search.open' }));
    const freshDialog = await screen.findByTestId('conversation-search-dialog');
    const freshInput = within(freshDialog).getByLabelText<HTMLInputElement>('ccAgent.search.placeholder');
    expect(freshInput.value).toBe('');
    expect(within(freshDialog).getAllByRole('option')).toHaveLength(3);
  });

  it('keeps the active hover preview open when briefly crossing the next row en route to the card', async () => {
    const updatedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    vi.mocked(searchConversations).mockResolvedValue({
      query: '兴趣',
      results: [
        {
          session: {
            id: 'sess-first',
            title: '第一条兴趣卡对话',
            workingDir: '/projects/card',
            workspaceKind: 'project',
            agentKind: 'cc',
            status: 'active',
            userSendAt: updatedAt,
            updatedAt,
            createdAt: updatedAt,
            _count: { messages: 2 },
          },
          matchKind: 'both',
          titleMatchIndices: [3, 4],
          titleScore: 2,
          contentHit: {
            messageId: 'm-first',
            messageClientId: 'c-first',
            role: 'assistant',
            createdAt: updatedAt,
            snippet: '第一条命中兴趣卡内容',
            preview: '第一条命中兴趣卡内容',
            score: 2,
            ftsRank: 1,
            vectorRank: null,
          },
          contentHits: [
            {
              messageId: 'm-first',
              messageClientId: 'c-first',
              role: 'assistant',
              createdAt: updatedAt,
              snippet: '第一条命中兴趣卡内容',
              preview: '第一条命中兴趣卡内容',
              score: 2,
              ftsRank: 1,
              vectorRank: null,
            },
          ],
          rankScore: 2,
        },
        {
          session: {
            id: 'sess-second',
            title: '第二条兴趣卡对话',
            workingDir: '/projects/card',
            workspaceKind: 'project',
            agentKind: 'cc',
            status: 'active',
            userSendAt: updatedAt,
            updatedAt,
            createdAt: updatedAt,
            _count: { messages: 2 },
          },
          matchKind: 'both',
          titleMatchIndices: [3, 4],
          titleScore: 1,
          contentHit: {
            messageId: 'm-second',
            messageClientId: 'c-second',
            role: 'assistant',
            createdAt: updatedAt,
            snippet: '第二条命中兴趣卡内容',
            preview: '第二条命中兴趣卡内容',
            score: 1,
            ftsRank: 2,
            vectorRank: null,
          },
          contentHits: [
            {
              messageId: 'm-second',
              messageClientId: 'c-second',
              role: 'assistant',
              createdAt: updatedAt,
              snippet: '第二条命中兴趣卡内容',
              preview: '第二条命中兴趣卡内容',
              score: 1,
              ftsRank: 2,
              vectorRank: null,
            },
          ],
          rankScore: 1,
        },
      ],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });

    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ConversationSearchProvider>
          <TestTriggerAndLocation />
        </ConversationSearchProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.search.open' }));
    const dialog = await screen.findByTestId('conversation-search-dialog');
    const input = within(dialog).getByLabelText('ccAgent.search.placeholder');
    fireEvent.change(input, { target: { value: '兴趣' } });

    const options = await waitFor(() => {
      const items = within(dialog).getAllByRole('option');
      expect(items).toHaveLength(2);
      return items;
    }, { timeout: 1500 });

    const firstRow = options[0].closest('[data-sidebar-session-row="true"]')!;
    const secondRow = options[1].closest('[data-sidebar-session-row="true"]')!;

    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(firstRow);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      const firstPreview = document.querySelector<HTMLElement>(
        '[data-search-hover-preview-session="sess-first"]',
      )!;
      expect(firstPreview).toBeTruthy();

      fireEvent.mouseLeave(firstRow);
      fireEvent.mouseEnter(secondRow);
      fireEvent.mouseLeave(secondRow);
      fireEvent.mouseEnter(firstPreview);

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(document.querySelector('[data-search-hover-preview-session="sess-first"]')).toBeTruthy();
      expect(document.querySelector('[data-search-hover-preview-session="sess-second"]')).toBeNull();

      fireEvent.mouseLeave(firstPreview);
      fireEvent.mouseEnter(secondRow);
      act(() => {
        vi.advanceTimersByTime(220);
      });
      expect(document.querySelector('[data-search-hover-preview-session="sess-second"]')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
