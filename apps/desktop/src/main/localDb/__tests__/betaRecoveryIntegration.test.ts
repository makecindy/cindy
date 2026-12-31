import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import { expect, it, onTestFinished, vi } from 'vitest';
import { backupDb, getCleanBackupPath, tryRestoreWithFallback } from '../backup';
import { exportBetaHistory } from '../betaHistory';
import { planBetaRecovery } from '../betaPlan';
import { BetaRestore } from '../betaRestore';
import { acquirePendingBetaProfile } from '../../betaRecoveryAdmission';
import { ownerScopedPath } from '../../dataOwnerPath';
import { configureUserDataDir } from '../../userDataPath';
import { NETWORK_RECOVERY_WAITS_FILENAME } from '../../maker-ipc/recoveryWaitFiles';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { configureLocalDbHostUi } from '../hostUi';
import { closeDb, ensureReady } from '../index';
import { configureMigrationRuntime } from '../migrationRuntime';
import { listMigrations, migrationRuntimeManifestPath, prepareMigrationRuntimeManifest, runMigrationReplay } from '../migrationRunner';
import { configureSqliteVecExtPath } from '../sqliteVecLoader';
import { loadSqliteVec } from './sqliteVecTestUtils';

vi.mock('electron', () => ({
  utilityProcess: {
    fork(entry: string) {
      const source = fs.readFileSync(entry.replace(/\.js$/, '.ts'), 'utf8');
      const script = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
      const child = spawn(process.execPath, ['-e', `
        process.parentPort = {
          once: (event, callback) => process.once(event, data => callback({ data })),
          postMessage: value => process.send(value)
        };
        ${script}
      `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      return Object.assign(child, { postMessage: child.send.bind(child) });
    },
  },
}));

const drizzleDir = path.resolve(__dirname, '../../../../drizzle');
const targetSchema = 179;
const version = '1.2.3';
const protection = {
  seal: (value: string) => Buffer.from(value).toString('base64'),
  open: (value: string) => Buffer.from(value, 'base64').toString(),
};

function stableResources(root: string) {
  const target = path.join(root, 'stable');
  fs.mkdirSync(path.join(target, 'scripts'), { recursive: true });
  for (const dir of ['', 'scripts']) {
    for (const name of fs.readdirSync(path.join(drizzleDir, dir))) {
      if (name !== 'package.json' && (!/^\d{4}_/.test(name) || Number(name.slice(0, 4)) > targetSchema)) continue;
      fs.copyFileSync(path.join(drizzleDir, dir, name), path.join(target, dir, name));
    }
  }
  return target;
}

function fingerprint(file: string) {
  const stat = fs.statSync(file, { bigint: true });
  return {
    id: stat.ino,
    modified: stat.mtimeNs,
    digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  };
}

function readContents(file: string) {
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
  try {
    return {
      version: Number(db.prepare("SELECT value FROM migration_meta WHERE key='schema_version'").get()?.value),
      messages: db.prepare('SELECT content FROM messages ORDER BY created_at').all().map(row => row.content),
    };
  } finally {
    db.close();
  }
}

async function setup(withBackup: boolean) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cindy-beta-integration-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'cindy-local-v1.db');
  const stable = stableResources(root);
  const lib = process.platform === 'win32' ? 'vec0.dll' : process.platform === 'linux' ? 'vec0.so' : 'vec0.dylib';
  configureSqliteVecExtPath(path.resolve(drizzleDir, '..', 'native/sqlite-vec', process.platform + '-' + process.arch, lib));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const db = createBetterSqliteDatabase(file);
  let snapshot: string | null = null;
  try {
    loadSqliteVec(db);
    db.pragma('journal_mode = WAL');
    prepareMigrationRuntimeManifest(file, drizzleDir, -1);
    const pending = listMigrations(drizzleDir).filter(migration => migration.seq < targetSchema);
    runMigrationReplay(db, { drizzleDir, pending });
    db.exec(`
      INSERT INTO sessions(id,title,created_at,updated_at) VALUES('old','原有任务',1,1);
      INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES('a','a','old','user','原有内容',1);
    `);
    if (withBackup) {
      snapshot = await backupDb(db, file);
      if (!snapshot || snapshot === 'NO_DB_TO_BACKUP') throw new Error('missing test backup');
    }
    runMigrationReplay(db, { drizzleDir });
    db.exec(`
      INSERT INTO sessions(id,title,created_at,updated_at) VALUES('added','测试版新增任务',2,2);
      INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES
        ('b','b','old','assistant','测试版的补充回答',2),
        ('c','c','added','user','测试版的新问题',3);
    `);
  } finally {
    db.close();
  }
  return { root, file, stable, snapshot };
}

it('skips newer Beta clean and ISO backups after rollback without changing any recovery source', async () => {
  const { root, file, stable, snapshot } = await setup(true);
  const clean = getCleanBackupPath(file);
  const latest = file + '.bak.2099-01-01T00-00-00-000Z';
  fs.copyFileSync(file, clean);
  fs.copyFileSync(file, latest);
  const sources = [snapshot!, clean, latest];
  const before = sources.map(fingerprint);
  const plans = await planBetaRecovery(root, targetSchema);
  const recovery = new BetaRestore(protection);
  recovery.arm(root, version, targetSchema, plans);
  configureMigrationRuntime({ drizzleDir: stable, isPackaged: false });
  const lease = acquirePendingBetaProfile(root)!;
  onTestFinished(lease.release);
  await recovery.apply(file, version, true);
  const saved = recovery.history(file)!.saved;
  const archived = fingerprint(saved);
  expect(readContents(file).version).toBe(targetSchema);
  fs.writeFileSync(file, 'corrupt');
  expect(tryRestoreWithFallback(file, stable)?.source).toBe('iso');
  expect(readContents(file)).toEqual({ version: targetSchema - 1, messages: ['原有内容'] });
  expect(sources.map(fingerprint)).toEqual(before);
  expect(fingerprint(saved)).toEqual(archived);
  for (const source of sources) {
    for (const suffix of ['-shm', '-wal', '-journal']) expect(fs.existsSync(source + suffix)).toBe(false);
  }
});

it('leaves the original intact when all backups are newer, and keeps compatible clean priority', async () => {
  const { file, stable } = await setup(false);
  const clean = getCleanBackupPath(file);
  const latest = file + '.bak.2099-01-01T00-00-00-000Z';
  fs.copyFileSync(file, clean);
  fs.copyFileSync(file, latest);
  const before = [clean, latest].map(fingerprint);
  fs.writeFileSync(file, 'corrupt');
  const damaged = fingerprint(file);
  expect(tryRestoreWithFallback(file, stable)).toBeNull();
  expect(fingerprint(file)).toEqual(damaged);
  expect(tryRestoreWithFallback(file, drizzleDir)?.source).toBe('clean');
  expect(readContents(file)).toEqual(readContents(clean));
  expect([clean, latest].map(fingerprint)).toEqual(before);
});

it('preserves commits still in WAL when the beta process exits abruptly', async () => {
  const { root, file, stable, snapshot } = await setup(true);
  const plans = await planBetaRecovery(root, targetSchema);
  new BetaRestore(protection).arm(root, version, targetSchema, plans);
  const before = fingerprint(snapshot!);
  execFileSync(process.execPath, ['-e', `
    const Database = require('better-sqlite3');
    const db = new Database(process.argv[1]);
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec("UPDATE sessions SET title='last write' WHERE id='old'");
    process.exit(0);
  `, file], { cwd: path.dirname(drizzleDir), windowsHide: true });
  expect(fs.statSync(file + '-wal').size).toBeGreaterThan(0);
  configureMigrationRuntime({ drizzleDir: stable, isPackaged: false });
  const restored = new BetaRestore(protection);
  const lease = acquirePendingBetaProfile(root)!;
  onTestFinished(lease.release);
  await restored.apply(file, version, true);
  const saved = restored.history(file)!.saved;
  const archived = new DatabaseSync(pathToFileURL(saved).href + '?mode=ro&immutable=1', { readOnly: true });
  try {
    expect(archived.prepare("SELECT title FROM sessions WHERE id='old'").get()?.title).toBe('last write');
  } finally {
    archived.close();
  }
  expect(fingerprint(snapshot!)).toEqual(before);
  expect(readContents(file).version).toBe(targetSchema);
});

it.each([true, false])('真实迁移从 Beta 恢复正式版，封存新增历史并保证重启不会再次覆盖，备份存在 %s', async withBackup => {
  const { root, file, stable, snapshot } = await setup(withBackup);
  const original = fingerprint(file);
  const sourceManifest = fs.readFileSync(migrationRuntimeManifestPath(file));
  const retry = ownerScopedPath(root, 'local-v1', NETWORK_RECOVERY_WAITS_FILENAME);
  fs.mkdirSync(path.dirname(retry), { recursive: true });
  fs.writeFileSync(retry, '{"waits":{}}');
  const originalRetry = fingerprint(retry);
  const before = snapshot && fingerprint(snapshot);
  const beta = readContents(file);
  expect(beta.version).toBeGreaterThan(targetSchema);
  expect(beta.messages).toEqual(['原有内容', '测试版的补充回答', '测试版的新问题']);
  const plans = await planBetaRecovery(root, targetSchema);
  expect(plans).toHaveLength(1);
  expect(plans[0].mode).toBe(withBackup ? 'backup' : 'empty');
  new BetaRestore(protection).arm(root, version, targetSchema, plans);
  expect(fingerprint(file)).toEqual(original);
  configureMigrationRuntime({ drizzleDir: stable, isPackaged: false });
  const target = new BetaRestore(protection);
  await expect(target.apply(file, version, true)).rejects.toMatchObject({ code: 'WRITER_STILL_RUNNING' });
  const lease = acquirePendingBetaProfile(root)!;
  onTestFinished(lease.release);
  await expect(target.apply(file, version, false)).rejects.toThrow();
  expect(fingerprint(file)).toEqual(original);
  await target.apply(file, version, true);
  const history = target.history(file);
  if (!history) throw new Error('recovery archive missing');
  expect(history.prompt).toBe(true);
  expect(history.restoredAt).toBe(plans[0].restoredAt);
  expect(fingerprint(history.saved)).toEqual(original);
  expect(fs.existsSync(retry)).toBe(false);
  expect(fingerprint(retry + history.saved.slice(file.length))).toEqual(originalRetry);
  const receipt = fs.readdirSync(root).find(name => name.startsWith(path.basename(file) + '.beta-history-'))!;
  const savedManifest = JSON.parse(protection.open(fs.readFileSync(path.join(root, receipt), 'utf8'))).sourceManifest;
  expect(Buffer.from(savedManifest, 'base64').equals(sourceManifest)).toBe(true);
  prepareMigrationRuntimeManifest(file, stable, targetSchema);
  expect(fs.readFileSync(migrationRuntimeManifestPath(file)).equals(sourceManifest)).toBe(false);
  expect(readContents(history.saved)).toEqual(beta);
  expect(readContents(file)).toEqual({ version: targetSchema, messages: withBackup ? ['原有内容'] : [] });
  const db = createBetterSqliteDatabase(file);
  try {
    db.exec(`
      INSERT INTO sessions(id,title,created_at,updated_at) VALUES('stable','恢复后新建',4,4);
      INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES('d','d','stable','user','恢复后的新消息',4);
    `);
  } finally {
    db.close();
  }
  const restored = fingerprint(file);
  const restart = new BetaRestore(protection);
  await restart.apply(file, version, true);
  expect(restart.history(file)).toEqual(history);
  const report = await exportBetaHistory(history.saved, file, path.join(root, 'reports'));
  const text = fs.readFileSync(report, 'utf8');
  expect(text).toContain('测试版新增任务');
  expect(text).toContain('测试版的补充回答');
  expect(text).toContain('测试版的新问题');
  expect(text.includes('原有内容')).toBe(!withBackup);
  expect(text).not.toContain('恢复后的新消息');
  expect(readContents(file).messages).toContain('恢复后的新消息');
  expect(fingerprint(file)).toEqual(restored);
  expect(fingerprint(history.saved)).toEqual(original);
  if (snapshot) expect(fingerprint(snapshot)).toEqual(before);
});

function installIntegrationDevRenumbering(targetRoot: string) {
  const realDev = fs.lstatSync(targetRoot, { bigint: true }).dev;
  let shift = 0n;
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
    if (shift === 0n || !stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
    const entry = stat as { dev: bigint | number };
    if (BigInt(entry.dev) !== realDev) return stat;
    entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
    return stat;
  };
  const originals: Array<[object, string, unknown]> = [];
  const patch = (owner: object, name: string, wrap: (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown) => {
    const orig = Reflect.get(owner, name) as (...args: unknown[]) => unknown;
    originals.push([owner, name, orig]);
    Reflect.set(owner, name, wrap(orig));
  };
  for (const name of ['lstatSync', 'statSync'] as const) {
    patch(fs, name, orig => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return rewriteStat(Reflect.apply(orig, this, args));
    });
  }
  patch(fs, 'fstatSync', orig => function (this: unknown, ...args: unknown[]) {
    return rewriteStat(Reflect.apply(orig, this, args));
  });
  for (const name of ['lstat', 'stat'] as const) {
    patch(fs.promises, name, orig => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return Promise.resolve(Reflect.apply(orig, this, args)).then(rewriteStat);
    });
  }
  const origRealpath = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;
  originals.push([fs, 'realpathSync', origRealpath]);
  Reflect.set(fs, 'realpathSync', Object.assign(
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
  ));
  for (const [owner, name] of [
    [fs, 'openSync'], [fs, 'mkdirSync'], [fs, 'readdirSync'], [fs, 'unlinkSync'], [fs, 'rmSync'],
    [fs, 'renameSync'], [fs, 'linkSync'], [fs, 'writeFileSync'], [fs, 'readFileSync'],
    [fs.promises, 'mkdir'], [fs.promises, 'readdir'], [fs.promises, 'unlink'], [fs.promises, 'rm'],
    [fs.promises, 'rename'], [fs.promises, 'writeFile'], [fs.promises, 'readFile'], [fs.promises, 'realpath'],
  ] as Array<[object, string]>) {
    patch(owner, name, orig => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      if ((name === 'renameSync' || name === 'linkSync' || name === 'rename') && args.length > 1) args[1] = translatePath(args[1]);
      return Reflect.apply(orig, this, args);
    });
  }
  patch(fs.promises, 'open', orig => async function (this: unknown, ...args: unknown[]) {
    if (args.length > 0) args[0] = translatePath(args[0]);
    const handle = await (Reflect.apply(orig, this, args) as Promise<fs.promises.FileHandle>);
    const origStat = handle.stat.bind(handle);
    handle.stat = ((...statArgs: Parameters<typeof handle.stat>) =>
      Promise.resolve(origStat(...statArgs)).then(rewriteStat)) as typeof handle.stat;
    return handle;
  });
  syncBuiltinESMExports();
  return {
    restore() {
      for (const [owner, name, orig] of originals.reverse()) Reflect.set(owner, name, orig);
      syncBuiltinESMExports();
    },
    bump(files: readonly string[]) {
      const before = files.map(target => fs.lstatSync(target, { bigint: true }));
      shift += 3n;
      for (const [index, target] of files.entries()) {
        const after = fs.lstatSync(target, { bigint: true });
        expect(after.dev).not.toBe(before[index]!.dev);
        expect([after.ino, after.birthtimeNs]).toEqual([before[index]!.ino, before[index]!.birthtimeNs]);
      }
    },
  };
}

it.skipIf(process.platform === 'win32')('ensureReady opens an armed Beta recovery after reboot st_dev change and still blocks when the database is replaced', async () => {
  const { root, file, stable, snapshot } = await setup(true);
  const plans = await planBetaRecovery(root, targetSchema);
  new BetaRestore(protection).arm(root, version, targetSchema, plans);

  configureMigrationRuntime({ drizzleDir: stable, isPackaged: false });
  configureUserDataDir(root);
  const recovery = new BetaRestore(protection);
  configureLocalDbHostUi({
    isPackaged: () => false, reportFatal: vi.fn(), broadcast: vi.fn(), exitApp: vi.fn(),
    showMessageBoxSync: () => 1, showInfo: vi.fn(),
    prepareBetaRecovery: async (targetFile, writer) => {
      await recovery.apply(targetFile, version, writer);
    },
  });

  const dev = installIntegrationDevRenumbering(root);
  onTestFinished(() => {
    closeDb();
    dev.restore();
  });

  dev.bump([file, snapshot!]);
  const lease = acquirePendingBetaProfile(root)!;
  try {
    configureUserDataDir(path.join(root, '__reboot_beta_ensure__'));
    configureUserDataDir(root);
    await expect(ensureReady('local-v1')).resolves.toEqual({ ready: true });
    closeDb();
  } finally {
    lease.release();
  }
  expect(readContents(file)).toEqual({ version: targetSchema, messages: ['原有内容'] });
  const saved = recovery.history(file)!.saved;
  expect(readContents(saved).messages).toEqual(['原有内容', '测试版的补充回答', '测试版的新问题']);

  dev.bump([file, saved]);
  expect(recovery.history(file)?.prompt).toBe(true);
  recovery.dismiss(file);
  expect(recovery.history(file)?.prompt).toBe(false);
  recovery.discard(file);
  expect(recovery.history(file)).toBeUndefined();
  dev.restore();

  const { root: root2, file: file2, stable: stable2, snapshot: snapshot2 } = await setup(true);
  const plans2 = await planBetaRecovery(root2, targetSchema);
  new BetaRestore(protection).arm(root2, version, targetSchema, plans2);
  configureMigrationRuntime({ drizzleDir: stable2, isPackaged: false });
  configureUserDataDir(root2);
  const recovery2 = new BetaRestore(protection);
  configureLocalDbHostUi({
    isPackaged: () => false, reportFatal: vi.fn(), broadcast: vi.fn(), exitApp: vi.fn(),
    showMessageBoxSync: () => 1, showInfo: vi.fn(),
    prepareBetaRecovery: async (targetFile, writer) => {
      await recovery2.apply(targetFile, version, writer);
    },
  });
  const dev2 = installIntegrationDevRenumbering(root2);
  onTestFinished(() => {
    closeDb();
    dev2.restore();
  });
  dev2.bump([file2, snapshot2!]);
  const lease2 = acquirePendingBetaProfile(root2)!;
  try {
    configureUserDataDir(path.join(root2, '__reboot_beta_replace__'));
    configureUserDataDir(root2);
    fs.renameSync(file2, `${file2}.orig`);
    fs.copyFileSync(`${file2}.orig`, file2);
    await expect(ensureReady('local-v1')).resolves.toMatchObject({
      ready: false,
      error: { code: 'DB_INIT_FAILED', message: expect.stringContaining('BETA_RECOVERY_BLOCKED') },
    });
  } finally {
    lease2.release();
  }
});
