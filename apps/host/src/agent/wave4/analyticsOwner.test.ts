import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createAnalyticsSettingsWriter } from '../../../../desktop/src/main/analyticsSettingsCore.js';
import { reportingWindowId, type TokenEnrollment } from '../../../../desktop/src/main/product-token-usage/enrollmentCore.js';
import { TOKEN_GRANTS_FILE } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { analyticsFamily } from '../../assembly/analytics.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createAnalyticsOwner, type AnalyticsOwnerPorts } from './analyticsOwner.js';

const channel = 'analytics:owner-test';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};

const baseline = 'a'.repeat(64);
const schemaSQL = fs.readFileSync(new URL('../../../../desktop/drizzle/0155_account_usage_first_day.sql', import.meta.url), 'utf8');
type Hook = () => void;
async function fixture(t: TestContext, anonymous = false) {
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

  const state = {
    active: true, held: false, generation: 0, device: false, baseline: null as unknown,
    bad: '', permission: undefined as boolean | undefined, peer: '', queued: undefined as Hook | undefined,
    completed: undefined as Hook | undefined, applied: undefined as Hook | undefined, finished: undefined as Hook | undefined,
    step: undefined as ((step: string) => void | Promise<void>) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission; assert.ok(lease);
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession(anonymous ? 'signed-out' : 'cloud', anonymous ? null : 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = anonymous ? root : ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  if (!anonymous) setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });

  db.exec(schemaSQL);
  db.exec(`CREATE TABLE daily_token_attribution(day,provider,billing_source,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);
    CREATE TABLE auxiliary_usage_receipts(day,recorded_at,provider_id,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);
    INSERT INTO token_reporting_first_day VALUES('example','plan','auto','old',1,1,0,0)`);
  db.prepare("INSERT INTO token_reporting_window VALUES(1,?,'2026-01-01',1)").run(baseline);
  const generation = () => db.prepare('SELECT generation FROM token_reporting_window').pluck().get();
  const days = () => db.prepare('SELECT count(*) FROM token_reporting_first_day').pluck().get();
  const grants = join(profile, TOKEN_GRANTS_FILE);
  fs.writeFileSync(grants, '{"old":true}');
  const read = () => fs.readFileSync(grants, 'utf8');
  const settings = { privacyConsentAccepted: !anonymous, analyticsEnabled: true, analyticsEnabledCustomized: false,
    allowed: !anonymous, legalTermsUpdateRequired: anonymous };
  const calls: Array<{ step: string; ticket: string; peer: string }> = [];
  const commits: string[] = [], checks: Hook[] = [];
  const writer = createAnalyticsSettingsWriter({
    persist: write => write(), revoke: () => commits.push('interrupt'),
    set(enabled) { settings.analyticsEnabled = enabled; settings.analyticsEnabledCustomized = true; },
    reset() { settings.analyticsEnabled = true; settings.analyticsEnabledCustomized = false; },
    acceptPrivacy() { settings.privacyConsentAccepted = true; commits.push('privacy'); },
    acceptTerms() { settings.legalTermsUpdateRequired = false; commits.push('terms'); },
    apply() { settings.allowed = settings.privacyConsentAccepted && settings.analyticsEnabled; },
    read: () => ({ ...settings }),
  });
  const login = new WeakMap<HostIpcHandlerContext, DocumentRegistration>();
  const ports: AnalyticsOwnerPorts = {
    authority: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => state.generation, assertWritable: lease.assertCurrent },
    nativeInstance: randomUUID(), admission: () => lease,
    captureDocument: (ctx, guard) => controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, guard),
    signedOutDocument: ctx => login.get(ctx) ?? null,
    peer: registration => state.peer || 'native-' + registration.document,
    analyticsReporter: {
      version: () => '1.0', allowed: () => state.permission ?? settings.allowed,
      async call(peer, op, signal, check) {
        const { step, ticket, action } = op as Record<string, string>;
        calls.push({ step, ticket, peer }); checks.push(check);
        await state.step?.(step);
        signal.throwIfAborted();
        check();
        const ack = step === state.bad ? 'wrong' : ticket;
        if (step === 'drain') return ack;
        if (step === 'apply') {
          writer(action === 'accept' || action === 'reset' ? action : action === 'enable');
          state.applied?.();
          return { ticket: ack, baseline: state.baseline };
        }
        assert.equal(step, 'finish');
        if (action === 'disable') assert.deepEqual([read(), generation(), days()], ['{}', undefined, 0]);
        if (state.baseline === 'new') {
          assert.equal(generation(), reportingWindowId((op.enrollment as TokenEnrollment).account.secret));
          assert.equal(days(), 0);
        } else assert.equal(op.enrollment, undefined);
        commits.push('finish'); state.finished?.();
        return { ticket: ack, settings: { ...settings, ...(state.bad === 'payload' && { allowed: 1 }), extra: 'private' } };
      },
    },
  };
  const api = createAnalyticsOwner(ports);
  const family = analyticsFamily.bind({ localDbAdmission: ports.authority, analyticsReporter: ports.analyticsReporter, analyticsOwner: api });
  const methods = { consentAccept: family['analytics:consent-accept'], resetEnabled: family['analytics:settings-reset-enabled'],
    setEnabled: family['analytics:settings-set-enabled'] };
  function beforeLogin() {
    const life = new AbortController(), replies: Array<() => boolean> = [];
    const ctx: HostIpcHandlerContext = {
      owner, signal: life.signal, caller: 'local', nativeHostInstance: ports.nativeInstance, callerDocument: randomUUID(),
      assertCallerAuthorized: () => life.signal.throwIfAborted(), registerReplyCheck: fn => replies.push(fn),
      onReplyFinished: fn => life.signal.addEventListener('abort', fn),
    };
    login.set(ctx, { owner, document: ctx.callerDocument!, connection: Symbol(), signal: life.signal });
    return { ctx, replies, life };
  }
  const token = randomUUID(), instanceId = ports.nativeInstance;
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const [name, ...params] = args[0] as [keyof typeof api, ...unknown[]];
      const invoke = () => methods[name](params, ctx);
      const pending = state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'remote', channel }, invoke) : invoke();
      state.queued?.();
      const receipt = await pending;
      state.completed?.();
      return receipt;
    } },
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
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
    controllers.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window() {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: () => assert.fail('Unexpected event'),
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object, extra = {}) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      document,
      withoutStream: () => post(channel, { documentTicket: opened.result, args: [['consentAccept']] },
        { 'x-cindy-model-connection': randomUUID() }),
      call: (action: keyof typeof api, ...params: unknown[]) => post(channel, { documentTicket: opened.result, args: [[action, ...params]] }),
    };
  }
  return { client, api, state, calls, commits, checks, settings, occupancy, login, controllers, window, beforeLogin, read, generation,
    steps: () => calls.map(c => c.step), hold() { state.held = true; state.generation++; } };
}

test('two windows serialize three actions with host tickets and original peers', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), queued = Promise.withResolvers<void>();
  f.state.step = async step => { if (step === 'drain') { started.resolve(); await resume.promise; } };
  f.state.baseline = 'new';
  const first = a.call('consentAccept');
  await started.promise;
  f.state.queued = queued.resolve;
  const second = b.call('resetEnabled');
  await queued.promise;
  assert.deepEqual(f.steps(), ['drain']);
  resume.resolve();
  for (const response of await Promise.all([first, second])) assert.deepEqual(response.result, f.settings, JSON.stringify(response));
  f.state.baseline = f.generation();
  assert.deepEqual((await a.call('setEnabled', true)).result, f.settings);
  assert.equal(f.generation(), f.state.baseline);
  for (const check of f.checks) assert.throws(check);
  assert.equal(new Set(f.calls.map(c => c.ticket)).size, 3);
  for (const [index, win] of [a,b,a].entries()) {
    const start = index * 3;
    const ticket = f.calls[start].ticket;
    assert.match(ticket, /^[0-9a-f-]{36}$/);
    assert.deepEqual(f.calls.slice(start, start + 3), ['drain','apply','finish'].map(step => ({ step, ticket, peer: 'native-' + win.document })));
  }
});

test('disable clears pinned grants and deletes both SQLite rows before finish', async t => {
  const f = await fixture(t), a = await f.window();
  const result = await a.call('setEnabled', false);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.deepEqual(result.result, f.settings);
  assert.equal(f.read(), '{}');
  assert.equal(f.generation(), undefined);
  assert.deepEqual(f.steps(), ['drain','apply','finish']);
});

test('prelogin consent records privacy and terms with no current database', async t => {
  const f = await fixture(t, true), { ctx, replies } = f.beforeLogin();
  assert.equal(getCurrentDbClientSnapshot(), null);
  assert.deepEqual(await f.api.consentAccept(ctx), f.settings);
  assert.deepEqual(f.commits, ['privacy','terms','finish']);
  for (const check of f.checks) assert.throws(check);
  assert.equal(f.generation(), baseline);
  f.hold();
  assert.equal(replies[0](), true);
  f.login.delete(ctx);
  assert.equal(replies[0](), false);
});

test('renderer cannot supply peer or ticket or coerce enabled', async t => {
  const f = await fixture(t), a = await f.window();
  const forged = { peer: 'other', ticket: 'client' };
  for (const action of ['consentAccept','resetEnabled','setEnabled'] as const) {
    const result = await a.call(action, ...(action === 'setEnabled' ? [true, forged] : [forged]));
    assert.equal(result.error?.code, 'INVALID_PARAMS');
  }
  for (const bad of [forged, 0, 1, 'false', null]) assert.equal((await a.call('setEnabled', bad)).error?.code, 'INVALID_PARAMS');
  assert.equal((await a.withoutStream()).ok, false);
  f.state.device = true;
  assert.equal((await a.call('consentAccept')).ok, false);
  assert.deepEqual(f.steps(), []);
});

test('prelogin rejects other writes, absent registration and stale native instance', async t => {
  const f = await fixture(t, true), { ctx } = f.beforeLogin();
  await assert.rejects(f.api.resetEnabled(ctx));
  await assert.rejects(f.api.setEnabled(ctx, false));
  const other = { ...ctx, nativeHostInstance: 'other' };
  f.login.set(other, f.login.get(ctx)!);
  await assert.rejects(f.api.consentAccept(other));
  await assert.rejects(f.api.consentAccept({ ...ctx }));
  f.login.set(ctx, { ...f.login.get(ctx)!, document: 'other' });
  await assert.rejects(f.api.consentAccept(ctx));
  assert.deepEqual(f.steps(), []);
});

test('prelogin rechecks registration identity between drain and apply', async t => {
  const f = await fixture(t, true), { ctx } = f.beforeLogin();
  f.state.step = async () => { f.login.set(ctx, { ...f.login.get(ctx)! }); };
  await assert.rejects(f.api.consentAccept(ctx));
  assert.deepEqual(f.steps(), ['drain']);
});

test('prelogin cannot enroll an account or resume an interrupted operation', async t => {
  const f = await fixture(t, true), { ctx, life } = f.beforeLogin();
  f.state.baseline = 'new';
  await assert.rejects(f.api.consentAccept(ctx));
  f.state.step = async () => { life.abort(); };
  await assert.rejects(f.api.consentAccept(ctx));
  assert.deepEqual(f.steps(), ['drain','apply','drain']);
  assert.equal(f.generation(), baseline);
});

for (const bad of ['drain','apply','finish','payload']) test('rejects wrong receipt at ' + bad, async t => {
  const f = await fixture(t), a = await f.window();
  f.state.bad = bad;
  assert.equal((await a.call('setEnabled', false)).ok, false);
  assert.deepEqual(f.steps(), ['drain','apply','finish'].slice(0, bad === 'drain' ? 1 : bad === 'apply' ? 2 : 3));
  if (bad === 'apply' || bad === 'drain') assert.equal(f.generation(), baseline);
});

for (const kind of ['unknown','tampered','disable','permission','bypass']) test('invalid baseline or permission ' + kind, async t => {
  const f = await fixture(t), a = await f.window();
  f.state.baseline = kind === 'unknown' ? 'unknown' : kind === 'tampered' ? 'b'.repeat(64) : kind === 'bypass' ? null : 'new';
  if (kind === 'permission') f.state.permission = false;
  if (kind === 'bypass') f.state.permission = true;
  const result = await a.call('setEnabled', kind !== 'disable' && kind !== 'bypass');
  assert.equal(result.ok, false);
  assert.deepEqual(f.steps(), ['drain','apply']);
  assert.equal(f.generation(), baseline);
  assert.equal(f.read(), '{"old":true}');
});

function invalidations(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    hold: f.hold, generation: () => f.state.generation++,
    owner: () => commitVolatileAppSession('cloud', 'B', true),
    epoch: () => commitVolatileAppSession('cloud', 'A', true),
    lease: () => f.occupancy.release(),
    database: () => setCurrentDbClient(f.client, 'A'),
    document: () => f.controllers.retireDocuments(),
    peer: () => { f.state.peer = 'changed'; },
  };
}
for (const fault of ['hold','generation','owner','epoch','lease','database','document','peer'] as const) {
  test('queued change prevents dispatch ' + fault, async t => {
    const f = await fixture(t), a = await f.window();
    f.state.queued = invalidations(f)[fault];
    assert.equal((await a.call('setEnabled', false)).ok, false);
    assert.deepEqual(f.steps(), []);
    assert.equal(f.generation(), baseline);
    assert.equal(f.read(), '{"old":true}');
  });

  test('after finish delivers only to original window ' + fault, async t => {
    const f = await fixture(t), a = await f.window();
    f.state.completed = invalidations(f)[fault];
    const result = await a.call('setEnabled', false);
    assert.deepEqual(f.steps(), ['drain','apply','finish']);
    assert.equal(f.generation(), undefined);
    if (fault === 'hold' || fault === 'generation') assert.deepEqual(result.result, f.settings);
    else assert.equal(result.ok, false);
  });
}

test('finish receipt survives a hold at reporter commit', async t => {
  const f = await fixture(t), a = await f.window();
  f.state.finished = () => { f.hold(); f.state.permission = false; };
  const result = await a.call('resetEnabled');
  assert.equal(f.state.held, true);
  assert.deepEqual(result.result, f.settings);
  assert.deepEqual(f.steps(), ['drain','apply','finish']);
});

test('timeout interrupts a nonresponsive reporter without retrying', async t => {
  const f = await fixture(t, true), { ctx } = f.beforeLogin();
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  f.state.step = async () => { timeout.abort(); await new Promise<never>(() => {}); };
  await assert.rejects(f.api.consentAccept(ctx));
  assert.deepEqual(f.steps(), ['drain']);
});

test('withdrawal after apply stops finish and does not replay', async t => {
  const f = await fixture(t), a = await f.window();
  f.state.applied = f.hold;
  assert.equal((await a.call('setEnabled', false)).ok, false);
  assert.deepEqual(f.steps(), ['drain','apply']);
  assert.equal(f.generation(), baseline);
  assert.equal(f.read(), '{"old":true}');
});

test('cancelled apply cannot finish or leak authority to a later request', async t => {
  const f = await fixture(t, true), a = f.beforeLogin(), b = f.beforeLogin();
  f.state.applied = () => a.life.abort();
  await assert.rejects(f.api.consentAccept(a.ctx));
  assert.deepEqual(f.steps(), ['drain','apply']);
  f.state.applied = undefined;
  assert.deepEqual(await f.api.consentAccept(b.ctx), f.settings);
  assert.deepEqual(f.steps(), ['drain','apply','drain','apply','finish']);
  assert.notEqual(f.calls[0].ticket, f.calls[2].ticket);
});

test('database owned by another account is not a valid baseline source', async t => {
  const f = await fixture(t), a = await f.window();
  setCurrentDbClient(f.client, 'B');
  assert.equal((await a.call('consentAccept')).ok, false);
  assert.deepEqual(f.steps(), []);
});
