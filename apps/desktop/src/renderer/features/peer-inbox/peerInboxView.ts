import {
  PEER_INBOX_AUTO_ATTEMPT_LIMIT,
  peerInboxArrivalFor,
  type PeerInboxContact,
  type PeerInboxMessage,
  type PeerInboxPerson,
  type PeerInboxSnapshot,
} from '@/../shared/peerInbox';

export type PeerInboxStatus =
  | 'recalled' | 'working' | 'requested' | 'failed' | 'capped' | 'ask' | 'scheduled' | 'now'
  | 'replied' | 'noReply' | 'manual';

export type PeerInboxEntry =
  | { kind: 'message'; id: string; at: string; person: PeerInboxPerson; message: PeerInboxMessage; status: PeerInboxStatus }
  | { kind: 'request'; id: string; at: string; person: PeerInboxContact };

export const isInboundPeerMessage = (message: PeerInboxMessage): boolean => message.state !== undefined;

export function peerInboxStatus(message: PeerInboxMessage, snapshot: PeerInboxSnapshot): PeerInboxStatus {
  if (message.recalled) return 'recalled';
  if (message.state === 'handled') {
    return message.outcome === 'replied' ? 'replied' : message.outcome === 'manual' ? 'manual' : 'noReply';
  }
  if (message.claimed || snapshot.processing.includes(message.id)) return 'working';
  if (message.requestedAt) return 'requested';
  if ((message.attempts ?? 0) >= PEER_INBOX_AUTO_ATTEMPT_LIMIT) return 'failed';
  const arrival = peerInboxArrivalFor(snapshot.preferences, message.fromId);
  if (arrival === 'ask') return 'ask';
  if (snapshot.capped.includes(message.fromId)) return 'capped';
  return arrival;
}

export function peerInboxPerson(snapshot: PeerInboxSnapshot, id: string): PeerInboxPerson {
  return snapshot.people[id] ?? snapshot.contacts.find(contact => contact.id === id) ?? { id, name: '' };
}

export function peerInboxEntries(snapshot: PeerInboxSnapshot): { open: PeerInboxEntry[]; done: PeerInboxEntry[] } {
  const open: PeerInboxEntry[] = [];
  const done: PeerInboxEntry[] = [];
  for (const contact of snapshot.contacts) {
    if (contact.relation === 'incoming') open.push({ kind: 'request', id: `request:${contact.id}`, at: contact.createdAt, person: contact });
  }
  for (const message of snapshot.messages) {
    if (!isInboundPeerMessage(message)) continue;
    const status = peerInboxStatus(message, snapshot);
    const entry: PeerInboxEntry = {
      kind: 'message', id: message.id, at: message.createdAt, person: peerInboxPerson(snapshot, message.fromId), message, status,
    };
    (message.state === 'handled' || message.recalled ? done : open).push(entry);
  }
  const newestFirst = (a: PeerInboxEntry, b: PeerInboxEntry) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);
  return { open: open.sort(newestFirst), done: done.sort(newestFirst) };
}

export function peerInboxHasNew(snapshot: PeerInboxSnapshot | null): boolean {
  if (!snapshot?.available || !snapshot.settings) return false;
  return snapshot.settings.unseen > 0 || snapshot.contacts.some(contact => contact.relation === 'incoming');
}

export function peerInboxPersonLine(person: PeerInboxPerson): string {
  return [person.department, person.colleague ? '' : person.orgName].filter(Boolean).join(' · ');
}

export function peerInboxDisplayName(person: PeerInboxPerson): string {
  return person.enterpriseName?.trim() || person.name.trim();
}

export function parsePeerInboxCardToken(input: string): string | null {
  const match = /([A-Za-z0-9_-]{16})\s*$/.exec(input.trim());
  return match ? match[1] : null;
}

export function formatPeerInboxClock(iso: string, locale: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const sameDay = at.toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(locale, sameDay
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { month: 'numeric', day: 'numeric', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) },
  ).format(at);
}
