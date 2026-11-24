export type GitSafetyMode = 'off' | 'existing-git' | 'all-projects';
const STORAGE_KEY = 'gitSafety.mode';
const LEGACY_STORAGE_KEY = 'gitSafety.autoSnapshotEnabled';
const SYNC_KEY = 'gitSafety.sync';

type Subscriber = (value: boolean) => void;
type ModeSubscriber = (value: GitSafetyMode, source: 'local' | 'storage') => void;
const subscribers = new Set<Subscriber>();
const modeSubscribers = new Set<ModeSubscriber>();

function modeFromLegacy(value: string | null): GitSafetyMode {
  return value === 'true' ? 'all-projects' : 'off';
}

export function getGitSafetyMode(): GitSafetyMode {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    if (value === 'off' || value === 'existing-git' || value === 'all-projects') return value;
    const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
    return legacy === null ? 'existing-git' : modeFromLegacy(legacy);
  } catch {
    return 'off';
  }
}

export function getGitSafetyAutoSnapshotEnabled(): boolean {
  return getGitSafetyMode() !== 'off';
}

export function setGitSafetyAutoSnapshotEnabled(next: boolean): void {
  setGitSafetyMode(next ? 'all-projects' : 'off');
}

export function setGitSafetyMode(next: GitSafetyMode): void {
  mirrorGitSafetyMode(next, { notifySameMode: true });
}

export function mirrorGitSafetyMode(next: GitSafetyMode, { notifySameMode = false } = {}): void {
  try {
    if (notifySameMode && localStorage.getItem(STORAGE_KEY) === next) {
      // Explicit writes can change isCustomized without changing the mode.
      localStorage.setItem(SYNC_KEY, crypto.randomUUID());
    } else {
      localStorage.setItem(STORAGE_KEY, next);
    }
  } catch {
  }
  subscribers.forEach((cb) => cb(next !== 'off'));
  modeSubscribers.forEach((cb) => cb(next, 'local'));
}

export function subscribeGitSafetyAutoSnapshotEnabled(cb: Subscriber): () => void {
  subscribers.add(cb);

  const storageHandler = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY && e.key !== LEGACY_STORAGE_KEY && e.key !== SYNC_KEY) return;
    cb(getGitSafetyAutoSnapshotEnabled());
  };
  window.addEventListener('storage', storageHandler);

  return () => {
    subscribers.delete(cb);
    window.removeEventListener('storage', storageHandler);
  };
}

export function subscribeGitSafetyMode(cb: ModeSubscriber): () => void {
  modeSubscribers.add(cb);
  const storageHandler = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY && e.key !== LEGACY_STORAGE_KEY && e.key !== SYNC_KEY) return;
    cb(getGitSafetyMode(), 'storage');
  };
  window.addEventListener('storage', storageHandler);

  return () => {
    modeSubscribers.delete(cb);
    window.removeEventListener('storage', storageHandler);
  };
}

function hasExplicitLegacyOptOut(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === null
      && localStorage.getItem(LEGACY_STORAGE_KEY) === 'false';
  } catch {
    return false;
  }
}

export async function persistLegacyGitSafetyOptOut(): Promise<boolean> {
  if (!hasExplicitLegacyOptOut()) return false;
  await window.electronAPI.maker.gitSafetySet('off');
  setGitSafetyMode('off');
  return true;
}

export async function bootstrapGitSafetySettingsFromMain(): Promise<void> {
  try {
    if (hasExplicitLegacyOptOut()) {
      try {
        await persistLegacyGitSafetyOptOut();
      } catch {
      }
      return;
    }
    const settings = await window.electronAPI.maker.gitSafetyGet();
    const mode =
      settings.mode === 'off' || settings.mode === 'existing-git' || settings.mode === 'all-projects'
        ? settings.mode
        : settings.autoSnapshotEnabled
          ? 'all-projects'
          : 'off';
    mirrorGitSafetyMode(mode);
  } catch {
  }
}
