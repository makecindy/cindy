// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { DEFAULT_PEER_INBOX_PREFERENCES, type PeerInboxActionResult, type PeerInboxSnapshot } from '@/../shared/peerInbox';
import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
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

const relations = ['self', 'colleague', 'accepted', 'outgoing', 'incoming', 'none'] as const;
type Relation = (typeof relations)[number];
let relation: Relation = 'none';

beforeEach(() => {
  h.cards.length = 0;
  h.action.mockReset().mockImplementation((action: { kind: string }) => {
    if (action.kind === 'card') {
      return new Promise<PeerInboxActionResult<{ token: string }>>(resolve => h.cards.push(resolve));
    }
    if (action.kind === 'searchColleagues') return Promise.resolve({ ok: true, data: [] });
    if (action.kind === 'previewCard') {
      return Promise.resolve({ ok: true, data: { id: 'person', name: 'Incoming', relation, receiving: false } });
    }
    return Promise.resolve({ ok: true, data: {} });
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

async function previewCard(nextRelation: Relation) {
  relation = nextRelation;
  render(
    <MemoryRouter>
      <PeerInboxPeople snapshot={snapshot} onBack={() => undefined} />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.add' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'peerInbox.add.theirCode' }), { target: { value: '1234567890abcdef' } });
  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.add.find' }));
  await screen.findByText('Incoming');
}

describe('AddPerson card previews', () => {
  it.each(relations)('keeps the %s relation message and action guard', async (nextRelation) => {
    await previewCard(nextRelation);

    const expectedKey = {
      self: 'peerInbox.add.self',
      colleague: 'peerInbox.add.already',
      accepted: 'peerInbox.add.already',
      outgoing: 'peerInbox.add.requested',
      incoming: 'peerInbox.add.incoming',
      none: null,
    }[nextRelation];

    if (expectedKey) {
      const note = await screen.findByText(expectedKey);
      expect(note).toBeTruthy();
      if (nextRelation === 'incoming') {
        expect(note.className).toContain('whitespace-normal');
        expect(note.className).not.toContain('truncate');
      }
    } else {
      expect(screen.queryByText(/peerInbox\.add\.(self|already|requested|incoming)/)).toBeNull();
    }

    const requestButton = screen.queryByRole('button', { name: 'peerInbox.add.request' });
    if (nextRelation === 'none') {
      expect(requestButton).not.toBeNull();
      const before = h.action.mock.calls.length;
      await act(async () => { fireEvent.click(requestButton!); });
      expect(h.action.mock.calls.slice(before).map(([action]) => action.kind)).toEqual(['requestContact']);
    } else {
      expect(requestButton).toBeNull();
    }
  });

  it('has the incoming copy in the English and Simplified Chinese resources', () => {
    expect(en.peerInbox.add.incoming).toBe('Request received. Accept in Messages.');
    expect(zhCN.peerInbox.add.incoming).toBe('对方已发来申请，请在消息中同意');
  });
});
