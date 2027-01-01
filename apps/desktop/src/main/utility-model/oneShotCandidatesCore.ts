import { auxiliaryNoticeOperation, type AuxiliaryNoticeOperation } from '../../shared/auxiliaryModelHealth.js';
import { attachUpstreamMessage, extractUpstreamMessage, errorFrames, copyUpstreamDetail, markUnsentConnection } from './auxiliaryUpstreamError.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { matchesDeterministicUsageExhaustionText } from '@cindy/maker-shared/error-redaction';
import { parseAuxiliaryTokens, parseAuxiliaryResponse, type AuxiliaryTokens, type AuxiliaryUsageRecorder, type AuxiliaryAttribution } from '../../shared/auxiliaryUsage.js';
import { isProviderModelRouteDisabled } from '../maker-host/model-route-availability.js';
import { readUtilityTextStream, streamTextResult } from './streamText.js';
import { isOpenAiSubscriptionProvider, isOrganizationManagedProvider, providerCatalogId } from '@cindy/model-providers';
import { randomUUID } from 'node:crypto';

import type { AgentKind, Maker, OneShotPart } from '@cindy/maker-core';
import { normalizeProviderRequest, type CompatibilityHarness } from '@cindy/model-compat';
import {
  appendProviderRequestPath,
  isModelSelectableForNewRoute,
  storedCustomProviderId,
  type CatalogModel,
} from '@cindy/model-providers';

import { createLogger } from '../logger.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  getActiveCatalog,
  isXdGatewayPaymentRequiredRoute,
} from '../maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { isModelDisabled, isProviderDisabled } from '@cindy/model-providers';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../maker-host/provider-route.js';
import { resolveCopilotAccountUrl, withCopilotInferenceHeaders } from '../maker-host/copilot-account-url.js';
import { withOpenCodeGoSessionHeader } from '../maker-host/opencode-go-session.js';
import { withProviderAppAttribution } from '../maker-host/provider-app-attribution.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { MANAGED_OLLAMA_PROVIDER_ID, isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { parseAuxiliaryModelRef, type ParsedAuxiliaryModelRef } from '../../shared/auxiliaryModelChain.js';
import { CodexAccountReadDeferred, isAccountServiceUnreachable } from '../subscription-accounts/accountServiceError.js';
import { requestUtilityTextWithinTimeout } from './utilityTextTimeout.js';
import {
  isRemoteUtilityRoute,
  type RemoteUtilityRoute, type RemoteUtilityTextOptions, type RemoteUtilityTextReply,
} from './remoteUtilityTextTypes.js';
import type { UtilityTransportTrace } from './utilityTransportTrace.js';
import {
  MAX_REASONING_REQUESTS,
  buildUtilityRequestPlan,
  compatHasReasoningOff,
  compatMarksNoReasoning,
  forgetUtilityStep,
  isUtilityParameterRejection,
  nextUtilityRequestStep,
  rememberUtilityStep,
  rememberedUtilityStepIndex,
  scopeUtilityMemoryKey,
  utilityReasoningDeclaration,
  utilityReasoningMemoryKey,
  utilityRequestStepKey,
  type UtilityReasoningDeclaration,
  type UtilityReasoningMode,
  type UtilityRequestStep,
} from './utilityReasoningPlan.js';
import { resolveDirectTextRoute, usesDirectTextRoute } from './directTextRoute.js';
import { getUtilityModelProfile, isUtilityModelProviderKind } from '../../shared/utilityModelProfiles.js';
import type { UtilityModelProfile, UtilityModelTransport } from '../../shared/utilityModelProfiles.js';
import type {
  UtilityTextAttempt,
  UtilityTextAttemptReason,
  UtilityTextFailureReason,
  UtilityTextResult,
} from '../../shared/utilityTextResult.js';

export type UtilityTextCapability = {
  transports: readonly UtilityModelTransport[];
};

export interface UtilityTextDispatchRoute {
  providerId: string;
  agentKind: AgentKind;
  model: string;
  agentDeviceId?: string;
}

export type UtilityTextCandidate = {
  routeProviderId?: string;
  providerId: string;
  model: string;
  transport: UtilityModelTransport;
  profile: UtilityModelProfile;
  execute: (prompt: string, opts?: UtilityTextRequestOptions) => Promise<string>;
};

export type UtilityTextUsageObserver = (
  tokens: AuxiliaryTokens,
  route: AuxiliaryAttribution,
) => void | Promise<void>;

export type UtilityTextRequestOptions = {
  source?: string;
  automaticTitle?: boolean;
  sessionId?: string;
  maxTokens?: number;
  timeoutMs?: number;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  disableReasoning?: boolean;
  signal?: AbortSignal;
  parts?: OneShotPart[];
  systemPrompt?: string;
  onText?: (text: string) => void;
  onUsage?: UtilityTextUsageObserver;
  responseInstructions?: string;
  validateResponse?: (text: string) => boolean;
  beforeDispatch?: (route: UtilityTextDispatchRoute) => Promise<boolean>;
  providerId?: string;
  agentKind?: AgentKind;
  model?: string;
  agentDeviceId?: string;
  pinnedProfileId?: string;
  bypassAuxiliaryModelHealth?: boolean;
  reservePercent?: number;
};

export const DEDICATED_AUTO_REVIEW_CANDIDATES = Object.freeze([
  {
    id: 'cindy-gateway',
    providerId: 'xd',
    agentKind: 'codex',
    model: 'cindy/auto-review',
    transport: 'litellm-chat-completions',
    reasoningEffort: undefined,
  },
  {
    id: 'chatgpt-auto-review',
    providerId: 'openai',
    agentKind: 'codex',
    model: 'codex-auto-review',
    transport: 'codex-responses',
    reasoningEffort: 'low',
    catalogExempt: true,
  },
  {
    id: 'chatgpt-luna',
    providerId: 'openai',
    agentKind: 'codex',
    model: 'gpt-6-luna',
    transport: 'codex-responses',
    reasoningEffort: 'low',
  },
] as const satisfies ReadonlyArray<{
  id: string;
  providerId: 'xd' | 'openai';
  agentKind: AgentKind;
  model: string;
  transport: UtilityModelTransport;
  reasoningEffort: 'low' | undefined;
  catalogExempt?: boolean;
}>);

export type DedicatedAutoReviewCandidate = (typeof DEDICATED_AUTO_REVIEW_CANDIDATES)[number];

export type AutoReviewAuxiliaryFallback = (
  prompt: string,
  opts: {
    timeoutMs: number;
    signal?: AbortSignal;
    sessionId?: string;
    validateResponse: (text: string) => boolean;
    retry?: {
      shouldRetry: (result: Extract<UtilityTextResult, { ok: false }>, attempt: number) => boolean;
      beforeRetry: () => Promise<boolean>;
    };
  },
) => Promise<UtilityTextResult>;

export interface OneShotCandidatesPorts {
  getCatalog?: typeof getActiveCatalog;
  acquireSubscriptionAccount?: typeof import('../subscription-accounts/runtime.js').acquireSubscriptionAccount;
  prepareCodexLoginReserve?(providerId: string, model: string | undefined, reservePercent: number): Promise<() => boolean>;
  readLegacySubscriptionBelowReserve: typeof import('../subscription-accounts/runtime.js').readLegacySubscriptionBelowReserve;
  createUsageRecorder?: (attribution: AuxiliaryAttribution) => AuxiliaryUsageRecorder;

  readClaudeApiKey: typeof import('../maker-host/auth-adapters.js').readClaudeApiKey;
  getChatgptBridgeAuth: typeof import('../maker-host/anthropic-responses-bridge-host.js').getChatgptBridgeAuth;
  getChatgptBridgeAuthForDispatch: typeof import('../maker-host/anthropic-responses-bridge-host.js').getChatgptBridgeAuthForDispatch;
  getGrokAccessToken: typeof import('../maker-host/grok-oauth-login.desktop.js').getGrokAccessToken;
  getGrokOAuthCredentialGeneration: typeof import('../maker-host/grok-oauth-login.desktop.js').getGrokOAuthCredentialGeneration;
  readCachedGenericOAuthAccessToken: typeof import('../maker-host/generic-oauth.desktop.js').readCachedGenericOAuthAccessToken;
  readGenericOAuthAccessToken: typeof import('../maker-host/generic-oauth.desktop.js').readGenericOAuthAccessToken;
  getGenericOAuthLoginGeneration: typeof import('../maker-host/generic-oauth.desktop.js').getGenericOAuthLoginGeneration;
  undiciFetch: typeof import('../maker-host/outbound-fetch.desktop.js').outboundUndiciFetch;
  claudeUpstreamEndpoint: typeof import('../maker-host/runtime-configs.js').claudeUpstreamEndpoint;
  reportCindyGatewayKeyRejected: typeof import('../model-access/gatewayKeyRejection.js').reportCindyGatewayKeyRejected;
  readCustomProviderKey: typeof import('../secrets/providerSecretStore.js').readCustomProviderKey;
  ensureManagedOllamaReadyForSession: typeof import('../local-model-runtime/preflight.js').ensureManagedOllamaReadyForSession;
  getUtilityModelChainProfiles: typeof import('./UtilityModelSelection.js').getUtilityModelChainProfiles;
  getEffectiveAuxiliaryModelChain: typeof import('./resolveAuxiliaryModelChain.js').getEffectiveAuxiliaryModelChain;
  isAuxiliaryModelTemporarilyUnavailable?: (providerId: string, model: string, auxiliaryRef?: string, onClaim?: (release: () => void) => void) => boolean;
  captureAuxiliaryHealthObserver?: (chain?: ReturnType<typeof import('./resolveAuxiliaryModelChain.js').getEffectiveAuxiliaryModelChain>) => (result: UtilityTextResult, options: { sessionId?: string; operation?: AuxiliaryNoticeOperation; routeGuards?: ReadonlyMap<string, () => boolean> }) => void;
  reportAuxiliaryChainOutcome?: (outcome: 'success' | 'no_candidate' | 'failed') => void;
  requestRemoteText?: (route: RemoteUtilityRoute, prompt: string, opts: RemoteUtilityTextOptions) => Promise<RemoteUtilityTextReply>;
  captureRemoteRoute?: (route: RemoteUtilityRoute) => () => boolean;
}

export function createOneShotCandidates(ports: OneShotCandidatesPorts) {
const getCatalog = ports.getCatalog ?? getActiveCatalog;
const { reportAuxiliaryChainOutcome } = ports;
const { readClaudeApiKey, getChatgptBridgeAuth, getChatgptBridgeAuthForDispatch, getGrokAccessToken, getGrokOAuthCredentialGeneration, readCachedGenericOAuthAccessToken, readGenericOAuthAccessToken, getGenericOAuthLoginGeneration, undiciFetch, claudeUpstreamEndpoint, reportCindyGatewayKeyRejected, readCustomProviderKey, ensureManagedOllamaReadyForSession, getUtilityModelChainProfiles, getEffectiveAuxiliaryModelChain } = ports;


const log = createLogger('utility-model:one-shot');
const auxiliaryRequestContext = new AsyncLocalStorage<{
  collect: boolean;
  connectRetry: boolean;
  callerSignal?: AbortSignal;
  dispatchCancelled?: boolean;
}>();

function chainStopReason(context = auxiliaryRequestContext.getStore()) {
  if (context?.callerSignal?.aborted) return 'caller_signal';
  if (context?.dispatchCancelled) return 'before_dispatch';
  return undefined;
}

function isCallerInterruption(error: unknown, failure: UtilityTextExecutionFailure): boolean {
  const context = auxiliaryRequestContext.getStore();
  if (context?.dispatchCancelled && failure.reason === 'request_failed') return true;
  if (!context?.callerSignal?.aborted) return false;
  if (error instanceof UtilityTextExecutionError) return error.abortedByCaller;
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError') return true;
  return error.name === 'OneShotError' && 'reason' in error && error.reason === 'network'
    && error.cause instanceof DOMException && error.cause.name === 'AbortError';
}

const usageContext = new AsyncLocalStorage<{
  record?: AuxiliaryUsageRecorder;
  onUsage?: UtilityTextUsageObserver;
  route: AuxiliaryAttribution;
}>();
async function recordUsage(tokens: ReturnType<typeof parseAuxiliaryTokens>, wire: string, model: string, reported?: string, failed = false) {
  const context = usageContext.getStore();
  if (!context || !tokens) return;
  let actualModel = reported ?? model;
  if (failed && reported && reported !== model) {
    const provider = getCatalog().providers.find(item => item.id === context.route.providerId);
    const known = provider && Object.values(provider.models).some(models => models?.some(item => item.id === reported));
    if (!known) actualModel = model;
  }
  const route = { ...context.route, model: actualModel, transport: wire };
  if (context.record) {
    try { await context.record(tokens, route); }
    catch { log.warn('auxiliary usage observer failed'); }
  }
  if (context.onUsage) {
    try { await context.onUsage(tokens, route); }
    catch { log.warn('auxiliary usage listener failed'); }
  }
}

function checkProviderEnvelope(raw: string, status: number, secrets: string[], requestText: (string | undefined)[]) {
  if (!/(?:"(?:error|response\.failed)"|^event:\s*(?:error|response\.failed)\s*$)/m.test(raw)) return;
  for (const { data: frame, event } of errorFrames(raw)) {
    let value;
    try { value = JSON.parse(frame); } catch { continue; }
    if (!value || !(event === 'error' || event === 'response.failed' || value.error || value.type === 'error' || value.type === 'response.failed')) continue;
    const quotaExhausted = matchesDeterministicUsageExhaustionText(JSON.stringify([value.code, value.error, value.response?.error, value.message]));
    const failure = new UtilityTextExecutionError({ reason: 'request_failed', ...(quotaExhausted ? { quotaExhausted: true } : {}) });
    if (auxiliaryRequestContext.getStore()?.collect) {
      const message = Buffer.byteLength(frame) <= 4096 ? extractUpstreamMessage(frame, true, 'application/json', secrets, requestText) : undefined;
      attachUpstreamMessage(failure.failure, message, status);
    }
    return failure;
  }
}

async function observedStream(response: Parameters<typeof readUtilityTextStream>[0], wire: string, model: string, check: (raw: string) => UtilityTextExecutionError | undefined, onText?: (text: string) => void) {
  return readUtilityTextStream(response, onText, async raw => {
    const failure = check(raw);
    const observed = parseAuxiliaryResponse(raw, wire);
    await recordUsage(observed.tokens, wire, model, observed.model, !!failure);
    if (failure) throw failure;
  });
}
async function observeRejectedResponse(
  response: Parameters<typeof readUtilityTextStream>[0] & { status: number; headers?: { get(key: string): string | null } },
  wire: string, model: string, secrets: string[], requestText: (string | undefined)[], onBodyRead?: () => void,
): Promise<Extract<UtilityTextExecutionFailure, { reason: 'http_error' }>> {
  const metadata: Extract<UtilityTextExecutionFailure, { reason: 'http_error' }> = { reason: 'http_error', httpStatus: response.status };
  if (response.status === 402) metadata.quotaExhausted = true;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try { reader = response.body?.getReader?.(); } catch { return metadata; }
  if (!reader) return metadata;
  let expired = false;
  const checkQuota = [400, 422, 429].includes(response.status);
  const expire = () => { expired = true; void reader.cancel().catch(() => undefined); };
  let deadline = checkQuota ? undefined : setTimeout(expire, 200);
  let complete = false;
  let raw = '';
  let bytes = 0;
  const decoder = new TextDecoder();
  try {
    while (bytes < 4096) {
      const next = await reader.read();
      const chunk = next.value?.subarray(0, 4096 - bytes);
      bytes += chunk?.byteLength ?? 0;
      raw += decoder.decode(chunk, { stream: !next.done });
      if (checkQuota && matchesDeterministicUsageExhaustionText(raw)) {
        metadata.quotaExhausted = true;
        if (!auxiliaryRequestContext.getStore()?.collect) break;
        deadline ??= setTimeout(expire, 200);
      }
      if (next.done) {
        complete = !expired;
        break;
      }
    }
    if (auxiliaryRequestContext.getStore()?.collect) {
      attachUpstreamMessage(metadata, extractUpstreamMessage(raw, complete, response.headers?.get?.('content-type') ?? '', secrets, requestText));
    }
    if (complete) onBodyRead?.();
    const observed = parseAuxiliaryResponse(raw, wire);
    await recordUsage(observed.tokens, wire, model, observed.model, true);
  } catch {
  } finally {
    clearTimeout(deadline);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return metadata;
}
function metered<Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>, source?: string) {
  return (...args: Args): Promise<Result> => {
    const opts = args[args.length - 1] as UtilityTextRequestOptions | undefined;
    const route = { providerId: opts?.providerId, model: opts?.model, source: opts?.source ?? source, sessionId: opts?.sessionId };
    const record = ports.createUsageRecorder?.(route);
    const onUsage = opts?.onUsage;
    if (!record && !onUsage) return fn(...args);
    return usageContext.run({ record, onUsage, route }, () => fn(...args)).finally(() => {
      if (!record) return;
      try { record.close(); } catch { log.warn('auxiliary usage recorder cleanup failed'); }
    });
  };
}

const XD_UTILITY_ROUTE_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

function isXdUtilityModelPaymentRequired(model: string): boolean {
  return XD_UTILITY_ROUTE_AGENTS.some((agent) =>
    isXdGatewayPaymentRequiredRoute(model, agent),
  );
}

function isUtilityRoutePaymentRequired(profile: {
  transport?: string;
  model: string;
}): boolean {
  return profile.transport === 'litellm-chat-completions'
    && isXdUtilityModelPaymentRequired(profile.model);
}

const ONESHOT_CAPABLE_AGENTS: ReadonlySet<AgentKind> = new Set(['claude-code', 'codex']);
function agentSupportsOneShot(agentKind: AgentKind): boolean {
  return ONESHOT_CAPABLE_AGENTS.has(agentKind);
}

type UtilityTextCandidateResolution =
  | { candidate: UtilityTextCandidate }
  | { attempt: UtilityTextAttempt };

type UtilityTextExecutionFailure =
  | { reason: 'http_error'; httpStatus: number; quotaExhausted?: true }
  | {
    reason: Extract<UtilityTextAttemptReason, 'timeout' | 'empty_response' | 'request_failed'>;
    httpStatus?: never;
    quotaExhausted?: true;
    outputRejected?: true;
  };

class UtilityTextExecutionError extends Error {
  wire?: string;

  constructor(readonly failure: UtilityTextExecutionFailure, readonly abortedByCaller = false) {
    super(failure.reason);
    this.name = 'UtilityTextExecutionError';
  }
}

function utilityRequestDeadline(parent: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const caller = auxiliaryRequestContext.getStore()?.callerSignal;
  let abortedByCaller = false;
  const abortFromParent = () => {
    if (controller.signal.aborted) return;
    abortedByCaller = caller?.aborted === true;
    controller.abort();
  };
  if (parent?.aborted) abortFromParent();
  else parent?.addEventListener('abort', abortFromParent, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    failure(error: unknown) {
      if (error instanceof UtilityTextExecutionError) return error;
      if (error instanceof Error && error.name === 'AbortError') {
        return new UtilityTextExecutionError({ reason: 'timeout' }, abortedByCaller);
      }
      return new UtilityTextExecutionError({ reason: 'request_failed' });
    },
    dispose() {
      clearTimeout(timeout);
      parent?.removeEventListener('abort', abortFromParent);
    },
  };
}

async function getUtilityTextCandidates(
  maker: Maker,
  capability: UtilityTextCapability = { transports: ['codex-responses', 'litellm-chat-completions'] },
): Promise<UtilityTextCandidate[]> {
  return (await resolveUtilityTextCandidates(maker, capability)).candidates;
}

function utilityProfileRouteProviderId(profile: UtilityModelProfile): string {
  return utilityRouteProviderIdFor(profile.transport, profile.id);
}

function utilityRouteProviderIdFor(transport: string | undefined, fallbackId: string): string {
  switch (transport) {
    case 'codex-responses':
      return 'openai';
    case 'litellm-chat-completions':
      return 'xd';
    default:
      return fallbackId;
  }
}

function isUtilityRouteDisabled(profile: {
  id: string;
  transport?: string;
  model: string;
}): boolean {
  const overrides = readModelDisableOverrides();
  const routeProviderId = utilityRouteProviderIdFor(profile.transport, profile.id);
  return (
    isProviderDisabled(overrides, routeProviderId) ||
    isModelDisabled(overrides, routeProviderId, profile.model)
  );
}

async function resolveUtilityTextCandidates(
  maker: Maker,
  capability: UtilityTextCapability,
  pinnedProfileId?: string,
): Promise<{ candidates: UtilityTextCandidate[]; attempts: UtilityTextAttempt[] }> {
  const pinned = pinnedProfileId && isUtilityModelProviderKind(pinnedProfileId)
    ? getUtilityModelProfile(pinnedProfileId)
    : null;
  if (pinnedProfileId && !pinned) {
    log.warn('utility text pinned profile unknown, falling back to chain', { pinnedProfileId });
  }
  const profiles = pinned ? [pinned] : getUtilityModelChainProfiles();
  const candidates: UtilityTextCandidate[] = [];
  const attempts: UtilityTextAttempt[] = [];
  const disableOverrides = readModelDisableOverrides();
  for (const profile of profiles) {
    const routeProviderId = utilityProfileRouteProviderId(profile);
    if (
      isProviderDisabled(disableOverrides, routeProviderId) ||
      isModelDisabled(disableOverrides, routeProviderId, profile.model)
    ) {
      log.debug('utility text candidate skipped: disabled in settings', {
        providerId: routeProviderId,
        profileId: profile.id,
        model: profile.model,
      });
      attempts.push(skippedAttempt(profile, 'model_unavailable'));
      continue;
    }
    if (isUtilityRoutePaymentRequired(profile)) {
      log.debug('utility text candidate skipped: paid XD route unavailable', {
        providerId: routeProviderId,
        profileId: profile.id,
        model: profile.model,
      });
      attempts.push(skippedAttempt(profile, 'model_unavailable'));
      continue;
    }
    if (!capability.transports.includes(profile.transport)) {
      log.debug('utility text candidate skipped: unsupported transport', {
        providerId: profile.id,
        transport: profile.transport,
      });
      attempts.push(skippedAttempt(profile, 'unsupported_transport'));
      continue;
    }

    if (profile.transport === 'codex-responses') {
      const codex = await resolveCodexCandidate(maker, profile);
      if ('candidate' in codex) candidates.push(codex.candidate);
      else attempts.push(codex.attempt);
      continue;
    }

    if (profile.transport === 'litellm-chat-completions') {
      const litellm = resolveLiteLlmCandidate(profile);
      if ('candidate' in litellm) candidates.push(litellm.candidate);
      else attempts.push(litellm.attempt);
    }
  }
  return { candidates, attempts };
}

async function requestUtilityText(
  maker: Maker,
  prompt: string,
  opts?: UtilityTextRequestOptions & {
    capability?: UtilityTextCapability;
  },
): Promise<UtilityTextResult> {
  const owner = activeOwnerScopeKey();
  if (opts?.agentDeviceId) {
    const { agentDeviceId, agentKind } = opts;
    const providerId = opts.providerId?.trim();
    const model = opts.model?.trim();
    if (!providerId || !model || (agentKind !== 'codex' && agentKind !== 'claude-code' && agentKind !== 'pi')) {
      return { ok: false, reason: 'no_candidate', attempts: [] };
    }
    return requestRemoteProviderText(prompt, { agentDeviceId, providerId, agentKind, model }, opts);
  }
  const explicitProviderId = opts?.providerId?.trim()
    || inferUniqueProviderId(opts?.agentKind, opts?.model);
  if (explicitProviderId) {
    const disableOverrides = readModelDisableOverrides();
    const explicitModel = opts?.model?.trim();
    if (
      isProviderDisabled(disableOverrides, explicitProviderId) ||
      (explicitModel && isModelDisabled(disableOverrides, explicitProviderId, explicitModel))
    ) {
      log.warn('utility text route disabled in settings', {
        providerId: explicitProviderId,
        model: explicitModel ?? null,
      });
      return { ok: false, reason: 'no_candidate', attempts: [] };
    }
    return requestExplicitProviderText(prompt, {
      ...opts,
      providerId: explicitProviderId,
    });
  }

  if (opts?.agentKind && opts.model?.trim()) {
    log.warn('utility text selection has no routable provider', {
      agentKind: opts.agentKind,
      model: opts.model.trim(),
    });
    return { ok: false, reason: 'no_candidate', attempts: [] };
  }

  const chain = ports.captureAuxiliaryHealthObserver && !opts?.bypassAuxiliaryModelHealth && !opts?.pinnedProfileId
    ? getEffectiveAuxiliaryModelChain() : null;
  const observe = opts?.bypassAuxiliaryModelHealth ? undefined : ports.captureAuxiliaryHealthObserver?.(chain ?? undefined);
  const chainBefore = chain && stableSnapshot(chain);
  const routeGuards = chain ? new Map(chain.refs.map(ref => [ref, captureAuxiliaryRoutes([ref])])) : undefined;
  const claims: (() => void)[] = [];
  try {
    const connectRetry = !!observe && !opts?.pinnedProfileId && opts?.source !== 'auxiliary-model-connection-test';
    const inherited = auxiliaryRequestContext.getStore();
    const context = { collect: inherited?.collect ?? false, connectRetry, callerSignal: opts?.signal, dispatchCancelled: false };
    const result = await auxiliaryRequestContext.run(context,
      () => requestDefaultUtilityText(maker, prompt, opts, release => claims.push(release), () => { context.dispatchCancelled = true; }));
    const stopped = chainStopReason(context);
    if (stopped && !result.ok) log.debug('utility text chain stopped', { stopped, attempts: result.attempts.length });
    if (!context.dispatchCancelled && (chainBefore === null || chainBefore === stableSnapshot(getEffectiveAuxiliaryModelChain()))) {
      if (observe && !opts?.bypassAuxiliaryModelHealth && !opts?.signal?.aborted && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner) {
        try {
          observe(result, {
            sessionId: chain?.source === 'custom' ? opts?.sessionId : undefined,
            operation: auxiliaryNoticeOperation(opts?.source, opts?.automaticTitle),
            routeGuards,
          });
        } catch {
          log.warn('auxiliary model health observer failed');
        }
      }
    }
    return result;
  } finally {
    for (const release of claims) release();
  }
}

async function requestExplicitUtilityText(
  prompt: string,
  opts: UtilityTextRequestOptions & { providerId: string },
): Promise<UtilityTextResult> {
  const providerId = opts.providerId.trim();
  const explicitModel = opts.model?.trim();
  if (!providerId) return { ok: false, reason: 'no_candidate', attempts: [] };

  const disableOverrides = readModelDisableOverrides();
  if (
    isProviderDisabled(disableOverrides, providerId) ||
    (explicitModel && isModelDisabled(disableOverrides, providerId, explicitModel))
  ) {
    log.warn('utility text route disabled in settings', {
      providerId,
      model: explicitModel ?? null,
    });
    return { ok: false, reason: 'no_candidate', attempts: [] };
  }
  return requestExplicitProviderText(prompt, {
    ...opts,
    providerId,
    ...(explicitModel === undefined ? {} : { model: explicitModel }),
  });
}

const DEDICATED_AUTO_REVIEW_MAX_TOKENS = 384;

function splitAutoReviewPrompt(prompt: string): { systemPrompt?: string; evidence: string } {
  const boundary = prompt.indexOf('\n<review_input>\n');
  return {
    systemPrompt: boundary >= 0 ? prompt.slice(0, boundary) : undefined,
    evidence: boundary >= 0 ? prompt.slice(boundary + 1) : prompt,
  };
}

function captureAuxiliaryRoutes(refs: readonly string[]) {
  const snapshotRoute = (route: UtilityTextDispatchRoute): string => {
    const provider = getCatalog().providers.find((item) => item.id === route.providerId);
    return stableSnapshot({
      source: provider?.source,
      auth: provider?.auth,
      routing: provider?.routing[route.agentKind],
      advertised: provider?.models[route.agentKind]?.find(model => model.id === route.model)?.defaultEnabled,
      modelPresent: provider?.models[route.agentKind]?.some(model => model.id === route.model),
      disabled: isProviderModelRouteDisabled(route.providerId, route.model),
      credentialRevision: getProviderRouteCredentialRevision(route.providerId),
    });
  };
  const guards = refs.flatMap((ref): (() => boolean)[] => {
    const parsed = parseAuxiliaryModelRef(ref);
    if (!parsed) return [];
    if (parsed.kind === 'catalog' && isRemoteUtilityRoute(parsed.route)) {
      return ports.captureRemoteRoute ? [ports.captureRemoteRoute(parsed.route)] : [];
    }
    const route = auxiliaryRefDispatchRoute(parsed);
    const snapshot = snapshotRoute(route);
    return [() => !isProviderRouteMutationInProgress(route.providerId) && snapshotRoute(route) === snapshot];
  });
  return () => guards.every(isCurrent => isCurrent());
}

function createCustomAutoReviewFallback(): AutoReviewAuxiliaryFallback | undefined {
  const chain = getEffectiveAuxiliaryModelChain();
  if (chain.source !== 'custom') return undefined;
  const refs = chain.refs.filter((ref) => {
    const parsed = parseAuxiliaryModelRef(ref);
    return parsed && !(parsed.kind === 'catalog' && isRemoteUtilityRoute(parsed.route));
  });
  if (refs.length === 0) return undefined;
  const ownerScopeKey = activeOwnerScopeKey();
  const chainSnapshot = stableSnapshot(chain);
  const routesCurrent = captureAuxiliaryRoutes(refs);
  const stillCurrent = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScopeKey
    && stableSnapshot(getEffectiveAuxiliaryModelChain()) === chainSnapshot && routesCurrent();

  return (prompt, opts) => auxiliaryRequestContext.run({ collect: false, connectRetry: true }, async () => {
    const { systemPrompt, evidence } = splitAutoReviewPrompt(prompt);
    const attempts: UtilityTextAttempt[] = [];
    const queue = refs.map(ref => ({ ref, attempt: 1 }));
    for (const { ref, attempt } of queue) {
      if (attempt > 1 && !await opts.retry?.beforeRetry()) break;
      if (opts.signal?.aborted || !stillCurrent()) break;
      const parsed = parseAuxiliaryModelRef(ref);
      if (!parsed) continue;
      const route = auxiliaryRefDispatchRoute(parsed);
      const routing = getCatalog().providers.find((provider) => provider.id === route.providerId)
        ?.routing[route.agentKind];
      const failure = (reason: 'timeout' | 'request_failed'): UtilityTextResult => ({
        ok: false,
        reason: reason === 'timeout' ? 'timeout' : 'all_candidates_failed',
        attempts: [{
          providerId: route.providerId,
          model: route.model,
          transport: route.agentKind === 'codex' && routing?.wireProtocol !== 'openai-chat'
            ? 'codex-responses' : 'litellm-chat-completions',
          status: 'failed',
          reason,
        }],
      });
      let result: UtilityTextResult;
      try {
        result = await requestUtilityTextWithinTimeout(
          (signal) => metered(requestExplicitUtilityText)(evidence, {
            source: 'auto-review', sessionId: opts.sessionId,
            ...route,
            systemPrompt,
            maxTokens: DEDICATED_AUTO_REVIEW_MAX_TOKENS,
            timeoutMs: opts.timeoutMs,
            signal,
            reasoningEffort: 'low',
            disableReasoning: true,
            validateResponse: opts.validateResponse,
            beforeDispatch: async () => !signal.aborted && stillCurrent(),
          }),
          opts.timeoutMs,
          opts.signal,
          () => failure('timeout'),
        );
      } catch {
        result = failure('request_failed');
      }
      if (opts.signal?.aborted || !stillCurrent()) break;
      if (result.ok) return result;
      attempts.push(...result.attempts);
      if (opts.retry?.shouldRetry(result, attempt)) queue.push({ ref, attempt: attempt + 1 });
    }
    return failedChainResult(attempts);
  });
}

async function requestDedicatedAutoReviewCandidateText(
  prompt: string,
  candidate: DedicatedAutoReviewCandidate,
  opts: { timeoutMs: number; signal?: AbortSignal; sessionId?: string; transportTrace?: UtilityTransportTrace },
): Promise<UtilityTextResult> {
  const { systemPrompt, evidence } = splitAutoReviewPrompt(prompt);
  const profile: UtilityModelProfile = {
    id: candidate.providerId,
    model: candidate.model,
    transport: candidate.transport,
    auth: candidate.providerId === 'xd' ? 'api-key' : 'codex',
    settingsTab: 'providers',
    missingCredentialMessage: 'The Auto-review provider is not authenticated.',
  };

  if (opts.signal?.aborted) return cancelledUtilityTextResult(profile);

  if (candidate.id === 'cindy-gateway') {
    if (isProviderDisabled(readModelDisableOverrides(), candidate.providerId)) {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'model_unavailable')] };
    }
    if (!getAppCapabilities().canUseCindyGateway) {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
    }
    const apiKey = readClaudeApiKey();
    const baseUrl = effectiveXdGatewayBaseUrl().trim();
    if (!apiKey) {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'api_key_missing')] };
    }
    if (!baseUrl) {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'endpoint_missing')] };
    }
    return executeCandidates([{
      providerId: candidate.providerId,
      model: candidate.model,
      transport: candidate.transport,
      profile,
      execute: (text, requestOpts) => requestProviderHttpText({
        targets: {
          'chat-completions': {
            endpoint: joinProxyPath(baseUrl, '/v1/chat/completions'),
            headers: { Authorization: `Bearer ${apiKey}` },
            model: candidate.model,
          },
        },
        steps: [{ wire: 'chat-completions', rung: { kind: 'omit' } }],
        prompt: text,
        systemPrompt,
        maxTokens: DEDICATED_AUTO_REVIEW_MAX_TOKENS,
        timeoutMs: requestOpts?.timeoutMs ?? opts.timeoutMs,
        signal: requestOpts?.signal ?? opts.signal,
        transportTrace: opts.transportTrace,
        onUnauthorized: () => reportCindyGatewayKeyRejected(apiKey),
      }),
    }], evidence, [], {
      maxTokens: DEDICATED_AUTO_REVIEW_MAX_TOKENS,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  }

  const accounts = getCatalog().providers
    .filter((item) => item.id === candidate.providerId
      || (isOpenAiSubscriptionProvider(item) && !isOrganizationManagedProvider(item)))
    .sort((a, b) => Number(b.id === candidate.providerId) - Number(a.id === candidate.providerId));
  if (accounts.length === 0) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'agent_unavailable')] };
  }
  const deadlineAt = Date.now() + opts.timeoutMs;
  const skipped: UtilityTextAttempt[] = [];
  for (const provider of accounts) {
    const accountProfile = { ...profile, id: provider.id };
    if (opts.signal?.aborted) return cancelledUtilityTextResult(accountProfile);
    if (!provider.agents.includes(candidate.agentKind) || !provider.routing[candidate.agentKind]) {
      skipped.push(skippedAttempt(accountProfile, 'agent_unavailable'));
      continue;
    }
    if (
      isProviderDisabled(readModelDisableOverrides(), provider.id)
      || isProviderModelRouteDisabled(provider.id, candidate.model)
      || (!('catalogExempt' in candidate && candidate.catalogExempt)
        && !(provider.models[candidate.agentKind] ?? []).some((model) => model.id === candidate.model))
    ) {
      skipped.push(skippedAttempt(accountProfile, 'model_unavailable'));
      continue;
    }
    const timeoutMs = deadlineAt - Date.now();
    if (timeoutMs <= 0) break;
    const result = await requestBuiltinProviderText(evidence, {
      systemPrompt,
      provider,
      agentKind: candidate.agentKind,
      model: candidate.model,
      transport: candidate.transport,
      maxTokens: DEDICATED_AUTO_REVIEW_MAX_TOKENS,
      timeoutMs,
      reasoningEffort: candidate.reasoningEffort,
      signal: opts.signal,
    });
    if (result.ok || result.reason !== 'no_candidate') {
      return skipped.length > 0 ? { ...result, attempts: [...skipped, ...(result.attempts ?? [])] } : result;
    }
    skipped.push(...result.attempts);
  }
  return { ok: false, reason: 'no_candidate', attempts: skipped };
}

function inferUniqueProviderId(agentKind: AgentKind | undefined, model: string | undefined): string | undefined {
  const normalizedModel = model?.trim();
  if (!agentKind || !normalizedModel) return undefined;
  const disableOverrides = readModelDisableOverrides();
  const matches = getCatalog().providers.filter((provider) =>
    provider.agents.includes(agentKind)
    && !isProviderDisabled(disableOverrides, provider.id)
    && !isModelDisabled(disableOverrides, provider.id, normalizedModel)
    && (provider.models[agentKind] ?? []).some((candidate) => candidate.id === normalizedModel),
  );
  const nonXd = matches.filter((provider) => provider.id !== 'xd');
  if (nonXd.length === 1) return nonXd[0]?.id;
  return matches.length === 1 ? matches[0]?.id : undefined;
}

function auxiliaryRefDispatchRoute(parsed: ParsedAuxiliaryModelRef): UtilityTextDispatchRoute {
  if (parsed.kind === 'catalog') {
    return {
      providerId: parsed.route.providerId,
      agentKind: parsed.route.agentKind,
      model: parsed.route.model,
      ...(parsed.route.agentDeviceId ? { agentDeviceId: parsed.route.agentDeviceId } : {}),
    };
  }
  const profile = getUtilityModelProfile(parsed.id);
  return {
    providerId: profile.transport === 'codex-responses' ? 'openai' : 'xd',
    agentKind: 'codex',
    model: profile.model,
  };
}

async function runDefaultProfileCandidates(
  prompt: string,
  candidates: UtilityTextCandidate[],
  attempts: UtilityTextAttempt[],
  opts?: UtilityTextRequestOptions,
): Promise<Extract<UtilityTextResult, { ok: true }> | null> {
  for (const candidate of candidates) {
    if (opts?.parts && !profileAcceptsImages(candidate.profile)) {
      attempts.push({ ...skippedAttempt(candidate.profile, 'model_unavailable'), incompatibleInput: true });
      continue;
    }
    if (isUtilityRouteDisabled(candidate.profile)) {
      attempts.push(skippedAttempt(candidate.profile, 'model_unavailable'));
      continue;
    }
    if (isUtilityRoutePaymentRequired(candidate.profile)) {
      attempts.push(skippedAttempt(candidate.profile, 'model_unavailable'));
      continue;
    }
    if (
      opts?.beforeDispatch
      && !(await opts.beforeDispatch({
        providerId: utilityRouteProviderIdFor(candidate.profile.transport, candidate.providerId),
        agentKind: 'codex',
        model: candidate.model,
      }))
    ) {
      if (chainStopReason()) return null;
      log.warn('utility text profile candidate aborted before dispatch', {
        providerId: candidate.providerId,
        model: candidate.model,
      });
      return null;
    }
    const candidateOpts: UtilityTextRequestOptions = {
      ...(opts ?? {}),
      beforeDispatch: async (route) => {
        if (isUtilityRouteDisabled(candidate.profile) || (opts?.parts && !profileAcceptsImages(candidate.profile))) return false;
        if (opts?.beforeDispatch && !(await opts.beforeDispatch(route))) return false;
        return !isUtilityRouteDisabled(candidate.profile);
      },
    };
    try {
      const text = (await executeMeteredCandidate(candidate, prompt, candidateOpts)).trim();
      validateUtilityResponse(text, opts);
      return {
        ok: true,
        text,
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        ...(attempts.length ? { attempts } : {}),
      };
    } catch (error) {
      const failure = classifyExecutionFailure(error);
      attempts.push(failedAttempt(candidate, failure));
      if (isCallerInterruption(error, failure)) continue;
      log.warn('utility text candidate failed, trying next', {
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        reason: failure.reason,
        httpStatus: failure.httpStatus,
      });
    }
  }
  return null;
}

function failedChainResult(attempts: UtilityTextAttempt[]): UtilityTextResult {
  const failed = attempts.filter((attempt) => attempt.status === 'failed');
  const reason = failed.length > 0
    ? aggregateFailureReason(failed)
    : attempts.length > 0
      ? 'no_candidate'
      : 'all_candidates_failed';
  if (!chainStopReason()) log.warn('all utility text candidates failed', { reason, attempts: attempts.length });
  return { ok: false, reason, attempts };
}

function validateUtilityResponse(text: string, opts?: UtilityTextRequestOptions): void {
  if (!text) throw new UtilityTextExecutionError({ reason: 'empty_response' });
  if (opts?.validateResponse && !opts.validateResponse(text)) {
    throw new UtilityTextExecutionError({ reason: 'request_failed', outputRejected: true });
  }
}

async function requestDefaultUtilityText(
  maker: Maker,
  prompt: string,
  opts?: UtilityTextRequestOptions & { capability?: UtilityTextCapability },
  onClaim?: (release: () => void) => void,
  onCancelled?: () => void,
): Promise<UtilityTextResult> {
  const ownerScopeKey = activeOwnerScopeKey();
  const initialChain = opts?.pinnedProfileId
    ? null
    : getEffectiveAuxiliaryModelChain();
  const chainSnapshot = initialChain ? stableSnapshot(initialChain) : null;
  const callerBeforeDispatch = opts?.beforeDispatch;
  let callerCancelled = false;
  const cancelDispatch = () => {
    callerCancelled = true;
    onCancelled?.();
    return false;
  };
  const requestSnapshotStillCurrent = (): boolean => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) return false;
    return chainSnapshot === null
      || stableSnapshot(getEffectiveAuxiliaryModelChain()) === chainSnapshot;
  };
  const requestOpts: UtilityTextRequestOptions & { capability?: UtilityTextCapability } = {
    ...opts,
    beforeDispatch: async (route) => {
      if (callerCancelled) return false;
      if (opts?.signal?.aborted) return cancelDispatch();
      if (!requestSnapshotStillCurrent()) return false;
      if (callerBeforeDispatch && !(await callerBeforeDispatch(route))) return cancelDispatch();
      return requestSnapshotStillCurrent();
    },
    disableReasoning: opts?.disableReasoning ?? true,
  };
  const capability = opts?.capability ?? {
    transports: ['codex-responses', 'litellm-chat-completions'],
  };

  if (opts?.pinnedProfileId) {
    const { candidates, attempts } = await resolveUtilityTextCandidates(
      maker,
      capability,
      opts.pinnedProfileId,
    );
    if (candidates.length === 0) {
      return { ok: false, reason: 'no_candidate', attempts };
    }
    const success = await runDefaultProfileCandidates(prompt, candidates, attempts, requestOpts);
    return success ? { ...success, auxiliaryRef: opts.pinnedProfileId } : failedChainResult(attempts);
  }

  const chain = initialChain!;
  const attempts: UtilityTextAttempt[] = [];
  const settle = (result: UtilityTextResult): UtilityTextResult => {
    if (callerCancelled || opts?.signal?.aborted || !requestSnapshotStillCurrent()) return result;
    if (!result.ok && result.reason === 'no_candidate' && result.attempts.length > 0 &&
      result.attempts.every(attempt => attempt.incompatibleInput)) return result;
    const predictionAnswered = opts?.source === 'prompt-prediction' && attempts.some(attempt => attempt.outputRejected);
    reportAuxiliaryChainOutcome?.(
      result.ok || predictionAnswered
        ? 'success'
        : result.attempts.some((attempt) => attempt.status === 'failed' || attempt.reason === 'auth_probe_failed')
          ? 'failed' : 'no_candidate',
    );
    return result;
  };
  for (const ref of chain.refs) {
    const parsed = parseAuxiliaryModelRef(ref);
    if (!parsed) continue;
    const remoteRoute = parsed.kind === 'catalog' && isRemoteUtilityRoute(parsed.route) ? parsed.route : null;
    if (remoteRoute && !ports.requestRemoteText) continue;
    if (
      requestOpts.beforeDispatch
      && !(await requestOpts.beforeDispatch(auxiliaryRefDispatchRoute(parsed)))
    ) {
      if (!chainStopReason()) log.warn('utility text chain aborted before dispatch', { ref, source: chain.source });
      return failedChainResult(attempts);
    }
    const providerId = parsed.kind === 'profile' ? parsed.id : parsed.route.providerId;
    const model = parsed.kind === 'profile' ? getUtilityModelProfile(parsed.id).model : parsed.route.model;
    if (ports.isAuxiliaryModelTemporarilyUnavailable?.(providerId, model, ref, onClaim)) {
      const transport = parsed.kind === 'profile' ? getUtilityModelProfile(parsed.id).transport
        : parsed.route.agentKind === 'codex' ? 'codex-responses' : 'litellm-chat-completions';
      attempts.push({ providerId, model, transport, status: 'skipped', reason: 'model_unavailable', paused: true, auxiliaryRef: ref });
      continue;
    }
    let result: UtilityTextResult;
    if (parsed.kind === 'profile') {
      const resolved = await resolveUtilityTextCandidates(maker, capability, parsed.id);
      const success = await runDefaultProfileCandidates(prompt, resolved.candidates, resolved.attempts, requestOpts);
      result = success ?? failedChainResult(resolved.attempts);
    } else if (remoteRoute) {
      result = await requestRemoteProviderText(prompt, remoteRoute, requestOpts);
    } else {
      result = await requestExplicitProviderText(prompt, { ...requestOpts, ...parsed.route });
    }
    for (const attempt of result.attempts ?? []) {
      attempt.auxiliaryRef = ref;
      attempts.push(attempt);
    }
    if (result.ok) return settle({ ...result, auxiliaryRef: ref, ...(attempts.length ? { attempts } : {}) });
  }
  return settle(failedChainResult(attempts));
}

function stableSnapshot(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(normalize);
    if (entry && typeof entry === 'object') {
      return Object.keys(entry as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((result, key) => {
          result[key] = normalize((entry as Record<string, unknown>)[key]);
          return result;
        }, {});
    }
    return entry;
  };
  return JSON.stringify(normalize(value));
}

const REMOTE_TEXT_TIMEOUT_MS = 20_000;

async function requestRemoteProviderText(
  prompt: string,
  route: RemoteUtilityRoute,
  opts: UtilityTextRequestOptions,
): Promise<UtilityTextResult> {
  const { providerId, model } = route;
  const transport: UtilityModelTransport = route.agentKind === 'codex' ? 'codex-responses' : 'litellm-chat-completions';
  const unsuccessful = (failure: Omit<Extract<RemoteUtilityTextReply, { ok: false }>, 'ok'> & { outputRejected?: true }): UtilityTextResult => {
    const attempt = { providerId, model, transport, ...failure } as UtilityTextAttempt;
    return { ok: false, reason: attempt.status === 'skipped' ? 'no_candidate' : aggregateFailureReason([attempt]), attempts: [attempt] };
  };
  const requestRemoteText = ports.requestRemoteText;
  if (!requestRemoteText) return unsuccessful({ status: 'skipped', reason: 'unsupported_transport' });
  const timeoutMs = opts.timeoutMs ?? REMOTE_TEXT_TIMEOUT_MS;
  return requestUtilityTextWithinTimeout(async (signal) => {
    try {
      const reply = await requestRemoteText(route, prompt, {
        signal,
        timeoutMs,
        beforeDispatch: async () => !opts.beforeDispatch || opts.beforeDispatch(route),
        systemPrompt: opts.systemPrompt,
        responseInstructions: opts.responseInstructions,
        maxTokens: opts.maxTokens,
        reasoningEffort: opts.reasoningEffort,
        disableReasoning: opts.disableReasoning,
      });
      if (!reply.ok) {
        const { ok: _ok, ...failure } = reply;
        return unsuccessful(failure);
      }
      const text = reply.text.trim();
      validateUtilityResponse(text, opts);
      opts.onText?.(text);
      return { ok: true, text, providerId, model, transport };
    } catch (error) {
      return unsuccessful({ status: 'failed', ...classifyExecutionFailure(error) });
    }
  }, timeoutMs, opts.signal, () => unsuccessful({ status: 'failed', reason: 'timeout' }));
}

async function requestExplicitProviderText(
  prompt: string,
  opts: UtilityTextRequestOptions & { providerId: string },
): Promise<UtilityTextResult> {
  const provider = getCatalog().providers.find((item) => item.id === opts.providerId);
  const agentKind = opts.agentKind ?? inferProviderAgent(provider);
  const configuredModels = agentKind ? provider?.models[agentKind] ?? [] : [];
  const requestedModel = opts.model?.trim();
  const model = requestedModel || configuredModels.find((item) =>
    isModelSelectableForNewRoute(item, { userProvider: provider?.source === 'user' }))?.id || '';
  const catalogModel = configuredModels.find((item) => item.id === model);
  const catalogPresetId = catalogModel?.catalogPresetId;
  const selectedRouting = provider && agentKind
    ? usesDirectTextRoute(provider)
      ? resolveDirectTextRoute(provider, agentKind, catalogModel)
      : provider.routing[agentKind]
    : undefined;
  const transport: UtilityModelTransport =
    selectedRouting?.wireProtocol === 'openai-responses'
      || (agentKind === 'codex' && selectedRouting?.wireProtocol === undefined)
      ? 'codex-responses'
      : 'litellm-chat-completions';

  if (!provider || !agentKind || !provider.agents.includes(agentKind)) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: opts.providerId,
        model,
        transport,
        status: 'skipped',
        reason: 'agent_unavailable',
      }],
    };
  }
  if (isProviderRouteMutationInProgress(provider.id)) {
    return {
      ok: false,
      reason: 'all_candidates_failed',
      attempts: [{
        providerId: provider.id,
        model,
        transport,
        status: 'failed',
        reason: 'request_failed',
      }],
    };
  }
  if (!model) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: provider.id,
        model: '',
        transport,
        status: 'skipped',
        reason: 'model_unavailable',
      }],
    };
  }
  if (opts.parts && !acceptsImages(catalogModel)) {
    return { ok: false, reason: 'no_candidate', attempts: [{
      providerId: provider.id, model, transport, status: 'skipped', reason: 'model_unavailable', incompatibleInput: true,
    }] };
  }
  if (requestedModel && !configuredModels.some((item) =>
    item.id === requestedModel
    && isModelSelectableForNewRoute(item, { userProvider: provider.source === 'user' }))) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: provider.id,
        model: requestedModel,
        transport,
        status: 'skipped',
        reason: 'model_unavailable',
      }],
    };
  }

  const routeSnapshot = stableSnapshot({
    routing: selectedRouting,
    configuredRouting: provider.routing[agentKind],
    modelRoute: catalogModel?.route,
    modelApi: catalogModel?.api ?? catalogModel?.piApi,
    auth: provider.auth,
    source: provider.source,
  });
  const routeStillCurrent = (): boolean => {
    if (isProviderRouteMutationInProgress(provider.id)) return false;
    if (isProviderModelRouteDisabled(provider.id, model)) return false;
    if (provider.id === 'xd' && isXdGatewayPaymentRequiredRoute(model, agentKind)) return false;
    const currentProvider = getCatalog().providers.find((item) => item.id === provider.id);
    if (!currentProvider || !currentProvider.agents.includes(agentKind)) return false;
    const currentModel = currentProvider.models[agentKind]?.find((item) => item.id === model);
    if (
      !currentModel || (opts.parts && !acceptsImages(currentModel)) ||
      !isModelSelectableForNewRoute(currentModel, { userProvider: currentProvider.source === 'user' })
    ) return false;
    return stableSnapshot({
      routing: usesDirectTextRoute(currentProvider)
        ? resolveDirectTextRoute(currentProvider, agentKind, currentModel)
        : currentProvider.routing[agentKind],
      configuredRouting: currentProvider.routing[agentKind],
      modelRoute: currentModel.route,
      modelApi: currentModel.api ?? currentModel.piApi,
      auth: currentProvider.auth,
      source: currentProvider.source,
    }) === routeSnapshot;
  };

  if (opts.maxTokens !== undefined && catalogModel?.maxOutput !== undefined) {
    opts = { ...opts, maxTokens: Math.min(opts.maxTokens, catalogModel.maxOutput) };
  }

  if (provider.id === 'xd' || providerCatalogId(provider) === 'anthropic' || isOpenAiSubscriptionProvider(provider) || providerCatalogId(provider) === 'xai') {
    return requestBuiltinProviderText(prompt, {
      provider,
      agentKind,
      model,
      transport,
      maxTokens: opts.maxTokens,
      timeoutMs: opts.timeoutMs,
      reasoningEffort: opts.reasoningEffort,
      disableReasoning: opts.disableReasoning,
      signal: opts.signal,
      ...(opts.parts ? { parts: opts.parts } : {}),
      systemPrompt: opts.systemPrompt,
      onText: opts.onText,
      responseInstructions: opts.responseInstructions,
      validateResponse: opts.validateResponse,
      beforeDispatch: opts.beforeDispatch,
      routeStillCurrent,
      reservePercent: opts.reservePercent,
    });
  }

  const routing = selectedRouting;
  if (!routing || routing.disabled) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: provider.id,
        model,
        transport,
        status: 'skipped',
        reason: 'endpoint_missing',
      }],
    };
  }
  if (
    routing?.authStrategy !== 'api-key-header'
    && routing?.authStrategy !== 'oauth-token'
    && routing?.authStrategy !== 'none'
  ) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{ providerId: provider.id, model, transport, status: 'skipped', reason: 'not_authenticated' }],
    };
  }
  const authStrategy: 'api-key-header' | 'oauth-token' | 'none' = routing.authStrategy;
  if (!routing?.upstream || routing.wireProtocol === 'google-generative-ai') {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{ providerId: provider.id, model, transport, status: 'skipped', reason: 'endpoint_missing' }],
    };
  }
  const isOAuth = authStrategy === 'oauth-token';
  const wireProtocol = routing.wireProtocol;
  const noAuth = authStrategy === 'none';
  const oauthStorageId = storedCustomProviderId(provider.id);
  const loginGeneration = getGenericOAuthLoginGeneration(oauthStorageId);
  let credential: string | null;
  try {
    credential = isOAuth
      ? await readGenericOAuthAccessToken(oauthStorageId, provider.auth.oauth)
      : noAuth ? null : readCustomProviderKey(provider.id, agentKind);
  } catch {
    return { ok: false, reason: 'no_candidate', attempts: [{
      providerId: provider.id, model, transport, status: 'skipped', reason: 'not_authenticated',
    }] };
  }
  const hasLegacyHeaderCredential = (
    authStrategy === 'api-key-header'
    && Object.entries(routing.headerOverride ?? {}).some(([key, value]) => {
      const normalized = key.toLowerCase();
      return (
        (normalized === 'authorization' || normalized === 'x-api-key')
        && value.trim().length > 0
      );
    })
  );
  if (!noAuth && !credential && !hasLegacyHeaderCredential) {
    return {
      ok: false,
      reason: 'no_candidate',
      attempts: [{
        providerId: provider.id,
        model,
        transport,
        status: 'skipped',
        reason: isOAuth ? 'not_authenticated' : 'api_key_missing',
      }],
    };
  }

  const profile: UtilityModelProfile = {
    id: provider.id,
    model,
    transport,
    auth: 'api-key',
    settingsTab: 'providers',
    missingCredentialMessage: 'API key is required for the selected provider.',
  };
  const isOllama = isOllamaProviderRoute(provider.id, routing.upstream);
  const candidate: UtilityTextCandidate = {
    providerId: provider.id,
    model,
    transport,
    profile,
    execute: async (text, requestOpts) => {
      if (isManagedSidecarProviderId(provider.id)) {
        requestOpts?.signal?.throwIfAborted();
        await ensureManagedOllamaReadyForSession({ providerId: provider.id });
        requestOpts?.signal?.throwIfAborted();
      }
      return requestCustomProviderText({
        providerId: provider.id,
        agentKind,
        catalogModel,
        baseUrl: routing.upstream,
        requestPath: routing.requestPath,
        wireProtocol,
        isOllama,
        headers: withOpenCodeGoSessionHeader(routing.headerOverride, {
          providerId: provider.id,
          catalogPresetId,
          upstream: routing.upstream,
        }),
        credential: credential ?? '',
        authStrategy,
        model,
        prompt: text,
        maxTokens: requestOpts?.maxTokens,
        timeoutMs: requestOpts?.timeoutMs,
        reasoningEffort: requestOpts?.reasoningEffort,
        disableReasoning: requestOpts?.disableReasoning,
        signal: requestOpts?.signal,
        ...(requestOpts?.parts ? { parts: requestOpts.parts } : {}),
        systemPrompt: requestOpts?.systemPrompt,
        onText: requestOpts?.onText,
        responseInstructions: requestOpts?.responseInstructions,
        beforeDispatch: async () => {
          if (requestOpts?.beforeDispatch && !(await requestOpts.beforeDispatch({
            providerId: provider.id, agentKind, model,
          }))) return false;
          return routeStillCurrent();
        },
        credentialStillCurrent: () => {
          if (noAuth) return true;
          if (isOAuth) {
            return getGenericOAuthLoginGeneration(oauthStorageId) === loginGeneration
              && readCachedGenericOAuthAccessToken(oauthStorageId, provider.auth.oauth) === credential;
          }
          return readCustomProviderKey(provider.id, agentKind) === credential;
        },
        routeStillCurrent,
      });
    },
  };
  return executeCandidates([candidate], prompt, [], opts);
}

function inferProviderAgent(provider: ReturnType<typeof getActiveCatalog>['providers'][number] | undefined): AgentKind | undefined {
  if (!provider) return undefined;
  if (provider.agents.includes('codex')) return 'codex';
  if (provider.agents.includes('claude-code')) return 'claude-code';
  if (provider.agents.includes('pi')) return 'pi';
  return undefined;
}

function isOllamaProviderRoute(providerId: string, upstream: string): boolean {
  const normalizedId = providerId.trim().toLowerCase();
  return providerId === MANAGED_OLLAMA_PROVIDER_ID
    || normalizedId === 'ollama'
    || normalizedId.includes('ollama')
    || /(?:127\.0\.0\.1|localhost):11434(?:\/|$)/i.test(upstream);
}

function supportsXaiReasoning(model: string): boolean {
  const normalized = model.replace(/^xai\//, '');
  return !(normalized.startsWith('grok-code') || normalized.startsWith('grok-build'));
}

function cancelledUtilityTextResult(profile: UtilityModelProfile): UtilityTextResult {
  return {
    ok: false,
    reason: 'timeout',
    attempts: [{
      providerId: profile.id,
      model: profile.model,
      transport: profile.transport,
      status: 'failed',
      reason: 'timeout',
    }],
  };
}

async function requestBuiltinProviderText(
  prompt: string,
  input: {
    provider: ReturnType<typeof getActiveCatalog>['providers'][number];
    agentKind: AgentKind;
    model: string;
    transport: UtilityModelTransport;
    maxTokens?: number;
    timeoutMs?: number;
    reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
    disableReasoning?: boolean;
    signal?: AbortSignal;
    parts?: OneShotPart[];
    systemPrompt?: string;
    onText?: (text: string) => void;
    responseInstructions?: string;
    validateResponse?: (text: string) => boolean;
    beforeDispatch?: (route: UtilityTextDispatchRoute) => Promise<boolean>;
    routeStillCurrent?: () => boolean;
    reservePercent?: number;
  },
): Promise<UtilityTextResult> {
  const profile: UtilityModelProfile = {
    id: input.provider.id,
    model: input.model,
    transport: input.transport,
    auth: input.provider.id === 'xd' ? 'api-key' : 'codex',
    settingsTab: 'providers',
    missingCredentialMessage: 'The selected provider is not authenticated.',
  };
  if (input.signal?.aborted) return cancelledUtilityTextResult(profile);
  const routing = input.provider.routing[input.agentKind];
  if (!routing) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'agent_unavailable')] };
  }
  if (routing.disabled) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'endpoint_missing')] };
  }
  if (input.provider.id === 'xd' && isXdGatewayPaymentRequiredRoute(input.model, input.agentKind)) {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'model_unavailable')] };
  }

  const catalogModel = findProviderModel(input.provider, input.agentKind, input.model);
  if (input.maxTokens !== undefined && catalogModel?.maxOutput !== undefined) {
    input = { ...input, maxTokens: Math.min(input.maxTokens, catalogModel.maxOutput) };
  }

  if (input.provider.id === 'xd') {
    const apiKey = readClaudeApiKey();
    const baseUrl = effectiveXdGatewayBaseUrl().trim();
    if (!apiKey) return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'api_key_missing')] };
    if (!baseUrl) return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'endpoint_missing')] };
    const nativeWire: ProviderWire = catalogModel?.nativeApi === 'openai-responses'
      ? 'responses'
      : catalogModel?.nativeApi === 'anthropic-messages'
        ? 'anthropic-messages'
        : 'chat-completions';
    const authorization = { Authorization: `Bearer ${apiKey}` };
    return executeCandidates([{
      providerId: input.provider.id,
      model: input.model,
      transport: 'litellm-chat-completions',
      profile,
      execute: (text, requestOpts) => requestProviderHttpText({
        targets: {
          'chat-completions': {
            endpoint: joinProxyPath(baseUrl, '/v1/chat/completions'),
            headers: authorization,
            model: input.model,
          },
          responses: {
            endpoint: joinProxyPath(baseUrl, '/v1/responses'),
            headers: authorization,
            model: input.model,
          },
          'anthropic-messages': {
            endpoint: joinProxyPath(baseUrl, '/v1/messages'),
            headers: { ...authorization, 'anthropic-version': '2023-06-01' },
            model: toAnthropicApiModelId(input.model),
            ...(catalogModel?.maxOutput !== undefined ? { defaultMaxTokens: catalogModel.maxOutput } : {}),
          },
        },
        ...utilityRequestPlan({
          providerId: input.provider.id,
          agentKind: input.agentKind,
          model: input.model,
          catalogModel,
          wire: nativeWire,
          upstreamBase: baseUrl,
          chatFallback: true,
          disableReasoning: requestOpts?.disableReasoning ?? input.disableReasoning,
          reasoningEffort: requestOpts?.reasoningEffort ?? input.reasoningEffort,
        }),
        prompt: text,
        maxTokens: requestOpts?.maxTokens ?? input.maxTokens,
        timeoutMs: requestOpts?.timeoutMs ?? input.timeoutMs,
        signal: requestOpts?.signal ?? input.signal,
        ...(requestOpts?.parts ? { parts: requestOpts.parts } : {}),
        systemPrompt: requestOpts?.systemPrompt,
        onText: requestOpts?.onText,
        responseInstructions: requestOpts?.responseInstructions,
        beforeDispatch: requestOpts?.beforeDispatch
          ? () => requestOpts.beforeDispatch!({
              providerId: input.provider.id,
              agentKind: input.agentKind,
              model: input.model,
            })
          : undefined,
        credentialStillCurrent: requestOpts?.beforeDispatch
          ? () => readClaudeApiKey() === apiKey && effectiveXdGatewayBaseUrl().trim() === baseUrl
          : undefined,
        routeStillCurrent: requestOpts?.beforeDispatch ? input.routeStillCurrent : undefined,
        onUnauthorized: () => reportCindyGatewayKeyRejected(apiKey),
      }),
    }], prompt, [], input);
  }

  if (providerCatalogId(input.provider) === 'anthropic') {
    return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
  }

  if (isOpenAiSubscriptionProvider(input.provider)) {
    return requestUtilityTextWithinTimeout(async (signal) => {
      let lease: Awaited<ReturnType<NonNullable<OneShotCandidatesPorts['acquireSubscriptionAccount']>>> = null;
      try {
        let creds: Awaited<ReturnType<typeof getChatgptBridgeAuth>>;
        let credentialStillCurrent: (() => boolean) | undefined;
        try {
          const normalizedModel = catalogModel ? input.model.replace(/^chatgpt\//, '').replace(/\[1m\]$/, '') : undefined;
          lease = await ports.acquireSubscriptionAccount?.(
            input.provider.id, normalizedModel,
            [], false, { resuming: false, ...(input.reservePercent ? { reservePercent: input.reservePercent } : {}) },
          ) ?? null;
          if (signal.aborted) return cancelledUtilityTextResult(profile);
          let reserveCurrent: (() => boolean) | undefined;
          if (!lease && input.reservePercent) {
            if (input.provider.id !== 'openai' && ports.prepareCodexLoginReserve) {
              reserveCurrent = await ports.prepareCodexLoginReserve(input.provider.id, normalizedModel, input.reservePercent);
            }
            const belowReserve = reserveCurrent
              ? !reserveCurrent()
              : await ports.readLegacySubscriptionBelowReserve('openai', normalizedModel, input.reservePercent);
            if (signal.aborted) return cancelledUtilityTextResult(profile);
            if (belowReserve === true) {
              return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
            }
          }
          if (lease) {
            lease.assertDispatchable();
            lease.running(true);
          }
          if (input.beforeDispatch || lease) {
            const auth = await getChatgptBridgeAuthForDispatch(
              lease && input.provider.subscriptionPool === 'openai' ? 'openai' : input.provider.id,
              lease?.account,
            );
            creds = auth;
            credentialStillCurrent = () => {
              try { lease?.assertDispatchable(); return (reserveCurrent?.() ?? true) && auth.canDispatch(); }
              catch { return false; }
            };
          } else {
            creds = await (input.provider.id === 'openai' ? getChatgptBridgeAuth() : getChatgptBridgeAuth(input.provider.id));
          }
        } catch (error) {
          const temporary = error instanceof CodexAccountReadDeferred || isAccountServiceUnreachable(error);
          return {
            ok: false, reason: 'no_candidate',
            attempts: [skippedAttempt(profile, temporary ? 'auth_probe_failed' : 'not_authenticated')],
          };
        }
        if (signal.aborted) return cancelledUtilityTextResult(profile);
        if (!creds.accountId) {
          return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
        }
        const accountId = creds.accountId;
        const result = await executeCandidates([{
          providerId: input.provider.id,
          model: input.model,
          transport: 'codex-responses',
          profile,
          execute: (text, requestOpts) => requestProviderHttpText({
            targets: {
              responses: {
                endpoint: joinProxyPath(routing.upstream, '/responses'),
                headers: {
                  Authorization: `Bearer ${creds.accessToken}`,
                  'chatgpt-account-id': accountId,
                  'OpenAI-Beta': 'responses=experimental',
                  originator: 'codex_cli_rs',
                  session_id: randomUUID(),
                  accept: 'text/event-stream',
                },
                model: input.model.replace(/^chatgpt\//, '').replace(/\[1m\]$/, ''),
              },
            },
            ...utilityRequestPlan({
              providerId: input.provider.id,
              agentKind: input.agentKind,
              model: input.model.replace(/^chatgpt\//, ''),
              catalogModel,
              wire: 'responses',
              upstreamBase: routing.upstream,
              disableReasoning: requestOpts?.disableReasoning ?? input.disableReasoning,
              reasoningEffort: requestOpts?.reasoningEffort ?? input.reasoningEffort,
            }),
            prompt: text,
            maxTokens: requestOpts?.maxTokens ?? input.maxTokens,
            timeoutMs: requestOpts?.timeoutMs ?? input.timeoutMs,
            supportsMaxOutputTokens: false,
            signal,
            ...(requestOpts?.parts ? { parts: requestOpts.parts } : {}),
            systemPrompt: requestOpts?.systemPrompt,
            onText: requestOpts?.onText,
            responseInstructions: requestOpts?.responseInstructions,
            beforeDispatch: requestOpts?.beforeDispatch
              ? () => requestOpts.beforeDispatch!({
                  providerId: input.provider.id,
                  agentKind: input.agentKind,
                  model: input.model,
                })
              : undefined,
            credentialStillCurrent,
            routeStillCurrent: requestOpts?.beforeDispatch ? input.routeStillCurrent : undefined,
          }),
        }], prompt, [], { ...input, signal });
        if (lease && !result.ok && !signal.aborted) {
          const failure = result.attempts.find(attempt => attempt.httpStatus !== undefined);
          if (failure) lease.observeFailure({ errorStatus: failure.httpStatus }, input.model, 'run');
        }
        return result;
      } finally {
        lease?.release();
      }
    }, input.timeoutMs ?? 90_000, input.signal, () => cancelledUtilityTextResult(profile));
  }

  if (providerCatalogId(input.provider) === 'xai') {
    const credentialGeneration = input.beforeDispatch
      ? getGrokOAuthCredentialGeneration(input.provider.id) : undefined;
    let accessToken: string;
    try {
      accessToken = await (input.provider.id === 'xai' ? getGrokAccessToken() : getGrokAccessToken(input.provider.id));
    } catch {
      return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'not_authenticated')] };
    }
    if (input.signal?.aborted) return cancelledUtilityTextResult(profile);
    return executeCandidates([{
      providerId: input.provider.id,
      model: input.model,
      transport: 'codex-responses',
      profile,
      execute: (text, requestOpts) => requestProviderHttpText({
        targets: {
          responses: {
            endpoint: joinProxyPath(routing.upstream, '/responses'),
            headers: { Authorization: `Bearer ${accessToken}` },
            model: input.model.replace(/^xai\//, ''),
          },
        },
        ...utilityRequestPlan({
          providerId: input.provider.id,
          agentKind: input.agentKind,
          model: input.model.replace(/^xai\//, ''),
          catalogModel,
          wire: 'responses',
          upstreamBase: routing.upstream,
          disableReasoning: requestOpts?.disableReasoning ?? input.disableReasoning,
          reasoningEffort: requestOpts?.reasoningEffort ?? input.reasoningEffort,
          supportsReasoning: supportsXaiReasoning(input.model),
        }),
        prompt: text,
        maxTokens: requestOpts?.maxTokens ?? input.maxTokens,
        timeoutMs: requestOpts?.timeoutMs ?? input.timeoutMs,
        signal: requestOpts?.signal ?? input.signal,
        ...(requestOpts?.parts ? { parts: requestOpts.parts } : {}),
        systemPrompt: requestOpts?.systemPrompt,
        onText: requestOpts?.onText,
        responseInstructions: requestOpts?.responseInstructions,
        beforeDispatch: requestOpts?.beforeDispatch
          ? () => requestOpts.beforeDispatch!({
              providerId: input.provider.id,
              agentKind: input.agentKind,
              model: input.model,
            })
          : undefined,
        credentialStillCurrent: requestOpts?.beforeDispatch
          ? async () => {
              if (getGrokOAuthCredentialGeneration(input.provider.id) !== credentialGeneration) return false;
              try {
                await (input.provider.id === 'xai' ? getGrokAccessToken() : getGrokAccessToken(input.provider.id));
                return getGrokOAuthCredentialGeneration(input.provider.id) === credentialGeneration;
              } catch {
                return false;
              }
            }
          : undefined,
        routeStillCurrent: requestOpts?.beforeDispatch ? input.routeStillCurrent : undefined,
      }),
    }], prompt, [], input);
  }

  return { ok: false, reason: 'no_candidate', attempts: [skippedAttempt(profile, 'agent_unavailable')] };
}

function executeMeteredCandidate(candidate: UtilityTextCandidate, prompt: string, opts?: UtilityTextRequestOptions) {
  const current = usageContext.getStore();
  if (!current) return candidate.execute(prompt, opts);
  return usageContext.run({ ...current, route: { ...current.route, providerId: candidate.routeProviderId ?? candidate.providerId, model: candidate.model } }, () => candidate.execute(prompt, { ...opts, source: current.route.source, sessionId: current.route.sessionId }));
}

async function executeCandidates(
  candidates: UtilityTextCandidate[],
  prompt: string,
  attempts: UtilityTextAttempt[],
  opts?: UtilityTextRequestOptions,
): Promise<UtilityTextResult> {
  for (const candidate of candidates) {
      if (isProviderModelRouteDisabled(candidate.providerId, candidate.model)) {
        attempts.push(skippedAttempt(candidate.profile, 'model_unavailable'));
        continue;
      }
    try {
      const text = (await executeMeteredCandidate(candidate, prompt, opts)).trim();
      validateUtilityResponse(text, opts);
      log.info('explicit utility text provider succeeded', {
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
      });
      return {
        ok: true,
        text,
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        attempts: attempts.length > 0 ? attempts : undefined,
      };
    } catch (error) {
      const failure = classifyExecutionFailure(error);
      attempts.push(failedAttempt(candidate, failure));
      if (isCallerInterruption(error, failure)) continue;
      log.warn('explicit utility text provider failed', {
        providerId: candidate.providerId,
        model: candidate.model,
        transport: candidate.transport,
        wire: error instanceof UtilityTextExecutionError ? error.wire : undefined,
        reason: failure.reason,
        httpStatus: failure.httpStatus,
      });
    }
  }
  const reason = aggregateFailureReason(attempts.filter((attempt) => attempt.status === 'failed'));
  return { ok: false, reason, attempts };
}

async function resolveCodexCandidate(
  maker: Maker,
  profile: UtilityModelProfile,
): Promise<UtilityTextCandidateResolution> {
  const agentKind: AgentKind = 'codex';
  if (!maker.listAvailableAgents().includes(agentKind)) {
    log.debug('utility text candidate skipped: codex agent unavailable', { providerId: profile.id });
    return { attempt: skippedAttempt(profile, 'agent_unavailable') };
  }
  try {
    const auth = await maker.getAgentAuthState(agentKind);
    if (!auth.authenticated) {
      log.debug('utility text candidate skipped: codex not authenticated', {
      providerId: profile.id,
        reason: auth.errorReason,
      });
      return { attempt: skippedAttempt(profile, 'not_authenticated') };
    }
  } catch (error) {
    log.debug('utility text candidate skipped: codex auth probe failed', {
      providerId: profile.id,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { attempt: skippedAttempt(profile, 'auth_probe_failed') };
  }
  return {
    candidate: {
      routeProviderId: utilityProfileRouteProviderId(profile),
      providerId: profile.id,
      model: profile.model,
      transport: profile.transport,
      profile,
      execute: (prompt, opts) => {
        const current = usageContext.getStore();
        const route = current?.route ?? {
          providerId: utilityProfileRouteProviderId(profile),
          model: profile.model,
          source: opts?.source,
          sessionId: opts?.sessionId,
        };
        const observer = opts?.onUsage ?? current?.onUsage;
        return maker.oneShot(agentKind, prompt, {
          source: opts?.source,
          sessionId: opts?.sessionId,
          providerId: utilityProfileRouteProviderId(profile),
          model: profile.model,
          maxTokens: opts?.maxTokens,
          timeoutMs: opts?.timeoutMs,
          signal: opts?.signal,
          ...(opts?.parts ? { parts: opts.parts } : {}),
          systemPrompt: opts?.systemPrompt,
          responseInstructions: opts?.responseInstructions,
          onUsage: observer
            ? usage => observer(usage, { ...route, model: usage.model ?? route.model ?? profile.model, transport: 'agent-one-shot' })
            : undefined,
          beforeDispatch: opts?.beforeDispatch
            ? () => opts.beforeDispatch!({
              providerId: utilityProfileRouteProviderId(profile),
              agentKind,
              model: profile.model,
            })
            : undefined,
        });
      },
    },
  };
}

function resolveLiteLlmCandidate(profile: UtilityModelProfile): UtilityTextCandidateResolution {
  const apiKey = readClaudeApiKey();
  const baseUrl = claudeUpstreamEndpoint().trim();
  if (!apiKey || !baseUrl) {
    log.debug('utility text candidate skipped: LiteLLM credentials missing', {
      providerId: profile.id,
      apiKeyPresent: Boolean(apiKey),
      baseUrlPresent: Boolean(baseUrl),
    });
    return { attempt: skippedAttempt(profile, !apiKey ? 'api_key_missing' : 'endpoint_missing') };
  }
  return {
    candidate: {
      routeProviderId: utilityProfileRouteProviderId(profile),
      providerId: profile.id,
      model: profile.model,
      transport: profile.transport,
      profile,
      execute: (prompt, opts) => requestLiteLlmText({
        apiKey,
        baseUrl,
        model: profile.model,
        prompt,
        maxTokens: opts?.maxTokens,
        timeoutMs: opts?.timeoutMs,
        reasoningEffort: opts?.reasoningEffort,
        disableReasoning: opts?.disableReasoning,
        signal: opts?.signal,
        ...(opts?.parts ? { parts: opts.parts } : {}),
        systemPrompt: opts?.systemPrompt,
        onText: opts?.onText,
        responseInstructions: opts?.responseInstructions,
        beforeDispatch: opts?.beforeDispatch
          ? () => opts.beforeDispatch!({
            providerId: utilityProfileRouteProviderId(profile),
            agentKind: 'codex',
            model: profile.model,
          })
          : undefined,
        routeStillAllowed: () => !isUtilityRoutePaymentRequired(profile),
      }),
    },
  };
}

async function requestLiteLlmText(input: {
  apiKey: string;
  baseUrl: string;
  model: string;
  prompt: string;
  maxTokens?: number;
  timeoutMs?: number;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  disableReasoning?: boolean;
  signal?: AbortSignal;
  parts?: OneShotPart[];
  systemPrompt?: string;
  onText?: (text: string) => void;
  responseInstructions?: string;
  beforeDispatch?: () => Promise<boolean>;
  routeStillAllowed?: () => boolean;
}): Promise<string> {
  const controller = utilityRequestDeadline(input.signal, input.timeoutMs ?? 20_000);
  try {
    const instructions = [input.systemPrompt, input.responseInstructions]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n');
    let maxTokens = input.maxTokens;
    const send = async () => {
      if (input.beforeDispatch && !(await input.beforeDispatch())) {
        throw new UtilityTextExecutionError({ reason: 'request_failed' });
      }
      if (input.routeStillAllowed && !input.routeStillAllowed()) {
        throw new UtilityTextExecutionError({ reason: 'request_failed' });
      }
      return undiciFetch(joinProxyPath(input.baseUrl, '/v1/chat/completions'), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${input.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: input.model,
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          ...(input.disableReasoning
            ? { thinking: { type: 'disabled' } }
            : input.reasoningEffort
              ? { reasoning_effort: input.reasoningEffort }
              : {}),
          messages: [
            ...(instructions
              ? [{
                  role: 'system',
                  content: instructions,
                }]
              : []),
            { role: 'user', content: chatContent(input) },
          ],
        }),
      });
    };
    const response = await send();
    if (!response.ok) {
      if (response.status === 401) reportCindyGatewayKeyRejected(input.apiKey);
      const metadata = await observeRejectedResponse(response, 'chat-completions', input.model, [input.apiKey], [input.prompt, instructions]);
      throw new UtilityTextExecutionError(metadata);
    }
    const readBody = async (reply: typeof response) => {
      const parsed = await reply.json() as ChatCompletionBody;
      const failed = parsed && 'error' in parsed && parsed.error != null;
      const failure = failed ? checkProviderEnvelope(JSON.stringify({ error: parsed.error, message: parsed.message, code: parsed.code }),
        reply.status, [input.apiKey], [input.prompt, instructions]) : undefined;
      await recordUsage(parseAuxiliaryTokens(parsed, 'chat-completions'), 'chat-completions', input.model,
        typeof parsed?.model === 'string' ? parsed.model : undefined, failed);
      if (failure) throw failure;
      return parsed;
    };
    let parsed = await readBody(response);
    let text = chatCompletionChoicesText(parsed);
    const retryBudget = !text && maxTokens !== undefined
      && outputBudgetExhausted('chat-completions', parsed)
      ? reasoningRetryBudget(parsed, maxTokens)
      : 0;
    if (retryBudget > 0) {
      maxTokens = retryBudget;
      log.warn('utility text reasoning burned the output budget, retrying larger', {
        model: input.model,
        from: input.maxTokens,
        to: retryBudget,
      });
      const budgeted = await send();
      if (budgeted.ok) {
        parsed = await readBody(budgeted);
        text = chatCompletionChoicesText(parsed);
      } else {
        if (budgeted.status === 401) reportCindyGatewayKeyRejected(input.apiKey);
        const metadata = await observeRejectedResponse(budgeted, 'chat-completions', input.model, [input.apiKey], [input.prompt, instructions]);
        throw new UtilityTextExecutionError(metadata);
      }
    }
    if (!text) {
      log.warn('utility text chat-completions empty content', chatCompletionEmptyFingerprint(parsed));
      throw new UtilityTextExecutionError({ reason: 'empty_response' });
    }
    return text;
  } catch (error) {
    throw controller.failure(error);
  } finally {
    controller.dispose();
  }
}

type ProviderWire = 'chat-completions' | 'anthropic-messages' | 'responses';

function acceptsImages(model: CatalogModel | undefined, fallback = false): boolean {
  return model?.supportsImageInput ?? model?.modalities?.input.includes('image') ?? fallback;
}

function profileAcceptsImages(profile: UtilityModelProfile): boolean {
  const provider = getCatalog().providers.find(item => item.id === utilityProfileRouteProviderId(profile));
  const declared = profile.transport === 'litellm-chat-completions'
    ? [provider?.models.codex, ...Object.values(provider?.models ?? {})].flatMap(models => models ?? [])
    : provider?.models.codex ?? [];
  const model = declared.find(item => item.id === profile.model
    && (item.supportsImageInput !== undefined || item.modalities !== undefined));
  return acceptsImages(model, profile.supportsImageInput);
}

function chatContent(input: { parts?: OneShotPart[]; prompt: string }) {
  return input.parts?.map(part => part.type === 'image'
    ? { type: 'image_url', image_url: { url: part.url } } : part) ?? input.prompt;
}

function anthropicContent(input: { parts?: OneShotPart[]; prompt: string }) {
  return input.parts?.map(part => {
    if (part.type === 'text') return part;
    const mediaType = part.url.startsWith('data:image/png;') ? 'image/png' : 'image/jpeg';
    const data = part.url.slice(part.url.indexOf(',') + 1);
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
  }) ?? input.prompt;
}

function findProviderModel(
  provider: ReturnType<typeof getActiveCatalog>['providers'][number],
  agentKind: AgentKind,
  model: string,
) {
  return (provider.models[agentKind] ?? []).find((candidate) => candidate.id === model);
}

function appendProviderPath(baseUrl: string, suffix: string): string {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, '');
  const normalizedSuffix = `/${suffix.replace(/^\/+|\/+$/g, '')}`;
  const lowerBasePath = basePath.toLowerCase();
  const lowerSuffix = normalizedSuffix.toLowerCase();
  if (lowerBasePath === lowerSuffix || lowerBasePath.endsWith(lowerSuffix)) {
    url.pathname = basePath || normalizedSuffix;
  } else {
    url.pathname = `${basePath}${normalizedSuffix}`;
  }
  url.hash = '';
  return url.toString();
}

function toAnthropicApiModelId(model: string): string {
  return model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : model;
}

function joinAnthropicMessagesPath(baseUrl: string): string {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, '');
  const lowerBasePath = basePath.toLowerCase();
  if (lowerBasePath.endsWith('/v1/messages')) {
    url.pathname = basePath || '/v1/messages';
  } else {
    const suffix = /\/v1$/i.test(basePath) ? '/messages' : '/v1/messages';
    url.pathname = `${basePath}${suffix}` || '/v1/messages';
  }
  url.hash = '';
  return url.toString();
}

type ProviderWireTarget = {
  endpoint: string;
  headers?: Record<string, string>;
  publicHeaderNames?: ReadonlySet<string>;
  model: string;
  defaultMaxTokens?: number;
};

const NON_SECRET_REQUEST_HEADERS = new Set([
  'content-type', 'accept', 'user-agent', 'anthropic-version', 'openai-beta',
]);

const RESPONSES_MIN_OUTPUT_TOKENS = 16;

const TRANSIENT_CONNECTION_CODES: ReadonlySet<string> = new Set(['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT']);

function transientConnectionFailure(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const cause = error.cause;
  if (cause instanceof AggregateError) {
    return cause.errors.length > 0 && cause.errors.every(item =>
      item instanceof Error && !(item instanceof AggregateError)
      && TRANSIENT_CONNECTION_CODES.has(String((item as NodeJS.ErrnoException).code)));
  }
  return cause instanceof Error && TRANSIENT_CONNECTION_CODES.has(String((cause as NodeJS.ErrnoException).code));
}

function waitForConnectionRetry(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, 250);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

async function requestProviderHttpText(input: {
  targets: Partial<Record<ProviderWire, ProviderWireTarget>>;
  steps: readonly UtilityRequestStep[];
  memoryKey?: string;
  compat?: { harness: CompatibilityHarness; upstreamBase: string; chatOffViaCompat: boolean };
  prompt: string;
  maxTokens?: number;
  timeoutMs?: number;
  isOllama?: boolean;
  supportsMaxOutputTokens?: boolean;
  signal?: AbortSignal;
  parts?: OneShotPart[];
  systemPrompt?: string;
  onText?: (text: string) => void;
  responseInstructions?: string;
  beforeDispatch?: () => Promise<boolean>;
  credentialStillCurrent?: () => boolean | Promise<boolean>;
  routeStillCurrent?: () => boolean;
  onUnauthorized?: () => void;
  transportTrace?: UtilityTransportTrace;
}): Promise<string> {
  const controller = utilityRequestDeadline(input.signal, input.timeoutMs ?? 90_000);
  const trace = input.transportTrace;
  let currentWire: ProviderWire | undefined;
  let dispatches = 0;
  let started = false;
  try {
    const instructions = [input.systemPrompt, input.responseInstructions]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n');
    const targetFor = (step: UtilityRequestStep): ProviderWireTarget => {
      const target = input.targets[step.wire];
      if (!target) throw new UtilityTextExecutionError({ reason: 'request_failed' });
      return target;
    };
    const secretsFor = (step: UtilityRequestStep) => {
      const target = targetFor(step);
      return Object.entries(target.headers ?? {})
        .filter(([name]) => {
          const lower = name.toLowerCase();
          return !NON_SECRET_REQUEST_HEADERS.has(lower) && !target.publicHeaderNames?.has(lower);
        })
        .flatMap(([, value]) => [value, value.replace(/^[A-Za-z][A-Za-z0-9._-]*\s+/, '')]);
    };
    const bodyRead = () => {
      if (!controller.signal.aborted) trace?.observe('complete');
    };
    const rejected = (response: Awaited<ReturnType<typeof undiciFetch>>, step: UtilityRequestStep) =>
      observeRejectedResponse(response, step.wire, targetFor(step).model, secretsFor(step), [input.prompt, instructions], bodyRead);
    const read = (response: Awaited<ReturnType<typeof undiciFetch>>, step: UtilityRequestStep) =>
      observedStream(response, step.wire, targetFor(step).model, raw => {
        bodyRead();
        return checkProviderEnvelope(raw, response.status, secretsFor(step), [input.prompt, instructions]);
      }, input.onText);
    const buildBody = (step: UtilityRequestStep, raisedBudget?: number): Record<string, unknown> => {
      const { model, defaultMaxTokens } = targetFor(step);
      const minimal = step.minimalBody === true;
      const rung = step.rung;
      const effort = rung.kind === 'effort' ? rung.effort : undefined;
      const maxTokens = raisedBudget ?? (minimal ? undefined : input.maxTokens);
      if (step.wire === 'anthropic-messages') {
        return {
          model,
          max_tokens: maxTokens ?? defaultMaxTokens ?? 81_920,
          ...(instructions ? { system: instructions } : {}),
          ...(rung.kind === 'off' ? { thinking: { type: 'disabled' } } : {}),
          ...(effort ? { output_config: { effort } } : {}),
          ...(input.onText ? { stream: true } : {}),
          messages: [{ role: 'user', content: anthropicContent(input) }],
        };
      }
      const chatOffViaCompat = step.wire === 'chat-completions'
        && rung.kind === 'off'
        && input.isOllama !== true
        && input.compat?.chatOffViaCompat === true;
      const body: Record<string, unknown> = step.wire === 'responses'
        ? {
          model,
          input: [{ type: 'message', role: 'user', content: input.parts?.map(part => part.type === 'image'
            ? { type: 'input_image', image_url: part.url }
            : { type: 'input_text', text: part.text }) ?? [{ type: 'input_text', text: input.prompt }] }],
          ...(instructions ? { instructions } : {}),
          ...(!minimal ? { store: false, stream: true } : {}),
          ...(maxTokens !== undefined && input.supportsMaxOutputTokens !== false
            ? { max_output_tokens: Math.max(maxTokens, RESPONSES_MIN_OUTPUT_TOKENS) }
            : {}),
          ...(effort ? { reasoning: { effort } } : {}),
        }
        : {
          model,
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          ...(rung.kind === 'off'
            ? input.isOllama === true || chatOffViaCompat
              ? { reasoning_effort: 'none' }
              : { thinking: { type: 'disabled' }, reasoning_effort: 'minimal' }
            : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
          ...(input.onText ? { stream: true, ...(!minimal ? { stream_options: { include_usage: true } } : {}) } : {}),
          messages: [
            ...(instructions ? [{ role: 'system', content: instructions }] : []),
            { role: 'user', content: chatContent(input) },
          ],
        };
      if (minimal || !input.compat) return body;
      if (step.wire === 'chat-completions' && rung.kind === 'off' && !chatOffViaCompat) return body;
      const normalized = normalizeProviderRequest(body, {
        harness: input.compat.harness,
        protocol: step.wire === 'responses' ? 'openai-responses' : 'openai-chat',
        upstreamBase: input.compat.upstreamBase,
        model,
      });
      return normalized && typeof normalized === 'object' && !Array.isArray(normalized)
        ? normalized as Record<string, unknown>
        : body;
    };
    const canDispatch = async (): Promise<boolean> => {
      if (input.routeStillCurrent && !input.routeStillCurrent()) return false;
      if (input.beforeDispatch && !(await input.beforeDispatch())) return false;
      if (input.credentialStillCurrent && !(await input.credentialStillCurrent())) return false;
      if (input.routeStillCurrent && !input.routeStillCurrent()) return false;
      if (input.beforeDispatch && !(await input.beforeDispatch())) return false;
      return !input.routeStillCurrent || input.routeStillCurrent();
    };
    const context = auxiliaryRequestContext.getStore();
    const observe: Parameters<typeof undiciFetch>[2] = context || trace ? event => {
      trace?.observe(event);
      if (!context) return;
      if (event === 'dispatch') dispatches += 1;
      else started = true;
    } : undefined;
    const send = async (step: UtilityRequestStep, body: Record<string, unknown>) => {
      controller.signal.throwIfAborted();
      trace?.observe('prepare');
      if (!(await canDispatch())) {
        throw new UtilityTextExecutionError({ reason: 'request_failed' });
      }
      controller.signal.throwIfAborted();
      const target = targetFor(step);
      const received = await undiciFetch(target.endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          ...withProviderAppAttribution(target.endpoint, target.headers),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }, observe);
      trace?.observe('response');
      return received;
    };

    const memoryKey = input.memoryKey
      ? scopeUtilityMemoryKey(input.memoryKey, input.steps, {
        'chat-completions': input.targets['chat-completions']?.endpoint,
        responses: input.targets.responses?.endpoint,
        'anthropic-messages': input.targets['anthropic-messages']?.endpoint,
      })
      : undefined;
    let index = rememberedUtilityStepIndex(memoryKey, input.steps);
    let restartFromFirst = index > 0;
    const tried = new Set<number>([index]);
    let step = input.steps[index];
    if (!step) throw new UtilityTextExecutionError({ reason: 'request_failed' });
    currentWire = step.wire;
    let body = buildBody(step);
    let response: Awaited<ReturnType<typeof send>>;
    try {
      response = await send(step, body);
    } catch (error) {
      if (!context?.connectRetry || dispatches !== 1 || started || !transientConnectionFailure(error)) throw error;
      context.connectRetry = false;
      await waitForConnectionRetry(controller.signal);
      response = await send(step, body);
    }
    let requests = 1;
    while (!response.ok) {
      const metadata = await rejected(response, step);
      if (metadata.quotaExhausted) {
        if (response.status === 401) input.onUnauthorized?.();
        throw new UtilityTextExecutionError(metadata);
      }
      let next: number | null = null;
      if (requests < MAX_REASONING_REQUESTS && isUtilityParameterRejection(step, response.status)) {
        if (restartFromFirst) {
          forgetUtilityStep(memoryKey);
          const restartWire = response.status === 404 ? 'chat-completions' : step.wire;
          const restart = input.steps.findIndex((candidate) => candidate.wire === restartWire);
          next = restart >= 0 ? restart : null;
        } else {
          next = nextUtilityRequestStep(input.steps, index, response.status);
        }
      }
      restartFromFirst = false;
      let nextBody: Record<string, unknown> | undefined;
      while (next !== null) {
        const candidate = input.steps[next]!;
        if (!tried.has(next)) {
          const candidateBody = buildBody(candidate);
          if (candidate.wire !== step.wire || stableSnapshot(candidateBody) !== stableSnapshot(body)) {
            nextBody = candidateBody;
            break;
          }
        }
        next = next + 1 < input.steps.length ? next + 1 : null;
      }
      if (next === null || !nextBody) {
        if (response.status === 401) input.onUnauthorized?.();
        throw new UtilityTextExecutionError(metadata);
      }
      tried.add(next);
      log.debug('utility text request rejected, trying the next reasoning step', {
        status: response.status,
        from: utilityRequestStepKey(step),
        to: utilityRequestStepKey(input.steps[next]!),
      });
      index = next;
      step = input.steps[index]!;
      currentWire = step.wire;
      body = nextBody;
      response = await send(step, body);
      requests += 1;
    }
    let raw = await read(response, step);
    const parsed = responseStructure(step.wire, raw);
    let text = wireResponseText(step.wire, raw);
    const budgetIsSent = step.wire !== 'responses' || input.supportsMaxOutputTokens !== false;
    const retryBudget = !text
      && input.maxTokens !== undefined
      && budgetIsSent
      && outputBudgetExhausted(step.wire, parsed)
      ? reasoningRetryBudget(parsed, input.maxTokens)
      : 0;
    if (retryBudget > 0) {
      log.warn('utility text reasoning burned the output budget, retrying larger', {
        wire: step.wire,
        model: targetFor(step).model,
        from: input.maxTokens,
        to: retryBudget,
      });
      const budgeted = await send(step, buildBody(step, retryBudget));
      if (budgeted.ok) {
        raw = await read(budgeted, step);
        text = wireResponseText(step.wire, raw);
      } else {
        if (budgeted.status === 401) input.onUnauthorized?.();
        const metadata = await rejected(budgeted, step);
        throw new UtilityTextExecutionError(metadata);
      }
    }
    if (input.steps.length > 1) rememberUtilityStep(memoryKey, step);
    log.info('utility text request accepted', {
      wire: step.wire,
      step: utilityRequestStepKey(step),
      requests,
      ...(text && !controller.signal.aborted ? trace?.fields() : {}),
    });
    if (!text) {
      if (step.wire === 'chat-completions') {
        log.warn('utility text chat-completions empty content', chatCompletionEmptyFingerprint(parsed));
      }
      throw new UtilityTextExecutionError({ reason: 'empty_response' });
    }
    if (
      (input.credentialStillCurrent && !(await input.credentialStillCurrent()))
      || (input.routeStillCurrent && !input.routeStillCurrent())
    ) throw new UtilityTextExecutionError({ reason: 'request_failed' });
    return text;
  } catch (error) {
    const failure = controller.failure(error);
    if (dispatches > 0 && !started && transientConnectionFailure(error)) markUnsentConnection(failure.failure);
    failure.wire ??= currentWire;
    throw failure;
  } finally {
    controller.dispose();
  }
}

function utilityRequestPlan(input: {
  providerId: string;
  agentKind: AgentKind;
  model: string;
  catalogModel: CatalogModel | undefined;
  wire: ProviderWire;
  upstreamBase: string;
  chatFallback?: boolean;
  minimalBodyFallback?: boolean;
  disableReasoning?: boolean;
  reasoningEffort?: string;
  supportsReasoning?: boolean;
}): Pick<Parameters<typeof requestProviderHttpText>[0], 'steps' | 'memoryKey' | 'compat'> {
  const harness: CompatibilityHarness = input.agentKind;
  let mode: UtilityReasoningMode;
  if (input.disableReasoning) {
    const declaration: UtilityReasoningDeclaration =
      input.supportsReasoning === false
      || compatMarksNoReasoning({
        wire: input.wire,
        harness,
        upstreamBase: input.upstreamBase,
        model: input.model,
      })
        ? { kind: 'no-reasoning' }
        : utilityReasoningDeclaration(input.catalogModel);
    mode = { kind: 'ladder', declaration };
  } else {
    mode = {
      kind: 'fixed',
      rung: input.reasoningEffort && input.supportsReasoning !== false
        ? { kind: 'effort', effort: input.reasoningEffort }
        : { kind: 'omit' },
    };
  }
  const steps = buildUtilityRequestPlan({
    wire: input.wire,
    mode,
    chatFallback: input.chatFallback,
    minimalBodyFallback: input.minimalBodyFallback,
  });
  return {
    steps,
    memoryKey: steps.length > 1
      ? utilityReasoningMemoryKey({
        providerId: input.providerId,
        agentKind: input.agentKind,
        model: input.model,
        wire: input.wire,
        mode,
        routeRevision: getProviderRouteCredentialRevision(input.providerId),
        ownerScope: activeOwnerScopeKey(),
      })
      : undefined,
    compat: {
      harness,
      upstreamBase: input.upstreamBase,
      chatOffViaCompat: compatHasReasoningOff({ harness, upstreamBase: input.upstreamBase, model: input.model }),
    },
  };
}

type ChatCompletionBody = { model?: unknown; error?: unknown; message?: unknown; code?: unknown; choices?: Array<{ message?: { content?: unknown } }> };

const REASONING_RETRY_BUDGET_CEILING = 16_384;

function chatCompletionChoicesText(parsed: ChatCompletionBody): string {
  return (parsed.choices ?? [])
    .map((choice) => chatCompletionContentText(choice.message?.content))
    .join('')
    .trim();
}

function parseChatCompletionText(raw: string): string {
  try {
    return chatCompletionChoicesText(JSON.parse(raw) as ChatCompletionBody);
  } catch {
    return '';
  }
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function responseStructure(wire: ProviderWire, raw: string): unknown {
  const parsed = safeJsonParse(raw);
  if (parsed !== null || wire !== 'responses') return parsed;
  let terminal: unknown = null;
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const event = safeJsonParse(line.slice(5).trim()) as { response?: unknown } | null;
    if (event?.response) terminal = event.response;
  }
  return terminal;
}

function isSseResponse(raw: string): boolean {
  const trimmed = raw.trimStart();
  return trimmed.startsWith('data:') || trimmed.startsWith('event:') || trimmed.startsWith(':');
}

function wireResponseText(wire: ProviderWire, raw: string): string {
  if (isSseResponse(raw)) {
    const streamed = streamTextResult(raw);
    if (streamed) return streamed.trim();
  }
  return wire === 'responses'
    ? parseCodexResponseText(raw)
    : wire === 'anthropic-messages'
      ? parseAnthropicResponseText(raw)
      : parseChatCompletionText(raw);
}

function outputBudgetExhausted(wire: ProviderWire, parsed: unknown): boolean {
  if (typeof parsed !== 'object' || parsed === null) return false;
  if (wire === 'responses') {
    return (parsed as { incomplete_details?: { reason?: unknown } }).incomplete_details?.reason
      === 'max_output_tokens';
  }
  if (wire === 'anthropic-messages') {
    return (parsed as { stop_reason?: unknown }).stop_reason === 'max_tokens';
  }
  return chatCompletionEmptyFingerprint(parsed).finishReason === 'length';
}

function reasoningRetryBudget(parsed: unknown, requested: number): number {
  const usage = (parsed as { usage?: { completion_tokens?: unknown } } | null)?.usage;
  const burned = typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : 0;
  const raised = burned > 0
    ? Math.max(requested * 2, requested + burned + 512)
    : Math.max(requested * 4, 4096);
  const capped = Math.min(raised, REASONING_RETRY_BUDGET_CEILING);
  return capped > requested ? capped : 0;
}

function chatCompletionContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part !== 'object' || part === null) return '';
        const type = (part as { type?: unknown }).type;
        if (type !== undefined && type !== 'text') return '';
        const text = (part as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      })
      .join('');
  }
  return '';
}

function chatCompletionEmptyFingerprint(parsed: unknown): Record<string, unknown> {
  if (typeof parsed !== 'object' || parsed === null) return { shape: 'non-object' };
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return { shape: 'no-choices', topKeys: Object.keys(parsed).slice(0, 8) };
  }
  const first = choices[0] as { message?: unknown; finish_reason?: unknown };
  const message = (
    typeof first?.message === 'object' && first.message !== null ? first.message : {}
  ) as Record<string, unknown>;
  const content = message.content;
  return {
    contentType: Array.isArray(content) ? 'array' : content === null ? 'null' : typeof content,
    contentPartTypes: Array.isArray(content)
      ? content
          .slice(0, 6)
          .map((part) => (typeof part === 'object' && part !== null ? (part as { type?: unknown }).type : typeof part))
      : undefined,
    hasReasoningContent: typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0,
    hasReasoning: typeof message.reasoning === 'string' && message.reasoning.length > 0,
    finishReason: first?.finish_reason,
    messageKeys: Object.keys(message).slice(0, 8),
  };
}

const commandCodeSessionHeaders = new Set([
  'commandcode-session-id', 'x-claude-code-session-id', 'session-id', 'session_id',
  'x-session-affinity', 'x-deepseek-harness-session-id', 'agent-session-id', 'x-session-id',
]);

function ensureCommandCodeSession(endpoint: string, headers: Record<string, string>): void {
  const url = new URL(endpoint);
  if (url.origin !== 'https://api.commandcode.ai' || url.username || url.password
    || !/^\/provider\/v1\/(?:messages|responses|chat\/completions)\/?$/.test(url.pathname)) return;
  if (Object.entries(headers).some(([name, value]) => commandCodeSessionHeaders.has(name.toLowerCase()) && value.trim())) return;
  const key = Object.keys(headers).find(name => name.toLowerCase() === 'commandcode-session-id');
  headers[key ?? 'CommandCode-Session-Id'] = randomUUID();
}

async function requestCustomProviderText(input: {
  providerId: string;
  agentKind: AgentKind;
  catalogModel: CatalogModel | undefined;
  baseUrl: string;
  requestPath?: string;
  wireProtocol?: 'anthropic-messages' | 'openai-responses' | 'openai-chat';
  isOllama?: boolean;
  headers?: Record<string, string>;
  credential: string;
  authStrategy: 'api-key-header' | 'oauth-token' | 'none';
  model: string;
  prompt: string;
  maxTokens?: number;
  timeoutMs?: number;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  disableReasoning?: boolean;
  signal?: AbortSignal;
  parts?: OneShotPart[];
  systemPrompt?: string;
  onText?: (text: string) => void;
  responseInstructions?: string;
  beforeDispatch?: () => Promise<boolean>;
  credentialStillCurrent?: () => boolean | Promise<boolean>;
  routeStillCurrent?: () => boolean;
}): Promise<string> {
  const copilot = input.authStrategy === 'oauth-token'
    && !input.requestPath
    && /^https:\/\/api\.(?:(?:individual|business|enterprise)\.)?githubcopilot\.com(?:\/v1)?\/?$/i.test(input.baseUrl);
  const baseUrl = copilot ? resolveCopilotAccountUrl(input.baseUrl, input.credential) : input.baseUrl;
  const explicit = new Set(Object.keys(input.headers ?? {}).map(key => key.toLowerCase()));
  const headers: Record<string, string> = {
    ...(copilot ? withCopilotInferenceHeaders(baseUrl, input.headers) : input.headers),
    'Content-Type': 'application/json',
  };
  const publicHeaderNames = new Set<string>();
  if (copilot) {
    if (!explicit.has('x-initiator')) headers['X-Initiator'] = 'user';
    if (!explicit.has('openai-intent')) headers['Openai-Intent'] = 'conversation-edits';
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (!explicit.has(lower) && lower !== 'content-type' && lower !== 'authorization' && lower !== 'x-api-key') {
        publicHeaderNames.add(lower);
      }
    }
  }
  const wire: ProviderWire =
    input.wireProtocol === 'anthropic-messages'
      || (input.wireProtocol === undefined && input.agentKind === 'claude-code')
      ? 'anthropic-messages'
      : input.wireProtocol === 'openai-chat'
        ? 'chat-completions'
        : 'responses';
  const preserveLegacyApiKeyHeaders =
    input.authStrategy === 'api-key-header' && input.credential.length === 0;
  if (!preserveLegacyApiKeyHeaders) {
    for (const key of Object.keys(headers)) {
      const normalized = key.toLowerCase();
      if (normalized === 'x-api-key' || normalized === 'authorization') delete headers[key];
    }
  }
  if (input.credential) {
    headers.Authorization = `Bearer ${input.credential}`;
    if (wire === 'anthropic-messages' && input.authStrategy === 'api-key-header') {
      headers['x-api-key'] = input.credential;
    }
  }
  if (wire === 'anthropic-messages') {
    headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
  }
  const endpoint = input.requestPath
    ? appendProviderRequestPath(baseUrl, input.requestPath)
    : wire === 'responses'
      ? joinProxyPath(baseUrl, '/responses')
      : wire === 'chat-completions'
        ? joinProxyPath(baseUrl, '/chat/completions')
        : joinAnthropicMessagesPath(baseUrl);
  ensureCommandCodeSession(endpoint, headers);
  return requestProviderHttpText({
    targets: {
      [wire]: {
        endpoint,
        headers,
        ...(publicHeaderNames.size > 0 ? { publicHeaderNames } : {}),
        model: input.model,
        ...(input.catalogModel?.maxOutput !== undefined ? { defaultMaxTokens: input.catalogModel.maxOutput } : {}),
      },
    },
    ...utilityRequestPlan({
      providerId: input.providerId,
      agentKind: input.agentKind,
      model: input.model,
      catalogModel: input.catalogModel,
      wire,
      upstreamBase: baseUrl,
      minimalBodyFallback: true,
      disableReasoning: input.disableReasoning,
      reasoningEffort: input.reasoningEffort,
    }),
    prompt: input.prompt,
    maxTokens: input.maxTokens,
    timeoutMs: input.timeoutMs,
    isOllama: input.isOllama,
    signal: input.signal,
    ...(input.parts ? { parts: input.parts } : {}),
    systemPrompt: input.systemPrompt,
    onText: input.onText,
    responseInstructions: input.responseInstructions,
    beforeDispatch: input.beforeDispatch,
    credentialStillCurrent: input.credentialStillCurrent,
    routeStillCurrent: input.routeStillCurrent,
  });
}

function parseCodexResponseText(raw: string): string {
  if (raw.trimStart().startsWith('{')) {
    try {
      const json = JSON.parse(raw) as { output_text?: unknown; output?: Array<{ content?: Array<{ text?: unknown }> }> };
      if (typeof json.output_text === 'string') return json.output_text.trim();
      return (json.output ?? [])
        .flatMap((item) => item.content ?? [])
        .map((part) => typeof part.text === 'string' ? part.text : '')
        .join('')
        .trim();
    } catch {
      return '';
    }
  }
  let delta = '';
  let final = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const event = JSON.parse(payload) as {
        type?: string;
        delta?: string;
        response?: { output_text?: unknown; output?: Array<{ content?: Array<{ text?: unknown }> }> };
      };
      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') delta += event.delta;
      if (event.type === 'response.completed' && event.response) {
        if (typeof event.response.output_text === 'string') final = event.response.output_text;
        else {
          final = (event.response.output ?? [])
            .flatMap((item) => item.content ?? [])
            .map((part) => typeof part.text === 'string' ? part.text : '')
            .join('');
        }
      }
    } catch {
    }
  }
  return (final || delta).trim();
}

function parseAnthropicResponseText(raw: string): string {
  if (isSseResponse(raw) || raw.includes('\nevent:')) return streamTextResult(raw).trim();
  try {
    const json = JSON.parse(raw) as { content?: Array<{ type?: string; text?: unknown }> };
    return (json.content ?? [])
      .filter((part) => part.type === 'text')
      .map((part) => typeof part.text === 'string' ? part.text : '')
      .join('')
      .trim();
  } catch {
    return '';
  }
}

function skippedAttempt(
  profile: UtilityModelProfile,
  reason: Extract<UtilityTextAttemptReason,
    | 'unsupported_transport'
    | 'agent_unavailable'
    | 'model_unavailable'
    | 'not_authenticated'
    | 'auth_probe_failed'
    | 'api_key_missing'
    | 'endpoint_missing'>,
): UtilityTextAttempt {
  return {
    providerId: profile.id,
    model: profile.model,
    transport: profile.transport,
    status: 'skipped',
    reason,
  };
}

function classifyExecutionFailure(error: unknown): UtilityTextExecutionFailure {
  if (error instanceof UtilityTextExecutionError) {
    return error.failure;
  }
  if (error instanceof Error && (error.name === 'AbortError' || /timed?\s*out|timeout/i.test(error.message))) {
    return { reason: 'timeout' };
  }
  return { reason: 'request_failed' };
}

function failedAttempt(
  candidate: UtilityTextCandidate,
  failure: UtilityTextExecutionFailure,
): UtilityTextAttempt {
  const base = {
    providerId: candidate.providerId,
    model: candidate.model,
    transport: candidate.transport,
    status: 'failed' as const,
  };
  const attempt = { ...base, ...failure };
  copyUpstreamDetail(failure, attempt);
  return attempt;
}

function aggregateFailureReason(failedAttempts: UtilityTextAttempt[]): UtilityTextFailureReason {
  if (failedAttempts.length > 0 && failedAttempts.every((attempt) => attempt.reason === 'empty_response')) {
    return 'empty_response';
  }
  if (failedAttempts.length > 0 && failedAttempts.every((attempt) => attempt.reason === 'timeout')) {
    return 'timeout';
  }
  return 'all_candidates_failed';
}

function joinProxyPath(baseUrl: string, suffix: string): string {
  return appendProviderPath(baseUrl, suffix);
}

const meteredUtilityText = metered(requestUtilityText);
function requestWithDiagnostics(...args: Parameters<typeof requestUtilityText>) {
  const opts = args[2];
  const collect = opts?.source === 'auxiliary-model-connection-test'
    || (!!ports.captureAuxiliaryHealthObserver && !opts?.providerId && !opts?.agentKind && !opts?.bypassAuxiliaryModelHealth);
  return auxiliaryRequestContext.run({ collect: !opts?.parts && collect, connectRetry: false }, () => meteredUtilityText(...args));
}

return { captureAuxiliaryRoutes, isUtilityRoutePaymentRequired, agentSupportsOneShot, getUtilityTextCandidates, isUtilityRouteDisabled, requestUtilityText: requestWithDiagnostics, requestExplicitUtilityText: metered(requestExplicitUtilityText), createCustomAutoReviewFallback, requestDedicatedAutoReviewCandidateText: metered(requestDedicatedAutoReviewCandidateText, 'auto-review'), toAnthropicApiModelId };
}
