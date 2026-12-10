import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../types/events.js';
import type { AcpLineTransport, AcpTransportClosed } from './line-transport.js';
import type { AcpRecord, AcpStopReason } from './protocol.js';
import { openAcpSession } from './session.js';
import { AcpUpdateTranslator } from './translator.js';

function createTranslator(mcpServerNames?: readonly string[]) {
  return new AcpUpdateTranslator({
    blockIdPrefix: 'acp-test',
    now: () => 1_000,
    ...(mcpServerNames ? { mcpServerNames } : {}),
  });
}

function doneData(events: readonly AgentEvent[]): AcpRecord | undefined {
  const done = events.find((event) => event.type === 'done');
  return done?.data as AcpRecord | undefined;
}

function createFakeAcpTransport(model = 'gemini-4-neon-high') {
  const lineListeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(info: AcpTransportClosed) => void>();
  const prompts: Array<{ id: number | string; settle: (result: AcpRecord) => void }> = [];
  let closed = false;

  const send = (payload: AcpRecord) => {
    const line = JSON.stringify(payload);
    for (const listener of lineListeners) listener(line);
  };

  const transport: AcpLineTransport = {
    write(line: string) {
      const msg = JSON.parse(line) as AcpRecord;
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { promptCapabilities: {}, sessionCapabilities: {} },
          },
        });
      } else if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-silent',
            configOptions: [{
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: model,
              options: [{ value: model, name: model }],
            }],
          },
        });
      } else if (msg.method === 'session/prompt') {
        const id = msg.id as number | string;
        prompts.push({
          id,
          settle: (result) => send({ jsonrpc: '2.0', id, result }),
        });
      }
    },
    onLine(listener) {
      lineListeners.add(listener);
      return () => lineListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners) listener({ reason: 'closed-by-client' });
    },
  };

  return {
    transport,
    prompts,
    update(update: AcpRecord, sessionId = 'sess-silent') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
    },
  };
}

function collectEvents(session: { events(): AsyncIterable<AgentEvent> }): AgentEvent[] {
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const event of session.events()) events.push(event);
  })();
  return events;
}

describe('AcpUpdateTranslator silent-stop detection', () => {
  it.each([
    ['thinking + newline after tool calls', true, 'Reasoning summary'.repeat(300), ['\n']],
    ['thinking + whitespace-only chunks after tool calls', true, 'Still analyzing', ['  ', '\r\n\t ']],
    ['thinking-only with no text chunk after tool calls', true, 'Final reasoning only', []],
    ['zero-tool thinking + newline', false, 'Zero-tool reasoning', ['\n']],
    ['zero-tool thinking-only', false, 'Zero-tool reasoning', []],
    ['zero-tool whitespace-only without thinking', false, '', ['\n']],
    ['zero-tool completely empty turn', false, '', []],
  ] as const)('marks %s as silentStop', (_label, withTool, thinking, textChunks) => {
    const translator = createTranslator();
    translator.beginPrompt();
    if (withTool) {
      translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', status: 'in_progress' });
      translator.handleUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'image bytes' } }],
      });
    }
    if (thinking) {
      translator.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: thinking } });
    }
    for (const chunk of textChunks) {
      translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
    }
    const events = translator.finish({ stopReason: 'end_turn' });
    expect(doneData(events)).toMatchObject({
      type: 'acp/prompt_end',
      status: 'completed',
      stopReason: 'end_turn',
      result: '',
      silentStop: true,
    });
  });

  it('does not let earlier pre-tool narration hide a post-tool thinking + newline silent stop', () => {
    const translator = createTranslator();
    translator.beginPrompt();
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Inspecting files now.' } });
    translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read', status: 'in_progress' });
    translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'read-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
    });
    translator.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Done thinking.' } });
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });

    const events = translator.finish({ stopReason: 'end_turn' });
    expect(doneData(events)).toMatchObject({
      status: 'completed',
      stopReason: 'end_turn',
      result: '',
      silentStop: true,
    });
  });

  it('does not mark normal visible replies, trailing thinking, trailing newlines, idle flushes, or plan updates as silentStop', () => {
    const scenarios: Array<() => AgentEvent[]> = [
      () => {
        const t = createTranslator();
        t.beginPrompt();
        t.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
        t.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer.' } });
        return t.finish({ stopReason: 'end_turn' });
      },
      () => {
        const t = createTranslator();
        t.beginPrompt();
        t.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer.' } });
        t.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Trailing thought' } });
        return t.finish({ stopReason: 'end_turn' });
      },
      () => {
        const t = createTranslator();
        t.beginPrompt();
        t.handleUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Final answer.' } });
        t.handleUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '\n' } });
        return t.finish({ stopReason: 'end_turn' });
      },
      () => {
        const t = createTranslator();
        t.beginPrompt();
        t.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer.' } });
        t.flushPendingText();
        return t.finish({ stopReason: 'end_turn' });
      },
      () => {
        const t = createTranslator();
        t.beginPrompt();
        t.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer.' } });
        t.handleUpdate({
          sessionUpdate: 'plan_update',
          entries: [{ content: 'Summarize result', status: 'completed', priority: 'high' }],
        });
        return t.finish({ stopReason: 'end_turn' });
      },
    ];

    for (const run of scenarios) {
      const done = doneData(run());
      expect(done).toMatchObject({ status: 'completed', result: 'Final answer.' });
      expect(done).not.toHaveProperty('silentStop');
    }
  });

  it.each([
    ['cancelled' as AcpStopReason, 'cancelled'],
    ['max_tokens' as AcpStopReason, 'completed'],
    ['max_turn_requests' as AcpStopReason, 'completed'],
  ])('does not mark stopReason=%s as silentStop', (stopReason, status) => {
    const translator = createTranslator();
    translator.beginPrompt();
    translator.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Reasoning' } });
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });

    const done = doneData(translator.finish({ stopReason }));
    expect(done).toMatchObject({ status, stopReason, result: '' });
    expect(done).not.toHaveProperty('silentStop');
  });

  it('does not mark an open background tool, a denial summary, or a permission rejection as silentStop', () => {
    const withOpenTool = createTranslator();
    withOpenTool.beginPrompt();
    withOpenTool.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'bg-1', title: 'Build', status: 'in_progress' });
    const openDone = doneData(withOpenTool.finish({ stopReason: 'end_turn' }));
    expect(openDone).not.toHaveProperty('silentStop');

    const withDenialSummary = createTranslator();
    withDenialSummary.beginPrompt();
    const denialDone = doneData(withDenialSummary.finish({ stopReason: 'end_turn', denialSummary: 'Blocked by policy.' }));
    expect(denialDone).toMatchObject({ result: 'Blocked by policy.' });
    expect(denialDone).not.toHaveProperty('silentStop');

    const withUserReject = createTranslator();
    withUserReject.beginPrompt();
    withUserReject.noteToolCall({ toolCallId: 'deny-1', name: 'bash', status: 'pending' });
    withUserReject.rejectToolCall('deny-1', 'User denied this tool call.');
    const rejectDone = doneData(withUserReject.finish({ stopReason: 'end_turn' }));
    expect(rejectDone).not.toHaveProperty('silentStop');
  });

  it('still marks silentStop when a later tool succeeds after an earlier permission rejection', () => {
    const translator = createTranslator();
    translator.beginPrompt();
    translator.noteToolCall({ toolCallId: 'deny-1', name: 'bash', status: 'pending' });
    translator.rejectToolCall('deny-1', 'User denied this tool call.');
    translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'read-2', title: 'Read', status: 'in_progress' });
    translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'read-2',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    });
    translator.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });

    expect(doneData(translator.finish({ stopReason: 'end_turn' }))).toMatchObject({
      status: 'completed',
      result: '',
      silentStop: true,
    });
  });

  it('does not clear a permission rejection when a pre-existing parallel tool completes', () => {
    const readStartedFirst = createTranslator();
    readStartedFirst.beginPrompt();
    readStartedFirst.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read', status: 'in_progress' });
    readStartedFirst.noteToolCall({ toolCallId: 'write-1', name: 'write', status: 'pending' });
    readStartedFirst.rejectToolCall('write-1', 'User denied this tool call.');
    readStartedFirst.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'read-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    });
    expect(doneData(readStartedFirst.finish({ stopReason: 'end_turn' }))).not.toHaveProperty('silentStop');

    const writeNotedFirst = createTranslator();
    writeNotedFirst.beginPrompt();
    writeNotedFirst.noteToolCall({ toolCallId: 'write-2', name: 'write', status: 'pending' });
    writeNotedFirst.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'read-2', title: 'Read', status: 'in_progress' });
    writeNotedFirst.rejectToolCall('write-2', 'User denied this tool call.');
    writeNotedFirst.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'read-2',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    });
    expect(doneData(writeNotedFirst.finish({ stopReason: 'end_turn' }))).not.toHaveProperty('silentStop');
  });

  it.each([
    ['resumed', true, undefined],
    ['already-active', true, undefined],
    ['queued', true, undefined],
    ['queued', false, true],
    ['unknown', true, true],
  ] as const)('handles cindy_orca send_to_worker wake_kind=%s ok=%s for silentStop', (wakeKind, ok, expectedSilentStop) => {
    const translator = createTranslator(['cindy_orca']);
    translator.beginPrompt();
    translator.handleUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'orca-1',
      name: 'cindy_orca___send_to_worker',
      status: 'in_progress',
    });
    translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'orca-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ ok, wake_kind: wakeKind }) } }],
    });

    const done = doneData(translator.finish({ stopReason: 'end_turn' }));
    expect(done).toMatchObject({ status: 'completed', result: '' });
    expect(done?.silentStop).toBe(expectedSilentStop);
  });

  it.each([
    ['create_worker', 'dispatched=true', { ok: true, worker_id: 'w1', dispatched: true }, undefined],
    ['create_worker', 'queued_message_id', { ok: true, worker_id: 'w1', queued_message_id: 'qm-1' }, undefined],
    [
      'create_worker',
      'session-dispatch dispatched=true',
      { ok: true, worker_id: 'w1', dispatch_outcome: { kind: 'session-dispatch', dispatched: true, wakeKind: 'queued' } },
      undefined,
    ],
    ['create_worker', 'without initial task', { ok: true, worker_id: 'w1', initial_task_state: 'none' }, true],
    [
      'create_worker',
      'failed dispatch_outcome',
      { ok: true, worker_id: 'w1', dispatched: false, dispatch_outcome: { kind: 'session-dispatch', dispatched: false } },
      true,
    ],
    ['create_worker', 'ok=false error receipt', { ok: false, errorCode: 'HOST_NOT_READY', dispatched: true }, true],
    ['interrupt_worker', 'confirmed with stop_outcome=requested', { ok: true, queued_message_id: 'qm-2', stop_outcome: 'requested' }, undefined],
    ['interrupt_worker', 'confirmed with stop_outcome=unsupported', { ok: true, queued_message_id: 'qm-3', stop_outcome: 'unsupported' }, undefined],
    ['interrupt_worker', 'missing queued_message_id', { ok: true, stop_outcome: 'requested' }, true],
    ['interrupt_worker', 'ok=false error receipt', { ok: false, queued_message_id: 'qm-4' }, true],
  ] as const)('handles cindy_orca %s (%s) for silentStop', (toolName, _label, payload, expectedSilentStop) => {
    const translator = createTranslator(['cindy_orca']);
    translator.beginPrompt();
    translator.handleUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: `orca-${toolName}`,
      name: `cindy_orca___${toolName}`,
      status: 'in_progress',
    });
    translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: `orca-${toolName}`,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(payload) } }],
    });

    const done = doneData(translator.finish({ stopReason: 'end_turn' }));
    expect(done).toMatchObject({ status: 'completed', result: '' });
    expect(done?.silentStop).toBe(expectedSilentStop);
  });

  it('resets stray background text on beginPrompt so it cannot hide the next turn silent stop', () => {
    const translator = createTranslator();
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Background update.' } });
    translator.flushPending();

    translator.beginPrompt();
    translator.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });

    expect(doneData(translator.finish({ stopReason: 'end_turn' }))).toMatchObject({
      status: 'completed',
      result: '',
      silentStop: true,
    });
  });

  it('does not let a previous-turn background tool settlement clear the current turn reply', () => {
    const translator = createTranslator();
    translator.beginPrompt();
    translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'bg-1', title: 'Background build', status: 'in_progress' });
    const turn1Done = doneData(translator.finish({ stopReason: 'end_turn' }));
    expect(turn1Done).not.toHaveProperty('silentStop');

    translator.beginPrompt();
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn 2 final answer.' } });
    translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'bg-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'build finished' } }],
    });

    const turn2Done = doneData(translator.finish({ stopReason: 'end_turn' }));
    expect(turn2Done).toMatchObject({
      status: 'completed',
      stopReason: 'end_turn',
      result: 'Turn 2 final answer.',
    });
    expect(turn2Done).not.toHaveProperty('silentStop');
  });

  it('still detects a post-tool silent stop when a current-turn tool settles after pre-tool narration in turn 2', () => {
    const translator = createTranslator();
    translator.beginPrompt();
    translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'bg-1', title: 'Background build', status: 'in_progress' });
    translator.finish({ stopReason: 'end_turn' });

    translator.beginPrompt();
    translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'bg-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'build finished' } }],
    });
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking files for turn 2.' } });
    translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'read-2', title: 'Read', status: 'in_progress' });
    translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'read-2',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
    });
    translator.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Done thinking.' } });
    translator.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });

    expect(doneData(translator.finish({ stopReason: 'end_turn' }))).toMatchObject({
      status: 'completed',
      stopReason: 'end_turn',
      result: '',
      silentStop: true,
    });
  });
});

describe('AcpSession silent-stop integration', () => {
  it('marks thinking + newline ACP turns as silentStop and logs a warning across consecutive turns', async () => {
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      child: () => logger,
    };
    const agent = createFakeAcpTransport();
    const session = await openAcpSession({
      transport: agent.transport,
      cwd: '/tmp',
      clientInfo: { name: 'cindy', version: 'test' },
      logger,
    });
    const events = collectEvents(session);

    try {
      await session.send({ type: 'user', content: 'Analyze the screenshots and script output' });
      await vi.waitFor(() => expect(agent.prompts).toHaveLength(1));
      agent.update({ sessionUpdate: 'tool_call', toolCallId: 'img-1', title: 'Read image', status: 'in_progress' });
      agent.update({ sessionUpdate: 'tool_call_update', toolCallId: 'img-1', status: 'completed' });
      agent.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Deep reasoning'.repeat(200) } });
      agent.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });
      agent.prompts[0]!.settle({
        stopReason: 'end_turn',
        usage: { inputTokens: 4728, outputTokens: 5627, thoughtTokens: 5405 },
      });
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'done')).toHaveLength(1));

      await session.send({ type: 'user', content: '继续' });
      await vi.waitFor(() => expect(agent.prompts).toHaveLength(2));
      agent.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Second silent turn' } });
      agent.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });
      agent.prompts[1]!.settle({
        stopReason: 'end_turn',
        usage: { inputTokens: 5000, outputTokens: 100 },
      });
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'done')).toHaveLength(2));

      const doneEvents = events.filter((event) => event.type === 'done');
      expect(doneEvents.map((event) => (event.data as AcpRecord).silentStop)).toEqual([true, true]);
      expect(doneEvents.map((event) => (event.data as AcpRecord).result)).toEqual(['', '']);
      expect(logger.warn).toHaveBeenCalledWith(
        'acp: turn settled without a user-facing assistant reply',
        expect.objectContaining({ stopReason: 'end_turn', inputTokens: 4728, outputTokens: 5627 }),
      );
    } finally {
      await session.close();
    }
  });

  it('does not mark an aborted ACP prompt that races with end_turn as silentStop', async () => {
    const agent = createFakeAcpTransport();
    const session = await openAcpSession({
      transport: agent.transport,
      cwd: '/tmp',
      clientInfo: { name: 'cindy', version: 'test' },
    });
    const events = collectEvents(session);

    try {
      await session.send({ type: 'user', content: 'Start task' });
      await vi.waitFor(() => expect(agent.prompts).toHaveLength(1));
      agent.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
      await session.abort();
      agent.prompts[0]!.settle({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'done')).toHaveLength(1));

      expect(doneData(events)).not.toHaveProperty('silentStop');
    } finally {
      await session.close();
    }
  });

  it('does not mark an ACP turn with a confirmed running subagent as silentStop', async () => {
    const agent = createFakeAcpTransport();
    const session = await openAcpSession({
      transport: agent.transport,
      cwd: '/tmp',
      clientInfo: { name: 'cindy', version: 'test' },
    });
    const events = collectEvents(session);

    try {
      await session.send({ type: 'user', content: 'Delegate to subagent' });
      await vi.waitFor(() => expect(agent.prompts).toHaveLength(1));
      agent.update({
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        state: { state: 'running' },
        title: 'Background worker',
      });
      agent.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Working' } }, 'child-1');
      agent.prompts[0]!.settle({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(events.filter((event) => event.type === 'done')).toHaveLength(1));

      expect(doneData(events)).not.toHaveProperty('silentStop');
    } finally {
      await session.close();
    }
  });
});
