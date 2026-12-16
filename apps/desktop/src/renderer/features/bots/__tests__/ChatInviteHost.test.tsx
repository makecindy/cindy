// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatInviteHost, reportMalformedChatInvite, requestChatInvite, requestPublicGroup } from '../ChatInviteHost';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { HiddenChatGroupsDialog } from '../HiddenChatGroupsDialog';
import { createIpcError } from '../../../../shared/ipc-errors';

const api = vi.hoisted(() => ({ previewInvite: vi.fn(), acceptInvite: vi.fn(), status: vi.fn(), hiddenGroups: vi.fn() }));
const store = vi.hoisted(() => ({ listBotGroups: vi.fn(), refreshBotGroups: vi.fn(), listed: [] as { id: string }[] }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../botGroupStore', () => ({
  refreshBotGroups: store.refreshBotGroups,
  getBotGroupListSnapshot: () => ({ groups: store.listed }),
}));
const hiddenRoom = '00000000-0000-4000-8000-000000000021';
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn() } }));
const token = 'synthetic-invitation-'.padEnd(43, 'a');
const link = `cindy://chat-invite/${token}`;
const k = (name: string) => `bots.groupChat.server.${name}`;
function Location() { return <p data-testid="location">{useLocation().pathname}</p>; }
function mount() {
  return render(<StrictMode><MemoryRouter><ChatInviteHost /><Location /></MemoryRouter></StrictMode>);
}
async function retry() { await act(async () => { fireEvent.click(screen.getByRole('button', { name: k('retryInvite') })); }); }
beforeEach(() => {
  api.status.mockResolvedValue({ personalMask: false });
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a');
  api.previewInvite.mockResolvedValue({ ok: true, groupId: 'room', name: 'Invited group', inviterName: 'Host', joined: false });
  api.acceptInvite.mockResolvedValue({ ok: true, groupId: 'room' });
  api.hiddenGroups.mockResolvedValue({ ok: true, groups: [] });
  store.listed = [];
  store.listBotGroups.mockReset();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { chatServer: api, listBotGroups: store.listBotGroups } } });
});
afterEach(async () => {
  cleanup();
  await act(async () => { mount(); });
  while (screen.queryByRole('dialog')) {
    fireEvent.click(screen.queryByRole('button', { name: 'bots.close' }) ?? screen.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
  }
  cleanup();
});

it('keeps an invitation until the authenticated host mounts, previews it without a paste field and requires explicit acceptance', async () => {
  requestChatInvite(token);
  mount();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe(k('loadingInvite'));
  expect(screen.getByRole('button', { name: 'bots.close' }).hasAttribute('disabled')).toBe(false);
  await screen.findByText('Invited group');
  expect(api.previewInvite).toHaveBeenCalledExactlyOnceWith({ link });
  expect(api.acceptInvite).not.toHaveBeenCalled();
  act(() => requestChatInvite(token));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(api.previewInvite).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: k('accept') }));
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/bots/groups/room'));
  expect(api.acceptInvite).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  ['FORBIDDEN', 'notAllowed'],
  ['AUTH_REQUIRED', 'loginRequired'],
  ['HOST_NOT_READY', 'requestFailed'],
])('retains the target after %s and reloads it on request', async (errorCode, message) => {
  api.previewInvite.mockResolvedValueOnce({ ok: false, errorCode });
  requestChatInvite(token); mount();
  expect((await screen.findByRole('alert')).textContent).toBe(k(message));
  expect(screen.queryByRole('button', { name: k('accept') })).toBeNull();
  await retry(); await screen.findByText('Invited group');
  expect(api.previewInvite).toHaveBeenLastCalledWith({ link });
  expect(api.acceptInvite).not.toHaveBeenCalled();
});

it.each(['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', 'INVALID_INPUT'])('explains an unusable invitation (%s) without offering to accept or reload it', async errorCode => {
  api.previewInvite.mockResolvedValueOnce({ ok: false, errorCode });
  requestChatInvite(token); mount();
  expect((await screen.findByRole('alert')).textContent).toBe(k('invalidInvite'));
  expect(screen.queryByRole('button', { name: k('accept') })).toBeNull();
  expect(screen.queryByRole('button', { name: k('retryInvite') })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.acceptInvite).not.toHaveBeenCalled();
});

it('opens an already joined group directly without accepting again', async () => {
  api.previewInvite.mockResolvedValue({ ok: true, groupId: 'room', name: 'Invited group', inviterName: 'Host', joined: true });
  requestChatInvite(token); mount();
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/bots/groups/room'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.acceptInvite).not.toHaveBeenCalled();
});

const unhide = () => screen.findByRole('button', { name: 'bots.list.unhideNamed' });
const cancelHidden = () => fireEvent.click(screen.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
const hiddenActions = () => api.hiddenGroups.mock.calls.map(([action]) => action);
function hideInvited(revision = 7, extra: Record<string, unknown> = {}) {
  api.previewInvite.mockResolvedValue({ ok: true, groupId: hiddenRoom, name: 'Invited group', inviterName: 'Host', joined: true });
  api.hiddenGroups.mockResolvedValue({ ok: true, groups: [
    { id: 'other-room', name: 'Other hidden group', revision: 2 }, { id: hiddenRoom, name: 'Invited group', revision, ...extra },
  ] });
}

it('offers only the hidden joined group for an explicit restore and opens it after the restore succeeds', async () => {
  hideInvited();
  api.previewInvite.mockResolvedValue({ ok: true, groupId: hiddenRoom, name: 'Invited group', joined: true, publicAddress: 'cindy', expiresAt: null, reusable: true });
  requestPublicGroup('cindy'); mount();
  const button = await unhide();
  expect(screen.getByRole('heading').textContent).toBe('bots.groupChat.lifecycle.hiddenGroups');
  expect(screen.getByText('Invited group')).toBeTruthy();
  expect(screen.queryByText('Other hidden group')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'bots.list.unhideNamed' })).toHaveLength(1);
  expect(hiddenActions()).toEqual([{ type: 'list' }]);
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toBe('/');
  api.hiddenGroups.mockResolvedValueOnce({ ok: true, groups: [] });
  await act(async () => { fireEvent.click(button); fireEvent.click(button); });
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(hiddenActions()).toEqual([{ type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }]);
  expect(store.refreshBotGroups).toHaveBeenCalledOnce();
  expect(api.acceptInvite).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('changes nothing for an external link when the hidden group is offered but never restored', async () => {
  hideInvited();
  vi.useFakeTimers();
  try {
    await act(async () => { requestChatInvite(token); mount(); });
    expect(screen.getByRole('button', { name: 'bots.list.unhideNamed' })).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(hiddenActions()).toEqual([{ type: 'list' }]);
    cancelHidden();
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(hiddenActions()).toEqual([{ type: 'list' }]);
    expect(store.refreshBotGroups).not.toHaveBeenCalled();
    expect(api.acceptInvite).not.toHaveBeenCalled();
    expect(screen.getByTestId('location').textContent).toBe('/');
  } finally {
    vi.useRealTimers();
  }
});

it('does not restore after the account changed while the hidden group was offered', async () => {
  hideInvited();
  requestChatInvite(token); mount();
  const button = await unhide();
  setDataOwnerGeneration('owner-b');
  await act(async () => { fireEvent.click(button); });
  expect(hiddenActions()).toEqual([{ type: 'list' }]);
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toBe('/');
  cancelHidden();
});

it('reopens a joined group that is already shown without touching hidden groups', async () => {
  api.previewInvite.mockResolvedValue({ ok: true, groupId: 'room', name: 'Invited group', inviterName: 'Host', joined: true });
  store.listed = [{ id: 'room' }];
  requestChatInvite(token); mount();
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/bots/groups/room'));
  expect(api.hiddenGroups).not.toHaveBeenCalled();
});

it('opens a joined group directly when hidden groups are unsupported', async () => {
  api.previewInvite.mockResolvedValue({ ok: true, groupId: hiddenRoom, name: 'Invited group', inviterName: 'Host', joined: true });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { chatServer: { ...api, hiddenGroups: undefined } } } });
  requestChatInvite(token); mount();
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(api.hiddenGroups).not.toHaveBeenCalled();
});

it('leaves a hidden dissolved group hidden and does not check hidden groups before joining a new group', async () => {
  api.previewInvite.mockResolvedValueOnce({ ok: true, groupId: hiddenRoom, name: 'Closed', inviterName: 'Host', joined: true });
  api.hiddenGroups.mockResolvedValue({ ok: true, groups: [{ id: hiddenRoom, name: 'Closed', revision: 4, dissolvedAt: '2026-12-01T00:00:00Z' }] });
  requestChatInvite(token); const view = mount();
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(hiddenActions()).toEqual([{ type: 'list' }]);
  view.unmount(); api.hiddenGroups.mockClear();
  requestChatInvite('c'.repeat(43)); mount();
  fireEvent.click(await screen.findByRole('button', { name: k('accept') }));
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/bots/groups/room'));
  expect(api.acceptInvite).toHaveBeenCalledTimes(1);
  expect(api.hiddenGroups).not.toHaveBeenCalled();
});

it('opens a joined group that is missing from the hidden group list', async () => {
  api.previewInvite.mockResolvedValue({ ok: true, groupId: hiddenRoom, name: 'Invited group', inviterName: 'Host', joined: true });
  api.hiddenGroups.mockResolvedValue({ ok: true, groups: [{ id: 'other-room', name: 'Other hidden group', revision: 2 }] });
  requestChatInvite(token); mount();
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(hiddenActions()).toEqual([{ type: 'list' }]);
  expect(screen.queryByText('Other hidden group')).toBeNull();
});

it('still opens the joined group when the hidden group check fails', async () => {
  api.previewInvite.mockResolvedValue({ ok: true, groupId: hiddenRoom, name: 'Invited group', inviterName: 'Host', joined: true });
  api.hiddenGroups.mockResolvedValue({ ok: false, errorCode: 'LIFECYCLE_UNAVAILABLE' });
  requestChatInvite(token); mount();
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(hiddenActions()).toEqual([{ type: 'list' }]);
});

it('does not offer or restore from a hidden group list that arrives after the invitation was dismissed', async () => {
  let finish!: (result: unknown) => void;
  api.previewInvite.mockResolvedValue({ ok: true, groupId: hiddenRoom, name: 'Invited group', inviterName: 'Host', joined: true });
  api.hiddenGroups.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  requestChatInvite(token); mount();
  await waitFor(() => expect(api.hiddenGroups).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(async () => finish({ ok: true, groups: [{ id: hiddenRoom, name: 'Invited group', revision: 7 }] }));
  expect(hiddenActions()).toEqual([{ type: 'list' }]);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toBe('/');
});

it('does not offer an old account hidden group list after the account changed', async () => {
  let finish!: (result: unknown) => void;
  api.previewInvite.mockResolvedValue({ ok: true, groupId: hiddenRoom, name: 'Invited group', inviterName: 'Host', joined: true });
  api.hiddenGroups.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  requestChatInvite(token); mount();
  await waitFor(() => expect(api.hiddenGroups).toHaveBeenCalledTimes(1));
  setDataOwnerGeneration('owner-b');
  await act(async () => finish({ ok: true, groups: [{ id: hiddenRoom, name: 'Invited group', revision: 7 }] }));
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(hiddenActions()).toEqual([{ type: 'list' }, { type: 'list' }]);
  expect(api.previewInvite).toHaveBeenCalledTimes(2);
});

it.each([
  ['refuses', () => api.hiddenGroups.mockRejectedValueOnce(new Error('[OWNER_CHANGED]'))],
  ['reports an error', () => api.hiddenGroups.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_FAILED' })],
])('opens the joined group without restoring when the hidden group list %s', async (_name, arrange) => {
  api.previewInvite.mockResolvedValue({ ok: true, groupId: hiddenRoom, name: 'Invited group', inviterName: 'Host', joined: true });
  arrange();
  requestChatInvite(token); mount();
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(hiddenActions()).toEqual([{ type: 'list' }]);
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
});

it('keeps the offer with the existing conflict error and a fresh row after a refused restore', async () => {
  hideInvited();
  requestChatInvite(token); mount();
  const button = await unhide();
  api.hiddenGroups.mockResolvedValueOnce({ ok: false, errorCode: 'REVISION_CONFLICT' });
  hideInvited(8);
  await act(async () => { fireEvent.click(button); });
  expect((await screen.findByRole('alert')).textContent).toBe('bots.groupChat.server.settings.conflict');
  await screen.findByRole('button', { name: 'bots.list.unhideNamed' });
  expect(hiddenActions()).toEqual([{ type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }, { type: 'list' }]);
  expect(screen.queryByText('Other hidden group')).toBeNull();
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  expect(api.acceptInvite).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toBe('/');
  cancelHidden();
  expect(screen.getByTestId('location').textContent).toBe('/');
});

it('keeps the offer when an unknown restore result could not be rechecked', async () => {
  hideInvited();
  requestChatInvite(token); mount();
  const button = await unhide();
  api.hiddenGroups.mockRejectedValueOnce(createIpcError('RESULT_UNKNOWN', 'The response was lost'))
    .mockRejectedValueOnce(createIpcError('DEVICE_LINK_TIMEOUT', 'Still offline'));
  await act(async () => { fireEvent.click(button); });
  expect((await screen.findByRole('alert')).textContent).toBe('bots.groupChat.lifecycle.restoreUnverified');
  expect(screen.getByRole('button', { name: 'commonUi.retry' })).toBeTruthy();
  expect(hiddenActions()).toEqual([{ type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }, { type: 'list' }]);
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  expect(api.acceptInvite).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toBe('/');
  cancelHidden();
  expect(screen.getByTestId('location').textContent).toBe('/');
});

it('offers the group again when a recheck shows an unknown restore did not happen', async () => {
  hideInvited();
  requestChatInvite(token); mount();
  const button = await unhide();
  api.hiddenGroups.mockRejectedValueOnce(createIpcError('RESULT_UNKNOWN', 'The response was lost'));
  await act(async () => { fireEvent.click(button); });
  await waitFor(() => expect(hiddenActions()).toEqual([
    { type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }, { type: 'list' },
  ]));
  expect(await unhide()).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toBe('/');
  cancelHidden();
});

it('stops offering a group that dissolved while the restore was pending', async () => {
  hideInvited();
  requestChatInvite(token); mount();
  const button = await unhide();
  api.hiddenGroups.mockResolvedValueOnce({ ok: false, errorCode: 'REVISION_CONFLICT' });
  hideInvited(8, { dissolvedAt: '2026-12-13T12:00:00Z' });
  await act(async () => { fireEvent.click(button); });
  expect((await screen.findByRole('alert')).textContent).toBe('bots.groupChat.server.settings.conflict');
  expect(screen.queryByRole('button', { name: 'bots.list.unhideNamed' })).toBeNull();
  expect(screen.queryByText('Other hidden group')).toBeNull();
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  expect(screen.getByTestId('location').textContent).toBe('/');
  cancelHidden();
});

async function restoreWithLostReply(recheck: unknown = { ok: true, groups: [{ id: 'other-room', name: 'Other hidden group', revision: 2 }] }) {
  hideInvited();
  requestChatInvite(token); mount();
  const button = await unhide();
  api.hiddenGroups.mockRejectedValueOnce(createIpcError('RESULT_UNKNOWN', 'The response was lost'));
  if (recheck instanceof Error) api.hiddenGroups.mockRejectedValueOnce(recheck);
  else api.hiddenGroups.mockResolvedValueOnce(recheck);
  await act(async () => { fireEvent.click(button); });
  await waitFor(() => expect(hiddenActions()).toEqual([
    { type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }, { type: 'list' },
  ]));
}

it('opens a restored group once a fresh visible listing confirms the lost reply', async () => {
  store.listBotGroups.mockResolvedValueOnce({ ok: true, groups: [{ id: 'other-room' }, { id: hiddenRoom }] });
  await restoreWithLostReply();
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(store.listBotGroups).toHaveBeenCalledOnce();
  expect(store.refreshBotGroups).toHaveBeenCalledOnce();
  expect(hiddenActions()).toEqual([{ type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }, { type: 'list' }]);
  expect(api.acceptInvite).not.toHaveBeenCalled();
});

it.each([
  ['left', { ok: true, groups: [{ id: 'other-room' }] }],
  ['dissolved', { ok: true, groups: [{ id: hiddenRoom, dissolvedAt: '2026-12-13T12:00:00Z' }] }],
  ['archived', { ok: true, groups: [{ id: hiddenRoom, archived: true }] }],
  ['unavailable', { ok: false, errorCode: 'PERMISSION_DENIED' }],
])('does not trust cached membership after a lost restore reply when the group is %s', async (_state, result) => {
  store.listBotGroups.mockImplementationOnce(async () => {
    store.listed = [{ id: hiddenRoom }];
    return result;
  });
  await restoreWithLostReply();
  expect((await screen.findByRole('alert')).textContent).toBe('bots.groupChat.lifecycle.restoreUnverified');
  expect(store.listBotGroups).toHaveBeenCalledOnce();
  expect(screen.getByTestId('location').textContent).toBe('/');
  expect(api.acceptInvite).not.toHaveBeenCalled();
  expect(hiddenActions()).toEqual([{ type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }, { type: 'list' }]);
  cancelHidden();
  expect(screen.getByTestId('location').textContent).toBe('/');
});

it.each(['hidden', 'visible'])('retries only reads when the %s listing failed after a lost reply', async phase => {
  const failure = createIpcError('DEVICE_LINK_TIMEOUT', 'Still offline');
  if (phase === 'visible') store.listBotGroups.mockRejectedValueOnce(failure);
  await restoreWithLostReply(phase === 'hidden' ? failure : undefined);
  expect((await screen.findByRole('alert')).textContent).toBe('bots.groupChat.lifecycle.restoreUnverified');
  expect(screen.getByTestId('location').textContent).toBe('/');
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  api.hiddenGroups.mockResolvedValueOnce({ ok: true, groups: [] });
  store.listBotGroups.mockResolvedValueOnce({ ok: true, groups: [{ id: hiddenRoom }] });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' })); });
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/bots/groups/${hiddenRoom}`));
  expect(hiddenActions()).toEqual([
    { type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }, { type: 'list' }, { type: 'list' },
  ]);
  expect(store.refreshBotGroups).toHaveBeenCalledOnce();
  expect(api.acceptInvite).not.toHaveBeenCalled();
});

it.each(['account change', 'close'])('ignores late confirmation after %s', async event => {
  let finish!: (result: unknown) => void;
  store.listBotGroups.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await restoreWithLostReply();
  await waitFor(() => expect(store.listBotGroups).toHaveBeenCalledOnce());
  if (event === 'account change') setDataOwnerGeneration('owner-b');
  else cancelHidden();
  await act(async () => finish({ ok: true, groups: [{ id: hiddenRoom }] }));
  expect(screen.getByTestId('location').textContent).toBe('/');
  expect(store.refreshBotGroups).not.toHaveBeenCalled();
  if (event === 'account change') cancelHidden();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the ordinary hidden groups dialog free of extra reads after a lost restore', async () => {
  api.hiddenGroups.mockResolvedValueOnce({ ok: true, groups: [{ id: hiddenRoom, name: 'Invited group', revision: 7 }] })
    .mockRejectedValueOnce(createIpcError('RESULT_UNKNOWN', 'The response was lost'))
    .mockResolvedValueOnce({ ok: true, groups: [] });
  render(<HiddenChatGroupsDialog onClose={vi.fn()} />);
  fireEvent.click(await unhide());
  await screen.findByText('bots.groupChat.lifecycle.hiddenGroupsEmpty');
  expect(hiddenActions()).toEqual([{ type: 'list' }, { type: 'restore', id: hiddenRoom, revision: 7 }, { type: 'list' }]);
  expect(store.refreshBotGroups).toHaveBeenCalledOnce();
  expect(store.listBotGroups).not.toHaveBeenCalled();
});

it('reports a malformed clicked link once, without contacting the service', async () => {
  reportMalformedChatInvite(); reportMalformedChatInvite();
  mount();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.getByRole('alert').textContent).toBe(k('malformedInvite'));
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: k('retryInvite') })).toBeNull();
  expect(api.previewInvite).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('lets the user dismiss an invitation while it is still loading', async () => {
  api.previewInvite.mockReturnValueOnce(new Promise(() => undefined));
  requestChatInvite(token); mount();
  await waitFor(() => expect(api.previewInvite).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('reads the invitation again when the same account moved to a newer data generation mid-request', async () => {
  let finish!: (result: unknown) => void;
  api.previewInvite.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  requestChatInvite(token); mount();
  await waitFor(() => expect(api.previewInvite).toHaveBeenCalledTimes(1));
  setDataOwnerGeneration('owner-a');
  await act(async () => finish({ ok: true, groupId: 'stale-room', name: 'Stale result', inviterName: 'Old', joined: false }));
  expect(screen.queryByText('Stale result')).toBeNull();
  await screen.findByText('Invited group');
  expect(api.previewInvite).toHaveBeenCalledTimes(2);
  expect(api.previewInvite).toHaveBeenLastCalledWith({ link });
  expect(api.acceptInvite).not.toHaveBeenCalled();
});

it('discards an old account preview while preserving its target through account selection', async () => {
  let finish!: (result: unknown) => void;
  api.previewInvite.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  requestChatInvite(token); const view = mount();
  await waitFor(() => expect(api.previewInvite).toHaveBeenCalledTimes(1));
  view.unmount(); setDataOwnerGeneration('owner-b');
  api.previewInvite.mockReturnValueOnce(new Promise(() => undefined));
  mount();
  await act(async () => finish({ ok: true, groupId: 'old-room', name: 'Private old result', inviterName: 'Old', joined: false }));
  expect(screen.queryByText('Private old result')).toBeNull();
  expect(screen.queryByRole('button', { name: k('accept') })).toBeNull();
  expect(api.previewInvite).toHaveBeenCalledTimes(2);
  expect(api.previewInvite).toHaveBeenLastCalledWith({ link });
  expect(api.acceptInvite).not.toHaveBeenCalled();
});

it('queues a second invite without replacing the current confirmation and reuses the id on retry', async () => {
  api.acceptInvite.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
  requestChatInvite(token); mount(); await screen.findByText('Invited group');
  act(() => requestChatInvite('b'.repeat(43)));
  expect(api.previewInvite).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: k('accept') }));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: k('accept') }));
  await waitFor(() => expect(api.previewInvite).toHaveBeenLastCalledWith({ link: `cindy://chat-invite/${'b'.repeat(43)}` }));
  expect(api.acceptInvite.mock.calls[0][0].clientId).toBe(api.acceptInvite.mock.calls[1][0].clientId);
});

it('keeps the dialog without an accept button when the invitation became unusable after preview', async () => {
  api.acceptInvite.mockResolvedValue({ ok: false, errorCode: 'INVITATION_NOT_FOUND' });
  requestChatInvite(token); mount(); await screen.findByText('Invited group');
  fireEvent.click(screen.getByRole('button', { name: k('accept') }));
  expect((await screen.findByRole('alert')).textContent).toBe(k('invalidInvite'));
  expect(screen.getByTestId('location').textContent).toBe('/');
  expect(screen.queryByRole('button', { name: k('accept') })).toBeNull();
  expect(screen.queryByRole('button', { name: k('retryInvite') })).toBeNull();
});

it('keeps the confirmation when acceptance is refused for this account', async () => {
  api.acceptInvite.mockResolvedValue({ ok: false, errorCode: 'FORBIDDEN' });
  requestChatInvite(token); mount(); await screen.findByText('Invited group');
  fireEvent.click(screen.getByRole('button', { name: k('accept') }));
  expect((await screen.findByRole('alert')).textContent).toBe(k('notAllowed'));
  expect(screen.getByTestId('location').textContent).toBe('/');
  expect(screen.getByText('Invited group')).toBeTruthy();
  expect(screen.getByRole('button', { name: k('accept') })).toBeTruthy();
});

it('ignores an old account acceptance result after logout and preserves a fresh confirmation for the new account', async () => {
  let finish!: (result: unknown) => void;
  api.acceptInvite.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  requestChatInvite(token); const view = mount(); await screen.findByText('Invited group');
  const accept = screen.getByRole('button', { name: k('accept') });
  fireEvent.click(accept); fireEvent.click(accept);
  expect(api.acceptInvite).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'bots.close' }).hasAttribute('disabled')).toBe(true);
  view.unmount(); setDataOwnerGeneration('owner-b'); mount();
  await act(async () => finish({ ok: true, groupId: 'old-room' }));
  expect(screen.getByTestId('location').textContent).toBe('/');
  await screen.findByText('Invited group');
  expect(api.acceptInvite).toHaveBeenCalledTimes(1);
});
