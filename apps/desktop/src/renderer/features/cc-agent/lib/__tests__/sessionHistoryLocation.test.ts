import { expect, it, vi } from 'vitest';
import { HistoryViewController, historyViewLeaves, mapHistoryViewMessages } from '@cindy/maker-shared/message-window';
import { createHistoryViewReader } from '../../../../../main/localDb/ipc/historyViewReader';
import { getRemoteHistoryView, makerChatStore, type HistoryChatMessage } from '@/lib/makerChatStore';
import { aroundMessagesByClientIdFor } from '@/lib/makerTransport';
import {
  extendSessionHistoryLocation, joinSessionHistoryTail, locateSessionHistoryHit, locateSessionNavTarget,
} from '../sessionHistoryLocation';

vi.mock('@/lib/makerTransport', () => ({ aroundMessagesByClientIdFor: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({
  getRemoteHistoryView: vi.fn(),
  makerChatStore: { getSnapshot: vi.fn(() => ({ messages: [] })), loadAroundMessageClientId: vi.fn() },
  mapServerMessages: (rows: HistoryChatMessage[]) => rows,
}));

function numberedRows() {
  return Array.from({ length: 1200 }, (_, i) => {
    const n = i + 1;
    const suffix = String(n).padStart(4, '0');
    return { sessionId: 's', id: 'msg-' + suffix, clientId: 'client-' + suffix,
      createdAt: new Date(n).toISOString(), role: n % 2 ? 'user' as const : 'assistant' as const,
      content: suffix, agentMeta: null, toolUseId: null };
  });
}

async function fixture(customRows?: unknown[], sessionRevision?: () => string) {
  vi.clearAllMocks();
  const rows = (customRows as ReturnType<typeof numberedRows> | undefined) ?? numberedRows();
  const reader = createHistoryViewReader<(typeof rows)[number]>({
    list: async (_session, { limit, before }) =>
      rows.slice(0, before ? rows.findIndex(row => row.id === before) : rows.length).slice(-limit).reverse(),
    anchor: async (_session, id) => rows.find(row => row.id === id)!,
    running: () => false,
    ...(sessionRevision ? {
      revision: async () => sessionRevision(),
      outline: async (_session: string, { limit, before }: { limit: number; before?: string }) =>
        rows.slice(0, before ? rows.findIndex(row => row.id === before) : rows.length).slice(-limit).reverse(),
      hydrate: async (_session: string, ids: string[]) => rows.filter(row => ids.includes(row.id)),
    } : {}),
  });
  const page = vi.fn((before?: string) => reader.page('s', before, true));
  const tail = new HistoryViewController<HistoryChatMessage>({
    page: async before => {
      const result = await page(before);
      return { ...result, items: mapHistoryViewMessages(result.items,
        messages => messages.map(({ toolUseId, ...row }) => row)) };
    },
    expanded: vi.fn(), details: vi.fn(),
  });
  await tail.refresh();
  vi.mocked(getRemoteHistoryView).mockReturnValue(tail);
  vi.mocked(aroundMessagesByClientIdFor).mockImplementation(async (session, clientId, opts) => {
    const index = rows.findIndex(row => row.sessionId === session && row.clientId === clientId);
    const radius = opts?.radius ?? 0;
    return index < 0 ? [] : rows.slice(Math.max(0, index - radius), index + radius + 1);
  });
  const locate = (n: number, current = () => true) =>
    locateSessionHistoryHit('s', rows[n - 1].clientId, undefined, false, null, current);
  return { tail, rows, page, locate };
}

it.each([34, 36])('displays target %i from a bounded projected page with independent older and newer browsing', async n => {
  const { tail, page, locate } = await fixture();
  const snapshot = tail.getSnapshot();
  const direct = await locate(n);
  const reading = direct?.location;
  if (!reading) throw new Error('Missing direct history section');
  expect(page.mock.calls).toEqual([[undefined], ['msg-' + String(n + 7).padStart(4, '0')]]);
  const messages = () => historyViewLeaves(reading.section.getSnapshot().items)
    .flatMap(item => item.type === 'messages' ? item.messages : []);
  expect(messages().some(row => row.clientId === 'client-' + String(n).padStart(4, '0'))).toBe(true);
  const first = messages()[0];
  const last = messages().at(-1)!;
  await reading.section.refresh(true);
  expect(messages()[0].createdAt < first.createdAt).toBe(true);
  expect(await extendSessionHistoryLocation(reading, last, () => true)).toBe('extended');
  expect(messages().at(-1)!.createdAt > last.createdAt).toBe(true);
  expect(new Set(messages().map(row => row.id)).size).toBe(messages().length);
  expect(tail.getSnapshot()).toBe(snapshot);
  await tail.refresh(true);
  expect(page).toHaveBeenLastCalledWith(snapshot.nextCursor);
  expect(makerChatStore.loadAroundMessageClientId).not.toHaveBeenCalled();
});

it.each(['unchanged', 'written'] as const)('keeps extending turn by turn through tool-heavy turns instead of joining the whole tail (session %s)', async session => {
  const rows: (HistoryChatMessage & { sessionId: string; agentMeta: null; toolUseId: string | null })[] = [];
  const push = (role: string, content: unknown, toolUseId: string | null = null) => {
    const suffix = String(rows.length + 1).padStart(5, '0');
    rows.push({ sessionId: 's', id: 'msg-' + suffix, clientId: 'client-' + suffix,
      createdAt: new Date(rows.length + 1).toISOString(), role, content, agentMeta: null, toolUseId } as never);
  };
  for (let turn = 0; turn < 40; turn++) {
    push('user', `question ${turn}`);
    for (let call = 0; call < 30; call++) {
      const id = `${turn}-${call}`;
      push('tool_use', { toolName: 'Bash', toolUseId: id, input: { command: 'ls' } }, id);
      push('tool_result', 'ok', id);
    }
    push('assistant', `answer ${turn}`);
  }
  let revision = 1;
  const { page } = await fixture(rows, () => String(revision));
  const target = rows.filter(row => row.role === 'user')[3];
  const reading = (await locateSessionNavTarget('s', target.clientId, undefined, null, () => true))?.location;
  if (!reading) throw new Error('Missing direct history section');
  const messages = () => historyViewLeaves(reading.section.getSnapshot().items)
    .flatMap(item => item.type === 'messages' ? item.messages : []);
  for (let round = 0; round < 5; round++) {
    const last = messages().at(-1)!;
    if (session === 'written') revision += 1;
    page.mockClear();
    expect(await extendSessionHistoryLocation(reading, last, () => true)).toBe('extended');
    expect(page).toHaveBeenCalledTimes(1);
    expect(messages().at(-1)!.createdAt > last.createdAt).toBe(true);
  }
});

it('focuses a loaded message without reading history', async () => {
  const { locate, page } = await fixture();
  expect(await locate(1200)).toEqual({ location: null });
  expect(aroundMessagesByClientIdFor).not.toHaveBeenCalled();
  expect(page).toHaveBeenCalledTimes(1);
});

it.each(['result', 'session'])('discards an earlier pending projection after a %s switch', async kind => {
  const { locate, page } = await fixture();
  const read = page.getMockImplementation()!;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  page.mockImplementationOnce(async before => {
    const result = await read(before);
    await delayed;
    return result;
  });
  let current = true;
  const old = locate(34, () => current);
  await vi.waitFor(() => expect(page).toHaveBeenCalledWith('msg-0041'));
  if (kind === 'session') vi.mocked(getRemoteHistoryView).mockReturnValue(undefined);
  else {
    current = false;
    expect((await locate(36))?.location).toBeTruthy();
  }
  release();
  expect(await old).toBeNull();
});

it('rejects a target before the promoted session boundary without falling back', async () => {
  const { page } = await fixture();
  expect(await locateSessionHistoryHit('s', 'client-0034', 35, false, null, () => true)).toBeNull();
  expect(page).toHaveBeenCalledTimes(1);
  expect(makerChatStore.loadAroundMessageClientId).not.toHaveBeenCalled();
});

it('keeps a detached section stable across a new tail message and rejects a disconnected forward page', async () => {
  const { locate, tail, rows } = await fixture();
  const reading = (await locate(34))?.location;
  if (!reading) throw new Error('Missing direct history section');
  const previous = reading.section.getSnapshot();
  rows.push({ ...rows[1199], id: 'msg-1201', clientId: 'client-1201', role: 'user', createdAt: new Date(1201).toISOString() });
  await tail.refresh();
  expect(historyViewLeaves(tail.getSnapshot().items).at(-1)).toMatchObject({ messages: [{ clientId: 'client-1201' }] });
  expect(await reading.section.appendFollowingPage('msg-1201', () => true)).toBe(false);
  expect(reading.section.getSnapshot()).toBe(previous);
});

it('keeps the pages it already read while the latest history is being written to', async () => {
  let revision = 1;
  const { locate, rows, page, tail } = await fixture(undefined, () => String(revision));
  const reading = (await locate(900))?.location;
  if (!reading) throw new Error('Missing direct history section');
  const head = historyViewLeaves(reading.section.getSnapshot().items)
    .flatMap(item => item.type === 'messages' ? item.messages : [])[0];
  const read = page.getMockImplementation()!;
  let written = 0;
  page.mockClear();
  page.mockImplementation(async before => {
    const result = await read(before);
    if (before && written < 40) {
      written += 1;
      revision += 1;
      rows.push({ ...rows[1199], id: 'msg-' + (1200 + written), clientId: 'client-' + (1200 + written),
        createdAt: new Date(1200 + written).toISOString() });
      void tail.refresh();
    }
    return result;
  });
  expect(await joinSessionHistoryTail(reading, head, () => true)).toBe(true);
  await tail.refresh();
  expect(written).toBeGreaterThan(3);
  const older = page.mock.calls.map(call => call[0]).filter(Boolean);
  expect(new Set(older).size).toBe(older.length);
  const loaded = historyViewLeaves(tail.getSnapshot().items)
    .flatMap(item => item.type === 'messages' ? item.messages.map(row => row.id) : []);
  expect(loaded).toContain(head.id);
  expect(loaded.at(-1)).toBe(rows.at(-1)!.id);
});

it('gives up joining when the older cursor stops advancing', async () => {
  const { locate, page, tail } = await fixture();
  const reading = (await locate(100))?.location;
  if (!reading) throw new Error('Missing direct history section');
  const head = historyViewLeaves(reading.section.getSnapshot().items)
    .flatMap(item => item.type === 'messages' ? item.messages : [])[0];
  const read = page.getMockImplementation()!;
  let older = 0;
  page.mockImplementation(async before => {
    const result = await read(before);
    if (!before) return result;
    older += 1;
    return older > 10 ? { ...result, hasMore: false, nextCursor: null } : { ...result, hasMore: true, nextCursor: before };
  });
  expect(tail.getSnapshot().hasMore).toBe(true);
  expect(await joinSessionHistoryTail(reading, head, () => true)).toBe(false);
  expect(older).toBe(3);
});

it('joins the tail only when the stored overlap ID is confirmed', async () => {
  const { locate, rows } = await fixture();
  const reading = (await locate(1176))?.location;
  if (!reading) throw new Error('Missing direct history section');
  const anchor = { ...rows[1182], toolUseId: undefined };
  vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([rows[1182]]);
  expect(await extendSessionHistoryLocation(reading, anchor, () => true)).toBe('connected');
  expect(await extendSessionHistoryLocation(reading, { ...anchor, id: 'other' }, () => true)).toBeNull();
});

it('does not publish a late fallback page into the tail after focus changed', async () => {
  const { rows, locate, tail, page } = await fixture();
  const original = tail.getSnapshot();
  vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([rows[33]]);
  let release!: () => void;
  const delay = new Promise<void>(resolve => { release = resolve; });
  const read = page.getMockImplementation()!;
  page.mockImplementationOnce(async before => {
    const result = await read(before);
    await delay;
    return result;
  });
  let current = true;
  const pending = locate(34, () => current);
  await vi.waitFor(() => expect(page).toHaveBeenCalledWith(original.nextCursor));
  current = false;
  release();
  expect(await pending).toBeNull();
  expect(tail.getSnapshot()).toBe(original);
});

it('does not treat a blank assistant message as a visible search hit', async () => {
  const { rows, tail } = await fixture();
  rows.push({
    ...rows[0], id: 'msg-blank', clientId: 'client-blank', role: 'assistant', content: '   ',
    createdAt: new Date(1300).toISOString(),
  });
  await tail.refresh();
  expect(await locateSessionHistoryHit('s', 'client-blank', undefined, false, null, () => true)).toBeNull();
});
