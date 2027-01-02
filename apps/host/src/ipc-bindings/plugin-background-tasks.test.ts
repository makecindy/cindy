import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { findHostIpcEntry, HOST_IPC_FAMILIES, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createPluginBackgroundTaskHandlers } from '../../../desktop/src/main/maker-ipc/pluginHiddenTasks.js';
import { deliverPluginRead, isAccountScopedPluginRead } from '../../../desktop/src/main/plugin-usage/historyDelivery.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { createSetSessionHidden } from '../../../desktop/src/main/localDb/ipc/sessionHiddenCore.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostGhostsIpcService, type HostGhostsIpcServiceDeps } from '../plugins/ghosts-ipc-service.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { ghostsIpcBindings } from './ghosts.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const entry = findHostIpcEntry('ghosts:background-tasks:list')!;
test('native background task list preserves instance ownership across SQL, runtime and window delivery', async context => {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'background-tasks-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'A' });
  t.after(() => manager.disposeNotificationIndex());
  const archive = await writeTestCindyPackage(path.join(profile, 'demo.cindy'), {
    schemaVersion: 3, id: 'demo', name: 'Demo', version: '1.0.0', kind: 'chip', entry: 'main.js',
    minCindyVersion: '0.1.122-beta', tools: [{ name: 'ping', description: 'Ping' }],
  }, { 'main.js': 'export {}' });
  async function install(namespace: string) {
    const installed = await manager.install(archive, { namespace });
    assert.ok('ghost' in installed);
    if (namespace === 'one') assert.deepEqual(await manager.setEnabled(installedGhostPhysicalRelId(installed.ghost), false), { ok: true });
    return installedGhostStoragePart(installed.ghost);
  }
  const first = await install('one'), second = await install('two');
  assert.notEqual(first, second);
  const db = new Database(path.join(profile, 'account.sqlite'));
  t.after(() => db.close());
  db.pragma('journal_mode=WAL');
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,status TEXT,source TEXT,hidden_at INTEGER,updated_at INTEGER);
    CREATE TABLE plugin_task_requests(id TEXT PRIMARY KEY,plugin_id TEXT,operation TEXT,payload TEXT);
    INSERT INTO sessions VALUES ('z','A title','active','plugin',1,3),('a','Idle','archived','plugin',1,3),
      ('deleted','Deleted','deleted','plugin',1,4),('other','Other','active','plugin',1,1),
      ('shown','Shown','active','plugin',NULL,4),('revoked','Revoked','active','plugin',1,4);`);
  const receipt = db.prepare("INSERT INTO plugin_task_requests VALUES(?,?,'create',?)");
  for (const id of ['z', 'a', 'deleted', 'other', 'shown', 'revoked']) {
    receipt.run(id, id === 'other' ? second : first, id === 'revoked' ? '{"ownershipRevoked":true}' : '{}');
  }
  const writer = new Database(db.name);
  t.after(() => writer.close());
  const statements: string[] = [];
  const reader = new Database(db.name, { readonly: true, verbose: sql => statements.push(String(sql)) });
  t.after(() => reader.close());
  const client = createDbClientForHandle({ db: reader, drizzle: drizzle(reader, { schema }) });
  setCurrentDbClient(client, 'A');
  t.after(() => clearCurrentDbClient(client));
  let owner = { dataOwnerId: 'A', ownerGeneration: 1, canEnterApp: true };
  const cold = createHostGhostManager({ userDataDir: profile, ownerId: 'A' });
  t.after(() => cold.disposeNotificationIndex());
  let hiddenInstance: string | undefined;
  const readRoster = t.mock.method(cold, 'readOnlyRoster');
  const runtime = { current: () => true, ownerId: 'A', manager: cold,
    isAvailableForSessionReadOnly: (id: string) => id !== hiddenInstance,
    availableGhostsReadOnly: ({ roster }: { roster: InstalledGhost[] }) => roster.filter(g => installedGhostStoragePart(g) !== hiddenInstance),
  } as unknown as NonNullable<ReturnType<HostGhostsIpcServiceDeps['getPlugins']>>;
  let afterSelect: (() => void) | undefined;
  const maker = { getSession: t.mock.fn((id: string) => {
    afterSelect?.();
    return id === 'z' ? { isTurnRunning: () => true } : undefined;
  }) };
  let ready = true;
  const service = createHostGhostsIpcService({
    getPlugins: () => runtime, getMaker: () => ready ? maker : null, getOwnerId: () => owner.dataOwnerId,
    isOwnerCurrent: stamp => stamp.ownerGeneration === owner.ownerGeneration && stamp.dataOwnerId === owner.dataOwnerId,
    isOwnerBoundaryPending: () => false, getProvisionIdentity: () => null, getBuiltinGhostsDir: () => profile,
    getAuxiliaryModelLabel: () => null, assertWritable: assert.fail, publishPush: assert.fail, async validateTaskConfig() { assert.fail(); },
  });
  t.after(() => service.dispose());
  const token = 'fixture-token', instanceId = 'fixture-host';
  const route = createHostIpcRoute({ entries: HOST_IPC_FAMILIES.ghosts, instanceId, bindings: ghostsIpcBindings(testAssemblyContext({ getGhostsIpcService: () => service })),
    unsupported: ['ghosts:task-archive-status'],
    readOwnerStamp: () => owner, assertWritable: assert.fail, captureReplyScope: () => () => true });
  const headers = { [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) };
  for (const [caller, trustedNativeClient] of [['device-link:peer', true], ['local-api:web', false]] as const) {
    const denied = await route.handle({ channel: entry.channel, caller, headers, body: { args: [first], owner }, trustedNativeClient });
    assert.equal(denied.status, 403);
  }
  assert.equal(readRoster.mock.callCount(), 0);
  assert.equal(maker.getSession.mock.callCount(), 0);
  assert.deepEqual(statements, []);
  const server = createHostServer({ token, instanceId, getAuthState: () => owner, isOwnerReady: () => true, probe: () => ({}), ipcRoute: route });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  let after200: (() => Promise<void>) | undefined;
  const proxy = createHostIpcProxy({ token, instanceId, baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    readOwner: () => owner, applyAuthState() {}, async fetch(input, init) {
      const response = await fetch(input, init);
      if (after200 && String(input).includes(encodeURIComponent(entry.channel))) {
        assert.equal(response.status, 200);
        await response.clone().arrayBuffer();
        await after200();
      }
      return response;
    } });
  type Handler = Parameters<Parameters<typeof registerHostIpcProxies>[0]['ipcMain']['handle']>[1];
  let handler!: Handler;
  const sender = new EventEmitter();
  const event = { sender } as unknown as Parameters<Handler>[0];
  registerHostIpcProxies({ entries: [entry], proxy, ipcMain: { removeHandler() {}, handle(_, fn) { handler = fn; } },
    admit: { 'trusted-app-renderer': e => assert.equal(e, event, 'untrusted frame'),
      'trusted-main-window-main-frame': () => assert.fail(), 'trusted-main-shell-renderer': () => assert.fail() },
    invoke: (_, channel, args, document) => isAccountScopedPluginRead(channel.channel)
      ? deliverPluginRead(document.signal, () => owner, () => proxy.invoke(channel, args, document))
      : proxy.invoke(channel, args, document),
  });
  const list = async (id: string) => handler(event, id);
  await assert.rejects(async () => handler({} as typeof event, first), /untrusted frame/);
  assert.equal(readRoster.mock.callCount(), 0);
  assert.deepEqual(statements, []);
  const embedded = createPluginBackgroundTaskHandlers({ currentDb: () => client, isInstalled: id => !!manager.findInstalledInstance(id),
    isRunning: id => id === 'z', setHidden: async () => assert.fail() });
  const expected = { items: [
    { taskId: 'z', title: 'A title', status: 'active', updatedAt: 3, running: true },
    { taskId: 'a', title: 'Idle', status: 'archived', updatedAt: 3, running: false },
  ] };
  assert.deepEqual(await embedded.list(first), expected);
  const snapshot = () => Object.fromEntries(fs.readdirSync(profile, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile()).map(e => [path.join(e.parentPath, e.name), fs.readFileSync(path.join(e.parentPath, e.name))]));
  const before = snapshot();
  assert.deepEqual(await list(first), expected);
  assert.deepEqual(await list(second), { items: [{ taskId: 'other', title: 'Other', status: 'active', updatedAt: 1, running: false }] });
  await assert.rejects(list('demo'), /NOT_FOUND/);
  hiddenInstance = second;
  await assert.rejects(list(second), /NOT_FOUND/);
  assert.deepEqual(await list('demo'), { items: [] });
  await assert.rejects(list('missing'), /NOT_FOUND/);
  await assert.rejects(list(' '), /INVALID_PARAMS/);
  ready = false;
  await assert.rejects(list(first), /PRECONDITION_FAILED/);
  ready = true;
  clearCurrentDbClient(client);
  await assert.rejects(list(first), /PRECONDITION_FAILED/);
  setCurrentDbClient(client, 'A');
  assert.deepEqual(snapshot(), before);
  assert.ok(statements.length && statements.every(sql => /^select /i.test(sql)));
  for (const sequence of [['B'], ['B', 'A']]) {
    const arrived = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    after200 = async () => { arrived.resolve(); await resume.promise; };
    const pending = list(first);
    await Promise.race([arrived.promise, pending.then(() => assert.fail('window received rows before latch'))]);
    for (const dataOwnerId of sequence) owner = { ...owner, dataOwnerId, ownerGeneration: owner.ownerGeneration + 1 };
    resume.resolve();
    await assert.rejects(pending, /OWNER_CHANGED/);
    after200 = undefined;
    owner = { ...owner, dataOwnerId: 'A', ownerGeneration: owner.ownerGeneration + 1 };
  }
  let swapDuringRead = true;
  reader.function('read_title', (title: string) => {
    if (swapDuringRead) { swapDuringRead = false; setCurrentDbClient(client, 'A'); }
    return title;
  });
  reader.exec('CREATE TEMP VIEW sessions AS SELECT id, read_title(title) AS title, status, source, hidden_at, updated_at FROM main.sessions');
  const lookups = maker.getSession.mock.callCount();
  await assert.rejects(service.listBackgroundTasks(first, { owner }), /Account changed/);
  assert.equal(maker.getSession.mock.callCount(), lookups);
  reader.exec('DROP VIEW temp.sessions');
  writer.prepare("UPDATE plugin_task_requests SET payload=? WHERE id='a'").run('{"ownershipRevoked":true}');
  afterSelect = () => { afterSelect = undefined; writer.prepare("UPDATE plugin_task_requests SET payload=? WHERE id='z'").run('{"ownershipRevoked":true}'); };
  assert.deepEqual(await list(first), { items: expected.items.slice(0, 1) });
  assert.deepEqual(await list(first), { items: [] });
  writer.transaction(() => {
    const task = writer.prepare("INSERT INTO sessions VALUES (?, 'Bulk', 'active', 'plugin', 1, 10)");
    const create = writer.prepare("INSERT INTO plugin_task_requests VALUES (?, ?, 'create', '{}')");
    for (let i = 0; i < 1001; i++) {
      const id = String(i).padStart(4, '0');
      task.run(id);
      create.run(id, first);
    }
  })();
  const capped = await embedded.list(first);
  assert.equal(capped.items.length, 1000);
  assert.equal(capped.items[0].taskId, '1000');
  assert.equal(capped.items.at(-1)?.taskId, '0001');
  assert.deepEqual(await list(first), capped);
  fs.unlinkSync(path.join(cold.approvalStateRoot(), 'plugin-instances.v2.json'));
  const withoutRegistry = snapshot();
  await list('demo').catch(error => assert.match(String(error), /NOT_FOUND/));
  assert.deepEqual(snapshot(), withoutRegistry);
});

test('native background task reveal enforces trusted window, write admission, owner scope, and plugin ownership', async context => {
  const revealEntry = findHostIpcEntry('ghosts:background-tasks:reveal');
  assert.ok(revealEntry, 'ghosts:background-tasks:reveal contract entry is required');
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'background-tasks-reveal-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'A' });
  t.after(() => manager.disposeNotificationIndex());
  const archive = await writeTestCindyPackage(path.join(profile, 'demo.cindy'), {
    schemaVersion: 3, id: 'demo', name: 'Demo', version: '1.0.0', kind: 'chip', entry: 'main.js',
    minCindyVersion: '0.1.122-beta', tools: [{ name: 'ping', description: 'Ping' }],
  }, { 'main.js': 'export {}' });
  async function install(namespace: string) {
    const installed = await manager.install(archive, { namespace });
    assert.ok('ghost' in installed);
    return installedGhostStoragePart(installed.ghost);
  }
  const first = await install('one'), second = await install('two');
  const db = new Database(path.join(profile, 'account.sqlite'));
  t.after(() => db.close());
  db.pragma('journal_mode=WAL');
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,status TEXT,source TEXT,hidden_at INTEGER,updated_at INTEGER);
    CREATE TABLE plugin_task_requests(id TEXT PRIMARY KEY,plugin_id TEXT,operation TEXT,payload TEXT);
    INSERT INTO sessions VALUES ('z','Active','active','plugin',1,3),('a','Archived','archived','plugin',1,3),
      ('deleted','Deleted','deleted','plugin',1,4),('other','Other','active','plugin',1,1),
      ('user-hidden','User Hidden','active','user',1,4),('revoked','Revoked','active','plugin',1,4);`);
  const receipt = db.prepare("INSERT INTO plugin_task_requests VALUES(?,?,'create',?)");
  for (const id of ['z', 'a', 'deleted', 'other', 'revoked']) {
    receipt.run(id, id === 'other' ? second : first, id === 'revoked' ? '{"ownershipRevoked":true}' : '{}');
  }
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  t.after(() => clearCurrentDbClient(client));
  let owner = { dataOwnerId: 'A', ownerGeneration: 1, canEnterApp: true };
  let writable = true;
  const assertWritable = () => { if (!writable) throw new Error('[PRECONDITION_FAILED] Writes are paused'); };
  const revealed: Array<{ sessionId: string; hidden: boolean; status: string }> = [];
  const setSessionHidden = createSetSessionHidden((sessionId, hidden, _time, status) => {
    revealed.push({ sessionId, hidden, status });
  });
  const runtime = {
    current: () => true, ownerId: 'A', manager,
    assertPluginAvailable() {},
    isAvailableForSessionReadOnly: () => true,
    availableGhostsReadOnly: ({ roster }: { roster: InstalledGhost[] }) => roster,
    setSessionHidden,
  } as unknown as NonNullable<ReturnType<HostGhostsIpcServiceDeps['getPlugins']>>;
  const maker = { getSession: () => undefined };
  const service = createHostGhostsIpcService({
    getPlugins: () => runtime, getMaker: () => maker, getOwnerId: () => owner.dataOwnerId,
    isOwnerCurrent: stamp => stamp.ownerGeneration === owner.ownerGeneration && stamp.dataOwnerId === owner.dataOwnerId,
    isOwnerBoundaryPending: () => false, getProvisionIdentity: () => null, getBuiltinGhostsDir: () => profile,
    getAuxiliaryModelLabel: () => null, assertWritable, publishPush: assert.fail, async validateTaskConfig() { assert.fail(); },
  });
  t.after(() => service.dispose());
  const token = 'fixture-token', instanceId = 'fixture-host';
  const route = createHostIpcRoute({
    entries: HOST_IPC_FAMILIES.ghosts, instanceId, bindings: ghostsIpcBindings(testAssemblyContext({ getGhostsIpcService: () => service })),
    unsupported: ['ghosts:task-archive-status'], readOwnerStamp: () => owner, assertWritable,
    captureReplyScope: () => () => true,
  });
  const headers = { [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(revealEntry) };
  const isHidden = (id: string) =>
    (db.prepare('SELECT hidden_at FROM sessions WHERE id = ?').get(id) as { hidden_at: number | null }).hidden_at !== null;
  for (const [caller, trustedNativeClient] of [['device-link:peer', true], ['local-api:web', false]] as const) {
    const denied = await route.handle({
      channel: revealEntry.channel, caller, headers, body: { args: [first, 'z'], owner }, trustedNativeClient,
    });
    assert.equal(denied.status, 403);
  }
  assert.equal(isHidden('z'), true);
  assert.deepEqual(revealed, []);
  const wrongOwner = await route.handle({
    channel: revealEntry.channel, caller: 'local-api:desktop', headers,
    body: { args: [first, 'z'], owner: { dataOwnerId: 'B', ownerGeneration: 1 } }, trustedNativeClient: true,
  });
  assert.equal(wrongOwner.status, 409);
  assert.equal(isHidden('z'), true);
  writable = false;
  const blocked = await route.handle({
    channel: revealEntry.channel, caller: 'local-api:desktop', headers,
    body: { args: [first, 'z'], owner }, trustedNativeClient: true,
  });
  assert.notEqual(blocked.status, 200);
  assert.equal(isHidden('z'), true);
  writable = true;
  const server = createHostServer({ token, instanceId, getAuthState: () => owner, isOwnerReady: () => true, probe: () => ({}), ipcRoute: route });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const proxy = createHostIpcProxy({
    token, instanceId, baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    readOwner: () => owner, applyAuthState() {}, fetch,
  });
  type Handler = Parameters<Parameters<typeof registerHostIpcProxies>[0]['ipcMain']['handle']>[1];
  let handler!: Handler;
  const sender = new EventEmitter();
  const event = { sender } as unknown as Parameters<Handler>[0];
  registerHostIpcProxies({
    entries: [revealEntry], proxy, ipcMain: { removeHandler() {}, handle(_, fn) { handler = fn; } },
    admit: {
      'trusted-app-renderer': e => assert.equal(e, event, 'untrusted frame'),
      'trusted-main-window-main-frame': () => assert.fail(),
      'trusted-main-shell-renderer': () => assert.fail(),
    },
    invoke: (_, channel, args, document) => proxy.invoke(channel, args, document),
  });
  await assert.rejects(async () => handler({} as typeof event, first, 'z'), /untrusted frame/);
  assert.equal(isHidden('z'), true);
  for (const foreignId of ['other', 'user-hidden', 'revoked', 'deleted']) {
    assert.deepEqual(await handler(event, first, foreignId), { ok: true });
    assert.equal(isHidden(foreignId), true);
  }
  assert.deepEqual(revealed, []);
  await assert.rejects(async () => handler(event, 'demo', 'z'), /NOT_FOUND/);
  await assert.rejects(async () => handler(event, 'missing', 'z'), /NOT_FOUND/);
  assert.deepEqual(await handler(event, first, 'z'), { ok: true });
  assert.equal(isHidden('z'), false);
  assert.deepEqual(revealed, [{ sessionId: 'z', hidden: false, status: 'active' }]);
  assert.deepEqual(await handler(event, first, 'a'), { ok: true });
  assert.equal(isHidden('a'), false);
  assert.deepEqual(revealed, [
    { sessionId: 'z', hidden: false, status: 'active' },
    { sessionId: 'a', hidden: false, status: 'archived' },
  ]);
  const remaining = await service.listBackgroundTasks(first, { owner });
  assert.deepEqual(remaining, { items: [] });
});
