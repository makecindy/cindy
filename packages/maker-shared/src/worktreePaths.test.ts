import { describe, expect, it } from 'vitest';
import { remoteWorktreeProjectKey } from './worktreePaths';

describe('remoteWorktreeProjectKey', () => {
  it('ignores trailing slashes and backslashes when keying a project', () => {
    const key = remoteWorktreeProjectKey('device-a', '/project');
    expect(remoteWorktreeProjectKey('device-a', '/project///')).toBe(key);
    expect(remoteWorktreeProjectKey('device-a', '\\project\\\\')).toBe(key);
  });

  it('keeps a bare root and lowercases drive-letter paths', () => {
    expect(remoteWorktreeProjectKey('d', '/')).toBe('remote-worktree:d/%2F');
    expect(remoteWorktreeProjectKey('d', 'C:\\Work\\Repo\\')).toBe(remoteWorktreeProjectKey('d', 'c:/work/repo'));
  });

  it('handles very long runs of slashes in linear time', () => {
    const path = `/project${'/'.repeat(200_000)}x`;
    const startedAt = Date.now();
    expect(remoteWorktreeProjectKey('d', path)).toBe(`remote-worktree:d/${encodeURIComponent(path)}`);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('returns null for missing input', () => {
    expect(remoteWorktreeProjectKey('', '/project')).toBeNull();
    expect(remoteWorktreeProjectKey('d', '  ')).toBeNull();
    expect(remoteWorktreeProjectKey('d', null)).toBeNull();
  });

  it('keeps trailing spaces distinct for POSIX remote repositories', () => {
    const plain = remoteWorktreeProjectKey('d', '/srv/project');
    const spaced = remoteWorktreeProjectKey('d', '/srv/project ');
    expect(spaced).not.toBe(plain);
    expect(spaced).toBe('remote-worktree:d/%2Fsrv%2Fproject%20');
  });
});
