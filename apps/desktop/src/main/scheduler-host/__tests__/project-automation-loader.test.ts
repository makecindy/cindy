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
import { maskPath } from '../../logger';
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
    sessionProjectDirs: Array<string | null>;
    sessionRemoteHostIds: Array<string | null>;
    validate: ReturnType<typeof vi.fn<(schedule: Schedule) => Promise<void>>>;
    setDeleted: () => void;
    files: Map<string, string>;
    fileKey: (file: string) => string;
  }) => Promise<void>,
  { realFiles = false } = {},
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
  const fixture = { dir, loader, stored, scheduler, sessionDirs, sessionProjectDirs, sessionRemoteHostIds, validate,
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

  it('resolves a workspace link from its physical parent without deleting an unrelated project', async () => {
    await withConcurrentProject(async ({ dir, loader, stored }) => {
      const root = await fs.realpath(dir);
      const owner = path.join(root, 'level', 'owner');
      const alias = path.join(root, 'alias');
      const workspace = path.join(alias, 'bot', 'workspace');
      const actual = path.join(root, 'level', 'external');
      const unrelated = path.join(root, 'external');
      await fs.mkdir(path.join(owner, 'bot'), { recursive: true });
      await fs.mkdir(actual);
      await fs.mkdir(unrelated);
      const windows = process.platform === 'win32';
      await fs.symlink(owner, alias, windows ? 'junction' : 'dir');
      await fs.symlink(windows ? actual : '../../external', workspace, windows ? 'junction' : 'dir');
      const schedule = projectSchedule({ desktop: false, feishu: false });
      stored.set('actual', { ...schedule, id: 'actual', workingDir: actual, source: 'user' });
      stored.set('unrelated', { ...schedule, id: 'unrelated', workingDir: unrelated, source: 'user' });

      await loader.deleteProjectSchedules(workspace, undefined, { includeUserSchedules: true });

      expect([...stored.keys()]).toEqual(['unrelated']);
    }, { realFiles: true });
  });

  it.each([true, false])('resolves intermediate links before parent segments (target exists=%s)', async (exists) => {
    await withConcurrentProject(async ({ dir, loader, stored }) => {
      const root = await fs.realpath(dir);
      const workspace = path.join(root, 'workspace');
      const hop = path.join(root, 'alias', 'hop');
      const deep = path.join(root, 'data', 'deep');
      const actual = path.join(root, 'data', 'external');
      const unrelated = path.join(root, 'alias', 'external');
      await fs.mkdir(deep, { recursive: true });
      if (exists) await fs.mkdir(actual);
      await fs.mkdir(unrelated, { recursive: true });
      const windows = process.platform === 'win32';
      await fs.symlink(deep, hop, windows ? 'junction' : 'dir');
      await fs.symlink(windows ? actual : `${hop}/../external`, workspace, windows ? 'junction' : 'dir');
      const schedule = projectSchedule({ desktop: false, feishu: false });
      stored.set('actual', { ...schedule, id: 'actual', workingDir: actual, source: 'user' });
      stored.set('unrelated', { ...schedule, id: 'unrelated', workingDir: unrelated, source: 'user' });

      await loader.deleteProjectSchedules(workspace, undefined, { includeUserSchedules: true });

      expect([...stored.keys()]).toEqual(['unrelated']);
    }, { realFiles: true });
  });

  it('deletes user and project schedules inside a removed workspace while preserving sibling directories and internal bot routines', async () => {
    await withConcurrentProject(async ({ dir, loader, stored }) => {
      const workspace = path.join(dir, 'buddy-workspace');
      const subdir = path.join(workspace, 'packages', 'app');
      const worktree = path.join(workspace, '.cindy-worktrees', 'wt-1');
      const siblingPrefix = `${workspace}-other`;
      const unrelated = path.join(dir, 'other-project');
      const workspaceAlias = process.platform === 'win32'
        ? workspace.toUpperCase().replace(/\\/g, '/') + '/'
        : `${workspace}/`;

      stored.set('proj-main', { ...projectSchedule({ desktop: false, feishu: false }), id: 'proj-main', workingDir: workspace, source: 'project', status: 'active' });
      stored.set('user-paused', { ...projectSchedule({ desktop: false, feishu: false }), id: 'user-paused', workingDir: workspaceAlias, source: 'user', status: 'paused' });
      stored.set('user-sub', { ...projectSchedule({ desktop: false, feishu: false }), id: 'user-sub', workingDir: subdir, source: 'user', status: 'active' });
      stored.set('user-wt', { ...projectSchedule({ desktop: false, feishu: false }), id: 'user-wt', workingDir: worktree, source: 'user', status: 'paused' });
      stored.set('bot-routine', { ...projectSchedule({ desktop: false, feishu: false }), id: 'bot-routine', workingDir: workspace, source: 'bot', status: 'active' });
      stored.set('user-sibling', { ...projectSchedule({ desktop: false, feishu: false }), id: 'user-sibling', workingDir: siblingPrefix, source: 'user', status: 'paused' });
      stored.set('proj-other', { ...projectSchedule({ desktop: false, feishu: false }), id: 'proj-other', workingDir: unrelated, source: 'project', status: 'active' });

      const deleted = await loader.deleteProjectSchedules(workspace, undefined, { includeUserSchedules: true });

      expect(deleted).toBe(4);
      expect([...stored.keys()].sort()).toEqual(['bot-routine', 'proj-other', 'user-sibling']);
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

describe('project automation read cache and atomic write boundaries', () => {
  function createSimpleLoader(stored: Schedule[] = [], logger = { warn: vi.fn(), debug: vi.fn() }) {
    const create = vi.fn(async (input: CreateScheduleInput) => {
      const saved = { ...projectSchedule({ desktop: true, feishu: false }), ...input, id: `schedule-${stored.length}` } as Schedule;
      stored.push(saved);
      return saved;
    });
    const update = vi.fn(async (id: string, patch: Partial<Schedule>) => {
      const current = stored.find((s) => s.id === id)!;
      Object.assign(current, patch);
      return current;
    });
    const remove = vi.fn(async (id: string) => {
      const index = stored.findIndex((s) => s.id === id);
      if (index >= 0) stored.splice(index, 1);
    });
    const loader = new ProjectAutomationLoader({
      scheduler: { create, update, delete: remove } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
      storage: { list: async () => stored } as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
      getDb: () => ({
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
      }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
      logger,
    });
    return { loader, logger, stored };
  }

  it('does not reuse or cache a stale in-flight read across a concurrent upsertSchedule', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-concurrent-rw-'));
    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const { loader } = createSimpleLoader();
    const realReadFile = fs.readFile.bind(fs);
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let pausedFirst = false;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (target, options) => {
      if (!pausedFirst && path.resolve(String(target)) === path.resolve(file)) {
        pausedFirst = true;
        readStarted.resolve();
        await releaseRead.promise;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return realReadFile(target, options as never);
    }) as typeof fs.readFile);
    try {
      const staleRead = loader.loadProjectSchedules(dir);
      await readStarted.promise;

      const added = projectConfig({ id: 'fresh-task', name: 'Fresh' });
      await loader.upsertSchedule(dir, added, { keepUnreadable: true });

      const immediateRead = await loader.loadProjectSchedules(dir);
      expect(immediateRead?.map((item) => item.id)).toEqual(['fresh-task']);

      releaseRead.resolve();
      expect(await staleRead).toBeNull();
      expect((await loader.loadProjectSchedules(dir))?.map((item) => item.id)).toEqual(['fresh-task']);
    } finally {
      releaseRead.resolve();
      readSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('does not let an older normal read overwrite the cache after a forced reconcile read', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-force-race-'));
    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const { loader } = createSimpleLoader();
    const v1 = projectConfig({ id: 'v1', name: 'Version 1' });
    const v2 = projectConfig({ id: 'v2', name: 'Version 2' });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [v1] }), 'utf8');

    const realReadFile = fs.readFile.bind(fs);
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let pausedFirst = false;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (target, options) => {
      if (!pausedFirst && path.resolve(String(target)) === path.resolve(file)) {
        pausedFirst = true;
        const snapshot = await realReadFile(target, options as never);
        readStarted.resolve();
        await releaseRead.promise;
        return snapshot;
      }
      return realReadFile(target, options as never);
    }) as typeof fs.readFile);
    try {
      const slowRead = loader.loadProjectSchedules(dir);
      await readStarted.promise;

      await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [v2] }), 'utf8');
      const reconciled = await loader.reconcile(dir);
      expect(reconciled.pendingImport?.schedules.map((item) => item.id)).toEqual(['v2']);

      releaseRead.resolve();
      expect((await slowRead)?.map((item) => item.id)).toEqual(['v1']);
      expect((await loader.loadProjectSchedules(dir))?.map((item) => item.id)).toEqual(['v2']);
    } finally {
      releaseRead.resolve();
      readSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent loadProjectSchedules onto an in-flight non-scoped forced reconcile read', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-force-first-'));
    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const { loader } = createSimpleLoader();
    const v2 = projectConfig({ id: 'v2', name: 'Version 2' });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [v2] }), 'utf8');

    const realReadFile = fs.readFile.bind(fs);
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let reads = 0;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(file)) {
        reads += 1;
        if (reads === 1) {
          readStarted.resolve();
          await releaseRead.promise;
        }
      }
      return realReadFile(target, options as never);
    }) as typeof fs.readFile);
    try {
      const reconciling = loader.reconcile(dir);
      await readStarted.promise;

      const concurrentRead = loader.loadProjectSchedules(dir);
      releaseRead.resolve();

      const [reconciled, loaded] = await Promise.all([reconciling, concurrentRead]);
      expect(reconciled.pendingImport?.schedules.map((item) => item.id)).toEqual(['v2']);
      expect(loaded?.map((item) => item.id)).toEqual(['v2']);
      expect((await loader.loadProjectSchedules(dir))?.map((item) => item.id)).toEqual(['v2']);
      expect(reads).toBe(1);
    } finally {
      releaseRead.resolve();
      readSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers immediately after a transient unreadable file or corrupt JSON without caching the failure', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-transient-read-'));
    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const { loader } = createSimpleLoader();
    const valid = projectConfig({ id: 'recovered', name: 'Recovered' });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [valid] }), 'utf8');
    const readSpy = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(
      Object.assign(new Error('temporarily locked'), { code: 'EBUSY' }),
    );
    try {
      expect(await loader.loadProjectSchedules(dir)).toBeNull();
      expect((await loader.loadProjectSchedules(dir))?.map((item) => item.id)).toEqual(['recovered']);

      await fs.writeFile(file, '{"version":1,"schedules":[', 'utf8');
      await loader.reconcile(dir);
      await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [valid] }), 'utf8');
      expect((await loader.loadProjectSchedules(dir))?.map((item) => item.id)).toEqual(['recovered']);
    } finally {
      readSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('invalidates cached reads across path casing variants on Windows', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-case-cache-'));
    const altDir = process.platform === 'win32'
      ? path.join(path.dirname(dir), path.basename(dir).toUpperCase())
      : `${dir}${path.sep}`;
    const { loader } = createSimpleLoader();
    try {
      expect(await loader.loadProjectSchedules(dir)).toBeNull();
      await loader.upsertSchedule(altDir, projectConfig({ id: 'after-case-write' }), { keepUnreadable: true });
      expect((await loader.loadProjectSchedules(dir))?.map((item) => item.id)).toEqual(['after-case-write']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('cleans up partial temp files and preserves the primary write error on atomic save failure', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'cindy-project-atomic-fail-'));
    const dir = path.join(root, 'workspace', 'project');
    const file = path.join(dir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const { loader, logger } = createSimpleLoader();
    const realWriteFile = fs.writeFile.bind(fs);
    const realRename = fs.rename.bind(fs);
    const realRm = fs.rm.bind(fs);
    try {
      await fs.mkdir(dir, { recursive: true });
      const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementationOnce((async (target, data, options) => {
        await realWriteFile(target, String(data).slice(0, 8), options as never);
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      }) as typeof fs.writeFile);
      await expect(loader.upsertSchedule(dir, projectConfig({ id: 'disk-full' }), { keepUnreadable: true }))
        .rejects.toMatchObject({ code: 'ENOSPC' });
      writeSpy.mockRestore();
      expect((await fs.readdir(path.dirname(file))).filter((name) => name.includes('.tmp.'))).toEqual([]);

      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(
        Object.assign(new Error('rename blocked'), { code: 'EPERM' }),
      );
      let leakedTempPath = '';
      const rmFailSpy = vi.spyOn(fs, 'rm').mockImplementationOnce(async (target) => {
        leakedTempPath = String(target);
        const inner = new AggregateError(
          [Object.assign(new Error("handle locked on '/Users/alice/private/lock.db'"), { code: 'EACCES' })],
          'unlink failed',
        );
        throw Object.assign(
          new Error(`cleanup busy, unlink '${leakedTempPath}'\nsecond line`, { cause: inner }),
          { code: 'EBUSY' },
        );
      });
      await expect(loader.upsertSchedule(dir, projectConfig({ id: 'rename-fail' }), { keepUnreadable: true }))
        .rejects.toMatchObject({ code: 'EPERM' });
      renameSpy.mockRestore();
      rmFailSpy.mockRestore();
      expect(logger.warn).toHaveBeenCalledWith(
        '[project-automation] write temp cleanup failed',
        expect.objectContaining({
          workingDir: maskPath(dir),
          error: expect.stringMatching(/cleanup busy, unlink '\.\.\.[\\/].*second line \(EBUSY\).*handle locked.*\(EACCES\)/),
        }),
      );
      const cleanupMeta = logger.warn.mock.calls.find(
        (call) => call[0] === '[project-automation] write temp cleanup failed',
      )?.[1] as { workingDir?: string; error?: string } | undefined;
      expect(cleanupMeta?.workingDir).toBe(maskPath(dir));
      expect(cleanupMeta?.workingDir).not.toBe(dir);
      expect(cleanupMeta?.error).not.toContain('\n');
      expect(cleanupMeta?.error).not.toContain(dir);
      expect(cleanupMeta?.error).not.toContain(leakedTempPath);
      expect(cleanupMeta?.error).not.toContain('/Users/alice');

      const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (String(target).includes('.tmp.')) {
          throw Object.assign(new Error('unexpected post-rename rm'), { code: 'EACCES' });
        }
        return realRm(target, options);
      });
      const renamePassSpy = vi.spyOn(fs, 'rename').mockImplementation((from, to) => realRename(from, to));
      try {
        await expect(loader.upsertSchedule(dir, projectConfig({ id: 'committed-ok' }), { keepUnreadable: true }))
          .resolves.toMatchObject({ inserted: 1 });
      } finally {
        renamePassSpy.mockRestore();
        rmSpy.mockRestore();
      }
    } finally {
      vi.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
