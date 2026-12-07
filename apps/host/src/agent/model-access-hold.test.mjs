/*
 * 测试价值
 * - 生产入口：真实 HTTP → createHostServer → createHostService 的 hold 闸 → retryModelAccess（同 main.ts）
 *   → createHostModelAccess（credentialsSync 状态机）→ createHostServerApi → loopback 假上游；
 *   回合上报 key 被拒走 reportRejectedKey，释放走 resumeAfterProfileHold（main.ts onInputReleased）。
 * - 依据／缺口：共存方案 A 要求 hold 期间 Host 不写桌面共用的凭据。路由闸只拦“请求前已 hold”的
 *   retry；hold 前已在途的同步、退避中的下一次尝试、key 被拒后的静默重同步仍会写 xd key 和
 *   owner 目录的 model-access-credentials.json（batch4g5c-retry-probe 实测）。
 * - 最小失败输入：GET 在途时进入 hold；退避期间进入 hold；hold 中上报 key 被拒；GET 在途时
 *   hold 进入又释放；释放后补同步；hold 中切号；GET 在途时 hold 进入又释放后上游回 403／503
 *   （首审 review-r1 P1：旧答复把当前账号置成 unsupported／disabled，且不再补读）。
 * - tier：进程内联调；隔离临时 profile、loopback HTTP、无 Electron；xd key 存储是 profile 内的
 *   文件替身（生产是凭据库），只用来观察写入。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHostServer } from '../server.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostModelAccess } from './model-access.ts';
import { createProviderCatalog } from './providers.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';

const TOKEN = 'model-access-hold-token';
const OLD_KEY = 'synthetic-old-key';
const NEW_KEY = 'synthetic-new-key';
const INITIAL = { status: 200, body: { endpoint: 'https://gateway.fixture.invalid', apiKey: 'synthetic-initial-key' } };
const OK = { status: 200, body: { endpoint: 'https://gateway.fixture.invalid', apiKey: NEW_KEY } };

/** Every file of the profile with its content hash and mtime (ns). */
const fingerprint = root => fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
  const info = fs.lstatSync(path.join(root, file), { bigint: true });
  return info.isFile()
    ? [file, createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex'), String(info.mtimeNs)]
    : [file];
});

const gate = () => { let open; const opened = new Promise(resolve => { open = resolve; }); return { opened, open }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(condition) { while (!condition()) await turn(); }

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}

async function fixture(t, plan, { rejectNewKey = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-model-access-hold-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  configureUserDataDir(profile);
  const setOwner = ownerId => configureHostOwner({ userDataDir: profile, ownerId });
  setOwner('owner-a');
  t.after(() => setOwner(null));

  const keyFile = path.join(profile, 'xd-key.synthetic');
  fs.writeFileSync(keyFile, OLD_KEY);
  const keyWrites = [];
  const published = [];
  let nextOk;
  const upstream = [];
  const answered = [];
  let served = 0;
  const upstreamServer = http.createServer(async (request, response) => {
    upstream.push({ method: request.method, url: request.url });
    const index = served++;
    // The first request is the synchronization signing in starts by itself (credentialsSync.handleAuthChange).
    const step = index === 0 ? INITIAL : plan[Math.min(index - 1, plan.length - 1)];
    await step.before?.();
    response.writeHead(step.status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(step.body), () => answered.push(index));
  });
  const upstreamPort = await listen(t, upstreamServer);
  const serverApi = createHostServerApi({ token: () => 'synthetic-session', refresh: async () => false,
    invalidate: async () => {}, locale: () => 'en' });

  // input-queue.mjs: the generation is raised when a hold begins.
  let held = null;
  let generation = 0;
  const priceFile = path.join(profile, 'cache', 'model-pricing.json');
  fs.mkdirSync(path.dirname(priceFile), { recursive: true });
  fs.writeFileSync(priceFile, '[{"id":"fixture-model"}]');
  const listProviders = createProviderCatalog({
    readProviders: async () => [], fetchModels: async () => [],
    applyModels: () => {}, readModels: () => [],
    applyPricedModels: models => fs.writeFileSync(priceFile, JSON.stringify(models)),
    isProfileHeld: () => held !== null,
  });
  const modelAccess = createHostModelAccess({ ownerId: 'owner-a', region: 'global',
    readKey: () => fs.readFileSync(keyFile, 'utf8'),
    writeKey: value => {
      keyWrites.push({ held });
      if (rejectNewKey && value === NEW_KEY) return false;
      fs.writeFileSync(keyFile, value);
      return true;
    },
    request: (route, method) => serverApi(route, { baseUrl: `http://127.0.0.1:${upstreamPort}`, method, redactErrorDetails: true }),
    publish: status => {
      published.push(status.state);
      listProviders.noteCredentialStatus(status);
      if (status.state === 'ok') nextOk?.open();
    },
    onKeyChanged: () => {},
    isProfileHeld: () => held !== null,
    profileHoldGeneration: () => generation,
  });
  t.after(() => modelAccess.close());
  await modelAccess.start();
  assert.equal(upstream.length, 1);
  upstream.length = 0; answered.length = 0; keyWrites.length = 0; published.length = 0;
  fs.writeFileSync(keyFile, OLD_KEY);
  nextOk = gate();

  const server = createHostServer({ token: TOKEN, probe: () => ({ status: 'ok' }),
    profileHold: () => held,
    modelAccess: () => modelAccess.sync.getStatus(),
    retryModelAccess: () => modelAccess.retry(),
  });
  const port = await listen(t, server);
  const retry = () => fetch(`http://127.0.0.1:${port}/api/model-access/retry`, { method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' })
    .then(async reply => ({ status: reply.status, body: await reply.json() }));
  return {
    profile, keyFile, keyWrites, published, upstream, answered, modelAccess, retry, setOwner,
    nextOk: nextOk.opened,
    key: () => fs.readFileSync(keyFile, 'utf8'),
    hold: () => { if (held === null) generation++; held = 'desktop-handover'; },
    release: () => { held = null; modelAccess.resumeAfterProfileHold(); },
    snapshot: () => fingerprint(profile),
  };
}

test('not held: a retry fetches the credentials once and saves the key', async t => {
  const f = await fixture(t, [OK]);
  const reply = await f.retry();
  assert.equal(reply.status, 200);
  assert.equal(reply.body.state, 'ok');
  assert.equal(f.upstream.length, 1);
  assert.equal(f.keyWrites.length, 1);
  assert.equal(f.key(), NEW_KEY);
});

test('held before the request: the route refuses, nothing is fetched or written', async t => {
  const f = await fixture(t, [OK]);
  f.hold();
  const before = f.snapshot();
  const reply = await f.retry();
  assert.equal(reply.status, 409);
  assert.equal(reply.body.error, 'PRECONDITION_FAILED');
  assert.equal(f.upstream.length, 0);
  assert.equal(f.keyWrites.length, 0);
  assert.deepEqual(f.snapshot(), before);
});

test('a hold that begins while the GET is in flight: 409, the answer is dropped, no local write', async t => {
  const response = gate();
  const f = await fixture(t, [{ ...OK, before: () => response.opened }]);
  const pending = f.retry();
  await until(() => f.upstream.length === 1);
  f.hold();
  const before = f.snapshot();
  response.open();
  const reply = await pending;
  assert.equal(reply.status, 409);
  assert.equal(reply.body.error, 'PRECONDITION_FAILED');
  assert.equal(f.keyWrites.length, 0);
  assert.equal(f.key(), OLD_KEY);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.upstream.length, 1);
  assert.deepEqual(f.published, ['syncing']);
});

test('a hold that begins and ends while the GET is in flight: that answer is dropped, a fresh round saves', async t => {
  const response = gate();
  const f = await fixture(t, [{ ...OK, before: () => response.opened }, OK]);
  const pending = f.retry();
  await until(() => f.upstream.length === 1);
  f.hold();
  f.release();
  response.open();
  const reply = await pending;
  assert.equal(reply.status, 409, 'the round that crossed a hold reports nothing saved');
  await until(() => f.keyWrites.length === 1);
  assert.equal(f.upstream.length, 2, 'a fresh round runs after the dropped one');
  assert.equal(f.key(), NEW_KEY);
  assert.deepEqual(f.keyWrites, [{ held: null }]);
});

test('a hold that begins during the retry backoff: the next attempt is not sent, nothing is written', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, [{ status: 500, body: { error: 'synthetic' } }, OK]);
  const pending = f.retry();
  let reply = null;
  void pending.then(value => { reply = value; });
  // The transport's own timers are mocked too: move time in small steps until the first answer is
  // sent. The backoff sleep starts only after the client reads that answer, so these steps cannot run it.
  while (f.answered.length === 0) { t.mock.timers.tick(10); await turn(); }
  f.hold();
  const before = f.snapshot();
  while (!reply) { t.mock.timers.tick(2_000); await turn(); }
  assert.equal(reply.status, 409);
  assert.equal(f.upstream.length, 1, 'no attempt is sent while held');
  assert.equal(f.keyWrites.length, 0);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.published, ['syncing']);
});

test('a hold that begins and ends during the backoff: the old round sends nothing more, a fresh round saves', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, [{ status: 500, body: { error: 'synthetic' } }, OK]);
  const pending = f.retry();
  let reply = null;
  void pending.then(value => { reply = value; });
  while (f.answered.length === 0) { t.mock.timers.tick(10); await turn(); }
  f.hold();
  f.release();
  while (!reply) { t.mock.timers.tick(2_000); await turn(); }
  assert.equal(reply.status, 409, 'the round that crossed a hold reports nothing saved');
  while (f.keyWrites.length === 0) { t.mock.timers.tick(10); await turn(); }
  assert.equal(f.upstream.length, 2, 'the failed first attempt, then the fresh round only');
  assert.deepEqual(f.keyWrites, [{ held: null }]);
  assert.equal(f.key(), NEW_KEY);
});

test('a rejected key reported while held: no resync is sent and nothing is written', async t => {
  const f = await fixture(t, [OK]);
  f.hold();
  const before = f.snapshot();
  f.modelAccess.reportRejectedKey(OLD_KEY);
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(f.upstream.length, 0);
  assert.equal(f.keyWrites.length, 0);
  assert.deepEqual(f.snapshot(), before);
});

for (const inFlight of [false, true]) {
  test(`rejected-key recovery ${inFlight ? 'interrupted by' : 'requested during'} a hold remains silent on write failure`, { timeout: 5_000 }, async t => {
    const response = gate();
    const plan = inFlight ? [{ ...OK, before: () => response.opened }, OK] : [OK];
    const f = await fixture(t, plan, { rejectNewKey: true });
    const before = f.snapshot();
    if (inFlight) {
      f.modelAccess.reportRejectedKey(OLD_KEY);
      await until(() => f.upstream.length === 1);
      f.hold();
    } else {
      f.hold();
      f.modelAccess.reportRejectedKey(OLD_KEY);
    }
    f.release();
    response.open();
    await until(() => f.keyWrites.length === 1);
    await turn();
    assert.equal(f.upstream.length, plan.length);
    assert.deepEqual(f.keyWrites, [{ held: null }]);
    assert.deepEqual(f.published, []);
    assert.equal(f.modelAccess.sync.getStatus().state, 'ok');
    assert.equal(f.key(), OLD_KEY);
    assert.deepEqual(f.snapshot(), before);
  });
}

test('after the hold ends, the skipped synchronization runs exactly once', async t => {
  const f = await fixture(t, [OK]);
  f.hold();
  f.modelAccess.reportRejectedKey(OLD_KEY);
  await assert.rejects(f.modelAccess.retry(), { code: 'PRECONDITION_FAILED' });
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(f.upstream.length, 0);
  f.release();
  f.modelAccess.resumeAfterProfileHold();
  await until(() => f.keyWrites.length === 1);
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(f.upstream.length, 1);
  assert.deepEqual(f.keyWrites, [{ held: null }]);
  assert.equal(f.key(), NEW_KEY);
  assert.equal(f.modelAccess.sync.getStatus().state, 'ok');
});

test('an account switch during the hold: nothing is synchronized on release', async t => {
  const f = await fixture(t, [OK]);
  f.hold();
  f.modelAccess.reportRejectedKey(OLD_KEY);
  for (let i = 0; i < 20; i++) await turn();
  f.setOwner('owner-b');
  const before = f.snapshot();
  f.release();
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(f.upstream.length, 0);
  assert.equal(f.keyWrites.length, 0);
  assert.deepEqual(f.snapshot(), before);
});

// An error answer takes the state machine's error branch, which writes nothing itself: the round
// must still be dropped there, or the previous hold generation's 403/503 becomes this account's
// final state and no fresh read follows (review-r1 P1).
for (const [status, terminal] of [[403, 'unsupported'], [503, 'disabled']]) {
  test(`a ${status} answer to a GET that crossed a whole hold is dropped: no ${terminal} state, one fresh read`, async t => {
    const response = gate();
    const f = await fixture(t, [{ status, body: { error: 'synthetic' }, before: () => response.opened }, OK]);
    const pending = f.retry();
    await until(() => f.upstream.length === 1);
    f.hold();
    f.release();
    response.open();
    const reply = await pending;
    assert.equal(reply.status, 409, 'the round that crossed a hold reports nothing saved');
    for (let i = 0; i < 200 && f.keyWrites.length === 0; i++) await turn();
    for (let i = 0; i < 20; i++) await turn();
    assert.ok(!f.published.includes(terminal), `published ${f.published.join(', ')}`);
    assert.equal(f.upstream.length, 2, 'exactly one fresh GET after the dropped answer');
    assert.deepEqual(f.keyWrites, [{ held: null }]);
    assert.equal(f.modelAccess.sync.getStatus().state, 'ok');
  });
}

// rotate (wired with model-access:rotate after 4G-5a) never passes the round continuation above, so
// the dispatch and write rechecks stay its only guards.
test('a rotation while held sends nothing and writes nothing', async t => {
  const f = await fixture(t, [OK]);
  f.hold();
  const before = f.snapshot();
  await assert.rejects(f.modelAccess.sync.rotate(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.upstream.length, 0);
  assert.equal(f.keyWrites.length, 0);
  assert.deepEqual(f.snapshot(), before);
  f.release();
  await turn();
  assert.equal(f.upstream.length, 0);
});

test('a new rotation after an uneventful hold is admitted immediately', async t => {
  const f = await fixture(t, [OK]);
  f.hold();
  f.release();
  assert.equal((await f.modelAccess.sync.rotate()).state, 'ok');
  assert.deepEqual(f.upstream, [{ method: 'POST', url: '/api/model-access/credentials/rotate' }]);
  assert.deepEqual(f.keyWrites, [{ held: null }]);
  assert.equal(f.key(), NEW_KEY);
});

for (const { releaseFirst, rotationResponse } of [
  { releaseFirst: false, rotationResponse: OK },
  { releaseFirst: true, rotationResponse: OK },
  { releaseFirst: true, rotationResponse: { status: 500, body: { error: 'synthetic' } } },
]) {
  test(`rotation response ${rotationResponse.status} ${releaseFirst ? 'after' : 'during'} a hold is dropped and the key is reread`, { timeout: 5_000 }, async t => {
    const rotation = gate();
    const reread = gate();
    const f = await fixture(t, [{ ...rotationResponse, before: () => rotation.opened }, { ...OK, before: () => reread.opened }]);
    t.after(reread.open);
    t.after(rotation.open);
    const pending = f.modelAccess.sync.rotate();
    await until(() => f.upstream.length === 1);
    f.hold();
    const before = f.snapshot();
    if (releaseFirst) f.release();
    rotation.open();
    await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
    assert.equal(f.keyWrites.length, 0);
    assert.equal(f.key(), OLD_KEY);
    assert.deepEqual(f.snapshot(), before);
    if (!releaseFirst) {
      assert.equal(f.upstream.length, 1, 'the recovery GET must wait for release');
      f.release();
    }
    reread.open();
    await f.nextOk;
    assert.deepEqual(f.upstream, [
      { method: 'POST', url: '/api/model-access/credentials/rotate' },
      { method: 'GET', url: '/api/model-access/credentials' },
    ]);
    assert.deepEqual(f.keyWrites, [{ held: null }]);
    assert.equal(f.key(), NEW_KEY);
    assert.equal(f.modelAccess.sync.getStatus().state, 'ok');
  });
}

for (const recovery of ['queued', 'inflight', 'manual']) {
  test(`interrupted rotation joins ${recovery} recovery without changing its failure mode`, { timeout: 5_000 }, async t => {
    const rotation = gate();
    const reread = gate();
    const f = await fixture(t, [{ ...OK, before: () => rotation.opened }, { ...OK, before: () => reread.opened }],
      { rejectNewKey: true });
    t.after(rotation.open);
    t.after(reread.open);
    const before = f.snapshot();
    const pending = f.modelAccess.sync.rotate();
    await until(() => f.upstream.length === 1);
    f.hold();
    f.modelAccess.reportRejectedKey(OLD_KEY);
    if (recovery === 'manual') await assert.rejects(f.modelAccess.retry(), { code: 'PRECONDITION_FAILED' });
    if (recovery === 'inflight') {
      f.release();
      await until(() => f.upstream.length === 2);
    }
    rotation.open();
    await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
    if (recovery !== 'inflight') f.release();
    reread.open();
    await until(() => f.keyWrites.length === 1);
    await turn();
    assert.deepEqual(f.upstream, [
      { method: 'POST', url: '/api/model-access/credentials/rotate' },
      { method: 'GET', url: '/api/model-access/credentials' },
    ]);
    assert.deepEqual(f.keyWrites, [{ held: null }]);
    assert.equal(f.key(), OLD_KEY);
    if (recovery === 'manual') {
      assert.deepEqual(f.published, ['syncing', 'failed']);
      assert.equal(f.modelAccess.sync.getStatus().state, 'failed');
    } else {
      assert.deepEqual(f.published, []);
      assert.equal(f.modelAccess.sync.getStatus().state, 'ok');
      assert.deepEqual(f.snapshot(), before);
    }
  });
}

test('an interrupted rotation can reread the key from a previously disabled state', { timeout: 5_000 }, async t => {
  const rotation = gate();
  const f = await fixture(t, [{ status: 503, body: { error: 'synthetic' } }, { ...OK, before: () => rotation.opened }, OK]);
  t.after(rotation.open);
  assert.equal((await f.modelAccess.retry()).state, 'disabled');
  const pending = f.modelAccess.sync.rotate();
  await until(() => f.upstream.length === 2);
  f.hold();
  rotation.open();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  f.release();
  await until(() => f.modelAccess.sync.getStatus().state === 'ok');
  assert.deepEqual(f.upstream.map(request => request.method), ['GET', 'POST', 'GET']);
  assert.deepEqual(f.published, ['syncing', 'disabled', 'ok']);
  assert.deepEqual(f.keyWrites, [{ held: null }]);
  assert.equal(f.key(), NEW_KEY);
});
