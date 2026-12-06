import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createOutboundTransport } from '../../../desktop/src/main/maker-host/outbound-fetch.ts';
import { createSkillhubPublication } from '../skills/skillhub-publication.ts';
import { SkillPublishServiceCore } from '../../../desktop/src/main/skillhub/publishService.ts';
import { holdError } from '../agent/profile-hold.ts';
import * as registryService from '../../../desktop/src/main/skillhub/registry/registryService.ts';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { outboundFetch } = createOutboundTransport(async () => null, { warn() {}, debug() {} });

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('4D-4 P1-1 token/hold boundary rejects before first write and rechecks each dispatch', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/start') {
      res.writeHead(302, { location: '/write' }).end();
      return;
    }
    res.writeHead(200).end('ok');
  });
  const base = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  let held = true;
  const guard = () => {
    if (held) throw new Error('PROFILE_HELD');
    held = true;
  };
  await assert.rejects(outboundFetch(`${base}/start`, { method: 'DELETE', redirect: 'follow' }, guard));
  assert.deepEqual(requests, [], 'the hold microtask must win before the first write');
});

test('4D-4 P1-4(b) a 403 visibility result settles across a rebuilt binding', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4d4-reject-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const context = { owner, callerDocument: 'window-a', signal: new AbortController().signal };
  const service = {
    beginWrite: () => () => {},
    assertCurrent: () => {},
    checkPublicationSource: () => {},
  };
  const ports = {
    owner: () => ({ id: owner.dataOwnerId, authorId: 'member-a' }),
    memberId: () => 'member-a', ownerType: () => 'personal',
    canPublish: () => true, policy: () => ({ canWrite: true, allowedVisibilities: ['PUBLIC', 'PRIVATE', 'DEPARTMENT_SCOPED'] }),
    upload: async () => new Response(null, { status: 200 }), onProgress() {},
  };
  const fetch = () => async () => { throw new ServerApiError('PERMISSION_DENIED', 403, 'rejected'); };
  const first = createSkillhubPublication(service, ports, fetch);
  await assert.rejects(first.visibility(context, { name: 'fixture', visibility: 'private' }));
  const ownerKey = createHash('sha256').update('owner-a').digest('hex').slice(0, 20);
  const publicationRoot = path.join(root, 'owners', ownerKey, 'skillhub-publications');
  assert.equal(fs.readdirSync(publicationRoot).length, 1, 'the rejected journal remains until recovery');
  const second = createSkillhubPublication(service, ports, fetch);
  await second.recover(context);
  assert.deepEqual(fs.readdirSync(publicationRoot), []);
});

test('4D-4 P1-3 conditional registry update preserves a successor under the lock', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4d4-registry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  const installPath = path.join(root, 'project', 'skill');
  fs.mkdirSync(installPath, { recursive: true });
  const old = { authorId: 'fixture-author', version: '1.0.0', folderHash: 'a'.repeat(64), installedAt: 1, updatedAt: 1, origin: 'published' };
  await registryService.addInstall('fixture', installPath, old);
  await registryService.updateInstall('fixture', installPath, { authorId: 'b-author', version: '2.0.0', folderHash: 'b'.repeat(64), updatedAt: 2 });
  assert.equal(await registryService.updateInstall('fixture', installPath, { authorId: 'fixture-author', version: '1.1.0' }, { expected: old }), false);
  assert.equal((await registryService.readManifest('fixture', { readOnly: true })).installs[installPath].version, '2.0.0');
});

function publicationFixture(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const context = { owner, signal: new AbortController().signal };
  const ownerKey = createHash('sha256').update('owner-a').digest('hex').slice(0, 20);
  const publicationRoot = path.join(root, 'owners', ownerKey, 'skillhub-publications');
  const service = {
    beginWrite: () => () => {},
    assertCurrent: () => {},
    checkPublicationSource: () => {},
  };
  const ports = {
    owner: () => ({ id: 'owner-a', authorId: 'member-a' }),
    canPublish: () => true,
    policy: () => ({ canWrite: true, allowedVisibilities: ['PUBLIC'] }),
    upload: async () => new Response(null, { status: 200 }),
    onProgress() {},
  };
  const receipt = overrides => ({
    name: 'fixture', version: '1.1.0', folderHash: 'a'.repeat(64), authorId: 'member-a',
    source: path.join(root, 'project', 'skill'), identity: 'identity-a', project: null,
    previousMd: 'b'.repeat(64), editedVersion: false, ...overrides,
  });
  const stage = (name, value) => {
    const dir = path.join(publicationRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'publication.json'), JSON.stringify(value));
    return dir;
  };
  return { root, context, publicationRoot, service, ports, receipt, stage };
}

test('4D-4 P1-2 an undispatched receipt is settled only after the binding is rebuilt', async t => {
  const f = publicationFixture(t, 'cindy-4d4-undispatched-');
  const offline = () => async () => { throw new ServerApiError('OFFLINE', 503, 'offline'); };
  const retired = f.stage('publish-unsent', f.receipt({ dispatched: false }));
  const dispatched = f.stage('publish-sent', f.receipt({ dispatched: true }));
  const legacy = f.stage('publish-legacy', f.receipt({}));
  const rebuilt = createSkillhubPublication(f.service, f.ports, offline);
  await rebuilt.recover(f.context);
  assert.equal(fs.existsSync(retired), false, 'a receipt that never dispatched is settled');
  assert.equal(fs.existsSync(dispatched), true, 'a dispatched receipt is not settled by a read');
  assert.equal(fs.existsSync(legacy), true, 'a legacy receipt without the field is not settled by a read');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dispatched, 'publication.json'), 'utf8')).dispatched, true);
});

test('4D-4 P1-5 a GET keeps the hold check at dispatch', async t => {
  const f = publicationFixture(t, 'cindy-4d4-get-hold-');
  const skill = path.join(f.root, 'project', 'skill');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: fixture\ndescription: fixture\n---\nhello');
  let held = false;
  const check = () => { if (held) throw holdError('Fixture profile hold'); };
  const service = {
    ...f.service,
    beginWrite: () => check,
    authorizePublish: async () => ({ check, absolutePath: skill, identity: 'identity-a', project: null, name: 'fixture' }),
  };
  const gate = Promise.withResolvers();
  const fetcher = () => async (route, options) => {
    if (route === '/probe') { await gate.promise; options.beforeDispatch?.(); return {}; }
    if (route.endsWith('/publish/init')) return { nextVersion: '1.1.0', ossKey: 'key', uploadUrl: 'https://example.invalid/oss' };
    if (route.endsWith('/publish/commit')) return {};
    if (route.includes('/scan?')) return { status: 'pending' };
    throw new ServerApiError('OFFLINE', 503, 'offline');
  };
  const original = SkillPublishServiceCore.prototype.publish;
  let probeError;
  SkillPublishServiceCore.prototype.publish = async function (params, onProgress, execution) {
    const probe = execution.fetch('/probe', { method: 'GET' });
    await new Promise(resolve => setImmediate(resolve));
    held = true;
    gate.resolve();
    try { await probe; } catch (error) { probeError = error; }
    held = false;
    return original.call(this, params, onProgress, execution);
  };
  try {
    const publication = createSkillhubPublication(service, { ...f.ports, pollIntervalMs: 60_000 }, fetcher);
    const result = await publication.publish(f.context, {
      name: 'fixture', absolutePath: skill, isFirstPublish: true, version: '1.1.0', visibility: 'PUBLIC',
    });
    assert.equal(probeError?.code, 'PRECONDITION_FAILED', 'the GET must run the hold check before dispatch');
    assert.equal(result.success, true);
    publication.stop(f.context);
  } finally { SkillPublishServiceCore.prototype.publish = original; }
});

test('4D-4 P1-1 an active publication stage survives a concurrent recovery', async t => {
  const f = publicationFixture(t, 'cindy-4d4-active-stage-');
  const skill = path.join(f.root, 'project', 'skill');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), "---\nname: fixture\ndescription: fixture\n---\nhello");
  const service = {
    ...f.service,
    authorizePublish: async () => ({ check: () => {}, absolutePath: skill, identity: 'identity-a', project: null, name: 'fixture' }),
  };
  const initSeen = Promise.withResolvers();
  const releaseInit = Promise.withResolvers();
  const fetcher = () => async (route) => {
    if (route.endsWith('/publish/init')) {
      initSeen.resolve();
      await releaseInit.promise;
      return { nextVersion: '1.1.0', ossKey: 'key', uploadUrl: 'https://example.invalid/oss' };
    }
    if (route.endsWith('/publish/commit')) return {};
    if (route.includes('/scan?')) return { status: 'pending' };
    throw new ServerApiError('OFFLINE', 503, 'offline');
  };
  const publication = createSkillhubPublication(service, { ...f.ports, pollIntervalMs: 600_000 }, fetcher);
  const publishing = publication.publish(f.context, {
    name: 'fixture', absolutePath: skill, isFirstPublish: true, version: '1.1.0', visibility: 'PUBLIC',
  });
  await initSeen.promise;
  const active = fs.readdirSync(f.publicationRoot);
  assert.equal(active.length, 1, 'the in-flight stage exists before its receipt');
  await publication.recover(f.context);
  assert.deepEqual(fs.readdirSync(f.publicationRoot), active, 'recovery must skip the active stage');
  releaseInit.resolve();
  const result = await publishing;
  assert.equal(result.success, true);
  publication.stop(f.context);
});

test('4D-4 P1-6 a read-only GET does not mark the receipt as dispatched', async t => {
  const f = publicationFixture(t, 'cindy-4d4-get-mark-');
  const skill = path.join(f.root, 'project', 'skill');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), "---\nname: fixture\ndescription: fixture\n---\nhello");
  const service = {
    ...f.service,
    authorizePublish: async () => ({ check: () => {}, absolutePath: skill, identity: 'identity-a', project: null, name: 'fixture' }),
  };
  let observed;
  const fetcher = () => async (route, options) => {
    if (route === '/receipt-probe') {
      options.beforeDispatch?.();
      const [stage] = fs.readdirSync(f.publicationRoot);
      observed = JSON.parse(fs.readFileSync(path.join(f.publicationRoot, stage, 'publication.json'), 'utf8')).dispatched;
      return {};
    }
    if (route.endsWith('/publish/init')) return { nextVersion: '1.1.0', ossKey: 'key', uploadUrl: 'https://example.invalid/oss' };
    if (route.endsWith('/publish/commit')) return {};
    if (route.includes('/scan?')) return { status: 'pending' };
    throw new ServerApiError('OFFLINE', 503, 'offline');
  };
  const original = SkillPublishServiceCore.prototype.publish;
  SkillPublishServiceCore.prototype.publish = function (params, onProgress, execution) {
    const beforeCommit = execution.beforeCommit;
    execution.beforeCommit = (receipt) => {
      beforeCommit?.(receipt);
      void execution.fetch('/receipt-probe', { method: 'GET' }).catch(() => {});
    };
    return original.call(this, params, onProgress, execution);
  };
  try {
    const publication = createSkillhubPublication(service, { ...f.ports, pollIntervalMs: 600_000 }, fetcher);
    const result = await publication.publish(f.context, {
      name: 'fixture', absolutePath: skill, isFirstPublish: true, version: '1.1.0', visibility: 'PUBLIC',
    });
    assert.equal(result.success, true);
    assert.equal(observed, false, 'a read-only GET dispatched after beforeCommit keeps dispatched=false');
    publication.stop(f.context);
  } finally { SkillPublishServiceCore.prototype.publish = original; }
});
