import AsyncStorage from '@react-native-async-storage/async-storage';

const STORAGE_KEY = 'cindy.mobile.analytics.consent';

const DEFAULT_ENABLED = true;

export interface AnalyticsConsentState {
  consent: boolean;
  enabled: boolean;
  enabledCustomized: boolean;
}

interface InternalState {
  consent: boolean;
  enabledOverride: boolean | null;
}

const EMPTY: InternalState = { consent: false, enabledOverride: null };

let state: InternalState = { ...EMPTY };
let hasStoredRecord: boolean | null = null;
let hydrated = false;
let hydratePromise: Promise<AnalyticsConsentState> | null = null;
const listeners = new Set<() => void>();

function toPublic(value: InternalState): AnalyticsConsentState {
  return {
    consent: value.consent,
    enabled: value.enabledOverride ?? DEFAULT_ENABLED,
    enabledCustomized: value.enabledOverride !== null,
  };
}

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
    }
  }
}

function parse(raw: string | null): { value: InternalState; stored: boolean } {
  if (raw == null) return { value: { ...EMPTY }, stored: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: { ...EMPTY }, stored: true };
    }
    const record = parsed as Record<string, unknown>;
    return {
      value: {
        consent: record.consent === true,
        enabledOverride: typeof record.enabled === 'boolean' ? record.enabled : null,
      },
      stored: true,
    };
  } catch {
    return { value: { ...EMPTY }, stored: true };
  }
}

function serialize(value: InternalState): string {
  const payload: Record<string, boolean> = { consent: value.consent };
  if (value.enabledOverride !== null) payload.enabled = value.enabledOverride;
  return JSON.stringify(payload);
}

let mutationQueue: Promise<void> = Promise.resolve();

function commit(update: (current: InternalState) => InternalState | null): Promise<void> {
  const run = mutationQueue.then(async () => {
    const next = update(state);
    if (next === null) return;
    await AsyncStorage.setItem(STORAGE_KEY, serialize(next));
    state = next;
    hasStoredRecord = true;
    hydrated = true;
    notifyListeners();
  });
  mutationQueue = run.catch(() => undefined);
  return run;
}

export function hydrateAnalyticsConsent(): Promise<AnalyticsConsentState> {
  if (hydrated) return Promise.resolve(toPublic(state));
  if (hydratePromise) return hydratePromise;
  hydratePromise = AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      const { value, stored } = parse(raw);
      state = value;
      hasStoredRecord = stored;
      hydrated = true;
      notifyListeners();
      return toPublic(state);
    })
    .catch(() => {
      state = { ...EMPTY };
      hasStoredRecord = true;
      hydrated = true;
      notifyListeners();
      return toPublic(state);
    })
    .finally(() => {
      hydratePromise = null;
    });
  return hydratePromise;
}

export function getAnalyticsConsentState(): AnalyticsConsentState {
  return hydrated ? toPublic(state) : toPublic(EMPTY);
}

export function isAnalyticsAllowed(): boolean {
  const current = getAnalyticsConsentState();
  return current.consent && current.enabled;
}

export async function readPrivacyConsentPermission(): Promise<'allowed' | 'denied' | 'unknown'> {
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(STORAGE_KEY);
  } catch {
    return 'unknown';
  }
  if (raw == null) return 'denied';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
    const consent = (parsed as Record<string, unknown>).consent;
    if (consent === true) return 'allowed';
    if (consent === false) return 'denied';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function subscribeAnalyticsConsent(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function acceptPrivacyConsent(): Promise<void> {
  await hydrateAnalyticsConsent();
  await commit((current) => (current.consent ? null : { ...current, consent: true }));
}

export async function setAnalyticsEnabled(enabled: boolean): Promise<void> {
  await hydrateAnalyticsConsent();
  await commit((current) =>
    current.enabledOverride === enabled ? null : { ...current, enabledOverride: enabled },
  );
}

export async function clearAnalyticsEnabledOverride(): Promise<void> {
  await hydrateAnalyticsConsent();
  await commit((current) =>
    current.enabledOverride === null ? null : { ...current, enabledOverride: null },
  );
}

export async function clearAnalyticsConsent(): Promise<void> {
  await hydrateAnalyticsConsent();
  await commit((current) => {
    if (current.consent) return { ...current, consent: false };
    if (hasStoredRecord === false) return { ...current };
    return null;
  });
}

export async function migrateExistingLoginAsConsented(): Promise<boolean> {
  await hydrateAnalyticsConsent();
  if (hasStoredRecord !== false) return false;
  let migrated = false;
  await commit((current) => {
    if (hasStoredRecord !== false) return null;
    migrated = true;
    return { ...current, consent: true };
  });
  return migrated;
}

export const __testing = {
  storageKey: STORAGE_KEY,
  async resetMemory(): Promise<void> {
    await mutationQueue.catch(() => undefined);
    state = { ...EMPTY };
    hasStoredRecord = null;
    hydrated = false;
    hydratePromise = null;
    mutationQueue = Promise.resolve();
    listeners.clear();
  },
};
