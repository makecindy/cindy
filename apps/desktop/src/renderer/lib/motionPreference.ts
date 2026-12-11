import {
  DEFAULT_APPEARANCE_SETTINGS,
  isMotionPreference,
  type AppearanceSettings,
  type MotionPreference,
} from '../../shared/appearanceSettings';

export const MOTION_PREFERENCE_DATASET_KEY = 'motionPreference';

type ReducedMotionQueryKind = 'reduce' | 'no-preference';
type MediaChangeListener = EventListenerOrEventListenerObject;

const REDUCED_MOTION_QUERY_RE = /^\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)$/i;

interface ProxyEntry {
  notifyPreferenceChange: () => void;
}

interface InstalledShim {
  dispose: () => void;
}

const installedShims = new WeakMap<Window, InstalledShim>();
const activeMediaProxies = new Set<ProxyEntry>();
const preferenceListeners = new Set<(preference: MotionPreference) => void>();

let currentPreference: MotionPreference = DEFAULT_APPEARANCE_SETTINGS.motionPreference;

function normalizeMotionPreference(value: unknown): MotionPreference {
  return isMotionPreference(value) ? value : DEFAULT_APPEARANCE_SETTINGS.motionPreference;
}

function parseReducedMotionQuery(query: string): ReducedMotionQueryKind | null {
  const match = REDUCED_MOTION_QUERY_RE.exec(query.trim());
  if (!match) return null;
  return match[1]!.toLowerCase() as ReducedMotionQueryKind;
}

export function resolveReducedMotionMatches(
  kind: ReducedMotionQueryKind,
  nativeMatches: boolean,
  preference: MotionPreference = currentPreference,
): boolean {
  if (preference === 'always') return kind === 'no-preference';
  if (preference === 'reduce') return kind === 'reduce';
  return nativeMatches;
}

function createMediaChangeEvent(media: string, matches: boolean): MediaQueryListEvent {
  if (typeof MediaQueryListEvent === 'function') {
    try {
      return new MediaQueryListEvent('change', { media, matches });
    } catch {
    }
  }
  return { type: 'change', media, matches } as MediaQueryListEvent;
}

function invokeListener(
  listener: MediaChangeListener,
  target: MediaQueryList,
  event: MediaQueryListEvent,
): void {
  if (typeof listener === 'function') {
    listener.call(target, event);
  } else if (listener && typeof listener.handleEvent === 'function') {
    listener.handleEvent(event);
  }
}

function createProxiedMediaQueryList(
  nativeMql: MediaQueryList,
  kind: ReducedMotionQueryKind,
): MediaQueryList {
  const listeners = new Map<MediaChangeListener, { once: boolean; cleanupSignal?: () => void }>();
  let onchangeHandler: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null = null;
  let lastMatches = resolveReducedMotionMatches(kind, nativeMql.matches);
  let attached = false;

  const hasSubscribers = (): boolean => listeners.size > 0 || onchangeHandler !== null;

  const removeListenerRecord = (listener: MediaChangeListener): void => {
    const existing = listeners.get(listener);
    if (!existing) return;
    existing.cleanupSignal?.();
    listeners.delete(listener);
  };

  const emitIfChanged = (): void => {
    const nextMatches = resolveReducedMotionMatches(kind, nativeMql.matches);
    if (nextMatches === lastMatches) return;
    lastMatches = nextMatches;
    const event = createMediaChangeEvent(nativeMql.media, nextMatches);
    if (onchangeHandler) {
      onchangeHandler.call(proxy, event);
    }
    const snapshot = [...listeners.entries()];
    for (const [listener, opts] of snapshot) {
      if (!listeners.has(listener)) continue;
      if (opts.once) removeListenerRecord(listener);
      invokeListener(listener, proxy, event);
    }
    syncSubscription();
  };

  const nativeHandler = (): void => {
    emitIfChanged();
  };

  const entry: ProxyEntry = {
    notifyPreferenceChange: emitIfChanged,
  };

  const syncSubscription = (): void => {
    const needed = hasSubscribers();
    if (needed === attached) return;
    attached = needed;
    if (needed) {
      lastMatches = resolveReducedMotionMatches(kind, nativeMql.matches);
      activeMediaProxies.add(entry);
      if (typeof nativeMql.addEventListener === 'function') {
        nativeMql.addEventListener('change', nativeHandler);
      } else if (typeof nativeMql.addListener === 'function') {
        nativeMql.addListener(nativeHandler);
      }
    } else {
      activeMediaProxies.delete(entry);
      if (typeof nativeMql.removeEventListener === 'function') {
        nativeMql.removeEventListener('change', nativeHandler);
      } else if (typeof nativeMql.removeListener === 'function') {
        nativeMql.removeListener(nativeHandler);
      }
    }
  };

  const proxy: MediaQueryList = {
    get media() {
      return nativeMql.media;
    },
    get matches() {
      return resolveReducedMotionMatches(kind, nativeMql.matches);
    },
    get onchange() {
      return onchangeHandler;
    },
    set onchange(handler) {
      onchangeHandler = typeof handler === 'function' ? handler : null;
      syncSubscription();
    },
    addEventListener(type: string, listener: MediaChangeListener | null, options?: boolean | AddEventListenerOptions) {
      if (type !== 'change' || !listener) return;
      const optionObj = typeof options === 'object' && options !== null ? options : null;
      const signal = optionObj?.signal;
      if (signal?.aborted) return;
      removeListenerRecord(listener);
      const once = Boolean(optionObj?.once);
      let cleanupSignal: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          removeListenerRecord(listener);
          syncSubscription();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupSignal = () => signal.removeEventListener('abort', onAbort);
      }
      listeners.set(listener, { once, cleanupSignal });
      syncSubscription();
    },
    removeEventListener(type: string, listener: MediaChangeListener | null) {
      if (type !== 'change' || !listener) return;
      removeListenerRecord(listener);
      syncSubscription();
    },
    addListener(listener: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null) {
      if (!listener) return;
      removeListenerRecord(listener as MediaChangeListener);
      listeners.set(listener as MediaChangeListener, { once: false });
      syncSubscription();
    },
    removeListener(listener: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null) {
      if (!listener) return;
      removeListenerRecord(listener as MediaChangeListener);
      syncSubscription();
    },
    dispatchEvent(event: Event) {
      if (event.type !== 'change') return true;
      const mediaEvent = event as MediaQueryListEvent;
      if (onchangeHandler) onchangeHandler.call(proxy, mediaEvent);
      for (const [listener, opts] of [...listeners.entries()]) {
        if (!listeners.has(listener)) continue;
        if (opts.once) removeListenerRecord(listener);
        invokeListener(listener, proxy, mediaEvent);
      }
      syncSubscription();
      return !event.defaultPrevented;
    },
  };

  return proxy;
}

export function getMotionPreference(): MotionPreference {
  return currentPreference;
}

export function subscribeMotionPreference(
  listener: (preference: MotionPreference) => void,
): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

export function applyMotionPreferenceToDocument(
  doc: Document | null | undefined,
  preference: MotionPreference,
): void {
  const root = doc?.documentElement;
  if (!root) return;
  if (preference === 'system') {
    delete root.dataset[MOTION_PREFERENCE_DATASET_KEY];
  } else {
    root.dataset[MOTION_PREFERENCE_DATASET_KEY] = preference;
  }
}

export function applyMotionPreference(
  rawPreference: MotionPreference | undefined,
  targetDocument: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): MotionPreference {
  const next = normalizeMotionPreference(rawPreference);
  applyMotionPreferenceToDocument(targetDocument, next);
  if (next === currentPreference) return next;
  currentPreference = next;
  for (const listener of [...preferenceListeners]) {
    listener(next);
  }
  for (const entry of [...activeMediaProxies]) {
    entry.notifyPreferenceChange();
  }
  return next;
}

export function installMotionPreferenceMatchMediaShim(
  targetWindow: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): () => void {
  if (!targetWindow || typeof targetWindow.matchMedia !== 'function') {
    return () => {};
  }
  const existing = installedShims.get(targetWindow);
  if (existing) return existing.dispose;

  const originalMatchMedia = targetWindow.matchMedia.bind(targetWindow);
  const wrappedMatchMedia: typeof targetWindow.matchMedia = (query: string) => {
    const nativeMql = originalMatchMedia(query);
    const kind = parseReducedMotionQuery(query);
    if (!kind) return nativeMql;
    return createProxiedMediaQueryList(nativeMql, kind);
  };

  targetWindow.matchMedia = wrappedMatchMedia;
  const dispose = () => {
    if (targetWindow.matchMedia === wrappedMatchMedia) {
      targetWindow.matchMedia = originalMatchMedia;
    }
    installedShims.delete(targetWindow);
  };
  installedShims.set(targetWindow, { dispose });
  return dispose;
}

interface AppearanceMotionBridge {
  getSync?: () => AppearanceSettings | null;
  onChanged?: (callback: (settings: AppearanceSettings) => void) => () => void;
}

export function installMotionPreferenceRuntime(
  bridge: AppearanceMotionBridge | undefined =
    typeof window !== 'undefined' ? window.electronAPI?.appearanceSettings : undefined,
  targetWindow: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): () => void {
  const disposeShim = installMotionPreferenceMatchMediaShim(targetWindow);
  const targetDoc = targetWindow?.document;
  applyMotionPreference(bridge?.getSync?.()?.motionPreference, targetDoc);
  const stopChanged =
    bridge?.onChanged?.((settings) => {
      applyMotionPreference(settings.motionPreference, targetDoc);
    }) ?? (() => {});
  return () => {
    stopChanged();
    disposeShim();
  };
}
