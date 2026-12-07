/*
 * 测试价值
 * - 生产入口与可观察结果：createHostServer 的真实回环 HTTP → createHostService →
 *   /api/ghosts/mirrors 与 /api/ghosts/composer-list 的生产读取（真实 ghosts-ipc-service 投影）。
 * - Bug／规则依据：4B-4 的 6 条 S:mirror 预取必须只服务可信本机客户端、在 profileHold 期间可读且
 *   零业务写，切号后不得把上一个 owner 的镜像当作当前 owner 的数据返回。
 * - 现有覆盖缺口：server.test.mjs 未覆盖这两条新路由；mirror 单测只测桌面缓存。
 * - 最小失败输入：带 Origin 头 / 缺实例头的请求、hold 中的预取、切号前后的同一路由。
 * - tier：进程内联调（真实 loopback HTTP + 临时 userDataDir + 假 runtime，无 Electron）。
 */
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

  // 1. Only the trusted native client may read either route: an Origin header or a missing
  //    instance pin both fall back to PERMISSION_DENIED before any projection runs.
  const untrustedOrigin = await request(port, '/api/ghosts/mirrors', { method: 'POST', body: {}, headers: { origin: 'http://127.0.0.1:9' } });
  assert.equal(untrustedOrigin.status, 403);
  assert.equal(untrustedOrigin.body.error, 'origin_not_allowed');
  const wrongInstance = await request(port, '/api/ghosts/mirrors', { method: 'POST', body: {}, headers: { 'x-cindy-host-instance': 'other-host' } });
  assert.equal(wrongInstance.status, 409);

  // A caller that reached the service but is not the trusted native client (for example a
  // remote device-link caller) is refused before either projection runs.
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

  // 2. While the desktop holds the profile the prefetch is still served, and both routes
  //    leave the business profile byte-identical.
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

  // The composer list is account-bound: a body without the owner stamp, or for another owner,
  // is refused instead of delivering the active account list.
  const missingOwner = await request(port, '/api/ghosts/composer-list', { method: 'POST', body: {} });
  assert.equal(missingOwner.status, 409, JSON.stringify(missingOwner.body));
  assert.equal(missingOwner.body.error, 'OWNER_CHANGED');
  const staleOwner = await request(port, '/api/ghosts/composer-list', {
    method: 'POST', body: { ownerId: 'owner-previous', ownerGeneration: 0 },
  });
  assert.equal(staleOwner.status, 409, JSON.stringify(staleOwner.body));
  assert.equal(staleOwner.body.error, 'OWNER_CHANGED');
  held = false;

  // 3. The allowance is route-specific: an ordinary write path still refuses while held.
  held = true;
  const heldOther = await request(port, '/api/plugins/install', { method: 'POST', body: {} });
  assert.equal(heldOther.status, 409, JSON.stringify(heldOther.body));
  assert.equal(heldOther.body.error, 'PRECONDITION_FAILED');
  held = false;

  // 4. After an account switch the same route serves only the new owner: the stamp and every
  //    owner-derived field move together, never a mixed payload.
  owner = { id: 'owner-b', generation: 2 };
  const ownerBMirrors = await request(port, '/api/ghosts/mirrors', { method: 'POST', body: {} });
  assert.equal(ownerBMirrors.status, 200, JSON.stringify(ownerBMirrors.body));
  assert.deepEqual(ownerBMirrors.body.ownerStamp, { dataOwnerId: 'owner-b', ownerGeneration: 2 });
  assert.equal(ownerBMirrors.body.errandPrefs.auxiliaryModelLabel, 'aux-owner-b');
  assert.equal(ownerBMirrors.body.recommendations.ownerId, 'owner-b',
    'every owner-derived field follows the new owner stamp');
  assert.deepEqual(tree(profile), beforeHold, 'reads stay zero-write across an owner switch');
});
