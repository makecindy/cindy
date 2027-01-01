import { lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import Database from 'better-sqlite3';
import { acquireHostAdmission, AdmissionError, isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import { prepareMigrationRuntimeManifest, readMigrationStartVersion } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { restartStableIdentity } from '../../../desktop/src/main/restartStableIdentityCore.js';
import { linuxCutoverPaths, linuxDesktopTarget } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { disableHostlessCustomVersions } from '../../../desktop/src/main/profileHandoverCustomVersion.js';
import { resolveHostAppDataDir, resolveHostRegion } from '../profile-path.mjs';
import { isHostLeaseDatabaseName } from '../runtime-lock.js';
import { createDesktopScanner } from './profile-coexistence.js';
import type { importLinuxProfileOnce } from './linux-profile-import.js';

type ImportedProfile = Awaited<ReturnType<typeof importLinuxProfileOnce>>;
type TransportState = 'closed' | 'unused' | 'active' | 'unknown';

export interface RetirementEvidence {
  profile: string;
  inventory: 'complete' | 'unknown';
  writerPids: readonly number[];
  telegram: TransportState;
  discord: TransportState;
  feishu: TransportState;
}

export type LockedWalIndex = (database: string) => { before?: BigIntStats; after: BigIntStats } | undefined;

export interface ProfileCutover {
  target: string;
  importSource?: string;
  verifyRetirement(profile: string, lockedWalIndex?: LockedWalIndex, hostOwned?: boolean): Promise<RetirementEvidence>;
  assertCurrent(): void;
  prepareProfile?(profile: string): Promise<ImportedProfile>;
  sealRetirement?(): void;
  rememberRestartWitness?(hostOwned?: boolean): Promise<void>;
}

function accountFile(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const recorded = restartStableIdentity(stat);
  return { recorded, identity: [stat.dev, recorded].join('/') };
}

function accountFileIdentity(path: string): string {
  return accountFile(path).identity;
}

export async function admitHostProfile(profile: string, drizzleDir: string, cutover?: ProfileCutover, held?: () => boolean) {
  const scan = createDesktopScanner(profile, undefined, undefined, { requireAdmissionClient: true });
  let imported: ImportedProfile | undefined;
  let verifyCalls = 0;
  let lastHostOwned = false;
  const locks: Database.Database[] = [];
  const accountDatabases = new Map<string, string>();
  const indexes = new Map<string, NonNullable<ReturnType<LockedWalIndex>>>();
  const lockedWalIndex: LockedWalIndex = path => {
    const locked = accountDatabases.get(path);
    if (locked === undefined) return;
    if (locked !== accountFileIdentity(path)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return indexes.get(path);
  };
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable: () => cutover?.assertCurrent(),
    async verifyRetirement(root, hostOwned) {
      verifyCalls += 1;
      lastHostOwned = hostOwned === true;
      if (!cutover) throw new AdmissionError('HANDOVER_UNVERIFIED');
      cutover.assertCurrent();
      if (await realpath(cutover.target) !== root) throw new AdmissionError('HANDOVER_UNVERIFIED');
      if (process.platform === 'linux') {
        const dedicated = join(resolveHostAppDataDir(), 'CindyHost', resolveHostRegion());
        if (!cutover.importSource || await realpath(dedicated) !== root) throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      if (cutover.importSource) {
        const source = await realpath(cutover.importSource);
        for (const rel of [relative(root, source), relative(source, root)]) {
          if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if ((await createDesktopScanner(source, undefined, undefined, { includeClients: true, readOnly: true })()).length) throw new AdmissionError('WRITER_STILL_RUNNING');
      }
      const evidence = await cutover.verifyRetirement(root, lockedWalIndex, hostOwned);
      if (evidence.profile !== root || evidence.inventory !== 'complete') throw new AdmissionError('HANDOVER_UNVERIFIED');
      for (const pid of evidence.writerPids) {
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new AdmissionError('HANDOVER_UNVERIFIED');
        try { process.kill(pid, 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        throw new AdmissionError('WRITER_STILL_RUNNING');
      }
      for (const state of [evidence.telegram, evidence.discord, evidence.feishu]) {
        if (state === 'active') throw new AdmissionError('WRITER_STILL_RUNNING');
        if (state !== 'closed' && state !== 'unused') throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      if ((await scan()).length) throw new AdmissionError('WRITER_STILL_RUNNING');
      cutover.assertCurrent();
    },
    async prepareProfile(root) { imported = await cutover?.prepareProfile?.(root); },
    sealRetirement() {
      const canonicalRoot = realpathSync(profile);
      const files = readdirSync(profile, { withFileTypes: true }).filter(entry =>
        /^cindy-.+\.db$/.test(entry.name) && !isHostLeaseDatabaseName(entry.name));
      if (files.length !== accountDatabases.size) throw new AdmissionError('HANDOVER_UNVERIFIED');
      if (files.some(entry => !entry.isFile() || accountDatabases.get(join(canonicalRoot, entry.name)) !== accountFileIdentity(join(profile, entry.name))))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      cutover?.assertCurrent();
      if (held?.()) throw new AdmissionError('WRITER_STILL_RUNNING');
      imported?.finish();
      cutover?.sealRetirement?.();
    },
    async fenceDatabases(root) {
      const files = (await readdir(root, { withFileTypes: true })).filter(entry =>
        /^cindy-.+\.db$/.test(entry.name) && !isHostLeaseDatabaseName(entry.name));
      if (imported && [...imported.files.keys()].filter(name => /^cindy-.+\.db$/.test(name) && !isHostLeaseDatabaseName(name)).length !== files.length)
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      for (const entry of files) {
        if (!entry.isFile()) throw new AdmissionError('HANDOVER_UNVERIFIED');
        const file = join(root, entry.name);
        const { identity, recorded } = accountFile(file);
        if (imported && imported.files.get(entry.name) !== recorded) throw new AdmissionError('HANDOVER_UNVERIFIED');
        const indexPath = file + '-shm';
        const before = lstatSync(indexPath, { bigint: true, throwIfNoEntry: false });
        if (before && (!before.isFile() || before.nlink !== 1n)) throw new AdmissionError('HANDOVER_UNVERIFIED');
        const db = new Database(file, { fileMustExist: true, timeout: 0 });
        locks.push(db);
        if (identity !== accountFileIdentity(file)) throw new AdmissionError('HANDOVER_UNVERIFIED');
        try { db.exec('BEGIN IMMEDIATE'); }
        catch (error) {
          if (['SQLITE_BUSY', 'SQLITE_LOCKED'].includes((error as { code?: string }).code ?? ''))
            throw new AdmissionError('WRITER_STILL_RUNNING');
          throw error;
        }
        if (identity !== accountFileIdentity(file)) throw new AdmissionError('HANDOVER_UNVERIFIED');
        accountDatabases.set(file, identity);
        if (db.pragma('journal_mode', { simple: true }) === 'wal') {
          const after = lstatSync(indexPath, { bigint: true, throwIfNoEntry: false });
          if (after?.isFile() && after.nlink === 1n) indexes.set(file, { before, after });
        }
      }
      for (const db of locks) prepareMigrationRuntimeManifest(db.name, drizzleDir, readMigrationStartVersion(db), true, imported?.publishManifest);
    },
  }, cutover !== undefined).finally(() => {
    try { for (const db of locks) db.close(); } finally { accountDatabases.clear(); indexes.clear(); }
  }).catch(async error => {
    if (
      error instanceof AdmissionError &&
      error.code === 'WRITER_RESTART_REQUIRED' &&
      verifyCalls >= 2 &&
      cutover?.rememberRestartWitness &&
      isHostProfileAdopted(profile)
    ) {
      try { await cutover.rememberRestartWitness(lastHostOwned); } catch {}
    }
    throw error;
  });
  try {
    if (occupancy.admission) {
      let customVersionsRoot = cutover?.importSource ?? profile;
      if (!cutover?.importSource && process.platform === 'linux') {
        try {
          const region = resolveHostRegion();
          if (region === 'global' || region === 'cn') {
            const paths = linuxCutoverPaths(resolveHostAppDataDir(), region);
            if (
              linuxDesktopTarget(paths, paths.source) === paths.target &&
              realpathSync(paths.target) === realpathSync(profile)
            ) {
              customVersionsRoot = paths.source;
            }
          }
        } catch {}
      }
      disableHostlessCustomVersions(customVersionsRoot, process.platform, {
        onWarn: (message, meta) => {
          process.stderr.write(`[host][handover-admission] ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}\n`);
        },
      });
    }
  } catch (error) {
    process.stderr.write(
      `[host][handover-admission] hostless custom version disable failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  const lease = occupancy.admission;
  const attached = occupancy.attachedAdmission;
  return {
    release: occupancy.release,
    admission: lease && {
      profile: lease.profile,
      release: lease.release,
      assertDeliveryCurrent: lease.assertCurrent,
      assertCurrent() {
        lease.assertCurrent();
        if (held?.()) throw new AdmissionError('WRITER_STILL_RUNNING');
      },
    },
    attachedAdmission: attached && {
      profile: attached.profile,
      release: attached.release,
      assertDeliveryCurrent: attached.assertCurrent,
      assertCurrent() {
        attached.assertCurrent();
        if (held?.()) throw new AdmissionError('WRITER_STILL_RUNNING');
      },
    },
  };
}
