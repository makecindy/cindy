import { beforeEach, expect, it, vi } from 'vitest';
import type { Message } from '@/lib/ccAgent.types';
import { aroundMessagesFor, listMessagesFor } from '@/lib/makerTransport';
import { createHistoryPreviewCache } from '../sessionHistoryPreview';
import { searchSessionHistory } from '../sessionHistorySearch';

vi.mock('@/lib/makerTransport', () => ({ listMessagesFor: vi.fn(), aroundMessagesFor: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({
  mapServerMessages: (rows: Message[]) =>
    [...rows].reverse().map((row) => ({
      ...row,
      parentToolUseId: row.agentMeta?.parentUuid,
      botPrivateReply: row.agentMeta?.botPrivateReply,
    })),
}));

function message(n: number, role: Message['role'], content: string): Message {
  return {
    id: String(n),
    clientId: 'client-' + n,
    sessionId: 's',
    role,
    content,
    createdAt: new Date(n).toISOString(),
    toolUseId: null,
    agentMeta: null,
  };
}

beforeEach(() => vi.mocked(listMessagesFor).mockReset());

it('finds both speakers behind a whole page of newer messages and preserves their jump IDs', async () => {
  vi.mocked(listMessagesFor)
    .mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => message(200 - i, 'user', 'other')))
    .mockResolvedValueOnce([
      message(50, 'tool_result', 'needle'),
      message(48, 'assistant', 'after NEEDLE'),
      message(21, 'user', 'before needle'),
    ]);
  const pages = [];
  for await (const page of searchSessionHistory('s', 'needle', new AbortController().signal))
    pages.push(...page);
  expect(listMessagesFor).toHaveBeenLastCalledWith('s', { limit: 100, before: '101' });
  expect(pages.map((hit) => [hit.messageClientId, hit.preview])).toEqual([
    ['client-48', 'after NEEDLE'],
    ['client-21', 'before needle'],
  ]);
});

it('stops paging when the query changes or the view closes', async () => {
  const controller = new AbortController();
  vi.mocked(listMessagesFor).mockImplementation(async () => {
    controller.abort();
    return [message(1, 'user', 'needle')];
  });
  expect(await searchSessionHistory('s', 'needle', controller.signal).next()).toEqual({
    done: true,
    value: undefined,
  });
  expect(listMessagesFor).toHaveBeenCalledTimes(1);
});

it.each([
  ['', ['client-48', 'client-21']],
  ['night', ['client-21']],
])(
  'intersects a half-open millisecond range with query %j across history pages',
  async (query, ids) => {
    vi.mocked(listMessagesFor)
      .mockResolvedValueOnce(
        Array.from({ length: 100 }, (_, i) => message(200 - i, 'tool_use', 'night')),
      )
      .mockResolvedValueOnce([
        message(49, 'assistant', 'excluded'),
        message(48, 'assistant', 'morning'),
        message(21, 'user', 'night'),
        message(20, 'user', 'night'),
      ]);
    const collected = [];
    for await (const page of searchSessionHistory('s', query, new AbortController().signal, {
      fromMsInclusive: 21,
      toMsExclusive: 49,
    }))
      collected.push(...page);
    expect(vi.mocked(listMessagesFor).mock.calls).toEqual([
      ['s', { limit: 100, beforeTs: 49 }],
      ['s', { limit: 100, before: '101' }],
    ]);
    expect(collected.map((hit) => hit.messageClientId)).toEqual(ids);
  },
);

it('reads truncated bodies by ID and preserves Unicode matches while excluding private bot prose', async () => {
  const content = 'café τελικός'.normalize('NFD');
  const full = message(3, 'assistant', content);
  const clipped = { ...full, content: '…', agentMeta: { remoteContentTruncated: true } };
  const hidden = { ...message(4, 'assistant', content), agentMeta: { botPrivateReply: true } };
  vi.mocked(listMessagesFor).mockResolvedValueOnce([hidden, clipped]);
  vi.mocked(aroundMessagesFor).mockResolvedValueOnce([full]);
  const hits = [];
  for await (const page of searchSessionHistory('s', 'café τελικόσ', new AbortController().signal, {
    botConversation: true,
  }))
    hits.push(...page);
  expect(hits.map((hit) => hit.messageClientId)).toEqual(['client-3']);
  expect(aroundMessagesFor).toHaveBeenCalledWith('s', '3', { radius: 0 });
});

it('returns visible anchors and skips subagent internals with the same keyword', async () => {
  vi.mocked(listMessagesFor).mockResolvedValueOnce([
    { ...message(3, 'assistant', 'needle'), agentMeta: { parentUuid: 'toolu_child' } },
    { ...message(2, 'user', 'needle'), agentMeta: { parentUuid: 'call_child' } },
    message(1, 'assistant', 'needle'),
  ]);
  const hits = [];
  for await (const page of searchSessionHistory('s', 'needle', new AbortController().signal))
    hits.push(...page);
  expect(hits.map((hit) => hit.messageClientId)).toEqual(['client-1']);
});

it('matches rendered assistant prose and preserves literal inline code', async () => {
  const source = 'foo\\_bar AT&amp;T and `AT&amp;T`';
  vi.mocked(listMessagesFor).mockResolvedValueOnce([message(7, 'assistant', source)]);
  const hits = [];
  for await (const page of searchSessionHistory('s', 'foo_bar AT&T', new AbortController().signal))
    hits.push(...page);
  expect(hits.map((hit) => [hit.messageClientId, hit.preview])).toEqual([
    ['client-7', 'foo_bar AT&T and AT&amp;T'],
  ]);
});

it('never exposes partial page results when cancelled between slices', async () => {
  const controller = new AbortController();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const previewText = vi.fn((source: string) => {
    clock.mockReturnValue(12);
    return source;
  });
  try {
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      message(3, 'assistant', 'needle latest'),
      message(2, 'assistant', 'needle older'),
    ]);
    const search = searchSessionHistory('s', 'needle', controller.signal, { previewText });
    const postTask = vi.fn(async () => controller.abort());
    vi.stubGlobal('scheduler', { postTask });
    expect(await search.next()).toEqual({ done: true, value: undefined });
    expect(postTask).toHaveBeenCalledTimes(1);
    expect(previewText).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    clock.mockRestore();
  }
});

it('preserves hit order across slices and rechecks edited Markdown on the next query', async () => {
  const cached = createHistoryPreviewCache();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  let elapsed = 0;
  const previewText = (source: string) => {
    clock.mockReturnValue((elapsed += 10));
    return cached(source);
  };
  const collect = async (query: string) => {
    const hits = [];
    for await (const page of searchSessionHistory('s', query, new AbortController().signal, {
      previewText,
    }))
      hits.push(...page.map((hit) => [hit.messageId, hit.preview]));
    return hits;
  };
  const latest = message(4, 'assistant', 'See **release** today');
  vi.mocked(listMessagesFor)
    .mockResolvedValueOnce([latest, message(3, 'assistant', 'old release')])
    .mockResolvedValueOnce([latest, message(3, 'assistant', 'edited **release** today')]);
  try {
    expect(await collect('release')).toEqual([
      ['4', 'See release today'],
      ['3', 'old release'],
    ]);
    expect(await collect('release today')).toEqual([
      ['4', 'See release today'],
      ['3', 'edited release today'],
    ]);
  } finally {
    clock.mockRestore();
  }
});

it('terminates a pending long preview if the search closes before the worker replies', async () => {
  const controller = new AbortController();
  const terminate = vi.fn();
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    postMessage() {
      controller.abort();
    }
  });
  try {
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      message(4, 'assistant', 'report '.repeat(4_000) + 'needle'),
    ]);
    const search = searchSessionHistory('s', 'needle', controller.signal);
    expect((await search.next()).done).toBe(true);
    expect(terminate).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps tail matches if a worker cannot be started', async () => {
  const start = vi.fn();
  vi.stubGlobal('Worker', class {
    constructor() {
      start();
      throw new Error('Worker unavailable');
    }
  });
  try {
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      message(4, 'assistant', 'report '.repeat(4_000) + '**needle**'),
      message(3, 'assistant', 'draft '.repeat(4_000) + '**needle**'),
    ]);
    const hits = [];
    for await (const page of searchSessionHistory('s', 'needle', new AbortController().signal))
      hits.push(...page.map((hit) => hit.messageId));
    expect(hits).toEqual(['4', '3']);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reuses one worker per search and releases it on completion', async () => {
  const start = vi.fn();
  const terminate = vi.fn();
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: string }) => void;
    terminate = terminate;
    constructor() {
      start();
    }
    postMessage(source: string) {
      this.onmessage?.({ data: source.slice(-10) });
    }
  });
  try {
    vi.mocked(listMessagesFor).mockResolvedValueOnce([
      message(4, 'assistant', 'report '.repeat(4_000) + 'needle'),
      message(3, 'assistant', 'draft '.repeat(4_000) + 'needle'),
    ]);
    const hits = [];
    for await (const page of searchSessionHistory('s', 'needle', new AbortController().signal))
      hits.push(...page.map((hit) => hit.messageId));
    expect(hits).toEqual(['4', '3']);
    expect(start).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps original server page boundaries, newest-first order and hit counts across slices', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const postTask = vi.fn(async () => {});
  vi.stubGlobal('scheduler', { postTask });
  try {
    let time = 0;
    const previewText = (source: string) => {
      clock.mockReturnValue((time += 5));
      return source;
    };
    const ids = Array.from({ length: 100 }, (_, index) => 102 - index);
    vi.mocked(listMessagesFor)
      .mockResolvedValueOnce(ids.map(id => message(id, 'assistant', 'needle')))
      .mockResolvedValueOnce([message(2, 'assistant', 'needle'), message(1, 'assistant', 'other')]);
    const pages = [];
    for await (const page of searchSessionHistory('s', 'needle', new AbortController().signal, { previewText })) {
      pages.push(page.map(hit => hit.messageId));
    }
    expect(postTask).toHaveBeenCalled();
    expect(pages).toEqual([ids.map(String), ['2']]);
  } finally {
    vi.unstubAllGlobals();
    clock.mockRestore();
  }
});

it('ignores hidden goal reasons while keeping the same words in user messages', async () => {
  const verdict = '{"goal_status":"continue","reason":"仍在上传"}';
  vi.mocked(listMessagesFor).mockResolvedValueOnce([
    message(2, 'assistant', '已收到。\n' + verdict),
    message(1, 'user', '仍在上传'),
  ]);
  const hits = [];
  for await (const page of searchSessionHistory('s', '仍在上传', new AbortController().signal))
    hits.push(...page);
  expect(hits.map((hit) => hit.messageClientId)).toEqual(['client-1']);
});

it('omits verdict-only replies and hidden setup data from date previews', async () => {
  vi.mocked(listMessagesFor).mockResolvedValueOnce([
    message(2, 'assistant', '{"goal_status":"complete","reason":"done"}'),
    message(1, 'assistant', 'Ready.\n\n```json\n{"goal_setup":"ready"}\n```'),
  ]);
  const hits = [];
  for await (const page of searchSessionHistory('s', '', new AbortController().signal, {
    fromMsInclusive: 0,
  }))
    hits.push(...page);
  expect(hits.map((hit) => hit.preview)).toEqual(['Ready.']);
});

it('shows only visible Markdown after fetching a truncated remote goal reply', async () => {
  const full = message(3, 'assistant', '**Done**.\n{"goal_status":"complete","reason":"ok"}');
  vi.mocked(listMessagesFor).mockResolvedValueOnce([
    { ...full, content: '…', agentMeta: { remoteContentTruncated: true } },
  ]);
  vi.mocked(aroundMessagesFor).mockResolvedValueOnce([full]);
  const hits = [];
  for await (const page of searchSessionHistory('s', 'done', new AbortController().signal))
    hits.push(...page);
  expect(hits.map((hit) => [hit.messageClientId, hit.preview])).toEqual([['client-3', 'Done.']]);
});
