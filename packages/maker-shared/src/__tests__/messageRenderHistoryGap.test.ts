import { describe, expect, it } from 'vitest';

import { HISTORY_GAP_SPLIT_MS } from '../historyGap.js';
import {
  buildMessageRenderItems,
  type MessageRenderItem,
  type MessageRenderNormalizedMessage,
  type MessageRenderSourceMessageLike,
} from '../messageRender.js';

type GapFixtureSource = MessageRenderSourceMessageLike & {
  id: string;
  clientId: string;
  content: unknown;
  createdAt: string;
};

type GapFixtureMessage = MessageRenderNormalizedMessage<GapFixtureSource>;

const BASE_MS = Date.parse('2026-07-31T06:00:00.000Z');

function at(minutes: number): string {
  return new Date(BASE_MS + minutes * 60_000).toISOString();
}

function message(
  kind: GapFixtureMessage['kind'],
  id: string,
  minutes: number,
  extra: { body?: string; content?: unknown; settledAt?: string } = {},
): GapFixtureMessage {
  const source: GapFixtureSource = {
    id,
    clientId: id,
    content: extra.content ?? 'text',
    createdAt: at(minutes),
  };
  return {
    key: id,
    source,
    kind,
    label: kind,
    body: extra.body ?? '',
    createdAt: source.createdAt,
    ...(extra.settledAt !== undefined ? { settledAt: extra.settledAt } : {}),
  };
}

function toolItem(id: string, minutes: number, settledAtMinutes?: number): GapFixtureMessage {
  return message('tool', id, minutes, {
    body: `Read(${id})`,
    content: { toolName: 'Read', input: {} },
    ...(settledAtMinutes !== undefined ? { settledAt: at(settledAtMinutes) } : {}),
  });
}

function thinkingItem(id: string, minutes: number, durationMs: number): GapFixtureMessage {
  return message('thinking', id, minutes, {
    body: 'thinking',
    content: { thinking: 'thinking', durationMs },
  });
}

function assistantItem(id: string, minutes: number, body: string): GapFixtureMessage {
  return message('assistant', id, minutes, { body });
}

function userItem(id: string, minutes: number, body: string): GapFixtureMessage {
  return message('user', id, minutes, { body });
}

function typesOf(items: readonly MessageRenderItem<GapFixtureMessage>[]): string[] {
  return items.map((item) => item.type);
}

function toolIdsOf(items: readonly MessageRenderItem<GapFixtureMessage>[]): string[][] {
  const out: string[][] = [];
  for (const item of items) {
    if (item.type !== 'work_group') continue;
    for (const child of item.children) {
      if (child.type !== 'tool_group') continue;
      out.push(child.tools.map((toolMessage) => toolMessage.source.id));
    }
  }
  return out;
}

function groupDurations(items: readonly MessageRenderItem<GapFixtureMessage>[]): (number | undefined)[] {
  return items
    .filter((item): item is Extract<MessageRenderItem<GapFixtureMessage>, { type: 'work_group' }> =>
      item.type === 'work_group')
    .map((group) => group.durationMs);
}

describe('工作组分组 — 历史窗口空洞', () => {
  it('跨空洞的动作切成两组，时长不再横跨空洞', () => {
    const items = buildMessageRenderItems<GapFixtureMessage>([
      toolItem('head-tool', 0, 0),
      thinkingItem('head-thinking', 1, 5_000),
      toolItem('tail-tool', 140, 140),
      assistantItem('tail-answer', 142, '最终回复'),
    ]);

    expect(typesOf(items)).toEqual(['work_group', 'work_group', 'message']);
    const durations = groupDurations(items);
    expect(durations).toHaveLength(2);
    for (const duration of durations) {
      expect(duration ?? 0).toBeLessThan(HISTORY_GAP_SPLIT_MS);
    }
  });

  it('空洞正好落在两次工具调用之间时，tool_group 也切开', () => {
    const items = buildMessageRenderItems<GapFixtureMessage>([
      toolItem('tool-a', 0, 0),
      toolItem('tool-b', 1, 1),
      toolItem('tool-c', 140, 140),
      assistantItem('answer', 141, '最终回复'),
    ]);

    expect(typesOf(items)).toEqual(['work_group', 'work_group', 'message']);
    expect(toolIdsOf(items)).toEqual([['tool-a', 'tool-b'], ['tool-c']]);
  });

  it('一次跑了 40 分钟的工具调用不算空洞（锚点取结果落库时刻）', () => {
    const items = buildMessageRenderItems<GapFixtureMessage>([
      toolItem('slow-tool', 0, 40),
      toolItem('next-tool', 41, 41),
      assistantItem('answer', 42, '最终回复'),
    ]);

    expect(typesOf(items)).toEqual(['work_group', 'message']);
  });

  it('想了 40 分钟的 thinking 块不算空洞（锚点加上时长）', () => {
    const items = buildMessageRenderItems<GapFixtureMessage>([
      thinkingItem('long-thinking', 0, 40 * 60_000),
      toolItem('after-thinking', 41, 41),
      assistantItem('answer', 42, '最终回复'),
    ]);

    expect(typesOf(items)).toEqual(['work_group', 'message']);
  });

  it('空洞前那一段的时长按动作结束时刻结算，不低报', () => {
    const items = buildMessageRenderItems<GapFixtureMessage>([
      toolItem('slow-tool', 0, 20),
      toolItem('tail-tool', 140, 140),
      assistantItem('answer', 141, '最终回复'),
    ]);

    expect(typesOf(items)).toEqual(['work_group', 'work_group', 'message']);
    const [headDuration] = groupDurations(items);
    expect(headDuration).toBe(20 * 60_000);
  });

  it('无 nextItem 时组时长取全体子项结束时刻的最大值，不是最后一个子项', () => {
    const items = buildMessageRenderItems<GapFixtureMessage>([
      thinkingItem('long-thinking', 0, 40 * 60_000),
      toolItem('quick-tool', 5, 7),
      toolItem('tail-tool', 140, 140),
      assistantItem('answer', 141, '最终回复'),
    ]);

    expect(typesOf(items)).toEqual(['work_group', 'work_group', 'message']);
    const [headDuration] = groupDurations(items);
    expect(headDuration).toBe(40 * 60_000);
  });

  it('缺 settledAt 的工具行按调用发起时刻算结束，空洞照常切开', () => {
    const items = buildMessageRenderItems<GapFixtureMessage>([
      toolItem('no-settled-tool', 0),
      toolItem('tail-tool', 140, 140),
      assistantItem('answer', 141, '最终回复'),
    ]);

    expect(typesOf(items)).toEqual(['work_group', 'work_group', 'message']);
  });

  it('窗口连续时分组不变（user 行照常是唯一边界）', () => {
    const items = buildMessageRenderItems<GapFixtureMessage>([
      userItem('user-1', 0, '第一问'),
      toolItem('tool-1', 1, 1),
      assistantItem('answer-1', 2, '第一答'),
      userItem('user-2', 3, '第二问'),
      toolItem('tool-2', 4, 4),
      assistantItem('answer-2', 5, '第二答'),
    ]);

    expect(typesOf(items)).toEqual([
      'message', 'work_group', 'message',
      'message', 'work_group', 'message',
    ]);
  });
});
