import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useSyncExternalStore } from 'react';
import {
  parseChatQuoteSegments,
  type ChatQuote,
} from '@cindy/maker-shared/chat-quotes';

export type { ChatQuote };

export interface OrderedQuoteDraft {
  encodedBody: string;
  projectedText: string;
}

export const QUOTE_MAX_CHARS = 4000;

export function truncateQuoteText(text: string): string {
  if (text.length <= QUOTE_MAX_CHARS) return text;
  const splitsSurrogatePair = (text.codePointAt(QUOTE_MAX_CHARS - 1) ?? 0) > 0xffff;
  return `${text.slice(0, splitsSurrogatePair ? QUOTE_MAX_CHARS - 1 : QUOTE_MAX_CHARS)}…`;
}

const STORAGE_KEY_PREFIX = 'xdt.chatQuotes.v1';
const PERSIST_DEBOUNCE_MS = 400;
const MAX_CACHED_SESSIONS = 64;
const EMPTY_QUOTES: readonly ChatQuote[] = Object.freeze([]);

const quotesBySession = new Map<string, readonly ChatQuote[]>();
const orderedDraftBySession = new Map<string, OrderedQuoteDraft>();
const clearedSessions = new Set<string>();
const hydratedSessions = new Set<string>();
const listenersBySession = new Map<string, Set<() => void>>();
const pendingPersistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingStorageOperations = new Map<string, Promise<void>>();
const MAX_MUTATION_EPOCH_ENTRIES = MAX_CACHED_SESSIONS * 4;
const mutationEpochs = new Map<string, number>();
let mutationCounter = 0;
let mutationEpochFloor = 0;

function bumpMutationEpoch(normalized: string): void {
  mutationEpochs.delete(normalized);
  mutationEpochs.set(normalized, ++mutationCounter);
  while (mutationEpochs.size > MAX_MUTATION_EPOCH_ENTRIES) {
    const oldest = mutationEpochs.keys().next().value;
    if (oldest === undefined) break;
    mutationEpochs.delete(oldest);
    mutationEpochFloor = ++mutationCounter;
  }
}

function readMutationEpoch(normalized: string): number {
  return mutationEpochs.get(normalized) ?? mutationEpochFloor;
}

function isSessionPinned(key: string): boolean {
  return (
    pendingPersistTimers.has(key) ||
    pendingStorageOperations.has(key) ||
    listenersBySession.has(key)
  );
}

function trimQuoteCaches(): void {
  if (quotesBySession.size <= MAX_CACHED_SESSIONS) return;
  for (const key of [...quotesBySession.keys()]) {
    if (quotesBySession.size <= MAX_CACHED_SESSIONS) break;
    if (isSessionPinned(key)) continue;
    quotesBySession.delete(key);
    orderedDraftBySession.delete(key);
    hydratedSessions.delete(key);
  }
}

function trimHydratedSessions(): void {
  if (hydratedSessions.size <= MAX_CACHED_SESSIONS) return;
  for (const key of [...hydratedSessions]) {
    if (hydratedSessions.size <= MAX_CACHED_SESSIONS) break;
    if (isSessionPinned(key) || quotesBySession.has(key)) continue;
    hydratedSessions.delete(key);
  }
}

function trimClearedSessions(): void {
  if (clearedSessions.size <= MAX_CACHED_SESSIONS) return;
  for (const key of [...clearedSessions]) {
    if (clearedSessions.size <= MAX_CACHED_SESSIONS) break;
    if (isSessionPinned(key)) continue;
    clearedSessions.delete(key);
  }
}

export function appendQuote(sessionId: string, quote: ChatQuote): void {
  const normalized = normalizeSessionId(sessionId);
  if (!normalized || !quote.text) return;
  const next = [...(quotesBySession.get(normalized) ?? []), quote];
  setQuotesInternal(normalized, next);
}

export function getQuotes(sessionId: string): readonly ChatQuote[] {
  const normalized = normalizeSessionId(sessionId);
  if (!normalized) return EMPTY_QUOTES;
  return quotesBySession.get(normalized) ?? EMPTY_QUOTES;
}

export function setQuotes(sessionId: string, quotes: readonly ChatQuote[]): void {
  const normalized = normalizeSessionId(sessionId);
  if (!normalized) return;
  if (quotes.length === 0) {
    clearQuotesInternal(normalized);
    return;
  }
  setQuotesInternal(normalized, [...quotes]);
}

export function setOrderedQuoteDraft(
  sessionId: string,
  quotes: readonly ChatQuote[],
  draft: OrderedQuoteDraft,
): void {
  const normalized = normalizeSessionId(sessionId);
  if (!normalized) return;
  if (quotes.length === 0 || !draft.encodedBody || !orderedDraftMatchesQuotes(draft, quotes)) {
    setQuotes(normalized, quotes);
    return;
  }
  setQuotesInternal(normalized, [...quotes], draft);
}

export function resolveOrderedQuoteDraft(
  sessionId: string,
  projectedText: string,
  quotes: readonly ChatQuote[],
): OrderedQuoteDraft | null {
  const normalized = normalizeSessionId(sessionId);
  const draft = normalized ? orderedDraftBySession.get(normalized) : undefined;
  if (!draft || draft.projectedText !== projectedText) return null;
  const storedQuotes = quotesBySession.get(normalized) ?? EMPTY_QUOTES;
  if (!sameQuotes(storedQuotes, quotes)) return null;
  return draft;
}

export function clearQuotes(sessionId: string): void {
  const normalized = normalizeSessionId(sessionId);
  if (!normalized) return;
  clearQuotesInternal(normalized);
}

export function subscribeQuotes(sessionId: string, listener: () => void): () => void {
  const normalized = normalizeSessionId(sessionId);
  if (!normalized) return () => undefined;
  let set = listenersBySession.get(normalized);
  if (!set) {
    set = new Set();
    listenersBySession.set(normalized, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listenersBySession.delete(normalized);
  };
}

export function hasQuoteDraftForFork(sessionId: string, keys: readonly string[]): boolean {
  const id = normalizeSessionId(sessionId);
  return !id || quotesBySession.has(id) || clearedSessions.has(id) || keys.includes(storageKeyForSession(id));
}

export async function hydrateQuotes(sessionId: string): Promise<void> {
  const normalized = normalizeSessionId(sessionId);
  if (!normalized || hydratedSessions.has(normalized)) return;
  hydratedSessions.add(normalized);
  trimHydratedSessions();
  if (quotesBySession.has(normalized) || clearedSessions.has(normalized)) return;

  const epochAtRead = readMutationEpoch(normalized);
  const stored = await AsyncStorage.getItem(storageKeyForSession(normalized)).catch(() => null);
  if (!stored) return;
  if (quotesBySession.has(normalized) || clearedSessions.has(normalized)) return;
  if (readMutationEpoch(normalized) !== epochAtRead) return;
  const parsed = parseStoredState(stored);
  if (parsed.quotes.length === 0) return;
  quotesBySession.delete(normalized);
  quotesBySession.set(normalized, Object.freeze(parsed.quotes));
  if (parsed.orderedDraft) {
    orderedDraftBySession.delete(normalized);
    orderedDraftBySession.set(normalized, Object.freeze(parsed.orderedDraft));
  }
  trimQuoteCaches();
  notify(normalized);
}

export function useSessionQuotes(sessionId: string | null | undefined): readonly ChatQuote[] {
  const normalized = sessionId ? normalizeSessionId(sessionId) : '';
  const subscribe = useCallback(
    (listener: () => void) => (normalized ? subscribeQuotes(normalized, listener) : () => undefined),
    [normalized],
  );
  const getSnapshot = useCallback(
    () => (normalized ? (quotesBySession.get(normalized) ?? EMPTY_QUOTES) : EMPTY_QUOTES),
    [normalized],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function setQuotesInternal(
  normalized: string,
  quotes: ChatQuote[],
  orderedDraft?: OrderedQuoteDraft,
): void {
  bumpMutationEpoch(normalized);
  const frozen = Object.freeze(quotes);
  quotesBySession.delete(normalized);
  quotesBySession.set(normalized, frozen);
  const frozenDraft = orderedDraft ? Object.freeze({ ...orderedDraft }) : undefined;
  if (frozenDraft) {
    orderedDraftBySession.delete(normalized);
    orderedDraftBySession.set(normalized, frozenDraft);
  } else orderedDraftBySession.delete(normalized);
  clearedSessions.delete(normalized);
  schedulePersist(normalized, frozen, frozenDraft);
  trimQuoteCaches();
  notify(normalized);
}

function clearQuotesInternal(normalized: string): void {
  bumpMutationEpoch(normalized);
  cancelPendingPersist(normalized);
  const hadValue = quotesBySession.delete(normalized);
  orderedDraftBySession.delete(normalized);
  clearedSessions.add(normalized);
  trimClearedSessions();
  enqueueStorageOperation(normalized, () =>
    AsyncStorage.removeItem(storageKeyForSession(normalized)),
  );
  if (hadValue) notify(normalized);
}

function notify(normalized: string): void {
  const set = listenersBySession.get(normalized);
  if (!set) return;
  for (const listener of [...set]) listener();
}

function parseStoredState(stored: string): {
  quotes: ChatQuote[];
  orderedDraft: OrderedQuoteDraft | null;
} {
  try {
    const raw: unknown = JSON.parse(stored);
    if (Array.isArray(raw)) return { quotes: readStoredQuotes(raw), orderedDraft: null };
    if (!raw || typeof raw !== 'object') return { quotes: [], orderedDraft: null };
    const record = raw as { quotes?: unknown; orderedDraft?: unknown };
    const quotes = readStoredQuotes(record.quotes);
    const ordered = record.orderedDraft;
    const orderedDraftCandidate = ordered && typeof ordered === 'object'
      && typeof (ordered as { encodedBody?: unknown }).encodedBody === 'string'
      && typeof (ordered as { projectedText?: unknown }).projectedText === 'string'
      ? {
          encodedBody: (ordered as { encodedBody: string }).encodedBody,
          projectedText: (ordered as { projectedText: string }).projectedText,
        }
      : null;
    const orderedDraft = orderedDraftCandidate
      && orderedDraftMatchesQuotes(orderedDraftCandidate, quotes)
      ? orderedDraftCandidate
      : null;
    return { quotes, orderedDraft };
  } catch {
    return { quotes: [], orderedDraft: null };
  }
}

function readStoredQuotes(value: unknown): ChatQuote[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is ChatQuote =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as { text?: unknown }).text === 'string' &&
      ((item as { sourcePath?: unknown }).sourcePath === undefined ||
        typeof (item as { sourcePath?: unknown }).sourcePath === 'string'),
  );
}

function sameQuotes(left: readonly ChatQuote[], right: readonly ChatQuote[]): boolean {
  return left.length === right.length && left.every((quote, index) => {
    const other = right[index];
    return !!other
      && quote.text === other.text
      && quote.sourcePath === other.sourcePath
      && quote.startLine === other.startLine
      && quote.endLine === other.endLine;
  });
}

function orderedDraftMatchesQuotes(
  draft: OrderedQuoteDraft,
  quotes: readonly ChatQuote[],
): boolean {
  const encodedQuotes = parseChatQuoteSegments(draft.encodedBody)
    .flatMap((segment) => (segment.kind === 'quote' ? [segment.quote] : []));
  return sameQuotes(encodedQuotes, quotes);
}

function normalizeSessionId(sessionId: string): string {
  return sessionId.trim();
}

function storageKeyForSession(normalized: string): string {
  return `${STORAGE_KEY_PREFIX}.${encodeURIComponent(normalized)}`;
}

function schedulePersist(
  normalized: string,
  quotes: readonly ChatQuote[],
  orderedDraft?: OrderedQuoteDraft,
): void {
  cancelPendingPersist(normalized);
  const timer = setTimeout(() => {
    pendingPersistTimers.delete(normalized);
    void persistIfCurrent(normalized, quotes, orderedDraft);
  }, PERSIST_DEBOUNCE_MS);
  pendingPersistTimers.set(normalized, timer);
}

function cancelPendingPersist(normalized: string): void {
  const timer = pendingPersistTimers.get(normalized);
  if (!timer) return;
  clearTimeout(timer);
  pendingPersistTimers.delete(normalized);
}

async function persistIfCurrent(
  normalized: string,
  quotes: readonly ChatQuote[],
  orderedDraft?: OrderedQuoteDraft,
): Promise<void> {
  if (clearedSessions.has(normalized)) return;
  if (quotesBySession.get(normalized) !== quotes) return;
  if (orderedDraftBySession.get(normalized) !== orderedDraft) return;
  const storedValue = orderedDraft
    ? { version: 2, quotes, orderedDraft }
    : quotes;
  await enqueueStorageOperation(normalized, () =>
    AsyncStorage.setItem(storageKeyForSession(normalized), JSON.stringify(storedValue)),
  );
}

function enqueueStorageOperation(
  normalized: string,
  operation: () => Promise<void>,
): Promise<void> {
  const previous = pendingStorageOperations.get(normalized) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(operation)
    .catch(() => undefined);
  pendingStorageOperations.set(normalized, next);
  void next.finally(() => {
    if (pendingStorageOperations.get(normalized) === next) {
      pendingStorageOperations.delete(normalized);
    }
  });
  return next;
}

export const __testing = {
  persistDebounceMs: PERSIST_DEBOUNCE_MS,
  storageKeyForSession,
  storageKeyPrefix: STORAGE_KEY_PREFIX,
  reset(): void {
    for (const timer of pendingPersistTimers.values()) clearTimeout(timer);
    pendingPersistTimers.clear();
    pendingStorageOperations.clear();
    quotesBySession.clear();
    orderedDraftBySession.clear();
    clearedSessions.clear();
    hydratedSessions.clear();
    mutationEpochs.clear();
    mutationEpochFloor = ++mutationCounter;
    listenersBySession.clear();
  },
};
