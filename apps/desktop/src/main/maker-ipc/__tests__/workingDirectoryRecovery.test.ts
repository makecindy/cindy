import { execFileSync } from 'node:child_process';
import { constants as fsConstants, unlinkSync } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkingDirectoryRecovery,
  worktreeConversationFallbackDir,
  worktreeFreshStartNote,
} from '../workingDirectoryRecovery';
import {
  probeLinkedGitWorktree,
  probeMissingExternalWorktree,
  resolveLinkedGitWorktreeRoot,
  type ExternalWorktreeMarkerReadResult,
} from '../externalWorktreeDetection';
import {
  clearExternalWorktreeMarker,
  externalWorktreeMarkerPath,
  readExternalWorktreeMarker,
  recordExternalWorktreeMarker,
} from '../dialogueRecoveryWorkspace';
import { configureOwnerContext } from '../../ownerContext';
import { configureUserDataDir } from '../../userDataPath';
import { runBoundedWorkdirOperation, statWorkingDirectory } from '../../workdir-probe-host/index';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fsp.rm(root, { recursive: true, force: true })));
});

describe('working directory conversation recovery', () => {
  it.each(['original', 'fallback'] as const)('does not recreate the %s directory after invalidation during stat', async (kind) => {
    const original = path.resolve('owned', 'bots', 'buddy', 'workspace');
    const fallback = path.resolve('owned', 'dialogues', 'recovery');
    let invalidate = false;
    const io = {
      stat: vi.fn(async () => {
        if (invalidate) recovery.clear();
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }),
      mkdir: vi.fn(),
    };
    const recovery = createWorkingDirectoryRecovery(io, kind === 'fallback' ? async () => fallback : undefined);
    if (kind === 'fallback') expect(await recovery.recover('task', original, undefined, [], 'unrestored-worktree')).toBe(true);
    invalidate = true;
    expect(await recovery.recover('task', original)).toBe(false);
    expect(io.mkdir).not.toHaveBeenCalled();
    expect(recovery.peek('task')).toBeNull();
  });

  it('accepts a later preflight stat after deferring bootstrap observation', async () => {
    const io = {
      stat: vi.fn(async () => ({ isDirectory: () => true, dev: 7 })),
      mkdir: vi.fn(),
    };
    const recovery = createWorkingDirectoryRecovery(io);
    recovery.deferObservationUntilNextProbe('s', '/repo');
    await recovery.observe('s', '/repo');
    expect(io.stat).not.toHaveBeenCalled();
    await recovery.observe('s', '/repo', { isDirectory: () => true, dev: 7 });
    await recovery.observe('s', '/repo');
    expect(io.stat).not.toHaveBeenCalled();
  });

  it.each(['discard', 'clear', 'move', 'other-session'] as const)(
    'does not leak deferred observation across %s',
    async (change) => {
      const io = {
        stat: vi.fn(async () => ({ isDirectory: () => true, dev: 7 })),
        mkdir: vi.fn(),
      };
      const recovery = createWorkingDirectoryRecovery(io);
      recovery.deferObservationUntilNextProbe('s', '/repo');
      if (change === 'discard') recovery.discard('s');
      if (change === 'clear') recovery.clear();
      const dir = change === 'move' ? '/new-project' : '/repo';
      await recovery.observe(change === 'other-session' ? 'other' : 's', dir);
      expect(io.stat).toHaveBeenCalledExactlyOnceWith(dir);
    },
  );

  it.each(['EACCES', 'EIO'])('does not abandon a saved recovery workspace when lookup fails with %s', async (code) => {
    const io = {
      stat: vi.fn(async () => ({ isDirectory: () => true })),
      mkdir: vi.fn(),
      findFallback: vi.fn(async () => { throw Object.assign(new Error(code), { code }); }),
    };
    const allocate = vi.fn(async () => '/another-recovery');
    const recovery = createWorkingDirectoryRecovery(io, allocate);
    expect(await recovery.recover('task', '/original')).toBe(false);
    expect(io.stat).not.toHaveBeenCalled();
    expect(io.mkdir).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
  });

  it('does not revive a saved selection cleared during lookup', async () => {
    let finish!: (dir: string) => void;
    const findFallback = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const recovery = createWorkingDirectoryRecovery({ stat: vi.fn(), mkdir: vi.fn(), findFallback });
    const pending = recovery.recover('task', '/original');
    await vi.waitFor(() => expect(findFallback).toHaveBeenCalledOnce());
    recovery.clear();
    finish('/previous-recovery');
    expect(await pending).toBe(false);
    expect(recovery.resolve('task', '/original')).toBe('/original');
  });

  it('reuses recovery files across restarts while isolating owners, tasks and original worktrees', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-fallback-'));
    roots.push(root);
    const original = path.join(root, 'repo', '.cindy-worktrees', 'missing');
    const fallback = worktreeConversationFallbackDir(root, 'task', original);
    const allocate = async () => { await fsp.mkdir(fallback, { recursive: true }); return fallback; };
    const first = createWorkingDirectoryRecovery(fsp, allocate);
    expect(await first.recover('task', original, undefined, [], 'unrestored-worktree')).toBe(true);
    await fsp.writeFile(path.join(fallback, 'notes.txt'), 'keep');
    const restarted = createWorkingDirectoryRecovery(fsp, allocate);
    expect(await restarted.recover('task', original, undefined, [], 'unrestored-worktree')).toBe(true);
    expect(restarted.resolve('task', original)).toBe(fallback);
    expect(await fsp.readFile(path.join(fallback, 'notes.txt'), 'utf8')).toBe('keep');
    expect(worktreeConversationFallbackDir(root, 'other', original)).not.toBe(fallback);
    expect(worktreeConversationFallbackDir(root, 'task', `${original}-other`)).not.toBe(fallback);
    expect(worktreeConversationFallbackDir(path.join(root, 'other-owner'), 'task', original)).not.toBe(fallback);
  });

  it('continues in a conversation directory after Git restore fails without touching the worktree', async () => {
    const original = path.resolve('/repo/.cindy-worktrees/missing');
    const fallback = path.resolve('/owned/dialogues/task');
    const io = { stat: vi.fn(async () => ({ isDirectory: () => true })), mkdir: vi.fn(), findFallback: vi.fn(async () => '/ordinary-recovery') };
    const allocate = vi.fn(async () => fallback);
    const recovery = createWorkingDirectoryRecovery(io, allocate);
    expect(await recovery.recover('task', original, undefined, [], 'unrestored-worktree')).toBe(true);
    expect(io.findFallback).not.toHaveBeenCalled();
    expect(io.stat).not.toHaveBeenCalled();
    expect(io.mkdir).not.toHaveBeenCalled();
    expect(recovery.resolve('task', original)).toBe(fallback);
    const note = recovery.peek('task', fallback)!;
    expect(note).toContain('could not restore');
    expect(note).toContain('original project and worktree');
    expect(note).toContain(JSON.stringify(original));
    expect(note).toContain('Do not create an empty replacement');
    recovery.consume('task', note);
    expect(await recovery.recover('task', original, undefined, [], 'unrestored-worktree')).toBe(true);
    expect(allocate).toHaveBeenCalledOnce();
    expect(recovery.resolve('task', original)).toBe(fallback);
    expect(recovery.peek('task')).toBeNull();
  });

  it('tells the next message once that a rebuilt worktree starts fresh, without redirecting it', () => {
    const worktree = path.resolve('/repo/.cindy-worktrees/wt1');
    const recovery = createWorkingDirectoryRecovery({ stat: vi.fn(), mkdir: vi.fn() });
    const note = worktreeFreshStartNote({
      worktreePath: worktree, branch: 'cindy/wt1', baseLabel: 'origin/main', head: 'a'.repeat(40), previousHead: 'b'.repeat(40),
    });
    recovery.attachNote('task', worktree, note);
    expect(recovery.resolve('task', worktree)).toBe(worktree);
    expect(recovery.isFallback('task', worktree)).toBe(false);
    expect(recovery.peek('task', worktree)).toBe(note);
    expect(note).toContain('origin/main (aaaaaaaaaaaa)');
    expect(note).toContain('bbbbbbbbbbbb');
    recovery.consume('task', note);
    expect(recovery.peek('task', worktree)).toBeNull();
  });

  it('adds a fresh-start note without switching a conversation off its selected fallback', async () => {
    const original = path.resolve('/repo/.cindy-worktrees/missing');
    const fallback = path.resolve('/owned/dialogues/task');
    const recovery = createWorkingDirectoryRecovery({ stat: vi.fn(), mkdir: vi.fn() }, async () => fallback);
    expect(await recovery.recover('task', original, undefined, [], 'unrestored-worktree')).toBe(true);
    recovery.attachNote('task', original, 'fresh start');
    expect(recovery.resolve('task', original)).toBe(fallback);
    expect(recovery.peek('task', fallback)).toContain('temporary conversation workspace');
    expect(recovery.peek('task', fallback)).toContain('fresh start');
    expect(recovery.peek('task', fallback)).toContain('Keep using that workspace');
  });

  it.each(['discard', 'clear', 'move'] as const)('does not revive worktree fallback after %s during allocation', async (operation) => {
    let finish!: (dir: string) => void;
    const allocate = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const recovery = createWorkingDirectoryRecovery({ stat: vi.fn(), mkdir: vi.fn() }, allocate);
    const pending = recovery.recover('task', '/repo/.cindy-worktrees/task', undefined, [], 'unrestored-worktree');
    await vi.waitFor(() => expect(allocate).toHaveBeenCalledOnce());
    if (operation === 'clear') recovery.clear();
    else if (operation === 'discard') recovery.discard('task');
    else recovery.resolve('task', '/chosen-project');
    finish('/conversation');
    expect(await pending).toBe(false);
    expect(recovery.peek('task')).toBeNull();
  });

  it('keeps worktree recovery unsuccessful when the conversation directory cannot be allocated', async () => {
    const mkdir = vi.fn();
    const recovery = createWorkingDirectoryRecovery({ stat: vi.fn(), mkdir }, async () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    expect(await recovery.recover('task', '/repo/.cindy-worktrees/task', undefined, [], 'unrestored-worktree')).toBe(false);
    expect(mkdir).not.toHaveBeenCalled();
    expect(recovery.peek('task')).toBeNull();
  });

  it('records same-directory fallback and a later failed fallback probe without changing recovery behavior', async () => {
    const dir = path.resolve('/private/dialogue');
    const log = { info: vi.fn(), warn: vi.fn() };
    const recovery = createWorkingDirectoryRecovery({
      stat: async () => { throw Object.assign(new Error('private-project'), { code: 'WORKDIR_PROBE_TIMEOUT' }); },
      mkdir: vi.fn(),
    }, async () => dir, log);
    expect(await recovery.recover('private-session', dir)).toBe(true);
    expect(log.info).toHaveBeenCalledWith('workdir recovery completed', expect.objectContaining({
      action: 'fallback-selected', sameDirectory: true,
    }));
    expect(log.warn).toHaveBeenCalledWith('workdir recovery unavailable', expect.objectContaining({
      reason: 'ancestor-probe-failed', code: 'WORKDIR_PROBE_TIMEOUT',
    }));
    expect(await recovery.recover('private-session', dir)).toBe(false);
    expect(log.warn).toHaveBeenCalledWith('workdir recovery attempt failed', expect.objectContaining({
      stage: 'fallback-stat', code: 'WORKDIR_PROBE_TIMEOUT', usingFallback: true,
    }));
    expect(JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls])).not.toContain('private');
  });

  it('logs original directory creation separately from fallback allocation', async () => {
    const dir = path.resolve('/private/project');
    const log = { info: vi.fn(), warn: vi.fn() };
    const recovery = createWorkingDirectoryRecovery({
      stat: async (target) => {
        if (target === dir) throw Object.assign(new Error('private missing directory'), { code: 'ENOENT' });
        return { isDirectory: () => true, dev: 1 };
      }, mkdir: vi.fn(),
    }, async () => path.resolve('/private/fallback'), log);
    expect(await recovery.recover('private-session', dir, '/private/similar')).toBe(true);
    expect(log.info).toHaveBeenCalledExactlyOnceWith('workdir recovery directory created', expect.objectContaining({
      action: 'directory-recreated', code: 'ENOENT', similarPathFound: true,
    }));
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('private');
  });

  it('records changed device identity before selecting fallback', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    let device = 1;
    const recovery = createWorkingDirectoryRecovery({
      stat: async () => ({ isDirectory: () => true, dev: device }), mkdir: vi.fn(),
    }, async () => path.resolve('/private/fallback'), log);
    const dir = path.resolve('/private/project');
    await recovery.observe('private-session', dir);
    device = 2;
    expect(await recovery.recover('private-session', dir)).toBe(true);
    expect(log.warn).toHaveBeenCalledWith('workdir recovery unavailable', expect.objectContaining({
      reason: 'device-changed', expectedDevice: 1, actualDevice: 2,
    }));
    expect(log.info).toHaveBeenCalledWith('workdir recovery completed', expect.objectContaining({ action: 'fallback-selected', sameDirectory: false }));
  });

  it.each(['EACCES', 'ENOSPC'])('records the stage and code of failed original directory creation: %s', async (code) => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const dir = path.resolve('/private/project');
    const recovery = createWorkingDirectoryRecovery({
      stat: async (target) => {
        if (target === dir) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { isDirectory: () => true, dev: 1 };
      },
      mkdir: async () => { throw Object.assign(new Error('private details'), { code }); },
    }, async () => path.resolve('/private/fallback'), log);
    expect(await recovery.recover('private-session', dir)).toBe(false);
    expect(log.warn).toHaveBeenCalledWith('workdir recovery attempt failed', expect.objectContaining({ stage: 'original-mkdir', code }));
    expect(log.info).not.toHaveBeenCalled();
  });

  it('does not emit recovery messages for healthy checks', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const recovery = createWorkingDirectoryRecovery({ stat: async () => ({ isDirectory: () => true, dev: 1 }), mkdir: vi.fn() }, undefined, log);
    expect(await recovery.recover('private-session', path.resolve('/private/project'))).toBe(true);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each(['WORKDIR_PROBE_TIMEOUT', 'EIO', 'EACCES'])('handles a share failing during mkdir: %s', async (code) => {
    const dir = path.resolve('/share/project');
    const fallback = path.resolve('/conversation');
    const allocate = vi.fn(async () => fallback);
    const mkdir = vi.fn(async () => { throw Object.assign(new Error('write failed'), { code }); });
    const recovery = createWorkingDirectoryRecovery({
      stat: async (target) => {
        if (target === dir) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { isDirectory: () => true, dev: 1 };
      }, mkdir,
    }, allocate);
    const unavailable = code !== 'EACCES';
    expect(await recovery.recover('task', dir)).toBe(unavailable);
    expect(mkdir).toHaveBeenCalledOnce();
    expect(allocate).toHaveBeenCalledTimes(unavailable ? 1 : 0);
    expect(recovery.isFallback('task', dir)).toBe(unavailable);
    if (unavailable) {
      recovery.consume('task', recovery.peek('task')!);
      expect(recovery.isFallback('task', fallback)).toBe(true);
      expect(recovery.resolve('task', dir)).toBe(fallback);
      expect(recovery.isFallback('task', '/explicit-new-project')).toBe(false);
    }
  });

  it.runIf(process.platform === 'darwin')('distinguishes a bare /Volumes mount point from an alias to the system disk', async () => {
    const allocate = vi.fn(async () => '/conversation');
    const recovery = createWorkingDirectoryRecovery({
      stat: async () => ({ isDirectory: () => true, dev: 1 }), mkdir: vi.fn(),
      realpath: async (dir) => dir === '/Volumes/System' ? '/' : dir,
    }, allocate);
    expect(await recovery.recover('system', '/Volumes/System/project')).toBe(true);
    expect(allocate).not.toHaveBeenCalled();
    const diagnostic = vi.fn(async () => null);
    expect(await recovery.recover('external', '/Volumes/External/project', diagnostic)).toBe(true);
    expect(allocate).toHaveBeenCalledOnce();
    expect(diagnostic).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses a conversation workspace after the observed volume disappears (shadow exists: %s)', async (shadowExists) => {
    const dir = path.resolve('/mounted/project');
    const fallback = path.resolve('/conversation');
    let mounted = true;
    const mkdir = vi.fn();
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async (target) => {
        if (!mounted && target === dir && !shadowExists) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { isDirectory: () => true, dev: mounted ? 2 : 1 };
      }),
      mkdir,
      realpath: async (target) => target,
    }, async () => fallback);
    await recovery.observe('task', dir);
    mounted = false;
    expect(await recovery.recover('task', dir)).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(recovery.resolve('task', dir)).toBe(fallback);
    const note = recovery.peek('task', fallback)!;
    expect(note).toContain('not been restored or copied');
    expect(note).toContain(JSON.stringify(dir));
    recovery.consume('task', note);
    mounted = true;
    expect(await recovery.recover('task', dir)).toBe(true);
    expect(recovery.resolve('task', dir)).toBe(fallback);
    expect(recovery.peek('task', fallback)).toBeNull();
    expect(recovery.resolve('task', '/chosen-project')).toBe('/chosen-project');
    expect(recovery.resolve('task', dir)).toBe(dir);
  });

  it('recreates a deleted child on the same observed volume', async () => {
    const dir = path.resolve('/mounted/project');
    let missing = false;
    const mkdir = vi.fn();
    const allocate = vi.fn(async () => '/conversation');
    const recovery = createWorkingDirectoryRecovery({
      stat: async (target) => {
        if (missing && target === dir) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { isDirectory: () => true, dev: 2 };
      }, mkdir,
    }, allocate);
    await recovery.observe('task', dir);
    missing = true;
    expect(await recovery.recover('task', dir)).toBe(true);
    expect(mkdir).toHaveBeenCalledWith(dir, { recursive: true }, expect.any(Function));
    expect(allocate).not.toHaveBeenCalled();
  });

  it('recreates a deleted fallback without returning to the original mount', async () => {
    const mkdir = vi.fn();
    const recovery = createWorkingDirectoryRecovery({
      stat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, mkdir,
    }, async () => '/conversation');
    expect(await recovery.recover('task', '/offline/project')).toBe(true);
    recovery.consume('task', recovery.peek('task')!);
    expect(await recovery.recover('task', '/conversation')).toBe(true);
    expect(mkdir).toHaveBeenCalledWith(path.resolve('/conversation'), { recursive: true }, expect.any(Function));
    expect(recovery.resolve('task', '/offline/project')).toBe(path.resolve('/conversation'));
    expect(recovery.peek('task')).toContain('previous files have not been recovered');
  });

  it.each(['EIO', 'ENOTCONN', 'ENODEV', 'WORKDIR_PROBE_TIMEOUT'])('uses fallback for an unavailable filesystem probe: %s', async (code) => {
    const mkdir = vi.fn();
    const recovery = createWorkingDirectoryRecovery({
      stat: async () => { throw Object.assign(new Error('unavailable'), { code }); }, mkdir,
    }, async () => '/conversation');
    expect(await recovery.recover('task', '/network/project')).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(recovery.resolve('task', '/network/project')).toBe(path.resolve('/conversation'));
  });

  it('does not revive a fallback after cleanup during allocation', async () => {
    let finish!: (dir: string) => void;
    const allocate = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const recovery = createWorkingDirectoryRecovery({
      stat: async () => { throw Object.assign(new Error('missing drive'), { code: 'ENOENT' }); }, mkdir: vi.fn(),
    }, allocate);
    const recovering = recovery.recover('task', '/unavailable/project');
    await vi.waitFor(() => expect(allocate).toHaveBeenCalled());
    recovery.discard('task');
    finish('/conversation');
    expect(await recovering).toBe(false);
    expect(recovery.resolve('task', '/unavailable/project')).toBe('/unavailable/project');
    expect(recovery.peek('task')).toBeNull();
  });

  it('notifies physical aliases while preserving unrelated pending recovery', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-cwd-alias-'));
    roots.push(root);
    const parent = path.join(root, 'parent');
    const alias = path.join(root, 'alias');
    await fsp.mkdir(parent);
    await fsp.symlink(parent, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const dir = path.join(parent, 'project');
    const aliasDir = path.join(alias, 'project');
    const other = path.join(root, 'other');
    const recovery = createWorkingDirectoryRecovery();
    await recovery.recover('other', other);
    const otherNote = recovery.peek('other', other);
    await recovery.recover('first', dir, null, [
      { id: 'alias', workingDir: aliasDir }, { id: 'other', workingDir: other },
    ]);
    expect(recovery.peek('alias', aliasDir)).toContain('previous files have not been recovered');
    expect(recovery.peek('other', other)).toBe(otherNote);
    recovery.consume('first', recovery.peek('first', dir)!);
    expect(recovery.peek('alias', aliasDir)).not.toBeNull();
  });

  it('does not revive an alias cleared while physical identity is being resolved', async () => {
    let finish!: (dir: string) => void;
    const realpath = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir: vi.fn(async () => {}),
      realpath,
    });
    const recovering = recovery.recover('first', '/project', null, [{ id: 'alias', workingDir: '/alias' }]);
    await vi.waitFor(() => expect(realpath).toHaveBeenCalledOnce());
    recovery.discard('alias');
    realpath.mockResolvedValue('/physical');
    finish('/physical');
    expect(await recovering).toBe(true);
    expect(recovery.peek('alias', '/alias')).toBeNull();
    expect(recovery.peek('first', '/project')).not.toBeNull();
  });

  it('keeps shared-directory notices independent and drops a notice after moving away', async () => {
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir: vi.fn(async () => {}),
    });
    await recovery.recover('first', '/project', null, ['second', 'third'].map((id) => ({ id, workingDir: '/project' })));
    const note = recovery.peek('first', '/project')!;
    recovery.consume('first', note);
    expect(recovery.peek('first', '/project')).toBeNull();
    expect(recovery.peek('second', '/project')).toBe(note);
    expect(recovery.peek('third', '/elsewhere')).toBeNull();
    expect(recovery.peek('third', '/project')).toBeNull();
    recovery.consume('second', note);
    expect(recovery.peek('second', '/project')).toBeNull();
  });

  it('does not revive sibling notices cleared or moved during shared-directory IO', async () => {
    let finish!: () => void;
    const mkdir = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir,
    });
    const recovering = recovery.recover('first', '/project', null, ['cleared', 'moved', 'remaining'].map((id) => ({ id, workingDir: '/project' })));
    await vi.waitFor(() => expect(mkdir).toHaveBeenCalled());
    recovery.discard('cleared');
    expect(recovery.peek('moved', '/elsewhere')).toBeNull();
    finish();
    expect(await recovering).toBe(true);
    expect(recovery.peek('cleared', '/project')).toBeNull();
    expect(recovery.peek('moved', '/project')).toBeNull();
    expect(recovery.peek('remaining', '/project')).toBe(recovery.peek('first', '/project'));
    expect(recovery.peek('remaining', '/project')).toContain('previous files have not been recovered');
  });

  it('passes the similar-path diagnostic to the agent while keeping the conversation available', async () => {
    const mkdir = vi.fn(async () => {});
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir,
    });
    expect(await recovery.recover('task', '/project', '/project ')).toBe(true);
    expect(mkdir).toHaveBeenCalledWith('/project', { recursive: true }, expect.any(Function));
    expect(recovery.peek('task')).toContain(JSON.stringify('/project '));
    expect(recovery.peek('task')).toContain('Inspect this candidate before reading or creating project files');
    expect(recovery.peek('task')).toContain('previous files have not been recovered');
  });

  it('keeps the recovery note when another probe sees the directory before mkdir settles', async () => {
    let finish!: () => void;
    const mkdir = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn().mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
        .mockResolvedValue({ isDirectory: () => true }),
      mkdir,
    });
    const first = recovery.recover('task', '/project');
    await vi.waitFor(() => expect(mkdir).toHaveBeenCalled());
    expect(await recovery.recover('task', '/project')).toBe(true);
    finish();
    expect(await first).toBe(true);
    expect(recovery.peek('task')).toContain('previous files have not been recovered');
  });

  it.each(['discard', 'clear'] as const)('does not restore a discarded note after late IO: %s', async (operation) => {
    let finish!: () => void;
    const mkdirDone = new Promise<void>((resolve) => { finish = resolve; });
    const mkdir = vi.fn(() => mkdirDone);
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir,
    });
    const recovering = recovery.recover('task', '/project');
    await vi.waitFor(() => expect(mkdir).toHaveBeenCalled());
    if (operation === 'discard') recovery.discard('task');
    else recovery.clear();
    finish();
    expect(await recovering).toBe(true);
    expect(recovery.peek('task')).toBeNull();
  });

  it('discards closed or cleared tasks and clears all notes at an owner boundary', async () => {
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir: vi.fn(async () => {}),
    });
    await recovery.recover('first', '/first');
    await recovery.recover('second', '/second');
    recovery.discard('first');
    expect(recovery.peek('first')).toBeNull();
    expect(recovery.peek('second')).not.toBeNull();
    recovery.clear();
    expect(recovery.peek('second')).toBeNull();
  });

  it('recreates the original directory and keeps its notice through repeated probes until acknowledged', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-cwd-recovery-'));
    roots.push(root);
    const dir = path.join(root, 'removed-parent', 'project');
    const recovery = createWorkingDirectoryRecovery();
    expect(await recovery.recover('task', dir)).toBe(true);
    expect((await fsp.stat(dir)).isDirectory()).toBe(true);
    const note = recovery.peek('task');
    expect(note).toContain(JSON.stringify(dir));
    expect(note).toContain('previous files have not been recovered');
    expect(await recovery.recover('task', dir)).toBe(true);
    expect(recovery.peek('task')).toBe(note);
    recovery.consume('task', 'stale note');
    expect(recovery.peek('task')).toBe(note);
    recovery.consume('task', note!);
    expect(recovery.peek('task')).toBeNull();
  });

  it('does not replace an existing file or invent a recovery notice for an existing directory', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-cwd-recovery-'));
    roots.push(root);
    const file = path.join(root, 'project');
    await fsp.writeFile(file, 'keep');
    const recovery = createWorkingDirectoryRecovery();
    expect(await recovery.recover('task', file)).toBe(false);
    expect(await fsp.readFile(file, 'utf8')).toBe('keep');
    expect(await recovery.recover('task', root)).toBe(true);
    expect(recovery.peek('task')).toBeNull();
  });

  it.each(['EACCES', 'ENOTDIR', 'EIO'])('does not recreate a path after %s', async (code) => {
    const mkdir = vi.fn();
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error(code), { code }); }), mkdir,
    });
    expect(await recovery.recover('task', '/unavailable')).toBe(false);
    expect(mkdir).not.toHaveBeenCalled();
    expect(recovery.peek('task')).toBeNull();
  });

  it('does not claim recovery if directory creation fails', async () => {
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir: vi.fn(async () => { throw new Error('read-only volume'); }),
    });
    expect(await recovery.recover('task', '/unavailable')).toBe(false);
    expect(recovery.peek('task')).toBeNull();
  });

  it('allocates a fallback workspace in missing-directory mode without creating the original path', async () => {
    const original = path.resolve('/projects/removed-external-worktree');
    const fallback = path.resolve('/owned/dialogues/worktree-recovery/task-key');
    const mkdir = vi.fn();
    const allocate = vi.fn(async () => fallback);
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async (dir) => {
        if (path.resolve(dir) === original) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { isDirectory: () => true };
      }),
      mkdir,
      findFallback: vi.fn(async () => undefined),
    }, allocate);

    expect(await recovery.recover('task', original, undefined, [], 'missing-directory')).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(allocate).toHaveBeenCalledWith('task', original, 'missing-directory', expect.any(Function));
    expect(recovery.resolve('task', original)).toBe(fallback);
    expect(recovery.isFallback('task', original)).toBe(true);
    const note = recovery.peek('task', fallback)!;
    expect(note).toContain('does not exist on disk');
    expect(note).toContain('Do not create an empty replacement directory at the original path');
    expect(note).toContain(JSON.stringify(original));
  });

  it('uses sticky ordinary fallback in missing-directory mode when the backing mount or required root is unavailable', async () => {
    const original = path.resolve('/mnt/offline-share/project');
    const requiredRoot = path.resolve('/mnt/offline-share');
    const fallback = path.resolve('/owned/dialogues/dialogue-recovery/offline');
    const mkdir = vi.fn();
    const allocate = vi.fn(async () => fallback);
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir,
      requiredRoot: () => requiredRoot,
      findFallback: vi.fn(async () => undefined),
    }, allocate);

    expect(await recovery.recover('task', original, undefined, [], 'missing-directory')).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(allocate).toHaveBeenCalledWith('task', original, 'ordinary', expect.any(Function));
    expect(recovery.resolve('task', original)).toBe(fallback);
  });

  it('reuses a persisted missing-directory fallback after restart only while original stays missing', async () => {
    const original = path.resolve('/projects/external-pr-17058');
    const persistedFallback = path.resolve('/owned/dialogues/worktree-recovery/persisted');
    let originalExists = false;
    const mkdir = vi.fn();
    const findMissingFallback = vi.fn(async () => persistedFallback);
    const makeRecovery = () => createWorkingDirectoryRecovery({
      stat: vi.fn(async (dir) => {
        if (dir === original && !originalExists) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { isDirectory: () => true };
      }),
      mkdir,
      findFallback: vi.fn(async () => undefined),
      findMissingFallback,
    });

    const whileMissing = makeRecovery();
    expect(await whileMissing.recover('task', original)).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(whileMissing.resolve('task', original)).toBe(persistedFallback);
    expect(whileMissing.peek('task', persistedFallback)).toContain('does not exist on disk');

    originalExists = true;
    const afterRecreate = makeRecovery();
    expect(await afterRecreate.recover('task', original)).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(afterRecreate.resolve('task', original)).toBe(original);
    expect(afterRecreate.isFallback('task', original)).toBe(false);
  });

  it('propagates assertWritable admission failure mid-await without writing to disk or publishing fallback state', async () => {
    const original = path.resolve('/projects/held-during-lookup');
    const fallback = path.resolve('/owned/dialogues/worktree-recovery/held');
    let releaseLookup!: () => void;
    let held = false;
    class HoldError extends Error {}
    const allocate = vi.fn(async (_id, _dir, _mode, assertWritable?: () => void) => {
      assertWritable?.();
      return fallback;
    });
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }),
      mkdir: vi.fn(),
      findFallback: vi.fn(() => new Promise<undefined>((resolve) => {
        releaseLookup = () => resolve(undefined);
      })),
    }, allocate);

    const pending = recovery.recover('task', original, undefined, [], 'missing-directory', {
      assertWritable: () => {
        if (held) throw new HoldError('profile held');
      },
    });
    await vi.waitFor(() => expect(releaseLookup).toBeTypeOf('function'));
    held = true;
    releaseLookup();
    await expect(pending).rejects.toThrow(HoldError);
    expect(allocate).not.toHaveBeenCalled();
    expect(recovery.isFallback('task', original)).toBe(false);
    expect(recovery.peek('task')).toBeNull();
  });

  it('falls back without mkdir on ordinary send after observing a linked git worktree that is later removed', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-ext-wt-observe-'));
    roots.push(root);
    const repo = path.join(root, 'repo');
    const worktree = path.join(root, 'repo-pr-17287');
    const fallback = path.join(root, 'dialogues', 'worktree-recovery', 'task-wt');
    await fsp.mkdir(path.join(repo, '.git', 'worktrees', 'pr-17287'), { recursive: true });
    await fsp.mkdir(worktree, { recursive: true });
    await fsp.writeFile(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'pr-17287')}\n`);

    const mkdir = vi.fn();
    const allocate = vi.fn(async () => fallback);
    const recovery = createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir,
      isLinkedGitWorktree: (dir) => probeLinkedGitWorktree(dir),
    }, allocate);

    await recovery.observe('task', worktree);
    await fsp.rm(worktree, { recursive: true, force: true });

    expect(await recovery.recover('task', worktree)).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(allocate).toHaveBeenCalledWith('task', worktree, 'missing-directory', expect.any(Function));
    expect(recovery.resolve('task', worktree)).toBe(fallback);
    const note = recovery.peek('task', fallback) ?? '';
    expect(note).toContain('does not exist on disk and was not recreated at the original path');
    await expect(fsp.stat(worktree)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['deeply nested', 'nested submodule'] as const)(
    'keeps %s linked worktrees from being recreated after removal',
    async (scenario) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-deep-ext-wt-'));
      roots.push(root);
      const repo = path.join(root, 'repo');
      const worktree = path.join(root, 'external-worktree');
      const fallback = path.join(root, 'dialogues', 'worktree-recovery', 'deep-task');
      const workingDir = scenario === 'deeply nested'
        ? path.join(worktree, ...Array.from({ length: 17 }, (_, depth) => 'level-' + depth))
        : path.join(worktree, 'embedded-submodule', 'src');
      await Promise.all([
        fsp.mkdir(path.join(repo, '.git', 'worktrees', 'deep'), { recursive: true }),
        fsp.mkdir(workingDir, { recursive: true }),
      ]);
      await fsp.writeFile(path.join(worktree, '.git'), 'gitdir: ' + path.join(repo, '.git', 'worktrees', 'deep') + '\n');
      if (scenario === 'nested submodule') {
        await fsp.mkdir(path.join(repo, '.git', 'modules', 'embedded-submodule'), { recursive: true });
        await fsp.writeFile(
          path.join(worktree, 'embedded-submodule', '.git'),
          'gitdir: ' + path.join(repo, '.git', 'modules', 'embedded-submodule') + '\n',
        );
      }

      let marker: ExternalWorktreeMarkerReadResult = { status: 'missing' };
      const recordMarker = vi.fn(async (
        _sessionId: string,
        worktreeRoot: string,
        observedWorkingDir: string,
        observedIsWorktreeRoot: boolean,
      ) => {
        marker = { status: 'ok', worktreeRoot, observedWorkingDir, observedIsWorktreeRoot };
        return true;
      });
      const allocateFallback = vi.fn(async () => {
        await fsp.mkdir(fallback, { recursive: true });
        return fallback;
      });
      const beforeRestart = createWorkingDirectoryRecovery({
        stat: (dir) => fsp.stat(dir),
        mkdir: vi.fn(async () => undefined),
        resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
        recordExternalWorktreeMarker: recordMarker,
      }, allocateFallback);

      await beforeRestart.observe('deep-task', workingDir);
      expect(marker).toMatchObject({
        status: 'ok',
        worktreeRoot: await fsp.realpath(worktree),
        observedWorkingDir: path.resolve(workingDir),
        observedIsWorktreeRoot: false,
      });
      await fsp.rm(worktree, { recursive: true, force: true });

      const mkdirAfterRestart = vi.fn(async () => undefined);
      const afterRestart = createWorkingDirectoryRecovery({
        stat: (dir) => fsp.stat(dir),
        mkdir: mkdirAfterRestart,
        probeExternalWorktree: (sessionId, dir) => probeMissingExternalWorktree(sessionId, dir, {
          readSessionMeta: async () => ({ worktreePath: null, projectDir: worktree }),
          readWorktreeMarker: async () => marker,
        }),
      }, allocateFallback);
      expect(await afterRestart.recover('deep-task', workingDir)).toBe(true);
      expect(mkdirAfterRestart).not.toHaveBeenCalled();
      expect(allocateFallback).toHaveBeenCalledWith('deep-task', workingDir, 'missing-directory', expect.any(Function));
      await expect(fsp.stat(worktree)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('distinguishes linked git worktrees from normal repos and submodules in probeLinkedGitWorktree', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-kind-'));
    roots.push(root);
    const linked = path.join(root, 'linked');
    const mainRepo = path.join(root, 'main-repo');
    const submodule = path.join(root, 'sub');
    const nestedModule = path.join(root, 'nested-sub');
    const plain = path.join(root, 'plain');
    await Promise.all([
      fsp.mkdir(linked, { recursive: true }),
      fsp.mkdir(path.join(mainRepo, '.git'), { recursive: true }),
      fsp.mkdir(submodule, { recursive: true }),
      fsp.mkdir(nestedModule, { recursive: true }),
      fsp.mkdir(plain, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(linked, '.git'), 'gitdir: /repo/.git/worktrees/feature-a\n');
    await fsp.writeFile(path.join(submodule, '.git'), 'gitdir: ../../.git/modules/sub\n');
    await fsp.writeFile(path.join(nestedModule, '.git'), 'gitdir: ../../.git/modules/worktrees/sub\n');

    expect(await probeLinkedGitWorktree(linked)).toBe(true);
    expect(await probeLinkedGitWorktree(mainRepo)).toBe(false);
    expect(await probeLinkedGitWorktree(submodule)).toBe(false);
    expect(await probeLinkedGitWorktree(nestedModule)).toBe(false);
    expect(await probeLinkedGitWorktree(plain)).toBe(false);
  });

  it('detects missing external worktrees via worktreePath and prunable gitdir while preserving deleted ordinary child dirs and failing closed on truncation or timeout', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-ext-wt-probe-'));
    roots.push(root);
    const repo = path.join(root, 'repo');
    const wtRoot = path.join(root, 'wt-removed');
    const wtSurviving = path.join(root, 'wt-surviving');
    const deletedChild = path.join(wtSurviving, 'sub', 'removed-dir');
    const missingChildOfRemoved = path.join(wtRoot, 'packages', 'app');
    const plainMissing = path.join(root, 'plain-missing');
    await fsp.mkdir(path.join(repo, '.git', 'worktrees', 'wt-removed'), { recursive: true });
    await fsp.mkdir(wtSurviving, { recursive: true });
    await fsp.writeFile(
      path.join(repo, '.git', 'worktrees', 'wt-removed', 'gitdir'),
      `${path.join(wtRoot, '.git')}\n`,
    );

    expect(await probeMissingExternalWorktree('s1', wtRoot, {
      readSessionMeta: async () => ({ worktreePath: wtRoot, projectDir: repo }),
    })).toBe('worktree-missing');

    expect(await probeMissingExternalWorktree('s2', missingChildOfRemoved, {
      readSessionMeta: async () => ({ worktreePath: wtRoot, projectDir: repo }),
    })).toBe('worktree-missing');

    expect(await probeMissingExternalWorktree('s3', deletedChild, {
      readSessionMeta: async () => ({ worktreePath: wtSurviving, projectDir: repo }),
    })).toBe('ordinary');

    expect(await probeMissingExternalWorktree('s4', wtRoot, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
    })).toBe('worktree-missing');

    expect(await probeMissingExternalWorktree('s5', plainMissing, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
    })).toBe('ordinary');

    await fsp.mkdir(path.join(repo, '.git', 'worktrees', 'wt-extra-1'), { recursive: true });
    await fsp.mkdir(path.join(repo, '.git', 'worktrees', 'wt-extra-2'), { recursive: true });
    expect(await probeMissingExternalWorktree('s6', plainMissing, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
      maxEntries: 2,
    })).toBe('unavailable');

    await fsp.writeFile(
      path.join(repo, '.git', 'worktrees', 'wt-extra-1', 'gitdir'),
      `${'x'.repeat(64)}\n`,
    );
    expect(await probeMissingExternalWorktree('s7', plainMissing, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
      maxBytes: 32,
    })).toBe('unavailable');

    expect(await probeMissingExternalWorktree('s8', plainMissing, {
      readSessionMeta: async () => { throw new Error('db busy'); },
    })).toBe('unavailable');

    expect(await probeMissingExternalWorktree('s9', plainMissing, {
      runBounded: async () => { throw Object.assign(new Error('timeout'), { code: 'WORKDIR_PROBE_TIMEOUT' }); },
    })).toBe('unavailable');

    expect(await probeMissingExternalWorktree('s10', plainMissing, {
      timeoutMs: 60,
      readSessionMeta: () => new Promise(() => {}),
    })).toBe('unavailable');

    const [stalled1, stalled2] = await Promise.all([
      probeMissingExternalWorktree('s11', plainMissing, {
        timeoutMs: 40,
        readSessionMeta: () => new Promise(() => {}),
      }),
      probeMissingExternalWorktree('s12', plainMissing, {
        timeoutMs: 40,
        readSessionMeta: () => new Promise(() => {}),
      }),
    ]);
    expect(stalled1).toBe('unavailable');
    expect(stalled2).toBe('unavailable');
    expect((await statWorkingDirectory(root)).isDirectory()).toBe(true);
    expect(await probeMissingExternalWorktree('s13', plainMissing, {
      timeoutMs: 500,
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
    })).toBe('ordinary');
  });

  it.skipIf(process.platform === 'win32')('keeps FIFO gitdir metadata from occupying the shared workdir probe pool', async () => {
    const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-fifo-')));
    roots.push(root);
    const fifoPaths = [0, 1].map((index) => path.join(root, 'repo-' + index, '.git', 'worktrees', 'poison', 'gitdir'));
    for (const [index, fifoPath] of fifoPaths.entries()) {
      await fsp.mkdir(path.dirname(fifoPath), { recursive: true });
      await fsp.writeFile(fifoPath, 'gitdir: ' + path.join(root, 'worktree-' + index, '.git') + '\n');
    }

    type OpenHandle = Awaited<ReturnType<typeof fsp.open>>;
    const blockedOpenResolvers: ((handle: OpenHandle) => void)[] = [];
    const blockedFifoPaths: string[] = [];
    const swappedFifoPaths: string[] = [];
    const openedFifoPaths: string[] = [];
    const fifoPathSet = new Set(fifoPaths.map((fifoPath) => path.resolve(fifoPath)));
    const originalOpen = fsp.open.bind(fsp);
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation((filePath, flags, mode) => {
      const normalizedPath = typeof filePath === 'string' ? path.resolve(filePath) : undefined;
      if (normalizedPath && fifoPathSet.has(normalizedPath)) {
        if (!swappedFifoPaths.includes(normalizedPath)) {
          swappedFifoPaths.push(normalizedPath);
          unlinkSync(normalizedPath);
          execFileSync('mkfifo', [normalizedPath]);
        }
        const nonblocking = typeof flags === 'number' && (flags & fsConstants.O_NONBLOCK) !== 0;
        if (!nonblocking) {
          blockedFifoPaths.push(normalizedPath);
          return new Promise<OpenHandle>((resolve) => blockedOpenResolvers.push(resolve));
        }
        openedFifoPaths.push(normalizedPath);
      }
      return originalOpen(filePath, flags, mode);
    });

    let probeResults: string[] = [];
    let healthyProbe: string | undefined;
    try {
      probeResults = await Promise.all(fifoPaths.map((_, index) => {
        const repo = path.join(root, 'repo-' + index);
        const workingDir = path.join(root, 'missing-' + index);
        return probeMissingExternalWorktree('fifo-session-' + index, workingDir, {
          timeoutMs: 250,
          readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
          readWorktreeMarker: async () => ({ status: 'missing' }),
        });
      }));
      healthyProbe = await runBoundedWorkdirOperation(root, Symbol('healthy-after-fifo'), 150, async () => 'healthy')
        .then((value) => value, (error) => (error as NodeJS.ErrnoException).code ?? 'failed');
    } finally {
      openSpy.mockRestore();
      const fakeHandle = { close: async () => undefined } as OpenHandle;
      for (const unblock of blockedOpenResolvers) unblock(fakeHandle);
      if (blockedOpenResolvers.length > 0) {
        await runBoundedWorkdirOperation(root, Symbol('wait-for-fifo-release'), 2_000, async () => true).catch(() => undefined);
      }
    }

    const expectedFifoPaths = fifoPaths.map((fifoPath) => path.resolve(fifoPath)).sort();
    expect(probeResults).toEqual(['unavailable', 'unavailable']);
    expect([...swappedFifoPaths].sort()).toEqual(expectedFifoPaths);
    expect([...openedFifoPaths].sort()).toEqual(expectedFifoPaths);
    expect(blockedFifoPaths).toEqual([]);
    expect(healthyProbe).toBe('healthy');
  });

  it.each(['root', 'nested', 'inside a surviving worktree', 'case alias'] as const)('does not recreate a missing project used directly as a worktree after observe and restart (%s)', async (location) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-ext-wt-missing-project-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-wt-restart', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'selected-project');
    const parentDir = path.join(root, 'separate', 'projects');
    const projectDir = path.join(parentDir, 'selected-project');
    const workingDir = location === 'nested' ? path.join(projectDir, 'packages', 'app')
      : location === 'case alias' ? path.join(parentDir, 'SELECTED-PROJECT') : projectDir;
    const fallback = path.join(root, 'fallback');
    await fsp.mkdir(gitDir, { recursive: true });
    await fsp.mkdir(location === 'nested' ? workingDir : projectDir, { recursive: true });
    await fsp.writeFile(path.join(projectDir, '.git'), `gitdir: ${gitDir}\n`);
    await fsp.writeFile(path.join(gitDir, 'gitdir'), `${path.join(projectDir, '.git')}\n`);
    if (location === 'inside a surviving worktree') {
      const outerGitDir = path.join(root, 'outer-repo', '.git', 'worktrees', 'outer');
      await fsp.mkdir(outerGitDir, { recursive: true });
      await fsp.writeFile(path.join(parentDir, '.git'), `gitdir: ${outerGitDir}\n`);
      await fsp.writeFile(path.join(outerGitDir, 'commondir'), '../..\n');
      await fsp.writeFile(path.join(outerGitDir, 'gitdir'), `${path.join(parentDir, '.git')}\n`);
    }
    let createdCaseAliasSymlink = false;
    if (location === 'case alias') {
      try {
        await fsp.stat(workingDir);
      } catch {
        await fsp.symlink(projectDir, workingDir, process.platform === 'win32' ? 'junction' : 'dir');
        createdCaseAliasSymlink = true;
      }
    }

    const mkdir = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const allocate = vi.fn(async () => fallback);
    const makeRecovery = () => createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir,
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
        recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
      clearExternalWorktreeMarker: (sid, assertWritable) =>
        clearExternalWorktreeMarker(sid, assertWritable),
      probeExternalWorktree: (sessionId, dir) => probeMissingExternalWorktree(sessionId, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir }),
        readWorktreeMarker: (sid) => readExternalWorktreeMarker(sid),
      }),
    }, allocate);

    const beforeRestart = makeRecovery();
    await beforeRestart.observe('task', workingDir);
    expect(await readExternalWorktreeMarker('task')).toEqual({
      status: 'ok',
      worktreeRoot: await fsp.realpath(projectDir),
      observedWorkingDir: path.resolve(workingDir),
      observedIsWorktreeRoot: location !== 'nested',
    });

    if (createdCaseAliasSymlink) await fsp.rm(workingDir, { force: true });
    await fsp.rm(projectDir, { recursive: true, force: true });

    const afterRestart = makeRecovery();
    expect(await afterRestart.recover('task', workingDir)).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(allocate).toHaveBeenCalledWith('task', workingDir, 'missing-directory', expect.any(Function));
    expect(afterRestart.resolve('task', workingDir)).toBe(fallback);
    await expect(fsp.stat(projectDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.stat(workingDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['plain', 'main-repo'] as const)('preserves ordinary project directory recreation and similarPath hint after observe and restart (%s)', async (kind) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-ord-project-restart-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-ord-restart', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const projectDir = path.join(root, 'my-project');
    const similarSibling = path.join(root, 'my-project-renamed');
    const fallback = path.join(root, 'fallback');
    await fsp.mkdir(kind === 'main-repo' ? path.join(projectDir, '.git') : projectDir, { recursive: true });
    await fsp.mkdir(similarSibling, { recursive: true });

    const mkdir = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const allocate = vi.fn(async () => fallback);
    const makeRecovery = () => createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir,
      realpath: (dir) => fsp.realpath(dir),
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
        recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
      clearExternalWorktreeMarker: (sid, assertWritable) =>
        clearExternalWorktreeMarker(sid, assertWritable),
      probeExternalWorktree: (sessionId, dir) => probeMissingExternalWorktree(sessionId, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir }),
        readWorktreeMarker: (sid) => readExternalWorktreeMarker(sid),
      }),
    }, allocate);

    const beforeRestart = makeRecovery();
    await beforeRestart.observe('ord-task', projectDir);
    expect(await readExternalWorktreeMarker('ord-task')).toEqual({ status: 'missing' });
    await expect(fsp.stat(externalWorktreeMarkerPath('ord-task'))).rejects.toMatchObject({ code: 'ENOENT' });

    await fsp.rm(projectDir, { recursive: true, force: true });

    expect(await probeMissingExternalWorktree('ord-task', projectDir, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir }),
      readWorktreeMarker: (sid) => readExternalWorktreeMarker(sid),
    })).toBe('ordinary');

    const afterRestart = makeRecovery();
    expect(await afterRestart.recover('ord-task', projectDir, async () => similarSibling)).toBe(true);
    expect(mkdir).toHaveBeenCalledWith(projectDir, { recursive: true }, expect.any(Function));
    expect(allocate).not.toHaveBeenCalled();
    expect(afterRestart.isFallback('ord-task', projectDir)).toBe(false);
    expect((await fsp.stat(projectDir)).isDirectory()).toBe(true);
    const note = afterRestart.peek('ord-task') ?? '';
    expect(note).toContain('A similarly named filesystem entry exists at');
    expect(note).toContain(JSON.stringify(similarSibling));
  });

  it('recreates a deleted child directory inside a surviving linked worktree both before and after restart', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-surviving-child-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-surviving-child', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'surviving');
    const worktreeRoot = path.join(root, 'separate', 'surviving-wt');
    const childDir = path.join(worktreeRoot, 'packages', 'app');
    const fallback = path.join(root, 'fallback');
    await fsp.mkdir(gitDir, { recursive: true });
    await fsp.mkdir(childDir, { recursive: true });
    await fsp.writeFile(path.join(worktreeRoot, '.git'), `gitdir: ${gitDir}\n`);
    await fsp.writeFile(path.join(gitDir, 'gitdir'), `${path.join(worktreeRoot, '.git')}\n`);

    const mkdir = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const allocate = vi.fn(async () => fallback);
    const makeRecovery = () => createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir,
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
        recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
      clearExternalWorktreeMarker: (sid, assertWritable) =>
        clearExternalWorktreeMarker(sid, assertWritable),
      probeExternalWorktree: (sessionId, dir) => probeMissingExternalWorktree(sessionId, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir: worktreeRoot }),
        readWorktreeMarker: (sid) => readExternalWorktreeMarker(sid),
      }),
    }, allocate);

    const beforeRestart = makeRecovery();
    await beforeRestart.observe('child-task', childDir);
    await fsp.rm(childDir, { recursive: true, force: true });

    expect(await probeMissingExternalWorktree('child-task', childDir, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: worktreeRoot }),
      readWorktreeMarker: (sid) => readExternalWorktreeMarker(sid),
    })).toBe('ordinary');

    const afterRestart = makeRecovery();
    expect(await afterRestart.recover('child-task', childDir)).toBe(true);
    expect(mkdir).toHaveBeenCalledWith(childDir, { recursive: true }, expect.any(Function));
    expect(allocate).not.toHaveBeenCalled();
    expect((await fsp.stat(childDir)).isDirectory()).toBe(true);

    await fsp.rm(childDir, { recursive: true, force: true });
    expect(await beforeRestart.recover('child-task', childDir)).toBe(true);
    expect(allocate).not.toHaveBeenCalled();
    expect((await fsp.stat(childDir)).isDirectory()).toBe(true);
  });

  it('does not fold differing case on case-sensitive paths when probing missing directories', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-case-sensitive-probe-'));
    roots.push(root);
    const parent = path.join(root, 'parent');
    const survivingLower = path.join(parent, 'project');
    const missingUpper = path.join(parent, 'Project');
    const missingSubOfLower = path.join(survivingLower, 'sub');
    await fsp.mkdir(survivingLower, { recursive: true });
    const realParent = await fsp.realpath(parent);

    expect(await probeMissingExternalWorktree('case-1', missingSubOfLower, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: missingUpper }),
    })).toBe('ordinary');

    expect(await probeMissingExternalWorktree('case-2', missingSubOfLower, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: survivingLower }),
      readWorktreeMarker: async () => ({
        status: 'ok',
        worktreeRoot: path.join(realParent, 'Project'),
        observedWorkingDir: missingUpper,
        observedIsWorktreeRoot: true,
      }),
    })).toBe('ordinary');

    if (process.platform !== 'win32') {
      const missingLowerChild = path.join(parent, 'absent-lower', 'sub');
      const missingUpperRoot = path.join(realParent, 'ABSENT-LOWER');
      expect(await probeMissingExternalWorktree('case-3', missingLowerChild, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir: path.join(parent, 'absent-lower') }),
        readWorktreeMarker: async () => ({
          status: 'ok',
          worktreeRoot: missingUpperRoot,
          observedWorkingDir: path.join(parent, 'ABSENT-LOWER'),
          observedIsWorktreeRoot: true,
        }),
      })).toBe('ordinary');
    }
  });

  it('skips marker persistence when canRecreateDirectory returns false, cleans up rejected atomic writes, isolates owners, and fails closed on corrupt markers', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-marker-guards-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    let activeOwner = 'owner-a';
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: activeOwner, generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'guard-wt');
    const worktree = path.join(root, 'guard-wt');
    await fsp.mkdir(gitDir, { recursive: true });
    await fsp.mkdir(worktree, { recursive: true });
    await fsp.writeFile(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);

    const recordSpy = vi.fn(recordExternalWorktreeMarker);
    const recovery = createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir: vi.fn(),
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker: recordSpy,
      canRecreateDirectory: () => false,
    });
    await recovery.observe('blocked-session', worktree);
    expect(recordSpy).not.toHaveBeenCalled();
    expect(await readExternalWorktreeMarker('blocked-session')).toEqual({ status: 'missing' });

    const realWorktree = await fsp.realpath(worktree);
    let checks = 0;
    expect(await recordExternalWorktreeMarker('rejected-rename', realWorktree, worktree, true, () => {
      checks += 1;
      if (checks >= 4) throw new Error('hold activated before rename');
    })).toBe(false);
    expect(await readExternalWorktreeMarker('rejected-rename')).toEqual({ status: 'missing' });
    const markerDir = path.dirname(externalWorktreeMarkerPath('rejected-rename'));
    const leftovers = await fsp.readdir(markerDir).catch(() => []);
    expect(leftovers).toEqual([]);

    expect(await recordExternalWorktreeMarker('owner-session', realWorktree, worktree, true)).toBe(true);
    expect(await readExternalWorktreeMarker('owner-session')).toEqual({
      status: 'ok',
      worktreeRoot: realWorktree,
      observedWorkingDir: path.resolve(worktree),
      observedIsWorktreeRoot: true,
    });

    activeOwner = 'owner-b';
    expect(await readExternalWorktreeMarker('owner-session')).toEqual({ status: 'missing' });
    activeOwner = 'owner-a';

    const corruptPath = externalWorktreeMarkerPath('corrupt-session');
    await fsp.mkdir(path.dirname(corruptPath), { recursive: true });
    await fsp.writeFile(corruptPath, '{not-json');
    expect(await readExternalWorktreeMarker('corrupt-session')).toEqual({ status: 'unavailable' });
    expect(await probeMissingExternalWorktree('corrupt-session', path.join(root, 'missing-dir'), {
      readWorktreeMarker: (sid) => readExternalWorktreeMarker(sid),
    })).toBe('unavailable');

    await fsp.writeFile(corruptPath, JSON.stringify({
      version: 1,
      sessionId: 'wrong-session',
      worktreeRoot: realWorktree,
      observedWorkingDir: path.resolve(worktree),
      observedIsWorktreeRoot: true,
    }));
    expect(await readExternalWorktreeMarker('corrupt-session')).toEqual({ status: 'unavailable' });

    await fsp.writeFile(corruptPath, JSON.stringify({
      version: 1,
      sessionId: 'corrupt-session',
      worktreeRoot: 'relative/path',
      observedWorkingDir: path.resolve(worktree),
      observedIsWorktreeRoot: true,
    }));
    expect(await readExternalWorktreeMarker('corrupt-session')).toEqual({ status: 'unavailable' });

    await fsp.writeFile(corruptPath, JSON.stringify({
      version: 1,
      sessionId: 'corrupt-session',
      worktreeRoot: realWorktree,
      observedWorkingDir: path.resolve(worktree),
    }));
    expect(await readExternalWorktreeMarker('corrupt-session')).toEqual({ status: 'unavailable' });
  });

  it('retries marker persistence on subsequent observe after hold release or transient write failure without re-probing', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-marker-retry-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-retry', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'retry-wt');
    const worktree = path.join(root, 'separate', 'retry-wt');
    const transientWorktree = path.join(root, 'separate', 'transient-wt');
    const fallback = path.join(root, 'fallback');
    await Promise.all([
      fsp.mkdir(gitDir, { recursive: true }),
      fsp.mkdir(worktree, { recursive: true }),
      fsp.mkdir(transientWorktree, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    await fsp.writeFile(path.join(transientWorktree, '.git'), `gitdir: ${gitDir}\n`);

    let held = true;
    const statSpy = vi.fn((dir: string) => fsp.stat(dir));
    const resolveSpy = vi.fn((dir: string) => resolveLinkedGitWorktreeRoot(dir));
    const recordSpy = vi.fn((sid: string, wtRoot: string, observedDir: string, isRoot: boolean, assertWritable?: () => void) =>
      recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
    );
    const makeRecovery = () => createWorkingDirectoryRecovery({
      stat: statSpy,
      mkdir: vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts)),
      resolveLinkedGitWorktreeRoot: resolveSpy,
      recordExternalWorktreeMarker: recordSpy,
      clearExternalWorktreeMarker: (sid, assertWritable) => clearExternalWorktreeMarker(sid, assertWritable),
      probeExternalWorktree: (sid, dir) => probeMissingExternalWorktree(sid, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir: dir }),
        readWorktreeMarker: (id) => readExternalWorktreeMarker(id),
      }),
      canRecreateDirectory: () => !held,
    }, vi.fn(async () => fallback));

    const beforeRestart = makeRecovery();
    await beforeRestart.observe('held-retry', worktree);
    expect(recordSpy).not.toHaveBeenCalled();
    expect(await readExternalWorktreeMarker('held-retry')).toEqual({ status: 'missing' });
    expect(statSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    held = false;
    await beforeRestart.observe('held-retry', worktree);
    expect(statSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(await readExternalWorktreeMarker('held-retry')).toEqual({
      status: 'ok',
      worktreeRoot: await fsp.realpath(worktree),
      observedWorkingDir: path.resolve(worktree),
      observedIsWorktreeRoot: true,
    });

    await beforeRestart.observe('held-retry', worktree);
    expect(recordSpy).toHaveBeenCalledTimes(1);

    await fsp.rm(worktree, { recursive: true, force: true });
    const mkdirAfter = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const allocateAfter = vi.fn(async () => fallback);
    const afterRestart = createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir: mkdirAfter,
      probeExternalWorktree: (sid, dir) => probeMissingExternalWorktree(sid, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir: worktree }),
        readWorktreeMarker: (id) => readExternalWorktreeMarker(id),
      }),
    }, allocateAfter);
    expect(await afterRestart.recover('held-retry', worktree)).toBe(true);
    expect(mkdirAfter).not.toHaveBeenCalled();
    expect(allocateAfter).toHaveBeenCalledWith('held-retry', worktree, 'missing-directory', expect.any(Function));
    await expect(fsp.stat(worktree)).rejects.toMatchObject({ code: 'ENOENT' });

    let failOnce = true;
    const transientStat = vi.fn((dir: string) => fsp.stat(dir));
    const transientResolve = vi.fn((dir: string) => resolveLinkedGitWorktreeRoot(dir));
    const transientRecord = vi.fn(async (sid: string, wtRoot: string, observedDir: string, isRoot: boolean, assertWritable?: () => void) => {
      if (failOnce) {
        failOnce = false;
        return false;
      }
      return recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable);
    });
    const transientRecovery = createWorkingDirectoryRecovery({
      stat: transientStat,
      mkdir: vi.fn(),
      resolveLinkedGitWorktreeRoot: transientResolve,
      recordExternalWorktreeMarker: transientRecord,
    });
    await transientRecovery.observe('transient-retry', transientWorktree);
    expect(transientRecord).toHaveBeenCalledTimes(1);
    expect(await readExternalWorktreeMarker('transient-retry')).toEqual({ status: 'missing' });

    await transientRecovery.observe('transient-retry', transientWorktree);
    expect(transientStat).toHaveBeenCalledTimes(1);
    expect(transientResolve).toHaveBeenCalledTimes(1);
    expect(transientRecord).toHaveBeenCalledTimes(2);
    expect(await readExternalWorktreeMarker('transient-retry')).toEqual({
      status: 'ok',
      worktreeRoot: await fsp.realpath(transientWorktree),
      observedWorkingDir: path.resolve(transientWorktree),
      observedIsWorktreeRoot: true,
    });
  });

  it('falls back when a symlink pointing directly to a surviving worktree root is deleted, while recreating deleted real subdirectories under it', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-symlink-root-removed-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-symlink-root', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'phys-wt');
    const physicalWt = path.join(root, 'physical', 'wt');
    const physicalSub = path.join(physicalWt, 'sub');
    const aliasDir = path.join(root, 'projects', 'alias');
    const aliasSub = path.join(aliasDir, 'sub');
    const fallbackRoot = path.join(root, 'fallback-root');
    const fallbackRestart = path.join(root, 'fallback-restart');
    await Promise.all([
      fsp.mkdir(gitDir, { recursive: true }),
      fsp.mkdir(physicalSub, { recursive: true }),
      fsp.mkdir(path.dirname(aliasDir), { recursive: true }),
    ]);
    await fsp.writeFile(path.join(physicalWt, '.git'), `gitdir: ${gitDir}\n`);
    await fsp.symlink(physicalWt, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');

    const mkdirSub = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const allocateSub = vi.fn(async () => path.join(root, 'unexpected-sub-fallback'));
    const makeSubRecovery = () => createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir: mkdirSub,
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
        recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
      clearExternalWorktreeMarker: (sid, assertWritable) => clearExternalWorktreeMarker(sid, assertWritable),
      probeExternalWorktree: (sid, dir) => probeMissingExternalWorktree(sid, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir: aliasDir }),
        readWorktreeMarker: (id) => readExternalWorktreeMarker(id),
      }),
    }, allocateSub);

    const subInProcess = makeSubRecovery();
    await subInProcess.observe('alias-sub-session', aliasSub);
    expect(await readExternalWorktreeMarker('alias-sub-session')).toEqual({
      status: 'ok',
      worktreeRoot: await fsp.realpath(physicalWt),
      observedWorkingDir: path.resolve(aliasSub),
      observedIsWorktreeRoot: false,
    });
    await fsp.rm(physicalSub, { recursive: true, force: true });
    expect(await subInProcess.recover('alias-sub-session', aliasSub)).toBe(true);
    expect(allocateSub).not.toHaveBeenCalled();
    expect((await fsp.stat(aliasSub)).isDirectory()).toBe(true);

    await fsp.rm(physicalSub, { recursive: true, force: true });
    const subAfterRestart = makeSubRecovery();
    expect(await subAfterRestart.recover('alias-sub-session', aliasSub)).toBe(true);
    expect(allocateSub).not.toHaveBeenCalled();
    expect((await fsp.stat(aliasSub)).isDirectory()).toBe(true);

    const mkdirRoot = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const allocateRootInProcess = vi.fn(async () => fallbackRoot);
    const rootInProcess = createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir: mkdirRoot,
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
        recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
      clearExternalWorktreeMarker: (sid, assertWritable) => clearExternalWorktreeMarker(sid, assertWritable),
      probeExternalWorktree: (sid, dir) => probeMissingExternalWorktree(sid, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir: aliasDir }),
        readWorktreeMarker: (id) => readExternalWorktreeMarker(id),
      }),
    }, allocateRootInProcess);

    await rootInProcess.observe('alias-root-session', aliasDir);
    expect(await readExternalWorktreeMarker('alias-root-session')).toEqual({
      status: 'ok',
      worktreeRoot: await fsp.realpath(physicalWt),
      observedWorkingDir: path.resolve(aliasDir),
      observedIsWorktreeRoot: true,
    });

    await fsp.unlink(aliasDir);
    expect((await fsp.stat(physicalWt)).isDirectory()).toBe(true);

    expect(await rootInProcess.recover('alias-root-session', aliasDir)).toBe(true);
    expect(mkdirRoot).not.toHaveBeenCalled();
    expect(allocateRootInProcess).toHaveBeenCalledWith('alias-root-session', aliasDir, 'missing-directory', expect.any(Function));
    expect(rootInProcess.resolve('alias-root-session', aliasDir)).toBe(fallbackRoot);
    await expect(fsp.lstat(aliasDir)).rejects.toMatchObject({ code: 'ENOENT' });

    const allocateRootAfterRestart = vi.fn(async () => fallbackRestart);
    const rootAfterRestart = createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir: mkdirRoot,
      probeExternalWorktree: (sid, dir) => probeMissingExternalWorktree(sid, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir: aliasDir }),
        readWorktreeMarker: (id) => readExternalWorktreeMarker(id),
      }),
    }, allocateRootAfterRestart);
    expect(await rootAfterRestart.recover('alias-root-session', aliasDir)).toBe(true);
    expect(mkdirRoot).not.toHaveBeenCalled();
    expect(allocateRootAfterRestart).toHaveBeenCalledWith('alias-root-session', aliasDir, 'missing-directory', expect.any(Function));
    expect(rootAfterRestart.resolve('alias-root-session', aliasDir)).toBe(fallbackRestart);
    await expect(fsp.lstat(aliasDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['in-process', 'restart'] as const)('uses a fallback after a parent alias is removed for a worktree subdirectory (%s)', async (mode) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-parent-alias-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'parent-alias-owner', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const physicalParent = path.join(root, 'physical');
    const worktree = path.join(physicalParent, 'worktree');
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'external');
    const alias = path.join(root, 'alias');
    const workingDir = path.join(alias, 'worktree', 'sub');
    await fsp.mkdir(path.join(worktree, 'sub'), { recursive: true });
    await fsp.mkdir(gitDir, { recursive: true });
    await fsp.writeFile(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    await fsp.symlink(physicalParent, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const mkdir = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const fallback = path.join(root, 'fallback');
    const allocate = vi.fn(async () => fallback);
    const makeRecovery = () => createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir,
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker,
      probeExternalWorktree: (sid, dir) => probeMissingExternalWorktree(sid, dir, {
        readSessionMeta: async () => ({ projectDir: path.join(root, 'repo') }),
        readWorktreeMarker: readExternalWorktreeMarker,
      }),
    }, allocate);
    const observed = makeRecovery();
    await observed.observe('parent-alias-session', workingDir);
    expect(await readExternalWorktreeMarker('parent-alias-session')).toEqual({
      status: 'ok',
      worktreeRoot: await fsp.realpath(worktree),
      observedWorkingDir: path.resolve(workingDir),
      observedIsWorktreeRoot: false,
    });
    await fsp.unlink(alias);
    const recovery = mode === 'restart' ? makeRecovery() : observed;
    expect(await recovery.recover('parent-alias-session', workingDir)).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(allocate).toHaveBeenCalledWith('parent-alias-session', workingDir, 'missing-directory', expect.any(Function));
    expect(recovery.resolve('parent-alias-session', workingDir)).toBe(fallback);
    expect((await fsp.stat(path.join(worktree, 'sub'))).isDirectory()).toBe(true);
    await expect(fsp.lstat(alias)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('clears stale worktree markers once replaced by an ordinary main repo and preserves markers on unavailable observation', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-marker-clear-ordinary-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-clear-ordinary', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'slot');
    const projectDir = path.join(root, 'workspace', 'my-app');
    const similarSibling = path.join(root, 'workspace', 'my-app-backup');
    const fallback = path.join(root, 'fallback');
    await Promise.all([
      fsp.mkdir(gitDir, { recursive: true }),
      fsp.mkdir(projectDir, { recursive: true }),
      fsp.mkdir(similarSibling, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(projectDir, '.git'), `gitdir: ${gitDir}\n`);

    const makeRecovery = (overrides?: {
      resolve?: typeof resolveLinkedGitWorktreeRoot;
      canRecreate?: () => boolean;
      mkdir?: (dir: string, opts: { recursive: true }) => Promise<unknown>;
      allocate?: () => Promise<string>;
    }) => createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir: overrides?.mkdir ?? ((dir, opts) => fsp.mkdir(dir, opts)),
      realpath: (dir) => fsp.realpath(dir),
      resolveLinkedGitWorktreeRoot: overrides?.resolve ?? ((dir) => resolveLinkedGitWorktreeRoot(dir)),
      recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
        recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
      clearExternalWorktreeMarker: (sid, assertWritable) => clearExternalWorktreeMarker(sid, assertWritable),
      probeExternalWorktree: (sid, dir) => probeMissingExternalWorktree(sid, dir, {
        readSessionMeta: async () => ({ worktreePath: null, projectDir }),
        readWorktreeMarker: (id) => readExternalWorktreeMarker(id),
      }),
      canRecreateDirectory: overrides?.canRecreate,
    }, overrides?.allocate ?? (async () => fallback));

    const first = makeRecovery();
    await first.observe('replaced-session', projectDir);
    const savedMarker = await readExternalWorktreeMarker('replaced-session');
    expect(savedMarker).toEqual({
      status: 'ok',
      worktreeRoot: await fsp.realpath(projectDir),
      observedWorkingDir: path.resolve(projectDir),
      observedIsWorktreeRoot: true,
    });

    await fsp.rm(projectDir, { recursive: true, force: true });
    await fsp.mkdir(path.join(projectDir, '.git'), { recursive: true });

    const unavailableObserver = makeRecovery({
      resolve: async () => ({ status: 'unavailable' }),
    });
    await unavailableObserver.observe('replaced-session', projectDir);
    expect(await readExternalWorktreeMarker('replaced-session')).toEqual(savedMarker);

    let blocked = true;
    const secondAfterRestart = makeRecovery({ canRecreate: () => !blocked });
    await secondAfterRestart.observe('replaced-session', projectDir);
    expect(await readExternalWorktreeMarker('replaced-session')).toEqual(savedMarker);

    blocked = false;
    await secondAfterRestart.observe('replaced-session', projectDir);
    expect(await readExternalWorktreeMarker('replaced-session')).toEqual({ status: 'missing' });

    await fsp.rm(projectDir, { recursive: true, force: true });
    const mkdirSpy = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const allocateSpy = vi.fn(async () => fallback);
    const thirdAfterRestart = makeRecovery({ mkdir: mkdirSpy, allocate: allocateSpy });
    expect(await thirdAfterRestart.recover('replaced-session', projectDir, async () => similarSibling)).toBe(true);
    expect(mkdirSpy).toHaveBeenCalledWith(projectDir, { recursive: true }, expect.any(Function));
    expect(allocateSpy).not.toHaveBeenCalled();
    expect((await fsp.stat(projectDir)).isDirectory()).toBe(true);
    const note = thirdAfterRestart.peek('replaced-session') ?? '';
    expect(note).toContain('A similarly named filesystem entry exists at');
    expect(note).toContain(JSON.stringify(similarSibling));
  });

  it('bounds stalled marker writes by timeout, prevents late rename, cleans up temp files, and allows subsequent retry', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-marker-timeout-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-timeout', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'timeout-wt');
    const worktree = path.join(root, 'timeout-wt');
    await Promise.all([
      fsp.mkdir(gitDir, { recursive: true }),
      fsp.mkdir(worktree, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);

    let releaseWrite!: () => void;
    let stallActive = true;
    const realWriteFile = fsp.writeFile.bind(fsp);
    const writeSpy = vi.spyOn(fsp, 'writeFile').mockImplementation((async (filePath, data, options) => {
      await realWriteFile(filePath, data, options);
      if (stallActive && typeof filePath === 'string' && filePath.includes('worktree-markers') && filePath.endsWith('.tmp')) {
        stallActive = false;
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      }
    }) as typeof fsp.writeFile);

    try {
      const recovery = createWorkingDirectoryRecovery({
        stat: (dir) => fsp.stat(dir),
        mkdir: vi.fn(),
        resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
        recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
          recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable, 40),
      });

      await recovery.observe('stalled-marker', worktree);
      expect(await readExternalWorktreeMarker('stalled-marker')).toEqual({ status: 'missing' });
      expect(releaseWrite).toBeTypeOf('function');

      const markerDir = path.dirname(externalWorktreeMarkerPath('stalled-marker'));
      releaseWrite();
      await vi.waitFor(async () => {
        expect(await fsp.readdir(markerDir)).toEqual([]);
      });
      expect(await readExternalWorktreeMarker('stalled-marker')).toEqual({ status: 'missing' });

      writeSpy.mockRestore();
      await recovery.observe('stalled-marker', worktree);
      expect(await readExternalWorktreeMarker('stalled-marker')).toEqual({
        status: 'ok',
        worktreeRoot: await fsp.realpath(worktree),
        observedWorkingDir: path.resolve(worktree),
        observedIsWorktreeRoot: true,
      });
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('serializes marker mutations per target path so timed-out rename or unlink cannot overwrite or delete a newer marker', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-marker-serialize-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-serialize', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const oldRoot = path.join(root, 'wt-old');
    const newRoot = path.join(root, 'wt-new');
    const renameTarget = externalWorktreeMarkerPath('serial-rename');
    const unlinkTarget = externalWorktreeMarkerPath('serial-unlink');

    let releaseRename!: () => void;
    let interceptRename = true;
    const realRename = fsp.rename.bind(fsp);
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation((async (oldPath, newPath) => {
      if (interceptRename && String(newPath) === renameTarget) {
        interceptRename = false;
        await new Promise<void>((resolve) => {
          releaseRename = resolve;
        });
      }
      return realRename(oldPath, newPath);
    }) as typeof fsp.rename);

    try {
      const firstWriteResult = await recordExternalWorktreeMarker('serial-rename', oldRoot, oldRoot, true, undefined, 40);
      expect(firstWriteResult).toBe(false);
      expect(releaseRename).toBeTypeOf('function');

      const secondWritePending = recordExternalWorktreeMarker('serial-rename', newRoot, newRoot, true, undefined, 1_500);
      releaseRename();
      expect(await secondWritePending).toBe(true);
      expect(await readExternalWorktreeMarker('serial-rename')).toEqual({
        status: 'ok',
        worktreeRoot: newRoot,
        observedWorkingDir: path.resolve(newRoot),
        observedIsWorktreeRoot: true,
      });
    } finally {
      renameSpy.mockRestore();
    }

    expect(await recordExternalWorktreeMarker('serial-unlink', oldRoot, oldRoot, true)).toBe(true);

    let releaseUnlink!: () => void;
    let interceptUnlink = true;
    const realUnlink = fsp.unlink.bind(fsp);
    const unlinkSpy = vi.spyOn(fsp, 'unlink').mockImplementation((async (filePath) => {
      if (interceptUnlink && String(filePath) === unlinkTarget) {
        interceptUnlink = false;
        await new Promise<void>((resolve) => {
          releaseUnlink = resolve;
        });
      }
      return realUnlink(filePath);
    }) as typeof fsp.unlink);

    try {
      const firstClearResult = await clearExternalWorktreeMarker('serial-unlink', undefined, 40);
      expect(firstClearResult).toBe(false);
      expect(releaseUnlink).toBeTypeOf('function');

      const secondWritePending = recordExternalWorktreeMarker('serial-unlink', newRoot, newRoot, true, undefined, 1_500);
      releaseUnlink();
      expect(await secondWritePending).toBe(true);
      expect(await readExternalWorktreeMarker('serial-unlink')).toEqual({
        status: 'ok',
        worktreeRoot: newRoot,
        observedWorkingDir: path.resolve(newRoot),
        observedIsWorktreeRoot: true,
      });
    } finally {
      unlinkSpy.mockRestore();
    }
  });

  it('keeps concurrent recover alive during observe marker sync and retries observation after an unavailable probe', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-concurrent-observe-recover-'));
    roots.push(root);
    const userDataDir = path.join(root, 'user-data');
    configureUserDataDir(userDataDir);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'owner-concurrent', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => path.join(userDataDir, 'no-owner'),
    });
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'conc-wt');
    const worktree1 = path.join(root, 'conc-wt-1');
    const worktree2 = path.join(root, 'conc-wt-2');
    const fallback = path.join(root, 'fallback');
    await Promise.all([
      fsp.mkdir(gitDir, { recursive: true }),
      fsp.mkdir(worktree1, { recursive: true }),
      fsp.mkdir(worktree2, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(worktree1, '.git'), `gitdir: ${gitDir}\n`);
    await fsp.writeFile(path.join(worktree2, '.git'), `gitdir: ${gitDir}\n`);

    let held = true;
    let releaseLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let resumeLookup!: () => void;
    const findFallback = vi.fn(async () => {
      releaseLookup();
      await new Promise<void>((resolve) => {
        resumeLookup = resolve;
      });
      return undefined;
    });
    const allocate = vi.fn(async () => fallback);
    const recovery = createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir: vi.fn(),
      findFallback,
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
        recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
      clearExternalWorktreeMarker: (sid, assertWritable) => clearExternalWorktreeMarker(sid, assertWritable),
      canRecreateDirectory: () => !held,
    }, allocate);

    await recovery.observe('conc-task', worktree1);
    expect(await readExternalWorktreeMarker('conc-task')).toEqual({ status: 'missing' });

    await fsp.rm(worktree1, { recursive: true, force: true });
    held = false;
    const recoverPending = recovery.recover('conc-task', worktree1);
    await lookupStarted;

    await recovery.observe('conc-task', worktree1);
    expect(await readExternalWorktreeMarker('conc-task')).toEqual({
      status: 'ok',
      worktreeRoot: expect.any(String),
      observedWorkingDir: path.resolve(worktree1),
      observedIsWorktreeRoot: true,
    });

    resumeLookup();
    expect(await recoverPending).toBe(true);
    expect(allocate).toHaveBeenCalledWith('conc-task', worktree1, 'missing-directory', expect.any(Function));
    expect(recovery.resolve('conc-task', worktree1)).toBe(fallback);

    let failUnavailableOnce = true;
    const statSpy = vi.fn((dir: string) => fsp.stat(dir));
    const resolveSpy = vi.fn(async (dir: string) => {
      if (failUnavailableOnce) {
        failUnavailableOnce = false;
        return { status: 'unavailable' as const };
      }
      return resolveLinkedGitWorktreeRoot(dir);
    });
    const retryRecovery = createWorkingDirectoryRecovery({
      stat: statSpy,
      mkdir: vi.fn(),
      resolveLinkedGitWorktreeRoot: resolveSpy,
      recordExternalWorktreeMarker: (sid, wtRoot, observedDir, isRoot, assertWritable) =>
        recordExternalWorktreeMarker(sid, wtRoot, observedDir, isRoot, assertWritable),
      clearExternalWorktreeMarker: (sid, assertWritable) => clearExternalWorktreeMarker(sid, assertWritable),
    });

    await retryRecovery.observe('unavail-retry', worktree2);
    expect(statSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(await readExternalWorktreeMarker('unavail-retry')).toEqual({ status: 'missing' });

    await retryRecovery.observe('unavail-retry', worktree2);
    expect(statSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).toHaveBeenCalledTimes(2);
    expect(await readExternalWorktreeMarker('unavail-retry')).toEqual({
      status: 'ok',
      worktreeRoot: await fsp.realpath(worktree2),
      observedWorkingDir: path.resolve(worktree2),
      observedIsWorktreeRoot: true,
    });

    await retryRecovery.observe('unavail-retry', worktree2);
    expect(resolveSpy).toHaveBeenCalledTimes(2);
  });

  it('resolves enclosing linked git worktree roots through nested repositories, submodules, and deep paths', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-root-walk-'));
    roots.push(root);
    const outerWt = path.join(root, 'outer-wt');
    const nestedChild = path.join(outerWt, 'packages', 'app');
    const nestedMainRepoChild = path.join(outerWt, 'embedded-repo', 'src');
    const nestedSubmoduleChild = path.join(outerWt, 'embedded-sub', 'src');
    await Promise.all([
      fsp.mkdir(nestedChild, { recursive: true }),
      fsp.mkdir(path.join(outerWt, 'embedded-repo', '.git'), { recursive: true }),
      fsp.mkdir(nestedMainRepoChild, { recursive: true }),
      fsp.mkdir(nestedSubmoduleChild, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(outerWt, '.git'), 'gitdir: /repo/.git/worktrees/outer\n');
    await fsp.writeFile(path.join(outerWt, 'embedded-sub', '.git'), 'gitdir: ../../.git/modules/embedded-sub\n');

    const realOuterWt = await fsp.realpath(outerWt);
    expect(await resolveLinkedGitWorktreeRoot(outerWt)).toEqual({ status: 'linked', root: realOuterWt, isRoot: true });
    expect(await resolveLinkedGitWorktreeRoot(nestedChild)).toEqual({ status: 'linked', root: realOuterWt, isRoot: false });
    expect(await resolveLinkedGitWorktreeRoot(nestedMainRepoChild)).toEqual({ status: 'linked', root: realOuterWt, isRoot: false });
    expect(await resolveLinkedGitWorktreeRoot(nestedSubmoduleChild)).toEqual({ status: 'linked', root: realOuterWt, isRoot: false });

    const segments = Array.from({ length: 16 }, (_, idx) => `d${idx + 1}`);
    const tooDeep = path.join(outerWt, ...segments);
    const atLimit = path.join(outerWt, ...segments.slice(0, 15));
    await fsp.mkdir(tooDeep, { recursive: true });
    expect(await resolveLinkedGitWorktreeRoot(atLimit)).toEqual({ status: 'linked', root: realOuterWt, isRoot: false });
    expect(await resolveLinkedGitWorktreeRoot(tooDeep)).toEqual({ status: 'linked', root: realOuterWt, isRoot: false });
    expect(await resolveLinkedGitWorktreeRoot(outerWt, {
      runBounded: async () => { throw Object.assign(new Error('timeout'), { code: 'WORKDIR_PROBE_TIMEOUT' }); },
    })).toEqual({ status: 'unavailable' });
  });

  it('fails closed when a nested .git entry cannot be confirmed instead of returning an enclosing linked worktree', async () => {
    const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-root-unconfirmed-')));
    roots.push(root);
    const outerWt = path.join(root, 'outer-wt');
    const innerWt = path.join(outerWt, 'inner-wt');
    const nestedChild = path.join(innerWt, 'packages', 'app');
    const innerDotGit = path.join(innerWt, '.git');
    const repo = path.join(root, 'repo');
    await Promise.all([
      fsp.mkdir(path.join(repo, '.git', 'worktrees', 'outer'), { recursive: true }),
      fsp.mkdir(path.join(repo, '.git', 'worktrees', 'inner'), { recursive: true }),
      fsp.mkdir(nestedChild, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(outerWt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'outer')}\n`);
    await fsp.writeFile(innerDotGit, `gitdir: ${path.join(repo, '.git', 'worktrees', 'inner')}\n`);
    const realOuterWt = await fsp.realpath(outerWt);
    const realInnerWt = await fsp.realpath(innerWt);

    expect(await resolveLinkedGitWorktreeRoot(nestedChild)).toEqual({ status: 'linked', root: realInnerWt, isRoot: false });

    const originalLstat = fsp.lstat.bind(fsp);
    const lstatSpy = vi.spyOn(fsp, 'lstat').mockImplementation((async (filePath, options) => {
      if (typeof filePath === 'string' && path.resolve(filePath) === path.resolve(innerDotGit)) {
        throw Object.assign(new Error('temporarily unreadable'), { code: 'EACCES' });
      }
      return originalLstat(filePath, options);
    }) as typeof fsp.lstat);
    try {
      expect(await resolveLinkedGitWorktreeRoot(nestedChild)).toEqual({ status: 'unavailable' });
      expect(await probeLinkedGitWorktree(nestedChild)).toBe(false);
    } finally {
      lstatSpy.mockRestore();
    }

    const originalOpen = fsp.open.bind(fsp);
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation((filePath, flags, mode) => {
      if (typeof filePath === 'string' && path.resolve(filePath) === path.resolve(innerDotGit)) {
        return Promise.reject(Object.assign(new Error('temporarily unreadable'), { code: 'EACCES' }));
      }
      return originalOpen(filePath, flags, mode);
    });
    try {
      expect(await resolveLinkedGitWorktreeRoot(nestedChild)).toEqual({ status: 'unavailable' });
    } finally {
      openSpy.mockRestore();
    }

    const oversizedPointer = `gitdir: ${path.join(repo, '.git', 'worktrees', 'inner')}-${'x'.repeat(600)}\n`;
    for (const invalidPointer of ['', 'gitdir:  \n', 'gitd', oversizedPointer]) {
      await fsp.writeFile(innerDotGit, invalidPointer);
      expect(await resolveLinkedGitWorktreeRoot(nestedChild)).toEqual({ status: 'unavailable' });
    }

    await fsp.rm(innerDotGit);
    expect(await resolveLinkedGitWorktreeRoot(nestedChild)).toEqual({ status: 'linked', root: realOuterWt, isRoot: false });
  });

  it('preserves an inner worktree marker when a nested .git becomes unavailable during observation', async () => {
    const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-marker-unconfirmed-')));
    roots.push(root);
    const outerWt = path.join(root, 'outer-wt');
    const innerWt = path.join(outerWt, 'inner-wt');
    const workingDir = path.join(innerWt, 'packages', 'app');
    const innerDotGit = path.join(innerWt, '.git');
    const repo = path.join(root, 'repo');
    await Promise.all([
      fsp.mkdir(path.join(repo, '.git', 'worktrees', 'outer'), { recursive: true }),
      fsp.mkdir(path.join(repo, '.git', 'worktrees', 'inner'), { recursive: true }),
      fsp.mkdir(workingDir, { recursive: true }),
    ]);
    await fsp.writeFile(path.join(outerWt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'outer')}\n`);
    await fsp.writeFile(innerDotGit, `gitdir: ${path.join(repo, '.git', 'worktrees', 'inner')}\n`);
    const realInnerWt = await fsp.realpath(innerWt);

    const records: { root: string; observedWorkingDir: string; observedIsWorktreeRoot: boolean }[] = [];
    const recordMarker = vi.fn(async (
      _sessionId: string,
      worktreeRoot: string,
      observedWorkingDir: string,
      observedIsWorktreeRoot: boolean,
    ) => {
      records.push({ root: worktreeRoot, observedWorkingDir, observedIsWorktreeRoot });
      return true;
    });
    const makeRecovery = () => createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir: vi.fn(),
      resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
      recordExternalWorktreeMarker: recordMarker,
    });

    await makeRecovery().observe('nested-marker-session', workingDir);
    expect(records).toEqual([{
      root: realInnerWt,
      observedWorkingDir: path.resolve(workingDir),
      observedIsWorktreeRoot: false,
    }]);

    const originalLstat = fsp.lstat.bind(fsp);
    const lstatSpy = vi.spyOn(fsp, 'lstat').mockImplementation((async (filePath, options) => {
      if (typeof filePath === 'string' && path.resolve(filePath) === path.resolve(innerDotGit)) {
        throw Object.assign(new Error('temporarily unreadable'), { code: 'EACCES' });
      }
      return originalLstat(filePath, options);
    }) as typeof fsp.lstat);
    const afterRestart = makeRecovery();
    try {
      await afterRestart.observe('nested-marker-session', workingDir);
      expect(records).toHaveLength(1);
    } finally {
      lstatSpy.mockRestore();
    }

    await fsp.writeFile(innerDotGit, '');
    await afterRestart.observe('nested-marker-session', workingDir);
    expect(records).toHaveLength(1);

    await fsp.writeFile(innerDotGit, `gitdir: ${path.join(repo, '.git', 'worktrees', 'inner')}\n`);
    await afterRestart.observe('nested-marker-session', workingDir);
    expect(records).toHaveLength(2);
    expect(records[1]).toEqual({
      root: realInnerWt,
      observedWorkingDir: path.resolve(workingDir),
      observedIsWorktreeRoot: false,
    });
  });

  it('detects a missing external worktree accessed through a symlinked parent alias without creating an empty directory', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-ext-wt-symlink-'));
    roots.push(root);
    const physicalBase = path.join(root, 'physical');
    const aliasBase = path.join(root, 'alias');
    const physicalRepo = path.join(physicalBase, 'repo');
    const physicalWt = path.join(physicalBase, 'wt-aliased');
    const physicalSurvivingWt = path.join(physicalBase, 'wt-surviving');
    await fsp.mkdir(path.join(physicalRepo, '.git', 'worktrees', 'wt-aliased'), { recursive: true });
    await fsp.mkdir(path.join(physicalRepo, '.git', 'worktrees', 'wt-surviving'), { recursive: true });
    await fsp.mkdir(physicalSurvivingWt, { recursive: true });
    const realBase = await fsp.realpath(physicalBase);
    await fsp.writeFile(
      path.join(physicalRepo, '.git', 'worktrees', 'wt-aliased', 'gitdir'),
      `${path.join(realBase, 'wt-aliased', '.git')}\n`,
    );
    await fsp.writeFile(
      path.join(physicalRepo, '.git', 'worktrees', 'wt-surviving', 'gitdir'),
      `${path.join(realBase, 'wt-surviving', '.git')}\n`,
    );
    await fsp.symlink(physicalBase, aliasBase, process.platform === 'win32' ? 'junction' : 'dir');

    const aliasedMissingWt = path.join(aliasBase, 'wt-aliased');
    const aliasedMissingChild = path.join(aliasedMissingWt, 'packages', 'app');
    const aliasedSurvivingChild = path.join(aliasBase, 'wt-surviving', 'sub', 'deleted-dir');

    expect(await probeMissingExternalWorktree('sym-1', aliasedMissingWt, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: path.join(aliasBase, 'repo') }),
    })).toBe('worktree-missing');

    expect(await probeMissingExternalWorktree('sym-2', aliasedMissingChild, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: path.join(aliasBase, 'repo') }),
    })).toBe('worktree-missing');

    expect(await probeMissingExternalWorktree('sym-3', aliasedSurvivingChild, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: path.join(aliasBase, 'repo') }),
    })).toBe('ordinary');

    const fallback = path.join(root, 'dialogues', 'worktree-recovery', 'sym-fallback');
    const mkdir = vi.fn();
    const allocate = vi.fn(async () => fallback);
    const recovery = createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir,
      probeExternalWorktree: (sid, dir) =>
        probeMissingExternalWorktree(sid, dir, {
          readSessionMeta: async () => ({ worktreePath: null, projectDir: path.join(aliasBase, 'repo') }),
        }),
    }, allocate);

    expect(await recovery.recover('sym-task', aliasedMissingWt)).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(recovery.resolve('sym-task', aliasedMissingWt)).toBe(fallback);
    await expect(fsp.stat(physicalWt)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.stat(aliasedMissingWt)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('fails closed to missing-directory fallback for a dangling symlink alias without calling mkdir or failing with EEXIST', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-ext-wt-dangling-'));
    roots.push(root);
    const repo = path.join(root, 'repo');
    const deletedPhysicalWt = path.join(root, 'deleted-wt');
    const survivingPhysicalWt = path.join(root, 'surviving-wt');
    const danglingAlias = path.join(root, 'alias-dangling');
    const liveAlias = path.join(root, 'alias-live');
    await fsp.mkdir(path.join(repo, '.git', 'worktrees', 'deleted-wt'), { recursive: true });
    await fsp.mkdir(path.join(repo, '.git', 'worktrees', 'surviving-wt'), { recursive: true });
    await fsp.mkdir(survivingPhysicalWt, { recursive: true });
    const realRoot = await fsp.realpath(root);
    await fsp.writeFile(
      path.join(repo, '.git', 'worktrees', 'deleted-wt', 'gitdir'),
      `${path.join(realRoot, 'deleted-wt', '.git')}\n`,
    );
    await fsp.writeFile(
      path.join(repo, '.git', 'worktrees', 'surviving-wt', 'gitdir'),
      `${path.join(realRoot, 'surviving-wt', '.git')}\n`,
    );
    await fsp.symlink(deletedPhysicalWt, danglingAlias, process.platform === 'win32' ? 'junction' : 'dir');
    await fsp.symlink(survivingPhysicalWt, liveAlias, process.platform === 'win32' ? 'junction' : 'dir');

    const danglingChild = path.join(danglingAlias, 'sub');
    const liveMissingChild = path.join(liveAlias, 'sub', 'deleted-dir');

    expect(await probeMissingExternalWorktree('dang-1', danglingAlias, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
    })).toBe('unavailable');
    expect(await probeMissingExternalWorktree('dang-2', danglingChild, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
    })).toBe('unavailable');
    expect(await probeMissingExternalWorktree('dang-live', liveMissingChild, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
    })).toBe('ordinary');

    const fallbackRoot = path.join(root, 'dialogues', 'worktree-recovery', 'dangling-root');
    const fallbackChild = path.join(root, 'dialogues', 'worktree-recovery', 'dangling-child');
    const mkdir = vi.fn((dir: string, opts: { recursive: true }) => fsp.mkdir(dir, opts));
    const allocate = vi.fn(async (sid: string) => (sid === 'task-dangling-root' ? fallbackRoot : fallbackChild));
    const recovery = createWorkingDirectoryRecovery({
      stat: (dir) => fsp.stat(dir),
      mkdir,
      probeExternalWorktree: (sid, dir) =>
        probeMissingExternalWorktree(sid, dir, {
          readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
        }),
    }, allocate);

    expect(await recovery.recover('task-dangling-root', danglingAlias)).toBe(true);
    expect(await recovery.recover('task-dangling-child', danglingChild)).toBe(true);
    expect(mkdir).not.toHaveBeenCalled();
    expect(allocate).toHaveBeenNthCalledWith(1, 'task-dangling-root', danglingAlias, 'missing-directory', expect.any(Function));
    expect(allocate).toHaveBeenNthCalledWith(2, 'task-dangling-child', danglingChild, 'missing-directory', expect.any(Function));
    expect(recovery.resolve('task-dangling-root', danglingAlias)).toBe(fallbackRoot);
    expect(recovery.resolve('task-dangling-child', danglingChild)).toBe(fallbackChild);
  });

  it('keeps concurrent worktree probes isolated across different directories and start orders', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-ext-wt-concurrent-'));
    roots.push(root);
    const repo = path.join(root, 'repo');
    const wtRoot = path.join(root, 'wt-concurrent');
    const plainMissing = path.join(root, 'plain-concurrent');
    const linkedLive = path.join(root, 'linked-live');
    const plainLive = path.join(root, 'plain-live');
    await Promise.all([
      fsp.mkdir(path.join(repo, '.git', 'worktrees', 'wt-concurrent'), { recursive: true }),
      fsp.mkdir(linkedLive, { recursive: true }),
      fsp.mkdir(plainLive, { recursive: true }),
    ]);
    await fsp.writeFile(
      path.join(repo, '.git', 'worktrees', 'wt-concurrent', 'gitdir'),
      `${path.join(wtRoot, '.git')}\n`,
    );
    await fsp.writeFile(
      path.join(linkedLive, '.git'),
      `gitdir: ${path.join(repo, '.git', 'worktrees', 'wt-concurrent')}\n`,
    );

    let releaseOrd!: () => void;
    let ordStarted!: () => void;
    const ordStartedPromise = new Promise<void>((resolve) => { ordStarted = resolve; });
    const ordPending = probeMissingExternalWorktree('s-ord-1', plainMissing, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
      runBounded: (dir, key, timeoutMs, work) =>
        runBoundedWorkdirOperation(dir, key, timeoutMs, async () => {
          ordStarted();
          await new Promise<void>((resolve) => { releaseOrd = resolve; });
          return await work();
        }),
    });
    await ordStartedPromise;
    const wtSecondPending = probeMissingExternalWorktree('s-wt-1', wtRoot, {
      readSessionMeta: async () => ({ worktreePath: wtRoot, projectDir: repo }),
    });
    const worktreeSecond = await wtSecondPending;
    releaseOrd();
    const ordinaryFirst = await ordPending;
    expect(ordinaryFirst).toBe('ordinary');
    expect(worktreeSecond).toBe('worktree-missing');

    let releaseWt!: () => void;
    let wtStarted!: () => void;
    const wtStartedPromise = new Promise<void>((resolve) => { wtStarted = resolve; });
    const wtPending = probeMissingExternalWorktree('s-wt-2', wtRoot, {
      readSessionMeta: async () => ({ worktreePath: wtRoot, projectDir: repo }),
      runBounded: (dir, key, timeoutMs, work) =>
        runBoundedWorkdirOperation(dir, key, timeoutMs, async () => {
          wtStarted();
          await new Promise<void>((resolve) => { releaseWt = resolve; });
          return await work();
        }),
    });
    await wtStartedPromise;
    const ordSecondPending = probeMissingExternalWorktree('s-ord-2', plainMissing, {
      readSessionMeta: async () => ({ worktreePath: null, projectDir: repo }),
    });
    const ordinarySecond = await ordSecondPending;
    releaseWt();
    const worktreeFirst = await wtPending;
    expect(worktreeFirst).toBe('worktree-missing');
    expect(ordinarySecond).toBe('ordinary');

    const [linkedFirst, plainSecond] = await Promise.all([
      probeLinkedGitWorktree(linkedLive),
      probeLinkedGitWorktree(plainLive),
    ]);
    expect(linkedFirst).toBe(true);
    expect(plainSecond).toBe(false);

    const [plainFirst, linkedSecond] = await Promise.all([
      probeLinkedGitWorktree(plainLive),
      probeLinkedGitWorktree(linkedLive),
    ]);
    expect(plainFirst).toBe(false);
    expect(linkedSecond).toBe(true);
  });

  it('never calls mkdir on original when external worktree probe returns worktree-missing or unavailable', async () => {
    const original = path.resolve('/projects/maybe-external-worktree');
    const fallback = path.resolve('/owned/dialogues/worktree-recovery/probe');

    for (const verdict of ['worktree-missing', 'unavailable'] as const) {
      const mkdir = vi.fn();
      const allocate = vi.fn(async () => fallback);
      const withAllocator = createWorkingDirectoryRecovery({
        stat: vi.fn(async (dir) => {
          if (path.resolve(dir) === original) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          return { isDirectory: () => true };
        }),
        mkdir,
        probeExternalWorktree: vi.fn(async () => verdict),
      }, allocate);
      expect(await withAllocator.recover('task', original)).toBe(true);
      expect(mkdir).not.toHaveBeenCalled();
      expect(allocate).toHaveBeenCalledWith('task', original, 'missing-directory', expect.any(Function));

      const mkdirNoAlloc = vi.fn();
      const withoutAllocator = createWorkingDirectoryRecovery({
        stat: vi.fn(async (dir) => {
          if (path.resolve(dir) === original) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          return { isDirectory: () => true };
        }),
        mkdir: mkdirNoAlloc,
        probeExternalWorktree: vi.fn(async () => verdict),
      });
      expect(await withoutAllocator.recover('task', original)).toBe(false);
      expect(mkdirNoAlloc).not.toHaveBeenCalled();
    }
  });

  it.each([
    'unrestored-worktree',
    'saved-fallback',
    'mount-unavailable',
    'unavailable-fs-error',
  ] as const)('blocks %s fallback recovery when canRecreateDirectory rejects the workspace boundary', async (scenario) => {
    const profileRoot = path.resolve('profile-boundary');
    const activeOwner = path.join(profileRoot, 'owners', 'active');
    const oldOwner = path.join(profileRoot, 'owners', 'old');
    const original = path.join(oldOwner, 'bots', 'buddy', 'workspace');
    const fallback = path.join(activeOwner, 'dialogues', 'dialogue-recovery', 'task');
    const mkdir = vi.fn();
    const allocate = vi.fn(async () => fallback);
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => {
        if (scenario === 'mount-unavailable') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        if (scenario === 'unavailable-fs-error') throw Object.assign(new Error('io error'), { code: 'EIO' });
        return { isDirectory: () => true };
      }),
      mkdir,
      requiredRoot: scenario === 'mount-unavailable' ? () => path.join(oldOwner, 'bots') : undefined,
      findFallback: scenario === 'saved-fallback' ? vi.fn(async () => fallback) : vi.fn(async () => undefined),
      canRecreateDirectory: () => false,
    }, allocate);

    const mode = scenario === 'unrestored-worktree' ? 'unrestored-worktree' : 'ordinary';
    expect(await recovery.recover('task', original, undefined, [], mode)).toBe(false);
    expect(allocate).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(recovery.isFallback('task', original)).toBe(false);
    expect(recovery.resolve('task', original)).toBe(original);
    expect(recovery.peek('task')).toBeNull();
  });

  it('rechecks the workspace boundary across async mount checks and fallback allocation', async () => {
    const profileRoot = path.resolve('profile-async-boundary');
    let activeOwner = path.join(profileRoot, 'owners', 'first');
    let boundaryPending = false;
    const isAllowed = (dir: string) => {
      if (boundaryPending) return false;
      const relOwners = path.relative(path.join(profileRoot, 'owners'), dir);
      const underOwners = relOwners === '' || (relOwners !== '..' && !relOwners.startsWith(`..${path.sep}`) && !path.isAbsolute(relOwners));
      if (!underOwners) return true;
      const relActive = path.relative(activeOwner, dir);
      return relActive === '' || (relActive !== '..' && !relActive.startsWith(`..${path.sep}`) && !path.isAbsolute(relActive));
    };

    const mountStarted = Promise.withResolvers<void>();
    const mountGate = Promise.withResolvers<void>();
    const mountAllocate = vi.fn(async () => path.join(activeOwner, 'dialogues', 'worktree-recovery', 'task'));
    const mountRecovery = createWorkingDirectoryRecovery({
      stat: vi.fn(async () => {
        mountStarted.resolve();
        await mountGate.promise;
        return { isDirectory: () => true };
      }),
      mkdir: vi.fn(),
      requiredRoot: () => path.resolve('/mnt/external'),
      canRecreateDirectory: isAllowed,
    }, mountAllocate);
    const missingOriginal = path.resolve('/mnt/external/project');
    const pendingMount = mountRecovery.recover('task-mount', missingOriginal, undefined, [], 'missing-directory');
    await mountStarted.promise;
    boundaryPending = true;
    mountGate.resolve();
    expect(await pendingMount).toBe(false);
    expect(mountAllocate).not.toHaveBeenCalled();
    expect(mountRecovery.isFallback('task-mount', missingOriginal)).toBe(false);
    expect(mountRecovery.peek('task-mount')).toBeNull();

    boundaryPending = false;
    const allocStarted = Promise.withResolvers<void>();
    const allocGate = Promise.withResolvers<void>();
    const diskWrite = vi.fn();
    const gatedRecovery = createWorkingDirectoryRecovery({
      stat: vi.fn(),
      mkdir: vi.fn(),
      canRecreateDirectory: isAllowed,
    }, async (_id, _dir, _mode, assertWritable) => {
      allocStarted.resolve();
      await allocGate.promise;
      assertWritable?.();
      diskWrite();
      return path.join(activeOwner, 'dialogues', 'worktree-recovery', 'gated');
    });
    const externalDir = path.resolve('/projects/shared');
    const pendingAlloc = gatedRecovery.recover('task-alloc', externalDir, undefined, [], 'unrestored-worktree');
    await allocStarted.promise;
    boundaryPending = true;
    allocGate.resolve();
    expect(await pendingAlloc).toBe(false);
    expect(diskWrite).not.toHaveBeenCalled();
    expect(gatedRecovery.isFallback('task-alloc', externalDir)).toBe(false);
    expect(gatedRecovery.peek('task-alloc')).toBeNull();

    boundaryPending = false;
    const ownerSwitchStarted = Promise.withResolvers<void>();
    const ownerSwitchGate = Promise.withResolvers<void>();
    const firstOwnerFallback = path.join(profileRoot, 'owners', 'first', 'dialogues', 'worktree-recovery', 'stale-owner');
    const switchRecovery = createWorkingDirectoryRecovery({
      stat: vi.fn(),
      mkdir: vi.fn(),
      canRecreateDirectory: isAllowed,
    }, async () => {
      ownerSwitchStarted.resolve();
      await ownerSwitchGate.promise;
      return firstOwnerFallback;
    });
    const pendingSwitch = switchRecovery.recover('task-switch', externalDir, undefined, [], 'unrestored-worktree');
    await ownerSwitchStarted.promise;
    activeOwner = path.join(profileRoot, 'owners', 'second');
    ownerSwitchGate.resolve();
    expect(await pendingSwitch).toBe(false);
    expect(switchRecovery.isFallback('task-switch', externalDir)).toBe(false);
    expect(switchRecovery.resolve('task-switch', externalDir)).toBe(externalDir);
    expect(switchRecovery.peek('task-switch')).toBeNull();
  });

  it('does not retry fallback allocation as ordinary when allocation fails with an unavailable filesystem error', async () => {
    const original = path.resolve('/repo/.cindy-worktrees/missing');
    const allocate = vi.fn(async () => {
      throw Object.assign(new Error('disk io failure'), { code: 'EIO' });
    });
    const recovery = createWorkingDirectoryRecovery({
      stat: vi.fn(),
      mkdir: vi.fn(),
    }, allocate);

    expect(await recovery.recover('task', original, undefined, [], 'unrestored-worktree')).toBe(false);
    expect(allocate).toHaveBeenCalledExactlyOnceWith('task', original, 'unrestored-worktree', expect.any(Function));
    expect(recovery.isFallback('task', original)).toBe(false);
    expect(recovery.peek('task')).toBeNull();
  });
});
