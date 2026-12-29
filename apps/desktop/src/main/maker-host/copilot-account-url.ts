import { copilotModelsUrl, PROVIDER_MODEL_CATALOG, type RoutingDescriptor } from '@cindy/model-providers';
import type { RequestTransformCtx, RoutingDecision } from '@cindy/anthropic-compat-proxy';

let cachedCopilotInferenceHeaders: Record<string, string> | undefined | null = null;
function getCopilotInferenceHeaders(): Record<string, string> | undefined {
  if (cachedCopilotInferenceHeaders === null) {
    cachedCopilotInferenceHeaders = PROVIDER_MODEL_CATALOG.providers['github-copilot']
      ?.find(row => row.execution.pi.headers && Object.keys(row.execution.pi.headers).length)?.execution.pi.headers;
  }
  return cachedCopilotInferenceHeaders;
}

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

function withCopilotHeaderDefaults(
  decision: RoutingDecision | null,
  eligible: boolean,
  headers: Readonly<Record<string, string>>,
): RoutingDecision | null {
  if (!eligible || !decision?.upstreamOverride || decision.localHandler) return decision;
  if (!copilotModelsUrl(decision.upstreamOverride)) return decision;
  const copilotInferenceHeaders = getCopilotInferenceHeaders();
  if (!copilotInferenceHeaders) return decision;
  const existing = new Set([
    ...Object.keys(headers), ...Object.keys(decision.headerOverride ?? {}), ...(decision.headerDelete ?? []),
  ].map(name => name.toLowerCase()));
  const defaults = Object.entries(copilotInferenceHeaders).filter(([name]) => !existing.has(name.toLowerCase()));
  if (defaults.length === 0) return decision;
  return { ...decision, headerOverride: { ...decision.headerOverride, ...Object.fromEntries(defaults) } };
}

function copilotInferencePathEligible(
  routing: RoutingDescriptor | null | undefined,
  path: string,
): boolean {
  return /^\/(?:v1\/)?responses\/?$/.test(path) ||
    (routing?.catalogPresetId === 'github-copilot' && /^\/(?:v1\/messages|(?:v1\/)?chat\/completions)\/?$/.test(path));
}

export function withCopilotForwardHeaders(
  decision: RoutingDecision | null,
  eligible: boolean,
  ctx: RequestTransformCtx,
): RoutingDecision | null {
  return withCopilotHeaderDefaults(decision, eligible && ctx.method === 'POST', ctx.headers);
}

export function withCopilotModelForwardHeaders(
  decision: RoutingDecision | null,
  routing: RoutingDescriptor | null | undefined,
  ctx: RequestTransformCtx,
): RoutingDecision | null {
  const path = (decision?.pathOverride ?? ctx.url).split('?', 1)[0];
  const inference = copilotInferencePathEligible(routing, path);
  return withCopilotForwardHeaders(decision, routing?.authStrategy === 'oauth-token' && inference, ctx);
}

export function withCopilotWebSocketHeaders(
  decision: RoutingDecision | null,
  routing: RoutingDescriptor | null | undefined,
  path: string,
  headers: Readonly<Record<string, string>>,
): RoutingDecision | null {
  const inference = copilotInferencePathEligible(routing, path.split('?', 1)[0]);
  return withCopilotHeaderDefaults(decision, routing?.authStrategy === 'oauth-token' && inference, headers);
}

export function copilotModelsRequest(value: string): { url: string; headers: Record<string, string> } | undefined {
  const url = copilotModelsUrl(value);
  if (!url) return undefined;
  const headers = Object.fromEntries(Object.entries(
    PROVIDER_MODEL_CATALOG.providers['github-copilot']?.[0]?.execution.pi.headers ?? {},
  ).map(([key, value]) => [key.toLowerCase(), value]));
  return { url: url.toString(), headers };
}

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
  }
  return value;
}
