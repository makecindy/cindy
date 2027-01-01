import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareCreatedAt, compareMessageOrder, messageFitsOrderedList, messagesAreOrdered, orderMessages, tailOrderKeepsListOrdered } from '../session/messagePaging';
import { appendWithSettledToolInputs, projectLargeSettledToolInputs } from '../session/messageToolPayloadProjection';
import { remoteSessionStore } from '../session/remoteSessionStore';
import type { RemoteMessage } from '../session/types';

const SESSION = 'long-session';
const START = Date.parse('2026-01-01T00:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();

function row(id: string, role: RemoteMessage['role'], seconds: number, extra: Partial<RemoteMessage> = {}): RemoteMessage {
  return { id, clientId: id, sessionId: SESSION, role, content: id, toolUseId: null, agentMeta: null,
    createdAt: at(seconds), ...extra };
}
const toolUse = (id: string, seconds: number, tool: string, command = 'ls') => row(id, 'tool_use', seconds, {
  toolUseId: tool, content: { toolUseId: tool, toolName: 'Bash', input: { command } } });
const toolResult = (id: string, seconds: number, tool: string) => row(id, 'tool_result', seconds, {
  toolUseId: tool, content: { toolUseId: tool, content: 'ok' } });
const history = (count: number) => Array.from({ length: count }, (_, index) =>
  row(`old-${index}`, index % 2 ? 'assistant' : 'user', index));
const created = (message: RemoteMessage) => remoteSessionStore.applyRemotePush('dev-1', 'local-db:messages:created', {
  sessionId: SESSION, message });
const ids = () => remoteSessionStore.getMessages(SESSION).map((message) => message.id);

function pushStep(seconds: number) {
  remoteSessionStore.applyRemotePush('dev-1', 'maker:event', { sessionId: SESSION, persistId: `reply-${seconds}`,
    event: { type: 'text', data: { text: 'Working', isFinal: false, isFullText: true } } });
  created(row(`host-${seconds}`, 'assistant', seconds, { clientId: `reply-${seconds}`, content: 'Working on it' }));
  created(toolUse(`use-${seconds}`, seconds + 1, `tool-${seconds}`));
  created(toolResult(`result-${seconds}`, seconds + 2, `tool-${seconds}`));
}

function orderingWorkForStep(loaded: number): { comparisons: number; fullSorts: number } {
  remoteSessionStore.clear();
  remoteSessionStore.enterSessionMessageDetail(SESSION);
  remoteSessionStore.setMessages(SESSION, history(loaded));
  const compare = vi.spyOn(String.prototype, 'localeCompare');
  const sort = vi.spyOn(Array.prototype, 'sort');
  try {
    pushStep(loaded + 10);
    return {
      comparisons: compare.mock.calls.length,
      fullSorts: sort.mock.contexts.filter((list) => (list as unknown[]).length >= loaded).length,
    };
  } finally {
    compare.mockRestore();
    sort.mockRestore();
  }
}

function streamText(text: string) {
  remoteSessionStore.applyRemotePush('dev-1', 'maker:event', { sessionId: SESSION, persistId: 'live',
    event: { type: 'text', data: { text, isFinal: false, isFullText: true } } });
}

function countingTimeReads(rows: RemoteMessage[]): { rows: RemoteMessage[]; reads: () => number } {
  let reads = 0;
  const counted = rows.map((message) => {
    const { createdAt } = message;
    return Object.defineProperty({ ...message }, 'createdAt', { enumerable: true, get: () => { reads += 1; return createdAt; } });
  });
  return { rows: counted, reads: () => reads };
}

const TIME_SHAPES = { 'UTC milliseconds': at, 'time zone offset': (seconds: number) => at(seconds).replace('Z', '+00:00') };
const LOADED_LISTS = {
  'cannot be confirmed as ordered': (loaded: number, time: (seconds: number) => string) => [
    ...history(loaded).map((message, index) => ({ ...message, createdAt: time(index) })),
    row('answer', 'assistant', 0, { createdAt: time(loaded), rowid: 5 }),
    row('gap', 'assistant', 0, { createdAt: time(loaded) }),
    row('question', 'user', 0, { createdAt: time(loaded), rowid: 4 }),
  ],
  'shares one time without rowids': (loaded: number, time: (seconds: number) => string) =>
    history(loaded).map((message) => ({ ...message, createdAt: time(0) })),
};

function orderingWorkAfterWarmup(loaded: number, list: keyof typeof LOADED_LISTS, shape: keyof typeof TIME_SHAPES,
  warmUp: () => void, write: (index: number) => void) {
  remoteSessionStore.clear();
  remoteSessionStore.enterSessionMessageDetail(SESSION);
  const time = TIME_SHAPES[shape];
  const counted = countingTimeReads(LOADED_LISTS[list](loaded, time));
  remoteSessionStore.setMessages(SESSION, counted.rows.slice(0, -1));
  created(counted.rows.at(-1)!);
  created(row('warmup', 'tool_use', 0, { createdAt: counted.rows.at(-1)!.createdAt, toolUseId: 'warmup', content: { toolUseId: 'warmup', toolName: 'Bash', input: {} } }));
  warmUp();
  const before = counted.reads();
  const compare = vi.spyOn(String.prototype, 'localeCompare');
  try {
    for (let index = 0; index < 40; index += 1) write(index);
    return { reads: counted.reads() - before, comparisons: compare.mock.calls.length };
  } finally {
    compare.mockRestore();
  }
}

describe.each(Object.keys(LOADED_LISTS) as Array<keyof typeof LOADED_LISTS>)('a loaded list that %s', (list) => {
  beforeEach(() => remoteSessionStore.clear());
  afterEach(() => remoteSessionStore.clear());

  it.each(Object.keys(TIME_SHAPES) as Array<keyof typeof TIME_SHAPES>)('does not check the history again for each streamed update (%s)', (shape) => {
    const start = () => { streamText('start'); streamText('second'); };
    const stream = (index: number) => streamText(`text ${index}`);
    const short = orderingWorkAfterWarmup(100, list, shape, start, stream);
    const long = orderingWorkAfterWarmup(3_000, list, shape, start, stream);
    expect(remoteSessionStore.getMessages(SESSION).find((message) => message.id === 'live')?.content).toBe('text 39');
    expect(long).toEqual(short);
  });

  it.each(Object.keys(TIME_SHAPES) as Array<keyof typeof TIME_SHAPES>)('does not check the history again for each appended message (%s)', (shape) => {
    const time = TIME_SHAPES[shape];
    const append = (withRowid: boolean) => (index: number) => created(row(`next-${index}`, 'user', 0, {
      createdAt: list === 'shares one time without rowids' ? time(0) : time(5_000 + index), ...(withRowid ? { rowid: 100 + index } : {}) }));
    for (const withRowid of [false, true]) {
      const start = () => append(false)(-1);
      const short = orderingWorkAfterWarmup(100, list, shape, start, append(withRowid));
      const long = orderingWorkAfterWarmup(3_000, list, shape, start, append(withRowid));
      expect(ids().slice(-2)).toEqual(['next-38', 'next-39']);
      expect(long).toEqual(short);
    }
  });
});

describe('a late row in a list whose times have a zone offset', () => {
  afterEach(() => remoteSessionStore.clear());

  it.each(['tool_use', 'user'] as const)('costs no more locale comparisons than sorting once (%s)', (role) => {
    remoteSessionStore.clear();
    remoteSessionStore.enterSessionMessageDetail(SESSION);
    const time = TIME_SHAPES['time zone offset'];
    const loaded = history(3_000).map((message, index) => ({ ...message, createdAt: time(index) }));
    const late = row('late', role, 0, { createdAt: time(1_500.5) });
    remoteSessionStore.setMessages(SESSION, loaded);
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    try {
      created(late);
      const forWrite = compare.mock.calls.length;
      compare.mockClear();
      [...loaded, late].sort(compareMessageOrder);
      expect(forWrite).toBeLessThanOrEqual(compare.mock.calls.length + 1);
    } finally {
      compare.mockRestore();
    }
    expect(ids().slice(1_500, 1_503)).toEqual(['old-1500', 'late', 'old-1501']);
  });
});

describe('a pushed message without a time', () => {
  beforeEach(() => {
    remoteSessionStore.clear();
    remoteSessionStore.enterSessionMessageDetail(SESSION);
  });
  afterEach(() => remoteSessionStore.clear());

  it.each([undefined, null])('is appended after a loaded message (%s)', (createdAt) => {
    remoteSessionStore.setMessages(SESSION, [row('loaded', 'user', 1)]);
    created(row('untimed', 'assistant', 0, { createdAt: createdAt as unknown as string }));
    expect(ids()).toEqual(['loaded', 'untimed']);
  });

  it.each([undefined, null])('does not stop a later tool row (%s)', (createdAt) => {
    remoteSessionStore.setMessages(SESSION, [row('untimed', 'assistant', 0, { createdAt: createdAt as unknown as string })]);
    created(toolUse('use', 1, 'tool'));
    expect(ids()).toEqual(['use', 'untimed']);
  });
});

describe('new rows in a conversation that stays open', () => {
  beforeEach(() => remoteSessionStore.clear());
  afterEach(() => remoteSessionStore.clear());

  it('does not sort or locale-compare every loaded message again', () => {
    const short = orderingWorkForStep(100);
    const long = orderingWorkForStep(3_000);
    expect(remoteSessionStore.getMessages(SESSION)).toHaveLength(3_003);
    expect(ids().slice(-3)).toEqual(['host-3010', 'use-3010', 'result-3010']);
    expect(long).toEqual({ comparisons: short.comparisons, fullSorts: 0 });
    expect(long.comparisons).toBeLessThan(50);
  });

  it('keeps the full-sort order when rows arrive late, share a time or change time', () => {
    remoteSessionStore.enterSessionMessageDetail(SESSION);
    const loaded = history(40);
    remoteSessionStore.setMessages(SESSION, loaded);
    const arrivals = [
      row('late', 'assistant', 5.5),
      row('tie-b', 'assistant', 39, { rowid: 2 }),
      row('tie-a', 'assistant', 39, { rowid: 1 }),
      toolResult('orphan-result', 12.5, 'missing'),
      toolUse('late-use', 12.25, 'late-tool'),
      row('no-millis', 'assistant', 50, { createdAt: '2026-01-01T00:00:50Z' }),
      row('newest', 'assistant', 60),
    ];
    for (const message of arrivals) created(message);
    created(row('old-31', 'assistant', 3.5));
    const expectedIds = loaded.map((message) => message.id).filter((id) => id !== 'old-31');
    expectedIds.splice(expectedIds.indexOf('old-3') + 1, 0, 'old-31');
    expectedIds.splice(expectedIds.indexOf('old-5') + 1, 0, 'late');
    expectedIds.splice(expectedIds.indexOf('old-12') + 1, 0, 'late-use', 'orphan-result');
    expect(ids()).toEqual([...expectedIds, 'tie-a', 'tie-b', 'no-millis', 'newest']);
  });

  describe.each(['deleted', 'moved after its question'] as const)('when a pending reply between same-time rows is %s', (change) => {
    beforeEach(() => {
      remoteSessionStore.enterSessionMessageDetail(SESSION);
      if (change === 'deleted') {
        remoteSessionStore.setMessages(SESSION, [row('answer', 'assistant', 10, { rowid: 2 }), row('live', 'assistant', 10)]);
        created(row('question', 'user', 10, { rowid: 1 }));
        remoteSessionStore.removeMessage(SESSION, 'live');
      } else {
        remoteSessionStore.setMessages(SESSION, [row('answer', 'assistant', 10, { rowid: 2 })]);
        remoteSessionStore.applyRemotePush('dev-1', 'maker:event', { sessionId: SESSION, persistId: 'live',
          event: { type: 'text', data: { text: 'Working', isFinal: false, isFullText: true } } });
        created(row('question', 'user', 10, { rowid: 1 }));
      }
      expect(ids().filter((id) => id !== 'live')).toEqual(['answer', 'question']);
    });

    it('puts the question first again when a tool row arrives', () => {
      created(toolUse('use', 12, 'tool'));
      expect(ids().filter((id) => id !== 'live')).toEqual(['question', 'answer', 'use']);
    });

    it('puts the question first again when a reply is updated in place', () => {
      created(row('reply', 'assistant', 11, { rowid: 3 }));
      expect(ids().filter((id) => id !== 'live')).toEqual(['answer', 'question', 'reply']);
      created(row('reply', 'assistant', 11, { rowid: 3, content: 'updated' }));
      expect(ids().filter((id) => id !== 'live')).toEqual(['question', 'answer', 'reply']);
    });
  });

  describe('when a row without a rowid sits between same-time rows with conflicting rowids', () => {
    beforeEach(() => {
      remoteSessionStore.enterSessionMessageDetail(SESSION);
      remoteSessionStore.setMessages(SESSION, [
        ...[0, 1, 2].map((index) => row(`old-${index}`, 'user', index, { rowid: index + 1 })),
        row('answer', 'assistant', 10, { rowid: 5 }),
        row('live', 'assistant', 10),
      ]);
      created(row('answer', 'assistant', 10, { rowid: 5, content: 'updated' }));
      created(row('question', 'user', 10, { rowid: 4 }));
      beforeArrival = [...remoteSessionStore.getMessages(SESSION)];
    });

    let beforeArrival: RemoteMessage[] = [];
    const sortedLikeBefore = (list: RemoteMessage[]) => [...list].sort(compareMessageOrder).map((message) => message.id);
    const withoutLive = () => ids().filter((id) => id !== 'live');

    it('puts the rows with rowids in order when a tool row arrives', () => {
      created(toolUse('use', 12, 'tool'));
      expect(ids()).toHaveLength(7);
      expect(withoutLive().slice(0, 3)).toEqual(['old-0', 'old-1', 'old-2']);
      expect(ids().at(-1)).toBe('use');
      expect(ids()).toEqual(sortedLikeBefore([...beforeArrival, toolUse('use', 12, 'tool')]));
    });

    it('puts the rows with rowids in order when a reply is updated in place', () => {
      const reply = row('reply', 'assistant', 11, { rowid: 6 });
      created(reply);
      created({ ...reply, content: 'updated' });
      expect(ids().at(-1)).toBe('reply');
      expect(ids()).toEqual(sortedLikeBefore([...beforeArrival, reply]));
    });
  });

  it.each(['use-first', 'result-first'] as const)('still shortens a large settled tool input (%s)', (arrival) => {
    remoteSessionStore.enterSessionMessageDetail(SESSION);
    remoteSessionStore.setMessages(SESSION, history(10));
    const pair = [toolUse('use', 20, 'tool', 'x'.repeat(40 * 1024)), toolResult('result', 20, 'tool')];
    for (const message of arrival === 'use-first' ? pair : pair.reverse()) created(message);
    expect(remoteSessionStore.getMessages(SESSION).find((message) => message.id === 'use')?.mobileToolInputProjection)
      .toMatchObject({ projected: true, toolUseId: 'tool' });
  });
});

describe('message ordering helpers', () => {
  it('matches locale order for UTC millisecond times and falls back for other shapes', () => {
    const times = [at(0), at(0.001), at(59.999), at(3600), at(86_400), '2026-01-01T00:00:00Z', '2026-01-01T00:00:00+08:00', ''];
    for (const left of times) for (const right of times) {
      expect(Math.sign(compareCreatedAt(left, right))).toBe(Math.sign(left.localeCompare(right)));
    }
  });

  it('treats a list as ordered only when no pair of rows is reversed', () => {
    const variants = [0, 1].flatMap((second) => [undefined, 1, 2].map((rowid) => ({ second, rowid })));
    const lists = [0, 1, 2, 3].reduce<Array<typeof variants>>(
      (built) => [...built, ...built.filter((list) => list.length === built.at(-1)!.length)
        .flatMap((list) => variants.map((variant) => [...list, variant]))], [[]]);
    const noPairReversed = (list: readonly RemoteMessage[]) => list.every((left, index) =>
      list.slice(index + 1).every((right) => compareMessageOrder(left, right) <= 0));
    for (const list of lists) {
      const rows = list.map(({ second, rowid }, index) => row(`${index}`, 'assistant', second, { rowid }));
      expect(messagesAreOrdered(rows)).toBe(noPairReversed(rows));
      const [last, before] = [rows.at(-1), rows.slice(0, -1)];
      if (last && before.length > 0 && noPairReversed(before)
        && tailOrderKeepsListOrdered(compareMessageOrder(before.at(-1)!, last), last)) {
        expect(noPairReversed(rows)).toBe(true);
      }
      rows.forEach((message, index) => {
        const others = rows.filter((item) => item !== message);
        if (!noPairReversed(others)) return;
        expect(messageFitsOrderedList(rows, index, message)).toBe(noPairReversed(rows));
      });
    }
  });

  it.each([undefined, at(0).replace('Z', '+00:00'), at(0).replace('.000Z', 'Z')])('leaves a list with another time shape to the sort (%s)', (createdAt) => {
    const untimed = row('untimed', 'assistant', 0, { createdAt: createdAt as unknown as string });
    const loaded = [row('loaded', 'user', 1)];
    for (const list of [[untimed], [...loaded, untimed], [untimed, ...loaded]]) expect(messagesAreOrdered(list)).toBe(false);
    expect(messageFitsOrderedList(loaded, 1, untimed)).toBe(false);
    expect(messageFitsOrderedList([], 0, untimed)).toBe(false);
    expect(tailOrderKeepsListOrdered(-1, untimed)).toBe(false);
  });

  it('orders malformed times consistently', () => {
    const [canonical, malformed, short] = ['2026-01-01T00:00:00.000Z', '2026_01_01T00:00:00.000Z', '2026_01_01T00:00:00Z'];
    for (const [left, right] of [[canonical, malformed], [malformed, short], [canonical, short]] as const) {
      expect(Math.sign(compareCreatedAt(left, right))).toBe(Math.sign(left.localeCompare(right)));
    }
  });

  it('returns a new ordered list for ordered and unordered input', () => {
    const ordered = history(5);
    expect(orderMessages(ordered)).toEqual(ordered);
    expect(orderMessages(ordered)).not.toBe(ordered);
    expect(orderMessages([...ordered].reverse())).toEqual(ordered);
  });

  it('gives the same rows as projecting the whole list', () => {
    const base = [toolUse('large', 1, 'a', 'x'.repeat(40 * 1024)), toolUse('small', 2, 'b'), toolResult('other', 3, 'b')];
    for (const message of [toolResult('done', 4, 'a'), toolResult('again', 4, 'b'), toolUse('repeat', 4, 'b'), row('text', 'assistant', 4)]) {
      const appended = appendWithSettledToolInputs(base, message);
      expect(appended.messages).toEqual(projectLargeSettledToolInputs([...base, message]));
      expect(appended.projected).toBe(message.id === 'done');
    }
  });
});
