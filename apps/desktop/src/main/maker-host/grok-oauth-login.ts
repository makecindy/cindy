import { assertNativeLogin } from '../stage5CredentialsCore.js';
import { openManagementAuthorization, attachManagementAuthorization } from '../host-settings/managementAuthorization.js';

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';

import { BRAND_NAME } from '@cindy/maker-shared/branding';

import {
  buildOAuthReturnAction,
  getProviderOAuthResultCopy,
  OAUTH_RESULT_HTML_LANG,
  pickOAuthResultPageLang,
  renderOAuthResultPage,
  type OAuthResultPageLang,
} from '../oauthResultPage.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { retainInvalidatedProviderPresentation } from './provider-presentation-store.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { OwnerBoundaryPendingError } from './owner-boundary-error.js';
import {
  bindNativeProviderAuth,
  isNativeProviderAuthBound,
  unbindNativeProviderAuth,
} from './nativeProviderAuthBinding.js';
import type { XaiBridgeAuthRecoveryOutcome } from './xai-bridge-auth-invalidation.js';
import { retryAfterDelayMs } from '../host-settings/retryAfter.js';
import { createTokenRefreshBackoff, type TokenRefreshTrigger } from './tokenRefreshBackoff.js';


export interface GrokTokenBlob {
  identity?: string;
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  obtained_at?: number;
  scope?: string;
}

export interface GrokDeviceCode {
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
}

export interface GrokAccessTokenOptions {
  trigger?: 'user' | 'background';
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  id_token?: string;
}

export interface GrokOAuthLoginResult {
  ok: boolean;
  reason?: string;
}
export function createGrokOAuthService(ports: {
 outboundFetch: typeof fetch;
 openExternal(url: string): Promise<unknown>;
 genericOAuthSecretIo: import('./generic-oauth.js').GuardedOAuthStorage;
 getProviderSecretStore(): Pick<import('../secrets/providerSecretStore.js').ProviderSecretStore, 'get' | 'set' | 'remove'>;
 confirmStoredLogin?(providerId: string): boolean;
 readStoredLogin?(providerId: string): string | null;
}) {
 const { outboundFetch, openExternal, genericOAuthSecretIo, getProviderSecretStore, confirmStoredLogin, readStoredLogin } = ports;


const log = desktopMakerLogger.child('grok-oauth-login');

const XAI_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
const OIDC_DISCOVERY_URL = 'https://auth.x.ai/.well-known/openid-configuration';
const FALLBACK_AUTHORIZE_URL = 'https://auth.x.ai/oauth2/authorize';
const FALLBACK_TOKEN_URL = 'https://auth.x.ai/oauth2/token';
const FALLBACK_DEVICE_URL = 'https://auth.x.ai/oauth2/device/code';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const REDIRECT_PORT = 56121;
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}/callback`;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_MARGIN_SEC = 120;
const REFRESH_FETCH_TIMEOUT_MS = 15_000;

const SECRET_ID = 'xai' as const;

function base64URLEncode(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function genVerifier(): string {
  return base64URLEncode(randomBytes(32));
}
function genChallenge(verifier: string): string {
  return base64URLEncode(createHash('sha256').update(verifier).digest());
}
function genState(): string {
  return base64URLEncode(randomBytes(16));
}

function assertXaiHttps(url: string, label: string): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !(u.hostname === 'x.ai' || u.hostname.endsWith('.x.ai'))) {
    throw new Error(`xAI OIDC ${label} 端点不可信: ${url}`);
  }
  return url;
}

async function resolveEndpoints(
  signal: AbortSignal,
): Promise<{ authorize: string; token: string; device: string }> {
  try {
    const res = await outboundFetch(OIDC_DISCOVERY_URL, { signal });
    if (res.ok) {
      const j = (await res.json()) as {
        authorization_endpoint?: string;
        token_endpoint?: string;
        device_authorization_endpoint?: string;
      };
      if (j.authorization_endpoint && j.token_endpoint) {
        return {
          authorize: assertXaiHttps(j.authorization_endpoint, 'authorize'),
          token: assertXaiHttps(j.token_endpoint, 'token'),
          device: j.device_authorization_endpoint
            ? assertXaiHttps(j.device_authorization_endpoint, 'device')
            : FALLBACK_DEVICE_URL,
        };
      }
    }
  } catch (err) {
    if (signal.aborted) throw err instanceof Error ? err : new Error('login_cancelled');
  }
  return {
    authorize: FALLBACK_AUTHORIZE_URL,
    token: FALLBACK_TOKEN_URL,
    device: FALLBACK_DEVICE_URL,
  };
}

async function waitForDevicePoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('login_cancelled');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener('abort', cancelled);
      resolve();
    }
    function cancelled() {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelled);
      reject(new Error('login_cancelled'));
    }
    signal.addEventListener('abort', cancelled, { once: true });
  });
}

async function pollDeviceAuthorization(
  deviceEndpoint: string,
  tokenEndpoint: string,
  signal: AbortSignal,
  onDeviceCode?: (code: GrokDeviceCode) => void,
): Promise<TokenResponse> {
  const response = await outboundFetch(deviceEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: XAI_CLIENT_ID,
      scope: SCOPE,
      referrer: 'xdt-maker',
    }).toString(),
    signal,
  });
  if (!response.ok) throw new Error(`Device authorization failed (${response.status})`);
  const payload = (await response.json()) as {
    device_code?: unknown;
    user_code?: unknown;
    verification_uri?: unknown;
    verification_uri_complete?: unknown;
    expires_in?: unknown;
    interval?: unknown;
  };
  if (
    typeof payload.device_code !== 'string' ||
    !payload.device_code ||
    typeof payload.user_code !== 'string' ||
    !payload.user_code ||
    typeof payload.verification_uri !== 'string'
  )
    throw new Error('Invalid device authorization response');
  const verificationUrl = assertXaiHttps(payload.verification_uri, 'verification');
  const completeUrl =
    typeof payload.verification_uri_complete === 'string'
      ? assertXaiHttps(payload.verification_uri_complete, 'verification')
      : verificationUrl;
  const serverExpiresIn = Number(payload.expires_in);
  const expiresIn =
    Number.isFinite(serverExpiresIn) && serverExpiresIn > 0
      ? Math.max(1, Math.min(serverExpiresIn, 30 * 60))
      : 5 * 60;
  const expiresAt = Date.now() + expiresIn * 1000;
  onDeviceCode?.({
    userCode: payload.user_code,
    verificationUrl: completeUrl,
    expiresAt,
  });
  const serverInterval = Number(payload.interval);
  let interval =
    Number.isFinite(serverInterval) && serverInterval > 0
      ? Math.max(5, Math.min(serverInterval, 30))
      : 5;
  while (Date.now() < expiresAt) {
    await waitForDevicePoll(Math.min(interval * 1000, Math.max(0, expiresAt - Date.now())), signal);
    if (Date.now() >= expiresAt) break;
    const tokenResponse = await outboundFetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: DEVICE_GRANT,
        client_id: XAI_CLIENT_ID,
        device_code: payload.device_code,
      }).toString(),
      signal,
    });
    if (tokenResponse.ok) {
      const token = (await tokenResponse.json()) as TokenResponse;
      if (!token.access_token) throw new Error('token 响应缺 access_token');
      return token;
    }
    const body = (await tokenResponse.json().catch(() => ({}))) as {
      error?: unknown;
    };
    if (body.error === 'authorization_pending') continue;
    if (body.error === 'slow_down') {
      interval = Math.min(interval + 5, 30);
      continue;
    }
    if (body.error === 'expired_token') throw new Error('timeout');
    if (body.error === 'access_denied' || body.error === 'authorization_denied')
      throw new Error('access_denied');
    throw new Error(`Device token exchange failed (${tokenResponse.status})`);
  }
  throw new Error('timeout');
}

function buildAuthUrl(
  authorizeEndpoint: string,
  codeChallenge: string,
  state: string,
  nonce: string,
): string {
  const url = new URL(authorizeEndpoint);
  url.searchParams.append('response_type', 'code');
  url.searchParams.append('client_id', XAI_CLIENT_ID);
  url.searchParams.append('redirect_uri', REDIRECT_URI);
  url.searchParams.append('scope', SCOPE);
  url.searchParams.append('code_challenge', codeChallenge);
  url.searchParams.append('code_challenge_method', 'S256');
  url.searchParams.append('state', state);
  url.searchParams.append('nonce', nonce);
  url.searchParams.append('plan', 'generic');
  url.searchParams.append('referrer', 'xdt-maker');
  return url.toString();
}

function verifyIdTokenNonce(idToken: string | undefined, expectedNonce: string): void {
  if (typeof idToken !== 'string' || !idToken) return;
  let claim: unknown;
  try {
    const part = idToken.split('.')[1];
    if (!part) return;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    claim = (JSON.parse(Buffer.from(b64, 'base64').toString('utf-8')) as { nonce?: unknown }).nonce;
  } catch {
    return;
  }
  if (typeof claim === 'string' && claim !== expectedNonce) {
    throw new Error('id_token nonce 不匹配(疑似重放),已拒绝本次登录');
  }
}

const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;

function blobFromTokenResponse(t: TokenResponse, prev?: GrokTokenBlob | null): GrokTokenBlob {
  const now = Date.now();
  return {
    identity: (() => {
      try {
        const claims = JSON.parse(
          Buffer.from(t.id_token?.split('.')[1] ?? '', 'base64url').toString('utf8'),
        );
        return typeof claims.email === 'string'
          ? claims.email
          : typeof claims.name === 'string'
            ? claims.name
            : prev?.identity;
      } catch {
        return prev?.identity;
      }
    })(),
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? prev?.refresh_token,
    expires_at: now + (t.expires_in ? t.expires_in * 1000 : DEFAULT_TOKEN_TTL_MS),
    obtained_at: now,
    scope: t.scope ?? prev?.scope,
  };
}

const CALLBACK_CORS_ALLOWED_ORIGINS = new Set(['https://accounts.x.ai', 'https://auth.x.ai']);

function xaiCallbackCorsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin || !CALLBACK_CORS_ALLOWED_ORIGINS.has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    Vary: 'Origin',
  };
}

const XAI_CALLBACK_PORT_OCCUPIED_MESSAGE = `xAI OAuth 回调端口 ${REDIRECT_PORT} 被占用(可能有其它 Grok 登录在跑),请关掉后重试`;

class CallbackListener {
  private server: Server;
  private expectedState = '';
  private pending: Array<{ res: ServerResponse; cors: Record<string, string> }> = [];
  private callbackLang: OAuthResultPageLang = 'en';
  private outcome: 'exchanging' | 'success' | 'failed' | null = null;
  private resolve: ((code: string) => void) | null = null;
  private reject: ((err: Error) => void) | null = null;

  constructor(private readonly listenPort = REDIRECT_PORT) {
    this.server = createServer();
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', (err: NodeJS.ErrnoException) =>
        reject(
          new Error(
            err.code === 'EADDRINUSE'
              ? XAI_CALLBACK_PORT_OCCUPIED_MESSAGE
              : `OAuth callback server failed: ${err.message}`,
          ),
        ),
      );
      this.server.listen(this.listenPort, '127.0.0.1', () => {
        const address = this.server.address();
        resolve(typeof address === 'object' && address ? address.port : this.listenPort);
      });
    });
  }

  waitForCode(state: string): Promise<string> {
    this.expectedState = state;
    return new Promise<string>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      this.server.on('request', (req, res) => this.onRequest(req, res));
    });
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    const cors = xaiCallbackCorsHeaders(
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const parsed = new URL(req.url || '', `http://127.0.0.1:${REDIRECT_PORT}`);
    if (parsed.pathname !== '/callback') {
      res.writeHead(404);
      res.end();
      return;
    }
    const lang = pickOAuthResultPageLang(
      typeof req.headers['accept-language'] === 'string'
        ? req.headers['accept-language']
        : undefined,
    );
    this.callbackLang = lang;
    const copy = getProviderOAuthResultCopy(lang, 'xAI', BRAND_NAME);
    const action = buildOAuthReturnAction(lang, 'xai-oauth', BRAND_NAME);
    const code = parsed.searchParams.get('code') ?? undefined;
    const state = parsed.searchParams.get('state') ?? undefined;
    const oauthError =
      parsed.searchParams.get('error_description') ?? parsed.searchParams.get('error') ?? undefined;
    if (state !== this.expectedState) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', ...cors });
      res.end(
        renderOAuthResultPage({
          htmlLang: OAUTH_RESULT_HTML_LANG[lang],
          variant: 'error',
          title: copy.errorTitle,
          body: copy.invalidStateBody,
          action,
        }),
      );
      return;
    }
    if (this.outcome !== null) {
      if (this.outcome === 'exchanging') {
        this.pending.push({ res, cors });
        return;
      }
      const replayStatus = this.outcome === 'success' ? 200 : 400;
      res.writeHead(replayStatus, { 'content-type': 'text/plain; charset=utf-8', ...cors });
      res.end(this.outcome === 'success' ? 'OK' : 'login failed');
      return;
    }
    if (!code) {
      if (!oauthError) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', ...cors });
        res.end(
          renderOAuthResultPage({
            htmlLang: OAUTH_RESULT_HTML_LANG[lang],
            variant: 'error',
            title: copy.errorTitle,
            body: copy.missingCodeBody,
            action,
          }),
        );
        return;
      }
      this.outcome = 'failed';
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', ...cors });
      res.end(
        renderOAuthResultPage({
          htmlLang: OAUTH_RESULT_HTML_LANG[lang],
          variant: 'error',
          title: copy.errorTitle,
          body: copy.missingCodeBody,
          detail: oauthError,
          action,
        }),
      );
      this.reject?.(new Error('No authorization code received'));
      return;
    }
    this.outcome = 'exchanging';
    this.pending.push({ res, cors });
    this.resolve?.(code);
  }

  succeed(): void {
    this.outcome = 'success';
    const held = this.pending;
    this.pending = [];
    const copy = getProviderOAuthResultCopy(this.callbackLang, 'xAI', BRAND_NAME);
    for (const { res, cors } of held) {
      try {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...cors });
        res.end(
          renderOAuthResultPage({
            htmlLang: OAUTH_RESULT_HTML_LANG[this.callbackLang],
            variant: 'success',
            title: copy.successTitle,
            body: copy.successBody,
            action: buildOAuthReturnAction(this.callbackLang, 'xai-oauth', BRAND_NAME),
          }),
        );
      } catch {
      }
    }
  }

  fail(detail?: string): void {
    if (this.outcome === 'exchanging') this.outcome = 'failed';
    const held = this.pending;
    this.pending = [];
    for (const { res, cors } of held) {
      try {
        const copy = getProviderOAuthResultCopy(this.callbackLang, 'xAI', BRAND_NAME);
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', ...cors });
        res.end(
          renderOAuthResultPage({
            htmlLang: OAUTH_RESULT_HTML_LANG[this.callbackLang],
            variant: 'error',
            title: copy.errorTitle,
            body: copy.exchangeFailedBody,
            detail,
            action: buildOAuthReturnAction(this.callbackLang, 'xai-oauth', BRAND_NAME),
          }),
        );
      } catch {
      }
    }
  }

  close(): void {
    if (this.pending.length > 0) {
      this.fail();
    }
    try {
      this.server.removeAllListeners();
      this.server.close();
    } catch {
    }
  }
}

let _currentListener: CallbackListener | null = null;
let _currentAbort: AbortController | null = null;
let _currentLoginKey: string | null = null;

function cancelGrokOAuthLogin(providerId?: string): void {
  if (providerId && _currentLoginKey !== `${activeOwnerScopeKey()}:${providerId}`) return;
  _currentAbort?.abort();
  _currentListener?.close();
}

function isGrokOAuthLoginInProgress(): boolean {
  return _currentAbort !== null;
}

let onCredentialInvalidated: (providerId: string) => void = () => {};
function setGrokAuthInvalidatedHandler(cb: (providerId: string) => void): void {
  onCredentialInvalidated = cb;
}

let onLoginReplaced: (providerId: string) => void = () => {};
function setGrokLoginReplacedHandler(cb: (providerId: string) => void): void {
  onLoginReplaced = cb;
}

let credentialSequence = 0;
function createGrokAccount(providerId: string) {
  const scope = activeOwnerScopeKey();
  const currentScope = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope;
  const assertScope = () => {
    if (!currentScope()) throw new OwnerBoundaryPendingError();
  };
  let _blobCache: GrokTokenBlob | null | undefined;

  let _credentialGeneration = ++credentialSequence;
  const refreshBackoff = createTokenRefreshBackoff();

  function advanceGrokOAuthCredentialGeneration(): void {
    _credentialGeneration = ++credentialSequence;
    refreshBackoff.clear();
  }

  function getGrokOAuthCredentialGeneration(): number {
    return _credentialGeneration;
  }

  function resetGrokOAuthMemoryCache(): void {
    advanceGrokOAuthCredentialGeneration();
    _blobCache = undefined;
    _refreshChain = Promise.resolve();
    _lastForcedRefreshAt = 0;
  }

  function parseBlob(raw: string): GrokTokenBlob | null {
    try {
      const b = JSON.parse(raw) as GrokTokenBlob;
      return typeof b.access_token === 'string' && b.access_token.length > 0 ? b : null;
    } catch {
      return null;
    }
  }

  function readBlob(): GrokTokenBlob | null {
    if (!currentScope()) return null;
    if (_blobCache !== undefined) return _blobCache;
    const raw =
      providerId === 'xai'
        ? getProviderSecretStore().get(SECRET_ID)
        : genericOAuthSecretIo.read(providerId);
    if (!raw) {
      _blobCache = null;
      return null;
    }
    _blobCache = parseBlob(raw);
    return _blobCache;
  }

  function writeBlob(b: GrokTokenBlob, guard?: () => void): void {
    assertScope();
    const saved =
      providerId === 'xai'
        ? getProviderSecretStore().set(SECRET_ID, JSON.stringify(b))
        : genericOAuthSecretIo.write(providerId, JSON.stringify(b), guard);
    if (!saved) throw new Error('Failed to save xAI credentials');
    _blobCache = b;
  }

  function hasGrokOAuthLogin(): boolean {
    if (!(currentScope() && (providerId !== 'xai' || isNativeProviderAuthBound('xai'))))
      return false;
    return readBlob() !== null;
  }

  function hasGrokOAuthLoginReadOnly(): boolean {
    if (!(currentScope() && (providerId !== 'xai' || isNativeProviderAuthBound('xai', { repair: false }))))
      return false;
    return readBlob() !== null;
  }

  function hasGrokOAuthLoginUnbound(): boolean {
    return readBlob() !== null;
  }

  function logoutGrok(assertCurrent?: () => void): void {
    assertCurrent?.();
    advanceGrokOAuthCredentialGeneration();
    assertScope();
    if (providerId === 'xai') {
      try {
        getProviderSecretStore().remove(SECRET_ID);
      } finally {
        _blobCache = null;
        _lastForcedRefreshAt = 0;
        unbindNativeProviderAuth('xai', { revoked: true });
      }
      return;
    }
    if (!genericOAuthSecretIo.remove(providerId, assertCurrent))
      throw new Error('Failed to remove xAI credentials');
    _blobCache = null;
    _lastForcedRefreshAt = 0;
    if (providerId === 'xai') unbindNativeProviderAuth('xai', { revoked: true });
  }

  async function runGrokOAuthLogin(opts?: {
    method?: 'browser' | 'device';
    cancellationSignal?: AbortSignal;
    onDeviceCode?: (code: GrokDeviceCode) => void;
    onProgress?: (msg: string) => void;
    onAuthorizationUrl?: (url: string) => void;
    openInWindow?: (url: string) => Promise<void>;
    assertCurrent?: () => void;
    beforeCommit?: () => Promise<void>;
    isCurrent?: () => boolean;
    persist?: (blob: GrokTokenBlob) => void;
  }): Promise<GrokOAuthLoginResult> {
    opts?.cancellationSignal?.throwIfAborted();
    opts?.assertCurrent?.();
    if (opts?.isCurrent?.() === false) throw new Error('login_cancelled');
    cancelGrokOAuthLogin();

    const verifier = genVerifier();
    const challenge = genChallenge(verifier);
    const state = genState();
    const nonce = genState();
    const listener = opts?.method === 'device' ? null : new CallbackListener();
    const abort = new AbortController();
    const check = () => {
      assertNativeLogin({ signal: abort.signal, assertCurrent: () => opts?.assertCurrent?.() });
      if (!currentScope() || opts?.isCurrent?.() === false) throw new Error('login_cancelled');
    };
    const cancelFromCaller = () => abort.abort();
    if (opts?.cancellationSignal?.aborted) abort.abort();
    else opts?.cancellationSignal?.addEventListener('abort', cancelFromCaller, { once: true });
    attachManagementAuthorization(() => { abort.abort(); listener?.close(); });
    _currentListener = listener;
    _currentAbort = abort;
    _currentLoginKey = `${scope}:${providerId}`;

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const { authorize, token, device } = await resolveEndpoints(abort.signal);
      if (abort.signal.aborted || !currentScope() || opts?.isCurrent?.() === false)
        throw new Error('login_cancelled');
      if (listener) await listener.start();
      if (abort.signal.aborted || !currentScope() || opts?.isCurrent?.() === false)
        throw new Error('login_cancelled');
      let tok: TokenResponse;
      if (!listener) {
        tok = await pollDeviceAuthorization(device, token, abort.signal, code => { check(); opts?.onDeviceCode?.(code); });
      } else {
        const authUrl = buildAuthUrl(authorize, challenge, state, nonce);

        const codePromise = new Promise<string>((resolve, reject) => {
          if (abort.signal.aborted) {
            reject(new Error('login_cancelled'));
            return;
          }
          timer = setTimeout(() => reject(new Error('timeout')), LOGIN_TIMEOUT_MS);
          abort.signal.addEventListener('abort', () => reject(new Error('login_cancelled')), {
            once: true,
          });
          listener.waitForCode(state).then(resolve, reject);
        });
        codePromise.catch(() => {
        });

        check();
        opts?.onProgress?.('opening-browser');
        opts?.onAuthorizationUrl?.(authUrl);
        log.info('opening browser for xai oauth', { port: REDIRECT_PORT });
        await openManagementAuthorization(authUrl, opts?.openInWindow ?? (async (url) => { await openExternal(url); }));

        const code = await codePromise;
        check();

        opts?.onProgress?.('exchanging');
        const res = await outboundFetch(token, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: XAI_CLIENT_ID,
            code,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
            code_challenge: challenge,
            code_challenge_method: 'S256',
          }).toString(),
          signal: abort.signal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(`Token exchange failed (${res.status}): ${body.slice(0, 200)}`);
        }
        tok = (await res.json()) as TokenResponse;
        if (!tok.access_token) throw new Error('token 响应缺 access_token');
        verifyIdTokenNonce(tok.id_token, nonce);
      }

      if (abort.signal.aborted || !currentScope() || opts?.isCurrent?.() === false)
        throw new Error('login_cancelled');
      await opts?.beforeCommit?.();
      if (abort.signal.aborted || !currentScope() || opts?.isCurrent?.() === false)
        throw new Error('login_cancelled');
      check();
      const next = blobFromTokenResponse(tok);
      if (opts?.persist) opts.persist(next);
      else writeBlob(next, opts?.assertCurrent);
      _blobCache = next;
      if (providerId === 'xai') bindNativeProviderAuth('xai');
      advanceGrokOAuthCredentialGeneration();
      listener?.succeed();
      log.info('xai oauth login success', { scope: tok.scope });
      return { ok: true };
    } catch (err) {
      const msg = opts?.openInWindow ? 'login_failed' : err instanceof Error ? err.message : String(err);
      listener?.fail(msg);
      log.warn('xai oauth login failed', { error: msg });
      return {
        ok: false,
        reason: abort.signal.aborted ? 'login_cancelled' : msg,
      };
    } finally {
      opts?.cancellationSignal?.removeEventListener('abort', cancelFromCaller);
      if (timer) clearTimeout(timer);
      listener?.close();
      if (_currentListener === listener) _currentListener = null;
      if (_currentAbort === abort) {
        _currentAbort = null;
        _currentLoginKey = null;
      }
    }
  }

  let _refreshChain: Promise<void> = Promise.resolve();

  const FORCED_REFRESH_COOLDOWN_MS = 60_000;
  let _lastForcedRefreshAt = 0;
  let _rejectedRefreshToken: string | null = null;

  function isExpired(b: GrokTokenBlob): boolean {
    if (!b.expires_at) return false;
    return Date.now() >= b.expires_at - REFRESH_MARGIN_SEC * 1000;
  }

  type GrokRefreshOutcome =
    'refreshed' | 'skipped' | 'deferred' | 'superseded' | 'logged_out' | 'unrecoverable' | 'failed';

  interface GrokRefreshResult {
    blob: GrokTokenBlob;
    outcome: GrokRefreshOutcome;
  }

  function isSameCredential(current: GrokTokenBlob | null, attempted: GrokTokenBlob): boolean {
    return (
      current !== null &&
      current.access_token === attempted.access_token &&
      current.refresh_token === attempted.refresh_token
    );
  }

  function isRefreshRejection(status: number, body: string): boolean {
    if (status < 400 || status >= 500 || status === 429) return false;
    let code: unknown;
    try {
      code = (JSON.parse(body) as { error?: unknown }).error;
    } catch {
      return false;
    }
    return code === 'invalid_grant' || code === 'invalid_token';
  }

  function notifyLoginReplaced(): void {
    try {
      onLoginReplaced(providerId);
    } catch (err) {
      log.warn('xai 登录替换通知失败', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  function keepStoredLogin(attempted: GrokTokenBlob): 'superseded' | 'unconfirmed' | null {
    if (!readStoredLogin) return null;
    try {
      const raw = readStoredLogin(providerId);
      if (raw === null) return null;
      const stored = parseBlob(raw);
      if (!stored) throw new Error('stored xAI credentials are malformed');
      if (isSameCredential(stored, attempted)) return null;
      advanceGrokOAuthCredentialGeneration();
      _blobCache = stored;
      log.info('xai 落盘凭证已被替换,改用新的', { extraAccount: providerId !== 'xai' });
      notifyLoginReplaced();
      return 'superseded';
    } catch (err) {
      log.warn('xai 落盘凭证读不出,暂不清空', {
        extraAccount: providerId !== 'xai',
        error: err instanceof Error ? err.message : String(err),
      });
      return 'unconfirmed';
    }
  }

  async function invalidateCredential(
    attempted: GrokTokenBlob,
    cause: 'rejected' | 'unrecoverable',
  ): Promise<'logged_out' | 'superseded' | 'unconfirmed'> {
    const confirmed = confirmStoredLogin?.(providerId) ?? true;
    if (!isSameCredential(readBlob(), attempted)) return 'superseded';
    if (!confirmed) return 'unconfirmed';
    const kept = keepStoredLogin(attempted);
    if (kept) return kept;
    log.warn(
      cause === 'rejected'
        ? 'xai refresh_token 已被服务端作废,清空本机凭证并回落未登录'
        : 'xai 凭证缺少 refresh_token,无从自愈,清空本机凭证并回落未登录',
      { extraAccount: providerId !== 'xai' },
    );
    logoutGrok();
    const loggedOutGeneration = getGrokOAuthCredentialGeneration();
    if (providerId === 'xai') await retainInvalidatedProviderPresentation(providerId);
    if (!currentScope() || loggedOutGeneration !== getGrokOAuthCredentialGeneration()) return 'superseded';
    try {
      onCredentialInvalidated(providerId);
    } catch (err) {
      log.warn('xai 凭证失效通知失败', { error: err instanceof Error ? err.message : String(err) });
    }
    return 'logged_out';
  }

  function isRefreshDeferred(current: GrokTokenBlob, trigger: TokenRefreshTrigger): boolean {
    if (!current.refresh_token || !refreshBackoff.blocks(current.refresh_token, trigger)) return false;
    confirmStoredLogin?.(providerId);
    return isSameCredential(readBlob(), current);
  }

  async function refreshBlob(
    current: GrokTokenBlob,
    trigger: TokenRefreshTrigger,
  ): Promise<GrokRefreshResult> {
    const force = trigger === 'recovery';
    if (!force && !isExpired(current)) return { blob: current, outcome: 'skipped' };
    if (!current.refresh_token) {
      return { blob: current, outcome: force ? 'unrecoverable' : 'skipped' };
    }
    if (isRefreshDeferred(current, trigger)) return { blob: current, outcome: 'deferred' };
    const seenFailure = refreshBackoff.revision();
    let result: GrokRefreshResult = { blob: current, outcome: force ? 'failed' : 'skipped' };
    let invalidationFailure = null as { error: unknown } | null;
    const settleRejected = async (rejected: GrokTokenBlob): Promise<void> => {
      try {
        const outcome = await invalidateCredential(rejected, 'rejected');
        result = outcome === 'unconfirmed' ? { blob: rejected, outcome: 'failed' }
          : { blob: outcome === 'logged_out' ? rejected : (readBlob() ?? rejected), outcome };
      } catch (error) {
        invalidationFailure = { error };
      }
    };
    const run = _refreshChain.then(async () => {
      if (confirmStoredLogin?.(providerId) === false) return;
      const fresh = readBlob();
      if (fresh === null) {
        result = { blob: current, outcome: 'superseded' };
        return;
      }
      if (force && fresh.access_token !== current.access_token) {
        result = { blob: fresh, outcome: 'superseded' };
        return;
      }
      if (!force && !isExpired(fresh)) {
        result = { blob: fresh, outcome: 'skipped' };
        return;
      }
      const refreshToken = fresh.refresh_token;
      if (!refreshToken) {
        result = { blob: fresh, outcome: force ? 'unrecoverable' : 'skipped' };
        return;
      }
      if (refreshToken === _rejectedRefreshToken) {
        await settleRejected(fresh);
        return;
      }
      if (refreshBackoff.blocks(refreshToken, trigger, seenFailure)) {
        result = { blob: fresh, outcome: 'deferred' };
        return;
      }
      const generation = _credentialGeneration;
      const recordFailure = (serverWaitMs: number | null = null): void => {
        if (generation !== _credentialGeneration || readBlob()?.refresh_token !== refreshToken) return;
        refreshBackoff.recordFailure(refreshToken, serverWaitMs);
      };
      let res: Response;
      try {
        res = await outboundFetch(FALLBACK_TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: XAI_CLIENT_ID,
          }).toString(),
          signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        recordFailure();
        throw err;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const rejected = isRefreshRejection(res.status, body);
        log.warn('xai token 刷新失败', { status: res.status, rejected });
        if (!rejected) {
          recordFailure(retryAfterDelayMs(res));
          result = { blob: fresh, outcome: 'failed' };
          return;
        }
        _rejectedRefreshToken = refreshToken;
        await settleRejected(fresh);
        return;
      }
      let tok: TokenResponse;
      try {
        tok = (await res.json()) as TokenResponse;
      } catch (err) {
        recordFailure();
        throw err;
      }
      if (!tok.access_token) {
        recordFailure();
        result = { blob: fresh, outcome: 'failed' };
        return;
      }
      const next = blobFromTokenResponse(tok, fresh);
      confirmStoredLogin?.(providerId);
      const beforeWrite = readBlob();
      if (beforeWrite === null) {
        result = { blob: fresh, outcome: 'superseded' };
        return;
      }
      if (beforeWrite.refresh_token !== refreshToken) {
        result = { blob: beforeWrite, outcome: 'superseded' };
        return;
      }
      writeBlob(next);
      refreshBackoff.clear();
      result = { blob: next, outcome: 'refreshed' };
    });
    _refreshChain = run.catch(() => undefined);
    await run.catch((err) =>
      log.warn('xai token 刷新异常', { err: err instanceof Error ? err.message : String(err) }),
    );
    if (invalidationFailure) throw invalidationFailure.error;
    return result;
  }

  function throwIfOwnerBoundDispatchUnsafe(scopeAtStart: string): void {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scopeAtStart) {
      throw new OwnerBoundaryPendingError();
    }
  }

  async function getGrokAccessToken(options?: GrokAccessTokenOptions): Promise<string> {
    const scopeAtStart = activeOwnerScopeKey();
    throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
    if (!(currentScope() && (providerId !== 'xai' || isNativeProviderAuthBound('xai')))) {
      throw new Error('xAI OAuth is not bound to the active data owner');
    }
    const notLoggedIn = 'xAI 未登录:请先在「设置 → 模型供应商」登录 xAI(SuperGrok)';
    const blob = readBlob();
    if (!blob) throw new Error(notLoggedIn);
    const { blob: fresh, outcome } = await refreshBlob(
      blob,
      options?.trigger ?? 'request',
    ).catch((err: unknown) => {
      throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
      throw err;
    });
    throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
    if (outcome === 'logged_out' || (outcome === 'superseded' && readBlob() === null))
      throw new Error(notLoggedIn);
    if (!fresh.access_token) throw new Error('xAI access_token 不可用,请重新登录');
    return fresh.access_token;
  }

  function peekGrokAccessToken(): string | null {
    if (!(currentScope() && (providerId !== 'xai' || isNativeProviderAuthBound('xai'))))
      return null;
    return readBlob()?.access_token ?? null;
  }

  function isGrokRenewalPending(accessToken: string): boolean {
    const blob = readBlob();
    return blob !== null && blob.access_token === accessToken && isExpired(blob)
      && Boolean(blob.refresh_token) && blob.refresh_token !== _rejectedRefreshToken;
  }

  async function recoverGrokAuthAfterRejection(
    rejectedAccessToken: string,
  ): Promise<XaiBridgeAuthRecoveryOutcome> {
    if (!(currentScope() && (providerId !== 'xai' || isNativeProviderAuthBound('xai'))))
      return 'superseded';
    const blob = readBlob();
    if (!blob) return 'superseded';
    if (blob.access_token !== rejectedAccessToken) return 'superseded';
    const now = Date.now();
    if (now - _lastForcedRefreshAt < FORCED_REFRESH_COOLDOWN_MS) return 'unchanged';
    const previousForcedRefreshAt = _lastForcedRefreshAt;
    _lastForcedRefreshAt = now;
    const { blob: attempted, outcome } = await refreshBlob(blob, 'recovery');
    switch (outcome) {
      case 'refreshed':
        log.info('xai access_token 被上游拒绝,已强制刷新恢复');
        return 'refreshed';
      case 'superseded':
        if (_lastForcedRefreshAt === now) _lastForcedRefreshAt = previousForcedRefreshAt;
        return 'superseded';
      case 'deferred':
        if (_lastForcedRefreshAt === now) _lastForcedRefreshAt = previousForcedRefreshAt;
        return 'unchanged';
      case 'logged_out':
        return 'logged_out';
      case 'unrecoverable': {
        if (_lastForcedRefreshAt === now) _lastForcedRefreshAt = previousForcedRefreshAt;
        const cleared = await invalidateCredential(attempted, 'unrecoverable');
        return cleared === 'unconfirmed' ? 'unchanged' : cleared;
      }
      default:
        return 'unchanged';
    }
  }

  return {
    getGrokOAuthCredentialGeneration,
    resetGrokOAuthMemoryCache,
    hasGrokOAuthLogin,
    hasGrokOAuthLoginReadOnly,
    hasGrokOAuthLoginUnbound,
    logoutGrok,
    runGrokOAuthLogin,
    getGrokAccessToken,
    peekGrokAccessToken,
    isGrokRenewalPending,
    recoverGrokAuthAfterRejection,
    readBlob,
  };
}
const accounts = new Map<string, ReturnType<typeof createGrokAccount>>();
function account(providerId = 'xai') {
  const key = `${activeOwnerScopeKey()}:${providerId}`;
  let value = accounts.get(key);
  if (!value) {
    value = createGrokAccount(providerId);
    accounts.set(key, value);
  }
  return value;
}
const getGrokOAuthCredentialGeneration = (providerId = 'xai') =>
  account(providerId).getGrokOAuthCredentialGeneration();
function resetGrokOAuthMemoryCache(providerId?: string): void {
  if (providerId) {
    account(providerId).resetGrokOAuthMemoryCache();
    cancelGrokOAuthLogin(providerId);
    return;
  }
  for (const value of accounts.values()) value.resetGrokOAuthMemoryCache();
  accounts.clear();
  cancelGrokOAuthLogin();
}
const hasGrokOAuthLogin = (providerId = 'xai') => account(providerId).hasGrokOAuthLogin();
const hasGrokOAuthLoginReadOnly = (providerId = 'xai') => account(providerId).hasGrokOAuthLoginReadOnly();
const hasGrokOAuthLoginUnbound = () => account().hasGrokOAuthLoginUnbound();
const logoutGrok = (providerId = 'xai', assertCurrent?: () => void) => {
  assertCurrent?.();
  cancelGrokOAuthLogin(providerId);
  account(providerId).logoutGrok(assertCurrent);
};
const runGrokOAuthLogin = (
  opts?: Parameters<ReturnType<typeof createGrokAccount>['runGrokOAuthLogin']>[0],
  providerId = 'xai',
) => account(providerId).runGrokOAuthLogin(opts);
const getGrokAccessToken = (providerId = 'xai', options?: GrokAccessTokenOptions) =>
  account(providerId).getGrokAccessToken(options);
const peekGrokAccessToken = (providerId = 'xai') =>
  account(providerId).peekGrokAccessToken();
const isGrokRenewalPending = (providerId: string, accessToken: string) =>
  account(providerId).isGrokRenewalPending(accessToken);
const recoverGrokAuthAfterRejection = (token: string, providerId = 'xai') =>
  account(providerId).recoverGrokAuthAfterRejection(token);
const grokAccountIdentity = (providerId: string) => account(providerId).readBlob()?.identity;
return { xaiCallbackCorsHeaders, XAI_CALLBACK_PORT_OCCUPIED_MESSAGE, CallbackListener, cancelGrokOAuthLogin, isGrokOAuthLoginInProgress, getGrokOAuthCredentialGeneration, resetGrokOAuthMemoryCache, hasGrokOAuthLogin, hasGrokOAuthLoginReadOnly, hasGrokOAuthLoginUnbound, logoutGrok, runGrokOAuthLogin, getGrokAccessToken, peekGrokAccessToken, isGrokRenewalPending, recoverGrokAuthAfterRejection, setGrokAuthInvalidatedHandler, setGrokLoginReplacedHandler, grokAccountIdentity };
}
