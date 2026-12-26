export interface PendingBrowserTabNavigation {
  url: string;
  reloadIfSame: boolean;
  ready: boolean;
  reloadOnRollbackUrl?: string;
}

type Listener = () => void;

const pendingNavigations = new Map<string, PendingBrowserTabNavigation>();
const listeners = new Map<string, Set<Listener>>();

export function queueBrowserTabNavigation(
  tabId: string,
  url: string,
  opts: { reloadIfSame?: boolean; deferred?: boolean } = {},
): PendingBrowserTabNavigation {
  const entry: PendingBrowserTabNavigation = {
    url,
    reloadIfSame: opts.reloadIfSame === true,
    ready: !opts.deferred,
  };
  const pending = pendingNavigations.get(tabId);
  if (entry.ready && pending?.ready === false && pending.url === url) {
    pending.reloadIfSame ||= entry.reloadIfSame;
    return pending;
  }
  if (!entry.ready && pending) {
    entry.reloadOnRollbackUrl = pending.ready
      ? (pending.reloadIfSame ? pending.url : undefined)
      : pending.reloadOnRollbackUrl;
  }
  pendingNavigations.set(tabId, entry);
  if (entry.ready) notifyNavigation(tabId);
  return entry;
}

function notifyNavigation(tabId: string): void {
  const tabListeners = listeners.get(tabId);
  if (tabListeners) {
    for (const listener of [...tabListeners]) {
      try {
        listener();
      } catch {
      }
    }
  }
}

export function settleBrowserTabNavigation(
  tabId: string,
  entry: PendingBrowserTabNavigation,
  saved: boolean,
  rollbackUrl?: string,
): void {
  if (pendingNavigations.get(tabId) !== entry) return;
  if (saved) {
    entry.ready = true;
  } else if (rollbackUrl) {
    pendingNavigations.set(tabId, {
      url: rollbackUrl,
      ready: true,
      reloadIfSame: entry.reloadOnRollbackUrl === rollbackUrl,
    });
  } else {
    pendingNavigations.delete(tabId);
  }
  notifyNavigation(tabId);
}

export function peekBrowserTabNavigation(tabId: string): PendingBrowserTabNavigation | undefined {
  return pendingNavigations.get(tabId);
}

export function consumeBrowserTabNavigation(tabId: string): PendingBrowserTabNavigation | undefined {
  const entry = pendingNavigations.get(tabId);
  if (!entry?.ready) return undefined;
  pendingNavigations.delete(tabId);
  return entry;
}

export function clearBrowserTabNavigation(tabId: string): void {
  pendingNavigations.delete(tabId);
}

export function cancelBrowserTabNavigation(tabId: string): void {
  if (pendingNavigations.delete(tabId)) notifyNavigation(tabId);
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
