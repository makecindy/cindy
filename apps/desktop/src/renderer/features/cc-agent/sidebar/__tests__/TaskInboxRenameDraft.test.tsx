// @vitest-environment jsdom

import { StrictMode, createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.count === undefined ? key : `${key}${String(options.count)}`,
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'rename-test', isAuthenticated: true, dataOwnerGeneration: 1 }),
}));

vi.mock('@/contexts/PrRefsContext', () => {
  const EMPTY: unknown[] = [];
  const ACTIONS = { registerPrConsumer: vi.fn(() => () => undefined) };
  return {
    usePrRefsForSession: () => EMPTY,
    useLocalPrAuthAlerts: () => ({}),
    usePrStatuses: () => ({ statuses: new Map(), fetchStatusesForSession: vi.fn() }),
    usePrActions: () => ACTIONS,
  };
});

vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/features/cc-agent/GithubAccountCard', () => ({ GithubAccountCard: () => null }));
vi.mock('@/lib/worktreeRemovalWarning', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/worktreeRemovalWarning')>(),
  prefetchDirtyWorktreeForRemoval: vi.fn(),
}));

vi.mock('../SectionCollapse', () => ({
  SectionCollapse: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}));

const scheduleMocks = vi.hoisted(() => ({
  following: new Set<Session>(),
  schedulesBySession: new Map<string, readonly unknown[]>(),
}));
vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({
  useActiveFollowUpSessions: () => scheduleMocks.following,
  useSessionBoundSchedules: (sessionId: string) => scheduleMocks.schedulesBySession.get(sessionId) ?? [],
  scheduleFocusPath: (scheduleId: string) => `/cc-agent/scheduled?focus=${encodeURIComponent(scheduleId)}`,
}));
vi.mock('@/features/scheduler/lib/scheduleSidebarIndexRuns', () => ({
  loadScheduleSidebarIndexRuns: async () => [],
  findLatestSidebarIndexRunForSession: () => undefined,
}));

vi.mock('@/components/sidebar/WorktreeBadge', () => ({ WorktreeBadge: () => null }));
vi.mock('@/contexts/WorktreeContext', () => {
  const reportLiveness = vi.fn();
  const refreshObserved = vi.fn();
  return {
    useWorktreeForSession: () => null,
    useReportWorktreeLiveness: () => reportLiveness,
    useObservedWorktreeForSession: () => null,
    useRefreshObservedWorktree: () => refreshObserved,
  };
});

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/lib/makerChatStore', () => {
  const statuses = new Map();
  return {
    makerChatStore: {
      ensureInitialMessages: vi.fn(),
      getRunningSnapshot: () => statuses,
      subscribeAll: () => () => {},
      hasQueuedInput: () => false,
      hasPendingIssueConfirm: () => false,
    },
  };
});

vi.mock('@/hooks/useComposerDraftPresence', () => ({ useComposerDraftPresence: () => false }));
vi.mock('@/hooks/useSessionPausedQueue', () => ({ useSessionPausedQueue: () => false }));

import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { TaskInbox } from '../TaskInbox';
import { clearInboxWorkingRows, getInboxWorkingRow } from '../inboxWorkingRegistry';
import { toast } from '@/lib/toast';

const EMPTY = new Set<string>();

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    title: `Title ${id}`,
    status: 'active',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    userSendAt: '2026-07-01T00:00:00.000Z',
    pinnedAt: null,
    sdkSessionId: null,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    workspaceKind: 'project',
    workingDir: 'E:/repo',
    _count: { messages: 3 },
    ...overrides,
  } as unknown as Session;
}

function inboxProps(
  sessions: readonly Session[],
  overrides: Partial<Parameters<typeof TaskInbox>[0]> = {},
): Parameters<typeof TaskInbox>[0] {
  return {
    sessions,
    priorityContext: { runningSessionIds: EMPTY, attentionSessionIds: EMPTY },
    runningSessionIds: EMPTY,
    attachedSessionIds: EMPTY,
    notifications: EMPTY,
    onSessionClick: vi.fn(),
    onAction: vi.fn(),
    onRename: vi.fn(),
    onTogglePin: vi.fn(),
    onScheduleAction: vi.fn(),
    ...overrides,
  };
}

function withRunning(
  props: Parameters<typeof TaskInbox>[0],
  ids: readonly string[],
): Parameters<typeof TaskInbox>[0] {
  const running = new Set(ids);
  return {
    ...props,
    priorityContext: { ...props.priorityContext, runningSessionIds: running },
    runningSessionIds: running,
  };
}

function section(container: HTMLElement, name: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[data-task-inbox-section="${name}"]`);
  if (!el) throw new Error(`missing section ${name}`);
  return el;
}

function rowEl(container: HTMLElement, rowKey: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-sidebar-session-key="${rowKey}"]`);
}

function inputIn(row: HTMLElement): HTMLInputElement {
  const input = row.querySelector<HTMLInputElement>('input');
  if (!input) throw new Error('rename input missing');
  return input;
}

function sectionCount(container: HTMLElement, name: string): string | null {
  return section(container, name).querySelector('button[aria-expanded] span.ml-auto')?.textContent ?? null;
}

function startRename(row: HTMLElement, entry: 'double-click' | 'menu'): void {
  if (entry === 'double-click') {
    fireEvent.doubleClick(row);
    return;
  }
  fireEvent.contextMenu(row, { clientX: 12, clientY: 18 });
  const menu = screen.getByRole('menu');
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' }));
}

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
  scheduleMocks.following.clear();
  scheduleMocks.schedulesBySession.clear();
  clearRemoteSessionActivity();
  remoteProjectsStore.clear();
  clearInboxWorkingRows({});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TaskInbox rename draft across grouping', () => {
  it('keeps a running task rename draft when it settles into Pending', () => {
    const task = makeSession('task', { title: 'Original title' });
    const onRename = vi.fn(async () => true);
    const base = inboxProps([task], { onRename });
    const view = render(createElement(TaskInbox, withRunning(base, ['task'])));

    let row = rowEl(view.container, ':task')!;
    expect(section(view.container, 'working').contains(row)).toBe(true);
    const workingHeader = section(view.container, 'working').querySelector('button[aria-expanded]');

    fireEvent.doubleClick(row);
    const input = inputIn(row);
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'Draft title' } });
    input.setSelectionRange(2, 7);

    view.rerender(createElement(TaskInbox, base));

    row = rowEl(view.container, ':task')!;
    expect(section(view.container, 'working').contains(row)).toBe(true);
    expect(section(view.container, 'working').querySelector('button[aria-expanded]')).toBe(workingHeader);
    expect(row.contains(input)).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Draft title');
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7]);
    expect(sectionCount(view.container, 'inbox')).toBe('1');
    expect(sectionCount(view.container, 'working')).toBe('0');
    expect(getInboxWorkingRow(':task')).toBe(false);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('task', 'Draft title');
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':task')!)).toBe(true);
    expect(rowEl(view.container, ':task')!.querySelector('input')).toBeNull();
  });

  it('releases the held draft after Enter commits once while the rename handler is slow', () => {
    const task = makeSession('task', { title: 'Original title' });
    let finishRename!: (value: boolean) => void;
    const onRename = vi.fn(
      () => new Promise<boolean>((resolve) => { finishRename = resolve; }),
    );
    const base = inboxProps([task], { onRename });
    const view = render(createElement(TaskInbox, withRunning(base, ['task'])));

    fireEvent.doubleClick(rowEl(view.container, ':task')!);
    const input = inputIn(rowEl(view.container, ':task')!);
    fireEvent.change(input, { target: { value: 'Draft title' } });

    view.rerender(createElement(TaskInbox, base));
    expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(true);

    act(() => {
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.blur(input, { relatedTarget: document.body });
    });

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('task', 'Draft title');
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':task')!)).toBe(true);
    expect(rowEl(view.container, ':task')!.querySelector('input')).toBeNull();

    act(() => finishRename(false));
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(sectionCount(view.container, 'inbox')).toBe('1');
  });

  it('commits the held draft once on blur when the rename handler fails', () => {
    const task = makeSession('task', { title: 'Original title' });
    const onRename = vi.fn(async () => false);
    const base = inboxProps([task], { onRename });
    const view = render(createElement(TaskInbox, withRunning(base, ['task'])));

    fireEvent.doubleClick(rowEl(view.container, ':task')!);
    const input = inputIn(rowEl(view.container, ':task')!);
    fireEvent.change(input, { target: { value: 'Draft title' } });
    view.rerender(createElement(TaskInbox, base));

    fireEvent.blur(input, { relatedTarget: document.body });

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('task', 'Draft title');
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':task')!)).toBe(true);
    expect(rowEl(view.container, ':task')!.querySelector('input')).toBeNull();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('releases on cancel and renders the live title, section and actions', () => {
    const task = makeSession('task', { title: 'Original title' });
    const onRename = vi.fn(async () => true);
    const base = inboxProps([task], { onRename });
    const view = render(createElement(TaskInbox, withRunning(base, ['task'])));

    fireEvent.doubleClick(rowEl(view.container, ':task')!);
    const input = inputIn(rowEl(view.container, ':task')!);
    fireEvent.change(input, { target: { value: 'Draft title' } });
    view.rerender(createElement(TaskInbox, inboxProps([{ ...task, title: 'Live title' }])));

    expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(true);
    expect(input.value).toBe('Draft title');

    fireEvent.keyDown(input, { key: 'Escape' });

    const row = rowEl(view.container, ':task')!;
    expect(row.querySelector('input')).toBeNull();
    expect(section(view.container, 'inbox').contains(row)).toBe(true);
    expect(row.textContent).toContain('Live title');
    expect(within(row).getByRole('button', { name: 'ccAgent.sidebar.inbox.complete' })).toBeTruthy();
    expect(onRename).not.toHaveBeenCalled();
  });

  it('keeps the held draft and releases once under StrictMode', () => {
    const task = makeSession('task', { title: 'Original title' });
    const onRename = vi.fn(async () => true);
    const base = inboxProps([task], { onRename });
    const view = render(createElement(StrictMode, null, createElement(TaskInbox, withRunning(base, ['task']))));

    fireEvent.doubleClick(rowEl(view.container, ':task')!);
    const input = inputIn(rowEl(view.container, ':task')!);
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'Draft title' } });
    view.rerender(createElement(StrictMode, null, createElement(TaskInbox, base)));

    expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(true);
    expect(inputIn(rowEl(view.container, ':task')!).value).toBe('Draft title');
    expect(onRename).not.toHaveBeenCalled();

    fireEvent.keyDown(inputIn(rowEl(view.container, ':task')!), { key: 'Escape' });
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':task')!)).toBe(true);
    expect(onRename).not.toHaveBeenCalled();
  });

  it('tracks rename drafts independently by task key when another task starts editing', () => {
    const first = makeSession('first', { title: 'First task' });
    const second = makeSession('second', { title: 'Second task' });
    const onRename = vi.fn(async () => true);
    const base = inboxProps([first, second], { onRename });
    const view = render(createElement(TaskInbox, withRunning(base, ['first', 'second'])));

    fireEvent.doubleClick(rowEl(view.container, ':first')!);
    const firstInput = inputIn(rowEl(view.container, ':first')!);
    fireEvent.change(firstInput, { target: { value: 'First draft' } });

    fireEvent.doubleClick(rowEl(view.container, ':second')!);
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('first', 'First draft');
    expect(rowEl(view.container, ':first')!.querySelector('input')).toBeNull();
    const secondInput = inputIn(rowEl(view.container, ':second')!);
    fireEvent.change(secondInput, { target: { value: 'Second draft' } });

    view.rerender(createElement(TaskInbox, base));
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':first')!)).toBe(true);
    expect(section(view.container, 'working').contains(rowEl(view.container, ':second')!)).toBe(true);
    expect(inputIn(rowEl(view.container, ':second')!).value).toBe('Second draft');
    expect(sectionCount(view.container, 'inbox')).toBe('2');
    expect(sectionCount(view.container, 'working')).toBe('0');

    fireEvent.keyDown(secondInput, { key: 'Escape' });
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':second')!)).toBe(true);
    expect(section(view.container, 'working').querySelector('[data-sidebar-session-key]')).toBeNull();
  });

  it('moves a same-id task from another device normally while only one device is being renamed', () => {
    const studio = makeSession('same', { deviceLinkDeviceId: 'studio' });
    const other = makeSession('same', { deviceLinkDeviceId: 'other' });
    act(() => {
      applyRemoteSessionActivity('studio', { sessionId: 'same', phase: 'running' });
      applyRemoteSessionActivity('other', { sessionId: 'same', phase: 'running' });
    });
    const view = render(createElement(TaskInbox, inboxProps([studio, other])));

    fireEvent.doubleClick(rowEl(view.container, 'studio:same')!);
    const input = inputIn(rowEl(view.container, 'studio:same')!);
    fireEvent.change(input, { target: { value: 'Studio draft' } });

    act(() => {
      applyRemoteSessionActivity('studio', { sessionId: 'same', phase: 'completed', attention: true });
      applyRemoteSessionActivity('other', { sessionId: 'same', phase: 'completed', attention: true });
    });

    expect(section(view.container, 'working').contains(rowEl(view.container, 'studio:same')!)).toBe(true);
    expect(section(view.container, 'inbox').contains(rowEl(view.container, 'other:same')!)).toBe(true);
    expect(input.value).toBe('Studio draft');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(section(view.container, 'inbox').contains(rowEl(view.container, 'studio:same')!)).toBe(true);
  });

  it.each([
    ['text', 'double-click'],
    ['text', 'menu'],
    ['list', 'double-click'],
    ['list', 'menu'],
  ] as const)('keeps the draft for %s rows started from %s', (sessionVariant, entry) => {
    const task = makeSession('task', { title: 'Original title' });
    const base = inboxProps([task], { sessionVariant });
    const view = render(createElement(TaskInbox, withRunning(base, ['task'])));

    startRename(rowEl(view.container, ':task')!, entry);
    const input = inputIn(rowEl(view.container, ':task')!);
    fireEvent.change(input, { target: { value: 'Draft title' } });

    view.rerender(createElement(TaskInbox, base));

    expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(true);
    expect(inputIn(rowEl(view.container, ':task')!).value).toBe('Draft title');

    fireEvent.keyDown(inputIn(rowEl(view.container, ':task')!), { key: 'Escape' });
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':task')!)).toBe(true);
  });

  it('keeps only the editing row in place while another task moves normally', () => {
    const editing = makeSession('editing', { title: 'Editing' });
    const moving = makeSession('moving', { title: 'Moving' });
    const base = inboxProps([editing, moving]);
    const view = render(createElement(TaskInbox, withRunning(base, ['editing', 'moving'])));

    fireEvent.doubleClick(rowEl(view.container, ':editing')!);
    const input = inputIn(rowEl(view.container, ':editing')!);
    fireEvent.change(input, { target: { value: 'Editing draft' } });

    view.rerender(createElement(TaskInbox, base));

    expect(section(view.container, 'working').contains(rowEl(view.container, ':editing')!)).toBe(true);
    expect(inputIn(rowEl(view.container, ':editing')!).value).toBe('Editing draft');
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':moving')!)).toBe(true);
    expect(sectionCount(view.container, 'inbox')).toBe('2');
    expect(sectionCount(view.container, 'working')).toBe('0');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':editing')!)).toBe(true);
  });

  it('moves groups normally when no row is being renamed', () => {
    const task = makeSession('task');
    const base = inboxProps([task]);
    const view = render(createElement(TaskInbox, withRunning(base, ['task'])));
    expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(true);
    view.rerender(createElement(TaskInbox, base));
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':task')!)).toBe(true);
    view.rerender(createElement(TaskInbox, withRunning(base, ['task'])));
    expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(true);
  });

  it.each(['deleted', 'archived', 'filtered'] as const)(
    'drops the held row without resurrecting it when the task is %s',
    (kind) => {
      const task = makeSession('task');
      const onRename = vi.fn(async () => true);
      const base = inboxProps([task], { onRename });
      const view = render(createElement(TaskInbox, withRunning(base, ['task'])));

      fireEvent.doubleClick(rowEl(view.container, ':task')!);
      const input = inputIn(rowEl(view.container, ':task')!);
      fireEvent.change(input, { target: { value: 'Draft title' } });
      view.rerender(createElement(TaskInbox, base));
      expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(true);

      if (kind === 'deleted') {
        view.rerender(createElement(TaskInbox, inboxProps([])));
        expect(rowEl(view.container, ':task')).toBeNull();
        expect(view.container.querySelector('input')).toBeNull();
        view.rerender(createElement(TaskInbox, base));
        expect(section(view.container, 'inbox').contains(rowEl(view.container, ':task')!)).toBe(true);
      } else if (kind === 'archived') {
        view.rerender(createElement(TaskInbox, inboxProps([{ ...task, status: 'archived' }])));
        expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(false);
        expect(section(view.container, 'archived').contains(rowEl(view.container, ':task')!)).toBe(true);
        expect(sectionCount(view.container, 'working')).toBe('0');
      } else {
        view.rerender(createElement(TaskInbox, inboxProps([{
          ...task,
          pinnedAt: '2026-07-02T00:00:00.000Z',
        }])));
        expect(rowEl(view.container, ':task')).toBeNull();
        expect(view.container.querySelector('input')).toBeNull();
        view.rerender(createElement(TaskInbox, base));
        expect(section(view.container, 'inbox').contains(rowEl(view.container, ':task')!)).toBe(true);
      }
      expect(rowEl(view.container, ':task')?.querySelector('input')).toBeNull();
      expect(onRename).not.toHaveBeenCalled();
    },
  );

  it('releases the held row when TaskInbox unmounts before a fresh mount', () => {
    const task = makeSession('task');
    const onRename = vi.fn(async () => true);
    const base = inboxProps([task], { onRename });
    const view = render(createElement(TaskInbox, withRunning(base, ['task'])));

    fireEvent.doubleClick(rowEl(view.container, ':task')!);
    const input = inputIn(rowEl(view.container, ':task')!);
    fireEvent.change(input, { target: { value: 'Draft title' } });
    view.rerender(createElement(TaskInbox, base));
    expect(section(view.container, 'working').contains(rowEl(view.container, ':task')!)).toBe(true);

    view.unmount();
    const fresh = render(createElement(TaskInbox, base));
    expect(section(fresh.container, 'inbox').contains(rowEl(fresh.container, ':task')!)).toBe(true);
    expect(fresh.container.querySelector('input')).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
  });

  it('does not conflict with the hover freeze over a Done button', () => {
    const editing = makeSession('editing');
    const done = makeSession('done');
    const base = inboxProps([editing, done]);
    const view = render(createElement(TaskInbox, withRunning(base, ['editing'])));

    fireEvent.doubleClick(rowEl(view.container, ':editing')!);
    const input = inputIn(rowEl(view.container, ':editing')!);
    fireEvent.change(input, { target: { value: 'Editing draft' } });

    const doneButton = view.container.querySelector('[data-inbox-complete="true"]') as HTMLButtonElement;
    expect(doneButton).toBeTruthy();
    fireEvent.mouseOver(doneButton);

    view.rerender(createElement(TaskInbox, base));
    expect(section(view.container, 'working').contains(rowEl(view.container, ':editing')!)).toBe(true);
    expect(inputIn(rowEl(view.container, ':editing')!).value).toBe('Editing draft');
    expect(sectionCount(view.container, 'inbox')).toBe('2');
    expect(sectionCount(view.container, 'working')).toBe('0');

    fireEvent.mouseOut(doneButton, { relatedTarget: doneButton.parentElement });
    expect(section(view.container, 'working').contains(rowEl(view.container, ':editing')!)).toBe(true);
    expect(inputIn(rowEl(view.container, ':editing')!).value).toBe('Editing draft');

    fireEvent.keyDown(inputIn(rowEl(view.container, ':editing')!), { key: 'Escape' });
    expect(section(view.container, 'inbox').contains(rowEl(view.container, ':editing')!)).toBe(true);
  });
});
