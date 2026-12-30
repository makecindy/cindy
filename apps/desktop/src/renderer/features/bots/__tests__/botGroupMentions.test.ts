import { canMentionBotGroupMember, chatGroupMentionRoster } from '@cindy/maker-shared/botGroupPresentation';
import { describe, expect, it } from 'vitest';
import {
  ambiguousBotGroupMentionLabels,
  botGroupMentionRanges,
  botGroupReplyMention,
  filterBotGroupMentionCandidates,
  findBotGroupMentionQuery,
  hasLeadingBotGroupMention,
  insertBotGroupMemberMention,
  insertBotGroupMention,
  prependBotGroupMention,
  resolveBotGroupMentions,
  retainBotGroupTrackedMentions,
  splitBotGroupMentionSegments,
  splitBotGroupRelaySteps,
  stripLeadingBotGroupMentions,
} from '../botGroupMentions';
import {
  continuableRoundEndId,
  mergeBotGroupMessages,
} from '../botGroupPresentation';
import type { BotGroupMessageView } from '../../../../shared/botGroupChat';

const members = [
  { botId: 'mimi', name: '咪咪' },
  { botId: 'xiaoman', name: '小满' },
  { botId: 'abu', name: '阿布' },
  { botId: 'ann', name: 'Ann' },
];

describe('resolveBotGroupMentions', () => {
  it('uses the visible organization name for candidate search and typed mentions', () => {
    const roster = chatGroupMentionRoster(['Alpha', 'Beta'].map(orgName => ({
      isSelf: orgName === 'Beta',
      name: 'Ann', botId: orgName, orgName, showOrgName: true, actorKind: 'human',
      status: 'active', avatar: '', avatarColor: '',
    })));
    const draft = '@Ann · Beta';
    const query = findBotGroupMentionQuery(draft, draft.length, roster);
    expect(query?.query).toBe('Ann · Beta');
    expect(filterBotGroupMentionCandidates(query!.query, roster).map(member => member.botId)).toEqual(['Beta']);
    const input = { members: roster, allLabels: [] };
    expect(resolveBotGroupMentions(draft, input).botIds).toEqual(['Beta']);
    expect(ambiguousBotGroupMentionLabels('@Ann', input)).toEqual(['Ann']);
    expect(resolveBotGroupMentions('@Ann', { ...input, members: roster.slice(1) }).botIds).toEqual(['Beta']);
  });

  it('keeps human and companion broadcasts separate, including a picked namesake', () => {
    const input = { members: [...members, { botId: 'namesake', name: '所有伙伴' }],
      allLabels: ['所有人'], allBotLabels: ['所有伙伴'] };
    expect(resolveBotGroupMentions('@所有伙伴 看下', input)).toEqual({ all: false, allBots: true, botIds: [] });
    expect(resolveBotGroupMentions('@所有人 @所有伙伴 @小满 看下', input))
      .toEqual({ all: true, allBots: true, botIds: ['xiaoman'] });
    const tracked = [{ botId: 'namesake', label: '所有伙伴', start: 0 }];
    const draft = '@所有伙伴 看下';
    const kept = retainBotGroupTrackedMentions(draft, `${draft}！`, { ...input, tracked });
    expect(resolveBotGroupMentions(`${draft}！`, { ...input, tracked: kept }))
      .toEqual({ all: false, botIds: ['namesake'] });
    expect(splitBotGroupRelaySteps('@所有伙伴 出方案，@小满 实现', input)).toBeNull();
  });

  it('re-derives mentions from the text, in the order they were mentioned', () => {
    expect(
      resolveBotGroupMentions('@阿布 看下天气，@小满帮我查余票', { members, allLabels: ['所有人'] }),
    ).toEqual({ all: false, botIds: ['abu', 'xiaoman'] });
  });

  it('recognizes @everyone and plain text without mentions', () => {
    expect(resolveBotGroupMentions('@所有人 周六去哪？', { members, allLabels: ['所有人'] })).toEqual({
      all: true,
      botIds: [],
    });
    expect(resolveBotGroupMentions('大家好', { members, allLabels: ['所有人'] })).toEqual({
      all: false,
      botIds: [],
    });
  });

  it('keeps word boundaries for Latin names and ignores e-mail addresses', () => {
    expect(resolveBotGroupMentions('@Anna hi', { members, allLabels: [] }).botIds).toEqual([]);
    expect(resolveBotGroupMentions('@Ann, hi', { members, allLabels: [] }).botIds).toEqual(['ann']);
    expect(resolveBotGroupMentions('mail ann@Ann.com', { members, allLabels: [] }).botIds).toEqual([]);
  });

  it('routes a picked owner-qualified name to only that companion and keeps short-name mentions', () => {
    const sameName = [
      { botId: 'chris-cindy', name: 'Cindy (Chris)', displayName: 'Cindy' },
      { botId: 'alex-cindy', name: 'Cindy (Alex Chen)', displayName: 'Cindy' },
    ];
    const picked = insertBotGroupMention('@Ci', { start: 0, end: 3 }, sameName[1].name);
    expect(resolveBotGroupMentions(picked.text, { members: sameName, allLabels: [] }).botIds).toEqual(['alex-cindy']);
    expect(resolveBotGroupMentions('@Cindy hi', { members: sameName.slice(0, 1), allLabels: [] }).botIds).toEqual(['chris-cindy']);
    const renamed = [{ ...sameName[0], name: '小辛 (Chris)', nickname: '小辛' }];
    expect(resolveBotGroupMentions('@小辛帮我看看', { members: renamed, allLabels: [] }).botIds).toEqual(['chris-cindy']);
    expect(resolveBotGroupMentions('@Cindy hi', { members: renamed, allLabels: [] }).botIds).toEqual([]);
  });

  it('names one identity per typed @: the full name wins over a short name, and a shared name names nobody', () => {
    const roster = [
      { botId: 'chris-cindy', name: 'Cindy (Chris)', displayName: 'Cindy' },
      { botId: 'group-cindy', name: 'Cindy', displayName: 'Cindy' },
      { botId: 'alex-cindy', name: 'Cindy (Alex Chen)', displayName: 'Cindy' },
    ];
    const input = { members: roster, allLabels: [] };
    expect(resolveBotGroupMentions('@Cindy 看下，@Cindy (Chris) 也看下', input).botIds).toEqual(['group-cindy', 'chris-cindy']);
    expect(ambiguousBotGroupMentionLabels('@Cindy 看下', input)).toEqual([]);
    const companions = { members: [roster[0]!, roster[2]!], allLabels: [] };
    expect(resolveBotGroupMentions('@Cindy 看下 @Cindy (Alex Chen)', companions).botIds).toEqual(['alex-cindy']);
    expect(ambiguousBotGroupMentionLabels('@Cindy 看下 @Cindy (Alex Chen)', companions)).toEqual(['Cindy']);
    expect(splitBotGroupRelaySteps('@Cindy 出方案', companions)).toBeNull();
    expect(splitBotGroupRelaySteps('@Cindy 出方案', input)).toEqual([{ botId: 'group-cindy', task: '出方案' }]);
    const tracked = [{ botId: 'chris-cindy', label: 'Cindy', start: 0 }];
    expect(resolveBotGroupMentions('@Cindy @Cindy', { ...companions, tracked }).botIds).toEqual(['chris-cindy']);
    expect(ambiguousBotGroupMentionLabels('@Cindy', { ...companions, tracked })).toEqual([]);
  });

  it('prefers the longest name and uses tracked picks only to split duplicates', () => {
    const duplicates = [
      { botId: 'a', name: '小满' },
      { botId: 'b', name: '小满' },
      { botId: 'c', name: '小满满' },
    ];
    expect(resolveBotGroupMentions('@小满满 在吗', { members: duplicates, allLabels: [] }).botIds).toEqual(['c']);
    expect(resolveBotGroupMentions('@小满 在吗', { members: duplicates, allLabels: [] }).botIds).toEqual([]);
    expect(
      resolveBotGroupMentions('@小满 在吗', {
        members: duplicates,
        allLabels: [],
        tracked: [{ botId: 'b', label: '小满', start: 0 }],
      }).botIds,
    ).toEqual(['b']);
  });
});

describe('stale explicit picks', () => {
  it('routes each same-name token independently and clears only the deleted picked occurrence', () => {
    const tracked = [{ botId: 'departed', label: 'Ann', start: 0 }];
    const input = { members: [{ botId: 'current', name: 'Ann' }], allLabels: [], tracked };
    expect(resolveBotGroupMentions('@Ann @Ann', input).botIds).toEqual(['departed', 'current']);
    const firstRemoved = retainBotGroupTrackedMentions('@Ann @Ann', '@Ann', { ...input, editStart: 0 });
    expect(firstRemoved).toEqual([]);
    expect(resolveBotGroupMentions('@Ann', { ...input, tracked: firstRemoved }).botIds).toEqual(['current']);
    const secondRemoved = retainBotGroupTrackedMentions('@Ann @Ann', '@Ann', { ...input, editStart: 4 });
    expect(secondRemoved).toEqual(tracked);
    expect(resolveBotGroupMentions('@Ann', { ...input, tracked: secondRemoved }).botIds).toEqual(['departed']);
    expect(retainBotGroupTrackedMentions('@Ann @Ann', '@Ann @Ann', { ...input, editStart: 0, editEnd: 4 })).toEqual([]);
  });

  it('moves a picked identity with edits before it and discards edits inside its token', () => {
    const input = { members: [], allLabels: [], tracked: [{ botId: 'departed', label: 'Ann', start: 3 }] };
    const shifted = retainBotGroupTrackedMentions('hi @Ann', 'hello @Ann', { ...input, editStart: 1 });
    expect(shifted).toEqual([{ botId: 'departed', label: 'Ann', start: 6 }]);
    expect(resolveBotGroupMentions('hello @Ann', { ...input, tracked: shifted }).botIds).toEqual(['departed']);
    expect(retainBotGroupTrackedMentions('hi @Ann', 'hi @Anna', { ...input, editStart: 7 })).toEqual([]);
    expect(retainBotGroupTrackedMentions('hi @Ann', 'hi @An', { ...input, editStart: 6 })).toEqual([]);
  });

  it('retains only picked labels that still form mention tokens after a text edit', () => {
    const tracked = [{ botId: 'departed', label: 'Ann', start: 0 }, { botId: 'picked', label: '小满', start: 11 }];
    const input = { members: [{ botId: 'longer', name: '小满满' }], allLabels: ['所有人'], tracked };
    const draft = '@Ann hello @小满';
    expect(retainBotGroupTrackedMentions(draft, draft, input)).toEqual(tracked);
    expect(retainBotGroupTrackedMentions(draft, '@所有人 @Anna ann@Ann.com @小满满', input)).toEqual([]);
    expect(retainBotGroupTrackedMentions(draft, '@Ann hello', input)).toEqual([tracked[0]]);
  });

  it('retains a selected target after roster removal rather than making it unaddressed or retargeting a namesake', () => {
    const tracked = [{ botId: 'departed', label: 'Ann', start: 0 }];
    for (const current of [[], [{ botId: 'namesake', name: 'Ann' }]]) {
      expect(resolveBotGroupMentions('@Ann hello', { members: current, allLabels: [], tracked })).toEqual({ all: false, botIds: ['departed'] });
    }
    expect(resolveBotGroupMentions('hello', { members: [], allLabels: [], tracked })).toEqual({ all: false, botIds: [] });
    expect(resolveBotGroupMentions('@Anna hello', { members: [], allLabels: [], tracked })).toEqual({ all: false, botIds: [] });
  });

  it('keeps a picked companion named like a 「所有人」 label through edits; typing the word still means everyone', () => {
    const allLabels = ['所有人', 'all', 'everyone'];
    for (const name of allLabels) {
      const members = [{ botId: 'namesake', name }, { botId: 'xiaoman', name: '小满' }];
      const tracked = [{ botId: 'namesake', label: name, start: 0 }];
      const draft = `@${name} 看下`;
      const input = { members, allLabels, tracked };
      expect(resolveBotGroupMentions(draft, input)).toEqual({ all: false, botIds: ['namesake'] });
      const edited = `${draft} @小满`;
      const kept = retainBotGroupTrackedMentions(draft, edited, { ...input, editStart: draft.length });
      expect(kept).toEqual(tracked);
      expect(resolveBotGroupMentions(edited, { ...input, tracked: kept })).toEqual({ all: false, botIds: ['namesake', 'xiaoman'] });
      const retyped = retainBotGroupTrackedMentions(draft, draft, { ...input, editStart: 0, editEnd: name.length + 1 });
      expect(retyped).toEqual([]);
      expect(resolveBotGroupMentions(draft, { ...input, tracked: retyped })).toEqual({ all: true, botIds: [] });
      expect(resolveBotGroupMentions(draft, { members: [], allLabels, tracked })).toEqual({ all: false, botIds: ['namesake'] });
    }
  });
});

describe('mention picker helpers', () => {
  it('finds the query typed right before the caret', () => {
    expect(findBotGroupMentionQuery('帮我查一下 @小', 8)).toEqual({ start: 6, query: '小' });
    expect(findBotGroupMentionQuery('帮我查@', 4)).toEqual({ start: 3, query: '' });
    expect(findBotGroupMentionQuery('@小满 帮我', 6)).toBeNull();
    expect(findBotGroupMentionQuery('ann@example', 11)).toBeNull();
  });

  it('filters candidates with prefix matches first', () => {
    const candidates = [{ name: 'Planner' }, { name: 'Ann' }, { name: 'Anna' }];
    expect(filterBotGroupMentionCandidates('an', candidates).map((item) => item.name)).toEqual([
      'Ann',
      'Anna',
      'Planner',
    ]);
    expect(filterBotGroupMentionCandidates('', candidates)).toHaveLength(3);
  });

  it('inserts the picked name with one trailing space', () => {
    expect(insertBotGroupMention('查余票 @小', { start: 4, end: 6 }, '小满')).toEqual({
      text: '查余票 @小满 ',
      caret: 8,
    });
    expect(insertBotGroupMention('@小 在吗', { start: 0, end: 2 }, '小满')).toEqual({
      text: '@小满 在吗',
      caret: 4,
    });
  });

  it('splits message text into mention chips', () => {
    expect(splitBotGroupMentionSegments('@小满 帮我查余票', ['小满', '所有人'])).toEqual([
      { text: '@小满', mention: true },
      { text: ' 帮我查余票', mention: false },
    ]);
  });
});

describe('splitBotGroupRelaySteps', () => {
  const split = (text: string) => splitBotGroupRelaySteps(text, { members, allLabels: ['所有人'] });

  it.each([
    ['one line per step', '@阿布 出方案\n@小满 按方案实现', [['abu', '出方案'], ['xiaoman', '按方案实现']]],
    ['punctuation and connectors', '做登录页：@阿布 出方案，然后 @小满 实现；最后 @咪咪 测一遍。',
      [['abu', '出方案'], ['xiaoman', '实现'], ['mimi', '测一遍']]],
    ['one teammate', '@Ann review the diff', [['ann', 'review the diff']]],
    ['a last step ending like a connector', '@阿布 出方案，then @Ann decide what to do next', [['abu', '出方案'], ['ann', 'decide what to do next']]],
    ['a word ending like a connector', '@Ann add context\n@阿布 实现', [['ann', 'add context'], ['abu', '实现']]],
  ] as const)('reads %s', (_label, text, expected) => {
    expect(split(text)).toEqual(expected.map(([botId, task]) => ({ botId, task })));
  });

  it.each([
    ['a mention inside a sentence', '@阿布 和 @小满 一起做登录页'],
    ['a step without a task', '@阿布，@小满 实现'],
    ['everyone', '@所有人 出方案，@小满 实现'],
    ['no mention', '做一个登录页'],
    ['an @ that is no longer a teammate', '@Old 出方案，@小满 实现，@阿布 测一遍'],
    ['an @ inside a task', '@小满 实现，@Old 测一遍'],
  ])('leaves %s to the organizer', (_label, text) => {
    expect(split(text)).toBeNull();
  });
});

function message(overrides: Partial<BotGroupMessageView>): BotGroupMessageView {
  return {
    id: 'm',
    sequence: 1,
    kind: 'message',
    authorKind: 'user',
    authorBotId: null,
    authorName: '',
    content: '',
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: 1,
    ...overrides,
  };
}

describe('group presentation', () => {
  it('offers 「继续讨论」 only on the newest round end of an idle, continuable round', () => {
    const messages = [
      message({ id: 'end-1', kind: 'round-end' }),
      message({ id: 'user-2' }),
      message({ id: 'end-2', kind: 'round-end' }),
    ];
    expect(continuableRoundEndId(messages, { status: 'idle', canContinue: true })).toBe('end-2');
    expect(continuableRoundEndId(messages, { status: 'idle', canContinue: false })).toBeNull();
    expect(continuableRoundEndId(messages, { status: 'running', canContinue: true })).toBeNull();
  });

  it('merges pages by sequence', () => {
    const merged = mergeBotGroupMessages(
      [message({ id: 'a', sequence: 1 }), message({ id: 'b', sequence: 2 })],
      [message({ id: 'b2', sequence: 2 }), message({ id: 'c', sequence: 3 })],
    );
    expect(merged.map((item) => item.id)).toEqual(['a', 'b2', 'c']);
  });
});

describe('insertBotGroupMemberMention and canMentionBotGroupMember', () => {
  it.each([
    { label: 'empty draft', text: '', selection: { start: 0, end: 0 }, expected: '@小满 ', caret: 4 },
    { label: 'append after CJK text', text: '帮我看下', selection: { start: 4, end: 4 }, expected: '帮我看下 @小满 ', caret: 9 },
    { label: 'append after Latin word', text: 'hello', selection: { start: 5, end: 5 }, expected: 'hello @小满 ', caret: 10 },
    { label: 'middle of draft before existing space', text: '请 看看', selection: { start: 1, end: 1 }, expected: '请 @小满 看看', caret: 6 },
    { label: 'middle of draft after existing space', text: '请 看看', selection: { start: 2, end: 2 }, expected: '请 @小满 看看', caret: 6 },
  ])('inserts with clean spacing for $label', ({ text, selection, expected, caret }) => {
    const result = insertBotGroupMemberMention(text, [], selection, members[1]);
    expect(result).toEqual({
      text: expected,
      caret,
      duplicated: false,
      tracked: [{ botId: 'xiaoman', label: '小满', start: expected.indexOf('@小满') }],
    });
  });

  it('dedupes an immediate repeat click on the same member while allowing sequential namesakes', () => {
    const namesakes = [
      { botId: 'cindy-1', name: 'Cindy' },
      { botId: 'cindy-2', name: 'Cindy' },
    ];
    const first = insertBotGroupMemberMention('', [], { start: 0, end: 0 }, namesakes[0])!;
    expect(first.text).toBe('@Cindy ');
    const repeat = insertBotGroupMemberMention(first.text, first.tracked, { start: first.caret, end: first.caret }, namesakes[0])!;
    expect(repeat.duplicated).toBe(true);
    expect(repeat.text).toBe('@Cindy ');

    const second = insertBotGroupMemberMention(first.text, first.tracked, { start: first.caret, end: first.caret }, namesakes[1])!;
    expect(second.duplicated).toBe(false);
    expect(second.text).toBe('@Cindy @Cindy ');
    expect(resolveBotGroupMentions(second.text, { members: namesakes, allLabels: [], tracked: second.tracked }).botIds)
      .toEqual(['cindy-1', 'cindy-2']);
    expect(ambiguousBotGroupMentionLabels(second.text, { members: namesakes, allLabels: [], tracked: second.tracked }))
      .toEqual([]);
  });

  it('keeps manual click mentions intact when a subsequent quote replaces only its automatic prefix', () => {
    const reply = botGroupReplyMention('', [], members[0])!;
    const manual = insertBotGroupMemberMention(reply.text, reply.tracked, { start: reply.caret, end: reply.caret }, members[1])!;
    expect(manual.text).toBe('@咪咪 @小满 ');
    const switched = botGroupReplyMention(manual.text, manual.tracked, members[2])!;
    expect(switched.text).toBe('@阿布 @小满 ');
    expect(resolveBotGroupMentions(switched.text, { members, allLabels: [], tracked: switched.tracked }).botIds)
      .toEqual(['abu', 'xiaoman']);
  });

  it.each([
    { label: 'active human', member: { botId: 'u1', name: 'Alice', actorKind: 'human' as const, isSelf: false, status: 'active' as const }, opts: {}, expected: true },
    { label: 'active buddy', member: { botId: 'b1', name: '小满', actorKind: 'bot' as const, status: 'active' as const }, opts: {}, expected: true },
    { label: 'enabled group Cindy', member: { botId: 'cindy', name: 'Cindy', actorKind: 'bot' as const, assistant: true, status: 'active' as const }, opts: { assistantEnabled: true }, expected: true },
    { label: 'disabled group Cindy', member: { botId: 'cindy', name: 'Cindy', actorKind: 'bot' as const, assistant: true, status: 'active' as const }, opts: { assistantEnabled: false }, expected: false },
    { label: 'self', member: { botId: 'me', name: 'Me', actorKind: 'human' as const, isSelf: true, status: 'active' as const }, opts: {}, expected: false },
    { label: 'paused member', member: { botId: 'b2', name: 'Paused', actorKind: 'bot' as const, status: 'paused' as const }, opts: {}, expected: false },
    { label: 'direct chat', member: { botId: 'u1', name: 'Alice', actorKind: 'human' as const, isSelf: false, status: 'active' as const }, opts: { direct: true }, expected: false },
    { label: 'read-only archived group', member: { botId: 'u1', name: 'Alice', actorKind: 'human' as const, isSelf: false, status: 'active' as const }, opts: { readOnly: true }, expected: false },
  ])('canMentionBotGroupMember returns $expected for $label', ({ member, opts, expected }) => {
    expect(canMentionBotGroupMember({ avatar: '', avatarColor: '', ...member }, opts)).toBe(expected);
  });
});

describe('prependBotGroupMention', () => {
  it.each([
    { label: '小满', text: '@小满 已修复', expected: '@小满 已修复', leading: true },
    { label: '小满', text: '@小满，已修复', expected: '@小满，已修复', leading: true },
    { label: '小满', text: '@小满: 已修复', expected: '@小满: 已修复', leading: true },
    { label: '小满', text: '@小满\n已修复', expected: '@小满\n已修复', leading: true },
    { label: '小满', text: '@小满', expected: '@小满', leading: true },
    { label: '小满', text: '＠小满 已修复', expected: '@小满 已修复', leading: true },
    { label: '小满', text: '  ＠小满，已修复，另见＠阿布', expected: '  @小满，已修复，另见＠阿布', leading: true },
    { label: '小满', text: '＠小满', expected: '@小满', leading: true },
    { label: '小满', text: '  @小满 已修复', expected: '  @小满 已修复', leading: true },
    { label: '小满', text: '@小满满 已修复', expected: '@小满 @小满满 已修复', leading: false },
    { label: '小满', text: '＠小满满 已修复', expected: '@小满 ＠小满满 已修复', leading: false },
    { label: 'Alice', text: '@Alice2 done', expected: '@Alice @Alice2 done', leading: false },
    { label: 'Alice', text: '@Alice_dev done', expected: '@Alice @Alice_dev done', leading: false },
    { label: 'Alice', text: '@Alice-Wu done', expected: '@Alice @Alice-Wu done', leading: false },
    { label: 'Alice', text: '@Alice.Smith done', expected: '@Alice @Alice.Smith done', leading: false },
    { label: 'scope', text: '@scope/pkg updated', expected: '@scope @scope/pkg updated', leading: false },
    { label: '小满', text: '已修复', expected: '@小满 已修复', leading: false },
    { label: '小满', text: '已修复，请 @小满 确认', expected: '@小满 已修复，请 @小满 确认', leading: false },
    { label: '  ', text: '已修复', expected: '已修复', leading: false },
  ])('handles "$text" for "$label"', ({ label, text, expected, leading }) => {
    expect(hasLeadingBotGroupMention(text, label)).toBe(leading);
    expect(prependBotGroupMention(text, label)).toBe(expected);
  });

  it('keeps the normalized leading mention recognizable by both display parsers', () => {
    const text = prependBotGroupMention('  ＠小满，已修复', '小满');
    expect(splitBotGroupMentionSegments(text, ['小满'])).toEqual([
      { text: '  ', mention: false },
      { text: '@小满', mention: true },
      { text: '，已修复', mention: false },
    ]);
    expect(botGroupMentionRanges(text, '小满')).toEqual([{ start: 2, end: 5 }]);
  });

  it.each([
    ['@Alice Smith 已修复', 'Alice Smith', '@Alice @Alice Smith 已修复'],
    ['＠Alice Smith 已修复', 'Alice Smith', '@Alice ＠Alice Smith 已修复'],
    ['@Alice · Org done', 'Alice · Org', '@Alice @Alice · Org done'],
    ['@Alice (Taylor) done', 'Alice (Taylor)', '@Alice @Alice (Taylor) done'],
    ['@Alice Smithy done', 'Alice Smith', '@Alice Smithy done'],
    ['@Alice done', 'Alice Smith', '@Alice done'],
  ])('compares the complete leading name in %s against %s', (text, other, expected) => {
    expect(prependBotGroupMention(text, 'Alice', [other])).toBe(expected);
  });
});

describe('full-width bot group mentions', () => {
  const input = { members, allLabels: ['所有人'] };
  const resolve = (text: string, override: Parameters<typeof resolveBotGroupMentions>[1] = input) =>
    resolveBotGroupMentions(text, override);

  it('matches half-width candidate queries, resolution, ambiguity, relay steps and stripped bodies', () => {
    expect(findBotGroupMentionQuery('＠小满', 3, members)).toEqual({ start: 0, query: '小满' });
    expect(findBotGroupMentionQuery('＠小满', 3, members)).toEqual(findBotGroupMentionQuery('@小满', 3, members));
    for (const [fullWidth, halfWidth] of [
      ['＠小满 帮我看下', '@小满 帮我看下'],
      ['＠小满，＠阿布 一起看', '@小满，@阿布 一起看'],
    ] as const) {
      expect(resolve(fullWidth)).toEqual(resolve(halfWidth));
      expect(stripLeadingBotGroupMentions(fullWidth, input)).toBe(stripLeadingBotGroupMentions(halfWidth, input));
    }
    expect(resolve('＠小满 帮我看下').botIds).toEqual(['xiaoman']);
    expect(resolve('＠小满，＠阿布 一起看').botIds).toEqual(['xiaoman', 'abu']);
    expect(stripLeadingBotGroupMentions('＠小满，＠阿布 一起看', input)).toBe('一起看');

    const namesakes = { ...input, members: [{ botId: 'a', name: '小满' }, { botId: 'b', name: '小满' }] };
    expect(ambiguousBotGroupMentionLabels('＠小满', namesakes)).toEqual(['小满']);
    expect(ambiguousBotGroupMentionLabels('＠小满', namesakes))
      .toEqual(ambiguousBotGroupMentionLabels('@小满', namesakes));
    expect(resolve('＠小满', namesakes)).toEqual({ all: false, botIds: [] });

    const relay = '＠小满 出方案，然后 ＠阿布 实现';
    expect(splitBotGroupRelaySteps(relay, input)).toEqual([
      { botId: 'xiaoman', task: '出方案' },
      { botId: 'abu', task: '实现' },
    ]);
    expect(splitBotGroupRelaySteps(relay, input))
      .toEqual(splitBotGroupRelaySteps('@小满 出方案，然后 @阿布 实现', input));

    expect(resolve('＠所有人 周六去哪？')).toEqual(resolve('@所有人 周六去哪？'));
    expect(resolve('＠所有人 周六去哪？')).toEqual({ all: true, botIds: [] });

    const picked = insertBotGroupMemberMention('＠小满', [], { start: 0, end: 3 }, members[1]);
    expect(picked?.text).toBe('@小满 ');
    expect(resolve(picked!.text, { ...input, tracked: picked!.tracked })).toEqual({ all: false, botIds: ['xiaoman'] });
  });

  it('suppresses full-width markers only in markdown link labels while preserving half-width behavior', () => {
    const link = '[＠小满](cindy://session/s1)';
    expect(resolve(`前缀 ${link} 后文`)).toEqual({ all: false, botIds: [] });
    expect(botGroupMentionRanges(link, '小满')).toEqual([]);
    const rawLink = '[@小满](cindy://session/s1)';
    expect(resolve(rawLink)).toEqual({ all: false, botIds: ['xiaoman'] });
    expect(botGroupMentionRanges(rawLink, '小满')).toEqual([{ start: 1, end: 4 }]);

    const mixed = '＠小满 看 [＠阿布](https://example.com) 和 ＠阿布';
    expect(botGroupMentionRanges(mixed, '小满')).toEqual([{ start: 0, end: 3 }]);
    expect(botGroupMentionRanges(mixed, '阿布')).toEqual([{ start: mixed.length - 3, end: mixed.length }]);
    const segments = splitBotGroupMentionSegments(mixed, ['小满', '阿布']);
    expect(segments.map(segment => segment.text).join('')).toBe(mixed);
    expect(segments.filter(segment => segment.mention).map(segment => segment.text)).toEqual(['＠小满', '＠阿布']);
  });

  it('keeps half-width picked and typed link-label mentions and ignores unpaired brackets', () => {
    const ming = { botId: 'x', name: '小明' };
    const mingInput = { members: [ming], allLabels: [] };
    const text = '[请 看](备注)';
    const inserted = insertBotGroupMemberMention(text, [], { start: 3, end: 3 }, ming);
    expect(inserted?.text).toBe('[请 @小明 看](备注)');
    expect(inserted?.tracked).toEqual([{ botId: 'x', label: '小明', start: 3 }]);
    const sent = inserted!.text;
    expect(resolve(sent, { ...mingInput, tracked: inserted!.tracked })).toEqual({ all: false, botIds: ['x'] });
    expect(retainBotGroupTrackedMentions(sent, sent, { ...mingInput, tracked: inserted!.tracked }))
      .toEqual(inserted!.tracked);
    expect(botGroupMentionRanges(sent, '小明')).toEqual([{ start: 3, end: 6 }]);
    expect(splitBotGroupMentionSegments(sent, ['小明']).filter(segment => segment.mention).map(segment => segment.text))
      .toEqual(['@小明']);

    const typed = '[@小明](链接)';
    const typedTracked = [{ botId: 'x', label: '小明', start: 1 }];
    expect(resolve(typed, mingInput)).toEqual({ all: false, botIds: ['x'] });
    expect(resolve(typed, { ...mingInput, tracked: typedTracked })).toEqual({ all: false, botIds: ['x'] });
    expect(retainBotGroupTrackedMentions(typed, typed, { ...mingInput, tracked: typedTracked })).toEqual(typedTracked);
    expect(botGroupMentionRanges(typed, '小明')).toEqual([{ start: 1, end: 4 }]);
    expect(resolve('[＠小明](链接)', mingInput)).toEqual({ all: false, botIds: [] });
    expect(botGroupMentionRanges('[＠小明](链接)', '小明')).toEqual([]);

    for (const marker of ['@', '＠']) {
      const unpaired = `[未闭合 ${marker}小明 [普通](url)`;
      expect(resolve(unpaired, mingInput)).toEqual({ all: false, botIds: ['x'] });
      expect(botGroupMentionRanges(unpaired, '小明')).toEqual([{ start: 5, end: 8 }]);
    }
  });

  it('keeps boundaries, code blocks and links aligned with half-width behavior without shifting full-width characters', () => {
    for (const [fullWidth, halfWidth] of [
      ['team＠company.example', 'team@company.example'],
      ['＠小满满 帮我看下', '@小满满 帮我看下'],
      ['`＠小满` 和 ``＠小满``', '`@小满` 和 ``@小满``'],
      ['```\n＠小满\n```', '```\n@小满\n```'],
      ['https://example.com/＠小满', 'https://example.com/@小满'],
    ] as const) {
      expect(resolve(fullWidth)).toEqual(resolve(halfWidth));
    }
    expect(resolve('team＠company.example').botIds).toEqual([]);
    expect(resolve('＠小满满 帮我看下').botIds).toEqual(['xiaoman']);
    expect(botGroupMentionRanges('＠小满满', '小满')).toEqual([{ start: 0, end: 3 }]);

    const text = 'hi ＠小满, ＠阿布!';
    expect(splitBotGroupMentionSegments(text, ['小满', '阿布'])).toEqual([
      { text: 'hi ', mention: false },
      { text: '＠小满', mention: true },
      { text: ', ', mention: false },
      { text: '＠阿布', mention: true },
      { text: '!', mention: false },
    ]);
    expect(botGroupMentionRanges(text, '小满')).toEqual([{ start: 3, end: 6 }]);
    expect(botGroupMentionRanges(text, '阿布')).toEqual([{ start: 8, end: 11 }]);
    expect(text.slice(3, 6)).toBe('＠小满');
    expect(text.slice(8, 11)).toBe('＠阿布');
  });

  it('handles escaped and nested brackets in markdown link labels', () => {
    const escapedClose = '[＠小满 \\] notes](https://example.com)';
    expect(resolve(escapedClose)).toEqual({ all: false, botIds: [] });
    expect(botGroupMentionRanges(escapedClose, '小满')).toEqual([]);
    expect(resolve('[＠小满 \\[](https://example.com)')).toEqual({ all: false, botIds: [] });
    expect(resolve('[＠小满 \\[草稿\\] 的会](https://example.com)')).toEqual({ all: false, botIds: [] });
    expect(resolve('[＠小满 [草稿] 的会](https://example.com)')).toEqual({ all: false, botIds: [] });
    expect(resolve('[＠小满 \\[1\\] [2]](https://example.com)')).toEqual({ all: false, botIds: [] });

    for (const count of [1, 2, 3, 4]) {
      const slashes = '\\'.repeat(count);
      const withNotes = `[＠小满 ${slashes}] notes](https://example.com)`;
      const immediate = `[＠小满 ${slashes}](https://example.com)`;
      const odd = count % 2 === 1;
      expect(resolve(withNotes)).toEqual({ all: false, botIds: odd ? [] : ['xiaoman'] });
      expect(botGroupMentionRanges(withNotes, '小满')).toEqual(odd ? [] : [{ start: 1, end: 4 }]);
      expect(resolve(immediate)).toEqual({ all: false, botIds: odd ? ['xiaoman'] : [] });
    }

    expect(resolve('[＠小满 的会](https://example.com')).toEqual({ all: false, botIds: ['xiaoman'] });
    expect(resolve('[＠小满 的会 https://example.com')).toEqual({ all: false, botIds: ['xiaoman'] });
    const afterLink = '[＠小满](https://example.com)＠阿布 看下';
    expect(resolve(afterLink)).toEqual({ all: false, botIds: ['abu'] });
    expect(botGroupMentionRanges(afterLink, '小满')).toEqual([]);
    expect(botGroupMentionRanges(afterLink, '阿布').map(({ start, end }) => afterLink.slice(start, end)))
      .toEqual(['＠阿布']);

    const halfWidth = '[@小满](https://example.com)';
    expect(resolve(halfWidth)).toEqual({ all: false, botIds: ['xiaoman'] });
    expect(botGroupMentionRanges(halfWidth, '小满').map(({ start, end }) => halfWidth.slice(start, end)))
      .toEqual(['@小满']);
    const fenced = '```\n＠小满\n```';
    expect(resolve(fenced)).toEqual(resolve(fenced.replace('＠', '@')));
    expect(resolve(fenced).botIds).toEqual(['xiaoman']);
  });

  it('handles escaped parentheses in destinations', () => {
    for (const text of [
      '[＠小满](https://example.com/a\\(b)',
      '[＠小满](https://example.com/a\\)b)',
      '[＠小满](https://example.com/a(b)c)',
    ]) {
      expect(resolve(text), text).toEqual({ all: false, botIds: [] });
      expect(botGroupMentionRanges(text, '小满'), text).toEqual([]);
    }
    expect(resolve('[@小满](https://example.com/a\\(b)')).toEqual({ all: false, botIds: ['xiaoman'] });
  });

  it('ignores full-width markers in link labels when splitting relay steps', () => {
    expect(splitBotGroupRelaySteps('@小满 检查 [＠小满 的会](cindy://session/s1)，然后 @阿布 实现', input)).toEqual([
      { botId: 'xiaoman', task: '检查 [＠小满 的会](cindy://session/s1)' },
      { botId: 'abu', task: '实现' },
    ]);
    expect(splitBotGroupRelaySteps('@小满 检查 [＠小满 \\] notes](https://example.com)，然后 @阿布 实现', input)).toEqual([
      { botId: 'xiaoman', task: '检查 [＠小满 \\] notes](https://example.com)' },
      { botId: 'abu', task: '实现' },
    ]);
    expect(splitBotGroupRelaySteps('@小满 检查 [@小满 的会](cindy://session/s1)，然后 @阿布 实现', input)).toBeNull();
  });

  it('keeps nested-bracket scanning linear as text length doubles', () => {
    const build = (pairs: number) => `${'['.repeat(pairs)}＠小满${']'.repeat(pairs)} [a](b)`;
    const half = build(1950);
    const full = build(3900);
    expect(full.length).toBe(7810);
    const info = { members, allLabels: [] };
    const measure = (text: string) => {
      resolveBotGroupMentions(text, info);
      let best = Number.POSITIVE_INFINITY;
      for (let sample = 0; sample < 9; sample += 1) {
        const startedAt = performance.now();
        for (let i = 0; i < 100; i += 1) resolveBotGroupMentions(text, info);
        best = Math.min(best, performance.now() - startedAt);
      }
      return best;
    };
    measure(half);
    measure(full);
    expect(resolveBotGroupMentions(full, info)).toEqual({ all: false, botIds: ['xiaoman'] });
    const halfTime = measure(half);
    const fullTime = measure(full);
    expect(fullTime).toBeLessThanOrEqual(halfTime * 3);
  });

  it('parses long text with many link labels and tracked mentions without rescanning per mention', () => {
    const link = '[＠小满 \\] notes](https://example.com) ';
    const count = 3000;
    const text = `${link.repeat(count)}尾文`;
    const tracked: Array<{ botId: string; label: string; start: number }> = [];
    for (let index = text.indexOf('＠小满'); index >= 0; index = text.indexOf('＠小满', index + 3)) {
      tracked.push({ botId: 'xiaoman', label: '小满', start: index });
    }
    const startedAt = performance.now();
    const mentions = resolveBotGroupMentions(text, { members, allLabels: [], tracked });
    const elapsedMs = performance.now() - startedAt;
    expect(mentions).toEqual({ all: false, botIds: [] });
    expect(elapsedMs).toBeLessThan(500);
  });
});
