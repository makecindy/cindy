import { resolveByokRequestDelta } from './byokRequestDeltaCore.js';
import { randomUUID } from 'node:crypto';
import { createInlineImagePreprocessor } from './inlineImagePreprocessor.js';
import { bindHttpModelRequest, observeClaudeModelResponse } from './model-request-usage.js';
import { captureClaudeRequestStartedAt, createUsagePricingObserver } from './model-usage-pricing.js';

import { getSessionSubscriptionAccount } from '../subscription-accounts/session.js';
import {
  createAnthropicCompatProxy,
  clearManagedRequestDeltas,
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
  createNativeMcpHistoryRecoveryRule,
  createXaiModelInputRecoveryRule,
  createXaiModelInputSanitizeTransform,
  createAnthropicEffortCompatibilityRule,
  createAnthropicThinkingTypeCompatibilityRule,
  dedupeDuplicateToolUseIds,
  repairToolExchangeAdjacency,
  sanitizeXaiModelInputFromBody,
  stripEmptyAssistantMessagesFromBody,
  stripEmptyTextFromBody,
  stripEmptyThinkingFromBody,
  stripEncryptedContentFromBody,
  stripNonAnthropicFields,
  stripToolUseProviderSpecificFields,
  stripUnparsedToolInput,
  type ProxyHandle,
  type RequestTransformCtx,
  type ResponseObserver,
  type RoutingDecision,
  type RoutingTransform,
} from '@cindy/anthropic-compat-proxy';

import { onAppSessionInvalidated } from '../appSessionState.js';
import { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY, anthropicCatalogModelIds, isAnthropicWireModel } from './claude-gateway-config.js';
import { getActiveCatalog } from './active-catalog.js';
import { BUNDLED_CATALOG, providerModelRecord, modelWithInterface, type Provider, type ProviderModelRecord } from '@cindy/model-providers';
import { invocationModelRecord, requiresNativeProviderAuth } from './pi-provider-transport.js';
import { createClaudeProviderBridge } from './claude-provider-bridge.js';
import { withCopilotModelForwardHeaders } from './copilot-account-url.js';
import { copilotAutoDecision } from './copilot-auto.js';
import {
  OWNER_BOUNDARY_PENDING_ERROR,
  OwnerBoundaryPendingError,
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
  getProviderRouteCredentialRevision,
  inferProviderIdForModel,
  isProviderRouteMutationInProgress,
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
  claudeSubagentUsageBridge,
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
  withRuntimeModelRequestPolicy?: ReturnType<typeof import('../maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>['withScopedRuntimeModelRequestPolicy'];
  resolveDesktopOutboundProxy: typeof import('./outbound-proxy-resolver.js').resolveDesktopOutboundProxy;
  claudeUpstreamEndpoint: typeof import('./runtime-configs.js').claudeUpstreamEndpoint;
  readSilentEncryptedRetrySettings: typeof import('./silent-encrypted-retry-store.js').readSilentEncryptedRetrySettings;
  authorizeInbound?: import('@cindy/anthropic-compat-proxy').ProxyOptions['authorizeInbound'];
}

function omitProviderModelReasoning(row: ProviderModelRecord): ProviderModelRecord {
  if (row.reasoning && row.execution.pi.compat?.requiresReasoningContentOnAssistantMessages === true) {
    return {
      ...row,
      efforts: [],
      defaultEffort: null,
      execution: {
        pi: {
          ...row.execution.pi,
          thinkingLevelMap: { ...row.execution.pi.thinkingLevelMap, off: null },
          compat: { ...row.execution.pi.compat, thinkingFormat: 'openai', supportsReasoningEffort: false },
        },
      },
    };
  }
  return { ...row, reasoning: false, efforts: [], defaultEffort: null };
}

const CLOSED_CLAUDE_REQUEST_SESSION_RETENTION_MS = 10 * 60_000;

export function createAnthropicCompatProxyHost(ports: AnthropicCompatProxyHostPorts) {
const imagePreprocessor = createInlineImagePreprocessor();
const { createAttachmentRecovery, createRequestSizeController, outboundFetch, isOpenAiSubscriptionProviderId, createPiWebSocketRequestPreparer, resolvePiWebSocketUpstream, piWebSocketTransforms, isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId, getPiNativeSubscriptionHandler, getResponsesBridgeHandler, subscriptionRequestAllowsFast, withSubscriptionFastRequestPolicy, resolveDesktopOutboundProxy, claudeUpstreamEndpoint, readSilentEncryptedRetrySettings } = ports;

function piModelForward(
  route: RoutingDecision | null,
  routing: Parameters<typeof withCopilotModelForwardHeaders>[1],
  ctx: RequestTransformCtx,
  model: string,
): RoutingDecision | null {
  if (route && !route.localHandler && model === 'auto' && routing?.catalogPresetId === 'github-copilot' &&
    routing.authStrategy === 'oauth-token' && !routing.requestPath && ctx.method === 'POST' &&
    /\/(?:v1\/)?responses\/?$/.test(ctx.url.split('?')[0])) {
    return copilotAutoDecision(route, outboundFetch, () => {
      if (ownerBoundDispatchUnsafe(ctx)) throw new OwnerBoundaryPendingError();
    });
  }
  return withCopilotModelForwardHeaders(route, routing, ctx);
}

const log = createMakerLogger('cc-proxy');

let _handle: ProxyHandle | null = null;
let _startPromise: Promise<void> | null = null;
let _stopPromise: Promise<void> | null = null;
let _unsubscribeDeltaReset: (() => void) | undefined;
let _disposeGeneration = 0;
const requestSizeProviders = new WeakMap<Readonly<Record<string, string>>, string>();
const claudeRequestDispatchedAt = new WeakMap<Readonly<Record<string, string>>, number>();
const claudeModelSwitchProbes = new WeakSet<RequestTransformCtx['headers']>();

let _readGatewayKey: () => string | null = () => null;
const piDeltaRegistrations = new WeakMap<AbortSignal, string>();

function attachClaudeProviderBridge(route: RoutingDecision, providerId: string, wireModel: string, ctx: RequestTransformCtx, sessionId?: string): RoutingDecision {
  if (route.localHandler) return route;
  const provider = getActiveCatalog().providers.find(p => p.id === providerId);
  const lookupModel = routeLookupModelId(provider, wireModel);
  const catalogModel = provider?.models['claude-code']?.find(m => m.id === lookupModel);
  const routing = provider ? (sessionId ? sessionProviderRoutingForModel(sessionId, provider, 'claude-code', lookupModel) : providerRoutingForModel(provider, 'claude-code', lookupModel)) : null;
  const model = catalogModel && modelWithInterface(catalogModel, routing?.modelInterface);
  const nativeRow = model && routing && model.api ? invocationModelRecord(model, routing.upstream) : undefined;
  const requiresNativeAuth = requiresNativeProviderAuth(nativeRow);
  if (provider?.source === 'user' && model && routing &&
      (requiresNativeAuth || routing.wireProtocol === 'openai-chat' || routing.wireProtocol === 'openai-responses' || (model.api && model.api !== 'anthropic-messages'))) {
    const base = route.upstreamOverride ?? routing.upstream;
    const protocol = routing.wireProtocol === 'openai-responses' ? 'openai-responses' : 'openai-chat';
    const requestPath = routing.requestPath ?? (protocol === 'openai-chat' ? '/chat/completions' : '/responses');
    const rawRow = nativeRow ?? providerModelRecord(model.id, base, protocol);
    const row = !nativeRow && rawRow && model.reasoningOverride === 'omit'
      ? omitProviderModelReasoning(rawRow)
      : rawRow;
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
        reasoningField: model.reasoningOverride === 'omit' ? 'none'
          : thinkingFormat === 'qwen' ? 'enable_thinking'
          : thinkingFormat === 'zai' ? 'thinking.type' : 'reasoning_effort',
      },
      fetchImpl: outboundFetch,
      onDiagnostic: diagnostic => log.warn('Claude provider bridge diagnostic', diagnostic),
    });
    return { ...route, localHandler: args => handler.handle({ ...args,
      ...(routing.modelInterface && isPlainObject(args.parsedBody) ? { parsedBody: { ...args.parsedBody, model: routing.modelInterface.wireModelId } } : {}),
      prefs: { reasoningEffort: (sessionId ? getSessionEffort(sessionId) : null) ?? model.defaultEffort ?? undefined,
        fast: sessionId ? getSessionFastMode(sessionId) : false },
    }) };
  }
  const configured = provider?.source === 'user' && !route.transformRequestBody
    ? configuredCustomModelId(provider, wireModel) : null;
  const forward = withCopilotModelForwardHeaders(route, routing, ctx) ?? route;
  return configured ? { ...forward, transformRequestBody: rewriteRequestBodyModel(configured) } : forward;
}

function setClaudeProxyGatewayKeyReader(fn: () => string | null): void {
  _readGatewayKey = fn;
}

let _isOAuthSpawn: () => boolean = () => false;
function setClaudeProxyOAuthSpawnChecker(fn: () => boolean): void {
  _isOAuthSpawn = fn;
}

let _resolveCcSessionId: ((sdkSessionId: string) => string | null) | null = null;
function setClaudeProxySessionIdResolver(
  fn: (sdkSessionId: string) => string | null,
): void {
  _resolveCcSessionId = fn;
}

const openClaudeRequestSessions = new Map<string, number>();
const closedClaudeRequestSessions = new Map<string, number>();
function trackClaudeRequestSession(sdkSessionId: string): () => void {
  openClaudeRequestSessions.set(sdkSessionId, (openClaudeRequestSessions.get(sdkSessionId) ?? 0) + 1);
  closedClaudeRequestSessions.delete(sdkSessionId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (openClaudeRequestSessions.get(sdkSessionId) ?? 1) - 1;
    if (remaining > 0) {
      openClaudeRequestSessions.set(sdkSessionId, remaining);
      return;
    }
    openClaudeRequestSessions.delete(sdkSessionId);
    const now = Date.now();
    closedClaudeRequestSessions.set(sdkSessionId, now);
    for (const [id, closedAt] of closedClaudeRequestSessions) {
      if (now - closedAt < CLOSED_CLAUDE_REQUEST_SESSION_RETENTION_MS) break;
      closedClaudeRequestSessions.delete(id);
    }
  };
}

function observeCcSessionId(sdkSessionId: string): string | null {
  try {
    return _resolveCcSessionId?.(sdkSessionId) ?? null;
  } catch {
    return null;
  }
}

let _isOwnerBoundaryPending: () => boolean = () => false;
function setClaudeProxyOwnerBoundaryPendingChecker(fn: () => boolean): void {
  _isOwnerBoundaryPending = fn;
}

let _readOwnerScopeKey: () => string = () => '';
function setClaudeProxyOwnerScopeKeyReader(fn: () => string): void {
  _readOwnerScopeKey = fn;
}

const ownerScopeAtRequestStart = new WeakMap<RequestTransformCtx, string | null>();

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isClaudeModelSwitchProbe(body: unknown, ctx: RequestTransformCtx): boolean {
  if (!isPlainObject(body) || body.max_tokens !== 1) return false;
  if (ctx.method !== 'POST' || ctx.url.split('?', 1)[0] !== '/v1/messages') return false;
  if (ctx.headers['x-claude-code-agent-id'] !== undefined) return false;

  const { model, system, messages, metadata } = body;
  if (typeof model !== 'string' || !model.trim() || Object.keys(body).length !== 5) return false;
  if (!isPlainObject(metadata) || Object.keys(metadata).length !== 1
    || typeof metadata.user_id !== 'string' || !metadata.user_id.trim()) return false;

  if (!Array.isArray(system) || (system.length !== 1 && system.length !== 2)) return false;
  if (system.length === 2) {
    const [attribution] = system;
    if (!isPlainObject(attribution) || attribution.type !== 'text' || Object.keys(attribution).length !== 2
      || typeof attribution.text !== 'string' || !attribution.text.startsWith('x-anthropic-billing-header: cc_version=')
      || attribution.text.includes('cc_is_subagent')) return false;
  }
  const identity = system.at(-1);
  if (!isPlainObject(identity) || identity.type !== 'text' || Object.keys(identity).length !== 2
    || identity.text !== "You are Claude Code, Anthropic's official CLI for Claude.") return false;

  if (!Array.isArray(messages) || messages.length !== 1) return false;
  const [message] = messages;
  if (!isPlainObject(message) || message.role !== 'user' || Object.keys(message).length !== 2) return false;
  if (!Array.isArray(message.content) || message.content.length !== 1) return false;
  const [part] = message.content;
  return isPlainObject(part) && part.type === 'text' && part.text === 'Hi'
    && isPlainObject(part.cache_control) && part.cache_control.type === 'ephemeral'
    && Object.keys(part).length === 3;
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

function isRemovedProvider(providerId: string): boolean {
  return ![...getActiveCatalog().providers, ...BUNDLED_CATALOG.providers].some(provider => provider.id === providerId);
}

function refuseGuestForeignRoute(wireModel: string): RoutingDecision {
  return refuseGuestProviderRoute(
    403,
    'shared_provider_only',
    `model '${wireModel}' is not available from the provider shared with you`,
  );
}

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

function isGuestProviderShareRequest(ctx: RequestTransformCtx): boolean {
  if (headerValue(ctx.headers, GUEST_ROUTE_HEADER) !== null) return true;
  const piSessionId = headerValue(ctx.headers, 'x-cindy-pi-session-id');
  return piSessionId !== null && guestProviderRouteForSession(piSessionId) !== null;
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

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

function stampOwnerScope(ctx: RequestTransformCtx): string | null {
  const existing = ownerScopeAtRequestStart.get(ctx);
  if (existing !== undefined) return existing;
  const key = readOwnerScopeKey();
  ownerScopeAtRequestStart.set(ctx, key);
  return key;
}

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

function createModelRoutingTransform(): RoutingTransform {
  const fastIdentities = new WeakMap<Readonly<Record<string, string>>, { sessionId?: string | null; providerId?: string | null }>();
  const runtimePluginIdentities = new WeakMap<Readonly<Record<string, string>>, { sessionId: string; providerId?: string | null }>();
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
    const authorizeHostedRoot = !subagentRoute && piSignal && piSessionId && piProviderId && hostedAccess ? (model: string) =>
      hostedAccess.isCurrent() && hostedProviderOffersModel(piSessionId, piProviderId, 'pi', model)
      && hostedAccess.isCurrent() && !piSignal.aborted : undefined;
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
    if (piGuest && ((subagentRoute && poolRoute && poolRoute.connectionId !== poolRoute.providerId)
      || (!(pooledPiRoute && piGuest.providerId === selectedPiProviderId)
        && !piRequestStaysOnGuestProvider(piGuest, piProviderId, registeredPiProviderId)))) {
      return refuseGuestProviderRoute(403, 'shared_provider_only', SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE);
    }
    const pooledPiModel = pooledPiRoute && isPlainObject(body) && typeof body.model === 'string' ? body.model : undefined;
    const pooledCopilotCredentialRevision = pooledPiModel === 'auto' && piProviderId
      ? getProviderRouteCredentialRevision(piProviderId) : undefined;
    const pooledPiDecision = pooledPiRoute && piProviderId && pooledPiModel
      ? await resolveProviderRouteDecision(piProviderId, 'pi', _readGatewayKey(), pooledPiModel, piSessionId ?? undefined).catch(() => null)
      : null;
    const nativeCompressedPiRequest = piSessionId && piProviderId
      && isOpenAiSubscriptionProviderId(piProviderId)
      && ctx.headers['content-encoding']?.toLowerCase() === 'zstd'
      && !isPlainObject(body);
    let childRequestModels: string[] = [];
    if ((piGuest || authorizeHostedChild || hasHostedSessionModelAccess(piSessionId)) && !nativeCompressedPiRequest) {
      const providerId = piGuest?.providerId ?? (authorizeHostedChild ? childProviderId : piProviderId ?? selectedPiProviderId);
      const requestModels: string[] = [];
      if (isPlainObject(body)) {
        if (typeof body.model === 'string' && body.model) requestModels.push(body.model);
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
      return piModelForward({
        ...decision,
        dispatchGenerationValid: () => poolIsCurrent() && decision.dispatchGenerationValid?.() !== false
          && (pooledPiDecision?.routing.catalogPresetId !== 'github-copilot' || pooledCopilotCredentialRevision === undefined
            || (!isProviderRouteMutationInProgress(piProviderId)
              && getProviderRouteCredentialRevision(piProviderId) === pooledCopilotCredentialRevision)),
      }, pooledPiDecision?.routing, ctx, pooledPiModel);
    }
    if (piSessionId && piProviderId && (isOpenAiSubscriptionProviderId(piProviderId) || isXaiSubscriptionProviderId(piProviderId))) {
      return {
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
    const sdkSessionId = ctx.headers['x-claude-code-session-id'];
    const ccSessionId = sdkSessionId && _resolveCcSessionId
      ? _resolveCcSessionId(sdkSessionId)
      : null;
    if (!piSessionId && !guest && sdkSessionId && !ccSessionId && closedClaudeRequestSessions.has(sdkSessionId)) {
      return refuseGuestProviderRoute(403, 'task_closed', 'This task has been closed.');
    }
    const sessionId = piSessionId ?? (guest ? guest.sessionId : ccSessionId);
    if (sdkSessionId && !isClaudeContextUsageProbeUrl(ctx.url)) {
      if (!piSessionId && !guest && isClaudeModelSwitchProbe(body, ctx)) {
        claudeModelSwitchProbes.add(ctx.headers);
      } else {
        recordClaudeApiActivity(sdkSessionId, ccSessionId);
      }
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

    if (
      !piSessionId
      && isExclusiveXaiModelId(wireModel)
      && !wireModel.startsWith(XAI_MODEL_PREFIX)
      && selectedProviderId
      && applyExclusiveReroute
    ) {
      return refuseExclusiveXaiDefaultGateway(wireModel);
    }
    if (
      !piSessionId
      && isSubscriptionDirectRoute(wireModel)
      && !(explicitCustomProvider && !isXaiSubscriptionProviderId(selectedProviderId) && isExclusiveXaiModelId(wireModel) && !wireModel.startsWith(XAI_MODEL_PREFIX))
    ) {
      if (guest && !isOpenAiSubscriptionProviderId(selectedProviderId) && !isXaiSubscriptionProviderId(selectedProviderId)) {
        return refuseGuestProviderRoute(403, 'shared_provider_only', SHARED_PROVIDER_SCOPE_DENIAL_MESSAGE);
      }
      if (explicitCustomProvider && isRemovedProvider(selectedProviderId) && !getSessionSubscriptionAccount(sessionId)) {
        log.warn('the subscription account chosen for this task is no longer in the list; refusing the main account', { wireModel });
        return refuseGuestProviderRoute(403, 'subscription_account_unavailable', '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The subscription account this task uses is unavailable');
      }
      const bridgeProviderId = isExclusiveXaiModelId(wireModel)
        ? (isXaiSubscriptionProviderId(selectedProviderId) ? selectedProviderId : 'xai')
        : (isOpenAiSubscriptionProviderId(selectedProviderId) ? selectedProviderId : 'openai');
      fastIdentities.set(ctx.headers, { sessionId, providerId: bridgeProviderId });
      const denied = authorizeClaudeRoute(bridgeProviderId, bridgedSubscriptionModel(wireModel));
      if (denied) return denied;
      const bridgeHandler = getResponsesBridgeHandler(
        bridgeProviderId ?? undefined,
        isOpenAiSubscriptionProviderId(bridgeProviderId) ? getSessionSubscriptionAccount(sessionId) : undefined,
      );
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
              get fast() { return fast && subscriptionRequestAllowsFast(sessionId, bridgeProviderId); },
            },
          });
        },
      };
    }

    const gatewayKey = _readGatewayKey();

    if (subagentRoute && isPiGatewayRequest) {
      return sanitizePiGatewayDecision(
        gatewayDefaultRouteDecision(requestAgent, gatewayKey) ?? unavailablePiProviderRoute('xd'),
        ctx.url,
      );
    }

    if (piProviderId && piProviderId !== 'xd' && (subagentRoute || !selectedPiProviderId)) {
      const credentialRevision = getProviderRouteCredentialRevision(piProviderId);
      return resolveProviderRouteDecision(piProviderId, 'pi', gatewayKey, authorizeHostedChild || wireModel === 'auto' ? wireModel : undefined)
        .then((resolved) => {
          if (authorizeHostedChild && !childRequestModels.every(authorizeHostedChild))
            return refuseGuestProviderRoute(403, 'remote_model_not_allowed', 'This model is not available for this remote task.');
          const decision = resolved?.decision;
          const guarded = decision && wireModel === 'auto' && resolved.routing.catalogPresetId === 'github-copilot' ? {
            ...decision,
            dispatchGenerationValid: () => !piSignal?.aborted && !isProviderRouteMutationInProgress(piProviderId)
              && getProviderRouteCredentialRevision(piProviderId) === credentialRevision
              && decision.dispatchGenerationValid?.() !== false,
          } : decision;
          return piModelForward(guarded ?? null, wireModel ? resolved?.routing : undefined, ctx, wireModel) ?? unavailablePiProviderRoute(piProviderId);
        })
        .catch(() => unavailablePiProviderRoute(piProviderId));
    }

    if (sessionId) {
      if (requestAgent === 'claude-code' && selectedProviderId && isClaudeSubscriptionProviderId(selectedProviderId)) {
        return refuseClaudeSubscriptionViaProxy();
      }
      const routeModel = requestAgent === 'claude-code'
        ? routeLookupModelId(getActiveCatalog().providers.find(p => p.id === selectedProviderId), wireModel)
        : wireModel;
      const perSession = resolveSessionRouteDecision(sessionId, requestAgent, gatewayKey, routeModel);
      const recordSelectedRoute = (route: RoutingDecision | null): RoutingDecision | null => {
        if (route) {
          const denied = authorizeClaudeRoute(selectedProviderId);
          if (denied) return denied;
        }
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
          route = piModelForward(route, routing, ctx, wireModel);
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

    if (guest) return guest.providerId === 'xd' ? decideDefaultRoute() : refuseGuestForeignRoute(wireModel);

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

    function decideDefaultRoute(): RoutingDecision | null {
      fastIdentities.delete(ctx.headers);
      const denied = authorizeClaudeRoute('xd');
      if (denied) return denied;
      const recordDefaultRoute =
        requestAgent === 'claude-code'
        && sessionId !== null
        && getSessionProvider(sessionId) == null;
      const recordResolvedDefaultRoute = (route: ClaudeSessionBillingRoute): void => {
        if (!recordDefaultRoute) return;
        recordClaudeSessionRoute(sessionId, route);
        recordClaudeRequestRoute(ctx.reqId, sessionId, route);
      };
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
        if (requestAgent === 'claude-code' && sessionId && selectedProviderId === 'xd') {
          recordClaudeRequestRoute(ctx.reqId, sessionId, 'gateway');
        } else {
          recordResolvedDefaultRoute('gateway');
        }
        return null;
      }
      const decision = gatewayDefaultRouteDecision(requestAgent, gatewayKey);
      if (decision) {
        recordResolvedDefaultRoute('gateway');
        return isPiGatewayRequest ? sanitizePiGatewayDecision(decision, ctx.url) : decision;
      }
      if (apiKeyHeader !== null) {
        log.warn('provider-oauth cc spawn 占位 key 且无网关 key; passthrough (预期 401)', { wireModel });
        return null;
      }
      if (isAnthropicWireModel(wireModel, anthropicCatalogModelIds(getActiveCatalog()))) {
        log.warn('claude request without Cindy credentials refused (subscription is CLI-only)', { wireModel });
        return refuseClaudeSubscriptionViaProxy();
      }
      if (wireModel) {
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
      if (ownerBoundDispatchUnsafe(ctx)) return ownerBoundaryPendingRoute();
      const headersKey = ctx.headers;
      const stampDispatch = () => {
        const now = Date.now();
        claudeRequestDispatchedAt.set(headersKey, now);
        claudeSubagentUsageBridge.markDispatched(ctx.reqId, now);
      };
      requestSizeProviders.set(ctx.headers, fastIdentities.get(ctx.headers)?.providerId ?? 'xd');
      resolved = withSubscriptionFastRequestPolicy(resolved, fastIdentities.get(ctx.headers) ?? {}, ctx);
      if (resolved?.localHandler) {
        const innerLocalHandler = resolved.localHandler;
        resolved = {
          ...resolved,
          localHandler: (args) => {
            stampDispatch();
            return innerLocalHandler(args);
          },
        };
      }
      const finish = (decision: RoutingDecision | null): RoutingDecision | null => {
        const gated = withOwnerBoundaryDispatchGate(
          refuseUnsafePlaceholderPassthrough(stripGuestRouteHeader(stripInternalPiHeaders(decision)), ctx),
          ctx,
        );
        stampDispatch();
        if (!gated || gated.localHandler || !gated.transformRequestBody) return gated;
        const prevTransform = gated.transformRequestBody;
        return {
          ...gated,
          transformRequestBody: async (raw, transformCtx) => {
            const result = await prevTransform(raw, transformCtx);
            stampDispatch();
            return result;
          },
        };
      };
      const runtimePluginIdentity = runtimePluginIdentities.get(ctx.headers);
      const policy = ports.withRuntimeModelRequestPolicy;
      if (!policy || !runtimePluginIdentity) return finish(resolved);
      const adjusted = policy(resolved, {
        sessionId: runtimePluginIdentity.sessionId,
        agentKind: 'cc',
        onRequestIdentity: identity => bindHttpModelRequest(ctx.headers, runtimePluginIdentity.sessionId, identity),
        providerId: runtimePluginIdentity.providerId,
        companionEligible: () => !ownerBoundDispatchUnsafe(ctx)
          && _resolveCcSessionId?.(ctx.headers['x-claude-code-session-id'] ?? '') === runtimePluginIdentity.sessionId
          && !hasHostedSessionModelAccess(runtimePluginIdentity.sessionId),
      }, ctx);
      return adjusted instanceof Promise ? adjusted.then(finish) : finish(adjusted);
    };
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
    const observeClaudeRequestDispatchTimestamp: ResponseObserver = (ctx) => {
      const startedAt = claudeRequestDispatchedAt.get(ctx.requestHeaders);
      claudeRequestDispatchedAt.delete(ctx.requestHeaders);
      if (startedAt === undefined || ctx.status < 200 || ctx.status >= 300) return null;
      const sdkSessionId = ctx.requestHeaders['x-claude-code-session-id'];
      const sessionId = sdkSessionId ? observeCcSessionId(sdkSessionId) : null;
      if (!sessionId) return null;
      let recorded = false;
      return createUsagePricingObserver(
        ctx.responseHeaders['content-type'] ?? '',
        (value) => {
          if (recorded || !value || typeof value !== 'object') return;
          const event = value as Record<string, unknown>;
          const rawId =
            event.type === 'message_start' && event.message && typeof event.message === 'object'
              ? (event.message as Record<string, unknown>).id
              : event.id;
          if (
            typeof rawId === 'string' &&
            rawId.trim() &&
            (!event.type || event.type === 'message_start' || event.type === 'message')
          ) {
            recorded = true;
            captureClaudeRequestStartedAt(sessionId, rawId.trim(), startedAt);
          }
        },
        ctx.responseHeaders['content-encoding'] ?? '',
        'id',
      );
    };
    const observeClaudeSessionActivity = createClaudeSessionActivityResponseObserver(observeCcSessionId);
    const handle = await createAnthropicCompatProxy({
      upstream: () => claudeUpstreamEndpoint(),
      resolveDeltaContext: outbound => {
        const { request, route } = outbound;
        if (ownerBoundDispatchUnsafe(request) || headerValue(request.headers, GUEST_ROUTE_HEADER)) return null;
        const defaultContext = (identity: string[]) => {
          if (route?.upstreamOverride) return null;
          const credential = _readGatewayKey();
          const gateway = claudeUpstreamEndpoint();
          return credential && gateway ? { gateway, endpoint: gateway, credential, identity: JSON.stringify(identity) } : null;
        };
        const piSession = headerValue(request.headers, 'x-cindy-pi-session-id');
        if (piSession) {
          const token = headerValue(request.headers, 'x-cindy-pi-session-token');
          const registration = getPiProxySessionSignal(piSession, token);
          if (!registration || registration.aborted || guestProviderRouteForSession(piSession)) return null;
          const provider = getPiProxySessionProvider(piSession, token);
          const selected = isPiProxySubagentRoute(piSession, token) ? provider : getSessionProvider(piSession);
          if ((provider && provider !== 'xd') || (selected && selected !== 'xd') || readPoolExecutionRoute(piSession)) return null;
          let registrationId = piDeltaRegistrations.get(registration);
          if (registrationId === undefined) {
            registrationId = randomUUID();
            piDeltaRegistrations.set(registration, registrationId);
          }
          return defaultContext(['pi', piSession, registrationId]);
        }
        const sdkSession = headerValue(request.headers, 'x-claude-code-session-id');
        const session = sdkSession && observeCcSessionId(sdkSession);
        if (!session || guestProviderRouteForSession(session)) return null;
        const identity = ['claude', session, sdkSession];
        const provider = getSessionProvider(session);
        const pool = readPoolExecutionRoute(session);
        if (pool && pool.connectionId !== provider) return null;
        if (provider && provider !== 'xd') return resolveByokRequestDelta(outbound, provider, 'claude-code', identity);
        return pool ? null : defaultContext(identity);
      },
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
      routingTransform: createModelRoutingTransform(),
      revalidateBeforeDispatch: (_decision, ctx) => {
        if (ownerBoundDispatchUnsafe(ctx)) return ownerBoundaryPendingRoute();
        if (ctx) {
          const now = Date.now();
          claudeRequestDispatchedAt.set(ctx.headers, now);
          claudeSubagentUsageBridge.markDispatched(ctx.reqId, now);
        }
        return null;
      },
      responseObserver: composeResponseObservers(
        observeClaudeModelResponse,
        observeClaudeRequestDispatchTimestamp,
        createClaudeSubagentUsageResponseObserver(),
        createClaudeFastModeResponseObserver(log),
        createClaudeRateLimitHeadersObserver(),
        createClaudeGatewayErrorObserver(),
        ctx => claudeModelSwitchProbes.has(ctx.requestHeaders) ? null : observeClaudeSessionActivity(ctx),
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
          resolveUserProviderId: (headers) => {
            const sessionId = headerValue(headers, 'x-cindy-pi-session-id');
            const token = headerValue(headers, 'x-cindy-pi-session-token');
            const providerId = sessionId ? getPiProxySessionProvider(sessionId, token) : null;
            return sessionId && providerId ? getUserProviderIdForSession(sessionId, providerId) : null;
          },
        }),
      ),
      localResponseObserver: composeResponseObservers(
        observeClaudeModelResponse,
        observeClaudeRequestDispatchTimestamp,
      ),
      transformRequest: [
        createPiResponsesVerbosityTransform(getPiProxySessionProvider),
        createClaudeSubagentUsageRequestTransform(),
        createClaudeFastModeRequestTransform(log),
        createActiveStripTransform({
          controller: encryptedStripController,
          enabled: () => readSilentEncryptedRetrySettings().enabled,
          strip: stripEncryptedContentFromBody,
        }),
        createActiveStripTransform({
          controller: emptyThinkingStripController,
          enabled: () => true,
          strip: stripEmptyThinkingFromBody,
        }),
        createActiveStripTransform({
          controller: emptyTextStripController,
          enabled: () => true,
          strip: stripEmptyTextFromBody,
        }),
        createActiveStripTransform({
          controller: emptyAssistantStripController,
          enabled: () => true,
          strip: stripEmptyAssistantMessagesFromBody,
        }),
        stripUnparsedToolInput,
        repairToolExchangeAdjacency,
        dedupeDuplicateToolUseIds,
        stripToolUseProviderSpecificFields,

        createXdToolResultImageNoticeTransform(claudeUpstreamEndpoint),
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
        createEmptyThinkingRecoveryRule({
          enabled: () => true,
          onRetry: (threadId, model) => emptyThinkingStripController.markActive(threadId, model),
        }),
        createEmptyTextRecoveryRule({
          enabled: () => true,
          onRetry: (threadId, model) => emptyTextStripController.markActive(threadId, model),
        }),
        createEmptyAssistantMessageRecoveryRule({
          enabled: () => true,
          onRetry: (threadId, model) => emptyAssistantStripController.markActive(threadId, model),
        }),
        createToolUseProviderSpecificFieldsRecoveryRule(),
        createToolReferenceRecoveryRule(),
        createNativeMcpHistoryRecoveryRule(),
        createToolExchangeAdjacencyRecoveryRule(),
        createDuplicateToolUseIdRecoveryRule(),
        createXaiModelInputRecoveryRule({
          onRetry: (threadId, model) => xaiModelInputStripController.markActive(threadId, model),
        }),
        createAnthropicThinkingTypeCompatibilityRule(),
        createAnthropicEffortCompatibilityRule(),
        createAnthropicContextManagementRecoveryRule(),
      ],
      logger: log,
      debugDumpRequestBody: process.env.XDT_PROXY_DUMP_REQUEST_BODY === '1',
      resolveOutboundProxy: resolveDesktopOutboundProxy,
    });
    if (generation !== _disposeGeneration) {
      await handle.dispose();
      return;
    }
    _unsubscribeDeltaReset = onAppSessionInvalidated(() => clearManagedRequestDeltas());
    _handle = handle;
    log.debug('proxy ready', { url: _handle.url, upstream: claudeUpstreamEndpoint() });
  } catch (err) {
    _handle = null;
    log.error('proxy failed to start', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function resolveClaudeAgentEndpoint(): Promise<string> {
  await ensureAnthropicCompatProxyReady();
  if (!_handle) throw new Error('Local model proxy is not ready; retry starting the task.');
  return _handle.url;
}

function isAnthropicCompatProxyHandleReady(): boolean {
  return _handle !== null;
}

function getClaudeEndpoint(): string {
  if (_handle) return _handle.url;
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

async function disposeAnthropicCompatProxy(): Promise<void> {
  if (_stopPromise) return _stopPromise;
  _disposeGeneration += 1;
  const h = _handle;
  _handle = null;
  _unsubscribeDeltaReset?.();
  _unsubscribeDeltaReset = undefined;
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

return { setClaudeProxyGatewayKeyReader, setClaudeProxyOAuthSpawnChecker, setClaudeProxySessionIdResolver, trackClaudeRequestSession, setClaudeProxyOwnerBoundaryPendingChecker, setClaudeProxyOwnerScopeKeyReader, piGatewayRequestAgent, createModelRoutingTransform, ensureAnthropicCompatProxyReady, isAnthropicCompatProxyHandleReady, getClaudeEndpoint, resolveClaudeAgentEndpoint, disposeAnthropicCompatProxy };
}
