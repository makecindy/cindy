import { expect, it } from 'vitest';
import { type HistoryMessageSource } from '@cindy/maker-shared/message-window';
import { createHistoryViewReader } from '../historyViewReader';
import { throwIpcError } from '../../../utils/ipcValidate';

function fixture(count: number, bodySize: number, beforeHydrate?: () => void) {
  const content = 'x'.repeat(bodySize);
  const source: HistoryMessageSource[] = Array.from({ length: count }, (_, index) => ({
    id: String(index), clientId: String(index), rowid: index, role: 'thinking', content,
    createdAt: new Date(1700000000000).toISOString(), agentMeta: { parentUuid: ['a', 'b', 'c'][index % 3] },
  }));
  const state = { revision: '1', scope: 'local', live: false, running: false, marker: 'before' };
  const hydrated: string[] = [];
  const batches: number[] = [];
  const storedRow = (id: string) => {
    const row = source.find(candidate => candidate.id === id);
    if (!row) throwIpcError('NOT_FOUND', 'History range changed');
    return row;
  };
  const anchor = async (_session: string, id: string) => {
    const row = storedRow(id);
    return row.role === 'thinking' ? { ...row, content: '' } : row;
  };
  const outline = async (session: string, opts: { after?: string; limit: number }) => {
    const start = source.findIndex(row => row.id === opts.after) + 1;
    return Promise.all(source.slice(start, start + opts.limit).reverse().map(row => anchor(session, row.id)));
  };
  const api = createHistoryViewReader({ list: outline, outline, anchor, revision: async () => state.revision,
    shareScope: () => state.scope, running: () => state.running, live: () => state.live ? [source[0]] : [],
    hydrate: async (_session, ids) => {
      beforeHydrate?.();
      batches.push(ids.length);
      hydrated.push(...ids);
      return ids.map(id => {
        const row = storedRow(id);
        return { ...row, historyContentStamp: undefined, content: typeof row.content === 'string' ? state.marker + row.content : row.content };
      });
    } });
  const read = (parentToolUseId: string, after?: string, session = 's') => api.details(session,
    { key: parentToolUseId, firstMessageId: '0', lastMessageId: String(count - 1), parentToolUseId }, after);
  return { read, source, hydrated, state, batches };
}

it.each([[200, 100], [500, 100], [1024, 100], [8192, 32], [32768, 8]])(
  'uses the outline length hint for %i-byte bodies without a probe query', async (bodySize, expectedBatch) => {
    const { read, source, batches } = fixture(300, bodySize);
    for (const row of source.slice(1)) row.historyContentStamp = `${bodySize + 2}:7878`;
    const page = await read('a');
    expect(batches).toEqual([expectedBatch]);
    expect(page.messages).toHaveLength(expectedBatch === 100 ? 100 : expectedBatch - 1);
    expect(page.hasMore).toBe(expectedBatch < 100);
  });

it.each([{ hints: true, maxCalls: 2 }, { hints: false, maxCalls: 3 }])(
  'batches short rows after a near-budget continuation row (hints: $hints)', async ({ hints, maxCalls }) => {
    const { read, source, state, batches } = fixture(150, 200);
    state.marker = '';
    source[3].content = 'x'.repeat(250000);
    if (hints) {
      for (const row of source) row.historyContentStamp = `${JSON.stringify(row.content).length}:7878`;
    }
    const page = await read('a', '0');
    expect(page.messages.map(row => row.id)).toEqual(Array.from({ length: 33 }, (_, index) => String(3 * (index + 1))));
    expect(page).toMatchObject({ hasMore: true, nextCursor: '99' });
    expect(batches.length).toBeLessThanOrEqual(maxCalls);
  });

it('resolves earlier results through a nested Agent declared after the first outline batch', async () => {
  const { source, read } = fixture(1005, 150000);
  Object.assign(source[0], { role: 'tool_result', toolUseId: 'tool', agentMeta: null });
  Object.assign(source[1001], { role: 'tool_use', toolUseId: 'tool', agentMeta: { parentUuid: 'inner' }, content: { toolName: 'Read' } });
  Object.assign(source[1004], { role: 'tool_use', toolUseId: 'inner', agentMeta: { parentUuid: 'b' }, content: { toolName: 'Agent' } });
  expect((await read('a')).nextCursor).toBe('3');
  expect((await read('b')).nextCursor).toBe('0');
  expect((await read('b', '0')).nextCursor).toBe('1');
});

it('hydrates one lookahead per page of uniform rows while three parents alternate', async () => {
  const { read, hydrated } = fixture(210, 8192);
  const parents = ['a', 'b', 'c'];
  for (const parent of parents) expect((await read(parent)).messages).toHaveLength(31);
  const first = new Set(hydrated);
  expect(first.size).toBe(3 * 32);
  hydrated.length = 0;
  for (const [index, parent] of parents.entries()) {
    expect((await read(parent, String(90 + index))).messages[0].id).toBe(String(93 + index));
  }
  expect(hydrated.filter(id => first.has(id))).toEqual(['93', '94', '95']);
});

it.each(['revision', 'scope', 'session', 'live', 'running'])('hydrates fresh content after %s changes between pages', async change => {
  const { read, state } = fixture(12, 160000);
  expect((await read('a')).nextCursor).toBe('0');
  state.marker = 'changed';
  if (change === 'scope' || change === 'revision') state[change] = 'different';
  if (change === 'running' || change === 'live') state[change] = true;
  const page = await read('a', '0', change === 'session' ? 'other' : 's');
  expect(page.messages[0].content).toBe('changed' + 'x'.repeat(160000));
});

it('returns an oversized first row alone without fetching its successor', async () => {
  const { read, hydrated } = fixture(4, 300000);
  expect((await read('a')).nextCursor).toBe('0');
  expect(hydrated).toEqual(['0']);
  expect((await read('a', '0')).hasMore).toBe(false);
  expect(hydrated).toEqual(['0', '3']);
});

it('skips a successor deleted after outline and resumes at the next survivor on revision change', async () => {
  const { read, source, state, hydrated } = fixture(8, 300000, () => {
    if (state.revision !== '1') return;
    source.splice(3, 1);
    state.revision = '2';
  });
  const first = await read('a');
  expect(first.messages.map(row => row.id)).toEqual(['0']);
  expect(first).toMatchObject({ hasMore: true, nextCursor: '0' });
  expect(hydrated).toEqual(['0']);
  const next = await read('a', first.nextCursor!);
  expect(next.messages.map(row => row.id)).toEqual(['6']);
  expect(next).toMatchObject({ hasMore: false, nextCursor: null });
  expect(hydrated).toEqual(['0', '6']);
});

it.each(['clear', 'rewind'])('revalidates anchors after %s between pages', async change => {
  const { read, state, source } = fixture(12, 160000);
  expect((await read('a')).nextCursor).toBe('0');
  source.length = change === 'clear' ? 0 : 6;
  state.revision = 'changed';
  await expect(read('a', '0')).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
