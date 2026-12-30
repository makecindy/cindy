import { holdError, type ProfileHold } from './profile-hold.js';
import { createAuxiliaryUsageRecorder } from '../../../desktop/src/main/usage/auxiliaryUsage.js';
import { createMemoryReviewOneShotCore } from '../../../desktop/src/main/maker-host/memory-review-one-shot-core.js';
import { createOneShotRouteGuard } from '../../../desktop/src/main/maker-host/oneShotRouteGuardCore.js';
import { verdictForModelRouteWithProviders } from '../../../desktop/src/main/maker-host/model-route-guard-catalog.js';
import type { AutoReviewDelegate, Maker } from '@cindy/maker-core';
import { createOneShotCandidates, DEDICATED_AUTO_REVIEW_CANDIDATES } from '../../../desktop/src/main/utility-model/oneShotCandidatesCore.js';
import { AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS, createAutoReviewModelRouter } from '../../../desktop/src/main/maker-host/autoReviewModelRouterCore.js';
import { createAutoPermissionReviewer } from '../../../desktop/src/main/maker-host/auto-permission-reviewer.js';
import { createAutoReviewAskText } from '../../../desktop/src/main/maker-host/autoReviewAskText.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { createToolLoopReviewer } from '../../../desktop/src/main/maker-host/tool-loop-reviewer.js';
import type { createAnthropicResponsesBridgeHost } from '../../../desktop/src/main/maker-host/anthropicResponsesBridgeHostCore.js';
import { hostOutbound } from '../outbound.mjs';
import { providerGroupCodexUsageSnapshot, providerGroupMemberUsageState } from '../../../desktop/src/main/provider-group/usage.js';
import { captureHostCodexUsageLogin, readHostCodexAccountUsage } from './codexAccountUsageCore.js';
import { readHostBoundSubscriptionBelowReserve } from '../device-link-usage-plugins.js';
import { createHostAuxiliaryModelChain } from './auxiliary-model-chain.js';
import type { HostAuxiliaryModels } from './auxiliary-models.js';
import type { createHostProviderConfig } from './provider-config.js';
import type { HostGateway } from './runtime.js';

type SubscriptionBridge = ReturnType<typeof createAnthropicResponsesBridgeHost>;
interface AutoReviewLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export const HOST_UTILITY_PROFILE_CHAIN_UNWIRED = 'The Host does not read the utility model profiles yet; only the auxiliary-model chain is wired';

export function createHostAutoReview(options: {
  userDataDir: string;
  getMaker(): Maker;
  hasQueuedWorkerUserInput?: AutoReviewDelegate['hasQueuedWorkerUserInput'];
  gateway?: HostGateway | null;
  reportGatewayKeyRejected?(key: string): void;
  providerConfig: ReturnType<typeof createHostProviderConfig>;
  bridge?: (() => SubscriptionBridge | null) | null;
  expandRouteRef?: (routeId: string) => string[];
  auxiliary?: HostAuxiliaryModels;
  logger: AutoReviewLogger;
}) {
  const config = options.providerConfig;
  const bridge = () => {
    const value = options.bridge?.() ?? null;
    if (!value) throw new Error('The ChatGPT subscription bridge needs the Host Codex runtime');
    return value;
  };
  const auxiliary = options.auxiliary;
  const { settings, chain } = auxiliary ?? createHostAuxiliaryModelChain({
    userDataDir: options.userDataDir,
    expandRouteRef: options.expandRouteRef,
  });
  const listRouteGuardProviders = () => config.publicViews(Boolean(options.gateway?.credential));
  const isOneShotRouteDisabled = createOneShotRouteGuard({
    listRouteGuardProviders,
    verdictForModelRoute: (...args) => verdictForModelRouteWithProviders(listRouteGuardProviders, ...args),
  });
  const oneShotFetch = auxiliary
    ? hostOutbound.admittedOutboundUndiciFetch(() => auxiliary.assertDispatchAllowed())
    : hostOutbound.outboundUndiciFetch;
  const oneShot = createOneShotCandidates({
    createUsageRecorder: createAuxiliaryUsageRecorder,
    async prepareCodexLoginReserve(providerId, model, reservePercent) {
      const current = captureHostCodexUsageLogin(providerId);
      const codexUsage = providerGroupCodexUsageSnapshot(await readHostCodexAccountUsage(providerId));
      const usage = providerGroupMemberUsageState({ codexUsage }, model, Date.now(), 'codex');
      const limited = usage.limited || ('quotaSpent' in usage && usage.quotaSpent === true);
      return () => current() && !limited && (usage.minWindowLeft == null || usage.minWindowLeft > reservePercent);
    },
    readLegacySubscriptionBelowReserve: (provider, model, reservePercent) =>
      readHostBoundSubscriptionBelowReserve(provider, '', model ?? '', reservePercent),
    readClaudeApiKey: () => options.gateway?.credential || null,
    getChatgptBridgeAuth: (...args) => bridge().getChatgptBridgeAuth(...args),
    getChatgptBridgeAuthForDispatch: (...args) => bridge().getChatgptBridgeAuthForDispatch(...args),
    getGrokAccessToken: (...args) => config.grok.getGrokAccessToken(...args),
    getGrokOAuthCredentialGeneration: (...args) => config.grok.getGrokOAuthCredentialGeneration(...args),
    readCachedGenericOAuthAccessToken: (...args) => config.oauth.readCachedGenericOAuthAccessToken(...args),
    readGenericOAuthAccessToken: (...args) => config.oauth.readGenericOAuthAccessToken(...args),
    getGenericOAuthLoginGeneration: (...args) => config.oauth.getGenericOAuthLoginGeneration(...args),
    undiciFetch: (...args) => {
      auxiliary?.assertDispatchAllowed();
      return oneShotFetch(...args);
    },
    claudeUpstreamEndpoint: () => options.gateway?.endpoint ?? '',
    reportCindyGatewayKeyRejected: key => { if (key) options.reportGatewayKeyRejected?.(key); },
    readCustomProviderKey: (providerId, agent) => config.readKey(providerId, agent),
    ensureManagedOllamaReadyForSession: async () => { throw new Error('The Host does not run the managed local model runtime'); },
    getUtilityModelChainProfiles: () => { throw new Error(HOST_UTILITY_PROFILE_CHAIN_UNWIRED); },
    getEffectiveAuxiliaryModelChain: () => chain.getEffectiveAuxiliaryModelChain(),
    ...auxiliary?.oneShotHealth,
  });
  const requestAutoReviewText = createAutoReviewModelRouter({
    logger: options.logger,
    candidates: DEDICATED_AUTO_REVIEW_CANDIDATES,
    requestCandidate: (...args) => oneShot.requestDedicatedAutoReviewCandidateText(...args),
    createAuxiliaryFallback: () => oneShot.createCustomAutoReviewFallback(),
  });
  const reviewAutoPermissionAction: AutoReviewDelegate = createAutoPermissionReviewer({
    logger: options.logger,
    managesRetries: true,
    resolveRequestTimeoutMs: () => AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS,
    requestText: (request, prompt, { signal }) => requestAutoReviewText(prompt, signal, request.sessionId),
    hostAskText: createAutoReviewAskText(createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).t),
  });
  const toolLoopReviewer = createToolLoopReviewer({
    requestText: (prompt, opts) => oneShot.requestUtilityText(options.getMaker(), prompt, { ...opts, source: 'tool-loop-review' }),
  });
  const memoryReview = (profileHold: () => ProfileHold | null) => {
    const assertNotHeld = () => {
      const held = profileHold();
      if (held) throw holdError(held);
    };
    const isDisabled = isOneShotRouteDisabled;
    const review = createMemoryReviewOneShotCore({
      getMaker: options.getMaker,
      requestText: (maker, prompt, opts) => oneShot.requestUtilityText(maker, prompt, {
        ...opts,
        beforeDispatch: async () => !profileHold(),
      }),
    });
    return {
      isOneShotRouteDisabled: async (agent: Parameters<typeof isDisabled>[0]) => {
        assertNotHeld();
        const disabled = await isDisabled(agent);
        assertNotHeld();
        return disabled;
      },
      reviewOneShot: async (...args: Parameters<typeof review>) => {
        assertNotHeld();
        const result = await review(...args);
        if (result === null) assertNotHeld();
        return result;
      },
    };
  };
  let contextResolver: AutoReviewDelegate['prepareRequest'];
  reviewAutoPermissionAction.hasQueuedWorkerUserInput = options.hasQueuedWorkerUserInput;
  reviewAutoPermissionAction.prepareRequest = async request => {
    if (!contextResolver) throw new Error('Authorization context is not ready');
    return contextResolver(request);
  };
  return {
    reviewAutoPermissionAction, toolLoopReviewer, oneShot, settings, chain, isOneShotRouteDisabled, memoryReview,
    setContextResolver(resolver: AutoReviewDelegate['prepareRequest']) { contextResolver = resolver; },
  };
}
