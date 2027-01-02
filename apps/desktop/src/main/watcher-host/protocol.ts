export interface WatchedFsEvent {
  type: 'create' | 'update' | 'delete';
  path: string;
}

export type WatcherHostRequest =
  | {
      id: number;
      op: 'subscribe';
      subId: number;
      dir: string;
      ignore: string[];
    }
  | { id: number; op: 'unsubscribe'; subId: number };

export type WatcherHostResponse =
  | { kind: 'response'; id: number; ok: true }
  | { kind: 'response'; id: number; ok: false; error: string };

export type WatcherHostPush =
  | { kind: 'push'; event: 'fs-events'; subId: number; events: WatchedFsEvent[] }
  | { kind: 'push'; event: 'watch-error'; subId: number; message: string }
  | { kind: 'push'; event: 'resync'; subId: number; message: string }
  | { kind: 'push'; event: 'log'; level: 'info' | 'warn' | 'error'; message: string };

export type WatcherHostMessage = WatcherHostResponse | WatcherHostPush;

export const WATCHER_HOST_ENV_PARCEL_MODULE = 'XDT_PARCEL_WATCHER_MODULE';
