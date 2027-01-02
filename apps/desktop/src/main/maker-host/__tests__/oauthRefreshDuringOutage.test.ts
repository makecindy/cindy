import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAnthropicResponsesBridgeHost,
  type AnthropicResponsesBridgeHostPorts,
} from '../anthropicResponsesBridgeHostCore.js';
import { createCodexLoginRenewal } from '../codexLoginRenewalCore.js';
import { createGenericOAuthService } from '../generic-oauth.js';

const OUTAGE_MS = 10 * 60_000;
const START = Date.UTC(2027, 0, 1);
const unavailable = () => new Response('{}', { status: 503 });
const revoked = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
const FAILURES = [['unavailable', unavailable], ['revoked', revoked]] as const;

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

const jwt = (expiresAt: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString('base64url')}.s`;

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
  const oauth = {
    authorizeUrl: 'https://auth.acme.example/oauth2/authorize', tokenUrl: 'https://auth.acme.example/oauth2/token',
    clientId: 'client-1', scopes: 'openid offline_access',
  };
  return { send, signIn, read: () => service.readGenericOAuthAccessToken('acme', oauth).catch(() => null) };
}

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
  it.each(FAILURES.flatMap(([state, respond]) => [0, 1].map(jitter => [state, jitter, respond] as const)))(
    'spaces out renewals for ten minutes (%s, jitter %s)', async (_state, jitter, respond) => {
      vi.mocked(Math.random).mockReturnValue(jitter);
      const f = create(respond);
      await duringOutage(f.read, 10_000);
      expect(f.send).toHaveBeenCalledTimes(22);
    });

  it.each(FAILURES)('sends one renewal for requests that arrive together (%s)', async (_state, respond) => {
    const f = create(respond);
    await duringOutage(f.read, 30_000, 8);
    expect(f.send).toHaveBeenCalledTimes(20);
  });

  it.each(FAILURES)('recovers within 30 seconds of the service coming back, without the user (%s)', async (_state, respond) => {
    let answer: () => Response = respond;
    const f = create(() => answer());
    await duringOutage(f.read, 10_000);
    const sent = f.send.mock.calls.length;
    answer = () => Response.json({ access_token: jwt(START + 7200_000), refresh_token: 'rt-2', expires_in: 7200 });
    vi.setSystemTime(START + OUTAGE_MS + 30_000);
    expect(await f.read()).toBe(jwt(START + 7200_000));
    await f.read();
    expect(f.send).toHaveBeenCalledTimes(sent + 1);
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

  it.each(FAILURES)('tries again five seconds after the first failure (%s)', async (_state, respond) => {
    const f = create(vi.fn<() => Response>().mockImplementationOnce(respond).mockImplementation(() => Response.json({
      access_token: jwt(START + 3600_000), refresh_token: 'rt-2', expires_in: 3600,
    })));
    await f.read();
    vi.setSystemTime(START + 4_999);
    await f.read();
    expect(f.send).toHaveBeenCalledTimes(1);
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

describe('ChatGPT renewals the Host gives up before sending', () => {
  it('does not wait after a renewal that was never sent', async () => {
    const f = codexLogin(unavailable);
    const beforeSend = vi.fn<() => void>().mockImplementationOnce(() => { throw new Error('taken over'); });
    const renewal = createCodexLoginRenewal({ outboundFetch: f.send, beforeSend, log: { info: () => {}, warn: () => {} } });
    await renewal.renewRejected(f.authPath, jwt(START - 60_000));
    expect(f.send).not.toHaveBeenCalled();
    await renewal.renewRejected(f.authPath, jwt(START - 60_000));
    expect(f.send).toHaveBeenCalledTimes(1);
  });
});
