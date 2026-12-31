const membershipListeners = new Set<() => void>();
const refreshListeners = new Set<() => void>();

export function notifySharedTaskMembershipChanged(): void {
  for (const listener of membershipListeners) listener();
}

export function onSharedTaskMembershipChanged(listener: () => void): () => void {
  membershipListeners.add(listener);
  return () => { membershipListeners.delete(listener); };
}

export function refreshSharedTaskList(): void {
  for (const listener of refreshListeners) listener();
}

export function onSharedTaskListRefresh(listener: () => void): () => void {
  refreshListeners.add(listener);
  return () => { refreshListeners.delete(listener); };
}
