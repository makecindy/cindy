import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { build, type UserConfig } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import dbSlimmingWorkerConfig from '../../../../vite.db-slimming-worker.config';
import { createMigrationRuntimeManifest } from '../migrationRunner';

const desktopRoot = path.resolve(__dirname, '../../../..');
const drizzleDir = path.join(desktopRoot, 'drizzle');
const localRequire = createRequire(import.meta.url);
const { getConfig: getForgePreloadConfig } = localRequire(
  '@electron-forge/plugin-vite/dist/config/vite.preload.config.js',
) as {
  getConfig: (
    forgeEnv: {
      command: 'build' | 'serve';
      mode: string;
      root: string;
      forgeConfig: { build: unknown[]; renderer: unknown[] };
      forgeConfigSelf: { entry: string; config: string; target: 'preload' };
    },
    userConfig?: UserConfig,
  ) => UserConfig;
};

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createProbeFixture(
  dbPath: string,
  version: number,
  migrations: ReturnType<typeof createMigrationRuntimeManifest>['migrations'],
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT);
      CREATE TABLE sessions(id TEXT PRIMARY KEY);
      CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT);
      INSERT INTO migration_meta VALUES ('schema_version', '${version}');
    `);
    const insert = db.prepare('INSERT INTO migration_history VALUES(?, ?, ?)');
    for (const { seq, fileName, sqlHash } of migrations.slice(0, version + 1)) {
      insert.run(seq, fileName, sqlHash);
    }
  } finally {
    db.close();
  }
}

function runBuiltProbe(
  bundlePath: string,
  payload: {
    uri: string;
    migrations: ReturnType<typeof createMigrationRuntimeManifest>['migrations'];
    schema: number;
  },
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const harness = `
      process.parentPort = {
        once: (event, listener) => process.once(event, (data) => listener({ data })),
        postMessage: (value) => process.send(value),
      };
      require(process.argv[1]);
    `;
    const child = spawn(process.execPath, ['-e', harness, bundlePath], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    let sent = false;
    let settled = false;
    const finish = (error?: Error, result?: unknown) => {
      if (settled) return;
      settled = true;
      child.kill();
      if (error) reject(error);
      else resolve(result);
    };
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once('error', (error) => finish(error));
    child.once('exit', (code) => {
      finish(new Error(`probe exited early with code ${String(code)}: ${stderr}`));
    });
    child.on('message', (message) => {
      if (!sent && message === 'ready') {
        sent = true;
        child.send(payload);
        return;
      }
      finish(undefined, message);
    });
  });
}

describe('betaProbeProcess production Vite packaging', () => {
  it('keeps node:sqlite external and produces a runnable betaProbeProcess bundle', async () => {
    const outDir = createTempDir('cindy-beta-probe-bundle-');
    const resolvedConfig = getForgePreloadConfig(
      {
        command: 'build',
        mode: 'production',
        root: desktopRoot,
        forgeConfig: { build: [], renderer: [] },
        forgeConfigSelf: {
          entry: path.join(desktopRoot, 'src/main/localDb/betaProbeProcess.ts'),
          config: 'vite.db-slimming-worker.config.ts',
          target: 'preload',
        },
      },
      dbSlimmingWorkerConfig as UserConfig,
    );

    await build({
      ...resolvedConfig,
      configFile: false,
      logLevel: 'silent',
      build: {
        ...resolvedConfig.build,
        outDir,
      },
    });

    const bundlePath = path.join(outDir, 'betaProbeProcess.js');
    expect(fs.existsSync(bundlePath)).toBe(true);
    const bundleCode = fs.readFileSync(bundlePath, 'utf8');
    expect(bundleCode).not.toContain('__vite-browser-external');
    expect(bundleCode).toMatch(/require\(["']node:sqlite["']\)/);

    const { migrations } = createMigrationRuntimeManifest(drizzleDir);
    const fixtureDir = createTempDir('cindy-beta-probe-db-');
    const validDbPath = path.join(fixtureDir, 'valid.db');
    const corruptDbPath = path.join(fixtureDir, 'corrupt.db');
    createProbeFixture(validDbPath, 1, migrations);
    fs.writeFileSync(corruptDbPath, 'not-a-sqlite-database');

    await expect(
      runBuiltProbe(bundlePath, {
        uri: `${pathToFileURL(validDbPath).href}?mode=ro&immutable=1`,
        migrations,
        schema: 1,
      }),
    ).resolves.toBe(true);

    await expect(
      runBuiltProbe(bundlePath, {
        uri: `${pathToFileURL(corruptDbPath).href}?mode=ro&immutable=1`,
        migrations,
        schema: 1,
      }),
    ).resolves.toBe(false);
  });
});
