import { describe, it, expect } from 'vitest';
import { buildRenderItems, groupWorkRuns } from '../components/chat/MessageStream';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

const mkUser = (id: string, content = '深度调研下 Higgsfield AI'): ChatMessage => ({
  clientId: id,
  role: 'user',
  content,
});

const mkAssistant = (
  id: string,
  content: string,
  turnCompleted = false,
): ChatMessage => ({
  clientId: id,
  role: 'assistant',
  content,
  ...(turnCompleted ? { turnCompleted: true } : {}),
});

const mkThinking = (id: string, content = 'Thought'): ChatMessage => ({
  clientId: id,
  role: 'thinking',
  content,
});

const mkTool = (id: string, toolName = 'Bash', toolInput: unknown = { command: 'ls' }): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName,
  toolInput,
});

const mkResult = (id: string, toolUseId: string, content = 'ok'): ChatMessage => ({
  clientId: id,
  role: 'tool_result',
  content,
  toolUseId,
});

const mkTask = (id: string, title = 'Search:竞品对比与市场定位'): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName: 'Task',
  toolInput: { description: title, prompt: title },
});

const mkUpdate = (taskId: string, status: AgentTaskUpdate['status']): AgentTaskUpdate => ({
  provider: 'claude-code',
  taskId,
  status,
  title: 'Search:竞品对比与市场定位',
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:01:01.000Z',
});

type RenderItems = ReturnType<typeof groupWorkRuns>;

function findFlatAgentTask(items: RenderItems, clientId: string) {
  return items.find(
    (it) => it.type === 'agent_task' && it.toolCall?.clientId === clientId,
  );
}

function isFoldedIntoWorkGroup(items: RenderItems, clientId: string): boolean {
  const containsAgentTask = (item: RenderItems[number]): boolean => {
    if (item.type === 'agent_task') return item.toolCall?.clientId === clientId;
    return item.type === 'work_group' && item.children.some(containsAgentTask);
  };
  return items.some(
    (item) => item.type === 'work_group' && item.children.some(containsAgentTask),
  );
}

function workGroups(items: RenderItems) {
  return items.filter((it) => it.type === 'work_group');
}

function answeredTurnMessages(): ChatMessage[] {
  return [
    mkUser('u1'),
    mkThinking('th1'),
    mkAssistant('a1', '我先启动深度调研 skill 来做这件事。'),
    mkTool('b1', 'Bash'),
    mkResult('r1', 'tu-b1'),
    mkThinking('th2'),
    mkAssistant('a2', '调研主题足够明确,我直接启动深度调研工作流。'),
    mkTool('b2', 'Bash'),
    mkResult('r2', 'tu-b2'),
    mkTask('task1'),
    mkThinking('th3'),
    mkAssistant('a3', '深度调研工作流已在后台启动,你可以用 /workflows 实时看进度。'),
  ];
}

describe('运行中子 Agent — 已回答 turn(groupAnsweredTurnItems)', () => {
  it('A. status=running 的子 Agent 平铺可见,不进任何 work_group', () => {
    const messages = answeredTurnMessages();
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['tu-task1', mkUpdate('task1', 'running')],
    ]);

    const items = groupWorkRuns(buildRenderItems(messages, taskUpdates).items, false);

    expect(findFlatAgentTask(items, 'task1')).toBeDefined();
    expect(isFoldedIntoWorkGroup(items, 'task1')).toBe(false);
    expect(workGroups(items).length).toBeGreaterThan(0);
  });

  it('B. status=completed 的子 Agent 同样平铺可见（不折进 work_group），前后过程仍正常折叠', () => {
    const messages = answeredTurnMessages();
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['tu-task1', mkUpdate('task1', 'completed')],
    ]);

    const items = groupWorkRuns(buildRenderItems(messages, taskUpdates).items, false);

    expect(findFlatAgentTask(items, 'task1')).toBeDefined();
    expect(isFoldedIntoWorkGroup(items, 'task1')).toBe(false);
    expect(workGroups(items).length).toBeGreaterThan(0);
  });

  it('D. 连续终态子 Agent <= 3 平铺，> 3 聚合成 subagent_batch，running 始终留在批外', () => {
    const makeBatchTurn = (statuses: AgentTaskUpdate['status'][]) => {
      const messages: ChatMessage[] = [mkUser('u1')];
      const taskUpdates = new Map<string, AgentTaskUpdate>();
      statuses.forEach((status, index) => {
        const id = `t${index + 1}`;
        messages.push(mkTask(id, `Role ${index + 1}`));
        if (status !== 'running') {
          messages.push(mkResult(`r${index + 1}`, `tu-${id}`, `done ${index + 1}`));
        }
        taskUpdates.set(`tu-${id}`, {
          ...mkUpdate(id, status),
          title: `Role ${index + 1}`,
          createdAt: `2026-07-01T00:00:0${index}Z`,
          updatedAt: `2026-07-01T00:00:1${index}Z`,
        });
      });
      messages.push(mkAssistant('final', '汇总完成', true));
      return groupWorkRuns(buildRenderItems(messages, taskUpdates).items, false);
    };

    const three = makeBatchTurn(['completed', 'completed', 'completed']);
    expect(three.map((item) => item.type)).toEqual([
      'message',
      'agent_task',
      'agent_task',
      'agent_task',
      'message',
    ]);

    const four = makeBatchTurn(['completed', 'completed', 'completed', 'completed']);
    expect(four.map((item) => item.type)).toEqual(['message', 'subagent_batch', 'message']);
    expect(four[1]?.type === 'subagent_batch' && four[1].items).toHaveLength(4);

    const sixWithFailure = makeBatchTurn([
      'completed',
      'completed',
      'completed',
      'completed',
      'completed',
      'failed',
    ]);
    expect(sixWithFailure.map((item) => item.type)).toEqual([
      'message',
      'subagent_batch',
      'message',
    ]);
    expect(sixWithFailure[1]?.type === 'subagent_batch' && sixWithFailure[1].items).toHaveLength(6);

    const fourPlusRunning = makeBatchTurn([
      'completed',
      'completed',
      'completed',
      'completed',
      'running',
    ]);
    expect(fourPlusRunning.map((item) => item.type)).toEqual([
      'message',
      'subagent_batch',
      'agent_task',
      'message',
    ]);

    const allFailed = makeBatchTurn(['failed', 'failed', 'failed', 'failed']);
    expect(allFailed.map((item) => item.type)).toEqual([
      'message',
      'agent_task',
      'agent_task',
      'agent_task',
      'agent_task',
      'message',
    ]);
  });
});

describe('后台任务自动续跑 — 只有最后一次 seal 是收尾正文', () => {
  const formalSummary = [
    '## 改动总结',
    '',
    '- 实现了功能主体',
    '- 补了回归测试',
    '- 本地门禁通过',
  ].join('\n');

  it('交付正文形态的主任务总结不会被后台门禁完成后的补充回复顶进「已工作」', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '实现功能并跑完整门禁'),
      mkThinking('main-thinking'),
      mkTool('main-edit', 'Edit'),
      mkResult('main-edit-result', 'tu-main-edit'),
      mkAssistant('main-summary', formalSummary, true),
      mkTool('gate-check', 'Bash'),
      mkResult('gate-result', 'tu-gate-check', 'exit 0'),
      mkAssistant('gate-followup', '后台预跑的仓库级门禁已通过。', true),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, false);
    const topLevelMessages = items
      .filter((item) => item.type === 'message')
      .map((item) => item.message.clientId);

    expect(topLevelMessages).toEqual(['u1', 'main-summary', 'gate-followup']);
    expect(workGroups(items)).toHaveLength(2);
    expect(items.some(
      (item) => item.type === 'work_group' && item.children.some(
        (child) => child.type === 'message' && child.message.clientId === 'main-summary',
      ),
    )).toBe(false);
  });

  it('后台唤醒产生的中间短句 seal 折进同一个「已工作」,只留最后的总结', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '对比安卓和 iOS 的交互差异'),
      mkTool('survey', 'Bash'),
      mkResult('survey-result', 'tu-survey'),
      mkAssistant('wait', 'Four agents are still running. I\'ll hold here until they report back.', true),
      mkAssistant('wake-1', '伙伴部分先回来了。我先抽查它报的两条行为差异。'),
      mkTool('check-1', 'Bash'),
      mkResult('check-1-result', 'tu-check-1'),
      mkAssistant('verified-1', 'The host rejects it rather than truncating, so that finding holds.', true),
      mkAssistant('wake-2', '最后一部分也回来了。我再核对两条。'),
      mkTool('check-2', 'Bash'),
      mkResult('check-2-result', 'tu-check-2'),
      mkAssistant('final', formalSummary, true),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, false);
    const topLevelMessages = items
      .filter((item) => item.type === 'message')
      .map((item) => item.message.clientId);

    expect(topLevelMessages).toEqual(['u1', 'final']);
    expect(workGroups(items)).toHaveLength(1);
  });

  it('更早的交付正文 seal 仍留在组外', () => {
    const messages: ChatMessage[] = [
      mkUser('u1'),
      mkTool('work', 'Bash'),
      mkResult('work-result', 'tu-work'),
      mkAssistant('early-report', formalSummary, true),
      mkAssistant('short-wait', '还有一个子任务在跑。', true),
      mkTool('check', 'Bash'),
      mkResult('check-result', 'tu-check'),
      mkAssistant('final', '全部核对完毕。', true),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, false);
    const topLevelMessages = items
      .filter((item) => item.type === 'message')
      .map((item) => item.message.clientId);

    expect(topLevelMessages).toEqual(['u1', 'early-report', 'final']);
  });

  it('更早 seal 的引言与交付正文作为一段整体留在组外,不被拆开', () => {
    const messages: ChatMessage[] = [
      mkUser('u1'),
      mkTool('work', 'Bash'),
      mkResult('work-result', 'tu-work'),
      mkAssistant('intro', '先给结论。'),
      mkAssistant('report', formalSummary, true),
      mkTool('check', 'Bash'),
      mkResult('check-result', 'tu-check'),
      mkAssistant('final', '后台核对也通过了。', true),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, false);
    const topLevelMessages = items
      .filter((item) => item.type === 'message')
      .map((item) => item.message.clientId);

    expect(topLevelMessages).toEqual(['u1', 'intro', 'report', 'final']);
  });

  it('更早 seal 只带图片 / 文件附件和一句短说明时仍留在组外', () => {
    const messages: ChatMessage[] = [
      mkUser('u1'),
      mkTool('render', 'Bash'),
      mkResult('render-result', 'tu-render'),
      {
        ...mkAssistant('chart', '图表在这里。', true),
        images: [{ url: '/chart.png', mimeType: 'image/png', originalName: 'chart.png' }],
      },
      mkTool('check', 'Bash'),
      mkResult('check-result', 'tu-check'),
      mkAssistant('final', '后台核对也通过了。', true),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, false);
    const topLevelMessages = items
      .filter((item) => item.type === 'message')
      .map((item) => item.message.clientId);

    expect(topLevelMessages).toEqual(['u1', 'chart', 'final']);
  });

  it('同一 sealed SDK turn 的连续多段正式正文都留在组外', () => {
    const messages: ChatMessage[] = [
      mkUser('u1'),
      mkTool('work', 'Bash'),
      mkResult('work-result', 'tu-work'),
      mkAssistant('summary-part-1', '第一段正式总结'),
      mkAssistant('summary-part-2', '第二段正式总结', true),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, false);
    const topLevelMessages = items
      .filter((item) => item.type === 'message')
      .map((item) => item.message.clientId);
    expect(topLevelMessages).toEqual(['u1', 'summary-part-1', 'summary-part-2']);
  });

  it('现有 turnCostUsd 也能让已落库历史恢复 SDK turn 的 seal', () => {
    const messages: ChatMessage[] = [
      mkUser('u1'),
      mkTool('cost-work', 'Bash'),
      mkResult('cost-work-result', 'tu-cost-work'),
      { ...mkAssistant('cost-summary', '历史正式总结'), turnCostUsd: 1 },
      mkTool('cost-tool', 'Bash'),
      mkResult('cost-result', 'tu-cost-tool'),
      mkAssistant('trailing-progress', '未封口的尾部进度'),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, false);
    const topLevelMessages = items
      .filter((item) => item.type === 'message')
      .map((item) => item.message.clientId);
    expect(topLevelMessages).toEqual(['u1', 'cost-summary']);
  });

  it('无 turn seal 的旧历史继续只保留最后一条 assistant 回退', () => {
    const messages: ChatMessage[] = [
      mkUser('u1'),
      mkAssistant('legacy-summary', '旧版正式总结'),
      mkTool('legacy-tool', 'Bash'),
      mkResult('legacy-result', 'tu-legacy-tool'),
      mkAssistant('legacy-last', '旧版最后补充'),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, false);
    const topLevelMessages = items
      .filter((item) => item.type === 'message')
      .map((item) => item.message.clientId);
    expect(topLevelMessages).toEqual(['u1', 'legacy-last']);
  });
});

describe('运行中子 Agent — 流式尾 turn(groupLegacyWorkRuns)', () => {
  it('C. 中部的 running 子 Agent 平铺,不被 shouldCollapse 卷入', () => {
    const messages: ChatMessage[] = [
      mkUser('u1'),
      mkThinking('th1'),
      mkTool('b1', 'Bash'),
      mkResult('r1', 'tu-b1'),
      mkTask('task1'),
      mkTool('b2', 'Bash'),
      mkResult('r2', 'tu-b2'),
      mkAssistant('a1', '中间进展说明,子 Agent 仍在后台跑。'),
    ];
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['tu-task1', mkUpdate('task1', 'running')],
    ]);

    const items = groupWorkRuns(buildRenderItems(messages, taskUpdates).items, true);

    expect(findFlatAgentTask(items, 'task1')).toBeDefined();
    expect(isFoldedIntoWorkGroup(items, 'task1')).toBe(false);
  });
});

describe('未完成后台工具 — 活跃回合已出正文后仍标记 hasRunningTools', () => {
  it('仅在当前流式回合且存在未 settle 工具时标记 hasRunningTools，完成后与历史回合不标记', () => {
    const baseMessages: ChatMessage[] = [
      mkUser('u0', '上一轮问题'),
      mkTool('stale-old', 'Bash', { command: 'old-cmd' }),
      mkAssistant('a0', '上一轮已完成回答', true),
      mkUser('u1', '查一下 MacBook 16 状态'),
      mkThinking('th1'),
      mkTool('b1', 'Bash', { command: 'ls' }),
      mkResult('r1', 'tu-b1'),
      mkTool('bg', 'Bash', { command: 'grep -rn foo .' }),
      mkTool('b2', 'Bash', { command: 'git status' }),
      mkResult('r2', 'tu-b2'),
      mkAssistant('a1', '目前已经查清楚问题了。'),
    ];

    const streamingItems = groupWorkRuns(buildRenderItems(baseMessages).items, true);
    const groups = workGroups(streamingItems);
    expect(groups).toHaveLength(2);
    expect(groups[0].hasRunningTools).toBeUndefined();
    expect(groups[1].isStreaming).toBe(false);
    expect(groups[1].hasRunningTools).toBe(true);

    const settledItems = groupWorkRuns(
      buildRenderItems([...baseMessages, mkResult('r-bg', 'tu-bg', 'done')]).items,
      true,
    );
    expect(workGroups(settledItems)[1].hasRunningTools).toBeUndefined();

    const endedItems = groupWorkRuns(buildRenderItems(baseMessages).items, false);
    expect(workGroups(endedItems)[1].hasRunningTools).toBeUndefined();
  });

  it('多阶段 work-summary 折叠块向前传播嵌套阶段里仍在运行的后台工具', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '多阶段排查'),
      mkAssistant('a-draft', '我先搜一下代码。'),
      mkTool('bg', 'Bash', { command: 'grep -rn foo .' }),
      mkAssistant('a-mid', '再查一下日志。'),
      mkTool('b2', 'Bash', { command: 'tail -n 20 app.log' }),
      mkResult('r2', 'tu-b2'),
      mkAssistant('a-final', '结论如下。'),
    ];

    const items = groupWorkRuns(buildRenderItems(messages).items, true);
    const summary = workGroups(items)[0];
    expect(summary.key).toBe('work-summary-bg');
    expect(summary.openTail).toBe(0);
    expect(summary.hasRunningTools).toBe(true);
  });
});
