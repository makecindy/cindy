import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { LibraryBindingStore } from '../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { createLibraryDrainEndpoint } from '../../../../desktop/src/main/cindy-brain/libraryDrain.js';
import { LibraryOperationStore } from '../../../../desktop/src/main/localDb/libraryOperationStore.js';
import { LibrarySqlService } from '../../../../desktop/src/main/cindy-brain/librarySqlService.js';
import { LibraryVault } from '../../../../desktop/src/main/cindy-brain/libraryVault.js';
import { attachLegacy, inspectLibrary, libraryPaths, physicalId, resumeLibraryJournal } from './libraryRecovery.js';

const from = 'hello', to = '_ns__acme__hello';
const io = fs.promises;
async function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'library-recovery-')));
  const profile = join(dir, 'profile');
  const paths = libraryPaths(profile, 'owner');
  const custom = join(dir, 'custom');
  let held = false;
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable() { if (held) throw Error('held'); },
    async verifyRetirement() {}, async fenceDatabases() {},
  }, true);
  const check = occupancy.admission!.assertCurrent;
  const store = new LibraryBindingStore({
    getFile: () => paths.bindingFile, getManagedRoots: () => [profile], getDefaultRoot: paths.defaultRoot,
  });
  const root = paths.defaultRoot(from);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'file.txt'), 'original');
  const attach = () => attachLegacy(paths, store, 'local:owner:1', {
    fromId: from, toId: to, oldLocation: 'default', provenance: 'unknown', root, usedBytes: 8, fileCount: 1,
  }, check, physicalId(root)!, null, [null, null]);
  async function bind() { assert.equal((await store.setBinding(from, custom)).ok, true); }
  t.after(() => {
    occupancy.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, paths, store, check, custom, bind, attach, hold: () => { held = true; } };
}

for (const phase of ['mkdir', 'open', 'sync', 'successor', 'publish']) {
  test('preserves the original binding and cleans only the captured temporary on ' + phase, async t => {
    const f = await fixture(t);
    await f.bind();
    const file = f.paths.bindingFile;
    const before = fs.readFileSync(file);
    let checked = false, stopped = false, written = 0, temp = '';
    const stop = () => { stopped = true; f.hold(); };
    const mkdir = io.mkdir, open = io.open;
    t.mock.method(io, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
      const made = await mkdir(...args);
      if (phase === 'mkdir' && checked && args[0] === f.paths.base) stop();
      return made;
    });
    t.mock.method(io, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const name = String(args[0]);
      if (!name.startsWith(file + '.') || !name.endsWith('.tmp')) return handle;
      temp = name;
      if (phase === 'open') stop();
      const write = handle.writeFile.bind(handle);
      t.mock.method(handle, 'writeFile', async (...parts: Parameters<typeof write>) => {
        if (stopped) written += Buffer.byteLength(parts[0] as string);
        await write(...parts);
        if (phase === 'sync') stop();
      });
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'close', async () => {
        await close();
        if (phase === 'successor') {
          fs.renameSync(temp, temp + '.saved');
          fs.writeFileSync(temp, 'successor');
        }
        if (phase === 'publish') stop();
      });
      return handle;
    });
    await assert.rejects(f.store.withWriteGuard(f.check, () =>
      f.store.removeBinding(from, () => { checked = true; })));
    assert.equal(checked, true);
    assert.equal(stopped, phase !== 'successor');
    assert.equal(written, 0);
    assert.deepEqual(fs.readFileSync(file), before);
    if (phase === 'successor') assert.equal(fs.readFileSync(temp, 'utf8'), 'successor');
    else assert.deepEqual(fs.readdirSync(f.paths.base).filter(n => n.endsWith('.tmp')), []);
    if (phase === 'mkdir') assert.equal(temp, '');
  });
}

for (const file of ['journal', 'meta']) for (const phase of ['mkdir', 'open', 'publish']) {
  test('reattach refuses ' + file + ' publication after ' + phase, async t => {
    const f = await fixture(t);
    const dir = file === 'journal' ? f.paths.base : join(f.paths.defaultRoot(to), '.cindy-library');
    const dest = file === 'journal' ? f.paths.reattachFile : join(dir, 'meta.json');
    const mkdir = io.mkdir, open = io.open;
    let opens = 0, writes = 0, stopped = false;
    const stop = () => { f.hold(); stopped = true; };
    t.mock.method(io, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
      const result = await mkdir(...args);
      if (phase === 'mkdir' && args[0] === dir) stop();
      return result;
    });
    t.mock.method(io, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (String(args[0]).startsWith(dest + '.') && String(args[0]).endsWith('.tmp')) {
        opens++;
        if (phase === 'open') stop();
        const write = handle.writeFile.bind(handle);
        t.mock.method(handle, 'writeFile', async (...parts: Parameters<typeof write>) => {
          if (stopped) writes++;
          await write(...parts);
          if (phase === 'publish') stop();
        });
      }
      return handle;
    });
    await assert.rejects(f.attach(), /held/);
    assert.equal(stopped, true);
    assert.equal(opens, phase === 'mkdir' ? 0 : 1);
    assert.equal(writes, 0);
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), []);
    assert.equal(fs.existsSync(f.paths.reattachFile), file === 'meta');
  });
}

test('a cold read leaves a real interrupted SQLite library in place until authorized recovery', async t => {
  const f = await fixture(t);
  await f.bind();
  const oldRoot = join(f.custom, from), newRoot = join(f.custom, to);
  fs.mkdirSync(join(oldRoot, '.cindy-library'), { recursive: true });
  fs.writeFileSync(join(oldRoot, '.cindy-library/meta.json'), JSON.stringify({ version: 1, ghostId: from, createdAt: 1 }));
  const db = new DatabaseSync(join(oldRoot, 'records.sqlite'));
  try { db.exec('CREATE TABLE sample (id INTEGER); INSERT INTO sample VALUES (1)'); } finally { db.close(); }
  const rename = io.rename;
  const interrupt = t.mock.method(io, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[0] === oldRoot) throw Error('interrupted');
    await rename(...args);
  });
  await assert.rejects(f.store.relocateBinding(from, to), /interrupted/);
  interrupt.mock.restore();
  const bytes = fs.readFileSync(f.paths.bindingFile);
  const view = await inspectLibrary(f.paths, f.store);
  assert.deepEqual(view.ids, [from, to]);
  assert.deepEqual(fs.readFileSync(f.paths.bindingFile), bytes);
  assert.equal(fs.existsSync(newRoot), false);
  const reader = new DatabaseSync(join(oldRoot, 'records.sqlite'), { readOnly: true });
  try { assert.equal(reader.prepare('SELECT id FROM sample').get()?.id, 1); } finally { reader.close(); }
  await assert.rejects(f.store.withWriteGuard(f.check, () => f.store.removeBinding(from)), /recovery required/);
  const writer = { contentRoot: f.dir, ownerId: 'owner', generation: 1 };
  using operations = new LibraryOperationStore(join(f.dir, 'ops.sqlite'), 'owner', () => ({ owner: 'owner', generation: 1 }));
  const endpoint = () => createLibraryDrainEndpoint({
    getDefaultRoot: f.paths.defaultRoot, captureOwnerScope: () => 'local:owner:1', getGhost: () => null,
    bindingStore: f.store, createVault: deps => new LibraryVault(deps), createSqlService: deps => new LibrarySqlService(deps),
    workerScriptPath: () => assert.fail(), betterSqliteModulePath: () => assert.fail(),
  }, generation => generation === writer.generation);
  const deps = { writer, currentWriter: () => writer, captureOwnerScope: () => 'local:owner:1',
    records: () => [from, to].map(instanceKey => ({ instanceKey, contentRelId: instanceKey === to ? "_ns/acme/hello" : from })),
    host: endpoint(), desktop: endpoint(), operations };
  const resume = (check = f.check) => resumeLibraryJournal(f.paths, f.store, deps, check, new AbortController().signal);
  await assert.rejects(resume(() => { throw Error('revoked'); }), /revoked/);
  assert.deepEqual(fs.readFileSync(f.paths.bindingFile), bytes);
  const native = [oldRoot, f.custom].every(p => {
    const stat = fs.statSync(p, { bigint: true });
    return Number.isSafeInteger(Number(stat.dev)) && Number.isSafeInteger(Number(stat.ino)) && stat.ino > 0n && stat.dev >= 0n;
  });
  if (native) {
    assert.ok(await resume());
    assert.equal(fs.existsSync(join(newRoot, 'records.sqlite')), true);
    assert.equal(await resume(), null);
  } else {
    await assert.rejects(resume(), /evidence/);
    assert.deepEqual(fs.readFileSync(f.paths.bindingFile), bytes);
    assert.equal(fs.existsSync(newRoot), false);
  }
});

test('a guarded operation cannot lend or retain its grant across the store queue', async t => {
  const f = await fixture(t);
  await f.bind();
  const first = f.store.withWriteGuard(f.check, () => f.store.removeBinding(from));
  f.hold();
  const next = f.store.readSnapshot();
  await assert.rejects(first, /held/);
  assert.ok((await next).bindings[from]);
  await f.store.removeBinding(from);
  assert.equal((await f.store.readSnapshot()).bindings[from], undefined);
});

function atTemporaryOpen(t: TestContext, file: string, change: (temp: string) => void) {
  const open = io.open;
  let hits = 0;
  t.mock.method(io, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const name = String(args[0]);
    if (name.startsWith(file + '.') && name.endsWith('.tmp')) {
      hits++;
      change(name);
    }
    return handle;
  });
  return () => assert.equal(hits, 1);
}

for (const kind of ['directory', 'file', 'late']) test('preserves foreign legacy metadata: ' + kind, async t => {
  const f = await fixture(t);
  const dir = join(f.paths.defaultRoot(to), '.cindy-library'), file = join(dir, 'meta.json');
  const foreign = JSON.stringify({ version: 1, ghostId: 'other', createdAt: 12 });
  const inject = () => fs.writeFileSync(file, foreign, { flag: 'wx' });
  const mkdir = io.mkdir;
  if (kind === 'late') atTemporaryOpen(t, file, inject);
  else t.mock.method(io, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
    const result = await mkdir(...args);
    if (args[0] === dir) {
      if (kind === 'directory') { fs.renameSync(dir, dir + '-old'); fs.mkdirSync(dir); }
      inject();
    }
    return result;
  });
  const refused = await f.attach().then(() => false, () => true);
  assert.equal(fs.readFileSync(file, 'utf8'), foreign);
  assert.equal(refused, true);
  assert.ok(fs.existsSync(f.paths.reattachFile));
});

for (const kind of ['replace', 'in-place', 'identical', 'new']) test('keeps concurrent binding table: ' + kind, async t => {
  const f = await fixture(t);
  await f.bind();
  const file = f.paths.bindingFile, raw = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(raw);
  data.bindings.hello.generation++;
  data.bindings.other = { ...data.bindings.hello };
  const bytes = kind === 'identical' ? raw : JSON.stringify(data);
  if (kind === 'new') fs.unlinkSync(file);
  const verify = atTemporaryOpen(t, file, () => {
    if (kind === 'in-place') fs.writeFileSync(file, bytes);
    else { fs.writeFileSync(file + '.next', bytes); fs.renameSync(file + '.next', file); }
  });
  const refused = await f.store.withWriteGuard(f.check, async () => {
    if (kind === 'new') await f.store.setBinding(from, f.custom);
    else await f.store.removeBinding(from);
  }).then(() => false, () => true);
  verify();
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.equal(refused, true);
  assert.deepEqual(fs.readdirSync(f.paths.base).filter(n => n.endsWith('.tmp')), []);
});

for (const phase of ['journal', 'meta', 'identical']) test('keeps replacement reattach journal: ' + phase, async t => {
  const f = await fixture(t);
  const file = f.paths.reattachFile;
  let bytes = JSON.stringify({ version: 2, fromId: 'other', toId: to, oldLocation: 'default',
    newLibrary: null, newStaging: null, trashName: 'foreign' });
  const verify = atTemporaryOpen(t, phase === 'journal' ? file : join(f.paths.defaultRoot(to), '.cindy-library/meta.json'), () => {
    if (phase === 'identical') bytes = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file + '.next', bytes);
    fs.renameSync(file + '.next', file);
  });
  const refused = await f.attach().then(() => false, () => true);
  verify();
  assert.equal(fs.existsSync(file) && fs.readFileSync(file, 'utf8'), bytes);
  assert.equal(refused, true);
  if (phase === 'journal') assert.ok(fs.existsSync(f.paths.defaultRoot(from)));
});

test('removes only the original temporary in a moved parent', async t => {
  const f = await fixture(t);
  await f.bind();
  const { base, bindingFile } = f.paths;
  let successor = '', blocked = '';
  const verify = atTemporaryOpen(t, bindingFile, name => {
    f.hold();
    try { fs.renameSync(base, base + '-old'); } catch (error) {
      blocked = (error as NodeJS.ErrnoException).code ?? '';
      return;
    }
    fs.mkdirSync(base);
    successor = name;
    fs.writeFileSync(name, 'successor');
  });
  await assert.rejects(f.store.withWriteGuard(f.check, () => f.store.removeBinding(from)));
  verify();
  if (blocked) {
    assert.equal(process.platform, 'win32');
    assert.match(blocked, /^(EPERM|EBUSY|EACCES)$/);
    assert.ok(fs.existsSync(bindingFile));
    assert.deepEqual(fs.readdirSync(base).filter(n => n.endsWith('.tmp')), []);
    return;
  }
  assert.equal(fs.readFileSync(successor, 'utf8'), 'successor');
  assert.deepEqual(fs.readdirSync(base + '-old').filter(n => n.endsWith('.tmp')), []);
});
