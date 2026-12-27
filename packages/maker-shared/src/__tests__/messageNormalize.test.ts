import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { buildAgentTaskCardModel, isAgentTaskToolName } from '../agentTask.js';
import {
  buildMessageToolResultPairing,
  messageContentToPreview,
  messageNormalizeKey,
  parseMessageToolUse,
  sortMessagesByCreatedAt,
  type MessageNormalizeSourceMessageLike,
} from '../messageNormalize.js';

interface FixtureMessage {
  id: string;
  clientId: string;
  role: string;
  content: unknown;
  toolUseId: string | null;
  createdAt: string;
}

function message(patch: Partial<FixtureMessage> & Pick<FixtureMessage, 'id' | 'role' | 'content'>): FixtureMessage {
  return {
    clientId: patch.id,
    toolUseId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

describe('message normalize shared model', () => {
  it.each(['subagent', 'cindy_subagent'])('preserves the existing Pi task card for %s history', toolName => {
    const input = { agent: 'scout', task: 'inspect', async: true };
    const raw = message({ id: 'spawn', role: 'tool_use', toolUseId: 'child-call', content: { toolName, input } });
    const tool = parseMessageToolUse(raw);
    expect(tool).toEqual({ toolUseId: 'child-call', toolName: 'subagent', input });
    expect(parseMessageToolUse({ ...raw, content: tool })).toEqual(tool);
    expect(raw.content).toEqual({ toolName, input });
    expect(isAgentTaskToolName(tool.toolName)).toBe(true);
    expect(buildAgentTaskCardModel({ toolName: tool.toolName, toolInput: tool.input,
      update: { provider: 'pi', taskId: 'child-call', status: 'running' },
      result: 'Cindy subagent launched. The agent is working in the background.' }))
      .toMatchObject({ provider: 'pi', status: 'running' });
  });
  it('unwraps Pi MCP calls without changing their identity or nested arguments', () => {
    const input = { ghost_id: 'demo', tool: 'show', args: { value: 1 } };
    const raw = message({ id: 'pi', role: 'tool_use', toolUseId: 'call-pi', content: {
      toolName: 'cindy_mcp_call_tool', input: { server: 'cindy', tool: 'ghost_call', args: input },
    } });
    const tool = parseMessageToolUse(raw);
    expect(tool).toEqual({ toolUseId: 'call-pi', toolName: 'mcp:cindy:ghost_call', input });
    expect(tool.input).toBe(input);
    expect(parseMessageToolUse({ ...raw, content: tool })).toEqual(tool);
    expect((raw.content as { toolName: string }).toolName).toBe('cindy_mcp_call_tool');
    expect(parseMessageToolUse({ role: 'tool_use', content: {
      toolName: 'cindy_mcp_call_tool', input: { server: 'custom', tool: 'status' },
    } })).toMatchObject({ toolName: 'mcp:custom:status', input: {} });
  });

  it.each(['mcp:cindy:call_tool', 'mcp__cindy__call_tool'])('unwraps Codex Cindy multiplexed calls for %s', toolName => {
    const args = { ghost_id: 'demo', tool: 'show', args: { value: 1 } };
    expect(parseMessageToolUse(message({ id: 'codex', role: 'tool_use', content: {
      toolName, input: { name: 'ghost_call', args },
    } }))).toMatchObject({ toolName: 'mcp:cindy:ghost_call', input: args });
    expect(parseMessageToolUse(message({ id: 'bad', role: 'tool_use', content: {
      toolName, input: { name: 'ghost_call', args, extra: true },
    } }))).toMatchObject({ toolName, input: { name: 'ghost_call', args, extra: true } });
  });

  it.each(['mcp:cindy_orca:call_tool', 'mcp__cindy_orca__call_tool'])('unwraps Codex Orca multiplexed calls for %s', toolName => {
    const args = { target_session_id: 'w-1', message: 'review' };
    expect(parseMessageToolUse(message({ id: 'orca-ok', role: 'tool_use', content: {
      toolName, input: { name: 'send_to_worker', args },
    } }))).toMatchObject({ toolName: 'mcp:cindy_orca:send_to_worker', input: args });
    expect(parseMessageToolUse(message({ id: 'orca-bad', role: 'tool_use', content: {
      toolName, input: { name: 'send_to_worker', args, extra: true },
    } }))).toMatchObject({ toolName, input: { name: 'send_to_worker', args, extra: true } });
  });

  it.each([null, [], {}, { server: 'cindy' }, { server: 'cindy', tool: 'ghost_call', args: [] }])(
    'preserves malformed gateway inputs for diagnostics: %j', (input) => {
      expect(parseMessageToolUse({ role: 'tool_use', content: { toolName: 'cindy_mcp_call_tool', input } }))
        .toMatchObject({ toolName: 'cindy_mcp_call_tool', input });
    },
  );

  it('builds text previews from desktop content shapes', () => {
    expect(messageContentToPreview('plain')).toBe('plain');
    expect(messageContentToPreview([
      { type: 'text', text: 'answer' },
      { type: 'thinking', thinking: 'inspect' },
      { text: 'tail' },
    ])).toBe('answer\ninspect\ntail');
    expect(messageContentToPreview({ content: 'from content' })).toBe('from content');
    expect(messageContentToPreview({ value: 1 })).toBe(JSON.stringify({ value: 1 }, null, 2));
    expect(messageContentToPreview(null)).toBe('');
  });

  it('sorts raw messages by createdAt while preserving equal-time input order', () => {
    const sameTimeA = message({ id: 'a', role: 'assistant', content: 'a', createdAt: '2026-01-01T00:00:02.000Z' });
    const older = message({ id: 'older', role: 'user', content: 'q', createdAt: '2026-01-01T00:00:01.000Z' });
    const sameTimeB = message({ id: 'b', role: 'assistant', content: 'b', createdAt: '2026-01-01T00:00:02.000Z' });

    expect(sortMessagesByCreatedAt([sameTimeA, older, sameTimeB]).map((item) => item.id)).toEqual([
      'older',
      'a',
      'b',
    ]);
  });

  it('reads stable keys and tool_use payloads from desktop-like messages', () => {
    const tool = message({
      id: '',
      clientId: 'client-tool',
      role: 'tool_use',
      toolUseId: null,
      content: { toolUseId: 'tu_1', toolName: 'Read', input: { file_path: '/repo/app.ts' } },
    });

    expect(messageNormalizeKey(tool)).toBe('client-tool');
    expect(parseMessageToolUse(tool)).toEqual({
      toolUseId: 'tu_1',
      toolName: 'Read',
      input: { file_path: '/repo/app.ts' },
    });
  });

  it('pairs tool_result by toolUseId and hides standalone results from render adapters', () => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'tool',
        role: 'tool_use',
        content: { toolUseId: 'tu_1', toolName: 'Read', input: { file_path: '/repo/app.ts' } },
      }),
      message({
        id: 'result',
        role: 'tool_result',
        toolUseId: 'tu_1',
        content: 'file contents',
      }),
      message({
        id: 'orphan',
        role: 'tool_result',
        content: 'orphan',
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);
    const tool = parseMessageToolUse(sorted[0]);

    expect(pairing.resultContentFor(sorted[0], tool)).toBe('file contents');
    expect(pairing.resultByToolUseId.get('tu_1')).toBe('file contents');
    expect(pairing.resultByToolUseId.has('missing')).toBe(false);
  });

  it('uses adjacent legacy tool_result when toolUseId is missing', () => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'legacy-tool',
        role: 'tool_use',
        content: { toolName: 'Read', input: { file_path: '/repo/legacy.ts' } },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'legacy-result',
        role: 'tool_result',
        content: 'legacy file contents',
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);
    expect(pairing.resultContentFor(sorted[0], parseMessageToolUse(sorted[0]))).toBe('legacy file contents');
  });

  it('结束时刻只认 toolUseId 精确配对，不吃邻接兜底', () => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'island-tail-tool',
        role: 'tool_use',
        content: { toolName: 'Read', input: { file_path: '/repo/a.ts' } },
        createdAt: '2026-07-31T06:00:00.000Z',
      }),
      message({
        id: 'next-island-result',
        role: 'tool_result',
        content: 'unrelated result from two hours later',
        createdAt: '2026-07-31T08:20:00.000Z',
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);
    const tool = parseMessageToolUse(sorted[0]);
    expect(pairing.resultContentFor(sorted[0], tool)).toBe('unrelated result from two hours later');
    expect(pairing.hasResultFor(sorted[0], tool)).toBe(true);
    expect(pairing.resultCreatedAtFor(sorted[0], tool)).toBeUndefined();
  });

  it('结束时刻按 toolUseId 命中时取最晚一条结果', () => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'paired-tool',
        role: 'tool_use',
        toolUseId: 'tu_end',
        content: { toolUseId: 'tu_end', toolName: 'Bash', input: { command: 'sleep' } },
        createdAt: '2026-07-31T06:00:00.000Z',
      }),
      message({
        id: 'paired-result-early',
        role: 'tool_result',
        toolUseId: 'tu_end',
        content: 'partial',
        createdAt: '2026-07-31T06:10:00.000Z',
      }),
      message({
        id: 'paired-result-late',
        role: 'tool_result',
        toolUseId: 'tu_end',
        content: 'done',
        createdAt: '2026-07-31T06:20:00.000Z',
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);
    expect(pairing.resultCreatedAtFor(sorted[0], parseMessageToolUse(sorted[0])))
      .toBe('2026-07-31T06:20:00.000Z');
  });

  it('suppresses empty Orca communication results but keeps user-facing details', () => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'orca-empty-tool',
        role: 'tool_use',
        content: { toolUseId: 'orca-empty', toolName: 'mcp__orca_worker_bridge__send_to_lead', input: {} },
      }),
      message({
        id: 'orca-empty-result',
        role: 'tool_result',
        toolUseId: 'orca-empty',
        content: JSON.stringify({ ok: true }),
      }),
      message({
        id: 'orca-detail-tool',
        role: 'tool_use',
        content: { toolUseId: 'orca-detail', toolName: 'read_lead', input: {} },
      }),
      message({
        id: 'orca-detail-result',
        role: 'tool_result',
        toolUseId: 'orca-detail',
        content: JSON.stringify({ ok: true, message: 'Lead replied: continue' }),
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);

    expect(pairing.resultContentFor(sorted[0], parseMessageToolUse(sorted[0]))).toBeUndefined();
    expect(pairing.resultContentFor(sorted[2], parseMessageToolUse(sorted[2]))).toBe(
      JSON.stringify({ ok: true, message: 'Lead replied: continue' }),
    );
    expect(pairing.hasResultFor(sorted[0], parseMessageToolUse(sorted[0]))).toBe(true);
  });

  it('reports settled state via hasResultFor for id, adjacency and pending tools', () => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'tool-done',
        role: 'tool_use',
        content: { toolUseId: 'tu_done', toolName: 'Read', input: { file_path: '/repo/a.ts' } },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'result-done',
        role: 'tool_result',
        toolUseId: 'tu_done',
        content: 'contents',
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'legacy-tool',
        role: 'tool_use',
        content: { toolName: 'Read', input: { file_path: '/repo/b.ts' } },
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
      message({
        id: 'legacy-result',
        role: 'tool_result',
        content: 'legacy contents',
        createdAt: '2026-01-01T00:00:04.000Z',
      }),
      message({
        id: 'tool-pending',
        role: 'tool_use',
        content: { toolUseId: 'tu_pending', toolName: 'Bash', input: { command: 'sleep 10' } },
        createdAt: '2026-01-01T00:00:05.000Z',
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);

    expect(pairing.hasResultFor(sorted[0], parseMessageToolUse(sorted[0]))).toBe(true);
    expect(pairing.hasResultFor(sorted[2], parseMessageToolUse(sorted[2]))).toBe(true);
    expect(pairing.hasResultFor(sorted[4], parseMessageToolUse(sorted[4]))).toBe(false);
  });

  it('adjacency-pairs secondary tools of a merged multi-id result (PR #495 review)', () => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'use-a',
        role: 'tool_use',
        content: { toolUseId: 'tu_a', toolName: 'Read', input: { file_path: '/repo/a.ts' } },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'use-b',
        role: 'tool_use',
        content: { toolUseId: 'tu_b', toolName: 'Read', input: { file_path: '/repo/b.ts' } },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'merged-result',
        role: 'tool_result',
        toolUseId: 'tu_a',
        content: 'merged contents of a and b',
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);
    const secondaryB = parseMessageToolUse(sorted[1]);

    expect(pairing.resultContentFor(sorted[0], parseMessageToolUse(sorted[0]))).toBe('merged contents of a and b');
    expect(pairing.resultContentFor(sorted[1], secondaryB)).toBe('merged contents of a and b');
    expect(pairing.hasResultFor(sorted[1], secondaryB)).toBe(true);
  });

  it.each([
    ['another tool', 'Bash', 'Read', 'exit code 0'],
    ['a parallel command', 'Bash', 'Bash', 'ok'],
    ['another image', 'Read', 'Read', '{"text":"","cindy_process_media":[]}'],
    ['another file', 'Read', 'Read', 'line one\nline two'],
  ])('leaves a waiting tool without a result when the next result belongs to %s', (_label, owner, waiting, content) => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'use-owner',
        role: 'tool_use',
        content: { toolUseId: 'tu_owner', toolName: owner, input: {} },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'use-waiting',
        role: 'tool_use',
        content: { toolUseId: 'tu_waiting', toolName: waiting, input: {} },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'result-owner',
        role: 'tool_result',
        toolUseId: 'tu_owner',
        content,
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);

    expect(pairing.resultContentFor(sorted[0], parseMessageToolUse(sorted[0]))).toBe(content);
    expect(pairing.resultContentFor(sorted[1], parseMessageToolUse(sorted[1]))).toBeUndefined();
    expect(pairing.hasResultFor(sorted[1], parseMessageToolUse(sorted[1]))).toBe(false);
  });

  it.each([
    ['a failed command', 'Bash', 'exit code 1', true],
    ['a finished command', 'Bash', 'ok', false],
    ['a short single-line result', 'Read', 'Read 2 files', undefined],
  ])('keeps a step without its own result empty when the next result names a missing call: %s', (_label, toolName, content, isError) => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'use-waiting',
        role: 'tool_use',
        content: { toolUseId: 'tu_waiting', toolName, input: {} },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'result-missing-call',
        role: 'tool_result',
        toolUseId: 'tu_missing',
        content,
        createdAt: '2026-01-01T00:00:02.000Z',
        ...(isError === undefined ? {} : { agentMeta: { toolResultIsError: isError } }),
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);
    const waiting = parseMessageToolUse(sorted[0]);

    expect(pairing.resultContentFor(sorted[0], waiting)).toBeUndefined();
    expect(pairing.resultIsErrorFor(sorted[0], waiting)).toBeUndefined();
    expect(pairing.hasResultFor(sorted[0], waiting)).toBe(false);
  });

  it.each([
    ['the call has no id', undefined, 'tu_result'],
    ['the result has no id', 'tu_call', undefined],
  ])('still pairs neighbouring legacy rows when %s', (_label, callId, resultId) => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'legacy-call',
        role: 'tool_use',
        content: { toolName: 'Bash', input: {}, ...(callId ? { toolUseId: callId } : {}) },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'legacy-result',
        role: 'tool_result',
        content: 'legacy output',
        createdAt: '2026-01-01T00:00:02.000Z',
        ...(resultId ? { toolUseId: resultId } : {}),
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);
    const call = parseMessageToolUse(sorted[0]);

    expect(pairing.resultContentFor(sorted[0], call)).toBe('legacy output');
    expect(pairing.hasResultFor(sorted[0], call)).toBe(true);
  });

  it('does not let adjacency override a tool already settled by id, including hidden results', () => {
    const sorted = sortMessagesByCreatedAt([
      message({
        id: 'orca-tool',
        role: 'tool_use',
        content: { toolUseId: 'tu_orca', toolName: 'send_to_lead', input: {} },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'orca-result',
        role: 'tool_result',
        toolUseId: 'tu_orca',
        content: JSON.stringify({ ok: true }),
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'other-result',
        role: 'tool_result',
        toolUseId: 'tu_other',
        content: 'someone else result',
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
    ]);

    const pairing = buildMessageToolResultPairing(sorted);
    const orcaTool = parseMessageToolUse(sorted[0]);

    expect(pairing.resultContentFor(sorted[0], orcaTool)).toBeUndefined();
    expect(pairing.hasResultFor(sorted[0], orcaTool)).toBe(true);
  });
});

interface SortRow {
  id: string;
  role: string;
  content: unknown;
  createdAt?: string;
}

const TURN_BASE_MS = Date.parse('2026-12-20T10:00:00.000Z');

function streamingTurnRows(count = 300): SortRow[] {
  const rows: SortRow[] = [];
  let ms = TURN_BASE_MS;
  for (let index = 0; index < count; index += 1) {
    if (index % 15 !== 0) ms += 4 + (index % 7) * 11;
    rows.push({
      id: `row-${index}`,
      role: index % 3 === 0 ? 'tool_use' : 'tool_result',
      content: { text: 'x'.repeat(20) },
      createdAt: index % 50 === 25 ? undefined : new Date(ms).toISOString(),
    });
  }
  return shuffledRows(rows);
}

function shuffledRows<T>(rows: readonly T[]): T[] {
  const out = rows.slice();
  let seed = 20261222;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(next() * (index + 1));
    [out[index], out[swap]] = [out[swap], out[index]];
  }
  return out;
}

function referenceCreatedAtSort<T extends MessageNormalizeSourceMessageLike>(messages: readonly T[]): T[] {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const byTime = String(a.message.createdAt ?? '').localeCompare(String(b.message.createdAt ?? ''));
      return byTime === 0 ? a.index - b.index : byTime;
    })
    .map(({ message }) => message);
}

function localeCompareCalls(run: () => void): number {
  const spy = vi.spyOn(String.prototype, 'localeCompare');
  try {
    run();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

const rowIds = (rows: readonly SortRow[]) => rows.map((row) => row.id);

describe('sortMessagesByCreatedAt across streaming batches', () => {
  it('orders a shuffled 300-row turn exactly like the reference and keeps equal createdAt in input order', () => {
    const rows = streamingTurnRows();
    const reference = referenceCreatedAtSort(rows);
    const tiedValues = new Set(rows.map((row) => row.createdAt)
      .filter((value, index, all) => all.indexOf(value) !== index));
    expect(tiedValues.size).toBeGreaterThan(10);
    expect(rows.filter((row) => row.createdAt === undefined).length).toBe(6);
    expect(rows.some((row, index) => reference.indexOf(row) < index)).toBe(true);

    expect(rowIds(sortMessagesByCreatedAt(rows))).toEqual(rowIds(reference));
    for (const createdAt of tiedValues) {
      const expected = rows.filter((row) => row.createdAt === createdAt);
      expect(sortMessagesByCreatedAt(rows).filter((row) => row.createdAt === createdAt)).toEqual(expected);
    }
  });

  it('does not compare again when the next batch has the same createdAt sequence', () => {
    const rows = streamingTurnRows();
    const expected = rowIds(referenceCreatedAtSort(rows));
    const first = sortMessagesByCreatedAt(rows);
    expect(rowIds(first)).toEqual(expected);
    const output: SortRow[][] = [];

    const calls = localeCompareCalls(() => {
      output.push(sortMessagesByCreatedAt(rows.slice()));
    });

    expect(calls).toBe(0);
    expect(rowIds(output[0])).toEqual(expected);
    expect(output[0]).not.toBe(first);
    expect(output[0].every((row, index) => row === first[index])).toBe(true);
  });

  it('applies the kept order to the rows of the new batch', () => {
    const rows = streamingTurnRows();
    sortMessagesByCreatedAt(rows);
    const streamedIndex = rows.length - 1;
    const batch = rows.slice();
    batch[streamedIndex] = { ...rows[streamedIndex], content: 'streamed' };
    const output: SortRow[][] = [];

    const calls = localeCompareCalls(() => {
      output.push(sortMessagesByCreatedAt(batch));
    });

    expect(calls).toBe(0);
    expect(rowIds(output[0])).toEqual(rowIds(referenceCreatedAtSort(batch)));
    expect(output[0].filter((row) => row.content === 'streamed')).toHaveLength(1);
    expect(output[0].every((row) => batch.includes(row))).toBe(true);
  });

  it('keeps the order across a single-row call in between', () => {
    const rows = streamingTurnRows();
    const expected = rowIds(referenceCreatedAtSort(rows));
    sortMessagesByCreatedAt(rows);
    const single = rows.slice(0, 1);
    const output: SortRow[][] = [];

    const calls = localeCompareCalls(() => {
      output.push(sortMessagesByCreatedAt(single), sortMessagesByCreatedAt(rows.slice()));
    });

    expect(output[0]).toEqual(single);
    expect(calls).toBe(0);
    expect(rowIds(output[1])).toEqual(expected);
  });

  it('sorts again when createdAt changes in place on the same array', () => {
    const rows = streamingTurnRows();
    sortMessagesByCreatedAt(rows);
    const changedRow = rows[7];
    changedRow.createdAt = new Date(TURN_BASE_MS - 60_000).toISOString();
    const output: SortRow[][] = [];

    const calls = localeCompareCalls(() => {
      output.push(sortMessagesByCreatedAt(rows));
    });

    expect(calls).toBeGreaterThan(0);
    expect(rowIds(output[0])).toEqual(rowIds(referenceCreatedAtSort(rows)));
    expect(output[0].filter((row) => row.createdAt !== undefined)[0]).toBe(changedRow);
    expect(output[0].filter((row) => row.id === changedRow.id)).toEqual([changedRow]);
  });

  it('places by current position when the same array now holds other rows', () => {
    const rows: SortRow[] = [
      { id: 'b', role: 'assistant', content: null, createdAt: '2026-12-20T10:00:02.000Z' },
      { id: 'a', role: 'assistant', content: null, createdAt: '2026-12-20T10:00:02.000Z' },
      { id: 'c', role: 'assistant', content: null, createdAt: '2026-12-20T10:00:01.000Z' },
    ];
    expect(rowIds(sortMessagesByCreatedAt(rows))).toEqual(['c', 'b', 'a']);

    [rows[0], rows[1]] = [rows[1], rows[0]];
    const output = sortMessagesByCreatedAt(rows);

    expect(rowIds(output)).toEqual(['c', 'a', 'b']);
    expect(output[1]).toBe(rows[0]);
    expect(output[2]).toBe(rows[1]);
  });

  it('returns a fresh array on every call, so callers may keep or change it', () => {
    const rows = streamingTurnRows();
    const expected = rowIds(referenceCreatedAtSort(rows));
    const first = sortMessagesByCreatedAt(rows);
    first.reverse();
    first.length = 0;

    const second = sortMessagesByCreatedAt(rows);

    expect(rowIds(second)).toEqual(expected);
    expect(second).not.toBe(first);
    expect(sortMessagesByCreatedAt([])).toEqual([]);
    const single = rows.slice(0, 1);
    expect(sortMessagesByCreatedAt(single)).not.toBe(single);
    expect(sortMessagesByCreatedAt(single)).toEqual(single);
  });

  it('always matches the reference sort across repeated, interleaved and mutated calls', () => {
    const createdAtValue = fc.oneof(
      fc.constantFrom(
        undefined,
        '',
        '2026-12-20T10:00:00.000Z',
        '2026-12-20t10:00:00.000z',
        '2026-12-20 10:00:00',
      ),
      fc.array(fc.constantFrom(...'0123456789-:T.tZ z+,'.split('')), { maxLength: 10 }).map((chars) => chars.join('')),
    );
    let nextRowId = 0;
    const rowList = fc.array(createdAtValue, { maxLength: 8 }).map((values) => values.map((createdAt) => ({
      id: `row-${nextRowId++}`,
      role: 'assistant',
      content: null,
      createdAt,
    })));

    fc.assert(
      fc.property(rowList, rowList, createdAtValue, fc.nat(), fc.nat(), fc.nat(), (first, second, changed, a, b, c) => {
        const check = (rows: SortRow[]) => {
          const expected = rowIds(referenceCreatedAtSort(rows));
          expect(rowIds(sortMessagesByCreatedAt(rows))).toEqual(expected);
          return expected;
        };
        const firstIds = check(first);
        check(first);
        check(second);
        expect(rowIds(sortMessagesByCreatedAt(first.slice()))).toEqual(firstIds);
        if (first.length === 0) return;
        first[a % first.length].createdAt = changed;
        check(first);
        check(second);
        [first[b % first.length], first[c % first.length]] = [first[c % first.length], first[b % first.length]];
        check(first);
        const replaced = first.map((row, index) => (index === b % first.length ? { ...row, content: 'streamed' } : row));
        expect(rowIds(sortMessagesByCreatedAt(replaced))).toEqual(rowIds(referenceCreatedAtSort(replaced)));
        expect(sortMessagesByCreatedAt(replaced).filter((row) => row.content === 'streamed')).toHaveLength(1);
      }),
      { seed: 20261222, numRuns: 1000 },
    );
  });
});
