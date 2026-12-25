import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../desktop/src/main/localDb/schema.js';
import { startHostSharedTasks } from './assembly/shared-tasks-stage5.js';
import { buildAgentNetSharingInvitation } from '@cindy/agent-net';
import { createDelegation, issueCertificate, generateIdentity } from '@cindy/agent-net-relay';
import { createCredentialStore } from './credentials/store.mjs';
import { createHostSharedTaskApi, type HostSharingNetwork } from './shared-tasks.js';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.js';

test('a copied encrypted invitation retains its guest identity across handoff and never uses legacy HTTP', async () => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-sharing-')));
  const key = randomBytes(32);
  const store = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt(value: string) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    decrypt(value: string) {
      const data = Buffer.from(value, 'base64'), decrypt = createDecipheriv('aes-256-gcm', key, data.subarray(0,12));
      decrypt.setAuthTag(data.subarray(12,28));
      return Buffer.concat([decrypt.update(data.subarray(28)), decrypt.final()]).toString('utf8');
    },
  } });
  const root = generateIdentity('network'), host = generateIdentity('desktop');
  const networkId = 'private:test', rootPublicKey = root.signingKey, resourceId = 'shared';
  const certificate = issueCertificate(root.signingPrivateKey, { networkId, identity: host, role: 'owner', subject: 'owner' });
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const pathname = req.url!;
      requests.push(pathname);
      assert.match(pathname, /^\/api\/agent-net\/private-sharing\//);
      assert.match(req.headers.authorization!, /^AgentNetPrivate /);
      const { signingKey } = JSON.parse(Buffer.from(req.headers.authorization!.split(' ')[1], 'base64url').toString());
      const guestSubject = 'guest:' + signingKey;
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const detail = { sharedTaskId: resourceId, sessionId: 'remote-session', title: 'Remote', status: 'active', revision: 1,
        ownerAccountId: 'owner', hostDeviceId: host.deviceId,
        guests: [{ accountId: guestSubject, memberId: 'member', version: 2, deviceIds: [guestSubject], displayName: 'Guest', joinedAt: 1 }] };
      if (pathname.endsWith('/join')) {
        res.end(JSON.stringify({ status: 'joined', created: true, sharedTaskId: resourceId, memberId: requests.filter(url => url.endsWith('/join')).length === 1 ? 'member' : 'successor' }));
      } else if (pathname.endsWith('/shared-tasks')) res.end(JSON.stringify({ sharedTasks: [detail] }));
      else if (pathname.endsWith('/shared-tasks/shared')) res.end(JSON.stringify(detail));
      else {
        assert.ok(req.headers['x-agent-net-applicant']);
        const delegation = createDelegation(host, certificate, { kind: 'shared-task', resourceId,
          guest: { signingKey: body.signingKey, transportKey: body.transportKey, deviceId: guestSubject },
          scope: { guestSubject, memberId: 'member', memberVersion: 2 } });
        res.end(JSON.stringify({ id: delegation.id, status: 'ready', networkId, rootPublicKey, certificate, delegation }));
      }
    } catch { res.writeHead(400); res.end('{}'); }
  });
  let legacy = 0;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const serverRoot = 'http://127.0.0.1:' + addr.port;
    const net: HostSharingNetwork = {
      service: () => null, allowLegacy: () => true, encryptedActive: () => false, member: () => null, serverRoot, app: 'cindy', realm: 'global',
      displayName: () => 'Guest', legacyRequest: async () => { legacy++; throw Error('legacy'); },
      fetch, identityCard: async () => { throw Error('private network'); }, createWebSocket: () => { throw Error('not connected'); },
    };
    const api = (owner: string) => createHostSharedTaskApi(profile, owner, 'guest-device', store, net, () => {});
    const link = buildAgentNetSharingInvitation({ kind: 'shared-task', v: 3, hostDeviceId: host.deviceId, region: 'global',
      networkId, rootPublicKey, resourceId, invitation: 'A'.repeat(43) }, serverRoot);
    const file = ownerScopedPath(profile, 'guest', 'device-link-relay', 'agent-net', 'sharing-v3.enc');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const provider = { kind: 'provider-share', resourceId: 'provider', hostDeviceId: host.deviceId, region: 'global',
      v: 3, server: serverRoot, rootPublicKey, networkId };
    const seed = randomBytes(32).toString('base64url');
    fs.writeFileSync(file, store.encrypt(JSON.stringify({ version: 3, seed, routes: [provider] })));
    const first = api('guest');
    assert.equal((await first.tasks.join(link, 'Guest')).sharedTaskId, resourceId);
    const next = api('guest');
    const restored = next.routeFor(resourceId);
    assert.ok(restored?.seed);
    assert.deepEqual(restored, first.routeFor(resourceId));
    assert.equal(api('other').routeFor(resourceId), undefined);
    const db = new Database(path.join(profile, 'guest.sqlite'));
    db.exec('CREATE TABLE shared_task_events (id INTEGER PRIMARY KEY, shared_task_id TEXT, session_id TEXT, terminal INTEGER, snapshot TEXT, kind TEXT, revision INTEGER, recorded_at INTEGER)');
    let reads = 0;
    const peer = sharedTaskHostPeer(resourceId, host.deviceId);
    net.allowLegacy = () => false;
    let runtime: Awaited<ReturnType<typeof startHostSharedTasks>> | undefined;
    try {
      runtime = await startHostSharedTasks({ owner: 'guest', deviceId: 'guest-device', profile, credentials: store,
        network: net, db: createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) }), assertOwner() {},
        admission: { profile, assertCurrent() {} }, changed() {}, revoke() {}, refreshFailed(error) { throw error; },
        queue: () => undefined, interaction: () => undefined, settings: {
          readDeviceLinkSettings() { throw Error('unexpected setting'); }, updateDeviceLinkSetting() { throw Error('unexpected setting'); },
        },
        async connect(check) {
          check('guest','guest-device','global');
          return { owner: 'guest', generation: () => 1, deviceId: () => 'guest-device', realm: 'global', hasCapability: () => true, close: async () => {},
            scoped: { async open(name, client, current) {
              current();
              assert.equal(name, peer);
              assert.equal(client?.delegation?.resourceId, resourceId);
              assert.equal(client.delegation.scope?.memberId, 'member');
              assert.equal(client.delegation.scope?.memberVersion, 2);
            }, async session(name, id, current) {
              current(); assert.equal(name, peer); assert.equal(id, 'remote-session'); reads++; return { id };
            }, close() {} } };
        },
      });
      assert.deepEqual(await runtime.openJoined({ owner: 'guest', kind: 'document', assertCurrent() {} }, resourceId),
        { peer, session: { id: 'remote-session' }, ownerAccountId: 'owner' });
      assert.equal(reads, 1);
    } finally { await runtime?.stop(); db.close(); }
    const snapshot = JSON.parse(store.decrypt(fs.readFileSync(file, 'utf8')));
    assert.equal(snapshot.seed, seed);
    assert.deepEqual(snapshot.routes[0], provider);
    const concurrent = store.encrypt(JSON.stringify({ ...snapshot, routes: [...snapshot.routes, { ...provider, resourceId: 'provider-2' }] }));
    fs.writeFileSync(file, concurrent);
    await assert.rejects(first.tasks.join(link, 'Guest'), /VAULT_CHANGED/);
    assert.equal(fs.readFileSync(file, 'utf8'), concurrent);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(restored.seed));
    fs.writeFileSync(file, 'bad ciphertext');
    assert.throws(() => api('guest'), /UNREADABLE/);
    assert.equal(legacy, 0);
    assert.deepEqual(requests.map(url => url.split('/').at(-1)), ['join', 'shared-tasks', 'shared', 'transport', 'join']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('tasks.list omission retirement respects admissionEpoch across concurrent same-memberId re-join and tasks.get refreshes rotated memberId', async () => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-sharing-epoch-')));
  const key = randomBytes(32);
  const store = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt(value: string) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    decrypt(value: string) {
      const data = Buffer.from(value, 'base64'), decrypt = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decrypt.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decrypt.update(data.subarray(28)), decrypt.final()]).toString('utf8');
    },
  } });
  const root = generateIdentity('network-epoch'), host = generateIdentity('desktop-epoch');
  const networkId = 'private:epoch-test', rootPublicKey = root.signingKey, resourceId = 'epoch-task';
  let releaseStaleList!: () => void;
  let staleListStarted!: () => void;
  const staleListReady = new Promise<void>(resolve => { staleListStarted = resolve; });
  const staleListGate = new Promise<void>(resolve => { releaseStaleList = resolve; });
  let listCount = 0;
  let detailMemberId = 'member-v1';
  const server = createServer(async (req, res) => {
    try {
      for await (const _chunk of req) { void _chunk; }
      const pathname = req.url!;
      const { signingKey } = JSON.parse(Buffer.from(req.headers.authorization!.split(' ')[1], 'base64url').toString());
      const guestSubject = 'guest:' + signingKey;
      if (pathname.endsWith('/join')) {
        res.end(JSON.stringify({ status: 'joined', created: false, sharedTaskId: resourceId, memberId: 'member-v1' }));
        return;
      }
      if (pathname.endsWith('/shared-tasks')) {
        listCount += 1;
        if (listCount === 1) {
          staleListStarted();
          await staleListGate;
          res.end(JSON.stringify({ sharedTasks: [] }));
          return;
        }
        res.end(JSON.stringify({ sharedTasks: [], authorityIncomplete: listCount === 3,
          unavailableSharedTaskIds: listCount === 2 ? [resourceId] : ['other-task'] }));
        return;
      }
      if (pathname.endsWith('/shared-tasks/' + resourceId)) {
        res.end(JSON.stringify({
          sharedTaskId: resourceId, sessionId: 'remote-session', title: 'Epoch', status: 'active', revision: 2,
          ownerAccountId: 'owner', hostDeviceId: host.deviceId,
          guests: [{ accountId: guestSubject, memberId: detailMemberId, version: 2, deviceIds: [guestSubject], displayName: 'Guest', joinedAt: 1 }],
        }));
        return;
      }
      res.writeHead(404); res.end('{}');
    } catch { res.writeHead(400); res.end('{}'); }
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const serverRoot = 'http://127.0.0.1:' + addr.port;
    const net: HostSharingNetwork = {
      service: () => null, allowLegacy: () => false, encryptedActive: () => false, member: () => null, serverRoot, app: 'cindy', realm: 'global',
      displayName: () => 'Guest', legacyRequest: async () => { throw Error('legacy'); },
      fetch, identityCard: async () => { throw Error('private network'); }, createWebSocket: () => { throw Error('not connected'); },
    };
    const api = createHostSharedTaskApi(profile, 'guest', 'guest-device', store, net, () => {});
    const link = buildAgentNetSharingInvitation({ kind: 'shared-task', v: 3, hostDeviceId: host.deviceId, region: 'global',
      networkId, rootPublicKey, resourceId, invitation: 'B'.repeat(43) }, serverRoot);

    await api.tasks.join(link, 'Guest');
    const initialSeed = api.routeFor(resourceId)?.seed;
    assert.equal(api.routeFor(resourceId)?.memberId, 'member-v1');
    assert.equal(api.routeFor(resourceId)?.retired, false);

    const inFlightList = api.tasks.list();
    await staleListReady;
    await api.tasks.join(link, 'Guest');
    releaseStaleList();
    await inFlightList;

    assert.equal(api.routeFor(resourceId)?.retired, false);
    assert.equal(api.routeFor(resourceId)?.memberId, 'member-v1');
    assert.equal(api.routeFor(resourceId)?.seed, initialSeed);

    const pending = await api.tasks.list();
    assert.equal(api.routeFor(resourceId)?.retired, false);
    assert.deepEqual(pending.pendingGuestPeers, new Set([sharedTaskHostPeer(resourceId, host.deviceId)]));
    assert.deepEqual((await api.tasks.list()).pendingGuestPeers, pending.pendingGuestPeers);
    assert.equal(api.routeFor(resourceId)?.seed, initialSeed);

    detailMemberId = 'member-v2';
    await api.tasks.get(resourceId);
    assert.equal(api.routeFor(resourceId)?.memberId, 'member-v2');
    assert.notEqual(api.routeFor(resourceId)?.seed, initialSeed);

    await api.tasks.list();
    assert.equal(api.routeFor(resourceId)?.retired, true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('tasks.list keeps joined guest peers pending while one origin list request fails', async () => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-sharing-rejected-')));
  const key = randomBytes(32);
  const store = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt(value: string) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    decrypt(value: string) {
      const data = Buffer.from(value, 'base64'), decrypt = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decrypt.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decrypt.update(data.subarray(28)), decrypt.final()]).toString('utf8');
    },
  } });
  const createOrigin = (resourceId: string, state: { fail: boolean }) => {
    const root = generateIdentity('network-' + resourceId), host = generateIdentity('desktop-' + resourceId);
    const networkId = 'private:' + resourceId, rootPublicKey = root.signingKey;
    issueCertificate(root.signingPrivateKey, { networkId, identity: host, role: 'owner', subject: 'owner' });
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const pathname = req.url!;
        assert.match(pathname, /^\/api\/agent-net\/private-sharing\//);
        assert.match(req.headers.authorization!, /^AgentNetPrivate /);
        if (pathname.endsWith('/join')) {
          res.end(JSON.stringify({ status: 'joined', created: true, sharedTaskId: resourceId, memberId: 'member' }));
        } else if (pathname.endsWith('/shared-tasks')) {
          if (state.fail) { res.writeHead(500); res.end('{}'); }
          else res.end(JSON.stringify({ sharedTasks: [] }));
        } else { res.writeHead(404); res.end('{}'); }
      } catch { res.writeHead(400); res.end('{}'); }
    });
    return { server, networkId, rootPublicKey, hostDeviceId: host.deviceId };
  };
  const failed = { fail: false }, healthy = { fail: false };
  const first = createOrigin('failed-origin-task', failed), second = createOrigin('healthy-origin-task', healthy);
  try {
    await new Promise<void>(resolve => first.server.listen(0, '127.0.0.1', resolve));
    await new Promise<void>(resolve => second.server.listen(0, '127.0.0.1', resolve));
    const root = (server: ReturnType<typeof createOrigin>) => {
      const address = server.server.address();
      assert.ok(address && typeof address === 'object');
      return 'http://127.0.0.1:' + address.port;
    };
    const net: HostSharingNetwork = {
      service: () => null, allowLegacy: () => false, encryptedActive: () => false, member: () => null,
      serverRoot: root(first), app: 'cindy', realm: 'global', displayName: () => 'Guest',
      legacyRequest: async () => { throw Error('legacy'); }, fetch,
      identityCard: async () => { throw Error('private network'); }, createWebSocket: () => { throw Error('not connected'); },
    };
    const api = createHostSharedTaskApi(profile, 'guest', 'guest-device', store, net, () => {});
    const link = (origin: ReturnType<typeof createOrigin>, resourceId: string) => buildAgentNetSharingInvitation({
      kind: 'shared-task', v: 3, hostDeviceId: origin.hostDeviceId, region: 'global', networkId: origin.networkId,
      rootPublicKey: origin.rootPublicKey, resourceId, invitation: 'A'.repeat(43),
    }, root(origin));
    await api.tasks.join(link(first, 'failed-origin-task'), 'Guest');
    await api.tasks.join(link(second, 'healthy-origin-task'), 'Guest');
    failed.fail = true;
    const pending = await api.tasks.list();
    assert.equal(pending.authorityIncomplete, true);
    assert.equal(pending.length, 0);
    assert.deepEqual(pending.pendingGuestPeers, new Set([sharedTaskHostPeer('failed-origin-task', first.hostDeviceId)]));
    assert.equal(api.routeFor('failed-origin-task')?.retired, false);
  } finally {
    for (const origin of [first, second]) {
      origin.server.closeAllConnections();
      await new Promise<void>(resolve => origin.server.close(() => resolve()));
    }
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
