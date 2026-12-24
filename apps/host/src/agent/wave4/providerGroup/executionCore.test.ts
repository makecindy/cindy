import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { createParityServer, PARITY_ENDPOINT } from '../../../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { hostOutbound } from '../../../outbound.mjs';
import { createHostServerApi } from '../../../server-api.js';
import { sharingPolicySource } from '../../../test-support/received-shares.js';
import { createProviderGuestCatalog } from '../providerGuestCatalog.js';
import { getActiveDataOwnerPushStamp, getDataOwnerLifetime, activeOwnerScopeKey, isAppSessionBoundaryPending, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { eq } from 'drizzle-orm';
import type { InvokeResultPayload } from '@cindy/device-link';
import { createAvailabilityPolicy } from '../../../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { sessions } from '../../../../../desktop/src/main/localDb/schema.js';
import { readProviderGroupCooling } from '../../../../../desktop/src/main/provider-group/coolingStore.js';
import { readProviderGroupSessionRow } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { apiKeyPoolMembers, saveApiKeyPoolMembers } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { defaultPool, readAccountBinding, updatePool, writeAccountBindings } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import { LOCAL, MINI, MINI_KEY, claude, claudeUsage, minicomputer } from '../../../test-support/provider-group-fixture.js';
import { createHostSubscriptionFastPolicies } from '../../codex-runtime.js';
import { createHostProviderGroupRuntime } from '../../provider-group-runtime.js';
import { createHostProviderExecutionCheck } from '../../send-preflight.js';
import { createProviderExecutionCore, type ProviderExecutionPorts, type ExecutionTurn } from './executionCore.js';

async function openProfile(ownerId = 'owner-a') {
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'pg-execution-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout(), vecPath = process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath;
  configureSqliteVecExtPath(vecPath);
  let held = () => false;
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => held());
  const lease = occupancy.admission!;
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: vecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const setDb = (nextOwner = ownerId) => setCurrentDbClient(db, nextOwner);
  setDb();
  return {
    db, profile, lease, ownerId, setDb, release: occupancy.release, watch(check: () => boolean) { held = check; },
    async close() {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
      commitVolatileAppSession('signed-out', null, true);
      clearCurrentDbClient();
      await db.dispose();
      opened.db.close();
      occupancy.release();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

const channel = 'maker:send';
const accepted = (result: string) => ({ kind: 'completed' as const, result });
const limited = { kind: 'not-started' as const, error: Object.assign(new Error('quota'), { sdkError: 'rate_limit' }) };

const codex = { id: 'openai', name: 'OpenAI', source: 'builtin', connected: true, remoteInvocationEnabled: true,
  agents: ['codex'], auth: { method: 'oauth', native: 'codex' }, routing: { codex: {} },
  models: { codex: [{ id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null }] },
} as unknown as ReturnType<typeof claude>;

const SHARE = { ...LOCAL, key: 'share:a:anthropic', kind: 'share', agentDeviceId: 'share:a' } as const;

function attachGuest(t: TestContext, state: { generation: number; held: boolean; lease: boolean }) {
  const upstream = createParityServer(), policy = sharingPolicySource(), docs = createRequestDocumentRegistry();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, before?: () => void) => {
    before?.();
    return upstream.fetch(url, init);
  });
  const service = createProviderGuestCatalog({
    lifetime: new AbortController().signal, holdGeneration: () => state.generation,
    sessionControl: { profile: host.profile, current: () => state.lease ? host.lease : null },
    captureDocument: docs.capture,
    received: {
      serverApi: createHostServerApi({ token: () => 'fixture', refresh: async () => false,
        invalidate: async () => assert.fail('unexpected invalidation'), locale: () => 'en' }),
      authRealm: () => 'global', ownerPushStamp: getActiveDataOwnerPushStamp, endpoint: () => PARITY_ENDPOINT,
      authorityOwnerKey: activeOwnerScopeKey, ownerScopeKey: activeOwnerScopeKey, ownerLifetime: getDataOwnerLifetime,
      shareOwnerKey: activeOwnerScopeKey, isAuthenticated: () => !!getActiveDataOwnerPushStamp().dataOwnerId,
      isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: () => state.held,
      encryptedSharing: () => policy.encrypted, sharingPolicyGeneration: () => policy.generation,
    },
    invokeShare: async () => assert.fail('unexpected share invocation'), changed: () => assert.fail('unexpected change'),
  });
  t.after(service.close);
  async function openWindow() {
    const doc = new AbortController();
    const ctx = { caller: 'local' as const, callerDocument: 'window', owner: getActiveDataOwnerPushStamp(),
      signal: doc.signal, registerReplyCheck() {}, onReplyFinished() {}, assertCallerAuthorized: () => doc.signal.throwIfAborted() };
    docs.bindAuthenticatedRequest(ctx, { document: ctx.callerDocument, connection: Symbol(), owner: ctx.owner, signal: doc.signal });
    await service['maker:provider-share:received-catalogs']([{ includeCatalog: false }], ctx);
    return doc;
  }
  return { service, policy, openWindow, upstream };
}

async function fixture(t: TestContext, mixed = false, withGuest = false) {
  const id = 'turn-' + crypto.randomUUID(), ownerId = 'owner-' + id;
  configureHostOwner({ userDataDir: host.profile, ownerId, mode: 'cloud' });
  host.setDb(ownerId);
  const db = host.db.drizzle;
  const state = {
    subscriptions: 0, held: false, generation: 0, writer: true, peerEpoch: 0, authorized: true, sources: [] as unknown[], active: true, lease: true,
    releases: 0, accounts: 0, failures: 0, successes: 0, usage: 0, ready: true, running: 0,
    beforeReserve: () => {}, reply: () => false as boolean,
  };
  host.watch(() => state.held);
  t.after(() => {
    host.watch(() => false);
    configureHostOwner({ userDataDir: host.profile, ownerId: host.ownerId, mode: 'cloud' });
    host.setDb();
  });
  const providerId = mixed ? 'openai' : 'anthropic';
  await db.insert(sessions).values({
    id, title: id, workingDir: host.profile, status: 'active', createdAt: 1, updatedAt: 1, providerId,
    agentKind: mixed ? 'codex' : 'cc', model: mixed ? 'gpt-4.1-mini' : 'claude-fable-5-2',
  });
  const { groupStorage: storage } = createHostSubscriptionFastPolicies(createAvailabilityPolicy(async () => assert.fail('unexpected share')));
  const shared = withGuest ? attachGuest(t, state) : undefined;
  if (mixed) {
    await updatePool('openai', () => defaultPool());
    await saveApiKeyPoolMembers(providerId, [{ connectionId: 'work-key' }], host.lease.assertCurrent);
  } else {
    await storage.groups.writeProviderGroup(providerId, { members: [LOCAL, shared ? SHARE : MINI], autoSwitch: true });
  }
  const link = {
    async invokeRemoteWorker(peer: string, name: string, args: unknown[], check?: () => void) {
      check?.();
      assert.equal(peer, 'mini');
      if (mixed && name === 'maker:provider:list') return { ok: true as const, result: { providers: [codex] } };
      return minicomputer(name, args) as InvokeResultPayload;
    },
    async listAccountDevices() {
      return { devices: [{ deviceId: 'mini', name: 'Mini', platform: 'darwin', appVersion: '9.9.9', lastSeenAt: new Date().toISOString(),
        online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }] };
    },
    getRemoteLinkCloseEpoch: () => state.peerEpoch,
    onRemoteLinkClosed: () => () => {}, onRemotePushChannel: () => () => {},
  };
  const ports: ProviderExecutionPorts = {
    profileDir: host.profile, admission: () => state.lease ? host.lease : null, held: () => state.held,
    holdGeneration: () => state.generation, assertExclusiveWriter: () => { if (!state.writer) throw new Error('writer lost'); },
    assertDeviceAuthorized(peer, command, sessionId, source) {
      state.sources.push(source);
      if (!state.authorized || peer !== 'controller' || command !== channel || sessionId !== id) throw new Error('device revoked');
    },
    subscriptions: {
      onSubscriptionAccountsChanged: () => { state.subscriptions++; return () => { state.subscriptions--; }; },
      readSubscriptionPoolScheduling: async () => null,
      readSubscriptionPoolModelAvailability: async () => null,
    },
    prepareGroup: async (_, check) => check(), isRunning: () => false, storage,
    createRuntime: input => createHostProviderGroupRuntime({
      ...input, receivedShares: shared?.service.receivedShares, pluginGroups: null, ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
      deviceLink: () => link, listLocalProviders: async () => [mixed ? codex : claude('anthropic')],
      localDeviceName: () => 'fixture', localAppVersion: () => '9.9.9', deviceLinkEndpoint: () => 'https://link.invalid',
      readSubscriptionPoolUsage: async () => undefined,
      usage: { localLoad: async () => new Map(), claude: async () => { state.usage++; return claudeUsage(10, 15); },
        codex: async () => null, codexRateLimits: async () => null },
    }),
    async reserveTarget(turn, route, check) {
      check();
      state.beforeReserve();
      if (!state.ready) return null;
      return {
        assertCurrent() { if (!state.ready) throw new Error('target lost'); },
        async persistRoute(beforeWrite) {
          beforeWrite();
          db.update(sessions).set({ providerId: route.providerId, agentDeviceId: route.agentDeviceId }).where(eq(sessions.id, turn.sessionId)).run();
        },
        release() { state.releases++; },
      };
    },
    async acquireAccount(pool, model, keys, control, opts, check) {
      check();
      assert.equal(control, false);
      assert.equal(opts.includeApiKeys, true);
      const key = apiKeyPoolMembers(pool)[0]!;
      const accountId = opts.accountId ?? (opts.exclude.has(key.id) ? 'default' : key.id);
      return {
        accountId, apiConnectionId: accountId === key.id ? key.connectionId : undefined,
        async bind(requested, guard) {
          assert.deepEqual(requested, keys);
          await writeAccountBindings(keys, 'openai', accountId, pool, guard);
        },
        assertDispatchable: selected => assert.equal(selected, model),
        running: value => { state.running += value ? 1 : -1; },
        release: () => { state.accounts++; }, observeFailure() { state.failures++; return true; }, observeSuccess() { state.successes++; },
      };
    },
  };
  const core = createProviderExecutionCore(ports);
  t.after(core.close);
  const abort = new AbortController();
  const row = async () => (await readProviderGroupSessionRow(db, id))!;
  const turn: ExecutionTurn = {
    sessionId: id, source: null, phase: 'first', signal: abort.signal, row: await row(),
    assertSessionCurrent() { if (!state.active) throw new Error('session changed'); },
    assertCallerCurrent() { if (!state.authorized) throw new Error('caller revoked'); },
    registerReplyCheck: check => { state.reply = check; },
  };
  const preflight = createHostProviderExecutionCheck({ hostProviderGroups: storage.groups, hostProviderBindings: storage.bindings });
  assert.throws(() => preflight(id, providerId), /UNSUPPORTED_CAPABILITY/);
  return { state, turn, core, row, ports, id, abort, shared, binding: () => storage.bindings.readProviderGroupBinding(id) };
}

test('one guest keeps local execution and directory consistent through policy changes and last window retirement', async t => {
  const { shared, core, turn, row, ports, binding, state } = await fixture(t, false, true);
  const { service, policy, openWindow, upstream } = shared!;
  const { directory } = core.runtime, shares = service.receivedShares;
  const group = ports.storage.groups.readProviderGroup('anthropic')!;
  async function verify(mode: 'inactive' | 'retained' | 'confirmed') {
    const live = mode === 'confirmed';
    if (binding()) await ports.storage.bindings.writeProviderGroupBinding(turn.sessionId, null, Date.now(), host.lease.assertCurrent);
    assert.equal(binding(), null);
    assert.equal(await core.execute({ ...turn, row: await row() }, async (route, send) => {
      send();
      return accepted(route.memberKey!);
    }), 'local');
    assert.equal(binding()?.memberKey, 'local');
    assert.equal(shares.state(), live ? 'confirmed' : 'unavailable');
    assert.deepEqual(shares.list().map(s => s.shareId), live ? ['a'] : []);
    assert.deepEqual(shares.list({ retainUnavailable: true }).map(s => s.shareId), mode === 'inactive' ? [] : ['a']);
    assert.equal(directory.memberLabel(SHARE), live ? 'Owner' : '');
    const candidates = await directory.listCandidates('anthropic', group);
    assert.deepEqual(candidates.map(c => [c.key, c.label, c.blocked]), [
      [MINI_KEY, 'Mini', undefined], ...(live ? [[SHARE.key, 'Owner', 'member']] : []),
    ]);
    if (!live) {
      const members = await directory.resolveMembers('anthropic', group);
      const shown = members.find(m => m.member.key === SHARE.key);
      assert.deepEqual([shown?.state, shown?.reason], ['offline', undefined], 'an unconfirmed share shows offline, not removed');
      assert.equal(await directory.probe(SHARE.agentDeviceId, SHARE.providerId, { agentKind: 'acp' }),
        mode === 'retained' ? 'offline' : 'unavailable');
    }
  }
  await verify('inactive');
  upstream.reply({ rows: ['a'] });
  service.start();
  await service.refresh();
  await verify('confirmed');
  const epoch = shares.accessEpoch('a');
  policy.set(true);
  await verify('retained');
  assert.ok(shares.accessEpoch('a') > epoch);
  policy.set(false);
  await verify('retained');
  assert.equal(upstream.hits, 1);
  upstream.reply({ rows: ['a'] });
  await service.refresh();
  await verify('confirmed');
  const doc = await openWindow();
  doc.abort();
  assert.equal(service.active(), false);
  await verify('inactive');
  upstream.reply({ rows: ['a'] });
  await openWindow();
  await verify('confirmed');
  assert.equal(upstream.hits, 3);
  state.lease = false;
  assert.throws(() => directory.memberLabel(SHARE));
  state.lease = true;
  configureHostOwner({ userDataDir: host.profile, ownerId: 'other', mode: 'cloud' });
  assert.throws(() => shares.list());
  assert.throws(() => shares.list({ retainUnavailable: true }));
});

test('first launch binds the selected member, continuation stays pinned and completed hold still delivers', async t => {
  const { core, turn, state, binding, row } = await fixture(t);
  assert.equal(await core.execute(turn, async (route, send) => {
    assert.equal(route.memberKey, 'local');
    assert.equal(binding()?.memberKey, route.memberKey);
    send();
    assert.throws(send);
    return accepted('first');
  }), 'first');
  assert.ok(state.usage > 0);
  assert.equal(core.runtime.router.running('anthropic', 'local'), 0);
  assert.equal(await core.execute({ ...turn, row: await row(), phase: 'continue' }, async (route, send) => {
    assert.equal(route.memberKey, 'local');
    send();
    state.held = true; state.generation++;
    return accepted('continued');
  }), 'continued');
  assert.equal(state.reply(), true);
  assert.equal(state.releases, 2);
  state.authorized = false;
  assert.equal(state.reply(), false);
});

test('explicit failed start cools local on disk and retries on the other computer only once', async t => {
  const { core, turn, state, binding, row } = await fixture(t);
  const attempts: string[] = [];
  let stale!: () => void;
  const result = await core.execute({ ...turn, phase: 'retry' }, async (route, send) => {
    attempts.push(route.memberKey!);
    if (route.memberKey === 'local') { stale = send; return limited; }
    assert.throws(stale);
    send();
    return accepted('switched');
  });
  assert.equal(result, 'switched');
  assert.deepEqual(attempts, ['local', MINI_KEY]);
  assert.equal(binding()?.memberKey, MINI_KEY);
  assert.equal((await row()).agentDeviceId, 'mini');
  assert.ok(readProviderGroupCooling().anthropic?.local);
  assert.ok(fs.statSync(ownerScopedUserDataPath('provider-group-cooling.json')).size > 0);
  assert.equal(state.releases, 2);
});

test('mixed pool switches API key to subscription and pins the native continuation', async t => {
  const { core, turn, state, id } = await fixture(t, true);
  const attempts: string[] = [];
  await core.execute(turn, async (route, send) => {
    assert.equal(state.running, 1);
    assert.equal(readAccountBinding('task:' + id, 'openai')?.accountId, route.accountId);
    attempts.push(route.apiConnectionId ?? route.accountId!);
    send();
    return route.apiConnectionId ? limited : accepted('ok');
  });
  assert.deepEqual(attempts, ['work-key', 'default']);
  assert.deepEqual([state.accounts, state.running, state.failures, state.successes], [2, 0, 1, 1]);
  host.db.drizzle.update(sessions).set({ sdkSessionId: 'thread' }).where(eq(sessions.id, id)).run();
  await core.execute({ ...turn, phase: 'continue', row: { ...turn.row, sdkSessionId: 'thread' } }, async (route, send) => {
    send(); assert.equal(route.accountId, 'default'); return accepted('continued');
  });
  assert.equal(readAccountBinding('native:thread', 'openai')?.accountId, 'default');
  assert.equal(state.accounts, 3);
});

test('device source preserves authorization, rejects stale callbacks and never grants shared peers', async t => {
  const { core, state, turn } = await fixture(t);
  const device = { controllerDeviceId: 'controller', channel };
  await assert.rejects(core.execute({ ...turn, source: device }, async () => assert.fail()));
  await runDeviceLinkInvokeContext(device, () => core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, async (_, send) => { send(); return accepted('reply'); }));
  assert.equal(state.reply(), true);
  state.peerEpoch++;
  assert.equal(state.reply(), false);
  await assert.rejects(runDeviceLinkInvokeContext({ ...device, sharedTask: {} as never }, () => core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, async () => assert.fail())));
  await assert.rejects(runDeviceLinkInvokeContext(device, () => core.execute({ ...turn, source: getDeviceLinkInvokeContext() }, async (_, send) => {
    state.peerEpoch++; send(); return accepted('invalid');
  })));
});

test('every device authorization of a turn, including the reply check after the invoke scope ends, carries that invoke object', async t => {
  const { core, state, turn } = await fixture(t);
  let invoked: ReturnType<typeof getDeviceLinkInvokeContext> = null;
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel }, () => {
    invoked = getDeviceLinkInvokeContext();
    return core.execute({ ...turn, source: invoked }, async (_, send) => { send(); return accepted('reply'); });
  });
  const during = state.sources.length;
  assert.ok(during > 0);
  assert.equal(state.reply(), true);
  assert.ok(state.sources.length > during);
  assert.ok(invoked && state.sources.every(source => source === invoked));
});

for (const lost of ['hold', 'writer', 'lease', 'session', 'database', 'document', 'target'] as const) {
  test('no binding on revoked ' + lost + ' after routing', async t => {
    const { core, turn, state, binding, abort } = await fixture(t);
    state.beforeReserve = () => {
      if (lost === 'hold') state.generation++;
      if (lost === 'writer') state.writer = false;
      if (lost === 'lease') state.lease = false;
      if (lost === 'session') state.active = false;
      if (lost === 'database') clearCurrentDbClient();
      if (lost === 'document') abort.abort();
      if (lost === 'target') state.ready = false;
    };
    let calls = 0;
    await assert.rejects(core.execute(turn, async () => { calls++; return accepted('bad'); }));
    assert.equal(calls, 0);
    assert.equal(binding(), null);
    assert.equal(state.releases, lost === 'target' ? 0 : 1);
  });
}

test('no second flight, replay on ambiguous failure, or dispatch through a read-only runtime', async t => {
  const { core, turn, ports, state } = await fixture(t);
  const build = ports.createRuntime;
  assert.throws(() => createProviderExecutionCore({ ...ports, createRuntime: input => build({ ...input, scheduling: undefined! }) }));
  await assert.rejects(core.execute({ ...turn, row: { ...turn.row, model: 'other' } }, async () => assert.fail()));
  await assert.rejects(core.execute(turn, async (_, send) => {
    await assert.rejects(core.execute(turn, async () => assert.fail()), /authority/);
    send();
    throw limited.error;
  }), /quota/);
  assert.equal(state.releases, 1);
  assert.equal(core.runtime.router.coolingUntil('anthropic', 'local'), null);
  assert.equal(state.subscriptions, 1);
  core.close();
  core.close();
  assert.equal(state.subscriptions, 0);
  await assert.rejects(core.execute(turn, async () => assert.fail()), /authority/);
});

test('a hold under the actual mutation lock prevents publication even after admission', async t => {
  const { core, turn, state, binding } = await fixture(t);
  const lock = ownerScopedUserDataPath('provider-group-mutation.lock');
  let triggered = false;
  const read = fs.existsSync;
  const watch = () => {
    if (read(lock)) triggered = true;
    return triggered;
  };
  host.watch(watch);
  await assert.rejects(core.execute(turn, async () => assert.fail()));
  assert.ok(triggered);
  assert.equal(state.releases, 1);
  assert.equal(binding(), null);
});

test('old document or lease cannot receive completed mixed results and failure releases the account', async t => {
  const { core, turn, state, abort } = await fixture(t, true);
  await assert.rejects(core.execute(turn, async (_, send) => {
    send();
    state.lease = false;
    return accepted('lost');
  }));
  assert.deepEqual([state.accounts, state.running, state.releases], [1, 0, 1]);
  state.lease = true;
  await core.execute(turn, async (_, send) => {
    send();
    state.held = true;
    return accepted('done');
  });
  assert.equal(state.reply(), true);
  abort.abort();
  assert.equal(state.reply(), false);
});

test('paused mixed member and inconsistent native history fail before send without a leaked reservation', async t => {
  const { id, core, turn, state } = await fixture(t, true);
  await saveApiKeyPoolMembers('openai', [{ connectionId: 'work-key', paused: true }], host.lease.assertCurrent);
  let called = 0;
  const send = async () => { called++; return accepted('bad'); };
  await assert.rejects(core.execute(turn, send), /Mixed pool/);
  assert.equal(state.accounts, 1);
  assert.equal(readAccountBinding('task:' + id, 'openai'), undefined);
  await writeAccountBindings(['task:' + id], 'openai', 'default');
  await writeAccountBindings(['native:thread'], 'openai', apiKeyPoolMembers('openai')[0]!.id);
  host.db.drizzle.update(sessions).set({ sdkSessionId: 'thread' }).where(eq(sessions.id, id)).run();
  await assert.rejects(core.execute({ ...turn, phase: 'continue', row: { ...turn.row, sdkSessionId: 'thread' } }, send), /Mixed pool/);
  assert.equal(readAccountBinding('task:' + id, 'openai')?.accountId, 'default');
  assert.equal(called, 0);
});

test('settlement keeps a completed answer after target retirement without crediting stale accounts', async t => {
  const { core, turn, state } = await fixture(t, true);
  assert.equal(await core.execute(turn, async (_, send) => {
    send();
    state.ready = false;
    return accepted('finished');
  }), 'finished');
  assert.equal(state.successes, 0);
  assert.equal(state.reply(), true);
  state.lease = false;
  assert.equal(state.reply(), false);
});

async function remoteFirst(t: TestContext) {
  const f = await fixture(t);
  await f.ports.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: MINI_KEY },
    Date.now(), host.lease.assertCurrent);
  host.db.drizzle.update(sessions).set({ providerId: MINI.providerId, agentDeviceId: 'mini' }).where(eq(sessions.id, f.id)).run();
  return { ...f, turn: { ...f.turn, phase: 'retry' as const, row: await f.row() } };
}

test('settlement retries an explicit remote refusal on local after the old device disconnected', async t => {
  const { core, turn, state, row, binding } = await remoteFirst(t);
  const attempts: string[] = [];
  const result = await core.execute(turn, async (route, send) => {
    attempts.push(route.memberKey!);
    if (route.agentDeviceId) {
      state.peerEpoch++;
      return limited;
    }
    send();
    return accepted('local');
  });
  assert.deepEqual(attempts, [MINI_KEY, 'local']);
  assert.equal(result, 'local');
  assert.equal(binding()?.memberKey, 'local');
  assert.equal((await row()).agentDeviceId, null);
  assert.equal(state.reply(), true);
  assert.equal(state.releases, 2);
});

async function mixedGroup(t: TestContext, autoSwitch = true) {
  const f = await fixture(t, true);
  await f.ports.storage.groups.writeProviderGroup('openai', {
    members: [{ ...LOCAL, providerId: 'openai' }, { ...MINI, providerId: 'openai', key: 'device:mini:openai' }],
    autoSwitch,
  });
  await f.ports.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'openai', memberKey: 'local' },
    Date.now(), host.lease.assertCurrent);
  return f;
}

test('settlement advances to a device after the local mixed pool runs out', async t => {
  const { core, turn, ports, state, binding } = await mixedGroup(t);
  const acquire = ports.acquireAccount;
  const attempts: string[] = [];
  ports.acquireAccount = async (...args) => args[4].exclude.size ? null : acquire(...args);
  const result = await core.execute(turn, async (route, send) => {
    attempts.push(route.memberKey!);
    if (!route.agentDeviceId) return limited;
    send();
    return accepted('other');
  });
  assert.equal(result, 'other');
  assert.deepEqual(attempts, ['local', 'device:mini:openai']);
  assert.equal(binding()?.memberKey, 'device:mini:openai');
  assert.deepEqual([state.accounts, state.running, state.releases], [1, 0, 3]);
});

test('settlement releases a failed running registration without decrementing another task', async t => {
  const { core, turn, ports, state } = await fixture(t, true);
  const acquire = ports.acquireAccount;
  const cause = new Error('running failed');
  ports.acquireAccount = async (...args) => {
    const account = (await acquire(...args))!;
    return { ...account,
      running(on) { if (on) throw cause; account.running(false); },
      release() { account.release(); throw new Error('secondary cleanup failure'); },
    };
  };
  await assert.rejects(core.execute(turn, async () => assert.fail()), error => error === cause);
  assert.deepEqual([state.running, state.accounts, state.releases], [0, 1, 1]);
});

test('settlement keeps the result after a policy change but delivery still requires session and owner authority', async t => {
  const { core, turn, state } = await fixture(t, true);
  assert.equal(await core.execute(turn, async (_, send) => {
    send();
    await saveApiKeyPoolMembers('openai', [{ connectionId: 'work-key', paused: true }], host.lease.assertCurrent);
    return accepted('real');
  }), 'real');
  assert.equal(state.successes, 0);
  assert.equal(state.reply(), true);
  for (const key of ['active', 'writer', 'authorized', 'lease'] as const) {
    state[key] = false;
    assert.equal(state.reply(), false, key);
    state[key] = true;
  }
  host.setDb();
  assert.equal(state.reply(), false);
});

for (const reason of ['unknown', 'completed', 'writer', 'caller', 'owner', 'hold', 'local', 'session'] as const) {
  test('settlement never replays a disconnected turn on ' + reason, async t => {
    const { core, turn, state, binding, id } = await remoteFirst(t);
    let attempts = 0;
    await assert.rejects(core.execute(turn, async (_, send) => {
      attempts++;
      send();
      state.peerEpoch++;
      if (reason === 'unknown') throw limited.error;
      if (reason === 'completed') return accepted('lost');
      if (reason === 'writer') state.writer = false;
      if (reason === 'caller') state.authorized = false;
      if (reason === 'owner') configureHostOwner({ userDataDir: host.profile, ownerId: 'next', mode: 'cloud' });
      if (reason === 'hold') state.generation++;
      if (reason === 'local') state.ready = false;
      if (reason === 'session') host.db.drizzle.update(sessions).set({ model: 'changed' }).where(eq(sessions.id, id)).run();
      return limited;
    }));
    assert.equal(attempts, 1);
    assert.equal(state.reply(), false);
    if (reason !== 'owner') assert.equal(binding()?.memberKey, MINI_KEY);
  });
}

test('settlement skips a depleted local pool once and stops after the last device refuses', async t => {
  const { core, turn, ports, state } = await mixedGroup(t);
  let acquisitions = 0;
  ports.acquireAccount = async () => {
    acquisitions++;
    throw new Error('No subscription account is available');
  };
  const attempted: string[] = [];
  await assert.rejects(core.execute(turn, async route => {
    attempted.push(route.memberKey!);
    return limited;
  }));
  assert.deepEqual(attempted, ['device:mini:openai']);
  assert.deepEqual([acquisitions, state.releases], [1, 2]);
});

for (const reason of ['disabled', 'continuation', 'authority', 'exception'] as const) {
  test('settlement refuses pool fallback on ' + reason, async t => {
    const { core, turn, ports, state, binding } = await mixedGroup(t, reason !== 'disabled');
    let calls = 0;
    ports.acquireAccount = async () => {
      if (reason === 'authority') state.writer = false;
      if (reason === 'exception') throw new Error('account service failed');
      return null;
    };
    await assert.rejects(core.execute({ ...turn, phase: reason === 'continuation' ? 'continue' : 'first' }, async () => {
      calls++;
      return accepted('bad');
    }));
    assert.equal(calls, 0);
    assert.equal(binding()?.memberKey, 'local');
  });
}

test('a binding replaced under the group mutation lock stops publication and preserves the new member', async t => {
  const { core, turn, binding, state } = await fixture(t);
  const lock = ownerScopedUserDataPath('provider-group-mutation.lock');
  const file = ownerScopedUserDataPath('provider-group-bindings.json');
  let replaced = false;
  const replacement = { providerId: 'anthropic', memberKey: MINI_KEY, at: 42 };
  host.watch(() => {
    if (!replaced && fs.existsSync(lock)) {
      replaced = true;
      const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      const sessions = { ...previous.sessions, [turn.sessionId]: replacement };
      fs.writeFileSync(file + '.next', JSON.stringify({ ...previous, sessions }), { flag: 'wx' });
      fs.renameSync(file + '.next', file);
    }
    return false;
  });
  let sent = 0;
  await assert.rejects(core.execute(turn, async (_, send) => { send(); sent++; return accepted('stale'); }), /conflict/i);
  assert.equal(replaced, true);
  assert.equal(sent, 0);
  assert.equal(state.releases, 1);
  assert.deepEqual(binding(), replacement);
});
