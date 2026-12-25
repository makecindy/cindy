// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { groupSessions } from '../../lib/projectGrouping';
import { filterSidebarTasks } from '../../lib/sidebarTaskFilters';
import type { FilterGroupBy } from '../../hooks/useSidebarFilter';
import {
  loadWorktreeGroupCollapsedKeys,
} from '../../hooks/helpers/sidebarFilterCore';
import {
  ProjectsSection,
  type ProjectsSectionProps,
} from '../sections/ProjectsSection';
import { SidebarSessionLocationContext } from '../useSidebarSessionLocator';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/tooltip', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/ui/tooltip')>(),
  Tip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useEffectiveSelectedMachineId: () => 'all',
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/hooks/useSidebarCardMode', () => ({ useSidebarMainViewMode: () => ({ mode: 'text' }) }));
vi.mock('@cindy/maker-shared/cindy-make-feature', () => ({ CINDY_MAKE_ENABLED: true }));
vi.mock('../../hooks/useRemoteHostProjectOrders', () => ({
  projectOrderWriteScopeForSelection: () => ({ kind: 'viewer' }),
  useLocalHostProjectOrder: () => ({ snapshot: { manualProjectOrder: [] } }),
  useRemoteHostProjectOrders: () => ({ orders: new Map() }),
}));
vi.mock('../MainListScopeHeader', () => ({
  MainListScopeHeader: ({ fold }: { fold: { label: string; onClick: () => void } | null }) =>
    fold ? <button onClick={fold.onClick}>{fold.label}</button> : null,
}));
vi.mock('../DeviceSectionHeader', () => ({
  DeviceSectionHeader: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../sections/UnclassifiedSection', () => ({ UnclassifiedSection: () => null }));
vi.mock('../SessionItem', () => ({ SessionItem: () => null }));
vi.mock('../SessionCard', () => ({ SessionCard: () => null }));
vi.mock('../AutomationSessionGroupItem', () => ({ AutomationSessionGroupItem: () => null }));
vi.mock('../SessionEntryList', () => ({
  SessionEntryList: ({ sessions }: { sessions: readonly Session[] }) => (
    <div data-testid="session-entry-list">
      {sessions.map((session) => (
        <span key={session.id} data-session-id={session.id}>{session.title}</span>
      ))}
    </div>
  ),
  SessionEntryRows: ({ entries }: { entries: readonly { kind: string; session?: Session }[] }) => (
    <div data-testid="session-entry-rows">
      {entries.map((entry) =>
        entry.kind === 'session' && entry.session
          ? <span key={entry.session.id} data-session-id={entry.session.id}>{entry.session.title}</span>
          : null,
      )}
    </div>
  ),
}));

const REPO = '/repo';
const ALPHA = '/repo/.cindy-worktrees/alpha';
const BETA = '/repo/.cindy-worktrees/beta';

function session(overrides: Partial<Session> & { id: string; title: string; updatedAt: string }): Session {
  return {
    userId: 'u',
    workingDir: REPO,
    projectDir: REPO,
    workspaceKind: 'project',
    model: 'm',
    effort: 'high',
    permissionMode: 'ask',
    providerId: null,
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: overrides.updatedAt,
    status: 'active',
    agentKind: 'cc',
    createdAt: overrides.updatedAt,
    _count: { messages: 1 },
    ...overrides,
  } as Session;
}

function fixtureSessions(): Session[] {
  return [
    session({ id: 'alpha-1', title: 'Alpha 1', updatedAt: '2026-12-24T01:00:00Z', workingDir: ALPHA, worktreePath: ALPHA }),
    session({ id: 'alpha-2', title: 'Alpha 2', updatedAt: '2026-12-24T05:00:00Z', workingDir: ALPHA, worktreePath: ALPHA }),
    session({ id: 'beta-1', title: 'Beta 1', updatedAt: '2026-12-24T02:00:00Z', workingDir: BETA, worktreePath: BETA }),
    session({ id: 'main-1', title: 'Main 1', updatedAt: '2026-12-24T04:00:00Z', workingDir: REPO, worktreePath: null }),
    session({ id: 'unknown-1', title: 'Unknown 1', updatedAt: '2026-12-24T03:00:00Z', workingDir: REPO, worktreePath: undefined }),
  ];
}

function props(groupBy: FilterGroupBy, sessions = fixtureSessions()): ProjectsSectionProps {
  const projects = groupSessions(sessions, { localPlatform: 'darwin' }).projects;
  return {
    unclassified: [],
    projects,
    allProjectSessions: sessions,
    dialogues: [],
    allKnownProjects: projects,
    allProjectKeysForOrder: projects.map((project) => project.projectKey),
    filter: {
      creators: 'all',
      creatorOptions: [],
      toggleCreator: vi.fn(),
      setCreatorsAll: vi.fn(),
      setCreatorsNone: vi.fn(),
      hideAutomations: false,
      setHideAutomations: vi.fn(),
      hideTaskCreated: false,
      setHideTaskCreated: vi.fn(),
      groupBy,
      groupDialogue: true,
      groupAutomation: false,
      groupPlugin: true,
      groupDevice: false,
      sortBy: 'recency',
      pinnedSortBy: 'manual',
      setPinnedSortBy: vi.fn(),
      projectOrder: 'activity',
      manualProjectOrder: [],
      projects: 'all',
      tags: 'all',
      setTags: vi.fn(),
      status: 'active',
      isFilterActive: groupBy !== 'project',
      projectsAsSet: null,
      isSessionContentFiltered: false,
      vendor: 'all',
      lastActivity: 'all',
      manualPinnedOrder: [],
      setStatus: vi.fn(),
      toggleProject: vi.fn(),
      ensureProjectIncluded: vi.fn(),
      setProjectsAll: vi.fn(),
      gc: vi.fn(),
      setVendor: vi.fn(),
      toggleVendor: vi.fn(),
      setLastActivity: vi.fn(),
      setGroupBy: vi.fn(),
      setGroupDialogue: vi.fn(),
      setGroupAutomation: vi.fn(),
      setGroupPlugin: vi.fn(),
      setGroupDevice: vi.fn(),
      setSortBy: vi.fn(),
      setProjectOrder: vi.fn(),
      resetContentFilters: vi.fn(),
      setManualProjectOrder: vi.fn(),
      setManualPinnedOrder: vi.fn(),
      promotePin: vi.fn(),
      removePin: vi.fn(),
    },
    collapsed: new Set(),
    isAllCollapsed: false,
    runningSessionIds: new Set(),
    attachedSessionIds: new Set(),
    notifications: new Set(),
    scheduleSessionIndex: new Map(),
    remoteDeviceIndex: new Map(),
    onSessionClick: vi.fn(),
    onAction: vi.fn(),
    onRename: vi.fn(),
    onTogglePin: vi.fn(),
    onScheduleAction: vi.fn(),
    onToggleProject: vi.fn(),
    onSettings: vi.fn(),
    onRenameProject: vi.fn(),
    onCollapseAll: vi.fn(),
    onExpandAll: vi.fn(),
    onCreateInProject: vi.fn(),
    onOpenConversationSearch: vi.fn(),
    onOpenInExplorer: vi.fn(),
    onBrowseFiles: vi.fn(),
    onArchiveAll: vi.fn(),
    onCreateDialogue: vi.fn(),
    onSearchDialogues: vi.fn(),
    onArchiveAllDialogues: vi.fn(),
  };
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin' } as unknown as Window['electronAPI'],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

describe('project / worktree / task sidebar view', () => {
  it('keeps each matching task in its worktree or project exactly once and restores hidden groups on reset', () => {
    const work = { id: 'preset:work', name: 'Work', color: 'indigo', revision: 1, favoriteOrder: null } as const;
    const follow = { ...work, id: 'follow', name: 'Follow up' };
    const sessions = fixtureSessions().map(s => {
      if (s.id === 'alpha-1') return { ...s, tags: [work, follow] };
      if (s.id === 'main-1') return { ...s, tags: [follow] };
      return s;
    });
    const all = props('worktree', sessions);
    const filter: ProjectsSectionProps['filter'] = {
      ...all.filter, tags: [[null, work.id], [null, follow.id]], isSessionContentFiltered: true,
    };
    const visible = filterSidebarTasks(sessions, filter, new Map());
    const view = render(<ProjectsSection {...props('worktree', visible)} filter={filter} allProjectSessions={sessions} />);
    const alpha = screen.getByText('alpha').closest<HTMLElement>('[data-worktree-group]')!;
    expect(within(alpha).getByText('Alpha 1')).toBeTruthy();
    expect(screen.getByText('Main 1').closest('[data-worktree-group]')).toBeNull();
    expect(screen.queryByText('beta')).toBeNull();
    expect(view.container.querySelectorAll('[data-session-id]')).toHaveLength(2);

    view.rerender(<ProjectsSection {...all} />);
    expect(screen.getByText('beta')).toBeTruthy();
    expect(view.container.querySelectorAll('[data-session-id]')).toHaveLength(sessions.length);
  });

  it('renders worktree groups inside the project, keeps direct tasks at project level and switches with groupBy', () => {
    const p = props('worktree');
    const view = render(<ProjectsSection {...p} />);

    const alpha = screen.getByText('alpha').closest<HTMLElement>('[data-worktree-group]')!;
    const beta = screen.getByText('beta').closest<HTMLElement>('[data-worktree-group]')!;
    expect(alpha).not.toBeNull();
    expect(beta).not.toBeNull();
    expect(within(alpha).getByText('Alpha 1')).toBeTruthy();
    expect(within(alpha).getByText('Alpha 2')).toBeTruthy();
    expect(within(beta).getByText('Beta 1')).toBeTruthy();
    expect(within(alpha).queryByText('Beta 1')).toBeNull();
    expect(within(alpha).queryByText('Main 1')).toBeNull();
    expect(within(beta).queryByText('Main 1')).toBeNull();
    expect(screen.getByText('Main 1').closest('[data-worktree-group]')).toBeNull();
    expect(screen.getByText('Unknown 1').closest('[data-worktree-group]')).toBeNull();
    expect(view.container.querySelectorAll('[data-worktree-group]')).toHaveLength(2);

    view.rerender(<ProjectsSection {...p} filter={{ ...p.filter, groupBy: 'project' }} />);
    expect(view.container.querySelectorAll('[data-worktree-group]')).toHaveLength(0);
    for (const title of ['Alpha 1', 'Alpha 2', 'Beta 1', 'Main 1', 'Unknown 1']) {
      expect(screen.getByText(title)).toBeTruthy();
    }

    view.rerender(<ProjectsSection {...p} filter={{ ...p.filter, groupBy: 'flat' }} />);
    expect(view.container.querySelectorAll('[data-worktree-group]')).toHaveLength(0);
    for (const title of ['Alpha 1', 'Alpha 2', 'Beta 1', 'Main 1', 'Unknown 1']) {
      expect(screen.getByText(title)).toBeTruthy();
    }

    view.rerender(<ProjectsSection {...p} />);
    expect(view.container.querySelectorAll('[data-worktree-group]')).toHaveLength(2);
  });

  it('collapses different worktrees independently and restores the collapsed preference', () => {
    vi.useFakeTimers();
    const p = props('worktree');
    const view = render(<ProjectsSection {...p} />);
    const alphaHeader = screen.getByText('alpha').closest<HTMLElement>('[role="button"]')!;
    const betaHeader = screen.getByText('beta').closest<HTMLElement>('[role="button"]')!;

    fireEvent.click(alphaHeader);
    expect(alphaHeader.getAttribute('aria-expanded')).toBe('false');
    expect(betaHeader.getAttribute('aria-expanded')).toBe('true');
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText('Alpha 1')).toBeNull();
    expect(screen.queryByText('Alpha 2')).toBeNull();
    expect(screen.getByText('Beta 1')).toBeTruthy();
    expect(screen.getByText('Main 1')).toBeTruthy();
    expect(loadWorktreeGroupCollapsedKeys().size).toBe(1);

    fireEvent.click(betaHeader);
    expect(betaHeader.getAttribute('aria-expanded')).toBe('false');
    expect(loadWorktreeGroupCollapsedKeys().size).toBe(2);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText('Beta 1')).toBeNull();
    expect(screen.getByText('Main 1')).toBeTruthy();

    fireEvent.click(alphaHeader);
    expect(alphaHeader.getAttribute('aria-expanded')).toBe('true');
    expect(betaHeader.getAttribute('aria-expanded')).toBe('false');
    const collapsed = loadWorktreeGroupCollapsedKeys();
    expect(collapsed.size).toBe(1);

    view.unmount();
    render(<ProjectsSection {...p} />);
    const restoredAlpha = screen.getByText('alpha').closest<HTMLElement>('[role="button"]')!;
    const restoredBeta = screen.getByText('beta').closest<HTMLElement>('[role="button"]')!;
    expect(restoredAlpha.getAttribute('aria-expanded')).toBe('true');
    expect(restoredBeta.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Alpha 1')).toBeTruthy();
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText('Beta 1')).toBeNull();
    expect(screen.getByText('Main 1')).toBeTruthy();
  });

  it('opens a collapsed worktree group when locating a task inside it', () => {
    vi.useFakeTimers();
    const p = props('worktree');
    const renderWithLocation = (location: { rowKey: string; pinned: boolean; projectKey?: string } | null) => (
      <SidebarSessionLocationContext.Provider value={location}>
        <ProjectsSection {...p} />
      </SidebarSessionLocationContext.Provider>
    );
    const view = render(renderWithLocation(null));
    const alphaHeader = () => screen.getByText('alpha').closest<HTMLElement>('[role="button"]')!;
    const betaHeader = () => screen.getByText('beta').closest<HTMLElement>('[role="button"]')!;

    fireEvent.click(alphaHeader());
    act(() => vi.advanceTimersByTime(200));
    expect(alphaHeader().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Alpha 1')).toBeNull();

    view.rerender(renderWithLocation({ rowKey: ':beta-1', pinned: false, projectKey: 'local:/repo' }));
    expect(alphaHeader().getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Beta 1')).toBeTruthy();

    view.rerender(renderWithLocation({ rowKey: ':alpha-1', pinned: false, projectKey: 'local:/repo' }));
    expect(alphaHeader().getAttribute('aria-expanded')).toBe('true');
    expect(betaHeader().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Alpha 1')).toBeTruthy();
  });
});
