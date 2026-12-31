// @vitest-environment jsdom

import { useState, type ReactNode } from 'react';
import Sortable, { type SortableEvent } from 'sortablejs';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStartingSessionIds, markSessionStarting, resetSessionStartingStoreForTests, useStartingSessionIds } from '@/lib/sessionStartingStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { groupSessions } from '@/features/cc-agent/lib/projectGrouping';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { ProjectsSection, type ProjectsSectionProps } from '../features/cc-agent/sidebar/sections/ProjectsSection';
import { SidebarFilterPopover } from '../features/cc-agent/sidebar/SidebarFilterPopover';
import { useConversationSearch } from '../features/cc-agent/sidebar/ConversationSearchBox';
import type { ConversationSearchScopeRequest } from '@/state/conversationSearchRequest';
import { SidebarInlineSearch } from '../features/cc-agent/sidebar/SidebarInlineSearch';
import { ConfirmDialogProvider, useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { consumePendingProjectFocus, markProjectLocated, requestProjectFocus } from '@/state/pendingProjectFocus';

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
  useMachineSwitcher: () => ({ devices: [] }),
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/hooks/useSidebarCardMode', () => ({ useSidebarMainViewMode: () => ({ mode: 'text' }) }));
vi.mock('@cindy/maker-shared/cindy-make-feature', () => ({ CINDY_MAKE_ENABLED: true }));
vi.mock('../features/cc-agent/hooks/useRemoteHostProjectOrders', () => ({
  projectOrderWriteScopeForSelection: () => ({ kind: 'viewer' }),
  useLocalHostProjectOrder: () => ({ snapshot: { manualProjectOrder: [] } }),
  useRemoteHostProjectOrders: () => ({ orders: new Map() }),
}));
vi.mock('../features/cc-agent/sidebar/MainListScopeHeader', () => ({ MainListScopeHeader: ({ fold }: { fold: { label: string; onClick: () => void } | null }) => fold ? <button onClick={fold.onClick}>{fold.label}</button> : null }));
vi.mock('../features/cc-agent/sidebar/DeviceSectionHeader', () => ({
  DeviceSectionHeader: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../features/cc-agent/sidebar/sections/UnclassifiedSection', () => ({ UnclassifiedSection: () => null }));
const leafRowRenders = vi.hoisted(() => new Map<string, number>());
vi.mock('../features/cc-agent/sidebar/SessionItem', () => ({
  SessionItem: ({ session, onClick }: { session: Session; onClick: (id: string) => void }) => {
    leafRowRenders.set(session.id, (leafRowRenders.get(session.id) ?? 0) + 1);
    return <button data-testid={`row-${session.id}`} onClick={() => onClick(session.id)}>{session.title}</button>;
  },
}));
vi.mock('../features/cc-agent/sidebar/SessionCard', () => ({ SessionCard: () => null }));
vi.mock('../features/cc-agent/sidebar/AutomationSessionGroupItem', () => ({ AutomationSessionGroupItem: () => null }));

function remoteSessions(): Session[] {
  return ['first', 'idle', 'lit'].map((id, i) => ({
    id, title: id, status: 'active', createdAt: `2026-09-0${3 - i}T00:00:00Z`,
    updatedAt: `2026-09-0${3 - i}T00:00:00Z`, deviceLinkDeviceId: 'remote',
  } as Session));
}

function oldSessions(ids: readonly string[], overrides: Partial<Session> = {}): Session[] {
  return ids.map((id, index) => {
    const timestamp = new Date(Date.UTC(2020, 0, 30 - index)).toISOString();
    return {
      id, title: id, status: 'active', createdAt: timestamp, updatedAt: timestamp, ...overrides,
    } as Session;
  });
}

function props(groupDevice: boolean): ProjectsSectionProps {
  return {
    unclassified: [], projects: [], allProjectSessions: [], dialogues: [], allKnownProjects: [], allProjectKeysForOrder: ['local:known-project'],
    filter: {
      creators: 'all', creatorOptions: [], toggleCreator: vi.fn(), setCreatorsAll: vi.fn(), setCreatorsNone: vi.fn(),
      hideAutomations: false, setHideAutomations: vi.fn(),
      hideTaskCreated: false, setHideTaskCreated: vi.fn(),
      groupBy: 'project', groupDialogue: true, groupAutomation: false, groupPlugin: true, groupDevice, sortBy: 'recency',
      pinnedSortBy: 'manual', setPinnedSortBy: vi.fn(),
      projectOrder: 'activity', manualProjectOrder: [], projects: 'all', status: 'active', isFilterActive: false,
      projectsAsSet: null, isSessionContentFiltered: false, vendor: 'all', lastActivity: 'all', manualPinnedOrder: [],
      setStatus: vi.fn(), toggleProject: vi.fn(), ensureProjectIncluded: vi.fn(), setProjectsAll: vi.fn(), gc: vi.fn(),
      setVendor: vi.fn(), toggleVendor: vi.fn(), setLastActivity: vi.fn(), setGroupBy: vi.fn(), setGroupDialogue: vi.fn(), setGroupAutomation: vi.fn(), setGroupPlugin: vi.fn(), setGroupDevice: vi.fn(),
      setSortBy: vi.fn(), setProjectOrder: vi.fn(), resetContentFilters: vi.fn(), setManualProjectOrder: vi.fn(),
      setManualPinnedOrder: vi.fn(), promotePin: vi.fn(), removePin: vi.fn(),
    },
    collapsed: new Set(), isAllCollapsed: false, runningSessionIds: new Set(), attachedSessionIds: new Set(),
    notifications: new Set(), scheduleSessionIndex: new Map(),
    remoteDeviceIndex: new Map([['remote', { name: 'Remote device', online: true }]]),
    onSessionClick: vi.fn(), onAction: vi.fn(), onRename: vi.fn(), onTogglePin: vi.fn(), onScheduleAction: vi.fn(),
    onToggleProject: vi.fn(), onSettings: vi.fn(), onRenameProject: vi.fn(),
    onCollapseAll: vi.fn(), onExpandAll: vi.fn(), onCreateInProject: vi.fn(), onOpenConversationSearch: vi.fn(),
    onOpenInExplorer: vi.fn(), onBrowseFiles: vi.fn(),
    onArchiveAll: vi.fn(), onCreateDialogue: vi.fn(),
    onSearchDialogues: vi.fn(), onArchiveAllDialogues: vi.fn(),
  };
}

function groupProps(groupDevice: boolean): ProjectsSectionProps {
  return {
    ...props(groupDevice),
    dialogues: oldSessions(['first', 'extra-1', 'extra-2', 'extra-3', 'extra-4', 'idle', 'lit'], {
      deviceLinkDeviceId: 'remote',
    }),
  };
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin' } as unknown as Window['electronAPI'],
  });
});
afterEach(() => { remoteProjectsStore.__resetPinnedOriginsForTest(); cleanup(); resetSessionStartingStoreForTests(); vi.useRealTimers(); clearRemoteSessionActivity(); localStorage.clear(); });

const phases = ['running', 'needs-interaction', 'error', 'completed'] as const;

it('skips an untouched project subtree on a title patch and still updates its remote lamp', () => {
  const p = props(false);
  const rows = remoteSessions().slice(0, 2).map((s, i) => ({
    ...s, workingDir: `/project-${i}`, workspaceKind: 'project' as const,
    userSendAt: s.updatedAt, _count: { messages: 1 },
  }));
  p.projects = groupSessions(rows).projects;
  p.allKnownProjects = p.projects;
  const view = render(<ProjectsSection {...p} />);
  leafRowRenders.clear();
  const changed = { ...p.projects[0], sessions: [{ ...p.projects[0].sessions[0], title: 'Fresh title' }] };
  view.rerender(<ProjectsSection {...p} projects={[changed, p.projects[1]]} />);
  expect(screen.getByText('Fresh title')).toBeTruthy();
  expect(leafRowRenders.get(rows[1].id) ?? 0).toBe(0);
  const project = p.projects[1];
  view.rerender(<ProjectsSection {...p} projects={[changed, project]} collapsed={new Set([project.projectKey])} />);
  const header = () => screen.getByText(project.displayName).closest('[data-project-header]')!;
  act(() => applyRemoteSessionActivity('remote', {
    sessionId: rows[1].id, phase: 'needs-interaction', attention: true, compactDetail: '',
  }));
  expectLamp(header(), 'needs-interaction');
  act(() => clearRemoteSessionActivity());
  expectLamp(header(), null);
});

it('updates mounted project groups without hiding recent, running or attention rows or changing dialogue groups', async () => {
  vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
  const p = props(false);
  p.filter.sortBy = 'created';
  const alpha = oldSessions(['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'a-recent', 'a-old'], {
    workingDir: '/Alpha', workspaceKind: 'project', _count: { messages: 1 },
  });
  alpha[5].lastActivityAt = '2026-12-09T11:00:00Z';
  const beta = oldSessions(['b-1', 'b-2', 'b-3', 'b-4', 'b-running', 'b-attention'], {
    workingDir: '/Beta', workspaceKind: 'project', _count: { messages: 1 },
  });
  p.projects = [alpha, beta].flatMap((sessions) =>
    groupSessions(sessions).projects.map((project) => ({ ...project, sessions })),
  );
  p.allKnownProjects = p.projects;
  p.allProjectKeysForOrder = p.projects.map((project) => project.projectKey);
  p.dialogues = oldSessions(['d-1', 'd-2', 'd-3', 'd-4', 'd-5', 'd-6']);
  p.runningSessionIds = new Set(['b-running']);
  p.notifications = new Set(['b-attention']);

  function Sidebar({ activeSessionId }: { activeSessionId?: string }) {
    const [open, setOpen] = useState(true);
    return (
      <>
        <SidebarFilterPopover filter={p.filter} allKnownProjects={p.projects} open={open} onOpenChange={setOpen} />
        <ProjectsSection {...p} activeSessionId={activeSessionId} />
      </>
    );
  }

  const visible = (sessions: Session[]) =>
    sessions.filter(({ id }) => screen.queryByTestId(`row-${id}`)).map(({ id }) => id);
  const compactAlpha = ['a-1', 'a-2', 'a-recent'];
  const compactBeta = ['b-1', 'b-2', 'b-running', 'b-attention'];
  const visibleDialogues = ['d-1', 'd-2', 'd-3', 'd-4', 'd-5'];
  const view = render(<Sidebar />);
  expect(visible(alpha)).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'a-recent']);
  expect(visible(beta)).toEqual(beta.map(({ id }) => id));
  expect(visible(p.dialogues)).toEqual(visibleDialogues);

  fireEvent.keyDown(await screen.findByRole('menuitem', { name: /^ccAgent\.sidebar\.displayHeading/ }), {
    key: 'ArrowRight',
  });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: /^ccAgent\.sidebar\.projectSessionLimitHeading/ }), {
    key: 'ArrowRight',
  });
  const two = await screen.findByRole('menuitemradio', { name: '2' });
  fireEvent.click(two);
  expect(visible(alpha)).toEqual(compactAlpha);
  expect(visible(beta)).toEqual(compactBeta);
  expect(visible(p.dialogues)).toEqual(visibleDialogues);
  fireEvent.keyDown(two, { key: 'Escape' });

  view.rerender(<Sidebar activeSessionId="b-3" />);
  expect(visible(beta)).toEqual(beta.map(({ id }) => id));
  view.rerender(<Sidebar />);
  const alphaGroup = screen.getByTestId('row-a-1').closest<HTMLElement>('[data-project-working-dir]')!;
  fireEvent.click(within(alphaGroup).getByRole('button', { name: 'ccAgent.sidebar.showAllSessions' }));
  expect(visible(alpha)).toEqual(alpha.map(({ id }) => id));
  expect(visible(beta)).toEqual(compactBeta);

  view.unmount();
  render(<ProjectsSection {...p} />);
  expect(visible(alpha)).toEqual(compactAlpha);
  expect(visible(beta)).toEqual(compactBeta);
});

it('applies the project limit separately to direct tasks and nested worktrees', () => {
  localStorage.setItem('sidebar.collapse.projectSessionLimit', '2');
  const p = props(false);
  p.filter.groupBy = 'worktree';
  p.filter.sortBy = 'created';
  const project = { projectDir: '/repo', workspaceKind: 'project', _count: { messages: 1 } } as const;
  const worktree = '/repo/.cindy-worktrees/feature';
  p.allProjectSessions = [
    ...oldSessions(['direct-1', 'direct-2', 'direct-3'], { ...project, workingDir: '/repo' }),
    ...oldSessions(['tree-1', 'tree-2', 'tree-3'], { ...project, workingDir: worktree, worktreePath: worktree }),
  ];
  p.projects = groupSessions(p.allProjectSessions).projects;
  p.allKnownProjects = p.projects;
  p.allProjectKeysForOrder = p.projects.map((entry) => entry.projectKey);
  render(<ProjectsSection {...p} />);

  const group = screen.getByTestId('row-tree-1').closest<HTMLElement>('[data-worktree-group]')!;
  expect(screen.getAllByTestId(/^row-/).map((row) => row.textContent))
    .toEqual(['direct-1', 'direct-2', 'tree-1', 'tree-2']);
  fireEvent.click(within(group).getByRole('button', { name: 'ccAgent.sidebar.showAllSessions' }));
  expect(within(group).getByTestId('row-tree-3')).toBeTruthy();
  expect(screen.queryByTestId('row-direct-3')).toBeNull();
});

it('lights only the located project header, restarts on a repeat locate and clears after 1.2s', () => {
  vi.useFakeTimers();
  const p = props(false);
  p.projects = groupSessions(remoteSessions().slice(0, 2).map((s, i) => ({
    ...s, workingDir: `/project-${i}`, workspaceKind: 'project' as const,
    userSendAt: s.updatedAt, _count: { messages: 1 },
  }))).projects;
  p.allKnownProjects = p.projects;
  render(<ProjectsSection {...p} />);
  const lit = () => p.projects.map((project) => screen.getByText(project.displayName)
    .closest('[data-project-header]')!.classList.contains('bg-sidebar-item-hover'));
  expect(lit()).toEqual([false, false]);
  act(() => markProjectLocated(p.projects[1].projectKey));
  expect(lit()).toEqual([false, true]);
  act(() => { vi.advanceTimersByTime(600); });
  act(() => markProjectLocated(p.projects[1].projectKey));
  act(() => { vi.advanceTimersByTime(1199); });
  expect(lit()).toEqual([false, true]);
  act(() => { vi.advanceTimersByTime(1); });
  expect(lit()).toEqual([false, false]);
});

function activity(phase: typeof phases[number]) {
  applyRemoteSessionActivity('remote', { sessionId: 'lit', phase, attention: true, compactDetail: '' });
}

describe('Sidebar group context menus', () => {
  it.each(['ContextMenu', 'F10'])('returns focus to the dialogue header after %s then Escape', async (key) => {
    const p = props(false);
    p.dialogues = [{ id: 'dialogue', title: 'Dialogue task', status: 'active', workspaceKind: 'dialogue' } as Session];
    render(<ProjectsSection {...p} />);
    const header = screen.getByText('ccAgent.sidebar.dialogues').closest<HTMLElement>('[role="button"]')!;
    header.focus();
    fireEvent.keyDown(header, { key, shiftKey: key === 'F10' });
    const menu = await screen.findByRole('menu');
    fireEvent.keyDown(menu, { key: 'Escape' });
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(header);
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(document.activeElement!, { key: ' ' });
    expect(header.getAttribute('aria-expanded')).toBe('true');
  });

  it('leaves the inline search edit menu to the system without opening the sidebar menu', () => {
    const onSidebarContextMenu = vi.fn();
    function SidebarWithSearch() {
      const search = useConversationSearch({ enabled: true, navigate: vi.fn(), allKnownProjects: [] });
      return <div onContextMenu={onSidebarContextMenu}>
        <SidebarInlineSearch search={search} allKnownProjects={[]} openSignal={1} />
      </div>;
    }
    render(<SidebarWithSearch />);
    const input = screen.getByRole('textbox', { name: 'ccAgent.search.placeholder' });
    expect(fireEvent.contextMenu(input)).toBe(true);
    expect(onSidebarContextMenu).not.toHaveBeenCalled();
    fireEvent.contextMenu(input.parentElement!);
    expect(onSidebarContextMenu).toHaveBeenCalledOnce();
  });

  it.each([
    { label: 'ccAgent.search.clear', scope: null },
    {
      label: 'ccAgent.search.filter.reset',
      scope: { kind: 'session-group', requestId: 1, groupName: 'Locked group', sessionIds: [] },
    },
  ] satisfies Array<{ label: string; scope: ConversationSearchScopeRequest | null }>)(
    'keeps typing in the sidebar search after $label until clicking outside',
    async ({ label, scope }) => {
      const user = userEvent.setup();
      const onFocusLeave = vi.fn();
      const projects: [] = [];
      function SidebarWithSearch() {
        const search = useConversationSearch({
          enabled: true, navigate: vi.fn(), allKnownProjects: projects, projectFilterRequest: scope,
        });
        return <>
          <SidebarInlineSearch search={search} allKnownProjects={projects} openSignal={1} onFocusLeave={onFocusLeave} />
          <button type="button">Outside search</button>
        </>;
      }
      render(<SidebarWithSearch />);
      const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'ccAgent.search.placeholder' });
      await waitFor(() => expect(document.activeElement).toBe(input));
      if (!scope) await user.keyboard('first');
      await user.click(screen.getByRole('button', { name: label }));
      expect(input.value).toBe('');
      expect(screen.queryByRole('button', { name: label })).toBeNull();
      expect(document.activeElement).toBe(input);
      expect(onFocusLeave).not.toHaveBeenCalled();
      await user.keyboard('next');
      expect(input.value).toBe('next');
      await user.click(screen.getByRole('button', { name: 'ccAgent.search.clear' }));
      fireEvent.mouseLeave(input.closest('[data-conversation-search-surface]')!);
      await user.click(screen.getByRole('button', { name: 'Outside search' }));
      expect(onFocusLeave).toHaveBeenCalledOnce();
      expect(screen.queryByRole('textbox', { name: 'ccAgent.search.placeholder' })).toBeNull();
    },
  );

  it('keeps focus in the search field opened by a dialogue menu action', async () => {
    const p = props(false);
    p.dialogues = [{ id: 'dialogue', title: 'Dialogue task', status: 'active', workspaceKind: 'dialogue' } as Session];
    function SidebarWithSearch() {
      const [openSignal, setOpenSignal] = useState(0);
      const search = useConversationSearch({ enabled: true, navigate: vi.fn(), allKnownProjects: [] });
      return <>
        <ProjectsSection {...p} onSearchDialogues={() => setOpenSignal((value) => value + 1)} />
        <SidebarInlineSearch search={search} allKnownProjects={[]} openSignal={openSignal} />
      </>;
    }
    render(<SidebarWithSearch />);
    const header = screen.getByText('ccAgent.sidebar.dialogues').closest<HTMLElement>('[role="button"]')!;
    header.focus();
    fireEvent.keyDown(header, { key: 'ContextMenu' });
    const menu = await screen.findByRole('menu');
    fireEvent.click(within(menu).getByText('ccAgent.sidebar.dialogueAction.search'));
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'ccAgent.search.placeholder' }));
  });

  it('returns focus after an archive action opens no follow-up dialog', async () => {
    const p = props(false);
    p.dialogues = [{ id: 'running', title: 'Running', status: 'active', workspaceKind: 'dialogue' } as Session];
    p.runningSessionIds = new Set(['running']);
    render(<ProjectsSection {...p} />);
    const header = screen.getByText('ccAgent.sidebar.dialogues').closest<HTMLElement>('[role="button"]')!;
    header.focus();
    fireEvent.keyDown(header, { key: 'ContextMenu' });
    fireEvent.click(within(await screen.findByRole('menu')).getByText('ccAgent.sidebar.projectAction.archivedAll'));
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
    expect(p.onArchiveAllDialogues).toHaveBeenCalledWith(p.dialogues);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(header);
  });

  it('keeps focus in the confirmation opened by an archive action', async () => {
    const p = props(false);
    p.dialogues = [{ id: 'dialogue', title: 'Dialogue task', status: 'active', workspaceKind: 'dialogue' } as Session];
    function SidebarWithConfirmation() {
      const { confirm } = useConfirmDialog();
      return <ProjectsSection {...p} onArchiveAllDialogues={() => {
        void confirm({ title: 'Archive sessions', description: 'Archive this group?', cancelText: 'Keep sessions' });
      }} />;
    }
    render(<ConfirmDialogProvider><SidebarWithConfirmation /></ConfirmDialogProvider>);
    const header = screen.getByText('ccAgent.sidebar.dialogues').closest<HTMLElement>('[role="button"]')!;
    header.focus();
    fireEvent.keyDown(header, { key: 'ContextMenu' });
    fireEvent.click(within(await screen.findByRole('menu')).getByText('ccAgent.sidebar.projectAction.archivedAll'));
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
    expect(document.activeElement).toBe(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Keep sessions' }));
  });

  it('preserves focus on an outside input when the menu is dismissed', async () => {
    const p = props(false);
    p.dialogues = [{ id: 'dialogue', title: 'Dialogue task', status: 'active', workspaceKind: 'dialogue' } as Session];
    render(<><ProjectsSection {...p} /><input aria-label="Outside search" /></>);
    const outside = screen.getByRole('textbox', { name: 'Outside search' });
    const header = screen.getByText('ccAgent.sidebar.dialogues').closest<HTMLElement>('[role="button"]')!;
    header.focus();
    fireEvent.keyDown(header, { key: 'ContextMenu' });
    await screen.findByRole('menu');
    fireEvent.pointerDown(outside, { pointerType: 'mouse', button: 0 });
    outside.focus();
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(outside);
  });

  it.each(['active', 'archived'] as const)('offers scoped search and bulk %s actions for local dialogues', async (status) => {
    const p = props(false);
    p.filter.status = status;
    p.dialogues = oldSessions(['first', 'd-2', 'd-3', 'd-4', 'd-5', 'folded'], {
      status, workspaceKind: 'dialogue', pinnedAt: null,
    });
    const pinned = { ...p.dialogues[0], id: 'pinned', pinnedAt: '2026-10-21' };
    const make: Session = { ...p.dialogues[0], id: 'make', source: 'cindy-make' };
    p.dialogueActionSessions = [...p.dialogues, pinned, make];
    render(<ProjectsSection {...p} />);
    const header = screen.getByText('ccAgent.sidebar.dialogues').closest('[role="button"]')!;
    expect(screen.queryByTestId('row-folded')).toBeNull();
    expect(screen.queryByTestId('row-pinned')).toBeNull();
    fireEvent.contextMenu(header);
    let menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(2);
    fireEvent.click(within(menu).getByText('ccAgent.sidebar.dialogueAction.search'));
    expect(p.onSearchDialogues).toHaveBeenCalledWith([...p.dialogues, pinned]);
    fireEvent.contextMenu(header);
    menu = await screen.findByRole('menu');
    fireEvent.click(within(menu).getByText(status === 'archived'
      ? 'ccAgent.sidebar.dialogueAction.restoreAll'
      : 'ccAgent.sidebar.projectAction.archivedAll'));
    expect(p.onArchiveAllDialogues).toHaveBeenCalledWith([...p.dialogues, pinned]);
  });

  it('disables bulk actions when the only remote member is pinned', async () => {
    const p = props(false);
    p.dialogues = [{ id: 'local', title: 'Local', status: 'active', workspaceKind: 'dialogue' } as Session];
    const remotePinned = { ...p.dialogues[0], id: 'pinned-remote', pinnedAt: '2026-10-21', deviceLinkDeviceId: 'remote' };
    p.dialogueActionSessions = [...p.dialogues, remotePinned];
    render(<ProjectsSection {...p} />);
    fireEvent.contextMenu(screen.getByText('ccAgent.sidebar.dialogues').closest('[role="button"]')!);
    const menu = await screen.findByRole('menu');
    const archive = within(menu).getByRole('menuitem', { name: /ccAgent.sidebar.projectAction.archivedAll/ });
    expect(archive.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(archive);
    expect(p.onArchiveAllDialogues).not.toHaveBeenCalled();
    fireEvent.click(within(menu).getByText('ccAgent.sidebar.dialogueAction.search'));
    expect(p.onSearchDialogues).toHaveBeenCalledWith([...p.dialogues, remotePinned]);
  });

  it('keeps pinned members within their own device section for group actions', async () => {
    const p = props(true);
    p.dialogues = [{ id: 'local', title: 'Local', status: 'active', workspaceKind: 'dialogue' } as Session];
    const localPinned = { ...p.dialogues[0], id: 'pinned-local', pinnedAt: '2026-10-21' };
    const remotePinned = { ...localPinned, id: 'pinned-remote', deviceLinkDeviceId: 'remote' };
    p.dialogueActionSessions = [...p.dialogues, localPinned, remotePinned];
    render(<ProjectsSection {...p} />);
    fireEvent.contextMenu(screen.getByText('ccAgent.sidebar.dialogues').closest('[role="button"]')!);
    fireEvent.click(within(await screen.findByRole('menu')).getByText('ccAgent.sidebar.projectAction.archivedAll'));
    expect(p.onArchiveAllDialogues).toHaveBeenCalledWith([...p.dialogues, localPinned]);
  });

  it.each([false, true])('disables bulk actions when a dialogue group contains remote tasks, mixed %s', async (mixed) => {
    const p = props(false);
    p.dialogues = [{ ...remoteSessions()[0], id: 'remote-dialogue' }];
    if (mixed) p.dialogues.push({ ...p.dialogues[0], id: 'local-dialogue', deviceLinkDeviceId: undefined });
    render(<ProjectsSection {...p} />);
    fireEvent.contextMenu(screen.getByText('ccAgent.sidebar.dialogues').closest('[role="button"]')!);
    const menu = await screen.findByRole('menu');
    const archive = within(menu).getByRole('menuitem', { name: /ccAgent.sidebar.projectAction.archivedAll/ });
    expect(archive.getAttribute('aria-disabled')).toBe('true');
    expect(within(menu).getByText('ccAgent.sidebar.dialogueAction.remoteBulkUnavailable')).toBeTruthy();
    fireEvent.click(archive);
    expect(p.onArchiveAllDialogues).not.toHaveBeenCalled();
    fireEvent.click(within(menu).getByText('ccAgent.sidebar.dialogueAction.search'));
    expect(p.onSearchDialogues).toHaveBeenCalledWith(p.dialogues);
  });

  it.each([false, true])('contains dialogue right-clicks and preserves its controls, device grouping %s', async (groupDevice) => {
    const p = props(groupDevice);
    p.dialogues = [{ ...remoteSessions()[0], id: 'dialogue', title: 'Dialogue task' }];
    const onSidebarContextMenu = vi.fn();
    render(<div onContextMenu={onSidebarContextMenu}><ProjectsSection {...p} /></div>);
    const header = screen.getByText('ccAgent.sidebar.dialogues').closest<HTMLElement>('[role="button"]')!;
    const event = createEvent.contextMenu(header);
    fireEvent(header, event);
    expect(event.defaultPrevented).toBe(true);
    expect(onSidebarContextMenu).not.toHaveBeenCalled();
    expect(header.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(await screen.findByRole('menu'), { key: 'Escape' });

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(header, { key: 'Enter' });
    expect(header.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(header, { key: ' ' });
    expect(header.getAttribute('aria-expanded')).toBe('false');

    const create = within(header).getByRole('button', { name: 'ccAgent.sidebar.newDialogue' });
    fireEvent.contextMenu(create);
    expect(onSidebarContextMenu).not.toHaveBeenCalled();
    fireEvent.click(create);
    expect(p.onCreateDialogue).toHaveBeenCalledWith(
      groupDevice ? { deviceId: 'remote', deviceName: 'Remote device' } : undefined,
    );
    expect(header.getAttribute('aria-expanded')).toBe('false');
  });

  it('preserves the shared Make header, blank-area events and the project menu', async () => {
    const p = props(false);
    p.dialogues = [{ ...remoteSessions()[0], id: 'make', source: 'cindy-make' }];
    p.projects = [{
      projectKey: 'local:/Project', workingDir: '/Project', displayName: 'Project',
      scope: 'local', sessions: [], segments: 1, latestActivityAt: '2026-09-03T00:00:00Z',
      remoteHostId: null, deviceLinkDeviceId: null,
      deviceLinkDeviceName: null, deviceLinkConnectionStatus: null,
    }];
    p.allKnownProjects = p.projects;
    p.allProjectKeysForOrder = p.projects.map((project) => project.projectKey);
    const onSidebarContextMenu = vi.fn();
    render(<ConfirmDialogProvider><div onContextMenu={onSidebarContextMenu}>
      <ProjectsSection {...p} />
      <span>Sidebar blank area</span>
    </div></ConfirmDialogProvider>);
    const header = screen.getByText('settings.cindyMake.title').closest<HTMLElement>('[role="button"]')!;
    const event = createEvent.contextMenu(header);
    fireEvent(header, event);
    expect(event.defaultPrevented).toBe(false);
    fireEvent.contextMenu(screen.getByText('Sidebar blank area'));
    expect(onSidebarContextMenu).toHaveBeenCalledTimes(2);

    fireEvent.contextMenu(screen.getByText('Project').closest('[data-project-header]')!);
    expect(await screen.findByRole('menu')).toBeTruthy();
    expect(onSidebarContextMenu).toHaveBeenCalledTimes(2);
  });
});

describe('Manual project sorting', () => {
  it('leaves the real project header draggable and persists a completed reorder', () => {
    const p = props(false);
    p.projects = ['First', 'Second'].map((name) => ({
      projectKey: 'local:/' + name, workingDir: '/' + name, displayName: name,
      scope: 'local', sessions: [], segments: 1, latestActivityAt: '2026-09-03T00:00:00Z',
      remoteHostId: null, deviceLinkDeviceId: null,
      deviceLinkDeviceName: null, deviceLinkConnectionStatus: null,
    }));
    p.allProjectKeysForOrder = p.projects.map((project) => project.projectKey);
    p.filter.projectOrder = 'custom';
    p.filter.manualProjectOrder = [...p.allProjectKeysForOrder];
    render(<ProjectsSection {...p} />);

    const header = screen.getByText('First').closest<HTMLElement>('[data-project-header]')!;
    const moved = header.closest<HTMLElement>('[data-sortable-id]')!;
    const list = moved.parentElement!;
    const sortable = Sortable.get(list)!;
    expect(sortable.option('disabled')).toBe(false);
    expect(header.matches(sortable.option('handle') as string)).toBe(true);
    expect(header.closest(sortable.option('filter') as string)).toBeNull();

    list.append(moved);
    act(() => {
      sortable.option('onEnd')!.call(sortable, Object.assign(new Event('end'), {
        item: moved, from: list, oldIndex: 0, newIndex: 1,
      }) as SortableEvent);
    });
    expect(p.filter.setManualProjectOrder).toHaveBeenCalledWith(
      ['local:/Second', 'local:/First'], p.allProjectKeysForOrder,
    );
  });
});

describe.each([false, true])('Dialogue groups with device grouping %s', (groupDevice) => {
  it.each(phases)('renders the collapsed group header lamp for remote %s', (phase) => {
    activity(phase);
    render(<ProjectsSection {...groupProps(groupDevice)} />);
    expect(Boolean(screen.queryByText('Remote device'))).toBe(groupDevice);
    const header = groupHeader();
    expectLamp(header, null);
    fireEvent.click(header);
    expectLamp(header, phase);
  });

  it.each(phases)('reveals the remote %s row beyond the group limit without Show all', (phase) => {
    activity(phase);
    render(<ProjectsSection {...groupProps(groupDevice)} />);
    expect(screen.getByTestId('row-first')).toBeTruthy();
    expect(screen.queryByTestId('row-idle')).toBeNull();
    expect(screen.queryByTestId('row-lit')).not.toBeNull();
    expect(screen.getByText('ccAgent.sidebar.showAllSessions')).toBeTruthy();
  });

  it('updates the rendered group on remote activity and shows its header lamp only while collapsed', () => {
    render(<ProjectsSection {...groupProps(groupDevice)} />);
    expect(screen.queryByTestId('row-lit')).toBeNull();
    const header = groupHeader();
    expect(header.querySelector('.session-status-breathing')).toBeNull();
    act(() => activity('running'));
    expect(screen.queryByTestId('row-lit')).not.toBeNull();
    expectLamp(header, null);
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.querySelector('.session-status-breathing')).not.toBeNull();
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expectLamp(header, null);
    expect(screen.queryByTestId('row-lit')).not.toBeNull();
    act(() => clearRemoteSessionActivity());
    expect(screen.queryByTestId('row-lit')).toBeNull();
    expect(header.querySelector('.session-status-breathing')).toBeNull();
  });
});

function StartingSidebar(p: ProjectsSectionProps) {
  const starting = useStartingSessionIds(p.runningSessionIds);
  return <ProjectsSection {...p} runningSessionIds={new Set([...p.runningSessionIds, ...starting])} />;
}
function groupHeader(root: HTMLElement = document.body) {
  return within(root).getByText('ccAgent.sidebar.dialogues').closest<HTMLElement>('[role="button"]')!;
}
function deviceHeader(name: string) { return screen.getByText(name).closest('button')!; }
function expectLamp(header: Element, phase: typeof phases[number] | null) {
  const runningIndicator = '[data-sidebar-right-status="running"], .session-status-breathing';
  expect(Boolean(header.querySelector(runningIndicator))).toBe(phase === 'running');
  for (const tone of ['awaiting', 'error', 'done']) {
    const expected = phase === 'needs-interaction' ? 'awaiting' : phase === 'completed' ? 'done' : phase;
    expect(Boolean(header.querySelector(`[data-sidebar-right-status="${tone}"]`))).toBe(tone === expected);
  }
}

describe.each([false, true])('Dialogue group starting lifecycle, device grouping %s', (groupDevice) => {
  for (const first of ['running', 'needs-interaction'] as const) {
    it.each(['completed', 'error'] as const)(`${first} settles starting before %s without waiting for TTL`, (terminal) => {
      vi.useFakeTimers();
      const p = groupProps(groupDevice);
      remoteProjectsStore.pinSessionOrigin('remote', 'lit');
      markSessionStarting('lit');
      render(<StartingSidebar {...p} />);
      expectLamp(groupHeader(), null);
      fireEvent.click(groupHeader());
      expectLamp(groupHeader(), 'running');
      act(() => activity(first));
      expect.soft(getStartingSessionIds().has('lit')).toBe(false);
      act(() => activity(terminal));
      expectLamp(groupHeader(), terminal);
      if (groupDevice) expectLamp(deviceHeader('Remote device'), null);
      fireEvent.click(groupHeader());
      expectLamp(groupHeader(), null);
      expect(screen.getByTestId('row-lit')).toBeTruthy();
    });
  }

  it('settles when only the dialogues prop arrives after the remote activity', () => {
    vi.useFakeTimers();
    const p = groupProps(groupDevice);
    markSessionStarting('lit');
    activity('running');
    const view = render(<StartingSidebar {...p} dialogues={[]} />);
    expect(getStartingSessionIds().has('lit')).toBe(true);
    view.rerender(<StartingSidebar {...p} />);
    expect(getStartingSessionIds().has('lit')).toBe(false);
    fireEvent.click(groupHeader());
    act(() => activity('completed'));
    expectLamp(groupHeader(), 'completed');
  });

  it('settles when the remote turn-end time advances, without a running push or TTL', () => {
    vi.useFakeTimers();
    const p = groupProps(groupDevice);
    const withEnded = (endedAt: number) =>
      p.dialogues.map((s) => (s.id === 'lit' ? { ...s, lastTurnEndedAt: endedAt } : s));
    markSessionStarting('lit');
    const view = render(<StartingSidebar {...p} dialogues={withEnded(100)} />);
    expect(getStartingSessionIds().has('lit')).toBe(true);
    view.rerender(<StartingSidebar {...p} dialogues={withEnded(100)} />);
    expect(getStartingSessionIds().has('lit')).toBe(true);
    view.rerender(<StartingSidebar {...p} dialogues={withEnded(200)} />);
    expect(getStartingSessionIds().has('lit')).toBe(false);
  });

  it('keeps the existing no-in-flight terminal fallback and local running settlement', () => {
    vi.useFakeTimers();
    const p = groupProps(groupDevice);
    markSessionStarting('lit');
    activity('completed');
    const view = render(<StartingSidebar {...p} />);
    expect(getStartingSessionIds().has('lit')).toBe(true);
    view.rerender(<StartingSidebar {...p} runningSessionIds={new Set(['lit'])} />);
    expect(getStartingSessionIds().has('lit')).toBe(false);
  });
});

function multiDeviceProps(): ProjectsSectionProps {
  const p = props(true);
  p.dialogues = [
    ...oldSessions(['a-first', 'a-2', 'a-3', 'a-4', 'a-5', 'a-idle'], { deviceLinkDeviceId: 'a' }),
    ...oldSessions(['b-first', 'b-2', 'b-3', 'b-4', 'b-5', 'b-idle', 'lit'], { deviceLinkDeviceId: 'b' }),
  ];
  p.remoteDeviceIndex = new Map([['a', { name: 'Device A', online: true }], ['b', { name: 'Device B', online: true }]]);
  return p;
}

describe('Dialogue groups across devices', () => {
  it('keeps awaiting visible in a collapsed project while its device is expanded', () => {
    const p = props(true);
    const session = remoteSessions()[2];
    const projectKey = 'device-link:remote:/demo';
    p.projects = [{
      projectKey, displayName: 'Demo project', workingDir: '/demo', scope: 'local',
      sessions: [session], remoteHostId: null, deviceLinkDeviceId: 'remote',
      deviceLinkDeviceName: 'Remote device', deviceLinkConnectionStatus: 'connected',
      segments: 1, latestActivityAt: session.updatedAt,
    }];
    p.collapsed = new Set([projectKey]);
    activity('needs-interaction');
    const view = render(<ProjectsSection {...p} />);
    const projectHeader = () => screen.getByText('Demo project').closest('[data-project-header]')!;
    expectLamp(deviceHeader('Remote device'), null);
    expectLamp(projectHeader(), 'needs-interaction');
    expect(screen.queryByTestId('row-lit')).toBeNull();
    fireEvent.click(deviceHeader('Remote device'));
    expectLamp(deviceHeader('Remote device'), 'needs-interaction');
    fireEvent.click(deviceHeader('Remote device'));
    expectLamp(deviceHeader('Remote device'), null);
    expectLamp(projectHeader(), 'needs-interaction');
    view.rerender(<ProjectsSection {...p} collapsed={new Set()} />);
    expectLamp(projectHeader(), null);
    expect(screen.getByTestId('row-lit')).toBeTruthy();
  });

  it('reveals a folded device section for a locate request and its task', () => {
    vi.useFakeTimers();
    const p = props(true);
    const session = remoteSessions()[2];
    const projectKey = 'device-link:remote:/demo';
    p.projects = [{
      projectKey, displayName: 'Demo project', workingDir: '/demo', scope: 'local',
      sessions: [session], remoteHostId: null, deviceLinkDeviceId: 'remote',
      deviceLinkDeviceName: 'Remote device', deviceLinkConnectionStatus: 'connected',
      segments: 1, latestActivityAt: session.updatedAt,
    }];
    render(<ProjectsSection {...p} />);
    const projectNode = () => document.querySelector(`[data-project-workingdir="${projectKey}"]`);
    const sectionGrid = () => deviceHeader('Remote device').nextElementSibling!;
    const fold = () => {
      fireEvent.click(deviceHeader('Remote device'));
      act(() => { vi.runAllTimers(); });
      expect(projectNode()).toBeNull();
    };
    try {
      fold();
      act(() => requestProjectFocus(projectKey));
      expect(deviceHeader('Remote device').getAttribute('aria-expanded')).toBe('true');
      expect(projectNode()).toBeTruthy();
      expect(sectionGrid().classList.contains('duration-0')).toBe(true);
      expect(localStorage.getItem('cc-agent.sidebar.deviceGroupCollapsed')).toBe('[]');

      fold();
      expect(sectionGrid().classList.contains('duration-0')).toBe(false);
      expect(deviceHeader('Remote device').getAttribute('aria-expanded')).toBe('false');

      act(() => requestProjectFocus(projectKey, { sessionId: session.id }));
      expect(deviceHeader('Remote device').getAttribute('aria-expanded')).toBe('true');
      expect(projectNode()).toBeTruthy();
    } finally {
      act(() => consumePendingProjectFocus());
    }
  });

  it.each(phases)('keeps %s lamps and exempt rows on the owning device', (phase) => {
    const p = multiDeviceProps();
    render(<ProjectsSection {...p} />);
    act(() => applyRemoteSessionActivity('b', { sessionId: 'lit', phase, attention: true, compactDetail: '' }));
    expectLamp(deviceHeader('Device A'), null);
    const a = deviceHeader('Device A').parentElement!;
    const b = deviceHeader('Device B').parentElement!;
    expectLamp(deviceHeader('Device B'), null);
    expectLamp(groupHeader(a), null);
    expectLamp(groupHeader(b), null);
    fireEvent.click(groupHeader(b));
    expectLamp(groupHeader(b), phase);
    fireEvent.click(groupHeader(b));
    expectLamp(groupHeader(b), null);
    expect(within(a).queryByTestId('row-lit')).toBeNull();
    expect(within(b).getByTestId('row-lit')).toBeTruthy();
    expect(screen.getAllByText('ccAgent.sidebar.dialogues')).toHaveLength(2);
    expect(within(a).getAllByTestId(/^row-/)).toHaveLength(5);
    expect(within(b).getAllByTestId(/^row-/)).toHaveLength(6);
    fireEvent.click(within(b).getByTestId('row-lit'));
    expect(p.onSessionClick).toHaveBeenCalledWith('lit');
    fireEvent.click(deviceHeader('Device B'));
    expect(deviceHeader('Device B').getAttribute('aria-expanded')).toBe('false');
    expectLamp(deviceHeader('Device B'), phase);
    fireEvent.click(deviceHeader('Device B'));
    expect(deviceHeader('Device B').getAttribute('aria-expanded')).toBe('true');
    expectLamp(deviceHeader('Device B'), null);
  });

  it('keeps show-all state per device and stable across task reorder', () => {
    const p = multiDeviceProps();
    const view = render(<ProjectsSection {...p} />);
    const a = deviceHeader('Device A').parentElement!;
    const b = deviceHeader('Device B').parentElement!;
    fireEvent.click(within(b).getByText('ccAgent.sidebar.showAllSessions'));
    expect(within(b).getAllByTestId(/^row-/)).toHaveLength(7);
    expect(within(a).getAllByTestId(/^row-/)).toHaveLength(5);
    const bHeader = groupHeader(b);
    view.rerender(<ProjectsSection {...p} dialogues={[...p.dialogues].reverse()} />);
    expect(groupHeader(b)).toBe(bHeader);
    expect(within(b).getAllByTestId(/^row-/)).toHaveLength(7);
    expect(within(a).getAllByTestId(/^row-/)).toHaveLength(5);
  });

  it('folds dialogue groups independently per device and includes them in fold-all', () => {
    vi.useFakeTimers();
    render(<ProjectsSection {...multiDeviceProps()} />);
    const a = deviceHeader('Device A').parentElement!;
    const b = deviceHeader('Device B').parentElement!;
    fireEvent.click(groupHeader(a));
    expect(groupHeader(a).getAttribute('aria-expanded')).toBe('false');
    expect(groupHeader(b).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByText('ccAgent.sidebar.foldAll.collapseProjects'));
    expect(groupHeader(b).getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByText('ccAgent.sidebar.foldAll.collapseDevices'));
    expect(deviceHeader('Device A').getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByText('ccAgent.sidebar.foldAll.expandAll'));
    expect(groupHeader(a).getAttribute('aria-expanded')).toBe('true');
    expect(groupHeader(b).getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps one dialogue group with every task when device grouping is off', () => {
    const p = multiDeviceProps();
    p.filter.groupDevice = false;
    render(<ProjectsSection {...p} />);
    expect(screen.getAllByText('ccAgent.sidebar.dialogues')).toHaveLength(1);
    expect(screen.queryByText('Device A')).toBeNull();
    fireEvent.click(screen.getByText('ccAgent.sidebar.showAllSessions'));
    expect(screen.getAllByTestId(/^row-/)).toHaveLength(p.dialogues.length);
  });
});

it('switches between project navigation and inbox while retaining access to processed tasks', () => {
  const p = props(false);
  const task = { ...remoteSessions()[0], _count: { messages: 1 }, workingDir: '/inbox-layout', workspaceKind: 'project' as const };
  p.projects = groupSessions([task]).projects;
  p.allKnownProjects = p.projects;
  p.collapsed = new Set(p.projects.map(project => project.projectKey));
  p.inboxSessions = [task, { ...task, id: 'processed', title: 'Processed task', status: 'archived' }];
  render(<ProjectsSection {...p} />);
  const project = screen.getByText(p.projects[0].displayName).closest('[data-project-header]')!;
  expect(project).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^ccAgent.sidebar.inbox.inbox/ })).toBeNull();
  act(() => {
    localStorage.setItem('sidebar.taskListMode', 'inbox');
    window.dispatchEvent(new StorageEvent('storage', { key: 'sidebar.taskListMode' }));
  });
  expect(screen.getByRole('button', { name: /^ccAgent.sidebar.inbox.inbox/ })).toBeTruthy();
  expect(document.querySelector('[data-project-header]')).toBeNull();
  expect(screen.getByTestId(`row-${task.id}`)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /^ccAgent.sidebar.inbox.archived/ }));
  expect(screen.getByTestId('row-processed')).toBeTruthy();
});
