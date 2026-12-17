import { describe, expect, it } from 'vitest';

import { collectBotTimelineDateDividers, formatBotTimelineDate } from '@cindy/maker-shared/botTimeline';
import type { BotGroupDetail, BotGroupMessageView, BotGroupPlanView } from '../../../../shared/botGroupChat';
import {
  BOT_GROUP_MERGE_WINDOW_MS,
  botGroupHandoffStepNumbers,
  botGroupMemberBaseName,
  botGroupMemberDisplayName,
  botGroupOwnedBotNames,
  layoutBotGroupTimeline,
  matchBotGroupPendingSends,
  mergeBotGroupLatestPage,
  pendingBotGroupMessage,
  pendingBotGroupMessageId,
  settleBotGroupPendingSends,
  stabilizeById,
  type BotGroupLoadedTimeline,
  type BotGroupPendingSend,
} from '../BotGroupTimelineModel';

const DAY = new Date(2026, 9, 15, 10, 0).getTime();

function msg(overrides: Partial<BotGroupMessageView>): BotGroupMessageView {
  return {
    id: 'm', sequence: 1, kind: 'message', authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '',
    mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: DAY,
    ...overrides,
  };
}

function detail(messages: BotGroupMessageView[], hasMoreBefore: boolean, plans: BotGroupPlanView[] = []): BotGroupDetail {
  return {
    id: 'g1', name: 'g', replyMode: 'all', speakingMode: 'auto', members: [], organizerBotId: null, projectDir: null,
    lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
    messages, hasMoreBefore, plans, round: { status: 'idle', speakers: [], canContinue: false },
  };
}

const page = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) =>
  msg({ id: `m${from + index}`, sequence: from + index, content: `第 ${from + index} 条` }));

describe('push refresh merge', () => {
  it('applies historical message projections and discards all pages across a history reset', () => {
    const first: BotGroupLoadedTimeline = { group: { ...detail(page(10, 12), true), historyRevision: 'a' }, older: page(1, 3), olderPlans: [], olderHasMore: true };
    const edited = { ...first.older[0]!, content: 'edited remotely' };
    const deleted = { ...first.older[1]!, deleted: true, content: '' };
    const next = { ...first.group, messageUpdates: [edited, deleted] };
    const merged = mergeBotGroupLatestPage(first, next);
    expect(merged.older).toEqual([edited, deleted, first.older[2]]);
    expect(mergeBotGroupLatestPage(merged, { ...next, historyRevision: 'b', messageUpdates: [] }).older).toEqual([]);
  });
  it('keeps rows pushed out of the latest page instead of leaving a gap', () => {
    const first: BotGroupLoadedTimeline = { group: detail(page(1, 3), true), older: [], olderPlans: [], olderHasMore: false };
    const merged = mergeBotGroupLatestPage(first, detail(page(3, 5), true));
    expect(merged.group.messages.map((message) => message.id)).toEqual(['m3', 'm4', 'm5']);
    expect(merged.older.map((message) => message.id)).toEqual(['m1', 'm2']);
    expect(merged.olderHasMore).toBe(true);
    expect(merged.older[0]).toBe(first.group.messages[0]);
    expect(merged.group.messages[0]).toBe(first.group.messages[2]);
  });

  it('updates rows inside the page range in place and hands back the same state when nothing changed', () => {
    const first: BotGroupLoadedTimeline = { group: detail(page(1, 3), false), older: [], olderPlans: [], olderHasMore: false };
    expect(mergeBotGroupLatestPage(first, detail(page(1, 3), false))).toBe(first);
    const edited = page(1, 3).map((message) => (message.id === 'm2' ? { ...message, reactions: [{ emoji: '👍', count: 1, me: true }] } : message));
    const merged = mergeBotGroupLatestPage(first, detail(edited, false));
    expect(merged).not.toBe(first);
    expect(merged.group.messages[0]).toBe(first.group.messages[0]);
    expect(merged.group.messages[1]!.reactions).toEqual([{ emoji: '👍', count: 1, me: true }]);
  });

  it('never drops pages opened with 「查看更早」', () => {
    const first: BotGroupLoadedTimeline = { group: detail(page(10, 12), true), older: page(1, 3), olderPlans: [], olderHasMore: true };
    const merged = mergeBotGroupLatestPage(first, detail(page(11, 13), false));
    expect(merged.older.map((message) => message.id)).toEqual(['m1', 'm2', 'm3']);
    expect(merged.older).toBe(first.older);
  });

  it('gives Thread roots on pages opened with 「查看更早」 the unread state of the latest Thread list', () => {
    const root = msg({ id: 'm2', sequence: 2, replyCount: 2, threadUnread: { count: 2, mentioned: true, latest: 21 } });
    const first: BotGroupLoadedTimeline = { group: detail(page(10, 12), true), older: [msg({ id: 'm1', sequence: 1 }), root], olderPlans: [], olderHasMore: true };
    const thread = { rootId: 'm2', rootAuthorName: '咪咪', rootAuthorBotId: 'mimi', rootText: '', replyCount: 2, lastReply: null };
    const read = mergeBotGroupLatestPage(first, { ...detail(page(10, 12), true), threads: [{ ...thread, unread: { count: 0, mentioned: false } }] });
    expect(read.older[1]!.threadUnread).toEqual({ count: 0, mentioned: false });
    expect(read.older[0]).toBe(first.older[0]);
    expect(mergeBotGroupLatestPage(read, { ...detail(page(10, 12), true), threads: [{ ...thread, unread: { count: 0, mentioned: false } }] })).toBe(read);
  });

  it('retains loaded history when exactly one full latest page arrives with no missing sequence', () => {
    const first: BotGroupLoadedTimeline = { group: detail(page(101, 200), true), older: page(1, 100), olderPlans: [], olderHasMore: false };
    const merged = mergeBotGroupLatestPage(first, detail(page(201, 300), true));
    expect(merged.older).toEqual([...first.older, ...first.group.messages]);
    expect(merged.older[0]).toBe(first.older[0]);
    expect(merged.older[199]).toBe(first.group.messages[99]);
    expect(merged.olderHasMore).toBe(false);
    expect(merged.group.messages).toEqual(page(201, 300));
  });

  it('starts over from a latest page that no longer reaches the rows on screen, so no gap hides between them', () => {
    const first: BotGroupLoadedTimeline = { group: detail(page(10, 12), true), older: page(1, 3), olderPlans: [], olderHasMore: true };
    const merged = mergeBotGroupLatestPage(first, detail(page(16, 18), true));
    expect(merged.group.messages.map((message) => message.id)).toEqual(['m16', 'm17', 'm18']);
    expect(merged.older).toEqual([]);
    expect(merged.olderHasMore).toBe(true);
    expect(mergeBotGroupLatestPage(first, detail(page(12, 14), true)).older.map((message) => message.id))
      .toEqual(['m1', 'm2', 'm3', 'm10', 'm11']);
  });

  it('reuses an unchanged array as is', () => {
    const items = page(1, 2);
    expect(stabilizeById(items, items.map((item) => ({ ...item })))).toBe(items);
  });

  it('keeps already-displayed newer tail messages when a stale latest page of the same historyRevision arrives', () => {
    const initial: BotGroupLoadedTimeline = {
      group: { ...detail(page(1, 3), false), historyRevision: 'rev-1' },
      older: [],
      olderPlans: [],
      olderHasMore: false,
    };
    const deltaMessage = msg({ id: 'm4', sequence: 4, authorKind: 'user', authorBotId: null, isSelf: true, content: '刚发的消息' });
    const afterDelta: BotGroupLoadedTimeline = {
      ...initial,
      latestPageCeiling: 3,
      group: { ...initial.group, messages: [...initial.group.messages, deltaMessage] },
    };
    const staleRefresh = { ...detail(page(1, 3), false), historyRevision: 'rev-1' };
    const merged = mergeBotGroupLatestPage(afterDelta, staleRefresh);
    expect(merged.group.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(merged.group.messages[3]).toBe(deltaMessage);
    expect(merged.latestPageCeiling).toBe(3);

    const hiddenTailRefresh = { ...detail(page(1, 3), false), historyRevision: 'rev-1', pageNewestSequence: 4 };
    const afterHiddenTail = mergeBotGroupLatestPage(afterDelta, hiddenTailRefresh);
    expect(afterHiddenTail.group.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3']);

    const resetRefresh = { ...detail(page(1, 3), false), historyRevision: 'rev-2' };
    const afterReset = mergeBotGroupLatestPage(afterDelta, resetRefresh);
    expect(afterReset.group.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('preserves delta gap detection across a stale refresh so a later non-contiguous page still resets older history', () => {
    const first: BotGroupLoadedTimeline = {
      group: { ...detail([...page(10, 12), msg({ id: 'm16', sequence: 16, content: 'delta' })], true), historyRevision: 'rev-1' },
      older: page(1, 3),
      olderPlans: [],
      olderHasMore: true,
      latestPageCeiling: 12,
    };
    const afterStale = mergeBotGroupLatestPage(first, { ...detail(page(10, 12), true), historyRevision: 'rev-1' });
    expect(afterStale.group.messages.map((message) => message.id)).toEqual(['m10', 'm11', 'm12', 'm16']);
    expect(afterStale.latestPageCeiling).toBe(12);
    const afterGap = mergeBotGroupLatestPage(afterStale, { ...detail(page(14, 16), true), historyRevision: 'rev-1' });
    expect(afterGap.older).toEqual([]);
    expect(afterGap.group.messages.map((message) => message.id)).toEqual(['m14', 'm15', 'm16']);
  });

  it('preserves plan records referenced by retained newer-tail messages when a stale same-revision page omits them', () => {
    const completedPlan: BotGroupPlanView = {
      id: 'plan-done', status: 'done', organizerBotId: 'mimi', organizerName: '咪咪',
      currentStep: 0, workDir: null, branch: null, createdAt: 1, updatedAt: 2,
      steps: [{ position: 0, botId: 'mimi', botName: '咪咪', task: '完成任务', status: 'done' }],
    };
    const earlierPlan: BotGroupPlanView = {
      ...completedPlan, id: 'plan-earlier', status: 'running', updatedAt: 1,
    };
    const updatedEarlierPlan: BotGroupPlanView = { ...earlierPlan, status: 'done', updatedAt: 3 };
    const planMessage = msg({ id: 'm4', sequence: 4, kind: 'plan', planId: completedPlan.id, content: '' });
    const previous: BotGroupLoadedTimeline = {
      group: {
        ...detail([...page(1, 3), planMessage], false, [earlierPlan, completedPlan]),
        historyRevision: 'rev-1',
      },
      older: [],
      olderPlans: [],
      olderHasMore: false,
    };
    const staleRefresh = {
      ...detail(page(1, 3), false, [updatedEarlierPlan]),
      historyRevision: 'rev-1',
    };
    const merged = mergeBotGroupLatestPage(previous, staleRefresh);
    expect(merged.group.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(merged.group.plans).toEqual([updatedEarlierPlan, completedPlan]);
    expect(merged.group.plans[1]).toBe(completedPlan);

    const repeatedStale = mergeBotGroupLatestPage(merged, staleRefresh);
    expect(repeatedStale.group.plans).toBe(merged.group.plans);

    const reset = mergeBotGroupLatestPage(merged, { ...staleRefresh, historyRevision: 'rev-2' });
    expect(reset.group.plans).toEqual([updatedEarlierPlan]);
  });

  it('preserves the previous coherent page instead of concatenating disjoint stale ranges while merging plan updates', () => {
    const completedPlan: BotGroupPlanView = {
      id: 'plan-done', status: 'done', organizerBotId: 'mimi', organizerName: '咪咪',
      currentStep: 0, workDir: null, branch: null, createdAt: 1, updatedAt: 1,
      steps: [{ position: 0, botId: 'mimi', botName: '咪咪', task: '完成', status: 'done' }],
    };
    const proposedOpenPlan: BotGroupPlanView = {
      ...completedPlan, id: 'plan-open', status: 'proposed', updatedAt: 2,
      steps: [{ position: 0, botId: 'mimi', botName: '咪咪', task: '执行', status: 'pending' }],
    };
    const runningOpenPlan: BotGroupPlanView = {
      ...proposedOpenPlan, status: 'running', updatedAt: 3,
      steps: [{ position: 0, botId: 'mimi', botName: '咪咪', task: '执行', status: 'running' }],
    };
    const loaded: BotGroupLoadedTimeline = {
      group: {
        ...detail(page(201, 205), true, [completedPlan, proposedOpenPlan]),
        historyRevision: 'rev-1',
        pageOldestSequence: 201,
        pageNewestSequence: 205,
        openPlan: { id: 'plan-open', status: 'proposed', currentStep: 0, stepCount: 1, currentBotName: '咪咪', currentStepStatus: 'pending' },
      },
      older: [],
      olderPlans: [],
      olderHasMore: true,
    };
    const disjointStale: BotGroupDetail = {
      ...detail(page(1, 5), false, [runningOpenPlan]),
      historyRevision: 'rev-1',
      pageOldestSequence: 1,
      pageNewestSequence: 5,
      openPlan: { id: 'plan-open', status: 'running', currentStep: 0, stepCount: 1, currentBotName: '咪咪', currentStepStatus: 'running' },
    };
    const afterStale = mergeBotGroupLatestPage(loaded, disjointStale);
    expect(afterStale.group.messages.map((message) => message.id)).toEqual(['m201', 'm202', 'm203', 'm204', 'm205']);
    expect(afterStale.group.plans).toEqual([completedPlan, runningOpenPlan]);
    expect(afterStale.group.plans[0]).toBe(completedPlan);
    expect(afterStale.group.hasMoreBefore).toBe(true);
    expect(afterStale.group.pageOldestSequence).toBe(201);
    expect(afterStale.group.pageNewestSequence).toBe(205);
    expect(afterStale.older).toEqual([]);
    expect(afterStale.olderHasMore).toBe(true);

    const freshNext = {
      ...detail(page(202, 206), true, [runningOpenPlan]),
      historyRevision: 'rev-1',
      pageOldestSequence: 202,
      pageNewestSequence: 206,
    };
    const afterFresh = mergeBotGroupLatestPage(afterStale, freshNext);
    expect(afterFresh.group.messages.map((message) => message.id)).toEqual(['m202', 'm203', 'm204', 'm205', 'm206']);
    expect(afterFresh.older.map((message) => message.id)).toEqual(['m201']);
    expect(afterFresh.olderHasMore).toBe(true);
    expect(afterFresh.olderBeforeSequence).toBe(201);
  });
});

describe('optimistic sends', () => {
  const send = (clientId: string, text: string, afterSequence = 2, messageId?: string): BotGroupPendingSend => ({
    clientId, text, mentions: { all: false, botIds: [] }, attachments: [], quote: null, createdAt: DAY, afterSequence,
    ...(messageId ? { messageId } : {}),
  });
  const own = (id: string, sequence: number, content: string) => msg({ id, sequence, content, authorKind: 'user', authorBotId: null, isSelf: true });

  it('matches an accepted send by message id and an unanswered one by its echo after it', () => {
    const pending = [send('a', '好', 2, 'srv-a'), send('b', '好')];
    const displayed = [own('old', 1, '好'), own('srv-a', 3, '好'), own('srv-b', 4, '好')];
    expect([...matchBotGroupPendingSends(pending, displayed)]).toEqual([['a', 'srv-a'], ['b', 'srv-b']]);
    expect(settleBotGroupPendingSends(pending, displayed)).toEqual([]);
  });

  it('never lets a later send of the same words claim the message an earlier send already became', () => {
    const adopted = new Map([['srv-a', pendingBotGroupMessageId('a')]]);
    const displayed = [own('srv-a', 3, '好')];
    expect(matchBotGroupPendingSends([send('b', '好')], displayed, adopted).size).toBe(0);
    expect([...matchBotGroupPendingSends([send('b', '好')], [...displayed, own('srv-b', 4, '好')], adopted)]).toEqual([['b', 'srv-b']]);
    expect([...matchBotGroupPendingSends([send('a', '好')], displayed, adopted)]).toEqual([['a', 'srv-a']]);
  });

  it('keeps a send whose message has not arrived, and the same array when nothing settled', () => {
    const pending = [send('a', '好')];
    expect(settleBotGroupPendingSends(pending, [own('old', 1, '好')])).toBe(pending);
  });

  it('shows the pending copy as the reader’s own message', () => {
    const row = pendingBotGroupMessage(send('a', '你好'));
    expect(row).toMatchObject({ id: 'pending:a', pending: true, isSelf: true, authorKind: 'user', content: '你好' });
  });
});

describe('Telegram-style layout', () => {
  it('merges consecutive messages by one author within five minutes', () => {
    const rows = [
      msg({ id: 'a', createdAt: DAY }),
      msg({ id: 'b', createdAt: DAY + 60_000 }),
      msg({ id: 'c', createdAt: DAY + 60_000 + BOT_GROUP_MERGE_WINDOW_MS }),
      msg({ id: 'd', createdAt: DAY + 70_000 + BOT_GROUP_MERGE_WINDOW_MS, authorBotId: 'xiaoman', authorName: '小满' }),
      msg({ id: 'e', kind: 'notice', authorKind: 'system', createdAt: DAY + 80_000 + BOT_GROUP_MERGE_WINDOW_MS }),
      msg({ id: 'f', createdAt: DAY + 90_000 + BOT_GROUP_MERGE_WINDOW_MS, authorBotId: 'xiaoman', authorName: '小满' }),
      msg({ id: 'g', createdAt: DAY + 95_000 + BOT_GROUP_MERGE_WINDOW_MS, authorBotId: 'xiaoman', authorName: '小满', planId: 'p1' }),
    ];
    const layout = layoutBotGroupTimeline(rows);
    expect(rows.map((row) => layout.get(row.id)!.continued)).toEqual([false, true, false, false, false, false, false]);
  });

  it('folds dates inline on sparse 1–2 message days, promotes 3+ message days to a centered divider, and never merges across midnight', () => {
    const late = new Date(2026, 9, 14, 23, 58).getTime();
    const nextDay = late + 4 * 60_000;
    const sparse = [msg({ id: 'a', createdAt: late }), msg({ id: 'b', createdAt: nextDay })];
    const sparseLayout = layoutBotGroupTimeline(sparse);
    expect(sparseLayout.get('a')).toEqual({ continued: false, dateDivider: null, inlineDate: true });
    expect(sparseLayout.get('b')).toEqual({ continued: false, dateDivider: null, inlineDate: true });

    const active = [
      msg({ id: 'd1-1', createdAt: late }),
      msg({ id: 'd2-notice', kind: 'notice', authorKind: 'system', createdAt: nextDay - 60_000 }),
      msg({ id: 'd2-1', createdAt: nextDay }),
      msg({ id: 'd2-2', createdAt: nextDay + 10 * 60_000 }),
      msg({ id: 'd2-3', createdAt: nextDay + 20 * 60_000 }),
    ];
    const activeLayout = layoutBotGroupTimeline(active);
    expect(activeLayout.get('d1-1')).toEqual({ continued: false, dateDivider: null, inlineDate: true });
    expect(activeLayout.get('d2-notice')).toEqual({ continued: false, dateDivider: null, inlineDate: false });
    expect(activeLayout.get('d2-1')).toEqual({ continued: false, dateDivider: nextDay, inlineDate: false });
    expect(activeLayout.get('d2-2')).toEqual({ continued: false, dateDivider: null, inlineDate: false });

    const unreadLayout = layoutBotGroupTimeline(active, { unreadBoundaryId: 'd2-1' });
    expect(unreadLayout.get('d2-1')).toEqual({ continued: false, dateDivider: null, inlineDate: true });

    expect([...collectBotTimelineDateDividers([{ clientId: 'x', createdAt: DAY }, { clientId: 'y', createdAt: DAY + 1 }]).keys()]).toEqual(['x']);
  });

  it('names today and yesterday, and dates other days', () => {
    expect(formatBotTimelineDate(DAY, 'en', DAY + 60_000)).toBe('Today');
    expect(formatBotTimelineDate(DAY - 86_400_000, 'zh-CN', DAY)).toBe('昨天');
    expect(formatBotTimelineDate(DAY - 5 * 86_400_000, 'en', DAY)).toContain('10');
  });
});

describe('names in multi-owner groups', () => {
  const human = { botId: 'h', actorId: 'h', actorKind: 'human' as const, name: 'Chris', avatar: '', avatarColor: '', status: 'active' as const };
  const theirs = { botId: 'c', actorId: 'c', actorKind: 'bot' as const, name: 'Cindy (Chris)', ownerName: 'Chris', ownerActorId: 'h', isOwned: false, avatar: '', avatarColor: '', status: 'active' as const };
  const plain = { ...theirs, name: 'Dash', ownerName: 'Chris', isOwned: false };
  const mine = { ...theirs, name: 'LiZi', ownerName: 'Me', isOwned: true };

  it('preserves projected disambiguation suffix for colliding bots and keeps unique bots plain', () => {
    expect(botGroupMemberDisplayName(theirs)).toBe('Cindy (Chris)');
    expect(botGroupMemberDisplayName(plain)).toBe('Dash');
    expect(botGroupMemberDisplayName(mine)).toBe('LiZi');
    expect(botGroupMemberDisplayName(human)).toBe('Chris');
    expect(botGroupMemberBaseName(theirs)).toBe('Cindy');
  });

  it('appends · OrgName for external enterprise humans without a group nickname, and respects nickname overrides', () => {
    const externalOrg = { ...human, name: '林知行', orgName: '星辰科技', showOrgName: true, external: true };
    const nicknamed = { ...externalOrg, name: '阿行', nickname: '阿行', showOrgName: undefined };
    const sameOrg = { ...human, name: '林知行', orgName: '星辰科技', department: '客户端组' };
    expect(botGroupMemberDisplayName(externalOrg)).toBe('林知行 · 星辰科技');
    expect(botGroupMemberDisplayName({ ...externalOrg, name: '林知行 · 星辰科技' })).toBe('林知行 · 星辰科技');
    expect(botGroupMemberDisplayName(nicknamed)).toBe('阿行');
    expect(botGroupMemberDisplayName(sameOrg)).toBe('林知行');
  });

  it('lists the teammates a human brought in', () => {
    expect(botGroupOwnedBotNames(human, [human, theirs, mine])).toEqual(['Cindy', 'LiZi']);
    expect(botGroupOwnedBotNames(theirs, [human, theirs])).toEqual([]);
  });
});

describe('plan hand-offs', () => {
  it('tags each hand-off with its step, in order for a teammate with several steps', () => {
    const plan: BotGroupPlanView = {
      id: 'p1', status: 'running', organizerBotId: 'mimi', organizerName: '咪咪', currentStep: 2, workDir: null, branch: null, createdAt: 1, updatedAt: 1,
      steps: [
        { position: 0, botId: 'mimi', botName: '咪咪', task: 'a', status: 'done' },
        { position: 1, botId: 'xiaoman', botName: '小满', task: 'b', status: 'done' },
        { position: 2, botId: 'mimi', botName: '咪咪', task: 'c', status: 'running' },
      ],
    };
    const numbers = botGroupHandoffStepNumbers([
      msg({ id: 'h1', planId: 'p1' }),
      msg({ id: 'h2', planId: 'p1', authorBotId: 'xiaoman' }),
      msg({ id: 'h3', planId: 'p1' }),
      msg({ id: 'chat' }),
    ], new Map([['p1', plan]]));
    expect([...numbers]).toEqual([['h1', 1], ['h2', 2], ['h3', 3]]);
  });

  it('numbers hand-offs by the step they finished, through a redo and with earlier pages not loaded', () => {
    const plan: BotGroupPlanView = {
      id: 'p1', status: 'running', organizerBotId: 'mimi', organizerName: '咪咪', currentStep: 2, workDir: null, branch: null, createdAt: 1, updatedAt: 1,
      steps: [
        { position: 0, botId: 'mimi', botName: '咪咪', task: 'a', status: 'done', resultMessageId: 'h1-redo' },
        { position: 1, botId: 'xiaoman', botName: '小满', task: 'b', status: 'done', resultMessageId: 'h2' },
        { position: 2, botId: 'mimi', botName: '咪咪', task: 'c', status: 'done', resultMessageId: 'h3' },
      ],
    };
    const plans = new Map([['p1', plan]]);
    const numbers = botGroupHandoffStepNumbers([
      msg({ id: 'h1', planId: 'p1' }),
      msg({ id: 'h1-redo', planId: 'p1' }),
      msg({ id: 'h2', planId: 'p1', authorBotId: 'xiaoman' }),
      msg({ id: 'h3', planId: 'p1' }),
    ], plans);
    expect(Object.fromEntries(numbers)).toEqual({ h1: 1, 'h1-redo': 1, h2: 2, h3: 3 });
    expect(Object.fromEntries(botGroupHandoffStepNumbers([msg({ id: 'h3', planId: 'p1' })], plans))).toEqual({ h3: 3 });
  });
});
