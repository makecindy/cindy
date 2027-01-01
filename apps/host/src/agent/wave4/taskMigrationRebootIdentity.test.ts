import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createBetterSqliteDatabase } from '../../../../desktop/src/main/localDb/betterSqliteFactory.js';
import { samePersistedDigest } from '../../../../desktop/src/main/restartStableIdentityCore.js';
import {
  captureTaskRepository,
  copyDirectory,
  projectDatabaseIdentity,
  samePersistedCopyDirectory,
  samePersistedDatabaseIdentity,
  verifyCommittedCopyProject,
  verifyTaskRepository,
} from '../../../../desktop/src/main/task-migration/copyReceiptCore.js';
import {
  captureExistingProject,
  verifyActiveProject,
} from '../../../../desktop/src/main/task-migration/existingProjectCore.js';
import {
  sameTaskGitRecoveryStamp,
  taskGitRecoveryStamp,
  taskGitStamp,
} from '../../../../desktop/src/main/task-migration/taskGitCore.js';
import { setupLocalTaskGit } from '../../test-support/taskGitFixture.js';
import { taskArrival } from './taskArrivalCore.js';
import { moveRevisionDigests } from './taskMoveCore.js';
import { removeTaskTree, taskTreeDigest } from './taskWorkspaceCore.js';
import { taskWaitWitness } from './taskWaitingCore.js';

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

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

function initGitRepo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  setupLocalTaskGit(dir);
}

test('A8 copyReceiptCore & taskGitCore tolerate reboot st_dev drift while rejecting replaced dirs, Windows, zero birthtime, and in-process drift', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a8-copy-receipt-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const override = await installStatOverride(t, root);

  const dbPath = path.join(root, 'cindy.db');
  const native = createBetterSqliteDatabase(dbPath);
  t.after(() => native.close());
  const dbClient = { withMemberDatabase: <T>(fn: (db: typeof native) => T) => fn(native) };

  const repoDir = path.join(root, 'project-repo');
  initGitRepo(repoDir);
  const strictGitBefore = taskGitStamp(repoDir);
  const savedDir = copyDirectory(repoDir);
  const savedDb = projectDatabaseIdentity(dbClient);
  const savedRepo = captureTaskRepository(dbClient as never, repoDir, strictGitBefore);
  const dividerId = randomUUID();
  const record = {
    workingDir: repoDir,
    copyProof: {
      directory: savedDir,
      dividerId,
      repository: savedRepo,
      images: { database: savedDb, refs: [], messages: { ids: [], digest: '0'.repeat(64) } },
    },
  };

  override.bump([repoDir, dbPath, path.join(repoDir, '.git')]);
  assert.notEqual(copyDirectory(repoDir), savedDir);
  assert.notEqual(projectDatabaseIdentity(dbClient), savedDb);
  assert.notEqual(taskGitStamp(repoDir), strictGitBefore);

  assert.equal(samePersistedCopyDirectory(repoDir, savedDir), true);
  assert.equal(samePersistedDatabaseIdentity(dbClient, savedDb), true);
  assert.equal(sameTaskGitRecoveryStamp(repoDir, savedRepo.recovery), true);
  assert.doesNotThrow(() => verifyTaskRepository(dbClient as never, repoDir, savedRepo));
  assert.doesNotThrow(() => verifyCommittedCopyProject(dbClient as never, record as never));

  assert.equal(samePersistedCopyDirectory(repoDir, savedDir, { platform: 'win32' }), false);
  assert.equal(samePersistedDatabaseIdentity(dbClient, savedDb, { platform: 'win32' }), false);
  assert.equal(sameTaskGitRecoveryStamp(repoDir, savedRepo.recovery, { platform: 'win32' }), false);

  override.setZeroBirth(true);
  const zeroDir = copyDirectory(repoDir);
  const zeroDb = projectDatabaseIdentity(dbClient);
  const zeroGit = taskGitRecoveryStamp(repoDir);
  override.bump([repoDir, dbPath, path.join(repoDir, '.git')]);
  assert.equal(samePersistedCopyDirectory(repoDir, zeroDir), false);
  assert.equal(samePersistedDatabaseIdentity(dbClient, zeroDb), false);
  assert.equal(sameTaskGitRecoveryStamp(repoDir, zeroGit), false);
  override.setZeroBirth(false);

  const movedAway = path.join(root, 'project-repo-old');
  fs.renameSync(repoDir, movedAway);
  initGitRepo(repoDir);
  assert.equal(samePersistedCopyDirectory(repoDir, savedDir), false);
  assert.equal(sameTaskGitRecoveryStamp(repoDir, savedRepo.recovery), false);
  assert.throws(() => verifyCommittedCopyProject(dbClient as never, record as never), /MIGRATION_ID_CONFLICT/);
});

test('A8 existingProjectCore tolerates reboot st_dev drift on verifyActiveProject/reuse while keeping in-process checks strict and rejecting replacements', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a8-existing-proj-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const override = await installStatOverride(t, root);

  const dbPath = path.join(root, 'test.db');
  const native = createBetterSqliteDatabase(dbPath);
  t.after(() => native.close());
  native.exec(`
    CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, source TEXT, remote_host_id TEXT, agent_device_id TEXT, status TEXT);
  `);
  const proj = path.join(root, 'my-proj');
  fs.mkdirSync(proj, { recursive: true });
  const child = path.join(proj, 'cindy-task1');
  native.prepare('INSERT INTO recent_workdirs VALUES (?, ?)').run(proj, Date.now());
  native.prepare("INSERT INTO sessions VALUES ('s1', ?, 'shared', NULL, NULL, 'active')").run(child);

  const dbClient = { withMemberDatabase: <T>(fn: (db: typeof native) => T) => fn(native) };
  const scope = { db: dbClient, assertCurrent: () => {} };

  const captured = captureExistingProject(scope as never, proj);
  captured.create(child);

  override.bump([proj, child, dbPath]);

  assert.throws(() => captured.check(), /MIGRATION_TARGET_UNKNOWN/);

  assert.doesNotThrow(() => verifyActiveProject(scope as never, {
    sessionId: 's1',
    workingDir: child,
    selectedProject: captured.proof,
  } as never));
  const resumed = captureExistingProject(scope as never, proj, captured.proof);
  assert.equal(resumed.reuse(child), true);
  assert.doesNotThrow(() => resumed.check());

  withPlatform('win32', () => {
    assert.throws(() => verifyActiveProject(scope as never, {
      sessionId: 's1',
      workingDir: child,
      selectedProject: captured.proof,
    } as never), /MIGRATION_TARGET_UNKNOWN/);
  });

  override.setZeroBirth(true);
  const zeroCaptured = captureExistingProject(scope as never, proj);
  const zeroChild = path.join(proj, 'cindy-zero');
  zeroCaptured.create(zeroChild);
  override.bump([proj, zeroChild, dbPath]);
  assert.throws(() => captureExistingProject(scope as never, proj, zeroCaptured.proof), /MIGRATION_TARGET_UNKNOWN/);
  override.setZeroBirth(false);

  fs.rmSync(child, { recursive: true });
  fs.mkdirSync(child);
  assert.throws(() => verifyActiveProject(scope as never, {
    sessionId: 's1',
    workingDir: child,
    selectedProject: captured.proof,
  } as never), /MIGRATION_TARGET_UNKNOWN/);
  const afterReplace = captureExistingProject(scope as never, proj, captured.proof);
  assert.throws(() => afterReplace.reuse(child), /MIGRATION_TARGET_UNKNOWN/);
});

test('A8 taskTreeDigest & removeTaskTree tolerate reboot st_dev drift while rejecting replaced trees, mid-delete drift, Windows, and zero birthtime', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a8-tree-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const override = await installStatOverride(t, root);

  const dir = path.join(root, 'cindy-clean');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), 'hello');
  const savedDigest = taskTreeDigest(dir);

  override.bump([dir, path.join(dir, 'sub'), path.join(dir, 'sub', 'a.txt')]);

  withPlatform('win32', () => {
    assert.equal(removeTaskTree(dir, savedDigest, () => {}), false);
    assert.equal(fs.existsSync(dir), true);
  });

  let checkCalls = 0;
  assert.equal(removeTaskTree(dir, savedDigest, () => {
    checkCalls += 1;
    if (checkCalls === 2) {
      override.bump([dir, path.join(dir, 'sub'), path.join(dir, 'sub', 'a.txt')]);
    }
  }), false);
  assert.equal(fs.existsSync(dir), true);

  assert.equal(removeTaskTree(dir, savedDigest, () => {}), true);
  assert.equal(fs.existsSync(dir), false);

  const emptyDir = path.join(root, 'cindy-empty');
  fs.mkdirSync(emptyDir);
  const emptyDigest = taskTreeDigest(emptyDir);
  fs.rmdirSync(emptyDir);
  fs.mkdirSync(emptyDir);
  assert.equal(removeTaskTree(emptyDir, emptyDigest, () => {}), false);
  assert.equal(fs.existsSync(emptyDir), true);

  const zeroDir = path.join(root, 'cindy-zero-tree');
  fs.mkdirSync(zeroDir);
  fs.writeFileSync(path.join(zeroDir, 'f.txt'), 'x');
  override.setZeroBirth(true);
  const zeroDigest = taskTreeDigest(zeroDir);
  override.bump([zeroDir, path.join(zeroDir, 'f.txt')]);
  assert.equal(removeTaskTree(zeroDir, zeroDigest, () => {}), false);
  assert.equal(fs.existsSync(zeroDir), true);
  override.setZeroBirth(false);
});

test('A8 taskArrival tolerates reboot st_dev drift on copyProof.directory and refuses replaced directory', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a8-arrival-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const override = await installStatOverride(t, root);

  const workDir = path.join(root, 'project-arrived');
  fs.mkdirSync(workDir, { recursive: true });
  const savedCopyDir = copyDirectory(workDir);

  override.bump([workDir]);
  assert.equal(samePersistedCopyDirectory(workDir, savedCopyDir), true);

  const replaced = path.join(root, 'project-replaced');
  fs.mkdirSync(replaced, { recursive: true });
  const savedReplacedDir = copyDirectory(replaced);
  fs.rmSync(replaced, { recursive: true });
  fs.mkdirSync(replaced, { recursive: true });
  assert.equal(samePersistedCopyDirectory(replaced, savedReplacedDir), false);

  let enqueued = 0;
  const arrival = taskArrival({
    inputStatus: async () => 'unknown',
    enqueue: async () => { enqueued += 1; return {} as never; },
    getProjection: async () => ({ pendingQueue: [] }) as never,
    resumeRestoredQueueForStartup: () => {},
  }, () => {}, () => 'Source Mac');
  assert.ok(arrival);
  const id = randomUUID();
  await assert.rejects(
    runDeviceLinkInvokeContext({
      controllerDeviceId: 'peer-1',
      channel: 'task-migration',
      sharedTask: false,
    } as never, () => arrival({
      kind: 'incoming',
      id,
      sessionId: id,
      sourceDeviceId: 'wrong-peer',
      sourceSessionId: randomUUID(),
      stage: 'active',
      workingDir: workDir,
      copyProof: { digest: '0'.repeat(64), messageId: randomUUID(), directory: savedCopyDir, provider: 'claude', autoContinue: true },
      move: { autoContinue: true, divided: true },
    }, () => {}, () => {})),
    /MIGRATION_ID_CONFLICT/,
  );
  assert.equal(enqueued, 0);
});

test('A8 sender moveRevisionDigests & peerWait witness tolerate reboot st_dev drift while keeping in-process legacy strict', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'a8-sender-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const override = await installStatOverride(t, root);

  const profile = path.join(root, 'profile');
  const workDir = path.join(root, 'src-repo');
  fs.mkdirSync(profile, { recursive: true });
  initGitRepo(workDir);
  fs.writeFileSync(path.join(workDir, 'note.txt'), 'draft');

  const dbPath = path.join(profile, 'cindy.db');
  const native = createBetterSqliteDatabase(dbPath);
  t.after(() => native.close());
  native.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, content TEXT, agent_meta TEXT);`);
  native.prepare("INSERT INTO messages VALUES ('m1', 's1', NULL, 'hello', NULL)").run();
  const dbClient = {
    withMemberDatabase: <T>(fn: (db: typeof native) => T) => fn(native),
    queryOne: async <T>(sql: string, params: unknown[]) => native.prepare(sql).get(...params) as T,
    query: async <T>(sql: string, params: unknown[]) => native.prepare(sql).all(...params) as T[],
  };
  const member = { id: 's1', workingDir: workDir, providerId: 'claude' };
  const moveId = randomUUID();
  let capturedGit: ReturnType<typeof captureTaskRepository> | undefined;
  const before = await moveRevisionDigests(dbClient as never, profile, member as never, () => {}, moveId, {
    capture(proof) { capturedGit = proof; },
  });
  assert.ok(capturedGit);

  override.bump([workDir, path.join(workDir, 'note.txt'), path.join(workDir, '.git'), dbPath]);
  const after = await moveRevisionDigests(dbClient as never, profile, member as never, () => {}, moveId, {
    sent: capturedGit,
  });
  assert.equal(samePersistedDigest(after.stable, after.legacy, before.stable), true);
  assert.notEqual(after.legacy, before.legacy);
  assert.equal(samePersistedDigest(after.stable, after.legacy, before.stable, { platform: 'win32' }), false);

  fs.writeFileSync(path.join(workDir, 'note.txt'), 'edited');
  const modified = await moveRevisionDigests(dbClient as never, profile, member as never, () => {}, moveId, {
    sent: capturedGit,
  });
  assert.equal(samePersistedDigest(modified.stable, modified.legacy, before.stable), false);

  const w1 = taskWaitWitness('owner-1', { id: moveId, sessionId: 's1', targetDeviceId: 'dev-2', targetProject: null, autoContinue: true }, '1:2', 'claude');
  const w2 = createHash('sha256').update(JSON.stringify(['owner-1', moveId, 's1', 'dev-2', null, true, '1:2', 'claude'])).digest('hex');
  assert.equal(w1, w2);
});
