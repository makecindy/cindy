import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isUntouchedBundledMemoryReview,
  LEGACY_REVIEW_RETIREMENT_RECEIPT,
  retireLegacyTeammateMemoryReviews,
  type LegacyReviewScheduleRow,
} from '../botMemoryTidyMigration.js';
import {
  ensureMemoryReviewHook,
  MEMORY_REVIEW_CHECK_FILENAME,
  MEMORY_REVIEW_HOOK_COMMAND,
  MEMORY_REVIEW_STATE_FILENAME,
  isBundledMemoryReviewCheckScript,
} from '../botProjectMemoryReview.js';
import { botProjectMemoryReview } from '../botProjectMode.js';
import type { ProjectScheduleConfig } from '../../scheduler-host/project-automation-loader.js';

describe('botMemoryTidyMigration', () => {
  let root = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-tidy-migration-'));
  });

  afterEach(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it('recognizes the prior default script while preserving customized checks on refresh', async () => {
    const workspace = path.join(root, 'bots', 'bot-old', 'workspace');
    await fs.mkdir(workspace, { recursive: true });
    const input = { botId: 'bot-old', workingDir: workspace, databasePath: path.join(root, 'db.sqlite') };
    await ensureMemoryReviewHook(input);
    const file = path.join(workspace, '..', MEMORY_REVIEW_CHECK_FILENAME);
    const current = await fs.readFile(file, 'utf8');
    const previous = current
      .replace('  // Unary + excludes the low-selectivity rewind index without changing null filtering.\n', '')
      .replace('+m.rewind_at', 'm.rewind_at')
      .replace(/\n/g, '\r\n');
    expect(isBundledMemoryReviewCheckScript(previous)).toBe(true);
    const config = botProjectMemoryReview({ botId: input.botId, displayName: 'Old', timezone: 'UTC', title: '{{name}} · Review memory' });
    expect(isUntouchedBundledMemoryReview(config, previous, { localTimezone: 'UTC' })).toBe(true);
    await fs.writeFile(file, previous);
    expect((await ensureMemoryReviewHook(input)).bundledCheck).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe(current);

    const custom = previous + '\r\n// owner customization';
    await fs.writeFile(file, custom);
    expect(await ensureMemoryReviewHook({ ...input, previousCommand: 'node owner-check.cjs' })).toEqual({
      command: 'node owner-check.cjs', timeoutMs: 10_000, bundledCheck: false,
    });
    expect(await fs.readFile(file, 'utf8')).toBe(custom);
    expect(isUntouchedBundledMemoryReview(config, custom, { localTimezone: 'UTC' })).toBe(false);
  });

  it('distinguishes untouched bundled reviews from owner-customized reviews', async () => {
    const workspace = path.join(root, 'bots', 'bot-a', 'workspace');
    await fs.mkdir(workspace, { recursive: true });
    await ensureMemoryReviewHook({ botId: 'bot-a', workingDir: workspace, databasePath: path.join(root, 'db.sqlite') });
    const bundledScript = await fs.readFile(path.join(workspace, '..', MEMORY_REVIEW_CHECK_FILENAME), 'utf8');
    const bundledConfig = {
      ...botProjectMemoryReview({ botId: 'bot-a', displayName: 'Mimi', timezone: 'UTC', title: '{{name}} · Review memory' }),
      preRunHook: { command: MEMORY_REVIEW_HOOK_COMMAND, timeoutMs: 10_000 },
    };

    expect(isUntouchedBundledMemoryReview(bundledConfig, bundledScript, { localTimezone: 'UTC' })).toBe(true);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, name: 'Mimi · 整理记忆' }, bundledScript, { localTimezone: 'UTC' })).toBe(true);

    expect(isUntouchedBundledMemoryReview(bundledConfig, `${bundledScript}\n// custom`, { localTimezone: 'UTC' })).toBe(false);

    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, cronExpr: '0 9 * * *' }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, prompt: 'Custom review instructions' }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, model: 'claude-opus-4-6' }, bundledScript, { localTimezone: 'UTC' })).toBe(false);

    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, name: 'Mimi · Nightly' }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, timezone: 'America/New_York' }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, manual: true }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, recurring: false }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, expireAt: Date.now() + 86_400_000 }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, intervalMs: 3_600_000 }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, useWorktree: true }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, persistentSession: false }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, silentWhenIdle: false }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, notify: { desktop: true } }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, notify: { feishu: true } }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, notify: { wecomGroup: true } }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
    expect(isUntouchedBundledMemoryReview(
      { ...bundledConfig, preRunHook: { command: MEMORY_REVIEW_HOOK_COMMAND, timeoutMs: 30_000 } },
      bundledScript,
      { localTimezone: 'UTC' },
    )).toBe(false);
    expect(isUntouchedBundledMemoryReview(
      { ...bundledConfig, unknownFutureField: true } as typeof bundledConfig,
      bundledScript,
      { localTimezone: 'UTC' },
    )).toBe(false);

    expect(isUntouchedBundledMemoryReview(
      { ...bundledConfig, preRunHook: { command: 'node custom.js' } },
      null,
      { localTimezone: 'UTC' },
    )).toBe(false);

    expect(isUntouchedBundledMemoryReview({ ...bundledConfig, id: 'daily-standup' }, bundledScript, { localTimezone: 'UTC' })).toBe(false);
  });

  it('retires untouched bundled reviews, archives only safe auto sessions, cleans empty recentWorkdirs, preserves custom reviews, and is idempotent', async () => {
    const wsA = path.join(root, 'bots', 'bot-a', 'workspace');
    await fs.mkdir(wsA, { recursive: true });
    await ensureMemoryReviewHook({ botId: 'bot-a', workingDir: wsA, databasePath: path.join(root, 'db.sqlite') });
    await fs.writeFile(path.join(wsA, '..', MEMORY_REVIEW_STATE_FILENAME), '{"lastFileCheckedAt":1}\n');

    const wsB = path.join(root, 'bots', 'bot-b', 'workspace');
    await fs.mkdir(wsB, { recursive: true });
    await fs.writeFile(path.join(wsB, '..', MEMORY_REVIEW_CHECK_FILENAME), '/* custom check kept by owner */');

    const wsC = path.join(root, 'bots', 'bot-c', 'workspace');
    await fs.mkdir(wsC, { recursive: true });
    await ensureMemoryReviewHook({ botId: 'bot-c', workingDir: wsC, databasePath: path.join(root, 'db.sqlite') });

    const bundledA: ProjectScheduleConfig = {
      ...botProjectMemoryReview({ botId: 'bot-a', displayName: 'A', timezone: 'UTC', title: '{{name}} · Review memory' }),
      preRunHook: { command: MEMORY_REVIEW_HOOK_COMMAND, timeoutMs: 10_000 },
    };
    const customizedC: ProjectScheduleConfig = {
      ...botProjectMemoryReview({ botId: 'bot-c', displayName: 'C', timezone: 'UTC', title: '{{name}} · Review memory' }),
      name: 'C · Nightly Notes',
      notify: { desktop: true },
      preRunHook: { command: MEMORY_REVIEW_HOOK_COMMAND, timeoutMs: 10_000 },
    };
    const projectConfigs = new Map<string, ProjectScheduleConfig[]>([
      [wsA, [bundledA]],
      [wsB, [{ id: 'teammate-memory-review', name: 'B · Custom', prompt: 'Custom', cronExpr: '0 4 * * *', preRunHook: { command: MEMORY_REVIEW_HOOK_COMMAND } }]],
      [wsC, [customizedC]],
    ]);
    const dbRows: LegacyReviewScheduleRow[] = [
      { id: 'sched-a', workingDir: wsA, targetSessionId: 'sess-auto-1', projectConfigId: 'teammate-memory-review' },
      { id: 'sched-b', workingDir: wsB, targetSessionId: 'sess-custom', projectConfigId: 'teammate-memory-review' },
      { id: 'sched-c', workingDir: wsC, targetSessionId: 'sess-custom-c', projectConfigId: 'teammate-memory-review' },
    ];

    const removedProjectSchedules: Array<[string, string]> = [];
    const deletedSchedules: string[] = [];
    const archivedSessions: string[] = [];
    const removedRecentWorkdirs: string[] = [];
    const notifiedWorkdirs: string[] = [];

    const deps = {
      ownerRoot: root,
      assertCurrent: () => {},
      localTimezone: 'UTC',
      listLocalTeammateWorkspaces: async () => [wsA, wsB, wsC],
      loadProjectSchedules: async (dir: string) => projectConfigs.get(dir) ?? null,
      removeProjectSchedule: async (dir: string, id: string) => { removedProjectSchedules.push([dir, id]); },
      listLegacyReviewSchedules: async () => dbRows,
      listRunSessionIds: async (scheduleId: string) => (scheduleId === 'sched-a' ? ['sess-auto-1', 'sess-protected'] : ['sess-custom']),
      deleteSchedule: async (id: string) => { deletedSchedules.push(id); },
      isSafeAutoReviewSession: async (sessionId: string) => sessionId === 'sess-auto-1',
      archiveSession: async (sessionId: string) => { archivedSessions.push(sessionId); return true; },
      hasActiveProjectTasks: async (dir: string) => dir === wsB || dir === wsC,
      removeRecentWorkdir: async (dir: string) => { removedRecentWorkdirs.push(dir); return true; },
      notifyRecentWorkdirsChanged: (dir: string) => { notifiedWorkdirs.push(dir); },
    };

    const first = await retireLegacyTeammateMemoryReviews(deps);
    expect(first).toEqual({
      skipped: false,
      schedulesRemoved: 1,
      sessionsArchived: 1,
      checkFilesRemoved: 1,
      recentWorkdirsRemoved: 1,
      preservedCustom: 2,
    });

    expect(removedProjectSchedules).toEqual([[wsA, 'teammate-memory-review']]);
    expect(deletedSchedules).toEqual(['sched-a']);
    expect(archivedSessions).toEqual(['sess-auto-1']);
    expect(removedRecentWorkdirs).toEqual([wsA]);
    expect(notifiedWorkdirs).toEqual([wsA]);

    await expect(fs.stat(path.join(wsA, '..', MEMORY_REVIEW_CHECK_FILENAME))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(wsA, '..', MEMORY_REVIEW_STATE_FILENAME))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(wsB, '..', MEMORY_REVIEW_CHECK_FILENAME), 'utf8')).toBe('/* custom check kept by owner */');
    await expect(fs.stat(path.join(wsC, '..', MEMORY_REVIEW_CHECK_FILENAME))).resolves.toBeTruthy();

    const receipt = JSON.parse(await fs.readFile(path.join(root, LEGACY_REVIEW_RETIREMENT_RECEIPT), 'utf8'));
    expect(receipt.version).toBe(1);
    const listSpy = vi.fn(deps.listLocalTeammateWorkspaces);
    const second = await retireLegacyTeammateMemoryReviews({ ...deps, listLocalTeammateWorkspaces: listSpy });
    expect(second.skipped).toBe(true);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('defers the permanent receipt when a required cleanup step fails so the next startup retries', async () => {
    const ws = path.join(root, 'bots', 'bot-retry', 'workspace');
    await fs.mkdir(ws, { recursive: true });
    const bundled: ProjectScheduleConfig = {
      ...botProjectMemoryReview({ botId: 'bot-retry', displayName: 'Retry', timezone: 'UTC', title: '{{name}} · Review memory' }),
      preRunHook: { command: MEMORY_REVIEW_HOOK_COMMAND, timeoutMs: 10_000 },
    };
    await retireLegacyTeammateMemoryReviews({
      ownerRoot: root,
      assertCurrent: () => {},
      localTimezone: 'UTC',
      listLocalTeammateWorkspaces: async () => [ws],
      loadProjectSchedules: async () => [bundled],
      removeProjectSchedule: async () => {},
      listLegacyReviewSchedules: async () => [
        { id: 'sched-retry', workingDir: ws, targetSessionId: null, projectConfigId: 'teammate-memory-review' },
      ],
      listRunSessionIds: async () => [],
      deleteSchedule: async () => { throw new Error('DB locked'); },
      isSafeAutoReviewSession: async () => false,
      archiveSession: async () => false,
      hasActiveProjectTasks: async () => true,
      removeRecentWorkdir: async () => false,
    });
    await expect(fs.stat(path.join(root, LEGACY_REVIEW_RETIREMENT_RECEIPT))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
