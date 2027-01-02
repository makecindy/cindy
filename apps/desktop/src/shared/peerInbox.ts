export const PEER_INBOX_PREFERENCE_KEY = 'peerInbox.settings';
export const PEER_INBOX_ARRIVALS = ['ask', 'scheduled', 'now'] as const;
export type PeerInboxArrival = (typeof PEER_INBOX_ARRIVALS)[number];
export const PEER_INBOX_RECEIVE_MODES = ['person', 'message'] as const;
export type PeerInboxReceiveMode = (typeof PEER_INBOX_RECEIVE_MODES)[number];

export const PEER_INBOX_CAP_MIN = 1;
export const PEER_INBOX_CAP_MAX = 20;
export const PEER_INBOX_CAP_DEFAULT = 5;
export const PEER_INBOX_SCHEDULE_MINUTES = [15, 30, 60, 120] as const;
export const PEER_INBOX_SCHEDULE_DEFAULT = 30;
export const PEER_INBOX_CAP_WINDOW_MS = 60 * 60_000;
export const PEER_INBOX_AUTO_ATTEMPT_LIMIT = 3;
export const PEER_INBOX_SEARCH_MAX = 64;
const PEOPLE_LIMIT = 500;

export function truncatePeerInboxSearchQuery(value: string): string {
  let units = 0;
  let end = 0;
  for (const character of value) {
    const width = character.length;
    if (units + width > PEER_INBOX_SEARCH_MAX) break;
    units += width;
    end += width;
  }
  return value.slice(0, end);
}

export interface PeerInboxPreferences {
  arrival: PeerInboxArrival;
  scheduleMinutes: number;
  hourlyCap: number;
  receiveMode: PeerInboxReceiveMode;
  people: Record<string, { arrival: PeerInboxArrival }>;
  deviceName: string | null;
}

export const DEFAULT_PEER_INBOX_PREFERENCES: PeerInboxPreferences = {
  arrival: 'ask',
  scheduleMinutes: PEER_INBOX_SCHEDULE_DEFAULT,
  hourlyCap: PEER_INBOX_CAP_DEFAULT,
  receiveMode: 'person',
  people: {},
  deviceName: null,
};

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function isPeerInboxArrival(value: unknown): value is PeerInboxArrival {
  return typeof value === 'string' && (PEER_INBOX_ARRIVALS as readonly string[]).includes(value);
}

export function isPeerInboxActorId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function clampPeerInboxCap(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(PEER_INBOX_CAP_MAX, Math.max(PEER_INBOX_CAP_MIN, Math.round(value)))
    : PEER_INBOX_CAP_DEFAULT;
}

export function normalizePeerInboxPreferences(value: unknown): PeerInboxPreferences {
  const raw = record(value);
  if (!raw) return { ...DEFAULT_PEER_INBOX_PREFERENCES, people: {} };
  const people: PeerInboxPreferences['people'] = {};
  for (const [id, entry] of Object.entries(record(raw.people) ?? {}).slice(0, PEOPLE_LIMIT)) {
    const arrival = record(entry)?.arrival;
    if (isPeerInboxActorId(id) && isPeerInboxArrival(arrival)) people[id] = { arrival };
  }
  const deviceName = typeof raw.deviceName === 'string' ? raw.deviceName.trim().slice(0, 80) : '';
  return {
    arrival: isPeerInboxArrival(raw.arrival) ? raw.arrival : DEFAULT_PEER_INBOX_PREFERENCES.arrival,
    scheduleMinutes: (PEER_INBOX_SCHEDULE_MINUTES as readonly unknown[]).includes(raw.scheduleMinutes)
      ? raw.scheduleMinutes as number : PEER_INBOX_SCHEDULE_DEFAULT,
    hourlyCap: clampPeerInboxCap(raw.hourlyCap),
    receiveMode: (PEER_INBOX_RECEIVE_MODES as readonly unknown[]).includes(raw.receiveMode)
      ? raw.receiveMode as PeerInboxReceiveMode : DEFAULT_PEER_INBOX_PREFERENCES.receiveMode,
    people,
    deviceName: deviceName || null,
  };
}

export type PeerInboxPreferencePatch = Partial<Pick<PeerInboxPreferences,
  'arrival' | 'scheduleMinutes' | 'hourlyCap' | 'receiveMode' | 'deviceName'>> & {
  person?: { id: string; arrival: PeerInboxArrival | null };
};

export function applyPeerInboxPreferencePatch(current: PeerInboxPreferences, patch: PeerInboxPreferencePatch): PeerInboxPreferences {
  const people = { ...current.people };
  if (patch.person && isPeerInboxActorId(patch.person.id)) {
    if (patch.person.arrival === null) delete people[patch.person.id];
    else if (isPeerInboxArrival(patch.person.arrival)) people[patch.person.id] = { arrival: patch.person.arrival };
  }
  const { person: _person, ...rest } = patch;
  return normalizePeerInboxPreferences({ ...current, ...rest, people });
}

export function peerInboxArrivalFor(preferences: PeerInboxPreferences, actorId: string): PeerInboxArrival {
  return preferences.people[actorId]?.arrival ?? preferences.arrival;
}

export function recentAutoRuns(runs: readonly number[] | undefined, now: number): number[] {
  return (runs ?? []).filter(at => Number.isFinite(at) && at > now - PEER_INBOX_CAP_WINDOW_MS && at <= now);
}

export function isPeerInboxCapReached(runs: readonly number[] | undefined, now: number, cap: number): boolean {
  return recentAutoRuns(runs, now).length >= clampPeerInboxCap(cap);
}

export interface PeerInboxPendingMessage {
  id: string;
  fromId: string;
  replyToId: string | null;
  requestedAt: string | null;
  attempts: number;
  claimed: boolean;
  recalled: boolean;
  createdAt: string;
}

export type PeerInboxDecision =
  | { handle: true; counted: boolean; continuation: boolean }
  | { handle: false; reason: 'ask' | 'waiting-schedule' | 'cap' | 'attempts' | 'busy' | 'recalled' };

export function decidePeerInboxHandling(input: {
  message: PeerInboxPendingMessage;
  preferences: PeerInboxPreferences;
  isContinuation: boolean;
  autoRuns: readonly number[] | undefined;
  scheduleDue: boolean;
  now: number;
}): PeerInboxDecision {
  const { message, preferences, isContinuation, now } = input;
  if (message.recalled) return { handle: false, reason: 'recalled' };
  if (message.claimed) return { handle: false, reason: 'busy' };
  if (message.requestedAt) return { handle: true, counted: false, continuation: isContinuation };
  if (message.attempts >= PEER_INBOX_AUTO_ATTEMPT_LIMIT) return { handle: false, reason: 'attempts' };
  const arrival = isContinuation ? 'now' : peerInboxArrivalFor(preferences, message.fromId);
  if (arrival === 'ask') return { handle: false, reason: 'ask' };
  if (arrival === 'scheduled' && !input.scheduleDue) return { handle: false, reason: 'waiting-schedule' };
  if (isPeerInboxCapReached(input.autoRuns, now, preferences.hourlyCap)) return { handle: false, reason: 'cap' };
  return { handle: true, counted: true, continuation: isContinuation };
}

export function isPeerInboxScheduleDue(lastRunAt: number | null, now: number, minutes: number): boolean {
  return lastRunAt === null || now - lastRunAt >= minutes * 60_000;
}

export const PEER_INBOX_TEXT_MAX = 8000;

export interface PeerInboxPerson {
  id: string;
  name: string;
  avatar?: string | null;
  orgName?: string;
  enterpriseName?: string;
  department?: string;
  colleague?: true;
}

export interface PeerInboxMessage {
  id: string;
  seq: string;
  threadId: string;
  fromId: string;
  toId: string;
  replyToId: string | null;
  text: string | null;
  createdAt: string;
  recalled: boolean;
  state?: 'new' | 'handled';
  handledAt?: string | null;
  outcome?: 'replied' | 'no_reply' | 'manual' | null;
  requestedAt?: string | null;
  attempts?: number;
  claimed?: boolean;
  routeDeviceId?: string | null;
}

export interface PeerInboxServerSettings {
  enabled: boolean;
  deviceId: string | null;
  revision: number;
  seenAt: string | null;
  unseen: number;
  thisDevice: string | null;
}

export interface PeerInboxContact extends PeerInboxPerson {
  relation: 'accepted' | 'outgoing' | 'incoming';
  receiving: boolean;
  createdAt: string;
}

export interface PeerInboxSnapshot {
  available: boolean;
  settings: PeerInboxServerSettings | null;
  preferences: PeerInboxPreferences;
  handlesHere: boolean;
  messages: PeerInboxMessage[];
  people: Record<string, PeerInboxPerson>;
  contacts: PeerInboxContact[];
  sessions: Record<string, string>;
  capped: string[];
  processing: string[];
}

export type PeerInboxAction =
  | { kind: 'enableHere' }
  | { kind: 'disable' }
  | { kind: 'seen' }
  | { kind: 'refresh' }
  | { kind: 'preferences'; patch: PeerInboxPreferencePatch }
  | { kind: 'handle'; messageId: string; here?: boolean }
  | { kind: 'mark'; messageId: string; state: 'handled' | 'new' }
  | { kind: 'recall'; messageId: string }
  | { kind: 'send'; to: string; text: string; replyToId?: string; sessionId?: string }
  | { kind: 'card'; rotate?: boolean }
  | { kind: 'previewCard'; token: string }
  | { kind: 'requestContact'; token: string }
  | { kind: 'decideContact'; actorId: string; accept: boolean }
  | { kind: 'removeContact'; actorId: string }
  | { kind: 'searchColleagues'; query: string };

export const PEER_INBOX_RESULT_CODES = [
  'UNAVAILABLE', 'RATE_LIMITED', 'NOT_FOUND', 'CONFLICT', 'NOT_HANDLING_DEVICE', 'DEVICE_REQUIRED', 'OFFLINE', 'FAILED',
] as const;
export type PeerInboxResultCode = (typeof PEER_INBOX_RESULT_CODES)[number];
export type PeerInboxActionResult<T = unknown> = { ok: true; data: T } | { ok: false; code: PeerInboxResultCode };

export interface PeerInboxThread {
  messages: PeerInboxMessage[];
  people: Record<string, PeerInboxPerson>;
}

export const PEER_INBOX_CHANGED_CHANNEL = 'maker:peer-inbox:changed';
