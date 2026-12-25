import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
import WebSocket from 'ws';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import type { GroupSessionAccess } from '../agent/wave4/providerGroup/deviceAuthorizationCore.js';
import { createHostDeviceLink } from '../device-link.js';
import { createEventHub } from '../events.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { createHostProviderGroupDeviceAuthorization, readGroupSessionAccess } from './provider-group-device-authorization.js';

const HOLD_REASON = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
const SESSION = 'session-1';
const CHANNEL = 'maker:send';
const EXPIRED = /TASK_ACTION_AUTHORIZATION_EXPIRED/;

async function until(condition: () => boolean) {
  for (let turn = 0; turn < 200_000; turn++) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Condition was not reached');
}

async function setup(t: TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'group-device-auth-')));
  const profileDir = path.join(base, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profileDir, { recursive: true });
  const appData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = base;
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'A' });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const sql = new Database(path.join(ownerDir, 'orca.sqlite'));
  sql.exec(`CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, hidden_at INTEGER);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, hidden_at INTEGER, status TEXT);
    CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT);`);
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'A');
  const hub = createEventHub();
  const input = createInputQueue({ getMaker: () => undefined, getOwner: getCurrentDbClientSnapshot, hub } as never);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'phone'] } as never);
  const host = createHostDeviceLink({
    profileDir, worktree: createHostWorktreeLifecycle(profileDir), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => input.isHeldForDesktop() ? input.profileHoldReason() : null,
    profileHoldGeneration: input.profileHoldGeneration,
    deviceDirectory: async () => ['host', 'phone'],
  } as never);
  const phones: DeviceLinkClient[] = [];
  const connectPhone = async () => {
    const client = new DeviceLinkClient({ getWsUrl: () => relay.url, getToken: async () => 'synthetic-phone',
      getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }) } as never);
    phones.push(client);
    client.start();
    await until(() => client.getStatus() === 'online');
    await client.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  };
  t.after(async () => {
    for (const phone of phones) phone.stop();
    await host.stop();
    await relay.close();
    clearCurrentDbClient(db);
    sql.close();
    commitVolatileAppSession('signed-out', null, true);
    if (process.platform === 'linux') {
      if (appData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = appData;
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');
  await connectPhone();
  await until(() => host.state().status === 'online' && !!host.inboundDispatch()?.captureInboundController('phone')?.());
  const state = { session: 'ordinary' as GroupSessionAccess | 'stored', link: true };
  const source = createHostProviderGroupDeviceAuthorization({
    deviceLink: () => state.link ? host : null,
    sessionAccess: id => state.session === 'stored' ? readGroupSessionAccess(id) : state.session,
  });
  const authorize = source()!;
  const invoke = <T>(work: (check: () => void) => T, context: { channel?: string; controllerDeviceId?: string } = {}) =>
    runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: CHANNEL, ...context }, () => {
      const source = getDeviceLinkInvokeContext()!;
      return work(() => authorize(context.controllerDeviceId ?? 'phone', context.channel ?? CHANNEL, SESSION, source));
    });
  return { host, input, state, relay, phones, connectPhone, invoke, source, authorize, sql };
}

test('a linked controller on an allowed channel and a visible session is authorized at every checkpoint', async t => {
  const f = await setup(t);
  await f.invoke(async check => {
    for (let round = 0; round < 3; round++) {
      check();
      await new Promise(resolve => setImmediate(resolve));
    }
  });
  assert.equal(f.source(), f.authorize);
});

test('the source reports unavailable while the device link is not there', async t => {
  const f = await setup(t);
  f.state.link = false;
  assert.equal(f.source(), null);
});

test('a channel the device link does not allow is refused', async t => {
  const f = await setup(t);
  await f.invoke(check => assert.throws(check, EXPIRED), { channel: 'maker:no-such-channel' });
});

for (const access of ['hidden', 'missing'] as const) {
  test(`a session that is ${access} for the controller is refused`, async t => {
    const f = await setup(t);
    f.state.session = access;
    await f.invoke(check => assert.throws(check, EXPIRED));
  });
}

test('a hidden worker session created from another computer passes every checkpoint of its turn', async t => {
  const f = await setup(t);
  f.sql.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(SESSION, 'desktop', Date.now());
  f.state.session = 'stored';
  await f.invoke(async check => {
    for (let round = 0; round < 3; round++) {
      check();
      await new Promise(resolve => setImmediate(resolve));
    }
  });
});

test('a task hidden from the list while its turn runs keeps going', async t => {
  const f = await setup(t);
  f.sql.prepare('INSERT INTO sessions VALUES (?, ?, NULL)').run(SESSION, 'desktop');
  f.state.session = 'stored';
  await f.invoke(async check => {
    check();
    f.sql.prepare('UPDATE sessions SET hidden_at = ? WHERE id = ?').run(Date.now(), SESSION);
    await new Promise(resolve => setImmediate(resolve));
    check();
    f.sql.prepare('DELETE FROM sessions WHERE id = ?').run(SESSION);
    assert.throws(check, EXPIRED);
  });
});

test('a session that becomes hidden while the turn waits is refused at the next checkpoint', async t => {
  const f = await setup(t);
  await f.invoke(async check => {
    check();
    f.state.session = 'hidden';
    await new Promise(resolve => setImmediate(resolve));
    assert.throws(check, EXPIRED);
  });
});

test('revoking the controller mid-execution stops the old authorization, and the controller cannot start another turn', async t => {
  const f = await setup(t);
  await f.invoke(async check => {
    check();
    await f.host.revoke('phone');
    await new Promise(resolve => setImmediate(resolve));
    assert.throws(check, EXPIRED);
  });
  await assert.rejects(f.connectPhone(), /revoked/);
  await f.invoke(check => assert.throws(check, EXPIRED));
});

test('turning remote control off stops the authorization', async t => {
  const f = await setup(t);
  await f.invoke(async check => {
    check();
    await f.host.setEnabled(false);
    assert.throws(check, EXPIRED);
  });
});

test('a controller that disconnected and reconnected is a new link, so the old turn loses its authorization', async t => {
  const f = await setup(t);
  await f.invoke(async check => {
    check();
    const previous = f.phones.at(-1)!;
    f.relay.sockets.get('phone')!.terminate();
    previous.stop();
    await f.connectPhone();
    assert.throws(check, EXPIRED);
  });
  await f.invoke(check => check());
});

test('a controller whose connection dropped without coming back is refused', async t => {
  const f = await setup(t);
  await f.invoke(async check => {
    check();
    f.phones.at(-1)!.closeLink('host', 'user');
    const link = f.host.inboundDispatch()!.captureInboundController('phone');
    await until(() => !link());
    assert.throws(check, EXPIRED);
  });
});

for (const [name, change] of [
  ['the Host switches to another account', () => commitVolatileAppSession('cloud', 'B', true)],
  ['the Host starts a new generation of the same account', () => commitVolatileAppSession('cloud', 'A', true)],
  ['the Host signs out', () => commitVolatileAppSession('signed-out', null, true)],
] as const) {
  test(`the old authorization stops when ${name}`, async t => {
    const f = await setup(t);
    await f.invoke(async check => {
      check();
      change();
      assert.throws(check, EXPIRED);
    });
  });
}

test('a desktop hold stops the old authorization and stays stopped after the hold is released', async t => {
  const f = await setup(t);
  await f.invoke(async check => {
    check();
    f.input.holdForDesktop(HOLD_REASON);
    assert.throws(check, EXPIRED);
    assert.equal(await f.input.releaseDesktopHold(), true);
    assert.throws(check, EXPIRED);
  });
  await f.invoke(check => check());
});

test('a desktop hold that starts and ends between two checkpoints still stops the old authorization', async t => {
  const f = await setup(t);
  const reply = await f.invoke(check => { check(); return check; });
  f.input.holdForDesktop(HOLD_REASON);
  assert.equal(await f.input.releaseDesktopHold(), true);
  assert.throws(reply, EXPIRED);
  const next = await f.invoke(check => { check(); return check; });
  next();
});

test('a new turn cannot start while the Host is held', async t => {
  const f = await setup(t);
  f.input.holdForDesktop(HOLD_REASON);
  await f.invoke(check => assert.throws(check, EXPIRED));
});

test('a shared-task or share-guest context is refused even when the link is current', async t => {
  const f = await setup(t);
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: CHANNEL, sharedTask: {} as never },
    async () => assert.throws(() => f.authorize('phone', CHANNEL, SESSION, getDeviceLinkInvokeContext()!), EXPIRED));
});

test('a session that has become a shared task is refused for an ordinary controller', async t => {
  const f = await setup(t);
  t.after(() => setSharedTaskDispatchHost(null));
  await f.invoke(async check => {
    check();
    setSharedTaskDispatchHost({ activeSharedTaskIds: () => ['task-1'], detail: () => ({ sessionId: SESSION }) } as never);
    assert.throws(check, EXPIRED);
  });
});

test('a reply check that runs after the invoke scope ended keeps the baseline and fails once the controller is revoked', async t => {
  const f = await setup(t);
  const reply = await f.invoke(check => { check(); return check; });
  reply();
  await f.host.revoke('phone');
  assert.throws(reply, EXPIRED);
});

test('after a reconnect the earlier reply stays refused while the later turn of the same controller and session passes', async t => {
  const f = await setup(t);
  const first = await f.invoke(check => { check(); return check; });
  const previous = f.phones.at(-1)!;
  f.relay.sockets.get('phone')!.terminate();
  previous.stop();
  await f.connectPhone();
  assert.throws(first, EXPIRED);
  const second = await f.invoke(check => { check(); return check; });
  second();
  assert.throws(first, EXPIRED);
  second();
});

test('a turn started in a copied input-delivery context keeps its reply check valid back in the outer invoke scope', async t => {
  const f = await setup(t);
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: CHANNEL }, async () => {
    const caller = getDeviceLinkInvokeContext()!;
    const reply = await runDeviceLinkInvokeContext({ ...caller, assertInputDeliveryAccess: () => {} }, async () => {
      const source = getDeviceLinkInvokeContext()!;
      const check = () => f.authorize('phone', CHANNEL, SESSION, source);
      check();
      await new Promise(resolve => setImmediate(resolve));
      check();
      return check;
    });
    assert.equal(getDeviceLinkInvokeContext(), caller);
    reply();
    await f.host.revoke('phone');
    assert.throws(reply, EXPIRED);
  });
});

test('a reply check without its own invoke object is refused', async t => {
  const f = await setup(t);
  let source: ReturnType<typeof getDeviceLinkInvokeContext>;
  await f.invoke(check => { check(); source = getDeviceLinkInvokeContext(); });
  assert.throws(() => f.authorize('phone', CHANNEL, SESSION, { ...source! }), EXPIRED);
  assert.throws(() => f.authorize('phone', CHANNEL, SESSION, undefined as never), EXPIRED);
  f.authorize('phone', CHANNEL, SESSION, source!);
});

test('replacing the device link object while a turn runs keeps the baseline of that turn', async t => {
  const f = await setup(t);
  const replaced = { captureControllerWriteAccess: () => { throw new Error('must not retake the baseline'); }, inboundDispatch: () => null };
  let current: unknown = f.host;
  const source = createHostProviderGroupDeviceAuthorization({ deviceLink: () => current as never, sessionAccess: () => 'ordinary' });
  const authorize = source()!;
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: CHANNEL }, async () => {
    const context = getDeviceLinkInvokeContext()!;
    authorize('phone', CHANNEL, SESSION, context);
    current = replaced;
    authorize('phone', CHANNEL, SESSION, context);
    current = null;
    assert.equal(source(), null);
  });
});

test('a call outside any device-link invoke is refused', async t => {
  const f = await setup(t);
  assert.throws(() => f.authorize('phone', CHANNEL, SESSION, { controllerDeviceId: 'phone', channel: CHANNEL }), EXPIRED);
});

test('the production session reader classifies sessions with the same visibility rule as the remote bot boundary', t => {
  const sql = new Database(':memory:');
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  sql.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, hidden_at INTEGER);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, hidden_at INTEGER, status TEXT);
    CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT);
    INSERT INTO sessions VALUES ('plain','desktop',NULL),('archived','desktop',5),('bot-live','bot',NULL),('bot-hidden','bot',NULL),('bot-gone','bot',NULL),('bot-unlinked','bot',NULL),('bot-hidden-row','bot',7);
    INSERT INTO bot_profiles VALUES ('live',NULL,'active'),('hidden',9,'active'),('gone',NULL,'archived');
    INSERT INTO bot_session_links VALUES ('bot-live','live'),('bot-hidden','hidden'),('bot-gone','gone'),('bot-hidden-row','live');`);
  setCurrentDbClient(db, 'A');
  t.after(() => { clearCurrentDbClient(db); sql.close(); });
  const read = (id: string) => readGroupSessionAccess(id);
  assert.deepEqual(['plain', 'archived', 'bot-live', 'bot-hidden', 'bot-gone', 'bot-unlinked', 'bot-hidden-row', 'absent'].map(read),
    ['ordinary', 'background', 'visible', 'background', 'background', 'background', 'background', 'missing']);
});
