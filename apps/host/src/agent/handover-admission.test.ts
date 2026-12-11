import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, enterLegacyWriter, type HandoverGate } from '@cindy/maker-core/handover-gate';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { admitHostProfile } from './handover-admission.js';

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
  ] as const) {
    await assert.rejects(admitHostProfile(profile, drizzle, {
      ...proof, verifyRetirement: async root => ({ ...await proof.verifyRetirement(root), ...extra }),
    }), { code });
    assert.deepEqual(readFileSync(manifest), before);
  }
});
