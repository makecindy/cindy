// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_PEER_INBOX_PREFERENCES, type PeerInboxSnapshot } from '@/../shared/peerInbox';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MemoryRouter } from 'react-router-dom';
import { usePeerInbox } from '../usePeerInbox';
import { PeerInboxBell } from '../PeerInboxBell';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

const requests: Array<(snapshot: PeerInboxSnapshot) => void> = [];
const send = vi.fn(async () => ({ ok: true, data: null }));
const snapshot = (unseen: number): PeerInboxSnapshot => ({
  available: true, handlesHere: true, preferences: DEFAULT_PEER_INBOX_PREFERENCES,
  settings: { enabled: true, deviceId: 'local', thisDevice: 'local', revision: 1, seenAt: null, unseen },
  messages: [], people: {}, contacts: [], sessions: {}, processing: [], capped: [],
});
beforeEach(() => {
  requests.length = 0; send.mockClear();
  setDataOwnerGeneration('A', 1);
  vi.stubGlobal('electronAPI', {
    getPeerInboxSnapshot: () => new Promise(resolve => requests.push(resolve)),
    onPeerInboxChanged: () => () => undefined,
    runPeerInboxAction: send,
  });
});
afterEach(() => { cleanup(); setDataOwnerGeneration(null); vi.unstubAllGlobals(); });
const resolve = async (request: (value: PeerInboxSnapshot) => void, unseen: number) => {
  await act(async () => { request(snapshot(unseen)); });
};

it('clears the previous account and ignores its late snapshot and seen action', async () => {
  const { result } = renderHook(() => usePeerInbox());
  const oldAct = result.current.act;
  const late = requests.shift()!;
  act(() => { setDataOwnerGeneration(null, 1); setDataOwnerGeneration('B', 2); });
  expect(result.current.snapshot).toBeNull();
  const next = requests.shift()!;
  await resolve(late, 9);
  expect(result.current.snapshot).toBeNull();
  await act(async () => { await oldAct({ kind: 'seen' }); });
  expect(send).not.toHaveBeenCalled();
  await resolve(next, 0);
  expect(result.current.snapshot?.settings?.unseen).toBe(0);
});

it('rejects a pre-boundary response when rollback restores the same owner generation', async () => {
  const { result } = renderHook(() => usePeerInbox());
  const late = requests.shift()!;
  act(() => { setDataOwnerGeneration(null, 1); setDataOwnerGeneration('A', 1); });
  const next = requests.shift()!;
  await resolve(late, 9);
  expect(result.current.snapshot).toBeNull();
  await resolve(next, 2);
  expect(result.current.snapshot?.settings?.unseen).toBe(2);
});

it('removes the old unread bell during a switch and displays only the new owner snapshot', async () => {
  render(<MemoryRouter><PeerInboxBell /></MemoryRouter>);
  await resolve(requests.shift()!, 3);
  expect(screen.getByRole('button', { name: 'peerInbox.title' }).getAttribute('aria-description')).toBe('peerInbox.bell.new');
  act(() => { setDataOwnerGeneration(null, 1); });
  expect(screen.queryByRole('button', { name: 'peerInbox.title' })).toBeNull();
  act(() => { setDataOwnerGeneration('B', 2); });
  await resolve(requests.shift()!, 0);
  expect(screen.getByRole('button', { name: 'peerInbox.title' }).getAttribute('aria-description')).toBeNull();
});

it('discards a completed action from the old owner without refreshing the new owner', async () => {
  const { result } = renderHook(() => usePeerInbox());
  await resolve(requests.shift()!, 1);
  let complete!: (value: { ok: true; data: null }) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const pending = result.current.act({ kind: 'seen' });
  act(() => { setDataOwnerGeneration(null, 1); setDataOwnerGeneration('B', 2); });
  await resolve(requests.shift()!, 0);
  await act(async () => {
    complete({ ok: true, data: null });
    expect(await pending).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });
  expect(requests).toHaveLength(0);
});