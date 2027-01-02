// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';

import { DEFAULT_PEER_INBOX_PREFERENCES, type PeerInboxActionResult, type PeerInboxSnapshot } from '@/../shared/peerInbox';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { __resetForTest as resetWorkspaceDraft, patchDraft as updateWorkspaceDraft } from '@/state/newMakerDraft';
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

it('preserves existing unsent new-task text, attachments, and workspace when starting a peer message', () => {
  clearDraft(NEW_MAKER_DRAFT_KEY);
  const existingAttachment = {
    id: 'att-1',
    name: 'spec.md',
    ext: '.md',
    category: 'text' as const,
    mimeType: 'text/markdown',
    path: '/tmp/spec.md',
    size: 128,
  };
  saveDraft(NEW_MAKER_DRAFT_KEY, {
    text: plainTextToTiptapDoc('未发送的草稿'),
    attachments: [existingAttachment],
  });

  let latestLocation: { pathname: string; state: unknown } | null = null;
  function LocationSpy() {
    const location = useLocation();
    latestLocation = { pathname: location.pathname, state: location.state };
    return null;
  }

  const withFriend: PeerInboxSnapshot = {
    ...snapshot,
    contacts: [{
      id: '00000000-0000-4000-8000-000000000002',
      name: 'Alice',
      relation: 'accepted',
      receiving: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
  };

  try {
    render(
      <MemoryRouter>
        <PeerInboxPeople snapshot={withFriend} onBack={() => undefined} />
        <LocationSpy />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.send' }));

    const next = getDraft(NEW_MAKER_DRAFT_KEY);
    expect(next?.attachments).toEqual([existingAttachment]);
    const serialized = JSON.stringify(next?.text);
    expect(serialized).toContain('未发送的草稿');
    expect(serialized).toContain('peerInbox.people.sendDraft');
    expect(serialized.indexOf('peerInbox.people.sendDraft')).toBeLessThan(serialized.indexOf('未发送的草稿'));
    expect(latestLocation).toMatchObject({
      pathname: '/cc-agent/new',
      state: {
        workspaceTargetRequest: {
          preserveWorkspaceIfSameDevice: true,
        },
      },
    });
  } finally {
    clearDraft(NEW_MAKER_DRAFT_KEY);
  }
});

it('preserves local SSH workspace when keeping an unsent draft for startMessage', () => {
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('已有草稿'), attachments: [] });
  updateWorkspaceDraft({ deviceLinkDeviceId: null, remoteHostId: 'ssh-prod', workingDir: '/srv/app' });

  let latestLocation: { pathname: string; state: unknown } | null = null;
  function LocationSpy() {
    const location = useLocation();
    latestLocation = { pathname: location.pathname, state: location.state };
    return null;
  }

  const withFriend: PeerInboxSnapshot = {
    ...snapshot,
    contacts: [{
      id: '00000000-0000-4000-8000-000000000002',
      name: 'Alice',
      relation: 'accepted',
      receiving: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
  };

  try {
    render(
      <MemoryRouter>
        <PeerInboxPeople snapshot={withFriend} onBack={() => undefined} />
        <LocationSpy />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.send' }));
    expect(latestLocation).toMatchObject({
      pathname: '/cc-agent/new',
      state: {
        workspaceTargetRequest: {
          deviceId: null,
          remoteHostId: 'ssh-prod',
          workingDir: '/srv/app',
          preserveWorkspaceIfSameDevice: true,
        },
      },
    });
  } finally {
    clearDraft(NEW_MAKER_DRAFT_KEY);
    resetWorkspaceDraft();
  }
});
