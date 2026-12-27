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
  isDestroyed?(): boolean;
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

function isSourceDestroyed(source: Partial<WebContentsEventSource> | null | undefined): boolean {
  if (!source || typeof source.isDestroyed !== 'function') return false;
  try {
    return source.isDestroyed() === true;
  } catch {
    return true;
  }
}

function teardownSourceChannels(
  source: WebContentsEventSource,
  events: Map<WebContentsHubEventName, WebContentsChannelEntry>,
): void {
  if (channelsBySource.get(source) === events) {
    channelsBySource.delete(source);
  }
  const entries = [...events.entries()];
  events.clear();
  for (const [channelEvent, channelEntry] of entries) {
    for (const sub of channelEntry.subscriptions) {
      sub.disposed = true;
    }
    channelEntry.subscriptions.clear();
    detachNativeListener(source, channelEvent, channelEntry.dispatch);
  }
}

function detachChannelIfUnused(
  source: WebContentsEventSource,
  events: Map<WebContentsHubEventName, WebContentsChannelEntry>,
  event: WebContentsHubEventName,
  channel: WebContentsChannelEntry,
): void {
  if (channel.subscriptions.size > 0 || events.get(event) !== channel) return;
  if (event === 'destroyed' && events.size > 1) return;
  events.delete(event);
  detachNativeListener(source, event, channel.dispatch);
  if (event !== 'destroyed' && events.size === 1) {
    const destroyedEntry = events.get('destroyed');
    if (destroyedEntry && destroyedEntry.subscriptions.size === 0) {
      events.delete('destroyed');
      detachNativeListener(source, 'destroyed', destroyedEntry.dispatch);
    }
  }
  if (events.size === 0 && channelsBySource.get(source) === events) {
    channelsBySource.delete(source);
  }
}

function ensureChannel(
  source: WebContentsEventSource,
  events: Map<WebContentsHubEventName, WebContentsChannelEntry>,
  event: WebContentsHubEventName,
): WebContentsChannelEntry {
  let entry = events.get(event);
  if (entry && !isDispatchAttached(source, event, entry.dispatch)) {
    for (const sub of entry.subscriptions) {
      sub.disposed = true;
    }
    entry.subscriptions.clear();
    events.delete(event);
    entry = undefined;
  }
  if (entry) return entry;

  const subscriptions = new Set<WebContentsSubscription>();
  const dispatch: WebContentsEventListener = (...args: unknown[]): void => {
    try {
      for (const sub of [...subscriptions]) {
        if (sub.disposed) continue;
        try {
          sub.listener(...args);
        } catch (error) {
          reportSubscriberError(event, error, sub.onError);
        }
      }
    } finally {
      if (event === 'destroyed') {
        teardownSourceChannels(source, events);
      }
    }
  };
  source.on(event, dispatch);
  entry = { dispatch, subscriptions };
  events.set(event, entry);
  return entry;
}

export function onWebContentsEvent(
  source: WebContentsEventSource | null | undefined,
  event: WebContentsHubEventName,
  listener: WebContentsEventListener,
  options?: WebContentsSubscribeOptions,
): () => void {
  if (!source || typeof source.on !== 'function' || isSourceDestroyed(source)) {
    return () => {};
  }

  let events = channelsBySource.get(source);
  const createdMap = !events;
  if (!events) {
    events = new Map();
  }

  let channel: WebContentsChannelEntry;
  try {
    channel = ensureChannel(source, events, event);
    if (createdMap) {
      channelsBySource.set(source, events);
    }
    if (event !== 'destroyed') {
      ensureChannel(source, events, 'destroyed');
    }
  } catch (error) {
    const existing = events.get(event);
    if (existing) {
      detachChannelIfUnused(source, events, event, existing);
    }
    if (events.size === 0 && channelsBySource.get(source) === events) {
      channelsBySource.delete(source);
    }
    throw error;
  }

  const subscription: WebContentsSubscription = {
    listener,
    disposed: false,
    onError: options?.onError,
  };
  channel.subscriptions.add(subscription);

  const channelMap = events;
  return (): void => {
    if (subscription.disposed) return;
    subscription.disposed = true;
    channel.subscriptions.delete(subscription);
    detachChannelIfUnused(source, channelMap, event, channel);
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
  if (!source || isSourceDestroyed(source)) return dispose;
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
  if (!source || isSourceDestroyed(source)) {
    return () => {};
  }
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
