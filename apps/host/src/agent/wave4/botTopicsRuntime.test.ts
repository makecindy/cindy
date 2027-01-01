import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Maker, createConsoleLogger } from '@cindy/maker-core';
import { providerShareHostPeer } from '@cindy/device-link';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { createAssistantSamplingSettlementStore } from '../../../../desktop/src/main/assistantSamplingStore.js';
import { runDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { botLifecycleEvents, botProfiles, botProfileVersions, botSessionLinks, messages } from '../../../../desktop/src/main/localDb/schema.js';
import { OwnerSessionStorage } from '../../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { setSessionOpeningModelAdmission } from '../../../../desktop/src/main/localDb/sessionOpening.js';
import { createBotModelChainStore } from '../../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import { withSessionPermissionChange } from '../../../../desktop/src/main/maker-ipc/sessionPermissionChange.js';
import { configureOwnerContext, ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { admitHostProfile } from '../handover-admission.js';
import { createTurnExecutor } from '../turn-executor.mjs';
import { createBotTopicsRuntime } from './botTopicsRuntime.js';

const ensure = 'local-db:bots:dm-thread:ensure';
const list = 'local-db:bots:dm-thread:list';
const topic = { botId: 'companion', rootSessionId: 'source', rootClientId: 'q' };
type Channel = typeof ensure | typeof list;

async function fixture(t: TestContext) {
  const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bot-topics-')));
  const profile = path.join(base, 'CindyHost', resolveHostRegion());
  const source = path.join(base, 'retired');
  const saved = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = base;
  const cleanup: (() => unknown)[] = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      if (saved === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = saved;
      await fs.promises.rm(base, { recursive: true, force: true });
    }
  });
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(source);
  const state = { held: false, holdGeneration: 0, authorized: true, connected: true, epoch: 'epoch-1', writer: true };
  const occupancy = await admitHostProfile(profile, base, {
    target: profile, importSource: source,
    assertCurrent() { if (!state.writer) throw new Error('cutover changed'); },
    verifyRetirement: async root => ({
      profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const admission = occupancy.admission;
  assert.ok(admission);
  const f = openForkDatabase(profile);
  cleanup.push(() => f.close());
  const { raw, db, client } = f;
  const account = { dataOwnerId: f.owner, generation: 1, boundaryPending: false };
  configureOwnerContext({ read: () => account, fallbackBaseDir: () => profile });
  for (const table of [botProfiles, botProfileVersions, botSessionLinks, botLifecycleEvents]) {
    const { name, columns } = getTableConfig(table);
    raw.exec(`CREATE TABLE "${name}" (${columns.map(c =>
      `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  raw.exec(`CREATE UNIQUE INDEX topic_key ON bot_session_links(bot_id, route_key)
    WHERE role='thread' AND archived_at IS NULL;
    UPDATE sessions SET source='bot', status='active', permission_mode='auto' WHERE id='source'`);
  db.insert(botProfiles).values({ id: topic.botId, displayName: 'Buddy', canonicalSessionId: 'source',
    currentVersion: 1, status: 'active', createdAt: 1, updatedAt: 1 }).run();
  db.insert(botProfileVersions).values({ id: 'version', botId: topic.botId, version: 1, createdAt: 1,
    capabilitiesJson: JSON.stringify({ permissions: 'auto', harness: 'claude', model: 'fixture-model' }) }).run();
  db.insert(botSessionLinks).values({ id: 'canonical', botId: topic.botId, sessionId: 'source',
    role: 'canonical', createdAt: 1 }).run();
  setSessionOpeningModelAdmission(async body => {
    assert.equal(body.model, 'fixture-model');
    return body;
  });
  const models = createBotModelChainStore({
    legacyUserDataDir: () => profile, readProviders: async () => [], availableAgents: () => new Set(['cc']),
    modelVisibilityOverride: () => undefined, log: console,
  });
  const maker = new Maker({ agents: {}, storage: new OwnerSessionStorage({ db: () => client }), logger: createConsoleLogger('topics') });
  cleanup.push(() => maker.shutdown());
  const events: unknown[] = [];
  const executor = createTurnExecutor({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, isCurrent: () => getCurrentDbClientSnapshot()?.client === client,
    hub: { publish: (event: unknown) => events.push(event) },
    onPersistenceError: (_id: string, message: string) => assert.fail(message),
  });
  cleanup.push(() => executor.drainHistories());
  const notifications: string[][] = [];
  const patches: unknown[] = [];
  const access = {
    dispatch: { captureInboundController: (id: string) => () => state.connected && id === 'phone',
      remoteInvokeEpoch: () => state.epoch },
    link: { getSelfDeviceId: () => 'computer' },
    executor,
    lease: admission, maker: maker as Maker | null,
  };
  const runtime = createBotTopicsRuntime({
    profile, lease: () => access.lease, holdGeneration: () => state.holdGeneration,
    assertWritable: () => admission.assertCurrent(), executor: () => access.executor,
    deviceLink: () => access.link, inboundDispatch: () => access.dispatch,
    getMakerIfReady: () => access.maker, readPrimaryRoute: models.readEffectiveBotPrimaryRoute,
    onCreatedTopic: (...fields) => notifications.push(fields),
    broadcastSessionPatched: (id, patch) => patches.push({ id, patch }),
  });
  function request(channel: Channel, remote = false) {
    const controller = new AbortController();
    const lifetime = new AbortController();
    const owner = { dataOwnerId: f.owner, ownerGeneration: 1 };
    const context: DeviceLinkInvokeContext = { channel, controllerDeviceId: 'phone' };
    let receipt: (() => boolean) | undefined;
    const caller = {
      origin: (remote ? 'device' : 'document') as 'device' | 'document',
      owner, signal: controller.signal,
      document: { owner: { ...owner }, connection: Symbol(), signal: lifetime.signal, document: remote ? 'phone' : 'window' },
      sharedTask: false,
      assertAuthorized(requested: string) {
        assert.equal(requested, channel);
        if (!state.authorized) throw new Error('retired');
      },
      registerReplyCheck(check: () => boolean) { receipt = check; },
    };
    const run = async (payload: unknown = topic) => {
      const execute = () => runtime.capture(caller, channel)(payload);
      return remote ? runDeviceLinkInvokeContext(context, execute) : execute();
    };
    return { caller, controller, lifetime, context, run, receipt: () => receipt?.() };
  }
  async function create() {
    const result = await request(ensure).run();
    assert.ok('ok' in result && result.ok && result.created);
    return result.sessionId;
  }
  function sample(id: string) {
    const meta = JSON.stringify({ samplingAttemptPending: { runtimeId: 'finished' }, turnCompleted: true });
    db.insert(messages).values({ id: 'response', clientId: 'reply', sessionId: id, role: 'assistant',
      content: '"accepted"', createdAt: 12, agentMeta: meta }).run();
    const store = createAssistantSamplingSettlementStore(() => ownerScopedPath('sampling-settlements'));
    const { file } = store.put({ sessionId: id, persistId: 'reply', patch: { samplingAttemptPending: false } });
    const read = () => raw.prepare("SELECT agent_meta FROM messages WHERE id='response'").pluck().get() as string;
    return { file, meta, read };
  }
  const rows = () => raw.prepare("SELECT count(*) FROM sessions WHERE id!='source'").pluck().get();
  function intercept(phase: 'before' | 'after', change: () => void) {
    const tx = client.tx.bind(client);
    client.tx = (async (name: string, args: unknown, transfer?: unknown[], guard?: () => void) => {
      assert.equal(name, 'bots.createThreadLane');
      await Promise.resolve();
      if (phase === 'before') change();
      const result = await tx(name, args, transfer, guard);
      if (phase === 'after') change();
      return result;
    }) as typeof client.tx;
  }
  return { ...f, state, account, events, notifications, patches, access, runtime, request, create, sample, rows, intercept };
}

for (const remote of [false, true]) {
  test(`${remote ? 'paired device' : 'document'} creates one lane, repairs permissions and settles real executor history`, async t => {
    const f = await fixture(t);
    const a = f.request(ensure, remote);
    const b = f.request(ensure, !remote);
    const results = await Promise.all([a.run(), b.run()]);
    assert.equal(f.rows(), 1);
    const [id] = f.notifications[0];
    assert.deepEqual(f.notifications, [[id, 'question', 'question']]);
    assert.deepEqual(results.filter(row => 'ok' in row && row.ok && row.created), [{ ok: true, sessionId: id, created: true }]);
    assert.equal(a.receipt(), true);
    assert.equal(b.receipt(), true);
    f.raw.prepare("UPDATE sessions SET permission_mode='ask' WHERE id=?").run(id);
    assert.deepEqual(await f.request(ensure, remote).run(), { ok: true, sessionId: id, created: false });
    assert.equal(f.raw.prepare('SELECT permission_mode FROM sessions WHERE id=?').pluck().get(id), 'auto');
    assert.deepEqual(f.patches, [{ id, patch: { permissionMode: 'auto' } }]);
    const pending = f.sample(id);
    const result = await f.request(list, remote).run();
    assert.ok(Array.isArray(result));
    assert.equal(result.length, 1);
    assert.equal(result[0].sessionId, id);
    assert.equal(result[0].lastAssistantAt, 12);
    assert.deepEqual(JSON.parse(pending.read()), { samplingAttemptPending: false, turnCompleted: true });
    assert.equal(fs.existsSync(pending.file), false);
    assert.equal(f.events.length, 1);
    assert.deepEqual(await f.request(list, !remote).run(), result);
    assert.equal(f.events.length, 1);
  });
}

test('inbound identity cannot be borrowed by another channel, scoped peer, shared task or document', async t => {
  const f = await fixture(t);
  const device = f.request(ensure, true);
  const local = f.request(ensure);
  assert.throws(() => f.runtime.capture(device.caller, ensure));
  await assert.rejects(runDeviceLinkInvokeContext(device.context, () => local.run()));
  device.context.channel = list;
  await assert.rejects(device.run());
  device.context.channel = ensure;
  device.context.controllerDeviceId = providerShareHostPeer('share', 'phone');
  device.caller.document.document = device.context.controllerDeviceId;
  f.access.dispatch.captureInboundController = () => () => f.state.connected;
  await assert.rejects(device.run());
  const shared = f.request(ensure, true);
  shared.context.sharedTask = Object.create(null);
  await assert.rejects(shared.run());
  const other = f.request(ensure, true);
  other.caller.sharedTask = true;
  await assert.rejects(other.run());
  assert.equal(f.rows(), 0);
});

test('a captured device call cannot be moved to another inbound dispatch, even with identical IDs', async t => {
  const f = await fixture(t);
  const request = f.request(ensure, true);
  const invoke = runDeviceLinkInvokeContext(request.context, () => f.runtime.capture(request.caller, ensure));
  await assert.rejects(runDeviceLinkInvokeContext({ ...request.context }, () => invoke(topic)));
  assert.equal(f.rows(), 0);
});

test('hold generation, request authority and single consumption are pinned before dispatch', async t => {
  const f = await fixture(t);
  const request = f.request(ensure);
  const invoke = f.runtime.capture(request.caller, ensure);
  f.state.holdGeneration++;
  await assert.rejects(invoke(topic));
  const next = f.runtime.capture(request.caller, ensure);
  request.caller.assertAuthorized = () => assert.ok(f.state.authorized);
  await assert.rejects(next(topic));
  request.controller.abort();
  await assert.rejects(request.run());
  assert.equal(f.rows(), 0);
  const create = f.runtime.capture(f.request(ensure).caller, ensure);
  await create(topic);
  await assert.rejects(create(topic));
  assert.equal(f.rows(), 1);
});

test('a held profile cannot open a workspace or touch an existing sampling settlement', async t => {
  const f = await fixture(t);
  f.state.held = true;
  await assert.rejects(f.request(ensure).run());
  assert.equal(fs.existsSync(ownerScopedPath('bots')), false);
  assert.equal(f.rows(), 0);
  f.state.held = false;
  const pending = f.sample(await f.create());
  hold(f);
  await assert.rejects(f.request(list, true).run());
  assert.equal(pending.read(), pending.meta);
  assert.ok(fs.existsSync(pending.file));
  assert.deepEqual(f.events, []);
});

test('invalid roots never reach the session opener', async t => {
  const f = await fixture(t);
  for (const input of [{ rootSessionId: 'source:q' }, { rootClientId: ' ' }, { botId: 'x'.repeat(129) }])
    await assert.rejects(f.request(ensure).run({ ...topic, ...input }), /INVALID_PARAMS/);
  assert.equal(f.rows(), 0);
});

test('hidden roots and companions deny both surfaces without settling a sample', async t => {
  const f = await fixture(t);
  const pending = f.sample(await f.create());
  for (const table of ['sessions', 'bot_profiles']) {
    f.raw.exec(`UPDATE ${table} SET hidden_at=1`);
    for (const remote of [false, true]) {
      await assert.rejects(f.request(ensure, remote).run());
      await assert.rejects(f.request(list, remote).run());
    }
    f.raw.exec(`UPDATE ${table} SET hidden_at=NULL`);
  }
  assert.ok(fs.existsSync(pending.file));
  assert.equal(pending.read(), pending.meta);
  assert.deepEqual(f.events, []);
});

test('a canonical link replaced during initial writer admission cannot be recaptured', async t => {
  const f = await fixture(t);
  const request = f.request(ensure, true).run();
  f.raw.exec("UPDATE bot_session_links SET id='replacement' WHERE role='canonical'");
  await assert.rejects(request);
  assert.equal(f.rows(), 0);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Request = ReturnType<Fixture['request']>;
const losses: Record<string, (f: Fixture, call: Request) => void> = {
  lease: f => f.access.lease.release(),
  account: f => { f.account.dataOwnerId = 'next'; },
  generation: f => { f.account.generation++; },
  cutover: f => { f.state.writer = false; },
  database: f => setCurrentDbClient(f.client, f.owner),
  document: (_, call) => { call.caller.document = { ...call.caller.document }; },
  retirement: (_, call) => call.lifetime.abort(),
  signal: (_, call) => { call.caller.signal = new AbortController().signal; },
  abort: (_, call) => call.controller.abort(),
  owner: (_, call) => { call.caller.owner.ownerGeneration++; },
  maker: f => { f.access.maker = null; },
  revoked: f => { f.state.authorized = false; },
  executor: f => { f.access.executor = { ...f.access.executor }; },
  link: f => { f.access.link = { ...f.access.link }; },
  disconnected: f => { f.state.connected = false; },
  dispatch: f => { f.access.dispatch = { ...f.access.dispatch }; },
  epoch: f => { f.state.epoch = 'epoch-2'; },
  hidden: f => { f.raw.exec("UPDATE sessions SET hidden_at=1 WHERE id='source'"); },
};
const hold = (f: Fixture) => { f.state.held = true; f.state.holdGeneration++; };

for (const [name, lose] of Object.entries<(f: Fixture, call: Request) => void>({ ...losses, hold })) {
  for (const phase of ['before', 'after'] as const) {
    test(`createThreadLane ${phase} commit checks ${name}`, async t => {
      const f = await fixture(t);
      const request = f.request(ensure, true);
      let reached = false;
      f.intercept(phase, () => { reached = true; lose(f, request); });
      if (phase === 'after' && name === 'hold') {
        const result = await request.run();
        assert.ok('ok' in result && result.ok && result.created);
        assert.equal(request.receipt(), true);
        assert.equal(f.notifications.length, 1);
      } else {
        if (name === 'hold') {
          await assert.rejects(request.run(), /PRECONDITION_FAILED/);
          assert.equal(request.receipt(), true, 'the original caller can receive the refusal');
        } else {
          await assert.rejects(request.run());
          assert.equal(request.receipt(), false);
        }
        assert.deepEqual(f.notifications, []);
      }
      assert.equal(reached, true);
      assert.equal(f.rows(), phase === 'after' ? 1 : 0);
      assert.equal(f.raw.prepare("SELECT count(*) FROM bot_lifecycle_events WHERE event_type='dm-thread-model-following'").pluck().get(), f.rows());
    });
  }
}

test('an enqueued permission repair does not write to a reinstalled database', async t => {
  const f = await fixture(t);
  const id = await f.create();
  f.raw.prepare("UPDATE sessions SET permission_mode='ask' WHERE id=?").run(id);
  let unblock!: () => void;
  const pause = new Promise<void>(resolve => { unblock = resolve; });
  const blocker = withSessionPermissionChange(id, async () => {
    await pause;
    setCurrentDbClient(f.client, f.owner);
  });
  const outcome = assert.rejects(f.request(ensure).run());
  await new Promise<void>(resolve => setImmediate(resolve));
  unblock();
  await blocker;
  await outcome;
  assert.equal(f.raw.prepare('SELECT permission_mode FROM sessions WHERE id=?').pluck().get(id), 'ask');
  assert.deepEqual(f.patches, []);
});

for (const name of ['hold', 'epoch', 'account', 'abort']) {
  test(`list rolls back the actual sampling write on ${name}`, async t => {
    const f = await fixture(t);
    const request = f.request(list, true);
    const pending = f.sample(await f.create());
    const before = fs.readFileSync(pending.file);
    let reached = false;
    f.raw.function('retire', () => {
      reached = true;
      if (name === 'hold') hold(f);
      else losses[name](f, request);
      return 1;
    });
    f.raw.exec('CREATE TEMP TRIGGER retire_writer BEFORE UPDATE OF agent_meta ON messages BEGIN SELECT retire(); END');
    await assert.rejects(request.run());
    assert.equal(reached, true);
    assert.deepEqual(fs.readFileSync(pending.file), before);
    assert.equal(pending.read(), pending.meta);
    assert.deepEqual(f.events, []);
  });
}

test('list response rechecks the original root and device until final delivery', async t => {
  const f = await fixture(t);
  f.sample(await f.create());
  const local = f.request(list);
  const remote = f.request(list, true);
  await local.run();
  await remote.run();
  hold(f);
  assert.equal(local.receipt(), true);
  assert.equal(remote.receipt(), true);
  f.state.epoch = 'next';
  assert.equal(remote.receipt(), false);
  assert.equal(local.receipt(), true);
  f.raw.exec("UPDATE bot_profiles SET canonical_session_id='successor'");
  assert.equal(local.receipt(), false);
});
