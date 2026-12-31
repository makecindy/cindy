import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OAuthProviderDescriptor } from '@cindy/model-providers';
import {
  createAnthropicResponsesBridgeHost,
  type AnthropicResponsesBridgeHostPorts,
} from '../anthropicResponsesBridgeHostCore.js';
import { createCodexLoginRenewal } from '../codexLoginRenewalCore.js';
import { createGenericOAuthService } from '../generic-oauth.js';
import { noteUserTokenRequest } from '../tokenRefreshBackoff.js';

const OUTAGE_MS = 10 * 60_000;
const START = Date.UTC(2027, 0, 1);
const OAUTH: OAuthProviderDescriptor = {
  authorizeUrl: 'https://auth.acme.example/oauth2/authorize',
  tokenUrl: 'https://auth.acme.example/oauth2/token',
  clientId: 'client-1',
  scopes: 'openid offline_access',
};

const unavailable = () => new Response('{}', { status: 503 });
const revoked = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
const pending = () => {
  let settle!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { settle = resolve; });
  return { response, settle };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  vi.spyOn(Math, 'random').mockReturnValue(1);
});

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function genericLogin(respond: () => Response | Promise<Response>) {
  const stored = new Map<string, string>();
  const send = vi.fn(async () => respond());
  const service = createGenericOAuthService({ fetchImpl: send as unknown as typeof fetch });
  service.configureGenericOAuth({
    storage: {
      read: id => stored.get(id) ?? null,
      readStrict: id => stored.get(id) ?? null,
      write: (id, value) => { stored.set(id, value); return true; },
      remove: id => stored.delete(id) || true,
    },
  });
  const signIn = (refreshToken: string) => {
    stored.set('acme', JSON.stringify({ access_token: 'expired', refresh_token: refreshToken, expires_at: Date.now() - 1 }));
    service.resetGenericOAuthMemoryCache('acme');
  };
  signIn('rt-1');
  return { send, service, signIn, read: () => service.readGenericOAuthAccessToken('acme', OAUTH).catch(() => null) };
}

const jwt = (expiresAt: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString('base64url')}.s`;

function codexLogin(respond: () => Response | Promise<Response>) {
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-outage-')));
  roots.push(profile);
  const home = path.join(profile, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  const authPath = path.join(home, 'auth.json');
  const signIn = (refreshToken: string) => fs.writeFileSync(authPath, JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: jwt(START - 60_000), refresh_token: refreshToken, account_id: 'workspace-a' },
  }), { mode: 0o600 });
  signIn('rt-1');
  const send = vi.fn(async () => respond());
  const bridge = createAnthropicResponsesBridgeHost({
    subscriptionRequestAllowsFast: () => false,
    isXaiSubscriptionProviderId: () => false,
    app: { getPath: () => profile },
    outboundFetch: send,
    getGrokAccessToken: async () => null,
    peekGrokAccessToken: () => null,
    invalidateXaiBridgeAuth: async () => false,
    chatgptAccountIdFromTokens: (tokens?: { account_id?: string }) => tokens?.account_id ?? null,
    desktopCodexAuthAdapter: { getAccessToken: async () => 'desktop-access', invalidate: async () => {}, captureOAuthDispatchProof: () => null },
    codexAccountHome: () => home,
    codexAccountState: () => ({ authenticated: true }),
    invalidateCodexAccount: async () => {},
    isOpenAiSubscriptionProviderId: (id?: string) => id === 'openai',
    recordXaiRateLimitSnapshot: () => {},
  } as unknown as AnthropicResponsesBridgeHostPorts);
  return { authPath, send, signIn, read: () => bridge.getChatgptBridgeAuth('openai').then(auth => auth.accessToken) };
}

async function duringOutage(read: () => Promise<unknown>, everyMs: number, parallel = 1): Promise<void> {
  for (let elapsed = 0; elapsed < OUTAGE_MS; elapsed += everyMs) {
    vi.setSystemTime(START + elapsed);
    await Promise.all(Array.from({ length: parallel }, read));
  }
}

describe.each([
  ['generic provider sign-in', genericLogin],
  ['ChatGPT sign-in', codexLogin],
] as const)('%s while the sign-in service is down', (_name, create) => {
  it.each([0, 1])('spaces out renewals for ten minutes (jitter %s)', async jitter => {
    vi.mocked(Math.random).mockReturnValue(jitter);
    const f = create(unavailable);
    await duringOutage(f.read, 10_000);
    expect(f.send.mock.calls.length).toBeLessThanOrEqual(22);
  });

  it('sends one renewal for requests that arrive together', async () => {
    const f = create(unavailable);
    await duringOutage(f.read, 30_000, 8);
    expect(f.send.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it('stops renewing a sign-in the service has revoked', async () => {
    const f = create(revoked);
    await duringOutage(f.read, 10_000);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unavailable', unavailable],
    ['revoked', revoked],
  ] as const)('sends at once after a user action, then waits again (%s)', async (_state, respond) => {
    const f = create(respond);
    await f.read();
    await f.read();
    expect(f.send).toHaveBeenCalledTimes(1);
    noteUserTokenRequest();
    await Promise.all([f.read(), f.read(), f.read()]);
    await f.read();
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('sends again when the user retries while an earlier renewal is still failing', async () => {
    const first = pending();
    const f = create(vi.fn<() => Response | Promise<Response>>().mockReturnValueOnce(first.response).mockImplementation(unavailable));
    const before = f.read();
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1));
    noteUserTokenRequest();
    const after = [f.read(), f.read()];
    first.settle(unavailable());
    await Promise.all([before, ...after]);
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('waits as long as the service asks, up to a minute', async () => {
    const f = create(() => new Response('{}', { status: 429, headers: { 'retry-after': '600' } }));
    await f.read();
    vi.setSystemTime(START + 59_000);
    await f.read();
    expect(f.send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(START + 60_000);
    await f.read();
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('recovers by itself once the service is back', async () => {
    const f = create(vi.fn<() => Response>().mockImplementationOnce(unavailable).mockImplementation(() => Response.json({
      access_token: jwt(START + 3600_000), refresh_token: 'rt-2', expires_in: 3600,
    })));
    await f.read();
    vi.setSystemTime(START + 5_000);
    expect(await f.read()).toBe(jwt(START + 3600_000));
    await f.read();
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('renews a replacement sign-in at once', async () => {
    const f = create(revoked);
    await f.read();
    f.signIn('rt-2');
    await f.read();
    expect(f.send).toHaveBeenCalledTimes(2);
  });
});

describe('ChatGPT sign-in codes that end a login', () => {
  it.each([
    { error: 'refresh_token_expired' },
    { error: { code: 'refresh_token_reused' } },
    { error: { code: 'refresh_token_invalidated' } },
  ])('stops renewing after %o', async body => {
    const f = codexLogin(() => Response.json(body, { status: 401 }));
    await duringOutage(f.read, 60_000);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('does not wait after a renewal that was never sent', async () => {
    const f = codexLogin(unavailable);
    const beforeSend = vi.fn<() => void>().mockImplementationOnce(() => { throw new Error('taken over'); });
    const renewal = createCodexLoginRenewal({ outboundFetch: f.send, beforeSend, log: { info: () => {}, warn: () => {} } });
    await renewal.renewRejected(f.authPath, jwt(START - 60_000));
    expect(f.send).not.toHaveBeenCalled();
    await renewal.renewRejected(f.authPath, jwt(START - 60_000));
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('keeps trying after an unknown refusal', async () => {
    const f = codexLogin(() => Response.json({ error: 'unknown' }, { status: 401 }));
    await duringOutage(f.read, 60_000);
    expect(f.send).toHaveBeenCalledTimes(10);
  });
});
