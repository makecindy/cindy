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
const MAX_LOAD_RETRY_MS = 8 * SCHEDULE_TICK_MS;
const MAX_CLAIM_RETRY_ATTEMPTS = 4;
const CHANGE_DEBOUNCE_MS = 250;
const LIST_LIMIT = 100;
const OUTBOUND_LIMIT = 500;
const CLAIM_LIMIT = 64;
const SESSION_LIMIT = 500;

interface InboxClaim {
  epoch: number;
  clientId?: string;
  peerId: string;
  continuation: boolean;
  settlement?: { operationId: string; outcome: PeerInboxOutcome };
}

interface ActiveClaim {
  epoch: number;
  stop(): void;
  delivering: boolean;
  missing: boolean;
  renewing: boolean;
}

interface InboxPage {
  messages: PeerInboxMessage[];
  people: Record<string, PeerInboxPerson>;
  nextBefore?: string | null;
}

export interface PeerInboxLocalState {
  threads: Record<string, string>;
  sessions: Record<string, string>;
  outbound: Record<string, string>;
  autoRuns: Record<string, number[]>;
  claims: Record<string, InboxClaim>;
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
  for (const [id, claim] of Object.entries(raw.claims && typeof raw.claims === 'object' && !Array.isArray(raw.claims) ? raw.claims as Record<string, unknown> : {})) {
    const entry = claim && typeof claim === 'object' ? claim as Record<string, unknown> : {};
    if (isPeerInboxActorId(id) && isPeerInboxActorId(entry.peerId) && typeof entry.epoch === 'number' && Number.isInteger(entry.epoch) && entry.epoch > 0) {
      const claim: InboxClaim = { epoch: entry.epoch, peerId: entry.peerId, continuation: entry.continuation === true };
      if (entry.clientId === peerInboxClientId(id, entry.epoch)) claim.clientId = entry.clientId;
      const pending = entry.settlement as Partial<NonNullable<InboxClaim['settlement']>> | undefined;
      if (typeof pending?.operationId === 'string' && pending.operationId.length > 0 && pending.operationId.length <= 128) {
        const outcome = pending.outcome;
        if (outcome?.kind === 'failed' || outcome?.kind === 'no_reply') {
          claim.settlement = { operationId: pending.operationId, outcome: { kind: outcome.kind } };
        } else if (outcome?.kind === 'reply' && typeof outcome.text === 'string' && outcome.text.trim()) {
          claim.settlement = { operationId: pending.operationId, outcome: { kind: 'reply', text: outcome.text.slice(0, PEER_INBOX_TEXT_MAX) } };
        }
      }
      claims[id] = claim;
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

function peerInboxClientId(messageId: string, epoch: number): string {
  return `peer-inbox:${messageId}:${epoch}`;
}

export interface PeerInboxDelivery {
  messageId: string;
  clientId: string;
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
  request(path: string, init: { method: 'GET' | 'POST'; body?: unknown; assertCurrent?: () => void }): Promise<unknown>;
  readPreference(key: string): Promise<unknown>;
  updatePreference(key: string, update: (value: unknown) => unknown): Promise<void>;
  deliver(input: PeerInboxDelivery): Promise<{ ok: true; sessionId: string } | { ok: false; code: string }>;
  isSessionUsable(sessionId: string): Promise<boolean>;
  hasPendingInput(sessionId: string, messageId: string, clientId?: string): Promise<boolean>;
  readLocal(): Promise<PeerInboxLocalState>;
  writeLocal(state: PeerInboxLocalState): Promise<void>;
  deviceName(): string;
  now(): number;
  createId(): string;
  setTimer(run: () => void, ms: number): () => void;
  notifyChanged(): void;
  warn(stage: string, error: unknown): void;
}

export const PEER_INBOX_UNAVAILABLE_CODES = new Set(['INBOX_UNAVAILABLE', 'ORGANIZATION_REQUIRED', 'HUMAN_REQUIRED']);

const isUnavailable = (error: unknown): boolean =>
  error instanceof PeerInboxError && (
    error.status === 404
    || PEER_INBOX_UNAVAILABLE_CODES.has(error.code)
    || error.code === 'UNAVAILABLE'
    || error.code === 'AUTH_REQUIRED'
  );

const isClaimGone = (error: unknown): boolean => error instanceof PeerInboxError
  && ['CLAIM_LOST', 'INBOX_MESSAGE_NOT_FOUND', 'INBOX_MESSAGE_SETTLED'].includes(error.code);

const isTransientHandleError = (error: unknown): boolean => {
  if (error instanceof PeerInboxError) {
    if (isUnavailable(error) || isClaimGone(error)) return false;
    return error.status !== undefined && (error.status >= 500 || error.status === 408 || error.status === 429);
  }
  return !(error instanceof Error && error.message === 'OWNER_CHANGED');
};

export function createPeerInbox(ports: PeerInboxPorts) {
  let disposed = false;
  let settings: PeerInboxServerSettings | null = null;
  let preferences = normalizePeerInboxPreferences(null);
  let local: PeerInboxLocalState | null = null;
  let loadingLocal: Promise<PeerInboxLocalState> | undefined;
  let localWrite = Promise.resolve();
  let available = true;
  let messages: PeerInboxMessage[] = [];
  let people: Record<string, PeerInboxPerson> = {};
  let contacts: PeerInboxContact[] = [];
  let capped = new Set<string>();
  const active = new Map<string, ActiveClaim>();
  const settling = new Map<string, Promise<void>>();
  let syncing: Promise<void> | null = null;
  let resync = false;
  let cancelDebounce: (() => void) | null = null;
  let cancelTick: (() => void) | null = null;
  let loadRetryAt: number | null = null;
  let loadRetryDelay = SCHEDULE_TICK_MS;
  const createClaimRetryState = () => ({ at: null as number | null, delay: SCHEDULE_TICK_MS, attempts: 0 });
  let immediateClaimRetryAt: number | null = null;
  const immediateClaimAttempts = new Map<string, { attempts: number; requestedAt: string | null; retryAt: number }>();
  let scheduledClaimRetry = createClaimRetryState();
  let claimRetryScheduleIds = new Set<string>();
  let inFlightClaim: { messageId: string; invalidated: boolean } | null = null;
  const clearAllClaimRetries = () => {
    if (inFlightClaim) inFlightClaim.invalidated = true;
    immediateClaimRetryAt = null;
    immediateClaimAttempts.clear();
    scheduledClaimRetry = createClaimRetryState();
    claimRetryScheduleIds.clear();
  };
  const isScheduledMessageCandidate = (message: PeerInboxMessage): boolean =>
    !message.requestedAt && !message.replyToId && peerInboxArrivalFor(preferences, message.fromId) === 'scheduled';

  const post = (path: string, body: Record<string, unknown> = {}, assertCurrent?: () => void) =>
    ports.request(path, { method: 'POST', body: { operationId: ports.createId(), ...body }, assertCurrent });
  const plain = (path: string, body: Record<string, unknown> = {}) => ports.request(path, { method: 'POST', body });

  function localState(): Promise<PeerInboxLocalState> {
    if (local) return Promise.resolve(local);
    return loadingLocal ??= ports.readLocal().then(value => local = normalizePeerInboxLocalState(value))
      .finally(() => { loadingLocal = undefined; });
  }

  function updateLocal(update: (state: PeerInboxLocalState) => PeerInboxLocalState): Promise<void> {
    const write = localWrite.then(async () => {
      const state = await localState();
      if (disposed) return;
      const next = update(state);
      if (next === state) return;
      await ports.writeLocal(next);
      local = next;
    });
    localWrite = write.catch(() => undefined);
    return write;
  }

  function stopClaim(messageId: string, epoch: number): void {
    const entry = active.get(messageId);
    if (entry?.epoch !== epoch) return;
    entry.stop();
    active.delete(messageId);
  }

  async function renewClaim(messageId: string, entry: ActiveClaim): Promise<void> {
    if (disposed || entry.renewing || !handlesClaimHere(messageId)) return;
    const claim = local?.claims[messageId];
    if (claim?.epoch !== entry.epoch || claim.settlement?.outcome.kind === 'failed') return;
    entry.renewing = true;
    try {
      if (!entry.delivering && !claim.settlement) {
        const sessionId = local?.sessions[messageId];
        const pending = sessionId ? await ports.hasPendingInput(sessionId, messageId, claim.clientId) : false;
        if (disposed || active.get(messageId) !== entry || local?.claims[messageId] !== claim || !handlesClaimHere(messageId)) return;
        if (!pending) {
          if (entry.missing) await settle(messageId, { kind: 'failed' }, claim.clientId);
          entry.missing = true;
          return;
        }
      }
      entry.missing = false;
      await plain(`/inbox/messages/${messageId}/claim`, { epoch: entry.epoch });
    } catch (error) {
      if (isClaimGone(error)) {
        await updateLocal(state => {
          if (state.claims[messageId]?.epoch !== entry.epoch || state.claims[messageId].settlement) return state;
          const { [messageId]: _lost, ...claims } = state.claims;
          return { ...state, claims };
        });
        stopClaim(messageId, entry.epoch);
        scheduleDebouncedSync();
      } else if (error instanceof PeerInboxError && error.code === 'NOT_HANDLING_DEVICE') {
        scheduleDebouncedSync();
      } else ports.warn('renew', error);
    } finally {
      entry.renewing = false;
    }
  }

  function keepClaim(messageId: string, epoch: number, delivering = false): ActiveClaim {
    const existing = active.get(messageId);
    if (existing?.epoch === epoch) return existing;
    if (existing) stopClaim(messageId, existing.epoch);
    const entry: ActiveClaim = {
      epoch, delivering, missing: false, renewing: false,
      stop: ports.setTimer(() => { void renewClaim(messageId, entry).catch(error => ports.warn('renew', error)); }, CLAIM_RENEW_MS),
    };
    active.set(messageId, entry);
    return entry;
  }

  const handlesHere = () => Boolean(settings?.enabled && settings.thisDevice && settings.deviceId === settings.thisDevice);
  const canProcessHere = () => Boolean(settings?.enabled && settings.thisDevice);
  const handlesMessageHere = (message: PeerInboxMessage): boolean => {
    if (message.routeDeviceId) return canProcessHere() && message.routeDeviceId === settings?.thisDevice;
    return handlesHere();
  };
  const handlesClaimHere = (messageId: string): boolean => {
    const message = messages.find(item => item.id === messageId);
    return message ? handlesMessageHere(message) : handlesHere();
  };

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
      ports.request(`/inbox/messages?box=in&limit=${LIST_LIMIT}`, { method: 'GET' }) as Promise<InboxPage>,
      ports.request(`/inbox/messages?box=out&limit=${LIST_LIMIT}`, { method: 'GET' }) as Promise<InboxPage>,
      ports.request('/inbox/contacts', { method: 'GET' }) as Promise<PeerInboxContact[]>,
    ]);
    const inboxMessages: PeerInboxMessage[] = [];
    const seenMessageIds = new Set<string>();
    const addInboxMessages = (pageMessages: readonly PeerInboxMessage[]) => {
      for (const message of pageMessages) {
        if (seenMessageIds.has(message.id)) continue;
        seenMessageIds.add(message.id);
        inboxMessages.push(message);
      }
    };
    addInboxMessages(inbound.messages);
    const inboxPeople = { ...outbound.people, ...inbound.people };
    const seenCursors = new Set<string>();
    let before = inbound.nextBefore;
    while (before && !disposed) {
      if (seenCursors.has(before)) break;
      seenCursors.add(before);
      const page = await ports.request(
        `/inbox/messages?box=in&state=new&limit=${LIST_LIMIT}&before=${encodeURIComponent(before)}`, { method: 'GET' },
      ) as InboxPage;
      addInboxMessages(page.messages);
      Object.assign(inboxPeople, page.people);
      before = page.nextBefore;
    }
    if (disposed) return;
    settings = nextSettings;
    preferences = normalizePeerInboxPreferences(preference);
    messages = [...inboxMessages, ...outbound.messages]
      .map((message, index) => ({ message, index, seq: BigInt(message.seq) }))
      .sort((a, b) => a.seq === b.seq ? a.index - b.index : (a.seq < b.seq ? 1 : -1))
      .map(entry => entry.message);
    people = inboxPeople;
    contacts = nextContacts;
    available = true;
  }

  async function startHandling(message: PeerInboxMessage, counted: boolean, continuation: boolean): Promise<void> {
    if (active.has(message.id) || !message.text) return;
    const state = await localState();
    if (state.claims[message.id]?.settlement || disposed) return;
    const usable = async (sessionId: string | undefined) => sessionId && await ports.isSessionUsable(sessionId) ? sessionId : null;
    const origin = continuation && message.replyToId ? await usable(state.outbound[message.replyToId]) : null;
    const personal = !continuation && preferences.receiveMode === 'person';
    const sessionId = origin ?? (personal ? await usable(state.threads[message.fromId]) : null);
    const claim = await plain(`/inbox/messages/${message.id}/claim`, {}) as { epoch: number };
    const clientId = peerInboxClientId(message.id, claim.epoch);
    const release = () => plain(`/inbox/messages/${message.id}/release`, { epoch: claim.epoch }).catch(error => ports.warn('release', error));
    try {
      await updateLocal(latest => {
        const uncompleted = Object.entries(latest.claims).filter(([id, entry]) => !entry.settlement && !active.has(id) && id !== message.id);
        const stale = new Set(uncompleted.slice(0, Math.max(0, uncompleted.length - CLAIM_LIMIT)).map(([id]) => id));
        return {
          ...latest,
          claims: {
            ...Object.fromEntries(Object.entries(latest.claims).filter(([id]) => !stale.has(id))),
            [message.id]: { epoch: claim.epoch, clientId, peerId: message.fromId, continuation },
          },
        };
      });
    } catch (error) {
      await release();
      throw error;
    }
    if (disposed) return;
    const activeClaim = keepClaim(message.id, claim.epoch, true);
    const delivered = await ports.deliver({
      messageId: message.id,
      clientId,
      peer: people[message.fromId] ?? { id: message.fromId, name: '' },
      text: message.text,
      continuation,
      sessionId,
      receiveMode: preferences.receiveMode,
    }).catch((error): { ok: false; code: string } => {
      ports.warn('deliver', error);
      return { ok: false, code: 'DELIVERY_FAILED' };
    });
    if (!delivered.ok) {
      activeClaim.delivering = false;
      await settle(message.id, { kind: 'failed' }, clientId);
      return;
    }
    const now = ports.now();
    await updateLocal(latest => ({
      ...latest,
      threads: personal ? { ...latest.threads, [message.fromId]: delivered.sessionId } : latest.threads,
      sessions: Object.fromEntries([...Object.entries(latest.sessions), [message.id, delivered.sessionId]].slice(-SESSION_LIMIT)),
      autoRuns: counted
        ? { ...latest.autoRuns, [message.fromId]: [...recentAutoRuns(latest.autoRuns[message.fromId], now), now] }
        : latest.autoRuns,
    })).finally(() => { activeClaim.delivering = false; });
  }

  async function pump(): Promise<void> {
    if (disposed) return;
    if (!canProcessHere()) {
      capped = new Set();
      return;
    }
    const state = await localState();
    if (disposed) return;
    if (!canProcessHere()) {
      capped = new Set();
      return;
    }
    const scheduleNow = ports.now();
    const freshScheduleDue = isPeerInboxScheduleDue(state.lastScheduleAt, scheduleNow, preferences.scheduleMinutes);
    const candidates = messages.filter(item => item.state === 'new' && handlesMessageHere(item)).reverse();
    const hasScheduledCandidates = candidates.some(isScheduledMessageCandidate);
    if (freshScheduleDue && candidates.length > 0) {
      await updateLocal(latest => ({ ...latest, lastScheduleAt: scheduleNow }));
      if (hasScheduledCandidates) {
        scheduledClaimRetry = createClaimRetryState();
      }
    }
    if (disposed) return;
    if (!canProcessHere()) {
      capped = new Set();
      clearAllClaimRetries();
      return;
    }
    const candidateIds = new Set(candidates.map(item => item.id));
    for (const id of immediateClaimAttempts.keys()) {
      if (!candidateIds.has(id)) immediateClaimAttempts.delete(id);
    }
    const nextCapped = new Set<string>();
    const nextRetryScheduleIds = new Set<string>();
    let nextImmediateRetryAt: number | null = null;
    const scheduleImmediateRetryAt = (at: number) => {
      nextImmediateRetryAt = nextImmediateRetryAt === null ? at : Math.min(nextImmediateRetryAt, at);
    };
    let scheduledTransientFailure = false;
    let scheduledRetryDeferred = false;
    for (const message of candidates) {
      if (disposed) return;
      if (!canProcessHere()) {
        capped = new Set();
        clearAllClaimRetries();
        return;
      }
      if (!handlesMessageHere(message)) continue;
      const isScheduledCandidate = isScheduledMessageCandidate(message);
      const requestedAt = message.requestedAt ?? null;
      const trackedImmediate = immediateClaimAttempts.get(message.id);
      if (!isScheduledCandidate && trackedImmediate && trackedImmediate.requestedAt === requestedAt) {
        if (trackedImmediate.attempts > MAX_CLAIM_RETRY_ATTEMPTS) continue;
        if (ports.now() < trackedImmediate.retryAt) {
          scheduleImmediateRetryAt(trackedImmediate.retryAt);
          continue;
        }
      }
      const inScheduledRetry = isScheduledCandidate && !freshScheduleDue && claimRetryScheduleIds.has(message.id);
      if (
        inScheduledRetry &&
        scheduledClaimRetry.at !== null &&
        ports.now() < scheduledClaimRetry.at
      ) {
        nextRetryScheduleIds.add(message.id);
        scheduledRetryDeferred = true;
        continue;
      }
      const scheduleDue = freshScheduleDue || claimRetryScheduleIds.has(message.id);
      const decision = decidePeerInboxHandling({
        message: {
          id: message.id, fromId: message.fromId, replyToId: message.replyToId, requestedAt,
          attempts: message.attempts ?? 0, claimed: message.claimed === true || active.has(message.id), recalled: message.recalled,
          createdAt: message.createdAt,
        },
        preferences,
        isContinuation: Boolean(message.replyToId),
        autoRuns: (local ?? state).autoRuns[message.fromId],
        scheduleDue,
        now: ports.now(),
      });
      if (!decision.handle) {
        if (decision.reason === 'cap') nextCapped.add(message.fromId);
        continue;
      }
      if (decision.counted && nextCapped.has(message.fromId)) {
        continue;
      }
      const claimAttempt = { messageId: message.id, invalidated: false };
      inFlightClaim = claimAttempt;
      const handledOk = await startHandling(message, decision.counted, decision.continuation)
        .then(() => true)
        .catch(error => {
          ports.warn('handle', error);
          if (isTransientHandleError(error)) {
            const usedScheduleWindow = scheduleDue && isScheduledCandidate;
            if (usedScheduleWindow) {
              scheduledTransientFailure = true;
              nextRetryScheduleIds.add(message.id);
            } else if (!claimAttempt.invalidated) {
              const latestTracked = immediateClaimAttempts.get(message.id);
              const priorAttempts =
                latestTracked && latestTracked.requestedAt === requestedAt
                  ? latestTracked.attempts
                  : 0;
              const nextAttempts = priorAttempts + 1;
              const delay = Math.min(SCHEDULE_TICK_MS * (2 ** (nextAttempts - 1)), MAX_LOAD_RETRY_MS);
              const retryAt = ports.now() + delay;
              immediateClaimAttempts.set(message.id, {
                attempts: nextAttempts,
                requestedAt,
                retryAt,
              });
              if (nextAttempts <= MAX_CLAIM_RETRY_ATTEMPTS) {
                scheduleImmediateRetryAt(retryAt);
              }
            }
          } else if (!isScheduledCandidate && !claimAttempt.invalidated) {
            immediateClaimAttempts.set(message.id, {
              attempts: MAX_CLAIM_RETRY_ATTEMPTS + 1,
              requestedAt,
              retryAt: Number.POSITIVE_INFINITY,
            });
          }
          return false;
        })
        .finally(() => {
          if (inFlightClaim === claimAttempt) inFlightClaim = null;
        });
      if (handledOk) {
        immediateClaimAttempts.delete(message.id);
      }
    }
    if (disposed) return;
    if (!canProcessHere()) {
      capped = new Set();
      clearAllClaimRetries();
      return;
    }
    immediateClaimRetryAt = nextImmediateRetryAt;
    if (scheduledTransientFailure) {
      if (scheduledClaimRetry.attempts < MAX_CLAIM_RETRY_ATTEMPTS) {
        scheduledClaimRetry.at = ports.now() + scheduledClaimRetry.delay;
        scheduledClaimRetry.delay = Math.min(scheduledClaimRetry.delay * 2, MAX_LOAD_RETRY_MS);
        scheduledClaimRetry.attempts += 1;
        claimRetryScheduleIds = nextRetryScheduleIds;
      } else {
        scheduledClaimRetry.at = null;
        claimRetryScheduleIds.clear();
      }
    } else if (scheduledRetryDeferred) {
      claimRetryScheduleIds = nextRetryScheduleIds;
    } else {
      scheduledClaimRetry = createClaimRetryState();
      claimRetryScheduleIds.clear();
    }
    capped = nextCapped;
  }

  async function runSync(reload: boolean): Promise<void> {
    let canPump = true;
    if (reload) {
      try {
        await load();
        loadRetryAt = null;
        loadRetryDelay = SCHEDULE_TICK_MS;
      } catch (error) {
        canPump = false;
        if (isUnavailable(error)) {
          available = false;
          settings = null;
          loadRetryAt = null;
          loadRetryDelay = SCHEDULE_TICK_MS;
        } else {
          loadRetryAt = ports.now() + loadRetryDelay;
          loadRetryDelay = Math.min(loadRetryDelay * 2, MAX_LOAD_RETRY_MS);
          ports.warn('sync', error);
        }
      }
    }
    try {
      for (const [id, entry] of active) {
        if (!handlesClaimHere(id)) stopClaim(id, entry.epoch);
      }
      if (canProcessHere() && !disposed) {
        const state = await localState();
        await Promise.all(Object.entries(state.claims).filter(([id, claim]) => claim.settlement && handlesClaimHere(id))
          .map(([id]) => flushSettlement(id)));
        for (const [id, claim] of Object.entries(state.claims)) {
          if (disposed) break;
          if (!claim.settlement && state.sessions[id] && !active.has(id) && local?.claims[id] === claim && handlesClaimHere(id)) {
            await renewClaim(id, keepClaim(id, claim.epoch));
          }
        }
      }
      if (canPump) await pump();
    } catch (error) {
      ports.warn('sync', error);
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

  function scheduleDebouncedSync(): void {
    if (disposed || cancelDebounce) return;
    cancelDebounce = ports.setTimer(() => {
      cancelDebounce?.();
      cancelDebounce = null;
      void sync();
    }, CHANGE_DEBOUNCE_MS);
  }

  function noteChanged(): void {
    if (disposed) return;
    if (inFlightClaim) inFlightClaim.invalidated = true;
    immediateClaimRetryAt = null;
    immediateClaimAttempts.clear();
    scheduledClaimRetry = createClaimRetryState();
    scheduleDebouncedSync();
  }

  function scheduleWaiting(): boolean {
    return messages.some(message => message.state === 'new' && !message.claimed && !message.requestedAt
      && handlesMessageHere(message)
      && peerInboxArrivalFor(preferences, message.fromId) === 'scheduled');
  }

  function start(): void {
    cancelTick ??= ports.setTimer(() => {
      if (loadRetryAt !== null && ports.now() >= loadRetryAt) {
        void sync();
        return;
      }
      if (!canProcessHere()) return;
      const dueImmediate = immediateClaimRetryAt !== null && ports.now() >= immediateClaimRetryAt;
      const dueScheduled = scheduledClaimRetry.at !== null && ports.now() >= scheduledClaimRetry.at;
      if (dueImmediate || dueScheduled) {
        if (dueImmediate) immediateClaimRetryAt = null;
        if (dueScheduled) scheduledClaimRetry.at = null;
        void sync();
        return;
      }
      if (Object.entries(local?.claims ?? {}).some(([id, claim]) => claim.settlement && handlesClaimHere(id))) void sync(loadRetryAt === null);
      else if (loadRetryAt === null && scheduleWaiting()
        && isPeerInboxScheduleDue(local?.lastScheduleAt ?? null, ports.now(), preferences.scheduleMinutes)) void sync(false);
    }, SCHEDULE_TICK_MS);
    void sync();
  }

  function flushSettlement(messageId: string): Promise<void> {
    const existing = settling.get(messageId);
    if (existing) return existing;
    const flight = (async () => {
      const entry = (await localState()).claims[messageId];
      const pending = entry?.settlement;
      if (!pending || disposed) return;
      const { operationId, outcome } = pending;
      try {
        if (outcome.kind === 'failed') await plain(`/inbox/messages/${messageId}/release`, { epoch: entry.epoch });
        else if (outcome.kind === 'reply') {
          await plain('/inbox/messages', {
            operationId, to: entry.peerId, text: outcome.text, replyToId: messageId, settle: { epoch: entry.epoch },
          });
        } else await plain(`/inbox/messages/${messageId}/state`, {
          operationId, state: 'handled', outcome: 'no_reply', epoch: entry.epoch,
        });
      } catch (error) {
        ports.warn('settle', error);
        if (!isClaimGone(error) && !(error instanceof PeerInboxError && error.code === 'REPLY_TARGET_NOT_FOUND')) {
          if (!disposed && outcome.kind !== 'failed' && handlesClaimHere(messageId)) keepClaim(messageId, entry.epoch);
          return;
        }
      }
      await updateLocal(state => {
        if (state.claims[messageId]?.settlement?.operationId !== operationId) return state;
        const { [messageId]: _settled, ...claims } = state.claims;
        return { ...state, claims };
      });
      stopClaim(messageId, entry.epoch);
      noteChanged();
    })().catch(error => ports.warn('settle', error)).finally(() => { settling.delete(messageId); });
    settling.set(messageId, flight);
    return flight;
  }

  async function settle(messageId: string, outcome: PeerInboxOutcome, clientId?: string): Promise<void> {
    try {
      await updateLocal(state => {
        const entry = state.claims[messageId];
        if (!entry || entry.settlement || (entry.clientId && entry.clientId !== clientId)) return state;
        const finalOutcome: PeerInboxOutcome = outcome.kind !== 'reply' ? outcome
          : entry.continuation ? { kind: 'no_reply' } : { kind: 'reply', text: outcome.text.slice(0, PEER_INBOX_TEXT_MAX) };
        return {
          ...state,
          claims: { ...state.claims, [messageId]: { ...entry, settlement: { operationId: ports.createId(), outcome: finalOutcome } } },
        };
      });
      const claim = local?.claims[messageId];
      if (!claim || (claim.clientId && claim.clientId !== clientId)) return;
      if (claim.settlement?.outcome.kind === 'failed') {
        stopClaim(messageId, claim.epoch);
      }
      await flushSettlement(messageId);
    } catch (error) {
      ports.warn('settle', error);
    }
  }

  async function act(action: PeerInboxAction, options?: { assertCurrent?: () => void; operationId?: string }): Promise<unknown> {
    switch (action.kind) {
      case 'enableHere': {
        const current = settings ?? await ports.request('/inbox/settings', { method: 'GET' }) as PeerInboxServerSettings;
        if (!current.thisDevice) throw new PeerInboxError('DEVICE_REQUIRED');
        await post('/inbox/settings', { expectedRevision: current.revision, enabled: true, deviceId: current.thisDevice });
        try {
          await ports.updatePreference(PEER_INBOX_PREFERENCE_KEY, value =>
            applyPeerInboxPreferencePatch(normalizePeerInboxPreferences(value), { deviceName: ports.deviceName() }));
        } catch (error) {
          await sync().catch(() => undefined);
          throw error;
        }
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
        await post(`/inbox/messages/${action.messageId}/request`, action.here ? { here: true } : {});
        if (inFlightClaim?.messageId === action.messageId) inFlightClaim.invalidated = true;
        immediateClaimAttempts.delete(action.messageId);
        claimRetryScheduleIds.delete(action.messageId);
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
          ...(options?.operationId ? { operationId: options.operationId } : {}),
        }, options?.assertCurrent) as { id?: string };
        const id = sent.id;
        const sessionId = action.sessionId;
        if (id && sessionId) {
          await updateLocal(state => ({
            ...state, outbound: Object.fromEntries([...Object.entries(state.outbound), [id, sessionId]].slice(-OUTBOUND_LIMIT)),
          })).catch(error => ports.warn('remember-outbound', error));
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

  async function history(peerId: string, options?: { limit?: number; before?: string; assertCurrent?: () => void }): Promise<InboxPage> {
    if (!isPeerInboxActorId(peerId)) throw new PeerInboxError('INVALID_ARGS');
    const limit = Math.min(LIST_LIMIT, Math.max(1, Math.trunc(options?.limit ?? 20)));
    const params = new URLSearchParams({ box: 'all', peer: peerId, limit: String(limit) });
    if (options?.before) params.set('before', options.before);
    const page = await ports.request(`/inbox/messages?${params.toString()}`, {
      method: 'GET',
      assertCurrent: options?.assertCurrent,
    }) as InboxPage;
    const normalizedPeer = peerId.toLowerCase();
    return {
      messages: (page.messages ?? []).filter(
        message => message.fromId.toLowerCase() === normalizedPeer || message.toId.toLowerCase() === normalizedPeer,
      ),
      people: page.people ?? {},
      nextBefore: page.nextBefore ?? null,
    };
  }

  function dispose(): void {
    disposed = true;
    cancelDebounce?.();
    cancelTick?.();
    for (const entry of active.values()) entry.stop();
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
    history,
    thread: (threadId: string) => ports.request(`/inbox/threads/${threadId}`, { method: 'GET' }),
    isCapped: (actorId: string) => isPeerInboxCapReached(local?.autoRuns[actorId], ports.now(), preferences.hourlyCap),
    dispose,
  };
}

export type PeerInbox = ReturnType<typeof createPeerInbox>;
