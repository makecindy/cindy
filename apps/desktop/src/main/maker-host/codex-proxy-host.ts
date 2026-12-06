import { createInlineImagePreprocessor } from './inlineImagePreprocessor.js';
import { withCopilotForwardHeaders } from './copilot-account-url.js';

import {
  captureUsagePricing,
  createStreamingDecompressor,
  createUsagePricingObserver,
  decompressBufferSync,
  parseContentEncoding,
} from './model-usage-pricing.js';
import { rewriteFastModel } from './model-fast-mode.js';
import { clearCodexTextOnlyPolicies, codexTextOnlyRequestGuard, codexTextOnlyWebSocketTransforms, isCodexTextOnly } from './codex-text-only-policy.js';
import {
  resolveConversationSessionHeaders,
  withChatBridgeUserAgent,
  overrideHeadersCaseInsensitive,
} from '@cindy/responses-chat-bridge';
import {
  isCindyAutoModelId,
  isCustomRoutedProvider,
  availableModelInterfaces,
  copilotModelsUrl,
  modelWithInterface,
  resolveModelMetadata,
  BUNDLED_CATALOG,
  type ModelInterfaceSnapshot,
  isCodexGatewayWireModel,
  providerCatalogId,
  providerModelRecord,
  stripCodexGatewayWirePrefix,
  type CatalogModel,
  type Effort,
  type Provider,
  type RoutingDescriptor,
} from '@cindy/model-providers';
import { reconcileOutboundReasoningEffort } from './outbound-reasoning-effort.js';
import { createPiProviderFetch, handlePiProviderRequest, invocationModelRecord, nativeBridgeApiKey, PI_PROVIDER_HISTORY_PREFIX, readBoundedResponseText, requiresNativeProviderAuth } from './pi-provider-transport.js';
import { normalizeProviderRequest, normalizeAgnesResponsesSearch, normalizeUnsupportedCodexWebSearch, normalizeMiniMaxResponsesReasoning, normalizeRepeatedResponseToolCallIdsFromBody, normalizeKimiToolHistory, resolveProviderCompatibilityProfile } from '@cindy/model-compat';
import { createCodexResponsesCompatibilityAdapter, sanitizeXaiTools, hasCacheOnlySearchProhibition, sanitizeByteDanceSeedTools, normalizeByteDanceSeedInput, sanitizeByteDanceSeedReasoning, normalizeStrictGatewayHistory, normalizeDeepSeekV41ToolHistory, sanitizeDeepSeekV4CustomTools } from '@cindy/model-compat';
import { bearerAccessTokenFromHeaders } from './chatgpt-bridge-auth-invalidation.js';
import {
  isCodexModelUnavailableError,
  type CodexDownshiftModelRejection,
  type CodexUpstreamCapacitySignal,
} from '@cindy/maker-core';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
/**
 * Desktop 端 codex-proxy 生命周期管理 ——
 *
 * 负责为 Codex API 模式启动一个本地 loopback 代理,把产品级 system prompt
 * 从 codex thread history 里的 developerInstructions 挪到每次 Responses 请求的
 * 顶层 instructions 尾部。这样 prompt 不落历史,compact / cold resume 后仍能
 * 每请求重注入,也不会在未 compact resume 窗口重复 developer message。
 *
 * Layer 2 只提供 standalone 基础设施:
 *   - 启动 / 关闭 proxy
 *   - 按 threadId 注册已拼好的五段 prompt
 *
 * maker-core AgentDeps 接线、spawn 时记录 per-host active、session close cleanup 都在后续层做。
 */

import {
  createAnthropicCompatProxy,
  recoverOversizedMessage,
  createActiveStripTransform,
  createEncryptedContentRecoveryRule,
  createMissingReasoningItemRecoveryRule,
  createResponsesReasoningContentRecoveryRule,
  createResponsesToolAudioRecoveryRule,
  stripResponsesToolAudioFromBody,
  createThreadStripController,
  createImageGenerationIdRecoveryRule,
  createResponsesItemIdPrefixRecoveryRule,
  createResponsesItemIdLengthRecoveryRule,
  createInstructionsInjectionTransform,
  createInstructionsRegistry,
  createXaiModelInputRecoveryRule,
  createXaiModelInputSanitizeTransform,
  countInlineRequestImages,
  createVllmResponsesCompatibilityRule,
  sanitizeXaiModelInputBody,
  sanitizeXaiModelInputFromBody,
  stripEncryptedContentFromBody,
  stripResponsesReasoningContentFromBody,
  stripImageGenerationItemsWithoutIdFromBody,
  stripNonCanonicalResponsesItemIdsFromBody,
  shortenOversizedResponsesItemIdsFromBody,
  stripNonAnthropicFields,
  type ForwardLifecycleFailure,
  type ForwardLifecycleObserver,
  type ProxyHandle,
  type ResponseObserver,
  type ResponseObserverCtx,
  type RequestTransform,
  type RequestTransformCtx,
  type RoutingDecision,
  type RoutingTransform,
  type RecoveryRule,
} from '@cindy/anthropic-compat-proxy';
import {
  chainResponseTransforms,
  createResponsesNullArrayRepairTransform,
  normalizeResponsesToolItemIds,
  createResponsesChatHandler,
  type ChatBridgeCapabilities,
} from '@cindy/responses-chat-bridge';
import { createResponsesAnthropicHandler } from '@cindy/responses-anthropic-bridge';
import { createResponsesCallIdLimitObserver, isResponsesReplayPath, responsesCallIdLengthRule, shortenCodexCallIds, shortenOpenAiReplayCallIds } from './codex-call-id-length.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createCodexCollaborationMarkerTransform, prepareCodexPlaintextCollaborationRequest } from './codex-collaboration-marker.js';
import {
  getActiveCatalog,
  getCatalogModelContextWindow,
  getXdGatewayModelAccessSnapshot,
} from './active-catalog.js';
import {
  gatewayDefaultRouteDecision,
  getProviderRoutingDescriptor,
  getSessionRoutingDescriptor,
  resolveProviderRouteById,
  oauthRefreshFailedDecision,
  resolveProviderRouteDecision,
  resolveFrozenProviderRouteDecision,
  resolveSessionRoute,
  resolveSessionRouteDecision,
  resolvePendingSessionRouteDecision,
  buildLocalHandlerHeaders,
  buildRouteDecision,
  inferProviderIdForModel,
  isHostInjectedAuthSession,
  getProviderRouteCredentialRevision,
  isProviderRouteMutationInProgress,
  isUserProviderSession,
  getUserProviderIdForSession,
  readProviderOAuthToken,
  providerRoutingServesWireModel,
  resolveImplicitLocalBridgeRoute,
  resolveImplicitProviderOAuthRouteDecision,
  resolveProviderOAuthControlRouteDecision,
  rewriteImplicitModelIdForRoute,
  rewriteProviderModelIdInBody,
  rewriteSessionModelIdForRoute,
} from './provider-route.js';
import type { CodexSubagentRouteSnapshot } from './codex-subagent-config.js';
import { captureHostedSessionModelAccess, getHostedSessionSignal, getSessionProvider, getSessionProviderSignal, hasHostedSessionModelAccess, hostedSessionModelAllowed, wasHostedSessionModelAccessRevoked } from './session-provider-store.js';
import { SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE } from '../../shared/providerShare.js';
import { captureGuestProviderRoute, captureGuestRequestUsage, guestProviderModelDenial, guestProviderModelAllowed, guestProviderOffersModel, guestProviderRouteForSession, hostedProviderOffersModel, poolAuthorizationProvider } from './guest-provider-route-store.js';
import { getSessionSubscriptionAccount, getSessionSubscriptionAccountSignal, readPoolExecutionRoute } from '../subscription-accounts/session.js';
import { composeResponseObservers } from './claude-rate-limit-headers-observer.js';
import { createProviderUpstreamErrorObserver, reportProviderUpstreamError } from './provider-upstream-error-observer.js';
import { xaiServerSideTools } from './xai-server-side-tools.js';
import {
  encryptedStripController,
  imageGenerationStripController,
  responsesItemIdStripController,
  responsesItemIdLengthStripController,
  responsesReasoningContentStripController,
  responsesToolCallHistoryStripController,
  xaiModelInputStripController,
} from './thread-strip-controllers.js';
import { createMakerLogger } from './logger-adapter.js';
import { createCodexBedrockSearchCompatibilityRule } from './codex-bedrock-search-compat.js';
import { createCodexWebSearchDialectRecoveryRule } from './codex-web-search-dialect.js';
import { desktopAnthropicImageCodec } from './anthropic-image-codec.js';
import { getLogDir } from '../logger.js';
import { createCodexImageModelRewrite } from './codex-image-model-rewrite.js';
import type { CodexCustomProviderRoute } from './codex-custom-provider-route.js';

export interface CodexObservedSubagentIdentity {
  model: string;
  reasoningEffort?: string;
}
interface CustomContextProxyEntry {
  handle: ProxyHandle;
  authInjection: CodexProxyAuthInjection;
  routeSignature: string;
  scopeGeneration: number;
}

export type CodexProxyAuthInjection = 'oauth-bearer' | 'env-key' | 'provider-oauth';

// gateway api key reader —— 由 host 注入(readClaudeApiKey), 避免 codex-proxy-host 直接 import
// auth-adapters(重模块, 会拖累单测加载 / 埋循环依赖)。proxy 给折扣 / api 流量换 gateway key 时调它。
type CodexSubagentOAuth = {
  accessToken: string;
  accountId: string | null;
  canDispatch(): boolean;
};

interface ProviderRequestContext {
  sessionId?: string;
  providerId: string | null;
  catalogModel: string;
  subagentRoute?: CodexSubagentRouteSnapshot;
}

interface PrepareLocalBridgeBodyOptions {
  rawBody: Buffer;
  parsedBody: unknown;
  instructions?: string;
  requestModelOverride?: string;
  reasoningEffortOverride?: CodexSubagentRouteSnapshot['reasoningEffort'];
  bridge: 'chat' | 'anthropic';
  providerId: string;
  upstreamBase: string;
  headers?: Readonly<Record<string, string>>;
}

type XaiRequestPricing = Map<number, ReturnType<typeof captureUsagePricing>>;

type CodexImageGenerationOperation = 'generation' | 'edit';
type CodexImageGenerationPathClass = '/images/generations' | '/images/edits';
interface CodexImageGenerationLogParams {
  model?: string;
  size?: string;
  quality?: string;
  background?: string;
  n?: number;
  output_format?: string;
  output_compression?: number;
  moderation?: string;
  partial_images?: number;
  stream?: boolean;
  response_format?: string;
}

export interface CodexProxyHostPorts {
  diagnoseLocalResponsesLifecycle?: boolean;
  bearerKeyFromHeaders: typeof import('../model-access/gatewayKeyRejection.js').bearerKeyFromHeaders;
  reportCindyGatewayKeyRejected: typeof import('../model-access/gatewayKeyRejection.js').reportCindyGatewayKeyRejected;
  createAttachmentRecovery: typeof import('./oversized-attachment-recovery.js').createAttachmentRecovery;
  createRequestSizeController: typeof import('./oversized-attachment-recovery.js').createRequestSizeController;
  restrictSubscriptionRequest: typeof import('./subscription-fast-request-policy.js').restrictSubscriptionRequest;
  withSubscriptionFastRequestPolicy: typeof import('./subscription-fast-request-policy.js').withSubscriptionFastRequestPolicy;
  /** Optional cross-Harness `will-model-request` payload transform for local Codex HTTP & WebSocket requests. */
  withRuntimeModelRequestPolicy?: ReturnType<typeof import('../maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>['withScopedRuntimeModelRequestPolicy'];
  transformWebSocketModelRequest?: ReturnType<typeof import('../maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>['transformWebSocketModelRequest'];
  peekGrokAccessToken: typeof import('./grok-oauth-login.desktop.js').peekGrokAccessToken;
  isClaudeSubscriptionProviderId: typeof import('./subscription-account-auth.js').isClaudeSubscriptionProviderId;
  isXaiSubscriptionProviderId: typeof import('./subscription-account-auth.js').isXaiSubscriptionProviderId;
  buildCodexGatewayBaseUrl: typeof import('./codex-gateway-config.desktop.js').buildCodexGatewayBaseUrl;
  CODEX_OAUTH_UPSTREAM: typeof import('./codex-gateway-config.desktop.js').CODEX_OAUTH_UPSTREAM;
  claudeUpstreamEndpoint: typeof import('./runtime-configs.js').claudeUpstreamEndpoint;
  isOpenAiSubscriptionProviderId: typeof import('./codex-account-auth.desktop.js').isOpenAiSubscriptionProviderId;
  createXaiProxyAuthInvalidationObserver: typeof import('./xai-auth-invalidation-host.js').createXaiProxyAuthInvalidationObserver;
  resolveDesktopOutboundProxy: typeof import('./outbound-proxy-resolver.js').resolveDesktopOutboundProxy;
  outboundFetch: typeof import('./outbound-fetch.desktop.js').outboundFetch;
  readSilentEncryptedRetrySettings: typeof import('./silent-encrypted-retry-store.js').readSilentEncryptedRetrySettings;
  recordXaiRateLimitSnapshot: typeof import('../usageBroadcaster.js').recordXaiRateLimitSnapshot;
  CODEX_IMAGE_GENERATION_ACTOR_HEADER: typeof import('./codex-custom-provider-route.js').CODEX_IMAGE_GENERATION_ACTOR_HEADER;
  codexCustomProviderRoutesSignature: typeof import('./codex-custom-provider-route.js').codexCustomProviderRoutesSignature;
  findCodexAppliedCustomProviderRoute: typeof import('./codex-custom-provider-route.js').findCodexAppliedCustomProviderRoute;
  isCodexCustomProviderNamespacePath: typeof import('./codex-custom-provider-route.js').isCodexCustomProviderNamespacePath;
  parseCodexCustomProviderPath: typeof import('./codex-custom-provider-route.js').parseCodexCustomProviderPath;
  relativeProviderRequestPath: typeof import('./codex-custom-provider-route.js').relativeProviderRequestPath;
  setAppliedCustomProviderRoutes: typeof import('./codex-custom-provider-route.js').setCodexAppliedCustomProviderRoutes;
  /** Optional inbound admission for every Codex proxy this core starts, checked before all
   * routing (the Node Host requires inbound credentials on its loopback proxy). Not set: no
   * check, as before. */
  authorizeInbound?: import('@cindy/anthropic-compat-proxy').ProxyOptions['authorizeInbound'];
}

/** Same protocol, routing and recovery implementation for both launchers. */
const CODEX_PROXY_MAX_REQUEST_BODY_BYTES = 42 * 1024 * 1024;
const CODEX_WEBSOCKET_MESSAGE_LIMIT_BYTES = 12 * 1024 * 1024;
const CODEX_WEBSOCKET_MESSAGE_TARGET_BYTES = 8 * 1024 * 1024;
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function isFullCodexWebSocketReplay(body: unknown): boolean {
  return isPlainObject(body) && !Object.prototype.hasOwnProperty.call(body, 'previous_response_id');
}

/**
 * A self-contained subscription replay cannot resolve reasoning by an unsaved
 * ID. It also cannot read the Pi bridge's provider-scoped history envelope.
 * Preserve native ciphertext and all server-linked continuations.
 */
function stripIncompatibleOAuthReasoning(body: unknown): Record<string, unknown> | null {
  if (
    !isPlainObject(body) || !Array.isArray(body.input)
    || body.previous_response_id != null || body.conversation != null
  ) return null;

  const incompatible = (item: unknown): item is Record<string, unknown> => (
    isPlainObject(item) && item.type === 'reasoning'
    && (typeof item.encrypted_content !== 'string' || item.encrypted_content.length === 0
      || item.encrypted_content.startsWith(PI_PROVIDER_HISTORY_PREFIX))
  );
  if (!body.input.some(incompatible)) return null;

  const removedIds = new Set<string>();
  const input = body.input.filter((item) => {
    if (!incompatible(item)) return true;
    if (typeof item.id === 'string') removedIds.add(item.id);
    return false;
  });
  // A retained item with the same ID still owns its references.
  for (const item of input) {
    if (isPlainObject(item) && item.type !== 'item_reference' && typeof item.id === 'string') {
      removedIds.delete(item.id);
    }
  }
  return { ...body, input: input.filter((item) => !(
    isPlainObject(item) && item.type === 'item_reference' && typeof item.id === 'string'
    && removedIds.has(item.id)
  )) };
}

export function shouldCompactCodexWebSocketFrame(message: Buffer, limitBytes = CODEX_WEBSOCKET_MESSAGE_LIMIT_BYTES): boolean {
  if (message.length <= limitBytes) return false;
  try {
    const body: unknown = JSON.parse(message.toString('utf8'));
    return isFullCodexWebSocketReplay(body);
  } catch {
    return false;
  }
}

const CODEX_CAPACITY_MESSAGE_RE = /\bat capacity\b|\bcurrently overloaded\b|\bserver overloaded\b/i;
const CODEX_CAPACITY_MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
const CODEX_CAPACITY_WS_INSPECT_MAX_BYTES = 64 * 1024;
const CODEX_CAPACITY_HTTP_INSPECT_MAX_BYTES = 16 * 1024;
const CODEX_CAPACITY_COMPRESSED_BUFFER_MAX_BYTES = 2 * 1024 * 1024;

function parseBoundedRetryAfterMs(
  retryAfterHeader: string | string[] | undefined,
  errorObjects: ReadonlyArray<Record<string, unknown>>,
  now: number,
): number | undefined {
  const clamp = (ms: number): number | undefined =>
    Number.isFinite(ms) && ms > 0 && ms <= CODEX_CAPACITY_MAX_RETRY_AFTER_MS ? Math.round(ms) : undefined;
  const rawHeader = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
  if (typeof rawHeader === 'string' && rawHeader.trim().length > 0) {
    const trimmed = rawHeader.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const fromSeconds = clamp(Number(trimmed) * 1000);
      if (fromSeconds !== undefined) return fromSeconds;
    } else {
      const parsedDate = Date.parse(trimmed);
      if (Number.isFinite(parsedDate)) {
        const delta = clamp(parsedDate - now);
        if (delta !== undefined) return delta;
      }
    }
  }
  for (const obj of errorObjects) {
    if (typeof obj.retry_after_ms === 'number') {
      const ms = clamp(obj.retry_after_ms);
      if (ms !== undefined) return ms;
    }
    for (const key of ['retry_after', 'retry_after_seconds', 'resets_in_seconds'] as const) {
      const value = obj[key];
      if (typeof value === 'number') {
        const ms = clamp(value * 1000);
        if (ms !== undefined) return ms;
      }
    }
  }
  return undefined;
}

/**
 * Extract a structured, secret-free capacity/overload signal from an upstream
 * OpenAI Responses WebSocket frame, SSE error event, or HTTP error JSON body.
 */
export function extractCodexUpstreamCapacitySignal(
  payload: unknown,
  opts: { status?: number; retryAfterHeader?: string | string[]; now?: number } = {},
): CodexUpstreamCapacitySignal | null {
  if (!isPlainObject(payload)) return null;
  const topType = typeof payload.type === 'string' ? payload.type : '';
  const responseObj = isPlainObject(payload.response) ? payload.response : null;
  const nestedError = isPlainObject(payload.error)
    ? payload.error
    : responseObj && isPlainObject(responseObj.error)
      ? responseObj.error
      : null;
  // Only inspect explicit error / response.failed envelopes so normal assistant
  // text mentioning "at capacity" can never trigger a false overload signal.
  if (!nestedError && topType !== 'error' && topType !== 'response.failed') return null;

  const candidates = [nestedError, payload].filter((v): v is Record<string, unknown> => isPlainObject(v));
  let matchedCode: CodexUpstreamCapacitySignal['code'] | null = null;
  for (const candidate of candidates) {
    const code = typeof candidate.code === 'string' ? candidate.code
      : typeof candidate.type === 'string' ? candidate.type : '';
    if (code === 'server_is_overloaded' || code === 'server_overloaded' || code === 'slow_down') {
      matchedCode = code;
      break;
    }
  }
  if (!matchedCode) {
    for (const candidate of candidates) {
      const msg = typeof candidate.message === 'string' ? candidate.message : '';
      if (msg && CODEX_CAPACITY_MESSAGE_RE.test(msg)) {
        matchedCode = 'at_capacity';
        break;
      }
    }
  }
  if (!matchedCode) return null;

  const rawStatus =
    opts.status
    ?? (typeof payload.status === 'number' ? payload.status : undefined)
    ?? (nestedError && typeof nestedError.status === 'number' ? nestedError.status : undefined);
  const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : undefined;
  const now = opts.now ?? Date.now();
  const retryAfterMs = parseBoundedRetryAfterMs(opts.retryAfterHeader, candidates, now);
  return {
    code: matchedCode,
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    observedAt: now,
  };
}

export function createCodexProxyHost(ports: CodexProxyHostPorts) {
const imagePreprocessor = createInlineImagePreprocessor();
const { bearerKeyFromHeaders, reportCindyGatewayKeyRejected, createAttachmentRecovery, createRequestSizeController, restrictSubscriptionRequest, withSubscriptionFastRequestPolicy, peekGrokAccessToken, isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId, buildCodexGatewayBaseUrl, CODEX_OAUTH_UPSTREAM, claudeUpstreamEndpoint, isOpenAiSubscriptionProviderId, createXaiProxyAuthInvalidationObserver, resolveDesktopOutboundProxy, outboundFetch, readSilentEncryptedRetrySettings, recordXaiRateLimitSnapshot, CODEX_IMAGE_GENERATION_ACTOR_HEADER, codexCustomProviderRoutesSignature, findCodexAppliedCustomProviderRoute, isCodexCustomProviderNamespacePath, parseCodexCustomProviderPath, relativeProviderRequestPath, setAppliedCustomProviderRoutes } = ports;


// scope = 'codex-proxy'。保持独立 scope,方便后续 E2E 日志脚本按 codex proxy 过滤。
const log = createMakerLogger('codex-proxy');
const imageGenerationLog = log.child('imagegen'); function setCodexAppliedCustomProviderRoutes(
  routes: readonly CodexCustomProviderRoute[],
): void {
  setAppliedCustomProviderRoutes(routes);
}

const registry = createInstructionsRegistry();
const sessionToThread = new Map<string, string>();
const sessionToThreads = new Map<string, Set<string>>();
const threadToSession = new Map<string, string>();
const subagentRouteByParentThread = new Map<string, CodexSubagentRouteSnapshot>();
const subagentRouteByThread = new Map<string, CodexSubagentRouteSnapshot>();
const subagentCredentialRevisions = new WeakMap<CodexSubagentRouteSnapshot, number>();
const smartSubagentRoutesByParentThread = new Map<
  string,
  ReadonlyMap<string, CodexSubagentRouteSnapshot>
>();
const smartSubagentRoutesByThread = new Map<
  string,
  ReadonlyMap<string, CodexSubagentRouteSnapshot>
>();
const observedSubagentIdentityByThread = new Map<string, CodexObservedSubagentIdentity>();
// Only the latest root Responses request can explain this turn's model rejection.
type DownshiftRequest = { turnId: string; model: string; transport?: CodexDownshiftModelRejection['transport'] };
const downshiftByThread = new Map<string, DownshiftRequest>();
const downshiftByRequestHeaders = new WeakMap<RequestTransformCtx['headers'], DownshiftRequest>();
// Reject delayed callbacks after another request, unregister or proxy teardown.
const capacityRequestByThread = new Map<string, WeakRef<object>>();
const upstreamCapacityByThread = new Map<string, CodexUpstreamCapacitySignal>();
const MAX_WS_FALLBACK_SESSIONS = 512;
const wsAccessFallbackBySession = new Set<string>();
const hostedWebSocketSessionIds = new Set<string>();
const upstreamCapacityListenersBySession = new Map<
  string,
  Set<(event: { threadId: string; signal: CodexUpstreamCapacitySignal }) => void>
>();

function recordObservedUpstreamCapacity(threadId: string, signal: CodexUpstreamCapacitySignal): void {
  if (!threadId) return;
  upstreamCapacityByThread.set(threadId, signal);
  log.warn('observed upstream codex capacity signal', {
    threadId,
    code: signal.code,
    ...(signal.status !== undefined ? { status: signal.status } : {}),
    ...(signal.retryAfterMs !== undefined ? { retryAfterMs: signal.retryAfterMs } : {}),
  });
  const sessionId = threadToSession.get(threadId);
  if (!sessionId || sessionToThread.get(sessionId) !== threadId) return;
  const listeners = upstreamCapacityListenersBySession.get(sessionId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener({ threadId, signal });
    } catch {
      // Observer errors must never disrupt proxy forwarding.
    }
  }
}

function getObservedCodexUpstreamCapacity(
  sessionId: string,
  threadId: string,
): CodexUpstreamCapacitySignal | undefined {
  if (sessionToThread.get(sessionId) !== threadId) return undefined;
  return upstreamCapacityByThread.get(threadId);
}

function subscribeCodexUpstreamCapacity(
  sessionId: string,
  listener: (event: { threadId: string; signal: CodexUpstreamCapacitySignal }) => void,
): () => void {
  let set = upstreamCapacityListenersBySession.get(sessionId);
  if (!set) {
    set = new Set();
    upstreamCapacityListenersBySession.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    const current = upstreamCapacityListenersBySession.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) upstreamCapacityListenersBySession.delete(sessionId);
  };
}

const CODEX_USAGE_WS_INSPECT_MAX_BYTES = 4 * 1024 * 1024;

function observeInboundWebSocketUsage(
  headers: Readonly<Record<string, string>>,
  fallbackThreadId: string,
  message: Buffer,
): void {
  if (message.length === 0 || message.length > CODEX_USAGE_WS_INSPECT_MAX_BYTES) return;
  if (!message.includes('"usage"')) return;
  if (guardianParentThreadIdFromHeaders(headers)) return;
  const sessionId = sessionIdFromHeaders(headers);
  if (!sessionId) return;
  const parsed = parseJsonObject(message.toString('utf8'));
  if (!parsed) return;
  const threadId = fallbackThreadId || selectedThreadIdFromHeaders(headers) || undefined;
  captureUsagePricing(sessionId, undefined, threadId)(parsed);
}

function observeInboundWebSocketCapacity(threadId: string, message: Buffer): void {
  if (!threadId || message.length === 0 || message.length > CODEX_CAPACITY_WS_INSPECT_MAX_BYTES) return;
  if (
    !message.includes('"error"')
    && !message.includes('"response.failed"')
    && !message.includes('server_is_overloaded')
    && !message.includes('server_overloaded')
    && !message.includes('slow_down')
  ) {
    return;
  }
  const parsed = parseJsonObject(message.toString('utf8'));
  if (!parsed) return;
  const signal = extractCodexUpstreamCapacitySignal(parsed);
  if (signal) recordObservedUpstreamCapacity(threadId, signal);
}

function createCodexCapacityResponseObserver(): ResponseObserver {
  return (ctx) => {
    if (ctx.method !== 'POST') return null;
    const reqPath = ctx.url.split('?', 1)[0] ?? ctx.url;
    if (!reqPath.endsWith('/responses') && reqPath !== '/responses') return null;
    const threadId = selectedThreadIdFromObserver(ctx);
    if (!threadId) return null;
    const request = ctx.requestHeaders;
    if (capacityRequestByThread.get(threadId)?.deref() !== request) return null;
    const record = (signal: CodexUpstreamCapacitySignal) => {
      if (capacityRequestByThread.get(threadId)?.deref() === request) recordObservedUpstreamCapacity(threadId, signal);
    };

    const encoding = parseContentEncoding(headerValue(ctx.responseHeaders, 'content-encoding'));
    if (encoding === 'unsupported') return null;

    const contentType = (ctx.responseHeaders['content-type'] ?? '').toLowerCase();
    const isSse = contentType.includes('text/event-stream');
    if (ctx.status === 503 || ctx.status === 529) {
      let bytes = 0;
      const chunks: Buffer[] = [];
      let truncated = false;
      return {
        onData: (chunk: Buffer) => {
          if (truncated) return;
          bytes += chunk.length;
          if (bytes > CODEX_CAPACITY_HTTP_INSPECT_MAX_BYTES) {
            truncated = true;
            chunks.length = 0;
            return;
          }
          chunks.push(Buffer.from(chunk));
        },
        onEnd: () => {
          if (truncated || chunks.length === 0) return;
          const raw = Buffer.concat(chunks);
          const decoded = encoding === 'identity' ? raw : decompressBufferSync(encoding, raw);
          if (!decoded) return;
          const text = decoded.toString('utf8');
          const parsed = parseJsonObject(text);
          const signal = parsed
            ? extractCodexUpstreamCapacitySignal(parsed, {
              status: ctx.status,
              retryAfterHeader: ctx.responseHeaders['retry-after'],
            })
            : CODEX_CAPACITY_MESSAGE_RE.test(text)
              ? {
                code: 'at_capacity' as const,
                status: ctx.status,
                ...(parseBoundedRetryAfterMs(ctx.responseHeaders['retry-after'], [], Date.now()) !== undefined
                  ? { retryAfterMs: parseBoundedRetryAfterMs(ctx.responseHeaders['retry-after'], [], Date.now()) }
                  : {}),
                observedAt: Date.now(),
              }
              : null;
          if (signal) record(signal);
        },
      };
    }

    if (ctx.status < 200 || ctx.status >= 300 || !isSse) return null;
    const utf8Decoder = new StringDecoder('utf8');
    let done = false;
    let pending = '';
    const processFrame = (frame: string) => {
      if (done) return;
      if (
        !frame.includes('error')
        && !frame.includes('response.failed')
        && !frame.includes('server_is_overloaded')
        && !frame.includes('server_overloaded')
        && !frame.includes('slow_down')
      ) {
        return;
      }
      const evt = tryReadSseEvent(frame);
      if (!evt?.data) return;
      const signal = extractCodexUpstreamCapacitySignal(evt.data, {
        retryAfterHeader: ctx.responseHeaders['retry-after'],
      });
      if (signal) {
        done = true;
        record(signal);
      }
    };
    const drain = (flush: boolean) => {
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop() ?? '';
      for (const frame of frames) {
        processFrame(frame);
        if (done) break;
      }
      if (!done && flush && pending.trim()) {
        processFrame(pending);
        pending = '';
      }
      if (pending.length > CODEX_CAPACITY_WS_INSPECT_MAX_BYTES) {
        pending = pending.slice(-CODEX_CAPACITY_HTTP_INSPECT_MAX_BYTES);
      }
    };
    if (encoding === 'identity') {
      return {
        onData: (chunk: Buffer) => {
          if (done) return;
          pending += utf8Decoder.write(chunk);
          drain(false);
        },
        onEnd: () => {
          if (done) return;
          pending += utf8Decoder.end();
          drain(true);
        },
      };
    }
    const decompressor = createStreamingDecompressor(encoding);
    let failed = false;
    const stopDecompressor = () => {
      if (failed) return;
      failed = true;
      decompressor.destroy();
    };
    decompressor.on('data', (chunk: Buffer) => {
      if (done || failed) return;
      pending += utf8Decoder.write(chunk);
      drain(false);
      if (done) stopDecompressor();
    });
    decompressor.on('end', () => {
      if (done || failed) return;
      pending += utf8Decoder.end();
      drain(true);
    });
    decompressor.on('error', () => {
      failed = true;
    });
    return {
      onData: (chunk: Buffer) => {
        if (done || failed) return;
        if (decompressor.writableLength + chunk.length > CODEX_CAPACITY_COMPRESSED_BUFFER_MAX_BYTES) {
          stopDecompressor();
          return;
        }
        try {
          decompressor.write(chunk);
        } catch {
          stopDecompressor();
        }
      },
      onEnd: () => {
        if (done || failed) return;
        try {
          decompressor.end();
        } catch {
          stopDecompressor();
        }
      },
      onError: () => {
        stopDecompressor();
      },
    };
  };
}

function getRejectedCodexDownshiftModel(sessionId: string, threadId: string, turnId: string): CodexDownshiftModelRejection | undefined {
  if (sessionToThread.get(sessionId) !== threadId) return;
  const request = downshiftByThread.get(threadId);
  if (request?.transport && request.turnId === turnId) return { model: request.model, transport: request.transport };
}

function observeDownshiftRequest(body: unknown, ctx: RequestTransformCtx): void {
  if (ctx.method !== 'POST' || !/\/responses(?:\/compact)?\/?$/.test(ctx.url.split('?', 1)[0]!)) return;
  const threadId = selectedThreadIdFromHeaders(ctx.headers);
  const sessionId = threadToSession.get(threadId);
  if (!sessionId || sessionToThread.get(sessionId) !== threadId || headerValue(ctx.headers, 'x-openai-subagent')) return;
  downshiftByThread.delete(threadId);
  if (!isPlainObject(body) || typeof body.model !== 'string' || !body.model) return;
  const header = headerValue(ctx.headers, 'x-codex-turn-metadata');
  if (!header.includes('"compaction"')) return;
  try {
    const meta: unknown = JSON.parse(header);
    if (!isPlainObject(meta) || meta.thread_id !== threadId || typeof meta.turn_id !== 'string' || !meta.turn_id ||
      meta.request_kind !== 'compaction' || !isPlainObject(meta.compaction) || meta.compaction.trigger !== 'auto' ||
      meta.compaction.reason !== 'model_downshift' || meta.compaction.phase !== 'pre_turn') return;
    const request = { turnId: meta.turn_id, model: body.model };
    downshiftByThread.set(threadId, request);
    downshiftByRequestHeaders.set(ctx.headers, request);
  } catch {
    return;
  }
}

function isDownshiftDenialStatus(status: number): boolean {
  return status === 400 || status === 403 || status === 404;
}

function bridgeUpstreamErrorObserver(
  route: NonNullable<Awaited<ReturnType<typeof resolveSessionRoute>>>,
  downshift: DownshiftRequest | undefined,
  sessionId?: string,
): ((info: { status: number; body: string }) => void) | undefined {
  const report = isCustomRoutedProvider({ source: route.providerSource });
  if (!report && !downshift) return;
  const providerId = route.providerId;
  const providerName = report ? getActiveCatalog().providers.find(p => p.id === providerId)?.name ?? providerId : providerId;
  return ({ status, body }) => {
    if (downshift) {
      downshift.transport = isDownshiftDenialStatus(status)
        && isCodexModelUnavailableError({ message: `HTTP ${status} ${body}` }) ? 'bridge' : undefined;
    }
    if (report) {
      reportProviderUpstreamError({
        agent: 'codex',
        providerId,
        providerName,
        ...(sessionId ? { sessionId } : {}),
        status,
        bodyText: body,
      });
    }
  };
}

const reviewerModelBySession = new Map<string, string>();
const httpRecoveryReasonByThread = new Map<string, string>();
/** WS 已确认、尚未在落回的 HTTP 请求上激活对应 strip 的 recovery 原因（一次性消费）。 */
const pendingHttpRecoveryStripByThread = new Map<string, string>();
// Kept inside this host instance: another Host/proxy must not inherit its marker.
let responsesToolAudioStripController = createThreadStripController();
let responsesCallIdLengthStripController = createThreadStripController();

const CODEX_AUTO_REVIEW_MODEL = 'codex-auto-review';
const CODEX_GUARDIAN_SUBAGENT = 'guardian';
const CODEX_COLLAB_SPAWN_SUBAGENT = 'collab_spawn';
const CODEX_COLLAB_ROUTE_UNAVAILABLE_CODE = 'cindy_codex_parent_route_unavailable';

let _handle: ProxyHandle | null = null;
let _startPromise: Promise<void> | null = null;
const _controlPlaneHandles = new Map<CodexProxyAuthInjection, ProxyHandle>();
const _controlPlaneStartPromises = new Map<CodexProxyAuthInjection, Promise<void>>();
const _customContextHandles = new Map<string, CustomContextProxyEntry>();
const _customContextStartPromises = new Map<
  string,
  { authInjection: CodexProxyAuthInjection; routeSignature: string; promise: Promise<void> }
>();
const _customContextGenerations = new Map<string, number>();
/** Each handle owns its live thread/socket mapping, including isolated Host proxies. */
function* activeCodexProxyHandles(): Iterable<ProxyHandle> {
  if (_handle) yield _handle;
  yield* _controlPlaneHandles.values();
  for (const entry of _customContextHandles.values()) yield entry.handle;
}
let _disposeGeneration = 0;
let dumpSeq = 0;

const CODEX_RESPONSE_OBSERVER_MAX_BYTES = 2 * 1024 * 1024;

const isSilentEncryptedRetryEnabled = () => readSilentEncryptedRetrySettings().enabled;
const encryptedContentRecoveryRule = createEncryptedContentRecoveryRule({
  enabled: isSilentEncryptedRetryEnabled,
  onRetry: (threadId, model) => encryptedStripController.markActive(threadId, model),
});
const imageGenerationIdRecoveryRule = createImageGenerationIdRecoveryRule({
  onRetry: (threadId, model) => imageGenerationStripController.markActive(threadId, model),
});
const responsesItemIdPrefixRecoveryRule = createResponsesItemIdPrefixRecoveryRule({
  onRetry: (threadId, model) => responsesItemIdStripController.markActive(threadId, model),
});
const responsesItemIdLengthRecoveryRule = createResponsesItemIdLengthRecoveryRule({
  onRetry: (threadId, model) => responsesItemIdLengthStripController.markActive(threadId, model),
});
const responsesReasoningContentRecoveryRule = createResponsesReasoningContentRecoveryRule({
  onRetry: (threadId, model) => responsesReasoningContentStripController.markActive(threadId, model),
});
const responsesToolAudioRecoveryRule = createResponsesToolAudioRecoveryRule({
  onRetry: (threadId, model, upstreamBase) => responsesToolAudioStripController.markActive(threadId, model, upstreamBase),
});
const duplicateResponsesToolCallRecoveryRule: RecoveryRule = {
  id: 'duplicate_responses_tool_call',
  enabled: () => true,
  matches: (errorText) => /duplicate\s+(?:function_call_output|tool\s+output)\s+for\s+call_id\b/i.test(errorText),
  strip: normalizeRepeatedResponseToolCallIdsFromBody,
  onRetry: (threadId, model) => responsesToolCallHistoryStripController.markActive(threadId, model),
  useUpstreamModel: true,
  applyOnUnmatchedRetry: false,
  // 只修重复的工具 ID。这条规则的判据绑在「上游明确说 call_id 重复」上,不能顺带
  // 叠洗别的 strip:encrypted-content 那条会在同一次透明重试里删掉上游从未拒绝过的
  // 加密/reasoning 内容,并把删除带进后续轮次(与 responses_reasoning_content 同处理)。
  allowExtraRules: false,
};
const xaiModelInputRecoveryRule = createXaiModelInputRecoveryRule({
  onRetry: (threadId, model) => xaiModelInputStripController.markActive(threadId, model),
});
const vllmResponsesCompatibilityRule = createVllmResponsesCompatibilityRule();
const CODEX_BODY_RECOVERY_RULES = [
  encryptedContentRecoveryRule,
  createMissingReasoningItemRecoveryRule(isSilentEncryptedRetryEnabled),
  imageGenerationIdRecoveryRule,
  responsesItemIdPrefixRecoveryRule,
  responsesItemIdLengthRecoveryRule,
  {
    ...responsesCallIdLengthRule,
    onRetry: (threadId: string, model: string, upstreamBase?: string) => {
      if (upstreamBase) responsesCallIdLengthStripController.markActive(threadId, model, upstreamBase);
    },
  },
  responsesReasoningContentRecoveryRule,
  responsesToolAudioRecoveryRule,
  duplicateResponsesToolCallRecoveryRule,
  xaiModelInputRecoveryRule,
  vllmResponsesCompatibilityRule,
  createCodexBedrockSearchCompatibilityRule(),
] as const;

/** Only fall back for the exact dialect mismatches the outgoing normalizer can repair. */
function isRepairableToolItemIdError(errorText: string): boolean {
  // Codex additionalDetails may contain an escaped JSON error inside another error envelope.
  const text = errorText.replace(/\\+(?=["'])/g, '');
  const match = /Invalid\s+["']input\[\d+\]\.id["']:\s*["'](fc|fco|ctc|ctco|call|msg)_[^"']+["']\.?\s+Expected an ID that begins with ["'](fc|fco|ctc|ctco)_?["']/i.exec(text);
  if (!match) return false;
  // Legacy `call_…` / `msg_…` item ids (#4023 / #9645) are rewritten to whichever tool dialect the target
  // asks for, so any of the four expected prefixes is repairable. Case-sensitive like the
  // normalizer's prefix checks: an upper-case prefix would not be rewritten on retry.
  if (match[1] === 'call' || match[1] === 'msg') return true;
  return ({ fc: 'ctc', fco: 'ctco', ctc: 'fc', ctco: 'fco' } as Record<string, string>)[match[1]!]
    === match[2]!;
}

const UNSUPPORTED_PERSISTED_ITEM_CONTEXT_REASON = 'unsupported_persisted_item_context';
const UNSUPPORTED_PERSISTED_ITEM_CONTEXT_RE =
  /\bunsupported_persisted_item_context\b|persisted response contains[\s\S]{0,160}\bcannot replay\b/i;

function isUnsupportedPersistedItemContextError(errorText: string): boolean {
  return UNSUPPORTED_PERSISTED_ITEM_CONTEXT_RE.test(errorText);
}

function armCodexHttpRecovery(args: {
  sessionId: string;
  threadId: string;
  message: string;
  additionalDetails?: string | null;
}): string | null {
  const threadId = args.threadId.trim();
  if (!threadId) return null;
  const errorText = [args.message, args.additionalDetails]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
  if (!errorText) return null;

  const rule = CODEX_BODY_RECOVERY_RULES.find(
    (candidate) => candidate.enabled() && candidate.matches(errorText),
  );
  // The OAuth WS upstream may reject item IDs without naming a specific ID, or Rustponses
  // may refuse `previous_response_id` replay (`unsupported_persisted_item_context`) for
  // hosted-tool, compaction, or unverifiable reasoning state. Use the existing per-thread
  // HTTP fallback so Codex switches to stateless HTTP `/responses` without `previous_response_id`;
  // only a precise HTTP error can authorize body stripping.
  const reason = isUnsupportedPersistedItemContextError(errorText)
    ? UNSUPPORTED_PERSISTED_ITEM_CONTEXT_REASON
    : (rule?.id ?? (
      /this request does not support user-supplied input item IDs\./i.test(errorText)
        ? 'responses_input_item_ids_unsupported'
        : isRepairableToolItemIdError(errorText) ? 'tool_item_id' : null
    ));
  if (!reason) return null;

  const sessionId = args.sessionId.trim();
  const existingSessionId = threadToSession.get(threadId);
  if (sessionId && existingSessionId && existingSessionId !== sessionId) {
    log.warn('refusing to arm codex websocket recovery for a thread owned by another session', {
      sessionId,
      threadId,
      existingSessionId,
    });
    return null;
  }
  httpRecoveryReasonByThread.set(threadId, reason);
  let disconnectedWebSockets = 0;
  let provenScopedWebSocket = false;
  for (const handle of activeCodexProxyHandles()) {
    disconnectedWebSockets += handle.disconnectWebSocketsForThread?.(threadId) ?? 0;
    provenScopedWebSocket ||= handle.hasProvenWebSocketForThread?.(threadId) === true;
  }
  if (disconnectedWebSockets === 0 && !provenScopedWebSocket) {
    httpRecoveryReasonByThread.delete(threadId);
    // startup-prewarm 没有稳定 thread header，且 shared app-server 会跨业务 session
    // 复用这些连接。不能为恢复 thread A 而全局断开匿名连接（可能正承载 thread B）；
    // 无法精确定位时保留 Codex 原生错误语义，不自动重投，也不制造跨会话降级。
    log.info('codex websocket recovery left to native transport; no scoped socket found', {
      sessionId,
      threadId,
      reason,
    });
    return null;
  }
  // disconnectedWebSockets === 0 但 provenScopedWebSocket：该 thread 曾成功完成 thread 级
  // WS 握手，只是 Codex 在收到上游 400 后自己先关掉了连接（client-close），等到这里已无
  // socket 可断。它的下一次 upgrade 仍带同一 thread 头，resolveWebSocketUpstream 会据
  // 标记回 426、确定性落回 HTTP；撤销标记反而让同一轮历史每次都先撞 400（#4773）。
  if (sessionId && !existingSessionId) {
    // recovery 只需要让 unregister 能清掉 thread 标记，不能调用 bindThreadToSession：
    // 子 Agent thread 与主 thread 属于同一业务 session，但 bind 会把它当成主 thread
    // 切换并清空整个父子线程集合，连 registry 与已有 recovery 标记一起误删。
    const threads = sessionToThreads.get(sessionId) ?? new Set<string>();
    threads.add(threadId);
    sessionToThreads.set(sessionId, threads);
    threadToSession.set(threadId, sessionId);
  }
  pendingHttpRecoveryStripByThread.set(threadId, reason);
  log.info('codex websocket recovery fallback armed', {
    sessionId,
    threadId,
    reason,
    disconnectedWebSockets,
    ...(disconnectedWebSockets === 0 ? { scopedSocketAlreadyClosed: true } : {}),
  });
  return reason;
}

/**
 * WS 已确认的 body recovery 原因，在 426 落回 HTTP 后的首个请求上直接激活对应 strip，
 * 不再等上游 400。ChatGPT 订阅后端对解不开的 encrypted_content 在 WS 上回 400 错误帧，
 * 同一历史走 HTTP 时却回 200 + SSE error 事件；只认 400/422 的 recoveryRules 永远不触发，
 * 任务每轮都以 "stream closed before response.completed" 失败（2026-10-18 实测）。
 * 激活与上游 400 触发的 rule.onRetry 等价：按本次请求的 model 标记，换模型后照常 reconcile。
 * 必须排在各 active strip transform 之前，同一请求即生效。使用最终模型的规则
 * 在 provider model rewrite 后激活，避免 Guardian 等固定别名掩盖真实模型切换。
 */
function createArmedHttpRecoveryStripTransform(useUpstreamModel = false, onlyReason?: string): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body) || typeof body.model !== 'string' || !body.model) return null;
    const threadId = selectedThreadIdFromHeaders(ctx.headers);
    const reason = pendingHttpRecoveryStripByThread.get(threadId);
    if (!reason || (onlyReason && reason !== onlyReason)) return null;
    const rule = CODEX_BODY_RECOVERY_RULES.find((candidate) => candidate.id === reason);
    if (Boolean(rule?.useUpstreamModel) !== useUpstreamModel) return null;
    pendingHttpRecoveryStripByThread.delete(threadId);
    if (!rule?.enabled() || !rule.onRetry) return null;
    rule.onRetry(threadId, body.model, ctx.upstreamBase);
    log.info('codex HTTP recovery strip activated from websocket error', { threadId, reason, model: body.model });
    return null;
  };
}

// Codex 每轮全量重发历史，HTTP 兜底硬上限为 42 MiB。原始 JSON 超过这个
// 入口窗口时先落盘，能挪图的请求仍按 32→14 MiB 重放，不因原始体积直接拒绝。
// 关闭大小控制时，旧附件恢复也以 42 MiB 为限；无归属时仅压缩，仍超限则本地 413。
// ChatGPT 订阅后端的 WebSocket 阈值独立：整段历史超过 12 MiB 时重放到 8 MiB，
// 增量帧（带 previous_response_id）只预处理，不挪图。

// proxy 路线 spawn 鉴权模式: codex 当前带的是 OAuth token(requires_openai_auth)还是 gateway key(env_key)。
// index.ts prepareCodexExtraSpawnConfig 在每次 spawn 前按本次会话 credentialMode set; routingTransform 据此决策。
// null 表示当前还没有本地 Codex app-server route 被 spawn 冻结;renderer 读 runtime route 时会按当前
// OAuth/API 状态合成展示口径,避免启动后未 spawn 前把 OAuth 用户误判成 env-key。
let _codexAuthInjection: CodexProxyAuthInjection | null = null; function setCodexProxyAuthInjection(mode: CodexProxyAuthInjection): void {
  _codexAuthInjection = mode;
} function clearCodexProxyAuthInjection(): void {
  _codexAuthInjection = null;
} function getCodexProxyAuthInjectionState(): CodexProxyAuthInjection | null {
  return _codexAuthInjection;
} function getCodexProxyAuthInjection(): CodexProxyAuthInjection {
  return _codexAuthInjection ?? 'env-key';
}
let readSubagentOAuth: ((providerId?: string) => Promise<CodexSubagentOAuth>) | undefined; function setCodexSubagentOAuthReader(reader: (providerId?: string) => Promise<CodexSubagentOAuth>): void {
  readSubagentOAuth = reader;
}

let _readGatewayKey: () => string | null = () => null;
let _isReplacedGatewayKey: (key: string) => boolean = () => false; function setCodexProxyGatewayKeyReader(
  fn: () => string | null,
  isReplaced: (key: string) => boolean = () => false,
): void {
  _readGatewayKey = fn;
  _isReplacedGatewayKey = isReplaced;
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const direct = headers[name];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && value.trim()) return value.trim();
  }
  return '';
}

function selectedThreadIdFromHeaders(headers: Readonly<Record<string, string>>): string {
  const threadId = headerValue(headers, 'thread-id');
  if (threadId) return threadId;
  const requestId = headerValue(headers, 'x-client-request-id');
  if (requestId && threadToSession.has(requestId)) return requestId;

  // Standalone web search carries its thread in turn metadata, not thread-id.
  // Only registered threads may select a session's Provider route.
  const turnMetadata = headerValue(headers, 'x-codex-turn-metadata');
  if (turnMetadata) {
    try {
      const metadata: unknown = JSON.parse(turnMetadata);
      if (isPlainObject(metadata) && typeof metadata.thread_id === 'string'
        && threadToSession.has(metadata.thread_id)) {
        return metadata.thread_id;
      }
    } catch {
      // Malformed optional metadata retains the legacy request-id fallback.
    }
  }
  return requestId || 'unknown';
}

function guardianParentThreadIdFromHeaders(
  headers: Readonly<Record<string, string>>,
): string {
  if (headerValue(headers, 'x-openai-subagent').toLowerCase() !== CODEX_GUARDIAN_SUBAGENT) {
    return '';
  }
  return headerValue(headers, 'x-codex-parent-thread-id');
}

function isCollabSpawnRequest(headers: Readonly<Record<string, string>>): boolean {
  return headerValue(headers, 'x-openai-subagent').toLowerCase() === CODEX_COLLAB_SPAWN_SUBAGENT;
}

function sessionIdFromHeaders(
  headers: Readonly<Record<string, string>>,
): string | undefined {
  const parentThreadId = guardianParentThreadIdFromHeaders(headers);
  if (parentThreadId) return threadToSession.get(parentThreadId);

  const collabSpawn = isCollabSpawnRequest(headers);
  const selectedThreadId = collabSpawn
    ? headerValue(headers, 'thread-id')
    : selectedThreadIdFromHeaders(headers);
  const existingSessionId = threadToSession.get(selectedThreadId);
  if (existingSessionId) return existingSessionId;

  // Codex can send a spawned child's first request before thread/started reaches
  // the host. Only that explicit spawn request may lazily inherit its parent;
  // request ids and unrelated parent headers are not stable thread identities.
  if (!collabSpawn) {
    return undefined;
  }
  const childThreadId = selectedThreadId;
  const collabParentThreadId = headerValue(headers, 'x-codex-parent-thread-id');
  if (!childThreadId || !collabParentThreadId) return undefined;

  registerChildThread(collabParentThreadId, childThreadId);
  return threadToSession.get(childThreadId);
}

function subagentRouteFromHeaders(
  headers: Readonly<Record<string, string>>,
): CodexSubagentRouteSnapshot | undefined {
  // Guardian / review 等 Codex 内部审核线程有自己的模型路由。新版 app-server 可能先以
  // 通用 descendant thread/started 暴露它们，导致内存里暂时继承了父线程快照；请求头
  // 身份是最终事实。非空 subagent 身份只有 collab_spawn 属于用户配置的 Subagent。
  const subagentKind = headerValue(headers, 'x-openai-subagent').toLowerCase();
  if (subagentKind && subagentKind !== CODEX_COLLAB_SPAWN_SUBAGENT) return undefined;
  const threadId = selectedThreadIdFromHeaders(headers);
  if (threadId === 'unknown') return undefined;
  return subagentRouteByThread.get(threadId);
}

function smartSubagentRouteFromHeaders(
  headers: Readonly<Record<string, string>>,
  requestedModel: string,
): CodexSubagentRouteSnapshot | undefined {
  if (!requestedModel || !isCollabSpawnRequest(headers)) return undefined;
  const threadId = selectedThreadIdFromHeaders(headers);
  if (threadId === 'unknown') return undefined;
  const route = smartSubagentRoutesByThread.get(threadId)?.get(requestedModel);
  if (route) subagentRouteByThread.set(threadId, route);
  return route;
}

/**
 * Resolve only the independent Subagent route carried by this WS upgrade.
 *
 * A registered child already owns a frozen route snapshot. Its first
 * collab_spawn upgrade can race thread/started; when the handshake already
 * carries a real child thread id, bind it before returning 426 so Codex's HTTP
 * fallback can still resolve the frozen route if it omits parent metadata.
 */
function subagentRouteForWebSocketUpgrade(
  headers: Readonly<Record<string, string>>,
): CodexSubagentRouteSnapshot | undefined {
  const registeredRoute = subagentRouteFromHeaders(headers);
  if (registeredRoute) return registeredRoute;
  if (!isCollabSpawnRequest(headers)) return undefined;

  const parentThreadId = headerValue(headers, 'x-codex-parent-thread-id');
  if (!parentThreadId) return undefined;
  const inheritedRoute = subagentRouteByThread.get(parentThreadId)
    ?? subagentRouteByParentThread.get(parentThreadId);
  if (!inheritedRoute) return undefined;

  const childThreadId = headerValue(headers, 'thread-id');
  if (childThreadId) {
    registerChildThread(parentThreadId, childThreadId);
    return subagentRouteByThread.get(childThreadId) ?? inheritedRoute;
  }
  return inheritedRoute;
}

function providerContextForRequest(
  headers: Readonly<Record<string, string>>,
  requestModel: string,
): ProviderRequestContext {
  const sessionId = sessionIdFromHeaders(headers);
  // The first collab_spawn request may arrive before thread/started. Resolve
  // the session first so lazy child registration can inherit the route snapshot
  // before request compatibility transforms inspect the effective Provider.
  const subagentRoute = subagentRouteFromHeaders(headers);
  if (subagentRoute) {
    return {
      sessionId,
      providerId: subagentRoute.providerId,
      catalogModel: subagentRoute.catalogModel,
      subagentRoute,
    };
  }
  return {
    sessionId,
    providerId: readPoolExecutionRoute(sessionId)?.connectionId ?? (sessionId ? getSessionProvider(sessionId) : null),
    catalogModel: requestModel,
  };
}

/**
 * 网关折扣命名空间判定：`openai-codex/` 与 `codex/` 都是 Gateway wire model 的档位标识，
 * 请求必须送往网关换 key，且转发时原样保留。它不是 Codex 运行时 slug，也不参与 spawn_agent。
 */
function gatewayProviderIdForRewrittenModel(model: string): string | null {
  return isCodexGatewayWireModel(model) ? 'xd' : null;
}

/** Applies the locked Subagent effort while preserving unrelated reasoning fields. */
function applyReasoningEffortOverride(
  body: Record<string, unknown>,
  reasoningEffort: CodexSubagentRouteSnapshot['reasoningEffort'] | undefined,
): Record<string, unknown> {
  if (reasoningEffort === undefined) return body;
  if (reasoningEffort !== null) {
    return {
      ...body,
      reasoning: isPlainObject(body.reasoning)
        ? { ...body.reasoning, effort: reasoningEffort }
        : { effort: reasoningEffort },
    };
  }
  if (!isPlainObject(body.reasoning) || !Object.hasOwn(body.reasoning, 'effort')) {
    return body;
  }
  const reasoning = { ...body.reasoning };
  delete reasoning.effort;
  const next = { ...body };
  if (Object.keys(reasoning).length > 0) next.reasoning = reasoning;
  else delete next.reasoning;
  return next;
}

/** Saved harness preferences are not a capability declaration for this route. */
function reconcileProviderReasoningEffort(
  body: Record<string, unknown>,
  providerId: string,
  modelId: string,
): Record<string, unknown> {
  const model = getActiveCatalog().providers.find(provider => provider.id === providerId)
    ?.models.codex?.find(candidate => candidate.id === modelId);
  // A missing row is unknown capability, including models removed since a task was saved.
  // Never retain a saved effort or borrow another provider's declaration in that case.
  return reconcileResponsesReasoningEffort(body, model?.efforts ?? []);
}

function reconcileResponsesReasoningEffort(
  body: Record<string, unknown>,
  efforts: readonly Effort[],
): Record<string, unknown> {
  if (!isPlainObject(body.reasoning) || !Object.hasOwn(body.reasoning, 'effort')) return body;
  const effort = reconcileOutboundReasoningEffort(body.reasoning.effort, efforts);
  return effort === body.reasoning.effort ? body : applyReasoningEffortOverride(body, effort ?? null);
}

/**
 * 父任务存的是原生档位，出站前要先换成目标模型真正会发出的 HTTP 档。
 * 收敛口径与 createProviderModelRewriteTransform 用的 reconcileOutboundReasoningEffort 相同：
 * 目录声明了能力就按能力收敛（xhigh 落到只支持 low/high 的模型上是 high，
 * ultra 不在声明里就落到最高兼容档）。目录没声明能力时原样保留，不猜。
 */
function httpEffortForRoute(
  route: CodexSubagentRouteSnapshot,
): CodexSubagentRouteSnapshot['reasoningEffort'] | undefined {
  if (route.reasoningEffort === undefined) return undefined;
  const model = getActiveCatalog().providers.find(provider => provider.id === route.providerId)
    ?.models.codex?.find(candidate => candidate.id === route.catalogModel);
  const efforts = model?.efforts ?? [];
  if (efforts.length === 0) return route.reasoningEffort;
  const resolved = reconcileOutboundReasoningEffort(route.reasoningEffort, efforts);
  return resolved ?? null;
}

function observedReasoningEffort(body: Record<string, unknown>): string | undefined {
  if (!isPlainObject(body.reasoning) || typeof body.reasoning.effort !== 'string') {
    return undefined;
  }
  return body.reasoning.effort;
}

function recordObservedSubagentIdentity(
  headers: Readonly<Record<string, string>>,
  model: string,
  reasoningEffort?: string,
): void {
  if (!model || !isCollabSpawnRequest(headers)) return;
  const threadId = selectedThreadIdFromHeaders(headers);
  if (threadId === 'unknown') return;
  observedSubagentIdentityByThread.set(threadId, {
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
}

/**
 * 观察点必须落在整条出站链之后。前面的强制路由会先盖上父任务存档档位
 * （例如 xhigh），createProviderModelRewriteTransform 才按目标模型能力
 * 收敛成真正发出去的档。卡片读的是这份观察值，记早了就会展示模型没跑过的档。
 */
function createObservedSubagentIdentityTransform(): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body) || typeof body.model !== 'string') return null;
    recordObservedSubagentIdentity(
      ctx.headers,
      body.model,
      observedReasoningEffort(body),
    );
    return null;
  };
}

function getObservedCodexSubagentIdentity(
  childThreadId: string,
): CodexObservedSubagentIdentity | undefined {
  return observedSubagentIdentityByThread.get(childThreadId);
}

/**
 * Codex Subagent 请求的统一路由入口。旧固定路由按冻结快照替换模型；智能调配按
 * Codex 在 spawn_agent 中实际选出的 model 查 Provider。必须放在 Provider 兼容层之前，
 * 身份记录则等整条出站链收敛后再做（createObservedSubagentIdentityTransform）。
 */
function createForcedSubagentRequestTransform(): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body)) return null;
    // 先触发首个 collab_spawn 的懒血缘登记，再读取子线程冻结路由。
    sessionIdFromHeaders(ctx.headers);
    const requestedModel = typeof body.model === 'string' ? body.model : '';
    const route = subagentRouteFromHeaders(ctx.headers)
      ?? smartSubagentRouteFromHeaders(ctx.headers, requestedModel);
    if (!route) return null;
    const next: Record<string, unknown> = {
      ...body,
      model: route.catalogModel,
    };
    // 父档位先按目标模型能力收敛成真正会发出的 HTTP 档，再盖到子请求上。
    // 同供应商也要盖：spawn_agent 选的 low 不是父任务存的 high。
    // ultra 在这里已经变成最高兼容档，不会再被字面写回。
    return applyReasoningEffortOverride(next, httpEffortForRoute(route));
  };
}

function unresolvedCollabSpawnRouteDecision(): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({
        error: {
          type: 'server_error',
          code: CODEX_COLLAB_ROUTE_UNAVAILABLE_CODE,
          message: 'Cindy could not resolve the parent Provider route for this spawned Codex agent.',
        },
      }));
    },
  };
}

function safeDumpName(threadId: string): string {
  return threadId.replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown';
}

function writeTransformedBodyDump(ctx: RequestTransformCtx, body: unknown): void {
  const logDir = getLogDir();
  if (!logDir) {
    log.warn('codex proxy transformed body dump skipped because log dir is not initialized');
    return;
  }

  const threadId = selectedThreadIdFromHeaders(ctx.headers);
  dumpSeq += 1;
  const seq = dumpSeq;
  const dumpDir = path.join(logDir, 'codex-proxy-dumps');
  const dumpPath = path.join(dumpDir, `${safeDumpName(threadId)}-${String(seq).padStart(6, '0')}.json`);

  try {
    fs.mkdirSync(dumpDir, { recursive: true });
    fs.writeFileSync(
      dumpPath,
      JSON.stringify({
        seq,
        threadId,
        method: ctx.method,
        url: ctx.url,
        body,
      }, null, 2),
      'utf8',
    );
  } catch (err) {
    log.warn('codex proxy transformed body dump failed', {
      threadId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function createCodexTransform(): RequestTransform {
  return createInstructionsInjectionTransform({ registry, logger: log });
}

const NESTED_SUBAGENT_EXEC_GUARD =
  'IMPORTANT: The tool declarations below are nested APIs on the `tools` object, not top-level ' +
  'function tools. Never emit a direct function call named `multi_agent_v1__spawn_agent` or ' +
  '`multi_agent_v2__spawn_agent`. Invoke it only inside this `exec` tool as JavaScript, for ' +
  'example `const result = await tools.multi_agent_v1__spawn_agent({...}); text(JSON.stringify(result));`.\n\n';

function threadHasLockedSubagentRoute(
  headers: Readonly<Record<string, string>>,
): boolean {
  const subagentKind = headerValue(headers, 'x-openai-subagent').toLowerCase();
  if (subagentKind && subagentKind !== CODEX_COLLAB_SPAWN_SUBAGENT) return false;
  const threadId = selectedThreadIdFromHeaders(headers);
  if (threadId === 'unknown') return false;
  return subagentRouteByParentThread.has(threadId) || subagentRouteByThread.has(threadId);
}

/**
 * Third-party Responses models sometimes copy a nested tool name out of the `exec` description
 * and emit it as a top-level function call. Codex rejects that shape as `unsupported call` before
 * the Subagent can start. A locked route is the only Cindy-owned path that promises this feature,
 * so reinforce the existing exec contract there without changing global agent instructions.
 */
function createLockedSubagentExecGuardTransform(): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body) || !threadHasLockedSubagentRoute(ctx.headers)) return null;
    if (!Array.isArray(body.tools)) return null;

    let changed = false;
    const tools = body.tools.map((tool) => {
      if (!isPlainObject(tool) || tool.type !== 'custom' || tool.name !== 'exec') return tool;
      const description = typeof tool.description === 'string' ? tool.description : '';
      if (
        description.startsWith(NESTED_SUBAGENT_EXEC_GUARD)
        || (
          !description.includes('multi_agent_v1__spawn_agent')
          && !description.includes('multi_agent_v2__spawn_agent')
        )
      ) return tool;
      changed = true;
      return {
        ...tool,
        description: `${NESTED_SUBAGENT_EXEC_GUARD}${description}`,
      };
    });
    return changed ? { ...body, tools } : null;
  };
}

function sessionUsesNativeOpenAIReviewer(
  sessionId: string,
  model: string,
  authInjection: CodexProxyAuthInjection,
): boolean {
  const explicitProviderId = getSessionProvider(sessionId);
  if (explicitProviderId) return explicitProviderId === 'openai';

  const inferredProviderId = inferProviderIdForModel(model, 'codex');
  if (inferredProviderId) return inferredProviderId === 'openai';

  // An unscoped model inherits the app-server's spawn credential. Namespaced
  // models are never treated as native OpenAI merely because a superset OAuth
  // host happens to serve the session.
  if (
    gatewayProviderIdForRewrittenModel(model) !== null ||
    model.startsWith('chatgpt/') ||
    model.startsWith('xai/')
  ) {
    return false;
  }
  return authInjection === 'oauth-bearer';
}

function providerAwareGuardianReviewerModel(
  body: unknown,
  headers: Readonly<Record<string, string>>,
  authInjection: CodexProxyAuthInjection,
): string | null {
  if (!isPlainObject(body) || body.model !== CODEX_AUTO_REVIEW_MODEL) return null;
  const parentThreadId = guardianParentThreadIdFromHeaders(headers);
  if (!parentThreadId) return null;
  const sessionId = threadToSession.get(parentThreadId);
  if (!sessionId) return null;
  const mainModel = reviewerModelBySession.get(sessionId);
  if (!mainModel || mainModel === CODEX_AUTO_REVIEW_MODEL) return null;
  return sessionUsesNativeOpenAIReviewer(sessionId, mainModel, authInjection)
    ? null
    : mainModel;
}

const GUARDIAN_PROVIDER_SEARCH_TOOL_TYPES = new Set(['web_search', 'x_search']);

function providerSearchToolChoiceReferencesRemovedTool(
  toolChoice: unknown,
  tools: readonly unknown[],
): boolean {
  if (!isPlainObject(toolChoice) || typeof toolChoice.type !== 'string') return false;
  if (!GUARDIAN_PROVIDER_SEARCH_TOOL_TYPES.has(toolChoice.type)) return false;
  return !tools.some((tool) => isPlainObject(tool) && tool.type === toolChoice.type);
}

/**
 * Guardian decides whether another action may run. Provider-hosted search
 * tools must not let that reviewer initiate an unrelated upstream network
 * action with the approval context.
 */
function stripProviderSearchTools(
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (!Array.isArray(body.tools)) return body;
  const tools = body.tools.filter(
    (tool) =>
      !isPlainObject(tool) ||
      typeof tool.type !== 'string' ||
      !GUARDIAN_PROVIDER_SEARCH_TOOL_TYPES.has(tool.type),
  );
  if (tools.length === body.tools.length) return body;

  const next = { ...body };
  if (tools.length > 0) {
    next.tools = tools;
    if (providerSearchToolChoiceReferencesRemovedTool(next.tool_choice, tools)) {
      next.tool_choice = 'auto';
    }
  } else {
    delete next.tools;
    delete next.tool_choice;
    delete next.parallel_tool_calls;
  }
  return next;
}

function createProviderAwareGuardianReviewerTransform(
  frozenAuthInjection?: CodexProxyAuthInjection,
): RequestTransform {
  return (body, ctx) => {
    if (ctx.method !== 'POST' || !isPlainObject(body)) return null;
    const parentThreadId = guardianParentThreadIdFromHeaders(ctx.headers);
    const sessionId = parentThreadId ? threadToSession.get(parentThreadId) : undefined;
    const mainModel = providerAwareGuardianReviewerModel(
      body,
      ctx.headers,
      frozenAuthInjection ?? getCodexProxyAuthInjection(),
    );
    if (!parentThreadId || !sessionId || !mainModel) return null;

    log.info('routing Codex Guardian reviewer through the session provider model', {
      sessionId,
      parentThreadId,
      fromModel: CODEX_AUTO_REVIEW_MODEL,
      toModel: mainModel,
      providerId: getSessionProvider(sessionId),
    });
    return stripProviderSearchTools({ ...body, model: mainModel });
  };
}

/**
 * Codex Code Mode 对部分网关模型不会发出 Responses 原生搜索声明：
 * 目录里的 `supports_search_tool` / `webSearch` 能力虽为 true，但 Gateway 只看最终
 * 请求的 `tools`。插件搜索是增强项，不能作为该基础能力的前置条件，因此在明确走
 * Cindy Gateway 的 GPT-5.6 请求中补回标准 `web_search` 工具；GPT-6.1 Sol 仅在回放
 * 已完成的搜索历史时补齐声明。已有声明保持原样。
 */
function createGatewayNativeWebSearchTransform(frozenAuthInjection?: CodexProxyAuthInjection): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body) || typeof body.model !== 'string') return null;
    if (guardianParentThreadIdFromHeaders(ctx.headers)) return null;
    const path = ctx.url.split('?', 1)[0] ?? ctx.url;
    if (ctx.method !== 'POST' || (!path.endsWith('/responses') && path !== '/responses')) return null;

    const requestModel = body.model;
    const providerContext = providerContextForRequest(ctx.headers, requestModel);
    const { sessionId, subagentRoute } = providerContext;
    const model = providerContext.catalogModel;
    const rewrittenGatewayProviderId = gatewayProviderIdForRewrittenModel(model);
    const routeProviderId = providerContext.providerId
      ?? inferProviderIdForModel(model, 'codex')
      ?? rewrittenGatewayProviderId;
    const gatewayModel = stripCodexGatewayWirePrefix(model);
    const replaysSearchHistory = Array.isArray(body.input) && body.input.some(
      (item) => isPlainObject(item) && item.type === 'web_search_call' && item.status === 'completed',
    );
    if (!/^gpt-5\.6(?:$|[-.])/.test(gatewayModel)
      && !(gatewayModel === 'gpt-6.1-sol' && replaysSearchHistory)) return null;

    // Match the effective auth context used by this proxy's routing transform. Another
    // app-server may change the global mode while a frozen OAuth proxy is still active.
    const authInjection = frozenAuthInjection ?? getCodexProxyAuthInjection();
    const canUseExplicitSessionRoute = Boolean(sessionId && !subagentRoute && (
      authInjection === 'oauth-bearer' ||
      isUserProviderSession(sessionId) ||
      isHostInjectedAuthSession(sessionId, 'codex')
    ));
    const explicitRouting = subagentRoute
      ? getProviderRoutingDescriptor(subagentRoute.providerId, 'codex', subagentRoute.catalogModel)
      : canUseExplicitSessionRoute && sessionId
        ? getSessionRoutingDescriptor(sessionId, 'codex', model)
        : null;
    const resolvedExplicitRoute = explicitRouting
      && sessionId
      && !subagentRoute
      && (authInjection === 'oauth-bearer' || authInjection === 'provider-oauth')
      ? resolveSessionRouteDecision(sessionId, 'codex', _readGatewayKey(), model)
      : null;
    const providerOAuthGatewayFallback = authInjection === 'provider-oauth'
      ? gatewayDefaultRouteDecision('codex', _readGatewayKey())
      : null;
    const isGatewaySession = explicitRouting
      ? explicitRouting.authStrategy === 'gateway-key' &&
        (subagentRoute
          ? _readGatewayKey() !== null
          : authInjection === 'env-key' || resolvedExplicitRoute !== null)
      // provider-oauth 的显式来源越界后，实际路由会回落默认 Gateway；没有 descriptor
      // 时也必须与 createModelRoutingTransform 保持同源。
      : rewrittenGatewayProviderId !== null ||
        authInjection === 'env-key' ||
        providerOAuthGatewayFallback !== null;
    if (!isGatewaySession) return null;

    const existingTools = Array.isArray(body.tools) ? body.tools : [];
    if (existingTools.some((tool) => isPlainObject(tool) && tool.type === 'web_search')) return null;
    return { ...body, tools: [...existingTools, { type: 'web_search' }] };
  };
}

function sessionIdFromTransformCtx(ctx: RequestTransformCtx): string | undefined {
  return sessionIdFromHeaders(ctx.headers);
}

// 通用 Chat Completions 上游(DeepSeek/GLM/Kimi 等非 OpenAI o-series)的兼容默认。
// 依据 cc-switch / opencodex 的 per-provider 处理归纳:
//   - maxTokensField='max_tokens':只有 OpenAI o-series 用 max_completion_tokens,国产厂商用 max_tokens;
//   - toolCallReasoningPlaceholder:思考模型要求 tool_call assistant 消息带非空 reasoning_content;
//   - forceAutoToolChoice:思考模型拒绝强制 tool_choice(DeepSeek reasoner)。
const CHAT_BRIDGE_DEFAULT_CAPABILITIES: ChatBridgeCapabilities = {
  developerRole: 'system',
  parallelToolCalls: true,
  maxTokensField: 'max_tokens',
  // Leave reasoning undeclared so provider policy can fill it; translator defaults to none.
  streamUsage: true,
  // Responses fields with direct Chat equivalents. Provider-specific unsupported fields can
  // be removed later when the model capability catalog becomes more granular.
  passthroughFields: [
    'temperature',
    'top_p',
    'frequency_penalty',
    'presence_penalty',
    'stop',
    'seed',
    'user',
    'metadata',
    'service_tier',
    'response_format',
    'logit_bias',
    // Token log probabilities are not restored by ChatSseTranslator yet; do not advertise
    // request passthrough until the Responses response shape is implemented.
  ],
  toolCallReasoningPlaceholder: true,
  forceAutoToolChoice: true,
};

function isGoogleGeminiChatUpstream(upstream: string): boolean {
  try {
    return new URL(upstream).hostname === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

/** 火山方舟(豆包)官方 DNS 边界:ark.<region>.volces.com(如 ark.cn-beijing.volces.com)。 */
const VOLCENGINE_ARK_CHAT_HOST_RE = /^ark\.[a-z0-9-]+\.volces\.com$/;
/** 阿里云百炼 Coding Plan / Token Plan / 按量付费官方 DNS 边界。 */
const DASHSCOPE_CODING_CHAT_HOSTS = new Set([
  'coding.dashscope.aliyuncs.com',
  'dashscope.aliyuncs.com',
  'token-plan.cn-beijing.maas.aliyuncs.com',
]);
/**
 * 豆包 Seed 系列 model id 的版本前缀:doubao-seed-<major>-<minor>-…。
 * 只放行 1.6 起的版本——Seed 品牌线从 1.6 开始原生多模态(官方 Chat Completions
 * 支持 image_url);万一上游日后出现更低版本号的 seed 变体,不被顺带放行。
 */
const DOUBAO_SEED_VERSION_RE = /^doubao-seed-(\d+)-(\d+)(?:-|$)/;

function isDoubaoVisionModel(model: string): boolean {
  const m = DOUBAO_SEED_VERSION_RE.exec(model);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 1 || (major === 1 && minor >= 6);
}

/** 已确认支持图片输入的 Qwen model id 白名单。 */
const QWEN_IMAGE_CHAT_MODELS = new Set([
  'qwen3.6-flash',
  'qwen3.6-plus',
  'qwen3.7-plus',
  'qwen3.8-flash',
  'qwen3.8-max',
  // 已下线，旧 id 由百炼路由到 qwen3.8-max；保留给存量连接。
  'qwen3.8-max-preview',
]);

function isQwenImageChatModel(model: string): boolean {
  return QWEN_IMAGE_CHAT_MODELS.has(model);
}

function rewriteChatBridgeModel(model: string, stripPrefix: string | undefined): string {
  return stripPrefix && model.startsWith(stripPrefix)
    ? model.slice(stripPrefix.length)
    : model;
} function chatBridgeSystemMessagePolicyForRoute(
  providerId: string,
  upstream: string,
): 'coalesce-leading' | undefined {
  if (providerId === 'cindy-local-ollama') return 'coalesce-leading';
  return isLoopbackChatUpstream(upstream) ? 'coalesce-leading' : undefined;
}

function isLoopbackChatUpstream(upstream: string): boolean {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    return false;
  }
  // 精确 loopback 判定(与 pi-host 同裁决):不能用 startsWith('127.'),
  // 会误伤 127.example.com 这类合法域名。URL.hostname 已去方括号。
  const host = url.hostname.toLowerCase();
  return (
    host === 'localhost' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host === '::1' ||
    host === '[::1]'
  );
} function chatBridgeCapabilitiesForRoute(
  upstream: string,
  realModel: string,
  fallback: ChatBridgeCapabilities = CHAT_BRIDGE_DEFAULT_CAPABILITIES,
  selected?: ModelInterfaceSnapshot,
): ChatBridgeCapabilities {
  let capabilities = fallback;
  if (isDeepSeekReasoningHistoryRoute(upstream, realModel)) {
    capabilities = { ...capabilities, reasoningHistoryField: 'reasoning_content' };
  }
  if (selected ? selected.api === 'openai-completions' && selected.compatibility.includes('chat-image-v1') &&
      selected.defaults.supportsImageInput === true && selected.route.baseUrl.replace(/\/+$/, '') === upstream.replace(/\/+$/, '')
    : isVerifiedImageChatRoute(upstream, realModel)) {
    capabilities = { ...capabilities, imageInput: 'image_url' };
  }
  return capabilities;
}

/**
 * DeepSeek 官方 DNS 边界(#3441):其 thinking 模式 API 要求把历史
 * reasoning_content 回传,否则复杂多轮 + 工具任务偶发
 * 400 "The `reasoning_content` in the thinking mode must be passed back"。
 * 该厂商扩展由 DeepSeek 官方文档定义,api.deepseek.com 上游确认接受;
 * 中转/未知兼容端点不放行(types.ts 边界:只有明确接受该扩展的上游才应
 * 开启,未知端点可能拒绝该字段)。判据与图片白名单同款:官方 host +
 * 上游 model 前缀,不认 provider id。
 */
const DEEPSEEK_CHAT_HOST = 'api.deepseek.com';

function isDeepSeekReasoningHistoryRoute(upstream: string, realModel: string): boolean {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.hostname.toLowerCase() !== DEEPSEEK_CHAT_HOST) return false;
  return realModel.toLowerCase().startsWith('deepseek');
}

function isVerifiedImageChatRoute(upstream: string, realModel: string): boolean {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  // Legacy callers and auxiliary requests use the same catalog bindings, without
  // restoring a parallel model allowlist. Pre-V6 servers cannot declare bindings;
  // V6 remains authoritative, including empty or retired declarations.
  const activeRegistry = getActiveCatalog().modelRegistry;
  const registry = activeRegistry && activeRegistry.schemaVersion >= 6
    ? activeRegistry : BUNDLED_CATALOG.modelRegistry;
  for (const providerId of new Set((registry?.interfaceProfiles ?? []).map(p => p.providerId))) {
    const declared = availableModelInterfaces(registry, providerId, realModel, upstream, 'codex')
      .find(p => p.api === 'openai-completions' && p.compatibility.includes('chat-image-v1'));
    if (declared && resolveModelMetadata(registry, providerId, realModel, undefined, undefined,
      'codex', undefined, undefined, undefined, declared.defaults).supportsImageInput === true) return true;
  }
  if (isDoubaoVisionModel(realModel)) return VOLCENGINE_ARK_CHAT_HOST_RE.test(host);
  if (isQwenImageChatModel(realModel)) return DASHSCOPE_CODING_CHAT_HOSTS.has(host);
  return false;
}

/**
 * Chat bridge 上游只收 host 明确构造的 header。绝不把 Codex/ChatGPT 请求 header
 * 原样透传，防止账号 id、OpenAI OAuth bearer 或内部 session 元数据泄漏给第三方。
 */
function needsCopilotOAuthDefaults(model: CatalogModel | undefined, routing: RoutingDescriptor): boolean {
  if (model?.catalogPresetId !== 'github-copilot' || routing.authStrategy !== 'oauth-token' || !copilotModelsUrl(routing.upstream)) return false;
  return model.api === 'openai-responses' || model.api === 'openai-completions' || model.api === 'anthropic-messages';
}

function needsNativeBridge(model: CatalogModel | undefined, routing: RoutingDescriptor | null | undefined): boolean {
  return !!model?.api && (model.api !== 'openai-responses' || !!routing &&
    requiresNativeProviderAuth(invocationModelRecord(model, routing.upstream)));
}

function createChatBridgeDecision(
  route: Awaited<ReturnType<typeof resolveSessionRoute>>,
  instructions: string | undefined,
  wireModel: string,
  requestModelOverride?: string,
  reasoningEffortOverride?: CodexSubagentRouteSnapshot['reasoningEffort'],
  downshift?: DownshiftRequest,
  sessionId?: string,
): RoutingDecision | null {
  if (!route) return null;
  const catalogNativeModel = getActiveCatalog().providers.find(p => p.id === route.providerId)?.models.codex?.find(m => m.id === (requestModelOverride ?? wireModel));
  const nativeModel = catalogNativeModel && modelWithInterface(catalogNativeModel, route.routing.modelInterface);
  if (route.routing.wireProtocol !== 'openai-chat' && !nativeModel?.api) return null;
  const { headers } = buildLocalHandlerHeaders(route, 'codex');
  const stripPrefix = route.routing.modelIdRewrite?.stripPrefix;
  const realModel = route.routing.modelInterface?.wireModelId ?? rewriteChatBridgeModel(wireModel, stripPrefix);
  // localHandler 绕过 proxy 的 responseObserver,自定义(user/organization)供应商的上游错误不会被
  // createProviderUpstreamErrorObserver 看到。这里显式把非 2xx 上游错误喂回同一广播通道,
  // 让 Chat 桥接会话与透明自定义供应商一样弹结构化 providerError.* 提示。内置来源不广播
  // (与 observer 的 custom-routed 语义一致)。
  const providerId = route.providerId;
  const baseCapabilities: ChatBridgeCapabilities = isGoogleGeminiChatUpstream(
    route.routing.upstream,
  )
    ? {
        ...CHAT_BRIDGE_DEFAULT_CAPABILITIES,
        // Gemini 的 OpenAI 兼容层原生理解 reasoning_effort 和具名 tool choice；同时不需要
        // DeepSeek/Kimi 的 reasoning_content 占位。工具回放则必须带 Google thought signature。
        reasoningField: 'reasoning_effort',
        toolCallReasoningPlaceholder: false,
        forceAutoToolChoice: false,
        googleThoughtSignaturePlaceholder: true,
    }
    : CHAT_BRIDGE_DEFAULT_CAPABILITIES;
  const routedCapabilities = chatBridgeCapabilitiesForRoute(
    route.routing.upstream,
    realModel,
    baseCapabilities,
    route.routing.modelInterface,
  );
  const systemMessagePolicy = chatBridgeSystemMessagePolicyForRoute(
    route.providerId,
    route.routing.upstream,
  );
  const capabilities = systemMessagePolicy
    ? { ...routedCapabilities, systemMessagePolicy }
    : routedCapabilities;
  const onUpstreamError = bridgeUpstreamErrorObserver(route, downshift, sessionId);
  const handler = createResponsesChatHandler({
    upstreamBase: route.routing.upstream,
    ...(route.routing.requestPath ? { chatCompletionsPath: route.routing.requestPath } : {}),
    buildHeaders: async () => headers,
    rewriteModel: (model: string) => route.routing.modelInterface?.wireModelId ?? rewriteChatBridgeModel(model, stripPrefix),
    capabilities,
    ...(onUpstreamError ? { onUpstreamError } : {}),
    // localHandler 分支的上游请求由 chat bridge 自己发,绕开了 compat-proxy 转发层的
    // 出站代理;显式注入代理感知 fetch(见 outbound-fetch.ts)。
  }, { logger: log, fetchImpl: outboundFetch });
  return {
    localHandler: ({ rawBody, parsedBody, ctx, res }) => {
      let body = prepareLocalBridgeBody({
        rawBody,
        parsedBody,
        instructions,
        requestModelOverride,
        reasoningEffortOverride,
        bridge: 'chat',
        providerId,
        upstreamBase: route.routing.upstream,
        headers: ctx?.headers,
      });
      // 只把入站头快照交给 bridge 解析稳定会话 ID(→ x-opencode-session,#4073);bridge 不透传
      // 这些头,凭证与 Codex 账号头仍由 buildLocalHandlerHeaders 的隔离边界管。
      // ctx 在生产路径恒有;既有测试与旧调用方可能省略,按「无入站头」处理即不附加会话头。
      const actualModel = route.routing.modelInterface?.wireModelId ?? (isPlainObject(body) && typeof body.model === 'string'
        ? rewriteChatBridgeModel(body.model, stripPrefix) : realModel);
      const catalogSelected = getActiveCatalog().providers.find(p => p.id === providerId)?.models.codex?.find(m => m.id === (requestModelOverride ?? wireModel));
      const selected = catalogSelected && modelWithInterface(catalogSelected, route.routing.modelInterface);
      const standard = selected?.api ? invocationModelRecord(selected, route.routing.upstream) : !route.routing.requestPath
        ? providerModelRecord(actualModel, route.routing.upstream, 'openai-chat') : undefined;
      const upstream = standard
        ? buildRouteDecision(route.routing, null, 'codex', route.apiKey, route.oauthToken)?.upstreamOverride ?? route.routing.upstream
        : route.routing.upstream;
      // localHandler bypasses the proxy transform chain. Match the final route
      // (including a frozen child's model) before either Chat serializer runs.
      const usesChat = standard ? standard.execution.pi.api === 'openai-completions' : route.routing.wireProtocol === 'openai-chat';
      if (usesChat && isPlainObject(body) && ctx?.method === 'POST'
        && ctx.url.split('?', 1)[0]?.replace(/\/+$/, '') === '/responses') {
        body = normalizeKimiToolHistory(body, {
          harness: 'codex', protocol: 'openai-chat', upstreamBase: upstream, model: actualModel,
          authMode: route.routing.authStrategy === 'oauth-token' || route.routing.authStrategy === 'provider-oauth-header' ? 'oauth' : 'api-key',
        }) ?? body;
      }
      if (standard && isPlainObject(body)) {
        const copilotOAuth = needsCopilotOAuthDefaults(selected, route.routing);
        const providerHeaders = Object.fromEntries(Object.entries(headers).filter(([name]) =>
          !['authorization', 'x-api-key'].includes(name.toLowerCase())));
        const nativeHeaders = overrideHeadersCaseInsensitive(
          copilotOAuth ? providerHeaders : withChatBridgeUserAgent(providerHeaders),
          resolveConversationSessionHeaders(ctx?.headers),
        );
        if (standard.execution.pi.api === 'anthropic-messages' && (actualModel.endsWith('[1m]')
          || (isOfficialAnthropicUpstream(standard.upstream) && (standard.contextWindow ?? 0) >= 1_000_000))) {
          appendCommaSeparatedHeaderToken(nativeHeaders, 'anthropic-beta', 'context-1m-2025-08-07');
        }
        const nativeRow = { ...standard,
          supportsFastMode: selected?.supportsFastMode ?? standard.supportsFastMode,
        };
        const chatProfile = standard.execution.pi.api === 'openai-completions'
          ? resolveProviderCompatibilityProfile({
            harness: 'codex', protocol: 'openai-chat', upstreamBase: upstream, model: actualModel,
            authMode: route.routing.authStrategy === 'oauth-token' || route.routing.authStrategy === 'provider-oauth-header' ? 'oauth' : 'api-key',
          }) : null;
        // Kimi Code rejects developer messages. Its native SDK does not recognize
        // this endpoint; fill only the missing role capability on this Codex route.
        if ((chatProfile?.id === 'kimi' || chatProfile?.id === 'kimi-code')
          && standard.execution.pi.compat?.supportsDeveloperRole === undefined) {
          nativeRow.execution = { ...standard.execution, pi: { ...standard.execution.pi,
            compat: { ...standard.execution.pi.compat, supportsDeveloperRole: false },
          } };
        }
        const nativeFetch = createPiProviderFetch({ row: nativeRow, providerId,
          // Keep the catalog adapter while honoring the host assigned to this account.
          upstream,
          copilotOAuth,
          apiKey: nativeBridgeApiKey(headers),
          headers: nativeHeaders,
          fetchImpl: async (url, init) => {
            // The native adapter may issue another HTTP request before settling.
            if (downshift) downshift.transport = undefined;
            const response = await outboundFetch(url, init);
            if (!response.ok && onUpstreamError
              && (isDownshiftDenialStatus(response.status) || isCustomRoutedProvider({ source: route.providerSource }))) {
              const body = await readBoundedResponseText(response.clone());
              onUpstreamError({ status: response.status, body });
            }
            return response;
          },
        });
        return handlePiProviderRequest(nativeFetch, { ...body, model: actualModel } as import('@cindy/responses-chat-bridge').ResponsesRequest, res);
      }
      return handler.handle({ parsedBody: body, res, requestHeaders: ctx?.headers });
    },
  };
}

/**
 * localHandler runs before the shared request transform chain. Keep the preprocessing
 * needed by every Responses bridge in one place so adding another wire adapter cannot
 * accidentally lose product instructions or cross-provider encrypted-history recovery.
 */
function prepareLocalBridgeBody(opts: PrepareLocalBridgeBodyOptions): unknown {
  let body = opts.parsedBody;
  const strippedBody = stripImageGenerationItemsWithoutIdFromBody(opts.rawBody);
  if (strippedBody) {
    try {
      body = JSON.parse(strippedBody.toString('utf8'));
    } catch {
      // Keep the already parsed body if the defensive strip result cannot be parsed.
    }
  }
  // Chat Completions has no Responses-native search tool. Codex can attach it
  // automatically even for an ordinary turn, so remove it before translating
  // a provider-routed chat request instead of failing the entire request.
  if (isPlainObject(body) && (opts.requestModelOverride || opts.bridge === 'chat')) {
    body = stripProviderSearchTools({
      ...body,
      ...(opts.requestModelOverride ? { model: opts.requestModelOverride } : {}),
    });
  }
  if (isPlainObject(body)) {
    body = applyReasoningEffortOverride(body, opts.reasoningEffortOverride);
    if (isPlainObject(body) && typeof body.model === 'string') {
      body = reconcileProviderReasoningEffort(body, opts.providerId, body.model);
    }
  }
  // 本地桥不走共享 transform 链，档位收敛完就在这里记。卡片读到的是桥真正发出去的档。
  if (isPlainObject(body) && typeof body.model === 'string' && opts.headers) {
    recordObservedSubagentIdentity(
      opts.headers,
      body.model,
      observedReasoningEffort(body),
    );
  }
  if (opts.instructions && isPlainObject(body)) {
    const existing = body.instructions;
    const existingText = Array.isArray(existing)
      ? existing.map((part) => {
        if (!isPlainObject(part) || typeof part.type !== 'string') return '';
        if (
          (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text')
          && typeof part.text === 'string'
        ) {
          return part.text;
        }
        if (part.type === 'refusal' && typeof part.refusal === 'string') return part.refusal;
        return '';
      }).join('')
      : typeof existing === 'string'
        ? existing
        : '';
    body = {
      ...body,
      instructions: existingText.includes(opts.instructions)
        ? existing
        : Array.isArray(existing)
          ? [...existing, { type: 'input_text', text: `\n\n${opts.instructions}` }]
          : [existingText, opts.instructions].filter(Boolean).join('\n\n'),
    };
  }
  // Responses encrypted collaboration items cannot survive either local wire
  // bridge: Chat Completions and Anthropic Messages have no equivalent field.
  const historySafe = rewriteCrossProviderHistoryItems(body);
  if (historySafe) {
    log.info('rewrote incompatible Codex history for local bridge upstream', {
      bridge: opts.bridge,
      providerId: opts.providerId,
      upstreamBase: opts.upstreamBase,
    });
    body = historySafe;
  }
  // Runs inside the bridge, after runtime request policies and immediately
  // before Chat/Anthropic/Pi serialization. Do not request backend encryption
  // when reconstructing the reply as plaintext Responses tool calls.
  return prepareCodexPlaintextCollaborationRequest(body);
}

function rewriteAnthropicBridgeModel(model: string, stripPrefix: string | undefined): string {
  const stripped = stripPrefix && model.startsWith(stripPrefix) ? model.slice(stripPrefix.length) : model;
  return stripped.replace(/\[1m\]$/, '');
}

function isOfficialAnthropicUpstream(value: string): boolean {
  try {
    return new URL(value).hostname.toLowerCase() === 'api.anthropic.com';
  } catch {
    return false;
  }
}

function anthropicBridgeUpstreamBase(
  route: NonNullable<Awaited<ReturnType<typeof resolveSessionRoute>>>,
): string {
  const isXdGatewayBridge =
    route.providerId === 'xd' && route.routing.authStrategy === 'gateway-key';
  return isXdGatewayBridge
    ? claudeUpstreamEndpoint().trim()
    : route.routing.upstream;
}

function appendCommaSeparatedHeaderToken(
  headers: Record<string, string>,
  name: string,
  token: string,
): void {
  const existingName = Object.keys(headers).find((candidate) => (
    candidate.toLowerCase() === name.toLowerCase()
  ));
  const existing = existingName ? headers[existingName] : '';
  const values = existing
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (!values.includes(token)) values.push(token);
  if (existingName && existingName !== name) delete headers[existingName];
  headers[name] = values.join(',');
}

/**
 * Responses → Anthropic Messages local bridge. The bridge owns both request and
 * response translation; this host layer only resolves the selected provider, supplies
 * provider-owned credentials, and restores preprocessing skipped by localHandler.
 */
/**
 * Claude 订阅只供内置 Claude Code CLI 用它自己的登录使用,Codex 不得借用。目录已不向 Codex
 * 提供 Claude 订阅;旧会话 / 远端目录残留的选择在本地明确拒绝,绝不回落到默认上游
 * (否则会按 ChatGPT 订阅或网关另行计费)。
 */
function claudeSubscriptionCodexRefusalDecision(): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({
        error: {
          type: 'permission_error',
          code: 'anthropic_subscription_claude_code_only',
          message: 'Claude subscriptions are only available in Claude Code. Choose another model for Codex.',
        },
      }));
    },
  };
}

function createAnthropicBridgeDecision(
  route: Awaited<ReturnType<typeof resolveSessionRoute>>,
  instructions: string | undefined,
  wireModel: string,
  requestModelOverride?: string,
  reasoningEffortOverride?: CodexSubagentRouteSnapshot['reasoningEffort'],
  downshift?: DownshiftRequest,
  sessionId?: string,
): RoutingDecision | null {
  if (!route || route.routing.wireProtocol !== 'anthropic-messages') return null;
  const isXdGatewayBridge =
    route.providerId === 'xd' && route.routing.authStrategy === 'gateway-key';
  const gatewayKey = isXdGatewayBridge ? _readGatewayKey() : null;
  const upstreamBase = anthropicBridgeUpstreamBase(route);
  if (isXdGatewayBridge && (!gatewayKey || !upstreamBase)) {
    return {
      localHandler: async ({ res }) => {
        res.writeHead(503, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({
          error: {
            type: 'authentication_error',
            code: 'cindy_gateway_credentials_unavailable',
            message: 'Cindy AI credentials are not ready for this bridged model.',
          },
        }));
      },
    };
  }
  if (isClaudeSubscriptionProviderId(route.providerId)) return claudeSubscriptionCodexRefusalDecision();
  const usesProviderOAuth = route.routing.authStrategy === 'provider-oauth-header';
  const buildProviderHeaders = (token: string | null): Record<string, string> => {
    const { headers: baseHeaders } = buildLocalHandlerHeaders(
      token === route.oauthToken ? route : { ...route, oauthToken: token },
      'codex',
    );
    const headers = { ...baseHeaders };
    if (route.routing.authStrategy === 'api-key-header') {
      if (route.apiKey) {
        headers['x-api-key'] = route.apiKey;
      } else if (!headerValue(headers, 'x-api-key')) {
        headers['x-api-key'] = 'cindy-missing-custom-provider-api-key';
      }
    } else if (isXdGatewayBridge && gatewayKey) {
      // 上游 wire 是 Anthropic Messages，复用 Claude Code 的网关鉴权形态；同时覆盖
      // Authorization，确保 Codex/ChatGPT bearer 永远不会离开本机。
      headers['x-api-key'] = gatewayKey;
      headers.authorization = `Bearer ${gatewayKey}`;
    } else if (route.routing.authStrategy === 'none') {
      delete headers.authorization;
      delete headers['x-api-key'];
    }
    const catalogContextWindow = getCatalogModelContextWindow(
      providerId,
      'codex',
      wireModel,
      stripPrefix,
    );
    if (
      wireModel.endsWith('[1m]')
      || (
        isOfficialAnthropicUpstream(upstreamBase)
        && catalogContextWindow !== null
        && catalogContextWindow >= 1_000_000
      )
    ) {
      appendCommaSeparatedHeaderToken(
        headers,
        'anthropic-beta',
        'context-1m-2025-08-07',
      );
    }
    return headers;
  };
  const providerId = route.providerId;
  const stripPrefix = route.routing.modelIdRewrite?.stripPrefix;
  const supportsPromptCaching =
    isXdGatewayBridge || isOfficialAnthropicUpstream(upstreamBase);
  const onUpstreamError = bridgeUpstreamErrorObserver(route, downshift, sessionId);
  const handler = createResponsesAnthropicHandler({
    upstreamBase,
    ...(route.routing.requestPath ? { requestPath: route.routing.requestPath } : {}),
    authMode: 'api-key',
    buildHeaders: async () => buildProviderHeaders(route.oauthToken),
    ...(usesProviderOAuth
      ? {
          refreshHeaders: async ({
            requestHeaders,
          }: {
            status: 401 | 403;
            body: string;
            requestHeaders: Readonly<Record<string, string>>;
          }) => {
            const authorization = headerValue(requestHeaders, 'authorization');
            const staleToken = authorization?.replace(/^Bearer\s+/i, '');
            const token = await readProviderOAuthToken(providerId, 'codex', {
              forceRefresh: true,
              ...(staleToken ? { staleToken } : {}),
            });
            return token ? buildProviderHeaders(token) : null;
          },
        }
      : {}),
    rewriteModel: (model) => rewriteAnthropicBridgeModel(model, stripPrefix),
    promptCaching: supportsPromptCaching,
    automaticPromptCaching: isOfficialAnthropicUpstream(upstreamBase),
    strictTools: isOfficialAnthropicUpstream(upstreamBase),
    supportsThinking: isOfficialAnthropicUpstream(upstreamBase) || isXdGatewayBridge
      ? undefined
      : () => false,
    supportsAdaptiveThinking: isOfficialAnthropicUpstream(upstreamBase) || isXdGatewayBridge
      ? undefined
      : () => false,
    imageCodec: desktopAnthropicImageCodec,
    ...(onUpstreamError ? { onUpstreamError } : {}),
  }, {
    logger: log,
    fetchImpl: outboundFetch,
  });
  return {
    localHandler: ({ rawBody, parsedBody, ctx, res }) => {
      const body = prepareLocalBridgeBody({
        rawBody,
        parsedBody,
        instructions,
        requestModelOverride,
        reasoningEffortOverride,
        bridge: 'anthropic',
        providerId,
        upstreamBase,
        headers: ctx?.headers,
      });
      return handler.handle({ parsedBody: body, ctx, res });
    },
  };
}

function createLocalBridgeDecision(
  route: Awaited<ReturnType<typeof resolveSessionRoute>>,
  instructions: string | undefined,
  wireModel: string,
  requestModelOverride: string | undefined,
  ctx: RequestTransformCtx,
  reasoningEffortOverride?: CodexSubagentRouteSnapshot['reasoningEffort'],
): RoutingDecision | null {
  if (!route) return null;
  const threadId = selectedThreadIdFromHeaders(ctx.headers);
  const sessionId = sessionIdFromHeaders(ctx.headers);
  const downshift = downshiftByRequestHeaders.get(ctx.headers);
  const catalogNativeModel = getActiveCatalog().providers.find(p => p.id === route.providerId)?.models.codex?.find(m => m.id === (requestModelOverride ?? wireModel));
  const nativeModel = catalogNativeModel && modelWithInterface(catalogNativeModel, route.routing.modelInterface);
  if (route.routing.wireProtocol === 'openai-chat' || needsNativeBridge(nativeModel, route.routing)) {
    const decision = createChatBridgeDecision(
      route,
      instructions,
      wireModel,
      requestModelOverride,
      reasoningEffortOverride,
      downshift,
      sessionId,
    );
    if (decision) {
      recordCodexThreadUpstreamForDiagnostics(threadId, route.routing.upstream);
    }
    return decision;
  }
  if (route.routing.wireProtocol === 'anthropic-messages') {
    const decision = createAnthropicBridgeDecision(
      route,
      instructions,
      wireModel,
      requestModelOverride,
      reasoningEffortOverride,
      downshift,
      sessionId,
    );
    if (decision) {
      recordCodexThreadUpstreamForDiagnostics(
        threadId,
        anthropicBridgeUpstreamBase(route),
      );
    }
    return decision;
  }
  return null;
}

function moveInstructionsIntoInput(body: Record<string, unknown>): Record<string, unknown> | null {
  const instructions = body.instructions;
  if (typeof instructions !== 'string' || instructions.length === 0) return null;
  // xAI Responses examples/API schema carry system prompt through input messages, not top-level instructions.
  const systemMessage = { type: 'message', role: 'system', content: instructions };
  const next: Record<string, unknown> = { ...body };
  delete next.instructions;

  if (Array.isArray(body.input)) {
    next.input = [systemMessage, ...body.input];
    return next;
  }
  if (typeof body.input === 'string') {
    next.input = [systemMessage, { role: 'user', content: body.input }];
    return next;
  }
  if (body.input === undefined || body.input === null) {
    next.input = [systemMessage];
    return next;
  }
  log.warn('xAI Codex request has non-standard input while moving instructions', {
    inputType: typeof body.input,
  });
  next.input = [systemMessage, body.input];
  return next;
}

function xaiRealModelId(model: unknown): string | null {
  if (typeof model !== 'string' || model.length === 0) return null;
  return model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model;
}

/**
 * xAI 系 provider 判定:first-party `xai`,以及「设置 → 添加 xAI 账号」接入的独立账号
 * (目录里 id 各不相同、`auth.native === 'xai'`,与 `providerCatalogId` 同源)。
 * 返回实际账号 provider id,供路由归属与目录能力查询按该账号解析;非 xAI 系返回 null。
 */
function xaiCompatProviderId(providerId: string | null | undefined): string | null {
  if (!providerId) return null;
  const provider = getActiveCatalog().providers.find((candidate) => candidate.id === providerId);
  if (!provider) return providerId === 'xai' ? providerId : null;
  return providerCatalogId(provider) === 'xai' ? providerId : null;
} function resolveXaiCodexCatalogModel(
  providers: ReadonlyArray<Pick<Provider, 'id' | 'models'>>,
  providerId: string,
  namespacedModel: string,
): CatalogModel | undefined {
  const findModel = (id: string) =>
    (providers.find((provider) => provider.id === id)?.models.codex ?? []).find(
      (candidate) => candidate.id === namespacedModel,
    );
  return findModel(providerId) ?? (providerId === 'xai' ? undefined : findModel('xai'));
}

function supportsXaiReasoning(model: string | null, providerId: string = 'xai'): boolean {
  if (!model) return true;
  const catalogModel = resolveXaiCodexCatalogModel(getActiveCatalog().providers, providerId, `xai/${model}`);
  return (catalogModel?.efforts.length ?? 0) > 0;
}

function stripUnsupportedXaiReasoning(
  body: Record<string, unknown>,
  providerId: string = 'xai',
): Record<string, unknown> | null {
  if (supportsXaiReasoning(xaiRealModelId(body.model), providerId)) return null;

  let changed = false;
  const next: Record<string, unknown> = { ...body };
  if ('reasoning' in next) {
    delete next.reasoning;
    changed = true;
  }
  return changed ? next : null;
}

/**
 * 给 xAI 会话恒定补上 xAI 的服务端搜索工具(当前是 `x_search`,Grok 原生搜 X)。
 *
 * Codex 自己只会声明 OpenAI 系的内建工具,不知道 xAI 还有 x_search;不补的话用户选了
 * Grok 也拿不到 X 的实时视野(见 xai-server-side-tools.ts)。补在**已有 tools 末尾**:
 * 位置固定 + 只由 model 决定 → 同一会话逐轮请求的 tools 列表恒定,不破坏前缀稳定性。
 * 上游已经带了同名工具(用户/Codex 自己声明过)则原样保留,不重复也不覆盖其参数。
 *
 * `tool_choice:'required'`(必须调用所提供工具之一)的处理与 bridge 侧同口径:required 作用于
 * 整个 tools 数组,附加服务端工具后模型可能用 x_search 顶替调用方强制要的 function call。
 * 这里同样**不**因此摘掉工具声明(那会让 tools 前缀在会话中途变动),而是在能精确表达时把
 * tool_choice 收窄成指名唯一那个 function;有多个 function tool 时 Responses 无法表达
 * 「required 但只限这几个」,保留 required 并接受该残余风险。
 */
function narrowXaiForcedToolChoice(
  body: Record<string, unknown>,
  tools: unknown[],
): Record<string, unknown> | null {
  if (body.tool_choice !== 'required') return null;
  const functionTools = tools.filter(
    (tool) => isPlainObject(tool) && tool.type === 'function' && typeof tool.name === 'string',
  );
  if (functionTools.length !== 1) return null;
  const only = functionTools[0] as Record<string, unknown>;
  return { ...body, tool_choice: { type: 'function', name: only.name } };
}

function ensureXaiServerSideTools(body: Record<string, unknown>): Record<string, unknown> | null {
  const realModel = xaiRealModelId(body.model);
  if (!realModel) return null;
  const serverTools = xaiServerSideTools(realModel);
  if (serverTools.length === 0) return null;
  // A cache-only web_search (external_web_access: false) must not be silently
  // upgraded to a live x_search. xAI cannot represent the prohibition, so we
  // dropped the web_search in sanitizeXaiTools; do not re-add a live search.
  if (hasCacheOnlySearchProhibition(body)) return null;

  const existing = Array.isArray(body.tools) ? body.tools : [];
  const declaredTypes = new Set(
    existing.map((tool) => (isPlainObject(tool) && typeof tool.type === 'string' ? tool.type : '')),
  );
  const missing = serverTools.filter((tool) => !declaredTypes.has(tool.type));
  // 工具已齐时仍要判 tool_choice 收窄:x_search 可能是上游自己声明的。
  const nextTools = missing.length > 0 ? [...existing, ...missing] : existing;
  const withTools = missing.length > 0 ? { ...body, tools: nextTools } : body;
  const narrowed = narrowXaiForcedToolChoice(withTools, nextTools);
  if (narrowed) return narrowed;
  return missing.length > 0 ? withTools : null;
}

/**
 * ByteDance Seed accepts standard function tools and web search. Codex also
 * emits namespaced and other built-in descriptors that Volcengine rejects
 * before the request reaches the model. Its web-search descriptor must also
 * be reduced to the standard shape: Codex's `external_web_access` extension
 * is rejected as an unknown field.
 */
function isByteDanceSeedModel(model: unknown): boolean {
  return typeof model === 'string' && (
    model.startsWith('bytedance-seed/') ||
    model.startsWith('doubao-seed-')
  );
}

function isVolcengineArkResponsesRouting(ctx: RequestTransformCtx, model: unknown): boolean {
  if (typeof model !== 'string' || model.length === 0) return false;
  const providerContext = providerContextForRequest(ctx.headers, model);
  const routing = providerContext.subagentRoute
    ? getProviderRoutingDescriptor(
        providerContext.subagentRoute.providerId,
        'codex',
        providerContext.subagentRoute.catalogModel,
      )
    : providerContext.sessionId
      ? getSessionRoutingDescriptor(providerContext.sessionId, 'codex', model)
      : null;
  if (!routing || (routing.wireProtocol ?? 'openai-responses') !== 'openai-responses') return false;

  try {
    const url = new URL(routing.upstream);
    return url.protocol === 'https:' && VOLCENGINE_ARK_CHAT_HOST_RE.test(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isByteDanceSeedRequest(
  body: Record<string, unknown>,
  ctx: RequestTransformCtx,
): boolean {
  // The catalog model uses a provider namespace, while Volcengine's native
  // model IDs use doubao-seed-* and user-defined aliases may use neither.
  // The selected official Ark Responses route is the authoritative fallback.
  return isByteDanceSeedModel(body.model) || isVolcengineArkResponsesRouting(ctx, body.model);
}

function createStrictGatewayHistoryCompatTransform(): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body) || typeof body.model !== 'string') return null;
    const routingModel = providerContextForRequest(ctx.headers, body.model).catalogModel;
    return normalizeStrictGatewayHistory(body, routingModel);
  };
}

const DEEPSEEK_V41_GATEWAY_MODEL = 'deepseek/deepseek-v4.1-flash';

/** Only the verified XD Responses route may change the order of this history. */
function isDeepSeekV41GatewayReplay(
  body: Record<string, unknown>,
  ctx: RequestTransformCtx,
  frozenAuthInjection?: CodexProxyAuthInjection,
): boolean {
  if (
    ctx.method !== 'POST' || ctx.url.split('?', 1)[0]?.replace(/\/+$/, '') !== '/responses' ||
    body.model !== DEEPSEEK_V41_GATEWAY_MODEL
  ) return false;
  const { providerId, routing, catalogModel } = responsesCompatibilityRoute(body, ctx, frozenAuthInjection);
  if (catalogModel !== DEEPSEEK_V41_GATEWAY_MODEL || providerId !== 'xd' || !routing
    || (routing.wireProtocol ?? 'openai-responses') !== 'openai-responses') return false;
  const endpoint = claudeUpstreamEndpoint().trim();
  if (!endpoint) return false;
  try {
    const expected = new URL(buildCodexGatewayBaseUrl(endpoint));
    if (expected.protocol !== 'https:' && expected.protocol !== 'http:') return false;
    // Routing preflight runs before the final upstream is selected. Once it is
    // known, only the exact dynamic XD endpoint is eligible for the rewrite.
    if (!ctx.upstreamBase) return true;
    const actual = new URL(ctx.upstreamBase);
    return actual.origin === expected.origin &&
      actual.pathname.replace(/\/+$/, '') === expected.pathname.replace(/\/+$/, '') &&
      actual.search === expected.search;
  } catch {
    return false;
  }
}

function createDeepSeekV41ReplayTransform(frozenAuthInjection?: CodexProxyAuthInjection): RequestTransform {
  const transform: RequestTransform = (body, ctx) => {
    if (!isPlainObject(body) || !ctx.upstreamBase || !isDeepSeekV41GatewayReplay(body, ctx, frozenAuthInjection)) return null;
    const result = normalizeDeepSeekV41ToolHistory(body);
    // The routing preflight normally returns a local 400 first. Fail closed if
    // another earlier transform changes a safe request into an ambiguous batch.
    if (result.kind === 'invalid') throw new Error('deepseek_tool_output_order_invalid');
    return result.kind === 'normalized' ? result.body : null;
  };
  transform.errorMode = 'reject-request';
  return transform;
}

function rejectAmbiguousDeepSeekReplay(): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        error: {
          type: 'invalid_request_error',
          code: 'deepseek_tool_output_order_invalid',
          message: 'Tool results in the conversation history are incomplete or ambiguous.',
        },
      }));
    },
  };
}

function createByteDanceSeedResponsesCompatTransform(): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body)) return null;
    if (!isByteDanceSeedRequest(body, ctx)) return null;
    let changed = false;
    let current = body;
    const withSanitizedTools = sanitizeByteDanceSeedTools(current);
    if (withSanitizedTools) {
      current = withSanitizedTools;
      changed = true;
    }
    const withNormalizedInput = normalizeByteDanceSeedInput(current);
    if (withNormalizedInput) {
      current = withNormalizedInput;
      changed = true;
    }
    const withSanitizedReasoning = sanitizeByteDanceSeedReasoning(current);
    if (withSanitizedReasoning) {
      current = withSanitizedReasoning;
      changed = true;
    }
    return changed ? current : null;
  };
}

function createXaiResponsesCompatTransform(pricing: XaiRequestPricing): RequestTransform {
  const transform: RequestTransform = (body, ctx) => {
    if (!isPlainObject(body)) return null;
    const requestModel = typeof body.model === 'string' ? body.model : '';
    const providerContext = providerContextForRequest(ctx.headers, requestModel);
    const explicitProviderId = providerContext.providerId;
    const inferredProviderId =
      explicitProviderId ?? (typeof body.model === 'string' ? inferProviderIdForModel(body.model, 'codex') : null);
    // first-party `xai` 与独立 xAI 账号(auth.native = 'xai',id 各异)都发往 api.x.ai,
    // 必须走同一套改写;只认字面量 'xai' 会让独立账号会话裸发 —— tool-less 的
    // /responses/compact 带着 tool_choice 直达上游即报「tool_choice 有、tools 为空」(#4888)。
    const xaiProviderId = xaiCompatProviderId(inferredProviderId);
    if (!xaiProviderId) return null;
    // 与路由的 scope 门同源:xai 会话里非 xai/ 前缀的请求会被 resolveSessionRouteDecision
    // 放回默认路由(ChatGPT/网关),body 不能再按 xAI 语义改写(挪 instructions / 剥
    // reasoning 会破坏默认上游的请求),transform 是否生效必须与路由是否捕获一致。
    const wireModel = providerContext.subagentRoute?.catalogModel
      ?? (typeof body.model === 'string' ? body.model : undefined);
    if (!providerRoutingServesWireModel(xaiProviderId, 'codex', wireModel)) return null;
    let changed = false;
    let current = moveInstructionsIntoInput(body);
    if (current) changed = true;
    else current = body;

    // Preserve tool_choice:'none' / parallel_tool_calls only when server-side
    // x_search will be re-injected afterwards. For Guardian requests and
    // cache-only search prohibitions (external_web_access:false) no x_search
    // is added, so leaving control fields on a now-empty tools list produces
    // an invalid request. Clean them instead.
    // Detect cache-only on the ORIGINAL body because sanitizeXaiTools removes
    // the web_search descriptor before we inspect the result.
    const isGuardian = Boolean(guardianParentThreadIdFromHeaders(ctx.headers));
    const realModelId = xaiRealModelId(requestModel);
    const canInjectServerTools =
      realModelId !== null && xaiServerSideTools(realModelId).length > 0;
    const willReinjectTools =
      !isGuardian && canInjectServerTools && !hasCacheOnlySearchProhibition(body);

    const withSanitizedTools = sanitizeXaiTools(current, {
      preserveNoneToolChoice: willReinjectTools,
      preserveSerialToolCalls: willReinjectTools,
    });
    if (withSanitizedTools) {
      current = withSanitizedTools;
      changed = true;
    }

    // 补服务端工具排在 sanitize 之后:先按 xAI schema 清掉 Codex 专属工具,再追加 x_search,
    // 保证注入项不会被同一轮的裁剪逻辑改形或丢掉。
    // Guardian must retain xAI's schema/input compatibility, but it must not
    // gain provider-hosted search tools while reviewing another action.
    // Cache-only search (external_web_access:false) must not silently become
    // a live x_search — skip injection on that path too.
    if (willReinjectTools) {
      const withServerSideTools = ensureXaiServerSideTools(current);
      if (withServerSideTools) {
        current = withServerSideTools;
        changed = true;
      }
    }

    const withoutUnsupportedReasoning = stripUnsupportedXaiReasoning(current, xaiProviderId);
    if (withoutUnsupportedReasoning) {
      current = withoutUnsupportedReasoning;
      changed = true;
    }

    const withNormalizedInputItems = sanitizeXaiModelInputBody(current, {
      supportsReasoning: supportsXaiReasoning(xaiRealModelId(current.model), xaiProviderId),
    });
    if (withNormalizedInputItems) {
      current = withNormalizedInputItems;
      changed = true;
    }
    const withFast = rewriteFastModel(xaiProviderId, 'codex', current, current.service_tier === 'priority');
    const sessionId = sessionIdFromHeaders(ctx.headers);
    if (sessionId && ctx.url.split('?', 1)[0]?.endsWith('/responses') && !isGuardian) {
      pricing.set(ctx.reqId, captureUsagePricing(sessionId,
        withFast && withFast.model !== current.model ? 'priority' : 'standard',
        selectedThreadIdFromHeaders(ctx.headers)));
    }
    if (withFast) { current = withFast; changed = true; }
    return changed ? current : null;
  };
  transform.onRequestSettled = reqId => { pricing.delete(reqId); };
  return transform;
}

function responsesCompatibilityRoute(
  body: Record<string, unknown>,
  ctx: RequestTransformCtx,
  frozenAuthInjection?: CodexProxyAuthInjection,
) {
  const requestModel = typeof body.model === 'string' ? body.model : '';
  const providerContext = providerContextForRequest(ctx.headers, requestModel);
  const authInjection = frozenAuthInjection ?? getCodexProxyAuthInjection();
  const implicitProviderId = inferProviderIdForModel(requestModel, 'codex');
  let routing: ReturnType<typeof getProviderRoutingDescriptor> = null;
  let providerId = providerContext.providerId;

  if (providerContext.subagentRoute) {
    routing = getProviderRoutingDescriptor(
      providerContext.subagentRoute.providerId,
      'codex',
      providerContext.subagentRoute.catalogModel,
    );
  } else if (providerContext.providerId) {
    // A built-in provider recorded on the session is not necessarily the
    // provider that receives the request. In env-key mode, for example, the
    // built-in OpenAI session still falls through to the default XD gateway.
    // Compatibility transforms must inspect that same effective route rather
    // than the session's stale provider label.
    const adopted = explicitProviderRouteIsAdopted(
      providerContext.sessionId,
      undefined,
      authInjection,
    );
    providerId = adopted ? providerContext.providerId : 'xd';
    routing = adopted
      ? getSessionRoutingDescriptor(providerContext.sessionId!, 'codex', requestModel)
      : getProviderRoutingDescriptor('xd', 'codex', requestModel);
  } else if (implicitProviderId) {
    // Only implicit provider-oauth routes are adopted without a session. A
    // user/API-key provider merely sharing a model id does not win routing.
    const inferred = getProviderRoutingDescriptor(implicitProviderId, 'codex', requestModel);
    routing = inferred?.authStrategy === 'provider-oauth-header' ? inferred : null;
    if (routing) providerId = implicitProviderId;
  }

  if (!routing) {
    // Mirror decideCodexRoute's default destination: oauth-bearer regular
    // models stay on ChatGPT, while env-key/provider-oauth and codex/* models
    // use the XD gateway's Responses compatibility contract.
    const defaultProviderId =
      authInjection === 'oauth-bearer' && gatewayProviderIdForRewrittenModel(requestModel) === null
        ? 'openai'
        : 'xd';
    routing = getProviderRoutingDescriptor(defaultProviderId, 'codex', requestModel);
    providerId = defaultProviderId;
  }

  return { routing, providerId, catalogModel: providerContext.catalogModel };
}

function responsesCompatibilityRouting(
  body: Record<string, unknown>,
  ctx: RequestTransformCtx,
  frozenAuthInjection?: CodexProxyAuthInjection,
) {
  return responsesCompatibilityRoute(body, ctx, frozenAuthInjection).routing;
}

function isXdGrokWireModel(model: string): boolean {
  return model.startsWith('x-ai/grok') || model.startsWith('x-ai-grok/grok');
}

function isXdGatewayUpstream(upstreamBase: string | undefined): boolean {
  const endpoint = claudeUpstreamEndpoint().trim();
  if (!upstreamBase || !endpoint) return false;
  try {
    const actual = new URL(upstreamBase);
    const gateway = new URL(buildCodexGatewayBaseUrl(endpoint));
    return actual.origin === gateway.origin &&
      actual.pathname.replace(/\/+$/, '') === gateway.pathname.replace(/\/+$/, '') &&
      actual.search === gateway.search;
  } catch {
    return false;
  }
}

/**
 * The XD Gateway claims this wire model for its codex routing when the active
 * catalog exposes it under `xd.models.codex`. We use the catalog membership
 * (not `providerRoutingServesWireModel`, which only consults routing
 * descriptors and is universal for `xd`) so that a non-xd provider that also
 * lists the same id stays authoritative for its own compat transform.
 *
 * When the catalog is non-authoritative (a /models fetch is pending or
 * failed), an empty codex list must NOT be used as negative evidence: an
 * implicit session still defaults to the XD Gateway, so skipping cleanup here
 * would let namespace tools reach Grok untouched and re-trigger the schema 400
 * this transform exists to prevent. In that state clean unconditionally for
 * implicit routes (PR #2444 Codex P1).
 */
function xdProviderClaimsWireModel(wireModel: string): boolean {
  if (!isXdGrokWireModel(wireModel)) return false;
  const { authoritative, models } = getXdGatewayModelAccessSnapshot();
  if (!authoritative) {
    // Negative evidence is unavailable. The env-key default route and the
    // implicit-default both resolve to XD when no provider is explicitly
    // selected, so treat an unverified grok wire model as gateway-owned.
    return true;
  }
  const xdProvider = getActiveCatalog().providers.find((provider) => provider.id === 'xd');
  if (xdProvider?.models.codex?.some((candidate) => candidate.id === wireModel)) return true;
  // Authoritative gateway snapshot may also carry wire models outside the
  // static catalog codex list.
  return models.some((m) => m.id === wireModel);
}

/**
 * The XD Gateway also exposes Grok models under the `x-ai/` namespace. They
 * stay on the gateway route (unlike the first-party `xai/` OAuth provider),
 * but the upstream Grok Responses schema still rejects Codex namespace tools.
 * Keep this transform deliberately narrow: gateway routing and the model
 * namespace must both match before applying the same tool-shape cleanup.
 */
/**
 * Whether the request's session provider route is actually adopted by the
 * router for the current auth injection. Mirrors createModelRoutingTransform's
 * canUseExplicitSessionRoute: under `env-key`, a built-in session provider
 * (e.g. the default `openai` catalog entry) is NOT adopted — the request
 * falls through decideCodexRoute/gateway default and lands on the XD gateway
 * even though the session records a providerId. Trusting that provider's
 * (universal) routing descriptor would skip Grok cleanup and let namespace
 * tools reach Grok (PR #2444 Codex P2).
 */
function explicitProviderRouteIsAdopted(
  sessionId: string | undefined,
  subagentRoute: { providerId: string } | undefined,
  authInjection: CodexProxyAuthInjection,
): boolean {
  if (subagentRoute) return true;
  if (!sessionId) return false;
  return (
    authInjection === 'oauth-bearer'
    || isUserProviderSession(sessionId)
    || isHostInjectedAuthSession(sessionId, 'codex')
  );
}

function createGatewayGrokResponsesCompatTransform(
  frozenAuthInjection?: CodexProxyAuthInjection,
): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body)) return null;
    const requestModel = typeof body.model === 'string' ? body.model : '';
    if (!isXdGrokWireModel(requestModel)) return null;
    if (ctx.upstreamBase && !isXdGatewayUpstream(ctx.upstreamBase)) return null;
    // Use providerContextForRequest so subagent-frozen routes resolve to xd
    // even when the parent session belongs to a different provider. Only
    // clean tools when the effective provider for THIS request is xd.
    const providerContext = providerContextForRequest(ctx.headers, requestModel);
    if (providerContext.providerId === 'xd') return sanitizeXaiTools(body);
    // An explicit non-xd provider owns this request only when (a) the router
    // actually adopts the session route for this auth mode, and (b) that
    // provider natively serves the wire model. A built-in `openai` session
    // under env-key is NOT adopted (the request passes through to XD), and a
    // provider-oauth xAI session with an out-of-scope `x-ai/grok*` request
    // falls back to XD via gatewayDefaultRouteDecision — in both cases the
    // namespace tools must still be cleaned (PR #2444 Codex P2).
    if (
      providerContext.providerId !== null
      && explicitProviderRouteIsAdopted(
        providerContext.sessionId,
        providerContext.subagentRoute,
        frozenAuthInjection ?? getCodexProxyAuthInjection(),
      )
      && providerRoutingServesWireModel(
        providerContext.providerId,
        'codex',
        providerContext.catalogModel ?? requestModel,
      )
    ) {
      return null;
    }
    // Implicit session (no explicit provider), or an explicit session that is
    // not adopted under the current auth mode. The request still lands on the
    // XD gateway when the xd catalog owns this wire model (env-key default
    // route, or an implicit default that resolves to xd). Clean whenever xd
    // owns the catalog entry, matching the routing scope.
    if (!xdProviderClaimsWireModel(requestModel)) return null;
    return sanitizeXaiTools(body);
  };
}

/**
 * 跨来源恢复的加密压缩历史兼容(Greptile P1, PR #265):
 *
 * 远端压缩会把早期历史替换成加密 compaction 块。ChatGPT 和走 Responses
 * 协议的版本化 GPT 模型需要原样回放；非 GPT 模型仍按既有明文占位降级。
 * 判断去向用 ctx.upstreamBase(引擎按最终路由注入),不复刻路由逻辑。
 */
const COMPACTION_UNAVAILABLE_NOTE =
  '[context note] Earlier conversation history was compacted into an encrypted snapshot by the ' +
  'previous Codex backend and is not readable on the current model provider. Treat the ' +
  'conversation from this point on as the available context; ask the user if earlier details are needed.';

function isChatGptUpstreamBase(upstreamBase: string | undefined): boolean {
  if (!upstreamBase) return false;
  try {
    return new URL(upstreamBase).hostname === new URL(CODEX_OAUTH_UPSTREAM).hostname;
  } catch {
    return false;
  }
}

const GPT_ENCRYPTED_HISTORY_MODEL_PATTERN = /(?:^|\/)gpt-\d[^/]*$/i;

/**
 * A final, versioned `gpt-<digit>*` model segment opts into the Responses
 * encrypted collaboration-history contract. Catalog namespaces (`codex/`,
 * `openai/`, or custom equivalents) are routing labels and do not affect the
 * match. Non-OpenAI families such as `gpt-oss` remain fail-closed.
 */
function isGptEncryptedHistoryModel(model: string | null | undefined): boolean {
  return GPT_ENCRYPTED_HISTORY_MODEL_PATTERN.test(model?.trim() ?? '');
}

/**
 * 把 body.input 里无法跨供应商重放的 Codex 历史降级成目标上游可接受的形态。
 * 返回 null = 无需改写。透明转发路径(transform 链)与 localHandler 路径共用。
 *
 * - 加密 compaction 仍替换成明文上下文缺失提示。
 * - 多 Agent 历史会在 agent_message.content 里夹带仅兼容 GPT Responses 上游可解的
 *   encrypted_content；ChatGPT 与 GPT API 原样透传，记录线程的身份不能证明子消息的密文来源。其它模型
 *   只删除这些嵌套密文，保留可读正文与路由元数据；若消息只剩密文则整条丢弃。
 * - reasoning.encrypted_content 不属于本故障；继续交给后续供应商兼容层判断，
 *   不在这里扩大删除面。
 */
interface CrossProviderHistoryRewriteResult {
  body: Record<string, unknown>;
  compactionItems: number;
  strippedAgentMessageEncryptedParts: number;
  droppedAgentMessages: number;
}

function rewriteCrossProviderHistoryItemsWithStats(body: unknown): CrossProviderHistoryRewriteResult | null {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return null;
  let compactionItems = 0;
  let strippedAgentMessageEncryptedParts = 0;
  let droppedAgentMessages = 0;
  const input: unknown[] = [];
  for (const item of body.input) {
    if (
      isPlainObject(item) &&
      (item.type === 'compaction' || item.type === 'context_compaction') &&
      typeof item.encrypted_content === 'string' &&
      item.encrypted_content.length > 0
    ) {
      compactionItems += 1;
      input.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: COMPACTION_UNAVAILABLE_NOTE }],
      });
      continue;
    }
    if (isPlainObject(item) && item.type === 'agent_message' && Array.isArray(item.content)) {
      const content = item.content.filter(
        (part) => !(isPlainObject(part) && part.type === 'encrypted_content'),
      );
      if (content.length !== item.content.length) {
        strippedAgentMessageEncryptedParts += item.content.length - content.length;
        if (content.length > 0) input.push({ ...item, content });
        else droppedAgentMessages += 1;
        continue;
      }
    }
    input.push(item);
  }
  const changed = compactionItems > 0 || strippedAgentMessageEncryptedParts > 0;
  return changed
    ? { body: { ...body, input }, compactionItems, strippedAgentMessageEncryptedParts, droppedAgentMessages }
    : null;
}

function rewriteCrossProviderHistoryItems(body: unknown): Record<string, unknown> | null {
  return rewriteCrossProviderHistoryItemsWithStats(body)?.body ?? null;
}

function createCrossProviderCompactionCompatTransform(): RequestTransform {
  return (body, ctx) => {
    // upstreamBase 未注入(理论不发生)时不猜目标后端，避免误删合法加密快照。
    if (!ctx.upstreamBase) return null;
    const requestModel = isPlainObject(body) && typeof body.model === 'string' ? body.model : '';
    const providerContext = providerContextForRequest(ctx.headers, requestModel);
    // A subscription parent can receive messages from an independently routed API
    // child. Native parent identity is not evidence that its ciphertext is invalid.
    // Server-routed Cindy Auto (`auto` / `auto/<groupId>`) stays fail-closed because
    // the client cannot know in advance whether the gateway will land on a non-GPT
    // backend or an incompatible key/org.
    if (isChatGptUpstreamBase(ctx.upstreamBase)
      || isGptEncryptedHistoryModel(providerContext.catalogModel)) return null;
    const rewritten = rewriteCrossProviderHistoryItemsWithStats(body);
    if (!rewritten) return null;
    const isAutoModel = isCindyAutoModelId(providerContext.catalogModel ?? '');
    log.info(
      isAutoModel
        ? 'rewrote incompatible Codex history for server-routed auto model'
        : 'rewrote incompatible Codex history for non-GPT model',
      {
        reqId: ctx.reqId,
        model: providerContext.catalogModel,
        reason: isAutoModel ? 'server-routed-auto' : 'non-gpt-model',
        upstreamBase: ctx.upstreamBase,
        threadId: selectedThreadIdFromHeaders(ctx.headers),
        rewroteCompactionItems: rewritten.compactionItems,
        strippedAgentMessageEncryptedParts: rewritten.strippedAgentMessageEncryptedParts,
        droppedAgentMessages: rewritten.droppedAgentMessages,
      },
    );
    return rewritten.body;
  };
}

const MINIMAX_RESPONSES_UPSTREAMS: ReadonlySet<string> = new Set([
  'https://api.minimaxi.com/v1',
  'https://api.minimax.io/v1',
]);

function isMiniMaxResponsesSession(ctx: RequestTransformCtx, requestModel: string): boolean {
  const providerId = providerContextForRequest(ctx.headers, requestModel).providerId;
  if (!providerId) return false;
  const upstream = getActiveCatalog().providers.find((provider) => provider.id === providerId)
    ?.routing.codex?.upstream.replace(/\/+$/, '');
  return upstream !== undefined && MINIMAX_RESPONSES_UPSTREAMS.has(upstream);
}

/** MiniMax Responses 不接受 xhigh 或 reasoning summary，路由前收敛到官方支持字段。 */
function createMiniMaxResponsesCompatTransform(): RequestTransform {
  return (body, ctx) => {
    if (
      !isPlainObject(body)
      || typeof body.model !== 'string'
      || !isMiniMaxResponsesSession(ctx, body.model)
    ) return null;
    return normalizeMiniMaxResponsesReasoning(body);
  };
}

function createProviderModelRewriteTransform(
  frozenAuthInjection?: CodexProxyAuthInjection,
): RequestTransform {
  return (body, ctx) => {
    let normalized = body;
    const original = body;
    if (isPlainObject(body) && typeof body.model === 'string') {
      const route = responsesCompatibilityRoute(body, ctx, frozenAuthInjection);
      if (route.providerId) {
        normalized = reconcileProviderReasoningEffort(body, route.providerId, route.catalogModel);
      }
    }
    body = normalized;
    if (isPlainObject(body) && typeof body.model === 'string') {
      const subagentRoute = subagentRouteFromHeaders(ctx.headers);
      if (subagentRoute) {
        // 强制子线程模型已在前置 transform 写成 catalog id。这里只应用 Provider
        // 自己声明的 wire rewrite（如 xai/ 或自定义命名空间）；Gateway 的 codex/
        // 是 wire 档位标识，没有 modelIdRewrite，因而原样保留。
        const rewritten = rewriteProviderModelIdInBody(
          subagentRoute.providerId,
          'codex',
          { ...body, model: subagentRoute.catalogModel },
        );
        return rewritten ?? { ...body, model: subagentRoute.catalogModel };
      }
    }
    const sessionId = sessionIdFromTransformCtx(ctx);
    const explicitProviderId = sessionId ? getSessionProvider(sessionId) : null;
    const rewritten = sessionId && explicitProviderId
      ? rewriteSessionModelIdForRoute(sessionId, 'codex', body)
      : rewriteImplicitModelIdForRoute('codex', body);
    return rewritten ?? (normalized !== original ? normalized : null);
  };
}

function createDumpTransform(): RequestTransform {
  return (body, ctx) => {
    writeTransformedBodyDump(ctx, body);
    return null;
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function responseStringField(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readRequestMeta(requestBody: Buffer): {
  model: string | null;
  requestServiceTier: string | null;
} {
  const body = parseJsonObject(requestBody.toString('utf8'));
  if (!body) return { model: null, requestServiceTier: null };
  const model = responseStringField(body, 'model');
  const serviceTier = responseStringField(body, 'service_tier') ?? responseStringField(body, 'serviceTier');
  return {
    model,
    requestServiceTier: serviceTier,
  };
}

function readProviderResponseMeta(body: Record<string, unknown>): {
  responseId: string | null;
  model: string | null;
  serviceTier: string | null;
} {
  const response = isPlainObject(body.response) ? body.response : body;
  return {
    responseId: responseStringField(response, 'id'),
    model: responseStringField(response, 'model'),
    serviceTier: responseStringField(response, 'service_tier') ?? responseStringField(response, 'serviceTier'),
  };
}

function selectedThreadIdFromObserver(ctx: ResponseObserverCtx): string {
  return selectedThreadIdFromHeaders(ctx.requestHeaders);
}

function logProviderServiceTier(ctx: ResponseObserverCtx, body: Record<string, unknown>): boolean {
  const request = readRequestMeta(ctx.requestBody);
  const upstream = readProviderResponseMeta(body);
  const threadId = selectedThreadIdFromObserver(ctx);
  const sessionId = sessionIdFromHeaders(ctx.requestHeaders) ?? null;
  log.info('codex provider service tier observed', {
    reqId: ctx.reqId,
    threadId,
    sessionId,
    upstreamBase: ctx.upstreamBase,
    status: ctx.status,
    model: upstream.model ?? request.model,
    requestServiceTier: request.requestServiceTier,
    upstreamServiceTier: upstream.serviceTier,
    responseId: upstream.responseId,
  });
  return true;
}

function numericHeader(headers: Readonly<Record<string, string>>, name: string): number | undefined {
  const raw = headers[name.toLowerCase()];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

// 精确解析 host 判定,不用 startsWith 子串判断——'https://api.x.aievil.com' 也能
// 通过前缀检查(CodeQL js/incomplete-url-substring-sanitization)。
function isXaiUpstream(upstreamBase: string): boolean {
  try {
    const url = new URL(upstreamBase);
    return url.protocol === 'https:' && url.hostname === 'api.x.ai';
  } catch {
    return false;
  }
}

function maybeRecordXaiRateLimit(ctx: ResponseObserverCtx): void {
  if (ctx.status < 200 || ctx.status >= 300) return;
  if (!isXaiUpstream(ctx.upstreamBase) || isAppSessionBoundaryPending()) return;
  const { providerId } = providerContextForRequest(ctx.requestHeaders, readRequestMeta(ctx.requestBody).model ?? '');
  if (!providerId || !isXaiSubscriptionProviderId(providerId)) return;
  const token = bearerAccessTokenFromHeaders(ctx.outboundHeaders ?? ctx.requestHeaders);
  if (!token || token !== peekGrokAccessToken(providerId)) return;
  const info = {
    limitRequests: numericHeader(ctx.responseHeaders, 'x-ratelimit-limit-requests'),
    remainingRequests: numericHeader(ctx.responseHeaders, 'x-ratelimit-remaining-requests'),
    limitTokens: numericHeader(ctx.responseHeaders, 'x-ratelimit-limit-tokens'),
    remainingTokens: numericHeader(ctx.responseHeaders, 'x-ratelimit-remaining-tokens'),
  };
  if (Object.values(info).every((v) => v === undefined)) return;
  recordXaiRateLimitSnapshot(info, providerId);
}

const CODEX_RESPONSES_TERMINAL_SSE_EVENTS: ReadonlySet<string> = new Set([
  'response.completed',
  'response.failed',
  'response.incomplete',
  'error',
]);

// 上游流提前关闭或返回终态失败帧时仅采集排障所需的非敏感追踪头与模型标签，绝不记录鉴权/Cookie/正文。
const SAFE_UPSTREAM_TRACE_HEADERS = [
  'x-litellm-call-id',
  'llm_provider-x-litellm-call-id',
  'x-request-id',
  'llm_provider-x-request-id',
  'llm_provider-x-aigateway-request-id',
  'cf-ray',
  'x-litellm-model-group',
  'x-litellm-model-name',
] as const;

const MAX_OBSERVER_TRACE_HEADER_CHARS = 128;
const MAX_OBSERVER_EVENT_LABEL_CHARS = 64;
const MAX_OBSERVER_FRAME_KEYS = 12;
const MAX_OBSERVER_UNPARSED_SAMPLES = 5;
const SAFE_OBSERVER_ERROR_TAG_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function sanitizeObserverEventLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  const sanitized = value.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_OBSERVER_EVENT_LABEL_CHARS);
  return sanitized || null;
}

function sanitizeObserverErrorTag(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const asString = String(value);
    return SAFE_OBSERVER_ERROR_TAG_RE.test(asString) ? asString : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_OBSERVER_ERROR_TAG_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * 仅从 `response.failed` / `error` SSE 帧提取短标识符形态的 code 与 type，
 * 绝不提取自由文本 `message`，避免上游错误正文把用户内容或敏感信息带进代理日志。
 */
function extractSafeSseFailureTags(
  data: Record<string, unknown>,
): { errorCode?: string; errorType?: string } {
  const response = isPlainObject(data.response) ? data.response : null;
  const nestedError =
    (response && isPlainObject(response.error) ? response.error : null)
    ?? (isPlainObject(data.error) ? data.error : null);
  const errorCode =
    sanitizeObserverErrorTag(nestedError?.code)
    ?? sanitizeObserverErrorTag(data.code);
  const errorType = sanitizeObserverErrorTag(nestedError?.type);
  return {
    ...(errorCode ? { errorCode } : {}),
    ...(errorType ? { errorType } : {}),
  };
}

function collectSafeUpstreamTraceHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  let result: Record<string, string> | undefined;
  for (const name of SAFE_UPSTREAM_TRACE_HEADERS) {
    const raw = headerValue(headers, name);
    if (!raw) continue;
    const sanitized = raw.replace(/[\r\n]+/g, ' ').slice(0, MAX_OBSERVER_TRACE_HEADER_CHARS);
    if (!sanitized) continue;
    result ??= {};
    result[name] = sanitized;
  }
  return result;
}

interface ParsedSseFrame {
  event: string | null;
  data: Record<string, unknown> | null;
  dataBytes: number;
  isDoneSentinel: boolean;
}

function readSseFrame(line: string): ParsedSseFrame | null {
  const parts = line.split(/\r?\n/);
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const part of parts) {
    if (part.startsWith('event:')) event = part.slice('event:'.length).trim() || null;
    else if (part.startsWith('data:')) dataLines.push(part.slice('data:'.length).trimStart());
  }
  if (dataLines.length === 0) return null;
  const dataText = dataLines.join('\n').trim();
  if (!dataText) return null;
  const dataBytes = Buffer.byteLength(dataText, 'utf8');
  if (dataText === '[DONE]') {
    return { event, data: null, dataBytes, isDoneSentinel: true };
  }
  return { event, data: parseJsonObject(dataText), dataBytes, isDoneSentinel: false };
}

function tryReadSseEvent(line: string): { event: string | null; data: Record<string, unknown> | null } | null {
  const frame = readSseFrame(line);
  if (!frame || frame.isDoneSentinel) return null;
  return { event: frame.event, data: frame.data };
}

function sanitizeUpstreamOriginForLog(upstreamBase: string): string {
  try {
    const origin = new URL(upstreamBase).origin;
    return origin && origin !== 'null' ? origin : 'unknown';
  } catch {
    return 'unknown';
  }
}

function createCodexResponseObserver(): ResponseObserver {
  const loggedCompressedEncodings = new Set<string>();
  return (ctx) => {
    try { maybeRecordXaiRateLimit(ctx); } catch { /* Display-only; preserve successful responses. */ }
    if (ctx.method !== 'POST') return null;
    const path = ctx.url.split('?', 1)[0] ?? ctx.url;
    if (!path.endsWith('/responses') && path !== '/responses') return null;
    if (ctx.status < 200 || ctx.status >= 300) return null;
    const contentType = headerValue(ctx.responseHeaders, 'content-type').toLowerCase();
    const isSse = contentType.includes('text/event-stream');
    const isJson = contentType.includes('application/json');
    if (!isSse && !isJson) return null;
    // 压缩响应无法按明文 UTF-8 扫描 SSE 帧或 JSON；直接跳过，避免产生误报的提前闭流告警。
    const contentEncoding = headerValue(ctx.responseHeaders, 'content-encoding').toLowerCase();
    if (contentEncoding !== '' && contentEncoding !== 'identity') {
      const upstreamOrigin = sanitizeUpstreamOriginForLog(ctx.upstreamBase);
      const skipKey = `${upstreamOrigin}\0${contentEncoding}`;
      if (!loggedCompressedEncodings.has(skipKey) && loggedCompressedEncodings.size < 32) {
        loggedCompressedEncodings.add(skipKey);
        log.info('codex response observer skipped compressed response', {
          upstreamOrigin,
          contentEncoding,
        });
      }
      return null;
    }

    const startedAt = Date.now();
    const utf8Decoder = new StringDecoder('utf8');
    let done = false;
    let skippedOversized = false;
    let seenTerminalEvent = false;
    let total = 0;
    let text = '';
    let frameCount = 0;
    let parsedJsonFrameCount = 0;
    let unparsedFrameCount = 0;
    const unparsedFrameBytes: number[] = [];
    let sawDoneSentinel = false;
    let hadTrailingIncompleteFrame = false;
    let previousEventName: string | null = null;
    let previousEventType: string | null = null;
    let lastEventName: string | null = null;
    let lastEventType: string | null = null;
    let lastFrameBytes: number | null = null;
    let lastFrameKeys: string[] | null = null;

    const buildSseDiagnosticFields = () => {
      const request = readRequestMeta(ctx.requestBody);
      const upstreamHeaders = collectSafeUpstreamTraceHeaders(ctx.responseHeaders);
      return {
        reqId: ctx.reqId,
        threadId: selectedThreadIdFromObserver(ctx),
        sessionId: sessionIdFromHeaders(ctx.requestHeaders) ?? null,
        upstreamBase: ctx.upstreamBase,
        status: ctx.status,
        model: request.model,
        bytes: total,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        frameCount,
        parsedJsonFrameCount,
        unparsedFrameCount,
        ...(unparsedFrameBytes.length > 0 ? { unparsedFrameBytes } : {}),
        lastEventName,
        lastEventType,
        lastFrameBytes,
        lastFrameKeys,
        ...(upstreamHeaders ? { upstreamHeaders } : {}),
      };
    };

    const processSseFrame = (item: string) => {
      const evt = readSseFrame(item);
      if (!evt) return;
      if (evt.isDoneSentinel) {
        sawDoneSentinel = true;
        return;
      }
      if (frameCount > 0) {
        previousEventName = lastEventName;
        previousEventType = lastEventType;
      }
      frameCount += 1;
      lastEventName = sanitizeObserverEventLabel(evt.event);
      lastFrameBytes = evt.dataBytes;
      if (!evt.data) {
        unparsedFrameCount += 1;
        if (unparsedFrameBytes.length >= MAX_OBSERVER_UNPARSED_SAMPLES) unparsedFrameBytes.shift();
        unparsedFrameBytes.push(evt.dataBytes);
        lastEventType = null;
        lastFrameKeys = null;
        if (evt.event === 'response.failed' || evt.event === 'error') {
          seenTerminalEvent = true;
          log.warn('codex responses SSE stream terminal failure', {
            ...buildSseDiagnosticFields(),
            terminalEvent: evt.event,
            ...(previousEventName !== null ? { previousEventName } : {}),
            ...(previousEventType !== null ? { previousEventType } : {}),
          });
          done = true;
        }
        return;
      }
      parsedJsonFrameCount += 1;
      const type = responseStringField(evt.data, 'type');
      lastEventType = sanitizeObserverEventLabel(type);
      lastFrameKeys = Object.keys(evt.data).slice(0, MAX_OBSERVER_FRAME_KEYS);

      const terminalEvent =
        (evt.event && CODEX_RESPONSES_TERMINAL_SSE_EVENTS.has(evt.event) ? evt.event : null)
        ?? (type && CODEX_RESPONSES_TERMINAL_SSE_EVENTS.has(type) ? type : null);
      if (terminalEvent) {
        seenTerminalEvent = true;
        if (terminalEvent === 'response.completed') {
          done = logProviderServiceTier(ctx, evt.data);
        } else {
          if (terminalEvent === 'response.failed' || terminalEvent === 'error') {
            const failureTags = extractSafeSseFailureTags(evt.data);
            log.warn('codex responses SSE stream terminal failure', {
              ...buildSseDiagnosticFields(),
              terminalEvent,
              ...failureTags,
              ...(previousEventName !== null ? { previousEventName } : {}),
              ...(previousEventType !== null ? { previousEventType } : {}),
            });
          }
          done = true;
        }
        return;
      }
      if (evt.event || type) return;
      const response = isPlainObject(evt.data.response) ? evt.data.response : evt.data;
      const serviceTier = responseStringField(response, 'service_tier') ?? responseStringField(response, 'serviceTier');
      if (!serviceTier) return;
      seenTerminalEvent = true;
      done = logProviderServiceTier(ctx, evt.data);
    };

    const drainSse = (flush: boolean) => {
      const chunks = text.split(/\r?\n\r?\n/);
      text = chunks.pop() ?? '';
      for (const item of chunks) {
        processSseFrame(item);
        if (done) break;
      }
      if (!done && flush && text.trim()) {
        hadTrailingIncompleteFrame = true;
        processSseFrame(text);
        text = '';
      }
    };

    const ingest = (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > CODEX_RESPONSE_OBSERVER_MAX_BYTES) {
        skippedOversized = true;
        done = true;
        log.warn('codex provider service tier observer skipped oversized response', {
          reqId: ctx.reqId,
          threadId: selectedThreadIdFromObserver(ctx),
          status: ctx.status,
          bytes: total,
          maxBytes: CODEX_RESPONSE_OBSERVER_MAX_BYTES,
        });
        return;
      }
      text += utf8Decoder.write(chunk);
      if (isSse) drainSse(false);
    };

    return {
      onData: ingest,
      onEnd: () => {
        if (done) return;
        text += utf8Decoder.end();
        if (isSse) {
          drainSse(true);
          if (!done && !seenTerminalEvent && !skippedOversized) {
            log.warn('codex responses SSE stream closed before terminal event', {
              ...buildSseDiagnosticFields(),
              sawDoneSentinel,
              hadTrailingIncompleteFrame,
            });
          }
          return;
        }
        const body = parseJsonObject(text);
        if (!body) return;
        done = logProviderServiceTier(ctx, body);
      },
      onError: (err) => {
        if (done) return;
        log.warn('codex provider service tier observer stream error', {
          reqId: ctx.reqId,
          threadId: selectedThreadIdFromObserver(ctx),
          err: err.message,
        });
      },
    };
  };
} function decideCodexRoute(opts: {
  model: string;
  authInjection: CodexProxyAuthInjection;
  gatewayKey: string | null;
  requestKey?: string | null;
  isReplacedGatewayKey?: (key: string) => boolean;
}): RoutingDecision | null {
  if (opts.authInjection === 'env-key') {
    if (opts.gatewayKey && opts.requestKey && opts.requestKey !== opts.gatewayKey
      && opts.isReplacedGatewayKey?.(opts.requestKey)) {
      return { headerOverride: { authorization: `Bearer ${opts.gatewayKey}` } };
    }
    return null;
  }
  if (opts.authInjection === 'provider-oauth') return null;
  if (!opts.model) return null;
  const toGateway = gatewayProviderIdForRewrittenModel(opts.model) !== null;
  if (toGateway) {
    if (!opts.gatewayKey) return null;
    return { headerOverride: { authorization: `Bearer ${opts.gatewayKey}` } };
  }
  // 普通模型 + oauth-bearer → ChatGPT 后端, 透传 codex 带的 OAuth token + chatgpt-account-id(订阅默认)。
  return { upstreamOverride: CODEX_OAUTH_UPSTREAM };
}

function codexCustomProviderRouteFailure(status: number, code: string): RoutingDecision {
  return codexRouteFailure(status, code, 'This custom Provider route is unavailable.');
}

function codexRouteFailure(status: number, code: string, message: string): RoutingDecision {
  return {
    localHandler: async ({ res }) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code,
            message,
          },
        }),
      );
    },
  };
}

function codexGuestRouteRefusal(sessionId?: string | null, model = '', kind: 'scope' | 'model' = 'scope'): RoutingDecision {
  const denial = guestProviderModelDenial(sessionId, model);
  return {
    localHandler: async ({ res }) => {
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({
        error: {
          type: 'invalid_request_error',
          code: denial?.code ?? 'shared_provider_only',
          // Catalog/model refusals can be repaired by another group member.
          // Only a proven session/provider mismatch carries the scope marker.
          message: denial?.message ?? (kind === 'scope'
            ? SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE
            : 'This request is outside the provider shared with you.'),
        },
      }));
    },
  };
} function createCodexGuestRoutingGuard(
  providerId: string,
  frozenAuthInjection?: CodexProxyAuthInjection,
  guestSessionId?: string,
  frozenRoutes?: readonly CodexCustomProviderRoute[],
  account = getSessionSubscriptionAccount(guestSessionId),
): (body: unknown, ctx: RequestTransformCtx) => Promise<RoutingDecision | null | undefined> {
  // The native engine supplies the bearer from this lease. A proxy from an
  // earlier run of the same task must stop as soon as its lease is replaced.
  const leaseIsCurrent = (): boolean => {
    try {
      return !!guestSessionId && account?.sharedProviderId === providerId
        && getSessionSubscriptionAccount(guestSessionId) === account
        && guestProviderRouteForSession(guestSessionId)?.providerId === providerId
        && getSessionProvider(guestSessionId) === providerId;
    } catch { return false; }
  };
  return async (body, ctx) => {
    const requestModel = isPlainObject(body) && typeof body.model === 'string' ? body.model : '';
    const requestSessionId = sessionIdFromHeaders(ctx.headers);
    const grantProviderId = poolAuthorizationProvider(guestSessionId, providerId);
    // This proxy belongs to one guest. Headerless calls use that binding, and
    // headers cannot borrow another guest's grants, even on the same provider.
    if (guestSessionId && ((requestSessionId && requestSessionId !== guestSessionId)
      || !grantProviderId || guestProviderRouteForSession(guestSessionId)?.providerId !== grantProviderId
      || getSessionProvider(guestSessionId) !== grantProviderId)) return codexGuestRouteRefusal();
    const authInjection = frozenAuthInjection ?? getCodexProxyAuthInjection();
    if (account?.sharedProviderId && (authInjection !== 'oauth-bearer' || !leaseIsCurrent()))
      return codexGuestRouteRefusal();
    const sessionId = requestSessionId ?? guestSessionId;
    const customPath = parseCodexCustomProviderPath(ctx.url);
    if (customPath.kind === 'route' && customPath.pathKind === 'images') {
      // Image wire IDs are not catalog identities. The frozen image route checks
      // its catalog grant after binding JSON or multipart to the deployment.
      return customProviderRouteSnapshot(customPath.routeId, frozenRoutes)?.providerId === providerId
        ? undefined : codexGuestRouteRefusal();
    }
    if (!requestModel) return undefined;
    // Guardian's internal marker is not a catalog model. Authorize its registered
    // parent model, including when native OpenAI keeps the marker on the wire.
    const reviewerModel = requestModel === CODEX_AUTO_REVIEW_MODEL && guardianParentThreadIdFromHeaders(ctx.headers) && sessionId
      ? reviewerModelBySession.get(sessionId)
      : undefined;
    if (!await guestProviderModelAllowed(providerId, reviewerModel ?? requestModel, sessionId)) return codexGuestRouteRefusal(sessionId, reviewerModel ?? requestModel, 'model');
    if (customPath.kind !== 'not-custom-provider-route') return undefined;
    if (grantProviderId !== providerId) {
      if (sessionId && requestSessionId === sessionId && ctx.method === 'POST' && ctx.url.split('?', 1)[0]?.endsWith('/responses'))
        return undefined; // The owner-side pool route resolves and revalidates this exact connection.
      return codexGuestRouteRefusal();
    }
    if (ctx.url.split('?', 1)[0]?.endsWith('/responses')) {
      const effectiveModel = providerAwareGuardianReviewerModel(body, ctx.headers, authInjection) ?? requestModel;
      if (effectiveModel !== requestModel && !await guestProviderModelAllowed(providerId, effectiveModel, sessionId)) return codexGuestRouteRefusal(sessionId, effectiveModel, 'model');
      const offered = effectiveModel === CODEX_AUTO_REVIEW_MODEL
        ? isOpenAiSubscriptionProviderId(providerId)
        : await guestProviderOffersModel(providerId, 'codex', effectiveModel, sessionId ?? undefined);
      if (!offered) return codexGuestRouteRefusal(sessionId, effectiveModel, 'model');
    }
    if (account?.sharedProviderId) {
      return leaseIsCurrent()
        ? { upstreamOverride: CODEX_OAUTH_UPSTREAM, dispatchGenerationValid: leaseIsCurrent }
        : codexGuestRouteRefusal();
    }
    if (requestSessionId) {
      return guestProviderRouteForSession(requestSessionId)?.providerId === providerId
        && getSessionProvider(requestSessionId) === providerId
        ? undefined
        : codexGuestRouteRefusal();
    }
    const defaultRouteIsShared = (providerId === 'xd' && authInjection === 'env-key')
      || (isOpenAiSubscriptionProviderId(providerId) && authInjection === 'oauth-bearer');
    return defaultRouteIsShared
      ? decideCodexRoute({ model: requestModel, authInjection, gatewayKey: _readGatewayKey(), requestKey: bearerKeyFromHeaders(ctx.headers), isReplacedGatewayKey: _isReplacedGatewayKey })
      : codexGuestRouteRefusal();
  };
}

const IMAGE_GENERATION_STRING_LOG_MAX_LENGTH = 128;
const IMAGE_GENERATION_URL_LOG_MAX_LENGTH = 2_048;
const IMAGE_GENERATION_LOG_TRUNCATED = '[truncated]';

function hasLogUnsafeControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

/** Build a new primitive-only object from the Codex 0.145 generation request allowlist. */
function codexImageGenerationLogParams(body: unknown): CodexImageGenerationLogParams | undefined {
  if (!isPlainObject(body)) return undefined;
  const params: CodexImageGenerationLogParams = {};
  const safeString = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || value.length === 0) return undefined;
    if (hasLogUnsafeControlCharacter(value)) return undefined;
    return value.length <= IMAGE_GENERATION_STRING_LOG_MAX_LENGTH
      ? value
      : IMAGE_GENERATION_LOG_TRUNCATED;
  };
  const stringFields = [
    'model',
    'size',
    'quality',
    'background',
    'output_format',
    'moderation',
    'response_format',
  ] as const;
  for (const field of stringFields) {
    const value = safeString(body[field]);
    if (value !== undefined) params[field] = value;
  }
  if (Number.isSafeInteger(body.n)) params.n = body.n as number;
  if (
    typeof body.output_compression === 'number' &&
    Number.isFinite(body.output_compression)
  ) {
    params.output_compression = body.output_compression;
  }
  if (Number.isSafeInteger(body.partial_images)) {
    params.partial_images = body.partial_images as number;
  }
  if (typeof body.stream === 'boolean') params.stream = body.stream;
  return Object.keys(params).length > 0 ? params : undefined;
}

/** Mirror compat-proxy's final base-path + request-path join without retaining URL secrets. */
function codexImageGenerationLogUpstreamUrl(
  upstream: string,
  pathOverride: string,
): string | undefined {
  try {
    const parsed = new URL(upstream);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    const path = pathOverride.split('?', 1)[0] ?? '';
    const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    parsed.pathname = `${basePath}${path.startsWith('/') ? path : `/${path}`}`;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const normalized = `${parsed.origin}${parsed.pathname}`;
    return normalized.length <= IMAGE_GENERATION_URL_LOG_MAX_LENGTH
      ? normalized
      : IMAGE_GENERATION_LOG_TRUNCATED;
  } catch {
    return undefined;
  }
}

function imageGenerationTransportOutcome(
  failure: ForwardLifecycleFailure,
):
  | 'client_aborted'
  | 'network_error'
  | 'timeout'
  | 'upstream_interrupted'
  | 'local_retry_rejected'
  | 'local_retry_error' {
  if (failure === 'client-aborted') return 'client_aborted';
  if (failure === 'request-timeout') return 'timeout';
  if (failure === 'request-error') return 'network_error';
  if (failure === 'retry-rejected') return 'local_retry_rejected';
  if (failure === 'retry-error') return 'local_retry_error';
  return 'upstream_interrupted';
}

/**
 * Safe operational observer for the private custom-Provider Images route.
 *
 * This accepts only metadata already validated by the private route resolver. The returned
 * callbacks close over fixed enums, the anonymous route hash, and the explicitly sanitized debug
 * metadata. Neither the observer nor its factory can receive Provider identity, raw upstream
 * input, headers, request/response bytes, or Error objects.
 */
function createCodexImageGenerationForwardLifecycleObserver(
  routeId: string,
  pathClass: CodexImageGenerationPathClass,
  metadata: {
    upstreamUrl?: string;
    imageParams?: CodexImageGenerationLogParams;
  },
): ForwardLifecycleObserver {
  const operation: CodexImageGenerationOperation =
    pathClass === '/images/generations' ? 'generation' : 'edit';
  const correlationId = randomUUID();
  const base = {
    correlationId,
    operation,
    method: 'POST' as const,
    routeId,
    target: 'custom-provider' as const,
    pathClass,
  };
  let startedAt: number | null = null;
  let settled = false;

  const start = (): void => {
    if (startedAt !== null) return;
    startedAt = Date.now();
    imageGenerationLog.info('codex_image_generation_forward_start', {
      event: 'codex_image_generation_forward_start',
      ...base,
    });
    if (
      (
        imageGenerationLog as typeof imageGenerationLog & { isDebugEnabled?: () => boolean }
      ).isDebugEnabled?.() === true
    ) {
      imageGenerationLog.debug('codex_image_generation_forward_details', {
        event: 'codex_image_generation_forward_details',
        ...base,
        ...(metadata.upstreamUrl ? { upstreamUrl: metadata.upstreamUrl } : {}),
        ...(metadata.imageParams ? { imageParams: metadata.imageParams } : {}),
      });
    }
  };
  const durationMs = (): number => Math.max(0, Date.now() - (startedAt ?? Date.now()));

  return {
    onStart: start,
    onComplete: (status) => {
      if (settled || startedAt === null) return;
      settled = true;
      imageGenerationLog.info('codex_image_generation_forward_complete', {
        event: 'codex_image_generation_forward_complete',
        ...base,
        status,
        durationMs: durationMs(),
        outcome: status >= 200 && status < 300 ? 'success' : 'http_error',
      });
    },
    onFailure: (failure, status) => {
      if (settled || startedAt === null) return;
      settled = true;
      imageGenerationLog.warn('codex_image_generation_forward_failure', {
        event: 'codex_image_generation_forward_failure',
        ...base,
        ...(status === undefined ? {} : { status }),
        durationMs: durationMs(),
        outcome: imageGenerationTransportOutcome(failure),
      });
    },
  };
}

function customProviderRouteSnapshot(routeId: string, frozenRoutes?: readonly CodexCustomProviderRoute[]) {
  return frozenRoutes === undefined
    ? findCodexAppliedCustomProviderRoute(routeId)
    : frozenRoutes.find(candidate => candidate.routeId === routeId);
}

function createCustomProviderReasoningTransform(
  frozenRoutes?: readonly CodexCustomProviderRoute[],
): RequestTransform {
  return (body, ctx) => {
    const path = parseCodexCustomProviderPath(ctx.url);
    if (path.kind !== 'route' || path.pathKind !== 'responses'
      || !isPlainObject(body) || typeof body.model !== 'string') return null;
    const route = customProviderRouteSnapshot(path.routeId, frozenRoutes);
    if (!route?.responseModels.includes(body.model)) return null;
    const routing = route.responseRoutingByModel[body.model];
    const supported = routing && (routing.wireProtocol ?? 'openai-responses') === 'openai-responses'
      ? normalizeUnsupportedCodexWebSearch(body, { harness: 'codex', protocol: 'openai-responses',
          upstreamBase: ctx.upstreamBase ?? routing.upstream, model: body.model }) : body;
    const next = reconcileResponsesReasoningEffort(supported, route.responseEffortsByModel[body.model] ?? []);
    return next === body ? null : next;
  };
}

function resolveCodexCustomProviderRoutingDecision(
  body: unknown,
  ctx: RequestTransformCtx,
  frozenRoutes?: readonly CodexCustomProviderRoute[],
  guestSessionId?: string,
): RoutingDecision | null | Promise<RoutingDecision | null> | undefined {
  const parsed = parseCodexCustomProviderPath(ctx.url);
  if (parsed.kind === 'not-custom-provider-route') return undefined;
  if (parsed.kind === 'invalid' || ctx.method !== 'POST') {
    return codexCustomProviderRouteFailure(400, 'invalid_custom_provider_route');
  }

  const route = customProviderRouteSnapshot(parsed.routeId, frozenRoutes);
  if (!route) return codexCustomProviderRouteFailure(403, 'custom_provider_route_unavailable');

  if (parsed.pathKind === 'images' && route.capabilities.imageGeneration !== true) {
    return codexCustomProviderRouteFailure(403, 'image_generation_capability_unavailable');
  }

  const requestModel = isPlainObject(body) && typeof body.model === 'string' ? body.model : '';
  if (
    parsed.pathKind === 'responses' &&
    (!requestModel || !route.responseModels.includes(requestModel))
  ) {
    return codexCustomProviderRouteFailure(403, 'custom_provider_model_mismatch');
  }

  const frozenRouting =
    parsed.pathKind === 'responses' ? route.responseRoutingByModel[requestModel] : route.routing;
  if (!frozenRouting) {
    return codexCustomProviderRouteFailure(403, 'custom_provider_model_mismatch');
  }
  const wireModel = parsed.pathKind === 'responses' ? requestModel : undefined;
  const sessionId = sessionIdFromHeaders(ctx.headers) ?? guestSessionId;
  if (wireModel && !hostedProviderOffersModel(sessionId, route.providerId, 'codex', wireModel)) {
    return codexCustomProviderRouteFailure(403, 'remote_model_not_allowed');
  }
  // Images use their own model IDs, not the parent's Responses model. The
  // request-local transform also checks opaque multipart edits before dispatch.
  const guestImage = !!guestSessionId || !!(sessionId && guestProviderRouteForSession(sessionId));
  const allowsImageModel = parsed.pathKind === 'images' && sessionId && (guestImage || hasHostedSessionModelAccess(sessionId))
    ? (model: string) => guestImage
      ? guestProviderModelAllowed(route.providerId, model, sessionId)
      : hostedSessionModelAllowed(sessionId, route.providerId, model)
    : undefined;
  return resolveFrozenProviderRouteDecision(
    route.providerId,
    frozenRouting,
    route.credentialRevision,
    'codex',
    _readGatewayKey(),
    wireModel,
  )
    .then(async (resolved) => {
      if (allowsImageModel && requestModel && !await allowsImageModel(frozenRouting.imageModel?.litellmModel ?? requestModel)) {
        return codexCustomProviderRouteFailure(403, 'remote_model_not_allowed');
      }
      if (!resolved?.decision || resolved.routing.disabled) {
        return codexCustomProviderRouteFailure(503, 'custom_provider_route_unavailable');
      }
      const pathOverride =
        parsed.pathKind === 'responses'
          ? relativeProviderRequestPath(
              resolved.routing.upstream,
              resolved.routing.requestPath || parsed.upstreamPath,
            )
          : parsed.upstreamPath;
      if (!pathOverride) {
        return codexCustomProviderRouteFailure(502, 'custom_provider_request_path_invalid');
      }

      const headerOverride = { ...(resolved.decision.headerOverride ?? {}) };
      const actorHeader = Object.entries(resolved.decision.headerOverride ?? {}).find(
        ([name]) => name.toLowerCase() === CODEX_IMAGE_GENERATION_ACTOR_HEADER,
      );
      for (const name of Object.keys(headerOverride)) {
        if (name.toLowerCase() === CODEX_IMAGE_GENERATION_ACTOR_HEADER) {
          delete headerOverride[name];
        }
      }
      const headerDelete = new Set(
        (resolved.decision.headerDelete ?? []).filter(
          (name) => name.toLowerCase() !== CODEX_IMAGE_GENERATION_ACTOR_HEADER,
        ),
      );
      if (actorHeader) {
        headerOverride[CODEX_IMAGE_GENERATION_ACTOR_HEADER] = actorHeader[1];
      } else {
        headerDelete.add(CODEX_IMAGE_GENERATION_ACTOR_HEADER);
      }

      const imagePathClass = parsed.upstreamPath.split('?', 1)[0] as CodexImageGenerationPathClass;
      const upstreamUrl = codexImageGenerationLogUpstreamUrl(
        resolved.decision.upstreamOverride ?? resolved.routing.upstream,
        pathOverride,
      );

      return {
        ...resolved.decision,
        pathOverride,
        ...(Object.keys(headerOverride).length > 0 ? { headerOverride } : {}),
        ...(headerDelete.size > 0 ? { headerDelete: [...headerDelete] } : {}),
        ...(parsed.pathKind === 'images'
          ? {
              ...(frozenRouting.imageModel || allowsImageModel ? {
                transformRequestBody: createCodexImageModelRewrite(frozenRouting.imageModel, allowsImageModel),
              } : {}),
              forwardLifecycle: createCodexImageGenerationForwardLifecycleObserver(
                parsed.routeId,
                imagePathClass,
                {
                  ...(upstreamUrl ? { upstreamUrl } : {}),
                  ...(imagePathClass === '/images/generations'
                    ? { imageParams: codexImageGenerationLogParams(body) }
                    : {}),
                },
              ),
            }
          : {}),
      };
    })
    .catch(() => codexCustomProviderRouteFailure(503, 'custom_provider_route_unavailable'));
} function createModelRoutingTransform(
  frozenAuthInjection?: CodexProxyAuthInjection,
  frozenCustomProviderRoutes?: readonly CodexCustomProviderRoute[],
  sourceHostAlive: () => boolean = () => true,
  onCrossProviderChildAuthorized?: (ctx: RequestTransformCtx) => void,
  guestSessionId?: string,
): RoutingTransform {
  return (body, ctx) => {
    const inheritedPath = parseCodexCustomProviderPath(ctx.url);
    if (inheritedPath.kind === 'route' && inheritedPath.pathKind === 'responses' && ctx.method === 'POST') {
      // Select the first smart child before validating the inherited parent URL.
      // Only registered collab lineage and this parent's frozen namespace can escape.
      const sessionId = sessionIdFromHeaders(ctx.headers);
      const parentRoute = customProviderRouteSnapshot(inheritedPath.routeId, frozenCustomProviderRoutes);
      if (isCollabSpawnRequest(ctx.headers) && sessionId && parentRoute
        && getSessionProvider(sessionId) === parentRoute.providerId) {
        const transformed = createForcedSubagentRequestTransform()(body, ctx) ?? body;
        const childRoute = subagentRouteFromHeaders(ctx.headers);
        if (childRoute) {
          const threadId = selectedThreadIdFromHeaders(ctx.headers);
          const current = () => sourceHostAlive()
            && threadToSession.get(threadId) === sessionId
            && getSessionProvider(sessionId) === parentRoute.providerId
            && subagentRouteByThread.get(threadId) === childRoute
            && !isProviderRouteMutationInProgress(parentRoute.providerId)
            && getProviderRouteCredentialRevision(parentRoute.providerId) === parentRoute.credentialRevision
            && !isProviderRouteMutationInProgress(childRoute.providerId)
            && getProviderRouteCredentialRevision(childRoute.providerId) === subagentCredentialRevisions.get(childRoute);
          if (!current()) return unresolvedCollabSpawnRouteDecision();
          const crossesProvider = childRoute.providerId !== parentRoute.providerId;
          const decision = crossesProvider
            ? createModelRoutingTransform(frozenAuthInjection, frozenCustomProviderRoutes, sourceHostAlive)(
                body, { ...ctx, url: '/responses' },
              )
            : resolveCodexCustomProviderRoutingDecision(transformed, ctx, frozenCustomProviderRoutes);
          return Promise.resolve(decision).then((resolved) => {
            if (!resolved || !current()) return unresolvedCollabSpawnRouteDecision();
            const useProviderTransforms = crossesProvider && Boolean(onCrossProviderChildAuthorized);
            if (useProviderTransforms) onCrossProviderChildAuthorized!(ctx);
            return {
              ...(crossesProvider ? { pathOverride: '/responses' } : {}),
              ...resolved,
              dispatchGenerationValid: () => current() && (resolved.dispatchGenerationValid?.() ?? true),
              // Cross-provider HTTP requests use the ordinary outbound chain exactly
              // once. Never overwrite its wire model with the catalog identity afterward.
              // Same-provider frozen namespaces keep their dedicated identity transform.
              ...(useProviderTransforms ? {} : { transformRequestBody: async (raw, transformCtx) => {
                const parsed: unknown = JSON.parse(raw.toString('utf8'));
                const routed = createForcedSubagentRequestTransform()(parsed, ctx) ?? parsed;
                const bytes = Buffer.from(JSON.stringify(routed));
                return resolved.transformRequestBody
                  ? resolved.transformRequestBody(bytes, transformCtx)
                  : { body: bytes };
              } }),
            } satisfies RoutingDecision;
          });
        }
      }
    }
    const customProviderRoute = resolveCodexCustomProviderRoutingDecision(
      body,
      ctx,
      frozenCustomProviderRoutes,
      guestSessionId,
    );
    if (customProviderRoute !== undefined) return customProviderRoute;
    // body 可能为 undefined —— 无 body 的 GET(典型: codex models-manager 的 `GET /models` 轮询,
    // 引擎现在也会对它跑路由)。不再因 body 非对象就短路;会话解析只依赖 headers,model 字段可选。
    const authInjection = frozenAuthInjection ?? getCodexProxyAuthInjection();
    const requestModel = isPlainObject(body) && typeof body.model === 'string' ? body.model : '';
    const reportedModel =
      providerAwareGuardianReviewerModel(body, ctx.headers, authInjection) ??
      requestModel;
    const threadId = selectedThreadIdFromHeaders(ctx.headers);
    const sessionId = sessionIdFromHeaders(ctx.headers);
    if (!sessionId && isCollabSpawnRequest(ctx.headers)) {
      return unresolvedCollabSpawnRouteDecision();
    }
    // 个性化子代理先继承父模型完成创建，再由前置 transform 强制写入冻结的
    // Provider/catalog model。嵌套子线程继承同一份路由快照。
    const subagentRoute = subagentRouteFromHeaders(ctx.headers);
    const model = subagentRoute?.catalogModel ?? reportedModel;
    const poolRoute = readPoolExecutionRoute(sessionId);
    if (poolRoute && model) {
      const valid = () => readPoolExecutionRoute(sessionId) === poolRoute
        && poolAuthorizationProvider(sessionId, poolRoute.connectionId, model) !== null;
      if (!valid() || (subagentRoute && subagentRoute.providerId !== poolRoute.connectionId))
        return codexCustomProviderRouteFailure(403, 'pool_account_route_unavailable');
      return resolveProviderRouteDecision(poolRoute.connectionId, 'codex', _readGatewayKey(), model, sessionId)
        .then(resolved => resolved?.decision && valid()
          ? { ...resolved.decision, dispatchGenerationValid: valid }
          : codexCustomProviderRouteFailure(403, 'pool_account_route_unavailable'));
    }
    const explicitProviderId = subagentRoute?.providerId
      ?? (sessionId ? getSessionProvider(sessionId) : null);
    const authorizationModel = model === CODEX_AUTO_REVIEW_MODEL && guardianParentThreadIdFromHeaders(ctx.headers) && sessionId
      ? reviewerModelBySession.get(sessionId) ?? model : model;
    if (model && !hostedProviderOffersModel(sessionId, explicitProviderId, 'codex', authorizationModel)) {
      if (getActiveCatalog().providers.some((provider) => provider.id === explicitProviderId && provider.source === 'builtin')) {
        return codexRouteFailure(403, 'remote_model_not_allowed', 'This model is not available for this remote task.');
      }
      return codexCustomProviderRouteFailure(403, 'remote_model_not_allowed');
    }
    // 推理请求钉在 Claude 订阅上(旧会话 / 子代理快照):本地拒绝,不落任何默认上游。
    if (model && explicitProviderId && isClaudeSubscriptionProviderId(explicitProviderId)) {
      return claudeSubscriptionCodexRefusalDecision();
    }
    const pendingRoute = sessionId && !subagentRoute
      ? resolvePendingSessionRouteDecision(sessionId, model || undefined)
      : null;
    if (pendingRoute) return pendingRoute;
    // Route and authorize the actual model first. A child or Guardian can be
    // sent with its parent's model and rewritten before leaving the proxy.
    if (model === DEEPSEEK_V41_GATEWAY_MODEL && isPlainObject(body)
      && isDeepSeekV41GatewayReplay({ ...body, model }, ctx, authInjection)
      && normalizeDeepSeekV41ToolHistory(body).kind === 'invalid') {
      return rejectAmbiguousDeepSeekReplay();
    }
    const gatewayKey = _readGatewayKey();
    const selectedRouting = subagentRoute
      ? getProviderRoutingDescriptor(
          subagentRoute.providerId,
          'codex',
          subagentRoute.catalogModel,
        )
      : sessionId
        ? getSessionRoutingDescriptor(sessionId, 'codex', model || undefined)
        : null;
    const catalogSelectedModel = getActiveCatalog().providers.find(p => p.id === explicitProviderId)?.models.codex?.find(m => m.id === model);
    const selectedModel = catalogSelectedModel && modelWithInterface(catalogSelectedModel, selectedRouting?.modelInterface);
    const selectedOAuthResponses = !!model && selectedRouting?.authStrategy === 'oauth-token'
      && (selectedRouting.wireProtocol ?? 'openai-responses') === 'openai-responses';
    const withSelectedCopilotHeaders = (decision: RoutingDecision | null) => withCopilotForwardHeaders(
      decision, selectedOAuthResponses, ctx,
    );
    const selectedUsesLocalBridge =
      ctx.method === 'POST'
      && Boolean(model)
      && (
        needsNativeBridge(selectedModel, selectedRouting)
        || selectedRouting?.wireProtocol === 'openai-chat'
        || selectedRouting?.wireProtocol === 'anthropic-messages'
      );
    if (explicitProviderId === 'cindy-local-ollama') {
      log.debug('codex managed ollama route', {
        sessionId,
        providerId: explicitProviderId,
        wireProtocol: selectedRouting?.wireProtocol ?? null,
        bridgeKind: selectedUsesLocalBridge ? 'local-bridge' : 'passthrough',
        upstream: selectedRouting?.upstream ?? null,
        method: ctx.method,
        path: ctx.url.split('?', 1)[0],
      });
    }

    if (subagentRoute) {
      if (
        selectedRouting?.authStrategy === 'oauth-passthrough'
        && authInjection !== 'oauth-bearer'
      ) {
        if (!readSubagentOAuth) {
          return unresolvedCollabSpawnRouteDecision();
        }
        // The parent stays ephemeral. Fetch subscription credentials only when
        // an explicit child route actually dispatches to the official backend.
        const credentialRevision = getProviderRouteCredentialRevision(subagentRoute.providerId);
        return readSubagentOAuth(subagentRoute.providerId).then((auth) => ({
          upstreamOverride: CODEX_OAUTH_UPSTREAM,
          headerOverride: {
            authorization: `Bearer ${auth.accessToken}`,
            ...(auth.accountId ? { 'chatgpt-account-id': auth.accountId } : {}),
          },
          ...(!auth.accountId ? { headerDelete: ['chatgpt-account-id'] } : {}),
          dispatchGenerationValid: () => sourceHostAlive()
            && !isProviderRouteMutationInProgress(subagentRoute.providerId)
            && getProviderRouteCredentialRevision(subagentRoute.providerId) === credentialRevision
            && threadToSession.get(threadId) === sessionId
            && subagentRouteByThread.get(threadId) === subagentRoute
            && auth.canDispatch(),
        })).catch(() => unresolvedCollabSpawnRouteDecision());
      }
      if (selectedUsesLocalBridge) {
        return resolveProviderRouteById(
          subagentRoute.providerId,
          'codex',
          subagentRoute.catalogModel,
        ).then((localRoute) => {
          return createLocalBridgeDecision(
            localRoute,
            threadId ? registry.get(threadId) : undefined,
            subagentRoute.catalogModel,
            subagentRoute.catalogModel !== requestModel
              ? subagentRoute.catalogModel
              : undefined,
            ctx,
            subagentRoute.reasoningEffort,
          ) ?? unresolvedCollabSpawnRouteDecision();
        }).catch(() => oauthRefreshFailedDecision());
      }
      return resolveProviderRouteDecision(
        subagentRoute.providerId,
        'codex',
        gatewayKey,
        subagentRoute.catalogModel,
      ).then((resolved) => withSelectedCopilotHeaders(resolved?.decision ?? null) ?? unresolvedCollabSpawnRouteDecision());
    }

    // ① 该会话显式选了供应商 → 据 catalog 统一路由。thread-id header → threadToSession 反解 xdt sessionId。
    //    oauth-bearer 态全量适用;env-key 态默认全量走网关、per-session 无意义(与 decideCodexRoute 的
    //    env-key 短路一致,内置三家保持旧行为)。例外:自定义(user)供应商和 host 注入鉴权的
    //    供应商(provider-oauth-header 如 xAI、通用 Runner 的 oauth-token)必须按会话路由,
    //    因为它们的鉴权由 proxy 覆盖,不依赖 Codex 子进程凭证。
    if (sessionId && (
      authInjection === 'oauth-bearer' ||
      isUserProviderSession(sessionId) ||
      isHostInjectedAuthSession(sessionId, 'codex') ||
      selectedUsesLocalBridge
    )) {
      if (selectedUsesLocalBridge && model) {
        return resolveSessionRoute(sessionId, 'codex', model).then((localRoute) => {
          return createLocalBridgeDecision(
            localRoute,
            threadId ? registry.get(threadId) : undefined,
            model,
            model !== requestModel ? model : undefined,
            ctx,
          );
        }).catch(() => oauthRefreshFailedDecision());
      }
      // model 传给 scope 门(空串 = 控制面 GET,不受范围限制);声明了 modelPrefixes 的
      // 供应商(如 xai)只捕获自家命名空间的请求,其余回落默认路由。
      const perSession = resolveSessionRouteDecision(sessionId, 'codex', gatewayKey, model || undefined);
      if (perSession) return perSession instanceof Promise
        ? perSession.then(withSelectedCopilotHeaders)
        : withSelectedCopilotHeaders(perSession);
      // scope 门放下来的请求在 provider-oauth spawn 下没有可用凭证兜底:子进程只带占位
      // env key,直落默认网关必 401(#890 Codex review 第二轮指出)。换网关 key 给它一条
      // 真正可用的默认路由(与 cc ② 段 oauth-spawn 默认换 key 同语义);没网关 key 时保持
      // 原 null(passthrough,上游 401),行为与占位 key 直发一致,不额外兜底。
      if (authInjection === 'provider-oauth' && model) {
        const fallback = gatewayDefaultRouteDecision('codex', gatewayKey);
        if (fallback) return fallback;
        log.warn('provider-oauth session out-of-scope model but no gateway key; passthrough (预期 401)', { model });
      }
    }

    // ①.5 隐式来源(providerId/sessionProvider=null):
    //   - Chat / Anthropic Messages wire 按模型选择器相同的默认来源进入本地 bridge;
    //   - xai/grok-* 等唯一 provider-oauth 来源仍注入对应 OAuth 并透明转发。
    // 两者都必须先于 Codex 默认 ChatGPT/XD 分支，避免协议或凭证落错上游。
    if (!explicitProviderId && model) {
      if (sessionId && ctx.method === 'POST') {
        return resolveImplicitLocalBridgeRoute(model, 'codex').then((localRoute) => {
          if (localRoute) {
            return createLocalBridgeDecision(
              localRoute,
              threadId ? registry.get(threadId) : undefined,
              model,
              model !== requestModel ? model : undefined,
              ctx,
            );
          }
          const implicitProviderOAuth = resolveImplicitProviderOAuthRouteDecision(
            model,
            'codex',
            gatewayKey,
          );
          if (implicitProviderOAuth) return implicitProviderOAuth;
          return decideCodexRoute({ model, authInjection, gatewayKey, requestKey: bearerKeyFromHeaders(ctx.headers), isReplacedGatewayKey: _isReplacedGatewayKey });
        }).catch(() => oauthRefreshFailedDecision());
      }
      const implicitProviderOAuth = resolveImplicitProviderOAuthRouteDecision(model, 'codex', gatewayKey);
      if (implicitProviderOAuth) return implicitProviderOAuth;
    }

    // ③ 无会话且无 model = 不属于任何 session 的控制面请求(典型: codex models-manager 的
    //    `GET /models` 轮询)。它没有 provider 上下文可解析,默认会掉静态默认上游(网关)、带着子进程
    //    spawn 时那把凭证 —— oauth-bearer 揣的 OAuth token 在网关无效(要 sk-)→ 401。
    //    故按 spawn 凭证回它的原生后端: oauth-bearer → ChatGPT 订阅后端(只 override 上游、透传 OAuth
    //    token,等价 stock codex 订阅模式轮 /models 的去处); provider-oauth → 唯一 provider-oauth
    //    供应商的上游/令牌(当前 xAI),避免把占位 key 打到网关; env-key → 默认网关，只替换本次运行中已知被换掉的旧 key。
    //    `!model` 这道闸确保真实 /responses(永远带 model)绝不落进此分支,杜绝注册时序竞争误伤推理请求。
    if (!sessionId && !model) {
      if (authInjection === 'oauth-bearer') return { upstreamOverride: CODEX_OAUTH_UPSTREAM };
      if (authInjection === 'provider-oauth') {
        return resolveProviderOAuthControlRouteDecision('codex', gatewayKey);
      }
      return decideCodexRoute({ model, authInjection, gatewayKey, requestKey: bearerKeyFromHeaders(ctx.headers), isReplacedGatewayKey: _isReplacedGatewayKey });
    }

    // ② 未显式选供应商 → 回落默认路由，env-key 只修复已知旧凭证。
    const decision = decideCodexRoute({ model, authInjection, gatewayKey, requestKey: bearerKeyFromHeaders(ctx.headers), isReplacedGatewayKey: _isReplacedGatewayKey });
    // codex/ 折扣模型该走 gateway 换 key 但没配 key → null(passthrough), 上游大概率 401, 记一条诊断。
    if (decision === null && authInjection === 'oauth-bearer' && model
      && gatewayProviderIdForRewrittenModel(model) !== null && !gatewayKey) {
      log.warn('codex routing → gateway but no api key configured; passthrough (可能 401)', { model });
    }
    return decision;
  };
}

function createTransformRequestChain(
  filterOAuthReplayReasoning: (body: unknown, ctx: RequestTransformCtx) => Record<string, unknown> | null,
  frozenAuthInjection?: CodexProxyAuthInjection,
  execAdapter = createCodexResponsesCompatibilityAdapter({ logger: log }),
  pricing: XaiRequestPricing = new Map(),
  /** 是否是供应商分享受邀者的 proxy，沿用分享来源隔离与请求转换规则。 */
  guest = false,
  onPlaintextResponse?: (ctx: RequestTransformCtx) => void,
): RequestTransform[] {
  const execFunctionAdapterTransform: RequestTransform = (body, ctx) => {
    if (!isPlainObject(body)) return null;
    const { providerId, routing } = responsesCompatibilityRoute(body, ctx, frozenAuthInjection);
    if ((routing?.wireProtocol ?? 'openai-responses') !== 'openai-responses'
      || routing?.supportsResponsesCustomTools !== false) return null;
    const gatewayEndpoint = providerId === 'xd' ? claudeUpstreamEndpoint().trim() : '';
    const upstreamBase = ctx.upstreamBase ?? (gatewayEndpoint
      ? buildCodexGatewayBaseUrl(gatewayEndpoint)
      : routing.upstream);
    const model = rewriteChatBridgeModel(String(body.model ?? ''), routing.modelIdRewrite?.stripPrefix);
    // Only known provider endpoints or the existing XD model contract lower namespaces.
    const endpoint = new URL(upstreamBase);
    const knownEndpoint = ['api.x.ai', 'cli-chat-proxy.grok.com', 'api.deepseek.com'].includes(endpoint.hostname)
      || VOLCENGINE_ARK_CHAT_HOST_RE.test(endpoint.hostname);
    const requestModel = String(body.model ?? '');
    const gatewayDialect = providerId === 'xd' && isXdGatewayUpstream(upstreamBase) &&
      (isXdGrokWireModel(requestModel) || /^(?:deepseek\/|bytedance-seed\/|doubao-seed-)/.test(requestModel));
    const lowerNamespaces = knownEndpoint || gatewayDialect;
    const adapted = execAdapter.adaptRequest(lowerNamespaces ? prepareCodexPlaintextCollaborationRequest(body) : body, ctx.reqId,
      { harness: 'codex', protocol: 'openai-responses', upstreamBase, model }, lowerNamespaces);
    // This selected compatibility path lowers private namespaces to public
    // function tools. Its replies carry plaintext, unlike native Responses.
    if (adapted && lowerNamespaces) onPlaintextResponse?.(ctx);
    return adapted;
  };
  const providerRequestTransform: RequestTransform = (body, ctx) => {
    if (!isPlainObject(body) || !ctx.upstreamBase) return null;
    const routing = responsesCompatibilityRouting(body, ctx, frozenAuthInjection);
    if ((routing?.wireProtocol ?? 'openai-responses') !== 'openai-responses') return null;
    // This runs after model rewriting and existing fail-closed search policy.
    const next = normalizeProviderRequest(body, { harness: 'codex', protocol: 'openai-responses', upstreamBase: ctx.upstreamBase, model: String(body.model ?? '') });
    return next === body ? null : next;
  };
  providerRequestTransform.errorMode = 'reject-request';
  execFunctionAdapterTransform.errorMode = 'reject-request';
  execFunctionAdapterTransform.onRequestSettled = (requestId) => {
    execAdapter.releaseResponse(requestId);
  };
  const stripResponsesItemIds = createActiveStripTransform({
    controller: responsesItemIdStripController,
    enabled: () => true,
    strip: stripNonCanonicalResponsesItemIdsFromBody,
  });
  const transforms: RequestTransform[] = [
    createArmedHttpRecoveryStripTransform(),
    createActiveStripTransform({
      controller: encryptedStripController,
      enabled: isSilentEncryptedRetryEnabled,
      strip: stripEncryptedContentFromBody,
    }),
    createActiveStripTransform({
      controller: imageGenerationStripController,
      enabled: () => true,
      strip: stripImageGenerationItemsWithoutIdFromBody,
    }),
    // Guardian uses an isolated child thread. Resolve its parent business
    // session and select that session's real provider model before provider
    // compatibility transforms inspect the request.
    createProviderAwareGuardianReviewerTransform(frozenAuthInjection),
    // collab_spawn 的首个 HTTP 请求可能早于 thread/started / spawn item。强制路由
    // transform 先懒登记血缘，随后 instructions transform 才能在同一请求注入产品提示词。
    createForcedSubagentRequestTransform(),
    createCodexTransform(),
    createLockedSubagentExecGuardTransform(),
    createGatewayNativeWebSearchTransform(frozenAuthInjection),
    // 必须先于 xAI/MiniMax 兼容改写:先把供应商绑定的历史项降级成标准 message，
    // 后续针对具体供应商的 input 归一化才能稳定处理。
    createCrossProviderCompactionCompatTransform(),
    // 必须在 compaction 降级之后:自定义 LiteLLM 别名首次 422 会激活本 strip,
    // 若先于降级跑,会把 compaction 当未知 type 丢掉,明文「早期上下文不可用」提示就没了。
    createActiveStripTransform({
      controller: xaiModelInputStripController,
      enabled: () => true,
      strip: sanitizeXaiModelInputFromBody,
    }),
    // issue #4738: 上游拒绝过一次不合规 message/reasoning id 后, 该 thread 后续每次发送
    // 前都预洗, 避免每轮先 400 再重试。
    (body, ctx) => {
      // Remove orphaned references while foreign reasoning still has its item ID.
      const compatible = filterOAuthReplayReasoning(body, ctx);
      return stripResponsesItemIds(compatible ?? body, ctx) ?? compatible;
    },
    // issue #4227: 同理, 上游拒绝过一次超长 item id 后, 该 thread 后续发送前预改写。
    createActiveStripTransform({
      controller: responsesItemIdLengthStripController,
      enabled: () => true,
      strip: shortenOversizedResponsesItemIdsFromBody,
    }),
    // Providers that explicitly lack Responses custom tools still accept ordinary
    // functions. Adapt before provider sanitizers, then restore custom_tool_call
    // events on the matching response stream.
    createDeepSeekV41ReplayTransform(frozenAuthInjection),
    execFunctionAdapterTransform,
    createStrictGatewayHistoryCompatTransform(),
    // Gateway / LiteLLM / 自定义 grok 不走 xAI 订阅 transform，但仍必须在
    // ModelInput deserialize 前洗 input[]。订阅直连那条会再洗一次（幂等）。
    createXaiModelInputSanitizeTransform(),
    sanitizeDeepSeekV4CustomTools,
    createXaiResponsesCompatTransform(pricing),
    createGatewayGrokResponsesCompatTransform(frozenAuthInjection),
    createByteDanceSeedResponsesCompatTransform(),
    createMiniMaxResponsesCompatTransform(),
    createProviderModelRewriteTransform(frozenAuthInjection),
    providerRequestTransform,
    createArmedHttpRecoveryStripTransform(true),
    createActiveStripTransform({
      controller: responsesToolAudioStripController,
      enabled: () => true,
      strip: stripResponsesToolAudioFromBody,
      scopeByUpstream: true,
    }),
    createActiveStripTransform({
      controller: responsesReasoningContentStripController,
      enabled: () => true,
      strip: stripResponsesReasoningContentFromBody,
    }),

    // This covers native-custom routes and tool-less /responses/compact without changing call_id.
    normalizeResponsesToolItemIds,
    createActiveStripTransform({
      controller: responsesToolCallHistoryStripController,
      enabled: () => true,
      strip: normalizeRepeatedResponseToolCallIdsFromBody,
    }),
    stripNonAnthropicFields,
  ];
  if (process.env.XDT_CODEX_PROXY_DUMP_TRANSFORMED_BODY === '1') {
    transforms.push(createDumpTransform());
  }
  // 档位与模型改写都在上面收敛。卡片读的观察身份必须是这份最终会发出去的值。
  // 放在调试转储之后：转储只是旁路，不能盖掉它记下的出站身份。
  transforms.push(createObservedSubagentIdentityTransform());
  return transforms;
}

/**
 * threadId → 该 thread 最近一次转发的**实际出口 origin**。
 *
 * 「后端不可达」诊断要报的出站路径必须属于这次失败的请求。resolver 侧的快照按上游
 * origin 分桶,但光有 origin 不够:codex 的出口随会话选定的 provider 变(订阅直连
 * ChatGPT、网关、xAI、自定义供应商),多会话并发时「按时间戳挑最新」只是猜测,可能
 * 把另一个会话的判定报到本次故障上。这里在转发前记下每个 thread 的实际出口,诊断按
 * threadId 精确取。
 *
 * 记录点选在 routingTransform 外层而非 responseObserver:observer 要等响应回来才跑,
 * 而上游不可达时压根没有响应 —— 那恰恰是诊断最需要它的时刻。
 *
 * 另一个副产品:只有请求**真的经过本 loopback proxy** 时才会有记录。gateway-key
 * fallback 下 codexProxyActive=false、codex 直连 gateway,这个 transform 不跑,于是
 * 查不到映射、诊断退回通用文案 —— 而不是报一条本次根本没走过的陈旧路径。
 */
const codexThreadUpstreamOrigin = new Map<string, string>();
const CODEX_THREAD_UPSTREAM_MAX_ENTRIES = 256;

/**
 * 记录 thread 的出口 origin。两个调用点共用(routingTransform 包装层与 chat bridge
 * 分支),守卫集中在这里 —— 分散写必然有一处漏掉 'unknown' 排除或漏掉 try/catch。
 *
 * `selectedThreadIdFromHeaders` 对无 thread 的请求(典型: models-manager 的
 * `GET /models` 轮询)回落到字面量 'unknown';那不是一个 thread,记进去只会污染桶,
 * 而诊断永远是用真实 threadId 来查的。
 *
 * 任何异常一律吞掉:这是诊断旁路,绝不能反过来影响转发。
 */
function recordCodexThreadUpstreamForDiagnostics(
  threadId: string | undefined,
  upstream: string,
): void {
  try {
    if (!threadId || threadId === 'unknown') return;
    const origin = new URL(upstream).origin;
    if (
      codexThreadUpstreamOrigin.size >= CODEX_THREAD_UPSTREAM_MAX_ENTRIES
      && !codexThreadUpstreamOrigin.has(threadId)
    ) {
      codexThreadUpstreamOrigin.clear();
    }
    codexThreadUpstreamOrigin.set(threadId, origin);
  } catch {
    // 上游串解析不出 origin(或其它意外)→ 不记,转发照常。
  }
} function getCodexThreadUpstreamOrigin(threadId: string): string | null {
  return codexThreadUpstreamOrigin.get(threadId) ?? null;
} function resetCodexThreadUpstreamForTest(): void {
  codexThreadUpstreamOrigin.clear();
} function withCodexUpstreamRecording(
  inner: RoutingTransform,
  defaultUpstream: () => string,
): RoutingTransform {
  return (body, ctx) => {
    const result = inner(body, ctx);
    const record = (decision: RoutingDecision | null): RoutingDecision | null => {
      try {
        // localHandler 的上游在这一层**看不见**(它由产生 decision 的分支自己持有),
        // 所以这里跳过,由那些分支自行记录 —— chat bridge 就在它的 .then 里记了。
        // 注意:localHandler 不代表「不出网」(chat bridge 自己用 outboundFetch 打
        // route.routing.upstream),只代表「不走 compat-proxy 的转发层」。
        if (!decision?.localHandler) {
          recordCodexThreadUpstreamForDiagnostics(
            selectedThreadIdFromHeaders(ctx.headers),
            decision?.upstreamOverride ?? defaultUpstream(),
          );
        }
      } catch {
        // 诊断旁路:记录失败就不记,转发照常。
      }
      return decision;
    };
    return result instanceof Promise ? result.then(record) : record(result);
  };
}

async function createCodexProxyHandle(
  frozenAuthInjection?: CodexProxyAuthInjection,
  frozenCustomProviderRoutes?: readonly CodexCustomProviderRoute[],
  guestProviderId?: string,
  guestSessionId?: string,
): Promise<ProxyHandle> {
  const execAdapter = createCodexResponsesCompatibilityAdapter({ logger: log });
  let alive = true;
  let proxyHandle: ProxyHandle | null = null;
  let guestWsFallbackToHttp = false;
  const proxyAliveAbort = new AbortController();
  const pricing: XaiRequestPricing = new Map();
  // requestCtx and transformCtx share this request-owned headers object. A weak
  // identity marker cannot be forged by header values or leak into the next request;
  // it also needs no settlement bookkeeping for cancelled/local-handler requests.
  const crossProviderRequests = new WeakSet<Readonly<Record<string, string>>>();
  const plaintextCollaborationResponses = new WeakSet<Readonly<Record<string, string>>>();
  const activateCallIdRecovery = createArmedHttpRecoveryStripTransform(true, responsesCallIdLengthRule.id);
  const applyConfirmedCallIdLimit = createActiveStripTransform({
    controller: responsesCallIdLengthStripController,
    enabled: responsesCallIdLengthRule.enabled,
    strip: responsesCallIdLengthRule.strip,
    threadIdHeaders: responsesCallIdLengthRule.threadIdHeaders,
    scopeByUpstream: true,
  });
  const normalizeReplayCallIds: RequestTransform = (body, ctx) => {
    if (!ctx.upstreamBase || !isResponsesReplayPath(ctx.url)) return null;
    activateCallIdRecovery(body, ctx);
    return shortenOpenAiReplayCallIds(body, ctx) ?? applyConfirmedCallIdLimit(body, ctx);
  };
  const modelRoute = createModelRoutingTransform(frozenAuthInjection, frozenCustomProviderRoutes, () => alive,
    ctx => { crossProviderRequests.add(ctx.headers); }, guestSessionId);
  // 供应商分享受邀者的任务：先过受邀者守门，只经分享的那一个供应商出站。
  const guestAccount = guestProviderId ? getSessionSubscriptionAccount(guestSessionId) : undefined;
  const guestGuard = guestProviderId ? createCodexGuestRoutingGuard(guestProviderId, frozenAuthInjection, guestSessionId, frozenCustomProviderRoutes, guestAccount) : undefined;
  const route: RoutingTransform = guestGuard
    ? async (body, ctx) => {
      const guarded = await guestGuard(body, ctx);
      return guarded !== undefined ? guarded : modelRoute(body, ctx);
    }
    : modelRoute;
  const frozenReasoning = createCustomProviderReasoningTransform(frozenCustomProviderRoutes);
  const replayProjection = new WeakMap<Readonly<Record<string, string>>, { deferred: boolean; openAiSubscription: boolean }>();
  const filterOAuthReplayReasoning = (body: unknown, ctx: RequestTransformCtx) =>
    replayProjection.get(ctx.headers)?.openAiSubscription && isPlainObject(body) && body.store === false
      ? stripIncompatibleOAuthReasoning(body) : null;
  const projectResponsesReplay: RequestTransform = (body, ctx) => {
    const compatible = filterOAuthReplayReasoning(body, ctx);
    return normalizeReplayCallIds(compatible ?? body, ctx) ?? compatible;
  };
  // Bind the diagnostic to the resolved upstream request, before the response
  // can race a session provider change or follow a namespaced child route.
  const localCustomResponses = new WeakSet<Readonly<Record<string, string>>>();
  const routeWithUsageEncoding: RoutingTransform = (body, ctx) => {
    if (ctx.method === 'POST' && ctx.url.split('?', 1)[0]?.endsWith('/responses')) {
      const threadId = selectedThreadIdFromHeaders(ctx.headers);
      if (threadId && threadToSession.has(threadId)) {
        capacityRequestByThread.set(threadId, new WeakRef(ctx.headers));
        upstreamCapacityByThread.delete(threadId);
      }
    }
    observeDownshiftRequest(body, ctx);
    const prepareForward = (decision: RoutingDecision | null): RoutingDecision | null | Promise<RoutingDecision | null> => {
      const model = isPlainObject(body) && typeof body.model === 'string' ? body.model : '';
      const context = providerContextForRequest(ctx.headers, model);
      const customPath = parseCodexCustomProviderPath(ctx.url);
      const customProviderId = customPath.kind === 'route' ? customProviderRouteSnapshot(customPath.routeId, frozenCustomProviderRoutes)?.providerId : null;
      decision = withSubscriptionFastRequestPolicy(decision, {
        sessionId: context.sessionId ?? guestSessionId,
        providerId: customProviderId ?? gatewayProviderIdForRewrittenModel(model) ?? context.providerId ?? guestProviderId
          ?? (gatewayProviderIdForRewrittenModel(model) ? null : (frozenAuthInjection ?? getCodexProxyAuthInjection()) === 'oauth-bearer' ? 'openai' : null),
      }, ctx);
      const finishForward = (decision: RoutingDecision | null): RoutingDecision | null => {
        if (ports.diagnoseLocalResponsesLifecycle && decision?.upstreamOverride && !decision.localHandler && !guestProviderId
          && ctx.method === 'POST' && ctx.url.split('?', 1)[0]?.replace(/\/+$/, '').endsWith('/responses')
          && (customPath.kind === 'not-custom-provider-route' || (customPath.kind === 'route' && customPath.pathKind === 'responses'))
          && context.sessionId && !hasHostedSessionModelAccess(context.sessionId)
          && !guestProviderRouteForSession(context.sessionId) && !headerValue(ctx.headers, 'x-openai-subagent')
          && !context.subagentRoute
          && getActiveCatalog().providers.some(provider =>
            provider.id === (customProviderId ?? context.providerId) && provider.source === 'user')) {
          const routing = customPath.kind === 'route'
            ? customProviderRouteSnapshot(customPath.routeId, frozenCustomProviderRoutes)?.responseRoutingByModel[model]
            : getSessionRoutingDescriptor(context.sessionId, 'codex', model);
          if (routing && (routing.wireProtocol ?? 'openai-responses') === 'openai-responses'
            && routing.upstream.replace(/\/+$/, '') === decision.upstreamOverride.replace(/\/+$/, '')) {
            localCustomResponses.add(ctx.headers);
          }
        }
        const rewrite = decision?.transformRequestBody;
        if (decision && !decision.localHandler && isResponsesReplayPath(ctx.url)) {
          const openAiSubscription = ctx.method === 'POST' && decision.upstreamOverride === CODEX_OAUTH_UPSTREAM;
          if (rewrite || openAiSubscription) replayProjection.set(ctx.headers, { deferred: !!rewrite, openAiSubscription });
          if (rewrite) {
            decision = { ...decision, transformRequestBody: async (raw, transformCtx) => {
              const rewritten = await rewrite(raw, transformCtx);
              let parsed: unknown;
              try { parsed = JSON.parse(rewritten.body.toString('utf8')); } catch { return rewritten; }
              const normalized = projectResponsesReplay(parsed, transformCtx);
              return normalized ? { ...rewritten, body: Buffer.from(JSON.stringify(normalized)) } : rewritten;
            } };
          }
        }
        if (!decision?.localHandler && guestProviderId && (isOpenAiSubscriptionProviderId(guestProviderId) || guestAccount?.sharedProviderId === guestProviderId))
          return { ...decision, headerOverride: { ...decision?.headerOverride, 'accept-encoding': 'identity' } };
        // These handlers construct Responses items from Chat/Anthropic/Pi tool
        // calls. Native Responses forwarding never establishes this proof.
        if (decision?.localHandler) plaintextCollaborationResponses.add(ctx.headers);
        if (decision?.localHandler || ctx.method !== 'POST' || !ctx.url.split('?', 1)[0]?.endsWith('/responses')) return decision;
        if (!isXaiUpstream(decision?.upstreamOverride ?? '') && !localCustomResponses.has(ctx.headers)) return decision;
        // Response observers receive raw wire bytes. Negotiate plaintext for every routed
        // Responses request so capacity errors cannot be hidden by gzip or brotli framing.
        return { ...decision, headerOverride: { ...decision?.headerOverride, 'accept-encoding': 'identity' } };
      };
      if (ports.withRuntimeModelRequestPolicy && context.sessionId && !guestProviderId
        && !hasHostedSessionModelAccess(context.sessionId)
        && !guestProviderRouteForSession(context.sessionId)
        && !headerValue(ctx.headers, 'x-openai-subagent') && !context.subagentRoute) {
        const sessionId = context.sessionId;
        const adjusted = ports.withRuntimeModelRequestPolicy(decision, {
          sessionId,
          agentKind: 'codex',
          providerId: customProviderId ?? context.providerId,
          companionEligible: () => sessionToThread.get(sessionId) === selectedThreadIdFromHeaders(ctx.headers)
            && !hasHostedSessionModelAccess(sessionId) && !guestProviderRouteForSession(sessionId),
        }, ctx);
        return adjusted instanceof Promise ? adjusted.then(finishForward) : finishForward(adjusted);
      }
      return finishForward(decision);
    };
    const decision = route(body, ctx);
    return decision instanceof Promise ? decision.then(prepareForward) : prepareForward(decision);
  };
  const attachmentRecovery = createAttachmentRecovery(sessionIdFromHeaders);
  const requestSizeController = createRequestSizeController(sessionIdFromHeaders, imagePreprocessor, (headers, model) =>
      providerContextForRequest(headers, model).providerId ?? guestProviderId
        ?? gatewayProviderIdForRewrittenModel(model)
        ?? ((frozenAuthInjection ?? getCodexProxyAuthInjection()) === 'oauth-bearer' ? 'openai' : 'xd'));
  const fitWebSocketRequest = async (
    request: Buffer,
    parsed: unknown,
    fullReplay: boolean,
    ctx: { url: string; headers: Readonly<Record<string, string>> },
    signal: AbortSignal,
  ): Promise<Buffer> => {
    if (ports.transformWebSocketModelRequest && !guestProviderId && !headerValue(ctx.headers, 'x-openai-subagent')) {
      const wsSessionId = sessionIdFromHeaders(ctx.headers);
      if (wsSessionId && !hasHostedSessionModelAccess(wsSessionId) && !guestProviderRouteForSession(wsSessionId)) {
        const wsModel = isPlainObject(parsed) && typeof parsed.model === 'string' ? parsed.model : '';
        const wsCtx = providerContextForRequest(ctx.headers, wsModel);
        if (!wsCtx.subagentRoute) {
          const next = await ports.transformWebSocketModelRequest(
            request,
            parsed,
            {
              sessionId: wsSessionId,
              agentKind: 'codex',
              providerId: wsCtx.providerId,
              companionEligible: () => sessionToThread.get(wsSessionId) === selectedThreadIdFromHeaders(ctx.headers)
                && !hasHostedSessionModelAccess(wsSessionId) && !guestProviderRouteForSession(wsSessionId),
            },
            signal,
          );
          if (next !== request) {
            request = next;
            try { parsed = JSON.parse(request.toString('utf8')); } catch { /* keep raw bytes */ }
          }
        }
      }
    }
    const context = { reqId: 0, method: 'POST', url: ctx.url, headers: ctx.headers };
    try {
      const controlled = await requestSizeController.control(request, 'responses', {
        context, signal, route: requestSizeController.route?.(context, parsed) ?? {},
        allowRemoval: fullReplay && requestSizeController.enabled?.() !== false,
        triggerBytes: CODEX_WEBSOCKET_MESSAGE_LIMIT_BYTES,
        targetBytes: CODEX_WEBSOCKET_MESSAGE_TARGET_BYTES,
      });
      if (controlled) {
        request = controlled.body;
        log.info('request size control applied', { reqId: 0, transport: 'websocket',
          originalBytes: controlled.originalBytes, bytes: controlled.bytes,
          removedImages: controlled.removedImages, reason: controlled.reason });
      }
    } catch (error) {
      log.info('request size control skipped', { reqId: 0, reason: 'error', originalBytes: request.length,
        imageCount: countInlineRequestImages(request, 'responses'), errorType: error instanceof Error ? 'Error' : typeof error });
    }
    // Incremental frames only preprocess. Disabled/unavailable controllers keep
    // the existing oversized-frame recovery as their fallback.
    if (!fullReplay || request.length <= CODEX_WEBSOCKET_MESSAGE_LIMIT_BYTES) return request;
    const recover = attachmentRecovery({ reqId: 0, method: 'POST', url: ctx.url, headers: ctx.headers });
    let recovered: Buffer | null = null;
    try {
      recovered = recover
        ? await recoverOversizedMessage(request, CODEX_WEBSOCKET_MESSAGE_TARGET_BYTES, body => recover(body, CODEX_WEBSOCKET_MESSAGE_TARGET_BYTES), signal)
        : null;
    } catch {
      // Same as HTTP recovery: never log paths or payloads.
    }
    if (!recovered) {
      log.warn('oversized websocket request forwarded unchanged', { bytes: request.length });
      return request;
    }
    log.info('oversized websocket attachments preserved outside request', {
      originalBytes: request.length, recoveredBytes: recovered.length,
    });
    return recovered;
  };
  const stableWsThreadId = (headers: Readonly<Record<string, string>>): string => {
    const threadId = headerValue(headers, 'thread-id');
    if (threadId) return threadId;
    const selected = selectedThreadIdFromHeaders(headers);
    return selected !== 'unknown' && threadToSession.has(selected) ? selected : '';
  };
  const forgetProvenWsThread = (headers: Readonly<Record<string, string>>): void => {
    const stableThreadId = stableWsThreadId(headers);
    if (stableThreadId) proxyHandle?.forgetWebSocketStateForThread?.(stableThreadId);
  };
  const isWebSocketCancelFrame = (body: Record<string, unknown>): boolean =>
    body.type === 'response.cancel'
    && !('model' in body)
    && !('input' in body)
    && !('instructions' in body)
    && !('tools' in body)
    && !('generate' in body);
  const markWebSocketAccessFallback = (
    headers: Readonly<Record<string, string>>,
    isGuest: boolean,
    fallbackSessionId?: string | null,
  ): void => {
    if (isGuest) guestWsFallbackToHttp = true;
    if (fallbackSessionId) {
      wsAccessFallbackBySession.delete(fallbackSessionId);
      if (wsAccessFallbackBySession.size >= MAX_WS_FALLBACK_SESSIONS) {
        const oldest = wsAccessFallbackBySession.values().next().value;
        if (oldest !== undefined) wsAccessFallbackBySession.delete(oldest);
      }
      wsAccessFallbackBySession.add(fallbackSessionId);
    }
    forgetProvenWsThread(headers);
  };
  const canUseGuestWebSocket = (headers: Readonly<Record<string, string>>): boolean => {
    if ((frozenAuthInjection ?? getCodexProxyAuthInjection()) !== 'oauth-bearer') return false;
    if (!guestProviderId || !guestSessionId) return false;
    if (guestWsFallbackToHttp || wsAccessFallbackBySession.has(guestSessionId)) return false;
    if (headerValue(headers, 'x-openai-subagent') || subagentRouteFromHeaders(headers)) return false;
    if (readPoolExecutionRoute(guestSessionId)) return false;
    const requestSessionId = sessionIdFromHeaders(headers);
    if (requestSessionId && requestSessionId !== guestSessionId) return false;
    const grantProviderId = poolAuthorizationProvider(guestSessionId, guestProviderId);
    if (grantProviderId !== guestProviderId) return false;
    if (guestProviderRouteForSession(guestSessionId)?.providerId !== guestProviderId) return false;
    if (getSessionProvider(guestSessionId) !== guestProviderId) return false;
    let liveAccount: ReturnType<typeof getSessionSubscriptionAccount>;
    try {
      liveAccount = getSessionSubscriptionAccount(guestSessionId);
    } catch {
      return false;
    }
    if (guestAccount?.sharedProviderId || liveAccount?.sharedProviderId) {
      return guestAccount?.sharedProviderId === guestProviderId && liveAccount === guestAccount;
    }
    return isOpenAiSubscriptionProviderId(guestProviderId);
  };
  const canUseHostedOwnerWebSocket = (sessionId: string, headers: Readonly<Record<string, string>>): boolean => {
    if ((frozenAuthInjection ?? getCodexProxyAuthInjection()) !== 'oauth-bearer') return false;
    if (wsAccessFallbackBySession.has(sessionId) || wasHostedSessionModelAccessRevoked(sessionId)) return false;
    if (headerValue(headers, 'x-openai-subagent') || subagentRouteFromHeaders(headers)) return false;
    if (readPoolExecutionRoute(sessionId)) return false;
    if (!hasHostedSessionModelAccess(sessionId)) return false;
    const explicitProviderId = getSessionProvider(sessionId);
    if (!explicitProviderId || isClaudeSubscriptionProviderId(explicitProviderId)) return false;
    let liveAccount: ReturnType<typeof getSessionSubscriptionAccount>;
    try {
      liveAccount = getSessionSubscriptionAccount(sessionId);
    } catch {
      return false;
    }
    if (liveAccount?.sharedProviderId) {
      return liveAccount.sharedProviderId === explicitProviderId;
    }
    return isOpenAiSubscriptionProviderId(explicitProviderId);
  };
  type BoundWebSocketAccess =
    | { kind: 'guest'; binding: NonNullable<ReturnType<typeof captureGuestProviderRoute>> }
    | {
        kind: 'hosted';
        sessionId: string;
        providerId: string;
        access: NonNullable<ReturnType<typeof captureHostedSessionModelAccess>>;
        account: ReturnType<typeof getSessionSubscriptionAccount>;
      };
  const buildWebSocketTransforms = (
    ctx: { url: string; headers: Readonly<Record<string, string>> },
    bound?: BoundWebSocketAccess,
  ) => {
    const wsThreadId = selectedThreadIdFromHeaders(ctx.headers);
    const pendingGuestUsageRecorders: Array<{ responseId?: string; record: (value: unknown) => void }> = [];
    return codexTextOnlyWebSocketTransforms(
      () => isCodexTextOnly(wsThreadId),
      true,
      async (message, signal) => {
        const body: unknown = JSON.parse(message.toString('utf8'));
        let authorizedGuestModel: string | null = null;
        let fallbackSessionId: string | null = guestSessionId ?? null;
        let revalidateAfterFit: (() => boolean | Promise<boolean>) | undefined;
        if (guestProviderId) {
          const activeGuest = bound?.kind === 'guest'
            ? bound.binding
            : (guestSessionId ? captureGuestProviderRoute(guestSessionId) : null);
          const guestValid = (): boolean => alive
            && !signal.aborted
            && !!guestSessionId
            && !!activeGuest
            && activeGuest.providerId === guestProviderId
            && activeGuest.isCurrent()
            && canUseGuestWebSocket(ctx.headers);
          const authorizeGuestModel = async (model: string): Promise<boolean> => {
            if (!guestValid()) return false;
            const allowed = await guestProviderModelAllowed(guestProviderId, model, guestSessionId);
            if (!allowed || !guestValid()) return false;
            const offered = await guestProviderOffersModel(guestProviderId, 'codex', model, guestSessionId);
            return offered && guestValid();
          };
          if (!guestValid() || !isPlainObject(body)) {
            markWebSocketAccessFallback(ctx.headers, true, guestSessionId);
            throw new Error('CODEX_WEBSOCKET_GUEST_ACCESS_DENIED');
          }
          if (!isWebSocketCancelFrame(body)) {
            const model = typeof body.model === 'string' ? body.model.trim() : '';
            if (!model || gatewayProviderIdForRewrittenModel(model) !== null
              || !await authorizeGuestModel(model)) {
              markWebSocketAccessFallback(ctx.headers, true, guestSessionId);
              throw new Error('CODEX_WEBSOCKET_GUEST_MODEL_DENIED');
            }
            authorizedGuestModel = model;
          }
          revalidateAfterFit = authorizedGuestModel
            ? () => authorizeGuestModel(authorizedGuestModel!)
            : guestValid;
        } else if (bound?.kind === 'hosted') {
          fallbackSessionId = bound.sessionId;
          const hostedValid = (): boolean => alive
            && !signal.aborted
            && bound.access.isCurrent()
            && getSessionProvider(bound.sessionId) === bound.providerId
            && (() => {
              try { return getSessionSubscriptionAccount(bound.sessionId) === bound.account; }
              catch { return false; }
            })()
            && canUseHostedOwnerWebSocket(bound.sessionId, ctx.headers);
          const authorizeHostedModel = (model: string): boolean =>
            hostedValid()
            && hostedProviderOffersModel(bound.sessionId, bound.providerId, 'codex', model)
            && hostedValid();
          if (!hostedValid() || !isPlainObject(body)) {
            markWebSocketAccessFallback(ctx.headers, false, bound.sessionId);
            throw new Error('CODEX_WEBSOCKET_HOSTED_ACCESS_DENIED');
          }
          let authorizedHostedModel: string | null = null;
          if (!isWebSocketCancelFrame(body)) {
            const model = typeof body.model === 'string' ? body.model.trim() : '';
            if (!model || gatewayProviderIdForRewrittenModel(model) !== null
              || !authorizeHostedModel(model)) {
              markWebSocketAccessFallback(ctx.headers, false, bound.sessionId);
              throw new Error('CODEX_WEBSOCKET_HOSTED_MODEL_DENIED');
            }
            authorizedHostedModel = model;
          }
          revalidateAfterFit = authorizedHostedModel
            ? () => authorizeHostedModel(authorizedHostedModel!)
            : hostedValid;
        } else {
          const liveSessionId = sessionIdFromHeaders(ctx.headers);
          if (liveSessionId && (
            guestProviderRouteForSession(liveSessionId)
            || hostedWebSocketSessionIds.has(liveSessionId)
            || hasHostedSessionModelAccess(liveSessionId)
            || wasHostedSessionModelAccessRevoked(liveSessionId)
          )) {
            fallbackSessionId = liveSessionId;
            if (guestProviderRouteForSession(liveSessionId)
              || !canUseHostedOwnerWebSocket(liveSessionId, ctx.headers)
              || !isPlainObject(body)) {
              markWebSocketAccessFallback(ctx.headers, false, liveSessionId);
              throw new Error('CODEX_WEBSOCKET_HOSTED_ACCESS_DENIED');
            }
            const liveProviderId = getSessionProvider(liveSessionId);
            const authorizeLiveHosted = (model: string | null): boolean => alive
              && !signal.aborted
              && !guestProviderRouteForSession(liveSessionId)
              && canUseHostedOwnerWebSocket(liveSessionId, ctx.headers)
              && !!liveProviderId
              && getSessionProvider(liveSessionId) === liveProviderId
              && (model === null || hostedProviderOffersModel(liveSessionId, liveProviderId, 'codex', model));
            let liveHostedModel: string | null = null;
            if (!isWebSocketCancelFrame(body)) {
              const model = typeof body.model === 'string' ? body.model.trim() : '';
              if (!model || gatewayProviderIdForRewrittenModel(model) !== null
                || !authorizeLiveHosted(model)) {
                markWebSocketAccessFallback(ctx.headers, false, liveSessionId);
                throw new Error('CODEX_WEBSOCKET_HOSTED_MODEL_DENIED');
              }
              liveHostedModel = model;
            }
            revalidateAfterFit = () => authorizeLiveHosted(liveHostedModel);
          }
        }
        // A subsequent WebSocket sample also supersedes any HTTP compaction denial
        // and any earlier upstream capacity observation for this thread.
        downshiftByThread.delete(wsThreadId);
        capacityRequestByThread.delete(wsThreadId);
        upstreamCapacityByThread.delete(wsThreadId);
        const context = providerContextForRequest(ctx.headers, isPlainObject(body) && typeof body.model === 'string' ? body.model : '');
        const fastSessionId = context.sessionId ?? guestSessionId;
        const fastProviderId = context.providerId ?? guestProviderId ?? 'openai';
        const restricted = restrictSubscriptionRequest(body, fastSessionId, fastProviderId);
        const sanitizedReasoning = stripIncompatibleOAuthReasoning(restricted ?? body) ?? restricted;
        const next = shortenCodexCallIds(sanitizedReasoning ?? body) ?? sanitizedReasoning;
        const request = next ? Buffer.from(JSON.stringify(next)) : message;
        const fullReplay = isFullCodexWebSocketReplay(body);
        let fitted = await fitWebSocketRequest(request, next ?? body, fullReplay, ctx, signal);
        if (revalidateAfterFit && !await revalidateAfterFit()) {
          markWebSocketAccessFallback(ctx.headers, Boolean(guestProviderId), fallbackSessionId);
          throw new Error('CODEX_WEBSOCKET_ACCESS_REVOKED');
        }
        // Re-check fast policy after async fitting so a mid-flight policy tightening cannot leak Fast intent.
        if (restricted === null && restrictSubscriptionRequest(body, fastSessionId, fastProviderId) !== null) {
          const fittedParsed: unknown = JSON.parse(fitted.toString('utf8'));
          const lateRestricted = restrictSubscriptionRequest(fittedParsed, fastSessionId, fastProviderId);
          if (lateRestricted !== null) fitted = Buffer.from(JSON.stringify(lateRestricted));
        }
        if (authorizedGuestModel && guestSessionId) {
          const recorder = captureGuestRequestUsage(guestSessionId, authorizedGuestModel);
          if (recorder) {
            if (pendingGuestUsageRecorders.length >= 32) pendingGuestUsageRecorders.shift();
            pendingGuestUsageRecorders.push({ record: recorder });
          }
        }
        return fitted;
      },
      (message) => {
        observeInboundWebSocketCapacity(wsThreadId, message);
        observeInboundWebSocketUsage(ctx.headers, wsThreadId, message);
        if (guestSessionId && pendingGuestUsageRecorders.length > 0
          && message.length > 0 && message.length <= CODEX_USAGE_WS_INSPECT_MAX_BYTES
          && (message.includes('"response.created"')
            || message.includes('"response.completed"')
            || message.includes('"response.incomplete"')
            || message.includes('"response.failed"')
            || message.includes('"response.cancelled"')
            || message.includes('"error"'))) {
          const parsed = parseJsonObject(message.toString('utf8'));
          const type = typeof parsed?.type === 'string' ? parsed.type : '';
          const responseObj = isPlainObject(parsed?.response) ? parsed.response : null;
          const responseId = typeof responseObj?.id === 'string' ? responseObj.id : '';
          if (type === 'response.created') {
            if (responseId) {
              const unbound = pendingGuestUsageRecorders.find((entry) => !entry.responseId);
              if (unbound) unbound.responseId = responseId;
            }
          } else if (type === 'response.completed' || type === 'response.incomplete'
            || type === 'response.failed' || type === 'response.cancelled') {
            const idx = responseId
              ? pendingGuestUsageRecorders.findIndex((entry) => entry.responseId === responseId)
              : -1;
            const targetIdx = idx >= 0 ? idx : 0;
            const [entry] = pendingGuestUsageRecorders.splice(targetIdx, 1);
            if (entry && (type === 'response.completed' || type === 'response.incomplete')) {
              entry.record(parsed);
            }
          } else if (type === 'error') {
            // Only pop a request that never received response.created; once a response
            // was created, its terminal response.failed/completed event owns settlement.
            const unstartedIdx = pendingGuestUsageRecorders.findIndex((entry) => !entry.responseId);
            if (unstartedIdx >= 0) pendingGuestUsageRecorders.splice(unstartedIdx, 1);
          }
        }
      },
    );
  };
  const handle = await createAnthropicCompatProxy({
    // 默认上游 = gateway(含 /v1)；普通模型 + oauth 由 routingTransform 覆盖到 ChatGPT。
    upstream: () => buildCodexGatewayBaseUrl(),
    ...(ports.authorizeInbound ? { authorizeInbound: ports.authorizeInbound } : {}),
    transformRequest: createTransformRequestChain(
      filterOAuthReplayReasoning, frozenAuthInjection, execAdapter, pricing, guestProviderId !== undefined,
      ctx => { plaintextCollaborationResponses.add(ctx.headers); },
    ).map(
      (transform): RequestTransform => {
        // Namespaced Responses use a frozen Provider route. Preserve its native
        // fields and model. The dedicated transform below reconciles effort
        // against that same snapshot; ordinary session/catalog transforms stay out.
        const scoped: RequestTransform = (body, ctx) => {
          if (crossProviderRequests.has(ctx.headers)) {
            return transform(body, { ...ctx, url: '/responses' });
          }
          return isCodexCustomProviderNamespacePath(ctx.url) && transform !== normalizeResponsesToolItemIds
            ? null : transform(body, ctx);
        };
        // Keep adapter rejection and request-state cleanup on ordinary routes.
        scoped.errorMode = transform.errorMode;
        scoped.onRequestSettled = transform.onRequestSettled;
        return scoped;
      },
    ).concat(Object.assign((body: unknown, ctx: RequestTransformCtx) => {
      // 同连接的命名空间路由不跑普通改写链，档位只在这条专用 transform 里收敛。
      // 观察点必须排在它后面，卡片才读到真正发出去的档，而不是父任务存档档位。
      if (crossProviderRequests.has(ctx.headers)) return null;
      const reconciled = frozenReasoning(body, ctx);
      const outgoing = isPlainObject(reconciled) ? reconciled : body;
      if (isPlainObject(outgoing) && typeof outgoing.model === 'string') {
        recordObservedSubagentIdentity(
          ctx.headers,
          outgoing.model,
          observedReasoningEffort(outgoing),
        );
      }
      if (ctx.upstreamBase && isCodexCustomProviderNamespacePath(ctx.url) && isPlainObject(outgoing)) {
        const normalized = normalizeAgnesResponsesSearch(outgoing, ctx.upstreamBase);
        if (normalized !== outgoing) return normalized;
      }
      return reconciled;
    }, { errorMode: 'reject-request' as const }), (body, ctx) => replayProjection.get(ctx.headers)?.deferred ? null : projectResponsesReplay(body, ctx)),
    routeOpaqueRequestBody: (ctx) => isCodexCustomProviderNamespacePath(ctx.url),
    bypassRequestTransforms: (_body, ctx) => {
      const path = parseCodexCustomProviderPath(ctx.url);
      // Images skip chat transforms. Only a route-bound deployment alias may rewrite them.
      return path.kind !== 'not-custom-provider-route'
        && !(path.kind === 'route' && path.pathKind === 'responses');
    },
    requestGuard: ctx => {
      const textOnly = codexTextOnlyRequestGuard(isCodexTextOnly(selectedThreadIdFromHeaders(ctx.headers)), ctx, isChatGptUpstreamBase);
      if (ctx.method !== 'POST' || !/\/responses\/?(?:\?.*)?$/.test(ctx.url)) return textOnly;
      // This existing final-delivery boundary also sees Chat/Anthropic/Pi local
      // handlers. Namespace restoration has finished before anything reaches it.
      return {
        transformBody: (body, route) => textOnly?.transformBody(body, route) ?? body,
        response: headers => chainResponseTransforms(
          textOnly?.response(headers),
          createCodexCollaborationMarkerTransform({
            contentType: String(headers['content-type'] ?? ''),
            contentEncoding: String(headers['content-encoding'] ?? ''),
            plaintext: plaintextCollaborationResponses.has(ctx.headers),
          }),
        ) ?? new PassThrough(),
      };
    },
    // Accepted WebSockets route exclusively to CODEX_OAUTH_UPSTREAM (see resolver below).
    webSocketTransforms: ctx => buildWebSocketTransforms(ctx),
    prepareWebSocketRequest: async (ctx) => {
      const authInjection = frozenAuthInjection ?? getCodexProxyAuthInjection();
      const baseHeaders = { ...ctx.headers };
      const rejectPrepared = () => {
        forgetProvenWsThread(ctx.headers);
        return { headers: baseHeaders, signal: AbortSignal.abort(), authorize: () => false };
      };
      if (!alive || authInjection !== 'oauth-bearer' || (ctx.url && isCodexCustomProviderNamespacePath(ctx.url))) {
        return rejectPrepared();
      }
      if (guestProviderId) {
        const captured = guestSessionId ? captureGuestProviderRoute(guestSessionId) : null;
        if (!guestSessionId || !captured || captured.providerId !== guestProviderId || !canUseGuestWebSocket(ctx.headers)) {
          return rejectPrepared();
        }
        const signals: AbortSignal[] = [
          proxyAliveAbort.signal,
          captured.signal,
          getSessionProviderSignal(guestSessionId),
        ];
        const accountSignal = getSessionSubscriptionAccountSignal(guestSessionId);
        if (accountSignal) signals.push(accountSignal);
        const signal = AbortSignal.any(signals);
        signal.addEventListener('abort', () => {
          forgetProvenWsThread(ctx.headers);
        }, { once: true });
        return {
          headers: baseHeaders,
          signal,
          authorize: () => alive && captured.isCurrent() && canUseGuestWebSocket(ctx.headers),
          transforms: () => buildWebSocketTransforms(ctx, { kind: 'guest', binding: captured }),
        };
      }
      const sessionId = sessionIdFromHeaders(ctx.headers);
      if (sessionId && (hasHostedSessionModelAccess(sessionId) || hostedWebSocketSessionIds.has(sessionId)
        || wasHostedSessionModelAccessRevoked(sessionId) || guestProviderRouteForSession(sessionId))) {
        if (guestProviderRouteForSession(sessionId)) {
          return rejectPrepared();
        }
        const access = captureHostedSessionModelAccess(sessionId);
        const initialProviderId = getSessionProvider(sessionId);
        let initialAccount: ReturnType<typeof getSessionSubscriptionAccount>;
        try {
          initialAccount = getSessionSubscriptionAccount(sessionId);
        } catch {
          return rejectPrepared();
        }
        if (!access || !initialProviderId || !canUseHostedOwnerWebSocket(sessionId, ctx.headers)) {
          return rejectPrepared();
        }
        hostedWebSocketSessionIds.add(sessionId);
        const signals: AbortSignal[] = [
          proxyAliveAbort.signal,
          access.signal,
          getSessionProviderSignal(sessionId),
        ];
        const accountSignal = getSessionSubscriptionAccountSignal(sessionId);
        if (accountSignal) signals.push(accountSignal);
        const signal = AbortSignal.any(signals);
        signal.addEventListener('abort', () => {
          forgetProvenWsThread(ctx.headers);
        }, { once: true });
        const bound: BoundWebSocketAccess = {
          kind: 'hosted',
          sessionId,
          providerId: initialProviderId,
          access,
          account: initialAccount,
        };
        return {
          headers: baseHeaders,
          signal,
          authorize: () => alive
            && access.isCurrent()
            && getSessionProvider(sessionId) === initialProviderId
            && (() => {
              try { return getSessionSubscriptionAccount(sessionId) === initialAccount; }
              catch { return false; }
            })()
            && canUseHostedOwnerWebSocket(sessionId, ctx.headers),
          transforms: () => buildWebSocketTransforms(ctx, bound),
        };
      }
      const hostedSignal = sessionId ? getHostedSessionSignal(sessionId) : undefined;
      const localSignal = hostedSignal && sessionId
        ? AbortSignal.any([proxyAliveAbort.signal, hostedSignal, getSessionProviderSignal(sessionId)])
        : proxyAliveAbort.signal;
      return {
        headers: baseHeaders,
        signal: localSignal,
        authorize: () => {
          if (!alive) return false;
          if ((frozenAuthInjection ?? getCodexProxyAuthInjection()) !== 'oauth-bearer') return false;
          if (hostedSignal?.aborted) return false;
          const liveSessionId = sessionIdFromHeaders(ctx.headers);
          if (!liveSessionId) return true;
          // A prewarmed socket that later binds to a hosted/guest session lacks its
          // revocation signal; abort it so Codex reconnects through the gated path.
          return !hostedWebSocketSessionIds.has(liveSessionId)
            && !hasHostedSessionModelAccess(liveSessionId)
            && !wasHostedSessionModelAccessRevoked(liveSessionId)
            && !guestProviderRouteForSession(liveSessionId);
        },
      };
    },
    transformResponse: (ctx) => {
      const response = {
        contentType: ctx.responseHeaders['content-type'] ?? '',
        contentEncoding: ctx.responseHeaders['content-encoding'] ?? '',
      };
      // Repair runs first so items with `null` arrays reach the custom-tool adapter (and Codex)
      // as valid ResponseItems (#4251). The adapter keeps its own compressed/MIME rejections.
      return chainResponseTransforms(
        createResponsesNullArrayRepairTransform({
          ...response,
          diagnoseOrphanText: ctx.status === 200 && localCustomResponses.has(ctx.requestHeaders),
        }),
        execAdapter.createResponseTransform(ctx.reqId, response),
      );
    },
    // 常规 session proxy 继续读取当前全局 spawn 形态；control-plane proxy 在创建时
    // 冻结自己的形态，两个 app-server 并行时不会互相改写路由。
    routingTransform: withCodexUpstreamRecording(
      routeWithUsageEncoding,
      () => buildCodexGatewayBaseUrl(),
    ),
    responseObserver: composeResponseObservers(
      ctx => {
        // The request object is shared with the original (pre-alias) route. A late
        // response can only update its own receipt, even after another request or unregister.
        const downshift = downshiftByRequestHeaders.get(ctx.requestHeaders);
        if (downshift) downshift.transport = isDownshiftDenialStatus(ctx.status) ? 'http' : undefined;
        if (ctx.status === 401
          && ctx.upstreamBase.replace(/\/+$/, '') === buildCodexGatewayBaseUrl().replace(/\/+$/, '')) {
          reportCindyGatewayKeyRejected(bearerKeyFromHeaders(ctx.outboundHeaders ?? ctx.requestHeaders));
        }
        return null;
      },
      ctx => {
        if (!guestSessionId || ctx.status < 200 || ctx.status >= 300) return null;
        let model = '';
        try { const body = JSON.parse(ctx.requestBody.toString('utf8')); if (typeof body.model === 'string') model = body.model; } catch { return null; }
        const record = captureGuestRequestUsage(guestSessionId, model);
        return record
          ? createUsagePricingObserver(
              ctx.responseHeaders['content-type'] ?? '',
              record,
              ctx.responseHeaders['content-encoding'] ?? '',
            )
          : null;
      },
      ctx => {
        if (ctx.status < 200 || ctx.status >= 300) return null;
        let record = pricing.get(ctx.reqId);
        if (!record && ctx.method === 'POST') {
          const reqPath = ctx.url.split('?', 1)[0]?.replace(/\/+$/, '') ?? '';
          if (reqPath.endsWith('/responses') && !guardianParentThreadIdFromHeaders(ctx.requestHeaders)) {
            const sessionId = sessionIdFromHeaders(ctx.requestHeaders);
            if (sessionId) {
              record = captureUsagePricing(sessionId, undefined, selectedThreadIdFromObserver(ctx) || undefined);
            }
          }
        }
        return record
          ? createUsagePricingObserver(
              ctx.responseHeaders['content-type'] ?? '',
              record,
              ctx.responseHeaders['content-encoding'] ?? '',
            )
          : null;
      },
      createResponsesCallIdLimitObserver((threadId, model, upstreamBase) =>
        responsesCallIdLengthStripController.markActive(threadId, model, upstreamBase)),
      createCodexCapacityResponseObserver(),
      createCodexResponseObserver(),
      createProviderUpstreamErrorObserver({
        agent: 'codex',
        resolveSessionId: (requestHeaders) => sessionIdFromHeaders(requestHeaders) ?? null,
        resolveUserSessionId: headers => guardianParentThreadIdFromHeaders(headers) || isCollabSpawnRequest(headers)
          ? null : sessionIdFromHeaders(headers) ?? null,
        resolveUserProviderId: (requestHeaders) => {
          const sessionId = sessionIdFromHeaders(requestHeaders);
          return readPoolExecutionRoute(sessionId)?.connectionId ?? (sessionId ? getUserProviderIdForSession(sessionId) : null);
        },
        resolveUserProviderName: (providerId) =>
          getActiveCatalog().providers.find((provider) => provider.id === providerId)?.name ?? null,
      }),
      createXaiProxyAuthInvalidationObserver((ctx) => {
        const sessionId = sessionIdFromHeaders(ctx.requestHeaders);
        return sessionId ? getSessionProvider(sessionId) : null;
      }),
    ),
    maxRequestBodyBytes: CODEX_PROXY_MAX_REQUEST_BODY_BYTES,
    oversizedRequestRecovery: attachmentRecovery,
    requestSizeController,
    debugDumpRequestBody: process.env.XDT_PROXY_DUMP_REQUEST_BODY === '1',
    recoveryRules: [...CODEX_BODY_RECOVERY_RULES, createCodexWebSearchDialectRecoveryRule()],
    logger: log,
    resolveOutboundProxy: resolveDesktopOutboundProxy,
    // 仅 resolveWebSocketUpstream 真正返回 OAuth 上游时生效。已成功走过 WS 的单个 thread
    // 在瞬时断网后由 Cindy 原地回探，不让 Codex 因握手失败把该 session 固定到 HTTP。
    retryProvenWebSocketUpgrades: true,
    /**
     * WS upgrade 的上游固定为 ChatGPT 订阅后端。
     *
     * 为什么可以固定: 只有订阅直连 provider(CODEX_OPENAI_COMPACT_PROVIDER_ID)打开了
     * supports_websockets, 网关 / xAI / 自定义供应商一律保持 false 且永不发出 upgrade
     * 请求 —— 所以任何进到这里的 upgrade 必然属于订阅直连路由, 上游是确定的, 不需要
     * 像 HTTP 路径那样按 model 推导(upgrade 也没有 body 可供推导)。
     *
     * 非 oauth-bearer 态返回 null → proxy 回 426 → codex 退回 HTTP transport:
     * 该 provider 的 supports_websockets 只在 oauth spawn 打开(见
     * buildCodexProxySpawnArgs), env-key / provider-oauth 进程即使声明了
     * cindy_openai 占位(#8670, 供老 thread resume 校验)也不发出 upgrade;
     * 真收到就让它降级, 而不是拿一个凭据形态不匹配的连接去打订阅后端。
     *
     * WS 内首次命中 body recovery 错误后，maker-core 调 armCodexHttpRecovery 登记
     * thread；下一次 upgrade 在这里回 426，Codex 原生 transport 按 session 级稳定
     * 降到 HTTP，再由上面的 recoveryRules 清理并透明重试。没有实际命中过错误的
     * thread 不预扫描、不降级，继续保留原生 WS 容量体验。
     */
    resolveWebSocketUpstream: ({ url, headers }) => {
      if ((frozenAuthInjection ?? getCodexProxyAuthInjection()) !== 'oauth-bearer') return null;
      if (url && isCodexCustomProviderNamespacePath(url)) return null;
      const threadId = selectedThreadIdFromHeaders(headers);
      const recoveryReason = httpRecoveryReasonByThread.get(threadId);
      if (recoveryReason) {
        log.info('codex websocket declined for HTTP body recovery', {
          threadId,
          reason: recoveryReason,
        });
        return null;
      }
      // Subagent 必须走 HTTP，proxy 才能读取本次实际 model 并按智能目录路由；父
      // thread 仍保留 WS。bundled Codex 的 collab_spawn upgrade 带有明确身份，
      // 只拒绝这类 child，不影响父 thread 的预热/复用 socket。
      if (isCollabSpawnRequest(headers)) {
        const subagentRoute = subagentRouteForWebSocketUpgrade(headers);
        log.info('codex websocket declined for subagent HTTP routing', {
          threadId,
          ...(subagentRoute
            ? {
                providerId: subagentRoute.providerId,
                catalogModel: subagentRoute.catalogModel,
              }
            : {}),
        });
        return null;
      }
      if (guestProviderId) {
        return canUseGuestWebSocket(headers) ? CODEX_OAUTH_UPSTREAM : null;
      }
      const sessionId = sessionIdFromHeaders(headers);
      if (sessionId && guestProviderRouteForSession(sessionId)) return null;
      if (sessionId && (hasHostedSessionModelAccess(sessionId) || hostedWebSocketSessionIds.has(sessionId)
        || wasHostedSessionModelAccessRevoked(sessionId))) {
        if (!canUseHostedOwnerWebSocket(sessionId, headers)) return null;
        hostedWebSocketSessionIds.add(sessionId);
        return CODEX_OAUTH_UPSTREAM;
      }
      return CODEX_OAUTH_UPSTREAM;
    },
  });
  proxyHandle = handle;
  const dispose = handle.dispose.bind(handle);
  handle.dispose = async () => {
    alive = false;
    proxyAliveAbort.abort();
    await dispose();
  };
  return handle;
} async function ensureCodexProxyReady(): Promise<void> {
  if (_handle) return;
  if (_startPromise) return _startPromise;

  const generation = _disposeGeneration;
  _startPromise = (async () => {
    try {
      const handle = await createCodexProxyHandle();
      if (generation !== _disposeGeneration) {
        await handle.dispose().catch((err) => {
          log.warn('codex proxy start raced with dispose; disposing fresh handle failed', {
            err: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      _handle = handle;
      log.info('codex proxy ready', { url: _handle.url, upstream: buildCodexGatewayBaseUrl() });
    } catch (err) {
      _handle = null;
      log.error('codex proxy failed to start, falling back to direct upstream', {
        err: err instanceof Error ? err.message : String(err),
        fallbackEndpoint: buildCodexGatewayBaseUrl(),
      });
    } finally {
      _startPromise = null;
    }
  })();
  return _startPromise;
} async function ensureCodexControlPlaneProxyReady(
  authInjection: CodexProxyAuthInjection,
): Promise<void> {
  if (_controlPlaneHandles.has(authInjection)) return;
  const existing = _controlPlaneStartPromises.get(authInjection);
  if (existing) return existing;

  const generation = _disposeGeneration;
  let start!: Promise<void>;
  start = (async () => {
    try {
      const handle = await createCodexProxyHandle(authInjection);
      if (generation !== _disposeGeneration) {
        await handle.dispose().catch((err) => {
          log.warn('codex control-plane proxy start raced with dispose', {
            authInjection,
            err: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      _controlPlaneHandles.set(authInjection, handle);
      log.info('codex control-plane proxy ready', {
        authInjection,
        url: handle.url,
        upstream: buildCodexGatewayBaseUrl(),
      });
    } catch (err) {
      _controlPlaneHandles.delete(authInjection);
      log.error('codex control-plane proxy failed to start', {
        authInjection,
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (_controlPlaneStartPromises.get(authInjection) === start) {
        _controlPlaneStartPromises.delete(authInjection);
      }
    }
  })();
  _controlPlaneStartPromises.set(authInjection, start);
  return start;
} function isCodexControlPlaneProxyHandleReady(
  authInjection: CodexProxyAuthInjection,
): boolean {
  return _controlPlaneHandles.has(authInjection);
} function getCodexControlPlaneProxyEndpoint(
  authInjection: CodexProxyAuthInjection,
): string {
  const handle = _controlPlaneHandles.get(authInjection);
  if (handle) return handle.url;
  const fallbackEndpoint = buildCodexGatewayBaseUrl();
  log.warn('codex control-plane proxy not ready, falling back to direct gateway', {
    authInjection,
    fallbackEndpoint,
  });
  return fallbackEndpoint;
} async function ensureCodexCustomContextProxyReady(
  scopeKey: string,
  authInjection: CodexProxyAuthInjection,
  routes: readonly CodexCustomProviderRoute[],
  /** 供应商分享受邀者的任务：proxy 只经这个供应商出站(见 createCodexGuestRoutingGuard)。 */
  guestProviderId?: string,
  guestSessionId?: string,
): Promise<void> {
  const key = scopeKey.trim();
  if (!key) throw new Error('custom-context Codex proxy requires a scope key');
  if (guestProviderId && !guestSessionId?.trim()) throw new Error('shared-provider Codex proxy requires a guest session');
  const routeSignature = codexCustomProviderRoutesSignature(routes)
    + (guestProviderId ? `\u0000guest:${guestProviderId}\u0000session:${guestSessionId}` : '');
  const current = _customContextHandles.get(key);
  if (
    current?.authInjection === authInjection
    && current.routeSignature === routeSignature
  ) return;
  const starting = _customContextStartPromises.get(key);
  if (
    starting?.authInjection === authInjection
    && starting.routeSignature === routeSignature
  ) return starting.promise;
  if (current || starting) await releaseCodexCustomContextProxy(key);

  const scopeGeneration = _customContextGenerations.get(key) ?? 0;
  const disposeGeneration = _disposeGeneration;
  let promise!: Promise<void>;
  promise = (async () => {
    try {
      const handle = await createCodexProxyHandle(authInjection, [...routes], guestProviderId, guestSessionId);
      if (
        disposeGeneration !== _disposeGeneration
        || scopeGeneration !== (_customContextGenerations.get(key) ?? 0)
      ) {
        await handle.dispose().catch((err) => {
          log.warn('codex custom-context proxy start raced with release', {
            err: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      _customContextHandles.set(key, {
        handle,
        authInjection,
        routeSignature,
        scopeGeneration,
      });
      log.info('codex custom-context proxy ready', {
        url: handle.url,
        routeCount: routes.length,
      });
    } catch (err) {
      _customContextHandles.delete(key);
      log.error('codex custom-context proxy failed to start', {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (_customContextStartPromises.get(key)?.promise === promise) {
        _customContextStartPromises.delete(key);
      }
    }
  })();
  _customContextStartPromises.set(key, { authInjection, routeSignature, promise });
  return promise;
} function isCodexCustomContextProxyHandleReady(scopeKey: string): boolean {
  return _customContextHandles.has(scopeKey);
} function getCodexCustomContextProxyEndpoint(scopeKey: string): string {
  const handle = _customContextHandles.get(scopeKey)?.handle;
  if (handle) return handle.url;
  const fallbackEndpoint = buildCodexGatewayBaseUrl();
  log.warn('codex custom-context proxy not ready, falling back to direct gateway', {
    fallbackEndpoint,
  });
  return fallbackEndpoint;
} async function releaseCodexCustomContextProxy(scopeKey: string): Promise<void> {
  const key = scopeKey.trim();
  if (!key) return;
  const releaseGeneration = (_customContextGenerations.get(key) ?? 0) + 1;
  _customContextGenerations.set(key, releaseGeneration);
  const starting = _customContextStartPromises.get(key)?.promise;
  if (starting) await starting.catch(() => undefined);
  const entry = _customContextHandles.get(key);
  if (!entry || entry.scopeGeneration >= releaseGeneration) {
    if (
      !entry
      && !_customContextStartPromises.has(key)
      && _customContextGenerations.get(key) === releaseGeneration
    ) {
      _customContextGenerations.delete(key);
    }
    return;
  }
  _customContextHandles.delete(key);
  try {
    await entry.handle.dispose();
  } catch (err) {
    log.warn('codex custom-context proxy dispose failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (
      !_customContextHandles.has(key)
      && !_customContextStartPromises.has(key)
      && _customContextGenerations.get(key) === releaseGeneration
    ) {
      _customContextGenerations.delete(key);
    }
  }
} function getCodexProxyEndpoint(): string {
  if (_handle) return _handle.url;
  const fallbackEndpoint = buildCodexGatewayBaseUrl();
  log.warn('codex proxy not ready, falling back to direct gateway', { fallbackEndpoint });
  return fallbackEndpoint;
} function registerComposed(
  sessionId: string,
  threadId: string,
  text: string,
  opts: {
    subagentRoute?: CodexSubagentRouteSnapshot;
    smartSubagentRoutes?: readonly CodexSubagentRouteSnapshot[];
  } = {},
): void {
  bindThreadToSession(sessionId, threadId);
  registry.set(threadId, text);
  const providerId = opts.subagentRoute?.providerId.trim();
  const catalogModel = opts.subagentRoute?.catalogModel.trim();
  if (providerId && catalogModel) {
    const route = { providerId, catalogModel, reasoningEffort: opts.subagentRoute?.reasoningEffort ?? null };
    subagentCredentialRevisions.set(route, getProviderRouteCredentialRevision(providerId));
    subagentRouteByParentThread.set(threadId, route);
  } else {
    subagentRouteByParentThread.delete(threadId);
  }
  const smartRoutes = new Map<string, CodexSubagentRouteSnapshot>();
  for (const route of opts.smartSubagentRoutes ?? []) {
    const providerId = route.providerId.trim();
    const catalogModel = route.catalogModel.trim();
    if (!providerId || !catalogModel || smartRoutes.has(catalogModel)) continue;
    smartRoutes.set(catalogModel, {
      providerId,
      catalogModel,
      ...(route.reasoningEffort !== undefined
        ? { reasoningEffort: route.reasoningEffort }
        : {}),
    });
  }
  for (const route of smartRoutes.values()) {
    subagentCredentialRevisions.set(route, getProviderRouteCredentialRevision(route.providerId));
  }
  // Legacy locked selection wins over optional smart candidates.
  if (!providerId && smartRoutes.size > 0) smartSubagentRoutesByParentThread.set(threadId, smartRoutes);
  else smartSubagentRoutesByParentThread.delete(threadId);
  log.debug('registered codex prompt for thread', {
    sessionId,
    threadId,
    bytes: Buffer.byteLength(text, 'utf8'),
    registrySize: registry.size,
  });
}

function bindThreadToSession(sessionId: string, threadId: string): void {
  const previousThreadId = sessionToThread.get(sessionId);
  if (previousThreadId && previousThreadId !== threadId) {
    clearSessionThreads(sessionId);
  }

  const previousSessionId = threadToSession.get(threadId);
  if (previousSessionId && previousSessionId !== sessionId) {
    clearSessionThreads(previousSessionId);
  }

  sessionToThread.set(sessionId, threadId);
  const threads = sessionToThreads.get(sessionId) ?? new Set<string>();
  threads.add(threadId);
  sessionToThreads.set(sessionId, threads);
  threadToSession.set(threadId, sessionId);
} function registerReviewerRouteContext(
  sessionId: string,
  threadId: string,
  model: string,
): boolean {
  const normalizedModel = model.trim();
  if (!sessionId || !threadId || !normalizedModel) return false;
  bindThreadToSession(sessionId, threadId);
  reviewerModelBySession.set(sessionId, normalizedModel);
  return true;
} function registerChildThread(parentThreadId: string, childThreadId: string): boolean {
  if (!parentThreadId || !childThreadId || parentThreadId === childThreadId) return false;

  const sessionId = threadToSession.get(parentThreadId);
  const text = registry.get(parentThreadId);
  if (!sessionId || text === undefined) {
    log.warn('cannot inherit codex child thread route from unknown parent', {
      parentThreadId,
      childThreadId,
    });
    return false;
  }

  const previousSessionId = threadToSession.get(childThreadId);
  if (previousSessionId && previousSessionId !== sessionId) {
    log.warn('refusing to overwrite codex child thread owned by another session', {
      parentThreadId,
      childThreadId,
      sessionId,
      previousSessionId,
    });
    return false;
  }

  // Notification and the first request can register the same child in either order.
  // Never replace its resolved selection with a parent's route on the second call.
  if (previousSessionId === sessionId && registry.get(childThreadId) !== undefined) return true;

  const threads = sessionToThreads.get(sessionId) ?? new Set<string>();
  threads.add(childThreadId);
  sessionToThreads.set(sessionId, threads);
  threadToSession.set(childThreadId, sessionId);
  registry.set(childThreadId, text);
  const inheritedSubagentRoute =
    subagentRouteByThread.get(parentThreadId)
    ?? subagentRouteByParentThread.get(parentThreadId);
  const inheritedSmartRoutes =
    smartSubagentRoutesByThread.get(parentThreadId)
    ?? smartSubagentRoutesByParentThread.get(parentThreadId);
  if (inheritedSubagentRoute && !inheritedSmartRoutes) {
    subagentRouteByThread.set(childThreadId, inheritedSubagentRoute);
  } else {
    subagentRouteByThread.delete(childThreadId);
  }
  if (inheritedSmartRoutes) smartSubagentRoutesByThread.set(childThreadId, inheritedSmartRoutes);
  else smartSubagentRoutesByThread.delete(childThreadId);
  log.debug('registered codex child thread route', {
    sessionId,
    parentThreadId,
    childThreadId,
    registrySize: registry.size,
  });
  return true;
}

function clearSessionThreads(sessionId: string): string[] {
  const threadIds = Array.from(sessionToThreads.get(sessionId) ?? []);
  sessionToThreads.delete(sessionId);
  sessionToThread.delete(sessionId);
  reviewerModelBySession.delete(sessionId);
  hostedWebSocketSessionIds.delete(sessionId);
  wsAccessFallbackBySession.delete(sessionId);
  for (const threadId of threadIds) {
    if (threadToSession.get(threadId) === sessionId) {
      // Session 关闭既可能是普通释放，也可能是 OAuth ↔ 第三方模型的 route 切换。
      // 两种情况都必须撤销旧 thread 的 WS 成功证明：第三方恢复使用 cindy_gateway/HTTP，
      // 迟到的旧 upgrade 不能命中本次新增的 Cindy 侧 WS 保活；其他 thread 不受影响。
      for (const handle of activeCodexProxyHandles()) {
        handle.forgetWebSocketStateForThread?.(threadId);
      }
      threadToSession.delete(threadId);
      downshiftByThread.delete(threadId);
      capacityRequestByThread.delete(threadId);
      upstreamCapacityByThread.delete(threadId);
      registry.delete(threadId);
      subagentRouteByParentThread.delete(threadId);
      subagentRouteByThread.delete(threadId);
      smartSubagentRoutesByParentThread.delete(threadId);
      smartSubagentRoutesByThread.delete(threadId);
      observedSubagentIdentityByThread.delete(threadId);
      httpRecoveryReasonByThread.delete(threadId);
      pendingHttpRecoveryStripByThread.delete(threadId);
      responsesReasoningContentStripController.clear(threadId);
      responsesToolCallHistoryStripController.clear(threadId);
      responsesToolAudioStripController.clear(threadId);
      responsesCallIdLengthStripController.clear(threadId);
    }
  }
  return threadIds;
} function unregister(sessionId: string): void {
  const threadIds = clearSessionThreads(sessionId);
  if (threadIds.length === 0) return;

  log.debug('unregistered codex prompt for session', {
    sessionId,
    threadIds,
    registrySize: registry.size,
  });
} function isCodexProxyHandleReady(): boolean {
  return _handle !== null;
} async function disposeCodexProxy(): Promise<void> {
  _disposeGeneration += 1;
  dumpSeq = 0;
  for (const threadId of threadToSession.keys()) {
    registry.delete(threadId);
    responsesReasoningContentStripController.clear(threadId);
    responsesToolCallHistoryStripController.clear(threadId);
  }
  sessionToThread.clear();
  sessionToThreads.clear();
  threadToSession.clear();
  downshiftByThread.clear();
  capacityRequestByThread.clear();
  upstreamCapacityByThread.clear();
  wsAccessFallbackBySession.clear();
  hostedWebSocketSessionIds.clear();
  upstreamCapacityListenersBySession.clear();
  subagentRouteByParentThread.clear();
  subagentRouteByThread.clear();
  smartSubagentRoutesByParentThread.clear();
  smartSubagentRoutesByThread.clear();
  observedSubagentIdentityByThread.clear();
  reviewerModelBySession.clear();
  httpRecoveryReasonByThread.clear();
  pendingHttpRecoveryStripByThread.clear();
  responsesToolAudioStripController = createThreadStripController();
  responsesCallIdLengthStripController = createThreadStripController();

  if (_startPromise) {
    await _startPromise.catch(() => undefined);
  }

  const h = _handle;
  _handle = null;

  if (_controlPlaneStartPromises.size > 0) {
    await Promise.allSettled(_controlPlaneStartPromises.values());
    _controlPlaneStartPromises.clear();
  }
  const controlPlaneHandles = Array.from(_controlPlaneHandles.values());
  _controlPlaneHandles.clear();

  if (_customContextStartPromises.size > 0) {
    await Promise.allSettled(
      Array.from(_customContextStartPromises.values(), (entry) => entry.promise),
    );
    _customContextStartPromises.clear();
  }
  const customContextHandles = Array.from(
    _customContextHandles.values(),
    (entry) => entry.handle,
  );
  _customContextHandles.clear();
  _customContextGenerations.clear();

  if (h) {
    try {
      await h.dispose();
    } catch (err) {
      log.warn('codex proxy dispose failed', { err: err instanceof Error ? err.message : String(err) });
    }
  }
  await Promise.all(controlPlaneHandles.map(async (handle) => {
    try {
      await handle.dispose();
    } catch (err) {
      log.warn('codex control-plane proxy dispose failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }));
  await Promise.all(customContextHandles.map(async (handle) => {
    try {
      await handle.dispose();
    } catch (err) {
      log.warn('codex custom-context proxy dispose failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }));
  clearCodexTextOnlyPolicies();
}
return { setCodexAppliedCustomProviderRoutes, getRejectedCodexDownshiftModel, getObservedCodexUpstreamCapacity, subscribeCodexUpstreamCapacity, armCodexHttpRecovery, setCodexProxyAuthInjection, clearCodexProxyAuthInjection, getCodexProxyAuthInjectionState, getCodexProxyAuthInjection, setCodexSubagentOAuthReader, setCodexProxyGatewayKeyReader, getObservedCodexSubagentIdentity, chatBridgeSystemMessagePolicyForRoute, chatBridgeCapabilitiesForRoute, resolveXaiCodexCatalogModel, createCrossProviderCompactionCompatTransform, decideCodexRoute, createCodexGuestRoutingGuard, createModelRoutingTransform, getCodexThreadUpstreamOrigin, resetCodexThreadUpstreamForTest, withCodexUpstreamRecording, ensureCodexProxyReady, ensureCodexControlPlaneProxyReady, isCodexControlPlaneProxyHandleReady, getCodexControlPlaneProxyEndpoint, ensureCodexCustomContextProxyReady, isCodexCustomContextProxyHandleReady, getCodexCustomContextProxyEndpoint, releaseCodexCustomContextProxy, getCodexProxyEndpoint, registerComposed, registerReviewerRouteContext, registerChildThread, unregister, isCodexProxyHandleReady, disposeCodexProxy };
}
