import AsyncStorage from '@react-native-async-storage/async-storage';
import type { BotGroupQuoteView, BotGroupSelectionQuote } from '@cindy/maker-shared/botGroupChat';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';

export interface BotGroupDraftScope {
  deviceId: string;
  groupId: string;
  topicId?: string;
}

export interface BotGroupDraftPlugin {
  pluginId: string;
  name: string;
  organization: boolean;
  reference?: string;
}

export interface BotGroupDraft {
  text: string;
  title?: string;
  trackedMentions?: BotGroupTrackedMention[];
  selectionQuotes?: BotGroupSelectionQuote[];
  replyTo?: BotGroupQuoteView;
  plugin?: BotGroupDraftPlugin;
  alsoSendToMain?: true;
  updatedAt: number;
}

export interface BotGroupComposerDraftPatch {
  text: string;
  title?: string;
  trackedMentions?: readonly BotGroupTrackedMention[];
  selectionQuotes?: readonly BotGroupSelectionQuote[];
  plugin?: BotGroupDraftPlugin;
  alsoSendToMain?: boolean;
}

export type BotGroupComposerDraftPartialPatch = Partial<BotGroupComposerDraftPatch>;

export interface BotGroupPendingSubmissionHandle {
  submissionId: string;
  composerEpoch: number;
  replyQuoteEpoch: number;
}

interface StoredBotGroupDraftRecord {
  version: 2;
  draft?: BotGroupDraft;
  pendingSubmission?: BotGroupDraft;
  recoveredSubmissions?: BotGroupDraft[];
}

const STORAGE_PREFIX = '@cindy/bot-group-drafts:v1:';
const STORAGE_INDEX_PREFIX = '@cindy/bot-group-drafts-index:v1:';
const PERSIST_DEBOUNCE_MS = 250;
const MAX_MEMORY_ENTRIES = 128;
const MAX_MUTATION_EPOCH_ENTRIES = 256;
const MAX_RECOVERED_SUBMISSIONS = 5;

const memoryCache = new Map<string, BotGroupDraft>();
const activePendingSubmissions = new Map<string, { submissionId: string; draft: BotGroupDraft }>();
const recoveredSubmissions = new Map<string, BotGroupDraft[]>();
const pendingComposerPatches = new Map<string, BotGroupComposerDraftPartialPatch>();
const pendingReplyQuotePatches = new Map<string, BotGroupQuoteView | null>();
const hydratedKeys = new Set<string>();
const inFlightReads = new Map<string, Promise<BotGroupDraft | undefined>>();
const scopeListeners = new Map<string, Set<(draft: BotGroupDraft | undefined) => void>>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingStorageOperations = new Map<string, Promise<void>>();
const entryMutationEpochs = new Map<string, number>();
const composerMutationEpochs = new Map<string, number>();
const replyQuoteMutationEpochs = new Map<string, number>();
const ownerIndexEdits = new Map<string, Map<string, boolean>>();
let mutationCounter = 0;
let mutationEpochFloor = 0;
let storeResetEpoch = 0;
let submissionCounter = 0;

function subscribeMobileAuthOwnerSafe(listener: () => void): () => void {
  try {
    const subscribe = authOwnerGeneration.subscribeMobileAuthOwner;
    return typeof subscribe === 'function' ? subscribe(listener) : () => {};
  } catch {
    return () => {};
  }
}

function currentAccountKey(): string {
  try {
    return authOwnerGeneration.getMobileAuthOwner().accountKey;
  } catch {
    return '';
  }
}

function normalizeScope(scope: BotGroupDraftScope | null | undefined): {
  deviceId: string;
  groupId: string;
  topicId: string;
} | null {
  if (!scope) return null;
  const groupId = scope.groupId.trim();
  if (!groupId) return null;
  const deviceId = scope.deviceId.trim();
  const topicId = scope.topicId?.trim() ?? '';
  return { deviceId, groupId, topicId };
}

function makeCacheKey(accountKey: string, deviceId: string, groupId: string, topicId: string): string {
  return `${accountKey}\u0000${deviceId}\u0000${groupId}\u0000${topicId}`;
}

function makeStorageKey(accountKey: string, deviceId: string, groupId: string, topicId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(accountKey)}:${encodeURIComponent(deviceId)}:${encodeURIComponent(groupId)}:${encodeURIComponent(topicId)}`;
}

function makeIndexStorageKey(accountKey: string): string {
  return `${STORAGE_INDEX_PREFIX}${encodeURIComponent(accountKey)}`;
}

function makeIndexMember(deviceId: string, groupId: string, topicId: string): string {
  return `${deviceId}\u0000${groupId}\u0000${topicId}`;
}

function parseIndexMember(member: string): { deviceId: string; groupId: string; topicId: string } | null {
  const first = member.indexOf('\u0000');
  if (first < 0) return null;
  const second = member.indexOf('\u0000', first + 1);
  if (second < 0) return null;
  const deviceId = member.slice(0, first);
  const groupId = member.slice(first + 1, second);
  const topicId = member.slice(second + 1);
  if (!groupId) return null;
  return { deviceId, groupId, topicId };
}

function readFieldMutationEpoch(map: Map<string, number>, cKey: string): number {
  return map.get(cKey) ?? mutationEpochFloor;
}

function bumpFieldMutationEpoch(map: Map<string, number>, cKey: string): number {
  const next = ++mutationCounter;
  map.delete(cKey);
  map.set(cKey, next);
  return next;
}

function readEntryMutationEpoch(cKey: string): number {
  return entryMutationEpochs.get(cKey) ?? mutationEpochFloor;
}

function bumpEntryMutationEpoch(cKey: string): number {
  const next = ++mutationCounter;
  entryMutationEpochs.delete(cKey);
  entryMutationEpochs.set(cKey, next);
  trimMutationEpochs(cKey);
  return next;
}

function trimMemoryCache(protectedKey?: string): void {
  if (memoryCache.size <= MAX_MEMORY_ENTRIES) return;
  for (const key of [...memoryCache.keys()]) {
    if (memoryCache.size <= MAX_MEMORY_ENTRIES) break;
    if (
      key === protectedKey
      || persistTimers.has(key)
      || activePendingSubmissions.has(key)
      || recoveredSubmissions.has(key)
    ) {
      continue;
    }
    memoryCache.delete(key);
    hydratedKeys.delete(key);
  }
}

function trimMutationEpochs(protectedKey?: string): void {
  if (entryMutationEpochs.size <= MAX_MUTATION_EPOCH_ENTRIES) return;
  for (const key of [...entryMutationEpochs.keys()]) {
    if (entryMutationEpochs.size <= MAX_MUTATION_EPOCH_ENTRIES) break;
    if (
      key === protectedKey
      || persistTimers.has(key)
      || memoryCache.has(key)
      || activePendingSubmissions.has(key)
      || recoveredSubmissions.has(key)
    ) {
      continue;
    }
    entryMutationEpochs.delete(key);
    composerMutationEpochs.delete(key);
    replyQuoteMutationEpochs.delete(key);
    mutationEpochFloor = ++mutationCounter;
  }
}

function cloneTrackedMentions(
  items: readonly BotGroupTrackedMention[] | undefined,
): BotGroupTrackedMention[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.map((item) => ({
    botId: item.botId,
    label: item.label,
    start: item.start,
    ...(item.replyAuthor ? { replyAuthor: true as const } : {}),
  }));
}

function cloneSelectionQuotes(
  items: readonly BotGroupSelectionQuote[] | undefined,
): BotGroupSelectionQuote[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.map((item) => ({ authorName: item.authorName, text: item.text }));
}

function cloneQuoteView(quote: BotGroupQuoteView | null | undefined): BotGroupQuoteView | undefined {
  if (!quote) return undefined;
  return {
    messageId: quote.messageId,
    authorName: quote.authorName,
    authorKind: quote.authorKind,
    excerpt: quote.excerpt,
    attachmentCount: quote.attachmentCount,
    attachmentName: quote.attachmentName,
    sequence: quote.sequence,
    ...(quote.originalDeleted ? { originalDeleted: true } : {}),
  };
}

function clonePlugin(plugin: BotGroupDraftPlugin | undefined): BotGroupDraftPlugin | undefined {
  if (!plugin) return undefined;
  return {
    pluginId: plugin.pluginId,
    name: plugin.name,
    organization: plugin.organization,
    ...(plugin.reference !== undefined ? { reference: plugin.reference } : {}),
  };
}

function cloneComposerPartialPatch(
  patch: BotGroupComposerDraftPartialPatch,
): BotGroupComposerDraftPartialPatch {
  const next: BotGroupComposerDraftPartialPatch = {};
  if ('text' in patch && patch.text !== undefined) next.text = patch.text;
  if ('title' in patch) next.title = patch.title;
  if ('trackedMentions' in patch) next.trackedMentions = cloneTrackedMentions(patch.trackedMentions);
  if ('selectionQuotes' in patch) next.selectionQuotes = cloneSelectionQuotes(patch.selectionQuotes);
  if ('plugin' in patch) next.plugin = clonePlugin(patch.plugin);
  if ('alsoSendToMain' in patch) next.alsoSendToMain = patch.alsoSendToMain;
  return next;
}

function mergeComposerPartialPatch(
  previous: BotGroupComposerDraftPartialPatch | undefined,
  patch: BotGroupComposerDraftPartialPatch,
): BotGroupComposerDraftPartialPatch {
  return {
    ...(previous ? cloneComposerPartialPatch(previous) : {}),
    ...cloneComposerPartialPatch(patch),
  };
}

function cloneDraftList(items: readonly BotGroupDraft[] | undefined): BotGroupDraft[] | undefined {
  if (!items || items.length === 0) return undefined;
  return items.slice(-MAX_RECOVERED_SUBMISSIONS).map(cloneDraft);
}

function cloneDraft(draft: BotGroupDraft): BotGroupDraft {
  const trackedMentions = cloneTrackedMentions(draft.trackedMentions);
  const selectionQuotes = cloneSelectionQuotes(draft.selectionQuotes);
  const replyTo = cloneQuoteView(draft.replyTo);
  const plugin = clonePlugin(draft.plugin);
  return {
    text: draft.text,
    ...(draft.title ? { title: draft.title } : {}),
    ...(trackedMentions ? { trackedMentions } : {}),
    ...(selectionQuotes ? { selectionQuotes } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(plugin ? { plugin } : {}),
    ...(draft.alsoSendToMain ? { alsoSendToMain: true as const } : {}),
    updatedAt: draft.updatedAt,
  };
}

export function hasBotGroupDraftContent(draft: BotGroupDraft | null | undefined): boolean {
  if (!draft) return false;
  return (
    draft.text.length > 0
    || (draft.title?.length ?? 0) > 0
    || (draft.selectionQuotes?.length ?? 0) > 0
    || Boolean(draft.replyTo)
    || Boolean(draft.plugin)
  );
}

function normalizeDraft(draft: BotGroupDraft): BotGroupDraft | null {
  const text = draft.text;
  const title = draft.title && draft.title.length > 0 ? draft.title : undefined;
  const trackedMentions = text.length > 0 ? cloneTrackedMentions(draft.trackedMentions) : undefined;
  const selectionQuotes = cloneSelectionQuotes(draft.selectionQuotes);
  const replyTo = cloneQuoteView(draft.replyTo);
  const plugin = clonePlugin(draft.plugin);
  const candidate: BotGroupDraft = {
    text,
    ...(title ? { title } : {}),
    ...(trackedMentions ? { trackedMentions } : {}),
    ...(selectionQuotes ? { selectionQuotes } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(plugin ? { plugin } : {}),
    updatedAt: Number.isFinite(draft.updatedAt) ? draft.updatedAt : Date.now(),
  };
  if (!hasBotGroupDraftContent(candidate)) return null;
  if (draft.alsoSendToMain) candidate.alsoSendToMain = true;
  return candidate;
}

function parseQuoteView(value: unknown): BotGroupQuoteView | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.messageId !== 'string' || !record.messageId) return undefined;
  if (typeof record.authorName !== 'string') return undefined;
  if (record.authorKind !== 'user' && record.authorKind !== 'bot') return undefined;
  if (typeof record.excerpt !== 'string') return undefined;
  if (typeof record.attachmentCount !== 'number' || !Number.isInteger(record.attachmentCount) || record.attachmentCount < 0) {
    return undefined;
  }
  if (record.attachmentName !== null && typeof record.attachmentName !== 'string') return undefined;
  const sequence = record.sequence;
  if (sequence !== null && (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1)) {
    return undefined;
  }
  return {
    messageId: record.messageId,
    authorName: record.authorName,
    authorKind: record.authorKind,
    excerpt: record.excerpt,
    attachmentCount: record.attachmentCount,
    attachmentName: record.attachmentName,
    sequence,
    ...(record.originalDeleted === true ? { originalDeleted: true } : {}),
  };
}

function parseTrackedMentions(value: unknown): BotGroupTrackedMention[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: BotGroupTrackedMention[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.botId !== 'string' || !record.botId
      || typeof record.label !== 'string' || !record.label
      || typeof record.start !== 'number' || !Number.isInteger(record.start) || record.start < 0
    ) {
      continue;
    }
    result.push({
      botId: record.botId,
      label: record.label,
      start: record.start,
      ...(record.replyAuthor === true ? { replyAuthor: true as const } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
}

function parseSelectionQuotes(value: unknown): BotGroupSelectionQuote[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: BotGroupSelectionQuote[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.authorName !== 'string' || typeof record.text !== 'string' || !record.text) continue;
    result.push({ authorName: record.authorName, text: record.text });
  }
  return result.length > 0 ? result : undefined;
}

function parsePlugin(value: unknown): BotGroupDraftPlugin | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.pluginId !== 'string' || !record.pluginId
    || typeof record.name !== 'string' || !record.name
    || typeof record.organization !== 'boolean'
  ) {
    return undefined;
  }
  return {
    pluginId: record.pluginId,
    name: record.name,
    organization: record.organization,
    ...(typeof record.reference === 'string' && record.reference ? { reference: record.reference } : {}),
  };
}

function parseDraftObject(value: unknown): BotGroupDraft | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.text !== 'string') return null;
  const draft: BotGroupDraft = {
    text: record.text,
    ...(typeof record.title === 'string' && record.title.length > 0 ? { title: record.title } : {}),
    ...(record.text.length > 0 ? { trackedMentions: parseTrackedMentions(record.trackedMentions) } : {}),
    selectionQuotes: parseSelectionQuotes(record.selectionQuotes),
    replyTo: parseQuoteView(record.replyTo),
    plugin: parsePlugin(record.plugin),
    ...(record.alsoSendToMain === true ? { alsoSendToMain: true as const } : {}),
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
  };
  return normalizeDraft(draft);
}

function parseStoredRecord(raw: string | null): {
  draft?: BotGroupDraft;
  pendingSubmission?: BotGroupDraft;
  recoveredSubmissions?: BotGroupDraft[];
} | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.version === 2) {
      const draft = parseDraftObject(record.draft);
      const pendingSubmission = parseDraftObject(record.pendingSubmission);
      const parsedRecovered: BotGroupDraft[] = [];
      if (Array.isArray(record.recoveredSubmissions)) {
        for (const item of record.recoveredSubmissions) {
          const parsedItem = parseDraftObject(item);
          if (parsedItem) parsedRecovered.push(parsedItem);
        }
      }
      const recovered = parsedRecovered.length > 0
        ? parsedRecovered.slice(-MAX_RECOVERED_SUBMISSIONS)
        : undefined;
      if (!draft && !pendingSubmission && !recovered) return null;
      return {
        ...(draft ? { draft } : {}),
        ...(pendingSubmission ? { pendingSubmission } : {}),
        ...(recovered ? { recoveredSubmissions: recovered } : {}),
      };
    }
    const legacy = parseDraftObject(record);
    return legacy ? { draft: legacy } : null;
  } catch {
    return null;
  }
}

function enqueueStorageOperation(cKey: string, operation: () => Promise<void>): Promise<void> {
  const previous = pendingStorageOperations.get(cKey) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(operation)
    .catch(() => undefined);
  pendingStorageOperations.set(cKey, next);
  void next.finally(() => {
    if (pendingStorageOperations.get(cKey) === next) {
      pendingStorageOperations.delete(cKey);
    }
  });
  return next;
}

async function trackKeyInOwnerIndex(
  accountKey: string,
  deviceId: string,
  groupId: string,
  topicId: string,
  present: boolean,
): Promise<void> {
  const member = makeIndexMember(deviceId, groupId, topicId);
  const pending = ownerIndexEdits.get(accountKey);
  if (pending) {
    pending.set(member, present);
    return;
  }
  const idxKey = makeIndexStorageKey(accountKey);
  const edits = new Map([[member, present]]);
  ownerIndexEdits.set(accountKey, edits);
  while (edits.size > 0) {
    const batch = new Map(edits);
    edits.clear();
    try {
      const raw = await AsyncStorage.getItem(idxKey);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      const set = new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []);
      let changed = false;
      for (const [key, keep] of batch) {
        if (set.has(key) === keep) continue;
        if (keep) set.add(key);
        else set.delete(key);
        changed = true;
      }
      if (changed) {
        if (set.size > 0) await AsyncStorage.setItem(idxKey, JSON.stringify([...set]));
        else await AsyncStorage.removeItem(idxKey);
      }
    } catch {
    }
  }
  ownerIndexEdits.delete(accountKey);
}

function flushEntryToStorage(
  accountKey: string,
  deviceId: string,
  groupId: string,
  topicId: string,
  entry: BotGroupDraft | undefined,
  pendingSubmission: BotGroupDraft | undefined,
  recoveredList: readonly BotGroupDraft[] | undefined,
  expectedEpoch: number,
  expectedResetEpoch: number,
): Promise<void> {
  const cKey = makeCacheKey(accountKey, deviceId, groupId, topicId);
  const sKey = makeStorageKey(accountKey, deviceId, groupId, topicId);
  return enqueueStorageOperation(cKey, async () => {
    if (storeResetEpoch !== expectedResetEpoch || readEntryMutationEpoch(cKey) !== expectedEpoch) {
      return;
    }
    const validDraft = hasBotGroupDraftContent(entry) ? entry : undefined;
    const validPending = hasBotGroupDraftContent(pendingSubmission) ? pendingSubmission : undefined;
    const validRecovered = recoveredList?.filter((item) => hasBotGroupDraftContent(item));
    if (!validDraft && !validPending && (!validRecovered || validRecovered.length === 0)) {
      await AsyncStorage.removeItem(sKey);
      await trackKeyInOwnerIndex(accountKey, deviceId, groupId, topicId, false);
      return;
    }
    const record: StoredBotGroupDraftRecord = {
      version: 2,
      ...(validDraft ? { draft: validDraft } : {}),
      ...(validPending ? { pendingSubmission: validPending } : {}),
      ...(validRecovered && validRecovered.length > 0 ? { recoveredSubmissions: validRecovered } : {}),
    };
    await AsyncStorage.setItem(sKey, JSON.stringify(record));
    await trackKeyInOwnerIndex(accountKey, deviceId, groupId, topicId, true);
  });
}

function writeNormalizedDraft(
  accountKey: string,
  deviceId: string,
  groupId: string,
  topicId: string,
  draft: BotGroupDraft | null,
  options?: { immediate?: boolean },
): void {
  const cKey = makeCacheKey(accountKey, deviceId, groupId, topicId);
  const epoch = bumpEntryMutationEpoch(cKey);
  const resetEpoch = storeResetEpoch;
  hydratedKeys.add(cKey);
  const prevTimer = persistTimers.get(cKey);
  if (prevTimer) {
    clearTimeout(prevTimer);
    persistTimers.delete(cKey);
  }
  const pendingSubmission = activePendingSubmissions.get(cKey)?.draft;
  const recovered = cloneDraftList(recoveredSubmissions.get(cKey));
  if (!draft) {
    memoryCache.delete(cKey);
    void flushEntryToStorage(
      accountKey,
      deviceId,
      groupId,
      topicId,
      undefined,
      pendingSubmission,
      recovered,
      epoch,
      resetEpoch,
    );
    return;
  }
  const stored = cloneDraft(draft);
  memoryCache.delete(cKey);
  memoryCache.set(cKey, stored);
  if (options?.immediate) {
    void flushEntryToStorage(
      accountKey,
      deviceId,
      groupId,
      topicId,
      stored,
      pendingSubmission,
      recovered,
      epoch,
      resetEpoch,
    );
    trimMemoryCache(cKey);
    return;
  }
  const timer = setTimeout(() => {
    persistTimers.delete(cKey);
    const latest = memoryCache.get(cKey);
    const latestPending = activePendingSubmissions.get(cKey)?.draft;
    const latestRecovered = cloneDraftList(recoveredSubmissions.get(cKey));
    void flushEntryToStorage(
      accountKey,
      deviceId,
      groupId,
      topicId,
      latest,
      latestPending,
      latestRecovered,
      epoch,
      resetEpoch,
    );
  }, PERSIST_DEBOUNCE_MS);
  persistTimers.set(cKey, timer);
  trimMemoryCache(cKey);
}

function resetMemoryState(): void {
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  memoryCache.clear();
  activePendingSubmissions.clear();
  recoveredSubmissions.clear();
  pendingComposerPatches.clear();
  pendingReplyQuotePatches.clear();
  hydratedKeys.clear();
  inFlightReads.clear();
  entryMutationEpochs.clear();
  composerMutationEpochs.clear();
  replyQuoteMutationEpochs.clear();
  storeResetEpoch += 1;
}

subscribeMobileAuthOwnerSafe(() => {
  resetMemoryState();
});

export function getBotGroupComposerDraftEpoch(scope: BotGroupDraftScope | null | undefined): number {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return 0;
  return readFieldMutationEpoch(
    composerMutationEpochs,
    makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId),
  );
}

export function getBotGroupReplyQuoteDraftEpoch(scope: BotGroupDraftScope | null | undefined): number {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return 0;
  return readFieldMutationEpoch(
    replyQuoteMutationEpochs,
    makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId),
  );
}

function notifyScopeListeners(cKey: string, draft: BotGroupDraft | undefined): void {
  const listeners = scopeListeners.get(cKey);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) listener(draft ? cloneDraft(draft) : undefined);
  }
}

export function isBotGroupDraftHydrated(scope: BotGroupDraftScope | null | undefined): boolean {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return true;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  return memoryCache.has(cKey) || hydratedKeys.has(cKey);
}

export function subscribeBotGroupDraft(
  scope: BotGroupDraftScope | null | undefined,
  listener: (draft: BotGroupDraft | undefined) => void,
): () => void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return () => {};
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  let listeners = scopeListeners.get(cKey);
  if (!listeners) {
    listeners = new Set();
    scopeListeners.set(cKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = scopeListeners.get(cKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) scopeListeners.delete(cKey);
  };
}

function promoteNextRecoveredSubmission(
  accountKey: string,
  deviceId: string,
  groupId: string,
  topicId: string,
): BotGroupDraft | undefined {
  const cKey = makeCacheKey(accountKey, deviceId, groupId, topicId);
  if (memoryCache.has(cKey) || activePendingSubmissions.has(cKey)) return undefined;
  const queue = recoveredSubmissions.get(cKey);
  if (!queue || queue.length === 0) return undefined;
  const [promoted, ...rest] = queue;
  if (rest.length > 0) recoveredSubmissions.set(cKey, rest);
  else recoveredSubmissions.delete(cKey);
  if (!promoted) return undefined;
  writeNormalizedDraft(accountKey, deviceId, groupId, topicId, promoted, { immediate: true });
  return cloneDraft(promoted);
}

function applyComposerPartialPatchToDraft(
  base: BotGroupDraft,
  patch: BotGroupComposerDraftPartialPatch,
): BotGroupDraft {
  const next = cloneDraft(base);
  if ('text' in patch && patch.text !== undefined) next.text = patch.text;
  if ('title' in patch) next.title = patch.title;
  if ('trackedMentions' in patch) {
    next.trackedMentions = patch.trackedMentions ? cloneTrackedMentions(patch.trackedMentions) : undefined;
  }
  if ('selectionQuotes' in patch) {
    next.selectionQuotes = patch.selectionQuotes ? cloneSelectionQuotes(patch.selectionQuotes) : undefined;
  }
  if ('plugin' in patch) next.plugin = clonePlugin(patch.plugin);
  if ('alsoSendToMain' in patch) next.alsoSendToMain = patch.alsoSendToMain ? true : undefined;
  next.updatedAt = Date.now();
  return next;
}

export function readBotGroupDraftSync(scope: BotGroupDraftScope | null | undefined): BotGroupDraft | undefined {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return undefined;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  const cached = memoryCache.get(cKey);
  if (cached) return cloneDraft(cached);
  return promoteNextRecoveredSubmission(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
}

export async function readBotGroupDraft(scope: BotGroupDraftScope | null | undefined): Promise<BotGroupDraft | undefined> {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return undefined;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  const cached = memoryCache.get(cKey);
  if (cached) return cloneDraft(cached);
  if (hydratedKeys.has(cKey)) {
    return promoteNextRecoveredSubmission(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  }
  const existingRead = inFlightReads.get(cKey);
  if (existingRead) return existingRead.then((value) => (value ? cloneDraft(value) : undefined));
  const resetEpochAtRead = storeResetEpoch;
  const run = (async (): Promise<BotGroupDraft | undefined> => {
    try {
      const raw = await AsyncStorage.getItem(
        makeStorageKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId),
      );
      if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
        return undefined;
      }
      const current = memoryCache.get(cKey);
      if (current || hydratedKeys.has(cKey)) {
        return current ? cloneDraft(current) : undefined;
      }
      const stored = parseStoredRecord(raw);
      let diskDraft: BotGroupDraft | undefined;
      let shouldPersistMerged = false;
      const orphaned: BotGroupDraft[] = [];
      if (stored?.recoveredSubmissions?.length) {
        orphaned.push(...stored.recoveredSubmissions.map(cloneDraft));
      }
      if (stored?.pendingSubmission && !activePendingSubmissions.has(cKey)) {
        orphaned.push(cloneDraft(stored.pendingSubmission));
      }
      if (stored?.draft) {
        diskDraft = stored.draft;
        if (orphaned.length > 0) {
          recoveredSubmissions.set(cKey, orphaned.slice(-MAX_RECOVERED_SUBMISSIONS));
          if (stored.pendingSubmission && !activePendingSubmissions.has(cKey)) {
            shouldPersistMerged = true;
          }
        }
      } else if (orphaned.length > 0) {
        const [promoted, ...rest] = orphaned;
        diskDraft = promoted;
        if (rest.length > 0) {
          recoveredSubmissions.set(cKey, rest.slice(-MAX_RECOVERED_SUBMISSIONS));
        }
        shouldPersistMerged = true;
      }
      const pendingComposer = pendingComposerPatches.get(cKey);
      const hasPendingReply = pendingReplyQuotePatches.has(cKey);
      const pendingReply = pendingReplyQuotePatches.get(cKey);
      pendingComposerPatches.delete(cKey);
      pendingReplyQuotePatches.delete(cKey);
      let merged: BotGroupDraft = diskDraft
        ? cloneDraft(diskDraft)
        : { text: '', updatedAt: Date.now() };
      if (pendingComposer) {
        merged = applyComposerPartialPatchToDraft(merged, pendingComposer);
        shouldPersistMerged = true;
      }
      if (hasPendingReply) {
        merged.replyTo = pendingReply ?? undefined;
        merged.updatedAt = Date.now();
        shouldPersistMerged = true;
      }
      const normalizedMerged = normalizeDraft(merged);
      hydratedKeys.add(cKey);
      if (shouldPersistMerged) {
        writeNormalizedDraft(
          accountKey,
          normalized.deviceId,
          normalized.groupId,
          normalized.topicId,
          normalizedMerged,
          { immediate: true },
        );
        return normalizedMerged ? cloneDraft(normalizedMerged) : undefined;
      }
      if (!normalizedMerged) return undefined;
      memoryCache.delete(cKey);
      memoryCache.set(cKey, normalizedMerged);
      trimMemoryCache(cKey);
      return cloneDraft(normalizedMerged);
    } catch {
      return undefined;
    }
  })();
  inFlightReads.set(cKey, run);
  void run.finally(() => {
    if (inFlightReads.get(cKey) === run) {
      inFlightReads.delete(cKey);
    }
  });
  return run;
}

export function saveBotGroupComposerDraft(
  scope: BotGroupDraftScope | null | undefined,
  patch: BotGroupComposerDraftPatch,
  options?: { immediate?: boolean },
): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  bumpFieldMutationEpoch(composerMutationEpochs, cKey);
  if (!hydratedKeys.has(cKey) && !memoryCache.has(cKey) && inFlightReads.has(cKey)) {
    pendingComposerPatches.set(cKey, mergeComposerPartialPatch(pendingComposerPatches.get(cKey), patch));
    void readBotGroupDraft(normalized);
    return;
  }
  const existing = memoryCache.get(cKey);
  const next = normalizeDraft({
    text: patch.text,
    title: patch.title,
    trackedMentions: patch.trackedMentions ? [...patch.trackedMentions] : undefined,
    selectionQuotes: patch.selectionQuotes ? [...patch.selectionQuotes] : undefined,
    replyTo: existing?.replyTo,
    plugin: patch.plugin,
    ...(patch.alsoSendToMain ? { alsoSendToMain: true as const } : {}),
    updatedAt: Date.now(),
  });
  writeNormalizedDraft(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, next, options);
}

export function saveBotGroupComposerDraftFields(
  scope: BotGroupDraftScope | null | undefined,
  patch: BotGroupComposerDraftPartialPatch,
  options?: { immediate?: boolean },
): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  bumpFieldMutationEpoch(composerMutationEpochs, cKey);
  if (!hydratedKeys.has(cKey) && !memoryCache.has(cKey)) {
    pendingComposerPatches.set(cKey, mergeComposerPartialPatch(pendingComposerPatches.get(cKey), patch));
    void readBotGroupDraft(normalized);
    return;
  }
  const existing = memoryCache.get(cKey) ?? { text: '', updatedAt: Date.now() };
  const next = normalizeDraft(applyComposerPartialPatchToDraft(existing, patch));
  writeNormalizedDraft(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, next, options);
}

export function saveBotGroupReplyQuoteDraft(
  scope: BotGroupDraftScope | null | undefined,
  replyTo: BotGroupQuoteView | null,
  options?: { immediate?: boolean },
): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  bumpFieldMutationEpoch(replyQuoteMutationEpochs, cKey);
  if (!hydratedKeys.has(cKey) && !memoryCache.has(cKey)) {
    pendingReplyQuotePatches.set(cKey, cloneQuoteView(replyTo) ?? null);
    void readBotGroupDraft(normalized);
    return;
  }
  const existing = memoryCache.get(cKey);
  const next = normalizeDraft({
    text: existing?.text ?? '',
    title: existing?.title,
    trackedMentions: existing?.trackedMentions,
    selectionQuotes: existing?.selectionQuotes,
    replyTo: replyTo ?? undefined,
    plugin: existing?.plugin,
    ...(existing?.alsoSendToMain ? { alsoSendToMain: true as const } : {}),
    updatedAt: Date.now(),
  });
  writeNormalizedDraft(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, next, options);
}

export function beginBotGroupPendingSubmission(
  scope: BotGroupDraftScope | null | undefined,
  submitted: BotGroupComposerDraftPatch & { replyTo?: BotGroupQuoteView | null },
): BotGroupPendingSubmissionHandle | null {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return null;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  pendingComposerPatches.delete(cKey);
  pendingReplyQuotePatches.delete(cKey);
  const composerEpoch = bumpFieldMutationEpoch(composerMutationEpochs, cKey);
  const replyQuoteEpoch = bumpFieldMutationEpoch(replyQuoteMutationEpochs, cKey);
  const normalizedSubmitted = normalizeDraft({
    text: submitted.text,
    title: submitted.title,
    trackedMentions: submitted.trackedMentions ? [...submitted.trackedMentions] : undefined,
    selectionQuotes: submitted.selectionQuotes ? [...submitted.selectionQuotes] : undefined,
    replyTo: submitted.replyTo ?? undefined,
    plugin: submitted.plugin,
    ...(submitted.alsoSendToMain ? { alsoSendToMain: true as const } : {}),
    updatedAt: Date.now(),
  });
  if (!normalizedSubmitted) {
    activePendingSubmissions.delete(cKey);
    writeNormalizedDraft(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, null, { immediate: true });
    return null;
  }
  const submissionId = `sub-${++submissionCounter}`;
  activePendingSubmissions.set(cKey, { submissionId, draft: normalizedSubmitted });
  writeNormalizedDraft(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, null, { immediate: true });
  return { submissionId, composerEpoch, replyQuoteEpoch };
}

export function settleBotGroupPendingSubmission(
  scope: BotGroupDraftScope | null | undefined,
  submissionId: string | null | undefined,
): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized || !submissionId) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  if (activePendingSubmissions.get(cKey)?.submissionId !== submissionId) return;
  activePendingSubmissions.delete(cKey);
  if (!memoryCache.has(cKey)) {
    const promoted = promoteNextRecoveredSubmission(
      accountKey,
      normalized.deviceId,
      normalized.groupId,
      normalized.topicId,
    );
    if (promoted) {
      notifyScopeListeners(cKey, promoted);
      return;
    }
  }
  writeNormalizedDraft(
    accountKey,
    normalized.deviceId,
    normalized.groupId,
    normalized.topicId,
    memoryCache.get(cKey) ?? null,
    { immediate: true },
  );
}

export function failBotGroupPendingSubmission(
  scope: BotGroupDraftScope | null | undefined,
  submissionId: string | null | undefined,
  restore?: {
    composer?: { patch: BotGroupComposerDraftPatch; expectedEpoch: number };
    replyTo?: { quote: BotGroupQuoteView | null; expectedEpoch: number };
  },
): boolean {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return false;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  const removedPending = Boolean(submissionId && activePendingSubmissions.get(cKey)?.submissionId === submissionId);
  if (removedPending) {
    activePendingSubmissions.delete(cKey);
  }
  let restoredAny = false;
  if (restore?.composer && readFieldMutationEpoch(composerMutationEpochs, cKey) === restore.composer.expectedEpoch) {
    saveBotGroupComposerDraft(normalized, restore.composer.patch, { immediate: true });
    restoredAny = true;
  }
  if (restore?.replyTo && readFieldMutationEpoch(replyQuoteMutationEpochs, cKey) === restore.replyTo.expectedEpoch) {
    saveBotGroupReplyQuoteDraft(normalized, restore.replyTo.quote, { immediate: true });
    restoredAny = true;
  }
  if (restoredAny) {
    notifyScopeListeners(cKey, memoryCache.get(cKey));
    return true;
  }
  if (removedPending) {
    writeNormalizedDraft(
      accountKey,
      normalized.deviceId,
      normalized.groupId,
      normalized.topicId,
      memoryCache.get(cKey) ?? null,
      { immediate: true },
    );
  }
  return false;
}

export function restoreBotGroupComposerDraftIfUnchanged(
  scope: BotGroupDraftScope | null | undefined,
  patch: BotGroupComposerDraftPatch,
  expectedEpoch: number,
): boolean {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return false;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  if (readFieldMutationEpoch(composerMutationEpochs, cKey) !== expectedEpoch) return false;
  saveBotGroupComposerDraft(normalized, patch, { immediate: true });
  notifyScopeListeners(cKey, memoryCache.get(cKey));
  return true;
}

export function restoreBotGroupReplyQuoteIfUnchanged(
  scope: BotGroupDraftScope | null | undefined,
  replyTo: BotGroupQuoteView | null,
  expectedEpoch: number,
): boolean {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return false;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  if (readFieldMutationEpoch(replyQuoteMutationEpochs, cKey) !== expectedEpoch) return false;
  saveBotGroupReplyQuoteDraft(normalized, replyTo, { immediate: true });
  notifyScopeListeners(cKey, memoryCache.get(cKey));
  return true;
}

export function clearBotGroupDraft(scope: BotGroupDraftScope | null | undefined): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  pendingComposerPatches.delete(cKey);
  pendingReplyQuotePatches.delete(cKey);
  activePendingSubmissions.delete(cKey);
  recoveredSubmissions.delete(cKey);
  bumpFieldMutationEpoch(composerMutationEpochs, cKey);
  bumpFieldMutationEpoch(replyQuoteMutationEpochs, cKey);
  writeNormalizedDraft(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, null, { immediate: true });
}

export async function flushBotGroupDraftWrites(): Promise<void> {
  if (inFlightReads.size > 0 && (pendingComposerPatches.size > 0 || pendingReplyQuotePatches.size > 0)) {
    await Promise.all([...inFlightReads.values()]);
  }
  const resetEpoch = storeResetEpoch;
  const flushes: Promise<void>[] = [];
  for (const [cKey, timer] of [...persistTimers.entries()]) {
    clearTimeout(timer);
    persistTimers.delete(cKey);
    const first = cKey.indexOf('\u0000');
    const second = cKey.indexOf('\u0000', first + 1);
    const third = cKey.indexOf('\u0000', second + 1);
    if (first <= 0 || second < 0 || third < 0) continue;
    const accountKey = cKey.slice(0, first);
    const deviceId = cKey.slice(first + 1, second);
    const groupId = cKey.slice(second + 1, third);
    const topicId = cKey.slice(third + 1);
    const epoch = readEntryMutationEpoch(cKey);
    flushes.push(
      flushEntryToStorage(
        accountKey,
        deviceId,
        groupId,
        topicId,
        memoryCache.get(cKey),
        activePendingSubmissions.get(cKey)?.draft,
        cloneDraftList(recoveredSubmissions.get(cKey)),
        epoch,
        resetEpoch,
      ),
    );
  }
  await Promise.all([...flushes, ...pendingStorageOperations.values()]);
}

registerBackgroundCacheFlusher('bot-group-drafts', flushBotGroupDraftWrites);

export async function clearPersistedBotGroupDrafts(accountKey?: string): Promise<void> {
  const normalizedAccount = accountKey?.trim() ?? '';
  if (!normalizedAccount) {
    resetMemoryState();
    await Promise.all([...pendingStorageOperations.values()]);
    try {
      const getAllKeys = (AsyncStorage as { getAllKeys?: () => Promise<readonly string[]> }).getAllKeys;
      if (typeof getAllKeys === 'function') {
        const keys = await getAllKeys();
        const targets = keys.filter(
          (key) => key.startsWith(STORAGE_PREFIX) || key.startsWith(STORAGE_INDEX_PREFIX),
        );
        await Promise.all(targets.map((key) => AsyncStorage.removeItem(key).catch(() => undefined)));
      }
    } catch {
    }
    return;
  }

  const cachePrefix = `${normalizedAccount}\u0000`;
  for (const [cKey, timer] of [...persistTimers.entries()]) {
    if (cKey.startsWith(cachePrefix)) {
      clearTimeout(timer);
      persistTimers.delete(cKey);
    }
  }
  for (const cKey of [...memoryCache.keys()]) {
    if (cKey.startsWith(cachePrefix)) {
      memoryCache.delete(cKey);
      hydratedKeys.delete(cKey);
      bumpFieldMutationEpoch(composerMutationEpochs, cKey);
      bumpFieldMutationEpoch(replyQuoteMutationEpochs, cKey);
      bumpEntryMutationEpoch(cKey);
    }
  }
  for (const cKey of [...activePendingSubmissions.keys()]) {
    if (cKey.startsWith(cachePrefix)) activePendingSubmissions.delete(cKey);
  }
  for (const cKey of [...recoveredSubmissions.keys()]) {
    if (cKey.startsWith(cachePrefix)) recoveredSubmissions.delete(cKey);
  }
  for (const cKey of [...pendingComposerPatches.keys()]) {
    if (cKey.startsWith(cachePrefix)) pendingComposerPatches.delete(cKey);
  }
  for (const cKey of [...pendingReplyQuotePatches.keys()]) {
    if (cKey.startsWith(cachePrefix)) pendingReplyQuotePatches.delete(cKey);
  }
  for (const cKey of [...hydratedKeys]) {
    if (cKey.startsWith(cachePrefix)) hydratedKeys.delete(cKey);
  }
  for (const cKey of [...inFlightReads.keys()]) {
    if (cKey.startsWith(cachePrefix)) inFlightReads.delete(cKey);
  }
  const matchingOps = [...pendingStorageOperations.entries()]
    .filter(([cKey]) => cKey.startsWith(cachePrefix))
    .map(([, op]) => op);
  await Promise.all(matchingOps);

  const keysToRemove = new Set<string>();
  const idxKey = makeIndexStorageKey(normalizedAccount);
  keysToRemove.add(idxKey);
  try {
    const raw = await AsyncStorage.getItem(idxKey);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item !== 'string') continue;
        const member = parseIndexMember(item);
        if (!member) continue;
        keysToRemove.add(makeStorageKey(normalizedAccount, member.deviceId, member.groupId, member.topicId));
      }
    }
  } catch {
  }
  try {
    const getAllKeys = (AsyncStorage as { getAllKeys?: () => Promise<readonly string[]> }).getAllKeys;
    if (typeof getAllKeys === 'function') {
      const storagePrefix = `${STORAGE_PREFIX}${encodeURIComponent(normalizedAccount)}:`;
      const keys = await getAllKeys();
      for (const key of keys) {
        if (key.startsWith(storagePrefix)) keysToRemove.add(key);
      }
    }
  } catch {
  }
  await Promise.all([...keysToRemove].map((key) => AsyncStorage.removeItem(key).catch(() => undefined)));
}

export function resetBotGroupDraftStoreForTest(): void {
  resetMemoryState();
}
