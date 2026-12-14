import AsyncStorage from '@react-native-async-storage/async-storage';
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

export function supportsChatSnow(platform: string): boolean {
  return platform === 'ios';
}

function publish(value: boolean) {
  if (enabled === value) return;
  enabled = value;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function load() {
  if (!loaded) {
    const startRevision = committedRevision;
    const pending = AsyncStorage.getItem(key).then(raw => {
      if (committedRevision !== startRevision) return;
      saved = raw === 'true';
      if (pendingWrites === 0) publish(saved);
    }).catch(() => {
      if (loaded === pending) loaded = undefined;
    });
    loaded = pending;
  }
  return loaded;
}

export function setChatSnowEnabled(value: boolean): Promise<void> {
  const read = load();
  const change = ++revision;
  pendingWrites += 1;
  publish(value);
  const write = writes.then(async () => {
    try {
      await read;
      if (value) await AsyncStorage.setItem(key, 'true');
      else await AsyncStorage.removeItem(key);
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

export function useChatSnowEnabled(): boolean {
  const value = useSyncExternalStore(subscribe, () => enabled, () => false);
  useEffect(() => { void load(); }, []);
  return value;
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
    listeners.clear();
  },
};
