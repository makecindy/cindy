/**
 * cindy_schedulerMcpServer smoke test.
 *
 * 用 MCP SDK 真实 Client + InMemoryTransport pair（@modelcontextprotocol/sdk
 * 提供的 in-process transport）连真 `createSchedulerMcpServer`，端到端验证：
 *
 *   - list_tools 入口：无参数 → 返回 categories；传 category='scheduler' → 13 个 tool
 *   - call_tool 入口：透传到 SchedulerToolRegistry；正确分发 handler
 *   - 真 Scheduler（InMemoryStorage + mock runner）的 create / list / get /
 *     run_now / list_runs 行为透传给 MCP 调用方时形态正确
 *   - MCP 错误码翻译契约：
 *       * UNKNOWN_TOOL — 调不存在的 tool
 *       * INVALID_ARGS — zod schema 校验失败（带 schema 自纠 payload）
 *       * NOT_FOUND    — Scheduler 抛 'schedule {id} not found'
 *       * SCHEDULER_NOT_READY — getScheduler() 抛 'scheduler not started'
 *
 * 不 cover 的边界（仍需在 desktop 端到端验证）：
 *   - cc / codex agent 把 cindy_scheduler provider 拼进 mcpServers config 的 spawn 链
 *   - 真 LLM 模型在对话里能 discovery 并调用这些 tool
 *   - GUI 列表 onEvent 推送实时刷新
 */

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

// ── In-memory ScheduleStorage / Runner / Clock (same shape as Phase 1 tests) ──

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
  async getRun(id: string): Promise<ScheduleRun | null> {
    const ex = this.runs.get(id);
    return ex ? { ...ex } : null;
  }
  async markRunRead(runId: string): Promise<string | null> {
    const row = this.runs.get(runId);
    if (!row || row.readAt != null) return null;
    if (!['success', 'failed', 'aborted', 'interrupted'].includes(row.status)) return null;
    row.readAt = Date.now();
    return row.scheduleId;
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
  // 与真实现相同的 CAS 语义:active 且 nextFireAt 精确匹配才认领(置空),否则 null。
  async claimDueFire(id: string, expectedNextFireAt: number): Promise<Schedule | null> {
    const ex = this.schedules.get(id);
    if (!ex || ex.status !== 'active' || ex.nextFireAt !== expectedNextFireAt) return null;
    ex.nextFireAt = undefined;
    return { ...ex };
  }
}

class FakeClock {
  current = Date.UTC(2026, 0, 1, 0, 0, 30); // 2026-01-01 00:00:30 UTC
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

// ── Test harness: real MCP server + real Client over in-memory transport ────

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
    tickIntervalMs: 60_000_000, // effectively disabled
  });
  // Don't start() — tests don't need the tick loop, and `start()` would try
  // to compute nextFireAt for any pre-existing actives (none here).

  const server = createSchedulerMcpServer({
    getSessionProject: opts?.getSessionProject,
    provisionDedicatedSession: opts?.provisionDedicatedSession,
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

// Helpers to extract the JSON envelope our handlers wrap responses with.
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

// ── Tests ────────────────────────────────────────────────────────────────────

describe('cindy_scheduler MCP server (in-process smoke)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await makeHarness();
  });

  // Unit, parity #18: the plugin entry must manage the real Scheduler without a
  // Session. Existing MCP tests cover task calls, not the in-process plugin caller.
  // Minimal input: explicit schedule fields and a plugin context with no sessionId.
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

  // Unit integration: account management must be discoverable and reachable through
  // the public MCP dispatcher, including an endpoint belonging to an offline device.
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

  // Integration: schema parsing used to strip the Agent location. Follow the real
  // MCP dispatcher through create/update and verify the saved route and null clear.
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
    // 类目概览要在第一步就写明用途与作用范围(本机 / 可跨电脑)。
    expect(payload.categories).toEqual([
      { name: 'scheduler', tool_count: 13, description: expect.stringMatching(/各自的电脑.*schedule_create.*只在本机/) },
    ]);
    // Agent/user parity: the first discovery result must expose remote trigger
    // configuration while keeping secret/URL operations out of Agent tools.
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

  // Unit: schema lookup is read-only even for destructive scheduler operations.
  it.each(['schedule_create', 'schedule_update'])('describes %s including manual without changing a schedule', async (name) => {
    try {
      const result = await h.client.callTool({ name: 'list_tools', arguments: { name } });
      const metadata = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      expect(metadata).toMatchObject({ ok: true, tool: { name, inputSchema: { type: 'object' } } });
      expect(metadata.tool.inputSchema.properties).toHaveProperty('timezone');
      expect(metadata.tool.inputSchema.properties.manual).toMatchObject({ type: 'boolean', description: expect.any(String) });
      expect(metadata.tool.inputSchema.required).not.toContain('manual');
      expect(await h.storage.list()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it('list_tools(category=scheduler) lists all 13 tools by name', async () => {
    const result = await h.client.callTool({
      name: 'list_tools',
      arguments: { category: 'scheduler' },
    });
    const first = (result.content as Array<{ type: string; text: string }>)[0];
    const payload = JSON.parse(first.text) as {
      ok: boolean;
      tools: { name: string }[];
    };
    expect(payload.ok).toBe(true);
    const names = payload.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'schedule_create',
      'schedule_delete',
      'schedule_delete_run',
      'schedule_get',
      'schedule_list',
      'schedule_list_runs',
      'schedule_mark_run_read',
      'schedule_notify_current_run',
      'schedule_pause',
      'schedule_resume',
      'schedule_run_now',
      'schedule_silence_current_run',
      'schedule_update',
    ]);
    await h.cleanup();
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

  it('call_tool(schedule_create) creates a schedule and call_tool(schedule_list) returns it (same payload as scheduler.list)', async () => {
    // schedule_create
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

    // schedule_list — verify the same payload shape as scheduler.list().
    const listed = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_list', args: {} },
    });
    const listedEnv = parseToolResult(listed as { content: unknown[]; isError?: boolean }).envelope;
    if (!listedEnv.ok) throw new Error('unreachable');
    const fromMcp = listedEnv.data as Schedule[];
    const fromScheduler = await h.scheduler.list();
    expect(fromMcp).toEqual(fromScheduler);
    expect(fromMcp).toHaveLength(1);
    expect(fromMcp[0]).toEqual(createdData);

    // schedule_list(compact: true, targetSessionId) omits bulky prompt while preserving key fields.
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

  // Unit: follow-up tasks run in a sibling checkout; keep the host-attested project across scheduler storage.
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

  // #10791, unit: the real MCP gateway used to reject manual before reaching
  // Scheduler. Cover persisted trigger state and nextFireAt for both execution
  // modes; the existing create/update tests only exercise timed schedules.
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
      // Preserve the existing engine rejection (currently classified INTERNAL);
      // the important boundary is no write, with the specific recurring reason.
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
    // intervalMs 模式下引擎不解析 cronExpr,工具层必须补回校验,否则非法 cron 静默落库。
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
    // arrange: create
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: baseCreate as unknown as Record<string, unknown> },
    });
    const createdData = (parseToolResult(
      created as { content: unknown[]; isError?: boolean },
    ).envelope as { ok: true; data: Schedule }).data;
    const before = createdData.nextFireAt;

    // act: run_now
    const runResult = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_run_now', args: { id: createdData.id } },
    });
    const runEnv = parseToolResult(
      runResult as { content: unknown[]; isError?: boolean },
    ).envelope as { ok: true; data: { runId: string } };
    expect(typeof runEnv.data.runId).toBe('string');
    expect(runEnv.data.runId).toBeTruthy();

    // assert: nextFireAt unchanged
    const after = await h.scheduler.get(createdData.id);
    expect(after?.nextFireAt).toBe(before);

    // assert: list_runs sees a success run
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

  // Unit, #15688: exercise repeated name-only calls through the actual MCP
  // envelope. The existing validation test only covers explicit arguments.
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
      arguments: { name: 'schedule_create', args: { name: 'x' } /* missing prompt/cron/etc */ },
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
    // schedule_get returns null when not found per Scheduler API; we透传 null.
    // (compare: schedule_run_now / schedule_pause / etc throw 'not found'.)
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_get', args: { id: 'does-not-exist' } },
    });
    const env = parseToolResult(result as { content: unknown[]; isError?: boolean }).envelope;
    // 本机读取自带范围：data:null 只说明本机没有。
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

  // Unit, agent-user-parity: one run record can be marked read or removed without
  // deleting the automation. Delete uses summarizeRun().canDelete, the same
  // gate as the run card, so a running or legacy session run stays. Marking
  // read again, or marking a missing id, succeeds and does nothing. A second
  // delete reports NOT_FOUND. Minimal input: one finished unread run, one
  // running run, and one legacy-session id.
  it('marks one finished run read and deletes only that record', async () => {
    const created = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_create', args: baseCreate as unknown as Record<string, unknown> },
    });
    const createdEnv = parseToolResult(created as { content: unknown[]; isError?: boolean }).envelope;
    if (!createdEnv.ok) throw new Error('create failed');
    const scheduleId = (createdEnv.data as Schedule).id;
    await h.storage.insertRun({
      id: 'run-finished',
      scheduleId,
      firedAt: 1,
      status: 'success',
    });
    await h.storage.insertRun({
      id: 'run-live',
      scheduleId,
      firedAt: 2,
      status: 'running',
    });
    await h.storage.insertRun({
      id: 'legacy-session:old',
      scheduleId,
      firedAt: 3,
      status: 'failed',
    });
    const marked = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_mark_run_read', args: { runId: 'run-finished' } },
    });
    expect(parseToolResult(marked as { content: unknown[] }).envelope).toEqual({
      ok: true,
      data: { scheduleId, marked: true },
    });
    const again = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_mark_run_read', args: { runId: 'run-finished' } },
    });
    expect(parseToolResult(again as { content: unknown[] }).envelope).toEqual({
      ok: true,
      data: { scheduleId, marked: false, reason: 'already-read' },
    });
    const live = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_mark_run_read', args: { runId: 'run-live' } },
    });
    expect(parseToolResult(live as { content: unknown[] }).envelope).toEqual({
      ok: true,
      data: { scheduleId, marked: false, reason: 'not-terminal' },
    });
    const removed = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_delete_run', args: { runId: 'run-finished' } },
    });
    expect(parseToolResult(removed as { content: unknown[] }).envelope).toEqual({
      ok: true,
      data: { deleted: 'run-finished' },
    });
    const blocked = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_delete_run', args: { runId: 'run-live' } },
    });
    expect(parseToolResult(blocked as { content: unknown[] }).envelope).toMatchObject({
      ok: false,
      code: 'INVALID_PARAMS',
    });
    const legacy = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_delete_run', args: { runId: 'legacy-session:old' } },
    });
    expect(parseToolResult(legacy as { content: unknown[] }).envelope).toMatchObject({
      ok: false,
      code: 'INVALID_PARAMS',
    });
    expect((await h.storage.listRuns(scheduleId)).map((run) => run.id).sort()).toEqual([
      'legacy-session:old',
      'run-live',
    ]);
    const secondDelete = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_delete_run', args: { runId: 'run-finished' } },
    });
    expect(parseToolResult(secondDelete as { content: unknown[] }).envelope).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
    const markMissing = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'schedule_mark_run_read', args: { runId: 'run-finished' } },
    });
    expect(parseToolResult(markMissing as { content: unknown[] }).envelope).toEqual({
      ok: true,
      data: { marked: false, reason: 'not-found' },
    });
    expect(await h.storage.get(scheduleId)).toMatchObject({ id: scheduleId });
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

  // ── script 模式(仅运行脚本,executionMode='script')────────────────────────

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

  // Unit / #10840 parity: the real MCP create/update schemas must accept the
  // same grants as the UI. Existing script cases only used the older grants;
  // settings.read + usage.read previously failed before reaching Scheduler.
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

    // agent → script(patch 同时带 scriptConfig)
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

    // script 状态下清空 scriptConfig(不切回 agent)→ 引擎合并态校验拦下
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

    // script → agent(同时清 scriptConfig)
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

  it('call_tool(schedule_update, targetSessionId=null) preserves a binding when switching to script, and explicitly unbinds with null', async () => {
    // Omitted target preserves the lifecycle owner; explicit null clears it.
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

    // 切到 script 保留生命周期绑定；只有显式 null 才解绑。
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

    // targetSessionId: null 解绑 + 切 script,一个 patch 完成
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

// ── schedule_silence_current_run: 按 session 自动定位 runId 的分支逻辑 ──────────
//
// 直接在 SchedulerToolRegistry 上注册该工具(fake scheduler + 可配 getSessionContext),
// 调 registry.call 验证四条分支,无需起 MCP transport / 真 fire。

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
      // deps：只需 getScheduler 返回 fake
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
    // 即便 agent 错传了别的 runId,也只命中按 session 解析出的本轮 run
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
    expect(fake.silencedArg).toBeUndefined(); // 未尝试静默任何 run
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
        kind: 'cron',
        useWorktree: false,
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

      // 1. 传 expectedRunId: A(已过期) → NOT_FOUND，B 保持静默，无 notified 事件
      const strictExpired = await callNotify(registry, { expectedRunId: 'run-A-expired' });
      expect(strictExpired.ok).toBe(false);
      expect(strictExpired.code).toBe('NOT_FOUND');
      expect(scheduler.isRunSilenced(runBId)).toBe(true);
      expect(events).toEqual([]);

      // 2. 严格模式匹配活跃轮次 B → 首次解除 B 静默并发出 1 次 notified 事件
      vendorRunId = runBId;
      const strictOk = await callNotify(registry, { expectedRunId: runBId });
      expect(strictOk.ok).toBe(true);
      expect(strictOk.data).toMatchObject({ notified: true, runId: runBId });
      expect(scheduler.isRunSilenced(runBId)).toBe(false);
      expect(events).toEqual([{ type: 'notified', runId: runBId }]);

      // 3. 同一活跃轮次 B 重复调用 expectedRunId: B → 返回同一成功回执，不重复发 notified 事件
      const repeat = await callNotify(registry, { expectedRunId: runBId });
      expect(repeat.ok).toBe(true);
      expect(repeat.data).toMatchObject({ notified: true, runId: runBId });
      expect(events).toEqual([{ type: 'notified', runId: runBId }]);

      // 4. 不传 expectedRunId 时，即使宿主仍指向过期 A 也能保持原有回退到 B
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

// ── schedule_create / schedule_update: Webhook 触发需要 Cindy 账号 ───────────────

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

  // 规则：docs/product-rules/plugin-event-triggers.md。插件事件只在本机交接，不需要账号或接收服务。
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

  // 规则：docs/product-rules/schedule-webhook-trigger.md。Agent 能选发送方，但密钥不经过模型。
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

// ── schedule_create: bindToCurrentSession 按 ctx 自动绑定 targetSessionId ───────

describe('schedule_create — bindToCurrentSession', () => {
  function setup(sessionId?: string) {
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
    };
    registerScheduleCreateTool(
      registry,
      { getScheduler: () => fakeScheduler as never },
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
    };
  }

  it('bindToCurrentSession=true + ctx 有 sessionId → targetSessionId 自动绑为当前会话(覆盖 agent 传的)', async () => {
    const { created, registry } = setup('sess-current');
    const env = await callCreate(registry, {
      bindToCurrentSession: true,
      targetSessionId: 'sess-WRONG-stale', // 模拟 agent 复用了过期 id
    });
    expect(env.ok).toBe(true);
    expect(created.input?.targetSessionId).toBe('sess-current');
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

// ── schedule_update: intervalMs / preRunHook.timeoutMs 的真 partial 边界翻译 ─────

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
      // 身份 stabilizer:hook 用例只验证 timeoutMs 的 partial 语义,不测路径固化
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
    // 此前四个字段 schema 只收 string,agent 想把伙伴接管期钉上的 Codex 路由清掉
    // 只能拿到 INVALID_ARGS,陈旧 model 永远摘不下来。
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
    // worktree 需要 workingDir 作为基仓,只清目录会留下一条每次 fire 都失败的任务(codex review)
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

    // 任务本来没开 worktree → 直接清
    const plain = setup({ workingDir: '/repo', useWorktree: false });
    const env = await callUpdate(plain.registry, { workingDir: null });
    expect(env.ok).toBe(true);
    expect(plain.updated.patch?.workingDir).toBeUndefined();
    expect(plain.updated.patch?.workspaceKind).toBe('dialogue');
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
    // 真 partial 保留原 interval → 引擎按 now + intervalMs 重排、不解析 cron;
    // 工具层必须无条件校验显式提供的 cronExpr,否则坏表达式潜伏到切回 cron 才爆。
    const { updated, registry } = setup({ intervalMs: 600_000 });
    const env = await callUpdate(registry, { cronExpr: 'not-a-cron' });
    expect(env.ok).toBe(false);
    expect(updated.patch).toBeUndefined();

    const okEnv = await callUpdate(registry, { cronExpr: '*/10 * * * *' });
    expect(okEnv.ok).toBe(true);
  });

  it('preRunHook.timeoutMs 带 key 的 undefined → 视作缺省沿用现有超时,不是清除', async () => {
    // JSON 表达不出这个形态,但进程内调用能;只有 null 才是清除
    // (copilot review 指出带 key undefined 曾漏进清空分支)。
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

// ── schedule_update: bindToCurrentSession 同 create 语义 ────────────────────────

describe('schedule_update — bindToCurrentSession', () => {
  function setup(sessionId?: string) {
    const updated: { id?: string; patch?: { targetSessionId?: string } } = {};
    const fakeScheduler = {
      update: (id: string, patch: { targetSessionId?: string }) => {
        updated.id = id;
        updated.patch = patch;
        return { id, ...patch };
      },
      updateFromCurrent: async (
        id: string,
        buildPatch: (current: Schedule) => Promise<{ targetSessionId?: string }>,
      ) => fakeScheduler.update(id, await buildPatch({ id } as Schedule)),
    };
    const registry = new SchedulerToolRegistry();
    const sessionCtx: LiziMcpSessionContext = {
      agentKind: 'claude-code',
      workingDir: '/x',
      sessionId,
    };
    registerScheduleUpdateTool(
      registry,
      { getScheduler: () => fakeScheduler as never },
      () => sessionCtx,
    );
    return { updated, registry };
  }

  async function callUpdate(registry: SchedulerToolRegistry, extra: Record<string, unknown>) {
    const res = await registry.call('schedule_update', { id: 'sch-1', ...extra });
    return JSON.parse((res.content[0] as { text: string }).text) as { ok: boolean; code?: string };
  }

  it('bindToCurrentSession=true + ctx 有 sessionId → patch.targetSessionId 改绑当前会话(覆盖 agent 传的旧值)', async () => {
    const { updated, registry } = setup('sess-current');
    const env = await callUpdate(registry, {
      bindToCurrentSession: true,
      targetSessionId: '6fb7-stale', // 复刻用户场景:传了过期 id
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

// ── 网关 strict:未知字段必须报错,不能静默丢弃 ────────────────────────────────

describe('SchedulerToolRegistry — strict args (no silent drop)', () => {
  it('传未知字段 → INVALID_ARGS(而非 ok:true 静默忽略)', async () => {
    const registry = new SchedulerToolRegistry();
    registerScheduleUpdateTool(
      registry,
      { getScheduler: () => ({ update: () => ({ id: 'x' }) }) as never },
      () => ({ agentKind: 'claude-code', workingDir: '/x', sessionId: 's' }),
    );
    // 拼错 / 不支持的字段:旧行为会被剥掉并 ok:true,strict 后必须报错
    const res = await registry.call('schedule_update', {
      id: 'sch-1',
      bindToCurrentSesion: true, // 故意拼错(少一个 s)
    });
    const env = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      errorCode?: string;
    };
    expect(env.ok).toBe(false);
    expect(env.errorCode).toBe('INVALID_ARGS');
  });
});

// ── schedule_delete / schedule_pause: caller-ownership 豁免透传 ────────────────
//
// agent 在任务 run 内 delete/pause 自己所属的 schedule 时,MCP 层应把按调用方
// session 解析出的 in-flight runId 作为 exemptRunId 传给 engine(否则 engine 会
// abort 发起方自己这轮 run —— 自杀式竞态,真实事故:PR 心跳 merge 后删除自己)。
// fake scheduler 记录收到的 opts,验证四条分支的透传形态。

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

  // 回归(飞书/GitHub 跟进卡收尾自杀):插件经 host.call 代调 schedule_delete / schedule_pause
  // 时 sessionId 恒为 undefined,须按宿主验身的在途插件工具调用 session 反查豁免 run。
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

// ── schedule_set_pre_run_hook: 前置检查脚本统一安装通道 ─────────────────────────
//
// fake scheduler + fake hookScript service,验证:上下文继承(scheduleId → 目录/
// 名称/现有命令)、挂载、缺参校验、host 未注入服务时不注册。

describe('schedule_set_pre_run_hook — 统一安装通道', () => {
  interface InstallCall {
    script?: string;
    description?: string;
    scheduleName?: string;
    workingDir?: string;
    currentCommand?: string;
    providerId?: string;
    agentKind?: 'codex' | 'claude-code';
    model?: string;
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
        return { id, ...patch } as never;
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

  // PR #6832: the real tool must select the local utility route for remote bound
  // tasks. Existing tests only inherited cwd, without remote-only model/provider.
  // Minimal input: targetSessionId + remote provider, no schedule.agentDeviceId.
  // Tier: unit; fake installer captures its public route and attachment result.
  // Windows standalone: 0.85s for the file's 70 tests.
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

  it('传 scheduleId 重挂时保留任务现有 timeoutMs(修改脚本不动超时)', async () => {
    const { registry, updates } = setup({
      scheduleRow: {
        id: 'sch-1',
        name: 'PR 巡检',
        workingDir: '/repo',
        preRunHook: { command: 'node scripts/schedule-checks/old.mjs', timeoutMs: 60_000 },
      },
    });
    const env = await callTool(registry, { scheduleId: 'sch-1', script: 'process.exit(2)' });
    expect(env.ok).toBe(true);
    expect(updates).toEqual([
      {
        id: 'sch-1',
        patch: {
          preRunHook: { command: 'node scripts/schedule-checks/x.mjs', timeoutMs: 60_000 },
        },
      },
    ]);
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

// 测试价值：
// - 防退化点：同一会话绑定多条不同 PR 调度易造成队列串行阻塞。
// - 触发条件：schedule_create 与 schedule_update 在本机及远端同会话已有不同 PR 调度时触发 multiPrSessionWarning，非 PR 调度或无冲突时保持原回包结构且不额外发远端 list RPC。
// - 生产入口与可观察结果：真实 registerScheduleCreateTool / registerScheduleUpdateTool + 内存 SchedulerToolRegistry。
// - 依赖策略：纯内存 fake scheduler 与 fake remote，无网络、无真实时钟等待。
// - 对应规则或根因：单会话多 PR 绑定非破坏性告警。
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

    // Different PR URL on same targetSessionId -> returns warning without blocking creation.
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

    // Separate session -> no warning attached (exact backward-compatible shape).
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

    // Repointing an existing PR #202 schedule onto sess-shared via schedule_update also warns.
    const updatedWarn = await callTool('schedule_update', {
      id: 'sch-202',
      targetSessionId: 'sess-shared',
    });
    expect(updatedWarn.ok).toBe(true);
    expect(updatedWarn.data.multiPrSessionWarning?.siblingSchedules[0]?.id).toBe('sch-existing');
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

    // Remote create targeting same session with a different PR -> warns with qualified session id.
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

    // Remote update repointing PR #303 onto same session -> warns.
    const remoteUpdateWarn = await callTool('schedule_update', {
      device: 'mac-b',
      id: 'remote-pr-3',
      targetSessionId: 'mac-b::sess-shared',
    });
    expect(remoteUpdateWarn.ok).toBe(true);
    expect(remoteUpdateWarn.data.multiPrSessionWarning?.siblingSchedules[0]?.id).toBe('remote-pr-1');

    // Non-PR remote create does not trigger an extra remote list RPC.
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

    // Best-effort remote list failure must not fail the already-succeeded write.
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

// 依据：绑定任务因目标会话长时忙碌连续顺延时，schedule_get 需暴露运行期 deferral 状态供 Agent 与插件诊断；
// 既有 schedule_get 用例只覆盖静态字段与 webhookStatus；
// 最小失败输入：getRuntimeSnapshot() 返回含当前 id 的 deferredSchedules 时附带 deferral，未顺延时省略。tier: unit。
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

// 依据：schedule_create({ dedicatedSession }) 原子新建专属会话并绑定调度，消除插件/多 PR 场景依赖 Agent 读 todo 调 send_to_session 的脆弱链路；
// 既有覆盖缺口：此前无 dedicatedSession 参数、来源会话防越权校验、缺失回调返回 UNSUPPORTED_CAPABILITY、以及 create 失败自动回滚的验证；
// 最小失败输入：1) 插件传 sourceSessionId 原子建任务绑定并调用 commit；2) Agent 传其他 sourceSessionId 拒掉；3) scheduler.create 抛错时调用 rollback 且不调用 commit；4) 未注入 provisionDedicatedSession 返回 UNSUPPORTED_CAPABILITY；5) 与 targetSessionId / bindToCurrentSession / persistentSession / script 互斥。tier: unit。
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

  // 回归依据：schedule_create({ dedicatedSession, modelGroup }) 此前未把 modelGroup 及兜底路由上下文交给
  // provisionDedicatedSession，导致新建的独立任务既不走模型路由也不绑定 modelGroup。tier: unit。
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

  // 2026-12-02 回归：schedule_list_models 必须把 customRoutes 与 selectionGuidance 排在普通具体模型之前，并单独返回 mergedProviderRoutes。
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

  // 依据：Zod v4 标了 sideEffects:false，Vite/Rollup 打包可能裁掉顶层 config(en())，导致所有 strictObject 未知字段报错退化为 "Invalid input"；
  // 既有覆盖缺口：此前单测运行在未打包 Node 环境，localeError 恒存在，未验证 localeError 缺失时工具注册表是否自愈；
  // 最小失败输入：清空 z.config().localeError 后调用 schedule_list 传入未知字段 unknownField → 返回的 validation_errors[0].message 仍包含 Unrecognized key 与 unknownField。tier: unit。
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
    const grant = vi.fn(async () => undefined);
    const captureCindyGroupDeliveryOwner = vi.fn(() => grant);
    const groupUuid = '20000000-0000-4000-8000-000000000100';
    const h = await makeHarness({
      context: { sessionId: 'companion-dm-1' },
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
          groupDelivery: {
            groupId: groupUuid,
            sender: 'bot',
            botId: 'bot-helper-1',
            groupName: 'Release Group',
          },
        },
      });
      expect(captureCindyGroupDeliveryOwner).toHaveBeenCalledWith({ sessionId: 'companion-dm-1' });
      expect(grant).toHaveBeenCalledTimes(1);

      const scheduleId = ((created.envelope as { ok: true; data: { id: string } }).data).id;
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
    const context = () => ({ sessionId: 'companion-dm' });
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

});
