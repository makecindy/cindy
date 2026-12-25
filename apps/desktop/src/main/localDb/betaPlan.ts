import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { utilityProcess } from 'electron';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { getMigrationRuntimeConfig } from './migrationRuntime';
import { assertBetaMaintenanceIdle } from './betaMaintenance';
import {
  createMigrationRuntimeManifest,
  migrationRuntimeManifestPath,
  runtimeIdentityMatches,
  type MigrationRuntimeIdentity,
} from './migrationRunner';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile';
import { startAotHelper } from '../aot-helpers/aotHelperHost.js';

export interface BetaOwnerPlan {
  database: string;
  mode: 'current' | 'backup' | 'empty';
  backup?: string;
  restoredAt: number | null;
}

function inspectDatabase(uri: string, migrations: MigrationRuntimeIdentity[], schema: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    const child = startAotHelper('beta-probe', {
      env,
      fallback: () => utilityProcess.fork(path.join(__dirname, 'betaProbeProcess.js'), [], {
        env, serviceName: 'cindy-recovery-probe', stdio: 'ignore',
      }),
    });
    let sent = false;
    let settled = false;
    const finish = (result?: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { result = undefined; }
      if (result === undefined) reject(new Error('BETA_RECOVERY_INSPECTION_FAILED'));
      else resolve(result);
    };
    const timer = setTimeout(() => finish(), 5 * 60_000);
    child.once('error', () => finish());
    child.once('exit', () => finish());
    child.on('message', (message: unknown) => {
      if (!sent && message === 'ready') {
        sent = true;
        try { child.postMessage({ uri, migrations, schema }); } catch { finish(); }
      } else {
        finish(sent && typeof message === 'boolean' ? message : undefined);
      }
    });
  });
}

const prefix = BRAND_IDENTITY.dbFilePrefix + '-';

function isOwnerDatabase(name: string): boolean {
  return name.startsWith(prefix) && name.endsWith('.db') && /^[a-zA-Z0-9_-]+$/.test(name.slice(prefix.length, -3));
}

function backupTime(name: string, database: string): number | null {
  const start = database + '.bak.';
  if (!name.startsWith(start)) return null;
  const suffix = name.slice(start.length);
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(suffix);
  if (!match) return null;
  const time = Date.parse(match[1] + ':' + match[2] + ':' + match[3] + '.' + match[4] + 'Z');
  return Number.isFinite(time) && new Date(time).toISOString().replace(/[:.]/g, '-') === suffix ? time : null;
}

function regularFile(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n || !stat.ino)) throw new Error('BETA_RECOVERY_UNSAFE_FILE');
  return stat;
}

function verifiedPrefix(file: string, expected: MigrationRuntimeIdentity[]): MigrationRuntimeIdentity[] {
  const manifestPath = migrationRuntimeManifestPath(file);
  if (!regularFile(manifestPath)) return expected;
  const bytes = readBoundedFileNoFollowSync(manifestPath, 2 * 1024 * 1024);
  if (!bytes) throw new Error('BETA_RECOVERY_UNVERIFIED_MANIFEST');
  let stored;
  try {
    stored = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('BETA_RECOVERY_UNVERIFIED_MANIFEST');
  }
  if (stored?.version !== 1 || !Number.isSafeInteger(stored.legacyBaselineVersion) ||
      !Array.isArray(stored.migrations)) throw new Error('BETA_RECOVERY_UNVERIFIED_MANIFEST');
  if (stored.migrations.some((entry: MigrationRuntimeIdentity, index: number) => entry?.seq !== index)) {
    throw new Error('BETA_RECOVERY_UNVERIFIED_MANIFEST');
  }
  const mismatch = expected.findIndex(canonical => {
    const actual = stored.migrations[canonical.seq];
    return !actual || !runtimeIdentityMatches(actual, canonical);
  });
  return mismatch < 0 ? expected : expected.slice(0, mismatch);
}

async function compatible(file: string, schema: number, migrations: MigrationRuntimeIdentity[], backup: boolean) {
  const before = regularFile(file);
  if (!before) throw new Error('BETA_RECOVERY_MISSING_FILE');
  const wal = regularFile(file + '-wal');
  const shm = regularFile(file + '-shm');
  const journal = regularFile(file + '-journal');
  if (backup && (wal || shm || journal)) return false;
  if (journal?.size || (wal?.size && !shm)) throw new Error('BETA_RECOVERY_PENDING_JOURNAL');
  const uri = pathToFileURL(file).href + (wal && shm ? '?mode=ro' : '?mode=ro&immutable=1');
  const ok = await inspectDatabase(uri, migrations, schema);
  const after = regularFile(file);
  if (!after || before.ino !== after.ino || before.dev !== after.dev ||
      (backup && (before.size !== after.size || before.mtimeNs !== after.mtimeNs))) {
    throw new Error('BETA_RECOVERY_SOURCE_CHANGED');
  }
  return ok;
}

async function planOwner(
  root: string, database: string, schema: number, names: string[], expected: MigrationRuntimeIdentity[],
): Promise<BetaOwnerPlan> {
  const file = path.join(root, database);
  const migrations = verifiedPrefix(file, expected);
  if (await compatible(file, schema, migrations, false)) return { database, mode: 'current', restoredAt: null };
  if (migrations.length <= schema) throw new Error('BETA_RECOVERY_UNVERIFIED_MANIFEST');
  for (const backup of names) {
    const restoredAt = backupTime(backup, database);
    if (restoredAt === null) continue;
    if (await compatible(path.join(root, backup), schema, migrations, true)) {
      return { database, mode: 'backup', backup, restoredAt };
    }
  }
  return { database, mode: 'empty', restoredAt: null };
}

function expectedMigrations(schema: number) {
  if (!Number.isSafeInteger(schema) || schema < 0) throw new Error('BETA_RECOVERY_INVALID_SCHEMA');
  const { migrations } = createMigrationRuntimeManifest(getMigrationRuntimeConfig().drizzleDir);
  if (!migrations.length || migrations.some(({ seq }, index) => seq !== index)) {
    throw new Error('BETA_RECOVERY_UNVERIFIED_MIGRATIONS');
  }
  return migrations;
}

export async function planBetaOwner(databasePath: string, schema: number, approved?: BetaOwnerPlan): Promise<BetaOwnerPlan> {
  const database = path.basename(databasePath);
  if (!isOwnerDatabase(database)) throw new Error('BETA_RECOVERY_INVALID_OWNER');
  const root = realpathSync.native(path.dirname(databasePath));
  const names = approved ? (approved.backup ? [approved.backup] : []) : readdirSync(root).sort().reverse();
  return planOwner(root, database, schema, names, expectedMigrations(schema));
}

export async function planBetaRecovery(root: string, schema: number): Promise<BetaOwnerPlan[]> {
  const physical = realpathSync.native(root);
  const names = readdirSync(physical).sort().reverse();
  const expected = expectedMigrations(schema);
  const plans: BetaOwnerPlan[] = [];
  for (const database of names.filter(isOwnerDatabase).reverse()) {
    plans.push(await planOwner(physical, database, schema, names, expected));
  }
  for (const plan of plans) {
    if (plan.mode !== 'current') await assertBetaMaintenanceIdle(path.join(physical, plan.database));
  }
  return plans;
}
