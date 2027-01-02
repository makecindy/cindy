import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({ userData: '', owner: 'local-v1', bound: true, encryption: true, fetch: vi.fn() }));
const retained = vi.hoisted(() => vi.fn());
const warned = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn() },
  app: { getPath: () => world.userData, getAppPath: () => world.userData, isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => world.encryption,
    encryptString: (value: string) => Buffer.from(`enc:${value}`),
    decryptString: (value: Buffer) => {
      const text = value.toString();
      if (!text.startsWith('enc:')) throw new Error('Error while decrypting');
      return text.slice(4);
    },
  },
}));
vi.mock('../../appSessionState.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  getActiveAppSession: () => ({ mode: 'local', dataOwnerId: world.owner, generation: 0 }),
  activeOwnerScopeKey: () => `local:${world.owner}:0`,
}));
vi.mock('../provider-presentation-store.js', () => ({ retainInvalidatedProviderPresentation: retained }));
vi.mock('../nativeProviderAuthBinding.js', () => ({
  isNativeProviderAuthBound: () => world.bound,
  bindNativeProviderAuth: () => { world.bound = true; },
  unbindNativeProviderAuth: () => { world.bound = false; },
}));
vi.mock('../outbound-fetch.desktop.js', () => ({ outboundFetch: (...args: unknown[]) => world.fetch(...args) }));
const logger = vi.hoisted(() => {
  const value = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: warned, error: vi.fn(), fatal: vi.fn(), child: () => value };
  return value;
});
vi.mock('../logger-adapter.js', () => ({ desktopMakerLogger: logger, createMakerLogger: () => logger }));
vi.mock('../../logger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../logger.js')>(),
  createLogger: () => logger,
}));

import { providerOAuthStorageKey, providerSecretStorageKey } from '../../../shared/providerSecrets.js';
import { resolveOwnerScopedSecretStorageKey } from '../../secrets/providerSecretOwnerKey.js';
import {
  getGrokAccessToken,
  getGrokOAuthCredentialGeneration,
  hasGrokOAuthLogin,
  isGrokOAuthLoginInProgress,
  logoutGrok,
  peekGrokAccessToken,
  recoverGrokAuthAfterRejection,
  resetGrokOAuthMemoryCache,
  runGrokOAuthLogin,
  setGrokAuthInvalidatedHandler,
  setGrokLoginReplacedHandler,
} from '../grok-oauth-login.desktop.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-stored-login-'));
const signedOut = vi.fn();
const replaced = vi.fn();
let round = 0;

const HOUR = 3600_000;
const login = (name: string, expiresIn = HOUR) => ({
  access_token: `${name}-access`, refresh_token: `${name}-refresh`, expires_at: Date.now() + expiresIn,
});

function file(id: string): string {
  const key = id === 'xai' ? providerSecretStorageKey('xai') : providerOAuthStorageKey(id);
  return path.join(world.userData, 'safe-storage', `${resolveOwnerScopedSecretStorageKey(key)}.enc`);
}
const put = (id: string, value: unknown) =>
  fs.writeFileSync(file(id), Buffer.from(`enc:${JSON.stringify(value)}`).toString('base64'));
const stored = (id: string) => fs.existsSync(file(id))
  ? JSON.parse(Buffer.from(fs.readFileSync(file(id), 'utf8'), 'base64').toString().slice(4)) as { access_token: string }
  : null;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const rejectAfter = (change: () => void) => world.fetch.mockImplementationOnce(async () => {
  change();
  return reply(400, { error: 'invalid_grant' });
});

beforeEach(() => {
  world.userData = path.join(root, String(round += 1));
  fs.mkdirSync(path.join(world.userData, 'safe-storage'), { recursive: true });
  world.owner = 'local-v1';
  world.bound = true;
  world.encryption = true;
  world.fetch.mockReset().mockRejectedValue(new Error('unexpected request'));
  retained.mockClear();
  warned.mockClear();
  signedOut.mockClear();
  replaced.mockReset();
  resetGrokOAuthMemoryCache();
  setGrokAuthInvalidatedHandler(signedOut);
  setGrokLoginReplacedHandler(replaced);
});
afterEach(() => {
  setGrokAuthInvalidatedHandler(() => {});
  setGrokLoginReplacedHandler(() => {});
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe.each(['xai', 'xai-second'])('%s: the stored login is read again before it is removed', id => {
  const load = (value: ReturnType<typeof login>) => {
    put(id, value);
    expect(peekGrokAccessToken(id)).toBe(value.access_token);
  };
  const untouched = () => {
    expect(signedOut).not.toHaveBeenCalled();
    expect(retained).not.toHaveBeenCalled();
    expect(world.bound).toBe(true);
  };

  it('uses a login another process saved before the renewal was rejected', async () => {
    load(login('old', -1_000));
    put(id, login('new'));
    rejectAfter(() => {});
    const generation = getGrokOAuthCredentialGeneration(id);
    replaced.mockImplementation(() => { throw new Error('listener failed'); });

    await expect(getGrokAccessToken(id)).resolves.toBe('new-access');

    expect(replaced.mock.calls).toEqual([[id]]);
    expect(stored(id)?.access_token).toBe('new-access');
    expect(getGrokOAuthCredentialGeneration(id)).not.toBe(generation);
    expect(hasGrokOAuthLogin(id)).toBe(true);
    untouched();
    await expect(getGrokAccessToken(id)).resolves.toBe('new-access');
    expect(world.fetch).toHaveBeenCalledTimes(1);
  });

  it('uses a login saved while the rejected renewal was in flight, for every waiting caller', async () => {
    load(login('old', -1_000));
    rejectAfter(() => put(id, login('new')));

    await expect(Promise.all([1, 2, 3].map(() => getGrokAccessToken(id)))).resolves.toEqual(Array(3).fill('new-access'));

    expect(world.fetch).toHaveBeenCalledTimes(1);
    expect(stored(id)?.access_token).toBe('new-access');
    untouched();
  });

  it('keeps a replaced login after the server rejects the access token', async () => {
    load(login('old'));
    rejectAfter(() => put(id, login('new')));

    await expect(recoverGrokAuthAfterRejection('old-access', id)).resolves.toBe('superseded');

    expect(peekGrokAccessToken(id)).toBe('new-access');
    untouched();
  });

  it('keeps a replaced login when the loaded one has no refresh token', async () => {
    load({ ...login('old'), refresh_token: undefined as unknown as string });
    put(id, login('new'));

    await expect(recoverGrokAuthAfterRejection('old-access', id)).resolves.toBe('superseded');

    expect(peekGrokAccessToken(id)).toBe('new-access');
    expect(world.fetch).not.toHaveBeenCalled();
    untouched();
  });

  it('does not cancel a sign-in that is in progress', async () => {
    load(login('old', -1_000));
    put(id, login('new'));
    const cancel = new AbortController();
    let started = () => {};
    const waiting = new Promise<void>(resolve => { started = resolve; });
    world.fetch.mockImplementationOnce((_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      started();
    }));
    const signIn = runGrokOAuthLogin({ method: 'device', cancellationSignal: cancel.signal }, id);
    await waiting;
    rejectAfter(() => {});

    await expect(getGrokAccessToken(id)).resolves.toBe('new-access');

    expect(isGrokOAuthLoginInProgress()).toBe(true);
    cancel.abort();
    await expect(signIn).resolves.toMatchObject({ ok: false });
  });

  it('still signs out when the stored login is the rejected one', async () => {
    load(login('old', -1_000));
    rejectAfter(() => {});

    await expect(getGrokAccessToken(id)).rejects.toThrow('xAI 未登录');

    expect(stored(id)).toBeNull();
    expect(signedOut).toHaveBeenCalledExactlyOnceWith(id);
    expect(world.bound).toBe(id !== 'xai');
  });

  it('still signs out when the stored login is already gone', async () => {
    load(login('old', -1_000));
    rejectAfter(() => fs.rmSync(file(id)));

    await expect(getGrokAccessToken(id)).rejects.toThrow('xAI 未登录');

    expect(signedOut).toHaveBeenCalledExactlyOnceWith(id);
    expect(hasGrokOAuthLogin(id)).toBe(false);
  });

  it.each([
    ['cannot be decrypted', () => fs.writeFileSync(file(id), 'AAAA')],
    ['decrypts to nothing', () => fs.writeFileSync(file(id), Buffer.from('enc:').toString('base64'))],
    ['is cut short', () => fs.writeFileSync(file(id), Buffer.from('enc:{"access_to').toString('base64'))],
    ['cannot be read', () => { fs.rmSync(file(id)); fs.mkdirSync(file(id)); }],
    ['is locked by the system', () => { world.encryption = false; }],
  ])('removes nothing while the stored login %s, then settles without another request', async (_label, damage) => {
    load(login('old', -1_000));
    rejectAfter(damage);

    await expect(getGrokAccessToken(id)).resolves.toBe('old-access');
    expect(fs.existsSync(file(id))).toBe(true);
    untouched();
    expect(warned.mock.calls.filter(([message]) => message === 'xai 落盘凭证读不出,暂不清空')).toHaveLength(1);
    expect(JSON.stringify(warned.mock.calls)).not.toMatch(/old-(access|refresh)/);

    world.encryption = true;
    fs.rmSync(file(id), { recursive: true });
    put(id, login('new'));
    await expect(getGrokAccessToken(id)).resolves.toBe('new-access');
    expect(world.fetch).toHaveBeenCalledTimes(1);
    untouched();
  });

  it('signs out once a login that could not be read turns out to be the rejected one', async () => {
    const old = login('old', -1_000);
    load(old);
    rejectAfter(() => fs.writeFileSync(file(id), 'AAAA'));
    await expect(getGrokAccessToken(id)).resolves.toBe('old-access');
    put(id, old);

    await expect(getGrokAccessToken(id)).rejects.toThrow('xAI 未登录');

    expect(stored(id)).toBeNull();
    expect(signedOut).toHaveBeenCalledExactlyOnceWith(id);
    expect(world.fetch).toHaveBeenCalledTimes(1);
  });

  it('renews a replaced login that has expired as well', async () => {
    load(login('old', -1_000));
    put(id, login('new', -1_000));
    rejectAfter(() => {});
    await getGrokAccessToken(id);
    world.fetch.mockResolvedValueOnce(reply(200, { access_token: 'renewed-access', refresh_token: 'renewed-refresh', expires_in: 3600 }));

    await expect(getGrokAccessToken(id)).resolves.toBe('renewed-access');

    expect(new URLSearchParams(world.fetch.mock.calls[1]?.[1].body).get('refresh_token')).toBe('new-refresh');
    expect(stored(id)?.access_token).toBe('renewed-access');
    untouched();
  });

  it('does not read or change the login of an owner switched to during the renewal', async () => {
    load(login('old', -1_000));
    rejectAfter(() => { world.owner = 'other-owner'; put(id, login('other')); });

    await expect(getGrokAccessToken(id)).rejects.toThrow();

    expect(stored(id)?.access_token).toBe('other-access');
    world.owner = 'local-v1';
    expect(stored(id)?.access_token).toBe('old-access');
    expect(peekGrokAccessToken(id)).toBe('old-access');
    untouched();
  });

  it('a sign-out the user asked for removes whatever is stored', () => {
    load(login('old'));
    put(id, login('new'));

    logoutGrok(id);

    expect(stored(id)).toBeNull();
    expect(peekGrokAccessToken(id)).toBeNull();
  });

  it('a sign-out during the renewal is not undone by a login found on disk', async () => {
    load(login('old', -1_000));
    rejectAfter(() => { logoutGrok(id); world.bound = true; put(id, login('new')); });

    await expect(getGrokAccessToken(id)).rejects.toThrow('xAI 未登录');

    expect(peekGrokAccessToken(id)).toBeNull();
    expect(signedOut).not.toHaveBeenCalled();
  });

  it('renewal itself is unchanged and writes the renewed login', async () => {
    load(login('old', -1_000));
    world.fetch.mockResolvedValueOnce(reply(200, { access_token: 'renewed-access', refresh_token: 'renewed-refresh', expires_in: 3600 }));

    await expect(getGrokAccessToken(id)).resolves.toBe('renewed-access');

    expect(stored(id)?.access_token).toBe('renewed-access');
  });
});

it('one account being replaced leaves the other alone', async () => {
  put('xai', login('first'));
  put('xai-second', login('old', -1_000));
  expect([peekGrokAccessToken(), peekGrokAccessToken('xai-second')]).toEqual(['first-access', 'old-access']);
  put('xai-second', login('new'));
  rejectAfter(() => {});

  await expect(getGrokAccessToken('xai-second')).resolves.toBe('new-access');

  expect(peekGrokAccessToken()).toBe('first-access');
  expect(stored('xai')?.access_token).toBe('first-access');
});
