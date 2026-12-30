import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { hasVisibleHistoryResult, isHistoryDetailTool, projectHistoryView, resolveHistoryToolName } from '../historyViewProjection.js';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../syntheticTrigger.js';
import { withToolProcessMedia } from '../toolProcessMedia.js';
import { historyCacheReceiptFollows, historyViewLeaves, historyWorkSummaries, isHistoryViewUnavailable, nextHistoryCacheReceipt, readHistoryWorkDetails, type DeferredHistoryWork, type HistoryMessageSource, type HistoryViewPage } from '../historyView.js';

function row(id: number, role: string, content: unknown): HistoryMessageSource {
  return { id: String(id), clientId: `c${id}`, role, content,
    createdAt: new Date(1_700_000_000_000 + id * 1000).toISOString() };
}

describe('history reading projection', () => {
  it('preserves both sides of a delivered file receipt after completed work folds on reopen', () => {
    const receipt = { ok: true, xdt_delivered_files: [
      { url: 'xdt-file://open?path=%2Fexports%2Ffilm.mp4', title: 'Film', size: 74555240 },
    ] };
    const rows = [
      row(0, 'user', 'Send the video'),
      row(1, 'thinking', 'Export the video'),
      row(2, 'tool_use', { toolName: 'mcp__cindy__deliver_files', toolUseId: 'send', input: {} }),
      { ...row(3, 'tool_result', receipt), toolUseId: 'send' },
      { ...row(4, 'assistant', 'Here it is'), agentMeta: { turnCompleted: true } },
    ];
    const items = projectHistoryView(rows, false, true);
    const visible = historyViewLeaves(items).flatMap(item => item.type === 'messages' ? item.messages : []);
    expect(visible.filter(item => item.role.startsWith('tool_')).map(item => item.content))
      .toEqual([rows[2]!.content, receipt]);
  });

  it('retains minimal completed plugin calls on leaf summaries without tool bodies', () => {
    const call = (id: number, namespace: string | null): HistoryMessageSource => row(id, 'tool_use', {
      toolName: 'mcp:cindy:ghost_call', toolUseId: `call-${id}`,
      input: { ghost_id: 'helper', namespace, tool: 'ping', args: { private: 'do not send' } },
    });
    const rows = [row(0, 'user', 'Work'), row(1, 'thinking', 'plan'), call(2, null),
      { ...row(3, 'tool_result', ''), toolUseId: 'call-2' }, row(4, 'assistant', 'Still working'),
      { ...call(5, 'acme'), agentMeta: { replyToClientId: 'c0' } },
      { ...row(6, 'tool_result', ''), toolUseId: 'call-5' },
      { ...call(7, null), agentMeta: { parentUuid: 'child-agent' } },
      { ...row(8, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }];
    const projected = projectHistoryView(rows, false, true);
    const calls = historyWorkSummaries(projected).flatMap(summary => summary.pluginCalls ?? []);
    expect(calls).toEqual([
      { clientId: 'c2', toolName: 'mcp:cindy:ghost_call', toolUseId: 'call-2', ghostId: 'helper', namespace: null, settled: true },
      { clientId: 'c5', replyToClientId: 'c0', toolName: 'mcp:cindy:ghost_call', toolUseId: 'call-5', ghostId: 'helper', namespace: 'acme', settled: true },
    ]);
    const outer = projected.find(item => item.type === 'work' && item.children);
    expect(outer?.type === 'work' && 'pluginCalls' in outer.summary).toBe(false);
    expect(JSON.stringify(calls)).not.toContain('do not send');
  });
  it.each(['pending', 'card', 'media', 'app'] as const)('keeps a plugin %s available outside deferred work', (kind) => {
    const call = row(1, 'tool_use', { toolName: 'mcp__cindy__ghost_call', toolUseId: 'plugin', input: {} });
    if (kind === 'app') call.agentMeta = { mcpApp: true };
    const rows = [row(0, 'user', 'Work'), call];
    if (kind !== 'pending') rows.push({ ...row(2, 'tool_result', kind === 'card'
      ? JSON.stringify({ xdt_card_id: 'card' }) : kind === 'media' ? 'cindy-media://blobs/image.png' : 'ready'), toolUseId: 'plugin' });
    const projected = projectHistoryView(rows, true, true);
    expect(projected.flatMap(item => item.type === 'messages' ? item.messages : []).map(message => message.id))
      .toContain('1');
  });
  it('re-derives a tool result when its outline stamp changes', () => {
    const call = { ...row(1, 'tool_use', { toolName: 'Bash', toolUseId: 't', input: { command: 'ls' } }), historyContentStamp: 'a' };
    const result = { ...row(2, 'tool_result', 'ready'), toolUseId: 't', historyContentStamp: 'a' };
    const rows = [row(0, 'user', 'Work'), call, result];
    const visibleIds = (items: ReturnType<typeof projectHistoryView>) => items
      .flatMap((item) => item.type === 'messages' ? item.messages : []).map((message) => message.id);
    expect(visibleIds(projectHistoryView(rows, false, true))).not.toContain('2');
    const rewritten = rows.map((r) => r.id === '2'
      ? { ...r, content: JSON.stringify({ xdt_card_id: 'card' }), historyContentStamp: 'b' } : r);
    expect(visibleIds(projectHistoryView(rewritten, false, true))).toContain('2');
  });
  it('re-derives a tool result when an equal-length rewrite keeps the outline stamp', () => {
    const pad = 'y'.repeat(200);
    const body = (marker: string) => JSON.stringify({ [marker]: 'card', pad });
    const stamp = `${body('xdt_card_id').length}:same-tail`;
    const call = { ...row(1, 'tool_use', { toolName: 'Bash', toolUseId: 't', input: { command: 'ls' } }), historyContentStamp: stamp };
    const rows = [row(0, 'user', 'Work'), call,
      { ...row(2, 'tool_result', body('xdt_card_id')), toolUseId: 't', historyContentStamp: stamp }];
    const visibleIds = (items: ReturnType<typeof projectHistoryView>) => items
      .flatMap((item) => item.type === 'messages' ? item.messages : []).map((message) => message.id);
    expect(visibleIds(projectHistoryView(rows, false, true))).toContain('2');
    rows[2].content = body('xdt_card_ix');
    expect(visibleIds(projectHistoryView(rows, false, true))).not.toContain('2');
  });
  it('separates colliding bodies that share an outline stamp', () => {
    const stamp = '16:same-tail';
    const call = { ...row(1, 'tool_use', { toolName: 'Bash', toolUseId: 't', input: { command: 'ls' } }), historyContentStamp: stamp };
    const bodies = ['<tool_use_error>', 'xdt-file:///Al乇坋'];
    const visibleIds = (items: ReturnType<typeof projectHistoryView>) => items
      .flatMap((item) => item.type === 'messages' ? item.messages : []).map((message) => message.id);
    for (const [index, body] of bodies.entries()) {
      const rows = [row(0, 'user', 'Work'), call,
        { ...row(2, 'tool_result', body), toolUseId: 't', historyContentStamp: stamp }];
      const visible = visibleIds(projectHistoryView(rows, false, true)).includes('2');
      expect({ index, visible }).toEqual({ index, visible: index === 1 });
    }
  });
  it('keeps a saved voice call on the timeline beside completed work', () => {
    const call = { ...row(2, 'assistant', ''), agentMeta: { voiceCall: { version: 1, callId: 'call',
      startedAt: 1000, endedAt: 2000, turns: [{ id: 'a', role: 'assistant', text: 'Hello', createdAt: 1500, complete: true }], handoffs: [] } } };
    const rows = [row(0, 'user', 'Start'), row(1, 'thinking', 'checking'), call,
      { ...row(3, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }];
    const visible = projectHistoryView(rows, false, true).flatMap(item => item.type === 'messages' ? item.messages : []);
    expect(visible).toContainEqual(call);
  });
  it('keeps a send_to_session receipt available outside deferred work', () => {
    const rows = [row(0, 'user', 'Start a task'), row(1, 'thinking', 'plan'),
      row(2, 'tool_use', { toolName: 'mcp__cindy_helper__call_tool', toolUseId: 'send', input: { name: 'send_to_session', args: {} } }),
      { ...row(3, 'tool_result', JSON.stringify({ ok: true, target_session_id: 's-1', wake_kind: 'created', target_title: 'Fix it' })), toolUseId: 'send' },
      { ...row(4, 'assistant', 'Started it.'), agentMeta: { turnCompleted: true } }];
    const visible = projectHistoryView(rows, false, true).flatMap(item => item.type === 'messages' ? item.messages : []).map(message => message.id);
    expect(visible).toEqual(expect.arrayContaining(['2', '3']));
  });
  it.each([
    ['a refused send', { name: 'send_to_session' }, JSON.stringify({ ok: false, errorCode: 'NOT_FOUND' }), true],
    ['an outlined failure', { name: 'send_to_session' }, '<tool_use_error>', true],
    ['an outcome the outline left out', { name: 'send_to_session' }, '', true],
    ['a send without a result', { name: 'send_to_session' }, null, true],
    ['another failed tool', { name: 'memory_read' }, JSON.stringify({ ok: false, errorCode: 'NOT_FOUND' }), false],
  ])('keeps %s outside deferred work only when it was not confirmed', (_name, input, content, shown) => {
    const rows = [row(0, 'user', 'Pass it on'), row(1, 'thinking', 'plan'),
      row(2, 'tool_use', { toolName: 'mcp__cindy_helper__call_tool', toolUseId: 'send', input }),
      ...(content === null ? [] : [{ ...row(3, 'tool_result', content), toolUseId: 'send' }]),
      { ...row(4, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }];
    const visible = historyViewLeaves(projectHistoryView(rows, false, true))
      .flatMap(item => item.type === 'messages' ? item.messages : []).map(message => message.id);
    expect(visible.includes('2')).toBe(shown);
    expect(visible.includes('3')).toBe(shown && content !== null);
  });
  it('waits for the result of a send while its turn is running, and keeps it once a later turn runs', () => {
    const rows = [row(0, 'user', 'Pass it on'), row(1, 'thinking', 'plan'),
      row(2, 'tool_use', { toolName: 'mcp__cindy_helper__call_tool', toolUseId: 'send', input: { name: 'send_to_session' } })];
    const shows = (items: HistoryMessageSource[]) => historyViewLeaves(projectHistoryView(items, true, true))
      .some(item => item.type === 'messages' && item.messages.some(message => message.id === '2'));
    expect(shows(rows)).toBe(false);
    expect(shows([...rows, row(3, 'user', 'And now?'), row(4, 'thinking', 'look')])).toBe(true);
  });
  it.each([false, true])('archives interrupted progress in recoverable history ranges (streaming=%s)', (streaming) => {
    const rows = [row(0, 'user', 'Work'), row(1, 'assistant', 'Checking the build'),
      row(2, 'thinking', 'detail'), row(3, 'error', { message: 'Usage limit reached' }),
      row(4, 'user', { text: CONTINUE_AFTER_ERROR_PROMPT }),
      row(5, 'assistant', 'Resuming'), row(6, 'thinking', 'more detail')];
    if (!streaming) rows.push({ ...row(7, 'assistant', 'Done'), agentMeta: { turnCompleted: true } });
    const projected = projectHistoryView(rows, streaming);
    expect(projected.slice(0, 4)).toMatchObject([
      { type: 'messages', messages: [{ id: '0' }] },
      { type: 'work', summary: { firstMessageId: '1', lastMessageId: '2', messageCount: 2, isStreaming: false },
        children: [{ type: 'messages', messages: [{ id: '1' }] },
          { type: 'work', summary: { firstMessageId: '2', lastMessageId: '2' } }] },
      { type: 'messages', messages: [{ id: '3' }] },
      { type: 'messages', messages: [{ id: '4' }] },
    ]);
    expect(historyWorkSummaries(projected).map((summary) => summary.firstMessageId))
      .toEqual(streaming ? ['2', '6', '6'] : ['2', '6']);
    expect(projected.at(-1)).toMatchObject(streaming
      ? { type: 'work', summary: { isStreaming: true } }
      : { type: 'messages', messages: [{ id: '7' }] });
  });

  it.each(['<tool_use_error>Permission denied</tool_use_error>', { isError: true, text: 'Failed' }])('keeps ordinary tool failures in the same recoverable activity range', (content) => {
    const rows = [row(0, 'user', 'Work'), row(1, 'thinking', 'reasoning'),
      { ...row(2, 'tool_use', { toolName: 'Read', input: {} }), toolUseId: 't' },
      { ...row(3, 'tool_result', content), toolUseId: 't' }];
    const visible = projectHistoryView(rows, true).flatMap((item) => item.type === 'messages' ? item.messages : []);
    expect(visible.map((item) => item.id)).toEqual(['0']);
    expect(projectHistoryView(rows, true)[1]).toMatchObject({ summary: { firstMessageId: '1', lastMessageId: '3' } });
  });
  it('reaches the preceding visible conversation without transmitting hundreds of hidden bodies', () => {
    const rows = [row(0, 'user', 'Inspect this problem')];
    for (let id = 1; id <= 600; id++) rows.push(row(id, 'thinking', 'detail '.repeat(1000)));
    rows.push(row(601, 'assistant', 'The result'));
    const projected = projectHistoryView(rows, false);
    expect(projected.map((item) => item.type)).toEqual(['messages', 'work', 'messages']);
    expect(projected[1]).toMatchObject({ summary: {
      firstMessageId: '1', lastMessageId: '600', messageCount: 600,
    } });
    expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(rows).length / 100);
    expect(rows[1].content).toBe('detail '.repeat(1000));
  });

  it('ends a work summary at the latest child finish, not the last row start', () => {
    const base = 1_700_000_000_000;
    const at = (ms: number) => new Date(base + ms).toISOString();
    const rows: HistoryMessageSource[] = [
      { id: '0', clientId: 'c0', role: 'user', content: 'Work', createdAt: at(0) },
      { id: '1', clientId: 'c1', role: 'thinking',
        content: { text: 'reasoning', durationMs: 15_000, finishedAt: base + 15_000 }, createdAt: at(500) },
      { ...row(2, 'tool_use', { toolName: 'Read', input: {} }), createdAt: at(800), toolUseId: 'read' },
      { ...row(3, 'tool_result', 'ok'), createdAt: at(900), toolUseId: 'read' },
      { id: '4', clientId: 'c4', role: 'assistant', content: 'Done', agentMeta: { turnCompleted: true }, createdAt: at(20_000) },
    ];
    const projected = projectHistoryView(rows, false);

    expect(projected[1]).toMatchObject({ summary: { startedAtMs: base, endedAtMs: base + 15_000 } });
  });

  it('keeps work ranges monotonic when a legacy thinking row is ordered after the answer', () => {
    const base = 1_700_000_000_000;
    const at = (ms: number) => new Date(base + ms).toISOString();
    const rows: HistoryMessageSource[] = [
      { id: '0', clientId: 'c0', role: 'user', content: 'Work', createdAt: at(0) },
      { id: '1', clientId: 'c1', role: 'thinking', content: { text: 'reasoning', durationMs: 3_000 }, createdAt: at(5_000) },
      { id: '2', clientId: 'c2', role: 'assistant', content: 'Done', agentMeta: { turnCompleted: true }, createdAt: at(9_000) },
      { id: '3', clientId: 'c3', role: 'thinking',
        content: { text: 'signing off', durationMs: 1_200, finishedAt: base + 9_700 }, createdAt: at(9_700) },
    ];
    const projected = projectHistoryView(rows, false);

    expect(projected.map(item => item.type)).toEqual(['messages', 'work', 'messages', 'work']);
    expect(historyWorkSummaries(projected).map(({ firstMessageId, lastMessageId }) => [firstMessageId, lastMessageId]))
      .toEqual([['1', '1'], ['3', '3']]);
  });

  it('keeps delivery prose, interaction tools and reference-bearing results outside summaries', () => {
    const rows = [row(0, 'user', 'Work'), row(1, 'thinking', 'reasoning'),
      row(2, 'assistant', '# Deliverable\nA useful result'),
      { ...row(3, 'tool_use', { toolName: 'AskUserQuestion', input: {} }), toolUseId: 'ask' },
      { ...row(4, 'tool_use', { toolName: 'Read', input: {} }), toolUseId: 'media' },
      { ...row(5, 'tool_result', 'cindy-media://blobs/example.png'), toolUseId: 'media' },
      row(6, 'assistant', 'Done')];
    const projected = projectHistoryView(rows, false);
    const visible = projected.flatMap((item) => item.type === 'messages' ? item.messages : []);
    expect(visible.map((item) => item.id)).toEqual(['0', '2', '3', '4', '5', '6']);
  });

  it('keeps file artifacts on leaf summaries only, once per nesting level', () => {
    const tool = (id: number, toolUseId: string, path: string): HistoryMessageSource[] => [
      { ...row(id, 'tool_use', { toolName: 'Bash', toolUseId, input: { command: `echo > ${path}` } }), toolUseId,
        historyArtifacts: [{ path, source: 'command', createdAt: row(id, '', '').createdAt, toolUseId }] },
      { ...row(id + 1, 'tool_result', ''), toolUseId }];
    const rows = [row(0, 'user', 'Work'), row(1, 'thinking', 'plan'), ...tool(2, 'a', '/work/a.txt'),
      row(4, 'assistant', 'Halfway there'), row(5, 'thinking', 'more'), ...tool(6, 'b', '/work/b.txt'),
      { ...row(8, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }];
    const projected = projectHistoryView(rows, false, true);
    const outer = projected.find((item) => item.type === 'work' && item.children);
    expect(outer?.type).toBe('work');
    expect(outer?.type === 'work' && 'artifacts' in outer.summary).toBe(false);
    expect(historyWorkSummaries(projected).flatMap((summary) => summary.artifacts ?? []).map((file) => file.path))
      .toEqual(['/work/a.txt', '/work/b.txt']);
  });

  it('keeps sealed history completed when a new active tail arrives before its user row', () => {
    const rows = [row(0, 'thinking', 'old'),
      { ...row(1, 'assistant', 'Done'), agentMeta: { turnCompleted: true } },
      row(2, 'thinking', 'new')];
    expect(projectHistoryView(rows, true).filter((item) => item.type === 'work')
      .map((item) => item.summary.isStreaming)).toEqual([false, true]);
  });

  it.each([
    { turnCompleted: false, turnCost: { amount: 539.3, currency: 'USD' } },
    { userTurnCostUsd: 0.4 },
    { turnUsageDetails: { totalTokens: 12 } },
  ])('folds progress before an answer that carries end-of-turn cost or usage (%j)', (meta) => {
    const rows = [row(0, 'user', 'Work'), row(1, 'assistant', 'Still building'), row(2, 'thinking', 'wait'),
      row(3, 'assistant', 'Still building'), row(4, 'thinking', 'wait'),
      { ...row(5, 'user', 'Is it fine?'), agentMeta: { delivery: 'steer' } },
      { ...row(6, 'assistant', 'Checking CI'), agentMeta: { assistantPhase: 'commentary', ...meta } },
      row(7, 'thinking', 'check'), row(8, 'user', 'Next')];
    const projected = projectHistoryView(rows, false, true);
    expect(projected.map((item) => item.type === 'work' ? `work:${item.summary.firstMessageId}` : item.messages[0].id))
      .toEqual(['0', 'work:1', '5', '6', 'work:7', '8']);
    expect(projected[1]).toMatchObject({ summary: { lastMessageId: '4' } });
  });

  it('still delivers every progress line when only a token-less usage record seals the turn', () => {
    const rows = [row(0, 'user', 'Work'), row(1, 'assistant', 'Still building'), row(2, 'thinking', 'wait'),
      { ...row(3, 'assistant', 'Checking'), agentMeta: { turnUsageDetails: { totalTokens: 0, turnDurationMs: 900 } } },
      row(4, 'user', 'Next')];
    const projected = projectHistoryView(rows, false, true);
    expect(projected[1]).toMatchObject({ type: 'work', children: [{ type: 'messages', messages: [{ id: '1' }] }, { type: 'work' }] });
    expect(historyViewLeaves(projected).flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.id) : []))
      .toEqual(['0', '1', '3', '4']);
  });

  it('keeps generated images out of folded work while screenshots and plain generate_image text stay folded', () => {
    const media = (letter: string) => [{ kind: 'image' as const, url: `cindy-media://blobs/${letter.repeat(64)}.png` }];
    const step = (id: number, name: string, content: string): HistoryMessageSource[] => [
      row(id, 'tool_use', { toolName: name, toolUseId: `t${id}`, acpKind: 'other', input: {} }),
      { ...row(id + 1, 'tool_result', content), toolUseId: `t${id}` },
      row(id + 2, 'assistant', `after ${name}`),
    ];
    const rows = [row(0, 'user', 'Draw a poster'),
      ...step(1, 'Read', withToolProcessMedia('Captured', media('a'))),
      ...step(4, 'generate_image', 'No image this time'),
      ...step(7, 'generate_image', withToolProcessMedia('Generated', media('b'))),
      { ...row(10, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }];
    for (const lazy of [true, false]) {
      const shown = historyViewLeaves(projectHistoryView(rows, false, lazy))
        .flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.id) : []);
      expect(shown).toEqual(expect.arrayContaining(['7', '8']));
      expect(shown).not.toEqual(expect.arrayContaining(['2']));
      expect(shown).not.toEqual(expect.arrayContaining(['5']));
    }
  });

  describe('command images on folded work', () => {
    const media = (...letters: string[]) => letters.map((letter) => (
      { kind: 'image' as const, url: `cindy-media://blobs/${letter.repeat(64)}.png`, source: 'command' as const }));
    const call = (id: number, toolUseId: string) => row(id, 'tool_use', { toolName: 'Bash', toolUseId, input: {} });
    const result = (id: number, toolUseId: string, content: unknown) => ({ ...row(id, 'tool_result', content), toolUseId });
    const drew = (...letters: string[]) => withToolProcessMedia('ok', media(...letters));
    const summaries = (...rows: HistoryMessageSource[]) => historyWorkSummaries(projectHistoryView([row(0, 'user', 'go'), ...rows,
      { ...row(9, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }], false, true));

    it('keeps the newest four and leaves screenshots a tool returned in their step', () => {
      const [summary, ...rest] = summaries(call(1, 't'), result(2, 't', drew('a', 'b', 'c')),
        call(3, 'u'), result(4, 'u', withToolProcessMedia('Captured', [{ kind: 'image', url: media('d')[0]!.url }])),
        call(5, 'v'), result(6, 'v', { text: 'ok', cindy_process_media: media('a', 'e', 'f') }));
      expect(rest).toEqual([]);
      expect(summary).toMatchObject({ toolCount: 3, images: media('c', 'a', 'e', 'f') });
      expect(summaries(call(1, 't'), result(2, 't', 'ok'))[0]).not.toHaveProperty('images');
    });

    it('follows the order of the calls, and changes the revision when a late result brings images', () => {
      expect(summaries(call(1, 't'), call(2, 'u'), result(3, 'u', drew('b')), result(4, 't', drew('a')))[0]!.images)
        .toEqual(media('a', 'b'));
      const late = (content: string) => summaries(call(1, 't'), row(2, 'assistant', 'Still drawing'), result(3, 't', content))
        .find((summary) => summary.toolCount === 1 && summary.messageCount === 1)!;
      expect(late(drew('a')).images).toEqual(media('a'));
      expect(late(drew('a')).revision).not.toBe(late('ok').revision);
      expect(late(drew('a')).revision).not.toBe(late(drew('b')).revision);
    });
  });

  it('preserves escaped visible results and content/order-sensitive work revisions', () => {
    expect(hasVisibleHistoryResult('{"\\u0078dt_card_id":"card-1"}')).toBe(true);
    expect(hasVisibleHistoryResult('{"url":"xdt-file:\\/\\/\\/work\\/out.pdf"}')).toBe(true);
    expect(hasVisibleHistoryResult(JSON.stringify({ ok: true, target_session_id: 's1', wake_kind: 'created' }))).toBe(true);
    expect(hasVisibleHistoryResult(JSON.stringify({ ok: true, rows: [1, 2, 3] }))).toBe(false);
    expect(hasVisibleHistoryResult('')).toBe(false);

    const a = row(1, 'tool_use', { toolName: 'Bash', toolUseId: 't1', input: { command: 'echo 1' } });
    const b = row(2, 'tool_use', { toolName: 'Bash', toolUseId: 't2', input: { command: 'echo 2' } });
    const base = historyWorkSummaries(projectHistoryView([row(0, 'user', 'go'), a, b], false, true))[0]!.revision;
    const edited = historyWorkSummaries(projectHistoryView([
      row(0, 'user', 'go'),
      a,
      { ...b, content: { toolName: 'Bash', toolUseId: 't2', input: { command: 'echo 3' } } },
    ], false, true))[0]!.revision;
    const reordered = historyWorkSummaries(projectHistoryView([row(0, 'user', 'go'), b, a], false, true))[0]!.revision;
    expect(edited).not.toBe(base);
    expect(reordered).not.toBe(base);
  });
});

describe('automatic process detail reading', () => {
  it('automatically reads all pages without a user pagination action', async () => {
    const cursors: Array<string | null> = [];
    const received: string[] = [];
    await readHistoryWorkDetails({
      isCurrent: () => true,
      readPage: async (cursor) => {
        cursors.push(cursor);
        const index = cursor === null ? 1 : 2;
        return { version: 1, messages: [row(index, 'thinking', 'detail')],
          hasMore: index === 1, nextCursor: index === 1 ? '1' : null };
      },
      onPage: (rows) => received.push(...rows.map((item) => item.id)),
    });
    expect(cursors).toEqual([null, '1']);
    expect(received).toEqual(['1', '2']);
  });

  it('does not publish a late page after collapse or invalidation', async () => {
    let current = true;
    const received: unknown[] = [];
    await readHistoryWorkDetails({
      isCurrent: () => current,
      readPage: async () => {
        current = false;
        return { version: 1, messages: [row(1, 'thinking', 'late')], hasMore: false, nextCursor: null };
      },
      onPage: (rows) => received.push(rows),
    });
    expect(received).toEqual([]);
  });
});

import { HistoryViewController, type HistoryViewSnapshot } from '../historyViewController.js';
import { renderHistoryView } from '../historyViewRender.js';
import { resolveHistoryReadingTail } from '../historyReadingTail.js';

it('does not bind subagent detail fetching to a desktop summary-only enclosing group', async () => {
  const source = [row(0, 'user', 'Question'), row(1, 'tool_use', { toolName: 'Agent', toolUseId: 'toolu_a', input: {} }),
    { ...row(2, 'thinking', 'Internal'), agentMeta: { parentUuid: 'toolu_a' } }, row(3, 'assistant', 'Answer')];
  const details = vi.fn();
  const view = new HistoryViewController<HistoryMessageSource>({
    page: async () => ({ version: 1, items: projectHistoryView(source, false, true), hasMore: false, nextCursor: null }),
    details, expanded: async () => undefined,
  });
  await view.refresh();
  type Item = { ids: string[]; children?: Item[]; deferred?: unknown };
  const rendered = renderHistoryView<HistoryMessageSource, Item>({ view, snapshot: view.getSnapshot(), liveMessages: [], streaming: false,
    build: () => [{ ids: [], children: [{ ids: ['c1'] }] }],
    structure: { placeholder: () => source[0], children: (item) => item.children, sourceIds: (item) => item.ids,
      rebuild: (item, children, deferred) => ({ ...item, children, deferred }) },
  });
  expect(rendered[0].deferred).toBeUndefined();
  expect(details).not.toHaveBeenCalled();
  view.setActive(false);
});

const ungroupedStructure = {
  placeholder: (summary: import('../historyView.js').HistoryWorkSummary) => ({ ...row(1, 'thinking', ''),
    clientId: summary.anchorClientId ?? summary.key.slice(5) }),
  children: () => undefined,
  sourceIds: () => [],
  rebuild: (item: unknown) => item,
};

describe('shared history view lifecycle', () => {
  it('reports count-only cache/page transitions even when the diagnostic sink throws', async () => {
    const cachedItems = projectHistoryView([row(0, 'user', 'private cached body')], false);
    const freshItems = projectHistoryView([row(0, 'user', 'private cached body'), row(1, 'assistant', 'private answer')], false);
    const diagnostic = vi.fn(() => { throw new Error('diagnostic unavailable'); });
    const view = new HistoryViewController<HistoryMessageSource>({
      refreshOnResume: false, diagnostic,
      page: async () => ({ version: 1, items: freshItems, hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.restoreCachedView(async () => ({ ...view.getSnapshot(), items: cachedItems, ready: true }));
    await view.refresh();
    expect(view.getSnapshot()).toMatchObject({ ready: true, error: null, items: freshItems });
    expect(diagnostic.mock.calls).toEqual([
      [{ source: 'cache', previousItemCount: 0, itemCount: 1, messageCount: 1,
        detailMessageCount: 0, ready: true, stale: true }],
      [{ source: 'latest', previousItemCount: 1, itemCount: 2, messageCount: 2,
        detailMessageCount: 0, ready: true, stale: false }],
    ]);
    view.setActive(false);
  });

  it('preserves cached content on managed resume and still reconciles changes during a read', async () => {
    vi.useFakeTimers();
    const page = (content: string) => ({ version: 1 as const,
      items: projectHistoryView([row(0, 'user', content)], false), hasMore: false, nextCursor: null });
    const read = vi.fn(async () => page('cached'));
    const view = new HistoryViewController({ page: read, refreshOnResume: false,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined });
    try {
      await view.refresh();
      view.setActive(false);
      view.setNetworkAvailable(false);
      view.setActive(true);
      view.setNetworkAvailable(true);
      expect(read).toHaveBeenCalledTimes(1);
      expect(view.getSnapshot()).toMatchObject({ ready: true, stale: true, items: page('cached').items });
      let resolve!: (value: ReturnType<typeof page>) => void;
      read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
      const syncing = view.refresh();
      view.invalidate();
      await vi.advanceTimersByTimeAsync(500);
      read.mockResolvedValue(page('edited'));
      resolve(page('cached'));
      await syncing;
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(3);
      expect(view.getSnapshot().items).toEqual(page('edited').items);
    } finally { view.setActive(false); vi.useRealTimers(); }
  });

  it.each([true, false])('retains loaded history only when regrouping proves the same source start (%s)', async (overlap) => {
    const prefix = projectHistoryView([row(0, 'user', 'Earlier')], false);
    const rows = [row(1, 'assistant', 'Looking into it'), row(2, 'thinking', 'details'),
      row(3, 'assistant', 'Checking another part'), row(4, 'thinking', 'more')];
    const running = projectHistoryView(rows, true);
    const completed = projectHistoryView([...rows, row(5, 'assistant', 'Done')], false);
    expect(completed[0].key).not.toBe(running[0].key);
    const replacement = overlap ? completed : projectHistoryView([row(9, 'user', 'Replaced')], false);
    const read = vi.fn(async (): Promise<HistoryViewPage<HistoryMessageSource>> => ({ version: 1 as const, items: running, hasMore: true, nextCursor: 'latest' }));
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    await view.refresh();
    read.mockResolvedValueOnce({ version: 1, items: prefix, hasMore: true, nextCursor: 'older' });
    await view.refresh(true);
    read.mockResolvedValueOnce({ version: 1, items: replacement, hasMore: true, nextCursor: 'new' });
    if (!overlap) read.mockResolvedValueOnce({ version: 1, items: [], hasMore: false, nextCursor: null });
    await view.refresh();
    expect(view.getSnapshot().items).toEqual(overlap ? [...prefix, ...completed] : replacement);
    expect(view.getSnapshot().nextCursor).toBe(overlap ? 'older' : null);
    expect(view.getSnapshot().hasMore).toBe(overlap);
  });

  it('reuses retained history without reading its body on a latest-page refresh', async () => {
    let retainedBodyReads = 0;
    let latestBody = 'before';
    const retained = row(0, 'user', 'Earlier');
    Object.defineProperty(retained, 'content', {
      enumerable: true,
      get: () => { retainedBodyReads++; return 'Earlier'; },
    });
    const page = vi.fn(async (before?: string): Promise<HistoryViewPage<HistoryMessageSource>> => ({
      version: 1,
      items: before
        ? [{ type: 'messages', key: 'earlier', messages: [retained] }]
        : projectHistoryView([row(1, 'user', latestBody)], false),
      hasMore: !before,
      nextCursor: before ? null : 'latest',
    }));
    const view = new HistoryViewController({
      refreshOnResume: false,
      page,
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    await view.refresh(true);
    const loaded = view.getSnapshot();
    view.setActive(false);
    view.setActive(true);
    expect(page).toHaveBeenCalledTimes(2);
    await view.refresh(false, true);
    expect(view.getSnapshot().items).toBe(loaded.items);

    latestBody = 'edited';
    await view.refresh();
    const edited = view.getSnapshot();
    expect(edited.items[0]).toBe(loaded.items[0]);
    expect(edited.items[1]).toMatchObject({ type: 'messages', messages: [{ content: 'edited' }] });
    expect(edited).toMatchObject({ stale: false, hasMore: false, nextCursor: null });
    expect(retainedBodyReads).toBe(0);
    view.setActive(false);
  });

  it.each(['success', 'failure', 'blur', 'unavailable'])('reads again after an ACK over an in-flight %s without changing expansion', async (outcome) => {
    const page = { version: 1 as const, items: projectHistoryView([row(1, 'thinking', 'detail')], true), hasMore: false, nextCursor: null };
    let resolve!: (value: typeof page) => void;
    let reject!: (error: Error) => void;
    const read = vi.fn(() => Promise.resolve(page));
    const expanded = vi.fn(async () => undefined);
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1 as const, messages: [row(1, 'thinking', 'detail')], hasMore: false, nextCursor: null }), expanded });
    await view.refresh();
    const work = page.items.find(item => item.type === 'work')!;
    view.setExpanded(work.key, true);
    read.mockImplementationOnce(() => new Promise((done, fail) => { resolve = done; reject = fail; }));
    const old = view.refresh();
    const ack = view.refresh(false, true);
    const repeated = view.refresh(false, true);
    if (outcome === 'blur') view.setActive(false);
    if (outcome === 'failure') reject(new Error('temporary timeout'));
    else if (outcome === 'unavailable') reject(new Error('[UNSUPPORTED_CAPABILITY] oversized'));
    else resolve(page);
    await Promise.all([old, ack, repeated]);
    expect(read).toHaveBeenCalledTimes(outcome === 'blur' || outcome === 'unavailable' ? 2 : 3);
    if (outcome === 'success' || outcome === 'failure') {
      expect(view.getSnapshot().expanded.has(work.key)).toBe(true);
      expect(view.getSnapshot().error).toBeNull();
      await new Promise(done => setTimeout(done, 0));
      expect(expanded).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ key: work.key })]));
    }
  });

  it.each(['reset', 'reset twice', 'reactivate'])('awaits the current read after %s, including a late failure', async (transition) => {
    for (const oldFailure of [false, true]) {
      const reads: Array<{ resolve(page: HistoryViewPage<HistoryMessageSource>): void; reject(error: Error): void }> = [];
      const page = { version: 1 as const, items: projectHistoryView([row(1, 'user', 'current')], false), hasMore: false, nextCursor: null };
      const view = new HistoryViewController<HistoryMessageSource>({
        page: () => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }),
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined,
      });
      const old = view.refresh();
      if (transition === 'reactivate') { view.setActive(false); view.setActive(true); }
      else view.reset();
      const intermediate = view.refresh();
      if (transition === 'reset twice') view.reset();
      let settled = false;
      const current = view.refresh().then(() => { settled = true; });
      const repeated = view.refresh();
      if (oldFailure) reads[0].reject(new Error('timeout'));
      else reads[0].resolve({ ...page, items: [] });
      await old;
      await new Promise((done) => setTimeout(done, 0));
      expect(reads).toHaveLength(2);
      expect(settled).toBe(false);
      expect(view.getSnapshot()).toMatchObject({ ready: false, error: null });
      reads[1].resolve(page);
      await Promise.all([intermediate, current, repeated]);
      expect(view.getSnapshot()).toMatchObject({ ready: true, items: page.items, error: null });
      expect(reads).toHaveLength(2);
    }
  });

  it('cancels a queued reset read on blur and exposes a subsequent current failure', async () => {
    let resolve!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    const read = vi.fn(() => new Promise<HistoryViewPage<HistoryMessageSource>>((done) => { resolve = done; }));
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    const old = view.refresh();
    view.reset();
    const queued = view.refresh();
    view.setActive(false);
    resolve({ version: 1, items: [], hasMore: false, nextCursor: null });
    await Promise.all([old, queued]);
    expect(read).toHaveBeenCalledTimes(1);
    const failure = new Error('timeout');
    read.mockRejectedValueOnce(failure);
    view.setActive(true);
    await view.refresh();
    expect(view.getSnapshot()).toMatchObject({ ready: false, loading: false, error: failure });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('preserves an opposite-direction request during a pending page (older=%s)', async (older) => {
    let resolve!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    const page: HistoryViewPage<HistoryMessageSource> = { version: 1, items: projectHistoryView([row(2, 'user', 'current')], false), hasMore: true, nextCursor: '2' };
    const read = vi.fn(async (_before?: string) => page);
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    await view.refresh();
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const current = view.refresh(older);
    const queued = [view.refresh(!older), view.refresh(!older)];
    expect(read).toHaveBeenCalledTimes(2);
    resolve(page);
    await Promise.all([current, ...queued]);
    expect(read.mock.calls.map(([before]) => before)).toEqual([undefined, older ? '2' : undefined, older ? undefined : '2']);
  });

  it('cancels queued older intent when the view leaves before the current request settles', async () => {
    let resolve!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    const read = vi.fn(() => new Promise<HistoryViewPage<HistoryMessageSource>>((done) => { resolve = done; }));
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    const current = view.refresh();
    const older = view.refresh(true);
    view.setActive(false);
    resolve({ version: 1, items: [], hasMore: true, nextCursor: '2' });
    await Promise.all([current, older]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('clears a ready projection on Host downgrade and rejects late detail results', async () => {
    const read = vi.fn(async () => ({ version: 1 as const, items: projectHistoryView([row(1, 'thinking', 'old')], true), hasMore: false, nextCursor: null }));
    let resolve!: (page: { version: 1; messages: HistoryMessageSource[]; hasMore: false; nextCursor: null }) => void;
    const view = new HistoryViewController({ page: read,
      details: () => new Promise<Parameters<typeof resolve>[0]>((done) => { resolve = done; }), expanded: async () => undefined });
    await view.refresh();
    view.setExpanded(view.getSnapshot().items[0].key, true);
    read.mockRejectedValueOnce(new Error('timeout'));
    await view.refresh();
    expect(view.getSnapshot().ready).toBe(true);
    read.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old Host'));
    await view.refresh();
    resolve({ version: 1, messages: [row(1, 'thinking', 'late')], hasMore: false, nextCursor: null });
    await new Promise((done) => setTimeout(done, 0));
    expect(view.getSnapshot()).toMatchObject({ ready: false, items: [], hasMore: false, nextCursor: null });
    expect(view.getSnapshot().details.size).toBe(0);
    expect(view.getSnapshot().expanded.size).toBe(0);
  });

  it('discards late details for a range removed by a refreshed page', async () => {
    let rows = [row(1, 'thinking', 'old')];
    let resolve!: (page: { version: 1; messages: HistoryMessageSource[]; hasMore: false; nextCursor: null }) => void;
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView(rows, false), hasMore: false, nextCursor: null }),
      details: () => new Promise<Parameters<typeof resolve>[0]>(done => { resolve = done; }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const group = view.getSnapshot().items[0];
    if (group.type !== 'work') throw new Error('Expected a work group');
    view.setExpanded(group.key, true);
    const pending = view.loadDetails(group.summary);
    rows = [row(1, 'assistant', 'updated')];
    await view.refresh();
    expect(historyWorkSummaries(view.getSnapshot().items)).toHaveLength(0);
    resolve({ version: 1, messages: [row(1, 'thinking', 'late body')], hasMore: false, nextCursor: null });
    await pending;
    expect(view.getSnapshot().details.size).toBe(0);
  });

  it.each([
    { cached: false, preview: true }, { cached: true, preview: true }, { cached: false, preview: false },
  ])('stops a cancelled paginated read (cached=$cached, preview=$preview)', async ({ cached, preview }) => {
    const body = row(1, 'thinking', 'x'.repeat(1024 * 1024));
    const items = projectHistoryView([body], preview);
    const warm = cached ? [row(1, 'thinking', 'previous complete body')] : [];
    let finish!: (page: { version: 1; messages: HistoryMessageSource[]; hasMore: false; nextCursor: null }) => void;
    let started!: () => void;
    const secondPage = new Promise<void>(resolve => { started = resolve; });
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async (_ref, after) => {
        if (!after) return { version: 1, messages: [body], hasMore: true, nextCursor: 'next' };
        started();
        return new Promise<Parameters<typeof finish>[0]>(resolve => { finish = resolve; });
      },
      expanded: async () => undefined,
    });
    if (cached) await view.restoreCachedView(async () => ({
      ...view.getSnapshot(), items, ready: true,
      details: new Map([[items[0].key, { messages: warm, revision: 'previous', lastMessageId: body.id,
        loading: false, complete: true, error: null }]]),
    }));
    await view.refresh();
    const group = view.getSnapshot().items[0];
    if (group.type !== 'work') throw new Error('Expected a work group');
    view.setExpanded(group.key, true);
    const pending = view.loadDetails(group.summary);
    await secondPage;
    expect(view.getSnapshot().details.get(group.key)).toMatchObject({
      messages: cached ? warm : preview ? [] : [body], loading: true,
    });
    view.setExpanded(group.key, false);
    const cancelled = view.getSnapshot().details.get(group.key);
    if (cached || preview) expect(cancelled).toMatchObject({ messages: warm, loading: false, complete: false });
    else expect(cancelled).toBeUndefined();
    finish({ version: 1, messages: [], hasMore: false, nextCursor: null });
    await pending;
    expect(view.getSnapshot().details.get(group.key)).toBe(cancelled);
  });

  it.each(['completed', 'lines', 'preview', 'preview-full'] as const)(
    'preserves partial-read availability outside the preview-switch path (%s)', async (mode) => {
      const rows = Array.from({ length: 8 }, (_, i) => row(i + 1, 'thinking', `step ${i}`));
      const items = projectHistoryView(rows, mode !== 'completed');
      const group = items[0];
      if (group.type !== 'work') throw new Error('Expected a work group');
      if (mode === 'lines') group.summary.lines = [];
      const summary = mode === 'preview' ? group.summary.preview! : group.summary;
      const first = rows.findIndex(message => message.id === summary.firstMessageId);
      const firstPage = rows.slice(first, first + 2);
      let fail!: (error: Error) => void;
      let started!: () => void;
      const secondPage = new Promise<void>(resolve => { started = resolve; });
      const view = new HistoryViewController<HistoryMessageSource>({
        page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
        details: async (_ref, after) => {
          if (!after) return { version: 1, messages: firstPage, hasMore: true, nextCursor: 'next' };
          started();
          return new Promise((_resolve, reject) => { fail = reject; });
        },
        expanded: async () => undefined,
      });
      await view.refresh();
      view.setExpanded(summary.key, true);
      const pending = view.loadDetails(summary);
      await secondPage;
      const visible = mode === 'preview-full' ? [] : firstPage;
      expect(view.getSnapshot().details.get(summary.key)).toMatchObject({ messages: visible, loading: true });
      const error = new Error('Second page failed');
      fail(error);
      await pending;
      expect(view.getSnapshot().details.get(summary.key)).toMatchObject({ messages: visible, loading: false, error });
      view.setActive(false);
    },
  );

  it.each([false, true])('joins an expanded detail read through its latest revision (changed=%s)', async (changed) => {
    let rows = [row(1, 'thinking', 'old')];
    const replies: Array<(page: { version: 1; messages: HistoryMessageSource[]; hasMore: false; nextCursor: null }) => void> = [];
    const details = vi.fn(() => new Promise<Parameters<typeof replies[number]>[0]>(resolve => { replies.push(resolve); }));
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView(rows, true), hasMore: false, nextCursor: null }),
      details, expanded: async () => undefined,
    });
    await view.refresh();
    const group = view.getSnapshot().items[0];
    if (group.type !== 'work') throw new Error('Expected a work group');
    view.setExpanded(group.key, true);
    let completed = false;
    const joined = view.loadDetails(group.summary).then(() => { completed = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(completed).toBe(false);
    expect(details).toHaveBeenCalledTimes(1);
    if (changed) {
      rows = [row(1, 'thinking', 'corrected'), row(2, 'thinking', 'appended')];
      await view.refresh();
      expect(details).toHaveBeenCalledTimes(1);
    }
    replies[0]({ version: 1, messages: [row(1, 'thinking', 'old')], hasMore: false, nextCursor: null });
    if (changed) {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(completed).toBe(false);
      expect(details).toHaveBeenCalledTimes(2);
      replies[1]({ version: 1, messages: rows, hasMore: false, nextCursor: null });
    }
    await joined;
    expect(view.getSnapshot().details.get(group.key)).toMatchObject({ complete: true, loading: false, messages: rows });
    const latest = view.getSnapshot().items[0];
    if (latest.type !== 'work') throw new Error('Expected the current work group');
    await view.loadDetails(latest.summary);
    expect(details).toHaveBeenCalledTimes(changed ? 2 : 1);
  });

  it('reloads an edited prefix when new rows arrive in the same revision', async () => {
    let rows = [row(1, 'thinking', 'old'), row(2, 'thinking', 'tail')];
    const cursors: Array<string | undefined> = [];
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView(rows, false), hasMore: false, nextCursor: null }),
      details: async (_summary, after) => {
        cursors.push(after);
        return { version: 1, messages: rows.filter((item) => !after || Number(item.id) > Number(after)), hasMore: false, nextCursor: null };
      },
      expanded: async () => undefined,
    });
    await view.refresh();
    const key = view.getSnapshot().items[0].key;
    view.setExpanded(key, true);
    await new Promise((done) => setTimeout(done, 0));
    rows = [row(1, 'thinking', 'corrected'), rows[1], row(3, 'thinking', 'appended')];
    await view.refresh();
    await new Promise((done) => setTimeout(done, 0));
    expect(cursors).toEqual([undefined, undefined]);
    expect(view.getSnapshot().details.get(key)?.messages.map((item) => item.content))
      .toEqual(['corrected', 'tail', 'appended']);
    await view.refresh();
    expect(cursors).toHaveLength(2);
  });

  it.each([true, false])('keeps loaded details across unrelated page revisions when the Host tracks content (%s)', async (tracked) => {
    const rows = [row(1, 'thinking', 'body')];
    let revision = 'page-1', contentRevision = 'content-1';
    const loading: boolean[] = [];
    const details = vi.fn(async () => ({ version: 1 as const, messages: rows, hasMore: false, nextCursor: null }));
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => {
        const items = projectHistoryView(rows, false);
        for (const summary of historyWorkSummaries(items)) Object.assign(summary, { revision }, tracked ? { contentRevision } : {});
        return { version: 1, items, hasMore: false, nextCursor: null };
      },
      details, expanded: async () => undefined,
    });
    await view.refresh();
    const key = view.getSnapshot().items[0].key;
    view.setExpanded(key, true);
    await vi.waitFor(() => expect(view.getSnapshot().details.get(key)?.complete).toBe(true));
    view.subscribe(() => { loading.push(view.getSnapshot().details.get(key)?.loading === true); });
    revision = 'page-2';
    await view.refresh();
    await vi.waitFor(() => expect(view.getSnapshot().details.get(key)?.complete).toBe(true));
    expect(details).toHaveBeenCalledTimes(tracked ? 1 : 2);
    expect(loading.includes(true)).toBe(!tracked);
    revision = 'page-3'; contentRevision = 'content-2';
    await view.refresh();
    await vi.waitFor(() => expect(details).toHaveBeenCalledTimes(tracked ? 2 : 3));
    view.setActive(false);
  });

  it('keeps an in-flight first read valid across repeated activation and releases collapsed intent', async () => {
    let resolve!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    const intents: string[][] = [];
    const view = new HistoryViewController<HistoryMessageSource>({
      page: () => new Promise((done) => { resolve = done; }),
      details: async () => ({ version: 1, messages: [row(1, 'thinking', 'body')], hasMore: false, nextCursor: null }),
      expanded: async (refs) => { intents.push(refs.map((ref) => ref.key)); },
    });
    const pending = view.refresh();
    view.setActive(true);
    view.setActive(true);
    const items = projectHistoryView([row(1, 'thinking', 'body')], true);
    resolve({ version: 1, items, hasMore: false, nextCursor: null });
    await pending;
    expect(view.getSnapshot().ready).toBe(true);
    view.setExpanded(items[0].key, true);
    await new Promise((done) => setTimeout(done, 0));
    expect(view.getSnapshot().details.get(items[0].key)?.complete).toBe(true);
    view.setExpanded(items[0].key, false);
    await new Promise((done) => setTimeout(done, 0));
    expect(intents.at(-1)).toEqual([]);
  });

  it('trims the warm cache once when a mounted group releases its detail ranges', async () => {
    const visited: string[] = [];
    const messages = Array.from({ length: 6 }, (_, index) => ({
      ...row(index + 1, 'thinking', ''),
      get content() { visited.push(this.id); return 'cached body'; },
    }));
    const items = messages.flatMap(message => projectHistoryView([message], false));
    const summaries = historyWorkSummaries(items);
    const keys = summaries.slice(2).map(summary => summary.key);
    const heldKey = keys[0];
    const queue = { tail: Promise.resolve() };
    const expanded = vi.fn(async (_refs: readonly { key: string }[]) => {});
    const readDetails = vi.fn(async () => { throw new Error('Expected a warm read'); });
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: readDetails, expanded,
    }, queue);
    const details = new Map(summaries.map((summary, index) => [summary.key, {
      messages: [messages[index]], revision: summary.revision, lastMessageId: summary.lastMessageId,
      loading: false, complete: true, error: null,
    }]));
    await view.restoreCachedView(async () => ({
      items, details, expanded: new Set(), nextCursor: null, hasMore: false,
      loading: false, ready: true, error: null,
    }));

    const release = view.retainExpanded(keys);
    const releaseShared = view.retainExpanded([heldKey]);
    await queue.tail;
    const notify = vi.fn();
    const unsubscribe = view.subscribe(notify);
    visited.length = 0;
    release();
    release();
    await queue.tail;

    expect([...view.getSnapshot().expanded]).toEqual([heldKey]);
    expect(view.getSnapshot().details).toBe(details);
    expect(visited.toSorted()).toEqual(messages.filter((_, i) => i !== 2).map(message => message.id));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(expanded.mock.calls.map(([refs]) => refs.map(ref => ref.key))).toEqual([keys, [heldKey]]);
    expect(readDetails).not.toHaveBeenCalled();

    releaseShared();
    await queue.tail;
    expect([...view.getSnapshot().expanded]).toEqual([]);
    expect(expanded.mock.calls.at(-1)?.[0]).toEqual([]);
    unsubscribe();
  });

  it.each([false, true])('coalesces queued interest behind a slow ACK (rejected=%s)', async (rejected) => {
    const items = projectHistoryView([row(1, 'thinking', 'body')], true);
    const queue = { tail: Promise.resolve() };
    let settle!: () => void;
    const expanded = vi.fn(async (_refs: readonly { key: string }[]): Promise<void> => undefined);
    const view = new HistoryViewController<HistoryMessageSource>({
      refreshOnResume: false,
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded,
    }, queue);
    await view.refresh();
    await queue.tail;
    expanded.mockClear();
    expanded.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      settle = () => rejected ? reject(new Error('ACK timeout')) : resolve();
    }));
    view.setExpanded(items[0].key, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(expanded).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 3; index++) {
      view.setExpanded(items[0].key, false);
      await view.refresh();
      view.setExpanded(items[0].key, true);
    }
    view.setExpanded(items[0].key, false);
    settle();
    await queue.tail;
    expect(expanded.mock.calls.map(([refs]) => refs.map(ref => ref.key))).toEqual([[items[0].key], []]);
    view.setNetworkAvailable(false);
    view.setNetworkAvailable(true);
    await view.refresh();
    await queue.tail;
    expect(expanded).toHaveBeenCalledTimes(3);
    view.setActive(false);
    await queue.tail;
  });

  it('keeps an old Host release ordered before a replacement controller subscription', async () => {
    const items = projectHistoryView([row(1, 'thinking', 'body')], true);
    let release!: () => void;
    const queue = { tail: new Promise<void>(resolve => { release = resolve; }) };
    const sent: string[] = [];
    const create = (host: string) => new HistoryViewController<HistoryMessageSource>({
      refreshOnResume: false,
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async refs => { sent.push(`${host}:${refs.length}`); },
    }, queue);
    const oldView = create('old');
    await oldView.refresh();
    oldView.setExpanded(items[0].key, true);
    oldView.setActive(false);
    const nextView = create('next');
    await nextView.refresh();
    nextView.setExpanded(items[0].key, true);
    release();
    await queue.tail;
    expect(sent).toEqual(['old:0', 'next:1']);
    nextView.setActive(false);
    await queue.tail;
    expect(sent.at(-1)).toBe('next:0');
  });

  it.each([false, true])('releases old detail interest when reset before a replacement page is ready (inactive=%s)', async (inactive) => {
    const items = projectHistoryView([row(1, 'thinking', 'body')], true);
    let first = true;
    const expanded = vi.fn(async () => undefined);
    const view = new HistoryViewController<HistoryMessageSource>({
      page: () => first ? (first = false, Promise.resolve({ version: 1, items, hasMore: false, nextCursor: null }))
        : new Promise(() => undefined),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded,
    });
    await view.refresh();
    view.setExpanded(items[0].key, true);
    await new Promise((done) => setTimeout(done, 0));
    expect(expanded).toHaveBeenLastCalledWith([{ key: items[0].key, firstMessageId: '1', lastMessageId: '1' }]);
    if (inactive) view.setActive(false);
    view.reset();
    await new Promise((done) => setTimeout(done, 0));
    expect(view.getSnapshot().ready).toBe(false);
    expect(expanded).toHaveBeenLastCalledWith([]);
    view.setActive(false);
  });

  it.each(['live', 'mixed', 'preview', 'stored'])('matches persisted detail boundaries without changing reference identity: %s', async (mode) => {
    const persisted = [row(1, 'thinking', 'first'), row(2, 'thinking', 'last')];
    const references = persisted.map((message, index) => ({ ...message,
      id: mode === 'stored' ? message.clientId : mode === 'mixed' && index === 0
        ? message.id : `history-live:${message.clientId}` }));
    const items = projectHistoryView(references, true);
    if (items[0].type !== 'work') throw new Error('missing work');
    const summary = items[0].summary;
    if (mode === 'preview') summary.preview = { ...summary, key: 'preview' };
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: persisted, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const key = mode === 'preview' ? 'preview' : summary.key;
    view.setExpanded(key, true);
    await new Promise(done => setTimeout(done, 0));
    const snapshot = view.getSnapshot();
    const detail = snapshot.details.get(key)!;
    const details = new Map(snapshot.details);
    details.set(key, { ...detail, messages: [row(0, 'thinking', 'before'), ...persisted, row(3, 'thinking', 'after')] });
    const rendered = renderHistoryView({ view, snapshot: { ...snapshot, details }, liveMessages: [], streaming: true,
      build: messages => messages.map(message => message.content), structure: ungroupedStructure });
    if (mode === 'stored') expect(rendered).not.toContain('first');
    else expect(rendered).toEqual(['first', 'last']);
    expect(view.getSnapshot().items).toEqual(items);
    expect([...snapshot.expanded]).toEqual([key]);
    view.setActive(false);
  });

  it('tells which loaded calls the summary images already cover', async () => {
    const images = [{ kind: 'image' as const, url: `cindy-media://blobs/${'a'.repeat(64)}.png`, source: 'command' as const }];
    const stored = [row(1, 'tool_use', { toolName: 'Bash', toolUseId: 't', input: {} }),
      { ...row(2, 'tool_result', withToolProcessMedia('ok', images)), toolUseId: 't' }];
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView(stored, false, true), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: stored, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    view.setExpanded(historyWorkSummaries(view.getSnapshot().items)[0]!.key, true);
    await new Promise(done => setTimeout(done, 0));
    type Item = { id: string; children?: Item[]; deferred?: DeferredHistoryWork };
    const [work] = renderHistoryView<HistoryMessageSource, Item>({
      view, snapshot: view.getSnapshot(), streaming: false, isLive: () => true,
      liveMessages: [row(3, 'tool_use', { toolName: 'Bash', toolUseId: 'u', input: {} })],
      build: (rows) => [{ id: 'work', children: rows.map((item) => ({ id: item.clientId })) }],
      structure: { placeholder: (summary) => row(1, 'thinking', summary.key), children: (item) => item.children,
        sourceIds: (item) => [item.id], rebuild: (item, children, deferred) => ({ ...item, children, deferred }) },
    });
    expect(work!.children!.map((item) => item.id)).toEqual(['c1', 'c2', 'c3']);
    expect(work!.deferred).toMatchObject({ images });
    expect([...work!.deferred!.imageCallIds!]).toEqual(['c1', 'c2']);
    view.setActive(false);
  });

  it('does not revive durable messages removed by rewind through the live overlay', async () => {
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView([row(1, 'user', 'kept')], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const rendered = renderHistoryView({
      view, snapshot: view.getSnapshot(), liveMessages: [row(2, 'assistant', 'rewound')], streaming: false,
      build: (rows) => rows.map((item) => item.clientId), structure: ungroupedStructure,
      isLive: () => false,
    });
    expect(rendered).toEqual(['c1']);
  });

  it('preserves pending observation order without moving known history or other live rows', async () => {
    const known = row(1, 'assistant', 'history');
    const first = row(4, 'assistant', 'first pending');
    const second = row(2, 'assistant', 'second pending');
    const other = row(3, 'user', 'other live');
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView([known], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const liveMessages = [known, second, other, first];
    const pendingHandoff = new Set(['removed', known.clientId, first.clientId, second.clientId]);
    const output = renderHistoryView({ view, snapshot: view.getSnapshot(), liveMessages, pendingHandoff,
      streaming: true, isLive: () => true, build: rows => [...rows], structure: ungroupedStructure });
    expect(output).toEqual([known, first, other, second]);
    expect(liveMessages).toEqual([known, second, other, first]);
    expect([...pendingHandoff]).toEqual(['removed', known.clientId, first.clientId, second.clientId]);
    view.setActive(false);
  });

  it.each(['pending', 'blocked'])('anchors %s local users to the reordered handoff slots', async (status) => {
    const known = row(10, 'assistant', 'history');
    const first = row(4, 'assistant', 'first');
    const second = row(2, 'assistant', 'second');
    const users = [20, 21, 22, 23].map(id => ({ ...row(id, 'user', status), createdAt: row(0, 'user', '').createdAt }));
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView([known], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const liveMessages = [known, users[0], second, users[1], users[2], first, users[3]];
    const output = renderHistoryView({ view, snapshot: view.getSnapshot(), liveMessages,
      pendingHandoff: new Set([first.clientId, second.clientId]), streaming: true,
      isLocalUser: message => message.role === 'user' && message.content === status,
      build: rows => [...rows], structure: ungroupedStructure });
    expect(output).toEqual([known, users[0], first, users[1], users[2], second, users[3]]);
    expect(liveMessages).toEqual([known, users[0], second, users[1], users[2], first, users[3]]);
    view.setActive(false);
  });

  it('keeps ephemeral cards in local order without reviving removed history or duplicating persisted rows', async () => {
    type Message = HistoryMessageSource & { localCard?: boolean };
    const source = [row(10, 'assistant', 'history'), row(11, 'user', 'next question')];
    const view = new HistoryViewController<Message>({
      page: async () => ({ version: 1, items: projectHistoryView(source, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const help = { ...row(1, 'assistant', 'help'), localCard: true };
    const cost = { ...row(2, 'assistant', 'cost'), localCard: true };
    const isEphemeral = (message: Message) => message.localCard === true;
    const tail = vi.fn<(message: Message) => void>();
    const render = (liveMessages: Message[]) => renderHistoryView<Message, unknown>({
      view, snapshot: view.getSnapshot(), liveMessages, streaming: false,
      isLocalMessage: isEphemeral, onOrderedOverlayTail: tail,
      isLocalUser: message => message.content === 'local follow-up',
      build: (rows) => [...rows], structure: ungroupedStructure,
    });
    expect(render([source[0], help, cost, source[1], row(20, 'assistant', 'stale history')]))
      .toEqual([source[0], help, cost, source[1]]);
    source.splice(1, 0, help);
    await view.refresh();
    expect(render([source[0], { ...help, content: 'stale local copy' }, cost, source[2]]))
      .toEqual([source[0], help, cost, source[2]]);
    expect(render(source)).toEqual(source);
    expect(tail).not.toHaveBeenCalled();

    const pending = row(12, 'user', 'local follow-up');
    expect(render([source[0], pending, source[2], cost]).at(-1)).toBe(cost);
    expect(tail).not.toHaveBeenCalled();
    const raw = [source[0], cost, pending, help];
    expect(render([source[2], pending, cost]).at(-1)).toBe(cost);
    expect(tail).toHaveBeenCalledExactlyOnceWith(pending);
    expect(resolveHistoryReadingTail(undefined, raw, undefined, isEphemeral))
      .toMatchObject({ clientId: pending.clientId, precedingClientId: source[0].clientId });
    view.setActive(false);
  });

  it('places ephemeral work dividers before later folded work and preserves inline detail anchors', async () => {
    type Message = HistoryMessageSource & { localDivider?: boolean };
    const user = row(1, 'user', 'question');
    const preWork = row(2, 'thinking', 'before compact');
    const postWork = row(4, 'thinking', 'after compact');
    const answer = row(6, 'assistant', 'done');
    let source: Message[] = [user, preWork, postWork];
    let details: Message[] = [preWork, postWork];
    const view = new HistoryViewController<Message>({
      page: async () => ({ version: 1, items: projectHistoryView(source, true), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: details, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const render = (liveMessages: Message[]) => renderHistoryView<Message, string>({
      view, snapshot: view.getSnapshot(), liveMessages, streaming: true,
      isLocalMessage: (message) => message.localDivider === true,
      placeBeforeLaterWork: (message) => message.localDivider === true,
      preserveWorkDetailAnchor: (message) => message.localDivider === true,
      build: (rows) => rows.map((message) => message.clientId),
      structure: {
        placeholder: (summary) => ({
          id: summary.firstMessageId,
          clientId: summary.anchorClientId ?? summary.key,
          role: 'thinking',
          content: '',
          createdAt: new Date(summary.startedAtMs).toISOString(),
        }),
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    try {
      await view.refresh();
      const divider: Message = { ...row(3, 'assistant', ''), clientId: 'compact-1', localDivider: true };
      const skewedDivider: Message = { ...row(90, 'assistant', ''), clientId: 'compact-skewed', localDivider: true };
      expect(render([preWork, divider, postWork])).toEqual(['c1', 'compact-1', 'c2']);
      expect(render([preWork, skewedDivider, postWork])).toEqual(['c1', 'compact-skewed', 'c2']);

      const summary = historyWorkSummaries(view.getSnapshot().items)[0];
      view.setExpanded(summary.key, true);
      await view.loadDetails(summary);
      expect(render([preWork, divider, postWork])).toEqual(['c1', 'c2', 'compact-1', 'c4']);
      expect(render([preWork, divider])).toEqual(['c1', 'c2', 'compact-1', 'c4']);

      view.setExpanded(summary.key, false);
      expect(render([preWork, divider, postWork])).toEqual(['c1', 'c2', 'compact-1', 'c4']);

      source = [user, preWork, postWork, answer];
      details = [preWork, postWork];
      await view.refresh();
      const laggingPostAnswer: Message = { ...row(2, 'assistant', ''), clientId: 'compact-after-answer', localDivider: true };
      expect(render([user, answer, laggingPostAnswer])).toEqual(['c1', 'c2', 'c4', 'c6', 'compact-after-answer']);
    } finally {
      view.setActive(false);
    }
  });

  it('places a local card between folded work steps before the work summary even when a later reply is projected ahead in live overlay', async () => {
    type Message = HistoryMessageSource & { localCard?: 'team' | 'compact' };
    const user = row(1, 'user', 'question');
    const work1 = row(2, 'thinking', 'step one');
    const work2 = row(4, 'thinking', 'step two');
    const answer = row(6, 'assistant', 'done');
    const view = new HistoryViewController<Message>({
      page: async () => ({ version: 1, items: projectHistoryView([user, work1, work2, answer], true), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [work1, work2], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const render = (liveMessages: Message[]) => renderHistoryView<Message, string>({
      view, snapshot: view.getSnapshot(), liveMessages, streaming: false,
      isLocalMessage: (message) => message.localCard !== undefined,
      placeBeforeLaterWork: (message) => message.localCard !== undefined,
      preserveWorkDetailAnchor: (message) => message.localCard === 'compact',
      build: (rows) => rows.map((message) => message.clientId),
      structure: {
        placeholder: (summary) => ({
          id: summary.firstMessageId,
          clientId: summary.anchorClientId ?? summary.key,
          role: 'thinking',
          content: '',
          createdAt: new Date(summary.startedAtMs).toISOString(),
        }),
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    try {
      await view.refresh();
      const team: Message = { ...row(3, 'assistant', ''), clientId: 'team-card', localCard: 'team' };
      const compact: Message = { ...row(3, 'assistant', ''), clientId: 'compact-card', localCard: 'compact' };
      const skewedCompact: Message = { ...row(90, 'assistant', ''), clientId: 'compact-skewed', localCard: 'compact' };
      expect(render([user, answer, work1, team, work2])).toEqual(['c1', 'team-card', 'c2', 'c6']);
      expect(render([user, answer, work1, compact, work2])).toEqual(['c1', 'compact-card', 'c2', 'c6']);
      expect(render([user, answer, work1, skewedCompact, work2])).toEqual(['c1', 'compact-skewed', 'c2', 'c6']);
    } finally {
      view.setActive(false);
    }
  });

  it('keeps preceding cached work details before a compaction divider while refreshed details are pending or failed', async () => {
    type Message = HistoryMessageSource & { localDivider?: boolean };
    const user = row(1, 'user', 'question');
    const preWork = row(2, 'thinking', 'before compact');
    const postWork = row(4, 'thinking', 'after compact');
    const answer = row(6, 'assistant', 'done');
    let source: Message[] = [user, preWork];
    let resolveNextDetails: ((messages: Message[]) => void) | undefined;
    let rejectNextDetails: ((error: Error) => void) | undefined;
    let detailReadCount = 0;
    const view = new HistoryViewController<Message>({
      page: async () => ({ version: 1, items: projectHistoryView(source, true), hasMore: false, nextCursor: null }),
      details: async () => {
        detailReadCount++;
        if (detailReadCount === 1) {
          return { version: 1, messages: [preWork], hasMore: false, nextCursor: null };
        }
        return new Promise((resolve, reject) => {
          resolveNextDetails = (messages) => resolve({ version: 1, messages, hasMore: false, nextCursor: null });
          rejectNextDetails = reject;
        });
      },
      expanded: async () => undefined,
    });
    const render = (liveMessages: Message[]) => renderHistoryView<Message, string>({
      view, snapshot: view.getSnapshot(), liveMessages, streaming: true,
      isLocalMessage: (message) => message.localDivider === true,
      placeBeforeLaterWork: (message) => message.localDivider === true,
      preserveWorkDetailAnchor: (message) => message.localDivider === true,
      build: (rows) => rows.map((message) => message.clientId),
      structure: {
        placeholder: (summary) => ({
          id: summary.firstMessageId,
          clientId: summary.anchorClientId ?? summary.key,
          role: 'thinking',
          content: '',
          createdAt: new Date(summary.startedAtMs).toISOString(),
        }),
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    try {
      await view.refresh();
      const preSummary = historyWorkSummaries(view.getSnapshot().items)[0]!;
      view.setExpanded(preSummary.key, true);
      await view.loadDetails(preSummary);

      const divider: Message = { ...row(3, 'assistant', ''), clientId: 'compact-1', localDivider: true };
      source = [user, preWork, postWork];
      await view.refresh();
      expect(render([preWork, divider, postWork])).toEqual(['c1', 'c2', 'compact-1']);
      expect(render([preWork, divider])).toEqual(['c1', 'c2', 'compact-1']);

      rejectNextDetails?.(new Error('network timeout'));
      await new Promise((done) => setTimeout(done, 0));
      expect(render([preWork, divider, postWork])).toEqual(['c1', 'c2', 'compact-1']);

      source = [user, preWork, postWork, answer];
      await view.refresh();
      expect(render([user, answer, preWork, divider, postWork])).toEqual(['c1', 'c2', 'compact-1', 'c6']);

      resolveNextDetails?.([preWork, postWork]);
      await new Promise((done) => setTimeout(done, 0));
      expect(render([user, answer, preWork, divider, postWork])).toEqual(['c1', 'c2', 'compact-1', 'c4', 'c6']);
    } finally {
      view.setActive(false);
    }
  });

  it('stops the later-work fallback at an optimistic user message after an interrupted turn', async () => {
    type Message = HistoryMessageSource & { localDivider?: boolean; isPendingPersist?: boolean };
    const user1 = row(1, 'user', 'interrupted question');
    const oldWork = row(2, 'thinking', 'previous turn work');
    const view = new HistoryViewController<Message>({
      page: async () => ({ version: 1, items: projectHistoryView([user1, oldWork], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [oldWork], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const render = (liveMessages: Message[]) => renderHistoryView<Message, string>({
      view, snapshot: view.getSnapshot(), liveMessages, streaming: true,
      isLocalUser: (message) => message.isPendingPersist === true,
      isLocalMessage: (message) => message.localDivider === true,
      placeBeforeLaterWork: (message) => message.localDivider === true,
      preserveWorkDetailAnchor: (message) => message.localDivider === true,
      build: (rows) => rows.map((message) => message.clientId),
      structure: {
        placeholder: (summary) => ({
          id: summary.firstMessageId,
          clientId: summary.anchorClientId ?? summary.key,
          role: 'thinking',
          content: '',
          createdAt: new Date(summary.startedAtMs).toISOString(),
        }),
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    try {
      await view.refresh();
      const user2: Message = { ...row(10, 'user', 'next question'), clientId: 'user-2', isPendingPersist: true };
      const divider: Message = { ...row(11, 'assistant', ''), clientId: 'compact-next-turn', localDivider: true };
      const trailingThinking: Message = { ...row(12, 'thinking', 'unpersisted thinking'), clientId: 'think-next-turn' };
      expect(render([user1, oldWork, user2, divider, trailingThinking])).toEqual([
        'c1',
        'c2',
        'user-2',
        'compact-next-turn',
      ]);
      const skewedDivider: Message = { ...row(1, 'assistant', ''), clientId: 'compact-skewed-next', localDivider: true };
      expect(render([user1, oldWork, user2, skewedDivider, trailingThinking])).toEqual([
        'c1',
        'c2',
        'user-2',
        'compact-skewed-next',
      ]);
      const priorTurnDivider: Message = { ...row(3, 'assistant', ''), clientId: 'compact-prior-turn', localDivider: true };
      expect(render([user1, oldWork, priorTurnDivider, user2, trailingThinking])).toEqual([
        'c1',
        'c2',
        'compact-prior-turn',
        'user-2',
      ]);
    } finally {
      view.setActive(false);
    }
  });

  it('preserves preceding local command cards when relocating a compaction divider across folded and expanded work', async () => {
    type Message = HistoryMessageSource & { localCard?: 'context' | 'help' | 'compact' };
    const user = row(1, 'user', 'question');
    const work1 = row(2, 'thinking', 'step 1');
    const work2 = row(6, 'thinking', 'step 2');
    const view = new HistoryViewController<Message>({
      page: async () => ({ version: 1, items: projectHistoryView([user, work1, work2], true), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [work1, work2], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const render = (liveMessages: Message[]) => renderHistoryView<Message, string>({
      view, snapshot: view.getSnapshot(), liveMessages, streaming: true,
      isLocalMessage: (message) => message.localCard !== undefined,
      placeBeforeLaterWork: (message) => message.localCard === 'compact',
      preserveWorkDetailAnchor: (message) => message.localCard === 'compact',
      build: (rows) => rows.map((message) => message.clientId),
      structure: {
        placeholder: (summary) => ({
          id: summary.firstMessageId,
          clientId: summary.anchorClientId ?? summary.key,
          role: 'thinking',
          content: '',
          createdAt: new Date(summary.startedAtMs).toISOString(),
        }),
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    });
    try {
      await view.refresh();
      const helpCard: Message = { ...row(3, 'assistant', ''), clientId: 'help-1', localCard: 'help' };
      const contextCard: Message = { ...row(4, 'assistant', ''), clientId: 'context-1', localCard: 'context' };
      const divider: Message = { ...row(5, 'assistant', ''), clientId: 'compact-1', localCard: 'compact' };

      expect(render([user, work1, contextCard, divider, work2])).toEqual([
        'c1',
        'context-1',
        'compact-1',
        'c2',
      ]);
      expect(render([user, work1, helpCard, contextCard, divider, work2])).toEqual([
        'c1',
        'help-1',
        'context-1',
        'compact-1',
        'c2',
      ]);
      expect(render([user, work1, contextCard, divider])).toEqual([
        'c1',
        'context-1',
        'compact-1',
        'c2',
      ]);

      const summary = historyWorkSummaries(view.getSnapshot().items)[0]!;
      view.setExpanded(summary.key, true);
      await view.loadDetails(summary);
      expect(render([user, work1, contextCard, divider])).toEqual([
        'c1',
        'c2',
        'context-1',
        'compact-1',
        'c6',
      ]);

      const skewedDivider: Message = { ...row(1, 'assistant', ''), clientId: 'compact-skewed', localCard: 'compact' };
      expect(render([user, work1, skewedDivider, contextCard, work2])).toEqual([
        'c1',
        'c2',
        'compact-skewed',
        'context-1',
        'c6',
      ]);
    } finally {
      view.setActive(false);
    }
  });

  it('preserves current local user bubbles, source authority and store order despite clock skew', async () => {
    type Message = HistoryMessageSource & { isPendingPersist?: boolean; blockedByGhost?: boolean };
    const source = [row(1, 'user', 'kept'), row(10, 'assistant', 'answer'), row(11, 'user', 'persisted rewrite')];
    const view = new HistoryViewController<Message>({
      page: async () => ({ version: 1, items: projectHistoryView(source, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const blocked = { ...row(2, 'user', 'blocked'), blockedByGhost: true };
    const pending = { ...row(3, 'user', 'pending'), isPendingPersist: true };
    const render = (liveMessages: Message[]) => renderHistoryView<Message, unknown>({
      view, snapshot: view.getSnapshot(), liveMessages, streaming: false,
      isLive: () => false,
      isLocalUser: (message) => message.isPendingPersist === true || !!message.blockedByGhost,
      build: (rows) => rows.map((message) => message.content), structure: ungroupedStructure,
    });
    expect(render([source[0], blocked, source[1],
      { ...source[2], content: 'stale optimistic body', isPendingPersist: true }, pending,
      row(12, 'user', 'rewound durable user'), row(13, 'assistant', 'rewound answer')]))
      .toEqual(['kept', 'blocked', 'answer', 'persisted rewrite', 'pending']);
    expect(render(source)).toEqual(['kept', 'answer', 'persisted rewrite']);
  });

  it.each([false, true])('uses refreshed work details after collapse despite stale streaming rows (active=%s)', async (active) => {
    let thinking = { ...row(1, 'thinking', 'partial'), isStreaming: true };
    const prose = row(2, 'assistant', 'answer');
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView([thinking, prose], active), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [thinking], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const key = view.getSnapshot().items[0].key;
    view.setExpanded(key, true);
    await new Promise((done) => setTimeout(done, 0));
    const stale = thinking;
    view.setExpanded(key, false);
    thinking = { ...thinking, content: 'complete thinking', isStreaming: false };
    await view.refresh();
    view.setExpanded(key, true);
    await new Promise((done) => setTimeout(done, 0));
    const rendered = renderHistoryView({ view, snapshot: view.getSnapshot(),
      liveMessages: [stale, { ...prose, content: 'latest answer' }], streaming: active,
      isLive: () => true, build: (rows) => rows.map((item) => item.content), structure: ungroupedStructure });
    expect(rendered).toEqual(['complete thinking', 'latest answer']);
  });

  it('loads a collapsed work range for recovery without changing expansion state', async () => {
    const target = row(1, 'thinking', 'authoritative terminal');
    const details = vi.fn(async () => ({ version: 1 as const, messages: [target], hasMore: false, nextCursor: null }));
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView([target], false), hasMore: false, nextCursor: null }),
      details,
      expanded: async () => undefined,
    });
    await view.refresh();
    const group = view.getSnapshot().items[0];
    if (group.type !== 'work') throw new Error('Expected a work group');

    await view.loadDetails(group.summary, { allowCollapsed: true });

    expect(details).toHaveBeenCalledOnce();
    expect(view.getSnapshot().expanded).toEqual(new Set());
    expect(view.getSnapshot().details.get(group.key)).toMatchObject({
      complete: true,
      messages: [target],
    });
  });
});


describe('locating folded history preserves display expansion', () => {
  it.each(['mounted', 'older-page', 'inactive', 'changed'])('reads only the target range without opening groups: %s', async (mode) => {
    const target = row(1, 'thinking', 'target');
    const items = projectHistoryView([target], false);
    let pages = 0;
    let finish!: (page: import('../historyView.js').HistoryDetailPage<HistoryMessageSource>) => void;
    const expanded = vi.fn(async (_summaries: readonly unknown[]) => undefined);
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: mode === 'older-page' && pages++ === 0 ? [] : items,
        hasMore: mode === 'older-page' && pages === 1, nextCursor: 'older' }),
      details: () => new Promise(resolve => { finish = resolve; }), expanded,
    });
    await view.refresh();
    const pending = view.locate(target.clientId, target.createdAt);
    await new Promise(done => setTimeout(done, 0));
    view.setExpanded(items[0].key, false);
    if (mode === 'inactive') view.setActive(false);
    if (mode === 'changed' && items[0].type === 'work') items[0].summary = { ...items[0].summary, revision: 'changed' };
    finish({ version: 1, messages: [target], hasMore: false, nextCursor: null });
    expect(await pending).toEqual(mode === 'inactive' || mode === 'changed' ? null : target);
    expect(view.getSnapshot().expanded.size).toBe(0);
    expect(expanded.mock.calls.every(([summaries]) => !summaries?.length)).toBe(true);
    if (mode === 'inactive' || mode === 'changed') expect(view.getSnapshot().details.size).toBe(0);
    else expect(view.getSnapshot().details.get(items[0].key)?.complete).toBe(true);
    view.setActive(false);
  });
  it('keeps a located full range visible to the builder while a running preview is subscribed', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => row(i + 1, 'thinking', `detail-${i}`));
    const items = projectHistoryView(rows, true);
    if (items[0].type !== 'work') throw new Error('missing work');
    const summary = items[0].summary;
    summary.preview = { ...summary, key: 'preview', firstMessageId: rows[3].id };
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async (ref) => ({ version: 1, messages: ref.key === 'preview' ? rows.slice(3) : rows, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    view.setExpanded('preview', true);
    await new Promise(done => setTimeout(done, 0));
    expect(await view.locate(rows[0].clientId, rows[0].createdAt)).toEqual(rows[0]);
    const rendered = renderHistoryView({ view, snapshot: view.getSnapshot(), liveMessages: [], streaming: true,
      build: messages => messages.map(message => message.clientId), structure: ungroupedStructure });
    expect(rendered).toContain(rows[0].clientId);
    expect([...view.getSnapshot().expanded]).toEqual(['preview']);
    view.setActive(false);
  });

  it.each([false, true])('reads a running tail from the Host range until every split group releases it (Host lines=%s)', async (lines) => {
    const rows = Array.from({ length: 4 }, (_, i) => row(i + 1, 'thinking', `detail-${i}`));
    const items = projectHistoryView(rows, true);
    if (items[0].type !== 'work') throw new Error('missing work');
    const summary = items[0].summary;
    summary.preview = { ...summary, key: 'preview' };
    if (lines) summary.lines = [{ kind: 'thinking', key: 'c4', text: 'detail-3' }];
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: rows, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    type Item = { ids: string[]; children?: Item[]; deferred?: DeferredHistoryWork };
    const [first, second] = renderHistoryView<HistoryMessageSource, Item>({
      view, snapshot: view.getSnapshot(), liveMessages: [], streaming: true,
      build: (messages) => [0, 1].map(() =>
        ({ ids: [], children: messages.map((message) => ({ ids: [message.clientId] })) })),
      structure: { ...ungroupedStructure,
        children: (item) => item.children, sourceIds: (item) => item.ids,
        rebuild: (item, children, deferred) => ({ ...item, children, deferred }) },
    }).map((item) => item.deferred);
    const releaseFirst = first?.setVisible?.(false, true);
    const releaseSecond = second?.setVisible?.(false, true);
    expect([...view.getSnapshot().expanded]).toEqual(lines ? [] : ['preview']);
    releaseFirst?.();
    expect([...view.getSnapshot().expanded]).toEqual(lines ? [] : ['preview']);
    releaseSecond?.();
    expect(view.getSnapshot().expanded.size).toBe(0);
    view.setActive(false);
  });

  it('stops a surface that unmounts whenever its own range is retained', async () => {
    let messages = [row(1, 'thinking', 'first'), row(2, 'tool_use', { toolName: 'Bash', toolUseId: 'a', input: {} })];
    const loops: unknown[] = [];
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView(messages, true), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
      expansionLoop: (event) => loops.push(event),
    });
    try {
      await view.refresh();
      const key = historyWorkSummaries(view.getSnapshot().items)[0]?.preview?.key;
      if (!key) throw new Error('Expected a running preview');
      let release: (() => void) | null = null;
      let dirty = false;
      view.subscribe(() => { dirty = true; });
      const commit = () => {
        const mounted = !view.getSnapshot().expanded.has(key);
        if (!mounted && release) { const unmount = release; release = null; unmount(); }
        if (mounted && !release) release = view.retainExpanded([key]);
      };
      let commits = 0;
      do {
        dirty = false;
        commit();
        if (++commits > 50) throw new Error('Maximum update depth exceeded');
      } while (dirty);

      expect(commits).toBeLessThan(10);
      expect(view.getSnapshot().expanded.has(key)).toBe(true);
      expect(loops).toEqual([expect.objectContaining({
        key, retainedWith: [key], range: expect.objectContaining({ preview: true, isStreaming: true }),
      })]);

      messages = [...messages, row(3, 'assistant', 'done')];
      await view.refresh();
      expect(view.getSnapshot().expanded.has(key)).toBe(false);
    } finally {
      view.setActive(false);
    }
  });

  it('keeps a completed running preview after release until its revision changes', async () => {
    let messages = [row(1, 'thinking', 'first activity')];
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView(messages, true), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const render = () => renderHistoryView({
      view, snapshot: view.getSnapshot(), liveMessages: [], streaming: true,
      build: rows => rows.map(message => message.content),
      structure: ungroupedStructure,
    });
    try {
      await view.refresh();
      const preview = historyWorkSummaries(view.getSnapshot().items)[0]?.preview;
      if (!preview) throw new Error('Expected a running preview');
      const release = view.retainExpanded([preview.key]);
      await view.loadDetails(preview);
      release();
      expect(view.getSnapshot().expanded.size).toBe(0);
      expect(render()).toEqual(['first activity']);

      messages = [...messages, row(2, 'thinking', 'second activity')];
      await view.refresh();
      expect(render()).not.toContain('first activity');
      const next = historyWorkSummaries(view.getSnapshot().items)[0]?.preview;
      if (!next) throw new Error('Expected a revised running preview');
      const releaseNext = view.retainExpanded([next.key]);
      await view.loadDetails(next);
      releaseNext();
      expect(render()).toEqual(['first activity', 'second activity']);
    } finally {
      view.setActive(false);
    }
  });

  it('keeps the previous running preview window while its advanced tail is still loading', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => row(i + 1, 'thinking', `detail-${i}`));
    const items = projectHistoryView(rows, true);
    if (items[0].type !== 'work') throw new Error('missing work');
    const summary = items[0].summary;
    summary.preview = { ...summary, key: 'preview', firstMessageId: rows[3].id, lastMessageId: rows[7].id };
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: () => new Promise(() => {}),
      expanded: async () => undefined,
    });
    await view.refresh();
    view.setExpanded('preview', true);
    const snapshot = view.getSnapshot();
    const details = new Map(snapshot.details);
    details.set('preview', { messages: rows.slice(0, 5), revision: 'previous', lastMessageId: rows[4].id,
      loading: true, complete: false, error: null });
    const rendered = renderHistoryView({ view, snapshot: { ...snapshot, details }, liveMessages: [], streaming: true,
      build: messages => messages.map(message => message.clientId), structure: ungroupedStructure });
    expect(rendered).toEqual(rows.slice(0, 5).map(message => message.clientId));
    view.setActive(false);
  });

  it('keeps the previous window until a paginated reread lands the slid tail', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => row(i + 1, 'thinking', `detail-${i}`));
    const items = projectHistoryView(rows, true);
    if (items[0].type !== 'work') throw new Error('missing work');
    const summary = items[0].summary;
    summary.preview = { ...summary, key: 'preview', revision: 'r1', firstMessageId: rows[0].id, lastMessageId: rows[4].id };
    const reads: Array<(page: import('../historyView.js').HistoryDetailPage<HistoryMessageSource>) => void> = [];
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: () => new Promise(resolve => { reads.push(resolve); }),
      expanded: async () => undefined,
    });
    await view.refresh();
    view.setExpanded('preview', true);
    reads[0]({ version: 1, messages: rows.slice(0, 5), hasMore: false, nextCursor: null });
    await new Promise(done => setTimeout(done, 0));
    const structure = { ...ungroupedStructure,
      placeholder: (ref: import('../historyView.js').HistoryWorkSummary) => ({ ...row(0, 'thinking', ''), clientId: `placeholder:${ref.key}` }) };
    const render = () => renderHistoryView({ view, snapshot: view.getSnapshot(), liveMessages: [], streaming: true,
      build: messages => messages.map(message => message.clientId), structure });
    const placeholderId = `placeholder:${summary.key}`;
    const previousWindow = rows.slice(0, 5).map(message => message.clientId);
    expect(render()).toEqual([placeholderId, ...previousWindow]);

    summary.preview = { ...summary, key: 'preview', revision: 'r2', firstMessageId: rows[3].id, lastMessageId: rows[7].id };
    void view.refresh();
    await new Promise(done => setTimeout(done, 0));
    expect(reads).toHaveLength(2);
    reads[1]({ version: 1, messages: [rows[3]], hasMore: true, nextCursor: rows[3].id });
    await new Promise(done => setTimeout(done, 0));
    expect(view.getSnapshot().details.get('preview')?.messages.map(message => message.clientId)).toEqual(previousWindow);
    expect(render()).toEqual([placeholderId, ...previousWindow]);
    reads[2]({ version: 1, messages: rows.slice(4), hasMore: false, nextCursor: null });
    await new Promise(done => setTimeout(done, 0));
    const slidWindow = rows.slice(3, 8).map(message => message.clientId);
    expect(view.getSnapshot().details.get('preview')?.messages.map(message => message.clientId)).toEqual(slidWindow);
    expect(render()).toEqual([placeholderId, ...slidWindow]);
    view.setActive(false);
  });

  it('does not replace a located complete range with an in-flight partial expansion', async () => {
    const rows = [row(1, 'thinking', 'one'), row(2, 'thinking', 'two')];
    const items = projectHistoryView(rows, false);
    let read = 0;
    let finish!: (page: import('../historyView.js').HistoryDetailPage<HistoryMessageSource>) => void;
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: () => ++read === 1 ? new Promise(resolve => { finish = resolve; })
        : Promise.resolve({ version: 1, messages: rows, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    view.setExpanded(items[0].key, true);
    expect(await view.locate(rows[1].clientId, rows[1].createdAt)).toEqual(rows[1]);
    const observed: number[] = [];
    const stop = view.subscribe(() => observed.push(view.getSnapshot().details.get(items[0].key)?.messages.length ?? 0));
    finish({ version: 1, messages: [rows[0]], hasMore: true, nextCursor: rows[0].id });
    await new Promise(done => setTimeout(done, 0));
    expect(observed.every(count => count === 2)).toBe(true);
    stop(); view.setActive(false);
  });

  it.each([false, true])('only propagates errors from a current locate request (inactive=%s)', async (inactive) => {
    const target = row(1, 'thinking', 'target');
    let fail!: (error: Error) => void;
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projectHistoryView([target], false), hasMore: false, nextCursor: null }),
      details: () => new Promise((_, reject) => { fail = reject; }), expanded: async () => undefined,
    });
    await view.refresh();
    const request = view.locate(target.clientId, target.createdAt);
    if (inactive) view.setActive(false);
    fail(new Error('read failed'));
    if (inactive) expect(await request).toBeNull();
    else await expect(request).rejects.toThrow('read failed');
    view.setActive(false);
  });

});

it.each(['initial', 'older', 'refresh'])('uses existing raw fallback after a budget failure on %s', async (stage) => {
  let fail = stage === 'initial';
  const page = vi.fn(async () => {
    if (fail) throw new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
    return { version: 1 as const, items: projectHistoryView([row(1, 'user', 'hello')], false), hasMore: true, nextCursor: '1' };
  });
  const view = new HistoryViewController<HistoryMessageSource>({ page,
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
  await view.refresh();
  if (!fail) { fail = true; await view.refresh(stage === 'older'); }
  expect(view.getSnapshot().ready).toBe(false);
  expect(isHistoryViewUnavailable(view.getSnapshot().error)).toBe(true);
  expect(view.getSnapshot().items).toEqual([]);
  const calls = page.mock.calls.length;
  fail = false;
  await view.refresh();
  view.setActive(false); view.setActive(true);
  await view.refresh(true);
  expect(page).toHaveBeenCalledTimes(calls);
  view.reset(); await view.refresh();
  expect(view.getSnapshot().ready).toBe(true);
  view.setActive(false);
});

describe('loading older history on request', () => {
  const page = (id: number, hasMore = true) => ({ version: 1 as const, items: projectHistoryView([row(id, 'user', `m${id}`)], false),
    hasMore, nextCursor: hasMore ? String(id) : null });
  const open = async (diagnostic = vi.fn()) => {
    const read = vi.fn(async (before?: string) => before ? page(1, false) : page(2));
    const view = new HistoryViewController<HistoryMessageSource>({ page: read, diagnostic,
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    await view.refresh();
    return { view, read, diagnostic, loaded: view.getSnapshot() };
  };

  it.each([
    ['[UNSUPPORTED_CAPABILITY] History page would split tool context', { code: 'UNSUPPORTED_CAPABILITY', reason: 'split-context' }],
    ['[UNSUPPORTED_CAPABILITY] History view scan budget exceeded', { code: 'UNSUPPORTED_CAPABILITY', reason: 'scan-budget' }],
    ['[CHANNEL_NOT_ALLOWED] History view is unavailable', { code: 'CHANNEL_NOT_ALLOWED' }],
    ['[INVOKE_TIMEOUT] No answer', { code: 'INVOKE_TIMEOUT' }],
  ])('keeps what is loaded and reads the same page again after %s', async (message, failure) => {
    const { view, read, diagnostic, loaded } = await open();
    const error = new Error(message);
    read.mockRejectedValueOnce(error);
    expect(await view.loadOlder()).toBe(error);
    expect(view.getSnapshot()).toMatchObject({ ready: true, loading: false, hasMore: true, nextCursor: '2' });
    expect(view.getSnapshot().items).toBe(loaded.items);
    expect(isHistoryViewUnavailable(view.getSnapshot().error)).toBe(false);
    expect(diagnostic.mock.lastCall?.[0]).toMatchObject({ source: 'failed', itemCount: 1 });
    expect(diagnostic.mock.lastCall?.[0].failure).toEqual({ read: 'older', ...failure });
    expect(await view.loadOlder()).toBeNull();
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual([...page(1).items, ...page(2).items].map((item) => item.key));
    expect(view.getSnapshot()).toMatchObject({ hasMore: false, error: null });
    expect(read.mock.calls).toEqual([[undefined], ['2'], ['2']]);
    view.setActive(false);
  });

  it('reports the latest read that made the view unavailable while older history was waiting', async () => {
    const { view, read, diagnostic } = await open();
    const error = new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable');
    read.mockRejectedValueOnce(error);
    const latest = view.refresh();
    expect(await view.loadOlder()).toBe(error);
    await latest;
    expect(view.getSnapshot()).toMatchObject({ ready: false, items: [], error });
    expect(diagnostic.mock.lastCall?.[0]).toMatchObject({ source: 'fallback', previousItemCount: 1, itemCount: 0 });
    expect(diagnostic.mock.lastCall?.[0].failure).toEqual({ read: 'latest', code: 'CHANNEL_NOT_ALLOWED' });
    view.setActive(false);
  });

  it('still falls back for a jump that shared the failed read', async () => {
    const { view, read } = await open();
    const error = new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
    read.mockRejectedValue(error);
    const older = view.loadOlder();
    const jump = view.locate('missing', new Date(0).toISOString());
    await expect(jump).rejects.toBe(error);
    expect(await older).toBe(error);
    expect(view.getSnapshot()).toMatchObject({ ready: false, items: [], error });
    view.setActive(false);
  });
});

it('updates a detached controller in place on prefetch while preserving unchanged item references and active/fallback guards', async () => {
  const first = row(1, 'user', 'first');
  const second = row(2, 'assistant', 'second');
  const view = new HistoryViewController<HistoryMessageSource>({
    page: async () => ({ version: 1, items: projectHistoryView([first], false), hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
  await view.refresh();
  const initialFirstItem = view.getSnapshot().items[0];
  const prefetched: HistoryViewSnapshot<HistoryMessageSource> = {
    items: projectHistoryView([first, second], false),
    details: new Map(),
    expanded: new Set(),
    hasMore: false,
    nextCursor: null,
    ready: true,
    loading: false,
    error: null,
  };
  view.applyPrefetchedSnapshot(prefetched);
  expect(view.getSnapshot().items).toHaveLength(1);
  view.setActive(false);
  view.applyPrefetchedSnapshot(prefetched);
  expect(view.getSnapshot()).toMatchObject({ ready: true, stale: true, loading: false, error: null });
  expect(view.getSnapshot().items).toHaveLength(2);
  expect(view.getSnapshot().items[0]).toBe(initialFirstItem);
});

describe('history projection properties from fix history', () => {
  const pad = 'p'.repeat(120);
  const bodies = [
    JSON.stringify({ xdt_card_id: 'card', pad }),
    JSON.stringify({ xdt_card_ix: 'card', pad }),
    JSON.stringify({ ok: true, target_session_id: 's', wake_kind: 'w', pad }),
    JSON.stringify({ ok: true, target_session_iX: 's', wake_kind: 'w', pad }),
    'cindy-media://blobs/image.png',
    'cindy-media://blobs/image.txt',
    '<tool_use_error>',
    'ready',
  ];
  const tools = [
    { toolName: 'Bash', input: { command: 'ls' } },
    { toolName: 'mcp__cindy__ghost_call', input: {} },
    { toolName: 'Read', input: { file_path: '/tmp/a.txt' } },
  ];
  type Spec = { tool: number; body: number };
  const structure = (items: ReturnType<typeof projectHistoryView>, rename: (id: string) => string) =>
    historyViewLeaves(items).map((item) => item.type === 'messages'
      ? { messages: item.messages.map((message) => rename(message.id)),
        deferred: item.deferred ? [rename(item.deferred.firstMessageId), rename(item.deferred.lastMessageId), item.deferred.messageCount] : null }
      : { work: [rename(item.summary.firstMessageId), rename(item.summary.lastMessageId), item.summary.messageCount] });
  let generation = 0;

  it('a cached projection after any same-stamp rewrite equals a cold projection of the same rows', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ tool: fc.nat({ max: tools.length - 1 }), body: fc.nat({ max: bodies.length - 1 }) }), { minLength: 1, maxLength: 4 }),
      fc.array(fc.array(fc.nat({ max: bodies.length - 1 }), { minLength: 4, maxLength: 4 }), { minLength: 1, maxLength: 3 }),
      fc.boolean(), fc.boolean(),
      (specs: Spec[], rewrites, streaming, lazy) => {
        const run = ++generation;
        const build = (bodyOf: (index: number) => string, idPrefix: string): HistoryMessageSource[] => [
          { ...row(0, 'user', 'Work'), id: `${idPrefix}u` },
          ...specs.flatMap((spec, index) => {
            const toolUseId = `t${index}`;
            const call = { ...row(index * 2 + 1, 'tool_use', { ...tools[spec.tool], toolUseId }),
              id: `${idPrefix}call${index}`, historyContentStamp: `stamp-call-${index}` };
            const result = { ...row(index * 2 + 2, 'tool_result', bodyOf(index)), id: `${idPrefix}res${index}`,
              toolUseId, historyContentStamp: `stamp-res-${index}` };
            return [call, result];
          }),
          { ...row(specs.length * 2 + 1, 'assistant', 'Done'), id: `${idPrefix}a` },
        ];
        const cachedPrefix = `g${run}-`;
        const versions = [specs.map((spec) => spec.body), ...rewrites.map((rewrite) => specs.map((_, index) => rewrite[index]))];
        for (const [step, version] of versions.entries()) {
          const cached = projectHistoryView(build((index) => bodies[version[index]], cachedPrefix), streaming, lazy);
          const coldPrefix = `g${run}-cold${step}-`;
          const cold = projectHistoryView(build((index) => bodies[version[index]], coldPrefix), streaming, lazy);
          expect(structure(cached, (id) => id.slice(cachedPrefix.length)))
            .toEqual(structure(cold, (id) => id.slice(coldPrefix.length)));
        }
      },
    ), { seed: 0x6a02, numRuns: 250 });
  });

  it('only a newer same-run receipt, or a current-run push over a restored page, supersedes a read', () => {
    const current = nextHistoryCacheReceipt().run;
    const receiptArb = fc.oneof(
      fc.record({ run: fc.constantFrom(current, 'old-run-a', 'old-run-b'), order: fc.integer({ min: 1, max: 6 }) }),
      fc.constantFrom(null, undefined, { run: current, order: 0 }, { run: 7, order: 1 }, { run: current, order: 1.5 }),
    );
    fc.assert(fc.property(receiptArb, receiptArb, fc.boolean(), (receipt, read, restored) => {
      const follows = historyCacheReceiptFollows(receipt, read, restored);
      const valid = (value: unknown): value is { run: string; order: number } => !!value
        && typeof (value as { run: unknown }).run === 'string' && Number.isSafeInteger((value as { order: unknown }).order)
        && (value as { order: number }).order > 0;
      let expected: boolean;
      if (!valid(receipt)) expected = false;
      else if (!valid(read)) expected = true;
      else if (receipt.run === read.run) expected = receipt.order > read.order;
      else expected = restored && receipt.run === current;
      expect(follows).toBe(expected);
    }), { seed: 0x6a03, numRuns: 400 });
  });

  it('surfaces unsettled background tools on reopened active history views before details load and clears once settled', async () => {
    const doneCall = { ...row(1, 'tool_use', { toolUseId: 't-done', toolName: 'Read', input: { file_path: 'a.ts' } }), toolUseId: 't-done' };
    const doneRes = { ...row(2, 'tool_result', 'ok'), toolUseId: 't-done' };
    const bgCall = { ...row(3, 'tool_use', { toolUseId: 't-bg', toolName: 'Bash', input: { command: 'grep -rn foo .' } }), toolUseId: 't-bg' };
    const answer = row(4, 'assistant', '我已经先给出结论。');
    const source = [row(0, 'user', 'check'), doneCall, doneRes, bgCall, answer];

    const projected = projectHistoryView(source, true);
    const work = projected[1];
    expect(work?.type).toBe('work');
    if (work?.type !== 'work') throw new Error('Expected work item');
    expect(work.summary.isStreaming).toBe(false);
    expect(work.summary.hasRunningTools).toBe(true);
    expect(work.summary.preview).toMatchObject({
      key: `running-preview-${work.summary.key}`,
      firstMessageId: '3',
      lastMessageId: '3',
      isStreaming: false,
      hasRunningTools: true,
    });

    const details = vi.fn(async (ref: { firstMessageId: string; lastMessageId: string }) => {
      const start = source.findIndex((item) => item.id === ref.firstMessageId);
      const end = source.findIndex((item) => item.id === ref.lastMessageId);
      return { version: 1 as const, messages: source.slice(start, end + 1), nextCursor: null, hasMore: false };
    });
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ version: 1, items: projected, nextCursor: null, hasMore: false }),
      details,
      expanded: async () => {},
    });
    view.setActive(true);
    await view.refresh();

    type TestItem =
      | { kind: 'row'; row: HistoryMessageSource }
      | { kind: 'group'; rows: HistoryMessageSource[]; deferred?: DeferredHistoryWork };
    const renderUnloaded = () => renderHistoryView<HistoryMessageSource, TestItem>({
      view,
      snapshot: view.getSnapshot(),
      liveMessages: [],
      streaming: true,
      build: (rows) => {
        const idx = rows.findIndex((item) => item.id === answer.id);
        return [
          { kind: 'row', row: rows[0]! },
          { kind: 'group', rows: rows.slice(1, idx) },
          { kind: 'row', row: rows[idx]! },
        ];
      },
      structure: {
        placeholder: (summary) => ({
          id: summary.firstMessageId,
          clientId: summary.anchorClientId ?? summary.key,
          role: 'thinking',
          content: { text: '', isRedacted: true },
          createdAt: new Date(summary.startedAtMs).toISOString(),
        }),
        children: (item) => (item.kind === 'group' ? item.rows.map((r) => ({ kind: 'row' as const, row: r })) : undefined),
        sourceIds: (item) => (item.kind === 'row' ? [item.row.clientId] : item.rows.map((r) => r.clientId)),
        rebuild: (item, children, deferred) => item.kind === 'group'
          ? { kind: 'group', rows: children.map((c) => (c as { kind: 'row'; row: HistoryMessageSource }).row), deferred }
          : item,
      },
    });

    const beforePreview = renderUnloaded();
    const groupBefore = beforePreview[1];
    expect(groupBefore?.kind).toBe('group');
    if (groupBefore?.kind !== 'group') throw new Error('Expected group');
    expect(groupBefore.rows).toEqual([]);
    expect(groupBefore.deferred?.hasRunningTools).toBe(true);
    expect(groupBefore.deferred?.livePreview).toBe(true);

    work.summary.lines = [];
    const withEmptyLines = renderUnloaded()[1];
    expect(withEmptyLines?.kind).toBe('group');
    if (withEmptyLines?.kind === 'group') {
      expect(withEmptyLines.deferred?.lines).toBeUndefined();
      expect(withEmptyLines.deferred?.livePreview).toBe(true);
    }
    delete work.summary.lines;

    const release = groupBefore.deferred?.setVisible?.(false, true);
    await vi.waitFor(() => expect(view.getSnapshot().details.get(work.summary.preview!.key)?.complete).toBe(true));
    expect(details).toHaveBeenCalledWith(expect.objectContaining({ firstMessageId: '3', lastMessageId: '3' }), undefined);

    const afterPreview = renderUnloaded();
    const groupAfter = afterPreview[1];
    expect(groupAfter?.kind).toBe('group');
    if (groupAfter?.kind === 'group') {
      expect(groupAfter.rows.map((r) => r.id)).toEqual(['3']);
    }
    release?.();
    view.setActive(false);

    const settledProjected = projectHistoryView([
      ...source,
      { ...row(5, 'tool_result', 'done'), toolUseId: 't-bg' },
    ], true);
    const settledWork = settledProjected[1];
    expect(settledWork?.type).toBe('work');
    if (settledWork?.type === 'work') {
      expect(settledWork.summary.hasRunningTools).toBeUndefined();
      expect(settledWork.summary.preview).toBeUndefined();
      expect(settledWork.summary.revision).not.toBe(work.summary.revision);
    }

    const idleProjected = projectHistoryView(source, false);
    const idleWork = idleProjected[1];
    expect(idleWork?.type).toBe('work');
    if (idleWork?.type === 'work') {
      expect(idleWork.summary.hasRunningTools).toBeUndefined();
      expect(idleWork.summary.preview).toBeUndefined();
    }
  });

  it('exempts strict cindy_orca call_tool create_worker, create_workers, and send_to_worker from detail-only folding while folding malformed payloads', () => {
    for (const toolName of ['mcp__cindy_orca__call_tool', 'mcp:cindy_orca:call_tool']) {
      for (const inner of ['create_worker', 'create_workers', 'send_to_worker']) {
        expect(resolveHistoryToolName(toolName, { name: inner, args: { label: 'w1' } })).toBe(`mcp:cindy_orca:${inner}`);
        expect(resolveHistoryToolName(toolName, { name: inner })).toBe(`mcp:cindy_orca:${inner}`);
        expect(isHistoryDetailTool(toolName, { name: inner, args: { label: 'w1' } })).toBe(false);
        expect(isHistoryDetailTool(toolName, { name: inner })).toBe(false);

        const rows: HistoryMessageSource[] = [
          row(1, 'user', 'delegate'),
          row(2, 'tool_use', { toolName, toolUseId: 'orca-1', input: { name: inner, args: { label: 'w1' } } }),
          { ...row(3, 'tool_result', '{"ok":true}'), toolUseId: 'orca-1' },
          row(4, 'assistant', 'dispatched'),
        ];
        const projected = projectHistoryView(rows, false, true);
        expect(projected.some((item) => item.type === 'work')).toBe(false);
      }
    }

    const malformedCases: Array<[string, unknown]> = [
      ['mcp__cindy_orca__call_tool', undefined],
      ['mcp__cindy_orca__call_tool', { name: ' create_worker', args: {} }],
      ['mcp__cindy_orca__call_tool', { name: 'create_worker', args: {}, extra: 1 }],
      ['mcp__cindy_orca__call_tool', { name: 'create_worker', args: null }],
      ['mcp__cindy_orca__call_tool', { name: 'create_worker', args: [] }],
      ['mcp__cindy_orca__call_tool', { name: 'list_workers', args: {} }],
      ['mcp__other__call_tool', { name: 'create_worker', args: {} }],
    ];
    for (const [toolName, input] of malformedCases) {
      expect(resolveHistoryToolName(toolName, input)).toBe(toolName);
      expect(isHistoryDetailTool(toolName, input)).toBe(true);
      const rows: HistoryMessageSource[] = [
        row(1, 'user', 'check'),
        row(2, 'tool_use', { toolName, toolUseId: 'orca-bad', input }),
        { ...row(3, 'tool_result', '{"ok":true}'), toolUseId: 'orca-bad' },
        row(4, 'assistant', 'done'),
      ];
      const projected = projectHistoryView(rows, false, true);
      expect(projected.some((item) => item.type === 'work')).toBe(true);
    }
    expect(resolveHistoryToolName('mcp:other:call_tool', { name: 'create_worker', args: {} })).toBe('mcp:other:call_tool');
    expect(resolveHistoryToolName('Read', { name: 'create_worker', args: {} })).toBe('Read');
  });
});

describe('bidirectional history sections', () => {
  const messages = (...ids: number[]) => projectHistoryView(ids.map((id) => row(id, 'user', String(id))), false, true);
  const older = (ids: number[], before: string | null = null) =>
    ({ version: 1 as const, items: messages(...ids), hasMore: !!before, nextCursor: before });
  const forward = (ids: number[], next: string | null, prev: string | null = null) =>
    ({ version: 1 as const, items: messages(...ids), hasMoreOlder: !!prev, prevCursor: prev,
      hasMoreNewer: !!next, nextNewerCursor: next, reachedStoredEnd: !next });

  it('single-flights newer reads, skips empty pages, and keeps a concurrently loaded older prefix', async () => {
    const pageAfter = vi.fn()
      .mockResolvedValueOnce(forward([5, 6], '6', '5'))
      .mockResolvedValueOnce(forward([], '7'))
      .mockResolvedValueOnce(forward([8, 9], '9'));
    const tail = new HistoryViewController<HistoryMessageSource>({
      page: async () => older([3, 4], '3'), pageAfter, details: vi.fn(), expanded: vi.fn(),
    });
    const opened = await tail.openReadingWindowFrom({ anchorId: '5', inclusive: true }, (message) => message.id === '5', () => true);
    const section = opened!.section;
    const newer = section.loadNewer();
    expect(section.loadNewer()).toBe(newer);
    await Promise.all([section.refresh(true), expect(newer).resolves.toBe('extended')]);
    expect(pageAfter.mock.calls.map(([opts]) => opts.anchorId)).toEqual(['5', '6', '7']);
    expect(section.getSnapshot()).toMatchObject({
      items: messages(3, 4, 5, 6, 8, 9), nextCursor: '3', nextNewerCursor: '9', hasMore: true, hasMoreNewer: true,
    });
  });

  it('stops cursor cycles without claiming history end and retries from the last advancing cursor', async () => {
    const pageAfter = vi.fn()
      .mockResolvedValueOnce(forward([5, 6], '6'))
      .mockResolvedValueOnce(forward([], '7'))
      .mockResolvedValueOnce(forward([], '6'))
      .mockResolvedValueOnce(forward([8], null));
    const tail = new HistoryViewController<HistoryMessageSource>({ page: vi.fn(), pageAfter, details: vi.fn(), expanded: vi.fn() });
    const { section } = (await tail.openReadingWindowFrom({ anchorId: '5' }, () => true, () => true))!;
    expect(await section.loadNewer()).toBe('noop');
    expect(section.getSnapshot()).toMatchObject({ hasMoreNewer: true, nextNewerCursor: '7', newerError: expect.any(Error) });
    expect(await section.loadNewer()).toBe('history-end');
    expect(section.getSnapshot()).toMatchObject({ hasMoreNewer: false, nextNewerCursor: null, newerError: null });
  });

  it.each(['section', 'navigation'])('discards an in-flight continuation when its %s is cancelled', async (owner) => {
    let release!: (page: ReturnType<typeof forward>) => void;
    const pageAfter = vi.fn().mockResolvedValueOnce(forward([5, 6], '6'))
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValueOnce(forward([7], null));
    const tail = new HistoryViewController<HistoryMessageSource>({ page: vi.fn(), pageAfter, details: vi.fn(), expanded: vi.fn() });
    const { section } = (await tail.openReadingWindowFrom({ anchorId: '5' }, () => true, () => true))!;
    let current = true;
    const pending = section.loadNewer(() => current);
    await Promise.resolve();
    expect(section.getSnapshot().loadingNewer).toBe(true);
    if (owner === 'section') section.setActive(false);
    else current = false;
    release(forward([7], null));
    expect(await pending).toBe('noop');
    expect(section.getSnapshot()).toMatchObject({ items: messages(5, 6), loadingNewer: false });
    if (owner === 'navigation') {
      expect(await section.loadNewer()).toBe('history-end');
      expect(section.getSnapshot().items).toEqual(messages(5, 6, 7));
    }
  });

  it.each(['older', 'latest'] as const)('hands off safely with a %s request still in flight', async (direction) => {
    const olderRead = direction === 'older';
    let finish!: (value: ReturnType<typeof older>) => void;
    const reply = new Promise<ReturnType<typeof older>>((resolve) => { finish = resolve; });
    let initialized = false;
    const tail = new HistoryViewController<HistoryMessageSource>({
      page: async (before) => {
        if (!initialized) {
          initialized = true;
          return older([6, 7, 8, 9, 10], '6');
        }
        expect(before).toBe(olderRead ? '6' : undefined);
        return reply;
      },
      pageAfter: async () => forward([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], null),
      details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const { section } = (await tail.openReadingWindowFrom({ anchorId: '0', inclusive: true }, () => true, () => true))!;
    const pending = tail.refresh(olderRead);
    expect(tail.getSnapshot().loading).toBe(true);
    expect(tail.absorbSection(section)).toBe(true);
    finish(olderRead ? older([3, 4, 5], '3') : older([6, 7, 8, 9, 10, 11, 12], '6'));
    await pending;
    expect(tail.getSnapshot()).toMatchObject({
      items: messages(...Array.from({ length: olderRead ? 11 : 13 }, (_, index) => index)),
      loading: false, hasMore: false, nextCursor: null,
    });
  });

  it('retains a reading section and its forward cursor when older history exceeds the scan budget', async () => {
    const thought = row(6, 'thinking', 'target within work');
    const items = projectHistoryView([row(5, 'user', 'question'), thought, row(7, 'assistant', 'answer')], false, true);
    const summary = historyWorkSummaries(items)[0];
    const error = new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
    const tail = new HistoryViewController<HistoryMessageSource>({
      page: async () => { throw error; },
      pageAfter: async (opts) => opts.inclusive ? { ...forward([], '7', '5'), items } : forward([8], null),
      details: async () => ({ version: 1, messages: [thought], hasMore: false, nextCursor: null }),
      expanded: vi.fn(),
    });
    const { section } = (await tail.openReadingWindowFrom({ anchorId: '6', inclusive: true },
      (message) => message.id === '6', () => true))!;
    const expanded = section.getSnapshot();
    expect(expanded.expanded.has(summary.key)).toBe(true);
    expect(expanded.details.get(summary.key)?.complete).toBe(true);
    await section.refresh(true);
    expect(section.getSnapshot()).toMatchObject({
      items: expanded.items, expanded: expanded.expanded, details: expanded.details, ready: true,
      loading: false, olderError: error, hasMore: false, hasMoreNewer: true, nextNewerCursor: '7',
    });
    expect(await section.loadNewer()).toBe('history-end');
    expect(section.getSnapshot().items.at(-1)?.key).toBe('c8');
  });

  it('keeps older history available on the tail after absorbing a section that hit its scan budget', async () => {
    const error = new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
    const page = vi.fn(async (before?: string) => before ? older([1, 2, 3, 4]) : older([7, 8, 9], '7'))
      .mockImplementationOnce(async () => older([7, 8, 9], '7'))
      .mockRejectedValueOnce(error);
    const tail = new HistoryViewController<HistoryMessageSource>({
      page, pageAfter: async () => forward([5, 6, 7, 8], '8', '5'), details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const { section } = (await tail.openReadingWindowFrom({ anchorId: '5' }, () => true, () => true))!;
    await section.refresh(true);
    expect(section.getSnapshot()).toMatchObject({ olderError: error, hasMore: false, nextCursor: '5' });
    expect(tail.absorbSection(section)).toBe(true);
    expect(tail.getSnapshot()).toMatchObject({ items: messages(5, 6, 7, 8, 9), hasMore: true, nextCursor: '5' });
    await tail.refresh(true);
    expect(page.mock.calls).toEqual([[undefined], ['5'], ['5']]);
    expect(tail.getSnapshot()).toMatchObject({ items: messages(1, 2, 3, 4, 5, 6, 7, 8, 9), hasMore: false, nextCursor: null });
  });

  it.each([
    { version: 0 }, { nextNewerCursor: null }, { nextNewerCursor: 'history-live:2' },
    { reachedStoredEnd: true }, { hasMoreNewer: false, reachedStoredEnd: true },
  ])('rejects an inconsistent first forward page (%j)', async (patch) => {
    const tail = new HistoryViewController<HistoryMessageSource>({
      page: async () => older([1, 2]),
      pageAfter: async () => ({ ...forward([1, 2], '2'), ...patch } as ReturnType<typeof forward>),
      details: vi.fn(), expanded: vi.fn(),
    });
    await expect(tail.openReadingWindowFrom({ anchorId: '1', inclusive: true },
      (message) => message.id === '1', () => true)).rejects.toThrow('Invalid forward history page');
  });

  it('rejects mismatched overlap IDs and prefix IDs reused anywhere in the latest window', async () => {
    const pageAfter = vi.fn().mockResolvedValueOnce(forward([1, 2, 3], null))
      .mockResolvedValueOnce({ ...forward([], null), items: [...messages(4), ...messages(2)] })
      .mockResolvedValueOnce(forward([1, 2], null));
    const page = vi.fn().mockResolvedValue({ ...older([2, 4]), items: [
      { ...messages(9)[0], key: 'c2' }, ...messages(4),
    ] });
    const tail = new HistoryViewController<HistoryMessageSource>({ page, pageAfter, details: vi.fn(), expanded: vi.fn() });
    await tail.refresh();
    const open = async () => (await tail.openReadingWindowFrom({ anchorId: '2' }, () => true, () => true))!.section;
    const wrongId = await open();
    expect(tail.absorbSection(wrongId)).toBe(false);
    tail.reset();
    page.mockResolvedValue(older([2, 4], '2'));
    await tail.refresh(false, true);
    expect(tail.absorbSection(await open())).toBe(false);
    expect(tail.getSnapshot().items).toEqual(messages(2, 4));
    expect(tail.absorbSection(await open())).toBe(true);
    expect(tail.getSnapshot().items).toEqual(messages(1, 2, 4));
    await tail.refresh();
    expect(tail.getSnapshot().items).toEqual(messages(1, 2, 4));
  });

  it('does not absorb across a pending gap even if a section overlaps the latest window', async () => {
    let release!: (value: ReturnType<typeof older>) => void;
    const bridge = new Promise<ReturnType<typeof older>>((resolve) => { release = resolve; });
    const page = vi.fn().mockResolvedValueOnce(older([10, 11], '10')).mockResolvedValueOnce(older([21, 22], '21'))
      .mockReturnValueOnce(bridge);
    const tail = new HistoryViewController<HistoryMessageSource>({
      page, pageAfter: async () => forward([19, 20, 21, 22], null), details: vi.fn(), expanded: vi.fn(),
      maxGapPages: 2, publishLatestBeforeGap: true,
    });
    await tail.refresh();
    await tail.refresh();
    expect(tail.isBridgingGap()).toBe(true);
    const { section } = (await tail.openReadingWindowFrom({ anchorId: '19' }, () => true, () => true))!;
    expect(tail.absorbSection(section)).toBe(false);
    expect(tail.getSnapshot().items).toEqual(messages(21, 22));
    tail.setActive(false);
    release(older([10, 11, 20]));
  });

  it.each([false, true])('preserves the folded target details across a matching handoff (contained=%s)', async (contained) => {
    const thought = row(2, 'thinking', 'target within work');
    const items = projectHistoryView([row(1, 'user', 'before'), thought, row(3, 'assistant', 'answer')], false, true);
    const summary = historyWorkSummaries(items)[0];
    summary.contentRevision = 'stable-folded-content';
    const details = vi.fn(async () => ({ version: 1 as const, messages: [thought], hasMore: false, nextCursor: null }));
    const tail = new HistoryViewController<HistoryMessageSource>({
      page: async () => ({ ...older([]), items: contained ? items : items.slice(1) }),
      pageAfter: async () => ({ ...forward([], null), items: contained ? items.slice(1) : items }), details, expanded: vi.fn(),
    });
    await tail.refresh();
    const tailItems = tail.getSnapshot().items;
    const { section } = (await tail.openReadingWindowFrom({ anchorId: 'c2', anchorKind: 'clientId' },
      (message) => message.clientId === 'c2', () => true, async () => Date.parse(thought.createdAt)))!;
    expect(details).toHaveBeenCalledOnce();
    expect(section.getSnapshot().expanded.has(summary.key)).toBe(true);
    expect(tail.absorbSection(section)).toBe(true);
    expect(tail.getSnapshot().details.get(summary.key)?.messages).toEqual([thought]);
    expect(tail.getSnapshot().expanded.has(summary.key)).toBe(true);
    expect(tail.getSnapshot().items).toEqual(items);
    if (contained) expect(tail.getSnapshot().items).toBe(tailItems);
  });
});
