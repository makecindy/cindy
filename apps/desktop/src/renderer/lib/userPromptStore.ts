import { USER_PROMPT_MAX_LENGTH } from './userPrompt.constants';

const STORAGE_KEY_PREFIX = 'userPrompt.value';
const LEGACY_STORAGE_KEY = STORAGE_KEY_PREFIX;
let activeOwnerId: string | null = null;
let ownerGeneration = 0;

function storageKey(): string {
  return `${STORAGE_KEY_PREFIX}.${activeOwnerId ?? 'signed-out'}`;
}

function migrateLegacyPrompt(ownerId: string): void {
  try {
    const scopedKey = `${STORAGE_KEY_PREFIX}.${ownerId}`;
    if (localStorage.getItem(scopedKey) !== null) return;
    const legacyValue = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacyValue === null) return;
    localStorage.setItem(scopedKey, legacyValue);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
  }
}

export function setUserPromptOwner(ownerId: string | null): void {
  if (activeOwnerId === ownerId) return;
  activeOwnerId = ownerId;
  ownerGeneration += 1;
  if (ownerId) migrateLegacyPrompt(ownerId);
  const value = getUserPrompt();
  subscribers.forEach((cb) => cb(value));
}

type Subscriber = (value: string) => void;
const subscribers = new Set<Subscriber>();

export function readUserPrompt(): string {
  return localStorage.getItem(storageKey()) ?? '';
}

export function getUserPrompt(): string {
  try {
    return readUserPrompt();
  } catch {
    return '';
  }
}

export async function setUserPrompt(next: string, expected: string, isCurrent: () => boolean): Promise<'saved' | 'conflict'> {
  if (next.length > USER_PROMPT_MAX_LENGTH) throw new Error('USER_PROMPT_TOO_LONG');
  const key = storageKey();
  const generation = ownerGeneration;
  if (!navigator.locks) throw new Error('USER_PROMPT_LOCK_UNAVAILABLE');
  return navigator.locks.request(key, () => {
    if (generation !== ownerGeneration || !isCurrent()) throw new Error('USER_PROMPT_REQUEST_EXPIRED');
    if ((localStorage.getItem(key) ?? '') !== expected) return 'conflict' as const;
    localStorage.setItem(key, next);
    if (localStorage.getItem(key) !== next) throw new Error('USER_PROMPT_NOT_SAVED');
    subscribers.forEach((cb) => cb(next));
    return 'saved' as const;
  });
}

export function subscribeUserPrompt(cb: Subscriber): () => void {
  subscribers.add(cb);

  const storageHandler = (e: StorageEvent) => {
    if (e.key !== storageKey()) return;
    cb(getUserPrompt());
  };
  window.addEventListener('storage', storageHandler);

  return () => {
    subscribers.delete(cb);
    window.removeEventListener('storage', storageHandler);
  };
}
