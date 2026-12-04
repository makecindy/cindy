/**
 * The ChatGPT and SuperGrok subscription bridge behind the Claude/Pi loopback proxy,
 * shared by Desktop and the Node Host. Moved verbatim from anthropic-responses-bridge-host.ts,
 * which now builds the Desktop instance. Desktop-only reads arrive as ports; every other
 * import is unchanged. Each launcher creates one instance holding the former module state.
 */

import {
  captureGuestRequestUsage,
  guestProviderModelDenial,
  guestProviderOffersModel,
  guestProviderRouteForSession,
  hostedProviderOffersModel,
} from './guest-provider-route-store.js';
import { hasHostedSessionModelAccess } from './session-provider-store.js';
import { SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE } from '../../shared/providerShare.js';
import { fastModelId, rewriteFastModel } from './model-fast-mode.js';
import { captureUsagePricing, createUsagePricingObserver } from './model-usage-pricing.js';
import type { ResponseObserverSink } from '@cindy/anthropic-compat-proxy';
import { getSessionFastMode } from './session-effort-store.js';
import { standardSpeedRequest, type NativeSubscriptionAccount } from '@cindy/maker-core';
/**
 * Desktop 端 anthropic-responses-bridge 装配 ——
 *
 * 组装订阅直连 handler(**不是独立 server**):compat-proxy 的 routingTransform 在命中订阅
 * 前缀 model 时,把请求经 `RoutingDecision.localHandler` 直接交给本 handler(请求/响应双向
 * 协议翻译在 @cindy/anthropic-responses-bridge 内完成),消息流不多跳、无独立进程内服务。
 * 会话态(effort / Fast)由 routingTransform 在决策点闭包传入。
 *
 * 与独立 Codex CLI 授权链路的关系(硬约束:不得影响它):
 *   - 连接态以 codex auth adapter 为准(尊重登出与服务端失效标记),只**读** codex-home/auth.json
 *     的 access_token / 可选 account_id,不直接回落 ~/.codex(登出后系统 CLI 仍登录时不得继续用);
 *   - token 刷新是**兜底**:仅当 access_token 已过期且没有其它进程刚刷新时才自己刷,
 *     且写回用**原地 writeFile**(保留 inode,codex adapter 建的 ~/.codex 硬链继续同步,
 *     不会被 rename 破坏),mutex 串行 + 刷新前重读文件(app-server 刚刷过就直接用,不重复刷)。
 *   - 正常路径(用户平时也用 codex agent)由 codex app-server / CLI 保持 token 新鲜,bridge 只读。
 *
 * 失败兜底:handler 装配失败 → getResponsesBridgeHandler() 返 null,routingTransform 记 warn
 * 并 passthrough(该请求会 400/502,但不影响其它模型;摘掉路由分支即整体退回 fail-open)。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { zstdCompress, zstdDecompress } from 'node:zlib';

import {
  sanitizeXaiModelInputBody,
  type LocalRequestHandler,
} from '@cindy/anthropic-compat-proxy';
import { createResponsesHandler, type BridgeProviderConfig, type ResponsesBridgeHandler } from '@cindy/anthropic-responses-bridge';

import { createMakerLogger } from './logger-adapter.js';
import { getActiveCatalog } from './active-catalog.js';
import {
  bearerAccessTokenFromHeaders,
  createChatgptBridgeAuthInvalidator,
} from './chatgpt-bridge-auth-invalidation.js';
import { buildChatgptBridgeHeaders } from './chatgpt-bridge-headers.js';
import { XAI_X_SEARCH_TOOL_TYPE, xaiServerSideTools } from './xai-server-side-tools.js';
import { CHATGPT_MODEL_PREFIX, XAI_MODEL_PREFIX } from '../../shared/subscriptionModels.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  OWNER_BOUNDARY_PENDING_ERROR,
  OwnerBoundaryPendingError,
  isOwnerBoundaryPendingError,
} from './owner-boundary-error.js';
import { describeErrorChain } from '../utils/errorChain.js';

/** The Desktop-only reads, resolved by each launcher. */
export interface AnthropicResponsesBridgeHostPorts {
  observeResponsesBridgeRequest?: typeof import('../performance-trace/upstream-request.js').observeResponsesBridgeRequest;
  subscriptionRequestAllowsFast: typeof import('./subscription-fast-request-policy.js').subscriptionRequestAllowsFast;
  isXaiSubscriptionProviderId: typeof import('./subscription-account-auth.js').isXaiSubscriptionProviderId;
  app: { getPath(name: 'userData'): string };
  outboundFetch: typeof import('./outbound-fetch.desktop.js').outboundFetch;
  getGrokAccessToken: typeof import('./grok-oauth-login.desktop.js').getGrokAccessToken;
  peekGrokAccessToken: typeof import('./grok-oauth-login.desktop.js').peekGrokAccessToken;
  invalidateXaiBridgeAuth: typeof import('./xai-auth-invalidation-host.js').invalidateXaiBridgeAuth;
  chatgptAccountIdFromTokens: typeof import('./auth-adapters.js').chatgptAccountIdFromTokens;
  desktopCodexAuthAdapter: Pick<typeof import('./auth-adapters.js').desktopCodexAuthAdapter, 'getAccessToken' | 'invalidate' | 'captureOAuthDispatchProof'>;
  codexAccountHome: typeof import('./codex-account-auth.desktop.js').codexAccountHome;
  codexAccountState: typeof import('./codex-account-auth.desktop.js').codexAccountState;
  invalidateCodexAccount: typeof import('./codex-account-auth.desktop.js').invalidateCodexAccount;
  isOpenAiSubscriptionProviderId: typeof import('./codex-account-auth.desktop.js').isOpenAiSubscriptionProviderId;
  recordXaiRateLimitSnapshot: typeof import('../usageBroadcaster.js').recordXaiRateLimitSnapshot;
}

/** One instance per launcher; the former module state lives in it. */
export function createAnthropicResponsesBridgeHost(ports: AnthropicResponsesBridgeHostPorts) {
const { subscriptionRequestAllowsFast, isXaiSubscriptionProviderId, app, outboundFetch, getGrokAccessToken, peekGrokAccessToken, invalidateXaiBridgeAuth, chatgptAccountIdFromTokens, desktopCodexAuthAdapter, codexAccountHome, codexAccountState, invalidateCodexAccount, isOpenAiSubscriptionProviderId, recordXaiRateLimitSnapshot } = ports;


const zstdCompressAsync = promisify(zstdCompress);
const zstdDecompressAsync = promisify(zstdDecompress);

const log = createMakerLogger('cc-bridge');

/** Codex CLI 的 OAuth client_id(codex 登录用的同一个;refresh 走它)。取自 codex CLI prod 配置。 */
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const OPENAI_TOKEN_URL = 'https://auth.openai.com/oauth/token';
/** access_token 剩余寿命低于此阈值就提前刷新(秒)。 */
const REFRESH_MARGIN_SEC = 120;
// token 刷新 fetch 超时 —— 刷新在 _refreshChain mutex 内串行,不设超时会拖住所有排队请求。
const REFRESH_FETCH_TIMEOUT_MS = 15_000;
const XAI_LIVE_SEARCH_TOOL_TYPE = 'live_search';

let _handler: ResponsesBridgeHandler | null = null;
let _initialized = false;

interface CodexAuthFile {
  auth_mode?: string;
  last_refresh?: string;
  tokens?: {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    account_id?: string;
  };
  [k: string]: unknown;
}

function codexHomeAuthPath(): string {
  return path.join(app.getPath('userData'), 'codex-home', 'auth.json');
}

async function readAuthFile(authPath: string): Promise<CodexAuthFile | null> {
  try {
    return JSON.parse(await fsp.readFile(authPath, 'utf-8')) as CodexAuthFile;
  } catch {
    return null;
  }
}

/** 解 JWT 的 exp 声明(秒)。解不出返回 null(视为不主动刷新,交给 401 兜底)。 */
function jwtExpSec(token: string | undefined): number | null {
  if (!token) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8')) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp : null;
  } catch {
    return null;
  }
}

function isExpired(accessToken: string | undefined): boolean {
  const exp = jwtExpSec(accessToken);
  if (exp == null) return false; // 解不出 exp → 不主动刷,靠上游 401 暴露
  return Date.now() / 1000 >= exp - REFRESH_MARGIN_SEC;
}

// 刷新串行 mutex —— 防同一进程内并发请求同时打 refresh(会各自旋转 refresh_token 互相作废)。
const refreshChains = new Map<string, Promise<void>>();

/**
 * 兜底刷新:用 refresh_token + codex client_id 打 auth.openai.com/oauth/token,原地写回 auth.json。
 * mutex 串行 + 刷新前重读(app-server 刚刷过就直接用其结果,不重复消耗 refresh_token 旋转)。
 */
async function refreshIfNeeded(authPath: string, current: CodexAuthFile): Promise<CodexAuthFile> {
  if (!isExpired(current.tokens?.access_token)) return current;

  let result = current;
  const run = (refreshChains.get(authPath) ?? Promise.resolve()).then(async () => {
    // 重读:可能有别的进程(codex app-server)刚刷过。
    const fresh = await readAuthFile(authPath);
    if (fresh === null) {
      // 刷新期间 auth 文件被删除(用户已登出)——不重建,让本次请求用旧 token 自然失败。
      result = current;
      return;
    }
    if (!isExpired(fresh.tokens?.access_token)) {
      result = fresh;
      return;
    }
    const refreshToken = fresh.tokens?.refresh_token;
    if (!refreshToken) {
      log.warn('access_token 过期但无 refresh_token,无法刷新(请在设置里重新登录 OpenAI)');
      result = fresh;
      return;
    }
    log.info('bridge 兜底刷新 codex access_token', { last_refresh: fresh.last_refresh });
    // 必须带超时:本 fetch 在 _refreshChain mutex 内,undici 默认 headersTimeout 5 分钟,
    // auth.openai.com 挂起会让所有排队的 chatgpt/ 请求一起卡住。超时走 catch → 本次用旧 token。
    const res = await outboundFetch(OPENAI_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CODEX_CLIENT_ID,
      }).toString(),
      signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      log.warn('codex token 刷新失败', { status: res.status, body: (await res.text().catch(() => '')).slice(0, 300) });
      result = fresh;
      return;
    }
    const tok = (await res.json()) as { access_token?: string; refresh_token?: string; id_token?: string };
    if (!tok.access_token) {
      log.warn('codex token 刷新响应缺 access_token');
      result = fresh;
      return;
    }
    const next: CodexAuthFile = {
      ...fresh,
      last_refresh: new Date().toISOString(),
      tokens: {
        ...fresh.tokens,
        access_token: tok.access_token,
        refresh_token: tok.refresh_token ?? fresh.tokens?.refresh_token,
        id_token: tok.id_token ?? fresh.tokens?.id_token,
      },
    };
    // 落盘前复核:刷新 fetch / res.json() 期间用户可能已登出(文件被删)或已重登 / 他方进程
    // 已刷(文件被改写)。删了 → 不得用旧账号的刷新结果重建文件(否则等于撤销登出),本次用
    // 旧 token 自然失败(同上方 null 重读语义);改了 → 以磁盘新状态为准,丢弃本次刷新结果。
    const beforeWrite = await readAuthFile(authPath);
    if (beforeWrite === null) {
      result = fresh;
      return;
    }
    if (beforeWrite.tokens?.refresh_token !== refreshToken) {
      result = beforeWrite;
      return;
    }
    try {
      // 原地写(不 rename)—— 保留 inode,codex adapter 建的 ~/.codex 硬链继续与本文件同步。
      await fsp.writeFile(authPath, JSON.stringify(next, null, 2), { encoding: 'utf-8', mode: 0o600 });
      try { await fsp.chmod(authPath, 0o600); } catch { /* Windows 无 chmod,忽略 */ }
    } catch (err) {
      log.warn('刷新后写回 auth.json 失败(本次仍用新 token,内存生效)', { err: err instanceof Error ? err.message : String(err) });
    }
    result = next;
  });
  // 把本次刷新接到链上(无论成败都释放锁给下一个)。
  const settled = run.catch(() => undefined);
  refreshChains.set(authPath, settled);
  void settled.then(() => { if (refreshChains.get(authPath) === settled) refreshChains.delete(authPath); });
  await run.catch((err) => {
    log.warn('token 刷新异常', { err: err instanceof Error ? err.message : String(err) });
  });
  return result;
}

// auth 结果短缓存 —— 一个 Claude turn 会发多个 API 请求,每请求都走「2×existsSync + readFile +
// JSON.parse + 2×JWT 解码」是 main event loop 上重复的同步/IO 浪费(规则 10)。token 未临期时
// 结果在几十秒内必然不变;临期(isExpired)时绕过缓存走完整刷新路径。外部进程(codex CLI)改写
// auth.json 最多延迟 AUTH_CACHE_TTL_MS 被看见,且只在旧 token 仍有效时发生,无正确性影响。
const AUTH_CACHE_TTL_MS = 30_000;
let _authCache: { accessToken: string; accountId: string | null; readAt: number } | null = null;

/**
 * 清除 ChatGPT bridge 凭证缓存。
 *
 * Codex(OpenAI)账号登录/登出/切换时调用 —— 旧缓存持有的 accessToken/accountId 已失效,
 * 下次请求必须重新读 auth.json 取最新凭证。
 */
function clearChatgptBridgeCredentialCache(): void {
  _authCache = null;
}

const invalidateDefaultChatgptBridgeAuth = createChatgptBridgeAuthInvalidator({
  getCurrentAccessToken: () => desktopCodexAuthAdapter.getAccessToken(),
  invalidate: async (reason) => {
    clearChatgptBridgeCredentialCache();
    await desktopCodexAuthAdapter.invalidate(reason);
  },
});

async function invalidateChatgptBridgeAuth(
  input: Parameters<typeof invalidateDefaultChatgptBridgeAuth>[0], providerId = 'openai',
  account?: NativeSubscriptionAccount,
): Promise<boolean> {
  if (account) {
    account.assertCurrent();
    return createChatgptBridgeAuthInvalidator({
      getCurrentAccessToken: async () => (await account.readCodexTokens?.())?.accessToken ?? null,
      invalidate: async reason => {
        account.assertCurrent();
        account.invalidateAuth?.(reason, input.failedAccessToken);
      },
    })(input);
  }
  if (providerId === 'openai') return invalidateDefaultChatgptBridgeAuth(input);
  const owner = activeOwnerScopeKey();
  return createChatgptBridgeAuthInvalidator({
    getCurrentAccessToken: () => desktopCodexAuthAdapter.getAccessToken(providerId),
    invalidate: async (reason) => {
      throwIfOwnerBoundDispatchUnsafe(owner);
      await invalidateCodexAccount(providerId, reason, input.failedAccessToken);
    },
  })(input);
}

function throwIfOwnerBoundDispatchUnsafe(scopeAtStart: string): void {
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scopeAtStart) {
    throw new OwnerBoundaryPendingError();
  }
}

/** 经 adapter 判连接态 → 读 codex-home/auth.json → 必要时刷新 → 返回 token 与可选 account id。 */
async function getChatgptBridgeAuth(providerId = 'openai', account?: NativeSubscriptionAccount): Promise<{ accessToken: string; accountId: string | null; canDispatch?: () => boolean }> {
  const scopeAtStart = activeOwnerScopeKey();
  throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
  if (account) {
    account.assertCurrent();
    // Migrated connections retain their provider id while using a selected pool
    // account. Resolve the same native source as the request router, not its name.
    if (!isOpenAiSubscriptionProviderId(providerId) || !account.readCodexTokens)
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    if (!(await account.readState()).authenticated)
      throw new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login');
    let tokens = await account.readCodexTokens();
    if (isExpired(tokens.accessToken)) tokens = await account.readCodexTokens(true);
    account.assertCurrent();
    throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
    if (tokens.canDispatch && !tokens.canDispatch()) throw new Error('OpenAI authorization changed while preparing the request');
    return { accessToken: tokens.accessToken, accountId: tokens.chatgptAccountId, canDispatch: tokens.canDispatch };
  }
  if (providerId !== 'openai') {
    if (!codexAccountState(providerId).authenticated) throw new Error('OpenAI account is disconnected or requires login');
    const authPath = path.join(codexAccountHome(providerId), 'auth.json');
    const current = await readAuthFile(authPath);
    if (!current?.tokens?.access_token) throw new Error('OpenAI account credentials are unavailable');
    const refreshed = await refreshIfNeeded(authPath, current);
    throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
    if (!codexAccountState(providerId).authenticated || !refreshed.tokens?.access_token) throw new Error('OpenAI account changed during authentication');
    return { accessToken: refreshed.tokens.access_token, accountId: chatgptAccountIdFromTokens(refreshed.tokens) };
  }
  const now = Date.now();
  if (_authCache && now - _authCache.readAt < AUTH_CACHE_TTL_MS && !isExpired(_authCache.accessToken)) {
    throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
    return _authCache;
  }
  // 连接态门:adapter 返回 null = 已登出 / 服务端已判失效(provider UI 显示未连接)。
  // bridge 必须与 UI 一致,不得自行回落 ~/.codex/auth.json —— 否则登出后系统 CLI 仍登录时,
  // chatgpt/ 请求会继续用被断开(甚至被判坏)的账号。非 null 时 adapter 的 reconcile 已保证
  // codex-home/auth.json 是权威文件(必要时从 ~/.codex 硬链),后续读写只针对它。
  const adapterToken = await desktopCodexAuthAdapter.getAccessToken();
  throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
  if (adapterToken == null) {
    _authCache = null;
    throw new Error('OpenAI(ChatGPT 订阅)未连接或凭证已失效:请在「设置 → 模型供应商」登录');
  }
  const authPath = codexHomeAuthPath();
  let obj = await readAuthFile(authPath);
  throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
  if (!obj?.tokens?.access_token) {
    _authCache = null;
    throw new Error('codex auth.json 无有效 access_token:请重新登录 OpenAI');
  }
  obj = await refreshIfNeeded(authPath, obj);
  throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
  const accessToken = obj.tokens?.access_token;
  const accountId = chatgptAccountIdFromTokens(obj.tokens);
  if (!accessToken) {
    _authCache = null;
    throw new Error('codex auth.json 缺 access_token');
  }
  _authCache = { accessToken, accountId, readAt: now };
  return _authCache;
}

/** A deferred child request must revalidate both credential and authorization at dispatch/retry. */
async function getChatgptBridgeAuthForDispatch(providerId = 'openai', account?: NativeSubscriptionAccount): Promise<{
  accessToken: string; accountId: string | null; canDispatch(): boolean;
}> {
  const ownerScope = activeOwnerScopeKey();
  if (account) {
    const auth = await getChatgptBridgeAuth(providerId, account);
    return { ...auth, canDispatch: () => {
      try { account.assertCurrent(); return ownerScope === activeOwnerScopeKey() && !isAppSessionBoundaryPending() && (auth.canDispatch?.() ?? true); }
      catch { return false; }
    } };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const auth = await getChatgptBridgeAuth(providerId);
    throwIfOwnerBoundDispatchUnsafe(ownerScope);
    const proof = desktopCodexAuthAdapter.captureOAuthDispatchProof(auth.accessToken, auth.accountId, providerId);
    if (proof) return {
      ...auth,
      canDispatch: () => ownerScope === activeOwnerScopeKey()
        && !isAppSessionBoundaryPending() && proof(),
    };
    // The existing cache can straddle native account replacement. Only a fresh,
    // proven credential may produce a new decision; the old decision stays invalid.
    clearChatgptBridgeCredentialCache();
  }
  throw new Error('OpenAI authorization changed while preparing the child request');
}

/** codex(ChatGPT 订阅)provider 配置:chatgpt/ 前缀 → codex 后端,注入订阅 OAuth + codex 专属头。 */
function codexProviderConfig(providerId = 'openai', account?: NativeSubscriptionAccount, captureProof?: (proof: (() => boolean) | undefined) => void): BridgeProviderConfig {
  return {
    prefix: CHATGPT_MODEL_PREFIX,
    wireProtocol: 'openai-responses',
    upstreamBase: 'https://chatgpt.com/backend-api/codex',
    // Fast 模式:codex models_cache 的 service_tiers 声明 {id:'priority', name:'Fast'},
    // handler 在 prefs.fast 时映射成 Responses 的 service_tier:'priority'。
    fastServiceTier: 'priority',
    supportedReasoningEfforts: (model) => getActiveCatalog().providers
      .find((provider) => provider.id === providerId)?.models['claude-code']
      ?.find((entry) => entry.id === `${CHATGPT_MODEL_PREFIX}${model}`)?.efforts,
    // codex 后端不支持 max_output_tokens(会 400),保持默认 false。
    buildHeaders: async ({ sessionId }) => {
      const { accessToken, accountId, canDispatch } = await getChatgptBridgeAuth(providerId, account);
      captureProof?.(canDispatch);
      return buildChatgptBridgeHeaders({ accessToken, accountId, sessionId });
    },
    onUpstreamError: async ({ status, body, requestHeaders }) => {
      const failedAccessToken = bearerAccessTokenFromHeaders(requestHeaders);
      if (!failedAccessToken) return;
      await invalidateChatgptBridgeAuth({ status, body, failedAccessToken }, providerId, account);
    },
  };
}

/** xAI(SuperGrok 订阅)provider 配置:xai/ 前缀 → api.x.ai/v1,注入 Grok OAuth Bearer。 */
function xaiProviderConfig(providerId = 'xai'): BridgeProviderConfig {
  return {
    fastModel: model => fastModelId(providerId, 'claude-code', `xai/${model}`)?.replace(/^xai\//, ''),
    prefix: XAI_MODEL_PREFIX,
    wireProtocol: 'openai-responses',
    upstreamBase: 'https://api.x.ai/v1',
    // api.x.ai 是标准 Responses 实现,支持 max_output_tokens(codex 不支持)。
    maxOutputTokensSupported: true,
    // grok-code-fast / grok-build 系列不支持 reasoningEffort(实测 400),其余 grok 模型支持。
    supportsReasoning: (model) => !(model.startsWith('grok-code') || model.startsWith('grok-build')),
    // Grok 工具参数保真度不足(2026-08 实锤:单 session 16 次 Edit 缺 file_path 的 malformed
    // 重试风暴)。xAI 文档(docs.x.ai structured-outputs)称 tool calling 的 strict 隐式恒为
    // true,因此这里的显式声明预期是 no-op —— 保留它是意图声明 + 上游语义变化时的保护;
    // 真正承重的止损是 maker-core ToolLoopGuard 的契约错误层。逐工具兼容检查与回落由
    // bridge 层负责,不合规 schema(Edit 的可选 replace_all、复杂 MCP 关键字)保持 strict:false。
    strictFunctionTools: () => true,
    // Grok 的 X 实时视野来自 xAI 服务端工具 x_search:不声明就搜不了 X(见 xai-server-side-tools.ts)。
    serverSideTools: xaiServerSideTools,
    buildHeaders: async () => ({
      authorization: `Bearer ${await getGrokAccessToken(providerId)}`,
    }),
    // 周用量走 cli-chat-proxy billing,不在这条推理链上。这里只尽力抓 x-ratelimit-*
    // 作为 RPM/TPM 瞬时值;拿不到不影响账号周用量 chip。
    onRateLimit: (info, requestHeaders) => {
      const token = bearerAccessTokenFromHeaders(requestHeaders);
      if (!isAppSessionBoundaryPending() && token && token === peekGrokAccessToken(providerId)) recordXaiRateLimitSnapshot(info, providerId);
    },
    // 上游判定 OAuth 凭证失效时收口本地登录态。缺这一步的话:token 被服务端提前作废后
    // 本地 expires_at 仍未到期 → 永不刷新 → 每次请求都 403,而「设置 → 模型供应商」还
    // 一直显示已连接,用户没有任何线索该去重连。
    onUpstreamError: async ({ status, body, requestHeaders }) => {
      const failedAccessToken = bearerAccessTokenFromHeaders(requestHeaders);
      if (!failedAccessToken) return;
      await invalidateXaiBridgeAuth({ status, body, failedAccessToken }, providerId);
    },
  };
}

/**
 * 取订阅直连 handler(懒装配单例;纯内存组装,无 IO / 无端口绑定,无需启动阶段与优雅关闭)。
 * 装配失败(理论上仅配置错误,如未实现的 wireProtocol)→ 返 null 并记 ERROR,routingTransform
 * 据此 passthrough(fail-open),不反复重试刷日志。
 */
function getResponsesBridgeHandler(providerId = 'openai', account?: NativeSubscriptionAccount): ResponsesBridgeHandler | null {
  if (account) {
    account.assertCurrent();
    let proof: (() => boolean) | undefined;
    return createResponsesHandler({
      observeRequest: ports.observeResponsesBridgeRequest, providers: [codexProviderConfig(providerId, account, current => { proof = current; })], logger: log,
      fetchImpl: (...args) => {
        account.assertCurrent();
        if (proof && !proof()) throw new Error('OpenAI authorization changed before dispatch');
        return outboundFetch(...args);
      },
    });
  }
  if (providerId !== 'xai' && isXaiSubscriptionProviderId(providerId)) {
    return createResponsesHandler({ observeRequest: ports.observeResponsesBridgeRequest, providers: [xaiProviderConfig(providerId)], logger: log, fetchImpl: outboundFetch });
  }
  if (providerId !== 'openai' && providerId !== 'xai') {
    if (!isOpenAiSubscriptionProviderId(providerId)) return null;
    return createResponsesHandler({ observeRequest: ports.observeResponsesBridgeRequest, providers: [codexProviderConfig(providerId), xaiProviderConfig()], logger: log, fetchImpl: outboundFetch });
  }
  if (_initialized) return _handler;
  _initialized = true;
  try {
    // 两个 provider 都注册;未登录的那个只在其请求到来时 buildHeaders 抛错(该请求 502),互不影响。
    _handler = createResponsesHandler({
      observeRequest: ports.observeResponsesBridgeRequest, providers: [codexProviderConfig(), xaiProviderConfig()],
      logger: log,
      // 订阅直连的上游(chatgpt.com / api.x.ai)由 handler 自己发出,不经 compat-proxy
      // 的转发层,拿不到那边的出站代理;必须显式注入(见 outbound-fetch.ts)。
      fetchImpl: outboundFetch,
      // 一次性 Grok wire 归因取证开关;默认关闭,避免正常 agent 流量产生额外诊断日志。
      wireDiagnostics: process.env.XDT_WIRE_DIAGNOSTICS === '1',
      // dev-only strict spike(证据路径):生产控制面是上面 provider 配置的
      // strictFunctionTools,此开关只供诊断实例叠加验证,不得当生产开关用。
      wireDiagnosticsStrict: process.env.XDT_WIRE_DIAGNOSTICS_STRICT === '1',
    });
  } catch (err) {
    _handler = null;
    log.error('responses bridge handler 装配失败', { err: err instanceof Error ? err.message : String(err) });
  }
  return _handler;
}

type PiNativeSubscriptionProvider = string;
type PiNativeWireProtocol = 'openai-responses' | 'openai-chat';

interface PiNativeUpstream {
  url: string;
  wireProtocol: PiNativeWireProtocol;
}

interface PiNativeSubscriptionHandlerDeps {
  fetch: typeof outboundFetch;
  getChatgptAuth: typeof getChatgptBridgeAuth;
  getGrokToken: typeof getGrokAccessToken;
  peekGrokToken: typeof peekGrokAccessToken;
  invalidateChatgpt: typeof invalidateChatgptBridgeAuth;
  invalidateXai: typeof invalidateXaiBridgeAuth;
  recordXaiRateLimit: typeof recordXaiRateLimitSnapshot;
}

const defaultPiNativeSubscriptionHandlerDeps: PiNativeSubscriptionHandlerDeps = {
  fetch: outboundFetch,
  getChatgptAuth: getChatgptBridgeAuth,
  getGrokToken: getGrokAccessToken,
  peekGrokToken: peekGrokAccessToken,
  invalidateChatgpt: invalidateChatgptBridgeAuth,
  invalidateXai: invalidateXaiBridgeAuth,
  recordXaiRateLimit: recordXaiRateLimitSnapshot,
};

function piNativeUpstream(
  providerId: PiNativeSubscriptionProvider,
  requestUrl: string,
): PiNativeUpstream | null {
  let pathname: string;
  try {
    pathname = new URL(requestUrl, 'http://127.0.0.1').pathname;
  } catch {
    return null;
  }
  if (isOpenAiSubscriptionProviderId(providerId)) {
    return pathname === '/codex/responses'
      ? {
          url: 'https://chatgpt.com/backend-api/codex/responses',
          wireProtocol: 'openai-responses',
        }
      : null;
  }
  if (!isXaiSubscriptionProviderId(providerId)) return null;
  const normalized = pathname.startsWith('/v1/') ? pathname : `/v1${pathname}`;
  if (normalized === '/v1/responses') {
    return { url: `https://api.x.ai${normalized}`, wireProtocol: 'openai-responses' };
  }
  if (normalized === '/v1/chat/completions') {
    return { url: `https://api.x.ai${normalized}`, wireProtocol: 'openai-chat' };
  }
  return null;
}

function nativeResponseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (
      lower === 'content-type'
      || lower === 'cache-control'
      || lower === 'retry-after'
      || lower === 'x-request-id'
      || lower.startsWith('x-ratelimit-')
      || lower.startsWith('openai-')
    ) {
      headers[lower] = value;
    }
  });
  return headers;
}

function finiteRateLimitHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim().length === 0) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function recordNativeXaiRateLimit(
  headers: Headers,
  record: typeof recordXaiRateLimitSnapshot,
  providerId: string,
): void {
  const info = {
    limitRequests: finiteRateLimitHeader(headers, 'x-ratelimit-limit-requests'),
    remainingRequests: finiteRateLimitHeader(headers, 'x-ratelimit-remaining-requests'),
    limitTokens: finiteRateLimitHeader(headers, 'x-ratelimit-limit-tokens'),
    remainingTokens: finiteRateLimitHeader(headers, 'x-ratelimit-remaining-tokens'),
  };
  if (Object.values(info).some((value) => value !== undefined)) {
    record(info, providerId);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Pi 用独立 `[1m]` 模型项承载上下文/压缩策略；ChatGPT 上游仍只接受官方裸 model id。 */
function withOpenaiContextProfileModel(body: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(body) || typeof body.model !== 'string' || !body.model.endsWith('[1m]')) {
    return null;
  }
  return { ...body, model: body.model.slice(0, -'[1m]'.length) };
}

function parseJsonRecord(rawBody: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody.toString('utf8'));
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isXaiSearchToolType(value: unknown): boolean {
  return value === XAI_X_SEARCH_TOOL_TYPE || value === XAI_LIVE_SEARCH_TOOL_TYPE;
}

function chatFunctionToolName(tool: unknown): string | null {
  if (!isPlainRecord(tool) || tool.type !== 'function' || !isPlainRecord(tool.function)) {
    return null;
  }
  return typeof tool.function.name === 'string' ? tool.function.name : null;
}

function selectsRemovedXaiSearchTool(toolChoice: unknown): boolean {
  if (isXaiSearchToolType(toolChoice)) return true;
  return isPlainRecord(toolChoice) && isXaiSearchToolType(toolChoice.type);
}

function withoutNativeXaiChatSearchTools(
  body: Record<string, unknown>,
  existing: unknown[],
): Record<string, unknown> | null {
  const tools = existing.filter((tool) => (
    !isPlainRecord(tool) || !isXaiSearchToolType(tool.type)
  ));
  if (tools.length === existing.length) return null;

  const next = { ...body };
  if (tools.length === 0) {
    delete next.tools;
    delete next.tool_choice;
    delete next.parallel_tool_calls;
    return next;
  }

  next.tools = tools;
  if (selectsRemovedXaiSearchTool(next.tool_choice)) {
    const functionToolNames = tools.flatMap((tool) => {
      const name = chatFunctionToolName(tool);
      return name === null ? [] : [name];
    });
    if (functionToolNames.length === 1) {
      next.tool_choice = {
        type: 'function',
        function: { name: functionToolNames[0] },
      };
    } else {
      next.tool_choice = functionToolNames.length > 1 ? 'required' : 'auto';
    }
  }
  return next;
}

/**
 * PI already emits xAI-native payloads, so this path bypasses the Messages →
 * Responses bridge that normally supplies xAI's model-gated server tools.
 * Restore the same stable contract here while respecting the native endpoint.
 * Current xAI server-side search tools belong to Responses; Chat Completions'
 * legacy live_search path is deprecated. Strip either search spelling from Chat
 * requests while preserving PI function tools and tool_choice. For Responses,
 * normalize stale spellings, append one missing x_search declaration, and keep
 * forced-function narrowing from being satisfied by x_search instead.
 */
function withNativeXaiServerSideTools(
  body: unknown,
  wireProtocol: PiNativeWireProtocol,
): Record<string, unknown> | null {
  if (!isPlainRecord(body) || typeof body.model !== 'string') return null;
  const existing = Array.isArray(body.tools) ? body.tools : [];
  if (wireProtocol === 'openai-chat') {
    return withoutNativeXaiChatSearchTools(body, existing);
  }

  const model = body.model.startsWith(XAI_MODEL_PREFIX)
    ? body.model.slice(XAI_MODEL_PREFIX.length)
    : body.model;
  const serverTools = xaiServerSideTools(model);
  if (serverTools.length === 0) return null;

  const preferredXSearchTool = existing.find((tool) => (
    isPlainRecord(tool) && tool.type === XAI_X_SEARCH_TOOL_TYPE
  ));
  let searchToolDeclared = false;
  let toolsChanged = false;
  const tools = existing.flatMap((tool) => {
    if (
      !isPlainRecord(tool) ||
      (tool.type !== XAI_X_SEARCH_TOOL_TYPE && tool.type !== XAI_LIVE_SEARCH_TOOL_TYPE)
    ) {
      return [tool];
    }
    if (searchToolDeclared) {
      toolsChanged = true;
      return [];
    }
    searchToolDeclared = true;
    if (preferredXSearchTool !== undefined) {
      if (tool === preferredXSearchTool) return [tool];
      toolsChanged = true;
      return [preferredXSearchTool];
    }
    toolsChanged = true;
    // live_search options belong to the deprecated Chat Completions shape and
    // are not interchangeable with Responses x_search options.
    return [{ type: XAI_X_SEARCH_TOOL_TYPE }];
  });
  const declaredTypes = new Set(
    tools.map((tool) => (
      isPlainRecord(tool) && typeof tool.type === 'string' ? tool.type : ''
    )),
  );
  const missing = serverTools.filter((tool) => !declaredTypes.has(tool.type));
  if (missing.length > 0) {
    tools.push(...missing);
    toolsChanged = true;
  }
  let next = toolsChanged ? { ...body, tools } : body;

  if (
    isPlainRecord(body.tool_choice) &&
    body.tool_choice.type === XAI_LIVE_SEARCH_TOOL_TYPE
  ) {
    return {
      ...next,
      tool_choice: { type: XAI_X_SEARCH_TOOL_TYPE },
    };
  }

  if (body.tool_choice === 'required') {
    const functionToolNames = tools.flatMap((tool) => {
      if (!isPlainRecord(tool) || tool.type !== 'function') return [];
      return typeof tool.name === 'string' ? [tool.name] : [];
    });
    if (functionToolNames.length === 1) {
      const name = functionToolNames[0]!;
      next = {
        ...next,
        tool_choice: { type: 'function', name },
      };
      return next;
    }
  }
  return toolsChanged ? next : null;
}

async function pipeNativeResponse(response: Response, res: Parameters<LocalRequestHandler>[0]['res'], observer?: ResponseObserverSink): Promise<void> {
  res.writeHead(response.status, nativeResponseHeaders(response));
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    while (!res.destroyed) {
      const chunk = await reader.read();
      if (chunk.done) { observer?.onEnd?.(); break; }
      observer?.onData?.(Buffer.from(chunk.value));
      if (!res.write(Buffer.from(chunk.value))) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!res.destroyed) res.end();
}

/**
 * Forward an already-native PI request. Unlike getResponsesBridgeHandler this
 * performs no Messages/Responses conversion: PI constructs the provider's
 * native payload, while the host swaps placeholder loopback credentials for
 * the connected account credential and restores xAI's model-gated server tools.
 */
function getPiNativeSubscriptionHandler(
  providerId: PiNativeSubscriptionProvider,
  sessionId: string,
  deps: PiNativeSubscriptionHandlerDeps = defaultPiNativeSubscriptionHandlerDeps,
  account?: NativeSubscriptionAccount,
  authorizeHostedRequest?: (wireModel: string) => boolean,
): LocalRequestHandler {
  return async ({ rawBody, parsedBody, ctx, res }) => {
    const upstream = piNativeUpstream(providerId, ctx.url);
    if (ctx.method !== 'POST' || !upstream) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'Unsupported PI subscription endpoint.' } }));
      return;
    }
    const controller = new AbortController();
    const abortOnClose = (): void => controller.abort();
    res.once('close', abortOnClose);
    const scopeAtStart = activeOwnerScopeKey();
    const fastAtStart = getSessionFastMode(sessionId);
    const guest = guestProviderRouteForSession(sessionId);
    const hostedModelAccess = authorizeHostedRequest || hasHostedSessionModelAccess(sessionId);
    // Preserve the original catalog profile across wire rewrites (e.g. [1m])
    // and recheck after asynchronous codecs/auth before any upstream request.
    let requestedModel = '';
    const settleModelAccess = (allowed: boolean, scopeDenied: boolean): boolean => {
      if (allowed) return true;
      const denial = !scopeDenied && guest && requestedModel ? guestProviderModelDenial(sessionId, requestedModel, 'pi') : null;
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ type: 'error', error: {
        type: 'authorization_error',
        code: denial?.code ?? (guest ? 'shared_provider_only' : 'remote_model_not_allowed'),
        message: scopeDenied ? SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE : denial?.message ?? (guest
          ? `model '${requestedModel}' is not available from the provider shared with you`
          : 'This model is not available for this remote task.'),
      } }));
      return false;
    };
    const modelAllowed = (): boolean | Promise<boolean> => {
      if (!guest && !hostedModelAccess) return true;
      if (guest) {
        if (guest.providerId !== providerId) return settleModelAccess(false, true);
        return guestProviderOffersModel(providerId, 'pi', requestedModel, sessionId)
          .then(allowed => settleModelAccess(allowed, false));
      }
      return settleModelAccess(authorizeHostedRequest ? authorizeHostedRequest(requestedModel)
        : hasHostedSessionModelAccess(sessionId) && hostedProviderOffersModel(sessionId, providerId, 'pi', requestedModel), false);
    };
    try {
      throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
      let recordUsage: ReturnType<typeof captureUsagePricing> | undefined;
      let recordGuestUsage: ReturnType<typeof captureGuestRequestUsage>;
      let outboundBody = rawBody;
      let contentEncoding: string | undefined = ctx.headers['content-encoding'];
      let rewriteOpenaiBody: (() => Promise<void> | null) | undefined;
      if (isOpenAiSubscriptionProviderId(providerId)) {
        // Retain the decoded object across both rewrites. Unchanged requests keep
        // their original bytes; changed zstd requests stay compressed on the wire.
        let forceStandard = !subscriptionRequestAllowsFast(sessionId, providerId);
        const compressed = parsedBody === undefined && contentEncoding?.toLowerCase() === 'zstd';
        let current: unknown = parsedBody;
        let decodeError: unknown;
        try {
          if (current === undefined) {
            const bytes = compressed ? await zstdDecompressAsync(rawBody) : rawBody;
            current = JSON.parse(bytes.toString('utf8')) as unknown;
          }
        } catch (error) {
          decodeError = error;
        }
        requestedModel = isPlainRecord(current) && typeof current.model === 'string' ? current.model : '';
        if (!await modelAllowed()) return;
        recordUsage = captureUsagePricing(sessionId, undefined);
        recordGuestUsage = captureGuestRequestUsage(sessionId, isPlainRecord(current) && typeof current.model === 'string' ? current.model : '');
        const profile = withOpenaiContextProfileModel(current);
        current = profile ?? current;
        let changed = profile !== null;
        let standardApplied = false;
        // Finalize only after credentials and the latest model grant are read.
        // Return pending codec work so every async rewrite is followed by another
        // grant/Fast check, with no async gap between the last check and dispatch.
        rewriteOpenaiBody = () => {
          forceStandard ||= !subscriptionRequestAllowsFast(sessionId, providerId);
          if (forceStandard && !standardApplied) {
            if (decodeError) throw decodeError;
            const standard = standardSpeedRequest(current);
            changed ||= !isDeepStrictEqual(standard, current);
            current = standard;
            standardApplied = true;
          }
          if (!changed) return null;
          const bytes = Buffer.from(JSON.stringify(current));
          changed = false;
          // Keep large codecs off Electron main, as in the existing profile path.
          if (compressed) return zstdCompressAsync(bytes).then(encoded => { outboundBody = encoded; });
          outboundBody = bytes;
          contentEncoding = undefined;
          return null;
        };
      } else if (isXaiSubscriptionProviderId(providerId)) {
        const parsed = isPlainRecord(parsedBody)
          ? parsedBody
          : parseJsonRecord(rawBody);
        requestedModel = parsed && typeof parsed.model === 'string' ? parsed.model : '';
        if (!await modelAllowed()) return;
        const sanitized = parsed ? sanitizeXaiModelInputBody(parsed) : null;
        const withFast = parsed ? rewriteFastModel(providerId, 'pi', sanitized ?? parsed, fastAtStart) : null;
        const current = withFast ?? sanitized ?? parsed;
        recordUsage = captureUsagePricing(sessionId,
          withFast && withFast.model !== parsed?.model ? 'priority' : 'standard');
        const withServerTools = current
          ? withNativeXaiServerSideTools(current, upstream.wireProtocol)
          : null;
        if (sanitized || withFast || withServerTools) {
          outboundBody = Buffer.from(JSON.stringify(withServerTools ?? current));
          // The proxy parsed a plain JSON request. After reserializing it the
          // original content encoding, if any, no longer describes the bytes.
          contentEncoding = undefined;
        }
      }
      throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
      let accessToken: string;
      let canDispatch: (() => boolean) | undefined;
      let headers: Record<string, string>;
      if (isOpenAiSubscriptionProviderId(providerId)) {
        const auth = account ? await deps.getChatgptAuth(providerId, account)
          : providerId === 'openai' ? await deps.getChatgptAuth() : await deps.getChatgptAuth(providerId);
        accessToken = auth.accessToken;
        canDispatch = auth.canDispatch;
        headers = buildChatgptBridgeHeaders({
          accessToken,
          accountId: auth.accountId,
          sessionId,
        });
      } else {
        accessToken = providerId === 'xai' ? await deps.getGrokToken() : await deps.getGrokToken(providerId);
        headers = { authorization: `Bearer ${accessToken}` };
      }
      headers['content-type'] = ctx.headers['content-type'] ?? 'application/json';
      headers.accept = ctx.headers.accept ?? 'text/event-stream';
      for (;;) {
        throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
        // Do not yield between the final synchronous hosted check and dispatch.
        const allowed = modelAllowed();
        if (!(typeof allowed === 'boolean' ? allowed : await allowed)) return;
        throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
        const pendingRewrite = rewriteOpenaiBody?.();
        if (!pendingRewrite) break;
        await pendingRewrite;
      }
      if (contentEncoding) headers['content-encoding'] = contentEncoding;
      throwIfOwnerBoundDispatchUnsafe(scopeAtStart);
      account?.assertCurrent();
      if (canDispatch && !canDispatch()) throw new Error('OpenAI authorization changed before dispatch');
      const response = await deps.fetch(upstream.url, {
        method: 'POST',
        headers,
        body: new Uint8Array(outboundBody),
        signal: controller.signal,
      });
      if (isXaiSubscriptionProviderId(providerId) && response.ok && !isAppSessionBoundaryPending() && scopeAtStart === activeOwnerScopeKey()) {
        try {
          if (accessToken === deps.peekGrokToken(providerId)) recordNativeXaiRateLimit(response.headers, deps.recordXaiRateLimit, providerId);
        } catch { /* Display-only; never interrupt successful forwarding. */ }
      }
      if (!response.ok) {
        const errorBody = Buffer.from(await response.arrayBuffer());
        const errorText = errorBody.toString('utf8');
        if (isOpenAiSubscriptionProviderId(providerId)) {
          const failure = {
            status: response.status,
            body: errorText,
            failedAccessToken: accessToken,
          };
          if (account) await deps.invalidateChatgpt(failure, providerId, account);
          else if (providerId === 'openai') await deps.invalidateChatgpt(failure);
          else await deps.invalidateChatgpt(failure, providerId);
        } else {
          const failure = {
            status: response.status,
            body: errorText,
            failedAccessToken: accessToken,
          };
          if (providerId === 'xai') await deps.invalidateXai(failure);
          else await deps.invalidateXai(failure, providerId);
        }
        res.writeHead(response.status, nativeResponseHeaders(response));
        res.end(errorBody);
        return;
      }
      await pipeNativeResponse(response, res, recordUsage || recordGuestUsage
        ? createUsagePricingObserver(response.headers.get('content-type') ?? '', value => { recordUsage?.(value); recordGuestUsage?.(value); }) : undefined);
    } catch (err) {
      if (controller.signal.aborted || res.destroyed) return;
      // Once a 200/SSE response has started, an upstream body failure cannot
      // be converted into a structured 502. Propagate it to runLocalHandler,
      // which destroys the client response so PI observes a transport failure
      // instead of accepting a cleanly-ended truncated stream.
      if (res.headersSent) throw err;
      if (isOwnerBoundaryPendingError(err)) {
        res.writeHead(503, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '1',
        });
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'owner_boundary_pending',
            code: 'owner_boundary_pending',
            message: OWNER_BOUNDARY_PENDING_ERROR,
          },
        }));
        return;
      }
      const detail = describeErrorChain(err);
      const providerLabel = providerId === 'xai' ? 'xAI/Grok' : 'OpenAI/ChatGPT';
      log.warn('PI native subscription forwarding failed', {
        providerId,
        endpoint: upstream.url,
        wireProtocol: upstream.wireProtocol,
        requestPath: ctx.url,
        detail,
      });
      // A host-side login rejection is not an upstream outage. Keep its stable
      // code at the start so account/group recovery and existing error UI agree.
      const accountError = err instanceof Error && /^\[SUBSCRIPTION_ACCOUNT_(?:LOGIN_REQUIRED|UNAVAILABLE)\]/.test(err.message)
        ? err.message : null;
      res.writeHead(accountError?.startsWith('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED]') ? 401 : 502, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({
        error: {
          type: 'upstream_error',
          provider: providerId,
          endpoint: upstream.url,
          message: accountError ?? `${providerLabel} upstream request failed: ${err instanceof Error ? err.message : String(err)}`,
        },
      }));
    } finally {
      res.off('close', abortOnClose);
    }
  };
}

return { clearChatgptBridgeCredentialCache, invalidateChatgptBridgeAuth, getChatgptBridgeAuth, getChatgptBridgeAuthForDispatch, getResponsesBridgeHandler, getPiNativeSubscriptionHandler };
}
