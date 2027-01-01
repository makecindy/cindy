import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { accountVaultKey, parseAuthSessionRecord } from '@cindy/auth-client';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore } from '../../../desktop/src/main/authAccountVaultCore.ts';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.ts';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { reconcileHostSkillProjectionOwner } from '../agent/skill-projection-owner.ts';
import { macCodec } from '../credentials/desktop-key.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { launchRealHost, openWindow, postJson, readAuthEvent, waitForAuthState, type SpawnedRealHost } from '../test-support/real-host-login-process.ts';
import { serializeHostSession } from './device-identity.mjs';

const UNREACHABLE = 'HOST_SIGN_IN_SERVICE_UNREACHABLE';
const ownsRelay = async (host: SpawnedRealHost) =>
  (await (await fetch(new URL('/health', host.baseUrl))).json() as { relay?: boolean }).relay === true;
const waitsForNetwork = (body: Record<string, unknown>) =>
  (body.hostUnavailable as { reason?: string } | undefined)?.reason === UNREACHABLE;

const member = (id: string) => ({
  id, passportId: `passport-${id}`, kind: 'personal' as const, role: 'owner' as const, displayName: id,
  email: `${id}@example.test`, avatarUrl: null, orgId: null, orgName: null, orgLogoUrl: null,
});

async function signInService(t: TestContext, saved: string) {
  const seen = new EventEmitter();
  const state = {
    refresh: 'offline' as 'offline' | 'busy' | 'answers' | 'rejects',
    busy: { status: 503 } as { status: number; retryAfter?: string },
    profileOffline: new Set<string>(), profileBusy: false, askedAt: [] as number[],
    current: 'saved-0', asked: [] as string[], used: [] as string[], active: 0, mostActive: 0,
    hold: new Map<string, Promise<void>>(),
  };
  const members = new Map([['access-saved', member(saved)]]);
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { pathname } = new URL(request.url!, 'http://service');
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const reply = (value: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    };
    const turnAway = () => {
      const { status, retryAfter } = state.busy;
      response.writeHead(status, { 'content-type': 'text/html', ...(retryAfter ? { 'retry-after': retryAfter } : {}) }).end('<html>busy</html>');
    };
    if (pathname === '/api/auth/refresh') {
      state.askedAt.push(Date.now());
      state.asked.push(body.refreshToken);
      state.active++;
      state.mostActive = Math.max(state.mostActive, state.active);
      response.once('close', () => { state.active--; });
    }
    seen.emit(pathname);
    await state.hold.get(pathname);
    if (pathname === '/api/auth/refresh') {
      if (state.refresh === 'offline') { request.socket.destroy(); return; }
      if (state.refresh === 'busy') { turnAway(); return; }
      state.used.push(body.refreshToken);
      if (state.refresh === 'rejects' || body.refreshToken !== state.current) {
        reply({ error: { code: 'INVALID_REFRESH_TOKEN', message: 'replaced' } }, 401);
        return;
      }
      const family = body.refreshToken.split('-')[0];
      state.current = `${family}-${state.used.length}`;
      reply({ accessToken: `access-${family}`, refreshToken: state.current, membership: members.get(`access-${family}`) });
    } else if (pathname === '/api/me') {
      const token = request.headers.authorization?.replace('Bearer ', '') ?? '';
      if (state.profileOffline.has(token)) { request.socket.destroy(); return; }
      if (state.profileBusy) { turnAway(); return; }
      const membership = members.get(token);
      if (membership) reply({ membership, passportId: membership.passportId, identities: [membership] });
      else reply({ error: { code: 'UNAUTHORIZED', message: 'unknown' } }, 401);
    } else if (pathname === '/api/auth/providers') {
      reply({ region: 'global', attribution: 'email', email: true, phone: false, social: [] });
    } else if (pathname === '/api/auth/email/request-code') {
      reply({ status: 'sent' });
    } else if (pathname === '/api/auth/email/verify-code') {
      const membership = member('owner-new');
      members.set('access-new', membership);
      state.current = 'new-0';
      reply({ status: 'ok', accessToken: 'access-new', refreshToken: 'new-0', membership });
    } else reply({ error: { code: 'NOT_FOUND', message: pathname } }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const hold = (pathname: string) => {
    const gate = Promise.withResolvers<void>();
    state.hold.set(pathname, gate.promise);
    return () => { state.hold.delete(pathname); gate.resolve(); };
  };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, state, hold, arrival: (pathname: string) => once(seen, pathname) };
}

function expiredImageTransfer(profile: string) {
  const directory = path.join(profile, 'media-handover');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, randomUUID());
  fs.writeFileSync(file, 'image', { mode: 0o600 });
  fs.utimesSync(file, 0, 0);
  return file;
}

type ServiceState = Awaited<ReturnType<typeof signInService>>['state'];

async function launchSignedIn(t: TestContext, prepare?: (state: ServiceState) => void, unattended = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-offline-start-'));
  let host: SpawnedRealHost | undefined;
  t.after(async () => {
    await host?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const appDataDir = path.join(root, 'appData');
  const profile = path.join(appDataDir, 'CindyHost', 'global');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  configureUserDataDir(profile);
  configureAppDataDir(appDataDir);
  const owner = 'owner-saved';
  const key = Buffer.alloc(16, 0x1a);
  const device = `offline-start-${randomUUID()}`;
  const store = await createCredentialStore({ userDataDir: profile, codec: macCodec(key) });
  const vault = emptyAuthAccountVault();
  const membership = { ...member(owner), realm: 'global' as const };
  writeResourceSessionToVault(vault, { accessToken: 'access-saved', refreshToken: 'saved-0', membership }, 'global',
    membership.passportId, { markActive: true, lastUsedAt: 100 });
  const other = { ...member('owner-other'), realm: 'global' as const };
  writeResourceSessionToVault(vault, { accessToken: 'access-other', refreshToken: 'other-0', membership: other }, 'global',
    other.passportId, { markActive: false, lastUsedAt: 50 });
  writeAuthAccountVaultToStore(store, vault);
  store.write(AUTH_SESSION_KEY, serializeHostSession('global', 'saved-0', device));
  await reconcileHostSkillProjectionOwner({ userDataDir: profile, ownerId: owner });
  const service = await signInService(t, owner);
  prepare?.(service.state);
  host = await launchRealHost(profile, key.toString('hex'), owner, device, service.url, unattended);
  return { host, owner, profile, service, store, savedToken: () => parseAuthSessionRecord(store.read(AUTH_SESSION_KEY))?.refreshToken };
}

async function startOffline(t: TestContext, prepare?: (state: ServiceState) => void) {
  const launched = await launchSignedIn(t, prepare);
  const { host } = launched;
  const first = await waitForAuthState(host, body => Boolean(body.hostUnavailable) || body.authenticated === true, 'the first start');
  assert.deepEqual([first.authenticated, first.hostUnavailable], [false, { reason: UNREACHABLE }]);
  const window = openWindow(host);
  t.after(window.close);
  await window.shows(waitsForNetwork, 'that it is waiting for the network');
  return { ...launched, window };
}

type OfflineStart = Awaited<ReturnType<typeof startOffline>>;

test('a Host started offline signs in by itself with the newest saved sign-in once the service answers', { timeout: 240_000 }, async (t) => {
  const { host, owner, profile, service, window, savedToken } = await startOffline(t);
  const { state } = service;
  fs.writeFileSync(path.join(profile, 'device-link-settings.json'), JSON.stringify({ remoteControlEnabled: true }));
  const expired = expiredImageTransfer(profile);
  await waitForAuthState(host, (body) => {
    assert.ok(waitsForNetwork(body), 'every window keeps the same reason between attempts');
    return state.asked.length >= 3 && state.active === 0;
  }, 'the third attempt to end');
  assert.equal(savedToken(), 'saved-0');
  assert.ok(fs.existsSync(expired), 'files are cleaned up when the Host starts, not with every attempt');
  assert.equal(await ownsRelay(host), false, 'the remote desktop service keeps the computer reachable meanwhile');

  state.refresh = 'answers';
  state.profileOffline.add('access-saved');
  const profileRead = service.arrival('/api/me');
  const reopened = await postJson(host, '/api/auth/refresh', {});
  assert.ok(waitsForNetwork(reopened.body), 'a window opened meanwhile is answered at once');
  await profileRead;
  await waitForAuthState(host, () => savedToken() === 'saved-1', 'the renewed sign-in to be saved');

  state.profileOffline.clear();
  const release = service.hold('/api/auth/refresh');
  const deadline = Date.now() + 60_000;
  while (state.active === 0) {
    assert.ok(Date.now() < deadline, 'opening Cindy again starts another attempt');
    await postJson(host, '/api/auth/refresh', {});
  }
  for (const pathname of ['/api/auth/refresh', '/api/auth/state'])
    assert.ok(waitsForNetwork((await postJson(host, pathname, {})).body), 'windows do not wait for the running attempt');
  release();
  const signedIn = await window.shows(body => body.authenticated === true, 'the resumed sign-in');
  assert.deepEqual([signedIn.owner, signedIn.canEnterApp, 'hostUnavailable' in signedIn], [owner, true, false]);
  const announced = await readAuthEvent(host, 0);
  assert.deepEqual([announced.owner, announced.authenticated, 'hostUnavailable' in announced], [owner, true, false]);
  assert.deepEqual(state.used, ['saved-0', 'saved-1']);
  assert.equal(savedToken(), 'saved-2');
  assert.equal(state.mostActive, 1);
  const connected = Date.now() + 60_000;
  while (!await ownsRelay(host)) assert.ok(Date.now() < connected, 'the signed-in Host takes the relay connection');
});

for (const [name, lose, sent] of [
  ['the service refuses the saved one', ({ service }: OfflineStart) => { service.state.refresh = 'rejects'; }, ['saved-0']],
  ['the saved one is gone', ({ store }: OfflineStart) => { store.remove(AUTH_SESSION_KEY); }, []],
] as const) {
  test(`a Host started offline asks for a new sign-in when ${name}`, { timeout: 240_000 }, async (t) => {
    const started = await startOffline(t);
    lose(started);
    const asked = await started.window.shows(body => !waitsForNetwork(body), 'the sign-in page');
    assert.deepEqual([asked.authenticated, asked.mode, 'hostUnavailable' in asked], [false, 'signed-out', false]);
    assert.deepEqual([...new Set(started.service.state.used)], sent);
  });
}

test('a Host started while the sign-in service is down signs in by itself once the service is back', { timeout: 240_000 }, async (t) => {
  const { host, owner, service, window, savedToken } = await startOffline(t, (state) => { state.refresh = 'busy'; });
  const { state } = service;
  await waitForAuthState(host, (body) => {
    assert.ok(waitsForNetwork(body), 'every window keeps the same reason between attempts');
    return state.asked.length >= 2 && state.active === 0;
  }, 'the second attempt to end');
  assert.equal(savedToken(), 'saved-0');

  state.busy = { status: 502 };
  state.profileBusy = true;
  const profileRead = service.arrival('/api/me');
  state.refresh = 'answers';
  await profileRead;
  await waitForAuthState(host, () => savedToken() === 'saved-1', 'the renewed sign-in to be saved');
  await waitForAuthState(host, body => state.active === 0 && waitsForNetwork(body), 'the attempt to end without the account');
  state.profileBusy = false;
  await postJson(host, '/api/auth/refresh', {});
  const signedIn = await window.shows(body => body.authenticated === true, 'the resumed sign-in');
  assert.deepEqual([signedIn.owner, 'hostUnavailable' in signedIn], [owner, false]);
  assert.ok(state.used.length >= 2);
  assert.deepEqual(state.used, state.used.map((_, index) => `saved-${index}`), 'every attempt sends the newest sign-in');
  assert.equal(state.mostActive, 1);
});

test('a Host told to come back later waits that long, even when Cindy is opened again', { timeout: 240_000 }, async (t) => {
  const { host, service, window } = await startOffline(t, (state) => {
    state.refresh = 'busy';
    state.busy = { status: 429, retryAfter: '15' };
  });
  const { state } = service;
  state.refresh = 'answers';
  while (Date.now() < state.askedAt[0]! + 14_000) {
    assert.ok(waitsForNetwork((await postJson(host, '/api/auth/refresh', {})).body));
    assert.equal(state.asked.length, 1);
  }
  await window.shows(body => body.authenticated === true, 'the resumed sign-in');
  assert.ok(state.askedAt[1]! - state.askedAt[0]! >= 15_000);
  assert.deepEqual(state.used, ['saved-0']);
});

test('an unattended Host keeps running while the sign-in service is down and signs in once it is back', { timeout: 240_000 }, async (t) => {
  const { host, owner, service } = await launchSignedIn(t, (state) => { state.refresh = 'busy'; }, true);
  await waitForAuthState(host, waitsForNetwork, 'the first start to fail');
  service.state.refresh = 'answers';
  const signedIn = await waitForAuthState(host, body => body.authenticated === true, 'the resumed sign-in');
  assert.equal(signedIn.owner, owner);
});

test('an unattended Host without a network ends, for the system to start it again', { timeout: 240_000 }, async (t) => {
  let disconnect!: () => void;
  const { host, savedToken } = await launchSignedIn(t, (state) => {
    state.hold.set('/api/auth/refresh', new Promise(resolve => { disconnect = resolve; }));
  }, true);
  disconnect();
  assert.deepEqual(await host.exited, [1, null]);
  assert.equal(savedToken(), 'saved-0');
});

test('signing in to another account while a Host started offline is trying again keeps that account', { timeout: 240_000 }, async (t) => {
  const { host, service } = await startOffline(t);
  const act = (action: unknown) => postJson(host, '/api/auth/accounts/add/action', { action });
  await postJson(host, '/api/auth/accounts/add/state', {});
  assert.equal((await act({ type: 'request-code', kind: 'email', identifier: 'owner-new@example.test' })).body.success, true);
  const { asked } = service.state;
  const before = asked.length;
  await waitForAuthState(host, () => asked.length > before && service.state.active === 0, 'another failed attempt');

  const releaseSwitch = service.hold('/api/auth/refresh');
  const switching = postJson(host, '/api/auth/accounts/switch', { accountKey: accountVaultKey('global', 'owner-other'), interruptConfirmed: true });
  await waitForAuthState(host, () => service.state.active === 1, 'the account switch to ask the service');
  assert.equal(asked.at(-1), 'other-0');
  const switchChecked = Date.now() + 4_000;
  while (Date.now() < switchChecked) await postJson(host, '/api/auth/refresh', {});
  assert.equal(asked.at(-1), 'other-0', 'nothing else starts while the switch waits');
  releaseSwitch();
  assert.notEqual((await switching).status, 200);

  const releaseCode = service.hold('/api/auth/email/verify-code');
  const releaseRefresh = service.hold('/api/auth/refresh');
  const codeSent = service.arrival('/api/auth/email/verify-code');
  const signIn = act({ type: 'verify-code', kind: 'email', identifier: 'owner-new@example.test', code: '123456' });
  await codeSent;
  if (service.state.active === 0) await service.arrival('/api/auth/refresh');
  releaseCode();
  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline) await postJson(host, '/api/auth/state', {});
  releaseRefresh();
  await waitForAuthState(host, () => service.state.active === 0, 'the running attempt to fail');
  service.state.refresh = 'answers';
  let changing = true;
  const changed = signIn.finally(() => { changing = false; });
  while (changing) await postJson(host, '/api/auth/refresh', {});
  assert.equal((await changed).body.success, true);
  const signedIn = await waitForAuthState(host, body => body.authenticated === true, 'the new account');
  assert.equal(signedIn.owner, 'owner-new');
  assert.equal(service.state.used.includes('saved-0'), false, 'the earlier account is not tried during or after the change');
  assert.equal(service.state.mostActive, 1);
});
