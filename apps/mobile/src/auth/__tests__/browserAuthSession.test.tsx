// @vitest-environment jsdom
import React, { act, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  platform: 'android',
  refresh: vi.fn(),
  resourceRequest: vi.fn(),
  network: new Set<(state: { isConnected: boolean }) => void>(),
  replaceRoute: vi.fn(),
  pushRoute: vi.fn(),
  segments: ['index'],
  alert: vi.fn(),
  closeAccount: undefined as (() => void) | undefined,
  storage: new Map<string, string>(),
  asyncStorage: new Map<string, string>(),
  chatFiles: new Map<string, string>(),
  removeChatFile: vi.fn(),
  readSecure: vi.fn(),
  deleteSecure: vi.fn(),
  writeSecure: vi.fn(),
  logoutCleanup: vi.fn(),
  unregisterPush: vi.fn(),
  clearAnalyticsConsent: vi.fn(async () => {}),
  clearOutbox: vi.fn(async () => {}),
  clearComposerDrafts: vi.fn(async () => {}),
  clearSpeaker: vi.fn(),
  retrySpeaker: vi.fn(),
  prepareBeta: vi.fn(),
  appStates: new Set<(state: string) => void>(),
  links: new Set<(event: { url: string }) => void>(),
  open: vi.fn(),
  exchange: vi.fn(),
  selectAccount: vi.fn(),
  requestBinding: vi.fn(),
  requestVerification: vi.fn(),
  providers: vi.fn(),
  initialUrl: vi.fn(),
  requestCode: vi.fn(),
  discoverOrganization: vi.fn(),
  verifyCode: vi.fn(),
  signup: vi.fn(),
  claimQrHandoff: vi.fn(),
  pollQrHandoff: vi.fn(),
  clientOptions: [] as Array<{ region?: string; capabilities?: readonly string[] }>,
  crossRealm: false,
  state: 0,
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ replace: native.replaceRoute, push: native.pushRoute }),
  useSegments: () => native.segments,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, values?: { name: string }) => values ? `${key}[${values.name}]` : key }),
}));
vi.mock('@/session/projectIconDiskCacheExpo', () => ({ clearProjectIconDiskCache: async () => {} }));
vi.mock('../../../app/(auth)/login', () => ({
  LoginScreen: ({ onClose }: { onClose?: () => void }) => { native.closeAccount = onClose; return null; },
}));
vi.mock('react-native', () => ({
  Alert: { alert: native.alert },
  Platform: { get OS() { return native.platform; } },
  AppState: {
    addEventListener: (_: string, listener: (state: string) => void) => {
      native.appStates.add(listener);
      return { remove: () => native.appStates.delete(listener) };
    },
  },
  Linking: {
    getInitialURL: native.initialUrl,
    addEventListener: (_: string, listener: (event: { url: string }) => void) => {
      native.links.add(listener);
      return { remove: () => native.links.delete(listener) };
    },
  },
  Keyboard: { dismiss() {} },
}));
vi.mock('expo-network', () => ({
  addNetworkStateListener: (listener: (state: { isConnected: boolean }) => void) => {
    native.network.add(listener);
    return { remove: () => native.network.delete(listener) };
  },
}));
vi.mock('expo-web-browser', () => ({
  maybeCompleteAuthSession() {}, openAuthSessionAsync: native.open,
}));
vi.mock('expo-modules-core', () => ({
  requireNativeModule: () => ({ addCustomField() {} }),
  requireOptionalNativeModule: () => null,
}));
vi.mock('@/config/env', () => ({
  BUILD_AUTH_REGION: 'cn', MOBILE_REDIRECT_URL: 'cindycn://auth',
  WECHAT_APP_ID: '', WECHAT_UNIVERSAL_LINK: '',
  IS_OTA_SELFHOST: false, MOBILE_VISUAL_MOCK_ENABLED: false,
  OAUTH_BROKER_API_BASE_URL: 'https://auth.example.invalid',
  getMobileEndpointForRealm: () => 'https://auth.example.invalid',
  getMobileEndpointRealmConfig: () => ({ crossRealmOrgLoginEnabled: native.crossRealm }),
  loadMobileEndpointsForRealm: async () => {},
  activateMobileSessionRealm() {}, resetMobileSessionRealm() {},
}));
vi.mock('@cindy/auth-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/auth-client')>();
  return {
    ...actual,
    CindyAuthClient: class {
      constructor(options: { region?: string; capabilities?: readonly string[] }) {
        native.clientOptions.push(options);
      }
      verifyCode = native.verifyCode;
      signup = native.signup;
      claimQrHandoff = native.claimQrHandoff;
      pollQrHandoff = native.pollQrHandoff;
      refresh = native.refresh;
      getProviders = native.providers;
      requestCode = native.requestCode;
      discoverSsoOrg = native.discoverOrganization;
      buildAuthorizeUrl = ({ state }: { state: string }) => `https://auth.example.invalid/authorize?state=${state}`;
      exchangeAuthorizationCode = native.exchange;
      selectAccount = native.selectAccount;
      requestBindingCode = native.requestBinding;
      requestSsoVerificationCode = native.requestVerification;
      logout = async () => {};
    },
  };
});
vi.mock('@cindy/auth-client/fixtures', () => ({ resolveLoginScenarioFetch: () => undefined }));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: native.readSecure,
  setSecureItem: native.writeSecure,
  deleteSecureItem: native.deleteSecure,
}));
vi.mock('@/auth/pkce', () => ({
  createPkcePair: async () => ({ codeVerifier: 'fixture-verifier', codeChallenge: 'fixture-challenge' }),
  createState: () => `fixture-state-${++native.state}`,
}));
vi.mock('@/auth/deviceId', () => ({ ensureDeviceId: async () => 'fixture-device', hasStoredDeviceId: async () => true }));
vi.mock('@/auth/mobileAccountVault', async (original) => ({
  ...(await original<typeof import('../mobileAccountVault')>()),
  clearMobileLoginCredentialsForLogout: native.logoutCleanup,
  listMobileSavedAccounts: () => [],
}));
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  apiFetchRaw: native.resourceRequest,
}));
vi.mock('@/auth/nativeSocial', () => ({}));
vi.mock('@/auth/ssoOrgHistory', () => ({ rememberSsoOrgIdentifier: async () => {} }));
vi.mock('@/auth/canaryChannelSync', () => ({}));
vi.mock('@/auth/xdOrgBetaDefault', () => ({}));
vi.mock('@/analytics/mobileTapdb', () => ({ setTapdbUser: async () => {}, clearTapdbUser: async () => {}, stopMobileTapdbReporting: async () => {} }));
vi.mock('@/analytics/analyticsConsentStore', () => ({ clearAnalyticsConsent: native.clearAnalyticsConsent }));
vi.mock('@/notifications/pushNotifications', () => ({ unregisterPushTokenBestEffort: native.unregisterPush }));
vi.mock('@/session/agentCapabilitiesCache', () => ({ resetAgentCapabilitiesCache: async () => {} }));
vi.mock('@/session/composerPaletteCache', () => ({ resetComposerPaletteCache: async () => {} }));
vi.mock('@/device-link/remoteResourceCache', () => ({ clearRemoteResourceCache: async () => {} }));
vi.mock('@/session/mobileHomeListCache', () => ({ clearCachedHomeListSnapshot: async () => {} }));
vi.mock('@/remote-desktop/credentialIdentity', () => ({ updateCredentialAccessToken() {} }));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async (key: string) => native.chatFiles.get(key) ?? null,
  write: async (key: string, value: string) => { native.chatFiles.set(key, value); },
  remove: native.removeChatFile,
  files: async () => [...native.chatFiles.keys()],
}) }));
vi.mock('@/session/cacheWriteNotice', () => ({ notifyCacheWriteFailure: vi.fn() }));
vi.mock('@/session/mobileSessionMessageCache', () => ({ clearCachedSessionMessages: async () => {} }));
vi.mock('@/session/remoteHistoryDiskCache', () => ({ clearHistoryDisk: async () => {} }));
vi.mock('@/session/mobileDurableOutbox', () => ({ clearAllMobileDurableOutbox: native.clearOutbox }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => native.asyncStorage.get(key) ?? null,
    setItem: async (key: string, value: string) => { native.asyncStorage.set(key, value); },
    removeItem: async (key: string) => { native.asyncStorage.delete(key); },
    getAllKeys: async () => [...native.asyncStorage.keys()],
    multiRemove: async (keys: readonly string[]) => {
      for (const key of keys) native.asyncStorage.delete(key);
    },
    multiGet: async (keys: readonly string[]) => keys.map((key) => [key, native.asyncStorage.get(key) ?? null] as const),
    multiSet: async (entries: readonly (readonly [string, string])[]) => {
      for (const [key, value] of entries) native.asyncStorage.set(key, value);
    },
    clear: async () => { native.asyncStorage.clear(); },
  },
}));
vi.mock('@/session/composerDraftStore', () => ({ clearComposerDrafts: native.clearComposerDrafts }));
vi.mock('@/session/mobileVoiceCredentialStore', () => ({ clearAllMobileVoiceCredentials: async () => {} }));
vi.mock('@/session/mobileSpeakerFilterStorage', () => ({
  clearMobileSpeakerFilterForAccount: native.clearSpeaker,
  retryPendingMobileSpeakerFilterCleanup: native.retrySpeaker,
}));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({ setMobileVoiceDictionaryAccountScope() {}, clearAllMobileVoiceDictionaryCaches: async () => {} }));
vi.mock('@/session/mobileVoiceInteractionSoundStore', () => ({
  setMobileVoiceInteractionSoundAccountScope() {},
  hydrateMobileVoiceInteractionSounds: async () => {},
  clearAllMobileVoiceInteractionSounds: async () => {},
}));
vi.mock('@/session/mobileVoiceHistoryStore', () => ({ clearAllMobileVoiceInputHistories: async () => {} }));
vi.mock('@/debug/visualMock', () => ({}));
vi.mock('@/update/canaryChannelStore', () => ({ clearCanaryChannel: async () => {} }));
vi.mock('@/update/betaChannelStore', () => ({ prepareBetaChannelForDevice: native.prepareBeta }));
vi.mock('@/update/fetchLatestRelease', () => ({}));

import { AuthApiError, accountVaultKey, encodeQrLoginUrl } from '@cindy/auth-client';
import { ApiError } from '@/api/client';
import { MOBILE_ACCOUNT_VAULT_KEY } from '../mobileAccountVault';
import { AuthProvider, useAuth } from '../AuthContext';
import * as authOwner from '../authOwnerGeneration';
import {
  hasSyncedComposerDraft,
  readSyncedComposerDraft,
  resetSyncedComposerDraftStoreForTest,
  writeSyncedComposerDraft,
} from '@/session/syncedComposerDraftStore';
import {
  clearQrAddAccountSession,
  clearQrLoginIntent,
  getQrAddAccountSessionId,
  startQrAddAccountSession,
} from '../qrLoginIntent';
import { useQrLoginLinkNavigation } from '../useQrLoginLinkNavigation';
import AddAccountScreen from '../../../app/add-account';
import { redirectSystemPath } from '../../../app/+native-intent';

const pendingKey = 'cindy.mobile.auth.pendingOAuth';
const verifiedOutcome = {
  status: 'sso_verification_required', verificationTicket: 'fixture-ticket',
  channel: 'email', targetMasked: 'u***@example.invalid',
};
let auth: ReturnType<typeof useAuth>;
let root: Root;

function Probe() {
  auth = useAuth();
  return null;
}

function LoginScreenLifecycle() {
  const value = useAuth();
  const initialized = useRef(false);
  useEffect(() => {
    if (!value.initialized || value.isAuthenticated || initialized.current) return;
    initialized.current = true;
    void value.dispatchLoginAction({ type: 'initialize' });
  }, [value]);
  return null;
}

async function restartProvider() {
  await act(async () => root.unmount());
  root = createRoot(document.createElement('div'));
  await act(async () => { root.render(<AuthProvider><Probe /></AuthProvider>); });
}

async function mountLoginScreen(key: string) {
  await act(async () => {
    root.render(<AuthProvider><Probe /><LoginScreenLifecycle key={key} /></AuthProvider>);
  });
}

function callbackUrl(state = JSON.parse(native.storage.get(pendingKey)!).state as string) {
  return `cindycn://auth?code=fixture-code&state=${state}`;
}

async function start(kind: 'sso' | 'social' = 'sso') {
  await act(async () => {
    await auth.dispatchLoginAction(kind === 'sso'
      ? { type: 'discover-sso-org', org: 'example.invalid' }
      : { type: 'start-social-browser', provider: 'wechat', label: 'WeChat' });
  });
}

async function emitLink(url: string) {
  await act(async () => {
    for (const listener of native.links) listener({ url });
  });
}

describe('browser auth session lifecycle (real AuthProvider, mocked native/network boundaries)', () => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    native.platform = 'android';
    clearQrAddAccountSession();
    native.replaceRoute.mockReset();
    native.pushRoute.mockReset();
    native.segments = ['index'];
    native.alert.mockReset();
    native.closeAccount = undefined;
    native.crossRealm = false;
    native.refresh.mockReset();
    native.resourceRequest.mockReset();
    native.discoverOrganization.mockReset().mockResolvedValue({
      region: 'cn', orgName: 'Fixture Organization',
      connections: [{ connectionId: 'fixture-connection', connectionName: 'Fixture SSO', protocol: 'wecom' }],
    });
    native.providers.mockReset().mockResolvedValue({ social: ['wechat'], emailCode: true, smsCode: false });
    native.initialUrl.mockReset().mockResolvedValue(null);
    native.requestCode.mockReset().mockResolvedValue(undefined);
    native.storage.clear(); native.asyncStorage.clear(); native.chatFiles.clear();
    resetSyncedComposerDraftStoreForTest();
    native.removeChatFile.mockReset().mockImplementation(async (key: string) => { native.chatFiles.delete(key); });
    native.writeSecure.mockReset().mockImplementation(async (key: string, value: string) => { native.storage.set(key, value); });
    native.logoutCleanup.mockReset();
    native.unregisterPush.mockReset();
    native.clearAnalyticsConsent.mockClear();
    native.clearOutbox.mockReset().mockResolvedValue(undefined);
    native.clearComposerDrafts.mockReset().mockResolvedValue(undefined);
    native.clearSpeaker.mockReset().mockResolvedValue(undefined);
    native.retrySpeaker.mockReset().mockResolvedValue(undefined);
    native.prepareBeta.mockReset().mockResolvedValue(undefined);
    native.deleteSecure.mockReset().mockImplementation(async (key: string) => { native.storage.delete(key); });
    native.readSecure.mockReset().mockImplementation(async (key: string) => native.storage.get(key) ?? null);
    native.state = 0;
    native.open.mockReset().mockResolvedValue({ type: 'dismiss' });
    native.exchange.mockReset().mockResolvedValue(verifiedOutcome);
    native.selectAccount.mockReset().mockResolvedValue(verifiedOutcome);
    native.requestBinding.mockReset().mockResolvedValue(undefined);
    native.requestVerification.mockReset().mockResolvedValue(undefined);
    native.verifyCode.mockReset().mockResolvedValue(verifiedOutcome);
    native.signup.mockReset().mockResolvedValue(verifiedOutcome);
    native.claimQrHandoff.mockReset().mockResolvedValue({ expiresAt: new Date(Date.now() + 120_000).toISOString() });
    native.pollQrHandoff.mockReset().mockResolvedValue({ status: 'pending' });
    native.clientOptions.length = 0;
    root = createRoot(document.createElement('div'));
    await act(async () => { root.render(<AuthProvider><Probe /></AuthProvider>); });
    expect(auth.initialized).toBe(true);
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    expect(native.links.size).toBe(0);
    expect(native.appStates.size).toBe(0);
    vi.restoreAllMocks();
  });

  const profileKey = 'cindy.mobile.auth.userProfile';
  const sessionKey = 'cindy.mobile.auth.session.v1';
  const membership = {
    id: 'saved', passportId: 'passport', displayName: 'Saved', kind: 'personal',
    role: 'owner', email: null, orgName: null, orgId: null, orgLogoUrl: null, avatarUrl: null,
  };
  function seedSession(profileId: string) {
    const key = accountVaultKey('cn', membership.id);
    const metadata = { ...membership, membershipId: membership.id };
    native.storage.set(MOBILE_ACCOUNT_VAULT_KEY, JSON.stringify({
      version: 1, activeAccountKey: key, passports: {}, resources: {
        [key]: { realm: 'cn', metadata, lastUsedAt: 1, refreshToken: 'fixture-refresh' },
      },
    }));
    native.storage.set(profileKey, JSON.stringify({
      version: 1, accountKey: accountVaultKey('cn', profileId),
      user: { id: profileId, name: profileId, membershipKind: 'personal' },
    }));
  }

  it('restores the cached owner on unlock even while refresh is offline', async () => {
    seedSession(membership.id);
    let locked = true;
    native.readSecure.mockImplementation(async (key: string) => {
      if (locked && key === MOBILE_ACCOUNT_VAULT_KEY) throw new Error('locked');
      return native.storage.get(key) ?? null;
    });
    native.refresh.mockRejectedValue(new AuthApiError('NETWORK_ERROR', 0, 'offline'));
    await restartProvider();
    expect(auth.recoveringSession).toBe(true);
    expect(auth.initialized).toBe(false);
    expect(native.storage.has(profileKey)).toBe(true);

    locked = false;
    await act(async () => { for (const listener of native.appStates) listener('active'); });
    expect(auth.initialized && auth.isAuthenticated).toBe(true);
    expect(auth.user?.id).toBe(membership.id);
    expect(native.unregisterPush).not.toHaveBeenCalled();
  });

  it.each([
    new AuthApiError('SERVICE_UNAVAILABLE', 503, 'offline'),
    new AuthApiError('INVALID_RESPONSE', 401, 'gateway response'),
  ])('withholds another owner’s cache and recovers from $code on reconnect', async failure => {
    seedSession('different-owner');
    native.refresh.mockRejectedValue(failure);
    await restartProvider();
    expect(auth.recoveringSession).toBe(true);
    expect(auth.user).toBeNull();
    native.refresh.mockResolvedValue({ membership, accessToken: 'fixture-access', refreshToken: 'rotated' });
    await act(async () => { for (const listener of native.network) listener({ isConnected: true }); });
    expect(auth.initialized && auth.isAuthenticated).toBe(true);
    expect(auth.user?.id).toBe(membership.id);

    const denied = new ApiError('HTTP_401', 401, 'unauthorized');
    native.resourceRequest.mockRejectedValue(denied);
    await act(async () => {
      await expect(auth.apiFetch('/resource', { baseUrl: 'https://resource.example.invalid' })).rejects.toBe(denied);
    });
    expect(auth.user?.id).toBe(membership.id);
    expect(native.unregisterPush).not.toHaveBeenCalled();
  });

  it.each([false, true])('offers explicit login for a damaged vault without clearing it (initially locked: %s)', async initiallyLocked => {
    seedSession(membership.id);
    const vault = JSON.parse(native.storage.get(MOBILE_ACCOUNT_VAULT_KEY)!);
    vault.resources.damaged = { realm: 'cn' };
    const damagedVault = initiallyLocked ? JSON.stringify(vault) : '{bad-json';
    native.storage.set(MOBILE_ACCOUNT_VAULT_KEY, damagedVault);
    const savedSession = JSON.stringify({ version: 1, realm: 'cn', refreshToken: 'fixture-refresh' });
    native.storage.set(sessionKey, savedSession);
    let locked = initiallyLocked;
    native.readSecure.mockImplementation(async (key: string) => {
      if (locked && key === MOBILE_ACCOUNT_VAULT_KEY) throw new Error('locked');
      return native.storage.get(key) ?? null;
    });
    await restartProvider();
    if (initiallyLocked) {
      expect(auth.recoveringSession).toBe(true);
      locked = false;
      await act(async () => { for (const listener of native.appStates) listener('active'); });
    }
    expect(auth.initialized && !auth.isAuthenticated && !auth.recoveringSession).toBe(true);
    await act(async () => { await auth.dispatchLoginAction({ type: 'initialize' }); });
    expect(auth.authError).toBe('AUTH_VAULT_INVALID');
    expect(native.storage.get(MOBILE_ACCOUNT_VAULT_KEY)).toBe(damagedVault);
    expect(native.storage.get(sessionKey)).toBe(savedSession);
    expect(native.refresh).not.toHaveBeenCalled();
    expect(native.unregisterPush).not.toHaveBeenCalled();

    native.exchange.mockResolvedValue({
      status: 'ok', accessToken: 'fixture-access', refreshToken: 'repaired', expiresIn: 3600,
      membership,
    });
    await start();
    await emitLink(callbackUrl());
    expect(auth.user?.id).toBe(membership.id);
    expect(native.storage.get(sessionKey)).toContain('repaired');
    expect(native.storage.get(MOBILE_ACCOUNT_VAULT_KEY)).not.toContain('damaged');
  });

  it('returns to login after the auth service rejects the saved session', async () => {
    seedSession(membership.id);
    native.refresh.mockRejectedValue(new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'revoked'));
    await restartProvider();
    expect(auth.initialized && !auth.isAuthenticated && !auth.recoveringSession).toBe(true);
    expect(auth.authError).toBe('SESSION_EXPIRED');
    expect(native.storage.has(sessionKey)).toBe(false);
    expect(native.unregisterPush).toHaveBeenCalled();
  });

  it('starts legacy credential cleanup while device preparation is still pending', async () => {
    let releasePreparation!: () => void;
    native.prepareBeta.mockImplementation(async () => {
      await new Promise<void>((resolve) => { releasePreparation = resolve; });
    });
    native.deleteSecure.mockClear();
    await restartProvider();
    expect(native.deleteSecure).toHaveBeenCalledWith('cindy.mobile.auth.accountRefreshToken');
    expect(native.deleteSecure).toHaveBeenCalledWith('xdt.mobile.refreshToken');
    expect(auth.initialized).toBe(false);
    await act(async () => { releasePreparation(); });
    expect(auth.initialized).toBe(true);
  });

  it('starts the persisted session read while the account vault read is still pending', async () => {
    native.readSecure.mockClear();
    let releaseVaultRead!: () => void;
    native.readSecure.mockImplementation(async (key: string) => {
      if (key === MOBILE_ACCOUNT_VAULT_KEY) {
        await new Promise<void>((resolve) => { releaseVaultRead = resolve; });
      }
      return native.storage.get(key) ?? null;
    });
    await restartProvider();
    expect(native.readSecure).toHaveBeenCalledWith(sessionKey);
    expect(auth.initialized).toBe(false);
    await act(async () => { releaseVaultRead(); });
    expect(auth.initialized).toBe(true);
  });

  it('retries voiceprint cleanup on startup and foreground while signed out', async () => {
    expect(auth.isAuthenticated).toBe(false);
    expect(native.retrySpeaker).toHaveBeenCalledTimes(1);
    await act(async () => { for (const listener of native.appStates) listener('background'); });
    expect(native.retrySpeaker).toHaveBeenCalledTimes(1);
    await act(async () => { for (const listener of native.appStates) listener('active'); });
    expect(native.retrySpeaker).toHaveBeenCalledTimes(2);
  });

  it('keeps the foreground retry registered after cleanup fails at startup', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    native.retrySpeaker.mockRejectedValueOnce(new Error('keychain unavailable'));
    await restartProvider();
    expect(auth.initialized).toBe(true);
    expect(warn).toHaveBeenCalledWith('[auth] speaker filter cleanup pending; will retry');
    native.retrySpeaker.mockClear();
    await act(async () => { for (const listener of native.appStates) listener('active'); });
    expect(native.retrySpeaker).toHaveBeenCalledTimes(1);
  });

  it.each(['logout', 'terminateSession'] as const)('finishes %s credential cleanup when voiceprint deletion fails', async action => {
    const { setMobileAuthOwner, getMobileAuthOwner } = await import('../authOwnerGeneration');
    setMobileAuthOwner('speaker-fixture', 'cn');
    const owner = getMobileAuthOwner();
    native.storage.set('cindy.mobile.auth.session.v1', 'fixture session');
    native.storage.set('cindy.mobile.auth.userProfile', 'fixture user');
    native.logoutCleanup.mockImplementationOnce(async () => {
      native.storage.delete('cindy.mobile.auth.session.v1');
    });
    native.chatFiles.set('fixture-room.json', 'private chat history');
    native.clearSpeaker.mockRejectedValueOnce(new Error('keychain unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await act(async () => { await auth[action](); });
    expect(native.clearSpeaker).toHaveBeenCalledWith(owner.accountKey);
    expect(native.clearOutbox).toHaveBeenCalledTimes(1);
    expect(native.clearComposerDrafts).toHaveBeenCalledTimes(1);
    expect(native.chatFiles.size).toBe(0);
    expect(native.storage.has('cindy.mobile.auth.session.v1')).toBe(false);
    expect(native.storage.has('cindy.mobile.auth.userProfile')).toBe(false);
    expect(getMobileAuthOwner().accountKey).toBe('');
    expect(warn).toHaveBeenCalledWith('[auth] speaker filter cleanup pending; will retry');
  });

  it.each(['logout', 'terminateSession'] as const)('clears unsent synced composer drafts on %s so re-login reads empty', async action => {
    const loginPayload = {
      status: 'ok' as const,
      accessToken: 'fixture-access',
      refreshToken: 'fixture-refresh',
      expiresIn: 3600,
      membership: {
        id: 'fixture-org-user',
        kind: 'organization' as const,
        role: 'member' as const,
        displayName: 'Fixture',
        email: 'user@example.invalid',
        orgId: 'fixture-org',
        orgName: 'Fixture Organization',
      },
    };
    native.exchange.mockResolvedValue(loginPayload);
    await start();
    await emitLink(callbackUrl());
    expect(auth.isAuthenticated).toBe(true);

    writeSyncedComposerDraft('desktop-b', 'session-b', {
      deviceId: 'desktop-b',
      sessionKey: 'session-b',
      text: 'offline unsent draft',
      attachments: [],
      revision: 0,
      updatedAt: 1000,
      dirtyText: true,
    }, { immediate: true });
    writeSyncedComposerDraft('desktop-b', 'session-debounced', {
      deviceId: 'desktop-b',
      sessionKey: 'session-debounced',
      text: 'debounced unsent draft',
      attachments: [],
      revision: 0,
      updatedAt: 1001,
      dirtyText: true,
    });
    await Promise.resolve();
    expect((await readSyncedComposerDraft('desktop-b', 'session-b'))?.text).toBe('offline unsent draft');
    expect([...native.asyncStorage.keys()].some((key) => key.startsWith('@cindy/synced-composer-drafts'))).toBe(true);

    await act(async () => { await auth[action](); });
    expect([...native.asyncStorage.keys()].some((key) => key.startsWith('@cindy/synced-composer-drafts'))).toBe(false);

    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    await start();
    await emitLink(callbackUrl());
    expect(auth.isAuthenticated).toBe(true);
    expect(await readSyncedComposerDraft('desktop-b', 'session-b')).toBeUndefined();
    expect(await hasSyncedComposerDraft('session-b')).toBe(false);
    expect(await readSyncedComposerDraft('desktop-b', 'session-debounced')).toBeUndefined();
    expect(await hasSyncedComposerDraft('session-debounced')).toBe(false);
  });

  it('preserves persisted synced composer drafts when switching between saved accounts', async () => {
    const accountA = { ...membership, id: 'account-a', displayName: 'Account A' };
    const accountB = { ...membership, id: 'account-b', displayName: 'Account B' };
    const keyA = accountVaultKey('cn', accountA.id);
    const keyB = accountVaultKey('cn', accountB.id);
    native.storage.set(MOBILE_ACCOUNT_VAULT_KEY, JSON.stringify({
      version: 1,
      activeAccountKey: keyA,
      passports: {},
      resources: {
        [keyA]: { realm: 'cn', metadata: { ...accountA, membershipId: accountA.id }, lastUsedAt: 2, refreshToken: 'refresh-a' },
        [keyB]: { realm: 'cn', metadata: { ...accountB, membershipId: accountB.id }, lastUsedAt: 1, refreshToken: 'refresh-b' },
      },
    }));
    native.storage.set(profileKey, JSON.stringify({
      version: 1,
      accountKey: keyA,
      user: { id: accountA.id, name: accountA.displayName, membershipKind: 'personal' },
    }));
    native.refresh.mockImplementation(async (refreshToken: string) => (
      refreshToken === 'refresh-b'
        ? { membership: accountB, accessToken: 'access-b', refreshToken: 'refresh-b' }
        : { membership: accountA, accessToken: 'access-a', refreshToken: 'refresh-a' }
    ));

    await restartProvider();
    expect(auth.user?.id).toBe(accountA.id);

    writeSyncedComposerDraft('desktop-b', 'session-b', {
      deviceId: 'desktop-b',
      sessionKey: 'session-b',
      text: 'keep across switch',
      attachments: [],
      revision: 0,
      updatedAt: 1000,
      dirtyText: true,
    }, { immediate: true });
    await Promise.resolve();
    expect((await readSyncedComposerDraft('desktop-b', 'session-b'))?.text).toBe('keep across switch');

    await act(async () => { await auth.switchAccount(keyB); });
    expect(auth.user?.id).toBe(accountB.id);
    expect(await readSyncedComposerDraft('desktop-b', 'session-b')).toBeUndefined();
    expect([...native.asyncStorage.keys()].some((key) => key.startsWith('@cindy/synced-composer-drafts:v1:'))).toBe(true);

    await act(async () => { await auth.switchAccount(keyA); });
    expect(auth.user?.id).toBe(accountA.id);
    expect((await readSyncedComposerDraft('desktop-b', 'session-b'))?.text).toBe('keep across switch');
    expect(await hasSyncedComposerDraft('session-b')).toBe(true);
  });

  it('retries failed logout chat cleanup before a fresh login can persist or activate its identity', async () => {
    native.chatFiles.set('fixture-room.json', 'private chat history');
    native.removeChatFile.mockRejectedValueOnce(new Error('file busy'));
    await act(async () => { await auth.logout(); });
    expect(native.chatFiles.size).toBe(1);
    await restartProvider();
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    native.exchange.mockResolvedValue({
      status: 'ok', accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresIn: 3600,
      membership: { id: 'fixture-org-user', kind: 'organization', role: 'member', displayName: 'Fixture',
        email: 'user@example.invalid', orgId: 'fixture-org', orgName: 'Fixture Organization' },
    });
    native.removeChatFile.mockRejectedValueOnce(new Error('still busy'));
    await start();
    await emitLink(callbackUrl());
    expect(native.removeChatFile).toHaveBeenCalledTimes(2);
    expect(auth.isAuthenticated).toBe(false);
    expect(native.storage.has('cindy.mobile.auth.session.v1')).toBe(false);
    expect(native.storage.has('cindy.mobile.auth.accounts.v1')).toBe(false);
    expect(native.chatFiles.size).toBe(1);

    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    await start();
    await emitLink(callbackUrl());
    expect(native.chatFiles.size).toBe(0);
    expect(auth.isAuthenticated).toBe(true);
    expect(native.storage.get('cindy.mobile.auth.session.v1')).toContain('fixture-refresh');
  });

  it.each(['sso', 'social'] as const)('retains %s login on Android dismiss and accepts a delayed deep link', async (kind) => {
    await start(kind);
    expect(auth.loginState?.step).toBe('browser-redirect');
    expect(auth.isBusy).toBe(false);
    expect(auth.authError).toBeNull();
    expect(native.storage.has(pendingKey)).toBe(true);
    expect(native.exchange).not.toHaveBeenCalled();

    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledExactlyOnceWith('fixture-code', 'fixture-verifier');
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it.each(['access_denied', 'missing-code'])('surfaces a current terminal callback after dismiss (%s)', async error => {
    await start();
    const state = JSON.parse(native.storage.get(pendingKey)!).state;
    await emitLink(`cindycn://auth?state=${state}${error === 'access_denied' ? '&error=access_denied' : ''}`);
    expect(native.exchange).not.toHaveBeenCalled();
    expect(auth.loginState?.step).toBe('error');
    expect(auth.authError).toBe(error === 'access_denied' ? error : 'INVALID_AUTH_CODE');
    expect(native.storage.has(pendingKey)).toBe(false);
    await emitLink(callbackUrl(state));
    expect(native.exchange).not.toHaveBeenCalled();
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    await start();
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it.each(['wrong-state', 'missing-state'])('ignores an unowned error callback (%s)', async state => {
    await start();
    const pending = native.storage.get(pendingKey);
    await emitLink(`cindycn://auth?error=access_denied${state === 'wrong-state' ? '&state=old-state' : ''}`);
    expect(auth.loginState?.step).toBe('browser-redirect');
    expect(auth.authError).toBeNull();
    expect(native.storage.get(pendingKey)).toBe(pending);
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it.each(['native-cancel', 'close-account', 'error-link'])('reports complete storage failure and permits cancellation retry (%s)', async entry => {
    if (entry === 'close-account') await act(async () => { await auth.beginAddAccount(); });
    let finish!: (v: {type: 'cancel'}) => void;
    let opening!: Promise<unknown>;
    if (entry === 'native-cancel') {
      native.open.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await act(async () => { opening = auth.dispatchLoginAction({ type: 'start-social-browser', provider: 'wechat', label: 'WeChat' }).catch(e => e); });
    } else await start();
    const pending = native.storage.get(pendingKey);
    const url = callbackUrl();
    native.writeSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    native.deleteSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    await act(async () => {
      if (entry === 'native-cancel') { finish({type: 'cancel'}); await opening; }
      else if (entry === 'close-account') await auth.cancelAddAccount().catch(() => undefined);
      else for (const listener of native.links) listener({url: url.replace('code=fixture-code', 'error=access_denied')});
    });
    expect(auth.loginState?.step).toBe('error');
    expect(auth.authError).toBeTruthy();
    expect(native.storage.get(pendingKey)).toBe(pending);
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
    await act(async () => {
      if (entry === 'close-account') await auth.cancelAddAccount();
      else expect(await auth.dispatchLoginAction({type: 'reset'})).toBe(true);
    });
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it('keeps the add-account route open when cancellation fails and closes on retry', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    await act(async () => { root.render(<AuthProvider><Probe /><AddAccountScreen /></AuthProvider>); });
    native.writeSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    native.deleteSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    await act(async () => { native.closeAccount!(); });
    expect(auth.loginState?.step).toBe('error');
    expect(native.replaceRoute).not.toHaveBeenCalled();
    await act(async () => { native.closeAccount!(); });
    expect(native.replaceRoute).toHaveBeenCalledExactlyOnceWith('/devices');
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it('ignores repeated close taps while cancellation is pending, including storage failure', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    const pending = native.storage.get(pendingKey);
    const url = callbackUrl();
    await act(async () => { root.render(<AuthProvider><Probe /><AddAccountScreen /></AuthProvider>); });
    native.writeSecure.mockRejectedValue(new Error('fixture storage unavailable'));
    native.deleteSecure.mockRejectedValue(new Error('fixture storage unavailable'));
    const writes = native.writeSecure.mock.calls.length;
    await act(async () => { native.closeAccount!(); native.closeAccount!(); });
    expect(native.replaceRoute).not.toHaveBeenCalled();
    expect(native.writeSecure.mock.calls.length - writes).toBe(1);
    expect(auth.loginState?.step).toBe('error');
    expect(native.storage.get(pendingKey)).toBe(pending);
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
    native.writeSecure.mockImplementation(async (key: string, value: string) => { native.storage.set(key, value); });
    native.deleteSecure.mockImplementation(async (key: string) => { native.storage.delete(key); });
    await act(async () => { native.closeAccount!(); });
    expect(native.replaceRoute).toHaveBeenCalledExactlyOnceWith('/devices');
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it('surfaces a failed unmount cancellation without an unhandled rejection', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    const url = callbackUrl();
    await act(async () => { root.render(<AuthProvider><Probe /><AddAccountScreen /></AuthProvider>); });
    native.writeSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    native.deleteSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    await act(async () => { root.render(<AuthProvider><Probe /></AuthProvider>); });
    expect(auth.loginState?.step).toBe('error');
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
    await act(async () => { await auth.beginAddAccount(); });
    expect(native.storage.has(pendingKey)).toBe(false);
    expect(auth.loginState?.step).toBe('identifier');
  });

  it('handles a terminal native success redirect on iOS through the same error path', async () => {
    native.platform = 'ios';
    native.open.mockImplementationOnce(async (url: string) => ({
      type: 'success', url: `cindycn://auth?state=${new URL(url).searchParams.get('state')}&error=access_denied`,
    }));
    await act(async () => {
      await auth.dispatchLoginAction({type: 'start-social-browser', provider: 'wechat', label: 'WeChat'}).catch(() => undefined);
    });
    expect(auth.loginState?.step).toBe('error');
    expect(auth.authError).toBe('access_denied');
    expect(native.storage.has(pendingKey)).toBe(false);
    expect(native.exchange).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: verifiedOutcome, action: {type: 'request-sso-verification-code'}, request: native.requestVerification, step: 'sso-verification', args: ['fixture-ticket'] },
    { outcome: {status: 'select_account', loginTicket: 'fixture-ticket', accounts: []}, action: {type: 'select-account', accountId: 'fixture-account'}, request: native.selectAccount, step: 'account-selection', args: ['fixture-ticket', 'fixture-account'] },
    { outcome: {status: 'binding_required', bindType: 'email', bindTicket: 'fixture-ticket'}, action: {type: 'request-binding-code', contact: 'user@example.invalid'}, request: native.requestBinding, step: 'binding', args: ['fixture-ticket', 'email', 'user@example.invalid'] },
  ] as const)('allows $step actions before the browser settles without late cancel clearing new work', async fixture => {
    native.exchange.mockResolvedValueOnce(fixture.outcome);
    let finishBrowser!: (value: {type: 'cancel'}) => void;
    native.open.mockImplementationOnce(() => new Promise(resolve => { finishBrowser = resolve; }));
    let opening!: Promise<unknown>;
    await act(async () => { opening = auth.dispatchLoginAction({type: 'start-social-browser', provider: 'wechat', label: 'WeChat'}).catch(e => e); });
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe(fixture.step);
    let finishRequest!: () => void;
    fixture.request.mockImplementationOnce(() => new Promise(resolve => { finishRequest = () => resolve(verifiedOutcome); }));
    let requesting!: Promise<boolean>;
    await act(async () => { requesting = auth.dispatchLoginAction(fixture.action); });
    expect(fixture.request).toHaveBeenCalledExactlyOnceWith(...fixture.args);
    expect(auth.isBusy).toBe(true);
    await act(async () => { finishBrowser({type: 'cancel'}); await opening; });
    expect(auth.loginState?.step).toBe(fixture.step);
    expect(auth.isBusy).toBe(true);
    await act(async () => { finishRequest(); expect(await requesting).toBe(true); });
    expect(auth.isBusy).toBe(false);
  });

  it('retires expired credentials during cold initialization', async () => {
    native.storage.set(pendingKey, JSON.stringify({state: 'expired', codeVerifier: 'fixture-verifier', deviceId: 'fixture-device', realm: 'cn', label: 'SSO', createdAt: Date.now() - 11 * 60 * 1000}));
    await restartProvider();
    await mountLoginScreen('expired-cold');
    expect(auth.loginState?.step).toBe('identifier');
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it('queues expired cleanup before a newer browser credential write', async () => {
    native.storage.set(pendingKey, JSON.stringify({state: 'expired', codeVerifier: 'fixture-verifier', deviceId: 'fixture-device', realm: 'cn', label: 'SSO', createdAt: Date.now() - 11 * 60 * 1000}));
    await restartProvider();
    let finishDelete!: () => void;
    native.deleteSecure.mockImplementationOnce(() => new Promise<void>(resolve => {
      finishDelete = () => { native.storage.delete(pendingKey); resolve(); };
    }));
    await mountLoginScreen('expired-cleanup');
    let opening!: Promise<boolean>;
    await act(async () => { opening = auth.dispatchLoginAction({type: 'reset'}).then(() => auth.dispatchLoginAction({type: 'start-social-browser', provider: 'wechat', label: 'WeChat'})); });
    await act(async () => { finishDelete(); await opening; });
    expect(auth.loginState?.step).toBe('browser-redirect');
    expect(JSON.parse(native.storage.get(pendingKey)!).state).not.toBe('expired');
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it.each(['initial-url', 'initialize'] as const)('does not restore an add-account attempt after restart (%s)', async entry => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    const oldUrl = callbackUrl();
    if (entry === 'initial-url') native.initialUrl.mockResolvedValueOnce(oldUrl);
    await restartProvider();
    await mountLoginScreen('cold-add-account');
    expect(native.exchange).not.toHaveBeenCalled();
    expect(native.storage.has(pendingKey)).toBe(false);
    expect(auth.loginState?.step).toBe('identifier');
    await emitLink(oldUrl);
    expect(native.exchange).not.toHaveBeenCalled();
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(1);
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('retires add-account credentials on provider startup without a login screen or initial URL', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    await restartProvider();
    expect(native.initialUrl).toHaveReturned();
    expect(auth.initialized).toBe(true);
    expect(auth.loginState).toBeNull();
    expect(native.exchange).not.toHaveBeenCalled();
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it('does not let delayed startup cleanup retire a newly started login', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    const oldRecord = native.storage.get(pendingKey)!;
    let finishRead!: () => void;
    let delayed = false;
    native.readSecure.mockImplementation(async (key: string) => {
      if (key === pendingKey && !delayed) {
        delayed = true;
        return new Promise<string>(resolve => { finishRead = () => resolve(oldRecord); });
      }
      return native.storage.get(key) ?? null;
    });
    await restartProvider();
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    const newRecord = native.storage.get(pendingKey);
    await act(async () => { finishRead(); });
    expect(native.storage.get(pendingKey)).toBe(newRecord);
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('does not fail provider startup when stale add-account retirement cannot be persisted', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    const url = callbackUrl();
    native.writeSecure.mockRejectedValueOnce(new Error('fixture storage failure'));
    native.deleteSecure.mockImplementation(async (key: string) => {
      if (key === pendingKey) throw new Error('fixture storage failure');
      native.storage.delete(key);
    });
    await restartProvider();
    expect(auth.initialized).toBe(true);
    expect(auth.isBusy).toBe(false);
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
    native.deleteSecure.mockImplementation(async (key: string) => { native.storage.delete(key); });
    await restartProvider();
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it('keeps the add-account route mounted for a delayed warm auth link', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    await act(async () => { root.render(<AuthProvider><Probe /><AddAccountScreen /></AuthProvider>); });
    const url = callbackUrl();
    const target = redirectSystemPath({path: url, initial: false});
    if (target) await act(async () => { root.render(<AuthProvider><Probe /></AuthProvider>); });
    await emitLink(url);
    expect(target).toBeNull();
    expect(native.exchange).toHaveBeenCalledExactlyOnceWith('fixture-code', 'fixture-verifier');
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(native.replaceRoute).not.toHaveBeenCalled();
  });

  it.each([
    {outcome: verifiedOutcome, action: {type: 'request-sso-verification-code'}, request: native.requestVerification},
    {outcome: {status: 'select_account', loginTicket: 'fixture-ticket', accounts: []}, action: {type: 'select-account', accountId: 'fixture-account'}, request: native.selectAccount},
    {outcome: {status: 'binding_required', bindType: 'email', bindTicket: 'fixture-ticket'}, action: {type: 'request-binding-code', contact: 'user@example.invalid'}, request: native.requestBinding},
  ] as const)('blocks $action.type while add-account cancellation is persisting', async fixture => {
    native.exchange.mockResolvedValueOnce(fixture.outcome);
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    await emitLink(callbackUrl());
    let finishDelete!: () => void;
    native.deleteSecure.mockImplementationOnce(() => new Promise<void>(resolve => {
      finishDelete = () => { native.storage.delete(pendingKey); resolve(); };
    }));
    let closing!: Promise<void>;
    await act(async () => { closing = auth.cancelAddAccount(); });
    expect(auth.isBusy).toBe(true);
    await act(async () => {
      expect(await auth.dispatchLoginAction(fixture.action)).toBe(false);
    });
    expect(fixture.request).not.toHaveBeenCalled();
    await act(async () => { finishDelete(); await closing; });
    expect(auth.loginState).toBeNull();
    expect(auth.isBusy).toBe(false);
  });

  it('does not retire a new ordinary login after a delayed startup read of an old add-account record', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    const oldRecord = native.storage.get(pendingKey)!;
    let finishRead!: () => void;
    let delayed = false;
    native.readSecure.mockImplementation(async (key: string) => {
      if (key === pendingKey && !delayed) {
        delayed = true;
        return new Promise<string>(resolve => { finishRead = () => resolve(oldRecord); });
      }
      return native.storage.get(key) ?? null;
    });
    await restartProvider();
    await mountLoginScreen('ordinary-cold-login');
    expect(auth.loginState?.step).toBe('identifier');
    await start('social');
    const newRecord = native.storage.get(pendingKey);
    expect(JSON.parse(newRecord!).additionalAccount).toBe(false);
    await act(async () => { finishRead(); });
    expect(native.storage.get(pendingKey)).toBe(newRecord);
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it.each(['cancel', 'dismiss', 'success'] as const)('preserves a terminal Linking error when the browser later returns %s', async type => {
    native.platform = 'ios';
    let finishBrowser!: (value: {type: string; url?: string}) => void;
    native.open.mockImplementationOnce(() => new Promise(resolve => { finishBrowser = resolve; }));
    let opening!: Promise<unknown>;
    await act(async () => { opening = auth.dispatchLoginAction({type: 'start-social-browser', provider: 'wechat', label: 'WeChat'}).catch(e => e); });
    const errorUrl = callbackUrl().replace('code=fixture-code', 'error=access_denied');
    await emitLink(errorUrl);
    const errorState = auth.loginState;
    expect(errorState?.step).toBe('error');
    await act(async () => { finishBrowser({type, url: errorUrl}); await opening; });
    expect(auth.loginState).toBe(errorState);
    expect(auth.authError).toBe('access_denied');
    expect(native.exchange).not.toHaveBeenCalled();
    await act(async () => { await auth.dispatchLoginAction({type: 'reset'}); });
    native.platform = 'android';
    await start();
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('explicit reset cancels the pending login; its late callback cannot authenticate', async () => {
    await start();
    const oldCallback = callbackUrl();
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    expect(native.storage.has(pendingKey)).toBe(false);
    expect(auth.loginState?.step).toBe('identifier');
    await emitLink(oldCallback);
    expect(native.exchange).not.toHaveBeenCalled();
    expect(auth.authError).toBeNull();
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    await start();
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(1);
  });

  it.each(['late-link', 'in-flight'] as const)('keeps failed cancellation fenced until storage deletion can be retried (%s)', async timing => {
    await start();
    const oldCallback = callbackUrl();
    const pending = native.storage.get(pendingKey);
    let complete!: (value: typeof verifiedOutcome) => void;
    if (timing === 'in-flight') {
      native.exchange.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
      await emitLink(oldCallback);
    }
    native.writeSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    native.deleteSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    await act(async () => { expect(await auth.dispatchLoginAction({ type: 'reset' })).toBe(false); });
    expect(native.storage.get(pendingKey)).toBe(pending);
    expect(auth.loginState?.step).toBe('error');
    const error = auth.authError;
    await mountLoginScreen('remount-after-failed-cancel');
    await emitLink(oldCallback);
    if (timing === 'in-flight') await act(async () => { complete(verifiedOutcome); });
    expect(native.exchange).toHaveBeenCalledTimes(timing === 'in-flight' ? 1 : 0);
    expect(auth.loginState?.step).toBe('error');
    expect(auth.authError).toBe(error);
    await act(async () => { expect(await auth.dispatchLoginAction({ type: 'reset' })).toBe(true); });
    expect(native.storage.has(pendingKey)).toBe(false);
    expect(auth.loginState?.step).toBe('identifier');
    await start();
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(timing === 'in-flight' ? 2 : 1);
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('ignores a callback that starts while cancellation is still deleting credentials', async () => {
    await start();
    const url = callbackUrl();
    let deleted!: () => void;
    native.deleteSecure.mockImplementationOnce(() => new Promise<void>(resolve => {
      deleted = () => { native.storage.delete(pendingKey); resolve(); };
    }));
    let reset!: Promise<boolean>;
    await act(async () => { reset = auth.dispatchLoginAction({ type: 'reset' }); });
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
    expect(auth.isBusy).toBe(true);
    await act(async () => { deleted(); expect(await reset).toBe(true); });
    expect(auth.loginState?.step).toBe('identifier');
    expect(auth.authError).toBeNull();
  });

  it.each(['reset', 'close'] as const)('persists cancellation across restart when deletion fails (%s)', async action => {
    await start();
    const url = callbackUrl();
    native.deleteSecure.mockRejectedValueOnce(new Error('fixture deletion failure'));
    await act(async () => {
      if (action === 'reset') await auth.dispatchLoginAction({ type: 'reset' });
      else await auth.cancelAddAccount();
    });
    native.initialUrl.mockResolvedValue(url);
    await restartProvider();
    await mountLoginScreen('after-restart');
    expect(native.exchange).not.toHaveBeenCalled();
    expect(auth.loginState?.step).toBe('identifier');
  });

  it.each(['old-first', 'current-first'] as const)('does not deduplicate different callback states (%s)', async order => {
    await start();
    const oldUrl = callbackUrl();
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    await start();
    const currentUrl = callbackUrl();
    const pending = native.storage.get(pendingKey)!;
    let finishRead!: (value: string) => void;
    native.readSecure.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    await emitLink(order === 'old-first' ? oldUrl : currentUrl);
    await emitLink(order === 'old-first' ? currentUrl : oldUrl);
    await act(async () => { finishRead(pending); });
    expect(native.exchange).toHaveBeenCalledTimes(1);
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(auth.authError).toBeNull();
  });

  it('invalidates cold callback validation before a browser state has been restored', async () => {
    await start();
    const oldUrl = callbackUrl();
    const pending = native.storage.get(pendingKey)!;
    await restartProvider();
    let finishRead!: (value: string) => void;
    native.readSecure.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    await emitLink(oldUrl);
    expect(auth.loginState).toBeNull();
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    await start();
    await emitLink(callbackUrl());
    await act(async () => { finishRead(pending); });
    expect(native.exchange).toHaveBeenCalledTimes(1);
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(auth.authError).toBeNull();
  });

  it('ignores a duplicate success callback after its continuation is already displayed', async () => {
    await start();
    const url = callbackUrl();
    await emitLink(url);
    const state = auth.loginState;
    await emitLink(url);
    expect(native.exchange).toHaveBeenCalledTimes(1);
    expect(auth.loginState).toBe(state);
    expect(auth.authError).toBeNull();
  });


  it.each(['success', 'reject', 'cancel'] as const)('can reset a hung browser and fences its late %s result from the next attempt', async result => {
    let settle!: (value: any) => void;
    let fail!: (error: Error) => void;
    native.open.mockImplementationOnce(() => new Promise((resolve, reject) => { settle = resolve; fail = reject; }));
    let old!: Promise<boolean>;
    await act(async () => { old = auth.dispatchLoginAction({ type: 'start-social-browser', provider: 'wechat', label: 'WeChat' }); });
    expect(auth.loginState?.step).toBe('browser-redirect');
    expect(native.open).toHaveBeenCalledOnce();
    const oldCallback = callbackUrl();
    await act(async () => { expect(await auth.dispatchLoginAction({ type: 'reset' })).toBe(true); });
    expect(auth.isBusy).toBe(false);
    await start('social');
    const pending = native.storage.get(pendingKey);
    const state = auth.loginState;
    await act(async () => {
      if (result === 'reject') fail(new Error('old browser failed'));
      else settle(result === 'success' ? { type: 'success', url: oldCallback } : { type: 'cancel' });
      expect(await old).toBe(false);
    });
    expect(auth.loginState).toBe(state);
    expect(auth.authError).toBeNull();
    expect(native.storage.get(pendingKey)).toBe(pending);
    expect(native.exchange).not.toHaveBeenCalled();
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledOnce();
  });
  it('reports native browser launch failures without consuming the pending callback identity', async () => {
    native.open.mockRejectedValueOnce(new Error('BROWSER_UNAVAILABLE'));
    await start('social');
    expect(auth.authError).toBe('BROWSER_UNAVAILABLE');
    expect(auth.isBusy).toBe(false);
    expect(native.storage.has(pendingKey)).toBe(true);
  });

  it('an earlier attempt cannot consume the new attempt after cancel and retry', async () => {
    await start();
    const oldCallback = callbackUrl();
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    await start();
    const pending = native.storage.get(pendingKey);
    await emitLink(oldCallback);
    expect(native.exchange).not.toHaveBeenCalled();
    expect(auth.authError).toBeNull();
    expect(native.storage.get(pendingKey)).toBe(pending);
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(1);
    expect(auth.authError).toBeNull();
  });

  it('retaining the attempt does not extend its existing ten-minute PKCE lifetime', async () => {
    await start();
    const url = callbackUrl();
    const pending = JSON.parse(native.storage.get(pendingKey)!);
    vi.spyOn(Date, 'now').mockReturnValue(pending.createdAt + 10 * 60_000 + 1);
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
    expect(auth.authError).toBe('INVALID_AUTH_CODE');
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it.each(['android', 'ios'])('preserves normal successful browser callbacks on %s', async (platform) => {
    native.platform = platform;
    native.open.mockImplementation(async () => ({ type: 'success', url: callbackUrl() }));
    await start();
    expect(native.exchange).toHaveBeenCalledExactlyOnceWith('fixture-code', 'fixture-verifier');
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it.each([['ios', 'cancel'], ['ios', 'dismiss'], ['android', 'cancel']])('preserves cleanup for %s %s', async (platform, type) => {
    native.platform = platform;
    native.open.mockResolvedValue({ type });
    await act(async () => {
      await expect(auth.dispatchLoginAction({ type: 'discover-sso-org', org: 'example.invalid' }))
        .rejects.toMatchObject({ code: 'USER_CANCELLED' });
    });
    expect(native.storage.has(pendingKey)).toBe(false);
    expect(auth.loginState).toBeNull();
    expect(native.exchange).not.toHaveBeenCalled();
  });

  it.each([
    ['android', 'cancel', 'delayed'], ['android', 'cancel', 'failed'],
    ['ios', 'cancel', 'delayed'], ['ios', 'cancel', 'failed'],
    ['ios', 'dismiss', 'delayed'], ['ios', 'dismiss', 'failed'],
  ])('fences %s browser %s during %s credential deletion', async (platform, type, deletion) => {
    native.platform = platform;
    native.open.mockResolvedValueOnce({ type });
    let finishDelete!: () => void;
    if (deletion === 'failed') native.deleteSecure.mockRejectedValueOnce(new Error('fixture storage failure'));
    else native.deleteSecure.mockImplementationOnce(() => new Promise<void>(resolve => {
      finishDelete = () => { native.storage.delete(pendingKey); resolve(); };
    }));
    let result!: Promise<unknown>;
    await act(async () => {
      result = auth.dispatchLoginAction({ type: 'start-social-browser', provider: 'wechat', label: 'WeChat' })
        .catch(error => error);
    });
    await emitLink(callbackUrl(new URL(native.open.mock.calls[0][0]).searchParams.get('state')!));
    expect(native.exchange).not.toHaveBeenCalled();
    await act(async () => {
      if (deletion === 'delayed') finishDelete();
      expect(await result).toMatchObject({ code: 'USER_CANCELLED' });
    });
    expect(auth.loginState).toBeNull();
  });

  it('invalidates an exchange already running when the browser reports cancel', async () => {
    let finishBrowser!: (value: { type: string }) => void;
    let finishExchange!: (value: typeof verifiedOutcome) => void;
    native.open.mockImplementationOnce(() => new Promise(resolve => { finishBrowser = resolve; }));
    native.exchange.mockImplementationOnce(() => new Promise(resolve => { finishExchange = resolve; }));
    let result!: Promise<unknown>;
    await act(async () => {
      result = auth.dispatchLoginAction({ type: 'start-social-browser', provider: 'wechat', label: 'WeChat' })
        .catch(error => error);
    });
    await emitLink(callbackUrl());
    await act(async () => { finishBrowser({ type: 'cancel' }); await result; });
    expect(auth.loginState).toBeNull();
    await act(async () => { finishExchange(verifiedOutcome); });
    expect(auth.loginState).toBeNull();
    expect(auth.authError).toBeNull();
    expect(auth.isBusy).toBe(false);
  });

  it.each(['missing', 'valid'] as const)('ignores an old %s callback snapshot after a new OAuth write', async snapshot => {
    await restartProvider();
    await act(async () => { await auth.dispatchLoginAction({ type: 'initialize' }); });
    const old = JSON.stringify({ codeVerifier: 'old-verifier', deviceId: 'fixture-device', state: 'old-state', createdAt: Date.now(), label: 'Old', realm: 'cn' });
    let finishRead!: (value: string | null) => void;
    native.readSecure.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    await emitLink(callbackUrl('old-state'));
    await start('social');
    const pending = native.storage.get(pendingKey);
    const state = auth.loginState;
    await act(async () => { finishRead(snapshot === 'missing' ? null : old); });
    expect(native.storage.get(pendingKey)).toBe(pending);
    expect(auth.loginState).toBe(state);
    expect(native.exchange).not.toHaveBeenCalled();
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it.each([
    { outcome: verifiedOutcome, action: {type: 'request-sso-verification-code'}, request: native.requestVerification },
    { outcome: {status: 'select_account', loginTicket: 'fixture-ticket', accounts: []}, action: {type: 'select-account', accountId: 'fixture-account'}, request: native.selectAccount },
    { outcome: {status: 'binding_required', bindType: 'email', bindTicket: 'fixture-ticket'}, action: {type: 'request-binding-code', contact: 'user@example.invalid'}, request: native.requestBinding },
  ] as const)('blocks $action.type while session termination awaits cleanup', async fixture => {
    native.exchange.mockResolvedValueOnce(fixture.outcome);
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    await emitLink(callbackUrl());
    let failCleanup!: (error: Error) => void;
    native.unregisterPush.mockImplementationOnce(() => new Promise((_, reject) => { failCleanup = reject; }));
    let closing!: Promise<unknown>;
    await act(async () => { closing = auth.terminateSession('ACCOUNT_UNAVAILABLE').catch(error => error); });
    expect(auth.isBusy).toBe(true);
    await act(async () => { expect(await auth.dispatchLoginAction(fixture.action)).toBe(false); });
    expect(fixture.request).not.toHaveBeenCalled();
    await act(async () => { failCleanup(new Error('fixture cleanup failure')); await closing; });
    expect(auth.isBusy).toBe(false);
  });

  it('initializes a login page mounted during termination only after full cleanup', async () => {
    await start();
    let finishCleanup!: () => void;
    native.unregisterPush.mockImplementationOnce(() => new Promise<void>(resolve => { finishCleanup = resolve; }));
    let closing!: Promise<void>;
    let initializing!: Promise<boolean>;
    await act(async () => { closing = auth.terminateSession(); });
    native.providers.mockClear();
    await act(async () => { initializing = auth.dispatchLoginAction({ type: 'initialize' }); });
    expect(native.providers).not.toHaveBeenCalled();
    expect(auth.isBusy).toBe(true);
    await act(async () => { finishCleanup(); await closing; expect(await initializing).toBe(true); });
    expect(auth.loginState?.step).toBe('identifier');
    expect(auth.isBusy).toBe(false);
    await start();
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('revokes consent immediately and keeps saved-account activation behind pending logout cleanup', async () => {
    let finishUnregister!: () => void;
    native.unregisterPush.mockImplementationOnce(() => new Promise<void>(resolve => { finishUnregister = resolve; }));
    let logout!: Promise<void>;
    await act(async () => { logout = auth.logout(); });
    expect(finishUnregister).toBeDefined();
    expect(native.clearAnalyticsConsent).toHaveBeenCalledOnce();
    let settled = false;
    let activation!: Promise<unknown>;
    await act(async () => {
      activation = auth.switchAccount('missing-account').catch(error => error).finally(() => { settled = true; });
    });
    expect(settled).toBe(false);
    await act(async () => { finishUnregister(); await logout; });
    await expect(activation).resolves.toMatchObject({ code: 'SAVED_ACCOUNT_NOT_FOUND' });
  });

  it.each(['logout', 'terminateSession'] as const)('fences OAuth before %s awaits cleanup', async action => {
    await start();
    const url = callbackUrl();
    let failCleanup!: (error: Error) => void;
    const boundary = action === 'logout' ? native.logoutCleanup : native.unregisterPush;
    boundary.mockImplementationOnce(() => new Promise((_, reject) => { failCleanup = reject; }));
    let closing!: Promise<unknown>;
    await act(async () => { closing = auth[action]().catch(error => error); });
    expect(boundary).toHaveBeenCalledTimes(1);
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
    const cleanupError = new Error('fixture cleanup failure');
    await act(async () => { failCleanup(cleanupError); expect(await closing).toBe(cleanupError); });
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
  });

  it('does not let a delayed add-account close erase a newer login', async () => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    let finishDelete!: () => void;
    native.deleteSecure.mockImplementationOnce(() => {
      native.storage.delete(pendingKey);
      return new Promise<void>(resolve => { finishDelete = resolve; });
    });
    let closing!: Promise<void>;
    await act(async () => { closing = auth.cancelAddAccount(); });
    let reopening!: Promise<void>;
    await act(async () => { reopening = auth.beginAddAccount(); });
    await act(async () => { finishDelete(); await closing; await reopening; });
    await start();
    const pending = native.storage.get(pendingKey);
    const state = auth.loginState;
    expect(auth.loginState).toBe(state);
    expect(native.storage.get(pendingKey)).toBe(pending);
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('does not erase PKCE when Linking begins exchanging before Android dismiss resolves', async () => {
    let resolveExchange!: (value: typeof verifiedOutcome) => void;
    native.exchange.mockImplementation(() => new Promise((resolve) => { resolveExchange = resolve; }));
    native.open.mockImplementation(async () => {
      for (const listener of native.links) listener({ url: callbackUrl() });
      return { type: 'dismiss' };
    });
    await start();
    expect(native.exchange).toHaveBeenCalledTimes(1);
    expect(native.storage.has(pendingKey)).toBe(true);
    expect(auth.isBusy).toBe(true);
    await act(async () => { resolveExchange(verifiedOutcome); });
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(auth.authError).toBeNull();
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it('lets the latest reset win without publishing an older reset result', async () => {
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    await act(async () => {
      first = auth.dispatchLoginAction({ type: 'reset' });
      second = auth.dispatchLoginAction({ type: 'reset' });
      expect(second).not.toBe(first);
      expect(await first).toBe(false);
      expect(await second).toBe(true);
    });
    expect(auth.loginState?.step).toBe('identifier');
    expect(auth.isBusy).toBe(false);
    expect(native.exchange).not.toHaveBeenCalled();
  });

  it('invalidates an iOS browser callback on explicit reset without changing successful return handling', async () => {
    native.platform = 'ios';
    let complete!: (value: typeof verifiedOutcome) => void;
    native.exchange.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    native.open.mockImplementation(async () => ({ type: 'success', url: callbackUrl() }));
    let cancelled!: Promise<unknown>;
    await act(async () => {
      cancelled = auth.dispatchLoginAction({ type: 'discover-sso-org', org: 'example.invalid' })
        .catch(error => error);
    });
    expect(native.exchange).toHaveBeenCalledTimes(1);
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    await act(async () => { complete(verifiedOutcome); await cancelled; });
    expect(auth.loginState?.step).toBe('identifier');
    expect(auth.authError).toBeNull();
    expect(auth.isBusy).toBe(false);
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it('keeps callback busy when Android dismiss arrives after the exchange has started', async () => {
    let dismiss!: (value: { type: string }) => void;
    let complete!: (value: typeof verifiedOutcome) => void;
    native.open.mockImplementation(() => new Promise(resolve => { dismiss = resolve; }));
    native.exchange.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    let action!: Promise<boolean>;
    await act(async () => {
      action = auth.dispatchLoginAction({ type: 'discover-sso-org', org: 'example.invalid' });
    });
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(1);
    expect(auth.isBusy).toBe(true);
    await act(async () => { dismiss({ type: 'dismiss' }); await action; });
    expect(auth.isBusy).toBe(true);
    expect(native.storage.has(pendingKey)).toBe(true);
    await act(async () => { complete(verifiedOutcome); });
    expect(auth.isBusy).toBe(false);
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it.each(['success', 'failure'] as const)('reset and retry ignore the old exchange %s while the new exchange is running', async result => {
    let completeOld!: (value: typeof verifiedOutcome) => void;
    let rejectOld!: (error: Error) => void;
    let completeNew!: (value: typeof verifiedOutcome) => void;
    native.exchange
      .mockImplementationOnce(() => new Promise((resolve, reject) => { completeOld = resolve; rejectOld = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { completeNew = resolve; }));
    await start();
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(1);
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    expect(auth.loginState?.step).toBe('identifier');
    await start();
    const pending = native.storage.get(pendingKey);
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(2);
    expect(auth.isBusy).toBe(true);
    await act(async () => {
      if (result === 'success') completeOld(verifiedOutcome);
      else rejectOld(new Error('fixture exchange failure'));
    });
    expect(auth.loginState?.step).toBe('browser-redirect');
    expect(auth.authError).toBeNull();
    expect(auth.isBusy).toBe(true);
    expect(native.storage.get(pendingKey)).toBe(pending);
    await act(async () => { completeNew(verifiedOutcome); });
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(auth.isBusy).toBe(false);
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it.each(['before-callback', 'during-exchange'] as const)(
    'preserves browser login when the login screen remounts %s', async timing => {
      await mountLoginScreen('initial');
      await start();
      const url = callbackUrl();
      const pending = native.storage.get(pendingKey);
      let complete!: (value: typeof verifiedOutcome) => void;
      native.exchange.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
      if (timing === 'during-exchange') await emitLink(url);
      await mountLoginScreen('remounted-after-deep-link');
      expect(auth.loginState?.step).toBe('browser-redirect');
      expect(native.storage.get(pendingKey)).toBe(pending);
      if (timing === 'before-callback') await emitLink(url);
      expect(native.exchange).toHaveBeenCalledExactlyOnceWith('fixture-code', 'fixture-verifier');
      await act(async () => { complete(verifiedOutcome); });
      expect(auth.loginState?.step).toBe('sso-verification');
      expect(auth.authError).toBeNull();
      expect(native.storage.has(pendingKey)).toBe(false);
    },
  );

  it('still cancels and retries explicitly after the login screen has remounted', async () => {
    await mountLoginScreen('initial');
    await start();
    const oldUrl = callbackUrl();
    await mountLoginScreen('remounted-after-deep-link');
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    expect(auth.loginState?.step).toBe('identifier');
    expect(native.storage.has(pendingKey)).toBe(false);
    await start();
    await emitLink(oldUrl);
    expect(native.exchange).not.toHaveBeenCalled();
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(1);
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(auth.authError).toBeNull();
  });

  describe.each(['android', 'ios'])('completed browser exchange on %s', platform => {
    it.each([
      { outcome: { status: 'select_account', loginTicket: 'fixture-login-ticket', accounts: [] }, step: 'account-selection',
        action: { type: 'select-account', accountId: 'fixture-account' }, request: native.selectAccount,
        args: ['fixture-login-ticket', 'fixture-account'] },
      { outcome: { status: 'binding_required', bindType: 'email', bindTicket: 'fixture-bind-ticket' }, step: 'binding',
        action: { type: 'request-binding-code', contact: 'user@example.invalid' }, request: native.requestBinding,
        args: ['fixture-bind-ticket', 'email', 'user@example.invalid'] },
      { outcome: verifiedOutcome, step: 'sso-verification',
        action: { type: 'request-sso-verification-code' }, request: native.requestVerification,
        args: ['fixture-ticket'] },
    ] as const)('preserves $step and its ticket when navigation remounts the screen', async fixture => {
      native.platform = platform;
      native.exchange.mockResolvedValue(fixture.outcome);
      native.open.mockImplementation(async () => ({ type: 'success', url: callbackUrl() }));
      await mountLoginScreen('initial');
      await start();
      expect(auth.loginState?.step).toBe(fixture.step);
      expect(native.storage.has(pendingKey)).toBe(false);
      await mountLoginScreen('remounted-after-exchange');
      expect(auth.loginState?.step).toBe(fixture.step);
      await act(async () => { expect(await auth.dispatchLoginAction(fixture.action)).toBe(true); });
      expect(fixture.request).toHaveBeenCalledExactlyOnceWith(...fixture.args);
      expect(auth.authError).toBeNull();
      await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
      fixture.request.mockClear();
      await act(async () => { expect(await auth.dispatchLoginAction(fixture.action)).toBe(false); });
      expect(fixture.request).not.toHaveBeenCalled();
    });
  });

  it.each(['android', 'ios'])('retains the personal OAuth organization confirmation on %s', async platform => {
    native.platform = platform;
    native.exchange.mockResolvedValueOnce({
      status: 'ok', accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresIn: 3600,
      membership: { id: 'fixture-personal', kind: 'personal', role: 'owner', displayName: 'Fixture',
        email: 'user@example.invalid', orgId: null, orgName: null },
    });
    native.open.mockImplementation(async () => ({ type: 'success', url: callbackUrl() }));
    await mountLoginScreen('initial');
    await start('social');
    expect(auth.loginState).toMatchObject({ step: 'realm-confirmation', personalLoginAvailable: true });
    await mountLoginScreen('remounted-after-personal-exchange');
    expect(auth.loginState).toMatchObject({ step: 'realm-confirmation', personalLoginAvailable: true });
    await act(async () => { expect(await auth.dispatchLoginAction({ type: 'confirm-sso-realm' })).toBe(true); });
    expect(native.open).toHaveBeenCalledTimes(2);
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it.each(['sso', 'social'] as const)('offers login after an Android launcher cold start with unfinished %s', async kind => {
    native.open.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => {
      void auth.dispatchLoginAction(kind === 'sso'
        ? { type: 'discover-sso-org', org: 'example.invalid' }
        : { type: 'start-social-browser', provider: 'wechat', label: 'WeChat' });
    });
    expect(auth.loginState?.step).toBe('browser-redirect');
    const pending = native.storage.get(pendingKey);
    await restartProvider();
    native.providers.mockClear();
    await mountLoginScreen('initial');
    expect(auth.loginState?.step).toBe('identifier');
    expect(auth.isBusy).toBe(false);
    expect(auth.authError).toBeNull();
    expect(native.open).toHaveBeenCalledTimes(1);
    expect(native.exchange).not.toHaveBeenCalled();
    expect(native.storage.get(pendingKey)).toBe(pending);
    await mountLoginScreen('remounted');
    expect(native.providers).toHaveBeenCalledTimes(1);
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledExactlyOnceWith('fixture-code', 'fixture-verifier');
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('preserves the iOS cold browser wait and delayed callback', async () => {
    native.platform = 'ios';
    native.storage.set(pendingKey, JSON.stringify({
      state: 'fixture-cold-state', codeVerifier: 'fixture-verifier', deviceId: 'fixture-device',
      realm: 'cn', label: 'Fixture SSO', createdAt: Date.now(),
    }));
    await restartProvider();
    native.providers.mockClear();
    await mountLoginScreen('initial');
    expect(auth.loginState).toEqual({ step: 'browser-redirect', label: 'Fixture SSO' });
    expect(native.providers).not.toHaveBeenCalled();
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('rejects the interrupted Android callback once the user retries SSO discovery', async () => {
    await start();
    const oldUrl = callbackUrl();
    await restartProvider();
    await mountLoginScreen('cold-start');
    let finishDiscovery!: () => void;
    const discovery = await native.discoverOrganization.mock.results[0].value;
    native.discoverOrganization.mockImplementationOnce(() => new Promise(resolve => {
      finishDiscovery = () => resolve(discovery);
    }));
    let retry!: Promise<boolean>;
    await act(async () => {
      retry = auth.dispatchLoginAction({ type: 'discover-sso-org', org: 'example.invalid' });
    });
    expect(native.discoverOrganization).toHaveBeenCalledTimes(2);
    await emitLink(oldUrl);
    expect(native.exchange).not.toHaveBeenCalled();
    await act(async () => { finishDiscovery(); expect(await retry).toBe(true); });
    expect(auth.loginState?.step).toBe('browser-redirect');
    expect(native.open).toHaveBeenCalledTimes(2);
    await emitLink(oldUrl);
    expect(native.exchange).not.toHaveBeenCalled();
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('allows the Android callback continuation after cold start even if OAuth cleanup fails', async () => {
    await start();
    const url = callbackUrl();
    await restartProvider();
    await mountLoginScreen('cold-start');
    native.writeSecure.mockRejectedValue(new Error('fixture storage unavailable'));
    native.deleteSecure.mockRejectedValue(new Error('fixture storage unavailable'));
    await emitLink(url);
    expect(auth.loginState?.step).toBe('sso-verification');
    await act(async () => {
      expect(await auth.dispatchLoginAction({ type: 'request-sso-verification-code' })).toBe(true);
    });
    expect(native.requestVerification).toHaveBeenCalledExactlyOnceWith('fixture-ticket');
  });

  it.each(['email', 'phone'] as const)('cancels a restored OAuth attempt before starting %s login', async kind => {
    await start();
    const url = callbackUrl();
    await act(async () => root.unmount());
    root = createRoot(document.createElement('div'));
    await mountLoginScreen('cold-start');
    expect(auth.loginState?.step).toBe('identifier');
    let complete!: (value: typeof verifiedOutcome) => void;
    native.exchange.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await emitLink(url);
    expect(native.exchange).toHaveBeenCalledTimes(1);
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    expect(native.storage.has(pendingKey)).toBe(false);
    await act(async () => { await auth.dispatchLoginAction({
      type: 'request-code', kind, identifier: kind === 'email' ? 'user@example.invalid' : '+15555550123',
    }); });
    const current = auth.loginState;
    expect(current?.step).toBe('verification-code');
    await act(async () => { complete(verifiedOutcome); });
    expect(auth.loginState).toBe(current);
    expect(auth.authError).toBeNull();
    expect(auth.isAuthenticated).toBe(false);
  });

  it('does not restore a canceled browser wait on remount when deletion failed', async () => {
    await start();
    const url = callbackUrl();
    native.deleteSecure.mockRejectedValueOnce(new Error('fixture storage failure'));
    await act(async () => { await auth.cancelAddAccount(); });
    await mountLoginScreen('remount-after-cancel');
    expect(auth.loginState?.step).toBe('identifier');
    await emitLink(url);
    expect(native.exchange).not.toHaveBeenCalled();
    expect(auth.loginState?.step).toBe('identifier');
  });

  it.each(['expired', 'malformed', 'null', 'absent'])('starts the normal identifier flow for %s persisted OAuth', async kind => {
    await act(async () => { await auth.cancelAddAccount(); });
    if (kind !== 'absent') native.storage.set(pendingKey, kind === 'malformed' ? '{invalid' : kind === 'null' ? 'null' : JSON.stringify({
      state: 'fixture-state', codeVerifier: 'fixture-verifier', deviceId: 'fixture-device',
      realm: 'cn', label: 'Fixture SSO', createdAt: Date.now() - 10 * 60_000 - 1,
    }));
    await mountLoginScreen('initial');
    expect(auth.loginState?.step).toBe('identifier');
    expect(auth.isBusy).toBe(false);
    expect(auth.authError).toBeNull();
    expect(native.exchange).not.toHaveBeenCalled();
  });

  it.each(['callback', 'cancel'] as const)('does not restore a stale browser wait after %s takes ownership during storage read', async owner => {
    await restartProvider();
    const pending = JSON.stringify({ state: 'fixture-cold-state', codeVerifier: 'fixture-verifier',
      deviceId: 'fixture-device', realm: 'cn', label: 'Fixture SSO', createdAt: Date.now() });
    native.storage.set(pendingKey, pending);
    let finishRead!: (value: string) => void;
    native.readSecure.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    await mountLoginScreen('initial');
    if (owner === 'callback') await emitLink(callbackUrl());
    else await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    const state = auth.loginState;
    expect(state?.step).toBe(owner === 'callback' ? 'sso-verification' : 'identifier');
    await act(async () => { finishRead(pending); });
    expect(auth.loginState).toBe(state);
    expect(auth.isBusy).toBe(false);
    expect(native.storage.has(pendingKey)).toBe(false);
  });

  it.each(['pending', 'finished', 'failed-provider'] as const)(
    'does not let slow initialization overwrite a cold callback (%s)', async timing => {
      await restartProvider();
      let finishProviders!: (value: unknown) => void;
      let failProviders!: (error: Error) => void;
      native.providers.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finishProviders = resolve; failProviders = reject;
      }));
      let complete!: (value: typeof verifiedOutcome) => void;
      native.exchange.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
      await mountLoginScreen('initial');
      native.storage.set(pendingKey, JSON.stringify({ state: 'fixture-cold-state', codeVerifier: 'fixture-verifier',
        deviceId: 'fixture-device', realm: 'cn', label: 'Fixture SSO', createdAt: Date.now() }));
      await emitLink(callbackUrl());
      expect(native.exchange).toHaveBeenCalledTimes(1);
      if (timing !== 'pending') await act(async () => { complete(verifiedOutcome); });
      await act(async () => {
        if (timing === 'failed-provider') failProviders(new Error('fixture network failure'));
        else finishProviders({ social: ['wechat'], emailCode: true, smsCode: false });
      });
      if (timing === 'pending') {
        expect(auth.isBusy).toBe(true);
        expect(auth.loginState).toBeNull();
        await act(async () => { complete(verifiedOutcome); });
      }
      expect(auth.loginState?.step).toBe('sso-verification');
      expect(auth.authError).toBeNull();
      expect(auth.isBusy).toBe(false);
    },
  );

  it('keeps a cold getInitialURL callback alive when the login screen mounts during exchange', async () => {
    await start();
    native.initialUrl.mockResolvedValue(callbackUrl());
    await act(async () => root.unmount());
    let complete!: (value: typeof verifiedOutcome) => void;
    native.exchange.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    root = createRoot(document.createElement('div'));
    await mountLoginScreen('cold-start');
    expect(native.exchange).toHaveBeenCalledExactlyOnceWith('fixture-code', 'fixture-verifier');
    expect(native.storage.has(pendingKey)).toBe(true);
    await act(async () => { complete(verifiedOutcome); });
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(auth.authError).toBeNull();
  });

  it('preserves personal verification-code state and explicitly resets it', async () => {
    await act(async () => { expect(await auth.dispatchLoginAction({
      type: 'request-code', kind: 'email', identifier: 'user@example.invalid',
    })).toBe(true); });
    const before = auth.loginState;
    expect(before?.step).toBe('verification-code');
    await mountLoginScreen('remounted-code-entry');
    expect(auth.loginState).toBe(before);
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    expect(auth.loginState?.step).toBe('identifier');
  });

  it('remembers which account each access token belongs to across an account switch', async () => {
    const signIn = async (id: string) => {
      native.verifyCode.mockResolvedValueOnce({
        status: 'ok', accessToken: `access-${id}`, refreshToken: `refresh-${id}`, expiresIn: 3600,
        membership: { ...membership, id },
      });
      const login = { kind: 'email', identifier: `${id}@example.invalid` } as const;
      await act(async () => { await auth.dispatchLoginAction({ type: 'request-code', ...login }); });
      await act(async () => { await auth.dispatchLoginAction({ type: 'verify-code', ...login, code: '123456' }); });
      expect(auth.user?.id).toBe(id);
    };
    await signIn('a');
    expect(authOwner.isMobileAccessTokenAccountCurrent('access-a')).toBe(true);
    await act(async () => { await auth.beginAddAccount(); });
    await signIn('b');
    expect(authOwner.isMobileAccessTokenAccountCurrent('access-a')).toBe(false);
    expect(authOwner.isMobileAccessTokenAccountCurrent('access-b')).toBe(true);
  });

  it.each(['control', 'raw', 'wrapped'])('keeps the pending login when a request starts during the switch: %s', async mode => {
    const signIn = async (id: string) => {
      native.verifyCode.mockResolvedValueOnce({
        status: 'ok', accessToken: 'access-' + id, refreshToken: 'refresh-' + id, expiresIn: 3600,
        membership: { ...membership, id },
      });
      const login = { kind: 'email', identifier: id + '@example.invalid' } as const;
      await auth.dispatchLoginAction({ type: 'request-code', ...login });
      await auth.dispatchLoginAction({ type: 'verify-code', ...login, code: '123456' });
    };
    await act(async () => { await signIn('a'); });
    expect(auth.user?.id).toBe('a');
    await act(async () => { await auth.beginAddAccount(); });
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    native.unregisterPush.mockImplementationOnce(() => { entered.resolve(); return finish.promise; });
    const { apiFetchRaw } = await vi.importActual<typeof import('@/api/client')>('@/api/client');
    native.resourceRequest.mockImplementation(apiFetchRaw);
    const network = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ error: { code: 'ACCOUNT_UNAVAILABLE' } }), { status: 401 }));
    vi.stubGlobal('fetch', network);
    let next!: Promise<unknown>;
    let request: Promise<unknown> = Promise.resolve();
    try {
      await act(async () => {
        next = signIn('b').catch(error => error);
        await entered.promise;
      });
      expect(authOwner.getMobileAuthOwner().switching).toBe(true);
      expect(authOwner.isMobileAccessTokenAccountCurrent('access-a')).toBe(false);
      expect(auth.user?.id).toBe('a');
      if (mode !== 'control') {
        await act(async () => {
          const opts = { baseUrl: 'https://resource.example.invalid' };
          request = (mode === 'raw' ? apiFetchRaw('/x', { ...opts, token: 'access-a' }) : auth.apiFetch('/x', opts)).catch(error => error);
          await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
        });
        expect(new Headers(network.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer access-a');
      }
    } finally {
      await act(async () => { finish.resolve(); await next; await request; });
      vi.unstubAllGlobals();
    }
    if (mode !== 'control') expect(await request).toMatchObject({ code: 'ACCOUNT_UNAVAILABLE', status: 401 });
    expect(auth.user?.id).toBe('b');
  });

  it('rejects an unavailable retry without signing out while the owner is still switching', async () => {
    seedSession(membership.id);
    native.refresh.mockResolvedValueOnce({ membership, accessToken: 'before-retry', refreshToken: 'rotated' });
    await restartProvider();
    expect(auth.user?.id).toBe(membership.id);
    authOwner.invalidateMobileAuthOwnerForSwitch();
    const switching = authOwner.getMobileAuthOwner();
    expect(switching.switching).toBe(true);
    const deferRefreshOwnerPublication = vi.spyOn(authOwner, 'setMobileAuthOwner').mockImplementationOnce(() => {});
    native.refresh.mockResolvedValueOnce({ membership, accessToken: 'after-retry', refreshToken: 'rotated-again' });
    const { apiFetchRaw } = await vi.importActual<typeof import('@/api/client')>('@/api/client');
    native.resourceRequest.mockImplementation(apiFetchRaw);
    const network = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }))
      .mockImplementationOnce(async () => {
        expect(authOwner.getMobileAuthOwner()).toBe(switching);
        return new Response(JSON.stringify({ error: { code: 'ACCOUNT_UNAVAILABLE' } }), { status: 401 });
      });
    vi.stubGlobal('fetch', network);
    try {
      await act(async () => {
        await expect(auth.apiFetch('/x', { baseUrl: 'https://resource.example.invalid' }))
          .rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE', status: 401 });
      });
      expect(network.mock.calls.map(([, opts]) => new Headers(opts?.headers).get('Authorization')))
        .toEqual(['Bearer before-retry', 'Bearer after-retry']);
      expect(auth.user?.id).toBe(membership.id);
      expect(authOwner.getMobileAuthOwner()).toBe(switching);
    } finally {
      vi.unstubAllGlobals();
      deferRefreshOwnerPublication.mockRestore();
      authOwner.setMobileAuthOwner(membership.id, 'cn');
    }
  });

  it('asks before creating an account and signs up only after confirmation', async () => {
    native.verifyCode.mockResolvedValueOnce({
      status: 'signup_required', signupTicket: 'fixture-signup-ticket',
      channel: 'email', targetMasked: 'u***@example.invalid',
    });
    await act(async () => { await auth.dispatchLoginAction({
      type: 'request-code', kind: 'email', identifier: 'user@example.invalid',
    }); });
    await act(async () => { await auth.dispatchLoginAction({
      type: 'verify-code', kind: 'email', identifier: 'user@example.invalid', code: '123456',
    }); });
    expect(auth.loginState).toEqual({
      step: 'signup-confirmation', channel: 'email', targetMasked: 'u***@example.invalid',
    });
    expect(native.signup).not.toHaveBeenCalled();
    expect(native.clientOptions.at(-1)?.capabilities).toContain('signup_confirmation_v1');

    await act(async () => { await auth.dispatchLoginAction({ type: 'confirm-signup' }); });
    expect(native.signup).toHaveBeenCalledExactlyOnceWith('fixture-signup-ticket');
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it('asks before switching editions for a scanned computer code and claims only after consent', async () => {
    const payload = {
      kind: 'handoff', region: 'global', id: 'fixture-handoff-0001', scanToken: 'fixture-scan-token-0000000000000001',
    } as const;
    await act(async () => { await auth.dispatchLoginAction({ type: 'qr-claim', payload }); });
    expect(auth.loginState).toEqual({ step: 'qr-region-switch', targetRegion: 'global' });
    expect(native.claimQrHandoff).not.toHaveBeenCalled();

    await act(async () => { await auth.dispatchLoginAction({ type: 'confirm-qr-region-switch' }); });
    expect(native.claimQrHandoff).toHaveBeenCalledOnce();
    expect(native.claimQrHandoff.mock.calls[0]![0]).toMatchObject({
      handoffId: payload.id, scanToken: payload.scanToken,
    });
    expect(native.clientOptions.at(-1)?.region).toBe('global');
    expect(auth.loginState?.step).toBe('qr-waiting');
    await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
  });

  it('waits for the server retry time while waiting for the computer and stops when that is past expiry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const payload = {
        kind: 'handoff', region: 'global', id: 'fixture-handoff-0002', scanToken: 'fixture-scan-token-0000000000000002',
      } as const;
      native.pollQrHandoff.mockImplementationOnce(async () => {
        throw new AuthApiError('RATE_LIMITED', 429, 'slow down', Date.now() + 30_000);
      });
      await act(async () => { await auth.dispatchLoginAction({ type: 'qr-claim', payload }); });
      await act(async () => { await auth.dispatchLoginAction({ type: 'confirm-qr-region-switch' }); });
      expect(auth.loginState?.step).toBe('qr-waiting');

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(native.pollQrHandoff).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
      expect(native.pollQrHandoff).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(native.pollQrHandoff).toHaveBeenCalledTimes(2);

      native.pollQrHandoff.mockImplementationOnce(async () => {
        throw new AuthApiError('RATE_LIMITED', 429, 'slow down', Date.now() + 600_000);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(native.pollQrHandoff).toHaveBeenCalledTimes(3);
      expect(auth.loginState?.step).not.toBe('qr-waiting');
      expect(auth.authError).toBe('RATE_LIMITED');
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(native.pollQrHandoff).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('signs in with the computer account after approval without asking to switch to an organization', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const payload = {
        kind: 'handoff', region: 'global', id: 'fixture-handoff-0003', scanToken: 'fixture-scan-token-0000000000000003',
      } as const;
      native.pollQrHandoff.mockResolvedValueOnce({
        status: 'approved',
        outcome: {
          status: 'ok', accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresIn: 3600,
          membership: { id: 'fixture-personal', kind: 'personal', role: 'owner', displayName: 'Fixture',
            email: 'user@example.invalid', orgId: null, orgName: null },
        },
      });
      await act(async () => { await auth.dispatchLoginAction({ type: 'qr-claim', payload }); });
      await act(async () => { await auth.dispatchLoginAction({ type: 'confirm-qr-region-switch' }); });
      expect(auth.loginState?.step).toBe('qr-waiting');

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(native.pollQrHandoff).toHaveBeenCalledOnce();
      expect(native.discoverOrganization).not.toHaveBeenCalled();
      expect(auth.loginState?.step).not.toBe('realm-confirmation');
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores identifier providers after cold-start deep-link QR denial and preserves active session when already signed in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const cnPayload = {
        kind: 'handoff', region: 'cn', id: 'fixture-handoff-0004', scanToken: 'fixture-scan-token-0000000000000004',
      } as const;
      native.pollQrHandoff.mockResolvedValueOnce({ status: 'denied' });
      await act(async () => { await auth.beginQrLogin(cnPayload); });
      expect(auth.loginState?.step).toBe('qr-waiting');

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(auth.authError).toBe('QR_LOGIN_DENIED');
      expect(auth.loginState?.step).toBe('identifier');

      native.pollQrHandoff.mockResolvedValueOnce({
        status: 'approved',
        outcome: {
          status: 'ok', accessToken: 'access-a', refreshToken: 'refresh-a', expiresIn: 3600,
          membership: { id: 'account-a', kind: 'personal', role: 'owner', displayName: 'Account A',
            email: 'a@example.invalid', orgId: null, orgName: null },
        },
      });
      await act(async () => { await auth.beginQrLogin(cnPayload); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(auth.isAuthenticated).toBe(true);
      expect(auth.user?.id).toBe('account-a');

      const secondPayload = {
        kind: 'handoff', region: 'cn', id: 'fixture-handoff-0005', scanToken: 'fixture-scan-token-0000000000000005',
      } as const;
      await act(async () => { await auth.beginQrLogin(secondPayload); });
      expect(auth.loginState?.step).toBe('qr-waiting');
      expect(auth.user?.id).toBe('account-a');

      await act(async () => { await auth.cancelAddAccount(); });
      expect(auth.isAuthenticated).toBe(true);
      expect(auth.user?.id).toBe('account-a');
      expect(auth.loginState).toBeNull();

      native.pollQrHandoff.mockResolvedValueOnce({
        status: 'approved',
        outcome: {
          status: 'ok', accessToken: 'access-b', refreshToken: 'refresh-b', expiresIn: 3600,
          membership: { id: 'account-b', kind: 'personal', role: 'owner', displayName: 'Account B',
            email: 'b@example.invalid', orgId: null, orgName: null },
        },
      });
      await act(async () => { await auth.beginQrLogin(secondPayload); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(auth.isAuthenticated).toBe(true);
      expect(auth.user?.id).toBe('account-b');
      expect(auth.loginState?.step).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears stale select_account credentials on beginQrLogin, restarts polling on back-to-back QR scans, and protects AddAccountScreen races', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      native.exchange.mockResolvedValueOnce({
        status: 'select_account',
        loginTicket: 'fixture-select-ticket',
        accountRefreshToken: 'stale-passport-refresh-a',
        accountDeletionRestored: true,
        accounts: [
          {
            id: 'stale-account-a', passportId: 'passport-a', kind: 'personal', role: 'owner',
            displayName: 'Stale A', email: 'a@example.invalid', orgId: null, orgName: null,
          },
        ],
      });
      await start();
      await emitLink(callbackUrl());
      expect(auth.loginState?.step).toBe('account-selection');
      native.storage.set(pendingKey, JSON.stringify({
        state: 'stale-state', codeVerifier: 'stale-verifier', deviceId: 'fixture-device',
        realm: 'cn', label: 'Stale SSO', createdAt: Date.now(),
      }));

      const firstQr = {
        kind: 'handoff', region: 'cn', id: 'fixture-handoff-0010', scanToken: 'fixture-scan-token-0000000000000010',
      } as const;
      const secondQr = {
        kind: 'handoff', region: 'cn', id: 'fixture-handoff-0011', scanToken: 'fixture-scan-token-0000000000000011',
      } as const;
      native.pollQrHandoff.mockImplementation(async (handoffId: string) => {
        if (handoffId === secondQr.id) {
          return {
            status: 'approved',
            outcome: {
              status: 'ok', accessToken: 'access-qr-b', refreshToken: 'refresh-qr-b', expiresIn: 3600,
              membership: {
                id: 'qr-account-b', passportId: 'passport-b', kind: 'personal', role: 'owner',
                displayName: 'QR B', email: 'b@example.invalid', orgId: null, orgName: null,
              },
            },
          };
        }
        return { status: 'pending' };
      });
      await act(async () => { await auth.beginQrLogin(firstQr); });
      expect(auth.loginState?.step).toBe('qr-waiting');
      expect(native.storage.has(pendingKey)).toBe(false);

      await act(async () => { await auth.beginQrLogin(secondQr); });
      expect(auth.loginState?.step).toBe('qr-waiting');

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(auth.isAuthenticated).toBe(true);
      expect(auth.user?.id).toBe('qr-account-b');
      expect(auth.accountDeletionRestored).toBe(false);
      const vault = JSON.parse(native.storage.get(MOBILE_ACCOUNT_VAULT_KEY) ?? '{}');
      expect(JSON.stringify(vault)).not.toContain('stale-passport-refresh-a');
      expect(JSON.stringify(vault)).not.toContain('stale-account-a');

      startQrAddAccountSession();
      await act(async () => { await auth.beginQrLogin(firstQr); });
      await act(async () => { root.render(<AuthProvider><Probe /><AddAccountScreen /></AuthProvider>); });
      native.replaceRoute.mockClear();

      let finishDelete!: () => void;
      native.deleteSecure.mockImplementationOnce(() => new Promise<void>(resolve => { finishDelete = resolve; }));
      await act(async () => { native.closeAccount!(); });
      let newSessionId = 0;
      let nextQrRun!: Promise<boolean>;
      await act(async () => {
        newSessionId = startQrAddAccountSession();
        nextQrRun = auth.beginQrLogin(secondQr);
      });
      await act(async () => { finishDelete(); await nextQrRun; });
      expect(native.replaceRoute).not.toHaveBeenCalled();
      expect(getQrAddAccountSessionId()).toBe(newSessionId);

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(auth.loginState?.step).toBe('completed');
      await act(async () => {
        root.render(<AuthProvider><Probe /><AddAccountScreen key="remounted" /></AuthProvider>);
      });
      expect(native.replaceRoute).toHaveBeenCalledWith('/');
      expect(getQrAddAccountSessionId()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('computer sign-in links opened while signed in', () => {
    const payload = {
      kind: 'handoff', region: 'cn', id: 'fixture-handoff-0020', scanToken: 'fixture-scan-token-0000000000000020', deviceName: 'Fixture Mac',
    } as const;
    const webLink = encodeQrLoginUrl('https://cindy.cn/app/login', payload);
    const appLink = `cindy://qr-login${new URL(webLink).search}`;
    const nextMembership = { ...membership, id: 'next', passportId: 'passport-next', displayName: 'Next' };

    function LinkNavigation() {
      useQrLoginLinkNavigation();
      return null;
    }

    async function openLink(path: string, initial = false) {
      if (initial) {
        await act(async () => root.unmount());
        root = createRoot(document.createElement('div'));
        redirectSystemPath({ path, initial });
        await act(async () => { root.render(<AuthProvider><Probe /><LinkNavigation /></AuthProvider>); });
        return;
      }
      await act(async () => { redirectSystemPath({ path, initial }); });
    }

    const press = (index: number) => act(async () => { native.alert.mock.lastCall![2][index].onPress?.(); });

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      seedSession(membership.id);
      native.refresh.mockRejectedValue(new AuthApiError('NETWORK_ERROR', 0, 'offline'));
      await act(async () => root.unmount());
      root = createRoot(document.createElement('div'));
      await act(async () => { root.render(<AuthProvider><Probe /><LinkNavigation /></AuthProvider>); });
      expect(auth.user?.id).toBe(membership.id);
      native.claimQrHandoff.mockClear();
      native.pollQrHandoff.mockResolvedValue({
        status: 'approved',
        outcome: { status: 'ok', accessToken: 'access-next', refreshToken: 'refresh-next', expiresIn: 3600, membership: nextMembership },
      });
    });
    afterEach(() => { clearQrLoginIntent(); vi.useRealTimers(); });

    it.each([
      ['web', 'running', webLink, false],
      ['web', 'cold start', webLink, true],
      ['app', 'running', appLink, false],
      ['app', 'cold start', appLink, true],
    ] as const)('asks before switching accounts from a %s link (%s)', async (_kind, _state, link, initial) => {
      await openLink(link, initial);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(native.claimQrHandoff).not.toHaveBeenCalled();
      expect(native.alert).toHaveBeenCalledOnce();
      expect(native.alert.mock.lastCall![1]).toBe('settings.qrLogin.switchMessage\n\nsettings.qrLogin.switchDevice[Fixture Mac]');
      expect(native.pushRoute).not.toHaveBeenCalled();

      await press(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(native.claimQrHandoff).not.toHaveBeenCalled();
      expect(getQrAddAccountSessionId()).toBe(0);
      expect(auth.user?.id).toBe(membership.id);

      await openLink(link);
      await press(1);
      expect(native.claimQrHandoff).toHaveBeenCalledOnce();
      expect(native.pushRoute).toHaveBeenCalledExactlyOnceWith('/add-account');
      expect(auth.user?.id).toBe(membership.id);
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(auth.user?.id).toBe(nextMembership.id);
      expect(native.alert).toHaveBeenCalledTimes(2);
    });

    it('keeps the edition switch as the only question when editions differ', async () => {
      await openLink(encodeQrLoginUrl('https://cindy.app/app/login', { ...payload, region: 'global' }));
      expect(native.alert).not.toHaveBeenCalled();
      expect(auth.loginState).toEqual({ step: 'qr-region-switch', targetRegion: 'global' });
      expect(native.claimQrHandoff).not.toHaveBeenCalled();
    });

    it.each([
      ['add-account', 'sessions', 1],
      ['index', 'add-account', 0],
    ])('uses the page shown when confirming (%s to %s)', async (before, after, pushes) => {
      const show = (segment: string) => act(async () => {
        native.segments = [segment];
        root.render(<AuthProvider><Probe /><LinkNavigation /></AuthProvider>);
      });
      await show(before);
      await openLink(webLink);
      await show(after);
      await press(1);
      expect(native.claimQrHandoff).toHaveBeenCalledOnce();
      expect(native.pushRoute).toHaveBeenCalledTimes(pushes);
    });

    it('ignores a late confirmation after the account has signed out', async () => {
      await openLink(webLink);
      await act(async () => { await auth.logout(); });
      await press(1);
      expect(native.claimQrHandoff).not.toHaveBeenCalled();
      expect(native.pushRoute).not.toHaveBeenCalled();
    });

    it.each([
      ['A\n\nB\u0000\u202eC\u2028D', '\n\nsettings.qrLogin.switchDevice[A B C D]'],
      ['名'.repeat(64), `\n\nsettings.qrLogin.switchDevice[${'名'.repeat(32)}…]`],
      ['\n\u200b ', ''],
      [undefined, ''],
    ])('shows the computer name from the link as one short line: %j', async (deviceName, line) => {
      await openLink(encodeQrLoginUrl('https://cindy.cn/app/login', { ...payload, deviceName }));
      expect(native.alert.mock.lastCall![1]).toBe(`settings.qrLogin.switchMessage${line}`);
    });
  });

  it('keeps add-account initialization and cancellation as explicit lifecycle boundaries', async () => {
    await start();
    const oldUrl = callbackUrl();
    await act(async () => { await auth.beginAddAccount(); });
    expect(auth.loginState?.step).toBe('identifier');
    expect(native.storage.has(pendingKey)).toBe(false);
    await start();
    await mountLoginScreen('add-account-remount');
    await emitLink(oldUrl);
    expect(native.exchange).not.toHaveBeenCalled();
    await emitLink(callbackUrl());
    expect(auth.loginState?.step).toBe('sso-verification');
    await act(async () => { await auth.cancelAddAccount(); });
    expect(auth.loginState).toBeNull();
    await act(async () => { expect(await auth.dispatchLoginAction({ type: 'request-sso-verification-code' })).toBe(false); });
    expect(native.requestVerification).not.toHaveBeenCalled();
  });

  it.each([
    ['delayed', 'late-link'], ['failed', 'late-link'],
    ['delayed', 'in-flight'], ['failed', 'in-flight'],
  ] as const)('fences add-account close with %s deletion and %s callback', async (deletion, timing) => {
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    const url = callbackUrl();
    const user = auth.user;
    let complete!: (value: typeof verifiedOutcome) => void;
    if (timing === 'in-flight') {
      native.exchange.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
      await emitLink(url);
    }
    let finishDelete!: () => void;
    if (deletion === 'failed') native.deleteSecure.mockRejectedValueOnce(new Error('fixture storage unavailable'));
    else native.deleteSecure.mockImplementationOnce(() => new Promise<void>(resolve => {
      finishDelete = () => { native.storage.delete(pendingKey); resolve(); };
    }));
    let closing!: Promise<void>;
    await act(async () => { closing = auth.cancelAddAccount(); });
    await emitLink(url);
    expect(native.exchange).toHaveBeenCalledTimes(timing === 'in-flight' ? 1 : 0);
    if (timing === 'in-flight') await act(async () => { complete(verifiedOutcome); });
    await act(async () => {
      if (deletion === 'delayed') finishDelete();
      await closing;
    });
    await emitLink(url);
    expect(native.exchange).toHaveBeenCalledTimes(timing === 'in-flight' ? 1 : 0);
    expect(auth.loginState).toBeNull();
    expect(auth.user).toBe(user);
    expect(auth.authError).toBeNull();
    expect(auth.isBusy).toBe(false);
    expect(native.storage.has(pendingKey)).toBe(deletion === 'failed');
    await act(async () => { await auth.beginAddAccount(); });
    await start();
    await emitLink(callbackUrl());
    expect(native.exchange).toHaveBeenCalledTimes(timing === 'in-flight' ? 2 : 1);
    expect(auth.loginState?.step).toBe('sso-verification');
  });

  it.each(['method-choice', 'realm-confirmation'] as const)('preserves %s before starting browser authorization', async step => {
    native.crossRealm = true;
    native.discoverOrganization.mockResolvedValue({
      region: step === 'realm-confirmation' ? 'global' : 'cn', orgName: 'Fixture Organization',
      connections: [
        { connectionId: 'fixture-one', connectionName: 'Fixture One', protocol: 'wecom' },
        { connectionId: 'fixture-two', connectionName: 'Fixture Two', protocol: 'oidc' },
      ],
    });
    await start();
    const state = auth.loginState;
    expect(state?.step).toBe(step);
    await mountLoginScreen('remounted-discovery');
    expect(auth.loginState).toBe(state);
    expect(native.open).not.toHaveBeenCalled();
    if (step === 'realm-confirmation') {
      await act(async () => { expect(await auth.dispatchLoginAction({ type: 'cancel-sso-realm' })).toBe(true); });
    } else {
      await act(async () => { await auth.dispatchLoginAction({ type: 'reset' }); });
    }
    expect(auth.loginState?.step).toBe('identifier');
  });

  it('reports initial provider failures without deleting pending OAuth and allows retry', async () => {
    await act(async () => { await auth.cancelAddAccount(); });
    native.storage.set(pendingKey, 'fixture-pending-record');
    native.providers.mockRejectedValueOnce(new Error('fixture provider unavailable'));
    await mountLoginScreen('failed-initialization');
    expect(auth.loginState).toBeNull();
    expect(auth.authError).not.toBeNull();
    expect(auth.isBusy).toBe(false);
    expect(native.storage.get(pendingKey)).toBe('fixture-pending-record');
    await mountLoginScreen('retried-initialization');
    expect(auth.loginState?.step).toBe('identifier');
    expect(auth.authError).toBeNull();
  });

  it.each([
    { name: 'select-account', outcome: { status: 'select_account', loginTicket: 'fixture-select', accounts: [] },
      action: { type: 'select-account', accountId: 'fixture-account' }, request: native.selectAccount },
    { name: 'binding', outcome: { status: 'binding_required', bindType: 'email', bindTicket: 'fixture-bind' },
      action: { type: 'request-binding-code', contact: 'user@example.invalid' }, request: native.requestBinding },
    { name: 'verification', outcome: verifiedOutcome,
      action: { type: 'request-sso-verification-code' }, request: native.requestVerification },
    { name: 'back', outcome: verifiedOutcome, action: { type: 'reset' }, request: native.providers },
  ] as const)('executes $name immediately while initialization is still awaiting providers', async fixture => {
    await restartProvider();
    let finishProviders!: (value: unknown) => void;
    native.providers.mockImplementationOnce(() => new Promise(resolve => { finishProviders = resolve; }));
    native.exchange.mockResolvedValueOnce(fixture.outcome);
    await mountLoginScreen('initial');
    native.storage.set(pendingKey, JSON.stringify({ state: 'fixture-cold-state', codeVerifier: 'fixture-verifier',
      deviceId: 'fixture-device', realm: 'cn', label: 'Fixture SSO', createdAt: Date.now() }));
    await emitLink(callbackUrl());
    expect(auth.isBusy).toBe(false);
    fixture.request.mockClear();
    let actionFinished = false;
    await act(async () => {
      void auth.dispatchLoginAction(fixture.action).then(result => { actionFinished = result; });
    });
    expect(fixture.request).toHaveBeenCalledTimes(1);
    expect(actionFinished).toBe(true);
    const state = auth.loginState;
    await act(async () => { finishProviders({ social: ['wechat'], emailCode: true, smsCode: false }); });
    expect(auth.loginState).toBe(state);
    expect(auth.authError).toBeNull();
  });

  it.each(['success', 'failure'] as const)('ignores late initialization %s while the next user request is running', async result => {
    await restartProvider();
    let finish!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    native.providers.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    await mountLoginScreen('initial');
    native.storage.set(pendingKey, JSON.stringify({ state: 'fixture-cold-state', codeVerifier: 'fixture-verifier',
      deviceId: 'fixture-device', realm: 'cn', label: 'Fixture SSO', createdAt: Date.now() }));
    await emitLink(callbackUrl());
    let finishCode!: () => void;
    native.requestVerification.mockImplementationOnce(() => new Promise<void>(resolve => { finishCode = resolve; }));
    let codeRequest!: Promise<boolean>;
    await act(async () => { codeRequest = auth.dispatchLoginAction({ type: 'request-sso-verification-code' }); });
    expect(native.requestVerification).toHaveBeenCalledTimes(1);
    expect(auth.isBusy).toBe(true);
    const state = auth.loginState;
    await act(async () => {
      if (result === 'success') finish({ social: ['wechat'], emailCode: true, smsCode: false });
      else fail(new Error('fixture obsolete initialization failure'));
    });
    expect(auth.loginState).toBe(state);
    expect(auth.isBusy).toBe(true);
    expect(auth.authError).toBeNull();
    await act(async () => { finishCode(); expect(await codeRequest).toBe(true); });
    expect(auth.loginState).toMatchObject({ step: 'sso-verification', codeRequested: true });
    expect(auth.isBusy).toBe(false);
  });

  it('deduplicates initialization independently and abandons it on explicit reset', async () => {
    await act(async () => { await auth.cancelAddAccount(); });
    let finish!: (value: unknown) => void;
    native.providers.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let first!: Promise<boolean>;
    await act(async () => {
      first = auth.dispatchLoginAction({ type: 'initialize' });
      expect(auth.dispatchLoginAction({ type: 'initialize' })).toBe(first);
    });
    await act(async () => { expect(await auth.dispatchLoginAction({ type: 'reset' })).toBe(true); });
    expect(auth.loginState?.step).toBe('identifier');
    const state = auth.loginState;
    await act(async () => { finish({ social: [], emailCode: false, smsCode: true }); expect(await first).toBe(false); });
    expect(auth.loginState).toBe(state);
    expect(auth.isBusy).toBe(false);
  });

  it('does not reuse or clear a new initialization after add-account cancellation changes the epoch', async () => {
    await act(async () => { await auth.cancelAddAccount(); });
    let finishOld!: (value: unknown) => void;
    let finishNew!: (value: unknown) => void;
    native.providers
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    let old!: Promise<boolean>;
    let current!: Promise<boolean>;
    await act(async () => { old = auth.dispatchLoginAction({ type: 'initialize' }); });
    await act(async () => { await auth.cancelAddAccount(); });
    await act(async () => { current = auth.dispatchLoginAction({ type: 'initialize' }); });
    expect(current).not.toBe(old);
    await act(async () => { finishOld({ social: [], emailCode: true, smsCode: false }); expect(await old).toBe(false); });
    expect(auth.loginState).toBeNull();
    expect(auth.isBusy).toBe(true);
    await act(async () => { finishNew({ social: ['wechat'], emailCode: true, smsCode: false }); expect(await current).toBe(true); });
    expect(auth.loginState?.step).toBe('identifier');
    expect(auth.isBusy).toBe(false);
  });

  it('still exchanges only once when Linking and the browser both report success', async () => {
    native.open.mockImplementation(async () => {
      const url = callbackUrl();
      for (const listener of native.links) listener({ url });
      return { type: 'success', url };
    });
    await start();
    expect(native.exchange).toHaveBeenCalledExactlyOnceWith('fixture-code', 'fixture-verifier');
    expect(auth.loginState?.step).toBe('sso-verification');
    expect(auth.authError).toBeNull();
  });
});
