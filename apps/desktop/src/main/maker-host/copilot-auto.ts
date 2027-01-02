import { copilotModelsUrl, parseModelsListResponse, providerModelRecord } from '@cindy/model-providers';
import type { RoutingDecision } from '@cindy/anthropic-compat-proxy';
import type { ResponsesRequest } from '@cindy/responses-chat-bridge';
import { copilotAutoCandidates, copilotAutoModelLimits, copilotModelsRequest } from './copilot-account-url.js';
import { createPiProviderFetch, handlePiProviderRequest, readBoundedResponseText } from './pi-provider-transport.js';
import { createMakerLogger } from './logger-adapter.js';
import { isOwnerBoundaryPendingError } from './owner-boundary-error.js';

const SESSION_TOKEN = 'copilot-session-token';
const log = createMakerLogger('copilot-auto');
const INFERENCE_PATHS = {
  'openai-responses': '/responses',
  'anthropic-messages': '/v1/messages',
  'openai-completions': '/chat/completions',
} as const;
const INFERENCE_APIS = Object.keys(INFERENCE_PATHS) as Array<keyof typeof INFERENCE_PATHS>;

function autoInferenceApi(declared: unknown, discovered: unknown, bundled: unknown) {
  const supported = (api: keyof typeof INFERENCE_PATHS) => declared === undefined
    || (Array.isArray(declared) && declared.includes(INFERENCE_PATHS[api]));
  for (const preferred of [discovered, bundled]) {
    const api = INFERENCE_APIS.find(item => item === preferred && supported(item));
    if (api) return api;
  }
  return declared === undefined ? undefined : INFERENCE_APIS.find(supported);
}

async function sanitizedInferenceError(response: Response): Promise<Response> {
  if (response.status === 400) {
    try {
      const payload = asRecord(JSON.parse(await readBoundedResponseText(response)));
      const error = asRecord(payload?.error);
      if (error?.code === 'context_length_exceeded' || error?.type === 'context_length_exceeded') {
        return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
      }
    } catch { }
  } else {
    await response.body?.cancel();
  }
  return new Response(null, { status: response.status });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function routerInput(input: unknown): { prompt: string; has_image?: true } {
  if (typeof input === 'string') return { prompt: input };
  const items = Array.isArray(input) ? input.map(asRecord) : [];
  const message = items.findLast(item => item?.role === 'user');
  const content = message?.content;
  const parts = Array.isArray(content) ? content.map(asRecord) : [];
  const hasImage = items.some(item => [item?.content, item?.output].some(value =>
    Array.isArray(value) && value.some(part => asRecord(part)?.type === 'input_image')));
  return {
    prompt: typeof content === 'string' ? content
      : parts.flatMap(part => part?.type === 'input_text' && typeof part.text === 'string' ? [part.text] : []).join('\n'),
    ...(hasImage ? { has_image: true } : {}),
  };
}

export function copilotAutoDecision(
  route: RoutingDecision,
  fetchImpl: typeof import('./outbound-fetch.desktop.js').outboundFetch,
  assertOwnerCurrent: () => void = () => {},
): RoutingDecision {
  const origin = route.upstreamOverride && copilotModelsUrl(route.upstreamOverride)?.origin;
  const configured = new Headers(route.headerOverride);
  const authorization = configured.get('authorization');
  for (const name of ['authorization', 'x-api-key', 'proxy-authorization', 'cookie', 'host',
    'connection', 'transfer-encoding', 'content-length', 'content-type', SESSION_TOKEN]) configured.delete(name);
  const active = () => route.dispatchGenerationValid?.() !== false;
  return {
    ...route,
    localHandler: async ({ parsedBody, res }) => {
      const stop = new AbortController();
      const onClose = () => stop.abort();
      let ownerRejection: unknown;
      const admitOwner = () => {
        if (ownerRejection) throw ownerRejection;
        try {
          assertOwnerCurrent();
        } catch (error) {
          if (isOwnerBoundaryPendingError(error)) ownerRejection = error;
          throw error;
        }
      };
      const admit = () => {
        admitOwner();
        if (!active() || stop.signal.aborted) throw new Error('Copilot Auto request is no longer current');
      };
      let stage = 'admission';
      let status: number | undefined;
      res.once('close', onClose);
      try {
        admitOwner();
        if (!origin || !authorization?.startsWith('Bearer ') || authorization === 'Bearer xdt-missing-provider-oauth-token'
          || !active() || asRecord(parsedBody)?.model !== 'auto') throw new Error();
        const modelsRequest = copilotModelsRequest(origin)!;
        const upstreamHeaders = { ...modelsRequest.headers, 'x-github-api-version': '2026-08-01', ...Object.fromEntries(configured) };
        const authHeaders = { ...upstreamHeaders, authorization };
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]);
        stage = 'models';
        const snapshot = await fetchImpl(modelsRequest.url, { headers: authHeaders, redirect: 'error', signal }, admit);
        if (!snapshot.ok) {
          status = snapshot.status;
          await snapshot.body?.cancel();
          throw new Error();
        }
        const catalog: unknown = JSON.parse(await readBoundedResponseText(snapshot, 4 * 1024 * 1024));
        admitOwner();
        const pool = copilotAutoCandidates(catalog);
        if (!pool.length || !active()) throw new Error();
        const request = parsedBody as ResponsesRequest;
        stage = 'routing';
        const routing = await fetchImpl(new URL('/auto', origin), {
          method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify(routerInput(request.input)), redirect: 'error', signal,
        }, admit);
        if (!routing.ok) {
          status = routing.status;
          await routing.body?.cancel();
          throw new Error();
        }
        const picked = asRecord(JSON.parse(await readBoundedResponseText(routing, 64 * 1024)));
        admitOwner();
        const id = asRecord(picked?.selected_model)?.id;
        const token = picked?.session_token;
        if (typeof id !== 'string' || typeof token !== 'string' || !/^[!-~]{1,8192}$/.test(token)
          || typeof picked?.expires_at !== 'number' || !Number.isFinite(picked.expires_at) || picked.expires_at * 1000 <= Date.now()
          || !active()) throw new Error();
        const candidate = pool.find(item => item.id === id);
        if (!candidate) throw new Error();
        const selected = parseModelsListResponse(catalog, modelsRequest.url)?.find(model => model.id === id);
        const bundled = providerModelRecord(id, origin);
        const api = autoInferenceApi(candidate.supported_endpoints, selected?.discoveredMetadata?.nativeApi, bundled?.execution.pi.api);
        if (!selected || !api) throw new Error();
        const inferencePath = INFERENCE_PATHS[api];
        const template = providerModelRecord(id, origin, api);
        const limits = copilotAutoModelLimits(candidate, selected);
        const row = {
          ...(template ?? { id, name: selected.name, upstream: origin, execution: { pi: { api } } }),
          contextWindow: limits.contextWindow ?? template?.contextWindow,
          maxOutput: limits.maxOutput ?? template?.maxOutput,
        };
        stage = 'inference';
        const fetch = createPiProviderFetch({
          row, providerId: 'github-copilot', upstream: origin, copilotOAuth: true,
          apiKey: authorization.slice('Bearer '.length),
          headers: upstreamHeaders,
          fetchImpl: async (input, init) => {
            admitOwner();
            const url = new URL(input instanceof Request ? input.url : input);
            const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
            if (!active() || stop.signal.aborted || url.origin !== origin || url.pathname !== inferencePath ||
              url.username || url.password || method.toUpperCase() !== 'POST') throw new Error();
            const inferenceHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
            configured.forEach((value, name) => inferenceHeaders.set(name, value));
            inferenceHeaders.set(SESSION_TOKEN, token);
            const response = await fetchImpl(input, { ...init, headers: inferenceHeaders, redirect: 'error' }, admit);
            if (response.ok) return response;
            log.warn('Copilot Auto inference rejected', { status: response.status });
            return sanitizedInferenceError(response);
          },
        });
        await handlePiProviderRequest(fetch, { ...request, model: id }, res, admitOwner);
      } catch (error) {
        if (res.destroyed) return;
        if (!res.headersSent && isOwnerBoundaryPendingError(error)) throw error;
        log.warn('Copilot Auto request failed', { stage, status });
        if (!res.headersSent) {
          const upstreamStatus = status === 401 || status === 403 || status === 429 ? status : 502;
          res.writeHead(upstreamStatus, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: { code: 'copilot_auto_unavailable', message: 'GitHub Copilot Auto could not select or run a model.' } }));
        } else res.end();
      } finally {
        res.off('close', onClose);
        stop.abort();
      }
    },
  };
}
