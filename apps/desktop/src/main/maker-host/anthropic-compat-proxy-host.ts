import type { RoutingTransform } from '@cindy/anthropic-compat-proxy';
import { createAttachmentRecovery, createRequestSizeController } from './oversized-attachment-recovery.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import { isOpenAiSubscriptionProviderId } from './codex-account-auth.desktop.js';
import { createPiWebSocketRequestPreparer, resolvePiWebSocketUpstream, piWebSocketTransforms } from './pi-subscription-websocket.js';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from './subscription-account-auth.js';
import { getPiNativeSubscriptionHandler, getResponsesBridgeHandler } from './anthropic-responses-bridge-host.js';
import { subscriptionRequestAllowsFast, withSubscriptionFastRequestPolicy } from './subscription-fast-request-policy.js';
import { withRuntimeModelRequestPolicy } from './runtime-model-request-policy.js';
import { resolveDesktopOutboundProxy } from './outbound-proxy-resolver.js';
import { claudeUpstreamEndpoint } from './runtime-configs.js';
import { readSilentEncryptedRetrySettings } from './silent-encrypted-retry-store.js';
import { createAnthropicCompatProxyHost } from './anthropicCompatProxyHostCore.js';

import { desktopRequestDeltaStatus } from '../model-access/requestDeltaStatus.desktop.js';

const desktopProxy = createAnthropicCompatProxyHost({
  isRequestDeltaEnabled: () => desktopRequestDeltaStatus.isEnabled(),
  createAttachmentRecovery: (...args) => createAttachmentRecovery(...args),
  createRequestSizeController: (...args) => createRequestSizeController(...args),
  outboundFetch: (...args) => outboundFetch(...args),
  isOpenAiSubscriptionProviderId: (...args) => isOpenAiSubscriptionProviderId(...args),
  createPiWebSocketRequestPreparer: (...args) => createPiWebSocketRequestPreparer(...args),
  resolvePiWebSocketUpstream: (...args) => resolvePiWebSocketUpstream(...args),
  piWebSocketTransforms: (...args) => piWebSocketTransforms(...args),
  isClaudeSubscriptionProviderId: (...args) => isClaudeSubscriptionProviderId(...args),
  isXaiSubscriptionProviderId: (...args) => isXaiSubscriptionProviderId(...args),
  getPiNativeSubscriptionHandler: (...args) => getPiNativeSubscriptionHandler(...args),
  getResponsesBridgeHandler: (...args) => getResponsesBridgeHandler(...args),
  subscriptionRequestAllowsFast: (...args) => subscriptionRequestAllowsFast(...args),
  withSubscriptionFastRequestPolicy: (...args) => withSubscriptionFastRequestPolicy(...args),
  withRuntimeModelRequestPolicy: (...args) => withRuntimeModelRequestPolicy(...args),
  resolveDesktopOutboundProxy: (...args) => resolveDesktopOutboundProxy(...args),
  claudeUpstreamEndpoint: (...args) => claudeUpstreamEndpoint(...args),
  readSilentEncryptedRetrySettings: (...args) => readSilentEncryptedRetrySettings(...args),
});

export function setClaudeProxyGatewayKeyReader(fn: () => string | null): void {
  desktopProxy.setClaudeProxyGatewayKeyReader(fn);
}

export function setClaudeProxyOAuthSpawnChecker(fn: () => boolean): void {
  desktopProxy.setClaudeProxyOAuthSpawnChecker(fn);
}

export function setClaudeProxySessionIdResolver(
  fn: (sdkSessionId: string) => string | null,
): void {
  desktopProxy.setClaudeProxySessionIdResolver(fn);
}

export function setClaudeProxyOwnerBoundaryPendingChecker(fn: () => boolean): void {
  desktopProxy.setClaudeProxyOwnerBoundaryPendingChecker(fn);
}

export function setClaudeProxyOwnerScopeKeyReader(fn: () => string): void {
  desktopProxy.setClaudeProxyOwnerScopeKeyReader(fn);
}

export function piGatewayRequestAgent(
  requestUrl: string,
): 'claude-code' | 'codex' {
  return desktopProxy.piGatewayRequestAgent(requestUrl);
}

export function createModelRoutingTransform(): RoutingTransform {
  return desktopProxy.createModelRoutingTransform();
}

export async function ensureAnthropicCompatProxyReady(): Promise<void> {
  return await desktopProxy.ensureAnthropicCompatProxyReady();
}

export function isAnthropicCompatProxyHandleReady(): boolean {
  return desktopProxy.isAnthropicCompatProxyHandleReady();
}

export function getClaudeEndpoint(): string {
  return desktopProxy.getClaudeEndpoint();
}

export function resolveClaudeAgentEndpoint(): Promise<string> {
  return desktopProxy.resolveClaudeAgentEndpoint();
}

export async function disposeAnthropicCompatProxy(): Promise<void> {
  return await desktopProxy.disposeAnthropicCompatProxy();
}
