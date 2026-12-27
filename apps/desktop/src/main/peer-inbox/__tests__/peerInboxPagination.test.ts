import { describe, expect, it } from 'vitest';

import {
  createPeerInbox,
  PeerInboxError,
  type PeerInboxLocalState,
  type PeerInboxMessage,
  type PeerInboxPorts,
} from '../peerInboxCore.js';

const ME = '00000000-0000-4000-8000-000000000001';
const LIN = '00000000-0000-4000-8000-000000000002';
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Page = { messages: PeerInboxMessage[]; nextBefore: string | null };

function message(messageId: string, seq: string, text = messageId): PeerInboxMessage {
  return {
    id: messageId,
    seq,
    threadId: messageId,
    fromId: LIN,
    toId: ME,
    replyToId: null,
    text,
    createdAt: '2026-12-22T00:00:00.000Z',
    recalled: false,
    state: 'new',
    handledAt: null,
    outcome: null,
    requestedAt: null,
    attempts: 0,
    claimed: false,
  };
}

function createProbe(initial: Page, followups: Page[], options: { failFollowupOnce?: boolean; maxFollowupRequests?: number } = {}) {
  let local: PeerInboxLocalState = { threads: {}, sessions: {}, outbound: {}, autoRuns: {}, claims: {}, withdrawn: [], lastScheduleAt: null };
  let followupIndex = 0;
  let failedFollowup = false;
  let followupRequests = 0;
  const calls: string[] = [];
  const deliveries: string[] = [];
  const warnings: string[] = [];
  const ports: PeerInboxPorts = {
    request: async path => {
      calls.push(path);
      if (path === '/inbox/settings') return { enabled: true, deviceId: 'studio', revision: 1, seenAt: null, unseen: 0, thisDevice: 'studio' };
      if (path === '/inbox/contacts') return [];
      if (path === '/inbox/messages?box=in&limit=100') return initial;
      if (path.startsWith('/inbox/messages?box=in&state=new&limit=100&before=')) {
        followupRequests += 1;
        if (options.maxFollowupRequests && followupRequests > options.maxFollowupRequests) throw new Error('probe request limit');
        if (options.failFollowupOnce && !failedFollowup) {
          failedFollowup = true;
          throw new Error('transient pagination failure');
        }
        return followups[Math.min(followupIndex++, followups.length - 1)];
      }
      if (path === '/inbox/messages?box=out&limit=100') return { messages: [], people: {} };
      if (path.endsWith('/claim')) return { epoch: 1 };
      if (path.endsWith('/release') || path.endsWith('/state')) return {};
      throw new PeerInboxError('UNEXPECTED_PROBE_REQUEST');
    },
    readPreference: async () => ({ people: { [LIN]: { arrival: 'now' } } }),
    updatePreference: async () => {},
    deliver: async input => {
      deliveries.push(input.messageId);
      return { ok: true, sessionId: `task-${deliveries.length}` };
    },
    isSessionUsable: async () => false,
    hasPendingInput: async () => true,
    readLocal: async () => local,
    writeLocal: async next => { local = next; },
    deviceName: () => 'Studio',
    now: () => 1_700_000_000_000,
    createId: () => 'probe-operation',
    setTimer: () => () => {},
    notifyChanged: () => {},
    warn: (stage, error) => warnings.push(`${stage}:${error instanceof Error ? error.message : String(error)}`),
  };
  return { inbox: createPeerInbox(ports), calls, deliveries, warnings };
}

describe('peerInboxCore inbound pagination', () => {
  it('loads all normal pages and delivers each message once', async () => {
    const probe = createProbe({ messages: [message(id(3), '3'), message(id(2), '2')], nextBefore: '2' }, [
      { messages: [message(id(1), '1')], nextBefore: null },
    ]);

    await probe.inbox.sync();

    expect(probe.calls.filter(path => path.includes('/inbox/messages?box=in'))).toHaveLength(2);
    expect(probe.inbox.snapshot().messages.map(item => item.id)).toEqual([id(3), id(2), id(1)]);
    expect(probe.deliveries).toEqual([id(1), id(2), id(3)]);
  });

  it('deduplicates an overlapping page without replacing the first message', async () => {
    const probe = createProbe({ messages: [message(id(3), '3'), message(id(2), '2')], nextBefore: '2' }, [
      { messages: [message(id(2), '2', 'older duplicate'), message(id(1), '1')], nextBefore: null },
    ]);

    await probe.inbox.sync();

    expect(probe.inbox.snapshot().messages.map(item => item.id)).toEqual([id(3), id(2), id(1)]);
    expect(probe.inbox.snapshot().messages.find(item => item.id === id(2))?.text).toBe(id(2));
    expect(probe.deliveries).toEqual([id(1), id(2), id(3)]);
  });

  it('keeps different messages with the same sequence in arrival order', async () => {
    const probe = createProbe({ messages: [message(id(3), '3'), message(id(2), '2')], nextBefore: '2' }, [
      { messages: [message(id(90), '2'), message(id(1), '1')], nextBefore: null },
    ]);

    await probe.inbox.sync();

    expect(probe.inbox.snapshot().messages.map(item => item.id)).toEqual([id(3), id(2), id(90), id(1)]);
    expect(probe.deliveries).toEqual([id(1), id(90), id(2), id(3)]);
  });

  it('stops when a server repeats a cursor and keeps the pages already loaded', async () => {
    const probe = createProbe({ messages: [message(id(3), '3')], nextBefore: '2' }, [
      { messages: [message(id(2), '2')], nextBefore: '2' },
    ], { maxFollowupRequests: 2 });

    await probe.inbox.sync();

    expect(probe.calls.filter(path => path.includes('/inbox/messages?box=in'))).toHaveLength(2);
    expect(probe.inbox.snapshot().messages.map(item => item.id)).toEqual([id(3), id(2)]);
    expect(probe.warnings).toEqual([]);
  });

  it('recovers on the next sync after a follow-up page fails', async () => {
    const probe = createProbe(
      { messages: [message(id(3), '3')], nextBefore: '2' },
      [{ messages: [message(id(2), '2')], nextBefore: null }],
      { failFollowupOnce: true },
    );

    await probe.inbox.sync();
    expect(probe.inbox.snapshot().messages).toEqual([]);
    expect(probe.warnings).toEqual(['sync:transient pagination failure']);

    await probe.inbox.sync();
    expect(probe.inbox.snapshot().messages.map(item => item.id)).toEqual([id(3), id(2)]);
    expect(probe.deliveries).toEqual([id(2), id(3)]);
  });
});
