export interface FileBrowserWatchEvent {
  workdir: string;
  relPath?: string;
}

type Listener = (event: FileBrowserWatchEvent) => void;

const listeners = new Set<Listener>();

export function onFileBrowserWatchEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dispatchFileBrowserWatchEvent(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const workdir = (payload as { workdir?: unknown }).workdir;
  if (typeof workdir !== 'string' || !workdir) return;
  const relPath = (payload as { relPath?: unknown }).relPath;
  const event: FileBrowserWatchEvent = {
    workdir,
    relPath: typeof relPath === 'string' ? relPath : undefined,
  };
  for (const listener of listeners) listener(event);
}
