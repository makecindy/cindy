import { beforeEach, describe, expect, it, vi } from 'vitest';

const initializeTapdb = vi.fn();
const setTapdbUserId = vi.fn();
const clearNativeTapdbUser = vi.fn();

const asyncStore = vi.hoisted(() => new Map<string, string>());

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => asyncStore.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      asyncStore.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      asyncStore.delete(key);
    }),
  },
}));

const CONSENT_KEY = 'cindy.mobile.analytics.consent';

beforeEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  asyncStore.clear();
  initializeTapdb.mockReset();
  setTapdbUserId.mockReset();
  clearNativeTapdbUser.mockReset();
  initializeTapdb.mockResolvedValue(true);
  setTapdbUserId.mockResolvedValue(undefined);
  clearNativeTapdbUser.mockResolvedValue(undefined);
  asyncStore.set(CONSENT_KEY, JSON.stringify({ consent: true, enabled: true }));
});

describe('mobile TapDB analytics', () => {
  it('does not initialize without TapTap client config', async () => {
    const tapdb = await importMobileTapdb();

    await expect(tapdb.initMobileTapdb()).resolves.toEqual({ ok: false, reason: 'missing_config' });
    expect(initializeTapdb).not.toHaveBeenCalled();
  });

  it('initializes native TapDB with mobile device-login properties', async () => {
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    vi.stubEnv('EXPO_PUBLIC_TAPDB_CHANNEL', 'TestFlight');
    const tapdb = await importMobileTapdb();

    await expect(tapdb.initMobileTapdb()).resolves.toEqual({ ok: true });

    expect(clearNativeTapdbUser).toHaveBeenCalledTimes(1);
    expect(initializeTapdb).toHaveBeenCalledWith({
      clientId: 'client-id',
      clientToken: 'client-token',
      region: 'cn',
      channel: 'TestFlight',
      properties: {
        xdt_surface: 'mobile',
        xdt_platform: 'ios',
        xdt_app_version: '1.2.3',
      },
    });
  });

  it('prefers self-host JSON config from Expo extra over ambient build env', async () => {
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'ambient-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'ambient-token');
    vi.stubEnv('EXPO_PUBLIC_TAPDB_REGION', 'cn');
    const tapdb = await importMobileTapdb({
      cindy: {
        tapdb: {
          clientId: 'json-id',
          clientToken: 'json-token',
          region: 'global',
        },
      },
    });

    await expect(tapdb.initMobileTapdb()).resolves.toEqual({ ok: true });
    expect(initializeTapdb).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'json-id',
      clientToken: 'json-token',
      region: 'global',
    }));
  });

  it('uses AppStore and NPKG as default mobile channels', async () => {
    const tapdb = await importMobileTapdb();

    expect(tapdb.resolveTapdbChannel(undefined, 'ios')).toBe('AppStore');
    expect(tapdb.resolveTapdbChannel(undefined, 'android')).toBe('NPKG');
    expect(tapdb.resolveTapdbChannel(' AndroidBeta ', 'android')).toBe('AndroidBeta');
  });

  it('binds only the retention alias and clears it on logout', async () => {
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    const tapdb = await importMobileTapdb();
    const usage = 'use1_' + '2'.repeat(48);

    await tapdb.setTapdbUser(usage);
    await tapdb.setTapdbUser('pay1_' + '1'.repeat(48));
    await tapdb.clearTapdbUser();

    expect(setTapdbUserId.mock.calls).toEqual([[usage]]);
    expect(clearNativeTapdbUser.mock.invocationCallOrder.at(-1))
      .toBeGreaterThan(setTapdbUserId.mock.invocationCallOrder.at(-1)!);
  });

  it('only binds the current retention alias when switching accounts during a pending bind', async () => {
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    const tapdb = await importMobileTapdb();
    const oldUsage = 'use1_' + '2'.repeat(48);
    const newUsage = 'use1_' + '3'.repeat(48);
    let started!: () => void;
    let finish!: () => void;
    const clearing = new Promise<void>(resolve => { started = resolve; });
    clearNativeTapdbUser.mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise<void>(resolve => {
      finish = resolve;
      started();
    }));

    const first = tapdb.setTapdbUser(oldUsage);
    await clearing;
    const second = tapdb.setTapdbUser(newUsage);
    finish();
    await Promise.all([first, second]);
    expect(setTapdbUserId.mock.calls).toEqual([[newUsage]]);

    await tapdb.setTapdbUser('legacy-account-id');
    expect(setTapdbUserId.mock.calls).toEqual([[newUsage]]);
    expect(clearNativeTapdbUser.mock.invocationCallOrder.at(-1))
      .toBeGreaterThan(setTapdbUserId.mock.invocationCallOrder.at(-1)!);
  });

  it('does not touch the native SDK before the user consents', async () => {
    asyncStore.clear();
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    const tapdb = await importMobileTapdb();

    await expect(tapdb.initMobileTapdb()).resolves.toEqual({
      ok: false,
      reason: 'not_consented',
    });
    expect(initializeTapdb).not.toHaveBeenCalled();
  });

  it('never binds a user id while unconsented', async () => {
    asyncStore.clear();
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    const tapdb = await importMobileTapdb();

    await tapdb.setTapdbUser('use1_' + '1'.repeat(48));
    await tapdb.clearTapdbUser();

    expect(initializeTapdb).not.toHaveBeenCalled();
    expect(setTapdbUserId).not.toHaveBeenCalled();
    expect(clearNativeTapdbUser).not.toHaveBeenCalled();
  });

  it('stays disabled when consent was given but the toggle is off', async () => {
    asyncStore.set(CONSENT_KEY, JSON.stringify({ consent: true, enabled: false }));
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    const tapdb = await importMobileTapdb();

    await expect(tapdb.initMobileTapdb()).resolves.toEqual({
      ok: false,
      reason: 'not_consented',
    });
    expect(initializeTapdb).not.toHaveBeenCalled();
  });

  it('refuses to bind a user once consent has been revoked, even after a successful init', async () => {
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    const tapdb = await importMobileTapdb();
    const consentStore = await import('@/analytics/analyticsConsentStore');

    await tapdb.setTapdbUser('use1_' + '2'.repeat(48));
    expect(setTapdbUserId).toHaveBeenCalledWith('use1_' + '2'.repeat(48));

    await consentStore.clearAnalyticsConsent();
    setTapdbUserId.mockClear();

    await tapdb.setTapdbUser('use1_' + '3'.repeat(48));

    expect(setTapdbUserId).not.toHaveBeenCalled();
  });

  it('stops binding users once the toggle is switched off', async () => {
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    const tapdb = await importMobileTapdb();
    const consentStore = await import('@/analytics/analyticsConsentStore');

    await tapdb.setTapdbUser('use1_' + '1'.repeat(48));
    await consentStore.setAnalyticsEnabled(false);
    setTapdbUserId.mockClear();

    await tapdb.setTapdbUser('use1_' + '1'.repeat(48));

    expect(setTapdbUserId).not.toHaveBeenCalled();
  });

  it('initializes on the retry that follows consent (failure is not cached)', async () => {
    asyncStore.clear();
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_ID', 'client-id');
    vi.stubEnv('EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN', 'client-token');
    const tapdb = await importMobileTapdb();
    const consentStore = await import('@/analytics/analyticsConsentStore');

    await expect(tapdb.initMobileTapdb()).resolves.toEqual({
      ok: false,
      reason: 'not_consented',
    });

    await consentStore.acceptPrivacyConsent();

    await expect(tapdb.initMobileTapdb()).resolves.toEqual({ ok: true });
    expect(initializeTapdb).toHaveBeenCalledTimes(1);
  });
});

async function importMobileTapdb(extra: Record<string, unknown> = {}) {
  vi.doMock('xdt-tapdb', () => ({
    initializeTapdb,
    setTapdbUserId,
    clearTapdbUser: clearNativeTapdbUser,
  }));
  vi.doMock('react-native', () => ({
    Platform: { OS: 'ios' },
  }));
  vi.doMock('expo-constants', () => ({
    default: {
      nativeAppVersion: '1.2.3',
      expoConfig: { version: '1.0.0', extra },
    },
  }));
  return import('@/analytics/mobileTapdb');
}
