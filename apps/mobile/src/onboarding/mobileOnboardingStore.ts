import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";
import { mobileDebugLog } from "@/debug/mobileDebugLog";

const STORAGE_PREFIX = "cindy.mobile.onboarding.v1.";

export type MobileOnboardingRecord = "eligible" | "completed";
export type MobileOnboardingState = MobileOnboardingRecord | "none" | "loading";

const cache = new Map<string, MobileOnboardingRecord | null>();
const listeners = new Map<string, Set<() => void>>();
const writeChains = new Map<string, Promise<void>>();

function storageKey(accountId: string): string {
  return STORAGE_PREFIX + encodeURIComponent(accountId);
}

function notify(accountId: string): void {
  listeners.get(accountId)?.forEach((listener) => listener());
}

function parseRecord(raw: string | null): MobileOnboardingRecord | null {
  return raw === "eligible" || raw === "completed" ? raw : null;
}

function enqueueWrite(accountId: string, operation: () => Promise<void>): Promise<void> {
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
  let readFailed = false;
  const raw = await AsyncStorage.getItem(storageKey(accountId)).catch((err) => {
    readFailed = true;
    mobileDebugLog("warn", "lifecycle", "mobile onboarding read failed", err);
    return null;
  });
  if (cache.has(accountId)) return cache.get(accountId) ?? null;
  const record = parseRecord(raw);
  if (!readFailed) cache.set(accountId, record);
  return record;
}

export async function markMobileOnboardingEligible(
  accountId: string,
): Promise<void> {
  if (!accountId) return;
  const existing = await readMobileOnboardingState(accountId);
  const current = cache.get(accountId) ?? existing;
  if (current === "completed" || current === "eligible") return;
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
  cache.set(accountId, "completed");
  notify(accountId);
  await enqueueWrite(accountId, () =>
    AsyncStorage.setItem(storageKey(accountId), "completed"),
  );
}

export function useMobileOnboardingState(
  accountId: string | null,
): MobileOnboardingState {
  const [state, setState] = useState<MobileOnboardingState>(() => {
    if (!accountId) return "none";
    return cache.has(accountId) ? (cache.get(accountId) ?? "none") : "loading";
  });

  useEffect(() => {
    if (!accountId) {
      setState("none");
      return undefined;
    }
    let cancelled = false;
    const refresh = () => {
      if (!cancelled) setState(cache.get(accountId) ?? "none");
    };
    const accountListeners = listeners.get(accountId) ?? new Set<() => void>();
    accountListeners.add(refresh);
    listeners.set(accountId, accountListeners);
    setState(
      cache.has(accountId) ? (cache.get(accountId) ?? "none") : "loading",
    );
    void readMobileOnboardingState(accountId).then(() => refresh());
    return () => {
      cancelled = true;
      accountListeners.delete(refresh);
      if (accountListeners.size === 0) listeners.delete(accountId);
    };
  }, [accountId]);

  return state;
}
