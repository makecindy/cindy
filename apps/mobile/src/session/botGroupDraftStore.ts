import AsyncStorage from '@react-native-async-storage/async-storage';
import type { BotGroupQuoteView, BotGroupSelectionQuote } from '@cindy/maker-shared/botGroupChat';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';
import type { BotGroupSendAttempt } from './botGroupRemote';

export interface BotGroupDraftScope {
  deviceId: string;
  groupId: string;
  topicId?: string;
}

export interface BotGroupDraftPlugin {
  pluginId: string;
  name: string;
  organization: boolean;
}

export interface BotGroupDraft {
  text: string;
  title?: string;
  trackedMentions?: BotGroupTrackedMention[];
  selectionQuotes?: BotGroupSelectionQuote[];
  replyTo?: BotGroupQuoteView;
  plugin?: BotGroupDraftPlugin;
  alsoSendToMain?: true;
  sendAttempt?: BotGroupSendAttempt;
  updatedAt: number;
}

export interface BotGroupComposerDraftPatch {
  text: string;
  title?: string;
  trackedMentions?: readonly BotGroupTrackedMention[];
  selectionQuotes?: readonly BotGroupSelectionQuote[];
  plugin?: BotGroupDraftPlugin;
  alsoSendToMain?: boolean;
  sendAttempt?: BotGroupSendAttempt;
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
  pendingSubmissions?: BotGroupDraft[];
  recoveredSubmissions?: BotGroupDraft[];
}

export type BotGroupDraftDiagnosticCode =
  | 'DRAFT_READ_FAILED'
  | 'DRAFT_PARSE_FAILED'
  | 'DRAFT_WRITE_FAILED'
  | 'DRAFT_ATTEMPT_PERSIST_FAILED'
  | 'DRAFT_INDEX_UPDATE_FAILED'
  | 'DRAFT_CLEAR_FAILED';

export class BotGroupDraftStorageError extends Error {
  readonly code: BotGroupDraftDiagnosticCode;
  constructor(code: BotGroupDraftDiagnosticCode) {
    super(code);
    this.name = 'BotGroupDraftStorageError';
    this.code = code;
  }
}

const STORAGE_PREFIX = '@cindy/bot-group-drafts:v1:';
const STORAGE_INDEX_PREFIX = '@cindy/bot-group-drafts-index:v1:';
const PERSIST_DEBOUNCE_MS = 250;
const DIAGNOSTIC_THROTTLE_MS = 30_000;
const MAX_MEMORY_ENTRIES = 128;
const MAX_MUTATION_EPOCH_ENTRIES = 256;
const MAX_RECOVERED_SUBMISSIONS = 5;

type PendingDraftTransform = (draft: BotGroupDraft) => BotGroupDraft;

const memoryCache = new Map<string, BotGroupDraft>();
const activePendingSubmissions = new Map<string, Map<string, BotGroupDraft | null>>();
const recoveredSubmissions = new Map<string, BotGroupDraft[]>();
const composerAttachmentOwners = new Map<string, Set<symbol>>();
const pendingComposerPatches = new Map<string, BotGroupComposerDraftPartialPatch>();
const pendingReplyQuotePatches = new Map<string, BotGroupQuoteView | null>();
const pendingDraftTransforms = new Map<string, PendingDraftTransform[]>();
const hydratedKeys = new Set<string>();
const failedReadKeys = new Set<string>();
const failedWriteKeys = new Set<string>();
const inFlightReads = new Map<string, Promise<BotGroupDraft | undefined>>();
const scopeListeners = new Map<string, Set<(draft: BotGroupDraft | undefined) => void>>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingStorageOperations = new Map<string, Promise<void>>();
const entryMutationEpochs = new Map<string, number>();
const composerMutationEpochs = new Map<string, number>();
const replyQuoteMutationEpochs = new Map<string, number>();
const ownerIndexEdits = new Map<string, Map<string, boolean>>();
const lastDiagnosticAt = new Map<BotGroupDraftDiagnosticCode, number>();
let mutationCounter = 0;
let mutationEpochFloor = 0;
let storeResetEpoch = 0;
let submissionCounter = 0;

function logDraftStorageDiagnostic(
  operation: string,
  stage: string,
  code: BotGroupDraftDiagnosticCode,
): void {
  const now = Date.now();
  const prev = lastDiagnosticAt.get(code);
  if (prev !== undefined && now - prev < DIAGNOSTIC_THROTTLE_MS) return;
  lastDiagnosticAt.set(code, now);
  console.warn(`[bot-group-drafts] operation=${operation} stage=${stage} code=${code}`);
}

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
      || failedWriteKeys.has(key)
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
  };
}

function cloneSendAttempt(attempt: BotGroupSendAttempt | undefined): BotGroupSendAttempt | undefined {
  if (!attempt || !attempt.clientId) return undefined;
  return {
    text: attempt.text,
    division: attempt.division,
    attachmentIds: [...attempt.attachmentIds],
    clientId: attempt.clientId,
    ...(attempt.mentionSignature !== undefined ? { mentionSignature: attempt.mentionSignature } : {}),
    ...(attempt.quoteMessageId !== undefined ? { quoteMessageId: attempt.quoteMessageId } : {}),
    ...(attempt.pluginSignature !== undefined ? { pluginSignature: attempt.pluginSignature } : {}),
    ...(attempt.topicTitle !== undefined ? { topicTitle: attempt.topicTitle } : {}),
  };
}

function hasActivePendingSubmissions(cKey: string): boolean {
  const active = activePendingSubmissions.get(cKey);
  return Boolean(active && active.size > 0);
}

function listActivePendingSubmissions(cKey: string): BotGroupDraft[] | undefined {
  const active = activePendingSubmissions.get(cKey);
  if (!active || active.size === 0) return undefined;
  const list = [...active.values()]
    .filter((draft): draft is BotGroupDraft => draft !== null)
    .map(cloneDraft);
  return list.length > 0 ? list : undefined;
}

function enqueueRecoveredSubmission(cKey: string, draft: BotGroupDraft): void {
  const existing = recoveredSubmissions.get(cKey) ?? [];
  const next = [...existing, cloneDraft(draft)].slice(-MAX_RECOVERED_SUBMISSIONS);
  recoveredSubmissions.set(cKey, next);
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
  if ('sendAttempt' in patch) next.sendAttempt = cloneSendAttempt(patch.sendAttempt);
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
  const sendAttempt = cloneSendAttempt(draft.sendAttempt);
  return {
    text: draft.text,
    ...(draft.title ? { title: draft.title } : {}),
    ...(trackedMentions ? { trackedMentions } : {}),
    ...(selectionQuotes ? { selectionQuotes } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(plugin ? { plugin } : {}),
    ...(draft.alsoSendToMain ? { alsoSendToMain: true as const } : {}),
    ...(sendAttempt ? { sendAttempt } : {}),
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
  const sendAttempt = cloneSendAttempt(draft.sendAttempt);
  const candidate: BotGroupDraft = {
    text,
    ...(title ? { title } : {}),
    ...(trackedMentions ? { trackedMentions } : {}),
    ...(selectionQuotes ? { selectionQuotes } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(plugin ? { plugin } : {}),
    ...(sendAttempt ? { sendAttempt } : {}),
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
  };
}

function parseSendAttempt(value: unknown): BotGroupSendAttempt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.text !== 'string'
    || typeof record.division !== 'boolean'
    || typeof record.clientId !== 'string'
    || !record.clientId
    || !Array.isArray(record.attachmentIds)
  ) {
    return undefined;
  }
  const attachmentIds = record.attachmentIds.filter((item): item is string => typeof item === 'string');
  if (attachmentIds.length !== record.attachmentIds.length) return undefined;
  return {
    text: record.text,
    division: record.division,
    attachmentIds,
    clientId: record.clientId,
    ...(typeof record.mentionSignature === 'string' ? { mentionSignature: record.mentionSignature } : {}),
    ...(typeof record.quoteMessageId === 'string' && record.quoteMessageId ? { quoteMessageId: record.quoteMessageId } : {}),
    ...(typeof record.pluginSignature === 'string' && record.pluginSignature ? { pluginSignature: record.pluginSignature } : {}),
    ...(typeof record.topicTitle === 'string' && record.topicTitle ? { topicTitle: record.topicTitle } : {}),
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
    sendAttempt: parseSendAttempt(record.sendAttempt),
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
  };
  return normalizeDraft(draft);
}

function parseStoredRecord(raw: string | null): {
  draft?: BotGroupDraft;
  pendingSubmissions?: BotGroupDraft[];
  recoveredSubmissions?: BotGroupDraft[];
} | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.version === 2) {
      const draft = parseDraftObject(record.draft);
      const parsedPending: BotGroupDraft[] = [];
      const singlePending = parseDraftObject(record.pendingSubmission);
      if (singlePending) parsedPending.push(singlePending);
      if (Array.isArray(record.pendingSubmissions)) {
        for (const item of record.pendingSubmissions) {
          const parsedItem = parseDraftObject(item);
          if (parsedItem) parsedPending.push(parsedItem);
        }
      }
      const parsedRecovered: BotGroupDraft[] = [];
      if (Array.isArray(record.recoveredSubmissions)) {
        for (const item of record.recoveredSubmissions) {
          const parsedItem = parseDraftObject(item);
          if (parsedItem) parsedRecovered.push(parsedItem);
        }
      }
      const pendingSubmissions = parsedPending.length > 0
        ? parsedPending.slice(-MAX_RECOVERED_SUBMISSIONS)
        : undefined;
      const recovered = parsedRecovered.length > 0
        ? parsedRecovered.slice(-MAX_RECOVERED_SUBMISSIONS)
        : undefined;
      if (!draft && !pendingSubmissions && !recovered) return null;
      return {
        ...(draft ? { draft } : {}),
        ...(pendingSubmissions ? { pendingSubmissions } : {}),
        ...(recovered ? { recoveredSubmissions: recovered } : {}),
      };
    }
    const legacy = parseDraftObject(record);
    return legacy ? { draft: legacy } : null;
  } catch {
    logDraftStorageDiagnostic('parseStoredRecord', 'json_parse', 'DRAFT_PARSE_FAILED');
    return null;
  }
}

function enqueueStorageOperation(
  cKey: string,
  operation: () => Promise<void>,
  options?: { propagateErrors?: boolean },
): Promise<void> {
  const previous = pendingStorageOperations.get(cKey) ?? Promise.resolve();
  const result = previous
    .catch(() => undefined)
    .then(operation);
  const settled = result.catch(() => undefined);
  pendingStorageOperations.set(cKey, settled);
  void settled.finally(() => {
    if (pendingStorageOperations.get(cKey) === settled) {
      pendingStorageOperations.delete(cKey);
    }
  });
  return options?.propagateErrors ? result : settled;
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
      logDraftStorageDiagnostic('trackKeyInOwnerIndex', 'index_update', 'DRAFT_INDEX_UPDATE_FAILED');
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
  pendingList: readonly BotGroupDraft[] | undefined,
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
    const validPending = pendingList?.filter((item) => hasBotGroupDraftContent(item));
    const validRecovered = recoveredList?.filter((item) => hasBotGroupDraftContent(item));
    try {
      if (
        !validDraft
        && (!validPending || validPending.length === 0)
        && (!validRecovered || validRecovered.length === 0)
      ) {
        await AsyncStorage.removeItem(sKey);
        if (storeResetEpoch === expectedResetEpoch && readEntryMutationEpoch(cKey) === expectedEpoch) {
          failedWriteKeys.delete(cKey);
        }
        await trackKeyInOwnerIndex(accountKey, deviceId, groupId, topicId, false);
        return;
      }
      const record: StoredBotGroupDraftRecord = {
        version: 2,
        ...(validDraft ? { draft: validDraft } : {}),
        ...(validPending && validPending.length > 0 ? { pendingSubmissions: validPending } : {}),
        ...(validRecovered && validRecovered.length > 0 ? { recoveredSubmissions: validRecovered } : {}),
      };
      await AsyncStorage.setItem(sKey, JSON.stringify(record));
      if (storeResetEpoch === expectedResetEpoch && readEntryMutationEpoch(cKey) === expectedEpoch) {
        failedWriteKeys.delete(cKey);
      }
      await trackKeyInOwnerIndex(accountKey, deviceId, groupId, topicId, true);
    } catch {
      if (storeResetEpoch === expectedResetEpoch && readEntryMutationEpoch(cKey) === expectedEpoch) {
        failedWriteKeys.add(cKey);
      }
      logDraftStorageDiagnostic('flushEntryToStorage', 'storage_write', 'DRAFT_WRITE_FAILED');
    }
  });
}

function flushLatestEntryToStorage(
  accountKey: string,
  deviceId: string,
  groupId: string,
  topicId: string,
  expectedResetEpoch: number,
): Promise<void> {
  const cKey = makeCacheKey(accountKey, deviceId, groupId, topicId);
  const sKey = makeStorageKey(accountKey, deviceId, groupId, topicId);
  return enqueueStorageOperation(cKey, async () => {
    if (storeResetEpoch !== expectedResetEpoch) {
      logDraftStorageDiagnostic('attachBotGroupPendingSubmissionAttempt', 'owner_reset', 'DRAFT_ATTEMPT_PERSIST_FAILED');
      throw new BotGroupDraftStorageError('DRAFT_ATTEMPT_PERSIST_FAILED');
    }
    const snapshotEpoch = readEntryMutationEpoch(cKey);
    const cachedDraft = memoryCache.get(cKey);
    const validDraft = cachedDraft && hasBotGroupDraftContent(cachedDraft) ? cloneDraft(cachedDraft) : undefined;
    const validPending = listActivePendingSubmissions(cKey)?.filter((item) => hasBotGroupDraftContent(item));
    const validRecovered = cloneDraftList(recoveredSubmissions.get(cKey))?.filter((item) => hasBotGroupDraftContent(item));
    const isEmpty = !validDraft
      && (!validPending || validPending.length === 0)
      && (!validRecovered || validRecovered.length === 0);
    try {
      if (isEmpty) {
        await AsyncStorage.removeItem(sKey);
      } else {
        const record: StoredBotGroupDraftRecord = {
          version: 2,
          ...(validDraft ? { draft: validDraft } : {}),
          ...(validPending && validPending.length > 0 ? { pendingSubmissions: validPending } : {}),
          ...(validRecovered && validRecovered.length > 0 ? { recoveredSubmissions: validRecovered } : {}),
        };
        await AsyncStorage.setItem(sKey, JSON.stringify(record));
      }
    } catch {
      if (storeResetEpoch === expectedResetEpoch) {
        failedWriteKeys.add(cKey);
      }
      logDraftStorageDiagnostic('attachBotGroupPendingSubmissionAttempt', 'storage_write', 'DRAFT_ATTEMPT_PERSIST_FAILED');
      throw new BotGroupDraftStorageError('DRAFT_ATTEMPT_PERSIST_FAILED');
    }
    await trackKeyInOwnerIndex(accountKey, deviceId, groupId, topicId, !isEmpty);
    if (storeResetEpoch === expectedResetEpoch && readEntryMutationEpoch(cKey) === snapshotEpoch) {
      failedWriteKeys.delete(cKey);
      const timer = persistTimers.get(cKey);
      if (timer) {
        clearTimeout(timer);
        persistTimers.delete(cKey);
      }
    }
  }, { propagateErrors: true });
}

function writeNormalizedDraft(
  accountKey: string,
  deviceId: string,
  groupId: string,
  topicId: string,
  draft: BotGroupDraft | null,
  options?: { immediate?: boolean },
): Promise<void> | undefined {
  const cKey = makeCacheKey(accountKey, deviceId, groupId, topicId);
  const epoch = bumpEntryMutationEpoch(cKey);
  const resetEpoch = storeResetEpoch;
  hydratedKeys.add(cKey);
  const prevTimer = persistTimers.get(cKey);
  if (prevTimer) {
    clearTimeout(prevTimer);
    persistTimers.delete(cKey);
  }
  const pendingList = listActivePendingSubmissions(cKey);
  const recovered = cloneDraftList(recoveredSubmissions.get(cKey));
  if (!draft) {
    memoryCache.delete(cKey);
    return flushEntryToStorage(
      accountKey,
      deviceId,
      groupId,
      topicId,
      undefined,
      pendingList,
      recovered,
      epoch,
      resetEpoch,
    );
  }
  const stored = cloneDraft(draft);
  memoryCache.delete(cKey);
  memoryCache.set(cKey, stored);
  if (options?.immediate) {
    const flushPromise = flushEntryToStorage(
      accountKey,
      deviceId,
      groupId,
      topicId,
      stored,
      pendingList,
      recovered,
      epoch,
      resetEpoch,
    );
    trimMemoryCache(cKey);
    return flushPromise;
  }
  const timer = setTimeout(() => {
    persistTimers.delete(cKey);
    const latest = memoryCache.get(cKey);
    const latestPending = listActivePendingSubmissions(cKey);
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
  return undefined;
}

function resetMemoryState(): void {
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  memoryCache.clear();
  activePendingSubmissions.clear();
  recoveredSubmissions.clear();
  composerAttachmentOwners.clear();
  pendingComposerPatches.clear();
  pendingReplyQuotePatches.clear();
  pendingDraftTransforms.clear();
  hydratedKeys.clear();
  failedReadKeys.clear();
  failedWriteKeys.clear();
  inFlightReads.clear();
  entryMutationEpochs.clear();
  composerMutationEpochs.clear();
  replyQuoteMutationEpochs.clear();
  lastDiagnosticAt.clear();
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

function hasComposerLocalAttachments(cKey: string): boolean {
  const owners = composerAttachmentOwners.get(cKey);
  return Boolean(owners && owners.size > 0);
}

function promoteNextRecoveredSubmission(
  accountKey: string,
  deviceId: string,
  groupId: string,
  topicId: string,
): BotGroupDraft | undefined {
  const cKey = makeCacheKey(accountKey, deviceId, groupId, topicId);
  if (memoryCache.has(cKey) || hasActivePendingSubmissions(cKey) || hasComposerLocalAttachments(cKey)) {
    return undefined;
  }
  const queue = recoveredSubmissions.get(cKey);
  if (!queue || queue.length === 0) return undefined;
  const [promoted, ...rest] = queue;
  if (rest.length > 0) recoveredSubmissions.set(cKey, rest);
  else recoveredSubmissions.delete(cKey);
  if (!promoted) return undefined;
  void writeNormalizedDraft(accountKey, deviceId, groupId, topicId, promoted, { immediate: true });
  return cloneDraft(promoted);
}

function writeDraftOrPromoteRecovered(
  accountKey: string,
  deviceId: string,
  groupId: string,
  topicId: string,
  next: BotGroupDraft | null,
  options?: { immediate?: boolean },
): void {
  const cKey = makeCacheKey(accountKey, deviceId, groupId, topicId);
  if (!next) {
    memoryCache.delete(cKey);
    if (!hasActivePendingSubmissions(cKey) && !hasComposerLocalAttachments(cKey)) {
      const promoted = promoteNextRecoveredSubmission(accountKey, deviceId, groupId, topicId);
      if (promoted) {
        notifyScopeListeners(cKey, promoted);
        return;
      }
    }
  }
  void writeNormalizedDraft(accountKey, deviceId, groupId, topicId, next, options);
}

export function setBotGroupComposerHasAttachments(
  scope: BotGroupDraftScope | null | undefined,
  ownerToken: symbol,
  hasAttachments: boolean,
  options?: { promoteIfIdle?: boolean },
): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  if (hasAttachments) {
    let owners = composerAttachmentOwners.get(cKey);
    if (!owners) {
      owners = new Set();
      composerAttachmentOwners.set(cKey, owners);
    }
    owners.add(ownerToken);
    return;
  }
  const owners = composerAttachmentOwners.get(cKey);
  if (!owners?.delete(ownerToken)) return;
  if (owners.size === 0) composerAttachmentOwners.delete(cKey);
  if (
    options?.promoteIfIdle !== false
    && !hasComposerLocalAttachments(cKey)
    && !memoryCache.has(cKey)
    && !hasActivePendingSubmissions(cKey)
  ) {
    const promoted = promoteNextRecoveredSubmission(
      accountKey,
      normalized.deviceId,
      normalized.groupId,
      normalized.topicId,
    );
    if (promoted) {
      notifyScopeListeners(cKey, promoted);
    }
  }
}

export function deferBotGroupDraftToRecovered(scope: BotGroupDraftScope | null | undefined): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  const active = memoryCache.get(cKey);
  if (!active) return;
  memoryCache.delete(cKey);
  const existing = recoveredSubmissions.get(cKey) ?? [];
  const nextQueue = [cloneDraft(active), ...existing].slice(-MAX_RECOVERED_SUBMISSIONS);
  recoveredSubmissions.set(cKey, nextQueue);
  void writeNormalizedDraft(
    accountKey,
    normalized.deviceId,
    normalized.groupId,
    normalized.topicId,
    null,
    { immediate: true },
  );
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
  if ('sendAttempt' in patch) next.sendAttempt = cloneSendAttempt(patch.sendAttempt);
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
      const hasOrphanedPending = Boolean(
        stored?.pendingSubmissions?.length && !hasActivePendingSubmissions(cKey),
      );
      if (hasOrphanedPending && stored?.pendingSubmissions) {
        orphaned.push(...stored.pendingSubmissions.map(cloneDraft));
      }
      const pendingComposer = pendingComposerPatches.get(cKey);
      const hasPendingReply = pendingReplyQuotePatches.has(cKey);
      const pendingReply = pendingReplyQuotePatches.get(cKey);
      const pendingTransforms = pendingDraftTransforms.get(cKey);
      pendingComposerPatches.delete(cKey);
      pendingReplyQuotePatches.delete(cKey);
      pendingDraftTransforms.delete(cKey);
      const hasPendingPreHydrationEdits = Boolean(
        pendingComposer
        || hasPendingReply
        || (pendingTransforms && pendingTransforms.length > 0),
      );
      if (stored?.draft) {
        diskDraft = stored.draft;
        if (orphaned.length > 0) {
          recoveredSubmissions.set(cKey, orphaned.slice(-MAX_RECOVERED_SUBMISSIONS));
          if (hasOrphanedPending) {
            shouldPersistMerged = true;
          }
        }
      } else if (orphaned.length > 0) {
        if (hasPendingPreHydrationEdits) {
          recoveredSubmissions.set(cKey, orphaned.slice(-MAX_RECOVERED_SUBMISSIONS));
        } else {
          const [promoted, ...rest] = orphaned;
          diskDraft = promoted;
          if (rest.length > 0) {
            recoveredSubmissions.set(cKey, rest.slice(-MAX_RECOVERED_SUBMISSIONS));
          }
        }
        shouldPersistMerged = true;
      }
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
      if (pendingTransforms && pendingTransforms.length > 0) {
        for (const transform of pendingTransforms) {
          merged = transform(merged);
        }
        merged.updatedAt = Date.now();
        shouldPersistMerged = true;
      }
      const normalizedMerged = normalizeDraft(merged);
      const recoveredFromFailedRead = failedReadKeys.delete(cKey);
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
        if (recoveredFromFailedRead) {
          notifyScopeListeners(cKey, normalizedMerged ?? undefined);
        }
        return normalizedMerged ? cloneDraft(normalizedMerged) : undefined;
      }
      if (!normalizedMerged) {
        if (recoveredFromFailedRead) {
          notifyScopeListeners(cKey, undefined);
        }
        return undefined;
      }
      memoryCache.delete(cKey);
      memoryCache.set(cKey, normalizedMerged);
      trimMemoryCache(cKey);
      if (recoveredFromFailedRead) {
        notifyScopeListeners(cKey, normalizedMerged);
      }
      return cloneDraft(normalizedMerged);
    } catch {
      if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
        return undefined;
      }
      failedReadKeys.add(cKey);
      logDraftStorageDiagnostic('readBotGroupDraft', 'storage_read', 'DRAFT_READ_FAILED');
      throw new BotGroupDraftStorageError('DRAFT_READ_FAILED');
    }
  })();
  const tracked: Promise<BotGroupDraft | undefined> = run.finally(() => {
    if (inFlightReads.get(cKey) === tracked) {
      inFlightReads.delete(cKey);
    }
  });
  inFlightReads.set(cKey, tracked);
  void tracked.catch(() => undefined);
  return tracked;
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
  if (!hydratedKeys.has(cKey) && !memoryCache.has(cKey) && (inFlightReads.has(cKey) || failedReadKeys.has(cKey))) {
    pendingComposerPatches.set(cKey, mergeComposerPartialPatch(pendingComposerPatches.get(cKey), patch));
    void readBotGroupDraft(normalized).catch(() => undefined);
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
    sendAttempt: 'sendAttempt' in patch ? patch.sendAttempt : existing?.sendAttempt,
    updatedAt: Date.now(),
  });
  writeDraftOrPromoteRecovered(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, next, options);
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
    void readBotGroupDraft(normalized).catch(() => undefined);
    return;
  }
  const existing = memoryCache.get(cKey) ?? { text: '', updatedAt: Date.now() };
  const next = normalizeDraft(applyComposerPartialPatchToDraft(existing, patch));
  writeDraftOrPromoteRecovered(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, next, options);
}

export function queueBotGroupPreHydrationDraftTransform(
  scope: BotGroupDraftScope | null | undefined,
  transform: (draft: BotGroupDraft) => BotGroupDraft,
): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  bumpFieldMutationEpoch(composerMutationEpochs, cKey);
  if (!hydratedKeys.has(cKey) && !memoryCache.has(cKey)) {
    const existing = pendingDraftTransforms.get(cKey) ?? [];
    existing.push(transform);
    pendingDraftTransforms.set(cKey, existing);
    void readBotGroupDraft(normalized).catch(() => undefined);
    return;
  }
  const existing = memoryCache.get(cKey) ?? { text: '', updatedAt: Date.now() };
  const next = normalizeDraft(transform(cloneDraft(existing)));
  writeDraftOrPromoteRecovered(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, next, { immediate: true });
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
    void readBotGroupDraft(normalized).catch(() => undefined);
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
    sendAttempt: existing?.sendAttempt,
    updatedAt: Date.now(),
  });
  writeDraftOrPromoteRecovered(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, next, options);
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
  pendingDraftTransforms.delete(cKey);
  failedReadKeys.delete(cKey);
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
    sendAttempt: submitted.sendAttempt,
    updatedAt: Date.now(),
  });
  const submissionId = `sub-${++submissionCounter}`;
  let activeMap = activePendingSubmissions.get(cKey);
  if (!activeMap) {
    activeMap = new Map();
    activePendingSubmissions.set(cKey, activeMap);
  }
  activeMap.set(submissionId, normalizedSubmitted ?? null);
  void writeNormalizedDraft(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, null, { immediate: true });
  return { submissionId, composerEpoch, replyQuoteEpoch };
}

export async function attachBotGroupPendingSubmissionAttempt(
  scope: BotGroupDraftScope | null | undefined,
  submissionId: string | null | undefined,
  attempt: BotGroupSendAttempt,
): Promise<void> {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized || !submissionId) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  const activeMap = activePendingSubmissions.get(cKey);
  const current = activeMap?.get(submissionId);
  if (!activeMap || !current) return;
  const clonedAttempt = cloneSendAttempt(attempt);
  if (!clonedAttempt) return;
  activeMap.set(submissionId, cloneDraft({ ...current, sendAttempt: clonedAttempt }));
  bumpEntryMutationEpoch(cKey);
  await flushLatestEntryToStorage(
    accountKey,
    normalized.deviceId,
    normalized.groupId,
    normalized.topicId,
    storeResetEpoch,
  );
}

export function settleBotGroupPendingSubmission(
  scope: BotGroupDraftScope | null | undefined,
  submissionId: string | null | undefined,
): void {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized || !submissionId) return;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  const activeMap = activePendingSubmissions.get(cKey);
  if (!activeMap?.delete(submissionId)) return;
  if (activeMap.size === 0) activePendingSubmissions.delete(cKey);
  if (!memoryCache.has(cKey) && !hasActivePendingSubmissions(cKey)) {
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
  void writeNormalizedDraft(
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
    preserveInRecovered?: boolean;
  },
): boolean {
  const accountKey = currentAccountKey();
  const normalized = normalizeScope(scope);
  if (!accountKey || !normalized) return false;
  const cKey = makeCacheKey(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId);
  const activeMap = activePendingSubmissions.get(cKey);
  const failedDraft = submissionId ? (activeMap?.get(submissionId) ?? undefined) : undefined;
  const removedPending = Boolean(submissionId && activeMap?.delete(submissionId));
  if (activeMap && activeMap.size === 0) activePendingSubmissions.delete(cKey);
  const composerEpochBlocked = Boolean(
    restore?.composer && readFieldMutationEpoch(composerMutationEpochs, cKey) !== restore.composer.expectedEpoch,
  );
  const replyQuoteEpochBlocked = Boolean(
    restore?.composer
    && restore?.replyTo
    && readFieldMutationEpoch(replyQuoteMutationEpochs, cKey) !== restore.replyTo.expectedEpoch,
  );
  const localAttachmentsBlocked = Boolean(restore?.composer) && hasComposerLocalAttachments(cKey);
  const rollbackBlocked = composerEpochBlocked
    || replyQuoteEpochBlocked
    || Boolean(restore?.preserveInRecovered)
    || localAttachmentsBlocked;
  let restoredAny = false;
  let persisted = false;
  if (!rollbackBlocked) {
    if (restore?.composer) {
      const restoredReplyTo = restore.replyTo?.quote
        && readFieldMutationEpoch(replyQuoteMutationEpochs, cKey) === restore.replyTo.expectedEpoch
        ? restore.replyTo.quote
        : undefined;
      const existing = memoryCache.get(cKey);
      const next = normalizeDraft({
        text: restore.composer.patch.text,
        title: restore.composer.patch.title,
        trackedMentions: restore.composer.patch.trackedMentions ? [...restore.composer.patch.trackedMentions] : undefined,
        selectionQuotes: restore.composer.patch.selectionQuotes ? [...restore.composer.patch.selectionQuotes] : undefined,
        replyTo: restoredReplyTo ?? existing?.replyTo,
        plugin: restore.composer.patch.plugin,
        ...(restore.composer.patch.alsoSendToMain ? { alsoSendToMain: true as const } : {}),
        sendAttempt: 'sendAttempt' in restore.composer.patch ? restore.composer.patch.sendAttempt : existing?.sendAttempt,
        updatedAt: Date.now(),
      });
      bumpFieldMutationEpoch(composerMutationEpochs, cKey);
      if (restoredReplyTo) {
        bumpFieldMutationEpoch(replyQuoteMutationEpochs, cKey);
      }
      writeDraftOrPromoteRecovered(
        accountKey,
        normalized.deviceId,
        normalized.groupId,
        normalized.topicId,
        next,
        { immediate: true },
      );
      persisted = true;
      restoredAny = Boolean(next);
    } else if (
      restore?.replyTo?.quote
      && readFieldMutationEpoch(replyQuoteMutationEpochs, cKey) === restore.replyTo.expectedEpoch
    ) {
      saveBotGroupReplyQuoteDraft(normalized, restore.replyTo.quote, { immediate: true });
      persisted = true;
      restoredAny = true;
    }
  }
  if (rollbackBlocked) {
    const fallbackDraft = failedDraft
      ?? (restore?.composer
        ? normalizeDraft({
          text: restore.composer.patch.text,
          title: restore.composer.patch.title,
          trackedMentions: restore.composer.patch.trackedMentions ? [...restore.composer.patch.trackedMentions] : undefined,
          selectionQuotes: restore.composer.patch.selectionQuotes ? [...restore.composer.patch.selectionQuotes] : undefined,
          replyTo: restore.replyTo?.quote ?? undefined,
          plugin: restore.composer.patch.plugin,
          ...(restore.composer.patch.alsoSendToMain ? { alsoSendToMain: true as const } : {}),
          sendAttempt: restore.composer.patch.sendAttempt,
          updatedAt: Date.now(),
        })
        : null);
    if (fallbackDraft) {
      enqueueRecoveredSubmission(cKey, fallbackDraft);
      if (!memoryCache.has(cKey) && !hasActivePendingSubmissions(cKey)) {
        const promoted = promoteNextRecoveredSubmission(
          accountKey,
          normalized.deviceId,
          normalized.groupId,
          normalized.topicId,
        );
        if (promoted) {
          notifyScopeListeners(cKey, promoted);
          return true;
        }
      }
      void writeNormalizedDraft(
        accountKey,
        normalized.deviceId,
        normalized.groupId,
        normalized.topicId,
        memoryCache.get(cKey) ?? null,
        { immediate: true },
      );
      return false;
    }
  }
  if (restoredAny) {
    notifyScopeListeners(cKey, memoryCache.get(cKey));
    return true;
  }
  if (removedPending && !persisted) {
    void writeNormalizedDraft(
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
  pendingDraftTransforms.delete(cKey);
  failedReadKeys.delete(cKey);
  activePendingSubmissions.delete(cKey);
  recoveredSubmissions.delete(cKey);
  bumpFieldMutationEpoch(composerMutationEpochs, cKey);
  bumpFieldMutationEpoch(replyQuoteMutationEpochs, cKey);
  writeNormalizedDraft(accountKey, normalized.deviceId, normalized.groupId, normalized.topicId, null, { immediate: true });
}

function parseCacheKey(cKey: string): {
  accountKey: string;
  deviceId: string;
  groupId: string;
  topicId: string;
} | null {
  const first = cKey.indexOf('\u0000');
  const second = cKey.indexOf('\u0000', first + 1);
  const third = cKey.indexOf('\u0000', second + 1);
  if (first <= 0 || second < 0 || third < 0) return null;
  return {
    accountKey: cKey.slice(0, first),
    deviceId: cKey.slice(first + 1, second),
    groupId: cKey.slice(second + 1, third),
    topicId: cKey.slice(third + 1),
  };
}

export async function flushBotGroupDraftWrites(): Promise<void> {
  if (
    inFlightReads.size > 0
    && (
      pendingComposerPatches.size > 0
      || pendingReplyQuotePatches.size > 0
      || pendingDraftTransforms.size > 0
      || scopeListeners.size > 0
    )
  ) {
    await Promise.allSettled([...inFlightReads.values()]);
  }
  const activeAccount = currentAccountKey();
  const pendingReadRetries: Promise<BotGroupDraft | undefined>[] = [];
  if (activeAccount && failedReadKeys.size > 0) {
    for (const cKey of [...failedReadKeys]) {
      if (
        !pendingComposerPatches.has(cKey)
        && !pendingReplyQuotePatches.has(cKey)
        && !pendingDraftTransforms.has(cKey)
        && !scopeListeners.has(cKey)
      ) {
        continue;
      }
      const parsed = parseCacheKey(cKey);
      if (!parsed || parsed.accountKey !== activeAccount) continue;
      pendingReadRetries.push(
        readBotGroupDraft({
          deviceId: parsed.deviceId,
          groupId: parsed.groupId,
          topicId: parsed.topicId,
        }).catch(() => undefined),
      );
    }
  }
  if (pendingReadRetries.length > 0) {
    await Promise.allSettled(pendingReadRetries);
  }
  const resetEpoch = storeResetEpoch;
  const flushes: Promise<void>[] = [];
  const keysToFlush = new Set<string>([...persistTimers.keys(), ...failedWriteKeys]);
  for (const cKey of keysToFlush) {
    const timer = persistTimers.get(cKey);
    if (timer) {
      clearTimeout(timer);
      persistTimers.delete(cKey);
    }
    const parsed = parseCacheKey(cKey);
    if (!parsed) continue;
    const { accountKey, deviceId, groupId, topicId } = parsed;
    const epoch = readEntryMutationEpoch(cKey);
    flushes.push(
      flushEntryToStorage(
        accountKey,
        deviceId,
        groupId,
        topicId,
        memoryCache.get(cKey),
        listActivePendingSubmissions(cKey),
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
        await Promise.all(targets.map((key) => AsyncStorage.removeItem(key).catch(() => {
          logDraftStorageDiagnostic('clearPersistedBotGroupDrafts', 'storage_clear', 'DRAFT_CLEAR_FAILED');
        })));
      }
    } catch {
      logDraftStorageDiagnostic('clearPersistedBotGroupDrafts', 'storage_clear', 'DRAFT_CLEAR_FAILED');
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
  for (const cKey of [...composerAttachmentOwners.keys()]) {
    if (cKey.startsWith(cachePrefix)) composerAttachmentOwners.delete(cKey);
  }
  for (const cKey of [...pendingComposerPatches.keys()]) {
    if (cKey.startsWith(cachePrefix)) pendingComposerPatches.delete(cKey);
  }
  for (const cKey of [...pendingReplyQuotePatches.keys()]) {
    if (cKey.startsWith(cachePrefix)) pendingReplyQuotePatches.delete(cKey);
  }
  for (const cKey of [...pendingDraftTransforms.keys()]) {
    if (cKey.startsWith(cachePrefix)) pendingDraftTransforms.delete(cKey);
  }
  for (const cKey of [...hydratedKeys]) {
    if (cKey.startsWith(cachePrefix)) hydratedKeys.delete(cKey);
  }
  for (const cKey of [...failedReadKeys]) {
    if (cKey.startsWith(cachePrefix)) failedReadKeys.delete(cKey);
  }
  for (const cKey of [...failedWriteKeys]) {
    if (cKey.startsWith(cachePrefix)) failedWriteKeys.delete(cKey);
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
    logDraftStorageDiagnostic('clearPersistedBotGroupDrafts', 'index_read', 'DRAFT_CLEAR_FAILED');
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
    logDraftStorageDiagnostic('clearPersistedBotGroupDrafts', 'list_keys', 'DRAFT_CLEAR_FAILED');
  }
  await Promise.all([...keysToRemove].map((key) => AsyncStorage.removeItem(key).catch(() => {
    logDraftStorageDiagnostic('clearPersistedBotGroupDrafts', 'storage_clear', 'DRAFT_CLEAR_FAILED');
  })));
}

export function resetBotGroupDraftStoreForTest(): void {
  resetMemoryState();
}
