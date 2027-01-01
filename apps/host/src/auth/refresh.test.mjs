import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  accountVaultKey,
  AuthApiError,
  CindyAuthClient,
  parseAuthSessionRecord,
  serializeAuthSessionRecord,
} from '@cindy/auth-client';

import {
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
  LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
} from '../../../desktop/src/main/authCredentialKeys.ts';
import { serializeHostSession, readSessionDeviceId } from './device-identity.mjs';
import { hostAccountVaultLock, HostRefreshDeferredError, HostSessionMissingError, refreshHostSession } from './refresh.mjs';

const ACCESS = ['access', 'Token'].join('');
const REFRESH = ['refresh', 'Token'].join('');
const tokenPair = (access, rotated) => ({ [ACCESS]: access, [REFRESH]: rotated });

function memoryStore(initial) {
  const records = new Map(initial);
  return {
    records,
    read: (key) => records.get(key) ?? null,
    write: (key, value) => records.set(key, value),
  };
}

const noLock = task => task();

test('persists a rotated refresh token and never returns it', async () => {
  const store = memoryStore([[AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'old-token')]]);
  const result = await refreshHostSession({
    store, withVaultLock: noLock, buildRegion: 'global',
    refresh: async () => tokenPair('access-value', 'rotated-value'),
  });
  assert.equal(result.realm, 'global');
  assert.equal(result.rotated, true);
  assert.equal(result.sessionToken, 'access-value');
  const saved = JSON.parse(store.records.get(AUTH_SESSION_KEY));
  assert.equal(saved.refreshToken, 'rotated-value');
  assert.equal(JSON.stringify(result).includes('rotated-value'), false);
});

test('keeps the stored record when the server does not rotate', async () => {
  const original = serializeAuthSessionRecord('cn', 'same-token');
  const store = memoryStore([[AUTH_SESSION_KEY, original]]);
  const result = await refreshHostSession({
    store, withVaultLock: noLock, buildRegion: 'cn',
    refresh: async () => tokenPair('same-access', 'same-token'),
  });
  assert.equal(result.rotated, false);
  assert.equal(store.records.get(AUTH_SESSION_KEY), original);
});

test('fails loudly without a stored session or without an access token', async () => {
  await assert.rejects(() => refreshHostSession({ store: memoryStore([]), withVaultLock: noLock, buildRegion: 'global',
    refresh: async () => tokenPair('x', undefined) }), HostSessionMissingError);
  const store = memoryStore([[AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'old')]]);
  await assert.rejects(() => refreshHostSession({ store, withVaultLock: noLock, buildRegion: 'global',
    refresh: async () => tokenPair('', undefined) }), /no access token/);
});

const MEMBERSHIP = { id: 'member-a', passportId: 'passport-a', kind: 'personal', role: 'owner', displayName: 'Fixture',
  email: null, orgId: null, orgName: null };
const KEY_A = accountVaultKey('global', 'member-a');
const noWait = async () => {};

function authServer(first = 'r0') {
  let current = first;
  let next = 0;
  const requests = [];
  return {
    requests,
    current: () => current,
    rotateElsewhere() { current = `elsewhere-${++next}`; return current; },
    async refresh(token) {
      requests.push(token);
      if (token !== current) throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'rotated');
      current = `r${++next}`;
      return { [ACCESS]: `access-${next}`, [REFRESH]: current, membership: MEMBERSHIP };
    },
  };
}

function vaultWith(token, extra = {}) {
  return JSON.stringify({ version: 1, activeAccountKey: KEY_A, passports: {}, ...extra,
    resources: { [KEY_A]: { realm: 'global', refreshToken: token, metadata: { membershipId: 'member-a', passportId: 'passport-a',
      displayName: 'Fixture', email: null, avatarUrl: null, kind: 'personal', role: 'owner', orgId: null, orgName: null, orgLogoUrl: null },
    lastUsedAt: 1 } } });
}

function profileStore(token = 'r0', { legacy = true, deviceId } = {}) {
  return memoryStore([
    [AUTH_SESSION_KEY, deviceId ? serializeHostSession('global', token, deviceId) : serializeAuthSessionRecord('global', token)],
    [AUTH_ACCOUNT_VAULT_KEY, vaultWith(token)],
    ...(legacy ? [[LEGACY_RESOURCE_REFRESH_TOKEN_KEY, token]] : []),
  ]);
}

const stored = store => ({
  session: parseAuthSessionRecord(store.records.get(AUTH_SESSION_KEY))?.refreshToken,
  vault: JSON.parse(store.records.get(AUTH_ACCOUNT_VAULT_KEY) ?? 'null')?.resources?.[KEY_A]?.refreshToken,
  legacy: store.records.get(LEGACY_RESOURCE_REFRESH_TOKEN_KEY),
});

function tempLock(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-refresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return hostAccountVaultLock(dir);
}

test('two processes sharing one profile renew in turn, also at the same moment, and neither signs out', async (t) => {
  const server = authServer();
  const store = profileStore();
  const withVaultLock = tempLock(t);
  let releaseSecond;
  const firstDone = new Promise(resolve => { releaseSecond = resolve; });
  const renew = (refresh = token => server.refresh(token)) =>
    refreshHostSession({ store, refresh, withVaultLock, buildRegion: 'global', sleep: noWait });
  const second = renew(async token => { await firstDone; return server.refresh(token); });
  const first = await renew();
  releaseSecond();
  const late = await second;
  assert.equal(first.sessionToken, 'access-1');
  assert.equal(late.sessionToken, 'access-2');
  assert.equal(late.replacementRetries, 1, 'the late one renews with the token the first one wrote');
  for (let i = 0; i < 4; i++) await renew();
  assert.equal(server.current(), 'r6');
  assert.deepEqual(stored(store), { session: 'r6', vault: 'r6', legacy: 'r6' });
});

test('a rejected token is renewed with the newer one another process already stored, in any of the three sources', async () => {
  for (const source of ['session', 'vault', 'legacy']) {
    const server = authServer();
    const store = profileStore();
    const refresh = async (token) => {
      if (token === 'r0') {
        const newer = server.rotateElsewhere();
        if (source === 'session') store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', newer));
        if (source === 'vault') store.write(AUTH_ACCOUNT_VAULT_KEY, vaultWith(newer));
        if (source === 'legacy') store.write(LEGACY_RESOURCE_REFRESH_TOKEN_KEY, newer);
      }
      return server.refresh(token);
    };
    const result = await refreshHostSession({ store, refresh, withVaultLock: noLock, buildRegion: 'global', sleep: noWait });
    assert.equal(result.replacementRetries, 1, source);
    assert.deepEqual(server.requests, ['r0', 'elsewhere-1'], source);
    assert.equal(stored(store).session, server.current(), source);
  }
});

test('only a rejection of the token still stored is definitive; it signs out without deleting anything', async () => {
  const server = authServer('valid-elsewhere');
  const store = profileStore('rejected');
  const before = new Map(store.records);
  await assert.rejects(refreshHostSession({ store, refresh: token => server.refresh(token), withVaultLock: noLock,
    buildRegion: 'global', sleep: noWait }), error => error instanceof AuthApiError && error.code === 'INVALID_REFRESH_TOKEN');
  assert.deepEqual(store.records, before);
});

test('DEVICE_MISMATCH signs out this process only and keeps the stored credentials', async () => {
  const store = profileStore('bound-elsewhere');
  const before = new Map(store.records);
  const requests = [];
  await assert.rejects(refreshHostSession({ store, withVaultLock: noLock, buildRegion: 'global', sleep: noWait,
    refresh: async (token) => { requests.push(token); throw new AuthApiError('DEVICE_MISMATCH', 401, 'device'); } }),
  error => error.code === 'DEVICE_MISMATCH');
  assert.deepEqual(requests, ['bound-elsewhere']);
  assert.deepEqual(store.records, before);
});

test('a definitive failure of a token the store no longer holds is dropped, not a sign-out', async () => {
  const store = profileStore('rejected', { legacy: false });
  let rechecksDone = false;
  let sessionReads = 0;
  const read = store.read;
  store.read = (key) => {
    if (key === AUTH_SESSION_KEY && rechecksDone && ++sessionReads === 2) store.write(key, serializeAuthSessionRecord('global', 'newer'));
    return read(key);
  };
  await assert.rejects(refreshHostSession({ store, withVaultLock: noLock, buildRegion: 'global',
    sleep: async (ms) => { if (ms === 1000) rechecksDone = true; },
    refresh: async () => { throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'rotated'); } }), HostRefreshDeferredError);
  assert.equal(stored(store).session, 'newer');
});

test('the renewal writes the vault, its v1 record with its Host device and the existing legacy token; nothing more', async () => {
  const server = authServer();
  const store = profileStore('r0', { deviceId: 'host-device' });
  await refreshHostSession({ store, refresh: token => server.refresh(token), withVaultLock: noLock, buildRegion: 'global' });
  assert.deepEqual(stored(store), { session: 'r1', vault: 'r1', legacy: 'r1' });
  assert.equal(readSessionDeviceId(store.records.get(AUTH_SESSION_KEY)), 'host-device');
  assert.equal(JSON.parse(store.records.get(AUTH_ACCOUNT_VAULT_KEY)).activeAccountKey, KEY_A);

  const hostOnly = memoryStore([[AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'r1')]]);
  await refreshHostSession({ store: hostOnly, refresh: token => server.refresh(token), withVaultLock: noLock, buildRegion: 'global' });
  assert.deepEqual([...hostOnly.records.keys()], [AUTH_SESSION_KEY]);
  assert.equal(stored(hostOnly).session, 'r2');

  const signedOutVault = JSON.stringify({ version: 1, activeAccountKey: null, resources: {}, passports: {}, signedOutAt: 1 });
  const afterDesktopLogout = memoryStore([[AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'r2')],
    [AUTH_ACCOUNT_VAULT_KEY, signedOutVault]]);
  await refreshHostSession({ store: afterDesktopLogout, refresh: token => server.refresh(token), withVaultLock: noLock, buildRegion: 'global' });
  assert.equal(stored(afterDesktopLogout).session, 'r3');
  assert.equal(afterDesktopLogout.records.get(AUTH_ACCOUNT_VAULT_KEY), signedOutVault);
});

test('a renewal that no longer holds its token when it writes writes nothing', async () => {
  const server = authServer();
  const store = profileStore();
  const otherAccount = [serializeAuthSessionRecord('global', 'b-token'), JSON.stringify({ version: 1, activeAccountKey: 'other',
    passports: {}, resources: { other: { realm: 'global', refreshToken: 'b-token', metadata: {}, lastUsedAt: 1 } } }), 'b-token'];
  const refresh = async (token) => {
    const pair = await server.refresh(token);
    [AUTH_SESSION_KEY, AUTH_ACCOUNT_VAULT_KEY, LEGACY_RESOURCE_REFRESH_TOKEN_KEY].forEach((key, i) => store.write(key, otherAccount[i]));
    return pair;
  };
  await assert.rejects(refreshHostSession({ store, refresh, withVaultLock: noLock, buildRegion: 'global' }), HostRefreshDeferredError);
  assert.deepEqual([...store.records.values()], otherAccount);
});

test('a stored session that exists but cannot be read now is kept; only a missing one ends the session', async () => {
  const requests = [];
  const refresh = async (token) => { requests.push(token); return tokenPair('x', 'y'); };
  const unreadable = { read: () => { throw new Error('the keychain is locked'); }, write: () => assert.fail('nothing is written') };
  await assert.rejects(refreshHostSession({ store: unreadable, refresh, withVaultLock: noLock, buildRegion: 'global' }), HostRefreshDeferredError);
  const damaged = memoryStore([[AUTH_SESSION_KEY, '{not a session']]);
  await assert.rejects(refreshHostSession({ store: damaged, refresh, withVaultLock: noLock, buildRegion: 'global' }), HostRefreshDeferredError);
  await assert.rejects(refreshHostSession({ store: memoryStore([]), refresh, withVaultLock: noLock, buildRegion: 'global' }), HostSessionMissingError);
  assert.deepEqual(requests, []);
});

test('a renewal whose replacements are used up while other apps keep rotating is retried later, not a sign-out', async () => {
  const store = profileStore('va');
  const before = new Map(store.records);
  const elsewhere = { va: [[LEGACY_RESOURCE_REFRESH_TOKEN_KEY, 'lb']], lb: [[LEGACY_RESOURCE_REFRESH_TOKEN_KEY, 'lc']],
    lc: [[AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'lc')], [LEGACY_RESOURCE_REFRESH_TOKEN_KEY, 'ld']] };
  const requests = [];
  const refresh = async (token) => {
    requests.push(token);
    for (const [key, value] of elsewhere[token] ?? []) store.write(key, value);
    throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'rotated');
  };
  await assert.rejects(refreshHostSession({ store, refresh, withVaultLock: noLock, buildRegion: 'global', sleep: noWait }),
    HostRefreshDeferredError);
  assert.deepEqual(requests, ['va', 'lb', 'lc']);
  assert.equal(store.records.get(AUTH_ACCOUNT_VAULT_KEY), before.get(AUTH_ACCOUNT_VAULT_KEY), 'nothing of this renewal is written');
});

test('a renewal the service is too busy for keeps the saved session, its answer and the wait it asks for', async () => {
  const store = profileStore();
  const before = new Map(store.records);
  await assert.rejects(refreshHostSession({ store, withVaultLock: noLock, buildRegion: 'global',
    refresh: async () => { throw new AuthApiError('RATE_LIMITED', 429, 'Too many requests', 1_800_000_000_000); } }), (error) => {
    assert.ok(error instanceof HostRefreshDeferredError);
    assert.deepEqual([error.status, error.retryAt, error.networkFailure], [429, 1_800_000_000_000, false]);
    return true;
  });
  assert.deepEqual(store.records, before);
});

test('the write-back waits for the account-vault lock another process holds', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-refresh-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = authServer();
  const store = profileStore();
  let renewal;
  await hostAccountVaultLock(dir)(async () => {
    renewal = refreshHostSession({ store, refresh: token => server.refresh(token), withVaultLock: hostAccountVaultLock(dir), buildRegion: 'global' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(server.current(), 'r1', 'the server has rotated');
    assert.deepEqual(stored(store), { session: 'r0', vault: 'r0', legacy: 'r0' }, 'nothing is written under the other process');
  });
  await renewal;
  assert.deepEqual(stored(store), { session: 'r1', vault: 'r1', legacy: 'r1' });
});

test('after `cindy-host login` left an older token of the account in the vault, a revoked login is still definitive', async () => {
  const store = profileStore('older-desktop-token', { legacy: false });
  store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'host-login-token'));
  const requests = [];
  await assert.rejects(refreshHostSession({ store, withVaultLock: noLock, buildRegion: 'global', sleep: noWait,
    refresh: async (token) => { requests.push(token); throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'revoked'); } }),
  error => error instanceof AuthApiError && error.code === 'INVALID_REFRESH_TOKEN');
  assert.deepEqual(requests, ['host-login-token', 'older-desktop-token']);
});

test('shutdown abort cancels an offline hanging refresh promptly without signing the user out', async () => {
  const store = profileStore('r0');
  const controller = new AbortController();
  const client = new CindyAuthClient({
    baseUrl: 'https://auth.example.test',
    region: 'global',
    deviceId: 'dev-1',
    clientType: 'desktop',
    fetch: (_input, init) => new Promise((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (init?.signal?.aborted) { abort(); return; }
      init?.signal?.addEventListener('abort', abort, { once: true });
    }),
  });
  const startedAt = Date.now();
  const refreshing = refreshHostSession({
    store,
    refresh: token => client.refresh(token, { signal: controller.signal }),
    withVaultLock: noLock,
    buildRegion: 'global',
    signal: controller.signal,
  });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(refreshing, HostRefreshDeferredError);
  assert.ok(Date.now() - startedAt < 2_000, 'aborted refresh must settle promptly');
  assert.deepEqual(stored(store), { session: 'r0', vault: 'r0', legacy: 'r0' });
});

test('shutdown abort during replacement recheck wakes up immediately without throwing a definitive error', async () => {
  const store = profileStore('r0');
  const controller = new AbortController();
  const startedAt = Date.now();
  const refreshing = refreshHostSession({
    store,
    refresh: async () => {
      queueMicrotask(() => controller.abort());
      throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'rotated');
    },
    withVaultLock: noLock,
    buildRegion: 'global',
    signal: controller.signal,
  });
  await assert.rejects(refreshing, HostRefreshDeferredError);
  assert.ok(Date.now() - startedAt < 500, 'recheck sleep must cancel immediately on abort');
});

test('shutdown abort after the server rotated a token still finishes reading and persisting the new token', async () => {
  const store = profileStore('r0');
  const controller = new AbortController();
  let releaseBody;
  let bodyReadStarted;
  const bodyEntered = new Promise(resolve => { bodyReadStarted = resolve; });
  const client = new CindyAuthClient({
    baseUrl: 'https://auth.example.test',
    region: 'global',
    deviceId: 'dev-1',
    clientType: 'desktop',
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        bodyReadStarted();
        await new Promise(resolve => { releaseBody = resolve; });
        return {
          [ACCESS]: 'access-rotated',
          [REFRESH]: 'r1-rotated',
          expiresIn: 3600,
          membership: MEMBERSHIP,
        };
      },
    }),
  });
  let releaseLock;
  let lockStarted;
  const lockEntered = new Promise(resolve => { lockStarted = resolve; });
  const refreshing = refreshHostSession({
    store,
    refresh: token => client.refresh(token, { signal: controller.signal }),
    withVaultLock: async task => {
      lockStarted();
      await new Promise(resolve => { releaseLock = resolve; });
      return task();
    },
    buildRegion: 'global',
    signal: controller.signal,
  });

  await bodyEntered;
  controller.abort();
  releaseBody();
  await lockEntered;
  releaseLock();

  const result = await refreshing;
  assert.equal(result.rotated, true);
  assert.equal(result.sessionToken, 'access-rotated');
  assert.deepEqual(stored(store), { session: 'r1-rotated', vault: 'r1-rotated', legacy: 'r1-rotated' });
});
