// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { DEFAULT_PEER_INBOX_PREFERENCES, type PeerInboxActionResult, type PeerInboxSnapshot } from '@/../shared/peerInbox';
import { PeerInboxPeople } from '../PeerInboxPeople';

const h = vi.hoisted(() => ({ action: vi.fn(), cards: [] as Array<(result: PeerInboxActionResult<{ token: string }>) => void> }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../usePeerInbox', () => ({ runPeerInboxAction: h.action }));
vi.mock('@/components/ui/toast', () => ({ toast: { success: vi.fn() } }));

const snapshot: PeerInboxSnapshot = {
  available: true,
  handlesHere: true,
  preferences: DEFAULT_PEER_INBOX_PREFERENCES,
  settings: { enabled: true, deviceId: 'local', thisDevice: 'local', revision: 1, seenAt: null, unseen: 0 },
  messages: [],
  people: {},
  contacts: [],
  sessions: {},
  processing: [],
  capped: [],
};

beforeEach(() => {
  h.cards.length = 0;
  h.action.mockReset().mockImplementation((action: { kind: string }) => {
    if (action.kind === 'card') {
      return new Promise<PeerInboxActionResult<{ token: string }>>(resolve => h.cards.push(resolve));
    }
    return Promise.resolve({ ok: true, data: [] });
  });
});

afterEach(() => cleanup());

const openAddPerson = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  await waitFor(() => expect(h.cards).toHaveLength(1));
};

it('shows a card failure and allows one guarded manual retry', async () => {
  render(<MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter>);
  await openAddPerson();

  await act(async () => h.cards.shift()!({ ok: false, code: 'FAILED' }));
  expect(await screen.findByText('peerInbox.error.FAILED')).toBeTruthy();

  const retry = screen.getByRole('button', { name: 'commonUi.retry' });
  fireEvent.click(retry);
  fireEvent.click(retry);
  await waitFor(() => expect(h.cards).toHaveLength(1));

  await act(async () => h.cards.shift()!({ ok: true, data: { token: 'TOKEN-B' } }));
  expect(await screen.findByText('TOKEN-B')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
});

it('keeps the card response live after StrictMode effect replay', async () => {
  render(<StrictMode><MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter></StrictMode>);
  await openAddPerson();

  await act(async () => h.cards.shift()!({ ok: true, data: { token: 'STRICTMODE-CARD' } }));
  expect(await screen.findByText('STRICTMODE-CARD')).toBeTruthy();
});

it('requests a fresh card when the failed dialog is reopened', async () => {
  render(<MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter>);
  await openAddPerson();

  await act(async () => h.cards.shift()!({ ok: false, code: 'FAILED' }));
  expect(await screen.findByText('peerInbox.error.FAILED')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  await waitFor(() => expect(h.cards).toHaveLength(1));
});

it('reuses a successful card when the same dialog is reopened', async () => {
  render(<MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter>);
  await openAddPerson();

  await act(async () => h.cards.shift()!({ ok: true, data: { token: 'SAME-CARD' } }));
  expect(await screen.findByText('SAME-CARD')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  expect(await screen.findByText('SAME-CARD')).toBeTruthy();
  expect(h.cards).toHaveLength(0);
});

it('does not issue a duplicate request while the first card request is pending', async () => {
  render(<MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter>);
  await openAddPerson();

  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  await screen.findByRole('dialog');
  expect(h.cards).toHaveLength(1);
});

it('ignores a late card response after the owner view is remounted', async () => {
  const first = render(<MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter>);
  await openAddPerson();
  first.unmount();

  render(<MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  await waitFor(() => expect(h.cards).toHaveLength(2));

  await act(async () => {
    h.cards.shift()!({ ok: true, data: { token: 'TOKEN-A' } });
    h.cards.shift()!({ ok: true, data: { token: 'TOKEN-B' } });
  });
  expect(await screen.findByText('TOKEN-B')).toBeTruthy();
  expect(screen.queryByText('TOKEN-A')).toBeNull();
});

it.each([
  ['ASCII', 'a'.repeat(65), 'a'.repeat(64)],
  ['emoji', '🙂'.repeat(33), '🙂'.repeat(32)],
])('keeps %s searches within the 64 UTF-16 unit boundary', async (_label, input, expected) => {
  render(<MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter>);
  const search = screen.getByRole('textbox', { name: 'peerInbox.people.search' }) as HTMLInputElement;

  fireEvent.change(search, { target: { value: input } });

  expect(search.value).toBe(expected);
  await waitFor(() => expect(h.action.mock.calls.some(([action]) => (
    action.kind === 'searchColleagues' && action.query === expected
  ))).toBe(true));
});

it('shows a search failure instead of reporting an empty people list and recovers', async () => {
  h.action.mockImplementation(async (action: { kind: string }) => {
    if (action.kind === 'searchColleagues') return { ok: false, code: 'OFFLINE' };
    return { ok: true, data: [] };
  });
  render(<MemoryRouter><PeerInboxPeople snapshot={snapshot} onBack={() => undefined} /></MemoryRouter>);

  expect(await screen.findByText('peerInbox.error.OFFLINE')).toBeTruthy();
  expect(screen.queryByText('peerInbox.people.emptyTitle')).toBeNull();

  h.action.mockImplementation(async (action: { kind: string }) => {
    if (action.kind === 'searchColleagues') return { ok: true, data: [{ id: 'colleague', name: 'Colleague', receiving: true }] };
    return { ok: true, data: [] };
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'peerInbox.people.search' }), { target: { value: 'colleague' } });
  expect((await screen.findAllByText('Colleague')).length).toBeGreaterThan(0);
});

it('does not render an outgoing contact again in colleagues', async () => {
  const outgoingSnapshot: PeerInboxSnapshot = {
    ...snapshot,
    contacts: [{
      id: 'outgoing', name: 'Alex', receiving: false, relation: 'outgoing', createdAt: '2026-12-22T00:00:00.000Z',
    }],
  };
  h.action.mockImplementation(async (action: { kind: string }) => {
    if (action.kind === 'searchColleagues') return { ok: true, data: [
      { id: 'outgoing', name: 'Alex', receiving: true },
      { id: 'remote-only', name: 'Remote colleague', receiving: true },
    ] };
    return { ok: true, data: [] };
  });
  render(<MemoryRouter><PeerInboxPeople snapshot={outgoingSnapshot} onBack={() => undefined} /></MemoryRouter>);

  await screen.findByRole('button', { name: 'Remote colleague' });
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Alex' })).toHaveLength(1));
  expect(screen.getAllByText('peerInbox.people.pending').length).toBeGreaterThan(0);
  expect(screen.getAllByText('peerInbox.people.colleagues').length).toBeGreaterThan(0);
});
