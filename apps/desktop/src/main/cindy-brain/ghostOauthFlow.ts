import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { GHOST_OAUTH_RESERVED_AUTHORIZE_PARAMS, ghostNetworkHostMatches } from '../../shared/ghost.js';
import {
  buildOAuthReturnAction,
  getGhostOAuthResultCopy,
  OAUTH_RESULT_HTML_LANG,
  pickOAuthResultPageLang,
  renderOAuthResultPage,
  type GhostOAuthErrorKind,
  type OAuthResultPageLang,
} from '../oauthResultPage.js';

export interface GhostOauthClientConfig {
  authorizeUrl: string;
  tokenUrl: string;
  deviceAuthorizationUrl?: string;
  scopes: readonly string[];
  scopeDelimiter?: string;
  scopeParam?: 'scope' | 'user_scope';
  clientId?: string;
  clientSecret?: string;
  pkce?: boolean;
  extraAuthorizeParams?: Record<string, string>;
  redirectPort?: number;
  tokenBroker?: string;
  publicRedirectUri?: string;
  callbackPath?: string;
  corsDeliveryHosts?: readonly string[];
}

const RESERVED_AUTHORIZE_PARAMS: ReadonlySet<string> = new Set(
  GHOST_OAUTH_RESERVED_AUTHORIZE_PARAMS,
);

export interface GhostCallbackCorsAllowlist {
  origins: ReadonlySet<string>;
  hostPatterns: readonly string[];
}

export function ghostCallbackCorsAllowlist(
  config: Pick<GhostOauthClientConfig, 'authorizeUrl' | 'tokenUrl' | 'corsDeliveryHosts'>,
): GhostCallbackCorsAllowlist {
  const origins = new Set<string>();
  for (const raw of [config.authorizeUrl, config.tokenUrl]) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:') origins.add(url.origin);
    } catch {
    }
  }
  return { origins, hostPatterns: config.corsDeliveryHosts ?? [] };
}

function isAllowedDeliveryOrigin(
  allowlist: GhostCallbackCorsAllowlist,
  origin: string,
): boolean {
  if (allowlist.origins.has(origin)) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const hostname = url.hostname.toLowerCase();
  return allowlist.hostPatterns.some((pattern) => ghostNetworkHostMatches(pattern, hostname));
}

export function ghostCallbackCorsHeaders(
  allowlist: GhostCallbackCorsAllowlist,
  origin: string | undefined,
): Record<string, string> {
  if (!origin || !isAllowedDeliveryOrigin(allowlist, origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    Vary: 'Origin',
  };
}

export interface GhostOauthTokenBundle {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  grantedScope: string | null;
}

export type GhostOauthFlowError =
  | 'INVALID_CONFIG'
  | 'LISTEN_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'CALLBACK_INVALID'
  | 'EXCHANGE_FAILED'
  | 'SERVICE_UNAVAILABLE'
  | 'NETWORK';

export type GhostOauthFlowResult =
  | { ok: true; bundle: GhostOauthTokenBundle }
  | { ok: false; error: GhostOauthFlowError; detail?: string };

export type GhostOauthRefreshResult =
  | { ok: true; bundle: GhostOauthTokenBundle }
  | { ok: false; error: 'EXCHANGE_FAILED' | 'SERVICE_UNAVAILABLE' | 'NETWORK'; invalidGrant: boolean; detail?: string; reauthorizationSuggested?: true };

export type GhostOauthBrokerResult =
  | { ok: true; bundle: GhostOauthTokenBundle }
  | { ok: false; error: 'EXCHANGE_FAILED' | 'SERVICE_UNAVAILABLE' | 'NETWORK'; invalidGrant: boolean; detail?: string; reauthorizationSuggested?: true };

export type GhostOauthBrokerBootstrapResult =
  | { ok: true; clientId: string; transactionId?: string }
  | { ok: false; error: 'EXCHANGE_FAILED' | 'SERVICE_UNAVAILABLE' | 'NETWORK'; detail?: string };

export interface GhostOauthBrokerClient {
  bootstrap?(
    slug: string,
    params: { redirectUri: string },
  ): Promise<GhostOauthBrokerBootstrapResult | null>;
  exchange(
    slug: string,
    params: { code: string; redirectUri: string; codeVerifier?: string; transactionId?: string },
  ): Promise<GhostOauthBrokerResult>;
  refresh(slug: string, params: { refreshToken: string }): Promise<GhostOauthBrokerResult>;
}

export interface GhostOauthLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface StartGhostOauthFlowOptions {
  remote?: import('../plugin-oauth/context.js').RemoteOauthContext;
  config: GhostOauthClientConfig;
  openExternal(url: string): void | Promise<void>;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
  brandName?: string;
  reclaimPort?: (port: number) => Promise<boolean>;
  broker?: GhostOauthBrokerClient;
  logger?: GhostOauthLogger;
  presentDeviceUserCode?: (prompt: GhostOauthDeviceUserCodePrompt) => (() => void) | void;
}

export interface GhostOauthDeviceUserCodePrompt {
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
}

const FLOW_TIMEOUT_DEFAULT_MS = 5 * 60 * 1000;
const DEVICE_FLOW_MAX_MS = 15 * 60 * 1000;
const DEVICE_FLOW_DEFAULT_EXPIRES_MS = 5 * 60 * 1000;
const DEVICE_POLL_DEFAULT_INTERVAL_MS = 5 * 1000;
const DEVICE_POLL_MIN_INTERVAL_MS = 1 * 1000;
const DEVICE_POLL_MAX_NETWORK_FAILURES = 3;
const DEVICE_REQUEST_TIMEOUT_MS = 30 * 1000;
const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const TOKEN_RESPONSE_MAX_BYTES = 256 * 1024;
export const EXPIRY_SAFETY_MARGIN_MS = 60 * 1000;
const CALLBACK_PATH = '/callback';

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

type OauthErrorKind = GhostOAuthErrorKind;

function successHtml(brandName: string, lang: OAuthResultPageLang): string {
  const s = getGhostOAuthResultCopy(lang);
  const body = s.successBody.replace('{brand}', () => brandName);
  return renderOAuthResultPage({
    htmlLang: OAUTH_RESULT_HTML_LANG[lang],
    variant: 'success',
    title: s.successTitle,
    brandName,
    body,
    action: buildOAuthReturnAction(lang, 'ghost-oauth', brandName),
  });
}

function errorHtml(
  kind: OauthErrorKind,
  lang: OAuthResultPageLang,
  brandName: string,
  detail?: string,
): string {
  const s = getGhostOAuthResultCopy(lang);
  const body = s.errors[kind]
    .replace('{brand}', () => brandName)
    .replace('{detail}', () => detail ?? '');
  return renderOAuthResultPage({
    htmlLang: OAUTH_RESULT_HTML_LANG[lang],
    variant: 'error',
    title: s.errorTitle,
    brandName,
    body,
    action: buildOAuthReturnAction(lang, 'ghost-oauth', brandName),
  });
}

async function readBoundedText(res: Response): Promise<string | null> {
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > TOKEN_RESPONSE_MAX_BYTES) return null;
  return text;
}

interface TokenEndpointResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  error?: unknown;
}

function toBundle(
  parsed: TokenEndpointResponse,
  previousRefreshToken?: string,
): GhostOauthTokenBundle | null {
  if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) return null;
  const expiresIn =
    typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in)
      ? parsed.expires_in
      : null;
  const refreshToken =
    typeof parsed.refresh_token === 'string' && parsed.refresh_token.length > 0
      ? parsed.refresh_token
      : (previousRefreshToken ?? null);
  return {
    accessToken: parsed.access_token,
    refreshToken,
    expiresAt:
      expiresIn !== null
        ? Date.now() + Math.max(0, expiresIn * 1000 - EXPIRY_SAFETY_MARGIN_MS)
        : null,
    grantedScope: typeof parsed.scope === 'string' && parsed.scope.length > 0 ? parsed.scope : null,
  };
}

function summarizeTokenError(status: number, text: string | null): string {
  let hint = '';
  if (text) {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; error_description?: unknown };
      const code = typeof parsed.error === 'string' ? parsed.error : '';
      const desc = typeof parsed.error_description === 'string' ? parsed.error_description : '';
      hint = [code, desc].filter(Boolean).join(': ');
    } catch {
      hint = text;
    }
  }
  return `HTTP ${status}${hint ? ` ${hint.slice(0, 200)}` : ''}`;
}

function isInvalidGrant(text: string | null): boolean {
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    return parsed.error === 'invalid_grant';
  } catch {
    return false;
  }
}

let activeAbort: (() => void) | null = null;
const remoteAborts = new Set<() => void>();

let activeSettled: Promise<void> | null = null;

export function cancelActiveGhostOauthFlow(): void {
  activeAbort?.();
  for (const abort of remoteAborts) abort();
}

export async function startGhostOauthFlow(
  opts: StartGhostOauthFlowOptions,
): Promise<GhostOauthFlowResult> {
  const { config } = opts;

  if (!config.clientId && !config.tokenBroker) {
    return { ok: false, error: 'INVALID_CONFIG', detail: 'clientId 未配置' };
  }
  if (!isSafeHttpsUrl(config.authorizeUrl)) {
    return {
      ok: false,
      error: 'INVALID_CONFIG',
      detail: 'authorizeUrl 必须是 https 且不含内嵌凭证',
    };
  }
  if (!isSafeHttpsUrl(config.tokenUrl)) {
    return { ok: false, error: 'INVALID_CONFIG', detail: 'tokenUrl 必须是 https 且不含内嵌凭证' };
  }
  if (config.tokenBroker && !opts.broker) {
    return {
      ok: false,
      error: 'INVALID_CONFIG',
      detail: 'tokenBroker 已声明但主机未接线 broker 通道',
    };
  }
  if (config.publicRedirectUri !== undefined && !isSafeHttpsUrl(config.publicRedirectUri)) {
    return {
      ok: false,
      error: 'INVALID_CONFIG',
      detail: 'publicRedirectUri 必须是 https 且不含内嵌凭证',
    };
  }
  if (config.deviceAuthorizationUrl !== undefined) {
    if (!isSafeHttpsUrl(config.deviceAuthorizationUrl)) {
      return {
        ok: false,
        error: 'INVALID_CONFIG',
        detail: 'deviceAuthorizationUrl 必须是 https 且不含内嵌凭证',
      };
    }
    if (config.tokenBroker !== undefined) {
      return {
        ok: false,
        error: 'INVALID_CONFIG',
        detail: '设备码登录不支持 tokenBroker',
      };
    }
  }

  let cancelledFlag = false;
  let signalCancelled: () => void = () => undefined;
  const cancelledPromise = new Promise<'cancelled'>((resolve) => {
    signalCancelled = () => {
      cancelledFlag = true;
      opts.remote?.finish(false);
      resolve('cancelled');
    };
  });
  if (opts.remote) remoteAborts.add(signalCancelled);
  else {
    activeAbort?.();
    activeAbort = signalCancelled;
  }
  const cancellation: FlowCancellation = {
    cancelledPromise,
    isCancelled: () => cancelledFlag,
    myAbort: signalCancelled,
  };

  const prior = opts.remote ? null : activeSettled;
  const run = (async (): Promise<GhostOauthFlowResult> => {
    if (prior) await prior.catch(() => undefined);
    if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
    return opts.config.deviceAuthorizationUrl !== undefined
      ? runGhostDeviceFlow(opts, cancellation)
      : runGhostOauthFlow(opts, cancellation);
  })();
  if (opts.remote) {
    try {
      const result = await run;
      if (!result.ok) {
        opts.remote.finish(false);
        return { ok: false, error: result.error };
      }
      return result;
    } catch {
      opts.remote.finish(false);
      return { ok: false, error: 'CANCELLED' };
    } finally {
      remoteAborts.delete(signalCancelled);
    }
  }
  activeSettled = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

interface FlowCancellation {
  cancelledPromise: Promise<'cancelled'>;
  isCancelled(): boolean;
  myAbort: () => void;
}

async function runGhostOauthFlow(
  opts: StartGhostOauthFlowOptions,
  cancellation: FlowCancellation,
): Promise<GhostOauthFlowResult> {
  const { config, openExternal, fetchImpl } = opts;
  const logger: GhostOauthLogger | undefined = opts.remote && opts.logger ? {
    info: message => opts.logger!.info(message),
    warn: message => opts.logger!.warn(message),
  } : opts.logger;
  const timeoutMs = opts.timeoutMs ?? FLOW_TIMEOUT_DEFAULT_MS;
  const brandName = opts.brandName ?? BRAND_NAME;

  const usePkce = config.pkce !== false;
  const state = base64Url(crypto.randomBytes(32));
  const verifier = usePkce ? base64Url(crypto.randomBytes(32)) : null;
  const challenge = verifier
    ? base64Url(crypto.createHash('sha256').update(verifier).digest())
    : null;

  const listenOnce = (): Promise<{ server: http.Server; port: number }> =>
    new Promise((resolve, reject) => {
      const srv = http.createServer();
      srv.on('error', reject);
      srv.listen(config.redirectPort ?? 0, '127.0.0.1', () => {
        const addr = srv.address();
        if (typeof addr === 'object' && addr && typeof addr.port === 'number') {
          resolve({ server: srv, port: addr.port });
        } else {
          srv.close();
          reject(new Error('loopback listen 返回了意外的地址形态'));
        }
      });
    });

  let listener: { server: http.Server; port: number } | null = null;
  let listenErr: unknown = null;
  try {
    listener = await listenOnce();
  } catch (err) {
    listenErr = err;
  }
  if (!listener && config.redirectPort && opts.reclaimPort && !opts.remote) {
    logger?.warn('ghost oauth 钉死端口被占,尝试自动回收', { port: config.redirectPort });
    const reclaimed = await opts.reclaimPort(config.redirectPort).catch(() => false);
    if (reclaimed) {
      for (let attempt = 0; attempt < 5 && !listener && !cancellation.isCancelled(); attempt += 1) {
        try {
          listener = await listenOnce();
        } catch (err) {
          listenErr = err;
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
  }
  if (!listener) {
    if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
    logger?.warn('ghost oauth loopback 监听失败', {
      port: config.redirectPort ?? 0,
      err: String(listenErr),
    });
    const detail = config.redirectPort
      ? opts.reclaimPort
        ? `本机端口 ${config.redirectPort} 被占用且无法自动释放,请手动关闭占用它的程序后重试`
        : `本机端口 ${config.redirectPort} 被其它程序占用,请关闭占用它的程序后重试`
      : String(listenErr);
    return { ok: false, error: 'LISTEN_FAILED', detail };
  }
  const { server, port } = listener;

  const callbackPath = config.callbackPath ?? CALLBACK_PATH;
  const redirectUri = config.publicRedirectUri ?? `http://127.0.0.1:${port}${callbackPath}`;

  const callback = new Promise<
    { kind: 'code'; code: string } | { kind: 'invalid'; detail: string }
  >((resolve) => {
    let settled = false;
    const finish = (
      v: { kind: 'code'; code: string } | { kind: 'invalid'; detail: string },
    ): void => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const corsAllowlist = ghostCallbackCorsAllowlist(config);
    server.on('request', (req, res) => {
      if (opts.remote) { res.writeHead(404); res.end(); return; }
      const lang = pickOAuthResultPageLang(
        typeof req.headers['accept-language'] === 'string'
          ? req.headers['accept-language']
          : undefined,
      );
      const cors = ghostCallbackCorsHeaders(
        corsAllowlist,
        typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      );
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/favicon.ico') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (url.pathname !== callbackPath) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
          return;
        }
        const gotState = url.searchParams.get('state');
        if (gotState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', ...cors });
          res.end(errorHtml('invalid-callback', lang, brandName));
          return;
        }
        const err = url.searchParams.get('error');
        if (err) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', ...cors });
          res.end(errorHtml('provider-error', lang, brandName, err));
          finish({ kind: 'invalid', detail: `authorize error=${err}` });
          return;
        }
        const code = url.searchParams.get('code');
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', ...cors });
          res.end(errorHtml('invalid-callback', lang, brandName));
          finish({ kind: 'invalid', detail: 'callback 缺 code 参数' });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cors });
        res.end(successHtml(brandName, lang));
        finish({ kind: 'code', code });
      } catch (err2) {
        try {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8', ...cors });
          res.end(errorHtml('internal', lang, brandName));
        } catch {
        }
        finish({ kind: 'invalid', detail: `callback 处理异常 ${String(err2)}` });
      }
    });
  });

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timeoutHandle = setTimeout(() => resolve('timeout'), timeoutMs);
  });

  const remoteAbort = new AbortController();
  let callbackReceived = false;
  try {
    if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
    let clientId = config.clientId;
    let transactionId: string | undefined;
    const bootstrapping = config.tokenBroker
      ? opts.broker?.bootstrap?.(config.tokenBroker, { redirectUri })
      : undefined;
    const issued = bootstrapping
      ? await Promise.race([bootstrapping, timeout, cancellation.cancelledPromise])
      : null;
    if (issued === 'timeout') return { ok: false, error: 'TIMEOUT' };
    if (issued === 'cancelled') return { ok: false, error: 'CANCELLED' };
    if (issued) {
      if (!issued.ok) {
        logger?.warn('ghost oauth broker 获取授权应用失败', { slug: config.tokenBroker, error: issued.error });
        return { ok: false, error: issued.error, detail: issued.detail };
      }
      ({ clientId, transactionId } = issued);
    }
    if (!clientId) return { ok: false, error: 'INVALID_CONFIG', detail: 'clientId 未配置' };
    if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
    const authorizeUrl = new URL(config.authorizeUrl);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('state', state);
    const scopeParam = config.scopeParam ?? 'scope';
    if (config.scopes.length > 0) {
      authorizeUrl.searchParams.set(scopeParam, config.scopes.join(config.scopeDelimiter ?? ' '));
    }
    if (challenge) {
      authorizeUrl.searchParams.set('code_challenge', challenge);
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    }
    for (const [key, value] of Object.entries(config.extraAuthorizeParams ?? {})) {
      if (RESERVED_AUTHORIZE_PARAMS.has(key) || key === scopeParam) continue;
      authorizeUrl.searchParams.set(key, value);
    }
    opts.remote?.assertCurrent();
    if (opts.remote) await new Promise<void>(resolve => server.close(() => resolve()));
    const remoteCallback = opts.remote?.authorize({
      authorizeUrl: authorizeUrl.toString(), callbackUrl: `http://127.0.0.1:${port}${callbackPath}`,
      state, corsOrigins: [...ghostCallbackCorsAllowlist(config).origins],
      corsHosts: [...(config.corsDeliveryHosts ?? [])],
    }, remoteAbort.signal).then(value => {
      opts.remote?.assertCurrent();
      if (value.state !== state) return { kind: 'invalid' as const, detail: 'remote callback rejected' };
      return 'code' in value ? { kind: 'code' as const, code: value.code } :
        { kind: 'invalid' as const, detail: 'remote authorization denied' };
    });
    if (!opts.remote) await openExternal(authorizeUrl.toString());
    logger?.info(opts.remote ? 'ghost oauth 等待控制端授权' : 'ghost oauth 授权页已拉起', {
      host: authorizeUrl.hostname, port,
    });

    const outcome = await Promise.race([remoteCallback ?? callback, timeout, cancellation.cancelledPromise]);

    if (outcome === 'timeout') return { ok: false, error: 'TIMEOUT' };
    if (outcome === 'cancelled') return { ok: false, error: 'CANCELLED' };
    if (outcome.kind === 'invalid')
      return { ok: false, error: 'CALLBACK_INVALID', detail: outcome.detail };
    callbackReceived = true;
    opts.remote?.assertCurrent();

    if (config.tokenBroker && opts.broker) {
      const brokered = await opts.broker.exchange(config.tokenBroker, {
        code: outcome.code,
        redirectUri,
        ...(verifier !== null ? { codeVerifier: verifier } : {}),
        ...(transactionId !== undefined ? { transactionId } : {}),
      });
      opts.remote?.assertCurrent();
      if (!brokered.ok) {
        logger?.warn('ghost oauth broker 交换失败', {
          slug: config.tokenBroker,
          error: brokered.error,
        });
        return { ok: false, error: brokered.error, detail: brokered.detail };
      }
      logger?.info('ghost oauth 授权完成(broker)', {
        slug: config.tokenBroker,
        hasRefreshToken: brokered.bundle.refreshToken !== null,
        grantedScope: brokered.bundle.grantedScope,
      });
      return { ok: true, bundle: brokered.bundle };
    }

    const form = new URLSearchParams();
    form.set('grant_type', 'authorization_code');
    form.set('code', outcome.code);
    form.set('redirect_uri', redirectUri);
    form.set('client_id', clientId);
    if (config.clientSecret) form.set('client_secret', config.clientSecret);
    if (verifier) form.set('code_verifier', verifier);
    for (const resource of authorizeUrl.searchParams.getAll('resource')) {
      form.append('resource', resource);
    }

    let res: Response;
    try {
      res = await fetchImpl(config.tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
      });
    } catch (err) {
      logger?.warn('ghost oauth token 交换网络失败', {
        host: new URL(config.tokenUrl).hostname,
        err: String(err),
      });
      return { ok: false, error: 'NETWORK', detail: String(err) };
    }

    const text = await readBoundedText(res);
    opts.remote?.assertCurrent();
    if (!res.ok) {
      const detail = summarizeTokenError(res.status, text);
      logger?.warn('ghost oauth token 交换被拒', {
        host: new URL(config.tokenUrl).hostname,
        status: res.status,
      });
      return { ok: false, error: 'EXCHANGE_FAILED', detail };
    }
    let parsed: TokenEndpointResponse;
    try {
      parsed = JSON.parse(text ?? '') as TokenEndpointResponse;
    } catch {
      return { ok: false, error: 'EXCHANGE_FAILED', detail: 'token 端点响应不是合法 JSON' };
    }
    const bundle = toBundle(parsed);
    if (!bundle)
      return { ok: false, error: 'EXCHANGE_FAILED', detail: 'token 端点响应缺少 access_token' };
    logger?.info('ghost oauth 授权完成', {
      host: new URL(config.tokenUrl).hostname,
      hasRefreshToken: bundle.refreshToken !== null,
    });
    return { ok: true, bundle };
  } finally {
    if (!callbackReceived) remoteAbort.abort();
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (activeAbort === cancellation.myAbort) activeAbort = null;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

interface DeviceAuthorizationResponse {
  device_code?: unknown;
  user_code?: unknown;
  verification_uri?: unknown;
  verification_uri_complete?: unknown;
  verification_url?: unknown;
  expires_in?: unknown;
  interval?: unknown;
}

function positiveSeconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function safeVerificationUrl(raw: unknown, config: GhostOauthClientConfig): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return null;
  const hostname = url.hostname.toLowerCase();
  const declaredHosts = new Set<string>();
  for (const declared of [config.deviceAuthorizationUrl, config.authorizeUrl, config.tokenUrl]) {
    if (!declared) continue;
    try {
      declaredHosts.add(new URL(declared).hostname.toLowerCase());
    } catch {
    }
  }
  if (
    declaredHosts.has(hostname) ||
    (config.corsDeliveryHosts ?? []).some((pattern) => ghostNetworkHostMatches(pattern, hostname))
  ) {
    return url.toString();
  }
  return null;
}

function safeUserCode(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,30}[A-Za-z0-9])?$/.test(raw)
    ? raw
    : null;
}

function readOauthError(text: string | null): string {
  if (!text) return '';
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    return typeof parsed.error === 'string' ? parsed.error : '';
  } catch {
    return '';
  }
}

function sleepUnlessCancelled(ms: number, cancellation: FlowCancellation): Promise<boolean> {
  if (cancellation.isCancelled()) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(!cancellation.isCancelled()), ms);
    void cancellation.cancelledPromise.then(() => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function runGhostDeviceFlow(
  opts: StartGhostOauthFlowOptions,
  cancellation: FlowCancellation,
): Promise<GhostOauthFlowResult> {
  const { config, fetchImpl } = opts;
  const logger: GhostOauthLogger | undefined = opts.remote && opts.logger ? {
    info: message => opts.logger!.info(message),
    warn: message => opts.logger!.warn(message),
  } : opts.logger;
  const deviceAuthorizationUrl = config.deviceAuthorizationUrl!;
  const clientId = config.clientId!;
  const inflight = new AbortController();
  void cancellation.cancelledPromise.then(() => inflight.abort());
  const remoteAbort = new AbortController();
  let remoteOpened = false;
  let releasePrompt: (() => void) | void = undefined;
  const requestSignal = () =>
    AbortSignal.any([inflight.signal, AbortSignal.timeout(DEVICE_REQUEST_TIMEOUT_MS)]);
  try {
    const form = new URLSearchParams();
    form.set('client_id', clientId);
    if (config.scopes.length > 0) form.set('scope', config.scopes.join(config.scopeDelimiter ?? ' '));
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };
    if (config.clientSecret) {
      const basic = Buffer.from(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(config.clientSecret)}`,
        'utf8',
      ).toString('base64');
      headers.Authorization = `Basic ${basic}`;
    }
    let res: Response;
    let text: string | null;
    try {
      res = await fetchImpl(deviceAuthorizationUrl, {
        method: 'POST',
        headers,
        body: form.toString(),
        redirect: 'error',
        signal: requestSignal(),
      });
      text = await readBoundedText(res);
    } catch (err) {
      if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
      logger?.warn('ghost oauth 设备码申请网络失败', {
        host: new URL(deviceAuthorizationUrl).hostname,
        err: String(err),
      });
      return { ok: false, error: 'NETWORK', detail: String(err) };
    }
    opts.remote?.assertCurrent();
    if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
    if (!res.ok) {
      logger?.warn('ghost oauth 设备码申请被拒', {
        host: new URL(deviceAuthorizationUrl).hostname,
        status: res.status,
      });
      return { ok: false, error: 'EXCHANGE_FAILED', detail: summarizeTokenError(res.status, text) };
    }
    let authorization: DeviceAuthorizationResponse;
    try {
      authorization = JSON.parse(text ?? '') as DeviceAuthorizationResponse;
    } catch {
      return { ok: false, error: 'EXCHANGE_FAILED', detail: '设备码端点响应不是合法 JSON' };
    }
    const deviceCode =
      typeof authorization.device_code === 'string' && authorization.device_code.length > 0
        ? authorization.device_code
        : null;
    const userCode = safeUserCode(authorization.user_code);
    const completeUrl = safeVerificationUrl(authorization.verification_uri_complete, config);
    const plainUrl =
      safeVerificationUrl(authorization.verification_uri, config) ??
      safeVerificationUrl(authorization.verification_url, config);
    const verificationUrl = completeUrl ?? plainUrl;
    if (!deviceCode || !userCode || !verificationUrl) {
      let offeredHost: string | null = null;
      for (const raw of [
        authorization.verification_uri_complete,
        authorization.verification_uri,
        authorization.verification_url,
      ]) {
        if (typeof raw !== 'string') continue;
        try {
          offeredHost = new URL(raw).hostname;
          break;
        } catch {
        }
      }
      logger?.warn('ghost oauth 设备码响应不完整或确认页不在授权域名内', {
        host: new URL(deviceAuthorizationUrl).hostname,
        hasDeviceCode: deviceCode !== null,
        hasUserCode: userCode !== null,
        hasVerificationUrl: verificationUrl !== null,
        offeredHost,
      });
      return {
        ok: false,
        error: 'EXCHANGE_FAILED',
        detail:
          deviceCode && userCode && offeredHost
            ? `确认页域名 ${offeredHost} 不在插件声明的授权域名内(可声明进 network.hosts)`
            : '设备码端点响应缺少 device_code / user_code 或确认页地址',
      };
    }
    const expiresInMs =
      (positiveSeconds(authorization.expires_in) ?? DEVICE_FLOW_DEFAULT_EXPIRES_MS / 1000) * 1000;
    const startedAt = Date.now();
    let deadline = startedAt + Math.min(expiresInMs, DEVICE_FLOW_MAX_MS);
    if (opts.timeoutMs !== undefined) deadline = Math.min(deadline, startedAt + opts.timeoutMs);
    if (opts.remote?.expiresAt !== undefined) deadline = Math.min(deadline, opts.remote.expiresAt);
    let intervalMs = Math.max(
      (positiveSeconds(authorization.interval) ?? DEVICE_POLL_DEFAULT_INTERVAL_MS / 1000) * 1000,
      DEVICE_POLL_MIN_INTERVAL_MS,
    );

    if (opts.remote) {
      if (!opts.remote.authorizePlugin) {
        return { ok: false, error: 'INVALID_CONFIG', detail: '控制端不支持设备码登录,请更新后重试' };
      }
      opts.remote.assertCurrent();
      try {
        await Promise.race([
          opts.remote.authorizePlugin(
            {
              kind: 'authorization',
              state: base64Url(crypto.randomBytes(32)),
              request: { kind: 'device', url: verificationUrl, userCode, expiresAt: deadline },
            },
            remoteAbort.signal,
          ),
          cancellation.cancelledPromise,
        ]);
      } catch {
        return { ok: false, error: 'CANCELLED' };
      }
      if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
      remoteOpened = true;
      opts.remote.assertCurrent();
    } else {
      if (!completeUrl && opts.presentDeviceUserCode) {
        try {
          releasePrompt = opts.presentDeviceUserCode({
            userCode,
            verificationUrl,
            expiresAt: deadline,
          });
        } catch (err) {
          logger?.warn('ghost oauth 设备码展示失败', { err: String(err) });
        }
      }
      await opts.openExternal(verificationUrl);
    }
    logger?.info(opts.remote ? 'ghost oauth 等待控制端确认设备码' : 'ghost oauth 设备码确认页已拉起', {
      host: new URL(verificationUrl).hostname,
      withCode: completeUrl !== null,
    });

    let networkFailures = 0;
    while (Date.now() < deadline) {
      const wait = Math.min(intervalMs, Math.max(0, deadline - Date.now()));
      if (!(await sleepUnlessCancelled(wait, cancellation))) return { ok: false, error: 'CANCELLED' };
      if (Date.now() >= deadline) break;
      opts.remote?.assertCurrent();
      const pollForm = new URLSearchParams();
      pollForm.set('grant_type', DEVICE_CODE_GRANT_TYPE);
      pollForm.set('device_code', deviceCode);
      pollForm.set('client_id', clientId);
      if (config.clientSecret) pollForm.set('client_secret', config.clientSecret);
      let pollRes: Response;
      let pollText: string | null;
      try {
        pollRes = await fetchImpl(config.tokenUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: pollForm.toString(),
          redirect: 'error',
          signal: requestSignal(),
        });
        pollText = await readBoundedText(pollRes);
      } catch (err) {
        if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
        networkFailures += 1;
        if (networkFailures >= DEVICE_POLL_MAX_NETWORK_FAILURES) {
          logger?.warn('ghost oauth 设备码轮询网络失败', {
            host: new URL(config.tokenUrl).hostname,
            err: String(err),
          });
          return { ok: false, error: 'NETWORK', detail: String(err) };
        }
        continue;
      }
      networkFailures = 0;
      opts.remote?.assertCurrent();
      if (cancellation.isCancelled()) return { ok: false, error: 'CANCELLED' };
      if (pollRes.ok) {
        let parsed: TokenEndpointResponse;
        try {
          parsed = JSON.parse(pollText ?? '') as TokenEndpointResponse;
        } catch {
          return { ok: false, error: 'EXCHANGE_FAILED', detail: 'token 端点响应不是合法 JSON' };
        }
        const bundle = toBundle(parsed);
        if (bundle) {
          logger?.info('ghost oauth 设备码授权完成', {
            host: new URL(config.tokenUrl).hostname,
            hasRefreshToken: bundle.refreshToken !== null,
          });
          return { ok: true, bundle };
        }
      }
      const error = readOauthError(pollText);
      if (error === 'authorization_pending') continue;
      if (error === 'slow_down') {
        intervalMs += 5 * 1000;
        continue;
      }
      if (error === 'access_denied') {
        return { ok: false, error: 'CANCELLED', detail: '已在授权页拒绝' };
      }
      if (error === 'expired_token') return { ok: false, error: 'TIMEOUT' };
      logger?.warn('ghost oauth 设备码轮询被拒', {
        host: new URL(config.tokenUrl).hostname,
        status: pollRes.status,
      });
      return { ok: false, error: 'EXCHANGE_FAILED', detail: summarizeTokenError(pollRes.status, pollText) };
    }
    return { ok: false, error: 'TIMEOUT' };
  } finally {
    inflight.abort();
    if (!remoteOpened) remoteAbort.abort();
    if (typeof releasePrompt === 'function') {
      try {
        releasePrompt();
      } catch {
      }
    }
    if (activeAbort === cancellation.myAbort) activeAbort = null;
  }
}

export interface RefreshGhostOauthTokenOptions {
  config: GhostOauthClientConfig;
  refreshToken: string;
  fetchImpl: typeof fetch;
  broker?: GhostOauthBrokerClient;
  logger?: GhostOauthLogger;
}

export async function refreshGhostOauthToken(
  opts: RefreshGhostOauthTokenOptions,
): Promise<GhostOauthRefreshResult> {
  const { config, refreshToken, fetchImpl, logger } = opts;

  if (config.tokenBroker) {
    if (!opts.broker) {
      return {
        ok: false,
        error: 'EXCHANGE_FAILED',
        invalidGrant: false,
        detail: 'tokenBroker 已声明但主机未接线 broker 通道',
      };
    }
    const brokered = await opts.broker.refresh(config.tokenBroker, { refreshToken });
    if (!brokered.ok) {
      logger?.warn('ghost oauth broker 刷新失败', {
        slug: config.tokenBroker,
        error: brokered.error,
        invalidGrant: brokered.invalidGrant,
      });
      return brokered;
    }
    const bundle =
      brokered.bundle.refreshToken !== null
        ? brokered.bundle
        : { ...brokered.bundle, refreshToken };
    return { ok: true, bundle };
  }

  if (!config.clientId) {
    return { ok: false, error: 'EXCHANGE_FAILED', invalidGrant: false, detail: 'clientId 未配置' };
  }
  const form = new URLSearchParams();
  form.set('grant_type', 'refresh_token');
  form.set('refresh_token', refreshToken);
  form.set('client_id', config.clientId);
  if (config.clientSecret) form.set('client_secret', config.clientSecret);

  let res: Response;
  try {
    res = await fetchImpl(config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    });
  } catch (err) {
    return { ok: false, error: 'NETWORK', invalidGrant: false, detail: String(err) };
  }

  const text = await readBoundedText(res);
  if (!res.ok) {
    const invalidGrant = isInvalidGrant(text);
    logger?.warn('ghost oauth 刷新被拒', {
      host: new URL(config.tokenUrl).hostname,
      status: res.status,
      invalidGrant,
    });
    return {
      ok: false,
      error: 'EXCHANGE_FAILED',
      invalidGrant,
      detail: summarizeTokenError(res.status, text),
    };
  }
  let parsed: TokenEndpointResponse;
  try {
    parsed = JSON.parse(text ?? '') as TokenEndpointResponse;
  } catch {
    return {
      ok: false,
      error: 'EXCHANGE_FAILED',
      invalidGrant: false,
      detail: 'token 端点响应不是合法 JSON',
    };
  }
  const bundle = toBundle(parsed, refreshToken);
  if (!bundle) {
    return {
      ok: false,
      error: 'EXCHANGE_FAILED',
      invalidGrant: false,
      detail: 'token 端点响应缺少 access_token',
    };
  }
  return { ok: true, bundle };
}

export interface FetchGhostOauthIdentityOptions {
  url: string;
  labelPath: string;
  displayTemplate?: string;
  avatarPath?: string;
  accessToken: string;
  fetchImpl: typeof fetch;
}

export interface GhostOauthIdentityInfo {
  label: string | null;
  display: string | null;
  avatarUrl: string | null;
}

const IDENTITY_VALUE_MAX_CHARS = 200;
const IDENTITY_TEMPLATE_PLACEHOLDER_RE = /\{([^{}]*)\}/g;

function extractIdentityValue(parsed: unknown, path: string): string | null {
  let cursor: unknown = parsed;
  for (const seg of path.split('.')) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return null;
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return typeof cursor === 'string' &&
    cursor.length > 0 &&
    cursor.length <= IDENTITY_VALUE_MAX_CHARS
    ? cursor
    : null;
}

export async function fetchGhostOauthIdentity(
  opts: FetchGhostOauthIdentityOptions,
): Promise<GhostOauthIdentityInfo> {
  const none: GhostOauthIdentityInfo = { label: null, display: null, avatarUrl: null };
  if (!isSafeHttpsUrl(opts.url)) return none;
  let res: Response;
  try {
    res = await opts.fetchImpl(opts.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${opts.accessToken}`, Accept: 'application/json' },
    });
  } catch {
    return none;
  }
  if (!res.ok) return none;
  const text = await readBoundedText(res);
  if (text === null) return none;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return none;
  }

  const label = extractIdentityValue(parsed, opts.labelPath);

  let display: string | null = null;
  if (opts.displayTemplate) {
    let broken = false;
    display = opts.displayTemplate.replace(IDENTITY_TEMPLATE_PLACEHOLDER_RE, (_m, path: string) => {
      const value = extractIdentityValue(parsed, path);
      if (value === null) {
        broken = true;
        return '';
      }
      return value;
    });
    if (broken || display.length === 0 || display.length > IDENTITY_VALUE_MAX_CHARS) display = null;
  }

  let avatarUrl: string | null = null;
  if (opts.avatarPath) {
    const raw = extractIdentityUrlValue(parsed, opts.avatarPath);
    if (raw !== null && isSafeHttpsUrl(raw)) avatarUrl = raw;
  }
  return { label, display, avatarUrl };
}

const IDENTITY_URL_VALUE_MAX_CHARS = 2048;
function extractIdentityUrlValue(parsed: unknown, path: string): string | null {
  let cursor: unknown = parsed;
  for (const seg of path.split('.')) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return null;
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  return typeof cursor === 'string' &&
    cursor.length > 0 &&
    cursor.length <= IDENTITY_URL_VALUE_MAX_CHARS
    ? cursor
    : null;
}

const AVATAR_MAX_BYTES = 256 * 1024;
const AVATAR_ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const AVATAR_TIMEOUT_MS = 10_000;
const AVATAR_MAX_REDIRECTS = 3;

export type GhostOauthAvatarHop = (
  url: string,
  init: RequestInit,
) => Promise<{ response: Response; release: () => Promise<void> }>;

export async function fetchGhostOauthAvatar(opts: {
  url: string;
  fetchHop: GhostOauthAvatarHop;
  timeoutMs?: number;
}): Promise<string | null> {
  if (!isSafeHttpsUrl(opts.url)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? AVATAR_TIMEOUT_MS);
  timer.unref?.();
  try {
    let url = opts.url;
    for (let hop = 0; hop <= AVATAR_MAX_REDIRECTS; hop++) {
      const { response, release } = await opts.fetchHop(url, {
        method: 'GET',
        headers: { Accept: 'image/*' },
        redirect: 'manual',
        signal: controller.signal,
      });
      try {
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          if (!location) return null;
          const next = new URL(location, url).href;
          if (!isSafeHttpsUrl(next)) return null;
          url = next;
          continue;
        }
        if (!response.ok) return null;
        const mime = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        if (!AVATAR_ALLOWED_MIMES.has(mime)) return null;
        const reader = response.body?.getReader();
        if (!reader) return null;
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > AVATAR_MAX_BYTES) return null;
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        if (total === 0) return null;
        return `data:${mime};base64,${Buffer.concat(chunks).toString('base64')}`;
      } finally {
        await response.body?.cancel().catch(() => undefined);
        await release();
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
