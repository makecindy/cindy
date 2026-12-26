import { describe, expect, it } from 'vitest';
import { buildAgentTaskCardModel, normalizeAgentTaskUpdate } from '@cindy/maker-shared/agent-task';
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
});
