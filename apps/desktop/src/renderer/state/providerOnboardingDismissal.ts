const STORAGE_KEY = 'providerOnboarding.dismissedAt';

type Subscriber = () => void;
const subscribers = new Set<Subscriber>();

let memoryDismissed = false;

function notify(): void {
  subscribers.forEach((cb) => cb());
}

export function isProviderOnboardingDismissed(): boolean {
  if (memoryDismissed) return true;
  try {
    return localStorage.getItem(STORAGE_KEY) != null;
  } catch {
    return false;
  }
}

export function dismissProviderOnboarding(): void {
  try {
    localStorage.setItem(STORAGE_KEY, new Date().toISOString());
    memoryDismissed = false;
  } catch {
    memoryDismissed = true;
  }
  notify();
}

export function resetProviderOnboardingDismissal(): void {
  let had = memoryDismissed;
  memoryDismissed = false;
  try {
    if (localStorage.getItem(STORAGE_KEY) != null) {
      localStorage.removeItem(STORAGE_KEY);
      had = true;
    }
  } catch {
  }
  if (!had) return;
  notify();
}

export function subscribeProviderOnboardingDismissal(cb: Subscriber): () => void {
  subscribers.add(cb);

  const storageHandler = (e: StorageEvent) => {
    if (e.storageArea !== localStorage) return;
    if (e.key !== null && e.key !== STORAGE_KEY) return;
    cb();
  };
  window.addEventListener('storage', storageHandler);

  return () => {
    subscribers.delete(cb);
    window.removeEventListener('storage', storageHandler);
  };
}
