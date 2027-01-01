import { watch } from 'node:fs';

export interface PathWatcher {
  readonly live?: boolean;
  close(): void;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: () => void): this;
  once(event: 'close', listener: () => void): this;
  off(event: 'close', listener: () => void): this;
}

export interface PathWatchOptions {
  persistent?: boolean;
  recursive?: boolean;
}

export type PathWatchListener = (event: string, filename: string | null) => void;
export type PathWatchBackend = (target: string, options: PathWatchOptions, listener: PathWatchListener) => PathWatcher;

export const isPathWatchLive = (watcher: PathWatcher): boolean => watcher.live !== false;

let backend: PathWatchBackend | null = null;

export function setPathWatchBackend(next: PathWatchBackend): () => void {
  if (backend) throw new Error('path watch backend is already installed');
  backend = next;
  return () => { if (backend === next) backend = null; };
}

export function watchPath(target: string, options: PathWatchOptions, listener: PathWatchListener): PathWatcher {
  if (backend) return backend(target, options, listener);
  if (process.platform === 'darwin' && (process as { type?: string }).type === 'browser') {
    throw new Error('path watch backend must be installed before the macOS main process watches a path');
  }
  return watch(target, options, listener);
}
