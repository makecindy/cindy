import { runProviderConnectionTest } from './providerProbeCommandsCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { withAuxiliaryUsage } from '../usage/auxiliaryUsage.js';
import { parseAuxiliaryResponse, type AuxiliaryUsageRecorder } from '../../shared/auxiliaryUsage.js';

import {
  XAI_MODEL_PREFIX,
  appendProviderRequestPath,
  providerModelRecord,
  providerPresetModelRecord,
  providerEndpointBindings,
  providerWireProtocolForApi,
  type PiModelApi,
  type ProviderModelRecord,
  isAgentSelectableModel,
  isLoopbackProviderUrl,
  type AgentKind,
  type ProviderWireProtocol,
} from '@cindy/model-providers';
import { joinAnthropicMessagesUrl } from '@cindy/responses-anthropic-bridge';

import {
  classifyProviderError,
  providerNetworkErrorCode,
  providerRetryAfterAt,
  type ProviderErrorClassification,
  type ProviderErrorCode,
} from '../../shared/providerErrors.js';
import { getActiveCatalog } from './active-catalog.js';
import { getModelVisibilityOverride } from './model-visibility-mirror.js';
import { withOpenCodeGoSessionHeader } from './opencode-go-session.js';
import { withProviderAppAttribution } from './provider-app-attribution.js';
import { createMakerLogger } from './logger-adapter.js';
import { bedrockFailureDiagnostic, hostCredentialEndpointAllowed, invocationModelRecord, probePiProvider, readBoundedResponseText, requiresNativeProviderAuth } from './pi-provider-transport.js';
import {
  buildRouteDecision,
  getProviderRouteCredentialRevision,
  isProviderRouteMutationInProgress,
  providerRoutingForModel,
  readProviderOAuthToken,
} from './provider-route.js';

import type { ProviderConnectionTestInput, ProviderConnectionTestResult } from '../../shared/providerConnectionTest.js';
import { probeProviderProtocols } from './provider-protocol-probe.js';
import { isZhipuQuotaError } from './zhipuQuotaError.js';

const nativeProbeContext = new AsyncLocalStorage<symbol>();
const bedrockRuntimeDnsSuffixes = new Set([
  'amazonaws.com', 'api.aws', 'amazonaws.com.cn', 'api.amazonwebservices.com.cn',
  'amazonaws.eu', 'api.amazonwebservices.eu', 'c2s.ic.gov', 'api.aws.ic.gov',
  'sc2s.sgov.gov', 'api.aws.scloud', 'cloud.adc-e.uk', 'api.cloud-aws.adc-e.uk',
  'csp.hci.ic.gov', 'api.aws.hci.ic.gov',
]);

async function withNativeProbeNetworkErrors<T>(baseUrl: string, api: string, run: () => Promise<T>, record: (code: string) => void): Promise<T> {
  const context = Symbol();
  const requests = new WeakSet<object>();
  const destination = new URL(baseUrl).origin;
  const bedrockRuntime = (origin: string) => bedrockRuntimeDnsSuffixes.has(
    /^https:\/\/bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.([a-z0-9.-]+)$/.exec(origin)?.[1] ?? '');
  const starts = [channel('undici:request:create'), channel('http.client.request.start'), channel('http2.client.stream.created')];
  const errors = [channel('undici:request:error'), channel('http.client.request.error'), channel('http2.client.stream.error')];
  const onStart = (message: unknown) => {
    try {
      const { request: httpRequest, stream, headers } = message as {
        request?: object; stream?: object; headers?: Record<string, string>;
      };
      const request = httpRequest ?? stream;
      if (!request || typeof request !== 'object' || nativeProbeContext.getStore() !== context) return;
      const transport = request as { origin?: string; protocol?: string; getHeader?: (name: string) => unknown };
      const origin = new URL(stream ? `${headers?.[':scheme']}://${headers?.[':authority']}`
        : transport.origin ?? `${transport.protocol}//${transport.getHeader?.('host')}`).origin;
      if (providerEndpointBindings(destination, origin) !== null
        || (api === 'bedrock-converse-stream' && bedrockRuntime(destination) && bedrockRuntime(origin))) {
        requests.add(request);
      }
    } catch { }
  };
  const onError = (message: unknown) => {
    try {
      const { request: httpRequest, stream, error } = message as { request?: object; stream?: object; error?: unknown };
      const request = httpRequest ?? stream;
      if (!request || !requests.has(request)) return;
      const code = providerNetworkErrorCode(error);
      if (classifyProviderError({ networkErrorCode: code }).code !== 'UNKNOWN') record(code);
    } catch { }
  };
  for (const event of starts) event.subscribe(onStart);
  for (const event of errors) event.subscribe(onError);
  try { return await nativeProbeContext.run(context, run); }
  finally {
    for (const event of starts) event.unsubscribe(onStart);
    for (const event of errors) event.unsubscribe(onError);
  }
}

const log = createMakerLogger('provider-probe');

const PROBE_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_RESPONSES_PROBE_BODY_BYTES = 1024 * 1024;

export interface ProviderProbeSpec {
  providerId?: string;
  agent: AgentKind;
  baseUrl: string;
  modelId: string;
  authMethod?: 'apiKey' | 'oauth' | 'none';
  wireProtocol?: ProviderWireProtocol;
  api?: PiModelApi;
  catalogPresetId?: string;
  nativeModel?: ProviderModelRecord;
  requestPath?: string;
  disableReasoning?: boolean;
  requireResponsesGeneration?: boolean;
  apiKey?: string | null;
  headers?: Record<string, string>;
}

export type ProviderTestInput = ProviderConnectionTestInput;
export type ProviderTestResult = ProviderConnectionTestResult;

function withoutCredentialHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower !== 'authorization' && lower !== 'x-api-key' && lower !== 'x-goog-api-key') normalized[lower] = value;
  }
  return normalized;
}

const HOST_ENVIRONMENT_APIS = new Set<PiModelApi>(['google-vertex', 'bedrock-converse-stream']);

function probeHasUserSecret(spec: ProviderProbeSpec): boolean {
  if (spec.apiKey?.trim()) return true;
  const headers = new Headers(spec.headers);
  return Boolean(headers.get('authorization') || headers.get('x-api-key') || headers.get('x-goog-api-key'));
}

function hostEnvironmentApiAllowed(spec: ProviderProbeSpec, api: string): boolean {
  if (!HOST_ENVIRONMENT_APIS.has(api as PiModelApi)) return true;
  if (api !== 'bedrock-converse-stream' && probeHasUserSecret(spec)) return true;
  return hostCredentialEndpointAllowed(api, spec.baseUrl);
}

function normalizedHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    normalized[name.toLowerCase()] = value;
  }
  return normalized;
}

export function buildProbeRequest(spec: ProviderProbeSpec): { url: string; init: RequestInit } {
  const mustStripCredentialHeaders =
    !!spec.apiKey || spec.authMethod === 'none' || spec.authMethod === 'oauth';
  const headers = withOpenCodeGoSessionHeader(
    withProviderAppAttribution(spec.baseUrl, mustStripCredentialHeaders
      ? withoutCredentialHeaders(spec.headers)
      : normalizedHeaders(spec.headers)),
    { providerId: spec.catalogPresetId ?? '', catalogPresetId: spec.catalogPresetId, upstream: spec.baseUrl },
  ) ?? {};
  headers['content-type'] = 'application/json';
  if (spec.wireProtocol === 'google-generative-ai') {
    if (spec.apiKey) headers['x-goog-api-key'] = spec.apiKey;
    return {
      url: appendProviderRequestPath(spec.baseUrl, spec.requestPath ?? `/models/${encodeURIComponent(spec.modelId.replace(/^models\//, ''))}:generateContent`),
      init: { method: 'POST', headers, body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        generationConfig: { maxOutputTokens: 16 },
      }) },
    };
  }
  const anthropicMessages =
    spec.wireProtocol === 'anthropic-messages' ||
    (spec.wireProtocol === undefined && spec.agent === 'claude-code');
  if (anthropicMessages) {
    headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
    if (spec.apiKey) {
      headers['x-api-key'] = spec.apiKey;
      headers['authorization'] = `Bearer ${spec.apiKey}`;
    }
    const wireModel = spec.agent === 'claude-code' && spec.modelId.endsWith('[1m]')
      ? spec.modelId.slice(0, -'[1m]'.length)
      : spec.modelId;
    return {
      url: joinAnthropicMessagesUrl(spec.baseUrl, spec.requestPath ?? '/v1/messages'),
      init: {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: wireModel,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      },
    };
  }
  if (spec.apiKey) headers['authorization'] = `Bearer ${spec.apiKey}`;
  if (spec.wireProtocol === 'openai-chat') {
    return {
      url: appendProviderRequestPath(spec.baseUrl, spec.requestPath ?? '/chat/completions'),
      init: {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: spec.modelId,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 16,
          stream: true,
          stream_options: { include_usage: true },
        }),
      },
    };
  }
  return {
    url: appendProviderRequestPath(spec.baseUrl, spec.requestPath ?? '/responses'),
    init: {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: spec.modelId,
        input: 'ping',
        max_output_tokens: 16,
        stream: false,
        store: false,
        ...(spec.disableReasoning ? { reasoning: { effort: 'none' } } : {}),
      }),
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExplicitResponsesFailure(raw: string): boolean {
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return false; }
  if (!isPlainObject(body)) return false;
  if (body.object === 'response' && body.status === 'failed') return true;
  if (!isPlainObject(body.error)) return false;
  const { code, message } = body.error;
  return (typeof code === 'string' && code.trim().length > 0)
    || (typeof message === 'string' && message.trim().length > 0);
}

function responsesProbeFailure(raw: string): ProviderErrorCode | undefined {
  let response: unknown;
  try { response = JSON.parse(raw); }
  catch { return 'INVALID_PROBE_RESPONSE'; }
  if (!isPlainObject(response) || !Array.isArray(response.output)) return 'INVALID_PROBE_RESPONSE';
  const { status, error, output, incomplete_details: incomplete, usage } = response;
  if (status === 'failed') return 'UPSTREAM_ERROR';
  if (error != null) return 'INVALID_PROBE_RESPONSE';

  let hasOutputText = false;
  for (const item of output) {
    if (!isPlainObject(item)) return 'INVALID_PROBE_RESPONSE';
    if (item.type !== 'message' && item.content === undefined) continue;
    if (!Array.isArray(item.content)) return 'INVALID_PROBE_RESPONSE';
    for (const part of item.content) {
      if (!isPlainObject(part)) return 'INVALID_PROBE_RESPONSE';
      if (part.type === 'refusal') return 'PROBE_REFUSED';
      if (part.type === 'output_text' && typeof part.text === 'string' && part.text.trim()) hasOutputText = true;
    }
  }

  if (status === 'completed') return hasOutputText ? undefined : 'PROBE_NO_OUTPUT';
  if (status === 'incomplete' && isPlainObject(incomplete)) {
    if (incomplete.reason === 'content_filter') return 'PROBE_REFUSED';
    const outputTokens = isPlainObject(usage) ? usage.output_tokens : undefined;
    if (incomplete.reason === 'max_output_tokens' && typeof outputTokens === 'number'
      && Number.isSafeInteger(outputTokens) && outputTokens > 0) return undefined;
  }
  if (status === 'incomplete' || status === 'cancelled' || status === 'queued' || status === 'in_progress') {
    return 'PROBE_NO_OUTPUT';
  }
  return 'INVALID_PROBE_RESPONSE';
}

async function readFirstSsePayload(
  res: Response,
  observe?: (raw: string) => Promise<void>,
): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let firstPayload: string | null = null;
  const observed: string[] = [];
  let observedChars = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        const chunk = decoder.decode(value, { stream: !done });
        observed.push(chunk);
        observedChars += chunk.length;
        buffer += chunk;
      }
      let start = 0;
      let newline: number;
      while ((newline = buffer.indexOf('\n', start)) >= 0) {
        const line = buffer.slice(start, newline).replace(/\r$/, '');
        start = newline + 1;
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload && firstPayload === null) {
          firstPayload = payload;
          if (payload !== '[DONE]') {
            try {
              const event: unknown = JSON.parse(payload);
              if (isPlainObject(event) && isPlainObject(event.error)) return firstPayload;
            } catch {
              return firstPayload;
            }
          }
        }
        if (payload === '[DONE]') return firstPayload;
      }
      if (start > 0) buffer = buffer.slice(start);
      if (observedChars > MAX_ERROR_BODY_BYTES) return firstPayload;
      if (done) {
        buffer += decoder.decode();
        const line = buffer.replace(/\r$/, '');
        if (!line.startsWith('data:')) return firstPayload;
        return firstPayload ?? (line.slice(5).trim() || null);
      }
    }
  } finally {
    try {
      await observe?.(observed.join(''));
    } finally {
      try {
        await reader.cancel();
      } catch {
      }
      reader.releaseLock();
    }
  }
}

function classifyStreamedError(error: Record<string, unknown>): ProviderErrorClassification {
  const bodyText = JSON.stringify(error).slice(0, MAX_ERROR_BODY_BYTES);
  const explicitStatus =
    typeof error.status === 'number'
      ? error.status
      : typeof error.status_code === 'number'
        ? error.status_code
        : typeof error.code === 'number'
          ? error.code
          : undefined;
  const type = typeof error.type === 'string' ? error.type.toLowerCase() : '';
  const inferredStatus =
    explicitStatus ?? (type.includes('server') || type.includes('overload') ? 503 : 400);
  return classifyProviderError({ status: inferredStatus, bodyText });
}


function probeUpstreamOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return '<invalid-url>';
  }
}

const PROBE_DETAIL_MAX_CHARS = 512;
function sanitizeProbeDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  return detail
    .replace(/(authorization|x-api-key|x-goog-api-key)(["'\s:=]+)[^\s"',}]+/gi, '$1$2<redacted>')
    .slice(0, PROBE_DETAIL_MAX_CHARS);
}

function logProbeFailure(spec: ProviderProbeSpec, result: ProviderTestResult): ProviderTestResult {
  if (result.ok) return result;
  const detail = spec.requireResponsesGeneration ? undefined : sanitizeProbeDetail(result.detail);
  log.warn('provider connection probe failed', {
    agent: spec.agent,
    provider: spec.catalogPresetId ?? 'custom',
    model: spec.modelId,
    upstream: probeUpstreamOrigin(spec.baseUrl),
    wireProtocol: spec.wireProtocol ?? spec.api ?? 'default',
    status: result.status,
    code: result.code,
    latencyMs: result.latencyMs,
    detail,
  });
  return detail === result.detail ? result : { ...result, detail };
}

export interface ProviderDiagnosticPorts {
  outboundFetch: typeof fetch;
  keyReader(providerId: string, agent: AgentKind): string | null;
  oauthProbeTokenReader(providerId: string): string | null | Promise<string | null>;
  assertProbeApi?(api: string | undefined): void;
}

export function createProviderDiagnostics({ outboundFetch, keyReader, oauthProbeTokenReader, assertProbeApi }: ProviderDiagnosticPorts) {
  function probeModel(spec: ProviderProbeSpec) {
    const presetRow = providerPresetModelRecord(spec.catalogPresetId, spec.modelId, spec.api, spec.baseUrl);
    return spec.nativeModel
      ?? providerModelRecord(spec.modelId, spec.baseUrl, spec.api ?? spec.wireProtocol)
      ?? (presetRow && (spec.api || !spec.wireProtocol || providerWireProtocolForApi(presetRow.execution.pi.api) === spec.wireProtocol)
        ? presetRow : undefined);
  }

  async function runProviderProbe(
    spec: ProviderProbeSpec,
    fetchImpl: typeof fetch = outboundFetch,
  ): Promise<ProviderTestResult> {
    const start = Date.now();
    try {
      return await withAuxiliaryUsage({ source: 'provider-probe', providerId: spec.providerId,
        model: spec.modelId, transport: spec.wireProtocol }, async record =>
        logProbeFailure(spec, await runProviderProbeUnlogged(spec, fetchImpl, record)));
    } catch (err) {
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      logProbeFailure(spec, { ok: false, code: 'UNKNOWN', latencyMs: Date.now() - start,
        detail: `probe threw before classification: ${message}` });
      throw err;
    }
  }

  async function runProviderProbeUnlogged(
    spec: ProviderProbeSpec,
    fetchImpl: typeof fetch,
    record: AuxiliaryUsageRecorder,
  ): Promise<ProviderTestResult> {
    if (spec.authMethod === 'none' && !isLoopbackProviderUrl(spec.baseUrl)) {
      throw new TypeError('no-auth provider probes require a loopback URL');
    }
    const start = Date.now();
    const wire = spec.wireProtocol ?? (spec.agent === 'claude-code' ? 'anthropic-messages' : 'openai-responses');
    const observe = async (raw: string) => {
      const observed = parseAuxiliaryResponse(raw, wire);
      if (observed.tokens) await record(observed.tokens, observed.model ? { model: observed.model } : {});
    };
    const row = probeModel(spec);
    assertProbeApi?.(row?.execution.pi.api);
    const requestedApi = spec.api ?? row?.execution.pi.api;
    assertProbeApi?.(requestedApi);
    if (requestedApi && !hostEnvironmentApiAllowed(spec, requestedApi)) {
      return { ok: false, code: 'AUTH_INVALID', latencyMs: Date.now() - start,
        detail: 'native SDK probe requires a user credential or a matching saved preset endpoint' };
    }
    const api = requestedApi;
    if (api && (['google-generative-ai', 'google-vertex', 'azure-openai-responses',
      'bedrock-converse-stream', 'mistral-conversations'].includes(api) || requiresNativeProviderAuth(row))) {
      const model = row ?? invocationModelRecord({ id: spec.modelId, name: spec.modelId,
        group: 'custom', contextWindow: 4096, maxOutput: 16, efforts: [], defaultEffort: null, api: api as PiModelApi }, spec.baseUrl)!;
      let networkCode: string | undefined;
      const diagnosticFetch: typeof fetch = async (input, init) => {
        try { return await fetchImpl(input, init); }
        catch (error) {
          networkCode = providerNetworkErrorCode(error);
          throw error;
        }
      };
      try {
        const run = () => probePiProvider({ row: model, providerId: spec.catalogPresetId ?? 'custom-probe',
          upstream: spec.baseUrl, apiKey: spec.authMethod === 'none' ? '' : spec.apiKey
            ?? new Headers(spec.headers).get('authorization')?.replace(/^Bearer /i, '')
            ?? new Headers(spec.headers).get('x-goog-api-key')
            ?? new Headers(spec.headers).get('x-api-key') ?? '',
          headers: spec.apiKey || spec.authMethod === 'none' ? withoutCredentialHeaders(spec.headers) : spec.headers, fetchImpl: diagnosticFetch,
        }, AbortSignal.timeout(PROBE_TIMEOUT_MS));
        const result = await (['google-generative-ai', 'google-vertex', 'bedrock-converse-stream'].includes(api)
          ? withNativeProbeNetworkErrors(spec.baseUrl, api, run, code => { networkCode = code; }) : run());
        if (result.usage && [result.usage.input, result.usage.output, result.usage.cacheRead, result.usage.cacheWrite].some(n => n > 0)) {
          await record({ inputTokens: result.usage.input, outputTokens: result.usage.output,
            cacheReadTokens: result.usage.cacheRead, cacheCreateTokens: result.usage.cacheWrite },
            result.model ? { model: result.model } : {});
        }
        if (result.stopReason !== 'error' && result.stopReason !== 'aborted') return { ok: true, latencyMs: Date.now() - start };
        const diagnostic = api === 'bedrock-converse-stream' ? bedrockFailureDiagnostic(result) : undefined;
        const detail = diagnostic
          ? [diagnostic.status !== undefined && `HTTP ${diagnostic.status}`, diagnostic.detail].filter(Boolean).join('; ')
          : result.errorMessage ?? 'Native provider probe failed';
        const statusMatch = result.errorMessage?.match(/(?:status|code)["\s:]+(4\d\d|5\d\d)\b|^(4\d\d|5\d\d)(?:\s|:)/);
        const status = diagnostic?.status ?? (statusMatch ? Number(statusMatch[1] ?? statusMatch[2]) : undefined);
        const cls = classifyProviderError({ status, bodyText: result.errorMessage ?? detail,
          networkErrorCode: result.stopReason === 'aborted' ? 'AbortError' : networkCode });
        const safeDetail = api === 'bedrock-converse-stream' && !networkCode && result.stopReason !== 'aborted'
          ? (diagnostic ? detail : 'Native provider probe failed') : cls.detail;
        return { ok: false, code: cls.code, status, latencyMs: Date.now() - start, detail: safeDetail };
      } catch (err) {
        const cls = classifyProviderError({ networkErrorCode: networkCode ?? providerNetworkErrorCode(err) });
        return { ok: false, code: cls.code, latencyMs: Date.now() - start, detail: cls.detail };
      }
    }
    const { url, init } = buildProbeRequest(spec);
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        ...(spec.requireResponsesGeneration ? { redirect: 'error' } : {}) });
    } catch (err) {
      const cls = classifyProviderError({ networkErrorCode: providerNetworkErrorCode(err) });
      return { ok: false, code: cls.code, latencyMs: Date.now() - start, detail: cls.detail };
    }
    const latencyMs = Date.now() - start;
    if (res.ok) {
      if (spec.wireProtocol === 'openai-chat') {
        const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
        if (!contentType.startsWith('text/event-stream')) {
          try {
            await res.body?.cancel();
          } catch {
          }
          return {
            ok: false,
            code: 'WIRE_INCOMPATIBLE',
            status: res.status,
            latencyMs,
            detail: `expected text/event-stream, got ${contentType || 'no content-type'}`,
          };
        }
        const firstPayload = await readFirstSsePayload(res, observe);
        if (!firstPayload) {
          return {
            ok: false,
            code: 'WIRE_INCOMPATIBLE',
            status: res.status,
            latencyMs,
            detail: 'stream ended before the first SSE data frame',
          };
        }
        if (firstPayload !== '[DONE]') {
          try {
            const event: unknown = JSON.parse(firstPayload);
            if (isPlainObject(event) && isPlainObject(event.error)) {
              const cls = classifyStreamedError(event.error);
              return { ok: false, code: cls.code, status: res.status, latencyMs, detail: cls.detail };
            }
          } catch {
            return {
              ok: false,
              code: 'WIRE_INCOMPATIBLE',
              status: res.status,
              latencyMs,
              detail: 'first SSE data frame is not valid JSON',
            };
          }
        }
        return { ok: true, latencyMs };
      }
      if (spec.requireResponsesGeneration) {
        const raw = await readBoundedResponseText(res, MAX_ERROR_BODY_BYTES).catch(() => '');
        const code = responsesProbeFailure(raw);
        if (code) return { ok: false, code, status: res.status, latencyMs };
        await observe(raw).catch(() => {});
        return { ok: true, latencyMs };
      }
      const raw = await readBoundedResponseText(res, wire === 'openai-responses'
        ? MAX_RESPONSES_PROBE_BODY_BYTES + 1 : MAX_ERROR_BODY_BYTES).catch(() => null);
      await observe(raw ?? '').catch(() => {});
      if (wire === 'openai-responses' && (raw === null
        || Buffer.byteLength(raw, 'utf8') > MAX_RESPONSES_PROBE_BODY_BYTES
        || hasExplicitResponsesFailure(raw))) {
        return { ok: false, code: 'INVALID_PROBE_RESPONSE', status: res.status, latencyMs };
      }
      return { ok: true, latencyMs };
    }
    let bodyText = '';
    try {
      bodyText = spec.requireResponsesGeneration ? await readBoundedResponseText(res, MAX_ERROR_BODY_BYTES)
        : (await res.text()).slice(0, MAX_ERROR_BODY_BYTES);
      await observe(bodyText);
    } catch {
    }
    let cls = classifyProviderError({ status: res.status, bodyText });
    if (isZhipuQuotaError(res.status, res.url || url, bodyText)) {
      cls = { code: 'QUOTA_EXCEEDED', retryable: false, detail: 'Zhipu 1113' };
    }
    if (spec.requireResponsesGeneration && res.status === 403 && !cls.billingCode) {
      try {
        const body: unknown = JSON.parse(bodyText);
        if (isPlainObject(body) && isPlainObject(body.error)
          && typeof body.error.code === 'string'
          && ['model_not_found', 'model_access_denied', 'model_not_allowed'].includes(body.error.code)) {
          cls = { code: 'MODEL_NOT_FOUND', retryable: false };
        }
      } catch { }
    }
    const retryAt = cls.code === 'RATE_LIMITED' ? providerRetryAfterAt(res.headers.get('retry-after'), Date.now()) : undefined;
    const billingCode = cls.billingCode === 'budget_exceeded' ? 'insufficient_quota'
      : cls.billingCode === 'insufficient_balance_error' ? 'credit_balance_exhausted' : cls.billingCode;
    return { ok: false, code: cls.code, status: res.status, latencyMs, detail: cls.detail,
      ...(billingCode ? { billingCode } : {}), ...(retryAt !== undefined ? { retryAt } : {}) };
  }

  async function resolveSavedProbeSpec(providerId: string, agent: AgentKind, probeModelId?: string): Promise<ProviderProbeSpec> {
    const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
    if (!provider) throw new Error(`provider '${providerId}' not found`);
    if (provider.source !== 'user')
      throw new Error(`provider '${providerId}' is not a custom provider`);
    const routing = provider.routing[agent];
    if (!routing) throw new Error(`provider '${providerId}' has no runtime for '${agent}'`);
    if (routing.disabled) throw new Error(`provider '${providerId}' runtime '${agent}' is disabled`);
    const candidates = provider.models[agent] ?? [];
    const selectable = (m: (typeof candidates)[number]): boolean =>
      isAgentSelectableModel(m, { userProvider: provider.source === 'user' });
    let explicitlyShown: (typeof candidates)[number] | undefined;
    let notHidden: (typeof candidates)[number] | undefined;
    try {
      for (const candidate of candidates) {
        if (!selectable(candidate)) continue;
        const override = getModelVisibilityOverride(agent, providerId, candidate.id);
        if (override === true && !explicitlyShown) explicitlyShown = candidate;
        if (override !== false && !notHidden) notHidden = candidate;
      }
    } catch {
      explicitlyShown = undefined;
      notHidden = undefined;
    }
    const model = probeModelId
      ? candidates.find(candidate => candidate.id === probeModelId && selectable(candidate))
      : explicitlyShown ?? notHidden ?? candidates.find(selectable);
    if (!model) throw new Error(`provider '${providerId}' has no chat models for '${agent}'`);
    const modelApi = model.api ?? model.piApi;
    assertProbeApi?.(modelApi);
    const modelRouting = agent === 'pi' && modelApi && ['google-generative-ai', 'google-vertex',
      'azure-openai-responses', 'bedrock-converse-stream', 'mistral-conversations'].includes(modelApi)
      ? { ...routing, upstream: model.route?.baseUrl ?? routing.upstream,
        wireProtocol: model.route?.wireProtocol ?? routing.wireProtocol }
      : providerRoutingForModel(provider, agent, model.id);
    if (!modelRouting) {
      throw new Error(
        `provider '${providerId}' model '${model.id}' has no supported protocol for '${agent}'`,
      );
    }
    const baseUrl = modelRouting.upstream;
    const wireProtocol = modelRouting.wireProtocol;
    const native = modelApi ? { api: modelApi, nativeModel: invocationModelRecord(model, baseUrl, modelApi) } : {};
    const catalogPresetId = model.catalogPresetId ?? routing.piCatalogProviderId;
    const requestPath = agent === 'pi' ? undefined : modelRouting.requestPath;
    if (assertProbeApi) {
      const resolved = probeModel({ agent, modelId: model.id, baseUrl, wireProtocol, catalogPresetId, ...native });
      assertProbeApi(resolved?.execution.pi.api);
    }
    const grokSubscription = routing.authStrategy === 'provider-oauth-header' && provider.auth.native === 'xai';
    if (grokSubscription || routing.authStrategy === 'oauth-token') {
      const revision = getProviderRouteCredentialRevision(providerId);
      const connectionSignature = JSON.stringify({ auth: provider.auth, routing, route: model.route, api: modelApi });
      const oauthToken = grokSubscription
        ? await readProviderOAuthToken(providerId, agent)
        : await oauthProbeTokenReader(providerId);
      const currentProvider = getActiveCatalog().providers.find(p => p.id === providerId);
      const currentModel = currentProvider?.models[agent]?.find(m => m.id === model.id);
      const currentSignature = currentProvider && currentModel
        ? JSON.stringify({ auth: currentProvider.auth, routing: currentProvider.routing[agent], route: currentModel.route, api: currentModel.api ?? currentModel.piApi })
        : null;
      if (isProviderRouteMutationInProgress(providerId)
        || getProviderRouteCredentialRevision(providerId) !== revision
        || currentProvider?.source !== 'user' || currentSignature !== connectionSignature) {
        throw new Error('provider_oauth_login_changed');
      }
      if (grokSubscription) {
        if (!oauthToken) throw new Error('provider_oauth_refresh_failed');
        return {
          providerId,
          agent,
          baseUrl: 'https://api.x.ai/v1',
          wireProtocol: 'openai-responses',
          modelId: model.id.startsWith(XAI_MODEL_PREFIX) ? model.id.slice(XAI_MODEL_PREFIX.length) : model.id,
          apiKey: null,
          headers: { authorization: `Bearer ${oauthToken}` },
          requireResponsesGeneration: true,
        };
      }
      return {
        providerId,
        agent,
        baseUrl: buildRouteDecision(modelRouting, null, agent, null, oauthToken)?.upstreamOverride ?? baseUrl,
        modelId: model.id,
        ...native,
        ...(catalogPresetId ? { catalogPresetId } : {}),
        wireProtocol,
        requestPath,
        apiKey: null,
        headers: {
          ...withoutCredentialHeaders(routing.headerOverride),
          ...(oauthToken ? { authorization: `Bearer ${oauthToken}` } : {}),
        },
      };
    }
    if (routing.authStrategy === 'none') {
      return {
        providerId,
        agent,
        baseUrl,
        modelId: model.id,
        ...native,
        ...(catalogPresetId ? { catalogPresetId } : {}),
        wireProtocol,
        requestPath,
        apiKey: null,
        headers: withoutCredentialHeaders(routing.headerOverride),
      };
    }
    const apiKey = keyReader(providerId, agent);
    return {
      providerId,
      agent,
      baseUrl,
      modelId: model.id,
      ...native,
      ...(catalogPresetId ? { catalogPresetId } : {}),
      wireProtocol,
      requestPath,
      apiKey,
      headers: apiKey
        ? withoutCredentialHeaders(routing.headerOverride)
        : { ...(routing.headerOverride ?? {}) },
    };
  }

  async function testProviderConnection(
    input: ProviderTestInput,
    fetchImpl: typeof fetch = outboundFetch,
    signal?: AbortSignal,
  ): Promise<ProviderTestResult> {
    const started = Date.now();
    try {
      return await runProviderConnectionTest(
        () => input.kind === 'saved' ? resolveSavedProbeSpec(input.providerId, input.agent) : input.spec,
        async spec => ({ ...(await probeConnection(input, spec, fetchImpl, signal)), modelId: spec.modelId }),
        () => signal?.throwIfAborted());
    } catch (error) {
      if (error instanceof Error && ['provider_oauth_refresh_failed', 'provider_oauth_login_changed'].includes(error.message))
        return { ok: false, code: 'AUTH_INVALID', latencyMs: Date.now() - started };
      throw error;
    }
  }

  async function probeConnection(
    input: ProviderTestInput,
    spec: ProviderProbeSpec,
    fetchImpl: typeof fetch,
    signal?: AbortSignal,
  ): Promise<ProviderTestResult> {
    assertProbeApi?.(spec.nativeModel?.execution.pi.api);
    assertProbeApi?.(spec.api);
    const portable = !spec.api || ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(spec.api);
    if (input.kind === 'adhoc' && input.requestId && spec.agent === 'pi' && portable && !spec.catalogPresetId) {
      return logProbeFailure(spec, await probeProviderProtocols(spec, input.strategy === 'auto' && !spec.catalogPresetId && !spec.api && !spec.requestPath, fetchImpl, signal));
    }
    if (!signal) return runProviderProbe(spec, fetchImpl);
    return runProviderProbe(spec, (url, init) => {
      signal.throwIfAborted();
      return fetchImpl(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
    });
  }

  return { resolveSavedProbeSpec, runProviderProbe, testProviderConnection };
}
