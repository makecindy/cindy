import { describe, expect, it } from 'vitest';
import { projectWorkActivities, summarizeTeammateWork, teammateWorkSummaryText } from '../workActivityProjection.js';
import { compactAcpToolInput } from '../toolUseDescriptor.js';
import { getBotGroupProcessTiming, projectBotGroupProcess, botGroupProcessCard, readBotGroupProcessCard, readBotGroupProcessNotes, type BotGroupProcessMessage } from '../botGroupChat.js';
const ref = { groupId: 'group', executionId: 'execution', sessionId: 'lane', clientId: 'bot-group:group:execution:bot' };
const row = (clientId: string, role: string, content: unknown, agentMeta?: BotGroupProcessMessage['agentMeta']): BotGroupProcessMessage => ({ clientId, role, content, agentMeta });
const progress = (id: string, text: unknown) => row(id, 'assistant', text, { assistantPhase: 'commentary' });
it('shows the active action, then the latest action, without amplifying earlier failures', () => {
  const tool = (clientId: string, file: string) => ({ clientId, content: '', toolName: 'Read', toolInput: { file_path: `/repo/${file}` } });
  const children = [{ kind: 'tools', key: 'tools', toolCalls: [tool('failed', 'missing.md'), tool('active', 'skills.md'), tool('done', 'notes.md')],
    resultMap: new Map([['failed', 'Error: file not found'], ['done', 'notes']]) }];
  const activities = projectWorkActivities(children, true, true).activities;
  const summary = summarizeTeammateWork(activities);
  expect(summary.failedCount).toBe(1);
  expect(teammateWorkSummaryText(summary, true, key => key)).toBe('读取 skills.md');
  expect(teammateWorkSummaryText(summary, false, key => key)).toBe('读取 notes.md');
  expect(activities[0]).toMatchObject({ toolResult: 'Error: file not found' });
});

it.each([
  ['mcp__calendar__list_events', {}, 'Use calendar · list events'],
  ['mcp__helper__call_tool', { name: 'list_skills' }, 'Use helper · list skills'],
])('keeps the concrete MCP operation %s visible with localized wording', (toolName, toolInput, expected) => {
  const summary = summarizeTeammateWork(projectWorkActivities([{ kind: 'tools', key: 'tools', toolCalls: [
    { clientId: 'call', content: '', toolName, toolInput },
  ] }], true).activities);
  expect(teammateWorkSummaryText(summary, true, key => key, {
    verb: () => 'Use', intentVerb: () => 'Run', updateFilesLabel: () => 'Update files',
  })).toBe(expected);
});
describe('group process record', () => {
  it.each([
    '[UI_ACTION_TRIGGER] Continue.',
    JSON.stringify({ text: '[UI_ACTION_TRIGGER] Continue.', images: [], files: [] }),
    { text: '[UI_ACTION_TRIGGER] Continue.', images: [], files: [] },
  ])('keeps process notes across an unflagged hidden user: %j', async content => {
    const source = row(ref.clientId, 'user', 'Request');
    const hidden = row('hidden', 'user', content);
    const rows = [source, progress('first', 'Checking'), hidden, progress('after', 'Found the cause'),
      row('next', 'user', JSON.stringify({ text: 'Next request', files: [] })), progress('other', 'Other turn')];
    expect(await readBotGroupProcessNotes(ref, async () => rows, () => false))
      .toEqual([{ id: 'first', text: 'Checking' }, { id: 'after', text: 'Found the cause' }]);
  });
  it('keeps metadata-only triggers but preserves the completed-turn boundary and failed-attempt filtering', async () => {
    const source = row(ref.clientId, 'user', 'Request');
    const hidden = row('hidden', 'user', '', { isSyntheticTrigger: true });
    const rows = [source, hidden, progress('first', 'Checking'),
      row('failed', 'assistant', 'Failed attempt', { failedSamplingAttempt: true, turnCompleted: true }),
      progress('after', 'Recovered'), row('final', 'assistant', 'Answer', { turnCompleted: true }),
      row('late-hidden', 'user', '[UI_ACTION_TRIGGER] Continue.'), progress('other', 'Another turn')];
    expect(await readBotGroupProcessNotes(ref, async () => rows, () => false))
      .toEqual([{ id: 'first', text: 'Checking' }, { id: 'after', text: 'Recovered' }]);
  });
  it('posts a locator only; unsupported revisions are left to existing card fallback', () => {
    const card = botGroupProcessCard(ref);
    expect(readBotGroupProcessCard(card)).toEqual(ref);
    expect(readBotGroupProcessCard(botGroupProcessCard({ ...ref, deviceId: 'execution-mac' }))).toEqual({ ...ref, deviceId: 'execution-mac' });
    expect(readBotGroupProcessCard({ ...card, schemaRevision: 2 })).toBeNull();
    expect(readBotGroupProcessCard({ ...card, data: { ...ref, sessionId: '' } })).toBeNull();
    expect(card.fallback).toBe('');
    expect(Object.keys(card.data).sort()).toEqual(['clientId', 'executionId', 'groupId', 'sessionId']);
  });
  it('pages exactly one turn, excludes private text, reasoning, tools and final output', async () => {
    const source = row(ref.clientId, 'user', 'Group request');
    const first = progress('note1', [{ type: 'text', text: 'Checking feedback' }, { type: 'thinking', thinking: 'private reasoning' }]);
    const privateNote = row('private', 'assistant', 'Private reply', { assistantPhase: 'commentary', botPrivateReply: true });
    const second = progress('note2', 'Found the cause');
    const pages = new Map<string, BotGroupProcessMessage[]>([
      [source.clientId, [progress('previous', 'Earlier turn'), source, first]],
      [first.clientId, [source, first, privateNote, row('tool', 'tool_result', 'raw command'), second]],
      [second.clientId, [second, row('final', 'assistant', 'Answer', { turnCompleted: true }), progress('future', 'Another turn')]],
    ]);
    const cursors: string[] = [];
    const notes = await readBotGroupProcessNotes(ref, async cursor => { cursors.push(cursor); return pages.get(cursor)!; }, () => false);
    expect(notes).toEqual([{ id: 'note1', text: 'Checking feedback' }, { id: 'note2', text: 'Found the cause' }]);
    expect(cursors).toEqual([ref.clientId, 'note1', 'note2']);
  });
  it('never falls back to another turn when its anchor is absent', async () => {
    await expect(readBotGroupProcessNotes(ref, async () => [progress('other', 'Other turn')], () => false)).rejects.toThrow('anchor unavailable');
  });
  it('stops at the next user even without a final seal and ignores a cancelled read', async () => {
    const rows = [row(ref.clientId, 'user', 'Request'), progress('note', 'Partial result'), row('next', 'user', 'Next turn'), progress('other', 'Other result')];
    expect(await readBotGroupProcessNotes(ref, async () => rows, () => false)).toEqual([{ id: 'note', text: 'Partial result' }]);
    expect(await readBotGroupProcessNotes(ref, async () => rows, () => true)).toEqual([]);
  });
});

it.each(['Write', 'Edit', 'Change file'])('keeps the compacted ACP %s target in group work summaries', toolName => {
  const path = '/repo/review.ts';
  const acp = { kind: 'edit', path };
  const input = compactAcpToolInput(toolName, { path: 'stale', content: 'x'.repeat(8192) }, acp);
  const content = { toolName, input, acpKind: acp.kind, acpLocations: [{ path }] };
  for (const running of [false, true]) {
    const summary = (data: typeof content & { mcpToolName?: string }) => {
      const segment = projectBotGroupProcess([row('edit', 'tool_use', data)], running).segments[0];
      if (segment.kind !== 'work') throw new Error('expected work segment');
      return summarizeTeammateWork(projectWorkActivities(segment.items, running).activities);
    };
    expect(summary(content)).toMatchObject({ kinds: ['edit'], running,
      latestTool: { kind: 'file', fileName: 'review.ts', filePath: path } });
    expect(summary({ ...content, mcpToolName: 'mcp:server:lookup' })).toMatchObject({
      kinds: ['tools'], latestTool: { kind: 'mcp', tool: 'lookup' },
    });
  }
});

const FAILED_COMMAND_RESULT = '<tool_use_error>Command failed: exit code 1</tool_use_error>';

it('uses only valid visible timestamps for both the collapsed title and the expanded process', () => {
  const messages = [
    { ...row('last', 'tool_result', 'result'), createdAt: '2026-01-01T00:00:08Z' },
    { ...row('private', 'assistant', '', { botPrivateReply: true }), createdAt: '2025-01-01T00:00:00Z' },
    { ...row('ignored', 'assistant', '', { failedSamplingAttempt: true }), createdAt: '2027-01-01T00:00:00Z' },
    { ...row('invalid', 'thinking', ''), createdAt: 'invalid' },
    { ...row('first', 'user', 'Request'), createdAt: '2026-01-01T00:00:03Z' },
  ];
  const expected = { startedAtMs: Date.parse('2026-01-01T00:00:03Z'), durationMs: 5000 };
  expect(getBotGroupProcessTiming(messages)).toEqual(expected);
  expect(projectBotGroupProcess(messages, false)).toMatchObject(expected);
  expect(getBotGroupProcessTiming(messages.slice(1, 4))).toEqual({ startedAtMs: undefined, durationMs: undefined });
});

it('measures long histories without spreading every timestamp onto the call stack', () => {
  const first = { ...row('first', 'user', ''), createdAt: '2026-01-01T00:00:00Z' };
  const messages = new Array<BotGroupProcessMessage>(160_000).fill(first);
  messages.push({ ...first, clientId: 'last', createdAt: '2026-01-01T00:01:00Z' });
  expect(projectBotGroupProcess(messages, false).durationMs).toBe(60_000);
});

it('keeps thinking and tool summaries between their original stage notes', async () => {
  const { readBotGroupProcessMessages, projectBotGroupProcess } = await import('../botGroupProcess.js');
  const { projectWorkActivities, summarizeTeammateWork } = await import('../workActivityProjection.js');
  const call = (id: string) => row(id, 'tool_use', { toolName: 'exec_command', input: { cmd: 'pnpm test' }, toolUseId: id });
  const rows = [row(ref.clientId, 'user', 'Request'), row('thinking', 'thinking', 'Reasoning'),
    progress('first', 'Checking'), call('failed'), { ...row('failure', 'tool_result', FAILED_COMMAND_RESULT), toolUseId: 'failed' },
    progress('second', 'Retrying'), call('retry'), { ...row('success', 'tool_result', 'Process exited with code 0'), toolUseId: 'retry' },
    row('final', 'assistant', 'Final answer', { assistantPhase: 'final_answer', turnCompleted: true }), progress('future', 'Other turn')]
    .map((message, index) => ({ ...message, createdAt: new Date(1700000000000 + index * 1000).toISOString() }));
  const messages = await readBotGroupProcessMessages(ref, async () => rows, () => false);
  const projection = projectBotGroupProcess(messages, false);
  expect(projection.segments.map(segment => segment.kind === 'content' ? segment.item.text : segment.items.map(item => item.kind))).toEqual([
    ['thinking'], 'Checking', ['tools'], 'Retrying', ['tools'],
  ]);
  const summaries = projection.segments.filter(segment => segment.kind === 'work').map(segment =>
    summarizeTeammateWork(projectWorkActivities(segment.items, false).activities));
  expect(summaries.map(summary => summary.failedCount)).toEqual([0, 1, 0]);
  expect(projection.durationMs).toBe(8000);
  expect(JSON.stringify(messages)).not.toContain('Reasoning');
  expect(JSON.stringify(messages)).not.toContain('Final answer');
});

it('honors explicit ACP tool result status in group work records', () => {
  const call = (id: string) => row(id, 'tool_use', { toolName: 'Task', acpKind: 'other', input: {}, toolUseId: id });
  const settled = (id: string, isError: boolean) => ({
    ...row(id, 'tool_result', FAILED_COMMAND_RESULT, { toolResultIsError: isError }), toolUseId: id });
  const rows = [row(ref.clientId, 'user', 'Request'),
    call('failed'), settled('failed', true),
    progress('retry', 'Retrying'), call('retry'), settled('retry', false),
    progress('legacy', 'Legacy'), call('legacy'), { ...row('legacy-result', 'tool_result', FAILED_COMMAND_RESULT), toolUseId: 'legacy' }];
  const projection = projectBotGroupProcess(rows, false);
  const activities = projection.segments.flatMap(segment =>
    segment.kind === 'work' ? projectWorkActivities(segment.items, false).activities : []);
  expect(activities.filter(activity => activity.kind === 'tool')
    .map(activity => [activity.key, activity.toolResultIsError]))
    .toEqual([['failed', true], ['retry', false], ['legacy', undefined]]);
  const summaries = projection.segments.filter(segment => segment.kind === 'work').map(segment =>
    summarizeTeammateWork(projectWorkActivities(segment.items, false).activities));
  expect(summaries.map(summary => summary.failedCount)).toEqual([1, 0, 1]);
});

it('honors explicit status on an adjacent ACP tool result without a toolUseId', () => {
  const call = row('call', 'tool_use', { toolName: 'Task', acpKind: 'other', input: {} });
  const result = row('result', 'tool_result', FAILED_COMMAND_RESULT, { toolResultIsError: false });
  const projection = projectBotGroupProcess([call, result], false);
  const activities = projection.segments.flatMap(segment =>
    segment.kind === 'work' ? projectWorkActivities(segment.items, false).activities : []);
  expect(summarizeTeammateWork(activities).failedCount).toBe(0);
});

it('retains a failed read followed by a successful retry within one stage', async () => {
  const { projectBotGroupProcess } = await import('../botGroupProcess.js');
  const { projectWorkActivities, summarizeTeammateWork } = await import('../workActivityProjection.js');
  const call = (id: string) => row(id, 'tool_use', { toolName: 'Read', input: { file_path: '/tmp/report.txt' }, toolUseId: id });
  const projection = projectBotGroupProcess([
    call('failed'), { ...row('failure', 'tool_result', 'Error: file not found'), toolUseId: 'failed' },
    call('retry'), { ...row('success', 'tool_result', 'Report content'), toolUseId: 'retry' },
  ], false);
  const segment = projection.segments[0];
  expect(segment.kind).toBe('work');
  if (segment.kind !== 'work') throw new Error('Expected one work segment');
  const activities = projectWorkActivities(segment.items, false, true).activities;
  expect(summarizeTeammateWork(activities)).toMatchObject({ toolCount: 2, failedCount: 1 });
  expect(projectWorkActivities(segment.items, false).activities).toHaveLength(1);
});

it('preserves unlabelled Pi stage text while excluding sealed and legacy final answers', async () => {
  const { readBotGroupProcessMessages, projectBotGroupProcess } = await import('../botGroupProcess.js');
  const source = row(ref.clientId, 'user', 'Request');
  const note = row('note', 'assistant', 'Checking feedback');
  const tool = row('tool', 'tool_use', { toolName: 'Read', input: { path: '/tmp/feedback' } });
  const active = [source, note, tool, row('next', 'assistant', 'Found the cause')];
  const texts = (messages: BotGroupProcessMessage[], running: boolean) => projectBotGroupProcess(messages, running)
    .segments.flatMap(segment => segment.kind === 'content' ? [segment.item.text] : []);
  expect(texts(await readBotGroupProcessMessages(ref, async () => active, () => false), true))
    .toEqual(['Checking feedback', 'Found the cause']);
  for (const agentMeta of [undefined, { turnCompleted: true }, { assistantPhase: 'final_answer' }]) {
    const completed = [...active, row('final', 'assistant', 'Final answer', agentMeta)];
    expect(texts(await readBotGroupProcessMessages(ref, async () => completed, () => false), false))
      .toEqual(['Checking feedback', 'Found the cause']);
  }
});

it('retains late work records after the final answer without reading another turn', async () => {
  const { readBotGroupProcessMessages, projectBotGroupProcess } = await import('../botGroupProcess.js');
  const rows = [row(ref.clientId, 'user', 'Request'),
    row('final', 'assistant', 'Answer', { turnCompleted: true }),
    row('late-thinking', 'thinking', { text: 'Private reasoning', durationMs: 2000 }),
    row('next', 'user', 'Next request'), row('other-thinking', 'thinking', 'Other turn')];
  for (const paged of [false, true]) {
    const messages = await readBotGroupProcessMessages(ref, async cursor =>
      paged && cursor === ref.clientId ? rows.slice(0, 2) : rows, () => false);
    const projection = projectBotGroupProcess(messages, false);
    expect(projection.segments.flatMap(segment => segment.kind === 'work' ? segment.items.map(item => item.key) : []))
      .toEqual(['late-thinking']);
    expect(JSON.stringify(messages)).not.toContain('Private reasoning');
    expect(messages.map(message => message.clientId)).not.toContain('other-thinking');
  }
});

it('retains group-lane work while excluding unrelated private replies and raw reasoning', async () => {
  const { readBotGroupProcessMessages, projectBotGroupProcess } = await import('../botGroupProcess.js');
  const meta = { botPrivateReply: true, botGroupLane: true, replyToClientId: ref.clientId };
  const rows = [row(ref.clientId, 'user', 'Request'),
    row('note', 'assistant', 'Checking', { ...meta, assistantPhase: 'commentary' }),
    row('tool', 'tool_use', { toolName: 'Read', input: { file_path: '/repo/notes.md' } }, meta),
    { ...row('result', 'tool_result', 'Notes', meta), toolUseId: 'tool' },
    row('private', 'assistant', 'Unrelated private reply', { botPrivateReply: true }),
    row('final', 'assistant', 'Answer', { ...meta, turnCompleted: true, assistantPhase: 'final_answer' }),
    row('thinking', 'thinking', 'Raw reasoning', meta)];
  const messages = await readBotGroupProcessMessages(ref, async () => rows, () => false);
  const projection = projectBotGroupProcess(messages, false);
  expect(projection.segments.flatMap(segment => segment.kind === 'content' ? [segment.item.key] : segment.items.map(item => item.key)))
    .toEqual(['note', 'tool', 'thinking']);
  expect(JSON.stringify(messages)).not.toMatch(/Unrelated private reply|Raw reasoning|Answer/);
});

it.each([false, true])('pairs a tool result persisted after the answer (error: %s)', async failed => {
  const { readBotGroupProcessMessages, projectBotGroupProcess } = await import('../botGroupProcess.js');
  const resultText = failed ? 'Error: test file is unavailable' : 'Late successful result';
  const meta = { botPrivateReply: true, botGroupLane: true };
  const rows = [row(ref.clientId, 'user', 'Request'),
    { ...row('tool', 'tool_use', { toolName: 'Read', input: { file_path: '/test/notes.md' } }, meta), toolUseId: 'call-1' },
    row('final', 'assistant', 'Answer', { ...meta, turnCompleted: true }),
    { ...row('result', 'tool_result', resultText, meta), toolUseId: 'call-1' },
    row('next', 'user', 'Next request'),
    { ...row('other-result', 'tool_result', 'Other turn result', meta), toolUseId: 'call-1' }];
  const messages = await readBotGroupProcessMessages(ref, async () => rows, () => false);
  const projection = projectBotGroupProcess(messages, false);
  const items = projection.segments.flatMap(segment => segment.kind === 'work' ? segment.items : []);
  const activities = projectWorkActivities(items, false, true).activities;
  expect(activities).toContainEqual(expect.objectContaining({ kind: 'tool', toolResult: resultText }));
  expect(JSON.stringify(messages)).not.toContain('Other turn result');
});


it('reports a confirmed next-turn boundary but keeps a final seal open for late work', async () => {
  const { readBotGroupProcessMessages } = await import('../botGroupProcess.js');
  const source = row(ref.clientId, 'user', 'Request');
  const final = row('final', 'assistant', 'Answer', { turnCompleted: true });
  const boundary: string[] = [];
  const tail = [source, final, row('late', 'tool_result', 'Late tool output')];
  await readBotGroupProcessMessages(ref, async () => tail, () => false, () => boundary.push('closed'));
  expect(boundary).toEqual([]);
  const records = await readBotGroupProcessMessages(ref, async () => [...tail, row('next', 'user', 'Next request')], () => false, () => boundary.push('closed'));
  expect(records.map(message => message.clientId)).toContain('late');
  expect(records.map(message => message.clientId)).not.toContain('next');
  expect(boundary).toEqual(['closed']);
});
