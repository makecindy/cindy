/**
 * Moving a task that works in a Git repository with a network remote sends only what that remote
 * does not already have: commits made on this computer, staged and unstaged edits, new files, and
 * the ignored files `.worktreeinclude` lists (such as `.env`). The target builds a worktree in its
 * own copy of the repository, cloning one when it has none, instead of receiving the whole folder.
 * Other ignored files (dependencies, build output) stay behind; the task rebuilds them there.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  captureWorktreeContent,
  readWorktreeHeadRef,
  snapshotTreePaths,
  worktreeStagedContentMatches,
  WorktreeChangedDuringSnapshotError,
} from '../worktree/contentSnapshot';
import { gitExec, type GitExecOpts } from '../worktree/gitExec';
import { GIT_LISTING_MAX_BUFFER } from '../worktree/gitOutputLimits';
import { applyWorktreeIncludeFile } from '../worktree/includePatternsEngine';
import { validateWorktreeName } from '../worktree/nameGenerator';
import { MANAGED_WORKTREE_BRANCH_PREFIXES } from '../../shared/managedWorktreeBranches';
import { isRealPathWithinRoot } from '../utils/readBoundedFile';
import type { SkippedEntry } from './portableEntries';
import {
  assertWorkspaceManifest,
  extractWorkspaceArchive,
  packWorkspace,
  type PortableWorkspace,
} from './workspace';

/** What the target needs, beyond the bundle and archive, to rebuild the task's checkout. */
export interface GitMove {
  /** The remote's address, credentials removed. */
  url: string;
  /** Commits the bundle builds on; the target gets any it lacks from `url`. */
  prerequisites: string[];
  /** The working files, untracked (not ignored) files included. */
  tree: string;
  /** The branch on `url` the source branch tracks, e.g. `cindy/fix-login`. */
  upstream?: string;
}

const OBJECT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/** `[user@]host:path`, Git's SCP-like syntax. A single-letter host is a Windows drive. */
const SCP_LIKE = /^(?:([^@/\s]+)@)?([^:/\s]{2,}):(?!\/\/)(.+)$/;
/** Fetches and clones never wait for a password prompt; credential helpers still answer. */
const NETWORK_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' };
const FETCH_TIMEOUT_MS = 10 * 60_000;
const CLONE_TIMEOUT_MS = 20 * 60_000;
const NETWORK_IDLE_MS = 2 * 60_000;

/**
 * A remote address another computer can reach, without the credentials some URLs embed. Local
 * paths and `file://` name a folder on this computer only.
 */
export function portableRemoteUrl(raw: string): string | null {
  if (HAS_SCHEME.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!url.hostname || !['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null;
    // Signed URLs and tokens also ride in the query; such a remote stays on this computer.
    if (url.search || url.hash) return null;
    // An HTTP user name is often a token; SSH keeps its login name (`git@`).
    if (url.protocol === 'https:' || url.protocol === 'http:') url.username = '';
    url.password = '';
    return url.toString();
  }
  return SCP_LIKE.test(raw) ? raw : null;
}

/** Keep known GitHub aliases equivalent without conflating self-hosted repositories. */
export function remoteIdentity(raw: string): string | null {
  const url = portableRemoteUrl(raw);
  if (!url) return null;
  if (HAS_SCHEME.test(url)) {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const port = (parsed.protocol === 'ssh:' && parsed.port === '22') ||
      (parsed.protocol === 'git:' && parsed.port === '9418') ? '' : parsed.port;
    if (host === 'github.com' && !port && !parsed.search) return githubIdentity(parsed.pathname);
    return JSON.stringify([parsed.protocol, host, port, parsed.username, parsed.pathname, parsed.search]);
  }
  const [, user, rawHost, repository] = SCP_LIKE.exec(url)!;
  const host = rawHost.toLowerCase();
  if (host === 'github.com') return githubIdentity(repository);
  return repository.startsWith('/')
    ? JSON.stringify(['ssh:', host, '', user ?? '', repository, ''])
    : JSON.stringify(['scp', host, user ?? '', repository]);
}

function githubIdentity(repository: string): string | null {
  const slug = repository.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  return slug ? 'github.com/' + slug.toLowerCase() : null;
}

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** The remote the current branch tracks, else `origin`, else the only remote. */
async function sourceRemote(
  root: string,
): Promise<{ name: string; url: string; upstream?: string } | null> {
  const remotes = lines((await gitExec(['remote'], root)).stdout);
  const headRef = await readWorktreeHeadRef(root);
  const config = (key: string) =>
    gitExec(['config', '--get', key], root).then(
      (result) => result.stdout.trim(),
      () => '',
    );
  const branch = headRef?.slice('refs/heads/'.length);
  const tracked = branch ? await config(`branch.${branch}.remote`) : '';
  const name = remotes.includes(tracked)
    ? tracked
    : remotes.includes('origin')
      ? 'origin'
      : remotes.length === 1
        ? remotes[0]
        : null;
  if (!name) return null;
  // As configured: each computer applies its own `insteadOf` rewrites when it fetches.
  const url = portableRemoteUrl(await config(`remote.${name}.url`));
  if (!url) return null;
  const merge = tracked === name && branch ? await config(`branch.${branch}.merge`) : '';
  return {
    name,
    url,
    ...(merge.startsWith('refs/heads/') ? { upstream: merge.slice('refs/heads/'.length) } : {}),
  };
}

/** The `-<id>` lines of a bundle header: commits the bundle needs but does not carry. */
export async function bundlePrerequisites(file: string): Promise<string[]> {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let header = '';
    for (let position = 0; !header.includes('\n\n'); ) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead || position > 16 * 1024 * 1024) throw new Error('MIGRATION_INVALID_BUNDLE');
      position += bytesRead;
      header += buffer.subarray(0, bytesRead).toString('latin1');
    }
    return header
      .slice(0, header.indexOf('\n\n'))
      .split('\n')
      .filter((line) => line.startsWith('-'))
      .map((line) => line.slice(1).split(' ')[0]);
  } finally {
    await handle.close();
  }
}

async function treeBytes(root: string, tree: string): Promise<number> {
  const { stdout } = await gitExec(['ls-tree', '-r', '-l', '-z', tree], root, {
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  });
  let bytes = 0;
  for (const entry of stdout.split('\0')) {
    const size = Number(/^\S+ blob \S+\s+(\d+)\t/.exec(entry)?.[1] ?? 0);
    bytes += size;
  }
  return bytes;
}

const listing = { maxBuffer: GIT_LISTING_MAX_BUFFER };

/**
 * What a changes-only move sends: the commits the remote lacks, and the files that differ from the
 * newest commit it has (edits, new files, deletions).
 */
async function localChanges(
  root: string,
  remote: string,
  check: () => void,
): Promise<{ commits: number; changed: Set<string> }> {
  const walk = lines(
    (await gitExec(['rev-list', '--boundary', 'HEAD', '--not', `--remotes=${remote}`], root, listing))
      .stdout,
  );
  const commits = walk.filter((line) => !line.startsWith('-')).length;
  const base = commits ? walk.find((line) => line.startsWith('-'))?.slice(1) : 'HEAD';
  check();
  const changed = new Set(
    [
      // History the remote never had (no common commit) counts in full.
      ...(await gitExec(base ? ['diff', '--name-only', '-z', base] : ['ls-files', '-z'], root, listing))
        .stdout.split('\0'),
      ...(await gitExec(['ls-files', '--others', '--exclude-standard', '-z'], root, listing)).stdout
        .split('\0'),
    ].filter(Boolean),
  );
  return { commits, changed };
}

/**
 * The repository and remote a changes-only move would use, or null when this folder needs the
 * whole-folder copy: not a repository root, a shallow clone, submodules or nested repositories,
 * no remote another computer can fetch from, or changed files Git stores through a filter.
 */
async function changesOnlySource(root: string, check: () => void = () => {}) {
  root = await fs.realpath(root);
  const probe = await gitExec(['rev-parse', '--show-toplevel', '--is-shallow-repository'], root, {
    extraEnv: { LC_ALL: 'C' },
  }).catch(() => null);
  if (!probe) return null;
  const [toplevel, shallow] = lines(probe.stdout);
  if (shallow !== 'false' || (await fs.realpath(toplevel)) !== root) return null;
  const staged = await gitExec(['ls-files', '--stage', '-z'], root, listing);
  if (staged.stdout.split('\0').some((entry) => entry.startsWith('160000 '))) return null;
  // Git lists an untracked nested repository as `dir/` and would leave its files out.
  const untracked = await gitExec(['ls-files', '--others', '--exclude-standard', '-z'], root, listing);
  if (untracked.stdout.split('\0').some((entry) => entry.endsWith('/'))) return null;
  const remote = await sourceRemote(root);
  if (!remote) return null;
  const known = await gitExec(
    ['for-each-ref', '--count=1', '--format=%(refname)', `refs/remotes/${remote.name}/`],
    root,
  );
  // Without remote-tracking branches there is nothing the target could already have.
  if (!known.stdout.trim()) return null;
  check();
  const changes = await localChanges(root, remote.name, check);
  if (await anyFiltered(root, changes.changed)) return null;
  return { root, remote, ...changes };
}

/**
 * Whether Git stores any of `paths` through a filter (Git LFS, git-crypt): a stand-in whose
 * content stays on this computer.
 */
async function anyFiltered(root: string, paths: Iterable<string>): Promise<boolean> {
  const input = [...paths].map((file) => file + '\0').join('');
  if (!input) return false;
  const { stdout } = await gitExec(['check-attr', '-z', '--stdin', 'filter'], root, { ...listing, input });
  const fields = stdout.split('\0');
  for (let value = 2; value < fields.length; value += 3)
    if (!['unspecified', 'unset', 'set'].includes(fields[value])) return true;
  return false;
}

/**
 * Roughly what a changes-only move sends: the files that differ from the newest commit the remote
 * has (edits, new files, deletions) and how many commits it lacks. Null when the move would send
 * the whole folder.
 */
export async function estimateGitMove(
  folder: string,
  check: () => void,
): Promise<{ fileCount: number; bytes: number; commits: number } | null> {
  const source = await changesOnlySource(folder, check);
  if (!source) return null;
  check();
  const { root, changed, commits } = source;
  let bytes = 0;
  for (const file of changed) {
    check();
    // Deleted files count as changes of no size.
    bytes += await fs.lstat(path.join(root, file), { bigint: true }).then(
      (stat) => (stat.isFile() ? Number(stat.size) : 0),
      () => 0,
    );
  }
  return { fileCount: changed.size, bytes, commits };
}

/** The changes-only snapshot, or null when this folder needs the whole-folder copy. */
export async function snapshotGitMove(
  folder: string,
  directory: string,
  id: string,
): Promise<(PortableWorkspace & { gitMove: GitMove; skipped: SkippedEntry[] }) | null> {
  const source = await changesOnlySource(folder);
  if (!source) return null;
  const { root, remote } = source;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const ref = `refs/cindy/migration/${id}`;
  const bundle = path.join(directory, 'repository.bundle');
  let baseline: Awaited<ReturnType<typeof captureWorktreeContent>>;
  let prerequisites: string[];
  try {
    baseline = await captureWorktreeContent(root, ref, {
      stagedContentOnly: true,
      includeUntracked: true,
    }).catch((error: unknown) => {
      if (error instanceof WorktreeChangedDuringSnapshotError)
        throw new Error('MIGRATION_WORKSPACE_CHANGED');
      throw error;
    });
    await gitExec(['bundle', 'create', bundle, ref, '--not', `--remotes=${remote.name}`], root);
    // Everything the bundle carries, including staged versions, masked commits, and racing edits.
    const sent = await gitExec(
      [
        'log', '--format=', '--name-only', '--no-renames', '--no-show-signature',
        '--diff-merges=first-parent', '-z', ref, '--not', `--remotes=${remote.name}`,
      ],
      root,
      listing,
    );
    if (await anyFiltered(root, new Set(sent.stdout.split('\0').filter(Boolean)))) return null;
    prerequisites = await bundlePrerequisites(bundle);
  } finally {
    // The bundle owns these objects now; never retain recovery commits in the source.
    await gitExec(['update-ref', '-d', ref], root);
  }
  if (prerequisites.some((commit) => !OBJECT_ID.test(commit)))
    throw new Error('MIGRATION_INVALID_BUNDLE');

  // Ignored files `.worktreeinclude` lists travel in the archive; untracked ones are in the tree.
  const staging = path.join(directory, 'include');
  await fs.rm(staging, { recursive: true, force: true });
  await fs.mkdir(staging, { mode: 0o700 });
  const skipped: SkippedEntry[] = [];
  try {
    const inTree = await snapshotTreePaths(root, baseline.tree);
    for (const result of await applyWorktreeIncludeFile(root, staging)) {
      if (result.status === 'failed')
        skipped.push({ path: result.relpath, code: 'MIGRATION_UNSUPPORTED_ENTRY' });
      else if (result.status.startsWith('copied') && inTree.has(result.relpath))
        await fs.rm(path.join(staging, result.relpath), { force: true });
    }
    const packed = await packWorkspace(staging, directory, id, []);
    if (!(await worktreeStagedContentMatches(root, baseline)))
      throw new Error('MIGRATION_WORKSPACE_CHANGED');
    return {
      version: 1,
      archive: packed.archive,
      key: packed.key,
      unpackedBytes: packed.unpackedBytes + (await treeBytes(root, baseline.tree)),
      git: {
        head: baseline.head,
        headRef: baseline.headRef ?? null,
        indexTree: baseline.indexTree,
        ref,
      },
      gitMove: {
        url: remote.url,
        prerequisites,
        tree: baseline.tree,
        ...(remote.upstream ? { upstream: remote.upstream } : {}),
      },
      skipped: [...skipped, ...packed.skipped],
    };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

type ChangesOnlySnapshot = PortableWorkspace & {
  gitMove: GitMove;
  git: NonNullable<PortableWorkspace['git']>;
};

/** Target-side checks on a received changes-only snapshot. */
export function assertGitMove<T extends PortableWorkspace>(
  snapshot: T,
): asserts snapshot is T & ChangesOnlySnapshot {
  assertWorkspaceManifest(snapshot);
  const { git, gitMove } = snapshot;
  if (
    !git ||
    !gitMove ||
    ![git.head, git.indexTree, gitMove.tree].every((value) => OBJECT_ID.test(value)) ||
    !/^refs\/cindy\/migration\/[a-f0-9-]{36}$/.test(git.ref) ||
    (git.headRef !== null && !/^refs\/heads\/[^\0\s]+$/.test(git.headRef)) ||
    typeof gitMove.url !== 'string' ||
    gitMove.url.length > 2048 ||
    portableRemoteUrl(gitMove.url) !== gitMove.url ||
    !Array.isArray(gitMove.prerequisites) ||
    gitMove.prerequisites.length > 10_000 ||
    gitMove.prerequisites.some((commit) => typeof commit !== 'string' || !OBJECT_ID.test(commit)) ||
    (gitMove.upstream !== undefined &&
      (typeof gitMove.upstream !== 'string' || !/^[^\0\s]{1,255}$/.test(gitMove.upstream)))
  )
    throw new Error('MIGRATION_INVALID_MANIFEST');
}

/**
 * The first candidate folder that is (or is a worktree of) a repository with a remote for `url`.
 * Returns that repository's main folder and the name of the matching remote.
 */
export async function findMoveRepository(
  candidates: readonly string[],
  url: string,
  check: () => void,
): Promise<{ root: string; remote: string } | null> {
  const wanted = remoteIdentity(url);
  if (!wanted) return null;
  const seen = new Set<string>();
  for (const candidate of candidates) {
    check();
    const common = await gitExec(
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      candidate,
      { repairSafeDirectory: false },
    ).catch(() => null);
    if (!common) continue;
    const gitDir = await fs.realpath(common.stdout.trim()).catch(() => null);
    // Only a repository with a working folder (`<root>/.git`) can hold another worktree.
    if (!gitDir || path.basename(gitDir) !== '.git') continue;
    const root = path.dirname(gitDir);
    if (seen.has(root)) continue;
    seen.add(root);
    const probe = { repairSafeDirectory: false };
    const remotes = await gitExec(['remote'], root, probe).catch(() => null);
    for (const remote of lines(remotes?.stdout ?? '')) {
      const address = await gitExec(['config', '--get', `remote.${remote}.url`], root, probe).catch(
        () => null,
      );
      if (address && remoteIdentity(address.stdout.trim()) === wanted) return { root, remote };
    }
  }
  return null;
}

const networkOpts = (timeoutMs: number): GitExecOpts => ({
  timeoutMs,
  idleTimeoutMs: NETWORK_IDLE_MS,
  extraEnv: NETWORK_ENV,
});

async function missingCommits(repo: string, commits: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const commit of commits) {
    const present = await gitExec(['cat-file', '-e', `${commit}^{commit}`], repo).then(
      () => true,
      () => false,
    );
    if (!present) missing.push(commit);
  }
  return missing;
}

/**
 * Makes sure `repo` has the commits the bundle builds on, fetching from `remote` (a remote name or
 * address) when it lacks some. Throws MIGRATION_REPOSITORY_UNAVAILABLE when they cannot be had:
 * the source then sends the whole folder instead.
 */
async function ensureCommits(repo: string, remote: string, commits: readonly string[]) {
  let missing = await missingCommits(repo, commits);
  if (!missing.length) return;
  try {
    await gitExec(['fetch', '--progress', '--no-tags', remote], repo, networkOpts(FETCH_TIMEOUT_MS));
    missing = await missingCommits(repo, missing);
    // A commit on a branch the remote has since deleted may still be fetched by its id.
    if (missing.length)
      await gitExec(
        ['fetch', '--progress', '--no-tags', '--no-write-fetch-head', remote, ...missing],
        repo,
        networkOpts(FETCH_TIMEOUT_MS),
      );
  } catch {
    throw new Error('MIGRATION_REPOSITORY_UNAVAILABLE');
  }
  if ((await missingCommits(repo, missing)).length)
    throw new Error('MIGRATION_REPOSITORY_UNAVAILABLE');
}

/** Adds the bundle's objects to `repo` under the migration ref; the caller deletes the ref. */
async function fetchBundle(repo: string, directory: string, ref: string) {
  await gitExec(
    [
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      path.join(directory, 'repository.bundle'),
      `${ref}:${ref}`,
    ],
    repo,
  );
}

async function includeParent(checkout: string, parts: readonly string[]): Promise<string | null> {
  let directory = checkout;
  for (const part of parts) {
    directory = path.join(directory, part);
    await fs.mkdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const stat = await fs.lstat(directory, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const resolved = await fs.realpath(directory);
    if (resolved === checkout || !isRealPathWithinRoot(resolved, checkout)) return null;
    const resolvedStat = await fs.stat(resolved, { bigint: true });
    if (stat.ino === 0n || stat.dev === 0n || stat.dev !== resolvedStat.dev || stat.ino !== resolvedStat.ino) return null;
    directory = resolved;
  }
  return directory;
}

async function restoreIncludedFiles(snapshot: ChangesOnlySnapshot, staging: string, checkout: string) {
  const entries = Object.entries(snapshot.archive.files).filter(([, entry]) => entry.kind !== 'directory');
  if (!entries.length) return;
  checkout = await fs.realpath(checkout);
  const trees = await Promise.all([
    snapshotTreePaths(checkout, snapshot.git.indexTree),
    snapshotTreePaths(checkout, snapshot.gitMove.tree),
  ]);
  const fold = (name: string) => name.normalize('NFC').toLowerCase();
  const protectedFiles = new Set<string>();
  const protectedDirs = new Set<string>();
  for (const tree of trees) {
    for (const name of tree) {
      const file = fold(name);
      protectedFiles.add(file);
      for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1))
        protectedDirs.add(file.slice(0, end));
    }
  }

  for (const [name, entry] of entries) {
    const file = fold(name);
    if (protectedDirs.has(file)) continue;
    let end = file.length;
    while (end > 0 && !protectedFiles.has(file.slice(0, end)))
      end = file.lastIndexOf('/', end - 1);
    if (end > 0) continue;

    const parts = name.split('/');
    const parent = await includeParent(checkout, parts.slice(0, -1));
    if (parent === null) continue;
    const destination = path.join(parent, parts[parts.length - 1]);
    try {
      if (entry.kind === 'link') await fs.symlink(entry.hash, destination);
      else await fs.copyFile(path.join(staging, ...parts), destination, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/**
 * Lays the moved files over a checkout of the source HEAD: the working files, then the staged
 * state, then the ignored files that came along. Untracked files stay untracked.
 */
async function overlay(
  snapshot: ChangesOnlySnapshot,
  directory: string,
  checkout: string,
) {
  // `--reset` with `-u` replaces working files without refusing over local differences.
  await gitExec(['read-tree', '-u', '--reset', snapshot.gitMove.tree], checkout);
  await gitExec(['read-tree', snapshot.git.indexTree], checkout);
  const staging = path.join(directory, 'include');
  await fs.mkdir(staging, { mode: 0o700 });
  try {
    await extractWorkspaceArchive(
      snapshot,
      directory,
      staging,
      // The archive holds only the ignored files; the tree accounts for the rest.
      snapshot.unpackedBytes,
    );
    await restoreIncludedFiles(snapshot, staging, checkout);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

/** Points the branch at the remote branch the source branch tracked, when this repository has it. */
async function trackUpstream(checkout: string, branch: string, remote: string, upstream?: string) {
  if (!upstream) return;
  const tracking = `refs/remotes/${remote}/${upstream}`;
  const known = await gitExec(['rev-parse', '--verify', '--quiet', tracking], checkout).then(
    () => true,
    () => false,
  );
  if (known)
    await gitExec(['branch', `--set-upstream-to=${remote}/${upstream}`, branch], checkout).catch(
      () => undefined,
    );
}

/** A worktree name from the source branch (`cindy/fix-login` → `fix-login`), or '' to generate one. */
export function worktreeNameFor(headRef: string | null): string {
  const branch = headRef?.slice('refs/heads/'.length) ?? '';
  const [prefix, name, ...rest] = branch.split('/');
  if (rest.length || !name || !(MANAGED_WORKTREE_BRANCH_PREFIXES as readonly string[]).includes(prefix))
    return '';
  return validateWorktreeName(name) ? '' : name;
}

/**
 * Deletes the branch of a move's worktree that was removed unused. Its commits are still on the source
 * computer. Git refuses while any worktree still has the branch checked out.
 */
export async function deleteMoveBranch(root: string, branch: string): Promise<void> {
  await gitExec(['branch', '-D', branch], root);
}

export interface ExistingRepositoryPlacement {
  root: string;
  remote: string;
}

/**
 * Restores into a new worktree of the user's existing repository. `createWorktree` is passed in so
 * tests (and the caller's ownership checks) control it; it returns the worktree folder and branch.
 */
export async function restoreIntoRepository(
  snapshot: PortableWorkspace,
  directory: string,
  repository: ExistingRepositoryPlacement,
  createWorktree: (baseRepo: string, name: string, head: string) => Promise<{ path: string; branch: string }>,
): Promise<{ path: string; branch: string }> {
  assertGitMove(snapshot);
  const git = snapshot.git;
  await ensureCommits(repository.root, repository.remote, snapshot.gitMove.prerequisites);
  await fetchBundle(repository.root, directory, git.ref);
  try {
    const worktree = await createWorktree(repository.root, worktreeNameFor(git.headRef), git.head);
    await overlay(snapshot, directory, worktree.path);
    await trackUpstream(worktree.path, worktree.branch, repository.remote, snapshot.gitMove.upstream);
    return worktree;
  } finally {
    // The worktree's index and branch keep what it needs; never leave migration refs behind.
    await gitExec(['update-ref', '-d', git.ref], repository.root).catch(() => undefined);
  }
}

/**
 * Clones the repository into `target` (a new empty folder) and restores the task there, on the
 * source branch. A failed attempt leaves the target empty for another restore.
 */
export async function restoreByCloning(
  snapshot: PortableWorkspace,
  directory: string,
  target: string,
): Promise<void> {
  assertGitMove(snapshot);
  const git = snapshot.git;
  if ((await fs.readdir(target)).length) throw new Error('MIGRATION_TARGET_NOT_EMPTY');
  try {
    await gitExec(
      ['-c', 'core.hooksPath=', 'clone', '--progress', '--no-checkout', '--', snapshot.gitMove.url, target],
      path.dirname(target),
      networkOpts(CLONE_TIMEOUT_MS),
    ).catch(() => {
      throw new Error('MIGRATION_REPOSITORY_UNAVAILABLE');
    });
    await ensureCommits(target, 'origin', snapshot.gitMove.prerequisites);
    await fetchBundle(target, directory, git.ref);
    if (git.headRef) {
      await gitExec(['check-ref-format', git.headRef], target);
      await gitExec(['update-ref', git.headRef, git.head], target);
      await gitExec(['symbolic-ref', 'HEAD', git.headRef], target);
    } else await gitExec(['update-ref', '--no-deref', 'HEAD', git.head], target);
    await overlay(snapshot, directory, target);
    if (git.headRef)
      await trackUpstream(target, git.headRef.slice('refs/heads/'.length), 'origin', snapshot.gitMove.upstream);
    await gitExec(['update-ref', '-d', git.ref], target).catch(() => undefined);
  } catch (error) {
    for (const entry of await fs.readdir(target).catch(() => []))
      await fs.rm(path.join(target, entry), { recursive: true, force: true });
    throw error;
  }
}
