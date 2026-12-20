export interface PendingBrowserTabNavigation {
  url: string;
  reloadIfSame: boolean;
  seq: number;
}

type Listener = () => void;

let nextNavigationSeq = 1;
const pendingNavigations = new Map<string, PendingBrowserTabNavigation>();
const listeners = new Map<string, Set<Listener>>();

export function queueBrowserTabNavigation(
  tabId: string,
  url: string,
  opts: { reloadIfSame?: boolean } = {},
): PendingBrowserTabNavigation {
  const entry: PendingBrowserTabNavigation = {
    url,
    reloadIfSame: opts.reloadIfSame === true,
    seq: nextNavigationSeq++,
  };
  pendingNavigations.set(tabId, entry);
  const tabListeners = listeners.get(tabId);
  if (tabListeners) {
    for (const listener of [...tabListeners]) {
      try {
        listener();
      } catch {
      }
    }
  }
  return entry;
}

export function peekBrowserTabNavigation(tabId: string): PendingBrowserTabNavigation | undefined {
  return pendingNavigations.get(tabId);
}

export function consumeBrowserTabNavigation(tabId: string): PendingBrowserTabNavigation | undefined {
  const entry = pendingNavigations.get(tabId);
  if (entry) pendingNavigations.delete(tabId);
  return entry;
}

export function clearBrowserTabNavigation(tabId: string): void {
  pendingNavigations.delete(tabId);
}

export function clearAllBrowserTabNavigations(): void {
  pendingNavigations.clear();
}

export function subscribeBrowserTabNavigation(tabId: string, listener: Listener): () => void {
  let set = listeners.get(tabId);
  if (!set) {
    set = new Set();
    listeners.set(tabId, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(tabId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(tabId);
  };
}
