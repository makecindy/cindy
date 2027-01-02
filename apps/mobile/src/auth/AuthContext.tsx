import * as WebBrowser from 'expo-web-browser';
import { isAgentNetMediaReference } from '@cindy/agent-net-protocol';
import { requireNativeModule } from 'expo-modules-core';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState, Dimensions, Keyboard, Linking, Platform } from 'react-native';
import {
  clearActiveMobileOrgSplash,
  syncMobileOrgSplashCache,
} from '@/auth/orgSplashCache';

function readIsTabletWindow(): boolean {
  try {
    const win = Dimensions?.get?.('window');
    return Boolean(win && Math.min(win.width, win.height) >= 600);
  } catch {
    return false;
  }
}
import {
  AuthApiError,
  CAPTCHA_CHALLENGE_PAGE_PATH,
  CindyAuthClient,
  accountVaultKey,
  passportVaultKey,
  captchaRequiredActionForVerificationKind,
  discoverSsoOrgRealm,
  discoverEmailLogin,
  discoverPersonalLoginOrganization,
  parseAccountDeletionReceiptRecord,
  parseAuthSessionRecord,
  reduceAuthFlow,
  serializeAccountDeletionReceiptRecord,
  soleAutoStartSsoMethod,
  soleLoginMethod,
  ssoOrgDiscoveryToMethods,
  serializeAuthSessionRecord,
  SIGNUP_CONFIRMATION_CAPABILITY,
  type AuthFlowState,
  type AuthRegion,
  type AuthSessionRecord,
  type AuthMembership,
  type AccountDeletionAvailability,
  type AccountDeletionChallenge,
  type AccountDeletionStatus,
  type CaptchaConfig,
  type LoginOutcome,
  type ProviderConfig,
  type QrLoginPayload,
  type SocialProvider,
  type SsoOrgDiscovery,
  type VerificationKind,
} from '@cindy/auth-client';
import { resolveLoginScenarioFetch } from '@cindy/auth-client/fixtures';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

import { AskCardAuthContext, type AskCardAuth } from '@/session/askCardAuth';
import {
  apiFetchRaw,
  ApiError,
  registerAccountUnavailableHandler,
  type ApiFetchOptions,
} from '@/api/client';
import {
  activateMobileSessionRealm,
  BUILD_AUTH_REGION,
  getMobileEndpointForRealm,
  getMobileEndpointRealmConfig,
  IS_OTA_SELFHOST,
  loadMobileEndpointsForRealm,
  MOBILE_VISUAL_MOCK_ENABLED,
  MOBILE_REDIRECT_URL,
  OAUTH_BROKER_API_BASE_URL,
  resetMobileSessionRealm,
} from '@/config/env';
import { syncCanaryChannelAfterAuth } from '@/auth/canaryChannelSync';
import { ensureDeviceId, hasStoredDeviceId, isCredentialStoreReadable } from '@/auth/deviceId';
import { decodeJwtOrgSlug, isAccessTokenExpiring } from '@/auth/jwt';
import {
  maybeEnableNonXdOrgBetaDefault,
  maybeEnableXdOrgBetaDefault,
  shouldAttemptOrgBetaDefault,
} from '@/auth/xdOrgBetaDefault';
import { getAuthLocale, getLoginLanguage } from '@/auth/loginMessages';
import { acquireNativeSocialCredential } from '@/auth/nativeSocial';
import { rememberSsoOrgIdentifier } from '@/auth/ssoOrgHistory';
import {
  matchesOAuthCallbackUrl,
  parseOAuthCallbackUrl,
} from '@/auth/oauthCallback';
import { createPkcePair, createState } from '@/auth/pkce';
import { mergeMembershipWithExisting } from '@/auth/profileMerge';
import { markMobileOnboardingEligible } from '@/onboarding/mobileOnboardingStore';
import {
  deleteSecureItem,
  getSecureItem,
  setSecureItem,
} from '@/auth/secureStorage';
import {
  LOGIN_CREDENTIAL_STORAGE,
  InvalidMobileAccountVaultError,
  clearMobileLoginCredentialsForLogout,
  commitMobileLoginSessions,
  commitMobileRuntimeResourceSession,
  commitMobileSavedAccountActivation,
  listMobileSavedAccounts,
  mutateMobileAccountVault,
  patchMobileAccountMetadata,
  readMobileAccountVault,
  reconcileMobileActiveAuthSession,
  rememberMobilePassportSession,
  rememberMobileResourceSession,
  removeMobileResourceSessionIfCurrent,
  removeMobilePassportSessionIfCurrent,
  replaceMobileResourceSessionIfCurrent,
  replaceMobilePassportSessionIfCurrent,
  removeMobilePassport,
  type MobileSavedAccount,
} from '@/auth/mobileAccountVault';
import {
  clearTapdbUser,
  setTapdbUser,
  stopMobileTapdbReporting,
} from '@/analytics/mobileTapdb';
import {
  clearAnalyticsConsent,
  migrateExistingLoginAsConsented,
} from '@/analytics/analyticsConsentStore';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { unregisterPushTokenBestEffort } from '@/notifications/pushNotifications';
import { unregisterActivityPush } from '@/widgets/agentActivityPush';
import { resetAgentCapabilitiesCache } from '@/session/agentCapabilitiesCache';
import { resetComposerPaletteCache } from '@/session/composerPaletteCache';
import { clearMobileMarkdownDocumentCache } from '@/session/messageMarkdown';
import { clearPluginResultCardCache, hydratePluginResultCardCache } from '@/session/pluginResultCardCache';
import { clearRemoteResourceCache } from '@/device-link/remoteResourceCache';
import { clearPersistedDeviceDirectoryCache } from '@/device-link/deviceDirectoryCache';
import { clearCloudComputerEntryCache } from '@/device-link/cloudComputerEntry';
import { isSelfHostedRelayBaseUrl, getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { clearPersistedAutomationsCache } from '@/scheduler/automationsCacheStore';
import { clearFileBrowserCache } from '@/session/fileBrowserCache';
import { clearCachedHomeListSnapshot } from '@/session/mobileHomeListCache';
import { clearMobileModelQuotaCache } from '@/session/mobileModelQuotaCache';
import { clearPersistedRegisteredProjectsCache } from '@/session/registeredProjectsCache';
import { clearWorktreeRepoCache } from '@/session/worktreeRepoCache';
import { clearProjectIconDiskCache } from '@/session/projectIconDiskCacheExpo';
import { clearAllMobileOfflineInboxIntents } from '@/session/offlineInboxIntents';
import { clearPersistedQueueEditLocks } from '@/session/remoteQueueEditLock';
import { clearHomeSessionPrCache } from '@/session/homeSessionPrStore';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, invalidateMobileAuthOwnerForSwitch, rememberMobileAccessToken, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { updateCredentialAccessToken } from '@/remote-desktop/credentialIdentity';
import { clearMobileChatHistoryStore } from '@/chat/chatHistoryStore';
import { clearChatServerMediaCache } from '@/chat/chatServerMediaCache';
import { clearCachedSessionMessages } from '@/session/mobileSessionMessageCache';
import { clearHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { clearAllMobileDurableOutbox } from '@/session/mobileDurableOutbox';
import { clearComposerDrafts } from '@/session/composerDraftStore';
import { clearSyncedComposerDrafts } from '@/session/syncedComposerDraftStore';
import { clearPersistedMessageReadingPositions } from '@/session/messageReadingPosition';
import { clearPersistedBotGroupDrafts } from '@/session/botGroupDraftStore';
import { clearAllMobileVoiceCredentials } from '@/session/mobileVoiceCredentialStore';
import { clearMobileSpeakerFilterForAccount, retryPendingMobileSpeakerFilterCleanup } from '@/session/mobileSpeakerFilterStorage';
import {
  clearAllMobileVoiceDictionaryCaches,
  setMobileVoiceDictionaryAccountScope,
} from '@/session/mobileVoiceDictionaryCache';
import {
  clearAllMobileVoiceInteractionSounds,
  hydrateMobileVoiceInteractionSounds,
  setMobileVoiceInteractionSoundAccountScope,
} from '@/session/mobileVoiceInteractionSoundStore';
import { clearAllMobileVoiceInputHistories } from '@/session/mobileVoiceHistoryStore';
import { visualMockApiFetch, visualMockUser } from '@/debug/visualMock';
import {
  clearCanaryChannel,
  syncCanaryChannel,
} from '@/update/canaryChannelStore';
import {
  prepareBetaChannelForDevice,
  enableUncustomizedBetaChannel,
  readBetaChannelState,
} from '@/update/betaChannelStore';
import { probeBetaChannel } from '@/update/fetchLatestRelease';

WebBrowser.maybeCompleteAuthSession();

const AUTH_SESSION_KEY = 'cindy.mobile.auth.session.v1';
const LEGACY_RESOURCE_REFRESH_TOKEN_KEY = 'cindy.mobile.auth.refreshToken';
const LEGACY_ACCOUNT_REFRESH_TOKEN_KEY =
  'cindy.mobile.auth.accountRefreshToken';
const LEGACY_REFRESH_TOKEN_KEY = 'xdt.mobile.refreshToken';
const USER_PROFILE_KEY = 'cindy.mobile.auth.userProfile';
const LEGACY_USER_PROFILE_KEY = 'xdt.mobile.userProfile';
const PENDING_OAUTH_KEY = 'cindy.mobile.auth.pendingOAuth';
const ACCOUNT_DELETION_RECEIPT_KEY = 'cindy.mobile.auth.accountDeletionReceipt';
const LEGACY_PENDING_OAUTH_KEY = 'xdt.mobile.pendingOAuth';
const PENDING_OAUTH_MAX_AGE_MS = 10 * 60 * 1000;
const AUTH_STARTUP_GATE_TIMEOUT_MS = 20 * 1000;
const AUTH_CACHED_IDENTITY_GATE_TIMEOUT_MS = 400;
const REFRESH_BACKGROUND_BUDGET_MS = 20 * 1000;
const REFRESH_MIN_BACKGROUND_BUDGET_MS = 5 * 1000;
const FORCE_REFRESH_BASE_COOLDOWN_MS = 15 * 1000;
const FORCE_REFRESH_MAX_COOLDOWN_MS = 5 * 60 * 1000;
type MobilePassportRefreshPair = Awaited<ReturnType<CindyAuthClient['refreshAccount']>>;
const mobilePassportRefreshFlights = new Map<string, Promise<MobilePassportRefreshPair>>();

async function refreshMobilePassportSingleFlight(
  client: CindyAuthClient,
  realm: AuthRegion,
  passportId: string,
): Promise<MobilePassportRefreshPair> {
  const key = passportVaultKey(realm, passportId);
  const existing = mobilePassportRefreshFlights.get(key);
  if (existing) return existing;

  const flight = (async () => {
    const current = (await readMobileAccountVault()).passports[key];
    if (!current) throw authCodeError('SAVED_ACCOUNT_REAUTH_REQUIRED');
    try {
      const pair = await client.refreshAccount(current.accountRefreshToken);
      const replacementStored = await replaceMobilePassportSessionIfCurrent({
        realm,
        passportId,
        expectedAccountRefreshToken: current.accountRefreshToken,
        accountRefreshToken: pair.accountRefreshToken,
        memberships: current.memberships,
      });
      if (!replacementStored) throw authCodeError('AUTH_FLOW_SUPERSEDED');
      return pair;
    } catch (error) {
      if (error instanceof AuthApiError && error.code === 'DEVICE_MISMATCH') {
        throw error;
      }
      if (isDefinitivePassportSessionError(error)) {
        await removeMobilePassportSessionIfCurrent(
          realm,
          passportId,
          current.accountRefreshToken,
        );
      }
      throw error;
    }
  })();
  mobilePassportRefreshFlights.set(key, flight);
  try {
    return await flight;
  } finally {
    if (mobilePassportRefreshFlights.get(key) === flight) {
      mobilePassportRefreshFlights.delete(key);
    }
  }
}

export interface MobileUser {
  tapdbChargeAlias?: string;
  tapdbUsageAlias?: string;
  id: string;
  name: string;
  avatar: string | null;
  email: string | null;
  membershipKind: 'personal' | 'org';
  membershipRole: 'owner' | 'admin' | 'member';
  orgId: string | null;
  orgName: string | null;
  orgLogoUrl: string | null;
  passportId: string;
}

interface CachedUserProfile {
  accountKey: string | null;
  user: MobileUser;
}

interface CachedUserProfileRecord {
  version: 1;
  accountKey: string;
  user: MobileUser;
}

export type MobileLoginAction =
  | { type: 'initialize' }
  | { type: 'reset' }
  | { type: 'discover'; email: string }
  | { type: 'discover-sso-org'; org: string }
  | { type: 'confirm-sso-realm' }
  | { type: 'cancel-sso-realm' }
  | { type: 'request-code'; kind: VerificationKind; identifier: string }
  | {
      type: 'verify-code';
      kind: VerificationKind;
      identifier: string;
      code: string;
    }
  | { type: 'start-sso'; connectionId: string; label: string }
  | {
      type: 'start-social-browser';
      provider: SocialProvider;
      label: string;
    }
  | { type: 'native-social'; provider: SocialProvider }
  | { type: 'select-account'; accountId: string }
  | { type: 'request-sso-verification-code' }
  | { type: 'verify-sso-verification'; code: string }
  | { type: 'request-binding-code'; contact: string }
  | { type: 'verify-binding'; contact: string; code: string }
  | { type: 'confirm-signup' }
  | { type: 'qr-claim'; payload: QrLoginPayload }
  | { type: 'confirm-qr-region-switch' };

interface PendingOAuth {
  codeVerifier: string;
  deviceId: string;
  state: string;
  createdAt: number;
  label: string;
  realm: AuthRegion;
  additionalAccount?: boolean;
}

export interface AuthContextValue {
  initialized: boolean;
  recoveringSession: boolean;
  isBusy: boolean;
  isAuthenticated: boolean;
  user: MobileUser | null;
  deviceId: string | null;
  loginState: AuthFlowState | null;
  authError: string | null;
  accountDeletionReceipt: string | null;
  accountDeletionRestored: boolean;
  accountGeneration: number;
  savedAccounts: MobileSavedAccount[];
  accountsLoading: boolean;
  accountsError: string | null;
  clearAuthError(): void;
  consumeAccountDeletionRestored(): void;
  dispatchLoginAction(action: MobileLoginAction): Promise<boolean>;
  captchaChallenge: { url: string } | null;
  resolveCaptchaChallenge(token: string | null): void;
  completeOAuthCallback(callbackUrl: string): Promise<void>;
  syncSavedAccounts(): Promise<void>;
  switchAccount(accountKey: string): Promise<void>;
  beginAddAccount(): Promise<void>;
  beginQrLogin(payload: QrLoginPayload): Promise<boolean>;
  cancelAddAccount(): Promise<void>;
  logout(): Promise<void>;
  terminateSession(reason?: 'ACCOUNT_UNAVAILABLE' | 'SESSION_EXPIRED'): Promise<void>;
  getAccountDeletionAvailability(): Promise<AccountDeletionAvailability>;
  requestAccountDeletionChallenge(): Promise<AccountDeletionChallenge>;
  confirmAccountDeletion(input: {
    challengeId: string;
    receiptToken: string;
    code: string;
  }): Promise<AccountDeletionStatus>;
  getAccountDeletionStatus(): Promise<AccountDeletionStatus | null>;
  clearAccountDeletionReceipt(): Promise<void>;
  getAccessToken(): Promise<string | null>;
  refreshAccessToken(): Promise<string | null>;
  apiFetch<T>(path: string, opts: Omit<ApiFetchOptions, 'token'>): Promise<T>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  if (MOBILE_VISUAL_MOCK_ENABLED) {
    const value: AuthContextValue = {
      initialized: true,
      recoveringSession: false,
      isBusy: false,
      isAuthenticated: true,
      user: visualMockUser,
      deviceId: 'visual-mock-phone',
      loginState: null,
      authError: null,
      accountDeletionReceipt: null,
      accountDeletionRestored: false,
      accountGeneration: 0,
      savedAccounts: [],
      accountsLoading: false,
      accountsError: null,
      clearAuthError: () => undefined,
      consumeAccountDeletionRestored: () => undefined,
      dispatchLoginAction: async () => true,
      captchaChallenge: null,
      resolveCaptchaChallenge: () => undefined,
      completeOAuthCallback: async () => undefined,
      syncSavedAccounts: async () => undefined,
      switchAccount: async () => undefined,
      beginAddAccount: async () => undefined,
      beginQrLogin: async () => true,
      cancelAddAccount: async () => undefined,
      logout: async () => undefined,
      terminateSession: async () => undefined,
      getAccountDeletionAvailability: async () => ({
        available: true,
        verification: {
          channel: 'email',
          maskedTarget: 'c***@example.com',
        },
        manualAppleRevocationRequired: false,
      }),
      requestAccountDeletionChallenge: async () => ({
        challengeId: 'visual-mock-challenge',
        receiptToken: 'visual-mock-receipt',
        channel: 'email',
        maskedTarget: 'c***@example.com',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
      confirmAccountDeletion: async () => ({
        status: 'pending',
        requestedAt: new Date().toISOString(),
        deleteAfter: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      }),
      getAccountDeletionStatus: async () => null,
      clearAccountDeletionReceipt: async () => undefined,
      getAccessToken: async () => 'visual-mock-token',
      refreshAccessToken: async () => 'visual-mock-token',
      apiFetch: visualMockApiFetch,
    };
    return (
      <AuthContext.Provider value={value}>
        <AskCardAuthContext.Provider value={value as AskCardAuth}>{children}</AskCardAuthContext.Provider>
      </AuthContext.Provider>
    );
  }

  const [initialized, setInitialized] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const deviceIdRef = useRef<string | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const accessTokenRef = useRef<string | null>(null);
  const pendingAccountTokenRef = useRef<string | null>(null);
  const pendingAccountRefreshTokenRef = useRef<string | null>(null);
  const pendingAccountMembershipsRef = useRef<AuthMembership[]>([]);
  const pendingNewAccountOnboardingRef = useRef(false);
  const additionalLoginRef = useRef(false);
  const addAccountCancellationEpochRef = useRef<number | null>(null);
  const [accountGeneration, setAccountGeneration] = useState(0);
  const [savedAccounts, setSavedAccounts] = useState<MobileSavedAccount[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [user, setUser] = useState<MobileUser | null>(null);
  const userRef = useRef<MobileUser | null>(null);
  const [deferredSessionRecovery, setDeferredSessionRecovery] = useState(false);
  const [loginState, setLoginState] = useState<AuthFlowState | null>(null);
  const loginStateRef = useRef<AuthFlowState | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [accountDeletionReceipt, setAccountDeletionReceipt] = useState<
    string | null
  >(null);
  const accountDeletionReceiptRef = useRef<string | null>(null);
  const [accountDeletionRestored, setAccountDeletionRestored] = useState(false);
  const pendingLoginTicketRef = useRef<string | null>(null);
  const pendingBindTicketRef = useRef<string | null>(null);
  const pendingSsoVerificationTicketRef = useRef<string | null>(null);
  const pendingSignupTicketRef = useRef<string | null>(null);
  const pendingQrClaimRef = useRef<{
    payload: QrLoginPayload;
    pollSecret: string | null;
    expiresAt: number;
  } | null>(null);
  const activeAuthRealmRef = useRef<AuthRegion>(BUILD_AUTH_REGION);
  const pendingAuthRealmRef = useRef<AuthRegion | null>(null);
  const handledLoginEmailRef = useRef<string | null>(null);
  const pendingPersonalLoginRef = useRef<{
    outcome: Extract<LoginOutcome, { status: 'ok' }>;
    realm: AuthRegion;
    newAccount?: boolean;
  } | null>(null);
  const accountDeletionReceiptRealmRef = useRef<AuthRegion | null>(null);
  const pendingAccountDeletionRestoredRef = useRef(false);
  const loginInitializationRef = useRef<{ epoch: number; promise: Promise<boolean> } | null>(null);
  const oauthCancelledRef = useRef(false);
  const restoredAndroidOAuthRef = useRef(false);
  const pendingOAuthMutationRef = useRef<Promise<void>>(Promise.resolve());
  const browserCompletionStateRef = useRef<string | null>(null);
  const loginActionInFlightRef = useRef<Promise<boolean> | null>(null);
  const loginActionInFlightEpochRef = useRef<number | null>(null);
  const browserCompletionRef = useRef<Promise<void> | null>(null);
  const browserCompletionEpochRef = useRef<number | null>(null);
  const loginFlowEpochRef = useRef(0);
  const refreshInFlightRef = useRef<Promise<string | null> | null>(null);
  const forceRefreshThrottleRef = useRef<{
    token: string;
    lastRefreshedAt: number;
    streak: number;
  } | null>(null);
  const terminalLogoutInFlightRef = useRef<Promise<void> | null>(null);
  const localSessionCleanupInFlightRef = useRef<Promise<void> | null>(null);
  const terminateSessionImplRef = useRef<
    (reason?: 'ACCOUNT_UNAVAILABLE' | 'SESSION_EXPIRED') => Promise<void>
  >(async () => undefined);
  const authGenerationRef = useRef(0);
  const sessionRecoverySuspendedRef = useRef(false);
  const refreshTokenMutationRef = useRef<Promise<void>>(Promise.resolve());
  const userProfileMutationRef = useRef<Promise<void>>(Promise.resolve());
  const accountDeletionReceiptMutationRef = useRef<Promise<void>>(
    Promise.resolve(),
  );
  const betaChannelPreparationRef = useRef<Promise<string> | null>(null);

  const suspendSessionRecoveryForLogin = useCallback(() => {
    if (sessionRecoverySuspendedRef.current) return;
    sessionRecoverySuspendedRef.current = true;
    if (additionalLoginRef.current) {
      setDeferredSessionRecovery(false);
      return;
    }
    setMobileAuthOwner(null);
    setAccountGeneration((value) => value + 1);
    authGenerationRef.current += 1;
    refreshInFlightRef.current = null;
    setDeferredSessionRecovery(false);
  }, []);

  const assertLoginFlowCurrent = useCallback((expectedEpoch: number) => {
    if (loginFlowEpochRef.current === expectedEpoch) return;
    throw authCodeError('AUTH_FLOW_SUPERSEDED');
  }, []);

  const persistPendingOAuth = useCallback((pending: PendingOAuth | null): Promise<void> => {
    const run = pendingOAuthMutationRef.current.then(async () => {
      if (pending) {
        await setSecureItem(PENDING_OAUTH_KEY, JSON.stringify(pending));
        return;
      }
      try {
        await setSecureItem(PENDING_OAUTH_KEY, JSON.stringify({ cancelled: true }));
      } catch {
        await deleteSecureItem(PENDING_OAUTH_KEY);
        return;
      }
      await deleteSecureItem(PENDING_OAUTH_KEY).catch(() => undefined);
    });
    pendingOAuthMutationRef.current = run.then(() => {
      restoredAndroidOAuthRef.current = false;
    }, () => undefined);
    return run;
  }, []);

  const prepareBetaChannelForCurrentDevice = useCallback((): Promise<string> => {
    const existing = betaChannelPreparationRef.current;
    if (existing) return existing;
    const run = (async () => {
      const hadExistingDeviceId = await hasStoredDeviceId();
      const did = await ensureDeviceId();
      await prepareBetaChannelForDevice({ hadExistingDeviceId }).catch(
        () => undefined,
      );
      return did;
    })();
    betaChannelPreparationRef.current = run;
    run.catch(() => {
      if (betaChannelPreparationRef.current === run)
        betaChannelPreparationRef.current = null;
    });
    return run;
  }, []);

  const orgBetaDefaultDeps = useCallback(
    (expectedAuthGeneration: number, expectedUserId: string) => ({
      readCurrentAuthIdentity: () => ({
        authGeneration: authGenerationRef.current,
        userId: userRef.current?.id ?? null,
      }),
      readChannelState: readBetaChannelState,
      probeBetaManifest: () =>
        probeBetaChannel(Platform.OS === 'android' ? 'android' : 'ios'),
      enableBeta: () =>
        enableUncustomizedBetaChannel(
          () =>
            authGenerationRef.current === expectedAuthGeneration &&
            userRef.current?.id === expectedUserId,
        ),
    }),
    [],
  );

  const scheduleXdOrgBetaDefault = useCallback(
    (token: string, expectedAuthGeneration: number) => {
      if (!IS_OTA_SELFHOST) return;
      const currentUser = userRef.current;
      if (!currentUser) return;
      const expectedUserId = currentUser.id;
      void (async () => {
        await prepareBetaChannelForCurrentDevice();
        await maybeEnableXdOrgBetaDefault(
          {
            expectedAuthGeneration,
            expectedUserId,
            user: {
              membershipKind: currentUser.membershipKind,
              orgSlug: decodeJwtOrgSlug(token),
              orgName: currentUser.orgName,
            },
          },
          orgBetaDefaultDeps(expectedAuthGeneration, expectedUserId),
        );
      })().catch(() => undefined);
    },
    [orgBetaDefaultDeps, prepareBetaChannelForCurrentDevice],
  );

  const scheduleNonXdOrgBetaDefault = useCallback(
    (
      token: string,
      expectedAuthGeneration: number,
      defaultEnableBeta?: boolean,
    ) => {
      if (!IS_OTA_SELFHOST || defaultEnableBeta !== true) return;
      const currentUser = userRef.current;
      if (!currentUser) return;
      const expectedUserId = currentUser.id;
      const request = {
        expectedAuthGeneration,
        expectedUserId,
        user: {
          membershipKind: currentUser.membershipKind,
          orgSlug: decodeJwtOrgSlug(token),
          orgName: currentUser.orgName,
        },
      } as const;
      if (
        shouldAttemptOrgBetaDefault({
          user: request.user,
          defaultEnableBeta,
        }) !== 'flag-enable'
      ) {
        return;
      }
      void (async () => {
        await prepareBetaChannelForCurrentDevice();
        await maybeEnableNonXdOrgBetaDefault(
          request,
          orgBetaDefaultDeps(expectedAuthGeneration, expectedUserId),
        );
      })().catch(() => undefined);
    },
    [orgBetaDefaultDeps, prepareBetaChannelForCurrentDevice],
  );

  const scheduleCanaryChannelSync = useCallback(
    (token: string, expectedAuthGeneration: number) => {
      if (!IS_OTA_SELFHOST) return;
      void syncCanaryChannelAfterAuth(
        { token, expectedAuthGeneration },
        {
          fetchFeatureFlags: (accessToken) =>
            apiFetchRaw('/api/user/feature-flags', {
              baseUrl: OAUTH_BROKER_API_BASE_URL,
              token: accessToken,
            }),
          readCurrentAuthGeneration: () => authGenerationRef.current,
          persistFlag: syncCanaryChannel,
        },
      )
        .then((outcome) => {
          scheduleNonXdOrgBetaDefault(
            token,
            expectedAuthGeneration,
            outcome.defaultEnableBeta,
          );
        })
        .catch(() => undefined);
    },
    [scheduleNonXdOrgBetaDefault],
  );

  const serializeRefreshTokenMutation = useCallback(
    <T,>(operation: () => Promise<T>): Promise<T> => {
      const run = refreshTokenMutationRef.current.then(operation, operation);
      refreshTokenMutationRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  const serializeUserProfileMutation = useCallback(
    <T,>(operation: () => Promise<T>): Promise<T> => {
      const run = userProfileMutationRef.current.then(operation, operation);
      userProfileMutationRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  const persistAccountDeletionReceipt = useCallback(
    async (
      receiptToken: string | null,
      realm = activeAuthRealmRef.current,
    ): Promise<void> => {
      const operation = async () => {
        if (receiptToken) {
          await setSecureItem(
            ACCOUNT_DELETION_RECEIPT_KEY,
            serializeAccountDeletionReceiptRecord(realm, receiptToken),
          );
          accountDeletionReceiptRef.current = receiptToken;
          accountDeletionReceiptRealmRef.current = realm;
        } else {
          await deleteSecureItem(ACCOUNT_DELETION_RECEIPT_KEY);
          accountDeletionReceiptRef.current = null;
          accountDeletionReceiptRealmRef.current = null;
        }
        setAccountDeletionReceipt(receiptToken);
      };
      const run = accountDeletionReceiptMutationRef.current.then(
        operation,
        operation,
      );
      accountDeletionReceiptMutationRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      await run;
    },
    [],
  );

  const commitWithClearedAccountDeletionReceipt = useCallback(
    (commit: () => void): Promise<void> => {
      const operation = async (): Promise<void> => {
        const previousRaw = await getSecureItem(
          ACCOUNT_DELETION_RECEIPT_KEY,
        );
        const previousToken = accountDeletionReceiptRef.current;
        const previousRealm = accountDeletionReceiptRealmRef.current;
        await deleteSecureItem(ACCOUNT_DELETION_RECEIPT_KEY);
        try {
          commit();
          accountDeletionReceiptRef.current = null;
          accountDeletionReceiptRealmRef.current = null;
          setAccountDeletionReceipt(null);
        } catch (error) {
          if (previousRaw === null) {
            await deleteSecureItem(ACCOUNT_DELETION_RECEIPT_KEY);
          } else {
            await setSecureItem(ACCOUNT_DELETION_RECEIPT_KEY, previousRaw);
          }
          accountDeletionReceiptRef.current = previousToken;
          accountDeletionReceiptRealmRef.current = previousRealm;
          setAccountDeletionReceipt(previousToken);
          throw error;
        }
      };
      const run = accountDeletionReceiptMutationRef.current.then(
        operation,
        operation,
      );
      accountDeletionReceiptMutationRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  const captchaConfigRef = useRef<CaptchaConfig | null>(null);
  const loginProvidersRef = useRef<ProviderConfig | null>(null);
  const [captchaChallenge, setCaptchaChallenge] = useState<{ url: string } | null>(null);
  const captchaResolveRef = useRef<((token: string | null) => void) | null>(null);

  const updateLoginState = useCallback((next: AuthFlowState | null) => {
    if (next?.step === 'identifier' || next?.step === 'realm-confirmation') {
      captchaConfigRef.current = next.providers.captcha ?? null;
      loginProvidersRef.current = next.providers;
    }
    const prevStep = loginStateRef.current?.step ?? null;
    const nextStep = next?.step ?? null;
    if (nextStep && nextStep !== prevStep) {
      mobileDebugLog('info', 'auth', 'login step', {
        step: nextStep,
        realm: pendingAuthRealmRef.current ?? activeAuthRealmRef.current,
        additionalLogin: additionalLoginRef.current,
      });
    }
    loginStateRef.current = next;
    setLoginState(next);
  }, []);

  const resolveCaptchaChallenge = useCallback((token: string | null) => {
    const resolve = captchaResolveRef.current;
    captchaResolveRef.current = null;
    setCaptchaChallenge(null);
    resolve?.(token);
  }, []);

  const runCaptchaChallenge = useCallback((kind: VerificationKind): Promise<string | null> => {
    let base = getMobileEndpointForRealm(BUILD_AUTH_REGION, 'authApiBaseUrl');
    while (base.endsWith('/')) base = base.slice(0, -1);
    const action = captchaRequiredActionForVerificationKind(kind);
    const url = `${base}${CAPTCHA_CHALLENGE_PAGE_PATH}?action=${encodeURIComponent(action)}&lang=${encodeURIComponent(getLoginLanguage())}`;
    return new Promise<string | null>((resolve) => {
      captchaResolveRef.current = resolve;
      Keyboard.dismiss();
      setCaptchaChallenge({ url });
    });
  }, []);

  const ensureCaptchaGate = useCallback(
    async (
      kind: VerificationKind,
    ): Promise<
      { proceed: true; captchaToken?: string } | { proceed: false }
    > => {
      if (
        captchaConfigRef.current?.requiredFor.includes(
          captchaRequiredActionForVerificationKind(kind),
        ) !== true
      ) {
        return { proceed: true };
      }
      const token = await runCaptchaChallenge(kind);
      return token === null
        ? { proceed: false }
        : { proceed: true, captchaToken: token };
    },
    [runCaptchaChallenge],
  );

  const requestCodeWithCaptchaFallback = useCallback(
    async (
      did: string,
      kind: VerificationKind,
      identifier: string,
      captchaToken: string | undefined,
    ): Promise<void> => {
      try {
        await authClientFor(did, BUILD_AUTH_REGION).requestCode(
          kind,
          identifier,
          {
            captchaToken,
          },
        );
      } catch (error) {
        const code = authErrorCode(error);
        if (code !== 'CAPTCHA_REQUIRED' && code !== 'CAPTCHA_INVALID')
          throw error;
        const retryToken = await runCaptchaChallenge(kind);
        if (retryToken === null) throw error;
        await authClientFor(did, BUILD_AUTH_REGION).requestCode(
          kind,
          identifier,
          {
            captchaToken: retryToken,
          },
        );
      }
    },
    [runCaptchaChallenge],
  );

  const setToken = useCallback((token: string | null) => {
    accessTokenRef.current = token;
    updateCredentialAccessToken(token);
    setAccessToken(token);
  }, []);

  const applyUser = useCallback(
    (next: MobileUser | null) => {
      const profileAccountKey = next
        ? accountVaultKey(activeAuthRealmRef.current, next.id)
        : null;
      setDeferredSessionRecovery(false);
      setMobileAuthOwner(next?.id, activeAuthRealmRef.current);
      rememberMobileAccessToken(accessTokenRef.current);
      userRef.current = next;
      setUser(next);
      if (!next || next.membershipKind !== 'org') {
        clearActiveMobileOrgSplash();
      }
      void serializeUserProfileMutation(() =>
        writeCachedUserProfile(next, profileAccountKey),
      );
    },
    [serializeUserProfileMutation],
  );

  const refreshSavedAccountsSnapshot = useCallback(async (options?: { strict?: boolean }) => {
    const vault = await readMobileAccountVault(options);
    const runtimeActiveAccountKey = userRef.current
      ? accountVaultKey(activeAuthRealmRef.current, userRef.current.id)
      : null;
    setSavedAccounts(listMobileSavedAccounts(vault, runtimeActiveAccountKey));
    return vault;
  }, []);

  const refreshSavedAccountsSnapshotBestEffort = useCallback((): void => {
    void refreshSavedAccountsSnapshot().catch(() => undefined);
  }, [refreshSavedAccountsSnapshot]);

  const clearAccountScopedRuntimeForSwitch = useCallback(async () => {
    invalidateMobileAuthOwnerForSwitch();
    await Promise.all([
      unregisterActivityPush(accessTokenRef.current, activeAuthRealmRef.current),
      unregisterPushTokenBestEffort(
        accessTokenRef.current,
        activeAuthRealmRef.current,
      ),
      clearAllMobileVoiceCredentials().catch(() => undefined),
      clearAllMobileVoiceInputHistories().catch(() => undefined),
      clearAllMobileVoiceDictionaryCaches().catch(() => undefined),
      clearCachedSessionMessages(),
      clearMobileChatHistoryStore(),
      clearHistoryDisk(),
      clearPersistedMessageReadingPositions().catch(() => undefined),
      clearRemoteResourceCache().catch(() => undefined),
      clearPersistedDeviceDirectoryCache().catch(() => undefined),
      clearPersistedAutomationsCache().catch(() => undefined),
      clearFileBrowserCache().catch(() => undefined),
      clearMobileModelQuotaCache().catch(() => undefined),
      clearPersistedRegisteredProjectsCache().catch(() => undefined),
      clearCachedHomeListSnapshot().catch(() => undefined),
      clearProjectIconDiskCache().catch(() => undefined),
      clearAllMobileOfflineInboxIntents().catch(() => undefined),
      clearHomeSessionPrCache().catch(() => undefined),
      clearPluginResultCardCache().catch(() => undefined),
      clearCloudComputerEntryCache().catch(() => undefined),
    ]);
    resetComposerPaletteCache();
    resetAgentCapabilitiesCache();
    clearWorktreeRepoCache();
    clearMobileMarkdownDocumentCache();
    clearChatServerMediaCache({ clearNativeImageCache: true });
  }, []);

  const clearAuthError = useCallback(() => setAuthError(null), []);
  const consumeAccountDeletionRestored = useCallback(
    () => setAccountDeletionRestored(false),
    [],
  );

  const loadMe = useCallback(
    async (
      token: string,
      did: string,
      expectedGeneration = authGenerationRef.current,
    ): Promise<void> => {
      const identityResult = await authClientFor(
        did,
        activeAuthRealmRef.current,
      )
        .getMe(token)
        .then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (error: unknown) => ({ status: 'rejected' as const, error }),
        );
      if (authGenerationRef.current !== expectedGeneration) return;

      if (identityResult.status === 'fulfilled') {
        const next = mergeMembershipWithExisting(
          identityResult.value.membership,
          userRef.current,
          identityResult.value.passportId,
        );
        applyUser(next);
        void syncMobileOrgSplashCache(identityResult.value.membership, {
          isTablet: readIsTabletWindow(),
        });
        void patchMobileAccountMetadata({
          realm: activeAuthRealmRef.current,
          passportId: identityResult.value.passportId,
          memberships: identityResult.value.identities,
        })
          .then(() => refreshSavedAccountsSnapshot())
          .catch(() => undefined);
      } else if (isAccountUnavailableAuthError(identityResult.error)) {
        await terminateSessionImplRef.current('ACCOUNT_UNAVAILABLE');
      }
    },
    [applyUser, refreshSavedAccountsSnapshot],
  );

  const lookupOrganizationRealm = useCallback(async (
    org: string,
    did: string,
    expectedLoginFlowEpoch: number,
    options: { allowPartialSuccess?: boolean } = {},
  ): Promise<SsoOrgDiscovery> => {
    const realmConfig = getMobileEndpointRealmConfig();
    let discovery: SsoOrgDiscovery;
    if (
      realmConfig.crossRealmOrgLoginEnabled &&
      realmConfig.realmManifestBaseUrls
    ) {
      try {
        await Promise.all([
          loadMobileEndpointsForRealm('cn'),
          loadMobileEndpointsForRealm('global'),
        ]);
        assertLoginFlowCurrent(expectedLoginFlowEpoch);
      } catch {
        throw new AuthApiError(
          'ORG_REALM_UNAVAILABLE',
          503,
          'Unable to load both enterprise auth region manifests',
        );
      }
      const selected = await discoverSsoOrgRealm(org, {
        cn: authClientFor(did, 'cn'),
        global: authClientFor(did, 'global'),
      }, options);
      assertLoginFlowCurrent(expectedLoginFlowEpoch);
      discovery = selected.discovery;
    } else {
      discovery = await authClientFor(
        did,
        BUILD_AUTH_REGION,
      ).discoverSsoOrg(org);
      assertLoginFlowCurrent(expectedLoginFlowEpoch);
    }
    return discovery;
  }, [assertLoginFlowCurrent]);

  const acceptOutcome = useCallback(
    async (
      outcome: LoginOutcome,
      did: string,
      expectedLoginFlowEpoch = loginFlowEpochRef.current,
      options: { skipOrganizationDiscovery?: boolean; newAccount?: boolean } = {},
    ): Promise<void> => {
      assertLoginFlowCurrent(expectedLoginFlowEpoch);
      await persistPendingOAuth(null).catch(() => undefined);
      assertLoginFlowCurrent(expectedLoginFlowEpoch);

      pendingAccountTokenRef.current =
        outcome.status === 'select_account'
          ? (outcome.accountToken ?? null)
          : null;
      if (outcome.status === 'select_account') {
        pendingAccountRefreshTokenRef.current =
          outcome.accountRefreshToken ?? null;
        pendingAccountMembershipsRef.current = outcome.accounts;
      } else if (outcome.status === 'ok' && outcome.accountRefreshToken) {
        pendingAccountRefreshTokenRef.current = outcome.accountRefreshToken;
        pendingAccountMembershipsRef.current = [outcome.membership];
      }

      if (outcome.status === 'select_account') {
        if (options.newAccount) pendingNewAccountOnboardingRef.current = true;
        pendingAccountDeletionRestoredRef.current =
          pendingAccountDeletionRestoredRef.current ||
          outcome.accountDeletionRestored === true;
        pendingLoginTicketRef.current = outcome.loginTicket;
        pendingBindTicketRef.current = null;
        pendingSsoVerificationTicketRef.current = null;
        pendingSignupTicketRef.current = null;
        pendingQrClaimRef.current = null;
        updateLoginState(
          reduceAuthFlow(loginStateRef.current, { type: 'outcome', outcome }),
        );
        return;
      }
      if (outcome.status === 'binding_required') {
        pendingAccountDeletionRestoredRef.current = false;
        pendingBindTicketRef.current = outcome.bindTicket;
        pendingLoginTicketRef.current = null;
        pendingSsoVerificationTicketRef.current = null;
        pendingSignupTicketRef.current = null;
        pendingQrClaimRef.current = null;
        updateLoginState(
          reduceAuthFlow(loginStateRef.current, { type: 'outcome', outcome }),
        );
        return;
      }
      if (outcome.status === 'signup_required') {
        pendingAccountDeletionRestoredRef.current = false;
        pendingSignupTicketRef.current = outcome.signupTicket;
        pendingLoginTicketRef.current = null;
        pendingBindTicketRef.current = null;
        updateLoginState(
          reduceAuthFlow(loginStateRef.current, { type: 'outcome', outcome }),
        );
        return;
      }
      if (outcome.status === 'sso_verification_required') {
        pendingAccountDeletionRestoredRef.current = false;
        pendingSsoVerificationTicketRef.current = outcome.verificationTicket;
        pendingLoginTicketRef.current = null;
        pendingBindTicketRef.current = null;
        updateLoginState(
          reduceAuthFlow(loginStateRef.current, { type: 'outcome', outcome }),
        );
        return;
      }

      if (!options.skipOrganizationDiscovery) {
        const personalRealm = pendingAuthRealmRef.current ?? BUILD_AUTH_REGION;
        const discovery = await discoverPersonalLoginOrganization(outcome.membership, {
          handledEmail: handledLoginEmailRef.current,
          discoverOrganization: (domain) => lookupOrganizationRealm(domain, did, expectedLoginFlowEpoch),
        });
        assertLoginFlowCurrent(expectedLoginFlowEpoch);
        const providers = discovery
          ? (loginProvidersRef.current ?? await authClientFor(did, BUILD_AUTH_REGION)
              .getProviders().catch(() => null))
          : null;
        assertLoginFlowCurrent(expectedLoginFlowEpoch);
        if (discovery && providers) {
          pendingPersonalLoginRef.current = {
            outcome,
            realm: personalRealm,
            newAccount: Boolean(options.newAccount || pendingNewAccountOnboardingRef.current),
          };
          updateLoginState(reduceAuthFlow(loginStateRef.current, {
            type: 'realm-switch-required',
            targetRegion: discovery.region,
            personalLoginAvailable: true,
            providers,
            methods: ssoOrgDiscoveryToMethods(discovery),
          }));
          return;
        }
      }

      const deletionWasRestored =
        outcome.accountDeletionRestored === true ||
        pendingAccountDeletionRestoredRef.current;
      const committedRealm = pendingAuthRealmRef.current ?? BUILD_AUTH_REGION;
      const pendingMembership = pendingAccountMembershipsRef.current.find(
        (membership) => membership.id === outcome.membership.id,
      );
      const passportId =
        outcome.membership.passportId ??
        pendingMembership?.passportId ??
        (userRef.current?.id === outcome.membership.id
          ? userRef.current.passportId
          : '');
      const accountRefreshToken = pendingAccountRefreshTokenRef.current;
      const loginMemberships =
        pendingAccountMembershipsRef.current.length > 0
          ? pendingAccountMembershipsRef.current
          : [outcome.membership];
      const previousRealm = activeAuthRealmRef.current;
      const replacesActiveSession =
        userRef.current !== null &&
        (previousRealm !== committedRealm ||
          userRef.current?.id !== outcome.membership.id);
      const commitStartedAt = Date.now();
      const wasAdditionalLogin = additionalLoginRef.current;
      if (localSessionCleanupInFlightRef.current) {
        const generationAtStart = authGenerationRef.current;
        await localSessionCleanupInFlightRef.current.catch(() => undefined);
        if (
          authGenerationRef.current !== generationAtStart ||
          loginFlowEpochRef.current !== expectedLoginFlowEpoch
        ) {
          throw authCodeError('AUTH_FLOW_SUPERSEDED');
        }
      }
      const generation = ++authGenerationRef.current;
      refreshInFlightRef.current = null;
      let runtimeCleanupStarted = false;
      const persisted = await serializeRefreshTokenMutation(async () => {
        if (
          authGenerationRef.current !== generation ||
          loginFlowEpochRef.current !== expectedLoginFlowEpoch
        ) {
          return false;
        }
        const previousPersistedSessionRaw = await getSecureItem(AUTH_SESSION_KEY);
        try {
          if (replacesActiveSession || userRef.current === null) {
            runtimeCleanupStarted = true;
            await clearAccountScopedRuntimeForSwitch();
            if (authGenerationRef.current !== generation) {
              throw authCodeError('AUTH_FLOW_SUPERSEDED');
            }
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
          }
          await commitMobileLoginSessions(
            {
              pair: outcome,
              realm: committedRealm,
              passportId: passportId || undefined,
              accountRefreshToken,
              memberships: loginMemberships,
            },
            async () => {
              assertLoginFlowCurrent(expectedLoginFlowEpoch);
              await writePersistedAuthSession(
                outcome.refreshToken,
                committedRealm,
              );
              if (authGenerationRef.current !== generation) {
                throw authCodeError('AUTH_FLOW_SUPERSEDED');
              }
              assertLoginFlowCurrent(expectedLoginFlowEpoch);

              await commitWithClearedAccountDeletionReceipt(() => {
                if (authGenerationRef.current !== generation) {
                  throw authCodeError('AUTH_FLOW_SUPERSEDED');
                }
                assertLoginFlowCurrent(expectedLoginFlowEpoch);

                pendingAccountDeletionRestoredRef.current = false;
                activateMobileSessionRealm(committedRealm);
                activeAuthRealmRef.current = committedRealm;
                pendingLoginTicketRef.current = null;
                pendingAccountTokenRef.current = null;
                pendingAccountRefreshTokenRef.current = null;
                pendingAccountMembershipsRef.current = [];
                pendingPersonalLoginRef.current = null;
                handledLoginEmailRef.current = null;
                pendingBindTicketRef.current = null;
                pendingSsoVerificationTicketRef.current = null;
                pendingSignupTicketRef.current = null;
                pendingQrClaimRef.current = null;
                pendingAuthRealmRef.current = null;
                setToken(outcome.accessToken);
                applyUser(
                  mergeMembershipWithExisting(
                    outcome.membership,
                    userRef.current,
                    passportId || undefined,
                  ),
                );
                additionalLoginRef.current = false;
                sessionRecoverySuspendedRef.current = false;
                setAccountGeneration((value) => value + 1);
                updateLoginState(
                  reduceAuthFlow(loginStateRef.current, {
                    type: 'outcome',
                    outcome,
                  }),
                );
                setAccountDeletionRestored(deletionWasRestored);
              });
            },
          );
          return true;
        } catch (error) {
          await restorePersistedAuthSessionRaw(previousPersistedSessionRaw);
          if (
            runtimeCleanupStarted &&
            authGenerationRef.current === generation
          ) {
            activateMobileSessionRealm(previousRealm);
            setMobileAuthOwner(userRef.current?.id ?? null, previousRealm);
            setAccountGeneration((value) => value + 1);
          }
          throw error;
        }
      });
      if (!persisted) throw authCodeError('AUTH_FLOW_SUPERSEDED');
      if (options.newAccount || pendingNewAccountOnboardingRef.current) {
        await markMobileOnboardingEligible(outcome.membership.id);
        pendingNewAccountOnboardingRef.current = false;
      }
      mobileDebugLog('info', 'auth', 'login committed', {
        realm: committedRealm,
        replacesActiveSession,
        additionalLogin: wasAdditionalLogin,
        elapsedMs: Date.now() - commitStartedAt,
      });
      refreshSavedAccountsSnapshotBestEffort();
      void clearCanaryChannel().catch(() => undefined);
      scheduleCanaryChannelSync(outcome.accessToken, generation);
      scheduleXdOrgBetaDefault(outcome.accessToken, generation);
      void syncMobileOrgSplashCache(outcome.membership, {
        isTablet: readIsTabletWindow(),
      });
      void loadMe(outcome.accessToken, did, generation).catch(() => undefined);
    },
    [
      applyUser,
      assertLoginFlowCurrent,
      persistPendingOAuth,
      clearAccountScopedRuntimeForSwitch,
      commitWithClearedAccountDeletionReceipt,
      loadMe,
      lookupOrganizationRealm,
      scheduleCanaryChannelSync,
      scheduleXdOrgBetaDefault,
      refreshSavedAccountsSnapshotBestEffort,
      serializeRefreshTokenMutation,
      setToken,
      updateLoginState,
    ],
  );

  const refresh = useCallback(
    (knownDeviceId?: string): Promise<string | null> => {
      if (refreshInFlightRef.current) return refreshInFlightRef.current;
      if (localSessionCleanupInFlightRef.current !== null) {
        return Promise.resolve(null);
      }
      const generation = authGenerationRef.current;
      const refreshStartedAt = Date.now();
      let activeWork: { budgetMs: number; end(): void } | null = null;
      let run: Promise<string | null>;
      const clearIfCurrent = () => {
        if (refreshInFlightRef.current === run)
          refreshInFlightRef.current = null;
      };
      run = (async () => {
        activeWork = await beginBackgroundWork(REFRESH_BACKGROUND_BUDGET_MS).catch(
          () => ({ budgetMs: REFRESH_BACKGROUND_BUDGET_MS, end: () => {} }),
        );
        const currentAppState = AppState.currentState ?? 'unknown';
        if (
          currentAppState !== 'active' &&
          typeof activeWork.budgetMs === 'number' &&
          activeWork.budgetMs < REFRESH_MIN_BACKGROUND_BUDGET_MS
        ) {
          mobileDebugLog('info', 'auth', 'refresh deferred: low background budget', {
            appState: currentAppState,
            budgetMs: activeWork.budgetMs,
          });
          throw Object.assign(authCodeError('AUTH_BACKGROUND_BUDGET_LOW'), {
            retryable: true,
          });
        }
        const did =
          knownDeviceId ?? deviceIdRef.current ?? (await ensureDeviceId());
        deviceIdRef.current = did;
        const reconciledAuth = await serializeRefreshTokenMutation(() =>
          reconcileMobileActiveAuthSession({
            readPersistedSession: readPersistedAuthSessionStrict,
            writePersistedSession: writePersistedAuthSession,
            clearPersistedSession: () => deleteSecureItem(AUTH_SESSION_KEY),
          }),
        ).catch(async error => {
          if (!(await isCredentialStoreReadable())) throw authCodeError('AUTH_STORAGE_LOCKED');
          throw error;
        });
        const persistedVault = reconciledAuth.vault;
        const activeResourceAtStart = persistedVault?.activeAccountKey
          ? {
              accountKey: persistedVault.activeAccountKey,
              resource:
                persistedVault.resources[persistedVault.activeAccountKey],
            }
          : null;
        if (typeof persistedVault?.signedOutAt === 'number') {
          await clearCanaryChannel().catch(() => undefined);
          return null;
        }
        const refreshCandidates = reconciledAuth.refreshCandidates;
        if (authGenerationRef.current !== generation) return null;
        if (refreshCandidates.length === 0) {
          await clearCanaryChannel().catch(() => undefined);
          return null;
        }
        mobileDebugLog('info', 'auth', 'refresh started', {
          appState: currentAppState,
          budgetMs: activeWork.budgetMs,
          candidateCount: refreshCandidates.length,
          realm: refreshCandidates[0]?.realm ?? activeAuthRealmRef.current,
        });
        let selectedSession: AuthSessionRecord | null = null;
        let selectedPair: Awaited<ReturnType<CindyAuthClient['refresh']>> | null = null;
        let selectedPassportId: string | undefined;
        const rejectedRefreshTokens: string[] = [];
        let activeCandidateRejectionError: unknown = null;
        try {
          for (const [index, candidate] of refreshCandidates.entries()) {
            let pair: Awaited<ReturnType<CindyAuthClient['refresh']>>;
            try {
              await loadMobileEndpointsForRealm(candidate.realm);
              if (authGenerationRef.current !== generation) return null;
              pair = await authClientFor(did, candidate.realm).refresh(
                candidate.refreshToken,
              );
            } catch (candidateError) {
              const rejected = isRejectedRefresh(candidateError);
              const deviceMismatch =
                candidateError instanceof AuthApiError &&
                candidateError.code === 'DEVICE_MISMATCH';
              if (rejected && !deviceMismatch) {
                rejectedRefreshTokens.push(candidate.refreshToken);
                if (
                  activeCandidateRejectionError === null &&
                  activeResourceAtStart?.resource &&
                  candidate.realm === activeResourceAtStart.resource.realm &&
                  candidate.refreshToken === activeResourceAtStart.resource.refreshToken
                ) {
                  activeCandidateRejectionError = candidateError;
                }
              }
              if (
                !rejected ||
                deviceMismatch ||
                index === refreshCandidates.length - 1
              ) {
                throw candidateError;
              }
              continue;
            }

            const candidateAccountKey = accountVaultKey(
              candidate.realm,
              pair.membership.id,
            );
            const passportId =
              pair.membership.passportId ??
              persistedVault.resources[candidateAccountKey]?.metadata
                .passportId ??
              (userRef.current?.id === pair.membership.id
                ? userRef.current.passportId
                : undefined);
            const persistSupersededRefreshToken = async () => {
              if (!passportId) return;
              await replaceMobileResourceSessionIfCurrent({
                accountKey: candidateAccountKey,
                expectedRefreshToken: candidate.refreshToken,
                pair,
                realm: candidate.realm,
                passportId,
              }).catch(() => undefined);
              refreshSavedAccountsSnapshotBestEffort();
            };
            if (authGenerationRef.current !== generation) {
              await serializeRefreshTokenMutation(persistSupersededRefreshToken);
              return null;
            }
            const resourceCommit = await serializeRefreshTokenMutation(
              async () => {
                if (authGenerationRef.current !== generation) {
                  await persistSupersededRefreshToken();
                  return 'stale';
                }
                if (!passportId) {
                  if (
                    persistedVault.activeAccountKey &&
                    persistedVault.activeAccountKey !== candidateAccountKey
                  ) {
                    return 'inactive';
                  }
                  await writePersistedAuthSession(
                    pair.refreshToken,
                    candidate.realm,
                  );
                  return authGenerationRef.current === generation
                    ? 'active'
                    : 'stale';
                }
                try {
                  return await commitMobileRuntimeResourceSession({
                    expectedRefreshToken: candidate.refreshToken,
                    compatibilityRefreshTokens: refreshCandidates
                      .filter(
                        (refreshCandidate) =>
                          refreshCandidate.realm === candidate.realm,
                      )
                      .map(
                        (refreshCandidate) => refreshCandidate.refreshToken,
                      ),
                    pair,
                    realm: candidate.realm,
                    passportId,
                    validateBeforeWrite: () => {
                      if (authGenerationRef.current !== generation) {
                        throw authCodeError('AUTH_FLOW_SUPERSEDED');
                      }
                    },
                    afterPersist: async () => {
                      if (authGenerationRef.current !== generation) return;
                      try {
                        await writePersistedAuthSession(
                          pair.refreshToken,
                          candidate.realm,
                        );
                      } catch (mirrorError) {
                        mobileDebugLog('warn', 'auth', 'compat session mirror write failed', {
                          realm: candidate.realm,
                          message:
                            mirrorError instanceof Error
                              ? mirrorError.message
                              : String(mirrorError),
                        });
                      }
                    },
                  });
                } catch (commitError) {
                  if (
                    commitError instanceof Error &&
                    commitError.message === 'AUTH_FLOW_SUPERSEDED'
                  ) {
                    await persistSupersededRefreshToken();
                    return 'stale';
                  }
                  throw commitError;
                }
              },
            );
            if (authGenerationRef.current !== generation) {
              refreshSavedAccountsSnapshotBestEffort();
              return null;
            }
            if (resourceCommit === 'stale') return null;
            if (resourceCommit === 'inactive') {
              refreshSavedAccountsSnapshotBestEffort();
              continue;
            }
            selectedSession = candidate;
            selectedPair = pair;
            selectedPassportId = passportId;
            break;
          }
          if (!selectedSession || !selectedPair) {
            if (activeCandidateRejectionError !== null) {
              throw activeCandidateRejectionError;
            }
            return null;
          }
          const session = selectedSession;
          const pair = selectedPair;
          const passportId = selectedPassportId;
          activateMobileSessionRealm(session.realm);
          activeAuthRealmRef.current = session.realm;
          if (authGenerationRef.current !== generation) return null;
          setToken(pair.accessToken);
          applyUser(
            mergeMembershipWithExisting(
              pair.membership,
              userRef.current,
              passportId,
            ),
          );
          refreshSavedAccountsSnapshotBestEffort();
          scheduleCanaryChannelSync(pair.accessToken, generation);
          scheduleXdOrgBetaDefault(pair.accessToken, generation);
          void syncMobileOrgSplashCache(pair.membership, {
            isTablet: readIsTabletWindow(),
          });
          void loadMe(pair.accessToken, did, generation).catch(
            () => undefined,
          );
          mobileDebugLog('info', 'auth', 'refresh succeeded', {
            appState: AppState.currentState ?? 'unknown',
            realm: session.realm,
            candidateIndex: refreshCandidates.indexOf(session),
            elapsedMs: Date.now() - refreshStartedAt,
          });
          return pair.accessToken;
        } catch (error) {
          if (authGenerationRef.current !== generation) return null;
          mobileDebugLog('warn', 'auth', 'refresh failed', {
            appState: AppState.currentState ?? 'unknown',
            realm: activeAuthRealmRef.current,
            rejected: isRejectedRefresh(error),
            status: error instanceof AuthApiError ? error.statusCode : undefined,
            code: error instanceof AuthApiError ? error.code : undefined,
            elapsedMs: Date.now() - refreshStartedAt,
          });
          if (isRejectedRefresh(error)) {
            const rejectedAccountKey =
              activeResourceAtStart?.resource &&
              rejectedRefreshTokens.includes(
                activeResourceAtStart.resource.refreshToken,
              )
                ? activeResourceAtStart.accountKey
                : null;
            if (
              rejectedAccountKey &&
              !(
                error instanceof AuthApiError &&
                error.code === 'DEVICE_MISMATCH'
              )
            ) {
              try {
                const removal = await removeMobileResourceSessionIfCurrent({
                  accountKey: rejectedAccountKey,
                  expectedRefreshToken:
                    activeResourceAtStart!.resource!.refreshToken,
                  validateBeforeWrite: () => {
                    if (authGenerationRef.current !== generation) {
                      throw authCodeError('AUTH_FLOW_SUPERSEDED');
                    }
                  },
                });
                if (removal !== 'removed') return null;
              } catch (removalError) {
                if (authGenerationRef.current !== generation) return null;
                throw removalError;
              }
              refreshSavedAccountsSnapshotBestEffort();
            }
            if (authGenerationRef.current !== generation) return null;
            await terminateSessionImplRef.current(isAccountUnavailableAuthError(error) ? 'ACCOUNT_UNAVAILABLE' : 'SESSION_EXPIRED');
            return null;
          }
          throw error;
        }
      })().finally(() => {
        try {
          activeWork?.end();
        } catch {
        }
      });
      refreshInFlightRef.current = run;
      run.then(clearIfCurrent, clearIfCurrent);
      return run;
    },
    [
      applyUser,
      loadMe,
      refreshSavedAccountsSnapshotBestEffort,
      scheduleCanaryChannelSync,
      scheduleXdOrgBetaDefault,
      serializeRefreshTokenMutation,
      setToken,
    ],
  );

  useEffect(() => {
    const retry = () => {
      void retryPendingMobileSpeakerFilterCleanup().catch(() => {
        console.warn('[auth] speaker filter cleanup pending; will retry');
      });
    };
    retry();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') retry();
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const epoch = loginFlowEpochRef.current;
    const pendingMutation = pendingOAuthMutationRef.current;
    void (async () => {
      const raw = await getSecureItem(PENDING_OAUTH_KEY);
      if (cancelled || loginFlowEpochRef.current !== epoch || additionalLoginRef.current) return;
      if (pendingOAuthMutationRef.current !== pendingMutation) return;
      if (!raw || JSON.parse(raw)?.additionalAccount !== true) return;
      oauthCancelledRef.current = true;
      await persistPendingOAuth(null);
    })().catch(() => undefined);
    return () => { cancelled = true; };
  }, [persistPendingOAuth]);

  const restoreLocalIdentity = useCallback(async (isCurrent: () => boolean) => {
    const did = await prepareBetaChannelForCurrentDevice();
    if (!isCurrent()) return null;
    deviceIdRef.current = did;
    setDeviceId(did);
    const storedSessionPromise = readPersistedAuthSessionStrict();
    void storedSessionPromise.catch(() => undefined);
    const persistedAccountVault = await refreshSavedAccountsSnapshot({ strict: true });
    if (!isCurrent()) return null;
    const signedOutTombstone =
      typeof persistedAccountVault?.signedOutAt === 'number';
    let storedSession = signedOutTombstone
      ? null
      : await storedSessionPromise;
    if (!isCurrent()) return null;
    if (signedOutTombstone) {
      await serializeRefreshTokenMutation(async () => {
        if (isCurrent()) await deleteSecureItem(AUTH_SESSION_KEY).catch(() => undefined);
      });
      await deleteSecureItem(LEGACY_RESOURCE_REFRESH_TOKEN_KEY).catch(
        () => undefined,
      );
    } else if (!storedSession) {
      const legacyToken = await getSecureItem(
        LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
      );
      if (legacyToken) {
        await serializeRefreshTokenMutation(async () => {
          if (isCurrent()) await writePersistedAuthSession(legacyToken, BUILD_AUTH_REGION);
        });
        if (!isCurrent()) return null;
        await deleteSecureItem(LEGACY_RESOURCE_REFRESH_TOKEN_KEY).catch(
          () => undefined,
        );
        storedSession = {
          version: 1,
          realm: BUILD_AUTH_REGION,
          refreshToken: legacyToken,
        };
      }
    }
    if (!storedSession && !signedOutTombstone && persistedAccountVault?.activeAccountKey) {
      const active = persistedAccountVault.resources[persistedAccountVault.activeAccountKey];
      if (active) storedSession = { version: 1, realm: active.realm, refreshToken: active.refreshToken };
    }
    const [cachedProfile, storedDeletionReceiptRaw] = await Promise.all([
      readCachedUserProfile(),
      getSecureItem(ACCOUNT_DELETION_RECEIPT_KEY).catch(() => null),
    ]);
    const cachedUser = cachedProfile?.user ?? null;
    const storedDeletionReceipt =
      parseAccountDeletionReceiptRecord(storedDeletionReceiptRaw) ??
      (storedDeletionReceiptRaw &&
      !storedDeletionReceiptRaw.trimStart().startsWith('{')
        ? {
            version: 1 as const,
            realm: BUILD_AUTH_REGION,
            receiptToken: storedDeletionReceiptRaw,
          }
        : null);
    if (!isCurrent()) return null;
    if (storedDeletionReceipt) {
      accountDeletionReceiptRef.current =
        storedDeletionReceipt.receiptToken;
      accountDeletionReceiptRealmRef.current = storedDeletionReceipt.realm;
      setAccountDeletionReceipt(storedDeletionReceipt.receiptToken);
      if (!parseAccountDeletionReceiptRecord(storedDeletionReceiptRaw)) {
        await setSecureItem(
          ACCOUNT_DELETION_RECEIPT_KEY,
          serializeAccountDeletionReceiptRecord(
            storedDeletionReceipt.realm,
            storedDeletionReceipt.receiptToken,
          ),
        );
      }
    }
    const cachedAccountKey =
      storedSession && cachedUser
        ? accountVaultKey(storedSession.realm, cachedUser.id)
        : null;
    const cachedProfileMatchesActiveAccount =
      cachedAccountKey !== null &&
      persistedAccountVault?.activeAccountKey === cachedAccountKey &&
      (cachedProfile?.accountKey === cachedAccountKey ||
        cachedProfile?.accountKey === null);
    if (storedSession && cachedUser && cachedProfileMatchesActiveAccount) {
      try {
        await loadMobileEndpointsForRealm(storedSession.realm);
        if (!isCurrent()) return null;
        activateMobileSessionRealm(storedSession.realm);
        activeAuthRealmRef.current = storedSession.realm;
        userRef.current = cachedUser;
        setMobileAuthOwner(cachedUser.id, storedSession.realm);
        setUser(cachedUser);
        if (cachedProfile.accountKey === null) {
          void serializeUserProfileMutation(() =>
            writeCachedUserProfile(cachedUser, cachedAccountKey),
          );
        }
      } catch {
      }
    }
    return { did, hasSession: Boolean(storedSession) };
  }, [prepareBetaChannelForCurrentDevice, refreshSavedAccountsSnapshot, serializeRefreshTokenMutation, serializeUserProfileMutation]);

  const allowLoginForInvalidVault = useCallback((error: unknown) => {
    if (!(error instanceof InvalidMobileAccountVaultError) || userRef.current) return false;
    setAuthError('AUTH_VAULT_INVALID');
    setDeferredSessionRecovery(false);
    return true;
  }, []);

  useEffect(() => {
    let cancelled = false;
    const generation = authGenerationRef.current;
    const isCurrent = () => !cancelled && generation === authGenerationRef.current && !sessionRecoverySuspendedRef.current;
    const run = async () => {
      setIsBusy(true);
      try {
        await Promise.all([
          prepareBetaChannelForCurrentDevice(),
          deleteSecureItem(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY).catch(
            () => undefined,
          ),
          deleteSecureItem(LEGACY_REFRESH_TOKEN_KEY).catch(() => undefined),
          deleteSecureItem(LEGACY_PENDING_OAUTH_KEY).catch(() => undefined),
          deleteSecureItem(LEGACY_USER_PROFILE_KEY).catch(() => undefined),
          clearAllMobileVoiceCredentials().catch(() => undefined),
        ]);
        if (!isCurrent()) return;
        const restored = await restoreLocalIdentity(isCurrent);
        if (!restored || !isCurrent() || !restored.hasSession) return;
        const { did } = restored;
        const hasCachedIdentity = userRef.current !== null;
        if (!hasCachedIdentity) setDeferredSessionRecovery(true);
        try {
          if (hasCachedIdentity) {
            await awaitAuthStartupGate(
              refresh(did),
              AUTH_CACHED_IDENTITY_GATE_TIMEOUT_MS,
            );
          } else {
            await awaitAuthStartupGate(
              refresh(did),
              AUTH_STARTUP_GATE_TIMEOUT_MS,
            );
          }
        } catch (error) {
          if (isCurrent() && allowLoginForInvalidVault(error)) return;
        }
        if (!cancelled && userRef.current) {
          await migrateExistingLoginAsConsented().catch(() => undefined);
        }
      } catch (error) {
        if (isCurrent() && !allowLoginForInvalidVault(error)) setDeferredSessionRecovery(true);
      } finally {
        if (!cancelled) {
          setIsBusy(false);
          setInitialized(true);
        }
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [allowLoginForInvalidVault, prepareBetaChannelForCurrentDevice, restoreLocalIdentity, refresh]);

  useEffect(() => {
    const hasRecoverableSession =
      user !== null || deferredSessionRecovery;
    if (
      !initialized ||
      accessToken ||
      !hasRecoverableSession ||
      sessionRecoverySuspendedRef.current
    )
      return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const scheduleNext = () => {
      if (cancelled || sessionRecoverySuspendedRef.current) return;
      attempt += 1;
      const delay = Math.min(5_000 * 2 ** attempt, 60_000);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void tryRefresh(), delay);
    };
    let running = false;
    const generation = authGenerationRef.current;
    const isCurrent = () => !cancelled && generation === authGenerationRef.current && !sessionRecoverySuspendedRef.current;
    const tryRefresh = async () => {
      if (!isCurrent() || running) return;
      running = true;
      try {
        if (!userRef.current) {
          const restored = await restoreLocalIdentity(isCurrent);
          if (!restored || !isCurrent()) return;
          if (!restored.hasSession) {
            setDeferredSessionRecovery(false);
            return;
          }
        }
        if (!(await refresh()) && isCurrent()) scheduleNext();
      } catch (error) {
        if (isCurrent() && !allowLoginForInvalidVault(error)) scheduleNext();
      } finally {
        running = false;
      }
    };
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void tryRefresh();
    });
    let network: { remove(): void } | undefined;
    void import('expo-network').then(({ addNetworkStateListener }) => {
      if (!isCurrent()) return;
      let reachable: boolean | undefined;
      network = addNetworkStateListener(state => {
        const online = state.isConnected === true && state.isInternetReachable !== false;
        if (online && reachable !== true) void tryRefresh();
        reachable = online;
      });
    }).catch(() => undefined);
    scheduleNext();
    return () => {
      cancelled = true;
      subscription.remove();
      network?.remove();
      if (timer) clearTimeout(timer);
    };
  }, [
    accessToken,
    allowLoginForInvalidVault,
    restoreLocalIdentity,
    deferredSessionRecovery,
    initialized,
    refresh,
    user,
  ]);

  useEffect(() => {
    if (!initialized) return;
    if (!user?.id) { void clearTapdbUser(); return; }
    const bind = () => { void setTapdbUser(user.tapdbUsageAlias); };
    if (AppState.currentState === 'active') bind();
    else void clearTapdbUser();
    const foreground = AppState.addEventListener('change', state => {
      if (state === 'active') bind();
    });
    return () => foreground.remove();
  }, [initialized, user?.id, user?.tapdbUsageAlias]);

  useEffect(() => {
    if (!initialized) return;
    if (user?.id) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call,@typescript-eslint/no-unsafe-member-access
        requireNativeModule('XdtThemis').addCustomField('playerinfo', String(user.id));
      } catch {
      }
    } else {
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call,@typescript-eslint/no-unsafe-member-access
        requireNativeModule('XdtThemis').addCustomField('playerinfo', '');
      } catch {
      }
    }
  }, [initialized, user?.id]);

  useEffect(() => {
    setMobileVoiceDictionaryAccountScope(user?.id ?? '');
    setMobileVoiceInteractionSoundAccountScope(user?.id ?? '');
    void hydrateMobileVoiceInteractionSounds().catch(() => undefined);
    if (user?.id) void hydratePluginResultCardCache(accountGeneration, user.id);
  }, [accountGeneration, user?.id]);

  const completeOAuthCallback = useCallback(
    async (
      callbackUrl: string,
      expectedLoginFlowEpoch = loginFlowEpochRef.current,
    ): Promise<void> => {
      if (oauthCancelledRef.current) throw authCodeError('AUTH_FLOW_SUPERSEDED');
      if (!matchesOAuthCallbackUrl(callbackUrl, MOBILE_REDIRECT_URL)) {
        throw authCodeError('INVALID_AUTH_CODE');
      }
      const callbackState = new URL(callbackUrl).searchParams.get('state');
      if (!callbackState) throw authCodeError('STATE_MISMATCH');
      const currentCompletion = () =>
        !oauthCancelledRef.current && loginFlowEpochRef.current === expectedLoginFlowEpoch &&
        browserCompletionEpochRef.current === expectedLoginFlowEpoch &&
        browserCompletionStateRef.current === callbackState
          ? browserCompletionRef.current : null;
      const existing = currentCompletion();
      if (existing) return existing;

      const pendingMutation = pendingOAuthMutationRef.current;
      let pending: PendingOAuth;
      try {
        pending = await readPendingOAuth(callbackState);
      } catch (error) {
        const concurrent = currentCompletion();
        if (concurrent) return concurrent;
        if (pendingOAuthMutationRef.current === pendingMutation &&
          loginFlowEpochRef.current === expectedLoginFlowEpoch &&
          !oauthCancelledRef.current &&
          authErrorCode(error) === 'INVALID_AUTH_CODE' &&
          loginStateRef.current?.step === 'browser-redirect') {
          await persistPendingOAuth(null).catch(() => undefined);
          if (loginFlowEpochRef.current === expectedLoginFlowEpoch && !oauthCancelledRef.current) {
            updateLoginState(null);
            setAuthError('INVALID_AUTH_CODE');
          }
        }
        throw error;
      }
      const concurrent = currentCompletion();
      if (concurrent) return concurrent;
      assertLoginFlowCurrent(expectedLoginFlowEpoch);
      if (oauthCancelledRef.current || pendingOAuthMutationRef.current !== pendingMutation) {
        throw authCodeError('AUTH_FLOW_SUPERSEDED');
      }
      if (pending.additionalAccount && !additionalLoginRef.current) {
        oauthCancelledRef.current = true;
        await persistPendingOAuth(null);
        throw authCodeError('AUTH_FLOW_SUPERSEDED');
      }
      loginInitializationRef.current = null;
      const browserAction = loginActionInFlightRef.current;
      suspendSessionRecoveryForLogin();
      const run = (async () => {
        setIsBusy(true);
        let parsedCallback = false;
        try {
          const callback = parseOAuthCallbackUrl(callbackUrl);
          parsedCallback = true;
          try {
            await loadMobileEndpointsForRealm(pending.realm);
          } catch {
            throw new AuthApiError(
              'ORG_REALM_UNAVAILABLE',
              503,
              'Unable to load the enterprise auth region manifest',
            );
          }
          assertLoginFlowCurrent(expectedLoginFlowEpoch);
          pendingAuthRealmRef.current = pending.realm;
          const outcome = await authClientFor(
            pending.deviceId,
            pending.realm,
          ).exchangeAuthorizationCode(callback.code, pending.codeVerifier);
          assertLoginFlowCurrent(expectedLoginFlowEpoch);
          restoredAndroidOAuthRef.current = false;
          deviceIdRef.current = pending.deviceId;
          setDeviceId(pending.deviceId);
          await acceptOutcome(
            outcome,
            pending.deviceId,
            expectedLoginFlowEpoch,
          );
          assertLoginFlowCurrent(expectedLoginFlowEpoch);
          if (loginActionInFlightRef.current === browserAction) {
            loginActionInFlightRef.current = null;
            loginActionInFlightEpochRef.current = null;
          }
          setAuthError(null);
        } catch (error) {
          if (loginFlowEpochRef.current !== expectedLoginFlowEpoch) throw error;
          const code = authErrorCode(error);
          if (!parsedCallback) {
            if (loginActionInFlightRef.current === browserAction) {
              loginActionInFlightRef.current = null;
              loginActionInFlightEpochRef.current = null;
            }
            oauthCancelledRef.current = true;
            let reportedCode = code;
            try {
              await persistPendingOAuth(null);
            } catch (storageError) {
              reportedCode = authErrorCode(storageError);
            }
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            updateLoginState({ step: 'error', code: reportedCode, recoverTo: 'identifier' });
            setAuthError(reportedCode);
            throw error;
          }
          if (code === 'INVALID_AUTH_CODE') {
            await persistPendingOAuth(null).catch(() => undefined);
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            pendingAuthRealmRef.current = null;
            if (!additionalLoginRef.current) resetMobileSessionRealm();
            updateLoginState(null);
          }
          setAuthError(code);
          throw error;
        } finally {
          if (loginFlowEpochRef.current === expectedLoginFlowEpoch) {
            setIsBusy(false);
          }
        }
      })();
      browserCompletionRef.current = run;
      browserCompletionEpochRef.current = expectedLoginFlowEpoch;
      browserCompletionStateRef.current = callbackState;
      void run.catch(() => {
        if (browserCompletionRef.current === run) {
          browserCompletionRef.current = null;
          browserCompletionEpochRef.current = null;
          browserCompletionStateRef.current = null;
        }
      });
      return run;
    },
    [
      acceptOutcome,
      assertLoginFlowCurrent,
      persistPendingOAuth,
      suspendSessionRecoveryForLogin,
      updateLoginState,
    ],
  );

  useEffect(() => {
    const handleDeepLink = (url: string | null | undefined) => {
      if (!url || !matchesOAuthCallbackUrl(url, MOBILE_REDIRECT_URL)) return;
      void completeOAuthCallback(url).catch(() => undefined);
    };
    const subscription = Linking.addEventListener('url', ({ url }) =>
      handleDeepLink(url),
    );
    void Linking.getInitialURL()
      .then(handleDeepLink)
      .catch(() => undefined);
    return () => subscription.remove();
  }, [completeOAuthCallback]);

  const claimQrHandoff = useCallback(
    async (did: string, region: AuthRegion, expectedLoginFlowEpoch: number): Promise<void> => {
      const claim = pendingQrClaimRef.current;
      if (!claim || claim.payload.kind !== 'handoff') {
        throw new AuthApiError('INVALID_QR_LOGIN', 401, 'No QR claim pending');
      }
      const { codeVerifier: pollSecret, codeChallenge: pollSecretHash } = await createPkcePair();
      const claimed = await authClientFor(did, region).claimQrHandoff({
        handoffId: claim.payload.id,
        scanToken: claim.payload.scanToken,
        pollSecretHash,
        deviceName: phoneDeviceLabel(),
        platform: Platform.OS,
      });
      assertLoginFlowCurrent(expectedLoginFlowEpoch);
      const expiresAt = Date.parse(claimed.expiresAt);
      pendingQrClaimRef.current = {
        payload: claim.payload,
        pollSecret,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + QR_LOGIN_TTL_FALLBACK_MS,
      };
      pendingAuthRealmRef.current = region;
      updateLoginState(reduceAuthFlow(loginStateRef.current, {
        type: 'qr-waiting',
        expiresAt: claimed.expiresAt,
      }));
    },
    [assertLoginFlowCurrent, updateLoginState],
  );

  const qrWaitingState = loginState?.step === 'qr-waiting' ? loginState : null;
  useEffect(() => {
    if (!qrWaitingState) return;
    const claim = pendingQrClaimRef.current;
    const did = deviceIdRef.current;
    if (!claim?.pollSecret || !did) return;
    const expectedLoginFlowEpoch = loginFlowEpochRef.current;
    const region = claim.payload.region;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const fail = (code: string) => {
      pendingQrClaimRef.current = null;
      pendingAuthRealmRef.current = null;
      setAuthError(code);
      if (loginProvidersRef.current) {
        updateLoginState(
          reduceAuthFlow(null, { type: 'providers-loaded', providers: loginProvidersRef.current }),
        );
        return;
      }
      updateLoginState(null);
      void authClientFor(did, BUILD_AUTH_REGION)
        .getProviders()
        .then((providers) => {
          if (loginFlowEpochRef.current === expectedLoginFlowEpoch && !loginStateRef.current) {
            updateLoginState(reduceAuthFlow(null, { type: 'providers-loaded', providers }));
          }
        })
        .catch(() => undefined);
    };
    const tick = async () => {
      if (cancelled || loginFlowEpochRef.current !== expectedLoginFlowEpoch) return;
      if (Date.now() >= claim.expiresAt) {
        fail('QR_LOGIN_EXPIRED');
        return;
      }
      let nextDelay = QR_LOGIN_POLL_INTERVAL_MS;
      try {
        const result = await authClientFor(did, region).pollQrHandoff(claim.payload.id, claim.pollSecret!);
        if (cancelled || loginFlowEpochRef.current !== expectedLoginFlowEpoch) return;
        if (result.status === 'approved') {
          pendingQrClaimRef.current = null;
          setIsBusy(true);
          try {
            await acceptOutcome(result.outcome, did, expectedLoginFlowEpoch, {
              skipOrganizationDiscovery: true,
            });
          } catch (error) {
            if (loginFlowEpochRef.current === expectedLoginFlowEpoch) fail(authErrorCode(error));
          } finally {
            if (loginFlowEpochRef.current === expectedLoginFlowEpoch) setIsBusy(false);
          }
          return;
        }
        if (result.status === 'denied') {
          fail('QR_LOGIN_DENIED');
          return;
        }
        if (result.status === 'expired') {
          fail('QR_LOGIN_EXPIRED');
          return;
        }
      } catch (error) {
        if (cancelled || loginFlowEpochRef.current !== expectedLoginFlowEpoch) return;
        const code = authErrorCode(error);
        if (code === 'INVALID_QR_LOGIN') {
          fail(code);
          return;
        }
        const retryAt = error instanceof AuthApiError ? error.retryAt : undefined;
        if (retryAt !== undefined) {
          if (retryAt >= claim.expiresAt) {
            fail(code);
            return;
          }
          nextDelay = Math.max(QR_LOGIN_POLL_INTERVAL_MS, retryAt - Date.now());
        }
      }
      timer = setTimeout(() => void tick(), nextDelay);
    };
    timer = setTimeout(() => void tick(), QR_LOGIN_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [qrWaitingState, acceptOutcome, updateLoginState]);

  const dispatchLoginAction = useCallback(
    (action: MobileLoginAction): Promise<boolean> => {
      const terminating = terminalLogoutInFlightRef.current;
      if (terminating) {
        return action.type === 'initialize'
          ? terminating.then(() => dispatchLoginAction(action), () => false)
          : Promise.resolve(false);
      }
      if (addAccountCancellationEpochRef.current === loginFlowEpochRef.current) {
        return Promise.resolve(false);
      }
      if (action.type === 'initialize') {
        const epoch = loginFlowEpochRef.current;
        if (
          loginStateRef.current ||
          (browserCompletionRef.current && browserCompletionEpochRef.current === epoch) ||
          (loginActionInFlightRef.current && loginActionInFlightEpochRef.current === epoch)
        ) {
          return Promise.resolve(true);
        }
        if (loginInitializationRef.current?.epoch === epoch) {
          return loginInitializationRef.current.promise;
        }
        let promise: Promise<boolean>;
        const isCurrent = () => loginInitializationRef.current?.promise === promise &&
          loginFlowEpochRef.current === epoch;
        promise = (async () => {
          setIsBusy(true);
          setAuthError(reason =>
            reason === 'SESSION_EXPIRED' || reason === 'ACCOUNT_UNAVAILABLE' || reason === 'AUTH_VAULT_INVALID'
              ? reason
              : null,
          );
          suspendSessionRecoveryForLogin();
          try {
            const did = await (deviceIdRef.current ?? prepareBetaChannelForCurrentDevice());
            if (!isCurrent()) return false;
            const pending = await readPendingOAuth().catch(async (error: unknown) => {
              if (authErrorCode(error) !== 'INVALID_AUTH_CODE') throw error;
              if (isCurrent() && error instanceof Error && 'expiredPendingOAuth' in error) {
                await persistPendingOAuth(null);
              }
              return null;
            });
            if (!isCurrent()) return false;
            if (pending?.additionalAccount && !additionalLoginRef.current) {
              oauthCancelledRef.current = true;
              await persistPendingOAuth(null);
              if (!isCurrent()) return false;
            }
            if (pending && !oauthCancelledRef.current) {
              if (Platform.OS !== 'android' || pending.additionalAccount) {
                updateLoginState({ step: 'browser-redirect', label: pending.label });
                return true;
              }
              restoredAndroidOAuthRef.current = true;
            }
            const providers = await authClientFor(did, BUILD_AUTH_REGION).getProviders();
            if (!isCurrent()) return false;
            deviceIdRef.current = did;
            setDeviceId(did);
            updateLoginState(reduceAuthFlow(null, { type: 'providers-loaded', providers }));
            return true;
          } catch (error) {
            if (isCurrent()) setAuthError(authErrorCode(error));
            return false;
          } finally {
            if (isCurrent()) {
              loginInitializationRef.current = null;
              setIsBusy(false);
            }
          }
        })();
        loginInitializationRef.current = { epoch, promise };
        return promise;
      }
      loginInitializationRef.current = null;
      if (action.type === 'reset') {
        oauthCancelledRef.current = true;
        loginFlowEpochRef.current += 1;
      }
      suspendSessionRecoveryForLogin();
      if (
        loginActionInFlightRef.current &&
        loginActionInFlightEpochRef.current === loginFlowEpochRef.current
      ) {
        return loginActionInFlightRef.current;
      }
      const replacesRestoredOAuth = restoredAndroidOAuthRef.current &&
        action.type !== 'reset' && action.type !== 'qr-claim';
      if (replacesRestoredOAuth) {
        oauthCancelledRef.current = true;
        loginFlowEpochRef.current += 1;
      }
      const expectedLoginFlowEpoch = loginFlowEpochRef.current;
      let run: Promise<boolean>;
      const clearIfCurrent = () => {
        if (loginActionInFlightRef.current === run) {
          loginActionInFlightRef.current = null;
          loginActionInFlightEpochRef.current = null;
        }
      };
      run = (async () => {
        setIsBusy(true);
        setAuthError(null);
        try {
          if (replacesRestoredOAuth) await persistPendingOAuth(null);
          const did =
            deviceIdRef.current ?? (await prepareBetaChannelForCurrentDevice());
          assertLoginFlowCurrent(expectedLoginFlowEpoch);
          deviceIdRef.current = did;
          setDeviceId(did);
          const startsBuildRealmFlow =
            action.type === 'discover' ||
            action.type === 'request-code' ||
            action.type === 'verify-code' ||
            action.type === 'start-social-browser' ||
            action.type === 'native-social';
          if (startsBuildRealmFlow && action.type !== 'request-code') {
            pendingAuthRealmRef.current = null;
            if (!additionalLoginRef.current) resetMobileSessionRealm();
          }
          if (action.type === 'start-social-browser' || action.type === 'native-social') {
            handledLoginEmailRef.current = null;
          }
          const loginRealm = pendingAuthRealmRef.current ?? BUILD_AUTH_REGION;
          const client = authClientFor(did, loginRealm);
          const startBrowserAuthorization = async (input: {
            previousState: AuthFlowState;
            kind: 'social' | 'sso';
            providerOrConnectionId: string;
            label: string;
          }): Promise<boolean> => {
            const authorizationRealm = pendingAuthRealmRef.current ?? BUILD_AUTH_REGION;
            const authorizationClient = authClientFor(did, authorizationRealm);
            const { codeVerifier, codeChallenge } = await createPkcePair();
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            const state = createState();
            await persistPendingOAuth({
              codeVerifier,
              deviceId: did,
              state,
              createdAt: Date.now(),
              label: input.label,
              realm: authorizationRealm,
              additionalAccount: additionalLoginRef.current,
            });
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            oauthCancelledRef.current = false;
            updateLoginState(
              reduceAuthFlow(input.previousState, {
                type: 'browser-started',
                label: input.label,
              }),
            );
            const authUrl = authorizationClient.buildAuthorizeUrl({
              kind: input.kind,
              providerOrConnectionId: input.providerOrConnectionId,
              redirectUri: MOBILE_REDIRECT_URL,
              codeChallenge,
              state,
            });
            let result: Awaited<ReturnType<typeof WebBrowser.openAuthSessionAsync>>;
            try {
              result = await WebBrowser.openAuthSessionAsync(
                authUrl,
                MOBILE_REDIRECT_URL,
              );
            } catch (error) {
              if (loginFlowEpochRef.current !== expectedLoginFlowEpoch
                || loginActionInFlightRef.current !== run) return false;
              setAuthError(authErrorCode(error));
              return false;
            }
            if (loginFlowEpochRef.current !== expectedLoginFlowEpoch) return false;
            if (loginActionInFlightRef.current !== run) return true;
            if (result.type === 'success') {
              await completeOAuthCallback(result.url, expectedLoginFlowEpoch);
              return true;
            }
            if (Platform.OS === 'android' && result.type === 'dismiss') {
              return true;
            }
            oauthCancelledRef.current = true;
            setIsBusy(false);
            const cancelledEpoch = ++loginFlowEpochRef.current;
            try {
              await persistPendingOAuth(null);
            } catch (error) {
              assertLoginFlowCurrent(cancelledEpoch);
              const code = authErrorCode(error);
              updateLoginState({ step: 'error', code, recoverTo: 'identifier' });
              setAuthError(code);
              throw error;
            }
            assertLoginFlowCurrent(cancelledEpoch);
            pendingAuthRealmRef.current = null;
            updateLoginState(null);
            throw authCodeError('USER_CANCELLED');
          };

          const discoverOrganization = async (
            org: string,
            options: { allowPartialSuccess?: boolean } = {},
          ): Promise<SsoOrgDiscovery> => {
            pendingAuthRealmRef.current = null;
            const discovery = await lookupOrganizationRealm(org, did, expectedLoginFlowEpoch, options);
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            pendingAuthRealmRef.current = discovery.region;
            return discovery;
          };
          if (action.type === 'reset') {
            pendingNewAccountOnboardingRef.current = false;
            pendingAccountTokenRef.current = null;
            pendingAccountRefreshTokenRef.current = null;
            pendingAccountMembershipsRef.current = [];
            pendingPersonalLoginRef.current = null;
            handledLoginEmailRef.current = null;
            pendingLoginTicketRef.current = null;
            pendingBindTicketRef.current = null;
            pendingSsoVerificationTicketRef.current = null;
            pendingSignupTicketRef.current = null;
            pendingQrClaimRef.current = null;
            pendingAuthRealmRef.current = null;
            if (!additionalLoginRef.current) resetMobileSessionRealm();
            pendingAccountDeletionRestoredRef.current = false;
            setAccountDeletionRestored(false);
            await persistPendingOAuth(null);
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            const providers = await authClientFor(
              did,
              BUILD_AUTH_REGION,
            ).getProviders();
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            updateLoginState(
              reduceAuthFlow(loginStateRef.current, {
                type: 'providers-loaded',
                providers,
              }),
            );
            return true;
          }
          if (action.type === 'confirm-sso-realm') {
            const confirmation = loginStateRef.current;
            if (
              confirmation?.step !== 'realm-confirmation' ||
              (confirmation.personalLoginAvailable
                ? !pendingPersonalLoginRef.current
                : pendingAuthRealmRef.current !== confirmation.targetRegion)
            ) {
              throw authCodeError('INVALID_AUTH_ACTION');
            }
            if (confirmation.personalLoginAvailable) {
              pendingNewAccountOnboardingRef.current = false;
              pendingAccountTokenRef.current = null;
              pendingAccountRefreshTokenRef.current = null;
              pendingAccountMembershipsRef.current = [];
              pendingPersonalLoginRef.current = null;
              handledLoginEmailRef.current = null;
              pendingLoginTicketRef.current = null;
              pendingBindTicketRef.current = null;
              pendingSsoVerificationTicketRef.current = null;
              pendingSignupTicketRef.current = null;
              pendingQrClaimRef.current = null;
              pendingAccountDeletionRestoredRef.current = false;
              pendingAuthRealmRef.current = confirmation.targetRegion;
            }
            const sole = soleAutoStartSsoMethod(confirmation.methods);
            if (sole) {
              return startBrowserAuthorization({
                previousState: confirmation,
                kind: 'sso',
                providerOrConnectionId: sole.connectionId,
                label: sole.connectionName || sole.orgName,
              });
            }
            updateLoginState(
              reduceAuthFlow(confirmation, {
                type: 'discovery-loaded',
                email: confirmation.email ?? '',
                methods: confirmation.methods,
              }),
            );
            return true;
          }
          if (action.type === 'cancel-sso-realm') {
            const confirmation = loginStateRef.current;
            if (confirmation?.step !== 'realm-confirmation') {
              throw authCodeError('INVALID_AUTH_ACTION');
            }
            if (confirmation.personalLoginAvailable) {
              const personal = pendingPersonalLoginRef.current;
              if (!personal) throw authCodeError('INVALID_AUTH_ACTION');
              pendingAuthRealmRef.current = personal.realm;
              await acceptOutcome(personal.outcome, did, expectedLoginFlowEpoch, {
                skipOrganizationDiscovery: true,
                ...(personal.newAccount ? { newAccount: true } : {}),
              });
              return true;
            }
            pendingAuthRealmRef.current = null;
            if (!additionalLoginRef.current) resetMobileSessionRealm();
            updateLoginState(
              reduceAuthFlow(confirmation, {
                type: 'providers-loaded',
                providers: confirmation.providers,
              }),
            );
            return true;
          }
          if (action.type === 'discover') {
            const { email, methods, region } = await discoverEmailLogin(action.email, {
              buildRegion: BUILD_AUTH_REGION,
              discoverOrganization,
              discoverPersonal: (email) => authClientFor(did, BUILD_AUTH_REGION).discover(email),
            });
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            handledLoginEmailRef.current = email;
            pendingAuthRealmRef.current = region;
            const currentState = loginStateRef.current;
            if (region !== BUILD_AUTH_REGION) {
              if (currentState?.step !== 'identifier') {
                throw authCodeError('INVALID_AUTH_ACTION');
              }
              updateLoginState(
                reduceAuthFlow(currentState, {
                  type: 'realm-switch-required',
                  targetRegion: region,
                  email,
                  providers: currentState.providers,
                  methods,
                }),
              );
              return true;
            }
            const sole = soleLoginMethod(methods);
            if (sole?.type === 'sso' && currentState) {
              return startBrowserAuthorization({
                previousState: currentState,
                kind: 'sso',
                providerOrConnectionId: sole.connectionId,
                label: sole.connectionName || sole.orgName,
              });
            }
            if (sole?.type === 'email_code') {
              const gate = await ensureCaptchaGate('email');
              assertLoginFlowCurrent(expectedLoginFlowEpoch);
              if (!gate.proceed) {
                updateLoginState(
                  reduceAuthFlow(currentState, {
                    type: 'discovery-loaded',
                    email,
                    methods,
                  }),
                );
                return true;
              }
              await requestCodeWithCaptchaFallback(
                did,
                'email',
                email,
                gate.captchaToken,
              );
              assertLoginFlowCurrent(expectedLoginFlowEpoch);
              updateLoginState(
                reduceAuthFlow(currentState, {
                  type: 'code-requested',
                  kind: 'email',
                  identifier: email,
                }),
              );
              return true;
            }
            updateLoginState(
              reduceAuthFlow(currentState, {
                type: 'discovery-loaded',
                email,
                methods,
              }),
            );
            return true;
          }
          if (action.type === 'discover-sso-org') {
            const org = action.org.trim().toLowerCase();
            const discovery = await discoverOrganization(org, { allowPartialSuccess: true });
            const methods = ssoOrgDiscoveryToMethods(discovery);
            await rememberSsoOrgIdentifier(action.org);
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            const currentState = loginStateRef.current;
            if (discovery.region !== BUILD_AUTH_REGION) {
              if (currentState?.step !== 'identifier') {
                throw authCodeError('INVALID_AUTH_ACTION');
              }
              updateLoginState(
                reduceAuthFlow(currentState, {
                  type: 'realm-switch-required',
                  targetRegion: discovery.region,
                  providers: currentState.providers,
                  methods,
                }),
              );
            } else {
              const sole = soleAutoStartSsoMethod(methods);
              if (sole && currentState) {
                return startBrowserAuthorization({
                  previousState: currentState,
                  kind: 'sso',
                  providerOrConnectionId: sole.connectionId,
                  label: sole.connectionName || sole.orgName,
                });
              }
              updateLoginState(
                reduceAuthFlow(currentState, {
                  type: 'discovery-loaded',
                  email: '',
                  methods,
                }),
              );
            }
            return true;
          }
          if (action.type === 'request-code') {
            const identifier = action.identifier.trim();
            const gate = await ensureCaptchaGate(action.kind);
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            if (!gate.proceed) return false;
            await requestCodeWithCaptchaFallback(
              did,
              action.kind,
              identifier,
              gate.captchaToken,
            );
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            pendingAuthRealmRef.current = BUILD_AUTH_REGION;
            if (!additionalLoginRef.current) resetMobileSessionRealm();
            updateLoginState(
              reduceAuthFlow(loginStateRef.current, {
                type: 'code-requested',
                kind: action.kind,
                identifier,
              }),
            );
            return true;
          }
          if (action.type === 'verify-code') {
            await acceptOutcome(
              await authClientFor(did, BUILD_AUTH_REGION).verifyCode(
                action.kind,
                action.identifier.trim(),
                action.code,
              ),
              did,
              expectedLoginFlowEpoch,
            );
            return true;
          }
          if (action.type === 'confirm-signup') {
            const signupTicket = pendingSignupTicketRef.current;
            if (!signupTicket || loginStateRef.current?.step !== 'signup-confirmation') {
              throw new AuthApiError('INVALID_SIGNUP_TICKET', 401, 'Missing signup ticket');
            }
            const outcome = await authClientFor(did, BUILD_AUTH_REGION).signup(signupTicket);
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            pendingSignupTicketRef.current = null;
            await acceptOutcome(outcome, did, expectedLoginFlowEpoch, { newAccount: true });
            return true;
          }
          if (action.type === 'qr-claim') {
            if (action.payload.kind !== 'handoff') {
              throw new AuthApiError('QR_LOGIN_WRONG_CODE', 400, 'Not a computer sign-in code');
            }
            pendingQrClaimRef.current = { payload: action.payload, pollSecret: null, expiresAt: 0 };
            if (action.payload.region !== BUILD_AUTH_REGION) {
              updateLoginState(reduceAuthFlow(loginStateRef.current, {
                type: 'qr-region-switch-required',
                targetRegion: action.payload.region,
              }));
              return true;
            }
            await claimQrHandoff(did, BUILD_AUTH_REGION, expectedLoginFlowEpoch);
            return true;
          }
          if (action.type === 'confirm-qr-region-switch') {
            const claim = pendingQrClaimRef.current;
            if (!claim || loginStateRef.current?.step !== 'qr-region-switch') {
              throw new AuthApiError('INVALID_QR_LOGIN', 401, 'No QR region switch pending');
            }
            try {
              await loadMobileEndpointsForRealm(claim.payload.region);
            } catch {
              throw new AuthApiError('QR_REGION_UNAVAILABLE', 503, 'Unable to load the target region');
            }
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            await claimQrHandoff(did, claim.payload.region, expectedLoginFlowEpoch);
            return true;
          }
          if (action.type === 'native-social') {
            const credential = await acquireNativeSocialCredential(
              action.provider,
            );
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            await acceptOutcome(
              await authClientFor(did, BUILD_AUTH_REGION).exchangeNativeSocial(
                action.provider,
                credential,
              ),
              did,
              expectedLoginFlowEpoch,
            );
            return true;
          }
          if (action.type === 'start-social-browser') {
            const previousState = loginStateRef.current;
            if (
              previousState?.step !== 'identifier' ||
              !previousState.providers.social.includes(action.provider)
            ) {
              throw authCodeError('SOCIAL_PROVIDER_UNAVAILABLE');
            }
            return startBrowserAuthorization({
              previousState,
              kind: 'social',
              providerOrConnectionId: action.provider,
              label: action.label,
            });
          }
          if (action.type === 'start-sso') {
            const previousState = loginStateRef.current;
            if (
              previousState?.step !== 'method-choice' ||
              !previousState.methods.some(
                (method) =>
                  method.type === 'sso' &&
                  method.connectionId === action.connectionId,
              )
            ) {
              throw authCodeError('INVALID_AUTH_ACTION');
            }
            return startBrowserAuthorization({
              previousState,
              kind: 'sso',
              providerOrConnectionId: action.connectionId,
              label: action.label,
            });
          }
          if (action.type === 'select-account') {
            const accountToken = pendingAccountTokenRef.current;
            if (accountToken) {
              const pair = await client.exchangeAccountMembership(
                accountToken,
                action.accountId,
              );
              assertLoginFlowCurrent(expectedLoginFlowEpoch);
              pendingAccountTokenRef.current = null;
              await acceptOutcome(
                { status: 'ok', ...pair },
                did,
                expectedLoginFlowEpoch,
              );
              return true;
            }
            const ticket = pendingLoginTicketRef.current;
            if (!ticket) throw authCodeError('INVALID_LOGIN_TICKET');
            await acceptOutcome(
              await client.selectAccount(ticket, action.accountId),
              did,
              expectedLoginFlowEpoch,
            );
            return true;
          }

          if (action.type === 'request-sso-verification-code') {
            const ticket = pendingSsoVerificationTicketRef.current;
            const state = loginStateRef.current;
            if (!ticket || state?.step !== 'sso-verification') {
              throw authCodeError('INVALID_SSO_VERIFICATION_TICKET');
            }
            await client.requestSsoVerificationCode(ticket);
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            updateLoginState(
              reduceAuthFlow(state, {
                type: 'sso-verification-code-requested',
                channel: state.channel,
                targetMasked: state.targetMasked,
              }),
            );
            return true;
          }

          if (action.type === 'verify-sso-verification') {
            const ticket = pendingSsoVerificationTicketRef.current;
            if (!ticket || loginStateRef.current?.step !== 'sso-verification') {
              throw authCodeError('INVALID_SSO_VERIFICATION_TICKET');
            }
            await acceptOutcome(
              await client.verifySsoVerification(ticket, action.code),
              did,
              expectedLoginFlowEpoch,
            );
            return true;
          }

          const bindTicket = pendingBindTicketRef.current;
          const state = loginStateRef.current;
          if (!bindTicket || state?.step !== 'binding')
            throw authCodeError('INVALID_BIND_TICKET');
          if (action.type === 'request-binding-code') {
            const contact = action.contact.trim();
            await client.requestBindingCode(
              bindTicket,
              state.bindType,
              contact,
            );
            assertLoginFlowCurrent(expectedLoginFlowEpoch);
            updateLoginState(
              reduceAuthFlow(state, {
                type: 'binding-code-requested',
                bindType: state.bindType,
                contact,
              }),
            );
            return true;
          }
          await acceptOutcome(
            await client.verifyBinding(
              bindTicket,
              state.bindType,
              action.contact.trim(),
              action.code,
            ),
            did,
            expectedLoginFlowEpoch,
          );
          return true;
        } catch (error) {
          if (loginFlowEpochRef.current !== expectedLoginFlowEpoch) return false;
          const code = authErrorCode(error);
          if (action.type === 'reset') updateLoginState({ step: 'error', code, recoverTo: 'identifier' });
          if (
            code === 'INVALID_LOGIN_TICKET' ||
            code === 'INVALID_BIND_TICKET' ||
            code === 'INVALID_SSO_VERIFICATION_TICKET' ||
            code === 'INVALID_TOKEN' ||
            code === 'TOKEN_EXPIRED' ||
            code === 'AUTH_FLOW_SUPERSEDED' ||
            code === 'USER_CANCELLED'
          ) {
            pendingNewAccountOnboardingRef.current = false;
            pendingAccountTokenRef.current = null;
            pendingAccountRefreshTokenRef.current = null;
            pendingAccountMembershipsRef.current = [];
            pendingPersonalLoginRef.current = null;
            handledLoginEmailRef.current = null;
            pendingLoginTicketRef.current = null;
            pendingBindTicketRef.current = null;
            pendingSsoVerificationTicketRef.current = null;
            pendingSignupTicketRef.current = null;
            pendingQrClaimRef.current = null;
            pendingAuthRealmRef.current = null;
            pendingAccountDeletionRestoredRef.current = false;
            setAccountDeletionRestored(false);
            updateLoginState(null);
          }
          if (
            (action.type === 'qr-claim' || action.type === 'confirm-qr-region-switch') &&
            !loginStateRef.current
          ) {
            if (loginProvidersRef.current) {
              updateLoginState(
                reduceAuthFlow(null, {
                  type: 'providers-loaded',
                  providers: loginProvidersRef.current,
                }),
              );
            } else {
              const did = deviceIdRef.current;
              if (did) {
                void authClientFor(did, BUILD_AUTH_REGION)
                  .getProviders()
                  .then((providers) => {
                    if (
                      loginFlowEpochRef.current === expectedLoginFlowEpoch &&
                      !loginStateRef.current
                    ) {
                      updateLoginState(
                        reduceAuthFlow(null, { type: 'providers-loaded', providers }),
                      );
                    }
                  })
                  .catch(() => undefined);
              }
            }
          }
          setAuthError(code);
          return false;
        } finally {
          if (loginFlowEpochRef.current === expectedLoginFlowEpoch) {
            setIsBusy(false);
          }
        }
      })();
      loginActionInFlightRef.current = run;
      loginActionInFlightEpochRef.current = expectedLoginFlowEpoch;
      run.then(clearIfCurrent, clearIfCurrent);
      return run;
    },
    [
      acceptOutcome,
      assertLoginFlowCurrent,
      claimQrHandoff,
      persistPendingOAuth,
      completeOAuthCallback,
      lookupOrganizationRealm,
      ensureCaptchaGate,
      requestCodeWithCaptchaFallback,
      prepareBetaChannelForCurrentDevice,
      suspendSessionRecoveryForLogin,
      updateLoginState,
    ],
  );

  const syncSavedAccounts = useCallback(async (): Promise<void> => {
    const generation = authGenerationRef.current;
    setAccountsLoading(true);
    setAccountsError(null);
    try {
      const did = deviceIdRef.current ?? (await ensureDeviceId());
      deviceIdRef.current = did;
      try {
        await refresh(did);
      } catch {
      }
      const vault = await readMobileAccountVault();
      let firstTransientError: string | null = null;
      for (const passport of Object.values(vault.passports)) {
        try {
          await loadMobileEndpointsForRealm(passport.realm);
          const client = authClientFor(did, passport.realm);
          const pair = await refreshMobilePassportSingleFlight(
            client,
            passport.realm,
            passport.passportId,
          );
          if (authGenerationRef.current !== generation) return;
          const memberships = await client.getAccountMemberships(
            pair.accountToken,
          );
          if (authGenerationRef.current !== generation) return;
          await replaceMobilePassportSessionIfCurrent({
            realm: passport.realm,
            passportId: passport.passportId,
            expectedAccountRefreshToken: pair.accountRefreshToken,
            accountRefreshToken: pair.accountRefreshToken,
            memberships,
          });
        } catch (error) {
          if (authGenerationRef.current !== generation) return;
          if (!isDefinitivePassportSessionError(error)) {
            firstTransientError ??= authErrorCode(error);
          }
        }
      }
      await refreshSavedAccountsSnapshot();
      setAccountsError(firstTransientError);
    } catch (error) {
      if (authGenerationRef.current === generation) {
        setAccountsError(authErrorCode(error));
      }
    } finally {
      if (authGenerationRef.current === generation) setAccountsLoading(false);
    }
  }, [refresh, refreshSavedAccountsSnapshot]);

  const switchAccount = useCallback(
    async (accountKey: string): Promise<void> => {
      const generationAtStart = authGenerationRef.current;
      if (localSessionCleanupInFlightRef.current) {
        await localSessionCleanupInFlightRef.current.catch(() => undefined);
        if (authGenerationRef.current !== generationAtStart) {
          throw authCodeError('AUTH_FLOW_SUPERSEDED');
        }
      }
      const initialVault = await readMobileAccountVault();
      const runtimeActiveAccountKey = userRef.current
        ? accountVaultKey(activeAuthRealmRef.current, userRef.current.id)
        : null;
      if (runtimeActiveAccountKey === accountKey) return;
      const resource = initialVault.resources[accountKey];
      let metadata = resource?.metadata ?? null;
      let realm = resource?.realm ?? null;
      if (!metadata || !realm) {
        for (const passport of Object.values(initialVault.passports)) {
          const candidate = passport.memberships.find(
            (membership) =>
              accountVaultKey(passport.realm, membership.membershipId) === accountKey,
          );
          if (!candidate) continue;
          metadata = candidate;
          realm = passport.realm;
          break;
        }
      }
      if (!metadata || !realm) throw authCodeError('SAVED_ACCOUNT_NOT_FOUND');

      setAccountsLoading(true);
      setAccountsError(null);
      try {
        const did = deviceIdRef.current ?? (await ensureDeviceId());
        deviceIdRef.current = did;
        await loadMobileEndpointsForRealm(realm);
        const client = authClientFor(did, realm);
        let pair: Awaited<ReturnType<CindyAuthClient['refresh']>> | null = null;
        let resourcePairStored = false;
        if (resource) {
          try {
            const refreshed = await client.refresh(resource.refreshToken);
            if (refreshed.membership.id !== metadata.membershipId) {
              throw authCodeError('SAVED_ACCOUNT_MISMATCH');
            }
            const replacement = await replaceMobileResourceSessionIfCurrent({
              accountKey,
              expectedRefreshToken: resource.refreshToken,
              pair: refreshed,
              realm,
              passportId: metadata.passportId,
            });
            if (authGenerationRef.current !== generationAtStart) {
              refreshSavedAccountsSnapshotBestEffort();
              throw authCodeError('AUTH_FLOW_SUPERSEDED');
            }
            if (replacement !== 'stored') {
              throw authCodeError('AUTH_FLOW_SUPERSEDED');
            }
            pair = refreshed;
            resourcePairStored = true;
          } catch (error) {
            if (
              !isRejectedRefresh(error) ||
              !(error instanceof AuthApiError)
            ) {
              throw error;
            }
            if (error.code === 'DEVICE_MISMATCH') throw error;
            const removal = await removeMobileResourceSessionIfCurrent({
              accountKey,
              expectedRefreshToken: resource.refreshToken,
              validateBeforeWrite: () => {
                if (authGenerationRef.current !== generationAtStart) {
                  throw authCodeError('AUTH_FLOW_SUPERSEDED');
                }
              },
            });
            if (removal === 'stale') {
              throw authCodeError('AUTH_FLOW_SUPERSEDED');
            }
          }
        }

        if (!pair) {
          const passport = initialVault.passports[
            passportVaultKey(realm, metadata.passportId)
          ];
          if (!passport) throw authCodeError('SAVED_ACCOUNT_REAUTH_REQUIRED');
          const accountPair = await refreshMobilePassportSingleFlight(
            client,
            realm,
            metadata.passportId,
          );
          if (authGenerationRef.current !== generationAtStart) {
            throw authCodeError('AUTH_FLOW_SUPERSEDED');
          }
          const memberships = await client.getAccountMemberships(
            accountPair.accountToken,
          );
          if (authGenerationRef.current !== generationAtStart) {
            throw authCodeError('AUTH_FLOW_SUPERSEDED');
          }
          const metadataStored = await replaceMobilePassportSessionIfCurrent({
            realm,
            passportId: metadata.passportId,
            expectedAccountRefreshToken: accountPair.accountRefreshToken,
            accountRefreshToken: accountPair.accountRefreshToken,
            memberships,
          });
          if (!metadataStored) throw authCodeError('AUTH_FLOW_SUPERSEDED');
          const selected = memberships.find(
            (membership) => membership.id === metadata.membershipId,
          );
          if (!selected) throw authCodeError('MEMBERSHIP_DISABLED');
          pair = await client.exchangeAccountMembership(
            accountPair.accountToken,
            selected.id,
          );
        }

        if (pair.membership.id !== metadata.membershipId) {
          throw authCodeError('SAVED_ACCOUNT_MISMATCH');
        }
        if (authGenerationRef.current !== generationAtStart) {
          throw authCodeError('AUTH_FLOW_SUPERSEDED');
        }
        if (!resourcePairStored) {
          await rememberMobileResourceSession(
            pair,
            realm,
            metadata.passportId,
            false,
            () => {
              if (authGenerationRef.current !== generationAtStart) {
                throw authCodeError('AUTH_FLOW_SUPERSEDED');
              }
            },
          );
        }
        if (
          pair.membership.kind === 'personal' &&
          realm !== BUILD_AUTH_REGION
        ) {
          throw authCodeError('REGION_MISMATCH');
        }

        const generation = ++authGenerationRef.current;
        refreshInFlightRef.current = null;
        const previousRealm = activeAuthRealmRef.current;
        let runtimeCleanupStarted = false;
        try {
          await serializeRefreshTokenMutation(async () => {
            if (authGenerationRef.current !== generation) {
              throw authCodeError('AUTH_FLOW_SUPERSEDED');
            }
            const previousSessionRaw = await getSecureItem(AUTH_SESSION_KEY);
            try {
              runtimeCleanupStarted = true;
              await clearAccountScopedRuntimeForSwitch();
              if (authGenerationRef.current !== generation) {
                throw authCodeError('AUTH_FLOW_SUPERSEDED');
              }
              await commitMobileSavedAccountActivation(
                accountKey,
                async () => {
                  await writePersistedAuthSession(pair!.refreshToken, realm!);
                  if (authGenerationRef.current !== generation) {
                    throw authCodeError('AUTH_FLOW_SUPERSEDED');
                  }

                  await commitWithClearedAccountDeletionReceipt(() => {
                    if (authGenerationRef.current !== generation) {
                      throw authCodeError('AUTH_FLOW_SUPERSEDED');
                    }
                    pendingAccountDeletionRestoredRef.current = false;
                    setAccountDeletionRestored(false);

                    activateMobileSessionRealm(realm!);
                    activeAuthRealmRef.current = realm!;
                    pendingAuthRealmRef.current = null;
                    setToken(pair!.accessToken);
                    applyUser(
                      mergeMembershipWithExisting(
                        pair!.membership,
                        null,
                        metadata.passportId,
                      ),
                    );
                    sessionRecoverySuspendedRef.current = false;
                    updateLoginState(null);
                    setAccountGeneration((value) => value + 1);
                  });
                },
              );
            } catch (error) {
              await restorePersistedAuthSessionRaw(previousSessionRaw);
              if (
                runtimeCleanupStarted &&
                authGenerationRef.current === generation
              ) {
                activateMobileSessionRealm(previousRealm);
                setMobileAuthOwner(userRef.current?.id ?? null, previousRealm);
                setAccountGeneration((value) => value + 1);
              }
              throw error;
            }
          });
        } catch (error) {
          setMobileAuthOwner(userRef.current?.id ?? null, activeAuthRealmRef.current);
          throw error;
        }

        refreshSavedAccountsSnapshotBestEffort();
        void clearCanaryChannel().catch(() => undefined);
        scheduleCanaryChannelSync(pair.accessToken, generation);
        scheduleXdOrgBetaDefault(pair.accessToken, generation);
        void syncMobileOrgSplashCache(pair.membership, {
          isTablet: readIsTabletWindow(),
        });
        void loadMe(pair.accessToken, did, generation).catch(() => undefined);
      } catch (error) {
        setAccountsError(authErrorCode(error));
        await refreshSavedAccountsSnapshot().catch(() => undefined);
        throw error;
      } finally {
        setAccountsLoading(false);
      }
    },
    [
      applyUser,
      clearAccountScopedRuntimeForSwitch,
      commitWithClearedAccountDeletionReceipt,
      loadMe,
      refreshSavedAccountsSnapshot,
      refreshSavedAccountsSnapshotBestEffort,
      scheduleCanaryChannelSync,
      scheduleXdOrgBetaDefault,
      serializeRefreshTokenMutation,
      setToken,
      updateLoginState,
    ],
  );

  const beginAddAccount = useCallback(async (): Promise<void> => {
    if (terminalLogoutInFlightRef.current) return terminalLogoutInFlightRef.current;
    loginFlowEpochRef.current += 1;
    additionalLoginRef.current = true;
    sessionRecoverySuspendedRef.current = false;
    updateLoginState(null);
    setAuthError(null);
    await dispatchLoginAction({ type: 'reset' });
  }, [dispatchLoginAction, updateLoginState]);

  const cancelAddAccount = useCallback(async (): Promise<void> => {
    if (terminalLogoutInFlightRef.current) return terminalLogoutInFlightRef.current;
    if (loginStateRef.current?.step === 'completed') return;
    oauthCancelledRef.current = true;
    loginFlowEpochRef.current += 1;
    const cancelledEpoch = loginFlowEpochRef.current;
    addAccountCancellationEpochRef.current = cancelledEpoch;
    setIsBusy(true);
    try {
      await persistPendingOAuth(null);
    } catch (error) {
      if (loginFlowEpochRef.current !== cancelledEpoch) return;
      const code = authErrorCode(error);
      updateLoginState({ step: 'error', code, recoverTo: 'identifier' });
      setAuthError(code);
      throw error;
    } finally {
      if (addAccountCancellationEpochRef.current === cancelledEpoch) {
        addAccountCancellationEpochRef.current = null;
      }
      if (loginFlowEpochRef.current === cancelledEpoch) setIsBusy(false);
    }
    if (loginFlowEpochRef.current !== cancelledEpoch) return;
    pendingNewAccountOnboardingRef.current = false;
    pendingAccountTokenRef.current = null;
    pendingAccountRefreshTokenRef.current = null;
    pendingAccountMembershipsRef.current = [];
    pendingPersonalLoginRef.current = null;
    handledLoginEmailRef.current = null;
    pendingLoginTicketRef.current = null;
    pendingBindTicketRef.current = null;
    pendingSsoVerificationTicketRef.current = null;
    pendingSignupTicketRef.current = null;
    pendingQrClaimRef.current = null;
    pendingAuthRealmRef.current = null;
    pendingAccountDeletionRestoredRef.current = false;
    additionalLoginRef.current = false;
    sessionRecoverySuspendedRef.current = false;
    activateMobileSessionRealm(activeAuthRealmRef.current);
    setMobileAuthOwner(userRef.current?.id ?? null, activeAuthRealmRef.current);
    updateLoginState(null);
    setAuthError(null);
  }, [persistPendingOAuth, updateLoginState]);

  const clearLocalSession = useCallback(async (
    options: { persistedAuthAlreadyCleared?: boolean } = {},
  ) => {
    const clearStartedAt = Date.now();
    oauthCancelledRef.current = true;
    loginFlowEpochRef.current += 1;
    const cleanupLoginFlowEpoch = loginFlowEpochRef.current;
    setIsBusy(false);
    const cleanupOwner = getMobileAuthOwner();
    const cleanupAccountKey = cleanupOwner.accountKey || (userRef.current
      ? accountVaultKey(activeAuthRealmRef.current, userRef.current.id)
      : '');
    const previousAccessToken = accessTokenRef.current;
    const previousAuthRealm = activeAuthRealmRef.current;
    setMobileAuthOwner(null);
    setAccountGeneration((value) => value + 1);
    authGenerationRef.current += 1;
    const cleanupGeneration = authGenerationRef.current;
    refreshInFlightRef.current = null;
    forceRefreshThrottleRef.current = null;
    const analyticsCleanup = Promise.all([
      stopMobileTapdbReporting().catch(() => undefined),
      clearAnalyticsConsent().catch(() => undefined),
    ]);
    clearActiveMobileOrgSplash();
    setToken(null);
    applyUser(null);
    updateLoginState(null);
    setAccountDeletionRestored(false);
    pendingNewAccountOnboardingRef.current = false;
    pendingAccountTokenRef.current = null;
    pendingAccountRefreshTokenRef.current = null;
    pendingAccountMembershipsRef.current = [];
    pendingPersonalLoginRef.current = null;
    handledLoginEmailRef.current = null;
    additionalLoginRef.current = false;
    pendingLoginTicketRef.current = null;
    pendingBindTicketRef.current = null;
    pendingSsoVerificationTicketRef.current = null;
    pendingSignupTicketRef.current = null;
    pendingQrClaimRef.current = null;
    pendingAuthRealmRef.current = null;
    activeAuthRealmRef.current = BUILD_AUTH_REGION;
    resetMobileSessionRealm();
    pendingAccountDeletionRestoredRef.current = false;
    resetComposerPaletteCache();
    resetAgentCapabilitiesCache();
    clearWorktreeRepoCache();
    clearMobileMarkdownDocumentCache();
    clearChatServerMediaCache({ clearNativeImageCache: true });
    mobileDebugLog('info', 'auth', 'session cleared', {
      realm: previousAuthRealm,
      persistedAuthAlreadyCleared: Boolean(options.persistedAuthAlreadyCleared),
      hasToken: Boolean(previousAccessToken),
    });

    const previousCleanup = localSessionCleanupInFlightRef.current;
    const cleanupPromise = (async () => {
      if (previousCleanup) await previousCleanup.catch(() => undefined);
      const activityUnregister = unregisterActivityPush(
        previousAccessToken,
        previousAuthRealm,
      );
      await unregisterPushTokenBestEffort(
        previousAccessToken,
        previousAuthRealm,
      );
      await activityUnregister;
      await clearAllMobileVoiceCredentials().catch(() => undefined);
      await clearAllMobileVoiceInputHistories().catch(() => undefined);
      await Promise.all([
        clearAllMobileVoiceDictionaryCaches().catch(() => undefined),
        clearAllMobileVoiceInteractionSounds().catch(() => undefined),
        clearMobileSpeakerFilterForAccount(cleanupAccountKey).catch(() => {
          console.warn('[auth] speaker filter cleanup pending; will retry');
        }),
        clearCachedSessionMessages().catch(() => undefined),
        clearMobileChatHistoryStore().catch(() => undefined),
        clearHistoryDisk(),
        clearAllMobileDurableOutbox().catch(() => undefined),
        clearComposerDrafts().catch(() => undefined),
        clearSyncedComposerDrafts().catch(() => undefined),
        clearPersistedMessageReadingPositions().catch(() => undefined),
        clearPersistedBotGroupDrafts(cleanupAccountKey || undefined).catch(() => undefined),
        clearRemoteResourceCache().catch(() => undefined),
        clearPersistedDeviceDirectoryCache().catch(() => undefined),
        clearPersistedAutomationsCache().catch(() => undefined),
        clearFileBrowserCache().catch(() => undefined),
        clearMobileModelQuotaCache().catch(() => undefined),
        clearPersistedRegisteredProjectsCache().catch(() => undefined),
        clearCachedHomeListSnapshot().catch(() => undefined),
        clearProjectIconDiskCache().catch(() => undefined),
        clearAllMobileOfflineInboxIntents().catch(() => undefined),
        clearPersistedQueueEditLocks(cleanupAccountKey || undefined).catch(() => undefined),
        clearHomeSessionPrCache().catch(() => undefined),
        clearPluginResultCardCache().catch(() => undefined),
        clearCloudComputerEntryCache().catch(() => undefined),
        clearCanaryChannel().catch(() => undefined),
        analyticsCleanup,
      ]);
      if (!options.persistedAuthAlreadyCleared && authGenerationRef.current === cleanupGeneration) {
        await serializeRefreshTokenMutation(() =>
          authGenerationRef.current === cleanupGeneration
            ? deleteSecureItem(AUTH_SESSION_KEY).catch(() => undefined)
            : Promise.resolve(),
        );
      }
      if (authGenerationRef.current === cleanupGeneration) {
        await Promise.all([
          serializeUserProfileMutation(() =>
            authGenerationRef.current === cleanupGeneration
              ? deleteSecureItem(USER_PROFILE_KEY).catch(() => undefined)
              : Promise.resolve(),
          ),
          deleteSecureItem(LEGACY_REFRESH_TOKEN_KEY).catch(() => undefined),
          deleteSecureItem(LEGACY_RESOURCE_REFRESH_TOKEN_KEY).catch(
            () => undefined,
          ),
          deleteSecureItem(LEGACY_ACCOUNT_REFRESH_TOKEN_KEY).catch(() => undefined),
          loginFlowEpochRef.current === cleanupLoginFlowEpoch
            ? persistPendingOAuth(null).catch(() => undefined)
            : Promise.resolve(),
          deleteSecureItem(LEGACY_PENDING_OAUTH_KEY).catch(() => undefined),
          deleteSecureItem(LEGACY_USER_PROFILE_KEY).catch(() => undefined),
        ]);
      }
    })();
    localSessionCleanupInFlightRef.current = cleanupPromise;
    try {
      await cleanupPromise;
    } finally {
      if (localSessionCleanupInFlightRef.current === cleanupPromise) {
        localSessionCleanupInFlightRef.current = null;
      }
      mobileDebugLog('info', 'auth', 'session cleanup completed', {
        elapsedMs: Date.now() - clearStartedAt,
        superseded: authGenerationRef.current !== cleanupGeneration,
      });
    }
  }, [
    persistPendingOAuth,
    applyUser,
    serializeRefreshTokenMutation,
    serializeUserProfileMutation,
    setToken,
    updateLoginState,
  ]);

  const beginQrLogin = useCallback(
    async (payload: QrLoginPayload): Promise<boolean> => {
      if (terminalLogoutInFlightRef.current) {
        await terminalLogoutInFlightRef.current;
      }
      oauthCancelledRef.current = true;
      loginInitializationRef.current = null;
      const epoch = ++loginFlowEpochRef.current;
      pendingNewAccountOnboardingRef.current = false;
      pendingAccountTokenRef.current = null;
      pendingAccountRefreshTokenRef.current = null;
      pendingAccountMembershipsRef.current = [];
      pendingPersonalLoginRef.current = null;
      handledLoginEmailRef.current = null;
      pendingLoginTicketRef.current = null;
      pendingBindTicketRef.current = null;
      pendingSsoVerificationTicketRef.current = null;
      pendingSignupTicketRef.current = null;
      pendingQrClaimRef.current = null;
      pendingAuthRealmRef.current = null;
      pendingAccountDeletionRestoredRef.current = false;
      setAccountDeletionRestored(false);
      if (userRef.current !== null) {
        additionalLoginRef.current = true;
        sessionRecoverySuspendedRef.current = false;
      } else {
        additionalLoginRef.current = false;
        resetMobileSessionRealm();
      }
      updateLoginState(null);
      setAuthError(null);
      await persistPendingOAuth(null).catch(() => undefined);
      if (loginFlowEpochRef.current !== epoch) return false;
      return dispatchLoginAction({ type: 'qr-claim', payload });
    },
    [dispatchLoginAction, persistPendingOAuth, updateLoginState],
  );

  const terminateSession = useCallback(
    (reason?: 'ACCOUNT_UNAVAILABLE' | 'SESSION_EXPIRED'): Promise<void> => {
      if (reason) setAuthError(reason);
      const existing = terminalLogoutInFlightRef.current;
      if (existing) return existing;

      let run: Promise<void>;
      const clearIfCurrent = () => {
        if (terminalLogoutInFlightRef.current === run) {
          terminalLogoutInFlightRef.current = null;
          setIsBusy(false);
        }
      };
      mobileDebugLog('warn', 'auth', 'session terminated', {
        reason: reason ?? 'unspecified',
      });
      run = clearLocalSession();
      terminalLogoutInFlightRef.current = run;
      setIsBusy(true);
      run.then(clearIfCurrent, clearIfCurrent);
      return run;
    },
    [clearLocalSession],
  );
  terminateSessionImplRef.current = terminateSession;

  useEffect(
    () =>
      registerAccountUnavailableHandler(() =>
        terminateSession('ACCOUNT_UNAVAILABLE'),
      ),
    [terminateSession],
  );

  const logout = useCallback(async () => {
    oauthCancelledRef.current = true;
    loginFlowEpochRef.current += 1;
    setIsBusy(false);
    authGenerationRef.current += 1;
    refreshInFlightRef.current = null;
    const logoutStartedAt = Date.now();
    const token = accessTokenRef.current;
    const did = deviceIdRef.current;
    const realm = activeAuthRealmRef.current;
    mobileDebugLog('info', 'auth', 'logout started', {
      realm,
      hasToken: Boolean(token),
    });
    const vault = await readMobileAccountVault().catch(() => null);
    await serializeRefreshTokenMutation(() =>
      clearMobileLoginCredentialsForLogout({
        readSessionRaw: () => getSecureItem(AUTH_SESSION_KEY),
        clearSession: () => deleteSecureItem(AUTH_SESSION_KEY),
        restoreSessionRaw: restorePersistedAuthSessionRaw,
        clearReceipt: () => persistAccountDeletionReceipt(null),
      }),
    );
    const expectedPostClearGeneration = authGenerationRef.current + 1;
    await clearLocalSession({ persistedAuthAlreadyCleared: true });
    if (authGenerationRef.current === expectedPostClearGeneration) {
      setSavedAccounts([]);
    }
    if (!did) return;
    const revocations: Promise<unknown>[] = [];
    if (token) {
      revocations.push(
        authClientFor(did, realm).logout(token).catch(() => undefined),
      );
    }
    if (vault) {
      for (const resource of Object.values(vault.resources)) {
        revocations.push(
          (async () => {
            await loadMobileEndpointsForRealm(resource.realm);
            const client = authClientFor(did, resource.realm);
            const pair = await client.refresh(resource.refreshToken);
            await client.logout(pair.accessToken);
          })().catch(() => undefined),
        );
      }
      for (const passport of Object.values(vault.passports)) {
        revocations.push(
          (async () => {
            await loadMobileEndpointsForRealm(passport.realm);
            const client = authClientFor(did, passport.realm);
            const pair = await client.refreshAccount(
              passport.accountRefreshToken,
            );
            await client.logoutAccount(pair.accountToken);
          })().catch(() => undefined),
        );
      }
    }
    await Promise.allSettled(revocations);
    mobileDebugLog('info', 'auth', 'logout completed', {
      realm,
      elapsedMs: Date.now() - logoutStartedAt,
      revocations: revocations.length,
    });
  }, [
    clearLocalSession,
    persistAccountDeletionReceipt,
    serializeRefreshTokenMutation,
  ]);

  const getAccessToken = useCallback(async () => {
    const cached = accessTokenRef.current;
    if (cached && !isAccessTokenExpiring(cached)) return cached;
    return refresh();
  }, [refresh]);

  const forceRefreshAccessToken = useCallback(
    async (options?: { failedToken?: string; returnCurrentOnCooldown?: boolean }): Promise<string | null> => {
      const current = accessTokenRef.current;
      if (
        options?.failedToken &&
        current &&
        current !== options.failedToken &&
        !isAccessTokenExpiring(current)
      ) {
        return current;
      }
      const throttle = forceRefreshThrottleRef.current;
      if (
        throttle &&
        current &&
        throttle.token === current &&
        !isAccessTokenExpiring(current)
      ) {
        const cooldownMs = Math.min(
          FORCE_REFRESH_BASE_COOLDOWN_MS * 2 ** (throttle.streak - 1),
          FORCE_REFRESH_MAX_COOLDOWN_MS,
        );
        if (Date.now() - throttle.lastRefreshedAt < cooldownMs) {
          return options?.returnCurrentOnCooldown ? current : null;
        }
      }
      const nextStreak =
        throttle && current && throttle.token === current
          ? throttle.streak + 1
          : 1;
      const fresh = await refresh();
      if (fresh) {
        forceRefreshThrottleRef.current = {
          token: fresh,
          lastRefreshedAt: Date.now(),
          streak: nextStreak,
        };
      }
      return fresh;
    },
    [refresh],
  );

  const refreshAccessToken = useCallback(
    () => forceRefreshAccessToken({ returnCurrentOnCooldown: true }),
    [forceRefreshAccessToken],
  );

  const runProtectedAuthRequest = useCallback(
    async <T,>(
      request: () => Promise<T>,
      expectedAuthGeneration: number,
    ): Promise<T> => {
      try {
        return await request();
      } catch (error) {
        if (
          isAccountUnavailableAuthError(error) &&
          authGenerationRef.current === expectedAuthGeneration
        ) {
          await terminateSession('ACCOUNT_UNAVAILABLE');
        }
        throw error;
      }
    },
    [terminateSession],
  );

  const getAccountDeletionAvailability = useCallback(async () => {
    const expectedGeneration = authGenerationRef.current;
    const expectedRealm = activeAuthRealmRef.current;
    const token = await getAccessToken();
    if (!token) throw authCodeError('UNAUTHENTICATED');
    if (authGenerationRef.current !== expectedGeneration) {
      throw authCodeError('AUTH_FLOW_SUPERSEDED');
    }
    const did = deviceIdRef.current ?? (await ensureDeviceId());
    deviceIdRef.current = did;
    if (authGenerationRef.current !== expectedGeneration) {
      throw authCodeError('AUTH_FLOW_SUPERSEDED');
    }
    const availability = await runProtectedAuthRequest(
      () =>
        authClientFor(did, expectedRealm).getAccountDeletionAvailability(
          token,
        ),
      expectedGeneration,
    );
    if (authGenerationRef.current !== expectedGeneration) {
      throw authCodeError('AUTH_FLOW_SUPERSEDED');
    }
    return availability;
  }, [getAccessToken, runProtectedAuthRequest]);

  const requestAccountDeletionChallenge = useCallback(async () => {
    const expectedGeneration = authGenerationRef.current;
    const expectedRealm = activeAuthRealmRef.current;
    const expectedPassportId = userRef.current?.passportId ?? '';
    if (!expectedPassportId) throw authCodeError('UNAUTHENTICATED');
    const token = await getAccessToken();
    if (!token) throw authCodeError('UNAUTHENTICATED');
    if (authGenerationRef.current !== expectedGeneration) {
      throw authCodeError('AUTH_FLOW_SUPERSEDED');
    }
    const did = deviceIdRef.current ?? (await ensureDeviceId());
    deviceIdRef.current = did;
    if (authGenerationRef.current !== expectedGeneration) {
      throw authCodeError('AUTH_FLOW_SUPERSEDED');
    }
    const challenge = await runProtectedAuthRequest(
      () =>
        authClientFor(did, expectedRealm).requestAccountDeletionChallenge(
          token,
        ),
      expectedGeneration,
    );
    await serializeRefreshTokenMutation(async () => {
      if (
        authGenerationRef.current !== expectedGeneration ||
        activeAuthRealmRef.current !== expectedRealm ||
        userRef.current?.passportId !== expectedPassportId
      ) {
        throw authCodeError('AUTH_FLOW_SUPERSEDED');
      }
      await persistAccountDeletionReceipt(
        challenge.receiptToken,
        expectedRealm,
      );
    });
    return challenge;
  }, [
    getAccessToken,
    persistAccountDeletionReceipt,
    runProtectedAuthRequest,
    serializeRefreshTokenMutation,
  ]);

  const confirmAccountDeletion = useCallback(
    async (input: {
      challengeId: string;
      receiptToken: string;
      code: string;
    }): Promise<AccountDeletionStatus> => {
      const deletionGeneration = authGenerationRef.current;
      const deletedRealm = activeAuthRealmRef.current;
      const deletedPassportId = userRef.current?.passportId ?? '';
      if (!deletedPassportId) throw authCodeError('UNAUTHENTICATED');
      const token = await getAccessToken();
      if (!token) throw authCodeError('UNAUTHENTICATED');
      if (authGenerationRef.current !== deletionGeneration) {
        throw authCodeError('AUTH_FLOW_SUPERSEDED');
      }
      const did = deviceIdRef.current ?? (await ensureDeviceId());
      deviceIdRef.current = did;
      if (authGenerationRef.current !== deletionGeneration) {
        throw authCodeError('AUTH_FLOW_SUPERSEDED');
      }
      const client = authClientFor(did, deletedRealm);
      let status: AccountDeletionStatus;
      try {
        status = await runProtectedAuthRequest(
          () =>
            client.confirmAccountDeletion(token, {
              ...input,
              acknowledged: true,
            }),
          deletionGeneration,
        );
      } catch (cause) {
        const ambiguous =
          cause instanceof AuthApiError &&
          ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'INVALID_RESPONSE'].includes(
            cause.code,
          );
        if (!ambiguous) throw cause;
        const recovered = await client
          .getAccountDeletionStatus(input.receiptToken)
          .catch(() => null);
        if (!recovered || recovered.status === 'cancelled') throw cause;
        status = recovered;
      }
      await serializeRefreshTokenMutation(async () => {
        const deletedOwnerIsCurrent =
          activeAuthRealmRef.current === deletedRealm &&
          userRef.current?.passportId === deletedPassportId;
        if (deletedOwnerIsCurrent) {
          try {
            await removeMobilePassport(deletedRealm, deletedPassportId);
          } finally {
            await deleteSecureItem(AUTH_SESSION_KEY).catch(() => undefined);
            await clearLocalSession({ persistedAuthAlreadyCleared: true });
          }
          return;
        }
        await removeMobilePassport(deletedRealm, deletedPassportId);
      });
      refreshSavedAccountsSnapshotBestEffort();
      return status;
    },
    [
      clearLocalSession,
      getAccessToken,
      refreshSavedAccountsSnapshotBestEffort,
      runProtectedAuthRequest,
      serializeRefreshTokenMutation,
    ],
  );

  const getAccountDeletionStatus = useCallback(async () => {
    const receiptToken = accountDeletionReceipt;
    const realm = accountDeletionReceiptRealmRef.current;
    if (!receiptToken || !realm) return null;
    const did = deviceIdRef.current ?? (await ensureDeviceId());
    deviceIdRef.current = did;
    await loadMobileEndpointsForRealm(realm);
    return authClientFor(did, realm).getAccountDeletionStatus(receiptToken);
  }, [accountDeletionReceipt]);

  const clearAccountDeletionReceipt = useCallback(
    () => persistAccountDeletionReceipt(null),
    [persistAccountDeletionReceipt],
  );

  const apiFetch = useCallback(
    async <T,>(
      path: string,
      opts: Omit<ApiFetchOptions, 'token'>,
    ): Promise<T> => {
      opts.assertCurrent?.();
      const readLegacy = async (): Promise<T> => {
        if (isSelfHostedRelayBaseUrl(opts.baseUrl)) {
          return apiFetchRaw<T>(path, { ...opts, token: null });
        }
        const token = await getAccessToken();
        nativeGuard();
        if (!token) throw new Error('UNAUTHENTICATED');
        try {
          return await apiFetchRaw<T>(path, { ...opts, token });
        } catch (error) {
          nativeGuard();
          if (!(error instanceof ApiError) || error.status !== 401) throw error;
          if (error.code === 'ACCOUNT_UNAVAILABLE') {
            if (userRef.current && !nativeOwner.switching) {
              await terminateSession('ACCOUNT_UNAVAILABLE');
            }
            throw error;
          }
          if (!isRefreshableUnauthorizedCode(error.code)) throw error;

          const fresh = await forceRefreshAccessToken({ failedToken: token });
          nativeGuard();
          if (!fresh) throw error;
          try {
            const result = await apiFetchRaw<T>(path, { ...opts, token: fresh });
            if (forceRefreshThrottleRef.current?.token === fresh) {
              forceRefreshThrottleRef.current = null;
            }
            return result;
          } catch (retryError) {
            nativeGuard();
            if (
              retryError instanceof ApiError &&
              retryError.status === 401 &&
              retryError.code === 'ACCOUNT_UNAVAILABLE'
            ) {
              if (userRef.current && !nativeOwner.switching) {
                await terminateSession('ACCOUNT_UNAVAILABLE');
              }
            }
            throw retryError;
          }
        }
      };
      const nativeOwner = getMobileAuthOwner(), nativeRoute = getSelfHostedRelayRouteGeneration(), nativeDevice = deviceIdRef.current;
      const nativeGuard = () => {
        opts.assertCurrent?.();
        if (!isMobileAuthOwnerCurrent(nativeOwner) || getSelfHostedRelayRouteGeneration() !== nativeRoute || deviceIdRef.current !== nativeDevice) {
          throw new Error('AGENT_NET_OWNER_CHANGED');
        }
      };
      if (path.startsWith('/api/device-link/media') && nativeDevice
        && typeof (opts.body as { key?: unknown })?.key === 'string'
        && isAgentNetMediaReference((opts.body as { key: string }).key)) {
        const { mobileAgentNetMediaRequest } = await import('@/device-link/agentNetMediaApi');
        nativeGuard();
        const result = await mobileAgentNetMediaRequest<T>(path, { ...opts, assertCurrent: nativeGuard }, { deviceId: nativeDevice,
          deviceName: nativeDevice, getAccessToken });
        if (result.handled) return result.value;
      }
      if (/^\/api\/device-link\/devices(?:\/|$)/.test(path) && nativeDevice) {
        const { mobileAgentNetDeviceRequest } = await import('@/device-link/agentNetDeviceApi');
        nativeGuard();
        const result = await mobileAgentNetDeviceRequest<T>(path, { ...opts, assertCurrent: nativeGuard }, { deviceId: nativeDevice,
          deviceName: nativeDevice, getAccessToken }, readLegacy);
        if (result.handled) return result.value;
      }
      return readLegacy();
    },
    [forceRefreshAccessToken, getAccessToken, terminateSession],
  );

  const recoveringSession = initialized && deferredSessionRecovery && user === null;
  const value = useMemo<AuthContextValue>(
    () => ({
      initialized: initialized && !recoveringSession,
      recoveringSession,
      isBusy,
      isAuthenticated: user !== null,
      user,
      deviceId,
      loginState,
      authError,
      accountDeletionReceipt,
      accountDeletionRestored,
      accountGeneration,
      savedAccounts,
      accountsLoading,
      accountsError,
      clearAuthError,
      consumeAccountDeletionRestored,
      dispatchLoginAction,
      captchaChallenge,
      resolveCaptchaChallenge,
      completeOAuthCallback,
      syncSavedAccounts,
      switchAccount,
      beginAddAccount,
      beginQrLogin,
      cancelAddAccount,
      logout,
      terminateSession,
      getAccountDeletionAvailability,
      requestAccountDeletionChallenge,
      confirmAccountDeletion,
      getAccountDeletionStatus,
      clearAccountDeletionReceipt,
      getAccessToken,
      refreshAccessToken,
      apiFetch,
    }),
    [
      apiFetch,
      accountGeneration,
      accountDeletionReceipt,
      accountDeletionRestored,
      accountsError,
      accountsLoading,
      authError,
      captchaChallenge,
      clearAccountDeletionReceipt,
      clearAuthError,
      beginAddAccount,
      beginQrLogin,
      cancelAddAccount,
      completeOAuthCallback,
      confirmAccountDeletion,
      consumeAccountDeletionRestored,
      deviceId,
      dispatchLoginAction,
      getAccessToken,
      refreshAccessToken,
      getAccountDeletionAvailability,
      getAccountDeletionStatus,
      refresh,
      recoveringSession,
      initialized,
      isBusy,
      loginState,
      logout,
      requestAccountDeletionChallenge,
      resolveCaptchaChallenge,
      savedAccounts,
      switchAccount,
      syncSavedAccounts,
      terminateSession,
      user,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      <AskCardAuthContext.Provider value={value as AskCardAuth}>{children}</AskCardAuthContext.Provider>
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}

const QR_LOGIN_POLL_INTERVAL_MS = 2_000;
const QR_LOGIN_TTL_FALLBACK_MS = 2 * 60_000;

function phoneDeviceLabel(): string {
  if (Platform.OS === 'ios') return Platform.isPad ? 'iPad' : 'iPhone';
  if (Platform.OS === 'android') return 'Android';
  return Platform.OS;
}

function authClientFor(
  deviceId: string,
  region: AuthRegion = BUILD_AUTH_REGION,
): CindyAuthClient {
  const scenarioFetch = resolveLoginScenarioFetch({
    devModeActive: __DEV__,
    scenario: process.env.EXPO_PUBLIC_LOGIN_SCENARIO,
    region,
  });
  return new CindyAuthClient({
    baseUrl: getMobileEndpointForRealm(region, 'authApiBaseUrl'),
    region,
    deviceId,
    clientType: 'mobile',
    locale: getAuthLocale(),
    capabilities: [SIGNUP_CONFIRMATION_CAPABILITY],
    fetch: scenarioFetch ?? (async (input, init) => fetch(input, init)),
    onRequestError: (path, status, error) => {
      mobileDebugLog('warn', 'auth', 'request failed', { path, region, status }, error);
    },
  });
}

function awaitAuthStartupGate<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, timeoutMs);
    operation.then(
      (value) => {
        if (timedOut) return;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (timedOut) return;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isRejectedRefresh(error: unknown): error is AuthApiError {
  return error instanceof AuthApiError &&
    (error.statusCode === 401 || error.statusCode === 403) &&
    [
      'INVALID_REFRESH_TOKEN', 'REFRESH_TOKEN_EXPIRED', 'DEVICE_MISMATCH',
      'ACCOUNT_NOT_FOUND', 'ACCOUNT_DISABLED', 'ACCOUNT_UNAVAILABLE', 'MEMBERSHIP_DISABLED',
    ].includes(error.code);
}

function isDefinitivePassportSessionError(error: unknown): boolean {
  return isRejectedRefresh(error) && error.code !== 'MEMBERSHIP_DISABLED';
}

function isAccountUnavailableAuthError(error: unknown): boolean {
  return (
    error instanceof AuthApiError &&
    error.statusCode === 401 &&
    error.code === 'ACCOUNT_UNAVAILABLE'
  );
}

function isRefreshableUnauthorizedCode(code: string): boolean {
  return (
    code === 'TOKEN_EXPIRED' ||
    code === 'INVALID_TOKEN' ||
    code === 'UNAUTHORIZED' ||
    code === 'HTTP_401'
  );
}

function authErrorCode(error: unknown): string {
  if (error instanceof AuthApiError) return error.code;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (
        [
          'ERR_REQUEST_CANCELED',
          'ERR_WECHAT_CANCELLED',
          'SIGN_IN_CANCELLED',
        ].includes(code)
      ) {
        return 'USER_CANCELLED';
      }
      return code;
    }
  }
  if (error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message))
    return error.message;
  return 'AUTH_REQUEST_FAILED';
}

function authCodeError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

async function readPersistedAuthSessionStrict(): Promise<AuthSessionRecord | null> {
  return parseAuthSessionRecord(await getSecureItem(AUTH_SESSION_KEY));
}

async function writePersistedAuthSession(
  refreshToken: string,
  realm: AuthRegion,
): Promise<void> {
  await setSecureItem(
    AUTH_SESSION_KEY,
    serializeAuthSessionRecord(realm, refreshToken),
    LOGIN_CREDENTIAL_STORAGE,
  );
}

async function restorePersistedAuthSessionRaw(raw: string | null): Promise<void> {
  if (raw === null) {
    await deleteSecureItem(AUTH_SESSION_KEY);
  } else {
    await setSecureItem(AUTH_SESSION_KEY, raw, LOGIN_CREDENTIAL_STORAGE);
  }
}

function parseCachedMobileUser(value: unknown): MobileUser | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const parsed = value as Partial<MobileUser>;
  if (
    typeof parsed.id !== 'string' ||
    typeof parsed.name !== 'string' ||
    (parsed.membershipKind !== 'personal' && parsed.membershipKind !== 'org')
  )
    return null;
  return {
    ...(parsed as MobileUser),
    orgLogoUrl:
      typeof parsed.orgLogoUrl === 'string' ? parsed.orgLogoUrl : null,
  };
}

async function readCachedUserProfile(): Promise<CachedUserProfile | null> {
  try {
    const raw = await getSecureItem(USER_PROFILE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Partial<CachedUserProfileRecord>;
      if (record.version === 1 && typeof record.accountKey === 'string') {
        const user = parseCachedMobileUser(record.user);
        return user ? { accountKey: record.accountKey, user } : null;
      }
    }
    const legacyUser = parseCachedMobileUser(parsed);
    return legacyUser ? { accountKey: null, user: legacyUser } : null;
  } catch {
    return null;
  }
}

async function writeCachedUserProfile(
  user: MobileUser | null,
  accountKey: string | null,
): Promise<void> {
  try {
    if (user && accountKey) {
      const record: CachedUserProfileRecord = { version: 1, accountKey, user };
      await setSecureItem(USER_PROFILE_KEY, JSON.stringify(record));
    } else {
      await deleteSecureItem(USER_PROFILE_KEY);
    }
  } catch {
  }
}

async function readPendingOAuth(expectedState?: string): Promise<PendingOAuth> {
  const raw = await getSecureItem(PENDING_OAUTH_KEY);
  if (!raw) throw authCodeError('INVALID_AUTH_CODE');
  let parsed: Partial<PendingOAuth>;
  try {
    parsed = JSON.parse(raw) as Partial<PendingOAuth>;
  } catch {
    throw authCodeError('INVALID_AUTH_CODE');
  }
  if (
    !parsed ||
    typeof parsed.codeVerifier !== 'string' ||
    typeof parsed.deviceId !== 'string' ||
    typeof parsed.state !== 'string' ||
    typeof parsed.createdAt !== 'number' ||
    typeof parsed.label !== 'string' ||
    (parsed.realm !== 'cn' && parsed.realm !== 'global')
  )
    throw authCodeError('INVALID_AUTH_CODE');
  if (expectedState !== undefined && parsed.state !== expectedState) {
    throw authCodeError('STATE_MISMATCH');
  }
  if (Date.now() - parsed.createdAt > PENDING_OAUTH_MAX_AGE_MS) {
    throw Object.assign(authCodeError('INVALID_AUTH_CODE'), { expiredPendingOAuth: true });
  }
  return parsed as PendingOAuth;
}
