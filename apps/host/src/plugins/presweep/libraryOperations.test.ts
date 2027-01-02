import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { admitHostProfile } from '../../agent/handover-admission.js';
import { assemblePluginInteractions } from '../../assembly/plugin-interactions-stage5.js';
import { assertLibraryMetaOwner, LibraryBindingStore } from '../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { GhostLibrarySlot } from '../../../../desktop/src/main/cindy-brain/librarySlot.js';
import { DEFAULT_LIBRARY_LIMITS, LibraryVault } from '../../../../desktop/src/main/cindy-brain/libraryVault.js';
import { LibrarySqlService } from '../../../../desktop/src/main/cindy-brain/librarySqlService.js';
import { withGhostInstallLock } from '../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import type { GhostLibraryOverview, InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { captureLibraryOverview, createLibraryOperations, type LibraryOperationPorts } from './libraryOperations.js';
import { libraryPaths } from './libraryRecovery.js';

const id = '_ns__acme__hello';
const { join } = path;
function plant(root: string, key = id) {
  fs.mkdirSync(join(root, '.cindy-library'), { recursive: true });
  fs.writeFileSync(join(root, '.cindy-library/meta.json'), JSON.stringify({ version: 1, ghostId: key, createdAt: 1 }));
  fs.writeFileSync(join(root, '.cindy-library/usage.json'), JSON.stringify({ bytes: 22, files: 2 }));
  fs.writeFileSync(join(root, 'original.txt'), key);
  const db = new DatabaseSync(join(root, 'data.sqlite'));
  try { db.exec('CREATE TABLE t (value INTEGER); INSERT INTO t VALUES (42)'); } finally { db.close(); }
}

function verify(root: string, key = id) {
  assert.equal(fs.readFileSync(join(root, 'original.txt'), 'utf8'), key);
  const db = new DatabaseSync(join(root, 'data.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT value FROM t').get()?.value, 42); } finally { db.close(); }
}

async function fixture(t: TestContext, legacyLease = false, enableSlotGhost = false) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'library-host-')));
  const profile = join(tmp, 'profile'), picked = join(tmp, 'picked');
  fs.mkdirSync(profile);
  fs.mkdirSync(picked);
  const state = { held: false, hold: 1, cutover: true, owner: 'A', doc: 1, revision: '1', allow: true, active: true,
    dispatched: 0, stopped: 0, offer: 'available' as 'available' | 'in-use' | 'unavailable' };
  const cutover = () => { if (!state.cutover) throw Error('cutover'); };
  let splitDelivery = false;
  const occupancy = process.platform === 'linux'
    ? await acquireHostAdmission(profile, { assertWritable: cutover, async verifyRetirement() {}, async fenceDatabases() {} }, true)
    : await admitHostProfile(profile, join(tmp, 'no-account-db'), {
      target: profile, assertCurrent: cutover,
      async verifyRetirement(root) {
        return { profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
      },
    }, () => splitDelivery && state.held);
  const original = occupancy.admission!;
  const check = () => {
    original.assertCurrent();
    if (!splitDelivery && state.held) throw new Error('held');
  };
  const production = original as typeof original & { assertDeliveryCurrent?: () => void };
  splitDelivery = typeof production.assertDeliveryCurrent === 'function';
  const delivery = production.assertDeliveryCurrent ?? original.assertCurrent;
  const lease = { profile, assertCurrent: check, ...(!legacyLease && { assertDeliveryCurrent: delivery }) };
  const paths = libraryPaths(profile, state.owner);
  const store = new LibraryBindingStore({
    getFile: () => paths.bindingFile, getManagedRoots: () => [profile], getDefaultRoot: paths.defaultRoot,
  });
  const installedGhost: InstalledGhost = {
    manifest: { schemaVersion: 3, id: 'hello', name: 'Hello', version: '1.0.0', kind: 'chip', entry: 'main.js', library: true },
    dir: join(tmp, 'ghost'),
    namespace: 'acme',
    instanceKey: id,
    enabled: true,
    approval: { state: 'approved', revision: state.revision },
  };
  const slot = new GhostLibrarySlot({
    captureOwnerScope: () => state.owner, getGhost: key => enableSlotGhost && key === id ? installedGhost : null, bindingStore: store,
    getDefaultRoot: paths.defaultRoot, getStagingRoot: paths.stagingRoot,
    createVault: deps => new LibraryVault(deps), createSqlService: deps => new LibrarySqlService(deps),
    workerScriptPath: () => assert.fail(), betterSqliteModulePath: () => assert.fail(),
  });
  t.after(async () => {
    await slot.disposeAll();
    occupancy.release();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const runtime = { library: slot, archiveServices: { bindingStore: store } };
  const controller = new AbortController();
  const grants: (string | null)[] = [];
  const caller = {};
  const hooks = { beforeLock() {}, confirm() {}, afterLock() {}, beforeGrant() {} };
  const ports: LibraryOperationPorts = {
    profileDir: profile, runtime: () => state.active ? runtime : null, lease: () => lease,
    owner: () => ({ id: state.owner, scope: 'local:' + state.owner + ':1' }),
    bareOffer: () => state.offer,
    target: key => key === id ? { id, manifestId: 'hello', revision: state.revision, supported: true } : null,
    async exclusive(run) { hooks.beforeLock(); const result = await run(); hooks.afterLock(); return result; },
    beginMutation() { state.dispatched++; return () => {}; },
    capture(sender) {
      if (sender !== caller) return null;
      const doc = state.doc;
      return {
        signal: controller.signal, assertCurrent: () => { if (doc !== state.doc) throw Error('navigation'); },
        assertDestination: candidate => assert.equal(candidate, picked),
        async confirm() { hooks.confirm(); return state.allow; },
        async withStoppedPlugin(valid, run) { valid(); state.stopped++; return run(); },
        async grant(root, valid) { hooks.beforeGrant(); valid(); grants.push(root); return 'granted'; },
      };
    },
    warn() {},
  };
  const call = assemblePluginInteractions({
    profileDir: profile, lease: ports.lease, commands: {}, library: createLibraryOperations(ports),
    authority: { owner: () => state.owner, profileHoldGeneration: () => state.hold, assertWritable: check },
    capture: () => ({
      assertCurrent: check,
      assertDeleteReceiptAllowed: () => typeof lease.assertDeliveryCurrent === 'function' ? lease.assertDeliveryCurrent() : lease.assertCurrent(),
    }),
  });
  const invoke = (key: Parameters<NonNullable<Parameters<typeof assemblePluginInteractions>[0]['library']>>[1],
    args: unknown[] = [id]) => call(caller, key, args);
  async function bind(key = id) {
    assert.equal((await store.setBinding(key, picked)).ok, true);
    plant(join(picked, key), key);
  }
  return { state, controller, paths, grants, hooks, invoke, picked, store, slot, bind, profile,
    release: occupancy.release, root: paths.defaultRoot(id) };
}

test('cold overview neither creates an owner directory nor opens the slot', async t => {
  const f = await fixture(t);
  assert.equal(fs.existsSync(f.paths.base), false);
  const open = t.mock.method(LibraryVault.prototype, 'open', () => assert.fail());
  assert.deepEqual(await f.invoke('ghosts:library-overview'), {
    supported: true, state: 'ready', location: 'default', customCandidate: null, reason: null, usedBytes: 0, fileCount: 0,
    softLimitBytes: DEFAULT_LIBRARY_LIMITS.softLimitBytes,
    softLimitExceeded: false, diskFreeBytes: null, orphaned: false, legacyLibrary: null, legacyLibraryInUse: false,
  });
  assert.equal(open.mock.callCount(), 0);
  assert.equal(fs.existsSync(f.paths.base), false);
  assert.equal(f.state.dispatched, 0);
});

test('a disabled approved plugin keeps a read-only library overview without writing data', async t => {
  const f = await fixture(t);
  plant(f.root);
  const ghost = { enabled: false, approval: { state: 'approved', revision: '1' },
    manifest: { id: 'hello', library: true }, namespace: null, instanceKey: id };
  const plugins = {
    library: f.slot, manager: { isReadOnlyRosterTargetCurrent: (target: unknown, allowDisabled?: boolean) =>
      target === ghost && (allowDisabled === true || ghost.enabled) }, dispatcher: {},
    archiveServices: { bindingStore: f.store }, ownerId: f.state.owner, profileDir: f.profile,
    getGhostReadOnly: () => ghost, assertCurrent() {},
  } as unknown as Parameters<typeof captureLibraryOverview>[0];
  const selection = captureLibraryOverview(plugins, id, () => {});
  const before = fs.readFileSync(join(f.root, '.cindy-library/meta.json'));
  const result = await selection.read();
  assert.equal(result.usedBytes, 22);
  assert.equal(ghost.enabled, false);
  assert.deepEqual(fs.readFileSync(join(f.root, '.cindy-library/meta.json')), before);
  assert.equal(f.state.dispatched, 0);
});

test('invalid legacy metadata hides only its candidate and keeps the current overview readable', async t => {
  const f = await fixture(t);
  plant(f.root);
  const legacy = f.paths.defaultRoot('hello');
  plant(legacy, 'hello');
  fs.writeFileSync(join(legacy, '.cindy-library/meta.json'), '{');
  const ghost = { enabled: true, approval: { state: 'approved', revision: '1' },
    manifest: { id: 'hello', library: true }, namespace: null, instanceKey: id };
  const plugins = {
    library: f.slot, manager: { isReadOnlyRosterTargetCurrent: (target: unknown) => target === ghost }, dispatcher: {},
    archiveServices: { bindingStore: f.store }, ownerId: f.state.owner, profileDir: f.profile,
    getGhostReadOnly: () => ghost, assertCurrent() {},
  } as unknown as Parameters<typeof captureLibraryOverview>[0];
  const selection = captureLibraryOverview(plugins, id, () => {});
  const result = await selection.read();
  assert.equal(result.usedBytes, 22);
  assert.equal(result.legacyLibrary, null);
  assert.equal(fs.readFileSync(join(legacy, '.cindy-library/meta.json'), 'utf8'), '{');
  verify(f.root);
  verify(legacy, 'hello');
  assert.equal(f.state.dispatched, 0);
});

test('legacy metadata access failures still reject the overview instead of being hidden', async t => {
  const f = await fixture(t);
  plant(f.root);
  const legacy = f.paths.defaultRoot('hello');
  plant(legacy, 'hello');
  const meta = join(legacy, '.cindy-library/meta.json');
  fs.unlinkSync(meta);
  fs.symlinkSync(join(f.profile, 'missing-meta-target'), meta);
  const ghost = { enabled: true, approval: { state: 'approved', revision: '1' },
    manifest: { id: 'hello', library: true }, namespace: null, instanceKey: id };
  const plugins = {
    library: f.slot, manager: { isReadOnlyRosterTargetCurrent: (target: unknown) => target === ghost }, dispatcher: {},
    archiveServices: { bindingStore: f.store }, ownerId: f.state.owner, profileDir: f.profile,
    getGhostReadOnly: () => ghost, assertCurrent() {},
  } as unknown as Parameters<typeof captureLibraryOverview>[0];
  const selection = captureLibraryOverview(plugins, id, () => {});
  await assert.rejects(selection.read());
  assert.equal(fs.lstatSync(meta).isSymbolicLink(), true);
  verify(f.root);
  verify(legacy, 'hello');
  assert.equal(f.state.dispatched, 0);
});

test('moves and reverts a real SQLite library and grants only the resulting directory', async t => {
  const f = await fixture(t);
  plant(f.root);
  const before = await f.invoke('ghosts:library-overview');
  assert.equal((before as { usedBytes: number }).usedBytes, 22);
  const close = t.mock.method(f.slot, 'closeForMaintenance');
  assert.deepEqual(await f.invoke('ghosts:library-relocate', [id, f.picked]), { ok: true });
  const dst = join(f.picked, id);
  verify(dst);
  assert.equal((await f.store.readSnapshot()).bindings[id]?.root, f.picked);
  assert.equal((await f.store.readSnapshot()).bindings[id]?.libraryReady, true);
  assert.equal(fs.existsSync(f.root), false);
  assert.deepEqual(await f.invoke('ghosts:library-revert-default'), { ok: true });
  assert.deepEqual(f.grants, [dst, f.root]);
  verify(f.root);
  assert.equal(close.mock.callCount(), 2);
  assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const { first } = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(first.some(value => value > 0));
    t.diagnostic('slow-samples ' + JSON.stringify(first));
  }
});

test('delete requires confirmation and recycles only the approved library', async t => {
  const f = await fixture(t);
  await f.bind();
  f.state.allow = false;
  assert.deepEqual(await f.invoke('ghosts:library-delete'), { ok: false, cancelled: true });
  verify(join(f.picked, id));
  f.state.allow = true;
  assert.deepEqual(await f.invoke('ghosts:library-delete'), { ok: true });
  const entries = fs.readdirSync(f.paths.trashRoot);
  assert.equal(entries.length, 1);
  verify(join(f.paths.trashRoot, entries[0]!));
  assert.deepEqual(f.grants, [null]);
  assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
});

test('relocating a library that was never created keeps the binding uninitialised', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.invoke('ghosts:library-relocate', [id, f.picked]), { ok: true });
  assert.equal((await f.store.readSnapshot()).bindings[id]?.libraryReady, false);
});

for (const fault of ['owner', 'meta']) test('an unreadable legacy library does not block the current overview: ' + fault, async t => {
  const f = await fixture(t);
  const legacy = f.paths.defaultRoot('hello');
  plant(legacy, fault === 'owner' ? 'other' : 'hello');
  if (fault === 'meta') fs.writeFileSync(join(legacy, '.cindy-library/meta.json'), '{');
  plant(f.root);
  const info = await f.invoke('ghosts:library-overview') as { usedBytes: number; legacyLibrary: unknown };
  assert.equal(info.usedBytes, 22);
  assert.equal(info.legacyLibrary, null);
  await assert.rejects(f.invoke('ghosts:library-reattach-legacy'));
  assert.equal(f.state.stopped, 0);
  verify(legacy, fault === 'owner' ? 'other' : 'hello');
  verify(f.root);
});

for (const custom of [true, false]) test('reattaches the original legacy store and cleans the journal, custom=' + custom, async t => {
  const f = await fixture(t);
  const from = 'hello';
  if (custom) await f.bind(from);
  else plant(f.paths.defaultRoot(from), from);
  plant(f.root);
  const info = await f.invoke('ghosts:library-overview') as { legacyLibrary: unknown };
  assert.deepEqual(info.legacyLibrary, { provenance: 'uninstalled', usedBytes: 22, fileCount: 2 });
  assert.deepEqual(await f.invoke('ghosts:library-reattach-legacy'), { ok: true });
  assert.equal(f.state.stopped, 1);
  const result = custom ? join(f.picked, id) : f.root;
  verify(result, from);
  assert.equal(JSON.parse(fs.readFileSync(join(result, '.cindy-library/meta.json'), 'utf8')).ghostId, id);
  assert.equal(fs.existsSync(f.paths.reattachFile), false);
  assert.deepEqual(f.grants, [result]);
  const bindings = (await f.store.readSnapshot()).bindings;
  assert.equal(bindings[from], undefined);
  assert.equal(!!bindings[id], custom);
});

for (const change of ['directory', 'target', 'navigation', 'owner', 'runtime', 'abort', 'lease', 'hold']) {
  test('refuses a changed delete selection before dispatch: ' + change, async t => {
    const f = await fixture(t);
    plant(f.root);
    f.hooks.confirm = () => {
      switch (change) {
        case 'directory': fs.renameSync(f.root, f.root + '-old'); plant(f.root); break;
        case 'target': f.state.revision = '2'; break;
        case 'navigation': f.state.doc++; break;
        case 'owner': f.state.owner = 'B'; break;
        case 'runtime': f.state.active = false; break;
        case 'abort': f.controller.abort(); break;
        case 'lease': f.release(); break;
        case 'hold': f.state.hold++; break;
      }
    };
    await assert.rejects(f.invoke('ghosts:library-delete'));
    assert.equal(f.state.dispatched, 0);
    assert.equal(fs.existsSync(f.paths.trashRoot), false);
    verify(f.root);
  });
}

test('expires inside the real installation queue before dispatch', async t => {
  const f = await fixture(t);
  await f.bind();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const lock = withGhostInstallLock(id, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const queued = f.invoke('ghosts:library-unbind');
  f.state.held = true;
  release.resolve();
  await lock;
  await assert.rejects(queued);
  assert.equal(f.state.dispatched, 0);
  assert.ok((await f.store.readSnapshot()).bindings[id]);
});

for (const mode of ['normal', 'held', 'generation', 'legacy', 'release', 'ledger', 'cutover', 'directory',
  'account', 'navigation', 'abort', 'after-lock']) {
  test('checks unbind delivery against the original grant: ' + mode, async t => {
    const f = await fixture(t, mode === 'legacy');
    await f.bind();
    const file = f.paths.bindingFile;
    const rename = fs.renameSync;
    let commits = 0;
    if (mode === 'directory') {
      const remove = f.store.removeBinding.bind(f.store);
      t.mock.method(f.store, 'removeBinding', async (...args: Parameters<typeof remove>) => {
        await remove(...args);
        fs.renameSync(f.paths.base, f.paths.base + '-old');
        fs.mkdirSync(f.paths.base);
      });
    }
    t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
      rename(...args);
      if (path.basename(String(args[1])) !== path.basename(file)) return;
      commits++;
      switch (mode) {
        case 'held': case 'legacy': f.state.held = true; break;
        case 'generation': f.state.hold++; break;
        case 'release': f.release(); break;
        case 'ledger': fs.renameSync(join(f.profile, 'writer-admission.sqlite'), join(f.profile, 'previous.sqlite')); break;
        case 'cutover': f.state.cutover = false; break;
        case 'account': f.state.owner = 'B'; break;
        case 'navigation': f.state.doc++; break;
        case 'abort': f.controller.abort(); break;
        case 'after-lock': f.hooks.afterLock = () => f.controller.abort(); break;
      }
    });
    const call = f.invoke('ghosts:library-unbind');
    if (['normal', 'held', 'generation'].includes(mode)) assert.deepEqual(await call, { ok: true });
    else await assert.rejects(call);
    assert.equal(commits, 1);
    assert.equal(f.grants.length, mode === 'normal' || mode === 'after-lock' ? 1 : 0);
    const committed = mode === 'directory' ? join(f.paths.base + '-old', path.basename(file)) : file;
    assert.deepEqual(JSON.parse(fs.readFileSync(committed, 'utf8')).bindings, {});
  });
}

test('a superseded grant cannot write after commit or suppress the receipt', async t => {
  const f = await fixture(t);
  await f.bind();
  f.hooks.beforeGrant = () => f.state.hold++;
  assert.deepEqual(await f.invoke('ghosts:library-unbind'), { ok: true });
  assert.deepEqual(f.grants, []);
});

test('refuses relocation when the approved parent is replaced inside the exclusive lock', async t => {
  const f = await fixture(t);
  plant(f.root);
  f.hooks.beforeLock = () => {
    fs.renameSync(f.picked, f.picked + '-old');
    fs.mkdirSync(f.picked);
    fs.writeFileSync(join(f.picked, 'successor'), 'untouched');
  };
  await assert.rejects(f.invoke('ghosts:library-relocate', [id, f.picked]));
  assert.equal(f.state.dispatched, 0);
  assert.deepEqual(fs.readdirSync(f.picked), ['successor']);
  assert.equal(fs.existsSync(f.paths.bindingFile), false);
  verify(f.root);
});

test('a replaced binding after approval never deletes either directory', async t => {
  const f = await fixture(t);
  await f.bind();
  f.hooks.confirm = () => {
    const data = JSON.parse(fs.readFileSync(f.paths.bindingFile, 'utf8'));
    data.bindings[id].generation++;
    fs.writeFileSync(f.paths.bindingFile, JSON.stringify(data));
  };
  await assert.rejects(f.invoke('ghosts:library-delete'));
  verify(join(f.picked, id));
  assert.equal(f.state.dispatched, 0);
  assert.equal(f.grants.length, 0);
});

test('cold overview reports blocked recovery without finishing the pending journal', async t => {
  const f = await fixture(t);
  plant(f.root);
  const bytes = JSON.stringify({ version: 1, fromId: 'hello', toId: id, oldLocation: 'default', newLibrary: null,
    newStaging: null, trashName: 'replaced' });
  fs.writeFileSync(f.paths.reattachFile, bytes);
  const result = await f.invoke('ghosts:library-overview') as { state: string; reason: string };
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'recovery-required');
  await assert.rejects(f.invoke('ghosts:library-unbind'));
  assert.equal(fs.readFileSync(f.paths.reattachFile, 'utf8'), bytes);
  verify(f.root);
  assert.equal(f.state.dispatched, 0);
});

test('rejects delivery when the original custom directory changes at commit', async t => {
  const f = await fixture(t);
  await f.bind();
  const folder = join(f.picked, id);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (path.basename(String(args[1])) === path.basename(f.paths.bindingFile)) {
      fs.renameSync(folder, folder + '-old');
      fs.mkdirSync(folder);
    }
  });
  await assert.rejects(f.invoke('ghosts:library-unbind'));
  assert.equal(f.grants.length, 0);
  assert.deepEqual(fs.readdirSync(folder), []);
  verify(folder + '-old');
});

test('a late owner change cannot deliver a cold snapshot from the original slot', async t => {
  const f = await fixture(t);
  plant(f.root);
  const read = f.slot.readOverviewSnapshot.bind(f.slot);
  t.mock.method(f.slot, 'readOverviewSnapshot', async (...args: Parameters<typeof read>) => {
    const value = await read(...args);
    f.state.owner = 'B';
    return value;
  });
  await assert.rejects(f.invoke('ghosts:library-overview'));
  assert.equal(f.state.dispatched, 0);
});

test('an unavailable bare offer cannot be reattached', async t => {
  const f = await fixture(t);
  plant(f.paths.defaultRoot('hello'), 'hello');
  f.state.offer = 'in-use';
  await assert.rejects(f.invoke('ghosts:library-reattach-legacy'));
  assert.equal(f.state.stopped, 0);
  verify(f.paths.defaultRoot('hello'), 'hello');
});

for (const phase of ['before', 'after']) {
  test('relocation checks hold at the binding commit point: ' + phase, async t => {
    const f = await fixture(t);
    plant(f.root);
    const open = fs.promises.open, set = f.store.setBinding.bind(f.store);
    let commits = 0;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const name = String(args[0]);
      if (phase === 'before' && name.startsWith(f.paths.bindingFile + '.') && name.endsWith('.tmp')) f.state.held = true;
      return handle;
    });
    t.mock.method(f.store, 'setBinding', async (...args: Parameters<typeof set>) => {
      const result = await set(...args);
      if (result.ok) {
        commits++;
        if (phase === 'after') f.state.held = true;
      }
      return result;
    });
    const call = f.invoke('ghosts:library-relocate', [id, f.picked]);
    if (phase === 'before') await assert.rejects(call);
    else assert.deepEqual(await call, { ok: true });
    assert.equal(f.state.held, true);
    assert.equal(commits, phase === 'before' ? 0 : 1);
    assert.equal(fs.existsSync(f.paths.bindingFile), phase === 'after');
    assert.deepEqual(f.grants, []);
    verify(f.root);
    assert.deepEqual(fs.readdirSync(f.paths.base).filter(name => name.endsWith('.tmp')), []);
  });
}

test('an approval does not transfer to a replaced staging directory', async t => {
  const f = await fixture(t);
  plant(f.paths.defaultRoot('hello'), 'hello');
  const dir = f.paths.stagingRoot('hello');
  fs.mkdirSync(dir, { recursive: true });
  f.hooks.confirm = () => {
    fs.renameSync(dir, dir + '-previous');
    fs.mkdirSync(dir);
  };
  await assert.rejects(f.invoke('ghosts:library-reattach-legacy'));
  assert.equal(f.state.stopped, 0);
  assert.equal(fs.existsSync(f.paths.reattachFile), false);
  verify(f.paths.defaultRoot('hello'), 'hello');
});

test('does not adopt a late relocation target at the first mkdir', async t => {
  const f = await fixture(t);
  plant(f.root);
  const dir = join(f.picked, id), file = join(dir, 'original.txt');
  const mkdir = fs.promises.mkdir;
  let injected = false;
  t.mock.method(fs.promises, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
    if (!injected && args[0] === dir) {
      injected = true;
      fs.mkdirSync(dir);
      fs.writeFileSync(file, 'late-owner-content');
    }
    return mkdir(...args);
  });
  const result = await f.invoke('ghosts:library-relocate', [id, f.picked]).catch(() => null);
  assert.ok(injected);
  assert.equal(fs.readFileSync(file, 'utf8'), 'late-owner-content');
  assert.notDeepEqual(result, { ok: true });
  assert.deepEqual(fs.readdirSync(dir), ['original.txt']);
  assert.equal(fs.existsSync(f.paths.bindingFile), false);
  verify(f.root);
  assert.deepEqual(f.grants, []);
});

test('delete delivers after the original writer becomes held', async t => {
  const f = await fixture(t);
  await f.bind();
  f.hooks.afterLock = () => { f.state.held = true; };
  assert.deepEqual(await f.invoke('ghosts:library-delete'), { ok: true });
  assert.equal(f.state.held, true);
  assert.equal(fs.readdirSync(f.paths.trashRoot).length, 1);
  assert.deepEqual((await f.store.readSnapshot()).bindings, {});
});

for (const name of ['original.txt', 'data.sqlite']) test('exclusive migration leaves a late file intact: ' + name, async t => {
  const f = await fixture(t);
  plant(f.root);
  const dir = join(f.picked, id), file = join(dir, name);
  const mkdir = fs.promises.mkdir;
  let created = false, injected = false;
  t.mock.method(fs.promises, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
    const result = await mkdir(...args);
    if (args[0] === dir) {
      if (created && !injected) {
        fs.writeFileSync(file, 'late', { flag: 'wx' });
        injected = true;
      }
      created = true;
    }
    return result;
  });
  const result = await f.invoke('ghosts:library-relocate', [id, f.picked]);
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'late');
  assert.equal((result as { ok: boolean }).ok, false);
  assert.equal(fs.existsSync(f.paths.bindingFile), false);
  assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), []);
  verify(f.root);
});

test('relocating initializes full migrated layout so plugin can open custom library and revert to default', async t => {
  const f = await fixture(t, false, true);
  plant(f.root);
  assert.deepEqual(await f.invoke('ghosts:library-relocate', [id, f.picked]), { ok: true });
  const dst = join(f.picked, id);
  verify(dst);
  await assertLibraryMetaOwner(dst, id);
  assert.equal(fs.statSync(join(dst, '.cindy-library', 'tmp')).isDirectory(), true);
  assert.equal(fs.statSync(join(dst, '.cindy-library', 'backups')).isDirectory(), true);
  assert.equal((await f.store.readSnapshot()).bindings[id]?.libraryReady, true);
  const customOverview = await f.invoke('ghosts:library-overview') as GhostLibraryOverview;
  assert.equal(customOverview.state, 'ready');
  assert.equal(customOverview.reason, null);
  assert.equal(customOverview.location, 'custom');
  assert.equal(customOverview.customCandidate, f.picked);
  const openedCustom = await f.slot.handleLibraryRequest(id, { op: 'open' });
  assert.equal(openedCustom.ok, true);
  if (!openedCustom.ok || openedCustom.op !== 'open') assert.fail('expected open result');
  assert.equal(openedCustom.state, 'ready');
  assert.equal(openedCustom.location, 'custom');
  const readCustom = await f.slot.handleLibraryRequest(id, { op: 'read', path: 'original.txt' });
  assert.equal(readCustom.ok, true);
  if (!readCustom.ok || readCustom.op !== 'read') assert.fail('expected read result');
  assert.equal(readCustom.content, id);

  assert.deepEqual(await f.invoke('ghosts:library-revert-default'), { ok: true });
  verify(f.root);
  await assertLibraryMetaOwner(f.root, id);
  assert.equal(fs.statSync(join(f.root, '.cindy-library', 'tmp')).isDirectory(), true);
  assert.equal(fs.statSync(join(f.root, '.cindy-library', 'backups')).isDirectory(), true);
  assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
  const defaultOverview = await f.invoke('ghosts:library-overview') as GhostLibraryOverview;
  assert.equal(defaultOverview.state, 'ready');
  assert.equal(defaultOverview.reason, null);
  assert.equal(defaultOverview.location, 'default');
  assert.equal(defaultOverview.customCandidate, null);
  const openedDefault = await f.slot.handleLibraryRequest(id, { op: 'open' });
  assert.equal(openedDefault.ok, true);
  if (!openedDefault.ok || openedDefault.op !== 'open') assert.fail('expected open result');
  assert.equal(openedDefault.state, 'ready');
  assert.equal(openedDefault.location, 'default');
});

test('rejects relocating or reverting when library ownership metadata does not match', async t => {
  const first = await fixture(t);
  plant(first.root, '_ns__other__hello');
  await assert.rejects(first.invoke('ghosts:library-relocate', [id, first.picked]), /library meta belongs to a different plugin/);
  assert.equal(fs.existsSync(join(first.picked, id)), false);
  assert.equal((await first.store.readSnapshot()).bindings[id], undefined);

  const second = await fixture(t);
  await second.bind();
  fs.writeFileSync(
    join(second.picked, id, '.cindy-library', 'meta.json'),
    JSON.stringify({ version: 1, ghostId: '_ns__other__hello', createdAt: 1 }),
  );
  await assert.rejects(second.invoke('ghosts:library-revert-default'), /library meta belongs to a different plugin/);
  assert.equal(fs.existsSync(second.root), false);
  assert.equal((await second.store.readSnapshot()).bindings[id]?.root, second.picked);
});
