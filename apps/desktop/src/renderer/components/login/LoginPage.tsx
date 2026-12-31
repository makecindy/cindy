import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import type {
  AccountDeletionStatus,
  CaptchaConfig,
  SocialProvider,
  VerificationKind,
} from '@cindy/auth-client';
import { captchaRequiredActionForVerificationKind, isValidEmail } from '@cindy/auth-client';

import { cn } from '@/lib/utils';
import { createLogger } from '@/lib/logger';
import { setLoginEmailCaptchaGate } from '@/lib/loginCaptchaGate';
import { flashScrollbar } from '@/lib/scrollbarAutoHide';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { CredentialStoreHelpDialog } from '@/components/auth/CredentialStoreHelpDialog';
import { useLogin, type UseLoginReturn } from '@/hooks/useLogin';
import { endLoginFirstLaunchLightGate, loginFirstLaunchLightActive } from '@/hooks/useTheme';
import { LOGIN_HANDOFF_TIMINGS, useLoginHandoff } from '@/contexts/LoginHandoffContext';
import { extractIpcError } from '@/utils/ipcError';

import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';

import appleIcon from '@/assets/login/icons/apple.svg';
import appleIconDark from '@/assets/login/icons/apple-dark.svg';
import googleIcon from '@/assets/login/icons/google.svg';
import wechatIcon from '@/assets/login/icons/wechat.svg';
import ssoIcon from '@/assets/login/icons/sso.svg';
import ssoIconDark from '@/assets/login/icons/sso-dark.svg';

import { LoginStage } from './LoginStage';
import { LoginCaptchaOverlay } from './LoginCaptchaOverlay';
import {
  LoginBackButton,
  LoginConsentDialog,
  LoginConsentRow,
  LoginErrorText,
  LoginInput,
  LoginLoadingRing,
  LoginMethodRow,
  LoginPanel,
  LoginPrimaryButton,
  LoginSkipEntry,
  LoginSocialButton,
  LoginSocialRow,
  LoginSsoOrgHistoryList,
  LoginTextLink,
  LoginTitleBlock,
  ssoOrgHistoryOptionId,
} from './LoginControls';
import { useResendCountdown } from './useResendCountdown';
import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';
import type { DesktopLoginState } from '../../../shared/authIpc';
import { shouldLabelRegion } from '../../../shared/regionCode';
import { LEGAL_LINKS } from '../../../shared/legalLinks';
import { resolveIdentifierMethod } from '../../../shared/loginIdentifierMethod';
import { hostStartFailureMessageKeys } from '../../../shared/hostStartFailure';
import {
  ACCOUNT_LIST,
  DRAG_BAR_HEIGHT,
  ERROR_TEXT,
  LOADING_RING,
  LOGIN_COLORS,
  LOGIN_DELETION_BUBBLE,
  LOGIN_LOCAL_MODE,
  METHOD_ROW,
  PANEL,
  SSO_ORG_HINT,
} from './loginDesignTokens';
import { PANEL_FIXED_SCALE } from './loginScale';
import { canResumePendingConsent, makeConsentStamp, type ConsentStamp } from './consentGate';
import { getSsoOrgHistory } from '@/state/ssoOrgHistory';
import appI18n from 'i18next';

const REGION_PILL_KEY: Partial<Record<typeof CURRENT_CINDY_REGION, string>> = {
  cn: 'login.regionPill.cn',
  dev: 'login.regionPill.dev',
};

const log = createLogger('LoginPage');

type SkipRefusalTarget = {
  state: DesktopLoginState | null;
  panel: string;
  identity: number;
};

function matchesSkipRefusalTarget(
  target: SkipRefusalTarget | null,
  state: DesktopLoginState | null,
  panel: string,
  identity: number,
): boolean {
  if (target === null || target.identity !== identity) return false;
  if (target.state === null) {
    if (state === null) return panel === target.panel;
    if (state.step !== 'error' || state.code !== 'AUTH_REQUEST_FAILED') return false;
    return panel === target.panel || (target.panel === 'preparing' && panel === 'error');
  }
  return state === target.state && panel === target.panel;
}

export function LoginPage({
  intent = 'sign-in',
  onClose,
}: {
  intent?: 'sign-in' | 'add-account';
  onClose?: () => void;
}) {
  const login = useLogin({ autoLoad: intent !== 'add-account' });
  return <LoginPageView intent={intent} onClose={onClose} login={login} />;
}

export function LoginPageView({ intent = 'sign-in', onClose, login, targetLabel, captchaChallengeUrl }: {
  intent?: 'sign-in' | 'add-account' | 'cloud-instance';
  onClose?: () => void;
  login: Pick<UseLoginReturn, 'isLoading' | 'errorCode' | 'retryAt' | 'loginState' | 'dispatch' | 'dispatchWithResult' | 'clearError'> & Partial<UseLoginReturn>;
  targetLabel?: string;
  captchaChallengeUrl?: string;
}) {
  const {
    isLoading,
    errorCode,
    retryAt,
    loginState,
    dataOwnerGeneration = 0,
    credentialStoreUnavailable = false,
    recoveringSession = false,
    localSessionBlock,
    hostUnavailableReason = null,
    hostUnavailableHasMultipleAccounts = false,
    hasAccountDeletionReceipt = false,
    getAccountDeletionStatus,
    clearAccountDeletionReceipt,
    dispatch,
    dispatchWithResult,
    openManualLogin,
    clearError,
    enterLocalMode,
  } = login;
  const { t, i18n } = useTranslation();
  const [credentialHelpOpen, setCredentialHelpOpen] = useState(false);
  const hostNotStarted = hostUnavailableReason !== null;
  const canStartHostRecoveryLogin =
    hostUnavailableReason !== null && hostUnavailableReason !== 'HOST_PROFILE_IN_USE_BY_DESKTOP';
  const [hostRecoveryLoginOpen, setHostRecoveryLoginOpen] = useState(false);
  useEffect(() => {
    if (!canStartHostRecoveryLogin) setHostRecoveryLoginOpen(false);
  }, [canStartHostRecoveryLogin]);
  const credentialStoreFailed =
    credentialStoreUnavailable ||
    errorCode === 'CREDENTIAL_STORE_UNAVAILABLE' ||
    (loginState?.step === 'error' && loginState.code === 'CREDENTIAL_STORE_UNAVAILABLE');
  const rateLimited =
    !credentialStoreFailed &&
    (errorCode === 'RATE_LIMITED' ||
      (loginState?.step === 'error' && loginState.code === 'RATE_LIMITED'));
  const subagentBoundaryBlocked =
    !credentialStoreFailed &&
    !rateLimited &&
    (errorCode === 'SUBAGENT_BOUNDARY_BLOCKED' ||
      (loginState?.step === 'error' && loginState.code === 'SUBAGENT_BOUNDARY_BLOCKED'));
  const handoff = useLoginHandoff();
  const isAddAccount = intent !== 'sign-in';
  const showRecoveringPanel =
    recoveringSession &&
    !isAddAccount &&
    !credentialStoreFailed &&
    !hostNotStarted &&
    !subagentBoundaryBlocked;
  const canLeaveProviderLoad =
    !loginState || loginState.step === 'error' || loginState.step === 'entry' || showRecoveringPanel;
  const renderedPanel =
    hostUnavailableReason !== null && !(canStartHostRecoveryLogin && hostRecoveryLoginOpen)
      ? 'host-unavailable'
      : showRecoveringPanel
        ? 'recovering'
        : loginState?.step === 'error' || credentialStoreFailed || rateLimited || subagentBoundaryBlocked
          ? 'error'
          : loginState?.step === 'entry'
            ? 'entry'
            : !loginState
              ? 'preparing'
              : loginState.step;
  const accountListRef = useRef<HTMLDivElement>(null);
  const accountCount = loginState?.step === 'account-selection' ? loginState.accounts.length : 0;

  useEffect(() => {
    if (accountCount <= 3 || !accountListRef.current) return;
    flashScrollbar(accountListRef.current);
  }, [accountCount]);

  useEffect(() => {
    if (!loginFirstLaunchLightActive()) return;
    return () => {
      endLoginFirstLaunchLightGate();
    };
  }, []);
  const isMac = window.electronAPI?.platform === 'darwin';
  const [localModePending, setLocalModePending] = useState(false);
  const localModePendingRef = useRef(false);
  const [skipRefusedTarget, setSkipRefusedTarget] = useState<SkipRefusalTarget | null>(null);
  const currentSkipRefusalTarget = { state: loginState, panel: renderedPanel, identity: dataOwnerGeneration };
  const currentSkipRefusalTargetRef = useRef(currentSkipRefusalTarget);
  useLayoutEffect(() => {
    currentSkipRefusalTargetRef.current = currentSkipRefusalTarget;
  });
  useLayoutEffect(() => {
    setSkipRefusedTarget((target) =>
      matchesSkipRefusalTarget(target, loginState, renderedPanel, dataOwnerGeneration) ? target : null,
    );
  }, [loginState, renderedPanel, dataOwnerGeneration]);
  const skipRefused = matchesSkipRefusalTarget(
    skipRefusedTarget,
    loginState,
    renderedPanel,
    dataOwnerGeneration,
  );
  const markLocalModeTransition = (pending: boolean) => {
    localModePendingRef.current = pending;
    setLocalModePending(pending);
  };

  const openLocalMode = async () => {
    if (
      hostNotStarted ||
      credentialStoreFailed ||
      (isLoading && !canLeaveProviderLoad) ||
      localModePendingRef.current ||
      !enterLocalMode
    ) return;
    const target = currentSkipRefusalTargetRef.current;
    setSkipRefusedTarget(null);
    markLocalModeTransition(true);
    try {
      await enterLocalMode();
      persistPrivacyConsent();
    } catch (error) {
      log.error('enter not-signed-in session failed', error);
      const current = currentSkipRefusalTargetRef.current;
      if (
        extractIpcError(error)?.code === 'PRECONDITION_FAILED' &&
        matchesSkipRefusalTarget(target, current.state, current.panel, current.identity)
      ) {
        if (target.state?.step === 'identifier') setIdentifierFormatError(null);
        setSkipRefusedTarget(target);
      }
    } finally {
      markLocalModeTransition(false);
    }
  };

  const [ssoOrgMode, setSsoOrgMode] = useState(false);
  const realmConfirmation = loginState?.step === 'realm-confirmation' ? loginState : null;

  const [consentAccepted, setConsentAccepted] = useState(false);
  const [consentDialogOpen, setConsentDialogOpen] = useState(false);
  const pendingConsentAction = useRef<{
    action: () => void;
    stamp: ConsentStamp;
    deferConsentPersist: boolean;
    awaitingProviders: boolean;
  } | null>(null);
  const pendingConsent = pendingConsentAction.current;
  const providerLoadSettled =
    pendingConsent?.awaitingProviders &&
    !credentialStoreFailed &&
    (canLeaveProviderLoad || loginState?.step === 'identifier');
  const currentConsentStamp = makeConsentStamp(
    providerLoadSettled ? pendingConsent.stamp.step : loginState?.step,
    isLoading && !(pendingConsent?.deferConsentPersist && (canLeaveProviderLoad || providerLoadSettled)),
    loginState?.step === 'completed',
  );

  const persistPrivacyConsent = () => {
    try {
      void window.electronAPI.acceptPrivacyConsent().catch(() => undefined);
    } catch {
    }
  };

  const requireConsent = (
    action: () => void,
    options?: { deferConsentPersist?: boolean },
  ) => {
    if (localModePendingRef.current) return;
    setSkipRefusedTarget(null);
    const deferConsentPersist = options?.deferConsentPersist === true;
    if (consentAccepted) {
      if (!deferConsentPersist) persistPrivacyConsent();
      action();
      return;
    }
    pendingConsentAction.current = {
      action,
      stamp: makeConsentStamp(
        loginState?.step,
        isLoading && !(deferConsentPersist && canLeaveProviderLoad),
        loginState?.step === 'completed',
      ),
      deferConsentPersist,
      awaitingProviders: deferConsentPersist && canLeaveProviderLoad && isLoading,
    };
    setConsentDialogOpen(true);
  };
  const agreeConsent = () => {
    setConsentAccepted(true);
    setConsentDialogOpen(false);
    const pending = pendingConsentAction.current;
    pendingConsentAction.current = null;
    if (!pending?.deferConsentPersist) persistPrivacyConsent();
    if (!pending) return;
    if (pending.deferConsentPersist && credentialStoreFailed) return;
    if (canResumePendingConsent(pending.stamp, currentConsentStamp)) pending.action();
  };
  const dismissConsent = () => {
    pendingConsentAction.current = null;
    setConsentDialogOpen(false);
  };
  useEffect(() => {
    if (!consentDialogOpen) return;
    const pending = pendingConsentAction.current;
    const step = currentConsentStamp.step;
    if (step === 'completed' || (pending && step !== pending.stamp.step) ||
      (pending?.deferConsentPersist && credentialStoreFailed)) {
      pendingConsentAction.current = null;
      setConsentDialogOpen(false);
    }
  }, [consentDialogOpen, currentConsentStamp.step, credentialStoreFailed]);
  const openLegalLink = (kind: 'terms' | 'privacy') => {
    void window.electronAPI
      ?.openExternal?.(kind === 'terms' ? LEGAL_LINKS.termsOfService : LEGAL_LINKS.privacyPolicy)
      .catch(() => undefined);
  };

  const { reportLoginPanelMounted, reportLoginPanelUnmounted } = handoff;
  useEffect(() => {
    reportLoginPanelMounted();
    return () => reportLoginPanelUnmounted();
  }, [reportLoginPanelMounted, reportLoginPanelUnmounted]);
  const showLocalModeFooter =
    !isAddAccount && enterLocalMode !== null && canLeaveProviderLoad && !credentialStoreFailed && !hostNotStarted;
  const panelBottomReserve =
    loginState?.step === 'browser-redirect' || loginState?.step === 'completed'
      ? 0
      : LOGIN_LOCAL_MODE.reservedHeight;
  const { reportPanelBottomReserve } = handoff;
  useLayoutEffect(() => {
    reportPanelBottomReserve(panelBottomReserve);
  }, [panelBottomReserve, reportPanelBottomReserve]);
  useLayoutEffect(() => {
    return () => reportPanelBottomReserve(null);
  }, [reportPanelBottomReserve]);
  const isGlobalBuild = import.meta.env.VITE_CINDY_AUTH_REGION === 'global';
  const regionPillKey = shouldLabelRegion(CURRENT_CINDY_REGION)
    ? REGION_PILL_KEY[CURRENT_CINDY_REGION]
    : undefined;
  const identifierKind: VerificationKind = useMemo(
    () =>
      loginState?.step === 'identifier'
        ? resolveIdentifierMethod(CURRENT_CINDY_REGION, loginState.providers)
        : isGlobalBuild
          ? 'email'
          : 'phone',
    [loginState, isGlobalBuild],
  );
  const [identifier, setIdentifier] = useState('');
  const [identifierFormatError, setIdentifierFormatError] = useState<VerificationKind | null>(null);
  const [ssoOrgHistory, setSsoOrgHistory] = useState(() => getSsoOrgHistory());
  const [ssoOrg, setSsoOrg] = useState(() => ssoOrgHistory[0] ?? '');
  const [ssoOrgHistoryOpen, setSsoOrgHistoryOpen] = useState(false);
  const [ssoOrgHistoryActiveIndex, setSsoOrgHistoryActiveIndex] = useState(-1);
  const [verificationCode, setVerificationCode] = useState('');
  const [ssoVerificationCode, setSsoVerificationCode] = useState('');
  const [bindingContact, setBindingContact] = useState('');
  const [bindingCode, setBindingCode] = useState('');
  const { remaining: resendRemaining, arm: armResendCountdown } = useResendCountdown(
    loginState?.step === 'verification-code',
  );
  const [accountDeletionStatus, setAccountDeletionStatus] = useState<AccountDeletionStatus | null>(
    null,
  );

  useEffect(() => {
    if (
      isAddAccount ||
      !hasAccountDeletionReceipt ||
      !getAccountDeletionStatus ||
      !clearAccountDeletionReceipt
    ) {
      setAccountDeletionStatus(null);
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (!disposed) timer = setTimeout(() => void poll(), 30_000);
    };
    const poll = async () => {
      const result = await getAccountDeletionStatus().catch(() => null);
      if (!result) {
        scheduleNext();
        return;
      }
      if (disposed) return;
      if (!result.success) {
        if (result.code === 'ACCOUNT_DELETION_RECEIPT_INVALID') {
          await clearAccountDeletionReceipt().catch(() => undefined);
          if (!disposed) setAccountDeletionStatus(null);
          return;
        }
        if (result.code === 'INVALID_RESPONSE') {
          setAccountDeletionStatus(null);
          return;
        }
        scheduleNext();
        return;
      }
      const status = result.value;
      if (!status) {
        await clearAccountDeletionReceipt().catch(() => undefined);
        setAccountDeletionStatus(null);
        return;
      }
      if (status.status === 'cancelled') {
        await clearAccountDeletionReceipt().catch(() => undefined);
        if (!disposed) setAccountDeletionStatus(null);
        return;
      }
      setAccountDeletionStatus(status);
      if (status.status !== 'completed') scheduleNext();
    };

    void poll();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    clearAccountDeletionReceipt,
    getAccountDeletionStatus,
    hasAccountDeletionReceipt,
    isAddAccount,
  ]);

  useEffect(() => {
    if (loginState?.step !== 'identifier') return;
    setSsoOrgMode(false);
    setVerificationCode('');
    setSsoVerificationCode('');
    setBindingContact('');
    setBindingCode('');
    setIdentifierFormatError(null);
  }, [loginState?.step]);

  const previousLoginStepRef = useRef(loginState?.step);
  useEffect(() => {
    const previous = previousLoginStepRef.current;
    const step = loginState?.step;
    previousLoginStepRef.current = step;
    if (step === 'verification-code' && previous !== 'verification-code' && previous != null) {
      armResendCountdown();
    }
  }, [loginState?.step, armResendCountdown]);

  const errorMessage = useMemo(() => {
    if (!errorCode) return null;
    return t(`login.errors.${errorCode}`, {
      defaultValue: t('login.errors.fallback'),
    });
  }, [errorCode, t]);

  const reset = () => {
    if (localModePendingRef.current) return;
    clearError();
    setSkipRefusedTarget(null);
    setIdentifierFormatError(null);
    void dispatch({ type: 'reset' });
  };

  const captchaConfigRef = useRef<CaptchaConfig | null>(null);
  useEffect(() => {
    if (loginState?.step === 'identifier' || loginState?.step === 'realm-confirmation') {
      captchaConfigRef.current = loginState.providers.captcha ?? null;
    }
  }, [loginState]);
  const [captchaChallenge, setCaptchaChallenge] = useState<{
    baseUrl: string;
    resolve: (token: string | null) => void;
  } | null>(null);
  const captchaChallengePendingRef = useRef(false);
  const obtainCaptchaToken = async (kind: VerificationKind): Promise<string | null> => {
    if (captchaChallengePendingRef.current) return null;
    captchaChallengePendingRef.current = true;
    try {
      let baseUrl: string;
      try {
        baseUrl = captchaChallengeUrl ?? await window.electronAPI.authGetCaptchaChallengeUrl();
        const target = new URL(baseUrl);
        target.searchParams.set('action', captchaRequiredActionForVerificationKind(kind));
        baseUrl = target.toString();
      } catch (error) {
        log.error('resolve captcha challenge url failed', error);
        return null;
      }
      return await new Promise((resolve) => {
        setCaptchaChallenge({
          baseUrl,
          resolve: (token) => {
            setCaptchaChallenge(null);
            resolve(token);
          },
        });
      });
    } finally {
      captchaChallengePendingRef.current = false;
    }
  };
  const captchaRequiredFor = (kind: VerificationKind) =>
    captchaConfigRef.current?.requiredFor.includes(
      captchaRequiredActionForVerificationKind(kind),
    ) === true;

  const captchaGateRef = useRef<() => Promise<string | null | undefined>>(() =>
    Promise.resolve(undefined),
  );
  captchaGateRef.current = () =>
    captchaRequiredFor('email') ? obtainCaptchaToken('email') : Promise.resolve(undefined);
  useEffect(() => {
    setLoginEmailCaptchaGate(() => captchaGateRef.current());
    return () => setLoginEmailCaptchaGate(null);
  }, []);

  const submitEmailDiscover = async (email: string) => {
    const result = await dispatchWithResult({ type: 'discover', email });
    if (
      result.success ||
      (result.code !== 'CAPTCHA_REQUIRED' && result.code !== 'CAPTCHA_INVALID')
    ) {
      return;
    }
    const token = await obtainCaptchaToken('email');
    if (token === null) return;
    await dispatchWithResult({
      type: 'request-code',
      kind: 'email',
      identifier: email,
      captchaToken: token,
    });
  };

  const dispatchRequestCode = async (kind: VerificationKind, value: string) => {
    let captchaToken: string | undefined;
    if (captchaRequiredFor(kind)) {
      const token = await obtainCaptchaToken(kind);
      if (token === null) return;
      captchaToken = token;
    }
    let result = await dispatchWithResult({
      type: 'request-code',
      kind,
      identifier: value,
      captchaToken,
    });
    if (
      !result.success &&
      (result.code === 'CAPTCHA_REQUIRED' || result.code === 'CAPTCHA_INVALID')
    ) {
      const retryToken = await obtainCaptchaToken(kind);
      if (retryToken === null) return;
      result = await dispatchWithResult({
        type: 'request-code',
        kind,
        identifier: value,
        captchaToken: retryToken,
      });
    }
    if (result.success) armResendCountdown();
  };

  const submitIdentifier = (event: FormEvent) => {
    event.preventDefault();
    const value = identifier.trim();
    if (!value) return;
    if (identifierKind === 'email') {
      if (!isValidEmail(value)) {
        clearError();
        setIdentifierFormatError('email');
        return;
      }
      setIdentifierFormatError(null);
      requireConsent(() => void submitEmailDiscover(value));
    } else {
      setIdentifierFormatError(null);
      requireConsent(() => void dispatchRequestCode('phone', value));
    }
  };

  const submitSsoOrg = (event: FormEvent) => {
    event.preventDefault();
    if (localModePendingRef.current) return;
    const value = ssoOrg.trim();
    if (!value) return;
    setSsoOrgHistoryOpen(false);
    setSsoOrgHistoryActiveIndex(-1);
    void dispatch({ type: 'discover-sso-org', org: value }).finally(() => {
      setSsoOrgHistory(getSsoOrgHistory());
    });
  };

  const openSsoOrgHistory = () => {
    if (ssoOrgHistory.length <= 1) return;
    setSsoOrgHistoryOpen(true);
    setSsoOrgHistoryActiveIndex(-1);
  };

  const selectSsoOrgHistory = (entry: string) => {
    setSsoOrg(entry);
    setSsoOrgHistoryOpen(false);
    setSsoOrgHistoryActiveIndex(-1);
    clearError();
  };

  const handleSsoOrgHistoryKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (ssoOrgHistory.length <= 1) return;
    if (event.key === 'Escape') {
      setSsoOrgHistoryOpen(false);
      setSsoOrgHistoryActiveIndex(-1);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setSsoOrgHistoryOpen(true);
      setSsoOrgHistoryActiveIndex((current) => {
        if (event.key === 'ArrowDown') {
          return current < ssoOrgHistory.length - 1 ? current + 1 : 0;
        }
        return current > 0 ? current - 1 : ssoOrgHistory.length - 1;
      });
      return;
    }
    if (event.key === 'Enter' && ssoOrgHistoryOpen && ssoOrgHistoryActiveIndex >= 0) {
      event.preventDefault();
      const selected = ssoOrgHistory[ssoOrgHistoryActiveIndex];
      if (selected) selectSsoOrgHistory(selected);
    }
  };

  const renderIdentifier = () => {
    if (!loginState || loginState.step !== 'identifier') return null;
    const providers = loginState.providers;
    if (ssoOrgMode) return renderSsoOrg();
    const skipRefusedOnIdentifier = skipRefused && renderedPanel === 'identifier';
    return (
      <>
        <LoginPanel testId="login-panel-identifier">
          {isAddAccount && onClose ? (
            <LoginBackButton label={t('login.back')} onClick={onClose} />
          ) : canStartHostRecoveryLogin && hostRecoveryLoginOpen ? (
            <LoginBackButton
              label={t('login.back')}
              onClick={() => setHostRecoveryLoginOpen(false)}
            />
          ) : null}
          <form onSubmit={submitIdentifier} noValidate>
            <LoginTitleBlock
              title={targetLabel ? t('cloudSettings.onboarding.initialize') : t('login.title')}
              subtitle={targetLabel ?? t('login.subtitle')}
              regionPill={regionPillKey ? t(regionPillKey) : undefined}
            />
            <LoginInput
              autoFocus
              disabled={isLoading}
              type={identifierKind === 'email' ? 'email' : 'tel'}
              autoComplete={identifierKind === 'email' ? 'email' : 'tel'}
              value={identifier}
              onChange={(next) => {
                if (identifierFormatError) setIdentifierFormatError(null);
                setSkipRefusedTarget(null);
                setIdentifier(next);
              }}
              placeholder={t(
                identifierKind === 'email' ? 'login.emailPlaceholder' : 'login.phonePlaceholder',
              )}
              error={!!errorCode || identifierFormatError != null}
            />
            <LoginPrimaryButton
              type="submit"
              disabled={!identifier.trim()}
              loading={isLoading}
              testId="login-continue-button"
            >
              {isLoading ? t('login.working') : t('login.continue')}
            </LoginPrimaryButton>
            {(identifierFormatError || errorMessage || skipRefusedOnIdentifier) && (
              <LoginErrorText>
                {identifierFormatError
                  ? t(
                      identifierFormatError === 'email'
                        ? 'login.invalidEmail'
                        : 'login.invalidPhone',
                    )
                  : errorMessage ?? t('ipcError.PRECONDITION_FAILED')}
              </LoginErrorText>
            )}
          </form>
          {loginState.canRetrySavedLogin && !isAddAccount && !identifierFormatError && !errorMessage && !skipRefusedOnIdentifier && (
            <LoginTextLink
              top={ERROR_TEXT.y}
              disabled={isLoading || localModePending}
              onClick={reset}
              testId="login-retry-saved-login"
            >
              {t('login.retry')}
            </LoginTextLink>
          )}
          {!isAddAccount && !hostNotStarted && enterLocalMode !== null ? (
            <LoginSkipEntry
              testId="login-skip-entry"
              disabled={isLoading || localModePending}
              onClick={() =>
                requireConsent(() => void openLocalMode(), { deferConsentPersist: true })
              }
            >
              {t('login.localModeEntry')}
            </LoginSkipEntry>
          ) : null}
        </LoginPanel>
        <LoginSocialRow count={providers.social.length + 1}>
          {providers.social.map((provider) => (
            <LoginSocialButton
              key={provider}
              testId={`login-social-${provider}`}
              label={t('login.socialButton', { provider: t(`login.social.${provider}`) })}
              isLoading={isLoading}
              variant={provider === 'apple' ? 'apple' : 'default'}
              onClick={() => {
                if (isLoading) return;
                requireConsent(
                  () =>
                    void dispatch({
                      type: 'start-browser',
                      kind: 'social',
                      providerOrConnectionId: provider,
                      label: t(`login.social.${provider}`),
                    }),
                );
              }}
            >
              <SocialProviderIcon provider={provider} />
            </LoginSocialButton>
          ))}
          <LoginSocialButton
            testId="login-social-sso"
            label={t('login.ssoEntry')}
            isLoading={isLoading}
            onClick={() => {
              if (isLoading || localModePendingRef.current) return;
              clearError();
              setSkipRefusedTarget(null);
              const nextHistory = getSsoOrgHistory();
              setSsoOrgHistory(nextHistory);
              if (!ssoOrg.trim()) setSsoOrg(nextHistory[0] ?? '');
              setSsoOrgHistoryOpen(false);
              setSsoOrgHistoryActiveIndex(-1);
              setSsoOrgMode(true);
            }}
          >
            <SsoGlyph />
          </LoginSocialButton>
        </LoginSocialRow>
        <LoginConsentRow
          checked={consentAccepted}
          onToggle={() => setConsentAccepted((prev) => !prev)}
          statement={t('login.consentStatement')}
          onOpenTerms={() => openLegalLink('terms')}
          onOpenPrivacy={() => openLegalLink('privacy')}
        />
      </>
    );
  };

  const renderSsoOrg = () => (
    <>
      <LoginPanel testId="login-panel-sso-org">
        <form onSubmit={submitSsoOrg} noValidate>
          <LoginBackButton
            disabled={isLoading}
            label={t('login.back')}
            onClick={() => {
              clearError();
              setSsoOrgHistoryOpen(false);
              setSsoOrgHistoryActiveIndex(-1);
              setSsoOrgMode(false);
            }}
          />
          <LoginTitleBlock title={t('login.ssoOrgTitle')} subtitle={t('login.ssoOrgSubtitle')} />
          <LoginInput
            autoFocus={ssoOrgHistory.length <= 1}
            disabled={isLoading}
            maxLength={253}
            autoComplete="off"
            value={ssoOrg}
            onChange={(value) => {
              setSsoOrg(value);
              setSsoOrgHistoryActiveIndex(-1);
            }}
            onFocus={openSsoOrgHistory}
            onClick={openSsoOrgHistory}
            onBlur={() => {
              setSsoOrgHistoryOpen(false);
              setSsoOrgHistoryActiveIndex(-1);
            }}
            onKeyDown={handleSsoOrgHistoryKeyDown}
            role="combobox"
            ariaControls="login-sso-org-history-list"
            ariaExpanded={ssoOrgHistoryOpen}
            ariaActiveDescendant={
              ssoOrgHistoryOpen && ssoOrgHistoryActiveIndex >= 0
                ? ssoOrgHistoryOptionId(ssoOrgHistoryActiveIndex)
                : undefined
            }
            placeholder={t('login.ssoOrgPlaceholder')}
            error={!!errorCode}
            testId="login-sso-org-input"
          />
          <span
            className="absolute line-clamp-2 text-center"
            style={{
              left: SSO_ORG_HINT.x,
              top: SSO_ORG_HINT.y,
              width: SSO_ORG_HINT.width,
              height: SSO_ORG_HINT.lineHeight * SSO_ORG_HINT.maxLines,
              lineHeight: `${SSO_ORG_HINT.lineHeight}px`,
              fontSize: SSO_ORG_HINT.fontSize,
              color: LOGIN_COLORS.secondaryText,
            }}
          >
            {t('login.ssoOrgHint')}
          </span>
          <LoginPrimaryButton
            type="submit"
            disabled={!ssoOrg.trim()}
            loading={isLoading}
            testId="login-sso-org-continue"
          >
            {isLoading ? t('login.working') : t('login.continue')}
          </LoginPrimaryButton>
          {errorMessage && <LoginErrorText>{errorMessage}</LoginErrorText>}
        </form>
      </LoginPanel>
      {ssoOrgHistoryOpen && ssoOrgHistory.length > 1 && (
        <LoginSsoOrgHistoryList
          entries={ssoOrgHistory}
          value={ssoOrg}
          activeIndex={ssoOrgHistoryActiveIndex}
          onActiveIndexChange={setSsoOrgHistoryActiveIndex}
          onSelect={selectSsoOrgHistory}
          listId="login-sso-org-history-list"
        />
      )}
    </>
  );

  const renderMethodChoice = () => {
    if (loginState?.step !== 'method-choice') return null;
    const ssoMethods = loginState.methods.filter((method) => method.type === 'sso');
    const emailAllowed =
      loginState.methods.some((method) => method.type === 'email_code') &&
      !ssoMethods.some((method) => method.ssoRequired) &&
      ssoMethods.length <= 1 &&
      !!loginState.email;
    const orgName = ssoMethods[0]?.orgName;
    const fromSsoOrg = !loginState.email;
    const firstRowTop = fromSsoOrg ? 148 : 158;
    const rowStep = 120;
    const subtitle = orgName
      ? loginState.email
        ? t('login.orgDetected', { email: loginState.email, org: orgName })
        : t('login.ssoOrgDetected', { org: orgName })
      : loginState.email;
    return (
      <LoginPanel testId="login-panel-method-choice">
        <LoginBackButton disabled={isLoading} label={t('login.back')} onClick={reset} />
        <LoginTitleBlock title={t('login.chooseMethod')} subtitle={subtitle} />
        {ssoMethods.map((method, index) => (
          <LoginMethodRow
            key={method.connectionId}
            testId={`login-method-sso-${method.connectionId}`}
            top={firstRowTop + index * rowStep}
            disabled={isLoading}
            title={t('login.enterpriseLogin')}
            subtitle={t('login.enterpriseVia', { name: method.connectionName || method.orgName })}
            onClick={() =>
              void dispatch({
                type: 'start-browser',
                kind: 'sso',
                providerOrConnectionId: method.connectionId,
                label: method.connectionName,
              })
            }
          />
        ))}
        {emailAllowed && (
          <LoginMethodRow
            testId="login-method-personal"
            icon="person"
            top={firstRowTop + ssoMethods.length * rowStep}
            disabled={isLoading}
            title={t('login.personalLogin')}
            subtitle={t('login.personalDesc')}
            onClick={() =>
              requireConsent(() => void dispatchRequestCode('email', loginState.email))
            }
          />
        )}
        {ssoMethods.some((method) => method.ssoRequired) && (
          <LoginTextLink variant="countdown" top={380} testId="login-sso-required-hint">
            {t('login.ssoRequired')}
          </LoginTextLink>
        )}
      </LoginPanel>
    );
  };

  const renderVerification = () => {
    if (loginState?.step !== 'verification-code') return null;
    const submit = (event: FormEvent) => {
      event.preventDefault();
      if (verificationCode.length !== 6) return;
      void dispatch({
        type: 'verify-code',
        kind: loginState.kind,
        identifier: loginState.identifier,
        code: verificationCode,
      });
    };
    return (
      <LoginPanel testId="login-panel-verification">
        <form onSubmit={submit} noValidate>
          <LoginBackButton disabled={isLoading} label={t('login.back')} onClick={reset} />
          <LoginTitleBlock
            title={t('login.enterCode')}
            subtitle={t('login.codeSentTo', { identifier: loginState.identifier })}
          />
          <LoginInput
            autoFocus
            center
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            disabled={isLoading}
            value={verificationCode}
            onChange={(next) => setVerificationCode(next.replace(/\D/g, ''))}
            placeholder={t('login.codePlaceholder')}
            error={!!errorCode}
          />
          {resendRemaining > 0 ? (
            <LoginTextLink variant="countdown" testId="login-resend-countdown">
              {t('login.resendCountdown', { n: resendRemaining })}
            </LoginTextLink>
          ) : (
            <LoginTextLink
              disabled={isLoading}
              testId="login-resend-link"
              onClick={() => void dispatchRequestCode(loginState.kind, loginState.identifier)}
            >
              {t('login.resendCode')}
            </LoginTextLink>
          )}
          <LoginPrimaryButton
            type="submit"
            disabled={verificationCode.length !== 6}
            loading={isLoading}
          >
            {isLoading ? t('login.verifying') : t('login.continue')}
          </LoginPrimaryButton>
          {errorMessage && <LoginErrorText>{errorMessage}</LoginErrorText>}
        </form>
      </LoginPanel>
    );
  };

  const renderSignupConfirmation = () => {
    if (loginState?.step !== 'signup-confirmation') return null;
    const social = loginState.channel !== 'email' && loginState.channel !== 'phone';
    const providerName = social
      ? t(`login.social.${loginState.channel}`, { defaultValue: loginState.channel })
      : '';
    const subtitle = social
      ? t('login.signup.subtitleSocial', { provider: providerName })
      : t('login.signup.subtitle', { target: loginState.targetMasked ?? '' });
    const createDesc =
      loginState.channel === 'email'
        ? t('login.signup.createDescEmail')
        : loginState.channel === 'phone'
          ? t('login.signup.createDescPhone')
          : t('login.signup.createDescSocial', { provider: providerName });
    return (
      <LoginPanel testId="login-panel-signup-confirmation">
        <LoginBackButton disabled={isLoading} label={t('login.back')} onClick={reset} />
        <LoginTitleBlock title={t('login.signup.title')} subtitle={subtitle} />
        <LoginMethodRow
          testId="login-signup-create"
          icon="person-add"
          top={158}
          disabled={isLoading}
          title={t('login.signup.create')}
          subtitle={createDesc}
          onClick={() => void dispatch({ type: 'confirm-signup' })}
        />
        {errorMessage && <LoginErrorText>{errorMessage}</LoginErrorText>}
      </LoginPanel>
    );
  };

  const renderAccountSelection = () => {
    if (loginState?.step !== 'account-selection') return null;
    const viewportHeight = PANEL.height - ACCOUNT_LIST.top - ACCOUNT_LIST.bottom;
    const contentHeight = Math.max(
      viewportHeight,
      ACCOUNT_LIST.rowTop +
        (loginState.accounts.length - 1) * ACCOUNT_LIST.rowStep +
        METHOD_ROW.height +
        ACCOUNT_LIST.bottomPadding,
    );
    return (
      <LoginPanel testId="login-panel-account-selection">
        <LoginBackButton disabled={isLoading} label={t('login.back')} onClick={reset} />
        <LoginTitleBlock
          title={t('login.chooseAccount')}
          subtitle={t('login.chooseAccountSubtitle')}
        />
        <div
          ref={accountListRef}
          data-testid="login-account-list"
          className="absolute left-0 overflow-x-hidden overscroll-contain"
          style={{
            top: ACCOUNT_LIST.top,
            width: PANEL.width,
            height: viewportHeight,
            overflowY: loginState.accounts.length > 3 ? 'auto' : 'hidden',
          }}
        >
          <div className="relative" style={{ height: contentHeight }}>
            {loginState.accounts.map((account, index) => (
              <LoginMethodRow
                key={account.id}
                top={ACCOUNT_LIST.rowTop + index * ACCOUNT_LIST.rowStep}
                disabled={isLoading}
                title={account.displayName}
                subtitle={
                  account.kind === 'org'
                    ? account.orgName || account.email || ''
                    : t('login.personalAccount')
                }
                logoUrl={account.kind === 'org' ? (account.orgLogoUrl ?? null) : null}
                onClick={() => void dispatch({ type: 'select-account', accountId: account.id })}
              />
            ))}
          </div>
        </div>
      </LoginPanel>
    );
  };

  const renderSsoVerification = () => {
    if (loginState?.step !== 'sso-verification') return null;
    const verify = (event: FormEvent) => {
      event.preventDefault();
      if (ssoVerificationCode.length !== 6) return;
      void dispatch({
        type: 'verify-sso-verification',
        code: ssoVerificationCode,
      });
    };
    return (
      <LoginPanel testId="login-panel-sso-verification">
        <form onSubmit={verify} noValidate>
          <LoginBackButton disabled={isLoading} label={t('login.cancel')} onClick={reset} />
          <LoginTitleBlock
            title={t('login.ssoVerificationTitle')}
            subtitle={t('login.ssoVerificationSubtitle', { target: loginState.targetMasked })}
          />
          {!loginState.codeRequested ? (
            <LoginPrimaryButton
              disabled={isLoading}
              loading={isLoading}
              onClick={() => void dispatch({ type: 'request-sso-verification-code' })}
              testId="login-sso-verification-send"
            >
              {isLoading ? t('login.working') : t('login.sendCode')}
            </LoginPrimaryButton>
          ) : (
            <>
              <LoginInput
                autoFocus
                center
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                disabled={isLoading}
                value={ssoVerificationCode}
                onChange={(next) => setSsoVerificationCode(next.replace(/\D/g, ''))}
                placeholder={t('login.codePlaceholder')}
                error={!!errorCode}
              />
              <LoginTextLink
                disabled={isLoading}
                testId="login-sso-verification-resend"
                onClick={() => void dispatch({ type: 'request-sso-verification-code' })}
              >
                {t('login.resendCode')}
              </LoginTextLink>
              <LoginPrimaryButton
                type="submit"
                disabled={ssoVerificationCode.length !== 6}
                loading={isLoading}
              >
                {isLoading ? t('login.verifying') : t('login.completeSignIn')}
              </LoginPrimaryButton>
            </>
          )}
          {errorMessage && <LoginErrorText>{errorMessage}</LoginErrorText>}
        </form>
      </LoginPanel>
    );
  };

  const renderBinding = () => {
    if (loginState?.step !== 'binding') return null;
    const contact = loginState.contact ?? bindingContact;
    const request = (event: FormEvent) => {
      event.preventDefault();
      if (!bindingContact.trim()) return;
      void dispatch({ type: 'request-binding-code', contact: bindingContact.trim() });
    };
    const verify = (event: FormEvent) => {
      event.preventDefault();
      if (!contact || bindingCode.length !== 6) return;
      void dispatch({ type: 'verify-binding', contact, code: bindingCode });
    };
    return (
      <LoginPanel testId="login-panel-binding">
        <form onSubmit={loginState.codeRequested ? verify : request} noValidate>
          <LoginBackButton disabled={isLoading} label={t('login.cancel')} onClick={reset} />
          <LoginTitleBlock
            title={t(`login.binding.${loginState.bindType}Title`)}
            subtitle={t(`login.binding.${loginState.bindType}Subtitle`)}
          />
          {!loginState.codeRequested ? (
            <>
              <LoginInput
                autoFocus
                type={loginState.bindType === 'email' ? 'email' : 'tel'}
                autoComplete={loginState.bindType === 'email' ? 'email' : 'tel'}
                disabled={isLoading}
                value={bindingContact}
                onChange={setBindingContact}
                placeholder={t(
                  loginState.bindType === 'email'
                    ? 'login.emailPlaceholder'
                    : 'login.phonePlaceholder',
                )}
                error={!!errorCode}
              />
              <LoginPrimaryButton
                type="submit"
                disabled={!bindingContact.trim()}
                loading={isLoading}
              >
                {isLoading ? t('login.working') : t('login.sendCode')}
              </LoginPrimaryButton>
            </>
          ) : (
            <>
              <LoginInput
                autoFocus
                center
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                disabled={isLoading}
                value={bindingCode}
                onChange={(next) => setBindingCode(next.replace(/\D/g, ''))}
                placeholder={t('login.codePlaceholder')}
                error={!!errorCode}
              />
              <LoginTextLink variant="countdown" testId="login-binding-sent-to">
                {t('login.codeSentTo', { identifier: contact })}
              </LoginTextLink>
              <LoginPrimaryButton
                type="submit"
                disabled={bindingCode.length !== 6}
                loading={isLoading}
              >
                {isLoading ? t('login.verifying') : t('login.completeSignIn')}
              </LoginPrimaryButton>
            </>
          )}
          {errorMessage && <LoginErrorText>{errorMessage}</LoginErrorText>}
        </form>
      </LoginPanel>
    );
  };

  const renderContent = (): { node: ReactNode; ssoOrgGroupY: boolean } => {
    const backToEntry = () => {
      if (localModePendingRef.current) return;
      setCredentialHelpOpen(false);
      clearError();
      setSkipRefusedTarget(null);
      setIdentifierFormatError(null);
      if (isAddAccount && onClose) onClose();
      else void dispatch({ type: 'back' });
    };
    if (hostUnavailableReason !== null && !(canStartHostRecoveryLogin && hostRecoveryLoginOpen)) {
      const keys = hostStartFailureMessageKeys(hostUnavailableReason, {
        hasMultipleAccounts: hostUnavailableHasMultipleAccounts,
      });
      return {
        ssoOrgGroupY: false,
        node: (
          <LoginPanel testId="login-panel-host-unavailable">
            <LoginTitleBlock
              subtitleMaxLines={6}
              title={t(keys.title)}
              subtitle={
                <>
                  {t(keys.body)}
                  {keys.action && (
                    <>
                      <br />
                      {t(keys.action)}
                    </>
                  )}
                </>
              }
            />
            {canStartHostRecoveryLogin && (
              <LoginPrimaryButton
                disabled={isLoading}
                loading={isLoading}
                onClick={() => {
                  setHostRecoveryLoginOpen(true);
                  if (!loginState || loginState.step === 'error') {
                    reset();
                  }
                }}
                testId="login-host-recovery-sign-in"
              >
                {t('login.signIn')}
              </LoginPrimaryButton>
            )}
          </LoginPanel>
        ),
      };
    }
    if (showRecoveringPanel) {
      const switchToManualLogin = () => {
        if (localModePendingRef.current) return;
        clearError();
        setSkipRefusedTarget(null);
        if (openManualLogin) {
          void openManualLogin();
        } else {
          void dispatch({ type: 'back' });
        }
      };
      return {
        ssoOrgGroupY: false,
        node: (
          <LoginPanel testId="login-panel-recovering">
            <LoginTitleBlock
              title={t(localSessionBlock ? 'login.localBlocked' : 'login.recoveringTitle')}
              subtitle={t(localSessionBlock === 'other-instance'
                ? 'login.quitOtherInstance'
                : localSessionBlock ? 'login.localRetry' : 'login.recoveringSubtitle')}
            />
            {(!localSessionBlock || isLoading) && (
              <LoginLoadingRing y={LOADING_RING.yBrowser} label={t('login.working')} />
            )}
            <LoginPrimaryButton
              disabled={isLoading || localModePending}
              onClick={reset}
              testId="login-recovering-retry"
            >
              {t(isLoading ? 'login.working' : 'login.retry')}
            </LoginPrimaryButton>
            <LoginTextLink
              top={ERROR_TEXT.y}
              disabled={localModePending}
              onClick={switchToManualLogin}
              testId="login-recovering-manual"
            >
              {t('login.signInAnotherWay')}
            </LoginTextLink>
          </LoginPanel>
        ),
      };
    }
    if (loginState?.step === 'error' || credentialStoreFailed || rateLimited || subagentBoundaryBlocked) {
      const httpStatus = loginState?.step === 'error' && loginState.code === 'INVALID_RESPONSE'
        ? loginState.httpStatus : undefined;
      const networkResponseFailed = Number.isInteger(httpStatus) && httpStatus! >= 400 && httpStatus! <= 599;
      const resumeForm = rateLimited && loginState !== null && !canLeaveProviderLoad;
      const ownershipMismatch =
        !credentialStoreFailed &&
        !rateLimited &&
        !subagentBoundaryBlocked &&
        (loginState?.step === 'error' ? loginState.code : errorCode) === 'LOGIN_OWNERSHIP_MISMATCH';
      const showHelpDialogAction = credentialStoreFailed || rateLimited || subagentBoundaryBlocked;
      const returnFromError = () => {
        if (localModePendingRef.current) return;
        if (isAddAccount && onClose) {
          backToEntry();
        } else if (credentialStoreFailed) {
          reset();
        } else if (resumeForm) {
          setCredentialHelpOpen(false);
          clearError();
        } else {
          backToEntry();
        }
      };
      return {
        ssoOrgGroupY: false,
        node: (
          <LoginPanel testId="login-panel-error">
            <LoginBackButton
              disabled={localModePending || (credentialStoreFailed && isLoading && !isAddAccount)}
              label={t('login.back')}
              onClick={returnFromError}
            />
            <LoginTitleBlock
              subtitleMaxLines={networkResponseFailed ? 6 : undefined}
              title={t(
                credentialStoreFailed
                  ? 'credentialStore.dialog.title'
                  : subagentBoundaryBlocked
                    ? 'login.subagentBoundary.title'
                    : ownershipMismatch
                      ? 'login.ownershipMismatch.title'
                      : 'login.unavailable',
              )}
              subtitle={
                ownershipMismatch
                  ? t('login.errors.LOGIN_OWNERSHIP_MISMATCH')
                  : subagentBoundaryBlocked
                    ? t('login.subagentBoundary.subtitle')
                    : rateLimited
                  ? typeof retryAt === 'number' &&
                    Number.isFinite(retryAt) &&
                    Math.abs(retryAt) <= 8.64e15
                    ? t('login.rateLimit.retryAt', {
                        time: new Date(retryAt).toLocaleString(i18n.language),
                      })
                    : t('login.rateLimit.unknownWait')
                  : networkResponseFailed
                    ? t('login.networkResponseHint')
                    : t(credentialStoreFailed ? 'login.savedLoginPreserved' : 'login.errors.fallback')
              }
            />
            {showHelpDialogAction && (
              <LoginTextLink
                disabled={isLoading}
                onClick={resumeForm ? returnFromError : reset}
                testId="login-credential-recheck"
              >
                {t(
                  resumeForm
                    ? 'login.back'
                    : subagentBoundaryBlocked
                      ? 'login.retry'
                      : 'credentialStore.recheck',
                )}
              </LoginTextLink>
            )}
            <LoginPrimaryButton
              disabled={isLoading}
              loading={isLoading}
              onClick={
                showHelpDialogAction ? () => setCredentialHelpOpen(true) : reset
              }
              testId="login-error-retry"
            >
              {isLoading
                ? t('login.working')
                : t(
                    showHelpDialogAction
                      ? 'credentialStore.banner.viewHelp'
                      : ownershipMismatch
                        ? 'login.ownershipMismatch.switchAccount'
                        : 'login.retry',
                  )}
            </LoginPrimaryButton>
            {!ownershipMismatch && (
              <LoginErrorText>
                {networkResponseFailed ? `HTTP ${httpStatus}` : t(
                  `login.errors.${
                    credentialStoreFailed
                      ? 'CREDENTIAL_STORE_UNAVAILABLE'
                      : subagentBoundaryBlocked
                        ? 'SUBAGENT_BOUNDARY_BLOCKED'
                        : loginState?.step === 'error'
                          ? loginState.code
                          : errorCode
                  }`,
                  {
                    defaultValue: t('login.errors.fallback'),
                  },
                )}
              </LoginErrorText>
            )}
          </LoginPanel>
        ),
      };
    }
    if (loginState?.step === 'entry') {
      return {
        ssoOrgGroupY: false,
        node: (
          <LoginPanel testId="login-panel-entry">
            {isLoading && (
              <LoginBackButton
                label={t('login.back')}
                disabled={localModePending}
                onClick={backToEntry}
              />
            )}
            <LoginTitleBlock title={t('login.title')} subtitle={t('login.subtitle')} />
            <LoginPrimaryButton loading={isLoading} onClick={reset} testId="login-entry-continue">
              {t(isLoading ? 'login.working' : 'login.continue')}
            </LoginPrimaryButton>
          </LoginPanel>
        ),
      };
    }
    if (!loginState) {
      return {
        ssoOrgGroupY: false,
        node: (
          <LoginPanel testId="login-panel-preparing">
            <LoginBackButton
              label={t('login.back')}
              disabled={localModePending}
              onClick={backToEntry}
            />
            <LoginTitleBlock title={t('login.preparing')} subtitle={t('login.preparingSubtitle')} />
            <LoginLoadingRing y={LOADING_RING.yPreparing} label={t('login.working')} />
          </LoginPanel>
        ),
      };
    }
    if (loginState.step === 'browser-redirect') {
      return {
        ssoOrgGroupY: false,
        node: (
          <LoginPanel testId="login-panel-browser-redirect">
            <LoginBackButton
              label={t('login.cancel')}
              onClick={() => void dispatch({ type: 'cancel-browser' })}
            />
            <LoginTitleBlock title={t('login.browserWaiting')} subtitle={loginState.label} />
            <LoginLoadingRing y={LOADING_RING.yBrowser} label={t('login.working')} />
          </LoginPanel>
        ),
      };
    }
    if (loginState.step === 'completed') return { node: null, ssoOrgGroupY: false };
    return {
      ssoOrgGroupY: loginState.step === 'identifier' && ssoOrgMode,
      node:
        renderIdentifier() ??
        renderMethodChoice() ??
        renderVerification() ??
        renderAccountSelection() ??
        renderSsoVerification() ??
        renderBinding() ??
        renderSignupConfirmation(),
    };
  };

  const { node, ssoOrgGroupY } = renderContent();
  if (loginState?.step === 'completed') return null;

  const panelHidden = !handoff.panelRevealed;
  const groupStyle: CSSProperties = {
    opacity: panelHidden ? 0 : 1,
    transform: panelHidden
      ? `translateY(${LOGIN_HANDOFF_TIMINGS.panelRisePx}px)`
      : 'translateY(0px)',
    pointerEvents: panelHidden ? 'none' : undefined,
    transition: handoff.isPlaying
      ? `opacity ${LOGIN_HANDOFF_TIMINGS.panelMs}ms ${LOGIN_HANDOFF_TIMINGS.panelEasing}, transform ${LOGIN_HANDOFF_TIMINGS.panelMs}ms ${LOGIN_HANDOFF_TIMINGS.panelEasing}`
      : undefined,
  };
  const skipRefusedOutsideForm = skipRefused && renderedPanel !== 'identifier';
  const loginFooter = showLocalModeFooter ? (
    <>
      <div className="flex items-center justify-center gap-3">
        <button
          data-testid="login-local-mode"
          type="button"
          disabled={localModePending}
          onClick={() =>
            requireConsent(() => void openLocalMode(), {
              deferConsentPersist: true,
            })
          }
          aria-describedby="login-local-mode-description"
          className="select-none rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-6 py-2.5 text-13 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] disabled:cursor-not-allowed disabled:opacity-60"
          style={{ minHeight: 40 }}
        >
          {localModePending ? t('login.localModeOpening') : t('login.localModeEntry')}
        </button>
      </div>
      {skipRefusedOutsideForm && (
        <span
          role="alert"
          className="mt-2 max-w-full text-12"
          style={{ lineHeight: `${LOGIN_LOCAL_MODE.descriptionLineHeight}px`, color: LOGIN_COLORS.errorFg }}
        >
          {t('ipcError.PRECONDITION_FAILED')}
        </span>
      )}
      <span
        id="login-local-mode-description"
        className="mt-2 line-clamp-2 max-w-full text-12 text-[var(--text-secondary)]"
        style={{ lineHeight: `${LOGIN_LOCAL_MODE.descriptionLineHeight}px` }}
      >
        {t('login.localModeDescription')}
      </span>
    </>
  ) : null;

  return (
    <div className="relative z-[9990] min-h-screen">
      <LoginStage
        ssoOrgGroupY={ssoOrgGroupY}
        groupStyle={groupStyle}
        footer={loginFooter}
        bottomReserve={panelBottomReserve}
      >
        {node}
      </LoginStage>
      <CredentialStoreHelpDialog
        open={credentialHelpOpen && (credentialStoreFailed || rateLimited || subagentBoundaryBlocked)}
        onOpenChange={setCredentialHelpOpen}
        reason={
          rateLimited
            ? 'rate-limit'
            : subagentBoundaryBlocked
              ? 'subagent-boundary'
              : 'credentials'
        }
      />
      {!isAddAccount && accountDeletionStatus && (
        <AccountDeletionStatusPanel
          status={accountDeletionStatus}
          onDismiss={
            accountDeletionStatus.status === 'completed'
              ? () => {
                  void clearAccountDeletionReceipt?.().catch(() => undefined);
                  setAccountDeletionStatus(null);
                }
              : undefined
          }
          style={{
            opacity: panelHidden ? 0 : 1,
            pointerEvents: panelHidden ? 'none' : undefined,
            transition: handoff.isPlaying
              ? `opacity ${LOGIN_HANDOFF_TIMINGS.panelMs}ms ${LOGIN_HANDOFF_TIMINGS.panelEasing}`
              : undefined,
          }}
        />
      )}
      <div
        data-testid="login-drag-bar"
        className="absolute left-0 top-0 z-40 flex w-full items-center justify-end"
        style={{ height: DRAG_BAR_HEIGHT, WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        {targetLabel ? (
          <span data-testid="cloud-login-target" className="pointer-events-none absolute left-1/2 max-w-[60%] -translate-x-1/2 truncate text-13" style={{ color: LOGIN_COLORS.secondaryText }}>
            {t('cloudSettings.onboarding.initialize')} · {targetLabel}
          </span>
        ) : null}
        {!isMac ? (
          <div
            className="flex h-full items-center"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <WindowControls onClose={intent === 'cloud-instance' ? onClose : undefined} />
          </div>
        ) : null}
      </div>
      {consentDialogOpen && (
        <LoginConsentDialog
          title={t('login.consentDialog.title')}
          body={t('login.consentDialog.body')}
          agreeLabel={t('login.consentDialog.agree')}
          disagreeLabel={t('login.consentDialog.disagree')}
          onAgree={agreeConsent}
          onDisagree={dismissConsent}
          onOpenTerms={() => openLegalLink('terms')}
          onOpenPrivacy={() => openLegalLink('privacy')}
        />
      )}
      {realmConfirmation && (
        <LoginConsentDialog
          title={t(
            realmConfirmation.personalLoginAvailable
              ? 'login.realmConsent.personalTitle'
              : 'login.realmConsent.title',
          )}
          body={t(
            realmConfirmation.personalLoginAvailable
              ? realmConfirmation.targetRegion === 'cn'
                ? 'login.realmConsent.personalBodyCn'
                : 'login.realmConsent.personalBodyGlobal'
              : realmConfirmation.targetRegion === 'cn'
                ? 'login.realmConsent.bodyCn'
                : 'login.realmConsent.bodyGlobal',
          )}
          agreeLabel={t(
            realmConfirmation.personalLoginAvailable
              ? 'login.realmConsent.enterpriseLogin'
              : 'login.realmConsent.agree',
          )}
          disagreeLabel={t(
            realmConfirmation.personalLoginAvailable
              ? 'login.realmConsent.continuePersonal'
              : 'login.realmConsent.disagree',
          )}
          onAgree={() => void dispatch({ type: 'confirm-sso-realm' })}
          onDisagree={() => void dispatch({ type: 'cancel-sso-realm' })}
          onOpenTerms={() => undefined}
          onOpenPrivacy={() => undefined}
        />
      )}
      {captchaChallenge && (
        <LoginCaptchaOverlay
          challengeBaseUrl={captchaChallenge.baseUrl}
          onResult={captchaChallenge.resolve}
        />
      )}
    </div>
  );
}

const SOCIAL_ICON_SRC: Record<SocialProvider, { light: string; dark: string }> = {
  apple: { light: appleIcon, dark: appleIconDark },
  google: { light: googleIcon, dark: googleIcon },
  wechat: { light: wechatIcon, dark: wechatIcon },
};

function SocialProviderIcon({ provider }: { provider: SocialProvider }) {
  const isDark = useIsDarkMode();
  return (
    <img
      src={SOCIAL_ICON_SRC[provider][isDark ? 'dark' : 'light']}
      alt=""
      aria-hidden
      draggable={false}
      className="h-full w-full object-contain"
    />
  );
}

function AccountDeletionStatusPanel({
  status,
  onDismiss,
  style,
}: {
  status: AccountDeletionStatus;
  onDismiss?: () => void;
  style?: CSSProperties;
}) {
  const { t } = useTranslation();
  const titleKey =
    status.status === 'pending'
      ? 'accountDeletion.status.pendingTitle'
      : status.status === 'processing'
        ? 'accountDeletion.status.processingTitle'
        : 'accountDeletion.status.completedTitle';
  const copyKey =
    status.status === 'pending'
      ? 'accountDeletion.status.pendingCopy'
      : status.status === 'processing'
        ? 'accountDeletion.status.processingCopy'
        : 'accountDeletion.status.completedCopy';

  const B = LOGIN_DELETION_BUBBLE;
  return (
    <div
      data-testid="login-deletion-bubble-scale"
      className="absolute left-1/2 z-30"
      style={{
        top: B.top * PANEL_FIXED_SCALE,
        width: B.width,
        maxWidth: `calc(${100 / PANEL_FIXED_SCALE}vw - ${24 / PANEL_FIXED_SCALE}px)`,
        transform: `translateX(-50%) scale(${PANEL_FIXED_SCALE})`,
        transformOrigin: 'top center',
        opacity: style?.opacity,
        pointerEvents: style?.pointerEvents,
        transition: style?.transition,
      }}
    >
      <section
        aria-label={t(titleKey)}
        className="w-full break-words border border-[var(--login-deletion-bubble-border)] bg-[var(--login-deletion-bubble-bg)] text-center"
        style={{
          borderRadius: B.radius,
          padding: B.padding,
          borderWidth: 1 / PANEL_FIXED_SCALE,
        }}
      >
        <h2
          className="font-normal text-[var(--login-control-text)]"
          style={{ fontSize: B.font, lineHeight: `${B.lineHeight}px` }}
        >
          {t(titleKey)}
        </h2>
        <p
          className="font-normal text-[var(--login-secondary-text)]"
          style={{
            fontSize: B.font,
            lineHeight: `${B.lineHeight}px`,
            marginTop: B.titleBodyGap,
          }}
        >
          {t(copyKey, {
            date: formatAccountDeletionDate(status.deleteAfter),
          })}
        </p>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            className={cn(
              'border-0 bg-transparent font-normal text-[var(--login-control-text)] underline',
              'hover:enabled:[color:var(--login-link-hover)] active:enabled:[color:var(--login-link-pressed)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
            )}
            style={{
              fontSize: B.font,
              lineHeight: `${B.lineHeight}px`,
              marginTop: B.bodyLinkGap - B.linkHitPadding,
              marginBottom: -B.linkHitPadding,
              paddingTop: B.linkHitPadding,
              paddingBottom: B.linkHitPadding,
              paddingLeft: B.padding,
              paddingRight: B.padding,
            }}
          >
            {t('accountDeletion.status.dismissButton')}
          </button>
        )}
      </section>
    </div>
  );
}

function formatAccountDeletionDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(appI18n.language, { dateStyle: 'medium' }).format(date);
}

function SsoGlyph() {
  const isDark = useIsDarkMode();
  return (
    <img
      src={isDark ? ssoIconDark : ssoIcon}
      alt=""
      aria-hidden
      draggable={false}
      className="h-full w-full object-contain"
    />
  );
}
