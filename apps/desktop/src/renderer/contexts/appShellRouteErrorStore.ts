const listeners = new Set<() => void>();
let activeRouteErrors = 0;

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeRouteErrorActive(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRouteErrorActive(): boolean {
  return activeRouteErrors > 0;
}

export function enterRouteError(): () => void {
  const wasActive = activeRouteErrors > 0;
  activeRouteErrors += 1;
  if (!wasActive) notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeRouteErrors = Math.max(0, activeRouteErrors - 1);
    if (activeRouteErrors === 0) notify();
  };
}

export function resetRouteErrorStoreForTests(): void {
  if (activeRouteErrors === 0) return;
  activeRouteErrors = 0;
  notify();
}
