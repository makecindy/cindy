import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { cleanExpiredSessionImageTransfers, withSessionImageTransfer, type SessionImageTransfer } from '../../../desktop/src/main/cindy-media/sessionImageTransferCore.js';
import { captureSessionImageOwner, forwardSessionImage } from '../../../desktop/src/main/cindy-media/sessionImageClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { mediaPlanAssembly as family } from '../assembly/media-plan.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { holdError } from '../agent/profile-hold.js';

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-media-plan-')));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  await fs.mkdir(profile);
  await fs.mkdir(project);
  const file = path.join(project, 'plan.md');
  await fs.writeFile(file, 'initial');
  configureUserDataDir(profile);
  const db = new Database(':memory:');
  db.exec('CREATE TABLE media_blobs (hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER)');
  const owner = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(async () => { clearCurrentDbClient(); db.close(); await fs.rm(root, { recursive: true, force: true }); });
  const request = { kind: 'plan_review', requestId: 'open-plan', planFilePath: file };
  const recovered: string[][] = [];
  const state = { pending: true, reviewIsCurrent: () => true, held: false, remoteHostId: '', beforeSessionRead: async () => {}, checkControl: () => {} };
  const assertWritable = () => { if (state.held) throw holdError('Held'); };
  const context = testAssemblyContext({ profileDir: profile, assertWritable,
    localDbAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, assertWritable, profileHoldGeneration: () => 0 },
    mediaPlan: {
    pending: (id: string) => id === 'task' && state.pending && state.reviewIsCurrent() ? [{ request }] : [],
    readSession: async (id: string) => {
      await state.beforeSessionRead();
      return id === 'task' ? { workingDir: project, remoteHostId: state.remoteHostId } : null;
    },
    control: async () => { state.checkControl(); return {}; },
    recover: async (sessionId: string, imageId: string, check: () => void) => { check(); recovered.push([sessionId, imageId]); },
  } });
  const route = createHostIpcRoute({ entries: HOST_IPC_FAMILIES[family.family], instanceId: 'fixture',
    bindings: family.bind(context), readOwnerStamp: () => owner, assertWritable, captureReplyScope: family.replyScope });
  async function call(channel: string, args: unknown[], trustedNativeClient = true) {
    const entry = HOST_IPC_FAMILIES[family.family].find(e => e.channel === channel)!;
    return route.handle({ channel, body: { args, owner }, caller: 'local-api:fixture', trustedNativeClient,
      headers: { [HOST_INSTANCE_HEADER]: 'fixture', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) } });
  }
  const edit = (overrides = {}) => call('maker:write-plan-file', [{ sessionId: 'task', requestId: request.requestId,
    planFilePath: request.planFilePath, content: 'edited', ...overrides }]);
  return { call, edit, recovered, state, profile, project, root, file, db, client, request, owner };
}

test('image retry selects the requested image once and refuses stale or held calls', async t => {
  const { call, state, recovered } = await fixture(t);
  const image = 'b'.repeat(64);
  const retry = (value: string) => call('maker:images:retry', ['task', value]);
  assert.equal((await retry('bad')).status, 400);
  assert.equal((await call('maker:images:retry', ['task', image], false)).status, 403);
  assert.equal((await retry(image)).status, 200);
  state.checkControl = () => { state.held = true; };
  assert.equal((await retry(image)).status, 409);
  assert.deepEqual(recovered, [['task', image]]);
});

test('plan autosave publishes only the current local review inside its project', async t => {
  const { edit, file, request, state, root } = await fixture(t);
  assert.equal((await edit({ requestId: 'expired' })).body.result.success, false);
  assert.equal((await fs.readFile(file, 'utf8')), 'initial');
  state.remoteHostId = 'ssh';
  assert.equal((await edit()).body.result.success, false);
  state.remoteHostId = '';
  assert.deepEqual((await edit()).body.result, { success: true });
  assert.equal(await fs.readFile(file, 'utf8'), 'edited');
  const outside = path.join(root, 'notes.md');
  request.planFilePath = outside;
  assert.equal((await edit()).body.result.success, false);
  await assert.rejects(fs.stat(outside), { code: 'ENOENT' });
  const linked = path.join(path.dirname(file), 'linked.md');
  await fs.link(file, linked);
  request.planFilePath = linked;
  assert.equal((await edit({ content: 'through link' })).body.result.success, false);
  assert.equal(await fs.readFile(file, 'utf8'), 'edited');
  await fs.unlink(linked);
  request.planFilePath = file;
  state.pending = false;
  assert.equal((await edit({ content: 'late' })).body.result.success, false);
  assert.equal(await fs.readFile(file, 'utf8'), 'edited');
});

test('client image handover ingests exact bytes into the active ledger and checks managed images against that ledger', async t => {
  const { call, db, profile, root } = await fixture(t);
  const bytes = Buffer.alloc(1024 * 1024 + 1, 37);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const name = 'photo.jpeg';
  const local = path.join(root, name);
  await fs.writeFile(local, bytes);
  const wire: unknown[] = [];
  const forward = (url: string) => forwardSessionImage([{ sessionId: 'task', url }], {
    profileDir: profile, now: () => 0, resolveLegacy: () => assert.fail(), check() {},
    fetchRemoteImage: async () => assert.fail(), fetchRemoteMediaImage: async () => ({ buffer: bytes, mimeType: 'image/jpeg' }),
    invoke: async input => {
      wire.push(input);
      const reply = await call('media:cache-for-session', [input]);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      return reply.body.result;
    },
  });
  const cached = await forward('xdt-file://local/?path=' + encodeURIComponent(local)) as { url: string };
  assert.deepEqual(cached, { url: 'cindy-media://blobs/' + hash + '.jpg', name, ext: '.jpeg', mimeType: 'image/jpeg', size: bytes.length });
  const spaceDir = path.join(root, 'Application Support');
  await fs.mkdir(spaceDir, { recursive: true });
  await fs.writeFile(path.join(spaceDir, name), bytes);
  const encodedLocal = path.join(root, 'Application%20Support', name);
  assert.deepEqual(
    await forward('xdt-file://local/?path=' + encodeURIComponent(encodedLocal)),
    { url: 'cindy-media://blobs/' + hash + '.jpg', name, ext: '.jpeg', mimeType: 'image/jpeg', size: bytes.length },
  );
  assert.ok(JSON.stringify(wire[0]).length < 512);
  assert.deepEqual(db.prepare('SELECT hash, bytes, is_cache FROM media_blobs').all(), [{ hash, bytes: bytes.length, is_cache: 0 }]);
  assert.deepEqual(await forward('cindy-remote-media://fixture/image'), { ...cached, name: 'image-0.png', ext: '.jpg' });
  assert.deepEqual(await forward(cached.url), { ...cached, name: hash + '.jpg', ext: '.jpg' });
  db.exec('DELETE FROM media_blobs');
  assert.equal((await call('media:cache-for-session', [{ sessionId: 'task', url: cached.url }])).status, 404);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM media_blobs').get(), { n: 0 });
});

test('plan save rechecks the live review and account when the session lookup finishes', async t => {
  const { edit, file, state, owner } = await fixture(t);
  for (const change of ['review', 'owner']) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    state.beforeSessionRead = () => { entered.resolve(); return release.promise; };
    const saving = edit();
    try {
      await entered.promise;
      if (change === 'review') state.pending = false;
      else owner.ownerGeneration++;
    } finally { release.resolve(); }
    const result = await saving;
    if (change === 'review') assert.deepEqual(result.body.result.success, false);
    else assert.equal(result.status, 409);
    assert.equal(await fs.readFile(file, 'utf8'), 'initial');
    state.pending = true;
  }
});

test('a plan review follows the physical parent and reports a missing parent as not found', async t => {
  const { project, root, request, file, edit, state } = await fixture(t);
  const alias = path.join(root, 'project-alias');
  await fs.symlink(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
  request.planFilePath = path.join(alias, path.basename(file));
  assert.deepEqual((await edit()).body.result, { success: true });
  assert.equal(await fs.readFile(file, 'utf8'), 'edited');
  const other = path.join(root, 'other');
  await fs.mkdir(other);
  const subdir = path.join(project, 'linked-directory');
  await fs.symlink(other, subdir, process.platform === 'win32' ? 'junction' : 'dir');
  request.planFilePath = path.join(subdir, 'draft.md');
  assert.deepEqual((await edit()).body.result.success, false);
  assert.deepEqual(await fs.readdir(other), []);
  request.planFilePath = path.join(project, 'missing', 'plan.md');
  const absent = await edit();
  assert.equal(absent.status, 404);
  request.planFilePath = file;
  let checks = 0;
  state.reviewIsCurrent = () => ++checks < 3;
  assert.equal((await edit({ content: 'withdrawn' })).body.result.success, false);
  assert.equal(await fs.readFile(file, 'utf8'), 'edited');
});

test('all three routes reject a mismatched database owner before using any task or image', async t => {
  const { client, edit, call, db, file, recovered, state } = await fixture(t);
  setCurrentDbClient(client, 'another-fixture-owner');
  state.pending = false;
  for (const reply of [
    await edit(), await call('maker:images:retry', ['task', 'f'.repeat(64)]),
    await call('media:cache-for-session', [{ url: 'cindy-media://blobs/' + 'f'.repeat(64) + '.png', sessionId: 'task' }]),
  ]) {
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, 'OWNER_CHANGED');
  }
  assert.equal(await fs.readFile(file, 'utf8'), 'initial');
  assert.deepEqual(recovered, []);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM media_blobs').get(), { n: 0 });
});

test('the shared profile holds exact image bytes only until success or error, and expires abandoned copies', async t => {
  const { profile, call, db } = await fixture(t);
  const directory = path.join(profile, 'media-handover');
  const bytes = Buffer.from('fixture image');
  async function send(corrupt: boolean) {
    return forwardSessionImage([{ sessionId: 'task', url: 'cindy-remote-media://fixture/image' }], {
      profileDir: profile, now: () => 0, resolveLegacy: () => assert.fail(), check() {},
      fetchRemoteImage: async () => assert.fail(), fetchRemoteMediaImage: async () => ({ buffer: bytes, mimeType: 'image/png' }),
      async invoke(raw) {
        const transfer = raw as SessionImageTransfer;
        const file = path.join(directory, transfer.transferId);
        assert.deepEqual(await fs.readFile(file), bytes);
        if (corrupt) await fs.writeFile(file, 'changed');
        const reply = await call('media:cache-for-session', [transfer]);
        if (reply.status !== 200) throw Object.assign(new Error('Host refused image'), { code: reply.body.error.code });
        return reply.body.result;
      },
    });
  }
  await cleanExpiredSessionImageTransfers(profile);
  await assert.rejects(send(true), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await fs.readdir(directory), []);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM media_blobs').get(), { n: 0 });
  const cached = await send(false) as { url: string };
  assert.deepEqual(await fs.readdir(directory), []);
  const hash = createHash('sha256').update(bytes).digest('hex');
  await fs.writeFile(path.join(profile, 'cindy-media', 'blobs', hash.slice(0, 2), hash + '.png'), Buffer.alloc(bytes.length));
  const changed = await call('media:cache-for-session', [{ sessionId: 'task', url: cached.url }]);
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, 'PRECONDITION_FAILED');
  const stale = randomUUID(), fresh = randomUUID();
  for (const item of [stale, fresh, 'keep']) await fs.writeFile(path.join(directory, item), 'fixture');
  for (const item of [stale, 'keep']) await fs.utimes(path.join(directory, item), 1, 1);
  await cleanExpiredSessionImageTransfers(profile);
  assert.deepEqual((await fs.readdir(directory)).sort(), [fresh, 'keep'].sort());
});

test('Desktop captures the owner before fetching and refuses to hand over after an account switch', async t => {
  const { profile } = await fixture(t);
  let stamp = { dataOwnerId: 'owner-before', ownerGeneration: 1 };
  let invoked = 0;
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const sending = forwardSessionImage([{ sessionId: 'task', url: 'cindy-remote-media://fixture/image' }], {
    profileDir: profile, now: () => 0, resolveLegacy: () => assert.fail(),
    check: captureSessionImageOwner(() => stamp, new AbortController().signal),
    fetchRemoteImage: async () => assert.fail(),
    fetchRemoteMediaImage: async () => { entered.resolve(); await resume.promise; return { buffer: Buffer.from('image'), mimeType: 'image/png' }; },
    invoke: async () => { invoked++; },
  });
  await entered.promise;
  stamp = { dataOwnerId: 'owner-after', ownerGeneration: 2 };
  resume.resolve();
  await assert.rejects(sending, { code: 'OWNER_CHANGED' });
  assert.equal(invoked, 0);
  await assert.rejects(fs.stat(path.join(profile, 'media-handover')), { code: 'ENOENT' });
});

test('startup cleanup preserves entries when directory or file identity changes', { skip: !process.getuid }, async t => {
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'transfer-identity-')));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const directory = path.join(profile, 'media-handover');
  await fs.mkdir(directory, { mode: 0o700 });
  const file = path.join(directory, randomUUID());
  await fs.writeFile(file, 'keep');
  await fs.utimes(file, 1, 1);
  const lstat = fs.lstat;
  for (const [target, field] of [[directory, 'ino'], [file, 'ino'], [file, 'dev'], [file, 'size'], [file, 'mtimeNs']] as const) {
    let observed = 0;
    const probe = t.mock.method(fs, 'lstat', async (name: string, options?: { bigint?: boolean }) => {
      if (!options?.bigint) return lstat(name, options);
      const stat = await lstat(name, { bigint: true });
      if (name === target && ++observed === 2) {
        return Object.assign(stat, { [field]: stat[field] + 1n });
      }
      return stat;
    });
    try {
      await cleanExpiredSessionImageTransfers(profile);
      assert.equal(await fs.readFile(file, 'utf8'), 'keep', field);
      assert.equal(observed, 2);
    } finally { probe.mock.restore(); }
  }
  await fs.chmod(directory, 0o750);
  await cleanExpiredSessionImageTransfers(profile);
  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
});

test('handover completion retains a replacement at its former filename', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'handover-complete-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const image = { buffer: Buffer.from('first'), mimeType: 'image/png', name: 'image.png', ext: '.png' };
  const file = await withSessionImageTransfer(profile, image, 'task', async transfer => {
    const file = path.join(profile, 'media-handover', transfer.transferId);
    await fs.rename(file, file + '.original');
    await fs.writeFile(file, 'replacement', { flag: 'wx' });
    return file;
  });
  assert.equal(await fs.readFile(file, 'utf8'), 'replacement');
  assert.deepEqual(await fs.readFile(file + '.original'), image.buffer);
});

test('successive startups collect abandoned UUID files older than one day', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'handover-age-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const directory = path.join(profile, 'media-handover');
  await fs.mkdir(directory, { mode: 0o700 });
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const fresh = randomUUID();
  const keep = randomUUID() + '.part';
  for (const [name, hours] of [[fresh, 23], [keep, 25]] as const) {
    const file = path.join(directory, name);
    await fs.writeFile(file, 'keep');
    await fs.utimes(file, hoursAgo(hours), hoursAgo(hours));
  }
  for (let startup = 0; startup < 2; startup++) {
    for (let copy = 0; copy < 2; copy++) {
      const file = path.join(directory, randomUUID());
      await fs.writeFile(file, 'abandoned');
      await fs.utimes(file, hoursAgo(25), hoursAgo(25));
    }
    await cleanExpiredSessionImageTransfers(profile);
    assert.deepEqual((await fs.readdir(directory)).sort(), [fresh, keep].sort());
  }
});

test('startup leaves a linked handover directory and a linked entry untouched', async t => {
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'handover-links-')));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const directory = path.join(profile, 'media-handover');
  const saved = path.join(profile, 'original');
  await fs.mkdir(directory, { mode: 0o700 });
  const id = randomUUID();
  const target = path.join(saved, id);
  await fs.writeFile(path.join(directory, id), 'original');
  await fs.utimes(path.join(directory, id), 1, 1);
  await fs.rename(directory, saved);
  const entry = path.join(directory, id);
  const fileLink = path.join(profile, 'fixture-link');
  try {
    await fs.symlink(target, fileLink, 'file');
    await fs.symlink(saved, directory, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return t.skip('Creating the Windows test symlink requires symlink privileges');
  }
  const realpath = t.mock.method(fs, 'realpath');
  await cleanExpiredSessionImageTransfers(profile);
  assert.ok(!realpath.mock.calls.some(call => call.arguments[0] === directory));
  assert.equal((await fs.lstat(directory)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(target, 'utf8'), 'original');
  await fs.unlink(directory);
  await fs.mkdir(directory, { mode: 0o700 });
  await fs.rename(fileLink, entry);
  await cleanExpiredSessionImageTransfers(profile);
  assert.ok(!realpath.mock.calls.some(call => call.arguments[0] === entry));
  assert.equal((await fs.lstat(entry)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(target, 'utf8'), 'original');
});
