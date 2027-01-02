import type { ScrollViewInstance, ViewInstance } from 'react-native';
import { SystemNavigationBack, useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { resolveLoginGroupPlacement } from '@/auth/loginGroupPlacement';
import { Stack, useIsFocused, useRouter } from 'expo-router';
import { X } from 'lucide-react-native';
import { HomeHeaderGlassButton } from '@/session/HomeHeaderGlassButton';
import { hasNativeLoginButtons, LoginNativeButton } from '@/components/LoginNativeButton';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Animated, Easing, Keyboard, Linking, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { AccountDeletionStatus, SocialProvider, VerificationKind } from '@cindy/auth-client';

import { useAuth } from '@/auth/AuthContext';
import { LoginCaptchaWebView } from '@/auth/LoginCaptchaWebView';
import { useLoginFirstLaunchLight } from '@/auth/loginFirstLaunchGate';
import {
  getSsoOrgHistorySnapshot,
  hydrateSsoOrgHistory,
} from '@/auth/ssoOrgHistory';
import { resolveStartupSplashHandoff } from '@/auth/startupSplashContinuity';
import {
  CN_PHONE_PREFIX,
  isCompleteCnPhone,
  sanitizeCnPhoneInput,
  toCnE164,
} from '@/auth/cnPhone';
import { AuthApiError, isValidEmail } from '@cindy/auth-client';
import { authErrorText, getAuthLocale, loginText } from '@/auth/loginMessages';
import { isQrScanSupported } from '@/auth/qrScanSupport';
import { takePendingQrLoginIntent, usePendingQrLoginIntent } from '@/auth/qrLoginIntent';
import { canResumePendingConsent, makeConsentStamp, type ConsentStamp } from '@/auth/consentGate';
import { acceptPrivacyConsent } from '@/analytics/analyticsConsentStore';
import { initMobileTapdb } from '@/analytics/mobileTapdb';
import { useMobileSocialProviderModes } from '@/auth/useMobileSocialProviderModes';
import { Text, TextInput } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import {
  LOGIN_HANDOFF_EASING,
  LOGIN_HANDOFF_TIMING,
  loginHandoffPanelDelayMs,
  type LoginHandoffPhase,
} from '@/auth/loginHandoff';
import { computeLoginKeyboardShift } from '@/auth/loginKeyboardAvoidance';
import { nextDeletionPollDelayMs } from '@/auth/accountDeletionPoll';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { useLoginHandoffOptional } from '@/auth/MobileLoginHandoffContext';
import {
  createResendDeadline,
  LOGIN_ACCOUNT_LIST,
  LOGIN_CONSENT_ROW,
  LOGIN_CONTROL,
  LOGIN_DELETION_BUBBLE,
  LOGIN_ERROR_TEXT,
  LOGIN_GROUP,
  LOGIN_LOADING_RING,
  LOGIN_METHOD_ROW,
  LOGIN_SSO_ORG_HISTORY,
  LOGIN_SSO_ORG_HINT_TOP,
  LOGIN_SUBTITLE,
  LOGIN_TITLE,
  resolveDeletionBubbleFrame,
  resolveDeletionBubbleLinkHitSlop,
  resolveLoginAccountListLayout,
  type LoginDeletionBubbleFrame,
  type LoginSurfaceMode,
} from '@/auth/loginSkinLayout';
import { LEGAL_LINKS } from '@/config/legalLinks';
import { useLoginKeyboardRect } from '@/session/useMobileKeyboardState';
import {
  LoginBackButton,
  LoginConsentDialog,
  LoginConsentRow,
  LoginErrorText,
  LoginInlinePrompt,
  LoginLoadingRing,
  LoginMethodRow,
  LoginPanel,
  LoginPrimaryButton,
  LoginResendCountdown,
  LoginSkinInput,
  LoginSkinPhoneInput,
  LoginSocialButton,
  LoginSocialGlyph,
  LoginSocialRow,
  LoginSsoOrgHistoryList,
  LoginTextAction,
  LoginTextLinkSlot,
  LoginTitleBlock,
  AppleLogoGlyph,
} from '@/components/LoginSkinControls';
import {
  MobileLoginHandoffStage,
  useLoginSurface,
} from '@/components/MobileLoginHandoffStage';
import { AUTH_REGION, BUILD_AUTH_REGION, getMobileConfigIssues } from '@/config/env';
import { resolveIdentifierMethod } from '@/auth/loginIdentifierMethod';
import { AccountSwitcherSheet } from '@/session/AccountSwitcherSheet';
import {
  remoteSessionStore,
  useRemoteSessionStoreVersion,
} from '@/session/remoteSessionStore';
import { fontWeight, iconSize, iconStroke, lineHeight, loginPalettes, loginSizes, radius, spacing, typeScale } from '@/theme/tokens';

export interface LoginScreenProps {
  additionalAccount?: boolean;
  closeOnQrCancel?: boolean;
  onClose?: () => void;
}

const NO_SOCIAL_PROVIDERS: readonly SocialProvider[] = [];

function socialProviderName(channel: string): string {
  if (channel === 'apple') return 'Apple';
  if (channel === 'google') return 'Google';
  if (channel === 'wechat') return loginText('providerWechat');
  return channel;
}

export function LoginScreen({
  additionalAccount = false,
  closeOnQrCancel = false,
  onClose,
}: LoginScreenProps = {}) {
  const { t } = useTranslation();
  const auth = useAuth();
  const router = useRouter();
  const remoteSessionStoreVersion = useRemoteSessionStoreVersion();
  const hasRunningTasks = useMemo(
    () =>
      remoteSessionStore
        .getSessions()
        .some((session) => remoteSessionStore.isSessionRunning(session.id)),
    [remoteSessionStoreVersion],
  );
  const stage = useLoginSurface();
  const loginWindow = useAdaptiveWindow();
  const systemBack = useSystemNavigationBack() && !additionalAccount;
  const insets = useSafeAreaInsets();
  const { colors, mode: systemTheme } = useTheme();
  const firstLaunchGate = useLoginFirstLaunchLight();
  const stageTheme =
    resolveStartupSplashHandoff(firstLaunchGate, systemTheme).targetTheme ??
    systemTheme;
  const handoff = useLoginHandoffOptional();
  const handoffDispatch = handoff?.dispatch;
  useEffect(() => {
    handoffDispatch?.({ type: 'panel-mounted' });
  }, [handoffDispatch]);
  const handoffPhase: LoginHandoffPhase = handoff?.state.phase ?? 'done';
  const initializedLoginRef = useRef(false);
  const identifierKind: VerificationKind = useMemo(
    () =>
      auth.loginState?.step === 'identifier'
        ? resolveIdentifierMethod(AUTH_REGION, auth.loginState.providers)
        : AUTH_REGION === 'global'
          ? 'email'
          : 'phone',
    [auth.loginState],
  );
  const [identifier, setIdentifier] = useState('');
  const [identifierFormatError, setIdentifierFormatError] =
    useState<VerificationKind | null>(null);
  const [ssoOrgMode, setSsoOrgMode] = useState(false);
  const [ssoOrg, setSsoOrg] = useState('');
  const [ssoOrgHistory, setSsoOrgHistory] = useState(() =>
    getSsoOrgHistorySnapshot(),
  );
  const [ssoOrgHistoryOpen, setSsoOrgHistoryOpen] = useState(false);
  const ssoOrgEditedRef = useRef(false);
  const ssoOrgHistoryBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const realmConfirmation =
    auth.loginState?.step === 'realm-confirmation'
      ? auth.loginState
      : null;
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [manualConsentDialogOpen, setConsentDialogOpen] = useState(false);
  const pendingQrLogin = usePendingQrLoginIntent();
  const focused = useIsFocused();
  const qrConsentId = !manualConsentDialogOpen && focused && !additionalAccount &&
    auth.initialized && !auth.recoveringSession && !auth.isAuthenticated && !auth.isBusy &&
    !realmConfirmation && !auth.captchaChallenge && pendingQrLogin?.payload
    ? pendingQrLogin.id
    : undefined;
  const consentDialogOpen = manualConsentDialogOpen || qrConsentId !== undefined;
  const pendingConsentAction = useRef<{
    action: () => void;
    stamp: ConsentStamp;
  } | null>(null);
  const persistPrivacyConsent = () => {
    void acceptPrivacyConsent()
      .then(() => initMobileTapdb())
      .catch(() => undefined);
  };

  const requireConsent = (action: () => void) => {
    if (consentAccepted) {
      persistPrivacyConsent();
      action();
      return;
    }
    Keyboard.dismiss();
    pendingConsentAction.current = {
      action,
      stamp: makeConsentStamp(
        auth.loginState?.step,
        auth.isBusy,
        auth.isAuthenticated && !additionalAccount,
      ),
    };
    setConsentDialogOpen(true);
  };
  const agreeConsent = () => {
    setConsentAccepted(true);
    setConsentDialogOpen(false);
    persistPrivacyConsent();
    const pending = pendingConsentAction.current;
    pendingConsentAction.current = null;
    if (!pending) return;
    const current = makeConsentStamp(
      auth.loginState?.step,
      auth.isBusy,
      auth.isAuthenticated && !additionalAccount,
    );
    if (canResumePendingConsent(pending.stamp, current)) pending.action();
  };
  const dismissConsent = () => {
    pendingConsentAction.current = null;
    setConsentDialogOpen(false);
  };
  const agreeQrConsent = () => {
    if (qrConsentId === undefined) return;
    const intent = takePendingQrLoginIntent(qrConsentId);
    if (!intent?.payload) return;
    agreeConsent();
    void auth.beginQrLogin(intent.payload);
  };
  const dismissQrConsent = () => {
    if (qrConsentId !== undefined) takePendingQrLoginIntent(qrConsentId);
  };
  useEffect(() => {
    if (!manualConsentDialogOpen) return;
    const pending = pendingConsentAction.current;
    const current = makeConsentStamp(
      auth.loginState?.step,
      auth.isBusy,
      auth.isAuthenticated && !additionalAccount,
    );
    if (
      (auth.isAuthenticated && !additionalAccount) ||
      (pending && current.step !== pending.stamp.step)
    ) {
      pendingConsentAction.current = null;
      setConsentDialogOpen(false);
    }
  }, [
    additionalAccount,
    manualConsentDialogOpen,
    auth.isAuthenticated,
    auth.isBusy,
    auth.loginState?.step,
  ]);
  const openLegalLink = (kind: 'terms' | 'privacy') => {
    void Linking.openURL(
      kind === 'terms' ? LEGAL_LINKS.termsOfService : LEGAL_LINKS.privacyPolicy,
    ).catch(() => undefined);
  };
  const [verificationCode, setVerificationCode] = useState('');
  const [ssoVerificationCode, setSsoVerificationCode] = useState('');
  const [bindingContact, setBindingContact] = useState('');
  const [bindingCode, setBindingCode] = useState('');
  const [resendDeadline, setResendDeadline] = useState<number | null>(null);
  const [accountDeletionStatus, setAccountDeletionStatus] =
    useState<AccountDeletionStatus | null>(null);
  const [accountSwitcherVisible, setAccountSwitcherVisible] = useState(false);
  const accountSelectionScrollRef = useRef<ScrollViewInstance>(null);
  const styles = useThemedStyles(makeStyles);
  const configIssues = getMobileConfigIssues();
  const disabled = auth.isBusy || !auth.initialized || configIssues.length > 0;
  const accountSelectionCount =
    auth.loginState?.step === 'account-selection'
      ? auth.loginState.accounts.length
      : 0;

  useEffect(() => {
    if (accountSelectionCount <= LOGIN_ACCOUNT_LIST.visibleRowCount) return;
    const frame = requestAnimationFrame(() => {
      accountSelectionScrollRef.current?.flashScrollIndicators();
    });
    return () => cancelAnimationFrame(frame);
  }, [accountSelectionCount]);
  const advertisedSocialProviders =
    auth.loginState?.step === 'identifier'
      ? auth.loginState.providers.social
      : NO_SOCIAL_PROVIDERS;
  const socialProviderModes = useMobileSocialProviderModes({
    providers: advertisedSocialProviders,
    region: BUILD_AUTH_REGION,
  });

  useEffect(() => {
    let cancelled = false;
    void hydrateSsoOrgHistory().then((entries) => {
      if (!cancelled) setSsoOrgHistory(entries);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!ssoOrgMode || ssoOrgEditedRef.current || ssoOrgHistory.length === 0)
      return;
    setSsoOrg((current) => current || ssoOrgHistory[0] || '');
  }, [ssoOrgHistory, ssoOrgMode]);

  useEffect(
    () => () => {
      if (ssoOrgHistoryBlurTimerRef.current) {
        clearTimeout(ssoOrgHistoryBlurTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (
      !auth.initialized ||
      (!additionalAccount && auth.isAuthenticated) ||
      initializedLoginRef.current
    ) return;
    initializedLoginRef.current = true;
    void auth.dispatchLoginAction({ type: 'initialize' });
  }, [additionalAccount, auth]);

  useEffect(() => {
    if (additionalAccount || !auth.initialized || auth.isAuthenticated) return;
    void auth.syncSavedAccounts().catch(() => undefined);
  }, [additionalAccount, auth.initialized, auth.isAuthenticated, auth.syncSavedAccounts]);

  useEffect(() => {
    if (auth.loginState?.step !== 'identifier') return;
    setSsoOrgMode(false);
    setVerificationCode('');
    setSsoVerificationCode('');
    setBindingContact('');
    setBindingCode('');
    setIdentifierFormatError(null);
  }, [auth.loginState]);

  const verificationIdentity =
    auth.loginState?.step === 'verification-code'
      ? `${auth.loginState.kind}:${auth.loginState.identifier}`
      : null;
  useEffect(() => {
    setResendDeadline(
      verificationIdentity == null ? null : createResendDeadline(Date.now()),
    );
  }, [verificationIdentity]);

  useEffect(() => {
    if (
      !auth.initialized ||
      auth.isAuthenticated ||
      !auth.accountDeletionReceipt ||
      additionalAccount
    ) {
      setAccountDeletionStatus(null);
      return;
    }
    let cancelled = false;
    let polling = true;
    let pollCount = 0;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopPolling = () => {
      polling = false;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const scheduleNextPoll = () => {
      if (!polling || timer || getEffectiveAppState() === 'background') return;
      timer = setTimeout(() => {
        timer = undefined;
        void refreshStatus();
      }, nextDeletionPollDelayMs(pollCount));
    };
    const refreshStatus = async () => {
      if (!polling || inFlight || getEffectiveAppState() === 'background') return;
      pollCount += 1;
      inFlight = true;
      try {
        const status = await auth.getAccountDeletionStatus();
        if (cancelled || !status) return;
        if (status.status === 'cancelled') {
          stopPolling();
          await auth.clearAccountDeletionReceipt().catch(() => undefined);
          if (!cancelled) setAccountDeletionStatus(null);
          return;
        }
        setAccountDeletionStatus(status);
        if (status.status === 'completed') stopPolling();
      } catch (cause) {
        if (
          cause instanceof AuthApiError &&
          cause.code === 'ACCOUNT_DELETION_RECEIPT_INVALID'
        ) {
          stopPolling();
          await auth.clearAccountDeletionReceipt().catch(() => undefined);
        } else if (
          cause instanceof AuthApiError &&
          cause.code === 'INVALID_RESPONSE'
        ) {
          stopPolling();
          if (!cancelled) setAccountDeletionStatus(null);
        }
      } finally {
        inFlight = false;
        scheduleNextPoll();
      }
    };
    const subscription = subscribeAppForegroundState((state) => {
      if (cancelled) return;
      if (state === 'background') {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        return;
      }
      if (state === 'active' && !timer) void refreshStatus();
    });
    void refreshStatus();
    return () => {
      cancelled = true;
      subscription.remove();
      stopPolling();
    };
  }, [
    auth.accountDeletionReceipt,
    auth.clearAccountDeletionReceipt,
    auth.getAccountDeletionStatus,
    auth.initialized,
    auth.isAuthenticated,
    additionalAccount,
  ]);

  const reset = () => {
    auth.clearAuthError();
    setIdentifierFormatError(null);
    void auth.dispatchLoginAction({ type: 'reset' });
  };
  const cancelQr = closeOnQrCancel && onClose ? onClose : reset;

  const step = auth.loginState?.step;
  const backAction =
    step === 'identifier'
      ? ssoOrgMode
        ? () => {
            auth.clearAuthError();
            setSsoOrgHistoryOpen(false);
            setSsoOrgMode(false);
          }
        : null
      : step === 'qr-region-switch'
        ? cancelQr
        : step && step !== 'browser-redirect' && step !== 'completed'
          ? reset
          : null;

  const error = authErrorText(auth.authError);
  const errorNode = error ? (
    <LoginErrorText testID="login.error">{error}</LoginErrorText>
  ) : null;
  const accountRecoveryNode =
    !additionalAccount && auth.savedAccounts.length > 0 ? (
      <LoginTextAction
        disabled={auth.isBusy}
        label={t('devices.list.accounts.title')}
        onPress={() => setAccountSwitcherVisible(true)}
        testID="login.accountSwitcher"
      />
    ) : null;
  const backNode = backAction && !systemBack ? (
    <LoginBackButton
      disabled={auth.isBusy}
      label={loginText('back')}
      onPress={backAction}
      testID="login.backButton"
    />
  ) : null;

  const renderIdentifier = () => {
    const state = auth.loginState;
    if (state?.step !== 'identifier') return null;
    const providers = state.providers;
    const socialProviders = providers.social.filter((provider) =>
      socialProviderModes.has(provider),
    );
    const nonAppleProviders = socialProviders.filter(
      (provider): provider is Exclude<SocialProvider, 'apple'> =>
        provider !== 'apple',
    );
    if (ssoOrgMode) {
      const submitSsoOrg = () => {
        const value = ssoOrg.trim();
        if (!value) return;
        setSsoOrgHistoryOpen(false);
        void auth
          .dispatchLoginAction({
            type: 'discover-sso-org',
            org: value,
          })
          .finally(() => {
            setSsoOrgHistory(getSsoOrgHistorySnapshot());
          });
      };
      const openSsoOrgHistory = () => {
        if (ssoOrgHistoryBlurTimerRef.current) {
          clearTimeout(ssoOrgHistoryBlurTimerRef.current);
          ssoOrgHistoryBlurTimerRef.current = null;
        }
        if (ssoOrgHistory.length > 1) setSsoOrgHistoryOpen(true);
      };
      const closeSsoOrgHistorySoon = () => {
        if (ssoOrgHistoryBlurTimerRef.current) {
          clearTimeout(ssoOrgHistoryBlurTimerRef.current);
        }
        ssoOrgHistoryBlurTimerRef.current = setTimeout(() => {
          ssoOrgHistoryBlurTimerRef.current = null;
          setSsoOrgHistoryOpen(false);
        }, 120);
      };
      const selectSsoOrgHistory = (entry: string) => {
        if (ssoOrgHistoryBlurTimerRef.current) {
          clearTimeout(ssoOrgHistoryBlurTimerRef.current);
          ssoOrgHistoryBlurTimerRef.current = null;
        }
        ssoOrgEditedRef.current = true;
        setSsoOrg(entry);
        setSsoOrgHistoryOpen(false);
        auth.clearAuthError();
        Keyboard.dismiss();
      };
      return (
        <>
          <LoginPanel testID="login.panel.ssoOrg">
            {backNode}
            <LoginTitleBlock
              title={loginText('ssoOrgTitle')}
              subtitle={loginText('ssoOrgSubtitle')}
            />
            <LoginSkinInput
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect={false}
              accessibilityRole="combobox"
              accessibilityState={{ expanded: ssoOrgHistoryOpen }}
              editable={!disabled}
              error={!!error}
              maxLength={253}
              onBlur={closeSsoOrgHistorySoon}
              onChangeText={(value) => {
                ssoOrgEditedRef.current = true;
                setSsoOrg(value);
              }}
              onFocus={openSsoOrgHistory}
              onSubmitEditing={submitSsoOrg}
              placeholder={loginText('ssoOrgPlaceholder')}
              returnKeyType="go"
              testID="login.ssoOrgInput"
              value={ssoOrg}
            />
            <LoginTextLinkSlot
              align="top"
              tone="secondary"
              top={LOGIN_SSO_ORG_HINT_TOP}
            >
              {loginText('ssoOrgHint')}
            </LoginTextLinkSlot>
            <LoginPrimaryButton
              busy={auth.isBusy}
              disabled={disabled || !ssoOrg.trim()}
              label={loginText('continue')}
              onPress={submitSsoOrg}
              testID="login.ssoOrgContinueButton"
            />
            {errorNode}
          </LoginPanel>
          {ssoOrgHistoryOpen && ssoOrgHistory.length > 1 ? (
            <LoginSsoOrgHistoryList
              entries={ssoOrgHistory}
              onSelect={selectSsoOrgHistory}
              value={ssoOrg}
            />
          ) : null}
        </>
      );
    }
    const submit = () => {
      if (identifierKind === 'email') {
        const value = identifier.trim();
        if (!value) return;
        if (!isValidEmail(value)) {
          auth.clearAuthError();
          setIdentifierFormatError('email');
          return;
        }
        setIdentifierFormatError(null);
        requireConsent(() =>
          void auth.dispatchLoginAction({ type: 'discover', email: value }),
        );
      } else {
        if (!isCompleteCnPhone(identifier)) {
          auth.clearAuthError();
          setIdentifierFormatError('phone');
          return;
        }
        setIdentifierFormatError(null);
        requireConsent(() =>
          void auth.dispatchLoginAction({
            type: 'request-code',
            kind: 'phone',
            identifier: toCnE164(identifier),
          }),
        );
      }
    };
    const formatErrorText = identifierFormatError
      ? loginText(identifierFormatError === 'email' ? 'invalidEmail' : 'invalidPhone')
      : null;
    const qrScanEntry = isQrScanSupported();
    const identifierHasError = !!error || identifierFormatError != null;
    const identifierErrorNode = formatErrorText ? (
      <LoginErrorText testID="login.error">{formatErrorText}</LoginErrorText>
    ) : (
      errorNode
    );
    return (
      <>
        <LoginPanel testID="login.panel.identifier">
          <LoginTitleBlock
            title={loginText('title')}
            titleTestID="login.title"
          />
          {identifierKind === 'phone' ? (
            <LoginSkinPhoneInput
              autoComplete="tel"
              editable={!disabled}
              error={identifierHasError}
              keyboardType="phone-pad"
              onChangeText={(text) => {
                if (identifierFormatError) setIdentifierFormatError(null);
                setIdentifier(sanitizeCnPhoneInput(text));
              }}
              onSubmitEditing={submit}
              placeholder={loginText('phonePlaceholder')}
              prefix={CN_PHONE_PREFIX}
              returnKeyType="go"
              testID="login.identifierInput"
              value={identifier}
            />
          ) : (
            <LoginSkinInput
              autoCapitalize="none"
              autoComplete="email"
              autoCorrect={false}
              editable={!disabled}
              error={identifierHasError}
              keyboardType="email-address"
              onChangeText={(text) => {
                if (identifierFormatError) setIdentifierFormatError(null);
                setIdentifier(text);
              }}
              onSubmitEditing={submit}
              placeholder={loginText('emailPlaceholder')}
              returnKeyType="go"
              testID="login.identifierInput"
              value={identifier}
            />
          )}
          <LoginPrimaryButton
            busy={auth.isBusy}
            disabled={
              disabled ||
              (identifierKind === 'phone'
                ? !isCompleteCnPhone(identifier)
                : !identifier.trim())
            }
            label={loginText('continue')}
            onPress={submit}
            testID="login.continueButton"
          />
          {accountRecoveryNode}
          {identifierErrorNode}
          {qrScanEntry && !identifierHasError ? (
            <LoginInlinePrompt
              actionLabel={loginText('signupScan')}
              disabled={disabled}
              onPress={() => {
                if (disabled) return;
                requireConsent(() => {
                  auth.clearAuthError();
                  router.push('/qr-scan');
                });
              }}
              template={loginText('scanPrompt')}
              testID="login.scanPrompt"
            />
          ) : null}
        </LoginPanel>
        <LoginSocialRow
          count={
            (socialProviders.includes('apple') ? 1 : 0) +
            nonAppleProviders.length +
            1
          }
        >
          {socialProviders.includes('apple') ? (
            <LoginSocialButton
              key="apple"
              label={loginText('apple')}
              busy={auth.isBusy}
              variant="apple"
              onPress={() => {
                if (disabled) return;
                requireConsent(() => {
                  const mode = socialProviderModes.get('apple');
                  if (mode === 'browser') {
                    void auth.dispatchLoginAction({
                      type: 'start-social-browser',
                      provider: 'apple',
                      label: loginText('apple'),
                    });
                    return;
                  }
                  void auth.dispatchLoginAction({
                    type: 'native-social',
                    provider: 'apple',
                  });
                });
              }}
              testID="login.appleButton"
            >
              <AppleLogoGlyph />
            </LoginSocialButton>
          ) : null}
          {nonAppleProviders.map((provider) => (
            <LoginSocialButton
              key={provider}
              label={socialLabel(provider)}
              busy={auth.isBusy}
              onPress={() => {
                if (disabled) return;
                requireConsent(() =>
                  void auth.dispatchLoginAction({
                    type: 'native-social',
                    provider,
                  }),
                );
              }}
              {...{ testID: `login.${provider}Button` }}
            >
              <LoginSocialGlyph provider={provider} />
            </LoginSocialButton>
          ))}
          <LoginSocialButton
            label={loginText('ssoEntry')}
            busy={auth.isBusy}
            onPress={() => {
              if (disabled) return;
              auth.clearAuthError();
              const history = getSsoOrgHistorySnapshot();
              setSsoOrgHistory(history);
              if (!ssoOrgEditedRef.current && !ssoOrg.trim()) {
                setSsoOrg(history[0] ?? '');
              }
              setSsoOrgHistoryOpen(false);
              setSsoOrgMode(true);
            }}
            testID="login.ssoEntryButton"
          >
            <LoginSocialGlyph provider="sso" />
          </LoginSocialButton>
        </LoginSocialRow>
        <LoginConsentRow
          checked={consentAccepted}
          onToggle={() => setConsentAccepted((prev) => !prev)}
          statement={loginText('consentStatement')}
          onOpenTerms={() => openLegalLink('terms')}
          onOpenPrivacy={() => openLegalLink('privacy')}
        />
      </>
    );
  };

  const renderMethodChoice = () => {
    const state = auth.loginState;
    if (state?.step !== 'method-choice') return null;
    const ssoMethods = state.methods.filter((method) => method.type === 'sso');
    const emailAllowed =
      state.methods.some((method) => method.type === 'email_code') &&
      !ssoMethods.some((method) => method.ssoRequired);
    const orgName = ssoMethods[0]?.orgName;
    const firstRowTop = state.email
      ? LOGIN_METHOD_ROW.firstRowTopDefault
      : LOGIN_METHOD_ROW.firstRowTopSsoOrg;
    return (
      <LoginPanel testID="login.panel.methodChoice">
        {backNode}
        <LoginTitleBlock
          title={loginText('chooseMethod')}
          subtitle={
            orgName
              ? state.email
                ? loginText('orgDetected')
                    .replace('{org}', orgName)
                    .replace('{email}', state.email)
                :
                  loginText('ssoOrgDetected').replace('{org}', orgName)
              : state.email
          }
        />
        {ssoMethods.map((method, index) => (
          <LoginMethodRow
            disabled={disabled}
            key={method.connectionId}
            onPress={() =>
              void auth.dispatchLoginAction({
                type: 'start-sso',
                connectionId: method.connectionId,
                label: method.connectionName || method.orgName,
              })
            }
            testID={`login.sso.${method.connectionId}`}
            title={
              ssoMethods.length > 1
                ? `${loginText('enterpriseLogin')} · ${method.connectionName || method.orgName}`
                : loginText('enterpriseLogin')
            }
            top={firstRowTop + index * LOGIN_METHOD_ROW.rowStep}
          />
        ))}
        {emailAllowed ? (
          <LoginMethodRow
            disabled={disabled}
            icon="person"
            onPress={() =>
              requireConsent(() =>
                void auth.dispatchLoginAction({
                  type: 'request-code',
                  kind: 'email',
                  identifier: state.email,
                }),
              )
            }
            testID="login.emailCodeButton"
            title={loginText(
              ssoMethods.length > 0 ? 'personalLogin' : 'emailCode',
            )}
            top={firstRowTop + ssoMethods.length * LOGIN_METHOD_ROW.rowStep}
          />
        ) : null}
        {ssoMethods.some((method) => method.ssoRequired) ? (
          <LoginTextLinkSlot top={380}>{loginText('ssoRequired')}</LoginTextLinkSlot>
        ) : null}
        {errorNode}
      </LoginPanel>
    );
  };

  const renderVerification = () => {
    const state = auth.loginState;
    if (state?.step !== 'verification-code') return null;
    const verify = () => {
      if (verificationCode.length !== 6) return;
      void auth.dispatchLoginAction({
        type: 'verify-code',
        kind: state.kind,
        identifier: state.identifier,
        code: verificationCode,
      });
    };
    const resend = async () => {
      const ok = await auth.dispatchLoginAction({
        type: 'request-code',
        kind: state.kind,
        identifier: state.identifier,
      });
      if (ok) setResendDeadline(createResendDeadline(Date.now()));
    };
    return (
      <LoginPanel testID="login.panel.verification">
        {backNode}
        <LoginTitleBlock
          title={loginText('enterCode')}
          subtitle={`${loginText('codeSentTo')} ${state.identifier}`}
        />
        <CodeInput
          disabled={disabled}
          error={!!error}
          onChange={setVerificationCode}
          onSubmit={verify}
          value={verificationCode}
        />
        <LoginResendCountdown
          countdownTemplate={loginText('resendCountdown')}
          deadline={resendDeadline}
          disabled={disabled}
          onResend={() => void resend()}
          resendLabel={loginText('resendCode')}
          testID="login.resendButton"
        />
        <LoginPrimaryButton
          busy={auth.isBusy}
          disabled={disabled || verificationCode.length !== 6}
          label={loginText('continue')}
          onPress={verify}
          testID="login.verifyButton"
        />
        {errorNode}
      </LoginPanel>
    );
  };

  const renderAccountSelection = () => {
    const state = auth.loginState;
    if (state?.step !== 'account-selection') return null;
    const listLayout = resolveLoginAccountListLayout(
      state.accounts.length,
      errorNode != null,
    );
    const scrollable =
      state.accounts.length > LOGIN_ACCOUNT_LIST.visibleRowCount;
    return (
      <LoginPanel testID="login.panel.accountSelection">
        {backNode}
        <LoginTitleBlock
          title={loginText('chooseAccount')}
          subtitle={loginText('chooseAccountSubtitle')}
        />
        <ScrollView
          bounces={false}
          contentContainerStyle={{
            height: listLayout.contentHeight,
            width: loginSizes.panelWidth,
          }}
          contentInsetAdjustmentBehavior="never"
          fadingEdgeLength={
            scrollable ? LOGIN_ACCOUNT_LIST.fadingEdgeLength : 0
          }
          indicatorStyle={stageTheme === 'dark' ? 'white' : 'black'}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          overScrollMode="never"
          persistentScrollbar={scrollable}
          ref={accountSelectionScrollRef}
          scrollEnabled={scrollable}
          showsVerticalScrollIndicator={scrollable}
          style={{
            height: listLayout.viewportHeight,
            left: 0,
            overflow: 'hidden',
            position: 'absolute',
            top: LOGIN_ACCOUNT_LIST.viewportTop,
            width: loginSizes.panelWidth,
          }}
          testID="login.accountList"
        >
          {state.accounts.map((account, index) => (
            <LoginMethodRow
              accessibilityLabel={account.displayName}
              disabled={disabled}
              icon={account.kind === 'org' ? 'enterprise' : 'person'}
              key={account.id}
              onPress={() =>
                void auth.dispatchLoginAction({
                  type: 'select-account',
                  accountId: account.id,
                })
              }
              subtitle={
                account.orgName || account.email || loginText('personalAccount')
              }
              testID={`login.account.${account.id}`}
              title={account.displayName}
              top={index * LOGIN_METHOD_ROW.rowStep}
            />
          ))}
        </ScrollView>
        {errorNode}
      </LoginPanel>
    );
  };

  const renderSsoVerification = () => {
    const state = auth.loginState;
    if (state?.step !== 'sso-verification') return null;
    const verify = () => {
      if (ssoVerificationCode.length !== 6) return;
      void auth.dispatchLoginAction({
        type: 'verify-sso-verification',
        code: ssoVerificationCode,
      });
    };
    const resend = () => {
      void auth.dispatchLoginAction({ type: 'request-sso-verification-code' });
    };
    return (
      <LoginPanel testID="login.panel.sso-verification">
        {backNode}
        <LoginTitleBlock
          title={loginText('ssoVerificationTitle')}
          subtitle={loginText('ssoVerificationSubtitle').replace(
            '{target}',
            state.targetMasked,
          )}
        />
        {!state.codeRequested ? (
          <LoginPrimaryButton
            busy={auth.isBusy}
            disabled={disabled}
            label={loginText('sendCode')}
            onPress={() =>
              void auth.dispatchLoginAction({ type: 'request-sso-verification-code' })
            }
            testID="login.ssoVerificationSendButton"
          />
        ) : (
          <>
            <CodeInput
              disabled={disabled}
              error={!!error}
              onChange={setSsoVerificationCode}
              onSubmit={verify}
              value={ssoVerificationCode}
            />
            <LoginResendCountdown
              countdownTemplate={loginText('resendCountdown')}
              deadline={null}
              disabled={disabled}
              onResend={resend}
              resendLabel={loginText('resendCode')}
              testID="login.ssoVerificationResendButton"
            />
            <LoginPrimaryButton
              busy={auth.isBusy}
              disabled={disabled || ssoVerificationCode.length !== 6}
              label={loginText('signIn')}
              onPress={verify}
              testID="login.ssoVerificationVerifyButton"
            />
          </>
        )}
        {errorNode}
      </LoginPanel>
    );
  };

  const renderBinding = () => {
    const state = auth.loginState;
    if (state?.step !== 'binding') return null;
    const isEmail = state.bindType === 'email';
    const contact =
      state.contact ?? (isEmail ? bindingContact : toCnE164(bindingContact));
    const contactReady = isEmail
      ? Boolean(bindingContact.trim())
      : isCompleteCnPhone(bindingContact);
    const request = () => {
      if (!contactReady) return;
      void auth.dispatchLoginAction({
        type: 'request-binding-code',
        contact: isEmail ? bindingContact : toCnE164(bindingContact),
      });
    };
    const verify = () => {
      if (!contact || bindingCode.length !== 6) return;
      void auth.dispatchLoginAction({
        type: 'verify-binding',
        contact,
        code: bindingCode,
      });
    };
    return (
      <LoginPanel testID="login.panel.binding">
        {backNode}
        <LoginTitleBlock
          title={loginText(isEmail ? 'bindEmailTitle' : 'bindPhoneTitle')}
          subtitle={loginText(
            isEmail ? 'bindEmailSubtitle' : 'bindPhoneSubtitle',
          )}
        />
        {!state.codeRequested ? (
          <>
            {isEmail ? (
              <LoginSkinInput
                autoCapitalize="none"
                autoComplete="email"
                autoCorrect={false}
                editable={!disabled}
                error={!!error}
                keyboardType="email-address"
                onChangeText={setBindingContact}
                onSubmitEditing={request}
                placeholder={loginText('emailPlaceholder')}
                returnKeyType="go"
                testID="login.bindingContactInput"
                value={bindingContact}
              />
            ) : (
              <LoginSkinPhoneInput
                autoComplete="tel"
                editable={!disabled}
                error={!!error}
                keyboardType="phone-pad"
                onChangeText={(text) =>
                  setBindingContact(sanitizeCnPhoneInput(text))
                }
                onSubmitEditing={request}
                placeholder={loginText('phonePlaceholder')}
                prefix={CN_PHONE_PREFIX}
                returnKeyType="go"
                testID="login.bindingContactInput"
                value={bindingContact}
              />
            )}
            <LoginPrimaryButton
              busy={auth.isBusy}
              disabled={disabled || !contactReady}
              label={loginText('sendCode')}
              onPress={request}
              testID="login.bindingSendButton"
            />
          </>
        ) : (
          <>
            <LoginTextLinkSlot>{contact}</LoginTextLinkSlot>
            <CodeInput
              disabled={disabled}
              error={!!error}
              onChange={setBindingCode}
              onSubmit={verify}
              value={bindingCode}
            />
            <LoginPrimaryButton
              busy={auth.isBusy}
              disabled={disabled || bindingCode.length !== 6}
              label={loginText('signIn')}
              onPress={verify}
              testID="login.bindingVerifyButton"
            />
          </>
        )}
        {errorNode}
      </LoginPanel>
    );
  };

  const renderSignupConfirmation = () => {
    const state = auth.loginState;
    if (state?.step !== 'signup-confirmation') return null;
    const social = state.channel !== 'email' && state.channel !== 'phone';
    const provider = social ? socialProviderName(state.channel) : '';
    const subtitle = social
      ? loginText('signupSubtitleSocial').replace('{provider}', provider)
      : loginText('signupSubtitle').replace('{target}', state.targetMasked ?? '');
    const createDesc =
      state.channel === 'email'
        ? loginText('signupCreateDescEmail')
        : state.channel === 'phone'
          ? loginText('signupCreateDescPhone')
          : loginText('signupCreateDescSocial').replace('{provider}', provider);
    return (
      <LoginPanel testID="login.panel.signupConfirmation">
        {backNode}
        <LoginTitleBlock title={loginText('signupTitle')} subtitle={subtitle} />
        <LoginMethodRow
          disabled={disabled}
          icon="person-add"
          onPress={() => void auth.dispatchLoginAction({ type: 'confirm-signup' })}
          subtitle={createDesc}
          testID="login.signupCreate"
          title={loginText('signupCreate')}
          top={LOGIN_METHOD_ROW.firstRowTopDefault}
        />
        {isQrScanSupported() ? (
          <LoginMethodRow
            disabled={disabled}
            icon="scan"
            onPress={() => {
              auth.clearAuthError();
              router.push('/qr-scan');
            }}
            subtitle={loginText('signupScanDesc')}
            testID="login.signupScan"
            title={loginText('signupScan')}
            top={LOGIN_METHOD_ROW.firstRowTopDefault + LOGIN_METHOD_ROW.rowStep}
          />
        ) : null}
        {errorNode}
      </LoginPanel>
    );
  };

  const renderQrWaiting = () => {
    const state = auth.loginState;
    if (state?.step !== 'qr-waiting') return null;
    return (
      <LoginPanel testID="login.panel.qrWaiting">
        <LoginTitleBlock
          title={loginText('qrWaitingTitle')}
          subtitle={loginText('qrWaitingSubtitle')}
        />
        <LoginLoadingRing
          label={loginText('working')}
          y={LOGIN_LOADING_RING.yBrowser}
        />
        <LoginPrimaryButton
          label={loginText('cancel')}
          onPress={cancelQr}
          testID="login.qrWaitingCancel"
        />
        {errorNode}
      </LoginPanel>
    );
  };

  const renderQrRegionSwitch = () => {
    const state = auth.loginState;
    if (state?.step !== 'qr-region-switch') return null;
    const edition = loginText(state.targetRegion === 'cn' ? 'editionCn' : 'editionGlobal');
    return (
      <LoginPanel testID="login.panel.qrRegionSwitch">
        {backNode}
        <LoginTitleBlock
          title={loginText('qrRegionTitle').replace('{edition}', edition)}
          subtitle={loginText('qrRegionSubtitle').replace('{edition}', edition)}
        />
        <LoginMethodRow
          disabled={disabled}
          icon="switch"
          onPress={() => void auth.dispatchLoginAction({ type: 'confirm-qr-region-switch' })}
          subtitle={loginText('qrRegionSwitchDesc')}
          testID="login.qrRegionSwitch"
          title={loginText('qrRegionSwitch')}
          top={LOGIN_METHOD_ROW.firstRowTopDefault}
        />
        <LoginMethodRow
          disabled={disabled}
          icon="back"
          onPress={cancelQr}
          subtitle={loginText('qrRegionStayDesc')}
          testID="login.qrRegionStay"
          title={loginText('qrRegionStay')}
          top={LOGIN_METHOD_ROW.firstRowTopDefault + LOGIN_METHOD_ROW.rowStep}
        />
        {errorNode}
      </LoginPanel>
    );
  };

  const renderBrowserRedirect = () => {
    const state = auth.loginState;
    if (state?.step !== 'browser-redirect') return null;
    return (
      <LoginPanel testID="login.panel.browserRedirect">
        <LoginTitleBlock
          title={loginText('browserTitle')}
          subtitle={`${state.label} · ${loginText('browserSubtitle')}`}
        />
        <LoginLoadingRing
          label={loginText('working')}
          y={LOGIN_LOADING_RING.yBrowser}
        />
        <LoginPrimaryButton
          label={loginText('cancel')}
          onPress={reset}
          testID="login.cancelBrowserButton"
        />
        {errorNode}
      </LoginPanel>
    );
  };

  const renderErrorStep = () => {
    const state = auth.loginState;
    if (state?.step !== 'error') return null;
    return (
      <LoginPanel testID="login.panel.error">
        <LoginTitleBlock title={loginText('title')} />
        <LoginPrimaryButton
          busy={auth.isBusy}
          disabled={auth.isBusy}
          label={loginText('retry')}
          onPress={reset}
          testID="login.errorRetryButton"
        />
        {accountRecoveryNode}
        <LoginErrorText testID="login.error">
          {authErrorText(state.code) ?? loginText('errorFallback')}
        </LoginErrorText>
      </LoginPanel>
    );
  };

  const renderConfigIssues = () => {
    if (configIssues.length === 0) return null;
    return (
      <LoginPanel testID="login.configPanel">
        <LoginTitleBlock title={loginText('configTitle')} />
        <View style={configIssueStyles.list}>
          {configIssues.map((issue) => (
            <Text key={issue.key} style={configIssueStyles.line}>
              {issue.key}: {loginText(issue.messageKey)}
            </Text>
          ))}
        </View>
      </LoginPanel>
    );
  };

  const renderPreparing = () => {
    if (auth.loginState || auth.initialized || configIssues.length > 0)
      return null;
    return (
      <LoginPanel testID="login.panel.preparing">
        <LoginTitleBlock title={loginText('title')} />
        <LoginLoadingRing
          label={loginText('working')}
          y={LOGIN_LOADING_RING.yPreparing}
        />
      </LoginPanel>
    );
  };

  const renderNoLoginState = () => {
    if (auth.loginState || !auth.initialized || configIssues.length > 0)
      return null;
    return (
      <LoginPanel testID="login.panel.noLoginState">
        <LoginTitleBlock title={loginText('title')} />
        <LoginPrimaryButton
          busy={auth.isBusy}
          disabled={!auth.initialized}
          label={auth.isBusy ? loginText('working') : loginText('continue')}
          onPress={reset}
          testID="login.retryButton"
        />
        {accountRecoveryNode}
        {errorNode}
      </LoginPanel>
    );
  };

  const stateContent =
    auth.loginState?.step === 'completed'
      ? null
      : configIssues.length > 0
        ? renderConfigIssues()
        : (renderIdentifier() ??
          renderMethodChoice() ??
          renderVerification() ??
          renderAccountSelection() ??
          renderSsoVerification() ??
          renderBinding() ??
          renderSignupConfirmation() ??
          renderQrWaiting() ??
          renderQrRegionSwitch() ??
          renderBrowserRedirect() ??
          renderErrorStep() ??
          renderPreparing() ??
          renderNoLoginState());

  const keyboard = useLoginKeyboardRect();
  const foldedLogin = loginWindow.regions.some(r => r.kind === 'division');
  const scrollForKeyboard = foldedLogin || (stage.mode === 'compact-wide' && stage.viewportHeight < 480
    && (!keyboard.visible || (keyboard.rect != null && keyboard.rect.width >= loginWindow.width * 0.95)));
  const flowBottomDesignPx = loginSizes.flowHeight + LOGIN_CONSENT_ROW.hitBottomOverflow;
  const { x: groupLeftPx, y: groupTopPx, height: groupVisibleHeight, scale: groupScale } = resolveLoginGroupPlacement(
    loginWindow, stage, flowBottomDesignPx,
    scrollForKeyboard && keyboard.visible && keyboard.rect && keyboard.rect.width >= loginWindow.width * 0.95
      ? Math.max(0, loginWindow.height - keyboard.rect.y) : 0,
  );

  const outerGroupRef = useRef<ViewInstance>(null);
  const [groupBaseline, setGroupBaseline] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const measureBaseline = useCallback(() => {
    outerGroupRef.current?.measureInWindow((x, y) => {
      setGroupBaseline((prev) =>
        prev != null && prev.x === x && prev.y === y ? prev : { x, y },
      );
    });
  }, []);
  useEffect(() => {
    measureBaseline();
  }, [
    measureBaseline,
    keyboard.visible,
    keyboard.rect,
    stage.viewportWidth,
    stage.viewportHeight,
  ]);
  const [fullViewportHeight, setFullViewportHeight] = useState(stage.viewportHeight);
  const fullViewportWidthRef = useRef(stage.viewportWidth);
  useEffect(() => {
    const resized = fullViewportWidthRef.current !== stage.viewportWidth;
    fullViewportWidthRef.current = stage.viewportWidth;
    setFullViewportHeight(prev => resized || !keyboard.visible ? stage.viewportHeight : Math.max(prev, stage.viewportHeight));
  }, [stage.viewportHeight, stage.viewportWidth, keyboard.visible]);
  const ssoOrgHistoryBottom =
    ssoOrgMode && ssoOrgHistoryOpen && ssoOrgHistory.length > 1
      ? LOGIN_SSO_ORG_HISTORY.y + LOGIN_SSO_ORG_HISTORY.maxHeight
      : LOGIN_CONTROL.buttonY + LOGIN_CONTROL.height;
  const controlsUnionBottom = Math.max(
    LOGIN_CONTROL.buttonY + LOGIN_CONTROL.height,
    ssoOrgHistoryBottom,
  );
  const shiftResult = useMemo(() => {
    if (groupBaseline == null) {
      return { shift: 0, mode: 'hidden' as const };
    }
    return computeLoginKeyboardShift({
      platform: Platform.OS === 'android' ? 'android' : 'ios',
      visible: keyboard.visible,
      keyboard: keyboard.rect,
      panelBottomY: groupBaseline.y + loginSizes.panelHeight * groupScale,
      controlsUnion: {
        x: groupBaseline.x + LOGIN_CONTROL.x * groupScale,
        y: groupBaseline.y + LOGIN_CONTROL.inputY * groupScale,
        width: LOGIN_CONTROL.width * groupScale,
        height: (controlsUnionBottom - LOGIN_CONTROL.inputY) * groupScale,
      },
      viewportWidth: stage.viewportWidth,
      viewportHeight: stage.viewportHeight,
      safeTop: insets.top,
      fullViewportHeight,
      systemBarBottom: insets.bottom,
    });
  }, [
    groupBaseline,
    keyboard,
    groupScale,
    ssoOrgHistoryBottom,
    controlsUnionBottom,
    stage.viewportWidth,
    stage.viewportHeight,
    insets.top,
    fullViewportHeight,
    insets.bottom,
  ]);
  const keyboardShift = scrollForKeyboard ? 0 : shiftResult.shift;

  const panelEntrance = usePanelEntrance(handoffPhase, stage.mode, stage.scale);

  const deletionBubbleFrame = accountDeletionStatus
    ? resolveDeletionBubbleFrame(stage, insets.top)
    : null;
  const realmConsentOpen = realmConfirmation !== null;
  const captchaChallengeOpen = auth.captchaChallenge !== null;
  const deletionBubbleA11yHidden =
    consentDialogOpen || realmConsentOpen || captchaChallengeOpen || handoffPhase !== 'done';
  const loginStatusBarOptions = useMemo(() => ({
    statusBarStyle: stageTheme === 'dark' ? 'light' : 'dark',
  } as const), [stageTheme]);

  return (
    <MobileLoginHandoffStage
      keyboardShiftPx={keyboardShift}
      testID="login.screen"
    >
      {!additionalAccount ? <SystemNavigationBack available={!!backAction} disabled={auth.isBusy}
        label={loginText('back')} onPress={() => backAction?.()} /> : null}
      {Platform.OS === 'ios' || Platform.OS === 'android' ? (
        <Stack.Screen options={loginStatusBarOptions} />
      ) : null}

      {additionalAccount && onClose ? (
        <View style={{ position: 'absolute', right: insets.right + spacing.lg, top: insets.top + spacing.sm, zIndex: 20 }}>
          <HomeHeaderGlassButton accessibilityLabel={t('shared.closePanel')}
            disabled={auth.isBusy} onPress={onClose} testID="login.closeButton">
            <X color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
          </HomeHeaderGlassButton>
        </View>
      ) : null}
      <View
        collapsable={false}
        importantForAccessibility={
          consentDialogOpen || realmConsentOpen || captchaChallengeOpen
            ? 'no-hide-descendants'
            : 'auto'
        }
        onLayout={measureBaseline}
        ref={outerGroupRef}
        style={{
          height: groupVisibleHeight,
          left: groupLeftPx,
          position: 'absolute',
          top: groupTopPx,
          width: LOGIN_GROUP.width * groupScale,
        }}
      >
        <ScrollView
          style={{ flex: 1, transform: [{ translateY: -keyboardShift }] }}
          contentContainerStyle={{ height: flowBottomDesignPx * groupScale }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          scrollEnabled={groupVisibleHeight < flowBottomDesignPx * groupScale}
          showsVerticalScrollIndicator={false}
        >
          <Animated.View
            style={{
              flex: 1,
              opacity: panelEntrance.opacity,
              transform: [{ translateY: panelEntrance.translateY }],
            }}
          >
            <View
              style={{
                height: flowBottomDesignPx,
                left: 0,
                position: 'absolute',
                top: 0,
                transform: [{ scale: groupScale }],
                transformOrigin: 'top left',
                width: LOGIN_GROUP.width,
              }}
            >
              {stateContent}
            </View>
          </Animated.View>
        </ScrollView>
      </View>
      <AccountSwitcherSheet
        hasRunningTasks={hasRunningTasks}
        onAddAccount={() => {
          setAccountSwitcherVisible(false);
          reset();
        }}
        onClose={() => setAccountSwitcherVisible(false)}
        visible={accountSwitcherVisible}
      />
      {accountDeletionStatus && deletionBubbleFrame ? (
        <Animated.View
          accessibilityElementsHidden={deletionBubbleA11yHidden}
          importantForAccessibility={
            deletionBubbleA11yHidden ? 'no-hide-descendants' : 'auto'
          }
          pointerEvents={handoffPhase === 'done' ? 'box-none' : 'none'}
          style={[StyleSheet.absoluteFill, { opacity: panelEntrance.opacity }]}
        >
          <AccountDeletionStatusPanel
            frame={deletionBubbleFrame}
            onDismiss={
              accountDeletionStatus.status === 'completed'
                ? () => void auth.clearAccountDeletionReceipt().catch(() => undefined)
                : undefined
            }
            status={accountDeletionStatus}
          />
        </Animated.View>
      ) : null}
      {consentDialogOpen ? (
        <LoginConsentDialog
          scale={groupScale}
          title={loginText('consentDialogTitle')}
          body={loginText('consentDialogBody')}
          agreeLabel={loginText('consentAgree')}
          disagreeLabel={loginText('consentDisagree')}
          onAgree={qrConsentId === undefined ? agreeConsent : agreeQrConsent}
          onDisagree={qrConsentId === undefined ? dismissConsent : dismissQrConsent}
          onOpenTerms={() => openLegalLink('terms')}
          onOpenPrivacy={() => openLegalLink('privacy')}
        />
      ) : null}
      {realmConfirmation ? (
        <LoginConsentDialog
          scale={groupScale}
          title={loginText(realmConfirmation.personalLoginAvailable
            ? 'realmConsentPersonalTitle' : 'realmConsentTitle')}
          body={loginText(
            realmConfirmation.personalLoginAvailable
              ? (realmConfirmation.targetRegion === 'cn'
                ? 'realmConsentPersonalBodyCn' : 'realmConsentPersonalBodyGlobal')
              : (realmConfirmation.targetRegion === 'cn'
                ? 'realmConsentBodyCn' : 'realmConsentBodyGlobal'),
          )}
          agreeLabel={loginText(realmConfirmation.personalLoginAvailable
            ? 'realmConsentEnterpriseLogin' : 'realmConsentAgree')}
          disagreeLabel={loginText(realmConfirmation.personalLoginAvailable
            ? 'realmConsentContinuePersonal' : 'realmConsentDisagree')}
          onAgree={() =>
            void auth.dispatchLoginAction({ type: 'confirm-sso-realm' })
          }
          onDisagree={() =>
            void auth.dispatchLoginAction({ type: 'cancel-sso-realm' })
          }
          onOpenTerms={() => undefined}
          onOpenPrivacy={() => undefined}
        />
      ) : null}
      {auth.captchaChallenge ? (
        <LoginCaptchaWebView
          url={auth.captchaChallenge.url}
          onResult={auth.resolveCaptchaChallenge}
        />
      ) : null}
    </MobileLoginHandoffStage>
  );
}

export default function LoginRoute() {
  return <LoginScreen />;
}

function usePanelEntrance(
  phase: LoginHandoffPhase,
  mode: LoginSurfaceMode,
  stageScale: number,
) {
  const opacity = useRef(new Animated.Value(phase === 'done' ? 1 : 0)).current;
  const rise = useRef(new Animated.Value(phase === 'done' ? 0 : 1)).current;
  useEffect(() => {
    if (phase === 'handoff') {
      const easing = Easing.bezier(
        LOGIN_HANDOFF_EASING.panelIn[0],
        LOGIN_HANDOFF_EASING.panelIn[1],
        LOGIN_HANDOFF_EASING.panelIn[2],
        LOGIN_HANDOFF_EASING.panelIn[3],
      );
      Animated.sequence([
        Animated.delay(loginHandoffPanelDelayMs(mode)),
        Animated.parallel([
          Animated.timing(opacity, {
            toValue: 1,
            duration: LOGIN_HANDOFF_TIMING.panelInMs,
            easing,
            useNativeDriver: true,
          }),
          Animated.timing(rise, {
            toValue: 0,
            duration: LOGIN_HANDOFF_TIMING.panelInMs,
            easing,
            useNativeDriver: true,
          }),
        ]),
      ]).start();
      return;
    }
    if (phase === 'done') {
      opacity.setValue(1);
      rise.setValue(0);
      return;
    }
    opacity.setValue(0);
    rise.setValue(1);
  }, [phase, mode, opacity, rise]);
  const translateY = rise.interpolate({
    inputRange: [0, 1],
    outputRange: [0, LOGIN_HANDOFF_TIMING.panelInOffsetPx * stageScale],
  });
  return { opacity, translateY };
}

function AccountDeletionStatusPanel({
  frame,
  onDismiss,
  status,
}: {
  frame: LoginDeletionBubbleFrame;
  onDismiss?: () => void;
  status: AccountDeletionStatus;
}) {
  const styles = useThemedStyles(makeStyles);
  const pending = status.status === 'pending';
  const scaled = (designUnits: number) => designUnits * frame.scale;
  const B = LOGIN_DELETION_BUBBLE;
  return (
    <View
      style={[
        styles.deletionBubble,
        {
          borderRadius: scaled(B.radius),
          left: frame.left,
          padding: scaled(B.padding),
          top: frame.top,
          width: frame.width,
        },
      ]}
      testID="login.accountDeletionStatus"
    >
      <Text
        style={[
          styles.deletionBubbleTitle,
          { fontSize: scaled(B.font), lineHeight: scaled(B.lineHeight) },
        ]}
      >
        {pending
          ? loginText('accountDeletionPendingTitle')
          : status.status === 'processing'
            ? loginText('accountDeletionProcessingTitle')
            : loginText('accountDeletionCompletedTitle')}
      </Text>
      <Text
        style={[
          styles.deletionBubbleCopy,
          {
            fontSize: scaled(B.font),
            lineHeight: scaled(B.lineHeight),
            marginTop: scaled(B.titleBodyGap),
          },
        ]}
      >
        {pending
          ? loginText('accountDeletionPendingCopy').replace(
              '{date}',
              formatAccountDeletionDate(status.deleteAfter),
            )
          : status.status === 'processing'
            ? loginText('accountDeletionProcessingCopy')
            : loginText('accountDeletionCompletedCopy')}
      </Text>
      {onDismiss ? (hasNativeLoginButtons ? (
        <LoginNativeButton label={loginText('accountDeletionDismiss')} onPress={onDismiss}
          testID="login.accountDeletionDismissButton" variant="text"
          width={frame.width - scaled(B.padding) * 2} height={Math.max(44, scaled(B.lineHeight))} fontSize={scaled(B.font)}
          style={{ marginTop: scaled(B.bodyLinkGap) }} />
      ) : (
        <Pressable
          accessibilityRole="button"
          hitSlop={resolveDeletionBubbleLinkHitSlop(frame.scale)}
          onPress={onDismiss}
          style={[styles.deletionBubbleLink, { marginTop: scaled(B.bodyLinkGap) }]}
          testID="login.accountDeletionDismissButton"
        >
          <Text
            style={[
              styles.deletionBubbleLinkText,
              { fontSize: scaled(B.font), lineHeight: scaled(B.lineHeight) },
            ]}
          >
            {loginText('accountDeletionDismiss')}
          </Text>
        </Pressable>
      )) : null}
    </View>
  );
}

function formatAccountDeletionDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(getAuthLocale(), {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(date);
}

function socialLabel(provider: SocialProvider): string {
  return loginText(provider);
}

function CodeInput({
  disabled,
  error,
  onChange,
  onSubmit,
  value,
}: {
  disabled: boolean;
  error?: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  value: string;
}) {
  return (
    <LoginSkinInput
      autoComplete="one-time-code"
      center
      editable={!disabled}
      error={error}
      keyboardType="number-pad"
      maxLength={6}
      onChangeText={(next) => onChange(next.replace(/\D/g, ''))}
      onSubmitEditing={onSubmit}
      placeholder={loginText('codePlaceholder')}
      returnKeyType="done"
      testID="login.codeInput"
      value={value}
    />
  );
}

const configIssueStyles = {
  list: {
    gap: 10,
    left: LOGIN_SUBTITLE.x,
    position: 'absolute' as const,
    top: LOGIN_TITLE.y + LOGIN_TITLE.height + 40,
    width: LOGIN_SUBTITLE.width,
  },
  line: {
    color: loginPalettes.light.loginError,
    fontSize: LOGIN_ERROR_TEXT.font,
    fontWeight: fontWeight.regular,
    textAlign: 'center' as const,
  },
} as const;

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    closeButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      height: 44,
      justifyContent: 'center',
      position: 'absolute',
      right: spacing.lg,
      width: 44,
      zIndex: 20,
    },
    closeButtonPressed: { opacity: 0.72 },
    closeButtonDisabled: { opacity: 0.48 },
    flex: { flex: 1 },
    safeArea: {
      backgroundColor: colors.surface,
      flex: 1,
    },
    scrollContent: {
      flexGrow: 1,
      gap: spacing.xl,
      paddingHorizontal: spacing.xl,
      paddingVertical: spacing.xxl,
    },
    topBar: {
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.xl,
    },
    brandBlock: { gap: spacing.sm },
    brandRow: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
    },
    product: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.semibold,
      textTransform: 'uppercase',
    },
    title: {
      color: colors.textPrimary,
      fontSize: typeScale.hero,
      fontWeight: fontWeight.bold,
    },
    card: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.md,
      padding: spacing.lg,
    },
    deletionBubble: {
      backgroundColor: colors.login.deletionBubbleBg,
      borderColor: colors.login.deletionBubbleBorder,
      borderWidth: LOGIN_DELETION_BUBBLE.borderWidth,
      position: 'absolute',
    },
    deletionBubbleTitle: {
      color: colors.login.controlText,
      fontWeight: fontWeight.regular,
      textAlign: 'center',
    },
    deletionBubbleCopy: {
      color: colors.login.secondaryText,
      fontWeight: fontWeight.regular,
      textAlign: 'center',
    },
    deletionBubbleLink: {
      alignSelf: 'center',
    },
    deletionBubbleLinkText: {
      color: colors.login.controlText,
      fontWeight: fontWeight.regular,
      textAlign: 'center',
      textDecorationLine: 'underline',
    },
    stepHeader: { gap: spacing.xs, marginBottom: spacing.xs },
    stepTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.title,
      fontWeight: fontWeight.semibold,
    },
    stepSubtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    segmented: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      padding: spacing.xs,
    },
    segment: {
      alignItems: 'center',
      borderRadius: radius.pill,
      flex: 1,
      flexDirection: 'row',
      gap: spacing.xs,
      justifyContent: 'center',
      minHeight: 36,
    },
    segmentSelected: { backgroundColor: colors.surfaceElevated },
    segmentText: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
    },
    input: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      color: colors.textPrimary,
      fontSize: typeScale.body,
      minHeight: 48,
      paddingHorizontal: spacing.lg,
    },
    phoneRow: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.xs,
      minHeight: 48,
      paddingHorizontal: spacing.lg,
    },
    phonePrefix: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
    },
    phoneRowInput: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.body,
      minHeight: 48,
      paddingVertical: 0,
    },
    codeInput: {
      fontWeight: fontWeight.semibold,
      letterSpacing: spacing.sm,
      textAlign: 'center',
    },
    helper: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      textAlign: 'center',
    },
    error: {
      borderColor: colors.errorBorder,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      color: colors.errorText,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      padding: spacing.md,
    },
    configPanel: {
      borderColor: colors.borderStrong,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.xs,
      padding: spacing.md,
    },
    configTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
    },
    configCopy: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    divider: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      marginVertical: spacing.xs,
    },
    dividerLine: {
      backgroundColor: colors.border,
      flex: 1,
      height: StyleSheet.hairlineWidth,
    },
    dividerText: { color: colors.textTertiary, fontSize: typeScale.caption },
    backButton: {
      alignItems: 'center',
      alignSelf: 'flex-start',
      flexDirection: 'row',
      gap: spacing.xs,
      minHeight: 36,
    },
    backText: { color: colors.textSecondary, fontSize: typeScale.footnote },
    accountRow: {
      alignItems: 'center',
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 60,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    accountCopy: { flex: 1, minWidth: 0 },
    accountTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
    },
    accountSubtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
    },
    pressed: { opacity: 0.72 },
  });
