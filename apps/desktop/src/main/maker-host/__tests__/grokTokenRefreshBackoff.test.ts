import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../provider-presentation-store.js', () => ({ retainInvalidatedProviderPresentation: vi.fn() }));

import { createGrokOAuthService } from '../grok-oauth-login.js';
import { createXaiProviderTokenReader } from '../xaiProviderToken.js';

const ID = 'xai-second';
const EXPIRED = 'expired-access';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

type Reply = (refreshToken: string | null) => Response | Promise<Response>;

const unavailable = (headers?: Record<string, string>) => new Response('busy', { status: 503, headers });
const renewed = (accessToken: string, refreshToken?: string) =>
  Response.json({ access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 });
const blob = (accessToken: string, refreshToken: string, expiresIn: number) =>
  JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, expires_at: Date.now() + expiresIn });

function world(expiresIn = -SECOND) {
  const store = new Map([[ID, blob(EXPIRED, 'refresh-1', expiresIn)]]);
  const sent: (string | null)[] = [];
  const state = { reply: (() => unavailable()) as Reply };
  const service = createGrokOAuthService({
    outboundFetch: (async (input, init) => {
      const url = String(input);
      if (url.includes('.well-known')) return new Response(null, { status: 404 });
      if (url.endsWith('/device/code')) {
        return Response.json({ device_code: 'device', user_code: 'CODE', verification_uri: 'https://x.ai/device', interval: 5 });
      }
      const body = new URLSearchParams(String(init?.body));
      if (body.get('device_code')) {
        return Response.json({ access_token: 'login-access', refresh_token: 'refresh-login', expires_in: 1 });
      }
      sent.push(body.get('refresh_token'));
      return state.reply(body.get('refresh_token'));
    }) as typeof fetch,
    openExternal: async () => { throw new Error('unexpected browser'); },
    genericOAuthSecretIo: {
      read: (id) => store.get(id) ?? null,
      readStrict: (id) => store.get(id) ?? null,
      write: (id, value) => { store.set(id, value); return true; },
      remove: (id) => { store.delete(id); return true; },
    },
    getProviderSecretStore: () => { throw new Error('unexpected built-in account'); },
  });
  const token = (userInitiated = false) =>
    service.getGrokAccessToken(ID, { trigger: userInitiated ? 'user' : 'background' });
  const request = () => service.getGrokAccessToken(ID);
  return { store, sent, state, service, token, request };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
  vi.spyOn(Math, 'random').mockReturnValue(1);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('xAI token refresh during a temporary outage', () => {
  it.each([
    { jitter: 0, requests: 20 },
    { jitter: 1, requests: 17 },
  ])('spaces requests out while callers keep asking (jitter $jitter)', async ({ jitter, requests }) => {
    vi.mocked(Math.random).mockReturnValue(jitter);
    const { sent, store, token } = world();
    let calls = 0;
    for (let elapsed = 0; elapsed < 60 * MINUTE; elapsed += 10 * SECOND) {
      await expect(token()).resolves.toBe(EXPIRED);
      calls += 1;
      await vi.advanceTimersByTimeAsync(10 * SECOND);
    }
    expect({ calls, sent: sent.length }).toEqual({ calls: 360, sent: requests });
    expect(JSON.parse(store.get(ID)!).access_token).toBe(EXPIRED);
  });

  it.each<[string, Reply]>([
    ['429', () => new Response('slow down', { status: 429 })],
    ['500', () => new Response('error', { status: 500 })],
    ['network failure', () => { throw new Error('offline'); }],
    ['timeout', () => { throw new DOMException('timed out', 'TimeoutError'); }],
    ['unreadable success', () => new Response('<html>', { status: 200 })],
    ['success without a token', () => Response.json({})],
  ])('keeps the sign-in and waits after %s', async (_name, reply) => {
    const { sent, state, store, token } = world();
    state.reply = reply;
    await expect(token()).resolves.toBe(EXPIRED);
    await expect(token()).resolves.toBe(EXPIRED);
    expect(sent).toHaveLength(1);
    expect(store.has(ID)).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await token();
    expect(sent).toHaveLength(2);
  });

  it('honours Retry-After, even when a later failure omits it', async () => {
    const { sent, state, token } = world();
    state.reply = () => unavailable({ 'retry-after': '120' });
    await token();
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    state.reply = () => unavailable();
    await token(true);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(89 * SECOND);
    await token();
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SECOND);
    await token();
    expect(sent).toHaveLength(3);
  });

  it('is usable as soon as a refresh succeeds and starts over at the next outage', async () => {
    const { sent, state, store, service, token } = world();
    for (let i = 0; i < 4; i += 1) {
      await token();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
    }
    state.reply = () => renewed('fresh-access');
    await expect(token()).resolves.toBe('fresh-access');
    await expect(token()).resolves.toBe('fresh-access');
    expect(sent).toHaveLength(5);

    expect(JSON.parse(store.get(ID)!).refresh_token).toBe('refresh-1');
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    state.reply = () => unavailable();
    await token();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    state.reply = () => renewed('later-access');
    await expect(token()).resolves.toBe('later-access');
    expect(service.peekGrokAccessToken(ID)).toBe('later-access');
  });

  it.each([
    ['failure', () => unavailable(), EXPIRED],
    ['success', () => renewed('fresh-access'), 'fresh-access'],
  ] as const)('shares one request between concurrent callers on %s', async (_name, reply, expected) => {
    const { sent, state, service, token } = world();
    state.reply = reply;
    const results = await Promise.all([token(), token(), token(true), token(true)]);
    expect(results).toEqual(Array(4).fill(expected));
    expect(sent).toHaveLength(1);
    expect(service.peekGrokAccessToken(ID)).toBe(expected);
  });

  it('does not queue behind a pending refresh once the wait has begun', async () => {
    const { sent, state, token } = world();
    await token();
    let release!: (response: Response) => void;
    state.reply = () => new Promise((resolve) => { release = resolve; });
    const pending = token(true);
    await vi.advanceTimersByTimeAsync(0);
    await expect(token()).resolves.toBe(EXPIRED);
    release(renewed('fresh-access'));
    await expect(pending).resolves.toBe('fresh-access');
    expect(sent).toHaveLength(2);
  });
});

describe('xAI model requests during a temporary outage', () => {
  const hour = async (everyMs: number, ...reads: (() => Promise<string>)[]) => {
    for (let elapsed = 0; elapsed < 60 * MINUTE; elapsed += everyMs) {
      for (const read of reads) await expect(read()).resolves.toBe(EXPIRED);
      await vi.advanceTimersByTimeAsync(everyMs);
    }
  };

  it('get a new token within 30 seconds of the service coming back, while background reads keep waiting', async () => {
    const { sent, state, token, request } = world();
    await hour(10 * SECOND, token);
    await token(true);
    const before = sent.length;
    state.reply = () => renewed('fresh-access');
    await vi.advanceTimersByTimeAsync(29 * SECOND);
    await expect(request()).resolves.toBe(EXPIRED);
    await vi.advanceTimersByTimeAsync(SECOND);
    await expect(token()).resolves.toBe(EXPIRED);
    expect(sent).toHaveLength(before);
    await expect(request()).resolves.toBe('fresh-access');
    await expect(token()).resolves.toBe('fresh-access');
    expect(sent).toHaveLength(before + 1);
  });

  it('wait at most one minute on a long Retry-After, and so does a recovery', async () => {
    const { sent, state, service, token, request } = world();
    state.reply = () => unavailable({ 'retry-after': '3600' });
    await request();
    await vi.advanceTimersByTimeAsync(59 * SECOND);
    await request();
    await expect(service.recoverGrokAuthAfterRejection(EXPIRED, ID)).resolves.toBe('unchanged');
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SECOND);
    await token();
    expect(sent).toHaveLength(1);
    state.reply = () => renewed('fresh-access');
    await expect(service.recoverGrokAuthAfterRejection(EXPIRED, ID)).resolves.toBe('refreshed');
    await expect(request()).resolves.toBe('fresh-access');
  });

  it('are spaced out, and never make background reads refresh more often', async () => {
    const alone = world();
    await hour(10 * SECOND, alone.request);
    const mixed = world();
    await hour(10 * SECOND, mixed.token, mixed.request);
    expect({ alone: alone.sent.length, mixed: mixed.sent.length }).toEqual({ alone: 122, mixed: 122 });
  });

  it.each(['background', 'request', 'recovery'] as const)('start over after the clock is set back (%s)', async (trigger) => {
    const { sent, state, service, token, request } = world(-3 * 60 * MINUTE);
    const read = trigger === 'background' ? token : trigger === 'request' ? request
      : () => service.recoverGrokAuthAfterRejection(EXPIRED, ID);
    state.reply = () => unavailable({ 'retry-after': '3600' });
    await token();
    vi.setSystemTime(Date.now() - 2 * 60 * MINUTE);
    state.reply = () => unavailable();
    await token();
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    state.reply = () => renewed('fresh-access');
    await read();
    expect(sent).toHaveLength(3);
    expect(service.peekGrokAccessToken(ID)).toBe('fresh-access');
  });
});

describe('xAI sign-in changes and explicit actions during the wait', () => {
  it('refreshes a new sign-in immediately', async () => {
    const { sent, state, service, token } = world();
    state.reply = () => unavailable({ 'retry-after': '3600' });
    await token();
    const login = service.runGrokOAuthLogin({ method: 'device' }, ID);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await expect(login).resolves.toEqual({ ok: true });
    state.reply = () => renewed('after-login', 'refresh-after-login');
    await expect(token()).resolves.toBe('after-login');
    expect(sent).toEqual(['refresh-1', 'refresh-login']);
  });

  it('lets a connection test through without lifting the background wait', async () => {
    const { sent, service, token } = world();
    const read = createXaiProviderTokenReader(service);
    await token();
    await expect(read({ userInitiated: true }, ID)).resolves.toBe(EXPIRED);
    expect(sent).toHaveLength(2);
    await expect(read(undefined, ID)).resolves.toBe(EXPIRED);
    expect(sent).toHaveLength(2);
  });

  it('lets a rejected model request recover before the local wait ends', async () => {
    const { sent, state, service, token } = world();
    for (let i = 0; i < 6; i += 1) {
      await token(true);
    }
    state.reply = () => renewed('fresh-access');
    await expect(service.recoverGrokAuthAfterRejection(EXPIRED, ID)).resolves.toBe('refreshed');
    await expect(token()).resolves.toBe('fresh-access');
    expect(sent).toHaveLength(7);
  });

  it('does not spend the recovery cooldown while the server asked to wait', async () => {
    const { sent, state, service, token } = world();
    state.reply = () => unavailable({ 'retry-after': '60' });
    await token();
    await vi.advanceTimersByTimeAsync(59 * SECOND);
    await expect(service.recoverGrokAuthAfterRejection(EXPIRED, ID)).resolves.toBe('unchanged');
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SECOND);
    state.reply = () => renewed('fresh-access');
    await expect(service.recoverGrokAuthAfterRejection(EXPIRED, ID)).resolves.toBe('refreshed');
  });

  it('ignores a late failure from before the login was reloaded', async () => {
    const { sent, state, service, store, token } = world();
    let failLate!: (response: Response) => void;
    state.reply = () => new Promise((resolve) => { failLate = resolve; });
    const late = token();
    await vi.advanceTimersByTimeAsync(0);
    service.resetGrokOAuthMemoryCache(ID);
    state.reply = () => renewed('fresh-access');
    await expect(token()).resolves.toBe('fresh-access');
    failLate(unavailable({ 'retry-after': '3600' }));
    await late;

    expect(JSON.parse(store.get(ID)!).refresh_token).toBe('refresh-1');
    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    state.reply = () => renewed('later-access');
    await expect(token()).resolves.toBe('later-access');
    expect(sent).toHaveLength(3);
  });

  it('keeps the wait of a replaced login when the old one is rejected late', async () => {
    const { sent, state, service, store, token } = world();
    let rejectLate!: (response: Response) => void;
    state.reply = () => new Promise((resolve) => { rejectLate = resolve; });
    const late = token();
    await vi.advanceTimersByTimeAsync(0);
    store.set(ID, blob('replaced-access', 'refresh-2', -SECOND));
    service.resetGrokOAuthMemoryCache(ID);
    state.reply = () => unavailable({ 'retry-after': '3600' });
    await expect(token()).resolves.toBe('replaced-access');
    rejectLate(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(late).resolves.toBe('replaced-access');
    await expect(token()).resolves.toBe('replaced-access');
    expect(sent).toEqual(['refresh-1', 'refresh-2']);
  });

  it('does not spend the recovery cooldown on a request that only joined a failed one', async () => {
    const { sent, state, service, token } = world();
    let failPending!: (response: Response) => void;
    state.reply = () => new Promise((resolve) => { failPending = resolve; });
    const pending = token();
    const recovery = service.recoverGrokAuthAfterRejection(EXPIRED, ID);
    await vi.advanceTimersByTimeAsync(0);
    failPending(unavailable({ 'retry-after': '3' }));
    await pending;
    await expect(recovery).resolves.toBe('unchanged');
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    state.reply = () => renewed('fresh-access');
    await expect(service.recoverGrokAuthAfterRejection(EXPIRED, ID)).resolves.toBe('refreshed');
  });

  it('still signs out once the server definitively rejects the login', async () => {
    const { sent, state, store, token } = world();
    await token();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    state.reply = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    await expect(token()).rejects.toThrow('xAI 未登录');
    await expect(token()).rejects.toThrow('xAI 未登录');
    expect(store.has(ID)).toBe(false);
    expect(sent).toHaveLength(2);
  });
});
