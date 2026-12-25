// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  platform: 'ios',
  appState: 'active' as string | undefined,
  appStates: new Set<(state: string) => void>(),
  network: new Set<(state: { isConnected: boolean; isInternetReachable?: boolean }) => void>(),
  storage: new Map<string, string>(),
  onSetSecureItem: null as null | ((key: string, value: string) => void | Promise<void>),
  refresh: vi.fn(),
  apiFetchRaw: vi.fn(),
  unregisterPush: vi.fn(),
  beginBackgroundWork: vi.fn(),
  endBackgroundWork: vi.fn(),
  debugLogs: [] as Array<{ level: string; scope: string; args: unknown[] }>,
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/session/projectIconDiskCacheExpo', () => ({ clearProjectIconDiskCache: async () => {} }));
vi.mock('../../../app/(auth)/login', () => ({ LoginScreen: () => null }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return harness.platform; } },
  AppState: {
    get currentState() { return harness.appState; },
    addEventListener: (_: string, listener: (state: string) => void) => {
      harness.appStates.add(listener);
      return { remove: () => harness.appStates.delete(listener) };
    },
  },
  Linking: {
    getInitialURL: async () => null,
    addEventListener: () => ({ remove: () => {} }),
  },
  Keyboard: { dismiss() {} },
}));
vi.mock('expo-network', () => ({
  addNetworkStateListener: (listener: (state: { isConnected: boolean; isInternetReachable?: boolean }) => void) => {
    harness.network.add(listener);
    return { remove: () => harness.network.delete(listener) };
  },
}));
vi.mock('expo-web-browser', () => ({
  maybeCompleteAuthSession() {},
  openAuthSessionAsync: vi.fn(),
}));
vi.mock('expo-modules-core', () => ({
  requireNativeModule: () => ({ addCustomField() {} }),
  requireOptionalNativeModule: () => null,
}));
vi.mock('@/config/env', () => ({
  BUILD_AUTH_REGION: 'cn',
  MOBILE_REDIRECT_URL: 'cindycn://auth',
  WECHAT_APP_ID: '',
  WECHAT_UNIVERSAL_LINK: '',
  IS_OTA_SELFHOST: false,
  MOBILE_VISUAL_MOCK_ENABLED: false,
  OAUTH_BROKER_API_BASE_URL: 'https://auth.example.invalid',
  getMobileEndpointForRealm: () => 'https://auth.example.invalid',
  getMobileEndpointRealmConfig: () => ({ crossRealmOrgLoginEnabled: false }),
  loadMobileEndpointsForRealm: async () => {},
  activateMobileSessionRealm() {},
  resetMobileSessionRealm() {},
}));
vi.mock('@cindy/auth-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/auth-client')>();
  return {
    ...actual,
    CindyAuthClient: class {
      refresh = harness.refresh;
      getProviders = async () => ({ social: [], emailCode: true, smsCode: false });
      getMe = async () => ({
        membership: {
          id: 'mem-1',
          passportId: 'pass-1',
          kind: 'org',
          role: 'member',
          displayName: 'Test Member',
          email: 'member@example.invalid',
          orgId: 'org-1',
          orgName: 'Fixture Org',
        },
        passportId: 'pass-1',
        identities: [],
      });
      logout = async () => {};
    },
  };
});
vi.mock('@cindy/auth-client/fixtures', () => ({ resolveLoginScenarioFetch: () => undefined }));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: async (key: string) => harness.storage.get(key) ?? null,
  setSecureItem: async (key: string, value: string) => {
    harness.storage.set(key, value);
    await harness.onSetSecureItem?.(key, value);
  },
  deleteSecureItem: async (key: string) => { harness.storage.delete(key); },
}));
vi.mock('@/auth/pkce', () => ({
  createPkcePair: async () => ({ codeVerifier: 'fixture-verifier', codeChallenge: 'fixture-challenge' }),
  createState: () => 'fixture-state',
}));
vi.mock('@/auth/deviceId', () => ({
  ensureDeviceId: async () => 'fixture-device',
  hasStoredDeviceId: async () => true,
  isCredentialStoreReadable: async () => true,
}));
vi.mock('@/auth/canaryChannelSync', () => ({ syncCanaryChannelAfterAuth: async () => {} }));
vi.mock('@/auth/xdOrgBetaDefault', () => ({
  maybeEnableNonXdOrgBetaDefault: async () => {},
  maybeEnableXdOrgBetaDefault: async () => {},
  shouldAttemptOrgBetaDefault: () => false,
}));
vi.mock('@/auth/loginMessages', () => ({ getAuthLocale: () => 'en', getLoginLanguage: () => 'en' }));
vi.mock('@/auth/nativeSocial', () => ({ acquireNativeSocialCredential: vi.fn() }));
vi.mock('@/auth/ssoOrgHistory', () => ({ rememberSsoOrgIdentifier: async () => {} }));
vi.mock('@/auth/orgSplashCache', () => ({
  clearActiveMobileOrgSplash() {},
  syncMobileOrgSplashCache: async () => {},
}));
vi.mock('@/onboarding/mobileOnboardingStore', () => ({ markMobileOnboardingEligible: async () => {} }));
vi.mock('@/analytics/mobileTapdb', () => ({
  clearTapdbUser: async () => {},
  setTapdbUser: async () => {},
  stopMobileTapdbReporting: async () => {},
}));
vi.mock('@/analytics/analyticsConsentStore', () => ({
  clearAnalyticsConsent: async () => {},
  migrateExistingLoginAsConsented: async () => {},
}));
vi.mock('@/notifications/backgroundWork', () => ({
  beginBackgroundWork: (maxMs: number) => harness.beginBackgroundWork(maxMs),
}));
vi.mock('@/notifications/pushNotifications', () => ({
  unregisterPushTokenBestEffort: (...args: unknown[]) => harness.unregisterPush(...args),
}));
vi.mock('@/widgets/agentActivityPush', () => ({ unregisterActivityPush: async () => {} }));
vi.mock('@/api/client', () => ({
  apiFetchRaw: (...args: unknown[]) => harness.apiFetchRaw(...args),
  ApiError: class extends Error {
    code: string;
    status: number;
    constructor(code: string, status: number, message: string) {
      super(message);
      this.code = code;
      this.status = status;
    }
  },
  registerAccountUnavailableHandler: () => () => {},
}));
vi.mock('@/session/askCardAuth', async () => {
  const react = await import('react');
  return { AskCardAuthContext: react.createContext(null) };
});
vi.mock('@/session/agentCapabilitiesCache', () => ({ resetAgentCapabilitiesCache() {} }));
vi.mock('@/session/composerPaletteCache', () => ({ resetComposerPaletteCache() {} }));
vi.mock('@/session/messageMarkdown', () => ({ clearMobileMarkdownDocumentCache() {} }));
vi.mock('@/session/pluginResultCardCache', () => ({
  clearPluginResultCardCache: async () => {},
  hydratePluginResultCardCache: async () => {},
}));
vi.mock('@/device-link/remoteResourceCache', () => ({ clearRemoteResourceCache: async () => {} }));
vi.mock('@/device-link/deviceDirectoryCache', () => ({ clearPersistedDeviceDirectoryCache: async () => {} }));
vi.mock('@/device-link/cloudComputerEntry', () => ({ clearCloudComputerEntryCache: async () => {} }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  isSelfHostedRelayBaseUrl: () => false,
  getSelfHostedRelayRouteGeneration: () => 0,
}));
vi.mock('@/scheduler/automationsCacheStore', () => ({ clearPersistedAutomationsCache: async () => {} }));
vi.mock('@/session/fileBrowserCache', () => ({ clearFileBrowserCache: async () => {} }));
vi.mock('@/session/mobileHomeListCache', () => ({ clearCachedHomeListSnapshot: async () => {} }));
vi.mock('@/session/mobileModelQuotaCache', () => ({ clearMobileModelQuotaCache: async () => {} }));
vi.mock('@/session/registeredProjectsCache', () => ({ clearPersistedRegisteredProjectsCache: async () => {} }));
vi.mock('@/session/worktreeRepoCache', () => ({ clearWorktreeRepoCache() {} }));
vi.mock('@/session/offlineInboxIntents', () => ({ clearAllMobileOfflineInboxIntents: async () => {} }));
vi.mock('@/session/homeSessionPrStore', () => ({ clearHomeSessionPrCache: async () => {} }));
vi.mock('@/remote-desktop/credentialIdentity', () => ({ updateCredentialAccessToken() {} }));
vi.mock('@/chat/chatHistoryStore', () => ({ clearMobileChatHistoryStore: async () => {} }));
vi.mock('@/chat/chatServerMediaCache', () => ({ clearChatServerMediaCache() {} }));
vi.mock('@/session/mobileSessionMessageCache', () => ({ clearCachedSessionMessages: async () => {} }));
vi.mock('@/session/remoteHistoryDiskCache', () => ({ clearHistoryDisk: async () => {} }));
vi.mock('@/session/messageReadingPosition', () => ({ clearPersistedMessageReadingPositions: async () => {} }));
vi.mock('@/session/mobileVoiceCredentialStore', () => ({ clearAllMobileVoiceCredentials: async () => {} }));
vi.mock('@/session/mobileSpeakerFilterStorage', () => ({
  clearMobileSpeakerFilterForAccount: async () => {},
  retryPendingMobileSpeakerFilterCleanup: async () => {},
}));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({
  setMobileVoiceDictionaryAccountScope() {},
  clearAllMobileVoiceDictionaryCaches: async () => {},
}));
vi.mock('@/session/mobileVoiceInteractionSoundStore', () => ({
  setMobileVoiceInteractionSoundAccountScope() {},
  hydrateMobileVoiceInteractionSounds: async () => {},
  clearAllMobileVoiceInteractionSounds: async () => {},
}));
vi.mock('@/session/mobileVoiceHistoryStore', () => ({ clearAllMobileVoiceInputHistories: async () => {} }));
vi.mock('@/debug/visualMock', () => ({}));
vi.mock('@/update/canaryChannelStore', () => ({
  clearCanaryChannel: async () => {},
  syncCanaryChannel: async () => {},
}));
vi.mock('@/update/betaChannelStore', () => ({
  prepareBetaChannelForDevice: async () => {},
  enableUncustomizedBetaChannel: async () => {},
  readBetaChannelState: async () => null,
}));
vi.mock('@/update/fetchLatestRelease', () => ({ probeBetaChannel: async () => null }));

import { AuthApiError, accountVaultKey } from '@cindy/auth-client';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { MOBILE_ACCOUNT_VAULT_KEY } from '../mobileAccountVault';
import { AuthProvider, useAuth } from '../AuthContext';

const AUTH_SESSION_KEY = 'cindy.mobile.auth.session.v1';
const USER_PROFILE_KEY = 'cindy.mobile.auth.userProfile';

const fixtureMembership = {
  id: 'mem-1',
  passportId: 'pass-1',
  kind: 'org' as const,
  role: 'member' as const,
  displayName: 'Test Member',
  email: 'member@example.invalid',
  orgId: 'org-1',
  orgName: 'Fixture Org',
};

const fixtureAccountKey = accountVaultKey('cn', fixtureMembership.id);

function seedPersistedSession(vaultToken: string, compatToken = vaultToken) {
  harness.storage.set(
    MOBILE_ACCOUNT_VAULT_KEY,
    JSON.stringify({
      version: 1,
      activeAccountKey: fixtureAccountKey,
      resources: {
        [fixtureAccountKey]: {
          realm: 'cn',
          refreshToken: vaultToken,
          metadata: {
            membershipId: fixtureMembership.id,
            passportId: fixtureMembership.passportId,
            displayName: fixtureMembership.displayName,
            email: fixtureMembership.email,
            avatarUrl: null,
            kind: fixtureMembership.kind,
            role: fixtureMembership.role,
            orgId: fixtureMembership.orgId,
            orgName: fixtureMembership.orgName,
            orgLogoUrl: null,
          },
          lastUsedAt: 100,
        },
      },
      passports: {},
    }),
  );
  harness.storage.set(
    AUTH_SESSION_KEY,
    JSON.stringify({ version: 1, realm: 'cn', refreshToken: compatToken }),
  );
  harness.storage.set(
    USER_PROFILE_KEY,
    JSON.stringify({ version: 2, accountKey: fixtureAccountKey, user: fixtureMembership }),
  );
}

let auth: ReturnType<typeof useAuth>;
let root: Root;

function Probe() {
  auth = useAuth();
  return null;
}

async function mountProvider() {
  root = createRoot(document.createElement('div'));
  await act(async () => {
    root.render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
  });
}

describe('mobile auth refresh resilience', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    harness.platform = 'ios';
    harness.appState = 'active';
    harness.appStates.clear();
    harness.network.clear();
    harness.storage.clear();
    harness.onSetSecureItem = null;
    harness.debugLogs = [];
    harness.refresh.mockReset();
    harness.apiFetchRaw.mockReset();
    harness.unregisterPush.mockReset().mockResolvedValue(undefined);
    harness.endBackgroundWork.mockReset();
    harness.beginBackgroundWork.mockReset().mockImplementation(async (maxMs: number) => ({
      budgetMs: maxMs,
      end: harness.endBackgroundWork,
    }));
    setMobileDebugSink((level, scope, args) => {
      harness.debugLogs.push({ level, scope, args });
    });
  });

  afterEach(async () => {
    setMobileDebugSink(undefined);
    if (root) {
      await act(async () => root.unmount());
    }
    vi.useRealTimers();
  });

  it('wraps refresh in beginBackgroundWork and releases the grant on success and failure without leaking tokens', async () => {
    seedPersistedSession('rt-secret-0');
    const order: string[] = [];
    harness.beginBackgroundWork.mockImplementation(async (maxMs: number) => {
      order.push(`begin:${maxMs}`);
      return {
        budgetMs: maxMs,
        end: () => {
          order.push('end');
          harness.endBackgroundWork();
        },
      };
    });
    harness.refresh.mockImplementationOnce(async () => {
      order.push('network');
      return {
        accessToken: 'at-secret-1',
        refreshToken: 'rt-secret-1',
        membership: fixtureMembership,
      };
    });

    await mountProvider();
    expect(order).toEqual(['begin:20000', 'network', 'end']);
    expect(harness.endBackgroundWork).toHaveBeenCalledTimes(1);

    harness.refresh.mockRejectedValueOnce(new Error('network timeout'));
    let caughtError: unknown;
    await act(async () => {
      try {
        await auth.refreshAccessToken();
      } catch (error) {
        caughtError = error;
      }
    });
    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toBe('network timeout');
    expect(order).toEqual(['begin:20000', 'network', 'end', 'begin:20000', 'end']);
    expect(harness.endBackgroundWork).toHaveBeenCalledTimes(2);

    const authLogs = harness.debugLogs.filter((entry) => entry.scope === 'auth');
    expect(authLogs.some((entry) => entry.args[0] === 'refresh started')).toBe(true);
    expect(authLogs.some((entry) => entry.args[0] === 'refresh succeeded')).toBe(true);
    expect(authLogs.some((entry) => entry.args[0] === 'refresh failed')).toBe(true);
    const serialized = JSON.stringify(authLogs);
    expect(serialized).not.toContain('rt-secret-0');
    expect(serialized).not.toContain('rt-secret-1');
    expect(serialized).not.toContain('at-secret-1');
  });

  it('continues refreshing when beginBackgroundWork rejects', async () => {
    seedPersistedSession('rt-bg-reject');
    harness.beginBackgroundWork.mockRejectedValueOnce(new Error('native unavailable'));
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-bg-ok',
      refreshToken: 'rt-bg-ok',
      membership: fixtureMembership,
    });

    await mountProvider();
    expect(harness.refresh).toHaveBeenCalledTimes(1);
    expect(harness.refresh).toHaveBeenCalledWith('rt-bg-reject');
  });

  it('tries the newer active vault token before the compatibility mirror after a partial persistence crash', async () => {
    seedPersistedSession('rt-vault-newer', 'rt-compat-older');
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-next',
      refreshToken: 'rt-next',
      membership: fixtureMembership,
    });

    await mountProvider();

    expect(harness.refresh).toHaveBeenCalledTimes(1);
    expect(harness.refresh).toHaveBeenCalledWith('rt-vault-newer');
    expect(JSON.parse(harness.storage.get(AUTH_SESSION_KEY)!).refreshToken).toBe('rt-next');
  });

  it('falls back to the compatibility mirror when vault token is stale, and stops immediately on DEVICE_MISMATCH', async () => {
    seedPersistedSession('rt-vault-stale', 'rt-compat-newer');
    harness.refresh
      .mockRejectedValueOnce(new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'stale'))
      .mockResolvedValueOnce({
        accessToken: 'at-compat-ok',
        refreshToken: 'rt-compat-rotated',
        membership: fixtureMembership,
      });

    await mountProvider();

    expect(harness.refresh.mock.calls).toEqual([['rt-vault-stale'], ['rt-compat-newer']]);
    expect(JSON.parse(harness.storage.get(AUTH_SESSION_KEY)!).refreshToken).toBe('rt-compat-rotated');
    expect(
      JSON.parse(harness.storage.get(MOBILE_ACCOUNT_VAULT_KEY)!).resources[fixtureAccountKey].refreshToken,
    ).toBe('rt-compat-rotated');

    await act(async () => root.unmount());
    harness.refresh.mockReset();
    seedPersistedSession('rt-vault-mismatch', 'rt-compat-second');
    harness.refresh.mockRejectedValueOnce(new AuthApiError('DEVICE_MISMATCH', 401, 'mismatch'));

    await mountProvider();
    expect(harness.refresh.mock.calls).toEqual([['rt-vault-mismatch']]);
    expect(
      JSON.parse(harness.storage.get(MOBILE_ACCOUNT_VAULT_KEY)!).resources[fixtureAccountKey]?.refreshToken,
    ).toBe('rt-vault-mismatch');
  });

  it('blocks concurrent refresh during slow clearLocalSession (even if login initialize bumps generation) and allows refresh again after cleanup completes', async () => {
    seedPersistedSession('rt-active');
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-initial',
      refreshToken: 'rt-rotated',
      membership: fixtureMembership,
    });

    await mountProvider();
    expect(harness.refresh).toHaveBeenCalledTimes(1);

    let resolvePush!: () => void;
    harness.unregisterPush.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolvePush = resolve; }),
    );

    let terminatePromise!: Promise<void>;
    await act(async () => {
      terminatePromise = auth.terminateSession('SESSION_EXPIRED');
    });

    await act(async () => {
      void auth.dispatchLoginAction({ type: 'initialize' });
    });

    const duringCleanup = await act(async () => auth.refreshAccessToken());
    expect(duringCleanup).toBeNull();
    expect(harness.refresh).toHaveBeenCalledTimes(1);
    expect(harness.beginBackgroundWork).toHaveBeenCalledTimes(1);

    resolvePush();
    await act(async () => {
      await terminatePromise;
    });
    expect(harness.storage.has(AUTH_SESSION_KEY)).toBe(false);

    seedPersistedSession('rt-fresh-after-cleanup');
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-fresh',
      refreshToken: 'rt-fresh-next',
      membership: fixtureMembership,
    });
    const afterCleanup = await act(async () => auth.refreshAccessToken());
    expect(afterCleanup).toBe('at-fresh');
    expect(harness.refresh).toHaveBeenLastCalledWith('rt-fresh-after-cleanup');
  });

  it('keeps recovery retries working under background-reported AppState (e.g. CarPlay) and protects each retry with beginBackgroundWork', async () => {
    vi.useFakeTimers();
    seedPersistedSession('rt-carplay-offline');
    harness.appState = 'background';
    harness.refresh.mockRejectedValueOnce(new Error('offline'));

    await mountProvider();
    expect(harness.refresh).toHaveBeenCalledTimes(1);
    expect(harness.endBackgroundWork).toHaveBeenCalledTimes(1);

    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-carplay-recovered',
      refreshToken: 'rt-carplay-recovered',
      membership: fixtureMembership,
    });
    await act(async () => {
      for (const listener of harness.network) {
        listener({ isConnected: true, isInternetReachable: true });
      }
    });
    expect(harness.refresh).toHaveBeenCalledTimes(2);
    expect(harness.refresh).toHaveBeenLastCalledWith('rt-carplay-offline');
    expect(harness.beginBackgroundWork).toHaveBeenCalledTimes(2);
    expect(harness.endBackgroundWork).toHaveBeenCalledTimes(2);
  });

  it('releases the background work grant when the server rejects the refresh token', async () => {
    seedPersistedSession('rt-rejected');
    harness.refresh.mockRejectedValueOnce(
      new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'invalid'),
    );

    await mountProvider();

    expect(harness.endBackgroundWork).toHaveBeenCalledTimes(1);
    const failedLog = harness.debugLogs.find(
      (entry) => entry.scope === 'auth' && entry.args[0] === 'refresh failed',
    );
    expect(failedLog?.args[1]).toEqual(
      expect.objectContaining({
        rejected: true,
        status: 401,
        code: 'INVALID_REFRESH_TOKEN',
      }),
    );
  });

  it('M1: does not roll back the vault to the old token if generation advances after vault persist', async () => {
    seedPersistedSession('rt-m1-old');
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-m1-next',
      refreshToken: 'rt-m1-next',
      membership: fixtureMembership,
    });
    let bumped = false;
    harness.onSetSecureItem = (key) => {
      if (key === AUTH_SESSION_KEY && !bumped) {
        bumped = true;
        void auth.dispatchLoginAction({ type: 'initialize' });
      }
    };

    await mountProvider();

    expect(
      JSON.parse(harness.storage.get(MOBILE_ACCOUNT_VAULT_KEY)!).resources[fixtureAccountKey].refreshToken,
    ).toBe('rt-m1-next');
    expect(JSON.parse(harness.storage.get(AUTH_SESSION_KEY)!).refreshToken).toBe('rt-m1-next');
  });

  it('M2: logs out active account B when B is rejected and compat fallback A belongs to an inactive account', async () => {
    const memberA = {
      ...fixtureMembership,
      id: 'mem-a',
      passportId: 'pass-a',
      displayName: 'Account A',
      email: 'a@example.invalid',
    };
    const memberB = {
      ...fixtureMembership,
      id: 'mem-b',
      passportId: 'pass-b',
      displayName: 'Account B',
      email: 'b@example.invalid',
    };
    const keyA = accountVaultKey('cn', memberA.id);
    const keyB = accountVaultKey('cn', memberB.id);
    harness.storage.set(
      MOBILE_ACCOUNT_VAULT_KEY,
      JSON.stringify({
        version: 1,
        activeAccountKey: keyB,
        resources: {
          [keyA]: {
            realm: 'cn',
            refreshToken: 'rt-a-0',
            metadata: {
              membershipId: memberA.id,
              passportId: memberA.passportId,
              displayName: memberA.displayName,
              email: memberA.email,
              avatarUrl: null,
              kind: memberA.kind,
              role: memberA.role,
              orgId: memberA.orgId,
              orgName: memberA.orgName,
              orgLogoUrl: null,
            },
            lastUsedAt: 50,
          },
          [keyB]: {
            realm: 'cn',
            refreshToken: 'rt-b-expired',
            metadata: {
              membershipId: memberB.id,
              passportId: memberB.passportId,
              displayName: memberB.displayName,
              email: memberB.email,
              avatarUrl: null,
              kind: memberB.kind,
              role: memberB.role,
              orgId: memberB.orgId,
              orgName: memberB.orgName,
              orgLogoUrl: null,
            },
            lastUsedAt: 100,
          },
        },
        passports: {},
      }),
    );
    harness.storage.set(
      AUTH_SESSION_KEY,
      JSON.stringify({ version: 1, realm: 'cn', refreshToken: 'rt-a-0' }),
    );
    harness.storage.set(
      USER_PROFILE_KEY,
      JSON.stringify({ version: 2, accountKey: keyB, user: memberB }),
    );

    harness.refresh
      .mockRejectedValueOnce(new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'B revoked'))
      .mockResolvedValueOnce({
        accessToken: 'at-a-1',
        refreshToken: 'rt-a-1',
        membership: memberA,
      });

    await mountProvider();

    expect(harness.refresh.mock.calls).toEqual([['rt-b-expired'], ['rt-a-0']]);
    expect(auth.user).toBeNull();
    expect(auth.isAuthenticated).toBe(false);
    const vaultAfter = JSON.parse(harness.storage.get(MOBILE_ACCOUNT_VAULT_KEY)!);
    expect(vaultAfter.resources[keyB]).toBeUndefined();
  });

  it('M3: preserves server-rotated refresh token in the vault even if auth generation changes mid-refresh', async () => {
    seedPersistedSession('rt-m3-0');
    let resolveRefresh!: (value: { accessToken: string; refreshToken: string; membership: typeof fixtureMembership }) => void;
    harness.refresh.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRefresh = resolve; }),
    );

    await mountProvider();
    expect(harness.refresh).toHaveBeenCalledWith('rt-m3-0');

    await act(async () => {
      void auth.dispatchLoginAction({ type: 'initialize' });
    });

    await act(async () => {
      resolveRefresh({
        accessToken: 'at-m3-1',
        refreshToken: 'rt-m3-1',
        membership: fixtureMembership,
      });
    });

    const vaultAfter = JSON.parse(harness.storage.get(MOBILE_ACCOUNT_VAULT_KEY)!);
    expect(vaultAfter.resources[fixtureAccountKey].refreshToken).toBe('rt-m3-1');
    expect(auth.isAuthenticated).toBe(false);
  });

  it('M4: deduplicates concurrent 401 refreshes and applies cooldown when a freshly minted token still gets 401', async () => {
    const { ApiError } = await import('@/api/client');
    seedPersistedSession('rt-m4-0');
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-m4-0',
      refreshToken: 'rt-m4-1',
      membership: fixtureMembership,
    });

    await mountProvider();
    expect(harness.refresh).toHaveBeenCalledTimes(1);

    let rejectSecondInitial!: (err: unknown) => void;
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-m4-1',
      refreshToken: 'rt-m4-2',
      membership: fixtureMembership,
    });
    harness.apiFetchRaw
      .mockRejectedValueOnce(new ApiError('TOKEN_EXPIRED', 401, 'req1 expired'))
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectSecondInitial = reject; }),
      )
      .mockResolvedValueOnce({ ok: 'req1-recovered' })
      .mockResolvedValueOnce({ ok: 'req2-reused-token' });

    let req2Promise!: Promise<unknown>;
    await act(async () => {
      const req1 = auth.apiFetch('/a', { baseUrl: 'https://relay.example.invalid' });
      req2Promise = auth.apiFetch('/b', { baseUrl: 'https://relay.example.invalid' });
      await expect(req1).resolves.toEqual({ ok: 'req1-recovered' });
    });
    expect(harness.refresh).toHaveBeenCalledTimes(2);

    await act(async () => {
      rejectSecondInitial(new ApiError('TOKEN_EXPIRED', 401, 'req2 stale token'));
      await expect(req2Promise).resolves.toEqual({ ok: 'req2-reused-token' });
    });
    expect(harness.refresh).toHaveBeenCalledTimes(2);

    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-m4-2',
      refreshToken: 'rt-m4-3',
      membership: fixtureMembership,
    });
    harness.apiFetchRaw.mockRejectedValue(new ApiError('TOKEN_EXPIRED', 401, 'still 401'));

    await act(async () => {
      await expect(auth.apiFetch('/relay/ping', { baseUrl: 'https://relay.example.invalid' }))
        .rejects.toMatchObject({ status: 401, code: 'TOKEN_EXPIRED' });
    });
    expect(harness.refresh).toHaveBeenCalledTimes(3);

    await act(async () => {
      await expect(auth.apiFetch('/relay/ping', { baseUrl: 'https://relay.example.invalid' }))
        .rejects.toMatchObject({ status: 401, code: 'TOKEN_EXPIRED' });
      await expect(auth.apiFetch('/relay/ping', { baseUrl: 'https://relay.example.invalid' }))
        .rejects.toMatchObject({ status: 401, code: 'TOKEN_EXPIRED' });
    });
    expect(harness.refresh).toHaveBeenCalledTimes(3);
  });

  it('M5: defers refresh without logging out when remaining iOS background budget is too low, then recovers when budget returns', async () => {
    vi.useFakeTimers();
    seedPersistedSession('rt-m5-0');
    harness.appState = 'background';
    harness.beginBackgroundWork.mockImplementationOnce(async () => ({
      budgetMs: 2_000,
      end: harness.endBackgroundWork,
    }));

    await mountProvider();

    expect(harness.refresh).not.toHaveBeenCalled();
    expect(harness.endBackgroundWork).toHaveBeenCalledTimes(1);
    expect(auth.recoveringSession).toBe(true);
    expect(harness.storage.has(AUTH_SESSION_KEY)).toBe(true);
    expect(
      harness.debugLogs.some(
        (entry) => entry.scope === 'auth' && entry.args[0] === 'refresh deferred: low background budget',
      ),
    ).toBe(true);

    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-m5-1',
      refreshToken: 'rt-m5-1',
      membership: fixtureMembership,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    expect(harness.refresh).toHaveBeenCalledTimes(1);
    expect(harness.refresh).toHaveBeenCalledWith('rt-m5-0');
    expect(auth.user?.id).toBe(fixtureMembership.id);
    expect(await auth.getAccessToken()).toBe('at-m5-1');
  });

  it('M5 foreground guard & retryable: never defers in active foreground and marks deferred error retryable', async () => {
    seedPersistedSession('rt-m5-fg');
    harness.appState = 'active';
    harness.beginBackgroundWork.mockImplementationOnce(async () => ({
      budgetMs: 2_000,
      end: harness.endBackgroundWork,
    }));
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-m5-fg',
      refreshToken: 'rt-m5-fg-next',
      membership: fixtureMembership,
    });

    await mountProvider();
    expect(harness.refresh).toHaveBeenCalledTimes(1);

    harness.appState = 'background';
    harness.beginBackgroundWork.mockImplementationOnce(async () => ({
      budgetMs: 2_000,
      end: harness.endBackgroundWork,
    }));
    let caught: unknown;
    await act(async () => {
      try {
        await auth.refreshAccessToken();
      } catch (error) {
        caught = error;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error & { retryable?: boolean }).message).toBe('AUTH_BACKGROUND_BUDGET_LOW');
    expect((caught as Error & { retryable?: boolean }).retryable).toBe(true);
    expect(isAutoRecoveringRemoteError(caught)).toBe(true);
  });

  it('M4 bypass & exponential backoff: throttles direct refreshAccessToken storms with 15s -> 30s backoff', async () => {
    vi.useFakeTimers();
    seedPersistedSession('rt-m4-exp-0');
    harness.refresh
      .mockResolvedValueOnce({
        accessToken: 'at-exp-0',
        refreshToken: 'rt-exp-1',
        membership: fixtureMembership,
      })
      .mockResolvedValueOnce({
        accessToken: 'at-exp-1',
        refreshToken: 'rt-exp-2',
        membership: fixtureMembership,
      })
      .mockResolvedValueOnce({
        accessToken: 'at-exp-2',
        refreshToken: 'rt-exp-3',
        membership: fixtureMembership,
      });

    await mountProvider();
    expect(harness.refresh).toHaveBeenCalledTimes(1);

    let tokenA: string | null = null;
    let tokenB: string | null = null;
    await act(async () => {
      tokenA = await auth.refreshAccessToken();
      tokenB = await auth.refreshAccessToken();
    });
    expect(tokenA).toBe('at-exp-1');
    expect(tokenB).toBe('at-exp-1');
    expect(harness.refresh).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      tokenA = await auth.refreshAccessToken();
    });
    expect(tokenA).toBe('at-exp-2');
    expect(harness.refresh).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      tokenB = await auth.refreshAccessToken();
    });
    expect(tokenB).toBe('at-exp-2');
    expect(harness.refresh).toHaveBeenCalledTimes(3);
  });

  it('M1 mirror error: retains committed vault token when legacy compatibility mirror write throws', async () => {
    seedPersistedSession('rt-m1-mirror-old');
    harness.refresh.mockResolvedValueOnce({
      accessToken: 'at-m1-mirror-next',
      refreshToken: 'rt-m1-mirror-next',
      membership: fixtureMembership,
    });
    harness.onSetSecureItem = (key) => {
      if (key === AUTH_SESSION_KEY) {
        throw new Error('keychain mirror busy');
      }
    };

    await mountProvider();

    expect(
      JSON.parse(harness.storage.get(MOBILE_ACCOUNT_VAULT_KEY)!).resources[fixtureAccountKey].refreshToken,
    ).toBe('rt-m1-mirror-next');
    expect(await auth.getAccessToken()).toBe('at-m1-mirror-next');
  });
});
