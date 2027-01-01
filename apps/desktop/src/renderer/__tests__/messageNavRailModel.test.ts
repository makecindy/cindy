import { resolveUserDisplayText } from '@/components/chat/userMessageDisplayText';
import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '@/hooks/useCCAgentChat';
import {
  NAV_RAIL_ACTIVE_FUDGE_PX,
  NAV_RAIL_BACKFILL_MAX_ROUNDS,
  NAV_RAIL_BACKFILL_TARGET_ENTRIES,
  NAV_RAIL_EXCERPT_MAX_CHARS,
  NAV_RAIL_JUMP_TOP_OFFSET_PX,
  NAV_RAIL_MAX_HEIGHT_RATIO,
  NAV_RAIL_MAX_TICKS,
  NAV_RAIL_MIN_ENTRIES,
  NAV_RAIL_MIN_GUTTER_PX,
  NAV_RAIL_TICK_PITCH_PX,
  appendDroppedNavRailEntries,
  collectDroppedUnindexedNavRailEntries,
  collectPrevUserMessageTargets,
  deriveNavRailEntries,
  hasNavRailRoom,
  mergeNavRailEntries,
  normalizeExcerpt,
  pickActiveNavId,
  pickActiveNavIdFromMounted,
  pickScrubEdgeDirection,
  pickVisibleNavRange,
  pickVisibleNavRangeFromMounted,
  planNavRailScrollLayout,
  planNavRailTickProgress,
  planNavRailTickWidth,
  planNavRailWindow,
  prependOlderNavIndexPage,
  previousOwnNavIndex,
  promptPreviewLine,
  nearestOwnNavIndex,
  shouldBackfillForNavRail,
  shouldFetchFullNavIndex,
  stepNavRailWindow,
} from '@/components/chat/messageNavRailModel';
import { forwardNavRailWheel } from '@/components/chat/messageNavRailWheel';
import { placeAnsweredAskUserMessages } from '@/components/chat/askUserMessagePlacement';
import { mapServerMessages } from '@/lib/makerChatStore';

function msg(
  partial: Partial<ChatMessage> & { clientId: string; role: ChatMessage['role'] },
): ChatMessage {
  return { content: '', ...partial } as ChatMessage;
}

function ask(clientId: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return msg({ clientId, role: 'ask_user', askUserStatus: 'answered', askUserRequestId: clientId,
    askUserQuestions: [{ id: 'color', question: 'Which color?' }, { id: 'size', question: 'Which size?' }],
    askUserAnswers: { color: 'Blue' }, ...extra });
}

describe('goal verdict excerpts', () => {
  it('does not show the hidden goal verdict block in the navigation excerpt', () => {
    const entries = deriveNavRailEntries([
      msg({ clientId: 'prompt', role: 'user', content: 'Finish the task' }),
      msg({
        clientId: 'reply',
        role: 'assistant',
        content: 'Done.\n{"goal_status":"complete","reason":"ok"}',
      }),
    ]);
    expect(entries).toMatchObject([{ id: 'prompt', answerExcerpt: 'Done.' }]);
  });

  it('keeps an ordinary JSON reply in the navigation excerpt', () => {
    const entries = deriveNavRailEntries([
      msg({ clientId: 'prompt', role: 'user', content: 'Finish the task' }),
      msg({
        clientId: 'reply',
        role: 'assistant',
        content: 'Payload:\n{"name":"demo","count":2}',
      }),
    ]);
    expect(entries).toMatchObject([{
      id: 'prompt',
      answerExcerpt: 'Payload: {"name":"demo","count":2}',
    }]);
  });

});

describe('answered question navigation', () => {
  it('keeps a standalone IM guest card out of personal navigation without hiding legacy answers', () => {
    const entries = deriveNavRailEntries([
      ask('guest', { askUserAnsweredBy: { kind: 'im_guest' } }),
      ask('self', { askUserAnsweredBy: { kind: 'owner' } }),
      ask('legacy'),
    ]);
    expect(entries.map(entry => [entry.id, entry.preview, entry.isOwn])).toEqual([
      ['guest', 'Blue', false], ['self', 'Blue', true], ['legacy', 'Blue', true],
    ]);
    expect(entries.filter(entry => entry.isOwn).map(entry => entry.id)).toEqual(['self', 'legacy']);
  });

  it('shows answers in question order and attaches the assistant excerpt to the synchronous card', () => {
    const entries = deriveNavRailEntries([
      msg({ clientId: 'prompt', role: 'user', content: 'Start' }),
      msg({ clientId: 'before', role: 'assistant', content: 'Intro' }),
      ask('card', { askUserAnswers: { size: 'Large', color: 'Blue' } }),
      msg({ clientId: 'after', role: 'assistant', content: '**Done**' }),
    ]);
    expect(entries).toMatchObject([
      { id: 'prompt', preview: 'Start', answerExcerpt: 'Intro' },
      { id: 'card', preview: 'Blue · Large', isAnswer: true, isOwn: true, answerExcerpt: 'Done' },
    ]);
  });

  it('places an async card after its hidden reply and keeps navigation in scroll order', () => {
    const requestId = 'codex:thread:1';
    const card = ask('card', { askUserRequestId: requestId, createdAt: '2026-01-01T00:00:00Z' });
    const ordinary = msg({ clientId: 'ordinary', role: 'user', content: 'Another question' });
    const reply = msg({ clientId: `question-reply:answered:${requestId}:digest`, role: 'user', content: '', isSyntheticTrigger: true, createdAt: '2026-01-01T00:00:01Z' });
    const excerpt = msg({ clientId: 'after', role: 'assistant', content: 'Going with blue' });
    const messages = [card, ordinary, reply, excerpt];
    const ordered = placeAnsweredAskUserMessages(messages);
    expect(ordered).toEqual([ordinary, reply, { ...card, createdAt: reply.createdAt }, excerpt]);
    expect(placeAnsweredAskUserMessages(ordered)).toBe(ordered);
    expect(messages[0]).toBe(card);
    const entries = deriveNavRailEntries(ordered);
    expect(entries).toMatchObject([
      { id: 'ordinary', preview: 'Another question' },
      { id: 'card', preview: 'Blue', isAnswer: true, isOwn: true, answerExcerpt: 'Going with blue' },
    ]);
    expect(entries[0].answerExcerpt).toBeUndefined();
    expect(pickActiveNavId(entries.map((entry) => entry.id), 150, (index) => [40, 140][index])).toBe('card');
  });

  it.each(['visible queue', 'settled card plus visible queue', 'hidden queue', 'legacy steer', 'hidden steer'])(
    'keeps one answer for %s and preserves follow-ups', (scenario) => {
      const requestId = 'codex:thread:1';
      const visible = scenario === 'visible queue' || scenario === 'settled card plus visible queue';
      const synthetic = scenario.startsWith('hidden');
      const steered = scenario.endsWith('steer');
      const replyId = `question-reply:${synthetic ? 'answered:' : ''}${requestId}:digest`;
      const messages = [
        ask('card', { askUserRequestId: requestId, ...(scenario === 'visible queue' && { askUserStatus: 'expired' }) }),
        msg({ clientId: replyId, role: 'user', content: '> Which color?\n\nBlue',
          ...(synthetic && { isSyntheticTrigger: true }), ...(steered && { delivery: 'steer' }) }),
        msg({ clientId: 'after', role: 'assistant', content: 'Got it' }),
        msg({ clientId: `question-reply:followup:${requestId}:digest`, role: 'user', content: 'Also use navy' }),
      ];
      const entries = deriveNavRailEntries(placeAnsweredAskUserMessages(messages));
      expect(entries).toMatchObject([
        { id: visible ? replyId : 'card', preview: 'Blue', isOwn: true, isAnswer: true, answerExcerpt: 'Got it' },
        { id: `question-reply:followup:${requestId}:digest`, preview: 'Also use navy', isOwn: true },
      ]);
      expect(entries[1].isAnswer).toBeUndefined();
    },
  );

  it('keeps partial and image-only answers and filters by the recorded responder', () => {
    const entries = deriveNavRailEntries([
      ask('partial'),
      ask('image', { askUserAnswers: {}, askUserImages: [{ url: 'https://example.com/photo.png', mimeType: 'image/png', originalName: 'photo.png' }] }),
      ask('member', { askUserAnsweredBy: { kind: 'shared_member', displayName: 'Lin' } }),
      ask('skipped', { askUserAnswers: {}, askUserSkippedKeys: ['color', 'size'] }),
      ask('withdrawn', { askUserStatus: 'expired', askUserWithdrawalReason: 'No longer needed' }),
      ask('expired', { askUserStatus: 'expired' }),
      ask('pending', { askUserStatus: 'pending' }),
      ask('blank', { askUserAnswers: { color: ' ' } }),
    ]);
    expect(entries).toMatchObject([
      { id: 'partial', preview: 'Blue', isOwn: true },
      { id: 'image', preview: '', attachmentsOnly: 1, isOwn: true },
      { id: 'member', preview: 'Blue', isOwn: false, responderName: 'Lin' },
    ]);
    expect(entries.filter((entry) => entry.isOwn).map((entry) => entry.id)).toEqual(['partial', 'image']);
  });

  it('restores a saved image-only answer as an entry after reopening the conversation', () => {
    const [saved] = mapServerMessages([{
      id: 'row-image-answer', clientId: 'image-answer', sessionId: 'session', role: 'ask_user',
      content: {
        status: 'answered', questions: [{ id: 'place', question: 'Where?' }], answers: {},
        images: [{ url: 'https://example.com/photo.png', mimeType: 'image/png', originalName: 'photo.png' }],
      },
      createdAt: '2026-01-01T00:00:00Z', toolUseId: null, agentMeta: null,
    }]);
    expect(saved.askUserStatus).toBe('answered');
    expect(deriveNavRailEntries([saved])).toMatchObject([
      { id: 'image-answer', preview: '', attachmentsOnly: 1, isOwn: true, isAnswer: true },
    ]);
  });
});

describe('deriveNavRailEntries', () => {
  it('只收真实用户提问,跳过 assistant / tool / 合成行 / 系统卡', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 'a1', role: 'assistant', content: '回答' }),
      msg({ clientId: 't1', role: 'tool_use', content: '' }),
      msg({ clientId: 'u2', role: 'user', content: '第二问', isSyntheticTrigger: true }),
      msg({ clientId: 'u3', role: 'user', content: '', systemCardType: 'compact' }),
      msg({ clientId: 'u4', role: 'user', content: '第三问\n补充' }),
    ];
    const entries = deriveNavRailEntries(messages);
    expect(entries.map((e) => e.id)).toEqual(['u1', 'u4']);
    expect(entries[1].preview).toBe('第三问 补充');
  });

  it('按聊天来源判定本人，兼容只有设备或缺少发送人的旧 IM 消息', () => {
    const hook = { im: 'slack' };
    const remote = { deviceId: 'phone', platform: 'mobile' as const };
    const cases: [Partial<ChatMessage>, boolean][] = [
      [{}, true], [{ sourceDevice: remote }, true], [{ hookSource: hook }, true],
      [{ hookSource: { ...hook, origin: { sender: { isOwner: true } } },
        automationOrigin: { kind: 'scheduler', scheduleId: 'hook:slack' } }, true],
      [{ hookSource: { ...hook, origin: { sender: { isOwner: false } } } }, false],
      [{ sourcePlugin: { pluginId: 'relay' }, hookSource: hook }, false],
      [{ automationOrigin: { kind: 'session', senderBotId: 'bot' } }, false],
      [{ automationOrigin: { kind: 'session', groupRequest: { groupId: 'g', speakerId: 'teammate' } } }, false],
      [{ automationOrigin: { kind: 'session', senderBotId: 'bot', groupThread: { groupId: 'g', speakerId: 'member' } } }, false],
      [{ sharedAuthorName: 'Alex', sourceDevice: remote }, false],
      [{ content: '{"orcaSource":"lead","content":"Review"}' }, false],
    ];
    for (const [source, own] of cases) {
      const [entry] = deriveNavRailEntries([msg({ role: 'user', clientId: 'u', content: '问题', ...source })]);
      expect(entry.isOwn).toBe(own);
    }
  });

  it('本人合并非引用行并限制预览长度，其他来源仍只取第一行', () => {
    const content = '第一问  \n> 引用内容\n\n 第二问\t补充';
    const entries = deriveNavRailEntries([
      msg({ role: 'user', clientId: 'own', content }),
      msg({ role: 'user', clientId: 'guest', content, sharedAuthorName: 'guest' }),
      msg({ role: 'user', clientId: 'long', content: '长'.repeat(200) }),
    ]);
    expect(entries.map(e => e.preview)).toEqual(['第一问 第二问 补充', '第一问', '长'.repeat(160)]);
  });

  it('本人长提问的预览在 emoji 边界截断，不留下半个字符', () => {
    const prefix = '字'.repeat(159);
    const [entry] = deriveNavRailEntries([
      msg({ role: 'user', clientId: 'emoji', content: `${prefix}😀 后面的字` }),
    ]);
    expect(entry.preview).toBe(prefix);
  });

  it('空输入返回空数组', () => {
    expect(deriveNavRailEntries([])).toEqual([]);
  });

  it('排除默认折叠的定时自动化触发，并截断上一轮回答归属；保留 Hook、跨任务、Orca 与手动提问', () => {
    const entries = deriveNavRailEntries([
      msg({ clientId: 'u1', role: 'user', content: '手动提问' }),
      msg({ clientId: 'a1', role: 'assistant', content: '手动回答' }),
      msg({
        clientId: 'u2',
        role: 'user',
        content: '自动提问',
        automationOrigin: { kind: 'scheduler', scheduleId: 'schedule-1', scheduleName: 'PR 跟进' },
      }),
      msg({ clientId: 'a2', role: 'assistant', content: '自动巡检结果' }),
      msg({
        clientId: 'u2b',
        role: 'user',
        content: '脱敏自动提问',
        automationOrigin: { kind: 'scheduler' },
      }),
      msg({ clientId: 'a2b', role: 'assistant', content: '脱敏自动回答' }),
      msg({ clientId: 'u3', role: 'user', content: '普通提问', automationOrigin: undefined }),
      msg({
        clientId: 'u4',
        role: 'user',
        content: '任务发来',
        automationOrigin: { kind: 'session', senderSessionId: 'caller' },
      }),
      msg({
        clientId: 'u5',
        role: 'user',
        content: 'Slack 提问',
        automationOrigin: { kind: 'scheduler', scheduleId: 'hook:slack-1', scheduleName: 'Hook · Slack' },
      }),
      msg({
        clientId: 'u6',
        role: 'user',
        content: '旧版 IM 提问',
        hookSource: { im: 'slack' },
        automationOrigin: { kind: 'scheduler' },
      }),
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(['u1', 'u3', 'u4', 'u5', 'u6']);
    expect(entries[0].answerExcerpt).toBe('手动回答');
  });

  it('collectPrevUserMessageTargets 同步排除合成触发与折叠的定时自动化消息', () => {
    const { userMessageIds, previewById } = collectPrevUserMessageTargets([
      { type: 'message', message: msg({ clientId: 'u1', role: 'user', content: '手动提问' }) },
      { type: 'message', message: msg({ clientId: 'syn', role: 'user', content: '合成触发', isSyntheticTrigger: true }) },
      { type: 'message', message: msg({ clientId: 'auto-1', role: 'user', content: '定时巡检', automationOrigin: { kind: 'scheduler', scheduleId: 's1' } }) },
      { type: 'message', message: msg({ clientId: 'auto-2', role: 'user', content: '共享脱敏自动化', automationOrigin: { kind: 'scheduler' } }) },
      { type: 'message', message: msg({ clientId: 'hook', role: 'user', content: 'Slack 提问', automationOrigin: { kind: 'scheduler', scheduleId: 'hook:slack-1' } }) },
      { type: 'message', message: msg({ clientId: 'task', role: 'user', content: '跨任务提问', automationOrigin: { kind: 'session', senderSessionId: 'caller' } }) },
      { type: 'work_group' },
    ]);
    expect(userMessageIds).toEqual(['u1', 'hook', 'task']);
    expect(previewById.get('u1')).toBe('手动提问');
    expect(previewById.has('auto-1')).toBe(false);
    expect(previewById.has('auto-2')).toBe(false);
  });

  it('运行中插话(delivery=steer)不算新一轮,不产生刻度', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 's1', role: 'user', content: '插话:别用这个库', delivery: 'steer' }),
      msg({ clientId: 'a1', role: 'assistant', content: '继续回答第一问' }),
    ];
    const entries = deriveNavRailEntries(messages);
    expect(entries.map((e) => e.id)).toEqual(['u1']);
    expect(entries[0].answerExcerpt).toBe('继续回答第一问');
  });

  it('无文本也无附件的 user 消息(预览为空)不产生刻度', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '' }),
      msg({ clientId: 'u2', role: 'user', content: '   \n  ' }),
      msg({ clientId: 'u3', role: 'user', content: '真提问' }),
    ];
    expect(deriveNavRailEntries(messages).map((e) => e.id)).toEqual(['u3']);
  });

  it('纯附件提问:预览用顶层 images/files 字段的名字,不丢刻度', () => {
    const messages = [
      msg({
        clientId: 'u1',
        role: 'user',
        content: '',
        files: [{ name: '需求文档.pdf', path: '/tmp/需求文档.pdf' }],
      }),
    ];
    const entries = deriveNavRailEntries(messages);
    expect(entries).toHaveLength(1);
    expect(entries[0].preview).toBe('需求文档.pdf');
  });

  it('纯附件且取不到文件名(粘贴截图):保留刻度,记 attachmentsOnly 数量', () => {
    const messages = [
      msg({
        clientId: 'u1',
        role: 'user',
        content: '',
        images: [{ base64: 'xxxx', mimeType: 'image/png' }],
      }),
    ];
    const entries = deriveNavRailEntries(messages);
    expect(entries).toHaveLength(1);
    expect(entries[0].preview).toBe('');
    expect(entries[0].attachmentsOnly).toBe(1);
  });

  it('回答摘要取该轮最后一条非空 assistant 正文,跳过 thinking / tool 行', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 'th1', role: 'thinking', content: '推理过程' }),
      msg({ clientId: 't1', role: 'tool_use', content: '{"cmd":"ls"}' }),
      msg({ clientId: 'a1', role: 'assistant', content: '  我先看下\n项目结构  ' }),
      msg({ clientId: 'a2', role: 'assistant', content: '结论:入口在右键,不在 0 尺寸节点。' }),
      msg({ clientId: 'u2', role: 'user', content: '第二问(流式中,尚无回答)' }),
    ];
    const entries = deriveNavRailEntries(messages);
    expect(entries[0].answerExcerpt).toBe('结论:入口在右键,不在 0 尺寸节点。');
    expect(entries[1].answerExcerpt).toBeUndefined();
  });

  it('开工叙述会被同轮最终回答覆盖', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '这个点不到吧' }),
      msg({
        clientId: 'a1',
        role: 'assistant',
        content: '对，那个 0 尺寸节点不是给人点的，只是拿来锚菜单。我先核对它会不会一打开就被 Radix 关掉。',
      }),
      msg({
        clientId: 'a2',
        role: 'assistant',
        content: '对，那个 0 尺寸节点本身点不到。\n\n它不是入口。入口是定时器按钮的右键。',
      }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe(
      '对，那个 0 尺寸节点本身点不到。 它不是入口。入口是定时器按钮的右键。',
    );
  });

  it('已收尾的最终回答不会被后续开工叙述盖回去', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '这个点不到吧' }),
      msg({
        clientId: 'a1',
        role: 'assistant',
        content: '对，那个 0 尺寸节点本身点不到。入口是定时器按钮的右键。',
        turnCompleted: true,
      }),
      msg({
        clientId: 'a2',
        role: 'assistant',
        content: '我先核对展开态菜单会不会一打开就被关掉。',
      }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe(
      '对，那个 0 尺寸节点本身点不到。入口是定时器按钮的右键。',
    );
  });

  it('同轮后一条收尾正文覆盖前一条收尾正文', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '继续' }),
      msg({ clientId: 'a1', role: 'assistant', content: '先交了 PR。', turnCompleted: true }),
      msg({ clientId: 'a2', role: 'assistant', content: '菜单已经改到组头右键。', turnCompleted: true }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe('菜单已经改到组头右键。');
  });

  it('系统卡不占用回答摘要', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 'a1', role: 'assistant', content: '真正的回答', turnCompleted: true }),
      msg({
        clientId: 'a2',
        role: 'assistant',
        content: '本轮费用 $0.12',
        systemCardType: 'cost',
      }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe('真正的回答');
  });

  it('合成续跑之后的回答不再盖到上一根可见刻度', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '这个点不到吧' }),
      msg({
        clientId: 'a1',
        role: 'assistant',
        content: '对，那个 0 尺寸节点本身点不到。入口是定时器按钮的右键。',
        turnCompleted: true,
      }),
      msg({ clientId: 'syn', role: 'user', content: '继续', isSyntheticTrigger: true }),
      msg({
        clientId: 'a2',
        role: 'assistant',
        content: '续跑后的另一轮结论,不该出现在上一问预览里。',
        turnCompleted: true,
      }),
    ];
    const entries = deriveNavRailEntries(messages);
    expect(entries.map((e) => e.id)).toEqual(['u1']);
    expect(entries[0].answerExcerpt).toBe(
      '对，那个 0 尺寸节点本身点不到。入口是定时器按钮的右键。',
    );
  });

  it('提问之前的 assistant 消息不会挂到任何条目上', () => {
    const messages = [
      msg({ clientId: 'a0', role: 'assistant', content: '开场白' }),
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBeUndefined();
  });

  it('全空白的 assistant 正文不占用摘要名额,等真正非空正文', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 'a1', role: 'assistant', content: '   \n  ' }),
      msg({ clientId: 'a2', role: 'assistant', content: '真正的回答' }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe('真正的回答');
  });

  it('规范化后为空的尾条不冲掉已有有效摘要', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 'a1', role: 'assistant', content: '真正的回答' }),
      msg({ clientId: 'a2', role: 'assistant', content: '<!-- hidden -->\n`**`' }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe('真正的回答');
  });

  it('收尾正文规范化为空仍封轮,未收尾进度不能盖掉已有摘要', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({
        clientId: 'a1',
        role: 'assistant',
        content: '真正的回答',
        turnCompleted: true,
      }),
      msg({
        clientId: 'a2',
        role: 'assistant',
        content: '<!-- hidden -->',
        turnCompleted: true,
      }),
      msg({ clientId: 'a3', role: 'assistant', content: '我先核对下一处入口。' }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe('真正的回答');
  });

  it('空正文收尾标记仍封轮,未收尾进度不能盖掉已有摘要', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 'a1', role: 'assistant', content: '真正的回答' }),
      msg({ clientId: 'a2', role: 'assistant', content: '', turnCompleted: true }),
      msg({ clientId: 'a3', role: 'assistant', content: '我先核对下一处入口。' }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe('真正的回答');
  });

  it('封轮后的下一 SDK turn 在再次封轮时提交新摘要', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 'a1', role: 'assistant', content: '第一轮结论。', turnCompleted: true }),
      msg({ clientId: 'a2', role: 'assistant', content: '第二轮真正的结论。' }),
      msg({ clientId: 'a3', role: 'assistant', content: '', turnCompleted: true }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe('第二轮真正的结论。');
  });

  it('显式失败收尾不能靠费用把进度提交成最终摘要', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '第一问' }),
      msg({ clientId: 'a1', role: 'assistant', content: '成功结论。', turnCompleted: true }),
      msg({
        clientId: 'a2',
        role: 'assistant',
        content: '失败前的进度。',
        turnCompleted: false,
        turnCostUsd: 0.12,
      }),
    ];
    expect(deriveNavRailEntries(messages)[0].answerExcerpt).toBe('成功结论。');
  });

  it('hook 消息(带 userText):预览取干净原文,不取 content 里的 agent prompt', () => {
    const messages = [
      msg({
        clientId: 'u1',
        role: 'user',
        content: '<thread_context>群里的历史消息</thread_context>请根据以上上下文回复用户',
        hookSource: { im: 'feishu', userText: '帮我看下这个报错' },
      }),
    ];
    const entries = deriveNavRailEntries(messages);
    expect(entries).toHaveLength(1);
    expect(entries[0].preview).toBe('帮我看下这个报错');
  });

  it('hook 消息(过渡期,无 userText):预览剥掉 <thread_context> 块', () => {
    const messages = [
      msg({
        clientId: 'u1',
        role: 'user',
        content: '<thread_context>A: 早\nB: 早</thread_context>\n这个 bug 谁修一下',
        hookSource: { im: 'feishu' },
      }),
    ];
    expect(deriveNavRailEntries(messages)[0].preview).toBe('这个 bug 谁修一下');
  });

  it('Orca 通信行:预览取封装内的 content,不裸奔 JSON 原文', () => {
    const messages = [
      msg({
        clientId: 'u1',
        role: 'user',
        content: JSON.stringify({ orcaSource: 'lead', content: '任务:补齐单测覆盖' }),
      }),
    ];
    expect(deriveNavRailEntries(messages)[0].preview).toBe('任务:补齐单测覆盖');
  });

  it('正文恰好是 JSON 字面量的普通提问不受 Orca 解包影响', () => {
    const messages = [
      msg({ clientId: 'u1', role: 'user', content: '{"cmd":"build"}' }),
    ];
    expect(deriveNavRailEntries(messages)[0].preview).toBe('{"cmd":"build"}');
  });

  it('JSON 数组字面量提问不被二次解析,保留刻度与原文预览', () => {
    const messages = [msg({ clientId: 'u1', role: 'user', content: '[1,2,3]' })];
    const entries = deriveNavRailEntries(messages);
    expect(entries).toHaveLength(1);
    expect(entries[0].preview).toBe('[1,2,3]');
  });

  it('带 text 字段的 JSON 对象字面量提问显示原文,不被解成内层字段', () => {
    const content = '{"text":"内层不该被提出来"}';
    const messages = [msg({ clientId: 'u1', role: 'user', content })];
    expect(deriveNavRailEntries(messages)[0].preview).toBe(content);
  });

  it('hook 消息正文中间以 <thread_context> 开头的行不被误剥(^ 只锚串首)', () => {
    const messages = [
      msg({
        clientId: 'u1',
        role: 'user',
        content: '看看这段配置\n<thread_context>foo</thread_context>\n有什么问题',
        hookSource: { im: 'feishu' },
      }),
    ];
    expect(deriveNavRailEntries(messages)[0].preview).toBe('看看这段配置 <thread_context>foo</thread_context> 有什么问题');
  });
});

describe('own question navigation', () => {
  const entries = deriveNavRailEntries([true, false, false, false, true].map((own, index) =>
    msg({ role: 'user', clientId: String(index), content: '问题', ...(!own && { sharedAuthorName: 'Guest' }) })));
  it('吸附到最近本人刻度，等距取较早者；阅读位置仍取较早的本人轮次', () => {
    expect(entries.map((_, index) => nearestOwnNavIndex(entries, index))).toEqual([0, 0, 0, 4, 4]);
    expect(entries.map((_, index) => previousOwnNavIndex(entries, index))).toEqual([0, 0, 0, 0, 4]);
    expect(nearestOwnNavIndex(entries.slice(1, 4), 1)).toBe(-1);
  });
});

describe('promptPreviewLine', () => {
  it('composer 引用消息:剥标记行,优先取引用块之外用户自己的话', () => {
    const content = [
      '> <!-- cindy-composer-quote -->',
      '> 被引用的一段回答文字',
      '',
      '这个没必要吧,没必要就不要提了',
    ].join('\n');
    expect(promptPreviewLine(content)).toBe('这个没必要吧,没必要就不要提了');
  });

  it('全引用消息(没有自己的话):退回引用文字本身,去掉引用前缀', () => {
    const content = ['> <!-- cindy-composer-quote -->', '> 被引用的一段回答文字'].join('\n');
    expect(promptPreviewLine(content)).toBe('被引用的一段回答文字');
  });

  it('普通多行提问:取首个非空行', () => {
    expect(promptPreviewLine('\n第一行\n第二行')).toBe('第一行');
  });
});

describe('normalizeExcerpt', () => {
  it('压平换行与连续空白成单行', () => {
    expect(normalizeExcerpt('第一行\n\n  第二行\t结尾 ')).toBe('第一行 第二行 结尾');
  });

  it('剥常见 Markdown 标记:粗体 / 行内代码 / 标题 / 引用 / 列表符 / 链接', () => {
    expect(
      normalizeExcerpt(
        '## 结论\n**触发条件(现状)**:≥ **4 条**提问\n- 用 `onLoadMore` 补页\n> 引用行\n详见 [设计文档](https://example.com/spec)。',
      ),
    ).toBe('结论 触发条件(现状):≥ 4 条提问 用 onLoadMore 补页 引用行 详见 设计文档。');
  });

  it('行首负号数字不是列表符,不剥', () => {
    expect(normalizeExcerpt('-5度 是正文')).toBe('-5度 是正文');
  });

  it('剥掉 HTML 注释,含剥一层后才拼出的隐藏注释', () => {
    const nested = (depth: number) => '<!'.repeat(depth) + '<!---->' + '-- hidden -->'.repeat(depth);
    expect(normalizeExcerpt('<!-- cindy:marker -->\n正文')).toBe('正文');
    expect(normalizeExcerpt(nested(1) + '可见')).toBe('可见');
    expect(normalizeExcerpt(nested(3) + '可见')).toBe('可见');
  });

  it('深层嵌套注释只扫有限轮,不随层数平方变慢', () => {
    const depth = 20_000;
    const nested = '<!'.repeat(depth) + '<!---->' + '-- hidden -->'.repeat(depth) + '可见';
    expect(normalizeExcerpt(nested).length).toBeLessThanOrEqual(NAV_RAIL_EXCERPT_MAX_CHARS);
  }, 2_000);

  it('截断到摘要上限', () => {
    expect(normalizeExcerpt('长'.repeat(500))).toHaveLength(NAV_RAIL_EXCERPT_MAX_CHARS);
  });

  it('截断长回答摘要时不切断 emoji', () => {
    const prefix = '字'.repeat(NAV_RAIL_EXCERPT_MAX_CHARS - 1);
    expect(normalizeExcerpt(`${prefix}😀 后面`)).toBe(prefix);
    expect(normalizeExcerpt(`${prefix}😀${'x'.repeat(2000)}`)).toBe(prefix);
  });

  it('长回答超过快路径阈值且 emoji 跨在阈值边界时不留半个字符', () => {
    const prefix = '字'.repeat(NAV_RAIL_EXCERPT_MAX_CHARS - 1);
    expect(normalizeExcerpt(' '.repeat(824) + prefix + '😀' + 'x'.repeat(50))).toBe(prefix);
    expect(normalizeExcerpt('a'.repeat(198) + ' '.repeat(825) + '😀' + 'x'.repeat(50)))
      .toBe(`${'a'.repeat(198)} `);
    expect(normalizeExcerpt('*'.repeat(824) + prefix + '😀' + 'x'.repeat(50))).toBe(prefix);
  });
});

describe('shouldBackfillForNavRail', () => {
  const base = {
    entryCount: 2,
    hasMoreMessages: true,
    isLoadingMore: false,
    rounds: 0,
  };

  it('提问不足且还有历史、不在加载中、预算未用完 → 补页', () => {
    expect(shouldBackfillForNavRail(base)).toBe(true);
  });

  it('提问已达标 → 不补', () => {
    expect(
      shouldBackfillForNavRail({ ...base, entryCount: NAV_RAIL_BACKFILL_TARGET_ENTRIES }),
    ).toBe(false);
  });

  it('历史已翻到头 → 不补', () => {
    expect(shouldBackfillForNavRail({ ...base, hasMoreMessages: false })).toBe(false);
  });

  it('正在加载中 → 等这轮落地再说', () => {
    expect(shouldBackfillForNavRail({ ...base, isLoadingMore: true })).toBe(false);
  });

  it('轮数预算用完 → 到此为止,剩下的随用户上滚补齐', () => {
    expect(shouldBackfillForNavRail({ ...base, rounds: NAV_RAIL_BACKFILL_MAX_ROUNDS })).toBe(false);
  });
});

describe('跳转落点与当前项阈值的约束关系', () => {
  it('阈值必须大于落点偏移 — 跳转落定后目标自身即成为当前项', () => {
    expect(NAV_RAIL_ACTIVE_FUDGE_PX).toBeGreaterThan(NAV_RAIL_JUMP_TOP_OFFSET_PX);
  });
});

describe('pickActiveNavId', () => {
  const ids = ['u1', 'u2', 'u3', 'u4'];

  it('取最后一条顶边已越过阈值线的提问', () => {
    const tops = [-500, 40, 300, 900];
    expect(pickActiveNavId(ids, 100, (i) => tops[i])).toBe('u2');
  });

  it('未挂载(渲染窗口外)视作已越过阈值', () => {
    const tops: Array<number | null> = [null, null, null, 900];
    expect(pickActiveNavId(ids, 100, (i) => tops[i])).toBe('u3');
  });

  it('全部都在阈值线之下(视口在对话最顶端)时当前项为第一条', () => {
    const tops = [150, 400, 800, 1200];
    expect(pickActiveNavId(ids, 100, (i) => tops[i])).toBe('u1');
  });

  it('恰好压线(等于阈值)算已越过 — 跳转落定后目标自身即当前项', () => {
    const tops = [-200, 100, 500, 900];
    expect(pickActiveNavId(ids, 100, (i) => tops[i])).toBe('u2');
  });

  it('空列表返回 null', () => {
    expect(pickActiveNavId([], 100, () => null)).toBeNull();
  });

  it('二分查找:千级条目单次判定只测 O(log n) 个锚点', () => {
    const n = 1024;
    const bigIds = Array.from({ length: n }, (_, i) => `u${i}`);
    let touched = 0;
    const active = pickActiveNavId(bigIds, 100, (i) => {
      touched += 1;
      return i * 100;
    });
    expect(active).toBe('u1');
    expect(touched).toBeLessThanOrEqual(Math.ceil(Math.log2(n)) + 2);
  });
});

describe('pickVisibleNavRange', () => {
  const ids = ['u1', 'u2', 'u3', 'u4'];
  const rangeOf = (tops: Array<number | null>, viewTop: number, viewBottom: number) =>
    pickVisibleNavRange(ids, viewTop, viewBottom, (i) => tops[i]);

  it('视口横跨两轮:两轮都在范围里', () => {
    expect(rangeOf([-500, -100, 200, 900], 0, 700)).toEqual({ startIndex: 1, endIndex: 2 });
  });

  it('视口整体落在单轮内部:范围收敛为这一轮', () => {
    expect(rangeOf([-500, -100, 900, 1500], 0, 700)).toEqual({ startIndex: 1, endIndex: 1 });
  });

  it('贴底阅读最后一轮:范围 = 最后一条', () => {
    expect(rangeOf([-900, -600, -300, -50], 0, 700)).toEqual({ startIndex: 3, endIndex: 3 });
  });

  it('未挂载(渲染窗口外)的轮次内容在视口上方,其自身可跨进视口', () => {
    expect(rangeOf([null, null, 400, 900], 0, 700)).toEqual({ startIndex: 1, endIndex: 2 });
  });

  it('视口在第一条提问之前:返回 null(还没有任何轮次开始)', () => {
    expect(rangeOf([500, 900, 1300, 1700], 0, 400)).toBeNull();
  });

  it('回归:视口顶只剩上一轮的空白余量(调用方已按容差抬高顶边)→ 上一轮不亮', () => {
    const tops = [-800, -300, 30, 900];
    expect(rangeOf(tops, 0 + NAV_RAIL_ACTIVE_FUDGE_PX, 700)).toEqual({
      startIndex: 2,
      endIndex: 2,
    });
    const tops2 = [-800, -300, 60, 900];
    expect(rangeOf(tops2, 0 + NAV_RAIL_ACTIVE_FUDGE_PX, 700)).toEqual({
      startIndex: 1,
      endIndex: 2,
    });
  });

  it('空列表返回 null', () => {
    expect(pickVisibleNavRange([], 0, 700, () => null)).toBeNull();
  });
});

describe('planNavRailWindow', () => {
  const BAND_PX = 1030;

  it('空间充裕、条目不足一窗:从头铺满,不截断', () => {
    const plan = planNavRailWindow({
      entryCount: 10,
      availableHeightPx: BAND_PX,
      activeIndex: 4,
      anchorStart: null,
    });
    expect(plan.startIndex).toBe(0);
    expect(plan.hiddenBefore).toBe(0);
    expect(plan.pitchPx).toBe(NAV_RAIL_TICK_PITCH_PX);
  });

  it('条目超过一窗:纵距恒为标准值,窗口在阅读位置居中', () => {
    const plan = planNavRailWindow({
      entryCount: 2405,
      availableHeightPx: BAND_PX,
      activeIndex: 1200,
      anchorStart: null,
    });
    expect(plan.pitchPx).toBe(NAV_RAIL_TICK_PITCH_PX);
    expect(plan.capacity).toBe(NAV_RAIL_MAX_TICKS);
    expect(plan.startIndex).toBe(1200 - Math.floor((NAV_RAIL_MAX_TICKS - 1) / 2));
    expect(plan.hiddenBefore).toBe(1200 - Math.floor((NAV_RAIL_MAX_TICKS - 1) / 2));
    expect(plan.slotCount).toBe(NAV_RAIL_MAX_TICKS - 1);
  });

  it('一窗上限:视口再高也不超过 50 根', () => {
    const plan = planNavRailWindow({
      entryCount: 2405,
      availableHeightPx: 4000,
      activeIndex: 1200,
      anchorStart: null,
    });
    expect(plan.capacity).toBe(NAV_RAIL_MAX_TICKS);
  });

  it('滞回:阅读位置留在窗内就不搬窗口', () => {
    const anchored = planNavRailWindow({
      entryCount: 2405,
      availableHeightPx: BAND_PX,
      activeIndex: 1200,
      anchorStart: 1175,
    });
    expect(anchored.startIndex).toBe(1175);
    const escaped = planNavRailWindow({
      entryCount: 2405,
      availableHeightPx: BAND_PX,
      activeIndex: 1250,
      anchorStart: 1175,
    });
    expect(escaped.startIndex).toBe(1250 - Math.floor((NAV_RAIL_MAX_TICKS - 1) / 2));
  });

  it('贴尾部:起点夹在末尾一窗内,不越界', () => {
    const plan = planNavRailWindow({
      entryCount: 2405,
      availableHeightPx: BAND_PX,
      activeIndex: 2404,
      anchorStart: null,
    });
    expect(plan.startIndex).toBe(2405 - (NAV_RAIL_MAX_TICKS - 1));
    expect(plan.startIndex + plan.slotCount).toBe(2405);
  });

  it('末窗不会被占位刻度挤掉最新一条(回归:51 条 / 窗 50)', () => {
    const plan = planNavRailWindow({
      entryCount: 51,
      availableHeightPx: BAND_PX,
      activeIndex: 50,
      anchorStart: null,
    });
    expect(plan.hiddenBefore).toBe(2);
    expect(plan.slotCount).toBe(NAV_RAIL_MAX_TICKS - 1);
    expect(plan.startIndex + plan.slotCount).toBe(51);
  });

  it('位置未知:贴尾部(刚打开会话先看最新一轮)', () => {
    const plan = planNavRailWindow({
      entryCount: 2405,
      availableHeightPx: BAND_PX,
      activeIndex: null,
      anchorStart: null,
    });
    expect(plan.startIndex).toBe(2405 - (NAV_RAIL_MAX_TICKS - 1));
    expect(plan.startIndex + plan.slotCount).toBe(2405);
  });

  it('拖动扫描:冻结窗口不跟随阅读位置', () => {
    const plan = planNavRailWindow({
      entryCount: 2405,
      availableHeightPx: BAND_PX,
      activeIndex: 2000,
      anchorStart: 1175,
      frozenStart: 400,
    });
    expect(plan.startIndex).toBe(400);
    expect(plan.hiddenBefore).toBe(400);
  });

  it('最小容量居中:阅读位置的下一条提问仍在窗内', () => {
    const plan = planNavRailWindow({
      entryCount: 40,
      availableHeightPx: 36,
      activeIndex: 3,
      anchorStart: null,
    });
    expect(plan.capacity).toBe(NAV_RAIL_MIN_ENTRIES);
    expect(plan.startIndex).toBe(2);
    expect(plan.slotCount).toBe(3);
    expect(plan.startIndex + plan.slotCount - 1).toBeGreaterThan(3);
  });

  it('最小容量居中:起点仍在第一条时不出现占位', () => {
    const plan = planNavRailWindow({
      entryCount: 40,
      availableHeightPx: 36,
      activeIndex: 0,
      anchorStart: null,
    });
    expect(plan.startIndex).toBe(0);
    expect(plan.slotCount).toBe(NAV_RAIL_MIN_ENTRIES);
  });

  it('零条目 / 零空间不炸', () => {
    expect(planNavRailWindow({ entryCount: 0, availableHeightPx: 0, activeIndex: null }).capacity).toBe(
      NAV_RAIL_MIN_ENTRIES,
    );
    expect(
      planNavRailWindow({ entryCount: 10, availableHeightPx: 0, activeIndex: 0 }).startIndex,
    ).toBe(0);
  });
});

describe('stepNavRailWindow', () => {
  it('首次从 0 向下推进:目标按出现占位后的刻度数算', () => {
    expect(
      stepNavRailWindow({ start: 0, dir: 1, entryCount: 60, capacity: NAV_RAIL_MAX_TICKS }),
    ).toEqual({ start: 1, targetIndex: NAV_RAIL_MAX_TICKS - 1 });
  });

  it('末窗不再推进,也不会跳过最后一条', () => {
    const atEnd = stepNavRailWindow({ start: 11, dir: 1, entryCount: 60, capacity: NAV_RAIL_MAX_TICKS });
    expect(atEnd).toBeNull();
    const clampToEnd = stepNavRailWindow({
      start: 10,
      dir: 1,
      entryCount: 55,
      capacity: NAV_RAIL_MAX_TICKS,
    });
    expect(clampToEnd).toEqual({ start: 6, targetIndex: 54 });
  });

  it('向上推进回到起点,不足一窗时不推进', () => {
    expect(
      stepNavRailWindow({ start: 1, dir: -1, entryCount: 60, capacity: NAV_RAIL_MAX_TICKS }),
    ).toEqual({ start: 0, targetIndex: 0 });
    expect(
      stepNavRailWindow({ start: 0, dir: 1, entryCount: 30, capacity: NAV_RAIL_MAX_TICKS }),
    ).toBeNull();
  });
});

describe('planNavRailTickWidth', () => {
  it('以 hover/scrub 目标为中心逐级伸缩三根刻度', () => {
    expect(planNavRailTickWidth({ distance: 0, isActive: false, inView: false })).toBe('w-[26px]');
    expect(planNavRailTickWidth({ distance: 1, isActive: false, inView: false })).toBe('w-[26px]');
    expect(planNavRailTickWidth({ distance: 2, isActive: false, inView: false })).toBe('w-[26px]');
    expect(planNavRailTickWidth({ distance: null, isActive: true, inView: true })).toBe('w-[26px]');
  });

  it('交互进度按目标及邻居距离衰减', () => {
    expect([null, 0, 1, 2, 3, 4].map(planNavRailTickProgress)).toEqual([0, 1, 0.7, 0.4, 0.2, 0]);
  });
});

describe('hasNavRailRoom', () => {
  it('内容列两侧留白足够才有空间', () => {
    expect(hasNavRailRoom(880 + NAV_RAIL_MIN_GUTTER_PX * 2, 880)).toBe(true);
    expect(hasNavRailRoom(880 + NAV_RAIL_MIN_GUTTER_PX * 2 - 1, 880)).toBe(false);
  });

  it('容器比内容列 maxWidth 还窄(嵌入面板)时没有空间', () => {
    expect(hasNavRailRoom(600, 880)).toBe(false);
    expect(hasNavRailRoom(0, 880)).toBe(false);
  });
});

describe('forwardNavRailWheel', () => {
  it('把 wheel 增量原样转发给滚动容器(横竖两轴)', () => {
    const calls: ScrollToOptions[] = [];
    forwardNavRailWheel({ scrollBy: (options) => calls.push(options) }, { deltaX: 3, deltaY: -120 });
    expect(calls).toEqual([{ left: 3, top: -120 }]);
  });

  it('滚动容器缺席(卸载竞态)时静默不抛', () => {
    expect(() => forwardNavRailWheel(null, { deltaX: 0, deltaY: 10 })).not.toThrow();
  });
});


it('shows readable delegated history only on attributed task messages', () => {
  const content = '[来源] 用户原话由宿主从已接收的输入原样保留。\n用户原话："只检查"\nagent补充："第一段\\n\\n保留 `\\\\n`"';
  expect(resolveUserDisplayText({ content, automationOrigin: { kind: 'session' } }))
    .toContain('第一段\n\n保留 `\\n`');
  expect(resolveUserDisplayText({ content })).toBe(content);
});

it('keeps IM code examples literal and strips the legacy thread hint', () => {
  const hook = (content: string) => resolveUserDisplayText({ content, hookSource: { im: 'feishu' } });
  const code = '<p>Example: `<b>text</b>`</p>';
  expect(hook(code)).toBe(code);
  expect(hook('<p><b>text</b></p>')).toBe('text');
  expect(hook('<thread_context>Earlier message</thread_context>\n(thread 历史中的消息)\nActual question')).toBe('Actual question');
  expect(hook('<thread_context>Earlier message')).toBe('<thread_context>Earlier message');
  expect(hook('<thread_context>Earlier message</thread_context>\n(thread 历史中的消息')).toBe('(thread 历史中的消息');
});

describe('pickScrubEdgeDirection', () => {
  const base = {
    clientX: 40,
    railLeft: 30,
    railRight: 56,
    bandTop: 100,
    bandBottom: 700,
    startIndex: 100,
    slotCount: 50,
    entryCount: 2405,
  };

  it('刻度带中间不推进', () => {
    expect(pickScrubEdgeDirection({ ...base, clientY: 400 })).toBe(0);
  });

  it('上缘:只有还留着更早的条目才推进', () => {
    expect(pickScrubEdgeDirection({ ...base, clientY: 105 })).toBe(-1);
    expect(pickScrubEdgeDirection({ ...base, clientY: 105, startIndex: 0 })).toBe(0);
  });

  it('下缘:只有还留着后面条目才推进', () => {
    expect(pickScrubEdgeDirection({ ...base, clientY: 695 })).toBe(1);
    expect(
      pickScrubEdgeDirection({ ...base, clientY: 695, startIndex: 2355 }),
    ).toBe(0);
  });

  it('指针横向离开刻度带就停 — 抓着的刻度可能已被推进移出窗口', () => {
    expect(
      pickScrubEdgeDirection({ ...base, clientY: 695, clientX: base.railLeft - 25 }),
    ).toBe(0);
    expect(
      pickScrubEdgeDirection({ ...base, clientY: 695, clientX: base.railRight + 25 }),
    ).toBe(0);
    expect(
      pickScrubEdgeDirection({ ...base, clientY: 695, clientX: base.railLeft - 24 }),
    ).toBe(1);
  });
});

describe('planNavRailScrollLayout', () => {
  it('将导轨最大高度限制为可用高度的 70% 并在溢出时开启滚动', () => {
    expect(NAV_RAIL_MAX_HEIGHT_RATIO).toBe(0.7);
    const shortLayout = planNavRailScrollLayout(5, 600);
    expect(shortLayout.scrollable).toBe(false);
    expect(shortLayout.maxHeightPx).toBe(420);
    expect(shortLayout.totalHeightPx).toBe(5 * NAV_RAIL_TICK_PITCH_PX);

    const longLayout = planNavRailScrollLayout(120, 600);
    expect(longLayout.scrollable).toBe(true);
    expect(longLayout.maxHeightPx).toBe(420);
    expect(longLayout.totalHeightPx).toBe(120 * NAV_RAIL_TICK_PITCH_PX);
  });
});

describe('mergeNavRailEntries', () => {
  it('合并全量索引与已加载窗口并保留已加载项的实时摘要', () => {
    const indexed = [
      { id: 'u1', preview: '第一问', sender: { createdAt: '2026-01-01T00:00:01.000Z' }, isOwn: true, answerExcerpt: '旧摘要' },
      { id: 'u2', preview: '第二问', sender: { createdAt: '2026-01-01T00:00:02.000Z' }, isOwn: true, answerExcerpt: '二旧' },
    ];
    const loaded = [
      { id: 'u2', preview: '第二问', sender: { createdAt: '2026-01-01T00:00:02.000Z' }, isOwn: true, answerExcerpt: '二新' },
      { id: 'u3', preview: '第三问', sender: { createdAt: '2026-01-01T00:00:03.000Z' }, isOwn: true },
    ];
    expect(mergeNavRailEntries(indexed, loaded, true).map((e) => [e.id, e.answerExcerpt])).toEqual([
      ['u1', '旧摘要'],
      ['u2', '二新'],
      ['u3', undefined],
    ]);
    expect(mergeNavRailEntries(null, loaded, true).map((e) => e.id)).toEqual(['u2', 'u3']);
    expect(mergeNavRailEntries(indexed, loaded, false).map((e) => e.id)).toEqual(['u2', 'u3']);
  });

  it('部分快照与更早阅读孤岛或中间缺口合并时严格保持时间顺序，避免 measure 提前 break 误判当前位置', () => {
    const entry = (id: string, sec: number) => ({
      id,
      preview: id,
      isOwn: true,
      sender: { createdAt: new Date(sec * 1000).toISOString() },
    });
    const newestPage = [entry('u5', 5), entry('u6', 6)];
    const olderIsland = [entry('u1', 1), entry('u2', 2)];
    const mergedIsland = mergeNavRailEntries(newestPage, olderIsland, true);
    expect(mergedIsland.map((e) => e.id)).toEqual(['u1', 'u2', 'u5', 'u6']);
    expect(
      pickActiveNavIdFromMounted(
        mergedIsland.map((e) => e.id),
        40,
        [
          { index: 0, top: -100 },
          { index: 1, top: 20 },
        ],
      ),
    ).toBe('u2');

    const withGap = mergeNavRailEntries([entry('u1', 1), entry('u5', 5)], [entry('u3', 3)], true);
    expect(withGap.map((e) => e.id)).toEqual(['u1', 'u3', 'u5']);

    const withOptimisticTail = mergeNavRailEntries(
      [entry('u1', 1), entry('u2', 2)],
      [entry('u2', 2), { id: 'u-opt', preview: '乐观提问', isOwn: true, sender: {} }],
      true,
    );
    expect(withOptimisticTail.map((e) => e.id)).toEqual(['u1', 'u2', 'u-opt']);

    const prepended = prependOlderNavIndexPage([entry('u1', 1), entry('u2', 2)], [entry('u3', 3), entry('u4', 4)]);
    expect(prepended.map((e) => e.id)).toEqual(['u1', 'u2', 'u3', 'u4']);
  });
});

describe('pickActiveNavIdFromMounted / pickVisibleNavRangeFromMounted', () => {
  it('只基于已挂载的 DOM 锚点定位当前项与可视范围，忽略未加载条目', () => {
    const ids = Array.from({ length: 15 }, (_, i) => `u${i}`);
    const anchors = [
      { index: 10, top: -120 },
      { index: 11, top: 40 },
      { index: 12, top: 420 },
      { index: 13, top: 960 },
    ];
    expect(pickActiveNavIdFromMounted(ids, 40, anchors)).toBe('u11');
    expect(pickVisibleNavRangeFromMounted(ids, 0, 600, anchors)).toEqual({
      startIndex: 10,
      endIndex: 12,
    });
    expect(pickActiveNavIdFromMounted(ids, 40, [])).toBeNull();
    expect(pickVisibleNavRangeFromMounted(ids, 0, 600, [])).toBeNull();
  });
});

describe('shouldFetchFullNavIndex', () => {
  it('仅在普通任务、导航开启、历史就绪且存在未加载历史时才拉取分页索引', () => {
    expect(
      shouldFetchFullNavIndex({
        navRailEnabled: true,
        simplifiedBotConversation: false,
        sessionId: 'task-1',
        historyLoaded: true,
        hasUnloadedHistory: true,
      }),
    ).toBe(true);
    expect(
      shouldFetchFullNavIndex({
        navRailEnabled: true,
        simplifiedBotConversation: false,
        sessionId: 'task-1',
        historyLoaded: true,
        hasUnloadedHistory: false,
      }),
    ).toBe(false);
    expect(
      shouldFetchFullNavIndex({
        navRailEnabled: true,
        simplifiedBotConversation: true,
        sessionId: 'buddy-dm-1',
        historyLoaded: true,
        hasUnloadedHistory: true,
      }),
    ).toBe(false);
    expect(
      shouldFetchFullNavIndex({
        navRailEnabled: false,
        simplifiedBotConversation: false,
        sessionId: 'task-1',
        historyLoaded: true,
        hasUnloadedHistory: true,
      }),
    ).toBe(false);
    expect(
      shouldFetchFullNavIndex({
        navRailEnabled: true,
        simplifiedBotConversation: false,
        sessionId: undefined,
        historyLoaded: true,
        hasUnloadedHistory: true,
      }),
    ).toBe(false);
    expect(
      shouldFetchFullNavIndex({
        navRailEnabled: true,
        simplifiedBotConversation: false,
        sessionId: 'task-1',
        historyLoaded: false,
        hasUnloadedHistory: true,
      }),
    ).toBe(false);
  });
});

describe('collectDroppedUnindexedNavRailEntries & appendDroppedNavRailEntries', () => {
  const mkEntry = (id: string, sec?: number) => ({
    id,
    preview: `prompt-${id}`,
    isOwn: true,
    sender: sec !== undefined ? { createdAt: new Date(sec * 1000).toISOString() } : {},
  });

  it('只收集从已载入窗口裁剪且不在索引与显式删除集合中的条目', () => {
    const e1 = mkEntry('u1', 1);
    const e2 = mkEntry('u2', 2);
    const e3 = mkEntry('u3', 3);
    const e4 = mkEntry('u4', 4);
    const e5 = mkEntry('u5', 5);

    const dropped = collectDroppedUnindexedNavRailEntries(
      [e1, e2],
      [e2, e3, e4, e5],
      [e5],
      new Set(['u4']),
    );
    expect(dropped.map((entry) => entry.id)).toEqual(['u3']);
  });

  it('appendDroppedNavRailEntries 按时间序插入裁剪项并在无变更或索引为空时保持原引用', () => {
    const e1 = mkEntry('u1', 1);
    const e2 = mkEntry('u2', 2);
    const e3 = mkEntry('u3', 3);
    const e4 = mkEntry('u4', 4);
    const indexed = [e1, e4];

    expect(appendDroppedNavRailEntries(null, [e3])).toBeNull();
    expect(appendDroppedNavRailEntries(indexed, [])).toBe(indexed);
    expect(appendDroppedNavRailEntries(indexed, [e4])).toBe(indexed);

    const next = appendDroppedNavRailEntries(indexed, [e2, e3]);
    expect(next?.map((entry) => entry.id)).toEqual(['u1', 'u2', 'u3', 'u4']);
  });

  it('跨全量索引与已载入窗口按 answerRequestId 去重 ask_user 卡片与可见回复，避免底部重复条目', () => {
    const u1 = mkEntry('u1');
    const u2 = mkEntry('u2');
    const card = {
      id: 'ask-card-1',
      preview: 'Blue',
      isOwn: true,
      isAnswer: true,
      answerRequestId: 'req-1',
      sender: {},
    };
    const visibleReply = {
      id: 'question-reply:req-1:1600',
      preview: 'Blue',
      isOwn: true,
      isAnswer: true,
      answerRequestId: 'req-1',
      sender: {},
    };

    const indexedWithReply = [u1, u2, visibleReply];
    const olderLoadedWithCard = [u1, card];
    expect(
      mergeNavRailEntries(indexedWithReply, olderLoadedWithCard, true).map((entry) => entry.id),
    ).toEqual(['u1', 'u2', 'question-reply:req-1:1600']);

    const indexedWithCard = [u1, card, u2];
    const newerLoadedWithReply = [u2, visibleReply];
    expect(
      mergeNavRailEntries(indexedWithCard, newerLoadedWithReply, true).map((entry) => entry.id),
    ).toEqual(['u1', 'u2', 'question-reply:req-1:1600']);

    expect(
      collectDroppedUnindexedNavRailEntries(indexedWithReply, [u1, card], [u1]),
    ).toEqual([]);
    expect(
      collectDroppedUnindexedNavRailEntries([u1], [u1, card], [u1, visibleReply]),
    ).toEqual([]);
    expect(
      appendDroppedNavRailEntries(indexedWithCard, [visibleReply])?.map((entry) => entry.id),
    ).toEqual(['u1', 'u2', 'question-reply:req-1:1600']);
  });
});
