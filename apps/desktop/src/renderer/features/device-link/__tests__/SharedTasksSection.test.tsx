import { sharedTaskHostPeer } from '@cindy/device-link';
// @vitest-environment jsdom
import { render, screen, fireEvent, createEvent, cleanup, waitFor, act } from '@testing-library/react';
import { useRef } from 'react';
import { _resetRemoteConnectionV2ForTests } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { mockSharingVaultState } from './sharedTaskRelay';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordOwnedShareClosures } from '../sharedTaskVisibility';
import { SharedTasksSection as TaskSection } from '../SharedTasksSection';
import { OwnedSharedTasksProvider } from '../OwnedSharedTasksProvider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { useSidebarScrollAnchor } from '@/features/cc-agent/sidebar/SidebarScrollAnchor';
function SharedTasksSection(props: React.ComponentProps<typeof TaskSection>) {
  return <OwnedSharedTasksProvider><TaskSection {...props} /></OwnedSharedTasksProvider>;
}

const state = vi.hoisted(() => ({
  sessions: [] as Session[],
  devices: null as DeviceLinkDeviceView[] | null,
  account: vi.fn(), openLink: vi.fn(), invoke: vi.fn(), getSession: vi.fn(), pin: vi.fn(), row: vi.fn(),
  mode: 'list' as 'list' | 'text',
}));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { findById: () => undefined } }));
vi.mock('@/lib/sessionService', () => ({ get: state.getSession }));
vi.mock('@/hooks/useSidebarCardMode', () => ({ useSidebarMainViewMode: () => ({ mode: state.mode }) }));
vi.mock('../useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => state.devices }));
vi.mock('@/features/cc-agent/sidebar/SessionCard', () => ({
  SessionCard: (props: { session: Session; onClick(id: string, modifiers?: unknown): void; scrollAnchorKey?: string }) => {
    state.row(props);
    return (
      <button
        data-testid="ordinary-list-row"
        data-scroll-key={props.scrollAnchorKey}
        onClick={(e) => props.onClick(props.session.id, { shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, button: e.button })}
      >
        {props.session.title}<span>{props.session.preview}</span>
      </button>
    );
  },
}));
vi.mock('@/features/cc-agent/sidebar/SessionItem', () => ({
  SessionItem: (props: { session: Session; onClick(id: string, modifiers?: unknown): void; scrollAnchorKey?: string }) => {
    state.row(props);
    return (
      <button
        data-testid="ordinary-text-row"
        data-scroll-key={props.scrollAnchorKey}
        onClick={(e) => props.onClick(props.session.id, { shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, button: e.button })}
      >
        {props.session.title}
      </button>
    );
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, args?: { count?: number }) => key + (args?.count === undefined ? '' : ':' + args.count) }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'guest', isAuthenticated: true }) }));
vi.mock('../JoinSharedTaskDialog', () => ({ JoinSharedTaskDialog: () => null }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('../remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => state.sessions, isRemoteDeviceMarkedDisconnected: () => false,
  remoteProjectsStore: { pinSessionOrigin: state.pin, getDeviceSessions: (deviceId: string) => state.sessions.filter(session => session.deviceLinkDeviceId === deviceId) },
}));
const guestTask = { id: 'joined-1', title: 'Joined task', deviceLinkDeviceId: sharedTaskHostPeer('share-1', 'desktop') } as Session;
beforeEach(() => {
  vi.clearAllMocks(); setDataOwnerGeneration('guest');
  state.mode = 'list';
  state.devices = null;
  state.sessions = [guestTask, { id: 'own-device-task', title: 'Own device task', deviceLinkDeviceId: 'my-computer' } as Session];
  state.account.mockResolvedValue([]);
  state.invoke.mockImplementation(async (_peer, _channel, [sessionId]) => ({ id: sessionId, source: 'desktop' }));
  state.getSession.mockImplementation(async sessionId => ({ id: sessionId, source: 'desktop' }));
  Object.assign(window, { electronAPI: { sharedTask: { account: state.account }, deviceLink: { openLink: state.openLink, invoke: state.invoke } } });
});
afterEach(() => { cleanup(); _resetRemoteConnectionV2ForTests(); vi.useRealTimers(); });
it.each(['cindy-make', 'cindy-make-merge'])('does not expose a cold legacy %s share or trust another device with the same ID', async source => {
  const item = { sharedTaskId: 'legacy-share', sessionId: 'legacy-task', ownerAccountId: 'guest', hostDeviceId: 'old-host', local: false, title: 'Hidden legacy title' };
  state.account.mockResolvedValue([item]);
  state.sessions = [{ id: item.sessionId, source: 'desktop', deviceLinkDeviceId: 'unrelated-host' } as Session];
  state.invoke.mockResolvedValue({ id: item.sessionId, source });
  render(<SharedTasksSection onSelect={vi.fn()} />);
  await waitFor(() => expect(state.invoke).toHaveBeenCalledWith(item.hostDeviceId, 'local-db:sessions:get', [item.sessionId]));
  await act(async () => {});
  expect(screen.queryByText(item.title)).toBeNull();
  expect(state.openLink).not.toHaveBeenCalled();
});
it('keeps an offline unknown owner share hidden until its ordinary source is confirmed', async () => {
  vi.useFakeTimers();
  try {
    const item = { sharedTaskId: 'offline-share', sessionId: 'offline-task', ownerAccountId: 'guest', hostDeviceId: 'offline-host', local: false, title: 'Recovered ordinary share' };
    state.account.mockResolvedValue([item]); state.sessions = [];
    state.invoke.mockRejectedValue(new Error('offline'));
    render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(state.invoke).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(item.title)).toBeNull();
    state.invoke.mockResolvedValue({ id: item.sessionId });
    await act(async () => { fireEvent(window, new Event('focus')); await Promise.resolve(); });
    expect(state.invoke).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByText(item.title)).toBeTruthy();
    expect(state.openLink).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
it('uses the ordinary list row with the joined session preview and live status props', async () => {
  const session = { ...guestTask, preview: 'Latest shared message', agentKind: 'codex' } as Session;
  state.sessions = [session];
  render(<SharedTasksSection onSelect={vi.fn()} runningSessionIds={new Set([session.id])} attachedSessionIds={new Set([session.id])} notifications={new Set([session.id])} />);
  await act(async () => {});
  expect(screen.getByTestId('ordinary-list-row').textContent).toContain(session.preview);
  expect(state.row).toHaveBeenLastCalledWith(expect.objectContaining({
    session, navigationOnly: true, sharedTaskRole: 'joined', variant: 'list', isRunning: true, isAttached: true, hasAttentionNotification: true,
  }));
  expect(screen.getByRole('button', { name: 'sharedTask.title' })).toBeTruthy();
});
it.each(['list', 'text'] as const)('keeps joined tasks in view when new activity reorders the %s sidebar', async (mode) => {
  function Sidebar() {
    const listRef = useRef<HTMLDivElement>(null);
    const tracker = useSidebarScrollAnchor(listRef, { disabled: false });
    return <div ref={listRef} data-testid="scroll-list"><SharedTasksSection scrollAnchor={tracker} onSelect={vi.fn()} /></div>;
  }
  state.mode = mode;
  state.sessions = Array.from({ length: 4 }, (_, index) => ({
    ...guestTask,
    id: `joined-${index}`,
    title: `Joined task ${index}`,
    userSendAt: `2026-09-22T0${4 - index}:00:00.000Z`,
  }));
  const page = render(<Sidebar />);
  const list = screen.getByTestId('scroll-list');
  const readingRow = await screen.findByText('Joined task 0');
  const rowHeight = 40;
  Object.defineProperties(list, {
    clientHeight: { value: 2 * rowHeight },
    scrollHeight: { value: 5 * rowHeight },
  });
  let now = 50_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  list.scrollTop = rowHeight;
  fireEvent.scroll(list);
  now += 150;
  const layout = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
    if (this === list) return new DOMRect(0, 0, 300, list.clientHeight);
    const index = Array.from(list.querySelectorAll('[data-scroll-key]')).indexOf(this);
    return index < 0 ? new DOMRect() : new DOMRect(0, index * rowHeight - list.scrollTop, 300, rowHeight);
  });
  try {
    expect(readingRow.getBoundingClientRect().top).toBe(0);
    state.sessions = state.sessions.map(session => session.id === 'joined-3'
      ? { ...session, userSendAt: '2026-09-22T05:00:00.000Z' }
      : session);
    page.rerender(<Sidebar />);

    expect(list.scrollTop).toBe(2 * rowHeight);
    expect(readingRow.getBoundingClientRect().top).toBe(0);
  } finally {
    layout.mockRestore();
    clock.mockRestore();
  }
});
it('uses the local session title and preview instead of device labels and follows the ordinary text mode', async () => {
  state.sessions = [];
  const session = { id: 'host-task', title: 'Current title', preview: 'Latest local message' } as Session;
  state.account.mockResolvedValue([{ sharedTaskId: 'owned-1', sessionId: session.id, local: true, title: 'Old title' }]);
  const onAction = vi.fn();
  const onRename = vi.fn();
  const onTogglePin = vi.fn();
  const { rerender } = render(<SharedTasksSection localSessions={[session]} onAction={onAction} onRename={onRename} onTogglePin={onTogglePin} onSelect={vi.fn()} />);
  expect(await screen.findByTestId('ordinary-list-row')).toBeTruthy();
  expect(screen.getByText(session.preview!)).toBeTruthy();
  expect(screen.queryByText('sharedTask.thisDevice')).toBeNull();
  expect(screen.queryByText('Old title')).toBeNull();
  state.mode = 'text';
  rerender(<SharedTasksSection localSessions={[session]} onAction={onAction} onRename={onRename} onTogglePin={onTogglePin} onSelect={vi.fn()} />);
  expect(screen.getByTestId('ordinary-text-row')).toBeTruthy();
  expect(screen.queryByTestId('ordinary-list-row')).toBeNull();
  expect(state.row).toHaveBeenLastCalledWith(expect.objectContaining({ navigationOnly: false, sharedTaskRole: 'owned' }));
  state.row.mock.lastCall?.[0].onAction(session.id, 'archive');
  expect(onAction).toHaveBeenCalledWith(session.id, 'archive', 'owned-1');
  state.row.mock.lastCall?.[0].onRename(session.id, 'Renamed');
  state.row.mock.lastCall?.[0].onTogglePin(session.id, false);
  expect(onRename).toHaveBeenCalledWith(session.id, 'Renamed');
  expect(onTogglePin).toHaveBeenCalledWith(session.id, false);
});
it('keeps undiscovered host tasks navigable and only hydrates from the matching host mirror', async () => {
  const item = { sharedTaskId: 'owned-1', sessionId: 'host-task', ownerAccountId: 'guest', hostDeviceId: 'other-pc', local: false, title: 'Hosted task' };
  state.account.mockResolvedValue([item]);
  state.sessions = [{ id: item.sessionId, title: 'Wrong host', preview: 'Wrong preview', deviceLinkDeviceId: 'unrelated-pc' } as Session];
  state.openLink.mockResolvedValue(undefined);
  const select = vi.fn();
  const { rerender } = render(<SharedTasksSection onSelect={select} />);
  const fallback = await screen.findByRole('button', { name: item.title + ', sharedTask.roleHost' });
  expect(screen.queryByTestId('ordinary-list-row')).toBeNull();
  expect(screen.queryByText('sharedTask.otherDevice')).toBeNull();
  expect(screen.queryByText('Wrong preview')).toBeNull();
  fireEvent.click(fallback);
  await waitFor(() => expect(select).toHaveBeenCalledWith(item.sessionId));
  expect(state.openLink).toHaveBeenCalledWith(item.hostDeviceId);
  state.sessions = [{ id: item.sessionId, title: item.title, preview: 'Host preview', deviceLinkDeviceId: item.hostDeviceId } as Session];
  rerender(<SharedTasksSection onSelect={select} />);
  expect(screen.getByTestId('ordinary-list-row').textContent).toContain('Host preview');
  fireEvent.click(screen.getByTestId('ordinary-list-row'));
  await act(async () => {});
  expect(state.openLink).toHaveBeenCalledTimes(1);
});
it.each(['owned', 'joined'] as const)('suppresses context menus within the %s group without changing left-click actions or sidebar blank space', async (role) => {
  if (role === 'owned') {
    state.sessions = [];
    state.account.mockResolvedValue([{ sharedTaskId: 'owned-1', sessionId: 'host-task', local: true, title: 'Hosted task' }]);
  }
  const organize = vi.fn();
  const select = vi.fn();
  render(<div onContextMenu={organize}>
    <SharedTasksSection onSelect={select} />
    <div data-testid="sidebar-blank" />
  </div>);
  const heading = await screen.findByRole('button', { name: 'sharedTask.title' });
  const title = role === 'owned' ? 'Hosted task' : 'Joined task';
  for (const target of [heading, screen.getByText(title), screen.getByRole('region')]) {
    const event = createEvent.contextMenu(target);
    fireEvent(target, event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(organize).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(state.openLink).not.toHaveBeenCalled();
  expect(heading.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(heading);
  expect(screen.queryByText(title)).toBeNull();
  fireEvent.click(heading);
  fireEvent.click(screen.getByText(title));
  expect(select).toHaveBeenCalledWith(role === 'owned' ? 'host-task' : 'joined-1');
  fireEvent.contextMenu(screen.getByTestId('sidebar-blank'));
  expect(organize).toHaveBeenCalledTimes(1);
});
it('shows both roles in one group and suppresses context menus without opening tasks', async () => {
  state.account.mockResolvedValue([{ sharedTaskId: 'owned-1', sessionId: 'host-task', local: true, title: 'Hosted task' }]);
  const organize = vi.fn();
  const select = vi.fn();
  render(<div onContextMenu={organize}><SharedTasksSection
    localSessions={[{ id: 'host-task', title: 'Hosted task' } as Session]}
    onSelect={select}
  /></div>);
  await screen.findByText('Hosted task');
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.getByText('Joined task')).toBeTruthy();
  for (const title of ['Hosted task', 'Joined task']) {
    const row = screen.getByText(title);
    const rowEvent = createEvent.contextMenu(row);
    fireEvent(row, rowEvent);
    expect(rowEvent.defaultPrevented).toBe(true);
  }
  expect(state.row).toHaveBeenCalledWith(expect.objectContaining({ sharedTaskRole: 'owned' }));
  expect(state.row).toHaveBeenCalledWith(expect.objectContaining({ sharedTaskRole: 'joined' }));
  expect(organize).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(state.openLink).not.toHaveBeenCalled();
});
it('shows only joined tasks independently of the machine filter and does not reopen the active task', async () => {
  const select = vi.fn();
  render(<SharedTasksSection activeSessionId="joined-1" onSelect={select} />);
  await act(async () => {});
  expect(screen.getByText('sharedTask.title')).toBeTruthy();
  expect(screen.queryByText('Own device task')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Joined task/ }));
  expect(select).not.toHaveBeenCalled();
  expect(state.openLink).not.toHaveBeenCalled();
});
it('navigates directly from a joined task without opening a new link', async () => {
  const select = vi.fn();
  render(<SharedTasksSection activeSessionId="another" onSelect={select} />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: /Joined task/ }));
  expect(select).toHaveBeenCalledWith('joined-1');
  expect(state.openLink).not.toHaveBeenCalled();
});
it.each(['another', 'joined-1'])('asks for one early retry only when the user clicks a joined task (active=%s)', async active => {
  vi.useFakeTimers();
  render(<SharedTasksSection activeSessionId={active} onSelect={vi.fn()} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  fireEvent(window, new Event('focus'));
  await act(async () => {});
  const retries = () => state.account.mock.calls.filter(([command]) => command.action === 'retry');
  expect(retries()).toEqual([]);
  state.account.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByRole('button', { name: /Joined task/ }));
  await act(async () => {});
  expect(retries()).toEqual([[{ action: 'retry', sharedTaskId: 'share-1' }]]);
});
it('does not send an early retry to a separate host process that has no guest transport', async () => {
  Object.assign(window.electronAPI, { hostClientMode: true });
  const select = vi.fn();
  render(<SharedTasksSection activeSessionId="another" onSelect={select} />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: /Joined task/ }));
  await act(async () => {});
  expect(select).toHaveBeenCalledWith('joined-1');
  expect(state.account.mock.calls.filter(([command]) => command.action === 'retry')).toEqual([]);
});
it('shows the owned group alone for a host, with local task navigation', async () => {
  state.sessions=[]; state.account.mockResolvedValue([{ sharedTaskId: 'owned-1', sessionId: 'host-task', local: true, title: 'Hosted task' }]);
  const select=vi.fn(); render(<SharedTasksSection onSelect={select} />);
  await screen.findByText('sharedTask.title');
  expect(screen.queryByRole('tablist')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Hosted task/ }));
  expect(select).toHaveBeenCalledWith('host-task');
  expect(state.openLink).not.toHaveBeenCalled();
});
it('mixes roles by the sidebar activity clock, then removes an owner row when sharing ends', async () => {
  state.account.mockResolvedValue([{ sharedTaskId: 'owned-1', sessionId: 'host-task', local: true, title: 'Hosted task' }]);
  const local = {
    id: 'host-task',
    title: 'Hosted task',
    userSendAt: '2026-09-22T01:00:00.000Z',
    updatedAt: '2026-09-22T04:00:00.000Z',
  } as Session;
  state.sessions = [{
    ...guestTask,
    userSendAt: '2026-09-22T02:00:00.000Z',
    updatedAt: '2026-09-22T03:00:00.000Z',
  } as Session];
  const { rerender } = render(<SharedTasksSection localSessions={[local]} onSelect={vi.fn()} />);
  await screen.findByText('Hosted task');
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.getByText('Hosted task')).toBeTruthy();
  expect(screen.getByText('Joined task')).toBeTruthy();
  expect(screen.getAllByTestId('ordinary-list-row').map(row => row.textContent)).toEqual(['Joined task', 'Hosted task']);
  state.account.mockResolvedValue([]);
  window.dispatchEvent(new Event('cindy:shared-task-owned-changed'));
  await waitFor(() => expect(screen.queryByText('Hosted task')).toBeNull());
  expect(screen.getByText('Joined task')).toBeTruthy();
  state.sessions = [];
  rerender(<SharedTasksSection onSelect={vi.fn()} />);
  expect(screen.queryByRole('region')).toBeNull();
});
it('removes only the confirmed share even while the directory still returns it', async () => {
  const share = { sharedTaskId: 'old', sessionId: 'chat', hostDeviceId: 'pc', ownerAccountId: 'guest', local: true, title: 'Original', revision: 1 };
  state.sessions = [];
  state.account.mockResolvedValue([share]);
  render(<SharedTasksSection onSelect={vi.fn()} />);
  await screen.findByText('Original');
  await act(async () => recordOwnedShareClosures([share]));
  expect(screen.queryByText('Original')).toBeNull();
  expect(state.account).toHaveBeenCalledWith({ action: 'owned', fresh: true });
  state.account.mockResolvedValue([share, { ...share, sharedTaskId: 'new', title: 'Reopened' }]);
  fireEvent(window, new Event('cindy:shared-task-owned-changed'));
  await screen.findByText('Reopened');
  expect(screen.queryByText('Original')).toBeNull();
});

it('keeps the sidebar empty until sharing starts and hides it when the last owned share closes', async () => {
  state.sessions = [];
  render(<SharedTasksSection onSelect={vi.fn()} />);
  await act(async () => {});
  expect(screen.queryByRole('region')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  state.account.mockResolvedValue([{ sharedTaskId: 'owned-1', sessionId: 'host-task', local: true, title: 'Hosted task' }]);
  window.dispatchEvent(new Event('cindy:shared-task-owned-changed'));
  expect(await screen.findByRole('button', { name: 'sharedTask.title' })).toBeTruthy();
  state.account.mockResolvedValue([]);
  window.dispatchEvent(new Event('cindy:shared-task-owned-changed'));
  await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
});
it('does not register a remote origin or navigate after an account change during opening', async () => {
  state.sessions=[]; state.account.mockResolvedValue([{ sharedTaskId: 'owned-1', sessionId: 'host-task', ownerAccountId: 'guest', hostDeviceId: 'other-pc', local: false, title: 'Hosted task' }]);
  let finish!: () => void; state.openLink.mockImplementation(() => new Promise<void>(resolve => { finish=resolve; }));
  const select=vi.fn(); render(<SharedTasksSection onSelect={select} />);
  fireEvent.click(await screen.findByRole('button', { name: /Hosted task/ }));
  await act(async () => { setDataOwnerGeneration('new-account'); finish(); });
  expect(state.pin).not.toHaveBeenCalled(); expect(select).not.toHaveBeenCalled();
});
it('opens joined and owned shared tasks in a new window on primary-mod click', async () => {
  const openSessionInNewWindow = vi.fn(async () => undefined);
  Object.assign(window, {
    electronAPI: {
      platform: 'darwin',
      maker: { openSessionInNewWindow },
      sharedTask: { account: state.account },
      deviceLink: { openLink: state.openLink, invoke: state.invoke },
    },
  });
  state.account.mockResolvedValue([{ sharedTaskId: 'owned-1', sessionId: 'host-task', local: true, title: 'Hosted task' }]);
  const select = vi.fn();
  render(<SharedTasksSection activeSessionId="joined-1" onSelect={select} />);
  const joinedRow = screen.getByRole('button', { name: /Joined task/ });
  const ownedFallback = await screen.findByRole('button', { name: /Hosted task/ });

  fireEvent.click(joinedRow, { metaKey: true });
  fireEvent.click(ownedFallback, { metaKey: true });
  await waitFor(() => expect(openSessionInNewWindow).toHaveBeenCalledTimes(2));
  expect(openSessionInNewWindow).toHaveBeenNthCalledWith(1, 'joined-1', guestTask.deviceLinkDeviceId, undefined);
  expect(openSessionInNewWindow).toHaveBeenNthCalledWith(2, 'host-task', undefined, undefined);
  expect(select).not.toHaveBeenCalled();
});
it.each(['DEVICE_LINK_REMOTE_DISABLED', 'LINK_NOT_OPEN'])('cools down owner peers after %s and resumes on host recovery', async code => {
  const transient = code === 'LINK_NOT_OPEN';
  vi.useFakeTimers();
  try {
    let presenceListener: ((snap: { deviceId: string; online: boolean; remoteControlEnabled: boolean; busy: boolean }) => void) | undefined;
    Object.assign(window, {
      electronAPI: {
        sharedTask: { account: state.account },
        deviceLink: {
          openLink: state.openLink,
          invoke: state.invoke,
          onPresenceChanged: (listener: typeof presenceListener) => {
            presenceListener = listener;
            return () => { presenceListener = undefined; };
          },
        },
      },
    });
    const disabledItem = { sharedTaskId: 'disabled-share', sessionId: 'disabled-task', ownerAccountId: 'guest', hostDeviceId: 'disabled-host', local: false, title: 'Disabled host share' };
    const healthyItem = { sharedTaskId: 'healthy-share', sessionId: 'healthy-task', ownerAccountId: 'guest', hostDeviceId: 'healthy-host', local: false, title: 'Healthy host share' };
    state.sessions = [];
    state.account.mockResolvedValue([disabledItem, healthyItem]);
    let unavailable = true;
    state.invoke.mockImplementation(async (peer: string, _channel: string, [sessionId]: [string]) => {
      if (peer === disabledItem.hostDeviceId && unavailable) {
        throw new Error('[' + code + '] peer unavailable');
      }
      return { id: sessionId, source: 'desktop' };
    });

    render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const disabledCalls = () => state.invoke.mock.calls.filter(([peer]) => peer === disabledItem.hostDeviceId).length;
    const healthyCalls = () => state.invoke.mock.calls.filter(([peer]) => peer === healthyItem.hostDeviceId).length;

    expect(disabledCalls()).toBe(1);
    expect(healthyCalls()).toBe(1);
    expect(screen.queryByText(disabledItem.title)).toBeNull();
    expect(screen.getByText(healthyItem.title)).toBeTruthy();

    const online = { deviceId: disabledItem.hostDeviceId, online: true, remoteControlEnabled: true, busy: true };
    if (transient) {
      await act(async () => { presenceListener?.(online); });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(transient ? 30_000 : 90_000); });
    await act(async () => { fireEvent(window, new Event('focus')); await Promise.resolve(); await Promise.resolve(); });
    expect(disabledCalls()).toBe(1);
    expect(healthyCalls()).toBe(1);
    expect(screen.queryByText(disabledItem.title)).toBeNull();
    expect(screen.getByText(healthyItem.title)).toBeTruthy();

    unavailable = false;
    await act(async () => {
      if (transient) presenceListener?.({ ...online, online: false });
      presenceListener?.(online);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(disabledCalls()).toBe(2);
    expect(screen.getByText(disabledItem.title)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('backs off an unlisted offline owner host and reads it on the first online presence', async () => {
  vi.useFakeTimers();
  try {
    let presenceListener: ((snap: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void) | undefined;
    Object.assign(window.electronAPI.deviceLink, {
      onPresenceChanged: (listener: typeof presenceListener) => {
        presenceListener = listener;
        return () => { presenceListener = undefined; };
      },
    });
    const item = { sharedTaskId: 'offline-share', sessionId: 'offline-task', ownerAccountId: 'guest', hostDeviceId: 'offline-owner-host', local: false, title: 'Offline host share' };
    state.sessions = [];
    state.account.mockResolvedValue([item]);
    state.invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_OFFLINE] DEVICE_OFFLINE'));
    render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(state.invoke).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(state.invoke).toHaveBeenCalledTimes(4);

    state.invoke.mockResolvedValue({ id: item.sessionId, source: 'desktop' });
    await act(async () => { presenceListener?.({ deviceId: item.hostDeviceId, online: true, remoteControlEnabled: true }); });
    expect(state.invoke).toHaveBeenCalledTimes(5);
    expect(screen.getByText(item.title)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('ignores an owner host offline failure that settles after an online presence', async () => {
  vi.useFakeTimers();
  try {
    let presenceListener: ((snap: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void) | undefined;
    Object.assign(window.electronAPI.deviceLink, {
      onPresenceChanged: (listener: typeof presenceListener) => {
        presenceListener = listener;
        return () => { presenceListener = undefined; };
      },
    });
    const item = { sharedTaskId: 'late-share', sessionId: 'late-task', ownerAccountId: 'guest', hostDeviceId: 'late-owner-host', local: false, title: 'Late host share' };
    state.sessions = [];
    state.account.mockResolvedValue([item]);
    let failPending!: (error: Error) => void;
    state.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPending = reject; }));
    state.invoke.mockResolvedValue({ id: item.sessionId, source: 'desktop' });
    render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { presenceListener?.({ deviceId: item.hostDeviceId, online: true, remoteControlEnabled: true }); });
    await act(async () => { failPending(new Error('[DEVICE_LINK_DEVICE_OFFLINE] DEVICE_OFFLINE')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(state.invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByText(item.title)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('skips uncontrollable same-account hosts without RPC, uses sessionSource fast-path, and slows idle polls to 60s', async () => {
  vi.useFakeTimers();
  try {
    const disabledHostItem = {
      sharedTaskId: 's-disabled', sessionId: 'sess-disabled', ownerAccountId: 'guest',
      hostDeviceId: 'ios24-mac', local: false, title: 'Disabled Mac mini task',
    };
    const serverSourceItem = {
      sharedTaskId: 's-source', sessionId: 'sess-source', ownerAccountId: 'guest',
      hostDeviceId: 'ios24-mac', local: false, title: 'Server-tagged task', sessionSource: 'desktop',
    };
    const makeDevice = (remoteControlEnabled: boolean): DeviceLinkDeviceView => ({
      deviceId: 'ios24-mac',
      name: 'ios24',
      platform: 'darwin',
      appVersion: null,
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled,
      controlEnabled: true,
      isSelf: false,
    });
    state.sessions = [];
    state.devices = [makeDevice(false)];
    state.account.mockResolvedValue([disabledHostItem, serverSourceItem]);

    const view = render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(state.invoke).not.toHaveBeenCalled();
    expect(screen.getByText(serverSourceItem.title)).toBeTruthy();
    expect(screen.queryByText(disabledHostItem.title)).toBeNull();

    state.devices = [makeDevice(true)];
    view.rerender(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(state.invoke).toHaveBeenCalledExactlyOnceWith('ios24-mac', 'local-db:sessions:get', ['sess-disabled']);
    expect(screen.getByText(disabledHostItem.title)).toBeTruthy();

    state.devices = [makeDevice(false)];
    view.rerender(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(state.invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByText(disabledHostItem.title)).toBeTruthy();

    state.account.mockResolvedValue([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    const countAfterEmpty = state.account.mock.calls.length;
    await act(async () => { fireEvent(window, new Event('focus')); await Promise.resolve(); });
    expect(state.account.mock.calls.length).toBe(countAfterEmpty);
    await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
    expect(state.account.mock.calls.length).toBe(countAfterEmpty);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(state.account.mock.calls.length).toBe(countAfterEmpty + 1);
  } finally {
    vi.useRealTimers();
  }
});


it('stops polling owned shared tasks while the sharing vault is unreadable', async () => {
  const emitVault = mockSharingVaultState();
  vi.useFakeTimers();
  try {
    state.sessions = [];
    state.account.mockRejectedValue(new Error("Error invoking remote method 'shared-task:account': Error: AGENT_NET_SHARING_VAULT_UNREADABLE"));
    render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { emitVault(true); });
    const ownedCalls = () => state.account.mock.calls.filter(([command]) => command.action === 'owned').length;
    expect(ownedCalls()).toBe(1);
    await act(async () => { window.dispatchEvent(new Event('cindy:shared-task-owned-changed')); await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000); });
    expect(ownedCalls()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a stale account owned vault failure after switching accounts', async () => {
  vi.useFakeTimers();
  try {
    state.sessions = [];
    const pending: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
    state.account.mockImplementation(command => command.action === 'owned'
      ? new Promise((resolve, reject) => { pending.push({ resolve, reject }); })
      : Promise.resolve([]));
    const view = render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(pending).toHaveLength(1);
    setDataOwnerGeneration('other');
    view.rerender(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(pending).toHaveLength(2);
    await act(async () => { pending[1].resolve([]); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => {
      pending[0].reject(new Error("Error invoking remote method 'shared-task:account': Error: AGENT_NET_SHARING_VAULT_UNREADABLE"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { window.dispatchEvent(new Event('cindy:shared-task-owned-changed')); await Promise.resolve(); });
    expect(pending).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a stale account owned success after the new account entered vault cooldown', async () => {
  const emitVault = mockSharingVaultState();
  vi.useFakeTimers();
  try {
    state.sessions = [];
    const pending: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
    state.account.mockImplementation(command => command.action === 'owned'
      ? new Promise((resolve, reject) => { pending.push({ resolve, reject }); })
      : Promise.resolve([]));
    const view = render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(pending).toHaveLength(1);
    setDataOwnerGeneration('other');
    view.rerender(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); });
    expect(pending).toHaveLength(2);
    await act(async () => { emitVault(true); });
    await act(async () => {
      pending[1].reject(new Error("Error invoking remote method 'shared-task:account': Error: AGENT_NET_SHARING_VAULT_UNREADABLE"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { pending[0].resolve([]); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { window.dispatchEvent(new Event('cindy:shared-task-owned-changed')); await Promise.resolve(); });
    expect(pending).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('retries on reconnect and on schedule after an unflagged vault error', async () => {
  vi.useFakeTimers();
  state.sessions = [];
  let online: (() => void) | undefined;
  Object.assign(window.electronAPI.deviceLink, {
    onStatusChanged: (listener: (event: { status: string }) => void) => {
      online = () => listener({ status: 'online' });
      return () => { online = undefined; };
    },
  });
  state.account.mockRejectedValueOnce(new Error('AGENT_NET_SHARING_VAULT_UNREADABLE')).mockResolvedValue([]);
  render(<SharedTasksSection onSelect={vi.fn()} />);
  await act(async () => {});
  const attempts = () => state.account.mock.calls.filter(([command]) => command.action === 'owned').length;
  expect(attempts()).toBe(1);
  await act(async () => { online?.(); });
  expect(attempts()).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(attempts()).toBe(4);
});

it.each(['clear', 'expire'] as const)('preserves owned-change bypass across sharing vault cooldown on %s and consumes it once', async mode => {
  const emitVault = mockSharingVaultState();
  vi.useFakeTimers();
  try {
    const ownedItem = {
      sharedTaskId: 'owned-disabled',
      sessionId: 'sess-disabled',
      ownerAccountId: 'guest',
      hostDeviceId: 'disabled-host',
      local: false,
      title: 'Disabled host share',
    };
    state.sessions = [];
    state.devices = [{
      deviceId: ownedItem.hostDeviceId,
      name: 'Disabled host',
      platform: 'darwin',
      appVersion: null,
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: false,
      controlEnabled: true,
      isSelf: false,
    }];
    state.account.mockResolvedValue([ownedItem]);
    state.invoke.mockRejectedValue(new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled'));
    render(<SharedTasksSection onSelect={vi.fn()} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const ownedCalls = () => state.account.mock.calls.filter(([command]) => command.action === 'owned').length;
    const invokes = () => state.invoke.mock.calls.filter(([peer]) => peer === ownedItem.hostDeviceId).length;
    expect(ownedCalls()).toBe(1);
    expect(invokes()).toBe(0);

    await act(async () => { emitVault(true); });
    await act(async () => { window.dispatchEvent(new Event('cindy:shared-task-owned-changed')); await Promise.resolve(); });
    expect(ownedCalls()).toBe(1);
    expect(invokes()).toBe(0);

    if (mode === 'clear') {
      await act(async () => { emitVault(false); await Promise.resolve(); await Promise.resolve(); });
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000); });
      expect(ownedCalls()).toBe(1);
      expect(invokes()).toBe(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    }
    expect(ownedCalls()).toBe(2);
    expect(invokes()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(ownedCalls()).toBe(3);
    expect(invokes()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
