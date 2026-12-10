import { describe, expect, it } from 'vitest';

import { collectUnreadKeys } from '../components/chat/unreadCount';

const msg = (clientId: string, role: string) => ({ clientId, role });
const countUnreadAdded = (args: Parameters<typeof collectUnreadKeys>[0]) =>
  collectUnreadKeys(args).keys.length;

describe('countUnreadAdded', () => {
  it('assistant 系统卡开启新回合，各自成键', () => {
    const { keys } = collectUnreadKeys({
      prevIds: new Set(['u1', 'a1']),
      messages: [
        msg('u1', 'user'),
        msg('a1', 'assistant'),
        msg('a2', 'assistant'),
        { clientId: 'card', role: 'assistant', systemCardType: 'review' },
        msg('a3', 'assistant'),
      ],
      nearBottom: false,
    });
    expect(keys).toEqual(['turn:u1', 'turn:card']);
  });

  it('补载出回合起点后，续接的回复撤销「起点未知」键而不是多算一条', () => {
    const tail = [msg('a1', 'assistant'), msg('a2', 'assistant')];
    const first = collectUnreadKeys({
      prevIds: new Set(['a1']),
      messages: tail,
      nearBottom: false,
    });
    expect(first).toEqual({ keys: ['turn:'], supersedes: [] });
    const loaded = [msg('u0', 'user'), ...tail, msg('a3', 'assistant')];
    expect(
      collectUnreadKeys({ prevIds: new Set(['a1', 'a2']), messages: loaded, nearBottom: false }),
    ).toEqual({ keys: ['turn:u0'], supersedes: ['turn:'] });
    expect(
      collectUnreadKeys({
        prevIds: new Set(['a1', 'u9', 'a9']),
        messages: [
          msg('a1', 'assistant'),
          msg('u9', 'user'),
          msg('a9', 'assistant'),
          msg('a10', 'assistant'),
        ],
        nearBottom: false,
      }),
    ).toEqual({ keys: ['turn:u9'], supersedes: [] });
    expect(
      collectUnreadKeys({
        prevIds: new Set(['a1']),
        messages: [msg('a1', 'assistant'), msg('u9', 'user'), msg('a9', 'assistant')],
        nearBottom: false,
      }).supersedes,
    ).toEqual([]);
  });

  it('同一回合的多段 assistant 输出只算一条，steer 不开启新回合', () => {
    const first = [msg('u1', 'user'), msg('a1', 'assistant'), msg('a2', 'assistant')];
    expect(
      collectUnreadKeys({ prevIds: new Set(['u1']), messages: first, nearBottom: false }).keys,
    ).toEqual(['turn:u1']);
    const second = [
      ...first,
      { clientId: 's1', role: 'user', delivery: 'steer' },
      msg('a3', 'assistant'),
      msg('q1', 'ask_user'),
      msg('u2', 'user'),
      msg('a4', 'assistant'),
    ];
    expect(
      collectUnreadKeys({
        prevIds: new Set(first.map((m) => m.clientId)),
        messages: second,
        nearBottom: false,
        isLocalUserSend: () => true,
      }).keys,
    ).toEqual(['turn:u1', 'q1', 'turn:u2']);
  });

  it('assistant / ask_user / plan_review 在离底时计数', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(),
        messages: [msg('a1', 'assistant'), msg('a2', 'ask_user'), msg('a3', 'plan_review')],
        nearBottom: false,
      }),
    ).toBe(3);
  });

  it('已见 clientId（流式 token 追加）不重复计数', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(['a1']),
        messages: [msg('a1', 'assistant'), msg('a2', 'assistant')],
        nearBottom: false,
      }),
    ).toBe(1);
  });

  it('贴底时不计数（auto-follow 接管）', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(),
        messages: [msg('a1', 'assistant'), msg('u1', 'user')],
        nearBottom: true,
        isLocalUserSend: () => false,
      }),
    ).toBe(0);
  });

  it('tool_use / tool_result 不计数', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(),
        messages: [msg('t1', 'tool_use'), msg('t2', 'tool_result')],
        nearBottom: false,
      }),
    ).toBe(0);
  });

  it('非本端发送的 user 消息计数，本端发送不计', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(['seen']),
        messages: [msg('seen', 'assistant'), msg('ext', 'user'), msg('local', 'user')],
        nearBottom: false,
        isLocalUserSend: (id) => id === 'local',
      }),
    ).toBe(1);
  });

  it('prevIds 为空（首渲染基线未建立）时 user 行不计数，assistant 行保持既有行为', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(),
        messages: [msg('u1', 'user'), msg('u2', 'user'), msg('a1', 'assistant')],
        nearBottom: false,
        isLocalUserSend: () => false,
      }),
    ).toBe(1);
  });

  it('isLocalUserSend 缺省时 user 不计数（既有行为）', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(),
        messages: [msg('u1', 'user')],
        nearBottom: false,
      }),
    ).toBe(0);
  });

  it('合成指令行（isSyntheticTrigger）不计数', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(['seen']),
        messages: [
          msg('seen', 'assistant'),
          { clientId: 'syn', role: 'user', isSyntheticTrigger: true },
          msg('ext', 'user'),
        ],
        nearBottom: false,
        isLocalUserSend: () => false,
      }),
    ).toBe(1);
  });

  it('分页 prepend 的历史行不计数，只有尾部追加才计', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(['m3', 'm4']),
        messages: [
          msg('h1', 'assistant'),
          msg('h2', 'user'),
          msg('m3', 'assistant'),
          msg('m4', 'user'),
        ],
        nearBottom: false,
        isLocalUserSend: () => false,
      }),
    ).toBe(0);

    expect(
      countUnreadAdded({
        prevIds: new Set(['m3']),
        messages: [msg('h1', 'assistant'), msg('m3', 'assistant'), msg('new', 'assistant')],
        nearBottom: false,
      }),
    ).toBe(1);
  });

  it('prevIds 里的消息一条都不在列表中（窗口整体重置）时不计数', () => {
    expect(
      countUnreadAdded({
        prevIds: new Set(['gone1', 'gone2']),
        messages: [msg('a1', 'assistant'), msg('u1', 'user')],
        nearBottom: false,
        isLocalUserSend: () => false,
      }),
    ).toBe(0);
  });
});

it('counts new result receipts in history, but not replayed receipts or paginated old cards', () => {
  const messages = [
    { clientId: 'older-result', role: 'assistant' },
    { clientId: 'anchor', role: 'assistant' },
    { clientId: 'user-input', role: 'user' },
    { clientId: 'result-1', role: 'assistant' },
    { clientId: 'hidden-wake', role: 'user', isSyntheticTrigger: true },
    { clientId: 'result-2', role: 'assistant' },
  ];
  expect(countUnreadAdded({ prevIds: new Set(['anchor']), messages, nearBottom: false })).toBe(2);
  expect(
    countUnreadAdded({
      prevIds: new Set(messages.map((message) => message.clientId)),
      messages,
      nearBottom: false,
    }),
  ).toBe(0);
});
