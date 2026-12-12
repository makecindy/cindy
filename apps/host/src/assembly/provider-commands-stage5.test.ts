import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createProviderImportCommands } from '../../../desktop/src/main/provider-import/providerImportCommandsCore.js';
import { beginProviderImportConfirm, finishProviderImportConfirm } from '../../../desktop/src/main/provider-import/providerImport.js';
import { createProviderOAuthOwners, runProviderQuotaAction } from '../../../desktop/src/main/maker-ipc/providerCredentialCommandsCore.js';
import { captureProviderDiscovery } from '../../../desktop/src/main/maker-host/providerProbeCommandsCore.js';
import { attachProviderCommandDocument } from './provider-commands-stage5.js';

const owner = { dataOwnerId: 'A', generation: 1 };
const doc = { owner: 'A', generation: 1, realm: 'cn', document: 'd1' };

test('queued import binds its original owner and approved source bytes', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'provider-import-'));
  let database: Database.Database | undefined;
  t.after(async () => {
    database?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const db = database = new Database(path.join(root, 'synthetic.sqlite'));
  db.exec('CREATE TABLE confirmed (id TEXT UNIQUE)');
  const file = path.join(root, 'source.json');
  await fs.writeFile(file, JSON.stringify({ baseUrl: 'https://a.invalid/v1' }));
  const imports = createProviderImportCommands();
  let current = 'A';
  const assertOwner = () => assert.equal(current, 'A', 'original import owner');
  const wait = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const first = imports.confirm(true, true, assertOwner, () => { entered.resolve(); return wait.promise; });
  await entered.promise;
  await assert.rejects(imports.confirm(true, true, assertOwner, async () => undefined), /busy/);
  const queued = imports.confirm(true, false, assertOwner, async () => db.prepare('insert into confirmed values (?)').run(current));
  current = 'B';
  wait.resolve();
  await first;
  await assert.rejects(queued, /original import owner/);
  current = 'A';
  const result = await imports.scan(owner, { home: root, platform: process.platform, env: {} }, ['codex'], async source => {
    const config = JSON.parse(await fs.readFile(file, 'utf8'));
    return { source, entries: [{ ref: 'local', name: 'Fixture', endpoints: [{ agent: 'codex',
      protocol: 'openai-responses', baseUrl: config.baseUrl, models: [], apiKey: 'fixture-only-token' }] }] };
  }, async () => undefined, assertOwner);
  assert.ok(!JSON.stringify(result).includes('fixture-only-token'));
  const id = result.items[0]!.importId;
  imports.preview(id, owner, []);
  beginProviderImportConfirm(id, owner, []);
  try {
    const commit = async () => {
      await imports.confirmDestination(id, owner, async () => {
        await fs.writeFile(file, JSON.stringify({ baseUrl: 'https://b.invalid/v1' }));
        return true;
      }, assertOwner);
      db.prepare('insert into confirmed values (?)').run(id);
    };
    await assert.rejects(commit(), /source changed/);
    assert.deepEqual(db.prepare('select id from confirmed').all(), []);
  } finally { finishProviderImportConfirm(id, false); imports.cancel(id, owner); }
});

test('superseded OAuth cancel cannot delete the replacement credential', () => {
  const store = new Map([['provider', Buffer.from('synthetic-new')]]);
  let current = Symbol();
  let cancellations = 0;
  const owners = createProviderOAuthOwners({ current: (_id, generation) => current === generation,
    begin: () => current = Symbol(), finish() {}, cancel(id) { cancellations++; store.delete(id); }, cancelFailed() {} });
  const sender = { id: 1 };
  let activeAccount = 'A';
  const sameAccount = () => activeAccount === 'A';
  const old = owners.registerProviderOAuthOwner('provider', current, sender, 'old', sameAccount);
  current = Symbol();
  const latest = owners.registerProviderOAuthOwner('provider', current, sender, 'new', sameAccount);
  owners.cancelOwnedProviderOAuth(old);
  assert.equal(cancellations, 0);
  activeAccount = 'B';
  owners.cancelOwnedProviderOAuth(latest);
  assert.equal(cancellations, 0);
  activeAccount = 'A';
  owners.acceptingOAuthGenerations.add(current);
  owners.cancelOwnedProviderOAuth(latest);
  assert.deepEqual(store.get('provider'), Buffer.from('synthetic-new'));
  owners.acceptingOAuthGenerations.delete(current);
  owners.cancelOwnedProviderOAuth(latest);
  assert.equal(cancellations, 1);
  assert.equal(store.size, 0);
});

test('share revocation before dispatch, during transport and before delivery invalidates the original catalog', async () => {
  const share = { shareId: 'share-one', memberId: 'member', providerId: 'custom:p', providerLabel: 'P', hostDeviceId: 'host',
    deviceName: 'device', owner: { displayName: 'fixture', avatarUrl: null, region: 'cn' as const },
    status: 'active' as const, hostOnline: true, hostCapable: true };
  for (const phase of ['dispatch', 'response', 'realm', 'delivery']) {
    let epoch = 0, calls = 0;
    let checkDelivery: (() => void) | undefined;
    const activeDocument = { ...doc };
    const attached = attachProviderCommandDocument(() => activeDocument, () => {}, {
      publishMemory() {}, catalogs: () => ({ running: true, ready: true, shares: [share], epoch: () => epoch, find: () => share,
        registerReplyCheck(check) { checkDelivery = check; },
        invoke: async (_peer, _channel, _args, options) => {
          if (phase === 'dispatch') epoch++;
          if (phase === 'realm') activeDocument.realm = 'global';
          options?.preSend?.();
          calls++;
          if (phase === 'response') epoch++;
          return { ok: true, result: { providers: [] } };
        },
      }),
    });
    const result = attached.receivedCatalogs(true);
    if (phase === 'delivery') {
      assert.equal((await result).shares.length, 1);
      epoch++;
      assert.throws(() => checkDelivery!(), /share changed/i);
    } else await assert.rejects(result, phase === 'realm' ? /document changed/i : /share changed/i);
    assert.equal(calls, phase === 'dispatch' || phase === 'realm' ? 0 : 1);
  }
});

test('quota adapters require local authority before refreshing or disconnecting', async () => {
  let calls = 0;
  const partitions = new Set(['A', 'B']);
  let account = 'B';
  const guard = () => assert.equal(account, 'A', 'quota account changed');
  const disconnect = async () => { calls++; partitions.delete(account); };
  await assert.rejects(runProviderQuotaAction(guard, true, disconnect), /quota account changed/);
  account = 'A';
  await assert.rejects(runProviderQuotaAction(guard, false, disconnect), /local renderer/);
  assert.equal(calls, 0);
  await runProviderQuotaAction(guard, true, disconnect);
  assert.deepEqual([...partitions], ['B']);
});

test('a replaced document cannot overwrite memory and a rotated route cannot issue a listing receipt', () => {
  let current = { ...doc }, effort = '';
  const attach = () => attachProviderCommandDocument(() => current, () => {}, {
    publishMemory: snapshot => { effort = snapshot['pi:p']!.effortByModel.model!; },
  });
  const memory = (value: string) => ({ 'pi:p': { effortByModel: { model: value }, fastByModel: {} } });
  const old = attach();
  current = { ...doc, document: 'd2' };
  attach().syncMemory(memory('high'));
  assert.throws(() => old.syncMemory(memory('low')), /document changed/);
  assert.equal(effort, 'high');
  let revision = 3;
  const request = captureProviderDiscovery(new Map(), 'pi:p', () => true, () => revision, () => 1);
  revision++;
  assert.equal(request.current(), false);
});

test('explicit deployment probe sends only scoped GETs to its approved transport', async t => {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const attached = attachProviderCommandDocument(() => doc, () => {}, {
    publishMemory() {}, probe: { outbound: fetch, catalog: async (spec, transport) => {
      const response = await transport!(spec.modelsUrl!);
      await response.json();
      return { ok: true, models: [] };
    } },
  });
  await attached.detect('http://127.0.0.1:' + addr.port + '/v1', new AbortController().signal);
  assert.equal(calls, 6);
});
