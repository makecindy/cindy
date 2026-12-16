import { describe, expect, it, vi } from 'vitest';
import { promises as fs, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createSchedulerMcpServer } from '../../../../../../packages/lizi-mcps/src/cindy_schedulerMcpServer';
import { Scheduler, type CreateScheduleInput, type Schedule, type ScheduleStorage } from '@cindy/maker-scheduler';

import {
  __testing,
  ProjectAutomationLoader,
  schedulesDiffer,
  type ProjectScheduleConfig,
} from '../project-automation-loader';
import { resolveTeammateScheduleModel } from '../teammateScheduleModel';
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

describe('project automation model changes through scheduler MCP', () => {
  it.each(['save', 'unreadable', 'storage-failure', 'owner-change', 'owner-change-after-write', 'retry'] as const)(
    'keeps the explicit route consistent with the project file (%s)', async scenario => {
      const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-model-'));
      const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
      type Row = Parameters<typeof scheduleToCamel>[0];
      const rows = new Map<string, Row>();
      let failStorage = false;
      let retryStorage = false;
      const storage = {
        list: async () => [...rows.values()].map(scheduleToCamel),
        get: async (id: string) => rows.has(id) ? scheduleToCamel(rows.get(id)!) : null,
        insert: async (schedule: Schedule) => {
          rows.set(schedule.id, scheduleCreateToRow(schedule) as Row);
          return scheduleToCamel(rows.get(schedule.id)!);
        },
        update: async (id: string, patch: Partial<Schedule>) => {
          if (failStorage) throw new Error('storage unavailable');
          if (retryStorage) { retryStorage = false; return null; }
          if (!rows.has(id)) return null;
          rows.set(id, { ...rows.get(id)!, ...schedulePatchToRow(patch) });
          return scheduleToCamel(rows.get(id)!);
        },
      };
      const runner = { fire: vi.fn() };
      const scheduler = new Scheduler({ storage: storage as ScheduleStorage, runner, passive: true });
      const loader = new ProjectAutomationLoader({
        scheduler, storage: storage as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
        getDb: () => ({}) as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
        logger: {}, getTeammateProjectState: async () => 'active',
      });
      const assertCurrent = () => {
        if (scenario === 'owner-change' ||
            (scenario === 'owner-change-after-write' && readFileSync(file, 'utf8').includes('test-model'))) {
          throw new Error('Account changed');
        }
      };
      const server = createSchedulerMcpServer({
        getScheduler: () => scheduler,
        updateProjectScheduleModelRoute: (_scheduler, id, buildPatch, expected) =>
          loader.updateScheduleModelRoute(id, buildPatch, expected, assertCurrent),
      });
      const client = new Client({ name: 'project-model-test', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await client.callTool({ name: 'call_tool', arguments: { name, args } });
        return JSON.parse((response.content as { text: string }[])[0].text);
      };
      try {
        const original = projectConfig({ id: 'teammate-memory-review', followTeammateModel: true, persistentSession: true });
        const other = projectConfig({ id: 'unrelated', name: 'Other' });
        await loader.upsertSchedule(dir, original);
        await loader.upsertSchedule(dir, other);
        const schedule = (await scheduler.list()).find(item => item.projectConfigId === original.id)!;
        const route = { agentKind: 'pi', modelAgentKind: 'pi', modelAgentDeviceId: '', model: 'test-model',
          providerId: 'test-provider', effort: 'high' };
        if (scenario === 'unreadable') await fs.writeFile(file, '{broken');
        const before = await fs.readFile(file, 'utf8');
        failStorage = scenario === 'storage-failure';
        retryStorage = scenario === 'retry';
        const result = await call('schedule_update', { id: schedule.id, ...route });
        const readback = await call('schedule_get', { id: schedule.id });
        if (scenario === 'save' || scenario === 'retry') {
          expect(result.ok).toBe(true);
          expect(readback.data).toMatchObject(route);
          const contents = JSON.parse(await fs.readFile(file, 'utf8'));
          expect(contents.schedules).toHaveLength(2);
          const saved = contents.schedules.find((item: ProjectScheduleConfig) => item.id === original.id);
          const { followTeammateModel: _follow, ...originalFields } = original;
          expect(saved).toMatchObject({ ...originalFields, ...route });
          expect(saved).not.toHaveProperty('followTeammateModel');
          expect(contents.schedules.find((item: ProjectScheduleConfig) => item.id === other.id)).toEqual(other);
          await loader.upsertSchedule(dir, { ...saved, cronExpr: '15 18 * * *' });
          expect((await call('schedule_get', { id: schedule.id })).data).toMatchObject({ ...route, cronExpr: '15 18 * * *' });
          const cleared = await call('schedule_update', { id: schedule.id, model: null, modelAgentKind: null,
            providerId: null, effort: null, modelAgentDeviceId: null });
          expect(cleared.ok).toBe(true);
          const clearedConfig = JSON.parse(await fs.readFile(file, 'utf8')).schedules.find((item: ProjectScheduleConfig) => item.id === original.id);
          expect(clearedConfig).not.toHaveProperty('model');
          expect(clearedConfig).not.toHaveProperty('providerId');
          expect(clearedConfig).not.toHaveProperty('followTeammateModel');
          expect((await call('schedule_get', { id: schedule.id })).data.model).toBeUndefined();
          expect((await call('schedule_update', { id: schedule.id, ...route })).ok).toBe(true);
          await loader.upsertSchedule(dir, { ...original, cronExpr: '15 18 * * *' });
          expect((await call('schedule_get', { id: schedule.id })).data.model).toBeUndefined();
          expect(await loader.followsTeammateModel(dir, original.id)).toBe(true);
        } else {
          expect(result.ok).toBe(false);
          expect(readback.data.model).toBeUndefined();
          expect(await fs.readFile(file, 'utf8')).toBe(before);
        }
        expect(runner.fire).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
});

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
    sessionProjectDirs: Array<string | null>;
    sessionRemoteHostIds: Array<string | null>;
    validate: ReturnType<typeof vi.fn<(schedule: Schedule) => Promise<void>>>;
    beforeScheduleUpdate: ReturnType<typeof vi.fn<() => Promise<void>>>;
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
  const sessionDirs: string[] = [];
  const sessionProjectDirs: Array<string | null> = [];
  const sessionRemoteHostIds: Array<string | null> = [];
  const validate = vi.fn<(schedule: Schedule) => Promise<void>>().mockResolvedValue();
  const beforeScheduleUpdate = vi.fn<() => Promise<void>>().mockResolvedValue();
  const storage = {
    list: async () => [...stored.values()].map((s) => ({ ...s })),
    get: async (id: string) => stored.has(id) ? { ...stored.get(id)! } : null,
    insert: async (schedule: Schedule) => { stored.set(schedule.id, { ...schedule }); return schedule; },
    update: async (id: string, patch: Partial<Schedule>) => {
      await beforeScheduleUpdate();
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
    await run({ dir, loader, stored, scheduler, sessionDirs, sessionProjectDirs, sessionRemoteHostIds, validate, beforeScheduleUpdate,
      setDeleted: () => { deleted = true; }, files, fileKey });
  } finally {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('project automation mutations across loaders', () => {
  async function withTwoLoaders(shareRunner: boolean, run: (h: {
    dir: string;
    files: Map<string, string>;
    fileKey: (file: string) => string;
    scheduler: Scheduler;
    loaderA: ProjectAutomationLoader;
    loaderB: ProjectAutomationLoader;
    armGate: () => void;
    started: Promise<void>;
    release: () => void;
  }) => Promise<void>) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-two-loaders-'));
    const fileKey = (file: string) => path.resolve(file);
    const filePath = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
    const files = new Map([[filePath, JSON.stringify({ version: 1, schedules: [] })]]);
    const stored = new Map<string, Schedule>();
    const queue = new Map<string, Promise<unknown>>();
    const runner = <T>(directory: string, work: () => Promise<T>): Promise<T> => {
      const previous = queue.get(directory) ?? Promise.resolve();
      const next = previous.then(work, work);
      queue.set(directory, next.then(() => undefined, () => undefined));
      return next;
    };
    const storage = {
      list: async () => [...stored.values()].map(item => ({ ...item })),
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
    let nextId = 0;
    const scheduler = new Scheduler({
      storage: storage as unknown as ScheduleStorage,
      runner: { fire: vi.fn() },
      generateId: () => 'schedule-' + (++nextId),
    });
    const makeLoader = () => new ProjectAutomationLoader({
      scheduler,
      storage,
      ...(shareRunner ? { runProjectMutation: runner } : {}),
      getDb: () => ({
        select: () => ({ from: () => ({ where: () => [] }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
      }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      getTeammateProjectState: async (folder: string) => fileKey(folder) === fileKey(dir) ? 'active' as const : null,
    });
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let renames = 0;
    let armed = false;
    const armGate = () => { renames = 0; armed = true; };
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
        if (armed && ++renames === 1) { entered(); await pending; }
        files.set(fileKey(String(to)), files.get(fileKey(String(from)))!);
        files.delete(fileKey(String(from)));
      });
      vi.spyOn(fs, 'rm').mockImplementation(async (file) => { files.delete(fileKey(String(file))); });
      await run({ dir, files, fileKey, scheduler, loaderA: makeLoader(), loaderB: makeLoader(), armGate, started, release });
    } finally {
      vi.restoreAllMocks();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  it('keeps a concurrent model update and a time save when both loaders share the project mutation runner', async () => {
    await withTwoLoaders(true, async ({ dir, files, fileKey, scheduler, loaderA, loaderB, armGate, started, release }) => {
      const configA = projectConfig({ id: 'first', followTeammateModel: true });
      const configB = projectConfig({ id: 'second' });
      await loaderA.upsertSchedule(dir, configA);
      await loaderA.upsertSchedule(dir, configB);
      const [scheduleA] = (await scheduler.list()).filter(item => item.projectConfigId === 'first');
      armGate();
      const stale = loaderB.upsertSchedule(dir, { ...configB, cronExpr: '30 10 * * *' });
      await started;
      const model = loaderA.updateScheduleModelRoute(scheduleA.id, async () => ({
        model: 'pinned-model', modelAgentKind: 'codex' as const, providerId: 'pinned-provider',
      }), undefined, () => {});
      await new Promise<void>(resolve => setImmediate(resolve));
      release();
      await Promise.all([stale, model]);
      const content = files.get(fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS)))!;
      expect(content).toContain('pinned-model');
      expect(content).toContain('30 10 * * *');
    });
  });
});

describe('project automations with a bound plugin-engine route', () => {
  const acp = { modelAgentKind: 'acp', model: 'fixture-acp', providerId: 'acp-plugin:fixture:engine' } as const;
  const pi = { modelAgentKind: 'pi', model: 'fixture-pi', providerId: 'fixture-pi-provider' } as const;
  const clear = { modelAgentKind: undefined, model: undefined, providerId: undefined };

  it.each([
    ['clearing an ACP override', acp, clear, 'claude-code'],
    ['overriding an ACP task with Pi', acp, pi, 'pi'],
    ['overriding a Pi task with ACP', pi, acp, 'acp'],
  ] as const)('keeps the project file usable after %s', async (_scenario, original, route, persistedAgent) => {
    await withConcurrentProject(async ({ dir, loader, scheduler }) => {
      const config = projectConfig({ ...original, agentKind: original.modelAgentKind, persistentSession: true });
      const other = projectConfig({ id: 'other', name: 'Other automation' });
      await loader.upsertSchedule(dir, config);
      await loader.upsertSchedule(dir, other);
      const schedule = (await scheduler.list()).find(item => item.projectConfigId === config.id)!;
      const targetSessionId = 'existing-project-task';
      await scheduler.update(schedule.id, { targetSessionId });

      const updated = await loader.updateScheduleModelRoute(schedule.id, async () => route, undefined, () => {});
      expect(updated).toMatchObject({ ...route, agentKind: original.modelAgentKind, targetSessionId });
      const configs = await loader.loadProjectSchedules(dir);
      expect(configs).toHaveLength(2);
      expect(configs?.find(item => item.id === other.id)).toEqual(other);
      const saved = configs?.find(item => item.id === config.id);
      expect(saved).toMatchObject({ agentKind: persistedAgent, persistentSession: true });
      expect(saved?.modelAgentKind).toBe(route.modelAgentKind);
      expect(saved?.model).toBe(route.model);
      expect(saved?.providerId).toBe(route.providerId);

      await loader.upsertSchedule(dir, { ...saved!, cronExpr: '15 18 * * *' });
      expect(await scheduler.get(schedule.id)).toMatchObject({
        ...route, agentKind: persistedAgent, targetSessionId, cronExpr: '15 18 * * *',
      });
      expect((await loader.loadProjectSchedules(dir))?.find(item => item.id === other.id)).toEqual(other);
    });
  });

  it('rejects an unrepresentable route without changing the project file or stored schedule', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler, files, fileKey }) => {
      const config = projectConfig({ ...pi, agentKind: 'pi' });
      await loader.upsertSchedule(dir, config);
      const [schedule] = await scheduler.list();
      const filename = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
      const before = files.get(filename);

      await expect(loader.updateScheduleModelRoute(schedule.id, async () => ({
        ...clear, agentDeviceId: 'fixture-device', modelAgentDeviceId: '',
      }), undefined, () => {})).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

      expect(files.get(filename)).toBe(before);
      expect(await scheduler.get(schedule.id)).toEqual(schedule);
    });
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

describe('project automation model resolution during saves', () => {
  it.each(['commit', 'rollback'] as const)('reads one consistent route after %s', async outcome => {
    await withConcurrentProject(async ({ dir, loader, scheduler, beforeScheduleUpdate, files, fileKey }) => {
      const config = projectConfig({ followTeammateModel: true });
      await loader.upsertSchedule(dir, config);
      const [before] = await scheduler.list();
      const filename = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
      const oldFile = files.get(filename);
      const pinned = { agentKind: 'pi', modelAgentKind: 'pi', model: 'pinned-model', providerId: 'pinned-provider',
        effort: 'high', modelAgentDeviceId: '', fastMode: true } as const;
      const gate = deferredValidation();
      beforeScheduleUpdate.mockImplementationOnce(async () => {
        await gate.validate();
        if (outcome === 'rollback') throw new Error('storage refused model update');
      });
      const write = loader.updateScheduleModelRoute(before.id, async () => pinned, undefined, () => {});
      const writeError = write.then(() => null, (error: unknown) => error);
      await gate.started;
      const fileDuringWrite = files.get(filename);
      const rowDuringWrite = await scheduler.get(before.id);
      const resolveRoute = () => resolveTeammateScheduleModel(before, {
        isOwnProject: async () => true,
        readRoute: () => loader.readModelRouteForRun(before),
        primaryModel: async () => ({ harness: 'codex', model: 'buddy-model', providerId: 'buddy-provider',
          effort: '', fastMode: false }),
      });
      let readFinished = false;
      const reading = resolveRoute().then(route => { readFinished = true; return route; });
      await new Promise<void>(resolve => setImmediate(resolve));
      const finishedBeforeStorage = readFinished;
      gate.release();
      const error = await writeError;
      const resolved = await reading;

      expect(fileDuringWrite).toContain('pinned-model');
      expect(rowDuringWrite?.model).toBeUndefined();
      expect(finishedBeforeStorage).toBe(false);
      if (outcome === 'commit') {
        expect(error).toBeNull();
        expect(resolved).toMatchObject(pinned);
        expect(await resolveRoute()).toMatchObject(pinned);
      } else {
        expect(error).toMatchObject({ message: 'storage refused model update' });
        expect(resolved).toMatchObject({ model: 'buddy-model', providerId: 'buddy-provider' });
        expect(files.get(filename)).toBe(oldFile);
      }
    });
  });

  it.each(['different target', 'unsynced project file'] as const)('rejects stale input from a %s', async scenario => {
    await withConcurrentProject(async ({ dir, loader, scheduler, files, fileKey }) => {
      const config = projectConfig({ followTeammateModel: true });
      await loader.upsertSchedule(dir, config);
      const [snapshot] = await scheduler.list();
      if (scenario === 'different target') {
        await scheduler.update(snapshot.id, { targetSessionId: 'changed-task' });
      } else {
        const filename = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
        files.set(filename, JSON.stringify({ version: 1, schedules: [{ ...config, model: 'file-only' }] }));
      }
      await expect(loader.readModelRouteForRun(snapshot)).rejects.toThrow(
        scenario === 'different target' ? 'changed before model resolution' : 'has not been synchronized',
      );
    });
  });

  it('keeps a group-only model update in the project file and host row through reconcile', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler, files, fileKey }) => {
      const config = projectConfig({ followTeammateModel: true });
      await loader.upsertSchedule(dir, config);
      const [snapshot] = await scheduler.list();
      await loader.updateScheduleModelRoute(snapshot.id, async () => ({ modelGroup: 'daily' }), undefined, () => {});
      const filename = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
      expect(files.get(filename)).toContain('"modelGroup": "daily"');
      expect(files.get(filename)).toContain('"followTeammateModel": true');
      await expect(loader.readModelRouteForRun(snapshot)).resolves.toEqual({ kind: 'group', modelGroup: 'daily' });
      await loader.reconcile(dir);
      const [after] = await scheduler.list();
      expect(after.modelGroup).toBe('daily');
    });
  });

  it('keeps an effort-only model update in the project file through reconcile', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler, files, fileKey }) => {
      const config = projectConfig({ followTeammateModel: true, model: 'pinned-model', modelAgentKind: 'pi', providerId: 'pinned-provider', effort: 'medium' });
      await loader.upsertSchedule(dir, config);
      const [snapshot] = await scheduler.list();
      await loader.updateScheduleModelRoute(snapshot.id, async () => ({ effort: 'high' }), undefined, () => {});
      const filename = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
      expect(files.get(filename)).toContain('"effort": "high"');
      await loader.reconcile(dir);
      const [after] = await scheduler.list();
      expect(after.effort).toBe('high');
      expect(after.model).toBe('pinned-model');
    });
  });

  it('keeps a provider-only model update in the project file through reconcile', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler, files, fileKey }) => {
      const config = projectConfig({ followTeammateModel: true, model: 'pinned-model', modelAgentKind: 'pi', providerId: 'pinned-provider', effort: 'medium' });
      await loader.upsertSchedule(dir, config);
      const [snapshot] = await scheduler.list();
      await loader.updateScheduleModelRoute(snapshot.id, async () => ({ providerId: 'other-provider' }), undefined, () => {});
      const filename = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
      expect(files.get(filename)).toContain('"providerId": "other-provider"');
      await loader.reconcile(dir);
      const [after] = await scheduler.list();
      expect(after.providerId).toBe('other-provider');
      expect(after.model).toBe('pinned-model');
    });
  });

  it('clears a group-only model update in the project file and host row', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler, files, fileKey }) => {
      const config = projectConfig({ followTeammateModel: true });
      await loader.upsertSchedule(dir, config);
      const [snapshot] = await scheduler.list();
      await loader.updateScheduleModelRoute(snapshot.id, async () => ({ modelGroup: 'daily' }), undefined, () => {});
      await loader.updateScheduleModelRoute(snapshot.id, async () => ({ modelGroup: undefined }), undefined, () => {});
      const filename = fileKey(path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS));
      expect(files.get(filename)).not.toContain('modelGroup');
      await loader.reconcile(dir);
      const [after] = await scheduler.list();
      expect(after.modelGroup ?? null).toBeNull();
    });
  });

  it('ends a cancelled route read before deletion releases the project lock without letting later writes bypass it', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler }) => {
      const config = projectConfig({ followTeammateModel: true });
      await loader.upsertSchedule(dir, config);
      const [snapshot] = await scheduler.list();
      const deletionEntered = deferredValidation();
      const deletionFinishes = deferredValidation();
      const controller = new AbortController();
      const abortReason = new Error('schedule removed');
      const deleteSchedule = scheduler.delete.bind(scheduler);
      vi.spyOn(scheduler, 'delete').mockImplementationOnce(async (...args) => {
        await deletionEntered.validate();
        controller.abort(abortReason);
        await deletionFinishes.validate();
        return deleteSchedule(...args);
      });

      const deleting = loader.removeSchedule(dir, config.id);
      await deletionEntered.started;
      let readError: unknown;
      const reading = loader.readModelRouteForRun(snapshot, controller.signal).catch((error: unknown) => {
        readError = error;
      });
      deletionEntered.release();
      await deletionFinishes.started;
      await new Promise<void>(resolve => setImmediate(resolve));
      const errorDuringDeletion = readError;
      let writeFinished = false;
      const nextWrite = loader.upsertSchedule(dir, projectConfig({ id: 'other' }))
        .then(() => { writeFinished = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      const writeFinishedDuringDeletion = writeFinished;
      deletionFinishes.release();
      await Promise.all([deleting, reading, nextWrite]);

      expect(errorDuringDeletion).toBe(abortReason);
      expect(writeFinishedDuringDeletion).toBe(false);
      expect((await scheduler.list()).map(item => item.projectConfigId)).toEqual(['other']);
    });
  });

  it('does not read the schedule row if the run was already cancelled', async () => {
    await withConcurrentProject(async ({ dir, loader, scheduler }) => {
      const config = projectConfig({ followTeammateModel: true });
      await loader.upsertSchedule(dir, config);
      const [snapshot] = await scheduler.list();
      const read = vi.spyOn(scheduler, 'get');
      const abortReason = new Error('schedule already removed');
      await expect(loader.readModelRouteForRun(snapshot, AbortSignal.abort(abortReason))).rejects.toBe(abortReason);
      expect(read).not.toHaveBeenCalled();
    });
  });
});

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
      expect([...stored.values()].map((s) => s.id)).toEqual(['schedule-2', 'user-schedule']);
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
        scheduler: { create, update, delete: remove } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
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
