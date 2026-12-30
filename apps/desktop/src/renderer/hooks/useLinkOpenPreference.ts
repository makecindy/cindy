import { useCallback, useEffect, useState } from 'react';

export type LinkOpenPreference = 'sidebar' | 'external';
export type LinkOpenKind = 'web' | 'local';

const LEGACY_STORAGE_KEY = 'chat.linkOpenPreference';

const STORAGE_KEYS: Record<LinkOpenKind, string> = {
  web: 'chat.webLinkOpenPreference',
  local: 'chat.localLinkOpenPreference',
};

export const LINK_OPEN_DEFAULTS: Record<LinkOpenKind, LinkOpenPreference> = {
  web: 'external',
  local: 'sidebar',
};

function parsePreference(raw: string | null): LinkOpenPreference | null {
  return raw === 'sidebar' || raw === 'external' ? raw : null;
}

function hostnameOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

function isIPv4Loopback(host: string): boolean {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  return match.slice(1).every((octet) => Number(octet) <= 255);
}

export function isLocalOpenUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'file:') return true;
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = hostnameOf(parsed);
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host === '::1') return true;
    return isIPv4Loopback(host);
  } catch {
    return false;
  }
}

const storeKey = Symbol.for('cindy.linkOpenPreference.store');
const host = typeof window === 'undefined' ? undefined :
  window as Window & { [storeKey]?: { memoryValue: Record<LinkOpenKind, LinkOpenPreference | null>; listeners: Set<() => void> } };
const memoryValue: Record<LinkOpenKind, LinkOpenPreference | null> = host?.[storeKey]?.memoryValue ?? {
  web: null,
  local: null,
};

let legacyMigrated = false;

function migrateLegacyIfNeeded(): void {
  if (legacyMigrated) return;
  legacyMigrated = true;
  try {
    const legacy = parsePreference(localStorage.getItem(LEGACY_STORAGE_KEY));
    if (!legacy) return;
    (['web', 'local'] as const).forEach((kind) => {
      if (localStorage.getItem(STORAGE_KEYS[kind])) return;
      if (legacy !== LINK_OPEN_DEFAULTS[kind]) {
        localStorage.setItem(STORAGE_KEYS[kind], legacy);
      }
    });
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
  }
}

function clearDefaultOverride(kind: LinkOpenKind): void {
  try {
    localStorage.removeItem(STORAGE_KEYS[kind]);
  } catch {
  }
}

export function getLinkOpenPreference(kind: LinkOpenKind): LinkOpenPreference {
  migrateLegacyIfNeeded();
  if (memoryValue[kind] !== null) return memoryValue[kind];
  try {
    const parsed = parsePreference(localStorage.getItem(STORAGE_KEYS[kind]));
    if (parsed === LINK_OPEN_DEFAULTS[kind]) {
      clearDefaultOverride(kind);
      return (memoryValue[kind] = parsed);
    }
    if (parsed) return (memoryValue[kind] = parsed);
  } catch {
  }
  return LINK_OPEN_DEFAULTS[kind];
}

export function getLinkOpenPreferenceForUrl(url: string): LinkOpenPreference {
  return getLinkOpenPreference(isLocalOpenUrl(url) ? 'local' : 'web');
}

const listeners = host?.[storeKey]?.listeners ?? new Set<() => void>();

function notifyListeners(): void {
  listeners.forEach((fn) => fn());
}

if (host && !host[storeKey]) {
  host[storeKey] = { memoryValue, listeners };
  host.addEventListener('storage', ({ key, newValue, storageArea }) => {
    if (storageArea && storageArea !== host.localStorage) return;
    const kinds = (['web', 'local'] as const).filter((kind) => key === null || key === STORAGE_KEYS[kind]);
    for (const kind of kinds) memoryValue[kind] = parsePreference(newValue) ?? LINK_OPEN_DEFAULTS[kind];
    if (kinds.length > 0) notifyListeners();
  });
}

export function useLinkOpenPreference(kind: LinkOpenKind): {
  preference: LinkOpenPreference;
  isCustomized: boolean;
  setPreference: (next: LinkOpenPreference) => void;
} {
  const [preference, setState] = useState<LinkOpenPreference>(() => getLinkOpenPreference(kind));

  const setPreference = useCallback(
    (next: LinkOpenPreference) => {
      memoryValue[kind] = next;
      setState(next);
      try {
        if (next === LINK_OPEN_DEFAULTS[kind]) {
          localStorage.removeItem(STORAGE_KEYS[kind]);
        } else {
          localStorage.setItem(STORAGE_KEYS[kind], next);
        }
      } catch {
      }
      notifyListeners();
    },
    [kind],
  );

  useEffect(() => {
    const sync = () => setState(getLinkOpenPreference(kind));
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, [kind]);

  return {
    preference,
    isCustomized: preference !== LINK_OPEN_DEFAULTS[kind],
    setPreference,
  };
}

export function _resetLinkOpenPreferenceForTests(): void {
  memoryValue.web = null;
  memoryValue.local = null;
  legacyMigrated = false;
  listeners.clear();
}
