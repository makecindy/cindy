import assert from 'node:assert/strict';
import { createPublicKey, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostServerApi } from '../../server-api.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { enrollTokenReporting } from '../../../../desktop/src/main/product-token-usage/enrollmentCore.js';
import { TOKEN_GRANTS_FILE } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { HOST_IPC_ENTRIES, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { wireAnalytics } from '../../assembly/wiring/analytics.js';
import { createWave4ConfirmationsWiring } from '../../assembly/wave4-plugin-confirmations-window.js';
import { analyticsPreferencesFamily } from '../../assembly/analytics-preferences.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { MediaDocument } from './mediaDraftProtector.js';
import { createHostWindowKeyBinding } from './runtimeOwners.js';

const accountKey = 'c3cdebb6d5b9f734d4d1344370b9a4a7a19ad9106aa3c9f966ae3b1cdb4c6a28';
const otherRealmKey = 'b4940bcb7fe6ace1b78302256b0b4ebec604789a141fac27782dcaf296b7e0e4';
const otherMemberKey = 'ecb83c90dce710a23a195d5758387f5008f2266b44aa76a1a82765f9b59e51fd';
const baseline = 'a'.repeat(64);
const schemaSQL = fs.readFileSync(new URL('../../../../desktop/drizzle/0155_account_usage_first_day.sql', import.meta.url), 'utf8');

type Reply = { ok: boolean; sends: number; armed: number; published: number };
async function fixture(t: TestContext, options: { standalone?: boolean; now?: () => number } = {}) {
  const { standalone = false, now } = options;
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'analytics-owner-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source');
  for (const dir of [profile, importSource]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  const state = { active: true, held: false, generation: 0, after: undefined as ((step: string) => void) | undefined };
  const occupancy = await admitHostProfile(profile, root, standalone ? undefined : {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.equal(lease === null, standalone);
  const assertWritable = () => { assert.equal(state.held, false); lease?.assertCurrent(); };
  const taskWriteAdmission = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.generation, assertWritable };
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const signed = new WeakSet<DocumentRegistration>();
  const standaloneConfirmation = standalone ? createWave4ConfirmationsWiring({
    current: () => !!getCurrentDbClientSnapshot(),
    bindConfirmations: confirmations => confirmations,
    registerSessionWindow: () => { throw new Error('No profile handover owner'); },
    groupRooms: { profile, realm: () => 'cn', admission: () => null, groupEntry: () => null },
    admission: taskWriteAdmission, lease: () => null, readOwnerStamp: getActiveDataOwnerPushStamp,
  }) : null;
  const controllers = standaloneConfirmation?.confirmations ?? createHostConfirmations({
    current: () => !!getCurrentDbClientSnapshot(),
    onRegistered(registration, proof) {
      assert.ok(proof.connectionGeneration > 0);
      assert.ok(['main', 'secondary'].includes(proof.windowRole));
      signed.add(registration);
    },
  });
  db.exec(schemaSQL);
  db.exec(`CREATE TABLE daily_token_attribution(day,provider,billing_source,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);
    CREATE TABLE auxiliary_usage_receipts(day,recorded_at,provider_id,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);
    INSERT INTO token_reporting_first_day VALUES('example','plan','auto','old',1,1,0,0)`);
  db.exec("ALTER TABLE token_reporting_first_day ADD harness text DEFAULT 'unknown' NOT NULL");
  db.prepare("INSERT INTO token_reporting_window VALUES(1,?,'2026-01-01',1)").run(baseline);
  const generation = () => db.prepare('SELECT generation FROM token_reporting_window').pluck().get();
  const days = () => db.prepare('SELECT count(*) FROM token_reporting_first_day').pluck().get();
  const grants = join(profile, TOKEN_GRANTS_FILE);
  fs.writeFileSync(grants, '{"old":true}');
  const read = () => fs.readFileSync(grants, 'utf8');
  const settings = join(profile, 'analytics-settings.json');
  fs.writeFileSync(settings, JSON.stringify({ privacyConsentAccepted: true }));
  const instanceId = randomUUID(), token = randomUUID();
  const docs = new WeakMap<DocumentRegistration, MediaDocument>();
  const calls: string[] = [];
  const originalEndpoint = process.env.CINDY_HOST_ENDPOINT_DIR;
  process.env.CINDY_HOST_ENDPOINT_DIR = root;
  cleanup.push(() => {
    if (originalEndpoint === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = originalEndpoint;
  });
  fs.writeFileSync(join(root, 'endpoint.json'), JSON.stringify({
    authApiBaseUrl: 'https://synthetic.invalid', modelAccessApiBaseUrl: 'https://synthetic.invalid',
  }));
  const sink = { received: 0, beforeDispatch: () => {} };
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, dispatch: () => void) => {
    sink.beforeDispatch();
    dispatch();
    assert.equal(url, 'https://synthetic.invalid/api/model-access/product-token-usage');
    assert.ok(new Headers(init.headers).has('authorization'));
    assert.ok(typeof init.body === 'string' && !init.body.includes('secret') && JSON.parse(init.body).cells.length);
    assert.equal(init.body.includes(token), false);
    assert.equal(init.body.includes(accountKey), false);
    sink.received++;
    return Response.json({ accepted: true });
  });
  const account: { authenticated: boolean; realm: 'cn' | 'global' } = { authenticated: true, realm: 'cn' };
  const accountUser = { id: 'A' };
  const wired = wireAnalytics({
    account, accountUser, currentSessionToken: token,
    serverApi: createHostServerApi({ token: () => token, locale: () => 'en',
      refresh: async () => assert.fail(), invalidate: async () => assert.fail() }),
    admission: lease, profileDir: profile, taskWriteAdmission,
    captureWave4(ctx) {
      if (!lease) return null;
      const scope = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      if (!scope) return null;
      const { registration } = scope;
      assert.ok(signed.has(registration));
      const document = docs.get(registration) ?? { identity: registration, generation: 1, signal: registration.signal,
        documentId: registration.document, owner, assertCurrent: () => registration.signal.throwIfAborted() };
      docs.set(registration, document);
      return { scope: { ...scope, document, assertBeforeCommit() { scope.assertCurrent(); lease.assertCurrent(); } } };
    },
  });
  const bindings = analyticsPreferencesFamily.bind({
    async analyticsPreference(ctx: HostIpcHandlerContext, reset: boolean, body: unknown) {
      const { step } = body as { step: string };
      calls.push(step);
      const result = await wired.analyticsPreference(ctx, reset, body);
      state.after?.(step);
      return result;
    },
  });
  const entries = HOST_IPC_ENTRIES.filter(entry => entry.channel in bindings);
  assert.equal(entries.length, 2);
  const route = createHostIpcRoute({ instanceId, entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable, ...(now ? { now } : {}) });
  const child = fork(new URL('./analyticsNative.fixture.ts', import.meta.url), [], {
    execArgv: ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs'],
  });
  const exited = once(child, 'exit');
  cleanup.push(async () => {
    if (child.connected) child.send('quit');
    const [code] = await exited;
    assert.equal(code, 0);
  });
  async function receive() {
    return Promise.race([once(child, 'message').then(([value]) => value), exited.then(() => { throw new Error('Native process exited'); })]);
  }
  const { key, pid } = await receive();
  assert.notEqual(process.pid, pid);
  const nativeWindowPublicKey = createPublicKey(key);
  const windowKey = createHostWindowKeyBinding(standalone ? undefined : nativeWindowPublicKey);
  const server = createHostServer({
    instanceId, token, nativeWindowPublicKey: windowKey.read, bindNativeWindowKey: windowKey.bind, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (id: string, deliver: typeof send) => disconnect.registerDocument(id, owner, deliver),
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    if (standaloneConfirmation) standaloneConfirmation.close();
    else controllers.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  child.send({ base, owner, instanceId, token, profile, standalone });
  assert.equal(await receive(), 'ready');
  const send = async (op: string): Promise<Reply> => {
    child.send(op);
    return receive();
  };
  return { send, calls, sink, state, generation, days, read, setting: () => JSON.parse(fs.readFileSync(settings, 'utf8')),
    add: () => db.prepare("INSERT INTO daily_token_attribution VALUES(?,'xd','cindy-ai','auto','cc',500,20,0,0)").run(new Date().toISOString().slice(0, 10)),
    spend: () => db.exec('UPDATE daily_token_attribution SET input_tokens = input_tokens + 400'),
    account, accountUser,
    async seedLegacyGrant() {
      const entry = await enrollTokenReporting(client, assertWritable);
      const grant = { ...entry.legacy, account: entry.account };
      const install = (key: string) => fs.writeFileSync(grants, JSON.stringify({ [key]: grant }));
      install(accountKey);
      return install;
    },
    hold() { state.held = true; state.generation++; } };
}

test('standalone attached desktop saves statistics preferences after a background request opens the window', async t => {
  const f = await fixture(t, { standalone: true });
  assert.deepEqual(await f.send('disable'), { ok: true, sends: 0, published: 1, armed: 0 });
  assert.deepEqual([f.read(), f.generation(), f.days(), f.setting().analyticsEnabled], ['{}', undefined, 0, false]);
  assert.deepEqual(await f.send('enable'), { ok: true, sends: 0, published: 2, armed: 0 });
  assert.equal(f.setting().analyticsEnabled, true);
  assert.deepEqual(await f.send('reset'), { ok: true, sends: 0, published: 3, armed: 0 });
  assert.equal(f.setting().analyticsEnabled, undefined);
  assert.equal(f.sink.received, 0);

  f.state.after = step => { if (step === 'apply') f.hold(); };
  assert.equal((await f.send('disable')).ok, false);
  assert.equal(f.setting().analyticsEnabled, undefined);
});

test('analytics process signs three stages, serializes timer reentry and revokes both tables', async t => {
  const f = await fixture(t);
  assert.equal((await f.send('failed')).ok, false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.send('disable'), { ok: true, sends: 0, published: 1, armed: 0 });
  assert.deepEqual(f.calls, ['drain', 'apply', 'apply', 'finish']);
  assert.deepEqual([f.read(), f.generation(), f.days(), f.setting().analyticsEnabled], ['{}', undefined, 0, false]);
  assert.equal((await f.send('replay')).ok, false);
  assert.equal((await f.send('cross')).ok, false);
  assert.equal((await f.send('tick')).sends, 0);
  assert.deepEqual(await f.send('reset'), { ok: true, sends: 0, published: 2, armed: 1 });
  assert.equal(f.setting().analyticsEnabled, undefined);
  assert.ok(f.generation());
  f.add();
  assert.equal((await f.send('tick')).sends, 1);
  assert.equal((await f.send('tick')).sends, 1);
  const disabled = await f.send('disable');
  assert.equal(disabled.ok, true);
  assert.equal(disabled.armed, 0);
  assert.equal((await f.send('tick')).sends, 1);
  assert.deepEqual([f.read(), f.generation(), f.days()], ['{}', undefined, 0]);
  assert.equal(f.sink.received, 1);
  assert.equal((await f.send('enable')).armed, 1);
  f.spend();
  f.state.after = step => { if (step === 'batch') f.hold(); };
  assert.equal((await f.send('tick')).sends, 1);
  assert.equal(f.calls.at(-1), 'batch');
  const count = f.calls.length;
  assert.equal((await f.send('tick')).sends, 1);
  assert.equal(f.calls.length, count);
  assert.equal(f.sink.received, 1);
});

test('analytics revocation at the authenticated dispatch boundary blocks the sender and acknowledgment', async t => {
  const f = await fixture(t);
  assert.equal((await f.send('disable')).ok, true);
  assert.equal((await f.send('enable')).armed, 1);
  f.add();
  const before = f.read();
  let attempts = 0;
  f.sink.beforeDispatch = () => { attempts++; f.hold(); };
  assert.equal((await f.send('tick')).sends, 0);
  assert.equal(attempts, 1);
  assert.equal(f.sink.received, 0);
  assert.equal(f.read(), before);
  assert.equal((await f.send('tick')).sends, 0);
  assert.equal(attempts, 1);
});

for (const event of ['close', 'disconnect', 'hold', 'generation', 'account', 'late-hold', 'late-switch', 'late-close', 'late-disconnect']) {
  test('analytics process checks original document and admission at ' + event, async t => {
    const f = await fixture(t);
    const late = event.startsWith('late');
    f.state.after = step => {
      if (step !== (late ? 'finish' : 'apply')) return;
      if (event === 'hold' || event === 'late-hold') f.hold();
      if (event === 'generation') f.state.generation++;
      if (event === 'account' || event === 'late-switch') commitVolatileAppSession('cloud', 'B', true);
    };
    const result = await f.send(event);
    assert.deepEqual(f.calls, ['close', 'disconnect', 'hold', 'account'].includes(event) ? ['drain', 'apply'] : ['drain', 'apply', 'finish']);
    assert.equal(result.ok, event === 'late-hold');
    assert.equal(result.published, Number(result.ok || event === 'late-close' || event === 'late-disconnect'));
    assert.equal(result.armed, 0);
    assert.equal(f.generation(), late ? undefined : baseline);
    assert.equal(f.read(), late ? '{}' : '{"old":true}');
    assert.equal(f.setting().analyticsEnabled, late ? false : undefined);
  });
}

test('legacy reporting index reuses the original window and revocation ends all later uploads', async t => {
  const f = await fixture(t);
  await f.seedLegacyGrant();
  const original = f.read(), generation = f.generation();
  assert.ok(generation);
  assert.equal((await f.send('reset')).armed, 1);
  assert.equal(f.generation(), generation);
  assert.equal(f.read(), original);
  f.add();
  assert.equal((await f.send('tick')).sends, 1);
  assert.equal(f.sink.received, 1);
  assert.deepEqual(Object.keys(JSON.parse(f.read())), [accountKey]);
  const disabled = await f.send('disable');
  assert.equal(disabled.ok, true);
  assert.equal(disabled.armed, 0);
  f.spend();
  assert.equal((await f.send('tick')).sends, 1);
  assert.equal(f.sink.received, 1);
  assert.deepEqual([f.read(), f.generation(), f.days()], ['{}', undefined, 0]);
});

test('revocation clears grants and reporting window when client clock leads host by 15ms', async t => {
  const f = await fixture(t, { now: () => Date.now() - 15 });
  await f.seedLegacyGrant();
  const enabled = await f.send('reset');
  assert.equal(enabled.ok, true);
  assert.equal(enabled.armed, 1);
  f.add();
  assert.equal((await f.send('tick')).sends, 1);
  assert.equal(f.sink.received, 1);
  const disabled = await f.send('disable');
  assert.equal(disabled.ok, true);
  assert.equal(disabled.armed, 0);
  f.spend();
  assert.equal((await f.send('tick')).sends, 1);
  assert.equal(f.sink.received, 1);
  assert.deepEqual([f.read(), f.generation(), f.days(), f.setting().analyticsEnabled], ['{}', undefined, 0, false]);
});

for (const change of ['other-member-record', 'other-realm-record', 'member', 'realm'] as const) {
  test('legacy reporting index refuses misplaced grants and authority changes: ' + change, async t => {
    const f = await fixture(t);
    const install = await f.seedLegacyGrant();
    assert.equal((await f.send('enable')).armed, 1);
    f.add();
    if (change === 'other-member-record') install(otherMemberKey);
    if (change === 'other-realm-record') install(otherRealmKey);
    if (change === 'member') f.accountUser.id = 'B';
    if (change === 'realm') f.account.realm = 'global';
    const original = f.read();
    assert.equal((await f.send('tick')).sends, 0);
    assert.equal(f.calls.at(-1), 'batch');
    assert.equal(f.sink.received, 0);
    assert.equal(f.read(), original);
  });
}
