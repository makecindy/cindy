import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { transformSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planBetaOwner, planBetaRecovery } from '../betaPlan';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { configureMigrationRuntime } from '../migrationRuntime';
import { createMigrationRuntimeManifest, migrationRuntimeManifestPath, runMigrationReplay } from '../migrationRunner';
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
const manifest = createMigrationRuntimeManifest(drizzleDir);
const latest = manifest.migrations.at(-1)!.seq;
let root: string;
let file: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'beta recovery #'));
  file = path.join(root, 'cindy-local-v1.db');
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(target: string, version: number, edit?: string) {
  const db = new DatabaseSync(target);
  try {
    db.exec(`
      CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT);
      CREATE TABLE sessions(id TEXT PRIMARY KEY);
      CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT);
      INSERT INTO migration_meta VALUES ('schema_version','${version}');
    `);
    const insert = db.prepare('INSERT INTO migration_history VALUES(?,?,?)');
    for (const { seq, fileName, sqlHash } of manifest.migrations.slice(0, version + 1)) {
      insert.run(seq, fileName, sqlHash);
    }
    if (edit) db.exec(edit);
  } finally {
    db.close();
  }
}

describe('read-only beta recovery planning', () => {
  it('accepts real production migrations including sqlite-vec and leaves a closed WAL database untouched', async () => {
    const db = createBetterSqliteDatabase(file);
    try {
      loadSqliteVec(db);
      db.pragma('journal_mode = WAL');
      runMigrationReplay(db, { drizzleDir });
    } finally {
      db.close();
    }
    const before = fs.readFileSync(file);
    await expect(planBetaOwner(file, latest)).resolves.toEqual({
      database: path.basename(file), mode: 'current', restoredAt: null,
    });
    expect(fs.readdirSync(root)).toEqual([path.basename(file)]);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it('selects the latest compatible intact snapshot per owner and rejects malformed or foreign candidates', async () => {
    fixture(file, 2);
    fixture(path.join(root, 'cindy-abc_123.db'), 0);
    fixture(file + '.bak.2026-12-01T10-00-00-000Z', 0);
    const backup = file + '.bak.2026-12-02T10-00-00-000Z';
    fixture(backup, 1);
    fixture(file + '.bak.2026-12-03T10-00-00-000Z', 2);
    fixture(file + '.bak.2026-12-04T10-00-00-000Z', 1, "UPDATE migration_history SET content_hash='wrong'");
    fixture(file + '.bak.2026-12-05T10-00-00-000Z', 1, 'DELETE FROM migration_history WHERE seq=0');
    fixture(file + '.bak.2026-12-06T10-00-00-000Z', 1, "UPDATE migration_meta SET value='1abc'");
    fs.writeFileSync(file + '.bak.2026-12-07T10-00-00-000Z', 'broken');
    fixture(file + '.bak.2026-12-09T10-00-00-000Z', 1, 'DROP TABLE sessions');
    fixture(file + '.bak.2026-12-40T10-00-00-000Z', 1);
    fixture(file + '.bak.2026-12-08T10-00-00-000Z-wal', 1);
    fixture(path.join(root, 'cindy-host-service.lock.db'), 1);
    fixture(path.join(root, 'other.db'), 1);
    const before = fs.readdirSync(root);
    await expect(planBetaRecovery(root, 1)).resolves.toEqual([
      { database: 'cindy-abc_123.db', mode: 'current', restoredAt: null },
      { database: path.basename(file), mode: 'backup', backup: path.basename(backup), restoredAt: Date.parse('2026-12-02T10:00:00Z') },
    ]);
    expect(fs.readdirSync(root)).toEqual(before);
  });

  it('includes committed WAL changes without touching the original writer', async () => {
    fixture(file, 1);
    const writer = new DatabaseSync(file);
    try {
      writer.exec("PRAGMA journal_mode=WAL; UPDATE migration_meta SET value='2'");
      await expect(planBetaOwner(file, 1)).resolves.toMatchObject({ mode: 'empty' });
      expect(writer.prepare('SELECT value FROM migration_meta').get()?.value).toBe('2');
    } finally {
      writer.close();
    }
  });

  it('rejects mismatched companion identities and never borrows a different database backup', async () => {
    fixture(file, 1);
    fixture(path.join(root, 'cindy-else.db.bak.2026-12-02T10-00-00-000Z'), 1);
    const stored = structuredClone(manifest);
    stored.migrations[0].scriptHash = 'unexpected';
    fs.writeFileSync(migrationRuntimeManifestPath(file), JSON.stringify(stored));
    await expect(planBetaRecovery(root, 1)).resolves.toEqual([
      { database: path.basename(file), mode: 'empty', restoredAt: null },
    ]);
  });

  it('blocks non-private files and unsafe sidecars before SQLite opens', async () => {
    fixture(file, 1);
    fs.linkSync(file, file + '-wal');
    await expect(planBetaOwner(file, 1)).rejects.toThrow('BETA_RECOVERY_UNSAFE_FILE');
    await expect(planBetaRecovery(root, -1)).rejects.toThrow('BETA_RECOVERY_INVALID_SCHEMA');
  });

  it('checks only the applied prefix of a newer manifest but refuses Host-managed data', async () => {
    fixture(file, 1);
    const stored = structuredClone(manifest);
    stored.migrations[2].sqlHash = 'newer';
    const sidecar = migrationRuntimeManifestPath(file);
    fs.writeFileSync(sidecar, JSON.stringify(stored));
    await expect(planBetaOwner(file, 1)).resolves.toMatchObject({ mode: 'current' });
    stored.version = 2;
    fs.writeFileSync(sidecar, JSON.stringify(stored));
    await expect(planBetaOwner(file, 1)).rejects.toThrow('BETA_RECOVERY_UNVERIFIED_MANIFEST');
  });
});
