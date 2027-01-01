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

export interface GitMove {
  url: string;
  prerequisites: string[];
  tree: string;
  upstream?: string;
}

const OBJECT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const SCP_LIKE = /^(?:([^@/\s]+)@)?([^:/\s]{2,}):(?!\/\/)(.+)$/;
const NETWORK_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' };
const FETCH_TIMEOUT_MS = 10 * 60_000;
const CLONE_TIMEOUT_MS = 20 * 60_000;
const NETWORK_IDLE_MS = 2 * 60_000;

export function portableRemoteUrl(raw: string): string | null {
  if (HAS_SCHEME.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!url.hostname || !['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null;
    if (url.search || url.hash) return null;
    if (url.protocol === 'https:' || url.protocol === 'http:') url.username = '';
    url.password = '';
    return url.toString();
  }
  return SCP_LIKE.test(raw) ? raw : null;
}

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

export async function sourceRemote(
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
  const url = portableRemoteUrl(await config(`remote.${name}.url`));
  if (!url) return null;
  const merge = tracked === name && branch ? await config(`branch.${branch}.merge`) : '';
  return {
    name,
    url,
    ...(merge.startsWith('refs/heads/') ? { upstream: merge.slice('refs/heads/'.length) } : {}),
  };
}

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
      ...(await gitExec(base ? ['diff', '--name-only', '-z', base] : ['ls-files', '-z'], root, listing))
        .stdout.split('\0'),
      ...(await gitExec(['ls-files', '--others', '--exclude-standard', '-z'], root, listing)).stdout
        .split('\0'),
    ].filter(Boolean),
  );
  return { commits, changed };
}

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
  const untracked = await gitExec(['ls-files', '--others', '--exclude-standard', '-z'], root, listing);
  if (untracked.stdout.split('\0').some((entry) => entry.endsWith('/'))) return null;
  const remote = await sourceRemote(root);
  if (!remote) return null;
  const known = await gitExec(
    ['for-each-ref', '--count=1', '--format=%(refname)', `refs/remotes/${remote.name}/`],
    root,
  );
  if (!known.stdout.trim()) return null;
  check();
  const changes = await localChanges(root, remote.name, check);
  if (await anyFiltered(root, changes.changed)) return null;
  return { root, remote, ...changes };
}

async function anyFiltered(root: string, paths: Iterable<string>): Promise<boolean> {
  const input = [...paths].map((file) => file + '\0').join('');
  if (!input) return false;
  const { stdout } = await gitExec(['check-attr', '-z', '--stdin', 'filter'], root, { ...listing, input });
  const fields = stdout.split('\0');
  for (let value = 2; value < fields.length; value += 3)
    if (!['unspecified', 'unset', 'set'].includes(fields[value])) return true;
  return false;
}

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
    bytes += await fs.lstat(path.join(root, file), { bigint: true }).then(
      (stat) => (stat.isFile() ? Number(stat.size) : 0),
      () => 0,
    );
  }
  return { fileCount: changed.size, bytes, commits };
}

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
    await gitExec(['update-ref', '-d', ref], root);
  }
  if (prerequisites.some((commit) => !OBJECT_ID.test(commit)))
    throw new Error('MIGRATION_INVALID_BUNDLE');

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
  disableAutoMaintenance: true,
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

async function ensureCommits(repo: string, remote: string, commits: readonly string[]) {
  let missing = await missingCommits(repo, commits);
  if (!missing.length) return;
  try {
    await gitExec(['fetch', '--progress', '--no-tags', remote], repo, networkOpts(FETCH_TIMEOUT_MS));
    missing = await missingCommits(repo, missing);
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
    { disableAutoMaintenance: true },
  );
}

async function includeParent(checkout: string, parts: readonly string[], root: string): Promise<string | null> {
  let directory = checkout;
  let physical = root;
  for (const part of parts) {
    directory = path.join(directory, part);
    await fs.mkdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const stat = await fs.lstat(directory, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const resolved = await fs.realpath(path.join(physical, part));
    if (resolved === root || !isRealPathWithinRoot(resolved, root)) return null;
    const resolvedStat = await fs.stat(resolved, { bigint: true });
    if (stat.ino === 0n || stat.dev === 0n || stat.dev !== resolvedStat.dev || stat.ino !== resolvedStat.ino) return null;
    physical = resolved;
    if (checkout === root) directory = resolved;
  }
  return directory;
}

async function restoreIncludedFiles(snapshot: ChangesOnlySnapshot, staging: string, checkout: string, projectDirectory?: string) {
  const entries = Object.entries(snapshot.archive.files).filter(([, entry]) => entry.kind !== 'directory');
  if (!entries.length) return;
  const root = await fs.realpath(projectDirectory ?? checkout);
  if (projectDirectory) {
    const anchor = await fs.stat(checkout, { bigint: true });
    const actual = await fs.stat(root, { bigint: true });
    if (!anchor.ino || anchor.dev !== actual.dev || anchor.ino !== actual.ino) throw new Error('MIGRATION_TARGET_UNKNOWN');
  } else checkout = root;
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
    const parent = await includeParent(checkout, parts.slice(0, -1), root);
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

async function overlay(
  snapshot: ChangesOnlySnapshot,
  directory: string,
  checkout: string,
  projectDirectory?: string,
) {
  await gitExec(['read-tree', '-u', '--reset', snapshot.gitMove.tree], checkout);
  await gitExec(['read-tree', snapshot.git.indexTree], checkout);
  const staging = path.join(directory, 'include');
  await fs.mkdir(staging, { mode: 0o700 });
  try {
    await extractWorkspaceArchive(
      snapshot,
      directory,
      staging,
      snapshot.unpackedBytes,
    );
    await restoreIncludedFiles(snapshot, staging, checkout, projectDirectory);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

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

export function worktreeNameFor(headRef: string | null): string {
  const branch = headRef?.slice('refs/heads/'.length) ?? '';
  const [prefix, name, ...rest] = branch.split('/');
  if (rest.length || !name || !(MANAGED_WORKTREE_BRANCH_PREFIXES as readonly string[]).includes(prefix))
    return '';
  return validateWorktreeName(name) ? '' : name;
}

export async function deleteMoveBranch(root: string, branch: string): Promise<void> {
  await gitExec(['branch', '-D', branch], root);
}

export interface ExistingRepositoryPlacement {
  root: string;
  remote: string;
}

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
    await gitExec(['update-ref', '-d', git.ref], repository.root).catch(() => undefined);
  }
}

export async function restoreByCloning(
  snapshot: PortableWorkspace,
  directory: string,
  target: string,
  options?: { projectDirectory: string },
): Promise<void> {
  assertGitMove(snapshot);
  const git = snapshot.git;
  if ((await fs.readdir(target)).length) throw new Error('MIGRATION_TARGET_NOT_EMPTY');
  try {
    await gitExec(
      ['-c', 'core.hooksPath=', 'clone', '--progress', '--no-checkout', '--', snapshot.gitMove.url, options?.projectDirectory ? '.' : target],
      options?.projectDirectory ? target : path.dirname(target),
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
    await overlay(snapshot, directory, target, options?.projectDirectory);
    if (git.headRef)
      await trackUpstream(target, git.headRef.slice('refs/heads/'.length), 'origin', snapshot.gitMove.upstream);
    await gitExec(['update-ref', '-d', git.ref], target).catch(() => undefined);
  } catch (error) {
    if (options?.projectDirectory) throw error;
    for (const entry of await fs.readdir(target).catch(() => []))
      await fs.rm(path.join(target, entry), { recursive: true, force: true });
    throw error;
  }
}
