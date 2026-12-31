import { describe, it, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { SCHEDULER_RUN_ID_VENDOR_OPTION, Scheduler } from '@cindy/maker-scheduler';
import type {
  CreateScheduleInput,
  ListFilter,
  Schedule,
  ScheduleRun,
} from '@cindy/maker-scheduler';
import type { ScheduleStorage } from '@cindy/maker-scheduler';
import type { FireContext, ScheduleRunner } from '@cindy/maker-scheduler';

import { createSchedulerMcpServer } from '../cindy_schedulerMcpServer.js';
import { createLiziMcpProviders } from '../providers.js';
import { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';
import { registerScheduleDeleteTool } from '../scheduler/delete.js';
import { registerScheduleNotifyCurrentRunTool } from '../scheduler/notifyCurrentRun.js';
import { registerSchedulePauseTool } from '../scheduler/pause.js';
import { registerScheduleSilenceCurrentRunTool } from '../scheduler/silenceCurrentRun.js';
import { registerScheduleCreateTool } from '../scheduler/create.js';
import { registerScheduleUpdateTool } from '../scheduler/update.js';
import { registerScheduleSetPreRunHookTool } from '../scheduler/setPreRunHook.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from '../types.js';
import type { HostToolRuntime } from '../host-tool-runtime.js';

class InMemoryStorage implements ScheduleStorage {
  schedules = new Map<string, Schedule>();
  runs = new Map<string, ScheduleRun>();

  async list(filter?: ListFilter): Promise<Schedule[]> {
    const all = [...this.schedules.values()];
    return filter?.status ? all.filter((s) => s.status === filter.status) : all;
  }
  async listActive(): Promise<Schedule[]> {
    return [...this.schedules.values()].filter((s) => s.status === 'active');
  }
  async get(id: string): Promise<Schedule | null> {
    const s = this.schedules.get(id);
    return s ? { ...s } : null;
  }
  async insert(schedule: Schedule): Promise<Schedule> {
    this.schedules.set(schedule.id, { ...schedule });
    return { ...schedule };
  }
  async update(id: string, patch: Partial<Schedule>): Promise<Schedule | null> {
    const ex = this.schedules.get(id);
    if (!ex) return null;
    const merged: Schedule = { ...ex, ...patch };
    this.schedules.set(id, merged);
    return { ...merged };
  }
  async delete(id: string): Promise<void> {
    this.schedules.delete(id);
  }
  async insertRun(run: ScheduleRun): Promise<ScheduleRun> {
    this.runs.set(run.id, { ...run });
    return { ...run };
  }
  async updateRun(id: string, patch: Partial<ScheduleRun>): Promise<ScheduleRun | null> {
    const ex = this.runs.get(id);
    if (!ex) return null;
    const merged: ScheduleRun = { ...ex, ...patch };
    this.runs.set(id, merged);
    return { ...merged };
  }
  async listRuns(scheduleId: string): Promise<ScheduleRun[]> {
    return [...this.runs.values()].filter((r) => r.scheduleId === scheduleId);
  }
  async deleteRun(id: string): Promise<ScheduleRun | null> {
    const ex = this.runs.get(id);
    if (!ex) return null;
    this.runs.delete(id);
    return { ...ex };
  }
  async markRunningAsInterrupted(): Promise<string[]> {
    return [];
  }
  async touchRunHeartbeats(): Promise<void> {}
  async hasRunningRuns(scheduleId?: string): Promise<boolean> {
    return [...this.runs.values()].some(
      (r) => r.status === 'running' && (scheduleId === undefined || r.scheduleId === scheduleId),
    );
  }
  async hasFreshRunningRuns(scheduleId: string, staleBefore: number): Promise<boolean> {
    return [...this.runs.values()].some((run) => run.scheduleId === scheduleId && run.status === 'running'
      && (run.heartbeatAt ?? run.firedAt) >= staleBefore);
  }
  async hasUnfinishedRuns(scheduleId: string): Promise<boolean> {
    return [...this.runs.values()].some((r) => r.scheduleId === scheduleId &&
      (r.status === 'running' || r.status === 'interrupted'));
  }
  async claimDueFire(id: string, expectedNextFireAt: number): Promise<Schedule | null> {
    const ex = this.schedules.get(id);
    if (!ex || ex.status !== 'active' || ex.nextFireAt !== expectedNextFireAt) return null;
    ex.nextFireAt = undefined;
    return { ...ex };
  }
}

class FakeClock {
  current = Date.UTC(2026, 0, 1, 0, 0, 30);
  now(): number {
    return this.current;
  }
}

function makeIdGen(): () => string {
  let n = 0;
  return () => `id-${++n}`;
}

const noopRunner: ScheduleRunner = {
  fire: async (s: Schedule, ctx: FireContext) => ({ sessionId: `sess-${s.id}-${ctx.runId}` }),
};

const baseCreate: CreateScheduleInput = {
  name: 'phase5-smoke',
  prompt: '/standup',
  kind: 'cron',
  cronExpr: '0 9 * * *',
  timezone: 'Asia/Shanghai',
  recurring: true,
  agentKind: 'claude-code',
  workingDir: 'D:/repo',
  useWorktree: false,
  notify: { desktop: true, feishu: false },
};

interface Harness {
  client: Client;
  hostTools: HostToolRuntime;
  scheduler: Scheduler;
  storage: InMemoryStorage;
  cleanup: () => Promise<void>;
}

async function makeHarness(opts?: {
  schedulerNotReady?: boolean;
  getSessionProject?: SchedulerMcpDeps['getSessionProject'];
  provisionDedicatedSession?: SchedulerMcpDeps['provisionDedicatedSession'];
  hookScript?: SchedulerMcpDeps['hookScript'];
  webhookManagement?: SchedulerMcpDeps['webhookManagement'];
  listModels?: SchedulerMcpDeps['listModels'];
  captureCindyGroupDeliveryOwner?: SchedulerMcpDeps['captureCindyGroupDeliveryOwner'];
  resolveCallerCompanionBotId?: SchedulerMcpDeps['resolveCallerCompanionBotId'];
  context?: Parameters<typeof createSchedulerMcpServer>[1];
}): Promise<Harness> {
  const storage = new InMemoryStorage();
  const clock = new FakeClock();
  const scheduler = new Scheduler({
    storage,
    runner: noopRunner,
    clock,
    generateId: makeIdGen(),
    tickIntervalMs: 60_000_000,
  });

  const server = createSchedulerMcpServer({
    getSessionProject: opts?.getSessionProject,
    provisionDedicatedSession: opts?.provisionDedicatedSession,
    hookScript: opts?.hookScript,
    webhookManagement: opts?.webhookManagement,
    listModels: opts?.listModels,
    captureCindyGroupDeliveryOwner: opts?.captureCindyGroupDeliveryOwner,
    resolveCallerCompanionBotId: opts?.resolveCallerCompanionBotId,
    getScheduler: () => {
      if (opts?.schedulerNotReady) {
        throw new Error('scheduler not started');
      }
      return scheduler;
    },
  }, opts?.context);

  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'phase5-smoke-client', version: '0.0.0' });

  await Promise.all([
    server.connect(serverTx),
    client.connect(clientTx),
  ]);

  return {
    client,
    hostTools: server.hostTools,
    scheduler,
    storage,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

type ToolResultEnvelope =
  | { ok: true; data: unknown }
  | { ok: false; code: string; message: string };

function parseToolResult(result: { content: unknown[]; isError?: boolean }): {
  envelope: ToolResultEnvelope;
  isError: boolean;
} {
  const first = result.content[0] as { type: string; text: string } | undefined;
  expect(first?.type).toBe('text');
  return {
    envelope: JSON.parse(first!.text) as ToolResultEnvelope,
    isError: result.isError === true,
  };
}

describe('cindy_scheduler MCP server (in-process smoke)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await makeHarness();
  });

  it('warns on persisted GitHub PR condition and script combinations without modifying the schedule', async () => {
    await h.cleanup();
    h = await makeHarness({ hookScript: {
      stabilizeCommand: async ({ command }) => command,
      install: async () => { throw new Error('not used'); },
    } });
    const call = async (name: string, args: Record<string, unknown>) => {
      const { envelope } = parseToolResult(await h.hostTools.call(name, args));
      if (!envelope.ok) throw new Error(envelope.message);
      return envelope.data as Schedule & { prTriggerPreRunHookWarning?: { message: string } };
    };
    const url = 'https://github.com/example/project/pull/1';
    const preRunHook = { command: 'node /repo/check.mjs' };
    try {
      const created = await call('schedule_create', { ...baseCreate, prTrigger: { url, change: 'review' }, preRunHook });
      const id = created.id;
      expect(created.prTriggerPreRunHookWarning?.message).toContain('any');
      expect(await h.scheduler.get(id)).toMatchObject({ prTrigger: { url, change: 'review' }, preRunHook });
      expect(await h.scheduler.get(id)).not.toHaveProperty('prTriggerPreRunHookWarning');
      expect((await call('schedule_update', { id, name: 'renamed' })).prTriggerPreRunHookWarning).toBeDefined();
      expect((await call('schedule_update', { id, manual: true })).prTriggerPreRunHookWarning?.message).toContain('仅');
      expect((await call('schedule_update', { id, manual: false, prTrigger: { url, change: 'any' } })).prTriggerPreRunHookWarning).toBeUndefined();
      expect((await call('schedule_update', { id, prTrigger: { url, change: 'ci' } })).prTriggerPreRunHookWarning).toBeDefined();
      expect((await call('schedule_update', { id, preRunHook: null })).prTriggerPreRunHookWarning).toBeUndefined();
      expect((await call('schedule_update', { id, preRunHook })).prTriggerPreRunHookWarning).toBeDefined();
      expect((await call('schedule_update', { id, prTrigger: null })).prTriggerPreRunHookWarning).toBeUndefined();
      const mr = await call('schedule_create', { ...baseCreate, prTrigger: { url: 'https://git.example.com/group/app/-/merge_requests/1', change: 'review' }, preRunHook });
      expect(mr.prTriggerPreRunHookWarning).toBeUndefined();
      const any = await call('schedule_create', { ...baseCreate, prTrigger: { url, change: 'any' }, preRunHook });
      expect(any.prTriggerPreRunHookWarning).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it('manages a schedule through the shared Host handlers without a current task', async () => {
    await h.cleanup();
    h = await makeHarness({ context: { agentKind: 'codex', workingDir: '', hostCaller: {
      kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1,
    } } });
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const { envelope, isError } = parseToolResult(await h.hostTools.call(tool, args));
      expect(isError).toBe(false);
      expect(envelope.ok).toBe(true);
      if (!envelope.ok) throw new Error(envelope.code);
      return envelope.data;
    };
    try {
      const created = await call('schedule_create', { ...baseCreate }) as Schedule;
      const id = created.id;
      expect(await call('schedule_list')).toEqual([created]);
      const optedIn = await call('schedule_list', { limit: 1 });
      expect(optedIn).toMatchObject([{ id, promptChars: created.prompt.length }]);
      expect((optedIn as Schedule[])[0]).not.toHaveProperty('prompt');
      expect(await call('schedule_update', { id, name: 'updated' })).toMatchObject({ id, name: 'updated' });
      expect(await call('schedule_pause', { id })).toMatchObject({ id, status: 'paused' });
      expect(await call('schedule_resume', { id })).toMatchObject({ id, status: 'active' });
      const run = await call('schedule_run_now', { id }) as { runId: string };
      expect(await call('schedule_list_runs', { scheduleId: id })).toEqual([
        expect.objectContaining({ id: run.runId, scheduleId: id, status: 'success' }),
      ]);
      const nativeRead = await h.client.callTool({ name: 'call_tool', arguments: { name: 'schedule_get', args: { id } } });
      expect(parseToolResult(nativeRead as { content: unknown[] }).envelope).toMatchObject({ ok: true, data: { id, name: 'updated', status: 'active' } });
      expect(await call('schedule_delete', { id })).toEqual({ deleted: id });
      expect(await call('schedule_list')).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('discovers account Webhook management and dispatches validated list/release/restore calls', async () => {
    await h.cleanup();
    const service = { list: vi.fn(async () => ({ used: 1, limit: 10, endpoints: [{ id: 'whk_old', deviceId: 'offline' }] })),
      release: vi.fn(async (_id: string) => {}), restore: vi.fn(async (_id: string) => {}) };
    h = await makeHarness({ webhookManagement: service });
    try {
      const discovered = await h.client.callTool({ name: 'list_tools', arguments: { category: 'scheduler' } });
      expect(JSON.stringify(discovered.content)).toContain('schedule_webhook_release');
      const list = await h.client.callTool({ name: 'call_tool', arguments: { name: 'schedule_webhook_list', args: {} } });
      expect(JSON.stringify(list.content)).toContain('offline');
      const bad = await h.client.callTool({ name: 'call_tool', arguments: { name: 'schedule_webhook_release', args: { id: '../secret' } } });
      expect(bad.isError).toBe(true);
      expect(service.release).not.toHaveBeenCalled();
      await h.client.callTool({ name: 'call_tool', arguments: { name: 'schedule_webhook_release', args: { id: 'whk_old' } } });
      expect(service.release).toHaveBeenCalledWith('whk_old');
      await h.client.callTool({ name: 'call_tool', arguments: { name: 'schedule_webhook_restore', args: { id: 's1' } } });
      expect(service.restore).toHaveBeenCalledWith('s1');
    } finally { await h.cleanup(); }
  });

  it('persists shared model selections and clears their location through MCP', async () => {
    try {
      const route = { modelAgentKind: 'codex', modelAgentDeviceId: 'shared:owner',
        model: 'shared-model', providerId: 'remote-provider', fastMode: 'ultrafast' };
      const result = await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'schedule_create', args: { ...baseCreate, ...route },
      } });
      expect(result.isError).not.toBe(true);
      const [created] = await h.storage.list();
      expect(created).toMatchObject(route);
      const updated = await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'schedule_update', args: { id: created.id, modelAgentDeviceId: null },
      } });
      expect(updated.isError).not.toBe(true);
      expect(await h.storage.get(created.id)).toMatchObject({ ...route, modelAgentDeviceId: undefined });
    } finally { await h.cleanup(); }
  });

  it('list_tools without category returns the scheduler category', async () => {
    const result = await h.client.callTool({ name: 'list_tools', arguments: {} });
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    const payload = JSON.parse(first.text) as {
      ok: boolean;
      categories: { name: string; tool_count: number; description: string }[];
    };
    expect(payload.ok).toBe(true);
    expect(payload.categories).toEqual([
      { name: 'scheduler', tool_count: 11, description: expect.stringMatching(/各自的电脑.*schedule_create.*只在本机/) },
    ]);
    expect(payload.categories[0].description).toMatch(/Webhook[^。；]*触发配置[^。；]*可指定电脑/);
    expect(payload.categories[0].description).toMatch(/密钥.*更换地址.*用户.*详情/);
    await h.cleanup();
  });

  it('advertises metadata discovery as read-only without marking the dispatcher read-only', async () => {
    try {
      const { tools } = await h.client.listTools();
      expect(tools.find((tool) => tool.name === 'list_tools')?.annotations).toMatchObject({
        readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
      });
      expect(tools.find((tool) => tool.name === 'call_tool')?.annotations?.readOnlyHint).not.toBe(true);
    } finally { await h.cleanup(); }
  });

  it.each(['schedule_create', 'schedule_update'])('describes %s including manual without changing a schedule', async (name) => {
    try {
      const result = await h.client.callTool({ name: 'list_tools', arguments: { name } });
      const metadata = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      expect(metadata).toMatchObject({ ok: true, tool: { name, inputSchema: { type: 'object' } } });
      expect(metadata.tool.inputSchema.properties).toHaveProperty('timezone');
      expect(metadata.tool.inputSchema.properties.manual).toMatchObject({ type: 'boolean', description: expect.any(String) });
      expect(metadata.tool.inputSchema.required).not.toContain('manual');
      const prDescription = metadata.tool.inputSchema.properties.prTrigger.description;
      expect(prDescription).toContain('review 不含 PR 对话区普通评论');
      expect(prDescription).toContain('包括 any');
      expect(metadata.tool.description).not.toContain('review 不含 PR 对话区普通评论');
      expect(prDescription).not.toContain('prTriggerPreRunHookWarning');
      expect(await h.storage.list()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('list_tools(category=scheduler) lists all 11 tools with top-level param signatures and schema hint', async () => {
    const result = await h.client.callTool({
      name: 'list_tools',
      arguments: { category: 'scheduler' },
    });
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    const payload = JSON.parse(first.text) as {
      ok: boolean;
      tools: { name: string; params: string[]; description: string }[];
      hint: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.hint).toContain('list_tools({name})');
    const names = payload.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'schedule_create',
      'schedule_delete',
      'schedule_get',
      'schedule_list',
      'schedule_list_runs',
      'schedule_notify_current_run',
      'schedule_pause',
      'schedule_resume',
      'schedule_run_now',
      'schedule_silence_current_run',
      'schedule_update',
    ]);
    const byName = new Map(payload.tools.map((t) => [t.name, t]));
    expect(byName.get('schedule_get')?.params).toEqual(['id', 'device?']);
    expect(byName.get('schedule_list_runs')?.params).toEqual(['scheduleId', 'runId?', 'limit?', 'device?']);
    expect(byName.get('schedule_update')?.params).toContain('id');
    expect(byName.get('schedule_update')?.params).toContain('name?');
    expect(byName.get('schedule_create')?.params).toContain('name');
    expect(byName.get('schedule_create')?.params).toContain('preRunHook?');
    for (const tool of payload.tools) {
      expect(Array.isArray(tool.params)).toBe(true);
    }
    await h.cleanup();
  });

  it('list_tools(category=scheduler) exposes schedule_set_pre_run_hook params and empty params for argless tools', async () => {
    await h.cleanup();
    h = await makeHarness({
      hookScript: {
        install: async () => ({
          command: 'node check.mjs',
          filePath: '/repo/scripts/schedule-checks/check.mjs',
          content: 'process.exit(0)',
          test: {
            status: 'passed',
            decision: 'run',
            exitCode: 0,
            timedOut: false,
            aborted: false,
            durationMs: 1,
            stdout: '',
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
          },
        }),
      },
      webhookManagement: {
        list: async () => ({ used: 0, limit: 10, endpoints: [] }),
        release: async () => {},
        restore: async () => {},
      },
    });
    try {
      const result = await h.client.callTool({
        name: 'list_tools',
        arguments: { category: 'scheduler' },
      });
      const payload = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as {
        ok: boolean;
        tools: { name: string; params: string[]; description: string }[];
      };
      expect(payload.ok).toBe(true);
      const byName = new Map(payload.tools.map((t) => [t.name, t]));
      expect(byName.get('schedule_set_pre_run_hook')?.params).toEqual([
        'scheduleId?',
        'script?',
        'description?',
        'workingDir?',
        'scheduleName?',
        'timeoutMs?',
      ]);
      expect(byName.get('schedule_set_pre_run_hook')?.description).toContain('scheduleName');
      expect(byName.get('schedule_set_pre_run_hook')?.description).toContain('Node ESM');
      expect(byName.get('schedule_set_pre_run_hook')?.description).toContain('timeoutMs');
      expect(byName.get('schedule_webhook_list')?.params).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });

  it('asks the host before each call and does not run a denied one', async () => {
    await h.cleanup();
    const storage = new InMemoryStorage();
    const scheduler = new Scheduler({
      storage, runner: noopRunner, clock: new FakeClock(), generateId: makeIdGen(), tickIntervalMs: 60_000_000,
    });
    const authorizeCall = vi.fn(async ({ tool }: { tool: string }) => (tool === 'schedule_create'
      ? { ok: false as const, errorCode: 'OWNER_TURN_REQUIRED', message: 'owner only' }
      : { ok: true as const }));
    const server = createSchedulerMcpServer({ getScheduler: () => scheduler, authorizeCall });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'scheduler-gate', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const denied = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_create', args: baseCreate as unknown as Record<string, unknown> },
      });
      const deniedPayload = JSON.parse((denied.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
      expect(deniedPayload).toMatchObject({ ok: false, errorCode: 'OWNER_TURN_REQUIRED' });
      expect(await scheduler.list()).toHaveLength(0);
      expect(authorizeCall).toHaveBeenCalledWith(expect.objectContaining({ server: 'cindy_scheduler', tool: 'schedule_create' }));

      const listed = await client.callTool({ name: 'call_tool', arguments: { name: 'schedule_list', args: {} } });
      expect(parseToolResult(listed as { content: unknown[]; isError?: boolean }).envelope).toMatchObject({ ok: true });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('call_tool(schedule_create) creates a schedule and schedule_list with compact=false returns it (same payload as scheduler.list)', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: baseCreate as unknown as Record<string, unknown> },
    });
    const { envelope, isError } = parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    );
    expect(isError).toBe(false);
    expect(envelope).toMatchObject({ ok: true });
    if (!envelope.ok) throw new Error('unreachable');
    const createdData = envelope.data as Schedule;
    expect(createdData.id).toBeDefined();
    expect(createdData.name).toBe('phase5-smoke');
    expect(createdData.cronExpr).toBe('0 9 * * *');
    expect(createdData.notify).toEqual({ desktop: true, feishu: false });
    expect(typeof createdData.nextFireAt).toBe('number');

    const listed = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_list', args: { compact: false } },
    });
    const listedEnv = parseToolResult(listed as { content: unknown[]; isError?: boolean }).envelope;
    if (!listedEnv.ok) throw new Error('unreachable');
    const fromMcp = listedEnv.data as Schedule[];
    const fromScheduler = await h.scheduler.list();
    expect(fromMcp).toEqual(fromScheduler);
    expect(fromMcp).toHaveLength(1);
    expect(fromMcp[0]).toEqual(createdData);

    const compactRes = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_list',
        args: { compact: true, targetSessionId: `dev-1::${createdData.targetSessionId ?? 'missing'}` },
      },
    });
    const compactEnv = parseToolResult(compactRes as { content: unknown[]; isError?: boolean }).envelope;
    expect(compactEnv.ok).toBe(true);
    if (compactEnv.ok) {
      const compactAll = await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_list', args: { compact: true } },
      });
      const compactAllEnv = parseToolResult(compactAll as { content: unknown[]; isError?: boolean }).envelope;
      expect(compactAllEnv.ok).toBe(true);
      if (compactAllEnv.ok) {
        const rows = compactAllEnv.data as Array<Record<string, unknown>>;
        expect(rows).toHaveLength(1);
        expect(rows[0].id).toBe(createdData.id);
        expect(rows[0].prompt).toBeUndefined();
        expect(rows[0].promptChars).toBe(createdData.prompt.length);
      }
    }

    await h.cleanup();
  });

  it('bounds the default page, walks tied timestamps exactly once and recovers the complete schedule by id', async () => {
    try {
      const prompt = '构造的长提示词'.repeat(220);
      const first = await h.scheduler.create({ ...baseCreate, prompt, manual: true });
      for (let i = 303; i >= 0; i--) {
        await h.storage.insert({ ...first, id: `row-${i}`, name: '长'.repeat(1000), workingDir: 'x'.repeat(5000) });
      }
      const ids: string[] = [];
      let offset = 0;
      do {
        const result = await h.client.callTool({ name: 'call_tool', arguments: {
          name: 'schedule_list', args: offset ? { offset } : {},
        } });
        const text = (result.content as Array<{ text: string }>)[0].text;
        expect(text.length).toBeLessThan(16000);
        expect(text).not.toContain(prompt);
        const { data, page } = JSON.parse(text);
        expect(page).toMatchObject({ total: 305, offset, limit: 10, compact: true });
        expect(data).toHaveLength(Math.min(10, 305 - offset));
        for (const row of data) {
          ids.push(row.id);
          expect(row.promptChars).toBe(prompt.length);
          if (row.id !== first.id) expect(row.truncatedFields).toEqual(['name', 'workingDir']);
        }
        expect(page.hasMore).toBe(ids.length < 305);
        expect(page.nextOffset).toBe(page.hasMore ? ids.length : null);
        offset = page.nextOffset;
      } while (offset);
      expect(ids).toEqual([...h.storage.schedules.keys()].sort((a, b) => a.localeCompare(b)));
      const detail = await h.hostTools.call('schedule_get', { id: ids[0] });
      expect(parseToolResult(detail).envelope).toMatchObject({ ok: true, data: { id: ids[0], prompt } });
    } finally {
      await h.cleanup();
    }
  });

  it('filters before slicing, handles past-end offsets and rejects invalid page bounds', async () => {
    try {
      const seed = await h.scheduler.create({ ...baseCreate, manual: true });
      for (const id of ['a', 'b', 'c']) {
        await h.storage.insert({ ...seed, id, status: 'paused', targetSessionId: 'target', prompt: 'Match ' + id });
      }
      const args = { targetSessionId: 'target', status: 'paused', query: 'MATCH', offset: 1, limit: 1 };
      const read = async (params: Record<string, unknown>) =>
        parseToolResult(await h.hostTools.call('schedule_list', params)).envelope;
      expect(await read(args)).toMatchObject({ data: [{ id: 'b' }], page: { total: 3, hasMore: true, nextOffset: 2 } });
      expect(await read({ ...args, offset: 4 })).toMatchObject({ data: [], page: { total: 3, hasMore: false, nextOffset: null } });
      for (const invalid of [{ limit: 0 }, { limit: 51 }, { offset: -1 }, { offset: 0.5 }]) {
        expect(await read(invalid)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      }
    } finally {
      await h.cleanup();
    }
  });

  it('preserves model selection warnings in compact lists and omits cleared warnings', async () => {
    try {
      const schedule = await h.scheduler.create(baseCreate);
      const warning = 'Clear the model override to use the ACP companion model.';
      await h.storage.update(schedule.id, { modelSelectionWarning: warning });
      for (const expectedWarning of [warning, undefined]) {
        for (const compact of [false, true]) {
          const result = await h.client.callTool({ name: 'call_tool', arguments: {
            name: 'schedule_list', args: { compact },
          } });
          const { envelope } = parseToolResult(result as { content: unknown[] });
          if (!envelope.ok) throw new Error('schedule_list failed');
          const rows = envelope.data as Array<Record<string, unknown>>;
          expect(rows).toHaveLength(1);
          expect(rows[0].id).toBe(schedule.id);
          if (expectedWarning) expect(rows[0].modelSelectionWarning).toBe(expectedWarning);
          else expect(rows[0]).not.toHaveProperty('modelSelectionWarning');
          if (compact) expect(rows[0]).not.toHaveProperty('prompt');
        }
        await h.storage.update(schedule.id, { modelSelectionWarning: undefined });
      }
    } finally {
      await h.cleanup();
    }
  });

  it('saves the creating task project independently of the requested checkout', async () => {
    await h.cleanup();
    const getSessionProject = vi.fn(async () => ({ projectDir: '/projects/app', remoteHostId: null }));
    h = await makeHarness({ getSessionProject, context: { agentKind: 'codex', workingDir: '/work', sessionId: 'creator' } });
    try {
      const result = await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'schedule_create', args: { ...baseCreate, workingDir: '/checkouts/pr' },
      } });
      expect(parseToolResult(result as { content: unknown[] }).isError).toBe(false);
      expect(getSessionProject).toHaveBeenCalledWith('creator');
      expect(await h.scheduler.list()).toMatchObject([{ workingDir: '/checkouts/pr', inheritedProjectDir: '/projects/app' }]);
    } finally {
      await h.cleanup();
    }
  });

  it('call_tool(schedule_create) accepts agentKind: pi as a first-class scheduled agent', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_create',
        args: { ...baseCreate, name: 'pi-scheduled', agentKind: 'pi' } as unknown as Record<string, unknown>,
      },
    });
    const { envelope, isError } = parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    );
    expect(isError).toBe(false);
    expect(envelope).toMatchObject({ ok: true });
    if (!envelope.ok) throw new Error('unreachable');
    const createdData = envelope.data as Schedule;
    expect(createdData.agentKind).toBe('pi');

    await h.cleanup();
  });

  it.each([
    { executionMode: 'agent' as const, intervalMs: undefined },
    { executionMode: 'script' as const, intervalMs: 600_000 },
  ])('manual switches preserve scheduling settings: %j', async ({ executionMode, intervalMs }) => {
    const call = async (name: string, args: Record<string, unknown>): Promise<Schedule> => {
      const { envelope, isError } = parseToolResult(await h.client.callTool({
        name: 'call_tool', arguments: { name, args },
      }) as { content: unknown[]; isError?: boolean });
      expect(isError).toBe(false);
      expect(envelope.ok).toBe(true);
      if (!envelope.ok) throw new Error(envelope.code);
      return envelope.data as Schedule;
    };
    try {
      const input = { ...baseCreate, executionMode, intervalMs,
        ...(executionMode === 'script' ? { scriptConfig: { command: 'node job.mjs', capabilities: [] } } : {}),
        webhookTrigger: { source: { preset: 'gitlab-token' }, events: ['merge_request'] },
      };
      const timed = await call('schedule_create', input);
      expect(timed.manual).toBe(false);
      expect(typeof timed.nextFireAt).toBe('number');

      const eventOnly = await call('schedule_create', { ...input, manual: true });
      expect(eventOnly.manual).toBe(true);
      expect(eventOnly.nextFireAt).toBeUndefined();
      expect(await h.storage.get(eventOnly.id)).toMatchObject({ manual: true, nextFireAt: undefined });

      const renamed = await call('schedule_update', { id: eventOnly.id, name: 'renamed' });
      expect(renamed.manual).toBe(true);
      expect(renamed.nextFireAt).toBeUndefined();
      expect(renamed.webhookTrigger).toEqual(eventOnly.webhookTrigger);

      const restored = await call('schedule_update', { id: eventOnly.id, manual: false });
      expect(restored.manual).toBe(false);
      expect(restored.nextFireAt).toBe(timed.nextFireAt);
      expect(restored.intervalMs).toBe(intervalMs);
      expect(restored.webhookTrigger).toEqual(eventOnly.webhookTrigger);

      await call('schedule_update', { id: eventOnly.id, manual: true, webhookTrigger: null });
      const stored = await h.storage.get(eventOnly.id);
      expect(stored).toMatchObject({ manual: true, nextFireAt: undefined, webhookTrigger: undefined });
      expect(stored?.intervalMs).toBe(intervalMs);
      expect(stored?.cronExpr).toBe(input.cronExpr);
      expect(stored?.executionMode).toBe(executionMode);
    } finally { await h.cleanup(); }
  });

  it('manual keeps the Webhook one-time constraint and strict boolean validation', async () => {
    const call = async (name: string, args: Record<string, unknown>) => parseToolResult(
      await h.client.callTool({ name: 'call_tool', arguments: { name, args } }) as { content: unknown[]; isError?: boolean },
    );
    try {
      const input = { ...baseCreate, recurring: false, webhookTrigger: { events: ['issues.opened'] } };
      const rejection = { ok: false, code: 'INTERNAL', message: 'webhook trigger requires a recurring schedule' };
      expect((await call('schedule_create', { ...input, manual: false })).envelope)
        .toMatchObject(rejection);
      expect(await h.storage.list()).toEqual([]);
      const { envelope } = await call('schedule_create', { ...input, manual: true });
      expect(envelope.ok).toBe(true);
      if (!envelope.ok) throw new Error(envelope.code);
      const created = envelope.data as Schedule;
      expect((await call('schedule_update', { id: created.id, manual: false })).envelope)
        .toMatchObject(rejection);
      expect(await h.storage.get(created.id)).toMatchObject({ manual: true, nextFireAt: undefined });
      for (const manual of [null, 'true']) {
        expect((await call('schedule_create', { ...input, manual })).envelope)
          .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
        expect((await call('schedule_update', { id: created.id, manual })).envelope)
          .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      }
    } finally { await h.cleanup(); }
  });

  it('call_tool(schedule_create) accepts intervalMs and schedules first fire relative to creation time', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_create',
        args: {
          ...baseCreate,
          cronExpr: '*/10 * * * *',
          intervalMs: 10 * 60_000,
        } as unknown as Record<string, unknown>,
      },
    });
    const { envelope, isError } = parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    );
    expect(isError).toBe(false);
    expect(envelope).toMatchObject({ ok: true });
    if (!envelope.ok) throw new Error('unreachable');
    const createdData = envelope.data as Schedule;
    expect(createdData.intervalMs).toBe(10 * 60_000);
    expect(createdData.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10, 30));

    await h.cleanup();
  });

  it('call_tool(schedule_update) accepts intervalMs and reschedules from now', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: baseCreate as unknown as Record<string, unknown> },
    });
    const createdData = (parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    ).envelope as { ok: true; data: Schedule }).data;

    const updated = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_update',
        args: {
          id: createdData.id,
          cronExpr: '*/10 * * * *',
          intervalMs: 10 * 60_000,
        },
      },
    });
    const { envelope, isError } = parseToolResult(
      updated as { content: unknown[]; isError?: boolean },
    );
    expect(isError).toBe(false);
    expect(envelope).toMatchObject({ ok: true });
    if (!envelope.ok) throw new Error('unreachable');
    const updatedData = envelope.data as Schedule;
    expect(updatedData.intervalMs).toBe(10 * 60_000);
    expect(updatedData.nextFireAt).toBe(Date.UTC(2026, 0, 1, 0, 10, 30));

    await h.cleanup();
  });

  it('call_tool(schedule_create) with intervalMs rejects invalid cronExpr (INVALID_PARAMS)', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_create',
        args: {
          ...baseCreate,
          cronExpr: 'not a cron',
          intervalMs: 10 * 60_000,
        } as unknown as Record<string, unknown>,
      },
    });
    const { envelope, isError } = parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    );
    expect(isError).toBe(true);
    expect(envelope).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });

    await h.cleanup();
  });

  it('call_tool(schedule_create) with intervalMs rejects invalid timezone (INVALID_PARAMS)', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_create',
        args: {
          ...baseCreate,
          cronExpr: '*/10 * * * *',
          timezone: 'Not/AZone',
          intervalMs: 10 * 60_000,
        } as unknown as Record<string, unknown>,
      },
    });
    const { envelope, isError } = parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    );
    expect(isError).toBe(true);
    expect(envelope).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });

    await h.cleanup();
  });

  it('call_tool(schedule_update) with intervalMs rejects invalid cronExpr (INVALID_PARAMS)', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: baseCreate as unknown as Record<string, unknown> },
    });
    const createdData = (parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    ).envelope as { ok: true; data: Schedule }).data;

    const updated = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_update',
        args: {
          id: createdData.id,
          cronExpr: 'bogus */10',
          intervalMs: 10 * 60_000,
        },
      },
    });
    const { envelope, isError } = parseToolResult(
      updated as { content: unknown[]; isError?: boolean },
    );
    expect(isError).toBe(true);
    expect(envelope).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });

    await h.cleanup();
  });

  it('call_tool(schedule_run_now) returns runId, does not change nextFireAt, and list_runs sees the run', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: baseCreate as unknown as Record<string, unknown> },
    });
    const createdData = (parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    ).envelope as { ok: true; data: Schedule }).data;
    const before = createdData.nextFireAt;

    const runResult = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_run_now', args: { id: createdData.id } },
    });
    const runEnv = parseToolResult(
      runResult as { content: unknown[]; isError?: boolean },
    ).envelope as { ok: true; data: { runId: string } };
    expect(typeof runEnv.data.runId).toBe('string');
    expect(runEnv.data.runId).toBeTruthy();

    const after = await h.scheduler.get(createdData.id);
    expect(after?.nextFireAt).toBe(before);

    const runs = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_list_runs', args: { scheduleId: createdData.id } },
    });
    const runsEnv = parseToolResult(runs as { content: unknown[]; isError?: boolean }).envelope as {
      ok: true;
      data: ScheduleRun[];
    };
    expect(runsEnv.data).toHaveLength(1);
    expect(runsEnv.data[0].status).toBe('success');
    expect(runsEnv.data[0].sessionId).toContain('sess-');

    await h.cleanup();
  });

  it('call_tool(unknown name) returns UNKNOWN_TOOL with the available list', async () => {
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_does_not_exist', args: {} },
    });
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    const payload = JSON.parse(first.text) as {
      ok: false;
      errorCode: string;
      data: { available: string[] };
    };
    expect(result.isError).toBe(true);
    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('UNKNOWN_TOOL');
    expect(payload.data.available).toContain('schedule_create');
    await h.cleanup();
  });

  it('explains omitted args once per session and preserves no-argument reads', async () => {
    let sessionId = 'synthetic-A';
    const other = await makeHarness({ context: {
      agentKind: 'codex', workingDir: '',
      getSessionContext: () => ({ agentKind: 'codex', workingDir: '', sessionId }),
    } });
    const get = async (client: Client, args?: Record<string, unknown>) => {
      const result = await client.callTool({
        name: 'call_tool', arguments: { name: 'schedule_get', ...(args && { args }) },
      });
      expect(result.isError).toBe(true);
      const payload = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      expect(payload).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', data: {
        received: [], validation_errors: [expect.objectContaining({ path: ['id'] })],
      } });
      return payload.data;
    };
    try {
      const first = await get(h.client);
      expect(first).toMatchObject({ missing: ['args'], schema: {
        required: ['id'], properties: { id: { type: 'string' }, device: { type: 'string' } },
      } });
      expect(first.hint).toContain('"name":"schedule_get","args":{"id":');
      const repeated = await get(h.client);
      expect(repeated.schema).toBeUndefined();
      expect(repeated.hint).not.toMatch(/重试|retry/i);
      expect(await get(other.client)).toMatchObject({ schema: first.schema });
      expect((await get(other.client)).schema).toBeUndefined();
      sessionId = 'synthetic-B';
      expect(await get(other.client)).toMatchObject({ schema: first.schema });
      const empty = await get(h.client, {});
      expect(empty.missing).toBeUndefined();
      expect(empty.schema).toEqual(first.schema);
      const example = JSON.parse(first.hint.slice(first.hint.indexOf('{')));
      example.args.id = 'synthetic-id';
      const corrected = await h.client.callTool({ name: 'call_tool', arguments: example });
      expect(corrected.isError).not.toBe(true);
      for (const args of [{ name: 'schedule_list' }, { name: 'schedule_list', args: {} }]) {
        const result = await h.client.callTool({ name: 'call_tool', arguments: args });
        expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toMatchObject({
          ok: true, data: [],
        });
      }
    } finally {
      await Promise.all([h.cleanup(), other.cleanup()]);
    }
  });

  it('call_tool(schedule_create, missing required field) returns INVALID_ARGS with schema', async () => {
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: { name: 'x' } },
    });
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    const payload = JSON.parse(first.text) as {
      ok: false;
      errorCode: string;
      data: { schema: unknown; validation_errors: unknown[] };
    };
    expect(result.isError).toBe(true);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect(payload.data.schema).toBeDefined();
    expect(Array.isArray(payload.data.validation_errors)).toBe(true);
    await h.cleanup();
  });

  it('call_tool(schedule_create, invalid effort) — non-whitelist effort caught at zod (INVALID_ARGS)', async () => {
    const args = { ...baseCreate, effort: 'turbo' } as unknown as Record<string, unknown>;
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args },
    });
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    const payload = JSON.parse(first.text) as { ok: false; errorCode: string };
    expect(result.isError).toBe(true);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    await h.cleanup();
  });

  it('call_tool(schedule_get, non-existent id) returns ok:true data:null (Scheduler.get is null-safe)', async () => {
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_get', args: { id: 'does-not-exist' } },
    });
    const env = parseToolResult(result as { content: unknown[]; isError?: boolean }).envelope;
    expect(env).toEqual({ ok: true, data: null, scope: 'local' });
    await h.cleanup();
  });

  it('call_tool(schedule_run_now, non-existent id) returns NOT_FOUND', async () => {
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_run_now', args: { id: 'does-not-exist' } },
    });
    const env = parseToolResult(result as { content: unknown[]; isError?: boolean }).envelope;
    expect(env).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    if (env.ok) throw new Error('unreachable');
    expect(env.message).toMatch(/not found/i);
    await h.cleanup();
  });

  it('call_tool(schedule_delete, non-existent id) returns NOT_FOUND', async () => {
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_delete', args: { id: 'does-not-exist' } },
    });
    const env = parseToolResult(result as { content: unknown[]; isError?: boolean }).envelope;
    expect(env).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    if (env.ok) throw new Error('unreachable');
    expect(env.message).toMatch(/not found/i);
    await h.cleanup();
  });

  const scriptCreate = {
    name: 'script-task',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    agentKind: 'codex',
    workingDir: 'D:/repo',
    notify: { desktop: true, feishu: false },
    executionMode: 'script',
    scriptConfig: { command: 'python auto.py', capabilities: ['jira.read', 'sessions.dispatch'] },
  } as unknown as Record<string, unknown>;

  it('call_tool(schedule_create, executionMode=script) creates a script schedule without prompt', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: scriptCreate },
    });
    const { envelope, isError } = parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    );
    expect(isError).toBe(false);
    if (!envelope.ok) throw new Error('unreachable');
    const data = envelope.data as Schedule;
    expect(data.executionMode).toBe('script');
    expect(data.scriptConfig).toEqual({
      command: 'python auto.py',
      capabilities: ['jira.read', 'sessions.dispatch'],
    });
    expect(data.prompt).toBe('');
    expect(data.workspaceKind).toBe('project');
    await h.cleanup();
  });

  it.each(['schedule_create', 'schedule_update'] as const)('%s persists the shared host-read capabilities', async tool => {
    try {
      const scriptConfig = { command: 'node read.mjs', capabilities: ['settings.read', 'usage.read'] };
      const seed = tool === 'schedule_update' ? await h.scheduler.create({
        ...baseCreate, executionMode: 'script', scriptConfig: { command: 'node old.mjs', capabilities: [] },
      }) : undefined;
      const { envelope, isError } = parseToolResult(await h.client.callTool({ name: 'call_tool', arguments: {
        name: tool, args: tool === 'schedule_create' ? { ...scriptCreate, scriptConfig } : { id: seed!.id, scriptConfig },
      } }) as { content: unknown[]; isError?: boolean });
      expect(isError).toBe(false);
      expect(envelope).toMatchObject({ ok: true, data: { scriptConfig } });
      if (!envelope.ok) throw new Error('unexpected validation failure');
      const saved = await h.storage.get((envelope.data as Schedule).id);
      expect(saved?.scriptConfig).toEqual(scriptConfig);
    } finally {
      await h.cleanup();
    }
  });

  it('call_tool(schedule_create, script without scriptConfig) returns INVALID_PARAMS', async () => {
    const { scriptConfig: _omit, ...rest } = scriptCreate;
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: rest },
    });
    const env = parseToolResult(result as { content: unknown[]; isError?: boolean }).envelope;
    expect(env).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    if (env.ok) throw new Error('unreachable');
    expect(env.message).toContain('scriptConfig.command');
    await h.cleanup();
  });

  it('call_tool(schedule_create, script + persistent-session/worktree combos) returns INVALID_PARAMS', async () => {
    for (const extra of [
      { persistentSession: true },
      { useWorktree: true },
    ]) {
      const result = await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_create', args: { ...scriptCreate, ...extra } },
      });
      const env = parseToolResult(result as { content: unknown[]; isError?: boolean }).envelope;
      expect(env).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    }
    await h.cleanup();
  });

  it('call_tool(schedule_create, agent mode without prompt) returns INVALID_PARAMS', async () => {
    const { prompt: _omit, ...rest } = baseCreate as unknown as Record<string, unknown>;
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: rest },
    });
    const env = parseToolResult(result as { content: unknown[]; isError?: boolean }).envelope;
    expect(env).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    if (env.ok) throw new Error('unreachable');
    expect(env.message).toContain('prompt');
    await h.cleanup();
  });

  it('call_tool(schedule_update) can switch an agent schedule to script mode and back', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: baseCreate as unknown as Record<string, unknown> },
    });
    const createdData = (parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    ).envelope as { ok: true; data: Schedule }).data;

    const toScript = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_update',
        args: {
          id: createdData.id,
          executionMode: 'script',
          scriptConfig: { command: 'node run.mjs', capabilities: [] },
        },
      },
    });
    const scriptEnv = parseToolResult(toScript as { content: unknown[]; isError?: boolean }).envelope;
    if (!scriptEnv.ok) throw new Error(`unexpected: ${JSON.stringify(scriptEnv)}`);
    expect((scriptEnv.data as Schedule).executionMode).toBe('script');
    expect((scriptEnv.data as Schedule).scriptConfig?.command).toBe('node run.mjs');

    const badClear = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_update',
        args: { id: createdData.id, scriptConfig: null },
      },
    });
    const badEnv = parseToolResult(badClear as { content: unknown[]; isError?: boolean }).envelope;
    expect(badEnv).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    if (badEnv.ok) throw new Error('unreachable');
    expect(badEnv.message).toMatch(/script execution/i);

    const toAgent = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_update',
        args: { id: createdData.id, executionMode: 'agent', scriptConfig: null },
      },
    });
    const agentEnv = parseToolResult(toAgent as { content: unknown[]; isError?: boolean }).envelope;
    if (!agentEnv.ok) throw new Error(`unexpected: ${JSON.stringify(agentEnv)}`);
    expect((agentEnv.data as Schedule).executionMode).toBe('agent');
    expect((agentEnv.data as Schedule).scriptConfig).toBeUndefined();

    await h.cleanup();
  });

  it('unbinds a plugin schedule following its target and dispatches a fresh default route', async () => {
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await h.client.callTool({ name: 'call_tool', arguments: { name, args } });
      const { envelope } = parseToolResult(result as { content: unknown[] });
      if (!envelope.ok) throw new Error(envelope.message);
      return envelope.data as Schedule;
    };
    const fire = vi.spyOn(noopRunner, 'fire');
    try {
      const { id } = await call('schedule_create', {
        ...baseCreate, manual: true, name: '解绑边界验证', prompt: '回复 OK', agentKind: 'acp',
        modelAgentKind: 'acp', providerId: 'acp-plugin:_ns__local__e2e-engine-fixture:e2e-ready', model: 'e2e-fast',
      });
      await call('schedule_update', { id, targetSessionId: 'buddy' });
      const bound = await call('schedule_get', { id });
      expect(bound.targetSessionId).toBe('buddy');
      expect(bound.modelAgentKind).toBeUndefined();
      await call('schedule_update', { id, targetSessionId: null });
      const fresh = await call('schedule_get', { id });
      expect(fresh.agentKind).toBe('claude-code');
      for (const key of ['targetSessionId', 'modelAgentKind', 'model', 'providerId'] as const) {
        expect(fresh[key]).toBeUndefined();
      }
      await call('schedule_run_now', { id });
      expect(fire).toHaveBeenCalledOnce();
      expect(fire.mock.calls[0][0]).toMatchObject({
        id, agentKind: 'claude-code', targetSessionId: undefined, modelAgentKind: undefined,
        model: undefined, providerId: undefined,
      });
    } finally {
      fire.mockRestore();
      await h.cleanup();
    }
  });

  it('call_tool(schedule_update, targetSessionId=null) preserves a binding when switching to script, and explicitly unbinds with null', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_create',
        args: { ...baseCreate, targetSessionId: 'sess-bound-1' } as unknown as Record<string, unknown>,
      },
    });
    const createdEnv = parseToolResult(created as { content: unknown[]; isError?: boolean }).envelope;
    if (!createdEnv.ok) throw new Error(`unexpected: ${JSON.stringify(createdEnv)}`);
    expect((createdEnv.data as Schedule).targetSessionId).toBe('sess-bound-1');
    const id = (createdEnv.data as Schedule).id;

    const stillBound = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_update',
        args: {
          id,
          executionMode: 'script',
          scriptConfig: { command: 'node run.mjs', capabilities: [] },
        },
      },
    });
    const stillBoundEnv = parseToolResult(stillBound as { content: unknown[]; isError?: boolean }).envelope;
    expect(stillBoundEnv).toMatchObject({ ok: true, data: { executionMode: 'script', targetSessionId: 'sess-bound-1' } });

    const unboundToScript = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'schedule_update',
        args: {
          id,
          targetSessionId: null,
          executionMode: 'script',
          scriptConfig: { command: 'node run.mjs', capabilities: [] },
        },
      },
    });
    const okEnv = parseToolResult(unboundToScript as { content: unknown[]; isError?: boolean }).envelope;
    if (!okEnv.ok) throw new Error(`unexpected: ${JSON.stringify(okEnv)}`);
    expect((okEnv.data as Schedule).executionMode).toBe('script');
    expect((okEnv.data as Schedule).targetSessionId).toBeUndefined();

    await h.cleanup();
  });
});

describe('cindy_scheduler MCP server — SCHEDULER_NOT_READY', () => {
  it('returns SCHEDULER_NOT_READY when getScheduler() throws "scheduler not started"', async () => {
    const h = await makeHarness({ schedulerNotReady: true });
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_list', args: {} },
    });
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    const payload = JSON.parse(first.text) as { ok: false; code: string; message: string };
    expect(result.isError).toBe(true);
    expect(payload.code).toBe('SCHEDULER_NOT_READY');
    expect(payload.message).toMatch(/scheduler not started/i);
    await h.cleanup();
  });
});

describe('schedule_silence_current_run — runId resolution branches', () => {
  interface FakeScheduler {
    resolveInflightRunForSession: (sessionId: string) => string | undefined;
    silenceRun: (runId: string) => boolean;
    silencedArg?: string;
  }

  function setup(opts: {
    sessionId?: string;
    inflightRunForSession?: string | undefined;
    silenceReturns?: boolean | ((runId: string) => boolean);
    vendorRunId?: string;
  }) {
    const fake: FakeScheduler = {
      resolveInflightRunForSession: () => opts.inflightRunForSession,
      silenceRun: (runId: string) => {
        fake.silencedArg = runId;
        return typeof opts.silenceReturns === 'function'
          ? opts.silenceReturns(runId)
          : (opts.silenceReturns ?? true);
      },
    };
    const registry = new SchedulerToolRegistry();
    const sessionCtx: LiziMcpSessionContext = {
      agentKind: 'claude-code',
      workingDir: '/x',
      sessionId: opts.sessionId,
      vendorOptions: opts.vendorRunId
        ? { [SCHEDULER_RUN_ID_VENDOR_OPTION]: opts.vendorRunId }
        : undefined,
    };
    registerScheduleSilenceCurrentRunTool(
      registry,
      { getScheduler: () => fake as never },
      () => sessionCtx,
    );
    return { fake, registry };
  }

  async function callSilence(
    registry: SchedulerToolRegistry,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; data?: unknown; code?: string; message?: string }> {
    const res = await registry.call('schedule_silence_current_run', args);
    const text = (res.content[0] as { text: string }).text;
    return JSON.parse(text);
  }

  it('sessionId 已知 + 有 in-flight run → 解析并静默该 run(忽略传入的 runId)', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: 'run-owned',
    });
    const env = await callSilence(registry, { runId: 'run-someone-else' });
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ silenced: true, runId: 'run-owned' });
    expect(fake.silencedArg).toBe('run-owned');
  });

  it('sessionId 已知 + 无 in-flight run → NOT_FOUND(不回退到传入 runId)', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: undefined,
    });
    const env = await callSilence(registry, { runId: 'run-x' });
    expect(env.ok).toBe(false);
    expect(env.code).toBe('NOT_FOUND');
    expect(fake.silencedArg).toBeUndefined();
  });

  it('session map 丢失 + host-owned runId 存在 → 静默权威 run', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: undefined,
      vendorRunId: 'run-after-auto-resume',
    });
    const env = await callSilence(registry, { runId: 'run-incorrect' });
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ silenced: true, runId: 'run-after-auto-resume' });
    expect(fake.silencedArg).toBe('run-after-auto-resume');
  });

  it('host-owned runId 已过期 + session map 已恢复 → 回退到当前 run', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: 'run-current',
      vendorRunId: 'run-stale',
      silenceReturns: (runId) => runId === 'run-current',
    });
    const env = await callSilence(registry, {});
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ silenced: true, runId: 'run-current' });
    expect(fake.silencedArg).toBe('run-current');
  });

  it('sessionId 未知 + 传了 runId → 回退用该 runId 静默', async () => {
    const { fake, registry } = setup({ sessionId: undefined });
    const env = await callSilence(registry, { runId: 'run-fallback' });
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ silenced: true, runId: 'run-fallback' });
    expect(fake.silencedArg).toBe('run-fallback');
  });

  it('sessionId 未知 + 未传 runId → NOT_FOUND', async () => {
    const { registry } = setup({ sessionId: undefined });
    const env = await callSilence(registry, {});
    expect(env.ok).toBe(false);
    expect(env.code).toBe('NOT_FOUND');
  });
});

describe('schedule_notify_current_run — runId resolution branches', () => {
  interface FakeScheduler {
    resolveInflightRunForSession: (sessionId: string) => string | undefined;
    notifyRun: (runId: string) => boolean;
    notifiedArg?: string;
    notifiedArgs: string[];
  }

  function setup(opts: {
    sessionId?: string;
    inflightRunForSession?: string | undefined;
    notifyReturns?: boolean | ((runId: string) => boolean);
    vendorRunId?: string;
  }) {
    const fake: FakeScheduler = {
      notifiedArgs: [],
      resolveInflightRunForSession: () => opts.inflightRunForSession,
      notifyRun: (runId: string) => {
        fake.notifiedArg = runId;
        fake.notifiedArgs.push(runId);
        return typeof opts.notifyReturns === 'function'
          ? opts.notifyReturns(runId)
          : (opts.notifyReturns ?? true);
      },
    };
    const registry = new SchedulerToolRegistry();
    const sessionCtx: LiziMcpSessionContext = {
      agentKind: 'claude-code',
      workingDir: '/x',
      sessionId: opts.sessionId,
      vendorOptions: opts.vendorRunId
        ? { [SCHEDULER_RUN_ID_VENDOR_OPTION]: opts.vendorRunId }
        : undefined,
    };
    registerScheduleNotifyCurrentRunTool(
      registry,
      { getScheduler: () => fake as never },
      () => sessionCtx,
    );
    return { fake, registry };
  }

  async function callNotify(
    registry: SchedulerToolRegistry,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; data?: unknown; code?: string; message?: string }> {
    const res = await registry.call('schedule_notify_current_run', args);
    const text = (res.content[0] as { text: string }).text;
    return JSON.parse(text);
  }

  it('sessionId 已知 + 有 in-flight run → 解析并主动上报该 run(忽略传入的 runId)', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: 'run-owned',
    });
    const env = await callNotify(registry, { runId: 'run-someone-else' });
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ notified: true, runId: 'run-owned' });
    expect(fake.notifiedArg).toBe('run-owned');
  });

  it('sessionId 已知 + 无 in-flight run → NOT_FOUND(不回退到传入 runId)', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: undefined,
    });
    const env = await callNotify(registry, { runId: 'run-x' });
    expect(env.ok).toBe(false);
    expect(env.code).toBe('NOT_FOUND');
    expect(fake.notifiedArg).toBeUndefined();
  });

  it('session map 丢失 + host-owned runId 存在 → 主动上报权威 run', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: undefined,
      vendorRunId: 'run-after-auto-resume',
    });
    const env = await callNotify(registry, { runId: 'run-incorrect' });
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ notified: true, runId: 'run-after-auto-resume' });
    expect(fake.notifiedArg).toBe('run-after-auto-resume');
  });

  it('host-owned runId 已过期 + session map 已恢复 → 回退到当前 run', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: 'run-current',
      vendorRunId: 'run-stale',
      notifyReturns: (runId) => runId === 'run-current',
    });
    const env = await callNotify(registry, {});
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ notified: true, runId: 'run-current' });
    expect(fake.notifiedArg).toBe('run-current');
  });

  it('sessionId 未知 + 传了 runId → 回退用该 runId 主动上报', async () => {
    const { fake, registry } = setup({ sessionId: undefined });
    const env = await callNotify(registry, { runId: 'run-fallback' });
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ notified: true, runId: 'run-fallback' });
    expect(fake.notifiedArg).toBe('run-fallback');
  });

  it('expectedRunId 严格模式: A 已过期 + B 活跃 → 只尝试 A，返回 NOT_FOUND 且绝不通知 B', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      vendorRunId: 'run-A',
      inflightRunForSession: 'run-B',
      notifyReturns: (runId) => runId === 'run-B',
    });
    const env = await callNotify(registry, { expectedRunId: 'run-A' });
    expect(env.ok).toBe(false);
    expect(env.code).toBe('NOT_FOUND');
    expect(fake.notifiedArgs).toEqual(['run-A']);
  });

  it('expectedRunId 严格模式: A 仍活跃且 B 已映射 → expected B 零调用拒绝，expected A 精确成功', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      vendorRunId: 'run-A',
      inflightRunForSession: 'run-B',
      notifyReturns: true,
    });
    const wrong = await callNotify(registry, { expectedRunId: 'run-B' });
    expect(wrong.ok).toBe(false);
    expect(wrong.code).toBe('NOT_FOUND');
    expect(fake.notifiedArgs).toEqual([]);

    const ok = await callNotify(registry, { expectedRunId: 'run-A' });
    expect(ok.ok).toBe(true);
    expect(ok.data).toMatchObject({ notified: true, runId: 'run-A' });
    expect(fake.notifiedArgs).toEqual(['run-A']);
  });

  it('expectedRunId 严格模式: 缺 sessionId 或缺 hostOwnedRunId(含跨会话) → 零调用返回 NOT_FOUND', async () => {
    for (const cfg of [
      { sessionId: undefined, vendorRunId: 'run-A', inflightRunForSession: 'run-A' },
      { sessionId: 'sess-1', vendorRunId: undefined, inflightRunForSession: 'run-A' },
      { sessionId: 'sess-2', vendorRunId: 'run-other', inflightRunForSession: 'run-other' },
    ]) {
      const { fake, registry } = setup({ ...cfg, notifyReturns: true });
      const env = await callNotify(registry, { expectedRunId: 'run-A' });
      expect(env.ok).toBe(false);
      expect(env.code).toBe('NOT_FOUND');
      expect(fake.notifiedArgs).toEqual([]);
    }
  });

  it('expectedRunId 与 runId 同时传入且不一致(含易误分类字符串) → 零调用返回 INVALID_PARAMS', async () => {
    const { fake, registry } = setup({
      sessionId: 'sess-1',
      vendorRunId: 'run-A',
      notifyReturns: true,
    });
    for (const [r, e] of [
      ['run-B', 'run-A'],
      ['not found', 'run-A'],
      ['run-A', 'not found'],
    ]) {
      const env = await callNotify(registry, { runId: r, expectedRunId: e });
      expect(env.ok).toBe(false);
      expect(env.code).toBe('INVALID_PARAMS');
    }
    expect(fake.notifiedArgs).toEqual([]);
  });

  it('真实 Scheduler 对照: A 已结束、B 静默运行中 → expectedRunId: A 报错且 B 仍静默无事件；不传参数回退 B；同轮重复调用不重发事件', async () => {
    const events: Array<{ type: string; runId?: string }> = [];
    let releaseB: (() => void) | undefined;
    let runBId = '';
    const storage = new InMemoryStorage();
    const scheduler = new Scheduler({
      storage,
      clock: new FakeClock(),
      tickIntervalMs: 60_000_000,
      runner: {
        fire: async (_schedule, ctx) => {
          ctx.onTurnActive?.('sess-real');
          runBId = ctx.runId;
          await new Promise<void>((resolve) => { releaseB = resolve; });
          return { status: 'success', sessionId: 'sess-real' };
        },
      },
    });
    scheduler.on('notified', (ev) => {
      events.push({ type: ev.type, runId: ev.runId });
    });
    try {
      const sched = await scheduler.create({
        name: 'silent-real-test',
        prompt: 'check',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        timezone: 'Asia/Shanghai',
        recurring: true,
        agentKind: 'claude-code',
        useWorktree: false,
        targetSessionId: 'sess-real',
        silentWhenIdle: true,
        notify: { desktop: true, feishu: false },
      });
      const firePromise = scheduler.runNow(sched.id);
      await vi.waitFor(() => { expect(runBId).toBeTruthy(); });
      expect(scheduler.isRunSilenced(runBId)).toBe(true);

      const registry = new SchedulerToolRegistry();
      let vendorRunId = 'run-A-expired';
      registerScheduleNotifyCurrentRunTool(
        registry,
        { getScheduler: () => scheduler },
        () => ({
          agentKind: 'claude-code',
          workingDir: '/x',
          sessionId: 'sess-real',
          vendorOptions: { [SCHEDULER_RUN_ID_VENDOR_OPTION]: vendorRunId },
        }),
      );

      const strictExpired = await callNotify(registry, { expectedRunId: 'run-A-expired' });
      expect(strictExpired.ok).toBe(false);
      expect(strictExpired.code).toBe('NOT_FOUND');
      expect(scheduler.isRunSilenced(runBId)).toBe(true);
      expect(events).toEqual([]);

      vendorRunId = runBId;
      const strictOk = await callNotify(registry, { expectedRunId: runBId });
      expect(strictOk.ok).toBe(true);
      expect(strictOk.data).toMatchObject({ notified: true, runId: runBId });
      expect(scheduler.isRunSilenced(runBId)).toBe(false);
      expect(events).toEqual([{ type: 'notified', runId: runBId }]);

      const repeat = await callNotify(registry, { expectedRunId: runBId });
      expect(repeat.ok).toBe(true);
      expect(repeat.data).toMatchObject({ notified: true, runId: runBId });
      expect(events).toEqual([{ type: 'notified', runId: runBId }]);

      vendorRunId = 'run-A-expired';
      const fallback = await callNotify(registry, {});
      expect(fallback.ok).toBe(true);
      expect(fallback.data).toMatchObject({ notified: true, runId: runBId });
      expect(events).toEqual([{ type: 'notified', runId: runBId }]);

      releaseB?.();
      await firePromise;
    } finally {
      releaseB?.();
      scheduler.stop();
    }
  });
});

describe('Webhook 触发需要可用的接收方', () => {
  const baseArgs = {
    name: 't',
    prompt: 'p',
    cronExpr: '*/10 * * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    agentKind: 'claude-code',
    notify: { desktop: true, feishu: false },
  };

  async function callCreate(receiver: 'cloud' | 'signed-out' | 'unavailable', extra: Record<string, unknown>) {
    const create = vi.fn((input: object) => ({ id: 'new-sched', ...input }));
    const registry = new SchedulerToolRegistry();
    registerScheduleCreateTool(
      registry,
      { getScheduler: () => ({ create }) as never, webhookReceiver: () => receiver },
      () => ({ agentKind: 'claude-code', workingDir: '/x' }),
    );
    const res = await registry.call('schedule_create', { ...baseArgs, ...extra });
    return { create, env: JSON.parse((res.content[0] as { text: string }).text) as { ok: boolean; message?: string } };
  }

  it('未登录时拒绝开启，不创建任务', async () => {
    const { create, env } = await callCreate('signed-out', { webhookTrigger: {} });
    expect(env.ok).toBe(false);
    expect(env.message).toContain('登录 Cindy 账号');
    expect(create).not.toHaveBeenCalled();
  });

  it('当前环境没有接收服务时拒绝开启', async () => {
    const { create, env } = await callCreate('unavailable', { webhookTrigger: {} });
    expect(env.ok).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it('插件事件来源在未登录时也能开启，并原样交给引擎', async () => {
    const source = { preset: 'plugin', sources: [{ plugin: 'public/chat', events: ['message.received'],
      filters: [{ field: 'fromSelf', operator: 'not-equals', value: 'true' }] }] };
    const { create, env } = await callCreate('signed-out', { manual: true, webhookTrigger: { source } });
    expect(env.ok).toBe(true);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ webhookTrigger: { source } }));
    const unknownOperator = await callCreate('signed-out', { webhookTrigger: { source: { preset: 'plugin',
      sources: [{ plugin: 'public/chat', filters: [{ field: 'x', operator: 'regex', value: '.' }] }] } } });
    expect(unknownOperator.env.ok).toBe(false);
    expect(unknownOperator.create).not.toHaveBeenCalled();
  });

  it('已登录时可以开启；不用 Webhook 的任务不受影响', async () => {
    expect((await callCreate('cloud', { webhookTrigger: {} })).env.ok).toBe(true);
    expect((await callCreate('signed-out', {})).env.ok).toBe(true);
  });

  it('发送方交给引擎校验；参数里夹带密钥会被拒绝', async () => {
    const source = { preset: 'stripe', signed: false };
    const { create, env } = await callCreate('cloud', { webhookTrigger: { source } });
    expect(env.ok).toBe(true);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ webhookTrigger: { source } }));

    const smuggled = await callCreate('cloud', { webhookTrigger: { source: { preset: 'stripe', secret: 'whsec_x' } } });
    expect(smuggled.env.ok).toBe(false);
    expect(smuggled.create).not.toHaveBeenCalled();
  });
});

describe('schedule_create — bindToCurrentSession', () => {
  function setup(
    sessionId?: string,
    withReplyOrigin?: SchedulerMcpDeps['withReplyOrigin'],
    vendorOptions?: LiziMcpSessionContext['vendorOptions'],
    isWechatCaller?: SchedulerMcpDeps['isWechatCaller'],
    sessionInstanceId?: string,
  ) {
    const created: { input?: { targetSessionId?: string } } = {};
    const fakeScheduler = {
      create: (input: { targetSessionId?: string }) => {
        created.input = input;
        return { id: 'new-sched', ...input };
      },
    };
    const registry = new SchedulerToolRegistry();
    const sessionCtx: LiziMcpSessionContext = {
      agentKind: 'claude-code',
      workingDir: '/x',
      sessionId,
      ...(sessionInstanceId ? { sessionInstanceId } : {}),
      ...(vendorOptions ? { vendorOptions } : {}),
    };
    registerScheduleCreateTool(
      registry,
      { getScheduler: () => fakeScheduler as never, withReplyOrigin, isWechatCaller },
      () => sessionCtx,
    );
    return { created, registry };
  }

  const baseArgs = {
    name: 't',
    prompt: 'p',
    cronExpr: '*/10 * * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    agentKind: 'claude-code',
    notify: { desktop: true, feishu: false },
  };

  async function callCreate(registry: SchedulerToolRegistry, extra: Record<string, unknown>) {
    const res = await registry.call('schedule_create', { ...baseArgs, ...extra });
    return JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      code?: string;
      data?: {
        id?: string;
        targetSessionId?: string;
        wechatDeliveryNotice?: string;
        groupNeedsConfirmation?: boolean;
        groupDeliveryNotice?: string;
      };
    };
  }

  it('bindToCurrentSession=true + ctx 有 sessionId → targetSessionId 自动绑为当前会话(覆盖 agent 传的)', async () => {
    const { created, registry } = setup('sess-current');
    const env = await callCreate(registry, {
      bindToCurrentSession: true,
      targetSessionId: 'sess-WRONG-stale',
    });
    expect(env.ok).toBe(true);
    expect(created.input?.targetSessionId).toBe('sess-current');
  });

  it('微信来源绑定当前会话创建成功时提示未配置自动回发微信且执行成功不能证明送达', async () => {
    const { created, registry } = setup('sess-current', undefined, { source: 'wechat', wechatPeerId: 'peer-1' });
    const env = await callCreate(registry, { bindToCurrentSession: true });
    expect(env.ok).toBe(true);
    expect(created.input?.targetSessionId).toBe('sess-current');
    expect(env.data?.id).toBe('new-sched');
    expect(env.data?.targetSessionId).toBe('sess-current');
    expect(env.data?.wechatDeliveryNotice).toContain('绑定当前会话');
    expect(env.data?.wechatDeliveryNotice).toContain('只在应用内回复');
    expect(env.data?.wechatDeliveryNotice).toContain('未配置自动回发微信');
    expect(env.data?.wechatDeliveryNotice).toContain('执行成功不能证明微信送达');
  });

  it('普通来源绑定当前会话创建成功时结果不变', async () => {
    const { registry } = setup('sess-current');
    const env = await callCreate(registry, { bindToCurrentSession: true });
    expect(env.ok).toBe(true);
    expect(env.data).not.toHaveProperty('wechatDeliveryNotice');
  });

  it('微信来源未绑定当前会话创建成功时不追加提示', async () => {
    const { registry } = setup('sess-current', undefined, { source: 'wechat', wechatPeerId: 'peer-1' });
    const env = await callCreate(registry, {});
    expect(env.ok).toBe(true);
    expect(env.data).not.toHaveProperty('wechatDeliveryNotice');
    const explicitOther = setup('sess-current', undefined, { source: 'wechat', wechatPeerId: 'peer-1' });
    const otherEnv = await callCreate(explicitOther.registry, { targetSessionId: 'sess-other' });
    expect(otherEnv.ok).toBe(true);
    expect(otherEnv.data).not.toHaveProperty('wechatDeliveryNotice');
  });

  it('微信来源绑定当前会话且需群确认时同时保留两项提示', async () => {
    const { registry } = setup('sess-current', undefined, { source: 'wechat', wechatPeerId: 'peer-1' });
    const groupId = '20000000-0000-4000-8000-000000000100';
    const env = await callCreate(registry, {
      bindToCurrentSession: true,
      groupDelivery: { groupId },
    });
    expect(env.ok).toBe(true);
    expect(env.data?.groupNeedsConfirmation).toBe(true);
    expect(env.data?.groupDeliveryNotice).toContain('发到群聊前仍需确认');
    expect(env.data?.wechatDeliveryNotice).toContain('未配置自动回发微信');
    expect(env.data?.wechatDeliveryNotice).toContain('执行成功不能证明微信送达');
  });

  it('无 vendorOptions 但 isWechatCaller 返回 true 时绑定当前会话同样提示未自动回发微信', async () => {
    const isWechatCaller = vi.fn(() => true);
    const { registry } = setup('sess-canonical', undefined, undefined, isWechatCaller, 'inst-1');
    const env = await callCreate(registry, { bindToCurrentSession: true });
    expect(env.ok).toBe(true);
    expect(isWechatCaller).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-canonical',
      sessionInstanceId: 'inst-1',
    }));
    expect(env.data?.wechatDeliveryNotice).toContain('绑定当前会话');
    expect(env.data?.wechatDeliveryNotice).toContain('只在应用内回复');
    expect(env.data?.wechatDeliveryNotice).toContain('未配置自动回发微信');
    expect(env.data?.wechatDeliveryNotice).toContain('执行成功不能证明微信送达');

    const nonWechat = setup('sess-canonical', undefined, undefined, () => false, 'inst-1');
    const nonEnv = await callCreate(nonWechat.registry, { bindToCurrentSession: true });
    expect(nonEnv.ok).toBe(true);
    expect(nonEnv.data).not.toHaveProperty('wechatDeliveryNotice');

    const unbound = setup('sess-canonical', undefined, undefined, () => true, 'inst-1');
    const unboundEnv = await callCreate(unbound.registry, {});
    expect(unboundEnv.ok).toBe(true);
    expect(unboundEnv.data).not.toHaveProperty('wechatDeliveryNotice');
  });

  it('createLiziMcpProviders toClaudeSdkConfig forwards sessionInstanceId to isWechatCaller without getSessionContext', async () => {
    const isWechatCaller = vi.fn((ctx: LiziMcpSessionContext) => ctx.sessionInstanceId === 'inst-sdk');
    const provider = createLiziMcpProviders({
      enabled: ['cindy_scheduler'],
      scheduler: {
        getScheduler: () => ({
          create: (input: { targetSessionId?: string }) => ({ id: 'sdk-sched', ...input }),
        }) as never,
        isWechatCaller,
      },
    })[0]!;
    const sdkCfg = provider.toClaudeSdkConfig({
      agentKind: 'claude-code',
      workingDir: '/x',
      sessionId: 'sess-sdk',
      sessionInstanceId: 'inst-sdk',
    }) as { instance: ReturnType<typeof createSchedulerMcpServer> };
    const client = new Client({ name: 'test-sdk', version: '0.0.0' });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTx), sdkCfg.instance.connect(serverTx)]);
      const res = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_create', args: { ...baseArgs, bindToCurrentSession: true } },
      });
      const env = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as {
        ok: boolean;
        data?: { wechatDeliveryNotice?: string };
      };
      expect(env.ok).toBe(true);
      expect(isWechatCaller).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'sess-sdk',
        sessionInstanceId: 'inst-sdk',
      }));
      expect(env.data?.wechatDeliveryNotice).toContain('未配置自动回发微信');
    } finally {
      await client.close();
      await sdkCfg.instance.close();
    }
  });

  it('requires host provenance admission for the current task without stamping another task', async () => {
    const gate = vi.fn(async () => { throw new Error('CHANNEL_REPLY_SOURCE_UNAVAILABLE'); });
    const { created, registry } = setup('sess-current', gate);
    expect((await callCreate(registry, { bindToCurrentSession: true })).ok).toBe(false);
    expect(created.input).toBeUndefined();
    expect(gate).toHaveBeenCalledWith('sess-current', expect.any(Function));
    gate.mockClear();
    expect((await callCreate(registry, { targetSessionId: 'another-task' })).ok).toBe(true);
    expect(gate).not.toHaveBeenCalled();
  });

  it('bindToCurrentSession=true + 无 ctx sessionId → INVALID_PARAMS,不创建', async () => {
    const { created, registry } = setup(undefined);
    const env = await callCreate(registry, { bindToCurrentSession: true });
    expect(env.ok).toBe(false);
    expect(env.code).toBe('INVALID_PARAMS');
    expect(created.input).toBeUndefined();
  });

  it('script binding uses caller identity and retains its own working directory', async () => {
    const { created, registry } = setup('sess-current');
    const env = await callCreate(registry, { executionMode: 'script',
      scriptConfig: { command: 'node watcher.mjs', capabilities: ['sessions.dispatch'] },
      workingDir: '/watcher', bindToCurrentSession: true, targetSessionId: 'stale',
    });
    expect(env.ok).toBe(true);
    expect(created.input).toMatchObject({ targetSessionId: 'sess-current', workingDir: '/watcher' });
  });

  it('不设 bindToCurrentSession → 沿用 agent 传的 targetSessionId(向后兼容)', async () => {
    const { created, registry } = setup('sess-current');
    const env = await callCreate(registry, { targetSessionId: 'sess-explicit' });
    expect(env.ok).toBe(true);
    expect(created.input?.targetSessionId).toBe('sess-explicit');
  });
});

describe('schedule_update — partial 语义的 JSON 边界翻译', () => {
  function setup(existing: Partial<Schedule> = {}) {
    const updated: { id?: string; patch?: Record<string, unknown> } = {};
    const fakeScheduler = {
      updateFromCurrent: async (
        id: string,
        buildPatch: (current: Schedule) => Promise<Record<string, unknown>>,
      ) => {
        const patch = await buildPatch({ id, ...existing } as Schedule);
        updated.id = id;
        updated.patch = patch;
        return { id, ...existing, ...patch };
      },
    };
    const registry = new SchedulerToolRegistry();
    registerScheduleUpdateTool(registry, {
      getScheduler: () => fakeScheduler as never,
      hookScript: { stabilizeCommand: async ({ command }: { command: string }) => command },
    } as never);
    return { updated, registry };
  }

  async function callUpdate(registry: SchedulerToolRegistry, extra: Record<string, unknown>) {
    const res = await registry.call('schedule_update', { id: 'sch-1', ...extra });
    return JSON.parse((res.content[0] as { text: string }).text) as { ok: boolean; code?: string };
  }

  it('只改 prompt → patch 不含 intervalMs key(真 partial,不再需要三件套)', async () => {
    const { updated, registry } = setup({ intervalMs: 600_000 });
    const env = await callUpdate(registry, { prompt: 'new prompt' });
    expect(env.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(updated.patch ?? {}, 'intervalMs')).toBe(false);
  });

  it('intervalMs: null → 翻译成带 key 的 undefined(显式清空,回到 cron 语义)', async () => {
    const { updated, registry } = setup({ intervalMs: 600_000 });
    const env = await callUpdate(registry, { intervalMs: null });
    expect(env.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(updated.patch ?? {}, 'intervalMs')).toBe(true);
    expect(updated.patch?.intervalMs).toBeUndefined();
  });

  it('model / providerId / effort / workingDir: null → 带 key 的 undefined(显式清空路由)', async () => {
    const { updated, registry } = setup({
      agentKind: 'codex',
      model: 'gpt-6-astra',
      providerId: 'openai',
      effort: 'medium',
      workingDir: '/repo',
    });
    const env = await callUpdate(registry, {
      agentKind: 'claude-code',
      model: null,
      providerId: null,
      effort: null,
      workingDir: null,
    });
    expect(env.ok).toBe(true);
    for (const key of ['model', 'providerId', 'effort', 'workingDir']) {
      expect(Object.prototype.hasOwnProperty.call(updated.patch ?? {}, key)).toBe(true);
      expect(updated.patch?.[key]).toBeUndefined();
    }
    expect(updated.patch?.agentKind).toBe('claude-code');
  });

  it('workingDir: null 且任务仍开 useWorktree → 拒绝;同时关 useWorktree → 清目录并回到 dialogue', async () => {
    const { updated, registry } = setup({ workingDir: '/repo', useWorktree: true });
    const rejected = await callUpdate(registry, { workingDir: null });
    expect(rejected.ok).toBe(false);
    expect(updated.patch).toBeUndefined();

    const ok = await callUpdate(registry, { workingDir: null, useWorktree: false });
    expect(ok.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(updated.patch ?? {}, 'workingDir')).toBe(true);
    expect(updated.patch?.workingDir).toBeUndefined();
    expect(updated.patch?.useWorktree).toBe(false);
    expect(updated.patch?.workspaceKind).toBe('dialogue');

    const plain = setup({ workingDir: '/repo', useWorktree: false });
    const env = await callUpdate(plain.registry, { workingDir: null });
    expect(env.ok).toBe(true);
    expect(plain.updated.patch?.workingDir).toBeUndefined();
    expect(plain.updated.patch?.workspaceKind).toBe('dialogue');
  });

  it('targetSessionId: null 且无 workingDir 时归一化 workspaceKind 为 dialogue;有目录保留 project', async () => {
    const noDir = setup({ targetSessionId: 'sess-1', workspaceKind: 'project', useWorktree: false });
    const env1 = await callUpdate(noDir.registry, { targetSessionId: null });
    expect(env1.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(noDir.updated.patch ?? {}, 'targetSessionId')).toBe(true);
    expect(noDir.updated.patch?.targetSessionId).toBeUndefined();
    expect(noDir.updated.patch?.workspaceKind).toBe('dialogue');

    const withDir = setup({
      targetSessionId: 'sess-1',
      workingDir: '/repo',
      workspaceKind: 'project',
      useWorktree: false,
    });
    const env2 = await callUpdate(withDir.registry, { targetSessionId: null });
    expect(env2.ok).toBe(true);
    expect(withDir.updated.patch?.workspaceKind).toBeUndefined();

    const legacyUnbound = setup({ workspaceKind: 'project', useWorktree: false });
    const env3 = await callUpdate(legacyUnbound.registry, { prompt: 'refresh prompt' });
    expect(env3.ok).toBe(true);
    expect(legacyUnbound.updated.patch?.workspaceKind).toBe('dialogue');
  });

  it('省略 model / providerId → patch 不带 key(真 partial);非法 effort 仍被拒', async () => {
    const { updated, registry } = setup({ model: 'gpt-6-astra', providerId: 'openai' });
    const env = await callUpdate(registry, { prompt: 'only prompt' });
    expect(env.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(updated.patch ?? {}, 'model')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(updated.patch ?? {}, 'providerId')).toBe(false);
    const bad = await callUpdate(registry, { effort: 'turbo' });
    expect(bad.ok).toBe(false);
  });

  it('preRunHook 只改 command → 沿用任务现有 timeoutMs,不再静默清成不限时', async () => {
    const { updated, registry } = setup({
      preRunHook: { command: 'node /abs/old.mjs', timeoutMs: 180_000 },
    });
    const env = await callUpdate(registry, { preRunHook: { command: 'node /abs/new.mjs' } });
    expect(env.ok).toBe(true);
    expect(updated.patch?.preRunHook).toEqual({ command: 'node /abs/new.mjs', timeoutMs: 180_000 });
  });

  it('preRunHook.timeoutMs: null → 显式清除超时(patch 里不带 timeoutMs)', async () => {
    const { updated, registry } = setup({
      preRunHook: { command: 'node /abs/old.mjs', timeoutMs: 180_000 },
    });
    const env = await callUpdate(registry, {
      preRunHook: { command: 'node /abs/old.mjs', timeoutMs: null },
    });
    expect(env.ok).toBe(true);
    expect(updated.patch?.preRunHook).toEqual({ command: 'node /abs/old.mjs' });
  });

  it('interval 任务只 patch cronExpr 也校验表达式,无效 cron 不被静默写入', async () => {
    const { updated, registry } = setup({ intervalMs: 600_000 });
    const env = await callUpdate(registry, { cronExpr: 'not-a-cron' });
    expect(env.ok).toBe(false);
    expect(updated.patch).toBeUndefined();

    const okEnv = await callUpdate(registry, { cronExpr: '*/10 * * * *' });
    expect(okEnv.ok).toBe(true);
  });

  it('preRunHook.timeoutMs 带 key 的 undefined → 视作缺省沿用现有超时,不是清除', async () => {
    const { updated, registry } = setup({
      preRunHook: { command: 'node /abs/old.mjs', timeoutMs: 180_000 },
    });
    const env = await callUpdate(registry, {
      preRunHook: { command: 'node /abs/new.mjs', timeoutMs: undefined },
    });
    expect(env.ok).toBe(true);
    expect(updated.patch?.preRunHook).toEqual({ command: 'node /abs/new.mjs', timeoutMs: 180_000 });
  });
});

describe('schedule_update — bindToCurrentSession', () => {
  function setup(
    sessionId?: string,
    withReplyOrigin?: SchedulerMcpDeps['withReplyOrigin'],
    options?: {
      vendorOptions?: LiziMcpSessionContext['vendorOptions'];
      isWechatCaller?: SchedulerMcpDeps['isWechatCaller'];
      sessionInstanceId?: string;
      existingTargetSessionId?: string;
    },
  ) {
    const updated: { id?: string; patch?: { targetSessionId?: string } } = {};
    const fakeScheduler = {
      update: (id: string, patch: { targetSessionId?: string }) => {
        updated.id = id;
        updated.patch = patch;
        const targetSessionId = Object.prototype.hasOwnProperty.call(patch, 'targetSessionId')
          ? patch.targetSessionId
          : options?.existingTargetSessionId;
        return { id, ...patch, ...(targetSessionId !== undefined ? { targetSessionId } : {}) };
      },
      updateFromCurrent: async (
        id: string,
        buildPatch: (current: Schedule) => Promise<{ targetSessionId?: string }>,
      ) => fakeScheduler.update(id, await buildPatch({
        id,
        ...(options?.existingTargetSessionId ? { targetSessionId: options.existingTargetSessionId } : {}),
      } as Schedule)),
    };
    const registry = new SchedulerToolRegistry();
    const sessionCtx: LiziMcpSessionContext = {
      agentKind: 'claude-code',
      workingDir: '/x',
      sessionId,
      ...(options?.sessionInstanceId ? { sessionInstanceId: options.sessionInstanceId } : {}),
      ...(options?.vendorOptions ? { vendorOptions: options.vendorOptions } : {}),
    };
    registerScheduleUpdateTool(
      registry,
      { getScheduler: () => fakeScheduler as never, withReplyOrigin, isWechatCaller: options?.isWechatCaller },
      () => sessionCtx,
    );
    return { updated, registry };
  }

  async function callUpdate(registry: SchedulerToolRegistry, extra: Record<string, unknown>) {
    const res = await registry.call('schedule_update', { id: 'sch-1', ...extra });
    return JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      code?: string;
      data?: { targetSessionId?: string; wechatDeliveryNotice?: string };
    };
  }

  it('bindToCurrentSession=true + ctx 有 sessionId → patch.targetSessionId 改绑当前会话(覆盖 agent 传的旧值)', async () => {
    const { updated, registry } = setup('sess-current');
    const env = await callUpdate(registry, {
      bindToCurrentSession: true,
      targetSessionId: '6fb7-stale',
    });
    expect(env.ok).toBe(true);
    expect(updated.id).toBe('sch-1');
    expect(updated.patch?.targetSessionId).toBe('sess-current');
  });

  it('bindToCurrentSession=true + 无 ctx sessionId → INVALID_PARAMS,不更新', async () => {
    const { updated, registry } = setup(undefined);
    const env = await callUpdate(registry, { bindToCurrentSession: true });
    expect(env.ok).toBe(false);
    expect(env.code).toBe('INVALID_PARAMS');
    expect(updated.patch).toBeUndefined();
  });

  it('leaves the schedule unchanged when host provenance admission fails', async () => {
    const gate = vi.fn(async () => { throw new Error('CHANNEL_REPLY_SOURCE_UNAVAILABLE'); });
    const { updated, registry } = setup('sess-current', gate);
    expect((await callUpdate(registry, { bindToCurrentSession: true })).ok).toBe(false);
    expect(updated.patch).toBeUndefined();
    expect(gate).toHaveBeenCalledWith('sess-current', expect.any(Function));
  });

  it('微信来源改绑当前会话或更新已绑定当前会话的计划时返回未自动回发微信提示', async () => {
    const fromVendor = setup('sess-current', undefined, {
      vendorOptions: { source: 'wechat', wechatPeerId: 'peer-1' },
    });
    const vendorEnv = await callUpdate(fromVendor.registry, { bindToCurrentSession: true });
    expect(vendorEnv.ok).toBe(true);
    expect(vendorEnv.data?.wechatDeliveryNotice).toContain('未配置自动回发微信');
    expect(vendorEnv.data?.wechatDeliveryNotice).toContain('执行成功不能证明微信送达');

    const fromCaller = setup('sess-canonical', undefined, {
      sessionInstanceId: 'inst-canonical',
      isWechatCaller: (ctx) => ctx.sessionInstanceId === 'inst-canonical',
    });
    const callerEnv = await callUpdate(fromCaller.registry, { targetSessionId: 'sess-canonical' });
    expect(callerEnv.ok).toBe(true);
    expect(callerEnv.data?.wechatDeliveryNotice).toContain('未配置自动回发微信');

    const alreadyBound = setup('sess-canonical', undefined, {
      sessionInstanceId: 'inst-canonical',
      existingTargetSessionId: 'sess-canonical',
      isWechatCaller: () => true,
    });
    const patchPromptEnv = await callUpdate(alreadyBound.registry, { prompt: 'updated reminder' });
    expect(patchPromptEnv.ok).toBe(true);
    expect(patchPromptEnv.data?.wechatDeliveryNotice).toContain('未配置自动回发微信');

    const unboundEnv = await callUpdate(alreadyBound.registry, { targetSessionId: null });
    expect(unboundEnv.ok).toBe(true);
    expect(unboundEnv.data).not.toHaveProperty('wechatDeliveryNotice');

    const otherEnv = await callUpdate(fromCaller.registry, { targetSessionId: 'sess-other' });
    expect(otherEnv.ok).toBe(true);
    expect(otherEnv.data).not.toHaveProperty('wechatDeliveryNotice');

    const normal = setup('sess-canonical', undefined, { isWechatCaller: () => false });
    const normalEnv = await callUpdate(normal.registry, { bindToCurrentSession: true });
    expect(normalEnv.ok).toBe(true);
    expect(normalEnv.data).not.toHaveProperty('wechatDeliveryNotice');
  });
});

describe('schedule_update — pre-run hook 路径稳定化', () => {
  it('改绑会话时用旧任务目录固化未修改的相对脚本命令', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const existing = {
      id: 'sch-1',
      name: 'check',
      workingDir: '/project-a',
      preRunHook: { command: 'node scripts/check.mjs', timeoutMs: 5_000 },
    } as Schedule;
    const registry = new SchedulerToolRegistry();
    registerScheduleUpdateTool(registry, {
      getScheduler: () =>
        ({
          updateFromCurrent: async (
            _id: string,
            buildPatch: (current: Schedule) => Promise<Record<string, unknown>>,
          ) => {
            const patch = await buildPatch(existing);
            updates.push(patch);
            return { ...existing, ...patch };
          },
        }) as never,
      hookScript: {
        resolveSessionWorkDir: async (sessionId) =>
          sessionId === 'session-b' ? '/project-b' : undefined,
        stabilizeCommand: async ({ command, workingDir }) => `${command}@${workingDir}`,
        install: async () => {
          throw new Error('not used');
        },
      },
    });

    const result = await registry.call('schedule_update', {
      id: 'sch-1',
      targetSessionId: 'session-b',
      preRunHook: { command: 'node scripts/check.mjs', timeoutMs: 5_000 },
    });
    const env = JSON.parse((result.content[0] as { text: string }).text) as { ok: boolean };

    expect(env.ok).toBe(true);
    expect(updates).toEqual([
      {
        targetSessionId: 'session-b',
        preRunHook: {
          command: 'node scripts/check.mjs@/project-a',
          timeoutMs: 5_000,
        },
      },
    ]);
  });

  it('create 带 hook 但 host 未提供稳定化服务时 fail-closed', async () => {
    const create = vi.fn();
    const registry = new SchedulerToolRegistry();
    registerScheduleCreateTool(registry, {
      getScheduler: () => ({ create }) as never,
    });

    const result = await registry.call('schedule_create', {
      ...baseCreate,
      preRunHook: { command: 'node scripts/check.mjs' },
    });
    const env = JSON.parse((result.content[0] as { text: string }).text) as {
      ok: boolean;
      code?: string;
    };

    expect(env.ok).toBe(false);
    expect(env.code).toBe('INVALID_PARAMS');
    expect(create).not.toHaveBeenCalled();
  });

  it('update 已有 hook 但 host 未提供稳定化服务时 fail-closed', async () => {
    const registry = new SchedulerToolRegistry();
    const existing = {
      id: 'sch-1',
      preRunHook: { command: 'node scripts/check.mjs' },
    } as Schedule;
    registerScheduleUpdateTool(registry, {
      getScheduler: () =>
        ({
          updateFromCurrent: async (
            _id: string,
            buildPatch: (current: Schedule) => Promise<Record<string, unknown>>,
          ) => buildPatch(existing),
        }) as never,
    });

    const result = await registry.call('schedule_update', {
      id: 'sch-1',
      targetSessionId: 'session-b',
    });
    const env = JSON.parse((result.content[0] as { text: string }).text) as {
      ok: boolean;
      code?: string;
    };

    expect(env.ok).toBe(false);
    expect(env.code).toBe('INVALID_PARAMS');
  });
});

describe('SchedulerToolRegistry — strict args (no silent drop)', () => {
  it('传未知字段 → INVALID_ARGS(而非 ok:true 静默忽略)', async () => {
    const registry = new SchedulerToolRegistry();
    registerScheduleUpdateTool(
      registry,
      { getScheduler: () => ({ update: () => ({ id: 'x' }) }) as never },
      () => ({ agentKind: 'claude-code', workingDir: '/x', sessionId: 's' }),
    );
    const res = await registry.call('schedule_update', {
      id: 'sch-1',
      bindToCurrentSesion: true,
    });
    const env = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      errorCode?: string;
    };
    expect(env.ok).toBe(false);
    expect(env.errorCode).toBe('INVALID_ARGS');
  });
});

describe('schedule_delete / schedule_pause — caller-run exemption passthrough', () => {
  interface CapturedCall {
    id: string;
    opts?: { exemptRunId?: string; exemptRunIds?: readonly string[] };
  }

  function setup(opts: {
    sessionId?: string;
    inflightRunForSession?: string | Record<string, string | undefined> | undefined;
    pluginId?: string;
    pluginPendingSessionIds?: Record<string, readonly string[]>;
  }) {
    const captured: { delete?: CapturedCall; pause?: CapturedCall } = {};
    const fake = {
      resolveInflightRunForSession: (sid: string) =>
        typeof opts.inflightRunForSession === 'object' && opts.inflightRunForSession !== null
          ? opts.inflightRunForSession[sid]
          : opts.inflightRunForSession,
      delete: async (id: string, o?: { exemptRunId?: string; exemptRunIds?: readonly string[] }) => {
        captured.delete = { id, opts: o };
      },
      pause: async (id: string, o?: { exemptRunId?: string; exemptRunIds?: readonly string[] }) => {
        captured.pause = { id, opts: o };
        return { id, status: 'paused' };
      },
    };
    const registry = new SchedulerToolRegistry();
    const sessionCtx: LiziMcpSessionContext = {
      agentKind: 'claude-code',
      workingDir: '/x',
      sessionId: opts.sessionId,
      ...(opts.pluginId
        ? { hostCaller: { kind: 'plugin' as const, pluginId: opts.pluginId, dataOwnerId: 'owner-1', ownerGeneration: 1 } }
        : {}),
    };
    const deps = {
      getScheduler: () => fake as never,
      ...(opts.pluginPendingSessionIds
        ? { getPluginPendingCallSessionIds: (pluginId: string) => opts.pluginPendingSessionIds?.[pluginId] ?? [] }
        : {}),
    };
    registerScheduleDeleteTool(registry, deps, () => sessionCtx);
    registerSchedulePauseTool(registry, deps, () => sessionCtx);
    return { captured, registry };
  }

  async function call(
    registry: SchedulerToolRegistry,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean }> {
    const res = await registry.call(tool, args);
    return JSON.parse((res.content[0] as { text: string }).text);
  }

  it('delete:sessionId 已知 + 有 in-flight run → 透传 exemptRunId', async () => {
    const { captured, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: 'run-owned',
    });
    const env = await call(registry, 'schedule_delete', { id: 'sch-1' });
    expect(env.ok).toBe(true);
    expect(captured.delete).toEqual({ id: 'sch-1', opts: { exemptRunId: 'run-owned' } });
  });

  it('delete:sessionId 已知 + 无 in-flight run → 不传 opts(原行为)', async () => {
    const { captured, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: undefined,
    });
    const env = await call(registry, 'schedule_delete', { id: 'sch-1' });
    expect(env.ok).toBe(true);
    expect(captured.delete).toEqual({ id: 'sch-1', opts: undefined });
  });

  it('delete:sessionId 未知 → 不解析、不传 opts(原行为)', async () => {
    const { captured, registry } = setup({ sessionId: undefined });
    const env = await call(registry, 'schedule_delete', { id: 'sch-1' });
    expect(env.ok).toBe(true);
    expect(captured.delete).toEqual({ id: 'sch-1', opts: undefined });
  });

  it('pause:sessionId 已知 + 有 in-flight run → 透传 exemptRunId', async () => {
    const { captured, registry } = setup({
      sessionId: 'sess-1',
      inflightRunForSession: 'run-owned',
    });
    const env = await call(registry, 'schedule_pause', { id: 'sch-1' });
    expect(env.ok).toBe(true);
    expect(captured.pause).toEqual({ id: 'sch-1', opts: { exemptRunId: 'run-owned' } });
  });

  it.each(['schedule_delete', 'schedule_pause'] as const)(
    '%s:插件调用 + 单条在途工具调用 session 有 in-flight run → 透传 exemptRunId',
    async (tool) => {
      const { captured, registry } = setup({
        sessionId: undefined,
        pluginId: 'xd-feishu',
        pluginPendingSessionIds: { 'xd-feishu': ['sess-1'], 'other-plugin': ['sess-2'] },
        inflightRunForSession: { 'sess-1': 'run-feishu', 'sess-2': 'run-other' },
      });
      const env = await call(registry, tool, { id: 'sch-1' });
      expect(env.ok).toBe(true);
      const record = tool === 'schedule_delete' ? captured.delete : captured.pause;
      expect(record).toEqual({ id: 'sch-1', opts: { exemptRunId: 'run-feishu' } });
    },
  );

  it('delete:插件并发服务多条定时任务会话 → 透传 exemptRunIds 集合', async () => {
    const { captured, registry } = setup({
      sessionId: undefined,
      pluginId: 'xd-feishu',
      pluginPendingSessionIds: { 'xd-feishu': ['sess-1', 'sess-2', 'sess-idle'] },
      inflightRunForSession: { 'sess-1': 'run-1', 'sess-2': 'run-2', 'sess-idle': undefined },
    });
    const env = await call(registry, 'schedule_delete', { id: 'sch-1' });
    expect(env.ok).toBe(true);
    expect(captured.delete).toEqual({ id: 'sch-1', opts: { exemptRunIds: ['run-1', 'run-2'] } });
  });

  it('delete:插件无在途工具调用(如卡片手动点停止) → 不豁免', async () => {
    const { captured, registry } = setup({
      sessionId: undefined,
      pluginId: 'xd-feishu',
      pluginPendingSessionIds: { 'xd-feishu': [] },
      inflightRunForSession: { 'sess-1': 'run-1' },
    });
    const env = await call(registry, 'schedule_delete', { id: 'sch-1' });
    expect(env.ok).toBe(true);
    expect(captured.delete).toEqual({ id: 'sch-1', opts: undefined });
  });
});

describe('schedule_set_pre_run_hook — 统一安装通道', () => {
  interface InstallCall {
    script?: string;
    description?: string;
    scheduleName?: string;
    workingDir?: string;
    currentCommand?: string;
    timeoutMs?: number;
    providerId?: string;
    agentKind?: 'codex' | 'claude-code';
    model?: string;
    keepCurrentLocation?: boolean;
  }

  function setup(opts: {
    withService?: boolean;
    scheduleRow?: Record<string, unknown> | null;
    resolveSessionWorkDir?: (sessionId: string) => Promise<string | undefined>;
    isSessionAgentOnOtherDevice?: (sessionId: string) => Promise<boolean>;
  }) {
    const installCalls: InstallCall[] = [];
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const fakeScheduler = {
      get: async (_id: string) =>
        opts.scheduleRow === null ? null : (opts.scheduleRow as never),
      update: async (id: string, patch: Record<string, unknown>) => {
        updates.push({ id, patch });
        return { ...opts.scheduleRow, id, ...patch } as never;
      },
    };
    const registry = new SchedulerToolRegistry();
    registerScheduleSetPreRunHookTool(registry, {
      getScheduler: () => fakeScheduler as never,
      ...(opts.withService === false
        ? {}
        : {
            hookScript: {
              ...(opts.isSessionAgentOnOtherDevice
                ? { isSessionAgentOnOtherDevice: opts.isSessionAgentOnOtherDevice }
                : {}),
              ...(opts.resolveSessionWorkDir
                ? { resolveSessionWorkDir: opts.resolveSessionWorkDir }
                : {}),
              install: async (input: InstallCall) => {
                installCalls.push(input);
                return {
                  command: 'node scripts/schedule-checks/x.mjs',
                  filePath: '/repo/scripts/schedule-checks/x.mjs',
                  content: 'process.exit(2)',
                  test: {
                    status: 'skipped' as const,
                    decision: 'skip' as const,
                    exitCode: 2,
                    timedOut: false,
                    aborted: false,
                    durationMs: 5,
                    stdout: '',
                    stderr: '',
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  },
                };
              },
            },
          }),
    });
    return { registry, installCalls, updates };
  }

  async function callTool(
    registry: SchedulerToolRegistry,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; errorCode?: string; code?: string; message?: string }> {
    const res = await registry.call('schedule_set_pre_run_hook', args);
    const text = (res.content[0] as { text: string }).text;
    return JSON.parse(text);
  }

  it.each(['review', 'any'] as const)('warns only for an attached non-any GitHub PR script (%s)', async (change) => {
    const { registry } = setup({ scheduleRow: {
      id: 'sch-1', name: 'PR', workingDir: '/repo', manual: false,
      prTrigger: { url: 'https://github.com/example/project/pull/1', change },
    } });
    const detached = await callTool(registry, { script: 'process.exit(2)' });
    expect(detached.data?.prTriggerPreRunHookWarning).toBeUndefined();
    const attached = await callTool(registry, { scheduleId: 'sch-1', script: 'process.exit(2)' });
    expect(attached.ok).toBe(true);
    expect(attached.data?.attached).toBe(true);
    if (change === 'review') expect(attached.data?.prTriggerPreRunHookWarning).toBeDefined();
    else expect(attached.data?.prTriggerPreRunHookWarning).toBeUndefined();
  });

  it('host 未注入 hookScript 服务 → 工具不注册(UNKNOWN_TOOL)', async () => {
    const { registry } = setup({ withService: false });
    const env = await callTool(registry, { script: 'process.exit(0)' });
    expect(env.ok).toBe(false);
    expect(env.errorCode ?? env.code).toBe('UNKNOWN_TOOL');
  });

  it('script 与 description 都缺 → INVALID_PARAMS', async () => {
    const { registry, installCalls } = setup({});
    const env = await callTool(registry, {});
    expect(env.ok).toBe(false);
    expect(env.errorCode ?? env.code).toBe('INVALID_PARAMS');
    expect(installCalls).toHaveLength(0);
  });

  it('传 scheduleId → 继承目录/名称/现有命令,安装后直接挂载', async () => {
    const { registry, installCalls, updates } = setup({
      scheduleRow: {
        id: 'sch-1',
        name: 'PR 巡检',
        workingDir: '/repo',
        providerId: 'custom-claude',
        agentKind: 'claude-code',
        model: 'claude-connect-4-6',
        preRunHook: { command: 'node scripts/schedule-checks/old.mjs' },
      },
    });
    const env = await callTool(registry, {
      scheduleId: 'sch-1',
      script: 'process.exit(2)',
    });
    expect(env.ok).toBe(true);
    expect(installCalls[0]).toMatchObject({
      script: 'process.exit(2)',
      scheduleName: 'PR 巡检',
      workingDir: '/repo',
      currentCommand: 'node scripts/schedule-checks/old.mjs',
      keepCurrentLocation: true,
      providerId: 'custom-claude',
      agentKind: 'claude-code',
      model: 'claude-connect-4-6',
    });
    expect(updates).toEqual([
      {
        id: 'sch-1',
        patch: { preRunHook: { command: 'node scripts/schedule-checks/x.mjs' } },
      },
    ]);
    const data = env.data as Record<string, unknown>;
    expect(data.attached).toBe(true);
    expect((data.test as Record<string, unknown>).decision).toBe('skip');
  });

  it.each([true, false])('uses the bound task location for hook generation (remote=%s)', async (remote) => {
    const { registry, installCalls, updates } = setup({
      scheduleRow: { id: 'sch-1', targetSessionId: 'bound', providerId: 'selected-provider',
        agentKind: 'claude-code', model: 'selected-model' },
      isSessionAgentOnOtherDevice: async () => remote,
    });
    const env = await callTool(registry, { scheduleId: 'sch-1', description: 'Check for pending work' });
    expect(env.ok).toBe(true);
    expect(installCalls[0]).toMatchObject({
      providerId: remote ? undefined : 'selected-provider',
      agentKind: remote ? undefined : 'claude-code',
      model: remote ? undefined : 'selected-model',
    });
    expect(updates).toHaveLength(1);
  });

  it('bound script hooks are installed in script cwd rather than owner cwd', async () => {
    const { registry, installCalls } = setup({
      scheduleRow: { id: 'sch-1', name: 'watcher', executionMode: 'script',
        workingDir: '/watcher', targetSessionId: 'owner' },
      resolveSessionWorkDir: async () => '/owner',
    });
    const env = await callTool(registry, { scheduleId: 'sch-1', script: 'process.exit(2)' });
    expect(env.ok).toBe(true);
    expect(installCalls[0]).toMatchObject({ workingDir: '/watcher' });
  });

  it('绑定会话任务 → 优先用 resolveSessionWorkDir 解析的会话目录落盘(schedule.workingDir 过期不用)', async () => {
    const { registry, installCalls } = setup({
      scheduleRow: {
        id: 'sch-1',
        name: 'PR 巡检',
        workingDir: '/stale/project',
        targetSessionId: 'sess-bound',
      },
      resolveSessionWorkDir: async () => '/bound/project',
    });
    const env = await callTool(registry, { scheduleId: 'sch-1', script: 'process.exit(0)' });
    expect(env.ok).toBe(true);
    expect(installCalls[0]).toMatchObject({ workingDir: '/bound/project' });
  });

  it('绑定会话但解析器缺席/失败 → 回落 schedule.workingDir 旧行为', async () => {
    const { registry, installCalls } = setup({
      scheduleRow: {
        id: 'sch-1',
        name: 'PR 巡检',
        workingDir: '/repo',
        targetSessionId: 'sess-bound',
      },
    });
    const env = await callTool(registry, { scheduleId: 'sch-1', script: 'process.exit(0)' });
    expect(env.ok).toBe(true);
    expect(installCalls[0]).toMatchObject({ workingDir: '/repo' });
  });

  it('传 scheduleId 重挂时保留任务现有 timeoutMs 并透传给自测(修改脚本不动超时)', async () => {
    const { registry, installCalls, updates } = setup({
      scheduleRow: {
        id: 'sch-1',
        name: 'PR 巡检',
        workingDir: '/repo',
        preRunHook: { command: 'node scripts/schedule-checks/old.mjs', timeoutMs: 60_000 },
      },
    });
    const env = await callTool(registry, { scheduleId: 'sch-1', script: 'process.exit(2)' });
    expect(env.ok).toBe(true);
    expect(installCalls[0]).toMatchObject({ timeoutMs: 60_000 });
    expect(env.data?.timeoutMs).toBe(60_000);
    expect(updates).toEqual([
      {
        id: 'sch-1',
        patch: {
          preRunHook: { command: 'node scripts/schedule-checks/x.mjs', timeoutMs: 60_000 },
        },
      },
    ]);
  });

  it('传 timeoutMs 且带 scheduleId → 透传自测并更新任务 preRunHook.timeoutMs', async () => {
    const { registry, installCalls, updates } = setup({
      scheduleRow: {
        id: 'sch-1',
        name: 'PR 巡检',
        workingDir: '/repo',
        preRunHook: { command: 'node scripts/schedule-checks/old.mjs', timeoutMs: 60_000 },
      },
    });
    const env = await callTool(registry, {
      scheduleId: 'sch-1',
      script: 'process.exit(2)',
      timeoutMs: 90_000,
    });
    expect(env.ok).toBe(true);
    expect(installCalls[0]).toMatchObject({ timeoutMs: 90_000 });
    expect(env.data?.timeoutMs).toBe(90_000);
    expect(updates).toEqual([
      {
        id: 'sch-1',
        patch: {
          preRunHook: { command: 'node scripts/schedule-checks/x.mjs', timeoutMs: 90_000 },
        },
      },
    ]);
  });

  it('传 timeoutMs 但不传 scheduleId → 透传自测并在返回中回显 timeoutMs', async () => {
    const { registry, installCalls, updates } = setup({});
    const env = await callTool(registry, {
      script: 'process.exit(2)',
      scheduleName: 'PR Gate',
      timeoutMs: 45_000,
    });
    expect(env.ok).toBe(true);
    expect(installCalls[0]).toMatchObject({ scheduleName: 'PR Gate', timeoutMs: 45_000 });
    expect(env.data?.attached).toBe(false);
    expect(env.data?.timeoutMs).toBe(45_000);
    expect(String(env.data?.hint)).toContain('timeoutMs');
    expect(updates).toHaveLength(0);
  });

  it('拒绝未知参数(language / name)与非法 timeoutMs，保持 strictObject 校验', async () => {
    const { registry, installCalls } = setup({});
    const unknownKeys = await callTool(registry, {
      script: 'process.exit(0)',
      language: 'node',
      name: 'PR Gate',
    });
    expect(unknownKeys.ok).toBe(false);
    expect(unknownKeys.errorCode).toBe('INVALID_ARGS');
    const badTimeout = await callTool(registry, {
      script: 'process.exit(0)',
      timeoutMs: 0,
    });
    expect(badTimeout.ok).toBe(false);
    expect(badTimeout.errorCode).toBe('INVALID_ARGS');
    expect(installCalls).toHaveLength(0);
  });

  it('不传 scheduleId → 只落盘返回 command,不挂载', async () => {
    const { registry, updates } = setup({});
    const env = await callTool(registry, { description: 'run only on weekdays' });
    expect(env.ok).toBe(true);
    expect((env.data as Record<string, unknown>).attached).toBe(false);
    expect(updates).toHaveLength(0);
  });

  it('scheduleId 不存在 → NOT_FOUND', async () => {
    const { registry } = setup({ scheduleRow: null });
    const env = await callTool(registry, { scheduleId: 'nope', script: 'process.exit(0)' });
    expect(env.ok).toBe(false);
    expect(env.errorCode ?? env.code).toBe('NOT_FOUND');
  });
});

describe('multi-PR single-session advisory', () => {
  it('attaches non-breaking multiPrSessionWarning on schedule_create/update when another active PR schedule shares targetSessionId', async () => {
    const existing: Schedule[] = [
      {
        id: 'sch-existing',
        name: 'PR #101',
        prompt: 'follow 101',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        recurring: true,
        manual: false,
        agentKind: 'claude-code',
        workspaceKind: 'dialogue',
        useWorktree: false,
        targetSessionId: 'sess-shared',
        prTrigger: { url: 'https://github.com/makecindy/cindy/pull/101', change: 'any' },
        notify: { desktop: true, feishu: false },
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const fake = {
      list: async () => existing,
      create: async (input: CreateScheduleInput) => {
        const created: Schedule = {
          id: 'sch-new',
          name: input.name,
          prompt: input.prompt ?? '',
          kind: input.kind,
          cronExpr: input.cronExpr,
          timezone: input.timezone,
          recurring: input.recurring,
          manual: input.manual ?? false,
          agentKind: input.agentKind,
          workspaceKind: input.workspaceKind ?? 'dialogue',
          useWorktree: input.useWorktree,
          targetSessionId: input.targetSessionId,
          prTrigger: input.prTrigger,
          notify: input.notify,
          status: 'active',
          createdAt: 2,
          updatedAt: 2,
        };
        return created;
      },
      updateFromCurrent: async (id: string, build: (cur: Schedule) => Promise<Partial<Schedule>>) => {
        const cur: Schedule = {
          ...existing[0]!,
          id,
          targetSessionId: 'sess-other',
          prTrigger: { url: 'https://github.com/makecindy/cindy/pull/202', change: 'any' },
        };
        const patch = await build(cur);
        return { ...cur, ...patch };
      },
    };
    const registry = new SchedulerToolRegistry();
    const deps = { getScheduler: () => fake as never };
    registerScheduleCreateTool(registry, deps);
    registerScheduleUpdateTool(registry, deps);

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await registry.call(name, args);
      return JSON.parse((res.content[0] as { text: string }).text);
    };

    const warned = await callTool('schedule_create', {
      name: 'PR #102',
      prompt: 'follow 102',
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code',
      targetSessionId: 'sess-shared',
      prTrigger: { url: 'https://github.com/makecindy/cindy/pull/102', change: 'any' },
      notify: { desktop: true, feishu: false },
    });
    expect(warned.ok).toBe(true);
    expect(warned.data.multiPrSessionWarning).toMatchObject({
      targetSessionId: 'sess-shared',
      siblingSchedules: [{ id: 'sch-existing', name: 'PR #101', prUrls: ['https://github.com/makecindy/cindy/pull/101'] }],
    });

    const clean = await callTool('schedule_create', {
      name: 'PR #103',
      prompt: 'follow 103',
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code',
      targetSessionId: 'sess-dedicated',
      prTrigger: { url: 'https://github.com/makecindy/cindy/pull/103', change: 'any' },
      notify: { desktop: true, feishu: false },
    });
    expect(clean.ok).toBe(true);
    expect(clean.data.multiPrSessionWarning).toBeUndefined();

    const updatedWarn = await callTool('schedule_update', {
      id: 'sch-202',
      targetSessionId: 'sess-shared',
    });
    expect(updatedWarn.ok).toBe(true);
    expect(updatedWarn.data.multiPrSessionWarning?.siblingSchedules[0]?.id).toBe('sch-existing');
  });

  it('warns on remote persisted PR script combinations without additional RPCs', async () => {
    const url = 'https://github.com/example/project/pull/1';
    const preRunHook = { command: 'node /repo/check.mjs', timeoutMs: 5000 };
    let data = { ...baseCreate, id: 'remote-pr', status: 'active', manual: false,
      prTrigger: { url, change: 'review' }, preRunHook };
    const invoke = vi.fn(async (_device: string, op: string, args: unknown[]) => {
      if (op === 'create') data = { ...data, ...(args[0] as typeof data) };
      else if (op === 'update') data = { ...data, ...(args[1] as typeof data) };
      else throw new Error('unexpected RPC: ' + op);
      return { ok: true as const, data };
    });
    const registry = new SchedulerToolRegistry();
    const deps = { getScheduler: () => { throw new Error('local scheduler must not be called'); }, remote: {
      listDevices: async () => [], invoke,
    } };
    registerScheduleCreateTool(registry, deps);
    registerScheduleUpdateTool(registry, deps);
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await registry.call(name, { ...args, device: 'mac-b' });
      const envelope = JSON.parse((response.content[0] as { text: string }).text);
      expect(envelope.ok).toBe(true);
      return envelope.data;
    };
    expect((await call('schedule_create', { ...baseCreate, prTrigger: { url, change: 'review' }, preRunHook })).prTriggerPreRunHookWarning).toBeDefined();
    expect((await call('schedule_update', { id: data.id, name: 'renamed' })).prTriggerPreRunHookWarning).toBeDefined();
    expect((await call('schedule_update', { id: data.id, prTrigger: { url, change: 'any' } })).prTriggerPreRunHookWarning).toBeUndefined();
    expect(invoke.mock.calls.map(call => call[1])).toEqual(['create', 'update', 'update']);
  });

  it('attaches multiPrSessionWarning for remote device schedule_create/update without extra RPCs on non-PR writes', async () => {
    const remoteInvokes: Array<{ deviceId: string; op: string; args: unknown[] }> = [];
    const remoteActive: Schedule[] = [
      {
        id: 'remote-pr-1',
        name: 'PR #301',
        prompt: 'follow 301',
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        recurring: true,
        manual: false,
        agentKind: 'claude-code',
        workspaceKind: 'dialogue',
        useWorktree: false,
        targetSessionId: 'sess-shared',
        prTrigger: { url: 'https://github.com/makecindy/cindy/pull/301', change: 'any' },
        notify: { desktop: true, feishu: false },
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    let listShouldFail = false;
    const deps = {
      getScheduler: () => {
        throw new Error('local scheduler must not be called for remote device');
      },
      remote: {
        listDevices: async () => [],
        invoke: async (deviceId: string, op: string, args: unknown[]) => {
          remoteInvokes.push({ deviceId, op, args });
          if (op === 'list') {
            if (listShouldFail) return { ok: false as const, code: 'REMOTE_TIMEOUT', message: 'timeout' };
            return { ok: true as const, data: remoteActive };
          }
          if (op === 'create') {
            const input = args[0] as CreateScheduleInput;
            return {
              ok: true as const,
              data: {
                ...remoteActive[0]!,
                id: 'remote-new',
                name: input.name,
                prompt: input.prompt,
                targetSessionId: input.targetSessionId,
                prTrigger: input.prTrigger,
              },
            };
          }
          if (op === 'update') {
            const [id, patch] = args as [string, Partial<Schedule>];
            return {
              ok: true as const,
              data: {
                ...remoteActive[0]!,
                id,
                prTrigger: { url: 'https://github.com/makecindy/cindy/pull/303', change: 'any' },
                ...patch,
              },
            };
          }
          return { ok: false as const, code: 'UNSUPPORTED', message: op };
        },
      },
    };
    const registry = new SchedulerToolRegistry();
    registerScheduleCreateTool(registry, deps as never);
    registerScheduleUpdateTool(registry, deps as never);

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await registry.call(name, args);
      return JSON.parse((res.content[0] as { text: string }).text);
    };

    const remoteCreateWarn = await callTool('schedule_create', {
      device: 'mac-b',
      name: 'PR #302',
      prompt: 'follow 302',
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code',
      targetSessionId: 'mac-b::sess-shared',
      prTrigger: { url: 'https://github.com/makecindy/cindy/pull/302', change: 'any' },
      notify: { desktop: true, feishu: false },
    });
    expect(remoteCreateWarn.ok).toBe(true);
    expect(remoteCreateWarn.deviceId).toBe('mac-b');
    expect(remoteCreateWarn.data.multiPrSessionWarning).toMatchObject({
      targetSessionId: 'mac-b::sess-shared',
      siblingSchedules: [{ id: 'remote-pr-1', name: 'PR #301', prUrls: ['https://github.com/makecindy/cindy/pull/301'] }],
    });

    const remoteUpdateWarn = await callTool('schedule_update', {
      device: 'mac-b',
      id: 'remote-pr-3',
      targetSessionId: 'mac-b::sess-shared',
    });
    expect(remoteUpdateWarn.ok).toBe(true);
    expect(remoteUpdateWarn.data.multiPrSessionWarning?.siblingSchedules[0]?.id).toBe('remote-pr-1');

    remoteInvokes.length = 0;
    const nonPr = await callTool('schedule_create', {
      device: 'mac-b',
      name: 'Daily standup',
      prompt: 'run standup',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code',
      targetSessionId: 'mac-b::sess-shared',
      notify: { desktop: true, feishu: false },
    });
    expect(nonPr.ok).toBe(true);
    expect(nonPr.data.multiPrSessionWarning).toBeUndefined();
    expect(remoteInvokes.map((c) => c.op)).toEqual(['create']);

    listShouldFail = true;
    const listFailed = await callTool('schedule_create', {
      device: 'mac-b',
      name: 'PR #304',
      prompt: 'follow 304',
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code',
      targetSessionId: 'mac-b::sess-shared',
      prTrigger: { url: 'https://github.com/makecindy/cindy/pull/304', change: 'any' },
      notify: { desktop: true, feishu: false },
    });
    expect(listFailed.ok).toBe(true);
    expect(listFailed.data.multiPrSessionWarning).toBeUndefined();
  });
});

describe('schedule_get deferral visibility', () => {
  it('includes live deferral metadata when the schedule is consecutively deferred and omits it otherwise', async () => {
    const h = await makeHarness();
    try {
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await h.client.callTool({ name: 'call_tool', arguments: { name, args } });
        const parsed = parseToolResult(res as { content: unknown[] }).envelope;
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) throw new Error(parsed.code);
        return parsed.data as Record<string, unknown>;
      };
      const created = await call('schedule_create', {
        name: 'PR #122 follow',
        prompt: 'follow PR #122',
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        recurring: true,
        agentKind: 'claude-code',
        targetSessionId: 'sess-busy',
        notify: { desktop: true, feishu: false },
      });
      const id = String(created.id);

      const before = await call('schedule_get', { id });
      expect(before.deferral).toBeUndefined();

      vi.spyOn(h.scheduler, 'getRuntimeSnapshot').mockReturnValue({
        schedulerInstanceId: 'inst-1',
        inFlight: 0,
        slotsInUse: 0,
        maxConcurrentRuns: 4,
        inFlightRuns: [],
        waitingSchedules: [],
        deferredSchedules: [
          {
            scheduleId: id,
            scheduleName: 'PR #122 follow',
            targetSessionId: 'sess-busy',
            count: 4,
            firstAt: 1_700_000_000_000,
            lastReason: 'session-running',
          },
        ],
      });

      const during = await call('schedule_get', { id });
      expect(during.deferral).toEqual({
        count: 4,
        firstAt: 1_700_000_000_000,
        lastReason: 'session-running',
      });
    } finally {
      await h.cleanup();
    }
  });
});

describe('schedule_create dedicatedSession atomic provisioning', () => {
  it('provisions a dedicated session for a plugin caller, binds targetSessionId, strips workingDir, and commits', async () => {
    const commit = vi.fn();
    const rollback = vi.fn().mockResolvedValue(undefined);
    const provisionDedicatedSession = vi.fn().mockResolvedValue({
      sessionId: 'sess-dedicated-1',
      title: '#647 Mac dmg build',
      worktreeStatus: 'ready' as const,
      worktreePath: '/repo/.cindy-worktrees/pr-647',
      commit,
      rollback,
    });
    const h = await makeHarness({ provisionDedicatedSession });
    try {
      const res = await h.hostTools.call('schedule_create', {
        name: 'PR #647 follow',
        prompt: 'Follow PR #647',
        cronExpr: '*/10 * * * *',
        timezone: 'UTC',
        recurring: true,
        agentKind: 'claude-code',
        workingDir: '/should/be/ignored',
        dedicatedSession: {
          sourceSessionId: 'sess-source',
          title: '#647 Mac dmg build',
          useWorktree: 'auto',
        },
        notify: { desktop: true, feishu: false },
      });
      const parsed = parseToolResult(res as { content: unknown[] }).envelope;
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error(parsed.code);
      const data = parsed.data as Record<string, unknown>;
      expect(provisionDedicatedSession).toHaveBeenCalledWith({
        sourceSessionId: 'sess-source',
        title: '#647 Mac dmg build',
        useWorktree: 'auto',
      });
      expect(commit).toHaveBeenCalledOnce();
      expect(rollback).not.toHaveBeenCalled();
      expect(data.targetSessionId).toBe('sess-dedicated-1');
      expect(data.workingDir).toBeUndefined();
      expect(data.useWorktree).toBe(false);
      expect(data.dedicatedSession).toEqual({
        sessionId: 'sess-dedicated-1',
        title: '#647 Mac dmg build',
        worktreeStatus: 'ready',
        worktreePath: '/repo/.cindy-worktrees/pr-647',
      });
    } finally {
      await h.cleanup();
    }
  });

  it('forwards modelGroup and fallback modelRoute context to provisionDedicatedSession', async () => {
    const commit = vi.fn();
    const provisionDedicatedSession = vi.fn().mockResolvedValue({
      sessionId: 'sess-dedicated-mg',
      title: 'PR #648 follow',
      worktreeStatus: 'ready' as const,
      worktreePath: '/repo/.cindy-worktrees/pr-648',
      commit,
      rollback: vi.fn().mockResolvedValue(undefined),
    });
    const h = await makeHarness({ provisionDedicatedSession });
    try {
      const res = await h.hostTools.call('schedule_create', {
        name: 'PR #648 follow',
        prompt: 'Follow PR #648',
        cronExpr: '*/10 * * * *',
        timezone: 'UTC',
        recurring: true,
        agentKind: 'codex',
        modelAgentKind: 'codex',
        model: 'gpt-6.2-sol',
        providerId: 'openai-a',
        effort: 'xhigh',
        fastMode: 'ultrafast',
        modelAgentDeviceId: '',
        modelGroup: 'src:auto:openai:gpt-6.2-sol',
        dedicatedSession: {
          sourceSessionId: 'sess-source',
          title: 'PR #648 follow',
          useWorktree: 'auto',
        },
      });
      const parsed = parseToolResult(res as { content: unknown[] }).envelope;
      expect(parsed.ok).toBe(true);
      expect(provisionDedicatedSession).toHaveBeenCalledWith({
        sourceSessionId: 'sess-source',
        title: 'PR #648 follow',
        useWorktree: 'auto',
        modelGroup: 'src:auto:openai:gpt-6.2-sol',
        modelRoute: {
          agentKind: 'codex',
          model: 'gpt-6.2-sol',
          providerId: 'openai-a',
          effort: 'xhigh',
          fastMode: 'ultrafast',
          agentDeviceId: '',
        },
      });
      expect(commit).toHaveBeenCalledOnce();
    } finally {
      await h.cleanup();
    }
  });

  it('defaults agent caller sourceSessionId to current session and rejects cross-session spoofing', async () => {
    const provisionDedicatedSession = vi.fn().mockResolvedValue({
      sessionId: 'sess-dedicated-2',
      title: 'Follow task',
      rollback: vi.fn().mockResolvedValue(undefined),
    });
    const h = await makeHarness({
      provisionDedicatedSession,
      context: { sessionId: 'sess-current', agentKind: 'claude-code', workingDir: '/repo' },
    });
    try {
      const spoofed = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'schedule_create',
          args: {
            name: 'Follow task',
            prompt: 'Follow PR',
            cronExpr: '*/10 * * * *',
            timezone: 'UTC',
            recurring: true,
            agentKind: 'claude-code',
            dedicatedSession: { sourceSessionId: 'sess-other' },
          },
        },
      });
      const spoofedEnv = parseToolResult(spoofed as { content: unknown[] }).envelope;
      expect(spoofedEnv.ok).toBe(false);
      if (!spoofedEnv.ok) expect(spoofedEnv.code).toBe('INVALID_PARAMS');
      expect(provisionDedicatedSession).not.toHaveBeenCalled();

      const own = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'schedule_create',
          args: {
            name: 'Follow task',
            prompt: 'Follow PR',
            cronExpr: '*/10 * * * *',
            timezone: 'UTC',
            recurring: true,
            agentKind: 'claude-code',
            dedicatedSession: {},
          },
        },
      });
      const ownEnv = parseToolResult(own as { content: unknown[] }).envelope;
      expect(ownEnv.ok).toBe(true);
      expect(provisionDedicatedSession).toHaveBeenCalledWith({
        sourceSessionId: 'sess-current',
        title: 'Follow task',
        useWorktree: 'auto',
      });
    } finally {
      await h.cleanup();
    }
  });

  it('rolls back the provisioned session and skips commit when scheduler.create throws', async () => {
    const commit = vi.fn();
    const rollback = vi.fn().mockResolvedValue(undefined);
    const provisionDedicatedSession = vi.fn().mockResolvedValue({
      sessionId: 'sess-rollback',
      title: 'Rollback task',
      commit,
      rollback,
    });
    const h = await makeHarness({ provisionDedicatedSession });
    try {
      vi.spyOn(h.scheduler, 'create').mockRejectedValueOnce(new Error('invalid schedule rule'));
      const res = await h.hostTools.call('schedule_create', {
        name: 'Rollback task',
        prompt: 'Follow PR',
        cronExpr: '*/10 * * * *',
        timezone: 'UTC',
        recurring: true,
        agentKind: 'claude-code',
        dedicatedSession: { sourceSessionId: 'sess-source' },
      });
      const env = parseToolResult(res as { content: unknown[] }).envelope;
      expect(env.ok).toBe(false);
      if (!env.ok) expect(env.code).toBe('INVALID_PARAMS');
      expect(rollback).toHaveBeenCalledOnce();
      expect(commit).not.toHaveBeenCalled();
    } finally {
      await h.cleanup();
    }
  });

  it('returns UNSUPPORTED_CAPABILITY when host does not wire provisionDedicatedSession and rejects mutually exclusive options', async () => {
    const h = await makeHarness();
    try {
      const unsupported = await h.hostTools.call('schedule_create', {
        name: 'No host support',
        prompt: 'Follow PR',
        cronExpr: '*/10 * * * *',
        timezone: 'UTC',
        recurring: true,
        agentKind: 'claude-code',
        dedicatedSession: { sourceSessionId: 'sess-source' },
      });
      const unsupportedEnv = parseToolResult(unsupported as { content: unknown[] }).envelope;
      expect(unsupportedEnv.ok).toBe(false);
      if (!unsupportedEnv.ok) expect(unsupportedEnv.code).toBe('UNSUPPORTED_CAPABILITY');

      for (const badExtra of [
        { targetSessionId: 'sess-x' },
        { bindToCurrentSession: true },
        { persistentSession: true },
        { useWorktree: true },
        { executionMode: 'script', scriptConfig: { command: 'node a.mjs' }, workingDir: '/repo' },
      ]) {
        const res = await h.hostTools.call('schedule_create', {
          name: 'Conflict',
          prompt: 'Follow PR',
          cronExpr: '*/10 * * * *',
          timezone: 'UTC',
          recurring: true,
          agentKind: 'claude-code',
          dedicatedSession: { sourceSessionId: 'sess-source' },
          ...badExtra,
        });
        const env = parseToolResult(res as { content: unknown[] }).envelope;
        expect(env.ok).toBe(false);
        if (!env.ok) expect(env.code).toBe('INVALID_PARAMS');
      }
    } finally {
      await h.cleanup();
    }
  });

  it('surfaces customRoutes before concrete models in schedule_list_models', async () => {
    const h = await makeHarness({
      listModels: async () => ({
        ok: true as const,
        agentDeviceId: null,
        customRoutes: [
          {
            id: 'worker-pool',
            name: '苦工',
            note: '批量改写、跑单测、日常杂活',
            models: ['GPT-5.4 Mini'],
            strategy: 'expiring',
            sources: 2,
            available: true,
          },
        ],
        mergedProviderRoutes: [
          { id: 'auto:openai::gpt-5.4', name: 'GPT-5.4', parentName: 'OpenAI', strategy: 'expiring', sources: 2 },
        ],
        codex: [{ id: 'gpt-5.4', label: 'GPT-5.4', providers: [{ id: 'openai', name: 'OpenAI' }] }],
      }),
    });
    try {
      const res = await h.hostTools.call('schedule_list_models', {});
      const env = parseToolResult(res as { content: unknown[] }).envelope;
      expect(env.ok).toBe(true);
      if (!env.ok) throw new Error('expected ok');
      const data = env.data as Record<string, unknown>;
      const keys = Object.keys(data);
      expect(keys.indexOf('customRoutes')).toBeGreaterThan(-1);
      expect(keys.indexOf('customRoutes')).toBeLessThan(keys.indexOf('codex'));
      expect(keys.indexOf('selectionGuidance')).toBeLessThan(keys.indexOf('codex'));
      expect(data.customRoutes).toEqual([
        {
          id: 'worker-pool',
          name: '苦工',
          note: '批量改写、跑单测、日常杂活',
          models: ['GPT-5.4 Mini'],
          strategy: 'expiring',
          sources: 2,
          available: true,
        },
      ]);
      expect(data.mergedProviderRoutes).toEqual([
        { id: 'auto:openai::gpt-5.4', name: 'GPT-5.4', parentName: 'OpenAI', strategy: 'expiring', sources: 2 },
      ]);
    } finally {
      await h.cleanup();
    }
  });

  it('restores Zod default English locale when globalConfig.localeError was stripped by a bundler', async () => {
    const h = await makeHarness();
    const prevLocaleError = z.config().localeError;
    try {
      z.config({ localeError: undefined });
      const res = await h.hostTools.call('schedule_list', { unknownField: 1 });
      const raw = JSON.parse(((res as { content: Array<{ text: string }> }).content[0]!).text) as {
        ok: boolean;
        errorCode?: string;
        data?: { validation_errors?: Array<{ code?: string; keys?: string[]; message?: string }> };
      };
      expect(raw.ok).toBe(false);
      expect(raw.errorCode).toBe('INVALID_ARGS');
      expect(raw.data?.validation_errors?.[0]).toMatchObject({
        code: 'unrecognized_keys',
        keys: ['unknownField'],
      });
      expect(raw.data?.validation_errors?.[0]?.message).toContain('Unrecognized key');
      expect(raw.data?.validation_errors?.[0]?.message).toContain('unknownField');
    } finally {
      z.config({ localeError: prevLocaleError });
      await h.cleanup();
    }
  });

  it('defaults companion schedule_create groupDelivery to caller bot, authorizes owner plan, and clears on update', async () => {
    const grant = vi.fn(async (): Promise<'confirm'> => 'confirm');
    const captureCindyGroupDeliveryOwner = vi.fn(() => grant);
    const groupUuid = '20000000-0000-4000-8000-000000000100';
    const h = await makeHarness({
      context: { sessionId: 'companion-dm-1', agentKind: 'codex', workingDir: '' },
      captureCindyGroupDeliveryOwner,
      resolveCallerCompanionBotId: async () => 'bot-helper-1',
    });
    try {
      const createdRes = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'schedule_create',
          args: {
            ...baseCreate,
            name: 'Release Announcement',
            prompt: 'Post release notes',
            groupDelivery: {
              groupId: groupUuid,
              groupName: 'Release Group',
            },
          },
        },
      });
      const created = parseToolResult(createdRes as { content: unknown[]; isError?: boolean });
      expect(created.isError).toBe(false);
      expect(created.envelope).toMatchObject({
        ok: true,
        data: {
          groupNeedsConfirmation: true,
          groupDeliveryNotice: expect.stringContaining('自动化'),
          groupDelivery: {
            groupId: groupUuid,
            sender: 'bot',
            botId: 'bot-helper-1',
            groupName: 'Release Group',
          },
        },
      });
      expect(captureCindyGroupDeliveryOwner).toHaveBeenCalledWith({ sessionId: 'companion-dm-1', agentKind: 'codex', workingDir: '' });
      expect(grant).toHaveBeenCalledTimes(1);

      const scheduleId = ((created.envelope as { ok: true; data: { id: string } }).data).id;
      const editRes = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'schedule_update',
          args: { id: scheduleId, name: 'Renamed', prompt: 'Post something else' },
        },
      });
      expect(parseToolResult(editRes as { content: unknown[]; isError?: boolean }).isError).toBe(false);
      expect(grant).toHaveBeenCalledTimes(1);
      const redeliverRes = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'schedule_update',
          args: { id: scheduleId, groupDelivery: { groupId: groupUuid } },
        },
      });
      expect(parseToolResult(redeliverRes as { content: unknown[]; isError?: boolean }).isError).toBe(false);
      expect(grant).toHaveBeenCalledTimes(2);

      const boundRes = await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_create', args: { ...baseCreate, targetSessionId: 'group-lane-session' } },
      });
      const bound = parseToolResult(boundRes as { content: unknown[]; isError?: boolean });
      const boundPlan = ((bound.envelope as { ok: true; data: { id: string; groupDelivery?: unknown } }).data);
      expect(boundPlan.groupDelivery).toBeUndefined();
      grant.mockClear();
      captureCindyGroupDeliveryOwner.mockClear();
      const rescheduleRes = await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'schedule_update', args: { id: boundPlan.id, name: 'Renamed bound', cronExpr: '0 10 * * *' } },
      });
      expect(parseToolResult(rescheduleRes as { content: unknown[]; isError?: boolean }).isError).toBe(false);
      expect(captureCindyGroupDeliveryOwner).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
      const clearedRes = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'schedule_update',
          args: {
            id: scheduleId,
            groupDelivery: null,
          },
        },
      });
      const cleared = parseToolResult(clearedRes as { content: unknown[]; isError?: boolean });
      expect(cleared.isError).toBe(false);
      expect((cleared.envelope as { ok: true; data: { groupDelivery?: unknown } }).data.groupDelivery).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });
  it('resolves group delivery defaults and forwards clears across computers', async () => {
    const invoke = vi.fn(async (_deviceId: string, _op: string, _args: unknown[]) =>
      ({ ok: true as const, data: { id: 'remote-plan' } }));
    const registry = new SchedulerToolRegistry();
    const deps = {
      getScheduler: () => { throw new Error('must use the remote scheduler'); },
      resolveCallerCompanionBotId: async () => 'my-bot',
      remote: { invoke, listDevices: async () => [] },
    };
    const context = (): LiziMcpSessionContext => ({ sessionId: 'companion-dm', agentKind: 'codex', workingDir: '' });
    registerScheduleCreateTool(registry, deps, context);
    registerScheduleUpdateTool(registry, deps, context);
    const groupId = '20000000-0000-4000-8000-000000000100';
    const device = 'mac-b';
    const groupDelivery = { groupId, sender: 'bot', botId: 'my-bot' };
    await registry.call('schedule_create', { ...baseCreate, device, groupDelivery: { groupId } });
    expect(invoke).toHaveBeenLastCalledWith(device, 'create', [expect.objectContaining({ groupDelivery })]);
    await registry.call('schedule_update', { id: 'remote-plan', device, groupDelivery: { groupId, sender: 'bot' } });
    expect(invoke).toHaveBeenLastCalledWith(device, 'update', ['remote-plan', { groupDelivery }]);
    await registry.call('schedule_update', { id: 'remote-plan', device, groupDelivery: null });
    expect(invoke).toHaveBeenLastCalledWith(device, 'update', ['remote-plan', { groupDelivery: null }]);
  });

  it('forwards expectedRepo from GitHub prTrigger.url when provisioning a dedicated session without workingDir', async () => {
    const provisionDedicatedSession = vi.fn(async () => ({
      sessionId: 'dedicated-pr-602',
      title: 'PR #602',
      workingDir: '/repos/cindy-official-plugins/.cindy-worktrees/pr-602',
      worktreePath: '/repos/cindy-official-plugins/.cindy-worktrees/pr-602',
      worktreeStatus: 'ready' as const,
      commit: vi.fn(),
      rollback: vi.fn(async () => {}),
    }));
    const h = await makeHarness({
      provisionDedicatedSession,
      context: { sessionId: 'src-session', agentKind: 'claude-code', workingDir: '/repos/cindy' },
    });
    try {
      const { workingDir: _omitWorkingDir, ...withoutWorkingDir } = baseCreate;
      const res = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'schedule_create',
          args: {
            ...withoutWorkingDir,
            name: 'PR #602',
            prTrigger: {
              url: 'https://github.com/MakeCindy/cindy-official-plugins/pull/602',
              change: 'any',
            },
            dedicatedSession: {
              title: '#602 feat(slack)',
              useWorktree: 'auto',
            },
          },
        },
      });
      const parsed = parseToolResult(res as { content: unknown[]; isError?: boolean });
      expect(parsed.isError).toBe(false);
      expect(provisionDedicatedSession).toHaveBeenCalledWith(expect.objectContaining({
        sourceSessionId: 'src-session',
        expectedRepo: 'makecindy/cindy-official-plugins',
      }));
    } finally {
      await h.cleanup();
    }
  });

});
