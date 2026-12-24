import { useSyncExternalStore } from 'react';

const key = 'cindy.appearance.tarara';
const changed = 'cindy:tarara-changed';

function read() {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function subscribe(update: () => void) {
  const sync = (event: StorageEvent) => {
    if (event.key === key || event.key === null) update();
  };
  window.addEventListener('storage', sync);
  window.addEventListener(changed, update);
  return () => {
    window.removeEventListener('storage', sync);
    window.removeEventListener(changed, update);
  };
}

export function useTararaEnabled() {
  return useSyncExternalStore(subscribe, read, () => false);
}

export function setTararaEnabled(enabled: boolean) {
  if (enabled) localStorage.setItem(key, '1');
  else localStorage.removeItem(key);
  window.dispatchEvent(new Event(changed));
}
