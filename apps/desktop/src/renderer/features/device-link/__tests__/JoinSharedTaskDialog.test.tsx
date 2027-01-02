// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import common from '@/i18n/locales/zh-CN/common.json';
import type { Session } from '@/lib/ccAgent.types';
import { MemoryRouter } from 'react-router-dom';
import { _resetRemoteConnectionV2ForTests } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { mockSharingVaultState } from './sharedTaskRelay';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { JoinSharedTaskDialog } from '../JoinSharedTaskDialog';
import { SharedTaskDialog } from '../SharedTaskDialog';
import { SettingsSearchNavigationContext } from '@/components/settings/SettingsSearchNavigation';
import { sharedTasksSettings } from '@/components/settings/SharedTasks.settings-search';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';

const state = vi.hoisted(() => ({ account: vi.fn(), host: vi.fn(), openLink: vi.fn(), closeLink: vi.fn(), invoke: vi.fn(), setSessions: vi.fn(), mergeSessions: vi.fn(), pin: vi.fn(), captureRead: vi.fn(), removeDevice: vi.fn(), getSessions: vi.fn(), rawSessions: vi.fn(), findById: vi.fn(), bind: vi.fn(), reset: vi.fn(), logToMain: vi.fn() }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { findById: state.findById } }));
vi.mock('@/lib/sessionService', () => ({ get: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, args?: { title?: string }) => key === 'sharedTask.inviteNotice' ? common.sharedTask.inviteNotice : key + (args?.title ? ':' + args.title : '') }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'guest', isAuthenticated: true, user: { name: 'Account Guest' } }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../remoteProjectsStore', () => ({ remoteProjectsStore: { getDeviceName: () => undefined, setDeviceSessions: state.setSessions, mergeDeviceSessions: state.mergeSessions, pinSessionOrigin: state.pin, captureSessionRead: state.captureRead, removeDevice: state.removeDevice, getVisibleMergedRemoteSessions: state.getSessions, getDeviceSessions: state.rawSessions }, isRemoteDeviceMarkedDisconnected: () => false }));
vi.mock('../useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => null }));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ bindSharedTaskPushOwner: state.bind, resetRemoteDataOwnerPushFence: state.reset }));
const owned = [
  { sharedTaskId: 'own-1', sessionId: 'local-task', ownerAccountId: 'guest', hostDeviceId: 'pc', revision: 1, title: 'First owned task', local: true },
  { sharedTaskId: 'own-2', sessionId: 'other-task', ownerAccountId: 'guest', hostDeviceId: 'other-pc', revision: 1, title: 'Other computer task', local: false },
];
const joinedTask = { sharedTaskId: 'joined-1', sessionId: 'remote-task', hostDeviceId: 'host-pc', ownerAccountId: 'host', title: 'Joined project', revision: 1 };
let ownedItems = [...owned];
let joinedItems = [joinedTask];
beforeEach(() => {
  vi.clearAllMocks(); setDataOwnerGeneration('guest'); ownedItems = [...owned]; joinedItems = [joinedTask];
  state.account.mockImplementation(async ({ action, sharedTaskId }) => {
    if (action === 'owned') return ownedItems;
    if (action === 'list') return joinedItems;
    if (action === 'join') return { sharedTaskId: joinedTask.sharedTaskId, memberId: 'member-1', status: 'joined' };
    if (action === 'get') return { ...joinedTask, status: 'active' };
    if (action === 'leave') { joinedItems = joinedItems.filter(item => item.sharedTaskId !== sharedTaskId); return {}; }
    if (action === 'close') { ownedItems = ownedItems.filter(item => item.sharedTaskId !== sharedTaskId); return { closed: [sharedTaskId], failed: [] }; }
  });
  state.getSessions.mockReturnValue([]);
  state.findById.mockImplementation(sessionId => ({ id: sessionId, source: 'desktop' }));
  state.rawSessions.mockImplementation((deviceId: string) => [...ownedItems, ...joinedItems]
    .filter(task => task.hostDeviceId === deviceId || sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId) === deviceId)
    .map(task => ({ id: task.sessionId, source: 'desktop' })));
  state.captureRead.mockReturnValue(Object.assign(() => true, { mergeActivity: (value: unknown) => value }));
  state.invoke.mockImplementation(async (_device, channel, [command]) => {
    if (channel === 'maker:shared-task' && command.action === 'close') {
      ownedItems = ownedItems.filter(item => item.sharedTaskId !== command.sharedTaskId);
      return { ok: true };
    }
    return { id: joinedTask.sessionId };
  });
  state.closeLink.mockResolvedValue(undefined); state.openLink.mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { logToMain: state.logToMain, sharedTask: { account: state.account, host: state.host }, deviceLink: { openLink: state.openLink, closeLink: state.closeLink, invoke: state.invoke } } });
});
afterEach(() => { cleanup(); _resetRemoteConnectionV2ForTests(); vi.useRealTimers(); });
it.each(['cindy-make', 'cindy-make-merge'])('filters %s from owned and joined account management without the host upgrading', async source => {
  state.rawSessions.mockReturnValue([]);
  state.invoke.mockImplementation(async (_peer, _channel, [sessionId]) => ({ id: sessionId, source }));
  state.findById.mockReturnValue({ id: owned[0].sessionId, source });
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await screen.findByText('sharedTask.ownedEmptyTitle');
  expect(screen.queryByText(owned[0].title)).toBeNull();
  expect(screen.queryByText(owned[1].title)).toBeNull();
  tab('joined');
  await screen.findByText('sharedTask.joinedEmptyTitle');
  expect(screen.queryByText(joinedTask.title)).toBeNull();
  expect(state.invoke).toHaveBeenCalledWith('other-pc', 'local-db:sessions:get', [owned[1].sessionId]);
  expect(state.invoke).toHaveBeenCalledWith(sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId), 'local-db:sessions:get', [joinedTask.sessionId]);
  expect(state.account).toHaveBeenCalledWith({ action: 'leave', sharedTaskId: joinedTask.sharedTaskId });
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'close' }));
});

it.each(['cindy-make', 'cindy-make-merge'])('commits ordinary joined shares while %s cleanup fails and retries on focus', async source => {
  const hidden = { ...joinedTask, sharedTaskId: 'hidden-share', sessionId: 'hidden-task', title: 'Hidden Make share' };
  ownedItems = []; joinedItems = [hidden, joinedTask];
  state.rawSessions.mockImplementation((deviceId: string) => joinedItems
    .filter(item => sharedTaskHostPeer(item.sharedTaskId, item.hostDeviceId) === deviceId)
    .map(item => ({ id: item.sessionId, source: item.sessionId === hidden.sessionId ? source : 'desktop' })));
  const original = state.account.getMockImplementation()!;
  let failing = true;
  state.account.mockImplementation(command => command.action === 'leave' && failing
    ? Promise.reject(new Error('offline')) : original(command));
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await screen.findByText('sharedTask.ownedEmptyTitle');
  tab('joined');
  expect(await screen.findByRole('button', { name: joinedTask.title })).toBeTruthy();
  expect(screen.queryByText(hidden.title)).toBeNull();
  expect(screen.queryByText('sharedTask.joinedLoadFailed')).toBeNull();
  expect(state.removeDevice).not.toHaveBeenCalled();
  expect(state.logToMain).toHaveBeenCalledWith('warn', 'SharedTaskVisibility', 'Hidden shared task membership cleanup failed; will retry on refresh');
  const attempts = state.account.mock.calls.filter(([command]) => command.action === 'leave').length;
  failing = false;
  fireEvent(window, new Event('focus'));
  const peer = sharedTaskHostPeer(hidden.sharedTaskId, hidden.hostDeviceId);
  await waitFor(() => expect(state.removeDevice).toHaveBeenCalledExactlyOnceWith(peer));
  expect(state.closeLink).toHaveBeenCalledExactlyOnceWith(peer);
  expect(state.account.mock.calls.filter(([command]) => command.action === 'leave')).toHaveLength(attempts + 1);
  expect(state.account).not.toHaveBeenCalledWith({ action: 'leave', sharedTaskId: joinedTask.sharedTaskId });
  expect(screen.getByRole('button', { name: joinedTask.title })).toBeTruthy();
});

it.each([
  ['cindy-make', false], ['cindy-make-merge', false],
  ['cindy-make', true], ['cindy-make-merge', true],
] as const)('undoes a legacy %s invitation before showing success or entering (link=%s)', async (source, automatic) => {
  ownedItems = []; joinedItems = [];
  state.rawSessions.mockReturnValue([]);
  state.invoke.mockResolvedValue({ id: joinedTask.sessionId, source });
  const close = vi.fn();
  const invitation = 'https://relay.example.test/shared-task/join#' + 'A'.repeat(43);
  render(<MemoryRouter><JoinSharedTaskDialog open initialInvitation={automatic ? invitation : undefined} onOpenChange={close} /></MemoryRouter>);
  if (!automatic) {
    fireEvent.change(screen.getByLabelText('sharedTask.invitation'), { target: { value: invitation } });
    click('join');
  }
  await waitFor(() => expect(state.account).toHaveBeenCalledWith({ action: 'leave', sharedTaskId: joinedTask.sharedTaskId }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('sharedTask.invitationUnavailable'));
  const peer = sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId);
  expect(state.invoke).toHaveBeenCalledExactlyOnceWith(peer, 'local-db:sessions:get', [joinedTask.sessionId]);
  expect(state.closeLink).toHaveBeenCalledWith(peer);
  expect(state.reset).toHaveBeenCalledWith(peer);
  expect(state.removeDevice).toHaveBeenCalledWith(peer);
  expect(state.setSessions).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(screen.queryByText('sharedTask.joinedTitle:' + joinedTask.title)).toBeNull();
  expect((screen.getByLabelText('sharedTask.invitation') as HTMLTextAreaElement).value).toBe(invitation);
});

it('does not show join success until ordinary source metadata arrives', async () => {
  ownedItems = []; joinedItems = []; state.rawSessions.mockReturnValue([]);
  let finish!: (session: unknown) => void;
  state.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  open(); fill();
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(screen.queryByText('sharedTask.joinedTitle:' + joinedTask.title)).toBeNull();
  await act(async () => finish({ id: joinedTask.sessionId, source: 'desktop' }));
  await screen.findByText('sharedTask.joinedTitle:' + joinedTask.title);
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'leave' }));
});

it('does not revoke a new account when hidden join metadata arrives late', async () => {
  ownedItems = []; joinedItems = []; state.rawSessions.mockReturnValue([]);
  let finish!: (session: unknown) => void;
  state.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  open(); fill();
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await act(async () => { setDataOwnerGeneration('other'); finish({ id: joinedTask.sessionId, source: 'cindy-make' }); });
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'leave' }));
  expect(state.closeLink).not.toHaveBeenCalled();
  expect(state.setSessions).not.toHaveBeenCalled();
});
it('does not expose unconfirmed offline shares in account management and retries on focus', async () => {
  ownedItems = [owned[1]]; joinedItems = [];
  state.rawSessions.mockReturnValue([]); state.invoke.mockRejectedValue(new Error('offline'));
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await screen.findByText('sharedTask.ownedEmptyTitle');
  expect(screen.queryByText(owned[1].title)).toBeNull();
  state.invoke.mockResolvedValue({ id: owned[1].sessionId, source: 'desktop' });
  fireEvent(window, new Event('focus'));
  expect(await screen.findByRole('button', { name: owned[1].title })).toBeTruthy();
});
function open(onOpenChange = vi.fn()) {
  render(<MemoryRouter><SharedTaskDialog open onOpenChange={onOpenChange} /></MemoryRouter>);
  return onOpenChange;
}
function tab(kind: 'join' | 'joined' | 'owned') {
  fireEvent.click(screen.getByRole('tab', { name: new RegExp('sharedTask.' + ({ join: 'joinTab', joined: 'joinedTab', owned: 'tabOwned' }[kind])) }));
}
function click(key: string) { fireEvent.click(screen.getByRole('button', { name: 'sharedTask.' + key })); }
function visibleText(text: string) { return screen.queryAllByText(text).filter(el => !el.closest('[hidden]')); }
function fill(submit = true) {
  fireEvent.change(screen.getByLabelText('sharedTask.invitation'), { target: { value: 'A'.repeat(43) } });
  if (submit) click('join');
}
it('shows the saved switch read-only in standby and refreshes both lists and the setting on takeover', async () => {
  let standby = true;
  let change: (value: { standby: boolean }) => void = vi.fn();
  const off = vi.fn();
  window.electronAPI.deviceLink.onOwnershipChanged = listener => { change = listener; return off; };
  state.account.mockImplementation(async ({ action }) => {
    if (action === 'settings') return { guestDelegation: standby };
    if (standby) throw new Error('[DEVICE_LINK_STANDBY] writer unavailable');
    return [];
  });
  const page = render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  const toggle = () => screen.getByRole('switch', { name: 'sharedTask.guestDelegation' });
  await screen.findByText('settings.devices.standbyHint');
  expect(screen.queryByText('sharedTask.ownedLoadFailed')).toBeNull();
  expect(screen.queryByText('sharedTask.ownedEmptyTitle')).toBeNull();
  await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
  expect(toggle().hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'sharedTask.join' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(toggle());
  expect(state.account).not.toHaveBeenCalledWith({ action: 'settings', guestDelegation: false });
  tab('joined');
  await screen.findByText('settings.devices.standbyHint');
  expect(screen.queryByText('sharedTask.joinedLoadFailed')).toBeNull();
  tab('owned');
  await screen.findByText('settings.devices.standbyHint');
  standby = false;
  state.account.mockClear();
  await act(async () => change({ standby }));
  await screen.findByText('sharedTask.ownedEmptyTitle');
  expect(state.account).toHaveBeenCalledWith({ action: 'list' });
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(toggle().hasAttribute('disabled')).toBe(false);
  expect(screen.getByRole('button', { name: 'sharedTask.join' }).hasAttribute('disabled')).toBe(false);
  page.unmount();
  expect(off).toHaveBeenCalled();
});

it('discards late owner lists after entering standby in shared task settings', async () => {
  let change: (value: { standby: boolean }) => void = vi.fn();
  window.electronAPI.deviceLink.onOwnershipChanged = listener => { change = listener; return vi.fn(); };
  let finish!: (value: typeof owned) => void;
  const response = new Promise<typeof owned>(resolve => { finish = resolve; });
  state.account.mockImplementation(async ({ action }) => action === 'settings' ? { guestDelegation: false } : response);
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await waitFor(() => expect(state.account).toHaveBeenCalledWith({ action: 'owned' }));
  await act(async () => change({ standby: true }));
  await act(async () => finish(owned));
  expect(screen.getByText('settings.devices.standbyHint')).toBeTruthy();
  expect(screen.queryByText(owned[0].title)).toBeNull();
  expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true);
});

it('embeds two management tabs in settings and keeps manual join available on an empty list', async () => {
  ownedItems = []; joinedItems = [];
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await screen.findByText('sharedTask.ownedEmptyTitle');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getAllByRole('tab')).toHaveLength(2);
  click('join');
  const dialog = screen.getByRole('dialog');
  expect(dialog.querySelectorAll('textarea')).toHaveLength(1);
  fireEvent.change(screen.getByLabelText('sharedTask.invitation'), { target: { value: 'A'.repeat(43) } });
  click('dismiss');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('tab', { name: /sharedTask.tabOwned/ }).getAttribute('aria-selected')).toBe('true');
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'join' }));
});
async function manageOwned() {
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  const button = await screen.findByRole('button', { name: 'sharedTask.manage' });
  await act(async () => { fireEvent.click(button); });
}

it.each([false, true])('dismisses loaded share management on standby (with confirmation: %s)', async confirm => {
  ownedItems = [owned[0]];
  let change: (value: { standby: boolean }) => void = vi.fn();
  window.electronAPI.deviceLink.onOwnershipChanged = listener => { change = listener; return vi.fn(); };
  state.host.mockResolvedValue({
    available: true, detail: { ...owned[0], status: 'active', guests: [], memberLabels: [] },
  });
  await manageOwned();
  await screen.findByRole('button', { name: 'sharedTask.invite' });
  if (confirm) click('cancelSharing');

  await act(async () => change({ standby: true }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('settings.devices.standbyHint')).toBeTruthy();
  fireEvent(window, new Event('focus'));
  expect(state.host).toHaveBeenCalledTimes(1);

  await act(async () => change({ standby: false }));
  fireEvent.click(await screen.findByRole('button', { name: 'sharedTask.manage' }));
  await screen.findByRole('button', { name: 'sharedTask.invite' });
  expect(state.host).toHaveBeenCalledTimes(2);
});

it('keeps an unaccepted share cancellable without granting host controls', async () => {
  ownedItems = [owned[0]];
  state.host.mockResolvedValue({ available: true, detail: null });
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'get' ? { ...owned[0], status: 'active' } : original(command));
  await manageOwned();
  await screen.findByText('sharedTask.statusUnconfirmed');
  expect(screen.queryByText('sharedTask.ended')).toBeNull();
  expect(screen.queryByText('sharedTask.invite')).toBeNull();
  expect(state.account).toHaveBeenCalledWith({ action: 'get', sharedTaskId: 'own-1' });
  click('cancelSharing');
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'close' }));
  click('cancelSharing');
  await screen.findByText('sharedTask.ownedEmptyTitle');
  expect(state.account.mock.calls.filter(([command]) => command.action === 'close')).toEqual([[{ action: 'close', sharedTaskId: 'own-1' }]]);
});

it('rechecks a remote share by id, keeps a closed share out of stale lists and accepts a new id on the same session', async () => {
  ownedItems = [owned[1]];
  state.invoke.mockResolvedValue({ available: true, detail: null });
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'get' ? { ...owned[1], status: 'closed' } : original(command));
  await manageOwned();
  await screen.findByText('sharedTask.ended');
  expect(state.openLink).toHaveBeenCalledWith('other-pc');
  expect(screen.getByText('sharedTask.ownedEmptyTitle')).toBeTruthy();
  click('back');
  await act(async () => {});
  expect(screen.queryByText(owned[1].title)).toBeNull();
  ownedItems = [{ ...owned[1], sharedTaskId: 'reopened' }];
  fireEvent(window, new Event('focus'));
  await screen.findByText(owned[1].title);
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'close' }));
  expect(state.removeDevice).not.toHaveBeenCalled();
});

it.each([{ ownerAccountId: 'other' }, { hostDeviceId: 'other' }, { revision: 0 }])('rejects a closed snapshot outside the selected share %o', async mismatch => {
  ownedItems = [owned[0]];
  state.host.mockResolvedValue({ available: true, detail: { ...owned[0], status: 'closed', ...mismatch } });
  await manageOwned();
  await screen.findByText('sharedTask.statusUnconfirmed');
  expect(screen.queryByText('sharedTask.ended')).toBeNull();
  expect(screen.getByText(owned[0].title)).toBeTruthy();
});

it('keeps an unreachable share on the list and retries without changing membership', async () => {
  ownedItems = [owned[0]];
  state.host.mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] offline'))
    .mockResolvedValueOnce({ available: false, detail: null })
    .mockResolvedValueOnce({ available: true, detail: { ...owned[0], status: 'active', guests: [], memberLabels: [] } });
  await manageOwned();
  await screen.findByText('sharedTask.connectionFailed');
  click('retryAction');
  await screen.findByText('sharedTask.upgrade');
  expect(screen.queryByText('sharedTask.ended')).toBeNull();
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'get' }));
  fireEvent(window, new Event('focus'));
  await screen.findByText('sharedTask.invite');
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'close' }));
});

it.each(['back', 'account'])('ignores a late closed snapshot after %s', async change => {
  ownedItems = [owned[0]];
  state.host.mockResolvedValue({ available: true, detail: null });
  let finish!: (value: unknown) => void;
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'get' ? new Promise(resolve => { finish = resolve; }) : original(command));
  await manageOwned();
  await waitFor(() => expect(finish).toBeDefined());
  if (change === 'back') click('back');
  else setDataOwnerGeneration('next');
  await act(async () => finish({ ...owned[0], status: 'closed' }));
  expect(screen.getByText(owned[0].title)).toBeTruthy();
});

it('enters a manually joined task directly from settings', async () => {
  const close = vi.fn();
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={close} /></MemoryRouter>);
  await act(async () => {}); click('join');
  fireEvent.change(screen.getByLabelText('sharedTask.invitation'), { target: { value: 'A'.repeat(43) } });
  fireEvent.submit(screen.getByLabelText('sharedTask.invitation').closest('form')!);
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(state.account).toHaveBeenCalledWith({ action: 'join', invitation: 'A'.repeat(43), displayName: 'Account Guest' });
  expect(state.openLink).toHaveBeenCalledWith(sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId));
});

const retryCommands = () => state.account.mock.calls.map(([command]) => command).filter(command => command.action === 'retry');
it('retries offline hosts when the user refreshes the joined list, not on polling, focus or remount', async () => {
  vi.useFakeTimers();
  const view = <MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>;
  const first = render(view);
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  first.unmount();
  render(view);
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(retryCommands()).toEqual([]);
  tab('joined');
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(retryCommands()).toEqual([{ action: 'retry' }]);
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'list' ? Promise.reject(new Error('offline')) : original(command));
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  fireEvent(window, new Event('focus'));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(retryCommands()).toHaveLength(1);
  click('retryAction');
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(retryCommands()).toEqual([{ action: 'retry' }, { action: 'retry' }]);
});
it.each(['stays', 'closes', 'switches account'])('waits for the early retry before opening a joined task when the user %s', async change => {
  let finish!: (value: unknown) => void;
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'retry' && command.sharedTaskId
    ? new Promise(resolve => { finish = resolve; }) : original(command));
  const view = (open: boolean) => <MemoryRouter><SharedTaskDialog open={open} onOpenChange={vi.fn()} /></MemoryRouter>;
  const page = render(view(true));
  tab('joined');
  const task = await screen.findByRole('button', { name: joinedTask.title });
  await waitFor(() => expect((task as HTMLButtonElement).disabled).toBe(false));
  state.openLink.mockClear();
  fireEvent.click(task);
  await waitFor(() => expect(finish).toBeDefined());
  expect(retryCommands().at(-1)).toEqual({ action: 'retry', sharedTaskId: joinedTask.sharedTaskId });
  await act(async () => {});
  expect(state.openLink).not.toHaveBeenCalled();
  if (change === 'closes') page.rerender(view(false));
  if (change === 'switches account') setDataOwnerGeneration('next');
  await act(async () => finish({ retried: true }));
  if (change === 'stays') await waitFor(() => expect(state.openLink).toHaveBeenCalledWith(sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId)));
  else expect(state.openLink).not.toHaveBeenCalled();
});
it('opens a joined task on the next click after a merged retry could not connect', async () => {
  const close = vi.fn();
  render(<MemoryRouter><SharedTaskDialog open onOpenChange={close} /></MemoryRouter>);
  tab('joined');
  const task = () => screen.findByRole('button', { name: joinedTask.title });
  await waitFor(async () => expect((await task() as HTMLButtonElement).disabled).toBe(false));
  state.openLink.mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] offline'));
  fireEvent.click(await task());
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(close).not.toHaveBeenCalled();
  await waitFor(async () => expect((await task() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(await task());
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(retryCommands().filter(command => command.sharedTaskId)).toHaveLength(2);
  expect(toast.error).toHaveBeenCalledOnce();
});
it('keeps settings tabs keyboard accessible when switching between owned and joined tasks', async () => {
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await screen.findByRole('button', { name: owned[0].title });
  const ownerTab = screen.getByRole('tab', { name: /sharedTask.tabOwned/ });
  const joinedTab = screen.getByRole('tab', { name: /sharedTask.joinedTab/ });
  fireEvent.keyDown(ownerTab, { key: 'ArrowRight' });
  await screen.findByRole('button', { name: joinedTask.title });
  expect(joinedTab.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(joinedTab);
  fireEvent.keyDown(joinedTab, { key: 'ArrowRight' });
  await screen.findByRole('button', { name: owned[0].title });
  expect(ownerTab.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(ownerTab);
  fireEvent.keyDown(ownerTab, { key: 'End' });
  expect(document.activeElement).toBe(joinedTab);
  fireEvent.keyDown(joinedTab, { key: 'Home' });
  expect(document.activeElement).toBe(ownerTab);
  await act(async () => {});
});
it('returns to owned shares when settings search opens the guest delegation switch from the joined tab', async () => {
  const view = (activation: number, entry: unknown) => (
    <MemoryRouter>
      <SettingsSearchNavigationContext.Provider value={{ entry: entry as never, activation }}>
        <SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} />
      </SettingsSearchNavigationContext.Provider>
    </MemoryRouter>
  );
  const { rerender } = render(view(0, null));
  await screen.findByRole('button', { name: owned[0].title });
  tab('joined');
  await screen.findByRole('button', { name: joinedTask.title });
  expect(document.getElementById(sharedTasksSettings.guestDelegation.targetId)).toBeNull();

  rerender(view(1, sharedTasksSettings.guestDelegation));

  expect(screen.getByRole('tab', { name: /sharedTask.tabOwned/ }).getAttribute('aria-selected')).toBe('true');
  expect(document.getElementById(sharedTasksSettings.guestDelegation.targetId)).not.toBeNull();
  await act(async () => {});
});
it('loads an owned remote task before navigation without replacing the device list', async () => {
  let finish!: (value: unknown) => void;
  state.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const close = vi.fn();
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={close} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: owned[1].title }));
  await waitFor(() => expect(state.invoke).toHaveBeenCalledWith('other-pc', 'local-db:sessions:get', ['other-task']));
  expect(close).not.toHaveBeenCalled(); expect(state.pin).not.toHaveBeenCalled();
  const session = { id: 'other-task', title: 'Remote task contents' };
  await act(async () => finish(session));
  expect(state.mergeSessions).toHaveBeenCalledWith('other-pc', expect.any(String), [session]);
  expect(state.setSessions).not.toHaveBeenCalled();
  expect(state.pin).toHaveBeenCalledWith('other-pc', 'other-task');
  expect(close).toHaveBeenCalledWith(false);
  expect(state.mergeSessions.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]);
});
it.each(['missing', 'wrong-task', 'stale-read', 'account-change'] as const)('does not navigate or publish an owned remote task after %s', async reason => {
  let finish!: (value: unknown) => void;
  state.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  if (reason === 'stale-read') state.captureRead.mockReturnValue(Object.assign(() => false, { mergeActivity: (value: unknown) => value }));
  const close = vi.fn();
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={close} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: owned[1].title }));
  await waitFor(() => expect(state.invoke).toHaveBeenCalled());
  await act(async () => {
    if (reason === 'account-change') setDataOwnerGeneration('another-account');
    finish(reason === 'missing' ? null : { id: reason === 'wrong-task' ? 'wrong' : 'other-task' });
  });
  expect(state.mergeSessions).not.toHaveBeenCalled(); expect(state.pin).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  if (reason !== 'account-change') expect(toast.error).toHaveBeenCalled();
});
async function closeAll() { tab('owned'); await screen.findByRole('button', { name: 'sharedTask.closeAll' }); click('closeAll'); }

it.each(['A'.repeat(43), 'https://relay.example.test/shared-task/join#' + 'A'.repeat(43)])('enters directly through the compact sidebar admission for %s', async invitation => {
  const close = vi.fn();
  render(<MemoryRouter><JoinSharedTaskDialog open onOpenChange={close} /></MemoryRouter>);
  await act(async () => {});
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.queryByRole('button', { name: 'sharedTask.cancelOperation' })).toBeNull();
  expect(screen.getByRole('button', { name: 'sharedTask.dismiss' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('sharedTask.invitation'), { target: { value: invitation } });
  click('join');
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(state.account).toHaveBeenCalledWith({ action: 'join', invitation, displayName: 'Account Guest' });
  expect(state.openLink).toHaveBeenCalledWith(sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId));
  expect(state.setSessions).toHaveBeenCalled();
});

it('starts with three tabs and a compact join form without host actions', async () => {
  open(); await act(async () => {});
  expect(screen.getAllByRole('tab')).toHaveLength(3);
  expect(screen.getByLabelText('sharedTask.invitation').tagName).toBe('TEXTAREA');
  expect(screen.queryByLabelText('sharedTask.joinNickname')).toBeNull();
  expect(screen.queryByRole('button', { name: 'sharedTask.closeAll' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByLabelText('sharedTask.invitation'));
});
it('requires an invitation and uses the account name for a link', async () => {
  open(); click('join');
  expect(screen.getByText('sharedTask.invalidInvitation')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByLabelText('sharedTask.invitation'));
  const link = 'https://relay.example.test/shared-task/join#' + 'A'.repeat(43);
  fireEvent.change(screen.getByLabelText('sharedTask.invitation'), { target: { value: link } });
  click('join');
  await waitFor(() => expect(state.account).toHaveBeenCalledWith({ action: 'join', invitation: link, displayName: 'Account Guest' }));
  expect(screen.queryByText('sharedTask.invalidInvitation')).toBeNull();
});
it.each([['NOT_FOUND', 'sharedTask.invitationUnavailable'], ['PERMISSION_DENIED', 'sharedTask.invitationRenew']])('explains rejected %s invitations without losing input', async (code, key) => {
  state.account.mockImplementation(async ({ action }) => { if (action === 'join') throw new Error('[' + code + '] rejected'); return []; });
  open(); fill(); await waitFor(() => expect(toast.error).toHaveBeenCalledWith(key));
  expect((screen.getByLabelText('sharedTask.invitation') as HTMLInputElement).value).toBe('A'.repeat(43));
  expect(state.openLink).not.toHaveBeenCalled();
});
it('preserves the form across all tabs and supports arrow-key tab navigation', async () => {
  open(); fill(false); tab('joined'); await screen.findByRole('button', { name: joinedTask.title });
  expect(screen.getByRole('tab', { name: /sharedTask.joinedTab/ }).textContent).toContain('1');
  fireEvent.keyDown(screen.getByRole('tab', { name: /sharedTask.joinedTab/ }), { key: 'ArrowRight' });
  expect(screen.getByRole('tab', { name: /sharedTask.tabOwned/ }).getAttribute('aria-selected')).toBe('true');
  tab('join'); expect((screen.getByLabelText('sharedTask.invitation') as HTMLInputElement).value).toBe('A'.repeat(43));
});
it.each(['closeAllKeep', 'cancelOperation'])('cancels in the same window through %s and preserves the form', async key => {
  open(); fill(false); await closeAll();
  expect(screen.getAllByRole('dialog')).toHaveLength(1); expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'sharedTask.closeAllKeep' }));
  click(key); expect(screen.getByRole('button', { name: 'sharedTask.closeAll' })).toBeTruthy();
  tab('join'); expect((screen.getByLabelText('sharedTask.invitation') as HTMLInputElement).value).toBe('A'.repeat(43));
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'close' }));
});
it.each(['response', 'rejection'])('retries only failed confirmed tasks after a partial %s', async failure => {
  const original = state.invoke.getMockImplementation()!;
  let secondAttempt = false;
  state.invoke.mockImplementation(async (...args) => {
    const command = args[2][0];
    if (command.action !== 'close' || command.sharedTaskId !== 'own-2' || secondAttempt) return original(...args);
    secondAttempt = true;
    if (failure === 'rejection') throw new Error('offline');
    return { ok: false };
  });
  open(); await closeAll(); click('closeAllAction');
  await waitFor(() => expect(visibleText(owned[0].title)).toHaveLength(0));
  expect(visibleText(owned[1].title)).toHaveLength(1);
  click('closeAllAction'); await screen.findByText('sharedTask.ownedEmptyTitle');
  expect(state.account.mock.calls.map(([c]) => c).filter(c => c.action === 'close')).toEqual([
    { action: 'close', sharedTaskId: 'own-1' },
  ]);
  expect(state.invoke.mock.calls).toEqual([
    ['other-pc', 'maker:shared-task', [{ action: 'close', sharedTaskId: 'own-2' }]],
    ['other-pc', 'maker:shared-task', [{ action: 'close', sharedTaskId: 'own-2' }]],
  ]);
});
it('keeps only failed shares after partial cancellation even when the next directory response is stale', async () => {
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'close' ? { closed: [], failed: [owned[0]] } : original(command));
  state.invoke.mockResolvedValue({ ok: true });
  open(); await closeAll(); click('closeAllAction');
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  click('closeAllKeep');
  fireEvent(window, new Event('focus'));
  await act(async () => {});
  expect(screen.getByText(owned[0].title)).toBeTruthy();
  expect(screen.queryByText(owned[1].title)).toBeNull();
  ownedItems = [owned[0], { ...owned[1], sharedTaskId: 'replacement' }];
  fireEvent(window, new Event('focus'));
  await screen.findByText(owned[1].title);
});

it.each(['account', 'unmount'])('stops the batch after %s invalidation', async invalidation => {
  let finish!: (value: unknown) => void;
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'close' ? new Promise(resolve => { finish = resolve; }) : original(command));
  open(); await closeAll(); click('closeAllAction');
  await act(async () => { if (invalidation === 'account') setDataOwnerGeneration('other'); else cleanup(); finish({ closed: ['own-1'], failed: [] }); });
  expect(state.account).not.toHaveBeenCalledWith({ action: 'close', sharedTaskId: 'own-2' });
  expect(state.openLink).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();
});
it('keeps the confirmed batch even when an earlier list response arrives late', async () => {
  let finish!: (value: unknown) => void; let reads = 0;
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'owned' && ++reads === 2 ? new Promise(resolve => { finish = resolve; }) : original(command));
  open(); await act(async () => {}); await closeAll();
  await act(async () => finish([{ ...owned[0], sharedTaskId: 'new-share', title: 'New Task' }]));
  expect(visibleText('New Task')).toHaveLength(0);
  click('closeAllAction'); await waitFor(() => expect(toast.success).toHaveBeenCalled());
  expect(state.account).not.toHaveBeenCalledWith({ action: 'close', sharedTaskId: 'new-share' });
});
it('shows join success before opening the existing remote task', async () => {
  const close = open(); fill(); await screen.findByText('sharedTask.joinedTitle:' + joinedTask.title);
  expect(state.openLink).not.toHaveBeenCalled(); expect(screen.queryByLabelText('sharedTask.invitation')).toBeNull();
  click('enterTask'); await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(state.invoke).toHaveBeenCalledWith(sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId), 'local-db:sessions:get', [joinedTask.sessionId]);
});
it('provides joined management from the success screen', async () => {
  open(); fill(); await screen.findByText('sharedTask.joinedTitle:' + joinedTask.title); click('viewJoined');
  await screen.findByRole('button', { name: joinedTask.title }); expect(screen.getByRole('button', { name: 'sharedTask.leaveShort' })).toBeTruthy();
});
it.each(['owned', 'joined'] as const)('shows retry rather than a false empty %s list', async kind => {
  const original = state.account.getMockImplementation()!;
  let fail = true;
  state.account.mockImplementation(command => { if (command.action === (kind === 'owned' ? 'owned' : 'list') && fail) return Promise.reject(new Error('offline')); return original(command); });
  open(); tab(kind); await screen.findByText(kind === 'owned' ? 'sharedTask.ownedLoadFailed' : 'sharedTask.joinedLoadFailed');
  expect(screen.queryByText(kind === 'owned' ? 'sharedTask.ownedEmptyTitle' : 'sharedTask.joinedEmptyTitle')).toBeNull();
  fail = false; click('retryAction'); await waitFor(() => expect(screen.queryByText(kind === 'owned' ? 'sharedTask.ownedLoadFailed' : 'sharedTask.joinedLoadFailed')).toBeNull());
});
it.each([false, true])('opens a joined task by its title, reusing a mirror when available (%s)', async mirrored => {
  if (mirrored) state.getSessions.mockReturnValue([{ id: joinedTask.sessionId, deviceLinkDeviceId: sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId) }]);
  const close = open(); tab('joined'); fireEvent.click(await screen.findByRole('button', { name: joinedTask.title }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  if (mirrored) { expect(state.openLink).not.toHaveBeenCalled(); expect(state.setSessions).not.toHaveBeenCalled(); }
  else expect(state.openLink).toHaveBeenCalledWith(sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId));
});
it('cancels leaving without changing membership, then cleans up the confirmed peer', async () => {
  open(); tab('joined'); await screen.findByRole('button', { name: 'sharedTask.leaveShort' }); click('leaveShort');
  expect(screen.getAllByRole('dialog')).toHaveLength(1); click('leaveKeep');
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'leave' }));
  click('leaveShort'); click('leaveShort'); await screen.findByText('sharedTask.joinedEmptyTitle');
  expect(state.removeDevice).toHaveBeenCalledWith(sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId));
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'close' }));
});
it('keeps a failed leave confirmation available for retry', async () => {
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'leave' ? Promise.reject(new Error('offline')) : original(command));
  open(); tab('joined'); await screen.findByRole('button', { name: 'sharedTask.leaveShort' }); click('leaveShort'); click('leaveShort');
  await waitFor(() => expect(toast.error).toHaveBeenCalled()); expect(screen.getByRole('dialog', { name: 'sharedTask.leaveTitle' })).toBeTruthy();
  expect(state.removeDevice).not.toHaveBeenCalled(); click('leaveKeep'); expect(screen.getByRole('button', { name: joinedTask.title })).toBeTruthy();
});
it('ignores discovery from the previous account', async () => {
  let finish!: (value: unknown) => void;
  const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'list' ? new Promise(resolve => { finish = resolve; }) : original(command));
  open(); tab('joined'); await act(async () => { setDataOwnerGeneration('other'); finish([joinedTask]); });
  expect(screen.queryByRole('button', { name: joinedTask.title })).toBeNull();
});
it('does not clean up a new account after a late leave response', async () => {
  let finish!: (value: unknown) => void; const original = state.account.getMockImplementation()!;
  state.account.mockImplementation(command => command.action === 'leave' ? new Promise(resolve => { finish = resolve; }) : original(command));
  open(); tab('joined'); await screen.findByRole('button', { name: 'sharedTask.leaveShort' }); click('leaveShort'); click('leaveShort');
  await act(async () => { setDataOwnerGeneration('other'); finish({}); });
  expect(state.removeDevice).not.toHaveBeenCalled(); expect(state.closeLink).not.toHaveBeenCalled();
});

it('joins and enters an incoming invitation only once', async () => {
  const close = vi.fn();
  const invitation = 'https://relay.example.test/shared-task/join#' + 'A'.repeat(43);
  const view = render(<MemoryRouter><JoinSharedTaskDialog open initialInvitation={invitation} onOpenChange={close} /></MemoryRouter>);
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  view.rerender(<MemoryRouter><JoinSharedTaskDialog open initialInvitation={invitation} onOpenChange={close} /></MemoryRouter>);
  expect(state.account.mock.calls.filter(([command]) => command.action === 'join')).toHaveLength(1);
  expect(state.openLink).toHaveBeenCalledTimes(1);
});
it('does not carry an incoming invitation into another account', async () => {
  const close = vi.fn();
  const invitation = 'https://relay.example.test/shared-task/join#' + 'A'.repeat(43);
  const original = state.account.getMockImplementation()!;
  let finish!: (value: unknown) => void;
  state.account.mockImplementation(command => command.action === 'join' ? new Promise(resolve => { finish = resolve; }) : original(command));
  const view = render(<MemoryRouter><JoinSharedTaskDialog open initialInvitation={invitation} onOpenChange={close} /></MemoryRouter>);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await act(async () => {
    setDataOwnerGeneration('other');
    view.rerender(<MemoryRouter><JoinSharedTaskDialog open initialInvitation={invitation} onOpenChange={close} /></MemoryRouter>);
    finish({ sharedTaskId: joinedTask.sharedTaskId });
  });
  expect(state.openLink).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect((screen.getByLabelText('sharedTask.invitation') as HTMLInputElement).value).toBe('');
});

it.each(['during request', 'during cooldown'])('preserves a tab refresh %s until vault recovery', async timing => {
  vi.useFakeTimers();
  const emitVault = mockSharingVaultState();
  const background = Promise.withResolvers<unknown>();
  const original = state.account.getMockImplementation()!;
  let attempts = 0;
  state.account.mockImplementation(command =>
    command.action === 'owned' && ++attempts === 2 ? background.promise : original(command));
  state.rawSessions.mockReturnValue([]);
  let probes = 0;
  state.invoke.mockImplementation(async (peer: string, _channel: string, [id]: [string]) => {
    if (peer === 'other-pc' && ++probes === 1) throw new Error('[DEVICE_LINK_REMOTE_DISABLED] disabled');
    return { id, source: 'desktop' };
  });
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(attempts).toBe(2);
  expect(probes).toBe(1);
  expect(screen.queryByText(owned[1].title)).toBeNull();
  await act(async () => { emitVault(true); });
  if (timing === 'during request') tab('owned');
  await act(async () => { background.reject(new Error('AGENT_NET_SHARING_VAULT_UNREADABLE')); });
  if (timing === 'during cooldown') tab('owned');
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(attempts).toBe(2);
  await act(async () => { emitVault(false); });
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(attempts).toBe(3);
  expect(probes).toBe(2);
  expect(screen.getByText(owned[1].title)).toBeTruthy();
});

it('re-runs an explicit bypass refresh queued while a background list poll is in flight', async () => {
  vi.useFakeTimers();
  state.rawSessions.mockReturnValue([]);
  let remoteDisabled = true;
  state.invoke.mockImplementation(async (peer: string, _channel: string, [sessionId]: [string]) => {
    if (peer === 'other-pc' && remoteDisabled) {
      throw new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control disabled');
    }
    return { id: sessionId, source: 'desktop' };
  });
  let finishBgOwned!: (value: unknown) => void;
  let ownedCalls = 0;
  state.account.mockImplementation(async ({ action }: { action: string }) => {
    if (action === 'owned') {
      ownedCalls++;
      if (ownedCalls === 2) return new Promise(resolve => { finishBgOwned = resolve; });
      return ownedItems;
    }
    if (action === 'list') return joinedItems;
    return {};
  });

  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(state.invoke.mock.calls.filter(([peer]) => peer === 'other-pc')).toHaveLength(1);
  expect(screen.queryByText(owned[1].title)).toBeNull();

  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(finishBgOwned).toBeTypeOf('function');

  remoteDisabled = false;
  fireEvent.click(screen.getByRole('tab', { name: /sharedTask\.tabOwned/ }));

  await act(async () => {
    finishBgOwned(ownedItems);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(state.invoke.mock.calls.filter(([peer]) => peer === 'other-pc')).toHaveLength(2);
  expect(screen.getByText(owned[1].title)).toBeTruthy();
});

it('keeps the takeover lists when the older standby list promises reject after the newer lists load', async () => {
  const oldOwned = Promise.withResolvers<unknown>();
  const oldJoined = Promise.withResolvers<unknown>();
  let change: (value: { standby: boolean }) => void = vi.fn();
  window.electronAPI.deviceLink.onOwnershipChanged = listener => { change = listener; return vi.fn(); };
  let phase: 'old' | 'new' = 'old';
  state.account.mockImplementation(async ({ action }) => {
    if (action === 'settings') return { guestDelegation: false };
    if (phase === 'old') return action === 'owned' ? oldOwned.promise : oldJoined.promise;
    return action === 'owned' ? ownedItems : joinedItems;
  });
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await waitFor(() => {
    expect(state.account).toHaveBeenCalledWith({ action: 'owned' });
    expect(state.account).toHaveBeenCalledWith({ action: 'list' });
  });
  await act(async () => change({ standby: true }));
  expect(screen.getByText('settings.devices.standbyHint')).toBeTruthy();

  ownedItems = [{ ...owned[0], title: 'Fresh Own Task' }];
  joinedItems = [{ ...joinedTask, title: 'Fresh Joined Task' }];
  phase = 'new';
  await act(async () => change({ standby: false }));
  await screen.findByRole('button', { name: 'Fresh Own Task' });
  await act(async () => {
    oldOwned.reject(new Error('offline'));
    oldJoined.reject(new Error('offline'));
  });
  await screen.findByRole('button', { name: 'Fresh Own Task' });
  expect(screen.queryByText('sharedTask.ownedLoadFailed')).toBeNull();
  tab('joined');
  await screen.findByRole('button', { name: 'Fresh Joined Task' });
  expect(screen.queryByText('sharedTask.joinedLoadFailed')).toBeNull();
});

it('explains local standby when joining instead of suggesting retry', async () => {
  state.account.mockImplementation(async ({ action }) => {
    if (action === 'join') throw new Error('[DEVICE_LINK_STANDBY] another instance owns the link');
    return [];
  });
  open(); fill();
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.devices.standbyHint'));
  expect(toast.error).not.toHaveBeenCalledWith('sharedTask.retry');
});

it.each(['owned', 'joined', 'get'] as const)('backs off automatic %s refresh after an unreadable vault', async kind => {
  vi.useFakeTimers();
  const emitVault = mockSharingVaultState();
  const action = kind === 'joined' ? 'list' : kind;
  const session = kind === 'get' ? {
    id: joinedTask.sessionId, title: joinedTask.title,
    deviceLinkDeviceId: sharedTaskHostPeer(joinedTask.sharedTaskId, joinedTask.hostDeviceId),
  } as import('@/lib/ccAgent.types').Session : undefined;
  state.account.mockImplementation(async command => {
    if (command.action === action) throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
    return [];
  });
  render(<MemoryRouter><SharedTaskDialog open session={session} presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await act(async () => { emitVault(true); });
  if (kind === 'joined') tab('joined');
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const attempts = () => state.account.mock.calls.filter(([command]) => command.action === action).length;
  expect(attempts()).toBe(1);
  fireEvent(window, new Event('focus'));
  await act(async () => { await vi.advanceTimersByTimeAsync(295_000); });
  expect(attempts()).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(attempts()).toBe(2);
  await act(async () => { click('retryAction'); });
  expect(attempts()).toBe(3);
});

it.each([true, false])('recovers both settings lists after vault errors (flagged: %s)', async flagged => {
  vi.useFakeTimers();
  const emitVault = mockSharingVaultState();
  const error = new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
  state.account.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
  render(<MemoryRouter><SharedTaskDialog open presentation="settings" onOpenChange={vi.fn()} /></MemoryRouter>);
  await act(async () => { emitVault(flagged); });
  expect(screen.getByText('sharedTask.ownedLoadFailed')).toBeTruthy();
  if (flagged) {
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(state.account.mock.calls.map(([command]) => command.action)).toEqual(['owned', 'list', 'settings']);
    await act(async () => { emitVault(false); });
  }
  await act(async () => { fireEvent(window, new Event('focus')); });
  expect(screen.getByText(owned[0].title)).toBeTruthy();
  await act(async () => { tab('joined'); });
  expect(screen.getByText(joinedTask.title)).toBeTruthy();
});

it('explains the Worker restriction on guest messages before sharing', async () => {
  state.host.mockResolvedValue({ available: true, detail: null });
  const session = { id: 'new-task', title: 'New task', source: 'desktop' } as Session;
  render(<MemoryRouter><SharedTaskDialog open session={session} onOpenChange={vi.fn()} /></MemoryRouter>);
  await screen.findByText('sharedTask.open');
  expect(screen.getByText(/持有邀请链接/).textContent).toContain('访客的消息沿用房主为任务选择的权限设置，包括完全访问');
  expect(screen.getByText(/持有邀请链接/).textContent).toContain('访客的消息不能触发 Agent 向 Worker 派活');
});
