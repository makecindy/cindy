import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertWorkspaceMoveReady,
  cancelWorkspaceMove,
  previewWorkspaceMove,
  recoverWorkspaceMovesAtStartup,
  requestWorkspaceMove,
  workspaceMoveStatus,
  withWorkspaceMoveDeletion,
  withWorkspaceMaintenanceReceipt,
} from '../service.js';
import { prepareWorkspaceProfile } from '../ownerRoot.js';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { copyTree, directoryIdentity, inspectTree } from '../tree.js';
import {
  getWorkspaceMigrationStartupProgress,
  subscribeWorkspaceMigrationStartupProgress,
} from '../startupState.js';
import * as processIdentity from '../../desktopProcessIdentity.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';

let temporary: string;
let owner: string;
let source: string;
let target: string;
const bot = 'bot-test';
const current = () => {};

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
  it.each(['request', 'cancel', 'delete'])('rejects a retired %s while another migration still holds the lock', async kind => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = withWorkspaceMoveDeletion(owner, bot, current, async () => {
      entered.resolve();
      await release.promise;
    });
    try {
      await entered.promise;
      let valid = true;
      const check = () => { if (!valid) throw new Error('original grant retired'); };
      const remove = vi.fn(async () => {});
      const waiting = kind === 'cancel' ? cancelWorkspaceMove(owner, bot, check)
        : kind === 'delete' ? withWorkspaceMoveDeletion(owner, bot, check, remove)
        : requestWorkspaceMove(owner, bot, target, check);
      valid = false;
      await expect(waiting).rejects.toThrow('original grant retired');
      expect(remove).not.toHaveBeenCalled();
      expect((await workspaceMoveStatus(owner, bot)).phase).toBe('none');
    } finally {
      release.resolve();
      await holder;
    }
  });
  it('publishes a managed receipt only after pairing and checks it under the writer lock before every recovery mutation', async () => {
    await expect(requestWorkspaceMove(owner, bot, target, current, undefined, async () => {
      throw new Error('lost coverage');
    })).rejects.toThrow('lost coverage');
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('none');
    let registered = '';
    await requestWorkspaceMove(owner, bot, target, current, undefined, async identity => {
      registered = identity.id;
      expect(identity.processIdentity?.executablePath).toBe(process.execPath);
    });
    const saved = await receipt();
    expect(saved.value.id).toBe(registered);
    await expect(withWorkspaceMaintenanceReceipt(owner, bot, 'different', async () => null)).rejects.toThrow();
    const status = await withWorkspaceMaintenanceReceipt(owner, bot, registered, async (identity, phase) => ({
      id: identity.id, phase,
    }));
    expect(status).toEqual({ id: registered, phase: 'pending' });
    saved.value.pid = 2147483000;
    saved.value.processToken = saved.value.processToken.replace(/:[^:]+$/, ':previous-process');
    await fs.writeFile(saved.file, JSON.stringify(saved.value));
    await expect(recoverWorkspaceMovesAtStartup(owner, true, undefined, async () => {
      throw new Error('stale proof');
    })).rejects.toThrow('stale proof');
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    const checked: string[] = [];
    const verify = async (r: { id: string }) => { checked.push(r.id); };
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, verify);
    expect(checked).toEqual([registered]);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('completed');
    expect(await fs.readFile(path.join(target, 'script.js'), 'utf8')).toBe('original-script');
    const done = await receipt();
    await fs.writeFile(done.file, JSON.stringify({ ...done.value, backupRemaining: true }));
    await expect(recoverWorkspaceMovesAtStartup(owner, true, undefined, async () => {
      throw new Error('stale proof');
    })).rejects.toThrow('stale proof');
    expect((await receipt()).value.backupRemaining).toBe(true);
  });

  it('holds a managed receipt without exit proof and runs it once the Host verifies a handover proven by the old tree exit', async () => {
    await requestWorkspaceMove(owner, bot, target, current, undefined, async () => {});
    const hold = vi.fn(async () => 'hold' as const);
    const verified = vi.fn(async () => {});
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, hold);
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('pending');
    const saved = await receipt();
    const livePeer = { ...saved.value, pid: process.ppid, processToken: saved.value.processToken.replace(/:[^:]+$/, ':live-peer') };
    await fs.writeFile(saved.file, JSON.stringify(livePeer));
    await expect(recoverWorkspaceMovesAtStartup(owner, true)).rejects.toThrow('MIGRATION_REQUIRES_MAINTENANCE_PROOF');
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, verified);
    expect((await receipt()).value).toEqual(livePeer);
    await recoverWorkspaceMovesAtStartup(owner, false, undefined, hold);
    expect((await receipt()).value).toEqual(livePeer);
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    const exited = { ...livePeer, pid: 2147483000 };
    await fs.writeFile(saved.file, JSON.stringify(exited));
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, hold);
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await receipt()).value).toEqual(exited);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'pending',
      startupWarning: 'MIGRATION_WAITING_FOR_EXCLUSIVE_STARTUP',
      workspaceAvailable: true,
    });
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, verified);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('completed');
    expect(await fs.readFile(path.join(target, 'script.js'), 'utf8')).toBe('original-script');
    await fs.writeFile(path.join(target, 'after-move.txt'), 'kept');
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, hold);
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await receipt()).value.phase).toBe('completed');
    expect(await fs.readFile(path.join(target, 'after-move.txt'), 'utf8')).toBe('kept');
  });

  it('keeps an interrupted managed move and its backup untouched until a verified handover arrives, then recovers it like an ordinary receipt', async () => {
    await requestWorkspaceMove(owner, bot, target, current, undefined, async () => {});
    const saved = await receipt();
    const interrupted = {
      ...saved.value,
      pid: 2147483000,
      processToken: saved.value.processToken.replace(/:[^:]+$/, ':crashed-successor'),
      phase: 'copying',
    };
    await fs.writeFile(saved.file, JSON.stringify(interrupted));
    await recoverWorkspaceMovesAtStartup(owner, true);
    expect((await receipt()).value).toEqual(interrupted);
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, async () => {});
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('completed');
    expect(await fs.readFile(path.join(target, 'script.js'), 'utf8')).toBe('original-script');
    const done = await receipt();
    const retained = { ...done.value, backupRemaining: true };
    await fs.writeFile(done.file, JSON.stringify(retained));
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, async () => 'hold' as const);
    expect((await receipt()).value).toEqual(retained);
    await recoverWorkspaceMovesAtStartup(owner, true, undefined, async () => {});
    expect((await receipt()).value.backupRemaining).toBe(false);
  });

  it('cancels only a provably deleted, untouched orphan and remains cancelled on restart', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess({ processIdentity: undefined });
    await fs.rm(path.dirname(source), { recursive: true });
    const deleted = vi.fn(async () => true);
    await recoverWorkspaceMovesAtStartup(owner, true, deleted);
    await recoverWorkspaceMovesAtStartup(owner, true, deleted);
    expect(deleted).toHaveBeenCalledExactlyOnceWith(bot);
    expect((await workspaceMoveStatus(owner, bot)).phase).toBe('cancelled');
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['profile-present', 'unknown-profile', 'home', 'backup', 'target', 'target-parent',
    'previousTarget', 'targetIdentity', 'digest', 'backupRemaining', 'sourceIdentity'])(
    'preserves recovery protection for an ambiguous pending move: %s', async (scenario) => {
      await requestWorkspaceMove(owner, bot, target, current);
      const initial = await workspaceMoveStatus(owner, bot);
      const updates: Record<string, unknown> = { processIdentity: undefined };
      if (scenario === 'previousTarget') updates.previousTarget = path.join(temporary, 'old-external');
      if (scenario === 'targetIdentity') updates.targetIdentity = '1:2:3';
      if (scenario === 'digest') updates.digest = 'already-inspected';
      if (scenario === 'backupRemaining') updates.backupRemaining = false;
      if (scenario === 'sourceIdentity') updates.sourceIdentity = '';
      await previousProcess(updates);
      if (scenario === 'home') await fs.rm(source, { recursive: true });
      else if (scenario === 'backup') await fs.rename(source, initial.backup!);
      else await fs.rm(path.dirname(source), { recursive: true });
      if (scenario === 'target') {
        await fs.mkdir(target);
        await fs.writeFile(path.join(target, 'keep.txt'), 'external-data');
      }
      if (scenario === 'target-parent') await fs.rename(path.dirname(target), `${path.dirname(target)}-unmounted`);
      const deleted = async () => {
        if (scenario === 'unknown-profile') throw new Error('catalog unavailable');
        return scenario !== 'profile-present';
      };
      await recoverWorkspaceMovesAtStartup(owner, true, deleted).catch(() => undefined);
      expect((await receipt()).value.phase).not.toBe('cancelled');
      if (scenario === 'backup') expect(await fs.readFile(path.join(initial.backup!, 'script.js'), 'utf8')).toBe('original-script');
      if (scenario === 'target') expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('external-data');
    },
  );

  it('does not probe orphan ownership for live requesters or nonexclusive startup', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await fs.rm(path.dirname(source), { recursive: true });
    const deleted = vi.fn(async () => true);
    await recoverWorkspaceMovesAtStartup(owner, true, deleted);
    expect(deleted).not.toHaveBeenCalled();
    await previousProcess();
    await expect(recoverWorkspaceMovesAtStartup(owner, false, deleted)).rejects.toThrow();
    expect(deleted).not.toHaveBeenCalled();
    expect((await receipt()).value.phase).toBe('pending');
  });

  it('keeps the original migration when deletion fails, cancelling only after its commit', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    const original = (await receipt()).value;
    await expect(withWorkspaceMoveDeletion(owner, bot, current, async () => {
      throw new Error('deletion rolled back');
    })).rejects.toThrow('deletion rolled back');
    expect((await receipt()).value).toEqual(original);
    await withWorkspaceMoveDeletion(owner, bot, current, async cancel => {
      expect((await receipt()).value.phase).toBe('pending');
      await cancel();
    });
    expect((await receipt()).value.phase).toBe('cancelled');
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
  });

  it('refuses deletion during an incomplete cutover', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess({ phase: 'switching' });
    const remove = vi.fn();
    await expect(withWorkspaceMoveDeletion(owner, bot, current, remove)).rejects.toThrow('WORKSPACE_MOVE_IN_PROGRESS');
    expect(remove).not.toHaveBeenCalled();
  });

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

  describe.each(['root', 'ancestor'])('approved %s junction', (layout) => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    let physicalSource: string;

    beforeEach(async () => {
      const previous = getUserDataDir();
      const physical = await fs.realpath(path.join(temporary, 'profile'));
      const alias = path.join(temporary, 'alias');
      await fs.symlink(layout === 'root' ? physical : path.dirname(physical), alias, linkType);
      const profile = layout === 'root' ? alias : path.join(alias, 'profile');
      const physicalOwner = ownerScopedPath(physical, 'test-owner');
      await fs.rename(owner, physicalOwner);
      owner = ownerScopedPath(profile, 'test-owner');
      source = path.join(owner, 'bots', bot, 'workspace');
      physicalSource = await fs.realpath(source);
      configureUserDataDir(profile);
      const binding = prepareWorkspaceProfile(profile, physical, 'test-owner');
      binding.bind();
      return () => {
        binding.discard();
        configureUserDataDir(previous);
      };
    });

    async function linkSkills() {
      await fs.symlink(path.join(source, '.cindy', 'memory'), path.join(source, 'skills'), linkType);
    }

    async function expectMoved() {
      const status = await workspaceMoveStatus(owner, bot);
      expect(status.error).toBeUndefined();
      expect(status).toMatchObject({ phase: 'completed', backupRemaining: false });
      expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
      expect(await fs.readFile(path.join(source, 'skills', 'fts.db'), 'utf8')).toBe('database-and-wal-sample');
    }

    it.runIf(process.platform !== 'win32')('preserves parent traversal through an external symlink', async () => {
      const external = path.join(temporary, 'external');
      const subdir = path.join(external, 'subdir');
      await fs.mkdir(subdir, { recursive: true });
      await fs.writeFile(path.join(external, 'script.js'), 'external-script');
      await fs.symlink(subdir, path.join(source, 'bridge'));
      await fs.symlink(`${source}/bridge/../script.js`, path.join(source, 'linked-script'));
      await moveTo(target);
      expect(await fs.readFile(path.join(target, 'linked-script'), 'utf8')).toBe('external-script');
    });

    it('moves an internal absolute junction out and back through the profile alias', async () => {
      await linkSkills();
      await moveTo(target);
      await expectMoved();
      expect(await fs.realpath(source)).toBe(await fs.realpath(target));
      await fs.unlink(path.join(target, 'skills'));
      await linkSkills();
      await moveTo(source);
      await expectMoved();
      expect(await fs.realpath(source)).toBe(physicalSource);
      await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.runIf(process.platform !== 'win32')('cleans a pre-upgrade backup with external and dangling alias links', async () => {
      const external = path.join(temporary, 'external');
      await fs.mkdir(external);
      await fs.writeFile(path.join(external, 'in.js'), 'external-script');
      await linkSkills();
      await fs.symlink(external, path.join(source, 'bridge'));
      await requestWorkspaceMove(owner, bot, target, current);
      const { backup } = await workspaceMoveStatus(owner, bot);
      await copyTree(physicalSource, target);
      for (const dir of [source, target]) {
        await fs.symlink(path.join(source, 'bridge', 'in.js'), path.join(dir, 'external-link'));
        await fs.symlink(path.join(source, 'none', 'x'), path.join(dir, 'dangling-link'));
      }
      const { digest } = await inspectTree(target);
      const targetIdentity = await directoryIdentity(target);
      await fs.rename(source, backup!);
      await fs.symlink(target, source, linkType);
      await previousProcess({ phase: 'switching', digest, targetIdentity });
      await recoverWorkspaceMovesAtStartup(owner, true);
      await expectMoved();
      await expect(fs.lstat(backup!)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(path.join(target, 'external-link'), 'utf8')).toBe('external-script');
    });

    it.runIf(process.platform !== 'win32')('moves an internal link through another internal alias link', async () => {
      await linkSkills();
      await fs.symlink(path.join(source, 'skills', 'fts.db'), path.join(source, 'extra'));
      await moveTo(target);
      await expectMoved();
      expect(await fs.readFile(path.join(target, 'extra'), 'utf8')).toBe('database-and-wal-sample');
    });

    it.runIf(process.platform !== 'win32')('moves an internal alias link whose parent traversal stays inside the workspace', async () => {
      await linkSkills();
      await fs.symlink(`${source}/.cindy/../script.js`, path.join(source, 'extra'));
      await moveTo(target);
      await expectMoved();
      expect(await fs.readFile(path.join(target, 'extra'), 'utf8')).toBe('original-script');
    });

    it('cleans a pre-upgrade backup with a self-referencing alias link', async () => {
      await linkSkills();
      await moveTo(target);
      await expectMoved();
      const second = path.join(path.dirname(target), 'second-move');
      await requestWorkspaceMove(owner, bot, second, current);
      const saved = await receipt();
      const backup = path.join(path.dirname(physicalSource), `.workspace-before-move-${saved.value.id}`);
      await copyTree(target, second, false, undefined, physicalSource, second);
      for (const dir of [target, second]) {
        await fs.symlink(source, path.join(dir, 'self'), linkType);
      }
      const { digest } = await inspectTree(second, physicalSource);
      const targetIdentity = await directoryIdentity(second);
      await fs.rename(physicalSource, backup);
      await fs.symlink(second, physicalSource, linkType);
      await previousProcess({ phase: 'switching', digest, targetIdentity });
      await recoverWorkspaceMovesAtStartup(owner, true);
      await expectMoved();
      await expect(fs.lstat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readlink(path.join(second, 'self'))).toBe(source);
    });

    it('cleans an unchanged backup after a crash following cutover', async () => {
      await linkSkills();
      await requestWorkspaceMove(owner, bot, target, current);
      const { backup } = await workspaceMoveStatus(owner, bot);
      await copyTree(physicalSource, target);
      const digest = (await inspectTree(physicalSource)).digest;
      const targetIdentity = await directoryIdentity(target);
      await fs.rename(source, backup!);
      await fs.symlink(target, source, linkType);
      await previousProcess({ phase: 'switching', digest, targetIdentity });
      await recoverWorkspaceMovesAtStartup(owner, true);
      await expectMoved();
      await expect(fs.lstat(backup!)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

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

  async function sameReceipt(candidate: string, journal: string) {
    if (path.basename(candidate) !== path.basename(journal)) return false;
    const [actual, expected] = await Promise.all([candidate, journal].map(file => fs.stat(path.dirname(file), { bigint: true })));
    return actual.dev === expected.dev && actual.ino === expected.ino;
  }

  it.each(['other', 'default'] as const)('restores the last committed location when committing %s fails', async (destination) => {
    await moveTo(target);
    const nextTarget = destination === 'default' ? source : path.join(path.dirname(target), 'second-move');
    await requestWorkspaceMove(owner, bot, nextTarget, current);
    await previousProcess();
    const journal = await receipt();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (await sameReceipt(String(to), journal.file)) {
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
      if (await sameReceipt(String(to), file)) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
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
        if (await sameReceipt(String(to), file)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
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

  it('restores the original before startup when publishing completion fails', async () => {
    await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    const { file } = await receipt();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (await sameReceipt(String(to), file) && JSON.parse(await fs.readFile(from, 'utf8')).phase === 'completed')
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

  it('writes workspace migration journals under a startup-approved linked userData root', async () => {
    const previousUserDataDir = getUserDataDir();
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const physicalRoot = path.join(temporary, 'linked-physical');
    const linkedRoot = path.join(temporary, 'linked-userdata');
    const linkedOwner = path.join(linkedRoot, 'owners', 'linked-owner');
    const linkedTarget = path.join(temporary, 'data-disk', 'linked-buddy');
    await fs.mkdir(path.join(physicalRoot, 'owners', 'linked-owner', 'bots', bot, 'workspace'), { recursive: true });
    await fs.writeFile(path.join(physicalRoot, 'owners', 'linked-owner', 'bots', bot, 'workspace', 'script.js'), 'linked-script');
    await fs.symlink(physicalRoot, linkedRoot, linkType);
    configureUserDataDir(linkedRoot);
    try {
      const requested = await requestWorkspaceMove(linkedOwner, bot, linkedTarget, current);
      expect(requested.phase).toBe('pending');
      expect((await workspaceMoveStatus(linkedOwner, bot)).phase).toBe('pending');
      const journalDir = path.join(physicalRoot, 'owners', 'linked-owner', 'workspace-migrations');
      const files = (await fs.readdir(journalDir)).filter((name) => name.endsWith('.json'));
      expect(files).toHaveLength(1);
    } finally {
      configureUserDataDir(previousUserDataDir);
    }
  });

  it('retains the first-move backup when an open file descriptor appends to it before cleanup', async () => {
    const requested = await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    const openFd = process.platform === 'win32'
      ? null
      : fsSync.openSync(path.join(source, 'script.js'), 'a');
    let injected = false;
    const unsubscribe = subscribeWorkspaceMigrationStartupProgress((progress) => {
      if (injected || progress?.phase !== 'cleaning' || progress.progress !== 96) return;
      injected = true;
      const fd = openFd ?? fsSync.openSync(path.join(requested.backup!, 'script.js'), 'a');
      try {
        fsSync.writeSync(fd, '\nlate-fd-append');
        fsSync.fsyncSync(fd);
      } finally {
        if (openFd === null) fsSync.closeSync(fd);
      }
    });
    try {
      await recoverWorkspaceMovesAtStartup(owner, true);
      expect(injected).toBe(true);
      expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
        phase: 'completed',
        backupRemaining: true,
        error: 'MOVED_BACKUP_RETAINED_FOR_REVIEW',
      });
      expect(await fs.readFile(path.join(requested.backup!, 'script.js'), 'utf8')).toBe(
        'original-script\nlate-fd-append',
      );
      expect(await fs.realpath(source)).toBe(await fs.realpath(target));
      expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
    } finally {
      unsubscribe();
      if (openFd !== null) fsSync.closeSync(openFd);
    }
  });

  it('refuses to delete the backup when its directory identity is replaced before cleanup or after digest verification', async () => {
    const first = await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    const displacedBefore = path.join(temporary, 'displaced-before-cleanup');
    let replacedBefore = false;
    const unsubscribeFirst = subscribeWorkspaceMigrationStartupProgress((progress) => {
      if (replacedBefore || progress?.phase !== 'cleaning' || progress.progress !== 96) return;
      replacedBefore = true;
      fsSync.renameSync(first.backup!, displacedBefore);
      fsSync.mkdirSync(path.join(first.backup!, '.cindy', 'memory'), { recursive: true });
      fsSync.writeFileSync(path.join(first.backup!, 'script.js'), 'original-script');
      fsSync.writeFileSync(
        path.join(first.backup!, '.cindy', 'memory', 'fts.db'),
        'database-and-wal-sample',
      );
    });
    try {
      await recoverWorkspaceMovesAtStartup(owner, true);
    } finally {
      unsubscribeFirst();
    }
    expect(replacedBefore).toBe(true);
    expect(await workspaceMoveStatus(owner, bot)).toMatchObject({
      phase: 'completed',
      backupRemaining: true,
      error: 'MOVED_BACKUP_RETAINED_FOR_REVIEW',
    });
    expect(await fs.readFile(path.join(first.backup!, 'script.js'), 'utf8')).toBe('original-script');
    expect(await fs.readFile(path.join(displacedBefore, 'script.js'), 'utf8')).toBe('original-script');

    const botSecond = 'bot-second';
    const sourceSecond = path.join(owner, 'bots', botSecond, 'workspace');
    const targetSecond = path.join(temporary, 'data-disk', 'buddy-second');
    await fs.mkdir(path.join(sourceSecond, '.cindy', 'memory'), { recursive: true });
    await fs.writeFile(path.join(sourceSecond, 'script.js'), 'second-script');
    await fs.writeFile(path.join(sourceSecond, '.cindy', 'memory', 'fts.db'), 'second-db');
    const second = await requestWorkspaceMove(owner, botSecond, targetSecond, current);
    const journalDir = path.join(owner, 'workspace-migrations');
    let secondJournalFile = '';
    let secondReceipt: Record<string, unknown> | null = null;
    for (const name of (await fs.readdir(journalDir)).filter((value) => value.endsWith('.json'))) {
      const candidatePath = path.join(journalDir, name);
      const parsed = JSON.parse(await fs.readFile(candidatePath, 'utf8')) as Record<string, unknown>;
      if (parsed.botId === botSecond) {
        secondJournalFile = candidatePath;
        secondReceipt = parsed;
        break;
      }
    }
    expect(secondReceipt).not.toBeNull();
    Object.assign(secondReceipt!, { processToken: 'previous-host-process', pid: 2147483000 });
    await fs.writeFile(secondJournalFile, JSON.stringify(secondReceipt));

    const displacedAfter = path.join(temporary, 'displaced-after-digest');
    const realReaddir = fs.readdir.bind(fs);
    let inCleaning = false;
    let replacedAfter = false;
    const unsubscribeSecond = subscribeWorkspaceMigrationStartupProgress((progress) => {
      if (progress?.phase === 'cleaning' && progress.progress === 96) inCleaning = true;
    });
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation((async (
      dirPath: Parameters<typeof fs.readdir>[0],
      options?: Parameters<typeof fs.readdir>[1],
    ) => {
      const entries = await realReaddir(dirPath, options as never);
      if (inCleaning && !replacedAfter && path.resolve(String(dirPath)) === path.resolve(second.target!)) {
        replacedAfter = true;
        fsSync.renameSync(second.backup!, displacedAfter);
        fsSync.mkdirSync(second.backup!, { recursive: true });
        fsSync.writeFileSync(path.join(second.backup!, 'sentinel.txt'), 'keep-replaced');
      }
      return entries;
    }) as typeof fs.readdir);
    try {
      await recoverWorkspaceMovesAtStartup(owner, true);
    } finally {
      readdirSpy.mockRestore();
      unsubscribeSecond();
    }
    expect(replacedAfter).toBe(true);
    expect(await workspaceMoveStatus(owner, botSecond)).toMatchObject({
      phase: 'completed',
      backupRemaining: true,
      error: 'MOVED_BACKUP_CLEANUP_INCOMPLETE',
    });
    expect(await fs.readFile(path.join(second.backup!, 'sentinel.txt'), 'utf8')).toBe('keep-replaced');
    expect(await fs.readFile(path.join(displacedAfter, 'script.js'), 'utf8')).toBe('second-script');
  });

  it('cleans up backups normally across an unmodified first move and subsequent relocation', async () => {
    const first = await requestWorkspaceMove(owner, bot, target, current);
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true);
    const firstStatus = await workspaceMoveStatus(owner, bot);
    expect(firstStatus).toMatchObject({
      phase: 'completed',
      backupRemaining: false,
    });
    expect(firstStatus.error).toBeUndefined();
    await expect(fs.lstat(first.backup!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.realpath(source)).toBe(await fs.realpath(target));

    const thirdTarget = path.join(temporary, 'data-disk', 'buddy-third');
    const second = await requestWorkspaceMove(owner, bot, thirdTarget, current);
    await previousProcess();
    await recoverWorkspaceMovesAtStartup(owner, true);
    const secondStatus = await workspaceMoveStatus(owner, bot);
    expect(secondStatus).toMatchObject({
      phase: 'completed',
      backupRemaining: false,
    });
    expect(secondStatus.error).toBeUndefined();
    await expect(fs.lstat(second.backup!)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.realpath(source)).toBe(await fs.realpath(thirdTarget));
    expect(await fs.readFile(path.join(source, 'script.js'), 'utf8')).toBe('original-script');
  });
});
