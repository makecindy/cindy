import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { restartStableScope } from '../../../desktop/src/main/restartStableIdentityCore.js';
import { stageExclusiveFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync, readBoundedFileNoFollowSyncWithStat } from '../../../desktop/src/main/utils/readBoundedFile.js';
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
  apply(assertCurrent: () => void, transactionId: string): Promise<T>;
  definitelyNotCommitted(error: unknown): boolean;
}

const resource = 'project-automations';
const settlementDeadlineMs = 30_000;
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
    const snapshot = readBoundedFileNoFollowSyncWithStat(file, 4 * 1024 * 1024, { containWithin: root });
    const bytes = snapshot?.bytes;
    if (!bytes || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw unavailable();
    return { bytes, hash: digest(bytes), mode: Number(snapshot.stat.mode & 0o777n) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { bytes: null, hash: null, mode: null };
    throw err;
  }
}

function syncDirectory(dir: string) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publish(root: string, expected: string | null, content: string | null, mode: number | null, check: () => void, published?: () => void) {
  check();
  let dir = root;
  for (const segment of PROJECT_AUTOMATION_REL_SEGMENTS.slice(0, -1)) dir = safeDirectory(dir, segment, true);
  const file = path.join(root, ...PROJECT_AUTOMATION_REL_SEGMENTS);
  const temporary = content === null ? undefined : stageExclusiveFileSync(file, content, mode ?? 0o666);
  try {
    if (temporary && mode !== null) fs.chmodSync(temporary, mode);
    check();
    if (configSnapshot(root).hash !== expected) throw conflict();
    if (temporary) fs.renameSync(temporary, file);
    else if (expected !== null) fs.unlinkSync(file);
    published?.();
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

function withProjectLock<T>(
  ports: ProjectSettlementPorts,
  run: (journals: { stable: string; legacy: string }, check: () => void, checkLock: () => void) => Promise<T>,
) {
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
  const legacyJournal = path.join(locks, resource + '-' + digest([dev, ino, birthtimeNs].join(':')) + '.pending');
  const stableJournal = process.platform === 'win32'
    ? legacyJournal
    : path.join(locks, resource + '-' + restartStableScope(ports.root.physicalPath, ports.root.identity) + '.pending');
  const journals = { stable: stableJournal, legacy: legacyJournal };
  const callerDeadline = Promise.withResolvers<never>();
  const settlement = withSecurityBoundaryLock(lock, { label: resource, beforeAttempt: check }, async status => {
    if (!status.held) throw createIpcError('PRECONDITION_FAILED', 'Project settlement lock is unavailable');
    const acquired = fs.lstatSync(lock, { bigint: true });
    let active = true;
    const deadline = performance.now() + settlementDeadlineMs;
    const checkLock = () => {
      if (!active || performance.now() >= deadline) throw uncertain();
      const stat = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
      if (!acquired.isFile() || !acquired.ino || stat?.dev !== acquired.dev || stat.ino !== acquired.ino) throw uncertain();
    };
    const checkHeld = () => { check(); checkLock(); };
    checkHeld();
    const timer = setTimeout(() => { active = false; callerDeadline.reject(uncertain()); }, settlementDeadlineMs);
    try { return await run(journals, checkHeld, checkLock); }
    finally { active = false; clearTimeout(timer); }
  });
  return Promise.race([settlement, callerDeadline.promise]);
}

export async function settleProjectConfiguration<T>(
  ports: ProjectSettlementPorts, prepare: (current: Buffer | null) => Promise<SettlementPlan<T>>,
) {
  return withProjectLock(ports, async (journals, check, checkLock) => {
    if (
      fs.lstatSync(journals.stable, { bigint: true, throwIfNoEntry: false })
      || (journals.legacy !== journals.stable && fs.lstatSync(journals.legacy, { bigint: true, throwIfNoEntry: false }))
    ) throw uncertain();
    const journal = journals.stable;
    const root = ports.root.physicalPath;
    const original = configSnapshot(root);
    const plan = await prepare(original.bytes);
    check();
    if (configSnapshot(root).hash !== original.hash) throw conflict();
    if (plan.next !== null && Buffer.byteLength(plan.next, 'utf8') > 4 * 1024 * 1024) throw unavailable();
    const next = plan.next === null ? null : digest(plan.next);
    const transactionId = randomUUID();
    const record = { transactionId, before: original.hash, after: next, mode: original.mode,
      original: original.bytes?.toString('base64') ?? null };
    const marker = stageExclusiveFileSync(journal, JSON.stringify(record), 0o600);
    const checkPending = () => {
      try { check(); } catch { throw uncertain(); }
    };
    const clearJournal = () => {
      checkLock();
      fs.unlinkSync(journal);
      syncDirectory(path.dirname(journal));
    };
    let linked = false, published = false;
    try {
      try {
        fs.linkSync(marker, journal);
        linked = true;
      } finally { fs.unlinkSync(marker); }
      syncDirectory(path.dirname(journal));
      if (original.hash !== next) publish(root, original.hash, plan.next, original.mode, checkPending, () => { published = true; });
      checkPending();
    } catch (error) {
      if (published) throw uncertain();
      if (linked) clearJournal();
      throw error;
    }
    let result: T;
    try {
      result = await plan.apply(checkPending, transactionId);
    } catch (error) {
      if (!plan.definitelyNotCommitted(error)) throw uncertain();
      checkPending();
      if (configSnapshot(root).hash !== next) throw conflict();
      if (original.hash !== next) publish(root, next, original.bytes?.toString('utf8') ?? null, original.mode, checkPending);
      clearJournal();
      throw error;
    }
    checkPending();
    try {
      if (configSnapshot(root).hash !== next) throw uncertain();
      clearJournal();
    } catch { throw uncertain(); }
    return result;
  });
}

interface SettlementRecord {
  transactionId?: string;
  before: string | null;
  after: string | null;
  original?: string | null;
  mode?: number | null;
}

function readRecord(journal: string): SettlementRecord {
  try {
    const bytes = readBoundedFileNoFollowSync(journal, 6 * 1024 * 1024, { containWithin: path.dirname(journal) });
    if (!bytes) throw uncertain();
    const row = JSON.parse(bytes.toString('utf8'));
    const isHash = (v: unknown) => v === null || (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v));
    if (!isHash(row.before) || !isHash(row.after)) throw uncertain();
    if ('transactionId' in row || 'original' in row || 'mode' in row) {
      if (typeof row.transactionId !== 'string' || !row.transactionId) throw uncertain();
      if (row.before === null ? row.original !== null || row.mode !== null :
          typeof row.original !== 'string' || digest(Buffer.from(row.original, 'base64')) !== row.before ||
          !Number.isInteger(row.mode) || row.mode < 0 || row.mode > 0o777) throw uncertain();
    }
    return row;
  } catch { throw uncertain(); }
}

export async function reconcileProjectSettlement(
  ports: ProjectSettlementPorts,
  proveTerminalOutcome: (record: Readonly<Pick<SettlementRecord, 'transactionId' | 'before' | 'after'>>,
    current: Buffer | null, check: () => void) => Promise<'committed' | 'not-committed' | 'unknown'>,
) {
  return withProjectLock(ports, async (journals, check) => {
    const hasStable = Boolean(fs.lstatSync(journals.stable, { bigint: true, throwIfNoEntry: false }));
    const hasLegacy = journals.legacy !== journals.stable
      && Boolean(fs.lstatSync(journals.legacy, { bigint: true, throwIfNoEntry: false }));
    if (!hasStable && !hasLegacy) return;
    if (hasStable && hasLegacy) throw uncertain();
    const journal = hasStable ? journals.stable : journals.legacy;
    const record = readRecord(journal);
    const root = ports.root.physicalPath;
    const current = configSnapshot(root);
    const { transactionId, before, after } = record;
    const outcome = await proveTerminalOutcome({ transactionId, before, after }, current.bytes, check);
    if (outcome !== 'committed' && outcome !== 'not-committed') throw uncertain();
    check();
    if (configSnapshot(root).hash !== current.hash) throw conflict();
    const rollback = outcome === 'not-committed' && before !== after && current.hash === after;
    if (rollback) {
      if (before !== null && (typeof record.original !== 'string' || record.mode == null)) throw uncertain();
      const content = record.original == null ? null : Buffer.from(record.original, 'base64').toString('utf8');
      publish(root, after, content, record.mode ?? null, check);
    }
    check();
    fs.unlinkSync(journal);
    syncDirectory(path.dirname(journal));
    if (!rollback && current.hash !== (outcome === 'committed' ? after : before)) return 'external-edit' as const;
    return outcome;
  });
}
