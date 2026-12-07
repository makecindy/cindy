/**
 * Test value (#10568): production request/startup/guard APIs, real isolated file trees.
 * Previous folder/runtime tests never moved a workspace across a durable cutover.
 * Minimum failures: live requester, occupied target, old logical script path, missing disk,
 * and a process dying after the original directory was renamed. Unit tier; no subprocess/DB.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertWorkspaceMoveReady,
  cancelWorkspaceMove,
  previewWorkspaceMove,
  recoverWorkspaceMovesAtStartup as recoverMoves,
  requestWorkspaceMove as requestMove,
  workspaceMoveStatus,
  withWorkspaceMoveDeletion,
} from '../service.js';
import { copyTree, directoryIdentity, inspectTree } from '../tree.js';
import {
  getWorkspaceMigrationStartupProgress,
  subscribeWorkspaceMigrationStartupProgress,
} from '../startupState.js';
import * as processIdentity from '../../desktopProcessIdentity.js';

let temporary: string;
let owner: string;
let source: string;
let target: string;
const bot = 'bot-test';
const current = () => {};
// Most service fixtures model a live registered buddy without starting its DB.
function requestWorkspaceMove(root: string, id: string, dest: string, guard: () => void, signal?: AbortSignal) {
  return requestMove(root, id, dest, guard, current, signal);
}
function recoverWorkspaceMovesAtStartup(root: string, exclusive: boolean, absent?: (id: string) => boolean) {
  return recoverMoves(root, exclusive, absent);
}

beforeEach(async () => {
  vi.spyOn(processIdentity, 'readDesktopProcessIdentity').mockResolvedValue({
    startedAtMs: 1_700_000_000_000,
    executablePath: process.execPath,
  });
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-workspace-move-'));
  owner = path.join(temporary, 'profile', 'owners', 'test-owner');
  source = path.join(owner, 'bots', bot, 'workspace');
  target = path.join(temporary, 'data-disk', 'buddy');
  await fs.mkdir(path.join(source, '.cindy', 'memory'), { recursive: true });
  await fs.mkdir(path.dirname(target));
  await fs.writeFile(path.join(source, 'script.js'), 'original-script');
  await fs.writeFile(path.join(source, '.cindy', 'memory', 'fts.db'), 'database-and-wal-sample');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(temporary, { recursive: true, force: true });
});

async function receipt() {
  const [name] = (await fs.readdir(path.join(owner, 'workspace-migrations'))).filter((value) =>
    value.endsWith('.json'),
  );
  const file = path.join(owner, 'workspace-migrations', name);
  return { file, value: JSON.parse(await fs.readFile(file, 'utf8')) };
}

/** Model a persisted intent from an exited host; no module reload or real process is needed. */
async function previousProcess(update: Record<string, unknown> = {}) {
  const { file, value } = await receipt();
  Object.assign(value, { processToken: 'previous-host-process', pid: 2147483000 }, update);
  await fs.writeFile(file, JSON.stringify(value));
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  return value;
}

describe('offline workspace relocation', () => {
  // #16497: only a never-started move with independent owner and disk evidence is disposable.
  it.each(['orphan', 'remaining-home', 'live-profile', 'unknown-profile', 'target', 'unmounted', 'replaced-parent',
    'copying', 'prepared', 'switching', 'linked', 'backup', 'target-identity', 'previous-target'])(
    'checks legacy pending recovery evidence: %s', async scenario => {
      await requestWorkspaceMove(owner, bot, target, current);
      const intermediate = ['copying', 'prepared', 'switching', 'linked'].includes(scenario);
      await previousProcess({
        ...(intermediate && { phase: scenario }),
        ...(scenario === 'target-identity' && { targetIdentity: 'recorded' }),
        ...(scenario === 'previous-target' && { previousTarget: path.join(temporary, 'previous') }),
        ...(scenario === 'backup' && { backupRemaining: true }),
      });
      await fs.rm(scenario === 'remaining-home' ? source : path.dirname(source), { recursive: true });
      if (scenario === 'target') await fs.writeFile(target, 'belongs to someone else');
      if (['unmounted', 'replaced-parent'].includes(scenario)) {
        await fs.rename(path.dirname(target), path.join(temporary, 'old-disk'));
        if (scenario === 'replaced-parent') await fs.mkdir(path.dirname(target));
      }
      const before = await receipt();
      const checkProfile = scenario === 'unknown-profile' ? undefined : (id: string) =>
        id === bot && scenario !== 'live-profile';
      if (scenario === 'orphan' || scenario === 'remaining-home') {
        await recoverWorkspaceMovesAtStartup(owner, false, checkProfile);
        expect((await receipt()).value.phase).toBe('pending');
        await recoverWorkspaceMovesAtStartup(owner, true, checkProfile);
        await recoverWorkspaceMovesAtStartup(owner, true, checkProfile);
        expect((await receipt()).value).toEqual({ ...before.value, phase: 'cancelled' });
        await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
      } else {
        await expect(recoverWorkspaceMovesAtStartup(owner, true, checkProfile)).rejects.toThrow();
        expect((await receipt()).value).toEqual(before.value);
        if (scenario === 'target') expect(await fs.readFile(target, 'utf8')).toBe('belongs to someone else');
      }
    });

  it('preserves intent after a rejected deletion, then recovers if the committed cancellation could not be saved', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    const initial = await receipt();
    await expect(withWorkspaceMoveDeletion(owner, bot, current, async () => {
      throw new Error('delete transaction rolled back');
    })).rejects.toThrow('rolled back');
    expect((await receipt()).value).toEqual(initial.value);
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    const rename = fs.rename.bind(fs);
    const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === initial.file) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      await rename(from, to);
    });
    let exists = true;
    await withWorkspaceMoveDeletion(owner, bot, current, async () => { exists = false; });
    expect((await receipt()).value.phase).toBe('pending');
    fault.mockRestore();
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true, () => !exists);
    expect((await receipt()).value.phase).toBe('cancelled');
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['staging', 'backup', 'return', 'replaced-source', 'copying'])(
    'preserves the profile and recovery evidence during deletion: %s', async scenario => {
      await requestWorkspaceMove(owner, bot, target, current);
      const { value } = await receipt();
      if (scenario === 'staging') await fs.mkdir(target);
      if (scenario === 'backup' || scenario === 'return') {
        const prefix = scenario === 'backup' ? 'before-move' : 'return';
        await fs.mkdir(path.join(path.dirname(source), `.workspace-${prefix}-${value.id}`));
      }
      if (scenario === 'replaced-source') {
        await fs.rename(source, path.join(temporary, 'original'));
        await fs.mkdir(source);
      }
      if (scenario === 'copying') await previousProcess({ phase: 'copying' });
      const remove = vi.fn();
      await expect(withWorkspaceMoveDeletion(owner, bot, current, remove)).rejects.toThrow('WORKSPACE_MOVE_RECOVERY_REQUIRED');
      expect(remove).not.toHaveBeenCalled();
      expect((await receipt()).value.phase).toBe(scenario === 'copying' ? 'copying' : 'pending');
    });

  it('checks admission again after a concurrent deletion even if Home cleanup was deferred', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let exists = true;
    const deleting = withWorkspaceMoveDeletion(owner, bot, current, async () => {
      entered.resolve();
      await release.promise;
      exists = false;
    });
    await entered.promise;
    const request = requestMove(owner, bot, target, current, async () => {
      if (!exists) throw new Error('BUDDY_NOT_FOUND');
    });
    release.resolve();
    await deleting;
    await expect(request).rejects.toThrow('BUDDY_NOT_FOUND');
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('none');
  });
  // #10568 P2: kill(pid, 0) alone cannot distinguish a new Cindy/other process
  // that reused the requester's PID. Unit: public request/startup/status APIs;
  // the prior dead-PID tests never exercised a live replacement or failed probe.
  it.each(['reused', 'same', 'unknown', 'legacy'] as const)(
    'uses recorded OS birth identity before deciding a live requester PID is %s',
    async (scenario) => {
      await requestWorkspaceMove(owner, bot, target, current);
      await previousProcess(
        scenario === 'legacy'
          ? { processIdentity: undefined }
          : scenario === 'reused'
            ? { pid: process.pid }
            : {},
      );
      vi.mocked(process.kill).mockReturnValue(true);
      vi.mocked(processIdentity.readDesktopProcessIdentity).mockResolvedValue(
        scenario === 'unknown'
          ? null
          : {
              startedAtMs: 1_700_000_000_000 + (scenario === 'same' ? 0 : 60_000),
              executablePath: process.execPath,
            },
      );
      await recoverWorkspaceMovesAtStartup(owner, true);
      expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
        phase: scenario === 'reused' ? 'completed' : 'pending',
        workspaceAvailable: true,
      });
      expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
      if (scenario === 'reused') expect(await fs.realpath(source)).toBe(await fs.realpath(target));
      else await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  async function moveTo(destination: string) {
    await requestWorkspaceMove(owner, bot, destination, current);
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true);
  }

  // An old absolute internal junction must not retain a dependency on a disk
  // that can now be removed. Also verify later writes through the logical path.
  it('moves a buddy to a second location, back to default, and away again', async () => {
    await moveTo(target);
    await fs.symlink(
      path.join(target, '.cindy'),
      path.join(target, 'internal'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await fs.writeFile(path.join(source, 'later.txt'), 'after first move');
    const nextTarget = path.join(path.dirname(target), 'second-move');
    expect(await previewWorkspaceMove(owner, bot, nextTarget)).toMatchObject({
      source: await fs.realpath(target),
      target: path.join(await fs.realpath(path.dirname(target)), 'second-move'),
    });
    await moveTo(nextTarget);
    expect(await fs.realpath(source)).toBe(await fs.realpath(nextTarget));
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(source, 'internal', 'memory', 'fts.db'), 'utf8')).toBe(
      'database-and-wal-sample',
    );
    await moveTo(source);
    expect((await fs.lstat(source)).isSymbolicLink()).toBe(false);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'completed',
      currentTarget: undefined,
      workspaceAvailable: true,
    });
    await expect(fs.lstat(nextTarget)).rejects.toMatchObject({ code: 'ENOENT' });
    await assertWorkspaceMoveReady(owner, bot);
    expect(await fs.readFile(path.join(source, 'later.txt'), 'utf8')).toBe('after first move');
    await moveTo(target);
    expect(await fs.realpath(source)).toBe(await fs.realpath(target));
  });

  // Losing the completion record must restore the latest committed workspace,
  // including when the candidate was installed as a real directory.
  it.each(['other', 'default'] as const)('restores the last committed location when committing %s fails', async (destination) => {
    await moveTo(target);
    const nextTarget = destination === 'default' ? source : path.join(path.dirname(target), 'second-move');
    await requestWorkspaceMove(owner, bot, nextTarget, current);
    await previousProcess();
    const journal = await receipt();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === journal.file) {
        const value = JSON.parse(await fs.readFile(from, 'utf8'));
        if (value.phase === 'completed') throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'failed',
      currentTarget: await fs.realpath(target),
      workspaceAvailable: true,
    });
    await assertWorkspaceMoveReady(owner, bot);
    await fs.writeFile(path.join(source, 'recovered.txt'), 'still live');
    expect(await fs.readFile(path.join(target, 'recovered.txt'), 'utf8')).toBe('still live');
  });

  it('keeps the prior location guarded across a cancelled repeat move', async () => {
    await moveTo(target);
    const nextTarget = path.join(path.dirname(target), 'second-move');
    await requestWorkspaceMove(owner, bot, nextTarget, current);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'pending',
      currentTarget: await fs.realpath(target),
    });
    await cancelWorkspaceMove(owner, bot, current);
    await fs.rename(target, `${target}-offline`);
    await expect(assertWorkspaceMoveReady(owner, bot)).rejects.toThrow('MOVED_WORKSPACE_UNAVAILABLE');
    await expect(previewWorkspaceMove(owner, bot, nextTarget)).rejects.toThrow('MOVED_WORKSPACE_UNAVAILABLE');
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
    await fs.rename(`${target}-offline`, target);
    await moveTo(nextTarget);
    expect(await fs.realpath(source)).toBe(await fs.realpath(nextTarget));
  });

  it('rejects an unrecorded redirect without changing its link or contents', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true);
    const nextTarget = path.join(path.dirname(target), 'second-move');
    const before = await inspectTree(target);
    const originalLink = await fs.readlink(source);
    const journal = await receipt();
    await fs.unlink(journal.file);
    await expect(previewWorkspaceMove(owner, bot, nextTarget)).rejects.toThrow(
      'WORKSPACE_ALREADY_REDIRECTED',
    );
    await expect(requestWorkspaceMove(owner, bot, nextTarget, current)).rejects.toThrow(
      'WORKSPACE_ALREADY_REDIRECTED',
    );
    expect(await fs.readlink(source)).toBe(originalLink);
    expect((await inspectTree(target)).digest).toBe(before.digest);
    await expect(fs.lstat(journal.file)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(nextTarget)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // #10568 follow-up: a restored filesystem must remain usable even when its
  // receipt cannot record the recovery, including on every subsequent startup.
  it('uses the restored original after target loss even when the failure receipt cannot be saved', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    const status = await workspaceMoveStatus(owner, bot);
    await copyTree(source, target);
    const targetIdentity = await directoryIdentity(target);
    await fs.rename(source, status.backup!);
    await fs.symlink(target, source, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.rename(target, `${target}-unmounted`);
    await previousProcess({ phase: 'linked', targetIdentity });
    const { file } = await receipt();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === file) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
    await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      workspaceAvailable: true,
      startupWarning: 'MIGRATION_RECEIPT_UPDATE_FAILED',
    });
    await fs.writeFile(path.join(source, 'after-recovery.txt'), 'original-is-live');
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(source, 'after-recovery.txt'), 'utf8')).toBe(
      'original-is-live',
    );
    expect(await fs.lstat(source).then((info) => info.isSymbolicLink())).toBe(false);
    vi.restoreAllMocks();
    await cancelWorkspaceMove(owner, bot, current);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('cancelled');
  });

  it.each([false, true])(
    'does not block startup on completed-move cleanup metadata failure (disk unavailable=%s)',
    async (unavailable) => {
      await requestWorkspaceMove(owner, bot, target, current);
      const status = await workspaceMoveStatus(owner, bot);
      const digest = (await inspectTree(source)).digest;
      await copyTree(source, target);
      const targetIdentity = await directoryIdentity(target);
      await fs.rename(source, status.backup!);
      await fs.symlink(target, source, process.platform === 'win32' ? 'junction' : 'dir');
      if (unavailable) {
        await fs.writeFile(path.join(target, 'later.txt'), 'committed-new-data');
        await fs.rename(target, `${target}-unmounted`);
      }
      await previousProcess({ phase: 'completed', targetIdentity, digest, backupRemaining: true });
      const { file } = await receipt();
      const rename = fs.rename.bind(fs);
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(to) === file) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return rename(from, to);
      });
      await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
      await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
      expect(await fs.lstat(source).then((info) => info.isSymbolicLink())).toBe(true);
      if (unavailable) {
        await expect(assertWorkspaceMoveReady(owner, bot)).rejects.toThrow(
          'MOVED_WORKSPACE_UNAVAILABLE',
        );
        await fs.rename(`${target}-unmounted`, target);
        await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
        expect(await fs.readFile(path.join(source, 'later.txt'), 'utf8')).toBe(
          'committed-new-data',
        );
      } else {
        await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
        expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
      }
    },
  );

  // #12587: the linked receipt used to admit writers if publishing completed
  // alone failed. Unlike target-loss recovery, the destination is still online.
  it('restores the original before startup when publishing completion fails', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    const { file } = await receipt();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === file && JSON.parse(await fs.readFile(from, 'utf8')).phase === 'completed')
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return rename(from, to);
    });

    await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
    await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({ phase: 'failed', workspaceAvailable: true });
    expect((await fs.lstat(source)).isSymbolicLink()).toBe(false);
    expect(await fs.readFile(path.join(target, 'script.js'), 'utf8')).toBe('original-script');
    await fs.writeFile(path.join(source, 'later.txt'), 'after-failed-commit');
    await expect(fs.lstat(path.join(target, 'later.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rename(target, `${target}-unmounted`);
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(source, 'later.txt'), 'utf8')).toBe('after-failed-commit');
  });

  it.each(['target-offline', 'copy-io-error'])(
    'keeps the original usable across repeated startups after %s',
    async (failure) => {
      await requestWorkspaceMove(owner, bot, target, current);
      await previousProcess();
      if (failure === 'target-offline')
        await fs.rename(path.dirname(target), `${path.dirname(target)}-unmounted`);
      else {
        const open = fs.open.bind(fs);
        vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          if (path.basename(String(args[0])) === 'script.js' && args[1] === 'wx')
            throw Object.assign(new Error('EIO'), { code: 'EIO' });
          return open(...args);
        });
      }
      await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
      await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
      await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
      expect((await workspaceMoveStatus(owner, bot)).phase).toBe('failed');
      await fs.writeFile(path.join(source, 'usable.txt'), 'original-data');
      expect(await fs.readFile(path.join(source, 'usable.txt'), 'utf8')).toBe('original-data');
    },
  );

  it('still refuses a live cutover or an unprovable original instead of admitting new writers', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    const initial = await workspaceMoveStatus(owner, bot);
    await previousProcess({ phase: 'copying' });
    vi.mocked(process.kill).mockReturnValue(true);
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).rejects.toThrow(
      'WORKSPACE_MOVE_IN_PROGRESS',
    );
    vi.restoreAllMocks();
    await fs.rename(source, initial.backup!);
    await fs.rename(initial.backup!, `${initial.backup}-unknown`);
    await previousProcess({ phase: 'switching' });
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).rejects.toThrow(
      'ORIGINAL_WORKSPACE_UNAVAILABLE',
    );
    await expect(assertWorkspaceMoveReady(owner, bot)).rejects.toThrow(
      'WORKSPACE_MOVE_RECOVERY_REQUIRED',
    );
    await expect(fs.lstat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(`${initial.backup}-unknown`, 'script.js'), 'utf8')).toBe(
      'original-script',
    );
  });

  it('preserves relative links within the tree and the referent of relative links outside it', async ({
    skip,
  }) => {
    const outside = path.join(temporary, 'shared-skill');
    await fs.mkdir(outside);
    await fs.mkdir(path.join(source, 'assets'));
    await fs.writeFile(path.join(outside, 'SKILL.md'), 'shared');
    await fs.writeFile(path.join(source, 'assets', 'note.txt'), 'inside');
    try {
      // Capability probe: Windows directory symlinks may need Developer Mode.
      await fs.symlink('assets', path.join(source, 'internal-link'), 'dir');
      await fs.symlink(path.relative(source, outside), path.join(source, 'external-link'), 'dir');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        skip();
        return;
      }
      throw error;
    }
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('completed');
    expect(await fs.realpath(path.join(target, 'internal-link'))).toBe(
      await fs.realpath(path.join(target, 'assets')),
    );
    expect(await fs.realpath(path.join(target, 'external-link'))).toBe(await fs.realpath(outside));
    expect(path.isAbsolute(await fs.readlink(path.join(target, 'external-link')))).toBe(true);
    expect(await fs.readFile(path.join(source, 'internal-link', 'note.txt'), 'utf8')).toBe(
      'inside',
    );
  });

  it('defers the live caller, then verifies and moves contents with the original logical path intact', async () => {
    const homeMemory = path.join(path.dirname(source), 'memories');
    await fs.mkdir(homeMemory);
    await fs.writeFile(path.join(homeMemory, 'USER.md'), 'V1 archive stays home');
    const skills = path.join(temporary, 'skills');
    await fs.mkdir(skills);
    await fs.writeFile(path.join(skills, 'SKILL.md'), 'shared-skill');
    await fs.symlink(
      skills,
      path.join(source, 'skills'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const before = await previewWorkspaceMove(owner, bot, target);
    expect(before).toMatchObject({ execution: 'next-host-start', files: 2, links: 1 });
    await requestWorkspaceMove(owner, bot, target, current);
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('pending');
    expect(await fs.lstat(source).then((value) => value.isDirectory())).toBe(true);
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await workspaceMoveStatus(owner, bot)).error).toBeUndefined();
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'completed',
      backupRemaining: false,
    });
    expect(await fs.realpath(source)).toBe(await fs.realpath(target));
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    expect(await fs.readFile(path.join(source, '.cindy', 'memory', 'fts.db'), 'utf8')).toBe(
      'database-and-wal-sample',
    );
    expect(await fs.realpath(path.join(source, 'skills'))).toBe(await fs.realpath(skills));
    await fs.writeFile(path.join(source, 'later.txt'), 'buddy-after-restart');
    expect(await fs.readFile(path.join(target, 'later.txt'), 'utf8')).toBe('buddy-after-restart');
    expect(await fs.readFile(path.join(homeMemory, 'USER.md'), 'utf8')).toBe(
      'V1 archive stays home',
    );
    await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await fs.readFile(path.join(target, 'later.txt'), 'utf8')).toBe('buddy-after-restart');
    await fs.rename(target, `${target}-unmounted`);
    await expect(assertWorkspaceMoveReady(owner, bot)).rejects.toThrow(
      'MOVED_WORKSPACE_UNAVAILABLE',
    );
    expect((await workspaceMoveStatus(owner, bot)).workspaceAvailable).toBe(false);
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).resolves.toBeUndefined();
  });

  it('never overwrites a target created after the request and keeps the original usable', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'keep.txt'), 'existing-user-data');
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'failed',
      error: 'TARGET_EXISTS',
    });
    expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('existing-user-data');
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
    const newTarget = path.join(path.dirname(target), 'retry');
    await requestWorkspaceMove(owner, bot, newTarget, current);
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await fs.realpath(source)).toBe(await fs.realpath(newTarget));
  });

  it('restores the original after an interrupted rename instead of creating an empty workspace', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    const status = await workspaceMoveStatus(owner, bot);
    const digest = (await inspectTree(source)).digest;
    await copyTree(source, target);
    const targetIdentity = await directoryIdentity(target);
    await fs.rename(source, status.backup!);
    await previousProcess({ phase: 'switching', digest, targetIdentity });
    await expect(assertWorkspaceMoveReady(owner, bot)).rejects.toThrow(
      'WORKSPACE_MOVE_RECOVERY_REQUIRED',
    );
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('failed');
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    expect(await fs.readFile(path.join(target, 'script.js'), 'utf8')).toBe('original-script');
  });

  it('recognizes a committed link after a crash and preserves later destination writes', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    const status = await workspaceMoveStatus(owner, bot);
    await copyTree(source, target);
    const targetIdentity = await directoryIdentity(target);
    const digest = (await inspectTree(source)).digest;
    await fs.rename(source, status.backup!);
    await fs.symlink(target, source, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(target, 'later.txt'), 'keep-new-data');
    await previousProcess({ phase: 'switching', targetIdentity, digest });
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('completed');
    expect(await fs.readFile(path.join(source, 'later.txt'), 'utf8')).toBe('keep-new-data');
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      backupRemaining: true,
      error: 'MOVED_BACKUP_RETAINED_FOR_REVIEW',
    });
  });

  it('restores the original if the destination disappeared during an interrupted cutover', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    const status = await workspaceMoveStatus(owner, bot);
    await copyTree(source, target);
    const targetIdentity = await directoryIdentity(target);
    await fs.rename(source, status.backup!);
    await fs.symlink(target, source, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.rename(target, `${target}-unmounted`);
    await previousProcess({ phase: 'linked', targetIdentity });
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await fs.lstat(source).then((value) => value.isDirectory())).toBe(true);
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
  });

  it('retains the source and reports failure if copying or link creation is unavailable', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    vi.spyOn(fs, 'symlink').mockRejectedValueOnce(
      Object.assign(new Error('EPERM'), { code: 'EPERM' }),
    );
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'failed',
      error: 'EPERM',
    });
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    expect(await fs.readFile(path.join(target, 'script.js'), 'utf8')).toBe('original-script');
  });

  it('resumes an interrupted copy without overwriting matching files or extra target data', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await fs.mkdir(target);
    await fs.copyFile(path.join(source, 'script.js'), path.join(target, 'script.js'));
    const targetIdentity = await directoryIdentity(target);
    await previousProcess({ phase: 'copying', targetIdentity });
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'completed',
      backupRemaining: false,
    });
    expect(await fs.readFile(path.join(source, '.cindy', 'memory', 'fts.db'), 'utf8')).toBe(
      'database-and-wal-sample',
    );
  });

  it('retains an incomplete destination file and keeps its recovery path when a new target is requested', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    const original = (await receipt()).value;
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'script.js'), 'partial-copy');
    await previousProcess({ phase: 'copying', targetIdentity: await directoryIdentity(target) });
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'failed',
      error: 'TARGET_CONTENT_CHANGED',
    });
    expect(await fs.readFile(path.join(target, 'script.js'), 'utf8')).toBe('partial-copy');
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    await expect(assertWorkspaceMoveReady(owner, bot)).resolves.toBeUndefined();
    await fs.writeFile(path.join(source, 'after-failure.txt'), 'original-continues');
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('failed');
    await expect(requestWorkspaceMove(owner, bot, target, current)).rejects.toThrow(
      'TARGET_EXISTS',
    );
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('failed');
    const nextTarget = path.join(path.dirname(target), 'new-target');
    const next = await requestWorkspaceMove(owner, bot, nextTarget, current);
    expect(next).toMatchObject({ phase: 'pending', workspaceAvailable: true });
    const archived = JSON.parse(
      await fs.readFile(path.join(next.historyDirectory, `${original.id}.json`), 'utf8'),
    );
    expect(archived).toMatchObject({ target: original.target, phase: 'failed' });
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({ phase: 'completed' });
    expect(await fs.readFile(path.join(source, 'after-failure.txt'), 'utf8')).toBe(
      'original-continues',
    );
    expect(await fs.readFile(path.join(target, 'script.js'), 'utf8')).toBe('partial-copy');
  });

  it('rejects overlapping destinations, live startup readers, and changed authorization', async () => {
    await expect(previewWorkspaceMove(owner, bot, path.join(source, 'nested'))).rejects.toThrow(
      'TARGET_OVERLAPS_CINDY_DATA',
    );
    await expect(
      requestWorkspaceMove(owner, bot, target, () => {
        throw new Error('owner changed');
      }),
    ).rejects.toThrow('owner changed');
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('none');
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    await expect(recoverWorkspaceMovesAtStartup(owner, false)).resolves.toBeUndefined();
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      startupWarning: 'MIGRATION_WAITING_FOR_EXCLUSIVE_STARTUP',
      workspaceAvailable: true,
    });
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('pending');
    await cancelWorkspaceMove(owner, bot, current);
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('cancelled');
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
  });

  it('does not register an aborted request or delete late external changes in the backup', async () => {
    await expect(
      requestWorkspaceMove(owner, bot, target, current, AbortSignal.abort()),
    ).rejects.toThrow();
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('none');
    await requestWorkspaceMove(owner, bot, target, current);
    const status = await workspaceMoveStatus(owner, bot);
    const digest = (await inspectTree(source)).digest;
    await copyTree(source, target);
    const targetIdentity = await directoryIdentity(target);
    await fs.rename(source, status.backup!);
    await fs.symlink(target, source, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(status.backup!, 'external.txt'), 'late-user-data');
    await previousProcess({ phase: 'linked', targetIdentity, digest });
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'completed',
      error: 'MOVED_BACKUP_RETAINED_FOR_REVIEW',
      backupRemaining: true,
    });
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect(await fs.readFile(path.join(status.backup!, 'external.txt'), 'utf8')).toBe(
      'late-user-data',
    );
  });

  it('emits startup progress phases and clears progress when recovery completes', async () => {
    const events: Array<{ phase: string; progress: number } | null> = [];
    const unsubscribe = subscribeWorkspaceMigrationStartupProgress((progress) => {
      events.push(progress ? { phase: progress.phase, progress: progress.progress } : null);
    });
    try {
      await requestWorkspaceMove(owner, bot, target, current);
      // Case-insensitive retry on Windows should remain idempotent.
      if (process.platform === 'win32') {
        const flipped = target[0]!.toLowerCase() + target.slice(1);
        expect((await requestWorkspaceMove(owner, bot, flipped, current)).phase).toBe('pending');
      }
      await previousProcess();
      await recoverWorkspaceMovesAtStartup(owner, true);
      expect(getWorkspaceMigrationStartupProgress()).toBeNull();
      const phases = events.filter((e): e is { phase: string; progress: number } => e !== null).map((e) => e.phase);
      expect(phases).toContain('preparing');
      expect(phases).toContain('copying');
      expect(phases).toContain('verifying');
      expect(phases).toContain('switching');
      expect(phases).toContain('cleaning');
      expect(events.at(-1)).toBeNull();
    } finally {
      unsubscribe();
    }
  });
});
