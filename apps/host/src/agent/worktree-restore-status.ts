import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readGitHead, resolveGitCommonDir } from '../../../desktop/src/main/git-context/headReader.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { getRestorableAutoStashSha, getRestorableSnapshotSha } from '../../../desktop/src/main/worktree/dirty.js';
import type { gitExec } from '../../../desktop/src/main/worktree/gitExec.js';
import { assertReadOnlyGitReady, readOnlyGitExec, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { hasRecordedRecovery } from '../../../desktop/src/main/worktree/recycleRecordCore.js';
import { InvalidRecycleRecordError, readRecycleRecordFrom, type WorktreeRecycleRecord } from '../../../desktop/src/main/worktree/recycleJournal.js';
import { physicalWorktreeKey, worktreeResourceId } from '../../../desktop/src/main/worktree/resourceLock.js';
import {
  getWorktreeRestorePlan, parseManagedWorktreePath, registeredToAnotherTask, type WorktreeRestoreStatus,
} from '../../../desktop/src/main/worktree/restorePlanCore.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
import { normalizeWorktreeRegistry } from '../../../desktop/src/main/worktree/worktreeStoreCore.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  isWithinPhysicalRoot, ownsWorktreeMeta, resolveBoundWorktreeBase, resolveOwnedDirectory,
  type OwnerStampLike, type OwnerWorktreeScope, type SessionDirectoryRow,
} from './worktree-read-scope.js';

const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
const MAX_HISTORY_ENTRIES = 8192;
const MAX_REGISTRY_BYTES = 16 * 1024 * 1024;

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Worktree recovery data is outside this account scope');
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function directoryExists(candidate: string): Promise<boolean> {
  try {
    const stat = await lstat(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink()) denied();
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function boundProbe<T>(candidate: string, budget: ReadOnlyGitBudget, run: () => Promise<T>): Promise<T> {
  budget.signal?.throwIfAborted();
  const remaining = (budget.deadlineAtMs ?? Infinity) - performance.now();
  if (remaining <= 0) throw new Error('Worktree restore status probe deadline expired');
  return runBoundedWorkdirOperation(candidate, Symbol('restore-status'), Math.min(5000, remaining), run);
}

export async function readWorktreeRegistryForScope(profile: string): Promise<Record<string, WorktreeMeta>> {
  for (const name of ['worktrees.json', 'worktrees.json.bak']) {
    const file = path.join(profile, name);
    try {
      const stat = await lstat(file);
      if (stat.isSymbolicLink()) denied();
      if (!stat.isFile() || stat.size > MAX_REGISTRY_BYTES) throw new Error('Invalid worktree registry');
      const data = await readBoundedFileNoFollow(file, MAX_REGISTRY_BYTES, {
        containWithin: profile, nonBlocking: true, rejectHardLinks: true,
      });
      if (!data) denied();
      const value: unknown = JSON.parse(data.toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid worktree registry');
      const settings = value as Record<string, unknown>;
      const worktrees = Object.hasOwn(settings, 'worktrees') ? settings.worktrees : {};
      return normalizeWorktreeRegistry(worktrees);
    } catch (error) {
      if (isMissing(error)) continue;
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') denied();
      throw error;
    }
  }
  return {};
}

function registryEntries(entries: Record<string, WorktreeMeta>): WorktreeMeta[] {
  return Object.values(entries).filter((meta): meta is WorktreeMeta => meta !== null && typeof meta === 'object');
}

export async function readHostWorktreeRecycleRecords(profile: string, checkoutKey: string, sessionId?: string) {
  const journal = path.join(profile, 'worktree-recycle');
  if (!(await directoryExists(journal))) return { record: null, current: null };
  const id = worktreeResourceId(checkoutKey);
  let remaining = MAX_JOURNAL_BYTES;
  let otherCurrent: WorktreeRecycleRecord | null = null;
  const record = await readRecycleRecordFrom(id, sessionId, {
    async read(name) {
      const file = path.join(journal, name);
      if (path.dirname(file) !== journal && !(await directoryExists(path.dirname(file)))) {
        throw Object.assign(new Error('Missing recycle history'), { code: 'ENOENT' });
      }
      let data: Buffer | null;
      try {
        data = await readBoundedFileNoFollow(file, remaining, {
          containWithin: journal, nonBlocking: true, rejectHardLinks: true,
        });
      } catch (error) {
        if (isMissing(error)) throw error;
        throw new InvalidRecycleRecordError();
      }
      if (!data) throw new InvalidRecycleRecordError();
      remaining -= data.length;
      return data.toString('utf8');
    },
    async history(current) {
      otherCurrent = current;
      const history = path.join(journal, 'history');
      if (!(await directoryExists(history))) return [];
      const names: string[] = [];
      let visited = 0;
      for await (const entry of await opendir(history)) {
        if (++visited > MAX_HISTORY_ENTRIES) throw new InvalidRecycleRecordError();
        if (entry.name.startsWith(id + '-') && entry.name.endsWith('.json')) names.push(entry.name);
      }
      return names;
    },
  });
  return { record, current: otherCurrent ?? record };
}

async function readJournal(profile: string, checkoutKey: string, sessionId?: string) {
  return (await readHostWorktreeRecycleRecords(profile, checkoutKey, sessionId)).record;
}

export interface BoundWorktreeRegistry {
  entries: Record<string, WorktreeMeta>;
  registry: WorktreeMeta[];
}

export async function resolveBoundWorktreeBaseForSession(
  profile: string,
  { entries, registry }: BoundWorktreeRegistry,
  row: SessionDirectoryRow,
  owner: OwnerStampLike,
): Promise<string | null> {
  const registered = registry.find(meta => meta.sessionId === row.id) ?? null;
  if (registered) return entries[row.id] === registered ? resolveBoundWorktreeBase(registered, row, owner) : null;
  if (Object.hasOwn(entries, row.id) || registry.some(meta => meta.sessionId === row.id)) return null;
  if (!row.worktreePath || !path.isAbsolute(row.worktreePath)) return null;
  let current: WorktreeRecycleRecord | null;
  try {
    current = await readJournal(profile, await physicalWorktreeKey(row.worktreePath), row.id);
  } catch {
    return null;
  }
  if (!current || !['removed', 'removing', 'restoring'].includes(current.phase)) return null;
  if (current.phase !== 'removed' && !hasRecordedRecovery(current)) return null;
  return resolveBoundWorktreeBase(current.meta, row, owner);
}

interface RestoreReadScope {
  scope: OwnerWorktreeScope;
  owner: OwnerStampLike;
  budget: ReadOnlyGitBudget;
  checkoutAdmission(registry: readonly WorktreeMeta[]): (checkout: string) => Promise<boolean>;
}

export async function readHostWorktreeRestorePlan(
  profileDir: string, sessionId: string, { scope, owner, budget, checkoutAdmission }: RestoreReadScope,
  access: 'read' | 'write' = 'read',
): ReturnType<typeof getWorktreeRestorePlan> {
  const row = scope.sessions.get(sessionId);
  if (!row) return { status: { state: 'no-worktree' } };
  const profile = await boundProbe(profileDir, budget, () => realpath(profileDir));
  let bound: BoundWorktreeRegistry;
  try {
    const entries = await boundProbe(profile, budget, () => readWorktreeRegistryForScope(profile));
    bound = { entries, registry: registryEntries(entries) };
  } catch (error) {
    if (isIpcError(error)) throw error;
    return { status: { state: 'no-worktree' } };
  }
  const { entries, registry } = bound;
  if (access === 'write' && registry.some(meta => meta.sessionId === sessionId && !ownsWorktreeMeta(meta, scope, owner))) denied();
  const registered = registry.find(meta => meta.sessionId === sessionId && ownsWorktreeMeta(meta, scope, owner)) ?? null;
  const worktree = registered?.path ?? row.worktreePath;
  if (!worktree || !path.isAbsolute(worktree) || worktree.split(/[\\/]/).includes('..')) return { status: { state: 'no-worktree' } };
  const normalized = path.resolve(worktree);
  const parsed = parseManagedWorktreePath(normalized);
  if (!parsed) return { status: { state: 'no-worktree' } };

  let ownedRepo = await resolveOwnedDirectory(parsed.baseRepo, scope);
  if (!ownedRepo) {
    ownedRepo = await boundProbe(parsed.baseRepo, budget, () =>
      resolveBoundWorktreeBaseForSession(profile, bound, row, owner)).catch(() => {
      budget.signal?.throwIfAborted();
      return null;
    });
  }
  if (!ownedRepo) {
    if (!row.projectDir || !path.isAbsolute(row.projectDir)) denied();
    const boundProject = path.resolve(row.projectDir);
    const missingBoundProject = await boundProbe(parsed.baseRepo, budget, async () => {
      if (boundProject !== parsed.baseRepo
        && await physicalWorktreeKey(boundProject) !== await physicalWorktreeKey(parsed.baseRepo)) return false;
      if (await directoryExists(parsed.baseRepo)) return false;
      return boundProject === parsed.baseRepo || !(await directoryExists(boundProject));
    });
    if (missingBoundProject) {
      return { status: { state: 'gone', worktreePath: worktree } };
    }
    denied();
  }
  const repo = ownedRepo;
  const parent = path.join(repo, path.basename(path.dirname(normalized)));
  const candidate = path.join(parent, parsed.name);
  const { checkout, exists } = await boundProbe(candidate, budget, async () => {
    const parentExists = await directoryExists(parent);
    const physicalParent = parentExists ? await realpath(parent) : parent;
    if (path.relative(repo, path.dirname(physicalParent)) !== '') denied();
    const exists = parentExists && await directoryExists(candidate);
    const checkout = await physicalWorktreeKey(candidate);
    if (!isWithinPhysicalRoot(checkout, physicalParent) || path.relative(path.dirname(checkout), physicalParent) !== '') denied();
    return { checkout, exists };
  });
  const mayReadCheckout = checkoutAdmission(registry);
  if (!(await mayReadCheckout(repo)) || !(await mayReadCheckout(checkout))) denied();

  if (registeredToAnotherTask(registry, sessionId, worktree)) {
    return { status: { state: 'restorable', worktreePath: worktree, hasSnapshot: false,
      autoRestoreFailed: true, autoRestoreFailureReason: 'in-use' } };
  }

  async function inspectHead(directory: string, expectedCommon?: string) {
    let common: string | undefined;
    try {
      const dotGit = await boundProbe(directory, budget, () => lstat(path.join(directory, '.git')));
      if (dotGit.isSymbolicLink()) denied();
    } catch (error) {
      if (!isMissing(error)) throw error;
      return { head: null, common };
    }
    const head = await readGitHead(directory, { authorizeGitDir: async gitDir => {
      if (!isWithinPhysicalRoot(gitDir, repo)) denied();
      const commonPath = await boundProbe(gitDir, budget, async () => {
        try {
          if ((await lstat(path.join(gitDir, 'commondir'))).isSymbolicLink()) denied();
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
        return resolveGitCommonDir(gitDir);
      });
      const physical = await boundProbe(commonPath, budget, () => realpath(commonPath));
      if (!isWithinPhysicalRoot(physical, repo) || (expectedCommon && path.relative(physical, expectedCommon) !== '')) denied();
      common = physical;
      return true;
    } });
    return { head, common };
  }

  const primary = await inspectHead(repo);
  if (access === 'write') {
    if (!primary.head || !primary.common) denied();
    const latest = await boundProbe(profile, budget, () => readJournal(profile, checkout));
    if (latest && !ownsWorktreeMeta(latest.meta, scope, owner)) denied();
  }
  const attached = exists ? await inspectHead(checkout, primary.common) : null;
  if (attached?.common && !primary.common) denied();
  let gitReady: Promise<void> | undefined;
  const runGit: typeof gitExec = async (args) => {
    budget.signal?.throwIfAborted();
    if (!primary.head) throw new Error('Missing readable repository metadata');
    await (gitReady ??= assertReadOnlyGitReady(repo, budget));
    return readOnlyGitExec(args, repo, budget, { maxBuffer: 4 * 1024 * 1024 });
  };

  return getWorktreeRestorePlan(sessionId, {
    getRegisteredWorktree: () => registered,
    readSessionBinding: async () => row,
    pathKey: value => path.resolve(value),
    pathExists: async value => value === worktree ? exists : true,
    pathIsDirectory: async () => exists,
    async readRecycleRecord() {
      const record = await boundProbe(profile, budget, () => readJournal(profile, checkout, sessionId));
      if (record && (!ownsWorktreeMeta(record.meta, scope, owner) ||
          (path.relative(record.meta.path, worktree) !== '' && path.relative(record.meta.path, checkout) !== ''))) denied();
      return record;
    },
    async refExists(_baseRepo, ref) {
      const { stdout, stderr } = await runGit(['for-each-ref', '--count=1', '--format=%(refname)', ref]);
      if (stderr.trim()) throw new Error('Cannot verify worktree recovery branch');
      return stdout.trim() === ref;
    },
    getRestorableSnapshotSha: (base, id, options) => getRestorableSnapshotSha(base, id, { ...options, runGit }),
    getRestorableAutoStashSha: (base, id, name, options) => getRestorableAutoStashSha(base, id, name, { ...options, runGit }),
    readAttachedWorktreeBranch: async () => attached?.head?.branch ?? null,
    warn() {},
  });
}

export async function readHostWorktreeRestoreStatus(
  profileDir: string, sessionId: string, input: RestoreReadScope,
): Promise<WorktreeRestoreStatus> {
  return (await readHostWorktreeRestorePlan(profileDir, sessionId, input)).status;
}
