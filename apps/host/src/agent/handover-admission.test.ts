import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync, chmodSync, copyFileSync, linkSync, mkdtempSync, mkdirSync, lstatSync, readdirSync, readFileSync,
  renameSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import {
  acquireHostAdmission, AdmissionError, enterLegacyWriter, isHostProfileAdopted,
  WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE, type HandoverGate,
} from '@cindy/maker-core/handover-gate';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { admitHostProfile, type LockedWalIndex } from './handover-admission.js';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { captureCutoverStartup, openProductionCutover } from './production-cutover.js';
import { bootNamed } from '../test-support/boot-identity.js';

function fixture(t: TestContext) {
  const appData = mkdtempSync(join(tmpdir(), 'writer-admission-'));
  t.after(() => rmSync(appData, { recursive: true, force: true }));
  const profile = join(appData, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  mkdirSync(profile, { recursive: true });
  if (process.platform === 'linux') {
    const original = process.env.CINDY_HOST_APP_DATA_DIR;
    process.env.CINDY_HOST_APP_DATA_DIR = appData;
    t.after(() => {
      if (original === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = original;
    });
  }
  const importSource = mkdtempSync(join(tmpdir(), 'source-profile-'));
  t.after(() => rmSync(importSource, { recursive: true, force: true }));
  const proof = {
    target: profile, importSource, assertCurrent() {},
    verifyRetirement: async (root: string) => ({
      profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed',
    } as const),
  };
  const drizzle = join(profile, 'migrations');
  mkdirSync(drizzle);
  writeFileSync(join(drizzle, '0000_test.sql'), 'SELECT 1');
  const dbPath = join(profile, 'cindy-synthetic.db');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE migration_meta(key, value); INSERT INTO migration_meta VALUES('schema_version', '0')");
  db.close();
  prepareMigrationRuntimeManifest(dbPath, drizzle, 0);
  return { proof, profile, drizzle, dbPath, manifest: dbPath + '.migration-runtime.json' };
}

test('handover fences account migrations and retains Host ownership after shutdown', async t => {
  const { proof, profile, drizzle, dbPath, manifest } = fixture(t);
  const first = enterLegacyWriter(profile);
  const second = enterLegacyWriter(profile);
  const legacyHost = await admitHostProfile(profile, drizzle);
  assert.equal(legacyHost.admission, null);
  legacyHost.release();
  first.release();
  const cutover = () => admitHostProfile(profile, drizzle, proof);
  await assert.rejects(cutover(), { code: 'WRITER_STILL_RUNNING' });
  second.release();
  const before = JSON.parse(readFileSync(manifest, 'utf8'));
  const host = await cutover();
  host.admission!.assertCurrent();
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), { ...before, version: 2 });
  assert.throws(() => enterLegacyWriter(profile), { code: 'WRITER_STILL_RUNNING' });
  host.release();
  assert.throws(() => host.admission!.assertCurrent(), { code: 'HANDOVER_UNVERIFIED' });
  assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
  assert.throws(() => prepareMigrationRuntimeManifest(dbPath, drizzle, 0), /HOST_PROFILE_ADOPTED/);
  await assert.rejects(admitHostProfile(profile, drizzle), { code: 'HANDOVER_UNVERIFIED' });
  const restarted = await admitHostProfile(profile, drizzle, proof);
  restarted.admission!.assertCurrent();
  restarted.release();
});

test('a profile counts as adopted only after the ledger records a handover, not after failed attempts', async t => {
  const { proof, profile, drizzle } = fixture(t);
  assert.equal(isHostProfileAdopted(join(profile, 'missing')), false);
  assert.equal(isHostProfileAdopted(profile), false);
  writeFileSync(join(profile, 'handover-reboot.sqlite'), '');
  await assert.rejects(admitHostProfile(profile, drizzle, {
    ...proof, verifyRetirement: async () => { throw new AdmissionError('WRITER_RESTART_REQUIRED'); },
  }), { code: 'WRITER_RESTART_REQUIRED' });
  assert.equal(isHostProfileAdopted(profile), false);
  const host = await admitHostProfile(profile, drizzle, proof);
  assert.equal(isHostProfileAdopted(profile), true);
  host.release();
  assert.equal(isHostProfileAdopted(profile), true);
  writeFileSync(join(profile, 'writer-admission.sqlite'), 'not a database');
  assert.equal(isHostProfileAdopted(profile), true);
});

test('an account migration fence denies both writers even when the ledger is missing', async t => {
  const { proof, profile, drizzle, dbPath, manifest } = fixture(t);
  prepareMigrationRuntimeManifest(dbPath, drizzle, 0, true);
  const fenced = readFileSync(manifest);
  assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
  await assert.rejects(admitHostProfile(profile, drizzle), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(admitHostProfile(profile, drizzle, proof), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(readFileSync(manifest), fenced);
});

test('a failed retirement check blocks cutover, and an interrupted fence requires explicit retry', async t => {
  const { proof, profile, drizzle, manifest } = fixture(t);
  const before = readFileSync(manifest);
  await assert.rejects(admitHostProfile(profile, drizzle, { ...proof, verifyRetirement: async () => { throw Error(); } }), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(readFileSync(manifest), before);
  enterLegacyWriter(profile).release();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const exited = once(child, 'exit');
  try {
    mkdirSync(join(profile, '.dev-instances'));
    writeFileSync(join(profile, '.dev-instances', child.pid + '.json'), JSON.stringify({ pid: child.pid, userDataDir: profile, runtime: 'client' }));
    await assert.rejects(admitHostProfile(profile, drizzle, proof), { code: 'WRITER_STILL_RUNNING' });
  } finally {
    child.kill();
    await exited;
  }
  await assert.rejects(acquireHostAdmission(profile, {
    verifyRetirement: async () => {},
    fenceDatabases: async () => { throw Error('disk unavailable'); },
  }, true), { code: 'HANDOVER_UNVERIFIED' });
  assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
  await assert.rejects(admitHostProfile(profile, drizzle), { code: 'HANDOVER_UNVERIFIED' });
  (await admitHostProfile(profile, drizzle, proof)).release();
});

test('a future writer floor and unreadable ledger preserve the current profile', async t => {
  const { proof, profile, drizzle, manifest } = fixture(t);
  (await admitHostProfile(profile, drizzle, proof)).release();
  const ledger = join(profile, 'writer-admission.sqlite');
  const db = new DatabaseSync(ledger);
  db.exec('UPDATE handover SET minimum = 2');
  db.close();
  const before = readFileSync(manifest);
  assert.throws(() => enterLegacyWriter(profile), { code: 'WRITER_UPGRADE_REQUIRED' });
  await assert.rejects(admitHostProfile(profile, drizzle), { code: 'WRITER_UPGRADE_REQUIRED' });
  writeFileSync(ledger, 'unreadable ledger');
  await assert.rejects(admitHostProfile(profile, drizzle), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(readFileSync(manifest), before);
  assert.equal(readFileSync(ledger, 'utf8'), 'unreadable ledger');
});

test('neither another Host nor an embedded writer enters during migration IO', async t => {
  const { profile, manifest } = fixture(t);
  const inside = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const gate: HandoverGate = {
    verifyRetirement: async () => {},
    fenceDatabases: async () => {
      inside.resolve();
      await resume.promise;
      await readFile(manifest);
    },
  };
  const migrating = acquireHostAdmission(profile, gate, true);
  await inside.promise;
  try {
    await assert.rejects(acquireHostAdmission(profile, gate, true), { code: 'WRITER_STILL_RUNNING' });
    assert.throws(() => enterLegacyWriter(profile), { code: 'WRITER_STILL_RUNNING' });
  } finally {
    resume.resolve();
    (await migrating).release();
  }
  assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
});

test('process death releases the lock without undoing a pending or completed handover', { timeout: 15_000 }, async t => {
  const { profile, drizzle, proof } = fixture(t);
  for (const phase of ['pending', 'host']) {
    const script = `
      import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
      const [profile, phase] = process.argv.slice(1);
      setInterval(() => {}, 60000);
      await acquireHostAdmission(profile, {
        verifyRetirement: async () => {},
        fenceDatabases: async () => {
          if (phase === 'pending') { process.send('pending'); await new Promise(() => {}); }
        },
      }, true);
      process.send('host');
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, profile, phase], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const exited = once(child, 'exit');
    try {
      assert.deepEqual(await Promise.race([once(child, 'message'), exited]), [phase, undefined]);
      assert.throws(() => enterLegacyWriter(profile), { code: 'WRITER_STILL_RUNNING' });
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
    if (phase === 'pending') await assert.rejects(admitHostProfile(profile, drizzle), { code: 'HANDOVER_UNVERIFIED' });
  }
  const resumed = await admitHostProfile(profile, drizzle, proof);
  resumed.admission!.assertCurrent();
  resumed.release();
});

test('the import source must be separate, and a hold revokes write admission while the Host is live', async t => {
  const { profile, drizzle, proof } = fixture(t);
  for (const source of [profile, drizzle]) {
    await assert.rejects(admitHostProfile(profile, drizzle, { ...proof, importSource: source }), { code: 'HANDOVER_UNVERIFIED' });
  }
  let held = false;
  const host = await admitHostProfile(profile, drizzle, proof, () => held);
  try {
    host.admission!.assertCurrent();
    held = true;
    assert.throws(() => host.admission!.assertCurrent(), { code: 'WRITER_STILL_RUNNING' });
  } finally { host.release(); }
});

test('a live helper or unconfirmed IM connection blocks the Host even when the Desktop registration is absent', async t => {
  const { profile, drizzle, proof, manifest } = fixture(t);
  const before = readFileSync(manifest);
  for (const [extra, code] of [
    [{ writerPids: [process.pid] }, 'WRITER_STILL_RUNNING'],
    [{ telegram: 'active' }, 'WRITER_STILL_RUNNING'],
    [{ discord: 'unknown' }, 'HANDOVER_UNVERIFIED'],
    [{ feishu: 'active' }, 'WRITER_STILL_RUNNING'],
    [{ inventory: 'unknown' }, 'HANDOVER_UNVERIFIED'],
    [{ profile: proof.importSource }, 'HANDOVER_UNVERIFIED'],
  ] as const) {
    await assert.rejects(admitHostProfile(profile, drizzle, {
      ...proof, verifyRetirement: async root => ({ ...await proof.verifyRetirement(root), ...extra }),
    }), { code });
    assert.deepEqual(readFileSync(manifest), before);
  }
});

test('checking the import source preserves stale Desktop registrations and their backups', { timeout: 15_000 }, async t => {
  const { profile, drizzle, proof } = fixture(t);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.deepEqual(await once(child, 'exit'), [0, null]);
  assert.ok(child.pid);
  const directory = join(proof.importSource, '.dev-instances');
  mkdirSync(directory);
  const file = join(directory, child.pid + '.json');
  const old = JSON.stringify({ schemaVersion: 1, instanceId: 'previous', startedAtMs: 1, pid: child.pid,
    userDataDir: realpathSync(proof.importSource) });
  writeFileSync(file, old);
  writeFileSync(file + '.bak', old);
  (await admitHostProfile(profile, drizzle, proof)).release();
  assert.equal(readFileSync(file, 'utf8'), old);
  assert.equal(readFileSync(file + '.bak', 'utf8'), old);
});

test('a legacy writer born during the migration fence leaves the handover pending', async t => {
  const { profile } = fixture(t);
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  try {
    await assert.rejects(acquireHostAdmission(profile, {
      async verifyRetirement() {
        if (child?.pid && process.kill(child.pid, 0)) throw new AdmissionError('WRITER_STILL_RUNNING');
      },
      async fenceDatabases() {
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
        exited = once(child, 'exit');
        await once(child, 'spawn');
      },
    }, true), { code: 'WRITER_STILL_RUNNING' });
    const db = new DatabaseSync(join(profile, 'writer-admission.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT state FROM handover').get()?.state, 'pending'); }
    finally { db.close(); }
  } finally {
    child?.kill();
    await exited;
  }
});

test('an import refuses an active Desktop registered only in the source and leaves its files intact', async t => {
  const { proof, profile, manifest, drizzle } = fixture(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    await once(child, 'spawn');
    const directory = join(proof.importSource, '.dev-instances');
    mkdirSync(directory);
    const file = join(directory, child.pid + '.json');
    const registration = JSON.stringify({ pid: child.pid, runtime: 'client', userDataDir: proof.importSource });
    writeFileSync(file, registration);
    const before = readFileSync(manifest);
    await assert.rejects(admitHostProfile(profile, drizzle, proof), { code: 'WRITER_STILL_RUNNING' });
    assert.deepEqual(readFileSync(manifest), before);
    assert.equal(readFileSync(file, 'utf8'), registration);
  } finally {
    child.kill();
    await exited;
  }
});

test('an issued lease checks the identity of the live ledger before allowing another write', async t => {
  const { proof, profile, drizzle } = fixture(t);
  const host = await admitHostProfile(profile, drizzle, proof);
  const file = join(profile, 'writer-admission.sqlite');
  try {
    host.admission!.assertCurrent();
    try { renameSync(file, file + '.original'); }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
      host.admission!.assertCurrent();
      return;
    }
    writeFileSync(file, 'replacement');
    assert.throws(() => host.admission!.assertCurrent(), { code: 'HANDOVER_UNVERIFIED' });
    assert.equal(readFileSync(file, 'utf8'), 'replacement');
  } finally { host.release(); }
});

test('an open account write transaction blocks publication until SQLite releases it', async t => {
  const { profile, drizzle, proof, dbPath } = fixture(t);
  const before = readFileSync(dbPath + '.migration-runtime.json');
  const writer = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.once('disconnect', () => db.close());
    process.send('locked');
  `, dbPath], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const closed = once(writer, 'exit');
  try {
    assert.equal((await Promise.race([once(writer, 'message'), closed]))[0], 'locked');
    await assert.rejects(admitHostProfile(profile, drizzle, proof), { code: 'WRITER_STILL_RUNNING' });
    assert.deepEqual(readFileSync(dbPath + '.migration-runtime.json'), before);
  } finally {
    if (writer.connected) writer.disconnect();
    await closed;
  }
  const host = await admitHostProfile(profile, drizzle, proof);
  try { host.admission!.assertCurrent(); } finally { host.release(); }
});

test('an unlisted account database arriving after import blocks the fence without touching its contents', async t => {
  const { profile, drizzle, proof, dbPath } = fixture(t);
  const extra = join(profile, 'cindy-foreign.db');
  const before = readFileSync(dbPath + '.migration-runtime.json');
  await assert.rejects(admitHostProfile(profile, drizzle, {
    ...proof, async prepareProfile() {
      writeFileSync(extra, 'foreign');
      const stat = lstatSync(dbPath, { bigint: true });
      const key = [stat.dev, stat.ino, stat.birthtimeNs].join('/');
      return { files: new Map([['cindy-synthetic.db', key]]), publishManifest() { assert.fail('unexpected fence'); }, finish() {} };
    },
  }), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(readFileSync(extra, 'utf8'), 'foreign');
  assert.deepEqual(readFileSync(dbPath + '.migration-runtime.json'), before);
});

test('truncating, deleting, or emptying the ledger after handover still blocks legacy downgrade', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-truncate-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const noopGate: HandoverGate = {
    verifyRetirement: async () => {},
    fenceDatabases: async () => {},
  };
  const host = await acquireHostAdmission(root, noopGate, true);
  host.release();
  writeFileSync(join(root, 'handover-reboot.sqlite'), '');
  const ledger = join(root, WRITER_ADMISSION_LEDGER_FILE);
  const marker = join(root, WRITER_ADMISSION_MARKER_FILE);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { version: 1, profile: root });
  assert.equal(isHostProfileAdopted(root), true);
  truncateSync(ledger, 0);
  assert.equal(lstatSync(ledger, { bigint: true }).size, 0n);
  assert.equal(isHostProfileAdopted(root), true);
  assert.throws(() => enterLegacyWriter(root), { code: 'HOST_PROFILE_ADOPTED' });
  await assert.rejects(acquireHostAdmission(root, noopGate, false), { code: 'HANDOVER_UNVERIFIED' });
  unlinkSync(ledger);
  assert.equal(isHostProfileAdopted(root), true);
  assert.throws(() => enterLegacyWriter(root), { code: 'HOST_PROFILE_ADOPTED' });
  await assert.rejects(acquireHostAdmission(root, noopGate, false), { code: 'HANDOVER_UNVERIFIED' });
  unlinkSync(ledger);
  const emptySchema = new DatabaseSync(ledger);
  emptySchema.exec('PRAGMA journal_mode=DELETE; CREATE TABLE scratch(x INTEGER); DROP TABLE scratch;');
  emptySchema.close();
  assert.ok(lstatSync(ledger, { bigint: true }).size >= 4096n);
  assert.equal(isHostProfileAdopted(root), true);
  assert.throws(() => enterLegacyWriter(root), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(acquireHostAdmission(root, noopGate, false), { code: 'HANDOVER_UNVERIFIED' });
  truncateSync(ledger, 0);
  writeFileSync(marker, '{"version":1,"profile":"/wrong/profile"}');
  assert.equal(isHostProfileAdopted(root), true);
  assert.throws(() => enterLegacyWriter(root), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(acquireHostAdmission(root, noopGate, false), { code: 'HANDOVER_UNVERIFIED' });
  writeFileSync(marker, 'not json');
  assert.equal(isHostProfileAdopted(root), true);
  assert.throws(() => enterLegacyWriter(root), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(acquireHostAdmission(root, noopGate, false), { code: 'HANDOVER_UNVERIFIED' });
  const externalMarker = join(root, 'external-marker.json');
  writeFileSync(externalMarker, JSON.stringify({ version: 1, profile: root }));
  unlinkSync(marker);
  let markerLinked = false;
  try {
    linkSync(externalMarker, marker);
    markerLinked = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code ?? '')) throw error;
  }
  if (markerLinked) {
    assert.equal(isHostProfileAdopted(root), true);
    assert.throws(() => enterLegacyWriter(root), { code: 'HANDOVER_UNVERIFIED' });
    await assert.rejects(acquireHostAdmission(root, noopGate, false), { code: 'HANDOVER_UNVERIFIED' });
    unlinkSync(marker);
  }
  let markerSymlinked = false;
  try {
    symlinkSync(externalMarker, marker, 'file');
    markerSymlinked = true;
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
  if (markerSymlinked) {
    assert.equal(isHostProfileAdopted(root), true);
    assert.throws(() => enterLegacyWriter(root), { code: 'HANDOVER_UNVERIFIED' });
    await assert.rejects(acquireHostAdmission(root, noopGate, false), { code: 'HANDOVER_UNVERIFIED' });
  }
});

test('a legacy zero-byte ledger without adoption marker or v2 manifest stays unadopted and enterable', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-legacy0b-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, WRITER_ADMISSION_LEDGER_FILE);
  const noopGate: HandoverGate = {
    verifyRetirement: async () => {},
    fenceDatabases: async () => {},
  };
  writeFileSync(ledger, '');
  assert.equal(lstatSync(ledger, { bigint: true }).size, 0n);
  assert.equal(isHostProfileAdopted(root), false);
  assert.deepEqual(readdirSync(root), [WRITER_ADMISSION_LEDGER_FILE]);
  const legacy = enterLegacyWriter(root);
  try {
    assert.equal(isHostProfileAdopted(root), false);
    assert.equal(lstatSync(ledger, { bigint: true }).size, 0n);
  } finally {
    legacy.release();
  }
  const passiveHost = await acquireHostAdmission(root, noopGate, false);
  try {
    assert.equal(passiveHost.admission, null);
    assert.equal(isHostProfileAdopted(root), false);
    assert.equal(lstatSync(ledger, { bigint: true }).size, 0n);
  } finally {
    passiveHost.release();
  }
  const adoptedHost = await acquireHostAdmission(root, noopGate, true);
  try {
    adoptedHost.admission!.assertCurrent();
    assert.equal(isHostProfileAdopted(root), true);
    assert.deepEqual(JSON.parse(readFileSync(join(root, WRITER_ADMISSION_MARKER_FILE), 'utf8')), { version: 1, profile: root });
  } finally {
    adoptedHost.release();
  }
});

test('interrupted ledger creation and leftover adoption marker temp files recover cleanly on retry', async t => {
  const noopGate: HandoverGate = {
    verifyRetirement: async () => {},
    fenceDatabases: async () => {},
  };
  const freshRoot = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-recover-fresh-')));
  t.after(() => rmSync(freshRoot, { recursive: true, force: true }));
  writeFileSync(join(freshRoot, WRITER_ADMISSION_LEDGER_FILE), '');
  writeFileSync(join(freshRoot, `.${WRITER_ADMISSION_MARKER_FILE}.99999-0123456789abcdef.tmp`), '{"partial":');
  assert.equal(isHostProfileAdopted(freshRoot), false);
  const legacy = enterLegacyWriter(freshRoot);
  legacy.release();
  const passive = await acquireHostAdmission(freshRoot, noopGate, false);
  assert.equal(passive.admission, null);
  passive.release();
  const promoted = await acquireHostAdmission(freshRoot, noopGate, true);
  try {
    promoted.admission!.assertCurrent();
    assert.equal(isHostProfileAdopted(freshRoot), true);
  } finally {
    promoted.release();
  }

  const pendingRoot = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-recover-pending-')));
  t.after(() => rmSync(pendingRoot, { recursive: true, force: true }));
  const ledger = join(pendingRoot, WRITER_ADMISSION_LEDGER_FILE);
  const pendingDb = new DatabaseSync(ledger);
  pendingDb.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL');
  pendingDb.exec('CREATE TABLE handover(minimum INTEGER NOT NULL, state TEXT NOT NULL, profile TEXT NOT NULL)');
  pendingDb.prepare("INSERT INTO handover VALUES(1, 'pending', ?)").run(pendingRoot);
  pendingDb.close();
  writeFileSync(join(pendingRoot, `.${WRITER_ADMISSION_MARKER_FILE}.88888-fedcba9876543210.tmp`), '{"partial":');
  assert.equal(isHostProfileAdopted(pendingRoot), true);
  assert.throws(() => enterLegacyWriter(pendingRoot), { code: 'HOST_PROFILE_ADOPTED' });
  const recovered = await acquireHostAdmission(pendingRoot, noopGate, true);
  try {
    recovered.admission!.assertCurrent();
    assert.deepEqual(JSON.parse(readFileSync(join(pendingRoot, WRITER_ADMISSION_MARKER_FILE), 'utf8')), {
      version: 1,
      profile: pendingRoot,
    });
  } finally {
    recovered.release();
  }
});

test('fresh profiles and failed reboot witnesses stay unadopted without creating a ledger', async t => {
  const { proof, profile, drizzle } = fixture(t);
  const ledger = join(profile, 'writer-admission.sqlite');
  assert.equal(isHostProfileAdopted(profile), false);
  assert.equal(lstatSync(ledger, { bigint: true, throwIfNoEntry: false }), undefined);
  const witness = join(profile, 'handover-reboot.sqlite');
  const witnessDb = new DatabaseSync(witness);
  witnessDb.exec('CREATE TABLE reboot(id INTEGER PRIMARY KEY)');
  witnessDb.close();
  assert.equal(isHostProfileAdopted(profile), false);
  assert.equal(lstatSync(ledger, { bigint: true, throwIfNoEntry: false }), undefined);
  await assert.rejects(admitHostProfile(profile, drizzle, {
    ...proof, verifyRetirement: async () => { throw new AdmissionError('WRITER_RESTART_REQUIRED'); },
  }), { code: 'WRITER_RESTART_REQUIRED' });
  assert.equal(isHostProfileAdopted(profile), false);
  const legacy = enterLegacyWriter(profile);
  try {
    assert.equal(isHostProfileAdopted(profile), false);
  } finally {
    legacy.release();
  }
});

test('a symlinked, hardlinked, or copied WAL ledger fails closed without creating sidecar files', t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-wal-profile-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-wal-outside-')));
  t.after(() => {
    rmSync(profile, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const externalWal = join(outside, 'external-wal.sqlite');
  const walDb = new DatabaseSync(externalWal);
  walDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE scratch(x INTEGER); DROP TABLE scratch;');
  walDb.close();
  for (const suffix of ['-wal', '-shm']) {
    rmSync(externalWal + suffix, { force: true });
  }
  assert.deepEqual(readdirSync(outside), ['external-wal.sqlite']);
  const ledger = join(profile, 'writer-admission.sqlite');
  let symlinkCreated = false;
  try {
    symlinkSync(externalWal, ledger, 'file');
    symlinkCreated = true;
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
  if (symlinkCreated) {
    assert.equal(isHostProfileAdopted(profile), true);
    assert.deepEqual(readdirSync(outside), ['external-wal.sqlite']);
    assert.throws(() => enterLegacyWriter(profile), { code: 'HANDOVER_UNVERIFIED' });
    assert.deepEqual(readdirSync(outside), ['external-wal.sqlite']);
    unlinkSync(ledger);
  }
  let hardlinkCreated = false;
  try {
    linkSync(externalWal, ledger);
    hardlinkCreated = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code ?? '')) throw error;
  }
  if (hardlinkCreated) {
    assert.equal(isHostProfileAdopted(profile), true);
    assert.deepEqual(readdirSync(outside), ['external-wal.sqlite']);
    assert.deepEqual(readdirSync(profile), ['writer-admission.sqlite']);
    assert.throws(() => enterLegacyWriter(profile), { code: 'HANDOVER_UNVERIFIED' });
    assert.deepEqual(readdirSync(outside), ['external-wal.sqlite']);
    assert.deepEqual(readdirSync(profile), ['writer-admission.sqlite']);
    unlinkSync(ledger);
  }
  copyFileSync(externalWal, ledger);
  assert.equal(isHostProfileAdopted(profile), true);
  assert.deepEqual(readdirSync(profile), ['writer-admission.sqlite']);
  assert.throws(() => enterLegacyWriter(profile), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(readdirSync(profile), ['writer-admission.sqlite']);
});

test('an unreadable profile directory fails closed in adoption and legacy entry checks', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, t => {
  const locked = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-eacces-')));
  t.after(() => {
    try { chmodSync(locked, 0o700); } catch {}
    rmSync(locked, { recursive: true, force: true });
  });
  chmodSync(locked, 0o000);
  assert.equal(isHostProfileAdopted(locked), true);
  assert.throws(() => enterLegacyWriter(locked), { code: 'HANDOVER_UNVERIFIED' });
});

test('same-process CJS re-entry during an ESM Host lease preserves the kernel exclusive lock', { timeout: 15_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-esm-cjs-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const noopGate: HandoverGate = {
    verifyRetirement: async () => {},
    fenceDatabases: async () => {},
  };
  const cjsGate = createRequire(import.meta.url)('@cindy/maker-core/handover-gate') as {
    isHostProfileAdopted: typeof isHostProfileAdopted;
    enterLegacyWriter: typeof enterLegacyWriter;
    acquireHostAdmission: typeof acquireHostAdmission;
  };
  assert.notEqual(cjsGate.enterLegacyWriter, enterLegacyWriter);
  const probeChild = async () => {
    const script = `
      import { acquireHostAdmission, enterLegacyWriter } from '@cindy/maker-core/handover-gate';
      const [profile] = process.argv.slice(1);
      const result = { legacy: 'ok', host: 'ok' };
      try {
        enterLegacyWriter(profile).release();
      } catch (error) {
        result.legacy = error?.code ?? String(error);
      }
      try {
        const occ = await acquireHostAdmission(profile, {
          verifyRetirement: async () => {},
          fenceDatabases: async () => {},
        }, true);
        occ.release();
      } catch (error) {
        result.host = error?.code ?? String(error);
      }
      process.send(result);
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, root], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const exited = once(child, 'exit');
    try {
      const [message] = await Promise.race([once(child, 'message'), exited]);
      await exited;
      return message as { legacy: string; host: string };
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
  };
  const host = await acquireHostAdmission(root, noopGate, true);
  try {
    assert.equal(cjsGate.isHostProfileAdopted(root), true);
    assert.throws(() => cjsGate.enterLegacyWriter(root), { code: 'WRITER_STILL_RUNNING' });
    await assert.rejects(cjsGate.acquireHostAdmission(root, noopGate, true), { code: 'WRITER_STILL_RUNNING' });
    await assert.rejects(cjsGate.acquireHostAdmission(root, noopGate, false), { code: 'WRITER_STILL_RUNNING' });
    assert.deepEqual(await probeChild(), {
      legacy: 'WRITER_STILL_RUNNING',
      host: 'WRITER_STILL_RUNNING',
    });
  } finally {
    host.release();
  }
  assert.deepEqual(await probeChild(), {
    legacy: 'HOST_PROFILE_ADOPTED',
    host: 'ok',
  });
});

test('in-place WAL overwrite while holding a zero-byte shared lease fails closed with zero sidecars', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-inplace-wal-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'writer-admission-inplace-src-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const noopGate: HandoverGate = {
    verifyRetirement: async () => {},
    fenceDatabases: async () => {},
  };
  const walSource = join(outside, 'empty-wal.sqlite');
  const walDb = new DatabaseSync(walSource);
  walDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE scratch(x INTEGER); DROP TABLE scratch;');
  walDb.close();
  const walBytes = readFileSync(walSource);
  const ledger = join(root, WRITER_ADMISSION_LEDGER_FILE);
  const legacy = enterLegacyWriter(root);
  try {
    const before = lstatSync(ledger, { bigint: true });
    assert.equal(before.size, 0n);
    writeFileSync(ledger, walBytes);
    const after = lstatSync(ledger, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.ok(after.size > 0n);
    assert.equal(isHostProfileAdopted(root), true);
    assert.deepEqual(readdirSync(root), [WRITER_ADMISSION_LEDGER_FILE]);
    assert.throws(() => enterLegacyWriter(root), { code: 'HANDOVER_UNVERIFIED' });
    await assert.rejects(acquireHostAdmission(root, noopGate, false), { code: 'HANDOVER_UNVERIFIED' });
    await assert.rejects(acquireHostAdmission(root, noopGate, true), { code: 'HANDOVER_UNVERIFIED' });
    assert.deepEqual(readdirSync(root), [WRITER_ADMISSION_LEDGER_FILE]);
  } finally {
    legacy.release();
  }
});


type FenceScenario = 'delete' | 'wal' | 'stale shm' | 'before lock' | 'after first check' | 'unlocked shm' | 'settings'
  | 'missing shm' | 'symlink' | 'hardlink' | 'replaced database' | 'nonempty wal';

function openWalInChild(file: string, kill: boolean) {
  const script = `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.prepare('SELECT body FROM messages').get();
    if (process.argv[2] === 'kill') process.kill(process.pid, 'SIGKILL');
    db.close();
  `;
  const result = spawnSync(process.execPath, ['-e', script, file, kill ? 'kill' : 'close'], { timeout: 5000 });
  assert.ifError(result.error);
  if (kill) assert.equal(result.signal, 'SIGKILL');
  else assert.equal(result.status, 0);
}

function changeDuringFence(scenario: FenceScenario, profile: string, database: string) {
  const shm = database + '-shm';
  if (scenario === 'missing shm' || scenario === 'symlink' || scenario === 'hardlink' || scenario === 'replaced database') {
    const file = scenario === 'replaced database' ? database : shm;
    const saved = join(profile, '..', 'original');
    renameSync(file, saved);
    if (scenario === 'missing shm') return () => renameSync(saved, file);
    if (scenario === 'symlink') symlinkSync(saved, file);
    if (scenario === 'hardlink') linkSync(saved, file);
    if (scenario === 'replaced database') copyFileSync(saved, file);
    return () => { unlinkSync(file); renameSync(saved, file); };
  }
  const added = scenario === 'unlocked shm' ? join(profile, 'cindy-foreign.db-shm')
    : scenario === 'settings' ? join(profile, 'settings.json') : undefined;
  if (added) {
    writeFileSync(added, 'changed');
    return () => unlinkSync(added);
  }
  if (scenario === 'nonempty wal') {
    const wal = database + '-wal';
    assert.equal(lstatSync(wal).size, 0);
    writeFileSync(wal, 'changed');
    return () => truncateSync(wal, 0);
  }
}

const fenceScenarios: FenceScenario[] = ['delete', 'wal', 'stale shm', 'before lock', 'after first check', 'unlocked shm',
  'settings', 'missing shm', 'symlink', 'hardlink', 'replaced database', 'nonempty wal'];
for (const scenario of fenceScenarios) {
  test('account fencing after one reboot: ' + scenario, { skip: process.platform !== 'darwin' }, async t => {
    const { profile, dbPath, drizzle } = fixture(t);
    const journal = scenario === 'delete' ? 'delete' : 'wal';
    const db = new DatabaseSync(dbPath);
    try {
      assert.equal(db.prepare('PRAGMA journal_mode=' + journal).get()?.journal_mode, journal);
      db.exec("CREATE TABLE messages(body TEXT); INSERT INTO messages VALUES ('saved before shutdown')");
    } finally { db.close(); }
    const bytes = readFileSync(dbPath);
    const canonical = realpathSync(dbPath);
    if (scenario === 'stale shm') {
      openWalInChild(dbPath, true);
      assert.ok(lstatSync(dbPath + '-shm').size > 0);
    }
    await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
    const original = await captureCutoverStartup(profile, true);
    assert.ok(original && !('linux' in original));
    const barrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
    let observed: LockedWalIndex | undefined;
    let invalidDatabaseRejected = false;
    let checks = 0;
    const attempt = async (snapshot: typeof original, checkpoint = false) => {
      const runtime = await openProductionCutover(profile, snapshot, barrier, async () => new Map());
      assert.ok(runtime?.cutover);
      try {
        const proof = runtime.cutover;
        const occupancy = await admitHostProfile(profile, drizzle, {
          ...proof,
          async verifyRetirement(root, held) {
            assert.ok(held);
            const second = ++checks === 2;
            assert.equal(Boolean(held(canonical)), second && journal === 'wal');
            observed = held;
            const restore = second && changeDuringFence(scenario, profile, dbPath);
            try {
              if (scenario === 'replaced database' && second) {
                try { held(canonical); } catch (error) {
                  invalidDatabaseRejected = error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED';
                }
              }
              const evidence = await proof.verifyRetirement(root, held);
              if (scenario === 'after first check' && !second) openWalInChild(dbPath, true);
              return evidence;
            } finally { if (restore) restore(); }
          },
        });
        try {
          occupancy.admission!.assertCurrent();
          if (checkpoint) {
            await runtime.checkpoint();
            await runtime.finishClean(occupancy.release);
          }
        } finally { occupancy.release(); }
      } finally { await runtime.release(); }
    };
    await assert.rejects(attempt(original), { code: 'WRITER_RESTART_REQUIRED' });
    if (scenario === 'before lock') openWalInChild(dbPath, true);
    checks = 0;
    const reboot = { ...original, boot: { ...original.boot, boot: bootNamed('next-boot') }, quietSinceBoot: true };
    const succeeds = ['delete', 'wal', 'stale shm'].includes(scenario);
    if (succeeds) await attempt(reboot, scenario === 'wal');
    else {
      const code = ['missing shm', 'symlink', 'hardlink', 'replaced database'].includes(scenario) ? 'HANDOVER_UNVERIFIED' : 'WRITER_RESTART_REQUIRED';
      await assert.rejects(attempt(reboot), { code });
    }
    assert.equal(checks, scenario === 'before lock' ? 1 : 2);
    assert.equal(observed?.(canonical), undefined);
    assert.equal(invalidDatabaseRejected, scenario === 'replaced database');
    if (scenario === 'wal') {
      checks = 0;
      const { registered, revision } = (await captureCutoverStartup(profile, true)) as typeof original;
      await attempt({ ...reboot, registered, revision });
      assert.equal(checks, 2);
      assert.equal(observed?.(canonical), undefined);
    }
    assert.deepEqual(readFileSync(dbPath), bytes);
    if (scenario !== 'before lock') {
      const ledger = new DatabaseSync(join(profile, WRITER_ADMISSION_LEDGER_FILE), { readOnly: true });
      try { assert.equal(ledger.prepare('SELECT state FROM handover').get()?.state, succeeds ? 'host' : 'pending'); }
      finally { ledger.close(); }
      assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
      if (!succeeds) {
        const expectedBoot = ['missing shm', 'symlink', 'hardlink', 'replaced database'].includes(scenario)
          ? original.boot.boot
          : reboot.boot.boot;
        const receipt = new DatabaseSync(join(profile, 'handover-reboot.sqlite'), { readOnly: true });
        try { assert.equal(receipt.prepare('SELECT boot FROM reboot').get()?.boot, expectedBoot); }
        finally { receipt.close(); }
      }
    }
  });
}

async function openMatrixBoot(profile: string, boot?: string) {
  const startup = await captureCutoverStartup(profile, true);
  assert.ok(startup && !('linux' in startup));
  const snapshot = boot ? { ...startup, boot: { ...startup.boot, boot: bootNamed(boot) }, quietSinceBoot: true } : startup;
  const barrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
  const runtime = await openProductionCutover(profile, snapshot, barrier, async () => new Map());
  assert.ok(runtime?.cutover);
  return runtime;
}

for (const mode of ['delete', 'wal', 'hot WAL']) {
  test('switchover matrix preserves committed messages through two boots: ' + mode,
    { skip: process.platform !== 'darwin' }, async t => {
      const { profile, dbPath, drizzle } = fixture(t);
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA journal_mode=' + (mode === 'delete' ? 'delete' : 'wal'));
        db.exec("CREATE TABLE messages(body TEXT); INSERT INTO messages VALUES ('archived')");
      } finally { db.close(); }
      const expected = ['archived'];
      if (mode === 'hot WAL') {
        const main = readFileSync(dbPath);
        const child = spawnSync(process.execPath, ['-e', [
          "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);",
          "db.exec(\"PRAGMA wal_autocheckpoint=0; INSERT INTO messages VALUES ('committed before crash')\");",
          "process.kill(process.pid, 'SIGKILL');",
        ].join('\n'), dbPath], { timeout: 5000 });
        assert.ifError(child.error);
        assert.equal(child.signal, 'SIGKILL');
        assert.deepEqual(readFileSync(dbPath), main);
        assert.ok(lstatSync(dbPath + '-wal').size > 32);
        assert.ok(lstatSync(dbPath + '-shm').size > 0);
        expected.push('committed before crash');
      }
      await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
      const start = async (boot?: string) => {
        const runtime = await openMatrixBoot(profile, boot);
        try {
          const host = await admitHostProfile(profile, drizzle, runtime.cutover);
          try {
            assert.ok(isHostProfileAdopted(profile));
            host.admission!.assertCurrent();
            await assert.rejects(admitHostProfile(profile, drizzle, runtime.cutover), { code: 'WRITER_STILL_RUNNING' });
            assert.throws(() => enterLegacyWriter(profile), { code: 'WRITER_STILL_RUNNING' });
            const reader = new DatabaseSync(dbPath, { readOnly: true });
            try {
              assert.deepEqual(reader.prepare('SELECT body FROM messages ORDER BY rowid').all().map(row => row.body), expected);
            } finally { reader.close(); }
            await runtime.checkpoint();
            await runtime.finishClean(host.release);
            assert.throws(() => host.admission!.assertCurrent());
          } finally { host.release(); }
        } finally { await runtime.release(); }
      };
      await assert.rejects(start(), { code: 'WRITER_RESTART_REQUIRED' });
      await start('matrix-second');
      await start('matrix-third');
      if (mode === 'wal') {
        const settings = join(profile, 'settings.json');
        writeFileSync(settings, '{"external":true}');
        await assert.rejects(start('matrix-fourth'), { code: 'WRITER_RESTART_REQUIRED' });
        assert.equal(readFileSync(settings, 'utf8'), '{"external":true}');
        assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
      }
    });
}

for (const journal of ['delete', 'wal']) {
  test('switchover matrix recovers a fenced account after Host power loss: ' + journal,
  { skip: process.platform !== 'darwin' }, async t => {
    const { profile, dbPath, drizzle, manifest } = fixture(t);
    const db = new DatabaseSync(dbPath);
    try { db.exec("PRAGMA journal_mode=" + journal + "; CREATE TABLE messages(body); INSERT INTO messages VALUES ('saved')"); }
    finally { db.close(); }
    await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
    const runtime = await openMatrixBoot(profile);
    try { await assert.rejects(admitHostProfile(profile, drizzle, runtime.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
    finally { await runtime.release(); }
    const child = spawnSync(process.execPath, ['--import', './src/loaders/test-region.mjs', '--import', 'tsx',
      '--import', './src/loaders/register-raw.mjs', '--input-type=module', '-e', `
        import { captureCutoverStartup, openProductionCutover } from './src/agent/production-cutover.ts';
        import { admitHostProfile } from './src/agent/handover-admission.ts';
        import { writeSync } from 'node:fs';
        const [profile, drizzle] = process.argv.slice(1);
        const first = await captureCutoverStartup(profile, true);
        const next = { ...first, boot: { ...first.boot, boot: '${bootNamed('before-power-loss')}' }, quietSinceBoot: true };
        const barrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
        const runtime = await openProductionCutover(profile, next, barrier, async () => new Map());
        let count = 0;
        await admitHostProfile(profile, drizzle, { ...runtime.cutover, async verifyRetirement(...args) {
          const result = await runtime.cutover.verifyRetirement(...args);
          if (++count === 2) { writeSync(1, 'final retirement verified'); process.kill(process.pid, 'SIGKILL'); }
          return result;
        } });
      `, profile, drizzle], { encoding: 'utf8', timeout: 15000, cwd: new URL('../../', import.meta.url) });
    assert.ifError(child.error);
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.match(child.stdout, /final retirement verified/);
    const ledger = new DatabaseSync(join(profile, WRITER_ADMISSION_LEDGER_FILE), { readOnly: true });
    try { assert.equal(ledger.prepare('SELECT state FROM handover').get()?.state, 'pending'); }
    finally { ledger.close(); }
    assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, 2);
    const indexSize = lstatSync(dbPath + '-shm', { throwIfNoEntry: false })?.size ?? 0;
    const walSize = lstatSync(dbPath + '-wal', { throwIfNoEntry: false })?.size ?? 0;
    assert.equal(indexSize > 0, journal === 'wal');
    t.diagnostic('Host killed after final retirement verification; pending ledger, v2 fence; shm=' + indexSize + ' wal=' + walSize);
    if (journal === 'wal') {
      const retry = await openMatrixBoot(profile, 'after-power-loss');
      try { await assert.rejects(admitHostProfile(profile, drizzle, retry.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
      finally { await retry.release(); }
      const witness = new DatabaseSync(join(profile, 'handover-reboot.sqlite'), { readOnly: true });
      try { assert.equal(witness.prepare('SELECT boot FROM reboot').get()?.boot, bootNamed('after-power-loss')); }
      finally { witness.close(); }
      assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
    }
    const next = await openMatrixBoot(profile, journal === 'wal' ? 'after-witness-refresh' : 'after-power-loss');
    try {
      const recovered = await admitHostProfile(profile, drizzle, next.cutover);
      try {
        recovered.admission!.assertCurrent();
        const messages = new DatabaseSync(dbPath, { readOnly: true });
        try { assert.equal(messages.prepare('SELECT body FROM messages').get()?.body, 'saved'); }
        finally { messages.close(); }
      } finally { recovered.release(); }
    } finally { await next.release(); }
  });
}

type CtimeFenceCase =
  | 'ctime-only'
  | 'two-dbs-one-ctime-only'
  | 'modified-before-lock'
  | 'mtime-changed-after-lock'
  | 'size-changed-after-lock'
  | 'mode-changed-during-lock';

for (const scenario of [
  'ctime-only',
  'two-dbs-one-ctime-only',
  'modified-before-lock',
  'mtime-changed-after-lock',
  'size-changed-after-lock',
  'mode-changed-during-lock',
] as const satisfies readonly CtimeFenceCase[]) {
  test('fenceDatabases ctime-only tolerance on first takeover: ' + scenario, { skip: process.platform !== 'darwin' }, async t => {
    const { profile, dbPath, drizzle } = fixture(t);
    chmodSync(dbPath, 0o644);
    const secondDb = join(profile, 'cindy-second-owner.db');
    if (scenario === 'two-dbs-one-ctime-only') {
      const extra = new DatabaseSync(secondDb);
      try {
        extra.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(body TEXT);");
      } finally { extra.close(); }
      chmodSync(secondDb, 0o644);
      prepareMigrationRuntimeManifest(secondDb, drizzle, 0);
    }
    const targetDb = realpathSync(scenario === 'two-dbs-one-ctime-only' ? secondDb : dbPath);
    await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
    const preflight = await openMatrixBoot(profile);
    try { await assert.rejects(admitHostProfile(profile, drizzle, preflight.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
    finally { await preflight.release(); }

    const beforeStat = lstatSync(targetDb, { bigint: true });
    const runtime = await openMatrixBoot(profile, 'next-boot-ctime-' + scenario);
    let ctimeBumped = false;
    let checks = 0;
    const origExec = Database.prototype.exec;
    const execMock = t.mock.method(Database.prototype, 'exec', function (this: Database.Database, sql: string) {
      const result = origExec.call(this, sql);
      if (sql === 'BEGIN IMMEDIATE' && this.name === targetDb && !ctimeBumped) {
        const mode = beforeStat.mode & 0o777n;
        const nextMode = scenario === 'mode-changed-during-lock' ? (mode === 0o600n ? 0o644 : 0o600) : Number(mode);
        chmodSync(targetDb, nextMode);
        const afterStat = lstatSync(targetDb, { bigint: true });
        assert.notEqual(afterStat.ctimeNs, beforeStat.ctimeNs);
        ctimeBumped = true;
      }
      return result;
    });
    const shouldSucceed = scenario === 'ctime-only' || scenario === 'two-dbs-one-ctime-only';
    try {
      const cutover = {
        ...runtime.cutover,
        async verifyRetirement(...args: Parameters<typeof runtime.cutover.verifyRetirement>) {
          checks += 1;
          if (checks === 2) {
            if (scenario === 'mtime-changed-after-lock') {
              const now = new Date(Date.now() + 60_000);
              utimesSync(targetDb, now, now);
            }
            if (scenario === 'size-changed-after-lock') {
              appendFileSync(targetDb, Buffer.alloc(4096));
            }
          }
          const evidence = await runtime.cutover.verifyRetirement(...args);
          if (checks === 1 && scenario === 'modified-before-lock') {
            const writer = new DatabaseSync(targetDb);
            try { writer.exec("CREATE TABLE IF NOT EXISTS probe(x); INSERT INTO probe VALUES(1);"); }
            finally { writer.close(); }
          }
          return evidence;
        },
      };
      if (shouldSucceed) {
        const occupancy = await admitHostProfile(profile, drizzle, cutover);
        try {
          occupancy.admission!.assertCurrent();
        } finally { occupancy.release(); }
        const ledger = new DatabaseSync(join(profile, WRITER_ADMISSION_LEDGER_FILE), { readOnly: true });
        try { assert.equal(ledger.prepare('SELECT state FROM handover').get()?.state, 'host'); }
        finally { ledger.close(); }
      } else {
        await assert.rejects(admitHostProfile(profile, drizzle, cutover), {
          code: 'WRITER_RESTART_REQUIRED',
          reason: 'recheck-fingerprint',
        });
      }
      assert.equal(ctimeBumped, true);
      assert.equal(checks, 2);
    } finally {
      execMock.mock.restore();
      await runtime.release();
    }
  });
}
