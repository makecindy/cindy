import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, type AdmissionLease } from '@cindy/maker-core/handover-gate';
import { CLOUD_CLIENT_CHANNELS as c } from '../../../../desktop/src/shared/cloudSettingsChannels.js';
import { cloudClientOpenSchema } from '../../../../desktop/src/shared/cloudSettingsClient.js';
import { settingsWebCommandSchema } from '../../../../desktop/src/shared/settingsWeb.js';
import { admitHostProfile } from '../handover-admission.js';
import {
  cloudSettingsSessionChannels,
  createCloudSettingsSessionOwner,
  type CloudSettingsDocument,
} from './cloudSettingsSessionOwner.js';

const deviceId = 'cloud-a';
const instanceId = 'instance-a';
const target = {
  deviceId,
  instanceId,
  customLabel: 'Cloud A',
  nameSequence: 1,
  status: {
    deviceId,
    instanceId,
    desiredState: 'stopped',
    runtimeState: 'stopped',
    image: 'registry.example.test/cloud:0.1.108@sha256:' + 'a'.repeat(64),
    readiness: { ready: false },
    updateAvailable: false,
    latestReleaseTag: '0.1.108',
    upgrade: { state: 'idle' },
    observedAtMs: 100,
  },
};
const policy = {
  instanceId,
  revision: 'b'.repeat(64),
  defaultsRevision: 1,
  autoUpdate: true,
  raw: {
    policyMode: 'inherit',
    calendar: null,
    scheduledTaskPolicy: 'protect',
    pausedUntilMs: null,
  },
  effective: {
    source: 'inherit',
    calendar: {
      timezone: 'Asia/Shanghai',
      windows: [
        { id: 'daily', weekdays: [1, 2, 3, 4, 5, 6, 7], startLocal: '03:00', endLocal: '05:00' },
      ],
    },
  },
  executionMode: 'scheduled',
  nextEligibleAtMs: 10000,
  serverTimeMs: 100,
  windows: [],
};
const edit = {
  deviceId,
  change: {
    revision: policy.revision,
    defaultsRevision: 1,
    autoUpdate: false,
    policyMode: 'inherit',
  },
};
const wake = { deviceId, action: 'wake' };
const value = { maker: true, claudeCode: true, codex: true, pi: true };
const scopeError = /CLOUD_SETTINGS_SCOPE_CHANGED/;

function document() {
  const controller = new AbortController();
  return {
    ownerKey: 'owner',
    ownerGeneration: 17,
    signal: controller.signal,
    current: true,
    assertCurrent() {
      if (!this.current) throw Error('revoked document');
    },
    navigate: () => controller.abort(),
  };
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}

function origin(server: ReturnType<typeof createServer>) {
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

async function fixture(t: TestContext, legacy = false) {
  const root = mkdtempSync(join(tmpdir(), 'cloud-owner-'));
  const profileDir = join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = join(root, 'source');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const resources: (() => void)[] = [];
  t.after(() => {
    for (const dispose of resources.reverse()) dispose();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(importSource);
  const state = {
    held: false,
    cutover: true,
    identity: { key: 'owner', generation: 17, baseUrl: 'https://fixture.invalid', accessToken: 'fixture' },
    beforeDispatch: (_path: string, _method: string) => {},
    afterCommit: () => {},
    beforeReply: async () => {},
    afterPower: () => {},
    afterPolicy: () => {},
    beforeUpgrade: async () => {},
    afterUpgrade: () => {},
    loseUpgradeReply: false,
    runningForUpgrade: false,
    upgradeStatus: {
      instanceId,
      latestReleaseTag: '0.1.109',
      updateAvailable: true,
      manualUpgrade: true,
      operation: null as { operationId: string; phase: string; active: boolean; updatedAtMs: number } | null,
    },
    beforeReceipt: async () => {},
    beforePower: async () => {},
    loseReply: false,
    redirect: '',
  };
  const proof = {
    target: profileDir,
    importSource,
    assertCurrent() {
      if (!state.cutover) throw Error('retired');
    },
    verifyRetirement: async (profile: string) => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    } as const),
  };
  let native = false;
  const occupancy = legacy
    ? await acquireHostAdmission(profileDir, {
        assertWritable() {
          proof.assertCurrent();
          if (state.held) throw Error('held');
        },
        async verifyRetirement(profile) { await proof.verifyRetirement(profile); },
        async fenceDatabases() {},
      }, true)
    : await admitHostProfile(profileDir, profileDir, proof, () => native && state.held);
  resources.push(occupancy.release);
  const real: (AdmissionLease & { assertDeliveryCurrent?(): void }) | null = occupancy.admission;
  assert.ok(real);
  native = !!real.assertDeliveryCurrent;
  const lease = native || legacy ? real : {
    profile: real.profile,
    assertDeliveryCurrent: real.assertCurrent,
    assertCurrent() {
      real.assertCurrent();
      if (state.held) throw Error('held');
    },
  };
  const ledger = join(profileDir, 'writer-admission.sqlite');
  function replaceLedger() {
    if (process.platform === 'win32') linkSync(ledger, ledger + '.link');
    else {
      renameSync(ledger, ledger + '.old');
      writeFileSync(ledger, '');
    }
  }

  const db = new DatabaseSync(join(root, 'remote.sqlite'));
  resources.push(() => db.close());
  db.exec('CREATE TABLE changes(id TEXT PRIMARY KEY, session TEXT, request TEXT UNIQUE, response TEXT)');
  const sessions = new Map<string, { runtimeId: string; operationId: string; actionId: string }>();
  const history: string[] = [];
  const failures: unknown[] = [];
  const stateParam = randomUUID();
  const errors = () => assert.deepEqual(failures, []);
  async function serve(req: IncomingMessage, res: ServerResponse) {
    const path = req.url!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const send = (result: unknown) => { res.end(JSON.stringify(result)); };
    history.push(req.method + ' ' + path);
    if (path === '/instance-login/api/manage/instances') {
      return send({ instances: [state.runningForUpgrade ? {
        ...target,
        status: { ...target.status, desiredState: 'running', runtimeState: 'running', readiness: { ready: true }, updateAvailable: true },
      } : target] });
    }
    if (path.endsWith('/maintenance/upgrade')) {
      if (req.method === 'GET') return send(state.upgradeStatus);
      assert.equal(req.method, 'POST');
      assert.equal(typeof body.requestId, 'string');
      await state.beforeUpgrade();
      state.afterUpgrade();
      if (state.loseUpgradeReply) return res.destroy();
      const operation = { operationId: 'upg-' + body.requestId, phase: 'updating', active: true, updatedAtMs: 200 };
      return send({ operation });
    }
    if (path.endsWith('/wake')) {
      assert.equal(body.instanceId, instanceId);
      await state.beforePower();
      state.afterPower();
      return send({});
    }
    if (path.endsWith('/maintenance')) {
      if (req.method === 'GET') return send(policy);
      assert.equal(req.method, 'PATCH');
      assert.equal(body.scheduledTaskPolicy, 'protect');
      state.afterPolicy();
      return send({ ...policy, autoUpdate: body.autoUpdate });
    }
    if (path.endsWith('/sessions')) {
      const sessionId = randomUUID();
      const runtimeId = randomUUID();
      sessions.set(sessionId, { runtimeId, operationId: randomUUID(), actionId: randomUUID() });
      return send({ instanceId, deviceId, sessionId, runtimeId, domains: ['memory'], managementV1: true });
    }
    const sessionId = path.split('/')[6]!;
    const session = sessions.get(sessionId);
    assert.ok(session);
    if (req.method === 'DELETE') {
      sessions.delete(sessionId);
      return send({});
    }
    if (path.endsWith('/heartbeat')) return send({});
    if (req.method === 'GET') {
      const id = path.split('/').at(-1)!;
      const row = db.prepare('SELECT response FROM changes WHERE request=? AND session=?').get(id, sessionId);
      assert.ok(row);
      return send(JSON.parse(String(row.response)));
    }
    assert.equal(body.runtimeId, session.runtimeId);
    const command = settingsWebCommandSchema.parse(body.command);
    const { operationId, actionId } = session;
    const requestId = body.requestId;
    const reply = (result: object) => ({ requestId, status: 'complete', result: { ok: true, ...result } });
    if (command.kind === 'read') {
      return send(reply({ settings: {
        domain: 'memory', revision: 'r1', status: 'ready', operationId, value,
        defaults: value, isCustomized: false, customizedKeys: [],
      } }));
    }
    if (command.kind === 'manage') {
      const action = command.command;
      history.push(action.operation);
      if (action.operation === 'list') {
        return send(reply({ management: {
          kind: 'page', section: 'providers', items: [{
            id: 'item', label: 'Provider', status: 'available',
            actions: [{ id: actionId, label: 'Connect', intent: 'authorize', fields: [], expiresAt: Date.now() + 60000 }],
          }],
        } }));
      }
      const running = action.operation === 'run';
      const url = new URL('https://fixture.invalid/authorize');
      url.searchParams.set('redirect_uri', state.redirect);
      url.searchParams.set('state', stateParam);
      return send(reply({ management: {
        kind: 'operation', operationId: action.operationId,
        phase: running ? 'waiting' : action.operation === 'cancel' ? 'cancelled' : 'succeeded',
        ...(running && state.redirect ? { prompt: { kind: 'callback', url: url.href, expiresAt: Date.now() + 60000 } } : {}),
      } }));
    }
    const saved = reply({ receipt: {
      status: 'saved', saved: true, operationId, domain: 'memory', revision: 'r2', application: 'next_agent_start',
    } });
    if (command.kind === 'update') {
      assert.equal(command.change.operationId, operationId);
      db.prepare('INSERT INTO changes VALUES(?,?,?,?)').run(operationId, sessionId, requestId, JSON.stringify(saved));
      state.afterCommit();
      await state.beforeReply();
      if (state.loseReply) return res.destroy();
      return send(saved);
    }
    assert.equal(command.kind, 'receipt');
    assert.ok(db.prepare('SELECT id FROM changes WHERE id=? AND session=?').get(operationId, sessionId));
    await state.beforeReceipt();
    send(saved);
  }
  const server = createServer((req, res) => {
    void serve(req, res).catch(error => {
      failures.push(error);
      res.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  resources.push(() => {
    server.close();
    server.closeAllConnections();
  });
  const endpoint = origin(server);
  const lifetime = new AbortController();
  const timers = new Set<() => Promise<void>>();
  const ports = {
    profileDir,
    lease,
    lifetime: lifetime.signal,
    identity: () => state.identity,
    async outboundFetch(input: Parameters<typeof fetch>[0], init?: RequestInit, guard?: () => void) {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://fixture.invalid');
      await Promise.resolve();
      state.beforeDispatch(url.pathname, init!.method!);
      guard!();
      return fetch(endpoint + url.pathname, init);
    },
    keepAlive(refresh: () => Promise<void>) {
      timers.add(refresh);
      return () => { timers.delete(refresh); };
    },
  };
  const owner = createCloudSettingsSessionOwner(ports);
  resources.push(owner.dispose);
  const { invoke } = owner;
  const open = async (doc: CloudSettingsDocument, signal?: AbortSignal) =>
    cloudClientOpenSchema.parse(await invoke(doc, c.open, { deviceId }, signal));
  async function prepare(doc: CloudSettingsDocument) {
    const { handle } = await open(doc);
    const read = await invoke(doc, c.read, { handle, domains: ['memory'] });
    assert.ok(Array.isArray(read) && read[0]?.ok && 'settings' in read[0] && read[0].settings.status === 'ready');
    const operationId = read[0].settings.operationId;
    return {
      handle, operationId,
      save: (signal?: AbortSignal) => invoke(doc, c.save, {
        handle, change: { operationId, domain: 'memory', set: { maker: false }, expectedRevision: 'r1' },
      }, signal),
      receipt: () => invoke(doc, c.receipt, { handle, operationId }),
    };
  }
  async function authorize(doc: CloudSettingsDocument, handle: string, signal?: AbortSignal) {
    const list = await invoke(doc, c.manage, { handle, command: { operation: 'list', section: 'providers' } });
    assert.ok(list && 'management' in list && list.management.kind === 'page');
    const actionId = list.management.items[0]!.actions[0]!.id;
    await invoke(doc, c.manage, {
      handle, command: { operation: 'run', actionId, operationId: randomUUID(), values: {} },
    }, signal);
  }
  return {
    ports, state, timers, invoke, open, prepare, authorize, history, lifetime, native, stateParam,
    errors, replaceLedger, release: occupancy.release, dispose: owner.dispose,
    writes: () => Number(db.prepare('SELECT count(*) AS n FROM changes').get()!.n),
  };
}

test('two authenticated documents interleave saves without exchanging handles or receipts', async t => {
  const f = await fixture(t);
  const a = document(), b = document();
  const left = await f.prepare(a);
  const right = await f.prepare(b);
  assert.notEqual(left.handle, right.handle);
  assert.equal(f.timers.size, 2);
  const before = f.history.length;
  await assert.rejects(f.invoke(b, c.read, { handle: left.handle, domains: ['memory'] }), scopeError);
  await assert.rejects(f.invoke(a, c.close, { handle: right.handle }), scopeError);
  assert.equal(f.history.length, before);
  const [r, l] = await Promise.all([right.save(), left.save()]);
  assert.ok(r && 'receipt' in r && r.receipt.status === 'saved' && r.receipt.operationId === right.operationId);
  assert.ok(l && 'receipt' in l && l.receipt.status === 'saved' && l.receipt.operationId === left.operationId);
  assert.equal(f.writes(), 2);
  await assert.rejects(left.save(), /NOT_READY/);
  await assert.rejects(f.invoke(b, c.receipt, { handle: right.handle, operationId: left.operationId }), scopeError);
  assert.deepEqual(await right.receipt(), r);
  await f.invoke(b, c.close, { handle: right.handle });
  assert.equal(f.timers.size, 1);
  assert.deepEqual(await left.receipt(), l);
  a.navigate();
  assert.equal(f.timers.size, 0);
  f.errors();
});

test('close invalidates the original handle while its receipt is in flight', async t => {
  const f = await fixture(t);
  const a = document();
  const { save, receipt, handle } = await f.prepare(a);
  await save();
  const entered = barrier(), gate = barrier();
  f.state.beforeReceipt = async () => {
    entered.release();
    await gate.wait;
  };
  const rejected = assert.rejects(receipt(), scopeError);
  await entered.wait;
  try {
    await f.invoke(a, c.close, { handle });
    assert.equal(f.timers.size, 0);
    assert.equal(f.history.filter(row => row.startsWith('DELETE')).length, 1);
  } finally {
    gate.release();
  }
  await rejected;
  const next = await f.open(a);
  assert.notEqual(next.handle, handle);
  await assert.rejects(receipt(), scopeError);
  assert.equal(f.writes(), 1);
  f.errors();
});

test('document termination synchronously drops heartbeats and token renewal preserves the session', async t => {
  const f = await fixture(t);
  const a = document(), b = document();
  const request = new AbortController();
  await f.open(a, request.signal);
  request.abort();
  const [refresh] = f.timers;
  f.state.identity.accessToken = 'replacement';
  await refresh!();
  assert.equal(f.history.filter(v => v.endsWith('/heartbeat')).length, 1);
  await f.open(b);
  a.navigate();
  assert.equal(f.timers.size, 1);
  await refresh!();
  assert.equal(f.history.filter(v => v.endsWith('/heartbeat')).length, 1);
  await assert.rejects(f.open(a), scopeError);
  f.lifetime.abort();
  assert.equal(f.timers.size, 0);
  await assert.rejects(f.open(b), scopeError);
  f.errors();
});

test('only the owning document can cancel a pending management authorization', async t => {
  const f = await fixture(t);
  const a = document();
  const { handle } = await f.open(a);
  await f.authorize(a, handle);
  await assert.rejects(f.invoke(document(), c.cancelAuthorizations, { handle }), scopeError);
  assert.equal(f.history.includes('cancel'), false);
  await f.invoke(a, c.cancelAuthorizations, { handle });
  await f.invoke(a, c.close, { handle });
  assert.equal(f.history.filter(name => name === 'cancel').length, 1);
  f.errors();
});

test('the original callback survives completion of its initiating request and submits once', async t => {
  const f = await fixture(t);
  const doc = document();
  const { handle } = await f.open(doc);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  f.state.redirect = origin(probe) + '/auth/callback';
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const request = new AbortController();
  await f.authorize(doc, handle, request.signal);
  request.abort();
  const url = new URL(f.state.redirect);
  url.searchParams.set('code', 'synthetic');
  url.searchParams.set('state', f.stateParam);
  const response = await fetch(url, { headers: { connection: 'close' } });
  await response.text();
  assert.equal(response.status, 200);
  assert.equal(f.history.filter(name => name === 'respond').length, 1);
  f.errors();
});

test('power and policy share an instance lock across windows and deliver after hold', async t => {
  const f = await fixture(t);
  const a = document(), b = document();
  const started = barrier(), gate = barrier();
  f.state.beforePower = async () => {
    started.release();
    await gate.wait;
  };
  f.state.afterPower = () => { f.state.held = true; };
  const power = f.invoke(a, c.instancePower, wake);
  await Promise.race([started.wait, power]);
  try {
    await assert.rejects(f.invoke(b, c.instancePolicy, edit), /BUSY/);
  } finally {
    gate.release();
  }
  await power;
  assert.equal(f.state.held, true);
  await assert.rejects(f.invoke(b, c.instancePolicy, edit), scopeError);
  f.state.held = false;
  f.state.afterPolicy = () => { f.state.held = true; };
  const result = await f.invoke(b, c.instancePolicy, edit);
  assert.ok(result && 'autoUpdate' in result && !result.autoUpdate);
  assert.equal(f.history.filter(v => v.startsWith('PATCH')).length, 1);
  assert.equal(f.history.filter(v => v.endsWith('/wake')).length, 1);
  f.errors();
});

test('no admission, wrong profile, unsupported channel and malformed input cannot dispatch', async t => {
  const f = await fixture(t);
  assert.throws(() => createCloudSettingsSessionOwner({ ...f.ports, lease: null }), scopeError);
  assert.throws(() => createCloudSettingsSessionOwner({ ...f.ports, profileDir: tmpdir() }), /PROFILE_MISMATCH/);
  await assert.rejects(f.open({ ...document(), ownerKey: 'foreign' }), scopeError);
  await assert.rejects(f.open({ ...document(), ownerGeneration: 16 }), scopeError);
  assert.equal(cloudSettingsSessionChannels.length, 10);
  await assert.rejects(f.invoke(document(), c.instanceClaim as typeof c.instancePower, wake), /UNSUPPORTED/);
  await assert.rejects(f.invoke(document(), c.open, { deviceId, owner: 'other' }), /INVALID_PARAMS/);
  await assert.rejects(f.invoke(document(), c.instanceUpgrade, { deviceId, requestId: 'not-a-uuid' }), /INVALID_PARAMS/);
  assert.deepEqual(f.history, []);
});

test('instance upgrade enforces running preconditions, shares instance lock, survives hold-only delivery, and blocks unconfirmed replays', async t => {
  const f = await fixture(t);
  const a = document(), b = document();
  const req1 = randomUUID();
  await assert.rejects(f.invoke(a, c.instanceUpgrade, { deviceId, requestId: req1 }), /CLOUD_SETTINGS_CONFLICT/);
  assert.equal(f.history.filter(v => v.startsWith('POST ') && v.endsWith('/maintenance/upgrade')).length, 0);

  f.state.runningForUpgrade = true;
  f.state.upgradeStatus.manualUpgrade = false;
  await assert.rejects(f.invoke(a, c.instanceUpgrade, { deviceId, requestId: req1 }), /CLOUD_SETTINGS_UNSUPPORTED/);
  f.state.upgradeStatus.manualUpgrade = true;

  const started = barrier(), gate = barrier();
  f.state.beforeUpgrade = async () => {
    started.release();
    await gate.wait;
  };
  f.state.afterUpgrade = () => { f.state.held = true; };
  const upgrade = f.invoke(a, c.instanceUpgrade, { deviceId, requestId: req1 });
  await Promise.race([started.wait, upgrade]);
  try {
    await assert.rejects(f.invoke(b, c.instancePolicy, edit), /BUSY/);
  } finally {
    gate.release();
  }
  const op = await upgrade;
  assert.deepEqual(op, { operationId: 'upg-' + req1, phase: 'updating', active: true, updatedAtMs: 200 });
  assert.equal(f.state.held, true);
  await assert.rejects(f.invoke(b, c.instanceUpgrade, { deviceId, requestId: randomUUID() }), scopeError);

  f.state.held = false;
  f.state.beforeUpgrade = async () => {};
  f.state.afterUpgrade = () => {};
  f.state.loseUpgradeReply = true;
  const req2 = randomUUID();
  await assert.rejects(f.invoke(a, c.instanceUpgrade, { deviceId, requestId: req2 }), /CLOUD_SETTINGS_SAVE_UNCONFIRMED/);
  f.state.loseUpgradeReply = false;
  await assert.rejects(f.invoke(a, c.instanceUpgrade, { deviceId, requestId: req2 }), /CLOUD_SETTINGS_SAVE_UNCONFIRMED/);
  await assert.rejects(f.invoke(a, c.instanceUpgrade, { deviceId, requestId: randomUUID() }), /CLOUD_SETTINGS_SAVE_UNCONFIRMED/);
  assert.equal(f.history.filter(v => v.startsWith('POST ') && v.endsWith('/maintenance/upgrade')).length, 2);

  f.state.upgradeStatus.latestReleaseTag = '0.1.110';
  const req3 = randomUUID();
  const nextOp = await f.invoke(a, c.instanceUpgrade, { deviceId, requestId: req3 });
  assert.deepEqual(nextOp, { operationId: 'upg-' + req3, phase: 'updating', active: true, updatedAtMs: 200 });
  assert.equal(f.history.filter(v => v.startsWith('POST ') && v.endsWith('/maintenance/upgrade')).length, 3);
  f.errors();
});

test('instance upgrade stops before POST when hold arrives at dispatch and withholds delivery under legacy strict lease', async t => {
  const f = await fixture(t);
  f.state.runningForUpgrade = true;
  f.state.beforeDispatch = (pathname, method) => {
    if (method === 'POST' && pathname.endsWith('/maintenance/upgrade')) f.state.held = true;
  };
  await assert.rejects(f.invoke(document(), c.instanceUpgrade, { deviceId, requestId: randomUUID() }), scopeError);
  assert.equal(f.history.filter(v => v.startsWith('POST ') && v.endsWith('/maintenance/upgrade')).length, 0);

  const legacy = await fixture(t, true);
  legacy.state.runningForUpgrade = true;
  legacy.state.afterUpgrade = () => { legacy.state.held = true; };
  await assert.rejects(legacy.invoke(document(), c.instanceUpgrade, { deviceId, requestId: randomUUID() }), scopeError);
  assert.equal(legacy.history.filter(v => v.startsWith('POST ') && v.endsWith('/maintenance/upgrade')).length, 1);
  f.errors();
  legacy.errors();
});

for (const lost of [false, true]) {
  test('committed save survives hold without replay, lost reply=' + lost, async t => {
    const f = await fixture(t);
    const a = document();
    const { save, receipt } = await f.prepare(a);
    f.state.loseReply = lost;
    f.state.afterCommit = () => { f.state.held = true; };
    const result = await save();
    assert.ok(result && 'receipt' in result && result.receipt.status === 'saved');
    assert.equal(f.state.held, true);
    assert.equal(f.writes(), 1);
    assert.equal(f.history.filter(v => v.includes('/requests/')).length, Number(lost));
    await assert.rejects(receipt(), scopeError);
    f.state.held = false;
    assert.deepEqual(await receipt(), result);
    assert.equal(f.writes(), 1);
    f.errors();
  });
}

test('legacy occupancy rechecks the strict lease even after a commit', async t => {
  const f = await fixture(t, true);
  const { save } = await f.prepare(document());
  f.state.afterCommit = () => { f.state.held = true; };
  await assert.rejects(save(), scopeError);
  assert.equal(f.writes(), 1);
  assert.equal(f.timers.size, 0);
  f.errors();
});

const invalidations = {
  release: (f) => f.release(),
  ledger: (f) => f.replaceLedger(),
  cutover: (f) => { f.state.cutover = false; },
  account: (f) => { f.state.identity.key = 'successor'; },
  generation: (f) => { f.state.identity.generation++; },
  realm: (f) => { f.state.identity.baseUrl = 'https://other.invalid'; },
  revoke: (_f, doc) => { doc.current = false; },
  navigation: (_f, doc) => doc.navigate(),
  abort: (_f, _doc, request) => request.abort(),
  shutdown: (f) => f.dispose(),
} satisfies Record<string, (
  f: Awaited<ReturnType<typeof fixture>>, doc: ReturnType<typeof document>, request: AbortController,
) => void>;

for (const [name, invalidate] of Object.entries(invalidations)) {
  test('last dispatch refuses ' + name, async t => {
    const f = await fixture(t);
    const doc = document(), request = new AbortController();
    const { save } = await f.prepare(doc);
    const before = f.history.length;
    f.state.beforeDispatch = () => invalidate(f, doc, request);
    await assert.rejects(save(request.signal), scopeError);
    assert.equal(f.history.length, before);
    assert.equal(f.writes(), 0);
    f.errors();
  });

  test('committed delivery refuses ' + name, async t => {
    const f = await fixture(t);
    const doc = document(), request = new AbortController();
    const { save } = await f.prepare(doc);
    f.state.afterCommit = () => invalidate(f, doc, request);
    await assert.rejects(save(request.signal), scopeError);
    assert.equal(f.writes(), 1);
    if (name === 'abort') assert.equal(f.timers.size, 1);
    else assert.equal(f.timers.size, 0);
    f.errors();
  });
}

test('hold after proxy resolution stops the write and keeps the document usable', async t => {
  const f = await fixture(t);
  const doc = document();
  const { save, handle } = await f.prepare(doc);
  const before = f.history.length;
  f.state.beforeDispatch = () => { f.state.held = true; };
  await assert.rejects(save(), scopeError);
  assert.equal(f.history.length, before);
  assert.equal(f.writes(), 0);
  f.state.beforeDispatch = () => {};
  f.state.held = false;
  await f.invoke(doc, c.read, { handle, domains: ['memory'] });
  f.errors();
});

test('a heartbeat blocked by hold cannot discard a committed save awaiting delivery', async t => {
  const f = await fixture(t);
  const doc = document();
  const { save } = await f.prepare(doc);
  const [refresh] = f.timers;
  const committed = barrier(), gate = barrier();
  f.state.beforeReply = async () => { committed.release(); await gate.wait; };
  f.state.beforeDispatch = path => {
    if (path.endsWith('/heartbeat')) f.state.held = true;
  };
  const pending = save();
  await Promise.race([committed.wait, pending]);
  await refresh!();
  gate.release();
  const result = await pending;
  assert.ok(result && 'receipt' in result && result.receipt.status === 'saved');
  assert.equal(f.state.held, true);
  assert.equal(f.writes(), 1);
  assert.equal(f.history.some(row => row.endsWith('/heartbeat')), false);
  assert.equal(f.timers.size, 1);
  f.errors();
});
