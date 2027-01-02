import type { JSONContent } from '@tiptap/core';
import type { ComposerDraftClearReason } from '@cindy/device-link';
import {
  NEW_MAKER_DRAFT_KEY,
  parseRemoteNewMakerDraftKey,
} from '@/features/cc-agent/newMakerDraftKeys';

const STORAGE_PREFIX = 'cindy.composerDraft.v1:';
const REMOTE_STORAGE_PREFIX = 'cindy.remoteComposerDraft.v1:';
const LOCAL_REPLAY_STORAGE_PREFIX = 'cindy.localComposerDraftReplay.v1:';
export const COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS = 400;
export const COMPOSER_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const COMPOSER_DRAFT_MAX_ENTRIES = 200;
export const COMPOSER_DRAFT_MAX_BYTES = 512 * 1024;
const CLEARED_MARKER = JSON.stringify({ v: 1, cleared: true });

export interface PersistedLocalComposerDraftPendingClear {
  reason: ComposerDraftClearReason;
  clearedAt: number;
  gestureAt?: number;
}

export interface PersistedSupersededRemoteSnapshot {
  fingerprint: string;
  deviceId: string;
  revision: number;
  updatedAt: number;
}

export interface PersistedLocalClearBaseline {
  revision?: number;
  clearedAt?: number;
  requestedAt?: number;
}

interface StoredComposerDraft {
  missingHostHandler?: boolean;
  localClearBaseline?: PersistedLocalClearBaseline;
  pendingClear?: PersistedLocalComposerDraftPendingClear;
  supersededSnapshot?: PersistedSupersededRemoteSnapshot;
  v: 1;
  text: JSONContent;
  updatedAt: number;
  gestureAt?: number;
}

export interface PersistedComposerDraft {
  sessionId: string;
  text: JSONContent;
  updatedAt: number;
  gestureAt?: number;
  localClearBaseline?: PersistedLocalClearBaseline;
  pendingClear?: PersistedLocalComposerDraftPendingClear;
  supersededSnapshot?: PersistedSupersededRemoteSnapshot;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function isPersistableComposerDraftSessionId(sessionId: string): boolean {
  if (sessionId === NEW_MAKER_DRAFT_KEY) return true;
  return sessionId.length > 0 && !sessionId.includes(':') && !sessionId.startsWith('__');
}

function storageKeyFor(ownerScopedKey: string): string {
  return `${STORAGE_PREFIX}${ownerScopedKey}`;
}

function parseStoredPendingClear(
  rawClear: unknown,
): PersistedLocalComposerDraftPendingClear | undefined {
  if (!rawClear || typeof rawClear !== 'object') return undefined;
  const candidate = rawClear as Partial<PersistedLocalComposerDraftPendingClear>;
  if (typeof candidate.clearedAt !== 'number' || !Number.isFinite(candidate.clearedAt)) {
    return undefined;
  }
  return {
    reason:
      candidate.reason === 'sent' || candidate.reason === 'deleted' || candidate.reason === 'manual'
        ? candidate.reason
        : 'manual',
    clearedAt: candidate.clearedAt,
    ...(typeof candidate.gestureAt === 'number' && Number.isFinite(candidate.gestureAt)
      ? { gestureAt: candidate.gestureAt }
      : {}),
  };
}

function parseStoredSupersededSnapshot(
  rawSnapshot: unknown,
): PersistedSupersededRemoteSnapshot | undefined {
  if (!rawSnapshot || typeof rawSnapshot !== 'object') return undefined;
  const candidate = rawSnapshot as Partial<PersistedSupersededRemoteSnapshot>;
  if (
    typeof candidate.fingerprint !== 'string' ||
    !candidate.fingerprint ||
    typeof candidate.deviceId !== 'string' ||
    !candidate.deviceId ||
    typeof candidate.revision !== 'number' ||
    !Number.isFinite(candidate.revision) ||
    candidate.revision < 0 ||
    typeof candidate.updatedAt !== 'number' ||
    !Number.isFinite(candidate.updatedAt)
  ) {
    return undefined;
  }
  return {
    fingerprint: candidate.fingerprint,
    deviceId: candidate.deviceId,
    revision: Math.floor(candidate.revision),
    updatedAt: candidate.updatedAt,
  };
}

function parseStoredLocalClearBaseline(
  rawBaseline: unknown,
): PersistedLocalClearBaseline | undefined {
  if (!rawBaseline || typeof rawBaseline !== 'object') return undefined;
  const candidate = rawBaseline as Partial<PersistedLocalClearBaseline>;
  const hasObserved =
    typeof candidate.revision === 'number' &&
    Number.isSafeInteger(candidate.revision) &&
    candidate.revision > 0 &&
    typeof candidate.clearedAt === 'number' &&
    Number.isSafeInteger(candidate.clearedAt) &&
    candidate.clearedAt >= 0;
  const hasRequestedAt =
    typeof candidate.requestedAt === 'number' &&
    Number.isSafeInteger(candidate.requestedAt) &&
    candidate.requestedAt >= 0;
  if (!hasObserved && !hasRequestedAt) return undefined;
  return {
    ...(hasObserved ? { revision: candidate.revision, clearedAt: candidate.clearedAt } : {}),
    ...(hasRequestedAt ? { requestedAt: candidate.requestedAt } : {}),
  };
}

function parseStored(raw: string): StoredComposerDraft | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredComposerDraft> | null;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.updatedAt !== 'number' ||
      !Number.isFinite(parsed.updatedAt) ||
      !parsed.text ||
      typeof parsed.text !== 'object' ||
      parsed.text.type !== 'doc'
    ) {
      return null;
    }
    const localClearBaseline = parseStoredLocalClearBaseline(parsed.localClearBaseline);
    const pendingClear = parseStoredPendingClear(parsed.pendingClear);
    const supersededSnapshot = parseStoredSupersededSnapshot(parsed.supersededSnapshot);
    return {
      v: 1,
      text: parsed.text,
      updatedAt: parsed.updatedAt,
      ...(typeof parsed.gestureAt === 'number' && Number.isFinite(parsed.gestureAt)
        ? { gestureAt: parsed.gestureAt }
        : {}),
      ...(localClearBaseline ? { localClearBaseline } : {}),
      ...(parsed.missingHostHandler === true ? { missingHostHandler: true } : {}),
      ...(pendingClear ? { pendingClear } : {}),
      ...(supersededSnapshot ? { supersededSnapshot } : {}),
    };
  } catch {
    return null;
  }
}

function isStoredDraftReplacementAllowed(
  previous: StoredComposerDraft | null,
  nextUpdatedAt: number,
  futureReplacementGuard?: {
    wallNow: number;
    expected: ReadonlyArray<{ text: JSONContent; updatedAt: number }>;
  },
): boolean {
  if (!previous) return true;
  if (previous.updatedAt > nextUpdatedAt) return false;
  if (futureReplacementGuard && previous.updatedAt > futureReplacementGuard.wallNow) {
    const previousTextKey = JSON.stringify(previous.text);
    return futureReplacementGuard.expected.some(
      (entry) => entry.updatedAt === previous.updatedAt && JSON.stringify(entry.text) === previousTextKey,
    );
  }
  return true;
}

export function writePersistedComposerDraft(
  ownerScopedKey: string,
  text: JSONContent,
  now = Date.now(),
  preserveExistingOnFailure = false,
  replacementGuard?: {
    wallNow?: number;
    expected?: ReadonlyArray<{ text: JSONContent; updatedAt: number }>;
    gestureAt?: number;
    supersededSnapshot?: PersistedSupersededRemoteSnapshot;
    onBlocked?: () => void;
  },
): boolean {
  const store = storage();
  if (!store) return false;
  const key = storageKeyFor(ownerScopedKey);
  let replacementAllowed = !replacementGuard;
  try {
    const value = JSON.stringify({
      v: 1,
      text,
      updatedAt: now,
      ...(replacementGuard?.gestureAt !== undefined && replacementGuard.gestureAt !== now
        ? { gestureAt: replacementGuard.gestureAt }
        : {}),
      ...(replacementGuard?.supersededSnapshot
        ? { supersededSnapshot: replacementGuard.supersededSnapshot }
        : {}),
    } satisfies StoredComposerDraft);
    if (replacementGuard) {
      const previousRaw = store.getItem(key);
      if (previousRaw === value) return true;
      const previous = previousRaw ? parseStored(previousRaw) : null;
      const futureGuard =
        replacementGuard.wallNow !== undefined
          ? { wallNow: replacementGuard.wallNow, expected: replacementGuard.expected ?? [] }
          : undefined;
      if (!isStoredDraftReplacementAllowed(previous, now, futureGuard)) {
        replacementGuard.onBlocked?.();
        return false;
      }
      replacementAllowed = true;
    }
    if (value.length * 2 <= COMPOSER_DRAFT_MAX_BYTES) {
      store.setItem(key, value);
      return true;
    }
  } catch {
  }
  try {
    if (!preserveExistingOnFailure && replacementAllowed) store.removeItem(key);
  } catch {
  }
  return false;
}

export function readPersistedComposerDraftChange(
  storageKey: string,
  newValue: string | null,
  oldValue: string | null,
  ownerPrefix: string,
): { sessionId: string; text: JSONContent | null } | null {
  const prefix = storageKeyFor(ownerPrefix);
  if (!storageKey.startsWith(prefix)) return null;
  const sessionId = storageKey.slice(prefix.length);
  if (!isPersistableComposerDraftSessionId(sessionId)) return null;
  try {
    if (storage()?.getItem(storageKey) !== newValue) return null;
  } catch {
    return null;
  }
  if (newValue === null && oldValue !== CLEARED_MARKER) return null;
  return { sessionId, text: newValue ? parseStored(newValue)?.text ?? null : null };
}

export function removePersistedComposerDraft(ownerScopedKey: string): void {
  const store = storage();
  if (!store) return;
  const key = storageKeyFor(ownerScopedKey);
  try {
    store.setItem(key, CLEARED_MARKER);
  } catch {
  }
  try {
    store.removeItem(key);
  } catch {
  }
}

export function readPersistedComposerDrafts(
  ownerPrefix: string,
  now = Date.now(),
): PersistedComposerDraft[] {
  return readStoredDrafts(ownerPrefix, STORAGE_PREFIX, now);
}

export function readMissingHostDrafts(ownerPrefix: string): PersistedComposerDraft[] {
  return readStoredDrafts(ownerPrefix, LOCAL_REPLAY_STORAGE_PREFIX, Date.now());
}

function readStoredDrafts(ownerPrefix: string, storagePrefix: string, now: number): PersistedComposerDraft[] {
  const store = storage();
  if (!store) return [];
  const prefix = storagePrefix + ownerPrefix;
  const live: Array<{ key: string; sessionId: string; draft: StoredComposerDraft }> = [];
  const stale: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (!key?.startsWith(prefix)) continue;
      const sessionId = key.slice(prefix.length);
      const raw = store.getItem(key);
      const draft = raw ? parseStored(raw) : null;
      if (storagePrefix === LOCAL_REPLAY_STORAGE_PREFIX && draft?.missingHostHandler !== true) continue;
      if (
        !draft ||
        !isPersistableComposerDraftSessionId(sessionId) ||
        now - draft.updatedAt > COMPOSER_DRAFT_TTL_MS
      ) {
        stale.push(key);
        continue;
      }
      live.push({ key, sessionId, draft });
    }
  } catch {
    return [];
  }
  live.sort((left, right) => right.draft.updatedAt - left.draft.updatedAt);
  for (const extra of live.splice(COMPOSER_DRAFT_MAX_ENTRIES)) stale.push(extra.key);
  for (const key of stale) {
    try {
      store.removeItem(key);
    } catch {
    }
  }
  return live.map(({ sessionId, draft }) => ({
    sessionId,
    text: draft.text,
    updatedAt: draft.updatedAt,
    ...(draft.gestureAt !== undefined ? { gestureAt: draft.gestureAt } : {}),
    ...(draft.localClearBaseline ? { localClearBaseline: draft.localClearBaseline } : {}),
    ...(draft.pendingClear ? { pendingClear: draft.pendingClear } : {}),
    ...(draft.supersededSnapshot ? { supersededSnapshot: draft.supersededSnapshot } : {}),
  }));
}

export function clearMigratedComposerDraft(
  ownerScopedKey: string,
  through: number,
  importedText?: JSONContent,
  exactUpdatedAt = false,
  byGestureAt = false,
): void {
  const store = storage();
  if (!store) return;
  try {
    const key = storageKeyFor(ownerScopedKey);
    const raw = store.getItem(key);
    const draft = raw && parseStored(raw);
    const draftTime = draft ? (byGestureAt ? (draft.gestureAt ?? draft.updatedAt) : draft.updatedAt) : undefined;
    if (!draft || draftTime === undefined || (exactUpdatedAt ? draft.updatedAt !== through : draftTime > through)) return;
    if (importedText && draft.updatedAt === through && JSON.stringify(draft.text) !== JSON.stringify(importedText)) return;
    store.removeItem(key);
  } catch {
  }
}

export function writePersistedLocalComposerDraftReplay(
  ownerPrefix: string,
  key: string,
  replay: StoredComposerDraft,
  replacementGuard?: {
    wallNow?: number;
    expected?: ReadonlyArray<{ text: JSONContent; updatedAt: number }>;
    onBlocked?: () => void;
  },
): boolean {
  if (!key.startsWith(ownerPrefix)) return false;
  try {
    const store = storage();
    if (!store) return false;
    const raw = JSON.stringify(replay);
    if (raw.length * 2 > COMPOSER_DRAFT_MAX_BYTES + 1024) return false;
    const currentKey = LOCAL_REPLAY_STORAGE_PREFIX + key;
    const previousRaw = store.getItem(currentKey);
    if (previousRaw === raw) return true;
    const previous = previousRaw ? parseStored(previousRaw) : null;
    const futureGuard =
      replacementGuard?.wallNow !== undefined
        ? { wallNow: replacementGuard.wallNow, expected: replacementGuard.expected ?? [] }
        : undefined;
    if (!isStoredDraftReplacementAllowed(previous, replay.updatedAt, futureGuard)) {
      replacementGuard?.onBlocked?.();
      return false;
    }
    store.setItem(currentKey, raw);
    return true;
  } catch {
    return false;
  }
}

function mergePersistedLocalClearBaseline(
  existing: PersistedLocalClearBaseline | undefined,
  incoming: PersistedLocalClearBaseline | undefined,
): PersistedLocalClearBaseline | undefined {
  if (!incoming) return existing;
  if (!existing) return incoming;
  if (existing.revision !== undefined) {
    if (incoming.revision === undefined || incoming.revision < existing.revision) return existing;
    if (incoming.revision === existing.revision) {
      if (
        existing.clearedAt !== undefined &&
        incoming.clearedAt !== undefined &&
        incoming.clearedAt < existing.clearedAt
      ) {
        return existing;
      }
      if (
        existing.clearedAt === incoming.clearedAt &&
        ((existing.requestedAt === undefined && incoming.requestedAt !== undefined) ||
          (existing.requestedAt !== undefined &&
            incoming.requestedAt !== undefined &&
            incoming.requestedAt < existing.requestedAt))
      ) {
        return existing;
      }
    }
    return incoming;
  }
  if (incoming.revision !== undefined) return incoming;
  if (
    existing.requestedAt !== undefined &&
    (incoming.requestedAt === undefined || incoming.requestedAt < existing.requestedAt)
  ) {
    return existing;
  }
  return incoming;
}

export function updateMissingHostDraft(
  key: string,
  text?: JSONContent | null,
  through?: number,
  byGestureAt = false,
  options?: {
    localClearBaseline?: PersistedLocalClearBaseline;
    preserveLocalClearRequestedAt?: number;
    requiredLocalClearRequestedAt?: number;
  },
): { updatedAt: number; gestureAt?: number; localClearBaseline?: PersistedLocalClearBaseline } | undefined {
  try {
    const store = storage();
    const storageKey = LOCAL_REPLAY_STORAGE_PREFIX + key;
    const raw = store?.getItem(storageKey);
    const staged = raw && parseStored(raw);
    if (!store || !staged) return undefined;
    if (text === undefined) {
      const stagedTime = byGestureAt
        ? (staged.gestureAt ??
            (staged.pendingClear && staged.updatedAt <= staged.pendingClear.clearedAt
              ? (staged.pendingClear.gestureAt ?? staged.pendingClear.clearedAt)
              : staged.updatedAt))
        : staged.updatedAt;
      if (
        staged.missingHostHandler &&
        (through === undefined || stagedTime <= through) &&
        (options?.preserveLocalClearRequestedAt === undefined ||
          staged.localClearBaseline?.requestedAt !== options.preserveLocalClearRequestedAt)
      ) {
        store.removeItem(storageKey);
      }
      return undefined;
    }
    if (
      options?.requiredLocalClearRequestedAt !== undefined &&
      staged.localClearBaseline?.requestedAt !== options.requiredLocalClearRequestedAt
    ) {
      return undefined;
    }
    if (JSON.stringify(staged.text) === JSON.stringify(text)) {
      const localClearBaseline = mergePersistedLocalClearBaseline(
        staged.localClearBaseline,
        options?.localClearBaseline,
      );
      const next: StoredComposerDraft = {
        ...staged,
        missingHostHandler: true,
        ...(localClearBaseline ? { localClearBaseline } : {}),
      };
      store.setItem(storageKey, JSON.stringify(next));
      return {
        updatedAt: staged.updatedAt,
        ...(staged.gestureAt !== undefined ? { gestureAt: staged.gestureAt } : {}),
        ...(localClearBaseline ? { localClearBaseline } : {}),
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function captureLocalComposerDraftStaging(
  key: string, text: JSONContent | null, remoteWriteAt?: number, exactUpdatedAt = false,
): (() => void) | undefined {
  try {
    const store = storage();
    const storageKey = LOCAL_REPLAY_STORAGE_PREFIX + key;
    const raw = store?.getItem(storageKey);
    const staged = raw && parseStored(raw);
    if (!store || !staged) return;
    if (
      remoteWriteAt !== undefined &&
      (!staged.missingHostHandler || (exactUpdatedAt ? staged.updatedAt !== remoteWriteAt : staged.updatedAt > remoteWriteAt))
    ) return;
    if (JSON.stringify(staged.text) !== JSON.stringify(text ?? { type: 'doc', content: [] })) return;
    return () => {
      try {
        if (store.getItem(storageKey) === raw) store.removeItem(storageKey);
      } catch {
      }
    };
  } catch {
    return;
  }
}

export interface PersistedRemoteComposerDraftPendingClear {
  reason: ComposerDraftClearReason;
  baseRevision?: number;
  clearedAt: number;
  gestureAt?: number;
}

export interface PersistedRemoteComposerDraftSnapshot {
  v: 1;
  deviceId: string;
  sessionKey: string;
  text: JSONContent | null;
  updatedAt: number;
  textUpdatedAt?: number;
  gestureAt?: number;
  revision: number;
  textBaseRevision?: number;
  dirtyText?: boolean;
  pendingClear?: PersistedRemoteComposerDraftPendingClear;
  pendingRemovedAttachmentIds?: string[];
}

export function captureRemoteSnapshotVersion(
  snapshot: PersistedRemoteComposerDraftSnapshot,
): PersistedSupersededRemoteSnapshot {
  const clear = snapshot.pendingClear;
  const value = JSON.stringify([
    snapshot.sessionKey, snapshot.updatedAt, snapshot.textUpdatedAt, snapshot.gestureAt, snapshot.textBaseRevision, snapshot.dirtyText === true,
    snapshot.text, clear?.reason, clear?.baseRevision, clear?.clearedAt, clear?.gestureAt,
    snapshot.pendingRemovedAttachmentIds ?? [],
  ]);
  let first = 0x811c9dc5;
  let second = 5381;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second, 33) ^ code;
  }
  return {
    deviceId: snapshot.deviceId,
    revision: snapshot.revision,
    updatedAt: Math.max(snapshot.updatedAt, clear?.clearedAt ?? 0),
    fingerprint: `${value.length}:${first >>> 0}:${second >>> 0}`,
  };
}

export function matchesRemoteSnapshotVersion(
  snapshot: PersistedRemoteComposerDraftSnapshot,
  version: PersistedSupersededRemoteSnapshot,
): boolean {
  return snapshot.deviceId === version.deviceId &&
    snapshot.revision === version.revision &&
    Math.max(snapshot.updatedAt, snapshot.pendingClear?.clearedAt ?? 0) === version.updatedAt &&
    captureRemoteSnapshotVersion(snapshot).fingerprint === version.fingerprint;
}

export interface PersistedRemoteComposerDraftEntry {
  localKey: string;
  snapshot: PersistedRemoteComposerDraftSnapshot;
}

function remoteStorageKeyFor(ownerScopedKey: string): string {
  return `${REMOTE_STORAGE_PREFIX}${ownerScopedKey}`;
}

function isPersistableRemoteLocalKey(localKey: string): boolean {
  if (parseRemoteNewMakerDraftKey(localKey)) return true;
  return isPersistableComposerDraftSessionId(localKey);
}

function parseStoredRemoteSnapshot(raw: string): PersistedRemoteComposerDraftSnapshot | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedRemoteComposerDraftSnapshot> | null;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.deviceId !== 'string' ||
      !parsed.deviceId ||
      typeof parsed.sessionKey !== 'string' ||
      !parsed.sessionKey ||
      typeof parsed.updatedAt !== 'number' ||
      !Number.isFinite(parsed.updatedAt)
    ) {
      return null;
    }
    const text =
      parsed.text && typeof parsed.text === 'object' && parsed.text.type === 'doc'
        ? parsed.text
        : null;
    const revision =
      typeof parsed.revision === 'number' && Number.isFinite(parsed.revision) && parsed.revision >= 0
        ? Math.floor(parsed.revision)
        : 0;
    const textBaseRevision =
      typeof parsed.textBaseRevision === 'number' &&
      Number.isFinite(parsed.textBaseRevision) &&
      parsed.textBaseRevision >= 0
        ? Math.floor(parsed.textBaseRevision)
        : undefined;
    const rawClear = parsed.pendingClear;
    const pendingClear: PersistedRemoteComposerDraftPendingClear | undefined =
      rawClear &&
      typeof rawClear === 'object' &&
      typeof rawClear.clearedAt === 'number' &&
      Number.isFinite(rawClear.clearedAt)
        ? {
            reason:
              rawClear.reason === 'sent' || rawClear.reason === 'deleted' || rawClear.reason === 'manual'
                ? rawClear.reason
                : 'manual',
            ...(typeof rawClear.baseRevision === 'number' && Number.isFinite(rawClear.baseRevision)
              ? { baseRevision: Math.floor(rawClear.baseRevision) }
              : {}),
            clearedAt: rawClear.clearedAt,
            ...(typeof rawClear.gestureAt === 'number' && Number.isFinite(rawClear.gestureAt)
              ? { gestureAt: rawClear.gestureAt }
              : {}),
          }
        : undefined;
    const pendingRemovedAttachmentIds = Array.isArray(parsed.pendingRemovedAttachmentIds)
      ? [
          ...new Set(
            parsed.pendingRemovedAttachmentIds.filter(
              (item): item is string => typeof item === 'string' && item.length > 0,
            ),
          ),
        ]
      : undefined;
    return {
      v: 1,
      deviceId: parsed.deviceId,
      sessionKey: parsed.sessionKey,
      text,
      updatedAt: parsed.updatedAt,
      ...(typeof parsed.textUpdatedAt === 'number' && Number.isFinite(parsed.textUpdatedAt)
        ? { textUpdatedAt: parsed.textUpdatedAt }
        : {}),
      ...(typeof parsed.gestureAt === 'number' && Number.isFinite(parsed.gestureAt)
        ? { gestureAt: parsed.gestureAt }
        : {}),
      revision,
      ...(textBaseRevision !== undefined ? { textBaseRevision } : {}),
      ...(parsed.dirtyText === true ? { dirtyText: true } : {}),
      ...(pendingClear ? { pendingClear } : {}),
      ...(pendingRemovedAttachmentIds && pendingRemovedAttachmentIds.length > 0
        ? { pendingRemovedAttachmentIds }
        : {}),
    };
  } catch {
    return null;
  }
}

export function writePersistedRemoteComposerDraft(
  ownerScopedKey: string,
  snapshot: PersistedRemoteComposerDraftSnapshot,
  preserveExistingOnFailure = false,
  guard?:
    | { revision: number; localUpdatedAt: number; localEffectiveAt?: number; expectedText?: JSONContent | null }
    | { replaceSnapshot: PersistedSupersededRemoteSnapshot },
): boolean {
  const store = storage();
  if (!store) return false;
  const key = remoteStorageKeyFor(ownerScopedKey);
  const confirmation = guard && 'revision' in guard ? guard : undefined;
  const clearsText = Boolean((snapshot.dirtyText || snapshot.pendingClear) && snapshot.text === null);
  let previousRaw: string | null = null;
  let previous: PersistedRemoteComposerDraftSnapshot | null = null;
  let nextValue: string | undefined;
  try {
    if (clearsText || guard) {
      previousRaw = store.getItem(key);
      const current = previousRaw ? parseStoredRemoteSnapshot(previousRaw) : null;
      const sameTarget = current?.deviceId === snapshot.deviceId && current.sessionKey === snapshot.sessionKey;
      if (guard && 'replaceSnapshot' in guard && (
        !sameTarget || current.revision !== snapshot.revision ||
        !matchesRemoteSnapshotVersion(current, guard.replaceSnapshot)
      )) return false;
      if (sameTarget) {
        if (confirmation) {
          const currentRemovedAttachmentIds = [...(current.pendingRemovedAttachmentIds ?? [])].sort();
          const nextRemovedAttachmentIds = [...(snapshot.pendingRemovedAttachmentIds ?? [])].sort();
          const sameSnapshotIntent =
            JSON.stringify(current.text ?? null) === JSON.stringify(snapshot.text ?? null) &&
            (current.gestureAt ?? current.textUpdatedAt ?? current.updatedAt) ===
              (snapshot.gestureAt ?? snapshot.textUpdatedAt ?? snapshot.updatedAt) &&
            current.pendingClear?.reason === snapshot.pendingClear?.reason &&
            current.pendingClear?.baseRevision === snapshot.pendingClear?.baseRevision &&
            current.pendingClear?.clearedAt === snapshot.pendingClear?.clearedAt &&
            (current.pendingClear?.gestureAt ?? current.pendingClear?.clearedAt) ===
              (snapshot.pendingClear?.gestureAt ?? snapshot.pendingClear?.clearedAt) &&
            currentRemovedAttachmentIds.length === nextRemovedAttachmentIds.length &&
            currentRemovedAttachmentIds.every((id, index) => id === nextRemovedAttachmentIds[index]);
          const confirmedEffectiveAt = confirmation.localEffectiveAt ?? confirmation.localUpdatedAt;
          const currentDirtyEffectiveAt = current.gestureAt ?? current.textUpdatedAt ?? current.updatedAt;
          const currentDirtyNewer = Boolean(
            current.dirtyText &&
            (current.updatedAt > confirmation.localUpdatedAt ||
              (current.updatedAt === confirmation.localUpdatedAt &&
                (currentDirtyEffectiveAt > confirmedEffectiveAt ||
                  (currentDirtyEffectiveAt === confirmedEffectiveAt &&
                    confirmation.expectedText !== undefined &&
                    JSON.stringify(current.text ?? null) !== JSON.stringify(confirmation.expectedText ?? null)))) ||
              (currentDirtyEffectiveAt < current.updatedAt &&
                confirmedEffectiveAt < confirmation.localUpdatedAt &&
                currentDirtyEffectiveAt > confirmedEffectiveAt)),
          );
          const currentClearEffectiveAt = current.pendingClear
            ? (current.pendingClear.gestureAt ?? current.pendingClear.clearedAt)
            : undefined;
          const currentClearNewer = Boolean(
            current.pendingClear &&
            (current.pendingClear.clearedAt > confirmation.localUpdatedAt ||
              (current.pendingClear.clearedAt === confirmation.localUpdatedAt &&
                currentClearEffectiveAt! > confirmedEffectiveAt) ||
              (currentClearEffectiveAt! < current.pendingClear.clearedAt &&
                confirmedEffectiveAt < confirmation.localUpdatedAt &&
                currentClearEffectiveAt! > confirmedEffectiveAt)),
          );
          if (
            current.revision > confirmation.revision ||
            (currentDirtyNewer && !sameSnapshotIntent) ||
            (currentClearNewer && !sameSnapshotIntent)
          ) {
            return false;
          }
        }
        previous = current;
      }
    }
    const value = JSON.stringify(snapshot);
    if (value.length * 2 <= COMPOSER_DRAFT_MAX_BYTES) {
      nextValue = value;
      store.setItem(key, value);
      return true;
    }
  } catch {
  }
  try {
    if (!clearsText && !confirmation) {
      if (!preserveExistingOnFailure) store.removeItem(key);
      return false;
    }
    if (previous && ((clearsText && previous.text) || (confirmation && previous.dirtyText)) &&
        store.getItem(key) === previousRaw) {
      store.removeItem(key);
      if (nextValue !== undefined && store.getItem(key) === null) {
        store.setItem(key, nextValue);
        return true;
      }
    }
  } catch {
  }
  return false;
}

export function isRemoteComposerDraftPersisted(
  ownerScopedKey: string,
  deviceId: string,
  expected: {
    text?: JSONContent | null;
    dirtyText?: { updatedAt: number };
    pendingClear?: PersistedRemoteComposerDraftPendingClear;
    pendingRemovedAttachmentIds?: readonly string[];
  },
): boolean {
  try {
    const raw = storage()?.getItem(remoteStorageKeyFor(ownerScopedKey));
    const snapshot = raw ? parseStoredRemoteSnapshot(raw) : null;
    if (!snapshot || snapshot.deviceId !== deviceId) return false;
    if (expected.text !== undefined && JSON.stringify(snapshot.text ?? null) !== JSON.stringify(expected.text ?? null)) {
      return false;
    }
    if (expected.dirtyText && (!snapshot.dirtyText || snapshot.updatedAt < expected.dirtyText.updatedAt)) {
      return false;
    }
    if (expected.pendingClear) {
      const saved = snapshot.pendingClear;
      if (!saved || saved.clearedAt !== expected.pendingClear.clearedAt
        || saved.reason !== expected.pendingClear.reason
        || saved.baseRevision !== expected.pendingClear.baseRevision) {
        return false;
      }
    }
    if (expected.pendingRemovedAttachmentIds?.length) {
      const savedIds = new Set(snapshot.pendingRemovedAttachmentIds ?? []);
      if (!expected.pendingRemovedAttachmentIds.every((id) => savedIds.has(id))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function removePersistedRemoteComposerDraft(
  ownerScopedKey: string,
  clear?: {
    deviceId: string;
    sessionKey: string;
    revision: number;
    clearedAt?: number;
    clearedRemovedIds?: readonly string[];
    clearedRemovedAt?: number;
    exactSnapshot?: PersistedRemoteComposerDraftSnapshot;
  },
): void {
  const store = storage();
  if (!store) return;
  const key = remoteStorageKeyFor(ownerScopedKey);
  try {
    if (clear) {
      const raw = store.getItem(key);
      const current = raw && parseStoredRemoteSnapshot(raw);
      if (!current || current.deviceId !== clear.deviceId || current.sessionKey !== clear.sessionKey ||
          current.revision > clear.revision) return;
      if (clear.exactSnapshot && JSON.stringify(current) !== JSON.stringify(clear.exactSnapshot)) return;
      if (clear.clearedAt !== undefined) {
        const textUpdatedAt = current.gestureAt ?? current.textUpdatedAt ?? current.updatedAt;
        if (current.dirtyText && textUpdatedAt > clear.clearedAt) return;
        const clearedIds =
          clear.clearedRemovedIds?.length &&
          clear.clearedRemovedAt !== undefined &&
          current.updatedAt <= clear.clearedRemovedAt
            ? new Set(clear.clearedRemovedIds)
            : undefined;
        const remainingRemovedIds = current.pendingRemovedAttachmentIds?.filter((id) => !clearedIds?.has(id));
        const hasNewerRemoved = Boolean(
          remainingRemovedIds?.length && (current.gestureAt ?? current.updatedAt) > clear.clearedAt,
        );
        const hasNewerClear = Boolean(
          current.pendingClear && (current.pendingClear.gestureAt ?? current.pendingClear.clearedAt) > clear.clearedAt,
        );
        if (hasNewerRemoved || hasNewerClear) {
          const removedChanged = remainingRemovedIds?.length !== current.pendingRemovedAttachmentIds?.length;
          if (((!current.dirtyText && current.text) || removedChanged) && store.getItem(key) === raw) {
            const next: PersistedRemoteComposerDraftSnapshot = {
              ...current,
              ...(!current.dirtyText && current.text ? { text: null } : {}),
            };
            if (!next.dirtyText && next.text === null) {
              delete next.textUpdatedAt;
              if (!next.pendingClear) delete next.textBaseRevision;
            }
            if (remainingRemovedIds?.length) next.pendingRemovedAttachmentIds = remainingRemovedIds;
            else delete next.pendingRemovedAttachmentIds;
            store.setItem(key, JSON.stringify(next));
          }
          return;
        }
      }
    }
    store.removeItem(key);
  } catch {
  }
}

export function readPersistedRemoteComposerDrafts(
  ownerPrefix: string,
  now = Date.now(),
): PersistedRemoteComposerDraftEntry[] {
  const store = storage();
  if (!store) return [];
  const prefix = remoteStorageKeyFor(ownerPrefix);
  const live: Array<{ key: string; localKey: string; snapshot: PersistedRemoteComposerDraftSnapshot }> =
    [];
  const stale: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (!key?.startsWith(prefix)) continue;
      const localKey = key.slice(prefix.length);
      const raw = store.getItem(key);
      const snapshot = raw ? parseStoredRemoteSnapshot(raw) : null;
      const confirmedEmpty = snapshot !== null && snapshot.text === null && !snapshot.dirtyText &&
        !snapshot.pendingClear && !snapshot.pendingRemovedAttachmentIds?.length;
      if (
        !snapshot ||
        !isPersistableRemoteLocalKey(localKey) ||
        now - snapshot.updatedAt > COMPOSER_DRAFT_TTL_MS ||
        confirmedEmpty
      ) {
        stale.push(key);
        continue;
      }
      live.push({ key, localKey, snapshot });
    }
  } catch {
    return [];
  }
  live.sort((left, right) => right.snapshot.updatedAt - left.snapshot.updatedAt);
  for (const extra of live.splice(COMPOSER_DRAFT_MAX_ENTRIES)) stale.push(extra.key);
  for (const key of stale) {
    try {
      store.removeItem(key);
    } catch {
    }
  }
  return live.map(({ localKey, snapshot }) => ({ localKey, snapshot }));
}
