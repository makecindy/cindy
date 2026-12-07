import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readGitHead, resolveGitCommonDir } from '../../../desktop/src/main/git-context/headReader.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { getRestorableAutoStashSha, getRestorableSnapshotSha } from '../../../desktop/src/main/worktree/dirty.js';
import type { gitExec } from '../../../desktop/src/main/worktree/gitExec.js';
import { assertReadOnlyGitReady, readOnlyGitExec, type ReadOnlyGitBudget } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import { InvalidRecycleRecordError, readRecycleRecordFrom } from '../../../desktop/src/main/worktree/recycleJournal.js';
import { physicalWorktreeKey, worktreeResourceId } from '../../../desktop/src/main/worktree/resourceLock.js';
import {
  getWorktreeRestorePlan, parseManagedWorktreePath, type WorktreeRestoreStatus,
} from '../../../desktop/src/main/worktree/restorePlanCore.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
import { normalizeWorktreeRegistry } from '../../../desktop/src/main/worktree/worktreeStoreCore.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  isWithinPhysicalRoot, ownsWorktreeMeta, resolveOwnedDirectory, type OwnerStampLike, type OwnerWorktreeScope,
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

/** Read main or its backup in place. The returned snapshot serves selection and admission. */
async function readRestoreRegistry(profile: string): Promise<WorktreeMeta[]> {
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
      return Object.values(normalizeWorktreeRegistry(worktrees)).filter(meta => meta !== null);
    } catch (error) {
      if (isMissing(error)) continue;
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') denied();
      throw error;
    }
  }
  return [];
}

async function readJournal(profile: string, checkoutKey: string, sessionId: string, currentOnly = false) {
  const journal = path.join(profile, 'worktree-recycle');
  if (!(await directoryExists(journal))) return null;
  const id = worktreeResourceId(checkoutKey);
  let remaining = MAX_JOURNAL_BYTES;
  return readRecycleRecordFrom(id, sessionId, {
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
    async history() {
      // A historical record may share this resource ID with a newer session's journal.
      if (currentOnly) return [];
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
}

interface RestoreReadScope {
  scope: OwnerWorktreeScope;
  owner: OwnerStampLike;
  budget: ReadOnlyGitBudget;
  checkoutAdmission(registry: readonly WorktreeMeta[]): (checkout: string) => Promise<boolean>;
}

export async function readHostWorktreeRestoreStatus(
  profileDir: string, sessionId: string, input: RestoreReadScope,
): Promise<WorktreeRestoreStatus> {
  return (await readHostWorktreeRestorePlan(profileDir, sessionId, input)).status;
}

export async function readHostWorktreeRestorePlan(
  profileDir: string, sessionId: string, { scope, owner, budget, checkoutAdmission }: RestoreReadScope,
  forWrite = false,
): Promise<{ status: WorktreeRestoreStatus; record?: Awaited<ReturnType<typeof readJournal>> }> {
  const row = scope.sessions.get(sessionId);
  if (!row) return { status: { state: 'no-worktree' } };
  const profile = await boundProbe(profileDir, budget, () => realpath(profileDir));
  let registry: WorktreeMeta[];
  try {
    registry = await boundProbe(profile, budget, () => readRestoreRegistry(profile));
  } catch (error) {
    if (isIpcError(error)) throw error;
    // Desktop treats an unreadable registry as an unavailable session binding.
    return { status: { state: 'no-worktree' } };
  }
  const registered = registry.find(meta => meta.sessionId === sessionId && ownsWorktreeMeta(meta, scope, owner)) ?? null;
  const worktree = registered?.path ?? row.worktreePath;
  if (!worktree || !path.isAbsolute(worktree) || worktree.split(/[\\/]/).includes('..')) return { status: { state: 'no-worktree' } };
  const normalized = path.resolve(worktree);
  const parsed = parseManagedWorktreePath(normalized);
  if (!parsed) return { status: { state: 'no-worktree' } };

  const ownedRepo = await resolveOwnedDirectory(parsed.baseRepo, scope);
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
    // Match the writer's key, including a real-cased ancestor for a missing leaf.
    const checkout = await physicalWorktreeKey(candidate);
    if (!isWithinPhysicalRoot(checkout, physicalParent) || path.relative(path.dirname(checkout), physicalParent) !== '') denied();
    return { checkout, exists };
  });
  const mayReadCheckout = checkoutAdmission(registry);
  if (!(await mayReadCheckout(repo)) || !(await mayReadCheckout(checkout))) denied();

  // Authorize the metadata before any Git child opens it. Linked checkouts must share this repo's common dir.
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

  // Git commands only read refs and stash from the already-admitted primary repository.
  const primary = await inspectHead(repo);
  const attached = exists ? await inspectHead(checkout, primary.common) : null;
  if (attached?.common && !primary.common) denied();
  let gitReady: Promise<void> | undefined;
  if (forWrite) {
    if (!primary.head) denied();
    await (gitReady = assertReadOnlyGitReady(repo, budget));
  }
  const runGit: typeof gitExec = async (args) => {
    budget.signal?.throwIfAborted();
    if (!primary.head) throw new Error('Missing readable repository metadata');
    await (gitReady ??= assertReadOnlyGitReady(repo, budget));
    return readOnlyGitExec(args, repo, budget, { maxBuffer: 4 * 1024 * 1024 });
  };

  let record: Awaited<ReturnType<typeof readJournal>> = null;
  const plan = await getWorktreeRestorePlan(sessionId, {
    getRegisteredWorktree: () => registered,
    readSessionBinding: async () => row,
    pathKey: value => path.resolve(value),
    pathExists: async value => value === worktree ? exists : true,
    pathIsDirectory: async () => exists,
    async readRecycleRecord() {
      record = await boundProbe(profile, budget, () => readJournal(profile, checkout, sessionId, forWrite));
      if (record && (!ownsWorktreeMeta(record.meta, scope, owner) ||
          (path.relative(record.meta.path, worktree) !== '' && path.relative(record.meta.path, checkout) !== ''))) denied();
      if (forWrite && record) {
        const savedRepo = await boundProbe(record.meta.baseRepo, budget, () => realpath(record!.meta.baseRepo));
        if (path.relative(repo, savedRepo) !== '') denied();
        const snapshot = record.snapshot;
        if (snapshot && (typeof snapshot.ref !== 'string' || !snapshot.ref.startsWith(`refs/cindy/worktree-recovery/${record.id}/`))) denied();
      }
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
  return { status: plan.status, record };
}
