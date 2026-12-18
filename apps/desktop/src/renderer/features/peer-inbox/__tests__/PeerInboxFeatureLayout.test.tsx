// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { DEFAULT_PEER_INBOX_PREFERENCES, type PeerInboxSnapshot } from '@/../shared/peerInbox';
import { PeerInboxFeatureLayout } from '../PeerInboxFeatureLayout';

vi.mock('@/features/cc-agent/useRegisterCCAgentSidebar', () => ({ useRegisterCCAgentSidebar: () => undefined }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('../usePeerInbox', () => ({
  usePeerInbox: () => ({ snapshot }),
  runPeerInboxAction: async () => ({ ok: false }),
}));

const snapshot: PeerInboxSnapshot = {
  available: true, handlesHere: true, preferences: DEFAULT_PEER_INBOX_PREFERENCES,
  settings: { enabled: true, deviceId: 'local', thisDevice: 'local', revision: 1, seenAt: null, unseen: 0 },
  messages: ['first', 'second'].map((id, index) => ({
    id, seq: String(2 - index), threadId: id, fromId: 'sender', toId: 'me', replyToId: null, text: id,
    createdAt: new Date(2000 - index).toISOString(), recalled: false, state: 'handled',
  })),
  people: {}, contacts: [], sessions: { second: 'target' }, processing: [], capped: [],
};

function BackButton() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Back</button>;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('restores the selected message after visiting its task without adding a history step', async () => {
  vi.stubGlobal('electronAPI', { getPeerInboxThread: async () => ({ ok: false }) });
  render(
    <MemoryRouter initialEntries={['/previous', '/messages']}>
      <BackButton />
      <Routes>
        <Route path="/previous" element={<div>Previous</div>} />
        <Route path="/messages" element={<PeerInboxFeatureLayout />} />
        <Route path="/cc-agent/target" element={<div>Target</div>} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByText('second'));
  fireEvent.click(await screen.findByText('peerInbox.detail.openTask'));
  await screen.findByText('Target');
  fireEvent.click(screen.getByText('Back'));
  expect((await screen.findByRole('article')).textContent).toContain('second');
  expect(screen.getByRole('button', { current: true }).textContent).toContain('second');
  fireEvent.click(screen.getByText('Back'));
  await screen.findByText('Previous');
});

it('keeps the inbox and people header actions outside the window drag region', () => {
  vi.stubGlobal('electronAPI', { getPeerInboxThread: async () => ({ ok: false }) });
  render(
    <MemoryRouter>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );

  const people = screen.getByRole('button', { name: 'peerInbox.people.title' });
  const settings = screen.getByRole('button', { name: 'peerInbox.settings.title' });
  expect(people).toHaveProperty('style.WebkitAppRegion', 'no-drag');
  expect(settings).toHaveProperty('style.WebkitAppRegion', 'no-drag');

  fireEvent.click(people);
  const back = screen.getByRole('button', { name: 'peerInbox.people.back' });
  const add = screen.getByRole('button', { name: 'peerInbox.people.add' });
  expect(back).toHaveProperty('style.WebkitAppRegion', 'no-drag');
  expect(add).toHaveProperty('style.WebkitAppRegion', 'no-drag');

  fireEvent.click(back);
  expect(screen.getByRole('heading', { name: 'peerInbox.title' })).toBeTruthy();
});
