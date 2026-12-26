import { describe, it, expect } from 'vitest';
import {
  buildRenderItems,
  groupWorkRuns,
  insertForkOriginItem,
  simplifyBotRenderItems,
} from '../components/chat/MessageStream';
import { HISTORY_GAP_SPLIT_MS } from '../lib/historyGap';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { GhostCardSnapshot, GhostCardEntry } from '@/cindy-brain/ghostCardStore';

const mkUser = (id: string, createdAt: string, content = '重置中3秒就可以了。'): ChatMessage => ({
  clientId: id,
  role: 'user',
  content,
  createdAt,
});

const mkAssistant = (id: string, createdAt: string, content: string): ChatMessage => ({
  clientId: id,
  role: 'assistant',
  content,
  createdAt,
});

const mkThinking = (id: string, createdAt: string): ChatMessage => ({
  clientId: id,
  role: 'thinking',
  content: 'Thought',
  createdAt,
});

const mkTool = (id: string, createdAt: string): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName: 'Bash',
  toolInput: { command: 'ls' },
  createdAt,
});

const mkResult = (id: string, toolUseId: string, createdAt: string): ChatMessage => ({
  clientId: id,
  role: 'tool_result',
  content: 'ok',
  toolUseId,
  createdAt,
});

type RenderItems = ReturnType<typeof groupWorkRuns>;

function workGroups(items: RenderItems) {
  return items.filter((it) => it.type === 'work_group');
}

function groupContains(group: RenderItems[number], clientId: string): boolean {
  if (group.type !== 'work_group') return false;
  const hit = (item: RenderItems[number]): boolean => {
    if (item.type === 'tool_segment') return item.toolCalls.some((c) => c.clientId === clientId);
    if (item.type === 'message') return item.message.clientId === clientId;
    if (item.type === 'work_group') return item.children.some(hit);
    return false;
  };
  return group.children.some(hit);
}

describe('历史窗口空洞 — 跨空洞不合并工作组', () => {
  const gapMessages = (): ChatMessage[] => [
    mkUser('u1', '2026-07-23T16:28:30.000Z'),
    mkThinking('th1', '2026-07-23T16:29:04.000Z'),
    mkTool('t1', '2026-07-23T16:29:10.000Z'),
    mkResult('r1', 'tu-t1', '2026-07-23T16:29:20.000Z'),
    mkAssistant('a1', '2026-07-23T16:31:00.000Z', '可继续微调的旋钮:爆开半径、下坠幅度。'),
    mkThinking('th2', '2026-07-25T15:26:00.000Z'),
    mkTool('t2', '2026-07-25T15:27:00.000Z'),
    mkResult('r2', 'tu-t2', '2026-07-25T15:28:00.000Z'),
    mkAssistant('a2', '2026-07-25T15:29:33.000Z', 'PR #379 已合并。'),
  ];

  it('A1. 空洞两侧的动作落在不同工作组', () => {
    const { items } = buildRenderItems(gapMessages());
    const grouped = groupWorkRuns(items, false);
    const groups = workGroups(grouped);

    const beforeGap = groups.filter((g) => groupContains(g, 't1'));
    const afterGap = groups.filter((g) => groupContains(g, 't2'));

    expect(beforeGap).toHaveLength(1);
    expect(afterGap).toHaveLength(1);
    expect(beforeGap[0]).not.toBe(afterGap[0]);
    expect(groupContains(beforeGap[0], 't2')).toBe(false);
  });

  it.each([false, true])('伙伴投影保留空洞两侧的正文与独立工作组，active=%s', (streaming) => {
    const { items } = buildRenderItems(gapMessages());
    const projected = simplifyBotRenderItems(groupWorkRuns(items, streaming), streaming);
    const prose = projected.flatMap((item) => item.type === 'message' && item.message.role === 'assistant'
      ? [item.message.clientId] : []);
    expect(prose).toEqual(['a1', 'a2']);
    const groups = workGroups(projected);
    expect(groups.some((group) => groupContains(group, 't1'))).toBe(true);
    expect(groups.some((group) => groupContains(group, 't2'))).toBe(true);
    expect(groups.some((group) => groupContains(group, 't1') && groupContains(group, 't2'))).toBe(false);
    expect(projected.some(item => item.type === 'tool_segment')).toBe(false);
  });

  it('A2. 没有任何组谎报跨空洞时长(修复前是 2820m29s)', () => {
    const { items } = buildRenderItems(gapMessages());
    const grouped = groupWorkRuns(items, false);

    const durations = workGroups(grouped)
      .map((g) => (g.type === 'work_group' ? g.durationMs : undefined))
      .filter((d): d is number => d !== undefined);

    expect(durations.length).toBeGreaterThan(0);
    for (const d of durations) {
      expect(d).toBeLessThanOrEqual(HISTORY_GAP_SPLIT_MS);
    }
  });
});

describe('历史窗口空洞 — 段内部的空洞', () => {
  const toolToToolGap = (): ChatMessage[] => [
    mkUser('u1', '2026-07-23T16:28:30.000Z'),
    mkTool('t1', '2026-07-23T16:29:04.000Z'),
    mkResult('r1', 'tu-t1', '2026-07-23T16:29:20.000Z'),
    mkTool('t2', '2026-07-25T15:27:00.000Z'),
    mkResult('r2', 'tu-t2', '2026-07-25T15:28:00.000Z'),
    mkAssistant('a1', '2026-07-25T15:29:33.000Z', 'PR #379 已合并。'),
  ];

  it('A3. 段按空洞切开,两侧工具调用不在同一段,时长不谎报', () => {
    const { items } = buildRenderItems(toolToToolGap());

    const segments = items.filter((it) => it.type === 'tool_segment');
    const segWithT1 = segments.filter(
      (s) => s.type === 'tool_segment' && s.toolCalls.some((c) => c.clientId === 't1'),
    );
    const segWithT2 = segments.filter(
      (s) => s.type === 'tool_segment' && s.toolCalls.some((c) => c.clientId === 't2'),
    );
    expect(segWithT1).toHaveLength(1);
    expect(segWithT2).toHaveLength(1);
    expect(segWithT1[0]).not.toBe(segWithT2[0]);

    const grouped = groupWorkRuns(items, false);
    const durations = workGroups(grouped)
      .map((g) => (g.type === 'work_group' ? g.durationMs : undefined))
      .filter((d): d is number => d !== undefined);
    for (const d of durations) {
      expect(d).toBeLessThanOrEqual(HISTORY_GAP_SPLIT_MS);
    }
  });
});

describe('历史窗口空洞 — 长任务不被误判', () => {
  it('A4. 段内每次调用都在阈值内、整段却跨 1 小时时,后续 item 不被切开', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '跑一下 CI'),
      mkAssistant('a0', '2026-07-25T10:00:00.000Z', '我先把 CI 跑起来。'),
    ];
    for (let i = 0; i < 4; i++) {
      const at = new Date(Date.UTC(2026, 6, 25, 10, 0, 30) + i * 20 * 60_000).toISOString();
      const resultAt = new Date(Date.UTC(2026, 6, 25, 10, 1, 0) + i * 20 * 60_000).toISOString();
      messages.push(mkTool(`t${i}`, at), mkResult(`r${i}`, `tu-t${i}`, resultAt));
    }
    messages.push(mkAssistant('a1', '2026-07-25T11:01:30.000Z', 'CI 全绿。'));

    const { items } = buildRenderItems(messages);
    expect(items.filter((it) => it.type === 'tool_segment')).toHaveLength(1);

    const grouped = groupWorkRuns(items, false);
    const groups = workGroups(grouped);
    expect(groups).toHaveLength(1);
    expect(groupContains(groups[0], 'a0')).toBe(true);
    expect(groupContains(groups[0], 't0')).toBe(true);
    expect(groupContains(groups[0], 't3')).toBe(true);
    const projected = simplifyBotRenderItems(grouped, false);
    expect(projected.flatMap((item) => item.type === 'message' && item.message.role === 'assistant'
      ? [item.message.clientId] : [])).toEqual(['a1']);
    expect(workGroups(projected)).toEqual(groups);
  });
});

describe('历史窗口空洞 — 单次长工具', () => {
  it('A5. 一次跑 40 分钟的工具,其后的最终答复不被判成空洞', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '跑一下全量构建'),
      mkAssistant('a0', '2026-07-25T10:00:05.000Z', '我起一次全量构建。'),
      mkTool('t1', '2026-07-25T10:00:10.000Z'),
      mkResult('r1', 'tu-t1', '2026-07-25T10:40:10.000Z'),
      mkAssistant('a1', '2026-07-25T10:40:30.000Z', '构建通过。'),
    ];

    const { items } = buildRenderItems(messages);
    const grouped = groupWorkRuns(items, false);
    const groups = workGroups(grouped);

    expect(groups).toHaveLength(1);
    expect(groupContains(groups[0], 'a0')).toBe(true);
    expect(groupContains(groups[0], 't1')).toBe(true);
  });
});

describe('历史窗口空洞 — 长 thinking', () => {
  it('A6. 想了 40 分钟的 thinking 块之后紧跟的动作不被判成空洞', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '好好想一下这个设计'),
      {
        clientId: 'th1',
        role: 'thinking',
        content: 'Long deliberation',
        createdAt: '2026-07-25T10:00:05.000Z',
        thinkingDurationMs: 40 * 60_000,
      },
      mkTool('t1', '2026-07-25T10:40:15.000Z'),
      mkResult('r1', 'tu-t1', '2026-07-25T10:40:30.000Z'),
      mkAssistant('a1', '2026-07-25T10:41:00.000Z', '按这个方案做。'),
    ];

    const { items } = buildRenderItems(messages);
    const grouped = groupWorkRuns(items, false);
    const groups = workGroups(grouped);

    expect(groups).toHaveLength(1);
    expect(groupContains(groups[0], 'th1')).toBe(true);
    expect(groupContains(groups[0], 't1')).toBe(true);
  });
});

describe('历史窗口空洞 — 长 Agent/Task', () => {
  it('A7. 历史里跑了 40 分钟的 Task(无 live update)之后的最终答复不被判成空洞', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '派个子 Agent 去调研'),
      mkAssistant('a0', '2026-07-25T10:00:05.000Z', '我派一个子 Agent 去跑。'),
      {
        clientId: 'task1',
        role: 'tool_use',
        content: '',
        toolUseId: 'tu-task1',
        toolName: 'Task',
        toolInput: { description: '调研' },
        createdAt: '2026-07-25T10:00:10.000Z',
      },
      mkResult('r1', 'tu-task1', '2026-07-25T10:40:10.000Z'),
      mkAssistant('a1', '2026-07-25T10:40:40.000Z', '调研结果如下。'),
    ];

    const { items } = buildRenderItems(messages);
    expect(items.some((it) => it.type === 'agent_task')).toBe(true);

    const grouped = groupWorkRuns(items, false);
    const groups = workGroups(grouped);
    expect(groups).toHaveLength(1);
    expect(groupContains(groups[0], 'a0')).toBe(true);
  });
});

describe('历史窗口空洞 — 段内连续长任务', () => {
  it('A8. 上一条工具跑了 40 分钟、结果刚回就接下一次调用时,段不被切碎', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '连着跑两个长任务'),
      mkTool('t1', '2026-07-25T10:00:10.000Z'),
      mkResult('r1', 'tu-t1', '2026-07-25T10:40:10.000Z'),
      mkTool('t2', '2026-07-25T10:40:30.000Z'),
      mkResult('r2', 'tu-t2', '2026-07-25T10:40:50.000Z'),
      mkAssistant('a1', '2026-07-25T10:41:10.000Z', '两个都跑完了。'),
    ];

    const { items } = buildRenderItems(messages);
    const segments = items.filter((it) => it.type === 'tool_segment');
    expect(segments).toHaveLength(1);
    const seg = segments[0];
    expect(seg.type === 'tool_segment' && seg.toolCalls.map((c) => c.clientId)).toEqual([
      't1',
      't2',
    ]);
  });
});

describe('历史窗口空洞 — 并行任务乱序完成', () => {
  it('A9. 相邻的后一张卡先结束时,空洞锚点不被拉回更早的时刻', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '并行派两个子 Agent'),
      mkAssistant('a0', '2026-07-25T10:00:05.000Z', '我同时派两个。'),
      {
        clientId: 'task1',
        role: 'tool_use',
        content: '',
        toolUseId: 'tu-task1',
        toolName: 'Task',
        toolInput: { description: '慢的' },
        createdAt: '2026-07-25T10:00:10.000Z',
      },
      mkResult('r1', 'tu-task1', '2026-07-25T10:40:10.000Z'),
      {
        clientId: 'task2',
        role: 'tool_use',
        content: '',
        toolUseId: 'tu-task2',
        toolName: 'Task',
        toolInput: { description: '快的' },
        createdAt: '2026-07-25T10:00:20.000Z',
      },
      mkResult('r2', 'tu-task2', '2026-07-25T10:01:00.000Z'),
      mkAssistant('a1', '2026-07-25T10:40:40.000Z', '两个都回来了。'),
    ];

    const { items } = buildRenderItems(messages);
    const grouped = groupWorkRuns(items, false);
    const groups = workGroups(grouped);

    expect(groups).toHaveLength(1);
    expect(groupContains(groups[0], 'a0')).toBe(true);
  });
});

describe('历史窗口空洞 — 正常 turn 不受影响', () => {
  it('B. 间隔在阈值内的连续动作仍聚成一个工作组', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '提交 PR'),
      mkThinking('th1', '2026-07-25T10:00:05.000Z'),
      mkTool('t1', '2026-07-25T10:00:10.000Z'),
      mkResult('r1', 'tu-t1', '2026-07-25T10:00:20.000Z'),
      mkTool('t2', '2026-07-25T10:10:20.000Z'),
      mkResult('r2', 'tu-t2', '2026-07-25T10:10:30.000Z'),
      mkAssistant('a1', '2026-07-25T10:11:00.000Z', 'PR 已提交。'),
    ];

    const { items } = buildRenderItems(messages);
    const grouped = groupWorkRuns(items, false);
    const groups = workGroups(grouped);

    const holdingT1 = groups.filter((g) => groupContains(g, 't1'));
    expect(holdingT1).toHaveLength(1);
    expect(groupContains(holdingT1[0], 't2')).toBe(true);
    const segments = items.filter((it) => it.type === 'tool_segment');
    expect(segments).toHaveLength(1);
  });
});


const GHOST_TOOL = 'mcp__cindy__ghost_call';

const mkGhostCall = (id: string, createdAt: string): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName: GHOST_TOOL,
  toolInput: { ghost_id: 'cindy-art', tool: 'gen_image' },
  createdAt,
});

const mkGhostResult = (
  id: string,
  toolUseId: string,
  cardId: string,
  createdAt: string,
): ChatMessage => ({
  clientId: id,
  role: 'tool_result',
  content: JSON.stringify({ ok: true, xdt_card_id: cardId }),
  toolUseId,
  createdAt,
});

const ghostSnapshot = (cardIds: string[]): GhostCardSnapshot => ({
  version: 1,
  byCallId: new Map(
    cardIds.map((id) => [
      id,
      { status: 'ready', ghostId: 'cindy-art', html: '<p>card</p>', height: 240 } as GhostCardEntry,
    ]),
  ),
  liveCards: [],
});

const forkOrigin = {
  parentSessionId: 'parent-sess',
  forkedAtMessageId: 'msg-fork',
  forkedSessionCreatedAt: '2026-07-25T10:05:00.000Z',
} as unknown as Parameters<typeof insertForkOriginItem>[1];

describe('历史窗口空洞 — 被卡片取代的调用', () => {
  it('C1. 一次跑很久的供卡调用不被误判成空洞(结束时间算进 tool_result)', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '出个视频'),
      mkAssistant('a0', '2026-07-25T10:00:05.000Z', '我来生成。'),
      mkTool('t0', '2026-07-25T10:00:08.000Z'),
      mkResult('r0', 'tu-t0', '2026-07-25T10:00:09.000Z'),
      mkGhostCall('g1', '2026-07-25T10:00:10.000Z'),
      mkGhostResult('gr1', 'tu-g1', 'call-1', '2026-07-25T10:45:10.000Z'),
      mkTool('t9', '2026-07-25T10:45:20.000Z'),
      mkResult('r9', 'tu-t9', '2026-07-25T10:45:25.000Z'),
      mkAssistant('a1', '2026-07-25T10:45:40.000Z', '视频好了。'),
    ];

    const { items } = buildRenderItems(messages, undefined, ghostSnapshot(['call-1']));
    expect(items.some((it) => it.type === 'ghost_card')).toBe(true);

    const grouped = groupWorkRuns(items, false);
    const groups = workGroups(grouped);
    expect(groups.some((g) => groupContains(g, 'a0'))).toBe(true);
  });

  it('C2. 分叉之后生成的 ghost_card 渲染在分叉标记之下', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '继续'),
      mkGhostCall('g1', '2026-07-25T10:06:00.000Z'),
      mkGhostResult('gr1', 'tu-g1', 'call-1', '2026-07-25T10:06:30.000Z'),
      mkAssistant('a1', '2026-07-25T10:07:00.000Z', '好了。'),
    ];

    const { items } = buildRenderItems(messages, undefined, ghostSnapshot(['call-1']));
    const withMarker = insertForkOriginItem(items, forkOrigin);

    const markerIdx = withMarker.findIndex((it) => it.type === 'fork_origin');
    const cardIdx = withMarker.findIndex((it) => it.type === 'ghost_card');
    expect(markerIdx).toBeGreaterThanOrEqual(0);
    expect(cardIdx).toBeGreaterThanOrEqual(0);
    expect(markerIdx).toBeLessThan(cardIdx);
  });
});

describe('历史窗口空洞 — 被空洞收尾的组的时长', () => {
  it('D. 空洞前是一次长工具调用且后面没有正文时,时长取 tool_result 而不是发起时刻', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-23T16:00:00.000Z', '跑个长任务'),
      mkTool('t1', '2026-07-23T16:00:10.000Z'),
      mkResult('r1', 'tu-t1', '2026-07-23T16:40:10.000Z'),
      mkUser('u2', '2026-07-25T15:00:00.000Z', '继续'),
      mkAssistant('a2', '2026-07-25T15:00:30.000Z', '好。'),
    ];

    const { items } = buildRenderItems(messages);
    const grouped = groupWorkRuns(items, false);
    const group = workGroups(grouped).find((g) => groupContains(g, 't1'));
    expect(group?.type).toBe('work_group');
    const durationMs = group?.type === 'work_group' ? group.durationMs : undefined;
    expect(durationMs).toBe(40 * 60 * 1000 + 10 * 1000);
  });
});

describe('历史窗口空洞 — 并行工具乱序完成', () => {
  it('E. 段内锚点取所有调用结束时间的最大值,不只看紧邻的上一条', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-25T10:00:00.000Z', '并行跑两件事'),
      mkTool('tA', '2026-07-25T10:00:00.000Z'),
      mkTool('tB', '2026-07-25T10:00:30.000Z'),
      mkResult('rB', 'tu-tB', '2026-07-25T10:01:30.000Z'),
      mkTool('tC', '2026-07-25T10:40:30.000Z'),
      mkResult('rA', 'tu-tA', '2026-07-25T10:41:00.000Z'),
      mkResult('rC', 'tu-tC', '2026-07-25T10:41:30.000Z'),
      mkAssistant('a1', '2026-07-25T10:42:00.000Z', '都好了。'),
    ];

    const { items } = buildRenderItems(messages);
    const segments = items.filter((it) => it.type === 'tool_segment');
    expect(segments).toHaveLength(1);
    const seg = segments[0];
    expect(seg.type === 'tool_segment' && seg.toolCalls.map((c) => c.clientId)).toEqual([
      'tA',
      'tB',
      'tC',
    ]);
  });
});

describe('历史窗口空洞 — 被空洞收尾的组含长任务', () => {
  it('F. 组末尾是短子项、长任务在前时,时长取最大结束时间', () => {
    const messages: ChatMessage[] = [
      mkUser('u1', '2026-07-23T16:00:00.000Z', '跑个长构建'),
      {
        clientId: 'taskA',
        role: 'tool_use',
        content: '',
        toolUseId: 'tu-taskA',
        toolName: 'Bash',
        toolInput: { command: 'pnpm build' },
        createdAt: '2026-07-23T16:00:10.000Z',
      },
      mkThinking('th1', '2026-07-23T16:00:30.000Z'),
      mkResult('rA', 'tu-taskA', '2026-07-23T16:40:10.000Z'),
      mkUser('u2', '2026-07-25T15:00:00.000Z', '继续'),
      mkAssistant('a2', '2026-07-25T15:00:30.000Z', '好。'),
    ];

    const { items } = buildRenderItems(messages);
    const grouped = groupWorkRuns(items, false);
    const durations = workGroups(grouped)
      .map((g) => (g.type === 'work_group' ? g.durationMs : undefined))
      .filter((d): d is number => d !== undefined);

    expect(durations).toContain(40 * 60 * 1000 + 10 * 1000);
  });
});
