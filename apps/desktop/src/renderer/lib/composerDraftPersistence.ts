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

interface StoredComposerDraft {
  v: 1;
  text: JSONContent;
  updatedAt: number;
}

export interface PersistedComposerDraft {
  sessionId: string;
  text: JSONContent;
  updatedAt: number;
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
    return parsed as StoredComposerDraft;
  } catch {
    return null;
  }
}

export function writePersistedComposerDraft(
  ownerScopedKey: string,
  text: JSONContent,
  now = Date.now(),
): boolean {
  const store = storage();
  if (!store) return false;
  const key = storageKeyFor(ownerScopedKey);
  try {
    const value = JSON.stringify({ v: 1, text, updatedAt: now } satisfies StoredComposerDraft);
    if (value.length * 2 > COMPOSER_DRAFT_MAX_BYTES) {
      store.removeItem(key);
      return false;
    }
    store.setItem(key, value);
    return true;
  } catch {
    try {
      store.removeItem(key);
    } catch {
    }
    return false;
  }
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
  const store = storage();
  if (!store) return [];
  const prefix = storageKeyFor(ownerPrefix);
  const live: Array<{ key: string; sessionId: string; draft: StoredComposerDraft }> = [];
  const stale: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (!key?.startsWith(prefix)) continue;
      const sessionId = key.slice(prefix.length);
      const raw = store.getItem(key);
      const draft = raw ? parseStored(raw) : null;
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
  }));
}

export function clearMigratedPersistedComposerDrafts(
  ownerPrefix: string,
  sessionIds: readonly string[],
): void {
  const store = storage();
  if (!store) return;
  for (const sessionId of sessionIds) {
    try {
      store.removeItem(storageKeyFor(`${ownerPrefix}${sessionId}`));
    } catch {
    }
  }
}

export interface PersistedLocalComposerDraftReplay extends StoredComposerDraft {
  clearedAt: number;
  revision: number;
  confirmedRevision?: number;
}

function parseLocalReplay(raw: string, now: number): PersistedLocalComposerDraftReplay | null {
  const draft = parseStored(raw) as PersistedLocalComposerDraftReplay | null;
  return draft && Number.isSafeInteger(draft.revision) && draft.revision > 0 &&
    (draft.confirmedRevision === undefined ||
      (Number.isSafeInteger(draft.confirmedRevision) && draft.confirmedRevision > draft.revision)) &&
    Number.isFinite(draft.clearedAt) && draft.updatedAt >= draft.clearedAt &&
    now - draft.updatedAt <= COMPOSER_DRAFT_TTL_MS ? draft : null;
}

export function readPersistedLocalComposerDraftReplay(key: string): PersistedLocalComposerDraftReplay | null {
  try {
    const raw = storage()?.getItem(LOCAL_REPLAY_STORAGE_PREFIX + key);
    return raw ? parseLocalReplay(raw, Date.now()) : null;
  } catch {
    return null;
  }
}

export function writePersistedLocalComposerDraftReplay(
  ownerPrefix: string,
  key: string,
  replay: PersistedLocalComposerDraftReplay,
): boolean {
  try {
    const store = storage();
    if (!store) return false;
    const raw = JSON.stringify(replay);
    if (raw.length * 2 > COMPOSER_DRAFT_MAX_BYTES + 1024) return false;
    const currentKey = LOCAL_REPLAY_STORAGE_PREFIX + key;
    const previousRaw = store.getItem(currentKey);
    if (previousRaw === raw) return true;
    const now = Date.now();
    const previous = previousRaw ? parseLocalReplay(previousRaw, now) : null;
    if (previous && previous.updatedAt > replay.updatedAt) return false;
    store.setItem(currentKey, raw);
    const prefix = LOCAL_REPLAY_STORAGE_PREFIX + ownerPrefix;
    const entries: Array<{ key: string; updatedAt: number }> = [];
    for (let index = 0; index < store.length; index += 1) {
      const candidate = store.key(index);
      if (!candidate?.startsWith(prefix) || candidate === currentKey) continue;
      const stored = store.getItem(candidate);
      entries.push({ key: candidate, updatedAt: stored ? parseLocalReplay(stored, now)?.updatedAt ?? 0 : 0 });
    }
    entries.sort((left, right) => right.updatedAt - left.updatedAt);
    for (const [index, entry] of entries.entries()) {
      if (!entry.updatedAt || index >= COMPOSER_DRAFT_MAX_ENTRIES - 1) store.removeItem(entry.key);
    }
    return true;
  } catch {
    return false;
  }
}

export function removePersistedLocalComposerDraftReplay(key: string, replay: PersistedLocalComposerDraftReplay): void {
  try {
    const store = storage();
    const storageKey = LOCAL_REPLAY_STORAGE_PREFIX + key;
    if (store?.getItem(storageKey) === JSON.stringify(replay)) store.removeItem(storageKey);
  } catch {
    return;
  }
}

export interface PersistedRemoteComposerDraftPendingClear {
  reason: ComposerDraftClearReason;
  baseRevision?: number;
  clearedAt: number;
}

export interface PersistedRemoteComposerDraftSnapshot {
  v: 1;
  deviceId: string;
  sessionKey: string;
  text: JSONContent | null;
  updatedAt: number;
  revision: number;
  dirtyText?: boolean;
  pendingClear?: PersistedRemoteComposerDraftPendingClear;
  pendingRemovedAttachmentIds?: string[];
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
      revision,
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
): boolean {
  const store = storage();
  if (!store) return false;
  const key = remoteStorageKeyFor(ownerScopedKey);
  try {
    const value = JSON.stringify(snapshot);
    if (value.length * 2 > COMPOSER_DRAFT_MAX_BYTES) {
      store.removeItem(key);
      return false;
    }
    store.setItem(key, value);
    return true;
  } catch {
    try {
      store.removeItem(key);
    } catch {
    }
    return false;
  }
}

export function removePersistedRemoteComposerDraft(ownerScopedKey: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(remoteStorageKeyFor(ownerScopedKey));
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
      if (
        !snapshot ||
        !isPersistableRemoteLocalKey(localKey) ||
        now - snapshot.updatedAt > COMPOSER_DRAFT_TTL_MS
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
