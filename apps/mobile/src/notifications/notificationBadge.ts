import Notifications from './nativeNotifications';

export type VisibleNotificationRoute = { pathname: string; deviceId?: string; threadRootId?: string };

export function isNotificationRouteVisible(route: string, visible: VisibleNotificationRoute): boolean {
  const [pathname, query] = route.split('?');
  const params = new URLSearchParams(query);
  return pathname === visible.pathname
    && (params.get('deviceId') ?? undefined) === visible.deviceId
    && (params.get('threadRootId') ?? undefined) === visible.threadRootId;
}

let tail: Promise<unknown> = Promise.resolve();
export function queueNotificationBadgeUpdate(operation: () => Promise<void>): Promise<void> {
  const next = tail.then(operation, operation);
  tail = next.catch(() => undefined);
  return next;
}

export function createTaskBadgeSync(read: () => number | undefined, current: () => boolean,
  write: (count: number) => Promise<unknown> = count => Notifications.setBadgeCountAsync(count)) {
  let disposed = false;
  let pending = false;
  let dirty = false;
  let last: number | undefined;
  const sync = async (force = false): Promise<void> => {
    if (disposed) return;
    if (force) last = undefined;
    dirty = true;
    if (pending) return;
    pending = true;
    let failure: { reason: unknown } | undefined;
    try {
      while (dirty && !disposed) {
        dirty = false;
        try {
          await queueNotificationBadgeUpdate(async () => {
            if (disposed || !current()) return;
            const count = read();
            if (count === undefined || count === last || !Number.isSafeInteger(count) || count < 0) return;
            await write(count);
            if (!disposed && !dirty) last = count;
          });
        } catch (reason) {
          // A newer count queued during this write must still be applied.
          failure ??= { reason };
        }
      }
      if (failure) throw failure.reason;
    } finally { pending = false; }
  };
  return { sync, dispose: () => { disposed = true; } };
}

export function clearNotificationBadge(): Promise<void> {
  return queueNotificationBadgeUpdate(async () => {
    try { await Notifications.dismissAllNotificationsAsync(); }
    finally { await Notifications.setBadgeCountAsync(0); }
  });
}
