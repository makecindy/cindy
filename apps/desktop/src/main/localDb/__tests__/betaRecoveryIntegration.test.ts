import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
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
import { NETWORK_RECOVERY_WAITS_FILENAME } from '../../maker-ipc/recoveryWaitFiles';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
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
