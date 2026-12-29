import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import {
  appendProviderRequestPath,
  buildUserProvider,
  isLegacyMiniMaxPlanSeed,
  isModelSelectableForNewRoute,
  miniMaxPlanModelMetadata,
  modelProtocolComparison,
  providerBaseUrlForApi,
  storedCustomProviderId,
  type CatalogModel,
  type CustomProviderConfig,
  type Provider,
} from '@cindy/model-providers';
import type { AgentKind } from '@cindy/maker-core';
import { GHOST_HARNESS_MODEL_PROTOCOLS, type GhostHarnessModelProtocol } from '@cindy/plugin-protocol';
import { isCindyAiHostProvider, matchesHostModelProviderAllowlist, stripXaiSubscriptionModelPrefix } from '../../shared/pluginEngines.js';
import { getActiveCatalog, getBaseOfficialCatalog, getPublishedProviderPresets } from './active-catalog.js';
import { resolveCopilotAccountUrl, withCopilotInferenceHeaders } from './copilot-account-url.js';
import { lunaChatToolPayload } from './pi-provider-transport.js';
import {
  getProviderRouteCredentialRevision,
  isProviderRouteMutationInProgress,
  providerRoutingForModel,
} from './provider-route.js';

const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const REJECTED_BODY_DRAIN_MS = 500;
const DEFAULT_XAI_OAUTH_UPSTREAM_BASE = 'https://cli-chat-proxy.grok.com/v1';

const FORWARDABLE_REQUEST_HEADERS = new Set([
  'accept',
  'content-type',
  'user-agent',
  'anthropic-version',
  'anthropic-beta',
  'x-goog-api-client',
  'x-xai-token-auth',
  'x-authenticateresponse',
  'traceparent',
]);

function isForwardableHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if (FORWARDABLE_REQUEST_HEADERS.has(lower)) return true;
  if (lower.startsWith('x-grok-')) return true;
  return false;
}

export class ProxyAuthorizationError extends Error {
  readonly status: 403 | 503;
  readonly revokeProxy: boolean;

  constructor(message: string, options: { status?: 403 | 503; revokeProxy?: boolean } = {}) {
    super(message);
    this.name = 'ProxyAuthorizationError';
    this.status = options.status ?? 403;
    this.revokeProxy = options.revokeProxy ?? false;
  }
}

export interface HostModelProxyLimits {
  contextWindow?: number;
  maxOutputTokens?: number;
}

export function hostModelProxyLimits(model?: CatalogModel): HostModelProxyLimits {
  const known = (value?: number): value is number => value !== undefined && Number.isSafeInteger(value) && value > 0;
  return {
    ...(model?.contextWindowVerified && known(model.contextWindow) ? { contextWindow: model.contextWindow } : {}),
    ...(known(model?.maxOutput) ? { maxOutputTokens: model.maxOutput } : {}),
  };
}

export interface PluginHarnessModelProxyRoute extends HostModelProxyLimits {
  providerId: string;
  protocol: GhostHarnessModelProtocol;
  upstreamBaseUrl: string;
  upstreamModelId: string;
  requestPath?: string;
  resolveUpstreamHeaders: () => Promise<Record<string, string>>;
  resolveUpstreamBaseUrl?: (upstreamHeaders: Record<string, string>) => string;
  assertAuthorized?: () => void | Promise<void>;
  onUpstreamError?: (info: { status: number; body: string; requestHeaders: Record<string, string> }) => Promise<void> | void;
}

export interface PluginHarnessModelProxyHandle extends HostModelProxyLimits {
  url: string;
  token: string;
  protocol: GhostHarnessModelProtocol;
  modelId: string;
  profileDir?: string;
  byokRelay?: import('../cindy-brain/pluginHarnesses.js').PluginHarnessHostModelProxyConfig['byokRelay'];
  byokModelEffort?: import('@cindy/maker-core').AcpLineTransport['byokModelEffort'];
  close: () => Promise<void>;
  onRevoked?: (listener: () => void) => () => void;
}

export interface PluginHarnessModelProxyPorts {
  outboundFetch: typeof fetch;
  prepareModelRequest?(request: Record<string, unknown>, signal: AbortSignal): Promise<
    | { kind: 'unchanged' | 'degraded' }
    | { kind: 'transformed'; request: Record<string, unknown>; isCurrent?: () => Promise<boolean> }
    | { kind: 'skip' | 'block'; reason: string }
  >;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

function constantTimeTokenMatches(supplied: string, expectedToken: string): boolean {
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function apiKeyHeaderMatches(headers: IncomingMessage['headers'], expectedToken: string): boolean {
  let matched = false;
  const auth = headers.authorization;
  if (auth !== undefined) {
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
    if (!constantTimeTokenMatches(auth.slice('Bearer '.length), expectedToken)) return false;
    matched = true;
  }
  const xApiKey = headers['x-api-key'];
  if (xApiKey !== undefined) {
    if (typeof xApiKey !== 'string' || !constantTimeTokenMatches(xApiKey, expectedToken)) return false;
    matched = true;
  }
  const xGoogApiKey = headers['x-goog-api-key'];
  if (xGoogApiKey !== undefined) {
    if (typeof xGoogApiKey !== 'string' || !constantTimeTokenMatches(xGoogApiKey, expectedToken)) return false;
    matched = true;
  }
  return matched;
}

class RequestBodyAbortedError extends Error {
  constructor() {
    super('Request body read aborted');
    this.name = 'RequestBodyAbortedError';
  }
}

interface GeminiMediaPart {
  inlineData?: { mimeType?: unknown; data?: unknown };
  functionResponse?: { parts?: GeminiMediaPart[] };
}

function geminiInlineMediaBytes(part: GeminiMediaPart): number {
  const media = part?.inlineData;
  if (typeof media?.data !== 'string' || typeof media.mimeType !== 'string'
    || !/^(?:(?:image|audio|video)\/|application\/pdf(?:;|$))/i.test(media.mimeType)) return 0;
  return Buffer.byteLength(media.data, 'utf8');
}

export function geminiMediaExplainsBodyLimit(chunks: Buffer[], contentLength: string | undefined): boolean {
  const declaredBytes = Number(contentLength);
  if (!Number.isSafeInteger(declaredBytes) || declaredBytes <= MAX_REQUEST_BODY_BYTES) return false;
  const prefix = Buffer.concat(chunks).toString('utf8');
  let depth = 0;
  let contentsDepth = 0;
  let contentsKeyEnd = -1;
  const maxInlineDataDepth = 9;
  let closers = '';
  let dataKeyEnd = -1;
  let end = 0;
  let suffix = '';
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    if (ch === '"') {
      const start = i;
      let stringEnd = prefix.length;
      for (i++; i < prefix.length; i++) {
        if (prefix[i] === '"') break;
        if (prefix[i] === '\\') {
          const escapeLength = prefix[i + 1] === 'u' ? 6 : 2;
          if (i + escapeLength > prefix.length) stringEnd = i;
          i += escapeLength - 1;
        }
      }
      if (depth === 1 && prefix.slice(start, i + 1) === '"contents"') contentsKeyEnd = i + 1;
      if (contentsDepth && depth <= maxInlineDataDepth) {
        if (i >= prefix.length && dataKeyEnd >= 0 && prefix.slice(dataKeyEnd, start).trim() === ':') {
          end = stringEnd;
          suffix = '"' + closers;
        }
        dataKeyEnd = prefix.slice(start, i + 1) === '"data"' ? i + 1 : -1;
      }
    } else if (ch === '{' || ch === '[') {
      if (depth === 1 && ch === '[' && contentsKeyEnd >= 0
        && prefix.slice(contentsKeyEnd, i).trim() === ':') contentsDepth = depth + 1;
      depth++;
      if (depth <= maxInlineDataDepth) closers = (ch === '{' ? '}' : ']') + closers;
    } else if (ch === '}' || ch === ']') {
      if (depth === contentsDepth) break;
      if (depth <= maxInlineDataDepth) {
        closers = closers.slice(1);
        if (contentsDepth && ch === '}') {
          end = i + 1;
          suffix = closers;
        }
      }
      depth--;
    }
  }
  if (!end) return false;
  let parsed: { contents?: Array<{ parts?: GeminiMediaPart[] }> };
  try {
    parsed = JSON.parse(prefix.slice(0, end) + suffix) as typeof parsed;
  } catch {
    return false;
  }
  if (!Array.isArray(parsed.contents)) return false;
  let mediaBytes = 0;
  for (const content of parsed.contents) {
    if (!Array.isArray(content?.parts)) continue;
    for (const part of content.parts) {
      mediaBytes += geminiInlineMediaBytes(part);
      const toolParts = part?.functionResponse?.parts;
      if (Array.isArray(toolParts)) {
        for (const toolPart of toolParts) mediaBytes += geminiInlineMediaBytes(toolPart);
      }
    }
  }
  return mediaBytes > 0 && declaredBytes - mediaBytes <= MAX_REQUEST_BODY_BYTES;
}

async function readRequestBody(req: IncomingMessage, signal: AbortSignal, isGemini: boolean): Promise<Buffer> {
  if (signal.aborted) throw new RequestBodyAbortedError();
  const onAbort = () => {
    req.destroy(new RequestBodyAbortedError());
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (signal.aborted) throw new RequestBodyAbortedError();
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
      total += buf.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        const mediaLimit = isGemini && geminiMediaExplainsBodyLimit(chunks, req.headers['content-length']);
        throw new Error(mediaLimit
          ? 'Request inline media budget exceeded: local model proxy request body exceeds maximum allowed size'
          : 'Request body exceeds maximum allowed size');
      }
      chunks.push(buf);
    }
    if (signal.aborted) throw new RequestBodyAbortedError();
    return Buffer.concat(chunks);
  } catch (error) {
    if (signal.aborted) throw new RequestBodyAbortedError();
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const GEMINI_INFERENCE_PATH_RE = /^\/(?:(v1beta|v1)\/)?models\/([^/:]+(?:\/[^/:]+)*):(streamGenerateContent|generateContent)$/;

interface ParsedGeminiInferencePath {
  versionPrefix?: 'v1beta' | 'v1';
  action: 'streamGenerateContent' | 'generateContent';
}

function parseGeminiInferencePath(rawPathname: string): ParsedGeminiInferencePath | null {
  if (/%(?:2f|5c)/i.test(rawPathname) || /(?:^|\/)\.\.?(?:\/|$)/.test(rawPathname)) {
    return null;
  }
  const match = GEMINI_INFERENCE_PATH_RE.exec(rawPathname);
  if (!match) return null;
  const versionPrefix = match[1] === 'v1beta' || match[1] === 'v1' ? match[1] : undefined;
  const action = match[3] as 'streamGenerateContent' | 'generateContent';
  return { ...(versionPrefix ? { versionPrefix } : {}), action };
}

function encodeGeminiUpstreamModel(modelId: string): string {
  const normalized = modelId.trim().replace(/^models\//, '');
  const segments = normalized.split('/');
  if (segments.length === 0 || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Invalid Gemini upstream model id: ${modelId}`);
  }
  return segments.map((segment) => encodeURIComponent(segment)).join('/');
}

function resolveUpstreamGeminiEndpointUrl(
  route: PluginHarnessModelProxyRoute,
  incomingUrl: URL,
  parsedPath: ParsedGeminiInferencePath,
  baseUrlOverride?: string,
): string {
  const baseUrl = (baseUrlOverride ?? route.upstreamBaseUrl).trim();
  let endpoint: string;
  if (route.requestPath) {
    const rel = route.requestPath.startsWith('/') ? route.requestPath : `/${route.requestPath}`;
    endpoint = appendProviderRequestPath(baseUrl, rel);
  } else {
    const parsedBase = new URL(baseUrl);
    const normalizedBasePath = parsedBase.pathname.replace(/\/+$/, '');
    const encodedModel = encodeGeminiUpstreamModel(route.upstreamModelId);
    const modelSuffix = `/models/${encodedModel}:${parsedPath.action}`;
    const targetPath = /\/v\d+(?:(?:alpha|beta)\d*)?$/i.test(normalizedBasePath)
      ? modelSuffix
      : `/${parsedPath.versionPrefix ?? 'v1beta'}${modelSuffix}`;
    endpoint = appendProviderRequestPath(baseUrl, targetPath);
  }
  const targetUrl = new URL(endpoint);
  const alt = incomingUrl.searchParams.get('alt');
  if (alt === 'sse' || alt === 'json') {
    targetUrl.searchParams.set('alt', alt);
  } else if (parsedPath.action === 'streamGenerateContent' && !targetUrl.searchParams.has('alt')) {
    targetUrl.searchParams.set('alt', 'sse');
  }
  return targetUrl.toString();
}

function allowedInferencePath(protocol: Exclude<GhostHarnessModelProtocol, 'google-generative-ai'>): string {
  switch (protocol) {
    case 'openai-responses':
      return '/v1/responses';
    case 'openai-chat':
      return '/v1/chat/completions';
    case 'anthropic-messages':
      return '/v1/messages';
  }
}

function resolveUpstreamEndpointUrl(
  route: Pick<PluginHarnessModelProxyRoute, 'protocol' | 'upstreamBaseUrl' | 'requestPath'>,
  incomingPath: string,
  baseUrlOverride?: string,
): string {
  const baseUrl = (baseUrlOverride ?? route.upstreamBaseUrl).trim();
  if (route.requestPath) {
    const rel = route.requestPath.startsWith('/') ? route.requestPath : `/${route.requestPath}`;
    return appendProviderRequestPath(baseUrl, rel);
  }
  const parsedBase = new URL(baseUrl);
  const normalizedBasePath = parsedBase.pathname.replace(/\/+$/, '');
  const suffix = incomingPath.startsWith('/v1/') ? incomingPath.slice('/v1'.length) : incomingPath;
  const targetPath = /\/v\d+$/i.test(normalizedBasePath)
    ? suffix
    : route.protocol === 'anthropic-messages'
      ? incomingPath
      : suffix;
  return appendProviderRequestPath(baseUrl, targetPath);
}

function sendJson(res: ServerResponse, status: number, body: unknown, closeConnection = false): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    ...(closeConnection ? { connection: 'close' } : {}),
  });
  res.end(payload);
}

export async function openPluginHarnessModelProxy(
  route: PluginHarnessModelProxyRoute,
  ports: PluginHarnessModelProxyPorts,
): Promise<PluginHarnessModelProxyHandle> {
  const token = randomBytes(32).toString('hex');
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const activeControllers = new Set<AbortController>();
  const rejectedBodies = new Set<IncomingMessage>();
  const isGemini = route.protocol === 'google-generative-ai';
  const expectedPath = route.protocol === 'google-generative-ai' ? null : allowedInferencePath(route.protocol);

  let server!: Server;
  const closeProxy = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    for (const controller of activeControllers) controller.abort();
    activeControllers.clear();
    for (const req of rejectedBodies) req.destroy();
    rejectedBodies.clear();
    closePromise = new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
    return closePromise;
  };

  let revoked = false;
  const revokeListeners = new Set<() => void>();
  const notifyRevoked = (): void => {
    if (revoked) return;
    revoked = true;
    for (const listener of [...revokeListeners]) {
      revokeListeners.delete(listener);
      try {
        listener();
      } catch {
      }
    }
  };

  const handleAuthorizationError = (res: ServerResponse, error: unknown): void => {
    const status = error instanceof ProxyAuthorizationError ? error.status : 403;
    const shouldRevoke = error instanceof ProxyAuthorizationError && error.revokeProxy;
    if (shouldRevoke) void closeProxy();
    if (!res.headersSent && !res.destroyed) {
      sendJson(
        res,
        status,
        { error: { message: error instanceof Error ? error.message : 'Authorization boundary changed' } },
        shouldRevoke || closed,
      );
    }
    if (shouldRevoke) {
      if (res.writableFinished || res.destroyed) {
        queueMicrotask(notifyRevoked);
      } else {
        res.once('finish', notifyRevoked);
        res.once('close', notifyRevoked);
      }
    }
  };

  const enforceAuthorized = async (res: ServerResponse): Promise<boolean> => {
    if (!route.assertAuthorized) return true;
    try {
      await route.assertAuthorized();
      return true;
    } catch (error) {
      handleAuthorizationError(res, error);
      return false;
    }
  };

  server = createServer(async (req, res) => {
    if (closed) {
      sendJson(res, 503, { error: { message: 'Session model proxy is closed' } }, true);
      return;
    }
    if (!apiKeyHeaderMatches(req.headers, token)) {
      sendJson(res, 401, { error: { message: 'Invalid session proxy token' } });
      return;
    }
    if (!(await enforceAuthorized(res))) return;

    const method = (req.method ?? 'GET').toUpperCase();
    const incomingUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = incomingUrl.pathname;

    if (method === 'GET' && (pathname === '/v1/api-key' || pathname === '/api-key')) {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (isGemini && method === 'GET' && (pathname === '/v1/models' || pathname === '/v1beta/models')) {
      sendJson(res, 200, { models: [{ name: `models/${route.upstreamModelId}`,
        ...(route.contextWindow !== undefined ? { inputTokenLimit: route.contextWindow } : {}),
        ...(route.maxOutputTokens !== undefined ? { outputTokenLimit: route.maxOutputTokens } : {}),
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
      }] });
      return;
    }
    if (method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
      sendJson(res, 200, {
        object: 'list',
        data: [{ id: route.upstreamModelId, object: 'model', owned_by: route.providerId }],
      });
      return;
    }

    let geminiPath: ParsedGeminiInferencePath | null = null;
    if (isGemini) {
      geminiPath = method === 'POST' ? parseGeminiInferencePath(pathname) : null;
      if (!geminiPath) {
        sendJson(res, 404, { error: { message: `Unsupported route ${method} ${pathname}` } });
        return;
      }
    } else {
      const alternatePath = expectedPath!.startsWith('/v1/') ? expectedPath!.slice('/v1'.length) : expectedPath!;
      if (method !== 'POST' || (pathname !== expectedPath && pathname !== alternatePath)) {
        sendJson(res, 404, { error: { message: `Unsupported route ${method} ${pathname}` } });
        return;
      }
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    const abortOnResponseClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', abortOnResponseClose);

    try {
      let rawBody: Buffer;
      try {
        rawBody = await readRequestBody(req, controller.signal, isGemini);
      } catch (error) {
        if (closed || controller.signal.aborted || error instanceof RequestBodyAbortedError) {
          if (!res.headersSent && !res.destroyed) {
            sendJson(res, 503, { error: { message: 'Session model proxy is closed' } }, true);
          }
          return;
        }
        if (!req.destroyed && !req.readableEnded) {
          rejectedBodies.add(req);
          req.once('close', () => rejectedBodies.delete(req));
          req.resume();
          if (!res.shouldKeepAlive) {
            await new Promise<void>(resolve => {
              const finish = () => {
                clearTimeout(timer);
                req.off('end', finish);
                req.off('close', finish);
                resolve();
              };
              const timer = setTimeout(finish, REJECTED_BODY_DRAIN_MS);
              req.once('end', finish);
              req.once('close', finish);
            });
            if (closed || controller.signal.aborted || res.destroyed) return;
          }
        }
        sendJson(res, 413, { error: { message: error instanceof Error ? error.message : 'Payload too large' } });
        return;
      }

      if (closed || controller.signal.aborted) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 503, { error: { message: 'Session model proxy is closed' } }, true);
        }
        return;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendJson(res, 400, { error: { message: 'Request body must be a JSON object' } });
          return;
        }
        parsed.model = route.upstreamModelId;
      } catch {
        sendJson(res, 400, { error: { message: 'Request body must be valid JSON' } });
        return;
      }

      if (!(await enforceAuthorized(res))) return;

      let upstreamHeaders: Record<string, string>;
      try {
        upstreamHeaders = await route.resolveUpstreamHeaders();
      } catch (error) {
        if (error instanceof ProxyAuthorizationError) {
          handleAuthorizationError(res, error);
          return;
        }
        if (closed || controller.signal.aborted) {
          if (!res.headersSent && !res.destroyed) {
            sendJson(res, 503, { error: { message: 'Session model proxy is closed' } }, true);
          }
          return;
        }
        sendJson(res, 502, { error: { message: error instanceof Error ? error.message : 'Failed to load upstream credentials' } });
        return;
      }

      if (closed || controller.signal.aborted) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 503, { error: { message: 'Session model proxy is closed' } }, true);
        }
        return;
      }

      if (!(await enforceAuthorized(res))) return;

      const forwardHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string' && isForwardableHeader(key)) {
          forwardHeaders[key.toLowerCase()] = value;
        }
      }
      for (const [key, value] of Object.entries(upstreamHeaders)) {
        forwardHeaders[key.toLowerCase()] = value;
      }
      if (!forwardHeaders['content-type']) {
        forwardHeaders['content-type'] = 'application/json';
      }

      const resolvedBaseUrl = route.resolveUpstreamBaseUrl?.(upstreamHeaders) ?? route.upstreamBaseUrl;
      const upstreamUrl = isGemini
        ? resolveUpstreamGeminiEndpointUrl(route, incomingUrl, geminiPath!, resolvedBaseUrl)
        : resolveUpstreamEndpointUrl(route, expectedPath!, resolvedBaseUrl);
      const prepared = ports.prepareModelRequest ? await ports.prepareModelRequest(parsed, controller.signal) : undefined;
      if (controller.signal.aborted || closed) throw new RequestBodyAbortedError();
      const forwarded = prepared?.kind === 'transformed' && (!prepared.isCurrent || await prepared.isCurrent())
        ? prepared.request : parsed;
      if (prepared && !(await enforceAuthorized(res))) return;
      if (controller.signal.aborted || closed) throw new RequestBodyAbortedError();
      if (prepared?.kind === 'skip' || prepared?.kind === 'block') {
        sendJson(res, 422, { type: 'error', error: {
          type: prepared.kind === 'skip' ? 'plugin_request_skipped' : 'plugin_request_blocked',
          message: prepared.reason,
        } });
        return;
      }
      const pinnedBody = { ...forwarded, model: route.upstreamModelId };
      if (isGemini) Reflect.deleteProperty(pinnedBody, 'model');
      const outboundBody = route.protocol === 'openai-chat'
        ? lunaChatToolPayload(pinnedBody, { api: 'openai-completions', id: route.upstreamModelId })
        : pinnedBody;
      const upstreamRes = await ports.outboundFetch(upstreamUrl, {
        method: 'POST',
        headers: forwardHeaders,
        body: JSON.stringify(outboundBody),
        ...(isGemini ? { redirect: 'manual' as const } : {}),
        signal: controller.signal,
      });

      const contentType = upstreamRes.headers.get('content-type') ?? 'application/json';
      if ((upstreamRes.status === 401 || upstreamRes.status === 403) && route.onUpstreamError) {
        const errorText = await upstreamRes.text().catch(() => '');
        await Promise.resolve(route.onUpstreamError({
          status: upstreamRes.status,
          body: errorText,
          requestHeaders: forwardHeaders,
        })).catch((err) => {
          ports.log?.warn('plugin harness model proxy auth error handler failed', {
            providerId: route.providerId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        if (!res.headersSent) {
          res.writeHead(upstreamRes.status, { 'content-type': contentType });
          res.end(errorText);
        }
        return;
      }

      if (!res.headersSent) {
        const responseHeaders: Record<string, string> = { 'content-type': contentType };
        const cacheControl = upstreamRes.headers.get('cache-control');
        if (cacheControl) responseHeaders['cache-control'] = cacheControl;
        res.writeHead(upstreamRes.status, responseHeaders);
      }

      if (!upstreamRes.body) {
        res.end();
        return;
      }

      const readable = Readable.fromWeb(upstreamRes.body as unknown as import('node:stream/web').ReadableStream);
      readable.on('error', () => {
        if (!res.writableEnded && !res.destroyed) res.destroy();
      });
      const abortReadable = () => {
        readable.destroy();
        if (!res.writableEnded && !res.destroyed) res.destroy();
      };
      controller.signal.addEventListener('abort', abortReadable, { once: true });
      try {
        if (closed || controller.signal.aborted) {
          abortReadable();
        } else {
          readable.pipe(res);
          await new Promise<void>((resolve) => {
            res.once('close', resolve);
            res.once('finish', resolve);
          });
        }
      } finally {
        controller.signal.removeEventListener('abort', abortReadable);
      }
    } catch (error) {
      if (closed || controller.signal.aborted) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 503, { error: { message: 'Session model proxy is closed' } }, true);
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      } else if (!res.headersSent && !res.destroyed) {
        sendJson(res, 502, {
          error: { message: error instanceof Error ? error.message : 'Upstream model request failed' },
        });
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    } finally {
      res.off('close', abortOnResponseClose);
      activeControllers.delete(controller);
      if (closed && !res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Failed to bind plugin harness model proxy loopback port');
  }

  return {
    url: isGemini ? `http://127.0.0.1:${address.port}` : `http://127.0.0.1:${address.port}/v1`,
    token,
    protocol: route.protocol,
    modelId: route.upstreamModelId,
    ...(route.contextWindow !== undefined ? { contextWindow: route.contextWindow } : {}),
    ...(route.maxOutputTokens !== undefined ? { maxOutputTokens: route.maxOutputTokens } : {}),
    close: closeProxy,
    onRevoked(listener) {
      if (revoked) {
        queueMicrotask(listener);
        return () => {};
      }
      revokeListeners.add(listener);
      return () => revokeListeners.delete(listener);
    },
  };
}

export interface HostModelRouteResolverDeps {
  isXaiSubscriptionProviderId(providerId?: string | null): boolean;
  hasGrokOAuthLogin(providerId?: string): boolean;
  getGrokAccessToken(providerId?: string): Promise<string>;
  invalidateXaiAuth?(info: { status: number; body: string; requestHeaders: Record<string, string> }, providerId: string): Promise<void>;
  getCustomProvider(providerId: string): Promise<CustomProviderConfig | null>;
  readCustomProviderKey(providerId: string, agent: AgentKind): string | undefined;
  readCustomProviderHeaders?(providerId: string, agent: AgentKind): Record<string, string> | undefined;
  readGenericOAuthToken?(providerId: string): Promise<string | undefined>;
  canUseCindyGateway?(): boolean;
  getCindyGatewayEndpoint?(): string;
  readCindyGatewayKey?(): string | null | undefined;
  reportCindyGatewayKeyRejected?(key: string): void;
  assertOwnerBoundary?: () => void;
}

const RUNTIME_PREFERENCE: readonly AgentKind[] = ['codex', 'pi', 'claude-code'];

interface ResolvedCustomRuntimeTarget {
  agent: AgentKind;
  protocol: GhostHarnessModelProtocol;
  baseUrl: string;
  requestPath?: string;
}

function resolvePiNativeGeminiTarget(
  provider: ReturnType<typeof buildUserProvider>,
  wireModel: string | undefined,
): ResolvedCustomRuntimeTarget | null {
  const routing = provider.routing.pi;
  if (!routing || routing.disabled) return null;
  const model = wireModel
    ? provider.models.pi?.find((candidate) => candidate.id === wireModel)
    : undefined;
  if (model?.interfaceUnavailable) return null;
  const effectiveProtocol = model?.api ?? model?.piApi ?? model?.route?.wireProtocol ?? routing.wireProtocol;
  if (effectiveProtocol !== 'google-generative-ai') return null;
  const rawBaseUrl = model?.route?.baseUrl ?? providerBaseUrlForApi(routing.upstream, 'google-generative-ai');
  const baseUrl = rawBaseUrl?.trim();
  if (!baseUrl) return null;
  const requestPath = model?.route ? model.route.requestPath : routing.requestPath;
  return {
    agent: 'pi',
    protocol: 'google-generative-ai',
    baseUrl,
    ...(requestPath ? { requestPath } : {}),
  };
}

function resolveXdGatewayTarget(
  provider: Provider,
  modelId: string,
  supportedProtocols: readonly GhostHarnessModelProtocol[],
): { agent: AgentKind; protocol: GhostHarnessModelProtocol; model: CatalogModel; upstreamModelId: string } | null {
  const stripPrefix = (value: string) => {
    const trimmed = value.trim();
    return trimmed.startsWith('xd/') ? trimmed.slice('xd/'.length) : trimmed;
  };
  const trimmedModel = modelId.trim();
  const strippedModel = stripPrefix(trimmedModel);
  for (const agent of RUNTIME_PREFERENCE) {
    if (provider.routing?.[agent]?.disabled) continue;
    const entry = (provider.models[agent] ?? []).find((item) =>
      item.id === trimmedModel || item.id === strippedModel || stripPrefix(item.id) === strippedModel,
    );
    if (!entry || !isModelSelectableForNewRoute(entry, { userProvider: false })) continue;
    const rawProtocol = modelProtocolComparison(provider, { [agent]: entry }).forAgent(agent)?.outbound
      ?? provider.routing?.[agent]?.wireProtocol
      ?? (agent === 'codex' ? 'openai-responses' : agent === 'claude-code' ? 'anthropic-messages' : null);
    const protocol = rawProtocol === 'openai-completions' ? 'openai-chat' : rawProtocol;
    if (!protocol || !(GHOST_HARNESS_MODEL_PROTOCOLS as readonly string[]).includes(protocol)) continue;
    if (!(supportedProtocols as readonly string[]).includes(protocol)) continue;
    return {
      agent,
      protocol: protocol as GhostHarnessModelProtocol,
      model: entry,
      upstreamModelId: entry.id,
    };
  }
  return null;
}

function resolveCustomRuntimeTarget(
  provider: ReturnType<typeof buildUserProvider>,
  agent: AgentKind,
  wireModel: string | undefined,
): ResolvedCustomRuntimeTarget | null {
  let descriptor;
  try {
    descriptor = providerRoutingForModel(provider, agent, wireModel);
  } catch {
    return null;
  }
  if (!descriptor) {
    return agent === 'pi' ? resolvePiNativeGeminiTarget(provider, wireModel) : null;
  }
  if (descriptor.disabled) return null;
  const baseUrl = descriptor.upstream?.trim();
  if (!baseUrl) return null;
  const rawWire = descriptor.wireProtocol ?? (
    agent === 'codex'
      ? 'openai-responses'
      : agent === 'claude-code'
        ? 'anthropic-messages'
        : undefined
  );
  const protocol = GHOST_HARNESS_MODEL_PROTOCOLS.find(value => value === rawWire);
  if (!protocol) {
    return null;
  }
  return {
    agent,
    protocol,
    baseUrl,
    ...(descriptor.requestPath ? { requestPath: descriptor.requestPath } : {}),
  };
}

function stripCustomProviderModelPrefix(modelId: string, providerId: string, storedId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.startsWith(`${providerId}/`)) return trimmed.slice(providerId.length + 1);
  if (storedId !== providerId && trimmed.startsWith(`${storedId}/`)) return trimmed.slice(storedId.length + 1);
  return trimmed;
}

function buildHostProxyProvider(config: CustomProviderConfig) {
  const { presets: activePresets } = getActiveCatalog();
  const { presets: basePresets, modelRegistry } = getBaseOfficialCatalog();
  const presets = activePresets?.length ? activePresets : basePresets;
  const provider = buildUserProvider(config, { presets, publishedPresets: getPublishedProviderPresets() });
  const openCodeAgents = RUNTIME_PREFERENCE.filter(agent => {
    const presetId = config.runtimes[agent]?.catalogPresetId;
    return presetId === 'opencode' || presetId === 'opencode-go';
  });
  if (openCodeAgents.length === 0) return provider;
  const runtimes = Object.fromEntries(
    openCodeAgents.map(agent => [agent, config.runtimes[agent]]),
  );
  const openCode = buildUserProvider({ ...config, runtimes }, { presets: basePresets, modelRegistry });
  return {
    ...provider,
    routing: { ...provider.routing, ...openCode.routing },
    models: { ...provider.models, ...openCode.models },
  };
}

function miniMaxRegistryProxyLimits(
  config: CustomProviderConfig,
  target: ResolvedCustomRuntimeTarget & { upstreamModelId: string },
): HostModelProxyLimits {
  const { agent, protocol, baseUrl, requestPath, upstreamModelId } = target;
  const runtime = config.runtimes[agent];
  if (runtime?.catalogPresetId !== 'minimax-cn' || config.auth?.method !== 'oauth'
      || (protocol !== 'anthropic-messages' && protocol !== 'openai-responses')
      || !miniMaxPlanModelMetadata(upstreamModelId, config.auth.oauth, { baseUrl, wireProtocol: protocol, requestPath })) {
    return {};
  }
  const model = runtime.models.find(entry => entry.id === upstreamModelId);
  if (!model) return {};
  const modelForProjection = isLegacyMiniMaxPlanSeed(agent, config.auth.oauth, runtime, model)
    ? { ...model, contextWindow: undefined, supportsImageInput: undefined }
    : model;
  const route = {
    baseUrl, wireProtocol: protocol,
    requestPath: requestPath ?? (protocol === 'anthropic-messages' ? '/v1/messages' : '/responses'),
  };
  const { presets, modelRegistry } = getBaseOfficialCatalog();
  const projected = buildUserProvider({
    ...config, runtimes: { [agent]: { ...runtime, models: [{ ...modelForProjection, route }] } },
  }, { presets, modelRegistry, publishedPresets: getPublishedProviderPresets() });
  return hostModelProxyLimits(projected.models[agent]?.find(entry => entry.id === upstreamModelId));
}

export async function resolveHostModelProxyRoute(
  input: {
    hostProviderId: string;
    modelId: string;
    supportedProtocols: readonly GhostHarnessModelProtocol[];
  },
  deps: HostModelRouteResolverDeps,
): Promise<PluginHarnessModelProxyRoute> {
  const { hostProviderId, modelId, supportedProtocols } = input;
  const trimmedModel = modelId.trim();
  if (!trimmedModel) {
    throw new Error('A model id is required to start a host-routed plugin harness task');
  }

  if (hostProviderId === 'xd') {
    const readGateway = () => {
      deps.assertOwnerBoundary?.();
      if (!deps.canUseCindyGateway?.()) return null;
      const endpoint = (deps.getCindyGatewayEndpoint?.() ?? '').trim().replace(/\/+$/, '');
      const key = deps.readCindyGatewayKey?.()?.trim() ?? '';
      return endpoint && key ? { endpoint, key } : null;
    };
    const initialGateway = readGateway();
    if (!initialGateway) {
      throw new Error('Cindy AI is not available for plugin harness routing');
    }
    const provider = getActiveCatalog().providers.find((item) => item.id === 'xd');
    if (!provider || !isCindyAiHostProvider(provider.id, provider)) {
      throw new Error('Cindy AI model catalog is not available for plugin harness routing');
    }
    const target = resolveXdGatewayTarget(provider, trimmedModel, supportedProtocols);
    if (!target) {
      throw new Error(`Cindy AI has no endpoint compatible with this harness (${supportedProtocols.join(', ')})`);
    }
    const readCindyCoherent = () => {
      deps.assertOwnerBoundary?.();
      if (!deps.canUseCindyGateway?.()) {
        throw new ProxyAuthorizationError('Cindy AI is not available for this account', {
          status: 403,
          revokeProxy: true,
        });
      }
      const endpoint = (deps.getCindyGatewayEndpoint?.() ?? '').trim().replace(/\/+$/, '');
      if (endpoint !== initialGateway.endpoint) {
        throw new ProxyAuthorizationError('Cindy AI endpoint changed; start a new turn', {
          status: 403,
          revokeProxy: true,
        });
      }
      const key = deps.readCindyGatewayKey?.()?.trim() ?? '';
      if (!key) {
        throw new ProxyAuthorizationError('Cindy AI credentials are no longer available', {
          status: 403,
          revokeProxy: true,
        });
      }
      const currentProvider = getActiveCatalog().providers.find((item) => item.id === 'xd');
      const currentTarget = currentProvider && isCindyAiHostProvider(currentProvider.id, currentProvider)
        ? resolveXdGatewayTarget(currentProvider, trimmedModel, supportedProtocols)
        : null;
      if (
        !currentTarget ||
        currentTarget.protocol !== target.protocol ||
        currentTarget.upstreamModelId !== target.upstreamModelId
      ) {
        throw new ProxyAuthorizationError('Cindy AI model route is no longer available; start a new turn', {
          status: 403,
          revokeProxy: true,
        });
      }
      return { endpoint, key };
    };
    const assertCindyCoherent = (): void => {
      readCindyCoherent();
    };
    const upstreamBaseUrl = target.protocol === 'openai-responses' || target.protocol === 'openai-chat'
      ? `${initialGateway.endpoint}/v1`
      : initialGateway.endpoint;
    return {
      providerId: hostProviderId,
      protocol: target.protocol,
      upstreamBaseUrl,
      upstreamModelId: target.upstreamModelId,
      ...hostModelProxyLimits(target.model),
      assertAuthorized: assertCindyCoherent,
      resolveUpstreamHeaders: async () => {
        const { key } = readCindyCoherent();
        const headers: Record<string, string> = { authorization: `Bearer ${key}` };
        if (target.protocol === 'anthropic-messages') headers['x-api-key'] = key;
        return headers;
      },
      onUpstreamError: deps.reportCindyGatewayKeyRejected
        ? (info) => {
            if (info.status !== 401) return;
            const authorization = info.requestHeaders.authorization;
            const usedKey = authorization?.startsWith('Bearer ')
              ? authorization.slice('Bearer '.length).trim()
              : info.requestHeaders['x-api-key']?.trim();
            if (usedKey) deps.reportCindyGatewayKeyRejected!(usedKey);
          }
        : undefined,
    };
  }

  if (deps.isXaiSubscriptionProviderId(hostProviderId)) {
    if (isProviderRouteMutationInProgress(hostProviderId)) {
      throw new Error(`xAI provider ${hostProviderId} configuration is being updated; please retry`);
    }
    if (!supportedProtocols.includes('openai-responses')) {
      throw new Error(`This harness does not support the openai-responses protocol required by ${hostProviderId}`);
    }
    if (!deps.hasGrokOAuthLogin(hostProviderId)) {
      throw new Error(`xAI provider ${hostProviderId} is not signed in. Please sign in under Settings → Model providers.`);
    }
    const initialRevision = getProviderRouteCredentialRevision(hostProviderId);
    const upstreamModelId = stripXaiSubscriptionModelPrefix(trimmedModel, hostProviderId);
    const providers = getActiveCatalog().providers;
    const catalogProvider = providers.find(provider => provider.id === hostProviderId)
      ?? providers.find(provider => provider.id === 'xai');
    const model = RUNTIME_PREFERENCE.map(agent => catalogProvider?.models[agent]?.find(entry =>
      stripXaiSubscriptionModelPrefix(entry.id, hostProviderId) === upstreamModelId,
    )).find(entry => entry !== undefined);
    const assertXaiCoherent = (): void => {
      deps.assertOwnerBoundary?.();
      if (isProviderRouteMutationInProgress(hostProviderId)) {
        throw new ProxyAuthorizationError(`Provider ${hostProviderId} configuration is being updated`, { status: 503 });
      }
      if (getProviderRouteCredentialRevision(hostProviderId) !== initialRevision) {
        throw new ProxyAuthorizationError(`Provider ${hostProviderId} configuration changed; start a new turn`, {
          status: 403,
          revokeProxy: true,
        });
      }
      if (!deps.hasGrokOAuthLogin(hostProviderId)) {
        throw new ProxyAuthorizationError(`xAI provider ${hostProviderId} is no longer signed in`, {
          status: 403,
          revokeProxy: true,
        });
      }
    };
    return {
      providerId: hostProviderId,
      protocol: 'openai-responses',
      upstreamBaseUrl: DEFAULT_XAI_OAUTH_UPSTREAM_BASE,
      upstreamModelId,
      ...hostModelProxyLimits(model),
      assertAuthorized: assertXaiCoherent,
      resolveUpstreamHeaders: async () => {
        assertXaiCoherent();
        const accessToken = await deps.getGrokAccessToken(hostProviderId);
        return {
          authorization: `Bearer ${accessToken}`,
          'x-xai-token-auth': 'xai-grok-cli',
        };
      },
      onUpstreamError: deps.invalidateXaiAuth
        ? (info) => deps.invalidateXaiAuth!(info, hostProviderId)
        : undefined,
    };
  }

  const storedId = storedCustomProviderId(hostProviderId);
  if (isProviderRouteMutationInProgress(hostProviderId) || isProviderRouteMutationInProgress(storedId)) {
    throw new Error(`Provider ${hostProviderId} configuration is being updated; please retry`);
  }
  const initialRevision = getProviderRouteCredentialRevision(hostProviderId);
  const initialStoredRevision = getProviderRouteCredentialRevision(storedId);
  const custom = await deps.getCustomProvider(storedId);
  if (!custom) {
    throw new Error(`Host model provider ${hostProviderId} is not available for plugin harness routing`);
  }
  if (custom.auth?.method === 'oauth' && (custom.auth.native || !custom.auth.oauth)) {
    throw new Error(`Provider ${custom.name} OAuth mode is not supported for plugin harness routing`);
  }

  const provider = buildHostProxyProvider(custom);
  const candidateModelId = stripCustomProviderModelPrefix(trimmedModel, hostProviderId, storedId);
  let matched: (ResolvedCustomRuntimeTarget & { upstreamModelId: string }) | null = null;
  let modelListedOnAnyRuntime = false;

  for (const agent of RUNTIME_PREFERENCE) {
    const runtime = custom.runtimes[agent];
    if (!runtime) continue;
    const modelEntry = runtime.models?.find((item) => item.id === candidateModelId || item.id === trimmedModel);
    if (!modelEntry) continue;
    modelListedOnAnyRuntime = true;
    const target = resolveCustomRuntimeTarget(provider, agent, modelEntry.id);
    if (!target || !supportedProtocols.includes(target.protocol)) continue;
    matched = { ...target, upstreamModelId: modelEntry.id };
    break;
  }

  if (!matched && !modelListedOnAnyRuntime) {
    for (const agent of RUNTIME_PREFERENCE) {
      if (!custom.runtimes[agent]) continue;
      const target = resolveCustomRuntimeTarget(provider, agent, undefined);
      if (!target || !supportedProtocols.includes(target.protocol)) continue;
      matched = { ...target, upstreamModelId: candidateModelId };
      break;
    }
  }

  if (!matched) {
    throw new Error(`Provider ${custom.name} has no endpoint compatible with this harness (${supportedProtocols.join(', ')})`);
  }

  const { agent, protocol, baseUrl, requestPath, upstreamModelId } = matched;
  const authMethod = custom.auth?.method ?? 'apiKey';
  const runtimeHeaders = custom.runtimes[agent]?.headers;

  const assertCustomCoherent = async (): Promise<void> => {
    deps.assertOwnerBoundary?.();
    if (isProviderRouteMutationInProgress(hostProviderId) || isProviderRouteMutationInProgress(storedId)) {
      throw new ProxyAuthorizationError(`Provider ${custom.name} configuration is being updated`, { status: 503 });
    }
    if (
      getProviderRouteCredentialRevision(hostProviderId) !== initialRevision
      || getProviderRouteCredentialRevision(storedId) !== initialStoredRevision
    ) {
      throw new ProxyAuthorizationError(`Provider ${custom.name} configuration changed; start a new turn`, {
        status: 403,
        revokeProxy: true,
      });
    }
    const liveCustom = await deps.getCustomProvider(storedId);
    if (!liveCustom || (liveCustom.auth?.method ?? 'apiKey') !== authMethod) {
      throw new ProxyAuthorizationError(`Provider ${custom.name} configuration changed; start a new turn`, {
        status: 403,
        revokeProxy: true,
      });
    }
    const liveProvider = buildHostProxyProvider(liveCustom);
    const liveWireModel = liveCustom.runtimes[agent]?.models?.some((item) => item.id === upstreamModelId)
      ? upstreamModelId
      : modelListedOnAnyRuntime
        ? null
        : undefined;
    const liveTarget = liveWireModel === null
      ? null
      : resolveCustomRuntimeTarget(liveProvider, agent, liveWireModel);
    if (
      !liveTarget
      || liveTarget.protocol !== protocol
      || liveTarget.baseUrl !== baseUrl
      || (liveTarget.requestPath ?? undefined) !== (requestPath ?? undefined)
    ) {
      throw new ProxyAuthorizationError(`Provider ${custom.name} endpoint changed; start a new turn`, {
        status: 403,
        revokeProxy: true,
      });
    }
  };

  return {
    providerId: hostProviderId,
    protocol,
    upstreamBaseUrl: baseUrl,
    ...(requestPath ? { requestPath } : {}),
    upstreamModelId,
    ...hostModelProxyLimits(modelListedOnAnyRuntime ? provider.models[agent]?.find(entry =>
      stripCustomProviderModelPrefix(entry.id, hostProviderId, storedId) === upstreamModelId,
    ) : undefined),
    ...(modelListedOnAnyRuntime ? miniMaxRegistryProxyLimits(custom, matched) : {}),
    assertAuthorized: assertCustomCoherent,
    ...(authMethod === 'oauth'
      ? {
          resolveUpstreamBaseUrl: (upstreamHeaders: Record<string, string>) => {
            const auth = upstreamHeaders.authorization;
            const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
            return token ? resolveCopilotAccountUrl(baseUrl, token) : baseUrl;
          },
        }
      : {}),
    resolveUpstreamHeaders: async () => {
      await assertCustomCoherent();
      const customHeaders = deps.readCustomProviderHeaders?.(storedId, agent) ?? {};
      const headers: Record<string, string> = { ...(runtimeHeaders ?? {}), ...customHeaders };
      if (authMethod === 'oauth') {
        const token = await deps.readGenericOAuthToken?.(storedId);
        if (!token) throw new Error(`Provider ${custom.name} OAuth sign-in is unavailable`);
        const resolvedAccountBase = resolveCopilotAccountUrl(baseUrl, token);
        return {
          ...withCopilotInferenceHeaders(resolvedAccountBase, headers),
          authorization: `Bearer ${token}`,
        };
      } else if (authMethod === 'apiKey') {
        const apiKey = deps.readCustomProviderKey(storedId, agent)?.trim();
        if (!apiKey) throw new Error(`Provider ${custom.name} API key is not configured`);
        if (protocol === 'anthropic-messages') {
          headers['x-api-key'] = apiKey;
          headers.authorization = `Bearer ${apiKey}`;
          if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
        } else if (protocol === 'google-generative-ai') {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'x-goog-api-key') delete headers[key];
          }
          headers['x-goog-api-key'] = apiKey;
        } else {
          headers.authorization = `Bearer ${apiKey}`;
        }
      }
      return headers;
    },
  };
}

export interface PluginHarnessModelProxyOpenerPorts {
  getHarness(harnessKey: string): {
    name: string;
    hostModelRouting?: {
      protocols: readonly GhostHarnessModelProtocol[];
      providers?: readonly string[];
    };
  } | undefined;
  getOwnerScope(): string;
  isBoundaryPending(): boolean;
  routeDeps: Omit<HostModelRouteResolverDeps, 'assertOwnerBoundary'>;
  outboundFetch: typeof fetch;
  prepareModelRequest?(identity: {
    sessionId: string;
    harnessId: string;
    providerId: string;
    companionEligible(): boolean;
  }, request: Record<string, unknown>, signal: AbortSignal): ReturnType<NonNullable<PluginHarnessModelProxyPorts['prepareModelRequest']>>;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export function createPluginHarnessModelProxyOpener(
  ports: PluginHarnessModelProxyOpenerPorts,
): (harnessKey: string, route: { providerId: string; model?: string }, sessionId?: string) => Promise<PluginHarnessModelProxyHandle> {
  return async (harnessKey, route, sessionId) => {
    const harness = ports.getHarness(harnessKey);
    if (!harness?.hostModelRouting?.protocols.length) {
      throw new Error(`Task engine ${harness?.name ?? harnessKey} does not declare hostModelRouting`);
    }
    if (!matchesHostModelProviderAllowlist(harness.hostModelRouting.providers, route.providerId, {
      xai: () => ports.routeDeps.isXaiSubscriptionProviderId(route.providerId),
    })) {
      throw new Error(`Task engine ${harness.name} does not support host provider ${route.providerId}`);
    }

    const ownerScope = ports.getOwnerScope();
    const assertOwnerBoundary = (): void => {
      if (ports.isBoundaryPending() || ports.getOwnerScope() !== ownerScope) {
        throw new Error('Cindy account boundary changed');
      }
    };
    assertOwnerBoundary();

    const resolved = await resolveHostModelProxyRoute(
      {
        hostProviderId: route.providerId,
        modelId: route.model ?? '',
        supportedProtocols: harness.hostModelRouting.protocols,
      },
      {
        ...ports.routeDeps,
        assertOwnerBoundary,
      },
    );

    return openPluginHarnessModelProxy(resolved, {
      outboundFetch: ports.outboundFetch,
      log: ports.log,
      ...(sessionId && ports.prepareModelRequest ? {
        prepareModelRequest: (request, signal) => ports.prepareModelRequest!({
          sessionId, harnessId: harnessKey, providerId: route.providerId,
          companionEligible: () => !ports.isBoundaryPending() && ports.getOwnerScope() === ownerScope,
        }, request, signal),
      } : {}),
    });
  };
}
