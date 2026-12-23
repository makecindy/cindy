// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../botStore', () => ({ useBotProfiles: () => [] }));
vi.mock('../BotRosterView', () => ({ BotRosterView: () => null }));
vi.mock('../ChatInviteDialog', () => ({ ChatInviteDialog: () => null }));
import { BotCreateMenu } from '../BotCreateMenu';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const status = vi.fn(), create = vi.fn(), list = vi.fn();
let place: ReturnType<typeof useLocation>;
function Where() { place = useLocation(); return null; }
const tree = (key: string) => <MemoryRouter key={key} initialEntries={['/start']}><BotCreateMenu /><Routes><Route path="*" element={<Where />} /></Routes></MemoryRouter>;
const submit = () => screen.getByRole('button', { name: 'bots.groupChat.create.submit' }) as HTMLButtonElement;
const cancel = () => screen.getByRole('button', { name: 'bots.cancel' }) as HTMLButtonElement;
const deferred = <T,>() => { let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
async function open() {
  const view = render(tree('a'));
  fireEvent.keyDown(screen.getByRole('button', { name: 'bots.list.createMenu' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.create.title' }));
  await screen.findByRole('dialog');
  return view;
}
async function named() { const view = await open(); await waitFor(() => expect(submit().disabled).toBe(false)); fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Synthetic' } }); return view; }
beforeEach(() => {
  setDataOwnerGeneration('owner-a', getDataOwnerGeneration().generation + 1);
  status.mockReset().mockResolvedValue({ enabled: true, connected: true });
  create.mockReset().mockResolvedValue({ ok: true, groupId: 'g1' });
  list.mockReset().mockResolvedValue({ ok: true, groups: [] });
  (window as any).electronAPI = { maker: { listBotGroups: list, createBotGroup: create, chatServer: { status } } };
});
afterEach(cleanup);

it('finishes the group service check after the same account recovers its session', async () => {
  const pending = deferred<unknown>(); status.mockReturnValueOnce(pending.promise);
  await open();
  expect(submit().disabled).toBe(true);
  act(() => setDataOwnerGeneration('owner-a'));
  await act(async () => pending.resolve({ enabled: true }));
  await waitFor(() => expect(submit().disabled).toBe(false));
  expect(status).toHaveBeenCalledTimes(2);
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
});

it('enters a created group when the same account recovers its session before the receipt', async () => {
  const pending = deferred<unknown>(); create.mockReturnValue(pending.promise);
  await named(); fireEvent.click(submit());
  act(() => setDataOwnerGeneration('owner-a'));
  await act(async () => pending.resolve({ ok: true, groupId: 'late' }));
  await waitFor(() => expect(place.pathname).toBe('/bots/groups/late'));
  expect(place.state).toEqual({ openGroupInviteMenu: { groupId: 'late', owner: getDataOwnerGeneration() } });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(create).toHaveBeenCalledTimes(1);
});

it.each(['returned', 'thrown'])('explains a %s failure after the same account recovers its session', async kind => {
  const pending = deferred<unknown>(); create.mockReturnValue(pending.promise);
  await named(); fireEvent.click(submit());
  act(() => setDataOwnerGeneration('owner-a'));
  await act(async () => kind === 'returned'
    ? pending.resolve({ ok: false, errorCode: 'CHAT_UNAVAILABLE', message: '' }) : pending.reject(new Error('offline')));
  expect((await screen.findByRole('alert')).textContent).toBe(kind === 'returned' ? 'bots.groupChat.errors.chatUnavailable' : 'bots.groupChat.create.failed');
  expect(screen.getByRole('textbox')).toHaveProperty('value', 'Synthetic');
  expect(place.pathname).toBe('/start');
});

it.each(['another account', 'a remounted original account'])('ignores a late receipt for %s', async target => {
  const pending = deferred<unknown>(); create.mockReturnValue(pending.promise);
  const view = await named(); fireEvent.click(submit());
  act(() => setDataOwnerGeneration('owner-b'));
  if (target === 'a remounted original account') {
    view.rerender(tree('b'));
    act(() => setDataOwnerGeneration('owner-a')); view.rerender(tree('c'));
  }
  list.mockClear();
  await act(async () => { pending.resolve({ ok: true, groupId: 'late' }); await pending.promise; });
  expect(place.pathname).toBe('/start');
  expect(list).not.toHaveBeenCalled();
});

it.each(['owner-b', null])('ignores a receipt across an intervening change to %s without a remount', async changed => {
  const pending = deferred<unknown>(); create.mockReturnValue(pending.promise);
  await named(); fireEvent.click(submit());
  act(() => {
    setDataOwnerGeneration(changed);
    setDataOwnerGeneration('owner-a');
  });
  list.mockClear();
  await act(async () => { pending.resolve({ ok: true, groupId: 'late' }); await pending.promise; });
  expect(place.pathname).toBe('/start');
  expect(list).not.toHaveBeenCalled();
});

it('ignores the creation receipt once the original dialog is unmounted', async () => {
  const pending = deferred<unknown>(); create.mockReturnValue(pending.promise);
  const view = await named(); fireEvent.click(submit());
  view.unmount();
  list.mockClear();
  await act(async () => { pending.resolve({ ok: true, groupId: 'late' }); await pending.promise; });
  expect(list).not.toHaveBeenCalled();
});

it('submits a name-only group once and holds cancel until the receipt', async () => {
  const pending = deferred<unknown>(); create.mockReturnValue(pending.promise);
  await named(); const form = submit().closest('form')!;
  fireEvent.submit(form); fireEvent.submit(form);
  expect(cancel()).toHaveProperty('disabled', true);
  expect(create.mock.calls).toEqual([[{ name: 'Synthetic', botIds: [] }]]);
  await act(async () => pending.resolve({ ok: true, groupId: 'g1' }));
  await waitFor(() => expect(place.pathname).toBe('/bots/groups/g1'));
});
