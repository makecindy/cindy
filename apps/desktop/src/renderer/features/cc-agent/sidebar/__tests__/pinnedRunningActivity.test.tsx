// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  getStartingSessionIds,
  markSessionStarting,
  resetSessionStartingStoreForTests,
  useStartingSessionIds,
} from '@/lib/sessionStartingStore';
import {
  PinnedSection,
  type PinnedSectionProps,
  type PinnedSidebarEntry,
} from '../sections/PinnedSection';
import { consumePendingProjectFocus, requestProjectFocus } from '@/state/pendingProjectFocus';

const view = vi.hoisted(() => ({ mode: 'text' }));
const renderedRowFlags = vi.hoisted(() => [] as Array<{ component: string; id: string; inboxMode?: boolean; hideInboxActions?: boolean }>);
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => false }));
vi.mock('@/hooks/useSidebarCardMode', () => ({
  useSidebarCardMode: () => ({ mode: view.mode, setMode: vi.fn() }),
}));
vi.mock('../SessionItem', () => ({
  SessionItem: ({ session, inboxMode, hideInboxActions }: { session: Session; inboxMode?: boolean; hideInboxActions?: boolean }) => {
    renderedRowFlags.push({ component: 'SessionItem', id: session.id, inboxMode, hideInboxActions });
    return <span>{session.id}</span>;
  },
}));
vi.mock('../SessionCard', () => ({
  SessionCard: ({ session, variant, inboxMode, hideInboxActions }: { session: Session; variant?: string; inboxMode?: boolean; hideInboxActions?: boolean }) => {
    renderedRowFlags.push({ component: `SessionCard:${variant}`, id: session.id, inboxMode, hideInboxActions });
    return <span>{session.id}</span>;
  },
}));
vi.mock('../CardMasonry', () => ({
  CardMasonry: ({ items, renderItem }: { items: PinnedSidebarEntry[]; renderItem: (item: PinnedSidebarEntry, index: number) => ReactNode }) => (
    <>{items.map((item, index) => <div key={item.id}>{renderItem(item, index)}</div>)}</>
  ),
}));
vi.mock('@/components/sidebar/SortableList', () => ({ SortableList: ({ items, renderItem }: { items: PinnedSidebarEntry[]; renderItem: (item: PinnedSidebarEntry, index: number) => ReactNode }) => <>{items.map((item, index) => <div key={item.id}>{renderItem(item, index)}</div>)}</> }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: () => null,
  DropdownMenuGroup: () => null,
  DropdownMenuItem: () => null,
  DropdownMenuLabel: () => null,
  DropdownMenuSeparator: () => null,
}));

const session = (id: string, deviceLinkDeviceId: string | null = null) =>
  ({ id, deviceLinkDeviceId }) as Session;
const entry = (s: Session): PinnedSidebarEntry => ({ kind: 'session', id: s.id, session: s });
type PublishLocal = (activities: { sessionId: string; phase: string; attention: boolean; compactDetail?: string }[]) => void;
let publishLocal: PublishLocal;
beforeAll(() => {
  vi.stubGlobal('electronAPI', {
    ...window.electronAPI,
    agentIsland: { onSessionActivity: (listener: PublishLocal) => { publishLocal = listener; } },
  });
});
afterAll(() => { vi.unstubAllGlobals(); });

const props = (entries: PinnedSidebarEntry[], running: string[] = []): PinnedSectionProps => ({
  sortBy: 'manual',
  onSortByChange: vi.fn(),
  entries,
  allKnownProjects: [],
  renderProject: () => null,
  runningSessionIds: new Set(running),
  attachedSessionIds: new Set(),
  notifications: new Set(),
  onSessionClick: vi.fn(),
  onAction: vi.fn(),
  onRename: vi.fn(),
  onTogglePin: vi.fn(),
  onReorder: vi.fn(),
});
afterEach(() => {
  cleanup();
  publishLocal?.([]);
  renderedRowFlags.length = 0;
  clearRemoteSessionActivity();
  resetSessionStartingStoreForTests();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  view.mode = 'text';
  localStorage.clear();
});

describe('pinned section remote starting settlement', () => {
  it.each(['session', 'project'] as const)(
    'settles remote optimistic starting for a collapsed pinned %s',
    (kind) => {
      const task = session('optimistic', 'device-a');
      remoteProjectsStore.pinSessionOrigin('device-a', task.id);
      const entries: PinnedSidebarEntry[] =
        kind === 'session'
          ? [entry(task)]
          : [
              {
                kind: 'project',
                id: 'remote-project',
                project: { sessions: [task] },
                displaySessions: [task],
              } as PinnedSidebarEntry,
            ];
      function StartingPinned() {
        const starting = useStartingSessionIds();
        return <PinnedSection {...props([...entries])} runningSessionIds={starting} />;
      }
      markSessionStarting(task.id);
      render(<StartingPinned />);
      fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' }));
      act(() => applyRemoteSessionActivity('device-b', { sessionId: task.id, phase: 'running' }));
      expect(getStartingSessionIds().has(task.id)).toBe(true);
      act(() => applyRemoteSessionActivity('device-a', { sessionId: task.id, phase: 'running' }));
      expect(getStartingSessionIds().has(task.id)).toBe(false);
      act(() =>
        applyRemoteSessionActivity('device-a', { sessionId: task.id, phase: 'needs-interaction' }),
      );
      act(() => markSessionStarting(task.id));
      expect(getStartingSessionIds().has(task.id)).toBe(true);
      act(() =>
        applyRemoteSessionActivity('device-b', { sessionId: 'unrelated', phase: 'running' }),
      );
      expect(getStartingSessionIds().has(task.id)).toBe(true);
      act(() => applyRemoteSessionActivity('device-a', { sessionId: task.id, phase: 'running' }));
      expect(getStartingSessionIds().has(task.id)).toBe(false);
      act(() =>
        applyRemoteSessionActivity('device-a', {
          sessionId: task.id,
          phase: 'completed',
          attention: true,
        }),
      );
      act(() => markSessionStarting(task.id));
      expect(getStartingSessionIds().has(task.id)).toBe(true);
      act(() =>
        applyRemoteSessionActivity('device-a', { sessionId: task.id, phase: 'needs-interaction' }),
      );
      expect(getStartingSessionIds().has(task.id)).toBe(false);
    },
  );
});

it('keeps collapsed pins up to date without redrawing them for local or remote progress text', () => {
  const entries = [entry(session('local')), entry(session('remote', 'A'))];
  render(<PinnedSection {...props(entries)} />);
  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' }));
  const local = { sessionId: 'local', phase: 'needs-interaction', attention: false };
  const remote = { sessionId: 'remote', phase: 'needs-interaction', attention: true };
  act(() => publishLocal([local]));
  act(() => applyRemoteSessionActivity('A', remote));
  expect(screen.getByText('local')).toBeTruthy();
  expect(screen.getByText('remote')).toBeTruthy();
  const renders = renderedRowFlags.length;
  act(() => publishLocal([{ ...local, compactDetail: 'updated' }]));
  act(() => applyRemoteSessionActivity('A', { ...remote, compactDetail: 'updated' }));
  expect(renderedRowFlags).toHaveLength(renders);
  act(() => publishLocal([{ ...local, phase: 'running' }]));
  expect(screen.queryByText('local')).toBeNull();
  expect(screen.getByText('remote')).toBeTruthy();
  act(() => applyRemoteSessionActivity('A', { ...remote, phase: 'running' }));
  expect(screen.queryByText('remote')).toBeNull();
});

it('keeps unread pins visible and reacts to remote feedback while collapsed', () => {
  const local = session('local');
  const remote = session('remote', 'device-a');
  const base = props([entry(local), entry(remote)]);
  const page = render(<PinnedSection {...base} notifications={new Set(['local'])} />);
  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' }));
  expect(screen.getByText('local')).toBeTruthy();
  expect(screen.queryByText('remote')).toBeNull();
  act(() => applyRemoteSessionActivity('device-a', { sessionId: 'remote', phase: 'needs-interaction' }));
  expect(screen.getByText('remote')).toBeTruthy();
  page.rerender(<PinnedSection {...base} />);
  expect(screen.queryByText('local')).toBeNull();
  expect(screen.getByText('remote')).toBeTruthy();
  act(() => clearRemoteSessionActivity());
  expect(screen.queryByText('remote')).toBeNull();
  const header = screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' });
  expect(header.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(header);
  expect(screen.getByText('local')).toBeTruthy();
});

it.each([
  ['session', null], ['session', 'device-a'],
  ['project', null], ['project', 'device-a'],
] as const)('keeps persisted interruptions in collapsed %s pins (device: %s)', (kind, deviceId) => {
  const interrupted = {
    ...session('interrupted', deviceId), status: 'active',
    activeTurnStartedAt: 1000, interruptedTurnStartedAt: 1000, lastTurnEndedAt: 900,
  } as Session;
  const entries = (task: Session): PinnedSidebarEntry[] => kind === 'session'
    ? [entry(task)]
    : [{ kind: 'project', id: 'project', project: { sessions: [task] }, displaySessions: [task] } as PinnedSidebarEntry];
  const page = render(<PinnedSection {...props(entries(interrupted))} />);
  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' }));
  expect(screen.getByText('interrupted')).toBeTruthy();
  page.rerender(<PinnedSection {...props(entries({ ...interrupted, lastTurnEndedAt: 1000 }))} />);
  expect(screen.queryByText('interrupted')).toBeNull();
});

it.each([
  ['text', 'SessionItem'],
  ['list', 'SessionCard:list'],
  ['card', 'SessionCard:card'],
] as const)('passes inbox display rules without inbox actions in %s mode', (mode, component) => {
  view.mode = mode;
  const pinnedTask = session('pin-1');
  const page = render(<PinnedSection {...props([entry(pinnedTask)])} inboxMode />);
  expect(renderedRowFlags.at(-1)).toEqual({
    component,
    id: 'pin-1',
    inboxMode: true,
    hideInboxActions: true,
  });
  page.rerender(<PinnedSection {...props([entry(pinnedTask)])} inboxMode={false} />);
  expect(renderedRowFlags.at(-1)).toEqual({
    component,
    id: 'pin-1',
    inboxMode: false,
    hideInboxActions: false,
  });
});

it('reveals a collapsed pinned section for a locate request', () => {
  vi.useFakeTimers();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin' } as unknown as Window['electronAPI'],
  });
  const task = session('pinned-task');
  const entries: PinnedSidebarEntry[] = [
    entry(task),
    { kind: 'project', id: 'project', project: { projectKey: 'local:/demo', sessions: [] }, displaySessions: [] } as unknown as PinnedSidebarEntry,
  ];
  render(
    <PinnedSection
      {...props(entries)}
      renderProject={(project) => <div data-project-workingdir={project.projectKey} />}
    />,
  );
  const toggle = () => screen.getByRole('button', { name: 'ccAgent.sidebar.pinned' });
  const collapse = () => {
    fireEvent.click(toggle());
    act(() => { vi.runAllTimers(); });
    expect(screen.queryByText('pinned-task')).toBeNull();
  };
  const sectionGrid = () => screen.getByText('pinned-task').closest('.grid')!;
  try {
    collapse();
    expect(localStorage.getItem('cc-agent.sidebar.pinnedSectionCollapsed')).toBe('true');
    act(() => requestProjectFocus('local:/elsewhere', { sessionId: 'pinned-task' }));
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(sectionGrid().classList.contains('duration-0')).toBe(true);
    expect(localStorage.getItem('cc-agent.sidebar.pinnedSectionCollapsed')).toBeNull();

    collapse();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');

    act(() => requestProjectFocus('local:/demo'));
    expect(document.querySelector('[data-project-workingdir="local:/demo"]')).toBeTruthy();
  } finally {
    act(() => consumePendingProjectFocus());
    vi.useRealTimers();
  }
});

it('reveals a collapsed pinned Windows UNC project from a link copied before its first task', () => {
  const original = 'device:win://server/share/Repo';
  const current = 'device:win://SERVER/SHARE/Repo';
  const task = { ...session('regular-task', 'win'), workspaceKind: 'project' } as Session;
  const project = {
    projectKey: current, displayName: 'Network Repo', workingDir: '//SERVER/SHARE/Repo',
    scope: 'remote', segments: 1, latestActivityAt: '', sessions: [task],
    remoteHostId: null, deviceLinkDeviceId: 'win', deviceLinkDeviceName: 'Windows',
    deviceLinkConnectionStatus: 'connected',
  } satisfies Extract<PinnedSidebarEntry, { kind: 'project' }>['project'];
  const projectEntry: PinnedSidebarEntry = {
    kind: 'project', id: 'project:' + current, project, displaySessions: [task],
  };
  localStorage.setItem('cc-agent.sidebar.pinnedSectionCollapsed', 'true');
  const page = render(<PinnedSection
    {...props([projectEntry])}
    renderProject={item => <span>{item.displayName}</span>}
    projectKeyScope={{
      localPlatform: 'linux',
      remotePlatforms: new Map([['win', { platform: 'win32' }]]),
    }}
  />);
  try {
    expect(screen.queryByText('Network Repo')).toBeNull();
    act(() => requestProjectFocus('device:other://server/share/Repo'));
    expect(screen.queryByText('Network Repo')).toBeNull();
    act(() => requestProjectFocus(original));
    expect(screen.getByText('Network Repo')).toBeTruthy();
  } finally {
    page.unmount();
    consumePendingProjectFocus();
  }
});

it('retains pinned remote automation tasks with unread schedule runs when collapsed', () => {
  const remoteAutoA = session('sched-task', 'dev-a');
  const remoteAutoB = session('sched-task', 'dev-b');
  remoteProjectsStore.setDeviceSessions('dev-a', 'Dev A', [remoteAutoA]);
  remoteProjectsStore.setDeviceSessions('dev-b', 'Dev B', [remoteAutoB]);
  const read = remoteProjectsStore.beginDeviceScheduleIndexRead('dev-a');
  read.commit(
    new Map([
      [
        'sched-task',
        {
          scheduleId: 'sched-1',
          scheduleName: 'Nightly',
          hasUnreadRun: true,
          unreadRunIds: ['run-1'],
          hasUnreadFailedRun: false,
          unreadFailedRunIds: [],
        },
      ],
    ]),
  );
  read.release();
  localStorage.setItem('cc-agent.sidebar.pinnedSectionCollapsed', 'true');
  const page = render(
    <PinnedSection
      {...props([
        { kind: 'session', id: 'dev-a:sched-task', session: remoteAutoA },
        { kind: 'session', id: 'dev-b:sched-task', session: remoteAutoB },
      ])}
    />,
  );
  try {
    expect(screen.getAllByText('sched-task')).toHaveLength(1);
  } finally {
    page.unmount();
    remoteProjectsStore.removeDevice('dev-a');
    remoteProjectsStore.removeDevice('dev-b');
    localStorage.removeItem('cc-agent.sidebar.pinnedSectionCollapsed');
  }
});
