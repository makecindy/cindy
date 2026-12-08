import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { stageExclusiveFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../desktop/src/shared/projectAutomationPaths.js';
import { getManagedWorktreeBasePath } from '../../../desktop/src/shared/managedWorktreePaths.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { captureDirIdentity, lockDomainKey, verifyDirIdentity } from '../device-link/fsDomainKey.js';

export type RegisteredProjectRoot = Extract<ReturnType<typeof captureDirIdentity>, { kind: 'directory' }>;

export interface ProjectSettlementPorts {
  root: RegisteredProjectRoot;
  accountInfo?: Parameters<typeof lockDomainKey>[1];
  assertWritable(): void;
  assertWritersCompatible(): void;
}

export interface SettlementPlan<T> {
  next: string | null;
  apply(assertCurrent: () => void): Promise<T>;
  definitelyNotCommitted(error: unknown): boolean;
}

const resource = 'project-automations';
const conflict = () => createIpcError('PRECONDITION_FAILED', 'Project configuration changed; reload the project');
const uncertain = () => createIpcError('RESULT_UNKNOWN', 'Project settlement requires reconciliation');
const unavailable = () => createIpcError('UNSUPPORTED_CAPABILITY', 'Project write ownership cannot be verified');
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function safeDirectory(parent: string, name: string, create: boolean): string {
  const dir = path.join(parent, name);
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  }
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || fs.realpathSync.native(dir) !== dir) throw unavailable();
  return dir;
}

function configSnapshot(root: string) {
  try {
    let parent = root;
    for (const segment of PROJECT_AUTOMATION_REL_SEGMENTS.slice(0, -1)) parent = safeDirectory(parent, segment, false);
    const file = path.join(root, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const bytes = readBoundedFileNoFollowSync(file, 4 * 1024 * 1024, { containWithin: root });
    if (!bytes || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw unavailable();
    return { bytes, hash: digest(bytes) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { bytes: null, hash: null };
    throw err;
  }
}

function syncDirectory(dir: string) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publish(root: string, expected: string | null, content: string | null, check: () => void) {
  check();
  let dir = root;
  for (const segment of PROJECT_AUTOMATION_REL_SEGMENTS.slice(0, -1)) dir = safeDirectory(dir, segment, true);
  const file = path.join(root, ...PROJECT_AUTOMATION_REL_SEGMENTS);
  const temporary = content === null ? undefined : stageExclusiveFileSync(file, content, 0o600);
  try {
    check();
    if (configSnapshot(root).hash !== expected) throw conflict();
    if (temporary) fs.renameSync(temporary, file);
    else if (expected !== null) fs.unlinkSync(file);
    syncDirectory(dir);
  } finally {
    if (temporary && fs.realpathSync.native(dir) === dir) fs.rmSync(temporary, { force: true });
  }
}

function assertRoot(ports: ProjectSettlementPorts) {
  if (getManagedWorktreeBasePath(ports.root.physicalPath) || getManagedWorktreeBasePath(ports.root.path)) throw unavailable();
  const current = verifyDirIdentity(ports.root);
  if (current.kind === 'changed') throw conflict();
  if (current.kind !== 'current') throw unavailable();
}

function withProjectLock<T>(ports: ProjectSettlementPorts, run: (journal: string, check: () => void) => Promise<T>) {
  const check = () => {
    ports.assertWritable();
    ports.assertWritersCompatible();
    assertRoot(ports);
  };
  check();
  const domain = lockDomainKey(resource, ports.accountInfo);
  if (domain.kind !== 'key') throw unavailable();
  const account = fs.realpathSync.native(path.resolve(domain.lockPath, '../../..'));
  const locks = safeDirectory(safeDirectory(account, '.cindy', true), '.locks', true);
  const lock = path.join(locks, path.basename(domain.lockPath));
  const { dev, ino, birthtimeNs } = ports.root.identity;
  const journal = path.join(locks, resource + '-' + digest([dev, ino, birthtimeNs].join(':')) + '.pending');
  return withSecurityBoundaryLock(lock, { label: resource, beforeAttempt: check }, async status => {
    if (!status.held) throw createIpcError('PRECONDITION_FAILED', 'Project settlement lock is unavailable');
    const acquired = fs.lstatSync(lock, { bigint: true });
    const checkHeld = () => {
      check();
      const stat = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
      if (!acquired.isFile() || !acquired.ino || stat?.dev !== acquired.dev || stat.ino !== acquired.ino) throw uncertain();
    };
    checkHeld();
    return run(journal, checkHeld);
  });
}

export async function settleProjectConfiguration<T>(
  ports: ProjectSettlementPorts, prepare: (current: Buffer | null) => Promise<SettlementPlan<T>>,
) {
  return withProjectLock(ports, async (journal, check) => {
    if (fs.lstatSync(journal, { bigint: true, throwIfNoEntry: false })) throw uncertain();
    const root = ports.root.physicalPath;
    const original = configSnapshot(root);
    const plan = await prepare(original.bytes);
    check();
    if (configSnapshot(root).hash !== original.hash) throw conflict();
    if (plan.next !== null && Buffer.byteLength(plan.next, 'utf8') > 4 * 1024 * 1024) throw unavailable();
    const next = plan.next === null ? null : digest(plan.next);
    const marker = stageExclusiveFileSync(journal, JSON.stringify({ before: original.hash, after: next }), 0o600);
    try {
      fs.linkSync(marker, journal);
    } finally { fs.unlinkSync(marker); }
    syncDirectory(path.dirname(journal));
    const checkPending = () => {
      try { check(); } catch { throw uncertain(); }
    };
    if (original.hash !== next) publish(root, original.hash, plan.next, checkPending);
    const clearJournal = () => {
      checkPending();
      fs.unlinkSync(journal);
      syncDirectory(path.dirname(journal));
    };
    let result: T;
    try {
      checkPending();
      result = await plan.apply(checkPending);
    } catch (error) {
      if (!plan.definitelyNotCommitted(error)) throw uncertain();
      checkPending();
      if (configSnapshot(root).hash !== next) throw conflict();
      if (original.hash !== next) publish(root, next, original.bytes?.toString('utf8') ?? null, checkPending);
      clearJournal();
      throw error;
    }
    checkPending();
    if (configSnapshot(root).hash !== next) throw conflict();
    clearJournal();
    return result;
  });
}

export async function reconcileProjectSettlement(
  ports: ProjectSettlementPorts,
  proveDatabaseMatches: (bytes: Buffer | null, check: () => void) => Promise<boolean>,
) {
  return withProjectLock(ports, async (journal, check) => {
    if (!fs.lstatSync(journal, { bigint: true, throwIfNoEntry: false })) return;
    const current = configSnapshot(ports.root.physicalPath);
    if (!await proveDatabaseMatches(current.bytes, check)) throw uncertain();
    check();
    if (configSnapshot(ports.root.physicalPath).hash !== current.hash) throw conflict();
    fs.unlinkSync(journal);
    syncDirectory(path.dirname(journal));
  });
}
