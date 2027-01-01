import { copilotModelsUrl, parseModelsListResponse, providerModelRecord } from '@cindy/model-providers';
import type { RoutingDecision } from '@cindy/anthropic-compat-proxy';
import type { ResponsesRequest } from '@cindy/responses-chat-bridge';
import { copilotAutoCandidates, copilotModelsRequest } from './copilot-account-url.js';
import { createPiProviderFetch, handlePiProviderRequest, readBoundedResponseText } from './pi-provider-transport.js';
import { createMakerLogger } from './logger-adapter.js';

const SESSION_TOKEN = 'copilot-session-token';
const log = createMakerLogger('copilot-auto');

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
  const message = Array.isArray(input) ? input.map(asRecord).findLast(item => item?.role === 'user') : undefined;
  const content = message?.content;
  if (typeof content === 'string') return { prompt: content };
  const parts = Array.isArray(content) ? content.map(asRecord) : [];
  return {
    prompt: parts.flatMap(part => part?.type === 'input_text' && typeof part.text === 'string' ? [part.text] : []).join('\n'),
    ...(parts.some(part => part?.type === 'input_image') ? { has_image: true } : {}),
  };
}

export function copilotAutoDecision(
  route: RoutingDecision,
  fetchImpl: typeof import('./outbound-fetch.desktop.js').outboundFetch,
): RoutingDecision {
  const origin = route.upstreamOverride && copilotModelsUrl(route.upstreamOverride)?.origin;
  const authorization = new Headers(route.headerOverride).get('authorization');
  const active = () => route.dispatchGenerationValid?.() !== false;
  return {
    ...route,
    localHandler: async ({ parsedBody, res }) => {
      const stop = new AbortController();
      const onClose = () => stop.abort();
      const admit = () => {
        if (!active() || stop.signal.aborted) throw new Error('Copilot Auto request is no longer current');
      };
      let stage = 'admission';
      let status: number | undefined;
      res.once('close', onClose);
      try {
        if (!origin || !authorization?.startsWith('Bearer ') || authorization === 'Bearer xdt-missing-provider-oauth-token'
          || !active() || asRecord(parsedBody)?.model !== 'auto') throw new Error();
        const modelsRequest = copilotModelsRequest(origin)!;
        const upstreamHeaders = { ...modelsRequest.headers, 'x-github-api-version': '2026-08-01' };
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
        const id = asRecord(picked?.selected_model)?.id;
        const token = picked?.session_token;
        if (typeof id !== 'string' || typeof token !== 'string' || !/^[!-~]{1,8192}$/.test(token)
          || typeof picked?.expires_at !== 'number' || !Number.isFinite(picked.expires_at) || picked.expires_at * 1000 <= Date.now()
          || !pool.some(candidate => candidate.id === id) || !active()) throw new Error();
        const selected = parseModelsListResponse(catalog, modelsRequest.url)?.find(model => model.id === id);
        const api = selected?.discoveredMetadata?.nativeApi;
        if (!selected || (api !== 'openai-responses' && api !== 'openai-completions' && api !== 'anthropic-messages')) throw new Error();
        const inferencePath = api === 'openai-responses' ? '/responses'
          : api === 'anthropic-messages' ? '/v1/messages' : '/chat/completions';
        const row = providerModelRecord(id, origin, api) ?? {
          id, name: selected.name, upstream: origin, contextWindow: selected.contextWindow,
          maxOutput: selected.discoveredMetadata?.maxOutputTokens, execution: { pi: { api } },
        };
        stage = 'inference';
        const fetch = createPiProviderFetch({
          row, providerId: 'github-copilot', upstream: origin, copilotOAuth: true,
          apiKey: authorization.slice('Bearer '.length),
          headers: upstreamHeaders,
          fetchImpl: async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input);
            const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
            if (!active() || stop.signal.aborted || url.origin !== origin || url.pathname !== inferencePath ||
              url.username || url.password || method.toUpperCase() !== 'POST') throw new Error();
            const inferenceHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
            inferenceHeaders.set(SESSION_TOKEN, token);
            const response = await fetchImpl(input, { ...init, headers: inferenceHeaders, redirect: 'error' }, admit);
            if (response.ok) return response;
            log.warn('Copilot Auto inference rejected', { status: response.status });
            return sanitizedInferenceError(response);
          },
        });
        await handlePiProviderRequest(fetch, { ...request, model: id }, res);
      } catch {
        if (res.destroyed) return;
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
