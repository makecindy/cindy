import { createLogger } from './logger.js';

const defaultLog = createLogger('webcontents-event-hub');

export type WebContentsHubEventName =
  | 'did-start-navigation'
  | 'render-process-gone'
  | 'did-navigate'
  | 'did-frame-navigate'
  | 'did-fail-provisional-load'
  | 'did-fail-load'
  | 'did-stop-loading'
  | 'destroyed';

export type WebContentsEventListener = (...args: any[]) => void;

export interface WebContentsEventSource {
  on(event: any, listener: (...args: any[]) => void): unknown;
  removeListener?(event: any, listener: (...args: any[]) => void): unknown;
  off?(event: any, listener: (...args: any[]) => void): unknown;
  listeners?(event: any): ReadonlyArray<unknown>;
  rawListeners?(event: any): ReadonlyArray<unknown>;
}

export interface WebContentsSubscribeOptions {
  onError?: (error: unknown, event: WebContentsHubEventName) => void;
}

interface WebContentsSubscription {
  listener: WebContentsEventListener;
  disposed: boolean;
  onError?: (error: unknown, event: WebContentsHubEventName) => void;
}

interface WebContentsChannelEntry {
  dispatch: WebContentsEventListener;
  subscriptions: Set<WebContentsSubscription>;
}

const channelsBySource = new WeakMap<
  object,
  Map<WebContentsHubEventName, WebContentsChannelEntry>
>();

function isDispatchAttached(
  target: WebContentsEventSource,
  event: WebContentsHubEventName,
  dispatch: WebContentsEventListener,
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
  target: Partial<WebContentsEventSource>,
  event: WebContentsHubEventName,
  dispatch: WebContentsEventListener,
): void {
  if (typeof target.removeListener === 'function') {
    target.removeListener(event, dispatch);
  } else if (typeof target.off === 'function') {
    target.off(event, dispatch);
  }
}

function reportSubscriberError(
  event: WebContentsHubEventName,
  error: unknown,
  onError?: (error: unknown, event: WebContentsHubEventName) => void,
): void {
  if (onError) {
    try {
      onError(error, event);
      return;
    } catch (reportError) {
      try {
        defaultLog.error?.(`webContents '${event}' error reporter failed`, {
          error,
          reportError,
        });
        return;
      } catch {
        return;
      }
    }
  }
  try {
    defaultLog.error?.(`webContents '${event}' listener failed`, error);
  } catch {
  }
}

export function onWebContentsEvent(
  source: WebContentsEventSource | null | undefined,
  event: WebContentsHubEventName,
  listener: WebContentsEventListener,
  options?: WebContentsSubscribeOptions,
): () => void {
  if (!source || typeof source.on !== 'function') {
    return () => {};
  }

  let events = channelsBySource.get(source);
  let entry = events?.get(event);

  if (entry && !isDispatchAttached(source, event, entry.dispatch)) {
    events!.delete(event);
    entry = undefined;
  }

  if (!entry) {
    const subscriptions = new Set<WebContentsSubscription>();
    const dispatch: WebContentsEventListener = (...args: unknown[]): void => {
      for (const sub of [...subscriptions]) {
        if (sub.disposed) continue;
        try {
          sub.listener(...args);
        } catch (error) {
          reportSubscriberError(event, error, sub.onError);
        }
      }
    };
    source.on(event, dispatch);
    if (!events) {
      events = new Map();
      channelsBySource.set(source, events);
    }
    entry = { dispatch, subscriptions };
    events.set(event, entry);
  }

  const subscription: WebContentsSubscription = {
    listener,
    disposed: false,
    onError: options?.onError,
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
      if (channelMap.size === 0 && channelsBySource.get(source) === channelMap) {
        channelsBySource.delete(source);
      }
      detachNativeListener(source, event, channel.dispatch);
    }
  };
}

type OnceEventSource = Partial<WebContentsEventSource> & {
  once?(event: any, listener: WebContentsEventListener): unknown;
};

function supportsOn(source: OnceEventSource): source is WebContentsEventSource {
  return typeof source.on === 'function';
}

export function onceWebContentsEvent(
  source: OnceEventSource | null | undefined,
  event: WebContentsHubEventName,
  listener: WebContentsEventListener,
  options?: WebContentsSubscribeOptions,
): () => void {
  let dispose: () => void = () => {};
  let fired = false;
  if (!source) return dispose;
  if (!supportsOn(source)) {
    if (typeof source.once !== 'function') return dispose;
    const invoke = (...args: unknown[]) => {
      if (fired) return;
      fired = true;
      listener(...args);
    };
    source.once(event, invoke);
    return () => {
      if (fired) return;
      fired = true;
      detachNativeListener(source, event, invoke);
    };
  }
  dispose = onWebContentsEvent(
    source,
    event,
    (...args: unknown[]) => {
      if (fired) return;
      fired = true;
      dispose();
      listener(...args);
    },
    options,
  );
  return dispose;
}

export function subscribeWebContentsEvents(
  source: WebContentsEventSource,
  ...bindings: [event: WebContentsHubEventName, listener: WebContentsEventListener, mode?: 'once'][]
): () => void {
  const disposers: Array<() => void> = [];
  const dispose = () => {
    for (const off of disposers.splice(0)) off();
  };
  try {
    for (const [event, listener, mode] of bindings) {
      const subscribe = mode === 'once' ? onceWebContentsEvent : onWebContentsEvent;
      disposers.push(subscribe(source, event, listener));
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
