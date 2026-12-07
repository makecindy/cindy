import { createInlineImagePreprocessor } from './inlineImagePreprocessor.js';
/**
 * The Claude and Pi loopback compatibility proxy, shared by Desktop and the Node Host.
 * Moved verbatim from anthropic-compat-proxy-host.ts, which now builds the Desktop
 * instance. Desktop-only reads arrive as ports; every other import is unchanged. Each
 * launcher creates one instance, and the former module state lives in that instance.
 */

import { getSessionSubscriptionAccount } from '../subscription-accounts/session.js';
import {
  createAnthropicCompatProxy,
  createActiveStripTransform,
  createDuplicateToolUseIdRecoveryRule,
  createEmptyAssistantMessageRecoveryRule,
  createEmptyTextRecoveryRule,
  createEmptyThinkingRecoveryRule,
  createAnthropicContextManagementRecoveryRule,
  createEncryptedContentRecoveryRule,
  createToolExchangeAdjacencyRecoveryRule,
  createToolUseProviderSpecificFieldsRecoveryRule,
  createToolReferenceRecoveryRule,
  createAnthropicSystemRoleRecoveryRule,
  coalesceAnthropicSystemRoleMessages,
  createNativeMcpHistoryRecoveryRule,
  createXaiModelInputRecoveryRule,
  createXaiModelInputSanitizeTransform,
  createAnthropicEffortCompatibilityRule,
  dedupeDuplicateToolUseIds,
  repairToolExchangeAdjacency,
  sanitizeXaiModelInputFromBody,
  stripEmptyAssistantMessagesFromBody,
  stripEmptyTextFromBody,
  stripEmptyThinkingFromBody,
  stripEncryptedContentFromBody,
  stripNonAnthropicFields,
  stripToolUseProviderSpecificFields,
  type ProxyHandle,
  type RequestTransformCtx,
  type RoutingDecision,
  type RoutingTransform,
} from '@cindy/anthropic-compat-proxy';

import { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY, anthropicCatalogModelIds, isAnthropicWireModel } from './claude-gateway-config.js';
import { getActiveCatalog } from './active-catalog.js';
import { providerModelRecord, modelWithInterface, type Provider } from '@cindy/model-providers';
import { invocationModelRecord, requiresNativeProviderAuth } from './pi-provider-transport.js';
import { createClaudeProviderBridge } from './claude-provider-bridge.js';
import { withCopilotModelForwardHeaders } from './copilot-account-url.js';
import {
  OWNER_BOUNDARY_PENDING_ERROR,
  isOwnerBoundaryPendingError,
} from './owner-boundary-error.js';
import { getSessionEffort, getSessionFastMode } from './session-effort-store.js';
import {
  isExclusiveXaiModelId,
  isSubscriptionDirectRoute,
  XAI_MODEL_PREFIX,
} from '../../shared/subscriptionModels.js';
import {
  composeResponseObservers,
  createClaudeRateLimitHeadersObserver,
} from './claude-rate-limit-headers-observer.js';
import {
  noteClaudeSessionRequest,
  recordClaudeRequestRoute,
  recordClaudeSessionRoute,
  type ClaudeSessionBillingRoute,
} from './claude-session-route-registry.js';
import { createClaudeGatewayErrorObserver } from './claude-gateway-error-observer.js';
import { shouldApplyExclusiveProviderReroute } from './model-route-guard.js';
import { getSessionProvider, hasHostedSessionModelAccess } from './session-provider-store.js';
import { readPoolExecutionRoute } from '../subscription-accounts/session.js';
import { SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE } from '../../shared/providerShare.js';
import {
  GUEST_ROUTE_HEADER,
  guestProviderOffersModel,
  guestProviderModelDenial,
  hostedPiChildOffersModel,
  hostedProviderOffersModel,
  poolAuthorizationProvider,
  guestProviderRouteForSession,
  guestProviderRouteForToken,
  type GuestProviderRoute,
} from './guest-provider-route-store.js';
import {
  buildRouteDecision,
  providerRoutingForModel,
  sessionProviderRoutingForModel,
  gatewayDefaultRouteDecision,
  getUserProviderIdForSession,
  getSessionRoutingDescriptor,
  inferProviderIdForModel,
  resolveImplicitLocalBridgeRouteResolution,
  oauthRefreshFailedDecision,
  resolveImplicitProviderOAuthRouteDecision,
  resolvePendingSessionRouteDecision,
  resolveProviderRouteDecision,
  resolveSessionRouteDecision,
  rewriteRequestBodyModel,
} from './provider-route.js';
import { configuredCustomModelId, routeLookupModelId } from './claude-model-id.js';
import { createProviderUpstreamErrorObserver } from './provider-upstream-error-observer.js';
import { createClaudeAutoClassifierFailureObserver } from './claude-auto-permission-fallback.js';
import {
  anthropicSystemRoleStripController,
  emptyAssistantStripController,
  emptyTextStripController,
  emptyThinkingStripController,
  encryptedStripController,
  xaiModelInputStripController,
} from './thread-strip-controllers.js';
import { createMakerLogger } from './logger-adapter.js';
import { createOllamaAnthropicSystemTransform } from './ollamaAnthropicSystem.js';
import {
  createClaudeFastModeRequestTransform,
  createClaudeFastModeResponseObserver,
} from './claude-fast-mode-log.js';
import {
  createClaudeSubagentUsageRequestTransform,
  createClaudeSubagentUsageResponseObserver,
} from './claude-subagent-usage-bridge.js';
import {
  createClaudeSessionActivityResponseObserver,
  isClaudeContextUsageProbeUrl,
  recordClaudeApiActivity,
} from './claude-session-background-activity.js';
import {
  authenticatePiProxySession,
  getPiProxyHostedModelAccess,
  getPiProxySessionSignal,
  getPiProxySessionProvider,
  getPiProxySubscriptionAccount,
  isPiProxySubagentRoute,
} from './pi-proxy-session-auth.js';
import { createXdToolResultImageNoticeTransform } from './xd-tool-result-image-notice.js';
import { createPiResponsesVerbosityTransform } from './pi-responses-verbosity.js';

/** The Desktop-only reads, resolved by each launcher. */
export interface AnthropicCompatProxyHostPorts {
  createAttachmentRecovery: typeof import('./oversized-attachment-recovery.js').createAttachmentRecovery;
  createRequestSizeController: typeof import('./oversized-attachment-recovery.js').createRequestSizeController;
  outboundFetch: typeof import('./outbound-fetch.desktop.js').outboundFetch;
  isOpenAiSubscriptionProviderId: typeof import('./codex-account-auth.desktop.js').isOpenAiSubscriptionProviderId;
  createPiWebSocketRequestPreparer: typeof import('./pi-subscription-websocket.js').createPiWebSocketRequestPreparer;
  resolvePiWebSocketUpstream: typeof import('./pi-subscription-websocket.js').resolvePiWebSocketUpstream;
  piWebSocketTransforms: typeof import('./pi-subscription-websocket.js').piWebSocketTransforms;
  isClaudeSubscriptionProviderId: typeof import('./subscription-account-auth.js').isClaudeSubscriptionProviderId;
  isXaiSubscriptionProviderId: typeof import('./subscription-account-auth.js').isXaiSubscriptionProviderId;
  getPiNativeSubscriptionHandler: typeof import('./anthropic-responses-bridge-host.js').getPiNativeSubscriptionHandler;
  getResponsesBridgeHandler: typeof import('./anthropic-responses-bridge-host.js').getResponsesBridgeHandler;
  subscriptionRequestAllowsFast: typeof import('./subscription-fast-request-policy.js').subscriptionRequestAllowsFast;
  withSubscriptionFastRequestPolicy: typeof import('./subscription-fast-request-policy.js').withSubscriptionFastRequestPolicy;
  /** Optional cross-Harness `will-model-request` payload transform for local Claude Code sessions. */
  withRuntimeModelRequestPolicy?: ReturnType<typeof import('../maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>['withScopedRuntimeModelRequestPolicy'];
  resolveDesktopOutboundProxy: typeof import('./outbound-proxy-resolver.js').resolveDesktopOutboundProxy;
  claudeUpstreamEndpoint: typeof import('./runtime-configs.js').claudeUpstreamEndpoint;
  readSilentEncryptedRetrySettings: typeof import('./silent-encrypted-retry-store.js').readSilentEncryptedRetrySettings;
  /** Optional inbound admission, checked before all routing (the Node Host requires inbound
   * credentials on its loopback proxy). Not set: no check, as before. */
  authorizeInbound?: import('@cindy/anthropic-compat-proxy').ProxyOptions['authorizeInbound'];
}

/** One loopback proxy with its routing, transforms, recovery rules and observers. */
export function createAnthropicCompatProxyHost(ports: AnthropicCompatProxyHostPorts) {
const imagePreprocessor = createInlineImagePreprocessor();
const { createAttachmentRecovery, createRequestSizeController, outboundFetch, isOpenAiSubscriptionProviderId, createPiWebSocketRequestPreparer, resolvePiWebSocketUpstream, piWebSocketTransforms, isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId, getPiNativeSubscriptionHandler, getResponsesBridgeHandler, subscriptionRequestAllowsFast, withSubscriptionFastRequestPolicy, resolveDesktopOutboundProxy, claudeUpstreamEndpoint, readSilentEncryptedRetrySettings } = ports;

// scope = 'cc-proxy' → logger.ts 的 emit() 路由把这条流量并入统一 agent 流
// (agent-*.ndjson, source=proxy)。child(sub) 会继续保持 'cc-proxy/sub' 前缀, routing 一致。
const log = createMakerLogger('cc-proxy');

let _handle: ProxyHandle | null = null;
let _startPromise: Promise<void> | null = null;
let _stopPromise: Promise<void> | null = null;
let _disposeGeneration = 0;
const requestSizeProviders = new WeakMap<Readonly<Record<string, string>>, string>();

// gateway api key reader —— 由 host 注入(readClaudeApiKey),避免 proxy-host 直接 import
// auth-adapters(重模块)。oauth-spawn 下走网关的请求(默认 / 选 XD)要把鉴权头换成它。
// 复刻 codex-proxy-host.ts 的 setCodexProxyGatewayKeyReader 套路。
let _readGatewayKey: () => string | null = () => null;

function attachClaudeProviderBridge(route: RoutingDecision, providerId: string, wireModel: string, ctx: RequestTransformCtx, sessionId?: string): RoutingDecision {
  if (route.localHandler) return route;
  const provider = getActiveCatalog().providers.find(p => p.id === providerId);
  const lookupModel = routeLookupModelId(provider, wireModel);
  const catalogModel = provider?.models['claude-code']?.find(m => m.id === lookupModel);
  const routing = provider ? (sessionId ? sessionProviderRoutingForModel(sessionId, provider, 'claude-code', lookupModel) : providerRoutingForModel(provider, 'claude-code', lookupModel)) : null;
  const model = catalogModel && modelWithInterface(catalogModel, routing?.modelInterface);
  // Adapter identity belongs to the declared route. An OAuth account can select
  // another host without becoming a different provider (e.g. Copilot Business).
  const nativeRow = model && routing && model.api ? invocationModelRecord(model, routing.upstream) : undefined;
  const requiresNativeAuth = requiresNativeProviderAuth(nativeRow);
  if (provider?.source === 'user' && model && routing &&
      (requiresNativeAuth || routing.wireProtocol === 'openai-chat' || routing.wireProtocol === 'openai-responses' || (model.api && model.api !== 'anthropic-messages'))) {
    const base = route.upstreamOverride ?? routing.upstream;
    const protocol = routing.wireProtocol === 'openai-responses' ? 'openai-responses' : 'openai-chat';
    const requestPath = routing.requestPath ?? (protocol === 'openai-chat' ? '/chat/completions' : '/responses');
    const row = nativeRow ?? providerModelRecord(model.id, base, protocol);
    const thinkingFormat = row?.execution.pi.compat?.thinkingFormat;
    const handler = createClaudeProviderBridge({
      url: `${base.replace(/\/+$/, '')}/${requestPath.replace(/^\/+/, '')}`,
      protocol, headers: route.headerOverride ?? {}, efforts: model.efforts,
      supportsFastMode: model.supportsFastMode === true,
      providerId: provider.id,
      catalogPresetId: model.catalogPresetId,
      copilotOAuth: routing.authStrategy === 'oauth-token' && model.catalogPresetId === 'github-copilot',
      ...(row && (protocol === 'openai-chat' || model.api) ? { model: row, nativeUpstream: base } : {}),
      capabilities: {
        ...(model.supportsImageInput ? { imageInput: 'image_url' as const } : {}),
        reasoningField: thinkingFormat === 'qwen' ? 'enable_thinking'
          : thinkingFormat === 'zai' ? 'thinking.type' : 'reasoning_effort',
      },
      fetchImpl: outboundFetch,
    });
    return { ...route, localHandler: args => handler.handle({ ...args,
      ...(routing.modelInterface && isPlainObject(args.parsedBody) ? { parsedBody: { ...args.parsedBody, model: routing.modelInterface.wireModelId } } : {}),
      prefs: { reasoningEffort: (sessionId ? getSessionEffort(sessionId) : null) ?? model.defaultEffort ?? undefined,
        fast: sessionId ? getSessionFastMode(sessionId) : false },
    }) };
  }
  // model-interface routes already pin their wire model; only plain custom routes need restoring
  const configured = provider?.source === 'user' && !route.transformRequestBody
    ? configuredCustomModelId(provider, wireModel) : null;
  const forward = withCopilotModelForwardHeaders(route, routing, ctx) ?? route;
  return configured ? { ...forward, transformRequestBody: rewriteRequestBodyModel(configured) } : forward;
}

function setClaudeProxyGatewayKeyReader(fn: () => string | null): void {
  _readGatewayKey = fn;
}

// cc 是否处于 oauth-spawn(带订阅 OAuth bearer 经过本 proxy)。Claude 订阅会话现由内置 CLI
// 用它自己的登录直连 Anthropic、不经本 proxy(见 claude-native-cli),desktop 不再注入 checker:
// 经 proxy 的 cc 进程一律带网关 key / 占位 key,恒按 gateway-spawn 处理(passthrough)。
// 保留注入口只为兼容单测与其它 host。
let _isOAuthSpawn: () => boolean = () => false;
function setClaudeProxyOAuthSpawnChecker(fn: () => boolean): void {
  _isOAuthSpawn = fn;
}

// per-session 供应商路由 resolver —— 由 host(register.ts)用 maker.listActiveSessions() 把
// x-claude-code-session-id(= cc sdkSessionId)反解成 xdt sessionId 提供。返回 null = 该
// sdkSessionId 当前无对应活跃会话。routingTransform 据此查该会话显式选定的供应商做统一路由;
// 未注入 / 查不到 / 该会话没选供应商 → 回落 spawn-aware 默认路由(与未升级行为字节级一致)。
//
// 查询失败与查无会话不同:异常交由 routingTransform 的统一 catch 返回本地 503。
// 吞掉异常并返回 null 会丢失显式来源归属,把 custom 请求带到默认网关 (#3631)。
let _resolveCcSessionId: ((sdkSessionId: string) => string | null) | null = null;
function setClaudeProxySessionIdResolver(
  fn: (sdkSessionId: string) => string | null,
): void {
  _resolveCcSessionId = fn;
}

/** Best-effort observers must not fail a response; routing uses the throwing resolver directly. */
function observeCcSessionId(sdkSessionId: string): string | null {
  try {
    return _resolveCcSessionId?.(sdkSessionId) ?? null;
  } catch {
    return null;
  }
}

// owner-boundary 探针 —— 由 host 注入 isAppSessionBoundaryPending。pending 期间
// canUseCindyGateway=false,网关 key 读出来是 null;订阅桥仍会经 getGrokAccessToken /
// getChatgptBridgeAuth 读 getActiveAppSession()(commit 前是上一任 owner)。决策、
// localHandler 入口/catch、引擎 dispatch 再校验都读同一条探针,不豁免任何出站。
let _isOwnerBoundaryPending: () => boolean = () => false;
function setClaudeProxyOwnerBoundaryPendingChecker(fn: () => boolean): void {
  _isOwnerBoundaryPending = fn;
}

// owner scope key —— 由 host 注入 activeOwnerScopeKey。pending 布尔值挡不住
// 「切换在 await 里完整开始并结束」:两端 pending 都是 false,但 generation 已经变了。
// 与 pending 合成同一条 ownerBoundDispatchUnsafe;不另造 generation 子系统。
// 未注入时恒返空串,既有 pending-only 单测行为不变。
let _readOwnerScopeKey: () => string = () => '';
function setClaudeProxyOwnerScopeKeyReader(fn: () => string): void {
  _readOwnerScopeKey = fn;
}

const ownerScopeAtRequestStart = new WeakMap<RequestTransformCtx, string | null>();

// 订阅直连的 model 前缀判据(chatgpt/ / xai/)统一走 shared/subscriptionModels 的
// isSubscriptionDirectModel —— 路由(此处把这些前缀路由到 bridge)与 turn-cost 记账 gate
// 必须同源,否则漂移 = 路由当订阅直连、记账当真实计费(计费错算)。

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function refuseExclusiveXaiDefaultGateway(wireModel: string): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          code: 'exclusive_xai_route_required',
          message:
            `model '${wireModel}' requires SuperGrok (xAI) and cannot use the default Anthropic gateway`,
        },
      });
      res.writeHead(400, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(payload);
    },
  };
}

/**
 * Claude 订阅只由 CLI 用自己的登录直连 Anthropic(env-builder nativeCliAuth),从不经本 proxy。
 * 请求走到需要订阅凭证的分支说明子进程 env 不对:本地拒绝,绝不把请求(可能带着 CLI 的
 * 订阅凭证)转发到 Anthropic。
 */
function refuseClaudeSubscriptionViaProxy(): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: 'permission_error',
          code: 'anthropic_subscription_cli_only',
          message: 'The Claude subscription is only used by Claude Code with its own login.',
        },
      });
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(payload);
    },
  };
}

/**
 * 供应商分享的受邀者会话只能经分享的那一个供应商、用它提供的模型；其余请求本地拒绝，
 * 不改道到本机用户的其它供应商或默认网关(见 guest-provider-route-store)。
 */
function refuseGuestProviderRoute(status: 401 | 403, code: string, message: string): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const payload = JSON.stringify({
        type: 'error',
        error: { type: status === 401 ? 'authentication_error' : 'permission_error', code, message },
      });
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(payload);
    },
  };
}

function refuseGuestForeignRoute(wireModel: string): RoutingDecision {
  return refuseGuestProviderRoute(
    403,
    'shared_provider_only',
    `model '${wireModel}' is not available from the provider shared with you`,
  );
}

/**
 * 受邀者 Pi 会话的请求只能落在分享的供应商上(令牌只为它签发；这里再按登记复核一次)。
 * Cindy 网关(xd)以「无供应商 / xd」两种写法出现。
 */
function piRequestStaysOnGuestProvider(
  guest: GuestProviderRoute,
  headerProviderId: string | null,
  registeredProviderId: string | null,
): boolean {
  const normalize = (id: string | null) => (id === null || id === 'xd' ? 'xd' : id);
  return normalize(headerProviderId) === guest.providerId && normalize(registeredProviderId) === guest.providerId;
}

function refuseAmbiguousImplicitProviderRoute(wireModel: string): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: 'provider_route_ambiguous',
          code: 'provider_route_ambiguous',
          message:
            `model '${wireModel}' matches multiple connected Providers; retry after the session Provider is bound`,
        },
      });
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '1',
      });
      res.end(payload);
    },
  };
}

function bridgedSubscriptionModel(wireModel: string): string {
  if (wireModel.startsWith(XAI_MODEL_PREFIX) || !isExclusiveXaiModelId(wireModel)) {
    return wireModel;
  }
  return `${XAI_MODEL_PREFIX}${wireModel.replace(/\[1m\]$/i, '')}`;
}

/** 供应商分享受邀者的请求：Claude Code 带路由令牌头，Pi 按会话 id 找到受邀者登记。 */
function isGuestProviderShareRequest(ctx: RequestTransformCtx): boolean {
  if (headerValue(ctx.headers, GUEST_ROUTE_HEADER) !== null) return true;
  const piSessionId = headerValue(ctx.headers, 'x-cindy-pi-session-id');
  return piSessionId !== null && guestProviderRouteForSession(piSessionId) !== null;
}

/** 大小写不敏感取 header 值;缺失或空串 → null。 */
function headerValue(headers: Readonly<Record<string, string>>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

/**
 * Pi chooses the payload API; the proxy only borrows Gateway's matching authenticated front door.
 * Messages uses the Claude route, while Responses, Chat Completions, and native Gemini use the
 * Codex/OpenAI route. The original URL and body remain untouched so Gateway performs no client-side
 * protocol coercion.
 */
function piGatewayRequestAgent(
  requestUrl: string,
): 'claude-code' | 'codex' {
  try {
    const pathname = new URL(requestUrl, 'http://127.0.0.1').pathname.replace(/\/+$/, '');
    return pathname.endsWith('/messages') ? 'claude-code' : 'codex';
  } catch {
    return 'codex';
  }
}

function sanitizePiGatewayDecision(
  decision: RoutingDecision | null,
  requestUrl: string,
): RoutingDecision | null {
  let pathname: string;
  try {
    pathname = new URL(requestUrl, 'http://127.0.0.1').pathname;
  } catch {
    return decision;
  }
  if (!pathname.includes('/v1beta/')) return decision;
  // Pi must populate Google's SDK header to satisfy its local model schema, but for Cindy Gateway
  // that value is only a process placeholder (or the Gateway bearer key), never a Google API key.
  // Strip it even when auth routing produced no override (for example during a transient key read
  // failure), so the default upstream can never receive the stale client-side credential.
  return {
    ...(decision ?? {}),
    headerDelete: [
      ...new Set([
        ...(decision?.headerDelete ?? []),
        'x-goog-api-key',
        ...(!decision
          ? [
              'x-cindy-pi-session-id',
              'x-cindy-pi-session-token',
              'x-cindy-pi-provider-id',
            ]
          : []),
      ]),
    ],
  };
}

function isOwnerBoundaryPending(): boolean {
  try {
    return _isOwnerBoundaryPending();
  } catch {
    // 探针自己抛 = 凭证/归属无法安全确定,按 pending fail-closed。
    return true;
  }
}

function readOwnerScopeKey(): string | null {
  try {
    return _readOwnerScopeKey();
  } catch {
    return null;
  }
}

/** 第一次写入为准:引擎在 collectRequestBody 前就盖章,body 期间切账号不得改基线。 */
function stampOwnerScope(ctx: RequestTransformCtx): string | null {
  const existing = ownerScopeAtRequestStart.get(ctx);
  if (existing !== undefined) return existing;
  const key = readOwnerScopeKey();
  ownerScopeAtRequestStart.set(ctx, key);
  return key;
}

/** pending,或这条请求开始后 owner generation 已经变了。 */
function ownerBoundDispatchUnsafe(ctx?: RequestTransformCtx): boolean {
  if (isOwnerBoundaryPending()) return true;
  const start = ctx ? stampOwnerScope(ctx) : readOwnerScopeKey();
  if (start === null) return true;
  const now = readOwnerScopeKey();
  return now === null || now !== start;
}

function retryableLocalRoute(code: string, message: string): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: code,
          code,
          message,
        },
      });
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '1',
      });
      res.end(payload);
    },
  };
}

function ownerBoundaryPendingRoute(): RoutingDecision {
  return retryableLocalRoute(
    'owner_boundary_pending',
    OWNER_BOUNDARY_PENDING_ERROR,
  );
}

/** localHandler 入口 + catch 再看一眼:挡 finalize 之后、真正发凭证之前的 await。 */
function withOwnerBoundaryDispatchGate(
  resolved: RoutingDecision | null,
  ctx: RequestTransformCtx,
): RoutingDecision | null {
  if (ownerBoundDispatchUnsafe(ctx)) return ownerBoundaryPendingRoute();
  const inner = resolved?.localHandler;
  if (!inner) return resolved;
  return {
    ...resolved,
    localHandler: async (args) => {
      if (ownerBoundDispatchUnsafe(ctx)) {
        await ownerBoundaryPendingRoute().localHandler?.(args);
        return;
      }
      try {
        await inner(args);
      } catch (err) {
        if (!args.res.headersSent && (
          isOwnerBoundaryPendingError(err) || ownerBoundDispatchUnsafe(ctx)
        )) {
          await ownerBoundaryPendingRoute().localHandler?.(args);
          return;
        }
        throw err;
      }
    },
  };
}

function routingTemporarilyUnavailableRoute(): RoutingDecision {
  return retryableLocalRoute(
    'routing_temporarily_unavailable',
    'Claude proxy routing is temporarily unavailable; retry shortly.',
  );
}

function carriesProviderAuthPlaceholder(headers: Readonly<Record<string, string>>): boolean {
  return headerValue(headers, 'x-api-key') === CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY;
}

/** null / 只删头 / 空决策 = 仍打默认 LiteLLM。订阅桥、换 key、换上游都不是这条。 */
function isDefaultUpstreamPassthrough(decision: RoutingDecision | null): boolean {
  if (!decision) return true;
  if (decision.localHandler) return false;
  if (decision.upstreamOverride) return false;
  if (decision.headerOverride && Object.keys(decision.headerOverride).length > 0) return false;
  return true;
}

function refuseUnsafePlaceholderPassthrough(
  decision: RoutingDecision | null,
  ctx: RequestTransformCtx,
): RoutingDecision | null {
  if (!isDefaultUpstreamPassthrough(decision)) return decision;
  if (!carriesProviderAuthPlaceholder(ctx.headers)) return decision;
  if (!ownerBoundDispatchUnsafe(ctx)) return decision;
  log.warn('owner boundary pending with provider-oauth placeholder; refusing default upstream');
  return ownerBoundaryPendingRoute();
}

function routingTransformThrew(err: unknown, ctx: RequestTransformCtx): RoutingDecision {
  log.warn('routingTransform threw; refusing default upstream', {
    err: err instanceof Error ? err.message : String(err),
  });
  return ownerBoundDispatchUnsafe(ctx) ? ownerBoundaryPendingRoute() : routingTemporarilyUnavailableRoute();
}

function unavailablePiProviderRoute(providerId: string): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: 'routing_error',
          code: 'pi_provider_unavailable',
          message: `PI provider route is unavailable: ${providerId}`,
        },
      });
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(payload);
    },
  };
}

/**
 * per-request 路由 transform。两段:
 *   ① 会话显式选了供应商 → 据 catalog 统一路由(per-session,取代全局开关推断)。
 *   ② 未显式选 → 据**请求实际携带的凭证**判定 spawn 形态:
 *      - 带 x-api-key(= gateway-spawn,cc 自带网关 key)→ passthrough,字节级不变。
 *      - 不带 x-api-key(= oauth-spawn,cc 带订阅 OAuth bearer)→ 默认全量换网关 key
 *        (覆盖 bearer + 删 anthropic-beta,防订阅 token 泄漏到网关);要走订阅须 per-session 选 Anthropic。
 *   **为什么看请求头而非连接态 live 读**:cc 进程的凭证在 spawn 时冻结,而 OAuth 连接态
 *   可能在会话中途变化(用户在供应商页连/断);live 读(还会每请求 shell-out 读 keychain,慢且与并发的
 *   keychain 写竞争)会与 cc 实际持有的凭证发散,导致 OAuth bearer 被误判 passthrough 泄漏到网关 → 401。
 *   请求头反映的就是 cc 此刻真正握着的凭证,稳健且零 syscall(规则 10 热路径)。
 *
 * ② 段的每个决策点旁路记录 sessionId → 生效计费路由(claude-session-route-registry),
 * 供 renderer 的用量 chip 按**会话实际流量**显示计费形态 —— 同样因为 spawn 凭证冻结,
 * chip 用全局活性状态重算会与 child 真实路由发散。export 仅供单测。
 */
function createModelRoutingTransform(): RoutingTransform {
  const fastIdentities = new WeakMap<Readonly<Record<string, string>>, { sessionId?: string | null; providerId?: string | null }>();
  const runtimePluginIdentities = new WeakMap<Readonly<Record<string, string>>, { sessionId: string; providerId?: string | null }>();
  // guest：供应商分享受邀者的 Claude Code 请求(带路由令牌，已核对模型)，按其会话显式来源路由，
  // 不走隐式推断与默认网关(分享的就是网关时除外)。缺省 = 本机用户自己的请求，路由不变。
  const route = async (
    body: unknown,
    ctx: RequestTransformCtx,
    guest?: GuestProviderRoute,
  ): Promise<RoutingDecision | null> => {
    const claimedPiSessionId = headerValue(ctx.headers, 'x-cindy-pi-session-id');
    const claimedPiSessionToken = headerValue(ctx.headers, 'x-cindy-pi-session-token');
    if (
      claimedPiSessionId
      && !authenticatePiProxySession(
        claimedPiSessionId,
        claimedPiSessionToken,
      )
    ) {
      // Loopback is not an authentication boundary: another local process can
      // forge a business session id. Reject before provider routing so it can
      // never borrow that session's OAuth token or gateway key.
      return {
        localHandler: async ({ res }) => {
          const payload = JSON.stringify({
            type: 'error',
            error: {
              type: 'authentication_error',
              code: 'invalid_pi_session_token',
              message: 'Invalid or expired Pi proxy session token.',
            },
          });
          res.writeHead(401, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(payload);
        },
      };
    }
    const piSessionId = claimedPiSessionId;
    const piProviderId = piSessionId
      ? headerValue(ctx.headers, 'x-cindy-pi-provider-id')
      : null;
    const registeredPiProviderId = piSessionId
      ? getPiProxySessionProvider(piSessionId, claimedPiSessionToken)
      : null;
    const subagentRoute = piSessionId
      ? isPiProxySubagentRoute(piSessionId, claimedPiSessionToken)
      : false;
    const selectedPiProviderId = piSessionId ? getSessionProvider(piSessionId) : null;
    const piGuest = piSessionId ? guestProviderRouteForSession(piSessionId) : null;
    const poolRoute = readPoolExecutionRoute(piSessionId);
    const hostedAccess = piSessionId ? getPiProxyHostedModelAccess(piSessionId, claimedPiSessionToken) : undefined;
    if (hostedAccess && !hostedAccess.isCurrent())
      return refuseGuestProviderRoute(403, 'remote_model_not_allowed', 'This model is not available for this remote task.');
    const piSignal = piSessionId
      ? getPiProxySessionSignal(piSessionId, claimedPiSessionToken) : null;
    const childProviderId = piProviderId ?? 'xd';
    const authorizeHostedChild = subagentRoute && !piGuest && piSignal && piSessionId && hostedAccess ? (model: string) =>
      !piSignal.aborted && hostedPiChildOffersModel(piSessionId, childProviderId, model, hostedAccess.allowsModel) : undefined;
    // Native HTTP and pooled Key forwarding both use the grant captured when
    // this root token was minted, not whichever grant is now bound to the task.
    const authorizeHostedRoot = !subagentRoute && piSignal && piSessionId && piProviderId && hostedAccess ? (model: string) =>
      hostedAccess.isCurrent() && hostedProviderOffersModel(piSessionId, piProviderId, 'pi', model)
      && hostedAccess.isCurrent() && !piSignal.aborted : undefined;
    // The header must still match its own token. Only the live, owner-issued
    // pool reservation may route that token through a different connection.
    const pooledPiRoute = !subagentRoute && poolRoute?.logicalModel && selectedPiProviderId !== null
      && piProviderId && piProviderId !== selectedPiProviderId
      && poolAuthorizationProvider(piSessionId, piProviderId) === selectedPiProviderId;
    if (
      piSessionId
      && (
        piProviderId !== registeredPiProviderId
        || (!subagentRoute && (
          piProviderId !== null
          && selectedPiProviderId !== null
          && piProviderId !== selectedPiProviderId
          && !pooledPiRoute
        ))
        || (!subagentRoute && (
          (isOpenAiSubscriptionProviderId(selectedPiProviderId) || isXaiSubscriptionProviderId(selectedPiProviderId))
          && piProviderId !== selectedPiProviderId
          && !pooledPiRoute
        ))
      )
    ) {
      // A valid loopback token authorizes only its registered provider. Root
      // tokens remain additionally pinned to the persisted session choice;
      // subagent-route tokens are separately generated for one frozen child
      // provider and therefore may cross that parent-session choice.
      return {
        localHandler: async ({ res }) => {
          const payload = JSON.stringify({
            type: 'error',
            error: {
              type: 'authorization_error',
              code: 'pi_provider_mismatch',
              message: piGuest ? SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE
                : 'PI proxy provider does not match the session provider.',
            },
          });
          res.writeHead(403, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(payload);
        },
      };
    }
    // 供应商分享受邀者的 Pi 会话：令牌只为分享的供应商签发，这里按登记再复核一次(含子代理令牌)。
    if (piGuest && ((subagentRoute && poolRoute && poolRoute.connectionId !== poolRoute.providerId)
      || (!(pooledPiRoute && piGuest.providerId === selectedPiProviderId)
        && !piRequestStaysOnGuestProvider(piGuest, piProviderId, registeredPiProviderId)))) {
      return refuseGuestProviderRoute(403, 'shared_provider_only', SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE);
    }
    // An async route lookup must finish before the final live model-grant
    // check, and the original provider in the session store must not win routing.
    const pooledPiModel = pooledPiRoute && isPlainObject(body) && typeof body.model === 'string' ? body.model : undefined;
    const pooledPiDecision = pooledPiRoute && piProviderId && pooledPiModel
      ? await resolveProviderRouteDecision(piProviderId, 'pi', _readGatewayKey(), pooledPiModel, piSessionId ?? undefined).catch(() => null)
      : null;
    // Pi's native ChatGPT transport sends zstd JSON. The generic proxy keeps
    // those bytes opaque; the native handler decodes and checks the live grant
    // before forwarding. An unparsed compressed body is not a missing model.
    const nativeCompressedPiRequest = piSessionId && piProviderId
      && isOpenAiSubscriptionProviderId(piProviderId)
      && ctx.headers['content-encoding']?.toLowerCase() === 'zstd'
      && !isPlainObject(body);
    let childRequestModels: string[] = [];
    if ((piGuest || authorizeHostedChild || hasHostedSessionModelAccess(piSessionId)) && !nativeCompressedPiRequest) {
      const providerId = piGuest?.providerId ?? (authorizeHostedChild ? childProviderId : piProviderId ?? selectedPiProviderId);
      // Check the live member grant before native handlers and all other Pi routing branches.
      // Google's native API puts the authoritative model in the URL instead of body.model.
      const requestModels: string[] = [];
      if (isPlainObject(body)) {
        if (typeof body.model === 'string' && body.model) requestModels.push(body.model);
        // Subscription forwarders use body.model and rebuild their own URL; a forged Google
        // path cannot stand in for a missing/opaque subscription request body.
        if (!isOpenAiSubscriptionProviderId(providerId) && !isXaiSubscriptionProviderId(providerId)) {
          const pathname = new URL(ctx.url, 'http://127.0.0.1').pathname;
          const pathModel = /\/models\/(.+):(?:streamGenerateContent|generateContent|countTokens)$/.exec(pathname);
          if (pathModel) requestModels.push(decodeURIComponent(pathModel[1]));
        }
      }
      let deniedModel: string | undefined;
      for (const model of requestModels) {
        const allowed = piGuest
          ? await guestProviderOffersModel(piGuest.providerId, 'pi', model, piGuest.sessionId)
          : authorizeHostedChild ? authorizeHostedChild(model) : hostedProviderOffersModel(piSessionId, providerId, 'pi', model);
        if (!allowed) { deniedModel = model; break; }
      }
      if (requestModels.length === 0 || deniedModel !== undefined) {
        const denial = piGuest && deniedModel ? guestProviderModelDenial(piGuest.sessionId, deniedModel, 'pi') : null;
        if (denial) return refuseGuestProviderRoute(403, denial.code, denial.message);
        return piGuest ? refuseGuestForeignRoute(deniedModel ?? '')
          : refuseGuestProviderRoute(403, 'remote_model_not_allowed', 'This model is not available for this remote task.');
      }
      if (authorizeHostedChild) childRequestModels = requestModels;
    }
    if (pooledPiRoute && piSessionId && piProviderId) {
      const decision = pooledPiDecision?.decision;
      if (!decision || !pooledPiModel) return unavailablePiProviderRoute(piProviderId);
      const poolIsCurrent = () => piSignal !== null && !piSignal.aborted
        && getPiProxySessionProvider(piSessionId, claimedPiSessionToken) === piProviderId
        && readPoolExecutionRoute(piSessionId) === poolRoute
        && poolAuthorizationProvider(piSessionId, piProviderId, pooledPiModel) === selectedPiProviderId
        && (authorizeHostedRoot?.(pooledPiModel) ?? !hasHostedSessionModelAccess(piSessionId));
      if (!poolIsCurrent()) return unavailablePiProviderRoute(piProviderId);
      return {
        ...decision,
        dispatchGenerationValid: () => poolIsCurrent() && decision.dispatchGenerationValid?.() !== false,
      };
    }
    if (piSessionId && piProviderId && (isOpenAiSubscriptionProviderId(piProviderId) || isXaiSubscriptionProviderId(piProviderId))) {
      return {
        // PI has already built the provider-native request. The local handler
        // authenticates and forwards it; the xAI forwarder also restores its
        // provider server tools, but no Claude protocol bridge runs.
        localHandler: getPiNativeSubscriptionHandler(piProviderId, piSessionId, undefined,
          getPiProxySubscriptionAccount(piSessionId, claimedPiSessionToken), authorizeHostedChild ?? authorizeHostedRoot),
      };
    }
    const isPiGatewayRequest = Boolean(
      piSessionId &&
        (subagentRoute
          ? piProviderId === null || piProviderId === 'xd'
          : piProviderId === 'xd' ||
            (piProviderId === null &&
              (selectedPiProviderId === null || selectedPiProviderId === 'xd'))),
    );
    const requestAgent = piSessionId
      ? isPiGatewayRequest
        ? piGatewayRequestAgent(ctx.url)
        : 'pi'
      : 'claude-code';
    // 后台活动检测(claude-session-background-activity):凡带 cc 会话标头的请求
    // 都记一笔活动时刻。routingTransform 会处理无 body 控制面请求与 JSON 请求；
    // 非 JSON 的 POST/PUT/PATCH 不经过这里,由响应侧 observer 兜底观察活动。
    // 开销 = 一次 header 读 + 一次活跃会话表反解 + Map.set,非 per-token 路径。
    // count_tokens 上下文用量探测不算活动(#8671):/context 卡片触发的计量请求
    // 不生成 token,计入会把查用量误点亮成「后台子任务运行中」;判据与响应侧
    // observer 用同一处导出,两边必须一致。
    const sdkSessionId = ctx.headers['x-claude-code-session-id'];
    const ccSessionId = sdkSessionId && _resolveCcSessionId
      ? _resolveCcSessionId(sdkSessionId)
      : null;
    // 受邀者的托管会话不在活跃会话表里：会话由路由令牌的登记给出。
    const sessionId = piSessionId ?? (guest ? guest.sessionId : ccSessionId);
    if (sdkSessionId && !isClaudeContextUsageProbeUrl(ctx.url)) {
      recordClaudeApiActivity(
        sdkSessionId,
        ccSessionId,
      );
    }
    if (ccSessionId) noteClaudeSessionRequest(ccSessionId, ctx.reqId);
    if (!isPlainObject(body)) return null;
    const wireModel = typeof body.model === 'string' ? body.model : '';
    const pendingRoute = sessionId
      ? resolvePendingSessionRouteDecision(sessionId, wireModel || undefined)
      : null;
    if (pendingRoute) return pendingRoute;

    const selectedProviderId = sessionId ? getSessionProvider(sessionId) : null;
    fastIdentities.set(ctx.headers, { sessionId, providerId: piSessionId ? piProviderId : selectedProviderId });
    if (!piSessionId && !guest && ccSessionId && !hasHostedSessionModelAccess(ccSessionId)) {
      runtimePluginIdentities.set(ctx.headers, { sessionId: ccSessionId, providerId: selectedProviderId });
    }
    // CC may resolve a different provider for this request (subscriptions and
    // implicit child routes). Check the grant where the actual route is known.
    const authorizeClaudeRoute = (providerId: string | null | undefined, model = wireModel): RoutingDecision | null =>
      !piSessionId && !hostedProviderOffersModel(sessionId, providerId, 'claude-code', model)
        ? refuseGuestProviderRoute(403, 'remote_model_not_allowed', 'This model is not available for this remote task.')
        : null;
    if (guest && selectedProviderId !== guest.providerId) {
      return refuseGuestProviderRoute(403, 'shared_provider_only', SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE);
    }
    const applyExclusiveReroute = shouldApplyExclusiveProviderReroute(
      selectedProviderId,
      getActiveCatalog().providers,
    );
    const explicitCustomProvider =
      !!selectedProviderId
      && selectedProviderId !== 'xai'
      && !applyExclusiveReroute;

    // ⓪ 订阅直连翻译:model 带 `chatgpt/` / `xai/` 前缀 → 交给本地 responses handler
    //    (localHandler 插槽,进程内直调,不多一跳;它把 Anthropic Messages ↔ OpenAI Responses
    //    双向翻译,用对应订阅 OAuth 直打 codex / api.x.ai)。
    //    per-request(看 body.model,不看 session)—— 这样 Claude 主会话的 sub-agent 只要在
    //    frontmatter/Task 里指定订阅前缀模型,请求就自动走订阅额度,主会话模型不受影响。
    //    放在最前:优先级高于 per-session 供应商与 spawn 默认路由。
    //    ⚠ 本分支是订阅直连的**唯一注册点**:整块摘掉 = 订阅前缀请求 passthrough 到默认上游
    //    (预期 400/502,fail-open),不需要 revert 其它代码。
    // 非自定义、非 xAI 来源上的裸 Grok 不能偷走 SuperGrok 额度。
    if (
      !piSessionId
      && isExclusiveXaiModelId(wireModel)
      && !wireModel.startsWith(XAI_MODEL_PREFIX)
      && selectedProviderId
      && applyExclusiveReroute
    ) {
      return refuseExclusiveXaiDefaultGateway(wireModel);
    }
    // 显式自定义供应商 + 裸 grok id 必须走 ① 的用户上游,不能仅凭模型名劫持到 SuperGrok。
    // `xai/` / `chatgpt/` 前缀仍是订阅户口,按 per-request 进 bridge。
    if (
      !piSessionId
      && isSubscriptionDirectRoute(wireModel)
      && !(explicitCustomProvider && !isXaiSubscriptionProviderId(selectedProviderId) && isExclusiveXaiModelId(wireModel) && !wireModel.startsWith(XAI_MODEL_PREFIX))
    ) {
      // 受邀者只能走分享给它的那份订阅，不能凭模型前缀用到本机用户的其它订阅。
      if (guest && !isOpenAiSubscriptionProviderId(selectedProviderId) && !isXaiSubscriptionProviderId(selectedProviderId)) {
        return refuseGuestProviderRoute(403, 'shared_provider_only', SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE);
      }
      const bridgeProviderId = isExclusiveXaiModelId(wireModel)
        ? (isXaiSubscriptionProviderId(selectedProviderId) ? selectedProviderId : 'xai')
        : (isOpenAiSubscriptionProviderId(selectedProviderId) ? selectedProviderId : 'openai');
      fastIdentities.set(ctx.headers, { sessionId, providerId: bridgeProviderId });
      const denied = authorizeClaudeRoute(bridgeProviderId, bridgedSubscriptionModel(wireModel));
      if (denied) return denied;
      const bridgeHandler = getResponsesBridgeHandler((isOpenAiSubscriptionProviderId(selectedProviderId) || isXaiSubscriptionProviderId(selectedProviderId)) ? selectedProviderId! : undefined,
        bridgeProviderId === 'openai' ? getSessionSubscriptionAccount(sessionId) : undefined);
      if (!bridgeHandler) {
        if (isExclusiveXaiModelId(wireModel)) {
          log.warn('exclusive xAI model but responses handler unavailable; refusing default gateway', {
            wireModel,
          });
          return refuseExclusiveXaiDefaultGateway(wireModel);
        }
        if (guest) return refuseGuestForeignRoute(wireModel);
        if (hasHostedSessionModelAccess(sessionId)) return retryableLocalRoute('provider_route_unavailable', 'The selected provider route is unavailable; check its configuration and retry.');
        log.warn('订阅前缀模型但 responses handler 不可用,passthrough(该请求预期会 400)', { wireModel });
        return null;
      }
      // 会话态(思维深度 / Fast)在决策点解析后**闭包**进 handler —— CC 不会把 bridge 模型的
      // effort / fast 放进请求体,而引擎保持零会话概念,不走任何伪 header。
      const effort = sessionId ? getSessionEffort(sessionId) : null;
      const fast = sessionId ? getSessionFastMode(sessionId) : false;
      const bridgedModel = bridgedSubscriptionModel(wireModel);
      return {
        localHandler: (args) => {
          if (bridgedModel !== wireModel && isPlainObject(args.parsedBody)) {
            args.parsedBody.model = bridgedModel;
          }
          return bridgeHandler.handle({
            ...args,
            prefs: {
              reasoningEffort: effort ?? undefined,
              // The bridge reads this after awaiting authentication. Keep the
              // request's preference, but recheck the live host restriction.
              get fast() { return fast && subscriptionRequestAllowsFast(sessionId, bridgeProviderId); },
            },
          });
        },
      };
    }

    const gatewayKey = _readGatewayKey();

    if (subagentRoute && isPiGatewayRequest) {
      // A `cindy` child route is provider-null by design. Route it by the request API instead of
      // accidentally inheriting the parent session provider.
      return sanitizePiGatewayDecision(
        gatewayDefaultRouteDecision(requestAgent, gatewayKey) ?? unavailablePiProviderRoute('xd'),
        ctx.url,
      );
    }

    if (piProviderId && piProviderId !== 'xd' && (subagentRoute || !selectedPiProviderId)) {
      // A provider-pinned child token is both the authorization boundary and
      // the route source. Re-reading the parent session provider here would
      // authenticate Anthropic but still route through an OpenAI/XD parent,
      // eventually falling into the proxy's default upstream.
      //
      // Root tokens take the same pin whenever the session store holds no
      // explicit source: a model-only `set_model` (runtimeSetModel only writes
      // the store when `providerId !== undefined`) and a legacy session whose
      // `sessions.provider_id` is empty both leave it null while PI already
      // runs on the resolved subscription provider. ② 段默认路由会把这种请求
      // 拿网关 key 打到网关(用户以为在用 Claude 订阅,实际计费在网关),无网关
      // key 时更会把 `sk-ant-oat` 占位 token 直发 api.anthropic.com。这里的
      // piProviderId 已过 registered 匹配门,就是授权边界也是路由来源;openai /
      // xai 在上方已按同一判据早返回,'xd' 留给网关分支(记账 + sanitize)。
      return resolveProviderRouteDecision(piProviderId, 'pi', gatewayKey, authorizeHostedChild ? wireModel : undefined)
        .then((resolved) => {
          if (authorizeHostedChild && !childRequestModels.every(authorizeHostedChild))
            return refuseGuestProviderRoute(403, 'remote_model_not_allowed', 'This model is not available for this remote task.');
          return withCopilotModelForwardHeaders(resolved?.decision ?? null, wireModel ? resolved?.routing : undefined, ctx) ?? unavailablePiProviderRoute(piProviderId);
        })
        .catch(() => unavailablePiProviderRoute(piProviderId));
    }

    // ① 该会话显式选了供应商 → 据 catalog 统一路由。
    //    x-claude-code-session-id = cc sdkSessionId,经注入的 resolver 反解成 xdt sessionId。
    if (sessionId) {
      if (requestAgent === 'claude-code' && selectedProviderId && isClaudeSubscriptionProviderId(selectedProviderId)) {
        return refuseClaudeSubscriptionViaProxy();
      }
      // wireModel 传给 scope 门:cc 内部辅助调用(权限 auto 分类器等 claude-* 小模型请求)
      // 不在订阅直连供应商(xai / openai-cc)声明的 modelPrefixes 范围内 → 返回 null,
      // 落到下方 ② 段 spawn 默认路由,分类器照常走网关/直连(issue #886)。
      const routeModel = requestAgent === 'claude-code'
        ? routeLookupModelId(getActiveCatalog().providers.find(p => p.id === selectedProviderId), wireModel)
        : wireModel;
      const perSession = resolveSessionRouteDecision(sessionId, requestAgent, gatewayKey, routeModel);
      const recordSelectedRoute = (route: RoutingDecision | null): RoutingDecision | null => {
        if (route) {
          const denied = authorizeClaudeRoute(selectedProviderId);
          if (denied) return denied;
        }
        // A missing descriptor is not permission to use the default upstream.
        // Keep builtin subscription scope fallbacks, but pin explicit custom
        // requests even while their catalog/runtime is temporarily unavailable.
        if (!route && ((requestAgent === 'claude-code' && explicitCustomProvider) || (requestAgent === 'pi' && piProviderId && piProviderId !== 'xd'))) {
          return retryableLocalRoute(
            'provider_route_unavailable',
            'The selected provider route is unavailable; check its configuration and retry.',
          );
        }
        if (
          requestAgent === 'claude-code'
          && route
          && (selectedProviderId === 'xd' || selectedProviderId === 'anthropic')
        ) {
          recordClaudeRequestRoute(
            ctx.reqId,
            sessionId,
            selectedProviderId === 'xd' ? 'gateway' : 'subscription',
          );
        }
        if (route && requestAgent === 'claude-code' && explicitCustomProvider && selectedProviderId) {
          return attachClaudeProviderBridge(route, selectedProviderId, wireModel, ctx, sessionId);
        }
        if (requestAgent === 'pi' && wireModel) {
          const routing = getSessionRoutingDescriptor(sessionId, 'pi', wireModel);
          route = withCopilotModelForwardHeaders(route, routing, ctx);
        }
        return isPiGatewayRequest ? sanitizePiGatewayDecision(route, ctx.url) : route;
      };
      if (perSession instanceof Promise) return perSession.then(recordSelectedRoute);
      if (perSession || (requestAgent === 'claude-code' && explicitCustomProvider) || (requestAgent === 'pi' && piProviderId && piProviderId !== 'xd')) {
        return recordSelectedRoute(perSession);
      }
      if (isPiGatewayRequest && selectedProviderId === 'xd') {
        return sanitizePiGatewayDecision(null, ctx.url);
      }
    }

    // 受邀者请求不按模型推断来源：分享的就是网关(默认上游)时走 ② 默认路由，否则本地拒绝。
    if (guest) return guest.providerId === 'xd' ? decideDefaultRoute() : refuseGuestForeignRoute(wireModel);

    // ①.5 隐式来源(sessionId 未反解出/未绑定供应商,或 ① 段 scope 门放行下来):按模型
    //     推断路由,必须先于 ② 默认网关 —— 裸 catalog id(如用户智谱来源的 glm-5.3)不是
    //     网关注册的命名空间 id(z-ai/glm-5.3),直接落默认网关会被 LiteLLM 模型校验层拒:
    //       400 'anthropic_messages: Invalid model name passed in model=glm-5.3 ...'
    //     会话启动/切模的首批请求若抢在 session↔provider 绑定之前到达即触发,表现为
    //     偶发 API Error 400、重试后恢复。与 codex-proxy-host ①.5 段同语义:
    //       - anthropic-messages wire 来源(智谱/自定义 Anthropic 兼容上游)透明转发;
    //       - 唯一 provider-oauth 来源(xai/grok-*)注入对应供应商 OAuth。
    //     刻意排除:显式自定义供应商会话(① 段已裁决,镜像 codex 的 !explicitProviderId
    //     闸门)、anthropic wire 模型(claude-* 辅助调用保持 #886 的默认路径语义)、xd
    //     来源(网关即默认上游,② 段处理且带计费路由记账,这里接管会漏记)、PI 会话
    //     (PI 有自己的 per-model 路由解析 resolvePiModelRoute,不受隐式推断接管)。
    //     解析复用
    //     resolveImplicitLocalBridgeRouteResolution —— 与模型选择器共用连接态(providerViewsReader),
    //     目录无 bridge 候选的模型同步短路,热路径零额外开销。
    const implicitRouteEligible =
      !piSessionId
      && !explicitCustomProvider
      && wireModel
      && !isAnthropicWireModel(wireModel, anthropicCatalogModelIds(getActiveCatalog()));
    if (implicitRouteEligible) {
      return resolveImplicitLocalBridgeRouteResolution(wireModel, 'claude-code').then((resolution) => {
        if (resolution.kind === 'ambiguous') {
          return refuseAmbiguousImplicitProviderRoute(wireModel);
        }
        const bridgeRoute = resolution.kind === 'route' ? resolution.route : null;
        // wire 缺省推断与 provider-route 的 implicitBridgeWire 同口径:claude-code 的
        // 用户 Anthropic 兼容上游在目录里省略 wireProtocol(buildUserProvider 约定)。
        const bridgeWire = bridgeRoute?.routing.wireProtocol ?? 'anthropic-messages';
        if (bridgeRoute && bridgeRoute.providerId !== 'xd' && ['anthropic-messages', 'openai-chat', 'openai-responses', 'google-generative-ai'].includes(bridgeWire)) {
          const denied = authorizeClaudeRoute(bridgeRoute.providerId);
          if (denied) return denied;
          const bridged = buildRouteDecision(
            bridgeRoute.routing,
            gatewayKey,
            'claude-code',
            bridgeRoute.apiKey,
            bridgeRoute.oauthToken,
          );
          const withRequestPath =
            bridged && bridgeRoute.routing.requestPath
              ? { ...bridged, pathOverride: bridgeRoute.routing.requestPath }
              : bridged;
          if (withRequestPath) {
            fastIdentities.set(ctx.headers, { sessionId, providerId: bridgeRoute.providerId });
            return attachClaudeProviderBridge(withRequestPath, bridgeRoute.providerId, wireModel, ctx, sessionId ?? undefined);
          }
        }
        const implicitOAuth = resolveImplicitProviderOAuthRouteDecision(
          wireModel,
          'claude-code',
          gatewayKey,
        );
        const authorizeImplicitOAuth = (decision: RoutingDecision | null): RoutingDecision | null =>
          decision ? authorizeClaudeRoute(inferProviderIdForModel(wireModel, 'claude-code')) ?? decision : decideDefaultRoute();
        return implicitOAuth instanceof Promise
          ? implicitOAuth.then(authorizeImplicitOAuth)
          : authorizeImplicitOAuth(implicitOAuth);
      }).catch(() => oauthRefreshFailedDecision());
    }
    return decideDefaultRoute();

    // ② 未显式选供应商 → 据请求凭证判定 spawn 形态(见上方注释)。
    // 函数声明提升:①.5 的回落分支在自身解析落空时复用本段,行为与引入 ①.5 前一致。
    function decideDefaultRoute(): RoutingDecision | null {
      fastIdentities.delete(ctx.headers);
      const denied = authorizeClaudeRoute('xd');
      if (denied) return denied;
      // 计费路由旁路只记「未显式选供应商」的会话(registry 声明的语义,消费方也只在
      // providerId=null 时读)——显式选了供应商但被 scope 门放下来的辅助请求(如 xai 会话
      // 的 claude-* 分类器调用)不该往表里写死记录。
      const recordDefaultRoute =
        requestAgent === 'claude-code'
        && sessionId !== null
        && getSessionProvider(sessionId) == null;
      const recordResolvedDefaultRoute = (route: ClaudeSessionBillingRoute): void => {
        if (!recordDefaultRoute) return;
        recordClaudeSessionRoute(sessionId, route);
        recordClaudeRequestRoute(ctx.reqId, sessionId, route);
      };
      // provider-oauth spawn 的占位 key **不是可用凭证**:scope 门放下来的辅助请求
      // (如 openai / xai 来源 cc 会话里 CLI 自发的 claude-* 权限分类器调用)带着它
      // passthrough 会在网关吃确定性 401 → 误触发 auto→ask 降级(#831)。与 codex
      // ①.5 段 #890 修复同语义:占位 key 按「无可用凭证」处理,走下方换网关 key 的
      // 默认路由;真实 key(gateway-spawn)照旧 passthrough。
      if (isExclusiveXaiModelId(wireModel)) {
        log.warn('exclusive xAI model escaped subscription routing; refusing default gateway', {
          wireModel,
          selectedProviderId,
        });
        return refuseExclusiveXaiDefaultGateway(wireModel);
      }
      const apiKeyHeader = headerValue(ctx.headers, 'x-api-key');
      const hasUsableApiKey =
        apiKeyHeader !== null && apiKeyHeader !== CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY;
      if (hasUsableApiKey) {
        // gateway-spawn:自带网关 key,passthrough。
        if (requestAgent === 'claude-code' && sessionId && selectedProviderId === 'xd') {
          // 显式 XD 会话在 live gateway key 被清除后,仍可能携带 spawn 时冻结的 x-api-key。
          // resolveSessionRouteDecision 会因缺 key 返回 null,但这条 passthrough 仍实际进入 XD Gateway。
          recordClaudeRequestRoute(ctx.reqId, sessionId, 'gateway');
        } else {
          recordResolvedDefaultRoute('gateway');
        }
        return null;
      }
      const decision = gatewayDefaultRouteDecision(requestAgent, gatewayKey);
      if (decision) {
        // oauth-spawn 默认:全量换网关 key(防订阅 token 泄漏到网关)。
        recordResolvedDefaultRoute('gateway');
        return isPiGatewayRequest ? sanitizePiGatewayDecision(decision, ctx.url) : decision;
      }
      if (apiKeyHeader !== null) {
        // 占位 key 且无网关 key:保持改动前行为(passthrough,上游 401)——下方的
        // Anthropic 直连支路是给 oauth-spawn 订阅 token 准备的,占位 key 不适用。
        log.warn('provider-oauth cc spawn 占位 key 且无网关 key; passthrough (预期 401)', { wireModel });
        return null;
      }
      // 没有任何 Cindy 注入的凭证:Anthropic 模型只剩「带着 CLI 自己的订阅凭证直连」一条路,
      // 而订阅会话从不经本 proxy —— 本地拒绝,不中转。判据 = 前缀地板 ∪ 目录 anthropic 模型集合。
      if (isAnthropicWireModel(wireModel, anthropicCatalogModelIds(getActiveCatalog()))) {
        log.warn('claude request without Cindy credentials refused (subscription is CLI-only)', { wireModel });
        return refuseClaudeSubscriptionViaProxy();
      }
      if (wireModel) {
        // 无 key 的非 Anthropic 模型 passthrough 大概率 401 —— 路由归属不明确, 不记录。
        log.warn('claude request without key or gateway key; non-anthropic passthrough (可能 401)', { wireModel });
      }
      return null;
    }
  };
  return (body, ctx) => {
    stampOwnerScope(ctx);
    const hasInternalPiHeader =
      headerValue(ctx.headers, 'x-cindy-pi-session-id') !== null
      || headerValue(ctx.headers, 'x-cindy-pi-session-token') !== null
      || headerValue(ctx.headers, 'x-cindy-pi-provider-id') !== null;
    const stripInternalPiHeaders = (
      resolved: RoutingDecision | null,
    ): RoutingDecision | null => {
      if (!hasInternalPiHeader) return resolved;
      if (resolved?.localHandler) return resolved;
      return {
        ...(resolved ?? {}),
        headerDelete: [
          ...new Set([
            ...(resolved?.headerDelete ?? []),
            'x-cindy-pi-session-id',
            'x-cindy-pi-session-token',
            'x-cindy-pi-provider-id',
          ]),
        ],
      };
    };
    const finalize = (resolved: RoutingDecision | null): RoutingDecision | null | Promise<RoutingDecision | null> => {
      // beginAppSessionBoundary 的 fail-closed:teardown 期间 getActiveAppSession() 仍是
      // 上一任 owner。订阅桥 / PI 原生转发 / oauth headerOverride 都会读那份凭证,不能
      // 因为 localHandler 不是「默认上游透传」就放行。
      //
      // 决策时检查挡不住 finalize 之后的 await(token refresh / request transform /
      // outbound resolver / 透明重试)。localHandler 在这里再包一层入口+catch;转发
      // 路径靠引擎 revalidateBeforeDispatch(请求开始、routing 后、outbound 后、重试前)。
      // pending 与 activeOwnerScopeKey 合成同一条 ownerBoundDispatchUnsafe:
      // 切换在 await 里完整完成时两端 pending 都是 false。
      if (ownerBoundDispatchUnsafe(ctx)) return ownerBoundaryPendingRoute();
      requestSizeProviders.set(ctx.headers, fastIdentities.get(ctx.headers)?.providerId ?? 'xd');
      resolved = withSubscriptionFastRequestPolicy(resolved, fastIdentities.get(ctx.headers) ?? {}, ctx);
      const finish = (decision: RoutingDecision | null) => withOwnerBoundaryDispatchGate(
        refuseUnsafePlaceholderPassthrough(stripGuestRouteHeader(stripInternalPiHeaders(decision)), ctx),
        ctx,
      );
      const runtimePluginIdentity = runtimePluginIdentities.get(ctx.headers);
      const policy = ports.withRuntimeModelRequestPolicy;
      if (!policy || !runtimePluginIdentity) return finish(resolved);
      const adjusted = policy(resolved, {
        sessionId: runtimePluginIdentity.sessionId,
        agentKind: 'cc',
        providerId: runtimePluginIdentity.providerId,
        companionEligible: () => !ownerBoundDispatchUnsafe(ctx)
          && _resolveCcSessionId?.(ctx.headers['x-claude-code-session-id'] ?? '') === runtimePluginIdentity.sessionId
          && !hasHostedSessionModelAccess(runtimePluginIdentity.sessionId),
      }, ctx);
      return adjusted instanceof Promise ? adjusted.then(finish) : finish(adjusted);
    };
    // 供应商分享受邀者的 Claude Code 请求(带路由令牌)：令牌无效、带着 Pi 会话头、或分享的
    // 供应商不提供这个模型时本地拒绝；无 body 的控制面请求只在分享的就是网关(默认上游)时放行。
    // 令牌不随请求发往上游。
    const guestToken = headerValue(ctx.headers, GUEST_ROUTE_HEADER);
    const stripGuestRouteHeader = (resolved: RoutingDecision | null): RoutingDecision | null => {
      if (guestToken === null || resolved?.localHandler) return resolved;
      return {
        ...(resolved ?? {}),
        headerDelete: [...new Set([...(resolved?.headerDelete ?? []), GUEST_ROUTE_HEADER])],
      };
    };
    const routeGuest = async (token: string): ReturnType<typeof route> => {
      const guest = guestProviderRouteForToken(token);
      if (!guest) {
        return refuseGuestProviderRoute(401, 'invalid_guest_route', 'Invalid or expired shared-provider session.');
      }
      if (hasInternalPiHeader) {
        return refuseGuestProviderRoute(403, 'shared_provider_only', SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE);
      }
      if (!isPlainObject(body)) {
        return guest.providerId === 'xd'
          ? route(body, ctx, guest)
          : refuseGuestProviderRoute(403, 'shared_provider_only', SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE);
      }
      const wireModel = typeof body.model === 'string' ? body.model : '';
      if (!await guestProviderOffersModel(guest.providerId, 'claude-code', wireModel, guest.sessionId)) {
        const denial = guestProviderModelDenial(guest.sessionId, wireModel, 'claude-code');
        return denial ? refuseGuestProviderRoute(403, denial.code, denial.message) : refuseGuestForeignRoute(wireModel);
      }
      return route(body, ctx, guest);
    };
    try {
      const decision = guestToken !== null ? routeGuest(guestToken) : route(body, ctx);
      return decision instanceof Promise
        ? decision.then(finalize, (err: unknown) => routingTransformThrew(err, ctx))
        : finalize(decision);
    } catch (err) {
      return routingTransformThrew(err, ctx);
    }
  };
}

/**
 * Best-effort warmup: concurrent callers share one attempt. A failed attempt
 * can be retried by the next explicit ensure, without a background retry loop.
 * Agent launchers use resolveClaudeAgentEndpoint to require a ready handle.
 */
async function ensureAnthropicCompatProxyReady(): Promise<void> {
  if (_stopPromise) await _stopPromise;
  if (_handle) return;
  if (_startPromise) return _startPromise;
  const generation = _disposeGeneration;
  const start = Promise.resolve().then(() => startAnthropicCompatProxy(generation)).finally(() => {
    if (_startPromise === start) _startPromise = null;
  });
  _startPromise = start;
  return start;
}

async function startAnthropicCompatProxy(generation: number): Promise<void> {
  try {
    const handle = await createAnthropicCompatProxy({
      // 函数形态:model-access 凭据同步可能在 proxy 启动(splash)后才把 endpoint
      // 换成下发值;每请求现取才能保证与当前 key 同租户(proxy 内部按值 memoize)。
      upstream: () => claudeUpstreamEndpoint(),
      ...(ports.authorizeInbound ? { authorizeInbound: ports.authorizeInbound } : {}),
      resolveWebSocketUpstream: resolvePiWebSocketUpstream,
      prepareWebSocketRequest: createPiWebSocketRequestPreparer(),
      webSocketTransforms: piWebSocketTransforms,
      oversizedRequestRecovery: createAttachmentRecovery(headers => {
        const piSessionId = headerValue(headers, 'x-cindy-pi-session-id');
        if (piSessionId) {
          return authenticatePiProxySession(piSessionId, headerValue(headers, 'x-cindy-pi-session-token'))
            ? piSessionId : null;
        }
        const sdkSessionId = headerValue(headers, 'x-claude-code-session-id');
        return sdkSessionId ? _resolveCcSessionId?.(sdkSessionId) : null;
      }),
      requestSizeController: createRequestSizeController(headers => {
        const piSessionId = headerValue(headers, 'x-cindy-pi-session-id');
        if (piSessionId) return authenticatePiProxySession(piSessionId, headerValue(headers, 'x-cindy-pi-session-token')) ? piSessionId : null;
        const sdkSessionId = headerValue(headers, 'x-claude-code-session-id');
        return sdkSessionId ? _resolveCcSessionId?.(sdkSessionId) : null;
      }, imagePreprocessor, (headers) => {
        const resolved = requestSizeProviders.get(headers);
        if (resolved) return resolved;
        const pi = headerValue(headers, 'x-cindy-pi-session-id');
        const sdk = headerValue(headers, 'x-claude-code-session-id');
        const session = pi || (sdk ? _resolveCcSessionId?.(sdk) : null);
        return (session ? getSessionProvider(session) : null) ?? 'xd';
      }),
      // 'oauth' 模式按 model 分流(claude-* → api.anthropic.com 走订阅;其余 → gateway 换 key)。
      // 'gateway' 模式恒返 null,字节级行为与扩展前一致。
      routingTransform: createModelRoutingTransform(),
      revalidateBeforeDispatch: (_decision, ctx) =>
        ownerBoundDispatchUnsafe(ctx) ? ownerBoundaryPendingRoute() : null,
      // 只读响应观察器(组合三个,互不感知):
      //   - fast mode 链路核验:tee SSE 抽上游 usage.speed(debug-gated);
      //   - 订阅余量旁路:读 anthropic-ratelimit-unified-* headers(仅订阅直连响应,
      //     同步读 header、零 body 开销),交 usageBroadcaster 落库 + 广播;
      //   - Auto 权限分类器错误检测:确定性 4xx 立即通知 coordinator 降级到 ask;
      //     瞬时 408/429/5xx 按 episode 阈值记账、持续故障才降级(见
      //     claude-auto-permission-fallback.ts);只在错误路径与「该会话有瞬时记账」的
      //     成功路径解析 request body;不 tee/改写响应;缺会话头 / id 反解失败这两类
      //     漏检走限流 warn + 识别记账落到同一份 log(否则自救通道静默失效无线索);
      //   - 自定义供应商上游错误分类广播(status≥400 且会话路由到 user 供应商时才 tee,
      //     成功路径零开销;30s 节流,见 provider-upstream-error-observer)。
      responseObserver: composeResponseObservers(
        createClaudeSubagentUsageResponseObserver(),
        createClaudeFastModeResponseObserver(log),
        createClaudeRateLimitHeadersObserver(),
        createClaudeGatewayErrorObserver(),
        // 后台活动检测:响应流按节流刷新活动时刻(覆盖长 SSE 跨过 turn 结束点仍在吐字的场景)。
        createClaudeSessionActivityResponseObserver(observeCcSessionId),
        createClaudeAutoClassifierFailureObserver(
          observeCcSessionId,
          { logger: log },
        ),
        createProviderUpstreamErrorObserver({
          agent: 'claude-code',
          resolveSessionId: (requestHeaders) => {
            const sdkSessionId = requestHeaders['x-claude-code-session-id'];
            return sdkSessionId ? observeCcSessionId(sdkSessionId) : null;
          },
          resolveUserProviderId: (requestHeaders) => {
            const sdkSessionId = requestHeaders['x-claude-code-session-id'];
            const sessionId = sdkSessionId ? observeCcSessionId(sdkSessionId) : null;
            return sessionId ? getUserProviderIdForSession(sessionId) : null;
          },
          resolveUserProviderName: (providerId) =>
            getActiveCatalog().providers.find((provider) => provider.id === providerId)?.name ?? null,
        }),
        createProviderUpstreamErrorObserver({
          agent: 'pi',
          healthOnly: true,
          resolveUserSessionId: headers => {
            const sessionId = headerValue(headers, 'x-cindy-pi-session-id');
            const token = headerValue(headers, 'x-cindy-pi-session-token');
            return sessionId && authenticatePiProxySession(sessionId, token)
              && !isPiProxySubagentRoute(sessionId, token) ? sessionId : null;
          },
          // Only accept a provider pinned by the same authenticated Pi runtime.
          resolveUserProviderId: (headers) => {
            const sessionId = headerValue(headers, 'x-cindy-pi-session-id');
            const token = headerValue(headers, 'x-cindy-pi-session-token');
            const providerId = sessionId ? getPiProxySessionProvider(sessionId, token) : null;
            return sessionId && providerId ? getUserProviderIdForSession(sessionId, providerId) : null;
          },
        }),
      ),
      transformRequest: [
        // Pi 的通用 openai-responses adapter 不发送 text.verbosity；只对 Cindy
        // codex/gpt-5* 网关路由补 low。显式值优先，第三方兼容端点不碰。
        createPiResponsesVerbosityTransform(getPiProxySessionProvider),
        // 子代理 usage 在请求阶段预留 taskId，后续用同一 reqId 关联响应，避免响应乱序交换归因。
        createClaudeSubagentUsageRequestTransform(),
        // 开头:fast mode 请求侧核验(passthrough 不改写,放最前先记 cc 实际发出的 speed/beta)。
        createClaudeFastModeRequestTransform(log),
        createActiveStripTransform({
          controller: encryptedStripController,
          enabled: () => readSilentEncryptedRetrySettings().enabled,
          strip: stripEncryptedContentFromBody,
        }),
        // 空 thinking 块主动剥离 —— always-on,独立 controller(跨厂商切回 Anthropic 模型的恢复)。
        createActiveStripTransform({
          controller: emptyThinkingStripController,
          enabled: () => true,
          strip: stripEmptyThinkingFromBody,
        }),
        // 空 text 块主动剥离 —— always-on,独立 controller(bridge 修复前落进历史的空
        // text 块,切回真 Anthropic 模型时 400 "text content blocks must be non-empty")。
        createActiveStripTransform({
          controller: emptyTextStripController,
          enabled: () => true,
          strip: stripEmptyTextFromBody,
        }),
        // 空 assistant 消息主动剥离 —— always-on,独立 controller(moonshot/kimi 空
        // thinking 占位被中断持久化后回放 400 "with role 'assistant' must not be empty";
        // 与 kimi code 官方客户端的发送前兜底同构)。
        createActiveStripTransform({
          controller: emptyAssistantStripController,
          enabled: () => true,
          strip: stripEmptyAssistantMessagesFromBody,
        }),
        // messages[] 里的 system/developer 主动合并 —— always-on,独立 controller
        // (GH-14123:Claude Code 会把环境块作为 role:"system" 消息发出,严格 Anthropic
        // schema 只认 user/assistant,deepseek 等兼容层 400 at messages.N.role)。
        createActiveStripTransform({
          controller: anthropicSystemRoleStripController,
          enabled: () => true,
          strip: coalesceAnthropicSystemRoleMessages,
        }),
        // tool 配对断裂修复 —— always-on 检测即修(孤儿/前置/超编 result 丢弃 +
        // 错位前移 + 非 trailing 缺失合成占位;与 kimi code projector 的
        // consumed-scan 接力配对同构)。**必须在 dedupe 之前**:它产出的结构
        // 合法历史上 result 与 call 严格同序,dedupe 的顺序配对才等于真实配对
        // (复审实测反例: 前置 result 白占序号会致 dedupe 张冠李戴)。
        repairToolExchangeAdjacency,
        // 重复 tool_use id 唯一化 —— always-on 检测即修(moonshot/kimi 序号 id
        // 跨 turn 复用致会话安静瘫痪,2026-07 两个会话实测 `Edit_306`/`Bash_256`
        // 各复用 20+ 次;重写方案与 kosong normalize 同构,详见 transform.ts 头注)。
        // 无重复返回 null 字节透传,不需要 controller(异常在请求体里可直接检测)。
        dedupeDuplicateToolUseIds,
        // LiteLLM/provider adapter 可能把 provider_specific_fields(null) 挂到 tool_use 上，
        // 严格 Anthropic 入站 schema 不接受该扩展字段。
        stripToolUseProviderSpecificFields,

        createXdToolResultImageNoticeTransform(claudeUpstreamEndpoint),
        // PI / Claude 走本 proxy 的 /responses 时（Gateway grok、自定义 LiteLLM）
        // 不会经过 Codex 的 xAI 订阅 transform，必须在这里洗 ModelInput。
        createActiveStripTransform({
          controller: xaiModelInputStripController,
          enabled: () => true,
          strip: sanitizeXaiModelInputFromBody,
        }),
        createXaiModelInputSanitizeTransform(),
        createOllamaAnthropicSystemTransform((headers) => {
          const sdkSessionId = headers['x-claude-code-session-id'];
          return sdkSessionId ? observeCcSessionId(sdkSessionId) : null;
        }),
        stripNonAnthropicFields,
      ],
      recoveryRules: [
        createEncryptedContentRecoveryRule({
          enabled: () => readSilentEncryptedRetrySettings().enabled,
          onRetry: (threadId, model) => encryptedStripController.markActive(threadId, model),
        }),
        // 空 thinking 块 400 → 剥空块重发,always-on(删空块零代价,无需用户权衡)。
        createEmptyThinkingRecoveryRule({
          enabled: () => true,
          onRetry: (threadId, model) => emptyThinkingStripController.markActive(threadId, model),
        }),
        // 空 text 块 400 → 剥空块重发,always-on(同上,救 bridge 修复前污染的存量会话)。
        createEmptyTextRecoveryRule({
          enabled: () => true,
          onRetry: (threadId, model) => emptyTextStripController.markActive(threadId, model),
        }),
        // 空 assistant 消息 400 → 丢空消息重发,always-on(moonshot/kimi 空 thinking
        // 占位污染的会话;恢复一次后该 thread 发送前主动预剥,不再每轮撞 400)。
        createEmptyAssistantMessageRecoveryRule({
          enabled: () => true,
          onRetry: (threadId, model) => emptyAssistantStripController.markActive(threadId, model),
        }),
        // 角色判别 400(GH-14123:`Invalid discriminator value. Expected 'user' | 'assistant'
        // at messages.N.role`)→ 把 messages[] 里的 system/developer 并进顶层 system 重发;
        // 恢复一次后该 thread 发送前主动预合并,不再每轮撞。
        createAnthropicSystemRoleRecoveryRule({
          enabled: () => true,
          onRetry: (threadId, model) => anthropicSystemRoleStripController.markActive(threadId, model),
        }),
        createToolUseProviderSpecificFieldsRecoveryRule(),
        createToolReferenceRecoveryRule(),
        createNativeMcpHistoryRecoveryRule(),
        // tool 配对断裂 400(moonshot `tool_call_id is not found` / Anthropic
        // `unexpected tool_use_id` / `tool_use ids were found without tool_result`
        // / OpenAI 系 wording)→ 组合结构修复重发,always-on。
        // 两条 tool exchange 规则的 strip 同为 repairToolExchangeStructureFromBody
        // (内建 repair → dedupe 顺序,与上方主动链一致;命中顺序不再影响正确性)。
        createToolExchangeAdjacencyRecoveryRule(),
        // 重复 tool_use id 400(``tool_use` ids must be unique`)→ 组合结构修复
        // 重发,always-on(moonshot 实测不报错,但 LiteLLM 版本差 / 真 Anthropic
        // 上游会报;主动 transform 已检测即修,此为第二道防线)。
        createDuplicateToolUseIdRecoveryRule(),
        // xAI ModelInput 422（含 LiteLLM 包装的 XaiException）→ 洗 input[] 重发。
        createXaiModelInputRecoveryRule({
          onRetry: (threadId, model) => xaiModelInputStripController.markActive(threadId, model),
        }),
        // 自定义 Anthropic 兼容网关不认 Claude Code 默认档位的精确 400(#5032)→ 省略
        // output_config.effort 重发一次。只在该文本命中时生效,官方 Claude / 订阅直连
        // 不会返回它;能力未声明的模型本就不该收到客户端偏好(#4860 出站不变量)。
        createAnthropicEffortCompatibilityRule(),
        createAnthropicContextManagementRecoveryRule(),
      ],
      logger: log,
      // 请求体 dump 默认关(dev trace 级别 + agent 高并发会刷爆 main event loop
      // 与日志盘);诊断请求体时设 XDT_PROXY_DUMP_REQUEST_BODY=1 显式开启。
      debugDumpRequestBody: process.env.XDT_PROXY_DUMP_REQUEST_BODY === '1',
      // 上游连接跟随代理环境变量 / 系统代理(非 TUN 的代理软件场景);无代理配置时直连,
      // 行为与之前字节级一致。见 outbound-proxy-resolver.ts。
      resolveOutboundProxy: resolveDesktopOutboundProxy,
    });
    if (generation !== _disposeGeneration) {
      await handle.dispose();
      return;
    }
    _handle = handle;
    log.debug('proxy ready', { url: _handle.url, upstream: claudeUpstreamEndpoint() });
  } catch (err) {
    _handle = null;
    log.error('proxy failed to start', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Actual local Agent configuration must never freeze the metadata fallback. */
async function resolveClaudeAgentEndpoint(): Promise<string> {
  await ensureAnthropicCompatProxyReady();
  if (!_handle) throw new Error('Local model proxy is not ready; retry starting the task.');
  return _handle.url;
}

/**
 * proxy handle 是否就绪。依赖代理的供应商鉴权用它判定,原生 Claude CLI 订阅不依赖它。
 * 复刻 codex-proxy-host.ts:isCodexProxyHandleReady 的「显式就绪状态,不靠字符串比较」原则。
 */
function isAnthropicCompatProxyHandleReady(): boolean {
  return _handle !== null;
}

/**
 * Synchronous endpoint snapshot for metadata and auxiliary callers. Before
 * warmup it retains the upstream fallback; reading a catalog must not start a
 * listener or fail just because the listener is unavailable.
 *
 * Local Claude launch must use resolveClaudeAgentEndpoint instead: its frozen
 * ANTHROPIC_BASE_URL must retain the proxy's per-model and per-session routing.
 * Native CLI subscription auth and remoteEndpoint remain separate paths.
 */
function getClaudeEndpoint(): string {
  if (_handle) return _handle.url;
  // Snapshot only; actual local Agent launch checks readiness asynchronously.
  if (_isOAuthSpawn()) {
    log.error('oauth-spawn but proxy not ready; falling back to direct upstream (getState 应已拦截)', {
      fallbackEndpoint: claudeUpstreamEndpoint(),
    });
  } else {
    log.warn('proxy not ready, falling back to direct upstream', {
      fallbackEndpoint: claudeUpstreamEndpoint(),
    });
  }
  return claudeUpstreamEndpoint();
}

/**
 * 优雅关闭。注册到 bootstrap-electron 的 onQuit('async') 阶段。
 */
async function disposeAnthropicCompatProxy(): Promise<void> {
  if (_stopPromise) return _stopPromise;
  _disposeGeneration += 1;
  const h = _handle;
  _handle = null;
  const starting = _startPromise;
  const stop = Promise.resolve().then(async () => {
    await starting;
    try {
      await h?.dispose();
    } catch (err) {
      log.warn('proxy dispose failed', { err: err instanceof Error ? err.message : String(err) });
    }
  }).finally(() => {
    if (_stopPromise === stop) _stopPromise = null;
  });
  _stopPromise = stop;
  return stop;
}

return { setClaudeProxyGatewayKeyReader, setClaudeProxyOAuthSpawnChecker, setClaudeProxySessionIdResolver, setClaudeProxyOwnerBoundaryPendingChecker, setClaudeProxyOwnerScopeKeyReader, piGatewayRequestAgent, createModelRoutingTransform, ensureAnthropicCompatProxyReady, isAnthropicCompatProxyHandleReady, getClaudeEndpoint, resolveClaudeAgentEndpoint, disposeAnthropicCompatProxy };
}
