import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fetchWithSsrFGuard } from '@cindy/browser-control-runtime/ssrf-runtime';
import {
  auth, discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata,
  extractWWWAuthenticateParams, refreshAuthorization, type OAuthClientProvider,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

export interface McpOAuth {
  login: typeof login;
  fetch: typeof authorizedFetch;
  read(): string;
  write(value: string): void;
  open(url: URL): Promise<void>;
  now(): number;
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

function guardedFetch(server: URL): FetchLike {
  return async (input, init) => {
    const url = endpoint(server, String(input));
    if (server.hostname === '127.0.0.1')
      return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
    const { response, release } = await fetchWithSsrFGuard({
      url: url.href, init, maxRedirects: 0, requireHttps: true, timeoutMs: 15000,
    });
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        requireValid(size <= 256 * 1024);
        chunks.push(value);
      }
      return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
    } finally {
      await release();
    }
  };
}

function save(ports: McpOAuth, grant: Grant) {
  requireValid(grant.tokens.token_type.toLowerCase() === 'bearer');
  grant.expires = grant.tokens.expires_in === undefined ? 0 : ports.now() + grant.tokens.expires_in * 1000;
  ports.write(JSON.stringify(grant));
}

export async function login(server: URL, ports: McpOAuth, challenge: ReturnType<typeof extractWWWAuthenticateParams>) {
  const { resourceMetadataUrl, scope } = challenge;
  requireValid(resourceMetadataUrl && resourceMetadataUrl.origin === server.origin);
  endpoint(server, resourceMetadataUrl.href);
  endpoint(server, server.href);
  const fetchFn = guardedFetch(server);
  const resourceMetadata = await discoverOAuthProtectedResourceMetadata(server, { resourceMetadataUrl }, fetchFn);
  const resource = endpoint(server, resourceMetadata.resource);
  requireValid(resource.origin === server.origin && !resource.search &&
    (resource.pathname === '/' || resource.pathname === server.pathname));
  const issuer = resourceMetadata.authorization_servers?.[0];
  requireValid(issuer && !endpoint(server, issuer).search);
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
  requireValid(metadata && new URL(metadata.issuer).href === new URL(issuer).href);
  for (const address of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint]) {
    requireValid(address && endpoint(server, address).origin === new URL(issuer).origin);
  }
  const state = randomBytes(32).toString('base64url');
  let finish!: (code: string) => void;
  const result = new Promise<string>(resolve => { finish = resolve; });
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
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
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
        requireValid(client);
        save(ports, { client, tokens, metadata, resource: resourceMetadata.resource, expires: 0 });
      },
      saveCodeVerifier: value => { verifier = value; },
      codeVerifier: () => verifier,
      redirectToAuthorization(url) {
        requireValid(url.searchParams.get('code_challenge_method') === 'S256' && url.searchParams.get('state') === state);
        return ports.open(url);
      },
    };
    const options = { serverUrl: server, scope, fetchFn };
    requireValid(await auth(provider, options) === 'REDIRECT');
    const authorizationCode = await result;
    requireValid(authorizationCode && verifier && client);
    requireValid(await auth(provider, { ...options, authorizationCode }) === 'AUTHORIZED');
  } finally {
    clearTimeout(timer);
    listener.close();
    listener.closeAllConnections();
  }
}

const renewing = new WeakMap<McpOAuth, Promise<void>>();
function isTransientRefreshFailure(error: unknown): boolean {
  if (error instanceof Error && error.message.startsWith('MCP_OAUTH_')) return false;
  const code = typeof error === 'object' && error !== null && 'errorCode' in error
    ? (error as { errorCode?: unknown }).errorCode
    : undefined;
  return code === undefined || code === 'server_error' || code === 'temporarily_unavailable';
}
async function renew(server: URL, ports: McpOAuth, raw: string, grant: Grant) {
  try {
    requireValid(grant.tokens.refresh_token);
    const tokens = await refreshAuthorization(grant.metadata.issuer, {
      metadata: grant.metadata, clientInformation: grant.client, refreshToken: grant.tokens.refresh_token,
      resource: grant.resource, fetchFn: guardedFetch(server),
    });
    if (ports.read() === raw) save(ports, { ...grant, tokens });
  } catch (error) {
    if (isTransientRefreshFailure(error)) throw new Error('MCP_OAUTH_REFRESH_FAILED');
    if (ports.read() === raw) ports.write('');
    throw new Error('MCP_OAUTH_REQUIRED');
  }
}

export async function authorizedFetch(server: URL, ports: McpOAuth, input: Parameters<FetchLike>[0], init?: RequestInit) {
  let raw = ports.read();
  if (!raw) return fetch(input, init);
  let grant: Grant = JSON.parse(raw);
  requireValid(new URL(String(input)).origin === server.origin);
  if (grant.expires && grant.expires <= ports.now()) {
    let pending = renewing.get(ports);
    if (!pending) {
      pending = renew(server, ports, raw, grant).finally(() => renewing.delete(ports));
      renewing.set(ports, pending);
    }
    await pending;
    raw = ports.read();
    requireValid(raw);
    grant = JSON.parse(raw);
  }
  const headers = new Headers(init?.headers);
  headers.set('Authorization', 'Bearer ' + grant.tokens.access_token);
  const response = await fetch(input, { ...init, headers, redirect: 'error' });
  if (response.status === 401 && ports.read() === raw) ports.write('');
  return response;
}
