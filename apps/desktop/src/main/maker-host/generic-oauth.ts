import { copilotModelsRequest, resolveCopilotAccountUrl } from './copilot-account-url.js';
import {
  createGoogleAiPlanDpopKey,
  exchangeGoogleAiPlanCode,
  generateGoogleAiPlanNonce,
  GOOGLE_AI_PLAN_CALLBACK_PATH,
  GOOGLE_AI_PLAN_LOGIN_TIMEOUT_MS,
  GOOGLE_AI_PLAN_REFRESH_MARGIN_MS,
  parseGoogleAiPlanDpopKey,
  refreshGoogleAiPlanToken,
  resolveGoogleAiPlanOAuthClient,
  type GoogleAiPlanDpopKey,
} from './google-ai-plan-oauth.js';
import { issueModelSourceSnapshot, modelSourceRequestSignature } from './model-source-snapshots.js';
import { collectModelDiscoveryPages } from './model-discovery-pages.js';
import { openManagementAuthorization, presentManagementDeviceCode, attachManagementAuthorization, assertManagementAuthorizationCurrent } from '../host-settings/managementAuthorization.js';
import { providerOAuthContract } from '@cindy/model-providers';
import { isOpenRouterModelsUrl, type DiscoveredModel } from '@cindy/model-providers';
/**
 * generic-oauth —— 目录 `auth.oauth` 描述符驱动的通用 OAuth Runner。
 *
 * 把 grok-oauth-login.ts 的五件同构事泛化成 per-provider 实例：
 *   ① PKCE 授权页拉起（回环回调端口来自描述符，缺省随机高位端口）；
 *   ② 回调捕获（state 校验）；
 *   ③ form-encoded token 交换（按 RFC 7636 回发 PKCE verifier）；
 *   ④ 凭证 blob 存 safeStorage `provider_oauth_<id>`（IO 注入，见 providerSecretStore
 *      的 genericOAuthSecretIo）+ 内存缓存（状态同步读，请求等待必要刷新）；
 *   ⑤ 临期单飞刷新（per-provider 在途共享 + 15s 超时 + 登出/重登竞态复核）。
 *
 * 深度定制供应商（anthropic / openai / xai）**不走本模块**——它们没有目录描述符，
 * 保持各自 bespoke 实现。本模块新增供应商 = OSS 目录推一段 auth.oauth 数据。
 *
 * 可测试性：storage / fetch / 开浏览器 / 时钟全部可注入（`configureGenericOAuth`），
 * 默认实现由 host 启动期接线（createDesktopProviderService）。
 */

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
import { desktopMakerLogger } from './logger-adapter.js';


// ── 注入点（默认 no-op，host 启动期接线；测试注入内存实现）──────────────────────
export interface GenericOAuthStorage {
  read(providerId: string): string | null;
  /**
   * 配置 mutation 前的严格快照读取：不存在返回 null；读取/解密失败必须抛错，
   * 不能像热路径 read 一样折叠成“无凭证”。
   */
  readStrict(providerId: string): string | null;
  write(providerId: string, value: string): boolean;
  remove(providerId: string): boolean;
}

interface GenericOAuthIo {
  storage: GenericOAuthStorage;
  fetchImpl: typeof fetch;
  /** 拉起系统浏览器（生产 = electron shell.openExternal）。 */
  openExternal: (url: string) => Promise<void>;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

// ── 凭证 blob ───────────────────────────────────────────────────────────────────
interface OAuthTokenBlob {
  identity?: string;
  access_token: string;
  refresh_token?: string;
  /** epoch ms。 */
  expires_at?: number;
  obtained_at?: number;
  scope?: string;
  /** Google AI Ultra DPoP P-256 private JWK (bound to refresh_token inside safeStorage). */
  dpopKey?: GoogleAiPlanDpopKey;
  /** Latest DPoP-Nonce returned by Google's refresh endpoint. */
  dpopNonce?: string;
}

interface TokenResponse {
  identity?: string;
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  expires_at?: number;
  dpopKey?: GoogleAiPlanDpopKey;
  dpopNonce?: string;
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
  onProgress?: (progress: GenericOAuthDeviceCodeProgress) => void;
  /**
   * 凭证成功落盘后交出一次竞态安全的回滚闭包。只有当前凭证仍是本次登录写入的 blob
   * 时才删除；若后续登录/刷新已换新则 no-op，避免迟到取消误删新凭证。
   */
  onCredentialPersisted?: (rollback: () => boolean) => void;
}



export { parseModelsListResponse } from "@cindy/model-providers";

/** Shared OAuth state machine; the launcher supplies only transport and presentation. */
export function createGenericOAuthService(ports: { fetchImpl: typeof fetch }) {


const log = desktopMakerLogger.child('generic-oauth');

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
/** access_token 剩余寿命低于此(ms)就需要刷新。 */
const REFRESH_MARGIN_MS = 120_000;
/** 刷新 fetch 超时 —— 在 per-provider 在途共享内，必须有界。 */
const REFRESH_FETCH_TIMEOUT_MS = 15_000;
/** 授权码换 token 的 fetch 超时——没有它,tokenUrl 挂起会让登录 spinner 永久卡死(只能手动取消)。 */
const TOKEN_EXCHANGE_TIMEOUT_MS = 30_000;
/** 响应缺 expires_in 时的兜底 TTL（不能沿用旧 expires_at，防刷新自打转，同 grok）。 */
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
  // 第三方 provider 的 token / device / refresh 端点多在境外,默认走吃系统代理的通道。
  fetchImpl: ports.fetchImpl,
  openExternal: async () => {
    throw new Error('generic-oauth openExternal not configured');
  },
  now: Date.now,
  sleep: sleepWithAbort,
};

/** host 启动期 / 测试注入依赖（部分覆盖）。 */
function configureGenericOAuth(partial: Partial<GenericOAuthIo>): void {
  io = { ...io, ...partial };
}

// ── PKCE 工具（同 grok）─────────────────────────────────────────────────────────
function base64URLEncode(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
const genVerifier = (): string => base64URLEncode(randomBytes(32));
const genChallenge = (v: string): string =>
  base64URLEncode(createHash('sha256').update(v).digest());
const genState = (): string => base64URLEncode(randomBytes(16));

function blobFromTokenResponse(t: TokenResponse, prev?: OAuthTokenBlob | null): OAuthTokenBlob {
  const now = io.now();
  const dpopKey = t.dpopKey ?? prev?.dpopKey;
  const dpopNonce = t.dpopNonce ?? prev?.dpopNonce;
  const identity = t.identity ?? prev?.identity;
  return {
    ...(identity ? { identity } : {}),
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? prev?.refresh_token,
    expires_at: t.expires_at ?? (now + (t.expires_in ? t.expires_in * 1000 : DEFAULT_TOKEN_TTL_MS)),
    obtained_at: now,
    scope: t.scope ?? prev?.scope,
    ...(dpopKey ? { dpopKey } : {}),
    ...(dpopNonce ? { dpopNonce } : {}),
  };
}

// blob 内存缓存（safeStorage 解密是同步 keychain/DPAPI 往返，路由热路径不能每请求读盘）。
// undefined = 尚未从磁盘读过；null = 确认无凭证。凭证只经本模块读写，失效点精确。
const blobCache = new Map<string, OAuthTokenBlob | null>();
// 登录代次不随 token 轮换改变；等待刷新期间登出、重登或 owner 缓存失效必须取消旧请求。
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

/**
 * 落盘凭证 blob 并同步内存缓存,返回落盘是否成功。
 * 落盘失败时**内存缓存仍更新**:刷新场景丢弃新 blob 更危险——IdP 可能已轮换
 * refresh_token,丢弃后缓存里的旧 refresh_token 立即失效,当场断链;由调用方
 * 按场景决策(登录硬失败并回滚内存态、刷新保留内存态只记 warn)。
 */
function writeBlob(providerId: string, b: OAuthTokenBlob): boolean {
  const persisted = io.storage.write(providerId, JSON.stringify(b));
  blobCache.set(providerId, b);
  return persisted;
}

/** 该供应商本机是否已登录（有 access_token）。连接态判定用。 */
function hasGenericOAuthLogin(providerId: string): boolean {
  return readBlob(providerId) !== null;
}

/** 登出：持久凭证删除成功后才清缓存，失败时保持登录态并通知调用方。 */
function logoutGenericOAuth(providerId: string): boolean {
  if (!io.storage.remove(providerId)) return false;
  blobCache.set(providerId, null);
  loginGenerations.set(providerId, ++nextLoginGeneration);
  refreshInFlight.delete(providerId);
  return true;
}

/**
 * 可回滚地删除凭证。配置写入与 safeStorage 无法组成同一个数据库事务，因此调用方在
 * 配置提交失败时必须用返回的闭包恢复旧 blob；成功提交后直接丢弃闭包即可。
 */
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
  // 已有文件却无法解析也不是“无凭证”。保留原始文件并中止 mutation，避免配置失败回滚时
  // 把坏/新版 blob 静默删掉；未来格式迁移仍有恢复机会。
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

/**
 * 清空全部内存缓存。生产用于「账号切换清空本机密钥」后失效缓存
 * （providerSecretStore 的 secretsClearedListener 接线），测试用于切换注入 storage。
 */
function resetGenericOAuthMemoryCache(): void {
  blobCache.clear();
  refreshInFlight.clear();
  cacheGeneration = ++nextLoginGeneration;
  loginGenerations.clear();
}

function isExpiringSoon(b: OAuthTokenBlob, oauth?: OAuthProviderDescriptor): boolean {
  if (!b.expires_at) return false; // 无 expiry 信息 → 不主动刷，靠 401 暴露
  const margin =
    oauth && providerOAuthContract(oauth) === 'google-ai-ultra'
      ? GOOGLE_AI_PLAN_REFRESH_MARGIN_MS
      : REFRESH_MARGIN_MS;
  return io.now() >= b.expires_at - margin;
}

// ── 刷新（同 provider、同登录共享一个在途请求）───────────────────────────────────
// 每个任务绑定最初的缓存对象，重置后不能加入旧登录的刷新。
const refreshInFlight = new Map<string, { blob: OAuthTokenBlob | null; promise: Promise<void> }>();

function miniMaxExpiresAt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error('minimax_invalid_expiry');
  return n > 1e12 ? n : n > 1e9 ? n * 1000 : io.now() + n * 1000;
}

function normalizeProviderToken(tok: TokenResponse, oauth: OAuthProviderDescriptor): TokenResponse {
  if (providerOAuthContract(oauth) !== 'minimax') return tok;
  return { ...tok, expires_at: miniMaxExpiresAt((tok as TokenResponse & { expired_in?: unknown }).expired_in) };
}

async function copilotToken(githubToken: string, signal: AbortSignal): Promise<TokenResponse> {
  const response = await io.fetchImpl('https://api.github.com/copilot_internal/v2/token', {
    headers: { accept: 'application/json', authorization: `Bearer ${githubToken}`,
      'User-Agent': 'GitHubCopilotChat/0.35.0', 'Editor-Version': 'vscode/1.107.0',
      'Editor-Plugin-Version': 'copilot-chat/0.35.0', 'Copilot-Integration-Id': 'vscode-chat' }, signal,
  });
  const body = await readJsonObject(response);
  if (!response.ok || typeof body?.token !== 'string' || !body.token
    || typeof body.expires_at !== 'number' || !Number.isFinite(body.expires_at)) {
    throw new Error('copilot_token_exchange_failed');
  }
  return { access_token: body.token, refresh_token: githubToken, expires_at: body.expires_at * 1000 - 300_000 };
}

async function doRefresh(providerId: string, oauth: OAuthProviderDescriptor): Promise<void> {
  const fresh = readBlob(providerId);
  if (fresh === null || !isExpiringSoon(fresh, oauth) || !fresh.refresh_token) return;
  const refreshToken = fresh.refresh_token;
  let res: Response;
  try {
    if (providerOAuthContract(oauth) === 'copilot') {
      const tok = await copilotToken(refreshToken, AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS));
      if (readBlob(providerId) === fresh) writeBlob(providerId, blobFromTokenResponse(tok, fresh));
      return;
    }
    if (providerOAuthContract(oauth) === 'google-ai-ultra') {
      const dpopKey = parseGoogleAiPlanDpopKey(fresh.dpopKey);
      if (!dpopKey) {
        log.warn('google-ai-ultra 缺少 DPoP 私钥，需重新登录', { providerId });
        return;
      }
      const client = resolveGoogleAiPlanOAuthClient();
      const refreshed = await refreshGoogleAiPlanToken({
        tokenUrl: oauth.tokenUrl,
        client,
        refreshToken,
        dpopKey,
        dpopNonce: fresh.dpopNonce,
        fetchImpl: io.fetchImpl,
        signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
        now: io.now,
      });
      if (!refreshed.ok) {
        log.warn('google-ai-ultra DPoP token 刷新失败', {
          providerId,
          status: refreshed.status,
          terminal: refreshed.terminal,
        });
        return;
      }
      if (readBlob(providerId) !== fresh) return;
      if (
        !writeBlob(
          providerId,
          blobFromTokenResponse(
            {
              access_token: refreshed.access_token,
              refresh_token: refreshed.refresh_token,
              expires_in: refreshed.expires_in,
              scope: refreshed.scope,
              dpopKey,
              dpopNonce: refreshed.dpopNonce,
            },
            fresh,
          ),
        )
      ) {
        log.warn('google-ai-ultra 刷新凭证落盘失败,仅内存态生效', { providerId });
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
    return;
  }
  if (!res.ok) {
    log.warn('generic oauth token 刷新失败', { providerId, status: res.status });
    return;
  }
  let tok: TokenResponse;
  try {
    tok = normalizeProviderToken((await res.json()) as TokenResponse, oauth);
  } catch {
    return;
  }
  if (!tok.access_token) return;
  // 落盘前复核（同 grok）：刷新期间用户可能已登出（blob 被清）或已重登（refresh_token 变了）。
  if (readBlob(providerId) !== fresh) return;
  if (!writeBlob(providerId, blobFromTokenResponse(tok, fresh))) {
    // 内存态已更新(本次会话可继续用新 token),只是重启后需重新登录。
    log.warn('generic oauth 刷新凭证落盘失败,仅内存态生效', { providerId });
  }
}

/** 同一登录的并发请求共享在途刷新（包括失败），结束后允许下一次独立重试。 */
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

/** 请求专用：等待必要刷新，禁止过期 token 或等待期间新登录的凭证出站。 */
async function readGenericOAuthAccessToken(
  providerId: string,
  oauth: OAuthProviderDescriptor | undefined,
): Promise<string | null> {
  const generation = getGenericOAuthLoginGeneration(providerId);
  const blob = readBlob(providerId);
  if (!blob) return null;
  if (oauth && isExpiringSoon(blob, oauth) && blob.refresh_token) {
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
  return current.access_token;
}

/** 仅供连接状态与同步凭证比对；不刷新，请求必须使用异步 reader。 */
function readCachedGenericOAuthAccessToken(
  providerId: string,
  _oauth: OAuthProviderDescriptor | undefined,
): string | null {
  return readBlob(providerId)?.access_token ?? null;
}

// ── 登录流 ─────────────────────────────────────────────────────────────────────
/** 回环回调监听（端口来自描述符；缺省 0 = OS 随机分配）。 */
class CallbackListener {
  private server: Server;
  private expectedState = '';
  private pendingRes: ServerResponse | null = null;
  private callbackLang: OAuthResultPageLang = 'en';
  private resolve: ((code: string) => void) | null = null;
  private reject: ((err: Error) => void) | null = null;
  port = 0;

  constructor(
    private readonly providerName: string,
    private readonly callbackPath = '/callback',
  ) {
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
    if (parsed.pathname !== this.callbackPath) {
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
    // 与 close() 同口径包 try/catch:用户重定向后立刻关标签页,writeHead/end 可能同步抛
    // (ERR_STREAM_DESTROYED 等)。此时凭证已落盘、登录已成功,回执页写失败绝不能把
    // 结果翻转成 { ok: false }(否则 UI 报失败但连接态又显示已连接,自相矛盾)。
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
      /* 回执页写失败无害:登录结果以凭证落盘为准 */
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
      /* 回执通道已关闭,登录结果仍由调用链决定 */
    }
    this.pendingRes = null;
  }

  close(): void {
    if (this.pendingRes) {
      // 裸文本 done 消除(PR3,callback-pages-classification 页壳改造点 5):
      // code 已回但流程在 succeed/fail 前被终结(取消/超时)= 登录未完成,
      // 走 shared builder 的失败页(legacy visual),不再返回无品牌纯文本。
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
        /* no-op */
      }
      this.pendingRes = null;
    }
    try {
      this.server.removeAllListeners();
      this.server.close();
    } catch {
      /* no-op */
    }
  }
}

// 同一时刻每个 provider 只允许一个登录流。
const activeLogins = new Map<string, { abort: AbortController; close: () => void }>();

/** 取消某供应商进行中的登录。 */
function cancelGenericOAuthLogin(providerId: string): void {
  const cur = activeLogins.get(providerId);
  if (!cur) return;
  cur.abort.abort();
  cur.close();
  activeLogins.delete(providerId);
}

/** Stop callback listeners and device-code polling when their runtime exits. */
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
  // 标准字段永远以描述符为准；即使未来有未经过目录校验的调用方也不能被 extras 覆盖。
  requestBody.set('client_id', oauth.clientId);
  if (oauth.scopes) requestBody.set('scope', oauth.scopes);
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
  // Device Authorization Grant 的有效期由 IdP 的 expires_in 决定；不能用授权码登录的
  // 五分钟回调超时截断，否则合法的 10–15 分钟设备码会在服务端仍有效时被本地提前判过期。
  const expiresAt = io.now() + expiresInMs;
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

/**
 * 跑一次描述符驱动的 OAuth 登录。支持浏览器回环 PKCE 与 Device Authorization Grant；
 * 成功后凭证 blob 写 safeStorage（provider_oauth_<id>）。
 */
async function runGenericOAuthLogin(
  provider: { id: string; name: string },
  oauth: OAuthProviderDescriptor,
  options?: GenericOAuthLoginOptions,
): Promise<GenericOAuthLoginResult> {
  cancelGenericOAuthLogin(provider.id);

  const googleAiPlan = providerOAuthContract(oauth) === 'google-ai-ultra';
  const callbackPath = googleAiPlan ? GOOGLE_AI_PLAN_CALLBACK_PATH : '/callback';
  const listener =
    oauth.flow === 'device-code' ? null : new CallbackListener(provider.name, callbackPath);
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
      if (providerOAuthContract(oauth) === 'copilot') tok = await copilotToken(tok.access_token, AbortSignal.any([abort.signal, AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)]));
    } else {
      const googleClient = googleAiPlan ? resolveGoogleAiPlanOAuthClient() : null;
      const verifier = genVerifier();
      const challenge = genChallenge(verifier);
      const state = genState();
      const nonce = googleAiPlan ? generateGoogleAiPlanNonce() : null;
      const dpopKey = googleAiPlan ? await createGoogleAiPlanDpopKey() : null;
      await listener!.start(oauth.redirectPort);
      if (abort.signal.aborted) throw new Error('login_cancelled');
      const redirectUri = `http://127.0.0.1:${listener!.port}${callbackPath}`;

      const openrouter = providerOAuthContract(oauth) === 'openrouter';
      const authUrl = new URL(oauth.authorizeUrl);
      for (const [k, v] of Object.entries(oauth.extraAuthParams ?? {})) {
        authUrl.searchParams.append(k, v);
      }
      if (openrouter) {
        const callback = new URL(redirectUri);
        callback.searchParams.set('state', state);
        authUrl.searchParams.set('callback_url', callback.toString());
      } else {
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', googleClient?.clientId ?? oauth.clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        if (oauth.scopes) authUrl.searchParams.set('scope', oauth.scopes);
      }
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      if (googleAiPlan) {
        authUrl.searchParams.set('access_type', 'offline');
        authUrl.searchParams.set('prompt', 'consent');
      }
      if (nonce) authUrl.searchParams.set('nonce', nonce);

      // 先注册 code 等待再开浏览器（已授权的浏览器可能在 openExternal 返回前就完成重定向）。
      const loginTimeoutMs = googleAiPlan ? GOOGLE_AI_PLAN_LOGIN_TIMEOUT_MS : LOGIN_TIMEOUT_MS;
      const codePromise = new Promise<string>((resolve, reject) => {
        if (abort.signal.aborted) {
          reject(new Error('login_cancelled'));
          return;
        }
        timer = setTimeout(() => reject(new Error('timeout')), loginTimeoutMs);
        abort.signal.addEventListener('abort', () => reject(new Error('login_cancelled')), {
          once: true,
        });
        listener!.waitForCode(state).then(resolve, reject);
      });
      codePromise.catch(() => {
        /* handled at await site */
      });

      log.info('opening browser for generic oauth', {
        providerId: provider.id,
        port: listener!.port,
      });
      await openManagementAuthorization(authUrl.toString(), io.openExternal);
      const code = await codePromise;

      if (googleAiPlan && googleClient && nonce && dpopKey) {
        const exchanged = await exchangeGoogleAiPlanCode({
          tokenUrl: oauth.tokenUrl,
          client: googleClient,
          code,
          verifier,
          redirectUri,
          expectedNonce: nonce,
          dpopKey,
          fetchImpl: io.fetchImpl,
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)]),
          now: io.now,
        });
        tok = {
          identity: exchanged.identity,
          access_token: exchanged.access_token,
          refresh_token: exchanged.refresh_token,
          expires_in: exchanged.expires_in,
          scope: exchanged.scope,
          dpopKey: exchanged.dpopKey,
        };
      } else {
        const response = await io.fetchImpl(oauth.tokenUrl, {
          method: 'POST',
          headers: { 'content-type': openrouter ? 'application/json' : 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: openrouter
            ? JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' })
            : new URLSearchParams({ grant_type: 'authorization_code', client_id: oauth.clientId,
                code, redirect_uri: redirectUri, code_verifier: verifier }).toString(),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)]),
        });
        if (!response.ok) {
          const body = await response.text().catch(() => '');
          throw new Error(`Token exchange failed (${response.status}): ${body.slice(0, 200)}`);
        }
        const payload = await response.json();
        tok = openrouter ? { access_token: payload.key, expires_at: Number.MAX_SAFE_INTEGER } : payload as TokenResponse;
      }
      if (typeof tok.access_token !== 'string' || !tok.access_token.trim()) throw new Error('token 响应缺 access_token');
    }

    // 落盘前最后检查：已取消的登录绝不写凭证（同 grok）。
    if (abort.signal.aborted) throw new Error('login_cancelled');
    assertManagementAuthorizationCurrent();
    const persistedBlob = blobFromTokenResponse(tok);
    loginGenerations.set(provider.id, ++nextLoginGeneration);
    if (!writeBlob(provider.id, persistedBlob)) {
      // 落盘失败必须硬失败并回滚内存态:否则 UI 显示已连接、路由能用,重启/刷新后
      // 授权静默消失(safeStorage 不可用或 .enc 写不进磁盘的机器上尤其致命)。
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
    const msg = err instanceof Error ? err.message : String(err);
    listener?.fail(msg);
    log.warn('generic oauth login failed', { providerId: provider.id, error: msg });
    return { ok: false, reason: abort.signal.aborted ? 'login_cancelled' : msg };
  } finally {
    if (timer) clearTimeout(timer);
    listener?.close();
    if (activeLogins.get(provider.id)?.abort === abort) activeLogins.delete(provider.id);
  }
}

// ── 动态模型发现（additions-only，消费方 merge 进 active-catalog）───────────────────
/**
 * 由 runtime baseUrl 推导默认的模型发现端点（描述符未显式声明 modelsDiscoveryUrl 时用）。
 * 约定：Anthropic 兼容端点为 `{base}/v1/models`；OpenAI 兼容 baseUrl 常以 `/v1` 结尾，
 * 此时只追加 `/models`。自定义 OAuth 供应商靠这条推导免去用户手填发现端点。
 */
function deriveModelsDiscoveryUrl(baseUrl: string, options?: { clientVersion?: string }): string {
  const copilot = copilotModelsRequest(baseUrl);
  if (copilot) return copilot.url;
  const url = new URL(baseUrl);
  url.hash = '';
  let pathname = url.pathname;
  while (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  // Codex-compatible relays (including Sub2API) expose /models directly under
  // /backend-api/codex; inserting /v1 makes discovery fail while inference works.
  url.pathname = /(?:\/v\d+|\/backend-api\/codex)$/i.test(pathname)
    ? `${pathname}/models`
    : `${pathname === '/' ? '' : pathname}/v1/models`;
  if (options?.clientVersion) url.searchParams.set('client_version', options.clientVersion);
  return url.toString();
}

/**
 * 拉取 models 发现端点（带 Bearer），解析 OpenAI / Anthropic `GET /models` 形状
 * （`{data:[{id}]}` 或 `{models:[{id}]}` / 字符串数组）。失败返回 null（调用方保持纯静态兜底）。
 * 端点取 `discoveryUrl`（调用方按 runtime baseUrl 推导）?? 描述符显式声明的 modelsDiscoveryUrl。
 * `agent` 决定 wire 专属请求头：Anthropic wire（claude-code runtime）的**所有**端点
 * （含 GET /v1/models）都强制要求 `anthropic-version`，缺失直接 400 → 发现静默失败；
 * 与 provider-diagnostics.buildProbeRequest 的 cc 分支同口径。
 */
async function discoverGenericOAuthModels(
  providerId: string,
  oauth: OAuthProviderDescriptor,
  discoveryUrl?: string,
  agent?: AgentKind,
  isCurrent: () => boolean = () => true,
): Promise<DiscoveredModel[] | null> {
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
    // Login cancellation/account changes must stop pagination and the optional
    // speech query before either can reuse the captured Bearer credential.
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
return { readGenericOAuthAccessToken, getGenericOAuthLoginGeneration, configureGenericOAuth, hasGenericOAuthLogin, logoutGenericOAuth, removeGenericOAuthCredentialsReversibly, resetGenericOAuthMemoryCache, refreshGenericOAuthIfNeeded, readCachedGenericOAuthAccessToken, cancelGenericOAuthLogin, stopGenericOAuth, runGenericOAuthLogin, deriveModelsDiscoveryUrl, discoverGenericOAuthModels };
}
