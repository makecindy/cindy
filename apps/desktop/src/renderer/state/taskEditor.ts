import { useCallback, useSyncExternalStore } from 'react';
import { isTaskEditor, type TaskEditor } from '../../shared/openPathResult';

const STORAGE_KEY = 'cindy:taskEditor:v1:';
const CHANGE_EVENT = 'cindy:task-editor-changed';

function keyForOwner(ownerId: string): string {
  return STORAGE_KEY + encodeURIComponent(ownerId);
}

export function getTaskEditor(ownerId: string | null): TaskEditor | null {
  if (!ownerId) return null;
  try {
    const value = localStorage.getItem(keyForOwner(ownerId));
    return isTaskEditor(value) ? value : null;
  } catch {
    return null;
  }
}

export function setTaskEditor(ownerId: string, editor: TaskEditor | null): void {
  if (!ownerId) return;
  if (editor !== null && !isTaskEditor(editor)) throw new Error('Invalid task editor');
  const key = keyForOwner(ownerId);
  const current = getTaskEditor(ownerId);
  if (current === editor) return;
  if (editor === null) localStorage.removeItem(key);
  else localStorage.setItem(key, editor);
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: ownerId }));
}

function subscribeToTaskEditor(ownerId: string | null, notify: () => void): () => void {
  if (!ownerId) return () => undefined;
  const onLocalChange = (event: Event) => {
    if ((event as CustomEvent<string>).detail === ownerId) notify();
  };
  const onStorageChange = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key === keyForOwner(ownerId) || event.key === null) notify();
  };
  window.addEventListener(CHANGE_EVENT, onLocalChange);
  window.addEventListener('storage', onStorageChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onLocalChange);
    window.removeEventListener('storage', onStorageChange);
  };
}

export function useTaskEditor(ownerId: string | null): TaskEditor | null {
  const subscribe = useCallback(
    (notify: () => void) => subscribeToTaskEditor(ownerId, notify),
    [ownerId],
  );
  const getSnapshot = useCallback(() => getTaskEditor(ownerId), [ownerId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
