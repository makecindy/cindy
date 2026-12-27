import { describe, it, expect } from 'vitest';
import { buildRenderItems } from '../components/chat/MessageStream';
import { projectWorkActivities } from '@/lib/agent-actions/workActivityProjection';
import { projectWorkTimeline } from '@cindy/maker-shared/work-activity-projection';
import type { ChatMessage } from '@/lib/makerChatStore';
import { EMPTY_SESSION_STATE, handleStreamEvent, mapServerMessages } from '@/lib/makerChatStore';
import type { GhostCardSnapshot } from '@/cindy-brain/ghostCardStore';

const mkUser = (id: string): ChatMessage => ({ clientId: id, role: 'user', content: '...' });

const mkTool = (id: string, toolName: string, toolInput: unknown = {}): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName,
  toolInput,
});

const mkResult = (id: string, toolUseId: string, content = 'result'): ChatMessage => ({
  clientId: id,
  role: 'tool_result',
  content,
  toolUseId,
});

function findToolSegment(messages: ChatMessage[]) {
  const { items } = buildRenderItems(messages);
  const segment = items.find((it) => it.type === 'tool_segment');
  if (!segment || segment.type !== 'tool_segment') throw new Error('no tool_segment built');
  return segment;
}

describe('tool_segment settledIds', () => {
  const repeatedTool = (id: string, toolName = 'Bash'): ChatMessage => ({
    ...mkTool(id, toolName, { command: `echo ${id}` }), toolUseId: 'call_dup',
  });

  it('keeps each completed occurrence output, status and timestamp when an id is reused', () => {
    const segment = findToolSegment([
      mkUser('u1'), repeatedTool('step1'),
      { ...mkResult('r1', 'call_dup', 'step1'), toolResultIsError: true, createdAt: '2026-12-26T06:45:46.291Z' },
      repeatedTool('step2'),
      { ...mkResult('r2', 'call_dup', 'step2'), toolResultIsError: false, createdAt: '2026-12-26T06:45:46.350Z' },
    ]);
    expect([...segment.resultMap]).toEqual([['step1', 'step1'], ['step2', 'step2']]);
    expect([...segment.resultIsErrorMap ?? []]).toEqual([['step1', true], ['step2', false]]);
    expect([...segment.resultTsMap]).toEqual([
      ['step1', Date.parse('2026-12-26T06:45:46.291Z')],
      ['step2', Date.parse('2026-12-26T06:45:46.350Z')],
    ]);
    expect([...segment.settledIds]).toEqual(['step1', 'step2']);
  });

  it('does not borrow a completed occurrence result while the reused id is still pending', () => {
    const rows = [mkUser('u1'), repeatedTool('step1'), mkResult('r1', 'call_dup', 'step1'), repeatedTool('step2')];
    const first = findToolSegment(rows);
    expect([...first.resultMap]).toEqual([['step1', 'step1']]);
    expect([...first.settledIds]).toEqual(['step1']);
    const completed = findToolSegment([...rows, mkResult('r2', 'call_dup', 'step2')]);
    expect([...completed.resultMap]).toEqual([['step1', 'step1'], ['step2', 'step2']]);
    expect([...findToolSegment(rows).resultMap]).toEqual([['step1', 'step1']]);
  });

  it('keeps the latest full result within each occurrence even when nonadjacent', () => {
    const { items } = buildRenderItems([
      repeatedTool('step1'), mkResult('summary1', 'call_dup', 'summary1'),
      { clientId: 'thinking', role: 'thinking', content: 'working' },
      mkResult('full1', 'call_dup', 'full1'), repeatedTool('step2'),
      mkTool('unique', 'Read'), mkResult('unique-result', 'tu-unique', 'unique'),
      mkResult('summary2', 'call_dup', 'summary2'), mkResult('full2', 'call_dup', 'full2'),
    ]);
    const results = items.flatMap((item) => item.type === 'tool_segment' ? [...item.resultMap] : []);
    expect(results).toEqual([['step1', 'full1'], ['step2', 'full2'], ['unique', 'unique']]);
  });

  it.each(['web_search', 'sleep'])('preserves last-result updates for %s', (toolName) => {
    const segment = findToolSegment([
      repeatedTool('step1', toolName), mkResult('r1', 'call_dup', 'first'),
      repeatedTool('step2', toolName), mkResult('r2', 'call_dup', 'latest'),
    ]);
    expect([...segment.resultMap]).toEqual([['step1', 'latest'], ['step2', 'latest']]);
  });

  it('preserves orphan result lookup in a partial history window', () => {
    const segment = findToolSegment([mkResult('orphan', 'call_dup', 'existing'), repeatedTool('visible')]);
    expect(segment.resultMap.get('visible')).toBe('existing');
  });

  it('projects separately persisted occurrences after reopening the task', () => {
    const rows = ['step1', 'step2'].flatMap((id) => [
      { id: id, clientId: id, sessionId: 's', role: 'tool_use', toolUseId: 'call_dup',
        content: { toolName: 'Bash', toolUseId: 'call_dup', input: { command: `echo ${id}` } } },
      { id: `${id}-result`, clientId: `${id}-result`, sessionId: 's', role: 'tool_result', toolUseId: 'call_dup', content: id },
    ]);
    const messages = mapServerMessages(rows as Parameters<typeof mapServerMessages>[0]);
    expect([...findToolSegment(messages).resultMap]).toEqual([['step1', 'step1'], ['step2', 'step2']]);
  });

  it('projects sequential streamed results without replacing the first output', () => {
    let state = EMPTY_SESSION_STATE;
    for (const id of ['step1', 'step2']) {
      state = handleStreamEvent(state, { sessionId: 's', type: 'tool_use', persistId: id,
        data: { toolUseId: 'call_dup', toolName: 'Bash', input: { command: `echo ${id}` } } });
      if (id === 'step2') expect([...findToolSegment(state.messages).settledIds]).toEqual(['step1']);
      state = handleStreamEvent(state, { sessionId: 's', type: 'tool_result_full', persistId: `${id}-result`,
        data: { toolUseId: 'call_dup', fullText: id }, resolvedContent: id });
    }
    expect([...findToolSegment(state.messages).resultMap]).toEqual([['step1', 'step1'], ['step2', 'step2']]);
  });

  it('keeps both generated media results when an image tool reuses its id', () => {
    const urls = ['a', 'b'].map((hash) => `cindy-media://blobs/${hash.repeat(64)}.png`);
    const items = buildRenderItems(urls.flatMap((url, index) => [
      repeatedTool(`image${index}`, 'generate_image'),
      mkResult(`result${index}`, 'call_dup', JSON.stringify({ cindy_process_media: [{ kind: 'image', url }] })),
    ])).items;
    expect(items.flatMap((item) => item.type === 'tool_media' ? item.items.map((media) => media.url) : [])).toEqual(urls);
  });

  it('preserves the existing row when a completed updatable call receives a snapshot', () => {
    let state = EMPTY_SESSION_STATE;
    state = handleStreamEvent(state, { sessionId: 's', type: 'tool_use', persistId: 'first',
      data: { toolUseId: 'call_dup', toolName: 'web_search', input: { query: 'first' } } });
    state = handleStreamEvent(state, { sessionId: 's', type: 'tool_result_full', persistId: 'r1',
      data: { toolUseId: 'call_dup', fullText: 'first' }, resolvedContent: 'first' });
    state = handleStreamEvent(state, { sessionId: 's', type: 'tool_use', persistId: 'snapshot',
      data: { toolUseId: 'call_dup', toolName: 'web_search', input: { query: 'updated' }, runtimeActivity: 'snapshot' } });
    expect(state.messages.filter((row) => row.role === 'tool_use')).toHaveLength(1);
    expect(findToolSegment(state.messages).resultMap.get('first')).toBe('first');
  });

  it('keeps distinct settled plugin cards for sequential reused ids', () => {
    const cards: GhostCardSnapshot = { version: 1, liveCards: [], byCallId: new Map(['card1', 'card2'].map((id) => [id,
      { status: 'ready', ghostId: 'cindy-art', html: `<p>${id}</p>`, height: 120 }])) };
    const items = buildRenderItems([
      repeatedTool('step1', 'mcp__cindy__ghost_call'), mkResult('r1', 'call_dup', '{"xdt_card_id":"card1"}'),
      repeatedTool('step2', 'mcp__cindy__ghost_call'), mkResult('r2', 'call_dup', '{"xdt_card_id":"card2"}'),
    ], undefined, cards).items;
    expect(items.flatMap((item) => item.type === 'ghost_card' ? [item.callId] : [])).toEqual(['card1', 'card2']);
  });

  it('keeps a step empty when the next result names a missing call after reopening the task', () => {
    const row = { sessionId: 's', createdAt: '2026-12-26T06:45:46.291Z' };
    const messages = mapServerMessages([
      { ...row, id: 'a', clientId: 'a', role: 'tool_use', toolUseId: 'call_a',
        content: { toolName: 'Bash', toolUseId: 'call_a', input: { command: 'npm run dev' } } },
      { ...row, id: 'rb', clientId: 'rb', role: 'tool_result', toolUseId: 'call_b', content: 'other output',
        agentMeta: { toolResultIsError: true } },
    ] as Parameters<typeof mapServerMessages>[0]);
    const segment = findToolSegment(messages);
    expect(segment.toolCalls.map((call) => call.clientId)).toEqual(['a']);
    expect([...segment.resultMap]).toEqual([]);
    expect([...segment.resultIsErrorMap ?? []]).toEqual([]);
    expect([...segment.resultTsMap]).toEqual([]);
    expect([...segment.settledIds]).toEqual([]);
    const stateWhile = (running: boolean) => {
      const { activities } = projectWorkActivities([{ kind: 'tools', ...segment }], running);
      return projectWorkTimeline(activities, running).get('a')?.state;
    };
    expect([stateWhile(true), stateWhile(false)]).toEqual(['running', 'empty']);
  });

  it('does not give a subagent card the result of a missing call', () => {
    const { items } = buildRenderItems([
      mkTool('a', 'Agent', { description: 'review', prompt: 'review' }),
      { ...mkResult('rb', 'call_b', 'other output'), createdAt: '2026-12-26T06:45:46.291Z' },
    ]);
    const card = items.find((item) => item.type === 'agent_task');
    expect(card).toMatchObject({ toolCall: { clientId: 'a' } });
    expect(card).not.toHaveProperty('result');
    expect(card).not.toHaveProperty('resultTsMs');
  });

  it('marks a tool with a paired result as settled (toolUseId path)', () => {
    const segment = findToolSegment([
      mkUser('u1'),
      mkTool('t1', 'Bash', { command: 'ls' }),
      mkResult('r1', 'tu-t1', 'file list'),
    ]);
    expect(segment.settledIds.has('t1')).toBe(true);
    expect(segment.resultMap.has('t1')).toBe(true);
  });

  it('leaves a pending tool (no result yet) unsettled', () => {
    const segment = findToolSegment([
      mkUser('u1'),
      mkTool('t1', 'Bash', { command: 'ls' }),
      mkResult('r1', 'tu-t1', 'done'),
      mkTool('t2', 'Read', { file_path: '/a.ts' }),
    ]);
    expect(segment.settledIds.has('t1')).toBe(true);
    expect(segment.settledIds.has('t2')).toBe(false);
    expect(segment.resultMap.has('t2')).toBe(false);
  });

  it('marks hidden orca communication results as settled without exposing them in resultMap', () => {
    const segment = findToolSegment([
      mkUser('u1'),
      mkTool('t1', 'mcp__orca_worker_bridge__send_to_lead', { message: 'hi' }),
      mkResult('r1', 'tu-t1', JSON.stringify({ ok: true })),
    ]);
    expect(segment.settledIds.has('t1')).toBe(true);
    expect(segment.resultMap.has('t1')).toBe(false);
  });

  it('marks adjacency-paired results (legacy messages without toolUseId) as settled', () => {
    const legacyTool: ChatMessage = {
      clientId: 't1',
      role: 'tool_use',
      content: '',
      toolName: 'Bash',
      toolInput: { command: 'ls' },
    };
    const legacyResult: ChatMessage = {
      clientId: 'r1',
      role: 'tool_result',
      content: 'file list',
    };
    const segment = findToolSegment([mkUser('u1'), legacyTool, legacyResult]);
    expect(segment.settledIds.has('t1')).toBe(true);
    expect(segment.resultMap.has('t1')).toBe(true);
  });
});
