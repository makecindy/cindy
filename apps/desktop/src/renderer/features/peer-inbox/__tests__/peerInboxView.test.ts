import { describe, expect, it } from 'vitest';

import { normalizePeerInboxPreferences, type PeerInboxMessage, type PeerInboxSnapshot } from '@/../shared/peerInbox';

import {
  formatPeerInboxClock,
  parsePeerInboxCardToken,
  peerInboxEntries,
  peerInboxHasNew,
  peerInboxStatus,
} from '../peerInboxView';

const ME = '00000000-0000-4000-8000-000000000001';
const LIN = '00000000-0000-4000-8000-000000000002';
const KAI = '00000000-0000-4000-8000-000000000003';

function message(id: string, patch: Partial<PeerInboxMessage> = {}): PeerInboxMessage {
  return {
    id, seq: id, threadId: id, fromId: LIN, toId: ME, replyToId: null, text: 'hello', createdAt: `2026-12-17T10:0${id}:00.000Z`,
    recalled: false, state: 'new', handledAt: null, outcome: null, requestedAt: null, attempts: 0, claimed: false, ...patch,
  };
}

function snapshot(patch: Partial<PeerInboxSnapshot> = {}): PeerInboxSnapshot {
  return {
    available: true,
    settings: { enabled: true, deviceId: 'studio', revision: 1, seenAt: null, unseen: 0, thisDevice: 'studio' },
    preferences: normalizePeerInboxPreferences(null), handlesHere: true, messages: [], people: { [LIN]: { id: LIN, name: 'Lin' } },
    contacts: [], sessions: {}, capped: [], processing: [], ...patch,
  };
}

describe('message inbox view', () => {
  it('says what each open message is waiting for', () => {
    const now = snapshot({ preferences: normalizePeerInboxPreferences({ arrival: 'now' }) });
    expect(peerInboxStatus(message('1'), snapshot())).toBe('ask');
    expect(peerInboxStatus(message('1'), now)).toBe('now');
    expect(peerInboxStatus(message('1'), { ...now, capped: [LIN] })).toBe('capped');
    expect(peerInboxStatus(message('1'), snapshot({ capped: [LIN] }))).toBe('ask');
    expect(peerInboxStatus(message('1'), snapshot({ preferences: normalizePeerInboxPreferences({ arrival: 'scheduled' }) }))).toBe('scheduled');
    expect(peerInboxStatus(message('1', { attempts: 3 }), now)).toBe('failed');
    expect(peerInboxStatus(message('1', { requestedAt: '2026-12-17T10:00:00.000Z' }), snapshot())).toBe('requested');
    expect(peerInboxStatus(message('1'), snapshot({ processing: ['1'] }))).toBe('working');
    expect(peerInboxStatus(message('1', { claimed: true }), snapshot())).toBe('working');
    expect(peerInboxStatus(message('1'), snapshot({
      preferences: normalizePeerInboxPreferences({ arrival: 'now', people: { [LIN]: { arrival: 'ask' } } }),
    }))).toBe('ask');
  });

  it('says how a handled message ended', () => {
    expect(peerInboxStatus(message('1', { state: 'handled', outcome: 'replied' }), snapshot())).toBe('replied');
    expect(peerInboxStatus(message('1', { state: 'handled', outcome: 'no_reply' }), snapshot())).toBe('noReply');
    expect(peerInboxStatus(message('1', { state: 'handled', outcome: 'manual' }), snapshot())).toBe('manual');
    expect(peerInboxStatus(message('1', { recalled: true, text: null }), snapshot())).toBe('recalled');
  });

  it('lists friend requests and received messages, newest first, and leaves sent messages out', () => {
    const entries = peerInboxEntries(snapshot({
      messages: [
        message('1'),
        message('3'),
        message('2', { state: 'handled', outcome: 'replied' }),
        message('4', { recalled: true, text: null }),
        { ...message('5'), fromId: ME, toId: LIN, state: undefined },
      ],
      contacts: [
        { id: KAI, name: 'Kai', relation: 'incoming', receiving: false, createdAt: '2026-12-17T10:02:30.000Z' },
        { id: LIN, name: 'Lin', relation: 'accepted', receiving: true, createdAt: '2026-12-01T00:00:00.000Z' },
      ],
    }));
    expect(entries.open.map(entry => entry.id)).toEqual(['3', `request:${KAI}`, '1']);
    expect(entries.done.map(entry => entry.id)).toEqual(['4', '2']);
  });

  it('lights the bell for unseen messages and pending friend requests only', () => {
    expect(peerInboxHasNew(null)).toBe(false);
    expect(peerInboxHasNew(snapshot())).toBe(false);
    expect(peerInboxHasNew(snapshot({ available: false }))).toBe(false);
    const settings = { enabled: true, deviceId: 'studio', revision: 1, seenAt: null, unseen: 2, thisDevice: 'studio' };
    expect(peerInboxHasNew(snapshot({ settings }))).toBe(true);
    expect(peerInboxHasNew(snapshot({
      contacts: [{ id: KAI, name: 'Kai', relation: 'incoming', receiving: false, createdAt: '2026-12-17T10:00:00.000Z' }],
    }))).toBe(true);
    expect(peerInboxHasNew(snapshot({
      contacts: [{ id: KAI, name: 'Kai', relation: 'outgoing', receiving: false, createdAt: '2026-12-17T10:00:00.000Z' }],
    }))).toBe(false);
  });

  it('reads a card code from pasted text', () => {
    expect(parsePeerInboxCardToken('  AbCdEf_0123-4567 ')).toBe('AbCdEf_0123-4567');
    expect(parsePeerInboxCardToken('my code: AbCdEf_0123-4567')).toBe('AbCdEf_0123-4567');
    expect(parsePeerInboxCardToken('short')).toBeNull();
    expect(parsePeerInboxCardToken('')).toBeNull();
  });

  it('shows the time for today and the date for other days', () => {
    const now = new Date(2026, 11, 17, 15, 0);
    expect(formatPeerInboxClock(new Date(2026, 11, 17, 9, 5).toISOString(), 'en', now)).toBe('09:05');
    expect(formatPeerInboxClock(new Date(2026, 11, 16, 9, 5).toISOString(), 'en', now)).toBe('12/16');
    expect(formatPeerInboxClock(new Date(2025, 11, 16, 9, 5).toISOString(), 'en', now)).toBe('12/16/2025');
    expect(formatPeerInboxClock('nope', 'en', now)).toBe('');
  });
});
