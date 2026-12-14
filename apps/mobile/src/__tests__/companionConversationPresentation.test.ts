import { redactMessageRowForSharedGuest } from '../../../desktop/src/main/device-link/sharedTaskMessageOrigin';
import { HISTORY_GAP_SPLIT_MS } from '@cindy/maker-shared/history-gap';
import { expect, it } from 'vitest';
import { buildMobileMessageRenderItems } from '../session/messageRenderModel';
import { attachCompanionStartedTasks, companionConversationItems, companionProcessItems } from '../session/companionConversationPresentation';
import { projectLargeSettledToolInputs } from '../session/messageToolPayloadProjection';
import { findMobileRenderItemKeyByClientId } from '../session/messageScroll';
import type { RemoteMessage } from '../session/types';
const row = (id: string, role: RemoteMessage['role'], content: unknown, agentMeta: RemoteMessage['agentMeta'] = null): RemoteMessage => ({
  id, clientId: id, sessionId: 'chat', role, content, agentMeta, toolUseId: null, createdAt: new Date(1000 + Number(id.replace(/\D/g, '') || 0)).toISOString(),
});
const bodies = (messages: RemoteMessage[], running: boolean) => companionConversationItems(buildMobileMessageRenderItems(messages, { isSessionStreaming: running }));
const base = [row('u0', 'user', 'Help'), row('a1', 'assistant', 'Public progress'),
  row('t2', 'tool_use', { toolName: 'Read', toolUseId: 't', input: { path: 'private' } }),
  row('r3', 'tool_result', { toolUseId: 't', result: 'technical details' })];

it('folds repeated legacy recovery cards and preserves each source as a focus target', () => {
  const card = (id: string, handoff = 'Same handoff', reason = 'idle-gap', coverage = 'complete') =>
    row(id, 'assistant', '', { contextRebuild: { reason, handoff, handoffCoverage: coverage } });
  const lateCard = { ...card('late9'), createdAt: new Date(1010 + HISTORY_GAP_SPLIT_MS).toISOString() };
  const source = [
    card('old1'), card('old2'), row('u3', 'user', 'New topic'),
    card('old4'), card('old5'), card('old6', 'Different handoff'),
    card('old7', 'Different handoff', 'idle-gap', 'condensed'),
    card('old8', 'Different handoff', 'context-overflow', 'condensed'),
    card('old9'), lateCard,
  ];
  const raw = buildMobileMessageRenderItems(source);
  const items = companionProcessItems(raw, false);
  const children = items.flatMap(item => item.type === 'work_group' ? item.children : []);
  expect(children.flatMap(item => item.type === 'message' ? [item.message.source.clientId] : []))
    .toEqual(['old2', 'old5', 'old6', 'old7', 'old8', 'old9', 'late9']);
  expect(items.filter(item => item.type === 'work_group')).toHaveLength(3);
  expect(items.some(item => item.type === 'message' && item.message.body === 'New topic')).toBe(true);
  expect(findMobileRenderItemKeyByClientId(items, 'old1')).toBe(findMobileRenderItemKeyByClientId(items, 'old2'));
  expect(findMobileRenderItemKeyByClientId(items, 'old2')).not.toBeNull();
  expect(findMobileRenderItemKeyByClientId(items, 'old4')).toBe(findMobileRenderItemKeyByClientId(items, 'old5'));
  expect(raw.filter(item => item.type === 'message' && item.message.systemCardType === 'context-rebuild')).toHaveLength(9);
});
it.each([true, false])('keeps internal B2B prose hidden in streaming and reloaded companion history (%s)', running => {
  const internal = row('a1', 'assistant', 'Internal reply', { botPrivateReply: true, turnCompleted: true });
  const trace = row('a2', 'assistant', '', { botDirectMessage: {
    v: 1, threadId: 'thread', viewerBotId: 'cindy-default', peerBotId: 'peer', peerBotName: 'Peer',
    direction: 'received', sequence: 1, preview: 'Internal message',
  } });
  const source = [internal, trace, ...base.slice(2), row('a4', 'assistant', 'Owner reply', { turnCompleted: true }),
    row('e5', 'error', 'Action required')];
  const result = bodies(source, running);
  expect(JSON.stringify(result)).not.toContain('Internal reply');
  expect(JSON.stringify(result)).toContain('Owner reply');
  expect(JSON.stringify(result)).toContain('Action required');
  expect(JSON.stringify(result)).toContain('technical details');
  expect(result.some(item => item.type === 'message' && item.message.companion)).toBe(true);
  expect(internal.content).toBe('Internal reply');
});
it('keeps working prose through streaming metadata and tools, folding only after the answer', () => {
  const progress = row('a1', 'assistant', 'Checking the refresh');
  const marked = { ...progress, agentMeta: { assistantPhase: 'commentary' } };
  for (const source of [[base[0], progress], [base[0], marked], [base[0], marked, ...base.slice(2)]]) {
    expect(bodies(source, true).filter(item => item.type === 'message').map(item => item.message.body))
      .toContain('Checking the refresh');
  }
  const completed = bodies([base[0], marked, ...base.slice(2), row('a4', 'assistant', 'Done', { turnCompleted: true })], false);
  expect(completed.filter(item => item.type === 'message').map(item => item.message.body)).toEqual(['Help', 'Done']);
  expect(JSON.stringify(completed.find(item => item.type === 'work_group'))).toContain('Checking the refresh');
});
it('keeps the companion journal flat while the main timeline folds a running turn', () => {
  const source = [...base, row('a4', 'assistant', 'Second progress'),
    row('t5', 'tool_use', { toolName: 'Read', toolUseId: 't5', input: { path: 'next' } })];
  const main = buildMobileMessageRenderItems(source, { isSessionStreaming: true });
  expect(main.some(item => item.type === 'work_group' && item.openTail !== undefined)).toBe(true);
  const visible = companionProcessItems(main, true);
  const journal = visible.find(item => item.type === 'work_group' && item.teammateJournal);
  expect(journal?.type === 'work_group' && journal.children.map(child => child.key))
    .toEqual(['message-a1', 'work-t2', 'message-a4', 'work-t5']);
});
it.each(['retrying', 'completed', 'exhausted'] as const)(
  'does not promote failed sampling prose in a %s companion turn', (ending) => {
    const failed = row('a1', 'assistant', '# Failed opening\n' + 'Details '.repeat(100), {
      turnCompleted: true, turnCostUsd: 0.1, failedSamplingAttempt: {
        threadId: 'thread', turnId: 'turn', attempt: 1, itemId: 'failed',
      },
    });
    const source = [row('u0', 'user', 'Help'), failed,
      ...(ending === 'completed' ? [row('a2', 'assistant', 'Accepted intro'),
        row('a3', 'assistant', 'Accepted answer', { turnCompleted: true })]
        : ending === 'exhausted' ? [row('e2', 'error', 'Model failed')] : []),
    ];
    const visible = bodies(source, ending === 'retrying')
      .filter(item => item.type === 'message').map(item => item.message);
    expect(visible.filter(item => item.kind === 'assistant').map(item => item.body))
      .toEqual(ending === 'completed' ? ['Accepted intro', 'Accepted answer'] : []);
    expect(visible.some(item => item.source.id === 'u0')).toBe(true);
    expect(visible.some(item => item.source.role === 'error')).toBe(ending === 'exhausted');
    expect(source[1]).toBe(failed);
    expect(source[1].content).toContain('# Failed opening');
    expect(source[1].agentMeta?.failedSamplingAttempt).toBeDefined();
  });
it('keeps live work and completed process details reachable like Desktop', () => {
  const active = bodies(base, true);
  expect(active.map(item => item.type)).toEqual(['message', 'message', 'work_group']);
  expect(JSON.stringify(active)).toContain('technical details');
  const complete = bodies([...base, row('a4', 'assistant', 'Answer', { turnCompleted: true })], false);
  expect(complete.filter(item => item.type === 'message').map(item => item.message.body)).toEqual(['Help', 'Answer']);
  expect(JSON.stringify(complete)).toContain('Public progress');
  expect(base[1].content).toBe('Public progress');
});
it('keeps a provider final reply visible while streaming and after tool/history updates', () => {
  const answer = row('a1', 'assistant', 'Visible first reply', { assistantPhase: 'final_answer', isStreaming: true });
  for (const source of [[base[0], answer], [base[0], answer, ...base.slice(2)],
    [base[0], { ...answer, agentMeta: { assistantPhase: 'final_answer' } }, ...base.slice(2),
      row('a4', 'assistant', 'Done', { turnCompleted: true })]]) {
    expect(bodies(source, true).filter(item => item.type === 'message').map(item => item.message.body))
      .toContain('Visible first reply');
  }
});
it('retains an interrupted/no-final reply and the actual error', () => {
  const items = bodies([...base, row('a4', 'assistant', 'Useful partial answer'), row('e5', 'error', 'Model failed')], false);
  expect(JSON.stringify(items)).toContain('Useful partial answer');
  expect(JSON.stringify(items)).toContain('Model failed');
  expect(items.some(item => item.type === 'work_group')).toBe(true);
});
it('keeps all contiguous blocks of a sealed final answer', () => {
  const items = bodies([...base, row('a4', 'assistant', 'Part one'), row('a5', 'assistant', 'Part two', { turnCompleted: true })], false);
  const text = items.filter(item => item.type === 'message').map(item => item.message.body);
  expect(text).toEqual(['Help', 'Part one', 'Part two']);
});
it.each([false, true])('folds commentary before a directly adjacent sealed answer (running=%s)', (running) => {
  const progress = row('a1', 'assistant', 'Checking', { assistantPhase: 'commentary' });
  const final = row('a2', 'assistant', 'Done', { assistantPhase: 'final_answer', turnCompleted: true });
  expect(bodies([base[0], progress, { ...final, agentMeta: { assistantPhase: 'final_answer', isStreaming: true } }], true)
    .filter(item => item.type === 'message').map(item => item.message.body)).toEqual(['Help', 'Checking', 'Done']);
  const complete = bodies([base[0], progress, final], running);
  expect(complete.filter(item => item.type === 'message').map(item => item.message.body)).toEqual(['Help', 'Done']);
  const work = complete.find(item => item.type === 'work_group');
  expect(work).toMatchObject({ isStreaming: false });
  expect(JSON.stringify(work)).toContain('Checking');
});
it('keeps every sealed reply block after a continuation even when the main timeline folds earlier seals', () => {
  const items = bodies([...base,
    row('a4', 'assistant', 'First block'), row('a5', 'assistant', 'First reply', { turnCompleted: true }),
    row('t6', 'tool_use', { toolName: 'Read', toolUseId: 't6', input: { path: 'private' } }),
    row('r7', 'tool_result', { toolUseId: 't6', result: 'more technical details' }),
    row('a8', 'assistant', 'Second reply', { turnCompleted: true }),
  ], false);
  const text = items.filter(item => item.type === 'message').map(item => item.message.body);
  expect(text).toEqual(['Help', 'First block', 'First reply', 'Second reply']);
});
it('keeps delivered attachments without their preamble', () => {
  const items = bodies([...base, row('a4', 'assistant', '![Picture](https://example.com/picture.png)')], false);
  expect(JSON.stringify(items)).toContain('picture.png');
  expect(items.filter(item => item.type === 'message').map(item => item.message.body)).not.toContain('Public progress');
  expect(JSON.stringify(items)).toContain('Public progress');
});
it('retains required questions and plan decisions in the actual message projection', () => {
  const items = bodies([...base,
    row('q4', 'ask_user', { status: 'answered', question: 'Which document?', reply: 'The brief' }),
    row('p5', 'plan_review', { plan: 'Review the brief', status: 'approved' }),
  ], false);
  expect(items.filter(item => item.type === 'message').map(item => item.message.kind))
    .toEqual(['user', 'assistant', 'ask_user', 'plan_review']);
  expect(JSON.stringify(items)).toContain('Which document?');
  expect(JSON.stringify(items)).toContain('Review the brief');
});

it.each([false, true])('does not seal old commentary across an unloaded history gap (streaming=%s)', (running) => {
  const at = (message: RemoteMessage, time: number) => ({ ...message, createdAt: new Date(time).toISOString() });
  const currentStart = 1000 + HISTORY_GAP_SPLIT_MS + 1;
  const messages = [
    at(row('a1', 'assistant', 'Old commentary'), 1000),
    at(row('a2', 'assistant', 'Current answer, first part'), currentStart),
    at(row('a3', 'assistant', 'Current answer, last part', { turnCompleted: true }), currentStart + 1),
  ];
  const texts = (source: RemoteMessage[]) => bodies(source, running)
    .filter(item => item.type === 'message').map(item => item.message.body);
  expect(texts(messages)).toEqual(['Old commentary', 'Current answer, first part', 'Current answer, last part']);
  expect(texts([messages[0], at(row('u2', 'user', 'New question'), currentStart - 1), ...messages.slice(1)]))
    .toEqual(['Old commentary', 'New question', 'Current answer, first part', 'Current answer, last part']);
});

const receipt = row('r6', 'assistant', '', { botCollaboration: {
  v: 1, role: 'delegation-result', delegationId: 'job', fromBotId: 'bot', fromBotName: 'Aster',
  toBotId: null, toBotName: '', parentSessionId: 'chat', childSessionId: 'child', objective: 'Brief',
  result: { runSequence: 1, status: 'completed', text: 'The completed brief', artifacts: [] },
} });
it.each([false, true])('keeps progress until a final reply even when a result receipt arrives (streaming=%s)', (running) => {
  const items = bodies([...base, receipt], running);
  expect(JSON.stringify(items)).toContain('The completed brief');
  expect(JSON.stringify(items)).toContain('Public progress');
});
it.each([false, true])('does not suppress an older reply across a history gap before a receipt (streaming=%s)', (running) => {
  const oldReply = row('a1', 'assistant', 'Earlier useful reply');
  const laterReceipt = { ...receipt, createdAt: new Date(1001 + HISTORY_GAP_SPLIT_MS + 1).toISOString() };
  const messages = [oldReply, laterReceipt];
  for (const source of [messages, [oldReply, { ...row('u2', 'user', 'New request'), createdAt: laterReceipt.createdAt }, laterReceipt]]) {
    const items = bodies(source, running);
    expect(JSON.stringify(items)).toContain('Earlier useful reply');
    expect(JSON.stringify(items)).toContain('The completed brief');
  }
});
it.each([{ turnCompleted: true }, { turnUsageDetails: { totalTokens: 12 } }])('keeps persisted and live answers with completion seal %j', (seal) => {
  const complete = [...base, row('a7', 'assistant', 'Delivered answer', seal)];
  for (const running of [true, false]) {
    const items = bodies(complete, running);
    expect(items.filter(item => item.type === 'message').map(item => item.message.body)).toEqual(['Help', 'Delivered answer']);
    expect(items.some(item => item.type === 'work_group')).toBe(true);
  }
});

it('drops persisted auto-resume separators like Desktop, keeping only the live reconnect card', () => {
  const resumed = [...base, row('u4', 'user', 'continue', { autoResume: true, autoResumeInfo: { attempt: 1, maxAttempts: 3 } }),
    row('a5', 'assistant', 'Answer', { turnCompleted: true })];
  const isResumeCard = (item: ReturnType<typeof bodies>[number]) => item.type === 'message' && item.message.systemCardType === 'auto-resume';
  expect(buildMobileMessageRenderItems(resumed, { isSessionStreaming: false }).some(isResumeCard)).toBe(true);
  const items = bodies(resumed, false);
  expect(items.some(isResumeCard)).toBe(false);
  expect(items.filter(item => item.type === 'message').map(item => item.message.body)).toEqual(['Help', 'Answer']);
  expect(JSON.stringify(items)).toContain('Public progress');
  const live = companionConversationItems(buildMobileMessageRenderItems(base, {
    isSessionStreaming: true, autoResumePending: { attempt: 2, maxAttempts: 3 },
  }));
  expect(live.filter(isResumeCard)).toHaveLength(1);
});

it('attaches exact frozen results to their final reply across reload and keeps unbound receipts', () => {
  const card = { v: 1, role: 'delegation-result', delegationId: 'job', fromBotId: 'bot', fromBotName: 'Cindy',
    toBotId: null, toBotName: '', parentSessionId: 'chat', childSessionId: 'child', objective: 'Report',
    result: { runSequence: 1, status: 'completed', text: 'Frozen result', artifacts: [] } };
  const input = [row('r1', 'assistant', 'Frozen result', { botCollaboration: card }),
    row('u2', 'user', 'Include priorities'), row('a3', 'assistant', 'Checking'),
    row('t4', 'tool_use', { toolName: 'Read', toolUseId: 't4', input: {} }),
    row('a5', 'assistant', 'Summary', { turnCompleted: true, botTaskResults: [card] })];
  const projected = bodies(input, false).filter(item => item.type === 'message');
  expect(projected.map(item => item.message.body)).toEqual(['Include priorities', 'Summary']);
  expect(projected.at(-1)?.message.source.agentMeta?.botTaskResults).toEqual([card]);
  expect(bodies(input.slice(0, -1), false).some(item => item.type === 'message' && item.message.companion)).toBe(true);
  expect(bodies([input[0], row('a6', 'assistant', 'Other reply', { turnCompleted: true })], false)
    .some(item => item.type === 'message' && item.message.companion)).toBe(true);
});

it('keeps explicit group private deliveries while the private model works and after later replies', () => {
  const messages = [row('g1', 'assistant', 'Group delivery', { sourceGroup: { groupId: 'g-1' } }), ...base];
  const text = (rows: RemoteMessage[], running: boolean) => bodies(rows, running)
    .filter(item => item.type === 'message').map(item => item.message.body);
  expect(text(messages, true)).toContain('Group delivery');
  expect(text([...messages, row('a4', 'assistant', 'Answer', { turnCompleted: true })], false)).toContain('Group delivery');
});

it.each([true, false])('keeps guest-safe explicit delivery without sealing adjacent progress (running=%s)', (running) => {
  const messages = [row('u0', 'user', 'Help'), row('a1', 'assistant', 'Before'),
    row('g2', 'assistant', 'Private delivery', { sourceGroup: { groupId: 'private-group', name: 'Secret group' } }),
    row('a3', 'assistant', 'After'),
    row('t4', 'tool_use', { toolName: 'Read', toolUseId: 't4', input: {} }),
    ...(!running ? [row('a5', 'assistant', 'Final reply', { turnCompleted: true })] : []),
  ].map(redactMessageRowForSharedGuest);
  expect(messages[2].agentMeta).toEqual({ explicitDelivery: true });
  expect(JSON.stringify(messages)).not.toMatch(/private-group|Secret group/);
  const text = bodies(messages, running).filter(item => item.type === 'message').map(item => item.message.body);
  expect(text).toContain('Private delivery');
  expect(text.includes('Before')).toBe(running);
  expect(text.includes('After')).toBe(running);
});
it('keeps a component progress answer visible before finalization and later tool calls', () => {
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, op: 'create', id: 'heading', kind: 'heading', props: { text: 'Result' } }) + '\n';
  const source = [row('u0', 'user', 'Help'), row('a1', 'assistant', content, { assistantPhase: 'commentary' }), ...base.slice(2)];
  const result = bodies(source, true);
  expect(result.some(item => item.type === 'message' && item.message.body === content)).toBe(true);
});

it('keeps the standard mobile switch card outside process disclosures', async () => {
  const { companionProcessItems } = await import('../session/companionConversationPresentation');
  const stages = [base.slice(0, 1).concat(row('a1', 'assistant', 'Checking', { assistantPhase: 'commentary' })),
    base, [...base, row('s4', 'agent_switch', { fromAgentKind: 'codex', toAgentKind: 'pi' }), row('a5', 'assistant', 'Continuing', { assistantPhase: 'commentary' })]];
  const keys = stages.map((source, index) => {
    const items = companionProcessItems(buildMobileMessageRenderItems(source, { isSessionStreaming: true }), true);
    expect(items.filter(item => item.type === 'work_group')).toHaveLength(index === 2 ? 2 : 1);
    return items.find(item => item.type === 'work_group')!.key;
  });
  expect(new Set(keys).size).toBe(1);
  const done = companionProcessItems(buildMobileMessageRenderItems([...stages[2], row('a6', 'assistant', 'Result', { turnCompleted: true })], { isSessionStreaming: false }), false);
  expect(done.find(item => item.type === 'work_group')?.key).toBe(keys[0]);
  expect(done.flatMap(item => item.type === 'message' && !item.message.systemCardType ? [item.message.body] : [])).toEqual(['Help', 'Result']);
  expect(done.some(item => item.type === 'message' && item.message.systemCardType === 'agent-switch')).toBe(true);
  expect(JSON.stringify(done)).toContain('technical details');
  expect(JSON.stringify(done)).toContain('Continuing');
});

it('retains the first thinking-only work before any progress text', async () => {
  const { companionProcessItems } = await import('../session/companionConversationPresentation');
  const source = [row('u0', 'user', 'Help'), row('w1', 'thinking', { text: 'Initial work', durationMs: 1 }),
    row('a2', 'assistant', 'Checking', { assistantPhase: 'commentary' }),
    row('w3', 'thinking', { text: 'More work', durationMs: 1 }), row('a4', 'assistant', 'Result', { turnCompleted: true })];
  const initial = companionProcessItems(buildMobileMessageRenderItems(source.slice(0, 2), { isSessionStreaming: true }), true);
  expect(initial.filter(item => item.type === 'work_group')).toHaveLength(1);
  expect(JSON.stringify(initial)).toContain('Initial work');
  for (const running of [false, true]) {
    const raw = buildMobileMessageRenderItems(source, { isSessionStreaming: running });
    const items = companionProcessItems(raw, running);
    expect(items.filter(item => item.type === 'work_group')).toHaveLength(1);
    expect(JSON.stringify(items.find(item => item.type === 'work_group'))).toContain('Initial work');
    expect(items.filter(item => item.type === 'message').map(item => item.message.body)).toEqual(['Help', 'Result']);
  }
});

it('attaches send_to_session started tasks to companion replies and keeps standalone rows without a reply', () => {
  const sendTool = (id: string, toolUseId: string, toolName: string, input: unknown, receipt: Record<string, unknown>): RemoteMessage[] => [
    row(id, 'tool_use', { toolName, toolUseId, input }),
    { ...row(`${id}-res`, 'tool_result', JSON.stringify(receipt)), toolUseId },
  ];

  const turnWithReply: RemoteMessage[] = [
    row('u1', 'user', '盘点模型配置入口'),
    ...sendTool('t2', 'send-1', 'mcp__cindy_helper__call_tool', { name: 'send_to_session', args: { message: 'x'.repeat(35_000) } },
      { ok: true, target_session_id: 's-a', target_title: '模型入口盘点', wake_kind: 'created' }),
    ...sendTool('t3', 'send-2', 'mcp:cindy_helper:call_tool', JSON.stringify({ name: 'send_to_session', args: {} }),
      { ok: true, target_session_id: 's-a', target_title: '模型入口盘点（更新）', wake_kind: 'woken' }),
    ...sendTool('t4', 'send-3', 'send_to_session', {},
      { ok: true, target_session_id: 's-b', target_title: '跟进检查', wake_kind: 'woken' }),
    row('a5', 'assistant', '已在 Cindy 项目启动任务。', { turnCompleted: true }),
    row('u6', 'user', '再来一个'),
    ...sendTool('t7', 'send-4', 'mcp__cindy_helper__call_tool', null,
      { ok: true, target_session_id: 's-c', target_title: '后台排查', wake_kind: 'provisioning' }),
  ];

  const projected = projectLargeSettledToolInputs(turnWithReply);
  const items = companionProcessItems(buildMobileMessageRenderItems(projected, { isSessionStreaming: true }), true);
  const reply = items.find((item) => item.type === 'message' && item.message.source.clientId === 'a5');
  expect(reply?.type === 'message' ? reply.message.botStartedTasks : null).toEqual([
    { sessionId: 's-a', title: '模型入口盘点（更新）', created: true },
    { sessionId: 's-b', title: '跟进检查', created: false },
  ]);
  const standalone = items.filter((item) => item.type === 'bot_started_tasks');
  expect(standalone).toEqual([
    {
      type: 'bot_started_tasks',
      key: 'started-tasks-u6',
      tasks: [{ sessionId: 's-c', title: '后台排查', created: true }],
    },
  ]);
});

it.each([HISTORY_GAP_SPLIT_MS, HISTORY_GAP_SPLIT_MS + 1])('places task receipts on the correct side of a %i ms history gap', gap => {
  const tool = row('t1', 'tool_use', { toolName: 'send_to_session', toolUseId: 'send', input: {} });
  const receipt = { ...row('r2', 'tool_result', JSON.stringify({ ok: true, target_session_id: 'old-task' })), toolUseId: 'send' };
  const reply = { ...row('a3', 'assistant', 'Answer', { turnCompleted: true }),
    createdAt: new Date(Date.parse(receipt.createdAt) + gap).toISOString() };
  const items = companionProcessItems(buildMobileMessageRenderItems([tool, receipt, reply]), false);
  const replyIndex = items.findIndex(item => item.type === 'message' && item.message.body === 'Answer');
  const answer = items[replyIndex];
  if (gap > HISTORY_GAP_SPLIT_MS) {
    expect(items[replyIndex - 1]).toMatchObject({ type: 'bot_started_tasks', tasks: [{ sessionId: 'old-task' }] });
    expect(answer).not.toHaveProperty('message.botStartedTasks');
  } else {
    expect(answer).toMatchObject({ message: { botStartedTasks: [{ sessionId: 'old-task' }] } });
  }
});

it('attaches send_to_session receipts directly on ordinary task timelines and preserves shared task_link', () => {
  const sharedLink = 'cindy://session/s-shared?device=shared:host-1';
  const ordinaryTurn: RemoteMessage[] = [
    row('u1', 'user', '回传结果'),
    row('t2', 'tool_use', { toolName: 'mcp__cindy_helper__call_tool', toolUseId: 'send-q', input: { name: 'send_to_session', args: {} } }),
    { ...row('r2', 'tool_result', JSON.stringify({ ok: true, target_session_id: 'origin-task', target_title: '原任务标题', wake_kind: 'queued' })), toolUseId: 'send-q' },
    row('t3', 'tool_use', { toolName: 'send_to_session', toolUseId: 'send-s', input: {} }),
    { ...row('r3', 'tool_result', JSON.stringify({ ok: true, target_session_id: 's-shared', task_link: sharedLink, target_title: '共享原任务', wake_kind: 'queued' })), toolUseId: 'send-s' },
    row('a4', 'assistant', '完成，结果已发送至原任务，目前已入队。', { turnCompleted: true }),
  ];
  const items = attachCompanionStartedTasks(buildMobileMessageRenderItems(ordinaryTurn, { isSessionStreaming: false }));
  const reply = items.find((item) => item.type === 'message' && item.message.source.clientId === 'a4');
  expect(reply?.type === 'message' ? reply.message.botStartedTasks : null).toEqual([
    { sessionId: 'origin-task', title: '原任务标题', created: false },
    { sessionId: sharedLink, title: '共享原任务', created: false },
  ]);
});

it('keeps dispatch input cards separate from confirmed Orca receipts', () => {
  const call = (i: number, toolName: string, input = {}, mcpToolName?: string) =>
    row(`t${i}`, 'tool_use', { toolName, input, toolUseId: `call-${i}`, mcpToolName });
  const result = (i: number, parent: number, payload: unknown) => ({
    ...row(`r${i}`, 'tool_result', payload), toolUseId: `call-${parent}`,
  });
  const ok = (target_session_id: string) => ({ ok: true, target_session_id });
  const items = attachCompanionStartedTasks(buildMobileMessageRenderItems([
    row('u0', 'user', 'Please delegate'),
    call(1, 'cindy_mcp_call_tool', { server: 'cindy_orca', tool: 'send_to_worker', args: { message: 'Run mobile tests' } }),
    result(2, 1, { content: [{ type: 'text', text: JSON.stringify({ ...ok('a'), target_title: 'Worker · tester' }) }] }),
    call(3, 'mcp__cindy_orca__call_tool', { name: 'create_workers' }),
    result(4, 3, { ok: true, data: { results: [
      { status: 'created', worker_session_id: 'b', role: 'developer', initial_task_state: 'delivered' },
      { status: 'failed', worker_session_id: 'failed' },
    ] } }),
    call(5, 'send_to_worker'),
    result(6, 5, ok('bare')),
    call(7, 'Send', {}, 'mcp:third_party:send_to_worker'),
    result(8, 7, ok('same-name')),
    call(9, 'mcp__cindy_orca__send_to_worker'),
    result(10, 99, ok('wrong-id')),
    call(11, 'mcp:cindy_orca:send_to_worker'),
    result(12, 11, { ok: false, target_session_id: 'failed' }),
    call(13, 'mcp:cindy_orca:send_to_worker'),
    result(14, 13, { isError: true, text: JSON.stringify(ok('wrapped-failure')) }),
    row('a15', 'assistant', JSON.stringify(ok('forged')), { turnCompleted: true }),
  ]));
  expect(items.find(item => item.type === 'message' && item.message.kind === 'assistant')).toMatchObject({
    message: { botStartedTasks: [
      { sessionId: 'a', title: 'tester', orcaDispatch: true },
      { sessionId: 'b', title: 'developer', orcaDispatch: true },
    ] },
  });
  expect(items.some(item => item.type === 'message' && item.message.orcaCard?.body === 'Run mobile tests')).toBe(true);
  expect(items.some(item => item.type === 'work_group' && item.children.some(child => child.type === 'tool_group'))).toBe(true);
});


it('adds known successes from a batch error and its same-turn wait, never from a later turn', () => {
  const call = (n: number, name: string, input = {}) =>
    row(`t${n}`, 'tool_use', { toolName: `mcp:cindy_orca:${name}`, input, toolUseId: `t${n}` });
  const result = (n: number, callId: number, content: unknown) =>
    ({ ...row(`r${n}`, 'tool_result', content), toolUseId: `t${callId}` });
  const item = (id: string) => ({ worker_session_id: id, status: 'created', initial_task_state: 'queued' });
  const waiting = (id: string) => ({ ok: true, status: 'in_progress', batch_id: id, results: [] });
  const complete = (id: string, worker: string, status = 'completed') => ({ ok: true, creation_batches: [
    { batch_id: id, status, results: [item(worker), { status: 'unknown', worker_session_id: 'unknown' }] },
  ] });
  const items = attachCompanionStartedTasks(buildMobileMessageRenderItems([
    row('u0', 'user', 'Delegate'),
    call(1, 'create_workers'),
    result(2, 1, { isError: true, content: [{ type: 'text', text: JSON.stringify({
      ok: false, errorCode: 'HOST_NOT_READY', data: { results: [
        item('partial'), { status: 'failed', errorCode: 'HOST_NOT_READY' }, { status: 'skipped' },
      ] },
    }) }] }),
    call(3, 'create_workers'), result(4, 3, waiting('slow')),
    row('u5', 'user', 'Also run the smoke tests', { delivery: 'steer' }),
    call(5, 'list_workers', { wait_for_batch: 'slow' }), result(6, 5, complete('different', 'wrong')),
    call(7, 'list_workers', { wait_for_batch: 'slow' }), result(8, 7, complete('slow', 'already-queued', 'in_progress')),
    call(9, 'list_workers', { wait_for_batch: 'slow' }), result(10, 9, complete('slow', 'before-interruption', 'interrupted')),
    call(11, 'list_workers', { wait_for_batch: 'slow' }), result(12, 11, complete('slow', 'finished')),
    call(13, 'create_workers'), result(14, 13, waiting('leftover')),
    row('a15', 'assistant', 'Done', { turnCompleted: true }),
    row('u16', 'user', 'Next'),
    call(17, 'list_workers', { wait_for_batch: 'leftover' }), result(18, 17, complete('leftover', 'previous')),
    row('a19', 'assistant', 'No new work', { turnCompleted: true }),
  ]));
  expect(items.flatMap(item => item.type === 'message' && item.message.botStartedTasks
    ? [[item.message.source.id, item.message.botStartedTasks.map(task => task.sessionId)]] : []))
    .toEqual([['a15', ['partial', 'already-queued', 'before-interruption', 'finished']]]);
});

it('keeps unknown work group durations undefined and spans standalone commentary from user to reply', () => {
  const at = (offsetMs: number) => new Date(Date.parse('2026-10-15T08:00:00Z') + offsetMs).toISOString();
  const unknown = companionProcessItems([{
    type: 'work_group',
    key: 'work-opaque',
    children: [],
    startedAtMs: Date.parse(at(0)),
    isStreaming: false,
  }], false);
  expect(unknown[0]?.type === 'work_group' && unknown[0].durationMs).toBeUndefined();

  const commentaryTurn = companionProcessItems([
    ...buildMobileMessageRenderItems([
      { ...row('u1', 'user', 'Check status'), createdAt: at(0) },
      { ...row('c1', 'assistant', 'Checking now', { assistantPhase: 'commentary' }), createdAt: at(5_000) },
      { ...row('a1', 'assistant', 'All green', { turnCompleted: true }), createdAt: at(22_000) },
    ], { isSessionStreaming: false }),
  ], false);
  const journal = commentaryTurn.find(item => item.type === 'work_group');
  expect(journal?.type === 'work_group' && [journal.startedAtMs, journal.durationMs]).toEqual([Date.parse(at(0)), 22_000]);

  const aborted = companionProcessItems([
    ...buildMobileMessageRenderItems([
      { ...row('u1', 'user', 'Check status'), createdAt: at(0) },
    ], { isSessionStreaming: false }),
    { type: 'work_group', key: 'work-aborted', children: [], startedAtMs: Date.parse(at(0)), durationMs: 10_000, isStreaming: false },
    ...buildMobileMessageRenderItems([
      { ...row('u2', 'user', 'Never mind'), createdAt: at(300_000) },
    ], { isSessionStreaming: false }),
  ], false);
  expect(aborted[1]?.type === 'work_group' && [aborted[1].startedAtMs, aborted[1].durationMs]).toEqual([Date.parse(at(0)), 10_000]);
});
