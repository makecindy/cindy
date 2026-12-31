import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { recordedCutoverScope, retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { markStartupNoticeStart, processAlive, startupNoticeDone, type ChainEnvironment } from '../../../desktop/src/main/startupNoticeChain.js';
import { bootNamed } from '../test-support/boot-identity.js';
import { admitHostProfile } from './handover-admission.js';
import { captureCutoverStartup, openProductionCutover, startHostProfileCutover } from './production-cutover.js';
import { startHostStartupNotice, type HostStartupNoticeHandle } from './startup-notice.js';
import type { WindowsCutoverPorts } from './windows-production-cutover.js';

function fakeNoticeHandle(
  getPid: () => number | undefined,
  lastSpawned?: () => { pid: number; spawnedAt: number } | undefined,
): HostStartupNoticeHandle {
  return {
    pid: getPid,
    ...(lastSpawned ? { lastSpawned } : {}),
    withInspectHold: action => action(),
    close: async () => undefined,
    killSync: () => undefined,
  };
}

async function setupMacCutover(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mac-notice-cutover-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const drizzle = join(root, 'drizzle');
  mkdirSync(profile);
  mkdirSync(drizzle);
  writeFileSync(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  const snapshot = await captureCutoverStartup(profile, true);
  assert.ok(snapshot && !('linux' in snapshot) && !('windows' in snapshot));
  const hostRow = snapshot.before.get(process.pid)!;
  const barrier = async () => {
    const lock = new AbortController();
    return { singletonPid: 77001, signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
  };
  const prior = (await openProductionCutover(profile, snapshot, barrier, async () => new Map([[process.pid, hostRow]])))!;
  try {
    await assert.rejects(admitHostProfile(profile, drizzle, prior.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally {
    await prior.release();
  }
  const secondBoot = () => ({
    ...snapshot,
    boot: { ...snapshot.boot, boot: bootNamed('second') },
    quietSinceBoot: true,
    revision: String(lstatSync(profile, { bigint: true }).ctimeNs),
  });
  return { root, profile, drizzle, hostRow, barrier, secondBoot };
}

test('macOS cutover allows Host-owned notice and helpers, blocks unowned identical-args Cindy and PID reuse', {
  skip: process.platform !== 'darwin', timeout: 30_000,
}, async t => {
  const { profile, drizzle, hostRow, barrier, secondBoot } = await setupMacCutover(t);
  const noticePid = 88001;
  const gpuHelperPid = 88002;
  const rendererHelperPid = 88003;
  const stamp = (name: string) => createHash('sha256').update(`Thu Dec 31 11:00:00 2026/${name}`).digest('hex');

  const cindyRow = (parent: number, name: string) => ({
    parent, identity: stamp(name), stable: false, desktop: true, cindy: true, remote: false, launched: false,
  });

  const withOwnedNotice = new Map([
    [process.pid, hostRow],
    [77001, cindyRow(process.pid, '/Applications/Cindy.app/Contents/MacOS/Cindy')],
    [noticePid, cindyRow(process.pid, '/Applications/Cindy.app/Contents/MacOS/Cindy')],
    [gpuHelperPid, cindyRow(noticePid, '/Applications/Cindy.app/Contents/Frameworks/Cindy Helper (GPU).app/Contents/MacOS/Cindy Helper (GPU)')],
    [rendererHelperPid, cindyRow(noticePid, '/Applications/Cindy.app/Contents/Frameworks/Cindy Helper (Renderer).app/Contents/MacOS/Cindy Helper (Renderer)')],
  ]);

  const unownedSameArgs = new Map([
    ...withOwnedNotice,
    [99001, cindyRow(1, '/Applications/Cindy.app/Contents/MacOS/Cindy')],
  ]);
  const blockedUnowned = (await openProductionCutover(profile, secondBoot(), barrier, async () => unownedSameArgs, fakeNoticeHandle(() => noticePid)))!;
  try {
    await assert.rejects(admitHostProfile(profile, drizzle, blockedUnowned.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally {
    await blockedUnowned.release();
  }

  const reusedPid = new Map([
    [process.pid, hostRow],
    [77001, cindyRow(process.pid, '/Applications/Cindy.app/Contents/MacOS/Cindy')],
    [noticePid, cindyRow(1, '/Applications/Cindy.app/Contents/MacOS/Cindy')],
  ]);
  const blockedReuse = (await openProductionCutover(profile, secondBoot(), barrier, async () => reusedPid, fakeNoticeHandle(() => noticePid)))!;
  try {
    await assert.rejects(admitHostProfile(profile, drizzle, blockedReuse.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally {
    await blockedReuse.release();
  }

  const allowed = (await openProductionCutover(profile, secondBoot(), barrier, async () => withOwnedNotice, fakeNoticeHandle(() => noticePid)))!;
  try {
    const occupancy = await admitHostProfile(profile, drizzle, allowed.cutover);
    occupancy.release();
  } finally {
    await allowed.release();
  }
});

test('macOS previous Host closes its notice child before exit so the next Host passes cutover', {
  skip: process.platform !== 'darwin', timeout: 20_000,
}, async t => {
  const { root, profile, drizzle, hostRow, barrier, secondBoot } = await setupMacCutover(t);
  const chainRoot = join(root, 'chain');
  mkdirSync(chainRoot, { mode: 0o700 });
  const env: ChainEnvironment = { root: chainRoot, uid: process.getuid?.(), now: () => Date.now(), alive: processAlive, updating: () => false };
  t.after(() => startupNoticeDone());
  markStartupNoticeStart({ region: 'global', platform: 'darwin', text: 'Starting…', startedAt: Date.now() - 5000, environment: env });
  const sleeper = join(root, 'notice-child.cjs');
  writeFileSync(sleeper, "process.once('disconnect', () => process.exit(0)); setInterval(() => {}, 1000);\n");

  const firstNotice = startHostStartupNotice({
    region: 'global', platform: 'darwin', electronBinary: process.execPath, scriptPath: sleeper, environment: env,
    spawnChild: (bin, args) => spawn(bin, [args[0]], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }),
  });
  const firstPid = firstNotice.pid();
  assert.ok(firstPid && processAlive(firstPid));
  await firstNotice.close();
  assert.equal(firstNotice.pid(), undefined);
  assert.equal(processAlive(firstPid), false);

  const nextHost = (await openProductionCutover(profile, secondBoot(), barrier, async () => new Map([
    [process.pid, hostRow],
    [77001, { parent: process.pid, identity: createHash('sha256').update('Thu Dec 31 11:00:00 2026/Cindy').digest('hex'), stable: false, desktop: true, cindy: true, remote: false, launched: false }],
  ])))!;
  try {
    const occupancy = await admitHostProfile(profile, drizzle, nextHost.cutover);
    occupancy.release();
  } finally {
    await nextHost.release();
  }
});

interface Win32ProcessRow {
  ProcessId: number;
  ParentProcessId: number;
  SessionId: number;
  CreationDate: bigint;
  Name: string;
  CommandLine: string;
}

function windowsInspectByRule(
  rows: readonly Win32ProcessRow[],
  helperPid: number,
  hostPid: number,
  noticePid?: number,
  lastNotice?: { pid: number; minCreatedTicks: string },
) {
  const child = rows.find(row => row.ProcessId === helperPid);
  assert.ok(child);
  const candidate = noticePid !== undefined ? rows.find(row => row.ProcessId === noticePid) : undefined;
  const notice = candidate && candidate.ParentProcessId === hostPid && candidate.SessionId === child.SessionId && candidate.CreationDate > 0n
    ? candidate : undefined;
  const writers = rows
    .filter(row =>
      /^(Cindy|CindyDev|Electron)\.exe$/i.test(row.Name)
      && row.ProcessId !== helperPid
      && row.ProcessId !== hostPid
      && !(row.ParentProcessId === helperPid && row.SessionId === child.SessionId && row.CreationDate >= child.CreationDate && / --type=/.test(row.CommandLine))
      && !(notice && (row.ProcessId === notice.ProcessId || (row.ParentProcessId === notice.ProcessId && row.SessionId === notice.SessionId && row.CreationDate >= notice.CreationDate && / --type=/.test(row.CommandLine)))),
    )
    .map(row => row.ProcessId);
  const minTicks = lastNotice ? BigInt(lastNotice.minCreatedTicks) : 0n;
  const isExitingNoticeChild = (row: Win32ProcessRow) =>
    !notice && !!lastNotice && row.ParentProcessId === lastNotice.pid && row.SessionId === child.SessionId
    && row.CreationDate >= minTicks && / --type=/.test(row.CommandLine);
  const writerRows = rows.filter(row => writers.includes(row.ProcessId));
  const onlyExitingNotice = writerRows.length > 0 && writerRows.every(isExitingNoticeChild);
  return { writers, notice: notice ? String(notice.CreationDate) : null, onlyProxyHelper: writers.length === 0, onlyExitingNotice };
}

function setupWindowsCutover(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'win-notice-cutover-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'Profile');
  const drizzle = join(root, 'drizzle');
  mkdirSync(profile);
  mkdirSync(drizzle);
  writeFileSync(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  const account = join(profile, 'cindy-example.db');
  const business = new DatabaseSync(account);
  business.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0');");
  business.close();
  prepareMigrationRuntimeManifest(account, drizzle, 0);

  const boot = { boot: 'win32:' + randomUUID(), machine: '1'.repeat(64) };
  const file = join(profile, 'handover-reboot.sqlite');
  const db = new DatabaseSync(file);
  const stat = lstatSync(file, { bigint: true });
  db.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
  db.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)')
    .run(randomBytes(24).toString('hex'), boot.boot, recordedCutoverScope(profile), [stat.ino, stat.birthtimeNs].join('/'), 'fixture', 1);
  db.close();
  return { root, profile, drizzle, boot };
}

test('Windows cutover allows Host-owned notice and helpers, blocks unowned Cindy, PID reuse, and passes after previous Host exits', {
  skip: process.platform === 'linux' && 'Linux admission permits dedicated imports only',
}, async t => {
  const { root, profile, drizzle, boot } = setupWindowsCutover(t);
  const hostPid = 4000;
  const singletonPid = 4001;
  const noticePid = 5001;
  let started = Date.now() - 60_000;
  let extraRows: Win32ProcessRow[] = [];
  let noticeCreated = 1200n;
  let mutateCreatedAfterRound1 = false;
  let inspectCalls = 0;

  const ports: WindowsCutoverPorts = {
    async boot() { return { ...boot }; },
    async acquire(directory) {
      assert.equal(directory, profile);
      const lock = new AbortController();
      return {
        singletonPid,
        signal: lock.signal,
        assertCurrent() { if (lock.signal.aborted) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
        async release() { lock.abort(); },
      };
    },
    async inspect(_directory, helper, _exclusive, passedNoticePid) {
      inspectCalls += 1;
      const created = mutateCreatedAfterRound1 && inspectCalls >= 2 ? noticeCreated + 500n : noticeCreated;
      const rows: Win32ProcessRow[] = [
        { ProcessId: hostPid, ParentProcessId: 100, SessionId: 1, CreationDate: 1000n, Name: 'node.exe', CommandLine: 'node.exe host.mjs' },
        { ProcessId: helper, ParentProcessId: hostPid, SessionId: 1, CreationDate: 1100n, Name: 'Cindy.exe', CommandLine: 'Cindy.exe profile-singleton.cjs' },
        { ProcessId: 4002, ParentProcessId: helper, SessionId: 1, CreationDate: 1105n, Name: 'Cindy.exe', CommandLine: 'Cindy.exe --type=gpu-process' },
        ...extraRows.map(row => row.ProcessId === noticePid ? { ...row, CreationDate: created } : row),
      ];
      const evaluated = windowsInspectByRule(rows, helper, hostPid, passedNoticePid);
      return { bootType: 0, started, singleton: '123456', writers: evaluated.writers, notice: evaluated.notice };
    },
  };

  const launch = async (notice?: HostStartupNoticeHandle) => startHostProfileCutover(
    profile,
    await captureCutoverStartup(profile, true, { enabled: true, ports }),
    drizzle,
    () => false,
    () => {},
    undefined,
    notice,
  );

  await assert.rejects(launch(), { code: 'WRITER_RESTART_REQUIRED' });
  boot.boot = 'win32:' + randomUUID();
  const realNow = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: realNow + 60_000 });
  started = Date.now() - 1000;

  extraRows = [
    { ProcessId: noticePid, ParentProcessId: 3999, SessionId: 1, CreationDate: 1200n, Name: 'Cindy.exe', CommandLine: 'Cindy.exe startup-notice.cjs --cindy-notice-dir=C:\\Temp' },
    { ProcessId: 5002, ParentProcessId: noticePid, SessionId: 1, CreationDate: 1205n, Name: 'Cindy.exe', CommandLine: 'Cindy.exe --type=gpu-process' },
  ];
  await assert.rejects(launch(fakeNoticeHandle(() => undefined)), { code: 'WRITER_STILL_RUNNING' });

  await assert.rejects(launch(fakeNoticeHandle(() => noticePid)), { code: 'WRITER_STILL_RUNNING' });

  extraRows = [
    { ProcessId: noticePid, ParentProcessId: hostPid, SessionId: 1, CreationDate: 1200n, Name: 'Cindy.exe', CommandLine: 'Cindy.exe startup-notice.cjs --cindy-notice-dir=C:\\Temp' },
    { ProcessId: 5002, ParentProcessId: noticePid, SessionId: 1, CreationDate: 1205n, Name: 'Cindy.exe', CommandLine: 'Cindy.exe --type=gpu-process' },
    { ProcessId: 5003, ParentProcessId: noticePid, SessionId: 1, CreationDate: 1206n, Name: 'Cindy.exe', CommandLine: 'Cindy.exe --type=renderer' },
  ];
  inspectCalls = 0;
  mutateCreatedAfterRound1 = true;
  await assert.rejects(launch(fakeNoticeHandle(() => noticePid)), { code: 'HANDOVER_UNVERIFIED' });
  mutateCreatedAfterRound1 = false;

  const chainRoot = join(root, 'chain');
  mkdirSync(chainRoot, { mode: 0o700 });
  const env: ChainEnvironment = { root: chainRoot, uid: process.getuid?.(), now: () => Date.now(), alive: processAlive, updating: () => false };
  t.after(() => startupNoticeDone());
  markStartupNoticeStart({ region: 'global', platform: 'win32', text: 'Starting…', startedAt: Date.now() - 5000, environment: env });
  const sleeper = join(root, 'notice-child.cjs');
  writeFileSync(sleeper, "process.once('disconnect', () => process.exit(0)); setInterval(() => {}, 1000);\n");
  const prevNotice = startHostStartupNotice({
    region: 'global', platform: 'win32', electronBinary: process.execPath, scriptPath: sleeper, environment: env,
    spawnChild: (bin, args) => spawn(bin, [args[0]], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }),
  });
  const prevPid = prevNotice.pid();
  assert.ok(prevPid && processAlive(prevPid));
  await prevNotice.close();
  assert.equal(processAlive(prevPid), false);

  const host = await launch(fakeNoticeHandle(() => noticePid));
  try {
    host.admission!.assertCurrent();
  } finally {
    await host.closeAfterShutdown(host.release);
  }
});

test('Windows cutover waits up to 5s across all 3 inspect rounds for this Host notice helpers to finish exiting, while still blocking unrelated Cindy', {
  skip: process.platform === 'linux' && 'Linux admission permits dedicated imports only',
  timeout: 30_000,
}, async t => {
  const hostPid = 4100;
  const singletonPid = 4101;
  const noticePid = 5101;
  const unixTicks = (ms: number) => BigInt(ms) * 10000n + 621355968000000000n;
  const spawnedAt = Date.now() + 60_000;
  const noticeTicks = unixTicks(spawnedAt);
  let clockOffset = 0;

  async function makeRebootedLauncher(
    rowsForCall: (call: number, helper: number) => Win32ProcessRow[],
  ) {
    const { profile, drizzle, boot } = setupWindowsCutover(t);
    let started = Date.now() - 60_000;
    let inspectCalls = 0;
    let armed = false;
    const ports: WindowsCutoverPorts = {
      async boot() { return { ...boot }; },
      async acquire(directory) {
        assert.equal(directory, profile);
        const lock = new AbortController();
        return {
          singletonPid,
          signal: lock.signal,
          assertCurrent() { if (lock.signal.aborted) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
          async release() { lock.abort(); },
        };
      },
      async inspect(_directory, helper, _exclusive, passedNoticePid, passedLastNotice) {
        inspectCalls += 1;
        const base: Win32ProcessRow[] = [
          { ProcessId: hostPid, ParentProcessId: 100, SessionId: 1, CreationDate: unixTicks(started - 10_000), Name: 'node.exe', CommandLine: 'node.exe host.mjs' },
          { ProcessId: helper, ParentProcessId: hostPid, SessionId: 1, CreationDate: unixTicks(started - 5_000), Name: 'Cindy.exe', CommandLine: 'Cindy.exe profile-singleton.cjs' },
        ];
        const extras = armed ? rowsForCall(inspectCalls, helper) : [];
        const evaluated = windowsInspectByRule([...base, ...extras], helper, hostPid, passedNoticePid, passedLastNotice);
        return {
          bootType: 0,
          started,
          singleton: '123456',
          writers: evaluated.writers,
          notice: evaluated.notice,
          onlyProxyHelper: evaluated.onlyProxyHelper,
          onlyExitingNotice: evaluated.onlyExitingNotice,
        };
      },
    };
    const launch = async (notice?: HostStartupNoticeHandle) => startHostProfileCutover(
      profile,
      await captureCutoverStartup(profile, true, { enabled: true, ports }),
      drizzle,
      () => false,
      () => {},
      undefined,
      notice,
    );
    await assert.rejects(launch(), { code: 'WRITER_RESTART_REQUIRED' });
    boot.boot = 'win32:' + randomUUID();
    clockOffset += 1000;
    started = spawnedAt - 1000;
    inspectCalls = 0;
    armed = true;
    return { launch, calls: () => inspectCalls };
  }

  t.mock.timers.enable({ apis: ['Date'], now: spawnedAt });

  let liveNotice: number | undefined;
  const spawnedHandle = fakeNoticeHandle(() => liveNotice, () => ({ pid: noticePid, spawnedAt }));

  liveNotice = undefined;
  const round1 = await makeRebootedLauncher(call => call === 1 ? [
    { ProcessId: 5102, ParentProcessId: noticePid, SessionId: 1, CreationDate: noticeTicks + 10n, Name: 'Electron.exe', CommandLine: 'Electron.exe --type=renderer' },
    { ProcessId: 5103, ParentProcessId: noticePid, SessionId: 1, CreationDate: noticeTicks + 20n, Name: 'Electron.exe', CommandLine: 'Electron.exe --type=gpu-process' },
  ] : []);
  const round1Host = await round1.launch(spawnedHandle);
  assert.equal(round1.calls(), 4);
  await round1Host.closeAfterShutdown(round1Host.release);

  liveNotice = noticePid;
  const verifyRounds = await makeRebootedLauncher(call => {
    if (call === 1) {
      liveNotice = undefined;
      return [
        { ProcessId: noticePid, ParentProcessId: hostPid, SessionId: 1, CreationDate: noticeTicks, Name: 'Electron.exe', CommandLine: 'Electron.exe startup-notice.cjs' },
        { ProcessId: 5102, ParentProcessId: noticePid, SessionId: 1, CreationDate: noticeTicks + 10n, Name: 'Electron.exe', CommandLine: 'Electron.exe --type=renderer' },
      ];
    }
    if (call === 2 || call === 4) {
      return [
        { ProcessId: 5102, ParentProcessId: noticePid, SessionId: 1, CreationDate: noticeTicks + 10n, Name: 'Electron.exe', CommandLine: 'Electron.exe --type=renderer' },
      ];
    }
    return [];
  });
  const verifyRoundsHost = await verifyRounds.launch(spawnedHandle);
  assert.equal(verifyRounds.calls(), 5);
  await verifyRoundsHost.closeAfterShutdown(verifyRoundsHost.release);

  liveNotice = undefined;
  const unrelated = await makeRebootedLauncher(() => [
    { ProcessId: 9102, ParentProcessId: 9101, SessionId: 1, CreationDate: noticeTicks + 10n, Name: 'Cindy.exe', CommandLine: 'Cindy.exe --type=renderer' },
  ]);
  await assert.rejects(unrelated.launch(spawnedHandle), { code: 'WRITER_STILL_RUNNING' });
  assert.equal(unrelated.calls(), 1);

  const neverSpawned = await makeRebootedLauncher(() => [
    { ProcessId: 5102, ParentProcessId: noticePid, SessionId: 1, CreationDate: noticeTicks + 10n, Name: 'Electron.exe', CommandLine: 'Electron.exe --type=renderer' },
  ]);
  await assert.rejects(neverSpawned.launch(fakeNoticeHandle(() => undefined)), { code: 'WRITER_STILL_RUNNING' });
  assert.equal(neverSpawned.calls(), 1);

  const stuck = await makeRebootedLauncher(() => [
    { ProcessId: 5102, ParentProcessId: noticePid, SessionId: 1, CreationDate: noticeTicks + 10n, Name: 'Electron.exe', CommandLine: 'Electron.exe --type=renderer' },
  ]);
  const startedWait = performance.now();
  await assert.rejects(stuck.launch(spawnedHandle), { code: 'WRITER_STILL_RUNNING' });
  assert.ok(performance.now() - startedWait >= 4500, 'exiting notice retry must time out after ~5s');
  assert.ok(stuck.calls() > 1);
  assert.ok(clockOffset > 0);
});
