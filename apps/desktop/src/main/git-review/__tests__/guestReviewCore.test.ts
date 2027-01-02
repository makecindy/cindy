import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileDiff, FileStatus, ReviewFileDiffData, ReviewScope, ReviewStatus } from '../../../shared/gitReviewWire.js';
import { matchInsidePaths, resolveRealTarget } from '../../device-link/deviceProfileBoundary.js';
import {
  createGuestReview, createGuestReviewVisibility, filterGuestReviewFileDiff, filterGuestReviewStatus,
  resolveGuestReviewScopeDir, type GuestReviewPorts,
} from '../guestReviewCore.js';
import type { GitReviewDeps } from '../types.js';

const WINDOWS = process.platform === 'win32';
let base = '';
let scope: ReviewScope;

const ports = (showsGitOnlyChanges: boolean): GuestReviewPorts => ({
  openPlaces: async ({ repoRoot }) => ({ repoRoot, hides: matchInsidePaths([path.join(base, 'kept'), path.join(repoRoot, 'private')]) }),
  resolveRealTarget, matchInsidePaths, showsGitOnlyChanges,
});
const changed = (name: string, more: Partial<FileStatus> = {}): FileStatus => ({
  path: name, oldPath: null, indexStatus: null, worktreeStatus: 'modified', isUntracked: false, isUnmerged: false,
  isSubmodule: false, sources: ['unstaged'], rawXY: '.M', ...more,
});
const untracked = { worktreeStatus: null, isUntracked: true, rawXY: '??' };
const staged = { indexStatus: 'modified', worktreeStatus: null, sources: ['staged'], rawXY: 'M.' } as Partial<FileStatus>;
const link = (target: string, name: string, type: 'dir' | 'file' = 'dir') =>
  fs.symlink(path.join(base, target), path.join(base, 'repo', name), type === 'dir' && WINDOWS ? 'junction' : type);

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'guest-review-core-')));
  for (const folder of ['repo/src', 'repo/private', 'outside', 'kept']) {
    await fs.mkdir(path.join(base, folder), { recursive: true });
    await fs.writeFile(path.join(base, folder, 'note.txt'), 'text');
  }
  for (const [target, name] of [['outside', 'away'], ['kept', 'held'], ['repo/src', 'inside']] as const) await link(target, name);
  scope = { sessionId: 's1', repoRoot: path.join(base, 'repo'), workingDir: path.join(base, 'repo'), source: 'workingDir' } as ReviewScope;
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

describe.each([['desktop', true], ['Host', false]] as const)('guest review filter with the %s rules', (_side, showsGitOnlyChanges) => {
  const open = () => createGuestReviewVisibility(scope, ports(showsGitOnlyChanges));

  it('keeps a change only when every name of it leads to a place the guest can reach, and recounts', async () => {
    const files = [
      changed('src/note.txt'), changed('inside/note.txt', untracked), changed('src/both.txt', { ...staged, sources: ['staged', 'unstaged'], isUnmerged: true }),
      changed('src/new.txt', { ...staged, oldPath: 'private/old.txt' }), changed('private/new.txt', { ...staged, oldPath: 'src/old.txt' }),
      changed('src/moved.txt', { ...staged, oldPath: 'src/old.txt' }),
      changed('private/note.txt'), changed('held', untracked), changed('held/gone.txt', { worktreeStatus: 'deleted' }),
      changed('away', untracked), changed('away/note.txt'), changed('away/new.txt', untracked),
    ];
    const seen = await filterGuestReviewStatus({ scope, files } as ReviewStatus, await open());
    expect(seen.files.map(file => file.path)).toEqual(['src/note.txt', 'inside/note.txt', 'src/both.txt', 'src/moved.txt']);
    expect(seen).toMatchObject({ stagedCount: 2, unstagedCount: 3, untrackedCount: 1, unmergedCount: 1, dirty: true });
    const none = await filterGuestReviewStatus({ scope, files: [changed('private/note.txt')], dirty: true } as ReviewStatus, await open());
    expect(none).toMatchObject({ files: [], stagedCount: 0, unstagedCount: 0, untrackedCount: 0, unmergedCount: 0, dirty: false });
  });

  it('shows changes read from git below a folder that now leads elsewhere only where the side allows it', async () => {
    const files = [changed('away/gone.txt', { worktreeStatus: 'deleted' }), changed('away/note.txt', staged)];
    const seen = await filterGuestReviewStatus({ scope, files } as ReviewStatus, await open());
    expect(seen.files.map(file => file.path)).toEqual(showsGitOnlyChanges ? ['away/gone.txt', 'away/note.txt'] : []);
  });

  it('checks both the requested file and the answered file of a diff', async () => {
    const visibility = await open();
    const ask = async (request: string, answered: string, oldPath: string | null = null) => {
      const diff = { path: answered, oldPath, source: 'unstaged', status: 'modified' } as FileDiff;
      const { diff: seen } = await filterGuestReviewFileDiff({ scope, diff } as ReviewFileDiffData, { path: request }, visibility);
      return seen !== null;
    };
    expect(await ask('src/note.txt', 'src/note.txt')).toBe(true);
    expect(await ask('private/note.txt', 'src/note.txt')).toBe(false);
    expect(await ask('src/note.txt', 'private/note.txt')).toBe(false);
    expect(await ask('src/note.txt', 'src/note.txt', 'private/old.txt')).toBe(false);
    const request = { path: 'src/note.txt', oldPath: 'private/old.txt' };
    const result = { scope, diff: { path: 'src/note.txt', oldPath: null, source: 'unstaged', status: 'modified' } } as ReviewFileDiffData;
    expect((await filterGuestReviewFileDiff(result, request, visibility)).diff).toBeNull();
  });

  it('refuses names that are not files of the repository', async () => {
    const visibility = await open();
    for (const name of ['', '.', '..', '../outside/note.txt', 'src/../..', 'src\0/note.txt']) expect(await visibility.allowsPath(name), JSON.stringify(name)).toBe(false);
    for (const name of ['', '.', '../outside/note.txt']) expect(await visibility.allowsPath(name, true), JSON.stringify(name)).toBe(false);
  });

  it.skipIf(WINDOWS)('shows a link that leads out of the repository only when git compares the link itself', async () => {
    for (const [target, name] of [['outside/note.txt', 'file'], ['outside/missing.txt', 'dangling'], ['kept/note.txt', 'keptfile']] as const) await link(target, name, 'file');
    const visibility = await open();
    const seen = await Promise.all(['file', 'dangling', 'keptfile', 'away'].map(name => visibility.allowsPath(name)));
    expect(seen).toEqual([true, true, false, false]);
  });
});

it('leaves remote reviews and folders without a repository to the computer that reads them', async () => {
  for (const other of [{ ...scope, repoRoot: null }, { ...scope, source: 'remote' }] as ReviewScope[]) {
    expect(await (await createGuestReviewVisibility(other, ports(true))).allowsPath('private/note.txt')).toBe(true);
  }
});

it('reads through the given dependencies each time and filters what they return', async () => {
  const deps = { readStatus: async () => ({ scope, files: [changed('src/note.txt'), changed('private/note.txt')] }) } as unknown as GitReviewDeps;
  const review = createGuestReview(ports(true));
  const guarded = review.guardReads(deps);
  expect((await guarded.readStatus(scope)).files.map(file => file.path)).toEqual(['src/note.txt']);
  deps.readStatus = async () => ({ scope, files: [changed('private/note.txt')] }) as unknown as ReviewStatus;
  expect((await guarded.readStatus(scope)).files).toEqual([]);
  expect((await review.filterFileDiff({ scope, diff: null } as ReviewFileDiffData, { path: 'private/note.txt' })).diff).toBeNull();
});

describe('resolveGuestReviewScopeDir', () => {
  const profileDir = 'C:\\Users\\alice\\AppData\\Roaming\\CindyGlobal';
  const managedRoot = (owner: string) => `${profileDir}\\owners\\${owner}\\dialogues\\2026-12-27\\shared`;
  const isOwnerAManagedWorkspace = (profile: string, dir: string) =>
    profile === profileDir && dir.startsWith(`${profileDir}\\owners\\owner-a\\dialogues\\`);

  it.each(['workingDir', 'telemetry'] as const)('widens to real repoRoot on Windows for a managed workspace subdirectory (%s)', async (source) => {
    const repoRoot = managedRoot('owner-a');
    const workingDir = `${repoRoot}\\task`;
    const resolveRealPath = vi.fn(async (dir: string) => dir);
    const resolveProfileDirs = vi.fn(async () => ['C:\\OtherProfile', profileDir]);
    const isProfileWorkspaceDir = vi.fn(isOwnerAManagedWorkspace);

    const resolved = await resolveGuestReviewScopeDir({ repoRoot, workingDir, source }, repoRoot, {
      platform: 'win32', resolveRealPath, resolveProfileDirs, isProfileWorkspaceDir,
    });

    expect(resolved).toBe(repoRoot);
    expect(resolveRealPath).toHaveBeenCalledWith(workingDir);
    expect(resolveProfileDirs).toHaveBeenCalledTimes(1);
    expect(isProfileWorkspaceDir).toHaveBeenCalledWith(profileDir, repoRoot);
  });

  it('keeps workingDir on Windows when the repository is not a managed workspace', async () => {
    const repoRoot = 'C:\\Users\\alice\\code\\repo';
    const workingDir = `${repoRoot}\\task`;
    const resolveRealPath = vi.fn(async (dir: string) => dir);
    const resolveProfileDirs = vi.fn(async () => [profileDir]);
    const isProfileWorkspaceDir = vi.fn(isOwnerAManagedWorkspace);

    const resolved = await resolveGuestReviewScopeDir({ repoRoot, workingDir, source: 'workingDir' }, repoRoot, {
      platform: 'win32', resolveRealPath, resolveProfileDirs, isProfileWorkspaceDir,
    });

    expect(resolved).toBe(workingDir);
    expect(isProfileWorkspaceDir).toHaveBeenCalledWith(profileDir, repoRoot);
  });

  it('keeps workingDir on Windows when the managed workspace belongs to another account', async () => {
    const repoRoot = managedRoot('owner-b');
    const workingDir = `${repoRoot}\\task`;
    const resolveRealPath = vi.fn(async (dir: string) => dir);
    const resolveProfileDirs = vi.fn(async () => [profileDir]);
    const isProfileWorkspaceDir = vi.fn(isOwnerAManagedWorkspace);

    const resolved = await resolveGuestReviewScopeDir({ repoRoot, workingDir, source: 'workingDir' }, repoRoot, {
      platform: 'win32', resolveRealPath, resolveProfileDirs, isProfileWorkspaceDir,
    });

    expect(resolved).toBe(workingDir);
    expect(isProfileWorkspaceDir).toHaveBeenCalledWith(profileDir, repoRoot);
  });

  it.each(['darwin', 'linux'] as const)('uses the managed repository only for a real task subdirectory (%s)', async (platform) => {
    const posixProfile = '/private/var/test-home/CindyGlobal';
    const repoRoot = `${posixProfile}/owners/owner-a/dialogues/2026-12-27/shared`;
    const workingDir = '/var/test-home/task-link';
    const resolveRealPath = vi.fn(async (_dir: string) => `${repoRoot}/task`);
    const resolveProfileDirs = vi.fn(async () => [posixProfile]);
    const isProfileWorkspaceDir = vi.fn(() => true);
    const deps = { platform, resolveRealPath, resolveProfileDirs, isProfileWorkspaceDir };
    const task = { repoRoot, workingDir, source: 'workingDir' } as const;

    expect(await resolveGuestReviewScopeDir(task, repoRoot, deps)).toBe(repoRoot);
    expect(resolveRealPath).toHaveBeenCalledWith(workingDir);
    expect(isProfileWorkspaceDir).toHaveBeenCalledWith(posixProfile, repoRoot);
    for (const target of [repoRoot, `${repoRoot}-sibling/task`, `${repoRoot.toUpperCase()}/task`, '/outside/task']) {
      resolveRealPath.mockResolvedValueOnce(target);
      expect(await resolveGuestReviewScopeDir(task, repoRoot, deps), target).toBe(workingDir);
    }
    expect(resolveProfileDirs).toHaveBeenCalledTimes(1);
    expect(await resolveGuestReviewScopeDir({ ...task, source: 'worktree' }, repoRoot, deps)).toBe(workingDir);
    isProfileWorkspaceDir.mockReturnValue(false);
    expect(await resolveGuestReviewScopeDir(task, repoRoot, deps)).toBe(workingDir);
  });

  it('does not widen for independent worktree sources, equal/escaped task paths, or missing workingDir', async () => {
    const repoRoot = managedRoot('owner-a');
    const workingDir = `${repoRoot}\\task`;
    const resolveProfileDirs = vi.fn(async () => [profileDir]);
    const isProfileWorkspaceDir = vi.fn(isOwnerAManagedWorkspace);

    const worktreeResolve = vi.fn(async (dir: string) => dir);
    expect(await resolveGuestReviewScopeDir({ repoRoot, workingDir, source: 'worktree' }, repoRoot, {
      platform: 'win32', resolveRealPath: worktreeResolve, resolveProfileDirs, isProfileWorkspaceDir,
    })).toBe(workingDir);
    expect(worktreeResolve).not.toHaveBeenCalled();

    expect(await resolveGuestReviewScopeDir({ repoRoot, workingDir: null, source: 'workingDir' }, repoRoot, {
      platform: 'win32', resolveRealPath: worktreeResolve, resolveProfileDirs, isProfileWorkspaceDir,
    })).toBe(repoRoot);

    for (const realTask of [repoRoot, `${repoRoot}-sibling\\task`, 'D:\\outside\\task']) {
      expect(await resolveGuestReviewScopeDir({ repoRoot, workingDir, source: 'workingDir' }, repoRoot, {
        platform: 'win32', resolveRealPath: async () => realTask, resolveProfileDirs, isProfileWorkspaceDir,
      }), realTask).toBe(workingDir);
    }
    expect(resolveProfileDirs).not.toHaveBeenCalled();
  });
});
