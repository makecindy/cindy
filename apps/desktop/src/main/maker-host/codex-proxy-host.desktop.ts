import { hasAttestedCodexDescendantMcpContext, canCodexDescendantCallGhost, getAttestedCodexDescendantWorkingDir } from '../mcp-integrations/codexEnvironment.desktop.js';
import { isAgentPluginToolAvailableByInstance } from '../mcp-integrations/ghost.desktop.js';
import { isBotAuthorizationSession } from '../maker-ipc/botAuthorizationHost.js';
import { bearerKeyFromHeaders, reportCindyGatewayKeyRejected } from '../model-access/gatewayKeyRejection.js';
import { createAttachmentRecovery, createRequestSizeController } from './oversized-attachment-recovery.js';
import { restrictSubscriptionRequest, withSubscriptionFastRequestPolicy } from './subscription-fast-request-policy.js';
import { transformWebSocketModelRequest, withRuntimeModelRequestPolicy } from './runtime-model-request-policy.js';
import { peekGrokAccessToken } from './grok-oauth-login.desktop.js';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from './subscription-account-auth.js';

import {
  buildCodexGatewayBaseUrl,
  CODEX_OAUTH_UPSTREAM,
} from './codex-gateway-config.desktop.js';
import { claudeUpstreamEndpoint } from './runtime-configs.js';
import { isOpenAiSubscriptionProviderId } from './codex-account-auth.desktop.js';
import { createXaiProxyAuthInvalidationObserver } from './xai-auth-invalidation-host.js';
import { resolveDesktopOutboundProxy } from './outbound-proxy-resolver.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import { readSilentEncryptedRetrySettings } from './silent-encrypted-retry-store.js';
import { recordXaiRateLimitSnapshot } from '../usageBroadcaster.js';
import {
  CODEX_IMAGE_GENERATION_ACTOR_HEADER,
  codexCustomProviderRoutesSignature,
  findCodexAppliedCustomProviderRoute,
  isCodexCustomProviderNamespacePath,
  parseCodexCustomProviderPath,
  relativeProviderRequestPath,
  setCodexAppliedCustomProviderRoutes as setAppliedCustomProviderRoutes,
  type CodexCustomProviderRoute,
} from './codex-custom-provider-route.js';
import { createCodexProxyHost } from './codex-proxy-host.js';
function isCodexDescendantReadbackCurrent(threadId: string, rootThreadId: string, sessionId: string, instance: string, tool: string): boolean {
  try {
    const workingDir = getAttestedCodexDescendantWorkingDir(threadId, rootThreadId, sessionId);
    return workingDir !== undefined && isAgentPluginToolAvailableByInstance(instance, tool, workingDir);
  } catch { return false; }
}

async function canCodexDescendantReadback(threadId: string, rootThreadId: string, sessionId: string, instance: string, tool: string): Promise<boolean> {
  try {
    if (await isBotAuthorizationSession(sessionId)) return false;
    return isCodexDescendantReadbackCurrent(threadId, rootThreadId, sessionId, instance, tool) &&
      await canCodexDescendantCallGhost(threadId, rootThreadId, sessionId) &&
      isCodexDescendantReadbackCurrent(threadId, rootThreadId, sessionId, instance, tool);
  } catch { return false; }
}

export type { CodexObservedSubagentIdentity, CodexProxyAuthInjection } from './codex-proxy-host.js';
export { extractCodexUpstreamCapacitySignal, shouldCompactCodexWebSocketFrame } from './codex-proxy-host.js';
import { desktopRequestDeltaStatus } from '../model-access/requestDeltaStatus.desktop.js';

export const { setCodexAppliedCustomProviderRoutes, getCodexBudgetResponse, getCodexLocalRequestBodyLimit, hasCodexUpstreamServerError, getRejectedCodexDownshiftModel, getObservedCodexUpstreamCapacity, subscribeCodexUpstreamCapacity, armCodexHttpRecovery, setCodexProxyAuthInjection, clearCodexProxyAuthInjection, getCodexProxyAuthInjectionState, getCodexProxyAuthInjection, setCodexSubagentOAuthReader, setCodexProxyGatewayKeyReader, getObservedCodexSubagentIdentity, chatBridgeSystemMessagePolicyForRoute, chatBridgeCapabilitiesForRoute, resolveXaiCodexCatalogModel, createCrossProviderCompactionCompatTransform, decideCodexRoute, createCodexGuestRoutingGuard, createModelRoutingTransform, getCodexThreadUpstreamOrigin, resetCodexThreadUpstreamForTest, withCodexUpstreamRecording, ensureCodexProxyReady, ensureCodexControlPlaneProxyReady, isCodexControlPlaneProxyHandleReady, getCodexControlPlaneProxyEndpoint, ensureCodexCustomContextProxyReady, isCodexCustomContextProxyHandleReady, getCodexCustomContextProxyEndpoint, releaseCodexCustomContextProxy, getCodexProxyEndpoint, registerComposed, registerReviewerRouteContext, registerChildThread, unregister, isCodexProxyHandleReady, disposeCodexProxy } = createCodexProxyHost({ isRequestDeltaEnabled: () => desktopRequestDeltaStatus.isEnabled(), hasAttestedCodexDescendantMcpContext, canCodexDescendantCallGhost, isCodexDescendantReadbackCurrent, canCodexDescendantReadback, diagnoseLocalResponsesLifecycle: true, bearerKeyFromHeaders, reportCindyGatewayKeyRejected, createAttachmentRecovery, createRequestSizeController, restrictSubscriptionRequest, withSubscriptionFastRequestPolicy, withRuntimeModelRequestPolicy: (...args) => withRuntimeModelRequestPolicy(...args), transformWebSocketModelRequest: (...args) => transformWebSocketModelRequest(...args), peekGrokAccessToken, isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId, buildCodexGatewayBaseUrl, CODEX_OAUTH_UPSTREAM, claudeUpstreamEndpoint, isOpenAiSubscriptionProviderId, createXaiProxyAuthInvalidationObserver, resolveDesktopOutboundProxy, outboundFetch, readSilentEncryptedRetrySettings, recordXaiRateLimitSnapshot, CODEX_IMAGE_GENERATION_ACTOR_HEADER, codexCustomProviderRoutesSignature, findCodexAppliedCustomProviderRoute, isCodexCustomProviderNamespacePath, parseCodexCustomProviderPath, relativeProviderRequestPath, setAppliedCustomProviderRoutes });
