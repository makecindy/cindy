import type { JSONContent } from '@tiptap/core';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';

const STORAGE_PREFIX = 'cindy.composerDraft.v1:';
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
