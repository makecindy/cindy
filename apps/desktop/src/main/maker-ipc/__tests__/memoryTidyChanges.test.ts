import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teammateProjectMemoryDir } from '../botProjectMemory.js';
import {
  createGlobalMemoryTidyCoordinator,
  GLOBAL_MEMORY_TIDY_STATE_FILE,
  type GlobalMemoryTidyCoordinatorDeps,
  type TidyTeammateInput,
} from '../globalMemoryTidy.js';
import {
  TIDY_CHANGE_HISTORY_LIMIT,
  TIDY_CHANGE_MAX_FILE_BYTES,
  TIDY_CHANGE_MAX_RUN_BYTES,
  tidyChangeDetailPath,
  tidyChangesDir,
  type TidyRunChangeDetail,
} from '../memoryTidyChangesCore.js';

describe('memoryTidyChanges', () => {
  let root = '';
  let ownerRoot = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-tidy-changes-'));
    ownerRoot = path.join(root, 'owner-a');
    await fs.mkdir(ownerRoot, { recursive: true });
  });

  afterEach(async () => {
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  async function makeBot(botId: string, displayName: string, baseRoot = ownerRoot): Promise<TidyTeammateInput> {
    const workspace = path.join(baseRoot, 'bots', botId, 'workspace');
    await fs.mkdir(teammateProjectMemoryDir(workspace), { recursive: true });
    await fs.mkdir(path.join(workspace, '.agents', 'skills'), { recursive: true });
    return { botId, displayName, workspace, memoryEnabled: true };
  }

  function makeCoordinator(
    bots: () => TidyTeammateInput[],
    executeTidyPrompt: GlobalMemoryTidyCoordinatorDeps['executeTidyPrompt'],
    overrides: Partial<GlobalMemoryTidyCoordinatorDeps> = {},
  ) {
    let clock = 1_800_000_000_000;
    const readOwnerRoot = overrides.readOwnerRoot ?? (() => ownerRoot);
    return {
      tick(ms = 1000) {
        clock += ms;
      },
      coordinator: createGlobalMemoryTidyCoordinator({
        readOwnerRoot,
        assertCurrent(expected) {
          if (readOwnerRoot() !== expected) throw new Error('OWNER_CHANGED');
        },
        listLocalTeammates: async () => bots(),
        countHumanMessages: async () => 50,
        hasConcurrentActivity: async () => false,
        executeTidyPrompt,
        now: () => clock,
        ...overrides,
      }),
    };
  }

  it('records added, modified, and deleted text files in memory and skills and undoes them cleanly', async () => {
    const bot = await makeBot('bot-1', 'Alpha');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const skillDir = path.join(bot.workspace, '.agents', 'skills', 'old-skill');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Core\n- old preference\n');
    await fs.writeFile(path.join(memDir, 'expired.md'), 'temporary note\n');
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), 'old skill body\n');
    await fs.writeFile(path.join(bot.workspace, 'AGENTS.md'), 'unchanged rules\n');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(2000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Core\n- updated preference\n');
        await fs.unlink(path.join(memDir, 'expired.md'));
        await fs.mkdir(path.join(bot.workspace, '.agents', 'skills', 'new-skill'), { recursive: true });
        await fs.writeFile(path.join(bot.workspace, '.agents', 'skills', 'new-skill', 'SKILL.md'), 'new skill body\n');
        await fs.writeFile(path.join(bot.workspace, 'AGENTS.md'), 'modified outside allowed dirs\n');
        return { ok: true, output: 'Tidied Alpha memory and skills.' };
      },
    );

    const runResult = await coordinator.run({ manual: true });
    expect(runResult.outcome).toBe('updated');

    const status = await coordinator.getStatus();
    const run = status.recentRuns?.[0];
    expect(run?.id).toBeTruthy();
    expect(run?.changeStatus).toBe('recorded');
    expect(run?.changedFileCount).toBe(3);
    expect(run?.undoableFileCount).toBe(3);
    expect(run?.undoneAt).toBeUndefined();

    const detail = await coordinator.getRunChangeDetail(run!.id!);
    expect(detail?.bots).toHaveLength(1);
    expect(detail?.bots[0]?.files.map((f) => [f.relativePath, f.status, f.undoable])).toEqual([
      ['.agents/skills/new-skill/SKILL.md', 'added', true],
      ['.cindy/memory/expired.md', 'deleted', true],
      ['.cindy/memory/MEMORY.md', 'modified', true],
    ]);
    expect(JSON.stringify(detail)).not.toContain('AGENTS.md');

    const undo = await coordinator.undoRun(run!.id!);
    expect(undo.status).toBe('undone');
    expect(undo.restoredCount).toBe(3);
    expect(undo.skippedCount).toBe(0);
    expect(undo.skippedFiles).toEqual([]);

    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('# Core\n- old preference\n');
    expect(await fs.readFile(path.join(memDir, 'expired.md'), 'utf8')).toBe('temporary note\n');
    await expect(fs.stat(path.join(bot.workspace, '.agents', 'skills', 'new-skill', 'SKILL.md'))).rejects.toThrow();
    await expect(fs.stat(path.join(bot.workspace, '.agents', 'skills', 'new-skill'))).rejects.toThrow();
    expect(await fs.readFile(path.join(bot.workspace, 'AGENTS.md'), 'utf8')).toBe('modified outside allowed dirs\n');

    const reloaded = makeCoordinator(() => [bot], async () => ({ ok: true, output: 'NO_CHANGES' })).coordinator;
    const afterRestart = await reloaded.getStatus();
    expect(afterRestart.recentRuns?.[0]?.undoneAt).toBe(undo.undoneAt);

    const secondUndo = await reloaded.undoRun(run!.id!);
    expect(secondUndo.status).toBe('already-undone');
    expect(secondUndo.restoredCount).toBe(3);
  });

  it('skips files modified, deleted, or recreated after tidying without overwriting newer content', async () => {
    const bot = await makeBot('bot-skip', 'Skipper');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'keep-revert.md'), 'before revert\n');
    await fs.writeFile(path.join(memDir, 'edited-later.md'), 'before edit\n');
    await fs.writeFile(path.join(memDir, 'deleted-by-tidy.md'), 'was deleted\n');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'keep-revert.md'), 'after tidy\n');
        await fs.writeFile(path.join(memDir, 'edited-later.md'), 'after tidy\n');
        await fs.unlink(path.join(memDir, 'deleted-by-tidy.md'));
        await fs.writeFile(path.join(memDir, 'added-later-edited.md'), 'added by tidy\n');
        return { ok: true, output: 'Updated files.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    await fs.writeFile(path.join(memDir, 'edited-later.md'), 'user edited after tidy\n');
    await fs.writeFile(path.join(memDir, 'deleted-by-tidy.md'), 'user recreated file\n');
    await fs.writeFile(path.join(memDir, 'added-later-edited.md'), 'user extended added file\n');

    const undo = await coordinator.undoRun(runId);
    expect(undo.status).toBe('undone');
    expect(undo.restoredCount).toBe(1);
    expect(undo.skippedCount).toBe(3);
    expect(undo.skippedFiles.map((f) => [f.relativePath, f.reason])).toEqual([
      ['.cindy/memory/added-later-edited.md', 'modified-after-tidy'],
      ['.cindy/memory/deleted-by-tidy.md', 'exists-after-delete'],
      ['.cindy/memory/edited-later.md', 'modified-after-tidy'],
    ]);

    expect(await fs.readFile(path.join(memDir, 'keep-revert.md'), 'utf8')).toBe('before revert\n');
    expect(await fs.readFile(path.join(memDir, 'edited-later.md'), 'utf8')).toBe('user edited after tidy\n');
    expect(await fs.readFile(path.join(memDir, 'deleted-by-tidy.md'), 'utf8')).toBe('user recreated file\n');
    expect(await fs.readFile(path.join(memDir, 'added-later-edited.md'), 'utf8')).toBe('user extended added file\n');
  });

  it('allows viewing but disables undo when a buddy had concurrent activity or activity check fails', async () => {
    const bot = await makeBot('bot-busy', 'Busy');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'before\n');

    const { coordinator } = makeCoordinator(
      () => [bot],
      async () => {
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'after\n');
        return { ok: true, output: 'Updated.' };
      },
      { hasConcurrentActivity: async () => { throw new Error('db unavailable'); } },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run.changeStatus).toBe('recorded');
    expect(run.changedFileCount).toBe(1);
    expect(run.undoableFileCount).toBe(0);

    const detail = await coordinator.getRunChangeDetail(run.id!);
    expect(detail?.bots[0]?.concurrentActivity).toBe(true);
    expect(detail?.bots[0]?.files[0]?.undoable).toBe(false);

    const undo = await coordinator.undoRun(run.id!);
    expect(undo.status).toBe('not-undoable');
    expect(undo.blockedReason).toBe('concurrent-activity');
    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('after\n');
  });

  it('records and allows undoing partial file changes when tidying fails or throws mid-run', async () => {
    const bot = await makeBot('bot-fail', 'Partial');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'v1\n');

    const execute = vi.fn<GlobalMemoryTidyCoordinatorDeps['executeTidyPrompt']>()
      .mockImplementationOnce(async () => {
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'v2-before-timeout\n');
        return { ok: false, output: 'timed out', reason: 'timeout' };
      })
      .mockImplementationOnce(async () => {
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'v3-before-crash\n');
        throw new Error('unexpected crash');
      });

    const { coordinator, tick } = makeCoordinator(() => [bot], execute);

    expect((await coordinator.run({ manual: true })).outcome).toBe('error');
    const firstRun = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(firstRun.outcome).toBe('error');
    expect(firstRun.changeStatus).toBe('recorded');
    expect(firstRun.undoableFileCount).toBe(1);
    expect((await coordinator.undoRun(firstRun.id!)).status).toBe('undone');
    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('v1\n');

    tick(5000);
    expect((await coordinator.run({ manual: true })).outcome).toBe('error');
    const secondRun = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(secondRun.outcome).toBe('error');
    expect(secondRun.changeStatus).toBe('recorded');
    expect((await coordinator.undoRun(secondRun.id!)).status).toBe('undone');
    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('v1\n');
  });

  it('enforces mutual exclusion between tidying, concurrent undo, and repeated undo clicks', async () => {
    const bot = await makeBot('bot-mutex', 'Mutex');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'initial\n');

    let tidyGate = Promise.withResolvers<void>();
    let listGate: PromiseWithResolvers<void> | null = null;
    let firstPass = true;

    const { coordinator } = makeCoordinator(
      () => [bot],
      async () => {
        if (firstPass) {
          firstPass = false;
          await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'tidied\n');
          return { ok: true, output: 'Done.' };
        }
        await tidyGate.promise;
        return { ok: true, output: 'NO_CHANGES' };
      },
      {
        listLocalTeammates: async () => {
          if (listGate) await listGate.promise;
          return [bot];
        },
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    const secondRunPromise = coordinator.run({ manual: true });
    await Promise.resolve();
    const undoWhileTidying = await coordinator.undoRun(runId);
    expect(undoWhileTidying.status).toBe('busy');
    expect(undoWhileTidying.blockedReason).toBe('tidy-running');
    tidyGate.resolve();
    await secondRunPromise;

    listGate = Promise.withResolvers<void>();
    const undoPromise = coordinator.undoRun(runId);
    await Promise.resolve();
    const doubleClickUndo = await coordinator.undoRun(runId);
    expect(doubleClickUndo.status).toBe('busy');
    expect(doubleClickUndo.blockedReason).toBe('undo-running');

    const tidyWhileUndoing = await coordinator.run({ manual: true });
    expect(tidyWhileUndoing.outcome).toBe('skipped');
    expect(tidyWhileUndoing.summary).toBe('undo-in-progress');

    listGate.resolve();
    const undoDone = await undoPromise;
    expect(undoDone.status).toBe('undone');
    expect(undoDone.restoredCount).toBe(1);
  });

  it('retains only the 5 most recent runs with changes and prunes older detail files', async () => {
    const bot = await makeBot('bot-prune', 'Pruner');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    let version = 0;

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        version += 1;
        tick(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), `version-${version}\n`);
        return { ok: true, output: `Updated to ${version}` };
      },
    );

    for (let i = 0; i < TIDY_CHANGE_HISTORY_LIMIT + 2; i += 1) {
      await coordinator.run({ manual: true });
    }

    const runs = (await coordinator.getStatus()).recentRuns ?? [];
    const recorded = runs.filter((r) => r.changeStatus === 'recorded');
    expect(recorded).toHaveLength(TIDY_CHANGE_HISTORY_LIMIT);

    const filesOnDisk = await fs.readdir(tidyChangesDir(ownerRoot));
    expect(filesOnDisk.filter((name) => name.endsWith('.json'))).toHaveLength(TIDY_CHANGE_HISTORY_LIMIT);

    const prunedRun = runs[TIDY_CHANGE_HISTORY_LIMIT]!;
    expect(prunedRun.changeStatus).toBeUndefined();
    expect(prunedRun.id).toBeTruthy();
    expect(await coordinator.getRunChangeDetail(prunedRun.id!)).toBeNull();
  });

  it('marks oversized files and over-budget runs as too large without recording content or enabling undo', async () => {
    const bot = await makeBot('bot-large', 'Large');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const unchangedHuge = 'a'.repeat(TIDY_CHANGE_MAX_FILE_BYTES + 2048);
    await fs.writeFile(path.join(memDir, 'unchanged-huge.md'), unchangedHuge);

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'huge-added.md'), 'b'.repeat(TIDY_CHANGE_MAX_FILE_BYTES + 1024));
        const chunk = 'c'.repeat(100 * 1024);
        const filesToExceedBudget = Math.ceil(TIDY_CHANGE_MAX_RUN_BYTES / (100 * 1024)) + 2;
        for (let i = 0; i < filesToExceedBudget; i += 1) {
          await fs.writeFile(path.join(memDir, `part-${String(i).padStart(2, '0')}.md`), chunk);
        }
        return { ok: true, output: 'Added large files.' };
      },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    const detail = await coordinator.getRunChangeDetail(run.id!);
    const files = detail?.bots[0]?.files ?? [];
    expect(files.some((f) => f.relativePath.endsWith('unchanged-huge.md'))).toBe(false);

    const hugeAdded = files.find((f) => f.relativePath.endsWith('huge-added.md'));
    expect(hugeAdded?.tooLarge).toBe(true);
    expect(hugeAdded?.undoable).toBe(false);
    expect(hugeAdded?.afterContent).toBeUndefined();

    expect(files.some((f) => f.relativePath.includes('part-') && f.tooLarge === true && f.undoable === false)).toBe(true);
    expect(files.some((f) => f.relativePath.includes('part-') && !f.tooLarge && f.undoable === true)).toBe(true);
  });

  it('rejects symlinks, out-of-bounds tampered paths, deleted buddies, and moved workspaces on undo', async () => {
    const bot = await makeBot('bot-sec', 'Guard');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const outsideFile = path.join(root, 'outside-secret.md');
    await fs.writeFile(outsideFile, 'outside original\n');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'before\n');

    let liveBots: TidyTeammateInput[] = [bot];
    const { coordinator } = makeCoordinator(
      () => liveBots,
      async () => {
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'after\n');
        return { ok: true, output: 'Updated.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    const detailFile = tidyChangeDetailPath(ownerRoot, runId);
    const stored = JSON.parse(await fs.readFile(detailFile, 'utf8')) as TidyRunChangeDetail;
    stored.bots[0]!.files.push({
      relativePath: '../outside-secret.md',
      status: 'modified',
      beforeContent: 'tampered',
      afterContent: 'outside original\n',
      undoable: true,
    });
    await fs.writeFile(detailFile, JSON.stringify(stored, null, 2));

    await fs.unlink(path.join(memDir, 'MEMORY.md'));
    await fs.symlink(outsideFile, path.join(memDir, 'MEMORY.md'));

    const symlinkResult = await coordinator.undoRun(runId);
    expect(symlinkResult.status).toBe('none-restored');
    expect(symlinkResult.restoredCount).toBe(0);
    expect(symlinkResult.skippedFiles.map((f) => [f.relativePath, f.reason])).toEqual([
      ['.cindy/memory/MEMORY.md', 'symlink'],
      ['../outside-secret.md', 'invalid-path'],
    ]);
    expect(await fs.readFile(outsideFile, 'utf8')).toBe('outside original\n');

    liveBots = [];
    const deletedBotResult = await coordinator.undoRun(runId);
    expect(deletedBotResult.status).toBe('none-restored');
    expect(deletedBotResult.blockedReason).toBe('bot-missing');

    liveBots = [{ ...bot, workspace: path.join(root, 'moved-workspace') }];
    const movedWorkspaceResult = await coordinator.undoRun(runId);
    expect(movedWorkspaceResult.status).toBe('none-restored');
    expect(movedWorkspaceResult.blockedReason).toBe('workspace-missing');
  });

  it('aborts detail read and undo when active account switches mid-operation', async () => {
    const bot = await makeBot('bot-acct', 'Account');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'before\n');

    const ownerB = path.join(root, 'owner-b');
    await fs.mkdir(ownerB, { recursive: true });
    let activeOwner = ownerRoot;
    let switchDuringList = false;

    const { coordinator } = makeCoordinator(
      () => [bot],
      async () => {
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'after\n');
        return { ok: true, output: 'Updated.' };
      },
      {
        readOwnerRoot: () => activeOwner,
        listLocalTeammates: async () => {
          if (switchDuringList) activeOwner = ownerB;
          return [bot];
        },
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    activeOwner = ownerB;
    expect(await coordinator.getRunChangeDetail(runId)).toBeNull();

    activeOwner = ownerRoot;
    switchDuringList = true;
    await expect(coordinator.undoRun(runId)).rejects.toThrow('OWNER_CHANGED');
    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('after\n');
  });

  it('reads legacy state files without change fields and tolerates corrupt detail files and pre-snapshot errors', async () => {
    const bot = await makeBot('bot-legacy', 'Legacy');
    const stateFile = path.join(ownerRoot, GLOBAL_MEMORY_TIDY_STATE_FILE);
    await fs.writeFile(stateFile, JSON.stringify({
      version: 1,
      recentRuns: [
        { trigger: 'manual', startedAt: 1000, finishedAt: 2000, outcome: 'updated' },
      ],
    }));

    const { coordinator } = makeCoordinator(
      () => [bot],
      async () => ({ ok: true, output: 'Updated.' }),
    );
    const legacyStatus = await coordinator.getStatus();
    expect(legacyStatus.recentRuns).toEqual([
      { trigger: 'manual', startedAt: 1000, finishedAt: 2000, outcome: 'updated' },
    ]);

    await fs.mkdir(tidyChangesDir(ownerRoot), { recursive: true });
    await fs.writeFile(tidyChangeDetailPath(ownerRoot, 'corrupt-run-1'), '{broken json');
    expect(await coordinator.getRunChangeDetail('corrupt-run-1')).toBeNull();

    const badWorkspace = path.join(ownerRoot, 'bots', 'bot-bad', 'workspace');
    await fs.mkdir(path.dirname(badWorkspace), { recursive: true });
    await fs.writeFile(badWorkspace, 'not a directory');
    const badBot: TidyTeammateInput = {
      botId: 'bot-bad',
      displayName: 'Bad',
      workspace: badWorkspace,
      memoryEnabled: true,
    };
    const { coordinator: unavailableCoordinator } = makeCoordinator(
      () => [badBot],
      async () => ({ ok: true, output: 'Finished despite snapshot error.' }),
    );
    const runResult = await unavailableCoordinator.run({ manual: true });
    expect(runResult.outcome).toBe('updated');
    const unavailableRun = (await unavailableCoordinator.getStatus()).recentRuns?.[0];
    expect(unavailableRun?.changeStatus).toBe('unavailable');
  });
});
