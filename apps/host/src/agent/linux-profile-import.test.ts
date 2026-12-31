import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { existsSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { acquireHostAdmission, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { admitHostProfile } from './handover-admission.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { linuxCutoverPaths, linuxDesktopTarget, publishLinuxRetirement } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { openLinuxCutover } from './linux-production-cutover.js';
import { importLinuxProfileOnce } from './linux-profile-import.js';

test('a private import publishes only the source snapshot and retains foreign target data', { skip: process.platform !== 'linux' }, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'writer-admission-import-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = join(root, 'legacy');
  const target = join(root, 'CindyHost', 'global');
  await fs.mkdir(source);
  await fs.mkdir(target, { recursive: true });
  await fs.mkdir(join(source, '.dev-instances'));
  await fs.writeFile(join(source, '.dev-instances', '42.json'), 'stale');
  await fs.mkdir(join(source, 'plugins'));
  await fs.writeFile(join(source, 'plugins', 'installed'), 'approved');
  await fs.writeFile(join(source, 'test.db'), 'fixture');
  await fs.writeFile(join(target, 'keep'), 'existing user data');
  const run = () => importLinuxProfileOnce(source, target, () => {});
  await assert.rejects(run(), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(await fs.readFile(join(target, 'keep'), 'utf8'), 'existing user data');
  await fs.unlink(join(target, 'keep'));
  await fs.symlink(root, join(source, 'escape'));
  await assert.rejects(run(), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(await fs.readdir(target), []);
  await fs.unlink(join(source, 'escape'));
  let published = false;
  await assert.rejects(importLinuxProfileOnce(source, target, () => {
    if (published) throw Error('handover held');
    published = existsSync(join(target, 'plugins'));
  }), /handover held/);
  await run();
  await fs.writeFile(join(source, 'test.db'), 'separate generation');
  await run();
  assert.equal(await fs.readFile(join(target, 'test.db'), 'utf8'), 'fixture');
  assert.equal(await fs.readFile(join(target, 'plugins', 'installed'), 'utf8'), 'approved');
  assert.equal(await fs.readFile(join(source, '.dev-instances', '42.json'), 'utf8'), 'stale');
  await assert.rejects(fs.stat(join(target, '.dev-instances')), { code: 'ENOENT' });
});

for (const change of ['staged bytes', 'published bytes', 'missing child', 'extra child', 'extra account database']) {
  test('interrupted import preserves both locations and rejects ' + change, { skip: process.platform !== 'linux' }, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'writer-admission-recovery-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = join(root, 'legacy');
    const target = join(root, 'target');
    await fs.mkdir(target);
    for (const group of ['a', 'b']) {
      await fs.mkdir(join(source, group), { recursive: true });
      await fs.writeFile(join(source, group, 'settings'), 'original');
    }
    await assert.rejects(importLinuxProfileOnce(source, target, () => {
      if (existsSync(join(target, 'a'))) throw Error('interrupted');
    }), /interrupted/);
    const stage = join(root, JSON.parse(await fs.readFile(join(target, '.host-profile-import'), 'utf8')).stage);
    const staged = join(stage, 'b', 'settings');
    const published = join(target, 'a', 'settings');
    if (change === 'staged bytes') await fs.writeFile(staged, 'modified');
    if (change === 'published bytes') await fs.writeFile(published, 'modified');
    if (change === 'missing child') await fs.unlink(published);
    if (change === 'extra child') await fs.writeFile(join(stage, 'b', 'other'), 'extra');
    if (change === 'extra account database') await fs.writeFile(join(target, 'cindy-foreign.db'), 'keep');
    await assert.rejects(importLinuxProfileOnce(source, target, () => {}), { code: 'HANDOVER_UNVERIFIED' });
    assert.equal(existsSync(join(target, 'b')), false);
    assert.equal(await fs.readFile(staged, 'utf8'), change === 'staged bytes' ? 'modified' : 'original');
    if (change === 'extra account database') assert.equal(await fs.readFile(join(target, 'cindy-foreign.db'), 'utf8'), 'keep');
  });
}

test('an external hard link in the source is refused before publication', { skip: process.platform !== 'linux' }, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'writer-admission-links-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = join(root, 'legacy');
  const target = join(root, 'target');
  await fs.mkdir(source);
  await fs.mkdir(target);
  const external = join(root, 'other-profile');
  await fs.writeFile(external, 'private');
  await fs.link(external, join(source, 'settings.json'));
  await assert.rejects(importLinuxProfileOnce(source, target, () => {}), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(await fs.readdir(target), []);
  assert.equal(await fs.readFile(external, 'utf8'), 'private');
});

for (const interruption of ['second retirement check', 'before sidecar rename', 'after sidecar rename']) {
  test('explicit Host retry after ' + interruption + ' admits only its own sidecar', { skip: process.platform !== 'linux' }, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'writer-admission-fence-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const oldRoot = process.env.CINDY_HOST_APP_DATA_DIR;
    process.env.CINDY_HOST_APP_DATA_DIR = root;
    t.after(() => {
      if (oldRoot === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = oldRoot;
    });
    const source = join(root, 'legacy');
    const target = join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
    const drizzle = join(root, 'drizzle');
    for (const path of [source, target, drizzle]) await fs.mkdir(path, { recursive: true });
    await fs.writeFile(join(drizzle, '0000_test.sql'), 'SELECT 1');
    const name = 'cindy-owner.db';
    const database = new DatabaseSync(join(source, name));
    database.exec('CREATE TABLE data(value)');
    database.close();
    const hasOriginal = interruption === 'second retirement check';
    if (hasOriginal) prepareMigrationRuntimeManifest(join(source, name), drizzle, -1);
    const sidecar = join(target, name + '.migration-runtime.json');
    let stopped = false;
    let checks = 0;
    const attempt = () => admitHostProfile(target, drizzle, {
      target, importSource: source,
      assertCurrent() {},
      prepareProfile: () => importLinuxProfileOnce(source, target, () => {
        const marker = join(target, '.host-profile-import');
        if (stopped || hasOriginal || !existsSync(marker) || !JSON.parse(readFileSync(marker, 'utf8')).pendingFence) return;
        if (existsSync(sidecar) === (interruption === 'after sidecar rename')) {
          stopped = true;
          throw Error('interrupted during publication');
        }
      }),
      async verifyRetirement(profile) {
        if (++checks === 2 && hasOriginal) {
          stopped = true;
          throw Error('interrupted after fence');
        }
        return { profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
      },
    });
    await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
    assert.equal(stopped, true);
    const ledger = () => {
      const db = new DatabaseSync(join(target, 'writer-admission.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT state FROM handover').get()?.state; } finally { db.close(); }
    };
    assert.equal(ledger(), 'pending');
    if (interruption !== 'before sidecar rename') {
      const bytes = await fs.readFile(sidecar);
      assert.equal(JSON.parse(bytes.toString()).version, 2);
      await fs.rename(sidecar, join(root, 'saved'));
      await fs.writeFile(sidecar, bytes);
      await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
      assert.equal(ledger(), 'pending');
      await fs.rename(join(root, 'saved'), sidecar);
      await fs.appendFile(sidecar, ' ');
      await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
      await fs.writeFile(sidecar, bytes);
    } else assert.equal(existsSync(sidecar), false);
    const result = await attempt();
    try { result.admission!.assertCurrent(); } finally { result.release(); }
    assert.equal(ledger(), 'host');
    assert.equal(JSON.parse(await fs.readFile(sidecar, 'utf8')).version, 2);
    assert.equal(existsSync(join(source, name + '.migration-runtime.json')), hasOriginal);
  });
}

for (const interrupted of ['Host', 'Desktop']) {
  test('WAL recovery after ' + interrupted + ' SIGKILL preserves committed messages', { skip: process.platform !== 'linux' }, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'writer-admission-wal-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = join(root, 'legacy');
    const target = join(root, 'CindyHost', 'global');
    const drizzle = join(root, 'drizzle');
    const dbName = 'cindy-owner.db';
    const dbPath = join(target, dbName);
    const oldEnv = { root: process.env.CINDY_HOST_APP_DATA_DIR, region: process.env.CINDY_HOST_REGION };
    process.env.CINDY_HOST_APP_DATA_DIR = root;
    process.env.CINDY_HOST_REGION = 'global';
    t.after(() => {
      for (const [key, value] of [['CINDY_HOST_APP_DATA_DIR', oldEnv.root], ['CINDY_HOST_REGION', oldEnv.region]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    for (const dir of [source, target, drizzle]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(drizzle, '0000_test.sql'), 'SELECT 1');
    const db = new DatabaseSync(join(source, dbName));
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(text); INSERT INTO messages VALUES ('original')");
    db.close();
    const helper = fileURLToPath(new URL('../test-support/import-wal-process.ts', import.meta.url));
    const loaderArgs = process.execArgv.flatMap((value, i, args) => value === '--import' ? [value, args[i + 1]] : []);
    await assert.rejects(promisify(execFile)(process.execPath, [...loaderArgs, helper, root, interrupted.toLowerCase()],
      { timeout: 20_000 }), { signal: 'SIGKILL' });
    let stop = interrupted === 'Desktop';
    let checks = 0;
    const attempt = () => admitHostProfile(target, drizzle, {
      target, importSource: source, assertCurrent() {},
      prepareProfile: () => importLinuxProfileOnce(source, target, () => {}),
      async verifyRetirement(profile) {
        if (++checks === 2 && stop) throw Error('interrupted after checkpoint');
        return { profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
      },
    });
    if (stop) {
      assert.ok((await fs.stat(join(source, dbName + '-wal'))).size > 0);
      await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
      assert.equal(checks, 2);
      stop = false;
    } else {
      assert.ok((await fs.stat(dbPath + '-shm')).size > 0);
      assert.equal((await fs.stat(dbPath + '-wal')).size, 0);
      await fs.writeFile(dbPath + '-wal', 'unknown');
      await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
      assert.equal(await fs.readFile(dbPath + '-wal', 'utf8'), 'unknown');
      await fs.truncate(dbPath + '-wal', 0);
    }
    await fs.rename(dbPath, join(root, 'saved'));
    await fs.copyFile(join(root, 'saved'), dbPath);
    await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
    await fs.rename(join(root, 'saved'), dbPath);
    const bytes = await fs.readFile(dbPath);
    await fs.appendFile(dbPath, 'changed');
    await assert.rejects(attempt(), { code: 'HANDOVER_UNVERIFIED' });
    await fs.writeFile(dbPath, bytes);
    const occupancy = await attempt();
    try { occupancy.admission!.assertCurrent(); } finally { occupancy.release(); }
    const read = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.deepEqual(read.prepare('SELECT text FROM messages ORDER BY rowid').all().map(row => row.text),
        interrupted === 'Host' ? ['original'] : ['original', 'committed in WAL']);
      if (interrupted === 'Desktop') assert.equal(read.prepare('SELECT length(data) AS size FROM attachments').get()?.size, 65536);
    } finally { read.close(); }
    const receipt = JSON.parse(await fs.readFile(join(target, '.host-profile-import'), 'utf8'));
    assert.equal(receipt.entries.some((entry: { name: string }) => /-(wal|shm)$/.test(entry.name)), false);
    if (interrupted === 'Desktop') assert.ok((await fs.stat(join(source, dbName + '-wal'))).size > 0);
  });
}

test('an adopted source is refused on first import, resume, and finish while a target adoption marker is allowed', { skip: process.platform !== 'linux' }, async t => {
  const noopGate = {
    verifyRetirement: async () => {},
    fenceDatabases: async () => {},
  };
  for (const withBusinessFile of [false, true]) {
    const root = await fs.mkdtemp(join(tmpdir(), 'writer-admission-adopted-source-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = join(root, 'legacy');
    const target = join(root, 'target');
    await fs.mkdir(source);
    await fs.mkdir(target);
    if (withBusinessFile) await fs.writeFile(join(source, 'settings.json'), '{"ok":true}');
    const adopted = await acquireHostAdmission(source, noopGate, true);
    adopted.release();
    await assert.rejects(importLinuxProfileOnce(source, target, () => {}), { code: 'HANDOVER_UNVERIFIED' });
    assert.deepEqual(await fs.readdir(target), []);
  }

  const resumeRoot = await fs.mkdtemp(join(tmpdir(), 'writer-admission-adopted-resume-'));
  t.after(() => fs.rm(resumeRoot, { recursive: true, force: true }));
  const resumeSource = join(resumeRoot, 'legacy');
  const resumeTarget = join(resumeRoot, 'target');
  await fs.mkdir(resumeTarget);
  for (const group of ['a', 'b']) {
    await fs.mkdir(join(resumeSource, group), { recursive: true });
    await fs.writeFile(join(resumeSource, group, 'settings'), 'original');
  }
  await assert.rejects(importLinuxProfileOnce(resumeSource, resumeTarget, () => {
    if (existsSync(join(resumeTarget, 'a'))) throw Error('interrupted');
  }), /interrupted/);
  const resumeAdopted = await acquireHostAdmission(resumeSource, noopGate, true);
  resumeAdopted.release();
  await assert.rejects(importLinuxProfileOnce(resumeSource, resumeTarget, () => {}), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(existsSync(join(resumeTarget, 'b')), false);

  const finishRoot = await fs.mkdtemp(join(tmpdir(), 'writer-admission-adopted-finish-'));
  t.after(() => fs.rm(finishRoot, { recursive: true, force: true }));
  const finishSource = join(finishRoot, 'legacy');
  const finishTarget = join(finishRoot, 'target');
  await fs.mkdir(finishSource);
  await fs.mkdir(finishTarget);
  await fs.writeFile(join(finishSource, 'settings.json'), '{"ok":true}');
  const canonicalTarget = await fs.realpath(finishTarget);
  await fs.writeFile(join(finishTarget, WRITER_ADMISSION_MARKER_FILE), JSON.stringify({ version: 1, profile: canonicalTarget }));
  await fs.writeFile(join(finishTarget, `.${WRITER_ADMISSION_MARKER_FILE}.12345-0123456789abcdef.tmp`), '{"partial":');
  const imported = await importLinuxProfileOnce(finishSource, finishTarget, () => {});
  assert.equal(await fs.readFile(join(finishTarget, 'settings.json'), 'utf8'), '{"ok":true}');
  const lateAdopted = await acquireHostAdmission(finishSource, noopGate, true);
  lateAdopted.release();
  assert.throws(() => imported.finish(), { code: 'HANDOVER_UNVERIFIED' });

  const cleanRoot = await fs.mkdtemp(join(tmpdir(), 'writer-admission-target-marker-'));
  t.after(() => fs.rm(cleanRoot, { recursive: true, force: true }));
  const cleanSource = join(cleanRoot, 'legacy');
  const cleanTarget = join(cleanRoot, 'target');
  await fs.mkdir(cleanSource);
  await fs.mkdir(cleanTarget);
  await fs.writeFile(join(cleanSource, 'settings.json'), '{"fresh":true}');
  const canonicalCleanTarget = await fs.realpath(cleanTarget);
  await fs.writeFile(join(cleanTarget, WRITER_ADMISSION_MARKER_FILE), JSON.stringify({ version: 1, profile: canonicalCleanTarget }));
  const okImport = await importLinuxProfileOnce(cleanSource, cleanTarget, () => {});
  okImport.finish();
  assert.equal(await fs.readFile(join(cleanTarget, 'settings.json'), 'utf8'), '{"fresh":true}');
  assert.deepEqual(JSON.parse(await fs.readFile(join(cleanTarget, WRITER_ADMISSION_MARKER_FILE), 'utf8')), {
    version: 1,
    profile: canonicalCleanTarget,
  });

  const mvRoot = await fs.mkdtemp(join(tmpdir(), 'writer-admission-pre-mv-'));
  t.after(() => fs.rm(mvRoot, { recursive: true, force: true }));
  const mvSource = join(mvRoot, 'legacy');
  const mvTarget = join(mvRoot, 'target');
  await fs.mkdir(mvSource);
  await fs.mkdir(mvTarget);
  await fs.writeFile(join(mvSource, 'settings.json'), '{"ok":true}');
  const canonicalMvSource = await fs.realpath(mvSource);
  let afterRecordChecks = 0;
  let mvAdopted = false;
  await assert.rejects(importLinuxProfileOnce(mvSource, mvTarget, () => {
    if (!existsSync(join(mvTarget, '.host-profile-import'))) return;
    afterRecordChecks += 1;
    if (afterRecordChecks === 5 && !mvAdopted) {
      mvAdopted = true;
      writeFileSync(join(mvSource, WRITER_ADMISSION_MARKER_FILE), JSON.stringify({ version: 1, profile: canonicalMvSource }));
    }
  }), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(mvAdopted, true);
  assert.equal(existsSync(join(mvTarget, 'settings.json')), false);

  const manifestRoot = await fs.mkdtemp(join(tmpdir(), 'writer-admission-pre-manifest-'));
  t.after(() => fs.rm(manifestRoot, { recursive: true, force: true }));
  const manifestSource = join(manifestRoot, 'legacy');
  const manifestTarget = join(manifestRoot, 'target');
  await fs.mkdir(manifestSource);
  await fs.mkdir(manifestTarget);
  const sourceAccount = join(manifestSource, 'cindy-owner.db');
  const accountDb = new DatabaseSync(sourceAccount);
  accountDb.exec('CREATE TABLE data(value)');
  accountDb.close();
  const canonicalManifestSource = await fs.realpath(manifestSource);
  let inPublishManifest = false;
  let manifestAdopted = false;
  const publishedImport = await importLinuxProfileOnce(manifestSource, manifestTarget, () => {
    if (!inPublishManifest || manifestAdopted) return;
    const receipt = JSON.parse(readFileSync(join(manifestTarget, '.host-profile-import'), 'utf8'));
    if (receipt.pendingFence) {
      manifestAdopted = true;
      writeFileSync(join(manifestSource, WRITER_ADMISSION_MARKER_FILE), JSON.stringify({
        version: 1,
        profile: canonicalManifestSource,
      }));
    }
  });
  inPublishManifest = true;
  assert.throws(() => publishedImport.publishManifest(join(manifestTarget, 'cindy-owner.db'), {
    version: 2,
    legacyBaselineVersion: 0,
    migrations: [],
  }), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(manifestAdopted, true);
  assert.equal(existsSync(join(manifestTarget, 'cindy-owner.db.migration-runtime.json')), false);
});

for (const storage of ['account', 'settings']) {
  test('switchover matrix resumes the independent import and fences old registration: ' + storage, {
    skip: process.platform !== 'linux' || process.getuid?.() === 0,
  }, async t => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'cutover-retry-')));
    const paths = linuxCutoverPaths(root, process.env.CINDY_HOST_REGION || 'global');
    const registry = join(paths.source, '.dev-instances');
    const original = process.env.CINDY_HOST_APP_DATA_DIR;
    process.env.CINDY_HOST_APP_DATA_DIR = root;
    t.after(async () => {
      if (original === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = original;
      await fs.chmod(registry, 0o700);
      await fs.rm(root, { recursive: true, force: true });
    });
    const drizzle = join(root, 'drizzle');
    await fs.mkdir(drizzle);
    await fs.writeFile(join(drizzle, '0000_test.sql'), 'SELECT 1');
    await fs.mkdir(registry, { recursive: true, mode: 0o700 });
    const name = storage === 'account' ? 'cindy-history.db' : 'settings.json';
    const sourceFile = join(paths.source, name);
    if (storage === 'account') {
      const db = new DatabaseSync(sourceFile);
      try { db.exec("PRAGMA journal_mode=WAL; CREATE TABLE history(message); INSERT INTO history VALUES ('from Desktop')"); }
      finally { db.close(); }
    } else await fs.writeFile(sourceFile, JSON.stringify(['from Desktop']));
    const source = await fs.readFile(join(paths.source, name));
    publishLinuxRetirement(paths, paths.source, 'linux:01234567-89ab-4cde-8123-0123456789ab', 'local-v1', 1);
    const startNs = (await fs.stat(registry, { bigint: true })).mtimeNs + 1n;
    const clock = async () => ({ startNs, boot: 'linux:recovery' });
    const first = await openLinuxCutover(paths, clock);
    let published = false;
    try {
      await assert.rejects(admitHostProfile(paths.target, drizzle, { ...first.cutover, async prepareProfile(target) {
        await first.cutover.prepareProfile!(target);
        published = true;
        throw Object.assign(Error('interrupted after publication'), { code: 'ENOSPC' });
      } }), { code: 'HANDOVER_UNVERIFIED' });
    } finally { first.release(); }
    assert.equal(published, true);
    assert.throws(() => linuxDesktopTarget(paths, paths.source), { code: 'WRITER_RESTART_REQUIRED' });
    const target = join(paths.target, name);
    const id = (await fs.lstat(target, { bigint: true })).ino;
    assert.notEqual(id, (await fs.lstat(join(paths.source, name), { bigint: true })).ino);
    for (const messages of [['from Desktop'], ['from Desktop', 'from Host']]) {
      const next = await openLinuxCutover(paths, clock);
      try {
        const host = await admitHostProfile(paths.target, drizzle, next.cutover);
        try {
          host.admission!.assertCurrent();
          assert.equal(linuxDesktopTarget(paths, paths.source), paths.target);
          await assert.rejects(fs.writeFile(join(registry, 'old.json.tmp'), '{}', { flag: 'wx' }), { code: 'EACCES' });
          if (storage === 'account') {
            const db = new DatabaseSync(target);
            try {
              assert.deepEqual(db.prepare('SELECT message FROM history ORDER BY rowid').all().map(row => row.message), messages);
              if (messages.length === 1) db.exec("INSERT INTO history VALUES('from Host')");
            } finally { db.close(); }
          } else {
            assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), messages);
            if (messages.length === 1) await fs.writeFile(target, JSON.stringify([...messages, 'from Host']));
          }
        } finally { host.release(); }
      } finally { next.release(); }
      assert.equal((await fs.lstat(target, { bigint: true })).ino, id);
      assert.deepEqual(await fs.readFile(join(paths.source, name)), source);
    }
  });
}

for (const damage of ['escaped link', 'corrupt WAL', 'unreadable file']) {
  test('switchover matrix rejects a damaged Linux source before publication: ' + damage, {
    skip: process.platform !== 'linux' || process.getuid?.() === 0,
  }, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'cutover-damaged-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = join(root, 'old'), target = join(root, 'new');
    await fs.mkdir(source);
    await fs.mkdir(target);
    const outside = join(root, 'outside');
    await fs.writeFile(outside, 'external bytes');
    const file = join(source, 'cindy-old.db');
    const db = new DatabaseSync(file);
    try { db.exec("PRAGMA journal_mode=WAL; CREATE TABLE history(message)"); } finally { db.close(); }
    const bytes = await fs.readFile(file);
    if (damage === 'escaped link') await fs.symlink('../outside', join(source, 'attachment'));
    if (damage === 'unreadable file') await fs.writeFile(join(source, 'attachment'), 'protected', { mode: 0 });
    if (damage === 'corrupt WAL') await fs.writeFile(file + '-wal', 'damaged committed WAL');
    await assert.rejects(importLinuxProfileOnce(source, target, () => {}), {
      code: damage === 'unreadable file' ? 'EACCES' : 'HANDOVER_UNVERIFIED',
    });
    assert.deepEqual(await fs.readdir(target), []);
    assert.deepEqual(await fs.readFile(file), bytes);
    assert.equal(await fs.readFile(outside, 'utf8'), 'external bytes');
    if (damage === 'corrupt WAL') assert.equal(await fs.readFile(file + '-wal', 'utf8'), 'damaged committed WAL');
  });
}

test('Linux import allows nested symlinks inside cindy-versions/versions/<id>/runtime while still rejecting links elsewhere in cindy-versions', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'cutover-linux-custom-versions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const target = join(root, 'target');
  await fs.mkdir(source, { recursive: true, mode: 0o700 });
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  await fs.writeFile(join(source, 'settings.json'), '{"ok":true}\n');
  const versionId = randomUUID();
  const frameworks = join(source, 'cindy-versions', 'versions', versionId, 'runtime', 'Cindy.app', 'Contents', 'Frameworks');
  await fs.mkdir(join(frameworks, 'A'), { recursive: true, mode: 0o700 });
  await fs.symlink('A', join(frameworks, 'Current'));
  await fs.writeFile(join(source, 'cindy-versions', 'versions', versionId, 'version.json'), '{"id":"' + versionId + '"}\n');
  await fs.writeFile(join(source, 'cindy-versions', 'selected.json'), '{"id":"original"}\n');

  const imported = await importLinuxProfileOnce(source, target, () => {});
  imported.finish();
  assert.equal(await fs.readFile(join(target, 'settings.json'), 'utf8'), '{"ok":true}\n');
  await assert.rejects(fs.lstat(join(target, 'cindy-versions')), { code: 'ENOENT' });
  assert.equal(await fs.readlink(join(frameworks, 'Current')), 'A');

  const outside = join(root, 'outside-dir');
  await fs.mkdir(outside, { recursive: true, mode: 0o700 });
  const tamperedCases: Array<(dir: string) => Promise<void>> = [
    async dir => { await fs.symlink(outside, join(dir, 'cindy-versions')); },
    async dir => {
      await fs.mkdir(join(dir, 'cindy-versions'), { recursive: true });
      await fs.symlink(outside, join(dir, 'cindy-versions', 'versions'));
    },
    async dir => {
      await fs.mkdir(join(dir, 'cindy-versions', 'versions', randomUUID()), { recursive: true });
      const id = (await fs.readdir(join(dir, 'cindy-versions', 'versions')))[0];
      await fs.symlink(outside, join(dir, 'cindy-versions', 'versions', id, 'runtime'));
    },
    async dir => {
      await fs.mkdir(join(dir, 'cindy-versions'), { recursive: true });
      const decoy = join(dir, 'decoy.json');
      await fs.writeFile(decoy, '{"id":"original"}\n');
      await fs.link(decoy, join(dir, 'cindy-versions', 'selected.json'));
    },
  ];
  for (const tamper of tamperedCases) {
    const badSource = join(root, 'bad-src-' + randomUUID());
    const badTarget = join(root, 'bad-dst-' + randomUUID());
    await fs.mkdir(badSource, { recursive: true, mode: 0o700 });
    await fs.mkdir(badTarget, { recursive: true, mode: 0o700 });
    await tamper(badSource);
    await assert.rejects(importLinuxProfileOnce(badSource, badTarget, () => {}), { code: 'HANDOVER_UNVERIFIED' });
  }
});

test('Linux import preserves allowed profile links, skips managed plugin/codex links, and rejects link tampering across resume', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'cutover-linux-profile-links-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const source = join(root, 'source');
  const target = join(root, 'target');
  const outside = join(root, 'outside');
  const owner = join(source, 'owners', 'owner-a');
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.HOME = home;
  delete process.env.CODEX_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  });

  await fs.mkdir(join(home, '.codex'), { recursive: true, mode: 0o700 });
  await fs.mkdir(outside, { recursive: true, mode: 0o700 });
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  await fs.writeFile(join(home, '.codex', 'auth.json'), '{"ok":true}');
  await fs.writeFile(join(outside, 'external.txt'), 'external');

  await fs.mkdir(join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules', '.bin'), { recursive: true });
  await fs.mkdir(join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'tool'), { recursive: true });
  await fs.writeFile(join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'tool', 'cli.js'), 'cli');
  await fs.symlink('../tool/cli.js', join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules', '.bin', 'tool'));
  await fs.symlink(join(outside, 'gone', 'pkg'), join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'removed'));
  await fs.symlink(join(source, 'owners', 'owner-a', 'dialogues', 'gone', 'item'), join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'internal-gone'));
  await fs.symlink(source + '-sibling/file', join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'sibling-prefix'));
  await fs.symlink(join(source, 'owners', '..', '..', 'outside', 'external.txt'), join(owner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'dotdot-escape'));
  await fs.mkdir(join(owner, 'bots', 'bot-a'), { recursive: true });
  await fs.symlink(outside, join(owner, 'bots', 'bot-a', 'workspace'));
  await fs.mkdir(join(owner, 'bots', 'bot-b', 'workspace', '.venv', 'bin'), { recursive: true });
  await fs.writeFile(join(owner, 'bots', 'bot-b', 'workspace', 'shared.txt'), 'copied-data');
  await fs.symlink('/usr/bin/python3', join(owner, 'bots', 'bot-b', 'workspace', '.venv', 'bin', 'python3'));
  await fs.mkdir(join(owner, 'bots', 'bot-c'), { recursive: true });
  await fs.symlink(join(source, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace'), join(owner, 'bots', 'bot-c', 'workspace'));
  await fs.mkdir(join(owner, 'bots', 'bot-c', 'skills', 's1'), { recursive: true });
  await fs.symlink(join(source, 'owners', 'owner-a', 'bots', 'bot-a', '..', 'bot-b', 'workspace', 'shared.txt'), join(owner, 'bots', 'bot-c', 'skills', 's1', 'shared.txt'));

  const approvedSkill = join(owner, 'ghost-install-state', 'skill-snapshots', 'helper', 'rev-1', 'skills', 'guide');
  await fs.mkdir(approvedSkill, { recursive: true });
  await fs.writeFile(join(approvedSkill, 'SKILL.md'), '# guide\n');
  await fs.mkdir(join(owner, 'ghost-install-state', 'agent-skills', 'skills'), { recursive: true });
  await fs.symlink(approvedSkill, join(owner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide'));

  await fs.mkdir(join(source, 'codex-home', 'tmp'), { recursive: true });
  await fs.symlink(join(home, '.codex', 'auth.json'), join(source, 'codex-home', 'auth.json'));
  await fs.symlink('../gone-tmp', join(source, 'codex-home', 'tmp', 'ephemeral'));
  await fs.symlink(join(source, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace'), join(source, 'codex-home', 'tmp', 'internal-ws'));

  await fs.mkdir(join(source, 'logs'), { recursive: true });
  await fs.writeFile(join(source, 'logs', 'main-2026-12-31.log'), 'released');
  await fs.symlink('main-2026-12-31.log', join(source, 'logs', 'current.log'));
  await fs.symlink('main-2026-12-31.log', join(source, 'logs', 'latest'));
  await fs.writeFile(join(source, 'settings.json'), '{"ok":true}\n');

  let interrupted = false;
  await assert.rejects(importLinuxProfileOnce(source, target, () => {
    if (!interrupted && existsSync(join(target, 'codex-home'))) {
      interrupted = true;
      throw Error('interrupted mid-publish');
    }
  }), /interrupted mid-publish/);

  const publishedTmpLink = join(target, 'codex-home', 'tmp', 'ephemeral');
  await fs.unlink(publishedTmpLink);
  await fs.symlink('../tampered-tmp', publishedTmpLink);
  await assert.rejects(importLinuxProfileOnce(source, target, () => {}), { code: 'HANDOVER_UNVERIFIED' });
  await fs.unlink(publishedTmpLink);
  await fs.symlink('../gone-tmp', publishedTmpLink);

  const publishedInternalLink = join(target, 'codex-home', 'tmp', 'internal-ws');
  assert.equal(await fs.readlink(publishedInternalLink), join(target, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace'));
  await fs.unlink(publishedInternalLink);
  await fs.symlink(join(source, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace'), publishedInternalLink);
  await assert.rejects(importLinuxProfileOnce(source, target, () => {}), { code: 'HANDOVER_UNVERIFIED' });
  await fs.unlink(publishedInternalLink);
  await fs.symlink(join(target, 'owners', 'owner-a', 'bots', 'bot-b', 'workspace'), publishedInternalLink);

  const imported = await importLinuxProfileOnce(source, target, () => {});
  imported.finish();

  const targetOwner = join(target, 'owners', 'owner-a');
  assert.equal(await fs.readlink(join(targetOwner, 'dialogues', '2026-12-01', 'site', 'node_modules', '.bin', 'tool')), '../tool/cli.js');
  assert.equal(await fs.readlink(join(targetOwner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'removed')), join(outside, 'gone', 'pkg'));
  assert.equal(await fs.readlink(join(targetOwner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'internal-gone')), join(targetOwner, 'dialogues', 'gone', 'item'));
  assert.equal(await fs.readlink(join(targetOwner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'sibling-prefix')), source + '-sibling/file');
  assert.equal(await fs.readlink(join(targetOwner, 'dialogues', '2026-12-01', 'site', 'node_modules', 'dotdot-escape')), join(source, 'owners', '..', '..', 'outside', 'external.txt'));
  assert.equal(await fs.readlink(join(targetOwner, 'bots', 'bot-a', 'workspace')), outside);
  assert.equal(await fs.readlink(join(targetOwner, 'bots', 'bot-b', 'workspace', '.venv', 'bin', 'python3')), '/usr/bin/python3');
  assert.equal(await fs.readlink(join(targetOwner, 'bots', 'bot-c', 'workspace')), join(targetOwner, 'bots', 'bot-b', 'workspace'));
  assert.equal(await fs.readlink(join(targetOwner, 'bots', 'bot-c', 'skills', 's1', 'shared.txt')), join(targetOwner, 'bots', 'bot-b', 'workspace', 'shared.txt'));
  assert.equal(await fs.readlink(join(target, 'codex-home', 'tmp', 'ephemeral')), '../gone-tmp');
  assert.equal(await fs.readlink(join(target, 'codex-home', 'tmp', 'internal-ws')), join(targetOwner, 'bots', 'bot-b', 'workspace'));
  assert.equal(await fs.readlink(join(target, 'logs', 'latest')), 'main-2026-12-31.log');
  await assert.rejects(fs.lstat(join(targetOwner, 'ghost-install-state', 'agent-skills', 'skills', 'helper--guide')), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(join(target, 'codex-home', 'auth.json')), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(join(target, 'logs', 'current.log')), { code: 'ENOENT' });
  await fs.rm(source, { recursive: true, force: true });
  assert.equal(await fs.readFile(join(targetOwner, 'bots', 'bot-c', 'workspace', 'shared.txt'), 'utf8'), 'copied-data');
  assert.equal(await fs.readFile(join(targetOwner, 'bots', 'bot-c', 'skills', 's1', 'shared.txt'), 'utf8'), 'copied-data');
  assert.equal(await fs.readFile(join(outside, 'external.txt'), 'utf8'), 'external');

  const badSource = join(root, 'bad-source');
  const badTarget = join(root, 'bad-target');
  await fs.mkdir(join(badSource, 'owners', 'owner-a', 'dialogues', 'worktree-markers'), { recursive: true });
  await fs.mkdir(badTarget, { recursive: true });
  await fs.symlink(join(outside, 'external.txt'), join(badSource, 'owners', 'owner-a', 'dialogues', 'worktree-markers', 'task.json'));
  await assert.rejects(importLinuxProfileOnce(badSource, badTarget, () => {}), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(await fs.readdir(badTarget), []);
});
