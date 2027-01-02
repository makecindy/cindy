import { existsSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { MakerMemoryManager, type Logger } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBotMemoryService } from '../botMemoryService.js';
import { saveBotSkill, setBotProjectSkillsDir } from '../botSkillStore.js';
import { teammateProjectMemoryDir } from '../botProjectMemory.js';
import { runLocalFileOp } from '../../file-browser/deviceOpLocalCore.js';
import {
  beginManualTeammateWrite,
  clearManualTeammateWriteActivityForTests,
  hasManualTeammateWriteOverlap,
} from '../memoryTidyWriteActivityCore.js';
import {
  createGlobalMemoryTidyCoordinator,
  GLOBAL_MEMORY_TIDY_STATE_FILE,
  type GlobalMemoryTidyCoordinatorDeps,
  type TidyTeammateInput,
} from '../globalMemoryTidy.js';
import {
  TIDY_CHANGE_HISTORY_LIMIT,
  TIDY_CHANGE_MAX_FILE_BYTES,
  TIDY_CHANGE_MAX_FILES_PER_BOT,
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
    clearManualTeammateWriteActivityForTests();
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
        hasRunningActivity: async () => false,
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

  it('skips the whole buddy without modifying any file when any file changed, was deleted, or was recreated after tidying', async () => {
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
    expect(undo.status).toBe('none-restored');
    expect(undo.restoredCount).toBe(0);
    expect(undo.skippedCount).toBe(3);
    expect(undo.skippedFiles.map((f) => [f.relativePath, f.reason])).toEqual([
      ['.cindy/memory/added-later-edited.md', 'modified-after-tidy'],
      ['.cindy/memory/deleted-by-tidy.md', 'exists-after-delete'],
      ['.cindy/memory/edited-later.md', 'modified-after-tidy'],
    ]);

    expect(await fs.readFile(path.join(memDir, 'keep-revert.md'), 'utf8')).toBe('after tidy\n');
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
    expect(files.every((f) => f.undoable === false)).toBe(true);
    expect(run.undoableFileCount).toBe(0);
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

  it('does not treat untouched overflow files as added or delete them on undo when a buddy has 201 files', async () => {
    const bot = await makeBot('bot-201', 'ManyFiles');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    for (let i = 1; i <= 201; i += 1) {
      await fs.writeFile(path.join(memDir, `note-${String(i).padStart(3, '0')}.md`), `content-${i}\n`);
    }

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(path.join(memDir, 'note-001.md'));
        return { ok: true, output: 'Deleted note-001.md' };
      },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run.changeStatus).toBe('recorded');
    expect(run.changedFileCount).toBe(1);
    expect(run.undoableFileCount).toBe(0);

    const detail = await coordinator.getRunChangeDetail(run.id!);
    expect(detail?.bots[0]?.files.map((f) => [f.relativePath, f.status, f.undoable])).toEqual([
      ['.cindy/memory/note-001.md', 'deleted', false],
    ]);

    const undo = await coordinator.undoRun(run.id!);
    expect(undo.status).toBe('not-undoable');
    expect(await fs.readFile(path.join(memDir, 'note-201.md'), 'utf8')).toBe('content-201\n');
    await expect(fs.stat(path.join(memDir, 'note-001.md'))).rejects.toThrow();
  });

  it('marks pre-existing binary, non-UTF-8, and symlink files rewritten as text as unrecorded and non-undoable', async () => {
    const bot = await makeBot('bot-non-text', 'NonText');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const externalTarget = path.join(root, 'external-link-target.md');
    await fs.writeFile(externalTarget, 'external content\n');
    await fs.writeFile(path.join(memDir, 'asset.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await fs.writeFile(path.join(memDir, 'latin.txt'), Buffer.from([0xff, 0xfe, 0x80, 0x81]));
    await fs.symlink(externalTarget, path.join(memDir, 'linked.md'));

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'asset.bin'), 'rewritten binary as utf8\n');
        await fs.writeFile(path.join(memDir, 'latin.txt'), 'rewritten non-utf8 as utf8\n');
        await fs.unlink(path.join(memDir, 'linked.md'));
        await fs.writeFile(path.join(memDir, 'linked.md'), 'replaced symlink with utf8\n');
        return { ok: true, output: 'Rewrote files.' };
      },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run.changeStatus).toBe('recorded');
    expect(run.changedFileCount).toBe(3);
    expect(run.undoableFileCount).toBe(0);

    const detail = await coordinator.getRunChangeDetail(run.id!);
    expect(detail?.bots[0]?.files.map((f) => [f.relativePath, f.status, f.undoable, Boolean(f.unrecorded)])).toEqual([
      ['.cindy/memory/asset.bin', 'modified', false, true],
      ['.cindy/memory/latin.txt', 'modified', false, true],
      ['.cindy/memory/linked.md', 'modified', false, true],
    ]);

    const undo = await coordinator.undoRun(run.id!);
    expect(undo.status).toBe('not-undoable');
    expect(await fs.readFile(path.join(memDir, 'asset.bin'), 'utf8')).toBe('rewritten binary as utf8\n');
    expect(await fs.readFile(path.join(memDir, 'latin.txt'), 'utf8')).toBe('rewritten non-utf8 as utf8\n');
    expect(await fs.readFile(path.join(memDir, 'linked.md'), 'utf8')).toBe('replaced symlink with utf8\n');
  });

  it('captures post-tidy snapshot before snapshotTeammate and checks concurrent activity through snapshot completion', async () => {
    const bot = await makeBot('bot-timing', 'Timing');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'before\n');

    let clock = 1_800_000_000_000;
    const events: string[] = [];
    const concurrentCalls: Array<{ startedAt: number; untilMs: number }> = [];
    const coordinator = createGlobalMemoryTidyCoordinator({
      readOwnerRoot: () => ownerRoot,
      assertCurrent: () => {},
      listLocalTeammates: async () => [bot],
      countHumanMessages: async () => 50,
      now: () => {
        clock += 100;
        return clock;
      },
      executeTidyPrompt: async () => {
        events.push('execute');
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'after\n');
        return { ok: true, output: 'Updated MEMORY.md' };
      },
      snapshotTeammate: async () => {
        events.push('snapshotTeammate');
        await fs.writeFile(path.join(memDir, 'late-buddy-note.md'), 'written after tidy finished\n');
      },
      hasRunningActivity: async () => false,
      hasConcurrentActivity: async (_botId, _workspace, startedAt, untilMs) => {
        events.push('hasConcurrentActivity');
        concurrentCalls.push({ startedAt, untilMs });
        return false;
      },
    });

    await coordinator.run({ manual: true });
    const status = await coordinator.getStatus();
    const run = status.recentRuns?.[0]!;
    const detail = await coordinator.getRunChangeDetail(run.id!);

    expect(detail?.bots[0]?.files.map((f) => f.relativePath)).toEqual(['.cindy/memory/MEMORY.md']);
    expect(concurrentCalls).toHaveLength(1);
    expect(concurrentCalls[0]!.untilMs).toBeGreaterThan(run.finishedAt);

    const stateOnDisk = JSON.parse(
      await fs.readFile(path.join(ownerRoot, GLOBAL_MEMORY_TIDY_STATE_FILE), 'utf8'),
    ) as { bots: Record<string, { filesSince: number }> };
    expect(stateOnDisk.bots[bot.botId]?.filesSince).toBe(run.finishedAt);
  });

  it('preserves POSIX permissions when undoing modified and deleted files and writes detail files as 0600', async () => {
    if (process.platform === 'win32') return;
    const bot = await makeBot('bot-perms', 'Perms');
    const skillDir = path.join(bot.workspace, '.agents', 'skills', 'runner');
    await fs.mkdir(skillDir, { recursive: true });
    const modScript = path.join(skillDir, 'run.sh');
    const delScript = path.join(skillDir, 'cleanup.sh');
    await fs.writeFile(modScript, 'echo v1\n');
    await fs.chmod(modScript, 0o755);
    await fs.writeFile(delScript, 'echo old\n');
    await fs.chmod(delScript, 0o755);

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(modScript, 'echo v2\n');
        await fs.chmod(modScript, 0o755);
        await fs.unlink(delScript);
        return { ok: true, output: 'Tidied scripts.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;
    const detailStat = await fs.lstat(tidyChangeDetailPath(ownerRoot, runId), { bigint: true });
    expect(Number(detailStat.mode & 0o777n)).toBe(0o600);
    const detailView = await coordinator.getRunChangeDetail(runId);
    expect(detailView?.bots[0]?.files.every((file) => !('beforeMode' in file))).toBe(true);

    const undo = await coordinator.undoRun(runId);
    expect(undo.status).toBe('undone');
    expect(undo.restoredCount).toBe(2);

    const modStat = await fs.lstat(modScript, { bigint: true });
    const delStat = await fs.lstat(delScript, { bigint: true });
    expect(Number(modStat.mode & 0o777n)).toBe(0o755);
    expect(Number(delStat.mode & 0o777n)).toBe(0o755);
    expect(await fs.readFile(modScript, 'utf8')).toBe('echo v1\n');
    expect(await fs.readFile(delScript, 'utf8')).toBe('echo old\n');
  });

  it('does not mark overflow files as deleted when post-tidy snapshot is truncated', async () => {
    const bot = await makeBot('bot-after-trunc', 'AfterTrunc');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    for (let i = 1; i <= TIDY_CHANGE_MAX_FILES_PER_BOT; i += 1) {
      await fs.writeFile(path.join(memDir, `note-${String(i).padStart(3, '0')}.md`), `content ${i}\n`);
    }

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'note-000.md'), 'newly added\n');
        return { ok: true, output: 'Added note-000.md' };
      },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run.undoableFileCount).toBe(0);
    const detail = await coordinator.getRunChangeDetail(run.id!);
    expect(detail?.bots[0]?.files.map((f) => [f.relativePath, f.status, f.undoable])).toEqual([
      ['.cindy/memory/note-000.md', 'added', false],
    ]);
    expect((await coordinator.undoRun(run.id!)).status).toBe('not-undoable');
  });

  it('captures post-tidy snapshot and extends concurrent cutoff even when executeTidyPrompt throws', async () => {
    const bot = await makeBot('bot-throw', 'ThrowTiming');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'before\n');

    let clock = 1_800_000_000_000;
    const concurrentCalls: Array<{ startedAt: number; untilMs: number }> = [];
    const coordinator = createGlobalMemoryTidyCoordinator({
      readOwnerRoot: () => ownerRoot,
      assertCurrent: () => {},
      listLocalTeammates: async () => [bot],
      countHumanMessages: async () => 50,
      now: () => {
        clock += 100;
        return clock;
      },
      executeTidyPrompt: async () => {
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'partial write\n');
        throw new Error('boom');
      },
      hasRunningActivity: async () => false,
      hasConcurrentActivity: async (_botId, _workspace, startedAt, untilMs) => {
        concurrentCalls.push({ startedAt, untilMs });
        return false;
      },
    });

    const res = await coordinator.run({ manual: true });
    expect(res.outcome).toBe('error');
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run.changeStatus).toBe('recorded');
    expect(concurrentCalls).toHaveLength(1);
    expect(concurrentCalls[0]!.untilMs).toBeGreaterThan(run.finishedAt);
    const detail = await coordinator.getRunChangeDetail(run.id!);
    expect(detail?.bots[0]?.files.map((f) => f.relativePath)).toEqual(['.cindy/memory/MEMORY.md']);
  });

  it('records and restores UTF-8 BOM files with exact original bytes', async () => {
    const bot = await makeBot('bot-bom', 'Bom');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const bomPath = path.join(memDir, 'MEMORY.md');
    const beforeBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Core\n- before\n', 'utf8')]);
    const afterBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Core\n- after\n', 'utf8')]);
    await fs.writeFile(bomPath, beforeBytes);

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(bomPath, afterBytes);
        return { ok: true, output: 'Updated BOM memory.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    const undo = await coordinator.undoRun(runId);
    expect(undo.status).toBe('undone');
    expect(undo.restoredCount).toBe(1);
    expect(undo.skippedCount).toBe(0);

    const restoredBytes = await fs.readFile(bomPath);
    expect(Buffer.compare(restoredBytes, beforeBytes)).toBe(0);
  });

  it('keeps moved content intact when source MEMORY.md was edited after tidying', async () => {
    const bot = await makeBot('bot-move-edit', 'MoveEdit');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Core\n- keep\n- moved section\n');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Core\n- keep\n');
        await fs.writeFile(path.join(memDir, 'topic.md'), '- moved section\n');
        return { ok: true, output: 'Split topic.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Core\n- keep\n- new user note\n');

    const undo = await coordinator.undoRun(runId);
    expect(undo.status).toBe('none-restored');
    expect(undo.restoredCount).toBe(0);
    expect(undo.skippedFiles.map((f) => [f.relativePath, f.reason])).toEqual([
      ['.cindy/memory/MEMORY.md', 'modified-after-tidy'],
    ]);
    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('# Core\n- keep\n- new user note\n');
    expect(await fs.readFile(path.join(memDir, 'topic.md'), 'utf8')).toBe('- moved section\n');
  });

  it('disables undo for the whole buddy when an oversized MEMORY.md was split into small files', async () => {
    const bot = await makeBot('bot-split-large', 'SplitLarge');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const hugeOriginal = `# Core\n${'x'.repeat(140 * 1024)}\n- moved paragraph\n`;
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), hugeOriginal);

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), '# Core\n- summary\n');
        await fs.writeFile(path.join(memDir, 'topic.md'), '- moved paragraph\n');
        return { ok: true, output: 'Split large memory.' };
      },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run.changeStatus).toBe('recorded');
    expect(run.changedFileCount).toBe(2);
    expect(run.undoableFileCount).toBe(0);

    const detail = await coordinator.getRunChangeDetail(run.id!);
    expect(detail?.bots[0]?.files.every((f) => f.undoable === false)).toBe(true);

    const undo = await coordinator.undoRun(run.id!);
    expect(undo.status).toBe('not-undoable');
    expect(undo.blockedReason).toBe('too-large');
    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('# Core\n- summary\n');
    expect(await fs.readFile(path.join(memDir, 'topic.md'), 'utf8')).toBe('- moved paragraph\n');
  });

  it('disables undo for the whole buddy when a non-UTF-8 file was replaced by a new UTF-8 file', async () => {
    const bot = await makeBot('bot-nonutf8-replace', 'NonUtf8Replace');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'legacy.txt'), Buffer.from([0xff, 0xfe, 0x80, 0x81]));

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(path.join(memDir, 'legacy.txt'));
        await fs.writeFile(path.join(memDir, 'converted.md'), 'migrated text\n');
        return { ok: true, output: 'Migrated legacy note.' };
      },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run.changeStatus).toBe('recorded');
    expect(run.changedFileCount).toBe(2);
    expect(run.undoableFileCount).toBe(0);

    const detail = await coordinator.getRunChangeDetail(run.id!);
    expect(detail?.bots[0]?.files.every((f) => f.undoable === false)).toBe(true);

    const undo = await coordinator.undoRun(run.id!);
    expect(undo.status).toBe('not-undoable');
    expect(undo.blockedReason).toBe('unrecorded');
    await expect(fs.stat(path.join(memDir, 'legacy.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(memDir, 'converted.md'), 'utf8')).toBe('migrated text\n');
  });

  it('keeps merged content in target file when deleted source file was recreated after tidying', async () => {
    const bot = await makeBot('bot-merge-recreate', 'MergeRecreate');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'source.md'), 'important fact\n');
    await fs.writeFile(path.join(memDir, 'target.md'), '# Target\n');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(path.join(memDir, 'source.md'));
        await fs.writeFile(path.join(memDir, 'target.md'), '# Target\nimportant fact\n');
        return { ok: true, output: 'Merged source into target.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    await fs.writeFile(path.join(memDir, 'source.md'), 'new file created by user\n');

    const undo = await coordinator.undoRun(runId);
    expect(undo.status).toBe('none-restored');
    expect(undo.restoredCount).toBe(0);
    expect(undo.skippedFiles.map((f) => [f.relativePath, f.reason])).toEqual([
      ['.cindy/memory/source.md', 'exists-after-delete'],
    ]);
    expect(await fs.readFile(path.join(memDir, 'source.md'), 'utf8')).toBe('new file created by user\n');
    expect(await fs.readFile(path.join(memDir, 'target.md'), 'utf8')).toBe('# Target\nimportant fact\n');
  });

  it('restores one buddy completely while skipping another blocked buddy untouched', async () => {
    const botA = await makeBot('bot-ok', 'CleanBot');
    const botB = await makeBot('bot-blocked', 'BlockedBot');
    const memA = teammateProjectMemoryDir(botA.workspace);
    const memB = teammateProjectMemoryDir(botB.workspace);
    await fs.writeFile(path.join(memA, 'MEMORY.md'), 'a before\n');
    await fs.writeFile(path.join(memB, 'MEMORY.md'), 'b before\n');

    const { coordinator, tick } = makeCoordinator(
      () => [botA, botB],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memA, 'MEMORY.md'), 'a after\n');
        await fs.writeFile(path.join(memA, 'extra-a.md'), 'a added\n');
        await fs.writeFile(path.join(memB, 'MEMORY.md'), 'b after\n');
        await fs.writeFile(path.join(memB, 'extra-b.md'), 'b moved content\n');
        return { ok: true, output: 'Tidied both buddies.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    await fs.writeFile(path.join(memB, 'MEMORY.md'), 'b user edit\n');

    const undo = await coordinator.undoRun(runId);
    expect(undo.status).toBe('undone');
    expect(undo.restoredCount).toBe(2);
    expect(undo.skippedCount).toBe(1);
    expect(undo.skippedFiles).toEqual([{
      botId: botB.botId,
      displayName: botB.displayName,
      relativePath: '.cindy/memory/MEMORY.md',
      reason: 'modified-after-tidy',
    }]);

    expect(await fs.readFile(path.join(memA, 'MEMORY.md'), 'utf8')).toBe('a before\n');
    await expect(fs.stat(path.join(memA, 'extra-a.md'))).rejects.toThrow();
    expect(await fs.readFile(path.join(memB, 'MEMORY.md'), 'utf8')).toBe('b user edit\n');
    expect(await fs.readFile(path.join(memB, 'extra-b.md'), 'utf8')).toBe('b moved content\n');
  });

  it('stops immediately without deleting added files when an earlier restore step fails mid-apply', async () => {
    if (process.platform === 'win32') return;
    const bot = await makeBot('bot-mid-fail', 'MidFail');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const newSkillDir = path.join(bot.workspace, '.agents', 'skills', 'moved-skill');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'before move\n');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'after move\n');
        await fs.mkdir(newSkillDir, { recursive: true });
        await fs.writeFile(path.join(newSkillDir, 'SKILL.md'), 'moved into skill\n');
        return { ok: true, output: 'Moved note to skill.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    await fs.chmod(memDir, 0o555);
    try {
      const undo = await coordinator.undoRun(runId);
      expect(undo.status).toBe('none-restored');
      expect(undo.restoredCount).toBe(0);
      expect(undo.skippedCount).toBe(2);
      expect(undo.skippedFiles.map((f) => [f.relativePath, f.reason])).toEqual([
        ['.cindy/memory/MEMORY.md', 'write-failed'],
        ['.agents/skills/moved-skill/SKILL.md', 'write-failed'],
      ]);
      expect(await fs.readFile(path.join(newSkillDir, 'SKILL.md'), 'utf8')).toBe('moved into skill\n');
      expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('after move\n');
    } finally {
      await fs.chmod(memDir, 0o755);
    }
  });

  it('rolls back completed writes for a buddy on mid-apply failure, keeps retryable, and does not affect another buddy', async () => {
    if (process.platform === 'win32') return;
    const botA = await makeBot('bot-rb-a', 'RollbackA');
    const botB = await makeBot('bot-rb-b', 'CleanB');
    const memA = teammateProjectMemoryDir(botA.workspace);
    const subZ = path.join(memA, 'z');
    await fs.mkdir(subZ, { recursive: true });
    const fileA = path.join(memA, 'a.md');
    const fileZ = path.join(subZ, 'source.md');
    await fs.writeFile(fileA, '# A\n');
    await fs.chmod(fileA, 0o755);
    await fs.writeFile(fileZ, '# Source\n- moved fact\n');

    const { coordinator: singleCoord, tick: singleTick } = makeCoordinator(
      () => [botA],
      async () => {
        singleTick(1000);
        await fs.writeFile(fileA, '# A\n- moved fact\n');
        await fs.chmod(fileA, 0o755);
        await fs.writeFile(fileZ, '# Source\n');
        return { ok: true, output: 'Moved fact from z/source.md to a.md.' };
      },
    );

    await singleCoord.run({ manual: true });
    const runId = (await singleCoord.getStatus()).recentRuns?.[0]?.id!;

    await fs.chmod(subZ, 0o555);
    try {
      const failedUndo = await singleCoord.undoRun(runId);
      expect(failedUndo.status).toBe('none-restored');
      expect(failedUndo.restoredCount).toBe(0);
      expect(await fs.readFile(fileA, 'utf8')).toBe('# A\n- moved fact\n');
      expect(Number((await fs.lstat(fileA, { bigint: true })).mode & 0o777n)).toBe(0o755);
      expect(await fs.readFile(fileZ, 'utf8')).toBe('# Source\n');
      expect((await singleCoord.getStatus()).recentRuns?.[0]?.undoneAt).toBeUndefined();
    } finally {
      await fs.chmod(subZ, 0o755);
    }

    const retriedUndo = await singleCoord.undoRun(runId);
    expect(retriedUndo.status).toBe('undone');
    expect(retriedUndo.restoredCount).toBe(2);
    expect(retriedUndo.skippedCount).toBe(0);
    expect(await fs.readFile(fileA, 'utf8')).toBe('# A\n');
    expect(await fs.readFile(fileZ, 'utf8')).toBe('# Source\n- moved fact\n');

    const memB = teammateProjectMemoryDir(botB.workspace);
    await fs.writeFile(path.join(memB, 'MEMORY.md'), 'b before\n');
    const { coordinator: multiCoord, tick: multiTick } = makeCoordinator(
      () => [botA, botB],
      async () => {
        multiTick(1000);
        await fs.writeFile(fileA, '# A\n- moved again\n');
        await fs.writeFile(fileZ, '# Source\n');
        await fs.writeFile(path.join(memB, 'MEMORY.md'), 'b after\n');
        return { ok: true, output: 'Updated both buddies.' };
      },
    );

    await multiCoord.run({ manual: true });
    const multiRunId = (await multiCoord.getStatus()).recentRuns?.[0]?.id!;

    await fs.chmod(subZ, 0o555);
    try {
      const partialUndo = await multiCoord.undoRun(multiRunId);
      expect(partialUndo.status).toBe('undone');
      expect(partialUndo.restoredCount).toBe(1);
      expect(partialUndo.skippedFiles.some((f) => f.botId === botA.botId && f.relativePath === '.cindy/memory/z/source.md')).toBe(true);
      expect(await fs.readFile(fileA, 'utf8')).toBe('# A\n- moved again\n');
      expect(await fs.readFile(fileZ, 'utf8')).toBe('# Source\n');
      expect(await fs.readFile(path.join(memB, 'MEMORY.md'), 'utf8')).toBe('b before\n');
    } finally {
      await fs.chmod(subZ, 0o755);
    }
  });

  it('tracks hidden files as unrecorded metadata only: blocks undo if changed and allows undo if unchanged', async () => {
    const bot = await makeBot('bot-hidden', 'Hidden');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, '.draft.md'), 'secret-draft-content\n');
    await fs.writeFile(path.join(memDir, '.env'), 'SECRET_KEY=do-not-store\n');
    await fs.writeFile(path.join(memDir, '.DS_Store'), 'finder-meta-1');
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'v1\n');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'v2\n');
        await fs.writeFile(path.join(memDir, '.DS_Store'), 'finder-meta-2');
        return { ok: true, output: 'Updated MEMORY.md only.' };
      },
    );

    await coordinator.run({ manual: true });
    const run1 = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run1.changedFileCount).toBe(1);
    expect(run1.undoableFileCount).toBe(1);
    const detail1 = await coordinator.getRunChangeDetail(run1.id!);
    expect(JSON.stringify(detail1)).not.toContain('SECRET_KEY');
    expect(JSON.stringify(detail1)).not.toContain('.DS_Store');
    expect((await coordinator.undoRun(run1.id!)).status).toBe('undone');
    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('v1\n');

    const { coordinator: renameCoord, tick: renameTick } = makeCoordinator(
      () => [bot],
      async () => {
        renameTick(1000);
        await fs.unlink(path.join(memDir, '.draft.md'));
        await fs.writeFile(path.join(memDir, 'draft.md'), 'secret-draft-content\n');
        return { ok: true, output: 'Renamed .draft.md to draft.md.' };
      },
    );

    await renameCoord.run({ manual: true });
    const run2 = (await renameCoord.getStatus()).recentRuns?.[0]!;
    expect(run2.changeStatus).toBe('recorded');
    expect(run2.changedFileCount).toBe(2);
    expect(run2.undoableFileCount).toBe(0);
    const detail2 = await renameCoord.getRunChangeDetail(run2.id!);
    expect(detail2?.bots[0]?.files.map((f) => [f.relativePath, f.status, f.undoable, Boolean(f.unrecorded)])).toEqual([
      ['.cindy/memory/.draft.md', 'deleted', false, true],
      ['.cindy/memory/draft.md', 'added', false, false],
    ]);
    const rawDetail2 = await fs.readFile(tidyChangeDetailPath(ownerRoot, run2.id!), 'utf8');
    expect(rawDetail2).not.toContain('SECRET_KEY');

    const undo2 = await renameCoord.undoRun(run2.id!);
    expect(undo2.status).toBe('not-undoable');
    expect(undo2.blockedReason).toBe('unrecorded');
    expect(await fs.readFile(path.join(memDir, 'draft.md'), 'utf8')).toBe('secret-draft-content\n');
  });

  it('treats in-flight running tasks or unavailable running-status checks before pre-snapshot as concurrent activity', async () => {
    const bot = await makeBot('bot-inflight', 'InFlight');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'before\n');

    const order: string[] = [];
    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        order.push('execute');
        tick(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'written by in-flight bash tool\n');
        return { ok: true, output: 'Updated.' };
      },
      {
        hasRunningActivity: async () => {
          order.push('hasRunningActivity');
          return true;
        },
        hasConcurrentActivity: async () => false,
      },
    );

    await coordinator.run({ manual: true });
    expect(order).toEqual(['hasRunningActivity', 'execute']);
    const run = (await coordinator.getStatus()).recentRuns?.[0]!;
    expect(run.changeStatus).toBe('recorded');
    expect(run.undoableFileCount).toBe(0);
    const detail = await coordinator.getRunChangeDetail(run.id!);
    expect(detail?.bots[0]?.concurrentActivity).toBe(true);
    const undo = await coordinator.undoRun(run.id!);
    expect(undo.status).toBe('not-undoable');
    expect(undo.blockedReason).toBe('concurrent-activity');
    expect(await fs.readFile(path.join(memDir, 'MEMORY.md'), 'utf8')).toBe('written by in-flight bash tool\n');

    const { coordinator: unavailableCoord, tick: unavailableTick } = makeCoordinator(
      () => [bot],
      async () => {
        unavailableTick(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'written while status unavailable\n');
        return { ok: true, output: 'Updated.' };
      },
      {
        hasRunningActivity: async () => {
          throw new Error('runtime unavailable');
        },
        hasConcurrentActivity: async () => false,
      },
    );

    await unavailableCoord.run({ manual: true });
    const runUnavailable = (await unavailableCoord.getStatus()).recentRuns?.[0]!;
    expect(runUnavailable.undoableFileCount).toBe(0);
    expect((await unavailableCoord.getRunChangeDetail(runUnavailable.id!))?.bots[0]?.concurrentActivity).toBe(true);
  });

  it('rolls back already-restored files when undo aborts mid-apply due to account switch', async () => {
    const bot = await makeBot('bot-abort-rb', 'AbortRB');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const fileA = path.join(memDir, 'a.md');
    const fileB = path.join(memDir, 'b.md');
    await fs.writeFile(fileA, 'a before\n');
    await fs.writeFile(fileB, 'b before\n');

    let failAfterA = false;
    let sawAChanged = false;
    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(fileA, 'a after\n');
        await fs.writeFile(fileB, 'b after\n');
        return { ok: true, output: 'Updated a and b.' };
      },
      {
        assertCurrent() {
          if (failAfterA && sawAChanged) {
            throw new Error('OWNER_CHANGED');
          }
          if (failAfterA) {
            try {
              if (readFileSync(fileA, 'utf8') === 'a before\n') sawAChanged = true;
            } catch {
            }
          }
        },
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    failAfterA = true;
    await expect(coordinator.undoRun(runId)).rejects.toThrow('OWNER_CHANGED');
    failAfterA = false;

    expect(await fs.readFile(fileA, 'utf8')).toBe('a after\n');
    expect(await fs.readFile(fileB, 'utf8')).toBe('b after\n');
    expect((await coordinator.getStatus()).recentRuns?.[0]?.undoneAt).toBeUndefined();
  });

  it('does not overwrite concurrent external edits during rollback and does not mark the run undone', async () => {
    if (process.platform === 'win32') return;
    const bot = await makeBot('bot-rb-ext', 'RollbackExt');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const subZ = path.join(memDir, 'z');
    await fs.mkdir(subZ, { recursive: true });
    const fileA = path.join(memDir, 'a.md');
    const fileZ = path.join(subZ, 'source.md');
    await fs.writeFile(fileA, 'a before\n');
    await fs.writeFile(fileZ, 'z before\n');

    let injectExternalEdit = false;
    let injected = false;
    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(fileA, 'a after\n');
        await fs.writeFile(fileZ, 'z after\n');
        return { ok: true, output: 'Updated a and z.' };
      },
      {
        assertCurrent() {
          if (injectExternalEdit && !injected) {
            try {
              if (readFileSync(fileA, 'utf8') === 'a before\n') {
                writeFileSync(fileA, 'concurrent external edit\n', 'utf8');
                injected = true;
              }
            } catch {
            }
          }
        },
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    await fs.chmod(subZ, 0o555);
    injectExternalEdit = true;
    try {
      const undo = await coordinator.undoRun(runId);
      expect(undo.status).toBe('none-restored');
      expect(undo.restoredCount).toBe(0);
      expect(undo.skippedFiles.some((f) => f.relativePath === '.cindy/memory/a.md' && f.reason === 'modified-after-tidy')).toBe(true);
      expect(undo.skippedFiles.some((f) => f.relativePath === '.cindy/memory/z/source.md' && f.reason === 'write-failed')).toBe(true);
      expect(await fs.readFile(fileA, 'utf8')).toBe('concurrent external edit\n');
      expect((await coordinator.getStatus()).recentRuns?.[0]?.undoneAt).toBeUndefined();
    } finally {
      injectExternalEdit = false;
      await fs.chmod(subZ, 0o755);
    }
  });

  it('rolls back an unlinked added file in a subdirectory when assertCurrent aborts during empty-dir cleanup', async () => {
    const bot = await makeBot('bot-unlink-abort', 'UnlinkAbort');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const sourceFile = path.join(memDir, 'source.md');
    const topicDir = path.join(memDir, 'topics');
    const topicFile = path.join(topicDir, 'x.md');
    await fs.writeFile(sourceFile, 'important moved content\n');

    let abortAfterUnlink = false;
    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(sourceFile);
        await fs.mkdir(topicDir, { recursive: true });
        await fs.writeFile(topicFile, 'important moved content\n');
        return { ok: true, output: 'Moved source.md into topics/x.md.' };
      },
      {
        assertCurrent() {
          if (abortAfterUnlink && !existsSync(topicFile)) {
            throw new Error('OWNER_CHANGED');
          }
        },
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id!;

    abortAfterUnlink = true;
    await expect(coordinator.undoRun(runId)).rejects.toThrow('OWNER_CHANGED');
    abortAfterUnlink = false;

    expect(await fs.readFile(topicFile, 'utf8')).toBe('important moved content\n');
    await expect(fs.stat(sourceFile)).rejects.toThrow();
    expect((await coordinator.getStatus()).recentRuns?.[0]?.undoneAt).toBeUndefined();

    const retried = await coordinator.undoRun(runId);
    expect(retried.status).toBe('undone');
    expect(retried.restoredCount).toBe(2);
    expect(retried.skippedCount).toBe(0);
    expect(await fs.readFile(sourceFile, 'utf8')).toBe('important moved content\n');
    await expect(fs.stat(topicFile)).rejects.toThrow();
  });

  it('marks a buddy concurrent when memory is saved manually during tidy without affecting clean runs or other buddies', async () => {
    const bot1 = await makeBot('bot-mem-1', 'Alpha');
    const bot2 = await makeBot('bot-mem-2', 'Beta');
    const memDir1 = teammateProjectMemoryDir(bot1.workspace);
    const memDir2 = teammateProjectMemoryDir(bot2.workspace);
    await fs.writeFile(path.join(memDir1, 'MEMORY.md'), '# Core\n- initial alpha\n', 'utf8');
    await fs.writeFile(path.join(memDir2, 'MEMORY.md'), '# Core\n- initial beta\n', 'utf8');

    const logger: Logger = {
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
      child: () => logger,
    };
    const manager = new MakerMemoryManager({
      basePath: path.join(ownerRoot, 'memory-db'),
      sqliteFactory: (file) => new Database(file),
      agents: {},
      logger,
      initialEnabled: true,
      resolveStorageDir: (scope) => (
        scope === bot1.workspace ? memDir1 : scope === bot2.workspace ? memDir2 : null
      ),
    });
    const memoryService = createBotMemoryService({
      readBot: async (id) => ({
        canonicalSessionId: null,
        scopeKey: id === bot1.botId ? bot1.workspace : bot2.workspace,
      }),
      getStore: (scopeKey) => manager.getStore(scopeKey, { skipDisabledCheck: true }),
      requestRefresh: async () => true,
    });

    try {
      const { coordinator: cleanCoord, tick: cleanTick } = makeCoordinator(
        () => [bot1],
        async () => {
          cleanTick(1000);
          await fs.writeFile(path.join(memDir1, 'MEMORY.md'), '# Core\n- tidy alpha\n', 'utf8');
          return { ok: true, output: 'Tidied Alpha.' };
        },
      );
      await cleanCoord.run({ manual: true });
      const cleanRun = (await cleanCoord.getStatus()).recentRuns?.[0];
      if (!cleanRun?.id) throw new Error('expected clean run id');
      expect(cleanRun.undoableFileCount).toBe(1);
      expect((await cleanCoord.undoRun(cleanRun.id)).status).toBe('undone');
      expect(await fs.readFile(path.join(memDir1, 'MEMORY.md'), 'utf8')).toBe('# Core\n- initial alpha\n');

      const beforeManual = await memoryService.read(bot1.botId, 'MEMORY.md');
      const { coordinator, tick } = makeCoordinator(
        () => [bot1, bot2],
        async () => {
          tick(1000);
          await memoryService.update({
            botId: bot1.botId,
            filename: 'MEMORY.md',
            title: beforeManual.title,
            body: '# Core\n- user saved during tidy\n',
            expectedUpdatedAt: beforeManual.updatedAt,
          });
          await fs.writeFile(path.join(memDir2, 'MEMORY.md'), '# Core\n- tidied beta\n', 'utf8');
          return { ok: true, output: 'Tidied Alpha and Beta.' };
        },
      );

      await coordinator.run({ manual: true });
      const run = (await coordinator.getStatus()).recentRuns?.[0];
      if (!run?.id) throw new Error('expected run id');
      expect(run.undoableFileCount).toBe(1);

      const detail = await coordinator.getRunChangeDetail(run.id);
      const bot1Detail = detail?.bots.find((b) => b.botId === bot1.botId);
      const bot2Detail = detail?.bots.find((b) => b.botId === bot2.botId);
      expect(bot1Detail?.concurrentActivity).toBe(true);
      expect(bot1Detail?.files.every((f) => !f.undoable)).toBe(true);
      expect(bot2Detail?.concurrentActivity).toBe(false);
      expect(bot2Detail?.files.every((f) => f.undoable)).toBe(true);

      const undo = await coordinator.undoRun(run.id);
      expect(undo.status).toBe('undone');
      expect(undo.restoredCount).toBe(1);
      expect(await fs.readFile(path.join(memDir1, 'MEMORY.md'), 'utf8')).toContain('user saved during tidy');
      expect(await fs.readFile(path.join(memDir2, 'MEMORY.md'), 'utf8')).toBe('# Core\n- initial beta\n');
    } finally {
      manager.dispose();
    }
  });

  it('marks a buddy concurrent and preserves user edits when a skill is saved manually during tidy', async () => {
    const bot = await makeBot('bot-skill-manual', 'Skiller');
    setBotProjectSkillsDir(ownerRoot, bot.botId, true);
    const skillFile = path.join(bot.workspace, '.agents', 'skills', 'user-skill', 'SKILL.md');

    try {
      const { coordinator, tick } = makeCoordinator(
        () => [bot],
        async () => {
          tick(1000);
          await saveBotSkill(ownerRoot, bot.botId, {
            slug: 'user-skill',
            name: 'User Skill',
            description: 'Saved manually during tidy',
            body: 'Keep this manual skill body.',
          });
          return { ok: true, output: 'Tidied Skiller.' };
        },
      );

      await coordinator.run({ manual: true });
      const run = (await coordinator.getStatus()).recentRuns?.[0];
      if (!run?.id) throw new Error('expected skill run id');
      expect(run.undoableFileCount).toBe(0);

      const detail = await coordinator.getRunChangeDetail(run.id);
      expect(detail?.bots[0]?.concurrentActivity).toBe(true);

      const undo = await coordinator.undoRun(run.id);
      expect(undo.status).toBe('not-undoable');
      expect(undo.blockedReason).toBe('concurrent-activity');
      expect(await fs.readFile(skillFile, 'utf8')).toContain('Keep this manual skill body.');
    } finally {
      setBotProjectSkillsDir(ownerRoot, bot.botId, false);
    }
  });

  it('marks snapshot incomplete when an unrecordable backslash filename exists without hiding other changes', async () => {
    if (process.platform === 'win32') return;
    const bot = await makeBot('bot-backslash', 'Backslash');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const rawFile = path.join(memDir, 'a\\b.md');
    const renamedFile = path.join(memDir, 'ab.md');
    const memoryFile = path.join(memDir, 'MEMORY.md');
    await fs.writeFile(rawFile, 'note with backslash name\n', 'utf8');
    await fs.writeFile(memoryFile, 'memory before\n', 'utf8');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(rawFile);
        await fs.writeFile(renamedFile, 'note with backslash name\n', 'utf8');
        await fs.writeFile(memoryFile, 'memory after\n', 'utf8');
        return { ok: true, output: 'Renamed backslash note and updated MEMORY.md.' };
      },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0];
    if (!run?.id) throw new Error('expected backslash run id');
    expect(run.changeStatus).toBe('recorded');
    expect(run.changedFileCount).toBe(2);
    expect(run.undoableFileCount).toBe(0);

    const detail = await coordinator.getRunChangeDetail(run.id);
    expect(detail?.bots[0]?.files.map((f) => [f.relativePath, f.status, f.undoable])).toEqual([
      ['.cindy/memory/ab.md', 'added', false],
      ['.cindy/memory/MEMORY.md', 'modified', false],
    ]);

    const undo = await coordinator.undoRun(run.id);
    expect(undo.status).toBe('not-undoable');
    expect(undo.blockedReason).toBe('unrecorded');
    expect(await fs.readFile(renamedFile, 'utf8')).toBe('note with backslash name\n');
    expect(await fs.readFile(memoryFile, 'utf8')).toBe('memory after\n');
  });

  it('tracks memory folders named venv and blocks undo when a skill dependency dir changes directly', async () => {
    const bot = await makeBot('bot-skipped-dirs', 'SkippedDirs');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const memVenvDir = path.join(memDir, 'venv');
    const skillNodeModules = path.join(bot.workspace, '.agents', 'skills', 'demo', 'node_modules');
    await fs.mkdir(memVenvDir, { recursive: true });
    await fs.mkdir(path.join(skillNodeModules, 'pkg'), { recursive: true });
    await fs.writeFile(path.join(memVenvDir, 'setup.md'), 'python venv notes\n', 'utf8');
    await fs.writeFile(path.join(skillNodeModules, 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(path.join(memVenvDir, 'setup.md'));
        await fs.writeFile(path.join(memDir, 'setup.md'), 'python venv notes\n', 'utf8');
        return { ok: true, output: 'Moved venv note.' };
      },
    );

    await coordinator.run({ manual: true });
    const run = (await coordinator.getStatus()).recentRuns?.[0];
    if (!run?.id) throw new Error('expected venv run id');
    expect(run.changedFileCount).toBe(2);
    expect(run.undoableFileCount).toBe(2);

    const undo = await coordinator.undoRun(run.id);
    expect(undo.status).toBe('undone');
    expect(await fs.readFile(path.join(memVenvDir, 'setup.md'), 'utf8')).toBe('python venv notes\n');
    expect(existsSync(path.join(memDir, 'setup.md'))).toBe(false);

    const leakedInNodeModules = path.join(skillNodeModules, 'moved.md');
    await fs.writeFile(leakedInNodeModules, 'moved out of node_modules\n', 'utf8');
    const movedTarget = path.join(bot.workspace, '.agents', 'skills', 'demo', 'moved.md');
    const { coordinator: depCoord, tick: depTick } = makeCoordinator(
      () => [bot],
      async () => {
        depTick(1000);
        await fs.unlink(leakedInNodeModules);
        await fs.writeFile(movedTarget, 'moved out of node_modules\n', 'utf8');
        return { ok: true, output: 'Moved file out of node_modules.' };
      },
    );
    await depCoord.run({ manual: true });
    const depRun = (await depCoord.getStatus()).recentRuns?.[0];
    if (!depRun?.id) throw new Error('expected dep run id');
    expect(depRun.undoableFileCount).toBe(0);
    expect((await depCoord.undoRun(depRun.id)).status).toBe('not-undoable');
    expect(await fs.readFile(movedTarget, 'utf8')).toBe('moved out of node_modules\n');
  });

  it('logs fixed snapshot failure stage and controlled code without paths or raw error messages', async () => {
    const bot = await makeBot('bot-snap-fail', 'SnapFail');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'sensitive-memory-secret-body\n', 'utf8');

    const warn = vi.fn();
    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]).endsWith('MEMORY.md')) {
        throw Object.assign(
          new Error(`EACCES: permission denied, open '${String(args[0])}' sensitive-memory-secret-body`),
          { code: 'EACCES' },
        );
      }
      return realOpen(...args);
    });

    try {
      const { coordinator, tick } = makeCoordinator(
        () => [bot],
        async () => {
          tick(1000);
          await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'updated\n', 'utf8');
          return { ok: true, output: 'Updated.' };
        },
        { log: { info: vi.fn(), warn } },
      );

      await coordinator.run({ manual: true });
      const run = (await coordinator.getStatus()).recentRuns?.[0];
      expect(run?.changeStatus).toBe('unavailable');

      const snapWarnCalls = warn.mock.calls.filter(([msg]) => msg === 'global memory tidy snapshot failed');
      expect(snapWarnCalls).toHaveLength(1);
      expect(snapWarnCalls[0]?.[1]).toEqual({ phase: 'pre', stage: 'entry-read', code: 'EACCES' });
      const serialized = JSON.stringify(warn.mock.calls);
      expect(serialized).not.toContain(bot.workspace);
      expect(serialized).not.toContain(ownerRoot);
      expect(serialized).not.toContain('sensitive-memory-secret-body');
      expect(serialized).not.toContain('permission denied');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('catches manual writes straddling tidy start or post-snapshot completion boundaries', async () => {
    const bot = await makeBot('bot-straddle', 'Straddle');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'v0\n', 'utf8');

    const finishBeforeStart = beginManualTeammateWrite({ botId: bot.botId, workspace: bot.workspace });
    const { coordinator: coordStart, tick: tickStart } = makeCoordinator(
      () => [bot],
      async () => {
        tickStart(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'v1\n', 'utf8');
        finishBeforeStart();
        return { ok: true, output: 'Updated v1.' };
      },
    );
    await coordStart.run({ manual: true });
    const runStart = (await coordStart.getStatus()).recentRuns?.[0];
    if (!runStart?.id) throw new Error('expected straddle-start run id');
    expect(runStart.undoableFileCount).toBe(0);
    expect((await coordStart.getRunChangeDetail(runStart.id))?.bots[0]?.concurrentActivity).toBe(true);

    const cleanups: Array<() => void> = [];
    const { coordinator: coordEnd, tick: tickEnd } = makeCoordinator(
      () => [bot],
      async () => {
        tickEnd(1000);
        cleanups.push(beginManualTeammateWrite({ botId: bot.botId, workspace: bot.workspace }));
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'v2\n', 'utf8');
        return { ok: true, output: 'Updated v2.' };
      },
    );
    try {
      await coordEnd.run({ manual: true });
      const runEnd = (await coordEnd.getStatus()).recentRuns?.[0];
      if (!runEnd?.id) throw new Error('expected straddle-end run id');
      expect(runEnd.undoableFileCount).toBe(0);
      expect((await coordEnd.getRunChangeDetail(runEnd.id))?.bots[0]?.concurrentActivity).toBe(true);
    } finally {
      for (const done of cleanups) done();
    }
  });

  it('tracks file browser saves during tidy per buddy workspace without false-triggering before or after', async () => {
    const botA = await makeBot('bot-fb-a', 'FileBrowserA');
    const botB = await makeBot('bot-fb-b', 'FileBrowserB');
    const outsideDir = path.join(root, 'unrelated-project');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'scratch.md'), 'outside v0\n', 'utf8');

    const memA = teammateProjectMemoryDir(botA.workspace);
    const memB = teammateProjectMemoryDir(botB.workspace);
    await fs.writeFile(path.join(memA, 'note.md'), 'a v0\n', 'utf8');
    await fs.writeFile(path.join(memB, 'note.md'), 'b v0\n', 'utf8');

    const fileOpPorts = {
      rgPath: () => '/nonexistent/rg',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };

    let wallNow = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallNow);
    try {
      const beforeSave = await runLocalFileOp(
        botA.workspace,
        { op: 'writeFile', workdir: botA.workspace, relPath: '.cindy/memory/note.md' },
        'a saved before tidy\n',
        fileOpPorts,
      );
      expect(beforeSave).toMatchObject({ ok: true });
      wallNow += 1000;

      const { coordinator: coordClean, tick: tickClean } = makeCoordinator(
        () => [botA, botB],
        async () => {
          tickClean(1000);
          wallNow += 500;
          await runLocalFileOp(
            outsideDir,
            { op: 'writeFile', workdir: outsideDir, relPath: 'scratch.md' },
            'outside edited during tidy\n',
            fileOpPorts,
          );
          await fs.writeFile(path.join(memA, 'note.md'), 'a tidied clean\n', 'utf8');
          await fs.writeFile(path.join(memB, 'note.md'), 'b tidied clean\n', 'utf8');
          wallNow += 500;
          return { ok: true, output: 'Clean tidy.' };
        },
      );
      await coordClean.run({ manual: true });
      wallNow += 1000;
      const afterSave = await runLocalFileOp(
        botA.workspace,
        { op: 'writeFile', workdir: botA.workspace, relPath: '.cindy/memory/note.md' },
        'a saved after tidy\n',
        fileOpPorts,
      );
      expect(afterSave).toMatchObject({ ok: true });

      const cleanRun = (await coordClean.getStatus()).recentRuns?.[0];
      if (!cleanRun?.id) throw new Error('expected clean run id');
      const cleanDetail = await coordClean.getRunChangeDetail(cleanRun.id);
      expect(cleanDetail?.bots.find((b) => b.botId === botA.botId)?.concurrentActivity).toBe(false);
      expect(cleanDetail?.bots.find((b) => b.botId === botB.botId)?.concurrentActivity).toBe(false);
      expect(cleanRun.undoableFileCount).toBe(2);

      wallNow += 1000;
      const { coordinator: coordDuring, tick: tickDuring } = makeCoordinator(
        () => [botA, botB],
        async () => {
          tickDuring(1000);
          wallNow += 500;
          const res = await runLocalFileOp(
            botA.workspace,
            { op: 'writeFile', workdir: botA.workspace, relPath: '.cindy/memory/note.md' },
            'a saved via file browser during tidy\n',
            fileOpPorts,
          );
          expect(res).toMatchObject({ ok: true });
          await fs.writeFile(path.join(memB, 'note.md'), 'b tidied second\n', 'utf8');
          wallNow += 500;
          return { ok: true, output: 'Concurrent tidy.' };
        },
      );
      await coordDuring.run({ manual: true });
      const duringRun = (await coordDuring.getStatus()).recentRuns?.[0];
      if (!duringRun?.id) throw new Error('expected concurrent run id');
      const duringDetail = await coordDuring.getRunChangeDetail(duringRun.id);
      expect(duringDetail?.bots.find((b) => b.botId === botA.botId)?.concurrentActivity).toBe(true);
      expect(duringDetail?.bots.find((b) => b.botId === botA.botId)?.files.every((f) => !f.undoable)).toBe(true);
      expect(duringDetail?.bots.find((b) => b.botId === botB.botId)?.concurrentActivity).toBe(false);
      expect(duringDetail?.bots.find((b) => b.botId === botB.botId)?.files.every((f) => f.undoable)).toBe(true);
      expect(duringRun.undoableFileCount).toBe(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('preserves recreated source files when rolling back an earlier reverted file also fails', async () => {
    const bot = await makeBot('bot-rb-keep', 'RollbackKeep');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const sourceFile = path.join(memDir, 'source.md');
    const targetFile = path.join(memDir, 'a.md');
    const thirdFile = path.join(memDir, 'z.md');
    await fs.writeFile(sourceFile, 'only copy of moved fact\n', 'utf8');
    await fs.writeFile(targetFile, 'a original\n', 'utf8');
    await fs.writeFile(thirdFile, 'z original\n', 'utf8');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(sourceFile);
        await fs.writeFile(targetFile, 'a original\nonly copy of moved fact\n', 'utf8');
        await fs.writeFile(thirdFile, 'z tidied\n', 'utf8');
        return { ok: true, output: 'Merged source into a and updated z.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id;
    if (!runId) throw new Error('expected run id');

    const realRename = fs.rename.bind(fs);
    let targetReverted = false;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dest = String(newPath);
      if (dest === thirdFile) {
        throw Object.assign(new Error('simulated apply failure on z.md'), { code: 'EIO' });
      }
      if (dest === targetFile) {
        if (!targetReverted) {
          targetReverted = true;
          return realRename(oldPath, newPath);
        }
        throw Object.assign(new Error('simulated rollback failure on a.md'), { code: 'EIO' });
      }
      return realRename(oldPath, newPath);
    });

    try {
      const undo = await coordinator.undoRun(runId);
      expect(undo.status).toBe('none-restored');
      expect(undo.restoredCount).toBe(0);
      expect(existsSync(sourceFile)).toBe(true);
      expect(await fs.readFile(sourceFile, 'utf8')).toBe('only copy of moved fact\n');
      expect(await fs.readFile(targetFile, 'utf8')).toBe('a original\n');
      expect(undo.skippedFiles.some((f) => f.relativePath === '.cindy/memory/a.md' && f.reason === 'write-failed')).toBe(true);
      expect(undo.skippedFiles.some((f) => f.relativePath === '.cindy/memory/source.md' && f.reason === 'rollback-preserved')).toBe(true);
      expect((await coordinator.getStatus()).recentRuns?.[0]?.undoneAt).toBeUndefined();
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('still cleans up recreated source files when rollback of earlier steps succeeds and allows retry', async () => {
    const bot = await makeBot('bot-rb-clean', 'RollbackClean');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const sourceFile = path.join(memDir, 'source.md');
    const targetFile = path.join(memDir, 'a.md');
    const thirdFile = path.join(memDir, 'z.md');
    await fs.writeFile(sourceFile, 'moved fact\n', 'utf8');
    await fs.writeFile(targetFile, 'a original\n', 'utf8');
    await fs.writeFile(thirdFile, 'z original\n', 'utf8');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(sourceFile);
        await fs.writeFile(targetFile, 'a original\nmoved fact\n', 'utf8');
        await fs.writeFile(thirdFile, 'z tidied\n', 'utf8');
        return { ok: true, output: 'Merged source into a and updated z.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id;
    if (!runId) throw new Error('expected run id');

    const realRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath) === thirdFile) {
        throw Object.assign(new Error('simulated apply failure on z.md'), { code: 'EIO' });
      }
      return realRename(oldPath, newPath);
    });

    try {
      const failedUndo = await coordinator.undoRun(runId);
      expect(failedUndo.status).toBe('none-restored');
      expect(existsSync(sourceFile)).toBe(false);
      expect(await fs.readFile(targetFile, 'utf8')).toBe('a original\nmoved fact\n');
    } finally {
      renameSpy.mockRestore();
    }

    const retried = await coordinator.undoRun(runId);
    expect(retried.status).toBe('undone');
    expect(retried.restoredCount).toBe(3);
    expect(await fs.readFile(sourceFile, 'utf8')).toBe('moved fact\n');
    expect(await fs.readFile(targetFile, 'utf8')).toBe('a original\n');
    expect(await fs.readFile(thirdFile, 'utf8')).toBe('z original\n');
  });

  it('logs a controlled diagnostic warning without leaking content when reading a corrupt detail file fails', async () => {
    const bot = await makeBot('bot-corrupt-detail', 'CorruptDetail');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'before\n', 'utf8');

    const warn = vi.fn();
    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(path.join(memDir, 'MEMORY.md'), 'after\n', 'utf8');
        return { ok: true, output: 'Updated.' };
      },
      { log: { info: vi.fn(), warn } },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id;
    if (!runId) throw new Error('expected run id');

    await fs.writeFile(tidyChangeDetailPath(ownerRoot, runId), '{ "broken": "sensitive-detail-canary-body"', 'utf8');

    expect(await coordinator.getRunChangeDetail(runId)).toBeNull();
    const undo = await coordinator.undoRun(runId);
    expect(undo.status).toBe('not-found');

    const detailWarnCalls = warn.mock.calls.filter(([msg]) => msg === 'global memory tidy change detail read failed');
    expect(detailWarnCalls).toEqual([
      ['global memory tidy change detail read failed', { op: 'detail', stage: 'parse', code: 'INVALID_JSON' }],
      ['global memory tidy change detail read failed', { op: 'undo', stage: 'parse', code: 'INVALID_JSON' }],
    ]);
    const serialized = JSON.stringify(warn.mock.calls);
    expect(serialized).not.toContain(ownerRoot);
    expect(serialized).not.toContain(bot.workspace);
    expect(serialized).not.toContain('sensitive-detail-canary-body');
  });

  it('preserves reverted files when rolling back a removed added file fails', async () => {
    const bot = await makeBot('bot-rb-reverted-keep', 'RollbackRevertedKeep');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const sourceFile = path.join(memDir, 'a.md');
    const addedB = path.join(memDir, 'b.md');
    const addedC = path.join(memDir, 'c.md');
    await fs.writeFile(sourceFile, 'kept\nmoved to b\n', 'utf8');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(sourceFile, 'kept\n', 'utf8');
        await fs.writeFile(addedB, 'moved to b\n', 'utf8');
        await fs.writeFile(addedC, 'extra\n', 'utf8');
        return { ok: true, output: 'Split a into b and added c.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id;
    if (!runId) throw new Error('expected run id');

    const realUnlink = fs.unlink.bind(fs);
    const realOpen = fs.open.bind(fs);
    let bUnlinked = false;
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (String(target) === addedB) {
        bUnlinked = true;
      }
      if (String(target) === addedC) {
        throw Object.assign(new Error('simulated apply unlink failure on c.md'), { code: 'EIO' });
      }
      return realUnlink(target);
    });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (bUnlinked && String(args[0]) === addedB) {
        throw Object.assign(new Error('simulated rollback recreate failure on b.md'), { code: 'EIO' });
      }
      return realOpen(...args);
    });

    try {
      const undo = await coordinator.undoRun(runId);
      expect(undo.status).toBe('none-restored');
      expect(undo.restoredCount).toBe(0);
      expect(await fs.readFile(sourceFile, 'utf8')).toBe('kept\nmoved to b\n');
      expect(undo.skippedFiles.some((f) => f.relativePath === '.cindy/memory/b.md' && f.reason === 'write-failed')).toBe(true);
      expect(undo.skippedFiles.some((f) => f.relativePath === '.cindy/memory/a.md' && f.reason === 'rollback-preserved')).toBe(true);
    } finally {
      unlinkSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('preserves recreated source files when rollback also fails during account-switch abort', async () => {
    const bot = await makeBot('bot-rb-abort-keep', 'RollbackAbortKeep');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const sourceFile = path.join(memDir, 'source.md');
    const targetFile = path.join(memDir, 'a.md');
    const thirdFile = path.join(memDir, 'z.md');
    await fs.writeFile(sourceFile, 'abort only copy\n', 'utf8');
    await fs.writeFile(targetFile, 'a original\n', 'utf8');
    await fs.writeFile(thirdFile, 'z original\n', 'utf8');

    let abortOnThird = false;
    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.unlink(sourceFile);
        await fs.writeFile(targetFile, 'a original\nabort only copy\n', 'utf8');
        await fs.writeFile(thirdFile, 'z tidied\n', 'utf8');
        return { ok: true, output: 'Merged source into a.' };
      },
      {
        assertCurrent() {
          if (abortOnThird && existsSync(sourceFile) && readFileSync(targetFile, 'utf8') === 'a original\n') {
            throw new Error('OWNER_CHANGED');
          }
        },
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id;
    if (!runId) throw new Error('expected run id');

    const realRename = fs.rename.bind(fs);
    let targetReverted = false;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath) === targetFile) {
        if (!targetReverted) {
          targetReverted = true;
          return realRename(oldPath, newPath);
        }
        throw Object.assign(new Error('simulated rollback failure on abort'), { code: 'EIO' });
      }
      return realRename(oldPath, newPath);
    });

    abortOnThird = true;
    try {
      await expect(coordinator.undoRun(runId)).rejects.toThrow('OWNER_CHANGED');
      expect(existsSync(sourceFile)).toBe(true);
      expect(await fs.readFile(sourceFile, 'utf8')).toBe('abort only copy\n');
    } finally {
      abortOnThird = false;
      renameSpy.mockRestore();
    }
  });

  it('tracks file browser create, rename/move, delete, and cross-process host-client writes', async () => {
    const botA = await makeBot('bot-fb-ops-a', 'FileBrowserOpsA');
    const botB = await makeBot('bot-fb-ops-b', 'FileBrowserOpsB');
    const memA = teammateProjectMemoryDir(botA.workspace);
    const sharedProfile = path.join(root, 'shared-profile');
    await fs.mkdir(sharedProfile, { recursive: true });
    const fileOpPorts = {
      rgPath: () => '/nonexistent/rg',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };

    const t0 = Date.now();
    await runLocalFileOp(botA.workspace, { op: 'createFile', workdir: botA.workspace, relPath: '.cindy/memory/created.md' }, undefined, fileOpPorts);
    const t1 = Date.now();
    expect(hasManualTeammateWriteOverlap(botA.botId, botA.workspace, t0, t1)).toBe(true);
    expect(hasManualTeammateWriteOverlap(botB.botId, botB.workspace, t0, t1)).toBe(false);

    clearManualTeammateWriteActivityForTests();
    const t2 = Date.now();
    await runLocalFileOp(
      botA.workspace,
      { op: 'renameEntry', workdir: botA.workspace, fromRel: '.cindy/memory/created.md', toRel: '.cindy/memory/moved.md' },
      undefined,
      fileOpPorts,
    );
    const t3 = Date.now();
    expect(hasManualTeammateWriteOverlap(botA.botId, botA.workspace, t2, t3)).toBe(true);
    expect(hasManualTeammateWriteOverlap(botB.botId, botB.workspace, t2, t3)).toBe(false);

    clearManualTeammateWriteActivityForTests();
    const t4 = Date.now();
    await runLocalFileOp(botA.workspace, { op: 'deleteEntry', workdir: botA.workspace, relPath: '.cindy/memory/moved.md' }, undefined, fileOpPorts);
    const t5 = Date.now();
    expect(hasManualTeammateWriteOverlap(botA.botId, botA.workspace, t4, t5)).toBe(true);
    expect(hasManualTeammateWriteOverlap(botB.botId, botB.workspace, t4, t5)).toBe(false);

    clearManualTeammateWriteActivityForTests();
    const finishCross = beginManualTeammateWrite({
      path: path.join(memA, 'cross.md'),
      crossProcessDir: sharedProfile,
    }, 5000);
    clearManualTeammateWriteActivityForTests();
    expect(hasManualTeammateWriteOverlap(botA.botId, botA.workspace, 4500, 5500, { crossProcessDir: sharedProfile })).toBe(true);
    expect(hasManualTeammateWriteOverlap(botB.botId, botB.workspace, 4500, 5500, { crossProcessDir: sharedProfile })).toBe(false);
    finishCross();
    clearManualTeammateWriteActivityForTests();
    expect(hasManualTeammateWriteOverlap(botA.botId, botA.workspace, 4000, 4900, { crossProcessDir: sharedProfile })).toBe(false);
    const journalRaw = await fs.readFile(path.join(sharedProfile, 'global-memory-tidy-write-activity.jsonl'), 'utf8');
    expect(journalRaw).not.toContain(botA.workspace);
    expect(journalRaw).not.toContain('cross.md');
  });

  it('preserves restored z.md content when rolling back a.md fails after z.md was already rolled back', async () => {
    const bot = await makeBot('bot-rb-two-reverted', 'TwoReverted');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const fileA = path.join(memDir, 'a.md');
    const fileZ = path.join(memDir, 'z.md');
    const fileZZ = path.join(memDir, 'zz.md');
    await fs.writeFile(fileA, 'a base\n', 'utf8');
    await fs.writeFile(fileZ, 'only moved content\n', 'utf8');
    await fs.writeFile(fileZZ, 'zz base\n', 'utf8');

    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(fileA, 'a base\nonly moved content\n', 'utf8');
        await fs.writeFile(fileZ, '', 'utf8');
        await fs.writeFile(fileZZ, 'zz tidied\n', 'utf8');
        return { ok: true, output: 'Moved z into a and updated zz.' };
      },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id;
    if (!runId) throw new Error('expected run id');

    const realRename = fs.rename.bind(fs);
    let aReverted = false;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dest = String(newPath);
      if (dest === fileZZ) {
        throw Object.assign(new Error('simulated apply failure on zz.md'), { code: 'EIO' });
      }
      if (dest === fileA) {
        if (!aReverted) {
          aReverted = true;
          return realRename(oldPath, newPath);
        }
        throw Object.assign(new Error('simulated rollback failure on a.md'), { code: 'EIO' });
      }
      return realRename(oldPath, newPath);
    });

    try {
      const undo = await coordinator.undoRun(runId);
      expect(undo.status).toBe('none-restored');
      expect(undo.restoredCount).toBe(0);
      expect(await fs.readFile(fileZ, 'utf8')).toBe('only moved content\n');
      expect(await fs.readFile(fileA, 'utf8')).toBe('a base\n');
      expect(undo.skippedFiles.some((f) => f.relativePath === '.cindy/memory/a.md' && f.reason === 'write-failed')).toBe(true);
      expect(undo.skippedFiles.some((f) => f.relativePath === '.cindy/memory/z.md' && f.reason === 'rollback-preserved')).toBe(true);
      const entries = await fs.readdir(memDir);
      expect(entries.filter((name) => name.includes('tidy-backup'))).toEqual([]);
      const detail = await coordinator.getRunChangeDetail(runId);
      expect(detail?.bots[0]?.files.find((f) => f.relativePath === '.cindy/memory/z.md')?.beforeContent).toBe('only moved content\n');
      expect(detail?.undo).toBeUndefined();
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('logs fixed stage and controlled error codes for apply and rollback write failures without leaking paths or names', async () => {
    const bot = await makeBot('bot-undo-diag', 'SecretBuddyName');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const fileA = path.join(memDir, 'a.md');
    const fileZ = path.join(memDir, 'z.md');
    await fs.writeFile(fileA, 'sensitive-a-before\n', 'utf8');
    await fs.writeFile(fileZ, 'sensitive-z-before\n', 'utf8');

    const warn = vi.fn();
    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(fileA, 'sensitive-a-after\n', 'utf8');
        await fs.writeFile(fileZ, 'sensitive-z-after\n', 'utf8');
        return { ok: true, output: 'Updated a and z.' };
      },
      { log: { info: vi.fn(), warn } },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id;
    if (!runId) throw new Error('expected run id');

    const realRename = fs.rename.bind(fs);
    let aReverted = false;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const dest = String(newPath);
      if (dest === fileZ) {
        throw Object.assign(new Error(`ENOSPC: no space left on '${fileZ}' SecretBuddyName sensitive-z-before`), { code: 'ENOSPC' });
      }
      if (dest === fileA) {
        if (!aReverted) {
          aReverted = true;
          return realRename(oldPath, newPath);
        }
        throw Object.assign(new Error(`EACCES: denied '${fileA}' SecretBuddyName sensitive-a-after`), { code: 'EACCES' });
      }
      return realRename(oldPath, newPath);
    });

    try {
      const undo = await coordinator.undoRun(runId);
      expect(undo.status).toBe('none-restored');
      const writeWarnCalls = warn.mock.calls.filter(([msg]) => msg === 'global memory tidy undo write failed');
      expect(writeWarnCalls).toEqual([
        ['global memory tidy undo write failed', { stage: 'apply-revert', code: 'ENOSPC' }],
        ['global memory tidy undo write failed', { stage: 'rollback-revert', code: 'EACCES' }],
      ]);
      const serialized = JSON.stringify(warn.mock.calls);
      expect(serialized).not.toContain(ownerRoot);
      expect(serialized).not.toContain(bot.workspace);
      expect(serialized).not.toContain('SecretBuddyName');
      expect(serialized).not.toContain('sensitive-a');
      expect(serialized).not.toContain('sensitive-z');
      expect(serialized).not.toContain('no space left');
      expect(serialized).not.toContain('denied');
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('fails closed on cross-process write journal truncation, oversize, and read errors while ignoring missing journal', async () => {
    const bot = await makeBot('bot-cp-failclosed', 'CrossProcessFailClosed');
    const memDir = teammateProjectMemoryDir(bot.workspace);

    const missingDir = path.join(root, 'cp-missing');
    await fs.mkdir(missingDir, { recursive: true });
    expect(hasManualTeammateWriteOverlap(bot.botId, bot.workspace, 1000, 2000, { crossProcessDir: missingDir })).toBe(false);

    const trimmedDir = path.join(root, 'cp-trimmed');
    await fs.mkdir(trimmedDir, { recursive: true });
    let wallNow = 1500;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallNow);
    try {
      const finishBuddy = beginManualTeammateWrite({ path: path.join(memDir, 'note.md'), crossProcessDir: trimmedDir }, wallNow);
      wallNow = 1505;
      finishBuddy();
      for (let i = 0; i < 160; i += 1) {
        wallNow = 3000 + i * 2;
        const finishOther = beginManualTeammateWrite(
          { path: path.join(root, 'other-dir', `sub-${i}`, `file-${i}.md`), crossProcessDir: trimmedDir },
          wallNow,
        );
        wallNow += 1;
        finishOther();
      }
    } finally {
      dateNowSpy.mockRestore();
    }
    clearManualTeammateWriteActivityForTests();
    expect(hasManualTeammateWriteOverlap(bot.botId, bot.workspace, 1000, 2000, { crossProcessDir: trimmedDir })).toBe(true);

    const coveredDir = path.join(root, 'cp-covered');
    await fs.mkdir(coveredDir, { recursive: true });
    const coveredLines: string[] = [];
    for (let i = 0; i < 205; i += 1) {
      coveredLines.push(JSON.stringify({ t: 'e', id: `c${i}`, start: 500 + i, end: 500 + i, e: ['0000000000000000'], a: ['0000000000000000'] }));
    }
    await fs.writeFile(path.join(coveredDir, 'global-memory-tidy-write-activity.jsonl'), `${coveredLines.join('\n')}\n`, 'utf8');
    expect(hasManualTeammateWriteOverlap(bot.botId, bot.workspace, 1000, 2000, { crossProcessDir: coveredDir })).toBe(false);

    const oversizeDir = path.join(root, 'cp-oversize');
    await fs.mkdir(oversizeDir, { recursive: true });
    await fs.writeFile(
      path.join(oversizeDir, 'global-memory-tidy-write-activity.jsonl'),
      'x'.repeat(300 * 1024),
      'utf8',
    );
    expect(hasManualTeammateWriteOverlap(bot.botId, bot.workspace, 1000, 2000, { crossProcessDir: oversizeDir })).toBe(true);

    const badJournalDir = path.join(root, 'cp-bad');
    await fs.mkdir(path.join(badJournalDir, 'global-memory-tidy-write-activity.jsonl'), { recursive: true });
    expect(hasManualTeammateWriteOverlap(bot.botId, bot.workspace, 1000, 2000, { crossProcessDir: badJournalDir })).toBe(true);
  });

  it('reports write-failed and logs controlled preflight-read diagnostics when preflight file open fails', async () => {
    const bot = await makeBot('bot-preflight-diag', 'PreflightSecretBuddy');
    const memDir = teammateProjectMemoryDir(bot.workspace);
    const fileA = path.join(memDir, 'a.md');
    await fs.writeFile(fileA, 'sensitive-preflight-before\n', 'utf8');

    const warn = vi.fn();
    const { coordinator, tick } = makeCoordinator(
      () => [bot],
      async () => {
        tick(1000);
        await fs.writeFile(fileA, 'sensitive-preflight-after\n', 'utf8');
        return { ok: true, output: 'Updated a.' };
      },
      { log: { info: vi.fn(), warn } },
    );

    await coordinator.run({ manual: true });
    const runId = (await coordinator.getStatus()).recentRuns?.[0]?.id;
    if (!runId) throw new Error('expected run id');

    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]) === fileA) {
        throw Object.assign(
          new Error(`EACCES: cannot open '${fileA}' PreflightSecretBuddy sensitive-preflight-after`),
          { code: 'EACCES' },
        );
      }
      return realOpen(...args);
    });

    try {
      const undo = await coordinator.undoRun(runId);
      expect(undo.status).toBe('none-restored');
      expect(undo.skippedFiles).toEqual([
        {
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: '.cindy/memory/a.md',
          reason: 'write-failed',
        },
      ]);
      const writeWarnCalls = warn.mock.calls.filter(([msg]) => msg === 'global memory tidy undo write failed');
      expect(writeWarnCalls).toEqual([
        ['global memory tidy undo write failed', { stage: 'preflight-read', code: 'EACCES' }],
      ]);
      const serialized = JSON.stringify(warn.mock.calls);
      expect(serialized).not.toContain(ownerRoot);
      expect(serialized).not.toContain(bot.workspace);
      expect(serialized).not.toContain('PreflightSecretBuddy');
      expect(serialized).not.toContain('sensitive-preflight');
      expect(serialized).not.toContain('cannot open');
    } finally {
      openSpy.mockRestore();
    }
  });
});
