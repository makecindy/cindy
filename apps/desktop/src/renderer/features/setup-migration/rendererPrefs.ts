/**
 * Interface preferences that live in this window's localStorage. Only the shared whitelist
 * (theme, language, notifications, chat preferences…) is read for another computer or
 * written from one; window layout, device pickers and model memories never move.
 */
import { isLocalePreference, LOCALE_STORAGE_KEY } from '../../../shared/locale';
import { writeStoredLocale } from '@/lib/localePreference';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  isPortableRendererPrefKey,
  type SetupMigrationRendererPrefsItem,
} from '../../../shared/setupMigration';

const MAX_VALUE_LENGTH = 32 * 1024;
const USER_PROMPT_KEY_PREFIX = 'userPrompt.value.';

/**
 * The personal prompt is kept per account in this storage, and accounts that once signed in
 * here keep theirs. Only the signed-in account's own prompt moves.
 */
function isMovablePrefKey(key: string, ownerId: string | null): boolean {
  if (!isPortableRendererPrefKey(key)) return false;
  if (!key.startsWith(USER_PROMPT_KEY_PREFIX)) return true;
  return ownerId !== null && key === `${USER_PROMPT_KEY_PREFIX}${ownerId}`;
}

export function readPortableRendererPrefs(
  storage: Storage = window.localStorage,
  ownerId: string | null = getDataOwnerGeneration().dataOwnerId,
): Record<string, string> {
  const prefs: Record<string, string> = {};
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key || !isMovablePrefKey(key, ownerId)) continue;
    const value = storage.getItem(key);
    if (value !== null && value.length <= MAX_VALUE_LENGTH) prefs[key] = value;
  }
  return prefs;
}

/**
 * Writes the selected values this computer has not set itself; a preference already chosen
 * here (before or after the preview) is kept. Returns how many were written.
 */
export async function applyPortableRendererPrefs(
  values: Record<string, string>,
  storage: Storage = window.localStorage,
  ownerId: string | null = getDataOwnerGeneration().dataOwnerId,
): Promise<number> {
  let changed = 0;
  // Commit the asynchronous language import after the other local preferences.
  let language: string | undefined;
  for (const [key, value] of Object.entries(values)) {
    if (!isMovablePrefKey(key, ownerId) || typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) continue;
    if (storage.getItem(key) !== null) continue;
    if (key === LOCALE_STORAGE_KEY) {
      language = value;
      continue;
    }
    storage.setItem(key, value);
    changed += 1;
  }
  if (isLocalePreference(language) && await writeStoredLocale(language, storage, true)) changed += 1;
  return changed;
}

/**
 * Compares the source computer's portable interface preferences against this window's storage:
 * unset keys will be applied; already-set keys are kept (and counted separately when identical).
 */
export function diffPortableRendererPrefs(
  values: Record<string, string>,
  storage: Storage = window.localStorage,
  ownerId: string | null = getDataOwnerGeneration().dataOwnerId,
): { applyCount: number; keptCount: number; sameCount: number } {
  let applyCount = 0;
  let keptCount = 0;
  let sameCount = 0;
  for (const [key, value] of Object.entries(values)) {
    if (!isMovablePrefKey(key, ownerId) || typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) continue;
    const current = storage.getItem(key);
    if (current === null) {
      applyCount += 1;
    } else if (current === value) {
      sameCount += 1;
    } else {
      keptCount += 1;
    }
  }
  return { applyCount, keptCount, sameCount };
}

/** Refines Main's `rendererPrefs` plan item against this window's localStorage before review. */
export function resolveRendererPrefsItem(
  item: SetupMigrationRendererPrefsItem,
  storage: Storage = window.localStorage,
  ownerId: string | null = getDataOwnerGeneration().dataOwnerId,
): SetupMigrationRendererPrefsItem {
  if (item.state !== 'ready') return item;
  const { applyCount, keptCount } = diffPortableRendererPrefs(item.values, storage, ownerId);
  const state = applyCount > 0 ? 'ready' : keptCount > 0 ? 'kept' : 'present';
  return state === item.state ? item : { ...item, state };
}
