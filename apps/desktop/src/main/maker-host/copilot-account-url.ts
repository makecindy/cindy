import { copilotModelsUrl, PROVIDER_MODEL_CATALOG, type DiscoveredModel, type RoutingDescriptor } from '@cindy/model-providers';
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

export function copilotAutoCandidates(value: unknown): Record<string, unknown>[] {
  if (!value || typeof value !== 'object' || !('data' in value) || !Array.isArray(value.data)) return [];
  return value.data.filter((model): model is Record<string, unknown> =>
    model && typeof model === 'object' && typeof model.id === 'string' && model.id !== 'auto' &&
    model.policy?.state !== 'disabled' && model.capabilities?.type === 'chat' &&
    (model.auto === true || typeof model.billing?.auto_discount === 'number'));
}

function positiveTokenLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function copilotAutoModelLimits(candidate: Record<string, unknown>, model?: DiscoveredModel) {
  const capabilities = candidate.capabilities as { limits?: Record<string, unknown> } | undefined;
  const limits = capabilities?.limits;
  const window = positiveTokenLimit(limits?.max_context_window_tokens) ?? model?.contextWindow;
  const prompt = positiveTokenLimit(limits?.max_prompt_tokens);
  return {
    contextWindow: window === undefined ? prompt : Math.min(window, prompt ?? window),
    maxOutput: positiveTokenLimit(limits?.max_output_tokens) ?? model?.discoveredMetadata?.maxOutputTokens,
  };
}

export function withCopilotAutoModel(models: DiscoveredModel[], payload: unknown): DiscoveredModel[] {
  const candidates = copilotAutoCandidates(payload);
  const fixed = models.filter(model => model.id !== 'auto');
  if (!candidates.length) return fixed;
  const pool = candidates.map(candidate => copilotAutoModelLimits(candidate, fixed.find(model => model.id === candidate.id)));
  const windows = pool.flatMap(({ contextWindow }) => contextWindow === undefined ? [] : [contextWindow]);
  const outputs = pool.flatMap(({ maxOutput }) => maxOutput === undefined ? [] : [maxOutput]);
  const contextWindow = windows.length ? Math.min(...windows) : undefined;
  return [...fixed, {
    id: 'auto',
    name: 'Auto',
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    discoveredMetadata: {
      mode: 'chat',
      nativeApi: 'openai-responses',
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(outputs.length ? { maxOutputTokens: Math.min(...outputs) } : {}),
    },
  }];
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
