import { describe, expect, it } from 'vitest';
import { isOrcaWorkerVendorOptions, isSearchableSession, isTaskListSession, sessionWorkspaceTitle, sessionWorktreeLabel } from '../sessionIdentity.js';

describe('sessionWorkspaceTitle', () => {
  it('returns Dialogue when there is no working dir', () => {
    expect(sessionWorkspaceTitle({ workingDir: null })).toBe('Dialogue');
  });

  it('returns the basename of the working dir on both separators', () => {
    expect(sessionWorkspaceTitle({ workingDir: '/Users/me/project' })).toBe('project');
    expect(sessionWorkspaceTitle({ workingDir: 'C:\\Users\\me\\project' })).toBe('project');
  });

  it('ignores trailing separators', () => {
    expect(sessionWorkspaceTitle({ workingDir: '/Users/me/project///' })).toBe('project');
    expect(sessionWorkspaceTitle({ workingDir: 'C:\\Users\\me\\project\\' })).toBe('project');
  });

  it('falls back to the raw value when it is only separators', () => {
    expect(sessionWorkspaceTitle({ workingDir: '///' })).toBe('///');
  });
});

describe('sessionWorktreeLabel', () => {
  it('labels a worktree by its basename, ignoring a trailing slash', () => {
    expect(sessionWorktreeLabel({ worktreePath: '/repo/.worktrees/feature-x/' })).toBe('Worktree feature-x');
  });

  it('returns null without a worktree path', () => {
    expect(sessionWorktreeLabel({ worktreePath: null })).toBeNull();
    expect(sessionWorktreeLabel({ worktreePath: '   ' })).toBeNull();
  });
});

it.each([
  [{ orcaRole: null, orcaRemoteLead: null }, true, [true, true, true]],
  [{ orcaRole: 'lead' }, true, [true, true, true]],
  [{ orcaRole: 'worker', status: 'archived' }, false, [false, true, true]],
  [{ orcaRole: null, orcaRemoteLead: {}, status: 'active' }, false, [false, false, false]],
  [{ orcaRole: null, orcaRemoteLead: { releasedAt: 0 }, status: 'active' }, false, [false, false, true]],
  [{ orcaRole: null, orcaRemoteLead: { releasedAt: 1, runtimeClosed: true }, status: 'active' }, false, [false, false, true]],
  [{ orcaRole: null, orcaRemoteLead: {}, status: 'archived' }, false, [false, true, true]],
] as const)('classifies task visibility for %j', (row, listed, searchable) => {
  expect(isTaskListSession(row)).toBe(listed);
  expect((['active', 'archived', 'all'] as const).map(scope => isSearchableSession(row, scope))).toEqual(searchable);
});

it.each([
  [undefined, false],
  [null, false],
  [{ orcaRole: 'lead' }, false],
  [{ orcaRole: 'worker' }, true],
  [{ orcaRole: null, orcaRemoteWorker: true }, true],
  [{ orcaRemoteWorker: true }, true],
  [{ orcaRemoteWorker: 'true' }, false],
  [{ orcaRemoteWorker: false, orcaRemoteLead: { releasedAt: 0 } }, false],
] as const)('classifies the current Orca Worker identity for %j', (options, expected) => {
  expect(isOrcaWorkerVendorOptions(options)).toBe(expected);
});
