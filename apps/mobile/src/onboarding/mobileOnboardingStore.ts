import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useSyncExternalStore } from 'react';

const STORAGE_PREFIX = 'cindy.mobile.onboarding.v1.';

export type MobileOnboardingRecord = 'eligible' | 'completed';
export type MobileOnboardingState = MobileOnboardingRecord | 'none' | 'loading';

const cache = new Map<string, MobileOnboardingRecord | null>();
const listeners = new Map<string, Set<() => void>>();
const inFlightReads = new Map<string, Promise<MobileOnboardingRecord | null>>();
const persistChains = new Map<string, Promise<void>>();
const versions = new Map<string, number>();

const ONBOARDING_ENTRY_PATHS = new Set(['', 'index', 'devices', 'devices/index']);

function storageKey(accountId: string): string {
  return STORAGE_PREFIX + encodeURIComponent(accountId);
}

function nextVersion(accountId: string): number {
  const next = (versions.get(accountId) ?? 0) + 1;
  versions.set(accountId, next);
  return next;
}

function notify(accountId: string): void {
  listeners.get(accountId)?.forEach((listener) => listener());
}

function parseRecord(raw: string | null): MobileOnboardingRecord | null {
  return raw === 'eligible' || raw === 'completed' ? raw : null;
}

function persistRecord(accountId: string, record: MobileOnboardingRecord): Promise<void> {
  const previous = persistChains.get(accountId) ?? Promise.resolve();
  const next = previous.then(async () => {
    if (cache.get(accountId) !== record) return;
    await AsyncStorage.setItem(storageKey(accountId), record).catch(() => undefined);
  });
  persistChains.set(accountId, next);
  return next.finally(() => {
    if (persistChains.get(accountId) === next) persistChains.delete(accountId);
  });
}

export function isMobileOnboardingEntrySegment(segments: readonly string[]): boolean {
  return ONBOARDING_ENTRY_PATHS.has(segments.join('/'));
}

export function resolveMobileOnboardingRedirect(input: {
  initialized: boolean;
  isAuthenticated: boolean;
  onboardingState: MobileOnboardingState;
  segments: readonly string[];
  blockedByIntent: boolean;
}): '/onboarding' | '/' | null {
  if (!input.initialized || !input.isAuthenticated || input.onboardingState === 'loading') {
    return null;
  }
  const inOnboarding = input.segments.join('/') === 'onboarding';
  if (input.onboardingState === 'eligible') {
    if (!inOnboarding && !input.blockedByIntent && isMobileOnboardingEntrySegment(input.segments)) {
      return '/onboarding';
    }
    return null;
  }
  return inOnboarding ? '/' : null;
}

export async function readMobileOnboardingState(
  accountId: string | null,
): Promise<MobileOnboardingRecord | null> {
  if (!accountId) return null;
  if (cache.has(accountId)) return cache.get(accountId) ?? null;
  const existing = inFlightReads.get(accountId);
  if (existing) return existing;
  const startedVersion = versions.get(accountId) ?? 0;
  const request = (async () => {
    let record: MobileOnboardingRecord | null;
    try {
      record = parseRecord(await AsyncStorage.getItem(storageKey(accountId)));
    } catch {
      if ((versions.get(accountId) ?? 0) !== startedVersion || cache.has(accountId)) {
        return cache.get(accountId) ?? null;
      }
      cache.set(accountId, null);
      notify(accountId);
      return null;
    }
    if ((versions.get(accountId) ?? 0) !== startedVersion || cache.has(accountId)) {
      return cache.get(accountId) ?? null;
    }
    cache.set(accountId, record);
    notify(accountId);
    return record;
  })().finally(() => {
    if (inFlightReads.get(accountId) === request) inFlightReads.delete(accountId);
  });
  inFlightReads.set(accountId, request);
  return request;
}

export async function markMobileOnboardingEligible(
  accountId: string,
): Promise<void> {
  if (!accountId) return;
  const existing = await readMobileOnboardingState(accountId);
  const current = cache.get(accountId) ?? existing;
  if (current === 'completed' || current === 'eligible') return;
  nextVersion(accountId);
  cache.set(accountId, 'eligible');
  notify(accountId);
  await persistRecord(accountId, 'eligible');
}

export async function completeMobileOnboarding(
  accountId: string,
): Promise<void> {
  if (!accountId) return;
  nextVersion(accountId);
  cache.set(accountId, 'completed');
  notify(accountId);
  await persistRecord(accountId, 'completed');
}

function subscribeAccount(accountId: string | null, listener: () => void): () => void {
  if (!accountId) return () => undefined;
  const accountListeners = listeners.get(accountId) ?? new Set<() => void>();
  accountListeners.add(listener);
  listeners.set(accountId, accountListeners);
  return () => {
    accountListeners.delete(listener);
    if (accountListeners.size === 0) listeners.delete(accountId);
  };
}

function getAccountSnapshot(accountId: string | null): MobileOnboardingState {
  if (!accountId) return 'none';
  return cache.has(accountId) ? (cache.get(accountId) ?? 'none') : 'loading';
}

export function useMobileOnboardingState(
  accountId: string | null,
): MobileOnboardingState {
  const state = useSyncExternalStore(
    (listener) => subscribeAccount(accountId, listener),
    () => getAccountSnapshot(accountId),
    () => getAccountSnapshot(accountId),
  );

  useEffect(() => {
    if (!accountId || cache.has(accountId)) return;
    void readMobileOnboardingState(accountId);
  }, [accountId]);

  return state;
}

export function resetMobileOnboardingStoreForTests(): void {
  cache.clear();
  listeners.clear();
  inFlightReads.clear();
  persistChains.clear();
  versions.clear();
}
