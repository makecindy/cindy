import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { assertGhostComposerOwner, createHostGhostsIpcService } from './plugins/ghosts-ipc-service.ts';
import { createHostServer } from './server.mjs';
import { createHostService } from './service.mjs';

const TOKEN = 'ghost-mirror-route-token';
const INSTANCE = 'ghost-mirror-route-host';

function tree(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
    const full = path.join(root, file);
    const info = fs.lstatSync(full, { bigint: true });
    return [file, info.isFile()
      ? createHash('sha256').update(fs.readFileSync(full)).digest('hex')
      : `dir:${info.mode}`];
  });
}

function request(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-cindy-host-instance': INSTANCE,
        ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        ...headers,
      },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.end(payload ?? undefined);
  });
}

test('ghost mirror routes are trusted-only, hold-readable and owner-scoped', { timeout: 30_000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ghost-mirror-routes-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  configureUserDataDir(profile);

  let owner = { id: 'owner-a', generation: 1 };
  let held = false;
  const runtime = {
    current: () => true,
    availableGhosts: () => [],
    availableGhostsReadOnly: () => [],
    isAvailableForSession: () => false,
    isAvailableForSessionReadOnly: () => false,
    root: () => path.join(root, 'cindy-brain'),
  };
  const service = createHostGhostsIpcService({
    getPlugins: () => runtime,
    getOwnerId: () => owner.id,
    getProvisionIdentity: () => null,
    getBuiltinGhostsDir: () => path.join(profile, 'builtin-ghosts'),
    getAuxiliaryModelLabel: () => `aux-${owner.id}`,
  });
  const server = createHostServer({
    token: TOKEN,
    instanceId: INSTANCE,
    probe: () => ({}),
    isOwnerReady: () => true,
    profileHold: () => (held ? 'desktop-in-use' : null),
    ghostMirrors: () => ({
      ownerStamp: { dataOwnerId: owner.id, ownerGeneration: owner.generation },
      ...service.readMirrorsSnapshot(),
    }),
    ghostComposerList: (workingDir, requested) => {
      const current = { dataOwnerId: owner.id, ownerGeneration: owner.generation };
      assertGhostComposerOwner(requested, current);
      const result = service.listComposerGhosts(workingDir);
      assertGhostComposerOwner(requested, { dataOwnerId: owner.id, ownerGeneration: owner.generation });
      return result;
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.() ?? server.close(); });
  const port = server.address().port;

  const untrustedOrigin = await request(port, '/api/ghosts/mirrors', { method: 'POST', body: {}, headers: { origin: 'http://127.0.0.1:9' } });
  assert.equal(untrustedOrigin.status, 403);
  assert.equal(untrustedOrigin.body.error, 'origin_not_allowed');
  const wrongInstance = await request(port, '/api/ghosts/mirrors', { method: 'POST', body: {}, headers: { 'x-cindy-host-instance': 'other-host' } });
  assert.equal(wrongInstance.status, 409);

  const directService = createHostService({
    profileHold: () => null,
    ghostMirrors: () => assert.fail('the projection must not run for an untrusted caller'),
    ghostComposerList: () => assert.fail('the projection must not run for an untrusted caller'),
  });
  for (const pathname of ['/api/ghosts/mirrors', '/api/ghosts/composer-list']) {
    await assert.rejects(
      directService(pathname, {}, { caller: 'device:remote-1', trustedNativeClient: false }),
      { code: 'PERMISSION_DENIED' },
      pathname,
    );
  }

  const beforeHold = tree(profile);
  held = true;
  const heldMirrors = await request(port, '/api/ghosts/mirrors', { method: 'POST', body: {} });
  assert.equal(heldMirrors.status, 200, JSON.stringify(heldMirrors.body));
  assert.equal(heldMirrors.body.ownerStamp.dataOwnerId, 'owner-a');
  assert.equal(heldMirrors.body.ownerStamp.ownerGeneration, 1);
  assert.equal(heldMirrors.body.recommendations.ownerId, 'owner-a');
  assert.deepEqual(heldMirrors.body.recommendations.recentIds, []);
  assert.deepEqual(heldMirrors.body.recentUsage, { ids: [] });
  assert.deepEqual(heldMirrors.body.unread, { entries: [] });
  assert.deepEqual(heldMirrors.body.builtinStatus.builtinIds, []);
  assert.deepEqual(heldMirrors.body.workdirPrefs, { disabledByWorkdir: {} });
  assert.deepEqual(heldMirrors.body.errandPrefs, { byGhostId: {}, auxiliaryModelLabel: 'aux-owner-a', ready: true });

  const heldComposer = await request(port, '/api/ghosts/composer-list', { method: 'POST', body: { ownerId: 'owner-a', ownerGeneration: 1 } });
  assert.equal(heldComposer.status, 200, JSON.stringify(heldComposer.body));
  assert.ok(Array.isArray(heldComposer.body), 'composer list is an entry array');
  assert.deepEqual(tree(profile), beforeHold, 'held prefetch must not write the profile');

  const missingOwner = await request(port, '/api/ghosts/composer-list', { method: 'POST', body: {} });
  assert.equal(missingOwner.status, 409, JSON.stringify(missingOwner.body));
  assert.equal(missingOwner.body.error, 'OWNER_CHANGED');
  const staleOwner = await request(port, '/api/ghosts/composer-list', {
    method: 'POST', body: { ownerId: 'owner-previous', ownerGeneration: 0 },
  });
  assert.equal(staleOwner.status, 409, JSON.stringify(staleOwner.body));
  assert.equal(staleOwner.body.error, 'OWNER_CHANGED');
  held = false;

  held = true;
  const heldOther = await request(port, '/api/plugins/install', { method: 'POST', body: {} });
  assert.equal(heldOther.status, 409, JSON.stringify(heldOther.body));
  assert.equal(heldOther.body.error, 'PRECONDITION_FAILED');
  held = false;

  owner = { id: 'owner-b', generation: 2 };
  const ownerBMirrors = await request(port, '/api/ghosts/mirrors', { method: 'POST', body: {} });
  assert.equal(ownerBMirrors.status, 200, JSON.stringify(ownerBMirrors.body));
  assert.deepEqual(ownerBMirrors.body.ownerStamp, { dataOwnerId: 'owner-b', ownerGeneration: 2 });
  assert.equal(ownerBMirrors.body.errandPrefs.auxiliaryModelLabel, 'aux-owner-b');
  assert.equal(ownerBMirrors.body.recommendations.ownerId, 'owner-b',
    'every owner-derived field follows the new owner stamp');
  assert.deepEqual(tree(profile), beforeHold, 'reads stay zero-write across an owner switch');
});
