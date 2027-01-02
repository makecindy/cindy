import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { listResumableQueuedSessionIds, loadAgentInputQueueSnapshotState } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { managedBinding, managedRoute, runManagedCoordinator } from '../../../desktop/src/main/profileHandoverLauncher.js';
import { enterLegacyWriter, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { admitHostProfile } from './handover-admission.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { authenticateCutoverClient, retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { settleLocalProfileMigrationLock } from '../../../desktop/src/main/localProfileDataMigration.js';
import { linuxCutoverPaths, linuxDesktopTarget, publishLinuxRetirement } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { openLinuxCutover } from './linux-production-cutover.js';
import { captureCutoverStartup, listenForCutoverClient, startHostProfileCutover } from './production-cutover.js';

async function registerDesktop(profile: string) {
  const hook = registerHooks({ resolve(specifier, context, next) {
    return next(specifier === 'original-fs' ? 'node:fs' : specifier, context);
  } });
  try {
    const { beginDesktopDevInstance } = await import('../../../desktop/src/main/devStartupStatus.js');
    return await beginDesktopDevInstance({ userDataDir: profile, dbFilePrefix: 'cindy', rootDir: profile, passive: false, isolated: false });
  } finally { hook.deregister(); }
}

function fixture(t: TestContext, publish = true) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-source-')));
  const paths = linuxCutoverPaths(home, 'global');
  const registry = join(paths.source, '.dev-instances');
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  writeFileSync(join(paths.source, 'settings.json'), '{"enabled":true}');
  writeFileSync(join(paths.source, 'host-api-token'), 'old-fixture');
  t.after(() => { try { chmodSync(registry, 0o700); } finally { rmSync(home, { recursive: true, force: true }); } });
  if (publish) publishLinuxRetirement(paths, paths.source, 'linux:01234567-89ab-4cde-8123-0123456789ab', 'fixture', 7);
  const startNs = lstatSync(registry, { bigint: true }).mtimeNs + 1n;
  return { paths, registry, clock: async () => ({ boot: 'linux:next', startNs }) };
}

test('a Linux source receipt accepts only the fixed physical target and the next clean boot', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { paths, registry, clock } = fixture(t);
  assert.throws(() => linuxDesktopTarget(paths, paths.source), { code: 'WRITER_RESTART_REQUIRED' });
  await assert.rejects(openLinuxCutover(paths, async () => ({ ...await clock(), boot: 'linux:01234567-89ab-4cde-8123-0123456789ab' })), { code: 'WRITER_RESTART_REQUIRED' });
  await assert.rejects(openLinuxCutover(paths, async () => ({ ...await clock(), startNs: 0n })), { code: 'WRITER_RESTART_REQUIRED' });
  const real = paths.target + '-moved';
  renameSync(paths.target, real);
  symlinkSync(real, paths.target);
  assert.throws(() => linuxDesktopTarget(paths, paths.source), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(paths.target);
  mkdirSync(paths.target);
  assert.throws(() => linuxDesktopTarget(paths, paths.source), { code: 'HANDOVER_UNVERIFIED' });
  assert.ok(lstatSync(registry).mode & 0o200);
});

test('a Linux receipt admits independent profiles and refuses physical aliases of its source or target', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, t => {
  const { paths } = fixture(t);
  const home = dirname(paths.source);
  const id = JSON.parse(readFileSync(join(paths.receipt, 'record.json'), 'utf8')).id as string;
  const refused = (source: string, resetId?: string) =>
    assert.throws(() => linuxDesktopTarget(paths, source, resetId), { code: 'HANDOVER_UNVERIFIED' }, source);
  const independent = join(home, 'Independent');
  mkdirSync(independent);
  assert.equal(linuxDesktopTarget(paths, independent), undefined);
  assert.equal(linuxDesktopTarget(paths, join(home, 'fresh', 'profile')), undefined);
  symlinkSync(paths.source, join(home, 'source-alias'));
  symlinkSync(join(paths.source, '.dev-instances'), join(home, 'registry-hop'));
  symlinkSync(paths.target, join(home, 'target-alias'));
  symlinkSync(join(home, 'missing'), join(home, 'dangling'));
  mkdirSync(join(paths.source, 'nested'));
  symlinkSync(join(paths.source, 'nested'), join(home, 'nested-alias'));
  for (const source of [join(home, 'source-alias'), join(home, 'source-alias', 'fresh'), join(paths.source, 'nested'), join(home, 'nested-alias'),
    join(paths.source, 'fresh', 'profile'), join(home, 'registry-hop') + '/..', join(home, 'registry-hop') + '/../fresh',
    join(home, 'target-alias'), join(paths.target, 'fresh'), join(home, 'dangling'), join(home, 'dangling', 'fresh'), 'relative']) refused(source);
  assert.throws(() => linuxDesktopTarget(paths, paths.target), { code: 'WRITER_RESTART_REQUIRED' });
  refused(independent, id);
  refused(paths.target, id);
  assert.ok(existsSync(join(paths.receipt, 'record.json')));
  const movedSource = join(home, 'moved-source');
  renameSync(paths.source, movedSource);
  try { refused(movedSource); refused(join(movedSource, 'fresh')); } finally { renameSync(movedSource, paths.source); }
  const movedTarget = join(home, 'moved-target');
  renameSync(paths.target, movedTarget);
  try { refused(movedTarget); } finally { renameSync(movedTarget, paths.target); }
  chmodSync(join(paths.receipt, 'record.json'), 0o644);
  try { refused(independent); } finally { chmodSync(join(paths.receipt, 'record.json'), 0o600); }
  assert.throws(() => linuxDesktopTarget(paths, paths.source), { code: 'WRITER_RESTART_REQUIRED' });
  assert.equal(linuxDesktopTarget(paths, independent), undefined);
});

test('without a Linux receipt a sealed registry refuses aliases of the source but not independent profiles', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, t => {
  const { paths, registry } = fixture(t, false);
  const home = dirname(paths.source);
  const alias = join(home, 'source-alias');
  symlinkSync(paths.source, alias);
  assert.equal(linuxDesktopTarget(paths, alias), undefined);
  chmodSync(registry, 0o500);
  for (const source of [paths.source, alias])
    assert.throws(() => linuxDesktopTarget(paths, source), { code: 'HANDOVER_UNVERIFIED' }, source);
  assert.equal(linuxDesktopTarget(paths, join(home, 'Independent')), undefined);
});

test('Linux retries interrupted import and publication, denies released registration and attaches at the target', {
  skip: process.platform !== 'linux' || process.getuid?.() === 0, timeout: 20_000,
}, async t => {
  const { paths, registry, clock } = fixture(t);
  const oldAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  const appData = join(paths.source, '..');
  process.env.CINDY_HOST_APP_DATA_DIR = appData;
  t.after(() => {
    if (oldAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = oldAppData;
  });
  const drizzle = join(appData, 'drizzle');
  mkdirSync(drizzle);
  writeFileSync(join(drizzle, '0000_test.sql'), 'SELECT 1');
  const account = 'cindy-synthetic.db';
  const db = new DatabaseSync(join(paths.source, account));
  db.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0')");
  db.close();
  prepareMigrationRuntimeManifest(join(paths.source, account), drizzle, 0);
  const original = readFileSync(join(paths.source, account));
  const captured = await captureCutoverStartup(paths.target, true);
  const ledger = join(paths.target, 'writer-admission.sqlite');
  const ledgerBefore = readFileSync(ledger);
  const moved = paths.receipt + '-moved';
  renameSync(paths.receipt, moved);
  await assert.rejects(startHostProfileCutover(paths.target, captured, drizzle, () => false, () => {}), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(readFileSync(ledger), ledgerBefore);
  renameSync(moved, paths.receipt);
  for (const point of ['before-copy', 'after-copy', 'after-fence', 'published'] as const) {
    const live = await openLinuxCutover(paths, clock);
    let copied = false;
    let interrupted: string | undefined;
    const stop = (at: string): never => { interrupted = at; throw new Error(at); };
    const admit = () => admitHostProfile(paths.target, drizzle, {
      ...live.cutover,
      async prepareProfile(root) {
        if (point === 'before-copy') stop(point);
        const imported = await live.cutover.prepareProfile!(root);
        copied = true;
        if (point === 'after-copy') stop(point);
        return imported;
      },
      sealRetirement() {
        live.cutover.sealRetirement!();
        if (point === 'after-fence') stop(point);
      },
    });
    try {
      if (point !== 'published') {
        await assert.rejects(admit(), { code: 'HANDOVER_UNVERIFIED' });
        assert.equal(interrupted, point);
        assert.equal(copied, point !== 'before-copy');
        assert.equal(!!(lstatSync(registry).mode & 0o200), point !== 'after-fence');
        continue;
      }
      const occupancy = await admit();
      try {
        await assert.rejects(admit(), { code: 'WRITER_STILL_RUNNING' });
        occupancy.admission!.assertCurrent();
        assert.deepEqual(readFileSync(join(paths.source, account)), original);
        assert.throws(() => writeFileSync(join(registry, 'legacy.json.tmp'), '{}', { flag: 'wx' }), { code: 'EACCES' });
        assert.equal(readFileSync(join(paths.target, 'settings.json'), 'utf8'), '{"enabled":true}');
        assert.equal(lstatSync(join(paths.target, 'host-api-token'), { throwIfNoEntry: false }), undefined);
        const token = 'dedicated-target-fixture';
        writeFileSync(join(paths.target, 'host-api-token'), token, { mode: 0o600 });
        const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:18080', pid: process.pid };
        const lock = join(paths.target, 'cindy-local-v1.local-profile-migration.json.mutation-lock.sqlite');
        const leftover = lock + '-journal';
        assert.equal(existsSync(lock), false);
        chmodSync(paths.target, 0o500);
        try { await assert.rejects(listenForCutoverClient(occupancy.admission!, endpoint, token, async () => live.clientBarrier), { code: 'HANDOVER_UNVERIFIED' }); }
        finally { chmodSync(paths.target, 0o700); }
        live.cutover.assertCurrent();
        writeFileSync(leftover, Buffer.alloc(512));
        const close = await listenForCutoverClient(occupancy.admission!, endpoint, token, async () => live.clientBarrier);
        try {
          assert.deepEqual([existsSync(leftover), lstatSync(lock).size], [false, 0]);
          assert.equal(settleLocalProfileMigrationLock(paths.target, 'cindy'), 'acquired');
          await assert.rejects(authenticateCutoverClient(paths.source, endpoint));
          const grant = await authenticateCutoverClient(linuxDesktopTarget(paths, paths.source)!, endpoint);
          assert.equal(grant.directory, join(paths.target, 'host-client-singleton'));
          const revoked = once(live.signal, 'abort');
          chmodSync(registry, 0o700);
          assert.throws(live.cutover.assertCurrent, { code: 'HANDOVER_UNVERIFIED' });
          await revoked;
          await assert.rejects(authenticateCutoverClient(paths.target, endpoint));
        } finally { await close(); }
      } finally { occupancy.release(); }
    } finally { live.release(); }
  }
});

test('an occupied Linux target leaves the original Desktop registration available', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { paths } = fixture(t, false);
  mkdirSync(paths.target, { recursive: true });
  const settings = join(paths.target, 'settings.json');
  writeFileSync(settings, 'existing');
  assert.throws(() => publishLinuxRetirement(paths, paths.source, 'linux:' + randomUUID(), 'fixture', 8), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(existsSync(paths.receipt), false);
  assert.equal(linuxDesktopTarget(paths, paths.source), undefined);
  const quit = await registerDesktop(paths.source);
  quit();
  assert.equal(readFileSync(settings, 'utf8'), 'existing');
});

test('a pending Linux import rejects stale registration proof and a fresh retirement can finish', {
  skip: process.platform !== 'linux' || process.getuid?.() === 0, timeout: 20_000,
}, async t => {
  const { paths, registry, clock } = fixture(t);
  const appData = join(paths.source, '..');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = appData;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const first = await openLinuxCutover(paths, clock);
  const id = () => JSON.parse(readFileSync(join(paths.receipt, 'record.json'), 'utf8')).id as string;
  const original = id();
  let lockedReset: string | undefined;
  try {
    await assert.rejects(admitHostProfile(paths.target, appData, { ...first.cutover, async prepareProfile() {
      try { linuxDesktopTarget(paths, paths.source, original); }
      catch (error) { lockedReset = (error as NodeJS.ErrnoException).code; }
      throw new Error('before-copy');
    } }), { code: 'HANDOVER_UNVERIFIED' });
  } finally { first.release(); }
  const stamp = () => JSON.parse(readFileSync(join(paths.receipt, 'registry', 'record.json'), 'utf8')).stamp;
  const initialStamp = stamp();
  const quit = await registerDesktop(paths.source);
  quit();
  assert.deepEqual(readdirSync(registry), []);
  const nextBoot = 'linux:' + randomUUID();
  const reboot = async () => ({ boot: nextBoot, startNs: lstatSync(registry, { bigint: true }).mtimeNs + 1n });
  await assert.rejects(openLinuxCutover(paths, reboot), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(linuxDesktopTarget(paths, paths.source, original), undefined);
  assert.equal(lockedReset, 'WRITER_STILL_RUNNING');
  assert.equal(linuxDesktopTarget(paths, paths.source), undefined);
  const owner = () => ({ dataOwnerId: 'fixture', generation: 9 });
  await assert.rejects(retireDesktopTransports(paths.source, owner, () => true, async () => { throw new Error('still connected'); }, paths), /still connected/);
  assert.equal(existsSync(paths.receipt), false);
  await retireDesktopTransports(paths.source, owner, () => true, async () => {}, paths);
  const { boot } = JSON.parse(readFileSync(join(paths.receipt, 'record.json'), 'utf8'));
  assert.notEqual(id(), original);
  assert.throws(() => linuxDesktopTarget(paths, paths.source, original), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(openLinuxCutover(paths, async () => ({ ...await reboot(), boot })), { code: 'WRITER_RESTART_REQUIRED' });
  const next = await openLinuxCutover(paths, reboot);
  assert.equal(stamp(), String(lstatSync(registry, { bigint: true }).mtimeNs));
  assert.notEqual(stamp(), initialStamp);
  try {
    const occupancy = await admitHostProfile(paths.target, appData, next.cutover);
    occupancy.release();
    assert.equal(linuxDesktopTarget(paths, paths.source), paths.target);
    assert.equal(linuxDesktopTarget(paths, paths.target), paths.target);
    assert.throws(() => linuxDesktopTarget(paths, paths.target, id()), { code: 'HANDOVER_UNVERIFIED' });
    assert.throws(() => linuxDesktopTarget(paths, paths.source, id()), { code: 'HOST_PROFILE_ADOPTED' });
    assert.equal(readFileSync(join(paths.target, 'settings.json'), 'utf8'), '{"enabled":true}');
  } finally { next.release(); }
});

test('withdrawal preserves a partial Linux copy and imports fresh source bytes after retirement', {
  skip: process.platform !== 'linux' || process.getuid?.() === 0, timeout: 20_000,
}, async t => {
  const { paths, clock } = fixture(t);
  const first = await openLinuxCutover(paths, clock);
  const receipt = JSON.parse(readFileSync(join(paths.receipt, 'record.json'), 'utf8'));
  try { await first.cutover.prepareProfile!(paths.target); } finally { first.release(); }
  assert.equal(linuxDesktopTarget(paths, paths.source, receipt.id), undefined);
  const archived = join(paths.receipt + '.withdrawn-' + receipt.id, 'withdrawing', 'import', 'settings.json');
  assert.equal(readFileSync(archived, 'utf8'), '{"enabled":true}');
  writeFileSync(join(paths.source, 'settings.json'), 'updated');
  publishLinuxRetirement(paths, paths.source, 'linux:' + randomUUID(), 'fixture', 9);
  const next = await openLinuxCutover(paths, clock);
  try { await next.cutover.prepareProfile!(paths.target); } finally { next.release(); }
  assert.equal(readFileSync(join(paths.target, 'settings.json'), 'utf8'), 'updated');
});

test('a fresh Linux receipt preserves the pending adoption marker and rejects it without its ledger', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { paths, clock } = fixture(t);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = join(paths.source, '..');
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  let reachedCopy = false;
  const live = await openLinuxCutover(paths, clock);
  try {
    await assert.rejects(admitHostProfile(paths.target, paths.target, {
      ...live.cutover, async prepareProfile() {
        reachedCopy = true;
        throw new Error('interrupted');
      },
    }), { code: 'HANDOVER_UNVERIFIED' });
  } finally { live.release(); }
  assert.equal(reachedCopy, true);
  const marker = join(paths.target, WRITER_ADMISSION_MARKER_FILE);
  const bytes = readFileSync(marker);
  const reset = () => linuxDesktopTarget(paths, paths.source, JSON.parse(readFileSync(join(paths.receipt, 'record.json'), 'utf8')).id);
  const publish = () => publishLinuxRetirement(paths, paths.source, 'linux:' + randomUUID(), 'fixture', 8);
  reset();
  publish();
  assert.deepEqual(readFileSync(marker), bytes);
  reset();
  rmSync(join(paths.target, WRITER_ADMISSION_LEDGER_FILE));
  assert.throws(publish, { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(existsSync(paths.receipt), false);
  assert.deepEqual(readFileSync(marker), bytes);
});

for (const change of ['replacement', 'symlink', 'permissions'] as const) {
  test('T1 Linux sealed registry denies concurrent legacy writers and invalidates live and resumed admission on ' + change, {
    skip: process.platform === 'win32' || process.getuid?.() === 0,
  }, async t => {
    const { paths, registry, clock } = fixture(t);
    const file = join(paths.source, 'cindy-original.db');
    const db = new DatabaseSync(file);
    try { db.exec("CREATE TABLE tasks(title); INSERT INTO tasks VALUES('original')"); }
    finally { db.close(); }
    const original = readFileSync(file);
    const other = enterLegacyWriter(paths.target);
    try {
      await assert.rejects(openLinuxCutover(paths, clock), { code: 'WRITER_STILL_RUNNING' });
      assert.equal(existsSync(join(paths.receipt, 'registry')), false);
      assert.equal(lstatSync(registry).mode & 0o777, 0o700);
    } finally { other.release(); }
    const live = await openLinuxCutover(paths, clock);
    const moved = registry + '-original';
    const denied = { code: 'HANDOVER_UNVERIFIED' };
    try {
      await live.cutover.verifyRetirement(paths.target);
      live.cutover.sealRetirement!();
      assert.equal(linuxDesktopTarget(paths, paths.source), paths.target);
      assert.equal(lstatSync(registry).mode & 0o777, 0o500);
      await Promise.all(['one', 'two'].map(id =>
        assert.rejects(writeFile(join(registry, id + '.json.tmp'), '{}', { flag: 'wx' }), { code: 'EACCES' })));
      assert.deepEqual(readdirSync(registry), []);
      live.cutover.assertCurrent();
      if (change === 'permissions') chmodSync(registry, 0o700);
      else {
        renameSync(registry, moved);
        if (change === 'symlink') symlinkSync(moved, registry);
        else mkdirSync(registry, { mode: 0o500 });
      }
      assert.throws(() => linuxDesktopTarget(paths, paths.source), denied);
      assert.throws(live.cutover.assertCurrent, denied);
      assert.equal(live.signal.aborted, true);
      await assert.rejects(openLinuxCutover(paths, clock), denied);
      assert.deepEqual(readFileSync(file), original);
    } finally {
      live.release();
      if (existsSync(moved)) {
        rmSync(registry, { recursive: true, force: true });
        renameSync(moved, registry);
      }
    }
  });
}

test('managed Linux handover resumes an unsealed pending ledger with accepted input still in WAL', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { paths, clock, registry } = fixture(t, false);
  const appData = dirname(paths.source);
  const input = { source: paths.source, appData, platform: 'linux', region: 'global', version: '1.0.0',
    packaged: true, managed: true, boot: 'linux:' + randomUUID(), machine: 'a'.repeat(64) } as const;
  const original = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = appData;
  t.after(() => {
    if (original === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = original;
  });
  const migrations = join(appData, 'drizzle');
  mkdirSync(migrations);
  writeFileSync(join(migrations, '0000_test.sql'), 'SELECT 1');
  const name = 'cindy-fixture.db';
  const source = join(paths.source, name);
  const db = new DatabaseSync(source);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, archived_at INTEGER, cleared_at INTEGER,
        active_turn_started_at INTEGER, last_turn_ended_at INTEGER);
      INSERT INTO sessions(id,status) VALUES ('chat','active');
      CREATE TABLE messages(session_id TEXT, created_at INTEGER, role TEXT, rewind_at INTEGER, content TEXT, agent_meta TEXT);
      INSERT INTO messages (session_id, created_at, role, rewind_at, content) VALUES ('chat',1,'user',NULL,'saved');
      CREATE TABLE agent_input_queue_snapshots(session_id TEXT PRIMARY KEY, payload TEXT, updated_at INTEGER)`);
  } finally { db.close(); }
  const main = readFileSync(source);
  const queue = ['first', 'second'].map((text, i) => ({
    clientId: 'queued-' + i, text, hostAcceptedAtMs: 100 + i, persistedContent: JSON.stringify({ text }),
    chatMessage: { role: 'user', content: text }, createOpts: { id: 'chat', agentKind: 'codex' },
  }));
  const child = spawnSync(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('PRAGMA wal_autocheckpoint=0');
    db.prepare("INSERT INTO agent_input_queue_snapshots VALUES ('chat',?,102)").run(process.argv[2]);
    process.kill(process.pid, 'SIGKILL');
  `, source, JSON.stringify(queue)], { timeout: 10_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const wal = readFileSync(source + '-wal');
  assert.ok(wal.length > 32);
  const unchanged = () => {
    assert.deepEqual(readFileSync(source), main);
    assert.deepEqual(readFileSync(source + '-wal'), wal);
    assert.equal(readFileSync(join(paths.source, 'settings.json'), 'utf8'), '{"enabled":true}');
  };
  unchanged();
  const control = join(appData, 'control.db');
  writeFileSync(control, main);
  writeFileSync(control + '-wal', wal);
  await checkQueue(control);
  assert.equal(await managedRoute(input), 'retire');
  publishLinuxRetirement(paths, paths.source, 'linux:' + randomUUID(), 'fixture', 7);
  assert.equal(await managedRoute(input), 'coordinate');
  const binding = managedBinding(input);
  const first = await openLinuxCutover(paths, clock);
  let interrupted = false;
  try {
    await assert.rejects(admitHostProfile(paths.target, migrations, { ...first.cutover, async prepareProfile() {
      interrupted = true;
      throw new Error('stop after pending');
    } }), { code: 'HANDOVER_UNVERIFIED' });
  } finally { first.release(); }
  assert.ok(interrupted);
  unchanged();
  const unsealed = { code: 'WRITER_RESTART_REQUIRED' };
  assert.throws(() => linuxDesktopTarget(paths, paths.source), unsealed);
  await assert.rejects(managedRoute(input, 'CLIENT'), unsealed);
  const endpointFile = join(paths.target, 'host-endpoint.json');
  writeFileSync(endpointFile, '{}');
  await assert.rejects(managedRoute(input), unsealed);
  rmSync(endpointFile);
  const ledger = new DatabaseSync(join(paths.target, WRITER_ADMISSION_LEDGER_FILE));
  try {
    assert.equal(ledger.prepare('SELECT state FROM handover').get()?.state, 'pending');
    ledger.exec("UPDATE handover SET state='host'");
    await assert.rejects(managedRoute(input), unsealed);
    ledger.exec("UPDATE handover SET state='pending'");
  } finally { ledger.close(); }
  assert.equal(await managedRoute(input), 'coordinate');
  let starts = 0;
  const coordinate = (start: Parameters<typeof runManagedCoordinator>[3]['start']) =>
    runManagedCoordinator(input, child.pid, binding, { async preflight() { return assert.fail('unexpected preflight'); }, start });
  assert.equal(await coordinate(async () => { starts++; throw new Error('start interrupted'); }), 'VERIFY');
  assert.equal(starts, 1);
  unchanged();

  await t.test('restores both queued inputs, blocks the old Desktop and reattaches at the target', {
    skip: process.platform !== 'linux',
  }, async () => {
    const live = await openLinuxCutover(paths, clock);
    const admit = () => admitHostProfile(paths.target, migrations, live.cutover);
    let host: Awaited<ReturnType<typeof admit>> | undefined;
    let close: (() => Promise<void>) | undefined;
    try {
      const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:18080', pid: process.pid };
      const result = await coordinate(async () => {
        host = await admit();
        const token = randomUUID();
        writeFileSync(join(paths.target, 'host-api-token'), token, { mode: 0o600 });
        close = await listenForCutoverClient(host.admission!, endpoint, token, async () => live.clientBarrier);
        writeFileSync(endpointFile, JSON.stringify(endpoint));
        return { pid: process.pid, exitCode: null, signalCode: null };
      });
      assert.equal(result, 'CLIENT');
      assert.equal(await managedRoute(input, result), 'attach');
      await assert.rejects(admit(), { code: 'WRITER_STILL_RUNNING' });
      await assert.rejects(registerDesktop(paths.source), { code: 'EACCES' });
      assert.deepEqual(readdirSync(registry), []);
      assert.equal(await managedRoute(input), 'attach');
      await checkQueue(join(paths.target, name));
      unchanged();
    } finally {
      try { await close?.(); } finally { host?.release(); live.release(); }
    }
  });

  async function checkQueue(file: string) {
    const copy = new Database(file, { readonly: true });
    const client = createDbClientForHandle({ db: copy, drizzle: drizzle(copy) });
    try {
      setCurrentDbClient(client, 'fixture');
      assert.deepEqual(copy.prepare('SELECT content FROM messages').pluck().all(), ['saved']);
      assert.deepEqual(await listResumableQueuedSessionIds(), ['chat']);
      assert.deepEqual((await loadAgentInputQueueSnapshotState('chat', { repair: false })).items, queue);
    } finally { clearCurrentDbClient(client); copy.close(); }
  }
});
