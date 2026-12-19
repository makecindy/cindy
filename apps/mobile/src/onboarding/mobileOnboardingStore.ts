import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";

const STORAGE_PREFIX = "cindy.mobile.onboarding.v1.";

export type MobileOnboardingRecord = "eligible" | "completed";
export type MobileOnboardingState = MobileOnboardingRecord | "none" | "loading";

const cache = new Map<string, MobileOnboardingRecord | null>();
const listeners = new Map<string, Set<() => void>>();

function storageKey(accountId: string): string {
  return STORAGE_PREFIX + encodeURIComponent(accountId);
}

function notify(accountId: string): void {
  listeners.get(accountId)?.forEach((listener) => listener());
}

function parseRecord(raw: string | null): MobileOnboardingRecord | null {
  return raw === "eligible" || raw === "completed" ? raw : null;
}

export async function readMobileOnboardingState(
  accountId: string | null,
): Promise<MobileOnboardingRecord | null> {
  if (!accountId) return null;
  if (cache.has(accountId)) return cache.get(accountId) ?? null;
  const record = parseRecord(
    await AsyncStorage.getItem(storageKey(accountId)).catch(() => null),
  );
  cache.set(accountId, record);
  return record;
}

export async function markMobileOnboardingEligible(
  accountId: string,
): Promise<void> {
  if (!accountId) return;
  const existing = await readMobileOnboardingState(accountId);
  if (existing === "completed" || existing === "eligible") return;
  cache.set(accountId, "eligible");
  notify(accountId);
  await AsyncStorage.setItem(storageKey(accountId), "eligible").catch(
    () => undefined,
  );
}

export async function completeMobileOnboarding(
  accountId: string,
): Promise<void> {
  if (!accountId) return;
  cache.set(accountId, "completed");
  notify(accountId);
  await AsyncStorage.setItem(storageKey(accountId), "completed").catch(
    () => undefined,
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
