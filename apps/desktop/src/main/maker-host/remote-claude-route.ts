import { isClaudeSubscriptionProviderId } from './subscription-account-auth.js';

import type { RemoteClaudeRoute } from '@cindy/maker-core';
import type { RoutingDecision } from '@cindy/anthropic-compat-proxy';

import { readClaudeApiKey } from './auth-adapters.js';
import {
  isProviderRouteMutationInProgress,
  resolveProviderRouteDecision,
  type ResolvedProviderRouteDecision,
} from './provider-route.js';

const REMOTE_NO_AUTH_PLACEHOLDER = 'cindy-remote-no-auth';

const REMOTE_AGENT = 'claude-code' as const;

export async function resolveRemoteClaudeRoute(opts: {
  sessionId?: string;
  providerId?: string | null;
  model: string;
}): Promise<RemoteClaudeRoute | null> {
  const providerId = opts.providerId?.trim() || null;

  if (providerId && isClaudeSubscriptionProviderId(providerId)) {
    throw new Error(
      '[REMOTE_NATIVE_OAUTH_UNAVAILABLE] Claude subscriptions only run through this desktop\'s own Claude Code login; pick a gateway or API-key model for the remote session.',
    );
  }

  if (providerId && providerId !== 'xd') {
    if (isProviderRouteMutationInProgress(providerId)) {
      throw new Error(
        `[REMOTE_PROVIDER_UPDATING] provider "${providerId}" credentials are being updated on this desktop; retry in a moment`,
      );
    }
    const routed = await resolveProviderRouteDecision(providerId, REMOTE_AGENT, readClaudeApiKey(), opts.model, opts.sessionId);
    if (routed) {
      if (routed.routing.modelInterface && routed.routing.modelInterface.wireModelId !== opts.model) {
        throw new Error('[REMOTE_PROVIDER_UNSUPPORTED] this interface needs model-id rewriting, which remote Claude Code cannot express');
      }
      return materializeRoutedProvider(routed);
    }
    if (isProviderRouteMutationInProgress(providerId)) {
      throw new Error(
        `[REMOTE_PROVIDER_UPDATING] provider "${providerId}" credentials are being updated on this desktop; retry in a moment`,
      );
    }
    throw new Error(
      `[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" has no claude-code route on this desktop`,
    );
  }

  if (providerId === 'xd') return null;

  return null;
}

function materializeRoutedProvider(routed: ResolvedProviderRouteDecision): RemoteClaudeRoute {
  const { providerId, routing, decision } = routed;
  if (routing.disabled) {
    throw new Error(`[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" route is disabled`);
  }
  if (routing.headerOverrideState === 'unknown') {
    throw new Error(`[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" has unreadable custom headers`);
  }
  if (routing.wireProtocol && routing.wireProtocol !== 'anthropic-messages') {
    throw new Error(
      `[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" uses ${routing.wireProtocol}, which remote Claude Code sessions can't replicate`,
    );
  }
  if (routing.requestPath) {
    throw new Error(
      `[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" uses a custom request path, which remote Claude Code sessions can't replicate`,
    );
  }
  if (routing.modelIdRewrite) {
    throw new Error(
      `[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" needs model-id rewriting, which remote Claude Code sessions can't replicate`,
    );
  }
  if (routing.authStrategy === 'oauth-passthrough') {
    throw new Error(
      `[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" (oauth-passthrough) isn't supported on remote Claude Code sessions`,
    );
  }
  if (routing.authStrategy === 'oauth-token') {
    throw new Error(
      `[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" (oauth-token) isn't supported on remote Claude Code sessions: the bearer can't be refreshed remotely`,
    );
  }
  if (!decision) {
    throw new Error(
      `[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" route did not resolve to remote-usable credentials`,
    );
  }
  const endpoint = (decision.upstreamOverride ?? routing.upstream)?.trim();
  if (routing.authStrategy === 'none' && endpoint && isLoopbackUrl(endpoint)) {
    throw new Error(
      `[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" (no-auth loopback) isn't supported on remote Claude Code sessions: the loopback base URL would point at the remote host's localhost`,
    );
  }
  if (!endpoint) {
    throw new Error(`[REMOTE_PROVIDER_UNSUPPORTED] provider "${providerId}" has no upstream endpoint`);
  }
  return { endpoint, env: routeDecisionToCcEnv(decision) };
}

function routeDecisionToCcEnv(decision: RoutingDecision): Record<string, string> {
  const env: Record<string, string> = {};
  const headers: Record<string, string> = { ...(decision.headerOverride ?? {}) };
  const findHeaderKey = (name: string): string | undefined =>
    Object.keys(headers).find((k) => k.toLowerCase() === name);

  const xApiKeyKey = findHeaderKey('x-api-key');
  const authKey = findHeaderKey('authorization');
  if (xApiKeyKey) {
    env.ANTHROPIC_API_KEY = headers[xApiKeyKey];
    delete headers[xApiKeyKey];
  } else if (authKey) {
    env.ANTHROPIC_AUTH_TOKEN = stripBearer(headers[authKey]);
    delete headers[authKey];
  } else {
    env.ANTHROPIC_API_KEY = REMOTE_NO_AUTH_PLACEHOLDER;
  }
  if (Object.keys(headers).length > 0) {
    env.ANTHROPIC_CUSTOM_HEADERS = serializeCustomHeaders(headers);
  }
  return env;
}

function stripBearer(value: string): string {
  const m = /^\s*Bearer\s+(.*)$/i.exec(value);
  return m ? m[1] : value;
}

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost'
      || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
      || host === '::1'
      || host === '[::1]';
  } catch {
    return false;
  }
}

function serializeCustomHeaders(headers: Record<string, string>): string {
  const sanitize = (s: string): string => s.replace(/[\r\n]+/g, ' ').trim();
  return Object.entries(headers)
    .map(([name, value]) => `${sanitize(name)}: ${sanitize(value)}`)
    .join('\n');
}
