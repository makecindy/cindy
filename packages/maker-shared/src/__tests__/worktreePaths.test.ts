import { describe, expect, it, vi } from 'vitest';

import {
  collapseWorktreeDirForGrouping,
  skillProjectDirectory,
  sessionProjectDirectory,
  sessionTaskProjectIconDirectory,
  groupingWorktreeBaseRepo,
  groupingWorktreeRoot,
  isManagedWorktreeDirectoryName,
  managedWorktreeBaseRepo,
  rememberByPath,
} from '../worktreePaths.js';

describe('worktreePaths', () => {
  it.each(['.cindy-worktrees', '.xdt-worktrees', '.claude/worktrees', '.worktrees'])('shares a Skill policy under %s', dir => {
    expect(skillProjectDirectory({ workingDir: '/a/' + dir + '/checkout/sub/' })).toBe('/a');
  });

  it('uses explicit checkout ownership and excludes remote and dialogue sessions even with a cwd', () => {
    const selection = { workingDir: '/external/w', projectDir: '/a', taskProjectDir: '/task' };
    expect(skillProjectDirectory(selection)).toBe('/task');
    expect(skillProjectDirectory({ ...selection, workspaceKind: 'dialogue' })).toBeUndefined();
    expect(skillProjectDirectory({ ...selection, remoteHostId: 'remote' })).toBeUndefined();
    expect(skillProjectDirectory({})).toBeUndefined();
  });

  it.each([
    ['C:/Repo/.CINDY-WORKTREES/topic', 'C:/Repo'],
    [String.raw`C:\Repo\.Cindy-Worktrees\topic`, String.raw`C:\Repo`],
    ['C:/Repo/.XDT-WORKTREES/topic', 'C:/Repo'],
    ['C:/Repo/.WORKTREES/topic', 'C:/Repo'],
    ['C:/Repo/.CLAUDE/Worktrees/topic', 'C:/Repo'],
    [String.raw`\\Server\Share\Repo\.CINDY-WORKTREES\topic`, String.raw`\\Server\Share\Repo`],
    ['//Server/Share/Repo/.CINDY-WORKTREES/topic', '//Server/Share/Repo'],
    ['C:/.CINDY-WORKTREES/topic', 'C:/'],
  ])('groups Windows container case variants without broadening managed recognition: %s', (value, base) => {
    expect(groupingWorktreeBaseRepo(value)).toBe(base);
    expect(managedWorktreeBaseRepo(value)).toBeNull();
  });

  it.each([
    '/repo/.CINDY-WORKTREES/topic',
    '/Users/me/repo/.Cindy-Worktrees/topic',
    '/repo/.CLAUDE/Worktrees/topic',
    'C:/Repo/.CINDY-WORKTREES',
    'C:/Repo/.CINDY-WORKTREESish/topic',
  ])('does not fold POSIX case variants, bare containers or partial names: %s', (value) => {
    expect(groupingWorktreeBaseRepo(value)).toBeNull();
  });

  it('collapses Cindy-managed worktrees (current and legacy dir name) to their base repo', () => {
    expect(managedWorktreeBaseRepo('/repo/.cindy-worktrees/serene-lovelace')).toBe('/repo');
    expect(managedWorktreeBaseRepo('/repo/.cindy-worktrees/serene-lovelace/src/main')).toBe('/repo');
    expect(managedWorktreeBaseRepo('/repo/.xdt-worktrees/pensive-pasteur')).toBe('/repo');
  });

  it('opens the owning project for legacy managed tasks and honors explicit membership', () => {
    const workingDir = '/repo/.cindy-worktrees/checkout';
    expect(sessionProjectDirectory({ workingDir, projectDir: null })).toBe('/repo');
    expect(sessionProjectDirectory({ workingDir, projectDir: '/selected' })).toBe('/selected');
    expect(sessionProjectDirectory({ workingDir: '/repo/.worktrees/custom' })).toBe('/repo/.worktrees/custom');
  });

  it('collapses conventional worktree layouts only for grouping', () => {
    expect(managedWorktreeBaseRepo('/repo/.worktrees/feature')).toBeNull();
    expect(managedWorktreeBaseRepo('/repo/.claude/worktrees/feature')).toBeNull();
    expect(groupingWorktreeBaseRepo('/repo/.worktrees/feature')).toBe('/repo');
    expect(groupingWorktreeBaseRepo('/repo/.claude/worktrees/feature/src')).toBe('/repo');
  });

  it('resolves a worktree root without including subdirectories', () => {
    expect(groupingWorktreeRoot('/repo/.cindy-worktrees/alpha')).toBe('/repo/.cindy-worktrees/alpha');
    expect(groupingWorktreeRoot('/repo/.cindy-worktrees/alpha/src')).toBe('/repo/.cindy-worktrees/alpha');
    expect(groupingWorktreeRoot('/repo/.xdt-worktrees/alpha/src')).toBe('/repo/.xdt-worktrees/alpha');
    expect(groupingWorktreeRoot('/repo/.worktrees/feature/src')).toBe('/repo/.worktrees/feature');
    expect(groupingWorktreeRoot('/repo/.claude/worktrees/feature/src')).toBe('/repo/.claude/worktrees/feature');
    expect(groupingWorktreeRoot('/repo/.cindy-worktrees/outer/.worktrees/inner')).toBe('/repo/.cindy-worktrees/outer');
    expect(groupingWorktreeRoot(String.raw`C:\Repo\.CINDY-WORKTREES\alpha\src`))
      .toBe(String.raw`C:\Repo\.CINDY-WORKTREES\alpha`);
    expect(groupingWorktreeRoot('/repo')).toBeNull();
    expect(groupingWorktreeRoot('/repo/.cindy-worktrees')).toBeNull();
  });

  it('returns null when the path is not a worktree path', () => {
    expect(groupingWorktreeBaseRepo('/repo')).toBeNull();
    expect(groupingWorktreeBaseRepo('/repo/src/.cindy-worktreesish/name')).toBeNull();
    expect(groupingWorktreeBaseRepo('/repo/.cindy-worktrees')).toBeNull();
    expect(groupingWorktreeBaseRepo('/repo/.cindy-worktrees/')).toBeNull();
    expect(groupingWorktreeBaseRepo('.cindy-worktrees/serene-lovelace')).toBeNull();
  });

  it('keeps filesystem roots addressable', () => {
    expect(groupingWorktreeBaseRepo('/.cindy-worktrees/name')).toBe('/');
    expect(groupingWorktreeBaseRepo('C:/.cindy-worktrees/name')).toBe('C:/');
    expect(groupingWorktreeBaseRepo(String.raw`C:\.cindy-worktrees\name`)).toBe('C:\\');
    expect(groupingWorktreeBaseRepo('C://.cindy-worktrees/name')).toBe('C:/');
  });

  it('preserves the incoming separator style', () => {
    expect(groupingWorktreeBaseRepo(String.raw`C:\Repo\App\.cindy-worktrees\calm-feynman`))
      .toBe(String.raw`C:\Repo\App`);
    expect(groupingWorktreeBaseRepo(String.raw`\\Server\Share\App\.worktrees\feature`))
      .toBe(String.raw`\\Server\Share\App`);
    expect(groupingWorktreeBaseRepo('//Server/Share/App/.worktrees/feature'))
      .toBe('//Server/Share/App');
  });

  it('does not treat literal backslashes in POSIX directory names as separators', () => {
    expect(groupingWorktreeBaseRepo(String.raw`/repo/weird\.worktrees/name`)).toBeNull();
    expect(groupingWorktreeBaseRepo(String.raw`/Users/me/a\b/.xdt-worktrees/auto/src`))
      .toBe(String.raw`/Users/me/a\b`);
  });

  it('collapses at the outermost worktree container when nested', () => {
    expect(groupingWorktreeBaseRepo('/repo/.cindy-worktrees/outer/.worktrees/inner'))
      .toBe('/repo');
  });

  it('collapseWorktreeDirForGrouping falls back to the input path', () => {
    expect(collapseWorktreeDirForGrouping('/repo/app')).toBe('/repo/app');
    expect(collapseWorktreeDirForGrouping('/repo/.cindy-worktrees/serene-lovelace')).toBe('/repo');
  });

  it('recognizes managed worktree container directory names', () => {
    expect(isManagedWorktreeDirectoryName('.cindy-worktrees')).toBe(true);
    expect(isManagedWorktreeDirectoryName('.xdt-worktrees')).toBe(true);
    expect(isManagedWorktreeDirectoryName('.worktrees')).toBe(false);
    expect(isManagedWorktreeDirectoryName('.CINDY-WORKTREES')).toBe(false);
    expect(isManagedWorktreeDirectoryName('.Xdt-Worktrees')).toBe(false);
  });
});

describe('inbox project icon identity', () => {
  it.each([
    [{ workingDir: '/repo/.cindy-worktrees/topic' }, '/repo'],
    [{ workingDir: '/sibling-checkout', projectDir: '/repo' }, '/repo'],
    [{ workingDir: '/dialogue/runtime', workspaceKind: 'dialogue' }, null],
    [{ workingDir: '/lane', workspaceKind: 'dialogue', companion: { taskProjectDir: '/buddy' } }, '/buddy'],
    [{ workingDir: 'C:/Repo/.CINDY-WORKTREES/topic' }, 'C:/Repo'],
    [{ workingDir: null }, null],
  ])('resolves displayed membership for %j', (session, directory) => {
    expect(sessionTaskProjectIconDirectory(session)).toBe(directory);
  });
});

describe('remembering resolved paths', () => {
  it('resolves a path once, including one that is not a worktree', () => {
    const resolve = vi.fn((path: string) => path === '/plain' ? null : `${path}!`);
    const remembered = rememberByPath(resolve);
    expect(['/plain', '/a', '/plain', '/a'].map(remembered)).toEqual([null, '/a!', null, '/a!']);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('stays bounded and correct when far more paths are seen than it keeps', () => {
    const resolve = vi.fn((path: string) => `${path}!`);
    const remembered = rememberByPath(resolve);
    for (let i = 0; i < 5_000; i += 1) expect(remembered(`/p${i}`)).toBe(`/p${i}!`);
    resolve.mockClear();
    expect(remembered('/p0')).toBe('/p0!');
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
