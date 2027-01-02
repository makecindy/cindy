import { describe, expect, it } from 'vitest';
import { buildSubagentRunStatusIndex } from '@cindy/maker-shared/agent-task';
import { HistoryViewController } from '@cindy/maker-shared/message-window';

import { buildCachedRenderItems, buildMessageStreamRenderProjection, buildRenderItems, groupWorkRuns } from '../components/chat/MessageStream';
import { agentTaskStatusOf, resolveAgentTaskItemStatus } from '../components/chat/messageWorkGroups';
import { listSessionTasks } from '../features/right-sidebar/plugins/background-tasks/listSessionTasks';
import { mapServerMessages, type AgentTaskUpdate, type ChatMessage, type HistoryChatMessage } from '@/lib/makerChatStore';

const at = (seconds: number): string =>
  new Date(Date.UTC(2026, 8, 26, 12, 0, seconds)).toISOString();

const messages: ChatMessage[] = [
  { clientId: 'u1', role: 'user', content: '帮我调研一下', createdAt: at(0) },
  {
    clientId: 'agent-call',
    role: 'tool_use',
    content: '',
    toolUseId: 'toolu_bg',
    toolName: 'Agent',
    toolInput: { description: 'background research', prompt: 'research' },
    createdAt: at(1),
  },
  {
    clientId: 'agent-receipt',
    role: 'tool_result',
    content: 'Background agent queued (a receipt wording nobody has matched yet)',
    toolUseId: 'toolu_bg',
    createdAt: at(2),
  },
  {
    clientId: 'a1',
    role: 'assistant',
    content: '已经派出一个后台调研，完成后会通知我。',
    createdAt: at(3),
    turnCompleted: true,
  },
];

const runningUpdate: AgentTaskUpdate = {
  provider: 'claude-code',
  taskId: 'agent-1',
  parentToolUseId: 'toolu_bg',
  status: 'running',
};
const taskUpdates = new Map<string, AgentTaskUpdate>([
  ['agent-1', runningUpdate],
  ['toolu_bg', runningUpdate],
]);

function topLevelAgentTask(items: ReturnType<typeof groupWorkRuns>) {
  return items.find((item) => item.type === 'agent_task');
}

const call = { ...messages[1], toolName: 'Task' };
const endedTurn = { endedAt: Date.parse(at(3)) };
const settled = { subagentRunStatuses: buildSubagentRunStatusIndex([]), settledSubagentTurn: endedTurn };

describe('interrupted foreground subagent history', () => {
  it('reopens the saved call as stopped in the work group and sidebar without changing the messages', async () => {
    const rows = mapServerMessages([{
      id: 'u1', clientId: 'u1', sessionId: 's1', role: 'user', content: 'Check the list',
      createdAt: at(0), toolUseId: null, agentMeta: null,
    }, {
      id: 't1', clientId: call.clientId, sessionId: 's1', role: 'tool_use',
      content: { toolName: 'Task', input: call.toolInput }, toolUseId: 'toolu_bg', createdAt: at(1), agentMeta: null,
    }]).map(row => ({ ...row, id: row.clientId, createdAt: row.createdAt! }));
    const original = structuredClone(rows);
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages: rows }], hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    try {
      await view.refresh();
      const snapshot = view.getSnapshot();
      const replay = (isSessionStreaming = false, historySnapshot = snapshot) => buildMessageStreamRenderProjection({
        historyView: view, historySnapshot, historyLiveMessages: [], isSessionStreaming,
        generatedFilesItemCache: new Map(), renderOptions: settled,
        buildRaw: () => { throw new Error('Ready history must use the saved rows'); },
      }).items;
      const items = replay();
      const group = items.find(item => item.type === 'work_group');
      const card = group?.children.find(item => item.type === 'agent_task');
      expect(card?.toolCall?.clientId).toBe(call.clientId);
      expect(card && agentTaskStatusOf(card)).toBe('stopped');
      expect(listSessionTasks({ messages: rows, taskUpdates: undefined, isSessionStreaming: false }).completed)
        .toMatchObject([{ status: 'stopped', toolCallClientId: call.clientId }]);
      expect(topLevelAgentTask(replay(true))).toBeDefined();
      for (const partial of [{ loading: true }, { stale: true }, { error: new Error('unavailable') }]) {
        expect(topLevelAgentTask(replay(false, { ...snapshot, ...partial }))).toBeDefined();
      }
      const paged = { ...snapshot, hasMore: true, nextCursor: 'older' };
      expect(replay(false, paged)).toEqual(items);
      expect(topLevelAgentTask(replay(false, {
        ...paged, items: [{ type: 'messages', key: 'partial', messages: rows.slice(1) }],
      }))).toBeDefined();
      expect(rows).toEqual(original);
    } finally {
      view.setActive(false);
    }
  });

  it('invalidates the cached status only when there is evidence that the call belongs to a closed turn', () => {
    const rows = [call];
    const status = (options: Parameters<typeof buildRenderItems>[3]) =>
      agentTaskStatusOf(buildCachedRenderItems(rows, undefined, undefined, options).items[0]);
    expect(status({ subagentRunStatuses: settled.subagentRunStatuses })).toBe('running');
    expect(status(settled)).toBe('stopped');
    expect(status({ ...settled, settledSubagentTurn: { endedAt: Date.parse(at(0)) } })).toBe('running');
    expect(status({ ...settled, settledSubagentTurn: { interruptedSince: Date.parse(at(0)) } })).toBe('stopped');
    expect(status({ ...settled, settledSubagentTurn: { interruptedSince: Date.parse(at(2)) } })).toBe('running');
    expect(status(undefined)).toBe('running');
  });

  it('leaves background launches, other providers, live updates and explicit task outcomes alone', () => {
    for (const row of [
      { ...call, toolInput: { run_in_background: true } },
      { ...call, toolInput: { team_name: 'team' } },
      { ...call, toolName: 'collab:spawnAgent' },
      { ...call, toolName: 'subagent' },
      { ...call, toolName: 'acp:subagent' },
      { ...call, createdAt: undefined },
    ]) {
      expect(agentTaskStatusOf(buildRenderItems([row], undefined, undefined, settled).items[0])).toBe('running');
    }
    expect(agentTaskStatusOf(buildRenderItems([call], taskUpdates, undefined, settled).items[0])).toBe('running');
    expect(agentTaskStatusOf(buildRenderItems([call, messages[2]], undefined, undefined, settled).items[0])).toBe('completed');
    expect(agentTaskStatusOf(buildRenderItems([{ ...call, agentTaskStatus: 'failed' }], undefined, undefined, settled).items[0])).toBe('failed');
    for (const status of ['running', 'completed', 'failed', 'stopped'] as const) {
      const subagentRunStatuses = buildSubagentRunStatusIndex([{ parentToolUseId: call.toolUseId, status }]);
      const { items } = buildRenderItems([call], undefined, undefined, { ...settled, subagentRunStatuses });
      expect(agentTaskStatusOf(items[0])).toBe(status);
    }
  });
});

describe('buildRenderItems — durable Subagent status', () => {
  it('keeps a running background Agent visible when subagent_runs says it is running', () => {
    const { items } = buildRenderItems(messages, taskUpdates, undefined, {
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu_bg', logicalAgentId: 'agent-1', status: 'running' },
      ]),
    });
    const card = topLevelAgentTask(groupWorkRuns(items, false));
    expect(card).toMatchObject({ type: 'agent_task', durableStatus: 'running' });
  });

  it('without the durable record an unknown receipt still reads as finished work (fallback path)', () => {
    const { items } = buildRenderItems(messages, taskUpdates);
    const card = topLevelAgentTask(groupWorkRuns(items, false));
    expect(card).toBeDefined();
    expect(card?.type === 'agent_task' && card.durableStatus).toBeUndefined();
    expect(card?.type === 'agent_task' && resolveAgentTaskItemStatus(card)).toBe('completed');
  });
});
