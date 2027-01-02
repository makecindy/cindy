import { createInlineImagePreprocessor } from './inlineImagePreprocessor.js';
import { bindHttpModelRequest, captureModelResponse, takeHttpModelRequest, WebSocketModelUsage } from './model-request-usage.js';
import { withCopilotForwardHeaders, withCopilotModelForwardHeaders, withCopilotWebSocketHeaders } from './copilot-account-url.js';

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
  isOpenAiSubscriptionProvider,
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
import { createPiProviderFetch, handlePiProviderRequest, invocationModelRecord, lunaChatToolPayload, nativeBridgeApiKey, readBoundedResponseText, requiresNativeProviderAuth } from './pi-provider-transport.js';
import { compactOversizedCodexExec, deduplicateResponsesToolDeclarations, normalizeProviderRequest, normalizeAgnesResponsesSearch, normalizeUnsupportedCodexWebSearch, normalizeMiniMaxResponsesRequest, normalizeRepeatedResponseToolCallIdsFromBody, normalizeKimiToolHistory, resolveProviderCompatibilityProfile } from '@cindy/model-compat';
import { createCodexResponsesCompatibilityAdapter, hasResponsesToolAudio, sanitizeXaiTools, hasCacheOnlySearchProhibition, sanitizeByteDanceSeedTools, normalizeByteDanceSeedInput, sanitizeByteDanceSeedReasoning, normalizeStrictGatewayHistory, normalizeDeepSeekV41ToolHistory, sanitizeDeepSeekV4CustomTools, replaceResponsesToolResultImagesWithNotice } from '@cindy/model-compat';
import { bearerAccessTokenFromHeaders } from './chatgpt-bridge-auth-invalidation.js';
import {
  isCodexModelUnavailableError,
  type CodexDownshiftModelRejection,
  type CodexUpstreamCapacitySignal,
} from '@cindy/maker-core';
import { isAppSessionBoundaryPending } from '../appSessionState.js';

import {
  createAnthropicCompatProxy,
  recoverOversizedMessage,
  createActiveStripTransform,
  createEmptyResponsesAssistantMessageRecoveryRule,
  createEmptyResponsesAssistantOpaque500RecoveryRule,
  createEncryptedContentRecoveryRule,
  createMissingReasoningItemRecoveryRule,
  createResponsesReasoningContentRecoveryRule,
  createResponsesToolAudioRecoveryRule,
  createResponsesCumulativeAudioRecoveryRule,
  stripEmptyResponsesAssistantMessagesFromBody,
  stripResponsesToolAudioFromBody,
  createThreadStripController,
  createImageGenerationIdRecoveryRule,
  createResponsesItemIdPrefixRecoveryRule,
  createResponsesItemIdLengthRecoveryRule,
  createInstructionsInjectionTransform,
  createInstructionsRegistry,
  inputHasDeveloperInstructions,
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
import type { LocalRequestBodyLimit } from '@cindy/maker-shared/context-overflow-error';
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
  routingServesWireModel,
  sessionProviderRoutingForModel,
  resolveImplicitLocalBridgeRoute,
  resolveImplicitProviderOAuthRouteDecision,
  resolveProviderOAuthControlRouteDecision,
  rewriteImplicitModelIdForRoute,
  rewriteProviderModelIdInBody,
  rewriteSessionModelIdForRoute,
  rewriteRequestBodyModel,
} from './provider-route.js';
import type { CodexSubagentRouteSnapshot } from './codex-subagent-config.js';
import { captureHostedSessionModelAccess, getHostedSessionSignal, getSessionProvider, getSessionProviderSignal, hasHostedSessionModelAccess, hostedSessionModelAllowed, wasHostedSessionModelAccessRevoked } from './session-provider-store.js';
import { subscriptionImageModelId } from '../cindy-media/sharedSubscriptionImage.js';
import { isProviderModelRouteDisabled } from './model-route-availability.js';
import { SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE } from '../../shared/providerShare.js';
import { extractUsageLimitRecoveryHint } from '../../shared/usageLimitRecovery.js';
import { captureGuestProviderRoute, captureGuestRequestUsage, guestProviderModelDenial, checkGuestProviderModel, checkGuestProviderOffersModel, guestProviderModelAllowed, guestProviderOffersModel, guestProviderRouteForSession, hostedProviderOffersModel, poolAuthorizationProvider } from './guest-provider-route-store.js';
import {
  getSessionSubscriptionAccount,
  getSessionSubscriptionAccountSignal,
  readPoolExecutionRoute,
  readPoolSessionExecution,
} from '../subscription-accounts/session.js';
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
  hasAttestedCodexDescendantMcpContext?(threadId: string, rootThreadId: string, sessionId: string): boolean;
  canCodexDescendantCallGhost?(threadId: string, rootThreadId: string, sessionId: string): Promise<boolean>;
  canCodexDescendantReadback?(threadId: string, rootThreadId: string, sessionId: string, instance: string, tool: string): Promise<boolean>;
  isCodexDescendantReadbackCurrent?(threadId: string, rootThreadId: string, sessionId: string, instance: string, tool: string): boolean;
  bearerKeyFromHeaders: typeof import('../model-access/gatewayKeyRejection.js').bearerKeyFromHeaders;
  reportCindyGatewayKeyRejected: typeof import('../model-access/gatewayKeyRejection.js').reportCindyGatewayKeyRejected;
  createAttachmentRecovery: typeof import('./oversized-attachment-recovery.js').createAttachmentRecovery;
  createRequestSizeController: typeof import('./oversized-attachment-recovery.js').createRequestSizeController;
  restrictSubscriptionRequest: typeof import('./subscription-fast-request-policy.js').restrictSubscriptionRequest;
  withSubscriptionFastRequestPolicy: typeof import('./subscription-fast-request-policy.js').withSubscriptionFastRequestPolicy;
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
  authorizeInbound?: import('@cindy/anthropic-compat-proxy').ProxyOptions['authorizeInbound'];
}

const CODEX_PROXY_MAX_REQUEST_BODY_BYTES = 42 * 1024 * 1024;
const CODEX_WEBSOCKET_MESSAGE_LIMIT_BYTES = 12 * 1024 * 1024;
const CODEX_WEBSOCKET_MESSAGE_TARGET_BYTES = 8 * 1024 * 1024;
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function isFullCodexWebSocketReplay(body: unknown): boolean {
  return isPlainObject(body) && !Object.prototype.hasOwnProperty.call(body, 'previous_response_id');
}

function stripUnverifiableWebSocketReasoning(body: unknown): Record<string, unknown> | null {
  if (!isPlainObject(body) || body.previous_response_id || !Array.isArray(body.input)) return null;
  const input = body.input.filter((item) => !(
    isPlainObject(item)
    && item.type === 'reasoning'
    && (typeof item.encrypted_content !== 'string' || item.encrypted_content.length === 0)
  ));
  return input.length === body.input.length ? null : { ...body, input };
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

function codexResponseError(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isPlainObject(payload.error)) return payload.error;
  if (isPlainObject(payload.response) && isPlainObject(payload.response.error)) return payload.response.error;
  return undefined;
}

export function extractCodexUpstreamCapacitySignal(
  payload: unknown,
  opts: { status?: number; retryAfterHeader?: string | string[]; now?: number } = {},
): CodexUpstreamCapacitySignal | null {
  if (!isPlainObject(payload)) return null;
  const topType = typeof payload.type === 'string' ? payload.type : '';
  const nestedError = codexResponseError(payload);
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
const childThreadToParentThread = new Map<string, string>();
const observedCatalogModelByThread = new Map<string, string>();
interface ParentAlignedSubagentModel {
  providerId: string;
  requestedModel: string;
  catalogModel: string;
}

const parentAlignedModelByThread = new Map<string, ParentAlignedSubagentModel>();
const requestAlignedModel = Symbol('requestAlignedModel');
type CodexAlignedRequestContext = RequestTransformCtx & { [requestAlignedModel]?: string | null };

interface CollabChannels {
  byAuthor: Map<string, string>;
  byMessageId: Map<string, string>;
}

const collabChannelsBySession = new Map<string, CollabChannels>();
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
type DownshiftRequest = { turnId: string; model: string; transport?: CodexDownshiftModelRejection['transport'] };
type BudgetResponse = { requestId?: string | null; normalized?: true; usageResetAt?: number };
type ResponsesAttempt = {
  sessionId: string;
  turnId: string | null;
  ambiguous: boolean;
  precededBySameTurn: boolean;
  failedAt?: number;
  budgetResponse?: BudgetResponse;
  bodyLimit?: { receipt: string; limit: LocalRequestBodyLimit };
};
const activeResponsesByThread = new Map<string, Set<ResponsesAttempt>>();
const MAX_RECENT_RESPONSE_TURNS = 8;
const responsesAttemptsByThread = new Map<string, Map<string, ResponsesAttempt>>();
const responsesAttemptByHeaders = new WeakMap<RequestTransformCtx['headers'], ResponsesAttempt>();

function codexRequestTurn(threadId: string, headers: RequestTransformCtx['headers'], frame?: unknown) {
  const client = isPlainObject(frame) && isPlainObject(frame.client_metadata) ? frame.client_metadata : undefined;
  const value = client?.['x-codex-turn-metadata'] ?? headerValue(headers, 'x-codex-turn-metadata');
  const metadata = typeof value === 'string' ? parseJsonObject(value) : undefined;
  return metadata?.thread_id === threadId && metadata.request_kind === 'turn'
    && typeof metadata.turn_id === 'string'
    ? metadata.turn_id : null;
}

function modelRequestScope(sessionId: string, headers: RequestTransformCtx['headers'], frame?: unknown) {
  const threadId = selectedThreadIdFromHeaders(headers);
  if (threadToSession.get(threadId) !== sessionId) return;
  if (sessionToThread.get(sessionId) === threadId && headerValue(headers, 'x-openai-subagent')) return;
  const turnId = codexRequestTurn(threadId, headers, frame);
  return turnId ? { threadId, turnId } : undefined;
}

function beginResponsesAttempt(threadId: string, headers: RequestTransformCtx['headers']): (() => void) | undefined {
  const sessionId = threadToSession.get(threadId);
  if (!sessionId || sessionToThread.get(sessionId) !== threadId) return;
  const turnId = headerValue(headers, 'x-openai-subagent') ? null : codexRequestTurn(threadId, headers);
  const active = activeResponsesByThread.get(threadId) ?? new Set<ResponsesAttempt>();
  const precededBySameTurn = !!turnId && responsesAttemptsByThread.get(threadId)?.has(turnId) === true;
  const attempt: ResponsesAttempt = { sessionId, turnId, ambiguous: false, precededBySameTurn };
  for (const other of active) {
    if (other.sessionId === sessionId && (!turnId || !other.turnId || other.turnId === turnId)) {
      other.ambiguous = true;
      attempt.ambiguous = true;
    }
  }
  active.add(attempt);
  activeResponsesByThread.set(threadId, active);
  if (turnId) {
    const recent = responsesAttemptsByThread.get(threadId) ?? new Map<string, ResponsesAttempt>();
    recent.delete(turnId);
    recent.set(turnId, attempt);
    if (recent.size > MAX_RECENT_RESPONSE_TURNS) {
      const oldest = recent.keys().next();
      if (!oldest.done) recent.delete(oldest.value);
    }
    responsesAttemptsByThread.set(threadId, recent);
  } else {
    responsesAttemptsByThread.delete(threadId);
  }
  responsesAttemptByHeaders.set(headers, attempt);
  return () => {
    active.delete(attempt);
    if (!active.size && activeResponsesByThread.get(threadId) === active) activeResponsesByThread.delete(threadId);
  };
}

function getUnambiguousResponsesAttempt(sessionId: string, threadId: string, turnId: string): ResponsesAttempt | undefined {
  const attempt = responsesAttemptsByThread.get(threadId)?.get(turnId);
  return !!turnId && sessionToThread.get(sessionId) === threadId && attempt?.sessionId === sessionId
    && attempt.turnId === turnId && !attempt.ambiguous ? attempt : undefined;
}

function getCodexBudgetResponse(sessionId: string, threadId: string, turnId: string): BudgetResponse | undefined {
  return getUnambiguousResponsesAttempt(sessionId, threadId, turnId)?.budgetResponse;
}

function getCodexLocalRequestBodyLimit(
  sessionId: string, threadId: string, turnId: string, receipt: string,
): LocalRequestBodyLimit | undefined {
  const failure = getUnambiguousResponsesAttempt(sessionId, threadId, turnId)?.bodyLimit;
  return failure?.receipt === receipt ? failure.limit : undefined;
}

function isExplicitGatewayBudgetError(error: Record<string, unknown> | null | undefined): boolean {
  if (error?.code === 'rate_limit_exceeded' || error?.type === 'rate_limit_exceeded' || error?.type === 'rate_limit_error') return false;
  return error?.type === 'budget_exceeded' || error?.code === 'budget_exceeded'
    || error?.type === 'insufficient_balance_error' || error?.code === 'insufficient_balance_error';
}

function rewriteCodexErrorResponse(
  ctx: ResponseObserverCtx,
  localCustomResponse: boolean,
): ((body: Buffer) => Buffer | null) | null {
  if (ctx.status !== 429 || ctx.method !== 'POST' || !ctx.url.split('?', 1)[0]?.endsWith('/responses')
    || !headerValue(ctx.responseHeaders, 'content-type').toLowerCase().includes('application/json')) return null;
  const encoding = parseContentEncoding(headerValue(ctx.responseHeaders, 'content-encoding'));
  if (encoding === 'unsupported') return null;
  return (body) => {
    const decoded = encoding === 'identity' ? body : decompressBufferSync(encoding, body);
    const response = decoded && parseJsonObject(decoded.toString('utf8'));
    if (!isPlainObject(response)) return null;
    const nested = isPlainObject(response.error) ? response.error : null;
    const error = nested ?? response;
    if (isExplicitGatewayBudgetError(error)) {
      const attempt = responsesAttemptByHeaders.get(ctx.requestHeaders);
      if (attempt) attempt.budgetResponse = { ...attempt.budgetResponse, normalized: true };
      const rewritten = { ...error, code: 'insufficient_quota' };
      return Buffer.from(JSON.stringify(nested ? { ...response, error: rewritten } : { error: rewritten }));
    }
    if (localCustomResponse && error.type === 'usage_limit_reached'
      && error.resets_at == null) {
      const now = Date.now();
      const hint = { ...error, errorStatus: 429 };
      let resetAtMs = extractUsageLimitRecoveryHint(hint, now, { localTimeZoneTrusted: true })?.resetAtMs;
      const minuteStart = Math.floor(now / 60_000) * 60_000;
      const resetBeforeMinute = extractUsageLimitRecoveryHint(hint, minuteStart - 1, { localTimeZoneTrusted: true })?.resetAtMs;
      if (resetBeforeMinute === minuteStart) {
        const seconds = error.resets_in_seconds;
        resetAtMs = typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0
          && now + seconds * 1000 < minuteStart + 60_000 ? now + seconds * 1000 : null;
        const attempt = responsesAttemptByHeaders.get(ctx.requestHeaders);
        if (attempt && resetAtMs !== null) {
          attempt.budgetResponse = { ...attempt.budgetResponse, usageResetAt: resetAtMs };
        }
      }
      if (typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) && resetAtMs > now) {
        const rewritten = { ...error, resets_at: Math.floor(resetAtMs / 1000) };
        return Buffer.from(JSON.stringify(nested ? { ...response, error: rewritten } : { error: rewritten }));
      }
    }
    return null;
  };
}

function hasCodexUpstreamServerError(sessionId: string, threadId: string, turnId: string): boolean {
  const attempt = getUnambiguousResponsesAttempt(sessionId, threadId, turnId);
  return attempt?.failedAt !== undefined
    && performance.now() - attempt.failedAt <= 30_000;
}

const downshiftByThread = new Map<string, DownshiftRequest>();
const downshiftByRequestHeaders = new WeakMap<RequestTransformCtx['headers'], DownshiftRequest>();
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
const CODEX_FAILURE_WS_INSPECT_MAX_BYTES = 4 * 1024 * 1024;

function observeInboundWebSocketUsage(
  headers: Readonly<Record<string, string>>,
  fallbackThreadId: string,
  message: Buffer,
  links: WebSocketModelUsage,
): void {
  if (message.length === 0 || message.length > CODEX_USAGE_WS_INSPECT_MAX_BYTES) return;
  const hasUsage = message.includes('"usage"');
  if (!hasUsage && !links.expects(message)) return;
  if (guardianParentThreadIdFromHeaders(headers)) return;
  const sessionId = sessionIdFromHeaders(headers);
  if (!sessionId) return;
  const parsed = parseJsonObject(message.toString('utf8'));
  if (!parsed) return;
  links.receive(parsed);
  if (!hasUsage) return;
  const threadId = fallbackThreadId || selectedThreadIdFromHeaders(headers) || undefined;
  captureUsagePricing(sessionId, undefined, threadId)(parsed);
}

function observeInboundWebSocketFailure(
  threadId: string, message: Buffer, recoverChild: boolean, toolAudioModel?: string, upstreamBase?: string,
): void {
  if (!threadId || message.length === 0) return;
  if (message.length > (recoverChild || toolAudioModel ? CODEX_FAILURE_WS_INSPECT_MAX_BYTES : CODEX_CAPACITY_WS_INSPECT_MAX_BYTES)) return;
  if (
    !message.includes('"error"')
    && !message.includes('"response.failed"')
    && !message.includes('server_is_overloaded')
    && !message.includes('server_overloaded')
    && !message.includes('slow_down')
  ) {
    return;
  }
  const text = message.toString('utf8');
  const parsed = parseJsonObject(text);
  if (!parsed) return;
  const signal = extractCodexUpstreamCapacitySignal(parsed);
  if (signal) recordObservedUpstreamCapacity(threadId, signal);
  if (parsed.type !== 'error' && parsed.type !== 'response.failed') return;
  rejectedWebSocketToolAudio.clear(threadId);
  if (toolAudioModel && upstreamBase && responsesToolAudioRecoveryRule.matches(text)) {
    rejectedWebSocketToolAudio.markActive(threadId, toolAudioModel, upstreamBase);
  }
  if (!recoverChild) return;
  const sessionId = threadToSession.get(threadId);
  if (!sessionId) return;
  const error = codexResponseError(parsed) ?? parsed;
  const details = [error.code, error.type, error.message].filter(value => typeof value === 'string');
  armCodexHttpRecovery({ sessionId, threadId, message: details.join('\n') });
}

function createCodexResponseErrorObserver(): ResponseObserver {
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
    const budgetAttempt = ctx.status === 429 && contentType.includes('application/json')
      ? responsesAttemptByHeaders.get(request) : undefined;
    const requestId = headerValue(ctx.responseHeaders, 'x-request-id');
    const terminalWithoutRequestId = !requestId && headerValue(ctx.responseHeaders, 'x-should-retry') === 'false'
      && !headerValue(ctx.responseHeaders, 'retry-after');
    const inspectBudget = budgetAttempt?.turnId && !budgetAttempt.ambiguous
      && (terminalWithoutRequestId || /^[A-Za-z0-9_.:-]{1,128}$/.test(requestId));
    if (inspectBudget || ctx.status === 503 || ctx.status === 529) {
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
          if (inspectBudget && budgetAttempt) {
            const error = isPlainObject(parsed?.error) ? parsed.error : parsed;
            if (isExplicitGatewayBudgetError(error)) {
              budgetAttempt.budgetResponse = { ...budgetAttempt.budgetResponse, requestId: requestId || null };
            }
            return;
          }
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
): ((info: { status: number; body: string; upstreamUrl?: string }) => void) | undefined {
  const report = isCustomRoutedProvider({ source: route.providerSource });
  if (!report && !downshift) return;
  const providerId = route.providerId;
  const providerName = report ? getActiveCatalog().providers.find(p => p.id === providerId)?.name ?? providerId : providerId;
  return ({ status, body, upstreamUrl }) => {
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
        ...(upstreamUrl ? { upstreamUrl } : {}),
      });
    }
  };
}

function bridgeUpstreamErrorRelay(observe: ReturnType<typeof bridgeUpstreamErrorObserver>) {
  let upstreamUrl: string | undefined;
  return {
    fetchImpl: (async (input, init) => {
      upstreamUrl = undefined;
      const response = await outboundFetch(input, init);
      upstreamUrl = response.url || (input instanceof Request ? input.url : String(input));
      return response;
    }) as typeof fetch,
    onUpstreamError: observe && (({ status, body }: { status: number; body: string }) =>
      observe({ status, body, upstreamUrl })),
  };
}

const reviewerModelBySession = new Map<string, string>();
const httpRecoveryReasonByThread = new Map<string, string>();
const pendingHttpRecoveryStripByThread = new Map<string, string>();
let rejectedWebSocketToolAudio = createThreadStripController();
let responsesToolAudioStripController = createThreadStripController();
let responsesCallIdLengthStripController = createThreadStripController();
let emptyResponsesAssistantStripController = createThreadStripController();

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
const responsesCumulativeAudioRecoveryRule = createResponsesCumulativeAudioRecoveryRule();
const emptyResponsesAssistantRecoveryRule = createEmptyResponsesAssistantMessageRecoveryRule({
  onRetry: (threadId, model, upstreamBase) => emptyResponsesAssistantStripController.markActive(threadId, model, upstreamBase),
});
const emptyResponsesAssistantOpaque500RecoveryRule = createEmptyResponsesAssistantOpaque500RecoveryRule({
  onRetry: (threadId, model, upstreamBase) => emptyResponsesAssistantStripController.markActive(threadId, model, upstreamBase),
});
const duplicateResponsesToolCallRecoveryRule: RecoveryRule = {
  id: 'duplicate_responses_tool_call',
  enabled: () => true,
  matches: (errorText) => /duplicate\s+(?:function_call_output|tool\s+output)\s+for\s+call_id\b/i.test(errorText),
  strip: normalizeRepeatedResponseToolCallIdsFromBody,
  onRetry: (threadId, model) => responsesToolCallHistoryStripController.markActive(threadId, model),
  useUpstreamModel: true,
  applyOnUnmatchedRetry: false,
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
  responsesCumulativeAudioRecoveryRule,
  emptyResponsesAssistantRecoveryRule,
  duplicateResponsesToolCallRecoveryRule,
  xaiModelInputRecoveryRule,
  vllmResponsesCompatibilityRule,
  createCodexBedrockSearchCompatibilityRule(),
] as const;

function isRepairableToolItemIdError(errorText: string): boolean {
  const text = errorText.replace(/\\+(?=["'])/g, '');
  const match = /Invalid\s+["']input\[\d+\]\.id["']:\s*["'](fc|fco|ctc|ctco|call|msg)_[^"']+["']\.?\s+Expected an ID that begins with ["'](fc|fco|ctc|ctco)_?["']/i.exec(text);
  if (!match) return false;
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
  const reason = isUnsupportedPersistedItemContextError(errorText)
    ? UNSUPPORTED_PERSISTED_ITEM_CONTEXT_REASON
    : (rule?.id ?? (
      /this request does not support user-supplied input item IDs\./i.test(errorText)
        ? 'responses_input_item_ids_unsupported'
        : isRepairableToolItemIdError(errorText) ? 'tool_item_id' : null
    ));
  if (!reason) return null;
  if (reason === responsesToolAudioRecoveryRule.id && !rejectedWebSocketToolAudio.shouldStrip(threadId)) return null;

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
    log.info('codex websocket recovery left to native transport; no scoped socket found', {
      sessionId,
      threadId,
      reason,
    });
    return null;
  }
  if (sessionId && !existingSessionId) {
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
    if (rule === responsesToolAudioRecoveryRule) {
      rejectedWebSocketToolAudio.reconcile(threadId, body.model, ctx.upstreamBase);
      const matched = rejectedWebSocketToolAudio.shouldStrip(threadId);
      rejectedWebSocketToolAudio.clear(threadId);
      if (!matched || !hasResponsesToolAudio(body)) return null;
    }
    rule.onRetry(threadId, body.model, ctx.upstreamBase);
    log.info('codex HTTP recovery strip activated from websocket error', { threadId, reason, model: body.model });
    return null;
  };
}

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

  const turnMetadata = headerValue(headers, 'x-codex-turn-metadata');
  if (turnMetadata) {
    try {
      const metadata: unknown = JSON.parse(turnMetadata);
      if (isPlainObject(metadata) && typeof metadata.thread_id === 'string'
        && threadToSession.has(metadata.thread_id)) {
        return metadata.thread_id;
      }
    } catch {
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

function isRegisteredCollabSubagentRequest(
  headers: Readonly<Record<string, string>>,
  sessionId: string | undefined,
  threadId: string,
): boolean {
  if (!sessionId || threadId === 'unknown' || sessionToThread.get(sessionId) === threadId) {
    return false;
  }
  const subagentKind = headerValue(headers, 'x-openai-subagent').toLowerCase();
  if (subagentKind === CODEX_COLLAB_SPAWN_SUBAGENT) return true;
  return !subagentKind && childThreadToParentThread.has(threadId);
}

function parentCatalogModelForCollabThread(
  headers: Readonly<Record<string, string>>,
  sessionId: string,
  threadId: string,
): string | null {
  const directParentId =
    headerValue(headers, 'x-codex-parent-thread-id') ||
    childThreadToParentThread.get(threadId) ||
    '';
  const directModel = directParentId ? observedCatalogModelByThread.get(directParentId) : undefined;
  if (directModel) return directModel;
  const rootThreadId = sessionToThread.get(sessionId);
  const rootModel = rootThreadId ? observedCatalogModelByThread.get(rootThreadId) : undefined;
  if (rootModel) return rootModel;
  return reviewerModelBySession.get(sessionId) ?? null;
}

function recordObservedThreadCatalogModel(
  headers: Readonly<Record<string, string>>,
  catalogModel: string,
): void {
  const trimmed = catalogModel.trim();
  if (!trimmed || guardianParentThreadIdFromHeaders(headers)) return;
  const sessionId = sessionIdFromHeaders(headers);
  const threadId = selectedThreadIdFromHeaders(headers);
  if (!sessionId || threadId === 'unknown' || threadToSession.get(threadId) !== sessionId) return;
  observedCatalogModelByThread.set(threadId, trimmed);
}

function resolveParentAlignedSubagentModel(
  headers: Readonly<Record<string, string>>,
  requestedModel: string,
  url?: string,
): (ParentAlignedSubagentModel & { available: boolean }) | null {
  const trimmedModel = requestedModel.trim();
  if (!trimmedModel) return null;
  if (url && isCodexCustomProviderNamespacePath(url)) return null;
  const sessionId = sessionIdFromHeaders(headers);
  const threadId = selectedThreadIdFromHeaders(headers);
  if (!isRegisteredCollabSubagentRequest(headers, sessionId, threadId) || !sessionId) return null;
  if (subagentRouteFromHeaders(headers)) return null;
  if (smartSubagentRoutesByThread.get(threadId)?.has(trimmedModel)) return null;

  const providerId =
    readPoolExecutionRoute(sessionId)?.connectionId ?? getSessionProvider(sessionId);
  if (!providerId) return null;
  const previous = parentAlignedModelByThread.get(threadId);
  const continued = previous?.providerId === providerId && previous.requestedModel === trimmedModel
    ? previous : undefined;
  const provider = getActiveCatalog().providers.find((entry) => entry.id === providerId);
  if (!provider) return continued ? { ...continued, available: false } : null;
  const codexRouting = provider.routing.codex;
  if (
    codexRouting?.authStrategy === 'oauth-passthrough' ||
    (codexRouting?.upstream && isChatGptUpstreamBase(codexRouting.upstream))
  ) {
    return null;
  }
  const isAvailable = (modelId: string): boolean => {
    const model = provider.models.codex?.find(entry => entry.id === modelId && !entry.disabled);
    if (!model || isProviderRouteMutationInProgress(providerId)) return false;
    try {
      const routing = sessionProviderRoutingForModel(sessionId, provider, 'codex', modelId, { readOnly: true });
      return routing !== null && routingServesWireModel(routing, modelId);
    } catch (error) {
      if (error instanceof Error && (
        error.message === 'MODEL_INTERFACE_UNAVAILABLE' || error.message === 'MODEL_INTERFACE_RETIRED'
      )) return false;
      throw error;
    }
  };
  if (continued) {
    return { ...continued, available: isAvailable(continued.catalogModel) };
  }
  if (isAvailable(trimmedModel)) return null;

  const parentModel = parentCatalogModelForCollabThread(headers, sessionId, threadId);
  const candidates: string[] = [];
  if (parentModel) {
    const slashIndex = parentModel.lastIndexOf('/');
    if (slashIndex >= 0) {
      candidates.push(`${parentModel.slice(0, slashIndex + 1)}${trimmedModel}`);
    }
  }
  const stripPrefix = codexRouting?.modelIdRewrite?.stripPrefix;
  if (stripPrefix && !trimmedModel.startsWith(stripPrefix)) {
    candidates.push(`${stripPrefix}${trimmedModel}`);
  }
  if (parentModel) {
    candidates.push(parentModel);
  }

  for (const candidate of candidates) {
    if (!hostedProviderOffersModel(sessionId, providerId, 'codex', candidate)) continue;
    if (isAvailable(candidate)) {
      return { providerId, requestedModel: trimmedModel, catalogModel: candidate, available: true };
    }
  }
  return null;
}

function providerContextForRequest(
  headers: Readonly<Record<string, string>>,
  requestModel: string,
  url?: string,
): ProviderRequestContext {
  const sessionId = sessionIdFromHeaders(headers);
  const subagentRoute = subagentRouteFromHeaders(headers);
  if (subagentRoute) {
    return {
      sessionId,
      providerId: subagentRoute.providerId,
      catalogModel: subagentRoute.catalogModel,
      subagentRoute,
    };
  }
  const alignedModel = resolveParentAlignedSubagentModel(headers, requestModel, url);
  return {
    sessionId,
    providerId: readPoolExecutionRoute(sessionId)?.connectionId ?? (sessionId ? getSessionProvider(sessionId) : null),
    catalogModel: alignedModel?.catalogModel ?? requestModel,
  };
}

function gatewayProviderIdForRewrittenModel(model: string): string | null {
  return isCodexGatewayWireModel(model) ? 'xd' : null;
}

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

function codexRouteEfforts(providerId: string, modelId: string, sessionId?: string): readonly Effort[] {
  const provider = getActiveCatalog().providers.find(entry => entry.id === providerId);
  if (sessionId && isOpenAiSubscriptionProvider(provider)) {
    const selectedId = getSessionProvider(sessionId) ?? 'openai';
    const execution = readPoolSessionExecution(sessionId);
    const nativeAlias = execution?.providerId === selectedId && execution.connectionId === providerId && 'account' in execution;
    if (providerId === selectedId || nativeAlias) {
      const account = getSessionSubscriptionAccount(sessionId);
      if (account?.readCodexModelEfforts) return account.readCodexModelEfforts(modelId) ?? [];
    }
  }
  return provider?.models.codex?.find(candidate => candidate.id === modelId)?.efforts ?? [];
}

function reconcileProviderReasoningEffort(
  body: Record<string, unknown>,
  providerId: string,
  modelId: string,
  sessionId?: string,
): Record<string, unknown> {
  return reconcileResponsesReasoningEffort(body, codexRouteEfforts(providerId, modelId, sessionId));
}

function reconcileResponsesReasoningEffort(
  body: Record<string, unknown>,
  efforts: readonly Effort[],
): Record<string, unknown> {
  if (!isPlainObject(body.reasoning) || !Object.hasOwn(body.reasoning, 'effort')) return body;
  if (body.reasoning.effort === 'disabled' && efforts.includes('persistent')) return body;
  const effort = reconcileOutboundReasoningEffort(body.reasoning.effort, efforts);
  return effort === body.reasoning.effort ? body : applyReasoningEffortOverride(body, effort ?? null);
}

function httpEffortForRoute(
  route: CodexSubagentRouteSnapshot,
  sessionId?: string,
): CodexSubagentRouteSnapshot['reasoningEffort'] | undefined {
  if (route.reasoningEffort === undefined) return undefined;
  const accountSession = route.reasoningEffort === 'persistent' ? sessionId : undefined;
  const efforts = codexRouteEfforts(route.providerId, route.catalogModel, accountSession);
  const resolved = efforts.length === 0
    ? route.reasoningEffort
    : reconcileOutboundReasoningEffort(route.reasoningEffort, efforts) ?? null;
  return resolved === 'persistent' ? undefined : resolved;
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

function createForcedSubagentRequestTransform(): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body)) return null;
    const sessionId = sessionIdFromHeaders(ctx.headers);
    const requestedModel = typeof body.model === 'string' ? body.model : '';
    const route = subagentRouteFromHeaders(ctx.headers)
      ?? smartSubagentRouteFromHeaders(ctx.headers, requestedModel);
    if (route) {
      recordObservedThreadCatalogModel(ctx.headers, route.catalogModel);
      const next: Record<string, unknown> = {
        ...body,
        model: route.catalogModel,
      };
      return applyReasoningEffortOverride(next, httpEffortForRoute(route, sessionId));
    }
    const decidedModel = (ctx as CodexAlignedRequestContext)[requestAlignedModel];
    const alignedModel = decidedModel === undefined
      ? resolveParentAlignedSubagentModel(ctx.headers, requestedModel, ctx.url)?.catalogModel
      : decidedModel;
    if (!alignedModel || alignedModel === requestedModel) {
      recordObservedThreadCatalogModel(ctx.headers, requestedModel);
      return null;
    }
    recordObservedThreadCatalogModel(ctx.headers, alignedModel);
    log.info('aligned Codex subagent model to parent provider route', {
      reqId: ctx.reqId,
      sessionId: sessionId ?? null,
      threadId: selectedThreadIdFromHeaders(ctx.headers),
      fromModel: requestedModel,
      toModel: alignedModel,
      providerId: sessionId
        ? (readPoolExecutionRoute(sessionId)?.connectionId ?? getSessionProvider(sessionId))
        : null,
    });
    return {
      ...body,
      model: alignedModel,
    };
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
  if (explicitProviderId) return isOpenAiSubscriptionProviderId(explicitProviderId);

  const inferredProviderId = inferProviderIdForModel(model, 'codex');
  if (inferredProviderId) return isOpenAiSubscriptionProviderId(inferredProviderId);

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

const CHAT_BRIDGE_DEFAULT_CAPABILITIES: ChatBridgeCapabilities = {
  developerRole: 'system',
  parallelToolCalls: true,
  maxTokensField: 'max_tokens',
  streamUsage: true,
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
  ],
  toolCallReasoningPlaceholder: true,
  forceAutoToolChoice: true,
};

function omitDefaultCodexChatOutputBudget(payload: unknown): unknown {
  if (!isPlainObject(payload)) return payload;
  return Object.fromEntries(Object.entries(payload).filter(([key]) =>
    key !== 'max_tokens' && key !== 'max_completion_tokens'));
}

function isGoogleGeminiChatUpstream(upstream: string): boolean {
  try {
    return new URL(upstream).hostname === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

const VOLCENGINE_ARK_CHAT_HOST_RE = /^ark\.[a-z0-9-]+\.volces\.com$/;
const DASHSCOPE_CODING_CHAT_HOSTS = new Set([
  'coding.dashscope.aliyuncs.com',
  'dashscope.aliyuncs.com',
  'token-plan.cn-beijing.maas.aliyuncs.com',
]);
const DOUBAO_SEED_VERSION_RE = /^doubao-seed-(\d+)-(\d+)(?:-|$)/;

function isDoubaoVisionModel(model: string): boolean {
  const m = DOUBAO_SEED_VERSION_RE.exec(model);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 1 || (major === 1 && minor >= 6);
}

const QWEN_IMAGE_CHAT_MODELS = new Set([
  'qwen3.6-flash',
  'qwen3.6-plus',
  'qwen3.7-plus',
  'qwen3.8-flash',
  'qwen3.8-max',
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
  model?: CatalogModel,
): ChatBridgeCapabilities {
  let capabilities = fallback;
  if (model?.reasoningOverride === 'omit') {
    capabilities = { ...capabilities, reasoningField: 'none' };
  } else if (model?.userModelConfig && model.efforts.length && !model.thinkingToggle &&
      (model.reasoningOverride || model.userModelConfig.reasoningEfforts?.length || model.discoveredMetadata?.efforts?.length) &&
      capabilities.reasoningField === undefined) {
    capabilities = { ...capabilities, reasoningField: 'reasoning_effort' };
  }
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
  const providerId = route.providerId;
  const baseCapabilities: ChatBridgeCapabilities = isGoogleGeminiChatUpstream(
    route.routing.upstream,
  )
    ? {
        ...CHAT_BRIDGE_DEFAULT_CAPABILITIES,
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
    catalogNativeModel,
  );
  const systemMessagePolicy = chatBridgeSystemMessagePolicyForRoute(
    route.providerId,
    route.routing.upstream,
  );
  const capabilities = systemMessagePolicy
    ? { ...routedCapabilities, systemMessagePolicy }
    : routedCapabilities;
  const onUpstreamError = bridgeUpstreamErrorObserver(route, downshift, sessionId);
  const relay = bridgeUpstreamErrorRelay(onUpstreamError);
  const handler = createResponsesChatHandler({
    upstreamBase: route.routing.upstream,
    ...(route.routing.requestPath ? { chatCompletionsPath: route.routing.requestPath } : {}),
    buildHeaders: async () => headers,
    rewriteModel: (model: string) => route.routing.modelInterface?.wireModelId ?? rewriteChatBridgeModel(model, stripPrefix),
    capabilities,
    ...(relay.onUpstreamError ? { onUpstreamError: relay.onUpstreamError } : {}),
  }, { logger: log, fetchImpl: (input, init) => {
    if (typeof init?.body === 'string') {
      try {
        const parsed: unknown = JSON.parse(init.body);
        const next = lunaChatToolPayload(parsed, { api: 'openai-completions', id: realModel });
        if (next !== parsed) return relay.fetchImpl(input, { ...init, body: JSON.stringify(next) });
      } catch {
        return relay.fetchImpl(input, init);
      }
    }
    return relay.fetchImpl(input, init);
  } });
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
      const actualModel = route.routing.modelInterface?.wireModelId ?? (isPlainObject(body) && typeof body.model === 'string'
        ? rewriteChatBridgeModel(body.model, stripPrefix) : realModel);
      const catalogSelected = getActiveCatalog().providers.find(p => p.id === providerId)?.models.codex?.find(m => m.id === (requestModelOverride ?? wireModel));
      const selected = catalogSelected && modelWithInterface(catalogSelected, route.routing.modelInterface);
      if (catalogSelected?.reasoningOverride === 'omit' && isPlainObject(body)) {
        const { reasoning: _reasoning, reasoning_effort: _effort, ...rest } = body;
        body = rest;
      }
      const standard = selected?.api ? invocationModelRecord(selected, route.routing.upstream) : !route.routing.requestPath
        ? providerModelRecord(actualModel, route.routing.upstream, 'openai-chat') : undefined;
      const upstream = standard
        ? buildRouteDecision(route.routing, null, 'codex', route.apiKey, route.oauthToken)?.upstreamOverride ?? route.routing.upstream
        : route.routing.upstream;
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
        const requestedOutputTokens = typeof body.max_output_tokens === 'number'
          && Number.isSafeInteger(body.max_output_tokens) && body.max_output_tokens > 0
          ? body.max_output_tokens : undefined;
        const customCodexChatAdapter = route.providerSource === 'user'
          && route.routing.wireProtocol === 'openai-chat'
          && standard.execution.pi.api === 'openai-completions';
        const omitDefaultOutputTokens = customCodexChatAdapter
          && standard.maxOutput === undefined
          && requestedOutputTokens === undefined;
        const nativeRow = { ...standard,
          ...(customCodexChatAdapter && standard.maxOutput === undefined && requestedOutputTokens !== undefined
            ? { maxOutput: Math.min(requestedOutputTokens, standard.contextWindow ?? requestedOutputTokens) }
            : {}),
          supportsFastMode: selected?.supportsFastMode ?? standard.supportsFastMode,
        };
        const chatProfile = standard.execution.pi.api === 'openai-completions'
          ? resolveProviderCompatibilityProfile({
            harness: 'codex', protocol: 'openai-chat', upstreamBase: upstream, model: actualModel,
            authMode: route.routing.authStrategy === 'oauth-token' || route.routing.authStrategy === 'provider-oauth-header' ? 'oauth' : 'api-key',
          }) : null;
        if ((chatProfile?.id === 'kimi' || chatProfile?.id === 'kimi-code')
          && standard.execution.pi.compat?.supportsDeveloperRole === undefined) {
          nativeRow.execution = { ...standard.execution, pi: { ...standard.execution.pi,
            compat: { ...standard.execution.pi.compat, supportsDeveloperRole: false },
          } };
        }
        const nativeFetch = createPiProviderFetch({ row: nativeRow, providerId,
          upstream,
          copilotOAuth,
          apiKey: nativeBridgeApiKey(headers),
          headers: nativeHeaders,
          acceptAlternateContextErrors: true,
          fetchImpl: async (url, init) => {
            if (downshift) downshift.transport = undefined;
            const response = await outboundFetch(url, init);
            if (!response.ok && onUpstreamError
              && (isDownshiftDenialStatus(response.status) || isCustomRoutedProvider({ source: route.providerSource }))) {
              const body = await readBoundedResponseText(response.clone());
              onUpstreamError({ status: response.status, body,
                upstreamUrl: response.url || (url instanceof Request ? url.url : String(url)) });
            }
            return response;
          },
          ...(omitDefaultOutputTokens ? { onPayload: omitDefaultCodexChatOutputBudget } : {}),
        });
        return handlePiProviderRequest(nativeFetch, { ...body, model: actualModel } as import('@cindy/responses-chat-bridge').ResponsesRequest, res);
      }
      const declaredLimit = selected?.userModelConfig?.maxOutputTokens ?? selected?.discoveredMetadata?.maxOutputTokens;
      if (selected?.userModelConfig && declaredLimit !== undefined && selected.maxOutput !== undefined && isPlainObject(body)) {
        const requested = body.max_output_tokens;
        if (requested == null || (typeof requested === 'number' && requested > selected.maxOutput)) {
          body = { ...body, max_output_tokens: selected.maxOutput };
        }
      }
      return handler.handle({ parsedBody: body, res, requestHeaders: ctx?.headers });
    },
  };
}

function prepareLocalBridgeBody(opts: PrepareLocalBridgeBodyOptions): unknown {
  let body = opts.parsedBody;
  const strippedBody = stripImageGenerationItemsWithoutIdFromBody(opts.rawBody);
  if (strippedBody) {
    try {
      body = JSON.parse(strippedBody.toString('utf8'));
    } catch {
    }
  }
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
    const textPartSeparator = opts.bridge === 'chat' ? '' : '\n\n';
    if (!existingText.includes(opts.instructions) && !inputHasDeveloperInstructions(body, opts.instructions, textPartSeparator)) {
      body = {
        ...body,
        instructions: Array.isArray(existing)
          ? [...existing, { type: 'input_text', text: `\n\n${opts.instructions}` }]
          : [existingText, opts.instructions].filter(Boolean).join('\n\n'),
      };
    }
  }
  const historySafe = rewriteCrossProviderHistoryItems(body);
  if (historySafe) {
    log.info('rewrote incompatible Codex history for local bridge upstream', {
      bridge: opts.bridge,
      providerId: opts.providerId,
      upstreamBase: opts.upstreamBase,
    });
    body = historySafe;
  }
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
  const relay = bridgeUpstreamErrorRelay(onUpstreamError);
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
    ...(relay.onUpstreamError ? { onUpstreamError: relay.onUpstreamError } : {}),
  }, {
    logger: log,
    fetchImpl: relay.fetchImpl,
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
  if (hasCacheOnlySearchProhibition(body)) return null;

  const existing = Array.isArray(body.tools) ? body.tools : [];
  const declaredTypes = new Set(
    existing.map((tool) => (isPlainObject(tool) && typeof tool.type === 'string' ? tool.type : '')),
  );
  const missing = serverTools.filter((tool) => !declaredTypes.has(tool.type));
  const nextTools = missing.length > 0 ? [...existing, ...missing] : existing;
  const withTools = missing.length > 0 ? { ...body, tools: nextTools } : body;
  const narrowed = narrowXaiForcedToolChoice(withTools, nextTools);
  if (narrowed) return narrowed;
  return missing.length > 0 ? withTools : null;
}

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

function createByteDanceSeedResponsesCompatTransform(
  options: { preserveNativeTools?: boolean } = {},
): RequestTransform {
  return (body, ctx) => {
    if (!isPlainObject(body)) return null;
    if (!isByteDanceSeedRequest(body, ctx)) return null;
    let changed = false;
    let current = body;
    if (!options.preserveNativeTools) {
      const withSanitizedTools = sanitizeByteDanceSeedTools(current);
      if (withSanitizedTools) {
        current = withSanitizedTools;
        changed = true;
      }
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
    const xaiProviderId = xaiCompatProviderId(inferredProviderId);
    if (!xaiProviderId) return null;
    const wireModel = providerContext.subagentRoute?.catalogModel
      ?? (typeof body.model === 'string' ? body.model : undefined);
    if (!providerRoutingServesWireModel(xaiProviderId, 'codex', wireModel)) return null;
    let changed = false;
    let current = moveInstructionsIntoInput(body);
    if (current) changed = true;
    else current = body;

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

function isNamespacedCustomResponsesPath(url: string): boolean {
  const parsed = parseCodexCustomProviderPath(url);
  return parsed.kind === 'route' && parsed.pathKind === 'responses';
}

function responsesCompatibilityRoute(
  body: Record<string, unknown>,
  ctx: RequestTransformCtx,
  frozenAuthInjection?: CodexProxyAuthInjection,
  frozenCustomProviderRoutes?: readonly CodexCustomProviderRoute[],
) {
  const requestModel = typeof body.model === 'string' ? body.model : '';
  const providerContext = providerContextForRequest(ctx.headers, requestModel, ctx.url);
  const customPath = parseCodexCustomProviderPath(ctx.url);
  if (customPath.kind === 'route' && customPath.pathKind === 'responses') {
    const route = customProviderRouteSnapshot(customPath.routeId, frozenCustomProviderRoutes);
    const customModel = providerContext.subagentRoute?.catalogModel ?? requestModel;
    const frozenRouting = route && customModel ? route.responseRoutingByModel[customModel] ?? null : null;
    return {
      ...providerContext,
      providerId: route?.providerId ?? providerContext.providerId,
      routing: frozenRouting,
    };
  }
  const authInjection = frozenAuthInjection ?? getCodexProxyAuthInjection();
  const implicitProviderId = inferProviderIdForModel(requestModel, 'codex');
  const poolRoute = readPoolExecutionRoute(providerContext.sessionId);
  let routing: ReturnType<typeof getProviderRoutingDescriptor> = null;
  let providerId = providerContext.providerId;

  if (providerContext.subagentRoute) {
    routing = getProviderRoutingDescriptor(
      providerContext.subagentRoute.providerId,
      'codex',
      providerContext.subagentRoute.catalogModel,
    );
  } else if (poolRoute && requestModel) {
    providerId = poolRoute.connectionId;
    routing = getProviderRoutingDescriptor(
      poolRoute.connectionId,
      'codex',
      requestModel,
      providerContext.sessionId,
    );
  } else if (providerContext.providerId) {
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
    const inferred = getProviderRoutingDescriptor(implicitProviderId, 'codex', requestModel);
    routing = inferred?.authStrategy === 'provider-oauth-header' ? inferred : null;
    if (routing) providerId = implicitProviderId;
  }

  if (!routing && !poolRoute) {
    const defaultProviderId =
      authInjection === 'oauth-bearer' && gatewayProviderIdForRewrittenModel(requestModel) === null
        ? 'openai'
        : 'xd';
    routing = getProviderRoutingDescriptor(defaultProviderId, 'codex', requestModel);
    providerId = defaultProviderId;
  }

  return { ...providerContext, routing, providerId };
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

function createXdResponsesToolHistoryTransform(frozenAuthInjection?: CodexProxyAuthInjection): RequestTransform {
  return (body, ctx) => {
    if (ctx.method !== 'POST') return null;
    const path = ctx.url.split('?', 1)[0]?.replace(/\/+$/, '');
    if ((path !== '/responses' && path !== '/responses/compact')
      || !isPlainObject(body) || !Array.isArray(body.input) || !isXdGatewayUpstream(ctx.upstreamBase)) return null;
    const { providerId, routing, catalogModel } = responsesCompatibilityRoute(body, ctx, frozenAuthInjection);
    if (providerId !== 'xd' || !routing || (routing.wireProtocol ?? 'openai-responses') !== 'openai-responses') return null;
    const modelId = catalogModel.replace(/\[1m\]$/, '');
    const bareId = stripCodexGatewayWirePrefix(modelId);
    let normalized: Record<string, unknown> | null = null;
    if (bareId === 'moonshotai/kimi-k3.2-flash') {
      const input = body.input.filter(item => !isPlainObject(item) || item.type !== 'function_call_output'
        || (typeof item.call_id === 'string' && item.call_id.trim().length > 0));
      if (input.length !== body.input.length) normalized = { ...body, input };
    }
    if (path === '/responses/compact') return normalized;
    const models = getActiveCatalog().providers.find(provider => provider.id === 'xd')?.models.codex;
    let model = models?.find(candidate => candidate.id === modelId);
    if (!model && bareId !== modelId) model = models?.find(candidate => candidate.id === bareId);
    const inputs = model?.modalities?.input;
    if (inputs?.length !== 1 || inputs[0] !== 'text') return normalized;
    return replaceResponsesToolResultImagesWithNotice(normalized ?? body) ?? normalized;
  };
}

function xdProviderClaimsWireModel(wireModel: string): boolean {
  if (!isXdGrokWireModel(wireModel)) return false;
  const { authoritative, models } = getXdGatewayModelAccessSnapshot();
  if (!authoritative) {
    return true;
  }
  const xdProvider = getActiveCatalog().providers.find((provider) => provider.id === 'xd');
  if (xdProvider?.models.codex?.some((candidate) => candidate.id === wireModel)) return true;
  return models.some((m) => m.id === wireModel);
}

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
    const providerContext = providerContextForRequest(ctx.headers, requestModel);
    if (providerContext.providerId === 'xd') return sanitizeXaiTools(body);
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
    if (!xdProviderClaimsWireModel(requestModel)) return null;
    return sanitizeXaiTools(body);
  };
}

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

function isGptEncryptedHistoryModel(model: string | null | undefined): boolean {
  return GPT_ENCRYPTED_HISTORY_MODEL_PATTERN.test(model?.trim() ?? '');
}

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

function resolveWireModelForCollabChannel(
  providerId: string | null | undefined,
  catalogModel: string,
): string {
  const trimmed = catalogModel.trim();
  if (!trimmed) return '';
  if (!providerId) return trimmed.toLowerCase();
  const provider = getActiveCatalog().providers.find((entry) => entry.id === providerId);
  const stripPrefix = provider?.routing.codex?.modelIdRewrite?.stripPrefix;
  const wire =
    stripPrefix && trimmed.startsWith(stripPrefix) ? trimmed.slice(stripPrefix.length) : trimmed;
  return wire.toLowerCase();
}

function collabEncryptionChannelKey(
  providerId: string | null | undefined,
  upstreamBase: string,
  wireModel: string,
): string | null {
  let origin: string;
  try {
    origin = new URL(upstreamBase).origin.toLowerCase();
  } catch {
    return null;
  }
  if (isChatGptUpstreamBase(upstreamBase)) {
    return `${(providerId ?? 'openai').trim().toLowerCase()}|${origin}`;
  }
  if (!wireModel) return null;
  return `${(providerId ?? '').trim().toLowerCase()}|${origin}|${wireModel.trim().toLowerCase()}`;
}

function recordObservedCollabChannel(
  headers: Readonly<Record<string, string>>,
  body: unknown,
  providerId: string | null | undefined,
  upstreamBase: string,
  wireModel: string,
): { channels: CollabChannels; threadId: string; channelKey: string } | null {
  if (guardianParentThreadIdFromHeaders(headers)) return null;
  const sessionId = sessionIdFromHeaders(headers);
  const threadId = selectedThreadIdFromHeaders(headers);
  if (!sessionId || threadId === 'unknown' || threadToSession.get(threadId) !== sessionId) {
    return null;
  }
  const channelKey = collabEncryptionChannelKey(providerId, upstreamBase, wireModel);
  if (!channelKey) return null;
  let channels = collabChannelsBySession.get(sessionId);
  if (!channels) {
    channels = { byAuthor: new Map(), byMessageId: new Map() };
    collabChannelsBySession.set(sessionId, channels);
  }
  if (sessionToThread.get(sessionId) === threadId) {
    channels.byAuthor.set('/root', channelKey);
  } else if (isPlainObject(body) && Array.isArray(body.input)) {
    for (let index = body.input.length - 1; index >= 0; index -= 1) {
      const item = body.input[index];
      if (!isPlainObject(item) || item.type !== 'agent_message') continue;
      const recipient = typeof item.recipient === 'string' ? item.recipient.trim() : '';
      if (!recipient || recipient === '/root') continue;
      channels.byAuthor.set(recipient, channelKey);
      break;
    }
  }
  return { channels, threadId, channelKey };
}

interface CrossChannelAgentMessageStripResult {
  body: Record<string, unknown>;
  strippedAgentMessageEncryptedParts: number;
  droppedAgentMessages: number;
}

function stripCrossChannelAgentMessageEncryptedParts(
  body: unknown,
  channels: CollabChannels,
  channelKey: string,
): CrossChannelAgentMessageStripResult | null {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return null;
  let strippedAgentMessageEncryptedParts = 0;
  let droppedAgentMessages = 0;
  const input: unknown[] = [];
  for (const item of body.input) {
    if (isPlainObject(item) && item.type === 'agent_message' && Array.isArray(item.content)) {
      const hasEncryptedPart = item.content.some(
        (part) => isPlainObject(part) && part.type === 'encrypted_content',
      );
      if (hasEncryptedPart) {
        const author = typeof item.author === 'string' ? item.author.trim() : '';
        const messageId = typeof item.id === 'string' ? item.id.trim() : '';
        let sourceChannel = messageId ? channels.byMessageId.get(messageId) : undefined;
        if (!sourceChannel && author) {
          sourceChannel = channels.byAuthor.get(author);
          if (sourceChannel && messageId) channels.byMessageId.set(messageId, sourceChannel);
        }
        if (sourceChannel && sourceChannel !== channelKey) {
          const content = item.content.filter(
            (part) => !(isPlainObject(part) && part.type === 'encrypted_content'),
          );
          strippedAgentMessageEncryptedParts += item.content.length - content.length;
          if (content.length > 0) input.push({ ...item, content });
          else droppedAgentMessages += 1;
          continue;
        }
      }
    }
    input.push(item);
  }
  return strippedAgentMessageEncryptedParts > 0
    ? { body: { ...body, input }, strippedAgentMessageEncryptedParts, droppedAgentMessages }
    : null;
}

function createCrossProviderCompactionCompatTransform(
  frozenAuthInjection?: CodexProxyAuthInjection,
  frozenCustomProviderRoutes?: readonly CodexCustomProviderRoute[],
): RequestTransform {
  return (body, ctx) => {
    if (!ctx.upstreamBase) return null;
    if (!isPlainObject(body)) return null;
    const providerContext = responsesCompatibilityRoute(body, ctx, frozenAuthInjection, frozenCustomProviderRoutes);
    recordObservedThreadCatalogModel(ctx.headers, providerContext.catalogModel);
    const wireModel = providerContext.routing?.modelInterface?.wireModelId
      ?? resolveWireModelForCollabChannel(providerContext.providerId, providerContext.catalogModel);
    const isAutoModel = isCindyAutoModelId(providerContext.catalogModel);
    const observedChannel = recordObservedCollabChannel(
      ctx.headers,
      body,
      providerContext.providerId,
      ctx.upstreamBase,
      wireModel,
    );
    if (isChatGptUpstreamBase(ctx.upstreamBase)
      || (!isAutoModel && isGptEncryptedHistoryModel(wireModel))) {
      if (!observedChannel) return null;
      const stripped = stripCrossChannelAgentMessageEncryptedParts(
        body,
        observedChannel.channels,
        observedChannel.channelKey,
      );
      if (!stripped) return null;
      log.info('stripped cross-channel Codex agent_message encrypted content', {
        reqId: ctx.reqId,
        model: providerContext.catalogModel,
        upstreamOrigin: sanitizeUpstreamOriginForLog(ctx.upstreamBase),
        threadId: observedChannel.threadId,
        strippedAgentMessageEncryptedParts: stripped.strippedAgentMessageEncryptedParts,
        droppedAgentMessages: stripped.droppedAgentMessages,
      });
      return stripped.body;
    }
    const rewritten = rewriteCrossProviderHistoryItemsWithStats(body);
    if (!rewritten) return null;
    log.info(
      isAutoModel
        ? 'rewrote incompatible Codex history for server-routed auto model'
        : 'rewrote incompatible Codex history for non-GPT model',
      {
        reqId: ctx.reqId,
        model: providerContext.catalogModel,
        reason: isAutoModel ? 'server-routed-auto' : 'non-gpt-model',
        upstreamOrigin: sanitizeUpstreamOriginForLog(ctx.upstreamBase),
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

function isMiniMaxResponsesSession(
  ctx: RequestTransformCtx,
  requestModel: string,
  frozenCustomProviderRoutes?: readonly CodexCustomProviderRoute[],
): boolean {
  const providerId = providerContextForRequest(ctx.headers, requestModel).providerId;
  const catalogUpstream = providerId
    ? getActiveCatalog().providers.find((provider) => provider.id === providerId)?.routing.codex?.upstream
    : undefined;
  const customRoute = frozenCustomProviderRoutes?.find((route) => (
    providerId !== null
      ? route.providerId === providerId
      : route.responseModels.includes(requestModel)
        || Object.hasOwn(route.responseRoutingByModel, requestModel)
  ));
  const upstream = (catalogUpstream
    ?? customRoute?.responseRoutingByModel[requestModel]?.upstream
    ?? customRoute?.routing.upstream)?.replace(/\/+$/, '');
  return upstream !== undefined && MINIMAX_RESPONSES_UPSTREAMS.has(upstream);
}

function createMiniMaxResponsesCompatTransform(
  frozenCustomProviderRoutes?: readonly CodexCustomProviderRoute[],
): RequestTransform {
  return (body, ctx) => {
    if (
      !isPlainObject(body)
      || typeof body.model !== 'string'
      || !isMiniMaxResponsesSession(ctx, body.model, frozenCustomProviderRoutes)
    ) return null;
    return normalizeMiniMaxResponsesRequest(body);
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
        const useSelectedAccount = observedReasoningEffort(body) === 'disabled'
          || route.subagentRoute?.reasoningEffort === 'persistent';
        normalized = reconcileProviderReasoningEffort(
          body, route.providerId, route.catalogModel, useSelectedAccount ? route.sessionId : undefined,
        );
      }
    }
    body = normalized;
    if (isPlainObject(body) && typeof body.model === 'string') {
      const subagentRoute = subagentRouteFromHeaders(ctx.headers);
      if (subagentRoute) {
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
    upstreamOrigin: sanitizeUpstreamOriginForLog(ctx.upstreamBase),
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
    try { maybeRecordXaiRateLimit(ctx); } catch { }
    if (ctx.method !== 'POST') return null;
    const path = ctx.url.split('?', 1)[0] ?? ctx.url;
    if (!path.endsWith('/responses') && path !== '/responses') return null;
    if (ctx.status < 200 || ctx.status >= 300) return null;
    const contentType = headerValue(ctx.responseHeaders, 'content-type').toLowerCase();
    const isSse = contentType.includes('text/event-stream');
    const isJson = contentType.includes('application/json');
    if (!isSse && !isJson) return null;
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
        upstreamOrigin: sanitizeUpstreamOriginForLog(ctx.upstreamBase),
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

    const attempt = responsesAttemptByHeaders.get(ctx.requestHeaders);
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
            const failure = type === 'response.failed' && isPlainObject(evt.data.response)
              ? evt.data.response.error : type === 'error' ? (evt.data.error ?? evt.data) : null;
            if (attempt && !hadTrailingIncompleteFrame && ctx.status === 200 && type === terminalEvent
              && (!evt.event || evt.event === type) && isPlainObject(failure) && failure.code === 'server_error') {
              attempt.failedAt = performance.now();
            }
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

    const warnOversized = () => {
      if (skippedOversized) return;
      skippedOversized = true;
      log.warn('codex provider service tier observer skipped oversized response', {
        reqId: ctx.reqId,
        threadId: selectedThreadIdFromObserver(ctx),
        status: ctx.status,
        bytes: total,
        maxBytes: CODEX_RESPONSE_OBSERVER_MAX_BYTES,
      });
    };

    let frameBytes = 0;
    let separatorPrefix = '';
    const appendFrame = (part: string) => {
      if (frameBytes > CODEX_RESPONSE_OBSERVER_MAX_BYTES) return;
      frameBytes += Buffer.byteLength(part);
      if (frameBytes > CODEX_RESPONSE_OBSERVER_MAX_BYTES) {
        text = '';
        warnOversized();
        return;
      }
      text += part;
    };

    const ingestSse = (decoded: string) => {
      const input = separatorPrefix + decoded;
      let start = 0;
      for (const boundary of input.matchAll(/\r?\n\r?\n/g)) {
        appendFrame(input.slice(start, boundary.index));
        if (frameBytes <= CODEX_RESPONSE_OBSERVER_MAX_BYTES) processSseFrame(text);
        text = '';
        frameBytes = 0;
        if (done) return;
        start = boundary.index + boundary[0].length;
      }
      const rest = input.slice(start);
      separatorPrefix = /\r?\n\r?$|\r$/.exec(rest.slice(-3))?.[0] ?? '';
      appendFrame(rest.slice(0, rest.length - separatorPrefix.length));
    };

    const ingest = (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (isSse) {
        for (let offset = 0; offset < chunk.length && !done; offset += CODEX_RESPONSE_OBSERVER_MAX_BYTES) {
          ingestSse(utf8Decoder.write(chunk.subarray(offset, offset + CODEX_RESPONSE_OBSERVER_MAX_BYTES)));
        }
        return;
      }
      if (total > CODEX_RESPONSE_OBSERVER_MAX_BYTES) {
        done = true;
        warnOversized();
        return;
      }
      text += utf8Decoder.write(chunk);
    };

    return {
      onData: ingest,
      onEnd: () => {
        if (done) return;
        if (isSse) {
          appendFrame(separatorPrefix + utf8Decoder.end());
          if (text.trim()) {
            hadTrailingIncompleteFrame = true;
            processSseFrame(text);
          }
          if (!done && !seenTerminalEvent && !skippedOversized) {
            log.warn('codex responses SSE stream closed before terminal event', {
              ...buildSseDiagnosticFields(),
              sawDoneSentinel,
              hadTrailingIncompleteFrame,
            });
          }
          return;
        }
        const body = parseJsonObject(text + utf8Decoder.end());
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

type CodexGuestRefusalStage = 'binding-mismatch' | 'denied' | 'not-offered' | 'check-failed';

function codexGuestRouteRefusal(
  stage: CodexGuestRefusalStage,
  denial: { code: string; message: string } | null,
  message: string,
): RoutingDecision {
  const checkFailed = stage === 'check-failed';
  return {
    localHandler: async ({ res }) => {
      res.writeHead(checkFailed ? 503 : 403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({
        error: checkFailed ? {
          type: 'server_error',
          code: 'shared_provider_check_failed',
          message: 'Could not verify your shared provider access right now. Please retry.',
        } : {
          type: 'invalid_request_error',
          code: denial?.code ?? 'shared_provider_only',
          message,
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
    const sessionId = requestSessionId ?? guestSessionId;
    const grantProviderId = poolAuthorizationProvider(guestSessionId, providerId);
    const binding = sessionId ? captureGuestProviderRoute(sessionId) : null;
    const path = ctx.url.split('?', 1)[0] ?? '';
    const customPath = parseCodexCustomProviderPath(ctx.url);
    let checkedModel = '';
    const refuse = (stage: CodexGuestRefusalStage = 'binding-mismatch'): RoutingDecision => {
      const modelRefused = stage === 'denied' || stage === 'not-offered';
      const confirmed = binding?.isCurrent() && binding.providerId === grantProviderId
        && (!account?.sharedProviderId || leaseIsCurrent());
      if (modelRefused && sessionId && !confirmed) stage = 'binding-mismatch';
      const provider = getActiveCatalog().providers.find(item => item.id === grantProviderId);
      const logModel = (model: string): string | null => {
        if (!model) return null;
        if (model === CODEX_AUTO_REVIEW_MODEL) return model;
        return !hasLogUnsafeControlCharacter(model) && provider?.models.codex?.some(entry => entry.id === model)
          ? model : '[redacted]';
      };
      log.warn('shared provider request refused', {
        reqId: ctx.reqId,
        path: customPath.kind === 'route' ? customPath.upstreamPath.split('?', 1)[0]
          : /^(?:\/v1|\/backend-api\/codex)?\/responses(?:\/compact)?$/.test(path) ? path : '[redacted]',
        requestModel: logModel(requestModel),
        checkedModel: logModel(checkedModel),
        stage,
      });
      if (stage === 'binding-mismatch' || stage === 'check-failed') {
        return codexGuestRouteRefusal(stage, null, SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE);
      }
      const genericMessage = 'This request is outside the provider shared with you.';
      if (!confirmed) return codexGuestRouteRefusal(stage, null, genericMessage);
      const denial = guestProviderModelDenial(sessionId, checkedModel);
      const providerName = provider?.name.trim();
      const source = providerName ? `"${providerName}"` : 'the shared provider';
      return codexGuestRouteRefusal(stage, denial,
        `${denial?.message ?? genericMessage} Model "${requestModel}" is unavailable from ${source}.`);
    };
    if (guestSessionId && ((requestSessionId && requestSessionId !== guestSessionId)
      || !grantProviderId || guestProviderRouteForSession(guestSessionId)?.providerId !== grantProviderId
      || getSessionProvider(guestSessionId) !== grantProviderId)) return refuse();
    const authInjection = frozenAuthInjection ?? getCodexProxyAuthInjection();
    if (account?.sharedProviderId && (authInjection !== 'oauth-bearer' || !leaseIsCurrent()))
      return refuse();
    if (customPath.kind === 'route' && customPath.pathKind === 'images') {
      return customProviderRouteSnapshot(customPath.routeId, frozenRoutes)?.providerId === providerId
        ? undefined : refuse();
    }
    if (!requestModel) return undefined;
    const reviewerModel = requestModel === CODEX_AUTO_REVIEW_MODEL && guardianParentThreadIdFromHeaders(ctx.headers) && sessionId
      ? reviewerModelBySession.get(sessionId)
      : undefined;
    checkedModel = reviewerModel ?? requestModel;
    const check = await checkGuestProviderModel(providerId, checkedModel, sessionId);
    if (check !== 'allowed') return refuse(check);
    if (customPath.kind !== 'not-custom-provider-route') return undefined;
    if (grantProviderId !== providerId) {
      if (sessionId && requestSessionId === sessionId && ctx.method === 'POST'
        && (path.endsWith('/responses') || path.endsWith('/responses/compact'))) return undefined;
      return refuse();
    }
    if (path.endsWith('/responses')) {
      const effectiveModel = providerAwareGuardianReviewerModel(body, ctx.headers, authInjection) ?? requestModel;
      if (effectiveModel !== requestModel) {
        checkedModel = effectiveModel;
        const effectiveCheck = await checkGuestProviderModel(providerId, effectiveModel, sessionId);
        if (effectiveCheck !== 'allowed') return refuse(effectiveCheck);
      }
      checkedModel = effectiveModel;
      const offered = effectiveModel === CODEX_AUTO_REVIEW_MODEL
        ? (isOpenAiSubscriptionProviderId(providerId) ? 'allowed' : 'not-offered')
        : await checkGuestProviderOffersModel(providerId, 'codex', effectiveModel, sessionId ?? undefined);
      if (offered !== 'allowed') return refuse(offered);
    }
    if (account?.sharedProviderId) {
      return leaseIsCurrent()
        ? { upstreamOverride: CODEX_OAUTH_UPSTREAM, dispatchGenerationValid: leaseIsCurrent }
        : refuse();
    }
    if (requestSessionId) {
      return guestProviderRouteForSession(requestSessionId)?.providerId === providerId
        && getSessionProvider(requestSessionId) === providerId
        ? undefined
        : refuse();
    }
    const defaultRouteIsShared = (providerId === 'xd' && authInjection === 'env-key')
      || (isOpenAiSubscriptionProviderId(providerId) && authInjection === 'oauth-bearer');
    return defaultRouteIsShared
      ? decideCodexRoute({ model: requestModel, authInjection, gatewayKey: _readGatewayKey(), requestKey: bearerKeyFromHeaders(ctx.headers), isReplacedGatewayKey: _isReplacedGatewayKey })
      : refuse();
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

interface CustomProviderWebSocketTarget {
  route: CodexCustomProviderRoute;
  routing: RoutingDescriptor;
  upstreamPath: string;
}

function customProviderWebSocketRouting(route: CodexCustomProviderRoute): RoutingDescriptor | null {
  let uniform: RoutingDescriptor | null = null;
  for (const model of route.responseModels) {
    const routing = route.responseRoutingByModel[model];
    const wireProtocol = routing?.wireProtocol ?? 'openai-responses';
    if (
      !routing
      || routing.disabled
      || wireProtocol !== 'openai-responses'
      || !routing.upstream
    ) return null;
    if (!uniform) {
      uniform = routing;
      continue;
    }
    if (
      uniform.upstream !== routing.upstream
      || (uniform.requestPath ?? '') !== (routing.requestPath ?? '')
      || uniform.authStrategy !== routing.authStrategy
      || (uniform.wireProtocol ?? 'openai-responses') !== wireProtocol
    ) return null;
  }
  return uniform;
}

function customProviderUpstreamPath(upstream: string, relativePath: string): string | null {
  let base: URL;
  try {
    base = new URL(upstream);
  } catch {
    return null;
  }
  const queryIndex = relativePath.indexOf('?');
  const pathname = queryIndex < 0 ? relativePath : relativePath.slice(0, queryIndex);
  const query = queryIndex < 0 ? '' : relativePath.slice(queryIndex + 1);
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return null;
  const basePath = base.pathname.replace(/\/+$/, '');
  const upstreamBasePath = pathname === '/v1' || pathname.startsWith('/v1/')
    ? basePath.replace(/\/v1$/, '')
    : basePath;
  const joinedQuery = [base.search.replace(/^\?/, ''), query].filter(Boolean).join('&');
  const result = `${upstreamBasePath}${pathname}${joinedQuery ? `?${joinedQuery}` : ''}`;
  return isSafeCustomProviderUpstreamPath(result) ? result : null;
}

function isSafeCustomProviderUpstreamPath(value: string): boolean {
  if (
    value.length < 1
    || value.length > 2_048
    || !value.startsWith('/')
    || value.startsWith('//')
    || value.includes('#')
    || value.includes('\\')
    || /[^\u0021-\u007e]/.test(value)
    || !/^\/[A-Za-z0-9\-._~%!$&()*+,;=:@/?]*$/.test(value)
    || /%(?![0-9A-Fa-f]{2})/.test(value)
  ) return false;
  const queryIndex = value.indexOf('?');
  const pathname = queryIndex < 0 ? value : value.slice(0, queryIndex);
  if (/%(?:2f|5c)/i.test(pathname)) return false;
  return !pathname.split('/').some((segment) => {
    const normalized = segment.replace(/%2e/gi, '.');
    return normalized === '.' || normalized === '..';
  });
}

function resolveCustomProviderWebSocketTarget(
  rawUrl: string,
  frozenRoutes?: readonly CodexCustomProviderRoute[],
): CustomProviderWebSocketTarget | null | undefined {
  const parsed = parseCodexCustomProviderPath(rawUrl);
  if (parsed.kind === 'not-custom-provider-route') return undefined;
  if (parsed.kind !== 'route' || parsed.pathKind !== 'responses') return null;
  const route = customProviderRouteSnapshot(parsed.routeId, frozenRoutes);
  if (!route || route.capabilities.websockets !== true) return null;
  const routing = customProviderWebSocketRouting(route);
  if (!routing) return null;
  const relativePath = relativeProviderRequestPath(
    routing.upstream,
    routing.requestPath || parsed.upstreamPath,
  );
  if (!relativePath) return null;
  const upstreamPath = customProviderUpstreamPath(routing.upstream, relativePath);
  if (!upstreamPath) return null;
  return { route, routing, upstreamPath };
}

function applyCustomProviderWebSocketHeaders(
  inbound: Readonly<Record<string, string>>,
  decision: RoutingDecision,
): Record<string, string> {
  const actorHeaderName = CODEX_IMAGE_GENERATION_ACTOR_HEADER.toLowerCase();
  const override: Record<string, string> = {};
  let actorValue: string | undefined;
  let betaOverridden = false;
  for (const [name, value] of Object.entries(decision.headerOverride ?? {})) {
    const lower = name.toLowerCase();
    if (lower === actorHeaderName) actorValue = value;
    else {
      override[name] = value;
      if (lower === 'openai-beta') betaOverridden = true;
    }
  }
  const preservedBeta = betaOverridden
    ? undefined
    : Object.entries(inbound).find(([name]) => name.toLowerCase() === 'openai-beta')?.[1];
  if (preservedBeta !== undefined) override['openai-beta'] = preservedBeta;
  const headerDelete = new Set(
    (decision.headerDelete ?? []).filter((name) => {
      const lower = name.toLowerCase();
      return lower !== actorHeaderName
        && !(lower === 'openai-beta' && (betaOverridden || preservedBeta !== undefined));
    }),
  );
  if (actorValue !== undefined) override[CODEX_IMAGE_GENERATION_ACTOR_HEADER] = actorValue;
  else headerDelete.add(CODEX_IMAGE_GENERATION_ACTOR_HEADER);
  const merged = overrideHeadersCaseInsensitive(inbound, override);
  for (const name of headerDelete) {
    const lower = name.toLowerCase();
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() === lower) delete merged[key];
    }
  }
  return merged;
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

      const decision: RoutingDecision = {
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
      return withCopilotModelForwardHeaders(decision, resolved.routing, ctx);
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
          const needsBridge = childRoute.providerId !== parentRoute.providerId
            || !parentRoute.responseModels.includes(childRoute.catalogModel);
          const decision = needsBridge
            ? createModelRoutingTransform(frozenAuthInjection, frozenCustomProviderRoutes, sourceHostAlive)(
                body, { ...ctx, url: '/responses' },
              )
            : resolveCodexCustomProviderRoutingDecision(transformed, ctx, frozenCustomProviderRoutes);
          return Promise.resolve(decision).then((resolved) => {
            if (!resolved || !current()) return unresolvedCollabSpawnRouteDecision();
            const useProviderTransforms = needsBridge && Boolean(onCrossProviderChildAuthorized);
            if (useProviderTransforms) onCrossProviderChildAuthorized!(ctx);
            return {
              ...(needsBridge ? { pathOverride: '/responses' } : {}),
              ...resolved,
              dispatchGenerationValid: () => current() && (resolved.dispatchGenerationValid?.() ?? true),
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
    const subagentRoute = subagentRouteFromHeaders(ctx.headers);
    const alignedSubagentModel = !subagentRoute
      ? resolveParentAlignedSubagentModel(ctx.headers, reportedModel, ctx.url)
      : null;
    if (alignedSubagentModel && !alignedSubagentModel.available) {
      return unresolvedCollabSpawnRouteDecision();
    }
    const alignedModel = alignedSubagentModel?.catalogModel ?? null;
    (ctx as CodexAlignedRequestContext)[requestAlignedModel] = alignedModel;
    const model = subagentRoute?.catalogModel ?? alignedModel ?? reportedModel;
    const recordAlignment = () => {
      if (!requestModel.trim() || ctx.method !== 'POST' || !isResponsesReplayPath(ctx.url)
        || !isRegisteredCollabSubagentRequest(ctx.headers, sessionId, threadId)) return;
      if (alignedSubagentModel) parentAlignedModelByThread.set(threadId, alignedSubagentModel);
      else parentAlignedModelByThread.delete(threadId);
    };
    recordObservedThreadCatalogModel(ctx.headers, model);
    const poolRoute = readPoolExecutionRoute(sessionId);
    if (poolRoute && model) {
      const valid = () => readPoolExecutionRoute(sessionId) === poolRoute
        && poolAuthorizationProvider(sessionId, poolRoute.connectionId, model) !== null;
      if (!valid() || (subagentRoute && subagentRoute.providerId !== poolRoute.connectionId))
        return codexCustomProviderRouteFailure(403, 'pool_account_route_unavailable');
      recordAlignment();
      return resolveProviderRouteDecision(poolRoute.connectionId, 'codex', _readGatewayKey(), model, sessionId)
        .then(resolved => resolved?.decision && valid()
          ? { ...resolved.decision, dispatchGenerationValid: valid }
          : codexCustomProviderRouteFailure(403, 'pool_account_route_unavailable'));
    }
    const explicitProviderId = subagentRoute?.providerId
      ?? (sessionId ? getSessionProvider(sessionId) : null);
    const authorizationModel = model === CODEX_AUTO_REVIEW_MODEL && guardianParentThreadIdFromHeaders(ctx.headers) && sessionId
      ? reviewerModelBySession.get(sessionId) ?? model : model;
    const path = ctx.url.split('?', 1)[0];
    if (sessionId && !guestSessionId && !guestProviderRouteForSession(sessionId)
      && !subagentRoute && !headerValue(ctx.headers, 'x-openai-subagent') && ctx.method === 'POST'
      && (path === '/images/generations' || path === '/images/edits')) {
      const refusal = () => codexRouteFailure(403, 'remote_model_not_allowed', 'This model is not available for this remote task.');
      if (wasHostedSessionModelAccessRevoked(sessionId)) return refusal();
      if (explicitProviderId && hasHostedSessionModelAccess(sessionId) && isOpenAiSubscriptionProviderId(explicitProviderId)) {
        const imageModel = subscriptionImageModelId(explicitProviderId);
        const wireModel = 'gpt-image-2';
        const access = captureHostedSessionModelAccess(sessionId);
        const providerSignal = getSessionProviderSignal(sessionId);
        const accountSignal = getSessionSubscriptionAccountSignal(sessionId);
        const credentialRevision = getProviderRouteCredentialRevision(explicitProviderId);
        const routing = getSessionRoutingDescriptor(sessionId, 'codex');
        const current = (): boolean => {
          if (!sourceHostAlive() || !access?.isCurrent() || providerSignal.aborted
            || accountSignal?.aborted || getSessionSubscriptionAccountSignal(sessionId) !== accountSignal
            || threadToSession.get(threadId) !== sessionId || getSessionProvider(sessionId) !== explicitProviderId
            || guestProviderRouteForSession(sessionId) || readPoolExecutionRoute(sessionId)
            || isProviderRouteMutationInProgress(explicitProviderId)
            || getProviderRouteCredentialRevision(explicitProviderId) !== credentialRevision) return false;
          try {
            getSessionSubscriptionAccount(sessionId);
            const provider = getActiveCatalog().providers.find(candidate => candidate.id === explicitProviderId);
            return provider?.auth.method === 'oauth'
              && (provider.id === 'openai'
                ? provider.source === 'builtin'
                : provider.source === 'user' && provider.auth.native === 'codex' && !provider.subscriptionPool)
              && provider.routing.codex?.authStrategy === 'oauth-passthrough'
              && provider.routing.codex.upstream === routing?.upstream && !provider.routing.codex.disabled
              && provider.imageModels?.some(candidate => candidate.id === imageModel && !candidate.disabled) === true
              && !isProviderModelRouteDisabled(explicitProviderId, imageModel)
              && access.allowsModel(explicitProviderId, imageModel)
              && !providerSignal.aborted && !accountSignal?.aborted;
          } catch { return false; }
        };
        if (authInjection !== 'oauth-bearer' || routing?.authStrategy !== 'oauth-passthrough'
          || (requestModel !== wireModel && requestModel !== imageModel) || !current()) return refusal();
        const route = resolveSessionRouteDecision(sessionId, 'codex', _readGatewayKey());
        const guarded = (decision: RoutingDecision | null): RoutingDecision => {
          if (!decision || !current()) return refusal();
          if (decision.localHandler) return decision;
          if (decision.upstreamOverride !== routing.upstream) return refusal();
          return {
            ...decision,
            ...(requestModel === imageModel ? { transformRequestBody: rewriteRequestBodyModel(wireModel) } : {}),
            dispatchGenerationValid: () => current() && (decision.dispatchGenerationValid?.() ?? true),
          };
        };
        return route instanceof Promise ? route.then(guarded) : guarded(route);
      }
    }
    if (model && !hostedProviderOffersModel(sessionId, explicitProviderId, 'codex', authorizationModel)) {
      if (getActiveCatalog().providers.some((provider) => provider.id === explicitProviderId && provider.source === 'builtin')) {
        return codexRouteFailure(403, 'remote_model_not_allowed', 'This model is not available for this remote task.');
      }
      return codexCustomProviderRouteFailure(403, 'remote_model_not_allowed');
    }
    recordAlignment();
    if (model && explicitProviderId && isClaudeSubscriptionProviderId(explicitProviderId)) {
      return claudeSubscriptionCodexRefusalDecision();
    }
    const pendingRoute = sessionId && !subagentRoute
      ? resolvePendingSessionRouteDecision(sessionId, model || undefined)
      : null;
    if (pendingRoute) return pendingRoute;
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
            httpEffortForRoute(subagentRoute, sessionId),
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
      const perSession = resolveSessionRouteDecision(sessionId, 'codex', gatewayKey, model || undefined);
      if (perSession) return perSession instanceof Promise
        ? perSession.then(withSelectedCopilotHeaders)
        : withSelectedCopilotHeaders(perSession);
      if (authInjection === 'provider-oauth' && model) {
        const fallback = gatewayDefaultRouteDecision('codex', gatewayKey);
        if (fallback) return fallback;
        log.warn('provider-oauth session out-of-scope model but no gateway key; passthrough (预期 401)', { model });
      }
    }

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

    if (!sessionId && !model) {
      if (authInjection === 'oauth-bearer') return { upstreamOverride: CODEX_OAUTH_UPSTREAM };
      if (authInjection === 'provider-oauth') {
        return resolveProviderOAuthControlRouteDecision('codex', gatewayKey);
      }
      return decideCodexRoute({ model, authInjection, gatewayKey, requestKey: bearerKeyFromHeaders(ctx.headers), isReplacedGatewayKey: _isReplacedGatewayKey });
    }

    const decision = decideCodexRoute({ model, authInjection, gatewayKey, requestKey: bearerKeyFromHeaders(ctx.headers), isReplacedGatewayKey: _isReplacedGatewayKey });
    if (decision === null && authInjection === 'oauth-bearer' && model
      && gatewayProviderIdForRewrittenModel(model) !== null && !gatewayKey) {
      log.warn('codex routing → gateway but no api key configured; passthrough (可能 401)', { model });
    }
    return decision;
  };
}

const namespacedResponsesTransforms = new WeakSet<RequestTransform>();

function createTransformRequestChain(
  frozenAuthInjection?: CodexProxyAuthInjection,
  execAdapter = createCodexResponsesCompatibilityAdapter({ logger: log }),
  pricing: XaiRequestPricing = new Map(),
  guest = false,
  onPlaintextResponse?: (ctx: RequestTransformCtx) => void,
  frozenCustomProviderRoutes?: readonly CodexCustomProviderRoute[],
): { transforms: RequestTransform[]; frameTransforms: RequestTransform[] } {
  const execFunctionAdapterTransform: RequestTransform = (body, ctx) => {
    if (!isPlainObject(body)) return null;
    const { providerId, routing } = responsesCompatibilityRoute(
      body,
      ctx,
      frozenAuthInjection,
      frozenCustomProviderRoutes,
    );
    if ((routing?.wireProtocol ?? 'openai-responses') !== 'openai-responses'
      || routing?.supportsResponsesCustomTools !== false) return null;
    const gatewayEndpoint = providerId === 'xd' ? claudeUpstreamEndpoint().trim() : '';
    const upstreamBase = ctx.upstreamBase ?? (gatewayEndpoint
      ? buildCodexGatewayBaseUrl(gatewayEndpoint)
      : routing.upstream);
    const model = rewriteChatBridgeModel(String(body.model ?? ''), routing.modelIdRewrite?.stripPrefix);
    const endpoint = new URL(upstreamBase);
    const knownEndpoint = ['api.x.ai', 'cli-chat-proxy.grok.com', 'api.deepseek.com'].includes(endpoint.hostname)
      || VOLCENGINE_ARK_CHAT_HOST_RE.test(endpoint.hostname);
    const requestModel = String(body.model ?? '');
    const gatewayDialect = providerId === 'xd' && isXdGatewayUpstream(upstreamBase) &&
      (isXdGrokWireModel(requestModel) || /^(?:deepseek\/|bytedance-seed\/|doubao-seed-)/.test(requestModel));
    const lowerNamespaces = knownEndpoint || gatewayDialect;
    const adapted = execAdapter.adaptRequest(
      lowerNamespaces ? prepareCodexPlaintextCollaborationRequest(body) : body,
      ctx.reqId,
      { harness: 'codex', protocol: 'openai-responses', upstreamBase, model },
      lowerNamespaces,
      { customTools: 'functions' },
    );
    if (adapted && lowerNamespaces) onPlaintextResponse?.(ctx);
    return adapted;
  };
  const replayedToolsTransform: RequestTransform = (body, ctx) => {
    if (ctx.method !== 'POST' || !ctx.url.split('?', 1)[0]?.replace(/\/+$/, '').endsWith('/responses')
      || !isPlainObject(body) || !Array.isArray(body.tools) || !Array.isArray(body.input)
      || !body.input.some(item => isPlainObject(item) && item.type === 'additional_tools')) return null;
    const { routing } = responsesCompatibilityRoute(body, ctx, frozenAuthInjection, frozenCustomProviderRoutes);
    if ((routing?.wireProtocol ?? 'openai-responses') !== 'openai-responses') return null;
    const upstream = ctx.upstreamBase ?? routing?.upstream;
    if (!upstream || isChatGptUpstreamBase(upstream) || new URL(upstream).hostname === 'api.openai.com') return null;
    return deduplicateResponsesToolDeclarations(body, 'request');
  };
  const providerRequestTransform: RequestTransform = (body, ctx) => {
    if (!isPlainObject(body) || !ctx.upstreamBase) return null;
    const routing = responsesCompatibilityRouting(body, ctx, frozenAuthInjection);
    if ((routing?.wireProtocol ?? 'openai-responses') !== 'openai-responses') return null;
    const next = normalizeProviderRequest(body, { harness: 'codex', protocol: 'openai-responses', upstreamBase: ctx.upstreamBase, model: String(body.model ?? '') });
    return next === body ? null : next;
  };
  providerRequestTransform.errorMode = 'reject-request';
  execFunctionAdapterTransform.errorMode = 'reject-request';
  execFunctionAdapterTransform.onRequestSettled = (requestId) => {
    execAdapter.releaseResponse(requestId);
  };
  const byteDanceSeedResponsesCompatTransform = createByteDanceSeedResponsesCompatTransform();
  const byteDanceSeedFrameTransform = createByteDanceSeedResponsesCompatTransform({ preserveNativeTools: true });
  const crossProviderCompactionCompatTransform: RequestTransform = (body, ctx) => {
    if (isCodexCustomProviderNamespacePath(ctx.url)) {
      const customPath = parseCodexCustomProviderPath(ctx.url);
      const route = customPath.kind === 'route'
        ? customProviderRouteSnapshot(customPath.routeId, frozenCustomProviderRoutes)
        : undefined;
      if (route?.capabilities.websockets !== true || route.capabilities.imageGeneration === true) return null;
    }
    return createCrossProviderCompactionCompatTransform(frozenAuthInjection, frozenCustomProviderRoutes)(body, ctx);
  };
  const miniMaxResponsesCompatTransform = createMiniMaxResponsesCompatTransform(frozenCustomProviderRoutes);
  const strictGatewayHistoryCompatTransform = createStrictGatewayHistoryCompatTransform();
  const providerModelRewriteTransform = createProviderModelRewriteTransform(frozenAuthInjection);
  namespacedResponsesTransforms.add(providerRequestTransform);
  namespacedResponsesTransforms.add(execFunctionAdapterTransform);
  namespacedResponsesTransforms.add(byteDanceSeedResponsesCompatTransform);
  namespacedResponsesTransforms.add(miniMaxResponsesCompatTransform);
  namespacedResponsesTransforms.add(replayedToolsTransform);
  namespacedResponsesTransforms.add(strictGatewayHistoryCompatTransform);
  namespacedResponsesTransforms.add(crossProviderCompactionCompatTransform);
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
    createProviderAwareGuardianReviewerTransform(frozenAuthInjection),
    createForcedSubagentRequestTransform(),
    createCodexTransform(),
    createLockedSubagentExecGuardTransform(),
    createGatewayNativeWebSearchTransform(frozenAuthInjection),
    crossProviderCompactionCompatTransform,
    createActiveStripTransform({
      controller: xaiModelInputStripController,
      enabled: () => true,
      strip: sanitizeXaiModelInputFromBody,
    }),
    createActiveStripTransform({
      controller: responsesItemIdStripController,
      enabled: () => true,
      strip: stripNonCanonicalResponsesItemIdsFromBody,
    }),
    createActiveStripTransform({
      controller: responsesItemIdLengthStripController,
      enabled: () => true,
      strip: shortenOversizedResponsesItemIdsFromBody,
    }),
    createXdResponsesToolHistoryTransform(frozenAuthInjection),
    createDeepSeekV41ReplayTransform(frozenAuthInjection),
    execFunctionAdapterTransform,
    replayedToolsTransform,
    strictGatewayHistoryCompatTransform,
    createXaiModelInputSanitizeTransform(),
    sanitizeDeepSeekV4CustomTools,
    createXaiResponsesCompatTransform(pricing),
    createGatewayGrokResponsesCompatTransform(frozenAuthInjection),
    byteDanceSeedResponsesCompatTransform,
    miniMaxResponsesCompatTransform,
    providerModelRewriteTransform,
    providerRequestTransform,
    createArmedHttpRecoveryStripTransform(true),
    createActiveStripTransform({
      controller: responsesToolAudioStripController,
      enabled: () => true,
      strip: stripResponsesToolAudioFromBody,
      scopeByUpstream: true,
    }),
    createActiveStripTransform({
      controller: emptyResponsesAssistantStripController,
      enabled: () => true,
      strip: stripEmptyResponsesAssistantMessagesFromBody,
      scopeByUpstream: true,
    }),
    createActiveStripTransform({
      controller: responsesReasoningContentStripController,
      enabled: () => true,
      strip: stripResponsesReasoningContentFromBody,
    }),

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
  transforms.push(createObservedSubagentIdentityTransform());
  return {
    transforms,
    frameTransforms: [
      crossProviderCompactionCompatTransform,
      replayedToolsTransform,
      strictGatewayHistoryCompatTransform,
      byteDanceSeedFrameTransform,
      miniMaxResponsesCompatTransform,
    ],
  };
}

const codexThreadUpstreamOrigin = new Map<string, string>();
const CODEX_THREAD_UPSTREAM_MAX_ENTRIES = 256;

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
        if (!decision?.localHandler) {
          recordCodexThreadUpstreamForDiagnostics(
            selectedThreadIdFromHeaders(ctx.headers),
            decision?.upstreamOverride ?? defaultUpstream(),
          );
        }
      } catch {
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
  const guestAccount = guestProviderId ? getSessionSubscriptionAccount(guestSessionId) : undefined;
  const guestGuard = guestProviderId ? createCodexGuestRoutingGuard(guestProviderId, frozenAuthInjection, guestSessionId, frozenCustomProviderRoutes, guestAccount) : undefined;
  const route: RoutingTransform = guestGuard
    ? async (body, ctx) => {
      const guarded = await guestGuard(body, ctx);
      return guarded !== undefined ? guarded : modelRoute(body, ctx);
    }
    : modelRoute;
  const frozenReasoning = createCustomProviderReasoningTransform(frozenCustomProviderRoutes);
  const lateReplayRequests = new WeakSet<Readonly<Record<string, string>>>();
  const localCustomResponses = new WeakSet<Readonly<Record<string, string>>>();
  const settleResponsesAttempt = new Map<number, () => void>();
  type RequestIdentity = Parameters<NonNullable<CodexProxyHostPorts['withRuntimeModelRequestPolicy']>>[1];
  function requestIdentity(
    headers: Readonly<Record<string, string>>,
    sessionId: string,
    providerId: string | null | undefined,
    routedChild: boolean,
  ): RequestIdentity | undefined | Promise<RequestIdentity | undefined> {
    const kind = headerValue(headers, 'x-openai-subagent');
    if ((!kind && routedChild) || hasHostedSessionModelAccess(sessionId) || guestProviderRouteForSession(sessionId)) return;
    const threadId = selectedThreadIdFromHeaders(headers);
    const root = sessionToThread.get(sessionId);
    const child = !!kind || (root !== undefined && threadId !== root);
    const identity: RequestIdentity = {
      sessionId, agentKind: 'codex', providerId, independentTurnBudget: child,
      companionEligible: () => !child && sessionToThread.get(sessionId) === threadId
        && !hasHostedSessionModelAccess(sessionId) && !guestProviderRouteForSession(sessionId),
    };
    if (!child) return identity;
    if (!root || root === threadId || !ports.canCodexDescendantCallGhost) return;
    const verified: Array<{ instance: string; tool: string }> = [];
    const current = () => sessionToThread.get(sessionId) === root && threadToSession.get(threadId) === sessionId
      && ports.hasAttestedCodexDescendantMcpContext?.(threadId, root, sessionId) === true
      && verified.every(({ instance, tool }) =>
        ports.isCodexDescendantReadbackCurrent?.(threadId, root, sessionId, instance, tool) === true);
    if (!current()) return;
    identity.requestEligible = current;
    identity.isReadbackAvailable = async (instance, tool) => {
      if (!current() || !await ports.canCodexDescendantReadback?.(threadId, root, sessionId, instance, tool)) return false;
      verified.push({ instance, tool });
      return current();
    };
    return ports.canCodexDescendantCallGhost(threadId, root, sessionId)
      .then(available => available && current() ? identity : undefined, () => undefined);
  }
  const routeWithUsageEncoding: RoutingTransform = (body, ctx) => {
    const headersKey = ctx.headers;
    const stampDispatch = () => {
      requestDispatchedAt.set(headersKey, Date.now());
    };
    if (ctx.method === 'POST' && ctx.url.split('?', 1)[0]?.endsWith('/responses')) {
      const threadId = selectedThreadIdFromHeaders(ctx.headers);
      if (threadId && threadToSession.has(threadId)) {
        const settle = beginResponsesAttempt(threadId, ctx.headers);
        if (settle) settleResponsesAttempt.set(ctx.reqId, settle);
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
      if (decision?.localHandler) {
        const innerLocalHandler = decision.localHandler;
        decision = {
          ...decision,
          localHandler: (args) => {
            stampDispatch();
            return innerLocalHandler(args);
          },
        };
      }
      const withDispatchStamp = (finalDecision: RoutingDecision | null): RoutingDecision | null => {
        stampDispatch();
        if (!finalDecision || finalDecision.localHandler || !finalDecision.transformRequestBody) {
          return finalDecision;
        }
        const prevTransform = finalDecision.transformRequestBody;
        return {
          ...finalDecision,
          transformRequestBody: async (raw, transformCtx) => {
            const result = await prevTransform(raw, transformCtx);
            stampDispatch();
            return result;
          },
        };
      };
      const finishForward = (decision: RoutingDecision | null): RoutingDecision | null => {
        if (decision?.upstreamOverride && !decision.localHandler && !guestProviderId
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
        if (decision && rewrite && !decision.localHandler && isResponsesReplayPath(ctx.url)) {
          lateReplayRequests.add(ctx.headers);
          decision = { ...decision, transformRequestBody: async (raw, transformCtx) => {
            const rewritten = await rewrite(raw, transformCtx);
            let parsed: unknown;
            try { parsed = JSON.parse(rewritten.body.toString('utf8')); } catch { return rewritten; }
            const normalized = normalizeReplayCallIds(parsed, transformCtx);
            return normalized ? { ...rewritten, body: Buffer.from(JSON.stringify(normalized)) } : rewritten;
          } };
        }
        if (!decision?.localHandler && guestProviderId && (isOpenAiSubscriptionProviderId(guestProviderId) || guestAccount?.sharedProviderId === guestProviderId))
          return withDispatchStamp({ ...decision, headerOverride: { ...decision?.headerOverride, 'accept-encoding': 'identity' } });
        if (decision?.localHandler) plaintextCollaborationResponses.add(ctx.headers);
        if (decision?.localHandler || ctx.method !== 'POST' || !ctx.url.split('?', 1)[0]?.endsWith('/responses')) return withDispatchStamp(decision);
        if (!isXaiUpstream(decision?.upstreamOverride ?? '') && !(ports.diagnoseLocalResponsesLifecycle && localCustomResponses.has(ctx.headers))) return withDispatchStamp(decision);
        return withDispatchStamp({ ...decision, headerOverride: { ...decision?.headerOverride, 'accept-encoding': 'identity' } });
      };
      const policy = ports.withRuntimeModelRequestPolicy;
      if (!policy || !context.sessionId || guestProviderId) return finishForward(decision);
      const sessionId = context.sessionId;
      const identity = requestIdentity(ctx.headers, sessionId, customProviderId ?? context.providerId, !!context.subagentRoute);
      const apply = (target?: RequestIdentity) => {
        const adjusted = target ? policy(decision, {
          ...target,
          onRequestIdentity: identity => {
            const scope = modelRequestScope(sessionId, ctx.headers);
            if (scope) bindHttpModelRequest(ctx.headers, sessionId, identity, scope);
          },
        }, ctx) : decision;
        return adjusted instanceof Promise ? adjusted.then(finishForward) : finishForward(adjusted);
      };
      return identity instanceof Promise ? identity.then(apply) : apply(identity);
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
    onUsage: (record: (body: unknown) => void) => void,
  ): Promise<Buffer> => {
    if (ports.transformWebSocketModelRequest && !guestProviderId) {
      const sessionId = sessionIdFromHeaders(ctx.headers);
      if (sessionId) {
        const model = isPlainObject(parsed) && typeof parsed.model === 'string' ? parsed.model : '';
        const route = providerContextForRequest(ctx.headers, model);
        const identity = await requestIdentity(ctx.headers, sessionId, route.providerId, !!route.subagentRoute);
        if (identity) {
          const next = await ports.transformWebSocketModelRequest(
            request,
            parsed,
            {
              ...identity,
              onRequestIdentity: requestIdentity => {
                const scope = modelRequestScope(sessionId, ctx.headers, parsed);
                if (!scope) return;
                const record = captureModelResponse(sessionId, requestIdentity, scope);
                if (record) onUsage(record);
              },
            },
            signal,
          );
          if (next !== request) {
            request = next;
            try { parsed = JSON.parse(request.toString('utf8')); } catch { }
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
    if (!fullReplay || request.length <= CODEX_WEBSOCKET_MESSAGE_LIMIT_BYTES) return request;
    const recover = attachmentRecovery({ reqId: 0, method: 'POST', url: ctx.url, headers: ctx.headers });
    let recovered: Buffer | null = null;
    try {
      recovered = recover
        ? await recoverOversizedMessage(request, CODEX_WEBSOCKET_MESSAGE_TARGET_BYTES, body => recover(body, CODEX_WEBSOCKET_MESSAGE_TARGET_BYTES), signal)
        : null;
    } catch {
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
  const bindWebSocketSignal = (headers: Readonly<Record<string, string>>, signals: AbortSignal[]) => {
    const signal = AbortSignal.any(signals);
    const threadId = stableWsThreadId(headers);
    if (threadId) {
      const forget = () => proxyHandle?.forgetWebSocketStateForThread?.(threadId);
      if (signal.aborted) forget();
      else signal.addEventListener('abort', forget, { once: true });
    }
    return signal;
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
  const nativeCollabSession = (headers: Readonly<Record<string, string>>): string | undefined => {
    const child = headerValue(headers, 'thread-id');
    const sessionId = threadToSession.get(child);
    if (!sessionId || guestProviderId || httpRecoveryReasonByThread.has(child)) return;
    const root = sessionToThread.get(sessionId);
    const parent = headerValue(headers, 'x-codex-parent-thread-id') || root;
    if (!root || !parent || child === parent || child === root || threadToSession.get(parent) !== sessionId) return;
    if ((frozenAuthInjection ?? getCodexProxyAuthInjection()) !== 'oauth-bearer'
      || !isOpenAiSubscriptionProviderId(getSessionProvider(sessionId)) || readPoolSessionExecution(sessionId)
      || guestProviderRouteForSession(sessionId) || hasHostedSessionModelAccess(sessionId)
      || hostedWebSocketSessionIds.has(sessionId) || wasHostedSessionModelAccessRevoked(sessionId)
      || wsAccessFallbackBySession.has(sessionId)) return;
    if (subagentRouteByThread.has(child) || smartSubagentRoutesByThread.has(child)
      || subagentRouteByThread.has(parent) || smartSubagentRoutesByThread.has(parent)
      || subagentRouteByParentThread.has(root) || smartSubagentRoutesByParentThread.has(root)) return;
    try {
      if (getSessionSubscriptionAccount(sessionId)?.sharedProviderId) return;
    } catch {
      return;
    }
    return sessionId;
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
    | { kind: 'collab'; attached: () => boolean; current: (model: string) => boolean }
    | {
        kind: 'custom-provider';
        route: CodexCustomProviderRoute;
        routing: RoutingDescriptor;
        isCurrent: () => boolean;
      }
    | { kind: 'guest'; binding: NonNullable<ReturnType<typeof captureGuestProviderRoute>> }
    | {
        kind: 'hosted';
        sessionId: string;
        providerId: string;
        access: NonNullable<ReturnType<typeof captureHostedSessionModelAccess>>;
        account: ReturnType<typeof getSessionSubscriptionAccount>;
      };
  const { transforms: requestTransforms, frameTransforms: customProviderFrameTransforms } = createTransformRequestChain(
    frozenAuthInjection, execAdapter, pricing, guestProviderId !== undefined,
    ctx => { plaintextCollaborationResponses.add(ctx.headers); }, frozenCustomProviderRoutes);
  const buildWebSocketTransforms = (
    ctx: Pick<RequestTransformCtx, 'url' | 'headers' | 'upstreamBase'>,
    bound?: BoundWebSocketAccess,
  ) => {
    const wsThreadId = selectedThreadIdFromHeaders(ctx.headers);
    const links = new WebSocketModelUsage();
    let toolAudioModel: string | undefined;
    const pendingGuestUsageRecorders: Array<{ responseId?: string; record: (value: unknown) => void }> = [];
    return codexTextOnlyWebSocketTransforms(
      () => isCodexTextOnly(wsThreadId),
      true,
      async (message, signal) => {
        const body: unknown = JSON.parse(message.toString('utf8'));
        let authorizedGuestModel: string | null = null;
        let fallbackSessionId: string | null = guestSessionId ?? null;
        let revalidateAfterFit: (() => boolean | Promise<boolean>) | undefined;
        if (bound?.kind === 'collab') {
          const model = isPlainObject(body) && typeof body.model === 'string' ? body.model.trim() : '';
          if ((!model && !(isPlainObject(body) && isWebSocketCancelFrame(body)))
            || gatewayProviderIdForRewrittenModel(model) || !bound.current(model)) {
            forgetProvenWsThread(ctx.headers);
            throw new Error('CODEX_WEBSOCKET_COLLAB_ROUTE_CHANGED');
          }
          revalidateAfterFit = () => bound.current(model);
        } else if (bound?.kind === 'custom-provider') {
          fallbackSessionId = sessionIdFromHeaders(ctx.headers) ?? null;
          const requestedModel = isPlainObject(body) && typeof body.model === 'string' ? body.model.trim() : '';
          const subagentRoute = subagentRouteFromHeaders(ctx.headers)
            ?? (isPlainObject(body) && !isWebSocketCancelFrame(body)
              ? smartSubagentRouteFromHeaders(ctx.headers, requestedModel)
              : undefined);
          const effectiveModel = subagentRoute?.catalogModel ?? requestedModel;
          if (
            !isPlainObject(body)
            || !bound.isCurrent()
            || (subagentRoute && subagentRoute.providerId !== bound.route.providerId)
          ) {
            markWebSocketAccessFallback(ctx.headers, false, fallbackSessionId ?? undefined);
            throw new Error('CODEX_WEBSOCKET_CUSTOM_PROVIDER_ACCESS_DENIED');
          }
          if (!isWebSocketCancelFrame(body)) {
            if (!effectiveModel || !bound.route.responseModels.includes(effectiveModel)) {
              markWebSocketAccessFallback(ctx.headers, false, fallbackSessionId ?? undefined);
              throw new Error('CODEX_WEBSOCKET_CUSTOM_PROVIDER_MODEL_DENIED');
            }
          }
          revalidateAfterFit = () => bound.isCurrent()
            && subagentRouteFromHeaders(ctx.headers) === subagentRoute;
        } else if (guestProviderId) {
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
        responsesAttemptsByThread.delete(wsThreadId);
        downshiftByThread.delete(wsThreadId);
        capacityRequestByThread.delete(wsThreadId);
        upstreamCapacityByThread.delete(wsThreadId);
        const context = providerContextForRequest(ctx.headers, isPlainObject(body) && typeof body.model === 'string' ? body.model : '', ctx.url);
        const fastSessionId = context.sessionId ?? guestSessionId;
        const fastProviderId = bound?.kind === 'custom-provider'
          ? bound.route.providerId
          : context.providerId ?? guestProviderId ?? 'openai';
        const wsChannel = ctx.upstreamBase && isPlainObject(body) && !isWebSocketCancelFrame(body)
          ? recordObservedCollabChannel(ctx.headers, body, fastProviderId, ctx.upstreamBase,
              resolveWireModelForCollabChannel(fastProviderId, context.catalogModel))
          : null;
        const crossChannelStripped = wsChannel
          ? stripCrossChannelAgentMessageEncryptedParts(body, wsChannel.channels, wsChannel.channelKey)
          : null;
        if (crossChannelStripped && wsChannel && ctx.upstreamBase) {
          log.info('stripped cross-channel Codex agent_message encrypted content', {
            model: context.catalogModel,
            upstreamOrigin: sanitizeUpstreamOriginForLog(ctx.upstreamBase),
            threadId: wsChannel.threadId,
            transport: 'websocket',
            strippedAgentMessageEncryptedParts: crossChannelStripped.strippedAgentMessageEncryptedParts,
            droppedAgentMessages: crossChannelStripped.droppedAgentMessages,
          });
        }
        const collabCleanBody = crossChannelStripped?.body ?? body;
        const restricted = restrictSubscriptionRequest(collabCleanBody, fastSessionId, fastProviderId);
        const baseAfterRestricted = restricted ?? (crossChannelStripped ? collabCleanBody : null);
        const sanitizedReasoning = stripUnverifiableWebSocketReasoning(baseAfterRestricted ?? body) ?? baseAfterRestricted;
        const replay = shortenCodexCallIds(sanitizedReasoning ?? body) ?? sanitizedReasoning;
        let next: unknown = compactOversizedCodexExec(replay ?? body) ?? replay ?? body;
        if (bound?.kind === 'custom-provider' && isPlainObject(next)) {
          const routeCtx = { reqId: 0, method: 'POST', url: ctx.url, headers: ctx.headers,
            upstreamBase: bound.routing.upstream } as RequestTransformCtx;
          const cancelFrame = isWebSocketCancelFrame(next);
          const subagentNext = cancelFrame
            ? next
            : createForcedSubagentRequestTransform()(next, routeCtx) ?? next;
          let frameBody: unknown = subagentNext;
          if (!cancelFrame) {
            for (const transform of customProviderFrameTransforms) {
              if (!isPlainObject(frameBody)) break;
              const transformed = transform(frameBody, routeCtx);
              if (isPlainObject(transformed)) frameBody = transformed;
            }
          }
          const providerNormalized = cancelFrame || !isPlainObject(frameBody)
            ? frameBody
            : normalizeProviderRequest(frameBody, {
                harness: 'codex', protocol: 'openai-responses',
                upstreamBase: bound.routing.upstream,
                model: String(frameBody.model ?? ''),
              }, { omitStatelessResponsesContinuation: true });
          const reconciled = isPlainObject(providerNormalized)
            ? createCustomProviderReasoningTransform([bound.route])(providerNormalized, routeCtx) ?? providerNormalized
            : providerNormalized;
          next = isPlainObject(reconciled)
            ? normalizeResponsesToolItemIds(reconciled) ?? reconciled
            : reconciled;
        }
        const request = next === body ? message : Buffer.from(JSON.stringify(next));
        const fullReplay = isFullCodexWebSocketReplay(body);
        let recordUsage: ((body: unknown) => void) | undefined;
        let fitted = await fitWebSocketRequest(request, next ?? body, fullReplay, ctx, signal, record => { recordUsage = record; });
        if (revalidateAfterFit && !await revalidateAfterFit()) {
          markWebSocketAccessFallback(ctx.headers, Boolean(guestProviderId), fallbackSessionId);
          throw new Error('CODEX_WEBSOCKET_ACCESS_REVOKED');
        }
        if (restricted === null && restrictSubscriptionRequest(body, fastSessionId, fastProviderId) !== null) {
          const fittedParsed: unknown = JSON.parse(fitted.toString('utf8'));
          const lateRestricted = restrictSubscriptionRequest(fittedParsed, fastSessionId, fastProviderId);
          if (lateRestricted !== null) fitted = Buffer.from(JSON.stringify(lateRestricted));
        }
        const observedBody =
          bound?.kind === 'custom-provider' && isPlainObject(next) && !isWebSocketCancelFrame(next)
            ? next
            : bound?.kind === 'collab' && isPlainObject(body)
              ? body
              : undefined;
        if (observedBody && typeof observedBody.model === 'string') {
          recordObservedSubagentIdentity(ctx.headers, observedBody.model, observedReasoningEffort(observedBody));
        }
        if (authorizedGuestModel && guestSessionId) {
          const recorder = captureGuestRequestUsage(guestSessionId, authorizedGuestModel);
          if (recorder) {
            if (pendingGuestUsageRecorders.length >= 32) pendingGuestUsageRecorders.shift();
            pendingGuestUsageRecorders.push({ record: recorder });
          }
        }
        if (isPlainObject(body) && body.type === 'response.create') {
          links.begin(recordUsage);
          rejectedWebSocketToolAudio.clear(wsThreadId);
          const sent = fitted === request ? next ?? body : parseJsonObject(fitted.toString('utf8'));
          toolAudioModel = isPlainObject(sent) && typeof sent.model === 'string' && hasResponsesToolAudio(sent)
            ? sent.model : undefined;
        }
        return fitted;
      },
      (message) => {
        if (bound?.kind === 'collab' && !bound.attached()) return;
        observeInboundWebSocketFailure(wsThreadId, message, bound?.kind === 'collab', toolAudioModel, ctx.upstreamBase);
        observeInboundWebSocketUsage(ctx.headers, wsThreadId, message, links);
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
            const unstartedIdx = pendingGuestUsageRecorders.findIndex((entry) => !entry.responseId);
            if (unstartedIdx >= 0) pendingGuestUsageRecorders.splice(unstartedIdx, 1);
          }
        }
      },
    );
  };
  const observeGuestUsage: ResponseObserver = ctx => {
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
  };
  const requestDispatchedAt = new WeakMap<object, number>();
  const observeUsagePricing: ResponseObserver = ctx => {
    if (ctx.status < 200 || ctx.status >= 300) return null;
    let record = pricing.get(ctx.reqId);
    if (!record && ctx.method === 'POST') {
      const reqPath = ctx.url.split('?', 1)[0]?.replace(/\/+$/, '') ?? '';
      if (
        (reqPath.endsWith('/responses') || reqPath.endsWith('/chat/completions')) &&
        !guardianParentThreadIdFromHeaders(ctx.requestHeaders)
      ) {
        const sessionId = sessionIdFromHeaders(ctx.requestHeaders);
        if (sessionId) {
          record = captureUsagePricing(
            sessionId,
            undefined,
            selectedThreadIdFromObserver(ctx) || undefined,
            requestDispatchedAt.get(ctx.requestHeaders),
          );
        }
      }
    }
    const link = takeHttpModelRequest(ctx.requestHeaders);
    return record || link
      ? createUsagePricingObserver(
          ctx.responseHeaders['content-type'] ?? '',
          value => { record?.(value); link?.(value); },
          ctx.responseHeaders['content-encoding'] ?? '',
        )
      : null;
  };
  const handle = await createAnthropicCompatProxy({
    upstream: () => buildCodexGatewayBaseUrl(),
    ...(ports.authorizeInbound ? { authorizeInbound: ports.authorizeInbound } : {}),
    transformRequest: requestTransforms.map(
      (transform): RequestTransform => {
        const scoped: RequestTransform = (body, ctx) => {
          if (crossProviderRequests.has(ctx.headers)) {
            return transform(body, { ...ctx, url: '/responses' });
          }
          if (isCodexCustomProviderNamespacePath(ctx.url)) {
            if (transform === normalizeResponsesToolItemIds) return transform(body, ctx);
            if (namespacedResponsesTransforms.has(transform) && isNamespacedCustomResponsesPath(ctx.url)) {
              return transform(body, ctx);
            }
            return null;
          }
          return transform(body, ctx);
        };
        scoped.errorMode = transform.errorMode;
        scoped.onRequestSettled = transform.onRequestSettled;
        return scoped;
      },
    ).concat(Object.assign((body: unknown, ctx: RequestTransformCtx) => {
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
    }, { errorMode: 'reject-request' as const, onRequestSettled(reqId: number) {
      settleResponsesAttempt.get(reqId)?.();
      settleResponsesAttempt.delete(reqId);
    } }), (body, ctx) => lateReplayRequests.has(ctx.headers) ? null : normalizeReplayCallIds(body, ctx)),
    routeOpaqueRequestBody: (ctx) => isCodexCustomProviderNamespacePath(ctx.url),
    bypassRequestTransforms: (_body, ctx) => {
      const path = parseCodexCustomProviderPath(ctx.url);
      return path.kind !== 'not-custom-provider-route'
        && !(path.kind === 'route' && path.pathKind === 'responses');
    },
    requestGuard: ctx => {
      const textOnly = codexTextOnlyRequestGuard(isCodexTextOnly(selectedThreadIdFromHeaders(ctx.headers)), ctx, isChatGptUpstreamBase);
      if (ctx.method !== 'POST' || !/\/responses\/?(?:\?.*)?$/.test(ctx.url)) return textOnly;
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
    webSocketTransforms: ctx => buildWebSocketTransforms(ctx),
    prepareWebSocketRequest: async (ctx) => {
      const authInjection = frozenAuthInjection ?? getCodexProxyAuthInjection();
      const baseHeaders = { ...ctx.headers };
      const rejectPrepared = () => {
        forgetProvenWsThread(ctx.headers);
        return { headers: baseHeaders, signal: AbortSignal.abort(), authorize: () => false };
      };
      const customTarget = resolveCustomProviderWebSocketTarget(ctx.url ?? '', frozenCustomProviderRoutes);
      if (customTarget !== undefined) {
        if (!alive || !customTarget) return rejectPrepared();
        const sessionId = sessionIdFromHeaders(ctx.headers);
        if (guestProviderId || (sessionId && (
          guestProviderRouteForSession(sessionId)
          || hasHostedSessionModelAccess(sessionId)
          || hostedWebSocketSessionIds.has(sessionId)
          || wasHostedSessionModelAccessRevoked(sessionId)
          || wsAccessFallbackBySession.has(sessionId)
        ))) return rejectPrepared();
        const resolved = await resolveFrozenProviderRouteDecision(
          customTarget.route.providerId,
          customTarget.routing,
          customTarget.route.credentialRevision,
          'codex',
          _readGatewayKey(),
        );
        if (!alive || !resolved?.decision || resolved.routing.disabled || resolved.decision.localHandler) {
          return rejectPrepared();
        }
        const decision = withCopilotWebSocketHeaders(
          resolved.decision,
          resolved.routing,
          customTarget.upstreamPath,
          baseHeaders,
        ) ?? resolved.decision;
        const headers = applyCustomProviderWebSocketHeaders(baseHeaders, decision);
        const signals: AbortSignal[] = [proxyAliveAbort.signal];
        if (sessionId) signals.push(getSessionProviderSignal(sessionId));
        const signal = bindWebSocketSignal(ctx.headers, signals);
        const routeProviderId = customTarget.route.providerId;
        const routeRevision = customTarget.route.credentialRevision;
        const isCurrent = (): boolean => {
          if (!alive || signal.aborted) return false;
          if (isProviderRouteMutationInProgress(routeProviderId)) return false;
          if (getProviderRouteCredentialRevision(routeProviderId) !== routeRevision) return false;
          if (decision.dispatchGenerationValid?.() === false) return false;
          const provider = getActiveCatalog().providers.find((candidate) => candidate.id === routeProviderId);
          return provider?.routing.codex?.supportsWebSockets === true;
        };
        return {
          headers,
          upstreamUrl: decision.upstreamOverride ?? customTarget.routing.upstream,
          upstreamPath: customTarget.upstreamPath,
          signal,
          authorize: isCurrent,
          transforms: () => buildWebSocketTransforms(ctx, {
            kind: 'custom-provider',
            route: customTarget.route,
            routing: customTarget.routing,
            isCurrent,
          }),
        };
      }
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
        const signal = bindWebSocketSignal(ctx.headers, signals);
        return {
          headers: baseHeaders,
          signal,
          authorize: () => alive && captured.isCurrent() && canUseGuestWebSocket(ctx.headers),
          transforms: () => buildWebSocketTransforms(ctx, { kind: 'guest', binding: captured }),
        };
      }
      if (isCollabSpawnRequest(ctx.headers)) {
        const sessionId = nativeCollabSession(ctx.headers);
        if (!sessionId) return rejectPrepared();
        const accountSignal = getSessionSubscriptionAccountSignal(sessionId);
        const signals = [proxyAliveAbort.signal, getSessionProviderSignal(sessionId)];
        if (accountSignal) signals.push(accountSignal);
        const signal = bindWebSocketSignal(ctx.headers, signals);
        const child = headerValue(ctx.headers, 'thread-id');
        const attached = () => alive && !signal.aborted && threadToSession.get(child) === sessionId
          && getSessionSubscriptionAccountSignal(sessionId) === accountSignal;
        const current = (model: string) => attached() && nativeCollabSession(ctx.headers) === sessionId
          && !resolvePendingSessionRouteDecision(sessionId, model);
        return {
          headers: baseHeaders, signal, authorize: attached,
          transforms: () => buildWebSocketTransforms(ctx, { kind: 'collab', attached, current }),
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
        const signal = bindWebSocketSignal(ctx.headers, signals);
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
          return !hostedWebSocketSessionIds.has(liveSessionId)
            && !hasHostedSessionModelAccess(liveSessionId)
            && !wasHostedSessionModelAccessRevoked(liveSessionId)
            && !guestProviderRouteForSession(liveSessionId);
        },
      };
    },
    rewriteErrorResponse: guestProviderId ? undefined
      : ctx => rewriteCodexErrorResponse(ctx, localCustomResponses.has(ctx.requestHeaders)),
    transformResponse: (ctx) => {
      const response = {
        contentType: ctx.responseHeaders['content-type'] ?? '',
        contentEncoding: ctx.responseHeaders['content-encoding'] ?? '',
      };
      return chainResponseTransforms(
        createResponsesNullArrayRepairTransform({
          ...response,
          diagnoseOrphanText: ports.diagnoseLocalResponsesLifecycle && ctx.status === 200 && localCustomResponses.has(ctx.requestHeaders),
        }),
        execAdapter.createResponseTransform(ctx.reqId, response),
      );
    },
    routingTransform: withCodexUpstreamRecording(
      routeWithUsageEncoding,
      () => buildCodexGatewayBaseUrl(),
    ),
    revalidateBeforeDispatch: (_decision, ctx) => {
      if (ctx) requestDispatchedAt.set(ctx.headers, Date.now());
      return null;
    },
    responseObserver: composeResponseObservers(
      ctx => {
        const downshift = downshiftByRequestHeaders.get(ctx.requestHeaders);
        if (downshift) downshift.transport = isDownshiftDenialStatus(ctx.status) ? 'http' : undefined;
        if (ctx.status === 401
          && ctx.upstreamBase.replace(/\/+$/, '') === buildCodexGatewayBaseUrl().replace(/\/+$/, '')) {
          reportCindyGatewayKeyRejected(bearerKeyFromHeaders(ctx.outboundHeaders ?? ctx.requestHeaders));
        }
        return null;
      },
      observeGuestUsage,
      observeUsagePricing,
      createResponsesCallIdLimitObserver((threadId, model, upstreamBase) =>
        responsesCallIdLengthStripController.markActive(threadId, model, upstreamBase)),
      createCodexResponseErrorObserver(),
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
    localResponseObserver: composeResponseObservers(observeGuestUsage, observeUsagePricing),
    maxRequestBodyBytes: CODEX_PROXY_MAX_REQUEST_BODY_BYTES,
    attestLocalRequestBodyLimit: ({ method, url, headers }, limit) => {
      if (guestProviderId || method !== 'POST' || !url.split('?', 1)[0]?.endsWith('/responses')
        || headerValue(headers, 'x-openai-subagent')) return;
      const threadId = selectedThreadIdFromHeaders(headers);
      if (!codexRequestTurn(threadId, headers)) return;
      const settle = responsesAttemptByHeaders.has(headers) ? undefined : beginResponsesAttempt(threadId, headers);
      const attempt = responsesAttemptByHeaders.get(headers);
      settle?.();
      if (!attempt?.turnId || attempt.ambiguous || attempt.precededBySameTurn) return;
      const receipt = `cindy-body-limit-${randomUUID()}`;
      attempt.bodyLimit = { receipt, limit };
      return receipt;
    },
    oversizedRequestRecovery: attachmentRecovery,
    requestSizeController,
    debugDumpRequestBody: process.env.XDT_PROXY_DUMP_REQUEST_BODY === '1',
    recoveryRules: [...CODEX_BODY_RECOVERY_RULES, emptyResponsesAssistantOpaque500RecoveryRule, createCodexWebSearchDialectRecoveryRule()],
    logger: log,
    resolveOutboundProxy: resolveDesktopOutboundProxy,
    retryProvenWebSocketUpgrades: true,
    resolveWebSocketUpstream: ({ url, headers }) => {
      const requestUrl = url ?? '';
      const customTarget = resolveCustomProviderWebSocketTarget(requestUrl, frozenCustomProviderRoutes);
      if (customTarget !== undefined) {
        if (!customTarget) return null;
        const threadId = selectedThreadIdFromHeaders(headers);
        const recoveryReason = httpRecoveryReasonByThread.get(threadId);
        if (recoveryReason) {
          log.info('codex websocket declined for HTTP body recovery', {
            threadId,
            reason: recoveryReason,
          });
          return null;
        }
        const sessionId = sessionIdFromHeaders(headers);
        if (guestProviderId || (sessionId && (
          guestProviderRouteForSession(sessionId)
          || hasHostedSessionModelAccess(sessionId)
          || hostedWebSocketSessionIds.has(sessionId)
          || wasHostedSessionModelAccessRevoked(sessionId)
          || wsAccessFallbackBySession.has(sessionId)
        ))) return null;
        return customTarget.routing.upstream;
      }
      if ((frozenAuthInjection ?? getCodexProxyAuthInjection()) !== 'oauth-bearer') return null;
      if (requestUrl && isCodexCustomProviderNamespacePath(requestUrl)) return null;
      const threadId = selectedThreadIdFromHeaders(headers);
      const recoveryReason = httpRecoveryReasonByThread.get(threadId);
      if (recoveryReason) {
        log.info('codex websocket declined for HTTP body recovery', {
          threadId,
          reason: recoveryReason,
        });
        return null;
      }
      if (isCollabSpawnRequest(headers)) {
        if (guestProviderId) return null;
        const parent = headerValue(headers, 'x-codex-parent-thread-id');
        if (parent && !registerChildThread(parent, headerValue(headers, 'thread-id'))) return null;
        return nativeCollabSession(headers) ? CODEX_OAUTH_UPSTREAM : null;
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

  if (previousSessionId === sessionId && registry.get(childThreadId) !== undefined) {
    if (!childThreadToParentThread.has(childThreadId)) {
      childThreadToParentThread.set(childThreadId, parentThreadId);
    }
    return true;
  }

  const threads = sessionToThreads.get(sessionId) ?? new Set<string>();
  threads.add(childThreadId);
  sessionToThreads.set(sessionId, threads);
  threadToSession.set(childThreadId, sessionId);
  childThreadToParentThread.set(childThreadId, parentThreadId);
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

function clearCodexThreadState(threadId: string): void {
  codexThreadUpstreamOrigin.delete(threadId);
  encryptedStripController.clear(threadId);
  imageGenerationStripController.clear(threadId);
  xaiModelInputStripController.clear(threadId);
  responsesItemIdStripController.clear(threadId);
  responsesItemIdLengthStripController.clear(threadId);
  responsesReasoningContentStripController.clear(threadId);
  responsesToolCallHistoryStripController.clear(threadId);
  responsesToolAudioStripController.clear(threadId);
  rejectedWebSocketToolAudio.clear(threadId);
  emptyResponsesAssistantStripController.clear(threadId);
  responsesCallIdLengthStripController.clear(threadId);
}

function clearSessionThreads(sessionId: string): string[] {
  const threadIds = Array.from(sessionToThreads.get(sessionId) ?? []);
  sessionToThreads.delete(sessionId);
  sessionToThread.delete(sessionId);
  reviewerModelBySession.delete(sessionId);
  collabChannelsBySession.delete(sessionId);
  hostedWebSocketSessionIds.delete(sessionId);
  wsAccessFallbackBySession.delete(sessionId);
  for (const threadId of threadIds) {
    if (threadToSession.get(threadId) === sessionId) {
      for (const handle of activeCodexProxyHandles()) {
        handle.forgetWebSocketStateForThread?.(threadId);
      }
      threadToSession.delete(threadId);
      childThreadToParentThread.delete(threadId);
      observedCatalogModelByThread.delete(threadId);
      parentAlignedModelByThread.delete(threadId);
      activeResponsesByThread.delete(threadId);
      responsesAttemptsByThread.delete(threadId);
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
      clearCodexThreadState(threadId);
    }
  }
  return threadIds;
} function unregister(sessionId: string): void {
  upstreamCapacityListenersBySession.delete(sessionId);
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
  desktopAnthropicImageCodec.clear();
  dumpSeq = 0;
  for (const threadId of threadToSession.keys()) {
    registry.delete(threadId);
    clearCodexThreadState(threadId);
  }
  sessionToThread.clear();
  sessionToThreads.clear();
  threadToSession.clear();
  childThreadToParentThread.clear();
  observedCatalogModelByThread.clear();
  parentAlignedModelByThread.clear();
  collabChannelsBySession.clear();
  activeResponsesByThread.clear();
  responsesAttemptsByThread.clear();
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
  rejectedWebSocketToolAudio = createThreadStripController();
  responsesCallIdLengthStripController = createThreadStripController();
  emptyResponsesAssistantStripController = createThreadStripController();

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
return { setCodexAppliedCustomProviderRoutes, getCodexBudgetResponse, getCodexLocalRequestBodyLimit, hasCodexUpstreamServerError, getRejectedCodexDownshiftModel, getObservedCodexUpstreamCapacity, subscribeCodexUpstreamCapacity, armCodexHttpRecovery, setCodexProxyAuthInjection, clearCodexProxyAuthInjection, getCodexProxyAuthInjectionState, getCodexProxyAuthInjection, setCodexSubagentOAuthReader, setCodexProxyGatewayKeyReader, getObservedCodexSubagentIdentity, chatBridgeSystemMessagePolicyForRoute, chatBridgeCapabilitiesForRoute, resolveXaiCodexCatalogModel, createCrossProviderCompactionCompatTransform, decideCodexRoute, createCodexGuestRoutingGuard, createModelRoutingTransform, getCodexThreadUpstreamOrigin, resetCodexThreadUpstreamForTest, withCodexUpstreamRecording, ensureCodexProxyReady, ensureCodexControlPlaneProxyReady, isCodexControlPlaneProxyHandleReady, getCodexControlPlaneProxyEndpoint, ensureCodexCustomContextProxyReady, isCodexCustomContextProxyHandleReady, getCodexCustomContextProxyEndpoint, releaseCodexCustomContextProxy, getCodexProxyEndpoint, registerComposed, registerReviewerRouteContext, registerChildThread, unregister, isCodexProxyHandleReady, disposeCodexProxy };
}
