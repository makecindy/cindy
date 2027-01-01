import { getDataOwnerGeneration, isDataOwnerPushStampCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createPersonalizationCache, type PromptSnapshot } from './personalizationCache';
import { installUserPromptGate } from './userPromptGate';

const STORAGE_KEY_PREFIX = 'userPrompt.value';
const LEGACY_STORAGE_KEY = STORAGE_KEY_PREFIX;
let activeOwnerId: string | null = null;
const cache = createPersonalizationCache({
  get: (...args) => window.electronAPI.personalization.get(...args),
  migrate: (...args) => window.electronAPI.personalization.migrate(...args),
  save: (...args) => window.electronAPI.personalization.save(...args),
  onChanged: listener => window.electronAPI.personalization.onChanged(listener),
}, () => readLegacyUserPrompt(),
  async (value, owner) => localStorage.getItem(`${STORAGE_KEY_PREFIX}.${owner.dataOwnerId ?? 'signed-out'}.migrated`) === await legacyDigest(value),
  async (value, owner) => {
    const digest = await legacyDigest(value);
    if (!isDataOwnerPushStampCurrent(owner) || readLegacyUserPrompt() !== value) throw new Error('PERSONALIZATION_LEGACY_CHANGED');
    localStorage.setItem(`${STORAGE_KEY_PREFIX}.${owner.dataOwnerId ?? 'signed-out'}.migrated`, digest);
  });
let activeGeneration: number | null = null;
function isPromptOwnerCurrent(): boolean {
  const scope = getDataOwnerGeneration();
  return activeGeneration === scope.generation && activeOwnerId === scope.dataOwnerId;
}
export async function ensureUserPromptReady(): Promise<void> {
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
  await cache.ready();
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
}
installUserPromptGate({ isReady: () => isPromptOwnerCurrent() && cache.isReady(), ready: ensureUserPromptReady });
let observing = false;

async function legacyDigest(value: string): Promise<string> {
  const bytes = new Uint8Array(value.length * 2);
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    bytes[index * 2] = unit & 255;
    bytes[index * 2 + 1] = unit >>> 8;
  }
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function storageKey(): string {
  return `${STORAGE_KEY_PREFIX}.${activeOwnerId ?? 'signed-out'}`;
}

function claimLegacyPrompt(ownerKey: string, allowLegacy: boolean): string | null {
  const scopedKey = `${STORAGE_KEY_PREFIX}.${ownerKey}`;
  const scoped = localStorage.getItem(scopedKey);
  if (scoped !== null) return scoped;
  if (!allowLegacy) return null;
  const legacyValue = localStorage.getItem(LEGACY_STORAGE_KEY);
  if (legacyValue === null) return null;
  localStorage.setItem(scopedKey, legacyValue);
  localStorage.removeItem(LEGACY_STORAGE_KEY);
  return legacyValue;
}

export function readLegacyUserPrompt(): string | null {
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
  return claimLegacyPrompt(activeOwnerId ?? 'signed-out', activeOwnerId !== null);
}

function migrateLegacyPrompt(ownerId: string): void {
  try {
    claimLegacyPrompt(ownerId, true);
  } catch {
  }
}

export function setUserPromptOwner(ownerId: string | null): void {
  activeOwnerId = ownerId;
  if (ownerId) migrateLegacyPrompt(ownerId);
  const scope = getDataOwnerGeneration();
  activeGeneration = scope.generation;
  cache.setOwner({ dataOwnerId: ownerId, ownerGeneration: scope.generation });
  if (!observing && window.electronAPI?.personalization) {
    observing = true;
    window.electronAPI.personalization.onChanged(stamp => {
      if (isDataOwnerPushStampCurrent(stamp)) void cache.refresh().catch(() => {});
    });
    window.addEventListener('storage', event => {
      if (event.key === storageKey() || (activeOwnerId && event.key === LEGACY_STORAGE_KEY)) void cache.refresh().catch(() => {});
    });
  }
  void ensureUserPromptReady().catch(() => {});
}

type Subscriber = (value: string) => void;
const subscribers = new Set<Subscriber>();

export function getUserPrompt(): string {
  const snapshot = cache.getSnapshot();
  return isPromptOwnerCurrent() && snapshot.status === 'ready' ? snapshot.value : '';
}

export function getUserPromptRevision(): string | undefined {
  const snapshot = cache.getSnapshot();
  return isPromptOwnerCurrent() && snapshot.status === 'ready' && typeof snapshot.revision === 'string'
    ? snapshot.revision
    : undefined;
}

export async function setUserPrompt(next: string, revision: string): Promise<void> {
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
  await cache.save(next, revision);
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
}

export async function importPortableUserPrompt(value: string): Promise<boolean> {
  await ensureUserPromptReady();
  const scope = getDataOwnerGeneration();
  const owner = { dataOwnerId: scope.dataOwnerId, ownerGeneration: scope.generation };
  const before = cache.getSnapshot();
  const result = await window.electronAPI.personalization.migrate(owner, value);
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
  await cache.refresh();
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
  return result.userPrompt === value && before.value !== value;
}

export function subscribeUserPrompt(cb: Subscriber): () => void {
  subscribers.add(cb);
  return () => { subscribers.delete(cb); };
}
cache.subscribe(() => subscribers.forEach(cb => cb(getUserPrompt())));
const ownerPendingSnapshot: PromptSnapshot = { status: 'pending', value: '', revision: null };
export const getUserPromptSnapshot = (): PromptSnapshot => isPromptOwnerCurrent() ? cache.getSnapshot() : ownerPendingSnapshot;
export function subscribeUserPromptSnapshot(listener: () => void): () => void {
  const stopCache = cache.subscribe(listener);
  const stopOwner = subscribeDataOwnerGeneration(listener);
  return () => { stopCache(); stopOwner(); };
}
export async function keepCurrentUserPrompt(): Promise<void> {
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
  await cache.keepCurrent();
  if (!isPromptOwnerCurrent()) throw new Error('PERSONALIZATION_OWNER_CHANGED');
}
