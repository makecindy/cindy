import { useEffect, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'cindy.mobile.question-filter.v1';
let ownOnly = false;
let loaded: Promise<void> | undefined;
let changed = false;
let writes = Promise.resolve();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => ownOnly;

function load() {
  return loaded ??= AsyncStorage.getItem(KEY).then(value => {
    if (!changed) { ownOnly = value === 'mine'; notify(); }
  }).catch(() => undefined);
}

export function setQuestionFilterPreference(value: boolean): Promise<void> {
  changed = true;
  ownOnly = value;
  notify();
  writes = writes.then(() => value ? AsyncStorage.setItem(KEY, 'mine') : AsyncStorage.removeItem(KEY)).catch(() => undefined);
  return writes;
}

/** Device-local UI preference, independent of task and account. */
export function useQuestionFilterPreference(): boolean {
  const value = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => { void load(); }, []);
  return value;
}
