import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushStampCurrent } from '../contexts/dataOwnerGeneration';

export function observeMemorySettingsChanges(): (() => void) | undefined {
  return window.electronAPI?.appPreferenceControl?.onSettingsChanged(event => {
    if (event.section === 'memory' && isDataOwnerPushStampCurrent(event.ownerStamp)) {
      void bootstrapMemorySettingsFromMain();
    }
  });
}

const STORAGE_KEY_PREFIX = 'memorySettings.makerEnabled';
const LEGACY_MIGRATION_KEY_PREFIX = 'memorySettings.makerLegacyMigrationV1';
const LEGACY_STORAGE_KEY = STORAGE_KEY_PREFIX;
const LEGACY_MIGRATION_GLOBAL_KEY = LEGACY_MIGRATION_KEY_PREFIX;
const LOCAL_DATA_OWNER_ID = 'local-v1';
let activeOwnerId: string | null = null;

function storageKey(): string {
  return `${STORAGE_KEY_PREFIX}.${activeOwnerId ?? 'signed-out'}`;
}

function legacyMigrationKey(): string {
  return `${LEGACY_MIGRATION_KEY_PREFIX}.${activeOwnerId ?? 'signed-out'}`;
}

export function setMemorySettingsOwner(ownerId: string | null): void {
  if (activeOwnerId === ownerId) return;
  activeOwnerId = ownerId;
  localWriteRevision += 1;
  legacyMigrationCompletedInMemory = false;
  inMemoryValue = readStoredMakerMemoryEnabled() ?? true;
  subscribers.forEach((cb) => cb(inMemoryValue));
}

type Subscriber = (value: boolean) => void;
const subscribers = new Set<Subscriber>();
let inMemoryValue = true;
let localWriteRevision = 0;
let snapshotSequence = 0;
let appliedSnapshot = 0;
let pendingLocalWrite: {
  owner: ReturnType<typeof getDataOwnerGeneration>;
  refresh: boolean;
} | undefined;
let legacyMigrationCompletedInMemory = false;

function hasCompletedLegacyMigration(): boolean {
  if (legacyMigrationCompletedInMemory) return true;
  try {
    return (
      localStorage.getItem(legacyMigrationKey()) === '1' ||
      localStorage.getItem(LEGACY_MIGRATION_GLOBAL_KEY) === '1'
    );
  } catch {
    return false;
  }
}

function markLegacyMigrationCompleted(): void {
  legacyMigrationCompletedInMemory = true;
  try {
    localStorage.setItem(legacyMigrationKey(), '1');
    localStorage.setItem(LEGACY_MIGRATION_GLOBAL_KEY, '1');
  } catch {
  }
}

function readStoredMakerMemoryEnabled(): boolean | undefined {
  try {
    const stored = localStorage.getItem(storageKey());
    if (stored === 'true') return true;
    if (stored === 'false') return false;
    return undefined;
  } catch {
    return undefined;
  }
}

function readLegacyStoredMakerMemoryEnabled(): boolean | undefined {
  try {
    const stored = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (stored === 'true') return true;
    if (stored === 'false') return false;
    return undefined;
  } catch {
    return undefined;
  }
}

export function getMakerMemoryEnabled(): boolean {
  if (pendingLocalWrite && isDataOwnerGenerationCurrent(pendingLocalWrite.owner)) return inMemoryValue;
  return readStoredMakerMemoryEnabled() ?? inMemoryValue;
}

export function setMakerMemoryEnabled(next: boolean): void {
  localWriteRevision += 1;
  writeMirror(next);
}

function writeMirror(next: boolean): void {
  inMemoryValue = next;
  try {
    localStorage.setItem(storageKey(), next ? 'true' : 'false');
  } catch {
  }
  subscribers.forEach((cb) => cb(next));
}

export async function writeMakerMemorySettings<T>(
  write: () => Promise<T>,
  readCommittedValue: (result: T) => boolean,
  optimistic?: boolean,
): Promise<T> {
  const previous = getMakerMemoryEnabled();
  const pending = { owner: getDataOwnerGeneration(), refresh: false };
  const revision = ++localWriteRevision;
  pendingLocalWrite = pending;
  const current = () => pendingLocalWrite === pending && revision === localWriteRevision
    && isDataOwnerGenerationCurrent(pending.owner);
  if (optimistic !== undefined) writeMirror(optimistic);
  try {
    const result = await write();
    if (current()) writeMirror(readCommittedValue(result));
    return result;
  } catch (error) {
    if (current() && optimistic !== undefined) writeMirror(previous);
    throw error;
  } finally {
    if (pendingLocalWrite === pending) {
      pendingLocalWrite = undefined;
      if (pending.refresh && isDataOwnerGenerationCurrent(pending.owner)) {
        void bootstrapMemorySettingsFromMain();
      }
    }
  }
}

export function subscribeMakerMemoryEnabled(cb: Subscriber): () => void {
  subscribers.add(cb);

  const storageHandler = (e: StorageEvent) => {
    if (e.key !== storageKey()) return;
    cb(getMakerMemoryEnabled());
  };
  window.addEventListener('storage', storageHandler);

  return () => {
    subscribers.delete(cb);
    window.removeEventListener('storage', storageHandler);
  };
}

export async function bootstrapMemorySettingsFromMain(): Promise<void> {
  try {
    const pending = pendingLocalWrite;
    if (pending && isDataOwnerGenerationCurrent(pending.owner)) {
      pending.refresh = true;
      return;
    }
    const revisionAtStart = localWriteRevision;
    const sequence = ++snapshotSequence;
    const scope = getDataOwnerGeneration();
    const current = () => localWriteRevision === revisionAtStart
      && sequence > appliedSnapshot && isDataOwnerGenerationCurrent(scope);
    const applySnapshot = (maker: boolean) => {
      appliedSnapshot = sequence;
      if (getMakerMemoryEnabled() !== maker) writeMirror(maker);
    };
    const canMigrateLegacyRendererSetting =
      activeOwnerId !== null && activeOwnerId !== LOCAL_DATA_OWNER_ID;
    const migrationCompleted = !canMigrateLegacyRendererSetting || hasCompletedLegacyMigration();
    const legacyRendererValue = migrationCompleted
      ? undefined
      : (readStoredMakerMemoryEnabled() ?? readLegacyStoredMakerMemoryEnabled());
    const ownerAtStart = activeOwnerId;
    let settings = await window.electronAPI.maker.memoryGetSettings();
    if (settings.legacyMigrationPending !== undefined) {
      if (!current()) return;
      if (settings.legacyMigrationPending && ownerAtStart !== null) {
        const scopedDone = localStorage.getItem(legacyMigrationKey()) === '1';
        const scoped = localStorage.getItem(storageKey());
        const legacy = (scoped === 'true' || scoped === 'false') ? scoped : (
          !scopedDone && localStorage.getItem(LEGACY_MIGRATION_GLOBAL_KEY) !== '1'
            ? localStorage.getItem(LEGACY_STORAGE_KEY) : null
        );
        settings = await window.electronAPI.maker.memoryPreserveLegacyMakerDisabled(
          legacy === 'true' ? true : legacy === 'false' ? false : null, ownerAtStart,
        );
        if (!current()) return;
        markLegacyMigrationCompleted();
      }
      if (ownerAtStart !== null && current()) applySnapshot(settings.maker);
      return;
    }
    if (!current()) return;
    if (!migrationCompleted && settings.maker) {
      try {
        settings = await window.electronAPI.maker.memoryPreserveLegacyMakerDisabled(
          legacyRendererValue ?? null,
        );
      } catch {
        if (current() && legacyRendererValue === false) {
          applySnapshot(false);
        }
        return;
      }
    }
    if (!current()) return;
    if (!migrationCompleted) markLegacyMigrationCompleted();
    applySnapshot(settings.maker);
  } catch {
  }
}
