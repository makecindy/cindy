export type PathWatchRequest =
  | { op: 'watch'; id: number; path: string; recursive: boolean }
  | { op: 'close'; id: number };

export interface PathWatchEvent {
  id: number;
  event: string;
  name: string | null;
}

export type PathWatchMessage =
  | { type: 'events'; events: PathWatchEvent[] }
  | { type: 'covered'; ids: number[] }
  | { type: 'alive'; heartbeat: boolean; gap: boolean }
  | { type: 'unanswered' }
  | { type: 'path-error'; id: number; code: string }
  | { type: 'stream-failed'; code: string };
