import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FileDiff, ReviewFileDiffData, ReviewFileDiffRequest, ReviewScope, ReviewStatus } from '../../shared/gitReviewWire.js';
import { mapWithConcurrency } from './cappedDiff.js';
import type { GitReviewDeps } from './types.js';

export const GUEST_REVIEW_NOTES = {
  shared: 'Desktop and Host decide with this one filter which changes a shared task guest sees. Each side passes in the places it keeps back and its own path rules.',
  place: 'A change is judged by its name in the repository and by where that name really leads. A renamed file counts under both names. Anything that cannot be resolved is left out.',
  links: 'A link inside the repository that leads out of it is shown only when the link itself is what git compares, so its target is a file or is missing. Files below a linked folder, and links to folders, are left out. On Windows every place outside the repository is left out.',
  gitOnly: 'A staged or deleted change is read from git, not from disk. With showsGitOnlyChanges it is shown even when its folder now leads elsewhere; without it the place on disk decides. Places kept back stay hidden either way.',
} as const;

type ReviewedFile = Pick<FileDiff, 'path' | 'oldPath'>;
type ReviewedRequest = Pick<ReviewFileDiffRequest, 'path' | 'oldPath'>;

export interface GuestReviewScopeDirPorts {
  readonly platform?: NodeJS.Platform;
  resolveRealPath(dir: string): Promise<string>;
  resolveProfileDirs(): Promise<readonly string[]>;
  isProfileWorkspaceDir(profile: string, dir: string): boolean;
}

function isStrictSubdir(paths: typeof path.posix, root: string, candidate: string): boolean {
  const rel = paths.relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
}

export async function resolveGuestReviewScopeDir(
  scope: Pick<ReviewScope, 'workingDir' | 'source'> & { repoRoot: string },
  realRepoRoot: string,
  ports: GuestReviewScopeDirPorts,
): Promise<string> {
  const fallback = scope.workingDir ?? scope.repoRoot;
  if (!scope.workingDir || (scope.source !== 'workingDir' && scope.source !== 'telemetry')) {
    return fallback;
  }
  const task = await ports.resolveRealPath(scope.workingDir);
  const paths = (ports.platform ?? process.platform) === 'win32' ? path.win32 : path.posix;
  if (!isStrictSubdir(paths, realRepoRoot, task)) return fallback;
  const profiles = await ports.resolveProfileDirs();
  return profiles.some(profile => ports.isProfileWorkspaceDir(profile, realRepoRoot)) ? realRepoRoot : fallback;
}

export interface GuestReviewPorts {
  openPlaces(scope: ReviewScope & { repoRoot: string }): Promise<{ readonly repoRoot: string; hides(file: string): boolean }>;
  resolveRealTarget(file: string): Promise<string>;
  matchInsidePaths(roots: readonly string[]): (file: string) => boolean;
  readonly showsGitOnlyChanges: boolean;
}

export interface GuestReviewVisibility {
  allowsPath(relPath: string, gitOnly?: boolean): Promise<boolean>;
  allowsFile(file: ReviewedFile, gitOnly?: boolean): Promise<boolean>;
}

export async function createGuestReviewVisibility(scope: ReviewScope, ports: GuestReviewPorts): Promise<GuestReviewVisibility> {
  const { repoRoot: requested } = scope;
  if (!requested || scope.source === 'remote') return { allowsPath: async () => true, allowsFile: async () => true };
  const { resolveRealTarget, matchInsidePaths } = ports;
  const { repoRoot, hides } = await ports.openPlaces({ ...scope, repoRoot: requested });
  const inRepo = matchInsidePaths([repoRoot]);
  const cache = new Map<string, Promise<boolean>>();

  async function judge(relPath: string, gitOnly: boolean): Promise<boolean> {
    if (!relPath || relPath.includes('\0')) return false;
    const place = path.resolve(repoRoot, process.platform === 'win32' ? relPath.replace(/\\/g, '/') : relPath);
    if (!inRepo(place) || matchInsidePaths([place])(repoRoot) || hides(place)) return false;
    try {
      const real = await resolveRealTarget(place);
      if (hides(real)) return false;
      if (gitOnly || inRepo(real)) return true;
      if (process.platform === 'win32' || !inRepo(await resolveRealTarget(path.dirname(place)))) return false;
      if (!(await lstat(place)).isSymbolicLink()) return false;
      return await stat(real).then(target => target.isFile(), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
    } catch {
      return false;
    }
  }

  function allowsPath(relPath: string, gitOnly = false): Promise<boolean> {
    const fromGit = gitOnly && ports.showsGitOnlyChanges;
    const key = `${fromGit}:${relPath}`;
    let pending = cache.get(key);
    if (!pending) cache.set(key, pending = judge(relPath, fromGit));
    return pending;
  }

  return {
    allowsPath,
    allowsFile: async (file, gitOnly) => await allowsPath(file.path, gitOnly) && (!file.oldPath || await allowsPath(file.oldPath, gitOnly)),
  };
}

export function recountReviewStatus(status: ReviewStatus): ReviewStatus {
  status.stagedCount = status.files.filter(file => file.sources.includes('staged')).length;
  status.unstagedCount = status.files.filter(file => file.sources.includes('unstaged')).length;
  status.untrackedCount = status.files.filter(file => file.isUntracked).length;
  status.unmergedCount = status.files.filter(file => file.isUnmerged).length;
  status.dirty = status.stagedCount + status.unstagedCount > 0;
  return status;
}

export async function filterGuestReviewStatus(status: ReviewStatus, visibility: GuestReviewVisibility): Promise<ReviewStatus> {
  const shown = await mapWithConcurrency(status.files, 16, file =>
    visibility.allowsFile(file, !file.sources.includes('unstaged') || file.worktreeStatus === 'deleted'));
  status.files = status.files.filter((_file, index) => shown[index]);
  return recountReviewStatus(status);
}

export function canGuestReadReviewFileDiff(request: ReviewedRequest, visibility: GuestReviewVisibility, gitOnly?: boolean): Promise<boolean> {
  return visibility.allowsFile({ path: request.path, oldPath: request.oldPath ?? null }, gitOnly);
}

export async function filterGuestReviewFileDiff(
  result: ReviewFileDiffData, request: ReviewedRequest, visibility: GuestReviewVisibility,
): Promise<ReviewFileDiffData> {
  if (!result.diff) return result;
  const gitOnly = result.diff.source !== 'unstaged' || result.diff.status === 'deleted';
  const shown = await visibility.allowsFile(result.diff, gitOnly) && await canGuestReadReviewFileDiff(request, visibility, gitOnly);
  return shown ? result : { ...result, diff: null };
}

export function createGuestReview(ports: GuestReviewPorts) {
  const open = (scope: ReviewScope) => createGuestReviewVisibility(scope, ports);
  return {
    guardReads: (deps: GitReviewDeps): GitReviewDeps => ({
      ...deps,
      async readStatus(scope) {
        const status = await deps.readStatus(scope);
        return filterGuestReviewStatus(status, await open(status.scope));
      },
    }),
    filterFileDiff: async (result: ReviewFileDiffData, request: ReviewedRequest) =>
      result.diff ? filterGuestReviewFileDiff(result, request, await open(result.scope)) : result,
  };
}
