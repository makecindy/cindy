import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useSyncExternalStore } from 'react';

const key = 'cindy.mobile.chat-snow.v1';
const listeners = new Set<() => void>();
let enabled = false;
let saved = false;
let loaded: Promise<void> | undefined;
let writes = Promise.resolve();
let revision = 0;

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
  loaded ??= AsyncStorage.getItem(key).then(raw => {
    saved = raw === 'true';
    if (revision === 0) publish(saved);
  }).catch(() => undefined);
  return loaded;
}

export function setChatSnowEnabled(value: boolean): Promise<void> {
  const read = load();
  const change = ++revision;
  publish(value);
  const write = writes.then(async () => {
    await read;
    if (value) await AsyncStorage.setItem(key, 'true');
    else await AsyncStorage.removeItem(key);
    saved = value;
  });
  writes = write.catch(() => {
    if (revision === change) publish(saved);
  });
  return write;
}

export function useChatSnowEnabled(): boolean {
  const value = useSyncExternalStore(subscribe, () => enabled, () => false);
  useEffect(() => { void load(); }, []);
  return value;
}
