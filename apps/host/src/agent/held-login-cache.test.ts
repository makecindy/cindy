import '../boot-settings.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createGenericOAuthService } from '../../../desktop/src/main/maker-host/generic-oauth.js';
import { createGrokOAuthService } from '../../../desktop/src/main/maker-host/grok-oauth-login.js';
import { bindNativeProviderAuth, isNativeProviderAuthBound, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import {
  createXaiSubscriptionUsageReader,
  readXaiUsageCredentials,
} from '../../../desktop/src/main/usage/xaiSubscriptionUsageRefresh.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { providerOAuthStorageKey, providerSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import type { XaiSubscriptionUsageSnapshot } from '../../../desktop/src/shared/xaiSubscriptionUsage.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHeldLoginCache } from './heldLoginCacheCore.js';
import { createHostProviderConfig } from './provider-config.js';

const OWNER = 'held-login-owner';
const HOUR = 3_600_000;
const EXPIRING = 60_000;
const DESCRIPTOR = { tokenUrl: 'https://oauth.example.test/token', clientId: 'fixture-client' } as never;
const DEVICE_DESCRIPTOR = { ...DESCRIPTOR as object, flow: 'device-code', deviceAuthorizationUrl: 'https://oauth.example.test/device' } as never;
const LOGINS = ['xai', 'xai-second', 'cprov-fixture'] as const;
const XAI_LOGINS = ['xai', 'xai-second'] as const;
type LoginId = typeof LOGINS[number];
const SIGN_INS: [LoginId, boolean][] = [['xai', false], ['xai-second', false], ['cprov-fixture', true], ['cprov-fixture', false]];

const login = (name: string, expiresIn: number) => JSON.stringify({ identity: `${name}@example.invalid`,
  access_token: 'at-' + name, refresh_token: 'rt-' + name, expires_at: Date.now() + expiresIn, obtained_at: Date.now() });
const renewed = (name: string) => Response.json({ access_token: 'at-' + name, refresh_token: 'rt-' + name, expires_in: 3600 });
const refused = () => Response.json({ error: 'invalid_grant' }, { status: 400 });

async function world(t: TestContext, id: LoginId) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'held-login-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', OWNER, true);
  const handle = new Database(':memory:');
  const client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
  setCurrentDbClient(client, OWNER);
  const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'),
    decrypt: (value: string) => {
      if (value === 'unreadable') throw new Error('unreadable');
      return Buffer.from(value, 'base64').toString();
    } };
  const [credentials, desktop] = await Promise.all([createCredentialStore({ userDataDir: root, codec }), createCredentialStore({ userDataDir: root, codec })]);
  const key = `owner_${dataOwnerStorageKey(OWNER)}_${id === 'xai' ? providerSecretStorageKey('xai') : providerOAuthStorageKey(id)}`;
  const file = path.join(root, 'safe-storage', key + '.enc');
  const sent: string[] = [];
  const state = { held: false, hold: 0, unwritable: false, reply: async (_token: string | null): Promise<Response> => { throw new Error('unexpected request'); } };
  t.mock.method(hostOutbound, 'outboundFetch', async (_url: unknown, init?: RequestInit) => {
    const token = new URLSearchParams(String(init?.body)).get('refresh_token');
    sent.push(token ?? 'sign-in');
    return state.reply(token);
  });
  const openExternal = async () => { throw new Error('unexpected browser'); };
  const config = createHostProviderConfig({ profileDir: root, ownerId: OWNER, openExternal, credentials: { ...credentials, write(...args: Parameters<typeof credentials.write>) {
    if (state.unwritable) throw new Error('disk full');
    return credentials.write(...args);
  } }, isProfileHeld: () => state.held, profileHoldGeneration: () => state.hold });
  const desktopStorage = { read: () => desktop.read(key), readStrict: () => desktop.read(key),
    write(_id: string, value: string) { desktop.write(key, value); return true; }, remove() { desktop.remove(key); return true; } };
  const desktopOAuth = createGenericOAuthService({ fetchImpl: hostOutbound.outboundFetch as typeof fetch });
  desktopOAuth.configureGenericOAuth({ storage: desktopStorage, openExternal });
  const desktopGrok = createGrokOAuthService({ outboundFetch: hostOutbound.outboundFetch as typeof fetch, openExternal, genericOAuthSecretIo: desktopStorage,
    getProviderSecretStore: () => ({ get: desktopStorage.read, set: desktopStorage.write, remove: () => ({ success: desktopStorage.remove() }) }) });
  t.after(async () => {
    await config.close();
    clearCurrentDbClient(client);
    handle.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  if (id === 'xai') bindNativeProviderAuth('xai');
  const { grok, oauth } = config;
  const generic = id === 'cprov-fixture';
  return {
    state, sent, config, file,
    fileOf: (other: string) => path.join(root, 'safe-storage', `owner_${dataOwnerStorageKey(OWNER)}_${providerOAuthStorageKey(other)}.enc`),
    stored: () => { const raw = desktop.read(key); return raw === null ? null : JSON.parse(raw).access_token as string; },
    desktopWrites: (value: string) => desktop.write(key, value),
    desktopSignsIn(value: string) {
      desktop.write(key, value);
      if (id === 'xai') bindNativeProviderAuth('xai');
    },
    bound: () => id !== 'xai' || isNativeProviderAuthBound('xai'),
    desktopSignsOut() {
      desktop.remove(key);
      if (id === 'xai') unbindNativeProviderAuth('xai', { revoked: true });
    },
    hold() { state.held = true; state.hold++; },
    release() { state.held = false; },
    token: (): Promise<string | null> => generic ? oauth.readGenericOAuthAccessToken(id, DESCRIPTOR) : grok.getGrokAccessToken(id),
    desktopToken: (): Promise<string | null> => generic
      ? desktopOAuth.readGenericOAuthAccessToken(id, DESCRIPTOR) : desktopGrok.getGrokAccessToken(id),
    renewInBackground: (token: string): Promise<unknown> => generic
      ? oauth.refreshGenericOAuthIfNeeded(id, DESCRIPTOR) : grok.recoverGrokAuthAfterRejection(token, id),
    peek: () => generic ? oauth.readCachedGenericOAuthAccessToken(id, DESCRIPTOR) : grok.peekGrokAccessToken(id),
    signedIn: () => generic ? oauth.hasGenericOAuthLogin(id) : grok.hasGrokOAuthLogin(id),
    signIn: (shown: () => void, windowed: boolean) => generic
      ? oauth.runGenericOAuthLogin({ id, name: id }, DEVICE_DESCRIPTOR,
        windowed ? { window: { check() {}, open: async () => {}, device: async () => shown() } } : { onProgress: shown })
      : grok.runGrokOAuthLogin({ method: 'device', onDeviceCode: shown }, id),
    signOut: (): unknown => generic ? oauth.logoutGenericOAuth(id) : grok.logoutGrok(id),
    generation: () => generic ? oauth.getGenericOAuthLoginGeneration(id) : grok.getGrokOAuthCredentialGeneration(id),
  };
}

type World = Awaited<ReturnType<typeof world>>;

function reply() {
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  return { sent: sent.promise, answer: (value: Response | Promise<Response>) => answer.resolve(value), wait: () => { sent.resolve(); return answer.promise; } };
}
const settled = <T>(work: Promise<T>) => work.then(value => value, () => 'refused' as const);

test('quota refresh checks its own profile generation before saving a late reply', async t => {
  const w = await world(t, 'cprov-fixture');
  const pending = reply();
  w.state.reply = pending.wait;
  w.desktopWrites(login('a', EXPIRING));
  const generation = w.state.hold;
  const work = w.config.oauth.refreshGenericOAuthIfNeeded('cprov-fixture', DESCRIPTOR, () => {
    if (w.state.hold !== generation) throw new Error('profile changed');
  });
  await pending.sent;
  w.hold();
  w.release();
  pending.answer(renewed('a2'));
  await work;
  assert.deepEqual([w.peek(), w.stored()], ['at-a', 'at-a']);
});

const WHILE_IT_CANNOT_BE_SAVED: Record<string, (w: World, broken: boolean) => void> = {
  'while the login on disk cannot be read': (w, broken) => { if (broken) fs.writeFileSync(w.file, 'unreadable'); },
  'while the disk cannot be written': (w, broken) => { w.state.unwritable = broken; },
};

for (const id of LOGINS) {
  test('a login the desktop renewed during a hold is used as it is, not renewed from the old one: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('old', EXPIRING));
    assert.equal(w.peek(), 'at-old');
    w.hold();
    w.desktopWrites(login('renewed', HOUR));
    w.release();
    w.state.reply = async () => refused();
    assert.equal(await settled(w.token()), 'at-renewed');
    assert.deepEqual([w.sent, w.stored()], [[], 'at-renewed']);
  });

  test('an account the desktop switched to during a hold is not overwritten by the old one: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', EXPIRING));
    assert.equal(w.peek(), 'at-a');
    const generation = w.generation();
    w.hold();
    w.desktopWrites(login('b', HOUR));
    w.release();
    w.state.reply = async () => renewed('a2');
    assert.notEqual(w.generation(), generation);
    assert.equal(await settled(w.token()), 'at-b');
    assert.deepEqual([w.sent, w.stored(), w.peek()], [[], 'at-b', 'at-b']);
    if (id !== 'cprov-fixture') assert.equal(w.config.grok.grokAccountIdentity(id), 'b@example.invalid');
  });

  test('a login the desktop signed out of during a hold is no longer used, and a later sign-in is seen: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', EXPIRING));
    assert.equal(w.signedIn(), true);
    w.hold();
    w.desktopSignsOut();
    w.release();
    w.state.reply = async () => renewed('a2');
    assert.equal(w.signedIn(), false);
    assert.notEqual(await settled(w.token()), 'at-a');
    assert.deepEqual([w.sent, w.stored(), w.peek()], [[], null, null]);
    w.hold();
    w.desktopWrites(login('b', HOUR));
    if (id === 'xai') bindNativeProviderAuth('xai');
    w.release();
    assert.equal(await settled(w.token()), 'at-b');
  });

  test('a hold that changed nothing sends no request and reports no account change: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', EXPIRING));
    w.state.reply = async () => renewed('a2');
    assert.equal(await w.token(), 'at-a2');
    const generation = w.generation();
    w.hold();
    assert.deepEqual([w.peek(), w.generation()], ['at-a2', generation]);
    w.release();
    assert.deepEqual([await w.token(), w.generation(), w.sent], ['at-a2', generation, ['rt-a']]);
    w.signOut();
    const signedOut = w.generation();
    w.hold();
    w.release();
    assert.deepEqual([w.signedIn(), w.generation()], [false, signedOut]);
  });

  test('during a hold the login on disk is the one in use, and nothing is renewed: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('old', EXPIRING));
    assert.equal(w.peek(), 'at-old');
    w.hold();
    w.desktopWrites(login('renewed', HOUR));
    w.state.reply = async () => refused();
    assert.equal(await settled(w.token()), 'at-renewed');
    assert.deepEqual([w.sent, w.stored()], [[], 'at-renewed']);
    w.desktopWrites(login('again', HOUR));
    w.release();
    assert.equal(await settled(w.token()), 'at-again');
  });

  test('a renewal answered during a hold is saved at once, so the desktop that just opened can use it: ' + id, async t => {
    const w = await world(t, id);
    const pending = reply();
    w.state.reply = pending.wait;
    w.desktopWrites(login('a', EXPIRING));
    const first = settled(w.token());
    await pending.sent;
    w.hold();
    pending.answer(renewed('a2'));
    await first;
    assert.deepEqual([w.stored(), w.peek(), w.bound()], ['at-a2', 'at-a2', true]);
    w.state.reply = async () => refused();
    assert.equal(await settled(w.desktopToken()), 'at-a2');
    w.release();
    assert.equal(await settled(w.token()), 'at-a2');
    assert.deepEqual([w.sent, w.stored(), w.bound()], [['rt-a'], 'at-a2', true]);
  });

  test('a renewal nobody is waiting for is saved during a hold without another read: ' + id, async t => {
    const w = await world(t, id);
    const pending = reply();
    w.state.reply = pending.wait;
    w.desktopWrites(login('a', EXPIRING));
    assert.equal(w.peek(), 'at-a');
    const work = w.renewInBackground('at-a');
    await pending.sent;
    w.hold();
    pending.answer(renewed('a2'));
    await work;
    assert.equal(w.stored(), 'at-a2');
  });

  test('a renewal answered during a hold leaves a login the desktop has replaced or signed out: ' + id, async t => {
    for (const replaced of [true, false]) {
      const w = await world(t, id);
      const pending = reply();
      w.state.reply = pending.wait;
      w.desktopWrites(login('a', EXPIRING));
      const first = settled(w.token());
      await pending.sent;
      w.hold();
      if (replaced) w.desktopSignsIn(login('b', HOUR));
      else w.desktopSignsOut();
      pending.answer(renewed('a2'));
      await first;
      const expected = replaced ? 'at-b' : null;
      assert.deepEqual([w.stored(), w.peek(), w.signedIn()], [expected, expected, replaced]);
      w.release();
      assert.equal(await settled(w.token()), expected ?? (id === 'cprov-fixture' ? null : 'refused'));
      assert.deepEqual([w.sent, w.stored()], [['rt-a'], expected]);
      t.mock.restoreAll();
    }
  });

  for (const [what, breaks] of Object.entries(WHILE_IT_CANNOT_BE_SAVED)) {
    test(`a renewal answered during a hold ${what} is kept and saved as soon as it can be: ${id}`, async t => {
      for (const then of ['still held', 'after the hold', 'replaced', 'signed out'] as const) {
        const w = await world(t, id);
        const pending = reply();
        w.state.reply = pending.wait;
        w.desktopWrites(login('a', EXPIRING));
        const original = fs.readFileSync(w.file, 'utf8');
        const first = settled(w.token());
        await pending.sent;
        w.hold();
        breaks(w, true);
        pending.answer(renewed('a2'));
        await first;
        assert.equal(w.peek(), 'at-a2');
        assert.equal(fs.readFileSync(w.file, 'utf8'), w.state.unwritable ? original : 'unreadable');
        if (then === 'after the hold') w.release();
        fs.writeFileSync(w.file, original);
        if (then === 'replaced') w.desktopSignsIn(login('b', HOUR));
        if (then === 'signed out') w.desktopSignsOut();
        breaks(w, false);
        const expected = then === 'replaced' ? 'at-b' : then === 'signed out' ? null : 'at-a2';
        assert.deepEqual([w.peek(), w.stored()], [expected, expected]);
        w.release();
        assert.equal(await settled(w.token()), expected ?? (id === 'cprov-fixture' ? null : 'refused'));
        assert.deepEqual([w.sent, w.stored()], [['rt-a'], expected]);
        t.mock.restoreAll();
      }
    });
  }

  test('a renewal answered after a hold leaves the login the desktop wrote meanwhile: ' + id, async t => {
    for (const answer of [refused, () => renewed('a2'), () => Promise.reject(new Error('offline'))]) {
      const w = await world(t, id);
      const pending = reply();
      w.state.reply = pending.wait;
      w.desktopWrites(login('a', EXPIRING));
      const first = settled(w.token());
      await pending.sent;
      w.hold();
      w.desktopWrites(login('b', HOUR));
      w.release();
      pending.answer(answer());
      assert.deepEqual([await first, w.stored()], [id === 'cprov-fixture' ? 'refused' : 'at-b', 'at-b']);
      if (id === 'xai') assert.equal(isNativeProviderAuthBound('xai'), true);
      assert.equal(await settled(w.token()), 'at-b');
      assert.deepEqual(w.sent, ['rt-a']);
      t.mock.restoreAll();
    }
  });
}

for (const id of LOGINS) {
  test('a renewal whose answer is still arriving while a hold passes does not overwrite the desktop: ' + id, async t => {
    const w = await world(t, id);
    const pending = reply();
    const body = new TransformStream<Uint8Array, Uint8Array>();
    w.state.reply = pending.wait;
    w.desktopWrites(login('a', EXPIRING));
    const first = settled(w.token());
    await pending.sent;
    pending.answer(new Response(body.readable));
    await new Promise(resolve => setImmediate(resolve));
    w.hold();
    w.desktopWrites(login('b', HOUR));
    w.release();
    const writer = body.writable.getWriter();
    void writer.write(new Uint8Array(await renewed('a2').arrayBuffer()));
    void writer.close();
    await first;
    assert.deepEqual([w.stored(), await settled(w.token()), w.sent], ['at-b', 'at-b', ['rt-a']]);
  });

  test('a renewal queued behind one that failed is not sent with a login the desktop has replaced: ' + id, async t => {
    const w = await world(t, id);
    const pending = reply();
    w.state.reply = () => w.sent.length === 1 ? pending.wait() : Promise.resolve(refused());
    w.desktopWrites(login('a', EXPIRING));
    const calls = [settled(w.token()), settled(w.token())];
    await pending.sent;
    w.hold();
    w.desktopWrites(login('b', HOUR));
    w.release();
    pending.answer(Promise.reject(new Error('offline')));
    const got = id === 'cprov-fixture' ? 'refused' : 'at-b';
    assert.deepEqual(await Promise.all(calls), [got, got]);
    assert.deepEqual([w.sent, w.stored(), await settled(w.token())], [['rt-a'], 'at-b', 'at-b']);
  });

  test('a login that could not be read at first is seen once the desktop has repaired it during a hold: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', HOUR));
    fs.writeFileSync(w.file, 'unreadable');
    try { assert.equal(w.signedIn(), false); } catch (error) { assert.equal(id, 'xai', String(error)); }
    w.hold();
    w.desktopWrites(login('b', HOUR));
    w.release();
    assert.deepEqual([w.signedIn(), await settled(w.token())], [true, 'at-b']);
  });
}

for (const id of XAI_LOGINS) {
  test('a renewal xAI refuses during a hold does not sign the desktop out: ' + id, async t => {
    const w = await world(t, id);
    const pending = reply();
    w.state.reply = pending.wait;
    w.desktopWrites(login('a', EXPIRING));
    const first = settled(w.token());
    await pending.sent;
    w.hold();
    pending.answer(refused());
    await first;
    assert.equal(w.stored(), 'at-a');
    if (id === 'xai') assert.equal(isNativeProviderAuthBound('xai'), true);
  });

  test('a renewal xAI refuses while the login on disk cannot be read does not sign it out: ' + id, async t => {
    const w = await world(t, id);
    const pending = reply();
    w.state.reply = pending.wait;
    w.desktopWrites(login('a', EXPIRING));
    const first = settled(w.token());
    await pending.sent;
    w.hold();
    fs.writeFileSync(w.file, 'unreadable');
    w.release();
    pending.answer(refused());
    await first;
    assert.equal(fs.readFileSync(w.file, 'utf8'), 'unreadable');
    if (id === 'xai') assert.equal(isNativeProviderAuthBound('xai'), true);
  });

  test('a renewal still queued when a hold starts is not sent: ' + id, async t => {
    const w = await world(t, id);
    const pending = reply();
    w.state.reply = pending.wait;
    w.desktopWrites(login('a', EXPIRING));
    const calls = [settled(w.token()), settled(w.token())];
    await pending.sent;
    w.hold();
    pending.answer(Promise.reject(new Error('offline')));
    await Promise.all(calls);
    assert.deepEqual([w.sent, w.stored()], [['rt-a'], 'at-a']);
  });

  test('a token rejected after a hold does not touch the login that replaced it: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', HOUR));
    assert.equal(await w.token(), 'at-a');
    w.hold();
    w.desktopWrites(login('b', HOUR));
    assert.equal(await w.config.grok.recoverGrokAuthAfterRejection('at-a', id), 'superseded');
    w.release();
    w.state.reply = async () => refused();
    assert.equal(await w.config.grok.recoverGrokAuthAfterRejection('at-a', id), 'superseded');
    assert.deepEqual([w.sent, w.stored()], [[], 'at-b']);
  });
}

test('a login the desktop left alone is still removed when xAI has revoked it', async t => {
  const w = await world(t, 'xai-second');
  w.desktopWrites(login('a', EXPIRING));
  assert.equal(w.peek(), 'at-a');
  w.hold();
  w.release();
  w.state.reply = async () => refused();
  assert.equal(await settled(w.token()), 'refused');
  assert.deepEqual([w.sent, w.stored()], [['rt-a'], null]);
});

for (const id of LOGINS) {
  test('signing out after a hold removes whatever login is on disk: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', HOUR));
    assert.equal(w.peek(), 'at-a');
    w.hold();
    w.desktopWrites(login('b', HOUR));
    w.release();
    w.signOut();
    assert.deepEqual([w.stored(), w.signedIn(), w.peek()], [null, false, null]);
    w.hold();
    w.desktopWrites(login('c', HOUR));
    if (id === 'xai') bindNativeProviderAuth('xai');
    w.release();
    assert.equal(await settled(w.token()), 'at-c');
  });
}

for (const id of LOGINS) {
  test('signing out during a hold is refused and changes nothing: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', HOUR));
    assert.equal(w.signedIn(), true);
    w.hold();
    assert.throws(w.signOut);
    w.release();
    assert.deepEqual([w.stored(), w.signedIn()], ['at-a', true]);
  });
}

for (const id of XAI_LOGINS) {
  test('a login left unreadable by a hold can be replaced by signing in again: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', HOUR));
    assert.equal(w.peek(), 'at-a');
    w.hold();
    fs.writeFileSync(w.file, 'unreadable');
    w.release();
    const answers = [{}, { device_code: 'fixture-device', user_code: 'fixture-user', verification_uri: 'https://auth.x.ai/device' },
      { access_token: 'at-b', refresh_token: 'rt-b', expires_in: 3600 }];
    w.state.reply = async () => Response.json(answers.shift());
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const shown = Promise.withResolvers<void>();
    const signIn = w.config.grok.runGrokOAuthLogin({ method: 'device', onDeviceCode: () => shown.resolve() }, id);
    await shown.promise;
    t.mock.timers.tick(5_000);
    assert.deepEqual(await signIn, { ok: true });
    assert.deepEqual([w.stored(), await w.token()], ['at-b', 'at-b']);
  });
}

function approvals(id: LoginId) {
  const answers = [...id === 'cprov-fixture' ? [] : [{}],
    { device_code: 'fixture-device', user_code: 'fixture-user', verification_uri: 'https://auth.x.ai/device', expires_in: 600 }];
  return () => answers.length ? Response.json(answers.shift()) : null;
}

for (const [id, windowed] of SIGN_INS) {
  const name = id + (windowed ? ' in a window' : '');
  test('signing in during a hold is refused and leaves the login the desktop is using: ' + name, async t => {
    for (const starts of ['before the sign-in', 'while waiting for approval', 'while the token is on its way'] as const) for (const passes of [false, true]) {
      if (starts === 'before the sign-in' && passes) continue;
      const w = await world(t, id);
      w.desktopWrites(login('a', HOUR));
      assert.equal(w.peek(), 'at-a');
      const before = fs.readFileSync(w.file, 'utf8');
      const hold = () => { w.hold(); if (passes) { w.desktopSignsIn(login('b', HOUR)); w.release(); } };
      if (starts === 'before the sign-in') hold();
      const token = reply();
      const approval = approvals(id);
      w.state.reply = async () => approval() ?? token.wait();
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const shown = Promise.withResolvers<void>();
      const signIn = w.signIn(() => shown.resolve(), windowed).then(result => result.ok, () => false);
      await Promise.race([shown.promise, signIn]);
      await new Promise(resolve => setImmediate(resolve));
      if (starts === 'while waiting for approval') hold();
      t.mock.timers.tick(5_000);
      await Promise.race([token.sent, signIn]);
      if (starts === 'while the token is on its way') hold();
      token.answer(Response.json({ access_token: 'at-mine', refresh_token: 'rt-mine', expires_in: 3600 }));
      const expected = passes ? 'at-b' : 'at-a';
      assert.equal(await signIn, false);
      assert.deepEqual([w.stored(), w.peek(), w.bound()], [expected, expected, true]);
      if (!passes) assert.equal(fs.readFileSync(w.file, 'utf8'), before);
      w.release();
      assert.deepEqual([await settled(w.token()), w.stored()], [expected, expected]);
      t.mock.timers.reset();
      t.mock.restoreAll();
    }
  });

  test('a renewal that comes back while a sign-in is refused by a hold is still saved: ' + name, async t => {
    for (const first of ['the renewal', 'the sign-in'] as const) {
      const w = await world(t, id);
      w.desktopWrites(login('a', EXPIRING));
      const [renewal, token] = [reply(), reply()];
      const approval = approvals(id);
      w.state.reply = async refresh => refresh ? renewal.wait() : approval() ?? token.wait();
      const renewing = settled(w.token());
      await renewal.sent;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const shown = Promise.withResolvers<void>();
      const signIn = w.signIn(() => shown.resolve(), windowed).then(result => result.ok, () => false);
      await Promise.race([shown.promise, signIn]);
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(5_000);
      await Promise.race([token.sent, signIn]);
      w.hold();
      const answers = [
        async () => { renewal.answer(renewed('a2')); await renewing; },
        async () => { token.answer(Response.json({ access_token: 'at-mine', refresh_token: 'rt-mine', expires_in: 3600 })); assert.equal(await signIn, false); },
      ];
      for (const answer of first === 'the renewal' ? answers : answers.reverse()) await answer();
      assert.deepEqual([w.stored(), w.peek(), w.bound()], ['at-a2', 'at-a2', true]);
      w.release();
      assert.deepEqual([await settled(w.token()), w.stored()], ['at-a2', 'at-a2']);
      t.mock.timers.reset();
      t.mock.restoreAll();
    }
  });
}

for (const id of LOGINS) {
  test('a login that cannot be read after a hold is neither renewed nor removed, and works again once readable: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', EXPIRING));
    assert.equal(w.peek(), 'at-a');
    w.hold();
    fs.writeFileSync(w.file, 'unreadable');
    w.release();
    w.state.reply = async () => refused();
    assert.equal(await settled(w.token()), 'refused');
    if (id !== 'cprov-fixture') assert.equal(await w.config.grok.recoverGrokAuthAfterRejection('at-a', id), 'unchanged');
    assert.deepEqual([w.sent, fs.readFileSync(w.file, 'utf8')], [[], 'unreadable']);
    w.desktopWrites(login('b', HOUR));
    assert.equal(await settled(w.token()), 'at-b');
  });

  test('a login left unreadable by a hold can still be signed out: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('a', HOUR));
    assert.equal(w.peek(), 'at-a');
    w.hold();
    fs.writeFileSync(w.file, 'unreadable');
    w.release();
    w.signOut();
    assert.deepEqual([fs.existsSync(w.file), w.signedIn()], [false, false]);
  });
}

for (const id of XAI_LOGINS) {
  test('a renewal kept in memory is saved before that login is renewed again: ' + id, async t => {
    const w = await world(t, id);
    const pending = reply();
    w.state.reply = pending.wait;
    w.desktopWrites(login('a', EXPIRING));
    const first = settled(w.token());
    await pending.sent;
    w.hold();
    w.state.unwritable = true;
    pending.answer(Response.json({ access_token: 'at-a2', refresh_token: 'rt-a2', expires_in: 60 }));
    await first;
    w.release();
    w.state.reply = async () => renewed('a3');
    await settled(w.token());
    assert.deepEqual([w.sent, w.stored(), w.peek()], [['rt-a'], 'at-a', 'at-a2']);
    w.state.unwritable = false;
    assert.deepEqual([await settled(w.token()), w.stored(), w.sent], ['at-a3', 'at-a3', ['rt-a', 'rt-a2']]);
  });
}

test('a renewed login the store reports as not saved is kept and saved during the same hold', () => {
  for (const failure of ['returns false', 'throws'] as const) {
    let disk: string | null = 'old';
    let broken = true;
    const cache = createHeldLoginCache({ isProfileHeld: () => true, holdGeneration: () => 1, forget() { assert.fail('the login was forgotten'); }, storage: {
      read: () => disk, readStrict: () => disk, remove: () => assert.fail('the login was removed'),
      write(_id, value) {
        if (broken && failure === 'throws') throw new Error('disk full');
        if (!broken) disk = value;
        return !broken;
      },
    } });
    const current = () => cache.current('fixture')?.refresh_token;
    cache.storage.read('fixture');
    assert.equal(cache.storage.write('fixture', JSON.stringify({ refresh_token: 'new' })), true);
    assert.deepEqual([current(), disk], ['new', 'old']);
    broken = false;
    assert.equal(cache.settle('fixture'), true);
    assert.deepEqual([current(), disk], ['new', JSON.stringify({ refresh_token: 'new' })]);
  }
});

test('undoing a removal after a hold brings back the login the desktop wrote, not the one from before', async t => {
  const w = await world(t, 'cprov-fixture');
  w.desktopWrites(login('a', HOUR));
  assert.equal(w.peek(), 'at-a');
  w.hold();
  w.desktopWrites(login('b', HOUR));
  w.release();
  const undo = w.config.oauth.removeGenericOAuthCredentialsReversibly('cprov-fixture');
  assert.equal(w.stored(), null);
  assert.equal(undo?.(), true);
  assert.deepEqual([w.stored(), w.peek()], ['at-b', 'at-b']);
});

test('one unreadable xAI login does not keep another revoked one signed in', async t => {
  const w = await world(t, 'xai');
  w.desktopWrites(login('a', EXPIRING));
  fs.writeFileSync(w.fileOf('xai-second'), Buffer.from(login('b', HOUR)).toString('base64'));
  assert.deepEqual([w.peek(), w.config.grok.peekGrokAccessToken('xai-second')], ['at-a', 'at-b']);
  w.hold();
  fs.writeFileSync(w.fileOf('xai-second'), 'unreadable');
  w.release();
  w.state.reply = async () => refused();
  assert.equal(await settled(w.token()), 'refused');
  assert.deepEqual([w.sent, w.stored(), isNativeProviderAuthBound('xai')], [['rt-a'], null, false]);
});

const WHILE_A_REFUSAL_IS_HANDLED: Record<string, (w: World, k: number) => void> = {
  'the desktop signs in to another account': (w, k) => { w.hold(); w.desktopSignsIn(login('b' + k, HOUR)); w.release(); },
  'a hold starts': w => w.hold(),
  'the login becomes unreadable': w => { w.hold(); if (fs.existsSync(w.file)) fs.writeFileSync(w.file, 'unreadable'); w.release(); },
};

for (const id of XAI_LOGINS) for (const [what, change] of Object.entries(WHILE_A_REFUSAL_IS_HANDLED)) {
  test(`at no point while a refused renewal is handled is a login cleared after ${what}: ${id}`, async t => {
    const w = await world(t, id);
    const onDisk = () => [fs.existsSync(w.file) && fs.readFileSync(w.file, 'utf8'), w.bound()].join();
    const lost: number[] = [];
    for (let step = 0; step < 24; step++) {
      w.hold();
      w.desktopSignsIn(login('a' + step, EXPIRING));
      w.release();
      const pending = reply();
      w.state.reply = pending.wait;
      const first = settled(w.token());
      await pending.sent;
      pending.answer(refused());
      for (let passed = 0; passed < step; passed++) await Promise.resolve();
      change(w, step);
      const before = onDisk();
      await first;
      if (onDisk() !== before) lost.push(step);
      w.release();
    }
    assert.deepEqual(lost, []);
  });
}

for (const id of XAI_LOGINS) {
  test('a renewal answered before this computer notices the desktop leaves the login the desktop wrote: ' + id, async t => {
    for (const answer of [refused, () => renewed('a2')]) {
      const w = await world(t, id);
      const pending = reply();
      w.state.reply = pending.wait;
      w.desktopWrites(login('a', EXPIRING));
      const first = settled(w.token());
      await pending.sent;
      w.desktopSignsIn(login('b', HOUR));
      pending.answer(answer());
      assert.deepEqual([await first, w.stored(), w.bound()], ['at-b', 'at-b', true]);
      t.mock.restoreAll();
    }
  });

  test('a renewal answered while the login on disk cannot be read neither replaces nor clears it: ' + id, async t => {
    for (const answer of [refused, () => renewed('a2')]) {
      const w = await world(t, id);
      const pending = reply();
      w.state.reply = pending.wait;
      w.desktopWrites(login('a', EXPIRING));
      const first = settled(w.token());
      await pending.sent;
      fs.writeFileSync(w.file, 'unreadable');
      pending.answer(answer());
      await first;
      assert.deepEqual([fs.readFileSync(w.file, 'utf8'), w.bound()], ['unreadable', true]);
      t.mock.restoreAll();
    }
  });

  test('a login without a renewal token is not cleared once the desktop has replaced it: ' + id, async t => {
    const w = await world(t, id);
    const lost: number[] = [];
    for (let k = 0; k < 12; k++) {
      w.hold();
      w.desktopSignsIn(JSON.stringify({ access_token: 'at-a' + k, expires_at: Date.now() + HOUR }));
      w.release();
      assert.equal(w.peek(), 'at-a' + k);
      const recovering = w.config.grok.recoverGrokAuthAfterRejection('at-a' + k, id);
      for (let step = 0; step < k; step++) await Promise.resolve();
      w.hold();
      w.desktopSignsIn(login('b' + k, HOUR));
      w.release();
      await recovering;
      if (w.stored() !== 'at-b' + k || !w.bound()) lost.push(k);
    }
    assert.deepEqual([lost, w.sent], [[], []]);
  });

  test('a refusal that arrives during a hold signs the login out afterwards, unless the desktop has replaced it: ' + id, async t => {
    for (const replaced of [false, true]) {
      const w = await world(t, id);
      const pending = reply();
      w.state.reply = pending.wait;
      w.desktopWrites(login('a', EXPIRING));
      const first = settled(w.token());
      await pending.sent;
      w.hold();
      pending.answer(refused());
      await first;
      assert.deepEqual([w.stored(), w.bound()], ['at-a', true]);
      if (replaced) w.desktopSignsIn(login('b', HOUR));
      w.release();
      w.state.reply = async () => refused();
      assert.equal(await settled(w.token()), replaced ? 'at-b' : 'refused');
      assert.deepEqual([w.stored(), w.bound()], replaced ? ['at-b', true] : [null, id !== 'xai']);
      t.mock.restoreAll();
    }
  });
}

test('a renewal not sent while the desktop app is open does not delay the next one', async t => {
  const w = await world(t, 'cprov-fixture');
  w.state.reply = async () => renewed('b');
  w.desktopWrites(login('a', EXPIRING));
  w.hold();
  await settled(w.token());
  assert.equal(w.sent.length, 0);
  w.release();
  assert.equal(await w.token(), 'at-b');
  assert.equal(w.sent.length, 1);
});

test('a refused renewal leaves the default login alone once its authorization was withdrawn', async t => {
  const w = await world(t, 'xai');
  const pending = reply();
  w.state.reply = pending.wait;
  w.desktopWrites(login('a', EXPIRING));
  const first = settled(w.token());
  await pending.sent;
  unbindNativeProviderAuth('xai', { revoked: true });
  pending.answer(refused());
  await first;
  assert.deepEqual([w.stored(), w.signedIn()], ['at-a', false]);
});

test('two logins with the same renewal token are judged one by one', async t => {
  const shared = (name: string, expiresIn: number) => JSON.stringify({ ...JSON.parse(login(name, expiresIn)), refresh_token: 'rt-shared' });
  const encoded = (value: string) => Buffer.from(value).toString('base64');
  for (const unreadable of ['the refused one', 'the other one'] as const) {
    const w = await world(t, 'xai');
    const second = w.fileOf('xai-second');
    const pending = reply();
    w.state.reply = pending.wait;
    w.desktopWrites(shared('a', EXPIRING));
    fs.writeFileSync(second, encoded(shared('b', HOUR)));
    assert.deepEqual([w.peek(), w.config.grok.peekGrokAccessToken('xai-second')], ['at-a', 'at-b']);
    const first = settled(w.token());
    await pending.sent;
    w.hold();
    fs.writeFileSync(unreadable === 'the refused one' ? w.file : second, 'unreadable');
    if (unreadable === 'the refused one') fs.writeFileSync(second, encoded(login('c', HOUR)));
    w.release();
    pending.answer(refused());
    await first;
    assert.deepEqual([fs.existsSync(w.file), w.bound(), fs.existsSync(second)], unreadable === 'the refused one' ? [true, true, true] : [false, false, true]);
    t.mock.restoreAll();
  }
});

test('a login is still renewed while another one with the same renewal token cannot be read', async t => {
  const w = await world(t, 'xai');
  const second = w.fileOf('xai-second');
  w.desktopWrites(login('a', EXPIRING));
  fs.writeFileSync(second, Buffer.from(login('a', HOUR)).toString('base64'));
  assert.deepEqual([w.peek(), w.config.grok.peekGrokAccessToken('xai-second')], ['at-a', 'at-a']);
  w.hold();
  fs.writeFileSync(second, 'unreadable');
  w.release();
  w.state.reply = async () => renewed('a2');
  assert.deepEqual([await settled(w.token()), w.stored(), w.sent], ['at-a2', 'at-a2', ['rt-a']]);
});

for (const id of XAI_LOGINS) {
  test('an outage wait gives way to an explicit check and to a login replaced on disk: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('old', EXPIRING));
    w.state.reply = async () => new Response('busy', { status: 503, headers: { 'retry-after': '3600' } });
    assert.equal(await w.token(), 'at-old');
    assert.equal(await w.token(), 'at-old');
    assert.deepEqual(w.sent, ['rt-old']);
    assert.equal(await w.config.grok.getGrokAccessToken(id, { trigger: 'user' }), 'at-old');
    assert.deepEqual(w.sent, ['rt-old', 'rt-old']);
    w.desktopSignsIn(login('new', HOUR));
    assert.equal(await settled(w.token()), 'at-new');
    assert.deepEqual([w.sent, w.stored()], [['rt-old', 'rt-old'], 'at-new']);
  });
}

for (const id of XAI_LOGINS) {
  test('the quota outlives a sign-in outage but not a login replaced on disk: ' + id, async t => {
    const w = await world(t, id);
    w.desktopWrites(login('old', EXPIRING));
    w.state.reply = async () => new Response('busy', { status: 503 });
    let now = Date.now();
    let quota: XaiSubscriptionUsageSnapshot | null = { creditUsagePercent: 40 };
    const refused = new Error('refused');
    const asked: string[] = [];
    const reader = createXaiSubscriptionUsageReader({
      loginGeneration: () => w.config.grok.getGrokOAuthCredentialGeneration(id),
      readCredentials: options => readXaiUsageCredentials(w.config.grok, id, options),
      fetchSnapshot: async ({ accessToken }) => { asked.push(accessToken); throw refused; },
      recordSnapshot: async value => { quota = value; },
      clearSnapshot: async () => { quota = null; },
      readCachedSnapshot: async () => quota,
      now: () => now,
      isUnauthorizedError: error => error === refused,
      isRateLimitedError: () => false,
      onRefreshError: error => { throw error; },
    }, { throttleMs: 1 });
    await reader.read();
    await nextTurn();
    assert.deepEqual([asked, quota], [['at-old'], { creditUsagePercent: 40 }]);
    w.desktopSignsIn(login('other', EXPIRING));
    w.hold();
    w.release();
    now += 1;
    await reader.read();
    await nextTurn();
    assert.deepEqual([asked, quota], [['at-old', 'at-other'], null]);
  });
}
