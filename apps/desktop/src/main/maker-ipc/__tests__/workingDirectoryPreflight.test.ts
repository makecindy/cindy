import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createWorkingDirectoryPreflight } from '../workingDirectoryPreflight';
import { createPreflightHarness, filesystemError } from './helpers/workingDirectoryPreflightHarness';

describe('working directory send preflight', () => {
  it('allows a bound timeout without missing, recovery, or a second bootstrap observation', async () => {
    const h = createPreflightHarness();
    h.io.stat.mockRejectedValue(filesystemError('WORKDIR_PROBE_TIMEOUT'));
    await expect(h.check('s', h.dir, 'codex')).resolves.toBe(true);
    await h.recovery.observe('s', h.dir);
    expect(h.io.stat).toHaveBeenCalledOnce();
    expect(h.recover).toHaveBeenCalledWith('s', h.dir, undefined, [], 'ordinary', { existingFallbackOnly: true });
    expect(h.io.mkdir).not.toHaveBeenCalled();
    expect(h.emitMissing).not.toHaveBeenCalled();
    expect(h.log.warn).not.toHaveBeenCalled();
    expect(h.recovery.resolve('s', h.dir)).toBe(h.dir);

    await expect(h.check('s', h.dir, 'codex')).resolves.toBe(true);
    expect(h.io.stat).toHaveBeenCalledTimes(2);
    h.io.stat.mockRejectedValue(filesystemError('ENOENT'));
    h.recover.mockImplementation(async (_sessionId, _workingDir, _similar, _candidates, _mode, options) => options?.existingFallbackOnly === true);
    await expect(h.check('s', h.dir, 'codex')).resolves.toBe(false);
    expect(h.recover).toHaveBeenCalledTimes(4);
    expect(h.recover).toHaveBeenNthCalledWith(4, 's', h.dir, expect.any(Function), []);
    expect(h.emitMissing).toHaveBeenCalledWith('s', h.dir, 'codex', 'not-exist', null);
  });

  it.each([null, path.resolve('/another-project')])('preserves an unbound timeout (%s) without recovery or missing', async (bound) => {
    const h = createPreflightHarness();
    const error = filesystemError('WORKDIR_PROBE_TIMEOUT');
    h.io.stat.mockRejectedValue(error);
    h.readBoundWorkingDir.mockResolvedValue(bound);
    await expect(h.check('s', h.dir, 'codex')).rejects.toBe(error);
    expect(h.recover).toHaveBeenCalledWith('s', h.dir, undefined, [], 'ordinary', { existingFallbackOnly: true });
    expect(h.emitMissing).not.toHaveBeenCalled();
  });

  it.each(['EACCES', 'EIO', 'WORKDIR_PROBE_UNAVAILABLE'])('preserves %s instead of entering missing recovery', async (code) => {
    const h = createPreflightHarness();
    const error = filesystemError(code);
    h.io.stat.mockRejectedValue(error);
    await expect(h.check('s', h.dir, 'codex')).rejects.toBe(error);
    expect(h.recover).toHaveBeenCalledWith('s', h.dir, undefined, [], 'ordinary', { existingFallbackOnly: true });
    expect(h.emitMissing).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalled();
  });

  it('recovers an explicitly absent ordinary directory without broadcasting missing', async () => {
    const h = createPreflightHarness();
    h.io.stat.mockRejectedValue(filesystemError('ENOENT'));
    await expect(h.check('s', h.dir, 'codex')).resolves.toBe(true);
    expect(h.recover).toHaveBeenCalledTimes(2);
    expect(h.recover).toHaveBeenNthCalledWith(2, 's', h.dir, expect.any(Function), []);
    expect(h.io.mkdir).toHaveBeenCalledWith(h.dir, { recursive: true }, expect.any(Function));
    expect(h.emitMissing).not.toHaveBeenCalled();
  });

  it.each(['ENOENT', 'EACCES', 'WORKDIR_PROBE_TIMEOUT'])('keeps a suppressed %s quiet until the authoritative fallback is tried', async (code) => {
    const h = createPreflightHarness();
    h.readBoundWorkingDir.mockResolvedValue(null);
    h.io.stat.mockRejectedValue(filesystemError(code));
    await expect(h.check('s', h.dir, 'codex', null, { suppressMissingBroadcast: true })).resolves.toBe(false);
    expect(h.log.warn).not.toHaveBeenCalled();
    expect(h.recover).toHaveBeenCalledWith('s', h.dir, undefined, [], 'ordinary', { existingFallbackOnly: true });
    expect(h.emitMissing).not.toHaveBeenCalled();
  });

  it('still blocks an explicit non-directory result', async () => {
    const h = createPreflightHarness();
    h.io.stat.mockResolvedValue({ isDirectory: () => false, dev: 7 });
    await expect(h.check('s', h.dir, 'codex')).resolves.toBe(false);
    expect(h.emitMissing).toHaveBeenCalledWith('s', h.dir, 'codex', 'not-dir');
    expect(h.recover).toHaveBeenCalledWith('s', h.dir, undefined, [], 'ordinary', { existingFallbackOnly: true });
  });

  it('treats ENOTDIR as a non-directory result without entering missing recovery', async () => {
    const h = createPreflightHarness();
    h.io.stat.mockRejectedValue(filesystemError('ENOTDIR'));
    await expect(h.check('s', h.dir, 'codex')).resolves.toBe(false);
    expect(h.emitMissing).toHaveBeenCalledWith('s', h.dir, 'codex', 'not-dir');
    expect(h.recover).toHaveBeenCalledWith('s', h.dir, undefined, [], 'ordinary', { existingFallbackOnly: true });
  });

  it('checks managed worktree readiness before allowing a bound timeout', async () => {
    const h = createPreflightHarness();
    h.deps.getManagedWorktreeBasePath = vi.fn(() => h.dir);
    h.deps.getManagedWorktreeReadinessForSession = vi.fn(async () => 'retry' as const);
    h.io.stat.mockRejectedValue(filesystemError('WORKDIR_PROBE_TIMEOUT'));
    const check = createWorkingDirectoryPreflight(h.deps);
    await expect(check('s', h.dir, 'codex')).resolves.toBe(false);
    expect(h.deps.getManagedWorktreeReadinessForSession).toHaveBeenCalledWith('s', h.dir);
    expect(h.emitMissing).toHaveBeenCalledWith('s', h.dir, 'codex', 'not-exist');
    expect(h.recovery.peek('s', h.dir)).toBeNull();
  });

  it('does not probe SSH paths on the local host', async () => {
    const h = createPreflightHarness();
    await expect(h.check('s', '/remote/repo', 'codex', 'ssh-host')).resolves.toBe(true);
    expect(h.io.stat).not.toHaveBeenCalled();
  });

  it.each(['present', 'WORKDIR_PROBE_TIMEOUT', 'retry', 'suppressed'])('does not select a conversation directory for a managed checkout on %s', async state => {
    const allocate = vi.fn(async () => path.resolve('/dialogues/recovery'));
    const h = createPreflightHarness(allocate);
    h.deps.getManagedWorktreeBasePath = () => h.dir;
    h.deps.getManagedWorktreeReadinessForSession = async () => state === 'retry' ? 'retry' : 'gone';
    if (state !== 'present') h.io.stat.mockRejectedValue(filesystemError(state === 'WORKDIR_PROBE_TIMEOUT' ? state : 'ENOENT'));
    await expect(createWorkingDirectoryPreflight(h.deps)('s', h.dir, 'codex', null, {
      preferFallbackOnMissing: true, suppressMissingBroadcast: state === 'suppressed',
    })).resolves.toBe(false);
    expect(h.recover).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
    expect(h.deps.reserveRecoveredProject).not.toHaveBeenCalled();
    if (state === 'suppressed') expect(h.emitMissing).not.toHaveBeenCalled();
    else expect(h.emitMissing.mock.calls[0]?.slice(0, 4)).toEqual(['s', h.dir, 'codex', 'not-exist']);
    expect(h.recovery.resolve('s', h.dir)).toBe(h.dir);
  });

  it('keeps the original binding and reports missing when read-only recovery fails', async () => {
    const allocate = vi.fn(async () => '/unexpected');
    const h = createPreflightHarness(allocate);
    h.deps.reserveRecoveredProject = vi.fn().mockRejectedValue(filesystemError('EACCES'));
    h.deps.getManagedWorktreeBasePath = () => h.dir;
    h.io.stat.mockRejectedValue(filesystemError('ENOENT'));
    await expect(createWorkingDirectoryPreflight(h.deps)('s', h.dir, 'codex')).resolves.toBe(false);
    expect(h.deps.reserveRecoveredProject).toHaveBeenCalledExactlyOnceWith('s', h.dir, 'codex');
    expect(allocate).not.toHaveBeenCalled();
    expect(h.emitMissing).toHaveBeenCalledOnce();
    expect(h.io.mkdir).not.toHaveBeenCalled();
    expect(h.deps.findSimilarDirOnDisk).not.toHaveBeenCalled();
    expect(h.recovery.resolve('s', h.dir)).toBe(h.dir);
  });

  it('continues with the original checkout once a missing managed worktree is restored', async () => {
    const h = createPreflightHarness();
    h.deps.getManagedWorktreeBasePath = () => h.dir;
    h.deps.getManagedWorktreeReadinessForSession = vi.fn(async () => 'ready' as const);
    h.io.stat.mockRejectedValue(filesystemError('ENOENT'));
    await expect(createWorkingDirectoryPreflight(h.deps)('s', h.dir, 'codex')).resolves.toBe(true);
    expect(h.deps.getManagedWorktreeReadinessForSession).toHaveBeenCalledWith('s', h.dir);
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.emitMissing).not.toHaveBeenCalled();
  });

  it('keeps a present managed worktree blocked while restoration is incomplete', async () => {
    const h = createPreflightHarness();
    h.deps.getManagedWorktreeBasePath = () => h.dir;
    h.deps.getManagedWorktreeReadinessForSession = async () => 'retry';
    await expect(createWorkingDirectoryPreflight(h.deps)('s', h.dir, 'codex')).resolves.toBe(false);
    expect(h.emitMissing).toHaveBeenCalled();
    expect(h.io.mkdir).not.toHaveBeenCalled();
  });

  it('restores a hibernated attached worktree while keeping the repo workingDir unchanged', async () => {
    const h = createPreflightHarness();
    const attachedPath = path.join(h.dir, '.cindy-worktrees', 'loyal-hertz');
    h.deps.ensureAttachedWorktreeReadyForSession = vi.fn(async () => ({ status: 'ready' as const }));
    const check = createWorkingDirectoryPreflight(h.deps);
    await expect(check('s', h.dir, 'claude-code')).resolves.toBe(true);
    expect(h.deps.ensureAttachedWorktreeReadyForSession).toHaveBeenCalledWith('s', h.dir);
    expect(h.recovery.resolve('s', h.dir)).toBe(h.dir);

    h.deps.ensureAttachedWorktreeReadyForSession = vi.fn(async () => ({
      status: 'retry' as const,
      worktreePath: attachedPath,
    }));
    const failingCheck = createWorkingDirectoryPreflight(h.deps);
    await expect(failingCheck('s', h.dir, 'claude-code')).resolves.toBe(false);
    expect(h.emitMissing).toHaveBeenCalledWith('s', attachedPath, 'claude-code', 'not-exist');
    expect(h.recovery.resolve('s', h.dir)).toBe(h.dir);
    expect(h.io.mkdir).not.toHaveBeenCalled();
  });
});
