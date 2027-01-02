import { useEffect, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

const key = 'cindy.mobile.companion-reply-target.v1';
let current = false;
let persisted = current;
let loaded: Promise<void> | undefined;
let revision = 0;
let writes = Promise.resolve();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

function load() {
  if (!loaded) {
    const initialRevision = revision;
    loaded = AsyncStorage.getItem(key).then(raw => {
      persisted = raw === 'true';
      if (initialRevision === revision) {
        current = persisted;
        notify();
      }
    }).catch(() => undefined);
  }
  return loaded;
}

export function saveCompanionReplyTargetPreference(enabled: boolean): Promise<void> {
  const hydrated = load();
  const saveRevision = ++revision;
  current = enabled;
  notify();
  const write = writes.catch(() => undefined).then(() => hydrated).then(async () => {
    try {
      if (enabled) await AsyncStorage.setItem(key, 'true');
      else await AsyncStorage.removeItem(key);
      persisted = enabled;
    } catch {
      if (revision === saveRevision && current !== persisted) {
        current = persisted;
        notify();
      }
    }
  });
  writes = write;
  return write;
}

export function useCompanionReplyTargetPreference(): boolean {
  const enabled = useSyncExternalStore(subscribe, () => current, () => false);
  useEffect(() => { void load(); }, []);
  return enabled;
}
