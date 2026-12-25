import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { SKILLHUB_IPC } from '@cindy/maker-shared/host-channel-contract';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { IM_BINDING_LIST } from '../../../desktop/src/shared/imClientControl.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { getSnapshotPath, writeSnapshot } from '../../../desktop/src/main/skillhub/snapshot.ts';
import { manifestPath } from '../../../desktop/src/main/skillhub/registry/manifestIO.ts';
import * as registry from '../../../desktop/src/main/skillhub/registry/registryService.ts';
import { createEventHub } from '../events.mjs';
import { createHostServer } from '../server.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createSkillhubMarketFetcher } from '../skills/skillhub-ipc-service.ts';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.ts';
import { holdError } from '../agent/profile-hold.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { skillhubIpcBindings } from './skillhub.ts';
import { createHostReplyScopes } from '../assembly/manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

const name = 'fixture';
const authorId = 'fixture-author';
const deleteChannel = 'skillhub:delete-published';
const visibilityChannel = 'skillhub:set-published-visibility';
type Channel = typeof deleteChannel | typeof visibilityChannel;
type Visibility = 'private' | 'shared' | 'public';
type CommandResult = { success?: boolean; errorCode?: string; result?: unknown; code?: string };
const capture = (result: Promise<unknown>) => result.catch((error: { code: string }) => error) as Promise<CommandResult>;

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

function pausePoint(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  return {
    entered: entered.promise, release: release.resolve,
    async stop() { entered.resolve(); await release.promise; },
  };
}

async function fixture(context: TestContext, options: { pendingVisibility?: Visibility; deletedDetail?: '404' | 'tombstone' } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-management-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  const absolutePath = path.join(project, '.claude', 'skills', name);
  const mdPath = path.join(absolutePath, 'SKILL.md');
  fs.mkdirSync(absolutePath, { recursive: true });
  fs.mkdirSync(profile);
  fs.writeFileSync(mdPath, '---\nname: fixture\ndescription: command fixture\n---\nhello');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  commitVolatileAppSession('cloud', 'fixture-owner', true);
  const owner = getActiveDataOwnerPushStamp();
  const work = ownerScopedPath(profile, owner.dataOwnerId!, 'skillhub-publications');
  let windowOwner = owner;
  let held = false;
  let holdGeneration = 0;
  let beforeToken: (() => void) | undefined;
  let pauseReply: (() => Promise<void>) | undefined;
  let pauseManagementRead: (() => Promise<void>) | undefined;
  let pauseDeleteAck: (() => Promise<void>) | undefined;
  let pauseVisibilityAck: (() => Promise<void>) | undefined;
  let alterReply: 'drop' | 'attachment' | undefined;
  let hubFailure: 'drop' | 'empty' | number | undefined;
  let delete404: string | undefined;
  let management404: string | undefined;
  let visibilityReply: object | undefined;
  let visibility: Visibility = 'private';
  let deleted = false;
  let canPublish = true;
  let allowedVisibilities: Array<'PUBLIC' | 'PRIVATE' | 'DEPARTMENT_SCOPED'> = ['PUBLIC', 'PRIVATE', 'DEPARTMENT_SCOPED'];
  const requests: Array<{ method: string; body?: object }> = [];
  const postPaths: string[] = [];
  const replies: Array<{ status: number; body: { error?: { code: string } } }> = [];
  const assertWritable = () => { if (held) throw holdError('Fixture profile hold'); };
  const hold = (value: boolean) => { held = value; holdGeneration++; };

  const hubUrl = await listen(t, createServer(async (req, res) => {
    const reply = (value: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'GET') {
      requests.push({ method: req.method });
      const pause = pauseManagementRead;
      pauseManagementRead = undefined;
      if (pause) await pause();
      if (deleted && options.deletedDetail === 'tombstone') return reply({ deleted: true });
      if (management404 || deleted) return reply({ error: { code: management404 ?? 'SKILL_NOT_FOUND' } }, 404);
      return reply({ slug: name, version: '1.0.0', visibility: options.pendingVisibility ?? visibility,
        owner: { slug: authorId, name: 'Fixture' }, isMine: true });
    }
    const failure = hubFailure;
    hubFailure = undefined;
    if (req.method === 'DELETE') {
      requests.push({ method: req.method });
      if (delete404) return reply({ error: { code: delete404 } }, 404);
      if (failure === 'drop') return res.destroy();
      if (typeof failure === 'number') return reply({}, failure);
      deleted = true;
      const pause = pauseDeleteAck;
      pauseDeleteAck = undefined;
      if (pause) await pause();
      if (failure === 'empty') return res.writeHead(200).end();
      return reply({ deleted: true });
    }
    assert.equal(req.method, 'POST');
    if (req.url?.endsWith('/publish/init')) {
      requests.push({ method: req.method });
      return reply({}, 500);
    }
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(parts).toString());
    postPaths.push(req.url!);
    requests.push({ method: 'POST', body });
    if (failure === 'drop') return res.destroy();
    if (failure === 'empty') return res.writeHead(200).end();
    if (typeof failure === 'number') return reply({}, failure);
    if (visibilityReply) return reply(visibilityReply);
    visibility = body.visibility;
    const pause = pauseVisibilityAck;
    pauseVisibilityAck = undefined;
    if (pause) await pause();
    return reply({ slug: name, visibility });
  }));

  const bindings = skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [
      { kind: 'skill', engine: 'claude-code', scope: 'project', name, absolutePath, mdPath, workingDir: project },
    ] }) }),
    getProjectRoots: async () => [project], getProjectRootsSync: () => [project],
    getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
    assertWritable, profileHoldGeneration: () => holdGeneration,
    onUsageRefreshed() {}, onLocalStateChanged() {},
    publication: {
      owner: () => ({ id: owner.dataOwnerId, authorId }),
      canPublish: () => canPublish,
      policy: () => ({ canWrite: true, ownerType: 'organization', allowedVisibilities, readOnlyReason: null }),
      upload: async () => { throw new Error('Unexpected upload'); },
      onProgress() {},
    },
    fetch: createSkillhubMarketFetcher(createHostServerApi({
      token: () => { if (beforeToken) queueMicrotask(beforeToken); return 'synthetic'; },
      locale: () => 'en',
      refresh: async () => { throw new Error('Unexpected credential refresh'); },
      invalidate: async () => { throw new Error('Unexpected credential invalidation'); },
    }), () => hubUrl),
  } });
  const instanceId = 'fixture-host';
  const token = 'fixture-loopback-token';
  const route = createSkillhubHostIpcRoute({
    instanceId, readOwnerStamp: getActiveDataOwnerPushStamp,
    captureReplyScope: createHostReplyScopes(testAssemblyContext({ canPublishSkillhub: () => canPublish })),
    entries: SKILLHUB_IPC, bindings, assertWritable,
  });
  const baseUrl = await listen(t, createHostServer({
    instanceId, token, isOwnerReady: () => true, probe: () => ({ runtime: { state: 'ready' } }),
    ipcRoute: { ...route, async handle(args: Parameters<typeof route.handle>[0]) {
      const result = await route.handle(args);
      const pause = pauseReply;
      pauseReply = undefined;
      if (pause) await pause();
      return result;
    } },
    events: createEventHub(), getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  }));
  const proxy = createHostIpcProxy({
    instanceId, token, baseUrl,
    readOwner: () => ({ ...windowOwner, canEnterApp: true }),
    applyAuthState: state => { windowOwner = state as typeof owner; },
    async fetch(input, init) {
      const response = await fetch(input, init);
      if (decodeURIComponent(String(input)).includes('/api/ipc/skillhub:')) {
        replies.push({ status: response.status, body: await response.clone().json() });
        const alteration = alterReply;
        alterReply = undefined;
        if (alteration === 'drop') throw new TypeError('Fixture lost Host reply');
        if (alteration === 'attachment') {
          return Response.json({ ok: false, error: { code: 'host_instance_changed' } }, { status: 409 });
        }
      }
      return response;
    },
  });
  const document = { id: 'fixture-document', signal: new AbortController().signal };
  const invoke = (channel: string, input: object) => proxy.invoke(findHostIpcEntry(channel)!, [input], document);
  const operate = (channel: Channel) => channel === deleteChannel ? invoke(channel, { name }) : invoke(channel, { name, visibility: 'shared' });
  return {
    owner, work, mdPath, absolutePath, profile, requests, postPaths, replies, hold, operate,
    invoke, deleted: () => deleted,
    refresh: () => invoke('skillhub:scan', { projects: [{ projectRoot: project, hash: 'fixture' }] }),
    setVisibility: (next: Visibility, options = {}) => invoke(visibilityChannel, { name, visibility: next, ...options }),
    switchOwner: () => commitVolatileAppSession('cloud', 'new-fixture-owner', true),
    onToken: (callback: () => void) => { beforeToken = callback; },
    reply404: (code: string) => { delete404 = code; },
    replyManagement404: (code: string) => { management404 = code; },
    replyVisibility: (body: object) => { visibilityReply = body; },
    loseHostReply: (kind: typeof alterReply) => { alterReply = kind; },
    failHub: (kind: typeof hubFailure) => { hubFailure = kind; },
    denyPublish: () => { canPublish = false; },
    denyShared: () => { allowedVisibilities = ['PUBLIC', 'PRIVATE']; },
    pauseReply() {
      const pause = pausePoint(t);
      pauseReply = pause.stop;
      return pause;
    },
    pauseManagementRead() {
      const pause = pausePoint(t);
      pauseManagementRead = pause.stop;
      return pause;
    },
    pauseDeleteAck() {
      const pause = pausePoint(t);
      pauseDeleteAck = pause.stop;
      return pause;
    },
    pauseVisibilityAck() {
      const pause = pausePoint(t);
      pauseVisibilityAck = pause.stop;
      return pause;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const row = { authorId, version: '1.0.0', folderHash: 'a'.repeat(64), installedAt: 1, updatedAt: 1, origin: 'published' as const };

function oldVisibilityReceipt(f: Fixture, { ownerId = authorId, suffix = 'legacy' } = {}) {
  const dir = path.join(f.work, 'publish-' + suffix);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'publication.json');
  fs.writeFileSync(file, JSON.stringify({ kind: 'visibility', name, authorId: ownerId,
    visibility: 'shared', previousScope: 'market', dispatched: true }));
  return file;
}

test('delete removes only the remote publication and creates no journal', async t => {
  const f = await fixture(t);
  await registry.addInstall(name, f.absolutePath, row);
  await writeSnapshot(f.absolutePath, name, f.owner.dataOwnerId!);
  const snapshot = path.join(getSnapshotPath(name, f.owner.dataOwnerId!), 'SKILL.md');
  const bytes = fs.readFileSync(f.mdPath);
  assert.deepEqual(await f.operate(deleteChannel), { success: true, result: { deleted: true } });
  assert.equal(f.deleted(), true);
  assert.deepEqual(f.requests, [{ method: 'DELETE' }]);
  assert.deepEqual(fs.readFileSync(f.mdPath), bytes);
  assert.deepEqual(fs.readFileSync(snapshot), bytes);
  assert.equal((await registry.getInstall(name, f.absolutePath))?.version, row.version);
  assert.equal(fs.existsSync(f.work), false);
});

for (const deletedDetail of ['404', 'tombstone'] as const) test('legacy delete recovery after a hold: ' + deletedDetail, async t => {
  const f = await fixture(t, { deletedDetail });
  const file = oldVisibilityReceipt(f);
  const other = oldVisibilityReceipt(f, { ownerId: 'other-author', suffix: 'other' });
  const before = fs.readFileSync(file);
  const otherBefore = fs.readFileSync(other);
  const ack = f.pauseDeleteAck();
  const deletion = capture(f.operate(deleteChannel));
  await ack.entered;
  f.hold(true);
  ack.release();
  assert.deepEqual(await deletion, { success: true, result: { deleted: true } });
  assert.deepEqual(fs.readFileSync(file), before);
  await f.refresh();
  assert.deepEqual(f.requests, [{ method: 'DELETE' }]);

  const watcher = fs.watch(f.work);
  try {
    f.hold(false);
    await f.refresh();
    const signal = AbortSignal.timeout(5000);
    while (fs.existsSync(file)) await once(watcher, 'change', { signal });
  } finally { watcher.close(); }
  assert.deepEqual(fs.readFileSync(other), otherBefore);
  assert.deepEqual(f.requests.slice(0, 2), [{ method: 'DELETE' }, { method: 'GET' }]);
  assert.equal(f.requests.filter(request => request.method !== 'GET').length, 1);
});

test('legacy delete recovery keeps the receipt on an unrelated management 404', async t => {
  const f = await fixture(t);
  const file = oldVisibilityReceipt(f);
  const before = fs.readFileSync(file);
  f.replyManagement404('HUB_404');
  await f.refresh();
  assert.deepEqual(f.requests, [{ method: 'GET' }]);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('legacy delete recovery persists a terminal receipt if local removal fails', async t => {
  const f = await fixture(t);
  const file = oldVisibilityReceipt(f);
  const dir = path.dirname(file);
  const remove = fs.rmSync;
  let failOnce = true;
  t.mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
    if (target === dir && failOnce) {
      failOnce = false;
      throw Object.assign(new Error('Fixture removal failed'), { code: 'EACCES' });
    }
    remove(target, options);
  });
  assert.equal((await capture(f.operate(deleteChannel))).code, 'REMOTE_RESULT_UNKNOWN');
  assert.equal(f.deleted(), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).terminal, 'deleted');
  await f.refresh();
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(f.requests, [{ method: 'DELETE' }]);
});

for (const channel of [deleteChannel, visibilityChannel] as const) test(channel + ' skips a malformed receipt without mutating it', async t => {
  const f = await fixture(t);
  const valid = oldVisibilityReceipt(f);
  const file = oldVisibilityReceipt(f, { suffix: 'damaged' });
  const damaged = channel === deleteChannel ? '{' : '{}';
  fs.writeFileSync(file, damaged);
  assert.equal((await capture(f.operate(channel))).success, true);
  assert.equal(fs.readFileSync(file, 'utf8'), damaged);
  assert.equal(fs.existsSync(valid), false);
  assert.equal(f.requests.length, 1);
});

for (const code of ['HUB_404', 'OTHER_NOT_FOUND', 'SKILL_NOT_FOUND']) {
  for (const legacy of [false, true]) test('DELETE 404 ' + code + ', legacy=' + legacy, async t => {
    const f = await fixture(t);
    const file = legacy ? oldVisibilityReceipt(f) : undefined;
    const bytes = file && fs.readFileSync(file);
    f.reply404(code);
    const result = await capture(f.operate(deleteChannel));
    if (code === 'SKILL_NOT_FOUND') {
      assert.deepEqual(result, { success: true, result: { deleted: true } });
      if (file) assert.equal(fs.existsSync(file), false);
    } else {
      assert.equal(result.success, false);
      assert.equal(result.errorCode, code);
      if (file) assert.deepEqual(fs.readFileSync(file), bytes);
    }
    assert.deepEqual(f.requests, [{ method: 'DELETE' }]);
    assert.deepEqual(fs.existsSync(f.work) ? fs.readdirSync(f.work) : [], file && code !== 'SKILL_NOT_FOUND' ? ['publish-legacy'] : []);
  });
}

for (const response of [{}, { visibility: 'shared' }, { slug: 'other-skill', visibility: 'private' },
  { visibility: 'private', requestedVisibility: 'public', reviewStatus: 'pending' }]) {
  test('visibility only accepts an acknowledgement of the requested target: ' + JSON.stringify(response), async t => {
    const f = await fixture(t);
    await registry.addInstall(name, f.absolutePath, { ...row, catalogScope: 'team' });
    f.replyVisibility(response);
    const result = await capture(f.setVisibility('private', { previousCatalogScope: 'team' }));
    assert.equal(result.code, 'REMOTE_RESULT_UNKNOWN');
    assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, 'team');
    assert.equal(fs.existsSync(f.work), false);
    assert.deepEqual(f.requests, [{ method: 'POST', body: { visibility: 'private' } }]);
  });
}

test('an acknowledged visibility change reports a local registry failure and keeps a legacy receipt', async t => {
  const f = await fixture(t);
  await registry.addInstall(name, f.absolutePath, { ...row, catalogScope: 'market' });
  const file = oldVisibilityReceipt(f);
  const before = fs.readFileSync(file);
  fs.writeFileSync(manifestPath(name), '{');

  assert.equal((await capture(f.setVisibility('shared', { previousCatalogScope: 'market' }))).code, 'REMOTE_RESULT_UNKNOWN');
  assert.deepEqual(f.requests, [{ method: 'POST', body: { visibility: 'shared' } }]);
  assert.deepEqual(fs.readFileSync(file), before);
});

for (const channel of [deleteChannel, visibilityChannel] as const) test(channel + ' preserves a pending ordinary publication', async t => {
  const f = await fixture(t);
  const previousInstall = { ...row, catalogScope: 'market' as const };
  await registry.addInstall(name, f.absolutePath, previousInstall);
  const dir = path.join(f.work, 'publish-ordinary');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'publication.json');
  const snapshot = path.join(dir, 'snapshot', 'SKILL.md');
  fs.mkdirSync(path.dirname(snapshot));
  fs.writeFileSync(snapshot, 'staged publication');
  fs.writeFileSync(file, JSON.stringify({ name, authorId, version: '2.0.0', folderHash: 'b'.repeat(64),
    source: f.absolutePath, identity: 'fixture', project: null, previousMd: 'c'.repeat(64),
    editedVersion: false, previousInstall, dispatched: true }));
  const before = fs.readFileSync(file);

  assert.equal((await capture(f.operate(channel))).code, 'REMOTE_RESULT_UNKNOWN');
  assert.deepEqual(f.requests, [{ method: 'GET' }]);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.readFileSync(snapshot, 'utf8'), 'staged publication');
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, 'market');
});

test('an acknowledged different-tier save supersedes the previous Host visibility receipt', async t => {
  const f = await fixture(t);
  await registry.addInstall(name, f.absolutePath, { ...row, catalogScope: 'market' });
  const file = oldVisibilityReceipt(f);
  const other = oldVisibilityReceipt(f, { ownerId: 'other-author', suffix: 'other' });
  const before = fs.readFileSync(file);
  f.failHub('drop');
  assert.equal((await capture(f.setVisibility('private', { previousCatalogScope: 'team' }))).code, 'REMOTE_RESULT_UNKNOWN');
  assert.deepEqual(fs.readFileSync(file), before);

  assert.equal((await capture(f.setVisibility('private', { previousCatalogScope: 'team' }))).success, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(other), true);
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, undefined);
  assert.deepEqual(f.requests, [
    { method: 'POST', body: { visibility: 'private' } },
    { method: 'POST', body: { visibility: 'private' } },
  ]);
});

test('a hold after Hub applies visibility delivers its acknowledgement but preserves local state and the parent receipt', async t => {
  const f = await fixture(t);
  await registry.addInstall(name, f.absolutePath, { ...row, catalogScope: 'market' });
  const file = oldVisibilityReceipt(f);
  const before = fs.readFileSync(file);
  const ack = f.pauseVisibilityAck();
  const result = capture(f.setVisibility('shared', { previousCatalogScope: 'market' }));
  await ack.entered;
  f.hold(true);
  ack.release();
  assert.deepEqual(await result, { success: true, result: { slug: name, visibility: 'shared' } });
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, 'market');
  assert.deepEqual(f.requests, [{ method: 'POST', body: { visibility: 'shared' } }]);

  const watcher = fs.watch(f.work);
  try {
    f.hold(false);
    await f.refresh();
    const signal = AbortSignal.timeout(5000);
    while (fs.existsSync(file)) await once(watcher, 'change', { signal });
  } finally { watcher.close(); }
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, 'team');
  assert.deepEqual(f.requests, [{ method: 'POST', body: { visibility: 'shared' } }, { method: 'GET' }]);
});

test('publish cannot overtake a legacy visibility receipt whose management read is still in flight', async t => {
  const f = await fixture(t, { pendingVisibility: 'shared' });
  await registry.addInstall(name, f.absolutePath, { ...row, catalogScope: 'market' });
  await f.refresh();
  const file = oldVisibilityReceipt(f);
  const pause = f.pauseManagementRead();
  const publication = capture(f.invoke('skillhub:publish', { name, absolutePath: f.absolutePath, isFirstPublish: false }));
  await Promise.race([pause.entered, publication.then(result => {
    assert.fail('Publish finished before checking the legacy receipt: ' + JSON.stringify(result));
  })]);
  assert.equal((await publication).code, 'REMOTE_RESULT_UNKNOWN');
  assert.deepEqual(f.requests, [{ method: 'GET' }]);
  assert.equal(fs.existsSync(file), true);
  pause.release();
});

test('matching public review settles the local catalog after exactly one POST', async t => {
  const f = await fixture(t);
  await registry.addInstall(name, f.absolutePath, { ...row, catalogScope: 'team' });
  f.replyVisibility({ slug: name, visibility: 'shared', requestedVisibility: 'public', reviewStatus: 'pending' });
  const result = await capture(f.setVisibility('public', { previousCatalogScope: 'team' }));
  assert.equal(result.success, true);
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, undefined);
  assert.deepEqual(f.requests, [{ method: 'POST', body: { visibility: 'public' } }]);
});

test('legacy department slugs cannot be saved as unrestricted team visibility', async t => {
  const f = await fixture(t);
  await registry.addInstall(name, f.absolutePath, row);
  const result = await capture(f.setVisibility('shared', { teamSlug: 'team-one', visibleSlugs: ['dept-one'] }));
  assert.equal(result.errorCode, 'INVALID_PARAMS');
  assert.deepEqual(f.requests, []);
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, undefined);
});

test('a same-tier visibility action carries the full explicit audience and updates the local catalog', async t => {
  const f = await fixture(t);
  await registry.addInstall(name, f.absolutePath, row);
  assert.equal((await capture(f.setVisibility('shared'))).success, true);
  const expectedUpdatedAt = '2026-12-01T00:00:00.000Z';
  const update = (audience: object) => capture(f.invoke('skillhub:set-published-visibility:v2', {
    name, visibility: 'shared', teamSlug: 'team-one', audience, expectedUpdatedAt,
  }));
  const shared = { visibility: 'shared', teamSlug: 'team-one', expectedUpdatedAt };
  assert.equal((await update({ type: 'matchAny', departmentIds: ['dept-one'] })).success, true);
  assert.equal(f.postPaths[1], '/api/skills-hub/v2/skills/' + name + '/set-visibility');
  assert.deepEqual(f.requests[1], { method: 'POST', body: {
    ...shared, audienceMode: 'departments', visibilityDepartmentIds: ['dept-one'],
  } });
  const audience = { type: 'matchAny', membershipIds: ['member-one'], emails: ['future@example.com'] };
  assert.equal((await update(audience)).success, true);
  assert.equal(f.postPaths[2], '/api/skills-hub/v3/skills/' + name + '/set-visibility');
  assert.deepEqual(f.requests[2], { method: 'POST', body: { ...shared, visibilityAudience: audience } });
  assert.equal(f.requests.length, 3);
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, 'team');
  assert.equal(fs.existsSync(f.work), false);
});

for (const channel of [deleteChannel, visibilityChannel] as const) {
  test(channel + ' does not replay missing replies or attachment changes', async t => {
    const f = await fixture(t);
    f.loseHostReply('drop');
    assert.equal((await capture(f.operate(channel))).code, 'RESULT_UNKNOWN');
    assert.equal(f.requests.length, 1);
    f.loseHostReply('attachment');
    assert.equal((await capture(f.operate(channel))).code, 'CONNECTION_FAILED');
    assert.equal(f.requests.length, 2, 'only the second explicit user command was sent');
    assert.equal(fs.existsSync(f.work), false);
  });

  test(channel + ' dispatches once on unknown Hub outcome and creates no journal', async t => {
    const f = await fixture(t);
    for (const failure of ['drop', 'empty', 408, 502] as const) {
      f.failHub(failure);
      assert.equal((await capture(f.operate(channel))).code, 'REMOTE_RESULT_UNKNOWN');
    }
    assert.equal(f.requests.length, 4);
    await f.refresh();
    assert.equal(f.requests.length, 4, 'a refresh only reads local skills');
    assert.equal(fs.existsSync(f.work), false);
  });

  test(channel + ' rechecks admission at dispatch after credentials are read', async t => {
    const f = await fixture(t);
    f.onToken(() => { f.hold(true); f.hold(false); });
    assert.equal((await capture(f.operate(channel))).code, 'PRECONDITION_FAILED');
    assert.deepEqual(f.requests, []);
    assert.equal(fs.readdirSync(f.profile).length, 0);
  });

  test(channel + ' delivers a committed reply when only the hold changes before HTTP delivery', async t => {
    const f = await fixture(t);
    const pause = f.pauseReply();
    const command = capture(f.operate(channel));
    await pause.entered;
    f.hold(true);
    pause.release();
    assert.equal((await command).success, true);
    assert.equal(f.replies.at(-1)?.status, 200);
    assert.equal(f.requests.length, 1);
  });

  test(channel + ' returns 409 when its owner changes just before HTTP delivery', async t => {
    const f = await fixture(t);
    const pause = f.pauseReply();
    const command = capture(f.operate(channel));
    await pause.entered;
    f.switchOwner();
    pause.release();
    assert.equal((await command).code, 'OWNER_CHANGED');
    assert.equal(f.replies.at(-1)?.status, 409);
    assert.equal(f.replies.at(-1)?.body.error?.code, 'owner_scope_changed');
    assert.equal(f.requests.length, 1);
  });
}

test('a committed visibility reply is withheld if the publishing authorization is revoked', async t => {
  const f = await fixture(t);
  const pause = f.pauseReply();
  const command = capture(f.operate(visibilityChannel));
  await pause.entered;
  f.denyPublish();
  pause.release();
  assert.equal((await command).code, 'OWNER_CHANGED');
  assert.equal(f.replies.at(-1)?.status, 409);
  assert.equal(f.requests.length, 1);
});

test('IM read and SkillHub write replies keep their own scope checks', async t => {
  const f = await fixture(t);
  let publishAllowed = true;
  let imOwnerGeneration = f.owner.ownerGeneration;
  const captureScope = createHostReplyScopes(testAssemblyContext({
    canPublishSkillhub: () => publishAllowed,
    imBindings: {
      readOwner: () => ({ ...f.owner, ownerGeneration: imOwnerGeneration }),
      readDb: () => null,
      readDisplayName: () => null,
    },
  }));
  const im = captureScope(IM_BINDING_LIST);
  const skillhub = captureScope(visibilityChannel);
  assert.ok(im && skillhub);
  publishAllowed = false;
  assert.equal(im(), true);
  assert.equal(skillhub(), false);
  publishAllowed = true;
  imOwnerGeneration++;
  assert.equal(im(), false);
  assert.equal(skillhub(), true);
  f.switchOwner();
  assert.equal(skillhub(), false);
});

for (const channel of [deleteChannel, visibilityChannel] as const) test(channel + ' explicitly settles a matching parent Host receipt', async t => {
  const f = await fixture(t);
  await registry.addInstall(name, f.absolutePath, { ...row, catalogScope: 'market' });
  const file = oldVisibilityReceipt(f);
  const other = oldVisibilityReceipt(f, { ownerId: 'other-author', suffix: 'other' });
  const before = fs.readFileSync(file);
  const otherBefore = fs.readFileSync(other);
  const operate = () => channel === deleteChannel
    ? f.operate(channel) : f.setVisibility('shared', { previousCatalogScope: 'team' });
  f.failHub('drop');
  assert.equal((await capture(operate())).code, 'REMOTE_RESULT_UNKNOWN');
  assert.deepEqual(fs.readFileSync(file), before, 'an unknown explicit attempt preserves the old receipt');
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, 'market');
  assert.equal((await capture(operate())).success, true);
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope,
    channel === deleteChannel ? 'market' : 'team');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(other), otherBefore, 'another author’s receipt stays on disk');
  assert.equal(f.requests.length, 2);
});

test('the first writable scan reconciles a settled parent Host receipt with one management GET', async t => {
  const f = await fixture(t, { pendingVisibility: 'shared' });
  await registry.addInstall(name, f.absolutePath, { ...row, catalogScope: 'market' });
  const file = oldVisibilityReceipt(f);
  const before = fs.readFileSync(file);
  f.hold(true);
  await f.refresh();
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(f.requests, []);
  f.hold(false);

  const watcher = fs.watch(f.work);
  try {
    await f.refresh();
    const signal = AbortSignal.timeout(5000);
    while (fs.existsSync(file)) {
      await once(watcher, 'change', { signal }).catch(() => {
        assert.fail('writable scan kept the receipt after ' + f.requests.length + ' management requests');
      });
    }
  } finally { watcher.close(); }

  assert.deepEqual(f.requests, [{ method: 'GET' }]);
  assert.equal((await registry.getInstall(name, f.absolutePath))?.catalogScope, 'team');
});

test('hold, write policy, visibility policy and malformed input refuse before dispatch', async t => {
  const f = await fixture(t);
  f.hold(true);
  assert.equal((await capture(f.operate(deleteChannel))).code, 'PRECONDITION_FAILED');
  assert.equal((await capture(f.operate(visibilityChannel))).code, 'PRECONDITION_FAILED');
  f.hold(false);
  f.denyShared();
  assert.equal((await capture(f.operate(visibilityChannel))).errorCode, 'INVALID_VISIBILITY');
  f.denyPublish();
  assert.equal((await capture(f.operate(deleteChannel))).code, 'PERMISSION_DENIED');
  assert.equal(f.replies.at(-1)?.status, 403);
  assert.equal(f.replies.at(-1)?.body.error?.code, 'PERMISSION_DENIED');
  assert.equal((await capture(f.invoke(deleteChannel, { name: '../outside' }))).code, 'INVALID_PARAMS');
  assert.deepEqual(f.requests, []);
  assert.equal(fs.readdirSync(f.profile).length, 0);
});
