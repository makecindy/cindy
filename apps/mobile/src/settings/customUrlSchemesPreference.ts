import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useSyncExternalStore } from 'react';
import {
  normalizeCustomUrlSchemeAllowlist,
  validateCustomUrlSchemeInput,
} from '@cindy/maker-shared/custom-url-scheme';

const STORAGE_KEY = 'cindy.mobile.custom-url-schemes.v1';

export interface MobileCustomUrlSchemesSnapshot {
  ready: boolean;
  schemes: string[];
}

export interface MobileAddCustomUrlSchemeResult {
  ok: boolean;
  scheme?: string;
  schemes: string[];
  reason?: 'invalid' | 'blocked';
}

const initial: MobileCustomUrlSchemesSnapshot = { ready: false, schemes: [] };
let snapshot: MobileCustomUrlSchemesSnapshot = initial;
let loaded: Promise<string[]> | undefined;
let revision = 0;
let writes = Promise.resolve();
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => snapshot;

export function loadMobileCustomUrlSchemes(): Promise<string[]> {
  if (!loaded) {
    const startedAt = revision;
    loaded = AsyncStorage.getItem(STORAGE_KEY)
      .then((raw) => {
        if (startedAt !== revision) return snapshot.schemes;
        let parsed: unknown = [];
        if (raw) {
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = [];
          }
        }
        const schemes = normalizeCustomUrlSchemeAllowlist(parsed);
        snapshot = { ready: true, schemes };
        notify();
        return schemes;
      })
      .catch(() => {
        if (startedAt === revision) {
          snapshot = { ...initial, ready: true };
          loaded = undefined;
          notify();
        }
        return snapshot.schemes;
      });
  }
  return loaded;
}

export async function isMobileCustomUrlSchemeAllowed(scheme: string): Promise<boolean> {
  const validated = validateCustomUrlSchemeInput(scheme);
  if (!validated.ok) return false;
  const schemes = await loadMobileCustomUrlSchemes();
  return schemes.includes(validated.scheme);
}

async function persistSchemes(next: string[]): Promise<void> {
  revision += 1;
  loaded = Promise.resolve(next);
  snapshot = { ready: true, schemes: next };
  notify();
  const write = writes
    .catch(() => undefined)
    .then(async () => {
      if (next.length === 0) {
        await AsyncStorage.removeItem(STORAGE_KEY);
      } else {
        await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      }
    });
  writes = write;
  return write;
}

export async function addMobileAllowedCustomUrlScheme(
  input: string,
): Promise<MobileAddCustomUrlSchemeResult> {
  const current = await loadMobileCustomUrlSchemes();
  const validated = validateCustomUrlSchemeInput(input);
  if (!validated.ok) {
    return { ok: false, schemes: current, reason: validated.reason };
  }
  const next = normalizeCustomUrlSchemeAllowlist([...current, validated.scheme]);
  await persistSchemes(next);
  return { ok: true, scheme: validated.scheme, schemes: next };
}

export async function removeMobileAllowedCustomUrlScheme(input: string): Promise<string[]> {
  const current = await loadMobileCustomUrlSchemes();
  const normalizedTarget = input.trim().replace(/:\/\/$/, '').replace(/:$/, '').toLowerCase();
  const next = current.filter((scheme) => scheme !== normalizedTarget);
  await persistSchemes(next);
  return next;
}

export function useMobileCustomUrlSchemes(): MobileCustomUrlSchemesSnapshot {
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    void loadMobileCustomUrlSchemes();
  }, []);
  return value;
}

export const __testing = {
  storageKey: STORAGE_KEY,
  reset() {
    snapshot = initial;
    loaded = undefined;
    revision = 0;
    writes = Promise.resolve();
    listeners.clear();
  },
};
