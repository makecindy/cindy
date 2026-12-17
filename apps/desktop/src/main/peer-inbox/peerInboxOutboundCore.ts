import { createHash } from 'node:crypto';

import { isPeerInboxActorId, PEER_INBOX_TEXT_MAX } from '../../shared/peerInbox.js';
import { peerInboxResultCode } from './peerInboxActionCore.js';
import type { PeerInbox } from './peerInboxCore.js';

export const PEER_OUTBOUND_CHANNEL = 'cindy';
const TARGET_PREFIX = 'cindy:';

const FORMATTING = {
  format: 'plain_text',
  supports_tables: false,
  max_chars_per_message: PEER_INBOX_TEXT_MAX,
  max_file_mb: 0,
  guidance:
    'Cindy messages go to the other person\'s Cindy (their AI assistant), not to the person directly. Use them to hand over a request or ask for a result; use another channel when the person must see it right away. Plain text only, no files. The reply from their Cindy comes back into this session on its own.',
} as const;

const SEND_ERRORS: Record<string, string> = {
  UNAVAILABLE: 'This person cannot receive Cindy messages right now.',
  RATE_LIMITED: 'Too many Cindy messages to this person in the last hour. Try again later.',
  NOT_FOUND: 'This person was not found. Call list_targets again.',
  OFFLINE: 'Cindy messages are unreachable right now. Try again later.',
};

export interface PeerOutboundTarget {
  target_id: string;
  channel: typeof PEER_OUTBOUND_CHANNEL;
  transport: 'personal';
  kind: 'dm';
  name: string;
  chat_id: string;
  thread_id: null;
  scope_id: typeof PEER_OUTBOUND_CHANNEL;
  scope_name: string | null;
  can_send_text: true;
  can_send_file: false;
}

export interface PeerOutboundList {
  targets: PeerOutboundTarget[];
  channel: {
    channel: typeof PEER_OUTBOUND_CHANNEL;
    transport: 'personal';
    available: boolean;
    reason?: string;
    note?: string;
    formatting: typeof FORMATTING;
  };
}

export type PeerOutboundSendOutcome =
  | { ok: true; deliveryState: 'sent'; messageId: string; target_id: string; channel: typeof PEER_OUTBOUND_CHANNEL; transport: 'personal'; note: string }
  | { ok: false; errorCode: string; error: string; retryable?: boolean };

export interface PeerOutboundPort {
  list(query: string | undefined): Promise<PeerOutboundList>;
  send(input: { targetId: string; text: string; sessionId: string; idempotencyKey?: string }, assertCurrent: () => void): Promise<PeerOutboundSendOutcome>;
}

export function parsePeerTargetId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(TARGET_PREFIX)) return null;
  const id = trimmed.slice(TARGET_PREFIX.length);
  return isPeerInboxActorId(id) ? id : null;
}

export const isPeerTargetId = (raw: string): boolean => raw.trim().startsWith(TARGET_PREFIX);

async function ready(read: () => PeerInbox | null): Promise<PeerInbox | null> {
  const inbox = read();
  if (!inbox) return null;
  if (!inbox.snapshot().available) await inbox.sync().catch(() => undefined);
  return inbox.snapshot().available ? inbox : null;
}

export function createPeerOutbound(read: () => PeerInbox | null): PeerOutboundPort {
  return {
    async list(query) {
      const inbox = await ready(read);
      const channel = { channel: PEER_OUTBOUND_CHANNEL, transport: 'personal', formatting: FORMATTING } as const;
      if (!inbox) {
        return { targets: [], channel: { ...channel, available: false, reason: 'Sign in to a Cindy account and go online to use Cindy messages.' } };
      }
      const people = (await inbox.targets(query ?? '')).filter(person => person.receiving);
      return {
        targets: people.map(person => ({
          target_id: `${TARGET_PREFIX}${person.id}`,
          channel: PEER_OUTBOUND_CHANNEL,
          transport: 'personal',
          kind: 'dm',
          name: person.enterpriseName?.trim() || person.name,
          chat_id: person.id,
          thread_id: null,
          scope_id: PEER_OUTBOUND_CHANNEL,
          scope_name: [person.department, person.orgName].filter(Boolean).join(' · ') || null,
          can_send_text: true,
          can_send_file: false,
        })),
        channel: {
          ...channel,
          available: true,
          note: 'Lists friends and colleagues who receive Cindy messages. Pass query to search colleagues by name or department; when several people share a name, ask the user which one.',
        },
      };
    },
    async send({ targetId, text, sessionId, idempotencyKey }, assertCurrent) {
      const to = parsePeerTargetId(targetId);
      if (!to) return { ok: false, errorCode: 'INVALID_TARGET_ID', error: 'target_id is invalid; call list_targets first.' };
      if (text.length > PEER_INBOX_TEXT_MAX) {
        return { ok: false, errorCode: 'TEXT_TOO_LONG', error: `Cindy messages are limited to ${PEER_INBOX_TEXT_MAX} characters.` };
      }
      const inbox = await ready(read);
      if (!inbox) return { ok: false, errorCode: 'CHANNEL_UNAVAILABLE', error: SEND_ERRORS.OFFLINE, retryable: true };
      assertCurrent();
      try {
        const operationId = idempotencyKey
          ? `peer-inbox.im.${createHash('sha256').update(JSON.stringify([sessionId, idempotencyKey])).digest('hex')}`
          : undefined;
        const sent = await inbox.act({ kind: 'send', to, text, sessionId }, { assertCurrent, operationId }) as { id: string };
        return {
          ok: true, deliveryState: 'sent', messageId: sent.id, target_id: targetId, channel: PEER_OUTBOUND_CHANNEL, transport: 'personal',
          note: inbox.snapshot().handlesHere
            ? 'Delivered to their Cindy. Its reply comes back into this session on its own; there is nothing to poll.'
            : 'Delivered to their Cindy. The reply will show under Messages; it continues in this session only when this computer is the one handling messages.',
        };
      } catch (error) {
        const code = peerInboxResultCode(error);
        return {
          ok: false, errorCode: code, error: SEND_ERRORS[code] ?? 'The Cindy message was not sent.',
          ...(code === 'OFFLINE' || code === 'RATE_LIMITED' ? { retryable: true } : {}),
        };
      }
    },
  };
}
