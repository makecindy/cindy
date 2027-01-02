import crypto from 'node:crypto';
import { bindLoginLeave, type LeaveCheck } from '../../../desktop/src/main/device-link/accountLeaveCore.js';
import { createServer } from 'node:http';
import {
  AuthApiError,
  discoverEmailLogin,
  discoverPersonalLoginOrganization,
  discoverSsoOrgRealm,
  reduceAuthFlow,
  ssoOrgDiscoveryToMethods,
  type AccountMembership,
  type AuthFlowState,
  type AuthMembership,
  type AuthRegion,
  type AuthTokenPair,
  type LoginMethod,
  type LoginOutcome,
  type ProviderConfig,
  type SocialProvider,
  type SsoOrgDiscovery,
} from '@cindy/auth-client';
import {
  loginPreparingErrorState,
  parseDesktopLoginAction,
  type DesktopLoginAction,
  type DesktopLoginActionResult,
  type DesktopLoginState,
} from '../../../desktop/src/shared/authIpc.ts';
import { LOGIN_CAPTCHA_PAGE_PATH } from '../../../desktop/src/shared/webviewPartition.ts';
import { closeAuthLoopbackServer, handleAuthLoopbackRequest } from '../../../desktop/src/main/authLoopbackCallback.ts';
import { assertHostSessionRegion } from './region-policy.ts';

const DEFAULT_BROWSER_AUTH_TIMEOUT_MS = 5 * 60_000;
const REFUSED_SESSION_LOGOUT_TIMEOUT_MS = 5_000;

export interface HostLoginAuthClient {
  getProviders(): Promise<ProviderConfig>;
  discover(email: string): Promise<LoginMethod[]>;
  discoverSsoOrg(org: string): Promise<SsoOrgDiscovery>;
  requestCode(kind: 'email' | 'phone', identifier: string, options?: { captchaToken?: string }): Promise<void>;
  verifyCode(kind: 'email' | 'phone', identifier: string, code: string): Promise<LoginOutcome>;
  buildAuthorizeUrl(options: {
    kind: 'social' | 'sso';
    providerOrConnectionId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
  }): string;
  exchangeAuthorizationCode(code: string, codeVerifier: string): Promise<LoginOutcome>;
  signup(signupTicket: string): Promise<LoginOutcome>;
  exchangeAccountMembership(accountToken: string, membershipId: string): Promise<AuthTokenPair>;
  selectAccount(loginTicket: string, accountId: string): Promise<LoginOutcome>;
  requestSsoVerificationCode(ticket: string): Promise<void>;
  verifySsoVerification(ticket: string, code: string): Promise<LoginOutcome>;
  requestBindingCode(ticket: string, bindType: 'email' | 'phone', contact: string): Promise<void>;
  verifyBinding(ticket: string, bindType: 'email' | 'phone', contact: string, code: string): Promise<LoginOutcome>;
  logout?(accessToken: string): Promise<void>;
}

export interface HostLoginFlowDeps {
  readonly buildRegion: AuthRegion;
  readonly isProfileHeld: () => boolean | Promise<boolean>;
  readonly createAuthClient: (realm: AuthRegion) => HostLoginAuthClient;
  readonly getEndpoints: (realm: AuthRegion) => {
    readonly authApiBaseUrl: string;
  };
  readonly openBrowser: (url: string) => Promise<void>;
  readonly completeLogin: (input: {
    checkSharedExecution?: () => void;
    outcome: Extract<LoginOutcome, { status: 'ok' }>;
    realm: AuthRegion;
    accountRefreshToken: string | null;
    memberships: readonly (AuthMembership | AccountMembership)[];
  }) => Promise<void>;
  readonly restoredNotice?: {
    startLogin(): {
      accept(outcome: LoginOutcome): void;
      commit(outcome: Extract<LoginOutcome, { status: 'ok' }>, realm: AuthRegion): void;
      cancel(): void;
    };
  };
  readonly generatePkce?: () => { codeVerifier: string; codeChallenge: string };
  readonly generateState?: () => string;
  readonly browserAuthTimeoutMs?: number;
  readonly now?: () => number;
  readonly log?: (level: 'info' | 'warn', message: string, fields?: Record<string, string | number | boolean>) => void;
}

const FLOW_TERMINAL_ERROR_CODES = new Set([
  'INVALID_LOGIN_TICKET',
  'INVALID_BIND_TICKET',
  'INVALID_SSO_VERIFICATION_TICKET',
  'INVALID_SIGNUP_TICKET',
  'INVALID_AUTH_CODE',
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
  'USER_CANCELLED',
]);

function defaultGeneratePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function listenOnLoopback(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      if (!addr || typeof addr !== 'object') {
        reject(new Error('loopback address unavailable'));
        return;
      }
      resolve(addr.port);
    });
  });
}

const FIXED_ERROR_CODE_RE = /^[A-Z0-9_]{2,64}$/;

function sanitizeCode(error: unknown): { code: string; status: number; retryAt?: number } {
  if (error instanceof AuthApiError) {
    const code = FIXED_ERROR_CODE_RE.test(error.code) ? error.code : 'AUTH_REQUEST_FAILED';
    return { code, status: error.statusCode, retryAt: error.retryAt };
  }
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    const rawCode = (error as { code: string }).code;
    if (FIXED_ERROR_CODE_RE.test(rawCode)) {
      const status = typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 409;
      return { code: rawCode, status };
    }
  }
  return { code: 'AUTH_REQUEST_FAILED', status: 0 };
}

function sanitizeLoginState(state: DesktopLoginState | null): DesktopLoginState | null {
  if (!state) return null;
  const meta: { retryAt?: number; httpStatus?: number } = {};
  if (typeof state.retryAt === 'number' && Number.isFinite(state.retryAt)) meta.retryAt = state.retryAt;
  if (typeof state.httpStatus === 'number' && Number.isInteger(state.httpStatus)) meta.httpStatus = state.httpStatus;

  switch (state.step) {
    case 'entry':
      return { step: 'entry', ...meta };
    case 'identifier':
      return { step: 'identifier', providers: state.providers, ...meta };
    case 'method-choice':
      return { step: 'method-choice', email: state.email, methods: state.methods, ...meta };
    case 'realm-confirmation':
      return {
        step: 'realm-confirmation',
        targetRegion: state.targetRegion,
        ...(state.email ? { email: state.email } : {}),
        ...(state.personalLoginAvailable ? { personalLoginAvailable: true } : {}),
        providers: state.providers,
        methods: state.methods,
        ...meta,
      };
    case 'verification-code':
      return { step: 'verification-code', kind: state.kind, identifier: state.identifier, ...meta };
    case 'browser-redirect':
      return { step: 'browser-redirect', label: state.label, ...meta };
    case 'account-selection':
      return { step: 'account-selection', accounts: state.accounts, ...meta };
    case 'sso-verification':
      return {
        step: 'sso-verification',
        channel: state.channel,
        targetMasked: state.targetMasked,
        ...('codeSent' in state && state.codeSent ? { codeSent: true } : {}),
        ...meta,
      } as DesktopLoginState;
    case 'binding':
      return {
        step: 'binding',
        bindType: state.bindType,
        ...(state.contact ? { contact: state.contact } : {}),
        ...('codeSent' in state && state.codeSent ? { codeSent: true } : {}),
        ...meta,
      } as DesktopLoginState;
    case 'signup-confirmation':
      return {
        step: 'signup-confirmation',
        ...('identifier' in state && typeof state.identifier === 'string' ? { identifier: state.identifier } : {}),
        ...('kind' in state && typeof state.kind === 'string' ? { kind: state.kind } : {}),
        ...meta,
      } as DesktopLoginState;
    case 'completed':
      return { step: 'completed', membership: state.membership, ...meta };
    case 'error':
      return {
        step: 'error',
        code: state.code,
        recoverTo: state.recoverTo,
        ...meta,
      };
    default:
      return loginPreparingErrorState('AUTH_REQUEST_FAILED');
  }
}

export function createHostLoginFlow(deps: HostLoginFlowDeps) {
  const timeoutMs = deps.browserAuthTimeoutMs ?? DEFAULT_BROWSER_AUTH_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const genPkce = deps.generatePkce ?? defaultGeneratePkce;
  const genState = deps.generateState ?? (() => crypto.randomUUID());

  let flowEpoch = 0;
  let beginSequence = 0;
  let boundVersion = 0;
  let previewRevision = 0;
  let leaveCheck: ReturnType<typeof bindLoginLeave> | undefined;
  let commitSealedEpoch: number | null = null;
  let activeActionEpoch: number | null = null;
  let lastActivityAt: number | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  let loginFlowState: (AuthFlowState & { retryAt?: number; httpStatus?: number }) | null = null;
  let providerConfig: ProviderConfig | null = null;
  let providersFlight: { epoch: number; promise: Promise<DesktopLoginState> } | null = null;
  let pendingAuthRealm: AuthRegion | null = null;
  let discoveredMethods: LoginMethod[] = [];
  let handledLoginEmail: string | null = null;

  let pendingAccountToken: string | null = null;
  let pendingAccountRefreshToken: string | null = null;
  let pendingAccountMemberships: (AuthMembership | AccountMembership)[] = [];
  let pendingLoginTicket: string | null = null;
  let pendingBindTicket: string | null = null;
  let pendingSsoVerificationTicket: string | null = null;
  let pendingSignupTicket: string | null = null;
  let pendingPersonalLogin: { outcome: Extract<LoginOutcome, { status: 'ok' }>; realm: AuthRegion } | null = null;
  let activeRestoredNotice: {
    epoch: number;
    attempt: ReturnType<NonNullable<HostLoginFlowDeps['restoredNotice']>['startLogin']>;
  } | null = null;

  let activeBrowserCancel: (() => void) | null = null;

  function clearRestoredNotice(): void {
    const current = activeRestoredNotice;
    activeRestoredNotice = null;
    try { current?.attempt.cancel(); } catch { }
  }

  function ensureRestoredNotice(expectedEpoch: number) {
    if (!deps.restoredNotice) return null;
    if (activeRestoredNotice?.epoch === expectedEpoch) return activeRestoredNotice.attempt;
    clearRestoredNotice();
    const attempt = deps.restoredNotice.startLogin();
    activeRestoredNotice = { epoch: expectedEpoch, attempt };
    return attempt;
  }

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function touchActivity(): void {
    lastActivityAt = now();
    clearIdleTimer();
    if (commitSealedEpoch !== null || activeBrowserCancel !== null) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      expireIfIdle();
    }, timeoutMs + 1);
    idleTimer.unref?.();
  }

  function clearSecrets(): void {
    clearIdleTimer();
    clearRestoredNotice();
    pendingAccountToken = null;
    pendingAccountRefreshToken = null;
    pendingAccountMemberships = [];
    pendingLoginTicket = null;
    pendingBindTicket = null;
    pendingSsoVerificationTicket = null;
    pendingSignupTicket = null;
    pendingPersonalLogin = null;
    handledLoginEmail = null;
    discoveredMethods = [];
    pendingAuthRealm = null;
  }

  function cancelActiveBrowser(): void {
    const cancel = activeBrowserCancel;
    activeBrowserCancel = null;
    try { cancel?.(); } catch { }
  }

  function isCommitSealed(): boolean {
    return commitSealedEpoch !== null;
  }

  function flowCurrent(epoch: number) {
    return flowEpoch === epoch && (!leaveCheck || leaveCheck.epoch !== epoch || leaveCheck.current());
  }

  function acceptsDocument(source?: AbortSignal) {
    return !leaveCheck || leaveCheck.epoch !== flowEpoch || leaveCheck.accepts(source);
  }

  function assertFlowCurrent(expectedEpoch: number): void {
    if (!flowCurrent(expectedEpoch)) {
      throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Login flow was superseded');
    }
  }

  function expireIfIdle(): void {
    if (commitSealedEpoch !== null || activeBrowserCancel !== null) return;
    if (lastActivityAt !== null && now() - lastActivityAt > timeoutMs) {
      if (leaveCheck) flowEpoch++;
      leaveCheck = undefined;
      clearSecrets();
      loginFlowState = null;
      lastActivityAt = null;
    }
  }

  async function endRefusedSession(client: HostLoginAuthClient, accessToken: string | undefined): Promise<void> {
    if (!accessToken || typeof client.logout !== 'function') return;
    const timer = setTimeout(() => undefined, REFUSED_SESSION_LOGOUT_TIMEOUT_MS);
    timer.unref?.();
    try {
      await Promise.race([
        client.logout(accessToken),
        new Promise<void>((resolve) => setTimeout(resolve, REFUSED_SESSION_LOGOUT_TIMEOUT_MS).unref?.()),
      ]);
    } catch {
      deps.log?.('warn', 'host login refused-session revoke failed', { stage: 'revoke' });
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadProviders(
    expectedEpoch: number,
    options?: { forceReplace?: boolean },
  ): Promise<DesktopLoginState> {
    const revision = previewRevision;
    const forceReplace = options?.forceReplace === true;
    if (!forceReplace && providersFlight && providersFlight.epoch === expectedEpoch) {
      return providersFlight.promise;
    }
    const run = (async (): Promise<DesktopLoginState> => {
      const client = deps.createAuthClient(deps.buildRegion);
      const providers = await client.getProviders();
      assertFlowCurrent(expectedEpoch);
      if (revision !== previewRevision) throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Login changed');
      if (!forceReplace && loginFlowState) {
        return loginFlowState;
      }
      providerConfig = providers;
      clearSecrets();
      loginFlowState = reduceAuthFlow(null, { type: 'providers-loaded', providers });
      touchActivity();
      return loginFlowState;
    })().finally(() => {
      if (providersFlight?.promise === run) providersFlight = null;
    });
    if (!forceReplace) {
      providersFlight = { epoch: expectedEpoch, promise: run };
    }
    return run;
  }

  async function discoverOrgRealm(
    org: string,
    expectedEpoch: number,
    options?: { allowPartialSuccess?: boolean },
  ): Promise<SsoOrgDiscovery> {
    const clients = {
      cn: deps.createAuthClient('cn'),
      global: deps.createAuthClient('global'),
    };
    const selected = await discoverSsoOrgRealm(org, clients, options);
    assertFlowCurrent(expectedEpoch);
    return { ...selected.discovery, region: selected.region };
  }

  async function runBrowserAuthorization(
    client: HostLoginAuthClient,
    realm: AuthRegion,
    params: { kind: 'social' | 'sso'; providerOrConnectionId: string; codeChallenge: string; state: string },
    signal: AbortSignal,
  ): Promise<{ code: string } | { error: string }> {
    const { authApiBaseUrl } = deps.getEndpoints(realm);
    const server = createServer();
    const port = await listenOnLoopback(server);
    const redirectUri = `http://127.0.0.1:${port}/auth/callback`;
    const authorizeUrl = client.buildAuthorizeUrl({
      kind: params.kind,
      providerOrConnectionId: params.providerOrConnectionId,
      redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
    });

    return await new Promise<{ code: string } | { error: string }>((resolve) => {
      let settled = false;
      const finish = (outcome: { code: string } | { error: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        closeAuthLoopbackServer(server);
        resolve(outcome);
      };
      const onAbort = () => finish({ error: 'USER_CANCELLED' });
      const timer = setTimeout(() => finish({ error: 'AUTH_TIMEOUT' }), timeoutMs);
      timer.unref?.();
      if (signal.aborted) {
        finish({ error: 'USER_CANCELLED' });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      server.on('request', (req, res) => {
        const result = handleAuthLoopbackRequest(req, res, { state: params.state, authApiBaseUrl });
        if (result) finish(result);
      });

      void deps.openBrowser(authorizeUrl).catch(() => {
        finish({ error: 'BROWSER_OPEN_FAILED' });
      });
    });
  }

  async function commitOutcome(
    outcome: Extract<LoginOutcome, { status: 'ok' }>,
    realm: AuthRegion,
    expectedEpoch: number,
  ): Promise<AuthFlowState> {
    const client = deps.createAuthClient(realm);
    if (!flowCurrent(expectedEpoch)) {
      await endRefusedSession(client, outcome.accessToken);
      assertFlowCurrent(expectedEpoch);
    }
    if (await deps.isProfileHeld()) {
      await endRefusedSession(client, outcome.accessToken);
      throw new AuthApiError('HOST_PROFILE_IN_USE_BY_DESKTOP', 409, 'Profile is in use by desktop');
    }
    if (!flowCurrent(expectedEpoch)) {
      await endRefusedSession(client, outcome.accessToken);
      assertFlowCurrent(expectedEpoch);
    }
    try {
      assertHostSessionRegion({
        packageRegion: deps.buildRegion,
        sessionRealm: realm,
        membershipKind: outcome.membership.kind,
      });
    } catch {
      await endRefusedSession(client, outcome.accessToken);
      throw new AuthApiError('REGION_MISMATCH', 409, 'Region mismatch');
    }

    commitSealedEpoch = expectedEpoch;
    clearIdleTimer();
    const restoredNoticeAttempt = ensureRestoredNotice(expectedEpoch);
    try {
      const accountRefreshToken = outcome.accountRefreshToken ?? pendingAccountRefreshToken;
      const memberships = pendingAccountMemberships.length > 0 ? pendingAccountMemberships : [outcome.membership];
      const checkSharedExecution = leaveCheck?.epoch === expectedEpoch ? leaveCheck.check : undefined;
      await deps.completeLogin({
        ...(checkSharedExecution && { checkSharedExecution }),
        outcome,
        realm,
        accountRefreshToken,
        memberships,
      });
      leaveCheck = undefined;
      activeRestoredNotice = null;
      try { restoredNoticeAttempt?.commit(outcome, realm); } catch { }
      commitSealedEpoch = null;
      clearSecrets();
      loginFlowState = reduceAuthFlow(loginFlowState, { type: 'outcome', outcome });
      touchActivity();
      return loginFlowState;
    } catch (error) {
      clearRestoredNotice();
      await endRefusedSession(client, outcome.accessToken);
      throw error;
    } finally {
      if (leaveCheck?.epoch === expectedEpoch) leaveCheck.invalidate();
      commitSealedEpoch = null;
    }
  }

  async function finishFreshLogin(
    outcome: Extract<LoginOutcome, { status: 'ok' }>,
    expectedEpoch: number,
    outcomeRealm: AuthRegion,
  ): Promise<AuthFlowState> {
    if (!flowCurrent(expectedEpoch)) {
      await endRefusedSession(deps.createAuthClient(outcomeRealm), outcome.accessToken);
      assertFlowCurrent(expectedEpoch);
    }
    const realm = pendingAuthRealm ?? outcomeRealm;
    const discovery = await discoverPersonalLoginOrganization(outcome.membership, {
      handledEmail: handledLoginEmail,
      discoverOrganization: (domain) => discoverOrgRealm(domain, expectedEpoch, { allowPartialSuccess: true }),
    });
    if (!flowCurrent(expectedEpoch)) {
      await endRefusedSession(deps.createAuthClient(realm), outcome.accessToken);
      assertFlowCurrent(expectedEpoch);
    }
    if (discovery && providerConfig) {
      pendingPersonalLogin = { outcome, realm };
      discoveredMethods = [];
      loginFlowState = reduceAuthFlow(loginFlowState, {
        type: 'realm-switch-required',
        targetRegion: discovery.region,
        personalLoginAvailable: true,
        providers: providerConfig,
        methods: ssoOrgDiscoveryToMethods(discovery),
      });
      touchActivity();
      return loginFlowState;
    }
    return commitOutcome(outcome, realm, expectedEpoch);
  }

  async function acceptOutcome(
    outcome: LoginOutcome,
    expectedEpoch: number,
    outcomeRealm: AuthRegion,
  ): Promise<AuthFlowState> {
    if (!flowCurrent(expectedEpoch)) {
      if (outcome.status === 'ok') {
        await endRefusedSession(deps.createAuthClient(outcomeRealm), outcome.accessToken);
      }
      assertFlowCurrent(expectedEpoch);
    }
    pendingAccountToken = outcome.status === 'select_account' ? (outcome.accountToken ?? null) : null;
    pendingAccountRefreshToken =
      outcome.status === 'ok' || outcome.status === 'select_account'
        ? (outcome.accountRefreshToken ?? null)
        : null;
    pendingAccountMemberships =
      outcome.status === 'select_account'
        ? outcome.accounts
        : outcome.status === 'ok'
          ? [outcome.membership]
          : [];

    if (outcome.status === 'ok' || outcome.status === 'select_account') {
      ensureRestoredNotice(expectedEpoch)?.accept(outcome);
    }

    if (outcome.status === 'ok') {
      return finishFreshLogin(outcome, expectedEpoch, outcomeRealm);
    }

    pendingSignupTicket = null;
    if (outcome.status === 'select_account') {
      pendingLoginTicket = outcome.loginTicket;
      pendingBindTicket = null;
      pendingSsoVerificationTicket = null;
    } else if (outcome.status === 'binding_required') {
      pendingBindTicket = outcome.bindTicket;
      pendingLoginTicket = null;
      pendingSsoVerificationTicket = null;
    } else if (outcome.status === 'signup_required') {
      pendingSignupTicket = outcome.signupTicket;
      pendingLoginTicket = null;
      pendingBindTicket = null;
      pendingSsoVerificationTicket = null;
    } else {
      pendingSsoVerificationTicket = outcome.verificationTicket;
      pendingLoginTicket = null;
      pendingBindTicket = null;
    }
    loginFlowState = reduceAuthFlow(loginFlowState, { type: 'outcome', outcome });
    touchActivity();
    return loginFlowState;
  }

  async function begin(checkSharedExecution?: LeaveCheck): Promise<DesktopLoginActionResult> {
    if (leaveCheck?.current() && !acceptsDocument(checkSharedExecution?.source))
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    const sequence = ++beginSequence;
    const startingEpoch = flowEpoch;
    const startingRevision = previewRevision;
    if (await deps.isProfileHeld()) {
      return { success: false, code: 'HOST_PROFILE_IN_USE_BY_DESKTOP', state: null };
    }
    if (sequence !== beginSequence || startingEpoch !== flowEpoch || startingRevision !== previewRevision || commitSealedEpoch !== null) {
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    }
    checkSharedExecution?.();
    flowEpoch += 1;
    const expectedEpoch = flowEpoch;
    leaveCheck = checkSharedExecution && bindLoginLeave(expectedEpoch, checkSharedExecution);
    if (checkSharedExecution?.source) boundVersion++;
    providersFlight = null;
    cancelActiveBrowser();
    clearSecrets();
    loginFlowState = null;
    try {
      const state = await loadProviders(expectedEpoch, { forceReplace: true });
      assertFlowCurrent(expectedEpoch);
      if (startingRevision !== previewRevision) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      return { success: true, state: sanitizeLoginState(state)! };
    } catch (error) {
      if (startingRevision !== previewRevision || !flowCurrent(expectedEpoch)) {
        return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      }
      const { code, status, retryAt } = sanitizeCode(error);
      previewRevision++;
      leaveCheck?.invalidate();
      deps.log?.('warn', 'host login begin failed', { stage: 'begin', code, status });
      const errState = loginPreparingErrorState(code, retryAt, code === 'INVALID_RESPONSE' ? status : undefined);
      if (checkSharedExecution?.source) cancel();
      else loginFlowState = errState;
      return { success: false, code, state: sanitizeLoginState(errState), ...(retryAt !== undefined ? { retryAt } : {}) };
    }
  }

  async function getState(source?: AbortSignal): Promise<DesktopLoginActionResult> {
    const ingress = flowEpoch;
    const revision = previewRevision;
    const legacy = boundVersion === 0 && !source;
    const valid = () => flowEpoch === ingress && previewRevision === revision && acceptsDocument(source);
    if (!valid()) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    expireIfIdle();
    let held;
    try { held = await deps.isProfileHeld(); }
    catch (error) {
      if (!valid()) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      throw error;
    }
    if (!valid()) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    if (held) {
      return { success: false, code: 'HOST_PROFILE_IN_USE_BY_DESKTOP', state: null };
    }
    if (loginFlowState) {
      return { success: true, state: sanitizeLoginState(loginFlowState)! };
    }
    const expectedEpoch = flowEpoch;
    try {
      const state = await loadProviders(expectedEpoch);
      if (!valid()) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      return { success: true, state: sanitizeLoginState(state)! };
    } catch (error) {
      if (!valid()) {
        return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: legacy && !boundVersion ? sanitizeLoginState(loginFlowState) : null };
      }
      const { code, status, retryAt } = sanitizeCode(error);
      deps.log?.('warn', 'host login state load failed', { stage: 'state', code, status });
      const errState = loginPreparingErrorState(code, retryAt, code === 'INVALID_RESPONSE' ? status : undefined);
      loginFlowState = errState;
      return { success: false, code, state: sanitizeLoginState(errState), ...(retryAt !== undefined ? { retryAt } : {}) };
    }
  }

  function getCaptchaChallengeUrl(): string {
    const base = deps.getEndpoints(deps.buildRegion).authApiBaseUrl.replace(/\/$/u, '');
    return `${base}${LOGIN_CAPTCHA_PAGE_PATH}`;
  }

  function cancelForDocument(source: AbortSignal | undefined, beforeCancel: () => void) {
    if (!acceptsDocument(source)) throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Login changed');
    beforeCancel();
    return cancel();
  }

  function cancel(): { cancelled: boolean; sealed?: boolean } {
    if (commitSealedEpoch !== null) {
      deps.log?.('info', 'host login cancel ignored after commit sealed', { stage: 'cancel' });
      return { cancelled: false, sealed: true };
    }
    leaveCheck = undefined;
    flowEpoch += 1;
    providersFlight = null;
    cancelActiveBrowser();
    clearSecrets();
    loginFlowState = null;
    lastActivityAt = null;
    return { cancelled: true };
  }

  async function dispatchAction(rawAction: unknown, source?: AbortSignal): Promise<DesktopLoginActionResult> {
    const ingress = flowEpoch;
    const revision = previewRevision;
    if (!acceptsDocument(source)) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    const held = await deps.isProfileHeld();
    if (ingress !== flowEpoch || revision !== previewRevision || !acceptsDocument(source)) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    if (held) {
      return { success: false, code: 'HOST_PROFILE_IN_USE_BY_DESKTOP', state: null };
    }
    expireIfIdle();
    if (ingress !== flowEpoch) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    const action = parseDesktopLoginAction(rawAction);
    if (!action) {
      return { success: false, code: 'INVALID_AUTH_ACTION', state: sanitizeLoginState(loginFlowState) };
    }

    if (commitSealedEpoch !== null) {
      return { success: false, code: 'LOGIN_BUSY', state: sanitizeLoginState(loginFlowState) };
    }

    if (action.type === 'cancel-browser') {
      if (leaveCheck) clearSecrets();
      leaveCheck = undefined;
      flowEpoch += 1;
      cancelActiveBrowser();
      if (providerConfig) {
        loginFlowState = reduceAuthFlow(loginFlowState, { type: 'providers-loaded', providers: providerConfig });
        touchActivity();
      }
      return { success: true, state: sanitizeLoginState(loginFlowState) ?? { step: 'entry' } };
    }

    if (action.type === 'back') {
      leaveCheck = undefined;
      flowEpoch += 1;
      cancelActiveBrowser();
      if (providerConfig) {
        clearSecrets();
        loginFlowState = reduceAuthFlow(null, { type: 'providers-loaded', providers: providerConfig });
        touchActivity();
        return { success: true, state: sanitizeLoginState(loginFlowState)! };
      }
      return begin();
    }

    if (activeActionEpoch === flowEpoch) {
      return { success: false, code: 'LOGIN_BUSY', state: sanitizeLoginState(loginFlowState) };
    }

    const actionEpoch = flowEpoch;
    activeActionEpoch = actionEpoch;
    const stateBeforeAction = loginFlowState?.step === 'error' ? null : loginFlowState;
    const startsBuildRealmFlow =
      action.type === 'discover' ||
      action.type === 'request-code' ||
      action.type === 'verify-code' ||
      (action.type === 'start-browser' && action.kind === 'social');
    const loginRealm = startsBuildRealmFlow ? deps.buildRegion : (pendingAuthRealm ?? deps.buildRegion);
    const client = deps.createAuthClient(loginRealm);

    try {
      if (action.type === 'reset') {
        previewRevision++;
        leaveCheck?.invalidate();
        providersFlight = null;
        const state = await loadProviders(actionEpoch, { forceReplace: true });
        return { success: true, state: sanitizeLoginState(state)! };
      }

      if (action.type === 'confirm-sso-realm') {
        const confirmation = loginFlowState;
        if (
          confirmation?.step !== 'realm-confirmation' ||
          (confirmation.personalLoginAvailable ? !pendingPersonalLogin : pendingAuthRealm !== confirmation.targetRegion)
        ) {
          throw new AuthApiError('INVALID_AUTH_ACTION', 400, 'No enterprise region switch waiting');
        }
        if (confirmation.personalLoginAvailable) {
          clearSecrets();
          pendingAuthRealm = confirmation.targetRegion;
        }
        discoveredMethods = confirmation.methods;
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'discovery-loaded',
          email: confirmation.email ?? '',
          methods: confirmation.methods,
        });
        touchActivity();
        return { success: true, state: sanitizeLoginState(loginFlowState)! };
      }

      if (action.type === 'cancel-sso-realm') {
        const confirmation = loginFlowState;
        if (confirmation?.step !== 'realm-confirmation') {
          throw new AuthApiError('INVALID_AUTH_ACTION', 400, 'No enterprise region switch waiting');
        }
        if (confirmation.personalLoginAvailable) {
          const personal = pendingPersonalLogin;
          if (!personal) throw new AuthApiError('INVALID_AUTH_ACTION', 400, 'Personal login unavailable');
          pendingPersonalLogin = null;
          const state = await commitOutcome(personal.outcome, personal.realm, actionEpoch);
          return { success: true, state: sanitizeLoginState(state)! };
        }
        pendingAuthRealm = null;
        discoveredMethods = [];
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'providers-loaded',
          providers: confirmation.providers,
        });
        touchActivity();
        return { success: true, state: sanitizeLoginState(loginFlowState)! };
      }

      if (!providerConfig) await loadProviders(actionEpoch);
      assertFlowCurrent(actionEpoch);
      if (startsBuildRealmFlow && action.type !== 'request-code') pendingAuthRealm = loginRealm;
      if (action.type === 'start-browser' && action.kind === 'social') handledLoginEmail = null;

      if (action.type === 'discover') {
        discoveredMethods = [];
        const { email, methods, region } = await discoverEmailLogin(action.email, {
          buildRegion: deps.buildRegion,
          discoverOrganization: (domain) => discoverOrgRealm(domain, actionEpoch),
          discoverPersonal: (emailInput) => client.discover(emailInput),
        });
        assertFlowCurrent(actionEpoch);
        handledLoginEmail = email;
        pendingAuthRealm = region;
        if (region !== deps.buildRegion && providerConfig) {
          loginFlowState = reduceAuthFlow(loginFlowState, {
            type: 'realm-switch-required',
            targetRegion: region,
            email,
            providers: providerConfig,
            methods,
          });
          touchActivity();
          return { success: true, state: sanitizeLoginState(loginFlowState)! };
        }
        discoveredMethods = methods;
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'discovery-loaded',
          email,
          methods: discoveredMethods,
        });
        touchActivity();
        return { success: true, state: sanitizeLoginState(loginFlowState)! };
      }

      if (action.type === 'discover-sso-org') {
        const discovery = await discoverOrgRealm(action.org.trim().toLowerCase(), actionEpoch, { allowPartialSuccess: true });
        const methods = ssoOrgDiscoveryToMethods(discovery);
        pendingAuthRealm = discovery.region;
        if (discovery.region !== deps.buildRegion && providerConfig) {
          discoveredMethods = [];
          loginFlowState = reduceAuthFlow(loginFlowState, {
            type: 'realm-switch-required',
            targetRegion: discovery.region,
            providers: providerConfig,
            methods,
          });
          touchActivity();
          return { success: true, state: sanitizeLoginState(loginFlowState)! };
        }
        discoveredMethods = methods;
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'discovery-loaded',
          email: '',
          methods: discoveredMethods,
        });
        touchActivity();
        return { success: true, state: sanitizeLoginState(loginFlowState)! };
      }

      if (action.type === 'request-code') {
        if (action.kind === 'phone' && !providerConfig?.phone) {
          throw new AuthApiError('PHONE_LOGIN_DISABLED', 400, 'Phone login is disabled');
        }
        await client.requestCode(action.kind, action.identifier, { captchaToken: action.captchaToken });
        assertFlowCurrent(actionEpoch);
        pendingAuthRealm = deps.buildRegion;
        discoveredMethods = [];
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'code-requested',
          kind: action.kind,
          identifier: action.identifier,
        });
        touchActivity();
        return { success: true, state: sanitizeLoginState(loginFlowState)! };
      }

      if (action.type === 'verify-code') {
        const outcome = await client.verifyCode(action.kind, action.identifier, action.code);
        return { success: true, state: sanitizeLoginState(await acceptOutcome(outcome, actionEpoch, loginRealm))! };
      }

      if (action.type === 'start-browser') {
        if (action.kind === 'social') {
          const provider = action.providerOrConnectionId as SocialProvider;
          if (!providerConfig?.social.includes(provider)) {
            throw new AuthApiError('SOCIAL_PROVIDER_DISABLED', 400, 'Provider is disabled');
          }
        } else if (
          !discoveredMethods.some(
            (m) => m.type === 'sso' && m.connectionId === action.providerOrConnectionId,
          )
        ) {
          throw new AuthApiError('CONNECTION_NOT_FOUND', 404, 'SSO connection is unavailable');
        }

        const { codeVerifier, codeChallenge } = genPkce();
        const state = genState();
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'browser-started',
          label: action.label,
        });
        lastActivityAt = now();
        clearIdleTimer();
        const cancellation = new AbortController();
        const myBrowserCancel = () => cancellation.abort();
        cancelActiveBrowser();
        activeBrowserCancel = myBrowserCancel;
        try {
          const callback = await runBrowserAuthorization(
            client,
            loginRealm,
            {
              kind: action.kind,
              providerOrConnectionId: action.providerOrConnectionId,
              codeChallenge,
              state,
            },
            leaveCheck?.source ? AbortSignal.any([cancellation.signal, leaveCheck.source]) : cancellation.signal,
          );
          assertFlowCurrent(actionEpoch);
          if ('error' in callback) {
            throw new AuthApiError(callback.error, 0, 'Browser authorization did not complete');
          }
          const outcome = await client.exchangeAuthorizationCode(callback.code, codeVerifier);
          return { success: true, state: sanitizeLoginState(await acceptOutcome(outcome, actionEpoch, loginRealm))! };
        } finally {
          if (activeBrowserCancel === myBrowserCancel) {
            activeBrowserCancel = null;
          }
          if (loginFlowState && commitSealedEpoch === null && flowEpoch === actionEpoch) {
            touchActivity();
          }
        }
      }

      if (action.type === 'confirm-signup') {
        const signupTicket = pendingSignupTicket;
        if (!signupTicket || loginFlowState?.step !== 'signup-confirmation') {
          throw new AuthApiError('INVALID_SIGNUP_TICKET', 401, 'Missing signup ticket');
        }
        const outcome = await deps.createAuthClient(deps.buildRegion).signup(signupTicket);
        return {
          success: true,
          state: sanitizeLoginState(await acceptOutcome(outcome, actionEpoch, deps.buildRegion))!,
        };
      }

      if (action.type === 'select-account') {
        const accountToken = pendingAccountToken;
        if (accountToken) {
          const pair = await client.exchangeAccountMembership(accountToken, action.accountId);
          if (!flowCurrent(actionEpoch)) {
            await endRefusedSession(deps.createAuthClient(loginRealm), pair.accessToken);
            assertFlowCurrent(actionEpoch);
          }
          pendingAccountToken = null;
          return {
            success: true,
            state: sanitizeLoginState(await finishFreshLogin({ status: 'ok', ...pair }, actionEpoch, loginRealm))!,
          };
        }
        if (!pendingLoginTicket) {
          throw new AuthApiError('INVALID_LOGIN_TICKET', 401, 'Missing login ticket');
        }
        const outcome = await client.selectAccount(pendingLoginTicket, action.accountId);
        return { success: true, state: sanitizeLoginState(await acceptOutcome(outcome, actionEpoch, loginRealm))! };
      }

      if (action.type === 'request-sso-verification-code') {
        if (!pendingSsoVerificationTicket || loginFlowState?.step !== 'sso-verification') {
          throw new AuthApiError('INVALID_SSO_VERIFICATION_TICKET', 401, 'Missing verification ticket');
        }
        await client.requestSsoVerificationCode(pendingSsoVerificationTicket);
        assertFlowCurrent(actionEpoch);
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'sso-verification-code-requested',
          channel: loginFlowState.channel,
          targetMasked: loginFlowState.targetMasked,
        });
        touchActivity();
        return { success: true, state: sanitizeLoginState(loginFlowState)! };
      }

      if (action.type === 'verify-sso-verification') {
        if (!pendingSsoVerificationTicket || loginFlowState?.step !== 'sso-verification') {
          throw new AuthApiError('INVALID_SSO_VERIFICATION_TICKET', 401, 'Missing verification ticket');
        }
        const outcome = await client.verifySsoVerification(pendingSsoVerificationTicket, action.code);
        return { success: true, state: sanitizeLoginState(await acceptOutcome(outcome, actionEpoch, loginRealm))! };
      }

      if (action.type === 'request-binding-code') {
        if (!pendingBindTicket || loginFlowState?.step !== 'binding') {
          throw new AuthApiError('INVALID_BIND_TICKET', 401, 'Missing binding ticket');
        }
        await client.requestBindingCode(pendingBindTicket, loginFlowState.bindType, action.contact);
        assertFlowCurrent(actionEpoch);
        loginFlowState = reduceAuthFlow(loginFlowState, {
          type: 'binding-code-requested',
          bindType: loginFlowState.bindType,
          contact: action.contact,
        });
        touchActivity();
        return { success: true, state: sanitizeLoginState(loginFlowState)! };
      }

      if (!pendingBindTicket || loginFlowState?.step !== 'binding') {
        throw new AuthApiError('INVALID_BIND_TICKET', 401, 'Missing binding ticket');
      }
      const outcome = await client.verifyBinding(
        pendingBindTicket,
        loginFlowState.bindType,
        action.contact,
        action.code,
      );
      return { success: true, state: sanitizeLoginState(await acceptOutcome(outcome, actionEpoch, loginRealm))! };
    } catch (error) {
      if (!flowCurrent(actionEpoch)) {
        return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      }
      const { code, status, retryAt } = sanitizeCode(error);
      previewRevision++;
      leaveCheck?.invalidate();
      deps.log?.('warn', 'host login action failed', { action: action.type, code, status });
      if (FLOW_TERMINAL_ERROR_CODES.has(code)) {
        clearSecrets();
      }
      const errState = loginPreparingErrorState(
        code,
        retryAt,
        code === 'INVALID_RESPONSE' && status >= 400 && status <= 599 ? status : undefined,
      );
      loginFlowState =
        FLOW_TERMINAL_ERROR_CODES.has(code) || code === 'CREDENTIAL_STORE_UNAVAILABLE'
          ? errState
          : (stateBeforeAction ?? errState);
      return {
        success: false,
        code,
        state: sanitizeLoginState(loginFlowState),
        ...(retryAt !== undefined ? { retryAt } : {}),
      };
    } finally {
      if (activeActionEpoch === actionEpoch) {
        activeActionEpoch = null;
      }
    }
  }

  function dispose(): void {
    flowEpoch += 1;
    leaveCheck = undefined;
    providersFlight = null;
    cancelActiveBrowser();
    clearSecrets();
    loginFlowState = null;
    commitSealedEpoch = null;
    activeActionEpoch = null;
    lastActivityAt = null;
  }

  return {
    begin,
    acceptsDocument,
    cancelForDocument,
    epoch: () => flowEpoch + previewRevision,
    getState,
    getCaptchaChallengeUrl,
    cancel,
    dispatchAction,
    isCommitSealed,
    dispose,
  };
}
