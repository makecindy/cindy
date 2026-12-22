import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import { createOrcaMcpServer, type OrcaMcpDeps, type OrcaMcpSessionCtx } from './server.js';

const BASE = {
  ok: true as const,
  worker_id: 'w-1',
  session_id: 's-1',
  status: 'done',
  session_status: 'idle',
  idle_ms: 0,
  restored_from_storage: false,
  result: 'partial output',
  turnError: null,
};

function payloadOf(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  const first = content[0];
  if (!first?.text) throw new Error('missing text payload');
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function harness(readWorker: OrcaMcpDeps['readWorker'], options?: {
  endTeam: OrcaMcpDeps['endTeam']; vendorOptions: Record<string, unknown>;
}) {
  const server = createOrcaMcpServer({ readWorker, endTeam: options?.endTeam } as unknown as OrcaMcpDeps, {
    agentKind: 'claude-code',
    workingDir: '/tmp',
    sessionId: 'lead-1',
    vendorOptions: options?.vendorOptions,
  } as OrcaMcpSessionCtx);
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'orca-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

it('returns the original pending archive IDs and retries after the Lead role is cleared', async () => {
  const vendorOptions: Record<string, unknown> = { orcaRole: 'lead' };
  const calls: Array<Parameters<OrcaMcpDeps['endTeam']>[0]> = [];
  const { client, cleanup } = await harness(async () => BASE, {
    vendorOptions,
    endTeam: async params => {
      calls.push(params);
      return params.retryOnly ? { ok: true } : {
        ok: true, pendingWorkerArchives: [{ workerId: 'original-worker', status: 'archive_pending' }],
      };
    },
  });
  try {
    expect(payloadOf(await client.callTool({ name: 'end_team', arguments: {} }))).toMatchObject({
      pending_worker_archives: [{ worker_id: 'original-worker', status: 'archive_pending' }],
    });
    delete vendorOptions.orcaRole;
    expect(payloadOf(await client.callTool({ name: 'end_team', arguments: {} }))).toMatchObject({
      instruction: 'Workflow ended. All workers have been archived.',
    });
    expect(calls).toEqual([{ leadSessionId: 'lead-1' }, { leadSessionId: 'lead-1', retryOnly: true }]);
  } finally {
    await cleanup();
  }
});

it('rejects unknown single-worker arguments before authorization and creation', async () => {
  const authorizeCall = vi.fn<NonNullable<OrcaMcpDeps['authorizeCall']>>(async () => ({ ok: true }));
  const createWorker = vi.fn<OrcaMcpDeps['createWorker']>(async ({ label, initialTask }) => ({
    ok: true,
    workerId: label,
    workerSessionId: `session-${label}`,
    dispatched: initialTask !== undefined,
  }));
  const server = createOrcaMcpServer({ authorizeCall, createWorker } as unknown as OrcaMcpDeps, {
    agentKind: 'claude-code', workingDir: '/tmp', sessionId: 'lead-1',
  });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'orca-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  const spec = { role: 'tester', label: 'one' };
  try {
    const wrong = await client.callTool({ name: 'create_worker', arguments: { ...spec, prompt: 'verify' } });
    expect(authorizeCall).not.toHaveBeenCalled();
    expect(createWorker).not.toHaveBeenCalled();
    expect(wrong).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/prompt.*initial_task/s) }] });
    expect(await client.callTool({ name: 'create_worker', arguments: { ...spec, extra: true } }))
      .toMatchObject({ isError: true });
    expect(authorizeCall).not.toHaveBeenCalled();
    expect(createWorker).not.toHaveBeenCalled();

    expect(payloadOf(await client.callTool({ name: 'create_worker', arguments: { ...spec, initial_task: 'verify' } })))
      .toMatchObject({ ok: true, initial_task_state: 'delivered' });
    expect(payloadOf(await client.callTool({ name: 'create_worker', arguments: { ...spec, label: 'idle' } })))
      .toMatchObject({ ok: true, initial_task_state: 'none' });
    expect(await client.callTool({
      name: 'create_workers',
      arguments: { workers: [{ ...spec, label: 'batch-1', prompt: 'invalid' }, { ...spec, label: 'batch-2' }] },
    })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/Unrecognized key.*prompt/) }] });
    const batch = await client.callTool({
      name: 'create_workers',
      arguments: { workers: [{ ...spec, label: 'batch-1' }, { ...spec, label: 'batch-2', initial_task: 'review' }] },
    });
    expect(batch.isError, JSON.stringify(batch.content)).not.toBe(true);
    expect(payloadOf(batch)).toMatchObject({ ok: true, success_count: 2 });
    expect(authorizeCall.mock.calls.map(([request]) => request.tool))
      .toEqual(['create_worker', 'create_worker', 'create_workers']);
    expect(createWorker.mock.calls.map(([request]) => request.initialTask))
      .toEqual(['verify', undefined, undefined, 'review']);
  } finally {
    await client.close();
    await server.close();
  }
});

describe('cindy_orca.read_worker', () => {
  it('把本轮 terminal error 一并交给 Lead', async () => {
    const turnError = {
      message: 'Rate limit reached',
      reason: 'rate_limit',
      createdAt: '2026-10-11T00:00:00.000Z',
    };
    const h = await harness(async () => ({ ...BASE, turnError }));
    const payload = payloadOf(
      await h.client.callTool({ name: 'read_worker', arguments: { worker_id: 'w-1' } }),
    );
    expect(payload.ok).toBe(true);
    expect(payload.turnError).toEqual(turnError);
    await h.cleanup();
  });

  it('本轮没有失败时 turnError 为 null,而不是悄悄缺字段', async () => {
    const h = await harness(async () => ({ ...BASE, turnError: null }));
    const payload = payloadOf(
      await h.client.callTool({ name: 'read_worker', arguments: { worker_id: 'w-1' } }),
    );
    expect(payload.ok).toBe(true);
    expect(payload.turnError).toBeNull();
    await h.cleanup();
  });
});

describe('cindy_orca.read_report', () => {
  it('reads the report page of the calling Lead and reports a missing id', async () => {
    const calls: unknown[] = [];
    const server = createOrcaMcpServer({
      readWorker: async () => ({ ...BASE }),
      readReport: async (params: { leadSessionId: string; reportId: string; offset: number }) => {
        calls.push(params);
        return params.reportId === 'report-1'
          ? { ok: true as const, page: { report_id: 'report-1', text: 'full text', next_offset: null } }
          : { ok: false as const, errorCode: 'REPORT_NOT_FOUND' as const, message: '本任务里没有这个编号的回报。' };
      },
    } as unknown as OrcaMcpDeps, { agentKind: 'claude-code', workingDir: '/tmp', sessionId: 'lead-1' } as OrcaMcpSessionCtx);
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'orca-test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);

    expect(payloadOf(await client.callTool({ name: 'read_report', arguments: { report_id: 'report-1', offset: 0 } })))
      .toMatchObject({ ok: true, report_id: 'report-1', text: 'full text', next_offset: null });
    expect(payloadOf(await client.callTool({ name: 'read_report', arguments: { report_id: 'nope' } })))
      .toMatchObject({ ok: false, errorCode: 'REPORT_NOT_FOUND' });
    expect(calls).toEqual([
      { leadSessionId: 'lead-1', reportId: 'report-1', offset: 0 },
      { leadSessionId: 'lead-1', reportId: 'nope', offset: 0 },
    ]);
    await client.close();
    await server.close();
  });
});

describe('cindy_orca saved team server instance isolation', () => {
  it('isolates JSON-RPC requestId keys across distinct McpServer instances sharing the same deps', async () => {
    const batchStore = new Map();
    let activeTeamId: string | undefined;
    const deps = {
      getWorkerBatchStore: () => batchStore,
      savedTeams: async () => ({
        ok: true as const,
        teams: [{
          id: 'team-tpl-1',
          name: 'Review',
          revision: 1,
          members: [{ role: 'reviewer', agent: 'codex', model: 'gpt-5', providerId: 'openai' }],
        }],
        activeTeamId,
        labels: [],
        assertCurrent: () => {},
        assertReplayCurrent: () => {},
        checkRevision: async () => true,
        isTeamCurrent: async () => true,
      }),
      approveSavedTeamBatch: async ({ workers }: { workers: readonly { label: string }[] }) => ({
        ok: true as const,
        permissionByLabel: new Map(workers.map((worker) => [worker.label, 'auto' as const])),
        confirmedUpgrade: false,
        persistWorkerPermissionMode: false,
      }),
      startTeam: async () => {
        activeTeamId = 'team-live-1';
        return { ok: true as const, teamId: 'team-live-1', workerPermissionMode: 'auto' as const, reused: false };
      },
      createWorker: async ({ label, role }: { label: string; role: string }) => ({
        ok: true as const,
        workerId: `w-${Math.random().toString(36).slice(2, 6)}`,
        workerSessionId: `s-${Math.random().toString(36).slice(2, 6)}`,
        label,
        role,
      }),
    } as unknown as OrcaMcpDeps;

    const callOnFreshServer = async (tool: 'start_team' | 'create_workers') => {
      const server = createOrcaMcpServer(deps, {
        agentKind: 'claude-code',
        workingDir: '/tmp',
        sessionId: 'lead-shared',
        sessionInstanceId: 'inst-shared',
      });
      const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'orca-test-client', version: '0.0.0' });
      await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
      try {
        return payloadOf(await client.callTool({ name: tool, arguments: { saved_team_id: 'team-tpl-1' } }));
      } finally {
        await client.close();
        await server.close();
      }
    };

    const started = await callOnFreshServer('start_team');
    expect(started).toMatchObject({ ok: true, success_count: 1 });
    const added = await callOnFreshServer('create_workers');
    expect(added).toMatchObject({ ok: true, success_count: 1 });
  });
});

describe('cindy_orca progressiveDisclosure and workerOnly modes', () => {
  async function connectServer(
    deps: OrcaMcpDeps,
    ctx: OrcaMcpSessionCtx = {
      agentKind: 'claude-code',
      workingDir: '/tmp',
      sessionId: 'lead-prog',
      sessionInstanceId: 'inst-prog',
    },
    options?: { progressiveDisclosure?: boolean; workerOnly?: boolean },
  ) {
    const server = createOrcaMcpServer(deps, ctx, options);
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'orca-progressive-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    return {
      client,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  function makeFullDeps() {
    const batchStore = new Map();
    const authorizedCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
    const steerCalls: Array<Record<string, unknown>> = [];
    let inputAttemptCount = 0;
    let activeTeamId: string | undefined;
    const deps = {
      getWorkerBatchStore: () => batchStore,
      authorizeCall: async (call: { server: string; tool: string; args: Record<string, unknown> }) => {
        authorizedCalls.push({ server: call.server, tool: call.tool, args: call.args });
        return { ok: true as const };
      },
      withInputAttempt: async <T>(run: () => Promise<T>) => {
        inputAttemptCount += 1;
        return run();
      },
      savedTeams: async () => ({
        ok: true as const,
        teams: [{
          id: 'team-tpl-prog',
          name: 'Review',
          revision: 1,
          members: [{ role: 'reviewer', agent: 'codex', model: 'gpt-5', providerId: 'openai' }],
        }],
        activeTeamId,
        labels: [],
        assertCurrent: () => {},
        assertReplayCurrent: () => {},
        checkRevision: async () => true,
        isTeamCurrent: async () => true,
      }),
      approveSavedTeamBatch: async ({ workers }: { workers: readonly { label: string }[] }) => ({
        ok: true as const,
        permissionByLabel: new Map(workers.map((worker) => [worker.label, 'auto' as const])),
        confirmedUpgrade: false,
        persistWorkerPermissionMode: false,
      }),
      startTeam: async () => {
        activeTeamId = 'team-live-prog';
        return { ok: true as const, teamId: 'team-live-prog', workerPermissionMode: 'auto' as const, reused: false };
      },
      createWorker: async ({ label, role }: { label: string; role: string }) => ({
        ok: true as const,
        workerId: `w-${label}`,
        workerSessionId: `s-${label}`,
        label,
        role,
      }),
      readWorker: async () => ({ ...BASE, turnError: null }),
      readReport: async ({ reportId, offset }: { leadSessionId: string; reportId: string; offset: number }) => ({
        ok: true as const,
        page: { report_id: reportId, text: 'report body', next_offset: offset + 11 },
      }),
      steerWorkerQueuedMessage: async (params: Record<string, unknown>) => {
        steerCalls.push(params);
        return {
          ok: true as const,
          workerId: 'w-1',
          queuedMessageId: String(params.queuedMessageId),
          delivery: 'steered' as const,
        };
      },
    } as unknown as OrcaMcpDeps;
    return { deps, authorizedCalls, steerCalls, getInputAttemptCount: () => inputAttemptCount };
  }

  it('compares tools/list bytes across flat, progressiveDisclosure, and workerOnly and discloses exact flat definitions', async () => {
    const { deps } = makeFullDeps();
    const flat = await connectServer(deps);
    const progressive = await connectServer({ ...deps, progressiveDisclosure: true });
    const workerOnly = await connectServer({ ...deps, workerOnly: true });
    try {
      const flatList = await flat.client.listTools();
      const progressiveList = await progressive.client.listTools();
      const workerOnlyList = await workerOnly.client.listTools();

      expect(flatList.tools).toHaveLength(28);
      expect(progressiveList.tools.map((tool) => tool.name).sort()).toEqual(['call_tool', 'list_tools']);
      expect(workerOnlyList.tools.map((tool) => tool.name)).toEqual(['steer_queued_message']);

      const listToolsDef = progressiveList.tools.find((tool) => tool.name === 'list_tools');
      expect(listToolsDef?.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });

      const flatBytes = Buffer.byteLength(JSON.stringify(flatList), 'utf8');
      const progressiveBytes = Buffer.byteLength(JSON.stringify(progressiveList), 'utf8');
      const workerOnlyBytes = Buffer.byteLength(JSON.stringify(workerOnlyList), 'utf8');
      expect(progressiveBytes).toBeLessThan(flatBytes / 4);
      expect(workerOnlyBytes).toBeLessThan(flatBytes / 4);

      const overview = payloadOf(await progressive.client.callTool({ name: 'list_tools', arguments: {} }));
      expect(overview).toMatchObject({
        ok: true,
        categories: [
          { name: 'team', tool_count: 5 },
          { name: 'workers', tool_count: 9 },
          { name: 'messaging', tool_count: 10 },
          { name: 'diagnostics', tool_count: 4 },
        ],
      });

      const teamCategory = payloadOf(await progressive.client.callTool({
        name: 'list_tools',
        arguments: { category: 'team' },
      }));
      expect((teamCategory.tools as Array<{ name: string }>).map((tool) => tool.name).sort()).toEqual([
        'delete_saved_team',
        'end_team',
        'list_saved_teams',
        'save_team',
        'start_team',
      ]);

      const queryMatches = payloadOf(await progressive.client.callTool({
        name: 'list_tools',
        arguments: { query: 'read_report' },
      }));
      expect(queryMatches.tools).toEqual([
        expect.objectContaining({ name: 'read_report', category: 'diagnostics' }),
      ]);

      const categoryQueryMatches = payloadOf(await progressive.client.callTool({
        name: 'list_tools',
        arguments: { category: 'team', query: 'read_report' },
      }));
      expect(categoryQueryMatches.tools).toEqual([]);

      for (const flatTool of flatList.tools) {
        const disclosed = payloadOf(await progressive.client.callTool({
          name: 'list_tools',
          arguments: { name: flatTool.name },
        }));
        expect(disclosed).toEqual({
          ok: true,
          tool: {
            name: flatTool.name,
            category: expect.any(String),
            description: flatTool.description,
            inputSchema: flatTool.inputSchema,
          },
        });
      }

      const missing = await progressive.client.callTool({
        name: 'list_tools',
        arguments: { name: 'nonexistent_orca_tool' },
      });
      expect(missing.isError).toBe(true);
      expect(payloadOf(missing)).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    } finally {
      await flat.close();
      await progressive.close();
      await workerOnly.close();
    }
  });

  it('dispatches call_tool for ordinary and savedTeamCall tools and rejects invalid, whitespace, unknown, and recursive calls', async () => {
    const { deps, authorizedCalls, getInputAttemptCount } = makeFullDeps();
    const progressive = await connectServer(deps, undefined, { progressiveDisclosure: true });
    try {
      const readRes = payloadOf(await progressive.client.callTool({
        name: 'call_tool',
        arguments: { name: 'read_worker', args: { worker_id: 'w-1' } },
      }));
      expect(readRes).toMatchObject({ ok: true, worker_id: 'w-1', result: 'partial output', turnError: null });
      expect(authorizedCalls).toContainEqual({
        server: 'cindy_orca',
        tool: 'read_worker',
        args: { worker_id: 'w-1' },
      });
      expect(getInputAttemptCount()).toBe(1);

      const reportRes = payloadOf(await progressive.client.callTool({
        name: 'call_tool',
        arguments: { name: 'read_report', args: { report_id: 'rep-1', offset: 0 } },
      }));
      expect(reportRes).toMatchObject({ ok: true, report_id: 'rep-1', text: 'report body' });

      const savedStart = payloadOf(await progressive.client.callTool({
        name: 'call_tool',
        arguments: { name: 'start_team', args: { saved_team_id: 'team-tpl-prog' } },
      }));
      expect(savedStart).toMatchObject({ ok: true, success_count: 1 });

      const invalidArgs = await progressive.client.callTool({
        name: 'call_tool',
        arguments: { name: 'create_worker', args: { role: 'tester', label: 'a', prompt: 'wrong' } },
      });
      expect(invalidArgs.isError).toBe(true);
      const invalidPayload = payloadOf(invalidArgs);
      expect(invalidPayload).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(String(invalidPayload.message)).toContain('initial_task');
      expect(invalidPayload.inputSchema).toMatchObject({
        type: 'object',
        properties: expect.objectContaining({ initial_task: expect.any(Object) }),
      });

      for (const badName of ['unknown_tool', ' read_worker', 'read_worker ', 'call_tool', 'list_tools']) {
        const res = await progressive.client.callTool({
          name: 'call_tool',
          arguments: { name: badName, args: {} },
        });
        expect(res.isError, badName).toBe(true);
        expect(payloadOf(res), badName).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
      }
    } finally {
      await progressive.close();
    }
  });

  it('exposes only steer_queued_message in workerOnly mode (even if progressiveDisclosure is also true) and dispatches it', async () => {
    const { deps, authorizedCalls, steerCalls, getInputAttemptCount } = makeFullDeps();
    const workerOnly = await connectServer(deps, undefined, { workerOnly: true, progressiveDisclosure: true });
    try {
      const list = await workerOnly.client.listTools();
      expect(list.tools.map((tool) => tool.name)).toEqual(['steer_queued_message']);

      const steered = payloadOf(await workerOnly.client.callTool({
        name: 'steer_queued_message',
        arguments: { queued_message_id: 'q-42' },
      }));
      expect(steered).toMatchObject({
        ok: true,
        worker_id: 'w-1',
        queued_message_id: 'q-42',
        delivery: 'steered',
      });
      expect(steerCalls).toEqual([{ callerLeadSessionId: 'lead-prog', workerRef: undefined, queuedMessageId: 'q-42' }]);
      expect(authorizedCalls).toContainEqual({
        server: 'cindy_orca',
        tool: 'steer_queued_message',
        args: { queued_message_id: 'q-42' },
      });
      expect(getInputAttemptCount()).toBe(1);
    } finally {
      await workerOnly.close();
    }
  });
});
