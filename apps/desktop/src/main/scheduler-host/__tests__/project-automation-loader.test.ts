import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { Scheduler, type CreateScheduleInput, type Schedule, type ScheduleRun, type ScheduleStorage } from '@cindy/maker-scheduler';

import {
  __testing,
  ProjectAutomationLoader,
  schedulesDiffer,
  type ProjectCreateScheduleInput,
  type ProjectScheduleConfig,
} from '../project-automation-loader';
import { scheduleCreateToRow, schedulePatchToRow, scheduleToCamel } from '../../localDb/mapper';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths';

const workingDir = 'C:\\project';

// #11134 / unit: real loader + Scheduler updates + database mapper round trips.
// Existing coverage never changed a project definition after its first persistent
// run had bound a task. Cover both writers and an already-saved stale binding;
// a fresh declaration must clear it durably, without changing explicit heartbeats.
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
      // The runner writes this after the first persistent run.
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
          // Old releases already saved the new definition but retained its binding.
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

// #13669 / unit: one physical project reached through two spellings (a junction or
// symlinked app-data root) must stay one project. The reported symptom was a pending
// "import repository automations" prompt that never clears and a second schedule created
// under the alias path on confirmation.
describe('project automation working dir aliases', () => {
  it('keeps an aliased spelling on the same project instead of asking again', async () => {
    const real = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-alias-'));
    const alias = `${real}-alias`;
    try {
      const file = path.join(real, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const content = JSON.stringify({ version: 1, schedules: [projectConfig()] });
      await fs.writeFile(file, content);
      try {
        await fs.symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
      } catch (err) {
        // Creating symlinks can be denied to unprivileged Windows agents.
        if ((err as { code?: string }).code === 'EPERM') return;
        throw err;
      }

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

      // Discovery walks the alias spelling: it is the same project, not a new one.
      const discovery = await loader.reconcile(alias);
      expect(discovery.pendingImport).toBeUndefined();
      expect(discovery).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
      // Confirming from the alias must not add a second schedule for the same config.
      await loader.reconcile(alias, configHash);
      expect(rows.size).toBe(1);
      // ...and must not rewrite the spelling the row was created with.
      expect((await storage.list())[0].workingDir).toBe(real);
    } finally {
      await fs.rm(alias, { recursive: true, force: true });
      await fs.rm(real, { recursive: true, force: true });
    }
  });
});

// #10520 / unit: real loader and Scheduler CRUD, with in-memory disk/storage so
// an event-loop turn drains all work except the explicitly held model validation.
// Existing tests only rejected saves; they never interleaved successful creates
// or permanent project deletion with an unfinished create.
async function withConcurrentProject(
  run: (h: {
    dir: string;
    loader: ProjectAutomationLoader;
    stored: Map<string, Schedule>;
    validate: ReturnType<typeof vi.fn<(schedule: Schedule) => Promise<void>>>;
    setDeleted: () => void;
    files: Map<string, string>;
    fileKey: (file: string) => string;
  }) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-concurrency-'));
  const fileKey = (file: string) => process.platform === 'win32'
    ? path.resolve(file).toLowerCase() : path.resolve(file);
  const files = new Map([[fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS)),
    JSON.stringify({ version: 1, schedules: [projectConfig()] })]]);
  const stored = new Map<string, Schedule>();
  const validate = vi.fn<(schedule: Schedule) => Promise<void>>().mockResolvedValue();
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
  });
  let deleted = false;
  const loader = new ProjectAutomationLoader({
    scheduler,
    storage: storage as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
    getDb: () => ({
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
      insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
    }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
    logger: { warn: vi.fn() },
    getTeammateProjectState: async (folder: string) => fileKey(folder) === fileKey(dir)
      ? deleted ? 'deleted' as const : 'active' as const : null,
  });
  try {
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
    await run({ dir, loader, stored, validate, setDeleted: () => { deleted = true; }, files, fileKey });
  } finally {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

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
      // Another project can progress while this one's model validation waits.
      const otherDir = path.join(dir, 'other-project');
      await loader.upsertSchedule(otherDir, projectConfig());
      stored.set('user-schedule', { ...projectSchedule({ desktop: false, feishu: false }), id: 'user-schedule', workingDir: dir, source: 'user' });
      const queuedDiscovery = loader.reconcile(dir);
      const queuedSave = expect(loader.upsertSchedule(dir, projectConfig({ id: 'late' })))
        .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      setDeleted(); // The lifecycle deletes the profile before calling this cleanup entry.
      const deleting = loader.deleteProjectSchedules(dir);
      await new Promise<void>((resolve) => setImmediate(resolve));
      gate.release();
      await saving;
      await queuedSave;
      expect(await queuedDiscovery).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
      expect(await deleting).toBe(1);
      expect([...stored.values()].map((s) => s.id)).toEqual(['schedule-2', 'user-schedule']);
      // Even if folder cleanup has not finished, late writers cannot recreate it.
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
});

// #8237, unit: actual disk -> loader -> scheduler inputs. Existing reconciliation
// tests did not distinguish repository discovery from an explicit editor save.
// A valid file, with or without a hook, must create nothing before confirmation.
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
      const pause = vi.fn(async (id: string) => {
        const current = stored.find((s) => s.id === id);
        if (current) current.status = 'paused';
        return current!;
      });
      const loader = new ProjectAutomationLoader({
        scheduler: { create, update, pause, delete: remove } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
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

      // A direct editor save must not authorize a different file-defined change.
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

      // Missing or broken files cannot silently erase saved automations/history.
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

  // User decision (2026-11-08): a teammate's project is Cindy's own folder; its automations never ask for import.
  // PR #9314 review: only a real teammate project of this account; a repository whose path merely
  // looks like one (…/owners/x/bots/y/workspace) still asks.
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
        scheduler: { create, update: vi.fn(), delete: vi.fn() } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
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
    timezone: 'Asia/Shanghai',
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

// #8886 / unit: a project editor writes config, not the regular scheduler input.
// Existing reconciliation coverage omitted deadlines and could silently lose them.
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
  // PR #6832, unit: real file upsert/reconcile plus DB mappers. Existing provider
  // coverage did not distinguish a device-only edit or removal from no change.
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
        scheduler: { create, update, pause: async () => { if (saved) saved = { ...saved, status: 'paused' }; return saved!; }, delete: async () => { saved = undefined; } } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
        storage: { list: async () => saved ? [saved] : [] } as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: () => ({
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
          insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
        }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      const config = { ...projectConfig({ model: 'remote-model', providerId: 'remote-provider' }), agentDeviceId: 'studio' };
      // PR #9314 hand-over acceptance: a teammate arriving on a new computer read "no file" just
      // before its first save, and that cached read hid the new file from the restore right after.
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
      // 2026-11-16 / unit: disk opt-in survives editor reconstruction and a fresh loader read.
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
      // PR #9314 review: a teammate's own writes keep a file they cannot read instead of replacing it.
      const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.writeFile(file, '{"version":1,"schedules":[', 'utf8');
      await expect(loader.upsertSchedule(dir, config, { keepUnreadable: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await fs.readFile(file, 'utf8')).toBe('{"version":1,"schedules":[');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // PR #9904 review: a save rejected by model validation must not leave the rejected choice in schedules.json.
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

  // PR #9904 / unit: upsertSchedule must preserve later disk writes when validation rejects.
  // The previous test only covered immediate failures with no intervening writer.
  // Matrix: create/update x later save/remove/raw edit/file deletion; the original error
  // survives and neither rollback nor the read cache may resurrect the earlier snapshot.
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
            pause: async (id: string) => {
              const target = stored.find((s) => s.id === id);
              if (target) target.status = 'paused';
              return target!;
            },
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
        // Cache the pending write too: a skipped restoration must invalidate this read.
        await loader.loadProjectSchedules(dir);
        // Loader writes now wait behind validation; raw disk edits remain external.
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
      // File loading must not access the scheduler or database.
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

  // #11999 sibling write-exit audit (project automations), unit tier through ProjectAutomationLoader:
  // upsertSchedule and removeSchedule must re-check assertCurrent right before renaming schedules.json
  // and clean up temporary files on abort without calling scheduler create/delete.
  it('aborts upsertSchedule and removeSchedule right before rename on invalidation, cleaning temp files', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-guard-'));
    try {
      const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const replacementConfig = { ...projectConfig(), id: 'replacement-job', prompt: 'replacement prompt' };
      const initialJson = `${JSON.stringify({ version: 1, schedules: [replacementConfig] }, null, 2)}\n`;
      await fs.writeFile(file, initialJson, 'utf8');

      const create = vi.fn(async () => ({}));
      const del = vi.fn(async () => undefined);
      const loader = new ProjectAutomationLoader({
        scheduler: { create, update: vi.fn(), delete: del } as never,
        storage: { list: async () => [] } as never,
        getDb: () => ({}) as never,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });

      let valid = true;
      const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
      const realWriteFile = fs.writeFile.bind(fs);
      const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        const res = await realWriteFile(...args);
        valid = false;
        return res;
      });
      try {
        await expect(loader.upsertSchedule(
          dir,
          { ...projectConfig(), id: 'stale-job', prompt: 'stale prompt' },
          { keepUnreadable: true, assertCurrent },
        )).rejects.toThrow('COMPANION_CHANGED');

        valid = true;
        await expect(loader.removeSchedule(dir, 'replacement-job', { assertCurrent })).rejects.toThrow('COMPANION_CHANGED');
      } finally {
        writeSpy.mockRestore();
      }

      expect(await fs.readFile(file, 'utf8')).toBe(initialJson);
      expect((await fs.readdir(path.dirname(file))).filter(name => name.includes('.tmp.'))).toEqual([]);
      expect(create).not.toHaveBeenCalled();
      expect(del).not.toHaveBeenCalled();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // #11999 review (zqchris, 2026-12-02T01:15Z P1-2 & P1-3), unit tier through applyProjectAutomations + ProjectAutomationLoader:
  // (1) an automation that must arrive paused (cloud paused or foreign preRunHook) must pause an existing active
  //     schedule BEFORE updating or create a new schedule paused atomically, so an abort never leaves an updated
  //     definition active;
  // (2) an interrupted deletion that already stripped schedules.json must still locate and delete residual active
  //     scheduler records on replay.
  it('pauses before updating paused/foreign automations and cleans orphan scheduler records on tombstone replay', async () => {
    const { applyProjectAutomations } = await import('../../companion-cloud/project.js');
    const { createCompanionProjectIo } = await import('../../companion-cloud/projectHostCore.js');
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-replay-'));
    try {
      const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const existingCfg = { ...projectConfig(), id: 'foreign-hook-job', prompt: 'old prompt' };
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [existingCfg] }, null, 2)}\n`, 'utf8');

      const stored = new Map<string, { id: string; source: 'project'; workingDir: string; projectConfigId: string; status: 'active' | 'paused'; prompt: string; name: string; cronExpr: string; timezone: string; notify: { mode: string }; manual: boolean; recurring: boolean; persistentSession: boolean; silentWhenIdle: boolean; executionMode: 'agent'; workspaceKind: 'project' }>();
      stored.set('sched-1', {
        id: 'sched-1',
        source: 'project',
        workingDir: dir,
        projectConfigId: 'foreign-hook-job',
        status: 'active',
        prompt: 'old prompt',
        name: existingCfg.name,
        cronExpr: existingCfg.cronExpr,
        timezone: 'UTC',
        notify: { mode: 'always' },
        manual: false,
        recurring: true,
        persistentSession: false,
        silentWhenIdle: false,
        executionMode: 'agent',
        workspaceKind: 'project',
      });

      const events: string[] = [];
      let valid = true;
      const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
      const scheduler = {
        list: vi.fn(async () => [...stored.values()]),
        create: vi.fn(async (input: { projectConfigId?: string; prompt: string; initialPaused?: boolean }) => {
          events.push(`create:${input.projectConfigId}:paused=${input.initialPaused === true}`);
          const id = `sched-new-${stored.size + 1}`;
          stored.set(id, {
            id,
            source: 'project',
            workingDir: dir,
            projectConfigId: input.projectConfigId ?? '',
            status: input.initialPaused ? 'paused' : 'active',
            prompt: input.prompt,
            name: 'New',
            cronExpr: '0 9 * * *',
            timezone: 'UTC',
            notify: { mode: 'always' },
            manual: false,
            recurring: true,
            persistentSession: false,
            silentWhenIdle: false,
            executionMode: 'agent',
            workspaceKind: 'project',
          });
          return stored.get(id);
        }),
        update: vi.fn(async (id: string, patch: { prompt?: string }) => {
          const cur = stored.get(id)!;
          events.push(`update:${id}:status=${cur.status}`);
          if (patch.prompt !== undefined) cur.prompt = patch.prompt;
          // Invalidate right as update finishes to simulate mid-restore revocation.
          valid = false;
          return cur;
        }),
        pause: vi.fn(async (id: string) => {
          events.push(`pause:${id}`);
          stored.get(id)!.status = 'paused';
        }),
        resume: vi.fn(async (id: string) => {
          events.push(`resume:${id}`);
          stored.get(id)!.status = 'active';
        }),
        delete: vi.fn(async (id: string) => {
          events.push(`delete:${id}`);
          stored.delete(id);
        }),
      };
      const loader = new ProjectAutomationLoader({
        scheduler: scheduler as never,
        storage: { list: async () => [...stored.values()] } as never,
        getDb: () => ({}) as never,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      const io = createCompanionProjectIo({
        prepareProject: async () => dir,
        loader: () => loader as never,
        scheduler: () => scheduler as never,
      });

      // P1-2: update active automation with foreign preRunHook (must arrive paused); revoke right after update.
      const updatedCfg = {
        ...existingCfg,
        prompt: 'new foreign-hook prompt',
        preRunHook: { command: 'node foreign.mjs' },
      };
      await expect(applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io,
        assertCurrent,
        rows: [{ id: 'foreign-hook-job', value: { config: updatedCfg, paused: false, originDeviceId: 'laptop' } }],
      })).rejects.toThrow('COMPANION_CHANGED');
      // Schedule MUST already be paused BEFORE update ran, never active with updated definition!
      expect(stored.get('sched-1')?.status).toBe('paused');
      expect(events.indexOf('pause:sched-1')).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('pause:sched-1')).toBeLessThan(events.indexOf('update:sched-1:status=paused'));

      // Also verify brand-new paused automation is created paused atomically.
      valid = true;
      await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io,
        assertCurrent,
        rows: [{ id: 'paused-new', value: { config: { ...projectConfig(), id: 'paused-new' }, paused: true, originDeviceId: 'desk-1' } }],
      });
      expect(events).toContain('create:paused-new:paused=true');
      expect([...stored.values()].find(s => s.projectConfigId === 'paused-new')?.status).toBe('paused');

      // P1-3: simulate interrupted deletion where schedules.json already removed foreign-hook-job
      // while sched-1 still lingers in scheduler storage; tombstone replay must delete sched-1.
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [] }, null, 2)}\n`, 'utf8');
      valid = true;
      await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io,
        assertCurrent,
        rows: [{ id: 'foreign-hook-job', value: null }],
      });
      expect(stored.has('sched-1')).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // #11999 review (zqchris, 2026-12-02T01:58Z P1-1 / P1-2 / P1-3), unit tier through real Scheduler +
  // ProjectAutomationLoader + createCompanionProjectIo + applyProjectAutomations:
  // (1) symlink alias pause-only update must match the physical-path schedule and pause it, and missing
  //     scheduler rows must not silently succeed as paused;
  // (2) renewing an expired recurring schedule with paused: true or foreign preRunHook must never
  //     reactivate to 'active' through the real Scheduler engine;
  // (3) interrupting tombstone deletion before schedules.json rename followed by teammate project reconcile
  //     must never recreate/activate the deleted schedule, and replay must finish cleanup.
  it('handles symlink alias pause-only, expired recurring renewal while paused, and reconcile during interrupted delete', async () => {
    const { applyProjectAutomations } = await import('../../companion-cloud/project.js');
    const { createCompanionProjectIo } = await import('../../companion-cloud/projectHostCore.js');
    const root = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-sched-p1-'));
    const realDir = path.join(root, 'real-project');
    const aliasDir = path.join(root, 'alias-project');
    await fs.mkdir(realDir, { recursive: true });
    await fs.symlink(realDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');

    let now = Date.UTC(2026, 5, 1, 9, 0, 0);
    type Row = Parameters<typeof scheduleToCamel>[0];
    const rows = new Map<string, Row>();
    const fire = vi.fn();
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
      delete: async (id: string) => {
        rows.delete(id);
      },
    };
    const scheduler = new Scheduler({
      storage: storage as ScheduleStorage,
      runner: { fire },
      clock: { now: () => now },
    });
    const loader = new ProjectAutomationLoader({
      scheduler,
      storage: storage as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
      getDb: () => ({
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
      }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
      logger: { warn: vi.fn(), debug: vi.fn() },
      getTeammateProjectState: async () => 'active',
    });
    const ioViaAlias = createCompanionProjectIo({
      prepareProject: async () => aliasDir,
      loader: () => loader,
      scheduler: () => scheduler,
    });

    try {
      // --- P1-1: symlink alias pause-only change + missing scheduler record ---
      const pauseOnlyCfg = projectConfig({ id: 'alias-pause-job', intervalMs: 60_000 });
      await loader.upsertSchedule(realDir, pauseOnlyCfg);
      const [initialAliasRow] = (await storage.list()).filter(s => s.projectConfigId === 'alias-pause-job');
      expect(initialAliasRow?.status).toBe('active');
      expect(initialAliasRow?.workingDir).toBe(realDir);

      const pauseSpy = vi.spyOn(scheduler, 'pause');
      await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: ioViaAlias,
        assertCurrent: () => undefined,
        rows: [{ id: 'alias-pause-job', value: { config: pauseOnlyCfg, paused: true, originDeviceId: 'desk-1' } }],
      });
      expect(pauseSpy).toHaveBeenCalledWith(initialAliasRow!.id);
      expect((await storage.get(initialAliasRow!.id))?.status).toBe('paused');

      // Missing scheduler record (config in schedules.json only) must be created paused, not silently ignored.
      const file = path.join(realDir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      const orphanCfg = projectConfig({ id: 'missing-row-job', intervalMs: 60_000 });
      const existingFile = JSON.parse(await fs.readFile(file, 'utf8')) as { version: 1; schedules: ProjectScheduleConfig[] };
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [...existingFile.schedules, orphanCfg] }, null, 2)}\n`, 'utf8');
      await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: ioViaAlias,
        assertCurrent: () => undefined,
        rows: [{ id: 'missing-row-job', value: { config: orphanCfg, paused: true, originDeviceId: 'desk-1' } }],
      });
      const createdOrphan = (await storage.list()).find(s => s.projectConfigId === 'missing-row-job');
      expect(createdOrphan?.status).toBe('paused');
      await expect(ioViaAlias.setAutomationPaused(aliasDir, 'no-such-job', true, () => undefined))
        .rejects.toThrow('AUTOMATION_NOT_FOUND');

      // --- P1-2: expired recurring schedule renewed with paused: true / foreign preRunHook ---
      const expiredCfg = projectConfig({
        id: 'expired-renew-job',
        recurring: true,
        intervalMs: 60_000,
        expireAt: now - 10_000,
      });
      await loader.upsertSchedule(realDir, expiredCfg);
      const expiredRow = (await storage.list()).find(s => s.projectConfigId === 'expired-renew-job')!;
      expect(expiredRow.status).toBe('expired');

      const seenStatuses: Schedule['status'][] = [];
      const realUpdate = storage.update.bind(storage);
      const updateSpy = vi.spyOn(storage, 'update').mockImplementation(async (id, patch) => {
        const res = await realUpdate(id, patch);
        if (id === expiredRow.id && res) seenStatuses.push(res.status);
        return res;
      });
      try {
        const renewedForeignCfg = {
          ...expiredCfg,
          expireAt: now + 3_600_000,
          preRunHook: { command: 'node other-device-check.mjs' },
        };
        await applyProjectAutomations({
          botId: 'bot-1',
          selfDeviceId: 'desk-1',
          io: ioViaAlias,
          assertCurrent: () => undefined,
          rows: [{
            id: 'expired-renew-job',
            value: { config: renewedForeignCfg, paused: false, originDeviceId: 'laptop-2' },
          }],
        });
      } finally {
        updateSpy.mockRestore();
      }
      expect(seenStatuses).not.toContain('active');
      const afterRenew = await storage.get(expiredRow.id);
      expect(afterRenew?.status).toBe('paused');
      expect(afterRenew?.nextFireAt).toBeUndefined();
      now += 120_000;
      await scheduler.tick();
      expect(fire).not.toHaveBeenCalled();

      // --- P1-3: delete interrupted before schedules.json rename -> teammate reconcile -> replay delete ---
      const deleteCfg = projectConfig({ id: 'delete-race-job', intervalMs: 60_000 });
      await loader.upsertSchedule(realDir, deleteCfg);
      const deleteRow = (await storage.list()).find(s => s.projectConfigId === 'delete-race-job')!;
      expect(deleteRow.status).toBe('active');

      let valid = true;
      const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
      const realWriteFile = fs.writeFile.bind(fs);
      const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        const res = await realWriteFile(...args);
        valid = false;
        return res;
      });
      try {
        await expect(applyProjectAutomations({
          botId: 'bot-1',
          selfDeviceId: 'desk-1',
          io: ioViaAlias,
          assertCurrent,
          rows: [{ id: 'delete-race-job', value: null }],
        })).rejects.toThrow('COMPANION_CHANGED');
      } finally {
        writeSpy.mockRestore();
      }

      // Teammate project auto-sync runs while schedules.json still holds delete-race-job.
      const rec = await loader.reconcile(realDir);
      expect(rec.inserted).toBe(0);
      const afterReconcile = (await storage.list()).filter(s => s.projectConfigId === 'delete-race-job');
      expect(afterReconcile.every(s => s.status !== 'active')).toBe(true);

      // Replay tombstone delete finishes removing both schedules.json entry and scheduler row.
      valid = true;
      await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: ioViaAlias,
        assertCurrent,
        rows: [{ id: 'delete-race-job', value: null }],
      });
      expect((await storage.list()).filter(s => s.projectConfigId === 'delete-race-job')).toHaveLength(0);
      const finalFile = JSON.parse(await fs.readFile(file, 'utf8')) as { version: 1; schedules: ProjectScheduleConfig[] };
      expect(finalFile.schedules.some(s => s.id === 'delete-race-job')).toBe(false);

      // Subcase 3b: delete interrupted AFTER schedules.json rename and BEFORE scheduler.delete ->
      // scheduler row is already paused and subsequent reconcile deletes it cleanly.
      const deleteAfterFileCfg = projectConfig({ id: 'delete-after-file-job', intervalMs: 60_000 });
      await loader.upsertSchedule(realDir, deleteAfterFileCfg);
      const realRename = fs.rename.bind(fs);
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
        const res = await realRename(...args);
        valid = false;
        return res;
      });
      try {
        await expect(applyProjectAutomations({
          botId: 'bot-1',
          selfDeviceId: 'desk-1',
          io: ioViaAlias,
          assertCurrent,
          rows: [{ id: 'delete-after-file-job', value: null }],
        })).rejects.toThrow('COMPANION_CHANGED');
      } finally {
        renameSpy.mockRestore();
      }
      const leftover = (await storage.list()).filter(s => s.projectConfigId === 'delete-after-file-job');
      expect(leftover).toHaveLength(1);
      expect(leftover[0]?.status).toBe('paused');
      const recAfterFile = await loader.reconcile(realDir);
      expect(recAfterFile.deleted).toBe(1);
      expect((await storage.list()).filter(s => s.projectConfigId === 'delete-after-file-job')).toHaveLength(0);
    } finally {
      await scheduler.stop();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // #11999 review (zqchris, 2026-12-02T02:36Z P1-1 & P1-2), unit tier through real Scheduler +
  // ProjectAutomationLoader + createCompanionProjectIo + applyProjectAutomations + persisted guard file:
  // (1) P1-1a: missing scheduler row + delete interrupted before schedules.json rename -> reconcile
  //     (in-process and after restart) must not import it as active -> tombstone replay cleans file & guard;
  // (2) P1-1b: transient I/O error re-reading schedules.json during delete -> paused row & guard stay
  //     intact and retryable error is thrown -> once readable, reconcile does not activate -> replay cleans;
  // (3) P1-2: missing scheduler row + invalid cloud definition -> local schedules.json kept for repair
  //     and reconcile (in-process and after restart) does not activate -> valid definition clears block;
  // (4) Guard file resilience: corrupted guard file fails closed without creating active rows and is never
  //     overwritten; concurrent cross-loader writes preserve both project guard entries under lock.
  it('persists pending-delete and restore-blocked guards across reconcile, restart, transient read errors, corruption, and concurrency', async () => {
    const { applyProjectAutomations } = await import('../../companion-cloud/project.js');
    const { createCompanionProjectIo } = await import('../../companion-cloud/projectHostCore.js');
    const root = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-guards-p1-'));
    const projectDir = path.join(root, 'teammate-project');
    const otherProjectDir = path.join(root, 'other-project');
    const guardFile = path.join(root, 'owners', 'owner-1', 'project-automation-guards.json');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(otherProjectDir, { recursive: true });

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
      delete: async (id: string) => {
        rows.delete(id);
      },
    };
    const scheduler = new Scheduler({
      storage: storage as ScheduleStorage,
      runner: { fire: vi.fn() },
    });
    const makeLoader = () => new ProjectAutomationLoader({
      scheduler,
      storage: storage as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
      getDb: () => ({
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
      }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
      logger: { warn: vi.fn(), debug: vi.fn() },
      getTeammateProjectState: async () => 'active',
      guardState: { filePath: () => guardFile },
    });
    const makeIo = (loader: ProjectAutomationLoader) => createCompanionProjectIo({
      prepareProject: async () => projectDir,
      loader: () => loader,
      scheduler: () => scheduler,
    });

    const file = path.join(projectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    await fs.mkdir(path.dirname(file), { recursive: true });

    try {
      // --- P1-1a: missing scheduler row + delete interrupted before schedules.json rename ---
      const missingRowCfg = projectConfig({ id: 'missing-row-delete', intervalMs: 60_000 });
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [missingRowCfg] }, null, 2)}\n`, 'utf8');

      const loader1 = makeLoader();
      let valid = true;
      const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
      const realWriteFile = fs.writeFile.bind(fs);
      const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
        const res = await realWriteFile(...args);
        valid = false;
        return res;
      });
      try {
        await expect(applyProjectAutomations({
          botId: 'bot-1',
          selfDeviceId: 'desk-1',
          io: makeIo(loader1),
          assertCurrent,
          rows: [{ id: 'missing-row-delete', value: null }],
        })).rejects.toThrow('COMPANION_CHANGED');
      } finally {
        writeSpy.mockRestore();
      }

      // Same-process reconcile and post-restart reconcile must both skip importing missing-row-delete.
      expect((await loader1.reconcile(projectDir)).inserted).toBe(0);
      expect((await storage.list()).filter(s => s.projectConfigId === 'missing-row-delete')).toHaveLength(0);
      const restartedAfterDeleteInterrupt = makeLoader();
      expect((await restartedAfterDeleteInterrupt.reconcile(projectDir)).inserted).toBe(0);
      expect((await storage.list()).filter(s => s.projectConfigId === 'missing-row-delete')).toHaveLength(0);

      // Tombstone replay removes the entry from schedules.json and cleans up the guard file.
      valid = true;
      await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: makeIo(restartedAfterDeleteInterrupt),
        assertCurrent,
        rows: [{ id: 'missing-row-delete', value: null }],
      });
      expect((JSON.parse(await fs.readFile(file, 'utf8')) as { schedules: ProjectScheduleConfig[] }).schedules).toEqual([]);
      await expect(fs.access(guardFile)).rejects.toThrow();

      // --- P1-1b: transient I/O error re-reading schedules.json during delete ---
      const ioErrCfg = projectConfig({ id: 'transient-read-err-delete', intervalMs: 60_000 });
      await loader1.upsertSchedule(projectDir, ioErrCfg);
      const ioErrRow = (await storage.list()).find(s => s.projectConfigId === 'transient-read-err-delete')!;
      expect(ioErrRow.status).toBe('active');

      const realReadFile = fs.readFile.bind(fs);
      const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(async (target, ...rest) => {
        if (String(target) === file) {
          throw Object.assign(new Error('transient disk busy'), { code: 'EIO' });
        }
        return realReadFile(target, ...(rest as [BufferEncoding]));
      });
      try {
        await expect(loader1.removeSchedule(projectDir, 'transient-read-err-delete')).rejects.toThrow('transient disk busy');
      } finally {
        readSpy.mockRestore();
      }
      // Paused row MUST remain in scheduler storage (never deleted on read failure).
      const afterReadErr = await storage.get(ioErrRow.id);
      expect(afterReadErr?.status).toBe('paused');

      // Once file is readable again, reconcile (even after restart) must not reactivate it.
      const restartedAfterReadErr = makeLoader();
      expect((await restartedAfterReadErr.reconcile(projectDir)).inserted).toBe(0);
      expect((await storage.get(ioErrRow.id))?.status).toBe('paused');

      // Tombstone replay finishes cleanup of file, scheduler row, and guard.
      await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: makeIo(restartedAfterReadErr),
        assertCurrent: () => undefined,
        rows: [{ id: 'transient-read-err-delete', value: null }],
      });
      expect((await storage.list()).filter(s => s.projectConfigId === 'transient-read-err-delete')).toHaveLength(0);
      expect((JSON.parse(await fs.readFile(file, 'utf8')) as { schedules: ProjectScheduleConfig[] }).schedules).toEqual([]);
      await expect(fs.access(guardFile)).rejects.toThrow();

      // --- P1-2: missing scheduler row + invalid cloud definition -> reconcile stays blocked until valid ---
      const staleLocalCfg = projectConfig({ id: 'unrestored-local-job', prompt: 'old local prompt', intervalMs: 60_000 });
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [staleLocalCfg] }, null, 2)}\n`, 'utf8');
      const issues = await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: makeIo(loader1),
        assertCurrent: () => undefined,
        rows: [{ id: 'unrestored-local-job', value: { config: { id: 'unrestored-local-job', name: 'Broken', prompt: 'x' }, paused: false } }],
      });
      expect(issues.get('unrestored-local-job')).toBe('configuration');
      // Local definition is kept in schedules.json for repair, and reconcile must NOT create an active schedule.
      expect((JSON.parse(await fs.readFile(file, 'utf8')) as { schedules: ProjectScheduleConfig[] }).schedules)
        .toEqual([staleLocalCfg]);
      expect((await loader1.reconcile(projectDir)).inserted).toBe(0);
      expect((await storage.list()).filter(s => s.projectConfigId === 'unrestored-local-job')).toHaveLength(0);
      const restartedAfterBlock = makeLoader();
      expect((await restartedAfterBlock.reconcile(projectDir)).inserted).toBe(0);
      expect((await storage.list()).filter(s => s.projectConfigId === 'unrestored-local-job')).toHaveLength(0);

      // Arriving valid cloud definition clears restoreBlocked and restores cleanly.
      const validCloudCfg = { ...staleLocalCfg, prompt: 'fixed cloud prompt' };
      const afterFixedIssues = await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: makeIo(restartedAfterBlock),
        assertCurrent: () => undefined,
        rows: [{ id: 'unrestored-local-job', value: { config: validCloudCfg, paused: false, originDeviceId: 'desk-1' } }],
      });
      expect(afterFixedIssues.size).toBe(0);
      const restoredRow = (await storage.list()).find(s => s.projectConfigId === 'unrestored-local-job');
      expect(restoredRow?.status).toBe('active');
      expect(restoredRow?.prompt).toBe('fixed cloud prompt');
      await expect(fs.access(guardFile)).rejects.toThrow();

      // --- Concurrent cross-loader writes under cross-process lock preserve both entries ---
      const loaderA = makeLoader();
      const loaderB = makeLoader();
      await Promise.all([
        loaderA.blockSchedule(projectDir, 'concurrent-a'),
        loaderB.blockSchedule(otherProjectDir, 'concurrent-b'),
      ]);
      const guardJson = JSON.parse(await fs.readFile(guardFile, 'utf8')) as {
        version: number;
        projects: Record<string, { restoreBlocked?: string[] }>;
      };
      expect(guardJson.version).toBe(1);
      expect(Object.values(guardJson.projects).flatMap(p => p.restoreBlocked ?? []).sort())
        .toEqual(['concurrent-a', 'concurrent-b']);

      // --- Corrupted guard file: fail closed on reconcile and refuse overwrite on mutation ---
      const corruptText = '{"version":1,"projects":broken';
      await fs.writeFile(guardFile, corruptText, 'utf8');
      const unimportedCfg = projectConfig({ id: 'corrupt-guard-job', intervalMs: 60_000 });
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [unimportedCfg] }, null, 2)}\n`, 'utf8');
      const corruptReconcile = await makeLoader().reconcile(projectDir);
      expect(corruptReconcile.inserted).toBe(0);
      expect((await storage.list()).filter(s => s.projectConfigId === 'corrupt-guard-job')).toHaveLength(0);
      await expect(makeLoader().removeSchedule(projectDir, 'corrupt-guard-job')).rejects.toThrow();
      expect(await fs.readFile(guardFile, 'utf8')).toBe(corruptText);
    } finally {
      await scheduler.stop();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // #11999 review (zqchris, 2026-12-02T12:56Z P1-1 / P1-2 / P1-3 / P2-4), unit tier through real Scheduler +
  // ProjectAutomationLoader + createCompanionProjectIo + applyProjectAutomations + withProjectAutomationGuard:
  // (1) P1-1: concurrent reconcile on loader A vs removeSchedule/blockSchedule on loader B for the same
  //     physical project must serialize across instances and never leave an active schedule;
  // (2) P1-2: invalid cloud definition while local schedules.json is temporarily missing must still record
  //     restoreBlocked and pause any lingering active scheduler row for that physical project + id;
  // (3) P1-3: aborting after guard persist and before scheduler.pause -> restart must block actual dispatch
  //     before reconcile and reconcile must converge the still-active guarded row to paused;
  // (4) P2-4: restoring the identical valid definition after a restore failure must re-validate and clear
  //     restoreBlocked so a later reconcile can import if the row is missing.
  it('serializes dual loaders, blocks invalid cloud defs with missing file, prevents restart dispatch on pre-pause abort, and clears block on identical valid restore', async () => {
    const { applyProjectAutomations } = await import('../../companion-cloud/project.js');
    const { createCompanionProjectIo } = await import('../../companion-cloud/projectHostCore.js');
    const root = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-guards-r2-'));
    const projectDir = path.join(root, 'teammate-project');
    const guardFile = path.join(root, 'owners', 'owner-1', 'project-automation-guards.json');
    await fs.mkdir(projectDir, { recursive: true });
    const file = path.join(projectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    await fs.mkdir(path.dirname(file), { recursive: true });

    let now = Date.UTC(2026, 5, 1, 9, 0, 0);
    type Row = Parameters<typeof scheduleToCamel>[0];
    const rows = new Map<string, Row>();
    const runs = new Map<string, ScheduleRun>();
    const claimedIds: string[] = [];
    const fireSpy = vi.fn(async () => ({ sessionId: 'sess-1' }));
    const storage = {
      list: async () => [...rows.values()].map(scheduleToCamel),
      listActive: async () => [...rows.values()].map(scheduleToCamel).filter(s => s.status === 'active'),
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
      delete: async (id: string) => {
        rows.delete(id);
      },
      claimDueFire: async (id: string, expectedNextFireAt: number, expectedUpdatedAt?: number) => {
        if (!rows.has(id)) return null;
        const current = scheduleToCamel(rows.get(id)!);
        if (current.status !== 'active' || current.nextFireAt !== expectedNextFireAt
          || (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt)) {
          return null;
        }
        rows.set(id, { ...rows.get(id)!, ...schedulePatchToRow({ nextFireAt: undefined }) });
        claimedIds.push(id);
        return scheduleToCamel(rows.get(id)!);
      },
      insertRun: async (run: ScheduleRun) => {
        runs.set(run.id, { ...run });
        return { ...run };
      },
      updateRun: async (id: string, patch: Partial<ScheduleRun>) => {
        const cur = runs.get(id);
        if (!cur) return null;
        const next = { ...cur, ...patch };
        runs.set(id, next);
        return { ...next };
      },
      deleteRun: async (id: string) => {
        const cur = runs.get(id) ?? null;
        runs.delete(id);
        return cur;
      },
      listRuns: async (scheduleId: string) => [...runs.values()].filter(r => r.scheduleId === scheduleId),
      markStaleRunningRunsInterrupted: async () => [],
      touchRunHeartbeats: async () => undefined,
      deleteOrphanRuns: async () => 0,
      hasSuccessfulRunSince: async () => false,
    };
    const scheduler = new Scheduler({
      storage: storage as unknown as ScheduleStorage,
      runner: { fire: fireSpy },
      clock: { now: () => now },
    });
    const makeLoader = (validateSchedule?: ConstructorParameters<typeof ProjectAutomationLoader>[0]['validateSchedule']) =>
      new ProjectAutomationLoader({
        scheduler,
        storage: storage as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: () => ({
          select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
          insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
        }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
        logger: { warn: vi.fn(), debug: vi.fn() },
        getTeammateProjectState: async () => 'active',
        guardState: { filePath: () => guardFile },
        ...(validateSchedule ? { validateSchedule } : {}),
      });
    const makeIo = (loader: ProjectAutomationLoader) => createCompanionProjectIo({
      prepareProject: async () => projectDir,
      loader: () => loader,
      scheduler: () => scheduler,
    });

    try {
      // --- P1-1: dual-loader concurrent reconcile vs removeSchedule and blockSchedule ---
      const cfgDel = projectConfig({ id: 'dual-delete-job', intervalMs: 60_000 });
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [cfgDel] }, null, 2)}\n`, 'utf8');
      const gateDel = deferredValidation();
      const loaderA1 = makeLoader(gateDel.validate);
      const loaderB1 = makeLoader();
      const recA1 = loaderA1.reconcile(projectDir);
      await gateDel.started;
      let remB1FinishedBeforeRelease = false;
      const remB1 = loaderB1.removeSchedule(projectDir, 'dual-delete-job').then((r) => {
        remB1FinishedBeforeRelease = true;
        return r;
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(remB1FinishedBeforeRelease).toBe(false);
      gateDel.release();
      await Promise.all([recA1, remB1]);
      expect((await storage.list()).filter(s => s.projectConfigId === 'dual-delete-job')).toHaveLength(0);
      expect((JSON.parse(await fs.readFile(file, 'utf8')) as { schedules: ProjectScheduleConfig[] }).schedules).toEqual([]);

      const cfgBlk = projectConfig({ id: 'dual-block-job', intervalMs: 60_000 });
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [cfgBlk] }, null, 2)}\n`, 'utf8');
      const gateBlk = deferredValidation();
      const loaderA2 = makeLoader(gateBlk.validate);
      const loaderB2 = makeLoader();
      const recA2 = loaderA2.reconcile(projectDir);
      await gateBlk.started;
      let blkB2FinishedBeforeRelease = false;
      const blkB2 = loaderB2.blockSchedule(projectDir, 'dual-block-job').then(() => {
        blkB2FinishedBeforeRelease = true;
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(blkB2FinishedBeforeRelease).toBe(false);
      gateBlk.release();
      await Promise.all([recA2, blkB2]);
      const afterDualBlk = (await storage.list()).filter(s => s.projectConfigId === 'dual-block-job');
      expect(afterDualBlk.every(s => s.status !== 'active')).toBe(true);
      await loaderB2.removeSchedule(projectDir, 'dual-block-job');

      // --- P1-2: missing schedules.json + invalid cloud definition pauses active row & blocks future reconcile ---
      const loader2 = makeLoader();
      const missingFileCfg = projectConfig({ id: 'missing-file-invalid', intervalMs: 60_000 });
      await loader2.upsertSchedule(projectDir, missingFileCfg);
      const activeRow = (await storage.list()).find(s => s.projectConfigId === 'missing-file-invalid')!;
      expect(activeRow.status).toBe('active');
      await fs.rm(file, { force: true });

      const missingFileIssues = await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: makeIo(loader2),
        assertCurrent: () => undefined,
        rows: [{ id: 'missing-file-invalid', value: { config: { id: 'missing-file-invalid', name: 'Bad', prompt: 'x' }, paused: false } }],
      });
      expect(missingFileIssues.get('missing-file-invalid')).toBe('configuration');
      expect((await storage.get(activeRow.id))?.status).toBe('paused');
      // Even if scheduler row is lost and old schedules.json returns, reconcile stays blocked.
      await storage.delete(activeRow.id);
      await fs.writeFile(file, `${JSON.stringify({ version: 1, schedules: [missingFileCfg] }, null, 2)}\n`, 'utf8');
      expect((await makeLoader().reconcile(projectDir)).inserted).toBe(0);
      expect((await storage.list()).filter(s => s.projectConfigId === 'missing-file-invalid')).toHaveLength(0);
      await loader2.removeSchedule(projectDir, 'missing-file-invalid');

      // --- P1-3: guard persisted, aborted before scheduler.pause -> restart blocks dispatch & reconcile converges ---
      const prePauseCfg = projectConfig({ id: 'pre-pause-abort-job', intervalMs: 60_000 });
      await loader2.upsertSchedule(projectDir, prePauseCfg);
      const prePauseRow = (await storage.list()).find(s => s.projectConfigId === 'pre-pause-abort-job')!;
      expect(prePauseRow.status).toBe('active');

      let valid = true;
      const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
      // Invalidate right after guard file is written, before blockSchedule reaches scheduler.pause.
      const realList = storage.list.bind(storage);
      const listSpy = vi.spyOn(storage, 'list').mockImplementationOnce(async () => {
        valid = false;
        return realList();
      });
      try {
        await expect(loader2.blockSchedule(projectDir, 'pre-pause-abort-job', { assertCurrent }))
          .rejects.toThrow('COMPANION_CHANGED');
      } finally {
        listSpy.mockRestore();
      }
      // Guard is persisted while SQLite row is still 'active'.
      expect((await storage.get(prePauseRow.id))?.status).toBe('active');

      // Positive control: an unguarded project schedule alongside the guarded one must still dispatch.
      const unguardedCfg = projectConfig({ id: 'unguarded-control-job', intervalMs: 60_000 });
      await loader2.upsertSchedule(projectDir, unguardedCfg, { paused: false });
      const unguardedRow = (await storage.list()).find(s => s.projectConfigId === 'unguarded-control-job')!;
      expect(unguardedRow.status).toBe('active');

      // Restart with guarded runner: tick BEFORE reconcile must claim both due schedules,
      // block the guarded one inside withProjectAutomationGuard, and still dispatch the unguarded control!
      const { createProjectAutomationGuardStore, withProjectAutomationGuard } = await import('../projectAutomationGuards.js');
      const restartedGuardStore = createProjectAutomationGuardStore({ filePath: () => guardFile });
      const guardEvents: Array<{ configId?: string; reason: string }> = [];
      const firedConfigIds: Array<string | undefined> = [];
      const restartedFireSpy = vi.fn(async (schedule: Schedule) => {
        firedConfigIds.push(schedule.projectConfigId);
        return { sessionId: `sess-${schedule.projectConfigId}` };
      });
      const restartedScheduler = new Scheduler({
        storage: storage as unknown as ScheduleStorage,
        runner: withProjectAutomationGuard(
          { fire: restartedFireSpy },
          restartedGuardStore,
          (schedule, reason) => { guardEvents.push({ configId: schedule.projectConfigId, reason }); },
        ),
        clock: { now: () => now },
      });
      try {
        claimedIds.length = 0;
        await restartedScheduler.start();
        now += 120_000;
        await restartedScheduler.tick();
        // Both due schedules must actually be claimed by Scheduler (not swallowed by a claim error).
        expect(claimedIds).toContain(prePauseRow.id);
        expect(claimedIds).toContain(unguardedRow.id);
        // Guard branch intercepted the blocked schedule while positive control dispatched normally.
        expect(guardEvents).toContainEqual({ configId: 'pre-pause-abort-job', reason: 'restore-blocked' });
        expect(firedConfigIds).toEqual(['unguarded-control-job']);

        // Reconcile on restarted loader must converge the still-active guarded row to paused.
        const restartedLoader = new ProjectAutomationLoader({
          scheduler: restartedScheduler,
          storage: storage as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
          getDb: () => ({
            select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
            insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
          }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
          logger: { warn: vi.fn(), debug: vi.fn() },
          getTeammateProjectState: async () => 'active',
          guardState: { filePath: () => guardFile },
        });
        await restartedLoader.reconcile(projectDir);
        expect((await storage.get(prePauseRow.id))?.status).toBe('paused');
        await restartedLoader.removeSchedule(projectDir, 'pre-pause-abort-job');
        await restartedLoader.removeSchedule(projectDir, 'unguarded-control-job');
      } finally {
        await restartedScheduler.stop();
      }

      // --- P2-4: identical valid cloud definition after restore failure clears restoreBlocked ---
      const sameValidCfg = projectConfig({ id: 'same-valid-clear', intervalMs: 60_000 });
      await loader2.upsertSchedule(projectDir, sameValidCfg, { paused: true });
      const pausedRow = (await storage.list()).find(s => s.projectConfigId === 'same-valid-clear')!;
      expect(pausedRow.status).toBe('paused');

      // Fail once with invalid definition -> persists restoreBlocked.
      const failIssues = await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: makeIo(loader2),
        assertCurrent: () => undefined,
        rows: [{ id: 'same-valid-clear', value: { config: { id: 'same-valid-clear', name: 'Bad', prompt: 'x' }, paused: true } }],
      });
      expect(failIssues.get('same-valid-clear')).toBe('configuration');

      // Arrive with identical valid definition + paused: true -> must validate, keep paused, and clear guard.
      const okIssues = await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: makeIo(loader2),
        assertCurrent: () => undefined,
        rows: [{ id: 'same-valid-clear', value: { config: sameValidCfg, paused: true, originDeviceId: 'desk-1' } }],
      });
      expect(okIssues.size).toBe(0);
      expect((await storage.get(pausedRow.id))?.status).toBe('paused');
      await expect(fs.access(guardFile)).rejects.toThrow();

      // Deleting the scheduler row and reconciling now imports cleanly because the block was cleared.
      await storage.delete(pausedRow.id);
      expect((await makeLoader().reconcile(projectDir)).inserted).toBe(1);
    } finally {
      await scheduler.stop();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // 2026-12-02 review (#11999 14:24Z) P1-2, integration (real Scheduler + claimDueFire storage + guard file):
  // When the persisted guard file is temporarily unreadable (corrupt JSON, no backup), an unguarded
  // one-shot project schedule must fail closed WITHOUT consuming its single execution (defer/retry,
  // not skipped -> expired), and once the guard file becomes readable again it must dispatch exactly once.
  it('defers an unguarded one-shot schedule while the guard file is unreadable and executes it once after recovery', async () => {
    const { createProjectAutomationGuardStore, withProjectAutomationGuard } = await import('../projectAutomationGuards.js');
    const root = await fs.mkdtemp(path.join(tmpdir(), 'cindy-guard-unreadable-oneshot-'));
    const projectDir = path.join(root, 'project');
    const guardFile = path.join(root, 'owners', 'owner-1', 'project-automation-guards.json');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(path.dirname(guardFile), { recursive: true });

    let now = Date.UTC(2026, 5, 1, 9, 0, 0);
    type Row = Parameters<typeof scheduleToCamel>[0];
    const rows = new Map<string, Row>();
    const runs = new Map<string, ScheduleRun>();
    const claimedIds: string[] = [];
    const storage = {
      list: async () => [...rows.values()].map(scheduleToCamel),
      listActive: async () => [...rows.values()].map(scheduleToCamel).filter(s => s.status === 'active'),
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
      delete: async (id: string) => { rows.delete(id); },
      claimDueFire: async (id: string, expectedNextFireAt: number, expectedUpdatedAt?: number) => {
        if (!rows.has(id)) return null;
        const current = scheduleToCamel(rows.get(id)!);
        if (current.status !== 'active' || current.nextFireAt !== expectedNextFireAt
          || (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt)) return null;
        rows.set(id, { ...rows.get(id)!, ...schedulePatchToRow({ nextFireAt: undefined }) });
        claimedIds.push(id);
        return scheduleToCamel(rows.get(id)!);
      },
      insertRun: async (run: ScheduleRun) => { runs.set(run.id, { ...run }); return { ...run }; },
      updateRun: async (id: string, patch: Partial<ScheduleRun>) => {
        const cur = runs.get(id);
        if (!cur) return null;
        const next = { ...cur, ...patch };
        runs.set(id, next);
        return { ...next };
      },
      deleteRun: async (id: string) => { const cur = runs.get(id) ?? null; runs.delete(id); return cur; },
      listRuns: async (scheduleId: string) => [...runs.values()].filter(r => r.scheduleId === scheduleId),
      markStaleRunningRunsInterrupted: async () => [],
      touchRunHeartbeats: async () => undefined,
      deleteOrphanRuns: async () => 0,
      hasSuccessfulRunSince: async () => false,
    };

    const guardStore = createProjectAutomationGuardStore({ filePath: () => guardFile });
    const guardReasons: string[] = [];
    const fireSpy = vi.fn(async () => ({ sessionId: 'sess-oneshot' }));
    const scheduler = new Scheduler({
      storage: storage as unknown as ScheduleStorage,
      runner: withProjectAutomationGuard({ fire: fireSpy }, guardStore, (_schedule, reason) => {
        guardReasons.push(reason);
      }),
      clock: { now: () => now },
    });

    try {
      await scheduler.start();
      const oneShotInput: ProjectCreateScheduleInput = {
        name: 'One-shot project task',
        prompt: 'Run once',
        kind: 'cron',
        agentKind: 'claude-code',
        useWorktree: false,
        recurring: false,
        cronExpr: '1 9 1 6 *',
        timezone: 'UTC',
        notify: { desktop: false, feishu: false },
        source: 'project',
        workingDir: projectDir,
        projectConfigId: 'one-shot-job',
      };
      const oneShot = await scheduler.create(oneShotInput);
      const dueAt = oneShot.nextFireAt!;
      // Corrupt guard file (no backup) before the one-shot fires.
      await fs.writeFile(guardFile, '{not valid json', 'utf8');

      now = dueAt + 1_000;
      await scheduler.tick();

      expect(claimedIds).toEqual([oneShot.id]);
      expect(guardReasons).toEqual(['unreadable']);
      expect(fireSpy).not.toHaveBeenCalled();
      // Must stay active (deferred), NOT consumed as skipped -> expired, and leave no skipped run behind.
      const deferredRow = await storage.get(oneShot.id);
      expect(deferredRow?.status).toBe('active');
      expect(deferredRow?.nextFireAt).toBeGreaterThan(now);
      expect(await storage.listRuns(oneShot.id)).toEqual([]);

      // Restore readable guard file (empty / no guards) and advance to deferred retry time.
      await fs.rm(guardFile, { force: true });
      now = deferredRow!.nextFireAt! + 1_000;
      await scheduler.tick();

      expect(fireSpy).toHaveBeenCalledTimes(1);
      expect((await storage.get(oneShot.id))?.status).toBe('expired');

      // Further ticks must never dispatch the one-shot schedule a second time.
      now += 300_000;
      await scheduler.tick();
      expect(fireSpy).toHaveBeenCalledTimes(1);
    } finally {
      await scheduler.stop();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // 2026-12-02 review (#11999 14:24Z) P1-1, integration (two real Schedulers + two Loaders + shared
  // claimDueFire storage + real guard file + applyProjectAutomations):
  // An async pause triggered when Scheduler A intercepts a guarded dispatch must coordinate via the
  // same per-project cross-process lock as Scheduler B's valid active restore — whether A holds the
  // lock during a slow pause write or enters the lock after B finishes restoring — so the restored
  // active schedule keeps the new definition, stays active, and fires on its next due tick.
  it.each(['pause-holds-lock-first', 'restore-finishes-before-pause'] as const)(
    'prevents a stale dispatch-triggered pause from overwriting a valid active restore (%s)',
    async (ordering) => {
      const { applyProjectAutomations } = await import('../../companion-cloud/project.js');
      const { createCompanionProjectIo } = await import('../../companion-cloud/projectHostCore.js');
      const { createProjectAutomationGuardStore } = await import('../projectAutomationGuards.js');
      const { wrapWithProjectAutomationGuard } = await import('../project-automation-loader.js');

      const root = await fs.mkdtemp(path.join(tmpdir(), `cindy-dual-scheduler-guard-${ordering}-`));
      const projectDir = path.join(root, 'teammate-project');
      const guardFile = path.join(root, 'owners', 'owner-1', 'project-automation-guards.json');
      await fs.mkdir(projectDir, { recursive: true });
      const file = path.join(projectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      await fs.mkdir(path.dirname(file), { recursive: true });

      let now = Date.UTC(2026, 5, 1, 9, 0, 0);
      type Row = Parameters<typeof scheduleToCamel>[0];
      const rows = new Map<string, Row>();
      const runs = new Map<string, ScheduleRun>();
      let pauseWriteGate: Promise<void> | null = null;
      let releasePauseWrite: (() => void) | null = null;
      let notifyPauseWriteEntered: (() => void) | null = null;
      const pauseWriteEntered = new Promise<void>((resolve) => { notifyPauseWriteEntered = resolve; });

      const storage = {
        list: async () => [...rows.values()].map(scheduleToCamel),
        listActive: async () => [...rows.values()].map(scheduleToCamel).filter(s => s.status === 'active'),
        get: async (id: string) => rows.has(id) ? scheduleToCamel(rows.get(id)!) : null,
        insert: async (schedule: Schedule) => {
          rows.set(schedule.id, scheduleCreateToRow(schedule) as Row);
          return scheduleToCamel(rows.get(schedule.id)!);
        },
        update: async (id: string, patch: Partial<Schedule>) => {
          if (!rows.has(id)) return null;
          if (patch.status === 'paused' && pauseWriteGate) {
            notifyPauseWriteEntered?.();
            notifyPauseWriteEntered = null;
            await pauseWriteGate;
          }
          rows.set(id, { ...rows.get(id)!, ...schedulePatchToRow(patch) });
          return scheduleToCamel(rows.get(id)!);
        },
        delete: async (id: string) => { rows.delete(id); },
        claimDueFire: async (id: string, expectedNextFireAt: number, expectedUpdatedAt?: number) => {
          if (!rows.has(id)) return null;
          const current = scheduleToCamel(rows.get(id)!);
          if (current.status !== 'active' || current.nextFireAt !== expectedNextFireAt
            || (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt)) return null;
          rows.set(id, { ...rows.get(id)!, ...schedulePatchToRow({ nextFireAt: undefined }) });
          return scheduleToCamel(rows.get(id)!);
        },
        insertRun: async (run: ScheduleRun) => { runs.set(run.id, { ...run }); return { ...run }; },
        updateRun: async (id: string, patch: Partial<ScheduleRun>) => {
          const cur = runs.get(id);
          if (!cur) return null;
          const next = { ...cur, ...patch };
          runs.set(id, next);
          return { ...next };
        },
        deleteRun: async (id: string) => { const cur = runs.get(id) ?? null; runs.delete(id); return cur; },
        listRuns: async (scheduleId: string) => [...runs.values()].filter(r => r.scheduleId === scheduleId),
        markStaleRunningRunsInterrupted: async () => [],
        touchRunHeartbeats: async () => undefined,
        deleteOrphanRuns: async () => 0,
        hasSuccessfulRunSince: async () => false,
      };

      const makeDb = () => ({
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
      }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>;

      const fireA = vi.fn(async (schedule: Schedule) => ({ sessionId: `a-${schedule.prompt}` }));
      const fireB = vi.fn(async (schedule: Schedule) => ({ sessionId: `b-${schedule.prompt}` }));
      const guardStoreA = createProjectAutomationGuardStore({ filePath: () => guardFile });
      const guardStoreB = createProjectAutomationGuardStore({ filePath: () => guardFile });
      let loaderARef: ProjectAutomationLoader | null = null;
      let loaderBRef: ProjectAutomationLoader | null = null;

      const pendingPauses: Array<Promise<boolean>> = [];
      let delayPauseBeforeLock: Promise<void> | null = null;
      let releaseDelayBeforeLock: (() => void) | null = null;

      const schedulerA = new Scheduler({
        storage: storage as unknown as ScheduleStorage,
        runner: wrapWithProjectAutomationGuard({ fire: fireA }, guardStoreA, () => loaderARef),
        clock: { now: () => now },
      });
      const schedulerB = new Scheduler({
        storage: storage as unknown as ScheduleStorage,
        runner: wrapWithProjectAutomationGuard({ fire: fireB }, guardStoreB, () => loaderBRef),
        clock: { now: () => now },
      });

      const loaderA = new ProjectAutomationLoader({
        scheduler: schedulerA,
        storage: storage as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: makeDb,
        logger: { warn: vi.fn(), debug: vi.fn() },
        getTeammateProjectState: async () => 'active',
        guardState: { filePath: () => guardFile },
      });
      const loaderB = new ProjectAutomationLoader({
        scheduler: schedulerB,
        storage: storage as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: makeDb,
        logger: { warn: vi.fn(), debug: vi.fn() },
        getTeammateProjectState: async () => 'active',
        guardState: { filePath: () => guardFile },
      });
      loaderARef = loaderA;
      loaderBRef = loaderB;

      const realPauseIfStillGuarded = loaderA.pauseIfStillGuarded.bind(loaderA);
      vi.spyOn(loaderA, 'pauseIfStillGuarded').mockImplementation((...args) => {
        const p = (async () => {
          if (delayPauseBeforeLock) await delayPauseBeforeLock;
          return realPauseIfStillGuarded(...args);
        })();
        pendingPauses.push(p);
        return p;
      });

      const ioB = createCompanionProjectIo({
        prepareProject: async () => projectDir,
        loader: () => loaderB,
        scheduler: () => schedulerB,
      });

      try {
        // Seed active schedule and persist restoreBlocked WITHOUT pausing the row (simulating pre-pause abort).
        const oldCfg = projectConfig({ id: 'race-job', prompt: 'old prompt', intervalMs: 60_000 });
        await loaderA.upsertSchedule(projectDir, oldCfg, { paused: false });
        const row = (await storage.list()).find(s => s.projectConfigId === 'race-job')!;
        expect(row.status).toBe('active');
        await guardStoreA.addRestoreBlocked(await fs.realpath(projectDir), 'race-job');

        await schedulerA.start();
        await schedulerB.start();

        const newCfg = projectConfig({ id: 'race-job', prompt: 'new valid prompt', intervalMs: 60_000 });
        if (ordering === 'pause-holds-lock-first') {
          pauseWriteGate = new Promise<void>((resolve) => { releasePauseWrite = resolve; });
        } else {
          delayPauseBeforeLock = new Promise<void>((resolve) => { releaseDelayBeforeLock = resolve; });
        }

        // Scheduler A claims due fire, sees restoreBlocked, skips execution, and starts async pauseIfStillGuarded.
        now += 60_000;
        await schedulerA.tick();
        expect(fireA).not.toHaveBeenCalled();
        expect(pendingPauses.length).toBe(1);

        if (ordering === 'pause-holds-lock-first') {
          // Wait until A is inside storage.update({ status: 'paused' }) while holding the per-project lock.
          await pauseWriteEntered;
          // Start B's valid active restore — it must serialize behind A's lock, then update, clear guard, and resume.
          const restorePromise = applyProjectAutomations({
            botId: 'bot-1',
            selfDeviceId: 'desk-1',
            io: ioB,
            assertCurrent: () => undefined,
            rows: [{ id: 'race-job', value: { config: newCfg, paused: false, originDeviceId: 'desk-1' } }],
          });
          releasePauseWrite!();
          const issues = await restorePromise;
          expect(issues.size).toBe(0);
          await Promise.all(pendingPauses);
        } else {
          // B finishes valid active restore while A's async pause is still waiting to enter the lock.
          const issues = await applyProjectAutomations({
            botId: 'bot-1',
            selfDeviceId: 'desk-1',
            io: ioB,
            assertCurrent: () => undefined,
            rows: [{ id: 'race-job', value: { config: newCfg, paused: false, originDeviceId: 'desk-1' } }],
          });
          expect(issues.size).toBe(0);
          // Now release A's stale pause callback: inside the lock it re-reads guards and skips pausing.
          releaseDelayBeforeLock!();
          expect(await pendingPauses[0]).toBe(false);
        }

        // Final row must retain the new definition, remain active, and have no lingering guard.
        const finalRow = await storage.get(row.id);
        expect(finalRow?.prompt).toBe('new valid prompt');
        expect(finalRow?.status).toBe('active');
        expect(finalRow?.nextFireAt).toBeDefined();
        await expect(fs.access(guardFile)).rejects.toThrow();

        // Advance to next due fire: restored active schedule must actually execute with the new prompt.
        now = finalRow!.nextFireAt! + 1_000;
        await schedulerB.tick();
        expect(fireB).toHaveBeenCalledTimes(1);
        expect(fireB.mock.calls[0]?.[0].prompt).toBe('new valid prompt');
      } finally {
        await schedulerA.stop();
        await schedulerB.stop();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  // 2026-12-02 review (#11999 15:21Z #6153755893 & 15:26Z #6153846695), integration:
  // Two real Schedulers + shared CAS storage + real guard file:
  // (1) Stale guard-blocked one-shot run stalled before writing skipped history must NOT overwrite
  //     or expire a newer valid active restore completed by Scheduler B; B's 09:05 slot stays active
  //     with clean trigger fields and executes once at 09:05 while A retains its own skipped run row.
  // (2) Stale unreadable-guard deferral stalled inside deleteRun must NOT overwrite Scheduler B's
  //     rescheduled +24h nextFireAt with old+30s; zero fires at old+30s and exactly one fire at +24h.
  it('preserves a newer one-shot plan when a stale guard-blocked skip or unreadable-guard defer settles', async () => {
    const { applyProjectAutomations } = await import('../../companion-cloud/project.js');
    const { createCompanionProjectIo } = await import('../../companion-cloud/projectHostCore.js');
    const { createProjectAutomationGuardStore } = await import('../projectAutomationGuards.js');
    const { wrapWithProjectAutomationGuard } = await import('../project-automation-loader.js');

    const root = await fs.mkdtemp(path.join(tmpdir(), 'cindy-stale-claim-ownership-'));
    const projectDir = path.join(root, 'teammate-project');
    const guardFile = path.join(root, 'owners', 'owner-1', 'project-automation-guards.json');
    await fs.mkdir(projectDir, { recursive: true });
    const file = path.join(projectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    await fs.mkdir(path.dirname(file), { recursive: true });

    let now = Date.UTC(2026, 5, 1, 9, 0, 0);
    type Row = Parameters<typeof scheduleToCamel>[0];
    const rows = new Map<string, Row>();
    const runs = new Map<string, ScheduleRun>();

    let skipWriteGate: Promise<void> | null = null;
    let releaseSkipWrite: (() => void) | null = null;
    let notifySkipWriteEntered: (() => void) | null = null;
    let deleteRunGate: Promise<void> | null = null;
    let releaseDeleteRun: (() => void) | null = null;
    let notifyDeleteRunEntered: (() => void) | null = null;

    const schedulingKeys = ['lastFiredAt', 'nextFireAt', 'status', 'recurring', 'manual',
      'cronExpr', 'timezone', 'intervalMs', 'expireAt'] as const;

    const storage = {
      list: async () => [...rows.values()].map(scheduleToCamel),
      listActive: async () => [...rows.values()].map(scheduleToCamel).filter(s => s.status === 'active'),
      get: async (id: string) => rows.has(id) ? scheduleToCamel(rows.get(id)!) : null,
      insert: async (schedule: Schedule) => {
        rows.set(schedule.id, scheduleCreateToRow(schedule) as Row);
        return scheduleToCamel(rows.get(schedule.id)!);
      },
      update: async (id: string, patch: Partial<Schedule>, expected?: Schedule) => {
        if (!rows.has(id)) return null;
        const current = scheduleToCamel(rows.get(id)!);
        if (expected) {
          if ((current.scheduleRevision ?? 0) !== (expected.scheduleRevision ?? 0)) return null;
          if (schedulingKeys.some((k) => current[k] !== expected[k])) return null;
        }
        const changesScheduling = schedulingKeys.some((k) => Object.hasOwn(patch, k));
        const nextRow: Row = {
          ...rows.get(id)!,
          ...schedulePatchToRow(patch),
          ...(changesScheduling ? { scheduleRevision: (current.scheduleRevision ?? 0) + 1 } : {}),
        };
        if (patch.lastFinishedAt !== undefined && current.lastFinishedAt !== undefined) {
          nextRow.lastFinishedAt = Math.max(current.lastFinishedAt, patch.lastFinishedAt);
        }
        rows.set(id, nextRow);
        return scheduleToCamel(nextRow);
      },
      delete: async (id: string) => { rows.delete(id); },
      claimDueFire: async (id: string, expectedNextFireAt: number, expectedUpdatedAt?: number) => {
        if (!rows.has(id)) return null;
        const current = scheduleToCamel(rows.get(id)!);
        if (current.status !== 'active' || current.nextFireAt !== expectedNextFireAt
          || (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt)) return null;
        const nextRow: Row = {
          ...rows.get(id)!,
          ...schedulePatchToRow({ nextFireAt: undefined }),
          scheduleRevision: (current.scheduleRevision ?? 0) + 1,
        };
        rows.set(id, nextRow);
        return scheduleToCamel(nextRow);
      },
      insertRun: async (run: ScheduleRun) => { runs.set(run.id, { ...run }); return { ...run }; },
      updateRun: async (id: string, patch: Partial<ScheduleRun>) => {
        if (patch.status === 'skipped' && skipWriteGate) {
          notifySkipWriteEntered?.();
          notifySkipWriteEntered = null;
          await skipWriteGate;
        }
        const cur = runs.get(id);
        if (!cur) return null;
        const next = { ...cur, ...patch };
        runs.set(id, next);
        return { ...next };
      },
      deleteRun: async (id: string) => {
        if (deleteRunGate) {
          notifyDeleteRunEntered?.();
          notifyDeleteRunEntered = null;
          await deleteRunGate;
        }
        const cur = runs.get(id) ?? null;
        runs.delete(id);
        return cur;
      },
      listRuns: async (scheduleId: string) => [...runs.values()].filter(r => r.scheduleId === scheduleId),
      markStaleRunningRunsInterrupted: async () => [],
      touchRunHeartbeats: async () => undefined,
      deleteOrphanRuns: async () => 0,
      hasSuccessfulRunSince: async () => false,
    };

    const makeDb = () => ({
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
      insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
    }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>;

    const fireA = vi.fn(async (schedule: Schedule) => ({ sessionId: `a-${schedule.prompt}` }));
    const fireB = vi.fn(async (schedule: Schedule) => ({ sessionId: `b-${schedule.prompt}` }));
    const guardStoreA = createProjectAutomationGuardStore({ filePath: () => guardFile });
    const guardStoreB = createProjectAutomationGuardStore({ filePath: () => guardFile });
    let loaderARef: ProjectAutomationLoader | null = null;
    let loaderBRef: ProjectAutomationLoader | null = null;
    const pendingPauses: Array<Promise<boolean>> = [];
    let delayPause: Promise<void> | null = null;
    let releaseDelayPause: (() => void) | null = null;

    const schedulerA = new Scheduler({
      storage: storage as unknown as ScheduleStorage,
      runner: wrapWithProjectAutomationGuard({ fire: fireA }, guardStoreA, () => loaderARef),
      clock: { now: () => now },
    });
    const schedulerB = new Scheduler({
      storage: storage as unknown as ScheduleStorage,
      runner: wrapWithProjectAutomationGuard({ fire: fireB }, guardStoreB, () => loaderBRef),
      clock: { now: () => now },
    });
    const loaderA = new ProjectAutomationLoader({
      scheduler: schedulerA,
      storage: storage as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
      getDb: makeDb,
      logger: { warn: vi.fn(), debug: vi.fn() },
      getTeammateProjectState: async () => 'active',
      guardState: { filePath: () => guardFile },
    });
    const loaderB = new ProjectAutomationLoader({
      scheduler: schedulerB,
      storage: storage as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
      getDb: makeDb,
      logger: { warn: vi.fn(), debug: vi.fn() },
      getTeammateProjectState: async () => 'active',
      guardState: { filePath: () => guardFile },
    });
    loaderARef = loaderA;
    loaderBRef = loaderB;

    const realPause = loaderA.pauseIfStillGuarded.bind(loaderA);
    vi.spyOn(loaderA, 'pauseIfStillGuarded').mockImplementation((...args) => {
      const p = (async () => {
        if (delayPause) await delayPause;
        return realPause(...args);
      })();
      pendingPauses.push(p);
      return p;
    });

    const ioB = createCompanionProjectIo({
      prepareProject: async () => projectDir,
      loader: () => loaderB,
      scheduler: () => schedulerB,
    });

    try {
      // --- Scenario 1 (#6153755893): stale guard-blocked skip vs valid active one-shot restore ---
      const oldOneShotCfg = projectConfig({
        id: 'oneshot-skip-race',
        prompt: 'old blocked prompt',
        cronExpr: '1 9 1 6 *',
        timezone: 'UTC',
        recurring: false,
      });
      await loaderA.upsertSchedule(projectDir, oldOneShotCfg, { paused: false });
      const skipRow = (await storage.list()).find(s => s.projectConfigId === 'oneshot-skip-race')!;
      expect(skipRow.nextFireAt).toBe(Date.UTC(2026, 5, 1, 9, 1, 0));
      await guardStoreA.addRestoreBlocked(await fs.realpath(projectDir), 'oneshot-skip-race');

      await schedulerA.start();
      await schedulerB.start();

      const skipEntered = new Promise<void>((resolve) => { notifySkipWriteEntered = resolve; });
      skipWriteGate = new Promise<void>((resolve) => { releaseSkipWrite = resolve; });
      delayPause = new Promise<void>((resolve) => { releaseDelayPause = resolve; });

      now = Date.UTC(2026, 5, 1, 9, 1, 1);
      const tickA1 = schedulerA.tick();
      await skipEntered;

      // B restores the one-shot to a valid new active definition due at 09:05 while A is paused before updateRun('skipped').
      const newOneShotCfg = projectConfig({
        id: 'oneshot-skip-race',
        prompt: 'new restored one-shot',
        cronExpr: '5 9 1 6 *',
        timezone: 'UTC',
        recurring: false,
      });
      const restoreIssues = await applyProjectAutomations({
        botId: 'bot-1',
        selfDeviceId: 'desk-1',
        io: ioB,
        assertCurrent: () => undefined,
        rows: [{ id: 'oneshot-skip-race', value: { config: newOneShotCfg, paused: false, originDeviceId: 'desk-1' } }],
      });
      expect(restoreIssues.size).toBe(0);
      const afterRestore = await storage.get(skipRow.id);
      expect(afterRestore?.status).toBe('active');
      expect(afterRestore?.nextFireAt).toBe(Date.UTC(2026, 5, 1, 9, 5, 0));

      // Release A's stale pause callback and skipped-history write.
      releaseDelayPause!();
      releaseSkipWrite!();
      await tickA1;
      expect(await pendingPauses[0]).toBe(false);
      skipWriteGate = null;
      delayPause = null;

      // A's skipped run record is preserved, while B's restored active plan & trigger fields remain untouched.
      expect((await storage.listRuns(skipRow.id)).some(r => r.status === 'skipped')).toBe(true);
      const afterStaleSkip = await storage.get(skipRow.id);
      expect(afterStaleSkip?.prompt).toBe('new restored one-shot');
      expect(afterStaleSkip?.status).toBe('active');
      expect(afterStaleSkip?.nextFireAt).toBe(Date.UTC(2026, 5, 1, 9, 5, 0));
      expect(afterStaleSkip?.lastFiredAt).toBeUndefined();
      expect(afterStaleSkip?.lastFinishedAt).toBeUndefined();

      // At 09:05, the restored one-shot fires once with the new definition and expires.
      now = Date.UTC(2026, 5, 1, 9, 5, 1);
      await schedulerB.tick();
      expect(fireB).toHaveBeenCalledTimes(1);
      expect(fireB.mock.calls[0]?.[0].prompt).toBe('new restored one-shot');
      expect((await storage.get(skipRow.id))?.status).toBe('expired');
      expect(fireA).not.toHaveBeenCalled();

      // --- Scenario 2 (#6153846695): stale unreadable-guard defer vs rescheduled +24h one-shot ---
      now = Date.UTC(2026, 5, 1, 10, 0, 0);
      const deferOldCfg = projectConfig({
        id: 'oneshot-defer-race',
        prompt: 'initial one-shot',
        cronExpr: '1 10 1 6 *',
        timezone: 'UTC',
        recurring: false,
      });
      await loaderA.upsertSchedule(projectDir, deferOldCfg, { paused: false });
      const deferRow = (await storage.list()).find(s => s.projectConfigId === 'oneshot-defer-race')!;
      expect(deferRow.nextFireAt).toBe(Date.UTC(2026, 5, 1, 10, 1, 0));

      // Corrupt guard file so A defers and blocks inside deleteRun.
      await fs.writeFile(guardFile, '{broken-json', 'utf8');
      const deleteEntered = new Promise<void>((resolve) => { notifyDeleteRunEntered = resolve; });
      deleteRunGate = new Promise<void>((resolve) => { releaseDeleteRun = resolve; });

      now = Date.UTC(2026, 5, 1, 10, 1, 1);
      const tickA2 = schedulerA.tick();
      await deleteEntered;

      // Guard file recovers; B reschedules the one-shot to ~24h later (June 2 10:01 UTC).
      await fs.rm(guardFile, { force: true });
      const deferNewCfg = projectConfig({
        id: 'oneshot-defer-race',
        prompt: 'next-day one-shot',
        cronExpr: '1 10 2 6 *',
        timezone: 'UTC',
        recurring: false,
      });
      const expectedNewFireAt = Date.UTC(2026, 5, 2, 10, 1, 0);
      await loaderB.upsertSchedule(projectDir, deferNewCfg, { paused: false });
      expect((await storage.get(deferRow.id))?.nextFireAt).toBe(expectedNewFireAt);

      // Release A's deleteRun: A clears its own temp run but must NOT overwrite B's +24h nextFireAt.
      releaseDeleteRun!();
      await tickA2;
      deleteRunGate = null;

      expect(await storage.listRuns(deferRow.id)).toEqual([]);
      const afterStaleDefer = await storage.get(deferRow.id);
      expect(afterStaleDefer?.status).toBe('active');
      expect(afterStaleDefer?.prompt).toBe('next-day one-shot');
      expect(afterStaleDefer?.nextFireAt).toBe(expectedNewFireAt);

      // Advancing past the old 30s defer retry time must produce ZERO dispatches on both schedulers.
      now = Date.UTC(2026, 5, 1, 10, 2, 0);
      await schedulerA.tick();
      await schedulerB.tick();
      expect(fireA).not.toHaveBeenCalled();
      expect(fireB).toHaveBeenCalledTimes(1); // still only the Scenario 1 fire

      // Advancing to the new +24h due time must dispatch once with the new definition.
      now = expectedNewFireAt + 1_000;
      await schedulerB.tick();
      await schedulerA.tick();
      expect(fireA).not.toHaveBeenCalled();
      expect(fireB).toHaveBeenCalledTimes(2);
      expect(fireB.mock.calls[1]?.[0].prompt).toBe('next-day one-shot');
      expect((await storage.get(deferRow.id))?.status).toBe('expired');
    } finally {
      await schedulerA.stop();
      await schedulerB.stop();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
