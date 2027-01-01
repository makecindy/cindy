import { expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Scheduler, type Schedule, type ScheduleStorage } from '@cindy/maker-scheduler';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths';
import { ProjectAutomationLoader } from '../../scheduler-host/project-automation-loader';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, ipcMain: {
  removeHandler: (name: string) => handlers.delete(name),
  handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
} }));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => 'local',
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../localDb/client/current', async (original) => ({
  ...await original<typeof import('../../localDb/client/current')>(),
  getDbClient: vi.fn(),
}));
vi.mock('../../device-link/broadcast-tap', () => ({ tapWindowBroadcast: vi.fn() }));

import { registerProjectAutomationIpc } from '../project-automation';

it('forwards discovery and explicit approval, rejecting invalid inputs and coded failures', async () => {
  const pending = [{ workingDir: '/project', configHash: 'snapshot', schedules: [], removedNames: ['Old'] }];
  const listPendingImports = vi.fn().mockResolvedValue(pending);
  const reconcile = vi.fn().mockResolvedValue({ pendingImport: pending[0] });
  registerProjectAutomationIpc(async () => ({ onEvent: () => () => {}, listPendingImports, reconcile } as unknown as ProjectAutomationLoader));
  const list = handlers.get('maker:project-automation:pending-imports')!;
  const apply = handlers.get('maker:project-automation:reconcile')!;
  expect(await list()).toEqual(pending);
  await apply({}, { workingDir: '/project' });
  expect(reconcile).toHaveBeenLastCalledWith('/project', undefined);
  await apply({}, { workingDir: '/project', approvedHash: 'snapshot' });
  expect(reconcile).toHaveBeenLastCalledWith('/project', 'snapshot');
  await expect(apply({}, { workingDir: '/project', approvedHash: true })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect(reconcile).toHaveBeenCalledTimes(2);
  listPendingImports.mockRejectedValueOnce(new Error('database unavailable'));
  await expect(list()).rejects.toMatchObject({ code: 'INTERNAL' });
});

it('registers before a slow loader and preserves the pending import until it is ready', async () => {
  let release!: (loader: ProjectAutomationLoader) => void;
  const ready = new Promise<ProjectAutomationLoader>(resolve => { release = resolve; });
  registerProjectAutomationIpc(() => ready);
  const pending = [{ workingDir: '/project', configHash: 'saved', schedules: [] }];
  const listPendingImports = vi.fn().mockResolvedValue(pending);
  const read = handlers.get('maker:project-automation:pending-imports')!();
  expect(listPendingImports).not.toHaveBeenCalled();
  release({ listPendingImports } as unknown as ProjectAutomationLoader);
  await expect(read).resolves.toEqual(pending);
});

it('returns startup failure without touching consent data or applying an import', async () => {
  registerProjectAutomationIpc(async () => {
    throw Object.assign(new Error('account changed'), { code: 'PRECONDITION_FAILED' });
  });
  await expect(handlers.get('maker:project-automation:reconcile')!({}, {
    workingDir: '/project', approvedHash: 'saved',
  })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

it.each(['truncated', 'schema', 'read failure', 'migration', 'valid', 'missing'])(
  'saves a project schedule through IPC with a %s configuration', async state => {
    const workingDir = await fs.mkdtemp(path.join(tmpdir(), 'project-schedule-save-'));
    const file = path.join(workingDir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const legacy = path.join(workingDir, '.xdmaker', 'automations', 'schedules.json');
    const config = { id: 'new-task', name: 'New', prompt: 'Run', cronExpr: '0 9 * * *' };
    const old = ['old-a', 'old-b'].map(id => ({ ...config, id }));
    const original = Buffer.from(state === 'truncated' ? '{"version":1,"schedules":[' : JSON.stringify({
      version: 1, schedules: state === 'schema' ? [...old, { id: 'invalid' }] : old,
    }) + '\n');
    const legacyBytes = Buffer.from(JSON.stringify({ version: 1, schedules: [old[0]] }));
    const stored: Schedule[] = [];
    const storage = {
      list: async () => stored,
      insert: async (schedule: Schedule) => { stored.push(schedule); return schedule; },
    };
    const scheduler = new Scheduler({ storage: storage as ScheduleStorage, runner: { fire: vi.fn() } });
    const loader = new ProjectAutomationLoader({
      scheduler, storage, logger: { warn: vi.fn() },
      getDb: () => { throw new Error('Unexpected consent write'); },
    });
    registerProjectAutomationIpc(async () => loader);
    const save = handlers.get('maker:project-automation:upsert-schedule')!;
    try {
      if (state !== 'missing') {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, original);
      }
      if (state === 'migration') {
        await fs.mkdir(path.dirname(legacy), { recursive: true });
        await fs.writeFile(legacy, legacyBytes);
      }
      if (state === 'read failure') {
        vi.spyOn(fs, 'readFile').mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'EACCES' }));
      }
      const result = save({}, { workingDir, config });
      if (state === 'valid' || state === 'missing') {
        await expect(result).resolves.toMatchObject({ inserted: 1 });
        expect(stored.map(s => s.projectConfigId)).toEqual([config.id]);
        expect(JSON.parse(await fs.readFile(file, 'utf8')).schedules).toEqual(state === 'valid' ? [...old, config] : [config]);
      } else {
        const kind = state === 'migration' ? 'migration-incomplete' : 'parse-error';
        await expect(result).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
          message: `Project schedules could not be read (${kind}). This change was not saved, and the existing file was left unchanged.`,
        });
        expect(await fs.readFile(file)).toEqual(original);
        if (state === 'migration') expect(await fs.readFile(legacy)).toEqual(legacyBytes);
        expect(stored).toEqual([]);
      }
    } finally {
      vi.restoreAllMocks();
      await fs.rm(workingDir, { recursive: true, force: true });
    }
  },
);
