import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createPlatformClientBridge } from '../platform/client-bridge.ts';
import { pluginAuthorFamily } from '../assembly/plugin-author.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPluginMarketServerIconCache } from '../../../desktop/src/main/plugin-market/serverIconCache.ts';
import { sniffMediaMime } from '../../../desktop/src/main/cindy-media/sniffMediaMime.ts';
import { readArchiveStatusForTask } from '../../../desktop/src/main/cindy-brain/taskArchiveStatusCore.ts';
import { pluginMarketIpcBindings } from '../ipc-bindings/plugin-market.ts';
import { pluginAuthorIpcBindings } from '../ipc-bindings/plugin-author.ts';
import { checkedTransferStatus } from '../../../desktop/src/shared/pluginTransferStatusCore.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1z8AAAAASUVORK5CYII=', 'base64');
const sha256 = createHash('sha256').update(png).digest('hex');
const request = { sha256, variant: 'thumb', url: 'https://example.org/icon', fetch: true };
const hold = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

test('embedded icon requests share a fetch and its result survives an offline reopen', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'embedded-market-icon-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'cached.png'), bothMissed = hold();
  let misses = 0, downloads = 0, writes = 0;
  const url = 'cindy-media://blobs/' + sha256 + '.png';
  const open = () => createPluginMarketServerIconCache({
    scope: () => ({ key: 'owner',
      async get() {
        try { return (await readFile(file)).equals(png) ? url : null; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (++misses === 2) bothMissed.release();
        return null;
      },
      async put(_key, bytes) { writes++; await writeFile(file, bytes, { flag: 'wx' }); return url; },
    }),
    sniff: sniffMediaMime,
    async fetchPublic() { downloads++; await bothMissed.promise; return { buffer: png }; },
  });
  const cache = open();
  assert.deepEqual(await Promise.all([cache.resolve(request), cache.resolve(request)]), [url, url]);
  assert.equal(await open().resolve({ ...request, fetch: false }), url);
  assert.deepEqual([downloads, writes], [1, 1]);
});

test('archive status drops a merged PR reply if the task has acquired a binding', async () => {
  let eligible = true;
  const started = hold(), finish = hold();
  const reads = {
    eligible: () => eligible,
    cards: async () => [{ html: '<button data-ghost-task-archive="o/r#9" data-ghost-task-archive-auto></button>' }],
    revision: async () => 'revision',
    status: async () => { started.release(); await finish.promise; return {status:'ready'}; },
  };
  const result = readArchiveStatusForTask('session', reads);
  await started.promise; eligible = false; finish.release();
  assert.deepEqual(await result, {status:'disabled'});
  eligible = true;
  assert.deepEqual(await readArchiveStatusForTask('session', reads), {status:'ready',humanRevision:'revision'});
});

test('transfer queries require a live owner and matching executor result, and reject unlisted payload fields', async () => {
  let current = true, reply;
  const progress = { progress: { transferId: 'transfer', uploadId: null, stage: 'hashing' } };
  const contribution = { localId: 'transfer', stage: 'prepared', errorCode: null, operation: null,
    prepared: { preparedId: 'transfer', instanceId: 'instance', pluginId: null, ghostId: 'g', name: 'n',
      description: '', version: '1.0.0', sha256, sizeBytes: 1, expiresAt: 'now' } };
  const handlers = pluginAuthorIpcBindings({pluginAuthor: { isOwnerBoundaryPending: () => false,
    isOwnerCurrent: () => current, readTransfer: () => reply }});
  const ctx = {owner:{dataOwnerId:'a',ownerGeneration:1},signal:new AbortController().signal};
  for (const [channel, sample] of [['plugin-publisher:status', progress], ['plugin-contributions:status', contribution]]) {
    const read = () => handlers[channel](['transfer'],ctx);
    reply = undefined;
    await assert.rejects(read, /unavailable/);
    reply = Promise.resolve({ result: sample, isAvailable: () => true });
    assert.deepEqual(await read(),sample);
    reply = Promise.resolve({ result: { ...sample, uploadTicket: 'private' }, isAvailable: () => true });
    await assert.rejects(read, /Invalid status/);
    const delayed = hold(); reply = delayed.promise;
    const waiting = read(); current = false; delayed.release(sample);
    await assert.rejects(waiting, /account changed/); current = true;
  }
  assert.throws(() => checkedTransferStatus('plugin.publisherStatus','other',progress), /identity/);
  assert.throws(() => checkedTransferStatus('plugin.contributionStatus','other',contribution), /identity/);
});

test('transfer IPC distinguishes executor loss at read or delivery from an account switch', async () => {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  let stamp = owner;
  const entry = findHostIpcEntry('plugin-publisher:status');
  const progress = { transferId: 'transfer', uploadId: null, stage: 'hashing' };
  const bindings = pluginAuthorFamily.bind({ pluginAuthor: {}, ownerIngress: {
    isOwnerBoundaryPending: () => false, isOwnerCurrent: expected =>
      expected.dataOwnerId === stamp.dataOwnerId && expected.ownerGeneration === stamp.ownerGeneration,
  } });
  const route = createHostIpcRoute({ entries: [entry], instanceId: 'fixture', readOwnerStamp: () => stamp,
    bindings: { [entry.channel]: bindings[entry.channel] } });
  const documentStream = {
    id: 'conn-fixture',
    signal: new AbortController().signal,
    registerDocument: () => ({ bindAuthenticatedRequest: () => true, retire() {} }),
  };
  const opened = await route.handle({
    caller: 'local-api:window', trustedNativeClient: true, channel: 'internal:document-lifetime',
    documentStream, assertCallerAuthorized: () => {},
    headers: { 'x-cindy-host-instance': 'fixture', 'x-cindy-ipc-document': 'doc-fixture', 'x-cindy-model-connection': 'conn-fixture' },
    body: { operation: 'open', born: Date.now(), owner },
  });
  assert.equal(opened.status, 200);
  const documentTicket = opened.body.result;
  const read = (readPluginTransfer, trustedNativeClient = true) => route.handle({
    caller: 'local-api:window', trustedNativeClient, channel: entry.channel, platformClient: { readPluginTransfer },
    documentStream, assertCallerAuthorized: () => {},
    headers: { 'x-cindy-host-instance': 'fixture', 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'x-cindy-ipc-document': 'doc-fixture', 'x-cindy-model-connection': 'conn-fixture' },
    body: { args: ['transfer'], owner, documentTicket },
  });
  let available = true;
  const readProgress = async () => ({ result: { progress }, isAvailable: () => available });
  assert.deepEqual((await read(readProgress)).body, { ok: true, result: { progress } });
  assert.equal((await read(assert.fail, false)).status, 403);
  const failed = await read(async () => { throw Error('Executor disconnected'); });
  assert.equal(failed.body.error.code, 'PRECONDITION_FAILED');
  const routed = await read(readProgress);
  const finish = await routed.prepareReply();
  available = false;
  assert.equal(finish().body.error.code, 'PRECONDITION_FAILED');
  stamp = { ...owner, ownerGeneration: 2 };
  assert.equal(finish().body.error.code, 'owner_scope_changed');
});

test('a platform executor must advertise transfer status and remain attached through delivery', async t => {
  const bridge = createPlatformClientBridge({ownerId:'owner',assertCurrent() {}});
  const server = new WebSocketServer({port:0,host:'127.0.0.1'});
  await once(server,'listening');
  t.after(() => { bridge.close(); server.close(); });
  for (const supports of [false,true]) {
    const connection = once(server,'connection');
    const socket = new WebSocket('ws://127.0.0.1:' + server.address().port);
    const [other] = await connection;
    let reads = 0;
    const rpc = createHostPlatformRpc(socket, {assertCurrent(){}, async execute(op) {
      if (op.method === 'identity') return {protocol:1,id:'desktop',pid:process.pid,pluginTransferStatus:supports};
      reads++; assert.equal(op.ownerId,'owner'); assert.equal(op.transferId,'requested'); return {progress:true};
    }});
    try {
      await bridge.accept(other);
      const reading = bridge.readPluginTransfer('plugin.publisherStatus','requested',new AbortController().signal);
      const reply = supports ? await reading : undefined;
      if (reply) { assert.deepEqual(reply.result,{progress:true}); assert.equal(reply.isAvailable(),true); }
      else await assert.rejects(reading,/UNAVAILABLE/);
      assert.equal(reads,Number(supports));
      const closed = once(other,'close'); socket.close(); await closed;
      if (reply) assert.equal(reply.isAvailable(),false);
    } finally { rpc.close(); socket.terminate(); other.terminate(); }
  }
});

test('Host rechecks account and session binding at delivery even for an opted-out archive', async t => {
  const { readArchiveStatus } = await import('./task-archive-status.ts');
  const database = new Database(':memory:');
  const client = { drizzle: drizzle(database) };
  database.exec('CREATE TABLE im_bindings(target_session_id TEXT); CREATE TABLE ghost_cards(session_id TEXT, html TEXT, updated_at INTEGER NOT NULL DEFAULT 0); PRAGMA query_only=ON');
  setCurrentDbClient(client, 'owner');
  t.after(() => { clearCurrentDbClient(client); database.close(); });
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  let replyCheck, stamp = owner;
  const context = { localDbAdmission: { readOwnerStamp: () => stamp, isOwnerBoundaryPending: () => false } };
  const result = await readArchiveStatus(context, { owner, registerReplyCheck: check => { replyCheck = check; } }, 'task');
  assert.deepEqual(result, { status: 'disabled', optedOut: true });
  assert.equal(replyCheck(), true);
  stamp = { ...owner, ownerGeneration: 2 };
  assert.equal(replyCheck(), false);
  stamp = owner;
  database.exec("PRAGMA query_only=OFF; INSERT INTO im_bindings VALUES ('task'); PRAGMA query_only=ON");
  assert.equal(replyCheck(), false);
});

test('Host readArchiveStatus fails closed when an opt-in card exists and restore state is unavailable', async t => {
  const { readArchiveStatus } = await import('./task-archive-status.ts');
  const database = new Database(':memory:');
  const client = {
    drizzle: drizzle(database),
    queryOne: async (sql, params) => database.prepare(sql).get(...params),
  };
  database.exec(`
    CREATE TABLE im_bindings(target_session_id TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, pinned_at INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
    CREATE TABLE ghost_cards(session_id TEXT, html TEXT, updated_at INTEGER NOT NULL DEFAULT 0);
    INSERT INTO sessions VALUES ('task', 'active', NULL);
    INSERT INTO ghost_cards VALUES ('task', '<button data-ghost-task-archive="o/r#9" data-ghost-task-archive-auto></button>', 1000);
    PRAGMA query_only=ON;
  `);
  setCurrentDbClient(client, 'owner');
  t.after(() => { clearCurrentDbClient(client); database.close(); });
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const context = { localDbAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false } };
  const result = await readArchiveStatus(context, { owner, registerReplyCheck: () => {} }, 'task');
  assert.deepEqual(result, { status: 'disabled' });
});

test('attached icon requests never open or populate a Host disk cache before profile handover', async () => {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  let diskCalls = 0;
  const handlers = pluginMarketIpcBindings({ pluginMarket: {
    owner: () => owner, isBoundaryPending: () => false,
    icon: () => { diskCalls++; return 'unexpected-cache-hit'; },
  } });
  const resolve = handlers['plugin-market:cached-server-icon'];
  for (const fetch of [false, true]) {
    await assert.rejects(resolve([{ sha256: 'a'.repeat(64), variant: 'thumb', fetch }], { owner }),
      { code: 'PRECONDITION_FAILED', message: /Icon cache unavailable/ });
  }
  assert.equal(diskCalls, 0);
});

test('Host archive uses actual merge dates after a conversation, restore and old card refresh', async t => {
  const { readArchiveStatus } = await import('./task-archive-status.ts');
  const { assembledPullRequestReader } = await import('../assembly/git-github.ts');
  const { getSharedGhCliTokenSource } = await import('../../../desktop/src/main/git-context/ghCliTokenSource.ts');
  const { hostOutbound } = await import('../outbound.mjs');
  const { taskManagementStore } = await import('../../../desktop/src/main/task-management/store.ts');
  const { commitVolatileAppSession } = await import('../../../desktop/src/main/appSessionState.ts');
  const { configureUserDataDir, configureAppDataDir } = await import('../../../desktop/src/main/userDataPath.ts');
  const root = await mkdtemp(path.join(tmpdir(), 'host-task-archive-'));
  configureUserDataDir(root);
  configureAppDataDir(root);
  commitVolatileAppSession('cloud', 'owner', true);
  const database = new Database(':memory:');
  const client = {
    drizzle: drizzle(database),
    queryOne: async (sql, params) => database.prepare(sql).get(...params),
  };
  setCurrentDbClient(client, 'owner');
  t.after(async () => {
    clearCurrentDbClient(client);
    database.close();
    commitVolatileAppSession('signed-out', null, true);
    await rm(root, { recursive: true, force: true });
  });
  const mergedAt = Date.parse('2026-12-01T00:00:00Z');
  database.exec(`
    CREATE TABLE im_bindings(target_session_id TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, pinned_at INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
    CREATE TABLE ghost_cards(session_id TEXT, html TEXT, updated_at INTEGER);
    CREATE TABLE session_pr_refs(id TEXT, session_id TEXT, provider TEXT, host TEXT, owner TEXT, repo TEXT,
      pr_number INTEGER, url TEXT, first_seen_at INTEGER, last_seen_at INTEGER, pinned INTEGER, priority INTEGER,
      manually_added INTEGER, association_source TEXT, association_origin TEXT, removed_at INTEGER);
    INSERT INTO sessions VALUES ('task', 'active', NULL);
    INSERT INTO session_pr_refs VALUES ('ref', 'task', 'github', 'github.com', 'o', 'r', 9,
      'https://github.com/o/r/pull/9', 1, 1, 0, 0, 0, 'explicit', NULL, NULL);
  `);
  database.prepare("INSERT INTO messages VALUES ('m', 'task', 'user', ?, NULL, NULL)").run(mergedAt + 1000);
  database.prepare(`INSERT INTO ghost_cards VALUES ('task',
    '<button data-ghost-task-archive="o/r#9" data-ghost-task-archive-auto></button>', ?)`).run(mergedAt);
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const context = {
    profileDir: root, publish() {},
    localDbAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false },
    github: {
      owner: () => owner, isBoundaryPending: () => false, profileHoldGeneration: () => 0, held: () => false,
      deviceId: () => 'fixture', realm: () => 'global', onHold() {}, onOwnerStop() {},
    },
  };
  const caller = { owner, signal: AbortSignal.timeout(5000), registerReplyCheck() {} };
  t.mock.method(getSharedGhCliTokenSource(), 'readTokenDetailed', async () => ({ ok: true, token: 'fixture' }));
  t.mock.method(hostOutbound, 'outboundFetch', async (_url, init, check) => {
    check();
    const { variables: { number } } = JSON.parse(init.body);
    const pullRequest = {
      state: 'MERGED', title: 'Fixture PR', headRefName: 'feature', headRefOid: 'fixture-head',
      mergedAt: new Date(mergedAt + (number === 9 ? 0 : 4000)).toISOString(),
    };
    return Response.json({ data: { repository: { pullRequest } } });
  });
  const reader = assembledPullRequestReader(context);
  const read = () => readArchiveStatus(context, caller, 'task');
  const suppressed = { status: 'disabled', optedOut: true };
  assert.deepEqual(await read(), suppressed);
  const [status] = await reader.statuses(caller, [{ owner: 'o', repo: 'r', prNumber: 9 }], undefined);
  assert.equal(status.status, 'merged');
  assert.equal('metadata' in status, false);
  database.exec('DELETE FROM messages');
  await taskManagementStore.restored(['task'], mergedAt + 2000);
  database.prepare('UPDATE ghost_cards SET updated_at = ?').run(mergedAt + 3000);
  assert.deepEqual(await read(), suppressed);
  database.exec("UPDATE session_pr_refs SET pr_number = 10, url = 'https://github.com/o/r/pull/10'");
  database.exec("UPDATE ghost_cards SET html = replace(html, '#9', '#10')");
  assert.deepEqual(await read(), { status: 'ready', humanRevision: 'empty' });
});
