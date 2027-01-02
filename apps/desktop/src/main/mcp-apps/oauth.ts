import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fetchWithSsrFGuard } from '@cindy/browser-control-runtime/ssrf-runtime';
import {
  auth, discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata,
  extractWWWAuthenticateParams, refreshAuthorization, type OAuthClientProvider,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CustomMcpOAuthState } from '../../shared/customMcp.js';

export interface McpOAuth {
  login: typeof login;
  fetch: typeof authorizedFetch;
  read(): string;
  write(value: string): void;
  open(url: URL): Promise<void>;
  now(): number;
  state?(): CustomMcpOAuthState;
  markRelogin?(): void;
  signal?(): AbortSignal;
  assertCurrent?(): void;
  refreshKey?: McpOAuth;
}

type Grant = {
  client: NonNullable<Awaited<ReturnType<OAuthClientProvider['clientInformation']>>>;
  tokens: NonNullable<Awaited<ReturnType<OAuthClientProvider['tokens']>>>;
  metadata: NonNullable<Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>>;
  resource: string;
  expires: number;
};

function requireValid(value: unknown): asserts value {
  if (!value) throw new Error('MCP_OAUTH_INVALID');
}

function endpoint(server: URL, input: string) {
  const url = new URL(input);
  requireValid(!url.username && !url.password && !url.hash);
  if (server.hostname === '127.0.0.1') requireValid(url.origin === server.origin);
  else requireValid(url.protocol === 'https:');
  return url;
}

function isStoppedError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && (error.message === 'MCP_OAUTH_CHANGED' || error.message === 'MCP_OAUTH_STOPPED');
}

function checkActive(ports: McpOAuth, signal?: AbortSignal): void {
  ports.assertCurrent?.();
  signal?.throwIfAborted();
}

function combineSignals(first?: AbortSignal | null, second?: AbortSignal): AbortSignal | undefined {
  if (first && second) return AbortSignal.any([first, second]);
  return first ?? second;
}

function guardedFetch(server: URL, signal?: AbortSignal): FetchLike {
  return async (input, init) => {
    signal?.throwIfAborted();
    const url = endpoint(server, String(input));
    const requestSignal = combineSignals(combineSignals(init?.signal, AbortSignal.timeout(15000)), signal);
    if (server.hostname === '127.0.0.1')
      return fetch(url, { ...init, redirect: 'error', signal: requestSignal });
    const { response, release } = await fetchWithSsrFGuard({
      url: url.href, init: { ...init, signal: requestSignal }, maxRedirects: 0, requireHttps: true, timeoutMs: 15000,
    });
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      while (reader) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        requireValid(size <= 256 * 1024);
        chunks.push(value);
      }
      signal?.throwIfAborted();
      return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
    } finally {
      await release();
    }
  };
}

function save(ports: McpOAuth, grant: Grant, signal?: AbortSignal) {
  checkActive(ports, signal);
  requireValid(grant.tokens.token_type.toLowerCase() === 'bearer');
  grant.expires = grant.tokens.expires_in === undefined ? 0 : ports.now() + grant.tokens.expires_in * 1000;
  ports.write(JSON.stringify(grant));
}

function requireValidAuthorizationServerMetadata(
  server: URL,
  issuer: string,
  metadata: Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>,
): asserts metadata is Grant['metadata'] {
  requireValid(metadata && new URL(metadata.issuer).href === new URL(issuer).href);
  for (const address of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint]) {
    requireValid(address && endpoint(server, address).origin === new URL(issuer).origin);
  }
}

export async function login(server: URL, ports: McpOAuth, challenge: ReturnType<typeof extractWWWAuthenticateParams>) {
  const signal = ports.signal?.();
  checkActive(ports, signal);
  const { resourceMetadataUrl, scope } = challenge;
  requireValid(resourceMetadataUrl && resourceMetadataUrl.origin === server.origin);
  endpoint(server, resourceMetadataUrl.href);
  endpoint(server, server.href);
  const fetchFn = guardedFetch(server, signal);
  const resourceMetadata = await discoverOAuthProtectedResourceMetadata(server, { resourceMetadataUrl }, fetchFn);
  checkActive(ports, signal);
  const resource = endpoint(server, resourceMetadata.resource);
  requireValid(resource.origin === server.origin && !resource.search &&
    (resource.pathname === '/' || resource.pathname === server.pathname));
  const issuer = resourceMetadata.authorization_servers?.[0];
  requireValid(issuer && !endpoint(server, issuer).search);
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
  checkActive(ports, signal);
  requireValidAuthorizationServerMetadata(server, issuer, metadata);
  const state = randomBytes(32).toString('base64url');
  let finish!: (code: string) => void;
  let onAbort: (() => void) | undefined;
  const result = new Promise<string>((resolve, reject) => {
    finish = resolve;
    if (signal) {
      onAbort = () => reject(signal.reason ?? new Error('MCP_OAUTH_STOPPED'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  result.catch(() => {});
  let redirectUrl = '';
  const listener = createServer((req, res) => {
    const query = new URLSearchParams(req.url?.split('?').slice(1).join('?'));
    if (req.method !== 'GET' || req.headers.host !== new URL(redirectUrl).host ||
        !req.url?.startsWith('/callback?') || query.getAll('state').length !== 1 || query.get('state') !== state ||
        (query.has('iss') && (query.getAll('iss').length !== 1 || query.get('iss') !== issuer)) ||
        (!query.has('error') && (query.getAll('code').length !== 1 || !query.get('code')))) {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, { 'Cache-Control': 'no-store', Connection: 'close' }).end();
    finish(query.has('error') ? '' : query.get('code')!);
  });
  const timer = setTimeout(() => finish(''), 180_000);
  try {
    checkActive(ports, signal);
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    checkActive(ports, signal);
    const address = listener.address();
    requireValid(address && typeof address === 'object');
    redirectUrl = 'http://127.0.0.1:' + address.port + '/callback';
    let verifier = '';
    let client: Grant['client'] | undefined;
    const provider: OAuthClientProvider = {
      redirectUrl, state: () => state,
      clientMetadata: { client_name: 'Cindy', redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
      discoveryState: () => ({ authorizationServerUrl: issuer, authorizationServerMetadata: metadata, resourceMetadata }),
      clientInformation: () => client,
      saveClientInformation: value => { client = value; },
      tokens: () => undefined,
      saveTokens(tokens) {
        checkActive(ports, signal);
        requireValid(client);
        save(ports, { client, tokens, metadata, resource: resourceMetadata.resource, expires: 0 }, signal);
      },
      saveCodeVerifier: value => { verifier = value; },
      codeVerifier: () => verifier,
      redirectToAuthorization(url) {
        checkActive(ports, signal);
        requireValid(url.searchParams.get('code_challenge_method') === 'S256' && url.searchParams.get('state') === state);
        return ports.open(url);
      },
    };
    const options = { serverUrl: server, scope, fetchFn };
    requireValid(await auth(provider, options) === 'REDIRECT');
    const authorizationCode = await result;
    checkActive(ports, signal);
    requireValid(authorizationCode && verifier && client);
    requireValid(await auth(provider, { ...options, authorizationCode }) === 'AUTHORIZED');
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    listener.close();
    listener.closeAllConnections();
  }
}

function requireRelogin(ports: McpOAuth, raw: string, signal?: AbortSignal) {
  checkActive(ports, signal);
  if (ports.read() !== raw) return;
  if (ports.markRelogin) ports.markRelogin();
  else ports.write('');
}

function isTransientRefreshFailure(error: unknown): boolean {
  if (error instanceof Error && error.message.startsWith('MCP_OAUTH_')) return false;
  const code = typeof error === 'object' && error !== null && 'errorCode' in error
    ? (error as { errorCode?: unknown }).errorCode
    : undefined;
  return code === undefined || code === 'server_error' || code === 'temporarily_unavailable' || code === 'too_many_requests';
}

const renewing = new WeakMap<object, { raw: string; promise: Promise<void> }>();
function sameEndpoint(first: string, second: string): boolean {
  try {
    return new URL(first).href === new URL(second).href;
  } catch {
    return false;
  }
}

async function rediscoverMovedTokenEndpoint(server: URL, grant: Grant, signal?: AbortSignal) {
  try {
    const issuer = grant.metadata.issuer;
    const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn: guardedFetch(server, signal) });
    requireValidAuthorizationServerMetadata(server, issuer, metadata);
    return sameEndpoint(metadata.token_endpoint, grant.metadata.token_endpoint) ? undefined : metadata;
  } catch (error) {
    if (isStoppedError(error, signal)) throw error;
    return undefined;
  }
}

async function requestRefresh(server: URL, grant: Grant, metadata: Grant['metadata'], signal?: AbortSignal) {
  requireValid(grant.tokens.refresh_token);
  return refreshAuthorization(metadata.issuer, {
    metadata, clientInformation: grant.client, refreshToken: grant.tokens.refresh_token,
    resource: grant.resource, fetchFn: guardedFetch(server, signal),
  });
}

async function renew(server: URL, ports: McpOAuth, raw: string, grant: Grant, signal?: AbortSignal) {
  try {
    checkActive(ports, signal);
    let metadata = grant.metadata;
    let tokens: Grant['tokens'];
    try {
      tokens = await requestRefresh(server, grant, metadata, signal);
    } catch (error) {
      if (isStoppedError(error, signal) || !isTransientRefreshFailure(error)) throw error;
      const moved = await rediscoverMovedTokenEndpoint(server, grant, signal);
      if (!moved) throw error;
      checkActive(ports, signal);
      metadata = moved;
      tokens = await requestRefresh(server, grant, metadata, signal);
    }
    checkActive(ports, signal);
    if (ports.read() === raw) save(ports, { ...grant, metadata, tokens }, signal);
  } catch (error) {
    if (isStoppedError(error, signal)) throw error;
    if (isTransientRefreshFailure(error)) throw new Error('MCP_OAUTH_REFRESH_FAILED');
    requireRelogin(ports, raw, signal);
    throw new Error('MCP_OAUTH_REQUIRED');
  }
}

function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function refreshOnce(server: URL, ports: McpOAuth, raw: string, grant: Grant, signal?: AbortSignal): Promise<void> {
  const owner = ports.refreshKey ?? ports;
  const existing = renewing.get(owner);
  if (existing?.raw === raw) return waitFor(existing.promise, signal);
  const entry = { raw, promise: Promise.resolve() };
  const promise = renew(server, owner, raw, grant, owner.signal?.()).finally(() => {
    if (renewing.get(owner) === entry) renewing.delete(owner);
  });
  promise.catch(() => {});
  entry.promise = promise;
  renewing.set(owner, entry);
  return waitFor(promise, signal);
}

function sendAuthorized(
  input: Parameters<FetchLike>[0],
  init: RequestInit | undefined,
  grant: Grant,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const headers = new Headers(init?.headers);
  headers.set('Authorization', 'Bearer ' + grant.tokens.access_token);
  const requestSignal = combineSignals(init?.signal, signal);
  return fetch(input, { ...init, headers, redirect: 'error', ...(requestSignal ? { signal: requestSignal } : {}) });
}

export async function authorizedFetch(server: URL, ports: McpOAuth, input: Parameters<FetchLike>[0], init?: RequestInit) {
  const signal = ports.signal?.();
  checkActive(ports, signal);
  let raw = ports.read();
  if (!raw) {
    const requestSignal = combineSignals(init?.signal, signal);
    return fetch(input, requestSignal ? { ...init, signal: requestSignal } : init);
  }
  let grant: Grant = JSON.parse(raw);
  requireValid(new URL(String(input)).origin === server.origin);
  if (grant.expires && grant.expires <= ports.now()) {
    try {
      await refreshOnce(server, ports, raw, grant, signal);
    } catch (error) {
      if (isStoppedError(error, signal)) throw error;
      const latest = ports.read();
      if (!latest || latest === raw) throw error;
    }
    checkActive(ports, signal);
    raw = ports.read();
    requireValid(raw);
    grant = JSON.parse(raw);
  }
  let response = await sendAuthorized(input, init, grant, signal);
  if (response.status !== 401) return response;
  checkActive(ports, signal);
  const after401 = ports.read();
  if (after401 !== raw) {
    if (!after401) return response;
    grant = JSON.parse(after401);
    raw = after401;
    response = await sendAuthorized(input, init, grant, signal);
    if (response.status === 401) requireRelogin(ports, raw, signal);
    return response;
  }
  try {
    await refreshOnce(server, ports, raw, grant, signal);
  } catch (error) {
    if (isStoppedError(error, signal)) throw error;
    return response;
  }
  checkActive(ports, signal);
  const refreshed = ports.read();
  if (!refreshed) return response;
  raw = refreshed;
  grant = JSON.parse(raw);
  response = await sendAuthorized(input, init, grant, signal);
  if (response.status === 401) requireRelogin(ports, raw, signal);
  return response;
}
