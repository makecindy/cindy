import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState, useSyncExternalStore } from "react";
import { mobileDebugLog } from "@/debug/mobileDebugLog";

const STORAGE_PREFIX = "cindy.mobile.onboarding.v1.";

export type MobileOnboardingRecord = "eligible" | "completed";
export type MobileOnboardingState = MobileOnboardingRecord | "none" | "loading";

const cache = new Map<string, MobileOnboardingRecord | null>();
const listeners = new Map<string, Set<() => void>>();
const inFlightReads = new Map<string, Promise<MobileOnboardingRecord | null>>();
const writeChains = new Map<string, Promise<void>>();
const versions = new Map<string, number>();

const ONBOARDING_ENTRY_PATHS = new Set(["", "index", "devices", "devices/index"]);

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
  return raw === "eligible" || raw === "completed" ? raw : null;
}

export function isMobileOnboardingEntrySegment(
  segments: readonly string[],
): boolean {
  return ONBOARDING_ENTRY_PATHS.has(segments.join("/"));
}

export function resolveMobileOnboardingRedirect(input: {
  initialized: boolean;
  isAuthenticated: boolean;
  onboardingState: MobileOnboardingState;
  segments: readonly string[];
  blockedByIntent: boolean;
}): "/onboarding" | "/" | null {
  if (
    !input.initialized ||
    !input.isAuthenticated ||
    input.onboardingState === "loading"
  ) {
    return null;
  }
  const inOnboarding = input.segments.join("/") === "onboarding";
  if (input.onboardingState === "eligible") {
    if (
      !inOnboarding &&
      !input.blockedByIntent &&
      isMobileOnboardingEntrySegment(input.segments)
    ) {
      return "/onboarding";
    }
    return null;
  }
  return inOnboarding ? "/" : null;
}

function enqueueWrite(
  accountId: string,
  operation: () => Promise<void>,
): Promise<void> {
  const previous = writeChains.get(accountId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(operation)
    .catch((err) => {
      mobileDebugLog("warn", "lifecycle", "mobile onboarding write failed", err);
    });
  writeChains.set(accountId, next);
  void next.finally(() => {
    if (writeChains.get(accountId) === next) writeChains.delete(accountId);
  });
  return next;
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
    let readFailed = false;
    const raw = await AsyncStorage.getItem(storageKey(accountId)).catch(
      (err) => {
        readFailed = true;
        mobileDebugLog("warn", "lifecycle", "mobile onboarding read failed", err);
        return null;
      },
    );
    if ((versions.get(accountId) ?? 0) !== startedVersion || cache.has(accountId)) {
      return cache.get(accountId) ?? null;
    }
    if (readFailed) {
      return null;
    }
    const record = parseRecord(raw);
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
  if (current === "completed" || current === "eligible") return;
  nextVersion(accountId);
  cache.set(accountId, "eligible");
  notify(accountId);
  await enqueueWrite(accountId, async () => {
    if (cache.get(accountId) !== "eligible") return;
    await AsyncStorage.setItem(storageKey(accountId), "eligible");
  });
}

export async function completeMobileOnboarding(
  accountId: string,
): Promise<void> {
  if (!accountId) return;
  nextVersion(accountId);
  cache.set(accountId, "completed");
  notify(accountId);
  await enqueueWrite(accountId, async () => {
    if (cache.get(accountId) !== "completed") return;
    await AsyncStorage.setItem(storageKey(accountId), "completed");
  });
}

function subscribeAccount(
  accountId: string | null,
  listener: () => void,
): () => void {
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
  if (!accountId) return "none";
  return cache.has(accountId) ? (cache.get(accountId) ?? "none") : "loading";
}

export function useMobileOnboardingState(
  accountId: string | null,
): MobileOnboardingState {
  const storeState = useSyncExternalStore(
    (listener) => subscribeAccount(accountId, listener),
    () => getAccountSnapshot(accountId),
    () => getAccountSnapshot(accountId),
  );
  const [failedAccount, setFailedAccount] = useState<string | null>(null);

  useEffect(() => {
    if (!accountId || cache.has(accountId)) return undefined;
    let cancelled = false;
    void readMobileOnboardingState(accountId).then(() => {
      if (!cancelled && !cache.has(accountId)) {
        setFailedAccount(accountId);
      }
    });
    return () => {
      cancelled = true;
      setFailedAccount((prev) => (prev === accountId ? null : prev));
    };
  }, [accountId]);

  if (!accountId) return "none";
  if (storeState !== "loading") return storeState;
  return failedAccount === accountId ? "none" : "loading";
}

export function resetMobileOnboardingStoreForTests(): void {
  cache.clear();
  listeners.clear();
  inFlightReads.clear();
  writeChains.clear();
  versions.clear();
}
