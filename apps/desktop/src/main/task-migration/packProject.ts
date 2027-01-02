import fs from 'node:fs/promises';
import path from 'node:path';
import { TASK_MIGRATION_MAX_FILES } from '@cindy/device-link';
import { readWorktreeHeadRef } from '../worktree/contentSnapshot';
import { gitExec } from '../worktree/gitExec';
import { GIT_LISTING_MAX_BUFFER } from '../worktree/gitOutputLimits';
import { snapshotGitMove, sourceRemote } from './gitMove';
import { MAX_LISTED_FOLDERS, type ProjectLeft, type RepositoryFacts } from './leftBehindCore';
import { packingMayRecover } from './moveRetryCore';
import type { SkippedEntry } from './portableEntries';
import {
  estimateWorkspace,
  managedWorktreeExclusions,
  packWorkspace,
  snapshotWorkspace,
  type PackingOptions,
  type PortableWorkspace,
} from './workspace';

const REBUILDABLE_NAMES = new Set([
  'node_modules', 'bower_components', '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache',
  '.gradle', '.next', '.nuxt', '.turbo', '.parcel-cache', 'Pods', 'DerivedData',
]);

export interface ProjectLoad {
  changesOnly: boolean;
  history: boolean;
  files?: 'essential' | 'none';
  leaveChanging?: boolean;
}

export interface PackedProject {
  snapshot: PortableWorkspace;
  skipped: SkippedEntry[];
  left?: ProjectLeft;
}

const isFolder = (root: string) =>
  fs.stat(root).then((stat) => stat.isDirectory(), () => false);

export async function rebuildableFolders(root: string, check: () => void): Promise<string[]> {
  root = await fs.realpath(root);
  const found = new Set<string>();
  const ignored = await gitExec(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    root,
    { maxBuffer: GIT_LISTING_MAX_BUFFER },
  ).catch(() => null);
  for (const entry of ignored?.stdout.split('\0') ?? []) {
    const folder = path.normalize(entry.replace(/\/+$/, ''));
    if (entry.endsWith('/') && folder !== '.' && !folder.startsWith('..')) found.add(folder);
  }
  const pending = [''];
  while (pending.length) {
    check();
    const folder = pending.pop()!;
    const entries = await fs.readdir(path.join(root, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git') continue;
      const relative = path.join(folder, entry.name);
      if (found.has(relative)) continue;
      if (REBUILDABLE_NAMES.has(entry.name)) found.add(relative);
      else pending.push(relative);
    }
  }
  return [...found].sort();
}

async function repositoryFacts(root: string): Promise<RepositoryFacts | undefined> {
  const read = (args: string[]) =>
    gitExec(args, root, { extraEnv: { LC_ALL: 'C' } }).then((result) => result.stdout.trim(), () => '');
  const top = await read(['rev-parse', '--show-toplevel']);
  if (!top) return undefined;
  const [remote, headRef, commit, unpushed, inside] = await Promise.all([
    sourceRemote(top).catch(() => null),
    readWorktreeHeadRef(root).catch(() => null),
    read(['rev-parse', '--verify', 'HEAD']),
    read(['rev-list', '--count', 'HEAD', '--not', '--remotes']),
    Promise.all([fs.realpath(top), fs.realpath(root)]).then(([from, to]) => path.relative(from, to), () => ''),
  ]);
  return {
    ...(remote ? { url: remote.url } : {}),
    ...(headRef ? { branch: headRef.replace(/^refs\/heads\//, '') } : {}),
    ...(commit ? { commit } : {}),
    ...(inside ? { folder: inside.split(path.sep).join('/') } : {}),
    ...(Number(unpushed) ? { unpushed: Number(unpushed) } : {}),
  };
}

export async function estimateProject(
  root: string,
  check: () => void,
): Promise<{ fileCount: number; bytes: number; leaves?: 'rebuildable' | 'files' }> {
  if (!(await isFolder(root))) return { fileCount: 0, bytes: 0, leaves: 'files' };
  const count = (exclude: readonly string[]) =>
    estimateWorkspace(root, check, TASK_MIGRATION_MAX_FILES, { exclude, leniency: 'unreadable' }).catch(
      (error: unknown) => {
        check();
        if (error instanceof Error && error.message === 'MIGRATION_TOO_MANY_FILES') return null;
        throw error;
      },
    );
  const everything = await count([]);
  if (everything) return everything;
  const essential = await count(await rebuildableFolders(root, check));
  return essential ? { ...essential, leaves: 'rebuildable' } : { fileCount: 0, bytes: 0, leaves: 'files' };
}

export async function packProject(
  root: string,
  directory: string,
  id: string,
  load: ProjectLoad,
  ports: { assertCurrent(): void; packingLess(step: string, error: unknown): void },
): Promise<PackedProject> {
  const attempt = async <T>(step: string, pack: () => Promise<T>): Promise<T | null> => {
    try {
      return await pack();
    } catch (error) {
      ports.assertCurrent();
      if (!load.leaveChanging && packingMayRecover(error)) throw error;
      ports.packingLess(step, error);
      await fs.rm(path.join(directory, 'repository.bundle'), { force: true });
      return null;
    }
  };
  const fits = async (exclude: readonly string[]): Promise<boolean> => {
    const size = await estimateWorkspace(root, ports.assertCurrent, TASK_MIGRATION_MAX_FILES, {
      exclude,
      leniency: 'unreadable',
    }).catch((error: unknown) => {
      ports.assertCurrent();
      if (error instanceof Error && error.message === 'MIGRATION_TOO_MANY_FILES') return null;
      throw error;
    });
    if (!size) return false;
    const space = await fs.statfs(directory);
    return size.bytes * 1.1 <= space.bavail * space.bsize;
  };
  const describe = (left: Omit<ProjectLeft, 'folder'>): ProjectLeft | undefined =>
    Object.keys(left).length ? { folder: root, ...left } : undefined;

  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const present = await isFolder(root);
  if (present && load.files !== 'none') {
    if (load.changesOnly && !load.files) {
      const moved = await attempt('changes', () => snapshotGitMove(root, directory, id));
      if (moved) {
        const { skipped, ...snapshot } = moved;
        return { snapshot, skipped };
      }
    }
    const options: PackingOptions = { leniency: load.leaveChanging ? 'changing' : 'unreadable' };
    for (const scope of load.files ? (['essential'] as const) : (['everything', 'essential'] as const)) {
      const exclude = scope === 'essential' ? await rebuildableFolders(root, ports.assertCurrent) : [];
      if (!(await attempt('size', () => fits(exclude)))) continue;
      const without = exclude.length
        ? {
            files: 'rebuildable' as const,
            rebuildable: {
              total: exclude.length,
              folders: exclude.slice(0, MAX_LISTED_FOLDERS).map((folder) => folder.split(path.sep).join('/')),
            },
          }
        : {};
      if (load.history) {
        const whole = await attempt('history', () =>
          snapshotWorkspace(root, directory, id, { ...options, exclude }));
        if (whole) {
          const { skipped, ...snapshot } = whole;
          return { snapshot, skipped, left: describe(without) };
        }
      }
      const files = await attempt('files', async () =>
        packWorkspace(
          root,
          directory,
          id,
          [...(await managedWorktreeExclusions(root).catch(() => [])), ...exclude],
          options.leniency,
        ));
      if (files) {
        const { skipped: entries, ...packed } = files;
        const skipped = entries.filter((entry) => path.posix.basename(entry.path) !== '.git');
        const repository = await repositoryFacts(root);
        return {
          snapshot: { version: 1, ...packed },
          skipped,
          left: describe({ ...without, ...(repository ? { repository } : {}) }),
        };
      }
    }
  }
  const empty = path.join(directory, 'empty');
  await fs.rm(empty, { recursive: true, force: true });
  await fs.mkdir(empty, { mode: 0o700 });
  const { skipped, ...packed } = await packWorkspace(empty, directory, id, []);
  const repository = present ? await repositoryFacts(root) : undefined;
  return {
    snapshot: { version: 1, ...packed },
    skipped,
    left: { folder: root, files: 'all', ...(repository ? { repository } : {}) },
  };
}
