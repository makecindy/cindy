const listeners = new Set<() => void>();
let installedVisible = false;

export function setPluginInstalledTabVisible(visible: boolean): void {
  if (installedVisible === visible) return;
  installedVisible = visible;
  listeners.forEach((listener) => listener());
}

export function subscribePluginInstalledTab(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isPluginInstalledTabVisible(): boolean {
  return installedVisible;
}
