/**
 * Unit: compare the rendered Lead rules with real cindy_orca MCP replies in memory.
 * #15983 rule 1: independent prompt/tool tests miss drift (change just one queued to
 * queued_v2). A queued input missing from the Host snapshot also omits
 * other_queued_messages; the model must not interpret that as no earlier input.
 */
import { createOrcaMcpServer, type OrcaMcpDeps } from '@cindy/mcps';
import { renderOrcaLeadSystemPrompt } from '@cindy/orca-workflow/prompt';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';

async function withOrca(ports: Partial<OrcaMcpDeps>, run: (client: Client) => Promise<void>) {
  const server = createOrcaMcpServer(ports as OrcaMcpDeps, {
    agentKind: 'codex', workingDir: '/repo', sessionId: 'lead-1',
    vendorOptions: { orcaRole: 'lead' },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'orca-receipt-test', version: '1' });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await run(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

async function receipt(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, `${name} rejected the fixture: ${JSON.stringify(result.content)}`).not.toBe(true);
  const first = (result.content as Array<{ type: string; text?: string }>)[0];
  if (first?.type !== 'text' || !first.text) throw new Error(`${name}: expected a text JSON receipt`);
  return JSON.parse(first.text) as Record<string, unknown>;
}

function leadRule(prefix: string) {
  const rule = renderOrcaLeadSystemPrompt().split('\n').find((line) => line.startsWith(prefix));
  if (!rule) throw new Error(`Lead receipt rule not found: ${prefix}`);
  return rule;
}

const task = { target_session_id: 'worker-session-1', message: 'Do the work' };
type HostWake = Extract<Awaited<ReturnType<OrcaMcpDeps['sendToWorker']>>, { ok: true }>['wakeKind'];

it('keeps the Lead dispatch instructions aligned with actual MCP receipts', async () => {
  // Exhaustive Host input union; steered is normalized by the MCP tool.
  const modes: Record<HostWake, true> = { resumed: true, 'already-active': true, queued: true, steered: true };
  const hostWakes = Object.keys(modes) as HostWake[];
  const pending = hostWakes.values();
  await withOrca({
    sendToWorker: async () => {
      const wakeKind = pending.next().value;
      if (!wakeKind) throw new Error('unexpected extra send_to_worker call');
      return {
        ok: true, agentKind: 'codex', wakeKind, targetTitle: null, targetLastUserSendAt: null,
        ...(wakeKind === 'queued' ? {
          queuedMessageId: 'input-1', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' as const,
        } : {}),
      };
    },
    interruptWorker: async () => ({
      ok: true, agentKind: 'codex', queuedMessageId: 'interrupt-1', stopOutcome: 'requested', queuePaused: false,
    }),
    createWorker: async ({ label }) => ({
      ok: true, workerId: `worker-${label}`, workerSessionId: `session-${label}`,
      dispatched: true, queuedMessageId: `input-${label}`,
      dispatchOutcome: { kind: 'session-dispatch', source: 'orca', dispatched: true, wakeKind: 'queued' },
    }),
  }, async (client) => {
    const sendRule = leadRule('- Treat send_to_worker ');
    const wakeList = /\bwake_kind=([A-Za-z0-9_, -]+)\.$/.exec(sendRule)?.[1];
    if (!wakeList) throw new Error('send_to_worker: expected a wake_kind list in the Lead dispatch rule');
    expect(sendRule).toContain('ok=true');
    const advertised = wakeList.replace(/\bor\s+/g, '').split(',').map((value) => value.trim());
    const returned = new Set<unknown>();
    for (const mode of hostWakes) {
      const result = await receipt(client, 'send_to_worker', { ...task, delivery: 'steer' });
      expect(result.ok, `send_to_worker success for host result ${mode}`).toBe(true);
      returned.add(result.wake_kind);
      if (mode === 'queued') {
        expect(leadRule('- For a single-role request,')).toContain('steer_fallback_reason');
        expect(result).toMatchObject({ queued_message_id: 'input-1', steer_fallback_reason: 'INPUT_BOUNDARY_BUSY' });
      }
    }
    expect([...returned].sort(), 'send_to_worker.wake_kind: actual tool values vs expected Lead prompt values')
      .toEqual([...new Set(advertised)].sort());

    const interruptRule = leadRule('- Treat interrupt_worker ');
    for (const field of ['ok=true', 'queued_message_id', 'stop_outcome']) expect(interruptRule).toContain(field);
    expect(await receipt(client, 'interrupt_worker', task)).toMatchObject({
      ok: true, queued_message_id: 'interrupt-1', stop_outcome: 'requested',
    });

    const createRule = leadRule('- Treat create_worker,');
    for (const signal of [
      'dispatched=true', 'queued_message_id', 'dispatch_outcome.kind=session-dispatch',
      'dispatch_outcome.dispatched=true', 'dispatch_outcome.wakeKind=queued',
    ]) expect(createRule).toContain(signal);
    const workers = ['research', 'review'].map((label) => ({ role: label, label, initial_task: 'Do the work' }));
    const dispatched = (label: string) => ({
      dispatched: true, queued_message_id: `input-${label}`,
      dispatch_outcome: { kind: 'session-dispatch', dispatched: true, wakeKind: 'queued' },
    });
    expect(await receipt(client, 'create_worker', workers[0]!)).toMatchObject({
      ok: true, ...dispatched('research'),
    });
    expect(leadRule('- After a multi-role tool-call batch ')).toContain('create_workers.user_report');
    expect(await receipt(client, 'create_workers', { workers })).toMatchObject({
      ok: true, user_report: expect.any(String),
      results: workers.map(({ label }) => ({ status: 'created', ...dispatched(label) })),
    });
  });
});

it('tells the Lead not to infer no earlier input from a missing queue snapshot', async () => {
  let reads = 0;
  await withOrca({
    sendToWorker: async () => ({
      ok: true, agentKind: 'codex', wakeKind: 'queued', queuedMessageId: 'input-1',
      targetTitle: null, targetLastUserSendAt: null,
    }),
    listWorkerQueuedMessages: async () => {
      reads++;
      return {
        ok: true, workerId: 'w-1', workerSessionId: 'worker-session-1', status: 'running',
        isWorking: true, willQueue: true, queuePaused: false, messages: [],
      };
    },
  }, async (client) => {
    const result = await receipt(client, 'send_to_worker', task);
    expect(reads).toBe(1);
    expect(result).toMatchObject({ ok: true, wake_kind: 'queued', queued_message_id: 'input-1' });
    expect(result).not.toHaveProperty('other_queued_messages');
    expect(leadRule('A queued send_to_worker reply ')).toContain('do not assume there are no earlier messages');

    const { tools } = await client.listTools();
    const description = tools.find(({ name }) => name === 'send_to_worker')?.description;
    expect(description).toContain('不代表没有待处理的旧消息');
  });
});
