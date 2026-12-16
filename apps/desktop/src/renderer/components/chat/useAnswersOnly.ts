import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'chat.answersOnly';
const CHANGE_EVENT = 'cindy-chat-answers-only-changed';

let fallback: boolean | undefined;

function getSnapshot(): boolean {
  if (fallback !== undefined) return fallback;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    fallback = undefined;
    notify();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGE_EVENT, notify);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGE_EVENT, notify);
  };
}

export function setAnswersOnly(enabled: boolean) {
  try {
    if (enabled) window.localStorage.setItem(STORAGE_KEY, 'true');
    else window.localStorage.removeItem(STORAGE_KEY);
    fallback = undefined;
  } catch {
    fallback = enabled;
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useAnswersOnly(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
