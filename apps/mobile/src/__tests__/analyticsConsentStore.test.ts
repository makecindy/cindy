import { beforeEach, describe, expect, it, vi } from 'vitest';

const asyncStore = vi.hoisted(() => new Map<string, string>());
const getItem = vi.hoisted(() => vi.fn(async (key: string) => asyncStore.get(key) ?? null));
const setItem = vi.hoisted(() =>
  vi.fn(async (key: string, value: string) => {
    asyncStore.set(key, value);
  }),
);

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem,
    setItem,
    removeItem: vi.fn(async (key: string) => {
      asyncStore.delete(key);
    }),
  },
}));

import {
  __testing,
  acceptPrivacyConsent,
  clearAnalyticsConsent,
  clearAnalyticsEnabledOverride,
  getAnalyticsConsentState,
  hydrateAnalyticsConsent,
  isAnalyticsAllowed,
  migrateExistingLoginAsConsented,
  readPrivacyConsentPermission,
  setAnalyticsEnabled,
  subscribeAnalyticsConsent,
} from '@/analytics/analyticsConsentStore';

const KEY = __testing.storageKey;

function stored(): Record<string, unknown> {
  return JSON.parse(asyncStore.get(KEY) ?? '{}');
}

beforeEach(async () => {
  await __testing.resetMemory();
  asyncStore.clear();
  getItem.mockImplementation(async (key: string) => asyncStore.get(key) ?? null);
  setItem.mockImplementation(async (key: string, value: string) => {
    asyncStore.set(key, value);
  });
});

describe('mobile analytics consent store', () => {
  it('starts unconsented on a fresh install', async () => {
    await hydrateAnalyticsConsent();

    expect(getAnalyticsConsentState()).toEqual({
      consent: false,
      enabled: true,
      enabledCustomized: false,
    });
    expect(isAnalyticsAllowed()).toBe(false);
  });

  it('reports not-allowed before hydration completes', () => {
    expect(isAnalyticsAllowed()).toBe(false);
  });

  it('allows reporting only after consent, and persists it', async () => {
    await acceptPrivacyConsent();

    expect(isAnalyticsAllowed()).toBe(true);
    expect(stored()).toEqual({ consent: true });
  });

  it('records consent without fabricating an enabled override', async () => {
    await acceptPrivacyConsent();

    expect(stored()).not.toHaveProperty('enabled');
    expect(getAnalyticsConsentState().enabledCustomized).toBe(false);
    expect(getAnalyticsConsentState().enabled).toBe(true);
  });

  it('writes an override once the user actually touches the toggle', async () => {
    await acceptPrivacyConsent();
    await setAnalyticsEnabled(false);

    expect(stored()).toEqual({ consent: true, enabled: false });
    expect(getAnalyticsConsentState()).toEqual({
      consent: true,
      enabled: false,
      enabledCustomized: true,
    });
    expect(isAnalyticsAllowed()).toBe(false);

    await setAnalyticsEnabled(true);
    expect(stored()).toEqual({ consent: true, enabled: true });
    expect(isAnalyticsAllowed()).toBe(true);
  });

  it('does not publish the new state when persistence fails', async () => {
    await acceptPrivacyConsent();
    setItem.mockRejectedValueOnce(new Error('storage full'));
    const seen: boolean[] = [];
    const unsubscribe = subscribeAnalyticsConsent(() => {
      seen.push(true);
    });

    await expect(setAnalyticsEnabled(false)).rejects.toThrow('storage full');

    expect(getAnalyticsConsentState().enabled).toBe(true);
    expect(seen).toHaveLength(0);
    unsubscribe();
  });

  it('migrates an existing signed-in user when the device has no record yet', async () => {
    await expect(migrateExistingLoginAsConsented()).resolves.toBe(true);
    expect(isAnalyticsAllowed()).toBe(true);
  });

  it('does not migrate when the device already has a record', async () => {
    asyncStore.set(KEY, JSON.stringify({ consent: false, enabled: false }));

    await expect(migrateExistingLoginAsConsented()).resolves.toBe(false);
    expect(isAnalyticsAllowed()).toBe(false);
  });

  it('does not migrate twice', async () => {
    await expect(migrateExistingLoginAsConsented()).resolves.toBe(true);
    await expect(migrateExistingLoginAsConsented()).resolves.toBe(false);
  });

  it.each([
    ['corrupted json', '{not json'],
    ['a bare literal', 'true'],
    ['a number', '42'],
    ['an array', '[{"consent":true}]'],
  ])('treats %s as an existing record, not a missing one', async (_label, raw) => {
    asyncStore.set(KEY, raw);

    await hydrateAnalyticsConsent();
    expect(isAnalyticsAllowed()).toBe(false);
    await expect(migrateExistingLoginAsConsented()).resolves.toBe(false);
  });

  it('fails closed when storage read throws', async () => {
    getItem.mockRejectedValueOnce(new Error('storage unavailable'));

    await hydrateAnalyticsConsent();

    expect(isAnalyticsAllowed()).toBe(false);
    await expect(migrateExistingLoginAsConsented()).resolves.toBe(false);
  });

  it('clears consent on logout so the next launch starts unconsented', async () => {
    await acceptPrivacyConsent();
    expect(isAnalyticsAllowed()).toBe(true);

    await clearAnalyticsConsent();

    expect(isAnalyticsAllowed()).toBe(false);
    expect(stored()).toEqual({ consent: false });
  });

  it('never migrates again after a logout revoked consent — even via SSO next launch', async () => {
    await acceptPrivacyConsent();
    await clearAnalyticsConsent();

    await expect(migrateExistingLoginAsConsented()).resolves.toBe(false);
    expect(isAnalyticsAllowed()).toBe(false);
  });

  it('leaves a tombstone even when a never-consented (SSO) user logs out', async () => {
    await hydrateAnalyticsConsent();
    expect(isAnalyticsAllowed()).toBe(false);

    await clearAnalyticsConsent();

    expect(stored()).toEqual({ consent: false });
    await expect(migrateExistingLoginAsConsented()).resolves.toBe(false);
  });

  it('keeps an explicit opt-out across logout', async () => {
    await acceptPrivacyConsent();
    await setAnalyticsEnabled(false);

    await clearAnalyticsConsent();

    expect(getAnalyticsConsentState()).toEqual({
      consent: false,
      enabled: false,
      enabledCustomized: true,
    });
    expect(stored()).toEqual({ consent: false, enabled: false });

    await acceptPrivacyConsent();
    expect(isAnalyticsAllowed()).toBe(false);
  });

  it('serializes concurrent writes instead of letting them overwrite each other', async () => {
    await acceptPrivacyConsent();

    await Promise.all([setAnalyticsEnabled(false), clearAnalyticsConsent()]);

    expect(stored()).toEqual({ consent: false, enabled: false });
    expect(getAnalyticsConsentState()).toEqual({
      consent: false,
      enabled: false,
      enabledCustomized: true,
    });
    expect(isAnalyticsAllowed()).toBe(false);
  });

  it('re-checks the record state after queueing so migration cannot double-write', async () => {
    await Promise.all([migrateExistingLoginAsConsented(), acceptPrivacyConsent()]);

    expect(stored()).toEqual({ consent: true });
  });

  it('restores default-following when the override is cleared', async () => {
    await acceptPrivacyConsent();
    await setAnalyticsEnabled(false);
    expect(getAnalyticsConsentState().enabledCustomized).toBe(true);

    await clearAnalyticsEnabledOverride();

    expect(stored()).toEqual({ consent: true });
    expect(getAnalyticsConsentState()).toEqual({
      consent: true,
      enabled: true,
      enabledCustomized: false,
    });
  });
});

describe('privacy consent permission for diagnostics', () => {
  it('reports allowed, denied or unknown without treating read failures as refusal', async () => {
    expect(await readPrivacyConsentPermission()).toBe('denied');
    await acceptPrivacyConsent();
    expect(await readPrivacyConsentPermission()).toBe('allowed');
    asyncStore.set(KEY, JSON.stringify({ consent: false }));
    expect(await readPrivacyConsentPermission()).toBe('denied');
    asyncStore.set(KEY, '{broken');
    expect(await readPrivacyConsentPermission()).toBe('unknown');
    getItem.mockRejectedValueOnce(new Error('storage unavailable'));
    expect(await readPrivacyConsentPermission()).toBe('unknown');
  });
});
