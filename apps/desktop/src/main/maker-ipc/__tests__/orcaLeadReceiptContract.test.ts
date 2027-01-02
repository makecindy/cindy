import { createOrcaMcpServer, createXdtHelperMcpServer, type OrcaMcpDeps } from '@cindy/mcps';
import { parseTurnInboxPolicy, taskInboxSection } from '@cindy/maker-shared/live-task-priority';
import type { AgentEvent } from '@cindy/maker-core';
import { createTurnNotificationRegistry, stampTurnCompletionPolicy } from '../turnNotificationState.js';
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
const identity = { workerId: 'w-1', workerSessionId: 'worker-session-1', workerLabel: 'tester', workerRole: 'developer' };
const receiptIdentity = { worker_id: 'w-1', worker_session_id: 'worker-session-1', worker_label: 'tester', worker_role: 'developer' };
type HostWake = Extract<Awaited<ReturnType<OrcaMcpDeps['sendToWorker']>>, { ok: true }>['wakeKind'];

it('keeps the Lead dispatch instructions aligned with actual MCP receipts', async () => {
  const modes: Record<HostWake, true> = { resumed: true, 'already-active': true, queued: true, steered: true };
  const hostWakes = Object.keys(modes) as HostWake[];
  const pending = hostWakes.values();
  await withOrca({
    sendToWorker: async () => {
      const wakeKind = pending.next().value;
      if (!wakeKind) throw new Error('unexpected extra send_to_worker call');
      return {
        ok: true, ...identity, agentKind: 'codex', wakeKind, targetTitle: null, targetLastUserSendAt: null,
        ...(wakeKind === 'queued' ? {
          queuedMessageId: 'input-1', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' as const,
        } : {}),
      };
    },
    interruptWorker: async () => ({
      ok: true, ...identity, agentKind: 'codex', queuedMessageId: 'interrupt-1', stopOutcome: 'requested', queuePaused: false,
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
      const target = mode === 'resumed' || mode === 'steered' ? identity.workerId : identity.workerSessionId;
      const result = await receipt(client, 'send_to_worker', { ...task, target_session_id: target, delivery: 'steer' });
      expect(result).toMatchObject({ ok: true, target_session_id: target, ...receiptIdentity });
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
    for (const target of [identity.workerId, identity.workerSessionId]) {
      expect(await receipt(client, 'interrupt_worker', { ...task, target_session_id: target })).toMatchObject({
        ok: true, target_session_id: target, ...receiptIdentity, queued_message_id: 'interrupt-1', stop_outcome: 'requested',
      });
    }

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
      ok: true, workerId: identity.workerId, workerSessionId: identity.workerSessionId, agentKind: 'codex', wakeKind: 'queued', queuedMessageId: 'input-1',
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
    expect(result).toMatchObject({ target_session_id: task.target_session_id, worker_id: identity.workerId, worker_session_id: identity.workerSessionId });
    expect(result).not.toHaveProperty('worker_label');
    expect(result).not.toHaveProperty('worker_role');
    expect(leadRule('A queued send_to_worker reply ')).toContain('do not assume there are no earlier messages');

    const { tools } = await client.listTools();
    const description = tools.find(({ name }) => name === 'send_to_worker')?.description;
    expect(description).toContain('不代表没有待处理的旧消息');
  });
});

it.each(['NOT_FOUND', 'DELIVERY_UNKNOWN'] as const)('omits resolved identity on %s for either dispatch tool', async errorCode => {
  const failure = { ok: false as const, errorCode, message: 'dispatch not confirmed' };
  await withOrca({
    sendToWorker: async () => failure,
    interruptWorker: async () => failure,
  }, async client => {
    for (const name of ['send_to_worker', 'interrupt_worker']) {
      const result = await client.callTool({ name, arguments: { ...task, target_session_id: identity.workerId } });
      expect(result.isError).toBe(true);
      const first = (result.content as Array<{ type: string; text?: string }>)[0];
      const payload = JSON.parse(first!.text!);
      expect(payload).toMatchObject({ ok: false, errorCode });
      for (const key of Object.keys(receiptIdentity)) expect(payload).not.toHaveProperty(key);
    }
  });
});

it('aligns Lead rule 11 ok=true contract with cindy_helper receipts and Pending vs silent transitions', async () => {
  const rule11 = leadRule('11. Turn notifications:');
  expect(rule11).toContain('silence_current_turn');
  expect(rule11).toContain('notify_current_turn');
  expect(rule11).toContain('ok=true');
  expect(rule11).toMatch(/When this turn needs user attention or a final deliverable.*otherwise keep a silent turn silent/);

  const registry = createTurnNotificationRegistry();
  const active = new Set<string>(['lead-1', 'worker-1']);
  const setCurrentTurnNotification = ({ sessionId, mode }: { sessionId: string; mode: 'silent' | 'notify' }) => {
    if (!active.has(sessionId)) {
      return { ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'No active turn' };
    }
    registry.setMode(sessionId, mode);
    return { ok: true as const, sessionId, mode };
  };

  async function connectHelper(sessionId: string) {
    const ctx = { agentKind: 'acp' as const, workingDir: '/repo', sessionId };
    const server = createXdtHelperMcpServer(
      { turnNotification: { setCurrentTurnNotification } },
      { ...ctx, agentKind: 'claude-code', getSessionContext: () => ctx },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: `helper-${sessionId}`, version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    return { client, close: () => Promise.all([client.close(), server.close()]) };
  }

  const leadHelper = await connectHelper('lead-1');
  const workerHelper = await connectHelper('worker-1');
  const now = Date.parse('2027-01-02T07:00:00.000Z');
  const baseRow = {
    status: 'active',
    userSendAt: '2027-01-02T06:59:00.000Z',
    lastActivityAt: '2027-01-02T06:59:00.000Z',
    inboxHandledAt: '2027-01-02T06:59:00.000Z',
  };
  try {
    registry.beginTurn('lead-1', { mode: 'notify', presetSilent: false, turnGeneration: 1 });
    for (let i = 0; i < 3; i += 1) {
      expect(await receipt(leadHelper.client, 'call_tool', { name: 'silence_current_turn', args: {} }))
        .toMatchObject({ ok: true, session_id: 'lead-1', mode: 'silent', silenced: true });
    }
    expect(await receipt(leadHelper.client, 'call_tool', { name: 'notify_current_turn', args: {} }))
      .toMatchObject({ ok: true, session_id: 'lead-1', mode: 'notify', notified: true });
    const recoveredDone = stampTurnCompletionPolicy(registry, 'lead-1', {
      type: 'done', sessionTurnGeneration: 1, data: { result: 'Final deliverable' },
    } satisfies AgentEvent);
    expect(recoveredDone.agentMeta).toEqual({ turnInboxPolicy: 'notify' });
    expect(taskInboxSection(
      { ...baseRow, lastActivityAt: new Date(now).toISOString(), lastTurnInboxPolicy: parseTurnInboxPolicy(recoveredDone.agentMeta?.turnInboxPolicy) },
      { running: false, waiting: false, unread: true, turnInboxPolicy: 'notify' },
      now,
    )).toBe('inbox');
    registry.settleTurn('lead-1', 'done', 1);

    registry.beginTurn('lead-1', { mode: 'silent', presetSilent: true, turnGeneration: 2 });
    const routineSilentDone = stampTurnCompletionPolicy(registry, 'lead-1', {
      type: 'done', sessionTurnGeneration: 2, data: { result: 'Routine progress noted' },
    } satisfies AgentEvent);
    expect(routineSilentDone.agentMeta).toEqual({ silentCompletion: true, turnInboxPolicy: 'silent' });
    expect(taskInboxSection(
      { ...baseRow, lastTurnInboxPolicy: parseTurnInboxPolicy(routineSilentDone.agentMeta?.turnInboxPolicy) },
      { running: false, waiting: false, unread: false, turnInboxPolicy: 'silent' },
      now,
    )).toBeNull();
    registry.settleTurn('lead-1', 'done', 2);

    registry.beginTurn('lead-1', { mode: 'notify', presetSilent: false, turnGeneration: 3 });
    await receipt(leadHelper.client, 'call_tool', { name: 'silence_current_turn', args: {} });
    const unrecoveredDone = stampTurnCompletionPolicy(registry, 'lead-1', {
      type: 'done', sessionTurnGeneration: 3, data: { result: 'Unrecovered deliverable' },
    } satisfies AgentEvent);
    expect(unrecoveredDone.agentMeta).toEqual({ silentCompletion: true, turnInboxPolicy: 'silent' });
    expect(taskInboxSection(
      { ...baseRow, lastTurnInboxPolicy: parseTurnInboxPolicy(unrecoveredDone.agentMeta?.turnInboxPolicy) },
      { running: false, waiting: false, unread: false, turnInboxPolicy: 'silent' },
      now,
    )).toBeNull();
    registry.settleTurn('lead-1', 'done', 3);

    registry.beginTurn('lead-1', { mode: 'notify', presetSilent: false, turnGeneration: 4 });
    registry.beginTurn('worker-1', { mode: 'notify', presetSilent: false, turnGeneration: 1 });
    expect(await receipt(workerHelper.client, 'call_tool', { name: 'silence_current_turn', args: {} }))
      .toMatchObject({ ok: true, session_id: 'worker-1', mode: 'silent', silenced: true });
    expect(registry.isSilenced('worker-1')).toBe(true);
    expect(registry.isSilenced('lead-1')).toBe(false);
    const leadUnaffectedDone = stampTurnCompletionPolicy(registry, 'lead-1', {
      type: 'done', sessionTurnGeneration: 4, data: { result: 'Lead unaffected' },
    } satisfies AgentEvent);
    expect(leadUnaffectedDone.agentMeta?.silentCompletion).toBeUndefined();
    expect(taskInboxSection(
      { ...baseRow, lastActivityAt: new Date(now).toISOString(), lastTurnInboxPolicy: null },
      { running: false, waiting: false, unread: true },
      now,
    )).toBe('inbox');
    registry.settleTurn('worker-1', 'done', 1);
    registry.settleTurn('lead-1', 'done', 4);
  } finally {
    await workerHelper.close();
    await leadHelper.close();
  }
});
