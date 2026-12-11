import { readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import Database from 'better-sqlite3';
import { acquireHostAdmission, AdmissionError } from '@cindy/maker-core/handover-gate';
import { prepareMigrationRuntimeManifest, readMigrationStartVersion } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { resolveHostAppDataDir, resolveHostRegion } from '../profile-path.mjs';
import { isHostLeaseDatabaseName } from '../runtime-lock.js';
import { createDesktopScanner } from './profile-coexistence.js';

type TransportState = 'closed' | 'unused' | 'active' | 'unknown';

export interface RetirementEvidence {
  profile: string;
  inventory: 'complete' | 'unknown';
  writerPids: readonly number[];
  telegram: TransportState;
  discord: TransportState;
  feishu: TransportState;
}

export interface ProfileCutover {
  target: string;
  importSource?: string;
  verifyRetirement(profile: string): Promise<RetirementEvidence>;
  assertCurrent(): void;
}

export function admitHostProfile(profile: string, drizzleDir: string, cutover?: ProfileCutover, held?: () => boolean) {
  const scan = createDesktopScanner(profile, undefined, undefined, { requireAdmissionClient: true });
  return acquireHostAdmission(profile, {
    assertWritable() {
      cutover?.assertCurrent();
      if (held?.()) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
    async verifyRetirement(root) {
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
        if ((await createDesktopScanner(source, undefined, undefined, { includeClients: true })()).length) throw new AdmissionError('WRITER_STILL_RUNNING');
      }
      const evidence = await cutover.verifyRetirement(root);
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
    async fenceDatabases(root) {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!/^cindy-.+\.db$/.test(entry.name) || isHostLeaseDatabaseName(entry.name)) continue;
        if (!entry.isFile()) throw new AdmissionError('HANDOVER_UNVERIFIED');
        const file = join(root, entry.name);
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
          prepareMigrationRuntimeManifest(file, drizzleDir, readMigrationStartVersion(db), true);
        } finally { db.close(); }
      }
    },
  }, cutover !== undefined);
}
