import { AsyncLocalStorage } from 'node:async_hooks';
import { withMaintenanceAnchor, openMaintenanceDirectory, type MaintenanceDirectory } from '../utils/maintenanceDirectory.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readlinkSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';

import { profileRootForOwnerDirectory } from '../dataOwnerPath.js';
import { captureProfileDirectory } from '../utils/profileDirectory.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import {
  isLaterProcessThan,
  readDesktopProcessIdentity,
  type DesktopProcessIdentity,
} from '../desktopProcessIdentity.js';
import type { WorkspaceMigrationPhase } from '../../shared/workspaceMigration.js';
import { copyTree, directoryIdentity, entry, inside, inspectTree, workspaceEntryIdentity } from './tree.js';
import {
  beginWorkspaceMigrationStartupProgress,
  type WorkspaceMigrationStartupProgressJob,
} from './startupState.js';

async function normalizeComparePath(value: string): Promise<string> {
  const resolved = path.resolve(value);
  const canonical = await fs
    .realpath(path.dirname(resolved))
    .then(
      (parent) => path.join(parent, path.basename(resolved)),
      () => resolved,
    );
  return process.platform === 'win32' ? path.toNamespacedPath(canonical).toLowerCase() : canonical;
}

const processToken = randomUUID();
const managedTokenPrefix = 'maintenance-v1:';
type MaintenanceReceiptIdentity = Pick<Receipt, 'id' | 'botId' | 'pid' | 'processIdentity' | 'processToken'>;
export type WorkspaceMaintenanceCheck = (receipt: Readonly<MaintenanceReceiptIdentity>) => Promise<void>;

function maintenanceIdentity(r: Receipt): MaintenanceReceiptIdentity {
  return { id: r.id, botId: r.botId, pid: r.pid, processIdentity: r.processIdentity && { ...r.processIdentity }, processToken: r.processToken };
}

const startupWarnings = new Map<string, { id: string; code: string }>();
type Phase =
  | 'pending'
  | 'copying'
  | 'prepared'
  | 'switching'
  | 'linked'
  | 'completed'
  | 'failed'
  | 'cancelled';
interface Receipt {
  version: 1;
  id: string;
  botId: string;
  target: string;
  parentIdentity: string;
  sourceIdentity: string;
  previousTarget?: string;
  processToken: string;
  processIdentity?: DesktopProcessIdentity;
  pid: number;
  phase: Phase;
  targetIdentity?: string;
  digest?: string;
  absoluteLinks?: Record<string, string>;
  error?: string;
  backupRemaining?: boolean;
  provisioned?: true;
}

function trimAbsoluteLinksIfReceiptExceedsLimit(receipt: Receipt, phase: Phase): void {
  if (Buffer.byteLength(JSON.stringify({ ...receipt, phase })) > 12 * 1024)
    delete receipt.absoluteLinks;
}

const phases: Phase[] = [
  'pending',
  'copying',
  'prepared',
  'switching',
  'linked',
  'completed',
  'failed',
  'cancelled',
];

function botSegment(botId: string): string {
  if (typeof botId !== 'string' || !botId || botId.length > 200 || !teammateFolderName(botId))
    throw new Error('INVALID_BOT_ID');
  return teammateFolderName(botId);
}

function locations(ownerRoot: string, botId: string, receipt?: Receipt) {
  const source = path.join(ownerRoot, 'bots', botSegment(botId), 'workspace');
  return {
    source,
    journal: path.join(
      ownerRoot,
      'workspace-migrations',
      `${createHash('sha256').update(botId).digest('hex')}.json`,
    ),
    backup: receipt ? path.join(path.dirname(source), `.workspace-before-move-${receipt.id}`) : '',
    staging: receipt
      ? receipt.target === source
        ? path.join(path.dirname(source), `.workspace-return-${receipt.id}`)
        : receipt.target
      : '',
  };
}

async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function captureWorkspaceProfile(ownerRoot: string) {
  const profile = profileRootForOwnerDirectory(ownerRoot);
  return profile === undefined ? undefined : captureProfileDirectory(profile);
}

const journalContext = new AsyncLocalStorage<{
  ownerRoot: string;
  directory: MaintenanceDirectory;
  assertCurrent: () => void;
  logicalProfileRoot?: string;
  physicalProfileRoot?: string;
}>();

function capturedProfilePath(ownerRoot: string, candidate: string): string {
  const active = journalContext.getStore();
  if (active?.ownerRoot !== ownerRoot || !active.logicalProfileRoot || !active.physicalProfileRoot
    || !inside(active.logicalProfileRoot, candidate)) return candidate;
  return path.join(active.physicalProfileRoot, path.relative(active.logicalProfileRoot, candidate));
}

function assertCapturedProfileCurrent(ownerRoot: string): void {
  const active = journalContext.getStore();
  if (active?.ownerRoot === ownerRoot) active.assertCurrent();
}

function executionLocations(ownerRoot: string, receipt: Receipt) {
  const logical = locations(ownerRoot, receipt.botId, receipt);
  const source = capturedProfilePath(ownerRoot, logical.source);
  const target = capturedProfilePath(ownerRoot, receipt.target);
  const previousTarget = receipt.previousTarget
    ? capturedProfilePath(ownerRoot, receipt.previousTarget)
    : undefined;
  return {
    source,
    target,
    previousTarget,
    backup: path.join(path.dirname(source), `.workspace-before-move-${receipt.id}`),
    staging: receipt.target === logical.source
      ? path.join(path.dirname(source), `.workspace-return-${receipt.id}`)
      : target,
  };
}

async function withJournal<T>(ownerRoot: string, create: boolean,
  run: (directory: MaintenanceDirectory, assertCurrent: () => void) => Promise<T>,
) {
  const active = journalContext.getStore();
  if (active?.ownerRoot === ownerRoot) {
    active.assertCurrent();
    const result = await run(active.directory, active.assertCurrent);
    active.assertCurrent();
    return result;
  }
  const profile = captureWorkspaceProfile(ownerRoot);
  const journal = path.join(ownerRoot, 'workspace-migrations');
  const physicalJournal = profile ? path.join(profile.physical, path.relative(profile.logical, journal)) : journal;
  const assertCurrent = () => {
    if (profile && !profile.isCurrent()) throw new Error('Directory changed');
  };
  let directory: MaintenanceDirectory | undefined;
  try {
    const opened = openMaintenanceDirectory(physicalJournal, {
      createTail: create ? Number.POSITIVE_INFINITY : undefined,
    });
    directory = opened;
    assertCurrent();
    const result = await withMaintenanceAnchor(opened.path, physicalJournal,
      () => journalContext.run({
        ownerRoot,
        directory: opened,
        assertCurrent,
        logicalProfileRoot: profile?.logical,
        physicalProfileRoot: profile?.physical,
      }, () => run(opened, assertCurrent)));
    assertCurrent();
    return result;
  } catch (error) {
    assertCurrent();
    throw error;
  } finally { directory?.close(); }
}

async function save(
  ownerRoot: string,
  receipt: Receipt,
  assertCurrent?: () => void,
): Promise<void> {
  const { journal } = locations(ownerRoot, receipt.botId);
  assertCurrent?.();
  return withJournal(ownerRoot, true, async (directory, assertJournalCurrent) => {
    const destination = path.join(directory.path, path.basename(journal));
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      assertCurrent?.();
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(receipt)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      assertCurrent?.();
      assertJournalCurrent();
      await fs.rename(temporary, destination);
      await syncDirectory(directory.path);
      startupWarnings.delete(journal);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  });
}

async function locked<T>(ownerRoot: string, run: () => Promise<T>, beforeAttempt?: () => void): Promise<T> {
  beforeAttempt?.();
  return withJournal(ownerRoot, true, (directory, assertJournalCurrent) => withCrossProcessLock(
    path.join(directory.path, '.mutation.lock'),
    { label: 'workspace-migration', beforeAttempt: () => { assertJournalCurrent(); beforeAttempt?.(); } },
    async (status) => {
      if (!status.held) throw new Error('MIGRATION_BUSY');
      assertJournalCurrent();
      return run();
    },
  ));
}

async function read(ownerRoot: string, botId: string): Promise<Receipt | null> {
  const { journal } = locations(ownerRoot, botId);
  return readJournal(ownerRoot, journal, botId);
}

async function readJournal(
  ownerRoot: string,
  journal: string,
  botId?: string,
): Promise<Receipt | null> {
  const bytes = await withJournal(ownerRoot, false, async directory => {
    const name = path.join(directory.path, path.basename(journal));
    if (!(await entry(name))) return undefined;
    return readBoundedFileNoFollow(name, 16 * 1024);
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (bytes === undefined) return null;
  if (!bytes) throw new Error('MIGRATION_RECEIPT_UNREADABLE');
  const value = JSON.parse(bytes.toString('utf8')) as Receipt;
  if (
    value.version !== 1 ||
    (botId !== undefined && value.botId !== botId) ||
    !/^[a-f0-9-]{36}$/.test(value.id) ||
    typeof value.target !== 'string' ||
    !path.isAbsolute(value.target) ||
    typeof value.sourceIdentity !== 'string' ||
    (value.previousTarget !== undefined &&
      (typeof value.previousTarget !== 'string' || !path.isAbsolute(value.previousTarget))) ||
    (value.absoluteLinks !== undefined &&
      (!value.absoluteLinks || typeof value.absoluteLinks !== 'object' ||
        Array.isArray(value.absoluteLinks) ||
        Object.entries(value.absoluteLinks).some(([target, relative]) =>
          !path.isAbsolute(target) || target.includes('\0') || typeof relative !== 'string' ||
          relative.includes('\0') || path.isAbsolute(relative) || relative === '..' ||
          relative.startsWith(`..${path.sep}`)))) ||
    typeof value.parentIdentity !== 'string' ||
    typeof value.processToken !== 'string' ||
    (value.processIdentity !== undefined &&
      (!value.processIdentity ||
        !Number.isFinite(value.processIdentity.startedAtMs) ||
        value.processIdentity.startedAtMs <= 0 ||
        typeof value.processIdentity.executablePath !== 'string' ||
        !path.isAbsolute(value.processIdentity.executablePath))) ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    !phases.includes(value.phase) ||
    locations(ownerRoot, value.botId).journal !== journal
  )
    throw new Error('MIGRATION_RECEIPT_INVALID');
  return value;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function requesterIsActive(receipt: Receipt): Promise<boolean> {
  if (receipt.processToken === processToken || receipt.processToken === managedTokenPrefix + processToken) return true;
  if (!isAlive(receipt.pid)) return false;
  if (!receipt.processIdentity) return true;
  const identity = await readDesktopProcessIdentity(receipt.pid);
  return !identity || !isLaterProcessThan(receipt, identity);
}

async function validateTarget(
  ownerRoot: string,
  source: string,
  target: string,
  previousTarget?: string,
): Promise<string> {
  if (!path.isAbsolute(target) || target.length > 4096 || target.includes('\0'))
    throw new Error('ABSOLUTE_TARGET_REQUIRED');
  if (process.platform === 'win32' && (target.startsWith('\\\\') || target.includes(':', 2)))
    throw new Error('LOCAL_DISK_REQUIRED');
  const parent = await fs.realpath(path.dirname(target));
  const resolved = path.join(parent, path.basename(target));
  const physicalOwner = await fs.realpath(ownerRoot);
  if (
    previousTarget &&
    (await normalizeComparePath(resolved)) === (await normalizeComparePath(source))
  )
    return source;
  const physicalSource = previousTarget ?? (await fs.realpath(source));
  if (
    inside(physicalOwner, resolved) ||
    inside(resolved, physicalOwner) ||
    inside(physicalSource, resolved) ||
    inside(resolved, physicalSource)
  )
    throw new Error('TARGET_OVERLAPS_CINDY_DATA');
  return resolved;
}

export async function assertBotHome(ownerRoot: string, botId: string) {
  const { source } = locations(ownerRoot, botId);
  if (
    (await fs.realpath(path.dirname(source))) !==
    path.join(await fs.realpath(ownerRoot), 'bots', botSegment(botId))
  )
    throw new Error('BOT_HOME_IS_REDIRECTED');
}

function activeRedirect(source: string, receipt: Receipt | null): string | undefined {
  if (receipt?.phase === 'completed') return receipt.target === source ? undefined : receipt.target;
  return receipt?.previousTarget;
}

async function preflight(
  ownerRoot: string,
  botId: string,
  target: string,
  existing: Receipt | null,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await assertBotHome(ownerRoot, botId);
  const { source } = locations(ownerRoot, botId);
  const previousTarget = activeRedirect(source, existing);
  if (previousTarget && existing) {
    if (!(await usableWorkspace(ownerRoot, existing)))
      throw new Error('MOVED_WORKSPACE_UNAVAILABLE');
  } else if ((await entry(source))?.isSymbolicLink()) {
    throw new Error('WORKSPACE_ALREADY_REDIRECTED');
  } else if (existing && !(await usableWorkspace(ownerRoot, existing))) {
    throw new Error('SOURCE_PATH_CHANGED');
  }
  const physicalSource = previousTarget ?? source;
  const sourceIdentity = await directoryIdentity(physicalSource);
  const destination = await validateTarget(ownerRoot, source, target, previousTarget);
  if (destination !== source && (await entry(destination))) throw new Error('TARGET_EXISTS');
  const summary = await inspectTree(physicalSource, source, false, signal);
  const disk = await fs.statfs(path.dirname(destination), { bigint: true });
  if (disk.bavail * disk.bsize < BigInt(summary.bytes)) throw new Error('INSUFFICIENT_SPACE');
  return {
    source: physicalSource,
    previousTarget,
    target: destination,
    sourceIdentity,
    parentIdentity: await directoryIdentity(path.dirname(destination)),
    ...summary,
  };
}

export async function previewWorkspaceMove(
  ownerRoot: string,
  botId: string,
  target: string,
  signal?: AbortSignal,
) {
  const { previousTarget: _previousTarget, ...planned } = await preflight(
    ownerRoot,
    botId,
    target,
    await read(ownerRoot, botId),
    signal,
  );
  return {
    ...planned,
    execution: 'next-host-start',
    scope: 'workspace-only',
    preservesLogicalPath: true,
  };
}

export async function workspaceMoveStatus(ownerRoot: string, botId: string) {
  const receipt = await read(ownerRoot, botId);
  const { source, backup, staging, journal } = locations(ownerRoot, botId, receipt ?? undefined);
  const warning = startupWarnings.get(journal);
  const workspaceAvailable =
    receipt && (receipt.previousTarget || !['pending', 'cancelled'].includes(receipt.phase))
      ? await usableWorkspace(ownerRoot, receipt).catch(() => false)
      : await fs.stat(source, { bigint: true }).then(
          (info) => info.isDirectory(),
          () => false,
        );
  return {
    scope: 'local',
    botId,
    source,
    currentTarget: activeRedirect(source, receipt),
    workspaceAvailable,
    startupWarning: warning?.id === receipt?.id ? warning?.code : undefined,
    phase: (receipt?.phase ?? 'none') as WorkspaceMigrationPhase,
    target: receipt?.target,
    error: receipt?.error,
    backupRemaining: receipt?.backupRemaining,
    backup: receipt?.previousTarget ?? (receipt ? backup : undefined),
    stagedCopy: receipt?.phase === 'failed' && receipt.target === source &&
      (await sameDirectory(staging, receipt.targetIdentity)) ? staging : undefined,
    historyDirectory: path.join(
      ownerRoot,
      'workspace-migrations',
      'history',
      createHash('sha256').update(botId).digest('hex'),
    ),
  };
}

export async function requestWorkspaceMove(
  ownerRoot: string,
  botId: string,
  target: string,
  assertCurrent: () => void,
  signal?: AbortSignal,
  bindMaintenance?: WorkspaceMaintenanceCheck,
) {
  const assertLive = () => {
    signal?.throwIfAborted();
    assertCurrent();
  };
  return locked(ownerRoot, () => requestMove(ownerRoot, botId, target, assertLive, signal, bindMaintenance), assertLive);
}

async function requestMove(
  ownerRoot: string,
  botId: string,
  target: string,
  assertCurrent: () => void,
  signal?: AbortSignal,
  bindMaintenance?: WorkspaceMaintenanceCheck,
) {
  const existing = await read(ownerRoot, botId);
  if (existing && !['failed', 'cancelled'].includes(existing.phase)) {
    if ((await normalizeComparePath(target)) === (await normalizeComparePath(existing.target))) {
      if (bindMaintenance && !existing.processToken.startsWith(managedTokenPrefix)) throw new Error('MIGRATION_REGISTRAR_UNKNOWN');
      return workspaceMoveStatus(ownerRoot, botId);
    }
    if (existing.phase !== 'completed') throw new Error('MIGRATION_ALREADY_REGISTERED');
  }
  const planned = await preflight(ownerRoot, botId, target, existing, signal);
  const identity = await readDesktopProcessIdentity(process.pid);
  assertCurrent();
  if (existing) {
    await withJournal(ownerRoot, true, async directory => {
      const pinned = openMaintenanceDirectory(path.sep + path.join('history', createHash('sha256').update(botId).digest('hex')), { createTail: 2, parent: directory });
      const history = pinned.path;
      try {
        const historyFile = path.join(history, `${existing.id}.json`);
        const contents = JSON.stringify(existing);
        const file = await fs
          .open(historyFile, 'wx', 0o600)
          .catch(async (error: NodeJS.ErrnoException) => {
            if (
              error.code !== 'EEXIST' ||
              (await readBoundedFileNoFollow(historyFile, 16 * 1024))?.toString('utf8') !== contents
            )
              throw error;
            return null;
          });
        if (file) {
          try {
            await file.writeFile(contents);
            await file.sync();
          } finally {
            await file.close();
          }
        }
        await syncDirectory(history);
      } finally { pinned.close(); }
    });
  }
  const receipt: Receipt = {
    version: 1,
    id: randomUUID(),
    botId,
    target: planned.target,
    sourceIdentity: planned.sourceIdentity,
    previousTarget: planned.previousTarget,
    parentIdentity: planned.parentIdentity,
    processToken: bindMaintenance ? managedTokenPrefix + processToken : processToken,
    ...(identity ? { processIdentity: identity } : {}),
    pid: process.pid,
    phase: 'pending',
  };
  if (bindMaintenance) {
    if (!identity) throw new Error('MIGRATION_REGISTRAR_UNKNOWN');
    await bindMaintenance(maintenanceIdentity(receipt));
  }
  await save(ownerRoot, receipt, assertCurrent);
  return workspaceMoveStatus(ownerRoot, botId);
}

export async function withWorkspaceMaintenanceLaunch<T>(
  ownerRoot: string, launch: (receipts: ReadonlyArray<MaintenanceReceiptIdentity>) => Promise<T>,
): Promise<T> {
  return locked(ownerRoot, async () => {
    const directory = path.join(ownerRoot, 'workspace-migrations');
    const receipts: MaintenanceReceiptIdentity[] = [];
    for (const name of await withJournal(ownerRoot, false, d => fs.readdir(d.path))) {
      if (!name.endsWith('.json')) continue;
      const receipt = await readJournal(ownerRoot, path.join(directory, name));
      if (receipt && receipt.processToken.startsWith(managedTokenPrefix) && receipt.phase !== 'cancelled'
        && receipt.phase !== 'failed' && (receipt.phase !== 'completed' || receipt.backupRemaining))
        receipts.push(maintenanceIdentity(receipt));
    }
    return launch(receipts);
  });
}

export async function withWorkspaceMaintenanceReceipt<T>(
  ownerRoot: string, botId: string, expectedId: string,
  visit: (identity: Readonly<MaintenanceReceiptIdentity>, phase: Phase) => Promise<T>,
): Promise<T> {
  return locked(ownerRoot, async () => {
    const receipt = await read(ownerRoot, botId);
    if (!receipt || receipt.id !== expectedId || !receipt.processToken.startsWith(managedTokenPrefix))
      throw new Error('MIGRATION_RECEIPT_CHANGED');
    return visit(maintenanceIdentity(receipt), receipt.phase);
  });
}

export async function cancelWorkspaceMove(
  ownerRoot: string,
  botId: string,
  assertCurrent: () => void,
) {
  return locked(ownerRoot, async () => {
    const receipt = await read(ownerRoot, botId);
    if (receipt && !['pending', 'failed', 'cancelled'].includes(receipt.phase)) {
      if (receipt.phase === 'completed' || !(await usableWorkspace(ownerRoot, receipt)))
        throw new Error('MIGRATION_CANNOT_CANCEL');
    }
    assertCurrent();
    if (receipt) await save(ownerRoot, { ...receipt, phase: 'cancelled' }, assertCurrent);
    return workspaceMoveStatus(ownerRoot, botId);
  }, assertCurrent);
}

export async function withWorkspaceMoveDeletion<T>(
  ownerRoot: string,
  botId: string,
  assertCurrent: () => void,
  remove: (cancelPending: () => Promise<void>) => Promise<T>,
): Promise<T> {
  return locked(ownerRoot, async () => {
    const receipt = await read(ownerRoot, botId);
    if (receipt && !['pending', 'failed', 'cancelled', 'completed'].includes(receipt.phase))
      throw new Error('WORKSPACE_MOVE_IN_PROGRESS');
    assertCurrent();
    return remove(async () => {
      assertCurrent();
      if (receipt?.phase === 'pending')
        await save(ownerRoot, { ...receipt, phase: 'cancelled' }, assertCurrent);
    });
  }, assertCurrent);
}

async function sameDirectory(dir: string, identity: string | undefined): Promise<boolean> {
  return (
    !!identity &&
    (await directoryIdentity(dir).then(
      (value) => value === identity,
      () => false,
    ))
  );
}

async function linkedTo(source: string, target: string): Promise<boolean> {
  if (!(await entry(source))?.isSymbolicLink()) return false;
  const raw = path.resolve(path.dirname(source), await fs.readlink(source));
  const pointed = await fs.realpath(path.dirname(raw)).then(
    (parent) => path.join(parent, path.basename(raw)),
    () => raw,
  );
  const normalize = (value: string) =>
    process.platform === 'win32' ? path.toNamespacedPath(value).toLowerCase() : value;
  return normalize(pointed) === normalize(target);
}

async function matchesLocation(
  logical: string,
  physical: string | undefined,
  identity: string | undefined,
): Promise<boolean> {
  if (!physical || physical === logical) return sameDirectory(logical, identity);
  return (await linkedTo(logical, physical)) && (await sameDirectory(physical, identity));
}

async function usableWorkspace(ownerRoot: string, receipt: Receipt): Promise<boolean> {
  const { source } = locations(ownerRoot, receipt.botId, receipt);
  return receipt.phase === 'completed'
    ? matchesLocation(source, receipt.target, receipt.targetIdentity)
    : matchesLocation(source, receipt.previousTarget, receipt.sourceIdentity);
}

async function restoreOriginal(ownerRoot: string, receipt: Receipt): Promise<void> {
  const logicalSource = locations(ownerRoot, receipt.botId, receipt).source;
  const { source, target, previousTarget, backup, staging } = executionLocations(ownerRoot, receipt);
  const oldLink = previousTarget;
  const hasPreviousEntry = (where: string) =>
    oldLink ? linkedTo(where, oldLink) : sameDirectory(where, receipt.sourceIdentity);
  if (await hasPreviousEntry(source)) return;
  if (!(await hasPreviousEntry(backup)))
    throw new Error('ORIGINAL_WORKSPACE_UNAVAILABLE');
  if (await entry(source)) {
    if (receipt.target === logicalSource) {
      if (!(await sameDirectory(source, receipt.targetIdentity)) || (await entry(staging)))
        throw new Error('SOURCE_PATH_CHANGED');
      await fs.rename(source, staging);
    } else {
      if (!(await linkedTo(source, target))) throw new Error('SOURCE_PATH_CHANGED');
      await fs.unlink(source);
    }
  }
  await fs.rename(backup, source);
  await syncDirectory(path.dirname(source));
}

async function cleanupBackup(
  ownerRoot: string,
  receipt: Receipt,
  verifiedInCurrentRun = false,
  preservedAbsoluteLinks?: ReadonlyMap<string, string>,
): Promise<void> {
  const logical = locations(ownerRoot, receipt.botId, receipt);
  const { source, target, previousTarget, backup } = executionLocations(ownerRoot, receipt);
  const oldDirectory = previousTarget ?? backup;
  try {
    if (await entry(backup)) {
      await assertBotHome(ownerRoot, receipt.botId);
      if (receipt.previousTarget) {
        await validateTarget(ownerRoot, logical.source, receipt.previousTarget, receipt.target);
      }
      if (!(await matchesLocation(source, target, receipt.targetIdentity)))
        throw new Error('TARGET_UNAVAILABLE');
      const backupMatchesIdentity = await matchesLocation(
        backup,
        previousTarget,
        receipt.sourceIdentity,
      );
      const digestsMatch =
        backupMatchesIdentity &&
        ((!receipt.previousTarget && verifiedInCurrentRun) ||
          ((await inspectTree(
            oldDirectory,
            logical.source,
            true,
            undefined,
            preservedAbsoluteLinks ?? new Map(Object.entries(receipt.absoluteLinks ?? {})),
          )).digest === receipt.digest &&
            (await inspectTree(target, logical.source)).digest === receipt.digest));
      if (!digestsMatch) {
        receipt.backupRemaining = true;
        receipt.error = 'MOVED_BACKUP_RETAINED_FOR_REVIEW';
        await save(ownerRoot, receipt);
        return;
      }
      if (!(await matchesLocation(backup, previousTarget, receipt.sourceIdentity)))
        throw new Error('SOURCE_PATH_CHANGED');
      await fs.rm(oldDirectory, { recursive: true });
      if (receipt.previousTarget) {
        await syncDirectory(path.dirname(oldDirectory));
        await fs.unlink(backup);
      }
      await syncDirectory(path.dirname(backup));
    }
    receipt.backupRemaining = false;
    delete receipt.error;
  } catch {
    receipt.backupRemaining = !!(await entry(backup));
    receipt.error = 'MOVED_BACKUP_CLEANUP_INCOMPLETE';
  }
  await save(ownerRoot, receipt);
}

async function execute(
  ownerRoot: string,
  receipt: Receipt,
  progressJob?: WorkspaceMigrationStartupProgressJob,
): Promise<void> {
  const logicalSource = locations(ownerRoot, receipt.botId, receipt).source;
  const { source, target, previousTarget, backup, staging } = executionLocations(ownerRoot, receipt);
  const physicalSource = receipt.previousTarget ?? source;
  const persist = async (phase: Phase) => {
    await save(ownerRoot, { ...receipt, phase });
    receipt.phase = phase;
  };
  await assertBotHome(ownerRoot, receipt.botId);
  try {
    if (receipt.phase === 'switching' || receipt.phase === 'linked') {
      if (await matchesLocation(source, target, receipt.targetIdentity)) {
        progressJob?.update({ phase: 'cleaning', progress: 92 });
        receipt.backupRemaining = !!(await entry(backup));
        await persist('completed');
        await cleanupBackup(ownerRoot, receipt);
        progressJob?.update({ phase: 'cleaning', progress: 100 });
        return;
      }
      await restoreOriginal(ownerRoot, receipt);
      throw new Error('CUTOVER_INTERRUPTED_OR_TARGET_UNAVAILABLE');
    }
    progressJob?.update({ phase: 'preparing', progress: 5, copiedBytes: 0, totalBytes: 0 });
    if (!(await matchesLocation(source, previousTarget, receipt.sourceIdentity)))
      throw new Error('SOURCE_PATH_CHANGED');
    if (
      (await validateTarget(ownerRoot, logicalSource, receipt.target, receipt.previousTarget)) !==
        receipt.target ||
      !(await sameDirectory(path.dirname(target), receipt.parentIdentity))
    )
      throw new Error('TARGET_PARENT_CHANGED');
    const targetExists = !!(await entry(staging));
    if (
      targetExists &&
      (!['copying', 'prepared'].includes(receipt.phase) ||
        !(await sameDirectory(staging, receipt.targetIdentity)))
    )
      throw new Error('TARGET_EXISTS');
    if (await entry(backup)) throw new Error('BACKUP_EXISTS');
    if (!targetExists) {
      await fs.mkdir(staging, { mode: 0o700 });
      await syncDirectory(path.dirname(staging));
      receipt.targetIdentity = await directoryIdentity(staging);
    }
    await persist('copying');
    const before = await inspectTree(physicalSource, logicalSource);
    receipt.absoluteLinks = Object.fromEntries(before.absoluteLinks);
    const totalBytes = Number(before.bytes);
    progressJob?.update({
      phase: 'copying',
      progress: 12,
      copiedBytes: 0,
      totalBytes,
    });
    let lastEmitAt = 0;
    await copyTree(
      physicalSource,
      staging,
      true,
      (copiedBytes) => {
        if (!progressJob) return;
        const now = Date.now();
        if (now - lastEmitAt < 100 && copiedBytes < totalBytes) return;
        lastEmitAt = now;
        const ratio = totalBytes > 0 ? Math.min(1, copiedBytes / totalBytes) : 1;
        progressJob.update({
          phase: 'copying',
          progress: 12 + Math.round(ratio * 63),
          copiedBytes: Math.min(copiedBytes, totalBytes),
          totalBytes,
        });
      },
      logicalSource,
      receipt.target,
    );
    progressJob?.update({
      phase: 'verifying',
      progress: 76,
      copiedBytes: totalBytes,
      totalBytes,
    });
    const copied = await inspectTree(staging, logicalSource);
    if (before.digest !== copied.digest) throw new Error('WORKSPACE_CHANGED');
    receipt.digest = copied.digest;
    trimAbsoluteLinksIfReceiptExceedsLimit(receipt, 'prepared');
    await persist('prepared');
    if (receipt.target !== logicalSource) {
      const probe = path.join(path.dirname(source), `.workspace-link-probe-${receipt.id}`);
      await fs.symlink(receipt.target, probe, process.platform === 'win32' ? 'junction' : 'dir');
      await fs.unlink(probe);
    }
    if (
      !(await sameDirectory(staging, receipt.targetIdentity)) ||
      !(await matchesLocation(source, previousTarget, receipt.sourceIdentity)) ||
      !(await sameDirectory(path.dirname(target), receipt.parentIdentity))
    )
      throw new Error('TARGET_CHANGED');
    progressJob?.update({ phase: 'switching', progress: 86 });
    await persist('switching');
    assertCapturedProfileCurrent(ownerRoot);
    await fs.rename(source, backup);
    await syncDirectory(path.dirname(source));
    if (
      !(await matchesLocation(backup, previousTarget, receipt.sourceIdentity)) ||
      (await inspectTree(previousTarget ?? backup, logicalSource, true, undefined, before.absoluteLinks))
        .digest !== receipt.digest
    )
      throw new Error('WORKSPACE_CHANGED');
    assertCapturedProfileCurrent(ownerRoot);
    if (receipt.target === logicalSource) {
      if (await entry(source)) throw new Error('SOURCE_PATH_CHANGED');
      await fs.rename(staging, source);
    } else {
      await fs.symlink(receipt.target, source, process.platform === 'win32' ? 'junction' : 'dir');
    }
    await syncDirectory(path.dirname(source));
    if (!(await matchesLocation(source, target, receipt.targetIdentity)))
      throw new Error('LINK_VERIFICATION_FAILED');
    await persist('linked');
    receipt.backupRemaining = true;
    await persist('completed');
    progressJob?.update({ phase: 'cleaning', progress: 96 });
    await cleanupBackup(ownerRoot, receipt, true, before.absoluteLinks);
    progressJob?.update({ phase: 'cleaning', progress: 100 });
  } catch (error) {
    const phase = receipt.phase;
    if (phase === 'switching' || phase === 'linked') {
      await restoreOriginal(ownerRoot, receipt);
      delete receipt.backupRemaining;
    }
    if (phase === 'completed') throw error;
    receipt.error = error instanceof Error ? error.message : 'MIGRATION_FAILED';
    trimAbsoluteLinksIfReceiptExceedsLimit(receipt, 'failed');
    await persist('failed');
  }
}

export async function recoverWorkspaceMovesAtStartup(
  ownerRoot: string,
  exclusiveStartup: boolean,
  isBotDeleted?: (botId: string) => Promise<boolean>,
  checkMaintenance?: WorkspaceMaintenanceCheck,
): Promise<void> {
  const directory = path.join(ownerRoot, 'workspace-migrations');
  const names = await withJournal(ownerRoot, false, d => fs.readdir(d.path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (!names.some((name) => name.endsWith('.json'))) return;
  await locked(ownerRoot, async () => {
    const receipts: Array<{ journal: string; receipt: Receipt }> = [];
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue;
      const journal = path.join(directory, name);
      const receipt = await readJournal(ownerRoot, journal);
      if (!receipt || ['failed', 'cancelled'].includes(receipt.phase)) continue;
      receipts.push({ journal, receipt });
    }
    const runnableCount = exclusiveStartup
      ? (
          await Promise.all(
            receipts.map(async ({ receipt }) =>
              receipt.phase !== 'completed' && !(await requesterIsActive(receipt)),
            ),
          )
        ).filter(Boolean).length
      : 0;
    let progressJob: WorkspaceMigrationStartupProgressJob | undefined;
    let executedIndex = 0;
    try {
      for (const { journal, receipt } of receipts) {
        if (exclusiveStartup && receipt.processToken.startsWith(managedTokenPrefix)
          && (receipt.phase !== 'completed' || receipt.backupRemaining)) {
          if (!checkMaintenance) throw new Error('MIGRATION_REQUIRES_MAINTENANCE_PROOF');
          await checkMaintenance(maintenanceIdentity(receipt));
        }
        try {
          if (receipt.phase === 'completed') {
            if (
              exclusiveStartup &&
              receipt.backupRemaining &&
              receipt.error !== 'MOVED_BACKUP_RETAINED_FOR_REVIEW'
            )
              await cleanupBackup(ownerRoot, receipt);
            continue;
          }
          if (await requesterIsActive(receipt)) {
            if (receipt.phase !== 'pending') throw new Error('WORKSPACE_MOVE_IN_PROGRESS');
            continue;
          }
          if (!exclusiveStartup) {
            if (!(await canStartWithPreviousLocation(ownerRoot, receipt)))
              throw new Error('WORKSPACE_MOVE_REQUIRES_EXCLUSIVE_STARTUP');
            startupWarnings.set(journal, {
              id: receipt.id,
              code: 'MIGRATION_WAITING_FOR_EXCLUSIVE_STARTUP',
            });
            continue;
          }
          if (isBotDeleted && await untouchedDeletedWorkspace(ownerRoot, receipt, isBotDeleted)) {
            await save(ownerRoot, { ...receipt, phase: 'cancelled' });
            continue;
          }
          executedIndex += 1;
          if (!progressJob) {
            progressJob = beginWorkspaceMigrationStartupProgress(
              receipt.id,
              Math.max(1, runnableCount),
              Date.now,
              ownerRoot,
            );
          } else {
            progressJob.update({
              phase: 'preparing',
              progress: 5,
              copiedBytes: 0,
              totalBytes: 0,
              currentIndex: executedIndex,
              totalCount: Math.max(executedIndex, runnableCount),
            });
          }
          await execute(ownerRoot, receipt, progressJob);
        } catch (error) {
          if (
            error instanceof Error &&
            [
              'MIGRATION_BUSY',
              'WORKSPACE_MOVE_IN_PROGRESS',
              'WORKSPACE_MOVE_REQUIRES_EXCLUSIVE_STARTUP',
            ].includes(error.message)
          )
            throw error;
          if (
            receipt.phase !== 'completed' &&
            !(await canStartWithPreviousLocation(ownerRoot, receipt))
          )
            throw error;
          startupWarnings.set(journal, { id: receipt.id, code: 'MIGRATION_RECEIPT_UPDATE_FAILED' });
        }
      }
    } finally {
      progressJob?.finish();
    }
  });
}

async function untouchedDeletedWorkspace(
  ownerRoot: string,
  receipt: Receipt,
  isBotDeleted: (botId: string) => Promise<boolean>,
): Promise<boolean> {
  if (receipt.phase !== 'pending' || receipt.previousTarget !== undefined ||
    receipt.targetIdentity !== undefined || receipt.backupRemaining !== undefined ||
    receipt.digest !== undefined || !/^\d+:[1-9]\d*:\d+$/.test(receipt.sourceIdentity)) return false;
  const { source, backup, staging } = locations(ownerRoot, receipt.botId, receipt);
  const bots = path.dirname(path.dirname(source));
  const physicalOwner = await fs.realpath(ownerRoot);
  if (await entry(bots)) {
    if ((await fs.realpath(bots)) !== path.join(physicalOwner, 'bots')) return false;
  }
  if (await entry(path.dirname(source)) || await entry(source) || await entry(backup) ||
    await entry(staging) || await entry(receipt.target)) return false;
  if (!await sameDirectory(path.dirname(receipt.target), receipt.parentIdentity)) return false;
  return await isBotDeleted(receipt.botId) === true;
}

async function canStartWithPreviousLocation(ownerRoot: string, receipt: Receipt): Promise<boolean> {
  await assertBotHome(ownerRoot, receipt.botId);
  if (receipt.previousTarget) {
    return linkedTo(locations(ownerRoot, receipt.botId).source, receipt.previousTarget);
  }
  return usableWorkspace(ownerRoot, receipt);
}

export function captureWorkspaceMoveReadiness(ownerRoot: string, botId: string) {
  const profile = captureWorkspaceProfile(ownerRoot);
  const assertProfileCurrent = () => {
    if (profile && !profile.isCurrent()) throw new Error('Directory changed');
  };
  const assertReady = async () => {
    assertProfileCurrent();
    await assertReceiptReady(ownerRoot, await read(ownerRoot, botId));
    assertProfileCurrent();
  };
  return { assertReady, assertProfileCurrent };
}

export async function assertWorkspaceMoveReady(ownerRoot: string, botId: string): Promise<void> {
  await captureWorkspaceMoveReadiness(ownerRoot, botId).assertReady();
}

async function assertReceiptReady(ownerRoot: string, receipt: Receipt | null): Promise<void> {
  if (!receipt || (!receipt.previousTarget && ['cancelled', 'pending'].includes(receipt.phase))) return;
  if (await usableWorkspace(ownerRoot, receipt)) return;
  throw new Error(
    receipt.phase === 'completed' || receipt.previousTarget
      ? 'MOVED_WORKSPACE_UNAVAILABLE'
      : 'WORKSPACE_MOVE_RECOVERY_REQUIRED',
  );
}

export class WorkspaceResourceError extends Error {}

export async function captureWorkspaceResources(ownerRoot: string, botId: string) {
  const { source, journal } = locations(ownerRoot, botId);
  const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const message = 'Companion workspace is unavailable or changed; reconnect it and retry';
  try {
    const profile = captureWorkspaceProfile(ownerRoot);
    const journalDir = stat(path.dirname(journal));
    if (journalDir && !journalDir.isDirectory()) throw new WorkspaceResourceError(message);
    const receipt = await read(ownerRoot, botId);
    const redirect = activeRedirect(source, receipt);
    const logical = stat(source);
    const link = redirect && logical?.isSymbolicLink() ? readlinkSync(source) : undefined;
    if (receipt && (redirect || !['pending', 'cancelled'].includes(receipt.phase)) && !await usableWorkspace(ownerRoot, receipt)) {
      throw new WorkspaceResourceError(message);
    }
    if (logical && (redirect ? !logical.isSymbolicLink() : !logical.isDirectory())) throw new WorkspaceResourceError(message);
    if (redirect && !logical) throw new WorkspaceResourceError(message);
    const directory = redirect ?? source;
    const expected = receipt?.phase === 'completed' ? receipt.targetIdentity : redirect ? receipt?.sourceIdentity
      : logical ? workspaceEntryIdentity(logical) : undefined;
    const logicalId = logical ? workspaceEntryIdentity(logical) : undefined;
    const assertCurrent = () => {
      try {
        if (profile && !profile.isCurrent()) throw new WorkspaceResourceError(message);
        const current = stat(source);
        const target = redirect ? stat(directory) : current;
        if ((current && (redirect ? !current.isSymbolicLink() : !current.isDirectory())) ||
          (logicalId && (!current || workspaceEntryIdentity(current) !== logicalId)) ||
          (expected && (!target?.isDirectory() || workspaceEntryIdentity(target) !== expected)) ||
          (redirect && (!current || readlinkSync(source) !== link))) {
          throw new WorkspaceResourceError(message);
        }
        for (const relative of ['.agents', '.agents/skills']) {
          const child = stat(path.join(directory, relative));
          if (child && !child.isDirectory()) throw new WorkspaceResourceError(message);
        }
      } catch { throw new WorkspaceResourceError(message); }
    };
    assertCurrent();
    return { directory, assertCurrent };
  } catch { throw new WorkspaceResourceError(message); }
}

function isProvisionedTarget(receipt: Receipt | null, source: string): receipt is Receipt {
  return receipt?.provisioned === true && receipt.phase === 'completed' && receipt.target !== source;
}

async function publishProvisionedWorkspace(
  ownerRoot: string,
  source: string,
  receipt: Receipt,
  assertWritable?: () => void,
): Promise<void> {
  const physicalSource = capturedProfilePath(ownerRoot, source);
  await assertBotHome(ownerRoot, receipt.botId);
  if (!(await sameDirectory(path.dirname(receipt.target), receipt.parentIdentity))
    || !(await sameDirectory(receipt.target, receipt.targetIdentity))) {
    throw new Error('MOVED_WORKSPACE_UNAVAILABLE');
  }
  assertCapturedProfileCurrent(ownerRoot);
  assertWritable?.();
  await fs.symlink(receipt.target, physicalSource, process.platform === 'win32' ? 'junction' : 'dir');
  const published = await fs.lstat(physicalSource, { bigint: true }).catch(() => null);
  const resolved = await syncDirectory(path.dirname(physicalSource))
    .then(() => fs.realpath(physicalSource))
    .catch(() => null);
  if (!published?.isSymbolicLink() || !resolved || path.relative(receipt.target, resolved) !== ''
    || !(await sameDirectory(path.dirname(resolved), receipt.parentIdentity))
    || !(await sameDirectory(resolved, receipt.targetIdentity))) {
    const target = await fs.readlink(physicalSource).catch(() => null);
    if (published?.isSymbolicLink() && target && path.relative(
      path.toNamespacedPath(receipt.target), path.toNamespacedPath(target),
    ) === '') {
      const current = await fs.lstat(physicalSource, { bigint: true }).catch(() => null);
      if (current?.isSymbolicLink() && workspaceEntryIdentity(current) === workspaceEntryIdentity(published)) {
        try {
          await fs.unlink(physicalSource);
          await syncDirectory(path.dirname(physicalSource));
        } catch (cause) {
          throw new Error('MOVED_WORKSPACE_UNAVAILABLE', { cause });
        }
      }
    }
    throw new Error('MOVED_WORKSPACE_UNAVAILABLE');
  }
}

export async function recoverProvisionedWorkspace(
  ownerRoot: string,
  botId: string,
  assertWritable?: () => void,
): Promise<boolean> {
  const { source } = locations(ownerRoot, botId);
  const receipt = await read(ownerRoot, botId);
  if (!isProvisionedTarget(receipt, source)) {
    await assertReceiptReady(ownerRoot, receipt);
    return false;
  }
  return locked(ownerRoot, async () => {
    const current = await read(ownerRoot, botId);
    if (await entry(source) || !isProvisionedTarget(current, source)) {
      await assertReceiptReady(ownerRoot, current);
      return !!(await entry(source));
    }
    await publishProvisionedWorkspace(ownerRoot, source, current, assertWritable);
    return true;
  }, assertWritable);
}

export async function provisionDecoupledWorkspace(
  ownerRoot: string,
  botId: string,
  customRoot: string,
  assertWritable?: () => void,
): Promise<string> {
  const { source } = locations(ownerRoot, botId);
  return locked(ownerRoot, async () => {
    const existing = await read(ownerRoot, botId);
    if (await entry(source)) {
      await assertReceiptReady(ownerRoot, existing);
      return source;
    }
    if (isProvisionedTarget(existing, source)) {
      await publishProvisionedWorkspace(ownerRoot, source, existing, assertWritable);
      return source;
    }
    await assertReceiptReady(ownerRoot, existing);

    const rootInfo = await fs.stat(customRoot, { bigint: true }).catch(() => null);
    if (!rootInfo?.isDirectory()) {
      throw new Error('BUDDY_WORKSPACE_ROOT_UNAVAILABLE');
    }
    const physicalOwner = await fs.realpath(ownerRoot);
    const physicalRoot = await fs.realpath(customRoot);
    if (inside(physicalOwner, physicalRoot) || inside(physicalRoot, physicalOwner)) {
      throw new Error('TARGET_OVERLAPS_CINDY_DATA');
    }

    const baseName = `${botSegment(botId)}-workspace`;
    let physicalTarget = '';
    for (let suffix = 1; suffix <= 99; suffix += 1) {
      const candidate = path.join(physicalRoot, suffix === 1 ? baseName : `${baseName}-${suffix}`);
      if (!(await entry(candidate))) {
        physicalTarget = candidate;
        break;
      }
    }
    if (!physicalTarget) {
      physicalTarget = path.join(physicalRoot, `${baseName}-${randomUUID().slice(0, 8)}`);
    }

    assertWritable?.();
    await fs.mkdir(physicalTarget, { mode: 0o700 });
    const targetIdentity = await directoryIdentity(physicalTarget);
    const id = randomUUID();
    try {
      await syncDirectory(physicalRoot);
      assertWritable?.();
      await fs.mkdir(path.dirname(source), { recursive: true });
      await assertBotHome(ownerRoot, botId);
      const parentIdentity = await directoryIdentity(physicalRoot);
      const identity = await readDesktopProcessIdentity(process.pid);
      const receipt: Receipt = {
        version: 1,
        id,
        botId,
        target: physicalTarget,
        parentIdentity,
        sourceIdentity: targetIdentity,
        targetIdentity,
        processToken,
        ...(identity ? { processIdentity: identity } : {}),
        pid: process.pid,
        phase: 'completed',
        backupRemaining: false,
        provisioned: true,
      };
      await save(ownerRoot, receipt, assertWritable);
      await publishProvisionedWorkspace(ownerRoot, source, receipt, assertWritable);
      return source;
    } catch (error) {
      await (async () => {
        if ((await read(ownerRoot, botId))?.id === id || !(await sameDirectory(physicalTarget, targetIdentity))) return;
        await fs.rmdir(physicalTarget);
      })().catch(() => undefined);
      throw error;
    }
  }, assertWritable);
}
