import AsyncStorage from '@react-native-async-storage/async-storage';
import { composerDocumentsEqual, parseStoredComposerDocument, composerDocumentProjectedText, emptyComposerDocument, normalizeComposerDocument, type ComposerDocument } from '@/session/composerDocument';
import type { DurableOutboxRecord } from '@/session/durableOutbox';

const STORAGE_KEY_PREFIX = 'xdt.mobileComposerDraft.v1';
const DOCUMENT_STORAGE_KEY_PREFIX = 'xdt.mobileComposerDocument.v1';
const DETACHED_DRAFT_BACKUP_KEY_PREFIX = 'xdt.mobileComposerDetachedDraft.v1';
const PERSIST_DEBOUNCE_MS = 400;
const MAX_CACHED_DRAFTS = 64;
const MAX_MUTATION_EPOCH_ENTRIES = MAX_CACHED_DRAFTS * 4;
const drafts = new Map<string, string>();
const clearedDrafts = new Set<string>();
const clearedDocumentDrafts = new Set<string>();
const pendingPersistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingDocumentPersistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingStorageOperations = new Map<string, Promise<void>>();
const documentDrafts = new Map<string, ComposerDocument>();
const documentEditTimes = new WeakMap<ComposerDocument, number>();
const mutationEpochs = new Map<string, number>();
let mutationCounter = 0;
let mutationEpochFloor = 0;
const draftDetachCheckpoints = new Map<string, symbol>();
const detachedDraftBackups = new Set<string>();
const checkedDraftsWithoutRecovery = new Set<string>();
type ComposerDraftSend = {
  clientId: string;
  before?: ComposerDocument;
  recovery?: DurableOutboxRecord;
  awaitingWebDetach?: true;
};
const draftSends = new Map<string, ComposerDraftSend>();

export async function persistComposerDraftBeforeDetach(
  sessionId: string, before: ComposerDocument, guard: () => void,
): Promise<() => void> {
  const id = normalizeSessionId(sessionId);
  const checkpoint = Symbol();
  await enqueueStorageOperation(id, async () => {
    guard();
    if (detachedDraftBackups.has(id) && draftSends.get(id)?.recovery) {
      throw new Error('COMPOSER_DRAFT_RECOVERY_NOT_READY');
    }
    if (clearedDocumentDrafts.has(id)) return;
    const document = documentDrafts.get(id) ?? before;
    await AsyncStorage.setItem(documentStorageKeyForSession(id), serializeDraftDocument(id, document));
    guard();
    draftDetachCheckpoints.set(id, checkpoint);
  }, true);
  return () => {
    if (draftDetachCheckpoints.get(id) !== checkpoint) return;
    draftDetachCheckpoints.delete(id);
    const latest = documentDrafts.get(id);
    if (latest) saveComposerDocumentDraft(id, latest);
  };
}

export function persistWebComposerSendBeforeDetach(record: DurableOutboxRecord, guard: () => void): Promise<void> {
  const id = normalizeSessionId(record.item.sessionId);
  return enqueueStorageOperation(id, async () => {
    guard();
    const current = draftSends.get(id);
    if (current?.recovery || detachedDraftBackups.has(id)) {
      throw new Error('COMPOSER_DRAFT_RECOVERY_NOT_READY');
    }
    const pending = { clientId: record.item.clientId, recovery: record, awaitingWebDetach: true as const };
    const document = documentDrafts.get(id)
      ?? (clearedDocumentDrafts.has(id) ? undefined : record.draftHandoff?.before)
      ?? emptyComposerDocument();
    await AsyncStorage.setItem(documentStorageKeyForSession(id), serializeDraftDocument(id, document, pending));
    guard();
    draftSends.set(id, pending);
  }, true);
}

export function persistDetachedComposerSend(
  record: DurableOutboxRecord, guard: () => void, fallbackDraft = emptyComposerDocument(),
): Promise<void> {
  return writeDetachedComposerSend(record, guard, fallbackDraft, false).then(() => {});
}

export function confirmLateWebComposerSend(record: DurableOutboxRecord, guard: () => void): Promise<boolean> {
  return writeDetachedComposerSend(record, guard, record.draftHandoff?.after ?? emptyComposerDocument(), true);
}

async function writeDetachedComposerSend(
  record: DurableOutboxRecord, guard: () => void, fallbackDraft: ComposerDocument, requireAwaitingWebDetach: boolean,
): Promise<boolean> {
  const id = normalizeSessionId(record.item.sessionId);
  guard();
  let confirmed = false;
  await enqueueStorageOperation(id, async () => {
    guard();
    const current = draftSends.get(id);
    if (requireAwaitingWebDetach && (current?.clientId !== record.item.clientId || !current.awaitingWebDetach)) return;
    if (detachedDraftBackups.has(id) && current?.recovery && current.clientId !== record.item.clientId) {
      throw new Error('COMPOSER_DRAFT_RECOVERY_NOT_READY');
    }
    const stored = requireAwaitingWebDetach && !documentDrafts.has(id) ? await readStoredDraftDocument(id) : undefined;
    guard();
    draftSends.set(id, { clientId: record.item.clientId, recovery: record });
    draftDetachCheckpoints.delete(id);
    const document = documentDrafts.get(id) ?? stored?.document ?? fallbackDraft;
    const serialized = serializeDraftDocument(id, document);
    if (detachedDraftBackups.has(id)) {
      await AsyncStorage.setItem(detachedDraftBackupKey(id), serialized);
      guard();
    }
    try {
      await AsyncStorage.setItem(documentStorageKeyForSession(id), serialized);
    } catch (error) {
      guard();
      detachedDraftBackups.add(id);
      const latest = documentDrafts.get(id) ?? document;
      await AsyncStorage.setItem(detachedDraftBackupKey(id), serializeDraftDocument(id, latest));
      guard();
      throw error;
    }
    guard();
    await removeDetachedDraftBackup(id);
    guard();
    confirmed = true;
  }, true);
  return confirmed;
}

export async function readDetachedComposerSend(
  sessionId: string, accountId: string, deviceId: string, guard: () => void = () => {},
): Promise<DurableOutboxRecord | undefined> {
  const id = normalizeSessionId(sessionId);
  let recovery: DurableOutboxRecord | undefined;
  await enqueueStorageOperation(id, async () => {
    guard();
    const stored = await readStoredDraftDocument(id).catch((cause) => {
      throw new Error('COMPOSER_DRAFT_RECOVERY_READ_FAILED', { cause });
    });
    guard();
    if (!stored?.pendingSend) {
      checkedDraftsWithoutRecovery.add(id);
      trimSetCache(checkedDraftsWithoutRecovery);
      return;
    }
    const pending = stored.pendingSend;
    const saved = pending.recovery;
    if (saved && (saved.accountId !== accountId || saved.deviceId !== deviceId || saved.item.sessionId !== id)) return;

    const current = draftSends.get(id);
    if (current?.recovery && current.clientId !== pending.clientId) return;
    if (stored.backup) detachedDraftBackups.add(id);
    if (stored.backup || saved) draftSends.set(id, pending);
    recovery = pending.awaitingWebDetach ? undefined : saved;
    if (pending.awaitingWebDetach && saved) await AsyncStorage.setItem(
      stored.backup ? detachedDraftBackupKey(id) : documentStorageKeyForSession(id),
      serializeDraftDocument(id, stored.document, { clientId: pending.clientId }),
    );
    if (pending.awaitingWebDetach) {
      guard();
      draftSends.set(id, { clientId: pending.clientId });
    }
  }, true);
  return recovery;
}

export function discardDetachedComposerSend(sessionId: string, clientId: string, guard: () => void): Promise<void> {
  return discardComposerSend(sessionId, clientId, guard, false);
}

export function discardUnconfirmedWebComposerSend(sessionId: string, clientId: string, guard: () => void): Promise<void> {
  return discardComposerSend(sessionId, clientId, guard, true);
}

function discardComposerSend(
  sessionId: string, clientId: string, guard: () => void, requireAwaitingWebDetach: boolean,
): Promise<void> {
  const id = normalizeSessionId(sessionId);
  return enqueueStorageOperation(id, async () => {
    guard();
    const pending = draftSends.get(id);
    if (pending?.clientId !== clientId || (requireAwaitingWebDetach && !pending.awaitingWebDetach)) return;
    const stored = documentDrafts.has(id) ? undefined : await readStoredDraftDocument(id);
    guard();
    const document = documentDrafts.get(id) ?? stored?.document ?? emptyComposerDocument();
    const done = { clientId };
    const serialized = serializeDraftDocument(id, document, done);
    if (detachedDraftBackups.has(id)) {
      await AsyncStorage.setItem(detachedDraftBackupKey(id), serialized);
      guard();
    }
    await AsyncStorage.setItem(documentStorageKeyForSession(id), serialized);
    guard();
    draftSends.set(id, done);
    await removeDetachedDraftBackup(id);
    guard();
  }, true);
}

async function removeDetachedDraftBackup(id: string): Promise<void> {
  if (!detachedDraftBackups.has(id)) return;
  await AsyncStorage.removeItem(detachedDraftBackupKey(id));
  detachedDraftBackups.delete(id);
}

function serializeDraftDocument(sessionId: string, document: ComposerDocument, pendingSend = draftSends.get(sessionId)): string {
  return JSON.stringify(pendingSend ? { ...document, pendingSend, draftEditedAt: documentEditTimes.get(document) } : document);
}

function parseDraftDocument(raw: string): {
  document: ComposerDocument;
  pendingSend?: ComposerDraftSend;
} | null {
  const value = JSON.parse(raw);
  const document = parseStoredComposerDocument(value);
  if (!document) return null;
  if (Number.isFinite(value.draftEditedAt)) documentEditTimes.set(document, value.draftEditedAt);
  const pending = value.pendingSend;
  if (typeof pending?.clientId !== 'string') return { document };
  const before = parseStoredComposerDocument(pending.before);
  const recovery = pending.recovery?.item?.clientId === pending.clientId
    && pending.recovery?.draftHandoff?.detached === true ? pending.recovery : undefined;
  return { document, pendingSend: { clientId: pending.clientId, before: before ?? undefined, recovery,
    ...(pending.awaitingWebDetach === true ? { awaitingWebDetach: true as const } : {}) } };
}

async function readStoredDraftDocument(id: string) {
  const [primary, backup] = await Promise.all([
    AsyncStorage.getItem(documentStorageKeyForSession(id)),
    AsyncStorage.getItem(detachedDraftBackupKey(id)),
  ]);
  const parsed = backup ? parseDraftDocument(backup) : primary ? parseDraftDocument(primary) : null;
  if (backup && !parsed?.pendingSend) throw new Error('COMPOSER_DRAFT_INVALID');
  return parsed ? { ...parsed, backup: !!backup } : null;
}

function textEpochKey(sessionId: string): string {
  return `text\u0000${sessionId}`;
}

function documentEpochKey(sessionId: string): string {
  return `document\u0000${sessionId}`;
}

function bumpMutationEpoch(epochKey: string): void {
  mutationEpochs.delete(epochKey);
  mutationEpochs.set(epochKey, ++mutationCounter);
  while (mutationEpochs.size > MAX_MUTATION_EPOCH_ENTRIES) {
    const oldest = mutationEpochs.keys().next().value;
    if (oldest === undefined) break;
    mutationEpochs.delete(oldest);
    mutationEpochFloor = ++mutationCounter;
  }
}

function readMutationEpoch(epochKey: string): number {
  return mutationEpochs.get(epochKey) ?? mutationEpochFloor;
}

function trimMapCache<K, V>(map: Map<K, V>, protectedKeys?: ReadonlyMap<K, unknown>): void {
  if (map.size <= MAX_CACHED_DRAFTS) return;
  for (const key of map.keys()) {
    if (map.size <= MAX_CACHED_DRAFTS) break;
    if (protectedKeys?.has(key)) continue;
    map.delete(key);
  }
}

function trimSetCache<K>(set: Set<K>): void {
  while (set.size > MAX_CACHED_DRAFTS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function saveComposerDraft(sessionId: string, text: string | null | undefined): void {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) return;

  const key = storageKeyForSession(normalizedSessionId);
  const value = text ?? '';
  bumpMutationEpoch(textEpochKey(normalizedSessionId));
  if (value.length === 0) {
    cancelPendingPersist(normalizedSessionId);
    drafts.delete(normalizedSessionId);
    clearedDrafts.add(normalizedSessionId);
    trimSetCache(clearedDrafts);
    enqueueStorageOperation(normalizedSessionId, () => AsyncStorage.removeItem(key));
    return;
  }

  drafts.delete(normalizedSessionId);
  drafts.set(normalizedSessionId, value);
  trimMapCache(drafts, pendingPersistTimers);
  clearedDrafts.delete(normalizedSessionId);
  schedulePersist(normalizedSessionId, key, value);
}

export function composerDraftEditedAt(document: ComposerDocument): number | undefined {
  return documentEditTimes.get(document);
}

export function saveComposerDocumentDraft(
  sessionId: string, document: ComposerDocument, options?: { preserveEditedAt?: boolean; editedAt?: number },
): void {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) return;
  if (options?.editedAt !== undefined) documentEditTimes.set(document, options.editedAt);
  else if (!options?.preserveEditedAt) documentEditTimes.set(document, Date.now());
  const epochKey = documentEpochKey(normalizedSessionId);
  bumpMutationEpoch(epochKey);
  const detaching = draftDetachCheckpoints.has(normalizedSessionId);
  if (document.nodes.length === 0 && !draftSends.has(normalizedSessionId) && !detaching) {
    cancelPendingDocumentPersist(normalizedSessionId);
    documentDrafts.delete(normalizedSessionId);
    clearedDocumentDrafts.add(normalizedSessionId);
    trimSetCache(clearedDocumentDrafts);
    const epoch = readMutationEpoch(epochKey);
    const isCurrent = () => readMutationEpoch(epochKey) === epoch;
    void enqueueStorageOperation(normalizedSessionId, () => persistDraftDocument(normalizedSessionId, document, isCurrent));
    return;
  }
  documentDrafts.delete(normalizedSessionId);
  documentDrafts.set(normalizedSessionId, document);
  trimMapCache(documentDrafts, pendingDocumentPersistTimers);
  clearedDocumentDrafts.delete(normalizedSessionId);
  scheduleDocumentPersist(normalizedSessionId, document);
}

export function isComposerDraftResidentSync(sessionId: string): boolean {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) return false;
  const textResident = drafts.has(normalizedSessionId) || clearedDrafts.has(normalizedSessionId);
  const documentResident = documentDrafts.has(normalizedSessionId) || clearedDocumentDrafts.has(normalizedSessionId);
  return textResident && documentResident;
}

export function readComposerDocumentDraftSync(sessionId: string): ComposerDocument | null {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId || clearedDocumentDrafts.has(normalizedSessionId)) return null;
  return documentDrafts.get(normalizedSessionId) ?? null;
}

export async function readComposerDocumentDraft(sessionId: string): Promise<ComposerDocument | null> {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) return null;
  const memory = documentDrafts.get(normalizedSessionId);
  if (memory) return memory;
  if (clearedDocumentDrafts.has(normalizedSessionId)) return null;
  const epochAtRead = readMutationEpoch(documentEpochKey(normalizedSessionId));
  const stored = await readStoredDraftDocument(normalizedSessionId).catch(() => null);
  const freshMemory = documentDrafts.get(normalizedSessionId);
  if (freshMemory) return freshMemory;
  if (clearedDocumentDrafts.has(normalizedSessionId)) return null;
  if (readMutationEpoch(documentEpochKey(normalizedSessionId)) !== epochAtRead) return null;
  if (!stored) return null;
  const before = stored.pendingSend?.before;
  const document = before ? normalizeComposerDocument({
    version: 1,
    nodes: [
      ...before.nodes,
      ...(stored.document.nodes.length ? [{ type: 'text' as const, text: '\n\n' }] : []),
      ...stored.document.nodes,
    ],
  }) : stored.document;
  documentDrafts.delete(normalizedSessionId);
  documentDrafts.set(normalizedSessionId, document);
  trimMapCache(documentDrafts, pendingDocumentPersistTimers);
  return document;
}

export function readComposerDraftSync(sessionId: string): string | null {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) return null;
  if (clearedDrafts.has(normalizedSessionId)) return null;
  return drafts.get(normalizedSessionId) ?? null;
}

export async function readComposerDraft(sessionId: string): Promise<string | null> {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) return null;

  const memoryDraft = drafts.get(normalizedSessionId);
  if (memoryDraft !== undefined) return memoryDraft;
  if (clearedDrafts.has(normalizedSessionId)) return null;

  const epochAtRead = readMutationEpoch(textEpochKey(normalizedSessionId));
  const storedDraft = await AsyncStorage.getItem(storageKeyForSession(normalizedSessionId)).catch(() => null);
  const freshMemoryDraft = drafts.get(normalizedSessionId);
  if (freshMemoryDraft !== undefined) return freshMemoryDraft;
  if (clearedDrafts.has(normalizedSessionId)) return null;
  if (readMutationEpoch(textEpochKey(normalizedSessionId)) !== epochAtRead) return null;
  if (!storedDraft) return null;
  drafts.delete(normalizedSessionId);
  drafts.set(normalizedSessionId, storedDraft);
  trimMapCache(drafts, pendingPersistTimers);
  return storedDraft;
}

export function hasComposerDraftForFork(sessionId: string, keys: readonly string[]): boolean {
  const id = normalizeSessionId(sessionId);
  return !id || drafts.has(id) || documentDrafts.has(id)
    || clearedDrafts.has(id) || clearedDocumentDrafts.has(id)
    || keys.includes(storageKeyForSession(id)) || keys.includes(documentStorageKeyForSession(id));
}

export async function consumeComposerDraft(sessionId: string): Promise<string | null> {
  const value = await readComposerDraft(sessionId);
  clearComposerDraft(sessionId);
  return value;
}

export function clearComposerDraft(sessionId: string): void {
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!normalizedSessionId) return;
  bumpMutationEpoch(textEpochKey(normalizedSessionId));
  bumpMutationEpoch(documentEpochKey(normalizedSessionId));
  cancelPendingPersist(normalizedSessionId);
  cancelPendingDocumentPersist(normalizedSessionId);
  drafts.delete(normalizedSessionId);
  clearedDrafts.add(normalizedSessionId);
  trimSetCache(clearedDrafts);
  documentDrafts.delete(normalizedSessionId);
  clearedDocumentDrafts.add(normalizedSessionId);
  trimSetCache(clearedDocumentDrafts);
  draftDetachCheckpoints.delete(normalizedSessionId);
  draftSends.delete(normalizedSessionId);
  detachedDraftBackups.delete(normalizedSessionId);
  checkedDraftsWithoutRecovery.delete(normalizedSessionId);
  enqueueStorageOperation(normalizedSessionId, () => AsyncStorage.multiRemove([
    storageKeyForSession(normalizedSessionId),
    documentStorageKeyForSession(normalizedSessionId),
    detachedDraftBackupKey(normalizedSessionId),
  ]));
}

export async function clearComposerDrafts(): Promise<void> {
  cancelAllPendingPersists();
  cancelAllPendingDocumentPersists();
  drafts.clear();
  documentDrafts.clear();
  draftDetachCheckpoints.clear();
  draftSends.clear();
  detachedDraftBackups.clear();
  checkedDraftsWithoutRecovery.clear();
  clearedDrafts.clear();
  clearedDocumentDrafts.clear();
  mutationEpochs.clear();
  mutationEpochFloor = ++mutationCounter;
  await drainPendingStorageOperations();
  const keys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
  const ownedKeys = keys.filter((key) => (
    key.startsWith(`${STORAGE_KEY_PREFIX}.`) || key.startsWith(`${DOCUMENT_STORAGE_KEY_PREFIX}.`)
      || key.startsWith(`${DETACHED_DRAFT_BACKUP_KEY_PREFIX}.`)
  ));
  if (ownedKeys.length === 0) return;
  await AsyncStorage.multiRemove(ownedKeys).catch(() => undefined);
}

export async function flushComposerDraftWrites(sessionId?: string): Promise<void> {
  const normalizedSessionId = sessionId === undefined ? undefined : normalizeSessionId(sessionId);
  if (sessionId !== undefined && !normalizedSessionId) return;
  const pending = normalizedSessionId
    ? pendingPersistTimers.has(normalizedSessionId)
      ? [[normalizedSessionId, pendingPersistTimers.get(normalizedSessionId)!] as const]
      : []
    : [...pendingPersistTimers.entries()];
  const pendingDocuments = normalizedSessionId
    ? pendingDocumentPersistTimers.has(normalizedSessionId)
      ? [[normalizedSessionId, pendingDocumentPersistTimers.get(normalizedSessionId)!] as const]
      : []
    : [...pendingDocumentPersistTimers.entries()];

  for (const [pendingSessionId, timer] of pending) {
    clearTimeout(timer);
    pendingPersistTimers.delete(pendingSessionId);
  }
  for (const [pendingSessionId, timer] of pendingDocuments) {
    clearTimeout(timer);
    pendingDocumentPersistTimers.delete(pendingSessionId);
  }

  await Promise.all([
    ...pendingDocuments.map(([pendingSessionId]) => {
      const document = documentDrafts.get(pendingSessionId);
      if (!document) return Promise.resolve();
      return persistDocumentIfCurrent(pendingSessionId, document);
    }),
    ...pending.map(([pendingSessionId]) => {
      const value = drafts.get(pendingSessionId);
      if (value === undefined) return Promise.resolve();
      return persistIfCurrent(pendingSessionId, storageKeyForSession(pendingSessionId), value);
    }),
  ]);
  await drainPendingStorageOperations(normalizedSessionId);
}

export async function reconcileCommittedComposerDraft(
  sessionId: string,
  handoff: { before: ComposerDocument; after: ComposerDocument },
  guard: () => void,
  clientId?: string,
): Promise<void> {
  const id = normalizeSessionId(sessionId);
  guard();
  await flushComposerDraftWrites(id);
  await enqueueStorageOperation(id, async () => {
    guard();
    const documentKey = documentStorageKeyForSession(id);
    const textKey = storageKeyForSession(id);
    const backupKey = detachedDraftBackupKey(id);
    const persisted = new Map(await AsyncStorage.multiGet([documentKey, textKey, backupKey]));
    guard();
    const backupRaw = persisted.get(backupKey);
    const backup = backupRaw ? parseDraftDocument(backupRaw) : null;
    if (backupRaw && !backup?.pendingSend) throw new Error('COMPOSER_DRAFT_INVALID');
    if (backup?.pendingSend && backup.pendingSend.clientId !== clientId) return;

    const raw = persisted.get(documentKey);
    const text = persisted.get(textKey);
    const parsed = backup ?? (raw ? parseDraftDocument(raw) : null);
    if (raw && !parsed) throw new Error('COMPOSER_DRAFT_INVALID');
    const stored = parsed?.document;
    const memory = documentDrafts.get(id);
    const activeSend = draftSends.get(id);
    const pendingSend = backup?.pendingSend ?? (activeSend?.recovery ? activeSend : parsed?.pendingSend ?? activeSend);
    if ((pendingSend?.before || pendingSend?.recovery) && pendingSend.clientId !== clientId) return;
    if (clientId && pendingSend) {
      if (pendingSend.clientId !== clientId) return;
      const next = memory ?? stored ?? handoff.after;
      const done = { clientId };
      await AsyncStorage.multiSet([
        [backup ? backupKey : documentKey, serializeDraftDocument(id, next, done)],
        [textKey, composerDocumentProjectedText(next)],
      ]);
      guard();
      draftSends.set(id, done);
      return;
    }
    const next = memory && !composerDocumentsEqual(memory, handoff.before)
      ? memory : stored && !composerDocumentsEqual(stored, handoff.before)
        ? stored : handoff.after;
    const replaceDocument = !!stored && composerDocumentsEqual(stored, handoff.before);
    const beforeText = composerDocumentProjectedText(handoff.before);
    const nextText = drafts.get(id);
    const replacementText = nextText !== undefined && nextText !== beforeText
      ? nextText : composerDocumentProjectedText(next);
    if (memory && composerDocumentsEqual(memory, handoff.before)) {
      documentDrafts.set(id, next);
      cancelPendingDocumentPersist(id);
    }
    if (nextText === beforeText) {
      drafts.set(id, replacementText);
      cancelPendingPersist(id);
    }
    const writes: [string, string][] = [];
    if (replaceDocument) writes.push([documentKey, JSON.stringify(next)]);
    if (text === beforeText) writes.push([textKey, replacementText]);
    if (writes.length > 0) {
      await AsyncStorage.multiSet(writes);
      guard();
    }
  }, true);
}

function normalizeSessionId(sessionId: string): string {
  return sessionId.trim();
}

function storageKeyForSession(normalizedSessionId: string): string {
  return `${STORAGE_KEY_PREFIX}.${encodeURIComponent(normalizedSessionId)}`;
}

function documentStorageKeyForSession(normalizedSessionId: string): string {
  return `${DOCUMENT_STORAGE_KEY_PREFIX}.${encodeURIComponent(normalizedSessionId)}`;
}

function detachedDraftBackupKey(normalizedSessionId: string): string {
  return `${DETACHED_DRAFT_BACKUP_KEY_PREFIX}.${encodeURIComponent(normalizedSessionId)}`;
}

function schedulePersist(normalizedSessionId: string, key: string, value: string): void {
  cancelPendingPersist(normalizedSessionId);
  const timer = setTimeout(() => {
    pendingPersistTimers.delete(normalizedSessionId);
    void persistIfCurrent(normalizedSessionId, key, value);
  }, PERSIST_DEBOUNCE_MS);
  pendingPersistTimers.set(normalizedSessionId, timer);
}

function scheduleDocumentPersist(
  normalizedSessionId: string,
  document: ComposerDocument,
): void {
  cancelPendingDocumentPersist(normalizedSessionId);
  const timer = setTimeout(() => {
    pendingDocumentPersistTimers.delete(normalizedSessionId);
    void persistDocumentIfCurrent(normalizedSessionId, document);
  }, PERSIST_DEBOUNCE_MS);
  pendingDocumentPersistTimers.set(normalizedSessionId, timer);
}

function cancelPendingPersist(normalizedSessionId: string): void {
  const timer = pendingPersistTimers.get(normalizedSessionId);
  if (!timer) return;
  clearTimeout(timer);
  pendingPersistTimers.delete(normalizedSessionId);
}

function cancelPendingDocumentPersist(normalizedSessionId: string): void {
  const timer = pendingDocumentPersistTimers.get(normalizedSessionId);
  if (!timer) return;
  clearTimeout(timer);
  pendingDocumentPersistTimers.delete(normalizedSessionId);
}

function cancelAllPendingPersists(): void {
  for (const timer of pendingPersistTimers.values()) clearTimeout(timer);
  pendingPersistTimers.clear();
}

function cancelAllPendingDocumentPersists(): void {
  for (const timer of pendingDocumentPersistTimers.values()) clearTimeout(timer);
  pendingDocumentPersistTimers.clear();
}

async function persistIfCurrent(normalizedSessionId: string, key: string, value: string): Promise<void> {
  await enqueueStorageOperation(normalizedSessionId, async () => {
    if (clearedDrafts.has(normalizedSessionId) || drafts.get(normalizedSessionId) !== value) return;
    if (detachedDraftBackups.has(normalizedSessionId)) {
      const document = documentDrafts.get(normalizedSessionId);
      if (!document || composerDocumentProjectedText(document) !== value) return;
      await AsyncStorage.setItem(detachedDraftBackupKey(normalizedSessionId), serializeDraftDocument(normalizedSessionId, document));
    }
    await AsyncStorage.setItem(key, value);
  });
}

async function persistDocumentIfCurrent(
  normalizedSessionId: string,
  document: ComposerDocument,
): Promise<void> {
  const isCurrent = () => documentDrafts.get(normalizedSessionId) === document
    && (document.nodes.length > 0 || !draftDetachCheckpoints.has(normalizedSessionId));
  await enqueueStorageOperation(normalizedSessionId, () => persistDraftDocument(normalizedSessionId, document, isCurrent));
}

async function persistDraftDocument(id: string, document: ComposerDocument, isCurrent: () => boolean): Promise<void> {
  if (!isCurrent()) return;
  let pending = draftSends.get(id);
  let backup = detachedDraftBackups.has(id);
  if (!pending && !checkedDraftsWithoutRecovery.has(id)) {
    const stored = await readStoredDraftDocument(id);
    if (!isCurrent()) return;
    backup = !!stored?.backup;
    if (backup || stored?.pendingSend?.recovery) pending = stored?.pendingSend;
  }

  const key = backup ? detachedDraftBackupKey(id) : documentStorageKeyForSession(id);
  if (pending || document.nodes.length > 0) {
    await AsyncStorage.setItem(key, serializeDraftDocument(id, document, pending));
    if (pending && document.nodes.length === 0 && isCurrent() && clearedDocumentDrafts.delete(id)) {
      documentDrafts.set(id, document);
      trimMapCache(documentDrafts, pendingDocumentPersistTimers);
    }
  } else {
    await AsyncStorage.removeItem(key);
  }
  if (!pending && isCurrent()) {
    checkedDraftsWithoutRecovery.add(id);
    trimSetCache(checkedDraftsWithoutRecovery);
  }
}

function enqueueStorageOperation(
  normalizedSessionId: string,
  operation: () => Promise<void>,
  propagateError = false,
): Promise<void> {
  const previous = pendingStorageOperations.get(normalizedSessionId) ?? Promise.resolve();
  const result = previous
    .catch(() => undefined)
    .then(operation);
  const next = result.catch(() => undefined);
  pendingStorageOperations.set(normalizedSessionId, next);
  void next.finally(() => {
    if (pendingStorageOperations.get(normalizedSessionId) === next) {
      pendingStorageOperations.delete(normalizedSessionId);
    }
  });
  return propagateError ? result : next;
}

async function drainPendingStorageOperations(normalizedSessionId?: string): Promise<void> {
  const pending = normalizedSessionId
    ? pendingStorageOperations.has(normalizedSessionId)
      ? [pendingStorageOperations.get(normalizedSessionId)!]
      : []
    : [...pendingStorageOperations.values()];
  await Promise.all(pending);
}

export const __testing = {
  documentStorageKeyForSession,
  persistDebounceMs: PERSIST_DEBOUNCE_MS,
  storageKeyForSession,
  storageKeyPrefix: STORAGE_KEY_PREFIX,
};
