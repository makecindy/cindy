import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { observeProcess, ownProcess } from '../proc-util';
import { spawnWindowsJobProcess } from '../windows-background-process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Schedule, ScheduleRun, ScheduleStorage } from '@cindy/maker-scheduler';
import { createSchedulerMcpServer } from '../../../../../../packages/lizi-mcps/src/cindy_schedulerMcpServer';
import { createSchedulerHost, type SchedulerHostRuntime, type SchedulerHostStartDeps } from '../index';
import { applyScheduledModelSelection, assertScheduledCompanionModelSupported, type ScheduledModelSelection } from '../../maker-ipc/scheduledModelSelection';

vi.mock('../project-automation-loader', () => ({ ProjectAutomationLoader: class {} }));

function memoryStorage() {
  const definitions = new Map<string, Schedule>();
  const runs = new Map<string, ScheduleRun>();
  const storage = {
    list: async () => [...definitions.values()],
    listActive: async () => [...definitions.values()].filter(s => s.status === 'active'),
    get: async (id: string) => definitions.get(id) ?? null,
    insert: async (s: Schedule) => { definitions.set(s.id, s); return s; },
    update: async (id: string, patch: Partial<Schedule>) => {
      const current = definitions.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch };
      definitions.set(id, updated);
      return updated;
    },
    delete: async (id: string) => { definitions.delete(id); },
    insertRun: async (run: ScheduleRun) => { runs.set(run.id, run); return run; },
    updateRun: async (id: string, patch: Partial<ScheduleRun>) => {
      const current = runs.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch };
      runs.set(id, updated);
      return updated;
    },
    listRuns: async (id: string) => [...runs.values()].filter(run => run.scheduleId === id),
    deleteRun: async () => null,
    markRunningAsInterrupted: async () => [],
    touchRunHeartbeats: async () => {},
    hasRunningRuns: async () => false,
    hasFreshRunningRuns: async () => false,
    hasUnfinishedRuns: async () => false,
    claimDueFire: async () => null,
    deleteOrphanRuns: async () => 0,
  } satisfies ScheduleStorage & { deleteOrphanRuns: () => Promise<number> };
  return { storage, definitions, runs };
}

async function fixture() {
  const memory = memoryStorage();
  const groups = new Set<string>();
  const row = { source: 'bot', agentKind: 'acp' as 'acp' | 'codex', status: 'active',
    providerId: 'acp-plugin:fixture:engine', agentDeviceId: null, remoteHostId: null };
  const applyModel = vi.fn(async () => {});
  const fire = vi.fn(async (schedule: Schedule) => {
    if (schedule.executionMode !== 'script' && schedule.modelAgentKind && schedule.model) {
      const selection: ScheduledModelSelection = { agentKind: schedule.modelAgentKind,
        model: schedule.model, providerId: schedule.providerId ?? null, effort: null, fastMode: false };
      await applyScheduledModelSelection(selection, {
        getTarget: async () => { assertScheduledCompanionModelSupported(row, schedule); return row; }, isBusy: () => false,
        resolveSelection: async route => route, applyModel,
        switchHarness: async () => ({ engineReady: true }),
      });
    }
    return { sessionId: 'companion' };
  });
  const runtime = {
    createStorage: () => memory.storage,
    createRunners: () => ({ notifier: { notify: async () => {} },
      promptRunner: { fire, attachScheduler: () => {}, validateModelSelection: async () => {} },
      scriptRunner: { fire, attachScheduler: () => {} } }),
    isPassive: () => true, dialogueWorkspaceRoots: () => [], onStarted: () => {},
    runInBackground: <T>(work: () => T) => work(),
    projectAutomations: false, beforeReset: async () => {},
    modelGroupExists: (id: string) => groups.has(id),
  } as unknown as SchedulerHostRuntime<SchedulerHostStartDeps>;
  const host = createSchedulerHost(runtime);
  const getDb = () => ({ select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) });
  const scheduler = await host.startScheduler({ getDb, maker: {}, logger: {} } as unknown as SchedulerHostStartDeps);
  const server = createSchedulerMcpServer({ getScheduler: () => scheduler }, {
    agentKind: 'codex', workingDir: '', sessionId: 'companion',
  });
  const client = new Client({ name: 'scheduler-admission-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'call_tool', arguments: { name, args } });
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  const close = async () => { await client.close(); await server.close(); await host.resetScheduler(); };
  return { ...memory, groups, row, fire, applyModel, call, close, scheduler };
}

const base = { name: 'Fixture automation', prompt: 'Fixture only', cronExpr: '0 9 * * *', timezone: 'UTC',
  manual: true, recurring: true, agentKind: 'codex', bindToCurrentSession: true };

describe('Desktop target admission through scheduler MCP', () => {
  it.skipIf(process.platform !== 'win32').each(['pause', 'delete'] as const)('%s reclaims a descendant after its root and fire have exited', async action => {
    const h = await fixture();
    let pid = 0;
    try {
      const created = await h.call('schedule_create', base);
      const id = created.data.id as string;
      h.fire.mockImplementationOnce(async () => {
        const code = "const p=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:true});console.log(p.pid);p.unref()";
        const job = spawnWindowsJobProcess({ file: process.execPath, args: ['-e', code], env: process.env });
        const owner = ownProcess(job);
        job.child.stderr!.resume();
        const [data] = await once(job.child.stdout!, 'data');
        pid = Number(String(data).trim());
        await owner.physicalCompletion;
        return { sessionId: 'companion' };
      });
      await h.scheduler.runNow(id);
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).not.toThrow();
      await h.scheduler[action](id);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      await h.close();
    }
  }, 15000);

  it.each(['pause', 'delete'] as const)('%s reclaims a real process after fire has returned', async action => {
    const h = await fixture();
    try {
      const created = await h.call('schedule_create', base);
      const id = created.data.id as string;
      let owner!: ReturnType<typeof observeProcess>;
      let child!: ReturnType<typeof spawn>;
      h.fire.mockImplementationOnce(async () => {
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true,
        });
        owner = observeProcess(child, 1000);
        await once(child, 'spawn');
        return { sessionId: 'companion' };
      });
      await h.scheduler.runNow(id);
      expect(child.exitCode).toBeNull();
      await h.scheduler[action](id);
      expect((await owner.physicalCompletion).kind).toBe('exit');
    } finally { await h.close(); }
  }, 15000);

  it('ignores inactive grouped fallbacks until the group is removed', async () => {
    const h = await fixture();
    try {
      h.groups.add('daily');
      const created = await h.call('schedule_create', { ...base, modelGroup: 'daily',
        modelAgentKind: 'codex', model: 'fallback', providerId: 'fallback-provider',
        modelAgentDeviceId: 'fallback-device', fastMode: 'ultrafast' });
      expect(created.ok).toBe(true);
      const id = created.data.id;
      expect((await h.call('schedule_update', { id, name: 'Renamed grouped task' })).ok).toBe(true);
      h.fire.mockResolvedValueOnce({ sessionId: 'companion' });
      await h.call('schedule_run_now', { id });
      expect([...h.runs.values()].at(-1)).toMatchObject({ status: 'success' });
      h.fire.mockClear();
      h.groups.delete('daily');
      const saved = structuredClone(h.definitions.get(id));
      expect(await h.call('schedule_update', { id, name: 'Rejected rename' })).toMatchObject({
        ok: false, code: 'UNSUPPORTED_CAPABILITY',
      });
      expect(h.definitions.get(id)).toEqual(saved);
      await h.call('schedule_run_now', { id });
      expect([...h.runs.values()].at(-1)).toMatchObject({ status: 'failed' });
      expect(h.fire).not.toHaveBeenCalled();
      h.groups.add('daily');
      expect((await h.call('schedule_update', { id, name: 'Restored group' })).ok).toBe(true);
    } finally { await h.close(); }
  });

  it.each([true, 'ultrafast'])('rejects a standalone speed override (%s) before saving or dispatching', async fastMode => {
    const h = await fixture();
    try {
      expect(await h.call('schedule_create', { ...base, fastMode })).toMatchObject({
        ok: false, code: 'UNSUPPORTED_CAPABILITY',
      });
      expect(h.definitions.size).toBe(0);
      const created = await h.call('schedule_create', { ...base, fastMode: false });
      const id = created.data.id;
      const saved = structuredClone(h.definitions.get(id));
      expect(await h.call('schedule_update', { id, fastMode })).toMatchObject({
        ok: false, code: 'UNSUPPORTED_CAPABILITY',
      });
      expect(h.definitions.get(id)).toEqual(saved);
      h.definitions.set(id, { ...h.definitions.get(id)!, fastMode } as Schedule);
      await h.call('schedule_run_now', { id });
      expect([...h.runs.values()].at(-1)).toMatchObject({ status: 'failed', errorMsg: expect.stringContaining('Clear the model override') });
      expect(h.fire).not.toHaveBeenCalled();
      expect((await h.call('schedule_update', { id, fastMode: false })).ok).toBe(true);
      await h.call('schedule_run_now', { id });
      expect([...h.runs.values()].at(-1)).toMatchObject({ status: 'success' });
    } finally { await h.close(); }
  });

  it('preserves unused model fields on script schedules bound to an ACP companion', async () => {
    const h = await fixture();
    try {
      const created = await h.call('schedule_create', { ...base, executionMode: 'script',
        workingDir: 'D:/fixture', scriptConfig: { command: 'echo fixture', timeoutMs: 1000 },
        modelAgentKind: 'codex', model: 'retained-model', providerId: 'retained-provider', fastMode: 'ultrafast' });
      expect(created.ok).toBe(true);
      const id = created.data.id;
      expect((await h.call('schedule_update', { id, name: 'Renamed script' })).ok).toBe(true);
      expect((await h.call('schedule_run_now', { id })).ok).toBe(true);
      expect([...h.runs.values()]).toEqual([expect.objectContaining({ status: 'success' })]);
      expect(h.applyModel).not.toHaveBeenCalled();
      expect(await h.call('schedule_update', { id, executionMode: 'agent' })).toMatchObject({
        ok: false, code: 'UNSUPPORTED_CAPABILITY',
      });
      expect(h.definitions.get(id)?.executionMode).toBe('script');
    } finally { await h.close(); }
  });

  it.each(['codex', 'acp'])('rejects %s overrides before create/update storage mutations and preserves inherited runs', async modelAgentKind => {
    const h = await fixture();
    try {
      const override = { modelAgentKind, model: 'other-model', providerId: h.row.providerId };
      expect(await h.call('schedule_create', { ...base, ...override })).toMatchObject({
        ok: false, code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('Clear the model override'),
      });
      expect(h.definitions.size).toBe(0);
      const created = await h.call('schedule_create', base);
      expect(created.ok).toBe(true);
      const saved = structuredClone(h.definitions.get(created.data.id));
      expect(await h.call('schedule_update', { id: created.data.id, ...override })).toMatchObject({
        ok: false, code: 'UNSUPPORTED_CAPABILITY',
      });
      expect(h.definitions.get(created.data.id)).toEqual(saved);
      expect((await h.call('schedule_run_now', { id: created.data.id })).ok).toBe(true);
      expect([...h.runs.values()]).toEqual([expect.objectContaining({ status: 'success', sessionId: 'companion' })]);
      expect(h.applyModel).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('rejects a stale binding after switching to ACP and allows clearing it in one update', async () => {
    const h = await fixture();
    try {
      h.row.agentKind = 'codex';
      const created = await h.call('schedule_create', { ...base, modelAgentKind: 'codex', model: 'model', providerId: 'provider' });
      expect(created.ok).toBe(true);
      h.row.agentKind = 'acp';
      await h.call('schedule_run_now', { id: created.data.id });
      expect([...h.runs.values()]).toEqual([expect.objectContaining({ status: 'failed', errorMsg: expect.stringContaining('Clear the model override') })]);
      expect(h.fire).not.toHaveBeenCalled();
      expect((await h.call('schedule_update', { id: created.data.id, modelAgentKind: null,
        model: null, providerId: null, effort: null, modelAgentDeviceId: null, fastMode: false })).ok).toBe(true);
      await h.call('schedule_run_now', { id: created.data.id });
      expect([...h.runs.values()].at(-1)).toMatchObject({ status: 'success' });
    } finally { await h.close(); }
  });
});
