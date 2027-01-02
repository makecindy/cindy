import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildAgentNetSharingInvitation } from '@cindy/agent-net';
import { generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { buildSharedTaskInvitationLink } from '@cindy/device-link';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createAgentNetNode } from '../../../desktop/src/main/device-link/agentNetNode.js';
import { publishSharingVault, readSharingVault } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { PREPARE_SHARED_TASKS_FOR_SESSION_SQL } from '../../../desktop/src/main/localDb/sharedTaskClosureSql.js';
import { createSharedTaskJournal, reconcileSharedTaskClosure } from '../../../desktop/src/main/localDb/sharedTasks.js';
import { createServerApiClient } from '../../../desktop/src/main/serverApiClient.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { decryptOsCryptPayload, encryptOsCryptPayload } from '../credentials/oscrypt.mjs';
import { createHostSharedTaskApi } from '../shared-tasks.js';
import { createSharedTaskResources, type SharedTaskResourcePorts } from './shared-task-resources.js';

const unexpected = (): never => { throw Error('unexpected transport'); };
const seed = () => randomBytes(32).toString('base64url');

async function fixture(t: TestContext) {
  const profile = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'shared-resources-')));
  const owner = 'alice', deviceId = 'desktop', networkId = 'private:lab';
  const state = { owner, hold: false, members: 0, events: [] as string[], requests: [] as string[],
    during: async () => {}, dispatch: () => {} };
  const lease = await acquireHostAdmission(profile, {
    async verifyRetirement() { assert.equal(state.owner, owner); }, async fenceDatabases() { assert.ok(!state.hold); },
  }, true);
  assert.ok(lease.admission);
  const lock = createSqliteExclusiveFileLock(path.join(profile, 'device-link-ownership-alice.lock.db'),
    name => new Database(name, { timeout: 0 }));
  const sql = new Database(path.join(profile, 'owner.sqlite'));
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql, { schema }) });
  const server = createServer(async (req, res) => {
    const url = req.url!;
    state.requests.push(url);
    if (url === '/api/me/identity-card') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.audience !== 'cindy-agent-net-sharing' || !/^[a-f0-9]{64}$/.test(body.nonce)) return res.writeHead(400).end();
      const claims = Buffer.from(JSON.stringify({ iat: 1, exp: 121 })).toString('base64url');
      return res.end(JSON.stringify({ card: 'fixture.' + claims + '.test', expiresAt: new Date(Date.now() + 120000) }));
    }
    if (url.startsWith('/api/agent-net/') && !req.headers['x-agent-net-authorization']) return res.writeHead(403).end();
    return res.end(JSON.stringify({ sharedTaskId: 'created-' + state.requests.length, revision: 1 }));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    lock.release();
    await db.dispose();
    sql.close();
    lease.release();
    await rm(profile, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const serverRoot = 'http://127.0.0.1:' + address.port;
  const key = randomBytes(16);
  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: value => encryptOsCryptPayload(value, key), decrypt: value => decryptOsCryptPayload(value, key),
  } });
  const root = generateIdentity('network'), host = generateIdentity(deviceId);
  const certificate = issueCertificate(root.signingPrivateKey, { identity: host, role: 'owner', networkId, subject: owner });
  const pem = { format: 'pem', type: 'pkcs8' } as const;
  const rootPublicKey = root.signingKey;
  const node = createAgentNetNode({
    base: () => serverRoot, subject: () => owner, enabled: () => true, current: () => lock.isHeld(),
    deviceId: () => deviceId, deviceName: () => 'Desktop', fetch: unexpected, enroll: unexpected,
    workerFile: unexpected, coreModule: unexpected, createWebSocket: unexpected, writeSecret: unexpected,
    log: { info: unexpected, warn: unexpected },
    readSecret: async () => JSON.stringify({ version: 1, seed: seed(), agentNet: { certificate, rootPublicKey,
      signingPrivateKey: host.signingPrivateKey.export(pem), transportPrivateKey: host.transportPrivateKey.export(pem) } }),
  });
  sql.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,status TEXT,source TEXT); INSERT INTO sessions VALUES('session','Task','active',NULL)");
  sql.exec(await readFile(new URL('../../../desktop/drizzle/0114_shared_task_events.sql', import.meta.url), 'utf8'));
  const journal = createSharedTaskJournal(db);
  const snapshot = { sharedTaskId: 'share', sessionId: 'session', ownerAccountId: owner, hostDeviceId: deviceId, revision: 1,
    status: 'active' as const, guests: [{ memberId: 'm', accountId: 'bob', version: 2, deviceIds: ['phone'] }] };
  assert.ok(await journal.recordAuthority(snapshot));
  const file = (v: number) => ownerScopedPath(profile, owner, 'device-link-relay', 'agent-net', `sharing-v${v}.enc`);
  const receipt = { v: 3, region: 'global', resourceId: 'share', kind: 'shared-task', hostDeviceId: deviceId,
    rootPublicKey, networkId, invitation: 'A'.repeat(43) } as const;
  const { invitation, ...route } = receipt;
  const links = [buildAgentNetSharingInvitation(receipt, serverRoot)];
  const original = { ...route, server: serverRoot };
  for (const version of [2, 3] as const) publishSharingVault(profile, file(version), {
    version, seed: seed(), routes: version === 3 ? [original] : [],
  }, credentials, () => lease.admission!.assertCurrent());
  const selection = { subject: owner, realm: 'global' as const, app: 'cindy' as const, serverRoot,
    authApiBaseUrl: serverRoot, allowLegacy: false, encryptedActive: true,
    service: { ...original, resourceId: 'pending-resource', v: 3 as 2 | 3 } };
  const settings = createDeviceLinkSettingsStore({ getUserDataDir: () => profile, preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run() });
  const ports: SharedTaskResourcePorts = {
    profile, owner, deviceId, credentials, settings, db, invitations: () => links,
    assertOwner() { if (state.owner !== owner) throw Error('owner changed'); },
    assertLocked() { if (!lock.isHeld()) throw Error('not locked'); },
    admission: { profile, assertCurrent() { lease.admission!.assertCurrent(); if (state.hold) throw Error('held'); },
      assertDeliveryCurrent: () => lease.admission!.assertCurrent() },
    network: {
      selection: () => selection, displayName: () => 'Alice', openSocket: unexpected,
      async member() { state.members++; const m = await node.member(); await state.during(); return m; },
      outboundFetch(url, init, check) { state.dispatch(); check(); assert.ok(String(url).startsWith(serverRoot + '/')); return fetch(url, init); },
      serverApi: createServerApiClient({
        locale: () => 'zh-CN', log: { debug() {}, warn() {}, error() {} },
        auth: { getAccessToken: () => null, invalidateSession: unexpected, refresh: unexpected },
        fetch(url, init) {
          state.dispatch();
          (init as { beforeDispatch(): void }).beforeDispatch();
          assert.ok(String(url).startsWith(serverRoot + '/'));
          return fetch(url, init);
        },
      }),
    },
    queue(session, id) { state.events.push(session + id); return undefined; },
    interaction: id => ({ sessionId: id, kind: 'permission' }),
    revoke: id => state.events.push('revoke:' + id), changed: id => state.events.push(id),
    refreshFailed: err => state.events.push(String(err)),
  };
  const api = async () => {
    const r = await createSharedTaskResources(ports);
    return createHostSharedTaskApi(profile, owner, deviceId, credentials, r.network, r.admission.assertCurrent);
  };
  assert.ok(lock.tryAcquire());
  return { ports, selection, lock, lease, server, state, snapshot, journal, file, receipt, links, api, sql, open: () => createSharedTaskResources(ports) };
}

test('both encrypted vaults round trip through signed requests and the original journal', async t => {
  const f = await fixture(t);
  for (const version of [2, 3] as const) {
    f.selection.service.v = version;
    const api = await f.api();
    const { sharedTaskId } = await api.tasks.create('session', 'Task');
    const { credentials, profile } = f.ports;
    assert.ok(!(await readFile(f.file(version), 'utf8')).includes(sharedTaskId));
    const doc = readSharingVault(profile, f.file(version), version, credentials);
    assert.equal(doc.services?.[0].networkId, f.receipt.networkId);
    assert.ok(doc.routes.some(route => route.resourceId === sharedTaskId));
    assert.ok(await f.journal.recordAuthority({ ...f.snapshot, sharedTaskId }));
    assert.equal((await f.api()).routeFor(sharedTaskId)?.v, version);
  }
  assert.equal((await createSharedTaskJournal((await f.open()).db).latest()).length, 3);
  assert.deepEqual(f.state.requests, ['/api/me/identity-card', '/api/agent-net/sharing/shared-tasks', '/api/agent-net/private-sharing/shared-tasks']);
});

test('only prefetch after locking, deduplicate members and pin the selected root, server and network', async t => {
  const f = await fixture(t);
  f.lock.release();
  await assert.rejects(f.open(), /not locked/);
  assert.equal(f.state.members, 0);
  assert.ok(f.lock.tryAcquire());
  const r = await f.open();
  const service = r.network.service()!;
  assert.equal(f.state.members, 1);
  const member = r.network.member(service);
  assert.ok(member);
  assert.equal(r.network.member({ ...service, rootPublicKey: seed() }), null);
  assert.equal(r.network.member({ ...service, server: 'https://other.invalid' }), null);
  assert.equal(r.network.member({ ...service, networkId: 'private:other' }), null);
  assert.equal(r.network.member(service), member);
  assert.equal(f.state.members, 1);
  f.selection.service = { ...f.selection.service, rootPublicKey: seed() };
  assert.throws(() => r.network.member(service), /selection changed/);
  await assert.rejects(f.open(), /member mismatch/);
  f.selection.service.rootPublicKey = '';
  await assert.rejects(f.open(), /Invalid sharing service/);
});

test('checks current member version and device against the latest committed grants', async t => {
  const f = await fixture(t);
  const r = await f.open();
  const guest = generateIdentity('phone');
  const request = { id: 'request', kind: 'shared-task' as const, networkId: f.receipt.networkId,
    hostDeviceId: 'desktop', resourceId: 'share', guestDeviceId: 'phone', guestSigningKey: guest.signingKey,
    guestTransportKey: guest.transportKey, scope: { guestSubject: 'bob', memberId: 'm', memberVersion: 2 },
    requestedAt: Date.now(), expiresAt: Date.now() + 30000 };
  await r.assertMember(request);
  await assert.rejects(r.assertMember({ ...request, guestDeviceId: 'other' }), /membership mismatch/);
  await assert.rejects(r.assertMember({ ...request, scope: { ...request.scope, guestSubject: 'eve' } }), /membership mismatch/);
  await f.journal.recordAuthority({ ...f.snapshot, revision: 2, guests: [{ ...f.snapshot.guests[0], version: 3 }] });
  await assert.rejects(r.assertMember(request), /membership mismatch/);
  await r.assertMember({ ...request, scope: { ...request.scope, memberVersion: 3 } });
});

test('refuses unreadable old ciphertext or an unavailable codec even when legacy is enabled', async t => {
  const f = await fixture(t);
  f.selection.allowLegacy = true;
  const original = await readFile(f.file(3));
  await writeFile(f.file(2), 'corrupt');
  await assert.rejects(f.open(), /VAULT_UNREADABLE/);
  assert.equal(await readFile(f.file(2), 'utf8'), 'corrupt');
  assert.deepEqual(await readFile(f.file(3)), original);
  await rm(f.file(2));
  f.ports.credentials = { encrypt: plain => plain, decrypt: cipher => cipher };
  await assert.rejects(f.open(), /credentials unavailable/);
  assert.equal(f.state.members, 0);
  assert.deepEqual(f.state.requests, []);
});

test('checks pending invitations against original route and live journal before prefetch', async t => {
  const f = await fixture(t);
  for (const change of [{ rootPublicKey: seed() }, { resourceId: 'absent' }, { hostDeviceId: 'foreign' }]) {
    f.links[0] = buildAgentNetSharingInvitation({ ...f.receipt, ...change }, f.selection.serverRoot);
    await assert.rejects(f.open(), /invitation mismatch/);
  }
  f.links[0] = buildSharedTaskInvitationLink('B'.repeat(43), f.selection.serverRoot);
  await assert.rejects(f.open(), /Invalid legacy invitation/);
  f.links[0] = buildAgentNetSharingInvitation(f.receipt, f.selection.serverRoot);
  assert.ok(await f.journal.recordAuthority({ ...f.snapshot, revision: 2, status: 'closed', guests: [] }));
  await assert.rejects(f.open(), /invitation mismatch/);
  assert.equal(f.state.members, 0);
});

for (const change of ['lock', 'owner', 'vault', 'ledger', 'invitation', 'service'] as const) {
  test('prefetch rejects drift of ' + change, async t => {
    const f = await fixture(t);
    f.state.during = async () => {
      if (change === 'lock') f.lock.release();
      if (change === 'owner') f.state.owner = 'other';
      if (change === 'vault') await writeFile(f.file(2), 'successor');
      if (change === 'ledger') await f.journal.recordAuthority({ ...f.snapshot, revision: 2 });
      if (change === 'invitation') f.links.pop();
      if (change === 'service') f.selection.service.v = 2;
    };
    await assert.rejects(f.open(), /not locked|changed/);
    assert.equal(f.state.members, 1);
    assert.deepEqual(f.state.requests, []);
    if (change === 'vault') assert.equal(await readFile(f.file(2), 'utf8'), 'successor');
  });
}

test('final dispatch denies hold, delivery retains original callbacks only while owned', async t => {
  const f = await fixture(t);
  const r = await f.open();
  assert.equal(r.admission, f.ports.admission);
  assert.equal(r.settings, f.ports.settings);
  assert.equal(r.interaction('request')?.sessionId, 'request');
  r.queue('session', 'item');
  f.state.dispatch = () => { f.state.hold = true; };
  await assert.rejects(r.network.identityCard('a'.repeat(64), f.ports.assertOwner), { name: 'ServerApiError', statusCode: 0 });
  assert.equal(f.state.hold, true);
  assert.deepEqual(f.state.requests, []);
  assert.throws(() => r.queue('session', 'old'), /held/);
  r.changed('share');
  r.revoke('share');
  r.refreshFailed('offline');
  f.state.owner = 'other';
  assert.throws(() => r.changed('late'), /owner changed/);
  assert.deepEqual(f.state.events, ['sessionitem', 'share', 'revoke:share', 'offline']);
});

test('refuses a swapped issuer or a wrong account before delivering the cached member', async t => {
  const f = await fixture(t);
  f.selection.subject = 'other';
  await assert.rejects(f.open(), /member mismatch/);
  f.selection.subject = f.ports.owner;
  const r = await f.open();
  const service = r.network.service()!;
  const client = r.network.member(service)!;
  Object.assign(client, { rootPublicKey: generateIdentity('foreign').signingKey });
  assert.throws(() => r.network.member(service), /member mismatch/);
});

test('the original legacy route is only usable when explicitly selected and still owned', async t => {
  const f = await fixture(t);
  const request = { method: 'GET' as const, isCurrent: () => true };
  const path = '/api/device-link/shared-tasks';
  await assert.rejects((await f.open()).network.legacyRequest(path, request), /legacy request denied/);
  f.selection.allowLegacy = true;
  const r = await f.open();
  await r.network.legacyRequest(path, request);
  f.state.dispatch = () => { f.state.owner = 'bob'; };
  await assert.rejects(r.network.legacyRequest(path, request));
  assert.deepEqual(f.state.requests, [path]);
});

test('lost profile admission invalidates both the member and queued callbacks without releasing the shared lock', async t => {
  const f = await fixture(t);
  const r = await f.open();
  f.lease.release();
  await assert.rejects(r.network.identityCard('f'.repeat(64), f.ports.assertOwner));
  assert.throws(() => r.network.member(f.selection.service));
  assert.throws(() => r.changed('late'));
  assert.deepEqual(f.state.events, []);
  assert.ok(f.lock.isHeld());
  assert.deepEqual(f.state.requests, []);
});

test('discards a late WebSocket after losing the lock', async t => {
  const f = await fixture(t);
  const relay = new WebSocketServer({ server: f.server });
  const sockets: WebSocket[] = [];
  t.after(() => { sockets.forEach(socket => socket.terminate()); relay.close(); });
  f.ports.network.openSocket = async (url, options, check) => {
    check();
    const socket = new WebSocket(url, options);
    sockets.push(socket);
    await once(socket, 'open');
    f.lock.release();
    return socket;
  };
  const r = await f.open();
  await assert.rejects(async () => r.network.createWebSocket(f.selection.serverRoot.replace('http:', 'ws:'), {}), /not locked/);
  assert.equal(sockets.length, 1);
  assert.notEqual(sockets[0].readyState, WebSocket.OPEN);
});

async function crashedClose(t: TestContext) {
  const f = await fixture(t);
  f.sql.prepare(PREPARE_SHARED_TASKS_FOR_SESSION_SQL).run(7, 'session');
  const pendingCloses = () => f.sql.prepare("SELECT id FROM shared_task_events WHERE kind='local-close' AND revision=0 AND terminal=0")
    .all() as { id: number }[];
  assert.equal(pendingCloses().length, 1);
  const [latest] = await f.journal.latest();
  assert.deepEqual([latest.terminal, latest.snapshot], [false, null]);
  const recover = () => reconcileSharedTaskClosure(f.sql, { sessionId: 'session', marker: 7, rowIds: pendingCloses().map(r => r.id) }, () => {});
  return { ...f, recover };
}

for (const status of ['deleted', 'active'] as const) {
  test('a pending local-close left by a crash with its own authority is captured and recovers as ' + status, async t => {
    const f = await crashedClose(t);
    await f.open();
    f.sql.prepare('UPDATE sessions SET status=? WHERE id=?').run(status, 'session');
    assert.equal(f.recover(), status === 'deleted' ? 'closed' : 'active');
    assert.equal((await f.journal.latest())[0].terminal, status === 'deleted');
    if (status === 'deleted') f.links.length = 0;
    await f.open();
  });
}

test('invitations for a pending close are checked against its prior authority; other tasks are unaffected', async t => {
  const f = await fixture(t);
  f.selection.allowLegacy = true;
  assert.ok(await f.journal.recordAuthority({ ...f.snapshot, sharedTaskId: 'legacy' }));
  f.sql.prepare(PREPARE_SHARED_TASKS_FOR_SESSION_SQL).run(7, 'session');
  assert.ok((await f.journal.latest()).every(row => !row.terminal && row.snapshot === null));
  f.links.push(buildAgentNetSharingInvitation({ ...f.receipt, resourceId: 'joined', hostDeviceId: 'phone' }, f.selection.serverRoot));
  await f.open();
  f.links.push(buildAgentNetSharingInvitation({ ...f.receipt, resourceId: 'legacy', hostDeviceId: 'phone' }, f.selection.serverRoot));
  await assert.rejects(f.open(), /invitation mismatch/);
  assert.equal(f.state.members, 1);
});

const insert = "INSERT INTO shared_task_events (shared_task_id, session_id, revision, kind, terminal, snapshot, recorded_at) VALUES (?,?,?,?,0,?,1)";
for (const [name, rows] of [
  ['an orphan pending local-close', [['orphan', 'session', 0, 'local-close', null]]],
  ['a pending close whose authority is another account', [['foreign', 'session', 1, 'authority', 'eve'], ['foreign', 'session', 0, 'local-close', null]]],
  ['a pending close whose authority is another device', [['foreign', 'session', 1, 'authority', 'laptop'], ['foreign', 'session', 0, 'local-close', null]]],
  ['a non-terminal authority row without a snapshot', [['share', 'session', 9, 'authority', null]]],
] as const) {
  test('refuses ' + name, async t => {
    const f = await fixture(t);
    for (const [task, session, revision, kind, who] of rows) {
      const snapshot = who && JSON.stringify({ ...f.snapshot, sharedTaskId: task, revision,
        ...(who === 'eve' ? { ownerAccountId: who } : { hostDeviceId: who }) });
      f.sql.prepare(insert).run(task, session, revision, kind, snapshot);
    }
    await assert.rejects(f.open(), /journal mismatch/);
    assert.equal(f.state.members, 0);
  });
}

test('a provider-share route on another relay neither blocks shared-task resources nor gets prefetched', async t => {
  const f = await fixture(t);
  const { credentials, profile } = f.ports;
  const doc = readSharingVault(profile, f.file(3), 3, credentials);
  const other = generateIdentity('network');
  const providerRoute = { ...doc.routes[0], kind: 'provider-share' as const, resourceId: 'provider-1',
    server: 'http://10.0.0.5:7300', networkId: 'private:other', rootPublicKey: other.signingKey };
  publishSharingVault(profile, f.file(3), { ...doc, routes: [...doc.routes, providerRoute],
    services: [{ ...providerRoute, resourceId: 'pending-resource' }] }, credentials, () => f.lease.admission!.assertCurrent());
  const api = await f.api();
  assert.equal(f.state.members, 1);
  assert.equal(api.routeFor('share')?.kind, 'shared-task');
  assert.equal(api.routeFor('provider-1'), undefined);
  assert.deepEqual(f.state.requests, []);
});

test('joining a share on another relay of this account is refused before any request', async t => {
  const f = await fixture(t);
  const asked: Array<[string, string]> = [];
  f.ports.network.ownsPrivateRelay = (route, subject, check) => {
    check();
    asked.push([route.networkId, subject]);
    return route.networkId === 'private:mine';
  };
  const api = await f.api();
  const link = buildAgentNetSharingInvitation({ ...f.receipt, resourceId: 'theirs', hostDeviceId: 'laptop',
    networkId: 'private:mine', rootPublicKey: generateIdentity('network').signingKey }, 'https://relay.example');
  await assert.rejects(api.tasks.join(link, 'Alice'), /SHARED_TASK_SELF_JOIN/);
  assert.deepEqual(asked, [['private:mine', 'alice']]);
  assert.deepEqual(f.state.requests, []);
});

test('origin-discovery placeholders in sharing-v2 services do not break opening shared-task resources while foreign routes still fail', async t => {
  const f = await fixture(t);
  const { credentials, profile } = f.ports;
  const foreignRoot = generateIdentity('network').signingKey;
  const docV2 = readSharingVault(profile, f.file(2), 2, credentials);
  const discovery = {
    v: 2 as const,
    region: 'global' as const,
    kind: 'shared-task' as const,
    resourceId: 'origin-discovery',
    hostDeviceId: 'origin-discovery',
    server: f.selection.serverRoot,
    networkId: 'account:discovered-peer',
    rootPublicKey: foreignRoot,
  };
  publishSharingVault(profile, f.file(2), { ...docV2, services: [discovery] }, credentials, () => f.lease.admission!.assertCurrent());
  const resources = await f.open();
  assert.equal(f.state.members, 1);
  assert.equal(resources.network.member(discovery), null);
  const api = await f.api();
  assert.equal(api.routeFor('share')?.kind, 'shared-task');

  publishSharingVault(profile, f.file(2), { ...docV2, services: [{ ...discovery, resourceId: 'other-task', hostDeviceId: 'other-device' }] },
    credentials, () => f.lease.admission!.assertCurrent());
  await assert.rejects(f.open(), /SharedTask host mismatch/);

  const sameOriginRoutePlaceholder = {
    v: 2 as const,
    region: f.selection.service.region,
    kind: 'shared-task' as const,
    resourceId: 'origin-discovery',
    hostDeviceId: 'origin-discovery',
    server: f.selection.service.server,
    networkId: f.selection.service.networkId,
    rootPublicKey: f.selection.service.rootPublicKey,
  };
  publishSharingVault(profile, f.file(2), { ...docV2, routes: [...docV2.routes, sameOriginRoutePlaceholder], services: [] },
    credentials, () => f.lease.admission!.assertCurrent());
  await assert.rejects(f.open(), /SharedTask host mismatch/);
});
