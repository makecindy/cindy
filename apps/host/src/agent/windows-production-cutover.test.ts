import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import {
  AdmissionError, enterLegacyWriter, isHostProfileAdopted, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE,
} from '@cindy/maker-core/handover-gate';
import { recordedCutoverScope } from '../../../desktop/src/main/host-cutover-launch.js';
import { readManagedReceipt } from '../../../desktop/src/main/profileHandoverLauncher.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { replacementStopPorts } from '../assembly/host-replacement-stop.js';
import { captureCutoverStartup, startHostProfileCutover } from './production-cutover.js';
import { verifyWindowsProfileName, type WindowsCutoverPorts } from './windows-production-cutover.js';

const denied = { code: 'HANDOVER_UNVERIFIED' };
const reboot = { code: 'WRITER_RESTART_REQUIRED' };
const busy = { code: 'WRITER_STILL_RUNNING' };
const bootId = () => 'win32:v2:' + randomUUID();

function fixture(t: TestContext, journal: 'delete' | 'wal' = 'delete') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'windows-cutover-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'Profile');
  mkdirSync(profile);
  const file = join(profile, 'handover-reboot.sqlite');
  const marker = join(profile, WRITER_ADMISSION_MARKER_FILE);
  const ledger = join(profile, WRITER_ADMISSION_LEDGER_FILE);
  const account = join(profile, 'cindy-example.db');
  const business = new DatabaseSync(account);
  assert.equal(business.prepare('PRAGMA journal_mode=' + journal).get()?.journal_mode, journal);
  business.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text); INSERT INTO messages VALUES('preserved')");
  business.close();
  const drizzle = join(root, 'drizzle');
  mkdirSync(drizzle);
  writeFileSync(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  prepareMigrationRuntimeManifest(account, drizzle, 0);
  const manifest = account + '.migration-runtime.json';
  const original = readFileSync(account);
  const originalManifest = readFileSync(manifest);
  const state = {
    boot: bootId(), machine: '1'.repeat(64), lock: new AbortController(), releases: 0, services: 0,
    acquired: true, held: true, probes: 0, during: (_round: number, _exclusive: boolean) => {},
    sample: {
      started: Date.now() - 60000,
      eventStarted: undefined as number | undefined,
      bootType: 0,
      singleton: '123456',
      writers: [] as number[],
      onlyProxyHelper: false,
    },
  };
  const db = new DatabaseSync(file);
  const stat = lstatSync(file, { bigint: true });
  db.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
  db.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)')
    .run(randomBytes(24).toString('hex'), state.boot, recordedCutoverScope(profile), [stat.ino, stat.birthtimeNs].join('/'), 'fixture', 3);
  db.close();
  const ports: WindowsCutoverPorts = {
    async boot() { return { boot: state.boot, machine: state.machine }; },
    async acquire(path) {
      assert.equal(path, profile);
      if (!state.acquired) throw new AdmissionError('WRITER_STILL_RUNNING');
      const controller = state.lock = new AbortController();
      state.probes = 0;
      return {
        singletonPid: 77, signal: controller.signal,
        assertCurrent() { if (!state.held) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
        async release() { controller.abort(); state.releases++; },
      };
    },
    async inspect(path, pid, exclusive) {
      assert.equal(path, profile);
      assert.equal(pid, 77);
      state.during(++state.probes, exclusive);
      return { ...state.sample };
    },
  };
  const capture = (directory = profile) => captureCutoverStartup(directory, true, { enabled: true, ports });
  async function launch(snapshot = capture()) {
    return startHostProfileCutover(profile, await snapshot, drizzle, () => false, () => state.services++);
  }
  function unchanged() {
    assert.deepEqual(readFileSync(account), original);
    assert.deepEqual(readFileSync(manifest), originalManifest);
    assert.equal(existsSync(marker), false);
    assert.equal(isHostProfileAdopted(profile), false);
  }
  async function prepare() {
    await assert.rejects(launch(), reboot);
    unchanged();
    state.boot = bootId();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60000 });
    state.sample.started = Date.now() - 1000;
  }
  return { state, ports, profile, account, original, file, ledger, marker, manifest, capture, launch, unchanged, prepare };
}

test('Windows path spelling must be the physical long name on a local drive', () => {
  const path = 'C:\\Users\\Example\\Cindy Data';
  verifyWindowsProfileName(path, path);
  assert.throws(() => verifyWindowsProfileName(path.replace('Cindy', 'cindy'), path), denied);
  for (const alias of [path.toLowerCase(), 'C:\\Users\\Example\\CINDYD~1', 'C:\\app\\..\\data', 'C:\\profile.',
    'C:\\profile:stream', '\\\\server\\share\\profile', '\\\\?\\C:\\Users\\Profile']) {
    assert.throws(() => verifyWindowsProfileName(alias, path), denied);
    if (alias !== path.toLowerCase()) assert.throws(() => verifyWindowsProfileName(alias, alias), denied);
  }
});

test('Windows rejects absent proof, directory aliases and links to the receipt', async t => {
  const f = fixture(t);
  if (process.platform === 'win32') await assert.rejects(captureCutoverStartup(f.profile, true), denied);
  await assert.rejects(f.capture(tmpdir()), denied);
  const alias = f.profile + '-junction';
  symlinkSync(f.profile, alias, 'junction');
  await assert.rejects(f.capture(alias), denied);
  linkSync(f.file, f.file + '.copy');
  await assert.rejects(f.capture(), denied);
  f.unchanged();
});

const inPlace = { skip: process.platform === 'linux' && 'Linux admission permits dedicated imports only' };

function handoverState(ledger: string) {
  const reader = new DatabaseSync(ledger, { readOnly: true });
  try { return reader.prepare('SELECT state FROM handover').get()?.state; }
  finally { reader.close(); }
}

for (const scenario of ['delete', 'wal', 'hot WAL'] as const) {
  test('Windows admits committed messages after one full reboot and clean restart: ' + scenario, inPlace, async t => {
    const f = fixture(t, scenario === 'delete' ? 'delete' : 'wal');
    const expected = ['preserved'];
    if (scenario === 'hot WAL') {
      const child = spawnSync(process.execPath, ['-e', [
        "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);",
        "db.exec(\"PRAGMA wal_autocheckpoint=0; INSERT INTO messages VALUES ('committed')\");",
        "process.kill(process.pid, 'SIGKILL');",
      ].join('\n'), f.account], { timeout: 5000 });
      assert.ifError(child.error);
      assert.notEqual(child.status, 0);
      assert.ok(lstatSync(f.account + '-wal').size > 32);
      assert.ok(lstatSync(f.account + '-shm').size > 0);
      expected.push('committed');
    } else assert.equal(existsSync(f.account + '-shm'), false);
    await f.prepare();
    for (let attempt = 0; attempt < 2; attempt++) {
      const host = await f.launch();
      try {
        host.admission!.assertCurrent();
        assert.equal(f.state.probes, 3);
        assert.throws(() => enterLegacyWriter(f.profile), busy);
        const reader = new DatabaseSync(f.account, { readOnly: true });
        try {
          assert.deepEqual(reader.prepare('SELECT text FROM messages ORDER BY rowid').all().map(row => row.text), expected);
        } finally { reader.close(); }
        await host.finishCleanShutdown();
      } finally { await host.closeAfterShutdown(host.release); }
      assert.equal(handoverState(f.ledger), 'host');
      assert.throws(() => enterLegacyWriter(f.profile), { code: 'HOST_PROFILE_ADOPTED' });
    }
  });
}

for (const [change, refusal, state] of [
  ['fast startup', reboot, 'unadopted'],
  ['prior index', reboot, 'unadopted'],
  ['foreign index', reboot, 'pending'],
  ['linked index', denied, 'unadopted'],
  ['replaced database', denied, 'unadopted'],
  ['late writer', busy, 'pending'],
] as const) {
  test('Windows WAL refuses admission on ' + change, inPlace, async t => {
    const f = fixture(t, 'wal');
    await f.prepare();
    const index = f.account + '-shm';
    if (change === 'fast startup') f.state.sample.bootType = 1;
    if (change === 'prior index') writeFileSync(index, 'external');
    f.state.during = round => {
      if (round === 3 && change === 'late writer') f.state.sample.writers = [91];
      if (round !== 2) return;
      if (change === 'foreign index') writeFileSync(join(f.profile, 'cindy-unlocked.db-shm'), 'external');
      if (change === 'linked index') {
        writeFileSync(index, 'external');
        linkSync(index, index + '.link');
      }
      if (change === 'replaced database') {
        renameSync(f.account, f.account + '.old');
        writeFileSync(f.account, f.original);
      }
    };
    await assert.rejects(f.launch(), refusal);
    if (state === 'pending') {
      assert.equal(handoverState(f.ledger), 'pending');
      assert.throws(() => enterLegacyWriter(f.profile), { code: 'HOST_PROFILE_ADOPTED' });
    } else f.unchanged();
  });
}

test('full reboot admits once, fences downgrades, supports clean restart and revokes on singleton loss', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  const first = await f.launch();
  try {
    first.admission!.assertCurrent();
    assert.equal(f.state.probes, 3);
    assert.deepEqual(readFileSync(f.account), f.original);
    assert.equal(JSON.parse(readFileSync(f.manifest, 'utf8')).version, 2);
    assert.equal(existsSync(f.marker), true);
    await first.finishCleanShutdown();
  } finally { await first.closeAfterShutdown(first.release); }
  assert.throws(() => enterLegacyWriter(f.profile), { code: 'HOST_PROFILE_ADOPTED' });
  assert.equal(readManagedReceipt(f.file, true).cleanExit, true);
  const next = await f.launch();
  try {
    next.admission!.assertCurrent();
    f.state.lock.abort(new AdmissionError('HANDOVER_UNVERIFIED'));
    assert.equal(next.signal!.aborted, true);
    assert.throws(() => next.admission!.assertCurrent(), denied);
  } finally { await next.closeAfterShutdown(next.release); }
  await assert.rejects(f.launch(), reboot);
  assert.equal(readManagedReceipt(f.file, true).cleanExit, false);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = (globalThis as Record<symbol, { first: number[]; seed: number }>)[Symbol.for('cindy.testSlowFs')];
    assert.ok(slow.first.some(n => n > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('same boot, hybrid boot and stale boot events cannot sign; a foreign machine cannot reuse a witness', inPlace, async t => {
  const f = fixture(t);
  await assert.rejects(f.launch(), reboot);
  await assert.rejects(f.launch(), reboot);
  f.state.boot = bootId();
  await assert.rejects(f.launch(), reboot);
  f.state.sample.started = Date.now() + 60000;
  await assert.rejects(f.launch(), denied);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60000 });
  f.state.sample.started = Date.now() - 1000;
  f.state.sample.bootType = 1;
  await assert.rejects(f.launch(), reboot);
  f.state.sample.bootType = 0;
  f.state.machine = '2'.repeat(64);
  await assert.rejects(f.launch(), denied);
  f.unchanged();
});

test('busy mutex, foreign desktop session, changed singleton creation time and late file contention block first publication', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  const { state } = f;
  state.acquired = false;
  await assert.rejects(f.launch(), busy);
  state.acquired = true;
  state.sample.writers = [101];
  await assert.rejects(f.launch(), busy);
  state.sample.writers = [];
  state.during = round => { if (round === 2) state.sample.singleton = '987654'; };
  await assert.rejects(f.launch(), denied);
  state.during = (round, exclusive) => { if (round === 2 && exclusive) throw new AdmissionError('WRITER_STILL_RUNNING'); };
  await assert.rejects(f.launch(), busy);
  state.during = round => { if (round === 2) state.held = false; };
  await assert.rejects(f.launch(), denied);
  assert.equal(state.services, 6);
  assert.equal(state.releases, 5);
  f.unchanged();
});

test('the proxy helper of a Host that crashed may finish quitting, then the answer is a computer restart; anything else is refused at once', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  const { state } = f;
  const leavesAfterOneLook = (onlyProxyHelper: boolean) => {
    Object.assign(state.sample, { writers: [101, 102, 103], onlyProxyHelper });
    state.during = round => { if (round === 2) state.sample.writers = []; };
  };
  leavesAfterOneLook(false);
  await assert.rejects(f.launch(), busy);
  assert.equal(state.probes, 1);
  leavesAfterOneLook(true);
  const crashed = await f.launch();
  assert.equal(state.probes, 4);
  await crashed.closeAfterShutdown(crashed.release);
  leavesAfterOneLook(true);
  await assert.rejects(f.launch(), reboot);
  Object.assign(state.sample, { writers: [101], onlyProxyHelper: true });
  state.during = () => {};
  await assert.rejects(f.launch(), busy);
});

test('an interrupted second verification leaves pending, protects original bytes and prevents fallback', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  f.state.during = round => { if (round === 3) f.state.lock.abort(new AdmissionError('HANDOVER_UNVERIFIED')); };
  await assert.rejects(f.launch(), denied);
  assert.deepEqual(readFileSync(f.account), f.original);
  assert.equal(handoverState(f.ledger), 'pending');
  assert.throws(() => enterLegacyWriter(f.profile), { code: 'HOST_PROFILE_ADOPTED' });
  f.state.during = () => {};
  const next = await f.launch();
  try { next.admission!.assertCurrent(); } finally { await next.closeAfterShutdown(next.release); }
});

test('the captured receipt and original account files cannot be substituted', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  const snapshot = await f.capture();
  const db = new DatabaseSync(f.file);
  db.exec('UPDATE transport_close SET generation=4');
  db.close();
  await assert.rejects(f.launch(Promise.resolve(snapshot)), denied);
  await assert.rejects(f.launch(), denied);
  const current = await f.capture();
  renameSync(f.account, f.account + '.old');
  writeFileSync(f.account, f.original);
  await assert.rejects(f.launch(Promise.resolve(current)), denied);
  f.unchanged();
});

test('a lost startup mutex or occupied message window never opens the receipt for mutation', async t => {
  const f = fixture(t);
  const original = readFileSync(f.file);
  const snapshot = await f.capture();
  assert.ok(snapshot && 'windows' in snapshot);
  const { ports } = snapshot.windows;
  ports.acquire = async () => { throw new Error('packaged startup barrier is busy'); };
  await assert.rejects(f.launch(Promise.resolve(snapshot)), denied);
  ports.acquire = async () => { throw new Error('legacy packaged instance is using shared userData'); };
  await assert.rejects(f.launch(Promise.resolve(snapshot)), denied);
  assert.deepEqual(readFileSync(f.file), original);
  f.unchanged();
});

test('a registration race during the second probe blocks publication', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  const directory = join(f.profile, '.dev-instances');
  f.state.during = round => { if (round === 2) mkdirSync(directory); };
  await assert.rejects(f.launch(), busy);
  f.unchanged();
});

test('changed account contents cannot reuse an older reboot fingerprint', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  writeFileSync(join(f.profile, 'settings.json'), '{"changed":true}');
  await assert.rejects(f.launch(), reboot);
  f.unchanged();
});

test('only a finished clean shutdown lets Windows replace the installed files, not a lost or running Host',
  { skip: process.platform !== 'win32' && 'reads the receipt through Windows physical paths' }, async t => {
    const f = fixture(t);
    const recorded = () => replacementStopPorts(f.profile).cleanExitRecorded();
    await f.prepare();
    assert.equal(recorded(), false);
    const first = await f.launch();
    try {
      assert.equal(recorded(), false);
      await first.finishCleanShutdown();
    } finally { await first.closeAfterShutdown(first.release); }
    assert.equal(recorded(), true);
    const lost = await f.launch();
    try {
      assert.equal(recorded(), false);
      f.state.lock.abort(new AdmissionError('HANDOVER_UNVERIFIED'));
      await lost.finishCleanShutdown();
    } finally { await lost.closeAfterShutdown(lost.release); }
    assert.equal(recorded(), false);
  });

test('legacy win32 boot witness never counts as rebooted under win32:v2; it re-records v2 and requires one cold restart', inPlace, async t => {
  const f = fixture(t);
  const legacyBoot = 'win32:d0cd612f-ecf6-11f1-bddc-b08027d179ae';
  const db = new DatabaseSync(f.file);
  db.prepare('UPDATE transport_close SET boot=?').run(legacyBoot);
  const row = db.prepare('SELECT id,boot,scope,identity,owner,generation FROM transport_close').get();
  const receiptDigest = createHash('sha256').update(JSON.stringify(row)).digest('hex');
  db.exec('CREATE TABLE IF NOT EXISTS windows_reboot(id INTEGER PRIMARY KEY CHECK(id=1), receipt TEXT, scope TEXT, machine TEXT, boot TEXT, fingerprint TEXT, clean TEXT)');
  db.prepare('INSERT OR REPLACE INTO windows_reboot VALUES(1,?,?,?,?,?,?)')
    .run(receiptDigest, 'stale-placeholder', f.state.machine, legacyBoot, '0'.repeat(64), 'legacy-clean-token');
  db.close();

  const firstV2 = bootId();
  f.state.boot = firstV2;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60000 });
  f.state.sample.started = Date.now() - 1000;

  await assert.rejects(f.launch(), denied);

  const db2 = new DatabaseSync(f.file);
  db2.exec('DELETE FROM windows_reboot');
  db2.close();
  await assert.rejects(f.launch(), reboot);

  const db3 = new DatabaseSync(f.file);
  const upgradedWitness = db3.prepare('SELECT scope, machine, boot, fingerprint, clean FROM windows_reboot WHERE id=1').get() as {
    scope: string; machine: string; boot: string; fingerprint: string; clean: string | null;
  };
  assert.equal(upgradedWitness.boot, firstV2);
  assert.equal(upgradedWitness.clean, null);
  db3.prepare('UPDATE windows_reboot SET boot=?, clean=? WHERE id=1').run(legacyBoot, 'legacy-clean-token');
  db3.close();

  await assert.rejects(f.launch(), reboot);
  f.unchanged();

  const db4 = new DatabaseSync(f.file, { readOnly: true });
  const rewritten = db4.prepare('SELECT boot, clean FROM windows_reboot WHERE id=1').get() as {
    boot: string; clean: string | null;
  };
  db4.close();
  assert.equal(rewritten.boot, firstV2);
  assert.equal(rewritten.clean, null);

  f.state.boot = bootId();
  t.mock.timers.setTime(Date.now() + 60000);
  f.state.sample.started = Date.now() - 1000;
  const admitted = await f.launch();
  try {
    admitted.admission!.assertCurrent();
    await admitted.finishCleanShutdown();
  } finally {
    await admitted.closeAfterShutdown(admitted.release);
  }
  assert.equal(handoverState(f.ledger), 'host');
});

test('current Windows boot identity rejects legacy v1 format and unavailable boot fail-closed', inPlace, async t => {
  const f = fixture(t);
  f.state.boot = 'win32:d0cd612f-ecf6-11f1-bddc-b08027d179ae';
  await assert.rejects(f.capture(), denied);
  f.state.boot = '';
  await assert.rejects(f.capture(), denied);
  f.unchanged();
});

test('Windows cutover produces identical reboot fingerprints across repeated lockfile recreations and admits after one reboot',
  { skip: process.platform !== 'win32' && 'Windows singleton lockfile skip applies on win32 only' }, async t => {
    const f = fixture(t);
    const lockPath = join(f.profile, 'lockfile');
    const baseAcquire = f.ports.acquire;
    f.ports.acquire = async (dir) => {
      const barrier = await baseAcquire(dir);
      if (existsSync(lockPath)) unlinkSync(lockPath);
      writeFileSync(lockPath, '');
      return {
        ...barrier,
        async release() {
          if (existsSync(lockPath)) unlinkSync(lockPath);
          await barrier.release();
        },
      };
    };

    const readRebootFingerprint = () => {
      const db = new DatabaseSync(f.file, { readOnly: true });
      try {
        return db.prepare('SELECT fingerprint FROM windows_reboot WHERE id=1').get()?.fingerprint;
      } finally { db.close(); }
    };

    const fingerprints: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      await assert.rejects(f.launch(), reboot);
      assert.equal(existsSync(lockPath), false);
      fingerprints.push(readRebootFingerprint());
    }
    assert.equal(typeof fingerprints[0], 'string');
    assert.equal(fingerprints[1], fingerprints[0]);
    assert.equal(fingerprints[2], fingerprints[0]);

    f.state.boot = bootId();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60000 });
    f.state.sample.started = Date.now() - 1000;
    const host = await f.launch();
    try {
      host.admission!.assertCurrent();
      await host.finishCleanShutdown();
    } finally { await host.closeAfterShutdown(host.release); }
    assert.equal(handoverState(f.ledger), 'host');
  });

test('Fast Startup admits with a valid clean exit across long boot/wake skew (both same and changed boot ID), and refuses without clean as WRITER_RESTART_REQUIRED', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  const coldStart = f.state.sample.started;
  const first = await f.launch();
  try {
    first.admission!.assertCurrent();
    await first.finishCleanShutdown();
  } finally { await first.closeAfterShutdown(first.release); }

  const threeHoursLater = Date.now() + 3 * 60 * 60 * 1000;
  t.mock.timers.setTime(threeHoursLater);
  f.state.sample.bootType = 1;
  f.state.sample.started = coldStart;
  f.state.sample.eventStarted = threeHoursLater - 10_000;

  const resumedSameBoot = await f.launch();
  try {
    resumedSameBoot.admission!.assertCurrent();
    await resumedSameBoot.finishCleanShutdown();
  } finally { await resumedSameBoot.closeAfterShutdown(resumedSameBoot.release); }

  const sixHoursLater = threeHoursLater + 3 * 60 * 60 * 1000;
  t.mock.timers.setTime(sixHoursLater);
  f.state.boot = bootId();
  f.state.sample.eventStarted = sixHoursLater - 10_000;
  const resumedDiffBoot = await f.launch();
  try {
    resumedDiffBoot.admission!.assertCurrent();
  } finally { await resumedDiffBoot.closeAfterShutdown(resumedDiffBoot.release); }

  const nineHoursLater = sixHoursLater + 3 * 60 * 60 * 1000;
  t.mock.timers.setTime(nineHoursLater);
  f.state.sample.eventStarted = nineHoursLater - 10_000;
  await assert.rejects(f.launch(), reboot);

  f.state.boot = bootId();
  await assert.rejects(f.launch(), reboot);
});

test('Fast Startup rejects profile tampering, post-wake receipt modification, clock tampering, non-Fast-Startup hybrid types and stale cold boot events', inPlace, async t => {
  const f = fixture(t);
  await f.prepare();
  const coldStart = f.state.sample.started;
  const first = await f.launch();
  try {
    first.admission!.assertCurrent();
    await first.finishCleanShutdown();
  } finally { await first.closeAfterShutdown(first.release); }

  const wakeBase = Date.now() + 3 * 60 * 60 * 1000;
  t.mock.timers.setTime(wakeBase);
  f.state.sample.started = coldStart;

  f.state.sample.bootType = 1;
  f.state.sample.eventStarted = coldStart - 121_000;
  await assert.rejects(f.launch(), denied);

  f.state.sample.eventStarted = wakeBase + 121_000;
  await assert.rejects(f.launch(), denied);

  f.state.sample.bootType = 0;
  f.state.sample.eventStarted = coldStart + 121_000;
  await assert.rejects(f.launch(), denied);

  const prevBoot = f.state.boot;
  f.state.boot = bootId();
  f.state.sample.bootType = 2;
  f.state.sample.eventStarted = wakeBase - 10_000;
  await assert.rejects(f.launch(), reboot);

  f.state.boot = bootId();
  f.state.sample.bootType = 0;
  f.state.sample.started = wakeBase - 5_000;
  f.state.sample.eventStarted = wakeBase - 4_000;
  const second = await f.launch();
  try {
    second.admission!.assertCurrent();
    await second.finishCleanShutdown();
  } finally { await second.closeAfterShutdown(second.release); }

  const nextBootTime = wakeBase + 2 * 60 * 60 * 1000;
  t.mock.timers.setTime(nextBootTime);
  f.state.boot = bootId();
  f.state.sample.bootType = 1;
  const receiptMtimeMs = Number(lstatSync(f.file, { bigint: true }).mtimeNs / 1_000_000n);
  f.state.sample.started = receiptMtimeMs - 10_000;
  f.state.sample.eventStarted = receiptMtimeMs - 5_000;
  await assert.rejects(f.launch(), reboot);

  f.state.boot = prevBoot;
  f.state.sample.started = coldStart;
  f.state.sample.eventStarted = nextBootTime - 5_000;
  writeFileSync(join(f.profile, 'settings.json'), '{"tampered":true}');
  await assert.rejects(f.launch(), reboot);
});
