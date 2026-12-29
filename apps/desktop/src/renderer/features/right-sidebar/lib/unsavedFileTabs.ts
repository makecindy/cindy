let unsaved: ReadonlySet<string> = new Set();
const listeners = new Set<(tabId: string) => void>();

export function getUnsavedFileTabIds(): ReadonlySet<string> {
  return unsaved;
}

export function setFileTabUnsaved(tabId: string, isUnsaved: boolean): void {
  if (unsaved.has(tabId) === isUnsaved) return;
  const next = new Set(unsaved);
  if (isUnsaved) next.add(tabId);
  else next.delete(tabId);
  unsaved = next;
  for (const listener of [...listeners]) listener(tabId);
}

export function subscribeUnsavedFileTabs(listener: (tabId: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
