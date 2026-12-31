import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  readDbSlimmingRequest,
  writeDbSlimmingRequest,
  type DbSlimmingRequestRecord,
} from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import {
  matchesMaintenanceDirectoryIdentity,
  openMaintenanceDirectory,
} from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import {
  HistoryWriteIsolation,
  HistoryWriteTargetBusy,
  physicalHistoryDirectory,
  samePersistedHistoryResource,
} from '../history-write-isolation.js';
import {
  createDbSlimmingReceipt,
  dbSlimmingRequestDigest,
  readDatabaseFileIdentity,
} from './dbSlimmingReceiptJournalCore.js';
import { createDbSlimmingStartupHandoverGate } from './dbSlimmingStartupHandoverCore.js';

async function installStatOverride(t: TestContext, root: string) {
  const realDev = fs.lstatSync(root, { bigint: true }).dev;
  let shift = 0n;
  let forceZeroBirth = false;

  const translatePath = (value: unknown): unknown => {
    if (shift === 0n || process.platform !== 'darwin') return value;
    const shiftedPrefix = `/.vol/${realDev + shift}/`;
    const realPrefix = `/.vol/${realDev}/`;
    if (typeof value === 'string' && value.startsWith(shiftedPrefix)) {
      return realPrefix + value.slice(shiftedPrefix.length);
    }
    if (Buffer.isBuffer(value)) {
      const text = value.toString('utf8');
      if (text.startsWith(shiftedPrefix)) {
        return Buffer.from(realPrefix + text.slice(shiftedPrefix.length), 'utf8');
      }
    }
    return value;
  };

  const rewriteStat = <T>(stat: T): T => {
    if (!stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
    const entry = stat as { dev: bigint | number; birthtimeNs?: bigint | number };
    if (shift !== 0n && BigInt(entry.dev) === realDev) {
      entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
    }
    if (forceZeroBirth && 'birthtimeNs' in entry && entry.birthtimeNs !== undefined) {
      entry.birthtimeNs = typeof entry.birthtimeNs === 'bigint' ? 0n : 0;
    }
    return stat;
  };

  const handle = await fs.promises.open(root);
  const fileHandleProto = Object.getPrototypeOf(handle) as object;
  await handle.close();

  const originals: Array<[object, string, unknown]> = [];
  const patch = (
    owner: object,
    name: string,
    wrap: (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
  ) => {
    const orig = Reflect.get(owner, name) as (...args: unknown[]) => unknown;
    originals.push([owner, name, orig]);
    Reflect.set(owner, name, wrap(orig));
  };

  for (const [owner, name] of [[fs, 'lstatSync'], [fs, 'statSync']] as Array<[object, string]>) {
    patch(owner, name, (orig) => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return rewriteStat(Reflect.apply(orig, this, args));
    });
  }
  patch(fs, 'fstatSync', (orig) => function (this: unknown, ...args: unknown[]) {
    return rewriteStat(Reflect.apply(orig, this, args));
  });
  for (const [owner, name] of [[fs.promises, 'lstat'], [fs.promises, 'stat']] as Array<[object, string]>) {
    patch(owner, name, (orig) => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return Promise.resolve(Reflect.apply(orig, this, args)).then(rewriteStat);
    });
  }
  patch(fileHandleProto, 'stat', (orig) => function (this: unknown, ...args: unknown[]) {
    return Promise.resolve(Reflect.apply(orig, this, args)).then(rewriteStat);
  });

  const origRealpath = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;
  originals.push([fs, 'realpathSync', origRealpath]);
  const wrappedRealpath = Object.assign(
    function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return Reflect.apply(origRealpath, this, args);
    },
    {
      native(this: unknown, ...args: unknown[]) {
        if (args.length > 0) args[0] = translatePath(args[0]);
        return Reflect.apply(origRealpathNative, this, args);
      },
    },
  );
  Reflect.set(fs, 'realpathSync', wrappedRealpath);

  for (const [owner, name] of [
    [fs, 'openSync'], [fs, 'mkdirSync'], [fs, 'readdirSync'], [fs, 'unlinkSync'], [fs, 'rmSync'],
    [fs, 'renameSync'], [fs, 'linkSync'],
    [fs.promises, 'open'], [fs.promises, 'mkdir'], [fs.promises, 'readdir'],
    [fs.promises, 'unlink'], [fs.promises, 'rm'], [fs.promises, 'rename'],
  ] as Array<[object, string]>) {
    patch(owner, name, (orig) => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      if ((name === 'renameSync' || name === 'linkSync' || name === 'rename') && args.length > 1) {
        args[1] = translatePath(args[1]);
      }
      return Reflect.apply(orig, this, args);
    });
  }
  syncBuiltinESMExports();

  t.after(() => {
    for (const [owner, name, orig] of originals.reverse()) Reflect.set(owner, name, orig);
    syncBuiltinESMExports();
  });

  return {
    bump(files: readonly string[] = []) {
      const before = files.map((file) => fs.lstatSync(file, { bigint: true }));
      shift += 3n;
      for (const [index, file] of files.entries()) {
        const after = fs.lstatSync(file, { bigint: true });
        assert.notEqual(after.dev, before[index]!.dev);
        assert.deepEqual([after.ino, after.birthtimeNs], [before[index]!.ino, before[index]!.birthtimeNs]);
      }
    },
    setZeroBirth(enabled: boolean) {
      forceZeroBirth = enabled;
    },
  };
}

async function withPlatformAsync<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

test('A15 openMaintenanceDirectory tolerates persisted reboot st_dev drift only when opted in, while rejecting replaced dirs, volume roots on legacy records, Windows, zero birthtime, and default strict checks', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a15-backup-dir-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const override = await installStatOverride(t, root);

  const backupDir = path.join(root, 'backup');
  fs.mkdirSync(backupDir, { recursive: true });

  const openedBefore = openMaintenanceDirectory(backupDir);
  const savedLegacyId = openedBefore.identity;
  const savedPersistedId = openedBefore.persistedIdentity!;
  assert.ok(savedPersistedId.split(':').length === 3);
  openedBefore.close();

  override.bump([backupDir]);

  assert.throws(
    () => openMaintenanceDirectory(backupDir, { expectedIdentity: savedPersistedId }),
    /Backup directory authorization changed/,
  );
  assert.throws(
    () => openMaintenanceDirectory(backupDir, { expectedIdentity: savedLegacyId }),
    /Backup directory authorization changed/,
  );

  const reopenedNew = openMaintenanceDirectory(backupDir, {
    expectedIdentity: savedPersistedId,
    allowPersistedDeviceDrift: true,
  });
  reopenedNew.close();
  const reopenedLegacy = openMaintenanceDirectory(backupDir, {
    expectedIdentity: savedLegacyId,
    allowPersistedDeviceDrift: true,
  });
  reopenedLegacy.close();

  assert.equal(
    matchesMaintenanceDirectoryIdentity(reopenedNew, savedPersistedId, {
      allowPersistedDeviceDrift: true,
      platform: 'win32',
    }),
    false,
  );
  assert.equal(
    matchesMaintenanceDirectoryIdentity(
      { ...reopenedNew, isVolumeRoot: true },
      savedLegacyId,
      { allowPersistedDeviceDrift: true, platform: 'darwin' },
    ),
    false,
  );
  assert.equal(
    matchesMaintenanceDirectoryIdentity(
      { ...reopenedNew, isVolumeRoot: true },
      savedPersistedId,
      { allowPersistedDeviceDrift: true, platform: 'darwin' },
    ),
    true,
  );
  assert.equal(
    matchesMaintenanceDirectoryIdentity(
      { ...reopenedNew, birthtimeNs: (reopenedNew.birthtimeNs ?? 1n) + 1n, isVolumeRoot: true },
      savedPersistedId,
      { allowPersistedDeviceDrift: true, platform: 'darwin' },
    ),
    false,
  );

  override.setZeroBirth(true);
  const zeroBefore = openMaintenanceDirectory(backupDir);
  const zeroId = zeroBefore.identity;
  zeroBefore.close();
  override.bump([backupDir]);
  assert.throws(
    () => openMaintenanceDirectory(backupDir, { expectedIdentity: zeroId, allowPersistedDeviceDrift: true }),
    /Backup directory authorization changed/,
  );
  override.setZeroBirth(false);

  fs.rmSync(backupDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  assert.throws(
    () => openMaintenanceDirectory(backupDir, { expectedIdentity: savedPersistedId, allowPersistedDeviceDrift: true }),
    /Backup directory authorization changed/,
  );
  assert.throws(
    () => openMaintenanceDirectory(backupDir, { expectedIdentity: savedLegacyId, allowPersistedDeviceDrift: true }),
    /Backup directory authorization changed/,
  );
});

test('A22 dbSlimmingStartupHandoverGate accepts reboot st_dev drift on the same DB file and refuses replaced DB, Windows, or zero birthtime while preserving the original DB', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a22-slimming-gate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const override = await installStatOverride(t, root);

  const setupCase = (name: string) => {
    const profile = path.join(root, name);
    fs.mkdirSync(profile, { recursive: true });
    const dbFile = path.join(profile, 'cindy-owner-1.db');
    fs.writeFileSync(dbFile, 'original-db-bytes');
    const reqId = randomUUID();
    const request: DbSlimmingRequestRecord = {
      version: 1,
      id: reqId,
      ownerId: 'owner-1',
      createdAt: Date.now(),
      scannedAt: Date.now(),
      archivedBeforeMs: Date.now(),
      archiveAgeMonths: 6,
      includeActiveTasks: false,
      activeTaskCount: 0,
      deletedTaskCount: 1,
      archivedTaskCount: 1,
      messageCount: 10,
      estimatedMessageBytes: 1000,
      beforeBytes: 10000,
      backupEnabled: false,
      phase: 'scheduled',
    };
    writeDbSlimmingRequest(profile, request);
    createDbSlimmingReceipt(profile, {
      id: reqId,
      ownerId: 'owner-1',
      botId: '__db_slimming__',
      pid: process.pid,
      processToken: 'maintenance-v1:' + randomUUID(),
      processIdentity: { startedAtMs: Date.now(), executablePath: process.execPath },
      requestDigest: dbSlimmingRequestDigest(request),
      databaseIdentity: readDatabaseFileIdentity(dbFile),
    });
    let ran = false;
    const gate = createDbSlimmingStartupHandoverGate({
      resolveSuccessor: async () => ({
        target: { receipt: { receiptId: reqId, ownerId: 'owner-1', botId: '__db_slimming__' } },
      } as never),
      writerCheck: () => async () => {},
      run: async () => {
        ran = true;
        return { handled: true, originalDatabaseReady: true } as never;
      },
    });
    const invoke = () => gate({
      userDataDir: profile,
      dbFilePath: dbFile,
      ownerId: 'owner-1',
      leaseKind: 'writer',
    } as never);
    return { profile, dbFile, invoke, wasRun: () => ran };
  };

  const drifted = setupCase('drifted');
  override.bump([drifted.dbFile]);
  const driftedOut = await drifted.invoke();
  assert.equal(drifted.wasRun(), true);
  assert.equal(driftedOut.handled, true);

  const winCase = setupCase('win-case');
  override.bump([winCase.dbFile]);
  await withPlatformAsync('win32', async () => {
    const out = await winCase.invoke();
    assert.equal(winCase.wasRun(), false);
    assert.equal(out.handled, false);
    assert.equal(fs.readFileSync(winCase.dbFile, 'utf8'), 'original-db-bytes');
  });

  override.setZeroBirth(true);
  const zeroCase = setupCase('zero-birth');
  override.bump([zeroCase.dbFile]);
  const zeroOut = await zeroCase.invoke();
  assert.equal(zeroCase.wasRun(), false);
  assert.equal(zeroOut.handled, false);
  assert.equal(fs.readFileSync(zeroCase.dbFile, 'utf8'), 'original-db-bytes');
  override.setZeroBirth(false);

  const replaced = setupCase('replaced');
  fs.rmSync(replaced.dbFile);
  fs.writeFileSync(replaced.dbFile, 'swapped-db-bytes');
  const replacedOut = await replaced.invoke();
  assert.equal(replaced.wasRun(), false);
  assert.equal(replacedOut.handled, false);
  assert.equal(fs.readFileSync(replaced.dbFile, 'utf8'), 'swapped-db-bytes');
  assert.ok(readDbSlimmingRequest(replaced.profile, false) !== null);
});

test('A18 HistoryWriteIsolation keeps its fence across reboot st_dev drift for new and legacy rows while keeping in-process identity strict and unblocking replaced directories', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a18-history-iso-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const override = await installStatOverride(t, root);

  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const iso = new HistoryWriteIsolation(path.join(root, 'iso.db'));
  t.after(() => iso.close());

  const beforeResource = physicalHistoryDirectory(workDir);
  iso.claim('exec-1', { resources: [beforeResource], executor: 'claude', baseline: 'b1' });

  override.bump([workDir]);
  const afterResource = physicalHistoryDirectory(workDir);
  assert.notEqual(afterResource, beforeResource);
  assert.equal(iso.pending(afterResource), 'exec-1');
  assert.throws(
    () => iso.claim('exec-2', { resources: [afterResource], executor: 'claude', baseline: 'b2' }),
    HistoryWriteTargetBusy,
  );
  assert.equal(iso.hasExecution('exec-2'), false);
  assert.equal(samePersistedHistoryResource(afterResource, beforeResource, { platform: 'win32' }), false);

  const legacyDir = path.join(root, 'legacy-work');
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyStat = fs.statSync(legacyDir, { bigint: true });
  const legacyResource = JSON.stringify(['directory', legacyStat.dev.toString(), legacyStat.ino.toString()]);
  iso.claim('exec-legacy', { resources: [legacyResource], executor: 'claude', baseline: 'b0' });
  override.bump([legacyDir]);
  const liveLegacyDir = physicalHistoryDirectory(legacyDir);
  assert.equal(iso.pending(liveLegacyDir), 'exec-legacy');
  assert.throws(
    () => iso.claim('exec-legacy-2', { resources: [liveLegacyDir], executor: 'claude', baseline: 'b0-next' }),
    HistoryWriteTargetBusy,
  );
  assert.equal(samePersistedHistoryResource(liveLegacyDir, legacyResource, { platform: 'win32' }), false);

  // Same inode but different positive birthtimeNs on both sides (reused inode after replace) must not match.
  const reusedInodeSameDev = JSON.stringify([
    'directory',
    legacyStat.dev.toString(),
    legacyStat.ino.toString(),
    (legacyStat.birthtimeNs + 999n).toString(),
  ]);
  const orig4Tuple = JSON.stringify([
    'directory',
    legacyStat.dev.toString(),
    legacyStat.ino.toString(),
    legacyStat.birthtimeNs.toString(),
  ]);
  assert.equal(samePersistedHistoryResource(reusedInodeSameDev, orig4Tuple), false);

  fs.rmSync(workDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const replacedResource = physicalHistoryDirectory(workDir);
  assert.equal(iso.pending(replacedResource), undefined);
  assert.doesNotThrow(() => iso.claim('exec-replaced', { resources: [replacedResource], executor: 'claude', baseline: 'b3' }));

  // Filesystem without birthtimeNs (birthtimeNs === 0n): conservative fail-closed on non-Windows when st_dev drifts.
  const zeroDir = path.join(root, 'zero-work');
  fs.mkdirSync(zeroDir, { recursive: true });
  override.setZeroBirth(true);
  const zeroBefore = physicalHistoryDirectory(zeroDir);
  assert.equal((JSON.parse(zeroBefore) as unknown[]).length, 3);
  iso.claim('exec-zero', { resources: [zeroBefore], executor: 'claude', baseline: 'bz1' });
  override.bump([zeroDir]);
  const zeroAfter = physicalHistoryDirectory(zeroDir);
  assert.notEqual(zeroAfter, zeroBefore);
  assert.equal(iso.pending(zeroAfter), 'exec-zero');
  assert.throws(
    () => iso.claim('exec-zero-2', { resources: [zeroAfter], executor: 'claude', baseline: 'bz2' }),
    HistoryWriteTargetBusy,
  );
  assert.equal(iso.hasExecution('exec-zero-2'), false);
  assert.equal(samePersistedHistoryResource(zeroAfter, zeroBefore, { platform: 'win32' }), false);

  // Live missing birthtimeNs vs recorded 4-tuple with positive birthtimeNs also stays fail-closed on non-Windows.
  const zeroAfterParsed = JSON.parse(zeroAfter) as [string, string, string];
  const recorded4WithDrift = JSON.stringify(['directory', String(BigInt(zeroAfterParsed[1]) + 17n), zeroAfterParsed[2], '123456789']);
  assert.equal(samePersistedHistoryResource(zeroAfter, recorded4WithDrift), true);
  assert.equal(samePersistedHistoryResource(zeroAfter, recorded4WithDrift, { platform: 'win32' }), false);
  override.setZeroBirth(false);
});
