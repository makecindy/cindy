import { describe, it, expect } from 'vitest';
import { buildRenderItems, groupWorkRuns } from '../components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';

const T0 = Date.parse('2026-07-01T00:00:00.000Z');
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

const mkUser = (id: string, createdAt?: string): ChatMessage => ({
  clientId: id,
  role: 'user',
  content: '你觉得这个项目如何。',
  ...(createdAt ? { createdAt } : {}),
});

const mkAssistant = (id: string, content: string, createdAt?: string): ChatMessage => ({
  clientId: id,
  role: 'assistant',
  content,
  ...(createdAt ? { createdAt } : {}),
});

const mkThinking = (id: string, createdAt: string, thinkingDurationMs: number): ChatMessage => ({
  clientId: id,
  role: 'thinking',
  content: 'Reviewing the repository structure…',
  createdAt,
  thinkingDurationMs,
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
type WorkGroupItem = Extract<RenderItems[number], { type: 'work_group' }>;

function topLevelWorkGroups(items: RenderItems): WorkGroupItem[] {
  return items.filter((it): it is WorkGroupItem => it.type === 'work_group');
}

function innerWorkGroups(outer: WorkGroupItem): WorkGroupItem[] {
  return outer.children.filter((it): it is WorkGroupItem => it.type === 'work_group');
}

function answeredTurnMessages(): ChatMessage[] {
  return [
    mkUser('u1', iso(0)),
    mkThinking('th1', iso(5951), 109),
    mkAssistant('a1', '我先快速摸一下代码规模和质量证据,再给评价。', iso(6062)),
    mkTool('b1', iso(6500)),
    mkResult('r1', 'tu-b1', iso(7000)),
    mkAssistant('a2', '说下我的看法,老板。总体判断:这是个工程素养相当高的认真项目。', iso(29000)),
  ];
}

describe('「已工作」时长 — 已回答 turn 锚定上一边界', () => {
  it('纯 thinking 首段计入模型思考时间(6s,而非 111ms 的到达窗口)', () => {
    const items = groupWorkRuns(buildRenderItems(answeredTurnMessages()).items, false);

    const outers = topLevelWorkGroups(items);
    expect(outers).toHaveLength(1);
    const inners = innerWorkGroups(outers[0]);
    expect(inners.length).toBeGreaterThanOrEqual(2);

    expect(inners[0].durationMs).toBe(6062);
  });

  it('后续段从上一句正文起表,外层总表覆盖整轮,内层相加=外层', () => {
    const items = groupWorkRuns(buildRenderItems(answeredTurnMessages()).items, false);

    const outer = topLevelWorkGroups(items)[0];
    const inners = innerWorkGroups(outer);

    expect(inners[1].durationMs).toBe(29000 - 6062);
    expect(outer.durationMs).toBe(29000);
    const sum = inners.reduce((acc, g) => acc + (g.durationMs ?? 0), 0);
    expect(sum).toBe(outer.durationMs);
  });
});

describe('「正在工作…」活表 — 流式尾 turn 锚定上一边界', () => {
  it('startedAtMs 从用户消息起跳,而非段内 thinking 到达时刻', () => {
    const messages: ChatMessage[] = [mkUser('u1', iso(0)), mkThinking('th1', iso(5951), 109)];
    const items = groupWorkRuns(buildRenderItems(messages).items, true);

    const groups = topLevelWorkGroups(items);
    expect(groups).toHaveLength(1);
    expect(groups[0].isStreaming).toBe(true);
    expect(groups[0].startedAtMs).toBe(T0);
  });
});

describe('「已工作」时长 — 无上一边界时退回段内锚点', () => {
  it('窗口截断(无用户消息)时保持修复前行为', () => {
    const messages: ChatMessage[] = [
      mkThinking('th1', iso(5951), 109),
      mkAssistant('a1', '我先快速摸一下代码规模和质量证据,再给评价。', iso(6062)),
      mkTool('b1', iso(6500)),
      mkResult('r1', 'tu-b1', iso(7000)),
      mkAssistant('a2', '说下我的看法,老板。', iso(29000)),
    ];
    const items = groupWorkRuns(buildRenderItems(messages).items, false);

    const outer = topLevelWorkGroups(items)[0];
    const inners = innerWorkGroups(outer);
    expect(inners[0].durationMs).toBe(111);
  });
});
