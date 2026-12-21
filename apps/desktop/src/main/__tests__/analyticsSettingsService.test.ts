import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const broadcasts: Array<Record<string, unknown>> = [];
const migrationClosedAtBroadcast: boolean[] = [];
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/analytics-service-test' },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (_channel: string, payload: Record<string, unknown>) => {
            broadcasts.push(payload);
            migrationClosedAtBroadcast.push(fakeSettings.legacyConsentMigrationClosed);
          },
        },
      },
    ],
  },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
}));
vi.mock('../lifecycle', () => ({ onQuit: vi.fn() }));
vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

const isLocalMode = vi.fn(() => false);
const hasNoPersistedAuthCredentials = vi.fn(() => true);
let authStateListener: (() => void) | null = null;
vi.mock('../authManager', () => ({
  isLocalMode: () => isLocalMode(),
  hasNoPersistedAuthCredentials: () => hasNoPersistedAuthCredentials(),
  getAuthState: () => ({ isAuthenticated: false }),
  onAuthStateChange: (listener: () => void) => {
    authStateListener = listener;
    return () => {
      authStateListener = null;
    };
  },
}));

const fakeSettings = {
  privacyConsentAccepted: false,
  analyticsEnabled: true,
  legacyConsentMigrationClosed: false,
};
function migrateIntoFakeSettings(signedIn: boolean): boolean {
  if (!signedIn) return false;
  if (fakeSettings.privacyConsentAccepted) return false;
  if (fakeSettings.legacyConsentMigrationClosed) return false;
  fakeSettings.privacyConsentAccepted = true;
  return true;
}
const migrateExistingLoginAsConsented = vi.fn(migrateIntoFakeSettings);
function closeIntoFakeSettings(): boolean {
  if (fakeSettings.legacyConsentMigrationClosed) return false;
  fakeSettings.legacyConsentMigrationClosed = true;
  return true;
}
const closeLegacyConsentMigration = vi.fn(closeIntoFakeSettings);
vi.mock('../analytics-settings-store', () => ({
  migrateExistingLoginAsConsented: (signedIn: boolean) => migrateExistingLoginAsConsented(signedIn),
  closeLegacyConsentMigration: () => closeLegacyConsentMigration(),
  acceptPrivacyConsent: vi.fn(),
  acknowledgeConsent: () => { fakeSettings.privacyConsentAccepted = true; },
  setAnalyticsEnabled: (enabled: boolean) => { fakeSettings.analyticsEnabled = enabled; },
  clearAnalyticsEnabledOverride: vi.fn(),
  isAnalyticsAllowed: () => fakeSettings.privacyConsentAccepted && fakeSettings.analyticsEnabled,
  isAnalyticsEnabledCustomized: () => false,
  readAnalyticsSettings: () => ({ ...fakeSettings }),
}));

const fakeLegalTerms: { acceptedVersion: string | null } = { acceptedVersion: null };
vi.mock('../legal-terms-store', async () => {
  const { LEGAL_TERMS_VERSION } = await import('../../shared/legalTermsVersion');
  return {
    readLegalTermsConsentStatus: () =>
      fakeLegalTerms.acceptedVersion === LEGAL_TERMS_VERSION ? 'current' : 'outdated',
    acknowledgeCurrentTerms: () => { fakeLegalTerms.acceptedVersion = LEGAL_TERMS_VERSION; },
    acceptCurrentLegalTerms: () => {
      fakeLegalTerms.acceptedVersion = LEGAL_TERMS_VERSION;
    },
  };
});

async function importService() {
  vi.resetModules();
  return import('../analyticsSettingsService');
}

beforeEach(() => {
  isLocalMode.mockReturnValue(false);
  hasNoPersistedAuthCredentials.mockReturnValue(true);
  authStateListener = null;
  fakeSettings.privacyConsentAccepted = false;
  fakeSettings.analyticsEnabled = true;
  fakeSettings.legacyConsentMigrationClosed = false;
  fakeLegalTerms.acceptedVersion = null;
  migrateExistingLoginAsConsented.mockClear();
  migrateExistingLoginAsConsented.mockImplementation(migrateIntoFakeSettings);
  closeLegacyConsentMigration.mockClear();
  closeLegacyConsentMigration.mockImplementation(closeIntoFakeSettings);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('cold-start consent migration', () => {
  it('migrates when the cold start restored a signed-in session', async () => {
    const service = await importService();

    service.noteAuthColdStartState({ isAuthenticated: true }, null);

    expect(migrateExistingLoginAsConsented).toHaveBeenCalledTimes(1);
    expect(fakeSettings.privacyConsentAccepted).toBe(true);
  });

  it('never migrates a restored local-mode (skip-login) session', async () => {
    isLocalMode.mockReturnValue(true);
    const service = await importService();

    service.noteAuthColdStartState({ isAuthenticated: false }, null);

    expect(migrateExistingLoginAsConsented).not.toHaveBeenCalled();
    expect(fakeSettings.privacyConsentAccepted).toBe(false);
  });

  it('never migrates when the pending cold start settles into local mode', async () => {
    isLocalMode.mockReturnValue(true);
    const service = await importService();

    const pending = Promise.resolve({ isAuthenticated: false });
    service.noteAuthColdStartState({ isAuthenticated: false }, pending);
    await pending;
    await Promise.resolve();

    expect(migrateExistingLoginAsConsented).not.toHaveBeenCalled();
    expect(fakeSettings.privacyConsentAccepted).toBe(false);
  });

  it('never migrates on a later cold start once a skip-login cold start closed the window (skip → SSO)', async () => {
    isLocalMode.mockReturnValue(true);
    const localOnly = await importService();
    localOnly.noteAuthColdStartState({ isAuthenticated: false }, null);
    expect(fakeSettings.privacyConsentAccepted).toBe(false);
    expect(fakeSettings.legacyConsentMigrationClosed).toBe(true);

    isLocalMode.mockReturnValue(false);
    const signedIn = await importService();
    signedIn.noteAuthColdStartState({ isAuthenticated: true }, null);

    expect(fakeSettings.privacyConsentAccepted).toBe(false);
  });

  it('also closes the window persistently on a plain signed-out cold start (pure-SSO new install)', async () => {
    const first = await importService();
    first.noteAuthColdStartState({ isAuthenticated: false }, null);
    expect(fakeSettings.legacyConsentMigrationClosed).toBe(true);

    const restarted = await importService();
    restarted.noteAuthColdStartState({ isAuthenticated: true }, null);
    expect(fakeSettings.privacyConsentAccepted).toBe(false);
  });

  it('closes the window when the pending cold start settles into signed-out', async () => {
    const service = await importService();

    const pending = Promise.resolve({ isAuthenticated: false });
    service.noteAuthColdStartState({ isAuthenticated: false }, pending);
    await pending;
    await Promise.resolve();

    expect(fakeSettings.legacyConsentMigrationClosed).toBe(true);
  });

  it('does NOT persist the closure when the pending cold start rejects — verdict unclear', async () => {
    const service = await importService();

    service.noteAuthColdStartState({ isAuthenticated: false }, Promise.reject(new Error('boom')));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fakeSettings.legacyConsentMigrationClosed).toBe(false);

    const restarted = await importService();
    restarted.noteAuthColdStartState({ isAuthenticated: true }, null);
    expect(fakeSettings.privacyConsentAccepted).toBe(true);
  });

  it('never lets a failing window-closure break authentication', async () => {
    closeLegacyConsentMigration.mockImplementation(() => {
      throw new Error('EROFS: read-only file system');
    });
    isLocalMode.mockReturnValue(true);
    const service = await importService();

    expect(() => service.noteAuthColdStartState({ isAuthenticated: false }, null)).not.toThrow();
  });

  it('keeps the window open when a signed-out cold start still holds persisted credentials', async () => {
    hasNoPersistedAuthCredentials.mockReturnValue(false);
    const transient = await importService();

    transient.noteAuthColdStartState({ isAuthenticated: false }, null);

    expect(closeLegacyConsentMigration).not.toHaveBeenCalled();
    expect(fakeSettings.legacyConsentMigrationClosed).toBe(false);

    const recovered = await importService();
    recovered.noteAuthColdStartState({ isAuthenticated: true }, null);
    expect(fakeSettings.privacyConsentAccepted).toBe(true);
  });

  it('keeps the window open when the pending cold start settles signed-out with credentials intact', async () => {
    hasNoPersistedAuthCredentials.mockReturnValue(false);
    const service = await importService();

    const pending = Promise.resolve({ isAuthenticated: false });
    service.noteAuthColdStartState({ isAuthenticated: false }, pending);
    await pending;
    await Promise.resolve();

    expect(fakeSettings.legacyConsentMigrationClosed).toBe(false);
  });

  it('does not migrate a signed-out cold start', async () => {
    const service = await importService();

    service.noteAuthColdStartState({ isAuthenticated: false }, null);

    expect(migrateExistingLoginAsConsented).not.toHaveBeenCalled();
    expect(fakeSettings.privacyConsentAccepted).toBe(false);
  });

  it('ignores logins that happen after the cold-start verdict (e.g. enterprise SSO)', async () => {
    const service = await importService();

    service.noteAuthColdStartState({ isAuthenticated: false }, null);
    service.noteAuthColdStartState({ isAuthenticated: true }, null);

    expect(migrateExistingLoginAsConsented).not.toHaveBeenCalled();
  });

  it('evaluates only once even when several windows each call auth:initialize', async () => {
    const service = await importService();

    service.noteAuthColdStartState({ isAuthenticated: true }, null);
    service.noteAuthColdStartState({ isAuthenticated: true }, null);
    service.noteAuthColdStartState({ isAuthenticated: true }, null);

    expect(migrateExistingLoginAsConsented).toHaveBeenCalledTimes(1);
  });

  it('waits for the pending cold-start result instead of ruling too early', async () => {
    const service = await importService();

    let resolvePending: (state: { isAuthenticated: boolean }) => void = () => {};
    const pending = new Promise<{ isAuthenticated: boolean }>((resolve) => {
      resolvePending = resolve;
    });

    service.noteAuthColdStartState({ isAuthenticated: false }, pending);
    expect(migrateExistingLoginAsConsented).not.toHaveBeenCalled();

    resolvePending({ isAuthenticated: true });
    await pending;
    await Promise.resolve();

    expect(migrateExistingLoginAsConsented).toHaveBeenCalledTimes(1);
  });

  it('never lets a failing migration break authentication', async () => {
    migrateExistingLoginAsConsented.mockImplementation(() => {
      throw new Error('EROFS: read-only file system');
    });
    const service = await importService();

    expect(() => service.noteAuthColdStartState({ isAuthenticated: true }, null)).not.toThrow();
    expect(migrateExistingLoginAsConsented).toHaveBeenCalledTimes(1);
  });

  it('still seals the in-process verdict when the pending cold start rejects', async () => {
    const service = await importService();

    service.noteAuthColdStartState({ isAuthenticated: false }, Promise.reject(new Error('boom')));
    await new Promise((resolve) => setTimeout(resolve, 0));

    service.noteAuthColdStartState({ isAuthenticated: true }, null);
    expect(migrateExistingLoginAsConsented).not.toHaveBeenCalled();
  });
});

describe('local-mode reporting gate', () => {
  it('refuses to report while in local mode even when consent is on disk', async () => {
    fakeSettings.privacyConsentAccepted = true;
    fakeSettings.analyticsEnabled = true;
    const service = await importService();

    expect(service.analyticsSettingsPayload().allowed).toBe(true);

    isLocalMode.mockReturnValue(true);
    const inLocalMode = service.analyticsSettingsPayload();
    expect(inLocalMode.allowed).toBe(false);
    expect(inLocalMode.privacyConsentAccepted).toBe(true);
    expect(inLocalMode.analyticsEnabled).toBe(true);
    expect(fakeSettings.privacyConsentAccepted).toBe(true);
    expect(fakeSettings.analyticsEnabled).toBe(true);
  });

  it('lets reporting resume once local mode is left', async () => {
    fakeSettings.privacyConsentAccepted = true;
    isLocalMode.mockReturnValue(true);
    const service = await importService();
    expect(service.analyticsSettingsPayload().allowed).toBe(false);

    isLocalMode.mockReturnValue(false);
    expect(service.analyticsSettingsPayload().allowed).toBe(true);
  });

  it('rebroadcasts the verdict on auth state change so an initialized SDK opts out', async () => {
    fakeSettings.privacyConsentAccepted = true;
    const service = await importService();
    service.initAnalyticsSettingsService();
    broadcasts.length = 0;

    isLocalMode.mockReturnValue(true);
    authStateListener?.();

    expect(broadcasts.at(-1)).toMatchObject({ allowed: false, privacyConsentAccepted: true });
  });

  it.each([true, false])('distinguishes an explicit switch change from an auth-state refresh (personal consent: %s)', async consent => {
    fakeSettings.privacyConsentAccepted = consent;
    const service = await importService();
    service.initAnalyticsSettingsService();
    const onChange = vi.fn();
    const unsubscribe = service.onAnalyticsPermissionChange(onChange);
    const { ipcMain } = await import('electron');
    const setter = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'analytics:settings-set-enabled')![1];
    const event = {} as Electron.IpcMainInvokeEvent;

    setter(event, false);
    setter(event, true);
    authStateListener?.();
    expect(onChange.mock.calls).toEqual([[false, false], [consent, true], [consent, undefined]]);

    unsubscribe();
    setter(event, false);
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('unsubscribes from auth state on quit teardown', async () => {
    const service = await importService();
    service.initAnalyticsSettingsService();
    expect(authStateListener).not.toBeNull();

    service.__testing.resetForTests();
    expect(authStateListener).toBeNull();
  });

  it('seals the migration window on entering local mode even when the credential probe is inconclusive', async () => {
    hasNoPersistedAuthCredentials.mockReturnValue(false);
    const service = await importService();
    service.initAnalyticsSettingsService();
    broadcasts.length = 0;
    migrationClosedAtBroadcast.length = 0;
    hasNoPersistedAuthCredentials.mockClear();

    isLocalMode.mockReturnValue(true);
    authStateListener?.();

    expect(fakeSettings.legacyConsentMigrationClosed).toBe(true);
    expect(hasNoPersistedAuthCredentials).not.toHaveBeenCalled();
    expect(migrationClosedAtBroadcast).toEqual([true]);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({ allowed: false, privacyConsentAccepted: false });

    isLocalMode.mockReturnValue(false);
    const restarted = await importService();
    restarted.noteAuthColdStartState({ isAuthenticated: true }, null);
    expect(fakeSettings.privacyConsentAccepted).toBe(false);
  });

  it('does not seal the window on ordinary sign-in state changes', async () => {
    const service = await importService();
    service.initAnalyticsSettingsService();

    isLocalMode.mockReturnValue(false);
    authStateListener?.();

    expect(closeLegacyConsentMigration).not.toHaveBeenCalled();
    expect(fakeSettings.legacyConsentMigrationClosed).toBe(false);
  });

  it('never lets a failing seal break the auth state change path', async () => {
    closeLegacyConsentMigration.mockImplementation(() => {
      throw new Error('EROFS: read-only file system');
    });
    const service = await importService();
    service.initAnalyticsSettingsService();

    isLocalMode.mockReturnValue(true);
    expect(() => authStateListener?.()).not.toThrow();
  });
});

describe('legal terms update consent', () => {
  async function registeredHandler(channel: string) {
    const { ipcMain } = await import('electron');
    const call = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
    if (!call) throw new Error(`no handler for ${channel}`);
    return call[1] as (event: unknown) => Record<string, unknown>;
  }

  it('asks a user who only agreed to the old terms (existing signed-in user) to confirm the update', async () => {
    const service = await importService();
    service.noteAuthColdStartState({ isAuthenticated: true }, null);

    expect(service.analyticsSettingsPayload().legalTermsUpdateRequired).toBe(true);

    service.initAnalyticsSettingsService();
    const accept = await registeredHandler('analytics:legal-terms-accept');
    expect(accept({})).toMatchObject({ legalTermsUpdateRequired: false });
    expect(broadcasts.at(-1)).toMatchObject({ legalTermsUpdateRequired: false });
  });

  it('does not ask a new user who agreed on the login page', async () => {
    const service = await importService();
    service.initAnalyticsSettingsService();
    const consent = await registeredHandler('analytics:consent-accept');
    fakeSettings.privacyConsentAccepted = true;

    expect(consent({})).toMatchObject({ legalTermsUpdateRequired: false });
  });

  it('never asks someone without a privacy consent record', async () => {
    const service = await importService();

    expect(service.analyticsSettingsPayload().legalTermsUpdateRequired).toBe(false);
  });
});

describe('native approval and embedded writer exclusion', () => {
  it('retires the two local handlers, applies a receipt once and leaves a disabled preference intact', async () => {
    const service = await importService();
    const { ipcMain } = await import('electron');
    vi.mocked(ipcMain.handle).mockClear();
    fakeSettings.analyticsEnabled = false;
    service.attachConsentWriter();
    service.initAnalyticsSettingsService();
    const names = vi.mocked(ipcMain.handle).mock.calls.map(([name]) => name);
    expect(names).not.toContain('analytics:consent-accept');
    expect(names).not.toContain('analytics:legal-terms-accept');
    const published = vi.fn();
    service.onAnalyticsPermissionChange(published);
    const receive = async () => () => {};
    const unused = () => Promise.reject(new Error('unexpected write'));
    const terms = await service.invokeHostConsent('analytics:legal-terms-accept', receive, unused);
    expect(terms).toMatchObject({ allowed: false, privacyConsentAccepted: false });
    expect(published).not.toHaveBeenCalled();
    await expect(service.invokeHostConsent('analytics:consent-accept', async () => {
      throw new Error('no receipt');
    }, unused)).rejects.toThrow('no receipt');
    expect(published).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      const result = await service.invokeHostConsent('analytics:consent-accept', receive, unused);
      expect(result).toMatchObject({ privacyConsentAccepted: true, analyticsEnabled: false, allowed: false });
    }
    expect(published).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledWith(false, undefined);
  });

  it('refuses overlapping acceptances and a notification from a previous permission epoch', async () => {
    const service = await importService();
    service.attachConsentWriter();
    service.initAnalyticsSettingsService();
    const waiting = Promise.withResolvers<() => void>();
    const start = () => service.invokeHostConsent('analytics:consent-accept', () => waiting.promise, vi.fn());
    const pending = start();
    await expect(start()).rejects.toThrow();
    authStateListener?.();
    waiting.resolve(() => {});
    await expect(pending).rejects.toThrow();
    expect(fakeSettings.privacyConsentAccepted).toBe(false);
  });
});

it('uses a single admission slot for consent, terms and preference writes, released on failure', async () => {
  const { createPrivacyDispatch } = await import('../privacyConsentCore.js');
  const dispatch = createPrivacyDispatch();
  const calls = vi.fn(async () => 'accepted');
  const channels = ['analytics:consent-accept', 'analytics:legal-terms-accept',
    'analytics:settings-set-enabled', 'analytics:settings-reset-enabled'];
  for (const key of channels) {
    const pending = Promise.withResolvers<string>();
    const action = dispatch(key, [], () => pending.promise);
    for (const other of channels) {
      if (channels.indexOf(key) >= 2 && channels.indexOf(other) >= 2) {
        const denied = vi.fn(async () => { throw new Error('original scope denied'); });
        await expect(dispatch(other, [], denied)).rejects.toThrow('original scope denied');
        expect(denied).toHaveBeenCalledOnce();
      } else {
        expect(() => dispatch(other, [], calls)).toThrow();
      }
    }
    const failure = expect(action).rejects.toThrow('cancelled');
    pending.reject(new Error('cancelled'));
    await failure;
  }
  expect(() => dispatch(channels[0], [{ proof: 'renderer' }], calls)).toThrow();
  expect(calls).not.toHaveBeenCalled();
  await expect(dispatch(channels[1], [], calls)).resolves.toBe('accepted');
});
