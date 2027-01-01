import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import nativeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOrcaWorkerSettings, type WorkerRolesStorage } from '../../../desktop/src/main/maker-ipc/workerRolesCore.js';
import { createWorkerRolesStage5 } from './worker-roles-stage5.js';

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'worker-roles-host-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ownerDir = path.join(root, 'A');
  const otherDir = path.join(root, 'B');
  await fs.mkdir(ownerDir);
  await fs.mkdir(otherDir);
  const file = path.join(ownerDir, 'orca-worker-creation.json');
  const other = path.join(otherDir, 'orca-worker-creation.json');
  await fs.writeFile(file, '"auto"\n');
  await fs.writeFile(other, '"bypassPermissions"\n');
  const state = { owner: 'A', generation: 1, hold: 0, held: false, leased: true, paired: true, connection: {} };
  const settings = createOrcaWorkerSettings(root, ownerDir);
  const published: unknown[] = [];
  const store = { workerRolesOwnerId: 'A', workerRoles: settings.workerRoles };
  const commands = createWorkerRolesStage5({
    profileDir: root, owner: () => ({ dataOwnerId: state.owner, ownerGeneration: state.generation }),
    originalCaller: (source: string) => source === 'unknown' || !state.paired ? null : {
      owner: { dataOwnerId: source === 'foreign' ? 'B' : 'A', ownerGeneration: 1 },
      kind: source === 'window' ? 'trusted-window' : 'paired-device', connection: state.connection,
      sharedTask: source === 'guest', assertCurrent() { if (!state.paired) throw new Error('Pairing revoked'); },
    },
    boundaryPending: () => false, holdGeneration: () => state.hold, held: () => state.held,
    captureLease: () => ({ profile: root, assertCurrent() { if (!state.leased) throw new Error('Lease revoked'); } }),
    getOrca: () => store, mirror: (...args) => published.push(args),
  });
  const get = commands['maker:worker-roles:get'], apply = commands['maker:worker-roles:apply'];
  return { root, ownerDir, file, other, state, settings, published, store, get, apply,
    remember: (role: string) => apply('phone', { kind: 'remember', role }) };
}

test('no-window paired phone persists its roles while other origins and accounts receive nothing', async t => {
  const f = await fixture(t);
  for (const caller of ['unknown', 'guest', 'foreign']) {
    await assert.rejects(f.get(caller));
    await assert.rejects(f.apply(caller, { kind: 'forget', role: 'developer' }));
  }
  await assert.rejects(f.apply('phone', { kind: 'remember', role: 'a', task: 42 }));
  assert.equal(await fs.readFile(f.file, 'utf8'), '"auto"\n');
  assert.equal(f.published.length, 0);
  assert.deepEqual(await f.remember('phone-role'), { ok: true });
  const bytes = await fs.readFile(f.file);
  assert.equal((await f.get('phone')).roles[0]?.role, 'phone-role');
  assert.deepEqual(await fs.readFile(f.file), bytes);
  assert.equal(JSON.parse(bytes.toString()).permissionMode, 'auto');
  assert.equal(await fs.readFile(f.other, 'utf8'), '"bypassPermissions"\n');
  assert.equal(f.published.length, 1);
});

test('revocation, hold, connection or owner replacement during staging prevents publication', async t => {
  for (const retire of ['lease', 'hold', 'owner', 'connection']) await t.test(retire, async t => {
    const f = await fixture(t);
    const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const original = nativeFs.writeFile;
    const hook = t.mock.method(nativeFs, 'writeFile', (fd: number, bytes: Buffer, cb: (err?: Error | null) => void) => {
      original(fd, bytes, err => { reached.resolve(); void resume.promise.then(() => cb(err)); });
    });
    const writing = f.remember('after');
    await reached.promise;
    if (retire === 'lease') f.state.leased = false;
    if (retire === 'hold') ++f.state.hold;
    if (retire === 'owner') f.state.owner = 'B';
    if (retire === 'connection') f.state.connection = {};
    resume.resolve();
    try { await assert.rejects(writing); } finally { hook.mock.restore(); }
    assert.equal(await fs.readFile(f.file, 'utf8'), '"auto"\n');
    assert.equal(await fs.readFile(f.other, 'utf8'), '"bypassPermissions"\n');
    assert.equal(f.published.length, 0);
  });
});

test('committed same-owner hold returns success while a changed owner suppresses receipt and mirror', async t => {
  for (const switchOwner of [false, true]) {
    const f = await fixture(t);
    const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const storage: WorkerRolesStorage = f.settings.workerRoles;
    f.store.workerRoles = { ...storage, async apply(...args) {
      const result = await storage.apply(...args);
      reached.resolve(); await resume.promise; return result;
    } };
    const writing = f.remember('committed');
    await reached.promise;
    ++f.state.hold;
    f.state.held = true;
    if (switchOwner) ++f.state.generation;
    resume.resolve();
    if (switchOwner) await assert.rejects(writing);
    else assert.deepEqual(await writing, { ok: true });
    assert.equal(f.published.length, switchOwner ? 0 : 1);
    assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8')).roles[0].role, 'committed');
  }
});

test('file links, replaced directories and outside paths cannot redirect an owner preference', async t => {
  const f = await fixture(t);
  await fs.unlink(f.file);
  await fs.symlink(f.other, f.file);
  await assert.rejects(f.get('phone'));
  await assert.rejects(f.remember('wrong'));
  await fs.unlink(f.file);
  await fs.link(f.other, f.file);
  await assert.rejects(f.remember('wrong'));
  await fs.unlink(f.file);
  await fs.rename(f.ownerDir, f.ownerDir + '-old');
  await fs.symlink(path.dirname(f.other), f.ownerDir, 'dir');
  assert.throws(() => createOrcaWorkerSettings(f.root, f.ownerDir));
  await assert.rejects(f.get('phone'));
  await assert.rejects(f.remember('wrong'));
  await fs.unlink(f.ownerDir);
  await fs.mkdir(f.ownerDir);
  await assert.rejects(f.remember('wrong'));
  assert.throws(() => createOrcaWorkerSettings(f.ownerDir, path.dirname(f.other)));
  assert.equal(await fs.readFile(f.other, 'utf8'), '"bypassPermissions"\n');
  assert.equal(f.published.length, 0);
});

test('interleaved permission and role edits survive reset, seed and reopening', async t => {
  const f = await fixture(t);
  const permissions = createOrcaWorkerSettings(f.root, f.ownerDir);
  await Promise.all(Array.from({ length: 10 }, (_, i) => Promise.all([
    f.remember('role-' + i), permissions.update(() => 'bypassPermissions', () => {}), f.get('phone'),
  ])));
  const names = (await f.get('window')).roles.map(r => r.role);
  for (let i = 0; i < 10; i++) assert.ok(names.includes('role-' + i));
  assert.equal(await permissions.read(), 'bypassPermissions');
  await permissions.reset(() => {});
  assert.equal(await permissions.read(), null);
  assert.equal(await permissions.createIfMissing('auto', () => {}), true);
  assert.equal(await permissions.createIfMissing('auto', () => {}), false);
  assert.deepEqual((await createOrcaWorkerSettings(f.root, f.ownerDir).workerRoles.read(() => {})).roles.map(r => r.role), names);
});

test('a profile under a linked home uses its physical root and rejects links or replacements inside it', async t => {
  const f = await fixture(t);
  const home = path.join(f.root, 'home');
  const profile = path.join(home, 'profile');
  const owner = path.join(profile, 'owner');
  const alias = path.join(f.root, 'linked-home');
  await fs.mkdir(owner, { recursive: true });
  await fs.symlink(home, alias, 'dir');
  const linkedProfile = path.join(alias, 'profile');
  const linkedOwner = path.join(linkedProfile, 'owner');
  const settings = createOrcaWorkerSettings(linkedProfile, linkedOwner);
  const check = () => {};
  assert.equal(await settings.createIfMissing('auto', check), true);
  await settings.workerRoles.apply({ kind: 'remember', role: 'phone' }, check);
  const file = path.join(owner, 'orca-worker-creation.json');
  const saved = await fs.readFile(file);
  const replacement = path.join(f.root, 'replacement-home');
  const successor = path.join(replacement, 'profile', 'owner');
  await fs.mkdir(successor, { recursive: true });
  await fs.unlink(alias);
  await fs.symlink(replacement, alias, 'dir');
  await settings.update(() => 'auto', check);
  assert.deepEqual(await fs.readdir(successor), []);
  await fs.unlink(alias);
  await fs.symlink(home, alias, 'dir');
  assert.equal(await settings.read(), 'auto');
  assert.equal((await settings.workerRoles.read(check)).roles[0]?.role, 'phone');
  await fs.rename(owner, owner + '-old');
  await fs.symlink(owner + '-old', owner, 'dir');
  assert.throws(() => createOrcaWorkerSettings(linkedProfile, linkedOwner));
  await assert.rejects(settings.read());
  await fs.unlink(owner);
  await fs.mkdir(owner);
  await assert.rejects(settings.workerRoles.apply({ kind: 'forget', role: 'phone' }, check));
  assert.deepEqual(await fs.readFile(path.join(owner + '-old', path.basename(file))), saved);
  assert.deepEqual(await fs.readdir(owner), []);
});

test('an authenticated A caller cannot read or change preferences on an Orca instance for B', async t => {
  const f = await fixture(t);
  f.store.workerRolesOwnerId = 'B';
  f.store.workerRoles = createOrcaWorkerSettings(f.root, path.dirname(f.other)).workerRoles;
  await assert.rejects(f.get('phone'), /Worker roles unavailable/);
  await assert.rejects(f.remember('wrong-owner'), /Worker roles unavailable/);
  assert.equal(await fs.readFile(f.other, 'utf8'), '"bypassPermissions"\n');
  assert.equal(await fs.readFile(f.file, 'utf8'), '"auto"\n');
  assert.equal(f.published.length, 0);
});

test('Worker default permission keeps one source across role choices, permission edits, reset and seed', async t => {
  const f = await fixture(t);
  const permissions = createOrcaWorkerSettings(f.root, f.ownerDir);
  const stored = async () => JSON.parse(await fs.readFile(f.file, 'utf8'));
  const agree = async (mode: string | null, permission: string) => {
    assert.equal(await permissions.read(), mode);
    assert.equal((await f.get('phone')).defaults?.permission, permission);
    const saved = await stored();
    assert.equal(saved.permissionMode, mode);
    assert.equal(saved.defaults.permission, permission);
  };
  await f.remember('first');
  await agree('auto', 'auto');
  await permissions.update(() => 'bypassPermissions', () => {});
  await agree('bypassPermissions', 'bypassPermissions');
  await f.apply('phone', { kind: 'remember', role: 'reviewer', permission: 'auto', choice: { agent: 'pi' } });
  await agree('auto', 'auto');
  await f.apply('phone', { kind: 'remember', role: 'tester', permission: 'bypassPermissions' });
  await agree('auto', 'auto');
  assert.equal((await f.get('phone')).roles[0]?.permission, 'bypassPermissions');
  await permissions.reset(() => {});
  await agree(null, 'bypassPermissions');
  assert.equal(await permissions.createIfMissing('auto', () => {}), true);
  await agree('auto', 'auto');
});

test('a permission file swapped in only while it is opened is never trusted', async t => {
  const f = await fixture(t);
  const permissions = createOrcaWorkerSettings(f.root, f.ownerDir);
  const side = path.join(f.root, 'original.json'), forged = path.join(f.root, 'forged.json');
  await fs.writeFile(forged, '"bypassPermissions"\n');
  const original = nativeFs.promises.open;
  const hook = t.mock.method(nativeFs.promises, 'open', async (...args: Parameters<typeof original>) => {
    if (args[0] !== f.file) return original(...args);
    nativeFs.renameSync(f.file, side);
    nativeFs.renameSync(forged, f.file);
    try { return await original(...args); } finally {
      nativeFs.renameSync(f.file, forged);
      nativeFs.renameSync(side, f.file);
    }
  });
  try { await assert.rejects(permissions.read(), /Unsafe Worker preference path/); } finally { hook.mock.restore(); }
  assert.equal(await permissions.read(), 'auto');
});
