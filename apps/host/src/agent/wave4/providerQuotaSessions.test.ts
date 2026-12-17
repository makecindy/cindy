import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { ProviderAccountUsageResult } from '../../../../desktop/src/shared/providerAccountUsage.js';
import { QIANFAN_PERSONAL_DASHBOARD } from '../../../../desktop/src/shared/qianfanPersonalUsage.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createProviderQuotaSessions } from './providerQuotaSessions.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';

const ownerId = 'owner';
const entry: HostIpcEntry = {
  channel: 'fixture:quota', nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'], access: 'write',
  params: [{ type: 'string' }, { type: 'json' }], result: { type: 'json' },
};

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

function close(server: http.Server) {
  server.closeAllConnections();
  return new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(t: TestContext, legacy = false) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'quota-session-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  let held = false;
  let generation = 0;
  const hold = () => { held = true; generation++; };
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      assert.equal(root, profile);
      assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId });

  const db = new Database(path.join(profile, 'providers.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const reinstall = () => setCurrentDbClient(client, ownerId);
  reinstall();
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  db.exec(`CREATE TABLE providers(id TEXT PRIMARY KEY, source TEXT, used INTEGER, state TEXT);
    INSERT INTO providers VALUES ('b','bailian',17,'off'), ('b2','bailian',8,'off'),
      ('q','qianfan',24,'off'), ('d','credential',39,'off')`);
  const row = (id: string) => db.prepare('SELECT * FROM providers WHERE id=?').get(id) as {
    source: 'credential' | 'bailian' | 'qianfan'; used: number; state: string;
  };
  const state = {
    partition: {}, bindingGeneration: 1, calls: [] as string[], writes: 0,
    before: undefined as (() => Promise<void> | void) | undefined,
    after: undefined as (() => Promise<void> | void) | undefined,
    afterHandler: undefined as (() => void) | undefined,
  };
  function write(id: string, value: string) {
    const result = db.prepare('UPDATE providers SET state=? WHERE id=?').run(value, id);
    state.writes += result.changes;
  }
  function usage(id: string): ProviderAccountUsageResult {
    const { source, used } = row(id);
    const fetchedAt = 120;
    const ready = { status: 'ready', stale: false } as const;
    if (source === 'bailian') return { ...ready, snapshot: {
      kind: 'bailian-personal-quota', usedPercent: used, resetsAt: null, fetchedAt,
    } };
    if (source === 'qianfan') return { ...ready, snapshot: {
      kind: 'qianfan-personal-quota', used, total: 100, unit: 'credits', expiresAt: 900, fetchedAt,
    } };
    return { ...ready, snapshot: { kind: 'deepseek-balance', fetchedAt, isAvailable: true, balances: [
      { currency: 'CNY', totalBalance: String(used), grantedBalance: '0', toppedUpBalance: String(used) },
    ] } };
  }
  const owner = getActiveDataOwnerPushStamp;
  const admission = legacy ? { profile, assertCurrent: lease.assertCurrent } : lease;
  const controllers = createHostConfirmations({ current: () => owner().dataOwnerId === ownerId });
  cleanup.after(() => controllers.close());
  const documents = new Map<number, DocumentRegistration>();
  const partitionLife = new AbortController();
  const sessions = createProviderQuotaSessions({
    binding(registration) {
      for (const [senderId, doc] of documents) {
        if (doc === registration) return { senderId, signal: partitionLife.signal };
      }
      return null;
    },
    current(senderId) {
      const document = documents.get(senderId);
      if (!document || document.signal.aborted) return null;
      return { profile, senderId, document, owner: ownerId, ownerGeneration: owner().ownerGeneration,
        lease: admission, held, holdGeneration: generation, bindingGeneration: state.bindingGeneration,
        partition: state.partition };
    },
    quota: {
      source(target, request) {
        assert.equal(target.partition, state.partition);
        return row(request.providerId).source;
      },
      async read(op, request) {
        state.calls.push(['read', request.providerId, request.agent, request.forceRefresh].join('/'));
        await state.before?.();
        op.assertCurrent();
        const result = usage(request.providerId);
        await state.after?.();
        return result;
      },
      async bailian(op, id, action, original) {
        state.calls.push('bailian/' + action);
        await state.before?.();
        if (action === 'confirm') assert.equal(original, row(id).state);
        const confirmationId = randomUUID();
        op.assertCurrent();
        write(id, action === 'connect' ? confirmationId : action);
        await state.after?.();
        if (action === 'connect') return { status: 'unavailable', error: 'bailian-confirmation-required',
          bailianCodingBinding: { state: 'pending', confirmationId } };
        return usage(id);
      },
      async qianfan(op, id, action) {
        state.calls.push('qianfan/' + action);
        await state.before?.();
        op.assertCurrent();
        write(id, action);
        await state.after?.();
        return usage(id);
      },
    },
    scope(ctx) {
      const captured = controllers.captureDocument(ctx, owner, { assertCurrent: lease.assertDeliveryCurrent });
      if (!captured) return null;
      if (![...documents.values()].includes(captured.registration)) {
        documents.set(documents.size + 1, captured.registration);
      }
      const before = generation;
      return { ...captured, assertBeforeCommit() {
        captured.assertCurrent();
        lease.assertCurrent();
        assert.equal(before, generation);
      } };
    },
  });
  cleanup.after(() => sessions.close());
  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner, assertWritable: () => lease.assertCurrent(),
    bindings: { [entry.channel]: async ([action, input], ctx) => {
      const key = action === 'usage' ? 'maker:provider:account-usage'
        : action === 'bailian' ? 'maker:provider:bailian-quota-connection'
        : action === 'qianfan' ? 'maker:provider:qianfan-quota-connection' : assert.fail('Unknown operation');
      const result = await sessions[key](ctx, input as Parameters<typeof sessions['maker:provider:bailian-quota-connection']>[1]);
      state.afterHandler?.();
      return result;
    } },
  });
  const secret = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token: secret, ipcRoute: route, events: createEventHub(), readSessionOwnerStamp: owner,
    isOwnerReady: () => !!owner().dataOwnerId,
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(document: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) {
          return disconnect.registerDocument(document, owner(), deliver);
        },
      });
    },
  });
  const host = await listen(server);
  cleanup.after(() => close(server));

  async function open() {
    const stream = new AbortController();
    const stamp = owner();
    const doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + secret, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': ownerId, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const events = await fetch(host + '/events?protocol=2&confirmations=1', { headers, signal: stream.signal });
    assert.equal(events.status, 200);
    const reading = events.text().catch(error => {
      if (!stream.signal.aborted) throw error;
    });
    cleanup.after(async () => { stream.abort(); await reading; });
    async function post(channel: string, input: object, connection: string = headers['x-cindy-model-connection'], web = false) {
      const response = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, ...(web ? { origin: host } : {}), 'content-type': 'application/json', 'x-cindy-model-connection': connection,
          'x-cindy-ipc-document': doc, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await response.json() as { result?: unknown; error?: unknown };
      if (!response.ok) throw Error(response.status + ' ' + JSON.stringify(body.error));
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(typeof ticket, 'string');
    return {
      connection: headers['x-cindy-model-connection'],
      invoke: (action: string, input: object, connection?: string, web = false) =>
        post(entry.channel, { args: [action, input], documentTicket: ticket }, connection, web) as Promise<ProviderAccountUsageResult>,
      navigate: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
      disconnect: () => stream.abort(),
    };
  }
  return { open, db, state, row, hold, reinstall, usage, partitionLife, documents, release: occupancy.release, sessions };
}

const connect = { providerId: 'b', action: 'connect' };
const qianfan = { providerId: 'q', action: 'connect' };
function confirm(value: ProviderAccountUsageResult) {
  const binding = value.bailianCodingBinding;
  assert.ok(binding?.state === 'pending');
  return { providerId: 'b', action: 'confirm', confirmationId: binding.confirmationId };
}

test('account usage follows the original provider and returns measured snapshots', async t => {
  const f = await fixture(t);
  const a = await f.open();
  for (const providerId of ['b', 'q', 'd']) {
    const result = await a.invoke('usage', { providerId, agent: 'claude-code', forceRefresh: true });
    const expected = f.usage(providerId);
    if (providerId === 'q') expected.dashboardUrl = QIANFAN_PERSONAL_DASHBOARD;
    assert.deepEqual(result, expected);
    assert.equal(f.state.calls.at(-1), 'read/' + providerId + '/claude-code/true');
  }
  assert.equal(f.state.writes, 0);
});

test('Bailian aliases survive the first reply but cannot cross windows or providers', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open();
  const ticket = confirm(await a.invoke('bailian', connect));
  const original = f.row('b').state;
  assert.notEqual(ticket.confirmationId, original);
  await assert.rejects(b.invoke('bailian', ticket));
  await assert.rejects(a.invoke('bailian', { ...ticket, providerId: 'b2' }));
  await assert.rejects(a.invoke('bailian', { ...ticket, confirmationId: original }));
  await assert.rejects(a.invoke('qianfan', { ...ticket, providerId: 'q' }));
  await assert.rejects(a.invoke('qianfan', { ...qianfan, confirmationId: ticket.confirmationId }));
  await assert.rejects(a.invoke('usage', ticket));
  assert.deepEqual(f.state.calls, ['bailian/connect']);
  assert.deepEqual(await a.invoke('bailian', ticket), f.usage('b'));
  await assert.rejects(a.invoke('bailian', ticket));
  assert.equal(f.row('b').state, 'confirm');
  await a.invoke('bailian', { ...connect, action: 'disconnect' });
  assert.equal(f.row('b').state, 'disconnect');
  assert.equal(f.state.writes, 3);
});

test('Qianfan uses its own partition connection and dashboard', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await assert.rejects(a.invoke('qianfan', connect));
  await assert.rejects(a.invoke('bailian', qianfan));
  const result = await a.invoke('qianfan', qianfan);
  assert.equal(result.dashboardUrl, QIANFAN_PERSONAL_DASHBOARD);
  assert.equal(f.row('q').state, 'connect');
  await a.invoke('qianfan', { ...qianfan, action: 'disconnect' });
  assert.deepEqual(f.state.calls, ['qianfan/connect', 'qianfan/disconnect']);
  assert.equal(f.row('q').state, 'disconnect');
  assert.equal(f.row('b').state, 'off');
});

test('only the original authenticated connection can issue a request', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open();
  await assert.rejects(a.invoke('bailian', connect, ''), /403/);
  await assert.rejects(a.invoke('bailian', connect, b.connection));
  await assert.rejects(a.invoke('bailian', connect, a.connection, true), /403/);
  assert.deepEqual(f.state.calls, []);
  await a.navigate();
  await assert.rejects(a.invoke('bailian', connect));
  assert.equal(f.state.writes, 0);
});

for (const cause of ['partition', 'binding', 'database epoch', 'account generation', 'partition retirement', 'lease']) {
  test('confirmation refuses a changed ' + cause, async t => {
    const f = await fixture(t);
    const a = await f.open();
    const ticket = confirm(await a.invoke('bailian', connect));
    if (cause === 'partition') f.state.partition = {};
    if (cause === 'binding') f.state.bindingGeneration++;
    if (cause === 'database epoch') f.reinstall();
    if (cause === 'account generation') commitVolatileAppSession('cloud', ownerId, true);
    if (cause === 'partition retirement') f.partitionLife.abort();
    if (cause === 'lease') f.release();
    await assert.rejects(a.invoke('bailian', ticket));
    assert.deepEqual(f.state.calls, ['bailian/connect']);
    assert.equal(f.state.writes, 1);
  });
}

for (const stage of ['before', 'after'] as const) {
  test('older connect cannot overwrite a newer ticket ' + stage + ' write', async t => {
    const f = await fixture(t);
    const a = await f.open();
    const b = await f.open();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.state[stage] = () => {
      f.state[stage] = undefined;
      entered.resolve();
      return resume.promise;
    };
    const older = assert.rejects(a.invoke('bailian', connect));
    await entered.promise;
    const newest = confirm(await b.invoke('bailian', connect).finally(resume.resolve));
    await older;
    assert.equal(f.state.writes, stage === 'before' ? 1 : 2);
    await b.invoke('bailian', newest);
    assert.equal(f.row('b').state, 'confirm');
  });
}

test('hold before dispatch or at the last write check leaves the partition untouched', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.state.before = f.hold;
  await assert.rejects(a.invoke('qianfan', qianfan));
  await assert.rejects(a.invoke('bailian', connect));
  assert.deepEqual(f.state.calls, ['qianfan/connect']);
  assert.equal(f.state.writes, 0);
  assert.equal(f.row('q').state, 'off');
});

for (const legacy of [false, true]) {
  test('hold following a confirmed write uses ' + (legacy ? 'conservative fallback' : 'delivery admission'), async t => {
    const f = await fixture(t, legacy);
    const a = await f.open();
    const ticket = confirm(await a.invoke('bailian', connect));
    f.state.after = f.hold;
    const result = a.invoke('bailian', ticket);
    if (legacy) await assert.rejects(result);
    else assert.deepEqual(await result, f.usage('b'));
    assert.equal(f.row('b').state, 'confirm');
    assert.equal(f.state.writes, 2);
  });
}

for (const cause of ['account', 'generation', 'lease', 'database', 'partition', 'source', 'shutdown']) {
  test('final reply rechecks ' + cause + ' after successful dispatch', async t => {
    const f = await fixture(t);
    const a = await f.open();
    f.state.afterHandler = () => {
      if (cause === 'account') commitVolatileAppSession('cloud', 'other', true);
      if (cause === 'generation') commitVolatileAppSession('cloud', ownerId, true);
      if (cause === 'lease') f.release();
      if (cause === 'database') f.reinstall();
      if (cause === 'partition') f.state.partition = {};
      if (cause === 'source') f.db.exec("UPDATE providers SET source='credential' WHERE id='q'");
      if (cause === 'shutdown') f.sessions.close();
    };
    await assert.rejects(a.invoke('qianfan', qianfan));
    assert.equal(f.row('q').state, 'connect');
    assert.equal(f.state.writes, 1);
  });
}

for (const change of ['reinstall', 'hold', 'lease'] as const) {
  test('a late ' + change + ' blocks a connection at the partition boundary', async t => {
    const f = await fixture(t);
    const a = await f.open();
    f.state.before = change === 'lease' ? f.release : f[change];
    await assert.rejects(a.invoke('bailian', connect));
    assert.deepEqual(f.state.calls, ['bailian/connect']);
    assert.equal(f.row('b').state, 'off');
    assert.equal(f.state.writes, 0);
  });
}

for (const cause of ['navigate', 'disconnect'] as const) {
  test(cause + ' retires the original document in flight', async t => {
    const f = await fixture(t);
    const a = await f.open();
    f.state.after = async () => {
      const document = f.documents.get(1)!;
      const retired = once(document.signal, 'abort');
      await a[cause]();
      await retired;
    };
    await assert.rejects(a.invoke('qianfan', qianfan));
    assert.ok(f.documents.get(1)?.signal.aborted);
    assert.equal(f.state.writes, 1);
  });
}
