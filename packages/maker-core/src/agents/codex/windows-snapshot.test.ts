import { describe, expect, it, vi } from 'vitest';
import type { StartSessionOptions } from '../base-agent.js';
import { needsWindowsSnapshotCwd } from './windows-snapshot.js';

describe('Windows snapshot working directory', () => {
  const workingDir = '//wsl.localhost/Ubuntu/home/dev/repo/.cindy-worktrees/task';
  const snapshot = { commit: 'a'.repeat(40), read: vi.fn(), activate: vi.fn() };
  const query = { snapshot, requested: false, invoke: vi.fn() };
  const launch: StartSessionOptions = {
    sessionId: 'snapshot', model: 'gpt-5.5', workingDir, readOnlyTools: true, imProjectQuery: query,
  };

  it('only stages Windows WSL tasks pinned to a commit', () => {
    expect(needsWindowsSnapshotCwd(launch, 'win32')).toBe(true);
    expect(needsWindowsSnapshotCwd(launch, 'linux')).toBe(false);
    expect(needsWindowsSnapshotCwd(launch, 'darwin')).toBe(false);
  });

  it.each([
    'C:/repo/.cindy-worktrees/task',
    '//server/share/repo/.cindy-worktrees/task',
    '//?/UNC/wsl.localhost/Ubuntu/repo/.cindy-worktrees/task',
    '//wsl.localhost.example/Ubuntu/repo/.cindy-worktrees/task',
    '//wsl.localhost/Ubuntu/home/dev/repo',
    '//wsl.localhost/Ubuntu/../repo/.cindy-worktrees/task',
    workingDir + '/child', workingDir + ':stream', workingDir + '\0',
  ])('does not redirect %s', path => {
    expect(needsWindowsSnapshotCwd({ ...launch, workingDir: path }, 'win32')).toBe(false);
  });

  it('leaves other launch modes and grants under existing rules', () => {
    const changes: Partial<StartSessionOptions>[] = [
      { reviewMode: true }, { readOnlyTools: undefined }, { remoteHostId: 'remote' },
      { extraDirs: ['C:/data'] }, { writableDirs: ['C:/data'] }, { reviewReadPaths: ['C:/data'] },
      { imProjectQuery: undefined }, { imProjectQuery: { ...query, snapshot: undefined } },
      { imProjectQuery: { ...query, invoke: undefined } },
      { imProjectQuery: { ...query, requested: true } },
      { imProjectQuery: { ...query, snapshot: { ...snapshot, activated: true } } },
      { imProjectQuery: { ...query, snapshot: { ...snapshot, commit: 'HEAD' } } },
    ];
    for (const change of changes) {
      expect(needsWindowsSnapshotCwd({ ...launch, ...change }, 'win32')).toBe(false);
    }
  });
});
