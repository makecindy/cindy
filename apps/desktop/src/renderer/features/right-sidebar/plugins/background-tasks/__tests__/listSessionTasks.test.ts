import { describe, expect, it } from 'vitest';

import { buildSubagentRunStatusIndex } from '@cindy/maker-shared/agent-task';

import type { Message } from '@/lib/ccAgent.types';
import type { AgentTaskUpdate } from '@/lib/makerChatStore';

import { listSessionTasks } from '../listSessionTasks';

function baseMessage(partial: Partial<Message> & Pick<Message, 'clientId' | 'role'>): Message {
  return {
    id: partial.clientId,
    sessionId: 's1',
    content: '',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-07-27T00:00:00.000Z',
    ...partial,
  } as Message;
}

function toolUse(
  clientId: string,
  toolUseId: string | null,
  toolName: string,
  input: unknown = {},
): Message {
  return baseMessage({
    clientId,
    role: 'tool_use',
    toolUseId,
    content: { toolName, input },
  });
}

function toolResult(clientId: string, toolUseId: string | null, content = 'ok'): Message {
  return baseMessage({ clientId, role: 'tool_result', toolUseId, content });
}

function assistant(clientId: string, content = 'text'): Message {
  return baseMessage({ clientId, role: 'assistant', content });
}

function makeUpdate(partial: Partial<AgentTaskUpdate> & Pick<AgentTaskUpdate, 'taskId'>): AgentTaskUpdate {
  return {
    provider: 'claude-code',
    status: 'running',
    ...partial,
  };
}

function aliasedMap(update: AgentTaskUpdate): Map<string, AgentTaskUpdate> {
  const map = new Map<string, AgentTaskUpdate>();
  map.set(update.taskId, update);
  if (update.parentToolUseId) map.set(update.parentToolUseId, update);
  return map;
}

describe('listSessionTasks 配对', () => {
  it('does not invent a background task for an ordinary ACP call and respects an explicit provider', () => {
    const call = baseMessage({
      clientId: 'c1', role: 'tool_use', toolUseId: 't1', content: { toolName: 'Agent', acpKind: 'think' },
    });
    const messages = [call, toolResult('c2', 't1', '<tool_use_error>example</tool_use_error>')];
    expect(listSessionTasks({ messages, taskUpdates: undefined, isSessionStreaming: true }))
      .toEqual({ running: [], completed: [] });
    const taskUpdates = aliasedMap(makeUpdate({ taskId: 'child', parentToolUseId: 't1', provider: 'acp' }));
    expect(listSessionTasks({ messages, taskUpdates, isSessionStreaming: true }).completed)
      .toMatchObject([{ provider: 'acp', status: 'completed' }]);
  });

  it('Task toolCall 按 toolUseId 配上 update,一行,key = taskId', () => {
    const update = makeUpdate({
      taskId: 'task-1',
      parentToolUseId: 'toolu-1',
      title: 'Review auth flow',
    });
    const { running, completed } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-1', 'Task', { description: 'fallback desc' })],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: true,
    });
    expect(completed).toHaveLength(0);
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      key: 'task-1',
      taskId: 'task-1',
      kind: 'agent',
      title: 'Review auth flow',
      status: 'running',
      provider: 'claude-code',
      toolCallClientId: 'c1',
      toolUseId: 'toolu-1',
    });
    expect(running[0].update).toBe(update);
  });

  it('toolUseId 查不到时回退 clientId 配对(findTaskUpdate 同口径)', () => {
    const update = makeUpdate({ taskId: 'task-2', title: 'By clientId' });
    const map = new Map<string, AgentTaskUpdate>([['c2', update]]);
    const { running } = listSessionTasks({
      messages: [toolUse('c2', 'toolu-2', 'Task')],
      taskUpdates: map,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0].update).toBe(update);
    expect(running[0].title).toBe('By clientId');
  });

  it('collab spawn toolCall 无 update 时 provider = codex', () => {
    const { running } = listSessionTasks({
      messages: [toolUse('c3', 'toolu-3', 'collab:spawnAgent', { description: 'review it' })],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ kind: 'agent', provider: 'codex', title: 'review it' });
  });

  it('uses the shared result status derivation and keeps V1 running receipts running', () => {
    const runningUpdate = makeUpdate({ taskId: 'task-running', parentToolUseId: 'toolu-running' });
    const completedUpdate = makeUpdate({ taskId: 'task-completed', parentToolUseId: 'toolu-completed' });
    const failedUpdate = makeUpdate({
      taskId: 'task-failed',
      parentToolUseId: 'toolu-failed',
      status: 'failed',
    });
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-running', 'collab:spawnAgent'),
        toolResult('r1', 'toolu-running', 'child-thread: running'),
        toolUse('c2', 'toolu-completed', 'collab:spawnAgent'),
        toolResult('r2', 'toolu-completed', 'child-thread: completed'),
        toolUse('c3', 'toolu-failed', 'collab:spawnAgent'),
        toolResult('r3', 'toolu-failed', 'child-thread: failed'),
      ],
      taskUpdates: new Map([
        ...aliasedMap(runningUpdate),
        ...aliasedMap(completedUpdate),
        ...aliasedMap(failedUpdate),
      ]),
      isSessionStreaming: false,
    });

    expect(running).toMatchObject([{ taskId: 'task-running', status: 'running' }]);
    expect(completed).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: 'task-completed', status: 'completed' }),
      expect.objectContaining({ taskId: 'task-failed', status: 'failed' }),
    ]));
  });

  it('无 update 的历史回放读取持久化终态(与聊天卡同源,避免重载后终态漂移)', () => {
    const persisted = (status: 'completed' | 'failed' | 'stopped', clientId: string, toolUseId: string) =>
      baseMessage({
        clientId,
        role: 'tool_use',
        toolUseId,
        content: { toolName: 'Task', input: {} },
        agentMeta: { agentTaskStatus: status } as Message['agentMeta'],
      });
    const { completed } = listSessionTasks({
      messages: [
        persisted('stopped', 'c-stopped', 'toolu-stopped'),
        toolResult('r-stopped', 'toolu-stopped', '<tool_use_error>Interrupted</tool_use_error>'),
        persisted('completed', 'c-completed', 'toolu-completed'),
        toolResult('r-completed', 'toolu-completed', '<tool_use_error>transient</tool_use_error>'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });

    expect(completed.find((it) => it.toolUseId === 'toolu-stopped')?.status).toBe('stopped');
    expect(completed.find((it) => it.toolUseId === 'toolu-completed')?.status).toBe('completed');
  });

  it('无 update 且未 settled 时,持久化终态(仅写 agentTaskStatus、无 tool result)优先', () => {
    const persistedOnly = (status: 'completed' | 'failed' | 'stopped', clientId: string, toolUseId: string) =>
      baseMessage({
        clientId,
        role: 'tool_use',
        toolUseId,
        content: { toolName: 'Task', input: {} },
        agentMeta: { agentTaskStatus: status } as Message['agentMeta'],
      });
    const { completed } = listSessionTasks({
      messages: [
        persistedOnly('failed', 'c-fail', 'toolu-fail'),
        persistedOnly('stopped', 'c-stop', 'toolu-stop'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });

    expect(completed.find((it) => it.toolUseId === 'toolu-fail')?.status).toBe('failed');
    expect(completed.find((it) => it.toolUseId === 'toolu-stop')?.status).toBe('stopped');
  });

  it('历史 workflow(无 update):从结果文本「Task ID: xxx」提取 taskId(详情读 wf 文件用)', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-wf', 'Workflow'),
        toolResult(
          'r1',
          'toolu-wf',
          'Workflow launched in background. Task ID: w9gvjxzk1\nSummary: 回归 review',
        ),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ kind: 'workflow', taskId: 'w9gvjxzk1' });
  });

  it('历史 workflow:JSON 化结果里的 "taskId" 同样可提取;提不到时 taskId 缺省不误伤', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'tu-json', 'Workflow'),
        toolResult('r1', 'tu-json', '{"status":"async_launched","taskId":"abc123xyz"}'),
        toolUse('c2', 'tu-none', 'Workflow'),
        toolResult('r2', 'tu-none', '完成了,没有任何 id 线索。'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    const byToolUseId = (id: string) => completed.find((it) => it.toolUseId === id)!;
    expect(byToolUseId('tu-json').taskId).toBe('abc123xyz');
    expect(byToolUseId('tu-none').taskId).toBeUndefined();
  });

  it('无 toolUseId 的旧 Workflow:adjacency 命中的结果文本同样恢复 taskId(与 settled 判定同口径)', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', null, 'Workflow'),
        toolResult('r1', null, 'Workflow launched in background. Task ID: wf_legacy7'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      kind: 'workflow',
      status: 'completed',
      taskId: 'wf_legacy7',
    });
  });

  it('workflow 条目携带 resultPreview(保留换行、截断);非 workflow 不带', () => {
    const longTail = 'x'.repeat(3000);
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'tu-wf', 'Workflow'),
        toolResult('r1', 'tu-wf', `第一行结论\n第二行明细\n${longTail}`),
        toolUse('c2', 'tu-task', 'Task', { description: 'agent task' }),
        toolResult('r2', 'tu-task', 'agent result'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    const wf = completed.find((it) => it.toolUseId === 'tu-wf')!;
    expect(wf.resultPreview).toContain('第一行结论\n第二行明细');
    expect(wf.resultPreview!.length).toBeLessThanOrEqual(2000);
    expect(wf.resultPreview!.endsWith('…')).toBe(true);
    expect(completed.find((it) => it.toolUseId === 'tu-task')!.resultPreview).toBeUndefined();
  });

  it('提取出的 taskId 进去重别名:同 taskId 的孤儿 update 不再重复出行', () => {
    const orphan = makeUpdate({ taskId: 'w9gvjxzk1', taskType: 'local_workflow' });
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-wf', 'Workflow'),
        toolResult('r1', 'toolu-wf', 'Workflow launched in background. Task ID: w9gvjxzk1'),
      ],
      taskUpdates: new Map([['w9gvjxzk1', orphan]]),
      isSessionStreaming: true,
    });
    expect(running.length + completed.length).toBe(1);
  });

  it('Workflow toolCall → kind workflow,标题优先 update.workflowName', () => {
    const update = makeUpdate({
      taskId: 'wf-1',
      parentToolUseId: 'toolu-wf',
      taskType: 'local_workflow',
      workflowName: 'nightly-release',
      title: 'should not win',
    });
    const { running } = listSessionTasks({
      messages: [toolUse('c4', 'toolu-wf', 'Workflow')],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ kind: 'workflow', title: 'nightly-release' });
  });
});

describe('listSessionTasks 去重', () => {
  it('同一任务的 toolCall 与多 key 别名 update 只出一行(不再当孤儿补渲染)', () => {
    const update = makeUpdate({ taskId: 'task-1', parentToolUseId: 'toolu-1' });
    const { running, completed } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-1', 'Task', { description: 'd' })],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: true,
    });
    expect(running.length + completed.length).toBe(1);
  });

  it('重复 toolUseId 的 toolCall 只出一行(首行为准)', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-dup', 'Task', { description: 'first' }),
        toolUse('c2', 'toolu-dup', 'Task', { description: 'second' }),
      ],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running.length + completed.length).toBe(1);
    expect(running[0]?.title).toBe('first');
  });

  it('孤儿区内同一任务的多 key 别名只出一行', () => {
    const update = makeUpdate({ taskId: 'task-x', parentToolUseId: 'toolu-x' });
    const { running } = listSessionTasks({
      messages: [],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0].taskId).toBe('task-x');
  });
});

describe('listSessionTasks 孤儿 gating', () => {
  const orphan = makeUpdate({ taskId: 'orphan-1', title: 'Codex collab', provider: 'codex' });

  it('isSessionStreaming=true:孤儿 update 列出,orderIndex 排在消息之后', () => {
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-1', 'Task', { description: 'inline' })],
      taskUpdates: new Map([['orphan-1', orphan]]),
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(2);
    const orphanItem = running.find((it) => it.taskId === 'orphan-1');
    expect(orphanItem).toMatchObject({
      key: 'orphan-1',
      kind: 'agent',
      provider: 'codex',
      title: 'Codex collab',
    });
    expect(orphanItem!.orderIndex).toBeGreaterThan(running.find((it) => it.taskId !== 'orphan-1')!.orderIndex);
  });

  it('isSessionStreaming=false:终态孤儿是陈旧残留,不列出', () => {
    const doneOrphan = makeUpdate({ taskId: 'orphan-done', status: 'completed' });
    const { running, completed } = listSessionTasks({
      messages: [],
      taskUpdates: new Map([['orphan-done', doneOrphan]]),
      isSessionStreaming: false,
    });
    expect(running).toHaveLength(0);
    expect(completed).toHaveLength(0);
  });

  it('isSessionStreaming=false:running 孤儿仍列出(workflow 内部长命后台命令跨 turn 存活)', () => {
    const liveBash = makeUpdate({
      taskId: 'orphan-bash',
      taskType: 'local_bash',
      title: 'pnpm dev',
    });
    const { running } = listSessionTasks({
      messages: [],
      taskUpdates: new Map([['orphan-bash', liveBash]]),
      isSessionStreaming: false,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ taskId: 'orphan-bash', kind: 'bash' });
  });
});

describe('listSessionTasks 历史条目状态推导', () => {
  it('有 tool_result(toolUseId 命中)→ completed;没有且非流式 → stopped(死任务不转圈)', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-done', 'Task', { description: 'done task' }),
        assistant('a1'),
        toolUse('c2', 'toolu-open', 'Task', { description: 'open task' }),
        toolResult('r1', 'toolu-done'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(running).toHaveLength(0);
    expect(completed).toHaveLength(2);
    expect(completed.find((it) => it.title === 'done task')).toMatchObject({ status: 'completed' });
    expect(completed.find((it) => it.title === 'open task')).toMatchObject({ status: 'stopped' });
  });

  it('流式中无结果的行仍为 running(事件可能尚未到达)', () => {
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-open', 'Task', { description: 'open task' })],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ title: 'open task', status: 'running' });
  });

  it('旧数据 toolUseId 缺失:紧邻 tool_result 的 adjacency 兜底 → completed', () => {
    const { completed } = listSessionTasks({
      messages: [toolUse('c1', null, 'Task', { description: 'legacy' }), toolResult('r1', null)],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ title: 'legacy', status: 'completed', key: 'c1' });
  });

  it('标题链:无 update 时 description 优先,缺 description 回退 prompt 并截断', () => {
    const longPrompt = 'p'.repeat(200);
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-1', 'Task', { prompt: longPrompt })],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running[0].title).toHaveLength(96);
    expect(running[0].title.endsWith('…')).toBe(true);
  });

  it('ACP 子代理历史标题取 name,不被延迟写入的描述覆盖', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'acp-subagent-1', 'acp:subagent', { name: 'Counter', description: 'Count the rows' }),
        toolResult('r1', 'acp-subagent-1', 'Verified 42 by the child'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ provider: 'acp', title: 'Counter' });
  });

  it('ACP 子代理历史无 title 时标题回退到 description', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'acp-subagent-1', 'acp:subagent', { description: 'Count the rows' }),
        toolResult('r1', 'acp-subagent-1', 'Verified 42 by the child'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ provider: 'acp', title: 'Count the rows' });
  });

  it('ACP 子代理 live update 缺 title 时标题回退到 description', () => {
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'acp-subagent-1', 'acp:subagent', { description: 'Count the rows' })],
      taskUpdates: aliasedMap(makeUpdate({
        taskId: 'acp-subagent-1',
        provider: 'acp',
        status: 'running',
        description: 'Count the rows',
      })),
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ provider: 'acp', title: 'Count the rows' });
  });
});

describe('listSessionTasks 共用 subagent_runs 状态', () => {
  const receipt = 'Background agent launched (receipt wording the text matcher does not know)';

  it('durable running 让未知措辞的启动回执不再把运行中的 Agent 判成 completed', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-bg', 'Agent', { description: 'bg agent' }),
        toolResult('r1', 'toolu-bg', receipt),
      ],
      taskUpdates: aliasedMap(makeUpdate({ taskId: 'agent-1', parentToolUseId: 'toolu-bg' })),
      isSessionStreaming: false,
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu-bg', logicalAgentId: 'agent-1', status: 'running' },
      ]),
    });
    expect(completed).toHaveLength(0);
    expect(running[0]).toMatchObject({ title: 'bg agent', status: 'running' });
  });

  it('无 live update 的历史行采用 durable 终态,不再一律涂成 completed', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-bg', 'Agent', { description: 'bg agent' }),
        toolResult('r1', 'toolu-bg', receipt),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu-bg', status: 'failed' },
      ]),
    });
    expect(completed[0]).toMatchObject({ status: 'failed' });
  });

  it('调用滑出消息窗口的孤儿 update 同样采用 durable 终态,不再留在「运行中」', () => {
    const update = makeUpdate({ taskId: 'agent-1', parentToolUseId: 'toolu-gone' });
    const input = {
      messages: [],
      taskUpdates: aliasedMap(update),
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu-gone', status: 'failed' },
      ]),
    };
    expect(listSessionTasks({ ...input, isSessionStreaming: false })).toEqual({
      running: [],
      completed: [],
    });
    const live = listSessionTasks({ ...input, isSessionStreaming: true });
    expect(live.running).toHaveLength(0);
    expect(live.completed[0]).toMatchObject({ taskId: 'agent-1', status: 'failed' });
  });

  it('后台 Bash 孤儿不查 subagent_runs', () => {
    const update = makeUpdate({ taskId: 'bash-1', parentToolUseId: 'toolu-b', taskType: 'local_bash' });
    const { running } = listSessionTasks({
      messages: [],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: false,
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu-b', status: 'completed' },
      ]),
    });
    expect(running[0]).toMatchObject({ taskId: 'bash-1', status: 'running' });
  });
});

describe('listSessionTasks 后台 Bash', () => {
  it('does not list a rejected background launch as a completed command', () => {
    const messages = [
      toolUse('c1', 'toolu-1', 'Bash', { run_in_background: true, command: 'check' }),
      toolResult('r1', 'toolu-1', '<tool_use_error>Permission denied</tool_use_error>'),
    ];
    expect(listSessionTasks({ messages, taskUpdates: undefined, isSessionStreaming: false }))
      .toEqual({ running: [], completed: [] });
  });

  it('启动回执在任务更新缺少 taskType 时仍保持运行中', () => {
    const update = makeUpdate({ taskId: 'job-1', parentToolUseId: 'toolu-bg' });
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('call', 'toolu-bg', 'Bash', { command: 'sleep 300', run_in_background: true }),
        toolResult('receipt', 'toolu-bg', 'Command running in background with ID: job-1.'),
      ],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: true,
    });

    expect(running).toMatchObject([{ taskId: 'job-1', kind: 'bash', status: 'running' }]);
    expect(completed).toEqual([]);
  });

  it('历史 Bash 没有结果或任务更新时按停止收口', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('call', 'toolu-history', 'Bash', { command: 'sleep 300', run_in_background: true }),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });

    expect(running).toEqual([]);
    expect(completed).toMatchObject([{ kind: 'bash', status: 'stopped', toolUseId: 'toolu-history' }]);
  });

  it.each([true, false])('groups a Bash launch by its command lifecycle (streaming=%s)', (isSessionStreaming) => {
    const messages = [
      toolUse('call', 'toolu-bg', 'Bash', { command: 'echo started', run_in_background: true }),
      toolResult('receipt', 'toolu-bg', 'Command running in background with ID: job-1.'),
    ];
    for (const status of ['running', 'completed', 'failed', 'stopped'] as const) {
      const update = makeUpdate({ taskId: 'job-1', parentToolUseId: 'toolu-bg', taskType: 'local_bash', status });
      const lists = listSessionTasks({ messages, taskUpdates: aliasedMap(update), isSessionStreaming });
      const row = { taskId: 'job-1', kind: 'bash', toolUseId: 'toolu-bg', status };
      expect(lists.running).toMatchObject(status === 'running' ? [row] : []);
      expect(lists.completed).toMatchObject(status === 'running' ? [] : [row]);
    }
  });

  it('lists only launched background Bash calls while permission is pending for another command', () => {
    const messages = [
      toolUse('c1', 'toolu-1', 'Bash', { run_in_background: true, command: 'pnpm dev' }),
      toolUse('c2', 'toolu-2', 'Bash', {
        run_in_background: true,
        command: 'pnpm test:unit',
        description: 'Run unit tests',
      }),
    ];
    const taskUpdates = new Map<string, AgentTaskUpdate>();
    const read = () => listSessionTasks({ messages, taskUpdates, isSessionStreaming: true });
    expect(read()).toEqual({ running: [], completed: [] });
    taskUpdates.set('toolu-1', makeUpdate({ taskId: 'first', parentToolUseId: 'toolu-1', taskType: 'local_bash' }));
    expect(read()).toMatchObject({ running: [{ taskId: 'first' }], completed: [] });
    taskUpdates.set('toolu-2', makeUpdate({ taskId: 'second', parentToolUseId: 'toolu-2', taskType: 'local_bash' }));
    const { running } = read();
    expect(running).toHaveLength(2);
    expect(running[0]).toMatchObject({ kind: 'bash', title: 'pnpm dev', provider: 'claude-code' });
    expect(running[1]).toMatchObject({ kind: 'bash', title: 'Run unit tests' });
  });

  it('前台 Bash 与其他普通工具不进列表', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-1', 'Bash', { command: 'ls' }),
        toolUse('c2', 'toolu-2', 'Bash', { command: 'ls', run_in_background: false }),
        toolUse('c3', 'toolu-3', 'Read', { file_path: '/tmp/x' }),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(running).toHaveLength(0);
    expect(completed).toHaveLength(0);
  });
});

describe('listSessionTasks 本机执行器后台 Bash 回执归属', () => {
  const FIRST = 'bash_aaaa1111';
  const SECOND = 'bash_bbbb2222';
  const launch = (toolUseId: string) =>
    toolUse(`call-${toolUseId}`, toolUseId, 'Bash', { command: 'pnpm test', run_in_background: true });
  const receiptText = (taskId: string) =>
    `Command running in background with ID: ${taskId}. Output is being written to: /tmp/synthetic/${taskId}.output. Use BashOutput with this ID to read new output, and KillShell to stop it.`;
  const receipt = (toolUseId: string, taskId: string) =>
    toolResult(`receipt-${toolUseId}`, toolUseId, receiptText(taskId));
  const taskOnly = (taskId: string, status: AgentTaskUpdate['status'], extra: Partial<AgentTaskUpdate> = {}) =>
    makeUpdate({ taskId, status, taskType: 'local_bash', ...extra });
  const updatesOf = (...updates: AgentTaskUpdate[]) =>
    new Map(updates.map((update) => [update.taskId, update]));
  const rows = (
    messages: Message[],
    taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
    isSessionStreaming = false,
  ) => {
    const { running, completed } = listSessionTasks({ messages, taskUpdates, isSessionStreaming });
    return [...running, ...completed]
      .map((row) => [row.toolUseId ?? null, row.taskId ?? null, row.status])
      .sort((a, b) => String(a).localeCompare(String(b)));
  };

  it.each(
    (['running', 'failed', 'stopped', 'completed'] as const).flatMap((status) =>
      [true, false].map((streaming) => [status, streaming] as const)),
  )('taskId-only 更新按回执归到唯一一行 (%s, streaming=%s)', (status, streaming) => {
    expect(rows([launch('t1'), receipt('t1', FIRST)], updatesOf(taskOnly(FIRST, status)), streaming))
      .toEqual([['t1', FIRST, status]]);
  });

  it('同名命令交错启动且回执乱序时各归各的终态', () => {
    const messages = [launch('t1'), launch('t2'), receipt('t2', SECOND), receipt('t1', FIRST)];
    expect(rows(messages, updatesOf(taskOnly(SECOND, 'completed'), taskOnly(FIRST, 'stopped'))))
      .toEqual([['t1', FIRST, 'stopped'], ['t2', SECOND, 'completed']]);
  });

  it('终态早于回执时先保留独立任务,回执到达后再归属', () => {
    const updates = updatesOf(taskOnly(FIRST, 'failed'));
    expect(rows([launch('t1')], updates, true)).toEqual([[null, FIRST, 'failed']]);
    expect(rows([launch('t1'), receipt('t1', FIRST)], updates, true)).toEqual([['t1', FIRST, 'failed']]);
  });

  it('旧任务更新不会归给尚无回执或回执为其他 ID 的新启动', () => {
    const updates = updatesOf(taskOnly(FIRST, 'failed'));
    const old = [launch('t1'), receipt('t1', FIRST)];
    expect(rows([...old, launch('t2')], updates, true)).toEqual([['t1', FIRST, 'failed']]);
    expect(rows([...old, launch('t2'), receipt('t2', SECOND)], updates))
      .toEqual([['t1', FIRST, 'failed'], ['t2', null, 'completed']]);
  });

  it('旧回执没有更新时保持原样,也不认领新任务', () => {
    const messages = [launch('t1'), receipt('t1', FIRST)];
    expect(rows(messages, undefined)).toEqual([['t1', null, 'completed']]);
    expect(rows(messages, updatesOf(taskOnly(SECOND, 'failed')))).toEqual([['t1', null, 'completed']]);
  });

  it('同一任务 ID 出现在两次启动的回执里时不归属', () => {
    const messages = [launch('t1'), receipt('t1', FIRST), launch('t2'), receipt('t2', FIRST)];
    expect(rows(messages, updatesOf(taskOnly(FIRST, 'failed'))))
      .toEqual([['t1', null, 'completed'], ['t2', null, 'completed']]);
  });

  it('同一 toolUseId 对应两次启动或两个回执 ID 时不归属', () => {
    const updates = updatesOf(taskOnly(FIRST, 'failed'), taskOnly(SECOND, 'stopped'));
    const reused = [launch('t1'), receipt('t1', FIRST), { ...launch('t1'), clientId: 'call-again' }];
    expect(rows(reused, updates)).toEqual([['t1', null, 'completed']]);
    const conflicting = [launch('t1'), receipt('t1', FIRST), { ...receipt('t1', SECOND), clientId: 'receipt-again' }];
    expect(rows(conflicting, updates)).toEqual([['t1', null, 'completed']]);
  });

  it('toolUseId 直接对应的更新优先于回执', () => {
    const direct = makeUpdate({ taskId: 'job-1', parentToolUseId: 't1', taskType: 'local_bash', status: 'stopped' });
    const updates = new Map([...aliasedMap(direct), ...updatesOf(taskOnly(FIRST, 'failed'))]);
    expect(rows([launch('t1'), receipt('t1', FIRST)], updates)).toEqual([['t1', 'job-1', 'stopped']]);
  });

  it.each([
    ['引用的回执', `log: ${receiptText(FIRST)}`, taskOnly(FIRST, 'failed')],
    ['其他 ID 格式', 'Command running in background with ID: job-1.', taskOnly('job-1', 'failed')],
    ['其他任务类型', receiptText(FIRST), taskOnly(FIRST, 'failed', { taskType: 'local_agent' })],
    ['已有其他归属', receiptText(FIRST), taskOnly(FIRST, 'failed', { parentToolUseId: 't9' })],
  ])('%s 不作为归属依据', (_label, content, update) => {
    expect(rows([launch('t1'), toolResult('r1', 't1', content)], updatesOf(update)))
      .toEqual([['t1', null, 'completed']]);
  });
});

describe('listSessionTasks 分区排序', () => {
  it('running 按出现顺序升序;failed/stopped/completed 全进 completed 区', () => {
    const failed = makeUpdate({ taskId: 't-f', parentToolUseId: 'tu-f', status: 'failed' });
    const stopped = makeUpdate({ taskId: 't-s', parentToolUseId: 'tu-s', status: 'stopped' });
    const map = new Map<string, AgentTaskUpdate>([
      ...aliasedMap(failed),
      ...aliasedMap(stopped),
    ]);
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'tu-a', 'Task', { description: 'first running' }),
        toolUse('c2', 'tu-f', 'Task', { description: 'failed one' }),
        toolUse('c3', 'tu-s', 'Task', { description: 'stopped one' }),
        toolUse('c4', 'tu-b', 'Task', { description: 'second running' }),
      ],
      taskUpdates: map,
      isSessionStreaming: true,
    });
    expect(running.map((it) => it.title)).toEqual(['first running', 'second running']);
    expect(completed.map((it) => it.status).sort()).toEqual(['failed', 'stopped']);
  });

  it('completed 按 update.updatedAt 倒序;缺 updatedAt 的历史条目排后、组内 orderIndex 倒序', () => {
    const older = makeUpdate({
      taskId: 't-old',
      parentToolUseId: 'tu-old',
      status: 'completed',
      updatedAt: '2026-07-27T01:00:00.000Z',
    });
    const newer = makeUpdate({
      taskId: 't-new',
      parentToolUseId: 'tu-new',
      status: 'completed',
      updatedAt: '2026-07-27T02:00:00.000Z',
    });
    const map = new Map<string, AgentTaskUpdate>([
      ...aliasedMap(older),
      ...aliasedMap(newer),
    ]);
    const { completed } = listSessionTasks({
      messages: [
        toolUse('h1', 'tu-h1', 'Task', { description: 'history early' }),
        toolResult('r1', 'tu-h1'),
        toolUse('h2', 'tu-h2', 'Task', { description: 'history late' }),
        toolResult('r2', 'tu-h2'),
        toolUse('c1', 'tu-old', 'Task', { description: 'older live' }),
        toolUse('c2', 'tu-new', 'Task', { description: 'newer live' }),
      ],
      taskUpdates: map,
      isSessionStreaming: false,
    });
    expect(completed.map((it) => it.taskId ?? it.toolUseId)).toEqual([
      't-new',
      't-old',
      'tu-h2',
      'tu-h1',
    ]);
  });
});

describe('listSessionTasks 未知 taskType', () => {
  it("词表外 taskType → kind 'other',不隐藏(toolCall 配对与孤儿两条路径)", () => {
    const paired = makeUpdate({
      taskId: 't-1',
      parentToolUseId: 'tu-1',
      taskType: 'local_mystery',
      title: 'paired mystery',
    });
    const orphan = makeUpdate({ taskId: 't-2', taskType: 'local_mystery', title: 'orphan mystery' });
    const map = new Map<string, AgentTaskUpdate>([...aliasedMap(paired), ['t-2', orphan]]);
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'tu-1', 'Task')],
      taskUpdates: map,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(2);
    expect(running.map((it) => it.kind)).toEqual(['other', 'other']);
    expect(running.map((it) => it.title)).toEqual(['paired mystery', 'orphan mystery']);
  });

  it("既知 taskType 词表:local_agent/local_workflow/local_bash 映射 agent/workflow/bash", () => {
    const agent = makeUpdate({ taskId: 'a1', taskType: 'local_agent' });
    const wf = makeUpdate({ taskId: 'w1', taskType: 'local_workflow' });
    const bash = makeUpdate({ taskId: 'b1', taskType: 'local_bash' });
    const map = new Map<string, AgentTaskUpdate>([
      ['a1', agent],
      ['w1', wf],
      ['b1', bash],
    ]);
    const { running } = listSessionTasks({
      messages: [],
      taskUpdates: map,
      isSessionStreaming: true,
    });
    expect(running.map((it) => [it.taskId, it.kind])).toEqual([
      ['a1', 'agent'],
      ['w1', 'workflow'],
      ['b1', 'bash'],
    ]);
  });
});
