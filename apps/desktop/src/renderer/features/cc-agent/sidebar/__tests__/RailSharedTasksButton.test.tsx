// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { sharedTaskHostPeer, type SharedTaskOwnedItem } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SharedTasksSection } from '@/features/device-link/SharedTasksSection';
import { OwnedSharedTasksContext } from '@/features/device-link/ownedSharedTasks';
import type { Session } from '@/lib/ccAgent.types';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useRestoredAwaitingQuestions } from '@/lib/restoredAwaitingQuestions';
import { RailSharedTasksButton } from '../RailSharedTasksButton';
import { RAIL_PANEL_CLOSE_GRACE_MS, railPanelStore } from '../railPanelStore';

const state = vi.hoisted(() => ({
  remote: [] as unknown[], authenticated: true, mode: 'text', restored: [] as string[]
}));
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, args?: { count?: number }) => key + (args?.count === undefined ? '' : `:${args.count}`) }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'guest', isAuthenticated: state.authenticated }),
}));
vi.mock('@/hooks/useSidebarCardMode', () => ({ useSidebarMainViewMode: () => ({ mode: state.mode }) }));
vi.mock('@/features/device-link/remoteProjectsStore', async (original) => ({
  ...await original<typeof import('@/features/device-link/remoteProjectsStore')>(),
  useRemoteProjectSessions: () => state.remote,
}));
vi.mock('../../hooks/useSessionDisplayRunningState', () => ({
  useSessionDisplayRunningState: (_sessions: unknown, running: ReadonlySet<string>) => ({ displayRunningSessionIds: running }),
}));
vi.mock('../SessionItem', () => ({
  SessionItem: ({ session, onClick, sharedTaskRole }: { session: Session; onClick(id: string): void; sharedTaskRole: string }) => (
    <button data-testid="compact-row" data-role={sharedTaskRole} onClick={() => onClick(session.id)}>{session.title}</button>
  ),
}));
vi.mock('../SessionCard', () => ({
  SessionCard: ({ session }: { session: Session }) => <div data-testid="list-row">{session.title}</div>,
}));
vi.mock('@/features/device-link/JoinSharedTaskDialog', () => ({
  JoinSharedTaskDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" /> : null),
}));

const hosted = { id: 'hosted', title: 'Hosted here', updatedAt: '2026-12-29T08:00:00.000Z' } as Session;
const joined = {
  id: 'joined', title: 'Joined task', updatedAt: '2026-12-29T09:00:00.000Z',
  deviceLinkDeviceId: sharedTaskHostPeer('share-2', 'friend-desktop'),
} as Session;
const share: SharedTaskOwnedItem = {
  sharedTaskId: 'share-1', sessionId: 'hosted', ownerAccountId: 'guest', hostDeviceId: 'this-computer', local: true, title: 'Hosted here',
} as SharedTaskOwnedItem;

interface Options {
  owned?: readonly SharedTaskOwnedItem[];
  activeSessionId?: string;
  running?: string[];
  attention?: [string, AttentionKind][];
  onSelect?: (id: string) => void;
}

function rail({ owned = [share], activeSessionId, running = [], attention = [], onSelect = () => {} }: Options = {}) {
  return (
    <OwnedSharedTasksContext.Provider value={owned}>
      <RailSharedTasksButton
        localSessions={[hosted]}
        runningSessionIds={new Set(running)}
        notifications={new Set(attention.map(([id]) => id))}
        attentionKinds={new Map(attention)}
        urgentSessionIds={new Set()}
      />
      <SharedTasksSection localSessions={[hosted]} activeSessionId={activeSessionId} onSelect={onSelect} />
    </OwnedSharedTasksContext.Provider>
  );
}

const icon = () => document.querySelector<HTMLButtonElement>('[data-rail-panel-trigger="sharedTasks"]');
const panel = () => document.querySelector<HTMLElement>('[data-rail-panel-level="1"]');
function openPanel(): HTMLElement {
  fireEvent.mouseEnter(icon()!);
  return panel()!;
}

beforeEach(() => {
  Object.assign(state, { remote: [joined], authenticated: true, mode: 'text' });
});
afterEach(() => {
  cleanup();
  railPanelStore.closeAll();
  vi.useRealTimers();
});

it('shows the icon only while signed in with at least one shared task', () => {
  state.remote = [{ id: 'own-device', title: 'Own device task', deviceLinkDeviceId: 'my-laptop' }];
  const view = render(rail({ owned: [] }));
  expect(icon()).toBeNull();

  view.rerender(rail());
  expect(icon()?.getAttribute('aria-label')).toBe('sharedTask.title');

  state.authenticated = false;
  view.rerender(rail());
  expect(icon()).toBeNull();
});

it('lists hosted and joined tasks on hover and closes after the pointer leaves', () => {
  vi.useFakeTimers();
  render(rail());
  expect(panel()).toBeNull();

  const list = openPanel();
  expect(within(list).getAllByTestId('compact-row').map((row) => [row.dataset.role, row.textContent])).toEqual([
    ['joined', 'Joined task'],
    ['owned', 'Hosted here'],
  ]);
  expect(list.textContent).toContain('ccAgent.sidebar.railNavCount:2');
  expect(icon()?.getAttribute('aria-expanded')).toBe('true');

  fireEvent.mouseLeave(icon()!);
  act(() => vi.advanceTimersByTime(RAIL_PANEL_CLOSE_GRACE_MS));
  expect(panel()).toBeNull();
});

it('keeps compact rows in the panel when the expanded sidebar uses the list layout', () => {
  state.mode = 'list';
  render(rail());
  expect(screen.getAllByTestId('list-row')).toHaveLength(2);
  expect(within(openPanel()).getAllByTestId('compact-row')).toHaveLength(2);
});

it.each(['Joined task', 'Hosted here'])('opens %s and closes the panel', async (title) => {
  const onSelect = vi.fn();
  render(rail({ onSelect }));
  const row = within(openPanel()).getByText(title);
  await act(async () => { fireEvent.click(row); });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(title === 'Joined task' ? 'joined' : 'hosted');
  expect(panel()).toBeNull();
});

it('does not reopen the task that is already open', () => {
  const onSelect = vi.fn();
  render(rail({ onSelect, activeSessionId: 'joined' }));
  fireEvent.click(within(openPanel()).getByText('Joined task'));
  expect(onSelect).not.toHaveBeenCalled();
  expect(panel()).not.toBeNull();
});

it('opens a hosted task from another computer that has not been mirrored yet', async () => {
  const openLink = vi.fn(async () => {});
  Object.assign(window, { electronAPI: { deviceLink: { openLink } } });
  const onSelect = vi.fn();
  const elsewhere = { ...share, sharedTaskId: 'share-3', sessionId: 'elsewhere', hostDeviceId: 'office', local: false, title: 'On the office PC' };
  render(rail({ owned: [elsewhere], onSelect }));
  const row = within(openPanel()).getByRole('button', { name: 'On the office PC, sharedTask.roleHost' });
  await act(async () => { fireEvent.click(row); });
  expect(openLink).toHaveBeenCalledExactlyOnceWith('office');
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('elsewhere');
  expect(panel()).toBeNull();
});

it('starts joining another shared task from the panel', () => {
  render(rail());
  fireEvent.click(within(openPanel()).getByRole('button', { name: 'sharedTask.join' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(panel()).toBeNull();
});

it('closes the panel when the last shared task ends', () => {
  const view = render(rail());
  openPanel();
  state.remote = [];
  view.rerender(rail({ owned: [] }));
  expect(panel()).toBeNull();
  expect(railPanelStore.getSnapshot().openSection).toBeNull();
});

it('shows running and attention states on the icon', () => {
  const view = render(rail());
  expect(icon()!.querySelector('.session-status-breathing')).toBeNull();
  const idle = icon()!.childElementCount;

  view.rerender(rail({ running: ['hosted'] }));
  expect(icon()!.querySelector('.session-status-breathing')).not.toBeNull();
  expect(icon()!.childElementCount).toBe(idle);

  view.rerender(rail({ attention: [['hosted', 'awaiting']] }));
  expect(icon()!.childElementCount).toBe(idle + 1);

  view.rerender(rail({ running: ['ordinary'], attention: [['ordinary', 'error']] }));
  expect(icon()!.querySelector('.session-status-breathing')).toBeNull();
  expect(icon()!.childElementCount).toBe(idle);
});

it('shows the restored awaiting dot on the icon once the restored list finishes loading', async () => {
  const original = window.electronAPI;
  Object.assign(window, { electronAPI: { agentIsland: {
    listRestoredAwaitingQuestions: async () => state.restored,
  } } });
  const Subscriber = () => { useRestoredAwaitingQuestions(); return null; };
  try {
    render(<>{rail()}<Subscriber /></>);
    const idle = icon()!.childElementCount;
    state.restored = ['hosted'];
    await act(async () => { setDataOwnerGeneration('restored-owner'); });
    await waitFor(() => expect(icon()!.childElementCount).toBe(idle + 1));
  } finally {
    Object.assign(window, { electronAPI: original });
  }
});
