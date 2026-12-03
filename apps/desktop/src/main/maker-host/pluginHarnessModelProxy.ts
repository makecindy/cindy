/**
 * Single-session loopback model proxy for host-routed plugin harnesses.
 *
 * When a plugin harness declares `hostModelRouting` (e.g. Grok CLI) and a task
 * pairs it with one of Cindy's own model providers / account pools
 * (`acp-plugin:<ghostId>:<harnessId>@<hostProviderId>`), Cindy opens a dedicated
 * loopback listener on `127.0.0.1:0` with a random ephemeral Bearer secret:
 *
 * - Real OAuth tokens and API keys stay in the Cindy main process and are injected
 *   per request right before forwarding upstream.
 * - Requests are strictly pinned to the single authorized `(hostProviderId, model)`
 *   of this session and only whitelisted inference/model paths are served.
 * - Switching Cindy accounts or closing/aborting the session immediately revokes
 *   the token and closes the listener.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import type { CustomProviderConfig, CustomProviderRuntimeConfig } from '@cindy/model-providers';
import type { AgentKind } from '@cindy/maker-core';
import type { GhostHarnessModelProtocol } from '@cindy/plugin-protocol';

const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_XAI_OAUTH_UPSTREAM_BASE = 'https://cli-chat-proxy.grok.com/v1';

/** Headers that are safe to forward from a local CLI harness to the upstream model API. */
const FORWARDABLE_REQUEST_HEADERS = new Set([
  'accept',
  'content-type',
  'user-agent',
  'anthropic-version',
  'anthropic-beta',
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

export interface PluginHarnessModelProxyRoute {
  providerId: string;
  protocol: GhostHarnessModelProtocol;
  /** Upstream base URL (e.g. `https://cli-chat-proxy.grok.com/v1` or custom provider baseUrl). */
  upstreamBaseUrl: string;
  /** Wire model id sent to the upstream API (prefixes like `xai/` stripped when appropriate). */
  upstreamModelId: string;
  /** Optional custom relative request path (e.g. custom provider `requestPath`). */
  requestPath?: string;
  /** Per-request live upstream auth & custom headers. */
  resolveUpstreamHeaders: () => Promise<Record<string, string>>;
  /** Optional owner/connection boundary guard checked on every request. */
  assertAuthorized?: () => void;
  /** Optional upstream 401/403 error observer (e.g. xAI OAuth invalidation). */
  onUpstreamError?: (info: { status: number; body: string; requestHeaders: Record<string, string> }) => Promise<void> | void;
}

export interface PluginHarnessModelProxyHandle {
  /** Loopback base URL with `/v1` prefix (e.g. `http://127.0.0.1:54321/v1`). */
  url: string;
  /** Ephemeral random Bearer token required on every request. */
  token: string;
  protocol: GhostHarnessModelProtocol;
  modelId: string;
  /** Immediately revokes the session token and closes the loopback server. */
  close: () => Promise<void>;
}

export interface PluginHarnessModelProxyPorts {
  outboundFetch: typeof fetch;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

function bearerTokenMatches(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const supplied = authHeader.slice('Bearer '.length);
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function apiKeyHeaderMatches(req: IncomingMessage, expectedToken: string): boolean {
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
  if (bearerTokenMatches(auth, expectedToken)) return true;
  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined;
  if (!xApiKey) return false;
  const a = Buffer.from(xApiKey, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new Error('Request body exceeds maximum allowed size');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function allowedInferencePath(protocol: GhostHarnessModelProtocol): string {
  switch (protocol) {
    case 'openai-responses':
      return '/v1/responses';
    case 'openai-chat':
      return '/v1/chat/completions';
    case 'anthropic-messages':
      return '/v1/messages';
  }
}

function resolveUpstreamEndpointUrl(route: PluginHarnessModelProxyRoute, incomingPath: string): string {
  const base = route.upstreamBaseUrl.replace(/\/+$/, '');
  if (route.requestPath) {
    const rel = route.requestPath.startsWith('/') ? route.requestPath : `/${route.requestPath}`;
    return `${base}${rel}`;
  }
  const suffix = incomingPath.startsWith('/v1/') ? incomingPath.slice('/v1'.length) : incomingPath;
  // If baseUrl already ends with /v1, append `/responses` (not `/v1/responses`).
  if (/\/v\d+$/i.test(base)) {
    return `${base}${suffix}`;
  }
  if (route.protocol === 'anthropic-messages') {
    return `${base}${incomingPath}`;
  }
  return `${base}${suffix}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

/**
 * Starts a dedicated loopback HTTP proxy scoped strictly to one session and one model route.
 */
export async function openPluginHarnessModelProxy(
  route: PluginHarnessModelProxyRoute,
  ports: PluginHarnessModelProxyPorts,
): Promise<PluginHarnessModelProxyHandle> {
  const token = randomBytes(32).toString('hex');
  let closed = false;
  const activeControllers = new Set<AbortController>();
  const expectedPath = allowedInferencePath(route.protocol);

  const server: Server = createServer(async (req, res) => {
    if (closed) {
      sendJson(res, 503, { error: { message: 'Session model proxy is closed' } });
      return;
    }
    if (!apiKeyHeaderMatches(req, token)) {
      sendJson(res, 401, { error: { message: 'Invalid session proxy token' } });
      return;
    }
    try {
      route.assertAuthorized?.();
    } catch (error) {
      sendJson(res, 403, { error: { message: error instanceof Error ? error.message : 'Authorization boundary changed' } });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

    // Local CLI startup probes — never leave localhost and never expose other models.
    if (method === 'GET' && (pathname === '/v1/api-key' || pathname === '/api-key')) {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
      sendJson(res, 200, {
        object: 'list',
        data: [{ id: route.upstreamModelId, object: 'model', owned_by: route.providerId }],
      });
      return;
    }

    const alternatePath = expectedPath.startsWith('/v1/') ? expectedPath.slice('/v1'.length) : expectedPath;
    if (method !== 'POST' || (pathname !== expectedPath && pathname !== alternatePath)) {
      sendJson(res, 404, { error: { message: `Unsupported route ${method} ${pathname}` } });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readRequestBody(req);
    } catch (error) {
      sendJson(res, 413, { error: { message: error instanceof Error ? error.message : 'Payload too large' } });
      return;
    }

    let forwardedBody: string;
    try {
      const parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, { error: { message: 'Request body must be a JSON object' } });
        return;
      }
      // Strictly pin the upstream model to the single authorized model of this session.
      parsed.model = route.upstreamModelId;
      forwardedBody = JSON.stringify(parsed);
    } catch {
      sendJson(res, 400, { error: { message: 'Request body must be valid JSON' } });
      return;
    }

    let upstreamHeaders: Record<string, string>;
    try {
      upstreamHeaders = await route.resolveUpstreamHeaders();
    } catch (error) {
      sendJson(res, 502, { error: { message: error instanceof Error ? error.message : 'Failed to load upstream credentials' } });
      return;
    }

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

    const upstreamUrl = resolveUpstreamEndpointUrl(route, expectedPath);
    const controller = new AbortController();
    activeControllers.add(controller);
    const abortOnClose = () => controller.abort();
    req.once('close', abortOnClose);

    try {
      const upstreamRes = await ports.outboundFetch(upstreamUrl, {
        method: 'POST',
        headers: forwardHeaders,
        body: forwardedBody,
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
        if (!res.writableEnded) res.end();
      });
      readable.pipe(res);
      await new Promise<void>((resolve) => {
        res.once('close', resolve);
        res.once('finish', resolve);
      });
    } catch (error) {
      if (!closed && !controller.signal.aborted && !res.headersSent) {
        sendJson(res, 502, {
          error: { message: error instanceof Error ? error.message : 'Upstream model request failed' },
        });
      }
    } finally {
      req.off('close', abortOnClose);
      activeControllers.delete(controller);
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
    url: `http://127.0.0.1:${address.port}/v1`,
    token,
    protocol: route.protocol,
    modelId: route.upstreamModelId,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const controller of activeControllers) controller.abort();
      activeControllers.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/* ── Route resolution from Cindy's host providers & account pools ─────────── */

export interface HostModelRouteResolverDeps {
  isXaiSubscriptionProviderId(providerId?: string | null): boolean;
  hasGrokOAuthLogin(providerId?: string): boolean;
  getGrokAccessToken(providerId?: string): Promise<string>;
  invalidateXaiAuth?(info: { status: number; body: string; requestHeaders: Record<string, string> }, providerId: string): Promise<void>;
  getCustomProvider(providerId: string): Promise<CustomProviderConfig | null>;
  readCustomProviderKey(providerId: string, agent: AgentKind): string | undefined;
  readCustomProviderHeaders?(providerId: string, agent: AgentKind): Record<string, string> | undefined;
  readGenericOAuthToken?(providerId: string): Promise<string | undefined>;
  assertOwnerBoundary?: () => void;
}

const RUNTIME_PREFERENCE: readonly AgentKind[] = ['codex', 'pi', 'claude-code'];

function inferRuntimeProtocol(agent: AgentKind, runtime: CustomProviderRuntimeConfig): GhostHarnessModelProtocol | null {
  const raw = runtime.wireProtocol;
  if (raw === 'openai-responses' || raw === 'openai-chat' || raw === 'anthropic-messages') return raw;
  if (agent === 'codex') return 'openai-responses';
  if (agent === 'claude-code') return 'anthropic-messages';
  return 'openai-chat';
}

function stripProviderPrefix(modelId: string, providerId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.startsWith('xai/')) return trimmed.slice('xai/'.length);
  if (trimmed.startsWith('x-ai/')) return trimmed.slice('x-ai/'.length);
  if (trimmed.startsWith(`${providerId}/`)) return trimmed.slice(providerId.length + 1);
  return trimmed;
}

/**
 * Resolves a Cindy host provider + model into a single-session loopback proxy route
 * compatible with the plugin harness's declared `supportedProtocols`.
 */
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

  // 1. Cindy's xAI / SuperGrok OAuth subscription account pool (`xai` and standalone xAI accounts).
  if (deps.isXaiSubscriptionProviderId(hostProviderId)) {
    if (!supportedProtocols.includes('openai-responses')) {
      throw new Error(`This harness does not support the openai-responses protocol required by ${hostProviderId}`);
    }
    if (!deps.hasGrokOAuthLogin(hostProviderId)) {
      throw new Error(`xAI provider ${hostProviderId} is not signed in. Please sign in under Settings → Model providers.`);
    }
    const upstreamModelId = stripProviderPrefix(trimmedModel, hostProviderId);
    return {
      providerId: hostProviderId,
      protocol: 'openai-responses',
      upstreamBaseUrl: DEFAULT_XAI_OAUTH_UPSTREAM_BASE,
      upstreamModelId,
      assertAuthorized: deps.assertOwnerBoundary,
      resolveUpstreamHeaders: async () => {
        deps.assertOwnerBoundary?.();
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

  // 2. User-configured / BYOM providers (`custom_providers` — API key, generic OAuth, or keyless).
  const custom = await deps.getCustomProvider(hostProviderId);
  if (!custom) {
    throw new Error(`Host model provider ${hostProviderId} is not available for plugin harness routing`);
  }

  let matched: { agent: AgentKind; runtime: CustomProviderRuntimeConfig; protocol: GhostHarnessModelProtocol } | null = null;
  for (const agent of RUNTIME_PREFERENCE) {
    const runtime = custom.runtimes[agent];
    if (!runtime?.baseUrl?.trim()) continue;
    const protocol = inferRuntimeProtocol(agent, runtime);
    if (!protocol || !supportedProtocols.includes(protocol)) continue;
    matched = { agent, runtime, protocol };
    break;
  }
  if (!matched) {
    throw new Error(`Provider ${custom.name} has no endpoint compatible with this harness (${supportedProtocols.join(', ')})`);
  }

  const { agent, runtime, protocol } = matched;
  const authMethod = custom.auth?.method ?? 'apiKey';
  const upstreamModelId = stripProviderPrefix(trimmedModel, hostProviderId);

  return {
    providerId: hostProviderId,
    protocol,
    upstreamBaseUrl: runtime.baseUrl.trim(),
    ...(runtime.requestPath ? { requestPath: runtime.requestPath } : {}),
    upstreamModelId,
    assertAuthorized: deps.assertOwnerBoundary,
    resolveUpstreamHeaders: async () => {
      deps.assertOwnerBoundary?.();
      const customHeaders = deps.readCustomProviderHeaders?.(hostProviderId, agent) ?? {};
      const headers: Record<string, string> = { ...customHeaders };
      if (authMethod === 'oauth') {
        const token = await deps.readGenericOAuthToken?.(hostProviderId);
        if (!token) throw new Error(`Provider ${custom.name} OAuth sign-in is unavailable`);
        headers.authorization = `Bearer ${token}`;
      } else if (authMethod === 'apiKey') {
        const apiKey = deps.readCustomProviderKey(hostProviderId, agent)?.trim();
        if (!apiKey) throw new Error(`Provider ${custom.name} API key is not configured`);
        if (protocol === 'anthropic-messages') {
          headers['x-api-key'] = apiKey;
          if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
        } else {
          headers.authorization = `Bearer ${apiKey}`;
        }
      }
      return headers;
    },
  };
}
