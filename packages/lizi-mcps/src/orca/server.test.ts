import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import { createOrcaMcpServer, type OrcaMcpDeps, type OrcaMcpSessionCtx } from './server.js';
import { createLiziMcpProviders } from '../providers.js';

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
    options?: {
      progressiveDisclosure?: boolean;
      workerOnly?: boolean;
      directTools?: readonly string[];
      batchDiscoveryMaxBytes?: number;
    },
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

  it('normalizes Orca args before dispatch and preserves tool validation and saved team routing', async () => {
    const { deps } = makeFullDeps();
    deps.listWorkers = async () => ({ ok: true, workers: [] });
    deps.endTeam = async () => ({ ok: true });
    const progressive = await connectServer(deps, undefined, { progressiveDisclosure: true });
    const call = (name: string, args: unknown) => progressive.client.callTool({
      name: 'call_tool', arguments: { name, args },
    });
    try {
      for (const name of ['list_workers', 'end_team', 'update_worker', 'create_worker', 'unknown_tool']) {
        for (const [args, decoded] of [[undefined, {}], [null, {}], [{}, {}], ['{}', {}], ['{"a":1}', { a: 1 }]] as const) {
          const expected = await call(name, decoded);
          const actual = await call(name, args);
          expect(actual.isError).toBe(expected.isError);
          expect(payloadOf(actual)).toEqual(payloadOf(expected));
        }
        for (const args of ['null', '[]', '123', '', '{bad', '"{}"', [], 123]) {
          expect((await call(name, args)).isError).toBe(true);
        }
      }
      expect(payloadOf(await call('start_team', '{"saved_team_id":"team-tpl-prog"}'))).toMatchObject({ ok: true, success_count: 1 });
      expect(payloadOf(await call('create_worker', '{"role":"x"}'))).toMatchObject({ errorCode: 'INVALID_ARGS' });
      expect((await progressive.client.callTool({
        name: 'call_tool', arguments: { name: 'list_workers', args: null, extra: true },
      })).isError).toBe(true);
    } finally {
      await progressive.close();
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

  it('enables progressiveDisclosure through createLiziMcpProviders only for codex while keeping pi, claude-code, acp, and explicit overrides intact', async () => {
    const { deps } = makeFullDeps();
    const [provider] = createLiziMcpProviders({ enabled: ['cindy_orca'], orca: deps });
    expect(provider?.name).toBe('cindy_orca');

    const listFor = async (agentKind: string, vendorOptions?: Record<string, unknown>) => {
      const cfg = provider!.toClaudeSdkConfig({
        agentKind,
        workingDir: '/repo',
        sessionId: 'sess-' + agentKind,
        ...(vendorOptions ? { vendorOptions } : {}),
      }) as { type: string; instance: ReturnType<typeof createOrcaMcpServer> };
      const client = new Client({ name: 'provider-test-' + agentKind, version: '1.0.0' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(ct), cfg.instance.connect(st)]);
      try {
        return (await client.listTools()).tools.map((tool) => tool.name);
      } finally {
        await client.close();
        await cfg.instance.close();
      }
    };

    expect(await listFor('codex')).toEqual(['list_tools', 'call_tool', 'update_worker', 'save_team', 'delete_saved_team']);
    expect(await listFor('codex', { orcaRole: 'worker' })).toEqual(['list_tools', 'call_tool', 'update_worker', 'save_team', 'delete_saved_team']);
    expect(await listFor('pi')).toHaveLength(28);
    expect(await listFor('claude-code')).toHaveLength(28);
    expect(await listFor('acp')).toHaveLength(28);

    const [noSavedTeamsProvider] = createLiziMcpProviders({
      enabled: ['cindy_orca'],
      orca: { ...deps, isSavedTeamsSupported: () => false },
    });
    const noSavedCfg = noSavedTeamsProvider!.toClaudeSdkConfig({
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'sess-codex-no-saved',
    }) as { type: string; instance: ReturnType<typeof createOrcaMcpServer> };
    const noSavedClient = new Client({ name: 'provider-test-no-saved', version: '1.0.0' });
    const [nsCt, nsSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([noSavedClient.connect(nsCt), noSavedCfg.instance.connect(nsSt)]);
    try {
      expect((await noSavedClient.listTools()).tools.map((tool) => tool.name)).toEqual([
        'list_tools',
        'call_tool',
        'update_worker',
      ]);
    } finally {
      await noSavedClient.close();
      await noSavedCfg.instance.close();
    }

    const [overrideProvider] = createLiziMcpProviders({
      enabled: ['cindy_orca'],
      orca: { ...deps, progressiveDisclosure: false },
    });
    const overrideCfg = overrideProvider!.toClaudeSdkConfig({
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'sess-override',
    }) as { type: string; instance: ReturnType<typeof createOrcaMcpServer> };
    const client = new Client({ name: 'provider-test-override', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), overrideCfg.instance.connect(st)]);
    try {
      expect((await client.listTools()).tools).toHaveLength(28);
    } finally {
      await client.close();
      await overrideCfg.instance.close();
    }
  });

  it('partitions directTools out of list_tools and call_tool without leaking counts or invoking handlers, while preserving direct calls and pure modes', async () => {
    const { deps, authorizedCalls } = makeFullDeps();
    const updateWorkerSpy = vi.fn(async () => ({
      ok: true as const,
      workerId: 'w-1',
      role: 'reviewer',
      label: 'renamed',
    }));
    const savedTeamsSpy = vi.fn(deps.savedTeams!);
    const hybridDeps: OrcaMcpDeps = {
      ...deps,
      updateWorker: updateWorkerSpy,
      savedTeams: savedTeamsSpy,
    };
    const directNames = ['update_worker', 'save_team', 'delete_saved_team'] as const;
    const hybrid = await connectServer(hybridDeps, undefined, {
      progressiveDisclosure: true,
      directTools: directNames,
    });
    try {
      const listed = (await hybrid.client.listTools()).tools.map((tool) => tool.name);
      expect(listed).toEqual(['list_tools', 'call_tool', 'update_worker', 'save_team', 'delete_saved_team']);
      expect(new Set(listed).size).toBe(5);

      const categories = payloadOf(await hybrid.client.callTool({ name: 'list_tools', arguments: {} })) as {
        ok: boolean;
        categories: Array<{ name: string; tool_count: number }>;
      };
      expect(categories.ok).toBe(true);
      expect(categories.categories).toEqual([
        { name: 'team', tool_count: 3 },
        { name: 'workers', tool_count: 8 },
        { name: 'messaging', tool_count: 10 },
        { name: 'diagnostics', tool_count: 4 },
      ]);

      for (const directName of directNames) {
        const byName = payloadOf(await hybrid.client.callTool({ name: 'list_tools', arguments: { name: directName } }));
        expect(byName).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });

        const byQuery = payloadOf(await hybrid.client.callTool({ name: 'list_tools', arguments: { query: directName } })) as {
          ok: boolean;
          tools: Array<{ name: string }>;
        };
        expect(byQuery.ok).toBe(true);
        expect(byQuery.tools.map((tool) => tool.name)).not.toContain(directName);
      }
      for (const category of ['team', 'workers', 'messaging', 'diagnostics'] as const) {
        const byCategory = payloadOf(await hybrid.client.callTool({ name: 'list_tools', arguments: { category } })) as {
          ok: boolean;
          tools: Array<{ name: string }>;
        };
        expect(byCategory.ok).toBe(true);
        for (const directName of directNames) {
          expect(byCategory.tools.map((tool) => tool.name)).not.toContain(directName);
        }
      }

      for (const [name, args] of [
        ['update_worker', { worker_id: 'w-1', label: 'renamed' }],
        ['save_team', { name: 'team-a', members: [{ role: 'reviewer' }] }],
        ['delete_saved_team', { saved_team_id: 'st-1', expected_revision: 1 }],
      ] as const) {
        const raw = await hybrid.client.callTool({ name: 'call_tool', arguments: { name, args } });
        expect(raw.isError).toBe(true);
        expect(payloadOf(raw)).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
      }
      expect(updateWorkerSpy).not.toHaveBeenCalled();
      expect(savedTeamsSpy).not.toHaveBeenCalled();
      expect(authorizedCalls).toEqual([]);

      const directUpdate = payloadOf(await hybrid.client.callTool({
        name: 'update_worker',
        arguments: { worker_id: 'w-1', label: 'renamed' },
      }));
      expect(directUpdate).toMatchObject({ ok: true });
      expect(updateWorkerSpy).toHaveBeenCalledTimes(1);
      expect(authorizedCalls).toContainEqual({
        server: 'cindy_orca',
        tool: 'update_worker',
        args: { worker_id: 'w-1', label: 'renamed' },
      });

      const directSave = payloadOf(await hybrid.client.callTool({
        name: 'save_team',
        arguments: { name: 'team-a', members: [{ role: 'reviewer', agent: 'codex', model: 'gpt-5', provider_id: 'openai' }] },
      }));
      expect(directSave).toMatchObject({ ok: true });
      expect(savedTeamsSpy).toHaveBeenCalledTimes(1);
      expect(authorizedCalls).toContainEqual({
        server: 'cindy_orca',
        tool: 'save_team',
        args: { name: 'team-a', members: [{ role: 'reviewer', agent: 'codex', model: 'gpt-5', provider_id: 'openai' }] },
      });

      const directDelete = payloadOf(await hybrid.client.callTool({
        name: 'delete_saved_team',
        arguments: { saved_team_id: 'st-1', expected_revision: 1 },
      }));
      expect(directDelete).toMatchObject({ ok: true });
      expect(savedTeamsSpy).toHaveBeenCalledTimes(2);
      expect(authorizedCalls).toContainEqual({
        server: 'cindy_orca',
        tool: 'delete_saved_team',
        args: { saved_team_id: 'st-1', expected_revision: 1 },
      });
    } finally {
      await hybrid.close();
    }

    const pureWorkerOnly = await connectServer(hybridDeps, undefined, {
      workerOnly: true,
      progressiveDisclosure: true,
      directTools: directNames,
    });
    try {
      expect((await pureWorkerOnly.client.listTools()).tools.map((tool) => tool.name)).toEqual(['steer_queued_message']);
    } finally {
      await pureWorkerOnly.close();
    }
  });

  it('discloses cold-start common_tools with full schemas, compact category/query listings, and deduplicated names batch lookup without leaking directTools', async () => {
    const { deps } = makeFullDeps();
    const flat = await connectServer(deps);
    const directNames = ['update_worker', 'save_team', 'delete_saved_team'] as const;
    const hybrid = await connectServer(deps, undefined, {
      progressiveDisclosure: true,
      directTools: directNames,
    });
    const hybridNoSaved = await connectServer(
      { ...deps, isSavedTeamsSupported: () => false },
      undefined,
      {
        progressiveDisclosure: true,
        directTools: directNames,
      },
    );
    try {
      const flatByName = new Map((await flat.client.listTools()).tools.map((tool) => [tool.name, tool]));
      const overviewRaw = await hybrid.client.callTool({ name: 'list_tools', arguments: {} });
      const overviewText = (overviewRaw.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(Buffer.byteLength(overviewText, 'utf8')).toBeLessThan(11_500);
      const overview = JSON.parse(overviewText) as {
        ok: boolean;
        tool_names_by_category: Record<string, string[]>;
        common_tools: Array<{ name: string; description: string; inputSchema: unknown }>;
      };
      expect(overview.ok).toBe(true);
      const allIndexedNames = Object.values(overview.tool_names_by_category).flat();
      expect(allIndexedNames).toHaveLength(25);
      for (const directName of directNames) {
        expect(allIndexedNames).not.toContain(directName);
        expect(overview.common_tools.map((tool) => tool.name)).not.toContain(directName);
      }
      expect(overview.common_tools.map((tool) => tool.name)).toEqual([
        'start_team',
        'get_workspace_info',
        'list_workers',
        'create_workers',
        'send_to_worker',
      ]);
      for (const tool of overview.common_tools) {
        expect(tool.inputSchema).toEqual(flatByName.get(tool.name)?.inputSchema);
      }
      const savedCreateWorkers = overview.common_tools.find((tool) => tool.name === 'create_workers');
      expect(savedCreateWorkers?.description).toContain('workers 和 saved_team_id 必须且只能传一个');
      expect(savedCreateWorkers?.description).toContain('user_report');
      const savedStartTeam = overview.common_tools.find((tool) => tool.name === 'start_team');
      expect(savedStartTeam?.description).toContain('saved_team_id');

      const overviewNoSaved = payloadOf(await hybridNoSaved.client.callTool({ name: 'list_tools', arguments: {} })) as {
        tool_names_by_category: Record<string, string[]>;
        common_tools: Array<{ name: string; description: string; inputSchema: unknown }>;
      };
      expect(overviewNoSaved.tool_names_by_category.team).not.toContain('list_saved_teams');
      expect(overviewNoSaved.tool_names_by_category.team).not.toContain('save_team');
      expect(overviewNoSaved.tool_names_by_category.team).not.toContain('delete_saved_team');
      const noSavedCreateWorkers = overviewNoSaved.common_tools.find((tool) => tool.name === 'create_workers');
      expect(noSavedCreateWorkers?.description).toContain('user_report');
      expect(noSavedCreateWorkers?.description).not.toContain('saved_team_id');
      const noSavedStartTeam = overviewNoSaved.common_tools.find((tool) => tool.name === 'start_team');
      expect(noSavedStartTeam?.description).not.toContain('saved_team_id');

      const batchRaw = await hybrid.client.callTool({
        name: 'list_tools',
        arguments: { names: ['list_workers', 'send_to_worker', 'list_workers', 'save_team', 'missing_tool'] },
      });
      expect(batchRaw.isError).not.toBe(true);
      const batch = payloadOf(batchRaw) as {
        ok: boolean;
        tools: Array<{ name: string; inputSchema: unknown }>;
        not_found: string[];
      };
      expect(batch.ok).toBe(true);
      expect(batch.tools.map((tool) => tool.name)).toEqual(['list_workers', 'send_to_worker']);
      expect(batch.tools[0]?.inputSchema).toEqual(flatByName.get('list_workers')?.inputSchema);
      expect(batch.tools[1]?.inputSchema).toEqual(flatByName.get('send_to_worker')?.inputSchema);
      expect(batch.not_found).toEqual(['save_team', 'missing_tool']);

      const allBlocked = await hybrid.client.callTool({
        name: 'list_tools',
        arguments: { names: ['update_worker', 'save_team', 'delete_saved_team'] },
      });
      expect(allBlocked.isError).toBe(true);
      expect(payloadOf(allBlocked)).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });

      const collabBatch = payloadOf(await hybrid.client.callTool({
        name: 'list_tools',
        arguments: { names: ['list_workers', 'create_workers', 'send_to_worker'] },
      })) as {
        ok: boolean;
        tools: Array<{ name: string; inputSchema: unknown }>;
        truncated?: boolean;
        remaining_names?: string[];
      };
      expect(collabBatch.ok).toBe(true);
      expect(collabBatch.truncated).toBeUndefined();
      expect(collabBatch.remaining_names).toBeUndefined();
      expect(collabBatch.tools.map((tool) => tool.name)).toEqual(['list_workers', 'create_workers', 'send_to_worker']);
      for (const tool of collabBatch.tools) {
        expect(tool.inputSchema).toEqual(flatByName.get(tool.name)?.inputSchema);
      }

      const largeRequested = [
        'create_worker',
        'create_workers',
        'set_worker_runtime',
        'list_available_models',
        'send_to_worker',
        'start_team',
        'merge_queued_messages',
        'move_queued_message',
      ];
      const collected = new Map<string, unknown>();
      let pendingNames: string[] = [...largeRequested];
      let pages = 0;
      while (pendingNames.length > 0) {
        pages += 1;
        expect(pages).toBeLessThanOrEqual(4);
        const pageRaw = await hybrid.client.callTool({ name: 'list_tools', arguments: { names: pendingNames } });
        expect(pageRaw.isError).not.toBe(true);
        const pageText = (pageRaw.content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(Buffer.byteLength(pageText, 'utf8')).toBeLessThanOrEqual(9_500);
        const page = JSON.parse(pageText) as {
          ok: boolean;
          tools: Array<{ name: string; inputSchema: unknown }>;
          truncated?: boolean;
          remaining_names?: string[];
          not_found?: string[];
        };
        expect(page.ok).toBe(true);
        expect(page.tools.length).toBeGreaterThanOrEqual(1);
        if (pages === 1) {
          expect(page.truncated).toBe(true);
        }
        for (const tool of page.tools) {
          expect(collected.has(tool.name)).toBe(false);
          expect(tool.inputSchema).toEqual(flatByName.get(tool.name)?.inputSchema);
          collected.set(tool.name, tool.inputSchema);
        }
        pendingNames = page.remaining_names ?? [];
      }
      expect(Array.from(collected.keys())).toEqual(largeRequested);

      const mixedLargeRaw = await hybrid.client.callTool({
        name: 'list_tools',
        arguments: { names: ['create_worker', 'create_worker', 'create_workers', 'save_team', 'missing_tool'] },
      });
      expect(mixedLargeRaw.isError).not.toBe(true);
      const mixedLarge = payloadOf(mixedLargeRaw) as {
        ok: boolean;
        tools: Array<{ name: string; inputSchema: unknown }>;
        truncated?: boolean;
        remaining_names?: string[];
        not_found?: string[];
      };
      expect(mixedLarge.ok).toBe(true);
      expect(mixedLarge.truncated).toBe(true);
      expect(mixedLarge.tools.map((tool) => tool.name)).toEqual(['create_worker']);
      expect(mixedLarge.tools[0]?.inputSchema).toEqual(flatByName.get('create_worker')?.inputSchema);
      expect(mixedLarge.remaining_names).toEqual(['create_workers']);
      expect(mixedLarge.not_found).toEqual(['save_team', 'missing_tool']);

      const singleCreateWorker = payloadOf(await hybrid.client.callTool({
        name: 'list_tools',
        arguments: { names: ['create_worker'] },
      })) as { ok: boolean; tools: Array<{ name: string; description: string; inputSchema: unknown }>; next?: string };
      expect(singleCreateWorker.ok).toBe(true);
      expect(singleCreateWorker.next).toBeUndefined();
      expect(singleCreateWorker.tools[0]?.description).toContain('create_workers');
      expect(singleCreateWorker.tools[0]?.inputSchema).toEqual(flatByName.get('create_worker')?.inputSchema);

      const adversarialUnknown = '"\\中'.repeat(2500);
      const validWithHugeUnknownRaw = await hybrid.client.callTool({
        name: 'list_tools',
        arguments: { names: ['create_workers', adversarialUnknown] },
      });
      expect(validWithHugeUnknownRaw.isError).not.toBe(true);
      const validWithHugeUnknownText = (validWithHugeUnknownRaw.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(Buffer.byteLength(validWithHugeUnknownText, 'utf8')).toBeLessThanOrEqual(9_500);
      const validWithHugeUnknown = JSON.parse(validWithHugeUnknownText) as {
        ok: boolean;
        tools: Array<{ name: string; description: string; inputSchema: unknown }>;
        not_found: string[];
      };
      expect(validWithHugeUnknown.ok).toBe(true);
      expect(validWithHugeUnknown.tools.map((tool) => tool.name)).toEqual(['create_workers']);
      expect(validWithHugeUnknown.tools[0]?.description).toContain('user_report');
      expect(validWithHugeUnknown.tools[0]?.inputSchema).toEqual(flatByName.get('create_workers')?.inputSchema);
      expect(validWithHugeUnknown.not_found).toHaveLength(1);
      expect(validWithHugeUnknown.not_found[0]).toContain('…(');

      const allHugeUnknownRaw = await hybrid.client.callTool({
        name: 'list_tools',
        arguments: { names: [adversarialUnknown, 'x'.repeat(20_000)] },
      });
      expect(allHugeUnknownRaw.isError).toBe(true);
      const allHugeUnknownText = (allHugeUnknownRaw.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(Buffer.byteLength(allHugeUnknownText, 'utf8')).toBeLessThan(1_200);
      expect(JSON.parse(allHugeUnknownText)).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });

      const tightBudget = await connectServer(deps, undefined, {
        progressiveDisclosure: true,
        directTools: directNames,
        batchDiscoveryMaxBytes: 1_500,
      });
      try {
        const oversizedSingleRaw = await tightBudget.client.callTool({
          name: 'list_tools',
          arguments: { names: ['create_workers'] },
        });
        expect(oversizedSingleRaw.isError).toBe(true);
        const oversizedSingleText = (oversizedSingleRaw.content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(Buffer.byteLength(oversizedSingleText, 'utf8')).toBeLessThanOrEqual(1_500);
        expect(JSON.parse(oversizedSingleText)).toMatchObject({
          ok: false,
          errorCode: 'SCHEMA_TOO_LARGE',
          oversized_tools: ['create_workers'],
          max_bytes: 1_500,
        });

        const oversizedMixedRaw = await tightBudget.client.callTool({
          name: 'list_tools',
          arguments: { names: ['create_workers', 'list_workers'] },
        });
        expect(oversizedMixedRaw.isError).not.toBe(true);
        const oversizedMixedText = (oversizedMixedRaw.content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(Buffer.byteLength(oversizedMixedText, 'utf8')).toBeLessThanOrEqual(1_500);
        const oversizedMixed = JSON.parse(oversizedMixedText) as {
          ok: boolean;
          tools: Array<{ name: string; inputSchema: unknown }>;
          oversized_tools: string[];
          remaining_names?: string[];
        };
        expect(oversizedMixed.ok).toBe(true);
        expect(oversizedMixed.tools.map((tool) => tool.name)).toEqual(['list_workers']);
        expect(oversizedMixed.tools[0]?.inputSchema).toEqual(flatByName.get('list_workers')?.inputSchema);
        expect(oversizedMixed.oversized_tools).toEqual(['create_workers']);
        expect(oversizedMixed.remaining_names).toBeUndefined();

        const oversizedAllRaw = await tightBudget.client.callTool({
          name: 'list_tools',
          arguments: { names: ['create_worker', 'create_workers'] },
        });
        expect(oversizedAllRaw.isError).toBe(true);
        expect(payloadOf(oversizedAllRaw)).toMatchObject({
          ok: false,
          errorCode: 'SCHEMA_TOO_LARGE',
          oversized_tools: ['create_worker', 'create_workers'],
        });
      } finally {
        await tightBudget.close();
      }

      const workersRaw = await hybrid.client.callTool({ name: 'list_tools', arguments: { category: 'workers' } });
      const workersText = (workersRaw.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(Buffer.byteLength(workersText, 'utf8')).toBeLessThan(2_500);

      const deepQuery = payloadOf(await hybrid.client.callTool({
        name: 'list_tools',
        arguments: { query: 'WORKER_LIMIT_HARD_EXCEEDED' },
      })) as { ok: boolean; tools: Array<{ name: string }> };
      expect(deepQuery.ok).toBe(true);
      expect(deepQuery.tools.map((tool) => tool.name)).toContain('create_workers');
    } finally {
      await flat.close();
      await hybrid.close();
      await hybridNoSaved.close();
    }
  });
});
