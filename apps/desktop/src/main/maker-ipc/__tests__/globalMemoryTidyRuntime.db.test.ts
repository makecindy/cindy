import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { Scheduler } from '@cindy/maker-scheduler';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths.js';
import * as schema from '../../localDb/schema.js';
import { DrizzleScheduleStorage } from '../../scheduler-host/storage.js';
import { ProjectAutomationLoader, type ProjectScheduleConfig } from '../../scheduler-host/project-automation-loader.js';
import { botProjectMemoryReview } from '../botProjectMode.js';
import { MEMORY_REVIEW_CHECK_FILENAME, MEMORY_REVIEW_HOOK_COMMAND } from '../botProjectMemoryReview.js';
import { runLegacyTeammateMemoryReviewCleanup } from '../globalMemoryTidyRuntime.js';

const runtime = vi.hoisted(() => ({ db: null as unknown, loader: null as unknown }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: runtime.db }) }));
vi.mock('../../scheduler-host/index.desktop.js', () => ({
  getProjectAutomationLoader: () => runtime.loader,
  getSchedulerIfInitialized: () => null,
}));
vi.mock('../../appSessionState.js', () => ({ getActiveDataOwnerPushStamp: () => ({}) }));
vi.mock('../../companion-cloud/homes.js', () => ({ companionHomes: { snapshot: () => ({ demotedBotIds: [] }) } }));
vi.mock('../../git-snapshot/gitSnapshotService.js', () => ({ createSnapshotDetailed: vi.fn() }));
vi.mock('../../localDb/ipc/bots.js', () => ({}));
vi.mock('../../localDb/ipc/recentWorkdirsCore.js', () => ({
  removeRecentWorkdir: async () => ({ deleted: false }), normalizeRecentWorkdirPath: (dir: string) => dir,
}));
vi.mock('../../localDb/ipc/sessionHidden.js', () => ({}));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));
vi.mock('../../maker-host/index.js', () => ({}));
vi.mock('../../maker-host/newMakerDefaultsCache.js', () => ({}));
vi.mock('../appDefaultModelControl.js', () => ({}));

it('preserves custom orphans and explicitly saved worktree reviews with old reconciliation hashes through startup', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tidy13656-'));
  const sqlite = new Database(':memory:');
  for (const table of [schema.schedules, schema.scheduleRuns, schema.sessions,
    schema.botProfiles, schema.botSessionLinks, schema.messages, schema.projectAutomationConsents]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  const db = drizzle(sqlite, { schema });
  runtime.db = db;
  const storage = new DrizzleScheduleStorage(() => db, vi.fn());
  const fire = vi.fn();
  const scheduler = new Scheduler({ storage, runner: { fire } });
  const logger = { warn: vi.fn() };
  const newLoader = () => new ProjectAutomationLoader({ scheduler, storage,
    getDb: () => db, logger, getTeammateProjectState: async () => 'active' });
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const makeConfig = (botId: string): ProjectScheduleConfig => ({
    ...botProjectMemoryReview({ botId, displayName: botId, timezone, title: '{{name}} · Review memory' }),
    preRunHook: { command: MEMORY_REVIEW_HOOK_COMMAND, timeoutMs: 10_000 },
  });
  const rows = new Map<string, typeof schema.schedules.$inferSelect>();
  try {
    const changes: Record<string, Partial<ProjectScheduleConfig>> = {
      prompt: { prompt: 'Keep my custom research notes' },
      manual: { manual: true },
      title: { name: 'My custom review' },
      timing: { cronExpr: '0 9 * * *' },
      notification: { notify: { feishu: true } },
      'desktop-opt-out': { notify: { desktop: false } },
      'engine-codex': { agentKind: 'codex' },
      'engine-pi': { agentKind: 'pi' },
      session: { persistentSession: false },
      hook: { preRunHook: { command: 'node custom-review.cjs' } },
      model: { model: 'test-model', modelAgentKind: 'codex' },
      reported: { manual: true, prompt: 'Keep my custom review instructions' },
      'default-orphan': {},
      'default-present': {},
      'custom-present': { prompt: 'Current custom review' },
      'custom-script': {},
      ordinary: {},
    };
    for (const [key, patch] of Object.entries(changes)) {
      const workingDir = key === 'ordinary' ? path.join(root, 'ordinary-project')
        : path.join(root, 'owners', 'old-owner', 'bots', key, 'workspace');
      const loader = newLoader();
      await loader.upsertSchedule(workingDir, { ...makeConfig(key), ...patch });
      const saved = (await storage.list()).find((s) => s.workingDir === workingDir)!;
      await scheduler.pause(saved.id);
      await scheduler.update(saved.id, { targetSessionId: `history-${key}` });
      db.insert(schema.sessions).values({ id: `history-${key}`, status: 'active' } as typeof schema.sessions.$inferInsert).run();
      db.insert(schema.messages).values({ id: `message-${key}`, sessionId: `history-${key}`,
        role: 'user', content: 'Saved history', agentMeta: key === 'reported' || key === 'default-present'
          ? JSON.stringify({ origin: { kind: 'scheduler' } }) : null } as typeof schema.messages.$inferInsert).run();
      db.insert(schema.scheduleRuns).values({ id: `run-${key}`, scheduleId: saved.id,
        sessionId: `history-${key}`, status: 'success' } as typeof schema.scheduleRuns.$inferInsert).run();
      if (!key.endsWith('present')) await fs.rm(path.join(workingDir, '.cindy'), { recursive: true, force: true });
      if (key === 'custom-script') await fs.writeFile(path.join(workingDir, '..', MEMORY_REVIEW_CHECK_FILENAME), '// custom script');
      rows.set(key, db.select().from(schema.schedules).where(eq(schema.schedules.id, saved.id)).get()!);
    }
    expect(rows.get('default-orphan')?.agentKind).toBe('claude-code');
    expect(rows.get('default-orphan')?.notifyDesktop).toBe(true);
    expect(rows.get('desktop-opt-out')?.notifyDesktop).toBe(false);
    expect(rows.get('engine-codex')?.agentKind).toBe('codex');
    expect(rows.get('engine-pi')?.agentKind).toBe('pi');
    const explicitIds: string[] = [];
    for (const container of ['.cindy-worktrees', '.xdt-worktrees']) {
      const dir = path.join(root, 'owners', 'old-owner', 'bots', 'default-present', 'workspace', container, 'review');
      const loader = newLoader();
      await loader.upsertSchedule(dir, { ...makeConfig('default-present'), followTeammateModel: true });
      const saved = (await storage.list()).find(s => s.workingDir === dir)!;
      const file = await fs.readFile(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS), 'utf8');
      db.insert(schema.projectAutomationConsents).values({
        workingDir: dir, consentedAt: saved.updatedAt + 1, configHash: loader.computeHash(file),
      }).run();
      if (container === '.cindy-worktrees') await fs.rm(dir, { recursive: true });
      explicitIds.push(saved.id);
    }
    const historyBefore = db.select().from(schema.messages).all();
    runtime.loader = newLoader();
    const summary = await runLegacyTeammateMemoryReviewCleanup(root, () => {});
    expect(logger.warn).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ skipped: false, schedulesRemoved: 2, preservedCustom: 14, sessionsArchived: 1 });
    for (const [key, before] of rows) {
      const after = db.select().from(schema.schedules).where(eq(schema.schedules.id, before.id)).get();
      if (key.startsWith('default-')) expect(after).toBeUndefined();
      else expect(after).toEqual(before);
      expect(db.select({ status: schema.sessions.status }).from(schema.sessions)
        .where(eq(schema.sessions.id, `history-${key}`)).get())
        .toEqual({ status: key === 'default-present' ? 'archived' : 'active' });
      if (!key.startsWith('default-')) expect(db.select({ status: schema.scheduleRuns.status }).from(schema.scheduleRuns)
        .where(eq(schema.scheduleRuns.id, `run-${key}`)).get()).toEqual({ status: 'success' });
    }
    expect(db.select().from(schema.messages).all()).toEqual(historyBefore);
    expect(fire).not.toHaveBeenCalled();
    runtime.loader = newLoader();
    expect(await runLegacyTeammateMemoryReviewCleanup(root, () => {})).toMatchObject({ skipped: true });
    expect(await storage.list()).toHaveLength(rows.size - 2 + explicitIds.length);
    for (const id of explicitIds) expect(await storage.get(id)).toMatchObject({ status: 'active' });
  } finally {
    sqlite.close();
    runtime.db = null;
    runtime.loader = null;
    await fs.rm(root, { recursive: true, force: true });
  }
});
