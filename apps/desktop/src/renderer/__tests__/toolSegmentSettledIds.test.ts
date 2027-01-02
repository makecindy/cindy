import { describe, it, expect, vi } from 'vitest';
import { createMcpToolResultBucket, openAcpSession, type AcpLineTransport, type AgentEvent } from '@cindy/maker-core';
import { buildRenderItems } from '../components/chat/MessageStream';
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

  it.each([
    ['web_search', { query: 'A' }, { query: 'B' }],
    ['sleep', { durationMs: 1000 }, { durationMs: 2000 }],
  ] as const)('creates a new desktop row and pairs each occurrence when ACP reuses an id for %s', (toolName, firstInput, secondInput) => {
    let state = EMPTY_SESSION_STATE;
    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_use',
      persistId: 'step1',
      data: { toolUseId: 'call_dup', toolName, input: firstInput },
    });
    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_result_full',
      persistId: 'step1-result',
      data: { toolUseId: 'call_dup', fullText: 'first-out' },
      resolvedContent: 'first-out',
    });
    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_use',
      persistId: 'step2',
      data: { toolUseId: 'call_dup', toolName, input: secondInput },
    });

    const pendingTools = state.messages.filter((row) => row.role === 'tool_use');
    expect(pendingTools.map((row) => ({ clientId: row.clientId, toolInput: row.toolInput }))).toEqual([
      { clientId: 'step1', toolInput: firstInput },
      { clientId: 'step2', toolInput: secondInput },
    ]);
    const pendingSegment = findToolSegment(state.messages);
    expect([...pendingSegment.settledIds]).toEqual(['step1']);
    expect([...pendingSegment.resultMap]).toEqual([['step1', 'first-out']]);

    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_result_full',
      persistId: 'step2-result',
      data: { toolUseId: 'call_dup', fullText: 'second-out' },
      resolvedContent: 'second-out',
    });
    const settledSegment = findToolSegment(state.messages);
    expect([...settledSegment.settledIds]).toEqual(['step1', 'step2']);
    expect([...settledSegment.resultMap]).toEqual([
      ['step1', 'first-out'],
      ['step2', 'second-out'],
    ]);

    const reopened = mapServerMessages([
      { id: 'u1', clientId: 'u1', sessionId: 's', role: 'user', content: 'turn 1', agentKind: 'acp' },
      {
        id: 'step1', clientId: 'step1', sessionId: 's', role: 'tool_use', toolUseId: 'call_dup', agentKind: 'acp',
        content: { toolName, toolUseId: 'call_dup', input: firstInput },
      },
      { id: 'step1-result', clientId: 'step1-result', sessionId: 's', role: 'tool_result', toolUseId: 'call_dup', content: 'first-out', agentKind: 'acp' },
      { id: 'u2', clientId: 'u2', sessionId: 's', role: 'user', content: 'turn 2', agentKind: 'acp' },
      {
        id: 'step2', clientId: 'step2', sessionId: 's', role: 'tool_use', toolUseId: 'call_dup', agentKind: 'acp',
        content: { toolName, toolUseId: 'call_dup', input: secondInput },
      },
      { id: 'step2-result', clientId: 'step2-result', sessionId: 's', role: 'tool_result', toolUseId: 'call_dup', content: 'second-out', agentKind: 'acp' },
    ] as Parameters<typeof mapServerMessages>[0]);
    const reopenedResults = buildRenderItems(reopened).items.flatMap((item) =>
      item.type === 'tool_segment' ? [...item.resultMap] : [],
    );
    expect(reopenedResults).toEqual([
      ['step1', 'first-out'],
      ['step2', 'second-out'],
    ]);

    let unpersisted = EMPTY_SESSION_STATE;
    unpersisted = handleStreamEvent(unpersisted, {
      sessionId: 's',
      type: 'tool_use',
      data: { toolUseId: 'call_dup', toolName, input: firstInput },
    });
    unpersisted = handleStreamEvent(unpersisted, {
      sessionId: 's',
      type: 'tool_use',
      data: { toolUseId: 'call_dup', toolName, input: secondInput },
    });
    expect(unpersisted.messages.filter((row) => row.role === 'tool_use').map((row) => row.toolInput)).toEqual([
      firstInput,
      secondInput,
    ]);
  });

  it('updates only the latest ACP occurrence on snapshot or input patch and ignores post-settle patches', () => {
    let state = EMPTY_SESSION_STATE;
    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_use',
      persistId: 'step1',
      data: { toolUseId: 'call_dup', toolName: 'web_search', input: { query: 'A' } },
    });
    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_result_full',
      persistId: 'r1',
      data: { toolUseId: 'call_dup', fullText: 'result-A' },
      resolvedContent: 'result-A',
    });
    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_use',
      data: { toolUseId: 'call_dup', toolName: 'web_search', input: { query: 'stale-patch' }, acpInputPatch: true },
    });
    expect(state.messages.filter((row) => row.role === 'tool_use').map((row) => row.toolInput)).toEqual([
      { query: 'A' },
    ]);

    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_use',
      persistId: 'step2',
      data: { toolUseId: 'call_dup', toolName: 'web_search', input: { query: 'B' } },
    });
    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_use',
      persistId: 'step2',
      data: { toolUseId: 'call_dup', toolName: 'web_search', input: { query: 'B-patched' }, acpInputPatch: true },
    });
    state = handleStreamEvent(state, {
      sessionId: 's',
      type: 'tool_use',
      persistId: 'step2-snap',
      data: { toolUseId: 'call_dup', toolName: 'web_search', input: { query: 'B-snapshot' }, runtimeActivity: 'snapshot' },
    });
    expect(state.messages.filter((row) => row.role === 'tool_use').map((row) => ({
      clientId: row.clientId,
      toolInput: row.toolInput,
    }))).toEqual([
      { clientId: 'step1', toolInput: { query: 'A' } },
      { clientId: 'step2', toolInput: { query: 'B-snapshot' } },
    ]);
  });

  it('isolates cancelled turn 1 web_search and late updates when turn 2 reuses the same toolCallId through live AcpSession', async () => {
    const lineListeners = new Set<(line: string) => void>();
    const prompts: Array<{ resolve: (result: Record<string, unknown>) => void }> = [];
    const toClient = (message: Record<string, unknown>) => {
      const line = JSON.stringify(message);
      for (const listener of [...lineListeners]) listener(line);
    };
    const transport: AcpLineTransport = {
      write(line) {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        queueMicrotask(() => {
          if (msg.method === 'initialize' && msg.id !== undefined) {
            toClient({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] },
            });
          } else if (msg.method === 'session/new' && msg.id !== undefined) {
            toClient({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-live-1', configOptions: [] } });
          } else if (msg.method === 'session/prompt' && msg.id !== undefined) {
            prompts.push({
              resolve: (result) => toClient({ jsonrpc: '2.0', id: msg.id, result }),
            });
          } else if (msg.id !== undefined) {
            toClient({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
      },
      onLine(listener) {
        lineListeners.add(listener);
        return () => lineListeners.delete(listener);
      },
      onClose() {
        return () => {};
      },
      async close() {},
    };

    const bucket = createMcpToolResultBucket();
    const session = await openAcpSession({
      transport,
      cwd: '/work/project',
      clientInfo: { name: 'cindy', version: 'test' },
      mcpServers: [{ type: 'http', name: 'search', url: 'http://127.0.0.1:1/mcp/search', headers: [] }],
      takeMcpToolResult: (query) => bucket.take(query),
    });
    const rawEvents: AgentEvent[] = [];
    let state = EMPTY_SESSION_STATE;
    let seq = 0;
    let activeToolPersistId = '';
    let activeResultPersistId = '';
    const applyLiveEvent = (event: AgentEvent) => {
      rawEvents.push(event);
      if (event.type === 'tool_use') {
        const isPatch = (event.data as { acpInputPatch?: unknown })?.acpInputPatch === true;
        if (!isPatch) {
          seq += 1;
          activeToolPersistId = `acp-tool-${seq}`;
          activeResultPersistId = `acp-res-${seq}`;
        }
        state = handleStreamEvent(state, {
          sessionId: 's',
          type: 'tool_use',
          persistId: activeToolPersistId,
          data: event.data,
        });
      } else if (event.type === 'tool_result_full') {
        const data = event.data as { fullText?: string; isError?: boolean };
        state = handleStreamEvent(state, {
          sessionId: 's',
          type: 'tool_result_full',
          persistId: activeResultPersistId,
          data: event.data,
          resolvedContent: data.fullText ?? '',
          toolResultIsError: data.isError,
        });
      } else if (event.type === 'done') {
        state = handleStreamEvent(state, { sessionId: 's', type: 'done', data: event.data });
      }
    };
    const ended = (async () => {
      for await (const event of session.events()) applyLiveEvent(event);
    })();

    try {
      state = { ...state, messages: [...state.messages, mkUser('turn-1')] };
      await session.send({ type: 'user', content: 'search A' });
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      toClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-live-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'reused-ws',
            name: 'mcp__search__web_search',
            title: 'web_search',
            rawInput: { query: 'A' },
            _meta: { 'cindy/acpInvocationId': '51bc58bd-97eb-4530-bfaa-1b395d1fa5fa' },
            status: 'in_progress',
          },
        },
      });
      await session.abort();
      prompts[0]!.resolve({ stopReason: 'cancelled' });
      await vi.waitFor(() => expect(rawEvents.at(-1)).toMatchObject({ type: 'done', data: { status: 'cancelled' } }));

      bucket.record({
        serverName: 'search',
        toolName: 'web_search',
        input: { query: 'A' },
        invocationId: '51bc58bd-97eb-4530-bfaa-1b395d1fa5fa',
        fullText: 'stale A host receipt',
        isError: false,
      });
      expect(bucket.size()).toBe(0);
      toClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-live-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'reused-ws',
            name: 'mcp__search__web_search',
            title: 'web_search',
            _meta: { 'cindy/acpInvocationId': '51bc58bd-97eb-4530-bfaa-1b395d1fa5fa' },
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'stale A output' } }],
          },
        },
      });

      state = { ...state, messages: [...state.messages, mkUser('turn-2')] };
      await session.send({ type: 'user', content: 'search B' });
      await vi.waitFor(() => expect(prompts).toHaveLength(2));
      toClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-live-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'reused-ws',
            name: 'mcp__search__web_search',
            title: 'web_search',
            rawInput: { query: 'B' },
            _meta: { 'cindy/acpInvocationId': '713bf49e-8e66-46f7-ab03-b35e1e25caed' },
            status: 'in_progress',
          },
        },
      });
      await vi.waitFor(() =>
        expect(rawEvents.filter((event) => event.type === 'tool_use')).toHaveLength(2),
      );

      const midTurnSegments = buildRenderItems(state.messages).items.filter(
        (item): item is Extract<ReturnType<typeof buildRenderItems>['items'][number], { type: 'tool_segment' }> =>
          item.type === 'tool_segment',
      );
      expect(midTurnSegments).toHaveLength(2);
      expect([...midTurnSegments[0]!.settledIds]).toEqual(['acp-tool-1']);
      expect(midTurnSegments[0]!.resultMap.get('acp-tool-1')).toBe('Interrupted before the tool finished.');
      expect(midTurnSegments[0]!.resultIsErrorMap?.get('acp-tool-1')).toBe(true);
      expect([...midTurnSegments[1]!.settledIds]).toEqual([]);
      expect(midTurnSegments[1]!.resultMap.has('acp-tool-2')).toBe(false);

      bucket.record({
        serverName: 'search',
        toolName: 'web_search',
        input: { query: 'B refined' },
        invocationId: '713bf49e-8e66-46f7-ab03-b35e1e25caed',
        fullText: 'fresh B output',
        isError: false,
      });
      toClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-live-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'reused-ws',
            name: 'mcp__search__web_search',
            title: 'web_search',
            rawInput: { query: 'B refined' },
            _meta: { 'cindy/acpInvocationId': '713bf49e-8e66-46f7-ab03-b35e1e25caed' },
            status: 'completed',
          },
        },
      });
      prompts[1]!.resolve({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(rawEvents.at(-1)).toMatchObject({ type: 'done', data: { status: 'completed' } }));

      const toolRows = state.messages.filter((row) => row.role === 'tool_use');
      expect(toolRows.map((row) => ({ clientId: row.clientId, toolInput: row.toolInput }))).toEqual([
        { clientId: 'acp-tool-1', toolInput: { query: 'A' } },
        { clientId: 'acp-tool-2', toolInput: { query: 'B refined' } },
      ]);
      const finalSegments = buildRenderItems(state.messages).items.filter(
        (item): item is Extract<ReturnType<typeof buildRenderItems>['items'][number], { type: 'tool_segment' }> =>
          item.type === 'tool_segment',
      );
      expect([...finalSegments[0]!.resultMap]).toEqual([['acp-tool-1', 'Interrupted before the tool finished.']]);
      expect(finalSegments[0]!.resultIsErrorMap?.get('acp-tool-1')).toBe(true);
      expect([...finalSegments[1]!.resultMap]).toEqual([['acp-tool-2', 'fresh B output']]);
      expect(finalSegments[1]!.resultIsErrorMap?.get('acp-tool-2')).toBe(false);
    } finally {
      await session.close();
      await ended;
    }
  });
});
