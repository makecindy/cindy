import {
  applyPeerInboxPreferencePatch,
  decidePeerInboxHandling,
  isPeerInboxActorId,
  isPeerInboxCapReached,
  isPeerInboxScheduleDue,
  normalizePeerInboxPreferences,
  peerInboxArrivalFor,
  PEER_INBOX_PREFERENCE_KEY,
  recentAutoRuns,
  PEER_INBOX_TEXT_MAX,
  type PeerInboxAction,
  type PeerInboxContact,
  type PeerInboxMessage,
  type PeerInboxPerson,
  type PeerInboxPreferences,
  type PeerInboxServerSettings,
  type PeerInboxSnapshot,
} from '../../shared/peerInbox.js';

export type {
  PeerInboxAction, PeerInboxContact, PeerInboxMessage, PeerInboxPerson, PeerInboxServerSettings, PeerInboxSnapshot,
} from '../../shared/peerInbox.js';

const CLAIM_RENEW_MS = 60_000;
const SCHEDULE_TICK_MS = 60_000;
const CHANGE_DEBOUNCE_MS = 250;
const LIST_LIMIT = 100;
const OUTBOUND_LIMIT = 500;
const CLAIM_LIMIT = 64;
const SESSION_LIMIT = 500;

export interface PeerInboxLocalState {
  threads: Record<string, string>;
  sessions: Record<string, string>;
  outbound: Record<string, string>;
  autoRuns: Record<string, number[]>;
  claims: Record<string, { epoch: number; peerId: string; continuation: boolean }>;
  lastScheduleAt: number | null;
}

export const EMPTY_PEER_INBOX_LOCAL_STATE: PeerInboxLocalState = { threads: {}, sessions: {}, outbound: {}, autoRuns: {}, claims: {}, lastScheduleAt: null };

export function normalizePeerInboxLocalState(value: unknown): PeerInboxLocalState {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const strings = (input: unknown): Record<string, string> => Object.fromEntries(
    Object.entries(input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {})
      .filter((entry): entry is [string, string] => isPeerInboxActorId(entry[0]) && typeof entry[1] === 'string' && entry[1].length > 0 && entry[1].length <= 128),
  );
  const autoRuns: Record<string, number[]> = {};
  for (const [id, runs] of Object.entries(raw.autoRuns && typeof raw.autoRuns === 'object' && !Array.isArray(raw.autoRuns) ? raw.autoRuns as Record<string, unknown> : {})) {
    if (isPeerInboxActorId(id) && Array.isArray(runs)) autoRuns[id] = runs.filter((at): at is number => typeof at === 'number' && Number.isFinite(at)).slice(-64);
  }
  const claims: PeerInboxLocalState['claims'] = {};
  for (const [id, claim] of Object.entries(raw.claims && typeof raw.claims === 'object' && !Array.isArray(raw.claims) ? raw.claims as Record<string, unknown> : {}).slice(-CLAIM_LIMIT)) {
    const entry = claim && typeof claim === 'object' ? claim as Record<string, unknown> : {};
    if (isPeerInboxActorId(id) && isPeerInboxActorId(entry.peerId) && typeof entry.epoch === 'number' && Number.isInteger(entry.epoch) && entry.epoch > 0) {
      claims[id] = { epoch: entry.epoch, peerId: entry.peerId, continuation: entry.continuation === true };
    }
  }
  return {
    threads: strings(raw.threads),
    sessions: Object.fromEntries(Object.entries(strings(raw.sessions)).slice(-SESSION_LIMIT)),
    outbound: Object.fromEntries(Object.entries(strings(raw.outbound)).slice(-OUTBOUND_LIMIT)),
    autoRuns,
    claims,
    lastScheduleAt: typeof raw.lastScheduleAt === 'number' && Number.isFinite(raw.lastScheduleAt) ? raw.lastScheduleAt : null,
  };
}

export interface PeerInboxDelivery {
  messageId: string;
  peer: PeerInboxPerson;
  text: string;
  continuation: boolean;
  sessionId: string | null;
  receiveMode: PeerInboxPreferences['receiveMode'];
}

export type PeerInboxOutcome = { kind: 'reply'; text: string } | { kind: 'no_reply' } | { kind: 'failed' };

export class PeerInboxError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(code);
    this.name = 'PeerInboxError';
  }
}

export interface PeerInboxPorts {
  request(path: string, init: { method: 'GET' | 'POST'; body?: unknown }): Promise<unknown>;
  readPreference(key: string): Promise<unknown>;
  updatePreference(key: string, update: (value: unknown) => unknown): Promise<void>;
  deliver(input: PeerInboxDelivery): Promise<{ ok: true; sessionId: string } | { ok: false; code: string }>;
  isSessionUsable(sessionId: string): Promise<boolean>;
  readLocal(): Promise<PeerInboxLocalState>;
  writeLocal(state: PeerInboxLocalState): Promise<void>;
  deviceName(): string;
  now(): number;
  createId(): string;
  setTimer(run: () => void, ms: number): () => void;
  notifyChanged(): void;
  warn(stage: string, error: unknown): void;
}

interface ActiveHandling {
  epoch: number;
  peerId: string;
  continuation: boolean;
  stopRenew: () => void;
}

const isUnavailable = (error: unknown): boolean =>
  error instanceof PeerInboxError && (error.status === 404 || error.code === 'UNAVAILABLE' || error.code === 'AUTH_REQUIRED' || error.code === 'HUMAN_REQUIRED');

export function createPeerInbox(ports: PeerInboxPorts) {
  let disposed = false;
  let settings: PeerInboxServerSettings | null = null;
  let preferences = normalizePeerInboxPreferences(null);
  let local: PeerInboxLocalState | null = null;
  let available = true;
  let messages: PeerInboxMessage[] = [];
  let people: Record<string, PeerInboxPerson> = {};
  let contacts: PeerInboxContact[] = [];
  let capped = new Set<string>();
  const active = new Map<string, ActiveHandling>();
  let syncing: Promise<void> | null = null;
  let resync = false;
  let cancelDebounce: (() => void) | null = null;
  let cancelTick: (() => void) | null = null;

  const post = (path: string, body: Record<string, unknown> = {}) =>
    ports.request(path, { method: 'POST', body: { operationId: ports.createId(), ...body } });
  const plain = (path: string, body: Record<string, unknown> = {}) => ports.request(path, { method: 'POST', body });

  async function localState(): Promise<PeerInboxLocalState> {
    local ??= normalizePeerInboxLocalState(await ports.readLocal());
    return local;
  }

  async function saveLocal(next: PeerInboxLocalState): Promise<void> {
    local = next;
    await ports.writeLocal(next);
  }

  const handlesHere = () => Boolean(settings?.enabled && settings.thisDevice && settings.deviceId === settings.thisDevice);

  function snapshot(): PeerInboxSnapshot {
    return {
      available,
      settings,
      preferences,
      handlesHere: handlesHere(),
      messages,
      people,
      contacts,
      sessions: local?.sessions ?? {},
      capped: [...capped],
      processing: [...active.keys()],
    };
  }

  async function load(): Promise<void> {
    const [nextSettings, preference, inbound, outbound, nextContacts] = await Promise.all([
      ports.request('/inbox/settings', { method: 'GET' }) as Promise<PeerInboxServerSettings>,
      ports.readPreference(PEER_INBOX_PREFERENCE_KEY),
      ports.request(`/inbox/messages?box=in&limit=${LIST_LIMIT}`, { method: 'GET' }) as Promise<{ messages: PeerInboxMessage[]; people: Record<string, PeerInboxPerson> }>,
      ports.request(`/inbox/messages?box=out&limit=${LIST_LIMIT}`, { method: 'GET' }) as Promise<{ messages: PeerInboxMessage[]; people: Record<string, PeerInboxPerson> }>,
      ports.request('/inbox/contacts', { method: 'GET' }) as Promise<PeerInboxContact[]>,
    ]);
    if (disposed) return;
    settings = nextSettings;
    preferences = normalizePeerInboxPreferences(preference);
    messages = [...inbound.messages, ...outbound.messages].sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? 1 : -1));
    people = { ...outbound.people, ...inbound.people };
    contacts = nextContacts;
    available = true;
  }

  async function startHandling(message: PeerInboxMessage, counted: boolean, continuation: boolean): Promise<void> {
    if (active.has(message.id) || !message.text) return;
    const state = await localState();
    const claim = await plain(`/inbox/messages/${message.id}/claim`) as { epoch: number };
    const usable = async (sessionId: string | undefined) => sessionId && await ports.isSessionUsable(sessionId) ? sessionId : null;
    const origin = continuation && message.replyToId ? await usable(state.outbound[message.replyToId]) : null;
    const personal = !origin && preferences.receiveMode === 'person';
    const sessionId = origin ?? (personal ? await usable(state.threads[message.fromId]) : null);
    const delivered = await ports.deliver({
      messageId: message.id, peer: people[message.fromId] ?? { id: message.fromId, name: '' }, text: message.text,
      continuation: Boolean(origin), sessionId, receiveMode: preferences.receiveMode,
    }).catch((error): { ok: false; code: string } => {
      ports.warn('deliver', error);
      return { ok: false, code: 'DELIVERY_FAILED' };
    });
    if (!delivered.ok) {
      await plain(`/inbox/messages/${message.id}/release`, { epoch: claim.epoch }).catch(error => ports.warn('release', error));
      return;
    }
    const stopRenew = ports.setTimer(() => {
      void plain(`/inbox/messages/${message.id}/claim`, { epoch: claim.epoch }).catch(error => ports.warn('renew', error));
    }, CLAIM_RENEW_MS);
    active.set(message.id, { epoch: claim.epoch, peerId: message.fromId, continuation: Boolean(origin), stopRenew });
    const now = ports.now();
    const latest = local ?? state;
    await saveLocal({
      ...latest,
      threads: personal ? { ...latest.threads, [message.fromId]: delivered.sessionId } : latest.threads,
      sessions: Object.fromEntries([...Object.entries(latest.sessions), [message.id, delivered.sessionId]].slice(-SESSION_LIMIT)),
      autoRuns: counted
        ? { ...latest.autoRuns, [message.fromId]: [...recentAutoRuns(latest.autoRuns[message.fromId], now), now] }
        : latest.autoRuns,
      claims: Object.fromEntries([
        ...Object.entries(latest.claims),
        [message.id, { epoch: claim.epoch, peerId: message.fromId, continuation: Boolean(origin) }],
      ].slice(-CLAIM_LIMIT)),
    });
  }

  async function pump(): Promise<void> {
    if (!handlesHere()) {
      capped = new Set();
      return;
    }
    const state = await localState();
    const now = ports.now();
    const scheduleDue = isPeerInboxScheduleDue(state.lastScheduleAt, now, preferences.scheduleMinutes);
    if (scheduleDue) await saveLocal({ ...state, lastScheduleAt: now });
    const nextCapped = new Set<string>();
    for (const message of messages.filter(item => item.state === 'new').reverse()) {
      if (disposed) return;
      const decision = decidePeerInboxHandling({
        message: {
          id: message.id, fromId: message.fromId, replyToId: message.replyToId, requestedAt: message.requestedAt ?? null,
          attempts: message.attempts ?? 0, claimed: message.claimed === true || active.has(message.id), recalled: message.recalled,
          createdAt: message.createdAt,
        },
        preferences,
        isContinuation: Boolean(message.replyToId && state.outbound[message.replyToId]),
        autoRuns: (local ?? state).autoRuns[message.fromId],
        scheduleDue,
        now,
      });
      if (!decision.handle) {
        if (decision.reason === 'cap') nextCapped.add(message.fromId);
        continue;
      }
      await startHandling(message, decision.counted, decision.continuation).catch(error => ports.warn('handle', error));
    }
    capped = nextCapped;
  }

  async function runSync(reload: boolean): Promise<void> {
    try {
      if (reload) await load();
      await pump();
    } catch (error) {
      if (isUnavailable(error)) {
        available = false;
        settings = null;
      } else ports.warn('sync', error);
    }
    if (!disposed) ports.notifyChanged();
  }

  function sync(reload = true): Promise<void> {
    if (disposed) return Promise.resolve();
    if (syncing) {
      resync = resync || reload;
      return syncing;
    }
    syncing = (async () => {
      let next = reload;
      do {
        resync = false;
        await runSync(next);
        next = true;
      } while (resync && !disposed);
    })().finally(() => { syncing = null; });
    return syncing;
  }

  function noteChanged(): void {
    if (disposed || cancelDebounce) return;
    cancelDebounce = ports.setTimer(() => {
      cancelDebounce?.();
      cancelDebounce = null;
      void sync();
    }, CHANGE_DEBOUNCE_MS);
  }

  function scheduleWaiting(): boolean {
    return messages.some(message => message.state === 'new' && !message.claimed && !message.requestedAt
      && peerInboxArrivalFor(preferences, message.fromId) === 'scheduled');
  }

  function start(): void {
    cancelTick ??= ports.setTimer(() => {
      if (!handlesHere() || !scheduleWaiting()) return;
      if (isPeerInboxScheduleDue(local?.lastScheduleAt ?? null, ports.now(), preferences.scheduleMinutes)) void sync(false);
    }, SCHEDULE_TICK_MS);
    void sync();
  }

  async function settle(messageId: string, outcome: PeerInboxOutcome): Promise<void> {
    const live = active.get(messageId);
    active.delete(messageId);
    live?.stopRenew();
    const state = await localState();
    const entry = live ?? state.claims[messageId];
    if (state.claims[messageId]) {
      const { [messageId]: _settled, ...claims } = state.claims;
      await saveLocal({ ...state, claims });
    }
    try {
      if (!entry) return;
      if (outcome.kind === 'failed') await plain(`/inbox/messages/${messageId}/release`, { epoch: entry.epoch });
      else if (outcome.kind === 'reply' && !entry.continuation) {
        await post('/inbox/messages', {
          to: entry.peerId, text: outcome.text.slice(0, PEER_INBOX_TEXT_MAX), replyToId: messageId, settle: { epoch: entry.epoch },
        });
      } else await post(`/inbox/messages/${messageId}/state`, { state: 'handled', outcome: 'no_reply', epoch: entry.epoch });
    } catch (error) {
      ports.warn('settle', error);
    } finally {
      noteChanged();
    }
  }

  async function act(action: PeerInboxAction): Promise<unknown> {
    switch (action.kind) {
      case 'enableHere': {
        const current = settings ?? await ports.request('/inbox/settings', { method: 'GET' }) as PeerInboxServerSettings;
        if (!current.thisDevice) throw new PeerInboxError('DEVICE_REQUIRED');
        await post('/inbox/settings', { expectedRevision: current.revision, enabled: true, deviceId: current.thisDevice });
        await ports.updatePreference(PEER_INBOX_PREFERENCE_KEY, value =>
          applyPeerInboxPreferencePatch(normalizePeerInboxPreferences(value), { deviceName: ports.deviceName() }));
        break;
      }
      case 'disable': {
        const current = settings ?? await ports.request('/inbox/settings', { method: 'GET' }) as PeerInboxServerSettings;
        await post('/inbox/settings', { expectedRevision: current.revision, enabled: false, deviceId: current.deviceId });
        break;
      }
      case 'seen':
        await post('/inbox/seen');
        break;
      case 'refresh':
        break;
      case 'preferences':
        await ports.updatePreference(PEER_INBOX_PREFERENCE_KEY, value =>
          applyPeerInboxPreferencePatch(normalizePeerInboxPreferences(value), action.patch));
        break;
      case 'handle':
        await post(`/inbox/messages/${action.messageId}/request`);
        break;
      case 'mark':
        await post(`/inbox/messages/${action.messageId}/state`, action.state === 'handled' ? { state: 'handled', outcome: 'manual' } : { state: 'new' });
        break;
      case 'recall':
        await post(`/inbox/messages/${action.messageId}/recall`);
        break;
      case 'send': {
        const text = action.text.trim();
        if (!text || text.length > PEER_INBOX_TEXT_MAX || !isPeerInboxActorId(action.to)) throw new PeerInboxError('INVALID_ARGS');
        const sent = await post('/inbox/messages', {
          to: action.to, text, ...(action.replyToId ? { replyToId: action.replyToId } : {}),
        }) as { id?: string };
        const id = sent.id;
        if (id && action.sessionId) {
          const state = await localState();
          await saveLocal({ ...state, outbound: Object.fromEntries([...Object.entries(state.outbound), [id, action.sessionId]].slice(-OUTBOUND_LIMIT)) });
        }
        await sync();
        return { id: id ?? null };
      }
      case 'card':
        return post('/inbox/card', { rotate: action.rotate === true });
      case 'previewCard':
        return plain('/inbox/card/preview', { token: action.token });
      case 'requestContact': {
        const result = await post('/inbox/contacts/request', { token: action.token });
        await sync();
        return result;
      }
      case 'decideContact':
        await post(`/inbox/contacts/${action.actorId}/decide`, { accept: action.accept });
        break;
      case 'removeContact':
        await post(`/inbox/contacts/${action.actorId}/remove`);
        break;
      case 'searchColleagues':
        return ports.request(`/inbox/colleagues?query=${encodeURIComponent(action.query.slice(0, 64))}`, { method: 'GET' });
    }
    await sync();
    return null;
  }

  async function targets(query: string): Promise<Array<PeerInboxPerson & { receiving: boolean }>> {
    const needle = query.trim().toLowerCase();
    await sync();
    const accepted = contacts.filter(contact => contact.relation === 'accepted')
      .filter(contact => !needle || [contact.name, contact.enterpriseName, contact.department].some(value => value?.toLowerCase().includes(needle)));
    const colleagues = await (ports.request(`/inbox/colleagues?query=${encodeURIComponent(needle.slice(0, 64))}`, { method: 'GET' }) as Promise<Array<PeerInboxPerson & { receiving: boolean }>>)
      .catch((error): Array<PeerInboxPerson & { receiving: boolean }> => {
        if (!(error instanceof PeerInboxError) || error.code !== 'ORGANIZATION_REQUIRED') ports.warn('colleagues', error);
        return [];
      });
    const seen = new Set<string>();
    return [...accepted, ...colleagues].filter(person => !seen.has(person.id) && Boolean(seen.add(person.id)));
  }

  function dispose(): void {
    disposed = true;
    cancelDebounce?.();
    cancelTick?.();
    for (const entry of active.values()) entry.stopRenew();
    active.clear();
  }

  return {
    start,
    sync,
    noteChanged,
    snapshot,
    act,
    settle,
    targets,
    thread: (threadId: string) => ports.request(`/inbox/threads/${threadId}`, { method: 'GET' }),
    isCapped: (actorId: string) => isPeerInboxCapReached(local?.autoRuns[actorId], ports.now(), preferences.hourlyCap),
    dispose,
  };
}

export type PeerInbox = ReturnType<typeof createPeerInbox>;
