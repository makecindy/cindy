/**
 * Main-process shared event hub for Electron's global singleton `powerMonitor`.
 *
 * Electron's `powerMonitor` is a single process-wide Node `EventEmitter` with a
 * default `MaxListeners` ceiling of 10. Letting each feature module attach its
 * own native listener directly to `powerMonitor` causes routine startup + lazy
 * feature initialization (e.g. fullscreen recovery, remote desktop, computer use)
 * to exceed 10 listeners and trigger `MaxListenersExceededWarning`, while
 * raising `setMaxListeners()` would mask genuine per-window/per-session leaks.
 *
 * This hub keeps at most ONE native listener per `(source, event)` pair:
 * - attaches lazily when the first subscriber enters,
 * - detaches automatically when the last subscriber disposes,
 * - isolates synchronous subscriber exceptions so one failing callback never
 *   blocks subsequent subscribers, and
 * - keys state by emitter instance via `WeakMap` so test doubles remain isolated.
 */
import { powerMonitor } from 'electron';

import { createLogger } from './logger.js';

const defaultLog = createLogger('power-monitor-hub');

export type PowerMonitorEventName =
  | 'suspend'
  | 'resume'
  | 'lock-screen'
  | 'unlock-screen'
  | 'user-did-become-active'
  | 'user-did-resign-active';

export interface PowerMonitorEventSource<
  E extends PowerMonitorEventName = PowerMonitorEventName,
> {
  on(event: E, listener: () => void): unknown;
  removeListener?(event: E, listener: () => void): unknown;
  off?(event: E, listener: () => void): unknown;
  listeners?(event: E): ReadonlyArray<unknown>;
  rawListeners?(event: E): ReadonlyArray<unknown>;
}

export interface PowerMonitorSubscribeOptions<
  E extends PowerMonitorEventName = PowerMonitorEventName,
> {
  source?: PowerMonitorEventSource<E> | null;
  onError?: (error: unknown, event: E) => void;
}

export interface SharedPowerMonitorAdapter<
  E extends PowerMonitorEventName = PowerMonitorEventName,
> {
  on(event: E, listener: () => void): SharedPowerMonitorAdapter<E>;
  off(event: E, listener: () => void): SharedPowerMonitorAdapter<E>;
  removeListener(event: E, listener: () => void): SharedPowerMonitorAdapter<E>;
}

interface PowerMonitorSubscription {
  listener: () => void;
  disposed: boolean;
  onError?: (error: unknown, event: PowerMonitorEventName) => void;
}

interface PowerMonitorChannelEntry {
  dispatch: () => void;
  subscriptions: Set<PowerMonitorSubscription>;
}

const channelsBySource = new WeakMap<
  object,
  Map<PowerMonitorEventName, PowerMonitorChannelEntry>
>();

function readDefaultPowerMonitor(): PowerMonitorEventSource | null {
  try {
    return (powerMonitor as unknown as PowerMonitorEventSource | undefined) ?? null;
  } catch {
    return null;
  }
}

function isDispatchAttached(
  target: PowerMonitorEventSource<PowerMonitorEventName>,
  event: PowerMonitorEventName,
  dispatch: () => void,
): boolean {
  if (typeof target.listeners === 'function') {
    return target.listeners(event).includes(dispatch);
  }
  if (typeof target.rawListeners === 'function') {
    return target.rawListeners(event).includes(dispatch);
  }
  return true;
}

function detachNativeListener(
  target: PowerMonitorEventSource<PowerMonitorEventName>,
  event: PowerMonitorEventName,
  dispatch: () => void,
): void {
  if (typeof target.removeListener === 'function') {
    target.removeListener(event, dispatch);
  } else if (typeof target.off === 'function') {
    target.off(event, dispatch);
  }
}

function reportSubscriberError(
  event: PowerMonitorEventName,
  error: unknown,
  onError?: (error: unknown, event: PowerMonitorEventName) => void,
): void {
  if (onError) {
    try {
      onError(error, event);
      return;
    } catch (reportError) {
      try {
        defaultLog.error?.(`powerMonitor '${event}' error reporter failed`, {
          error,
          reportError,
        });
        return;
      } catch (logError) {
        try {
          console.error(
            `[power-monitor-hub] '${event}' error reporter and logger failed`,
            error,
            reportError,
            logError,
          );
        } catch {
          // Last-resort stdio failure must not abort remaining powerMonitor subscribers.
        }
        return;
      }
    }
  }
  try {
    defaultLog.error?.(`powerMonitor '${event}' listener failed`, error);
  } catch (logError) {
    try {
      console.error(
        `[power-monitor-hub] '${event}' listener failed and logger threw`,
        error,
        logError,
      );
    } catch {
      // Last-resort stdio failure must not abort remaining powerMonitor subscribers.
    }
  }
}

/**
 * Subscribe to a `powerMonitor` event through the shared per-source hub.
 * Returns an idempotent `dispose()` callback.
 */
export function onPowerMonitorEvent<E extends PowerMonitorEventName>(
  event: E,
  listener: () => void,
  options?: PowerMonitorSubscribeOptions<E>,
): () => void {
  const target = (
    options && 'source' in options && options.source !== undefined
      ? options.source
      : readDefaultPowerMonitor()
  ) as PowerMonitorEventSource<PowerMonitorEventName> | null;

  if (!target || typeof target.on !== 'function') {
    return () => {};
  }

  let events = channelsBySource.get(target);
  let entry = events?.get(event);

  // If the underlying emitter was externally reset (e.g. `removeAllListeners()`
  // in a test teardown), discard the orphaned entry so stale subscribers do not
  // fire and the hub cleanly re-attaches a single native listener.
  if (entry && !isDispatchAttached(target, event, entry.dispatch)) {
    events!.delete(event);
    entry = undefined;
  }

  if (!entry) {
    const subscriptions = new Set<PowerMonitorSubscription>();
    const dispatch = (): void => {
      for (const sub of [...subscriptions]) {
        if (sub.disposed) continue;
        try {
          sub.listener();
        } catch (error) {
          reportSubscriberError(event, error, sub.onError);
        }
      }
    };
    // Attach before committing state so a throwing `source.on()` (e.g. before
    // app ready) never leaves a zombie entry cached for future subscribers.
    target.on(event, dispatch);
    if (!events) {
      events = new Map();
      channelsBySource.set(target, events);
    }
    entry = { dispatch, subscriptions };
    events.set(event, entry);
  }

  const subscription: PowerMonitorSubscription = {
    listener,
    disposed: false,
    onError: options?.onError
      ? (error, firedEvent) => options.onError!(error, firedEvent as E)
      : undefined,
  };
  entry.subscriptions.add(subscription);

  const channel = entry;
  const channelMap = events!;
  return (): void => {
    if (subscription.disposed) return;
    subscription.disposed = true;
    channel.subscriptions.delete(subscription);
    if (channel.subscriptions.size === 0 && channelMap.get(event) === channel) {
      channelMap.delete(event);
      if (channelMap.size === 0 && channelsBySource.get(target) === channelMap) {
        channelsBySource.delete(target);
      }
      detachNativeListener(target, event, channel.dispatch);
    }
  };
}

/**
 * EventEmitter-compatible `on` / `removeListener` / `off` adapter backed by
 * `onPowerMonitorEvent`, for modules that consume a `powerMonitor` port object.
 */
export function createSharedPowerMonitorAdapter<
  E extends PowerMonitorEventName = PowerMonitorEventName,
>(options?: PowerMonitorSubscribeOptions<E>): SharedPowerMonitorAdapter<E> {
  const disposers = new Map<E, Map<() => void, Array<() => void>>>();

  const remove = (event: E, listener: () => void): SharedPowerMonitorAdapter<E> => {
    const byListener = disposers.get(event);
    const stack = byListener?.get(listener);
    const dispose = stack?.pop();
    if (stack && stack.length === 0) {
      byListener!.delete(listener);
      if (byListener!.size === 0) {
        disposers.delete(event);
      }
    }
    dispose?.();
    return adapter;
  };

  const adapter: SharedPowerMonitorAdapter<E> = {
    on(event: E, listener: () => void): SharedPowerMonitorAdapter<E> {
      const dispose = onPowerMonitorEvent(event, listener, options);
      let byListener = disposers.get(event);
      if (!byListener) {
        byListener = new Map();
        disposers.set(event, byListener);
      }
      let stack = byListener.get(listener);
      if (!stack) {
        stack = [];
        byListener.set(listener, stack);
      }
      stack.push(dispose);
      return adapter;
    },
    off: remove,
    removeListener: remove,
  };

  return adapter;
}
