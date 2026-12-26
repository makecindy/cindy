// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import {
  DEFAULT_PEER_INBOX_PREFERENCES,
  type PeerInboxMessage,
  type PeerInboxSnapshot,
  type PeerInboxThread,
} from '@/../shared/peerInbox';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { PeerInboxFeatureLayout } from '../PeerInboxFeatureLayout';

vi.mock('@/components/layout/ContentHeader', () => ({ useIsContentHeaderHidden: () => false }));
vi.mock('@/features/cc-agent/useRegisterCCAgentSidebar', () => ({
  useRegisterCCAgentSidebar: () => undefined,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../usePeerInbox', () => ({
  usePeerInbox: () => ({ snapshot: currentSnapshot, act: async () => ({ ok: true, data: {} }) }),
}));

const peer = 'peer';
const me = 'me';
const other = 'other';
const threadId = 'thread-1';
const stamp = '2026-12-21T10:00:00.000Z';

const msg = (
  id: string,
  fromId: string,
  seq: string,
  patch: Partial<PeerInboxMessage> = {},
): PeerInboxMessage => ({
  id,
  seq,
  threadId,
  fromId,
  toId: fromId === me ? peer : me,
  replyToId: null,
  text: id,
  createdAt: stamp,
  recalled: false,
  state: 'handled',
  ...patch,
});

const baseSnapshot = (): PeerInboxSnapshot => ({
  available: true,
  handlesHere: true,
  preferences: DEFAULT_PEER_INBOX_PREFERENCES,
  settings: {
    enabled: true,
    deviceId: 'local',
    thisDevice: 'local',
    revision: 1,
    seenAt: null,
    unseen: 0,
  },
  messages: [msg('m1', peer, '1')],
  people: { [peer]: { id: peer, name: 'Snapshot Peer' }, [other]: { id: other, name: 'Other' } },
  contacts: [
    { id: peer, name: 'Snapshot Peer', relation: 'accepted', receiving: true, createdAt: stamp },
  ],
  sessions: {},
  processing: [],
  capped: [],
});

let currentSnapshot = baseSnapshot();
let calls = 0;
let response: PeerInboxThread = {
  messages: [msg('m1', peer, '1')],
  people: { [peer]: { id: peer, name: 'Thread Peer' } },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  dataOwnerTesting.reset();
  currentSnapshot = baseSnapshot();
  calls = 0;
  response = {
    messages: [msg('m1', peer, '1')],
    people: { [peer]: { id: peer, name: 'Thread Peer' } },
  };
});

it('records request churn, thread people fallback, recalled overlay and equal-time seq ordering', async () => {
  vi.stubGlobal('electronAPI', {
    getPeerInboxThread: vi.fn(async () => {
      calls += 1;
      return { ok: true, data: response };
    }),
  });

  const view = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls).toBe(1));

  const initialCalls = calls;
  currentSnapshot = {
    ...currentSnapshot,
    settings: { ...currentSnapshot.settings!, revision: 2 },
  };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls).toBe(initialCalls));
  const unrelatedCalls = calls;

  const reply = msg('m2', peer, '2', { text: 'new-reply' });
  response = {
    messages: [msg('m1', peer, '1'), reply],
    people: { [peer]: { id: peer, name: 'Thread Peer' } },
  };
  currentSnapshot = { ...currentSnapshot, messages: [...currentSnapshot.messages, reply] };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls).toBe(unrelatedCalls + 1));
  const replyCalls = calls;

  const recalled = msg('m1', peer, '1', { recalled: true, text: null });
  response = {
    messages: [recalled, reply],
    people: { [peer]: { id: peer, name: 'Thread Peer' } },
  };
  currentSnapshot = { ...currentSnapshot, messages: [recalled, reply] };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls).toBe(replyCalls + 1));
  const recalledCalls = calls;

  response = {
    messages: [
      msg('historical-peer', peer, '2', { text: 'historical-peer-text' }),
      msg('historical-me', me, '1', { text: 'historical-me-text' }),
      msg('m1', peer, '1'),
    ],
    people: { [peer]: { id: peer, name: 'Historical Peer' } },
  };
  currentSnapshot = {
    ...currentSnapshot,
    messages: [msg('m1', peer, '1')],
    people: {},
    contacts: [],
  };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls).toBe(recalledCalls + 1));
  const articles = Array.from(document.querySelectorAll('article')).map((article) => ({
    header: article.querySelector('div')?.textContent ?? '',
    body: article.querySelector('p')?.textContent ?? '',
  }));

  console.log(
    JSON.stringify(
      {
        baseline: 'bbd0fbcd03d66c617882d9572ac32f406e9b2bbc',
        requestCounts: {
          initial: initialCalls,
          afterUnrelatedSnapshot: unrelatedCalls,
          afterNewReply: replyCalls,
          afterRecall: recalledCalls,
          afterContactRemovedHistoryLoad: calls,
        },
        syntheticCases: {
          unrelatedSnapshotAddedRequest: unrelatedCalls - initialCalls,
          newReplyAddedRequest: replyCalls - unrelatedCalls,
          recallAddedRequest: recalledCalls - replyCalls,
          historicalAfterContactRemoval: articles,
          equalTimestampSeqInput: ['2:historical-peer', '1:historical-me'],
          renderedArticleOrder: articles.map((article) => article.body),
          ownMessageRenderedAsMine: articles.some(
            (article) =>
              article.header.includes('peerInbox.detail.mine') &&
              article.body.includes('historical-me-text'),
          ),
          threadPeopleWasUsedForHistoricalAuthor: articles.some((article) =>
            article.header.includes('Historical Peer'),
          ),
        },
      },
      null,
      2,
    ),
  );

  expect(unrelatedCalls).toBe(initialCalls);
  expect(articles.some((article) => article.header.includes('Historical Peer'))).toBe(true);
  expect(articles.map((article) => article.body)).toEqual([
    'historical-me-text',
    'm1',
    'historical-peer-text',
  ]);
  expect(
    articles.some(
      (article) =>
        article.header.includes('peerInbox.detail.mine') &&
        article.body.includes('historical-me-text'),
    ),
  ).toBe(true);
});

it.each([false, true])('retries a failed thread load once on the next snapshot (%s)', async (reject) => {
  let calls = 0;
  const historical = {
    messages: [
      msg('m1', peer, '1'),
      msg('historical-peer', peer, '2', { text: 'recovered-history' }),
    ],
    people: { [peer]: { id: peer, name: 'Recovered Peer' } },
  } satisfies PeerInboxThread;
  vi.stubGlobal('electronAPI', {
    getPeerInboxThread: vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        if (reject) throw new Error('synthetic reject');
        return { ok: false as const, code: 'FAILED' as const };
      }
      return { ok: true as const, data: historical };
    }),
  });

  const view = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls).toBe(1));
  expect(screen.queryByText('recovered-history')).toBeNull();

  currentSnapshot = {
    ...currentSnapshot,
    settings: { ...currentSnapshot.settings!, revision: 2 },
  };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls).toBe(2));
  await screen.findByText('recovered-history');

  const afterRecovery = calls;
  currentSnapshot = {
    ...currentSnapshot,
    settings: { ...currentSnapshot.settings!, revision: 3 },
  };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  expect(calls).toBe(afterRecovery);
});

it('refreshes an unlisted detail message when the list snapshot content stays unchanged', async () => {
  const oldReply = msg('old-reply', peer, '2', { text: 'old-reply-text' });
  let calls = 0;
  let detail: PeerInboxThread = {
    messages: [msg('m1', peer, '1'), oldReply],
    people: { [peer]: { id: peer, name: 'Thread Peer' } },
  };
  vi.stubGlobal('electronAPI', {
    getPeerInboxThread: vi.fn(async () => {
      calls += 1;
      return { ok: true as const, data: detail };
    }),
  });

  const view = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(calls).toBe(1));
  await screen.findByText('old-reply-text');

  detail = {
    messages: [msg('m1', peer, '1'), { ...oldReply, recalled: true, text: null }],
    people: { [peer]: { id: peer, name: 'Thread Peer' } },
  };
  currentSnapshot = { ...currentSnapshot };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );

  await waitFor(() => expect(calls).toBe(2));
  expect(await screen.findByText('peerInbox.detail.recalled')).toBeTruthy();
});

it('refreshes once after same-thread changes arrive while the initial load is in flight', async () => {
  const resolvers: Array<(result: { ok: true; data: PeerInboxThread }) => void> = [];
  const request = vi.fn(
    () => new Promise<{ ok: true; data: PeerInboxThread }>((resolve) => { resolvers.push(resolve); }),
  );
  vi.stubGlobal('electronAPI', { getPeerInboxThread: request });

  const view = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));

  const reply = msg('m2', peer, '2', { text: 'pending-reply' });
  currentSnapshot = { ...currentSnapshot, messages: [...currentSnapshot.messages, reply] };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );

  const recalled = msg('m1', peer, '1', { recalled: true, text: null });
  currentSnapshot = { ...currentSnapshot, messages: [recalled, reply] };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  expect(request).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolvers[0]({
      ok: true,
      data: {
        messages: [msg('m1', peer, '1')],
        people: { [peer]: { id: peer, name: 'Thread Peer' } },
      },
    });
  });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));

  await act(async () => {
    resolvers[1]({
      ok: true,
      data: {
        messages: [recalled, reply],
        people: { [peer]: { id: peer, name: 'Thread Peer' } },
      },
    });
  });
  await waitFor(() => expect(screen.getAllByText('pending-reply')).toHaveLength(2));
  expect(screen.getByText('peerInbox.detail.recalled')).toBeTruthy();
});

it('supplements an initial load when an unchanged list snapshot recalls an unlisted reply', async () => {
  const resolvers: Array<(result: { ok: true; data: PeerInboxThread }) => void> = [];
  const request = vi.fn(
    () => new Promise<{ ok: true; data: PeerInboxThread }>((resolve) => { resolvers.push(resolve); }),
  );
  vi.stubGlobal('electronAPI', { getPeerInboxThread: request });

  const view = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));

  const oldReply = msg('old-reply', peer, '2', { text: 'old-reply-text' });
  currentSnapshot = { ...currentSnapshot };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );

  await act(async () => {
    resolvers[0]({
      ok: true,
      data: { messages: [msg('m1', peer, '1'), oldReply], people: { [peer]: { id: peer, name: 'Thread Peer' } } },
    });
  });
  await screen.findByText('old-reply-text');
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));

  const recalled = { ...oldReply, recalled: true, text: null };
  await act(async () => {
    resolvers[1]({
      ok: true,
      data: { messages: [msg('m1', peer, '1'), recalled], people: { [peer]: { id: peer, name: 'Thread Peer' } } },
    });
  });
  await waitFor(() => expect(screen.queryByText('old-reply-text')).toBeNull());
  expect(screen.getByText('peerInbox.detail.recalled')).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(2);
});

it('supplements an in-flight refresh when an unchanged list snapshot recalls an unlisted reply', async () => {
  const resolvers: Array<(result: { ok: true; data: PeerInboxThread }) => void> = [];
  const request = vi.fn(
    () => new Promise<{ ok: true; data: PeerInboxThread }>((resolve) => { resolvers.push(resolve); }),
  );
  vi.stubGlobal('electronAPI', { getPeerInboxThread: request });

  const view = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));

  const oldReply = msg('old-reply', peer, '2', { text: 'old-reply-text' });
  await act(async () => {
    resolvers[0]({
      ok: true,
      data: { messages: [msg('m1', peer, '1'), oldReply], people: { [peer]: { id: peer, name: 'Thread Peer' } } },
    });
  });
  await screen.findByText('old-reply-text');

  currentSnapshot = { ...currentSnapshot };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));

  currentSnapshot = { ...currentSnapshot };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  expect(request).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolvers[1]({
      ok: true,
      data: { messages: [msg('m1', peer, '1'), oldReply], people: { [peer]: { id: peer, name: 'Thread Peer' } } },
    });
  });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3));

  const recalled = { ...oldReply, recalled: true, text: null };
  await act(async () => {
    resolvers[2]({
      ok: true,
      data: { messages: [msg('m1', peer, '1'), recalled], people: { [peer]: { id: peer, name: 'Thread Peer' } } },
    });
  });
  await waitFor(() => expect(screen.queryByText('old-reply-text')).toBeNull());
  expect(screen.getByText('peerInbox.detail.recalled')).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(3);
});

it('re-arms the mounted guard after effect replay', async () => {
  const request = vi.fn(async () => ({
    ok: true as const,
    data: { messages: [msg('m1', peer, '1', { text: 'effect-replay-response' })], people: {} },
  }));
  vi.stubGlobal('electronAPI', { getPeerInboxThread: request });

  render(
    <StrictMode>
      <MemoryRouter initialEntries={['/messages']}>
        <PeerInboxFeatureLayout />
      </MemoryRouter>
    </StrictMode>,
  );

  await screen.findByText('effect-replay-response');
  expect(request).toHaveBeenCalledTimes(1);
});

it('drops a late thread response after unmount', async () => {
  let resolveThread!: (result: { ok: true; data: PeerInboxThread }) => void;
  const request = vi.fn(
    () => new Promise<{ ok: true; data: PeerInboxThread }>((resolve) => { resolveThread = resolve; }),
  );
  vi.stubGlobal('electronAPI', { getPeerInboxThread: request });

  const view = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  view.unmount();

  await act(async () => {
    resolveThread({
      ok: true,
      data: { messages: [msg('m1', peer, '1', { text: 'late-unmount-response' })], people: {} },
    });
  });

  expect(view.container.textContent).toBe('');
});

it('drops a late thread response after the data owner changes', async () => {
  let resolveThread!: (result: { ok: true; data: PeerInboxThread }) => void;
  const request = vi.fn(
    () =>
      new Promise<{ ok: true; data: PeerInboxThread }>((resolve) => {
        resolveThread = resolve;
      }),
  );
  vi.stubGlobal('electronAPI', { getPeerInboxThread: request });
  setDataOwnerGeneration('owner-a', 1);

  render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));

  setDataOwnerGeneration('owner-b', 2);
  await act(async () =>
    resolveThread({
      ok: true,
      data: {
        messages: [msg('m1', peer, '1', { text: 'late-owner-response' })],
        people: { [peer]: { id: peer, name: 'Late Owner' } },
      },
    }),
  );

  expect(screen.queryByText('late-owner-response')).toBeNull();
  expect(screen.getAllByText('m1').length).toBeGreaterThan(0);
});

it('starts the new owner thread load while the old request is still pending', async () => {
  const resolvers: Array<(result: { ok: true; data: PeerInboxThread }) => void> = [];
  const request = vi.fn(
    () => new Promise<{ ok: true; data: PeerInboxThread }>((resolve) => { resolvers.push(resolve); }),
  );
  vi.stubGlobal('electronAPI', { getPeerInboxThread: request });
  setDataOwnerGeneration('owner-a', 1);

  const view = render(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));

  setDataOwnerGeneration('owner-b', 2);
  currentSnapshot = {
    ...currentSnapshot,
    settings: { ...currentSnapshot.settings!, revision: 2 },
  };
  view.rerender(
    <MemoryRouter initialEntries={['/messages']}>
      <PeerInboxFeatureLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));

  await act(async () => {
    resolvers[0]({
      ok: true,
      data: {
        messages: [msg('m1', peer, '1', { text: 'late-owner-response' })],
        people: { [peer]: { id: peer, name: 'Late Owner' } },
      },
    });
    resolvers[1]({
      ok: true,
      data: {
        messages: [msg('m1', peer, '1', { text: 'new-owner-response' })],
        people: { [peer]: { id: peer, name: 'New Owner' } },
      },
    });
  });

  expect(screen.queryByText('late-owner-response')).toBeNull();
  expect(screen.getByText('new-owner-response')).toBeTruthy();
});
