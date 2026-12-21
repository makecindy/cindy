import { describe, expect, it } from 'vitest';
import {
  aggregateTeammateStatus,
  partnerTaskDoneAckKey,
  partnerTaskRelayReadKey,
  partnerTaskTurnSeenKey,
  hasUnacknowledgedPartnerTaskDone,
  mergeTeammateTaskStatus,
  isRelevantBotGroupFailure,
  isRelevantBotGroupInteraction,
  isUnreadGroupMentionForSelf,
  resolveTeammateStatus,
  teammateGroupActivity,
  teammateChatActivity,
} from '../teammateStatus';

describe('teammate avatar status', () => {
  it('does not hide a later completion from a slower device after the fast-device task disappears', () => {
    const summary = { unreadDoneCount: 1, unreadDoneKeys: ['slow-device:task:500'] };
    const ack = { partnerKey: 'cindy', acknowledgements: { [partnerTaskDoneAckKey('cindy', 'fast-device:task:1000')]: 1_000 } };
    expect(hasUnacknowledgedPartnerTaskDone(summary, ack)).toBe(true);
  });
  it('keeps group outer status independent of task activity while preserving private bot status', () => {
    const tasks = { sidebarTasks: [{}], workingCount: 1, unreadDoneCount: 1, awaitingCount: 0, errorCount: 0 };
    expect(mergeTeammateTaskStatus('idle', tasks, 'group')).toBe('idle');
    expect(mergeTeammateTaskStatus('unread', tasks, 'group')).toBe('unread');
    expect(mergeTeammateTaskStatus('idle', { ...tasks, awaitingCount: 1 }, 'group')).toBe('idle');
    expect(mergeTeammateTaskStatus('idle', { ...tasks, errorCount: 1 }, 'group')).toBe('idle');
    expect(mergeTeammateTaskStatus('idle', tasks)).toBe('running');
    expect(mergeTeammateTaskStatus('idle', { ...tasks, workingCount: 0 })).toBe('done');
    expect(mergeTeammateTaskStatus('idle', { ...tasks, awaitingCount: 1 })).toBe('awaiting');
  });

  it('clears partner done status once acknowledged while keeping newer completions, waits, errors and direct unread visible', () => {
    const baseSummary = {
      sidebarTasks: [{}],
      workingCount: 0,
      unreadDoneCount: 1,
      unreadDoneKeys: ['task:1000'],
      awaitingCount: 0,
      errorCount: 0,
    };
    const taskDoneAck = { partnerKey: 'bot', acknowledgements: { [partnerTaskDoneAckKey('bot', 'task:1000')]: 1_000 } };
    expect(mergeTeammateTaskStatus('idle', baseSummary, 'bot')).toBe('done');
    expect(mergeTeammateTaskStatus('idle', baseSummary, 'bot', { taskDoneAck })).toBe('idle');
    expect(
      mergeTeammateTaskStatus(
        'idle',
        { ...baseSummary, unreadDoneKeys: ['task:2000'] },
        'bot',
        { taskDoneAck },
      ),
    ).toBe('done');
    expect(
      mergeTeammateTaskStatus('unread', baseSummary, 'bot', { taskDoneAck }),
    ).toBe('unread');
    expect(
      mergeTeammateTaskStatus('idle', { ...baseSummary, awaitingCount: 1 }, 'bot', { taskDoneAck }),
    ).toBe('awaiting');
    expect(
      mergeTeammateTaskStatus('idle', { ...baseSummary, errorCount: 1 }, 'bot', { taskDoneAck }),
    ).toBe('error');
    expect(
      mergeTeammateTaskStatus('idle', { ...baseSummary, workingCount: 1 }, 'bot', { taskDoneAck }),
    ).toBe('running');
    expect(hasUnacknowledgedPartnerTaskDone(baseSummary, taskDoneAck)).toBe(false);
    expect(hasUnacknowledgedPartnerTaskDone({ ...baseSummary, unreadDoneKeys: ['task:2000'] }, taskDoneAck)).toBe(true);
  });

  it('treats a completion whose result was read in the partner conversation as seen, without hiding waits, errors, work or unread', () => {
    const doneKey = JSON.stringify(['mac', 'report', 3_000]);
    const summary = { sidebarTasks: [{}], workingCount: 0, unreadDoneCount: 1, unreadDoneKeys: [doneKey], awaitingCount: 0, errorCount: 0 };
    const relayRead = { [partnerTaskRelayReadKey('mac', 'report')]: 1_000 };
    const taskDoneAck = { partnerKey: 'helper', acknowledgements: relayRead };
    expect(mergeTeammateTaskStatus('idle', summary, 'bot', { taskDoneAck })).toBe('idle');
    expect(mergeTeammateTaskStatus('unread', summary, 'bot', { taskDoneAck })).toBe('unread');
    expect(mergeTeammateTaskStatus('idle', { ...summary, awaitingCount: 1 }, 'bot', { taskDoneAck })).toBe('awaiting');
    expect(mergeTeammateTaskStatus('idle', { ...summary, errorCount: 1 }, 'bot', { taskDoneAck })).toBe('error');
    expect(mergeTeammateTaskStatus('idle', { ...summary, workingCount: 1 }, 'bot', { taskDoneAck })).toBe('running');
    expect(mergeTeammateTaskStatus('idle', { ...summary, unreadDoneKeys: [JSON.stringify(['mac', 'report', 500])] }, 'bot', { taskDoneAck })).toBe('done');
    expect(mergeTeammateTaskStatus('idle', { ...summary, unreadDoneKeys: [JSON.stringify(['mac', 'other', 3_000])] }, 'bot', { taskDoneAck })).toBe('done');
    const laterTurn = { partnerKey: 'helper', acknowledgements: { ...relayRead, [partnerTaskTurnSeenKey('mac', 'report')]: 2_000 } };
    expect(mergeTeammateTaskStatus('idle', summary, 'bot', { taskDoneAck: laterTurn })).toBe('done');
  });

  it('keeps a pending decision visible over concurrent work, errors and unread, even after reading', () => {
    for (const unread of [true, false]) expect(resolveTeammateStatus({ unread, working: true, failed: true,
      activities: [{ phase: 'needs-interaction' }] })).toBe('awaiting');
  });
  it('uses the result and the controller read receipt together; legacy messages stay unread', () => {
    expect(resolveTeammateStatus({ activities: [{ phase: 'completed' }], unread: true })).toBe('done');
    expect(resolveTeammateStatus({ activities: [{ phase: 'completed' }], unread: false })).toBe('idle');
    expect(resolveTeammateStatus({ unread: true })).toBe('unread');
    expect(resolveTeammateStatus({ unread: true, working: true })).toBe('running');
  });
  it('does not turn failed work into successful completion', () => {
    expect(resolveTeammateStatus({ unread: true, activities: [{ phase: 'error' }, { phase: 'completed' }] })).toBe('error');
  });
  it('ignores stale work offline, keeps cloud presence quiet and never invents offline from unknown', () => {
    expect(resolveTeammateStatus({ online: false, working: true })).toBe('error');
    expect(resolveTeammateStatus({ online: false, working: true, quietOffline: true })).toBe('idle');
    expect(resolveTeammateStatus({ online: null })).toBe('idle');
  });
  it('preserves the most actionable hidden entry independently of sorting', () => {
    expect(aggregateTeammateStatus(['done', 'running', 'awaiting', 'unread'])).toBe('awaiting');
    expect(aggregateTeammateStatus(['unread', 'error', 'running'])).toBe('error');
    expect(aggregateTeammateStatus([])).toBe('idle');
  });
  it('distinguishes actionable group plans from ordinary messages and never turns bot replies or errors into outer status', () => {
    const group = { speakingBotIds: [], lastMessage: { authorKind: 'user' } };
    expect(teammateGroupActivity(group).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, openPlan: { status: 'proposed' } }).phase).toBe('needs-interaction');
    expect(teammateGroupActivity({ ...group, openPlan: { status: 'waiting', currentStepStatus: 'failed' } }).phase).toBe('needs-interaction');
    expect(teammateGroupActivity({ ...group, openPlan: { status: 'running', currentStepStatus: 'failed' } }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, speakingBotIds: ['bot'] }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, lastMessage: { authorKind: 'bot' }, speakingBotIds: ['bot'] }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, teammateActivity: { phase: 'running' } }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, lastMessage: { authorKind: 'bot' }, teammateActivity: { phase: 'running' } }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, teammateActivity: { phase: 'error' } }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, lastMessage: { authorKind: 'bot' }, teammateActivity: { phase: 'error' } }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, lastMessage: { authorKind: 'bot' }, teammateActivity: { phase: 'completed' } }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, teammateActivity: { phase: 'needs-interaction' } }).phase).toBe('needs-interaction');
    expect(teammateGroupActivity({ ...group, archived: true, speakingBotIds: ['bot'] }).phase).toBe('idle');
  });
});

it('surfaces only own actionable needs-interaction and never turns ordinary completions or failures into outer group status', () => {
  const input = { executions: [{ status: 'succeeded', updated_at: '2026-10-29T01:00:00Z' }], plans: [], lastMessageAt: Date.parse('2026-10-29T00:59:59Z') };
  expect(teammateChatActivity(input).phase).toBe('idle');
  expect(teammateChatActivity({ ...input, lastMessageAt: Date.parse('2026-10-29T01:01:00Z') }).phase).toBe('idle');
  expect(teammateChatActivity({ ...input, executions: [{ status: 'failed', updated_at: '2026-10-29T01:00:00Z' }] }).phase).toBe('idle');
  const failedAndRunning = { ...input, executions: [
    { status: 'failed', updated_at: '2026-10-29T01:00:00Z' }, { status: 'running' },
  ] };
  expect(teammateChatActivity(failedAndRunning).phase).toBe('idle');
  expect(teammateChatActivity({ ...failedAndRunning, lastMessageAt: Date.parse('2026-10-29T01:01:00Z') }).phase).toBe('idle');
  expect(teammateChatActivity({ ...failedAndRunning, plans: [{ status: 'waiting', creator_id: 'self' }], selfId: 'self' }).phase).toBe('needs-interaction');
  expect(teammateChatActivity({ ...failedAndRunning, plans: [{ status: 'waiting', creator_id: 'peer' }], selfId: 'self' }).phase).toBe('idle');
  expect(teammateChatActivity({ ...failedAndRunning, plans: [{ status: 'proposed', creator_id: 'peer' }], selfId: 'self' }).phase).toBe('idle');
  expect(teammateChatActivity({ ...input, executions: [{ status: 'needs_input' }, { status: 'running' }] }).phase).toBe('needs-interaction');
  expect(teammateChatActivity({ ...input, plans: [{ status: 'waiting' }] }).phase).toBe('needs-interaction');
  expect(teammateChatActivity({ ...input, plans: [{ status: 'proposed' }] }).phase).toBe('needs-interaction');
  expect(teammateChatActivity({ ...input, archived: true, plans: [{ status: 'waiting' }] }).phase).toBe('idle');
});

describe('group mention and interaction scoping', () => {
  it('matches only unread mentions directed to selfId', () => {
    expect(isUnreadGroupMentionForSelf({ id: 'm1', mentions: ['self'] }, 'self')).toBe(true);
    expect(isUnreadGroupMentionForSelf({ id: 'm1', mentions: ['peer'] }, 'self')).toBe(false);
    expect(isUnreadGroupMentionForSelf({ id: 'm1', mentions: ['self'] }, 'self', ['m1'])).toBe(false);
    expect(isUnreadGroupMentionForSelf({ id: 'm1', mentions: ['self'] }, '')).toBe(false);
  });

  it('scopes needs_input interactions to self, own bots, own masks, and own plans', () => {
    const memberById = new Map([
      ['cindy', { assistant: true, isOwned: false }],
      ['my-bot', { assistant: false, isOwned: true }],
      ['peer-bot', { assistant: false, isOwned: false }],
    ]);
    const relevant = (row: { bot_id?: string; requester_id?: string; mask_owner_id?: string; plan_id?: string | null }, planCreatorId?: string) =>
      isRelevantBotGroupInteraction(row, { selfId: 'self', member: row.bot_id ? memberById.get(row.bot_id) : undefined, planCreatorId });
    expect(relevant({ bot_id: 'peer-bot', requester_id: 'peer' })).toBe(false);
    expect(relevant({ bot_id: 'cindy', requester_id: 'peer' })).toBe(false);
    expect(relevant({ bot_id: 'my-bot', requester_id: 'peer', mask_owner_id: 'peer' })).toBe(false);
    expect(relevant({ bot_id: 'my-bot', requester_id: 'peer' })).toBe(true);
    expect(relevant({ bot_id: 'peer-bot', requester_id: 'self' })).toBe(true);
    expect(relevant({ bot_id: 'cindy', requester_id: 'self' })).toBe(true);
    expect(relevant({ bot_id: 'peer-bot', requester_id: 'peer', plan_id: 'p1' }, 'self')).toBe(true);
    expect(relevant({})).toBe(true);
  });
});

describe('group roster previews during execution', () => {
  const members = [
    { botId: 'cindy', assistant: true, isOwned: false },
    { botId: 'my-bot', assistant: false, isOwned: true },
    { botId: 'peer-bot', assistant: false, isOwned: false },
  ];

  it.each([
    { label: 'peer-requested Cindy', executions: [{ status: 'running', bot_id: 'cindy', requester_id: 'peer' }], plans: [] },
    { label: 'self-requested Cindy', executions: [{ status: 'running', bot_id: 'cindy', requester_id: 'self' }], plans: [] },
    { label: 'peer companion even if requested by self', executions: [{ status: 'running', bot_id: 'peer-bot', requester_id: 'self' }], plans: [] },
    { label: 'own companion even if requested by peer', executions: [{ status: 'running', bot_id: 'my-bot', requester_id: 'peer' }], plans: [] },
    { label: 'peer Cindy alongside own companion', executions: [{ status: 'running', bot_id: 'cindy', requester_id: 'peer' }, { status: 'queued', bot_id: 'my-bot', requester_id: 'self' }], plans: [] },
    { label: 'own personal mask', executions: [{ status: 'running', bot_id: 'hidden-mask', mask_owner_id: 'self' }], plans: [] },
    { label: 'peer running plan step', executions: [], plans: [{ id: 'p1', status: 'running', creator_id: 'peer', current_step: 0, steps: [{ position: 0, botId: 'peer-bot', status: 'running' }] }] },
    { label: 'own running plan step', executions: [], plans: [{ id: 'p1', status: 'running', creator_id: 'peer', current_step: 0, steps: [{ position: 0, botId: 'my-bot', status: 'running' }] }] },
  ])('teammateChatActivity stays idle for $label', ({ executions, plans }) => {
    expect(teammateChatActivity({ executions, plans }).phase).toBe('idle');
  });

  it.each([
    { label: 'peer-requested Cindy', speaker: { botId: 'cindy', executionId: 'e1', isSelfRequested: false, activity: 'reply' as const } },
    { label: 'self-requested Cindy', speaker: { botId: 'cindy', executionId: 'e1', isSelfRequested: true, activity: 'reply' as const } },
    { label: 'peer companion', speaker: { botId: 'peer-bot', executionId: 'e2', isSelfRequested: true, activity: 'reply' as const } },
    { label: 'own companion', speaker: { botId: 'my-bot', executionId: 'e3', isSelfRequested: false, activity: 'reply' as const } },
  ])('teammateGroupActivity server fallback stays idle for $label', ({ speaker }) => {
    expect(teammateGroupActivity({
      serverBacked: true,
      members,
      speakingBotIds: [speaker.botId],
      round: { speakers: [speaker] },
    }).phase).toBe('idle');
  });
});

describe('inline group failure relevance', () => {
  const memberById = new Map([
    ['cindy', { assistant: true, isOwned: false }],
    ['my-bot', { assistant: false, isOwned: true }],
    ['peer-bot', { assistant: false, isOwned: false }],
  ]);
  const relevant = (row: { bot_id?: string; requester_id?: string; mask_owner_id?: string; plan_id?: string | null }, planCreatorId?: string) =>
    isRelevantBotGroupFailure(row, { selfId: 'self', member: row.bot_id ? memberById.get(row.bot_id) : undefined, planCreatorId });

  it.each([
    { label: 'peer asking peer companion', row: { bot_id: 'peer-bot', requester_id: 'peer' }, expected: false },
    { label: 'peer asking group Cindy', row: { bot_id: 'cindy', requester_id: 'peer' }, expected: false },
    { label: 'peer personal mask', row: { bot_id: 'my-bot', requester_id: 'peer', mask_owner_id: 'peer' }, expected: false },
    { label: 'peer asking own companion', row: { bot_id: 'my-bot', requester_id: 'peer' }, expected: true },
    { label: 'self asking peer companion', row: { bot_id: 'peer-bot', requester_id: 'self' }, expected: true },
    { label: 'self asking group Cindy', row: { bot_id: 'cindy', requester_id: 'self' }, expected: true },
    { label: 'own personal mask', row: { bot_id: 'hidden-mask', mask_owner_id: 'self' }, expected: true },
    { label: 'self-created plan with peer step', row: { bot_id: 'peer-bot', requester_id: 'peer', plan_id: 'p1' }, planCreatorId: 'self', expected: true },
  ])('scopes inline failure relevance for $label', ({ row, planCreatorId, expected }) => {
    expect(relevant(row, planCreatorId)).toBe(expected);
  });
});
