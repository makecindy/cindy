import { AsyncLocalStorage } from 'node:async_hooks';
import { withMaintenanceAnchor, openMaintenanceDirectory, type MaintenanceDirectory } from '../utils/maintenanceDirectory.js';
import { createHash, randomUUID } from 'node:crypto';
import { fstatSync, fsyncSync, linkSync, lstatSync, readlinkSync, unlinkSync, writeFileSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';

import { publishPinnedSibling } from '../utils/pinnedDirectory.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import {
  isLaterProcessThan,
  readDesktopProcessIdentity,
  type DesktopProcessIdentity,
} from '../desktopProcessIdentity.js';
import type { WorkspaceMigrationPhase } from '../../shared/workspaceMigration.js';
import { copyTree, directoryIdentity, entry, inside, inspectTree, samePersistedWorkspaceIdentity, workspaceEntryIdentity } from './tree.js';
import { workspaceOwnerRoot } from './ownerRoot.js';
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
const MAX_JOURNAL_BYTES = 16 * 1024;
const MAX_SCHEDULE_JOURNAL_BYTES = 14 * 1024;
type MaintenanceReceiptIdentity = Pick<Receipt, 'id' | 'botId' | 'pid' | 'processIdentity' | 'processToken'>;
export type WorkspaceMaintenanceCheck = (receipt: Readonly<MaintenanceReceiptIdentity>) => Promise<void>;
export type WorkspaceMaintenanceStartupCheck = (
  receipt: Readonly<MaintenanceReceiptIdentity>,
  options?: { readonly priorHold?: true },
) => Promise<void | 'hold'>;

function maintenanceIdentity(r: Receipt): MaintenanceReceiptIdentity {
  return { id: r.id, botId: r.botId, pid: r.pid, processIdentity: r.processIdentity && { ...r.processIdentity }, processToken: r.processToken };
}

function mergeExitHolds(
  existing: readonly MaintenanceReceiptIdentity[] | undefined,
  added?: MaintenanceReceiptIdentity,
): MaintenanceReceiptIdentity[] | undefined {
  const seen = new Set<string>();
  const merged: MaintenanceReceiptIdentity[] = [];
  for (const item of [...(existing ?? []), ...(added ? [added] : [])]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push({
      id: item.id,
      botId: item.botId,
      pid: item.pid,
      ...(item.processIdentity ? { processIdentity: { ...item.processIdentity } } : {}),
      processToken: item.processToken,
    });
  }
  return merged.length > 0 ? merged : undefined;
}

function isPriorManagedProcessReceipt(receipt: Receipt): boolean {
  return (
    receipt.processToken.startsWith(managedTokenPrefix) &&
    receipt.processToken !== managedTokenPrefix + processToken
  );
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
  error?: string;
  backupRemaining?: boolean;
  provisioned?: true;
  exitHold?: MaintenanceReceiptIdentity[];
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

function workspacePath(ownerRoot: string, botId: string) {
  return path.join(ownerRoot, 'bots', botSegment(botId), 'workspace');
}

function locations(ownerRoot: string, botId: string, receipt?: Receipt) {
  ownerRoot = workspaceOwnerRoot(ownerRoot);
  const source = workspacePath(ownerRoot, botId);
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

export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const journalContext = new AsyncLocalStorage<{ ownerRoot: string; directory: MaintenanceDirectory }>();

async function withJournal<T>(ownerRoot: string, create: boolean, run: (directory: MaintenanceDirectory) => Promise<T>) {
  ownerRoot = workspaceOwnerRoot(ownerRoot);
  const active = journalContext.getStore();
  if (active?.ownerRoot === ownerRoot) return run(active.directory);
  const directory = openMaintenanceDirectory(path.join(ownerRoot, 'workspace-migrations'), {
    createTail: create ? Number.POSITIVE_INFINITY : undefined,
  });
  try {
    return await withMaintenanceAnchor(directory.path, path.join(ownerRoot, 'workspace-migrations'),
      () => journalContext.run({ ownerRoot, directory }, () => run(directory)));
  } finally { directory.close(); }
}

async function save(
  ownerRoot: string,
  receipt: Receipt,
  assertCurrent?: () => void,
): Promise<void> {
  const { journal } = locations(ownerRoot, receipt.botId);
  const payload = `${JSON.stringify(receipt)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_JOURNAL_BYTES)
    throw new Error('MIGRATION_JOURNAL_TOO_LARGE');
  assertCurrent?.();
  return withJournal(ownerRoot, true, async directory => {
    const destination = path.join(directory.path, path.basename(journal));
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      assertCurrent?.();
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(payload);
        await handle.sync();
      } finally {
        await handle.close();
      }
      assertCurrent?.();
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
  return withJournal(ownerRoot, true, directory => withCrossProcessLock(
    path.join(directory.path, '.mutation.lock'),
    { label: 'workspace-migration', beforeAttempt },
    async (status) => {
      if (!status.held) throw new Error('MIGRATION_BUSY');
      return run();
    },
  ));
}

async function read(ownerRoot: string, botId: string): Promise<Receipt | null> {
  const { journal } = locations(ownerRoot, botId);
  return readJournal(ownerRoot, journal, botId);
}

function isValidProcessIdentity(identity: DesktopProcessIdentity | undefined): boolean {
  return (
    identity === undefined ||
    (Boolean(identity) &&
      Number.isFinite(identity.startedAtMs) &&
      identity.startedAtMs > 0 &&
      typeof identity.executablePath === 'string' &&
      path.isAbsolute(identity.executablePath))
  );
}

function isValidExitHoldList(
  list: Receipt['exitHold'],
  botId: string,
): boolean {
  if (list === undefined) return true;
  if (!Array.isArray(list)) return false;
  return list.every(
    (item) =>
      Boolean(item) &&
      typeof item === 'object' &&
      /^[a-f0-9-]{36}$/.test(item.id) &&
      item.botId === botId &&
      Number.isSafeInteger(item.pid) &&
      item.pid > 0 &&
      typeof item.processToken === 'string' &&
      item.processToken.startsWith(managedTokenPrefix) &&
      isValidProcessIdentity(item.processIdentity),
  );
}

function parseReceiptBytes(
  bytes: Buffer,
  ownerRoot: string,
  expected:
    | { readonly journal: string; readonly botId?: string }
    | { readonly historyBotDigest: string; readonly fileName: string },
): Receipt {
  const value = JSON.parse(bytes.toString('utf8')) as Receipt;
  const locationMatches =
    'journal' in expected
      ? (expected.botId === undefined || value.botId === expected.botId) &&
        locations(ownerRoot, value.botId).journal === expected.journal
      : createHash('sha256').update(value.botId).digest('hex') === expected.historyBotDigest &&
        `${value.id}.json` === expected.fileName;
  if (
    value.version !== 1 ||
    !/^[a-f0-9-]{36}$/.test(value.id) ||
    typeof value.botId !== 'string' ||
    typeof value.target !== 'string' ||
    !path.isAbsolute(value.target) ||
    typeof value.sourceIdentity !== 'string' ||
    (value.previousTarget !== undefined &&
      (typeof value.previousTarget !== 'string' || !path.isAbsolute(value.previousTarget))) ||
    typeof value.parentIdentity !== 'string' ||
    typeof value.processToken !== 'string' ||
    !isValidProcessIdentity(value.processIdentity) ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    !phases.includes(value.phase) ||
    !isValidExitHoldList(value.exitHold, value.botId) ||
    !locationMatches
  )
    throw new Error('MIGRATION_RECEIPT_INVALID');
  return value;
}

async function readJournal(
  ownerRoot: string,
  journal: string,
  botId?: string,
): Promise<Receipt | null> {
  const bytes = await withJournal(ownerRoot, false, async directory => {
    const name = path.join(directory.path, path.basename(journal));
    if (!(await entry(name))) return undefined;
    return readBoundedFileNoFollow(name, MAX_JOURNAL_BYTES);
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (bytes === undefined) return null;
  if (!bytes) throw new Error('MIGRATION_RECEIPT_UNREADABLE');
  return parseReceiptBytes(bytes, ownerRoot, { journal, botId });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function requesterIsActive(receipt: MaintenanceReceiptIdentity): Promise<boolean> {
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
      path.dirname(journal),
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
  const inheritedExitHold = existing?.exitHold?.length ? mergeExitHolds(existing.exitHold) : undefined;
  const persistRequest = async () => {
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
      ...(inheritedExitHold ? { exitHold: inheritedExitHold } : {}),
    };
    if (Buffer.byteLength(`${JSON.stringify(receipt)}\n`, 'utf8') > MAX_SCHEDULE_JOURNAL_BYTES)
      throw new Error('MIGRATION_JOURNAL_TOO_LARGE');
    if (bindMaintenance) {
      if (!identity) throw new Error('MIGRATION_REGISTRAR_UNKNOWN');
      await bindMaintenance(maintenanceIdentity(receipt));
    }
    await save(ownerRoot, receipt, assertCurrent);
  };
  if (existing) {
    await withJournal(ownerRoot, true, async directory => {
      assertCurrent();
      const pinned = openMaintenanceDirectory(path.sep + path.join('history', createHash('sha256').update(botId).digest('hex')), { createTail: 2, parent: directory });
      const history = pinned.path;
      try {
        const historyFile = path.join(history, `${existing.id}.json`);
        const contents = JSON.stringify(existing);
        const temporary = path.join(history, `.${existing.id}.${randomUUID()}.tmp`);
        assertCurrent();
        const handle = await fs.open(temporary, 'wx', 0o600);
        let createdIdentity: string | undefined;
        let fileNumber: bigint;
        const owns = (name: string) => {
          const stat = lstatSync(name, { bigint: true, throwIfNoEntry: false });
          return stat?.isFile() && workspaceEntryIdentity(stat) === createdIdentity;
        };
        let published = false;
        try {
          try {
            const opened = fstatSync(handle.fd, { bigint: true });
            const { ino } = opened;
            if (!ino || !opened.isFile() || opened.nlink !== 1n) throw new Error('MIGRATION_HISTORY_CHANGED');
            fileNumber = ino;
            createdIdentity = workspaceEntryIdentity(opened);
            assertCurrent();
            writeFileSync(handle.fd, contents);
            fsyncSync(handle.fd);
          } finally { await handle.close(); }
          assertCurrent();
          if (!owns(temporary)) throw new Error('MIGRATION_HISTORY_CHANGED');
          try {
            if (process.platform === 'win32') await publishPinnedSibling(temporary, historyFile, fileNumber);
            else linkSync(temporary, historyFile);
            published = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            const archivedBytes = await readBoundedFileNoFollow(historyFile, MAX_JOURNAL_BYTES);
            if (!archivedBytes) throw error;
            if (archivedBytes.toString('utf8') !== contents) {
              const archived = parseReceiptBytes(archivedBytes, ownerRoot, {
                historyBotDigest: createHash('sha256').update(botId).digest('hex'),
                fileName: `${existing.id}.json`,
              });
              const { exitHold: archivedHolds, ...archivedCore } = archived;
              const { exitHold: existingHolds, ...existingCore } = existing;
              const archivedHoldById = new Map((archivedHolds ?? []).map((item) => [item.id, JSON.stringify(item)]));
              const holdsSubset = (existingHolds ?? []).every(
                (item) => archivedHoldById.get(item.id) === JSON.stringify(item),
              );
              if (JSON.stringify(archivedCore) !== JSON.stringify(existingCore) || !holdsSubset) {
                throw error;
              }
            }
          }
          if (owns(temporary)) unlinkSync(temporary);
          await syncDirectory(history);
          assertCurrent();
          await persistRequest();
        } catch (error) {
          if (published && (await read(ownerRoot, botId))?.id === existing.id && owns(historyFile)) unlinkSync(historyFile);
          throw error;
        } finally {
          if (owns(temporary)) unlinkSync(temporary);
        }
      } finally { pinned.close(); }
    });
  } else {
    await persistRequest();
  }
  return workspaceMoveStatus(ownerRoot, botId);
}

export async function assertWorkspaceMovesIdle(ownerRoot: string): Promise<void> {
  ownerRoot = workspaceOwnerRoot(ownerRoot);
  const directory = path.join(ownerRoot, 'workspace-migrations');
  const names = await withJournal(ownerRoot, false, d => fs.readdir(d.path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const receipt = await readJournal(ownerRoot, path.join(directory, name));
    if (!receipt || (receipt.phase !== 'cancelled' && receipt.phase !== 'failed' &&
      (receipt.phase !== 'completed' || receipt.backupRemaining))) throw new Error('MIGRATION_BUSY');
  }
}

export async function withIdleWorkspaceMoves<T>(ownerRoot: string, run: () => Promise<T>): Promise<T> {
  return locked(ownerRoot, async () => {
    await assertWorkspaceMovesIdle(ownerRoot);
    return run();
  });
}

export function isWorkspaceRegistrarActive(receipt: Readonly<MaintenanceReceiptIdentity>): Promise<boolean> {
  return requesterIsActive(receipt);
}

export async function withWorkspaceMaintenanceLaunch<T>(
  ownerRoot: string,
  launch: (receipts: ReadonlyArray<MaintenanceReceiptIdentity>, settled: ReadonlySet<string>) => Promise<T>,
): Promise<T> {
  return locked(ownerRoot, async () => {
    const directory = path.join(workspaceOwnerRoot(ownerRoot), 'workspace-migrations');
    const receipts: MaintenanceReceiptIdentity[] = [];
    const liveIds = new Set<string>();
    const referencedHoldIds = new Set<string>();
    const settled = new Set<string>();
    for (const name of await withJournal(ownerRoot, false, d => fs.readdir(d.path))) {
      if (!name.endsWith('.json')) continue;
      const receipt = await readJournal(ownerRoot, path.join(directory, name));
      if (!receipt) continue;
      for (const held of receipt.exitHold ?? []) referencedHoldIds.add(held.id);
      if (!receipt.processToken.startsWith(managedTokenPrefix)) continue;
      if (receipt.phase !== 'cancelled' && receipt.phase !== 'failed' && (receipt.phase !== 'completed' || receipt.backupRemaining)) {
        receipts.push(maintenanceIdentity(receipt));
        liveIds.add(receipt.id);
      } else {
        settled.add(receipt.id);
      }
    }
    await withJournal(ownerRoot, false, async journalDir => {
      let historyRoot: ReturnType<typeof openMaintenanceDirectory>;
      try {
        historyRoot = openMaintenanceDirectory(path.sep + 'history', { parent: journalDir });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      try {
        for (const botDigest of await fs.readdir(historyRoot.path)) {
          if (!/^[a-f0-9]{64}$/.test(botDigest)) continue;
          let botDir: ReturnType<typeof openMaintenanceDirectory>;
          try {
            botDir = openMaintenanceDirectory(path.sep + botDigest, { parent: historyRoot });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
          try {
            for (const fileName of await fs.readdir(botDir.path)) {
              if (!/^[a-f0-9-]{36}\.json$/.test(fileName)) continue;
              let archived: Receipt;
              try {
                const bytes = await readBoundedFileNoFollow(path.join(botDir.path, fileName), MAX_JOURNAL_BYTES);
                if (!bytes) continue;
                archived = parseReceiptBytes(bytes, ownerRoot, { historyBotDigest: botDigest, fileName });
              } catch {
                continue;
              }
              if (!archived.processToken.startsWith(managedTokenPrefix)) continue;
              if (
                !liveIds.has(archived.id) &&
                (archived.phase === 'cancelled' || archived.phase === 'failed'
                  || (archived.phase === 'completed' && !archived.backupRemaining))
              ) {
                settled.add(archived.id);
              }
            }
          } finally {
            botDir.close();
          }
        }
      } finally {
        historyRoot.close();
      }
    });
    for (const id of referencedHoldIds) settled.delete(id);
    return launch(receipts, settled);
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
    if (receipt) {
      const nextExitHold =
        !['cancelled', 'failed', 'completed'].includes(receipt.phase) && isPriorManagedProcessReceipt(receipt)
          ? mergeExitHolds(receipt.exitHold, maintenanceIdentity(receipt))
          : receipt.exitHold;
      await save(
        ownerRoot,
        {
          ...receipt,
          phase: 'cancelled',
          ...(nextExitHold ? { exitHold: nextExitHold } : {}),
        },
        assertCurrent,
      );
    }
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
      if (receipt?.phase === 'pending') {
        const nextExitHold = isPriorManagedProcessReceipt(receipt)
          ? mergeExitHolds(receipt.exitHold, maintenanceIdentity(receipt))
          : receipt.exitHold;
        await save(
          ownerRoot,
          {
            ...receipt,
            phase: 'cancelled',
            ...(nextExitHold ? { exitHold: nextExitHold } : {}),
          },
          assertCurrent,
        );
      }
    });
  }, assertCurrent);
}

async function sameDirectory(dir: string, identity: string | undefined): Promise<boolean> {
  return (
    !!identity &&
    (await directoryIdentity(dir).then(
      (value) => samePersistedWorkspaceIdentity(value, identity),
      () => false,
    ))
  );
}

async function sameLiveDirectory(dir: string, identity: string | undefined): Promise<boolean> {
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
  const { source, backup, staging } = locations(ownerRoot, receipt.botId, receipt);
  const oldLink = receipt.previousTarget;
  const hasPreviousEntry = (where: string) =>
    oldLink ? linkedTo(where, oldLink) : sameDirectory(where, receipt.sourceIdentity);
  if (await hasPreviousEntry(source)) return;
  if (!(await hasPreviousEntry(backup)))
    throw new Error('ORIGINAL_WORKSPACE_UNAVAILABLE');
  if (await entry(source)) {
    if (receipt.target === source) {
      if (!(await sameDirectory(source, receipt.targetIdentity)) || (await entry(staging)))
        throw new Error('SOURCE_PATH_CHANGED');
      await fs.rename(source, staging);
    } else {
      if (!(await linkedTo(source, receipt.target))) throw new Error('SOURCE_PATH_CHANGED');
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
): Promise<void> {
  const { source, backup } = locations(ownerRoot, receipt.botId, receipt);
  const oldDirectory = receipt.previousTarget ?? backup;
  try {
    if (await entry(backup)) {
      await assertBotHome(ownerRoot, receipt.botId);
      if (receipt.previousTarget) {
        await validateTarget(ownerRoot, source, receipt.previousTarget, receipt.target);
      }
      if (!(await matchesLocation(source, receipt.target, receipt.targetIdentity)))
        throw new Error('TARGET_UNAVAILABLE');
      const liveOldDirectoryIdentity = await directoryIdentity(oldDirectory).catch(() => null);
      const backupMatchesIdentity =
        !!liveOldDirectoryIdentity &&
        samePersistedWorkspaceIdentity(liveOldDirectoryIdentity, receipt.sourceIdentity) &&
        (!receipt.previousTarget || await linkedTo(backup, receipt.previousTarget));
      const digestsMatch =
        backupMatchesIdentity &&
        ((!receipt.previousTarget && verifiedInCurrentRun) ||
          ((await inspectTree(oldDirectory, source)).digest === receipt.digest &&
            (await inspectTree(receipt.target, source)).digest === receipt.digest));
      if (!digestsMatch) {
        receipt.backupRemaining = true;
        receipt.error = 'MOVED_BACKUP_RETAINED_FOR_REVIEW';
        await save(ownerRoot, receipt);
        return;
      }
      if (
        !(await sameLiveDirectory(oldDirectory, liveOldDirectoryIdentity)) ||
        (receipt.previousTarget && !(await linkedTo(backup, receipt.previousTarget)))
      )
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
  const { source, backup, staging } = locations(ownerRoot, receipt.botId, receipt);
  const physicalSource = receipt.previousTarget ?? source;
  const persist = async (phase: Phase) => {
    await save(ownerRoot, { ...receipt, phase });
    receipt.phase = phase;
  };
  await assertBotHome(ownerRoot, receipt.botId);
  try {
    if (receipt.phase === 'switching' || receipt.phase === 'linked') {
      if (await matchesLocation(source, receipt.target, receipt.targetIdentity)) {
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
    const liveSourceIdentity = await directoryIdentity(physicalSource).catch(() => null);
    if (
      !liveSourceIdentity ||
      !samePersistedWorkspaceIdentity(liveSourceIdentity, receipt.sourceIdentity) ||
      (receipt.previousTarget && !(await linkedTo(source, receipt.previousTarget)))
    )
      throw new Error('SOURCE_PATH_CHANGED');
    const liveParentIdentity = await directoryIdentity(path.dirname(receipt.target));
    if (
      (await validateTarget(ownerRoot, source, receipt.target, receipt.previousTarget)) !==
        receipt.target ||
      !samePersistedWorkspaceIdentity(liveParentIdentity, receipt.parentIdentity)
    )
      throw new Error('TARGET_PARENT_CHANGED');
    const targetExists = !!(await entry(staging));
    let liveStagingIdentity: string | undefined;
    if (targetExists) {
      liveStagingIdentity = await directoryIdentity(staging).catch(() => undefined);
      if (
        !['copying', 'prepared'].includes(receipt.phase) ||
        !liveStagingIdentity ||
        !samePersistedWorkspaceIdentity(liveStagingIdentity, receipt.targetIdentity)
      )
        throw new Error('TARGET_EXISTS');
    }
    if (await entry(backup)) throw new Error('BACKUP_EXISTS');
    if (!targetExists) {
      await fs.mkdir(staging, { mode: 0o700 });
      await syncDirectory(path.dirname(staging));
      liveStagingIdentity = await directoryIdentity(staging);
      receipt.targetIdentity = liveStagingIdentity;
    }
    await persist('copying');
    const before = await inspectTree(physicalSource, source);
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
      source,
      receipt.target,
    );
    progressJob?.update({
      phase: 'verifying',
      progress: 76,
      copiedBytes: totalBytes,
      totalBytes,
    });
    const copied = await inspectTree(staging, source);
    if (before.digest !== copied.digest) throw new Error('WORKSPACE_CHANGED');
    receipt.digest = copied.digest;
    await persist('prepared');
    if (receipt.target !== source) {
      const probe = path.join(path.dirname(source), `.workspace-link-probe-${receipt.id}`);
      await fs.symlink(receipt.target, probe, process.platform === 'win32' ? 'junction' : 'dir');
      await fs.unlink(probe);
    }
    if (
      !(await sameLiveDirectory(staging, liveStagingIdentity)) ||
      !(await sameLiveDirectory(physicalSource, liveSourceIdentity)) ||
      (receipt.previousTarget && !(await linkedTo(source, receipt.previousTarget))) ||
      !(await sameLiveDirectory(path.dirname(receipt.target), liveParentIdentity))
    )
      throw new Error('TARGET_CHANGED');
    progressJob?.update({ phase: 'switching', progress: 86 });
    await persist('switching');
    await fs.rename(source, backup);
    await syncDirectory(path.dirname(source));
    if (
      !(await sameLiveDirectory(receipt.previousTarget ?? backup, liveSourceIdentity)) ||
      (receipt.previousTarget && !(await linkedTo(backup, receipt.previousTarget))) ||
      (await inspectTree(receipt.previousTarget ?? backup, source)).digest !== receipt.digest
    )
      throw new Error('WORKSPACE_CHANGED');
    if (receipt.target === source) {
      if (await entry(source)) throw new Error('SOURCE_PATH_CHANGED');
      await fs.rename(staging, source);
    } else {
      await fs.symlink(receipt.target, source, process.platform === 'win32' ? 'junction' : 'dir');
    }
    await syncDirectory(path.dirname(source));
    if (
      !(await sameLiveDirectory(receipt.target, liveStagingIdentity)) ||
      (receipt.target !== source && !(await linkedTo(source, receipt.target)))
    )
      throw new Error('LINK_VERIFICATION_FAILED');
    await persist('linked');
    receipt.backupRemaining = true;
    await persist('completed');
    progressJob?.update({ phase: 'cleaning', progress: 96 });
    await cleanupBackup(ownerRoot, receipt, true);
    progressJob?.update({ phase: 'cleaning', progress: 100 });
  } catch (error) {
    const phase = receipt.phase;
    if (phase === 'switching' || phase === 'linked') {
      await restoreOriginal(ownerRoot, receipt);
      delete receipt.backupRemaining;
    }
    if (phase === 'completed') throw error;
    receipt.error = error instanceof Error ? error.message : 'MIGRATION_FAILED';
    await persist('failed');
  }
}

export async function recoverWorkspaceMovesAtStartup(
  ownerRoot: string,
  exclusiveStartup: boolean,
  isBotDeleted?: (botId: string) => Promise<boolean>,
  checkMaintenance?: WorkspaceMaintenanceStartupCheck,
): Promise<void> {
  ownerRoot = workspaceOwnerRoot(ownerRoot);
  const directory = path.join(ownerRoot, 'workspace-migrations');
  const names = await withJournal(ownerRoot, false, d => fs.readdir(d.path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (!names.some((name) => name.endsWith('.json'))) return;
  await locked(ownerRoot, async () => {
    const receipts: Array<{ journal: string; receipt: Receipt }> = [];
    const terminalWithHolds: Receipt[] = [];
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue;
      const journal = path.join(directory, name);
      const receipt = await readJournal(ownerRoot, journal);
      if (!receipt) continue;
      if (['failed', 'cancelled'].includes(receipt.phase) || (receipt.phase === 'completed' && !receipt.backupRemaining)) {
        if (receipt.exitHold?.length) terminalWithHolds.push(receipt);
        continue;
      }
      receipts.push({ journal, receipt });
    }
    if (exclusiveStartup && terminalWithHolds.length > 0) {
      for (const receipt of terminalWithHolds) {
        const remainingHolds: MaintenanceReceiptIdentity[] = [];
        for (const held of receipt.exitHold ?? []) {
          if (held.processToken === managedTokenPrefix + processToken) continue;
          const holdProof = checkMaintenance
            ? await checkMaintenance(held, { priorHold: true })
            : 'hold';
          if (holdProof === 'hold') remainingHolds.push(held);
        }
        if (remainingHolds.length < (receipt.exitHold?.length ?? 0)) {
          const { exitHold: _cleared, ...rest } = receipt;
          await save(
            ownerRoot,
            remainingHolds.length > 0 ? { ...rest, exitHold: remainingHolds } : rest,
          );
        }
      }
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
        if (exclusiveStartup && receipt.exitHold?.length
          && (receipt.phase !== 'completed' || receipt.backupRemaining)) {
          const remainingHolds: MaintenanceReceiptIdentity[] = [];
          for (const held of receipt.exitHold) {
            if (held.processToken === managedTokenPrefix + processToken) continue;
            const holdProof = checkMaintenance
              ? await checkMaintenance(held, { priorHold: true })
              : 'hold';
            if (holdProof !== undefined) {
              if (await requesterIsActive(held)) throw new Error('MIGRATION_REQUIRES_MAINTENANCE_PROOF');
              if (holdProof === 'hold') remainingHolds.push(held);
            }
          }
          if (remainingHolds.length > 0) {
            if (remainingHolds.length < receipt.exitHold.length) {
              await save(ownerRoot, { ...receipt, exitHold: remainingHolds });
            }
            if (receipt.phase !== 'completed') {
              if (!(await canStartWithPreviousLocation(ownerRoot, receipt)))
                throw new Error('MIGRATION_REQUIRES_MAINTENANCE_PROOF');
              startupWarnings.set(journal, { id: receipt.id, code: 'MIGRATION_WAITING_FOR_EXCLUSIVE_STARTUP' });
            }
            continue;
          }
        }
        if (exclusiveStartup && receipt.processToken.startsWith(managedTokenPrefix)
          && (receipt.phase !== 'completed' || receipt.backupRemaining)) {
          const proof = checkMaintenance ? await checkMaintenance(maintenanceIdentity(receipt)) : 'hold';
          if (proof !== undefined && receipt.processToken !== managedTokenPrefix + processToken) {
            if (await requesterIsActive(receipt)) throw new Error('MIGRATION_REQUIRES_MAINTENANCE_PROOF');
            if (proof === 'hold') {
              if (receipt.phase === 'completed') continue;
              if (!(await canStartWithPreviousLocation(ownerRoot, receipt)))
                throw new Error('MIGRATION_REQUIRES_MAINTENANCE_PROOF');
              startupWarnings.set(journal, { id: receipt.id, code: 'MIGRATION_WAITING_FOR_EXCLUSIVE_STARTUP' });
              continue;
            }
          }
        }
        const activeReceipt = receipt.exitHold
          ? (({ exitHold: _cleared, ...rest }) => rest)(receipt)
          : receipt;
        try {
          if (activeReceipt.phase === 'completed') {
            if (
              exclusiveStartup &&
              activeReceipt.backupRemaining &&
              activeReceipt.error !== 'MOVED_BACKUP_RETAINED_FOR_REVIEW'
            )
              await cleanupBackup(ownerRoot, activeReceipt);
            continue;
          }
          if (await requesterIsActive(activeReceipt)) {
            if (activeReceipt.phase !== 'pending') throw new Error('WORKSPACE_MOVE_IN_PROGRESS');
            continue;
          }
          if (!exclusiveStartup) {
            if (!(await canStartWithPreviousLocation(ownerRoot, activeReceipt)))
              throw new Error('WORKSPACE_MOVE_REQUIRES_EXCLUSIVE_STARTUP');
            startupWarnings.set(journal, {
              id: activeReceipt.id,
              code: 'MIGRATION_WAITING_FOR_EXCLUSIVE_STARTUP',
            });
            continue;
          }
          if (isBotDeleted && await untouchedDeletedWorkspace(ownerRoot, activeReceipt, isBotDeleted)) {
            await save(ownerRoot, { ...activeReceipt, phase: 'cancelled' });
            continue;
          }
          executedIndex += 1;
          if (!progressJob) {
            progressJob = beginWorkspaceMigrationStartupProgress(
              activeReceipt.id,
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
          await execute(ownerRoot, activeReceipt, progressJob);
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
            activeReceipt.phase !== 'completed' &&
            !(await canStartWithPreviousLocation(ownerRoot, activeReceipt))
          )
            throw error;
          startupWarnings.set(journal, { id: activeReceipt.id, code: 'MIGRATION_RECEIPT_UPDATE_FAILED' });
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

export async function assertWorkspaceMoveReady(ownerRoot: string, botId: string): Promise<void> {
  await assertReceiptReady(ownerRoot, await read(ownerRoot, botId));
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
  const { directory, completedRedirect, assertCurrent } = await captureWorkspaceWithIdentity(ownerRoot, botId);
  return { directory, completedRedirect, assertCurrent };
}

export async function captureWorkspaceWithIdentity(ownerRoot: string, botId: string) {
  const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const message = 'Companion workspace is unavailable or changed; reconnect it and retry';
  try {
    const capturedOwner = workspaceOwnerRoot(ownerRoot);
    const { source, journal } = locations(capturedOwner, botId);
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
    const initialTarget = redirect ? stat(directory) : logical;
    if (expected && (!initialTarget?.isDirectory() || !samePersistedWorkspaceIdentity(workspaceEntryIdentity(initialTarget), expected))) {
      throw new WorkspaceResourceError(message);
    }
    const liveTargetId = expected && initialTarget?.isDirectory() ? workspaceEntryIdentity(initialTarget) : undefined;
    const assertCurrent = () => {
      try {
        if (workspaceOwnerRoot(ownerRoot) !== capturedOwner) throw new WorkspaceResourceError(message);
        const current = stat(source);
        const target = redirect ? stat(directory) : current;
        if ((current && (redirect ? !current.isSymbolicLink() : !current.isDirectory())) ||
          (logicalId && (!current || workspaceEntryIdentity(current) !== logicalId)) ||
          (liveTargetId && (!target?.isDirectory() || workspaceEntryIdentity(target) !== liveTargetId)) ||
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
    return {
      directory: redirect ?? workspacePath(ownerRoot, botId),
      completedRedirect: receipt?.phase === 'completed' && !!redirect,
      assertCurrent,
      assertPinnedRoot(stat: import('node:fs').BigIntStats) {
        if (!expected || !stat.isDirectory() || workspaceEntryIdentity(stat) !== expected) {
          throw new WorkspaceResourceError(message);
        }
      },
    };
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
  await assertBotHome(ownerRoot, receipt.botId);
  const liveParentIdentity = await directoryIdentity(path.dirname(receipt.target)).catch(() => null);
  const liveTargetIdentity = await directoryIdentity(receipt.target).catch(() => null);
  if (!liveParentIdentity || !liveTargetIdentity
    || !samePersistedWorkspaceIdentity(liveParentIdentity, receipt.parentIdentity)
    || !samePersistedWorkspaceIdentity(liveTargetIdentity, receipt.targetIdentity)) {
    throw new Error('MOVED_WORKSPACE_UNAVAILABLE');
  }
  assertWritable?.();
  await fs.symlink(receipt.target, source, process.platform === 'win32' ? 'junction' : 'dir');
  const published = await fs.lstat(source, { bigint: true }).catch(() => null);
  const resolved = await syncDirectory(path.dirname(source))
    .then(() => fs.realpath(source))
    .catch(() => null);
  if (!published?.isSymbolicLink() || !resolved || path.relative(receipt.target, resolved) !== ''
    || !(await sameLiveDirectory(path.dirname(resolved), liveParentIdentity))
    || !(await sameLiveDirectory(resolved, liveTargetIdentity))) {
    const target = await fs.readlink(source).catch(() => null);
    if (published?.isSymbolicLink() && target && path.relative(
      path.toNamespacedPath(receipt.target), path.toNamespacedPath(target),
    ) === '') {
      const current = await fs.lstat(source, { bigint: true }).catch(() => null);
      if (current?.isSymbolicLink() && workspaceEntryIdentity(current) === workspaceEntryIdentity(published)) {
        try {
          await fs.unlink(source);
          await syncDirectory(path.dirname(source));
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
  const logicalSource = workspacePath(ownerRoot, botId);
  return locked(ownerRoot, async () => {
    const existing = await read(ownerRoot, botId);
    if (await entry(source)) {
      await assertReceiptReady(ownerRoot, existing);
      return logicalSource;
    }
    if (isProvisionedTarget(existing, source)) {
      await publishProvisionedWorkspace(ownerRoot, source, existing, assertWritable);
      return logicalSource;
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
      return logicalSource;
    } catch (error) {
      await (async () => {
        if ((await read(ownerRoot, botId))?.id === id || !(await sameLiveDirectory(physicalTarget, targetIdentity))) return;
        await fs.rmdir(physicalTarget);
      })().catch(() => undefined);
      throw error;
    }
  }, assertWritable);
}
