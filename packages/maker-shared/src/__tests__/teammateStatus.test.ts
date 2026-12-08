import { describe, expect, it } from 'vitest';
import { aggregateTeammateStatus, isRelevantBotGroupFailure, resolveTeammateStatus, selectActiveOwnGroupFailures, teammateGroupActivity, teammateChatActivity } from '../teammateStatus';

describe('teammate avatar status', () => {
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
  it('distinguishes actionable group plans, ordinary human messages and archived activity without surfacing running', () => {
    const group = { speakingBotIds: [], lastMessage: { authorKind: 'user' } };
    expect(teammateGroupActivity(group).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, openPlan: { status: 'proposed' } }).phase).toBe('needs-interaction');
    expect(teammateGroupActivity({ ...group, openPlan: { status: 'waiting', currentStepStatus: 'failed' } }).phase).toBe('needs-interaction');
    expect(teammateGroupActivity({ ...group, speakingBotIds: ['bot'] }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, lastMessage: { authorKind: 'bot' }, speakingBotIds: ['bot'] }).phase).toBe('completed');
    expect(teammateGroupActivity({ ...group, teammateActivity: { phase: 'running' } }).phase).toBe('idle');
    expect(teammateGroupActivity({ ...group, lastMessage: { authorKind: 'bot' }, teammateActivity: { phase: 'running' } }).phase).toBe('completed');
    expect(teammateGroupActivity({ ...group, archived: true, speakingBotIds: ['bot'] }).phase).toBe('idle');
  });
});

it('uses server executions instead of unread messages and ignores stale terminal or in-progress runs', () => {
  const input = { executions: [{ status: 'succeeded', updated_at: '2026-10-29T01:00:00Z' }], plans: [], lastMessageAt: Date.parse('2026-10-29T00:59:59Z') };
  expect(teammateChatActivity(input).phase).toBe('completed');
  expect(teammateChatActivity({ ...input, lastMessageAt: Date.parse('2026-10-29T01:01:00Z') }).phase).toBe('idle');
  expect(teammateChatActivity({ ...input, executions: [{ status: 'failed', updated_at: '2026-10-29T01:00:00Z' }] }).phase).toBe('error');
  const failedAndRunning = { ...input, executions: [
    { status: 'failed', updated_at: '2026-10-29T01:00:00Z' }, { status: 'running' },
  ] };
  expect(teammateChatActivity(failedAndRunning).phase).toBe('error');
  expect(teammateChatActivity({ ...failedAndRunning, lastMessageAt: Date.parse('2026-10-29T01:01:00Z') }).phase).toBe('error');
  expect(teammateChatActivity({ ...failedAndRunning, plans: [{ status: 'waiting' }] }).phase).toBe('needs-interaction');
  expect(teammateChatActivity({ ...input, executions: [{ status: 'needs_input' }, { status: 'running' }] }).phase).toBe('needs-interaction');
  expect(teammateChatActivity({ ...input, plans: [{ status: 'waiting' }] }).phase).toBe('needs-interaction');
});

it('retires only failures belonging to a known closed plan', () => {
  const failed = { status: 'failed', plan_id: 'stopped-plan', updated_at: '2026-10-29T01:00:00Z' };
  const input = { executions: [failed], plans: [{ id: 'stopped-plan', status: 'stopped' }], lastMessageAt: 0 };
  expect(teammateChatActivity(input).phase).toBe('idle');
  expect(failed.status).toBe('failed');
  expect(teammateChatActivity({ ...input, plans: [] }).phase).toBe('error');
  expect(teammateChatActivity({ ...input, executions: [...input.executions,
    { ...failed, plan_id: 'new-plan' }] }).phase).toBe('error');
  expect(teammateChatActivity({ ...input, executions: [...input.executions,
    { status: 'needs_input', plan_id: 'stopped-plan' }] }).phase).toBe('needs-interaction');
  for (const status of ['proposed', 'waiting']) {
    expect(teammateChatActivity({ ...input, plans: [{ id: 'stopped-plan', status }] }).phase).toBe('needs-interaction');
  }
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

describe('group failure relevance and read acknowledgement', () => {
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
  ])('scopes group failure alerts for $label', ({ row, planCreatorId, expected }) => {
    const updated_at = '2026-10-29T01:00:00Z';
    expect(teammateChatActivity({
      executions: [{ status: 'failed', updated_at, ...row }],
      plans: [],
      lastMessageAt: Date.parse('2026-10-29T00:59:59Z'),
      isRelevantFailure: candidate => relevant(candidate, planCreatorId),
    }).phase).toBe(expected ? 'error' : 'idle');
  });

  it('clears acknowledged failures while surfacing newer ones', () => {
    const first = '2026-10-29T01:00:00Z';
    const second = '2026-10-29T01:05:00Z';
    const base = {
      plans: [],
      lastMessageAt: Date.parse('2026-10-29T00:59:59Z'),
      isRelevantFailure: (row: { bot_id?: string; requester_id?: string; mask_owner_id?: string; plan_id?: string | null }) => relevant(row),
    };
    expect(teammateChatActivity({
      ...base,
      executions: [{ id: 'seen', status: 'failed', updated_at: first, bot_id: 'my-bot', requester_id: 'peer' }],
      isAcknowledgedFailure: (row, at) => row.id === 'seen' && at <= Date.parse(first),
    }).phase).toBe('idle');
    expect(teammateChatActivity({
      ...base,
      executions: [
        { id: 'unseen', status: 'failed', updated_at: first, bot_id: 'my-bot', requester_id: 'peer' },
        { id: 'seen', status: 'failed', updated_at: second, bot_id: 'my-bot', requester_id: 'peer' },
      ],
      isAcknowledgedFailure: (row, at) => row.id === 'seen' && at <= Date.parse(second),
    }).phase).toBe('error');
  });

  // Unit: selectActiveOwnGroupFailures supersedes retried/succeeded pairs and keeps buried/thread own failures for locate.
  // Gap: prior tests did not cover same-(source_message_id, bot_id) superseding or buried failures before lastMessageAt.
  // Minimal failing input: a failed execution followed by a newer succeeded retry for the same (source_message_id, bot_id).
  it('supersedes retried failures and retains buried own failures sorted newest-first', () => {
    const t1 = '2026-10-29T01:00:00Z';
    const t2 = '2026-10-29T01:02:00Z';
    const t3 = '2026-10-29T01:05:00Z';
    const executions = [
      { id: 'f-retried', source_message_id: 'm1', bot_id: 'my-bot', requester_id: 'self', status: 'failed', updated_at: t1 },
      { id: 's-retry', source_message_id: 'm1', bot_id: 'my-bot', requester_id: 'self', status: 'succeeded', updated_at: t2 },
      { id: 'f-peer', source_message_id: 'm2', bot_id: 'peer-bot', requester_id: 'peer', status: 'failed', updated_at: t3 },
      { id: 'f-buried', source_message_id: 'm3', bot_id: 'cindy', requester_id: 'self', status: 'failed', updated_at: t1 },
      { id: 'f-owned', source_message_id: 'm4', bot_id: 'my-bot', requester_id: 'peer', status: 'failed', updated_at: t3 },
    ];
    const active = selectActiveOwnGroupFailures({ executions, plans: [], isRelevantFailure: relevant });
    expect(active.map(entry => entry.execution.id)).toEqual(['f-owned', 'f-buried']);
    expect(selectActiveOwnGroupFailures({
      executions: executions.slice(0, 2),
      plans: [],
      isRelevantFailure: relevant,
    })).toEqual([]);
  });
});
