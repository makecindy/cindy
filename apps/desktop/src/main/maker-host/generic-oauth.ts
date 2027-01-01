import { copilotModelsRequest, resolveCopilotAccountUrl } from './copilot-account-url.js';
import { issueModelSourceSnapshot, modelSourceRequestSignature } from './model-source-snapshots.js';
import { collectModelDiscoveryPages } from './model-discovery-pages.js';
import { openManagementAuthorization, presentManagementDeviceCode, attachManagementAuthorization, assertManagementAuthorizationCurrent } from '../host-settings/managementAuthorization.js';
import { githubCopilotDomain, providerOAuthContract } from '@cindy/model-providers';
import { isOpenRouterModelsUrl, type DiscoveredModel } from '@cindy/model-providers';

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';

import { BRAND_NAME } from '@cindy/maker-shared/branding';
import type { AgentKind, OAuthProviderDescriptor } from '@cindy/model-providers';

import {
  buildOAuthReturnAction,
  getProviderOAuthResultCopy,
  OAUTH_RESULT_HTML_LANG,
  pickOAuthResultPageLang,
  renderOAuthResultPage,
  type OAuthResultPageLang,
} from '../oauthResultPage.js';
import { retryAfterDelayMs } from '../host-settings/retryAfter.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createTokenRefreshBackoff } from './tokenRefreshBackoff.js';


export interface GenericOAuthStorage {
  read(providerId: string): string | null;
  readStrict(providerId: string): string | null;
  write(providerId: string, value: string): boolean;
  remove(providerId: string): boolean;
}

export interface GuardedOAuthStorage extends GenericOAuthStorage {
  write(providerId: string, value: string, guard?: () => void): boolean;
  remove(providerId: string, guard?: () => void): boolean;
}

interface GenericOAuthIo {
  storage: GuardedOAuthStorage;
  fetchImpl: typeof fetch;
  openExternal: (url: string) => Promise<void>;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface OAuthTokenBlob {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  obtained_at?: number;
  expires_in_provided?: boolean;
  scope?: string;
}

export interface OAuthCredentialTiming {
  providerId: string;
  obtainedAt: number | null;
  expiresAt: number | null;
  expiresInProvided: boolean | null;
}

function credentialTiming(providerId: string, blob: OAuthTokenBlob): OAuthCredentialTiming {
  return {
    providerId,
    obtainedAt: Number.isFinite(blob.obtained_at) ? blob.obtained_at! : null,
    expiresAt: Number.isFinite(blob.expires_at) ? blob.expires_at! : null,
    expiresInProvided: typeof blob.expires_in_provided === 'boolean' ? blob.expires_in_provided : null,
  };
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  expires_at?: number;
}

export interface GenericOAuthLoginResult {
  ok: boolean;
  reason?: string;
}

export interface GenericOAuthDeviceCodeProgress {
  phase: 'device-code';
  verificationUrl: string;
  userCode: string;
  expiresAt: number;
}

export interface GenericOAuthLoginOptions {
  window?: {
    check(): void;
    open(url: string): Promise<void>;
    device(code: GenericOAuthDeviceCodeProgress): Promise<void>;
    beforeCommit?(): Promise<void>;
  };
  assertCurrent?(): void;
  onProgress?: (progress: GenericOAuthDeviceCodeProgress) => void;
  onCredentialPersisted?: (rollback: () => boolean) => void;
}



export { parseModelsListResponse } from "@cindy/model-providers";

export function createGenericOAuthService(ports: { fetchImpl: typeof fetch; refreshAllowed?(): boolean }) {


const log = desktopMakerLogger.child('generic-oauth');

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_MARGIN_MS = 120_000;
const REFRESH_FETCH_TIMEOUT_MS = 15_000;
const TOKEN_EXCHANGE_TIMEOUT_MS = 30_000;
const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('login_cancelled'));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('login_cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

let io: GenericOAuthIo = {
  storage: {
    read: () => null,
    readStrict: () => null,
    write: () => false,
    remove: () => true,
  },
  fetchImpl: ports.fetchImpl,
  openExternal: async () => {
    throw new Error('generic-oauth openExternal not configured');
  },
  now: Date.now,
  sleep: sleepWithAbort,
};

function configureGenericOAuth(partial: Partial<GenericOAuthIo>): void {
  io = { ...io, ...partial };
}

function base64URLEncode(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
const genVerifier = (): string => base64URLEncode(randomBytes(32));
const genChallenge = (v: string): string =>
  base64URLEncode(createHash('sha256').update(v).digest());
const genState = (): string => base64URLEncode(randomBytes(16));

function blobFromTokenResponse(t: TokenResponse, prev?: OAuthTokenBlob | null): OAuthTokenBlob {
  const now = io.now();
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? prev?.refresh_token,
    expires_at: t.expires_at ?? (now + (t.expires_in ? t.expires_in * 1000 : DEFAULT_TOKEN_TTL_MS)),
    obtained_at: now,
    expires_in_provided: Object.hasOwn(t, 'expires_in'),
    scope: t.scope ?? prev?.scope,
  };
}

const blobCache = new Map<string, OAuthTokenBlob | null>();
let nextLoginGeneration = 0;
let cacheGeneration = 0;
const loginGenerations = new Map<string, number>();

function getGenericOAuthLoginGeneration(providerId: string): number {
  return loginGenerations.get(providerId) ?? cacheGeneration;
}

function parseBlob(raw: string | null): OAuthTokenBlob | null {
  if (!raw) return null;
  try {
    const blob = JSON.parse(raw) as OAuthTokenBlob;
    return typeof blob.access_token === 'string' && blob.access_token.length > 0 ? blob : null;
  } catch {
    return null;
  }
}

function readBlob(providerId: string): OAuthTokenBlob | null {
  const cached = blobCache.get(providerId);
  if (cached !== undefined) return cached;
  const raw = io.storage.read(providerId);
  const blob = parseBlob(raw);
  blobCache.set(providerId, blob);
  return blob;
}

function writeBlob(providerId: string, b: OAuthTokenBlob, guard?: () => void): boolean {
  const persisted = io.storage.write(providerId, JSON.stringify(b), guard);
  blobCache.set(providerId, b);
  return persisted;
}

function readCachedLogin(providerId: string): OAuthTokenBlob | null {
  const blob = readBlob(providerId);
  if (blob && !blob.refresh_token && blob.expires_at !== undefined && io.now() >= blob.expires_at) return null;
  return blob;
}

function hasGenericOAuthLogin(providerId: string): boolean {
  return readCachedLogin(providerId) !== null;
}

function logoutGenericOAuth(providerId: string, guard?: () => void): boolean {
  if (!io.storage.remove(providerId, guard)) return false;
  blobCache.set(providerId, null);
  loginGenerations.set(providerId, ++nextLoginGeneration);
  refreshInFlight.delete(providerId);
  refreshBackoffs.delete(providerId);
  return true;
}

function removeGenericOAuthCredentialsReversibly(
  providerId: string,
): (() => boolean) | null {
  let previousRaw: string | null;
  try {
    previousRaw = io.storage.readStrict(providerId);
  } catch (err) {
    log.warn('generic oauth 凭证严格快照失败，拒绝删除', {
      providerId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  const durableBlob = parseBlob(previousRaw);
  if (previousRaw !== null && !durableBlob) return null;
  const cachedBeforeDelete = blobCache.get(providerId);
  const cacheToRestore = cachedBeforeDelete ?? durableBlob;
  if (!logoutGenericOAuth(providerId)) return null;
  return () => {
    if (previousRaw !== null && !io.storage.write(providerId, previousRaw)) return false;
    if (cacheToRestore !== undefined) blobCache.set(providerId, cacheToRestore);
    else blobCache.delete(providerId);
    return true;
  };
}

function resetGenericOAuthMemoryCache(providerId?: string): void {
  if (providerId !== undefined) {
    blobCache.delete(providerId);
    refreshBackoffs.delete(providerId);
    loginGenerations.set(providerId, ++nextLoginGeneration);
    return;
  }
  blobCache.clear();
  refreshInFlight.clear();
  refreshBackoffs.clear();
  cacheGeneration = ++nextLoginGeneration;
  loginGenerations.clear();
}

function isExpiringSoon(b: OAuthTokenBlob): boolean {
  if (!b.expires_at) return false;
  return io.now() >= b.expires_at - REFRESH_MARGIN_MS;
}

const refreshInFlight = new Map<string, { blob: OAuthTokenBlob | null; promise: Promise<void> }>();
const refreshBackoffs = new Map<string, ReturnType<typeof createTokenRefreshBackoff>>();

function miniMaxExpiresAt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error('minimax_invalid_expiry');
  return n > 1e12 ? n : n > 1e9 ? n * 1000 : io.now() + n * 1000;
}

function normalizeProviderToken(tok: TokenResponse, oauth: OAuthProviderDescriptor): TokenResponse {
  if (providerOAuthContract(oauth) !== 'minimax') return tok;
  return { ...tok, expires_at: miniMaxExpiresAt((tok as TokenResponse & { expired_in?: unknown }).expired_in) };
}

function githubForbiddenForOtherReason(response: Response, body: Record<string, unknown> | null): boolean {
  const message = typeof body?.message === 'string' ? body.message : '';
  return response.headers.get('x-ratelimit-remaining') === '0'
    || response.headers.has('retry-after')
    || response.headers.has('x-github-sso')
    || /rate limit|SAML|single sign-on|not accessible by integration/i.test(message);
}

async function copilotToken(githubToken: string, oauth: OAuthProviderDescriptor, signal: AbortSignal, onResponse?: (response: Response) => void): Promise<TokenResponse> {
  const response = await io.fetchImpl(`https://api.${githubCopilotDomain(oauth) ?? 'github.com'}/copilot_internal/v2/token`, {
    headers: { accept: 'application/json', authorization: `Bearer ${githubToken}`,
      'User-Agent': 'GitHubCopilotChat/0.35.0', 'Editor-Version': 'vscode/1.107.0',
      'Editor-Plugin-Version': 'copilot-chat/0.35.0', 'Copilot-Integration-Id': 'vscode-chat' }, signal,
  });
  onResponse?.(response);
  const body = await readJsonObject(response);
  if (response.status === 404 || (response.status === 403 && !githubForbiddenForOtherReason(response, body))) {
    throw new Error('copilot_not_entitled');
  }
  if (!response.ok || typeof body?.token !== 'string' || !body.token
    || typeof body.expires_at !== 'number' || !Number.isFinite(body.expires_at)) {
    throw new Error('copilot_token_exchange_failed');
  }
  return { access_token: body.token, refresh_token: githubToken, expires_at: body.expires_at * 1000 - 300_000 };
}

async function doRefresh(providerId: string, oauth: OAuthProviderDescriptor): Promise<void> {
  const fresh = readBlob(providerId);
  if (fresh === null || !isExpiringSoon(fresh) || !fresh.refresh_token) return;
  const refreshToken = fresh.refresh_token;
  if (refreshBackoffs.get(providerId)?.blocks(refreshToken, 'request') || ports.refreshAllowed?.() === false) return;
  const generation = getGenericOAuthLoginGeneration(providerId);
  const recordFailure = (response?: Response): void => {
    if (getGenericOAuthLoginGeneration(providerId) !== generation || readBlob(providerId) !== fresh) return;
    const backoff = refreshBackoffs.get(providerId) ?? createTokenRefreshBackoff(() => io.now());
    refreshBackoffs.set(providerId, backoff);
    backoff.recordFailure(refreshToken, response ? retryAfterDelayMs(response) : null);
  };
  let res: Response | undefined;
  try {
    if (providerOAuthContract(oauth) === 'copilot') {
      const tok = await copilotToken(refreshToken, oauth, AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS), response => { res = response; });
      if (readBlob(providerId) === fresh) {
        const updated = blobFromTokenResponse(tok, fresh);
        writeBlob(providerId, updated);
        refreshBackoffs.delete(providerId);
        log.info('generic oauth token 刷新成功', { ...credentialTiming(providerId, updated), placeholder: false });
      }
      return;
    }
    const nous = providerOAuthContract(oauth) === 'nous';
    res = await io.fetchImpl(oauth.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...(nous ? { 'x-nous-refresh-token': refreshToken } : {}) },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        ...(nous ? {} : { refresh_token: refreshToken }),
        client_id: oauth.clientId,
      }).toString(),
      signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    log.warn('generic oauth token 刷新请求失败', {
      providerId,
      err: err instanceof Error ? err.message : String(err),
    });
    recordFailure(res);
    return;
  }
  if (!res.ok) {
    recordFailure(res);
    log.warn('generic oauth token 刷新失败', { providerId, status: res.status });
    return;
  }
  let tok: TokenResponse | null = null;
  try {
    tok = normalizeProviderToken((await res.json()) as TokenResponse, oauth);
  } catch {
  }
  if (!tok?.access_token) {
    recordFailure(res);
    return;
  }
  if (readBlob(providerId) !== fresh) return;
  const updated = blobFromTokenResponse(tok, fresh);
  if (!writeBlob(providerId, updated)) {
    log.warn('generic oauth 刷新凭证落盘失败,仅内存态生效', { providerId });
  }
  refreshBackoffs.delete(providerId);
  log.info('generic oauth token 刷新成功', { ...credentialTiming(providerId, updated), placeholder: false });
}

function refreshGenericOAuthIfNeeded(
  providerId: string,
  oauth: OAuthProviderDescriptor,
): Promise<void> {
  const blob = readBlob(providerId);
  const inFlight = refreshInFlight.get(providerId);
  if (inFlight?.blob === blob) return inFlight.promise;
  const promise = doRefresh(providerId, oauth).catch(() => {
    log.warn('generic oauth 刷新异常', { providerId });
  });
  const flight = { blob, promise };
  refreshInFlight.set(providerId, flight);
  void promise.then(() => {
    if (refreshInFlight.get(providerId) === flight) refreshInFlight.delete(providerId);
  });
  return promise;
}

async function readGenericOAuthAccessToken(
  providerId: string,
  oauth: OAuthProviderDescriptor | undefined,
  captureTiming?: (timing: OAuthCredentialTiming) => void,
): Promise<string | null> {
  const generation = getGenericOAuthLoginGeneration(providerId);
  const blob = readBlob(providerId);
  if (!blob) return null;
  if (oauth && isExpiringSoon(blob) && blob.refresh_token) {
    await refreshGenericOAuthIfNeeded(providerId, oauth);
  }
  if (getGenericOAuthLoginGeneration(providerId) !== generation) {
    throw new Error('provider_oauth_login_changed');
  }
  const current = readBlob(providerId);
  if (!current) return null;
  if (current.expires_at !== undefined && io.now() >= current.expires_at) {
    throw new Error('provider_oauth_refresh_failed');
  }
  if (captureTiming) captureTiming(credentialTiming(providerId, current));
  return current.access_token;
}

function readCachedGenericOAuthAccessToken(
  providerId: string,
  _oauth: OAuthProviderDescriptor | undefined,
): string | null {
  return readCachedLogin(providerId)?.access_token ?? null;
}

function readCopilotUsageCredential(providerId: string, oauth: OAuthProviderDescriptor): { key: string; generation: number } | null {
  if (providerOAuthContract(oauth) !== 'copilot') return null;
  const key = readBlob(providerId)?.refresh_token;
  return key ? { key, generation: getGenericOAuthLoginGeneration(providerId) } : null;
}

class CallbackListener {
  private server: Server;
  private expectedState = '';
  private pendingRes: ServerResponse | null = null;
  private callbackLang: OAuthResultPageLang = 'en';
  private resolve: ((code: string) => void) | null = null;
  private reject: ((err: Error) => void) | null = null;
  port = 0;

  constructor(private readonly providerName: string) {
    this.server = createServer();
  }

  async start(fixedPort: number | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', (err: NodeJS.ErrnoException) =>
        reject(
          new Error(
            err.code === 'EADDRINUSE'
              ? `OAuth 回调端口 ${fixedPort} 被占用，请关闭占用进程后重试`
              : `OAuth callback server failed: ${err.message}`,
          ),
        ),
      );
      this.server.listen(fixedPort ?? 0, '127.0.0.1', () => {
        const addr = this.server.address();
        this.port = typeof addr === 'object' && addr ? addr.port : (fixedPort ?? 0);
        resolve();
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
    const parsed = new URL(req.url || '', `http://127.0.0.1:${this.port}`);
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
    const copy = getProviderOAuthResultCopy(lang, this.providerName, BRAND_NAME);
    const action = buildOAuthReturnAction(lang, 'generic-oauth', BRAND_NAME);
    const code = parsed.searchParams.get('code') ?? undefined;
    const state = parsed.searchParams.get('state') ?? undefined;
    if (!code) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderOAuthResultPage({
          htmlLang: OAUTH_RESULT_HTML_LANG[lang],
          variant: 'error',
          title: copy.errorTitle,
          body: copy.missingCodeBody,
          detail:
            parsed.searchParams.get('error_description') ??
            parsed.searchParams.get('error') ??
            undefined,
          action,
        }),
      );
      this.reject?.(new Error('No authorization code received'));
      return;
    }
    if (state !== this.expectedState) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        renderOAuthResultPage({
          htmlLang: OAUTH_RESULT_HTML_LANG[lang],
          variant: 'error',
          title: copy.errorTitle,
          body: copy.invalidStateBody,
          action,
        }),
      );
      this.reject?.(new Error('Invalid state parameter'));
      return;
    }
    this.pendingRes = res;
    this.resolve?.(code);
  }

  succeed(providerName: string): void {
    if (!this.pendingRes) return;
    try {
      this.pendingRes.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      const copy = getProviderOAuthResultCopy(this.callbackLang, providerName, BRAND_NAME);
      this.pendingRes.end(
        renderOAuthResultPage({
          htmlLang: OAUTH_RESULT_HTML_LANG[this.callbackLang],
          variant: 'success',
          title: copy.successTitle,
          body: copy.successBody,
          action: buildOAuthReturnAction(this.callbackLang, 'generic-oauth', BRAND_NAME),
        }),
      );
    } catch {
    }
    this.pendingRes = null;
  }

  fail(detail?: string): void {
    if (!this.pendingRes) return;
    try {
      const copy = getProviderOAuthResultCopy(this.callbackLang, this.providerName, BRAND_NAME);
      this.pendingRes.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
      this.pendingRes.end(
        renderOAuthResultPage({
          htmlLang: OAUTH_RESULT_HTML_LANG[this.callbackLang],
          variant: 'error',
          title: copy.errorTitle,
          body: copy.exchangeFailedBody,
          detail,
          action: buildOAuthReturnAction(this.callbackLang, 'generic-oauth', BRAND_NAME),
        }),
      );
    } catch {
    }
    this.pendingRes = null;
  }

  close(): void {
    if (this.pendingRes) {
      try {
        const copy = getProviderOAuthResultCopy(this.callbackLang, this.providerName, BRAND_NAME);
        this.pendingRes.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        this.pendingRes.end(
          renderOAuthResultPage({
            htmlLang: OAUTH_RESULT_HTML_LANG[this.callbackLang],
            variant: 'error',
            title: copy.errorTitle,
            body: copy.exchangeFailedBody,
            action: buildOAuthReturnAction(this.callbackLang, 'generic-oauth', BRAND_NAME),
          }),
        );
      } catch {
      }
      this.pendingRes = null;
    }
    try {
      this.server.removeAllListeners();
      this.server.close();
    } catch {
    }
  }
}

const activeLogins = new Map<string, { abort: AbortController; close: () => void }>();

function cancelGenericOAuthLogin(providerId: string): void {
  const cur = activeLogins.get(providerId);
  if (!cur) return;
  cur.abort.abort();
  cur.close();
  activeLogins.delete(providerId);
}

function stopGenericOAuth(): void {
  for (const id of [...activeLogins.keys()]) cancelGenericOAuthLogin(id);
  resetGenericOAuthMemoryCache();
}

function safeVerificationUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const value = (await response.json()) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function runDeviceCodeGrant(
  providerId: string,
  oauth: Extract<OAuthProviderDescriptor, { flow: 'device-code' }>,
  abort: AbortController,
  options?: GenericOAuthLoginOptions,
): Promise<TokenResponse> {
  const minimax = providerOAuthContract(oauth) === 'minimax';
  const verifier = minimax ? genVerifier() : '';
  const requestBody = new URLSearchParams(oauth.extraDeviceParams ?? {});
  if (minimax) {
    requestBody.set('response_type', 'code');
    requestBody.set('code_challenge', genChallenge(verifier));
    requestBody.set('code_challenge_method', 'S256');
    requestBody.set('state', genState());
  }
  requestBody.set('client_id', oauth.clientId);
  if (oauth.scopes) requestBody.set('scope', oauth.scopes);
  options?.window?.check();
  const authorizationResponse = await io.fetchImpl(oauth.deviceAuthorizationUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: requestBody.toString(),
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)]),
  });
  const authorization = await readJsonObject(authorizationResponse);
  if (!authorizationResponse.ok) {
    throw new Error(`device_authorization_failed_${authorizationResponse.status}`);
  }

  const deviceCode =
    typeof authorization?.device_code === 'string' ? authorization.device_code : minimax && typeof authorization?.user_code === 'string' ? authorization.user_code : '';
  const userCode = typeof authorization?.user_code === 'string' ? authorization.user_code : '';
  const verificationUrl =
    safeVerificationUrl(authorization?.verification_uri_complete) ??
    safeVerificationUrl(authorization?.verification_uri) ??
    safeVerificationUrl(authorization?.verification_url);
  const expiresInSeconds = minimax ? (miniMaxExpiresAt(authorization?.expired_in) - io.now()) / 1000 : positiveNumber(authorization?.expires_in);
  if (!deviceCode || !userCode || !verificationUrl || !expiresInSeconds) {
    throw new Error('invalid_device_authorization_response');
  }

  const expiresInMs = expiresInSeconds * 1000;
  if (!Number.isFinite(expiresInMs)) {
    throw new Error('invalid_device_authorization_response');
  }
  const expiresAt = io.now() + expiresInMs;
  if (options?.window) await options.window.device({ phase: 'device-code', verificationUrl, userCode, expiresAt });
  presentManagementDeviceCode({ verificationUrl, userCode, expiresAt });
  try {
    options?.onProgress?.({
      phase: 'device-code',
      verificationUrl,
      userCode,
      expiresAt,
    });
  } catch (err) {
    log.warn('generic oauth device-code progress callback failed', {
      providerId,
      err: err instanceof Error ? err.message : String(err),
    });
  }

  let intervalMs = Math.min(
    Math.max(minimax ? (positiveNumber(authorization?.interval) ?? 2_000) : (positiveNumber(authorization?.interval) ?? 5) * 1000, minimax ? 2_000 : 1_000),
    60_000,
  );
  while (io.now() < expiresAt) {
    await io.sleep(Math.min(intervalMs, Math.max(0, expiresAt - io.now())), abort.signal);
    if (abort.signal.aborted) throw new Error('login_cancelled');

    options?.window?.check();
    const response = await io.fetchImpl(oauth.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: minimax ? 'urn:ietf:params:oauth:grant-type:user_code' : 'urn:ietf:params:oauth:grant-type:device_code',
        ...(minimax ? { user_code: deviceCode, code_verifier: verifier } : { device_code: deviceCode }),
        client_id: oauth.clientId,
      }).toString(),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)]),
    });
    const payload = await readJsonObject(response);
    if (
      response.ok &&
      typeof payload?.access_token === 'string' &&
      payload.access_token.length > 0
    ) {
      return payload as unknown as TokenResponse;
    }

    if (minimax && response.ok && payload?.status === 'pending') continue;
    const error = typeof payload?.error === 'string' ? payload.error : '';
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') {
      intervalMs = Math.min(intervalMs + 5_000, 60_000);
      continue;
    }
    if (error === 'access_denied') throw new Error('device_access_denied');
    if (error === 'expired_token') throw new Error('device_code_expired');
    throw new Error(
      error ? `device_token_error_${error}` : `device_token_exchange_failed_${response.status}`,
    );
  }
  throw new Error('device_code_expired');
}

async function exchangeNexusCode(
  tokenUrl: string, code: string, verifier: string, redirectUri: string, signal: AbortSignal,
): Promise<TokenResponse> {
  const response = await io.fetchImpl(tokenUrl, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri,
      display_name: 'cindy-nexus',
    }),
  });
  if (!response.ok) throw new Error('nexus_token_exchange_failed');
  const payload = await readJsonObject(response);
  const key = payload?.api_key;
  if (typeof key !== 'string' || !/^fw_[\x21-\x7e]+$/.test(key) || /["'\\`{}$]/.test(key)
    || typeof payload?.key_id !== 'string' || !payload.key_id.trim()
    || typeof payload.parent !== 'string' || !/^accounts\/[^/]+\/users\/[^/]+$/.test(payload.parent)) {
    throw new Error('nexus_token_invalid');
  }
  const expiry = payload.expire_time;
  if (expiry === undefined) return { access_token: key };
  const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;
  const expiresAt = typeof expiry === 'string' && timestamp.test(expiry) ? Date.parse(expiry) : NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= io.now()) throw new Error('nexus_expiry_invalid');
  return { access_token: key, expires_at: expiresAt };
}

async function runGenericOAuthLogin(
  provider: { id: string; name: string },
  oauth: OAuthProviderDescriptor,
  options?: GenericOAuthLoginOptions,
): Promise<GenericOAuthLoginResult> {
  cancelGenericOAuthLogin(provider.id);

  const contract = providerOAuthContract(oauth);
  const nexus = contract === 'nexus';
  const listener = oauth.flow === 'device-code' ? null : new CallbackListener(provider.name);
  const abort = new AbortController();
  attachManagementAuthorization(() => { abort.abort(); listener?.close(); });
  activeLogins.set(provider.id, {
    abort,
    close: () => listener?.close(),
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    let tok: TokenResponse;
    if (oauth.flow === 'device-code') {
      tok = normalizeProviderToken(await runDeviceCodeGrant(provider.id, oauth, abort, options), oauth);
      if (contract === 'copilot') tok = await copilotToken(tok.access_token, oauth, AbortSignal.any([abort.signal, AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)]));
    } else {
      const verifier = genVerifier();
      const challenge = genChallenge(verifier);
      const state = genState();
      await listener!.start(oauth.redirectPort);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      const redirectUri = `http://127.0.0.1:${listener!.port}/callback`;

      const openrouter = contract === 'openrouter';
      const authUrl = new URL(oauth.authorizeUrl);
      if (!nexus) {
        for (const [key, value] of Object.entries(oauth.extraAuthParams ?? {})) authUrl.searchParams.append(key, value);
      }
      if (openrouter) {
        const callback = new URL(redirectUri);
        callback.searchParams.set('state', state);
        authUrl.searchParams.set('callback_url', callback.toString());
      } else {
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('redirect_uri', redirectUri);
        if (nexus) {
          authUrl.searchParams.set('client', oauth.clientId);
          authUrl.searchParams.set('host', 'Cindy');
        } else {
          authUrl.searchParams.set('client_id', oauth.clientId);
          if (oauth.scopes) authUrl.searchParams.set('scope', oauth.scopes);
        }
      }
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);

      const codePromise = new Promise<string>((resolve, reject) => {
        if (abort.signal.aborted) {
          reject(new Error('login_cancelled'));
          return;
        }
        timer = setTimeout(() => reject(new Error('timeout')), LOGIN_TIMEOUT_MS);
        abort.signal.addEventListener('abort', () => reject(new Error('login_cancelled')), {
          once: true,
        });
        listener!.waitForCode(state).then(resolve, reject);
      });
      codePromise.catch(() => {
      });

      log.info('opening browser for generic oauth', {
        providerId: provider.id,
        port: listener!.port,
      });
      await openManagementAuthorization(authUrl.toString(), options?.window?.open ?? io.openExternal);
      const code = await codePromise;
      options?.window?.check();

      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)]);
      if (nexus) {
        tok = await exchangeNexusCode(oauth.tokenUrl, code, verifier, redirectUri, signal);
      } else {
        const response = await io.fetchImpl(oauth.tokenUrl, {
          method: 'POST',
          headers: { 'content-type': openrouter ? 'application/json' : 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: openrouter
            ? JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' })
            : new URLSearchParams({ grant_type: 'authorization_code', client_id: oauth.clientId,
                code, redirect_uri: redirectUri, code_verifier: verifier }).toString(),
          signal,
        });
        if (!response.ok) {
          const body = await response.text().catch(() => '');
          throw new Error(`Token exchange failed (${response.status}): ${body.slice(0, 200)}`);
        }
        const payload = await response.json();
        tok = openrouter ? { access_token: payload.key, expires_at: Number.MAX_SAFE_INTEGER } : payload as TokenResponse;
        if (typeof tok.access_token !== 'string' || !tok.access_token.trim()) throw new Error('token 响应缺 access_token');
      }
    }

    if (abort.signal.aborted) throw new Error('login_cancelled');
    if (options?.window?.beforeCommit) await options.window.beforeCommit();
    assertManagementAuthorizationCurrent();
    options?.window?.check();
    options?.assertCurrent?.();
    const persistedBlob = blobFromTokenResponse(tok);
    loginGenerations.set(provider.id, ++nextLoginGeneration);
    refreshBackoffs.delete(provider.id);
    if (!writeBlob(provider.id, persistedBlob, options?.window?.check)) {
      blobCache.set(provider.id, null);
      throw new Error('凭证写入本机安全存储失败,请检查系统钥匙串/加密服务后重试');
    }
    const persistedRaw = JSON.stringify(persistedBlob);
    options?.onCredentialPersisted?.(() => {
      let currentRaw: string | null;
      try {
        currentRaw = io.storage.readStrict(provider.id);
      } catch (err) {
        log.warn('generic oauth 取消回滚无法严格核对持久凭证', {
          providerId: provider.id,
          err: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
      if (currentRaw !== persistedRaw) return true;
      return logoutGenericOAuth(provider.id);
    });
    listener?.succeed(provider.name);
    log.info('generic oauth login success', { providerId: provider.id, scope: tok.scope });
    return { ok: true };
  } catch (err) {
    const msg = options?.window || nexus ? 'login_failed' : err instanceof Error ? err.message : String(err);
    listener?.fail(msg);
    log.warn('generic oauth login failed', { providerId: provider.id, error: msg });
    return { ok: false, reason: abort.signal.aborted ? 'login_cancelled' : msg };
  } finally {
    if (timer) clearTimeout(timer);
    listener?.close();
    if (activeLogins.get(provider.id)?.abort === abort) activeLogins.delete(provider.id);
  }
}

function deriveModelsDiscoveryUrl(baseUrl: string, options?: { clientVersion?: string }): string {
  const copilot = copilotModelsRequest(baseUrl);
  if (copilot) return copilot.url;
  const url = new URL(baseUrl);
  url.hash = '';
  let pathname = url.pathname;
  while (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  url.pathname = /(?:\/v\d+|\/backend-api\/codex)$/i.test(pathname)
    ? `${pathname}/models`
    : `${pathname === '/' ? '' : pathname}/v1/models`;
  if (options?.clientVersion) url.searchParams.set('client_version', options.clientVersion);
  return url.toString();
}

async function discoverGenericOAuthModels(
  providerId: string,
  oauth: OAuthProviderDescriptor,
  discoveryUrl?: string,
  agent?: AgentKind,
  isOwnerCurrent: () => boolean = () => true,
): Promise<DiscoveredModel[] | null> {
  if (providerOAuthContract(oauth) === 'nexus') return null;
  const login = getGenericOAuthLoginGeneration(providerId);
  const isCurrent = () => isOwnerCurrent() && getGenericOAuthLoginGeneration(providerId) === login;
  const configuredUrl = discoveryUrl ?? oauth.modelsDiscoveryUrl;
  if (!configuredUrl || !isCurrent()) return null;
  let token: string | null;
  try {
    token = await readGenericOAuthAccessToken(providerId, oauth);
  } catch {
    return null;
  }
  if (!token || !isCurrent()) return null;
  const accountUrl = resolveCopilotAccountUrl(configuredUrl, token);
  const copilot = copilotModelsRequest(accountUrl);
  const url = copilot?.url ?? accountUrl;
  const headers: Record<string, string> = { ...copilot?.headers, authorization: `Bearer ${token}` };
  if (agent === 'claude-code' && !copilot && !isOpenRouterModelsUrl(url)) headers['anthropic-version'] = '2023-06-01';
  let res: Response;
  try {
    res = await io.fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return null;
  }
  if (!isCurrent()) return null;
  const pageDeadline = Date.now() + 30_000;
  const models = await collectModelDiscoveryPages(json, url, async nextUrl => {
    if (!isCurrent()) throw new Error('catalog operation is no longer current');
    if (Date.now() >= pageDeadline) throw new Error('catalog deadline exceeded');
    const page = await io.fetchImpl(nextUrl, { headers, redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1, Math.min(REFRESH_FETCH_TIMEOUT_MS, pageDeadline - Date.now()))) });
    if (!page.ok) { await page.body?.cancel(); throw new Error('catalog page failed'); }
    return page.json();
  });
  return isCurrent() && models
    ? issueModelSourceSnapshot(models, agent ?? 'claude-code', modelSourceRequestSignature(url, { headers }))
    : null;
}
return { readCopilotUsageCredential, readGenericOAuthAccessToken, getGenericOAuthLoginGeneration, configureGenericOAuth, hasGenericOAuthLogin, logoutGenericOAuth, removeGenericOAuthCredentialsReversibly, resetGenericOAuthMemoryCache, refreshGenericOAuthIfNeeded, readCachedGenericOAuthAccessToken, cancelGenericOAuthLogin, stopGenericOAuth, runGenericOAuthLogin, deriveModelsDiscoveryUrl, discoverGenericOAuthModels };
}
