import { copilotModelsUrl, PROVIDER_MODEL_CATALOG, type RoutingDescriptor } from '@cindy/model-providers';
import type { RequestTransformCtx, RoutingDecision } from '@cindy/anthropic-compat-proxy';

// These public client defaults belong to the Copilot connection across inference APIs.
let cachedCopilotInferenceHeaders: Record<string, string> | undefined | null = null;
function getCopilotInferenceHeaders(): Record<string, string> | undefined {
  if (cachedCopilotInferenceHeaders === null) {
    cachedCopilotInferenceHeaders = PROVIDER_MODEL_CATALOG.providers['github-copilot']
      ?.find(row => row.execution.pi.headers && Object.keys(row.execution.pi.headers).length)?.execution.pi.headers;
  }
  return cachedCopilotInferenceHeaders;
}

/** Fill only missing inference headers on the official account API. */
export function withCopilotInferenceHeaders(upstream: string, headers: Record<string, string> = {}): Record<string, string> {
  if (!copilotModelsUrl(upstream)) return headers;
  const copilotInferenceHeaders = getCopilotInferenceHeaders();
  if (!copilotInferenceHeaders) return headers;
  const existing = new Set(Object.keys(headers).map(name => name.toLowerCase()));
  return {
    ...headers,
    ...Object.fromEntries(Object.entries(copilotInferenceHeaders).filter(([name]) => !existing.has(name.toLowerCase()))),
  };
}

/** Preserve the transparent route, including its path and payload. */
export function withCopilotForwardHeaders(
  decision: RoutingDecision | null,
  eligible: boolean,
  ctx: RequestTransformCtx,
): RoutingDecision | null {
  if (!eligible || ctx.method !== 'POST' || !decision?.upstreamOverride || decision.localHandler) return decision;
  if (!copilotModelsUrl(decision.upstreamOverride)) return decision;
  const copilotInferenceHeaders = getCopilotInferenceHeaders();
  if (!copilotInferenceHeaders) return decision;
  const existing = new Set([
    ...Object.keys(ctx.headers), ...Object.keys(decision.headerOverride ?? {}), ...(decision.headerDelete ?? []),
  ].map(name => name.toLowerCase()));
  const defaults = Object.entries(copilotInferenceHeaders).filter(([name]) => !existing.has(name.toLowerCase()));
  if (defaults.length === 0) return decision;
  return { ...decision, headerOverride: { ...decision.headerOverride, ...Object.fromEntries(defaults) } };
}

// OAuth Pi requests go through the loopback proxy, including provider-pinned children.
// Apply account defaults only after the real upstream and the inference path are known.
export function withCopilotModelForwardHeaders(
  decision: RoutingDecision | null,
  routing: RoutingDescriptor | null | undefined,
  ctx: RequestTransformCtx,
): RoutingDecision | null {
  const path = (decision?.pathOverride ?? ctx.url).split('?', 1)[0];
  const inference = /^\/(?:v1\/)?responses\/?$/.test(path) ||
    (routing?.catalogPresetId === 'github-copilot' && /^\/(?:v1\/messages|(?:v1\/)?chat\/completions)\/?$/.test(path));
  return withCopilotForwardHeaders(decision, routing?.authStrategy === 'oauth-token' && inference, ctx);
}

/** Discovery has its own path and client identity, independent of inference API. */
export function copilotModelsRequest(value: string): { url: string; headers: Record<string, string> } | undefined {
  const url = copilotModelsUrl(value);
  if (!url) return undefined;
  const headers = Object.fromEntries(Object.entries(
    PROVIDER_MODEL_CATALOG.providers['github-copilot']?.[0]?.execution.pi.headers ?? {},
  ).map(([key, value]) => [key.toLowerCase(), value]));
  return { url: url.toString(), headers };
}

/** Copilot inference tokens assign one of three official account API hosts. */
export function resolveCopilotAccountUrl(value: string, token: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.hostname === 'api.individual.githubcopilot.com') {
      const host = token.match(/(?:^|;)proxy-ep=(proxy\.(?:individual|business|enterprise)\.githubcopilot\.com)(?:;|$)/)?.[1];
      if (host) {
        url.hostname = host.replace(/^proxy\./, 'api.');
        return url.toString().replace(/\/$/, '');
      }
    }
  } catch {
    // Keep invalid endpoints for the caller's existing URL validation/error path.
  }
  return value;
}
