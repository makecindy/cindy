import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AdmissionError, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { isSqliteLockContention } from '@cindy/maker-core/runtime-owner-lock';
import { readLinuxCutover, type LinuxPaths } from './linuxCutoverBinding.js';
import { readSchemaMigrationBootIdentity } from './localDb/schemaMigrationBootIdentity.js';

const guidance = {
  WRITER: 'WRITER_STILL_RUNNING', REBOOT: 'WRITER_RESTART_REQUIRED', UPDATE: 'WRITER_UPGRADE_REQUIRED',
  CLIENT: 'HOST_PROFILE_ADOPTED', OFFLINE: 'HOST_OFFLINE', BUSY: 'HOST_BUSY', PENDING: 'HANDOVER_PENDING',
  VERIFY: 'HANDOVER_UNVERIFIED', DIRECTORY: 'HANDOVER_UNVERIFIED', LEDGER: 'HANDOVER_UNVERIFIED',
  ENDPOINT: 'HANDOVER_UNVERIFIED', INSTANCE: 'HANDOVER_UNVERIFIED', PROOF: 'HANDOVER_UNVERIFIED',
} as const;
type Stage = keyof typeof guidance;
const stages = new WeakMap<AdmissionError, Stage>();

export function recoveryFailure(stage: Stage): AdmissionError {
  const error = new AdmissionError('HANDOVER_UNVERIFIED');
  stages.set(error, stage);
  return error;
}

export function recoveryStage(error: unknown): Stage | undefined {
  return error instanceof AdmissionError ? stages.get(error) : undefined;
}

export function recoveryMessage(error: AdmissionError, t: (key: string) => string): string {
  const stage = stages.get(error) ?? (error.code === 'WRITER_STILL_RUNNING' ? 'WRITER'
    : error.code === 'WRITER_RESTART_REQUIRED' ? 'REBOOT'
    : error.code === 'WRITER_UPGRADE_REQUIRED' ? 'UPDATE'
    : error.code === 'HOST_PROFILE_ADOPTED' ? 'CLIENT' : 'VERIFY');
  return t('profileHandover.' + guidance[stage]) + '\n\n[PH-' + stage + ']';
}

const probes = {
  'cindy-host-service.lock.db': 'PRAGMA schema_version',
  [WRITER_ADMISSION_LEDGER_FILE]: 'SELECT minimum, state, profile FROM handover LIMIT 2',
};

function inspect(root: string, name: keyof typeof probes) {
  const file = join(root, name);
  const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile() || before.nlink !== 1n || !before.ino) throw recoveryFailure('LEDGER');
  if (name === WRITER_ADMISSION_LEDGER_FILE && before.size === 0n) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const rows = db.prepare(probes[name]).all();
    const after = lstatSync(file, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || after.nlink !== 1n) throw recoveryFailure('LEDGER');
    return rows;
  } finally { db.close(); }
}

export function unavailableHost(profile: string): AdmissionError {
  try {
    const root = realpathSync(profile);
    inspect(root, 'cindy-host-service.lock.db');
    const rows = inspect(root, WRITER_ADMISSION_LEDGER_FILE);
    if (root !== realpathSync(profile)) return recoveryFailure('DIRECTORY');
    if (!rows) return recoveryFailure('OFFLINE');
    const row = rows[0];
    if (rows.length !== 1 || row.profile !== root || typeof row.minimum !== 'number' ||
        !Number.isSafeInteger(row.minimum) || row.minimum < 1 || (row.state !== 'pending' && row.state !== 'host'))
      return recoveryFailure('LEDGER');
    if (row.minimum > 1) return new AdmissionError('WRITER_UPGRADE_REQUIRED');
    return recoveryFailure(row.state === 'pending' ? 'PENDING' : 'OFFLINE');
  } catch (error) {
    return recoveryFailure(isSqliteLockContention(error) ? 'BUSY' : 'LEDGER');
  }
}

export async function resolveRestart(error: AdmissionError, paths?: LinuxPaths): Promise<AdmissionError> {
  if (!paths || error.code !== 'WRITER_RESTART_REQUIRED') return error;
  try {
    const boot = await readSchemaMigrationBootIdentity();
    const receipt = readLinuxCutover(paths);
    if (boot) return boot === receipt.boot ? error : unavailableHost(paths.target);
  } catch {}
  return recoveryFailure('VERIFY');
}
