import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runRecoveryArchiveTask } from '../worktree/recoveryArchiveWorkerClient';
import type { FileEvidence, WorktreeRecoveryArchive } from '../worktree/recoveryArchiveIO';
import {
  captureWorktreeContent,
  worktreeStagedContentMatches,
  WorktreeChangedDuringSnapshotError,
} from '../worktree/contentSnapshot';
import { gitExec, GitExecError } from '../worktree/gitExec';
import { assertDiskCapacity } from './resources';
import { MANAGED_WORKTREE_DIR_NAMES } from '../../shared/managedWorktreePaths';
import { selectPortableEntries, type SkippedEntry } from './portableEntries';
import type { GitMove } from './gitMove';

const ESTIMATE_CONCURRENCY = 32;
const STAT_BATCH = 64;

/**
 * Directories (relative to `root`) a copy leaves behind: other tasks' Cindy worktrees, i.e.
 * linked worktrees Git has registered for this repository that live in a managed container
 * (`.cindy-worktrees/<name>`). Anything else in those folders is ordinary project content,
 * and a root that is not itself a repository root excludes nothing.
 */
export async function managedWorktreeExclusions(root: string): Promise<string[]> {
  let listing: string;
  try {
    root = await fs.realpath(root);
    const probe = await gitExec(['rev-parse', '--show-toplevel'], root, {
      extraEnv: { LC_ALL: 'C' },
    });
    if ((await fs.realpath(probe.stdout.trim())) !== root) return [];
    listing = (await gitExec(['worktree', 'list', '--porcelain'], root)).stdout;
  } catch (error) {
    if (error instanceof GitExecError && error.stderr.includes('not a git repository')) return [];
    throw error;
  }
  const excluded: string[] = [];
  // Porcelain records are separated by blank lines. A `prunable` record is stale: its path
  // may since hold ordinary files, which must be copied rather than skipped.
  for (const record of listing.split('\n\n')) {
    const lines = record.split('\n');
    const line = lines.find((entry) => entry.startsWith('worktree '));
    if (!line || lines.some((entry) => entry.startsWith('prunable'))) continue;
    // A registered worktree whose directory is gone has nothing to copy or skip.
    const worktree = await fs.realpath(line.slice('worktree '.length)).catch(() => null);
    const relative = worktree && path.relative(root, worktree);
    const parts = relative ? relative.split(path.sep) : [];
    if (parts.length >= 2 && (MANAGED_WORKTREE_DIR_NAMES as readonly string[]).includes(parts[0]))
      excluded.push(relative!);
  }
  return excluded;
}

/** Whether `file` lies in (or is) one of `root`'s `excluded` relative directories. */
export function isExcludedFromWorkspace(
  root: string,
  file: string,
  excluded: readonly string[],
): boolean {
  const relative = path.relative(root, file);
  return excluded.some((entry) => relative === entry || relative.startsWith(entry + path.sep));
}

export interface PortableWorkspace {
  version: 1;
  archive: WorktreeRecoveryArchive;
  key: string;
  unpackedBytes: number;
  contextBytes?: number;
  git?: { head: string; headRef: string | null; indexTree: string; ref: string };
  /**
   * Changes only (gitMove.ts): the bundle holds what the remote lacks and the archive only the
   * ignored files `.worktreeinclude` lists. Sent only to targets that declare `gitMove`.
   */
  gitMove?: GitMove;
}

/** A project entry that blocks the copy; the path tells the user what to rename or remove. */
export class MigrationPathError extends Error {
  constructor(
    readonly code: string,
    /** Project-relative, `/`-separated. */
    readonly relPath: string,
  ) {
    super(`${code}: ${relPath}`);
  }
}

/** Target-side guard: a received manifest must already be portable (the source leaves the rest
 * behind). Links may chain or dangle, but must never resolve outside the new root. */
export function validateWorkspaceEntries(files: Record<string, FileEvidence>): void {
  const [first] = selectPortableEntries(files, [], '/').skipped;
  if (first) throw new MigrationPathError(first.code, first.path);
}

/** No checkout, reset, stash, or source deletion. Existing recovery code preserves ignored bytes too;
 * only other tasks' managed worktrees under the root are left out. */
export async function snapshotWorkspace(
  root: string,
  directory: string,
  id: string,
): Promise<PortableWorkspace & { skipped: SkippedEntry[] }> {
  if ((await fs.lstat(root)).isSymbolicLink()) root = await fs.realpath(root);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  let git: PortableWorkspace['git'];
  let baseline: Awaited<ReturnType<typeof captureWorktreeContent>> | undefined;
  try {
    const probe = await gitExec(['rev-parse', '--show-toplevel'], root, {
      extraEnv: { LC_ALL: 'C' },
    });
    if ((await fs.realpath(probe.stdout.trim())) !== (await fs.realpath(root)))
      throw new Error('MIGRATION_REQUIRES_REPOSITORY_ROOT');
    const entries = await gitExec(['ls-files', '--stage', '-z'], root);
    if (entries.stdout.split('\0').some((entry) => entry.startsWith('160000 ')))
      throw new Error('MIGRATION_SUBMODULE_UNSUPPORTED');
    const ref = `refs/cindy/migration/${id}`;
    try {
      // A copy only needs the captured content; another task's `git status` must not fail it.
      baseline = await captureWorktreeContent(root, ref, { stagedContentOnly: true }).catch(
        (error: unknown) => {
          if (error instanceof WorktreeChangedDuringSnapshotError)
            throw new Error('MIGRATION_WORKSPACE_CHANGED');
          throw error;
        },
      );
      git = {
        head: baseline.head,
        headRef: baseline.headRef ?? null,
        indexTree: baseline.indexTree,
        ref: baseline.ref,
      };
      await gitExec(
        ['bundle', 'create', path.join(directory, 'repository.bundle'), baseline.ref],
        root,
      );
    } finally {
      // The bundle owns these objects now; never retain recovery commits in the source.
      await gitExec(['update-ref', '-d', ref], root);
    }
  } catch (error) {
    // Only a positive "not a repository" verdict means plain directory. Other Git failures are real.
    if (!(error instanceof GitExecError) || !error.stderr.includes('not a git repository'))
      throw error;
  }
  const packed = await packWorkspace(root, directory, id, await managedWorktreeExclusions(root));
  if (baseline && !(await worktreeStagedContentMatches(root, baseline)))
    throw new Error('MIGRATION_WORKSPACE_CHANGED');
  return { version: 1, ...packed, ...(git ? { git } : {}) };
}

/**
 * Packs `root`'s portable entries into an encrypted archive in `directory`. Entries a copy cannot
 * recreate elsewhere are left out and listed in `skipped`.
 */
export async function packWorkspace(
  root: string,
  directory: string,
  id: string,
  excludePaths: string[],
): Promise<Pick<PortableWorkspace, 'archive' | 'key' | 'unpackedBytes'> & { skipped: SkippedEntry[] }> {
  const key = randomBytes(32);
  try {
    const space = await fs.statfs(directory);
    const { skipped = [], ...archive } = await runRecoveryArchiveTask({
      operation: 'create',
      root,
      directory,
      resourceId: id,
      key: new Uint8Array(key),
      encryptedKey: '',
      iv: randomBytes(12),
      maxBytes: Math.floor((space.bavail * space.bsize) / 1.1),
      excludePaths,
      portable: true,
    });
    archive.files = Object.fromEntries(
      Object.entries(archive.files).map(([name, entry]) => [name.split(path.sep).join('/'), entry]),
    );
    validateWorkspaceEntries(archive.files);
    let unpackedBytes = 0;
    for (const [name, entry] of Object.entries(archive.files)) {
      if (entry.kind === 'file') unpackedBytes += (await fs.lstat(path.join(root, name))).size;
    }
    if (!Number.isSafeInteger(unpackedBytes)) throw new Error('MIGRATION_INVALID_MANIFEST');
    return {
      archive,
      key: key.toString('base64'),
      unpackedBytes,
      skipped: skipped as SkippedEntry[],
    };
  } catch (error) {
    if (error instanceof Error && error.message.includes('MIGRATION_FILE_TOO_LARGE'))
      throw new Error('MIGRATION_NO_SPACE');
    throw error;
  } finally {
    key.fill(0);
  }
}

/** Target-side checks on a received snapshot before any of it is unpacked. */
export function assertWorkspaceManifest(snapshot: PortableWorkspace): void {
  if (
    snapshot.version !== 1 ||
    !Number.isSafeInteger(snapshot.unpackedBytes) ||
    snapshot.unpackedBytes < 0 ||
    !/^[a-f0-9-]+\.tar\.gz\.enc$/.test(snapshot.archive.file) ||
    !/^[A-Za-z0-9+/]{43}=$/.test(snapshot.key)
  )
    throw new Error('MIGRATION_INVALID_MANIFEST');
  validateWorkspaceEntries(snapshot.archive.files);
}

/** Unpacks the snapshot's archive into `target`, an empty directory. */
export async function extractWorkspaceArchive(
  snapshot: PortableWorkspace,
  directory: string,
  target: string,
  maxBytes: number,
): Promise<void> {
  const archive = {
    ...snapshot.archive,
    files: Object.fromEntries(
      Object.entries(snapshot.archive.files).map(([name, entry]) => [
        name.split('/').join(path.sep),
        { ...entry, mode: entry.mode & (process.platform === 'win32' ? 0o666 : 0o777) },
      ]),
    ),
  };
  const key = Buffer.from(snapshot.key, 'base64');
  try {
    await runRecoveryArchiveTask({
      operation: 'extract',
      archive,
      directory,
      staging: target,
      keep: false,
      key: new Uint8Array(key),
      maxBytes,
      exactCopy: true,
    });
  } finally {
    key.fill(0);
  }
}

/** Caller supplies a newly-created private directory, never an existing user checkout. */
export async function restoreWorkspace(
  snapshot: PortableWorkspace,
  directory: string,
  target: string,
): Promise<void> {
  assertWorkspaceManifest(snapshot);
  if ((await fs.readdir(target)).length) throw new Error('MIGRATION_TARGET_NOT_EMPTY');
  const repositoryBytes = snapshot.git
    ? (await fs.stat(path.join(directory, 'repository.bundle'))).size
    : 0;
  await assertDiskCapacity([
    {
      path: target,
      bytes:
        snapshot.unpackedBytes +
        repositoryBytes * 3 +
        Object.keys(snapshot.archive.files).length * 4096,
    },
  ]);
  await extractWorkspaceArchive(snapshot, directory, target, snapshot.unpackedBytes);
  const git = snapshot.git;
  if (git) {
    if (
      ![git.head, git.indexTree].every((value) => /^[a-f0-9]{40,64}$/.test(value)) ||
      !/^refs\/cindy\/migration\/[a-f0-9-]{36}$/.test(git.ref) ||
      (git.headRef !== null && !git.headRef.startsWith('refs/heads/'))
    )
      throw new Error('MIGRATION_INVALID_MANIFEST');
    // Rebuild Git metadata locally; never copy source .git links, hooks, credentials or config.
    await gitExec(['init', '--template=', target], directory);
    await gitExec(
      [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        path.join(directory, 'repository.bundle'),
        git.ref,
      ],
      target,
    );
    if (git.headRef) {
      await gitExec(['check-ref-format', git.headRef], target);
      await gitExec(['update-ref', git.headRef, git.head], target);
      await gitExec(['symbolic-ref', 'HEAD', git.headRef], target);
    } else await gitExec(['update-ref', '--no-deref', 'HEAD', git.head], target);
    // Restore index separately from working files, retaining staged-only and unstaged changes.
    await gitExec(['read-tree', git.indexTree], target);
  }
}

/** Read-only pre-copy inventory: includes hidden/ignored files, never follows links.
 * Root Git metadata is rebuilt separately by snapshotWorkspace and other tasks' managed
 * worktrees are not copied, so neither is counted. Stops once `maxFiles` is exceeded.
 */
export async function estimateWorkspace(
  root: string,
  check: () => void,
  maxFiles = Number.POSITIVE_INFINITY,
): Promise<{ fileCount: number; bytes: number }> {
  root = await fs.realpath(root);
  const excluded = new Set(
    (await managedWorktreeExclusions(root)).map((entry) => path.join(root, entry)),
  );
  const result = { fileCount: 0, bytes: 0 };
  const pending = [root];
  const visit = async (directory: string): Promise<void> => {
    const files: string[] = [];
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      check();
      if (directory === root && entry.name === '.git') continue;
      const file = path.join(directory, entry.name);
      // Some filesystems (e.g. network mounts) report DT_UNKNOWN; classify those with lstat.
      const kind =
        entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()
          ? entry
          : await fs.lstat(file);
      if (kind.isDirectory()) {
        if (!excluded.has(file)) pending.push(file);
      } else if (kind.isFile() || kind.isSymbolicLink()) {
        // Count as each file is recognised, before any per-file work beyond the cap.
        if (++result.fileCount > maxFiles) throw new Error('MIGRATION_TOO_MANY_FILES');
        files.push(file);
      }
      // Sockets, FIFOs and devices are left behind by the copy, so they are not counted.
    }
    for (let index = 0; index < files.length; index += STAT_BATCH) {
      check();
      const stats = await Promise.all(
        files.slice(index, index + STAT_BATCH).map((file) => fs.lstat(file)),
      );
      for (const stat of stats) result.bytes += stat.size;
    }
  };
  // A sequential walk of a dependency-heavy project takes minutes; unbounded fan-out would
  // hold the whole tree in memory. At most ESTIMATE_CONCURRENCY × STAT_BATCH stats in flight.
  await new Promise<void>((resolve, reject) => {
    let active = 0;
    let settled = false;
    const pump = () => {
      if (settled) return;
      if (!pending.length && !active) {
        settled = true;
        resolve();
        return;
      }
      while (active < ESTIMATE_CONCURRENCY && pending.length) {
        active++;
        visit(pending.pop()!).then(
          () => {
            active--;
            pump();
          },
          (error: unknown) => {
            settled = true;
            reject(error);
          },
        );
      }
    };
    pump();
  });
  check();
  return result;
}
