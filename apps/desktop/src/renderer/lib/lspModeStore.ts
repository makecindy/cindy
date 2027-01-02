const STORAGE_KEY = 'lspMode.enabled';

type Subscriber = (value: boolean) => void;
const subscribers = new Set<Subscriber>();

export function getLspModeEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setLspModeEnabled(next: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, next ? 'true' : 'false');
  } catch {
  }
  subscribers.forEach((cb) => cb(next));
}

export function subscribeLspModeEnabled(cb: Subscriber): () => void {
  subscribers.add(cb);
  const storageHandler = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY) return;
    cb(getLspModeEnabled());
  };
  window.addEventListener('storage', storageHandler);
  return () => {
    subscribers.delete(cb);
    window.removeEventListener('storage', storageHandler);
  };
}

export async function saveLspMode(next: boolean) {
  const result = await window.electronAPI.maker.lspModeSet(next);
  setLspModeEnabled(next);
  return result;
}

export async function bootstrapLspModeFromMain(): Promise<void> {
  try {
    const settings = await window.electronAPI.maker.lspModeGet();
    if (getLspModeEnabled() === settings.enabled) return;
    setLspModeEnabled(settings.enabled);
  } catch {
  }
}
