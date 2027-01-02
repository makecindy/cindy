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
import { getGlobalMemoryTidyCoordinator, runLegacyTeammateMemoryReviewCleanup, stopGlobalMemoryTidy } from '../globalMemoryTidyRuntime.js';
import { hasRunningTeammateTask } from '../memoryTidyQueriesCore.js';
import { configureTaskArchiveRuntime } from '../../task-management/service.js';

const runtime = vi.hoisted(() => ({
  db: null as unknown,
  sqlite: null as Database.Database | null,
  loader: null as unknown,
  ownerScope: 'owner-scope',
  ownerRoot: '',
  maker: null as unknown,
  inspected: null as unknown,
  savedFallback: null as unknown,
  availability: vi.fn<(providerId: string, model: string) => Promise<boolean | null>>(async () => null),
  quotaAvailability: vi.fn<(providerId: string, model: string) => Promise<boolean | null>>(async () => null),
}));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: runtime.db,
    query: async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
      if (!runtime.sqlite) return [];
      return runtime.sqlite.prepare(sql).all(...params) as T[];
    },
    queryOne: async <T>(sql: string, params: unknown[] = []): Promise<T | undefined> => {
      if (!runtime.sqlite) return undefined;
      return runtime.sqlite.prepare(sql).get(...params) as T | undefined;
    },
  }),
}));
vi.mock('../../scheduler-host/index.desktop.js', () => ({
  getProjectAutomationLoader: () => runtime.loader,
  getSchedulerIfInitialized: () => null,
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => runtime.ownerScope,
  getActiveDataOwnerPushStamp: () => ({}),
  ownerScopedUserDataPath: () => runtime.ownerRoot,
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestUtilityText: vi.fn() }));
vi.mock('../../companion-cloud/homes.js', () => ({ companionHomes: { snapshot: () => ({ demotedBotIds: [] }) } }));
vi.mock('../../git-snapshot/gitSnapshotService.js', () => ({ createSnapshotDetailed: vi.fn() }));
vi.mock('../../localDb/ipc/bots.js', () => ({ readBotSettingsProfile: vi.fn(() => ({ memoryEnabled: true })) }));
vi.mock('../../localDb/ipc/recentWorkdirsCore.js', () => ({
  removeRecentWorkdir: async () => ({ deleted: false }), normalizeRecentWorkdirPath: (dir: string) => dir,
}));
vi.mock('../../localDb/ipc/sessionHidden.js', () => ({ setSessionHidden: vi.fn(async () => {}) }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: () => runtime.maker }));
vi.mock('../../maker-host/newMakerDefaultsCache.js', () => ({ getSelectedNewMakerRoute: () => runtime.savedFallback }));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  readSubscriptionPoolModelAvailability: (providerId: string, model: string) => runtime.availability(providerId, model),
  readSubscriptionPoolModelQuotaAvailability: (providerId: string, model: string) => runtime.quotaAvailability(providerId, model),
}));
vi.mock('../appDefaultModelControl.js', () => ({ inspectAppDefaultModel: async () => runtime.inspected }));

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

it('wires desktop tidy runtime through readSubscriptionPoolModelQuotaAvailability to skip an exhausted pool and fall back across candidates', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tidy18658-desktop-'));
  const sqlite = new Database(':memory:');
  for (const table of [schema.sessions, schema.botProfiles, schema.botSessionLinks, schema.messages]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  const db = drizzle(sqlite, { schema });
  const botWorkspace = path.join(root, 'bots', 'bot-1', 'workspace');
  await fs.mkdir(path.join(botWorkspace, '.cindy', 'memory'), { recursive: true });
  db.insert(schema.botProfiles).values({
    id: 'bot-1',
    displayName: 'Mimi',
    status: 'active',
  } as typeof schema.botProfiles.$inferInsert).run();

  const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
  const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
  const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
  const pi = { harness: 'pi' as const, providerId: 'deepseek', model: 'deepseek-chat', effort: '', fastMode: false };

  const attempted: Array<{ agentKind?: string; providerId?: string; model?: string }> = [];
  runtime.db = db;
  runtime.ownerScope = 'desktop-owner-18658';
  runtime.ownerRoot = root;
  runtime.savedFallback = null;
  runtime.inspected = { current: acp, available: [{ route: acp }, { route: claude }, { route: codex }, { route: pi }] };
  runtime.availability.mockReset();
  runtime.quotaAvailability.mockReset();
  runtime.quotaAvailability.mockImplementation(async (providerId: string) => {
    if (providerId === 'anthropic') return false;
    if (providerId === 'openai') return true;
    return null;
  });
  runtime.maker = {
    async createSession(opts: { id: string; agentKind?: string; providerId?: string; model?: string }) {
      attempted.push({ agentKind: opts.agentKind, providerId: opts.providerId, model: opts.model });
      if (opts.providerId === 'openai') {
        throw new Error(`[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${Date.now() + 3_600_000}`);
      }
      let listener: ((event: unknown) => void) | null = null;
      return {
        id: opts.id,
        onEvent(cb: (event: unknown) => void) { listener = cb; return () => { listener = null; }; },
        async send() {
          listener?.({ type: 'text', data: { text: 'Updated Mimi memory.', isFinal: true } });
          listener?.({ type: 'done', data: {} });
          return { accepted: true };
        },
      };
    },
    async closeSession() {},
  };

  try {
    const result = await getGlobalMemoryTidyCoordinator().run({ manual: true });
    expect(result).toEqual({ outcome: 'updated', summary: 'Updated Mimi memory.', touchedBots: ['Mimi'] });
    expect(attempted).toEqual([
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
      { agentKind: 'pi', providerId: 'deepseek', model: 'deepseek-chat' },
    ]);
    expect(runtime.availability).not.toHaveBeenCalled();
    expect(runtime.quotaAvailability).toHaveBeenCalledWith('anthropic', 'claude-sonnet-4-6');
    expect(runtime.quotaAvailability).toHaveBeenCalledWith('openai', 'gpt-5.4');
  } finally {
    stopGlobalMemoryTidy();
    sqlite.close();
    runtime.db = null;
    runtime.maker = null;
    runtime.inspected = null;
    runtime.ownerRoot = '';
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps the selected Claude route ahead of Pi when quota availability is unknown', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tidy19014-unknown-'));
  const sqlite = new Database(':memory:');
  for (const table of [schema.sessions, schema.botProfiles, schema.botSessionLinks, schema.messages]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  const db = drizzle(sqlite, { schema });
  const botWorkspace = path.join(root, 'bots', 'bot-1', 'workspace');
  await fs.mkdir(path.join(botWorkspace, '.cindy', 'memory'), { recursive: true });
  db.insert(schema.botProfiles).values({
    id: 'bot-1',
    displayName: 'Mimi',
    status: 'active',
  } as typeof schema.botProfiles.$inferInsert).run();

  const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
  const pi = { harness: 'pi' as const, providerId: 'deepseek', model: 'deepseek-chat', effort: '', fastMode: false };

  const attempted: Array<{ agentKind?: string; providerId?: string; model?: string }> = [];
  runtime.db = db;
  runtime.ownerScope = 'desktop-owner-19014';
  runtime.ownerRoot = root;
  runtime.savedFallback = null;
  runtime.inspected = { current: claude, available: [{ route: claude }, { route: pi }] };
  runtime.availability.mockReset();
  runtime.availability.mockImplementation(async (providerId: string) => (providerId === 'anthropic' ? false : null));
  runtime.quotaAvailability.mockReset();
  runtime.quotaAvailability.mockResolvedValue(null);
  runtime.maker = {
    async createSession(opts: { id: string; agentKind?: string; providerId?: string; model?: string }) {
      attempted.push({ agentKind: opts.agentKind, providerId: opts.providerId, model: opts.model });
      let listener: ((event: unknown) => void) | null = null;
      return {
        id: opts.id,
        onEvent(cb: (event: unknown) => void) { listener = cb; return () => { listener = null; }; },
        async send() {
          listener?.({ type: 'text', data: { text: 'Updated Mimi memory.', isFinal: true } });
          listener?.({ type: 'done', data: {} });
          return { accepted: true };
        },
      };
    },
    async closeSession() {},
  };

  try {
    const result = await getGlobalMemoryTidyCoordinator().run({ manual: true });
    expect(result).toEqual({ outcome: 'updated', summary: 'Updated Mimi memory.', touchedBots: ['Mimi'] });
    expect(attempted).toEqual([
      { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(runtime.availability).not.toHaveBeenCalled();
    expect(runtime.quotaAvailability).toHaveBeenCalledWith('anthropic', 'claude-sonnet-4-6');
  } finally {
    stopGlobalMemoryTidy();
    sqlite.close();
    runtime.db = null;
    runtime.sqlite = null;
    runtime.maker = null;
    runtime.inspected = null;
    runtime.ownerRoot = '';
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('detects running teammate tasks across linked sessions and workspace sessions while excluding tidy sessions', async () => {
  const sqlite = new Database(':memory:');
  for (const table of [schema.sessions, schema.botSessionLinks]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  runtime.sqlite = sqlite;
  const workspace = path.join(os.tmpdir(), 'tidy-bot-workspace');
  const otherDir = path.join(os.tmpdir(), 'other-dir');
  const now = Date.now();
  try {
    sqlite.prepare(
      'INSERT INTO sessions (id, title, agent_kind, working_dir, project_dir, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('sess-linked', 'Linked', 'claude-code', otherDir, otherDir, 'active', now, now);
    sqlite.prepare(
      'INSERT INTO bot_session_links (bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?)',
    ).run('bot-1', 'sess-linked', 'canonical', now);
    sqlite.prepare(
      'INSERT INTO sessions (id, title, agent_kind, working_dir, project_dir, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('sess-workdir', 'Workdir', 'claude-code', path.join(workspace, 'nested'), otherDir, 'active', now, now);
    sqlite.prepare(
      'INSERT INTO sessions (id, title, agent_kind, working_dir, project_dir, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('global-memory-tidy-123', 'Tidy', 'claude-code', workspace, workspace, 'active', now, now);

    expect(await hasRunningTeammateTask('bot-1', workspace, null)).toBe(true);
    expect(await hasRunningTeammateTask('bot-1', workspace, () => false)).toBe(false);
    expect(await hasRunningTeammateTask('bot-1', workspace, (id) => id === 'global-memory-tidy-123')).toBe(false);
    expect(await hasRunningTeammateTask('bot-1', workspace, (id) => id === 'sess-linked')).toBe(true);
    expect(await hasRunningTeammateTask('bot-1', workspace, (id) => id === 'sess-workdir')).toBe(true);
    expect(await hasRunningTeammateTask('bot-1', workspace, (id) => id === 'sess-linked', 'sess-linked')).toBe(false);
  } finally {
    runtime.sqlite = null;
    sqlite.close();
  }
});

it('treats unavailable desktop task-archive busy state (null) as active activity during tidy', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tidy-busy-null-'));
  const sqlite = new Database(':memory:');
  for (const table of [schema.sessions, schema.botProfiles, schema.botSessionLinks, schema.messages]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  const db = drizzle(sqlite, { schema });
  const botWorkspace = path.join(root, 'bots', 'bot-1', 'workspace');
  const notePath = path.join(botWorkspace, '.cindy', 'memory', 'note.md');
  await fs.mkdir(path.dirname(notePath), { recursive: true });
  await fs.writeFile(notePath, 'before\n', 'utf8');
  db.insert(schema.botProfiles).values({
    id: 'bot-1',
    displayName: 'Mimi',
    status: 'active',
  } as typeof schema.botProfiles.$inferInsert).run();
  const now = Date.now();
  const otherDir = path.join(root, 'other');
  sqlite.prepare(
    'INSERT INTO sessions (id, title, agent_kind, working_dir, project_dir, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('sess-linked', 'Linked', 'claude-code', otherDir, otherDir, 'active', now, now);
  sqlite.prepare(
    'INSERT INTO bot_session_links (bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?)',
  ).run('bot-1', 'sess-linked', 'canonical', now);

  const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
  let nextText = 'after-null\n';
  runtime.db = db;
  runtime.sqlite = sqlite;
  runtime.ownerScope = 'desktop-owner-busy-null';
  runtime.ownerRoot = root;
  runtime.savedFallback = null;
  runtime.inspected = { current: claude, available: [{ route: claude }] };
  runtime.availability.mockReset();
  runtime.quotaAvailability.mockReset();
  runtime.quotaAvailability.mockResolvedValue(null);
  runtime.maker = {
    getSession: () => ({
      isTurnRunning: () => false,
      listBackgroundTasks: () => [],
      getTurnControlSnapshot: () => ({
        active: false,
        turnGeneration: null,
        activeToolCount: 0,
        pendingInteractionCount: 0,
        gracefulStopState: 'none' as const,
      }),
    }),
    async createSession(opts: { id: string }) {
      let listener: ((event: unknown) => void) | null = null;
      return {
        id: opts.id,
        onEvent(cb: (event: unknown) => void) { listener = cb; return () => { listener = null; }; },
        async send() {
          await fs.writeFile(notePath, nextText, 'utf8');
          listener?.({ type: 'text', data: { text: 'Updated Mimi memory.', isFinal: true } });
          listener?.({ type: 'done', data: {} });
          return { accepted: true };
        },
      };
    },
    async closeSession() {},
  };

  try {
    configureTaskArchiveRuntime(null);
    const coordinator = getGlobalMemoryTidyCoordinator();
    await coordinator.run({ manual: true });
    const statusWhenNull = await coordinator.getStatus();
    const runWhenNull = statusWhenNull.recentRuns?.[0];
    if (!runWhenNull?.id) throw new Error('expected tidy run id when busy runtime is null');
    const detailWhenNull = await coordinator.getRunChangeDetail(runWhenNull.id);
    expect(detailWhenNull?.bots[0]?.concurrentActivity).toBe(true);
    expect(runWhenNull.undoableFileCount).toBe(0);

    nextText = 'after-idle\n';
    configureTaskArchiveRuntime({
      pending: async () => false,
      waiting: () => false,
      busy: () => false,
    });
    await coordinator.run({ manual: true });
    const statusWhenIdle = await coordinator.getStatus();
    const runWhenIdle = statusWhenIdle.recentRuns?.[0];
    if (!runWhenIdle?.id) throw new Error('expected tidy run id when busy runtime is idle');
    const detailWhenIdle = await coordinator.getRunChangeDetail(runWhenIdle.id);
    expect(detailWhenIdle?.bots[0]?.concurrentActivity).toBe(false);
    expect(runWhenIdle.undoableFileCount).toBe(1);
  } finally {
    configureTaskArchiveRuntime(null);
    stopGlobalMemoryTidy();
    sqlite.close();
    runtime.db = null;
    runtime.sqlite = null;
    runtime.maker = null;
    runtime.inspected = null;
    runtime.ownerRoot = '';
    await fs.rm(root, { recursive: true, force: true });
  }
});
