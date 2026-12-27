import { describe, expect, it } from 'vitest';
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
});
