type ProfileRefreshListener = () => void;

const listeners = new Set<ProfileRefreshListener>();

export function notifyMobileProfileRefreshed(): void {
  for (const listener of [...listeners]) listener();
}

export function subscribeMobileProfileRefreshed(listener: ProfileRefreshListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
