import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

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
