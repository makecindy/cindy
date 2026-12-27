import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { resolveSystemTimezone, Scheduler, type CreateScheduleInput, type Schedule, type ScheduleStorage } from '@cindy/maker-scheduler';

import {
  __testing,
  ProjectAutomationLoader,
  schedulesDiffer,
  type ProjectScheduleConfig,
} from '../project-automation-loader';
import { scheduleCreateToRow, schedulePatchToRow, scheduleToCamel } from '../../localDb/mapper';
import { schedules, sessions } from '../../localDb/schema';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths';

const workingDir = 'C:\\project';

describe('project automation persistent task binding', () => {
  it.each(['reconcile', 'upsert', 'stale'] as const)('clears the old binding through %s', async (entry) => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-binding-'));
    type Row = Parameters<typeof scheduleToCamel>[0];
    const rows = new Map<string, Row>();
    const storage = {
      list: async () => [...rows.values()].map(scheduleToCamel),
      get: async (id: string) => rows.has(id) ? scheduleToCamel(rows.get(id)!) : null,
      insert: async (schedule: Schedule) => {
        rows.set(schedule.id, scheduleCreateToRow(schedule) as Row);
        return scheduleToCamel(rows.get(schedule.id)!);
      },
      update: async (id: string, patch: Partial<Schedule>) => {
        if (!rows.has(id)) return null;
        rows.set(id, { ...rows.get(id)!, ...schedulePatchToRow(patch) });
        return scheduleToCamel(rows.get(id)!);
      },
    };
    const scheduler = new Scheduler({ storage: storage as ScheduleStorage, runner: { fire: vi.fn() } });
    const newLoader = () => new ProjectAutomationLoader({
      scheduler,
      storage: storage as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
      getDb: () => ({
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
      }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
      logger: { warn: vi.fn() },
      getTeammateProjectState: async () => 'active',
    });
    try {
      const loader = newLoader();
      const persistent = projectConfig({ agentKind: 'codex', model: 'gpt-5.5', persistentSession: true });
      await loader.upsertSchedule(dir, persistent);
      const [created] = await storage.list();
      await scheduler.update(created.id, { targetSessionId: 'old-codex-task' });
      await storage.update(created.id, { lastFiredAt: 123 });
      await loader.upsertSchedule(dir, { ...persistent, prompt: 'Updated checks' });
      expect((await storage.get(created.id))?.targetSessionId).toBe('old-codex-task');
      const heartbeat = await scheduler.create({ name: 'Heartbeat', prompt: 'Check', kind: 'cron',
        cronExpr: created.cronExpr, timezone: created.timezone, recurring: true,
        agentKind: 'codex', useWorktree: false, notify: { desktop: false, feishu: false },
        persistentSession: false, targetSessionId: 'explicit-task' });
      await scheduler.update(heartbeat.id, { name: 'Explicit heartbeat' });

      const fresh = projectConfig({ agentKind: 'claude-code', model: 'claude-opus-5-5',
        providerId: 'anthropic', persistentSession: false });
      if (entry === 'upsert') await loader.upsertSchedule(dir, fresh);
      else {
        if (entry === 'stale') {
          await scheduler.update(created.id, __testing.scheduleConfigToUpdateInput(fresh, dir));
          await scheduler.update(created.id, { targetSessionId: 'old-codex-task' });
        }
        await fs.writeFile(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS),
          JSON.stringify({ version: 1, schedules: [fresh] }));
        expect(await loader.reconcile(dir)).toMatchObject({ updated: 1 });
      }
      expect(rows.get(created.id)?.targetSessionId).toBeNull();
      expect(await storage.get(created.id)).toMatchObject({ agentKind: 'claude-code',
        model: 'claude-opus-5-5', providerId: 'anthropic', persistentSession: false,
        lastFiredAt: 123, targetSessionId: undefined });
      expect(await newLoader().reconcile(dir)).toMatchObject({ updated: 0, deleted: 0 });
      expect((await storage.get(created.id))?.targetSessionId).toBeUndefined();
      expect((await storage.get(heartbeat.id))?.targetSessionId).toBe('explicit-task');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

async function linkDirectory(target: string, link: string): Promise<boolean> {
  try {
    await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && ['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code)) return false;
    throw error;
  }
}

describe('project automation working dir aliases', () => {
  it('keeps an aliased spelling on the same project instead of asking again', async ({ skip }) => {
    const real = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-alias-'));
    const alias = `${real}-alias`;
    try {
      const file = path.join(real, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const content = JSON.stringify({ version: 1, schedules: [projectConfig()] });
      await fs.writeFile(file, content);
      if (!await linkDirectory(real, alias)) return skip();

      type Row = Parameters<typeof scheduleToCamel>[0];
      const rows = new Map<string, Row>();
      const storage = {
        list: async () => [...rows.values()].map(scheduleToCamel),
        get: async (id: string) => rows.has(id) ? scheduleToCamel(rows.get(id)!) : null,
        insert: async (schedule: Schedule) => {
          rows.set(schedule.id, scheduleCreateToRow(schedule) as Row);
          return scheduleToCamel(rows.get(schedule.id)!);
        },
        update: async (id: string, patch: Partial<Schedule>) => {
          if (!rows.has(id)) return null;
          rows.set(id, { ...rows.get(id)!, ...schedulePatchToRow(patch) });
          return scheduleToCamel(rows.get(id)!);
        },
      };
      const scheduler = new Scheduler({ storage: storage as ScheduleStorage, runner: { fire: vi.fn() } });
      const loader = new ProjectAutomationLoader({
        scheduler,
        storage: storage as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: () => ({
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
          insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
        }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
        logger: { warn: vi.fn() },
        getTeammateProjectState: async () => null,
      });
      const configHash = loader.computeHash(content);

      await loader.reconcile(real, configHash);
      expect(rows.size).toBe(1);

      const discovery = await loader.reconcile(alias);
      expect(discovery.pendingImport).toBeUndefined();
      expect(discovery).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
      await loader.reconcile(alias, configHash);
      expect(rows.size).toBe(1);
      expect((await storage.list())[0].workingDir).toBe(real);
    } finally {
      await fs.rm(alias, { recursive: true, force: true });
      await fs.rm(real, { recursive: true, force: true });
    }
  });
});

async function withConcurrentProject(
  run: (h: {
    dir: string;
    loader: ProjectAutomationLoader;
    stored: Map<string, Schedule>;
    scheduler: Scheduler;
    sessionDirs: string[];
    warn: ReturnType<typeof vi.fn>;
    sessionProjectDirs: Array<string | null>;
    sessionRemoteHostIds: Array<string | null>;
    validate: ReturnType<typeof vi.fn<(schedule: Schedule, previous?: Schedule) => Promise<void>>>;
    setDeleted: () => void;
    files: Map<string, string>;
    fileKey: (file: string) => string;
  }) => Promise<void>,
  { realFiles = false, validateSchedule, validateProjectWorkspace, validateTargetSession }: {
    realFiles?: boolean;
    validateTargetSession?: ConstructorParameters<typeof Scheduler>[0]['validateTargetSession'];
    validateSchedule?: ConstructorParameters<typeof ProjectAutomationLoader>[0]['validateSchedule'];
    validateProjectWorkspace?: ConstructorParameters<typeof ProjectAutomationLoader>[0]['validateProjectWorkspace'];
  } = {},
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-concurrency-'));
  const fileKey = (file: string) => process.platform === 'win32'
    ? path.resolve(file).toLowerCase() : path.resolve(file);
  const files = new Map([[fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS)),
    JSON.stringify({ version: 1, schedules: [projectConfig()] })]]);
  const stored = new Map<string, Schedule>();
  const sessionDirs: string[] = [];
  const sessionProjectDirs: Array<string | null> = [];
  const sessionRemoteHostIds: Array<string | null> = [];
  const validate = vi.fn<(schedule: Schedule, previous?: Schedule) => Promise<void>>().mockResolvedValue();
  const storage = {
    list: async () => [...stored.values()].map((s) => ({ ...s })),
    get: async (id: string) => stored.has(id) ? { ...stored.get(id)! } : null,
    insert: async (schedule: Schedule) => { stored.set(schedule.id, { ...schedule }); return schedule; },
    update: async (id: string, patch: Partial<Schedule>) => {
      const current = stored.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch };
      stored.set(id, updated);
      return updated;
    },
    delete: async (id: string) => { stored.delete(id); },
  };
  let id = 0;
  const scheduler = new Scheduler({
    storage: storage as ScheduleStorage,
    runner: { fire: vi.fn() },
    generateId: () => `schedule-${++id}`,
    validateModelSelection: validate,
    validateTargetSession,
  });
  let deleted = false;
  const warn = vi.fn();
  const loader = new ProjectAutomationLoader({
    scheduler,
    storage: storage as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
    getDb: () => ({
      select: (projection: { projectDir?: unknown; remoteHostId?: unknown } = {}) => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === sessions) return 'projectDir' in projection
              ? sessionDirs.map((workingDir, index) => ({
                workingDir,
                projectDir: sessionProjectDirs[index] ?? null,
                remoteHostId: sessionRemoteHostIds[index] ?? null,
              }))
              : sessionDirs.map((workingDir) => ({ workingDir }));
            if (table === schedules) return [...stored.values()].filter((s) => s.source === 'project');
            return { limit: async () => [] };
          },
        }),
      }),
      insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
    }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
    logger: { warn },
    validateSchedule,
    validateProjectWorkspace,
    getTeammateProjectState: async (folder: string) => fileKey(folder) === fileKey(dir)
      ? deleted ? 'deleted' as const : 'active' as const : null,
  });
  const fixture = { dir, loader, stored, scheduler, warn, sessionDirs, sessionProjectDirs, sessionRemoteHostIds, validate,
    setDeleted: () => { deleted = true; }, files, fileKey };
  try {
    if (realFiles) return await run(fixture);
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    vi.spyOn(fs, 'readFile').mockImplementation(async (file) => {
      const content = files.get(fileKey(String(file)));
      if (content === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return content;
    });
    vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (file, content) => { files.set(fileKey(String(file)), String(content)); });
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      files.set(fileKey(String(to)), files.get(fileKey(String(from)))!);
      files.delete(fileKey(String(from)));
    });
    vi.spyOn(fs, 'rm').mockImplementation(async (file) => { files.delete(fileKey(String(file))); });
    await run(fixture);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('project schedule import validation', () => {
  async function writeConfig(dir: string, entries: ProjectScheduleConfig[]) {
    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, schedules: entries }));
  }

  it('leaves existing tasks and consent untouched until the corrected file is approved', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler, stored }) => {
      const repo = path.join(dir, 'repo');
      await writeConfig(repo, [projectConfig({ id: 'legacy-old' }), projectConfig({ id: 'good-a' })]);
      const initial = await loader.reconcile(repo);
      await loader.reconcile(repo, initial.pendingImport!.configHash);
      const before = structuredClone(stored);
      expect(before.size).toBe(2);
      const save = vi.spyOn(loader, 'saveConsent');
      const create = vi.spyOn(scheduler, 'create');
      const update = vi.spyOn(scheduler, 'update');
      const remove = vi.spyOn(scheduler, 'delete');
      const entries = [
        projectConfig({ id: 'good-a', prompt: 'Updated' }),
        projectConfig({ id: 'bad-cron', cronExpr: 'not-a-cron' }),
        projectConfig({ id: 'good-b', manual: true }),
      ];
      await writeConfig(repo, entries);
      const { pendingImport } = await loader.reconcile(repo);
      expect(pendingImport?.schedules).toEqual(entries);
      expect(await loader.loadProjectSchedules(repo)).toEqual(entries);
      await expect(loader.reconcile(repo, pendingImport!.configHash)).rejects.toMatchObject({
        code: 'INVALID_PARAMS', message: expect.stringMatching(/bad-cron.*not-a-cron/),
      });
      expect(stored).toEqual(before);
      expect(await scheduler.list()).toEqual([...before.values()]);
      for (const mutation of [create, update, remove, save]) expect(mutation).not.toHaveBeenCalled();

      entries[1] = projectConfig({ id: 'bad-cron', cronExpr: '15 10 31 * *', timezone: 'Asia/Shanghai' });
      await writeConfig(repo, entries);
      const corrected = await loader.reconcile(repo, pendingImport!.configHash);
      expect(corrected.pendingImport?.configHash).not.toBe(pendingImport!.configHash);
      expect(stored).toEqual(before);
      const hash = corrected.pendingImport!.configHash;
      await expect(loader.reconcile(repo, hash)).resolves.toMatchObject({ inserted: 2, updated: 1, deleted: 1 });
      expect(save).toHaveBeenCalledExactlyOnceWith(repo, hash);
      expect(await scheduler.list()).toMatchObject([
        { projectConfigId: 'good-a', prompt: 'Updated' },
        { projectConfigId: 'bad-cron', timezone: 'Asia/Shanghai', cronExpr: '15 10 31 * *' },
        { projectConfigId: 'good-b', manual: true },
      ]);
      await expect(loader.reconcile(repo)).resolves.toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
    }, { realFiles: true });
  });

  it.each([
    ['timezone', { timezone: 'Invalid/Zone', manual: true }, /invalid-entry.*Invalid\/Zone/],
    ['expiry', { expireAt: 1.5 }, /invalid-entry.*expireAt/],
    ['prompt', { prompt: '  ' }, /invalid-entry.*prompt/],
    ['host validation', {}, /invalid-entry.*model unavailable/],
  ] as const)('checks %s before inserting the first entry', async (field, invalid, message) => {
    await withConcurrentProject(async ({ dir, loader, stored }) => {
      await writeConfig(dir, [projectConfig(), projectConfig({ id: 'invalid-entry', ...invalid })]);
      const save = vi.spyOn(loader, 'saveConsent');
      await expect(loader.reconcile(dir)).rejects.toThrow(message);
      expect(stored.size).toBe(0);
      expect(save).not.toHaveBeenCalled();
    }, {
      realFiles: true,
      validateSchedule: async (_, config) => {
        if (field === 'host validation' && config.id === 'invalid-entry') throw new Error('model unavailable');
      },
    });
  });

  it('logs only the safe cause code when preflight converts a validation error', async () => {
    await withConcurrentProject(async ({ dir, loader, stored, warn }) => {
      await expect(loader.reconcile(dir)).rejects.toMatchObject({
        code: 'INVALID_PARAMS', message: expect.stringContaining('model unavailable'),
      });
      expect(stored.size).toBe(0);
      expect(warn).toHaveBeenCalledExactlyOnceWith('[project-automation] preflight failed', { code: 'ECONNRESET' });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/model unavailable|connection closed|private|schedules\.json/);
    }, {
      validateSchedule: async () => {
        const cause = Object.assign(new Error('connection closed: /private/owner/schedules.json'), { code: 'ECONNRESET' });
        throw new Error('model unavailable', { cause });
      },
    });
  });

  it('checks model availability before importing any entry in an approved repository', async () => {
    await withConcurrentProject(async ({ dir, loader, stored, validate }) => {
      const repo = path.join(dir, 'repo');
      await writeConfig(repo, [
        projectConfig({ id: 'good-a' }),
        projectConfig({ id: 'bad-model', modelAgentKind: 'claude-code', model: 'missing-model', providerId: 'p1' }),
        projectConfig({ id: 'good-b' }),
      ]);
      validate.mockImplementation(async schedule => {
        if (schedule.model === 'missing-model') throw new Error('model unavailable');
      });
      const save = vi.spyOn(loader, 'saveConsent');
      const { pendingImport } = await loader.reconcile(repo);
      expect(validate).not.toHaveBeenCalled();
      const failure = await loader.reconcile(repo, pendingImport!.configHash).catch(error => error);
      expect([...stored.values()].map(schedule => schedule.projectConfigId)).toEqual([]);
      expect(save).not.toHaveBeenCalled();
      expect(failure).toMatchObject({
        code: 'INVALID_PARAMS', message: expect.stringMatching(/bad-model.*model unavailable/),
      });
    }, { realFiles: true });
  });

  it('checks a retained webhook against the updated recurrence before writing', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler, stored }) => {
      await writeConfig(dir, [projectConfig()]);
      await loader.reconcile(dir);
      const [current] = await scheduler.list();
      await scheduler.update(current!.id, { webhookTrigger: {} });
      const before = structuredClone(stored);
      await writeConfig(dir, [projectConfig({ id: 'good-a' }), projectConfig({ recurring: false })]);
      const failure = await loader.reconcile(dir).catch(error => error);
      expect(stored).toEqual(before);
      expect(failure).toMatchObject({
        code: 'INVALID_PARAMS', message: expect.stringMatching(/daily.*webhook trigger requires a recurring schedule/),
      });
    }, { realFiles: true });
  });

  it('does not require an unavailable model again for an unchanged route', async () => {
    await withConcurrentProject(async ({ dir, loader, validate }) => {
      const original = projectConfig({ modelAgentKind: 'claude-code', model: 'retired', providerId: 'p1' });
      await writeConfig(dir, [original, { ...original, id: 'second' }]);
      await loader.reconcile(dir);
      validate.mockImplementation(async (schedule, previous) => {
        if (schedule.projectConfigId === 'daily' || (schedule.model && schedule.model !== previous?.model)) {
          throw new Error('model unavailable');
        }
      });
      await writeConfig(dir, [original, { ...original, id: 'second', prompt: 'Updated' }, projectConfig({ id: 'new' })]);
      expect(await loader.reconcile(dir)).toMatchObject({ inserted: 1, updated: 1 });
    }, { realFiles: true });
  });

  it('rejects an oversized model group when reading the manifest', async () => {
    await withConcurrentProject(async ({ dir, loader, stored }) => {
      await writeConfig(dir, [projectConfig(), projectConfig({ id: 'bad-group', modelGroup: 'x'.repeat(65) })]);
      expect(await loader.reconcile(dir)).toMatchObject({ skipped: 'parse-error' });
      expect(stored.size).toBe(0);
    }, { realFiles: true });
  });

  it('reports all invalid entries in file order without creating the valid one', async () => {
    await withConcurrentProject(async ({ dir, loader, stored }) => {
      await writeConfig(dir, [
        projectConfig(),
        projectConfig({ id: 'bad-minute', cronExpr: '80 9 * * *' }),
        projectConfig({ id: 'bad-fields', cronExpr: 'not-a-cron' }),
      ]);
      await expect(loader.reconcile(dir)).rejects.toThrow(/bad-minute.*80[\s\S]*bad-fields.*not-a-cron/);
      expect(stored.size).toBe(0);
    }, { realFiles: true });
  });
});

describe('project schedule import with an existing binding', () => {
  const other = projectConfig({ id: 'other' });
  const follower = projectConfig({ agentKind: 'codex', model: 'gpt-5.5', persistentSession: true });
  const plugin: ProjectScheduleConfig = {
    ...follower, modelAgentKind: 'acp', model: 'agent-model', providerId: 'acp-plugin:demo:harness',
  };
  type Harness = Parameters<Parameters<typeof withConcurrentProject>[0]>[0];

  async function writeConfig(dir: string, entries: ProjectScheduleConfig[]) {
    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, schedules: entries }));
  }

  async function importBoundPluginTask({ dir, loader, scheduler, stored }: Harness) {
    await writeConfig(dir, [follower, other]);
    await loader.reconcile(dir);
    const [task] = await scheduler.list();
    await scheduler.update(task!.id, { targetSessionId: 'bound-task' });
    await writeConfig(dir, [plugin, other]);
    expect(await loader.reconcile(dir)).toMatchObject({ updated: 1 });
    expect(stored.get(task!.id)).toMatchObject({
      agentKind: 'codex', modelAgentKind: 'acp', targetSessionId: 'bound-task',
    });
    return task!.id;
  }

  it.each([
    ['another task is edited', [plugin, { ...other, prompt: 'Updated' }], { inserted: 0, updated: 1, deleted: 0 }],
    ['a task is added', [plugin, other, projectConfig({ id: 'added' })], { inserted: 1, updated: 0, deleted: 0 }],
    ['a task is removed', [plugin], { inserted: 0, updated: 0, deleted: 1 }],
    ['the entries are reordered and edited', [{ ...other, prompt: 'Updated' }, plugin], { inserted: 0, updated: 1, deleted: 0 }],
    ['the bound task is renamed', [{ ...plugin, name: 'Renamed' }, other], { inserted: 0, updated: 1, deleted: 0 }],
  ] as const)('keeps the binding when %s', async (_name, entries, counts) => {
    await withConcurrentProject(async harness => {
      const id = await importBoundPluginTask(harness);
      await writeConfig(harness.dir, [...entries]);
      expect(await harness.loader.reconcile(harness.dir)).toMatchObject(counts);
      expect(harness.stored.get(id)).toMatchObject({ targetSessionId: 'bound-task', modelAgentKind: 'acp' });
    }, { realFiles: true });
  });

  it('keeps the host check for an unchanged task that follows its teammate model', async () => {
    let routeAvailable = true;
    await withConcurrentProject(async ({ dir, loader, stored }) => {
      const following = projectConfig({ followTeammateModel: true });
      await writeConfig(dir, [following, other]);
      await loader.reconcile(dir);
      routeAvailable = false;
      const before = structuredClone(stored);
      await writeConfig(dir, [following, { ...other, prompt: 'Updated' }]);
      await expect(loader.reconcile(dir)).rejects.toMatchObject({
        code: 'INVALID_PARAMS', message: expect.stringMatching(/^daily: model route unavailable/),
      });
      expect(stored).toEqual(before);
      routeAvailable = true;
      expect(await loader.reconcile(dir)).toMatchObject({ updated: 1 });
    }, {
      realFiles: true,
      validateSchedule: async (_, config) => {
        if (!routeAvailable && config.followTeammateModel) throw new Error('model route unavailable');
      },
    });
  });

  it.each([
    { name: 'with its own model settings', overrides: {} },
    { name: 'following its teammate model', overrides: { followTeammateModel: true } },
  ])('keeps an unchanged script task $name while another task is edited', async ({ overrides }) => {
    let routeAvailable = true;
    await withConcurrentProject(async ({ dir, loader, scheduler, stored }) => {
      const daily = projectConfig(overrides);
      await writeConfig(dir, [daily, other]);
      await loader.reconcile(dir);
      const id = [...stored.values()].find((s) => s.projectConfigId === 'daily')!.id;
      const scriptConfig = { command: 'node check.js', capabilities: [] };
      await scheduler.update(id, { executionMode: 'script', scriptConfig });
      const blank = { ...daily, prompt: '   ' };
      await writeConfig(dir, [blank, other]);
      expect(await loader.reconcile(dir)).toMatchObject({ updated: 1 });

      routeAvailable = false;
      await writeConfig(dir, [blank, { ...other, prompt: 'Updated' }]);
      expect(await loader.reconcile(dir)).toMatchObject({ updated: 1 });
      expect(stored.get(id)).toMatchObject({ executionMode: 'script', scriptConfig, prompt: '   ' });

      const before = structuredClone(stored);
      await writeConfig(dir, [blank, { ...other, prompt: '   ' }]);
      await expect(loader.reconcile(dir)).rejects.toMatchObject({
        code: 'INVALID_PARAMS', message: expect.stringMatching(/^other: .*prompt is required/),
      });
      expect(stored).toEqual(before);
    }, {
      realFiles: true,
      validateSchedule: async (_, config) => {
        if (!routeAvailable && config.followTeammateModel) throw new Error('model route unavailable');
      },
    });
  });

  it('asks the Host about the folder before a batch that only removes tasks', async () => {
    let allowed = true;
    const workspace = vi.fn(async () => {
      if (!allowed) throw Object.assign(new Error('not a buddy project'), { code: 'UNSUPPORTED_CAPABILITY' });
    });
    const validate = vi.fn(async () => {});
    await withConcurrentProject(async ({ dir, loader, stored }) => {
      const daily = projectConfig();
      await writeConfig(dir, [daily, other]);
      await loader.reconcile(dir);
      expect(workspace).not.toHaveBeenCalled();
      const before = structuredClone(stored);
      const save = vi.spyOn(loader, 'saveConsent');
      validate.mockClear();
      allowed = false;
      await writeConfig(dir, [daily]);
      await expect(loader.reconcile(dir)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(stored).toEqual(before);
      expect(save).not.toHaveBeenCalled();
      allowed = true;
      workspace.mockClear();
      expect(await loader.reconcile(dir)).toMatchObject({ inserted: 0, updated: 0, deleted: 1 });
      expect(workspace).toHaveBeenCalledTimes(1);
      expect(validate).not.toHaveBeenCalled();
    }, { realFiles: true, validateSchedule: validate, validateProjectWorkspace: workspace });
  });

  it.each(['edited', 'deleted', 'added', 'edited, with the follower renamed'] as const)(
    'checks a newly enabled teammate model route when another task is %s',
    async change => {
      const { resolveTeammateScheduleModel } = await import('../teammateScheduleModel');
      const primaryModel = vi.fn(async (): Promise<never> => { throw new Error('teammate route unavailable'); });
      await withConcurrentProject(async ({ dir, loader, stored }) => {
        const daily = projectConfig({ followTeammateModel: false });
        await writeConfig(dir, [daily, other]);
        await loader.reconcile(dir);
        const before = structuredClone(stored);
        const following = {
          ...daily, followTeammateModel: true,
          ...(change === 'edited, with the follower renamed' ? { name: 'Renamed' } : {}),
        };
        await writeConfig(dir, {
          edited: [following, { ...other, prompt: 'Updated' }],
          deleted: [following],
          added: [following, other, projectConfig({ id: 'added' })],
          'edited, with the follower renamed': [following, { ...other, prompt: 'Updated' }],
        }[change]);
        await expect(loader.reconcile(dir)).rejects.toMatchObject({
          code: 'INVALID_PARAMS', message: expect.stringContaining('teammate route unavailable'),
        });
        expect(primaryModel).toHaveBeenCalledTimes(1);
        expect(stored).toEqual(before);
      }, {
        realFiles: true,
        validateSchedule: async (input, config) => {
          await resolveTeammateScheduleModel(input, {
            follows: async () => config.followTeammateModel === true,
            isOwnProject: async () => true,
            primaryModel,
          });
        },
      });
    },
  );

  it('rechecks a changed model override on a bound task before writing anything', async () => {
    let rejectNewModel = false;
    await withConcurrentProject(async harness => {
      await importBoundPluginTask(harness);
      const before = structuredClone(harness.stored);
      rejectNewModel = true;
      await writeConfig(harness.dir, [projectConfig({ id: 'first' }), { ...plugin, model: 'new-model' }]);
      await expect(harness.loader.reconcile(harness.dir)).rejects.toThrow('new model unavailable');
      expect(harness.stored).toEqual(before);
    }, {
      realFiles: true,
      validateSchedule: async (_, config) => {
        if (rejectNewModel && config.model === 'new-model') throw new Error('new model unavailable');
      },
    });
  });

  it('keeps an unchanged bound task as it is while other tasks are added and removed', async () => {
    let routeAvailable = true;
    await withConcurrentProject(async harness => {
      const id = await importBoundPluginTask(harness);
      const before = structuredClone(harness.stored.get(id));
      routeAvailable = false;
      await writeConfig(harness.dir, [projectConfig({ id: 'added' }), plugin]);
      expect(await harness.loader.reconcile(harness.dir)).toMatchObject({ updated: 0, inserted: 1, deleted: 1 });
      expect(harness.stored.get(id)).toEqual(before);
    }, {
      realFiles: true,
      validateSchedule: async (_, config) => {
        if (!routeAvailable && config.id === plugin.id) throw new Error('model route unavailable');
      },
    });
  });

  it.each([
    ['another entry is invalid', [plugin, { ...other, prompt: 'Updated' }, projectConfig({ id: 'bad', cronExpr: 'not-a-cron' })], /^bad: /],
    ['the bound task stops reusing its task', [{ ...plugin, persistentSession: false }, { ...other, prompt: 'Updated' }], /^daily: A plugin engine/],
    ['the bound task is renamed by id', [{ ...plugin, id: 'moved' }, { ...other, prompt: 'Updated' }], /^moved: A plugin engine/],
  ] as const)('writes nothing when %s', async (_name, entries, message) => {
    await withConcurrentProject(async harness => {
      await importBoundPluginTask(harness);
      const before = structuredClone(harness.stored);
      await writeConfig(harness.dir, [...entries]);
      await expect(harness.loader.reconcile(harness.dir)).rejects.toMatchObject({
        code: 'INVALID_PARAMS', message: expect.stringMatching(message),
      });
      expect(harness.stored).toEqual(before);
    }, { realFiles: true });
  });

  it('writes nothing when an unchanged task has lost its binding', async () => {
    await withConcurrentProject(async harness => {
      const id = await importBoundPluginTask(harness);
      harness.stored.set(id, { ...harness.stored.get(id)!, targetSessionId: undefined });
      const before = structuredClone(harness.stored);
      await writeConfig(harness.dir, [plugin, { ...other, prompt: 'Updated' }]);
      await expect(harness.loader.reconcile(harness.dir)).rejects.toThrow(/^daily: A plugin engine/);
      expect(harness.stored).toEqual(before);
    }, { realFiles: true });
  });

  it('unbinds a task whose new configuration can run on its own', async () => {
    await withConcurrentProject(async harness => {
      const id = await importBoundPluginTask(harness);
      await writeConfig(harness.dir, [{ ...plugin, agentKind: 'acp', persistentSession: false }, other]);
      expect(await harness.loader.reconcile(harness.dir)).toMatchObject({ updated: 1 });
      expect(harness.stored.get(id)).toMatchObject({ agentKind: 'acp', targetSessionId: undefined });
    }, { realFiles: true });
  });

  it('leaves an unchanged task alone after its bound task is deleted', async () => {
    let deleted = false;
    await withConcurrentProject(async harness => {
      const id = await importBoundPluginTask(harness);
      deleted = true;
      await writeConfig(harness.dir, [plugin, { ...other, prompt: 'Updated' }]);
      expect(await harness.loader.reconcile(harness.dir)).toMatchObject({ updated: 1 });
      expect(harness.stored.get(id)).toMatchObject({ targetSessionId: 'bound-task' });
      const before = structuredClone(harness.stored);
      await writeConfig(harness.dir, [{ ...plugin, prompt: 'Updated' }, { ...other, prompt: 'Updated again' }]);
      await expect(harness.loader.reconcile(harness.dir)).rejects.toThrow(/^daily: bound task is gone/);
      expect(harness.stored).toEqual(before);
    }, {
      realFiles: true,
      validateTargetSession: async () => {
        if (deleted) throw new Error('bound task is gone');
      },
    });
  });
});

for (const order of ['saved', 'discovered'] as const) {
  it(`keeps separate manifests when the ${order} path ends in a directory link and ..`, async ({ skip }) => {
    await withConcurrentProject(async ({ dir, loader, stored, sessionDirs }) => {
      const first = path.join(dir, 'first');
      const second = path.join(dir, 'second');
      const child = path.join(second, 'child');
      const link = path.join(first, 'link');
      await fs.mkdir(first);
      await fs.mkdir(child, { recursive: true });
      if (!await linkDirectory(child, link)) return skip();
      const viaParent = link + path.sep + '..';
      const resolutions = vi.spyOn(fs, 'realpath');
      const [saved, discovered] = order === 'saved' ? [viaParent, second] : [second, viaParent];
      const content = JSON.stringify({ version: 1, schedules: [projectConfig({ manual: true })] });
      for (const project of [first, second]) {
        const file = path.join(project, ...PROJECT_AUTOMATION_REL_SEGMENTS);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
      }
      const hash = loader.computeHash(content);
      sessionDirs.push(saved, discovered);
      expect((await loader.listPendingImports()).map(item => item.workingDir)).toEqual([saved, discovered]);
      expect((await loader.reconcile(saved, hash)).inserted).toBe(1);
      expect((await loader.listPendingImports()).map(item => item.workingDir)).toEqual([discovered]);
      expect((await loader.reconcile(discovered, hash)).inserted).toBe(1);
      expect(stored.size).toBe(2);
      expect(await loader.listPendingImports()).toEqual([]);
      expect(resolutions).not.toHaveBeenCalledWith(viaParent);
    }, { realFiles: true });
  });
}

it('checks the manifest root for managed worktrees before following a link and ..', async () => {
  await withConcurrentProject(async ({ dir, loader, sessionDirs, files, fileKey }) => {
    const project = path.join(dir, 'ordinary');
    const worktree = path.join(project, '.cindy-worktrees', 'task');
    const projectPath = path.join(project, 'link') + path.sep + '..';
    const managedAlias = path.join(dir, 'managed-alias');
    const managedPath = path.join(managedAlias, 'link') + path.sep + '..';
    const content = JSON.stringify({ version: 1, schedules: [projectConfig({ manual: true })] });
    for (const cwd of [project, managedAlias]) {
      files.set(fileKey(path.join(cwd, ...PROJECT_AUTOMATION_REL_SEGMENTS)), content);
    }
    vi.spyOn(fs, 'realpath').mockImplementation(async cwd => {
      if (String(cwd) === projectPath) return worktree;
      if (String(cwd) === managedPath) return project;
      return String(cwd) === managedAlias ? worktree : String(cwd);
    });
    sessionDirs.push(projectPath, managedPath);
    expect((await loader.listPendingImports()).map(item => item.workingDir)).toEqual([projectPath]);
    expect((await loader.reconcile(managedPath, loader.computeHash(content))).inserted).toBe(0);
  });
});

it.each(['.cindy-worktrees', '.xdt-worktrees'])('skips project automation imports from %s', async (container) => {
  await withConcurrentProject(async ({ dir, loader, stored, scheduler, sessionDirs, files, fileKey }) => {
    const project = path.join(dir, 'ordinary');
    const worktree = path.join(project, container, 'review');
    const nested = path.join(worktree, 'packages', 'app');
    const alias = path.join(dir, 'worktree-alias');
    const independent = path.join(project, '.worktrees', 'intentional');
    const config = projectConfig({ manual: true });
    const content = JSON.stringify({ version: 1, schedules: [config] });
    const configHash = loader.computeHash(content);
    for (const cwd of [project, worktree, nested, alias, independent]) {
      files.set(fileKey(path.join(cwd, ...PROJECT_AUTOMATION_REL_SEGMENTS)), content);
    }
    const realpath = fs.realpath.bind(fs);
    vi.spyOn(fs, 'realpath').mockImplementation(async (cwd) => fileKey(String(cwd)) === fileKey(alias)
      ? worktree : realpath(cwd));
    sessionDirs.push(project, alias, worktree, nested, independent);

    expect((await loader.listPendingImports()).map((pending) => pending.workingDir)).toEqual([project, independent]);
    expect((await loader.reconcile(project, configHash)).inserted).toBe(1);
    expect((await loader.reconcile(independent, configHash)).inserted).toBe(1);
    expect((await loader.reconcile(alias, configHash)).inserted).toBe(0);

    await loader.upsertSchedule(worktree, config);
    const saved = [...stored.values()].find((schedule) => schedule.workingDir === worktree)!;
    await scheduler.pause(saved.id);
    const changedContent = JSON.stringify({ version: 1, schedules: [{ ...config, name: 'Changed' }] });
    const worktreeFile = fileKey(path.join(worktree, ...PROJECT_AUTOMATION_REL_SEGMENTS));
    files.set(worktreeFile, changedContent);
    await loader.reconcileAll();
    expect(await loader.reconcile(worktree, loader.computeHash(changedContent))).toMatchObject({
      inserted: 0, updated: 0, deleted: 0,
    });
    expect(stored.get(saved.id)).toMatchObject({ name: config.name, status: 'paused', manual: true, workingDir: worktree });
    await scheduler.delete(saved.id);
    expect(await loader.listPendingImports()).toEqual([]);
    expect(files.get(worktreeFile)).toBe(changedContent);
    expect([...stored.values()].map((schedule) => schedule.workingDir)).toEqual([project, independent]);
  });
});

it('keeps case-variant worktree directories eligible for project automation imports', async () => {
  await withConcurrentProject(async ({ dir, loader, stored, sessionDirs, files, fileKey }) => {
    const workingDir = path.join(dir, '.CINDY-WORKTREES', 'intentional');
    const config = projectConfig({ manual: true });
    const content = JSON.stringify({ version: 1, schedules: [config] });
    const configHash = loader.computeHash(content);
    files.set(fileKey(path.join(workingDir, ...PROJECT_AUTOMATION_REL_SEGMENTS)), content);
    sessionDirs.push(workingDir);

    expect((await loader.listPendingImports()).map((pending) => pending.workingDir)).toEqual([workingDir]);
    expect(await loader.reconcile(workingDir, configHash)).toMatchObject({ inserted: 1 });
    expect([...stored.values()]).toMatchObject([{ workingDir, manual: true, status: 'active' }]);
  });
});

it('discovers base project automations when a session runs in a managed worktree', async () => {
  await withConcurrentProject(async ({ dir, loader, stored, sessionDirs, sessionProjectDirs, files, fileKey }) => {
    const projectDir = path.join(dir, 'ordinary-project');
    const worktreeDir = path.join(projectDir, '.cindy-worktrees', 'task');
    const config = projectConfig({ manual: true });
    const content = JSON.stringify({ version: 1, schedules: [config] });
    const configHash = loader.computeHash(content);
    files.set(fileKey(path.join(projectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS)), content);
    sessionDirs.push(worktreeDir);
    sessionProjectDirs.push(projectDir);

    expect((await loader.listPendingImports()).map((pending) => pending.workingDir)).toEqual([projectDir]);
    expect(await loader.reconcile(projectDir, configHash)).toMatchObject({ inserted: 1 });
    expect([...stored.values()]).toMatchObject([{ workingDir: projectDir, manual: true, status: 'active' }]);
    expect(await loader.listPendingImports()).toEqual([]);
  });
});

it('discovers the base project for a managed worktree session without projectDir', async () => {
  await withConcurrentProject(async ({ dir, loader, stored, sessionDirs, files, fileKey }) => {
    const projectDir = path.join(dir, 'ordinary-project');
    const worktreeDir = path.join(projectDir, '.cindy-worktrees', 'old-task');
    const content = JSON.stringify({ version: 1, schedules: [projectConfig({ manual: true })] });
    const configHash = loader.computeHash(content);
    files.set(fileKey(path.join(projectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS)), content);
    sessionDirs.push(worktreeDir);

    expect((await loader.listPendingImports()).map((pending) => pending.workingDir)).toEqual([projectDir]);
    expect(await loader.reconcile(projectDir, configHash)).toMatchObject({ inserted: 1 });
    expect([...stored.values()]).toMatchObject([{ workingDir: projectDir, manual: true, status: 'active' }]);
    expect(await loader.listPendingImports()).toEqual([]);
  });
});

it('resolves each repeated project spelling once while discovering imports', async () => {
  await withConcurrentProject(async ({ dir, loader, sessionDirs, sessionProjectDirs, files, fileKey }) => {
    const projectDir = path.join(dir, 'ordinary-project');
    files.set(fileKey(path.join(projectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS)),
      JSON.stringify({ version: 1, schedules: [projectConfig({ manual: true })] }));
    sessionDirs.push(projectDir, projectDir);
    sessionProjectDirs.push(projectDir, projectDir);
    const realpath = fs.realpath.bind(fs);
    const resolutions: string[] = [];
    vi.spyOn(fs, 'realpath').mockImplementation(async (cwd) => {
      resolutions.push(String(cwd));
      return realpath(cwd);
    });

    expect((await loader.listPendingImports()).map((pending) => pending.workingDir)).toEqual([projectDir]);
    expect(resolutions.filter((cwd) => fileKey(cwd) === fileKey(projectDir))).toHaveLength(3);
  });
});

it('does not discover local project automations from SSH session paths', async () => {
  await withConcurrentProject(async ({
    dir, loader, sessionDirs, sessionProjectDirs, sessionRemoteHostIds, files, fileKey,
  }) => {
    const remoteProjectDir = path.join(dir, 'remote-project');
    const remoteWorktreeDir = path.join(remoteProjectDir, '.cindy-worktrees', 'task');
    files.set(fileKey(path.join(remoteProjectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS)),
      JSON.stringify({ version: 1, schedules: [projectConfig({ manual: true })] }));
    sessionDirs.push(remoteWorktreeDir);
    sessionProjectDirs.push(remoteProjectDir);
    sessionRemoteHostIds.push('ssh-host');

    expect(await loader.listPendingImports()).toEqual([]);
  });
});

function deferredValidation() {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { started, release, validate: async () => { entered(); await pending; } };
}

describe('project automation concurrent mutations', () => {
  it.each(['upsert', 'reconcile'].flatMap((first) =>
    ['upsert', 'reconcile'].map((second) => ({ first, second }))))(
    'creates one schedule for concurrent $first / $second', async ({ first, second }) => {
      await withConcurrentProject(async ({ dir, loader, stored, validate }) => {
        const gate = deferredValidation();
        validate.mockImplementationOnce(gate.validate);
        const invoke = (kind: string, folder: string) => kind === 'upsert'
          ? loader.upsertSchedule(folder, projectConfig()) : loader.reconcile(folder);
        const saving = invoke(first, dir);
        await gate.started;
        const alias = process.platform === 'win32' ? dir.toUpperCase() + path.sep : dir + path.sep;
        const concurrent = invoke(second, alias);
        await new Promise<void>((resolve) => setImmediate(resolve));
        gate.release();
        const results = await Promise.all([saving, concurrent]);
        expect([...stored.values()]).toHaveLength(1);
        expect([...stored.values()][0]).toMatchObject({ source: 'project', projectConfigId: 'daily', status: 'active' });
        expect(results.reduce((sum, result) => sum + result.inserted, 0)).toBe(1);
      });
    },
  );

  it.each(['upsert', 'reconcile'])('drains an in-flight %s before deleting only that project', async (kind) => {
    await withConcurrentProject(async ({ dir, loader, stored, validate, setDeleted, files, fileKey }) => {
      const gate = deferredValidation();
      validate.mockImplementationOnce(gate.validate);
      const saving = kind === 'upsert' ? loader.upsertSchedule(dir, projectConfig()) : loader.reconcile(dir);
      await gate.started;
      const otherDir = path.join(dir, 'other-project');
      await loader.upsertSchedule(otherDir, projectConfig());
      const [other] = structuredClone([...stored.values()]);
      expect(fileKey(other!.workingDir!)).toBe(fileKey(otherDir));
      stored.set('user-schedule', { ...projectSchedule({ desktop: false, feishu: false }), id: 'user-schedule', workingDir: dir, source: 'user' });
      const queuedDiscovery = loader.reconcile(dir);
      const queuedSave = expect(loader.upsertSchedule(dir, projectConfig({ id: 'late' })))
        .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      setDeleted();
      const deleting = loader.deleteProjectSchedules(dir);
      await new Promise<void>((resolve) => setImmediate(resolve));
      gate.release();
      await saving;
      await queuedSave;
      expect(await queuedDiscovery).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
      expect(await deleting).toBe(1);
      expect([...stored.values()]).toEqual([other, expect.objectContaining({ id: 'user-schedule' })]);
      const alias = process.platform === 'win32' ? dir.toUpperCase() : dir;
      await expect(loader.upsertSchedule(alias, projectConfig())).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await loader.reconcile(dir)).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
      expect(stored.size).toBe(2);
      expect(files.has(fileKey(path.join(otherDir, ...PROJECT_AUTOMATION_REL_SEGMENTS)))).toBe(true);
    });
  });

  it('keeps both concurrent file edits and allows an ordinary project to be imported again', async () => {
    await withConcurrentProject(async ({ dir, loader, stored, validate }) => {
      const ordinary = path.join(dir, 'ordinary');
      const gate = deferredValidation();
      validate.mockImplementationOnce(gate.validate);
      const first = loader.upsertSchedule(ordinary, projectConfig());
      await gate.started;
      const second = loader.upsertSchedule(ordinary, projectConfig({ id: 'second' }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      gate.release();
      await Promise.all([first, second]);
      expect((await loader.loadProjectSchedules(ordinary))?.map((config) => config.id)).toEqual(['daily', 'second']);
      expect(await loader.deleteProjectSchedules(ordinary)).toBe(2);
      expect(stored.size).toBe(0);
      const preview = await loader.reconcile(ordinary);
      expect(preview.pendingImport?.schedules).toHaveLength(2);
      expect(stored.size).toBe(0);
      expect(await loader.reconcile(ordinary, preview.pendingImport!.configHash)).toMatchObject({ inserted: 2 });
      expect(stored.size).toBe(2);
    });
  });

  it('moves an existing schedule in place without recreating it', async () => {
    await withConcurrentProject(async ({ dir, loader, stored, files, fileKey }) => {
      const target = path.join(path.dirname(dir), 'retained-project');
      await loader.upsertSchedule(dir, projectConfig({ id: 'daily', followTeammateModel: true }));
      expect(stored.size).toBe(1);
      const [originalId] = stored.keys();
      const sourceFileKey = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
      const targetFileKey = fileKey(path.join(target, ...PROJECT_AUTOMATION_REL_SEGMENTS));
      const content = files.get(sourceFileKey)!;
      files.delete(sourceFileKey);
      files.set(targetFileKey, content);

      const migrated = await loader.migrateProjectSchedules(dir, target);
      expect(migrated).toBe(1);
      expect([...stored.values()]).toMatchObject([{ id: originalId, workingDir: target }]);
      expect(await loader.migrateProjectSchedules(dir, target)).toBe(0);
      expect(await loader.reconcile(target)).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
    });
  });
});

describe('project automation import approval', () => {
  it.each([undefined, { command: 'node check.mjs' }])('requires the reviewed file snapshot before importing %j', async (preRunHook) => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-import-approval-'));
    try {
      const stored: Schedule[] = [];
      const create = vi.fn(async (input: CreateScheduleInput) => {
        const saved = { ...projectSchedule({ desktop: true, feishu: false }), ...input,
          id: `schedule-${stored.length}` } as Schedule;
        stored.push(saved);
        return saved;
      });
      const update = vi.fn(async (id: string, patch: Partial<Schedule>) => {
        const current = stored.find((s) => s.id === id)!;
        Object.assign(current, patch);
        return current;
      });
      const remove = vi.fn(async (id: string) => {
        stored.splice(stored.findIndex((s) => s.id === id), 1);
      });
      const loader = new ProjectAutomationLoader({
        scheduler: { preflightProjectSchedule: vi.fn(), create, update, delete: remove } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
        storage: { list: async () => stored } as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: () => ({
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
          insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
        }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const write = (config: ProjectScheduleConfig) => fs.writeFile(file, JSON.stringify({ version: 1, schedules: [config] }));
      const config = projectConfig({ preRunHook });
      await write(config);
      const first = await loader.reconcile(dir);
      expect(first.pendingImport?.schedules).toEqual([config]);
      expect(create).not.toHaveBeenCalled();
      await write({ ...config, prompt: 'changed while the confirmation is open' });
      const stale = await loader.reconcile(dir, first.pendingImport!.configHash);
      expect(stale.pendingImport).toBeDefined();
      expect(create).not.toHaveBeenCalled();
      expect(await loader.reconcile(dir, stale.pendingImport!.configHash)).toMatchObject({ inserted: 1 });
      expect(stored[0].prompt).toBe('changed while the confirmation is open');
      expect(stored[0].preRunHook).toEqual(preRunHook);
      expect((await loader.reconcile(dir)).pendingImport).toBeUndefined();
      expect(create).toHaveBeenCalledTimes(1);

      await write({ ...config, prompt: 'unapproved repository update' });
      await loader.upsertSchedule(dir, projectConfig({ id: 'mine', prompt: 'explicit save', preRunHook }));
      expect(stored).toHaveLength(2);
      expect(stored[0].prompt).toBe('changed while the confirmation is open');
      expect(update).not.toHaveBeenCalled();
      expect((await loader.reconcile(dir)).pendingImport).toBeDefined();

      await loader.removeSchedule(dir, 'mine');
      expect(stored).toHaveLength(1);
      expect(update).not.toHaveBeenCalled();
      expect(stored[0].prompt).toBe('changed while the confirmation is open');

      await fs.writeFile(file, '{broken');
      expect(await loader.reconcile(dir)).toMatchObject({ skipped: 'parse-error', deleted: 0 });
      await fs.rm(file);
      expect(await loader.reconcile(dir)).toMatchObject({ skipped: 'no-file', deleted: 0 });
      expect(stored).toHaveLength(1);

      await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [] }));
      const deletion = await loader.reconcile(dir);
      expect(deletion.pendingImport?.removedNames).toEqual(['Daily']);
      expect(stored).toHaveLength(1);
      expect(await loader.reconcile(dir, deletion.pendingImport!.configHash)).toMatchObject({ deleted: 1 });
      expect(stored).toHaveLength(0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('syncs a teammate project without asking, but asks for a folder that only looks like one', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'cindy-teammate-project-'));
    const dir = path.join(root, 'owners', 'ab12', 'bots', 'bot-1', 'workspace');
    const lookalike = path.join(root, 'repo', 'owners', 'fake', 'bots', 'fake', 'workspace');
    try {
      const stored: Schedule[] = [];
      const create = vi.fn(async (input: CreateScheduleInput) => {
        const saved = { ...projectSchedule({ desktop: true, feishu: false }), ...input, id: 'teammate-schedule' } as Schedule;
        stored.push(saved);
        return saved;
      });
      const loader = new ProjectAutomationLoader({
        scheduler: { preflightProjectSchedule: vi.fn(), create, update: vi.fn(), delete: vi.fn() } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
        storage: { list: async () => stored } as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: () => ({
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
          insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
        }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
        logger: { warn: vi.fn(), debug: vi.fn() },
        getTeammateProjectState: async (workingDir) => path.relative(workingDir, dir) === '' ? 'active' : null,
      });
      for (const folder of [dir, lookalike]) {
        const file = path.join(folder, ...PROJECT_AUTOMATION_REL_SEGMENTS);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [projectConfig()] }));
      }
      const result = await loader.reconcile(dir);
      expect(result.pendingImport).toBeUndefined();
      expect(result).toMatchObject({ inserted: 1 });
      expect((await loader.reconcile(lookalike)).pendingImport).toBeDefined();
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

function projectConfig(overrides: Partial<ProjectScheduleConfig> = {}): ProjectScheduleConfig {
  return {
    id: 'daily',
    name: 'Daily',
    prompt: 'Run checks',
    cronExpr: '0 9 * * *',
    notify: { desktop: true, feishu: false },
    ...overrides,
  };
}

function projectSchedule(notify: Schedule['notify']): Schedule {
  return {
    id: 'schedule-1',
    name: 'Daily',
    prompt: 'Run checks',
    source: 'project',
    projectConfigId: 'daily',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: resolveSystemTimezone(),
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    workspaceKind: 'project',
    workingDir,
    useWorktree: false,
    persistentSession: false,
    silentWhenIdle: false,
    notify,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  };
}

it('reconciles deadline additions, changes and removal from project configuration', () => {
  const expireAt = 1_800_000_000_000;
  const config = projectConfig({ expireAt });
  const input = __testing.scheduleConfigToUpdateInput(config, workingDir);
  expect(input.expireAt).toBe(expireAt);
  const saved = { ...input, id: 'deadline' } as Schedule;
  expect(schedulesDiffer(saved, config, workingDir)).toBe(false);
  expect(schedulesDiffer(saved, { ...config, expireAt: expireAt + 60_000 }, workingDir)).toBe(true);
  expect(schedulesDiffer(saved, { ...config, expireAt: undefined }, workingDir)).toBe(true);
  expect(__testing.scheduleConfigToUpdateInput({ ...config, expireAt: undefined }, workingDir))
    .toHaveProperty('expireAt', undefined);
});

describe('project automation WeCom group notification reconciliation', () => {
  it('emits an explicit false update when the project disables the channel', () => {
    const input = __testing.scheduleConfigToUpdateInput(
      projectConfig({ notify: { desktop: true, feishu: false, wecomGroup: false } }),
      workingDir,
    );

    expect(input.notify).toEqual({
      desktop: true,
      feishu: false,
      wecomGroup: false,
    });
  });

  it('updates a previously enabled channel and stays stable after it is disabled', () => {
    const config = projectConfig();

    expect(
      schedulesDiffer(
        projectSchedule({ desktop: true, feishu: false, wecomGroup: true }),
        config,
        workingDir,
      ),
    ).toBe(true);
    expect(
      schedulesDiffer(projectSchedule({ desktop: true, feishu: false }), config, workingDir),
    ).toBe(false);
  });
});

describe('project automation provider reconciliation', () => {
  it('persists, changes and clears the runtime location through project reconciliation', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-device-'));
    try {
      let saved: Schedule | undefined;
      const create = vi.fn(async (input: CreateScheduleInput) => {
        saved = scheduleToCamel(scheduleCreateToRow({
          ...projectSchedule({ desktop: true, feishu: false }), ...input,
        } as Schedule) as Parameters<typeof scheduleToCamel>[0]);
        return saved;
      });
      const update = vi.fn(async (_id: string, patch: Partial<Schedule>) => {
        saved = scheduleToCamel({
          ...scheduleCreateToRow(saved!), ...schedulePatchToRow(patch),
        } as Parameters<typeof scheduleToCamel>[0]);
        return saved;
      });
      const loader = new ProjectAutomationLoader({
        scheduler: { create, update, delete: async () => { saved = undefined; } } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
        storage: { list: async () => saved ? [saved] : [] } as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: () => ({
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
          insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
        }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      const config = { ...projectConfig({ model: 'remote-model', providerId: 'remote-provider' }), agentDeviceId: 'studio' };
      expect(await loader.loadProjectSchedules(dir)).toBeNull();
      expect(await loader.upsertSchedule(dir, config)).toMatchObject({ inserted: 1, updated: 0 });
      expect((await loader.loadProjectSchedules(dir))?.map((item) => item.id)).toEqual([config.id]);
      expect(saved).toMatchObject({ agentDeviceId: 'studio', model: 'remote-model', providerId: 'remote-provider' });
      expect(await loader.reconcile(dir)).toMatchObject({ inserted: 0, updated: 0 });
      expect(await loader.upsertSchedule(dir, { ...config, agentDeviceId: 'shared-device' }))
        .toMatchObject({ updated: 1 });
      expect(saved?.agentDeviceId).toBe('shared-device');
      expect(await loader.upsertSchedule(dir, { ...config, agentDeviceId: undefined }))
        .toMatchObject({ updated: 1 });
      expect(saved?.agentDeviceId).toBeUndefined();
      expect(saved?.providerId).toBe('remote-provider');
      expect(await loader.reconcile(dir)).toMatchObject({ updated: 0 });
      expect(update).toHaveBeenCalledTimes(2);
      const review = projectConfig({ id: 'future-default-task', followTeammateModel: true });
      await loader.upsertSchedule(dir, review);
      expect(await loader.followsTeammateModel(dir, review.id)).toBe(true);
      await loader.upsertSchedule(dir, projectConfig({ id: review.id, name: 'Renamed' }));
      expect(await loader.followsTeammateModel(dir, review.id)).toBe(true);
      const restarted = new ProjectAutomationLoader({} as never);
      expect(await restarted.followsTeammateModel(dir, review.id)).toBe(true);
      await loader.upsertSchedule(dir, { ...review, model: 'chosen-c' });
      expect(await loader.followsTeammateModel(dir, review.id)).toBe(false);
      expect((await restarted.loadProjectSchedules(dir))?.find(item => item.id === review.id))
        .toMatchObject({ name: review.name, model: 'chosen-c' });
      expect(await restarted.followsTeammateModel(dir, review.id)).toBe(false);
      await expect(loader.removeSchedule(dir, review.id)).resolves.toMatchObject({ deleted: 1 });
      await expect(restarted.followsTeammateModel(dir, review.id)).rejects.toThrow('automation was removed');
      const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.writeFile(file, '{"version":1,"schedules":[', 'utf8');
      await expect(loader.upsertSchedule(dir, config, { keepUnreadable: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await fs.readFile(file, 'utf8')).toBe('{"version":1,"schedules":[');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('restores the unchanged project file when a save is rejected (update=%s)', async (existing) => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-reject-'));
    try {
      const reject = vi.fn(async () => { throw new Error('model unavailable on that computer'); });
      const loader = new ProjectAutomationLoader({
        scheduler: { create: reject, update: reject } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
        storage: { list: async () => existing ? [{ ...projectSchedule({ desktop: true, feishu: false }), workingDir: dir }] : [] } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: () => ({}) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      const config = projectConfig({ model: 'remote-model', providerId: 'remote-provider' });
      await expect(loader.upsertSchedule(dir, config)).rejects.toThrow('model unavailable');
      await expect(fs.access(file)).rejects.toThrow();

      const before = JSON.stringify({ version: 1, schedules: [projectConfig({ id: 'other' })] });
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, before, 'utf8');
      await expect(loader.upsertSchedule(dir, config)).rejects.toThrow('model unavailable');
      expect(await fs.readFile(file, 'utf8')).toBe(before);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true].flatMap((existing) =>
    ['save', 'remove', 'edit', 'delete-file'].map((change) => ({ existing, change }))))(
    'keeps a later $change after a rejected save (update=$existing)', async ({ existing, change }) => {
      const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-late-reject-'));
      try {
        const stored: Schedule[] = existing
          ? [{ ...projectSchedule({ desktop: true, feishu: false }), workingDir: dir }] : [];
        let entered!: () => void;
        const validating = new Promise<void>((resolve) => { entered = resolve; });
        let reject!: (err: Error) => void;
        const validation = new Promise<Schedule>((_resolve, rejectPromise) => { reject = rejectPromise; });
        const save = async (input: CreateScheduleInput & { projectConfigId?: string }) => {
          if (input.projectConfigId === 'daily') {
            entered();
            return validation;
          }
          const saved = { ...projectSchedule({ desktop: true, feishu: false }), ...input, id: 'other' } as Schedule;
          stored.push(saved);
          return saved;
        };
        const loader = new ProjectAutomationLoader({
          scheduler: { create: save, update: (_id: string, input: CreateScheduleInput) => save(input),
            delete: async (id: string) => { stored.splice(stored.findIndex((s) => s.id === id), 1); },
          } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
          storage: { list: async () => stored } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
          getDb: () => ({}) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
          logger: { warn: vi.fn(), debug: vi.fn() },
        });
        const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
        if (existing) {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [projectConfig()] }));
        }
        const rejected = expect(loader.upsertSchedule(dir, projectConfig({ model: 'unavailable' })))
          .rejects.toThrow('model unavailable');
        await validating;
        await loader.loadProjectSchedules(dir);
        let later: Promise<unknown> | undefined;
        if (change === 'save') later = loader.upsertSchedule(dir, projectConfig({ id: 'other' }));
        else if (change === 'remove') later = loader.removeSchedule(dir, 'daily');
        else if (change === 'edit') await fs.writeFile(file, '{editing in progress');
        else await fs.rm(file);
        const latest = change === 'delete-file' ? null : await fs.readFile(file, 'utf8');
        reject(new Error('model unavailable'));
        await rejected;
        await later;
        const expected = change === 'save'
          ? [...(existing ? [projectConfig()] : []), projectConfig({ id: 'other' })]
          : change === 'remove' ? existing ? [] : null : null;
        if (later) expect(await loader.loadProjectSchedules(dir)).toEqual(expected);
        else if (latest === null) await expect(fs.access(file)).rejects.toThrow();
        else expect(await fs.readFile(file, 'utf8')).toBe(latest);
        expect((await fs.readdir(path.dirname(file))).filter((name) => name.includes('.tmp.'))).toEqual([]);
        if (!later) expect(await loader.loadProjectSchedules(dir)).toBeNull();
        if (change === 'save') expect(stored.find((s) => s.projectConfigId === 'other')).toBeDefined();
        if (change === 'remove') expect(stored).toHaveLength(0);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('passes an explicit provider through the loader input and detects changes', () => {
    const config = projectConfig({ providerId: 'openai' });
    const input = __testing.scheduleConfigToUpdateInput(config, workingDir);
    expect(input.providerId).toBe('openai');
    expect(
      schedulesDiffer(projectSchedule({ desktop: true, feishu: false }), config, workingDir),
    ).toBe(true);
  });
});

describe('project automation explicit Harness reconciliation', () => {
  it('detects marker-only changes, persists them, and clears them without losing the bound task', () => {
    const current: Schedule = { ...projectSchedule({ desktop: true, feishu: false }),
      agentKind: 'pi', model: 'test-model', persistentSession: true, targetSessionId: 'bound-codex' };
    const config = projectConfig({ agentKind: 'pi', modelAgentKind: 'pi', modelAgentDeviceId: 'shared:owner',
      providerId: 'shared-source', model: 'test-model', persistentSession: true });
    expect(schedulesDiffer(current, config, workingDir)).toBe(true);
    const input = __testing.scheduleConfigToUpdateInput(config, workingDir);
    expect(input.modelAgentKind).toBe('pi');
    expect(input.modelAgentDeviceId).toBe('shared:owner');
    const saved = scheduleToCamel({ ...scheduleCreateToRow(current),
      ...schedulePatchToRow({ modelAgentKind: input.modelAgentKind, modelAgentDeviceId: input.modelAgentDeviceId,
        providerId: input.providerId }),
    } as Parameters<typeof scheduleToCamel>[0]);
    expect(saved).toMatchObject({ modelAgentKind: 'pi', persistentSession: true, targetSessionId: 'bound-codex' });
    expect(schedulesDiffer(saved, config, workingDir)).toBe(false);

    const legacy = { ...config, modelAgentKind: undefined, modelAgentDeviceId: undefined };
    expect(schedulesDiffer(saved, legacy, workingDir)).toBe(true);
    const clearInput = __testing.scheduleConfigToUpdateInput(legacy, workingDir);
    expect(clearInput).toHaveProperty('modelAgentKind', undefined);
    const cleared = scheduleToCamel({ ...scheduleCreateToRow(saved),
      ...schedulePatchToRow({ modelAgentKind: clearInput.modelAgentKind, modelAgentDeviceId: clearInput.modelAgentDeviceId }),
    } as Parameters<typeof scheduleToCamel>[0]);
    expect(cleared.modelAgentKind).toBeUndefined();
    expect(cleared.targetSessionId).toBe('bound-codex');
    expect(schedulesDiffer(cleared, legacy, workingDir)).toBe(false);
  });

  it.each([
    { override: {}, valid: true },
    { override: { modelAgentKind: 'pi', model: 'test-model' }, valid: true },
    { override: { modelAgentKind: 'invalid', model: 'test-model' }, valid: false },
    { override: { modelAgentKind: 'pi' }, valid: false },
    { override: { agentDeviceId: 'studio', model: 'remote-model' }, valid: true },
    { override: { agentDeviceId: '../invalid', model: 'remote-model' }, valid: false },
    { override: { agentDeviceId: 42, model: 'remote-model' }, valid: false },
    { override: { agentDeviceId: 'studio' }, valid: false },
  ])('loads version 1 project files with compatible Harness validation: %j', async ({ override, valid }) => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-harness-'));
    try {
      const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const config = { ...projectConfig(), ...override };
      await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [config] }));
      const loader = new ProjectAutomationLoader({
        get scheduler(): never { throw new Error('file loading must not access the scheduler'); },
        get storage(): never { throw new Error('file loading must not access storage'); },
        getDb(): never { throw new Error('file loading must not access the database'); },
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      expect(await loader.loadProjectSchedules(dir)).toEqual(valid ? [config] : null);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

it('defaults project automations without a timezone to the system timezone', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-timezone-'));
  const originalResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
  const resolvedOptions = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(
    function (this: Intl.DateTimeFormat) {
      return { ...originalResolvedOptions.call(this), timeZone: 'America/New_York' };
    },
  );
  try {
    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const content = JSON.stringify({ version: 1, schedules: [projectConfig()] });
    await fs.writeFile(file, content);
    const create = vi.fn(async (input: CreateScheduleInput) => ({
      ...projectSchedule({ desktop: true, feishu: false }),
      ...input,
      id: 'schedule-timezone',
    }));
    const loader = new ProjectAutomationLoader({
      scheduler: {
        preflightProjectSchedule: vi.fn(),
        create,
        update: vi.fn(),
        delete: vi.fn(),
      } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
      storage: { list: async () => [] } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
      getDb: () => ({
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
      }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
      logger: { warn: vi.fn(), debug: vi.fn() },
      getTeammateProjectState: async () => 'active',
    });

    expect(await loader.reconcile(dir, loader.computeHash(content))).toMatchObject({ inserted: 1 });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ timezone: 'America/New_York' }));
  } finally {
    resolvedOptions.mockRestore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
