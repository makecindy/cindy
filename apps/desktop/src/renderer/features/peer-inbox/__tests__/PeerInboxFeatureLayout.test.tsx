// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { DEFAULT_PEER_INBOX_PREFERENCES, type PeerInboxSnapshot } from '@/../shared/peerInbox';
import { PeerInboxFeatureLayout } from '../PeerInboxFeatureLayout';

let contentHeaderHidden = false;

vi.mock('@/components/layout/ContentHeader', () => ({
  useIsContentHeaderHidden: () => contentHeaderHidden,
}));
vi.mock('@/features/cc-agent/useRegisterCCAgentSidebar', () => ({ useRegisterCCAgentSidebar: () => undefined }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [
    { deviceId: 'local', name: 'Studio', isSelf: true, online: true },
    { deviceId: 'office', name: 'Office', isSelf: false, online: true },
  ],
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
const actMock = vi.fn(async (_action: unknown) => ({ ok: true, data: {} }));
vi.mock('../usePeerInbox', () => ({
  usePeerInbox: () => ({ snapshot: currentSnapshot, act: actMock }),
  runPeerInboxAction: async () => ({ ok: true, data: [] }),
}));

const baseSnapshot: PeerInboxSnapshot = {
  available: true, handlesHere: true, preferences: DEFAULT_PEER_INBOX_PREFERENCES,
  settings: { enabled: true, deviceId: 'local', thisDevice: 'local', revision: 1, seenAt: null, unseen: 0 },
  messages: ['first', 'second'].map((id, index) => ({
    id, seq: String(2 - index), threadId: id, fromId: 'sender', toId: 'me', replyToId: null, text: id,
    createdAt: new Date(2000 - index).toISOString(), recalled: false, state: 'handled',
  })),
  people: {}, contacts: [], sessions: { second: 'target' }, processing: [], capped: [],
};

let currentSnapshot: PeerInboxSnapshot = baseSnapshot;

function getAppRegion(element: Element): string {
  const style = (element as HTMLElement).style as CSSStyleDeclaration & { WebkitAppRegion?: string };
  return (style.WebkitAppRegion ?? '').trim();
}

function collectDragRegions(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll('*')).filter(
    (element): element is HTMLElement => getAppRegion(element) === 'drag',
  );
}

function findElevatedNoDragBoundary(element: HTMLElement): HTMLElement | null {
  let cursor: HTMLElement | null = element;
  while (cursor) {
    if (
      getAppRegion(cursor) === 'no-drag' &&
      cursor.className.includes('relative') &&
      cursor.className.includes('z-page-float')
    ) {
      return cursor;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

function BackButton() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Back</button>;
}

afterEach(() => {
  cleanup();
  contentHeaderHidden = false;
  currentSnapshot = baseSnapshot;
  actMock.mockClear();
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

it('omits the page drag strip when ContentHeader is visible and keeps header controls clickable above it when hidden', () => {
  vi.stubGlobal('electronAPI', { getPeerInboxThread: async () => ({ ok: false }) });
  currentSnapshot = {
    ...baseSnapshot,
    contacts: [{
      id: 'alice',
      name: 'Alice',
      receiving: true,
      relation: 'accepted',
      createdAt: new Date(1000).toISOString(),
    }],
  };

  contentHeaderHidden = false;
  const visibleView = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  expect(collectDragRegions(visibleView.container)).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.title' }));
  expect(collectDragRegions(visibleView.container)).toEqual([]);
  visibleView.unmount();

  contentHeaderHidden = true;
  const hiddenView = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  const messageDragRegions = collectDragRegions(hiddenView.container);
  expect(messageDragRegions).toHaveLength(1);
  const messageDragStrip = messageDragRegions[0];
  expect(messageDragStrip.className).toContain('z-raised');

  for (const control of [
    screen.getByRole('button', { name: 'peerInbox.people.title' }),
    screen.getByRole('button', { name: 'peerInbox.settings.title' }),
    screen.getByRole('combobox', { name: 'peerInbox.arrival.label' }),
  ]) {
    const boundary = findElevatedNoDragBoundary(control);
    expect(boundary).not.toBeNull();
    expect(Boolean(messageDragStrip.compareDocumentPosition(boundary!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  }

  fireEvent.click(screen.getByRole('button', { name: 'peerInbox.people.title' }));
  const peopleDragRegions = collectDragRegions(hiddenView.container);
  expect(peopleDragRegions).toHaveLength(1);
  const peopleDragStrip = peopleDragRegions[0];
  expect(peopleDragStrip.className).toContain('z-raised');

  for (const control of [
    screen.getByRole('button', { name: 'peerInbox.people.back' }),
    screen.getByRole('button', { name: 'peerInbox.people.add' }),
    screen.getByRole('combobox', { name: 'peerInbox.arrival.label' }),
  ]) {
    const boundary = findElevatedNoDragBoundary(control);
    expect(boundary).not.toBeNull();
    expect(Boolean(peopleDragStrip.compareDocumentPosition(boundary!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  }
});

function renderRemoteReply({ requested, claimed, processing }: {
  requested: boolean;
  claimed: boolean;
  processing: boolean;
}) {
  vi.stubGlobal('electronAPI', { getPeerInboxThread: async () => ({ ok: false }) });
  currentSnapshot = {
    ...baseSnapshot,
    processing: processing ? ['remote-reply'] : [],
    messages: [{
      id: 'remote-reply',
      seq: '10',
      threadId: 'remote-reply',
      fromId: 'sender',
      toId: 'me',
      replyToId: 'origin-1',
      text: 'Reply from peer',
      createdAt: new Date(3000).toISOString(),
      recalled: false,
      state: 'new',
      routeDeviceId: 'office',
      requestedAt: requested ? new Date(4000).toISOString() : null,
      claimed,
    }],
  };

  render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
}

it.each([false, true])('offers local takeover of an unclaimed remote reply (requested: %s)', async (requested) => {
  renderRemoteReply({ requested, claimed: false, processing: false });

  expect(screen.getByRole('button', { name: 'peerInbox.detail.handleOn' }).hasAttribute('disabled')).toBe(requested);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'peerInbox.detail.handleHere' }));
  });
  expect(actMock).toHaveBeenCalledWith({ kind: 'handle', messageId: 'remote-reply', here: true });
});

it.each([
  { claimed: true, processing: false },
  { claimed: false, processing: true },
])('prevents takeover while a remote reply is in progress (claimed: $claimed, processing: $processing)', (state) => {
  renderRemoteReply({ requested: true, ...state });

  expect(screen.queryByRole('button', { name: 'peerInbox.detail.handleHere' })).toBeNull();
  expect(screen.getByRole('button', { name: 'peerInbox.detail.handleOn' }).hasAttribute('disabled')).toBe(true);
});
