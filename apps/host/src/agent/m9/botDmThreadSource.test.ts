import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createAssistantSamplingSettlementStore } from '../../../../desktop/src/main/assistantSamplingStore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { ownerScopedPath } from '../../../../desktop/src/main/ownerContext.js';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { createHostEventPersistence } from '../event-persistence.js';
import { admitHostProfile } from '../handover-admission.js';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { botProfiles, botProfileVersions, botSessionLinks, messages } from '../../../../desktop/src/main/localDb/schema.js';
import { createBotRouteAppliedStore } from '../../../../desktop/src/main/maker-ipc/botRouteAppliedStore.js';
import { bindModelGroupSession, readModelGroupSessionBinding } from '../../../../desktop/src/main/model-groups/sessionBindings.js';
import { modelGroupCandidateKey } from '../../../../desktop/src/shared/modelGroups.js';
import { listDmThreads } from '../../../../desktop/src/main/localDb/botDmThreadOperationsCore.js';
import { setSessionOpeningModelAdmission } from '../../../../desktop/src/main/localDb/sessionOpening.js';
import { createBotModelChainStore } from '../../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import { withSessionPermissionChange } from '../../../../desktop/src/main/maker-ipc/sessionPermissionChange.js';
import type { RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import { createBotDmThreadSource } from './botDmThreadSource.js';

async function database(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-thread-')));
  const appData = process.env.CINDY_HOST_APP_DATA_DIR;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      if (appData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = appData;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  process.env.CINDY_HOST_APP_DATA_DIR = base;
  const profile = path.join(base, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(base, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const state = { held: false, authorized: true, cutover: true };
  const occupancy = await admitHostProfile(profile, base, {
    target: profile, importSource,
    assertCurrent() { if (!state.cutover) throw new Error('cutover lost'); },
    verifyRetirement: async root => ({
      profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  const f = openForkDatabase(profile);
  cleanup.push(() => f.close());
  const published: unknown[] = [];
  const history = createHostEventPersistence({
    getOwner: getCurrentDbClientSnapshot, isCurrent: () => getCurrentDbClientSnapshot()?.client === f.client,
    async persistMessage() { throw new Error('Unexpected message creation'); },
    publish: event => published.push(event), onPersistenceError: error => assert.fail(String(error)),
  });
  const store = createAssistantSamplingSettlementStore(() => ownerScopedPath('sampling-settlements'));
  function pending(sessionId: string) {
    const meta = JSON.stringify({ samplingAttemptPending: { runtimeId: 'finished' }, turnCompleted: true });
    f.raw.prepare("UPDATE messages SET agent_meta = ? WHERE session_id = ? AND client_id = 'reply'").run(meta, sessionId);
    const entry = store.put({ sessionId, persistId: 'reply', patch: { samplingAttemptPending: false } });
    const read = () => f.raw.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND client_id = 'reply'")
      .pluck().get(sessionId) as string;
    return { read, meta, file: entry.file };
  }
  return { ...f, profile, state, lease, history, pending, published };
}

for (const change of ['hold', 'document'] as const) {
  test(`sampling rolls back on ${change} at the SQLite write and can settle when readmitted`, async t => {
    const f = await database(t);
    const { read, meta, file } = f.pending('source');
    const before = fs.readFileSync(file);
    const guard = () => {
      f.lease.assertCurrent();
      if (!f.state.authorized) throw new Error('retired document');
    };
    f.raw.function('revoke', () => {
      if (change === 'hold') f.state.held = true;
      else f.state.authorized = false;
      return 1;
    });
    f.raw.exec('CREATE TEMP TRIGGER lose_writer BEFORE UPDATE OF agent_meta ON messages BEGIN SELECT revoke(); END');
    await assert.rejects(f.history.flushAssistantSamplingMetadata('source', guard));
    assert.equal(read(), meta);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(f.published.length, 0);
    f.raw.exec('DROP TRIGGER lose_writer');
    f.state.held = false;
    f.state.authorized = true;
    assert.equal(await f.history.flushAssistantSamplingMetadata('source', guard), true);
    assert.deepEqual(JSON.parse(read()), { samplingAttemptPending: false, turnCompleted: true });
    assert.equal(fs.existsSync(file), false);
    assert.equal(f.published.length, 1);
  });
}

const root = { botId: 'buddy', rootSessionId: 'source', rootClientId: 'q' };

async function fixture(t: TestContext, legacy = false) {
  const f = await database(t);
  for (const table of [botProfiles, botProfileVersions, botSessionLinks]) {
    const { name, columns } = getTableConfig(table);
    f.raw.exec(`CREATE TABLE "${name}" (${columns.map(column =>
      `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  f.raw.exec(`CREATE UNIQUE INDEX thread_key ON bot_session_links(bot_id, route_key)
    WHERE role = 'thread' AND archived_at IS NULL;
    UPDATE sessions SET source = 'bot', status = 'active', permission_mode = 'auto' WHERE id = 'source'`);
  f.db.insert(botProfiles).values({
    id: root.botId, displayName: 'Buddy', currentVersion: 1, status: 'active', createdAt: 1, updatedAt: 1,
  }).run();
  f.db.insert(botProfileVersions).values({
    id: 'version', botId: root.botId, version: 1, createdAt: 1,
    capabilitiesJson: JSON.stringify({ permissions: 'auto', harness: 'claude', model: 'fixture-model' }),
  }).run();
  f.db.insert(botSessionLinks).values({
    id: 'canonical', botId: root.botId, sessionId: 'source', role: 'canonical', createdAt: 1,
  }).run();
  setSessionOpeningModelAdmission(async body => body);
  const active: RecordOwner = {
    ownerId: f.owner, generation: 1, profile: f.profile, accountDirectory: ownerScopedPath(),
    db: f.client, clientEpoch: getCurrentDbClientSnapshot()!.clientEpoch, holdGeneration: 0,
    lease: legacy ? { profile: f.profile, assertCurrent: () => f.lease.assertCurrent() } : f.lease,
  };
  const controller = new AbortController();
  const caller = {
    document: {}, origin: 'document' as const, sharedTask: false, signal: controller.signal,
    assertAuthorized() { if (!f.state.authorized) throw new Error('document revoked'); },
  };
  const modelStore = createBotModelChainStore({
    legacyUserDataDir: () => f.profile, readProviders: async () => [], availableAgents: () => new Set(['cc']),
    modelVisibilityOverride: () => undefined, log: { info() {}, warn() {} },
  });
  const created: string[][] = [];
  const changed: string[] = [];
  const access = { allowed: true, flushes: 0, lookups: 0 };
  const ports = {
    current: () => active, caller, getMakerIfReady: () => null,
    readPrimaryRoute: modelStore.readEffectiveBotPrimaryRoute,
    captureRootAccess(bot: string, id: string) {
      access.lookups++;
      return () => {
        if (!access.allowed || bot !== root.botId || id !== root.rootSessionId) throw new Error('root denied');
      };
    },
    autoResumeHistory() { access.flushes++; return f.history; },
    onCreatedTopic(...fields: string[]) { created.push(fields); },
    broadcastSessionPatched(id: string) { changed.push(id); },
  };
  const source = createBotDmThreadSource(ports);
  const ensure = (clientId = 'q') => source.ensureTopic({ ...root, rootClientId: clientId }, () => caller.assertAuthorized());
  const list = () => source.listTopics(root, () => caller.assertAuthorized());
  const rows = () => f.raw.prepare("SELECT count(*) FROM sessions WHERE id != 'source'").pluck().get();
  const create = async () => {
    const result = await ensure();
    assert.ok(result.ok && result.created);
    return result.sessionId;
  };
  function sample(id: string) {
    f.db.insert(messages).values({
      id: 'lane-answer', clientId: 'reply', sessionId: id, role: 'assistant', content: '"accepted"', createdAt: 12,
    }).run();
    return f.pending(id);
  }
  function intercept(before: () => void, after: () => void) {
    const tx = f.client.tx.bind(f.client);
    f.client.tx = (async (name: string, args: unknown, transfer?: unknown[], check?: () => void) => {
      assert.equal(name, 'bots.createThreadLane');
      await Promise.resolve();
      before();
      const value = await tx(name, args, transfer, check);
      after();
      return value;
    }) as typeof f.client.tx;
  }
  return { ...f, active, caller, controller, created, changed, access, source, ensure, list, rows, create, sample, intercept };
}

test('concurrent and repeated ensures create one lane and issue one creation receipt', async t => {
  const f = await fixture(t);
  await f.source.assertTopicWriter(root.botId, false);
  const results = await Promise.all([f.ensure(), f.ensure()]);
  const first = results.find(r => r.ok && r.created);
  assert.ok(first?.ok);
  assert.equal(results.filter(r => r.ok && !r.created && r.sessionId === first.sessionId).length, 1);
  assert.deepEqual(await f.ensure(), { ...first, created: false });
  assert.equal(f.rows(), 1);
  assert.deepEqual(f.created, [[first.sessionId, 'question', 'question']]);
  assert.equal(f.raw.prepare("SELECT route_key FROM bot_session_links WHERE role = 'thread'").pluck().get(), 'dm-thread:source:q');
  assert.equal(f.raw.prepare('SELECT permission_mode FROM sessions WHERE id=?').pluck().get(first.sessionId), 'auto');
  assert.deepEqual(await f.list(), []);
});

test('host topic creation inherits main chat model, group binding, and applied route identically to desktop', async t => {
  const f = await fixture(t);
  await f.source.assertTopicWriter(root.botId, false);
  f.raw.prepare(`UPDATE sessions SET agent_kind = 'codex', model = 'gpt-5.4', provider_id = 'openai',
    agent_device_id = 'remote-box', effort = 'xhigh', fast_mode = 1 WHERE id = 'source'`).run();
  const selection = { type: 'route' as const, id: 'host-route' };
  const pickedKey = modelGroupCandidateKey({ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', agentDeviceId: 'remote-box' });
  bindModelGroupSession('source', selection, pickedKey, 200);
  const appliedStore = createBotRouteAppliedStore(() => f.active.accountDirectory);
  await appliedStore.set('source', 'configured-default-key');

  const firstId = await f.create();
  assert.deepEqual(
    f.raw.prepare(`SELECT agent_kind AS agentKind, model, provider_id AS providerId,
      agent_device_id AS agentDeviceId, effort, fast_mode AS fastMode FROM sessions WHERE id = ?`).get(firstId),
    { agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', agentDeviceId: 'remote-box', effort: 'xhigh', fastMode: 1 },
  );
  assert.equal(readModelGroupSessionBinding(firstId, { repair: false })?.pickedKey, pickedKey);
  assert.equal(await appliedStore.get(firstId), 'configured-default-key');

  f.raw.prepare(`UPDATE sessions SET agent_kind = 'pi', model = 'glm-5', provider_id = 'xd',
    agent_device_id = NULL, effort = 'low', fast_mode = 0 WHERE id = 'source'`).run();
  assert.equal(f.raw.prepare('SELECT model FROM sessions WHERE id = ?').pluck().get(firstId), 'gpt-5.4');
});

test('list enforces original root access before settlement and shares Desktop sampling and projection', async t => {
  const f = await fixture(t);
  const id = await f.create();
  const { file, read, meta } = f.sample(id);
  f.access.allowed = false;
  await assert.rejects(f.list(), /root denied/);
  assert.equal(f.access.flushes, 0);
  assert.equal(read(), meta);
  assert.ok(fs.existsSync(file));
  f.access.allowed = true;
  const result = await f.list();
  assert.equal(result.length, 1);
  assert.equal(result[0].replyCount, 1);
  assert.equal(result[0].lastAssistantAt, 12);
  assert.equal(fs.existsSync(file), false);
  const settled = read();
  f.pending(id);
  const desktop = await listDmThreads({
    client: f.client, assertCurrent: f.lease.assertCurrent, assertDeliveryCurrent: f.lease.assertCurrent,
    isTurnRunning: () => false, flushAssistantSamplingMetadata: f.history.flushAssistantSamplingMetadata,
  }, root.botId, root.rootSessionId);
  assert.deepEqual(result, desktop);
  assert.equal(read(), settled);
  assert.equal(f.published.length, 2);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const losses = {
  hold(f: Fixture) { f.state.held = true; },
  generation(f: Fixture) { f.active.holdGeneration++; },
  account(f: Fixture) { f.active.ownerId = 'next'; },
  release(f: Fixture) { f.lease.release(); },
  document(f: Fixture) { f.caller.document = {}; },
  abort(f: Fixture) { f.controller.abort(); },
};

test('held admission rejects a write before opening a workspace or reading a model', async t => {
  const f = await fixture(t);
  f.state.held = true;
  await assert.rejects(f.ensure());
  assert.equal(f.access.lookups, 0);
  assert.equal(f.rows(), 0);
  assert.equal(fs.existsSync(path.join(f.active.accountDirectory, 'bots')), false);
});

for (const [reason, lose] of Object.entries(losses)) {
  test(`queued creation rechecks ${reason} on the real createThreadLane RPC`, async t => {
    const f = await fixture(t);
    let queued = 0;
    f.intercept(() => { queued++; lose(f); }, () => {});
    await assert.rejects(f.ensure());
    assert.equal(queued, 1);
    assert.equal(f.rows(), 0);
    assert.equal(f.raw.prepare("SELECT count(*) FROM bot_session_links WHERE role='thread'").pluck().get(), 0);
    assert.deepEqual(f.created, []);
  });

  test(`permission repair waits for its lane and rechecks ${reason} before updating`, async t => {
    const f = await fixture(t);
    const id = await f.create();
    f.raw.prepare("UPDATE sessions SET permission_mode='ask' WHERE id=?").run(id);
    const mode = () => f.raw.prepare('SELECT permission_mode FROM sessions WHERE id=?').pluck().get(id);
    const before = f.raw.prepare("SELECT total_changes()").pluck().get();
    let queued!: () => void;
    const arrived = new Promise<void>(resolve => { queued = resolve; });
    const blocker = withSessionPermissionChange(id, async () => { await arrived; lose(f); });
    const request = f.ensure();
    await new Promise<void>(resolve => setImmediate(resolve));
    queued();
    await blocker;
    await assert.rejects(request);
    assert.equal(mode(), 'ask');
    assert.equal(f.raw.prepare("SELECT total_changes()").pluck().get(), before);
    assert.deepEqual(f.changed, []);
  });
}

test('the final permission guard rolls back a revoked repair and authorized retry fixes the lane', async t => {
  const f = await fixture(t);
  const id = await f.create();
  f.raw.prepare("UPDATE sessions SET permission_mode='ask' WHERE id=?").run(id);
  const mode = () => f.raw.prepare('SELECT permission_mode FROM sessions WHERE id=?').pluck().get(id);
  f.raw.function('hold', () => { f.state.held = true; return 1; });
  f.raw.exec('CREATE TEMP TRIGGER revoke_permission BEFORE UPDATE OF permission_mode ON sessions BEGIN SELECT hold(); END');
  await assert.rejects(f.ensure());
  assert.equal(f.state.held, true);
  assert.equal(mode(), 'ask');
  assert.equal(f.changed.length, 0);
  f.raw.exec('DROP TRIGGER revoke_permission');
  f.state.held = false;
  assert.deepEqual(await f.ensure(), { ok: true, sessionId: id, created: false });
  assert.equal(mode(), 'auto');
  assert.deepEqual(f.changed, [id]);
});

const deliveryCases = {
  ...losses,
  legacy: losses.hold,
  changedLease(f: Fixture) { f.active.lease = { profile: f.profile, assertCurrent: f.lease.assertCurrent }; },
  cutover(f: Fixture) { f.state.cutover = false; },
  root(f: Fixture) { f.access.allowed = false; },
  revoked(f: Fixture) { f.state.authorized = false; },
};

for (const [reason, lose] of Object.entries(deliveryCases)) {
  test(`creation receipt after commit with ${reason} preserves exactly one lane`, async t => {
    const f = await fixture(t, reason === 'legacy');
    f.intercept(() => {}, () => lose(f));
    if (reason === 'hold' || reason === 'generation') {
      const result = await f.ensure();
      assert.ok(result.ok && result.created);
      assert.equal(f.created.length, 1);
    } else {
      await assert.rejects(f.ensure());
      assert.equal(f.created.length, 0);
    }
    assert.equal(f.rows(), 1);
  });
}

test('a replaced admission ledger invalidates a committed receipt', async t => {
  const f = await fixture(t);
  const ledger = path.join(f.profile, 'writer-admission.sqlite');
  let replaced = false;
  f.intercept(() => {}, () => {
    try { fs.renameSync(ledger, ledger + '.original'); }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
      return;
    }
    fs.writeFileSync(ledger, 'replacement');
    replaced = true;
  });
  const [result] = await Promise.allSettled([f.ensure()]);
  assert.equal(result.status, replaced ? 'rejected' : 'fulfilled');
  assert.equal(f.created.length, replaced ? 0 : 1);
  assert.equal(f.rows(), 1);
});

test('a held profile after the transaction cannot swallow a receipt that includes permission repair', async t => {
  const f = await fixture(t);
  f.raw.exec("UPDATE sessions SET permission_mode='ask' WHERE id='source'");
  f.intercept(() => {}, () => { f.state.held = true; });
  const id = await f.create();
  assert.equal(f.raw.prepare('SELECT permission_mode FROM sessions WHERE id=?').pluck().get(id), 'ask');
  assert.equal(f.created.length, 1);
});

test('list cannot deliver a sample after the original account changes', async t => {
  const f = await fixture(t);
  const id = await f.create();
  const { meta, read, file } = f.sample(id);
  const flush = f.history.flushAssistantSamplingMetadata;
  f.history.flushAssistantSamplingMetadata = async (...args) => {
    f.active.generation++;
    return flush(...args);
  };
  await assert.rejects(f.list());
  assert.equal(f.access.flushes, 1);
  assert.equal(read(), meta);
  assert.ok(fs.existsSync(file));
  assert.equal(f.published.length, 0);
});
