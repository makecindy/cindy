// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import { DEFAULT_PEER_INBOX_PREFERENCES, type PeerInboxSnapshot } from '@/../shared/peerInbox';
import { PeerInboxPeople } from '../PeerInboxPeople';

const runPeerInboxAction = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../usePeerInbox', () => ({ runPeerInboxAction }));
vi.mock('@/components/ui/toast', () => ({ toast: { success: vi.fn() } }));

const relations = ['self', 'colleague', 'accepted', 'outgoing', 'incoming', 'none'] as const;
type Relation = (typeof relations)[number];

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

let relation: Relation = 'none';

beforeEach(() => {
  runPeerInboxAction.mockReset().mockImplementation(async (action: { kind: string }) => {
    if (action.kind === 'card') return { ok: true, data: { token: 'LOCAL-CARD' } };
    if (action.kind === 'searchColleagues') return { ok: true, data: [] };
    if (action.kind === 'previewCard') {
      return { ok: true, data: { id: 'person', name: 'Incoming', relation, receiving: false } };
    }
    return { ok: true, data: {} };
  });
});

afterEach(() => {
  cleanup();
  runPeerInboxAction.mockReset();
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
      const before = runPeerInboxAction.mock.calls.length;
      await act(async () => { fireEvent.click(requestButton!); });
      expect(runPeerInboxAction.mock.calls.slice(before).map(([action]) => action.kind)).toEqual(['requestContact']);
    } else {
      expect(requestButton).toBeNull();
    }
  });

  it('has the incoming copy in the English and Simplified Chinese resources', () => {
    expect(en.peerInbox.add.incoming).toBe('Request received. Accept in Messages.');
    expect(zhCN.peerInbox.add.incoming).toBe('对方已发来申请，请在消息中同意');
  });
});
