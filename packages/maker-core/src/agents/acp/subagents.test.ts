import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAgentTaskCardModel, mergeAgentTaskUpdate, normalizeAgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import type { AgentEvent } from '../../types/events.js';
import { AcpSubagents } from './subagents.js';
import { AcpUpdateTranslator } from './translator.js';

function create() {
  const events: AgentEvent[] = [];
  const subagents = new AcpSubagents(
    (next) => events.push(...next),
    (prefix) => new AcpUpdateTranslator({ blockIdPrefix: prefix }),
  );
  return { events, subagents };
}

function summaries(events: AgentEvent[]) {
  return events
    .filter((event) => event.type === 'tool_result_full')
    .map((event) => (event.data as { fullText: string }).fullText);
}

const running = { sessionUpdate: 'subagent_update', sessionId: 'child-1', state: { state: 'running' } };
const idle = {
  sessionUpdate: 'subagent_update',
  sessionId: 'child-1',
  state: { state: 'idle', stopReason: 'end_turn' },
};

describe('AcpSubagents', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reports child configuration and counts distinct tools across active intervals', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const { events, subagents } = create();
    const latestUpdate = () => normalizeAgentTaskUpdate(
      events.findLast((event) => event.type === 'agent_task_update')!.data,
    );
    const advance = (ms: number) => vi.advanceTimersByTime(ms);
    const startTool = { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read', status: 'in_progress' };
    const finishTool = { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' };
    subagents.handle('root', 'root', running);
    subagents.handle('root', 'child-1', {
      sessionUpdate: 'config_option_update',
      configOptions: [
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-5' },
        {
          id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'high',
          options: [{ value: 'high', name: 'High' }],
        },
      ],
    });
    expect(latestUpdate()).toMatchObject({ model: 'gpt-5', reasoningEffort: 'high' });
    subagents.handle('root', 'child-1', startTool);
    advance(100);
    subagents.handle('root', 'root', { ...running, state: { state: 'requires_action' } });
    subagents.handle('root', 'child-1', finishTool);
    subagents.handle('root', 'child-1', { sessionUpdate: 'plan', entries: [{ content: 'Read', status: 'completed' }] });
    subagents.handle('root', 'child-1', { sessionUpdate: 'usage_update', used: 4000, size: 10000 });
    advance(100);
    subagents.handle('root', 'root', idle);
    expect(buildAgentTaskCardModel({ toolName: 'acp:subagent', update: latestUpdate()! }))
      .toMatchObject({ toolUses: 1, durationMs: 200 });
    expect(latestUpdate()?.usage).not.toHaveProperty('totalTokens');

    advance(5000);
    subagents.handle('root', 'root', running);
    subagents.handle('root', 'child-1', { ...startTool, toolCallId: 'tool-2' });
    advance(50);
    subagents.close();
    expect(latestUpdate()).toMatchObject({
      model: 'gpt-5', reasoningEffort: 'high', usage: { toolUses: 2, durationMs: 250 },
    });
  });

  it('assigns a distinct acpMetricEpoch per child instance while keeping it stable across turns', () => {
    const first = create();
    first.subagents.handle('root', 'root', running);
    first.subagents.handle('root', 'root', idle);
    const epochs1 = first.events
      .filter((event) => event.type === 'agent_task_update')
      .map((event) => (event.data as { acpMetricEpoch?: string }).acpMetricEpoch);
    expect(epochs1.length).toBeGreaterThanOrEqual(2);
    expect(typeof epochs1[0]).toBe('string');
    expect(new Set(epochs1).size).toBe(1);

    const second = create();
    second.subagents.handle('root', 'root', running);
    const epoch2 = (second.events.findLast((event) => event.type === 'agent_task_update')?.data as { acpMetricEpoch?: string })?.acpMetricEpoch;
    expect(typeof epoch2).toBe('string');
    expect(epoch2).not.toBe(epochs1[0]);
  });

  it('emits hashed task-scoped acpToolUseKeys without leaking raw tool call ids', () => {
    const a = create();
    a.subagents.handle('root', 'root', running);
    a.subagents.handle('root', 'child-1', { sessionUpdate: 'tool_call', toolCallId: 'secret-tool-1', title: 'Read', status: 'in_progress' });
    a.subagents.handle('root', 'root', idle);
    const keysA = (a.events.findLast((event) => event.type === 'agent_task_update')?.data as { acpToolUseKeys?: string[] })?.acpToolUseKeys ?? [];
    expect(keysA).toHaveLength(1);
    expect(keysA[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(keysA[0]).not.toContain('secret-tool-1');

    const b = create();
    b.subagents.handle('root', 'root', running);
    b.subagents.handle('root', 'child-1', { sessionUpdate: 'tool_call_update', toolCallId: 'secret-tool-1', status: 'completed' });
    b.subagents.handle('root', 'root', idle);
    const keysB = (b.events.findLast((event) => event.type === 'agent_task_update')?.data as { acpToolUseKeys?: string[] })?.acpToolUseKeys ?? [];
    expect(keysB).toEqual(keysA);

    const other = create();
    other.subagents.handle('root', 'root', { ...running, sessionId: 'child-2' });
    other.subagents.handle('root', 'child-2', { sessionUpdate: 'tool_call', toolCallId: 'secret-tool-1', title: 'Read', status: 'in_progress' });
    other.subagents.handle('root', 'root', { ...idle, sessionId: 'child-2' });
    const keysOther = (other.events.findLast((event) => event.type === 'agent_task_update')?.data as { acpToolUseKeys?: string[] })?.acpToolUseKeys ?? [];
    expect(keysOther).toHaveLength(1);
    expect(keysOther[0]).not.toBe(keysA[0]);
  });

  it('does not reuse a previous run reply when a subagent reruns without new text', () => {
    const { events, subagents } = create();
    subagents.announce('root', 'root', running);
    subagents.handle('root', 'child-1', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '第一轮答案 42' },
    });
    subagents.announce('root', 'root', idle);
    expect(summaries(events).at(-1)).toBe('第一轮答案 42');

    subagents.announce('root', 'root', running);
    subagents.announce('root', 'root', idle);
    expect(summaries(events).at(-1)).toBe('');
  });

  it('clears the previous effort when thinking is disabled or omitted from the new model configuration', () => {
    const { events, subagents } = create();
    const latest = () => normalizeAgentTaskUpdate(
      events.findLast((event) => event.type === 'agent_task_update')!.data,
    )!;
    const model = { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'model-a' };
    const effort = {
      id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'high',
      options: [{ value: 'high', name: 'High' }, { value: 'off', name: 'Off' }],
    };
    const updateConfig = (configOptions: unknown[]) =>
      subagents.handle('root', 'child-1', { sessionUpdate: 'config_option_update', configOptions });

    subagents.handle('root', 'root', running);
    updateConfig([model, effort]);
    const initial = latest();
    expect(initial).toMatchObject({ model: 'model-a', reasoningEffort: 'high' });

    updateConfig([model, { ...effort, currentValue: 'off' }]);
    expect(mergeAgentTaskUpdate(initial, latest())).toMatchObject({ model: 'model-a', reasoningEffort: '' });

    updateConfig([model, effort]);
    const restored = latest();
    expect(restored.reasoningEffort).toBe('high');
    updateConfig([{ ...model, currentValue: 'model-b' }]);
    expect(mergeAgentTaskUpdate(restored, latest())).toMatchObject({ model: 'model-b', reasoningEffort: '' });
  });

  it('does not use the raw child session id as the task name when the subagent has no title', () => {
    const { events, subagents } = create();
    subagents.announce('root', 'root', {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-uuid-123',
      description: 'Count the rows',
    });
    const toolUses = events
      .filter((event) => event.type === 'tool_use')
      .map((event) => event.data as { toolName: string; input: Record<string, unknown> });
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]!.input).not.toHaveProperty('name');
    expect(toolUses[0]!.input).toMatchObject({ description: 'Count the rows' });
    const update = normalizeAgentTaskUpdate(
      events.find((event) => event.type === 'agent_task_update')!.data,
    );
    expect(buildAgentTaskCardModel({
      toolName: toolUses[0]!.toolName,
      toolInput: toolUses[0]!.input,
      update: update ?? undefined,
    }).title).toBe('Count the rows');
  });

  it('does not add the raw child session id as the name when a description arrives late', () => {
    const { events, subagents } = create();
    subagents.announce('root', 'root', {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-uuid-123',
      state: { state: 'running' },
    });
    subagents.announce('root', 'root', {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-uuid-123',
      description: 'Count the rows',
    });
    const toolUses = events
      .filter((event) => event.type === 'tool_use')
      .map((event) => event.data as { toolName: string; input: Record<string, unknown> });
    expect(toolUses).toHaveLength(2);
    expect(toolUses[0]!.input).not.toHaveProperty('name');
    expect(toolUses[1]!.input).not.toHaveProperty('name');
    expect(toolUses[1]!.input).toMatchObject({ description: 'Count the rows' });
    expect(buildAgentTaskCardModel({
      toolName: toolUses[1]!.toolName,
      toolInput: toolUses[1]!.input,
    }).title).toBe('Count the rows');
  });

  it('keeps a real subagent title in the task name when a description arrives late', () => {
    const { events, subagents } = create();
    subagents.announce('root', 'root', {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-uuid-123',
      title: 'Counter',
    });
    subagents.announce('root', 'root', {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-uuid-123',
      description: 'Count the rows',
    });
    const toolUses = events
      .filter((event) => event.type === 'tool_use')
      .map((event) => event.data as { toolName: string; input: Record<string, unknown> });
    expect(toolUses).toHaveLength(2);
    expect(toolUses[0]!.input).toMatchObject({ name: 'Counter' });
    expect(toolUses[1]!.input).toMatchObject({ name: 'Counter', description: 'Count the rows' });
    expect(buildAgentTaskCardModel({
      toolName: toolUses[1]!.toolName,
      toolInput: toolUses[1]!.input,
    }).title).toBe('Counter');
  });

  it.each(['running', 'requires_action'] as const)(
    'flushes a debounced tail segment under the previous run before clearing on %s resume',
    (resumeState) => {
      vi.useFakeTimers();
      const { events, subagents } = create();
      subagents.announce('root', 'root', {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        title: 'Round One',
        description: 'First pass',
        state: { state: 'running' },
      });
      subagents.handle('root', 'child-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '第一轮主文' },
      });
      subagents.announce('root', 'root', idle);
      subagents.handle('root', 'child-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '第一轮尾段' },
      });

      const beforeResume = events.length;
      subagents.announce('root', 'root', {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        title: 'Round Two',
        description: 'Second pass',
        state: { state: resumeState },
      });

      const resumeEvents = events.slice(beforeResume);
      const tailIndex = resumeEvents.findIndex(
        (event) =>
          event.type === 'agent_task_update' &&
          Array.isArray((event.data as { subagentTranscript?: unknown[] }).subagentTranscript),
      );
      const clearIndex = resumeEvents.findIndex(
        (event) => event.type === 'tool_result_full' && (event.data as { fullText: string }).fullText === '',
      );
      const spawnIndex = resumeEvents.findIndex(
        (event) =>
          event.type === 'agent_task_update' &&
          (event.data as { subagentObservation?: { kind?: string } }).subagentObservation?.kind === 'spawn',
      );
      expect(tailIndex).toBe(0);
      expect(clearIndex).toBeGreaterThan(tailIndex);
      expect(spawnIndex).toBeGreaterThan(clearIndex);

      const tailData = resumeEvents[tailIndex]!.data as {
        status: string;
        reportedActivity: string;
        title?: string;
        description?: string;
        summary?: string;
        subagentObservation: { kind: string };
        subagentTranscript: Array<{ content: string }>;
      };
      expect(tailData.status).toBe('completed');
      expect(tailData.reportedActivity).toBe('observed');
      expect(tailData.title).toBe('Round One');
      expect(tailData.description).toBe('First pass');
      expect(tailData.summary).toBe('第一轮主文');
      expect(tailData.subagentObservation.kind).toBe('terminal');
      expect(tailData.subagentTranscript.map((entry) => entry.content)).toEqual(['第一轮尾段']);

      const spawnData = resumeEvents[spawnIndex]!.data as {
        status: string;
        reportedActivity: string;
        title?: string;
        description?: string;
        summary?: string;
        subagentTranscript?: unknown[];
      };
      expect(spawnData.status).toBe('running');
      expect(spawnData.reportedActivity).toBe(resumeState === 'requires_action' ? 'requires_action' : 'observed');
      expect(spawnData.title).toBe('Round Two');
      expect(spawnData.description).toBe('Second pass');
      expect(spawnData.summary).toBe('');
      expect(spawnData.subagentTranscript).toBeUndefined();

      vi.advanceTimersByTime(500);
      const tailOccurrences = events.filter(
        (event) =>
          event.type === 'agent_task_update' &&
          ((event.data as { subagentTranscript?: Array<{ content: string }> }).subagentTranscript ?? []).some(
            (entry) => entry.content === '第一轮尾段',
          ),
      );
      expect(tailOccurrences).toHaveLength(1);
    },
  );

  it('keeps debounced messages and avoids duplicate flushes or clears on repeated running and requires_action switches', () => {
    vi.useFakeTimers();
    const { events, subagents } = create();
    subagents.announce('root', 'root', running);
    expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'tool_result_full')).toHaveLength(0);

    subagents.handle('root', 'child-1', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '进行中段落' },
    });

    const beforeSwitch = events.length;
    subagents.announce('root', 'root', running);
    subagents.announce('root', 'root', {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-1',
      state: { state: 'requires_action' },
    });
    subagents.announce('root', 'root', running);

    const switchEvents = events.slice(beforeSwitch);
    expect(switchEvents.filter((event) => event.type === 'tool_result_full')).toHaveLength(0);
    expect(
      switchEvents.filter(
        (event) =>
          event.type === 'agent_task_update' &&
          Array.isArray((event.data as { subagentTranscript?: unknown[] }).subagentTranscript),
      ),
    ).toHaveLength(0);
    const spawnActivities = switchEvents
      .filter((event) => event.type === 'agent_task_update')
      .map((event) => (event.data as { reportedActivity: string; subagentObservation: { kind: string } }));
    expect(spawnActivities).toEqual([
      expect.objectContaining({ reportedActivity: 'observed', subagentObservation: expect.objectContaining({ kind: 'spawn' }) }),
      expect.objectContaining({ reportedActivity: 'requires_action', subagentObservation: expect.objectContaining({ kind: 'spawn' }) }),
      expect.objectContaining({ reportedActivity: 'observed', subagentObservation: expect.objectContaining({ kind: 'spawn' }) }),
    ]);

    subagents.handle('root', 'child-1', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '继续补充' },
    });
    vi.advanceTimersByTime(350);
    const transcriptEvents = events.filter(
      (event) =>
        event.type === 'agent_task_update' &&
        Array.isArray((event.data as { subagentTranscript?: unknown[] }).subagentTranscript),
    );
    expect(transcriptEvents).toHaveLength(1);
    expect(
      (transcriptEvents[0]!.data as { subagentTranscript: Array<{ content: string }> }).subagentTranscript.map(
        (entry) => entry.content,
      ),
    ).toEqual(['进行中段落继续补充']);

    subagents.announce('root', 'root', idle);
    expect(summaries(events).at(-1)).toBe('进行中段落继续补充');
  });

  it.each([
    ['completed', 'end_turn'],
    ['failed', 'error'],
    ['stopped', 'cancelled'],
  ] as const)(
    'isolates resumed round from %s run and ignores a stale debounce callback',
    (expectedStatus, stopReason) => {
      const scheduled: Array<{ fn: () => void; cleared: boolean; token: ReturnType<typeof setTimeout> }> = [];
      let nextToken = 1;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
        const entry = { fn, cleared: false, token: nextToken++ as unknown as ReturnType<typeof setTimeout> };
        scheduled.push(entry);
        return entry.token;
      }) as typeof setTimeout);
      vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((token?: ReturnType<typeof setTimeout>) => {
        const found = scheduled.find((item) => item.token === token);
        if (found) found.cleared = true;
      }) as typeof clearTimeout);

      const { events, subagents } = create();
      subagents.announce('root', 'root', running);
      subagents.handle('root', 'child-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `旧轮正文-${expectedStatus}` },
      });
      subagents.announce('root', 'root', {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        state: { state: 'idle', stopReason },
      });
      subagents.handle('root', 'child-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `旧轮尾段-${expectedStatus}` },
      });
      const staleTimer = scheduled.at(-1)!;
      expect(staleTimer.cleared).toBe(false);

      subagents.announce('root', 'root', running);
      expect(staleTimer.cleared).toBe(true);

      subagents.handle('root', 'child-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `新轮正文-${expectedStatus}` },
      });
      const newTimer = scheduled.at(-1)!;
      expect(newTimer).not.toBe(staleTimer);

      const countBeforeStale = events.length;
      staleTimer.fn();
      expect(events).toHaveLength(countBeforeStale);

      newTimer.fn();
      const newTranscripts = events
        .slice(countBeforeStale)
        .filter(
          (event) =>
            event.type === 'agent_task_update' &&
            Array.isArray((event.data as { subagentTranscript?: unknown[] }).subagentTranscript),
        )
        .flatMap(
          (event) =>
            (event.data as { subagentTranscript: Array<{ content: string }> }).subagentTranscript.map(
              (entry) => entry.content,
            ),
        );
      expect(newTranscripts).toEqual([`新轮正文-${expectedStatus}`]);

      subagents.announce('root', 'root', idle);
      expect(summaries(events).at(-1)).toBe(`新轮正文-${expectedStatus}`);

      const oldTailEvents = events.filter(
        (event) =>
          event.type === 'agent_task_update' &&
          ((event.data as { subagentTranscript?: Array<{ content: string }> }).subagentTranscript ?? []).some(
            (entry) => entry.content === `旧轮尾段-${expectedStatus}`,
          ),
      );
      expect(oldTailEvents).toHaveLength(1);
      expect((oldTailEvents[0]!.data as { status: string }).status).toBe(expectedStatus);
    },
  );

  it('preserves replay early return without flushing or clearing on replay announce', () => {
    vi.useFakeTimers();
    const { events, subagents } = create();
    subagents.announce('root', 'root', running);
    subagents.announce('root', 'root', idle);
    subagents.handle('root', 'child-1', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '待发尾段' },
    });

    const beforeReplay = events.length;
    subagents.announce(
      'root',
      'root',
      {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        title: 'Replayed Title',
        state: { state: 'running' },
      },
      true,
    );
    expect(events).toHaveLength(beforeReplay);
    expect(subagents.get('child-1')?.title).toBe('Replayed Title');

    vi.advanceTimersByTime(350);
    const flushed = events.slice(beforeReplay);
    expect(flushed).toHaveLength(1);
    expect(
      (flushed[0]!.data as { subagentTranscript: Array<{ content: string }> }).subagentTranscript.map(
        (entry) => entry.content,
      ),
    ).toEqual(['待发尾段']);
  });
});
