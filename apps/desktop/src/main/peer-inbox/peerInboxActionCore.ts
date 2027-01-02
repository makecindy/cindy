import { PeerInboxError, type PeerInbox, type PeerInboxAction } from './peerInboxCore.js';
import {
  isPeerInboxActorId,
  isPeerInboxArrival,
  PEER_INBOX_CAP_MAX,
  PEER_INBOX_CAP_MIN,
  PEER_INBOX_RECEIVE_MODES,
  PEER_INBOX_SCHEDULE_MINUTES,
  normalizePeerInboxPreferences,
  PEER_INBOX_SEARCH_MAX,
  PEER_INBOX_TEXT_MAX,
  type PeerInboxActionResult,
  type PeerInboxPreferencePatch,
  type PeerInboxResultCode,
  type PeerInboxSnapshot,
} from '../../shared/peerInbox.js';

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const cardToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{16}$/.test(value);
const sessionId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

function parsePatch(value: unknown): PeerInboxPreferencePatch | null {
  const raw = record(value);
  if (!raw) return null;
  const patch: PeerInboxPreferencePatch = {};
  if (raw.arrival !== undefined) {
    if (!isPeerInboxArrival(raw.arrival)) return null;
    patch.arrival = raw.arrival;
  }
  if (raw.scheduleMinutes !== undefined) {
    if (!(PEER_INBOX_SCHEDULE_MINUTES as readonly unknown[]).includes(raw.scheduleMinutes)) return null;
    patch.scheduleMinutes = raw.scheduleMinutes as number;
  }
  if (raw.hourlyCap !== undefined) {
    if (typeof raw.hourlyCap !== 'number' || !Number.isInteger(raw.hourlyCap)
      || raw.hourlyCap < PEER_INBOX_CAP_MIN || raw.hourlyCap > PEER_INBOX_CAP_MAX) return null;
    patch.hourlyCap = raw.hourlyCap;
  }
  if (raw.receiveMode !== undefined) {
    if (!(PEER_INBOX_RECEIVE_MODES as readonly unknown[]).includes(raw.receiveMode)) return null;
    patch.receiveMode = raw.receiveMode as PeerInboxPreferencePatch['receiveMode'];
  }
  if (raw.person !== undefined) {
    const person = record(raw.person);
    if (!person || !isPeerInboxActorId(person.id) || !(person.arrival === null || isPeerInboxArrival(person.arrival))) return null;
    patch.person = { id: person.id, arrival: person.arrival };
  }
  return patch;
}

export function parsePeerInboxAction(value: unknown): PeerInboxAction | null {
  const raw = record(value);
  if (!raw || typeof raw.kind !== 'string') return null;
  switch (raw.kind) {
    case 'enableHere':
    case 'disable':
    case 'seen':
    case 'refresh':
      return { kind: raw.kind };
    case 'preferences': {
      const patch = parsePatch(raw.patch);
      return patch ? { kind: 'preferences', patch } : null;
    }
    case 'handle':
      return isPeerInboxActorId(raw.messageId) && (raw.here === undefined || typeof raw.here === 'boolean')
        ? { kind: 'handle', messageId: raw.messageId, ...(raw.here === true ? { here: true } : {}) }
        : null;
    case 'recall':
      return isPeerInboxActorId(raw.messageId) ? { kind: 'recall', messageId: raw.messageId } : null;
    case 'mark':
      return isPeerInboxActorId(raw.messageId) && (raw.state === 'handled' || raw.state === 'new')
        ? { kind: 'mark', messageId: raw.messageId, state: raw.state } : null;
    case 'send':
      return isPeerInboxActorId(raw.to) && typeof raw.text === 'string' && raw.text.trim().length > 0 && raw.text.length <= PEER_INBOX_TEXT_MAX
        && (raw.replyToId === undefined || isPeerInboxActorId(raw.replyToId))
        && (raw.sessionId === undefined || sessionId(raw.sessionId))
        ? {
            kind: 'send', to: raw.to, text: raw.text,
            ...(raw.replyToId ? { replyToId: raw.replyToId as string } : {}),
            ...(raw.sessionId ? { sessionId: raw.sessionId as string } : {}),
          }
        : null;
    case 'card':
      return raw.rotate === undefined || typeof raw.rotate === 'boolean' ? { kind: 'card', rotate: raw.rotate === true } : null;
    case 'previewCard':
    case 'requestContact':
      return cardToken(raw.token) ? { kind: raw.kind, token: raw.token } : null;
    case 'decideContact':
      return isPeerInboxActorId(raw.actorId) && typeof raw.accept === 'boolean'
        ? { kind: 'decideContact', actorId: raw.actorId, accept: raw.accept } : null;
    case 'removeContact':
      return isPeerInboxActorId(raw.actorId) ? { kind: 'removeContact', actorId: raw.actorId } : null;
    case 'searchColleagues':
      return typeof raw.query === 'string' && raw.query.length <= PEER_INBOX_SEARCH_MAX
        ? { kind: 'searchColleagues', query: raw.query } : null;
    default:
      return null;
  }
}

export function peerInboxResultCode(error: unknown): PeerInboxResultCode {
  if (!(error instanceof PeerInboxError)) return 'OFFLINE';
  if (error.code === 'INBOX_UNAVAILABLE' || error.code === 'ORGANIZATION_REQUIRED' || error.code === 'HUMAN_REQUIRED') return 'UNAVAILABLE';
  if (error.code === 'NOT_HANDLING_DEVICE') return 'NOT_HANDLING_DEVICE';
  if (error.code === 'DEVICE_REQUIRED') return 'DEVICE_REQUIRED';
  if (error.status === 429) return 'RATE_LIMITED';
  if (error.status === 404) return 'NOT_FOUND';
  if (error.status === 409) return 'CONFLICT';
  if (error.code === 'AUTH_REQUIRED' || error.code === 'UNAVAILABLE') return 'OFFLINE';
  return 'FAILED';
}

export async function runPeerInboxAction(inbox: PeerInbox, action: PeerInboxAction): Promise<PeerInboxActionResult> {
  try {
    return { ok: true, data: await inbox.act(action) ?? null };
  } catch (error) {
    return { ok: false, code: peerInboxResultCode(error) };
  }
}

export async function readPeerInboxThread(inbox: PeerInbox, threadId: string): Promise<PeerInboxActionResult> {
  try {
    return { ok: true, data: await inbox.thread(threadId) };
  } catch (error) {
    return { ok: false, code: peerInboxResultCode(error) };
  }
}

const UNAVAILABLE: PeerInboxActionResult = { ok: false, code: 'UNAVAILABLE' };

export function servePeerInboxSnapshot(inbox: PeerInbox | null): PeerInboxSnapshot {
  return inbox?.snapshot() ?? {
    available: false, settings: null, preferences: normalizePeerInboxPreferences(null), handlesHere: false,
    messages: [], people: {}, contacts: [], sessions: {}, capped: [], processing: [],
  };
}

export async function servePeerInboxThread(inbox: PeerInbox | null, request: unknown): Promise<PeerInboxActionResult> {
  const threadId = (request as { threadId?: unknown } | null)?.threadId;
  if (!isPeerInboxActorId(threadId)) return { ok: false, code: 'NOT_FOUND' };
  return inbox ? readPeerInboxThread(inbox, threadId) : UNAVAILABLE;
}

export async function servePeerInboxAction(inbox: PeerInbox | null, request: unknown): Promise<PeerInboxActionResult> {
  const action = parsePeerInboxAction(request);
  if (!action) return { ok: false, code: 'FAILED' };
  return inbox ? runPeerInboxAction(inbox, action) : UNAVAILABLE;
}
