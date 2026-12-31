import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { enterLegacyWriter, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { recordedCutoverScope } from '../../../desktop/src/main/host-cutover-launch.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import type { WindowsCutoverPorts } from './windows-production-cutover.js';
import { captureCutoverStartup, startHostProfileCutover } from './production-cutover.js';

const profileHolderScript = `
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($env:CUTOVER_FILE, 'CreateNew', 'ReadWrite', 'None')
try {
  $holder = [System.Diagnostics.Process]::GetCurrentProcess()
  do {
    [Console]::Out.WriteLine("$PID $($holder.StartTime.ToFileTimeUtc())")
    [Console]::Out.Flush()
  } while ([Console]::In.ReadLine() -eq 'identity')
} finally {
  $file.Dispose()
}
`;

test('Windows startup without the release gate never accepts a Desktop witness', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'windows-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await captureCutoverStartup(root), undefined);
  await assert.rejects(captureCutoverStartup(root, true), { code: 'HANDOVER_UNVERIFIED' });
  await writeFile(join(root, 'handover-reboot.sqlite'), 'not a valid receipt');
  await assert.rejects(captureCutoverStartup(root), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(captureCutoverStartup(root, true), { code: 'HANDOVER_UNVERIFIED' });
});

test('a packaged startup mutex excludes a second launcher while a generation owns its profile handle', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cutover-win-'));
  const file = join(root, 'synthetic-owner');
  const opts = { userDataDir: root, programName: 'CindyCutoverTest' + randomUUID(), timeoutMs: 200 };
  const holder = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command', profileHolderScript,
  ], { env: { ...process.env, CUTOVER_FILE: file }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const closed = once(holder, 'close');
  const output = createInterface({ input: holder.stdout, crlfDelay: Infinity });
  const identities = output[Symbol.asyncIterator]();
  const holderExited = closed.then(([code, signal]) => {
    throw new Error(`Profile holder exited before reporting its identity (code=${code}, signal=${signal})`);
  });
  const readHolderIdentity = async () => {
    const { done, value } = await Promise.race([identities.next(), holderExited]);
    assert.ok(!done, 'Profile holder closed its identity stream');
    return value;
  };
  try {
    const first = await readHolderIdentity();
    assert.match(first, new RegExp(`^${holder.pid} [1-9]\\d*$`));
    const barrier = await acquireWindowsPackagedInstanceBarrier(opts);
    try {
      assert.equal(barrier.isHeld(), true);
      await assert.rejects(acquireWindowsPackagedInstanceBarrier(opts), /busy/);
      holder.stdin.write('identity\n');
      assert.equal(await readHolderIdentity(), first);
      await assert.rejects(open(file, 'r+'), { code: /^(?:EBUSY|EACCES|EPERM)$/ });
      holder.stdin.end('\n');
      assert.deepEqual(await closed, [0, null]);
      await (await open(file, 'r+')).close();
      assert.equal(barrier.isHeld(), true);
    } finally { await barrier.release(); }
    const successor = await acquireWindowsPackagedInstanceBarrier(opts);
    try { assert.equal(successor.isHeld(), true); } finally { await successor.release(); }
  } finally {
    output.close();
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

function recordedId(file: string) {
  const stat = lstatSync(file, { bigint: true });
  return [stat.ino, stat.birthtimeNs].join('/');
}

function physicalId(file: string) {
  return [lstatSync(file, { bigint: true }).dev, recordedId(file)].join('/');
}

async function windowsReceipt(t: TestContext) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 't1-windows-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'Profile');
  const drizzle = join(root, 'drizzle');
  mkdirSync(profile);
  mkdirSync(drizzle);
  await writeFile(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  const account = join(profile, 'cindy-windows.db');
  const db = new DatabaseSync(account);
  try {
    db.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE tasks(id); INSERT INTO tasks VALUES(23)");
  } finally { db.close(); }
  prepareMigrationRuntimeManifest(account, drizzle, 0);
  const bytes = readFileSync(account);
  const file = join(profile, 'handover-reboot.sqlite');
  const boot = { boot: 'win32:v2:' + randomUUID(), machine: 'a'.repeat(64) };
  const store = new DatabaseSync(file);
  try {
    store.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
    store.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)')
      .run(randomBytes(24).toString('hex'), boot.boot, recordedCutoverScope(profile), recordedId(file), 'local-v1', 4);
  } finally { store.close(); }
  const row = (sql: string) => {
    const reader = new DatabaseSync(file, { readOnly: true });
    try { return reader.prepare(sql).get(); } finally { reader.close(); }
  };
  const inspections: boolean[] = [];
  const state = { busyAt: 0, started: Date.now() - 60000, released: 0 };
  const ports: WindowsCutoverPorts = {
    async boot() { return { ...boot }; },
    async acquire(directory) {
      assert.equal(directory, profile);
      inspections.length = 0;
      const lock = new AbortController();
      return { singletonPid: 77, signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
    },
    async inspect(directory, pid, exclusive) {
      assert.equal(directory, profile);
      assert.equal(pid, 77);
      const writers = inspections.push(exclusive) === state.busyAt ? [91] : [];
      return { bootType: 0, started: state.started, singleton: '234567', writers };
    },
  };
  const capture = (directory = profile) => captureCutoverStartup(directory, true, { enabled: true, ports });
  const launch = async (startup = capture()) =>
    startHostProfileCutover(profile, await startup, drizzle, () => false, () => state.released++);
  return { file, profile, boot, state, inspections, row, capture, launch, intact: () => assert.deepEqual(readFileSync(account), bytes) };
}

test('T1 Windows accepts only a single physical receipt for the captured profile and generation', async t => {
  const f = await windowsReceipt(t);
  const denied = { code: 'HANDOVER_UNVERIFIED' };
  if (process.platform === 'win32') await assert.rejects(captureCutoverStartup(f.profile, true), denied);
  const startup = await f.capture();
  assert.ok(startup && 'windows' in startup);
  const alias = f.profile + '-alias';
  symlinkSync(f.profile, alias, 'junction');
  await assert.rejects(f.capture(alias), denied);
  linkSync(f.file, f.file + '.link');
  await assert.rejects(f.capture(), denied);
  unlinkSync(f.file + '.link');
  if (process.platform !== 'win32') {
    renameSync(f.file, f.file + '.old');
    symlinkSync(f.file + '.old', f.file);
    await assert.rejects(f.capture(), denied);
    unlinkSync(f.file);
    renameSync(f.file + '.old', f.file);
  }
  const edit = (sql: string) => {
    const db = new DatabaseSync(f.file);
    try { db.exec(sql); } finally { db.close(); }
  };
  edit('UPDATE transport_close SET generation=5');
  await assert.rejects(f.launch(Promise.resolve(startup)), denied);
  edit("UPDATE transport_close SET scope='foreign'");
  await assert.rejects(f.capture(), denied);
  assert.equal(f.row("SELECT 1 FROM sqlite_schema WHERE name='windows_reboot'"), undefined);
  f.intact();
});

test('T1 Windows binds the first reboot witness to the receipt and seals the ledger only after the last writer exits', {
  skip: process.platform === 'linux',
}, async t => {
  const f = await windowsReceipt(t);
  const busy = { code: 'WRITER_STILL_RUNNING' };
  const reboot = { code: 'WRITER_RESTART_REQUIRED' };
  const digest = createHash('sha256').update(JSON.stringify(f.row('SELECT * FROM transport_close'))).digest('hex');
  const witness = () => f.row('SELECT * FROM windows_reboot WHERE id=1')!;
  f.state.busyAt = 1;
  await assert.rejects(f.launch(), busy);
  assert.equal(f.row("SELECT 1 FROM sqlite_schema WHERE name='windows_reboot'"), undefined);
  f.state.busyAt = 0;
  await assert.rejects(f.launch(), reboot);
  const first = witness();
  assert.equal(first.receipt, digest);
  assert.equal(first.machine, f.boot.machine);
  assert.equal(first.boot, f.boot.boot);
  assert.equal(first.clean, null);
  assert.match(String(first.fingerprint), /^[a-f0-9]{64}$/);
  await assert.rejects(f.launch(), reboot);
  assert.deepEqual(witness(), first);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60000 });
  f.boot.boot = 'win32:v2:' + randomUUID();
  f.state.started = Date.now() - 1000;
  f.state.busyAt = 3;
  await assert.rejects(f.launch(), busy);
  assert.deepEqual(f.inspections, [true, true, false]);
  assert.deepEqual(witness(), first);
  assert.throws(() => enterLegacyWriter(f.profile), { code: 'HOST_PROFILE_ADOPTED' });
  f.intact();
  f.state.busyAt = 0;
  for (let run = 1; run <= 2; run++) {
    const host = await f.launch();
    try {
      host.admission!.assertCurrent();
      assert.deepEqual(f.inspections, [true, true, false]);
      await host.finishCleanShutdown();
    } finally { await host.closeAfterShutdown(host.release); }
    const clean = witness();
    assert.equal(clean.receipt, digest);
    assert.equal(clean.boot, f.boot.boot);
    assert.equal(clean.clean, physicalId(join(f.profile, WRITER_ADMISSION_LEDGER_FILE)));
    assert.equal(f.state.released, 4 + run);
    f.intact();
  }
});
