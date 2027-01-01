import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runRecoveryArchiveTask } from '../worktree/recoveryArchiveWorkerClient';
import type { ArchiveLeniency, FileEvidence, WorktreeRecoveryArchive } from '../worktree/recoveryArchiveIO';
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
  for (const record of listing.split('\n\n')) {
    const lines = record.split('\n');
    const line = lines.find((entry) => entry.startsWith('worktree '));
    if (!line || lines.some((entry) => entry.startsWith('prunable'))) continue;
    const worktree = await fs.realpath(line.slice('worktree '.length)).catch(() => null);
    const relative = worktree && path.relative(root, worktree);
    const parts = relative ? relative.split(path.sep) : [];
    if (parts.length >= 2 && (MANAGED_WORKTREE_DIR_NAMES as readonly string[]).includes(parts[0]))
      excluded.push(relative!);
  }
  return excluded;
}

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
  unbornHeadRef?: string;
  gitMove?: GitMove;
}

export class MigrationPathError extends Error {
  constructor(
    readonly code: string,
    readonly relPath: string,
  ) {
    super(`${code}: ${relPath}`);
  }
}

export function validateWorkspaceEntries(files: Record<string, FileEvidence>): void {
  const [first] = selectPortableEntries(files, [], '/').skipped;
  if (first) throw new MigrationPathError(first.code, first.path);
}

async function unbornHeadRef(root: string): Promise<string | undefined> {
  const { stdout } = await gitExec(['status', '--porcelain=v2', '--branch', '--untracked-files=no'], root, {
    extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
  });
  if (!stdout.startsWith('# branch.oid (initial)\n')) return;
  const ref = (await gitExec(['symbolic-ref', '--no-recurse', 'HEAD'], root)).stdout.trimEnd();
  if (!ref.startsWith('refs/heads/') || !stdout.split('\n').includes('# branch.head ' + ref.slice('refs/heads/'.length)))
    throw new Error('MIGRATION_WORKSPACE_CHANGED');
  await gitExec(['check-ref-format', ref], root);
  return ref;
}

export interface PackingOptions {
  exclude?: readonly string[];
  leniency?: ArchiveLeniency;
}

export async function snapshotWorkspace(
  root: string,
  directory: string,
  id: string,
  { exclude = [], leniency }: PackingOptions = {},
): Promise<PortableWorkspace & { skipped: SkippedEntry[] }> {
  if ((await fs.lstat(root)).isSymbolicLink()) root = await fs.realpath(root);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  let git: PortableWorkspace['git'];
  let repositoryFound = false;
  let baseline: Awaited<ReturnType<typeof captureWorktreeContent>> | undefined;
  try {
    const probe = await gitExec(['rev-parse', '--show-toplevel'], root, {
      extraEnv: { LC_ALL: 'C' },
    });
    repositoryFound = true;
    if ((await fs.realpath(probe.stdout.trim())) !== (await fs.realpath(root)))
      throw new Error('MIGRATION_REQUIRES_REPOSITORY_ROOT');
    const entries = await gitExec(['ls-files', '--stage', '-z'], root);
    if (entries.stdout.split('\0').some((entry) => entry.startsWith('160000 ')))
      throw new Error('MIGRATION_SUBMODULE_UNSUPPORTED');
    const branch = entries.stdout ? undefined : await unbornHeadRef(root);
    if (branch) {
      const packed = await packWorkspace(
        root, directory, id, [...(await managedWorktreeExclusions(root)), ...exclude], leniency,
      );
      if ((await gitExec(['ls-files', '--stage', '-z'], root)).stdout || await unbornHeadRef(root) !== branch)
        throw new Error('MIGRATION_WORKSPACE_CHANGED');
      return { version: 1, ...packed, unbornHeadRef: branch };
    }
    const ref = `refs/cindy/migration/${id}`;
    try {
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
      await gitExec(['update-ref', '-d', ref], root);
    }
  } catch (error) {
    if (repositoryFound || !(error instanceof GitExecError) || !error.stderr.includes('not a git repository'))
      throw error;
    if (await fs.lstat(path.join(root, '.git')).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code !== 'ENOENT') throw failure;
    })) throw error;
  }
  const packed = await packWorkspace(
    root, directory, id, [...(await managedWorktreeExclusions(root)), ...exclude], leniency,
  );
  if (baseline && !(await worktreeStagedContentMatches(root, baseline)))
    throw new Error('MIGRATION_WORKSPACE_CHANGED');
  return { version: 1, ...packed, ...(git ? { git } : {}) };
}

export async function packWorkspace(
  root: string,
  directory: string,
  id: string,
  excludePaths: string[],
  leniency?: ArchiveLeniency,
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
      ...(leniency ? { leniency } : {}),
    });
    archive.files = Object.fromEntries(
      Object.entries(archive.files).map(([name, entry]) => [name.split(path.sep).join('/'), entry]),
    );
    validateWorkspaceEntries(archive.files);
    let unpackedBytes = 0;
    for (const [name, entry] of Object.entries(archive.files)) {
      if (entry.kind === 'file')
        unpackedBytes += await fs.lstat(path.join(root, name)).then(
          (stat) => stat.size,
          (error: NodeJS.ErrnoException) => {
            if (leniency && error.code === 'ENOENT') return 0;
            throw error;
          },
        );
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
  const branch = snapshot.unbornHeadRef;
  if (branch !== undefined) {
    if (snapshot.git || snapshot.gitMove || typeof branch !== 'string' || !branch.startsWith('refs/heads/'))
      throw new Error('MIGRATION_INVALID_MANIFEST');
    await gitExec(['check-ref-format', branch], directory);
  }
  await extractWorkspaceArchive(snapshot, directory, target, snapshot.unpackedBytes);
  if (branch) {
    await gitExec(['init', '--template=', target], directory);
    await gitExec(['symbolic-ref', 'HEAD', branch], target);
  }
  const git = snapshot.git;
  if (git) {
    if (
      ![git.head, git.indexTree].every((value) => /^[a-f0-9]{40,64}$/.test(value)) ||
      !/^refs\/cindy\/migration\/[a-f0-9-]{36}$/.test(git.ref) ||
      (git.headRef !== null && !git.headRef.startsWith('refs/heads/'))
    )
      throw new Error('MIGRATION_INVALID_MANIFEST');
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
    await gitExec(['read-tree', git.indexTree], target);
  }
}

export async function estimateWorkspace(
  root: string,
  check: () => void,
  maxFiles = Number.POSITIVE_INFINITY,
  { exclude = [], leniency }: PackingOptions = {},
): Promise<{ fileCount: number; bytes: number }> {
  root = await fs.realpath(root);
  const managed = await managedWorktreeExclusions(root).catch((error: unknown) => {
    if (!leniency) throw error;
    return [];
  });
  const excluded = new Set([...managed, ...exclude].map((entry) => path.join(root, entry)));
  const skipUnreadable = (error: unknown) => {
    if (!leniency) throw error;
    return null;
  };
  const result = { fileCount: 0, bytes: 0 };
  const pending = [root];
  const visit = async (directory: string): Promise<void> => {
    const files: string[] = [];
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(skipUnreadable);
    for (const entry of entries ?? []) {
      check();
      if (directory === root && entry.name === '.git') continue;
      const file = path.join(directory, entry.name);
      const kind =
        entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()
          ? entry
          : await fs.lstat(file).catch(skipUnreadable);
      if (!kind) continue;
      if (kind.isDirectory()) {
        if (!excluded.has(file)) pending.push(file);
      } else if (kind.isFile() || kind.isSymbolicLink()) {
        if (++result.fileCount > maxFiles) throw new Error('MIGRATION_TOO_MANY_FILES');
        files.push(file);
      }
    }
    for (let index = 0; index < files.length; index += STAT_BATCH) {
      check();
      const stats = await Promise.all(
        files.slice(index, index + STAT_BATCH).map((file) => fs.lstat(file).catch(skipUnreadable)),
      );
      for (const stat of stats) result.bytes += stat?.size ?? 0;
    }
  };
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
