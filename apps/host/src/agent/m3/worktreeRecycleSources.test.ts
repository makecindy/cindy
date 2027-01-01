import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { newRecycleRecord, writeRecycleRecord, recycleJournalRoot } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { subscribeWorktreeRecycleEvents } from '../../../../desktop/src/main/worktree/recycleEvents.js';
import { createRecoveryArchive, verifyRecoveryArchive } from '../../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import { formatDirectoryIdentity } from '../../../../desktop/src/main/worktree/resourceSafety.js';
import { installDevRenumbering } from '../../test-support/renumber-dev.js';
import { createWorktreeRecycleSources } from './worktreeRecycleSources.js';

async function fixture(t: test.TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recycle-host-')));
  const profile = path.join(root, 'profile');
  const repo = path.join(root, 'repo');
  const tree = path.join(root, 'tree');
  const instances = path.join(profile, '.dev-instances');
  fs.mkdirSync(instances, { recursive: true });
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { stdio: 'pipe' });
  git('init', '-q', repo);
  git('-C', repo, 'commit', '--allow-empty', '-qm', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'fixture', tree);
  const state = { held: false, generation: 1, document: 'doc', barrier: true, verifies: 0 };
  const write = () => { if (state.held) throw new Error('held'); };
  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  let activeOccupancy = occupancy;
  const lease = {
    get profile() { return activeOccupancy.admission!.profile; },
    assertCurrent() { activeOccupancy.admission!.assertCurrent(); write(); },
    assertDeliveryCurrent() { activeOccupancy.admission!.assertCurrent(); },
  };
  const db = new Database(path.join(profile, 'cindy-a.db'));
  db.exec('CREATE TABLE sessions(id TEXT,status TEXT,working_dir TEXT,worktree_path TEXT,source TEXT,remote_host_id TEXT)');
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, NULL)').run('s', 'archived', tree, tree, 'desktop');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, 'A');
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); db.close(); activeOccupancy.release(); fs.rmSync(root, { recursive: true, force: true }); });
  const meta = { sessionId: 's', path: tree, name: 'fixture', baseRepo: repo, branch: 'fixture', sourceBranch: 'main', createdAt: new Date(0).toISOString() };
  const record = await newRecycleRecord(meta);
  record.directoryIdentity = formatDirectoryIdentity(fs.lstatSync(tree, { bigint: true }));
  await writeRecycleRecord(record);
  const file = path.join(recycleJournalRoot(), record.id + '.json');
  const registry = path.join(profile, 'worktrees.json');
  const backup = registry + '.bak';
  fs.writeFileSync(backup, JSON.stringify({ worktrees: { s: meta } }));
  const owner = () => ({ dataOwnerId: 'A', ownerGeneration: state.generation });
  const abort = new AbortController();
  const caller: HostIpcHandlerContext = { caller: 'local', callerDocument: 'doc', owner: owner(), signal: abort.signal,
    assertCallerAuthorized() { if (state.document !== 'doc') throw new Error('document retired'); } };
  const maintenance = { isRetrySuspended: () => false };
  const ports: Parameters<typeof createWorktreeRecycleSources>[0] = {
    readOwnerStamp: owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0,
    assertWritable: write, admission: () => lease, maintenance: () => maintenance,
    withLegacyGuard: run => run(() => state.barrier),
  };
  const commands = createWorktreeRecycleSources(ports);
  const control = (action: string) => commands.control(caller, { id: record.id, generation: record.generation, action });
  const body = () => fs.readFileSync(file, 'utf8');
  return {
    state, ports, caller, commands, control, db, instances, tree, file, body, registry, backup, record, abort,
    release: () => activeOccupancy.release(),
    async readmitAfterReboot() {
      activeOccupancy.release();
      activeOccupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
    },
  };
}

test('cold listing and keep preserve a backup-only registry', async t => {
  const f = await fixture(t);
  assert.equal((await f.commands.list(f.caller))[0]?.id, f.record.id);
  assert.equal(fs.existsSync(f.registry), false);
  await f.control('keep');
  assert.equal(JSON.parse(f.body()).retryPolicy.state, 'kept');
  assert.equal(fs.existsSync(f.registry), false);
  assert.equal(fs.existsSync(f.backup), true);
});

test('retirement inside reference diagnostics cannot repair the registry or deliver the list', async t => {
  const f = await fixture(t);
  f.record.reason = 'referenced-before-removal';
  await writeRecycleRecord(f.record);
  fs.renameSync(f.backup, f.registry);
  const read = fsp.readdir;
  t.mock.method(fsp, 'readdir', async (...args: Parameters<typeof read>) => {
    const result = await read(...args);
    if (args[0] === f.instances) { fs.renameSync(f.registry, f.backup); f.release(); }
    return result;
  });
  await assert.rejects(f.commands.list(f.caller), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(fs.existsSync(f.registry), false);
  assert.equal(fs.existsSync(f.backup), true);
});

test('a replaced directory, a live reference and a refused legacy barrier each preserve the request', async t => {
  const f = await fixture(t);
  const before = f.body();
  f.state.barrier = false;
  await assert.rejects(f.control('retry'));
  f.state.barrier = true;
  f.db.exec("UPDATE sessions SET status='running'");
  await assert.rejects(f.control('retry'), /in use/);
  f.db.exec("UPDATE sessions SET status='archived'");
  assert(fs.existsSync(path.join(f.tree, '.git')));
  fs.renameSync(f.tree, f.tree + '.old');
  fs.mkdirSync(f.tree);
  await assert.rejects(f.control('keep'), /directory changed/);
  assert.deepEqual(fs.readdirSync(f.tree), []);
  assert.equal(f.body(), before);
});

test('legacy archives require the original verifier before retry publication', async t => {
  const f = await fixture(t);
  const key = randomBytes(32);
  const directory = recycleJournalRoot();
  fs.writeFileSync(path.join(f.tree, 'original.txt'), 'retained');
  f.record.archive = await createRecoveryArchive(f.tree, f.record.id, directory, key, 'test-key', randomBytes(12));
  await writeRecycleRecord(f.record);
  const before = f.body();
  await assert.rejects(f.control('retry'));
  f.ports.verifyRecoveryArchive = archive => {
    f.state.verifies++;
    assert.equal(archive.file, f.record.archive?.file);
    return verifyRecoveryArchive(archive, directory, randomBytes(32));
  };
  await assert.rejects(f.control('retry'));
  assert.equal(f.state.verifies, 1);
  assert.equal(f.body(), before);
  f.ports.verifyRecoveryArchive = archive => verifyRecoveryArchive(archive, directory, key);
  await f.control('retry');
  assert.equal(JSON.parse(f.body()).retryPolicy.state, 'retrying');
});

test('hold after candidate lookup prevents lock acquisition', async t => {
  const f = await fixture(t);
  const before = f.body();
  const read = fsp.readFile, open = fsp.open;
  let locks = 0;
  t.mock.method(fsp, 'readFile', async (...args: Parameters<typeof read>) => {
    const bytes = await read(...args);
    if (args[0] === f.file) f.state.held = true;
    return bytes;
  });
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (f.state.held && args[1] === 'wx' && String(args[0]).includes('cindy-worktree-')) locks++;
    return open(...args);
  });
  await assert.rejects(f.control('keep'), /held/);
  assert.equal(locks, 0);
  f.state.held = false;
  f.state.generation++;
  await assert.rejects(f.control('keep'), { code: 'OWNER_CHANGED' });
  f.state.generation--;
  f.release();
  await assert.rejects(f.control('keep'), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(f.body(), before);
});

test('hold after temporary creation prevents its first byte and cleans up the original file', async t => {
  const f = await fixture(t);
  const before = f.body(), open = fsp.open;
  let bytes = 0, temporary = '';
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('.tmp') && args[1] === 'wx') {
      temporary = String(args[0]);
      f.state.held = true;
      const write = handle.writeFile.bind(handle);
      t.mock.method(handle, 'writeFile', async (...params: Parameters<typeof write>) => {
        await write(...params);
        bytes += Buffer.byteLength(String(params[0]));
      });
    }
    return handle;
  });
  await assert.rejects(f.control('keep'), /held/);
  assert(temporary);
  assert.equal(bytes, 0);
  assert(!fs.existsSync(temporary));
  assert.equal(f.body(), before);
});

for (const change of ['hold', 'release', 'owner', 'document', 'abort'] as const) {
  test('retry publication followed by ' + change + ' delivers to the original authority only', async t => {
    const f = await fixture(t);
    let opportunities = 0, publications = 0;
    const remove = subscribeWorktreeRecycleEvents(event => {
      if (event.opportunity) { opportunities++; return; }
      publications++;
      if (change === 'hold') f.state.held = true;
      if (change === 'release') f.release();
      if (change === 'owner') f.state.generation++;
      if (change === 'document') f.state.document = 'new';
      if (change === 'abort') f.abort.abort();
    });
    t.after(remove);
    if (change === 'hold') await f.control('retry');
    else await assert.rejects(f.control('retry'));
    assert.equal(publications, 1);
    assert.equal(opportunities, change === 'hold' ? 1 : 0);
    assert.equal(JSON.parse(f.body()).retryPolicy.state, 'retrying');
    assert(fs.existsSync(path.join(f.tree, '.git')));
  });
}

test('retry and keep survive a reboot st_dev change while still rejecting a replaced directory or same-run dev drift',
  { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    const dev = await installDevRenumbering(t, f.tree);

    dev.bump([f.tree]);
    await f.readmitAfterReboot();
    await f.control('keep');
    assert.equal(JSON.parse(f.body()).retryPolicy.state, 'kept');

    dev.bump([f.tree]);
    await f.readmitAfterReboot();
    await f.control('retry');
    assert.equal(JSON.parse(f.body()).retryPolicy.state, 'retrying');

    const beforeSameRun = f.body();
    const read = fsp.readFile;
    let bumpedMidRun = false;
    t.mock.method(fsp, 'readFile', async (...args: Parameters<typeof read>) => {
      const bytes = await read(...args);
      if (!bumpedMidRun && args[0] === f.file) {
        bumpedMidRun = true;
        dev.bump([f.tree]);
      }
      return bytes;
    });
    await assert.rejects(f.control('keep'), /directory changed|HANDOVER_UNVERIFIED/i);
    assert.equal(f.body(), beforeSameRun);
    t.mock.restoreAll();

    dev.bump([f.tree]);
    await f.readmitAfterReboot();
    fs.renameSync(f.tree, f.tree + '.replaced');
    fs.mkdirSync(f.tree);
    await assert.rejects(f.control('keep'), /directory changed/i);
  });
