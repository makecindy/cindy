import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  AdmissionError,
  withUnadoptedProfile,
  WRITER_ADMISSION_LEDGER_FILE,
} from '@cindy/maker-core/handover-gate';
import { isSqliteLockContention } from '@cindy/maker-core/runtime-owner-lock';
import { CLIENT_REGISTRY_DIRECTORY, retirementFileIdentity } from './host-cutover-launch.js';
import {
  ownedDirectory,
  readLinuxCutover,
  withdrawLinuxCutover,
  type LinuxPaths,
} from './linuxCutoverBinding.js';
import {
  assertHandoverReceiptHasNoCleanExitRows,
  withServiceLeaseExclusiveCheck,
} from './localDb/handoverUnadoptedSqliteProbe.js';
import { recoveryFailure } from './profileHandoverRecovery.js';
import { resolveVerifiedWindowsPhysicalPath } from './windowsPhysicalPathCore.js';

const physicalPathIo = { lstatSync, realpathSync };
const LAUNCH_RECORD_FILE = /^[a-f0-9-]{36}\.json$/i;
const HOST_RUNTIME_LEASE_FILE = /^cindy-host-runtime-.+\.lock\.db(?:-(?:wal|shm|journal))?$/;
const ADOPTION_MARKER_TEMP_FILE = /^\.writer-admission\.adopted\.json\.\d+-[0-9a-f]{16}\.tmp$/;
const HOST_SERVICE_LOCK_FILE = 'cindy-host-service.lock.db';

function presentStat(filePath: string) {
  return lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
}

function verifyPhysicalEntry(targetPath: string, kind: 'file' | 'directory', platform: NodeJS.Platform): string | null {
  try {
    return resolveVerifiedWindowsPhysicalPath(physicalPathIo, targetPath, { kind, platform }).canonical;
  } catch {
    return null;
  }
}

export function hasCustomVersionHandoverBlocker(source: string, platform: NodeJS.Platform = process.platform): boolean {
  const canonicalSource = verifyPhysicalEntry(source, 'directory', platform);
  if (!canonicalSource) return false;
  const versionsRoot = join(canonicalSource, 'cindy-versions');
  const rootStat = presentStat(versionsRoot);
  if (!rootStat) return false;
  if (!rootStat.isDirectory()) return false;
  const canonicalVersionsRoot = verifyPhysicalEntry(versionsRoot, 'directory', platform);
  if (!canonicalVersionsRoot) return false;

  let detected = false;

  for (const fileName of ['selected.json', 'pending.json'] as const) {
    const filePath = join(canonicalVersionsRoot, fileName);
    const stat = presentStat(filePath);
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1n || !verifyPhysicalEntry(filePath, 'file', platform)) {
      return false;
    }
    detected = true;
  }

  const versionsDir = join(canonicalVersionsRoot, 'versions');
  const versionsStat = presentStat(versionsDir);
  if (versionsStat) {
    if (!versionsStat.isDirectory() || !verifyPhysicalEntry(versionsDir, 'directory', platform)) {
      return false;
    }
    detected = true;
  }

  const launchesDir = join(canonicalVersionsRoot, 'launches');
  const launchesStat = presentStat(launchesDir);
  if (launchesStat) {
    if (!launchesStat.isDirectory() || !verifyPhysicalEntry(launchesDir, 'directory', platform)) {
      return false;
    }
    let launchNames: string[] = [];
    try {
      launchNames = readdirSync(launchesDir);
    } catch (error) {
      // A concurrent custom-version switch can remove the directory after the stat above;
      // treat it as absent instead of failing the whole startup route.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    for (const name of launchNames) {
      if (!LAUNCH_RECORD_FILE.test(name)) continue;
      const launchFile = join(launchesDir, name);
      const stat = presentStat(launchFile);
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1n || !verifyPhysicalEntry(launchFile, 'file', platform)) {
        return false;
      }
      detected = true;
    }
  }

  return detected;
}

function withOptionalServiceLeaseLock(
  directory: string,
  platform: NodeJS.Platform,
  operation: () => void,
): void {
  const serviceLock = join(directory, HOST_SERVICE_LOCK_FILE);
  const stat = presentStat(serviceLock);
  if (!stat) {
    operation();
    return;
  }
  if (!stat.isFile() || stat.nlink !== 1n || !verifyPhysicalEntry(serviceLock, 'file', platform)) {
    throw recoveryFailure('VERIFY');
  }
  withServiceLeaseExclusiveCheck(serviceLock, stat.size, operation);
}

function removeRegularSingleLinkFileIfPresent(filePath: string, platform: NodeJS.Platform): void {
  const stat = presentStat(filePath);
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n || !verifyPhysicalEntry(filePath, 'file', platform)) {
    throw recoveryFailure('VERIFY');
  }
  unlinkSync(filePath);
}

export interface UnadoptedCustomVersionRollbackDeps<TInput, TSnapshot, TCheckpoint> {
  readonly input: TInput & { readonly platform: NodeJS.Platform };
  readonly source: string;
  readonly target: string;
  readonly file: string;
  readonly paths: LinuxPaths;
  acquireManagedLock(input: TInput): { assertCurrent(): void; release(): void } | null;
  readManagedReceipt(file: string, windows: boolean): TSnapshot;
  checkpointPath(input: TInput): string;
  loadCheckpoint(input: TInput): TCheckpoint | null;
}

type ReceiptLike = {
  readonly transport: {
    readonly id: string;
    readonly boot: string;
    readonly owner: string;
    readonly generation: number;
    readonly identity: string;
  };
  readonly reboot: null | { readonly clean?: string | null };
};

type CheckpointLike = {
  readonly id: string;
  readonly boot: string;
  readonly owner: string;
  readonly generation: number;
  readonly fingerprint: string | null;
  readonly recovery?: unknown;
};

export function rollbackUnadoptedCustomVersionHandover<
  TInput,
  TSnapshot extends ReceiptLike,
  TCheckpoint extends CheckpointLike,
>(deps: UnadoptedCustomVersionRollbackDeps<TInput, TSnapshot, TCheckpoint>): void {
  const { input, source, target, file, paths } = deps;
  const lock = deps.acquireManagedLock(input);
  if (!lock) throw recoveryFailure('BUSY');
  try {
    lock.assertCurrent();
    if (!hasCustomVersionHandoverBlocker(source, input.platform)) {
      throw recoveryFailure('VERIFY');
    }

    if (input.platform === 'linux') {
      ownedDirectory(paths.source);
      ownedDirectory(paths.target);
      const receipt = readLinuxCutover(paths);
      if (presentStat(join(paths.receipt, 'registry', 'sealed'))) {
        throw recoveryFailure('VERIFY');
      }
      const registryStat = presentStat(join(paths.source, '.dev-instances'));
      if (!registryStat || !registryStat.isDirectory() || (registryStat.mode & 0o200n) === 0n) {
        throw recoveryFailure('VERIFY');
      }
      const cpPath = deps.checkpointPath(input);
      const cp = deps.loadCheckpoint(input);
      if (cp) {
        if (
          cp.id !== receipt.id ||
          cp.boot !== receipt.boot ||
          cp.owner !== receipt.owner ||
          cp.generation !== receipt.generation ||
          cp.fingerprint !== null ||
          cp.recovery !== undefined
        ) {
          throw recoveryFailure('VERIFY');
        }
      }
      withUnadoptedProfile(paths.target, pending => {
        if (pending) throw recoveryFailure('VERIFY');
        const uid = process.getuid?.();
        for (const name of readdirSync(paths.target)) {
          const allowed =
            name === WRITER_ADMISSION_LEDGER_FILE ||
            name === `${WRITER_ADMISSION_LEDGER_FILE}-journal` ||
            name === HOST_SERVICE_LOCK_FILE ||
            name === `${HOST_SERVICE_LOCK_FILE}-journal`;
          if (!allowed) throw recoveryFailure('VERIFY');
          const stat = presentStat(join(paths.target, name));
          if (!stat || !stat.isFile() || stat.nlink !== 1n || (uid !== undefined && stat.uid !== BigInt(uid))) {
            throw recoveryFailure('VERIFY');
          }
        }
        withOptionalServiceLeaseLock(paths.target, 'linux', () => {
          lock.assertCurrent();
          if (!hasCustomVersionHandoverBlocker(source, 'linux')) throw recoveryFailure('VERIFY');
          if (readLinuxCutover(paths).id !== receipt.id) throw recoveryFailure('VERIFY');
          withdrawLinuxCutover(paths, receipt.id);
          removeRegularSingleLinkFileIfPresent(cpPath, 'linux');
          // Unlink the service lock and its journal while the exclusive lease is still held,
          // so a Host that acquires the lease right after release cannot lose its lock file.
          removeRegularSingleLinkFileIfPresent(join(paths.target, HOST_SERVICE_LOCK_FILE), 'linux');
          removeRegularSingleLinkFileIfPresent(join(paths.target, `${HOST_SERVICE_LOCK_FILE}-journal`), 'linux');
        });
      });
      if (presentStat(paths.receipt)) throw recoveryFailure('VERIFY');
      lock.assertCurrent();
      return;
    }

    const windows = input.platform === 'win32';
    withUnadoptedProfile(source, pending => {
      if (pending) throw recoveryFailure('VERIFY');
      for (const name of readdirSync(source)) {
        if (
          name === 'host-endpoint.json' ||
          name === 'host-api-token' ||
          name === CLIENT_REGISTRY_DIRECTORY ||
          HOST_RUNTIME_LEASE_FILE.test(name) ||
          ADOPTION_MARKER_TEMP_FILE.test(name)
        ) {
          throw recoveryFailure('VERIFY');
        }
      }
      if (presentStat(`${file}-wal`) || presentStat(`${file}-shm`)) {
        throw recoveryFailure('VERIFY');
      }
      withOptionalServiceLeaseLock(source, input.platform, () => {
        lock.assertCurrent();
        if (!hasCustomVersionHandoverBlocker(source, input.platform)) throw recoveryFailure('VERIFY');
        const snap = deps.readManagedReceipt(file, windows);
        if (windows) {
          if (snap.reboot && snap.reboot.clean !== null) throw recoveryFailure('VERIFY');
        } else {
          assertHandoverReceiptHasNoCleanExitRows(file);
        }
        const cpPath = deps.checkpointPath(input);
        const cp = deps.loadCheckpoint(input);
        if (cp) {
          if (
            cp.id !== snap.transport.id ||
            cp.boot !== snap.transport.boot ||
            cp.owner !== snap.transport.owner ||
            cp.generation !== snap.transport.generation ||
            cp.recovery !== undefined
          ) {
            throw recoveryFailure('VERIFY');
          }
        }
        if (retirementFileIdentity(file, 1n, windows) !== snap.transport.identity) {
          throw recoveryFailure('VERIFY');
        }
        removeRegularSingleLinkFileIfPresent(cpPath, input.platform);
        unlinkSync(file);
        removeRegularSingleLinkFileIfPresent(`${file}-journal`, input.platform);
      });
    });
    if (presentStat(file)) throw recoveryFailure('VERIFY');
    lock.assertCurrent();
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw recoveryFailure(isSqliteLockContention(error) ? 'BUSY' : 'VERIFY');
  } finally {
    lock.release();
  }
}
