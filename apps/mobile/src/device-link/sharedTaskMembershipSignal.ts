const listeners = new Set<() => void>();

export function notifySharedTaskMembershipChanged(): void {
  for (const listener of listeners) listener();
}

export function onSharedTaskMembershipChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function refreshSharedTaskList(): void {
  notifySharedTaskMembershipChanged();
}
