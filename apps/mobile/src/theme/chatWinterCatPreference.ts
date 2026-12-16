import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { useEffect, useSyncExternalStore } from 'react';

const key = 'cindy.mobile.chat-snow.v1';
const listeners = new Set<() => void>();
let enabled = false;
let saved = false;
let loaded: Promise<void> | undefined;
let writes = Promise.resolve();
let revision = 0;
let committedRevision = 0;
let pendingWrites = 0;

export function supportsChatWinterCat(platform: string): boolean {
  return platform === 'ios';
}

function publish(value: boolean) {
  if (enabled === value) return;
  enabled = value;
  listeners.forEach(listener => listener());
}

let midnight: ReturnType<typeof setTimeout> | undefined;
let subscription: ReturnType<typeof AppState.addEventListener> | undefined;

function watchDate() {
  clearTimeout(midnight);
  if (AppState.currentState !== 'active') return;
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  midnight = setTimeout(() => {
    watchDate();
    listeners.forEach(listener => listener());
  }, tomorrow.getTime() - now.getTime());
}

function stopWatching() {
  clearTimeout(midnight);
  subscription?.remove();
  subscription = undefined;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!subscription) {
    watchDate();
    subscription = AppState.addEventListener('change', state => {
      watchDate();
      if (state === 'active') void load();
      listeners.forEach(notify => notify());
    });
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) stopWatching();
  };
}

function load() {
  if (!loaded) {
    const startRevision = committedRevision;
    const pending = AsyncStorage.getItem(key).then(raw => {
      if (committedRevision !== startRevision) return;
      saved = raw === null || raw === 'true';
      if (pendingWrites === 0) publish(saved);
    }).catch(() => {
      if (loaded === pending) loaded = undefined;
    });
    loaded = pending;
  }
  return loaded;
}

export function setChatWinterCatEnabled(value: boolean): Promise<void> {
  const read = load();
  const change = ++revision;
  pendingWrites += 1;
  publish(value);
  const write = writes.then(async () => {
    try {
      await read;
      await AsyncStorage.setItem(key, String(value));
      saved = value;
      committedRevision = change;
      loaded = Promise.resolve();
    } catch (error) {
      if (revision === change) publish(saved);
      throw error;
    } finally {
      pendingWrites -= 1;
    }
  });
  writes = write.catch(() => undefined);
  return write;
}

function useWinterCatSnapshot(snapshot: () => boolean) {
  const value = useSyncExternalStore(subscribe, snapshot, () => false);
  useEffect(() => { void load(); }, []);
  return value;
}

export function useChatWinterCatEnabled(): boolean {
  return useWinterCatSnapshot(() => enabled);
}

export function useChatWinterCatActive(): boolean {
  return useWinterCatSnapshot(() => enabled && new Date().getMonth() === 11);
}

export const __testing = {
  reset() {
    enabled = false;
    saved = false;
    loaded = undefined;
    writes = Promise.resolve();
    revision = 0;
    committedRevision = 0;
    pendingWrites = 0;
    stopWatching();
    listeners.clear();
  },
};
